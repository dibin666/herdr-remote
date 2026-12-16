// Per-stream WebRTC DataChannel peer state machine on the host connector.
// WSS-first startup (`relay` live immediately, zero initial PTY hold) with
// background WebRTC negotiation and lossless ordered `p2p_cutover` -> `direct`.

import {
  CAPABILITY,
  type DecodedP2pFrame,
  type HostP2pSessionParams,
  type HostReadyP2pConfig,
  type P2pBinaryChunkMeta,
  type P2pFallbackReason,
  type RelayP2pPrepareMessage,
  type RelayP2pProbeResultMessage,
  type RelayP2pSignalMessage,
  type RelayP2pStateMessage,
  sanitizeP2pSignal,
} from 'herdr-remote-relay/protocol';
import { BirthdayHostSession, type BirthdayHostSessionOptions } from './p2p-birthday.js';
import {
  completeHostP2pHello,
  dispatchHostP2pFrame,
  sendHostDirectBinary,
  sendHostDirectBinaryChunk,
  sendHostDirectJson,
} from './p2p-codec.js';
import { DirectEndpointHost, type DirectEndpointHostOptions } from './p2p-endpoint-host.js';
import {
  P2P_DIRECT_HOST_TYPES,
  type P2pAttemptState,
  type WeriftModule,
  buildHostP2pDirectReport,
  buildHostP2pFallbackReport,
  createP2pAttemptState,
  disposeP2pAttempt,
  isHostP2pEnabled,
  isMatchingCutoverAck,
  isValidHostP2pParams,
  loadWeriftModule,
  packRelayOutput,
  toBrowserJsonPayload,
} from './p2p-loader.js';
import {
  type WebRtcHostCallbacks,
  WebRtcHostSession,
  type WebRtcHostSessionOptions,
} from './p2p-webrtc.js';
import { streamOf } from './wire.js';

const CUTOVER_TIMEOUT_MS = 2_000;
const HELLO_AUTH_TIMEOUT_MS = 4_000;
const AUTH_TOKEN_TTL_MS = 30_000;
const MAX_HOLD_BUFFER_BYTES = 4 * 1024 * 1024;
const MAX_EARLY_SIGNALS = 256;

export type StreamTransportState = 'relay' | 'cutover' | 'direct';
type HostDirectSession = WebRtcHostSession | BirthdayHostSession;
type ActiveAttempt = P2pAttemptState<HostDirectSession>;

interface StreamPeer {
  streamId: string;
  state: StreamTransportState;
  activeAttempt: ActiveAttempt | null;
  heldOutput: Array<{ payload: Buffer; streamIndex: number | null }>;
  heldBytes: number;
  cutoverTimer: NodeJS.Timeout | null;
}

export interface P2pPeersLink {
  sendRelayJson(payload: unknown): void;
  sendRelayFrame(frame: Buffer): void;
  sendRelayOutput?(streamId: string, payload: Buffer, streamIndex: number | null): void;
  onClientBinary(streamId: string, bytes: Buffer): void;
  onClientJson(streamId: string, rawText: string): void;
  onClientBinaryChunk?(streamId: string, meta: P2pBinaryChunkMeta, data: Buffer): void;
}

export interface P2pPeersOptions {
  enabled?: boolean;
  directPort?: number;
  iceTcpEnabled?: boolean;
  disableDiscovery?: boolean;
  allowLoopbackForTest?: boolean;
  weriftLoader?: () => Promise<WeriftModule | null>;
  hostOptions?: Partial<Omit<DirectEndpointHostOptions, 'enabled' | 'onPublishStatus' | 'log'>>;
  webrtcOptions?: WebRtcHostSessionOptions;
  birthdayOptions?: BirthdayHostSessionOptions;
  cutoverTimeoutMs?: number;
  helloAuthTimeoutMs?: number;
  maxPayloadBytes?: number;
  debug?: boolean;
}

