// Ordered reliable DataChannel framing and backpressure wrapper for `werift`.
// Slices outbound frames into <= 16 KiB SCTP messages, pauses when
// `bufferedAmount >= P2P_DC_BUFFERED_HIGH_BYTES`, drains on `bufferedAmountLow`,
// and reassembles inbound chunks via `P2pFrameDecoder`.

import {
  type DecodedP2pFrame,
  P2P_DC_BUFFERED_HIGH_BYTES,
  P2P_DC_BUFFERED_LOW_BYTES,
  P2P_DC_CHUNK_BYTES,
  P2pFrameDecoder,
  chunkP2pFrame,
} from 'herdr-remote-relay/protocol';
import type { RTCDataChannel as WeriftDataChannel } from 'werift';

const MAX_OUTGOING_QUEUE_BYTES = 16 * 1024 * 1024;

export interface P2pDataChannelCallbacks {
  onOpen(): void;
  onFrame(frame: DecodedP2pFrame): void;
  onClose(wasOpen: boolean): void;
}

function toUint8Array(raw: unknown): Uint8Array | null {
  if (Buffer.isBuffer(raw)) return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  if (raw instanceof Uint8Array) return raw;
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
  if (ArrayBuffer.isView(raw)) return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  if (typeof raw === 'string') return Buffer.from(raw, 'utf8');
  return null;
}

export class P2pDataChannelBridge {
  private dc: WeriftDataChannel | null = null;
  private readonly decoder = new P2pFrameDecoder();
  private queuedChunks: Uint8Array[] = [];
  private queueHead = 0;
  private queuedBytes = 0;
  private wasOpen = false;
  private closed = false;

  constructor(private readonly callbacks: P2pDataChannelCallbacks) {}

  attach(channel: WeriftDataChannel): void {
    if (this.closed) {
      this.closeChannelQuietly(channel);
      return;
    }
    this.dc = channel;
    try {
      channel.bufferedAmountLowThreshold = P2P_DC_BUFFERED_LOW_BYTES;
    } catch {
      // Threshold setter may not exist on minimal test doubles.
    }

    const handleOpen = () => {
      if (this.closed || this.dc !== channel) return;
      this.wasOpen = true;
      this.callbacks.onOpen();
    };

    channel.onmessage = (event) => {
      if (this.closed || this.dc !== channel) return;
      const bytes = toUint8Array(event.data);
      if (!bytes || bytes.byteLength === 0) return;
      let frames: DecodedP2pFrame[];
      try {
        frames = this.decoder.push(bytes);
      } catch {
        this.triggerClose();
        return;
      }
      for (const frame of frames) {
        if (this.closed || this.dc !== channel) return;
        this.callbacks.onFrame(frame);
      }
    };

    channel.onbufferedamountlow = () => {
      if (this.closed || this.dc !== channel) return;
      this.drainQueue();
    };

    channel.onclose = () => {
      if (this.closed || this.dc !== channel) return;
      this.triggerClose();
    };

    channel.onerror = () => {
      if (this.closed || this.dc !== channel) return;
      this.triggerClose();
    };

    if (channel.readyState === 'open') handleOpen();
    else channel.onopen = handleOpen;
  }

  isOpen(): boolean {
    return !this.closed && this.dc !== null && this.dc.readyState === 'open';
  }

  hasOpened(): boolean {
    return this.wasOpen;
  }

  getBufferedAmount(): number {
    return (this.dc?.bufferedAmount ?? 0) + this.queuedBytes;
  }

  sendFrame(encodedFrame: Uint8Array): boolean {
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
      if (dc.bufferedAmount >= P2P_DC_BUFFERED_HIGH_BYTES) {
        this.enqueueChunks(chunks, i);
        return true;
      }
      if (!this.sendRawChunk(dc, chunks[i])) return false;
    }
    return true;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    const dc = this.dc;
    this.dc = null;
    this.queuedChunks = [];
    this.queueHead = 0;
    this.queuedBytes = 0;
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

  private enqueueChunks(chunks: readonly Uint8Array[], startIndex: number): void {
    for (let i = startIndex; i < chunks.length; i += 1) {
      this.queuedChunks.push(chunks[i]);
      this.queuedBytes += chunks[i].byteLength;
    }
  }

  private drainQueue(): void {
    const dc = this.dc;
    if (this.closed || !dc || dc.readyState !== 'open') return;
    while (this.queueHead < this.queuedChunks.length) {
      if (dc.bufferedAmount >= P2P_DC_BUFFERED_HIGH_BYTES) break;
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
  }

  private sendRawChunk(dc: WeriftDataChannel, chunk: Uint8Array): boolean {
    try {
      dc.send(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength));
      return true;
    } catch {
      return false;
    }
  }

  private closeChannelQuietly(channel: WeriftDataChannel): void {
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
