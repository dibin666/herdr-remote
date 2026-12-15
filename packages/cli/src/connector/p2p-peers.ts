// Per-stream WebRTC DataChannel peer manager on the host connector.
//
// Each browser window gets its own PeerConnection when P2P is negotiated:
//   - p2p_pending : initial priority hole-punching window; PTY output is held
//                   briefly so 0 bytes traverse the relay when P2P connects.
//   - direct      : DataChannel open and authenticated; PTY I/O and session
//                   JSON travel peer-to-peer over 16 KiB framed SCTP chunks.
//   - cutover     : transitioning an already-relayed stream onto a newly opened
//                   DataChannel behind an ordered `p2p_cutover` barrier on WS.
//   - relay       : standard WebSocket relay path.

import {
  DEFAULT_ICE_SERVERS,
  type IceServerConfig,
  P2P_CHANNEL_LABEL,
  P2pFrameAssembler,
  type RelayP2pSignalMessage,
  type RelayP2pTransportMessage,
  encodeP2pBinary,
  encodeP2pJson,
  isValidP2pSessionId,
  sanitizeIceServers,
} from 'herdr-remote-relay/protocol';
import {
  type NativeDataChannel,
  type NativePeerConnection,
  P2P_DIRECT_HOST_TYPES,
  type PeerConnectionFactory,
  addCandidateSafe,
  closeChannelAndPeer,
  loadPeerConnectionFactory,
  packRelayOutput,
  toBrowserJsonPayload,
  toNativeIceServers,
} from './p2p-loader.js';
import { streamOf } from './wire.js';

/** Safety ceiling if a browser in p2p_pending never sends a fallback message. */
const PENDING_SAFETY_TIMEOUT_MS = 5_000;
/** Max time to hold PTY output waiting for the browser's cutover ack. */
const CUTOVER_TIMEOUT_MS = 2_000;
/** Cap buffered output during p2p_pending / cutover so bursts never bloat RAM. */
const MAX_HOLD_BUFFER_BYTES = 4 * 1024 * 1024;
/** Drop a stalled DataChannel if its SCTP send queue backs up past this limit. */
const MAX_DC_BUFFERED_BYTES = 16 * 1024 * 1024;

type StreamTransportState = 'p2p_pending' | 'direct' | 'cutover' | 'relay';

interface BufferedOutput {
  payload: Buffer;
  streamIndex: number | null;
}

interface StreamPeer {
  streamId: string;
  state: StreamTransportState;
  sessionId: string | null;
  iceServers: IceServerConfig[];
  pc: NativePeerConnection | null;
  dc: NativeDataChannel | null;
  pcSessionId: string | null;
  remoteDescSet: boolean;
  authenticated: boolean;
  earlyCandidates: Array<{ candidate: string; mid: string }>;
  assembler: P2pFrameAssembler;
  heldOutput: BufferedOutput[];
  heldBytes: number;
  pendingTimer: NodeJS.Timeout | null;
  cutoverTimer: NodeJS.Timeout | null;
}

export interface P2pPeersLink {
  sendRelayJson(payload: unknown): void;
  sendRelayFrame(frame: Buffer): void;
  onClientBinary(streamId: string, bytes: Buffer): void;
  onClientJson(streamId: string, rawText: string): void;
}

export interface P2pPeersOptions {
  enabled?: boolean;
  peerFactory?: PeerConnectionFactory | null;
  pendingSafetyTimeoutMs?: number;
  cutoverTimeoutMs?: number;
  maxPayloadBytes?: number;
}

export class P2pPeers {
  private readonly factory: PeerConnectionFactory | null;
  private readonly peers = new Map<string, StreamPeer>();
  private defaultIceServers: IceServerConfig[] = [...DEFAULT_ICE_SERVERS];
  private readonly pendingSafetyTimeoutMs: number;
  private readonly cutoverTimeoutMs: number;
  private readonly maxPayloadBytes: number;

  constructor(
    private readonly link: P2pPeersLink,
    options: P2pPeersOptions = {},
  ) {
    if (options.enabled === false) this.factory = null;
    else if (options.peerFactory !== undefined) this.factory = options.peerFactory;
    else this.factory = loadPeerConnectionFactory();
    this.pendingSafetyTimeoutMs = options.pendingSafetyTimeoutMs ?? PENDING_SAFETY_TIMEOUT_MS;
    this.cutoverTimeoutMs = options.cutoverTimeoutMs ?? CUTOVER_TIMEOUT_MS;
    this.maxPayloadBytes = options.maxPayloadBytes ?? 5 * 1024 * 1024;
  }

