// 5-byte length-prefixed DataChannel framing codec and stateful decoder.
// Browser-safe (Uint8Array / DataView / TextEncoder / TextDecoder only, no Node
// Buffer) so both the host connector and the web app share one implementation.

import {
  P2P_BINARY_CHUNK_MAX_META_BYTES,
  P2P_COMPRESS_THRESHOLD_BYTES,
  P2P_DC_CHUNK_BYTES,
  P2P_FRAME_HEADER_BYTES,
  P2P_FRAME_KIND_BINARY,
  P2P_FRAME_KIND_BINARY_CHUNK,
  P2P_FRAME_KIND_BINARY_DEFLATE,
  P2P_FRAME_KIND_JSON,
  P2P_FRAME_KIND_JSON_DEFLATE,
  P2P_MAX_MESSAGE_BYTES,
  type P2pBinaryChunkMeta,
} from './p2p-types.js';

// ---------------------------------------------------------------------------
// Length-prefixed framing on an ordered reliable WebRTC DataChannel
//
// Byte 0:     0x00 = raw binary PTY payload
//             0x01 = raw UTF-8 JSON message
//             0x02 = deflate-raw compressed binary PTY payload
//             0x03 = deflate-raw compressed UTF-8 JSON message
//             0x04 = binary file/paste chunk envelope:
//                    2-byte uint16BE metaLen + UTF-8 JSON meta + raw payload
// Bytes 1..4: uint32 big-endian payload byte length (<= P2P_MAX_MESSAGE_BYTES).
// Bytes 5..:  payload bytes.
//
// Large frames are sliced into <= P2P_DC_CHUNK_BYTES (16 KiB) SCTP messages
// via `chunkP2pFrame` and reassembled on the receiving side by `P2pFrameDecoder`.
// ---------------------------------------------------------------------------

const BINARY_CHUNK_META_LEN_BYTES = 2;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function isUint8Array(value: unknown): value is Uint8Array {
  return (
    value instanceof Uint8Array || Object.prototype.toString.call(value) === '[object Uint8Array]'
  );
}

function isValidBinaryChunkMeta(value: unknown): value is P2pBinaryChunkMeta {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.type === 'string' &&
    record.type.length > 0 &&
    typeof record.requestId === 'string' &&
    typeof record.index === 'number' &&
    Number.isInteger(record.index) &&
    record.index >= 0
  );
}

function packFrame(kind: number, body: Uint8Array): Uint8Array {
  if (body.byteLength > P2P_MAX_MESSAGE_BYTES) {
    throw new RangeError('P2P message exceeds size limit');
  }
  const packet = new Uint8Array(P2P_FRAME_HEADER_BYTES + body.byteLength);
  packet[0] = kind;
  new DataView(packet.buffer, packet.byteOffset, P2P_FRAME_HEADER_BYTES).setUint32(
    1,
    body.byteLength,
    false,
  );
  packet.set(body, P2P_FRAME_HEADER_BYTES);
  return packet;
}

export function encodeP2pFrame(kind: 'binary', payload: Uint8Array): Uint8Array;
export function encodeP2pFrame(kind: 'json', payload: unknown): Uint8Array;
export function encodeP2pFrame(kind: 'binary' | 'json', payload: unknown): Uint8Array {
  if (kind === 'binary') {
    if (!isUint8Array(payload)) {
      throw new TypeError('Binary P2P frame payload must be a Uint8Array');
    }
    return packFrame(P2P_FRAME_KIND_BINARY, payload);
  }
  return packFrame(P2P_FRAME_KIND_JSON, textEncoder.encode(JSON.stringify(payload)));
}

export function encodeP2pBinary(data: Uint8Array): Uint8Array {
  return encodeP2pFrame('binary', data);
}

export function encodeP2pJson(payload: unknown): Uint8Array {
  return encodeP2pFrame('json', payload);
}

export function encodeP2pJsonBytes(utf8: Uint8Array): Uint8Array {
  return packFrame(P2P_FRAME_KIND_JSON, utf8);
}

export function encodeP2pCompressedBinary(compressedData: Uint8Array): Uint8Array {
  return packFrame(P2P_FRAME_KIND_BINARY_DEFLATE, compressedData);
}

