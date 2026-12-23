// Lazy loader for `werift` (pure-TS WebRTC stack) and shared host-side P2P
// packet helpers.
//
// `werift` is imported lazily when the host connector negotiates a WebRTC
// session so CLI commands, TUI, and updater never pay for loading it.

import crypto from 'node:crypto';
import {
  CAPABILITY,
  FRAME_TYPE_OUTPUT,
  type HostP2pSessionParams,
  type P2pBinaryChunkMeta,
  type P2pFallbackReason,
  type P2pNatType,
  type P2pSignalPayload,
  type P2pStrategy,
  type P2pTransportDetails,
  isP2pFatalFallbackReason,
  isValidP2pAttemptId,
  isValidP2pSessionId,
  isValidP2pToken,
  packStreamFrame,
  packStreamFrameV2,
  sanitizeClipboardRequestId,
  sanitizeClipboardText,
  sanitizeOpenLinkUrl,
} from 'herdr-remote-relay/protocol';
import type {
  RTCDtlsTransport as WeriftDtlsTransport,
  RTCPeerConnection as WeriftPeerConnection,
} from 'werift';

const DIRECT_PORT_RANGE_SPAN = 63;
const MAX_PORT = 65_535;

type WeriftPeerConnectionCtor = typeof WeriftPeerConnection;
type WeriftDtlsTransportCtor = typeof WeriftDtlsTransport;

export interface WeriftModule {
  RTCPeerConnection: WeriftPeerConnectionCtor;
  RTCDtlsTransport?: Pick<WeriftDtlsTransportCtor, 'generateCertificate'>;
}

let cachedModule: WeriftModule | null | undefined;

export function isHostP2pEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const flag = env.HERDR_REMOTE_P2P?.trim().toLowerCase();
  return flag !== '0' && flag !== 'false' && flag !== 'off';
}

/**
 * Convert an explicit `HERDR_REMOTE_DIRECT_PORT` (or `directPort` option) into
 * an inclusive `[min, max]` range for `werift`'s `icePortRange` (which requires
 * `min !== max`). Returns undefined when unset or `0` (ephemeral OS ports).
 */
export function resolveDirectPortRange(
  directPort?: number,
  env: NodeJS.ProcessEnv = process.env,
): [number, number] | undefined {
  let port = directPort;
  if (port === undefined) {
    const raw = env.HERDR_REMOTE_DIRECT_PORT?.trim();
    if (!raw) return undefined;
    port = Number.parseInt(raw, 10);
  }
  if (!Number.isInteger(port) || port < 1 || port > MAX_PORT) return undefined;
  if (port === MAX_PORT) return [MAX_PORT - 1, MAX_PORT];
  return [port, Math.min(port + DIRECT_PORT_RANGE_SPAN, MAX_PORT)];
}

/** Lazy dynamic import of pure-TS `werift` (bundled directly by esbuild). */
export async function loadWeriftModule(
  env: NodeJS.ProcessEnv = process.env,
): Promise<WeriftModule | null> {
  if (!isHostP2pEnabled(env)) return null;
  if (cachedModule !== undefined) return cachedModule;
  try {
    const mod = (await import('werift')) as unknown as WeriftModule & {
      default?: WeriftModule;
    };
    const api = mod.RTCPeerConnection ? mod : mod.default;
    if (!api?.RTCPeerConnection) {
      cachedModule = null;
      return null;
    }
    cachedModule = {
      RTCPeerConnection: api.RTCPeerConnection,
      ...(api.RTCDtlsTransport ? { RTCDtlsTransport: api.RTCDtlsTransport } : {}),
    };
    return cachedModule;
  } catch (error) {
    process.stderr.write(
      `herdr-remote host connector: WebRTC P2P unavailable (${(error as Error).message}); using relay mode\n`,
    );
    cachedModule = null;
    return null;
  }
}

/** Per-stream host JSON messages that bypass the relay when direct WebRTC is active. */
export const P2P_DIRECT_HOST_TYPES = new Set([
  'host_font_chunk',
  'host_font_subset_ready',
  'fs_list_response',
  'fs_download_ready',
  'fs_download_chunk',
  'fs_preview_response',
  'fs_mutation_done',
  'fs_upload_chunk_request',
  'paste_file_ready',
  'paste_file_chunk_request',
  'open_link',
  'clipboard_write',
  'clipboard_read',
  'error',
]);

