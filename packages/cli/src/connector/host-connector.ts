// The workstation's link to the relay: connect and reconnect, say hello, keep
// the socket alive, report load while someone watches, and hand each relay
// message to the part of the connector that owns it.

import path from 'node:path';
import type { HostReadyP2pConfig, RelayToHostMessage } from 'herdr-remote-relay/protocol';
import type { RawData } from 'ws';
import { WebSocket } from 'ws';
import { type Config, loadConfig } from '../config.js';
import { EXIT_AUTH_FAILED, EXIT_REPLACED } from '../exit-codes.js';
import { PasteUploads, cleanPastedDir } from '../pasted-files.js';
import { stateDir } from '../paths.js';
import { hostWebSocketUrl, resolveHostRelayUrl } from '../relay-urls.js';
import { resolveSocketPath } from '../socket-discovery.js';
import { resolveHostPalette } from '../terminal-palette.js';
import { randomToken } from 'herdr-remote-relay/state';
import { openAdminTabFor } from './admin-tab.js';
import { HostE2eeManager, type HostE2eeOptions } from './e2ee.js';
import { runPaneActionFor } from './pane-action.js';
import { AgentWatch, type AgentWatchOptions } from './agent-watch.js';
import { AgentWebhookDispatcher, type AgentWebhookDispatcherOptions } from './agent-webhook.js';
import { FontServer, type FontServerOptions } from './font-server.js';
import { HostFiles } from './host-files.js';
import { hostHello } from './host-hello.js';
import { P2pClientDispatcher } from './p2p-client-dispatch.js';
import { P2pPeers, type P2pPeersOptions } from './p2p-peers.js';
import { dispatchRelayMessage } from './relay-dispatch.js';
import { ToolForward, type ToolForwardOptions } from './tool-forward.js';
import { acquireHostLock, releaseHostLock } from './lock.js';
import { Sessions, type SessionsOptions } from './sessions.js';
import { UpdateReport, type UpdateReportOptions } from './update-report.js';
import {
  closeSocket,
  disableNagle,
  hostHeartbeat,
  type HostSocket,
  parseRelayJson,
  reconnectDelayMs,
  sendJson,
  streamOf,
  terminateSocket,
} from './wire.js';

export type HostConnectorOptions = Partial<
  Omit<SessionsOptions, 'herdrArgs' | 'cwd' | 'herdrLogPath' | 'socketPath'>
> &
  FontServerOptions &
  Omit<AgentWatchOptions, 'socketPath'> &
  UpdateReportOptions & {
    config?: Config;
    relayUrl?: string;
    hostId?: string;
    hostToken?: string;
    relayPassword?: string;
    socketPath?: string;
    herdrArgs?: string[];
    cwd?: string;
    herdrLogPath?: string;
    terminalPalette?: unknown;
    lockPath?: string;
    tools?: Partial<ToolForwardOptions>;
    /** Optional Relay E2EE manager options (timeouts, PSK lookup override for tests). */
    e2ee?: HostE2eeOptions;
    /** Direct WebRTC P2P options (enable/disable or test overrides). */
    p2p?: P2pPeersOptions;
    /** Notification dispatcher overrides for tests. */
    notifications?: Partial<
      Omit<AgentWebhookDispatcherOptions, 'config' | 'hostId' | 'getClientCount'>
    >;
    /** Where staged download zips are written; tests keep it inside temp dirs. */
    downloadsDir?: string;
    /**
     * Called when the connector must end its process: replaced by another
     * instance, or refused by the relay. The entry point exits with the code.
     */
    onFatal?: (exitCode: number) => void;
  };

export class HostConnector {
  readonly config: Config;
  readonly relayUrl: string;
  readonly hostId: string;
  readonly hostToken: string;
  private readonly relayPassword: string;
  readonly socketPath: string;
  /** Captured workstation terminal palette; null when no terminal could be queried. */
  private readonly terminalPalette: unknown;
  readonly sessions: Sessions;
  readonly font: FontServer;
  readonly files: HostFiles;
  readonly pasteUploads: PasteUploads;
  readonly agents: AgentWatch;
  readonly notifications: AgentWebhookDispatcher;
  readonly updates: UpdateReport;
  readonly tools: ToolForward;
  readonly e2ee: HostE2eeManager;
  readonly p2p: P2pPeers;
  private readonly p2pDispatch: P2pClientDispatcher;
  ws: HostSocket | null = null;
  reconnectTimer: NodeJS.Timeout | null = null;
  heartbeatTimer: NodeJS.Timeout | null = null;
  keepaliveTimer: NodeJS.Timeout | null = null;
  private reconnectAttempts = 0;
  private clientCount = 0;
  /** The relay predates `client_count`; report load all the time, as it expects. */
  private legacyHeartbeat = false;
  private authFailure = false;
  stopping = false;
  readonly lockPath: string;
  private lockFd: number | null = null;
  private readonly onFatal: (exitCode: number) => void;