export function encodeP2pCompressedJson(compressedUtf8: Uint8Array): Uint8Array {
  return packFrame(P2P_FRAME_KIND_JSON_DEFLATE, compressedUtf8);
}

/**
 * Encode a 0x04 binary file/paste chunk transfer frame in a single allocation:
 * `[0x04][uint32BE bodyLen][uint16BE metaLen][UTF-8 JSON meta][raw payload]`.
 */
export function encodeP2pBinaryChunk(meta: P2pBinaryChunkMeta, data: Uint8Array): Uint8Array {
  if (!isValidBinaryChunkMeta(meta)) {
    throw new TypeError('Invalid P2P binary chunk metadata');
  }
  if (!isUint8Array(data)) {
    throw new TypeError('Binary P2P chunk payload must be a Uint8Array');
  }
  const metaBytes = textEncoder.encode(JSON.stringify(meta));
  if (metaBytes.byteLength === 0 || metaBytes.byteLength > P2P_BINARY_CHUNK_MAX_META_BYTES) {
    throw new RangeError('P2P binary chunk metadata exceeds size limit');
  }
  const bodyLength = BINARY_CHUNK_META_LEN_BYTES + metaBytes.byteLength + data.byteLength;
  if (bodyLength > P2P_MAX_MESSAGE_BYTES) {
    throw new RangeError('P2P message exceeds size limit');
  }
  const packet = new Uint8Array(P2P_FRAME_HEADER_BYTES + bodyLength);
  packet[0] = P2P_FRAME_KIND_BINARY_CHUNK;
  const view = new DataView(
    packet.buffer,
    packet.byteOffset,
    P2P_FRAME_HEADER_BYTES + BINARY_CHUNK_META_LEN_BYTES,
  );
  view.setUint32(1, bodyLength, false);
  view.setUint16(P2P_FRAME_HEADER_BYTES, metaBytes.byteLength, false);
  const metaOffset = P2P_FRAME_HEADER_BYTES + BINARY_CHUNK_META_LEN_BYTES;
  packet.set(metaBytes, metaOffset);
  packet.set(data, metaOffset + metaBytes.byteLength);
  return packet;
}

/**
 * Encode a binary PTY payload, using deflate-raw (0x02) only when `compress` is
 * provided, payload >= P2P_COMPRESS_THRESHOLD_BYTES, and compression shrinks it.
 */
export function encodeP2pBinaryMaybeCompressed(
  data: Uint8Array,
  compress?: (raw: Uint8Array) => Uint8Array,
): Uint8Array {
  if (data.byteLength > P2P_MAX_MESSAGE_BYTES) {
    throw new RangeError('P2P message exceeds size limit');
  }
  if (compress && data.byteLength >= P2P_COMPRESS_THRESHOLD_BYTES) {
    const compressed = compress(data);
    if (compressed.byteLength < data.byteLength) {
      return encodeP2pCompressedBinary(compressed);
    }
  }
  return encodeP2pBinary(data);
}

/**
 * Encode a JSON message, using deflate-raw (0x03) only when `compress` is
 * provided, UTF-8 byte length >= P2P_COMPRESS_THRESHOLD_BYTES, and compression shrinks it.
 */
export function encodeP2pJsonMaybeCompressed(
  payload: unknown,
  compress?: (raw: Uint8Array) => Uint8Array,
): Uint8Array {
  const utf8 = textEncoder.encode(JSON.stringify(payload));
  if (utf8.byteLength > P2P_MAX_MESSAGE_BYTES) {
    throw new RangeError('P2P message exceeds size limit');
  }
  if (compress && utf8.byteLength >= P2P_COMPRESS_THRESHOLD_BYTES) {
    const compressed = compress(utf8);
    if (compressed.byteLength < utf8.byteLength) {
      return encodeP2pCompressedJson(compressed);
    }
  }
  return encodeP2pJsonBytes(utf8);
}

/**
 * Split an encoded frame into DataChannel-safe chunks (`<= P2P_DC_CHUNK_BYTES`).
 * Returns a single-element array without copying when the frame already fits.
 */
