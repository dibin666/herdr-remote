// Per-stream direct WebTransport (HTTP/3 QUIC) peer state machine on the host.
//
// Each browser window transitions cleanly across four states:
//   - p2p_pending : initial priority direct-connect window; PTY output is held
//                   briefly so 0 bytes traverse the relay when QUIC opens.
//   - direct      : WebTransport bidirectional stream open and authenticated;
//                   PTY I/O and session JSON travel peer-to-peer over framed QUIC.
//   - cutover     : transitioning an already-relayed stream onto a newly opened
//                   WebTransport stream behind an ordered `p2p_cutover` barrier.
//   - relay       : standard WebSocket relay path.

import {
  CAPABILITY,
  type P2pDirectEndpoint,
  P2pStreamDecoder,
  type RelayP2pPrepareMessage,
  type RelayP2pTransportMessage,
  encodeP2pStreamBinary,
  encodeP2pStreamJson,
  isValidP2pSessionId,
  isValidP2pToken,
} from 'herdr-remote-relay/protocol';
import { DirectEndpointHost } from './p2p-endpoint-host.js';
import {
  type DirectServerFactory,
  type DirectTransportStream,
  P2P_DIRECT_HOST_TYPES,
  createDirectTransportServer,
  isDirectTransportAvailable,
  isHostP2pEnabled,
  packRelayOutput,
  parseJsonObject,
  timingSafeTokenEquals,
  toBrowserJsonPayload,
} from './p2p-loader.js';
import { streamOf } from './wire.js';

/** Safety ceiling if a browser in p2p_pending never sends a fallback message. */
const PENDING_SAFETY_TIMEOUT_MS = 5_000;
/** Max time to hold PTY output waiting for the browser's cutover ack. */
const CUTOVER_TIMEOUT_MS = 2_000;
/** Time a newly connected QUIC stream has to present a valid `p2p_hello`. */
const HELLO_AUTH_TIMEOUT_MS = 4_000;
/** Single-use session token validity window. */
const AUTH_TOKEN_TTL_MS = 30_000;
/** Cap buffered output during p2p_pending / cutover so bursts never bloat RAM. */
const MAX_HOLD_BUFFER_BYTES = 4 * 1024 * 1024;

type StreamTransportState = 'p2p_pending' | 'direct' | 'cutover' | 'relay';

interface BufferedOutput {
  payload: Buffer;
  streamIndex: number | null;
}

interface PendingAuth {
  streamId: string;
  token: string;
  expiresAt: number;
}

interface StreamPeer {
  streamId: string;
  state: StreamTransportState;
  sessionId: string | null;
  stream: DirectTransportStream | null;
  streamSessionId: string | null;
  authenticated: boolean;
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
  directPort?: number;
  customDirectUrls?: string;
  serverFactory?: DirectServerFactory | null;
  /** Skip live STUN / NAT-PMP probes (used by unit tests with injected servers). */
  disableDiscovery?: boolean;
  /** Override discovered endpoints (used by tests). */
  staticEndpoints?: P2pDirectEndpoint[];
  pendingSafetyTimeoutMs?: number;
  cutoverTimeoutMs?: number;
  maxPayloadBytes?: number;
  debug?: boolean;
}

export class P2pPeers {
  private readonly host: DirectEndpointHost;
  private readonly peers = new Map<string, StreamPeer>();
  private readonly pendingAuth = new Map<string, PendingAuth>();
  private readonly pendingSafetyTimeoutMs: number;
  private readonly cutoverTimeoutMs: number;
  private readonly maxPayloadBytes: number;
  private readonly debugEnabled: boolean;

