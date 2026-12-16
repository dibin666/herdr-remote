// Browser-side WebRTC DataChannel deflate-raw compression/decompression via
// Web Streams (CompressionStream / DecompressionStream) paired with strict
// FIFO outbound/inbound serialization queues so async transforms never reorder
// SCTP messages, while keeping a synchronous zero-latency fast path for small
// or uncompressed frames.

import { CAPABILITY, type ServerJsonMessage } from '@protocol/messages';
import {
  type DecodedP2pFrame,
  P2P_COMPRESS_THRESHOLD_BYTES,
  P2P_MAX_MESSAGE_BYTES,
  type P2pBinaryChunkMeta,
  type P2pBootstrapConfig,
  type ResolvedP2pFrame,
  encodeP2pBinary,
  encodeP2pBinaryChunk,
  encodeP2pCompressedBinary,
  encodeP2pCompressedJson,
  encodeP2pJson,
  encodeP2pJsonBytes,
} from '@protocol/p2p';

const MAX_REMOTE_CAPABILITIES = 32;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export interface P2pNegotiatedCapabilities {
  compress: boolean;
  binaryChunks: boolean;
}

export interface P2pFrameCodecCallbacks {
  sendRawFrame(encodedFrame: Uint8Array): boolean;
  onOutboundError(): void;
  onResolvedFrame(frame: ResolvedP2pFrame): void;
  onInboundError(error: Error): void;
}

function toArrayBufferView(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  if (bytes.buffer instanceof ArrayBuffer) {
    return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  return new Uint8Array(bytes);
}

/** Feature-detect browser `CompressionStream` & `DecompressionStream('deflate-raw')`. */
function isDeflateRawSupported(): boolean {
  const cs = (globalThis as { CompressionStream?: unknown }).CompressionStream;
  const ds = (globalThis as { DecompressionStream?: unknown }).DecompressionStream;
  if (typeof cs !== 'function' || typeof ds !== 'function') return false;
  try {
    new (cs as typeof CompressionStream)('deflate-raw');
    new (ds as typeof DecompressionStream)('deflate-raw');
    return true;
  } catch {
    // Older browsers may ship CompressionStream without the 'deflate-raw' algorithm.
    return false;
  }
}

export function localP2pCapabilities(): string[] {
  const caps: string[] = [CAPABILITY.p2pBinaryChunks];
  if (isDeflateRawSupported()) caps.push(CAPABILITY.p2pCompress);
  return caps;
}

export function negotiateP2pCapabilities(
  localCaps: readonly string[],
  remoteCaps: unknown,
): P2pNegotiatedCapabilities {
  const remote = Array.isArray(remoteCaps) ? remoteCaps.slice(0, MAX_REMOTE_CAPABILITIES) : [];
  return {
    compress: localCaps.includes(CAPABILITY.p2pCompress) && remote.includes(CAPABILITY.p2pCompress),
    binaryChunks:
      localCaps.includes(CAPABILITY.p2pBinaryChunks) && remote.includes(CAPABILITY.p2pBinaryChunks),
  };
}

export function encodeP2pHelloFrame(
  bootstrap: Pick<P2pBootstrapConfig, 'sessionId' | 'attemptId' | 'token'>,
  capabilities: readonly string[],
): Uint8Array {
  return encodeP2pJson({
    type: 'p2p_hello',
    sessionId: bootstrap.sessionId,
    attemptId: bootstrap.attemptId,
    token: bootstrap.token,
    capabilities,
  });
}

export function encodeP2pCutoverAckFrame(sessionId: string, attemptId?: string): Uint8Array {
  return encodeP2pJson({
    type: 'p2p_cutover_ack',
    sessionId,
    ...(attemptId ? { attemptId } : {}),
  });
}

export type ParsedDirectJson =
  | { kind: 'ready'; sessionId?: string; attemptId?: string; capabilities?: unknown }
  | { kind: 'server'; message: ServerJsonMessage }
  | null;

export function parseDirectJsonText(rawText: string): ParsedDirectJson {
  let msg: unknown;
  try {
    msg = JSON.parse(rawText);
  } catch {
    // Ignore malformed JSON frames without tearing down the session.
    return null;
  }
  if (!msg || typeof msg !== 'object') return null;
  const record = msg as {
    type?: unknown;
    sessionId?: string;
    attemptId?: string;
    capabilities?: unknown;
  };
  if (record.type === 'p2p_ready') {
    return {
      kind: 'ready',
      sessionId: record.sessionId,
      attemptId: record.attemptId,
      capabilities: record.capabilities,
    };
  }
  return { kind: 'server', message: msg as ServerJsonMessage };
}

async function runTransformStream(
  stream: TransformStream<Uint8Array<ArrayBuffer>, Uint8Array>,
  input: Uint8Array,
  maxOutputBytes?: number,
): Promise<Uint8Array> {
  const writer = stream.writable.getWriter();
  const reader = stream.readable.getReader();
  let writeError: unknown = null;
  // Write concurrently with reads so payloads larger than internal highWaterMark never deadlock.
  const writeDone = writer
    .write(toArrayBufferView(input))
    .then(() => writer.close())
    .catch((err) => {
      writeError = err;
    });

  const parts: Uint8Array[] = [];
  let totalBytes = 0;
  let overflowed = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      totalBytes += value.byteLength;
      if (maxOutputBytes !== undefined && totalBytes > maxOutputBytes) {
        overflowed = true;
        const limitErr = new RangeError('Decompressed P2P message exceeds size limit');
        void writer.abort(limitErr).catch(() => {
          // Ignore secondary abort errors after tripping the decompression bomb cap.
        });
        await reader.cancel(limitErr).catch(() => {
          // Ignore secondary cancel errors after tripping the decompression bomb cap.
        });
        break;
      }
      parts.push(value);
    }
  } finally {
    await writeDone;
    reader.releaseLock();
  }

  if (overflowed) {
    throw new RangeError('Decompressed P2P message exceeds size limit');
  }
  if (writeError !== null) {
    throw writeError;
  }
  if (parts.length === 0) return new Uint8Array(0);
  if (parts.length === 1) {
    return parts[0] instanceof Uint8Array ? parts[0] : new Uint8Array(parts[0]);
  }
  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const part of parts) {
    merged.set(part, offset);
    offset += part.byteLength;
  }
  return merged;
}

