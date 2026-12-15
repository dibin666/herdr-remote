// Browser-side direct WebTransport (HTTP/3 QUIC) transport with parallel
// endpoint racing, priority direct connect, lossless cutover from relay,
// automatic relay fallback, and background retry.

import type { ClientJsonMessage, ServerJsonMessage } from '@protocol/messages';
import {
  P2P_CONNECT_TIMEOUT_MS,
  P2P_RETRY_INITIAL_MS,
  P2P_RETRY_MAX_MS,
  type P2pBootstrapConfig,
  type P2pDirectEndpoint,
  P2pStreamDecoder,
  type P2pTransportDetails,
  type TransportMode,
  encodeP2pStreamBinary,
  encodeP2pStreamJson,
} from '@protocol/p2p';
import {
  type BrowserWebTransport,
  type DialRaceHandle,
  decodeBase64Sha256,
  getWebTransportCtor,
  orderEndpoints,
  startEndpointRace,
} from './webTransportDial';

/** Allow a slow direct QUIC dial a few extra seconds to finish in background. */
const LATE_OPEN_GRACE_MS = 4_000;
/** Backpressure ceiling on queued outgoing bytes before falling back to relay. */
const MAX_STREAM_BUFFERED_BYTES = 16 * 1024 * 1024;

export interface P2pTransportCallbacks {
  sendRelayRetry(): void;
  sendRelayTransport(
    mode: 'direct' | 'relay',
    meta: { sessionId?: string; reason?: string } & P2pTransportDetails,
  ): void;
  onBeforeCutover(): void;
  onBinaryData(data: Uint8Array): void;
  onServerJson(msg: ServerJsonMessage): void;
  onStateChange(mode: TransportMode, details: P2pTransportDetails): void;
}

export class P2pTransport {
  private mode: TransportMode = 'relay';
  private details: P2pTransportDetails = {};
  private supported = false;
  private activeSessionId: string | null = null;
  private activeEndpoint: P2pDirectEndpoint | null = null;
  private wt: BrowserWebTransport | null = null;
  private writer: WritableStreamDefaultWriter<Uint8Array> | null = null;
  private reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  private activeRace: DialRaceHandle | null = null;
  private queuedBytes = 0;
  private writeChain = Promise.resolve();
  private decoder = new P2pStreamDecoder();
  private priorityTimer: ReturnType<typeof setTimeout> | null = null;
  private lateGraceTimer: ReturnType<typeof setTimeout> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private retryAttempts = 0;
  private attemptInFlight = false;

  constructor(private readonly callbacks: P2pTransportCallbacks) {}

  public static isBrowserSupported(): boolean {
    return getWebTransportCtor() !== null;
  }

  public getMode(): TransportMode {
    return this.mode;
  }

  public getDetails(): P2pTransportDetails {
    return { ...this.details };
  }

  public isDirect(): boolean {
    return this.mode === 'direct' && this.wt !== null && this.writer !== null;
  }

  public canRetry(): boolean {
    return this.supported && this.mode === 'relay' && P2pTransport.isBrowserSupported();
  }

  public getBufferedAmount(): number {
    return this.queuedBytes;
  }

  /** Set passive non-direct mode (local relay, or remote relay without direct support). */
  public setStaticMode(mode: 'local' | 'relay', reason?: string): void {
    this.stop(false);
    this.supported = false;
    this.updateState(mode, reason ? { fallbackReason: reason } : {});
  }

  /** Begin priority direct WebTransport dial for a newly established or restarted session. */
  public start(bootstrap: P2pBootstrapConfig): void {
    this.stop(false);
    this.supported = bootstrap.enabled;
    this.retryAttempts = 0;

    if (!bootstrap.enabled) {
      this.updateState('relay', {});
      return;
    }
    if (!P2pTransport.isBrowserSupported()) {
      this.supported = false;
      this.updateState('relay', { fallbackReason: 'webtransport_unsupported' });
      this.callbacks.sendRelayTransport('relay', {
        sessionId: bootstrap.sessionId,
        reason: 'webtransport_unsupported',
      });
      return;
    }

    this.updateState('connecting', {});
    void this.beginAttempt(bootstrap, true);
  }

  /** Handle a relay-issued retry bundle while staying live on relay. */
  public handleRetryReady(bootstrap: P2pBootstrapConfig): void {
    if (!bootstrap.enabled || !P2pTransport.isBrowserSupported()) return;
    if (this.mode === 'direct') return;
    this.supported = true;
    this.clearRetryTimer();
    void this.beginAttempt(bootstrap, false);
  }

  /** Request a fresh background direct-connect attempt while staying live on relay. */
  public retryNow(): void {
    if (!this.canRetry() || this.attemptInFlight) return;
    this.clearRetryTimer();
    this.callbacks.sendRelayRetry();
  }

