import zlib from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import {
  P2P_COMPRESS_THRESHOLD_BYTES,
  P2pFrameDecoder,
  type ResolvedP2pFrame,
  encodeP2pBinary,
  encodeP2pBinaryChunk,
  encodeP2pCompressedBinary,
  encodeP2pCompressedJson,
  encodeP2pJson,
} from '@protocol/p2p';
import { P2pFrameCodec, deflateRawWeb, inflateRawWeb } from './p2pCodec';

/**
 * Create a controllable TransformStream wrapper around real deflate-raw whose
 * first invocation delays by `firstDelayMs` while later invocations resolve
 * faster — proving FIFO serialization prevents fast frames from overtaking slow ones.
 */
function makeDelayedTransformCtor(
  RealCtor: typeof CompressionStream | typeof DecompressionStream,
  delaysMs: number[],
) {
  let callIndex = 0;
  return class DelayedStream {
    public readonly readable: ReadableStream<Uint8Array>;
    public readonly writable: WritableStream<Uint8Array>;

    constructor(format: CompressionFormat) {
      const delay = delaysMs[callIndex] ?? 0;
      callIndex += 1;
      const inner = new RealCtor(format);
      const innerWriter = inner.writable.getWriter();
      const innerReader = inner.readable.getReader();

      this.writable = new WritableStream<Uint8Array>({
        write: async (chunk) => {
          if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
          await innerWriter.write(chunk as Uint8Array<ArrayBuffer>);
        },
        close: () => innerWriter.close(),
        abort: (reason) => innerWriter.abort(reason),
      });
      this.readable = new ReadableStream<Uint8Array>({
        pull: async (controller) => {
          const { done, value } = await innerReader.read();
          if (done) controller.close();
          else controller.enqueue(value);
        },
        cancel: (reason) => innerReader.cancel(reason),
      });
    }
  };
}

