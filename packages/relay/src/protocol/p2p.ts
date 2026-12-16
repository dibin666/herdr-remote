// WebRTC P2P protocol facade and 5-byte length-prefixed DataChannel framing.
// Browser-safe (Uint8Array / DataView / TextEncoder / TextDecoder only, no Node
// Buffer) so both the host connector and the web app share one implementation.

import { P2P_DC_CHUNK_BYTES, P2P_FRAME_HEADER_BYTES, P2P_MAX_MESSAGE_BYTES } from './p2p-types.js';

export * from './p2p-birthday.js';
export * from './p2p-ip.js';
export * from './p2p-signal.js';
export * from './p2p-types.js';

// ---------------------------------------------------------------------------
// Length-prefixed framing on an ordered reliable WebRTC DataChannel
//
// Byte 0:     0x00 = raw binary terminal payload, 0x01 = UTF-8 JSON message.
// Bytes 1..4: uint32 big-endian payload byte length (<= P2P_MAX_MESSAGE_BYTES).
// Bytes 5..:  payload bytes.
//
// Large frames are sliced into <= P2P_DC_CHUNK_BYTES (16 KiB) SCTP messages
// via `chunkP2pFrame` and reassembled on the receiving side by `P2pFrameDecoder`.
// ---------------------------------------------------------------------------

const FRAME_KIND_BINARY = 0x00;
const FRAME_KIND_JSON = 0x01;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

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
    if (!(payload instanceof Uint8Array)) {
      throw new TypeError('Binary P2P frame payload must be a Uint8Array');
    }
    return packFrame(FRAME_KIND_BINARY, payload);
  }
  return packFrame(FRAME_KIND_JSON, textEncoder.encode(JSON.stringify(payload)));
}

export function encodeP2pBinary(data: Uint8Array): Uint8Array {
  return encodeP2pFrame('binary', data);
}

export function encodeP2pJson(payload: unknown): Uint8Array {
  return encodeP2pFrame('json', payload);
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

export type DecodedP2pFrame = { kind: 'binary'; data: Uint8Array } | { kind: 'json'; text: string };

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
    if (kindByte !== FRAME_KIND_BINARY && kindByte !== FRAME_KIND_JSON) {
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
      if (kindByte === FRAME_KIND_JSON) {
        frames.push({ kind: 'json', text: textDecoder.decode(body) });
      } else {
        frames.push({ kind: 'binary', data: body.slice() });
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