  get available(): boolean {
    return this.factory !== null;
  }

  setDefaultIceServers(servers: unknown): void {
    const sanitized = sanitizeIceServers(servers);
    if (sanitized.length > 0 || Array.isArray(servers)) this.defaultIceServers = sanitized;
  }

  initSession(
    streamId: string,
    opts: { p2pPending?: boolean; p2pSessionId?: string; iceServers?: IceServerConfig[] } = {},
  ): void {
    this.drop(streamId);
    const pending = Boolean(
      opts.p2pPending && this.factory && isValidP2pSessionId(opts.p2pSessionId),
    );
    const peer: StreamPeer = {
      streamId,
      state: pending ? 'p2p_pending' : 'relay',
      sessionId: pending ? (opts.p2pSessionId as string) : null,
      iceServers: Array.isArray(opts.iceServers)
        ? sanitizeIceServers(opts.iceServers)
        : this.defaultIceServers,
      pc: null,
      dc: null,
      pcSessionId: null,
      remoteDescSet: false,
      authenticated: false,
      earlyCandidates: [],
      assembler: new P2pFrameAssembler(),
      heldOutput: [],
      heldBytes: 0,
      pendingTimer: null,
      cutoverTimer: null,
    };
    this.peers.set(streamId, peer);
    if (pending) {
      peer.pendingTimer = setTimeout(() => {
        peer.pendingTimer = null;
        if (this.peers.get(streamId) === peer && peer.state === 'p2p_pending') {
          this.fallbackToRelay(peer, false);
        }
      }, this.pendingSafetyTimeoutMs);
      peer.pendingTimer.unref?.();
    }
  }

  getState(streamId: string): StreamTransportState {
    return this.peers.get(streamId)?.state ?? 'relay';
  }

  handleSignal(message: RelayP2pSignalMessage): void {
    if (!this.factory) return;
    const streamId = streamOf(message);
    if (!streamId || !isValidP2pSessionId(message.sessionId)) return;
    const peer = this.peers.get(streamId);
    if (!peer) return;

    const { sessionId, signal } = message;
    if (signal.kind === 'offer') {
      this.acceptOffer(peer, sessionId, signal.sdp);
      return;
    }
    if (signal.kind === 'candidate') {
      if (peer.pcSessionId !== sessionId) {
        if (peer.sessionId === sessionId || !peer.pc) {
          peer.earlyCandidates.push({ candidate: signal.candidate, mid: signal.mid });
        }
        return;
      }
      if (!peer.remoteDescSet) {
        peer.earlyCandidates.push({ candidate: signal.candidate, mid: signal.mid });
        return;
      }
      addCandidateSafe(peer.pc, signal.candidate, signal.mid);
    }
  }

  handleTransport(message: RelayP2pTransportMessage): void {
    const streamId = streamOf(message);
    if (!streamId) return;
    const peer = this.peers.get(streamId);
    if (!peer || message.mode !== 'relay') return;
    const closeAttempt =
      !message.sessionId ||
      peer.state === 'direct' ||
      peer.state === 'cutover' ||
      (peer.pcSessionId === message.sessionId && message.reason !== 'timeout');
    this.fallbackToRelay(peer, closeAttempt);
  }

  sendOutput(streamId: string, payload: Buffer, streamIndex: number | null): void {
    const peer = this.peers.get(streamId);
    if (!peer || peer.state === 'relay') {
      this.link.sendRelayFrame(packRelayOutput(streamId, payload, streamIndex));
      return;
    }
    if (peer.state === 'p2p_pending' || peer.state === 'cutover') {
      if (peer.heldBytes + payload.length > MAX_HOLD_BUFFER_BYTES) {
        this.fallbackToRelay(peer, peer.state === 'cutover');
        this.link.sendRelayFrame(packRelayOutput(streamId, payload, streamIndex));
        return;
      }
      peer.heldOutput.push({ payload, streamIndex });
      peer.heldBytes += payload.length;
      return;
    }
    if (!this.sendDirectPackets(peer, encodeP2pBinary(payload))) {
      this.fallbackToRelay(peer, true);
      this.link.sendRelayFrame(packRelayOutput(streamId, payload, streamIndex));
    }
  }

