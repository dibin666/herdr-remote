// Shared browser RTCDataChannel framing, 16 KiB chunking, SCTP backpressure
// queue, and Blob/ArrayBuffer inbound decoding used by WebRtcPeerSession and
// BirthdayPeerSession.

import {
  type DecodedP2pFrame,
  P2P_DC_BUFFERED_HIGH_BYTES,
  P2P_DC_BUFFERED_LOW_BYTES,
  P2P_DC_CHUNK_BYTES,
  P2pFrameDecoder,
  chunkP2pFrame,
} from '@protocol/p2p';

const MAX_OUTGOING_QUEUE_BYTES = 16 * 1024 * 1024;

export interface BrowserChannelCallbacks {
  onOpen(): void;
  onFrame(frame: DecodedP2pFrame): void;
  onDown(wasOpen: boolean): void;
}

export class BrowserDataChannelBridge {
  private readonly decoder = new P2pFrameDecoder();
  private dc: RTCDataChannel | null = null;
  private closed = false;
  private wasOpen = false;
  private queuedChunks: Uint8Array[] = [];
  private queueHead = 0;
  private queuedBytes = 0;
  private inboundBlobChain = Promise.resolve();

  constructor(private readonly callbacks: BrowserChannelCallbacks) {}

  public attach(dc: RTCDataChannel): void {
    if (this.closed) return;
    this.dc = dc;
    dc.binaryType = 'arraybuffer';
    try {
      dc.bufferedAmountLowThreshold = P2P_DC_BUFFERED_LOW_BYTES;
    } catch {
      // Some environments do not expose a writable bufferedAmountLowThreshold.
    }
    dc.onopen = () => {
      if (this.closed || this.dc !== dc || this.wasOpen) return;
      this.wasOpen = true;
      this.callbacks.onOpen();
    };
    dc.onmessage = (event) => {
      if (!this.closed && this.dc === dc) this.handleInbound(dc, event.data);
    };
    dc.onbufferedamountlow = () => {
      if (!this.closed && this.dc === dc) this.drainQueue();
    };
    const onDown = () => {
      if (!this.closed && this.dc === dc) this.callbacks.onDown(this.wasOpen);
    };
    dc.onclose = onDown;
    dc.onerror = onDown;

    if (dc.readyState === 'open' && !this.wasOpen) {
      this.wasOpen = true;
      this.callbacks.onOpen();
    }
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
    this.decoder.reset();
    if (dc) {
      dc.onopen = null;
      dc.onmessage = null;
      dc.onbufferedamountlow = null;
      dc.onclose = null;
      dc.onerror = null;
      try {
        dc.close();
      } catch {
        // DataChannel already closed.
      }
    }
  }

  private handleInbound(dc: RTCDataChannel, raw: unknown): void {
    if (raw instanceof ArrayBuffer) {
      this.pushBytes(dc, new Uint8Array(raw));
      return;
    }
    if (ArrayBuffer.isView(raw)) {
      this.pushBytes(dc, new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength));
      return;
    }
    if (typeof Blob !== 'undefined' && raw instanceof Blob) {
      this.inboundBlobChain = this.inboundBlobChain
        .then(() => raw.arrayBuffer())
        .then((buf) => {
          if (!this.closed && this.dc === dc) this.pushBytes(dc, new Uint8Array(buf));
        })
        .catch(() => {
          if (!this.closed && this.dc === dc) this.callbacks.onDown(true);
        });
    }
  }

  private pushBytes(dc: RTCDataChannel, bytes: Uint8Array): void {
    if (bytes.byteLength === 0) return;
    let frames: DecodedP2pFrame[];
    try {
      frames = this.decoder.push(bytes);
    } catch {
      if (!this.closed && this.dc === dc) this.callbacks.onDown(true);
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
        this.callbacks.onDown(true);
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

  private sendRawChunk(dc: RTCDataChannel, chunk: Uint8Array): boolean {
    try {
      dc.send(chunk as Uint8Array<ArrayBuffer>);
      return true;
    } catch {
      return false;
    }
  }
}
