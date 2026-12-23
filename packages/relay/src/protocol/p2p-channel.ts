// Shared ordered reliable WebRTC DataChannel framing and backpressure bridge.
// Browser-safe (zero Node APIs) so both the host connector (`werift`) and the
// browser (`RTCPeerConnection`) share one chunking/queueing/reassembly path.

import { type DecodedP2pFrame, P2pFrameDecoder, chunkP2pFrame } from './p2p-framing.js';
import {
  P2P_DC_BUFFERED_HIGH_BYTES,
  P2P_DC_BUFFERED_LOW_BYTES,
  P2P_DC_CHUNK_BYTES,
} from './p2p-types.js';

const MAX_OUTGOING_QUEUE_BYTES = 32 * 1024 * 1024;
/** Pause upstream PTY reads once queued DataChannel output grows past this mark. */
const BACKPRESSURE_HIGH_BYTES = 1 * 1024 * 1024;
/** Resume upstream PTY reads once queued DataChannel output drains below this mark. */
const BACKPRESSURE_LOW_BYTES = 256 * 1024;
const textEncoder = new TextEncoder();

export interface P2pDataChannelLike<TSend = Uint8Array<ArrayBuffer>> {
  readyState: string;
  bufferedAmount?: number;
  bufferedAmountLowThreshold?: number;
  binaryType?: string;
  send(data: TSend): void;
  close(): void;
}

interface MutableDataChannelHooks<TSend> extends P2pDataChannelLike<TSend> {
  onopen?: (() => void) | null;
  onmessage?: ((event: { data: unknown }) => void) | null;
  onbufferedamountlow?: (() => void) | null;
  onclose?: (() => void) | null;
  onerror?: (() => void) | null;
}

export interface P2pDataChannelCallbacks {
  onOpen(): void;
  onFrame(frame: DecodedP2pFrame): void;
  onClose(wasOpen: boolean): void;
}

export interface P2pDataChannelOptions<TSend> {
  /** Convert each <= 16 KiB chunk into the payload type accepted by `channel.send`. */
  toSendPayload?: (chunk: Uint8Array) => TSend;
  /** Set `channel.binaryType = 'arraybuffer'` on attach (needed in browsers). */
  setArrayBufferBinaryType?: boolean;
  /** Called on transitions across the outgoing queue backpressure watermarks. */
  onBackpressureChange?: (paused: boolean) => void;
}

function isBlobLike(raw: unknown): raw is { arrayBuffer(): Promise<ArrayBuffer> } {
  return (
    Boolean(raw) &&
    typeof raw === 'object' &&
    typeof (raw as { arrayBuffer?: unknown }).arrayBuffer === 'function'
  );
}

function toUint8ArraySync(raw: unknown): Uint8Array | null {
  if (raw instanceof Uint8Array) return raw;
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
  if (ArrayBuffer.isView(raw)) {
    return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  }
  if (typeof raw === 'string') return textEncoder.encode(raw);
  return null;
}

export class P2pDataChannelBridge<TSend = Uint8Array<ArrayBuffer>> {
  private readonly decoder = new P2pFrameDecoder();
  private dc: MutableDataChannelHooks<TSend> | null = null;
  private queuedChunks: Uint8Array[] = [];
  private queueHead = 0;
  private queuedBytes = 0;
  private backpressured = false;
  private wasOpen = false;
  private closed = false;
  private inboundBlobChain = Promise.resolve();

  constructor(
    private readonly callbacks: P2pDataChannelCallbacks,
    private readonly options: P2pDataChannelOptions<TSend> = {},
  ) {}

  public attach(channel: P2pDataChannelLike<TSend>): void {
    const dc = channel as MutableDataChannelHooks<TSend>;
    if (this.closed) {
      this.closeChannelQuietly(dc);
      return;
    }
    this.dc = dc;
    if (this.options.setArrayBufferBinaryType) {
      try {
        dc.binaryType = 'arraybuffer';
      } catch {
        // Ignore read-only binaryType on test doubles or restricted channels.
      }
    }
    try {
      dc.bufferedAmountLowThreshold = P2P_DC_BUFFERED_LOW_BYTES;
    } catch {
      // Threshold setter may not exist on minimal test doubles.
    }

    const handleOpen = () => {
      if (this.closed || this.dc !== dc || this.wasOpen) return;
      this.wasOpen = true;
      this.callbacks.onOpen();
    };

    dc.onopen = handleOpen;
    dc.onmessage = (event) => {
      if (!this.closed && this.dc === dc) this.handleInbound(dc, event.data);
    };
    dc.onbufferedamountlow = () => {
      if (!this.closed && this.dc === dc) this.drainQueue();
    };
    const handleDown = () => {
      if (!this.closed && this.dc === dc) this.triggerClose();
    };
    dc.onclose = handleDown;
    dc.onerror = handleDown;

    if (dc.readyState === 'open') handleOpen();
  }

  public isOpen(): boolean {
    return !this.closed && this.dc !== null && this.dc.readyState === 'open';
  }