export function chunkP2pFrame(
  frame: Uint8Array,
  chunkBytes: number = P2P_DC_CHUNK_BYTES,
): Uint8Array[] {
  if (!Number.isInteger(chunkBytes) || chunkBytes < 1) {
    throw new RangeError('P2P chunk size must be a positive integer');
  }
  if (frame.byteLength <= chunkBytes) return [frame];
  const chunks: Uint8Array[] = [];
  for (let offset = 0; offset < frame.byteLength; offset += chunkBytes) {
    chunks.push(frame.subarray(offset, Math.min(frame.byteLength, offset + chunkBytes)));
  }
  return chunks;
}

export type DecodedP2pFrame =
  | { kind: 'binary'; data: Uint8Array }
  | { kind: 'json'; text: string }
  | { kind: 'binary_deflate'; data: Uint8Array }
  | { kind: 'json_deflate'; data: Uint8Array }
  | { kind: 'binary_chunk'; meta: P2pBinaryChunkMeta; data: Uint8Array };

export type ResolvedP2pFrame =
  | { kind: 'binary'; data: Uint8Array }
  | { kind: 'json'; text: string }
  | { kind: 'binary_chunk'; meta: P2pBinaryChunkMeta; data: Uint8Array };

/**
 * Resolve any compressed frame (`binary_deflate` / `json_deflate`) synchronously
 * while strictly capping decompressed output at `P2P_MAX_MESSAGE_BYTES`.
 */
export function resolveP2pFrameSync(
  frame: DecodedP2pFrame,
  decompress: (compressed: Uint8Array, maxBytes: number) => Uint8Array,
): ResolvedP2pFrame {
  if (frame.kind === 'binary' || frame.kind === 'json' || frame.kind === 'binary_chunk') {
    return frame;
  }
  const raw = decompress(frame.data, P2P_MAX_MESSAGE_BYTES);
  if (raw.byteLength > P2P_MAX_MESSAGE_BYTES) {
    throw new RangeError('Decompressed P2P message exceeds size limit');
  }
  if (frame.kind === 'binary_deflate') {
    return { kind: 'binary', data: raw };
  }
  return { kind: 'json', text: textDecoder.decode(raw) };
}

function decodeBinaryChunkBody(
  body: Uint8Array,
): Extract<DecodedP2pFrame, { kind: 'binary_chunk' }> {
  if (body.byteLength < BINARY_CHUNK_META_LEN_BYTES) {
    throw new Error('Truncated P2P binary chunk header');
  }
  const metaLen = new DataView(body.buffer, body.byteOffset, BINARY_CHUNK_META_LEN_BYTES).getUint16(
    0,
    false,
  );
  if (
    metaLen === 0 ||
    metaLen > P2P_BINARY_CHUNK_MAX_META_BYTES ||
    BINARY_CHUNK_META_LEN_BYTES + metaLen > body.byteLength
  ) {
    throw new RangeError(`Invalid P2P binary chunk metadata length: ${metaLen}`);
  }
  const metaBytes = body.subarray(
    BINARY_CHUNK_META_LEN_BYTES,
    BINARY_CHUNK_META_LEN_BYTES + metaLen,
  );
  let parsed: unknown;
  try {
    parsed = JSON.parse(textDecoder.decode(metaBytes));
  } catch {
    throw new Error('Malformed P2P binary chunk metadata JSON');
  }
  if (!isValidBinaryChunkMeta(parsed)) {
    throw new Error('Invalid P2P binary chunk metadata fields');
  }
  return {
    kind: 'binary_chunk',
    meta: parsed,
    data: body.subarray(BINARY_CHUNK_META_LEN_BYTES + metaLen).slice(),
  };
}

function isValidFrameKind(kindByte: number): boolean {
  return (
    kindByte === P2P_FRAME_KIND_BINARY ||
    kindByte === P2P_FRAME_KIND_JSON ||
    kindByte === P2P_FRAME_KIND_BINARY_DEFLATE ||
    kindByte === P2P_FRAME_KIND_JSON_DEFLATE ||
    kindByte === P2P_FRAME_KIND_BINARY_CHUNK
  );
}

/**
 * Stateful decoder for 5-byte length-prefixed P2P frames arriving over chunked
 * SCTP DataChannel messages. Queues partial chunks in O(N) total copies rather
 * than reallocating on every 16 KiB slice.
 */