describe('P2pFrameCodec FIFO ordering, decompression limits, and cancellation', () => {
  const origCs = globalThis.CompressionStream;
  const origDs = globalThis.DecompressionStream;

  afterEach(() => {
    globalThis.CompressionStream = origCs;
    globalThis.DecompressionStream = origDs;
  });

  it('preserves strict outbound FIFO order across slow compressed, raw small, JSON, and 0x04 frames', async () => {
    globalThis.CompressionStream = makeDelayedTransformCtor(
      origCs,
      [35, 1],
    ) as unknown as typeof CompressionStream;

    const decoder = new P2pFrameDecoder();
    const sentFrames: ReturnType<P2pFrameDecoder['push']> = [];
    const codec = new P2pFrameCodec({
      sendRawFrame: (encoded) => {
        sentFrames.push(...decoder.push(encoded));
        return true;
      },
      onOutboundError: () => {
        throw new Error('unexpected outbound error');
      },
      onResolvedFrame: () => {},
      onInboundError: () => {},
    });
    codec.setCapabilities({ compress: true, binaryChunks: true });

    const f1 = new Uint8Array(new TextEncoder().encode('FRAME-1-SLOW-'.repeat(200)));
    const f2 = new Uint8Array(new TextEncoder().encode('FRAME-2-TINY'));
    const f3 = { type: 'ping', seq: 3 };
    const f4 = new Uint8Array([4, 4, 4, 4]);
    const f5 = new Uint8Array(new TextEncoder().encode('FRAME-5-FAST-'.repeat(200)));

    expect(codec.sendBinary(f1)).toBe(true);
    expect(codec.getPendingOutboundBytes()).toBeGreaterThan(0);
    expect(codec.sendBinary(f2)).toBe(true);
    expect(codec.sendJson(f3)).toBe(true);
    expect(codec.sendBinaryChunk({ type: 'paste_file_chunk', requestId: 'r1', index: 0 }, f4)).toBe(
      true,
    );
    expect(codec.sendBinary(f5)).toBe(true);

    // Nothing after f1 may jump ahead while f1 is still compressing.
    expect(sentFrames).toHaveLength(0);

    await new Promise((resolve) => setTimeout(resolve, 90));
    expect(sentFrames).toHaveLength(5);
    expect(codec.getPendingOutboundBytes()).toBe(0);

    expect(sentFrames[0].kind).toBe('binary_deflate');
    if (sentFrames[0].kind === 'binary_deflate') {
      expect(new Uint8Array(zlib.inflateRawSync(sentFrames[0].data))).toEqual(f1);
    }
    expect(sentFrames[1]).toEqual({ kind: 'binary', data: f2 });
    expect(sentFrames[2]).toEqual({ kind: 'json', text: JSON.stringify(f3) });
    expect(sentFrames[3]).toEqual({
      kind: 'binary_chunk',
      meta: { type: 'paste_file_chunk', requestId: 'r1', index: 0 },
      data: f4,
    });
    expect(sentFrames[4].kind).toBe('binary_deflate');
    if (sentFrames[4].kind === 'binary_deflate') {
      expect(new Uint8Array(zlib.inflateRawSync(sentFrames[4].data))).toEqual(f5);
    }

    // Once the queue drains, small frames take the synchronous zero-latency fast path again.
    const f6 = new Uint8Array(new TextEncoder().encode('SYNC-FAST'));
    codec.sendBinary(f6);
    expect(sentFrames).toHaveLength(6);
    expect(sentFrames[5]).toEqual({ kind: 'binary', data: f6 });
  });

  it('preserves strict inbound FIFO order across slow compressed, raw, 0x04, and fast compressed frames', async () => {
    globalThis.DecompressionStream = makeDelayedTransformCtor(
      origDs,
      [35, 1],
    ) as unknown as typeof DecompressionStream;

    const decoder = new P2pFrameDecoder();
    const delivered: ResolvedP2pFrame[] = [];
    const codec = new P2pFrameCodec({
      sendRawFrame: () => true,
      onOutboundError: () => {},
      onResolvedFrame: (frame) => delivered.push(frame),
      onInboundError: (err) => {
        throw err;
      },
    });

    const p1 = new Uint8Array(new TextEncoder().encode('IN-1-SLOW-'.repeat(200)));
    const p2 = new Uint8Array(new TextEncoder().encode('IN-2-RAW'));
    const p3 = new Uint8Array([9, 8, 7, 6]);
    const p4 = { type: 'fs_list_response', seq: 4, filler: 'x'.repeat(2_000) };
    const p5 = { type: 'pong', seq: 5 };

    const rawFrames = [
      ...decoder.push(encodeP2pCompressedBinary(zlib.deflateRawSync(p1, { level: 3 }))),
      ...decoder.push(encodeP2pBinary(p2)),
      ...decoder.push(
        encodeP2pBinaryChunk({ type: 'fs_download_chunk', requestId: 'd1', index: 0 }, p3),
      ),
      ...decoder.push(
        encodeP2pCompressedJson(
          zlib.deflateRawSync(Buffer.from(JSON.stringify(p4), 'utf8'), { level: 3 }),
        ),
      ),
      ...decoder.push(encodeP2pJson(p5)),
    ];

    for (const frame of rawFrames) codec.handleInbound(frame);
    // Frame 2 (raw) must wait behind Frame 1 (async decompress).
    expect(delivered).toHaveLength(0);

    await new Promise((resolve) => setTimeout(resolve, 90));
    expect(delivered).toHaveLength(5);
    expect(delivered[0]).toEqual({ kind: 'binary', data: p1 });
    expect(delivered[1]).toEqual({ kind: 'binary', data: p2 });
    expect(delivered[2]).toEqual({
      kind: 'binary_chunk',
      meta: { type: 'fs_download_chunk', requestId: 'd1', index: 0 },
      data: p3,
    });
    expect(delivered[3]).toEqual({ kind: 'json', text: JSON.stringify(p4) });
    expect(delivered[4]).toEqual({ kind: 'json', text: JSON.stringify(p5) });

    // Once drained, uncompressed frames deliver synchronously again.
    const [rawSync] = decoder.push(encodeP2pBinary(new Uint8Array([42])));
    codec.handleInbound(rawSync);
    expect(delivered).toHaveLength(6);
    expect(delivered[5]).toEqual({ kind: 'binary', data: new Uint8Array([42]) });
  });

  it('cancels in-flight async work on reset() and aborts decompression bombs at maxOutputBytes', async () => {
    globalThis.DecompressionStream = makeDelayedTransformCtor(
      origDs,
      [30],
    ) as unknown as typeof DecompressionStream;

    const decoder = new P2pFrameDecoder();
    const delivered: ResolvedP2pFrame[] = [];
    const codec = new P2pFrameCodec({
      sendRawFrame: () => true,
      onOutboundError: () => {},
      onResolvedFrame: (frame) => delivered.push(frame),
      onInboundError: () => {},
    });

    const payload = new Uint8Array(P2P_COMPRESS_THRESHOLD_BYTES * 2).fill(0x55);
    const [compFrame] = decoder.push(
      encodeP2pCompressedBinary(zlib.deflateRawSync(payload, { level: 3 })),
    );
    codec.handleInbound(compFrame);
    codec.reset();
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(delivered).toHaveLength(0);

    // Restore native DecompressionStream and test exact decompression bomb cap.
    globalThis.DecompressionStream = origDs;
    const raw = new Uint8Array(256 * 1024).fill(0x41);
    const compressed = await deflateRawWeb(raw);
    expect(compressed.byteLength).toBeLessThan(2_048);

    const ok = await inflateRawWeb(compressed, 256 * 1024);
    expect(ok.byteLength).toBe(256 * 1024);

    await expect(inflateRawWeb(compressed, 64 * 1024)).rejects.toThrow(RangeError);
  });
});
