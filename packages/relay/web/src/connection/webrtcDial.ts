// Browser WebRTC RTCPeerConnection dialer, Trickle ICE filtering, and chunked
// DataChannel framing with SCTP backpressure.

import {
  type DecodedP2pFrame,
  type IceServerConfig,
  P2P_DC_BUFFERED_HIGH_BYTES,
  P2P_DC_BUFFERED_LOW_BYTES,
  P2P_DC_CHUNK_BYTES,
  P2P_DC_LABEL,
  type P2pFallbackReason,
  P2pFrameDecoder,
  type P2pSignalPayload,
  type P2pTransportDetails,
  chunkP2pFrame,
  extractCandidateIp,
  isBlockedCandidateIp,
} from '@protocol/p2p';
import { extractWebRtcStats } from './webrtcStats';

/** Cap queued outgoing bytes while DataChannel backpressure pauses sending. */
const MAX_OUTGOING_QUEUE_BYTES = 16 * 1024 * 1024;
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
  private pc: RTCPeerConnection | null = null;
  private dc: RTCDataChannel | null = null;
  private decoder = new P2pFrameDecoder();
  private closed = false;
  private wasOpen = false;
  private rawLocalCandidates = 0;
  private endOfCandidatesSent = false;
  private remoteDescriptionSet = false;
  private pendingRemoteCandidates: RTCIceCandidateInit[] = [];
  private remoteTcpPassiveCandidates = 0;
  private remoteEndOfCandidates = false;
  private remoteEndOfCandidatesPending = false;
  private queuedChunks: Uint8Array[] = [];
  private queueHead = 0;
  private queuedBytes = 0;
  private inboundBlobChain = Promise.resolve();
  private disconnectGraceTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly ctor: BrowserRtcPeerConnectionCtor,
    private readonly iceServers: IceServerConfig[],
    private readonly callbacks: WebRtcPeerCallbacks,
  ) {}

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
    this.dc = dc;
    dc.binaryType = 'arraybuffer';
    try {
      dc.bufferedAmountLowThreshold = P2P_DC_BUFFERED_LOW_BYTES;
    } catch {
      // Some environments do not expose a writable bufferedAmountLowThreshold.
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
    return !this.closed && this.dc !== null && this.dc.readyState === 'open';
  }

  public getBufferedAmount(): number {
    return (this.dc?.bufferedAmount ?? 0) + this.queuedBytes;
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
    const dc = this.dc;
    if (this.closed || !dc || dc.readyState !== 'open') return false;
    if (this.queuedBytes + encodedFrame.byteLength > MAX_OUTGOING_QUEUE_BYTES) return false;

    const chunks = chunkP2pFrame(encodedFrame, P2P_DC_CHUNK_BYTES);
    if (this.queueHead < this.queuedChunks.length) {
      this.enqueueChunks(chunks, 0);
      this.drainQueue();
      return !this.closed;
    }

    for (let i = 0; i < chunks.length; i += 1) {
      if ((dc.bufferedAmount ?? 0) >= P2P_DC_BUFFERED_HIGH_BYTES) {
        this.enqueueChunks(chunks, i);
        return true;
      }
      if (!this.sendRawChunk(dc, chunks[i])) return false;
    }
    return true;
  }

  public close(): void {
    if (this.closed) return;
    this.closed = true;
    this.clearDisconnectGrace();

    const dc = this.dc;
    const pc = this.pc;
    this.dc = null;
    this.pc = null;
    this.queuedChunks = [];
    this.queueHead = 0;
    this.queuedBytes = 0;
    this.pendingRemoteCandidates = [];
    this.decoder.reset();

    if (dc) {
      dc.onopen = null;
      dc.onmessage = null;
      dc.onbufferedamountlow = null;
      dc.onclose = null;
      dc.onerror = null;
      try {
        dc.close();
      } catch {
        // DataChannel already closed.
      }
    }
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

    dc.onopen = () => {
      if (this.closed || this.dc !== dc) return;
      this.wasOpen = true;
      this.clearDisconnectGrace();
      this.callbacks.onChannelOpen();
    };
    dc.onmessage = (event) => {
      if (!this.closed && this.dc === dc) this.handleInboundData(dc, event.data);
    };
    dc.onbufferedamountlow = () => {
      if (!this.closed && this.dc === dc) this.drainQueue();
    };
    const onChannelDown = () => {
      if (!this.closed && this.dc === dc) this.fail(this.wasOpen ? 'disconnected' : 'ice_failed');
    };
    dc.onclose = onChannelDown;
    dc.onerror = onChannelDown;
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
      this.wasOpen ||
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
      if (this.wasOpen) this.fail('disconnected');
      else if (this.rawLocalCandidates === 0) this.fail('webrtc_blocked');
      else this.fail('ice_failed');
      return;
    }
    if (ice === 'closed' || conn === 'closed') {
      this.fail(this.wasOpen ? 'disconnected' : 'ice_failed');
      return;
    }
    if ((ice === 'disconnected' || conn === 'disconnected') && this.wasOpen) {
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

  private handleInboundData(dc: RTCDataChannel, raw: unknown): void {
    if (raw instanceof ArrayBuffer) {
      this.pushDecodedBytes(dc, new Uint8Array(raw));
      return;
    }
    if (ArrayBuffer.isView(raw)) {
      this.pushDecodedBytes(dc, new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength));
      return;
    }
    if (typeof Blob !== 'undefined' && raw instanceof Blob) {
      this.inboundBlobChain = this.inboundBlobChain
        .then(() => raw.arrayBuffer())
        .then((buf) => {
          if (!this.closed && this.dc === dc) this.pushDecodedBytes(dc, new Uint8Array(buf));
        })
        .catch(() => {
          if (!this.closed && this.dc === dc) this.fail('disconnected');
        });
    }
  }

  private pushDecodedBytes(dc: RTCDataChannel, bytes: Uint8Array): void {
    if (bytes.byteLength === 0) return;
    let frames: DecodedP2pFrame[];
    try {
      frames = this.decoder.push(bytes);
    } catch {
      if (!this.closed && this.dc === dc) this.fail('disconnected');
      return;
    }
    for (const frame of frames) {
      if (this.closed || this.dc !== dc) return;
      this.callbacks.onFrame(frame);
    }
  }

  private enqueueChunks(chunks: readonly Uint8Array[], startIndex: number): void {
    for (let i = startIndex; i < chunks.length; i += 1) {
      this.queuedChunks.push(chunks[i]);
      this.queuedBytes += chunks[i].byteLength;
    }
  }

  private drainQueue(): void {
    const dc = this.dc;
    if (this.closed || !dc || dc.readyState !== 'open') return;
    while (this.queueHead < this.queuedChunks.length) {
      if ((dc.bufferedAmount ?? 0) >= P2P_DC_BUFFERED_HIGH_BYTES) break;
      const chunk = this.queuedChunks[this.queueHead];
      this.queueHead += 1;
      this.queuedBytes = Math.max(0, this.queuedBytes - chunk.byteLength);
      if (!this.sendRawChunk(dc, chunk)) {
        this.fail('disconnected');
        return;
      }
    }
    if (this.queueHead >= this.queuedChunks.length) {
      this.queuedChunks = [];
      this.queueHead = 0;
    } else if (this.queueHead >= 64 && this.queueHead * 2 >= this.queuedChunks.length) {
      this.queuedChunks = this.queuedChunks.slice(this.queueHead);
      this.queueHead = 0;
    }
  }

  private sendRawChunk(dc: RTCDataChannel, chunk: Uint8Array): boolean {
    try {
      dc.send(chunk as Uint8Array<ArrayBuffer>);
      return true;
    } catch {
      return false;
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