export class P2pFrameDecoder {
  private chunks: Uint8Array[] = [];
  private bufferedBytes = 0;
  private pendingHeader: { kindByte: number; payloadLength: number } | null = null;

  push(chunk: Uint8Array): DecodedP2pFrame[] {
    if (chunk.byteLength === 0) return [];

    // Fast path: no prior partial frame buffered; decode directly from `chunk`.
    if (this.chunks.length === 0) {
      return this.decodeContiguous(chunk, false);
    }

    this.chunks.push(chunk.slice());
    this.bufferedBytes += chunk.byteLength;

    if (!this.pendingHeader && this.bufferedBytes >= P2P_FRAME_HEADER_BYTES) {
      this.pendingHeader = this.parseQueuedHeader();
    }

    if (!this.pendingHeader) return [];
    const needed = P2P_FRAME_HEADER_BYTES + this.pendingHeader.payloadLength;
    if (this.bufferedBytes < needed) return [];

    const merged = this.drainMerged();
    return this.decodeContiguous(merged, true);
  }

  reset(): void {
    this.chunks = [];
    this.bufferedBytes = 0;
    this.pendingHeader = null;
  }

  private parseQueuedHeader(): { kindByte: number; payloadLength: number } {
    const header = new Uint8Array(P2P_FRAME_HEADER_BYTES);
    let copied = 0;
    for (const part of this.chunks) {
      const take = Math.min(P2P_FRAME_HEADER_BYTES - copied, part.byteLength);
      header.set(part.subarray(0, take), copied);
      copied += take;
      if (copied === P2P_FRAME_HEADER_BYTES) break;
    }
    return this.validateHeader(header, 0);
  }

  private validateHeader(
    data: Uint8Array,
    offset: number,
  ): { kindByte: number; payloadLength: number } {
    const kindByte = data[offset];
    if (!isValidFrameKind(kindByte)) {
      this.reset();
      throw new Error(`Invalid P2P frame kind: ${kindByte}`);
    }
    const payloadLength = new DataView(data.buffer, data.byteOffset + offset + 1, 4).getUint32(
      0,
      false,
    );
    if (payloadLength > P2P_MAX_MESSAGE_BYTES) {
      this.reset();
      throw new RangeError('P2P message exceeds size limit');
    }
    return { kindByte, payloadLength };
  }

  private drainMerged(): Uint8Array {
    const merged = new Uint8Array(this.bufferedBytes);
    let offset = 0;
    for (const part of this.chunks) {
      merged.set(part, offset);
      offset += part.byteLength;
    }
    this.chunks = [];
    this.bufferedBytes = 0;
    this.pendingHeader = null;
    return merged;
  }

  private decodeContiguous(data: Uint8Array, owned: boolean): DecodedP2pFrame[] {
    const frames: DecodedP2pFrame[] = [];
    let offset = 0;

    while (offset + P2P_FRAME_HEADER_BYTES <= data.byteLength) {
      const { kindByte, payloadLength } = this.validateHeader(data, offset);
      const frameEnd = offset + P2P_FRAME_HEADER_BYTES + payloadLength;
      if (frameEnd > data.byteLength) {
        this.pendingHeader = { kindByte, payloadLength };
        break;
      }
      const body = data.subarray(offset + P2P_FRAME_HEADER_BYTES, frameEnd);
      if (kindByte === P2P_FRAME_KIND_JSON) {
        frames.push({ kind: 'json', text: textDecoder.decode(body) });
      } else if (kindByte === P2P_FRAME_KIND_BINARY) {
        frames.push({ kind: 'binary', data: body.slice() });
      } else if (kindByte === P2P_FRAME_KIND_BINARY_DEFLATE) {
        frames.push({ kind: 'binary_deflate', data: body.slice() });
      } else if (kindByte === P2P_FRAME_KIND_JSON_DEFLATE) {
        frames.push({ kind: 'json_deflate', data: body.slice() });
      } else {
        try {
          frames.push(decodeBinaryChunkBody(body));
        } catch (err) {
          this.reset();
          throw err;
        }
      }
      offset = frameEnd;
    }

    if (offset < data.byteLength) {
      const tail = owned && offset === 0 ? data : data.slice(offset);
      this.chunks.push(tail);
      this.bufferedBytes = tail.byteLength;
    }
    return frames;
  }
}