export class P2pPeers {
  readonly host: DirectEndpointHost;
  private readonly peers = new Map<string, StreamPeer>();
  private readonly weriftLoader: () => Promise<WeriftModule | null>;
  private readonly sessionOptions: Pick<P2pPeersOptions, 'webrtcOptions' | 'birthdayOptions'>;
  private readonly cutoverTimeoutMs: number;
  private readonly helloAuthTimeoutMs: number;
  private readonly maxPayloadBytes: number;
  private readonly debugEnabled: boolean;

  constructor(
    private readonly link: P2pPeersLink,
    options: P2pPeersOptions = {},
  ) {
    const enabled = options.enabled !== false && isHostP2pEnabled();
    this.debugEnabled = options.debug ?? process.env.HERDR_REMOTE_P2P_DEBUG === '1';
    this.weriftLoader =
      options.weriftLoader ?? (enabled ? () => loadWeriftModule() : async () => null);
    this.sessionOptions = {
      webrtcOptions: options.webrtcOptions,
      birthdayOptions: options.birthdayOptions,
    };
    this.cutoverTimeoutMs = options.cutoverTimeoutMs ?? CUTOVER_TIMEOUT_MS;
    this.helloAuthTimeoutMs = options.helloAuthTimeoutMs ?? HELLO_AUTH_TIMEOUT_MS;
    this.maxPayloadBytes = options.maxPayloadBytes ?? 5 * 1024 * 1024;
    this.host = new DirectEndpointHost({
      enabled,
      directPort: options.directPort,
      iceTcpEnabled: options.iceTcpEnabled,
      disableDiscovery: options.disableDiscovery,
      allowLoopbackForTest: options.allowLoopbackForTest,
      ...options.hostOptions,
      onPublishStatus: (status) => this.link.sendRelayJson({ type: 'host_p2p_status', ...status }),
      log: (msg) => this.log(msg),
    });
  }

  get available(): boolean {
    return this.host.available;
  }

  onRelayReady(message: { capabilities?: unknown; p2p?: HostReadyP2pConfig }): Promise<void> {
    if (!this.available) return Promise.resolve();
    const caps = Array.isArray(message.capabilities) ? message.capabilities : [];
    const config =
      message.p2p ??
      (caps.includes(CAPABILITY.p2pWebrtc)
        ? { enabled: true, iceServers: [], companionStunServers: [] }
        : undefined);
    return config?.enabled ? this.host.onRelayReady(config) : Promise.resolve();
  }

  handleProbeResult(message: RelayP2pProbeResultMessage): void {
    this.host.handleProbeResult(message.results);
  }

  initSession(streamId: string, opts: { p2p?: HostP2pSessionParams } = {}): void {
    this.drop(streamId);
    const peer: StreamPeer = {
      streamId,
      state: 'relay',
      activeAttempt: null,
      heldOutput: [],
      heldBytes: 0,
      cutoverTimer: null,
    };
    this.peers.set(streamId, peer);
    if (opts.p2p && this.available) this.startAttempt(peer, opts.p2p);
  }

  getState(streamId: string): StreamTransportState {
    return this.peers.get(streamId)?.state ?? 'relay';
  }

  handlePrepare(message: RelayP2pPrepareMessage): void {
    const streamId = streamOf(message);
    const peer = streamId && this.available ? this.peers.get(streamId) : undefined;
    if (peer) this.startAttempt(peer, message);
  }

  handleSignal(message: RelayP2pSignalMessage): void {
    const streamId = streamOf(message);
    const attempt = streamId ? this.peers.get(streamId)?.activeAttempt : null;
    if (!attempt || attempt.cancelled) return;
    if (attempt.sessionId !== message.sessionId || attempt.attemptId !== message.attemptId) return;
    const signal = sanitizeP2pSignal(message.signal);
    if (!signal) return;
    if (attempt.session) attempt.session.handleRemoteSignal(signal);
    else if (attempt.earlySignals.length < MAX_EARLY_SIGNALS) attempt.earlySignals.push(signal);
  }

  handleState(message: RelayP2pStateMessage): void {
    const streamId = streamOf(message);
    const peer = streamId ? this.peers.get(streamId) : undefined;
    if (!peer || message.mode !== 'relay') return;
    const attempt = peer.activeAttempt;
    if (message.attemptId && attempt?.attemptId !== message.attemptId) return;
    if (message.sessionId && attempt?.sessionId !== message.sessionId) return;
    if (message.fallbackReason) this.log(`stream ${streamId} -> relay (${message.fallbackReason})`);
    this.fallbackToRelay(peer, true);
  }

