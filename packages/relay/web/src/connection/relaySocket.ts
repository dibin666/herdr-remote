// The socket under a client adapter: connecting, noticing a dead link,
// reconnecting with backoff, and batching keystrokes into as few frames as
// possible. What the messages mean is the subclass's business.

import type { ClientJsonMessage, ServerJsonMessage } from '@protocol/messages';
import type { P2pBinaryChunkMeta } from '@protocol/p2p';
import type {
  ConnectionConfig,
  ConnectionState,
  E2eeStatus,
  P2pTransportDetails,
  TransportMode,
} from './types';
import { AdapterEvents } from './adapterEvents';
import { encodeStringToBytes } from '@/shared/keys/keyEncoder';
import { ClientE2eeTransport } from './e2ee';
import { type BinarySendSink, InputQueue } from './inputQueue';
import { P2pTransport } from './p2pTransport';
import { RELAY_ONLY_CLIENT_TYPES, readSocketBinary, resolveWsUrl } from './wsUrl';

/** How long a ping may go unanswered before the socket is written off. */
const PROBE_TIMEOUT_MS = 3000;
/** A connection attempt still pending after this long is stuck, not slow. */
const CONNECT_STALL_MS = 10000;
/** Wake events arrive in bursts (visibility, focus and pageshow together). */
const WAKE_MIN_INTERVAL_MS = 1500;

export abstract class RelaySocket extends AdapterEvents {
  private ws: WebSocket | null = null;
  protected config: ConnectionConfig;
  private state: ConnectionState = 'disconnected';
  protected reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private pingTimestamp: number | null = null;
  // Wall-clock times: performance.now() can stand still while a phone sleeps,
  // and sleep is exactly what these measure across.
  private lastInboundAt = 0;
  private pingSentAt: number | null = null;
  private connectStartedAt = 0;
  private lastWakeConnectAt = 0;
  private probeTimer: ReturnType<typeof setTimeout> | null = null;
  private rejectedByRelay = false;
  private isManuallyClosed = false;
  protected authFailureDetail: string | null = null;
  protected authFailureCode: string | null = null;
  protected temporaryFailureCode: string | null = null;
  protected readonly p2p: P2pTransport;
  protected readonly e2ee: ClientE2eeTransport;
  private input: InputQueue;

  protected terminalCols = 80;
  protected terminalRows = 24;

  constructor(config: ConnectionConfig) {
    super();
    this.config = { ...config };
    this.e2ee = new ClientE2eeTransport({
      getPsk: () => this.config.e2eeKey,
      sendRawJson: (msg) => this.sendRelayOnlyJson(msg),
      sendRawBinary: (bytes) => {
        if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(bytes);
      },
      onDecryptedBinary: (bytes) => this.emit('binaryData', bytes),
      onDecryptedJson: (msg) => this.handleServerMessage(msg),
      onStatusChange: (status) => this.emit('e2eeChange', status),
    });
    this.p2p = new P2pTransport({
      sendRelayRetry: (reason) =>
        this.sendRelayOnlyJson({ type: 'p2p_retry', ...(reason ? { reason } : {}) }),
      sendRelaySignal: (sessionId, attemptId, signal) =>
        this.sendRelayOnlyJson({ type: 'p2p_signal', sessionId, attemptId, signal }),
      sendRelayReport: (report) => this.sendRelayOnlyJson({ type: 'p2p_report', ...report }),
      onBeforeCutover: () => this.flushInput(),
      onBinaryData: (data) => {
        this.lastInboundAt = Date.now();
        this.emit('binaryData', data);
      },
      onBinaryChunk: (meta, data) => {
        this.lastInboundAt = Date.now();
        this.handleBinaryChunk(meta, data);
      },
      onServerJson: (msg) => {
        this.lastInboundAt = Date.now();
        if (msg.type === 'pong') this.handlePong();
        else this.handleServerMessage(msg);
      },
      onStateChange: (mode, details) => {
        this.emit('transportChange', mode, details);
        if (mode === 'direct') this.sendPing();
      },
    });
    this.input = new InputQueue(() => this.activeBinarySink());
  }

  /** The first message on a fresh socket. */
  public abstract sendHello(): void;

  /** Every JSON message from the relay except `pong`, which is answered here. */
  protected abstract handleServerMessage(msg: ServerJsonMessage): void;

