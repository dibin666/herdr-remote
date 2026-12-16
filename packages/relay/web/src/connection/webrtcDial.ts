// Browser WebRTC RTCPeerConnection dialer, Trickle ICE filtering, and chunked
// DataChannel framing with SCTP backpressure.

import {
  type DecodedP2pFrame,
  type IceServerConfig,
  P2P_DC_LABEL,
  P2pDataChannelBridge,
  type P2pFallbackReason,
  type P2pSignalPayload,
  type P2pTransportDetails,
  extractCandidateIp,
  extractWebRtcStats,
  isBlockedCandidateIp,
} from '@protocol/p2p';

/** Cap remote candidates buffered before `setRemoteDescription` finishes. */
const MAX_PENDING_REMOTE_CANDIDATES = 256;
/** Grace window before a transient ICE `disconnected` state triggers fallback. */
const DISCONNECT_GRACE_MS = 3_000;
const REMOTE_TCP_PASSIVE_RE = /\btcptype\s+passive\b/i;

export type BrowserRtcPeerConnectionCtor = typeof RTCPeerConnection;

export function getRtcPeerConnectionCtor(): BrowserRtcPeerConnectionCtor | null {
  const ctor = (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection;
  return typeof ctor === 'function' ? (ctor as BrowserRtcPeerConnectionCtor) : null;
}

/**
 * Distinguish a browser without WebRTC (`webrtc_unsupported`) from a privacy
 * extension that overwrote `RTCPeerConnection` with a non-function value
 * (`webrtc_blocked`).
 */
export function getWebRtcUnavailableReason(): 'webrtc_blocked' | 'webrtc_unsupported' {
  const target = globalThis as {
    RTCPeerConnection?: unknown;
    webkitRTCPeerConnection?: unknown;
  };
  const blocked =
    ('RTCPeerConnection' in target && typeof target.RTCPeerConnection !== 'function') ||
    ('webkitRTCPeerConnection' in target && typeof target.webkitRTCPeerConnection !== 'function');
  return blocked ? 'webrtc_blocked' : 'webrtc_unsupported';
}

export interface WebRtcPeerCallbacks {
  onLocalSignal(signal: P2pSignalPayload): void;
  onProgress?(): void;
  onChannelOpen(): void;
  onFrame(frame: DecodedP2pFrame): void;
  onFailure(reason: P2pFallbackReason): void;
}

function isBlockingError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const name = (err as { name?: unknown }).name;
  return name === 'SecurityError' || name === 'NotAllowedError';
}

