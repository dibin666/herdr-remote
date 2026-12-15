// WebRTC P2P signaling, transport state and DataChannel chunk framing.
// Browser-safe (Uint8Array / TextEncoder / TextDecoder only, no Node Buffer) so
// both the host connector and the web app share the exact same implementation.

export const P2P_CHANNEL_LABEL = 'herdr-v1';
/** Safe across every browser and SCTP stack without hitting maxMessageSize. */
export const P2P_MAX_CHUNK_BYTES = 16_384;
/** Covers a 3 MB base64 one-shot paste and multi-MB Kitty graphics frames. */
export const P2P_MAX_MESSAGE_BYTES = 8 * 1024 * 1024;
/** Priority hole-punching window before falling back to relayed data. */
export const P2P_CONNECT_TIMEOUT_MS = 2_500;
export const P2P_RETRY_INITIAL_MS = 5_000;
export const P2P_RETRY_MAX_MS = 60_000;
export const P2P_MAX_SDP_BYTES = 32_768;
export const P2P_MAX_CANDIDATE_BYTES = 1_024;
export const P2P_MAX_MID_LENGTH = 64;
export const P2P_MAX_ICE_SERVERS = 8;
export const P2P_MAX_REASON_LENGTH = 64;

const P2P_SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;
const ICE_URL_PATTERN = /^(?:stuns?|turns?):[^\s,]{3,256}$/i;

export interface IceServerConfig {
  urls: string | string[];
  username?: string;
  credential?: string;
}

/**
 * Default multi-region STUN pool: global Anycast + mainland China domestic
 * endpoints + Google fallback so discovery stays fast both inside and outside China.
 */
export const DEFAULT_ICE_SERVERS: readonly IceServerConfig[] = [
  { urls: 'stun:stun.cloudflare.com:3478' },
  { urls: 'stun:stun.miwifi.com:3478' },
  { urls: 'stun:stun.chat.bilibili.com:3478' },
  { urls: 'stun:stun.l.google.com:19302' },
];

export type TransportMode = 'local' | 'connecting' | 'direct' | 'relay';
export type P2pCandidateType = 'host' | 'srflx' | 'prflx' | 'relay' | 'unknown';
export type P2pProtocol = 'udp' | 'tcp';
export type P2pIpVersion = 'ipv4' | 'ipv6';

export interface P2pTransportDetails {
  candidateType?: P2pCandidateType;
  protocol?: P2pProtocol;
  ipVersion?: P2pIpVersion;
  fallbackReason?: string;
}

export interface P2pBootstrapConfig {
  enabled: boolean;
  sessionId: string;
  iceServers: IceServerConfig[];
  connectTimeoutMs: number;
}

export type P2pSignalPayload =
  | { kind: 'offer'; sdp: string }
  | { kind: 'answer'; sdp: string }
  | { kind: 'candidate'; candidate: string; mid: string };

// ---------------------------------------------------------------------------
// Signaling & transport messages across the relay WebSocket
// ---------------------------------------------------------------------------

export interface ClientP2pSignalMessage {
  type: 'p2p_signal';
  sessionId: string;
  signal: P2pSignalPayload;
}

export interface ClientP2pTransportMessage {
  type: 'p2p_transport';
  sessionId?: string;
  mode: 'direct' | 'relay';
  reason?: string;
  candidateType?: P2pCandidateType;
  protocol?: P2pProtocol;
  ipVersion?: P2pIpVersion;
}

export interface ServerP2pSignalMessage {
  type: 'p2p_signal';
  sessionId: string;
  signal: P2pSignalPayload;
}

/**
 * Ordered cutover marker sent over the relay WebSocket right before the host
 * moves an already-relayed stream onto an open DataChannel, guaranteeing every
 * earlier relayed byte reaches the terminal before any direct byte does.
 */
export interface ServerP2pCutoverMessage {
  type: 'p2p_cutover';
  sessionId: string;
}

export interface HostP2pSignalMessage {
  type: 'p2p_signal';
  clientId?: string;
  streamId?: string;
  sessionId: string;
  signal: P2pSignalPayload;
}

export interface HostP2pCutoverMessage {
  type: 'p2p_cutover';
  clientId?: string;
  streamId?: string;
  sessionId: string;
}