/** Normalize a host message to the exact browser-facing shape the relay emits. */
export function toBrowserJsonPayload(
  payload: Record<string, unknown>,
): Record<string, unknown> | null {
  const { clientId: _c, streamId: _s, ...rest } = payload;
  if (rest.type === 'open_link') {
    const url = sanitizeOpenLinkUrl(rest.url);
    return url ? { type: 'open_link', url } : null;
  }
  if (rest.type === 'clipboard_write') {
    const text = sanitizeClipboardText(rest.text);
    return text !== null ? { type: 'clipboard_write', text } : null;
  }
  if (rest.type === 'clipboard_read') {
    const requestId = sanitizeClipboardRequestId(rest.requestId);
    return requestId ? { type: 'clipboard_read', requestId } : null;
  }
  return rest;
}

function timingSafeTokenEquals(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function parseJsonObject(rawText: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(rawText);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    // Drop malformed JSON frames without tearing down the session.
    return null;
  }
}

export function packRelayOutput(
  streamId: string,
  payload: Buffer,
  streamIndex: number | null,
): Buffer {
  return streamIndex !== null
    ? packStreamFrameV2(FRAME_TYPE_OUTPUT, streamIndex, payload)
    : packStreamFrame('output', streamId, payload);
}

export interface P2pAttemptAuthState {
  sessionId: string;
  attemptId: string;
  token: string;
  expiresAt: number;
}

export interface P2pAttemptState<TSession> extends P2pAttemptAuthState {
  strategy: P2pStrategy;
  authenticated: boolean;
  compressEnabled: boolean;
  binaryChunksEnabled: boolean;
  browserNatType?: P2pNatType;
  session: TSession | null;
  earlySignals: P2pSignalPayload[];
  authTimer: NodeJS.Timeout | null;
  cancelled: boolean;
}

export interface P2pHelloAuthResult {
  compress: boolean;
  binaryChunks: boolean;
  capabilities: string[];
}

const MAX_P2P_HELLO_CAPABILITIES = 32;

export function isValidHostP2pParams(params: HostP2pSessionParams): boolean {
  return (
    isValidP2pSessionId(params.sessionId) &&
    isValidP2pAttemptId(params.attemptId) &&
    isValidP2pToken(params.token)
  );
}

export function disposeP2pAttempt<TSession extends { close(): void }>(
  attempt: P2pAttemptState<TSession>,
): void {
  attempt.cancelled = true;
  attempt.token = '';
  attempt.earlySignals = [];
  if (attempt.authTimer) clearTimeout(attempt.authTimer);
  attempt.authTimer = null;
  attempt.session?.close();
  attempt.session = null;
}
export function createP2pAttemptState<TSession>(
  params: HostP2pSessionParams,
  ttlMs: number,
): P2pAttemptState<TSession> {
  return {
    sessionId: params.sessionId,
    attemptId: params.attemptId,
    token: params.token,
    strategy: params.strategy,
    expiresAt: Date.now() + ttlMs,
    authenticated: false,
    compressEnabled: false,
    binaryChunksEnabled: false,
    session: null,
    earlySignals: [],
    authTimer: null,
    cancelled: false,
  };
}

/** Validate and consume a single-use `p2p_hello` authentication frame. */
export function consumeP2pHelloAuth(
  attempt: P2pAttemptAuthState,
  rawText: string,
): P2pHelloAuthResult | null {
  const parsed = parseJsonObject(rawText);
  if (
    parsed?.type !== 'p2p_hello' ||
    parsed.sessionId !== attempt.sessionId ||
    (parsed.attemptId !== undefined && parsed.attemptId !== attempt.attemptId) ||
    !isValidP2pToken(parsed.token)
  ) {
    return null;
  }
  const expected = attempt.token;
  attempt.token = '';
  if (
    !expected ||
    attempt.expiresAt <= Date.now() ||
    !timingSafeTokenEquals(expected, parsed.token)
  ) {
    return null;
  }
  const rawCaps = Array.isArray(parsed.capabilities)
    ? parsed.capabilities.slice(0, MAX_P2P_HELLO_CAPABILITIES)
    : [];
  const compress = rawCaps.includes(CAPABILITY.p2pCompress);
  const binaryChunks = rawCaps.includes(CAPABILITY.p2pBinaryChunks);
  const capabilities: string[] = [];
  if (compress) capabilities.push(CAPABILITY.p2pCompress);
  if (binaryChunks) capabilities.push(CAPABILITY.p2pBinaryChunks);
  return { compress, binaryChunks, capabilities };
}

