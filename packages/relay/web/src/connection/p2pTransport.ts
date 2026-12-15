// Browser-side WebRTC DataChannel transport with priority hole punching,
// lossless cutover from relay, automatic relay fallback, and background retry.

import type { ClientJsonMessage, ServerJsonMessage } from '@protocol/messages';
import {
  type IceServerConfig,
  P2P_CHANNEL_LABEL,
  P2P_CONNECT_TIMEOUT_MS,
  P2P_RETRY_INITIAL_MS,
  P2P_RETRY_MAX_MS,
  type P2pBootstrapConfig,
  P2pFrameAssembler,
  type P2pSignalPayload,
  type P2pTransportDetails,
  type TransportMode,
  encodeP2pBinary,
  encodeP2pJson,
} from '@protocol/p2p';
import { generateP2pSessionId, inspectSelectedPair, readChannelBytes } from './p2pStats';

/** Allow a slow STUN/ICE handshake a few extra seconds to finish in the background. */
const LATE_OPEN_GRACE_MS = 8_000;
/** Brief tolerance for transient ICE disconnected states before falling back. */
const DISCONNECTED_GRACE_MS = 2_000;
/** Backpressure ceiling on the browser DataChannel send buffer. */
const MAX_DC_BUFFERED_BYTES = 16 * 1024 * 1024;

export interface P2pTransportCallbacks {
  sendRelaySignal(sessionId: string, signal: P2pSignalPayload): void;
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
  private iceServers: IceServerConfig[] = [];
  private connectTimeoutMs = P2P_CONNECT_TIMEOUT_MS;
  private activeSessionId: string | null = null;
  private pc: RTCPeerConnection | null = null;
  private dc: RTCDataChannel | null = null;
  private remoteDescSet = false;
  private earlyCandidates: Array<{ candidate: string; mid: string }> = [];
  private assembler = new P2pFrameAssembler();
  private priorityTimer: ReturnType<typeof setTimeout> | null = null;
  private lateGraceTimer: ReturnType<typeof setTimeout> | null = null;
  private disconnectedTimer: ReturnType<typeof setTimeout> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private retryAttempts = 0;

  constructor(private readonly callbacks: P2pTransportCallbacks) {}

  public static isBrowserSupported(): boolean {
    return typeof RTCPeerConnection === 'function';
  }

  public getMode(): TransportMode {
    return this.mode;
  }

  public getDetails(): P2pTransportDetails {
    return { ...this.details };
  }

  public isDirect(): boolean {
    return this.mode === 'direct' && this.dc?.readyState === 'open';
  }

  public canRetry(): boolean {
    return this.supported && this.mode === 'relay' && P2pTransport.isBrowserSupported();
  }

  public getBufferedAmount(): number {
    return this.dc?.bufferedAmount ?? 0;
  }

  /** Set passive non-P2P mode (local relay, or remote relay without P2P support). */
  public setStaticMode(mode: 'local' | 'relay', reason?: string): void {
    this.stop(false);
    this.supported = false;
    this.updateState(mode, reason ? { fallbackReason: reason } : {});
  }

  /** Begin priority hole punching for a newly established or restarted session. */
  public start(bootstrap: P2pBootstrapConfig): void {
    this.stop(false);
    this.supported = bootstrap.enabled;
    this.iceServers = bootstrap.iceServers;
    this.connectTimeoutMs = bootstrap.connectTimeoutMs || P2P_CONNECT_TIMEOUT_MS;
    this.retryAttempts = 0;

    if (!bootstrap.enabled) {
      this.updateState('relay');
      return;
    }
    if (!P2pTransport.isBrowserSupported()) {
      this.supported = false;
      this.updateState('relay', { fallbackReason: 'webrtc_unsupported' });
      this.callbacks.sendRelayTransport('relay', {
        sessionId: bootstrap.sessionId,
        reason: 'webrtc_unsupported',
      });
      return;
    }

    this.updateState('connecting', {});
    void this.beginAttempt(bootstrap.sessionId, true);
  }

  /** Attempt a fresh background P2P upgrade while staying live on relay. */
  public retryNow(): void {
    if (!this.canRetry()) return;
    this.clearRetryTimer();
    void this.beginAttempt(generateP2pSessionId(), false);
  }