  constructor(
    private readonly link: P2pPeersLink,
    options: P2pPeersOptions = {},
  ) {
    const serverFactory =
      options.enabled === false || !isHostP2pEnabled()
        ? null
        : options.serverFactory !== undefined
          ? options.serverFactory
          : isDirectTransportAvailable()
            ? createDirectTransportServer
            : null;
    this.debugEnabled = options.debug ?? process.env.HERDR_REMOTE_P2P_DEBUG === '1';
    this.host = new DirectEndpointHost({
      serverFactory,
      directPort: options.directPort,
      customDirectUrls: options.customDirectUrls ?? process.env.HERDR_REMOTE_DIRECT_URL,
      disableDiscovery: options.disableDiscovery,
      staticEndpoints: options.staticEndpoints,
      onPublish: (certHash, endpoints) =>
        this.link.sendRelayJson({ type: 'host_p2p_endpoints', certHash, endpoints }),
      onStream: (stream) => this.handleIncomingStream(stream),
      log: (msg) => this.log(msg),
    });
    this.pendingSafetyTimeoutMs = options.pendingSafetyTimeoutMs ?? PENDING_SAFETY_TIMEOUT_MS;
    this.cutoverTimeoutMs = options.cutoverTimeoutMs ?? CUTOVER_TIMEOUT_MS;
    this.maxPayloadBytes = options.maxPayloadBytes ?? 5 * 1024 * 1024;
  }

  get available(): boolean {
    return this.host.available;
  }

  get serverInfo(): { port: number; certHash: string } | null {
    return this.host.serverInfo;
  }

  onRelayReady(message: { capabilities?: unknown; iceServers?: unknown }): Promise<void> {
    const caps = Array.isArray(message.capabilities) ? message.capabilities : [];
    if (!caps.includes(CAPABILITY.p2pWebtransport) && message.iceServers === undefined) {
      return Promise.resolve();
    }
    return this.host.startOrPublish(message.iceServers);
  }

  initSession(
    streamId: string,
    opts: {
      p2pPending?: boolean;
      p2pSessionId?: string;
      p2pToken?: string;
      clientIp?: string;
      iceServers?: unknown;
    } = {},
  ): void {
    this.drop(streamId);
    if (opts.iceServers !== undefined) this.host.setStunServers(opts.iceServers);
    const pending = Boolean(
      opts.p2pPending &&
        this.host.available &&
        isValidP2pSessionId(opts.p2pSessionId) &&
        isValidP2pToken(opts.p2pToken),
    );
    const peer: StreamPeer = {
      streamId,
      state: pending ? 'p2p_pending' : 'relay',
      sessionId: pending ? (opts.p2pSessionId as string) : null,
      stream: null,
      streamSessionId: null,
      authenticated: false,
      heldOutput: [],
      heldBytes: 0,
      pendingTimer: null,
      cutoverTimer: null,
    };
    this.peers.set(streamId, peer);
    if (!pending || !opts.p2pSessionId || !opts.p2pToken) return;
    this.registerPendingAuth(streamId, opts.p2pSessionId, opts.p2pToken);
    this.host.pokeClient(opts.clientIp);
    peer.pendingTimer = setTimeout(() => {
      peer.pendingTimer = null;
      if (this.peers.get(streamId) === peer && peer.state === 'p2p_pending') {
        this.fallbackToRelay(peer, false);
      }
    }, this.pendingSafetyTimeoutMs);
    peer.pendingTimer.unref?.();
  }

  getState(streamId: string): StreamTransportState {
    return this.peers.get(streamId)?.state ?? 'relay';
  }

  handlePrepare(message: RelayP2pPrepareMessage): void {
    if (!this.host.available) return;
    const streamId = streamOf(message);
    if (!streamId || !isValidP2pSessionId(message.sessionId) || !isValidP2pToken(message.token)) {
      return;
    }
    const peer = this.peers.get(streamId);
    if (!peer) return;
    peer.sessionId = message.sessionId;
    this.registerPendingAuth(streamId, message.sessionId, message.token);
    this.host.pokeClient(message.clientIp);
  }