  public handleCutover(sessionId: string): void {
    if (sessionId !== this.activeSessionId || !this.wt || !this.writer) return;
    this.callbacks.onBeforeCutover();
    if (!this.sendPacket(encodeP2pStreamJson({ type: 'p2p_cutover_ack', sessionId }))) {
      this.failAttempt('cutover_send_failed');
      return;
    }
    this.activateDirect(sessionId);
  }

  public handleSilentDrop(): void {
    if (this.mode !== 'direct') return;
    this.failAttempt('probe_timeout');
  }

  public sendBinary(data: Uint8Array): boolean {
    if (!this.isDirect()) return false;
    if (this.sendPacket(encodeP2pStreamBinary(data))) return true;
    this.failAttempt('send_failed');
    return false;
  }

  public sendJson(msg: ClientJsonMessage): boolean {
    if (!this.isDirect()) return false;
    if (this.sendPacket(encodeP2pStreamJson(msg))) return true;
    this.failAttempt('send_failed');
    return false;
  }

  public stop(resetMode = true): void {
    this.clearAllTimers();
    this.teardownTransport();
    this.activeSessionId = null;
    this.attemptInFlight = false;
    if (resetMode) {
      this.supported = false;
      this.retryAttempts = 0;
      this.updateState('relay', {});
    }
  }

  private async beginAttempt(bootstrap: P2pBootstrapConfig, isPriority: boolean): Promise<void> {
    this.clearAttemptTimers();
    this.teardownTransport();
    this.activeSessionId = bootstrap.sessionId;
    this.attemptInFlight = true;
    this.decoder.reset();

    const ctor = getWebTransportCtor();
    if (!ctor) {
      this.failAttempt('webtransport_unsupported');
      return;
    }
    const certHashBytes = decodeBase64Sha256(bootstrap.certHash);
    if (!certHashBytes) {
      this.failAttempt('invalid_cert_hash');
      return;
    }
    const ordered = orderEndpoints(bootstrap.endpoints);
    if (ordered.length === 0) {
      this.failAttempt('no_endpoints');
      return;
    }

    const connectTimeoutMs = bootstrap.connectTimeoutMs || P2P_CONNECT_TIMEOUT_MS;
    if (isPriority) {
      this.priorityTimer = setTimeout(() => {
        this.priorityTimer = null;
        if (this.activeSessionId !== bootstrap.sessionId || this.mode !== 'connecting') return;
        // Switch user onto relay after the short priority window while letting
        // an in-flight direct QUIC handshake finish in background.
        this.updateState('relay', { fallbackReason: 'timeout' });
        this.callbacks.sendRelayTransport('relay', {
          sessionId: bootstrap.sessionId,
          reason: 'priority_timeout',
        });
      }, connectTimeoutMs);
    }

    this.lateGraceTimer = setTimeout(() => {
      this.lateGraceTimer = null;
      if (this.activeSessionId === bootstrap.sessionId && this.mode !== 'direct') {
        this.failAttempt('timeout');
      }
    }, connectTimeoutMs + LATE_OPEN_GRACE_MS);

    const race = startEndpointRace(ctor, ordered, certHashBytes);
    this.activeRace = race;
    const winner = await race.promise;
    if (this.activeRace === race) this.activeRace = null;
    if (this.activeSessionId !== bootstrap.sessionId) {
      winner?.wt.close();
      return;
    }
    if (!winner) {
      this.failAttempt('connect_failed');
      return;
    }

    this.wt = winner.wt;
    this.activeEndpoint = winner.endpoint;
    const activeWt = winner.wt;
    void activeWt.closed.then(
      () => {
        if (this.wt === activeWt) this.failAttempt('stream_closed');
      },
      () => {
        if (this.wt === activeWt) this.failAttempt('stream_closed');
      },
    );

    try {
      const bidi = await activeWt.createBidirectionalStream();
      if (this.wt !== activeWt || this.activeSessionId !== bootstrap.sessionId) {
        activeWt.close();
        return;
      }
      this.reader = bidi.readable.getReader();
      this.writer = bidi.writable.getWriter();
      void this.readLoop(activeWt, bootstrap.sessionId, this.reader);
      if (
        !this.sendPacket(
          encodeP2pStreamJson({
            type: 'p2p_hello',
            sessionId: bootstrap.sessionId,
            token: bootstrap.token,
          }),
        )
      ) {
        this.failAttempt('hello_send_failed');
      }
    } catch {
      if (this.wt === activeWt) this.failAttempt('stream_open_failed');
    }
  }