  sendOutput(streamId: string, payload: Buffer, streamIndex: number | null): void {
    const peer = this.peers.get(streamId);
    if (!peer || peer.state === 'relay') {
      this.sendOutputViaRelay(streamId, payload, streamIndex);
      return;
    }
    if (peer.state === 'cutover') {
      if (peer.heldBytes + payload.length > MAX_HOLD_BUFFER_BYTES) {
        this.fallbackToRelay(peer, true, 'cutover_failed');
        this.sendOutputViaRelay(streamId, payload, streamIndex);
        return;
      }
      peer.heldOutput.push({ payload, streamIndex });
      peer.heldBytes += payload.length;
      return;
    }
    if (
      !sendHostDirectBinary(
        peer.activeAttempt?.session,
        payload,
        Boolean(peer.activeAttempt?.compressEnabled),
      )
    ) {
      this.fallbackToRelay(peer, true, 'disconnected');
      this.sendOutputViaRelay(streamId, payload, streamIndex);
    }
  }

  sendJson(payload: unknown): void {
    if (payload && typeof payload === 'object') {
      const record = payload as Record<string, unknown>;
      const type = typeof record.type === 'string' ? record.type : '';
      const streamId = streamOf(record as { clientId?: unknown; streamId?: unknown });
      const peer = streamId && P2P_DIRECT_HOST_TYPES.has(type) ? this.peers.get(streamId) : null;
      if (peer?.state === 'direct') {
        const browserPayload = toBrowserJsonPayload(record);
        if (!browserPayload) return;
        const attempt = peer.activeAttempt;
        if (sendHostDirectJson(attempt?.session, browserPayload, Boolean(attempt?.compressEnabled)))
          return;
        this.fallbackToRelay(peer, true, 'disconnected');
      }
    }
    this.link.sendRelayJson(payload);
  }

  sendBinaryChunk(streamId: string, meta: P2pBinaryChunkMeta, data: Uint8Array): boolean {
    const peer = this.peers.get(streamId);
    const attempt = peer?.activeAttempt;
    if (peer?.state !== 'direct' || !attempt?.binaryChunksEnabled) return false;
    if (sendHostDirectBinaryChunk(attempt.session, meta, data)) return true;
    this.fallbackToRelay(peer, true, 'disconnected');
    return false;
  }

  sendDirectJson(streamId: string, payload: unknown): void {
    const peer = this.peers.get(streamId);
    const attempt = peer?.activeAttempt;
    if (!peer || !attempt?.session) return;
    if (!sendHostDirectJson(attempt.session, payload, attempt.compressEnabled)) {
      this.fallbackToRelay(peer, true, 'disconnected');
    }
  }

  drop(streamId: string): void {
    const peer = this.peers.get(streamId);
    if (!peer) return;
    this.peers.delete(streamId);
    this.clearCutoverTimer(peer);
    this.closeAttempt(peer);
    peer.heldOutput = [];
    peer.heldBytes = 0;
  }

  stopAll(): void {
    for (const streamId of [...this.peers.keys()]) this.drop(streamId);
    this.host.stop();
  }

  private startAttempt(peer: StreamPeer, params: HostP2pSessionParams): void {
    if (!isValidHostP2pParams(params)) return;
    if (peer.state !== 'relay') this.fallbackToRelay(peer, true);
    else this.closeAttempt(peer);
    if (params.strategy === 'skip_hopeless') {
      this.emitFallbackReport(peer.streamId, params, 'dual_random_symmetric');
      return;
    }

    const attempt = createP2pAttemptState<HostDirectSession>(params, AUTH_TOKEN_TTL_MS);
    peer.activeAttempt = attempt;

    const failUnavailable = (detail?: string) => {
      if (!this.isLive(peer, attempt)) return;
      if (detail) this.log(detail);
      this.closeAttempt(peer);
      this.emitFallbackReport(peer.streamId, attempt, 'host_unavailable');
    };
    void this.weriftLoader()
      .then((werift) => {
        if (!werift) return failUnavailable();
        if (!this.isLive(peer, attempt)) return;
        attempt.session = this.createPeerSession(werift, peer, attempt, params);
        attempt.session.start();
        for (const signal of attempt.earlySignals.splice(0)) {
          if (!this.isLive(peer, attempt)) break;
          attempt.session.handleRemoteSignal(signal);
        }
      })
      .catch((error) => failUnavailable(`failed to load werift: ${(error as Error).message}`));
  }