  sendJson(payload: unknown): void {
    if (payload && typeof payload === 'object') {
      const record = payload as Record<string, unknown>;
      const type = typeof record.type === 'string' ? record.type : '';
      const streamId = streamOf(record as { clientId?: unknown; streamId?: unknown });
      if (streamId && P2P_DIRECT_HOST_TYPES.has(type)) {
        const peer = this.peers.get(streamId);
        if (peer && peer.state === 'direct') {
          const browserPayload = toBrowserJsonPayload(record);
          if (!browserPayload) return;
          if (this.sendDirectPackets(peer, encodeP2pJson(browserPayload))) return;
          this.fallbackToRelay(peer, true);
        }
      }
    }
    this.link.sendRelayJson(payload);
  }

  sendDirectJson(streamId: string, payload: unknown): void {
    const peer = this.peers.get(streamId);
    if (!peer?.dc?.isOpen()) return;
    if (!this.sendDirectPackets(peer, encodeP2pJson(payload))) this.fallbackToRelay(peer, true);
  }

  drop(streamId: string): void {
    const peer = this.peers.get(streamId);
    if (!peer) return;
    this.peers.delete(streamId);
    this.clearTimers(peer);
    this.closeNativePeer(peer);
    peer.heldOutput = [];
    peer.heldBytes = 0;
  }

  stopAll(): void {
    for (const streamId of [...this.peers.keys()]) this.drop(streamId);
  }

  private acceptOffer(peer: StreamPeer, sessionId: string, sdp: string): void {
    if (!this.factory) return;
    this.closeNativePeer(peer);
    if (peer.state === 'direct' || peer.state === 'cutover') this.fallbackToRelay(peer, false);
    peer.sessionId = sessionId;
    peer.pcSessionId = sessionId;
    peer.remoteDescSet = false;
    peer.authenticated = false;
    peer.assembler.reset();

    let pc: NativePeerConnection;
    try {
      pc = this.factory(`herdr-${peer.streamId}`, {
        iceServers: toNativeIceServers(peer.iceServers),
        enableIceTcp: true,
      });
    } catch (error) {
      process.stderr.write(
        `herdr-remote host connector: failed to create PeerConnection: ${(error as Error).message}\n`,
      );
      this.fallbackToRelay(peer, true);
      return;
    }
    peer.pc = pc;

    pc.onLocalDescription((answerSdp, type) => {
      if (peer.pc !== pc) return;
      this.link.sendRelayJson({
        type: 'p2p_signal',
        clientId: peer.streamId,
        streamId: peer.streamId,
        sessionId,
        signal: { kind: type === 'offer' ? 'offer' : 'answer', sdp: answerSdp },
      });
    });

    pc.onLocalCandidate((candidate, mid) => {
      if (peer.pc !== pc || !candidate) return;
      this.link.sendRelayJson({
        type: 'p2p_signal',
        clientId: peer.streamId,
        streamId: peer.streamId,
        sessionId,
        signal: { kind: 'candidate', candidate, mid: mid || '0' },
      });
    });

    const handleFailure = (state: string) => {
      if (peer.pc === pc && (state === 'failed' || state === 'closed')) {
        this.fallbackToRelay(peer, true);
      }
    };
    pc.onStateChange(handleFailure);
    pc.onIceStateChange(handleFailure);

    pc.onDataChannel((dc) => {
      if (peer.pc !== pc || dc.getLabel() !== P2P_CHANNEL_LABEL) {
        closeChannelAndPeer(dc, null);
        return;
      }
      peer.dc = dc;
      peer.assembler.reset();
      dc.onMessage((raw) => {
        if (peer.dc === dc) this.handleChannelMessage(peer, sessionId, raw);
      });
      dc.onClosed(() => {
        if (peer.dc === dc) this.fallbackToRelay(peer, true);
      });
      dc.onError(() => {
        if (peer.dc === dc) this.fallbackToRelay(peer, true);
      });
    });

    try {
      pc.setRemoteDescription(sdp, 'offer');
      peer.remoteDescSet = true;
    } catch {
      this.fallbackToRelay(peer, true);
      return;
    }

    const queued = peer.earlyCandidates;
    peer.earlyCandidates = [];
    for (const item of queued) addCandidateSafe(pc, item.candidate, item.mid);
  }