  /** Binary file/paste chunk frames arriving directly over WebRTC DataChannel (0x04). */
  protected handleBinaryChunk(_meta: P2pBinaryChunkMeta, _data: Uint8Array): void {}

  public updateConfig(partialConfig: Partial<ConnectionConfig>): void {
    this.config = { ...this.config, ...partialConfig };
  }

  public getConfig(): ConnectionConfig {
    return { ...this.config };
  }

  public getState(): ConnectionState {
    return this.state;
  }

  public getTransportMode(): TransportMode {
    return this.p2p.getMode();
  }

  public getTransportDetails(): P2pTransportDetails {
    return this.p2p.getDetails();
  }

  public getE2eeStatus(): E2eeStatus {
    return this.e2ee.getStatus();
  }

  public retryP2p(): void {
    this.p2p.retryNow();
  }

  protected setState(newState: ConnectionState, detail?: string, code?: string): void {
    if (this.state !== newState) {
      this.state = newState;
      this.emit('stateChange', newState, detail, code);
    }
  }

  public connect(dimensions?: { cols: number; rows: number }): void {
    if (dimensions) {
      this.terminalCols = dimensions.cols;
      this.terminalRows = dimensions.rows;
    }

    if (
      this.ws &&
      (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)
    ) {
      return;
    }

    // A socket that is still CLOSING would otherwise keep its handlers alive and
    // report its close *after* the replacement is live. Detach it now.
    this.teardownSocket(1000, 'Replaced by a new connection');

    this.isManuallyClosed = false;
    this.authFailureDetail = null;
    this.authFailureCode = null;
    this.temporaryFailureCode = null;
    this.rejectedByRelay = false;
    this.clearTimers();
    this.setState('connecting');

    try {
      const url = resolveWsUrl(this.config.wsUrl);
      const socket = new WebSocket(url);
      this.ws = socket;
      this.connectStartedAt = Date.now();
      socket.binaryType = 'arraybuffer';

      // Bind handlers to this socket instance so delayed events from a replaced
      // socket can never mutate adapter state or spawn a duplicate session.
      socket.onopen = () => {
        if (!this.isStaleSocket(socket)) this.handleOpen();
      };
      socket.onmessage = (event) => {
        if (!this.isStaleSocket(socket)) void this.handleMessage(event);
      };
      socket.onerror = (event) => {
        if (!this.isStaleSocket(socket)) this.handleError(event);
      };
      socket.onclose = (event) => {
        if (!this.isStaleSocket(socket)) this.handleClose(event);
      };
    } catch (err) {
      this.setState(
        'error',
        err instanceof Error ? err.message : 'Connection failed',
        'connection_failed',
      );
      this.scheduleReconnect();
    }
  }

  private isStaleSocket(socket: WebSocket): boolean {
    return this.ws !== socket;
  }

