// Direct WebTransport (HTTP/3 QUIC) bootstrap, transport state and stream framing.
// Browser-safe (Uint8Array / DataView / TextEncoder / TextDecoder only, no Node
// Buffer) so both the host connector and the web app share one implementation.

export const P2P_DIRECT_PATH = '/herdr';
/** Covers a 3 MB base64 one-shot paste and multi-MB Kitty graphics frames. */
export const P2P_MAX_MESSAGE_BYTES = 8 * 1024 * 1024;
/** Priority direct-connect window before falling back to relayed data. */
export const P2P_CONNECT_TIMEOUT_MS = 2_500;
export const P2P_RETRY_INITIAL_MS = 5_000;
export const P2P_RETRY_MAX_MS = 60_000;
export const P2P_MAX_ICE_SERVERS = 8;
export const P2P_MAX_ENDPOINTS = 12;
export const P2P_MAX_REASON_LENGTH = 64;

const P2P_SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;
const P2P_TOKEN_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;
/** Base64-encoded 32-byte SHA-256 digest of the host's X.509 DER certificate. */
const P2P_CERT_HASH_PATTERN = /^[A-Za-z0-9+/]{43}=$/;
const ICE_URL_PATTERN = /^(?:stuns?|turns?):[^\s,]{3,256}$/i;

export interface IceServerConfig {
  urls: string | string[];
  username?: string;
  credential?: string;
}

/**
 * Default multi-region STUN pool used by the host connector to discover its
 * external UDP mapping. The host probes these in parallel on ephemeral sockets
 * and uses the lowest-latency reachable server so domestic/direct paths win.
 */
export const DEFAULT_ICE_SERVERS: readonly IceServerConfig[] = [
  { urls: 'stun:stun.chat.bilibili.com:3478' },
  { urls: 'stun:stun.cloudflare.com:3478' },
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun.miwifi.com:3478' },
];

export type TransportMode = 'local' | 'connecting' | 'direct' | 'relay';
export type P2pEndpointScope = 'custom' | 'lan' | 'vpn' | 'ipv6' | 'upnp' | 'stun';
export type P2pProtocol = 'quic';
export type P2pIpVersion = 'ipv4' | 'ipv6';

export interface P2pDirectEndpoint {
  url: string;
  scope: P2pEndpointScope;
  ipVersion: P2pIpVersion;
}

export interface P2pTransportDetails {
  endpointScope?: P2pEndpointScope;
  protocol?: P2pProtocol;
  ipVersion?: P2pIpVersion;
  fallbackReason?: string;
}

export interface P2pBootstrapConfig {
  enabled: boolean;
  sessionId: string;
  token: string;
  certHash: string;
  endpoints: P2pDirectEndpoint[];
  connectTimeoutMs: number;
}

// ---------------------------------------------------------------------------
// Coordination messages across the relay WebSocket
// ---------------------------------------------------------------------------

/** Browser asks the relay for a fresh direct-connect token & latest endpoints. */
export interface ClientP2pRetryMessage {
  type: 'p2p_retry';
}

export interface ClientP2pTransportMessage {
  type: 'p2p_transport';
  sessionId?: string;
  mode: 'direct' | 'relay';
  reason?: string;
  endpointScope?: P2pEndpointScope;
  protocol?: P2pProtocol;
  ipVersion?: P2pIpVersion;
}

/** Relay answers `p2p_retry` with fresh session credentials and host endpoints. */
export interface ServerP2pRetryReadyMessage {
  type: 'p2p_retry_ready';
  p2p: P2pBootstrapConfig;
}

/**
 * Ordered cutover marker sent over the relay WebSocket right before the host
 * moves an already-relayed stream onto an open WebTransport stream, guaranteeing
 * every earlier relayed byte reaches the terminal before any direct byte does.
 */
export interface ServerP2pCutoverMessage {
  type: 'p2p_cutover';
  sessionId: string;
}

/** Host advertises its WebTransport certificate hash and reachable endpoints. */
export interface HostP2pEndpointsMessage {
  type: 'host_p2p_endpoints';
  certHash: string;
  endpoints: P2pDirectEndpoint[];
}

export interface HostP2pCutoverMessage {
  type: 'p2p_cutover';
  clientId?: string;
  streamId?: string;
  sessionId: string;
}

