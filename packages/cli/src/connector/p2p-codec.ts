// Host-side WebRTC DataChannel deflate-raw compression, bounded decompression,
// and direct frame send helpers using Node's `node:zlib` (level 3 outbound,
// strict `P2P_MAX_MESSAGE_BYTES` cap on decompressed output).

import zlib from 'node:zlib';
import {
  type DecodedP2pFrame,
  P2P_MAX_MESSAGE_BYTES,
  type P2pBinaryChunkMeta,
  type ResolvedP2pFrame,
  encodeP2pBinaryChunk,
  encodeP2pBinaryMaybeCompressed,
  encodeP2pJson,
  encodeP2pJsonMaybeCompressed,
  resolveP2pFrameSync,
} from 'herdr-remote-relay/protocol';
import { type P2pAttemptState, consumeP2pHelloAuth } from './p2p-loader.js';

const HOST_DEFLATE_LEVEL = 3;

export interface DirectFrameSender {
  sendFrame(encodedFrame: Uint8Array): boolean;
}

function deflateRaw(raw: Uint8Array): Uint8Array {
  return zlib.deflateRawSync(raw, { level: HOST_DEFLATE_LEVEL });
}

function inflateRawBounded(compressed: Uint8Array, maxBytes: number): Uint8Array {
  return zlib.inflateRawSync(compressed, { maxOutputLength: maxBytes });
}

export function encodeHostP2pBinary(data: Uint8Array, compress: boolean): Uint8Array {
  return encodeP2pBinaryMaybeCompressed(data, compress ? deflateRaw : undefined);
}

export function encodeHostP2pJson(payload: unknown, compress: boolean): Uint8Array {
  return encodeP2pJsonMaybeCompressed(payload, compress ? deflateRaw : undefined);
}

export function decodeHostP2pFrame(frame: DecodedP2pFrame): ResolvedP2pFrame {
  return resolveP2pFrameSync(frame, (compressed) =>
    inflateRawBounded(compressed, P2P_MAX_MESSAGE_BYTES),
  );
}

function encodeHostP2pReadyFrame(
  sessionId: string,
  attemptId: string,
  capabilities: readonly string[],
): Uint8Array {
  return encodeP2pJson({
    type: 'p2p_ready',
    sessionId,
    attemptId,
    ...(capabilities.length > 0 ? { capabilities } : {}),
  });
}

export function completeHostP2pHello<TSession extends DirectFrameSender>(
  attempt: P2pAttemptState<TSession>,
  frame: DecodedP2pFrame,
): 'ok' | 'ice_failed' | 'cutover_failed' {
  const auth = frame.kind === 'json' ? consumeP2pHelloAuth(attempt, frame.text) : null;
  if (!auth) return 'ice_failed';
  if (attempt.authTimer) clearTimeout(attempt.authTimer);
  attempt.authTimer = null;
  attempt.authenticated = true;
  attempt.compressEnabled = auth.compress;
  attempt.binaryChunksEnabled = auth.binaryChunks;
  const ready = encodeHostP2pReadyFrame(attempt.sessionId, attempt.attemptId, auth.capabilities);
  return attempt.session?.sendFrame(ready) ? 'ok' : 'cutover_failed';
}

export function sendHostDirectBinary(
  session: DirectFrameSender | null | undefined,
  payload: Uint8Array,
  compress: boolean,
): boolean {
  if (!session) return false;
  try {
    return session.sendFrame(encodeHostP2pBinary(payload, compress));
  } catch {
    // Oversized frame or closed DataChannel falls back to relay.
    return false;
  }
}

export function sendHostDirectJson(
  session: DirectFrameSender | null | undefined,
  payload: unknown,
  compress: boolean,
): boolean {
  if (!session) return false;
  try {
    return session.sendFrame(encodeHostP2pJson(payload, compress));
  } catch {
    // Oversized frame or closed DataChannel falls back to relay.
    return false;
  }
}

export function sendHostDirectBinaryChunk(
  session: DirectFrameSender | null | undefined,
  meta: P2pBinaryChunkMeta,
  data: Uint8Array,
): boolean {
  if (!session) return false;
  try {
    return session.sendFrame(encodeP2pBinaryChunk(meta, data));
  } catch {
    // Oversized chunk or closed DataChannel falls back to relay Base64 JSON.
    return false;
  }
}

export interface HostFrameDispatchCallbacks {
  maxPayloadBytes: number;
  isMatchingCutoverAck(rawText: string): boolean;
  onCutoverAck(): void;
  onBinary(bytes: Buffer): void;
  onBinaryChunk(meta: P2pBinaryChunkMeta, data: Buffer): void;
  onJson(rawText: string): void;
  onDecodeError(error: Error): void;
}

export function dispatchHostP2pFrame(
  frame: DecodedP2pFrame,
  callbacks: HostFrameDispatchCallbacks,
): void {
  let resolved: ResolvedP2pFrame;
  try {
    resolved = decodeHostP2pFrame(frame);
  } catch (error) {
    callbacks.onDecodeError(error as Error);
    return;
  }
  if (resolved.kind === 'binary') {
    if (resolved.data.byteLength <= callbacks.maxPayloadBytes) {
      callbacks.onBinary(Buffer.from(resolved.data));
    }
    return;
  }
  if (resolved.kind === 'binary_chunk') {
    if (resolved.data.byteLength <= callbacks.maxPayloadBytes) {
      callbacks.onBinaryChunk(resolved.meta, Buffer.from(resolved.data));
    }
    return;
  }
  if (callbacks.isMatchingCutoverAck(resolved.text)) {
    callbacks.onCutoverAck();
    return;
  }
  callbacks.onJson(resolved.text);
}