  constructor(options: HostConnectorOptions = {}) {
    const config = options.config || loadConfig();
    this.config = config;
    this.relayUrl =
      options.relayUrl ||
      (process.env.RELAY_URL
        ? hostWebSocketUrl(process.env.RELAY_URL)
        : resolveHostRelayUrl(config));
    this.hostId = options.hostId || process.env.RELAY_HOST_ID || `host-${randomToken(9)}`;
    this.hostToken = options.hostToken || process.env.RELAY_HOST_TOKEN || '';
    // Optional; a relay without a password accepts any workstation.
    this.relayPassword = options.relayPassword ?? process.env.RELAY_PASSWORD ?? '';
    this.socketPath = options.socketPath || resolveSocketPath(config.herdr.socketPath);
    this.terminalPalette =
      options.terminalPalette !== undefined ? options.terminalPalette : resolveHostPalette();
    const sendRelay = (payload: unknown) => sendJson(this.ws, payload);
    const send = (payload: unknown) => this.p2p.sendJson(payload);
    this.sessions = new Sessions(
      {
        ...options,
        socketPath: this.socketPath,
        herdrArgs: options.herdrArgs || config.herdr.args,
        cwd: options.cwd || config.herdr.cwd,
        herdrLogPath: options.herdrLogPath || path.join(stateDir(), 'herdr-server.log'),
        clientEnv: (streamId) => this.tools.env(streamId),
      },
      {
        send,
        sendOutput: (streamId, payload, streamIndex) =>
          this.p2p.sendOutput(streamId, payload, streamIndex),
        changed: () => this.sendHeartbeat(),
      },
    );
    this.font = new FontServer(options, send);
    this.pasteUploads = new PasteUploads(send);
    this.files = new HostFiles(
      {
        socketPath: this.socketPath,
        fallbackCwd: options.cwd || config.herdr.cwd,
        downloadsDir: options.downloadsDir,
        requestHerdr: options.requestHerdr,
        sendBinaryChunk: (id, meta, data) => this.p2p.sendBinaryChunk(id, meta, data),
      },
      send,
    );
    this.notifications = new AgentWebhookDispatcher({
      ...options.notifications,
      config: config.notifications,
      hostId: this.hostId,
      getClientCount: () => this.clientCount,
    });
    this.agents = new AgentWatch(
      {
        ...options,
        socketPath: this.socketPath,
        relayEnabled: false,
        onSummary: (summary) => {
          void this.notifications.handleSummary(summary);
        },
      },
      sendRelay,
    );
    this.updates = new UpdateReport(options, sendRelay);
    this.tools = new ToolForward({ directory: stateDir(), ...options.tools }, send, (id) =>
      this.sessions.byStream.has(id),
    );
    const actionContext = {
      socketPath: this.socketPath,
      language: this.config.ui?.language,
      send,
    };
    this.p2pDispatch = new P2pClientDispatcher({
      sessions: this.sessions,
      font: this.font,
      files: this.files,
      pasteUploads: this.pasteUploads,
      tools: this.tools,
      openAdminTab: (id) => openAdminTabFor(id, actionContext),
      runPaneAction: (id, msg) =>
        runPaneActionFor(id, { type: 'pane_action', ...msg }, actionContext),
      sendDirectJson: (id, payload) => this.p2p.sendDirectJson(id, payload),
    });
    const sendRawFrame = (frame: Buffer) => {
      if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(frame);
    };
    this.e2ee = new HostE2eeManager(
      {
        sendRawRelayJson: sendRelay,
        sendRawRelayFrame: sendRawFrame,
        resolveStreamIndex: (idx) => this.sessions.streamIndexToId.get(idx),
        onDecryptedBinary: (streamId, bytes) => this.sessions.write({ streamId }, bytes),
        onDecryptedJson: (streamId, rawText) => this.p2pDispatch.dispatch(streamId, rawText),
      },
      options.e2ee,
    );
    this.p2p = new P2pPeers(
      {
        sendRelayJson: (payload) => this.e2ee.sendRelayJson(payload),
        sendRelayFrame: sendRawFrame,
        sendRelayOutput: (streamId, payload, streamIndex) =>
          this.e2ee.sendRelayOutput(streamId, payload, streamIndex),
        onClientBinary: (streamId, bytes) => this.sessions.write({ streamId }, bytes),
        onClientJson: (streamId, rawText) => this.p2pDispatch.dispatch(streamId, rawText),
        onClientBinaryChunk: (streamId, meta, data) =>
          this.p2pDispatch.dispatchBinaryChunk(streamId, meta, data),
      },
      { maxPayloadBytes: config.relay?.maxPayloadBytes, ...options.p2p },
    );
    this.lockPath =
      options.lockPath ||
      process.env.HERDR_REMOTE_HOST_LOCK ||
      path.join(stateDir(), 'host-connector.lock');
    this.onFatal = options.onFatal || ((exitCode) => process.exit(exitCode));
    try {
      cleanPastedDir();
    } catch {
      // Old pastes are tidied again next start; a connector must still come up.
    }
  }