export class WebRtcPeerSession {
  private readonly channel: P2pDataChannelBridge;
  private pc: RTCPeerConnection | null = null;
  private closed = false;
  private rawLocalCandidates = 0;
  private endOfCandidatesSent = false;
  private remoteDescriptionSet = false;
  private pendingRemoteCandidates: RTCIceCandidateInit[] = [];
  private remoteTcpPassiveCandidates = 0;
  private remoteEndOfCandidates = false;
  private remoteEndOfCandidatesPending = false;
  private disconnectGraceTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly ctor: BrowserRtcPeerConnectionCtor,
    private readonly iceServers: IceServerConfig[],
    private readonly callbacks: WebRtcPeerCallbacks,
  ) {
    this.channel = new P2pDataChannelBridge(
      {
        onOpen: () => {
          if (this.closed) return;
          this.clearDisconnectGrace();
          this.callbacks.onChannelOpen();
        },
        onFrame: (frame) => {
          if (!this.closed) this.callbacks.onFrame(frame);
        },
        onClose: (wasOpen) => {
          if (!this.closed) this.fail(wasOpen ? 'disconnected' : 'ice_failed');
        },
      },
      { setArrayBufferBinaryType: true },
    );
  }

  public async start(): Promise<void> {
    if (this.closed) return;

    let pc: RTCPeerConnection;
    try {
      pc = new this.ctor({ iceServers: this.iceServers });
    } catch {
      this.fail('webrtc_blocked');
      return;
    }
    this.pc = pc;

    let dc: RTCDataChannel;
    try {
      dc = pc.createDataChannel(P2P_DC_LABEL, { ordered: true });
    } catch {
      this.fail('webrtc_blocked');
      return;
    }
    this.attachHandlers(pc, dc);

    try {
      const offer = await pc.createOffer();
      if (this.closed || this.pc !== pc) return;
      await pc.setLocalDescription(offer);
      if (this.closed || this.pc !== pc) return;
      const sdp = pc.localDescription?.sdp || offer.sdp;
      if (!sdp) {
        this.fail('ice_failed');
        return;
      }
      this.callbacks.onLocalSignal({ kind: 'offer', sdp });
    } catch (err) {
      if (!this.closed) this.fail(isBlockingError(err) ? 'webrtc_blocked' : 'ice_failed');
    }
  }

  public isChannelOpen(): boolean {
    return !this.closed && this.channel.isOpen();
  }

  public getBufferedAmount(): number {
    return this.channel.getBufferedAmount();
  }

  public getRawLocalCandidateCount(): number {
    return this.rawLocalCandidates;
  }

  public hasGatheringCompleted(): boolean {
    return this.endOfCandidatesSent;
  }

  public async getStats(): Promise<Partial<P2pTransportDetails>> {
    if (this.closed || !this.pc) return {};
    return extractWebRtcStats(this.pc);
  }

  public handleRemoteSignal(signal: P2pSignalPayload): void {
    const pc = this.pc;
    if (this.closed || !pc) return;

    if (signal.kind === 'answer') {
      if (REMOTE_TCP_PASSIVE_RE.test(signal.sdp)) this.remoteTcpPassiveCandidates += 1;
      if (!this.remoteDescriptionSet) void this.applyRemoteAnswer(pc, signal.sdp);
      return;
    }
    if (signal.kind === 'candidate') {
      if (REMOTE_TCP_PASSIVE_RE.test(signal.candidate)) this.remoteTcpPassiveCandidates += 1;
      const init: RTCIceCandidateInit = {
        candidate: signal.candidate,
        ...(signal.sdpMid !== undefined ? { sdpMid: signal.sdpMid } : {}),
        ...(signal.sdpMLineIndex !== undefined ? { sdpMLineIndex: signal.sdpMLineIndex } : {}),
      };
      if (!this.remoteDescriptionSet) {
        if (this.pendingRemoteCandidates.length < MAX_PENDING_REMOTE_CANDIDATES) {
          this.pendingRemoteCandidates.push(init);
        }
        return;
      }
      void this.addRemoteCandidateSafe(pc, init);
      return;
    }
    if (signal.kind === 'end_of_candidates') {
      if (!this.remoteDescriptionSet) {
        this.remoteEndOfCandidatesPending = true;
        return;
      }
      this.remoteEndOfCandidates = true;
      void this.addRemoteCandidateSafe(pc, null);
      this.maybeFailZeroCandidates();
    }
  }

  /** Chunk an already length-prefixed frame to <= 16 KiB and respect SCTP backpressure. */
  public sendFrame(encodedFrame: Uint8Array): boolean {
    return !this.closed && this.channel.sendFrame(encodedFrame);
  }

  public close(): void {
    if (this.closed) return;
    this.closed = true;
    this.clearDisconnectGrace();
    this.channel.close();

    const pc = this.pc;
    this.pc = null;
    this.pendingRemoteCandidates = [];

    if (pc) {
      pc.onicecandidate = null;
      pc.onicegatheringstatechange = null;
      pc.oniceconnectionstatechange = null;
      pc.onconnectionstatechange = null;
      try {
        pc.close();
      } catch {
        // PeerConnection already closed.
      }
    }
  }

  private attachHandlers(pc: RTCPeerConnection, dc: RTCDataChannel): void {
    pc.onicecandidate = (event) => {
      if (this.closed || this.pc !== pc) return;
      const cand = event.candidate;
      if (!cand?.candidate) {
        this.handleGatheringComplete();
        return;
      }
      this.rawLocalCandidates += 1;
      const ip = extractCandidateIp(cand.candidate);
      if (!ip || isBlockedCandidateIp(ip, { allowMdns: true })) return;
      this.callbacks.onLocalSignal({
        kind: 'candidate',
        candidate: cand.candidate,
        ...(cand.sdpMid !== undefined ? { sdpMid: cand.sdpMid } : {}),
        ...(cand.sdpMLineIndex !== undefined ? { sdpMLineIndex: cand.sdpMLineIndex } : {}),
      });
    };

    pc.onicegatheringstatechange = () => {
      if (!this.closed && this.pc === pc && pc.iceGatheringState === 'complete') {
        this.handleGatheringComplete();
      }
    };

    const onStateChange = () => {
      if (!this.closed && this.pc === pc) this.handlePeerStateChange(pc);
    };
    pc.oniceconnectionstatechange = onStateChange;
    pc.onconnectionstatechange = onStateChange;
    this.channel.attach(dc);
  }

  private handleGatheringComplete(): void {
    if (this.endOfCandidatesSent || this.closed) return;
    this.endOfCandidatesSent = true;
    this.callbacks.onLocalSignal({ kind: 'end_of_candidates' });
    this.maybeFailZeroCandidates();
  }

  /**
   * Under `disable_non_proxied_udp`, Chromium emits 0 JS ICE candidates yet
   * still keeps internal `0.0.0.0:9` / `:::9` active ICE-TCP ports that can
   * dial the host's `tcptype passive` candidates once signaling arrives. Only
   * fast-fail `webrtc_blocked` after both sides finish gathering with no
   * remote TCP-passive candidate to dial.
   */
  private maybeFailZeroCandidates(): void {
    if (!this.endOfCandidatesSent || !this.remoteEndOfCandidates || this.closed) return;
    const connected =
      this.channel.hasOpened() ||
      this.pc?.iceConnectionState === 'connected' ||
      this.pc?.iceConnectionState === 'completed';
    if (this.rawLocalCandidates === 0 && this.remoteTcpPassiveCandidates === 0 && !connected) {
      this.fail('webrtc_blocked');
    }
  }

  private handlePeerStateChange(pc: RTCPeerConnection): void {
    const ice = pc.iceConnectionState;
    const conn = pc.connectionState;
    if (ice === 'connected' || ice === 'completed' || conn === 'connected') {
      this.clearDisconnectGrace();
      return;
    }
    if (ice === 'failed' || conn === 'failed') {
      if (this.channel.hasOpened()) this.fail('disconnected');
      else if (this.rawLocalCandidates === 0) this.fail('webrtc_blocked');
      else this.fail('ice_failed');
      return;
    }
    if (ice === 'closed' || conn === 'closed') {
      this.fail(this.channel.hasOpened() ? 'disconnected' : 'ice_failed');
      return;
    }
    if ((ice === 'disconnected' || conn === 'disconnected') && this.channel.hasOpened()) {
      if (!this.disconnectGraceTimer) {
        this.disconnectGraceTimer = setTimeout(() => {
          this.disconnectGraceTimer = null;
          if (!this.closed && this.pc === pc) this.fail('disconnected');
        }, DISCONNECT_GRACE_MS);
      }
    }
  }

  private async applyRemoteAnswer(pc: RTCPeerConnection, sdp: string): Promise<void> {
    try {
      await pc.setRemoteDescription({ type: 'answer', sdp });
      if (this.closed || this.pc !== pc) return;
      this.remoteDescriptionSet = true;
      for (const candidate of this.pendingRemoteCandidates.splice(0)) {
        if (this.closed || this.pc !== pc) return;
        await this.addRemoteCandidateSafe(pc, candidate);
      }
      if (this.remoteEndOfCandidatesPending) {
        this.remoteEndOfCandidatesPending = false;
        await this.addRemoteCandidateSafe(pc, null);
        if (this.closed || this.pc !== pc) return;
        this.remoteEndOfCandidates = true;
        this.maybeFailZeroCandidates();
      }
    } catch {
      if (!this.closed && this.pc === pc) this.fail('ice_failed');
    }
  }

  private async addRemoteCandidateSafe(
    pc: RTCPeerConnection,
    candidate: RTCIceCandidateInit | null,
  ): Promise<void> {
    if (typeof pc.addIceCandidate !== 'function') return;
    try {
      await pc.addIceCandidate(candidate);
    } catch {
      // Malformed or late remote ICE candidates are non-fatal for ongoing checks.
    }
  }

  private clearDisconnectGrace(): void {
    if (this.disconnectGraceTimer) {
      clearTimeout(this.disconnectGraceTimer);
      this.disconnectGraceTimer = null;
    }
  }

  private fail(reason: P2pFallbackReason): void {
    if (this.closed) return;
    this.close();
    this.callbacks.onFailure(reason);
  }
}