  private handleChannelMessage(
    peer: StreamPeer,
    sessionId: string,
    raw: string | Buffer | ArrayBuffer,
  ): void {
    const bytes =
      typeof raw === 'string'
        ? Buffer.from(raw, 'utf8')
        : Buffer.isBuffer(raw)
          ? raw
          : new Uint8Array(raw);
    let decoded: ReturnType<P2pFrameAssembler['push']>;
    try {
      decoded = peer.assembler.push(bytes);
    } catch {
      this.fallbackToRelay(peer, true);
      return;
    }
    if (!decoded) return;

    if (decoded.kind === 'binary') {
      if (peer.authenticated && decoded.data.byteLength <= this.maxPayloadBytes) {
        this.link.onClientBinary(peer.streamId, Buffer.from(decoded.data));
      }
      return;
    }

    let parsed: { type?: unknown; sessionId?: unknown } | null = null;
    try {
      parsed = JSON.parse(decoded.text);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== 'object') return;

    if (parsed.type === 'p2p_hello') {
      if (parsed.sessionId !== sessionId) return;
      peer.authenticated = true;
      if (peer.state === 'p2p_pending') this.activateDirect(peer, sessionId, true);
      else if (peer.state === 'relay') this.beginCutover(peer, sessionId);
      return;
    }
    if (parsed.type === 'p2p_cutover_ack') {
      if (parsed.sessionId === sessionId && peer.state === 'cutover') {
        this.activateDirect(peer, sessionId, false);
      }
      return;
    }
    if (peer.authenticated) this.link.onClientJson(peer.streamId, decoded.text);
  }

  private activateDirect(peer: StreamPeer, sessionId: string, sendReady: boolean): void {
    this.clearTimers(peer);
    peer.state = 'direct';
    if (
      sendReady &&
      !this.sendDirectPackets(peer, encodeP2pJson({ type: 'p2p_ready', sessionId }))
    ) {
      this.fallbackToRelay(peer, true);
      return;
    }
    const buffered = peer.heldOutput;
    peer.heldOutput = [];
    peer.heldBytes = 0;
    for (let i = 0; i < buffered.length; i += 1) {
      if (!this.sendDirectPackets(peer, encodeP2pBinary(buffered[i].payload))) {
        this.fallbackToRelay(peer, true);
        for (let j = i; j < buffered.length; j += 1) {
          this.link.sendRelayFrame(
            packRelayOutput(peer.streamId, buffered[j].payload, buffered[j].streamIndex),
          );
        }
        return;
      }
    }
  }

  private beginCutover(peer: StreamPeer, sessionId: string): void {
    this.clearTimers(peer);
    peer.state = 'cutover';
    this.link.sendRelayJson({
      type: 'p2p_cutover',
      clientId: peer.streamId,
      streamId: peer.streamId,
      sessionId,
    });
    peer.cutoverTimer = setTimeout(() => {
      peer.cutoverTimer = null;
      if (this.peers.get(peer.streamId) === peer && peer.state === 'cutover') {
        this.fallbackToRelay(peer, true);
      }
    }, this.cutoverTimeoutMs);
    peer.cutoverTimer.unref?.();
  }

  private fallbackToRelay(peer: StreamPeer, closePeer: boolean): void {
    this.clearTimers(peer);
    peer.state = 'relay';
    if (closePeer) this.closeNativePeer(peer);
    const buffered = peer.heldOutput;
    peer.heldOutput = [];
    peer.heldBytes = 0;
    for (const item of buffered) {
      this.link.sendRelayFrame(packRelayOutput(peer.streamId, item.payload, item.streamIndex));
    }
  }

  private sendDirectPackets(peer: StreamPeer, packets: Uint8Array[]): boolean {
    const dc = peer.dc;
    if (!dc?.isOpen() || dc.bufferedAmount() > MAX_DC_BUFFERED_BYTES) return false;
    try {
      for (const packet of packets) {
        if (!dc.sendMessageBinary(packet)) return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  private clearTimers(peer: StreamPeer): void {
    if (peer.pendingTimer) {
      clearTimeout(peer.pendingTimer);
      peer.pendingTimer = null;
    }
    if (peer.cutoverTimer) {
      clearTimeout(peer.cutoverTimer);
      peer.cutoverTimer = null;
    }
  }

  private closeNativePeer(peer: StreamPeer): void {
    const { dc, pc } = peer;
    peer.dc = null;
    peer.pc = null;
    peer.pcSessionId = null;
    peer.remoteDescSet = false;
    peer.authenticated = false;
    peer.earlyCandidates = [];
    peer.assembler.reset();
    closeChannelAndPeer(dc, pc);
  }
}