  acquireLock(): void {
    if (this.lockFd !== null) return;
    this.lockFd = acquireHostLock(this.lockPath, this.hostId);
  }

  releaseLock(): void {
    if (this.lockFd === null) return;
    releaseHostLock(this.lockPath, this.lockFd);
    this.lockFd = null;
  }

  start(): void {
    if (!this.hostToken) throw new Error('RELAY_HOST_TOKEN is required');
    this.acquireLock();
    this.stopping = false;
    this.syncAgentWatch();
    this.connect();
    // Off unless the user switched it on: Herdr is theirs to start.
    if (this.config.herdr?.autoStart) {
      this.sessions.startHerdr().catch((error) => {
        process.stderr.write(
          `herdr-remote host connector: could not start Herdr: ${error.message}\n`,
        );
      });
    }
  }

  stop(): void {
    this.stopping = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    sendJson(this.ws, { type: 'host_shutdown' });
    this.disconnected();
    closeSocket(this.ws, 'host_shutdown');
    this.ws = null;
    this.tools.stop();
    this.releaseLock();
  }

  /** Forget everything that lived on the relay connection. */
  private disconnected(): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
    this.stopKeepalive();
    this.clientCount = 0;
    this.legacyHeartbeat = false;
    this.syncAgentWatch();
    this.tools.setRelayCapabilities(undefined);
    this.files.stopAll();
    this.pasteUploads.stopAll();
    this.e2ee.stopAll();
    this.p2p.stopAll();
    this.p2pDispatch.clear();
    this.sessions.stopAll();
  }

  connect(): void {
    if (
      this.stopping ||
      this.ws?.readyState === WebSocket.OPEN ||
      this.ws?.readyState === WebSocket.CONNECTING
    )
      return;
    this.stopKeepalive();
    let ws: HostSocket;
    try {
      ws = new WebSocket(this.relayUrl);
    } catch (error) {
      this.scheduleReconnect(error as Error);
      return;
    }
    this.ws = ws;
    ws.isAlive = true;
    ws.on('open', () => {
      disableNagle(ws);
      ws.isAlive = true;
      this.authFailure = false;
      sendJson(
        ws,
        hostHello({
          hostId: this.hostId,
          token: this.hostToken,
          password: this.relayPassword,
          version: this.updates.runningVersion,
          terminalPalette: this.terminalPalette,
          terminalFont: this.font.publicFont(),
          p2pAvailable: this.p2p.available,
        }),
      );
      // The relay sends host_ready with the current browser count. No business
      // heartbeat is started until that message says somebody is watching.
    });
    ws.on('pong', () => {
      ws.isAlive = true;
    });
    ws.on('message', (raw: RawData, isBinary: boolean) => this.handleMessage(raw, isBinary));
    ws.on('close', (_code: number, rawReason: Buffer) => {
      // A replacement socket may be live while an older socket is still
      // delivering its close event. Never let that stale event destroy the new
      // session or clear its heartbeat timer.
      if (this.ws !== ws) return;
      this.ws = null;
      this.disconnected();

      // Another connector has claimed this workstation. Reconnecting would just
      // displace it in turn, and each swap drops every attached browser, so
      // stand down instead of fighting for the slot.
      const reason = rawReason ? rawReason.toString() : '';
      if (reason === 'host_replaced') {
        process.stderr.write(
          'herdr-remote host connector: another instance took over this workstation; exiting\n',
        );
        this.stop();
        this.onFatal(EXIT_REPLACED);
        return;
      }
      if (this.authFailure) {
        this.stopping = true;
        process.stderr.write(
          'herdr-remote host connector: authentication failed; update relay credentials and restart the service\n',
        );
        this.releaseLock();
        this.onFatal(EXIT_AUTH_FAILED);
        return;
      }
      this.scheduleReconnect();
    });
    ws.on('error', (error: Error) => {
      process.stderr.write(`herdr-remote host connector: ${error.message}\n`);
    });
  }

  scheduleReconnect(error: Error | null = null): void {
    if (this.stopping || this.reconnectTimer) return;
    if (error) process.stderr.write(`herdr-remote host connector: ${error.message}\n`);
    const delay = reconnectDelayMs(this.reconnectAttempts);
    this.reconnectAttempts += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  handleMessage(raw: RawData | string, isBinary = false): Promise<void> | undefined {
    if (isBinary) {
      this.e2ee.handleRelayBinaryFrame(raw as Buffer);
      return undefined;
    }
    const message = parseRelayJson<RelayToHostMessage>(raw);
    if (!message) return undefined;
    return dispatchRelayMessage(
      {
        socketPath: this.socketPath,
        language: this.config.ui?.language,
        sessions: this.sessions,
        font: this.font,
        files: this.files,
        pasteUploads: this.pasteUploads,
        tools: this.tools,
        e2ee: this.e2ee,
        p2p: this.p2p,
        p2pDispatch: this.p2pDispatch,
        onAuthFailure: () => {
          this.authFailure = true;
        },
        onHostReady: (readyMsg) => this.hostReady(readyMsg),
        onClientCount: (count) => this.setClientCount(count),
        onSessionStart: (startMsg) => this.startSession(startMsg),
      },
      message,
    );
  }

  private hostReady(message: {
    clientCount?: number;
    capabilities?: unknown;
    p2p?: HostReadyP2pConfig;
  }): void {
    this.reconnectAttempts = 0;
    this.startKeepalive();
    this.tools.setRelayCapabilities(message.capabilities);
    void this.p2p.onRelayReady(message);
    if (Object.hasOwn(message, 'clientCount')) {
      this.legacyHeartbeat = false;
      this.setClientCount(message.clientCount);
      return;
    }
    // An older relay does not know client_count. Keep its historical
    // telemetry behavior so rolling upgrades do not silently lose status.
    this.legacyHeartbeat = true;
    this.syncAgentWatch();
    this.sendHeartbeat(true);
    this.heartbeatTimer = setInterval(
      () => this.sendHeartbeat(),
      this.config.cleanup.heartbeatIntervalMs,
    );
  }

  startSession(
    message: Parameters<Sessions['start']>[0] &
      Parameters<P2pPeers['initSession']>[1] & { e2ee?: boolean },
  ): Promise<void> | undefined {
    const streamId = streamOf(message);
    if (!streamId) return undefined;
    if (message.e2ee) this.e2ee.initSession(streamId);
    else this.e2ee.drop(streamId);
    this.p2p.initSession(streamId, message);
    // A window opening is when a person is looking; that is when to ask.
    this.updates.report();
    this.font.pickUp();
    return this.sessions.start(message);
  }

  startKeepalive(): void {
    this.stopKeepalive();
    if (!this.ws || this.stopping) return;
    this.ws.isAlive = true;
    const interval = this.config?.cleanup?.heartbeatIntervalMs || 30_000;
    this.keepaliveTimer = setInterval(() => this.tickKeepalive(), interval);
  }

  stopKeepalive(): void {
    if (this.keepaliveTimer) clearInterval(this.keepaliveTimer);
    this.keepaliveTimer = null;
  }

  tickKeepalive(): void {
    const ws = this.ws;
    if (!ws || this.stopping) return;
    if (ws.readyState === WebSocket.CLOSING || (ws.readyState === WebSocket.OPEN && !ws.isAlive)) {
      terminateSocket(ws);
      return;
    }
    if (ws.readyState !== WebSocket.OPEN) return;
    ws.isAlive = false;
    try {
      if (typeof ws.ping === 'function') ws.ping();
    } catch {
      // A socket failing mid-ping is caught by the next heartbeat, which terminates it.
    }
    if (this.clientCount <= 0 && !this.legacyHeartbeat) {
      sendJson(ws, { type: 'heartbeat', load: {}, ptys: [] });
    }
  }

  private syncAgentWatch(): void {
    const relayActive = !this.stopping && (this.clientCount > 0 || this.legacyHeartbeat);
    this.agents.setRelayEnabled(relayActive);
    if (!this.stopping && (relayActive || this.notifications.active)) this.agents.start();
    else this.agents.stop();
  }

  setClientCount(value: unknown): void {
    const next = Number.isInteger(value) ? Math.max(0, value as number) : 0;
    if (next === this.clientCount && (next === 0 || this.heartbeatTimer)) {
      this.syncAgentWatch();
      return;
    }
    const wasActive = this.clientCount > 0;
    this.clientCount = next;
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
    if (next > 0) {
      this.sendHeartbeat(true);
      this.heartbeatTimer = setInterval(
        () => this.sendHeartbeat(),
        this.config.cleanup.heartbeatIntervalMs,
      );
    } else if (wasActive) {
      this.sendHeartbeat(true);
    }
    this.syncAgentWatch();
  }

  sendHeartbeat(force = false): void {
    if (!force && this.clientCount <= 0 && !this.legacyHeartbeat) return;
    sendJson(this.ws, hostHeartbeat(this.sessions.summaries()));
  }
}