  private createPeerSession(
    werift: WeriftModule,
    peer: StreamPeer,
    attempt: ActiveAttempt,
    params: HostP2pSessionParams,
  ): HostDirectSession {
    const { streamId } = peer;
    const { sessionId, attemptId } = attempt;
    const callbacks: WebRtcHostCallbacks = {
      onLocalSignal: (signal) => {
        if (!this.isLive(peer, attempt)) return;
        this.link.sendRelayJson({
          type: 'p2p_signal',
          clientId: streamId,
          streamId,
          sessionId,
          attemptId,
          signal,
        });
      },
      onChannelOpen: () => this.handleChannelOpen(peer, attempt),
      onFrame: (frame) => this.handleChannelFrame(peer, attempt, frame),
      onFailure: (reason) => {
        if (this.isLive(peer, attempt)) this.fallbackToRelay(peer, true, reason);
      },
      onBrowserNatDetected: (natType, stride) => {
        attempt.browserNatType = natType;
        this.log(
          `stream ${streamId} browser NAT: ${natType}${stride ? ` (stride ${stride})` : ''}`,
        );
      },
      log: (msg) => this.log(msg),
    };
    const ctx = this.host.getContext();
    return params.strategy === 'birthday_punch'
      ? new BirthdayHostSession(werift, params, ctx, callbacks, this.sessionOptions.birthdayOptions)
      : new WebRtcHostSession(werift, params, ctx, callbacks, this.sessionOptions.webrtcOptions);
  }

  private handleChannelOpen(peer: StreamPeer, attempt: ActiveAttempt): void {
    if (!this.isLive(peer, attempt)) return;
    if (attempt.authTimer) clearTimeout(attempt.authTimer);
    attempt.authTimer = setTimeout(() => {
      attempt.authTimer = null;
      if (this.isLive(peer, attempt) && !attempt.authenticated) {
        this.fallbackToRelay(peer, true, 'timeout');
      }
    }, this.helloAuthTimeoutMs);
    attempt.authTimer.unref?.();
  }

  private handleChannelFrame(
    peer: StreamPeer,
    attempt: ActiveAttempt,
    frame: DecodedP2pFrame,
  ): void {
    if (!this.isLive(peer, attempt)) return;
    if (!attempt.authenticated) {
      const outcome = completeHostP2pHello(attempt, frame);
      if (outcome !== 'ok') {
        this.fallbackToRelay(peer, true, outcome);
        return;
      }
      this.log(`direct WebRTC authenticated for ${peer.streamId} (${attempt.attemptId})`);
      this.beginCutover(peer, attempt);
      return;
    }
    dispatchHostP2pFrame(frame, {
      maxPayloadBytes: this.maxPayloadBytes,
      isMatchingCutoverAck: (text) => isMatchingCutoverAck(attempt, text),
      onCutoverAck: () => peer.state === 'cutover' && this.activateDirect(peer, attempt),
      onBinary: (bytes) => this.link.onClientBinary(peer.streamId, bytes),
      onBinaryChunk: (meta, data) => this.link.onClientBinaryChunk?.(peer.streamId, meta, data),
      onJson: (text) => this.link.onClientJson(peer.streamId, text),
      onDecodeError: (error) => {
        this.log(`failed to decode P2P frame on ${peer.streamId}: ${error.message}`);
        this.fallbackToRelay(peer, true, 'disconnected');
      },
    });
  }