  handleTransport(message: RelayP2pTransportMessage): void {
    const streamId = streamOf(message);
    if (!streamId) return;
    const peer = this.peers.get(streamId);
    if (!peer || message.mode !== 'relay') return;
    const keepPendingAuth =
      message.reason === 'priority_timeout' &&
      Boolean(message.sessionId) &&
      peer.state === 'p2p_pending';
    if (!keepPendingAuth && message.sessionId) {
      this.pendingAuth.delete(message.sessionId);
    }
    const closeStream =
      !message.sessionId ||
      peer.state === 'direct' ||
      peer.state === 'cutover' ||
      (!keepPendingAuth && peer.streamSessionId === message.sessionId);
    if (message.reason) this.log(`stream ${streamId} -> relay (${message.reason})`);
    this.fallbackToRelay(peer, closeStream);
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
    if (!this.sendDirectPacket(peer, encodeP2pStreamBinary(payload))) {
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
          if (this.sendDirectPacket(peer, encodeP2pStreamJson(browserPayload))) return;
          this.fallbackToRelay(peer, true);
        }
      }
    }
    this.link.sendRelayJson(payload);
  }

  sendDirectJson(streamId: string, payload: unknown): void {
    const peer = this.peers.get(streamId);
    if (!peer?.stream) return;
    if (!this.sendDirectPacket(peer, encodeP2pStreamJson(payload))) {
      this.fallbackToRelay(peer, true);
    }
  }

  drop(streamId: string): void {
    const peer = this.peers.get(streamId);
    if (!peer) return;
    this.peers.delete(streamId);
    this.clearPeerAuth(streamId);
    this.clearPeerTimers(peer);
    this.closePeerStream(peer);
    peer.heldOutput = [];
    peer.heldBytes = 0;
  }

  stopAll(): void {
    for (const streamId of [...this.peers.keys()]) this.drop(streamId);
    this.pendingAuth.clear();
    this.host.stop();
  }

  private registerPendingAuth(streamId: string, sessionId: string, token: string): void {
    const now = Date.now();
    for (const [sid, auth] of this.pendingAuth) {
      if (auth.expiresAt <= now) this.pendingAuth.delete(sid);
    }
    this.clearPeerAuth(streamId);
    this.pendingAuth.set(sessionId, { streamId, token, expiresAt: now + AUTH_TOKEN_TTL_MS });
  }

  private clearPeerAuth(streamId: string): void {
    for (const [sid, auth] of this.pendingAuth) {
      if (auth.streamId === streamId) this.pendingAuth.delete(sid);
    }
  }

  private handleIncomingStream(stream: DirectTransportStream): void {
    const decoder = new P2pStreamDecoder();
    let boundPeer: StreamPeer | null = null;
    let boundSessionId: string | null = null;
    const authTimer = setTimeout(() => {
      if (!boundPeer) stream.close();
    }, HELLO_AUTH_TIMEOUT_MS);
    authTimer.unref?.();

    const failStream = () => {
      clearTimeout(authTimer);
      stream.close();
      if (boundPeer?.stream === stream) this.fallbackToRelay(boundPeer, true);
    };
    stream.onClose(() => {
      clearTimeout(authTimer);
      if (boundPeer?.stream === stream) this.fallbackToRelay(boundPeer, true);
    });
    stream.onData((chunk) => {
      let frames: ReturnType<P2pStreamDecoder['push']>;
      try {
        frames = decoder.push(chunk);
      } catch {
        failStream();
        return;
      }
      for (const frame of frames) {
        if (!boundPeer) {
          const matched = frame.kind === 'json' ? this.authenticateHello(frame.text) : null;
          if (!matched) {
            failStream();
            return;
          }
          clearTimeout(authTimer);
          boundPeer = matched.peer;
          boundSessionId = matched.sessionId;
          this.attachAuthenticatedStream(boundPeer, boundSessionId, stream);
        } else if (boundPeer.stream !== stream) {
          return;
        } else if (frame.kind === 'binary') {
          if (boundPeer.authenticated && frame.data.byteLength <= this.maxPayloadBytes) {
            this.link.onClientBinary(boundPeer.streamId, Buffer.from(frame.data));
          }
        } else {
          this.handleAuthenticatedJson(boundPeer, boundSessionId as string, frame.text);
        }
      }
    });
  }

  private authenticateHello(rawText: string): { peer: StreamPeer; sessionId: string } | null {
    const parsed = parseJsonObject(rawText);
    if (
      parsed?.type !== 'p2p_hello' ||
      !isValidP2pSessionId(parsed.sessionId) ||
      !isValidP2pToken(parsed.token)
    ) {
      return null;
    }
    const auth = this.pendingAuth.get(parsed.sessionId);
    if (!auth) return null;
    this.pendingAuth.delete(parsed.sessionId);
    if (auth.expiresAt <= Date.now() || !timingSafeTokenEquals(auth.token, parsed.token)) {
      return null;
    }
    const peer = this.peers.get(auth.streamId);
    return peer ? { peer, sessionId: parsed.sessionId } : null;
  }

  private attachAuthenticatedStream(
    peer: StreamPeer,
    sessionId: string,
    stream: DirectTransportStream,
  ): void {
    this.closePeerStream(peer);
    peer.stream = stream;
    peer.streamSessionId = sessionId;
    peer.authenticated = true;
    this.log(`direct WebTransport authenticated for ${peer.streamId} (${stream.peerAddress})`);
    if (peer.state === 'p2p_pending') this.activateDirect(peer, sessionId, true);
    else if (peer.state === 'relay') this.beginCutover(peer, sessionId);
  }

  private handleAuthenticatedJson(peer: StreamPeer, sessionId: string, rawText: string): void {
    const parsed = parseJsonObject(rawText);
    if (!parsed) return;
    if (parsed.type === 'p2p_cutover_ack') {
      if (parsed.sessionId === sessionId && peer.state === 'cutover') {
        this.activateDirect(peer, sessionId, false);
      }
      return;
    }
    if (peer.authenticated) this.link.onClientJson(peer.streamId, rawText);
  }

  private activateDirect(peer: StreamPeer, sessionId: string, sendReady: boolean): void {
    this.clearPeerTimers(peer);
    peer.state = 'direct';
    if (
      sendReady &&
      !this.sendDirectPacket(peer, encodeP2pStreamJson({ type: 'p2p_ready', sessionId }))
    ) {
      this.fallbackToRelay(peer, true);
      return;
    }
    const buffered = peer.heldOutput.splice(0);
    peer.heldBytes = 0;
    for (let i = 0; i < buffered.length; i += 1) {
      if (this.sendDirectPacket(peer, encodeP2pStreamBinary(buffered[i].payload))) continue;
      this.fallbackToRelay(peer, true);
      for (let j = i; j < buffered.length; j += 1) {
        this.link.sendRelayFrame(
          packRelayOutput(peer.streamId, buffered[j].payload, buffered[j].streamIndex),
        );
      }
      return;
    }
  }

  private beginCutover(peer: StreamPeer, sessionId: string): void {
    this.clearPeerTimers(peer);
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

  private fallbackToRelay(peer: StreamPeer, closeStream: boolean): void {
    this.clearPeerTimers(peer);
    peer.state = 'relay';
    if (closeStream) this.closePeerStream(peer);
    const buffered = peer.heldOutput.splice(0);
    peer.heldBytes = 0;
    for (const item of buffered) {
      this.link.sendRelayFrame(packRelayOutput(peer.streamId, item.payload, item.streamIndex));
    }
  }

  private sendDirectPacket(peer: StreamPeer, packet: Uint8Array): boolean {
    if (!peer.stream) return false;
    try {
      return peer.stream.send(packet);
    } catch {
      return false;
    }
  }

  private closePeerStream(peer: StreamPeer): void {
    const stream = peer.stream;
    peer.stream = null;
    peer.streamSessionId = null;
    peer.authenticated = false;
    stream?.close();
  }

  private clearPeerTimers(peer: StreamPeer): void {
    if (peer.pendingTimer) clearTimeout(peer.pendingTimer);
    if (peer.cutoverTimer) clearTimeout(peer.cutoverTimer);
    peer.pendingTimer = null;
    peer.cutoverTimer = null;
  }

  private log(message: string): void {
    if (this.debugEnabled) process.stderr.write(`herdr-remote p2p: ${message}\n`);
  }
}