export async function deflateRawWeb(input: Uint8Array): Promise<Uint8Array> {
  const Ctor = (globalThis as { CompressionStream?: typeof CompressionStream }).CompressionStream;
  if (typeof Ctor !== 'function') {
    throw new Error('CompressionStream is not supported');
  }
  return runTransformStream(
    new Ctor('deflate-raw') as unknown as TransformStream<Uint8Array<ArrayBuffer>, Uint8Array>,
    input,
  );
}

export async function inflateRawWeb(
  input: Uint8Array,
  maxOutputBytes: number = P2P_MAX_MESSAGE_BYTES,
): Promise<Uint8Array> {
  const Ctor = (globalThis as { DecompressionStream?: typeof DecompressionStream })
    .DecompressionStream;
  if (typeof Ctor !== 'function') {
    throw new Error('DecompressionStream is not supported');
  }
  return runTransformStream(
    new Ctor('deflate-raw') as unknown as TransformStream<Uint8Array<ArrayBuffer>, Uint8Array>,
    input,
    maxOutputBytes,
  );
}

export class P2pFrameCodec {
  private compressEnabled = false;
  private binaryChunksEnabled = false;
  private outboundTail: Promise<void> | null = null;
  private inboundTail: Promise<void> | null = null;
  private generation = 0;
  private pendingOutboundBytes = 0;

  constructor(private readonly callbacks: P2pFrameCodecCallbacks) {}

  public setCapabilities(caps: P2pNegotiatedCapabilities): void {
    this.compressEnabled = caps.compress;
    this.binaryChunksEnabled = caps.binaryChunks;
  }

  public isBinaryChunksEnabled(): boolean {
    return this.binaryChunksEnabled;
  }

  public getPendingOutboundBytes(): number {
    return this.pendingOutboundBytes;
  }

  public reset(): void {
    this.generation += 1;
    this.compressEnabled = false;
    this.binaryChunksEnabled = false;
    this.outboundTail = null;
    this.inboundTail = null;
    this.pendingOutboundBytes = 0;
  }

  public sendBinary(data: Uint8Array): boolean {
    if (data.byteLength > P2P_MAX_MESSAGE_BYTES) {
      throw new RangeError('P2P message exceeds size limit');
    }
    const shouldCompress = this.compressEnabled && data.byteLength >= P2P_COMPRESS_THRESHOLD_BYTES;
    if (!shouldCompress && this.outboundTail === null) {
      return this.callbacks.sendRawFrame(encodeP2pBinary(data));
    }
    if (!shouldCompress) {
      const encoded = encodeP2pBinary(data);
      this.enqueueOutbound(encoded.byteLength, async () => encoded);
      return true;
    }
    const snapshot = data.slice();
    this.enqueueOutbound(snapshot.byteLength, async () => {
      const compressed = await deflateRawWeb(snapshot);
      return compressed.byteLength < snapshot.byteLength
        ? encodeP2pCompressedBinary(compressed)
        : encodeP2pBinary(snapshot);
    });
    return true;
  }