  public handleSignal(sessionId: string, signal: P2pSignalPayload): void {
    if (!this.pc || sessionId !== this.activeSessionId) return;
    if (signal.kind === 'answer') {
      const pc = this.pc;
      void pc
        .setRemoteDescription({ type: 'answer', sdp: signal.sdp })
        .then(() => {
          if (this.pc !== pc) return;
          this.remoteDescSet = true;
          const queued = this.earlyCandidates;
          this.earlyCandidates = [];
          for (const item of queued) {
            void pc.addIceCandidate({ candidate: item.candidate, sdpMid: item.mid }).catch(() => {
              // Ignore unsupported or stale remote ICE candidates.
            });
          }
        })
        .catch(() => {
          if (this.pc === pc) this.failAttempt('answer_rejected');
        });
      return;
    }
    if (signal.kind === 'candidate') {
      if (!this.remoteDescSet) {
        this.earlyCandidates.push({ candidate: signal.candidate, mid: signal.mid });
        return;
      }
      void this.pc
        .addIceCandidate({ candidate: signal.candidate, sdpMid: signal.mid })
        .catch(() => {
          // Ignore candidates the browser's ICE agent rejects.
        });
    }
  }

  public handleCutover(sessionId: string): void {
    if (sessionId !== this.activeSessionId || !this.dc || this.dc.readyState !== 'open') return;
    this.callbacks.onBeforeCutover();
    if (!this.sendPackets(encodeP2pJson({ type: 'p2p_cutover_ack', sessionId }))) {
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
    if (this.sendPackets(encodeP2pBinary(data))) return true;
    this.failAttempt('send_failed');
    return false;
  }

  public sendJson(msg: ClientJsonMessage): boolean {
    if (!this.isDirect()) return false;
    if (this.sendPackets(encodeP2pJson(msg))) return true;
    this.failAttempt('send_failed');
    return false;
  }

  public stop(resetMode = true): void {
    this.clearAllTimers();
    this.teardownPeer();
    this.activeSessionId = null;
    if (resetMode) {
      this.supported = false;
      this.retryAttempts = 0;
      this.updateState('relay', {});
    }
  }

  private async beginAttempt(sessionId: string, isPriority: boolean): Promise<void> {
    this.clearAttemptTimers();
    this.teardownPeer();
    this.activeSessionId = sessionId;
    this.remoteDescSet = false;
    this.earlyCandidates = [];
    this.assembler.reset();

    let pc: RTCPeerConnection;
    try {
      pc = new RTCPeerConnection({ iceServers: this.iceServers });
    } catch {
      this.failAttempt('pc_init_failed');
      return;
    }
    this.pc = pc;

    const dc = pc.createDataChannel(P2P_CHANNEL_LABEL, { ordered: true });
    dc.binaryType = 'arraybuffer';
    this.dc = dc;

    if (isPriority) {
      this.priorityTimer = setTimeout(() => {
        this.priorityTimer = null;
        if (this.activeSessionId !== sessionId || this.mode !== 'connecting') return;
        // Switch user onto relay after the short priority window while letting
        // a slow STUN/ICE handshake finish for a few more seconds in background.
        this.updateState('relay', { fallbackReason: 'timeout' });
        this.callbacks.sendRelayTransport('relay', { sessionId, reason: 'timeout' });
      }, this.connectTimeoutMs);
    }

    this.lateGraceTimer = setTimeout(() => {
      this.lateGraceTimer = null;
      if (this.pc === pc && this.mode !== 'direct') {
        this.failAttempt('timeout');
      }
    }, this.connectTimeoutMs + LATE_OPEN_GRACE_MS);

    pc.onicecandidate = (event) => {
      if (this.pc !== pc) return;
      const candidate = event.candidate?.candidate;
      if (!candidate) return;
      this.callbacks.sendRelaySignal(sessionId, {
        kind: 'candidate',
        candidate,
        mid: event.candidate.sdpMid ?? '0',
      });
    };

    const handleConnectionState = () => {
      if (this.pc !== pc) return;
      const ice = pc.iceConnectionState;
      const conn = pc.connectionState;
      if (ice === 'failed' || conn === 'failed' || conn === 'closed') {
        this.failAttempt('ice_failed');
        return;
      }
      if (ice === 'disconnected' || conn === 'disconnected') {
        if (!this.disconnectedTimer && this.mode === 'direct') {
          this.disconnectedTimer = setTimeout(() => {
            this.disconnectedTimer = null;
            if (
              this.pc === pc &&
              (pc.iceConnectionState === 'disconnected' || pc.connectionState === 'disconnected')
            ) {
              this.failAttempt('ice_disconnected');
            }
          }, DISCONNECTED_GRACE_MS);
        }
        return;
      }
      if (ice === 'connected' || ice === 'completed' || conn === 'connected') {
        if (this.disconnectedTimer) {
          clearTimeout(this.disconnectedTimer);
          this.disconnectedTimer = null;
        }
      }
    };
    pc.oniceconnectionstatechange = handleConnectionState;
    pc.onconnectionstatechange = handleConnectionState;

    dc.onopen = () => {
      if (this.dc !== dc) return;
      this.assembler.reset();
      if (!this.sendPackets(encodeP2pJson({ type: 'p2p_hello', sessionId }))) {
        this.failAttempt('hello_send_failed');
      }
    };

    dc.onmessage = (event) => {
      if (this.dc !== dc) return;
      void this.handleChannelData(sessionId, event.data);
    };

    dc.onclose = () => {
      if (this.dc !== dc) return;
      this.failAttempt('dc_closed');
    };

    dc.onerror = () => {
      if (this.dc !== dc) return;
      this.failAttempt('dc_error');
    };

    try {
      const offer = await pc.createOffer();
      if (this.pc !== pc) return;
      await pc.setLocalDescription(offer);
      if (this.pc !== pc || !offer.sdp) return;
      this.callbacks.sendRelaySignal(sessionId, { kind: 'offer', sdp: offer.sdp });
    } catch {
      if (this.pc === pc) this.failAttempt('offer_failed');
    }
  }

  private async handleChannelData(sessionId: string, raw: unknown): Promise<void> {
    const bytes = await readChannelBytes(raw);
    if (!bytes) return;

    let decoded: ReturnType<P2pFrameAssembler['push']>;
    try {
      decoded = this.assembler.push(bytes);
    } catch {
      this.failAttempt('frame_error');
      return;
    }
    if (!decoded) return;

    if (decoded.kind === 'binary') {
      this.callbacks.onBinaryData(decoded.data);
      return;
    }

    let msg: ServerJsonMessage | { type: 'p2p_ready'; sessionId?: string };
    try {
      msg = JSON.parse(decoded.text);
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'p2p_ready') {
      if (msg.sessionId === sessionId) this.activateDirect(sessionId);
      return;
    }
    this.callbacks.onServerJson(msg as ServerJsonMessage);
  }

  private activateDirect(sessionId: string): void {
    this.clearAttemptTimers();
    this.clearRetryTimer();
    this.retryAttempts = 0;
    this.updateState('direct', {});
    this.callbacks.sendRelayTransport('direct', { sessionId });

    const pc = this.pc;
    if (!pc) return;
    void inspectSelectedPair(pc).then((info) => {
      if (this.pc !== pc || this.mode !== 'direct') return;
      this.updateState('direct', info);
      this.callbacks.sendRelayTransport('direct', { sessionId, ...info });
    });
  }

  private failAttempt(reason: string): void {
    const sessionId = this.activeSessionId ?? undefined;
    const shouldNotifyRelay = this.mode === 'connecting' || this.mode === 'direct';
    this.clearAttemptTimers();
    this.teardownPeer();
    this.activeSessionId = null;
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
      if (this.canRetry()) void this.beginAttempt(generateP2pSessionId(), false);
    }, delay);
  }

  private sendPackets(packets: Uint8Array[]): boolean {
    const dc = this.dc;
    if (dc?.readyState !== 'open') return false;
    if ((dc.bufferedAmount ?? 0) > MAX_DC_BUFFERED_BYTES) return false;
    try {
      for (const packet of packets) {
        dc.send(packet as Uint8Array<ArrayBuffer>);
      }
      return true;
    } catch {
      return false;
    }
  }

  private updateState(mode: TransportMode, details: P2pTransportDetails = {}): void {
    const changed =
      this.mode !== mode ||
      this.details.candidateType !== details.candidateType ||
      this.details.protocol !== details.protocol ||
      this.details.ipVersion !== details.ipVersion ||
      this.details.fallbackReason !== details.fallbackReason;
    this.mode = mode;
    this.details = details;
    if (changed) this.callbacks.onStateChange(mode, { ...details });
  }

  private teardownPeer(): void {
    const dc = this.dc;
    const pc = this.pc;
    this.dc = null;
    this.pc = null;
    this.remoteDescSet = false;
    this.earlyCandidates = [];
    this.assembler.reset();
    if (dc) {
      dc.onopen = null;
      dc.onmessage = null;
      dc.onclose = null;
      dc.onerror = null;
      try {
        dc.close();
      } catch {
        // Channel already closed.
      }
    }
    if (pc) {
      pc.onicecandidate = null;
      pc.oniceconnectionstatechange = null;
      pc.onconnectionstatechange = null;
      try {
        pc.close();
      } catch {
        // PeerConnection already closed.
      }
    }
  }

  private clearAttemptTimers(): void {
    if (this.priorityTimer) {
      clearTimeout(this.priorityTimer);
      this.priorityTimer = null;
    }
    if (this.lateGraceTimer) {
      clearTimeout(this.lateGraceTimer);
      this.lateGraceTimer = null;
    }
    if (this.disconnectedTimer) {
      clearTimeout(this.disconnectedTimer);
      this.disconnectedTimer = null;
    }
  }

  private clearRetryTimer(): void {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  private clearAllTimers(): void {
    this.clearAttemptTimers();
    this.clearRetryTimer();
  }
}