  public hasOpened(): boolean {
    return this.wasOpen;
  }

  public getBufferedAmount(): number {
    return (this.dc?.bufferedAmount ?? 0) + this.queuedBytes;
  }

  public sendFrame(encodedFrame: Uint8Array): boolean {
    const dc = this.dc;
    if (this.closed || !dc || dc.readyState !== 'open') return false;
    if (this.queuedBytes + encodedFrame.byteLength > MAX_OUTGOING_QUEUE_BYTES) return false;

    const chunks = chunkP2pFrame(encodedFrame, P2P_DC_CHUNK_BYTES);
    if (this.queueHead < this.queuedChunks.length) {
      this.enqueueChunks(chunks, 0);
      this.drainQueue();
      return !this.closed;
    }

    for (let i = 0; i < chunks.length; i += 1) {
      if ((dc.bufferedAmount ?? 0) >= P2P_DC_BUFFERED_HIGH_BYTES) {
        this.enqueueChunks(chunks, i);
        return true;
      }
      if (!this.sendRawChunk(dc, chunks[i])) return false;
    }
    return true;
  }

  public close(): void {
    if (this.closed) return;
    this.closed = true;
    const dc = this.dc;
    this.dc = null;
    this.queuedChunks = [];
    this.queueHead = 0;
    this.queuedBytes = 0;
    if (this.backpressured) {
      this.backpressured = false;
      this.options.onBackpressureChange?.(false);
    }
    this.decoder.reset();
    if (dc) {
      dc.onopen = null;
      dc.onmessage = null;
      dc.onbufferedamountlow = null;
      dc.onclose = null;
      dc.onerror = null;
      this.closeChannelQuietly(dc);
    }
  }

  private handleInbound(dc: MutableDataChannelHooks<TSend>, raw: unknown): void {
    const syncBytes = toUint8ArraySync(raw);
    if (syncBytes) {
      this.pushBytes(dc, syncBytes);
      return;
    }
    if (isBlobLike(raw)) {
      this.inboundBlobChain = this.inboundBlobChain
        .then(() => raw.arrayBuffer())
        .then((buf) => {
          if (!this.closed && this.dc === dc) this.pushBytes(dc, new Uint8Array(buf));
        })
        .catch(() => {
          if (!this.closed && this.dc === dc) this.triggerClose();
        });
    }
  }

  private pushBytes(dc: MutableDataChannelHooks<TSend>, bytes: Uint8Array): void {
    if (bytes.byteLength === 0) return;
    let frames: DecodedP2pFrame[];
    try {
      frames = this.decoder.push(bytes);
    } catch {
      if (!this.closed && this.dc === dc) this.triggerClose();
      return;
    }
    for (const frame of frames) {
      if (this.closed || this.dc !== dc) return;
      this.callbacks.onFrame(frame);
    }
  }

  private enqueueChunks(chunks: readonly Uint8Array[], startIndex: number): void {
    for (let i = startIndex; i < chunks.length; i += 1) {
      this.queuedChunks.push(chunks[i]);
      this.queuedBytes += chunks[i].byteLength;
    }
    if (!this.backpressured && this.queuedBytes >= BACKPRESSURE_HIGH_BYTES) {
      this.backpressured = true;
      this.options.onBackpressureChange?.(true);
    }
  }

  private drainQueue(): void {
    const dc = this.dc;
    if (this.closed || !dc || dc.readyState !== 'open') return;
    while (this.queueHead < this.queuedChunks.length) {
      if ((dc.bufferedAmount ?? 0) >= P2P_DC_BUFFERED_HIGH_BYTES) break;
      const chunk = this.queuedChunks[this.queueHead];
      this.queueHead += 1;
      this.queuedBytes = Math.max(0, this.queuedBytes - chunk.byteLength);
      if (!this.sendRawChunk(dc, chunk)) {
        this.triggerClose();
        return;
      }
    }
    if (this.queueHead >= this.queuedChunks.length) {
      this.queuedChunks = [];
      this.queueHead = 0;
    } else if (this.queueHead >= 64 && this.queueHead * 2 >= this.queuedChunks.length) {
      this.queuedChunks = this.queuedChunks.slice(this.queueHead);
      this.queueHead = 0;
    }
    if (this.backpressured && this.queuedBytes <= BACKPRESSURE_LOW_BYTES) {
      this.backpressured = false;
      this.options.onBackpressureChange?.(false);
    }
  }

  private sendRawChunk(dc: MutableDataChannelHooks<TSend>, chunk: Uint8Array): boolean {
    try {
      const payload = this.options.toSendPayload
        ? this.options.toSendPayload(chunk)
        : (chunk as unknown as TSend);
      dc.send(payload);
      return true;
    } catch {
      return false;
    }
  }

  private closeChannelQuietly(channel: P2pDataChannelLike<TSend>): void {
    try {
      channel.close();
    } catch {
      // DataChannel already closed.
    }
  }

  private triggerClose(): void {
    const opened = this.wasOpen;
    this.close();
    this.callbacks.onClose(opened);
  }
}