  private beginCutover(peer: StreamPeer, attempt: ActiveAttempt): void {
    this.clearCutoverTimer(peer);
    peer.state = 'cutover';
    const { streamId } = peer;
    const { sessionId, attemptId } = attempt;
    this.link.sendRelayJson({
      type: 'p2p_cutover',
      clientId: streamId,
      streamId,
      sessionId,
      attemptId,
    });
    peer.cutoverTimer = setTimeout(() => {
      peer.cutoverTimer = null;
      if (this.peers.get(streamId) === peer && peer.state === 'cutover') {
        this.fallbackToRelay(peer, true, 'cutover_failed');
      }
    }, this.cutoverTimeoutMs);
    peer.cutoverTimer.unref?.();
  }

  private activateDirect(peer: StreamPeer, attempt: ActiveAttempt): void {
    this.clearCutoverTimer(peer);
    peer.state = 'direct';
    const buffered = peer.heldOutput.splice(0);
    peer.heldBytes = 0;
    for (let i = 0; i < buffered.length; i += 1) {
      if (sendHostDirectBinary(attempt.session, buffered[i].payload, attempt.compressEnabled)) {
        continue;
      }
      this.fallbackToRelay(peer, true, 'disconnected');
      for (let j = i; j < buffered.length; j += 1) {
        this.sendOutputViaRelay(peer.streamId, buffered[j].payload, buffered[j].streamIndex);
      }
      return;
    }
    const session = attempt.session;
    if (!session) return;
    void session
      .getTransportDetails()
      .then((stats) => {
        if (!this.isLive(peer, attempt) || peer.state !== 'direct') return;
        const { sessionId, attemptId, browserNatType, strategy } = attempt;
        const hostNatType = this.host.getContext().natType;
        this.link.sendRelayJson(
          buildHostP2pDirectReport({
            streamId: peer.streamId,
            sessionId,
            attemptId,
            hostNatType,
            browserNatType,
            strategy,
            stats,
          }),
        );
      })
      .catch((error) => this.log(`failed to collect WebRTC stats: ${(error as Error).message}`));
  }

  private fallbackToRelay(
    peer: StreamPeer,
    closeAttempt: boolean,
    reportReason?: P2pFallbackReason,
  ): void {
    const attempt = peer.activeAttempt;
    this.clearCutoverTimer(peer);
    peer.state = 'relay';
    if (closeAttempt) this.closeAttempt(peer);
    for (const item of peer.heldOutput.splice(0)) {
      this.sendOutputViaRelay(peer.streamId, item.payload, item.streamIndex);
    }
    peer.heldBytes = 0;
    if (reportReason && attempt) this.emitFallbackReport(peer.streamId, attempt, reportReason);
  }

  private emitFallbackReport(
    streamId: string,
    info: Pick<ActiveAttempt, 'sessionId' | 'attemptId' | 'strategy' | 'browserNatType'>,
    fallbackReason: P2pFallbackReason,
  ): void {
    const hostNatType = this.host.getContext().natType;
    this.link.sendRelayJson(
      buildHostP2pFallbackReport({ streamId, ...info, hostNatType, fallbackReason }),
    );
  }

  private isLive(peer: StreamPeer, attempt: ActiveAttempt): boolean {
    return (
      !attempt.cancelled && peer.activeAttempt === attempt && this.peers.get(peer.streamId) === peer
    );
  }

  private sendOutputViaRelay(streamId: string, payload: Buffer, streamIndex: number | null): void {
    if (this.link.sendRelayOutput) this.link.sendRelayOutput(streamId, payload, streamIndex);
    else this.link.sendRelayFrame(packRelayOutput(streamId, payload, streamIndex));
  }
  private closeAttempt(peer: StreamPeer): void {
    const attempt = peer.activeAttempt;
    if (!attempt) return;
    peer.activeAttempt = null;
    disposeP2pAttempt(attempt);
  }

  private clearCutoverTimer(peer: StreamPeer): void {
    if (peer.cutoverTimer) {
      clearTimeout(peer.cutoverTimer);
      peer.cutoverTimer = null;
    }
  }

  private log(message: string): void {
    if (this.debugEnabled) process.stderr.write(`herdr-remote p2p: ${message}\n`);
  }
}