/** Relay authorizes a fresh direct WebTransport attempt for an active stream. */
export interface RelayP2pPrepareMessage {
  type: 'p2p_prepare';
  clientId?: string;
  streamId?: string;
  sessionId: string;
  token: string;
  clientIp?: string;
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
// Control messages carried inside the direct WebTransport bidirectional stream
// ---------------------------------------------------------------------------

export interface P2pChannelHelloMessage {
  type: 'p2p_hello';
  sessionId: string;
  token: string;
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

export function isValidP2pToken(value: unknown): value is string {
  return typeof value === 'string' && P2P_TOKEN_PATTERN.test(value);
}

export function isValidP2pCertHash(value: unknown): value is string {
  return typeof value === 'string' && P2P_CERT_HASH_PATTERN.test(value);
}

export function sanitizeP2pEndpointScope(value: unknown): P2pEndpointScope | undefined {
  if (
    value === 'custom' ||
    value === 'lan' ||
    value === 'vpn' ||
    value === 'ipv6' ||
    value === 'upnp' ||
    value === 'stun'
  ) {
    return value;
  }
  return undefined;
}

export function sanitizeP2pProtocol(value: unknown): P2pProtocol | undefined {
  return value === 'quic' ? 'quic' : undefined;
}

export function sanitizeP2pIpVersion(value: unknown): P2pIpVersion | undefined {
  return value === 'ipv4' || value === 'ipv6' ? value : undefined;
}

export function sanitizeP2pReason(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const cleaned = value.trim().slice(0, P2P_MAX_REASON_LENGTH);
  return cleaned || undefined;
}

export function sanitizeP2pEndpoints(value: unknown): P2pDirectEndpoint[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const result: P2pDirectEndpoint[] = [];
  for (const raw of value) {
    if (result.length >= P2P_MAX_ENDPOINTS) break;
    if (!raw || typeof raw !== 'object') continue;
    const entry = raw as Record<string, unknown>;
    if (typeof entry.url !== 'string' || entry.url.length > 256) continue;
    const scope = sanitizeP2pEndpointScope(entry.scope);
    const ipVersion = sanitizeP2pIpVersion(entry.ipVersion);
    if (!scope || !ipVersion) continue;
    let parsed: URL;
    try {
      parsed = new URL(entry.url.trim());
    } catch {
      continue;
    }
    if (parsed.protocol !== 'https:' || !parsed.hostname) continue;
    const port = parsed.port ? Number.parseInt(parsed.port, 10) : 443;
    if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
    const normalized = parsed.toString();
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    result.push({ url: normalized, scope, ipVersion });
  }
  return result;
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

/** Parse STUN/ICE servers from an array, JSON array string, or comma-separated URLs. */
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

// ---------------------------------------------------------------------------
// Length-prefixed framing on a reliable ordered WebTransport bidirectional stream
//
// Byte 0:     0x00 = raw binary terminal payload, 0x01 = UTF-8 JSON message.
// Bytes 1..4: uint32 big-endian payload byte length (<= P2P_MAX_MESSAGE_BYTES).
// Bytes 5..:  payload bytes.
// ---------------------------------------------------------------------------

const STREAM_HEADER_BYTES = 5;
const STREAM_KIND_BINARY = 0x00;
const STREAM_KIND_JSON = 0x01;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function packStreamFrame(kind: number, body: Uint8Array): Uint8Array {
  if (body.byteLength > P2P_MAX_MESSAGE_BYTES) {
    throw new RangeError('P2P message exceeds size limit');
  }
  const packet = new Uint8Array(STREAM_HEADER_BYTES + body.byteLength);
  packet[0] = kind;
  new DataView(packet.buffer, packet.byteOffset, STREAM_HEADER_BYTES).setUint32(
    1,
    body.byteLength,
    false,
  );
  packet.set(body, STREAM_HEADER_BYTES);
  return packet;
}

export function encodeP2pStreamBinary(data: Uint8Array): Uint8Array {
  return packStreamFrame(STREAM_KIND_BINARY, data);
}

export function encodeP2pStreamJson(payload: unknown): Uint8Array {
  return packStreamFrame(STREAM_KIND_JSON, textEncoder.encode(JSON.stringify(payload)));
}

export type DecodedP2pFrame = { kind: 'binary'; data: Uint8Array } | { kind: 'json'; text: string };

export class P2pStreamDecoder {
  private buffer: Uint8Array = new Uint8Array(0);

  push(chunk: Uint8Array): DecodedP2pFrame[] {
    if (chunk.byteLength === 0) return [];
    let data: Uint8Array;
    if (this.buffer.byteLength === 0) {
      data = chunk;
    } else {
      data = new Uint8Array(this.buffer.byteLength + chunk.byteLength);
      data.set(this.buffer, 0);
      data.set(chunk, this.buffer.byteLength);
    }

    const frames: DecodedP2pFrame[] = [];
    let offset = 0;

    while (offset + STREAM_HEADER_BYTES <= data.byteLength) {
      const kindByte = data[offset];
      if (kindByte !== STREAM_KIND_BINARY && kindByte !== STREAM_KIND_JSON) {
        this.reset();
        throw new Error(`Invalid P2P stream frame kind: ${kindByte}`);
      }
      const length = new DataView(data.buffer, data.byteOffset + offset + 1, 4).getUint32(0, false);
      if (length > P2P_MAX_MESSAGE_BYTES) {
        this.reset();
        throw new RangeError('P2P message exceeds size limit');
      }
      const frameEnd = offset + STREAM_HEADER_BYTES + length;
      if (frameEnd > data.byteLength) break;
      const body = data.subarray(offset + STREAM_HEADER_BYTES, frameEnd);
      if (kindByte === STREAM_KIND_JSON) {
        frames.push({ kind: 'json', text: textDecoder.decode(body) });
      } else {
        frames.push({ kind: 'binary', data: body.slice() });
      }
      offset = frameEnd;
    }

    this.buffer = offset < data.byteLength ? data.slice(offset) : new Uint8Array(0);
    return frames;
  }

  reset(): void {
    this.buffer = new Uint8Array(0);
  }
}