export interface RelayP2pSignalMessage {
  type: 'p2p_signal';
  clientId?: string;
  streamId?: string;
  sessionId: string;
  signal: P2pSignalPayload;
}

export interface RelayP2pTransportMessage {
  type: 'p2p_transport';
  clientId?: string;
  streamId?: string;
  sessionId?: string;
  mode: 'direct' | 'relay';
  reason?: string;
}

// ---------------------------------------------------------------------------
// Control messages carried inside the WebRTC DataChannel
// ---------------------------------------------------------------------------

export interface P2pChannelHelloMessage {
  type: 'p2p_hello';
  sessionId: string;
}

export interface P2pChannelReadyMessage {
  type: 'p2p_ready';
  sessionId: string;
}

export interface P2pChannelCutoverAckMessage {
  type: 'p2p_cutover_ack';
  sessionId: string;
}

// ---------------------------------------------------------------------------
// Sanitizers
// ---------------------------------------------------------------------------

export function isValidP2pSessionId(value: unknown): value is string {
  return typeof value === 'string' && P2P_SESSION_ID_PATTERN.test(value);
}

export function sanitizeIceServers(value: unknown): IceServerConfig[] {
  if (!Array.isArray(value)) return [];
  const result: IceServerConfig[] = [];
  for (const raw of value) {
    if (result.length >= P2P_MAX_ICE_SERVERS) break;
    if (typeof raw === 'string') {
      const url = raw.trim();
      if (ICE_URL_PATTERN.test(url)) result.push({ urls: url });
      continue;
    }
    if (!raw || typeof raw !== 'object') continue;
    const entry = raw as Record<string, unknown>;
    const rawUrls = Array.isArray(entry.urls)
      ? entry.urls
      : typeof entry.urls === 'string'
        ? [entry.urls]
        : [];
    const urls = rawUrls
      .filter((u): u is string => typeof u === 'string')
      .map((u) => u.trim())
      .filter((u) => ICE_URL_PATTERN.test(u));
    if (urls.length === 0) continue;
    const sanitized: IceServerConfig = { urls: urls.length === 1 ? urls[0] : urls };
    if (typeof entry.username === 'string' && entry.username.length <= 256) {
      sanitized.username = entry.username;
    }
    if (typeof entry.credential === 'string' && entry.credential.length <= 256) {
      sanitized.credential = entry.credential;
    }
    result.push(sanitized);
  }
  return result;
}

/** Parse ICE servers from an array, JSON array string, or comma-separated STUN/TURN URLs. */
export function parseIceServers(value: unknown): IceServerConfig[] | null {
  if (Array.isArray(value)) return sanitizeIceServers(value);
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('[')) {
    try {
      return sanitizeIceServers(JSON.parse(trimmed));
    } catch {
      return null;
    }
  }
  return sanitizeIceServers(
    trimmed
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean),
  );
}

export function sanitizeP2pSignal(value: unknown): P2pSignalPayload | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  if (raw.kind === 'offer' || raw.kind === 'answer') {
    if (typeof raw.sdp !== 'string' || raw.sdp.length === 0 || raw.sdp.length > P2P_MAX_SDP_BYTES) {
      return null;
    }
    return { kind: raw.kind, sdp: raw.sdp };
  }
  if (raw.kind === 'candidate') {
    if (
      typeof raw.candidate !== 'string' ||
      raw.candidate.length === 0 ||
      raw.candidate.length > P2P_MAX_CANDIDATE_BYTES ||
      typeof raw.mid !== 'string' ||
      raw.mid.length > P2P_MAX_MID_LENGTH
    ) {
      return null;
    }
    return { kind: 'candidate', candidate: raw.candidate, mid: raw.mid };
  }
  return null;
}

export function sanitizeCandidateType(value: unknown): P2pCandidateType | undefined {
  if (
    value === 'host' ||
    value === 'srflx' ||
    value === 'prflx' ||
    value === 'relay' ||
    value === 'unknown'
  ) {
    return value;
  }
  return undefined;
}

export function sanitizeP2pProtocol(value: unknown): P2pProtocol | undefined {
  return value === 'udp' || value === 'tcp' ? value : undefined;
}