  public sendJson(payload: unknown): boolean {
    const utf8 = textEncoder.encode(JSON.stringify(payload));
    if (utf8.byteLength > P2P_MAX_MESSAGE_BYTES) {
      throw new RangeError('P2P message exceeds size limit');
    }
    const shouldCompress = this.compressEnabled && utf8.byteLength >= P2P_COMPRESS_THRESHOLD_BYTES;
    if (!shouldCompress && this.outboundTail === null) {
      return this.callbacks.sendRawFrame(encodeP2pJsonBytes(utf8));
    }
    if (!shouldCompress) {
      const encoded = encodeP2pJsonBytes(utf8);
      this.enqueueOutbound(encoded.byteLength, async () => encoded);
      return true;
    }
    this.enqueueOutbound(utf8.byteLength, async () => {
      const compressed = await deflateRawWeb(utf8);
      return compressed.byteLength < utf8.byteLength
        ? encodeP2pCompressedJson(compressed)
        : encodeP2pJsonBytes(utf8);
    });
    return true;
  }

  public sendBinaryChunk(meta: P2pBinaryChunkMeta, data: Uint8Array): boolean {
    if (!this.binaryChunksEnabled) return false;
    const encoded = encodeP2pBinaryChunk(meta, data);
    if (this.outboundTail === null) {
      return this.callbacks.sendRawFrame(encoded);
    }
    this.enqueueOutbound(encoded.byteLength, async () => encoded);
    return true;
  }

  public handleInbound(frame: DecodedP2pFrame): void {
    const needsDecompress = frame.kind === 'binary_deflate' || frame.kind === 'json_deflate';
    if (!needsDecompress && this.inboundTail === null) {
      this.callbacks.onResolvedFrame(frame);
      return;
    }
    const gen = this.generation;
    const prev = this.inboundTail ?? Promise.resolve();
    const task: Promise<void> = prev
      .then(async () => {
        if (gen !== this.generation) return;
        let resolved: ResolvedP2pFrame;
        if (frame.kind === 'binary_deflate') {
          const data = await inflateRawWeb(frame.data, P2P_MAX_MESSAGE_BYTES);
          resolved = { kind: 'binary', data };
        } else if (frame.kind === 'json_deflate') {
          const raw = await inflateRawWeb(frame.data, P2P_MAX_MESSAGE_BYTES);
          resolved = { kind: 'json', text: textDecoder.decode(raw) };
        } else {
          resolved = frame;
        }
        if (gen !== this.generation) return;
        this.callbacks.onResolvedFrame(resolved);
      })
      .catch((err) => {
        if (gen !== this.generation) return;
        this.generation += 1;
        this.inboundTail = null;
        this.callbacks.onInboundError(err instanceof Error ? err : new Error(String(err)));
      })
      .finally(() => {
        if (this.inboundTail === task) this.inboundTail = null;
      });
    this.inboundTail = task;
  }

  private enqueueOutbound(bytes: number, buildFrame: () => Promise<Uint8Array>): void {
    const gen = this.generation;
    this.pendingOutboundBytes += bytes;
    const prev = this.outboundTail ?? Promise.resolve();
    const task: Promise<void> = prev
      .then(async () => {
        if (gen !== this.generation) return;
        const encoded = await buildFrame();
        if (gen !== this.generation) return;
        if (!this.callbacks.sendRawFrame(encoded)) {
          this.generation += 1;
          this.outboundTail = null;
          this.pendingOutboundBytes = 0;
          this.callbacks.onOutboundError();
        }
      })
      .catch(() => {
        if (gen !== this.generation) return;
        this.generation += 1;
        this.outboundTail = null;
        this.pendingOutboundBytes = 0;
        this.callbacks.onOutboundError();
      })
      .finally(() => {
        if (gen === this.generation) {
          this.pendingOutboundBytes = Math.max(0, this.pendingOutboundBytes - bytes);
        }
        if (this.outboundTail === task) this.outboundTail = null;
      });
    this.outboundTail = task;
  }
}