export function isMatchingCutoverAck(
  attempt: Pick<P2pAttemptAuthState, 'sessionId' | 'attemptId'>,
  rawText: string,
): boolean {
  const parsed = parseJsonObject(rawText);
  return (
    parsed?.type === 'p2p_cutover_ack' &&
    parsed.sessionId === attempt.sessionId &&
    (!parsed.attemptId || parsed.attemptId === attempt.attemptId)
  );
}

export function buildHostP2pDirectReport(params: {
  streamId: string;
  sessionId: string;
  attemptId: string;
  hostNatType: P2pNatType;
  browserNatType?: P2pNatType;
  strategy: P2pStrategy;
  stats: Partial<P2pTransportDetails>;
}): Record<string, unknown> {
  return {
    type: 'p2p_report',
    clientId: params.streamId,
    streamId: params.streamId,
    sessionId: params.sessionId,
    attemptId: params.attemptId,
    mode: 'direct',
    ...params.stats,
    hostNatType: params.hostNatType,
    ...(params.browserNatType ? { browserNatType: params.browserNatType } : {}),
    strategy: params.strategy,
  };
}

export type StreamTransportState = 'relay' | 'cutover' | 'direct';

export interface StreamPeerState<TSession> {
  streamId: string;
  state: StreamTransportState;
  activeAttempt: P2pAttemptState<TSession> | null;
  heldOutput: Array<{ payload: Buffer; streamIndex: number | null }>;
  heldBytes: number;
  cutoverPaused: boolean;
  directPaused: boolean;
  cutoverTimer: NodeJS.Timeout | null;
}

export function createStreamPeerState<TSession>(streamId: string): StreamPeerState<TSession> {
  return {
    streamId,
    state: 'relay',
    activeAttempt: null,
    heldOutput: [],
    heldBytes: 0,
    cutoverPaused: false,
    directPaused: false,
    cutoverTimer: null,
  };
}

export function clearPeerCutoverTimer<TSession>(peer: StreamPeerState<TSession>): void {
  if (peer.cutoverTimer) {
    clearTimeout(peer.cutoverTimer);
    peer.cutoverTimer = null;
  }
}

export interface P2pPeersLink {
  sendRelayJson(payload: unknown): void;
  sendRelayFrame(frame: Buffer): void;
  sendRelayOutput?(streamId: string, payload: Buffer, streamIndex: number | null): void;
  onClientBinary(streamId: string, bytes: Buffer): void;
  onClientJson(streamId: string, rawText: string): void;
  onClientBinaryChunk?(streamId: string, meta: P2pBinaryChunkMeta, data: Buffer): void;
  onBackpressureChange?(
    streamId: string,
    reason: 'p2p_cutover' | 'p2p_direct',
    paused: boolean,
  ): void;
}

export function setStreamPeerPause<TSession>(
  peer: StreamPeerState<TSession>,
  link: P2pPeersLink,
  reason: 'p2p_cutover' | 'p2p_direct',
  paused: boolean,
): void {
  const field = reason === 'p2p_cutover' ? 'cutoverPaused' : 'directPaused';
  if (peer[field] === paused) return;
  peer[field] = paused;
  link.onBackpressureChange?.(peer.streamId, reason, paused);
}

export function buildHostP2pFallbackReport(params: {
  streamId: string;
  sessionId: string;
  attemptId: string;
  hostNatType: P2pNatType;
  browserNatType?: P2pNatType;
  strategy: P2pStrategy;
  fallbackReason: P2pFallbackReason;
}): Record<string, unknown> {
  return {
    type: 'p2p_report',
    clientId: params.streamId,
    streamId: params.streamId,
    sessionId: params.sessionId,
    attemptId: params.attemptId,
    mode: 'relay',
    hostNatType: params.hostNatType,
    ...(params.browserNatType ? { browserNatType: params.browserNatType } : {}),
    strategy: params.strategy,
    fallbackReason: params.fallbackReason,
    fatal: isP2pFatalFallbackReason(params.fallbackReason),
  };
}