export function sanitizeP2pIpVersion(value: unknown): P2pIpVersion | undefined {
  return value === 'ipv4' || value === 'ipv6' ? value : undefined;
}

export function sanitizeP2pReason(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const cleaned = value.trim().slice(0, P2P_MAX_REASON_LENGTH);
  return cleaned || undefined;
}

// ---------------------------------------------------------------------------
// DataChannel chunked framing (1-byte header, ordered reliable SCTP channel)
//
// Bit 7 (0x80): 1 = final chunk of logical message, 0 = more chunks follow.
// Bit 6 (0x40): 0 = raw binary terminal payload, 1 = UTF-8 JSON message.
// ---------------------------------------------------------------------------

const FRAME_FLAG_FINAL = 0x80;
const FRAME_FLAG_JSON = 0x40;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function splitFramed(bytes: Uint8Array, kindFlag: number): Uint8Array[] {
  if (bytes.byteLength <= P2P_MAX_CHUNK_BYTES) {
    const packet = new Uint8Array(1 + bytes.byteLength);
    packet[0] = FRAME_FLAG_FINAL | kindFlag;
    packet.set(bytes, 1);
    return [packet];
  }
  const packets: Uint8Array[] = [];
  for (let offset = 0; offset < bytes.byteLength; offset += P2P_MAX_CHUNK_BYTES) {
    const end = Math.min(bytes.byteLength, offset + P2P_MAX_CHUNK_BYTES);
    const isFinal = end >= bytes.byteLength;
    const slice = bytes.subarray(offset, end);
    const packet = new Uint8Array(1 + slice.byteLength);
    packet[0] = (isFinal ? FRAME_FLAG_FINAL : 0) | kindFlag;
    packet.set(slice, 1);
    packets.push(packet);
  }
  return packets;
}

export function encodeP2pBinary(data: Uint8Array): Uint8Array[] {
  return splitFramed(data, 0);
}

export function encodeP2pJson(payload: unknown): Uint8Array[] {
  return splitFramed(textEncoder.encode(JSON.stringify(payload)), FRAME_FLAG_JSON);
}

export type DecodedP2pFrame = { kind: 'binary'; data: Uint8Array } | { kind: 'json'; text: string };

export class P2pFrameAssembler {
  private chunks: Uint8Array[] = [];
  private bufferedBytes = 0;
  private activeKind: 'binary' | 'json' | null = null;

  push(packet: Uint8Array): DecodedP2pFrame | null {
    if (packet.byteLength === 0) return null;
    const header = packet[0];
    const isFinal = (header & FRAME_FLAG_FINAL) !== 0;
    const kind: 'binary' | 'json' = (header & FRAME_FLAG_JSON) !== 0 ? 'json' : 'binary';
    const body = packet.subarray(1);

    // Fast path: single-chunk complete message (99% of keystrokes and echoes).
    if (this.chunks.length === 0 && isFinal) {
      if (body.byteLength > P2P_MAX_MESSAGE_BYTES) {
        throw new RangeError('P2P message exceeds size limit');
      }
      if (kind === 'json') return { kind: 'json', text: textDecoder.decode(body) };
      // Copy out of the header-bearing packet so callers own a clean view.
      return { kind: 'binary', data: body.slice() };
    }

    if (this.activeKind !== null && this.activeKind !== kind) {
      this.reset();
      throw new Error('P2P frame kind changed mid-message');
    }
    if (this.bufferedBytes + body.byteLength > P2P_MAX_MESSAGE_BYTES) {
      this.reset();
      throw new RangeError('P2P message exceeds size limit');
    }

    this.activeKind = kind;
    this.chunks.push(body.slice());
    this.bufferedBytes += body.byteLength;

    if (!isFinal) return null;

    const merged = new Uint8Array(this.bufferedBytes);
    let offset = 0;
    for (const chunk of this.chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    this.reset();
    return kind === 'json'
      ? { kind: 'json', text: textDecoder.decode(merged) }
      : { kind: 'binary', data: merged };
  }

  reset(): void {
    this.chunks = [];
    this.bufferedBytes = 0;
    this.activeKind = null;
  }
}