  /** Drop the current socket silently so late close events never reach the adapter. */
  private teardownSocket(code = 1000, reason = 'Client closed the connection'): void {
    this.input.clear();
    this.e2ee.reset();
    this.p2p.stop();
    const socket = this.ws;
    if (!socket) return;
    this.ws = null;
    socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null;
    try {
      if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
        socket.close(code, reason);
      }
    } catch {
      // A socket that refuses to close is already unusable; nothing to salvage.
    }
  }

  public disconnect(): void {
    this.isManuallyClosed = true;
    this.clearTimers();
    this.input.clear();
    this.teardownSocket(1000, 'User initiated disconnect');
    this.setState('disconnected');
  }

  /** Atomically swap credentials and rebuild the connection without close/connect races. */
  public reconnectWith(partialConfig: Partial<ConnectionConfig>): void {
    this.updateConfig(partialConfig);
    this.clearTimers();
    this.teardownSocket(1000, 'Reconnecting with new credentials');
    this.isManuallyClosed = false;
    this.reconnectAttempts = 0;
    this.authFailureDetail = null;
    this.authFailureCode = null;
    this.temporaryFailureCode = null;
    this.connect();
  }

  /**
   * Recover when the page wakes or comes back online. Live-looking sockets are
   * probed rather than blindly dropped so a healthy PTY keeps its tab state.
   */
  public wake(reason: string): void {
    if (
      this.isManuallyClosed ||
      !this.config.autoReconnect ||
      this.authFailureDetail ||
      this.rejectedByRelay
    ) {
      return;
    }
    const now = Date.now();
    const socket = this.ws;

    if (!socket) {
      if (now - this.lastWakeConnectAt < WAKE_MIN_INTERVAL_MS) return;
      this.lastWakeConnectAt = now;
      this.reconnectAttempts = 0;
      this.connect();
      return;
    }

    if (socket.readyState === WebSocket.CONNECTING) {
      if (now - this.connectStartedAt > CONNECT_STALL_MS)
        this.dropStaleSocket('connection_stalled');
      return;
    }

    if (
      socket.readyState === WebSocket.OPEN &&
      now - this.lastInboundAt > this.pingIntervalMs() + 2000
    ) {
      this.probeLiveness();
    } else if (socket.readyState === WebSocket.OPEN) {
      if (reason === 'online') this.p2p.handleOnline();
      else if (this.p2p.canAutoRetry()) this.p2p.retryNow(false);
    }
  }

  private pingIntervalMs(): number {
    return this.config.pingIntervalMs || 10000;
  }

  /** Pings, and gives the socket up if nothing at all comes back in time. */
  private probeLiveness(): void {
    const socket = this.ws;
    if (!socket || socket.readyState !== WebSocket.OPEN || this.probeTimer) return;
    const probedDirect = this.p2p.isDirect();
    const sentAt = Date.now();
    this.sendPing();
    this.probeTimer = setTimeout(() => {
      this.probeTimer = null;
      if (this.ws !== socket) return;
      if (this.lastInboundAt < sentAt) {
        if (probedDirect && this.p2p.isDirect()) {
          // Direct DataChannel went silent; fall back to the still-open relay
          // socket and probe it before declaring the whole session dead.
          this.p2p.handleSilentDrop();
          this.probeLiveness();
          return;
        }
        this.dropStaleSocket('connection_stale');
      }
    }, PROBE_TIMEOUT_MS);
  }

  private dropStaleSocket(code: string): void {
    this.clearTimers();
    this.teardownSocket(4000, 'Connection went silent');
    this.setState('reconnecting', 'The connection went silent. Reconnecting...', code);
    this.reconnectAttempts = 0;
    this.lastWakeConnectAt = Date.now();
    this.connect();
  }

  private handleOpen(): void {
    this.lastInboundAt = Date.now();
    this.sendHello();
    this.startHeartbeat();
  }

  private async handleMessage(event: MessageEvent): Promise<void> {
    this.lastInboundAt = Date.now();
    if (typeof event.data === 'string') {
      try {
        const msg = JSON.parse(event.data) as ServerJsonMessage;
        if (msg.type === 'pong') this.handlePong();
        else if (msg.type === 'e2ee_init') this.e2ee.handleInit(msg);
        else if (msg.type === 'e2ee_msg') this.e2ee.handleRelayMsg(msg);
        else this.handleServerMessage(msg);
      } catch (e) {
        console.warn('Received unparseable text frame from server:', e);
      }
      return;
    }
    if (event.data instanceof ArrayBuffer) {
      this.e2ee.handleRelayBinary(new Uint8Array(event.data));
      return;
    }
    const bytes = await readSocketBinary(event.data);
    if (bytes) this.e2ee.handleRelayBinary(bytes);
  }

  private handlePong(): void {
    if (this.pingTimestamp) {
      const rtt = Math.max(0, performance.now() - this.pingTimestamp);
      this.pingTimestamp = null;
      this.emit('rttUpdate', Math.round(rtt));
    }
  }

  private handleError(event: Event): void {
    console.error('WebSocket error:', event);
    this.emit('error', { code: 'WS_ERROR', message: 'WebSocket connection error' });
  }

  private handleClose(event: CloseEvent): void {
    this.clearTimers();
    this.e2ee.reset();
    this.p2p.stop();
    this.ws = null;

    if (this.authFailureDetail) {
      this.setState('error', this.authFailureDetail, this.authFailureCode ?? undefined);
      return;
    }
    if (event.code === 1008 && this.temporaryFailureCode) {
      this.setState(
        'reconnecting',
        event.reason || 'The relay is temporarily unavailable',
        this.temporaryFailureCode,
      );
      this.scheduleReconnect();
      return;
    }
    if (event.code === 1008) {
      this.rejectedByRelay = true;
      this.setState(
        'error',
        event.reason || 'The relay rejected the connection',
        String(event.code),
      );
      return;
    }

    if (!this.isManuallyClosed && this.config.autoReconnect) {
      this.setState(
        'reconnecting',
        `Connection closed (${event.code}). Retrying...`,
        'connection_closed',
      );
      this.scheduleReconnect();
    } else {
      this.setState('disconnected', `Closed: ${event.reason || event.code}`, 'connection_closed');
    }
  }

  private scheduleReconnect(): void {
    if (this.isManuallyClosed || !this.config.autoReconnect) return;

    if (
      this.config.maxReconnectAttempts > 0 &&
      this.reconnectAttempts >= this.config.maxReconnectAttempts
    ) {
      this.setState('error', 'Max reconnect attempts reached');
      return;
    }

    this.reconnectAttempts++;
    // Exponential backoff with jitter
    const base = this.config.reconnectIntervalMs || 2000;
    const maxBackoff = 30000;
    const delay = Math.min(
      maxBackoff,
      Math.floor(base * 1.5 ** (this.reconnectAttempts - 1) + Math.random() * 500),
    );

    this.reconnectTimer = setTimeout(() => {
      this.connect();
    }, delay);
  }

  private startHeartbeat(): void {
    if (this.pingTimer) clearInterval(this.pingTimer);
    const interval = this.pingIntervalMs();
    this.pingSentAt = null;

    this.pingTimer = setInterval(() => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
      // A ping that met a whole interval of silence earns a probe, not a
      // drop: a background tab's timers fire late, and the answer may be in
      // flight.
      if (
        this.pingSentAt !== null &&
        this.lastInboundAt < this.pingSentAt &&
        Date.now() - this.pingSentAt >= interval
      ) {
        this.probeLiveness();
        return;
      }
      this.sendPing();
    }, interval);
  }

  private clearTimers(): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.pingTimer) clearInterval(this.pingTimer);
    if (this.probeTimer) clearTimeout(this.probeTimer);
    this.reconnectTimer = this.pingTimer = this.probeTimer = null;
  }

  public sendPing(): void {
    this.pingTimestamp = performance.now();
    this.pingSentAt = Date.now();
    this.sendJson({ type: 'ping' });
  }

  private sendRelayOnlyJson(msg: ClientJsonMessage): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }

  private activeBinarySink(): BinarySendSink | null {
    if (this.p2p.isDirect()) {
      return {
        bufferedAmount: this.p2p.getBufferedAmount(),
        send: (bytes) => {
          if (!this.p2p.sendBinary(bytes) && this.ws?.readyState === WebSocket.OPEN) {
            this.e2ee.sendRelayBinary(bytes);
          }
        },
      };
    }
    const socket = this.ws;
    if (!socket || socket.readyState !== WebSocket.OPEN) return null;
    return {
      bufferedAmount: socket.bufferedAmount ?? 0,
      send: (bytes) => {
        if (this.ws === socket && socket.readyState === WebSocket.OPEN) {
          this.e2ee.sendRelayBinary(bytes);
        }
      },
    };
  }

  protected sendBinaryChunk(meta: P2pBinaryChunkMeta, data: Uint8Array): boolean {
    this.flushInput();
    return this.p2p.sendBinaryChunk(meta, data);
  }

  public sendJson(msg: ClientJsonMessage): void {
    // Flush queued input before control messages so resize/control frames do
    // not interleave ahead of earlier keystrokes.
    this.flushInput();
    if (!RELAY_ONLY_CLIENT_TYPES.has(msg.type) && this.p2p.sendJson(msg)) return;
    if (this.ws?.readyState === WebSocket.OPEN) this.e2ee.sendRelayJson(msg);
  }

  public sendInput(data: Uint8Array | ArrayBuffer): void {
    this.input.push(data);
  }

  public flushInput(): void {
    this.input.flush();
  }

  public sendBinary(data: Uint8Array | ArrayBuffer): void {
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    if (this.p2p.sendBinary(bytes)) return;
    if (this.ws?.readyState === WebSocket.OPEN) this.e2ee.sendRelayBinary(bytes);
  }

  public sendText(text: string): void {
    this.sendInput(encodeStringToBytes(text));
  }
}