  private async readLoop(
    activeWt: BrowserWebTransport,
    sessionId: string,
    reader: ReadableStreamDefaultReader<Uint8Array>,
  ): Promise<void> {
    try {
      while (this.wt === activeWt && this.activeSessionId === sessionId) {
        const { value, done } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        let frames: ReturnType<P2pStreamDecoder['push']>;
        try {
          frames = this.decoder.push(value);
        } catch {
          if (this.wt === activeWt) this.failAttempt('frame_error');
          return;
        }
        for (const frame of frames) {
          if (this.wt !== activeWt) return;
          if (frame.kind === 'binary') {
            this.callbacks.onBinaryData(frame.data);
            continue;
          }
          let msg: ServerJsonMessage | { type: 'p2p_ready'; sessionId?: string };
          try {
            msg = JSON.parse(frame.text);
          } catch {
            continue;
          }
          if (!msg || typeof msg !== 'object') continue;
          if (msg.type === 'p2p_ready') {
            if (msg.sessionId === sessionId) this.activateDirect(sessionId);
            continue;
          }
          this.callbacks.onServerJson(msg as ServerJsonMessage);
        }
      }
    } catch {
      // QUIC stream reset or closed by peer.
    }
    if (this.wt === activeWt) this.failAttempt('stream_closed');
  }

  private activateDirect(sessionId: string): void {
    this.clearAttemptTimers();
    this.clearRetryTimer();
    this.retryAttempts = 0;
    this.attemptInFlight = false;
    const info: P2pTransportDetails = {
      protocol: 'quic',
      ...(this.activeEndpoint
        ? { endpointScope: this.activeEndpoint.scope, ipVersion: this.activeEndpoint.ipVersion }
        : {}),
    };
    this.updateState('direct', info);
    this.callbacks.sendRelayTransport('direct', { sessionId, ...info });
  }

  private failAttempt(reason: string): void {
    const sessionId = this.activeSessionId ?? undefined;
    const shouldNotifyRelay =
      this.mode === 'connecting' || this.mode === 'direct' || Boolean(sessionId);
    this.clearAttemptTimers();
    this.teardownTransport();
    this.activeSessionId = null;
    this.attemptInFlight = false;
    this.updateState('relay', { fallbackReason: reason });
    if (shouldNotifyRelay) {
      this.callbacks.sendRelayTransport('relay', { sessionId, reason });
    }
    if (this.supported) this.scheduleRetry();
  }

  private scheduleRetry(): void {
    if (this.retryTimer || !this.supported) return;
    const delay = Math.min(
      P2P_RETRY_MAX_MS,
      Math.floor(P2P_RETRY_INITIAL_MS * 2 ** this.retryAttempts),
    );
    this.retryAttempts += 1;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (this.canRetry() && !this.attemptInFlight) this.callbacks.sendRelayRetry();
    }, delay);
  }

  private sendPacket(packet: Uint8Array): boolean {
    const writer = this.writer;
    const activeWt = this.wt;
    if (!writer || !activeWt) return false;
    if (this.queuedBytes + packet.byteLength > MAX_STREAM_BUFFERED_BYTES) return false;
    this.queuedBytes += packet.byteLength;
    this.writeChain = this.writeChain
      .then(() => {
        if (this.writer !== writer) return;
        return writer.write(packet);
      })
      .catch(() => {
        if (this.wt === activeWt) this.failAttempt('send_failed');
      })
      .finally(() => {
        this.queuedBytes = Math.max(0, this.queuedBytes - packet.byteLength);
      });
    return true;
  }

  private updateState(mode: TransportMode, details: P2pTransportDetails = {}): void {
    const changed =
      this.mode !== mode ||
      this.details.endpointScope !== details.endpointScope ||
      this.details.protocol !== details.protocol ||
      this.details.ipVersion !== details.ipVersion ||
      this.details.fallbackReason !== details.fallbackReason;
    this.mode = mode;
    this.details = details;
    if (changed) this.callbacks.onStateChange(mode, { ...details });
  }

  private teardownTransport(): void {
    const race = this.activeRace;
    this.activeRace = null;
    race?.cancel();

    const reader = this.reader;
    const writer = this.writer;
    const wt = this.wt;
    this.reader = null;
    this.writer = null;
    this.wt = null;
    this.activeEndpoint = null;
    this.queuedBytes = 0;
    this.decoder.reset();

    if (reader) {
      reader.cancel().catch(() => {
        // Reader already closed.
      });
    }
    if (writer) {
      writer.abort().catch(() => {
        // Writer already closed.
      });
    }
    if (wt) {
      try {
        wt.close();
      } catch {
        // Transport already closed.
      }
    }
  }

  private clearAttemptTimers(): void {
    if (this.priorityTimer) clearTimeout(this.priorityTimer);
    if (this.lateGraceTimer) clearTimeout(this.lateGraceTimer);
    this.priorityTimer = null;
    this.lateGraceTimer = null;
  }

  private clearRetryTimer(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }

  private clearAllTimers(): void {
    this.clearAttemptTimers();
    this.clearRetryTimer();
  }
}
