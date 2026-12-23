// The host connector's side of its WebSocket to the relay.

import os from 'node:os';
import { WebSocket } from 'ws';

/** The socket to the relay, plus the liveness flag the keepalive keeps on it. */
export type HostSocket = WebSocket & { isAlive?: boolean };

export function sendJson(ws: HostSocket | null | undefined, payload: unknown): void {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(payload));
}

export function closeSocket(
  ws: HostSocket | null | undefined,
  reason = 'host connector stopping',
): void {
  if (!ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) return;
  try {
    ws.close(1000, reason);
  } catch {
    // Closing a socket that is already failing needs no further handling.
  }
}

export function terminateSocket(ws: HostSocket | null | undefined): void {
  if (!ws || ws.readyState === WebSocket.CLOSED) return;
  // Tests stand in a plain object for the socket; end it however it allows.
  const socket = ws as Partial<Pick<WebSocket, 'terminate' | 'close'>> & {
    destroy?: () => void;
  };
  try {
    if (typeof socket.terminate === 'function') socket.terminate();
    else if (typeof socket.destroy === 'function') socket.destroy();
    else socket.close?.();
  } catch {
    // Tearing down a dead socket; there is nothing left to recover.
  }
}

/**
 * The stream a relay message is about. The relay sends `clientId` and
 * `streamId` with the same value; `clientId` is read first, as the protocol
 * says.
 */
export function streamOf(message: { clientId?: unknown; streamId?: unknown }): string | null {
  const id = message.clientId || message.streamId;
  return typeof id === 'string' && id ? id : null;
}

/** Disable Nagle's algorithm so small terminal frames are not held by delayed ACK. */
export function disableNagle(ws: HostSocket): void {
  try {
    (ws as unknown as { _socket?: { setNoDelay(on: boolean): void } })._socket?.setNoDelay(true);
  } catch {
    // The socket may not be TCP (tests) or already gone; Nagle is only a latency tweak.
  }
}

/** Snapshot host load and live PTY summaries for a business heartbeat frame. */
export function hostHeartbeat(ptys: unknown[]): Record<string, unknown> {
  const memory = process.memoryUsage();
  const load = os.loadavg();
  return {
    type: 'heartbeat',
    load: {
      load1m: load[0] || 0,
      load5m: load[1] || 0,
      load15m: load[2] || 0,
      rssBytes: memory.rss,
      heapUsedBytes: memory.heapUsed,
    },
    ptys,
  };
}

const MAX_RECONNECT_DELAY_MS = 30_000;
const RECONNECT_BASE_MS = 500;
const RECONNECT_JITTER_MS = 250;

/** Bounded exponential backoff with jitter for relay reconnects. */
export function reconnectDelayMs(attempts: number): number {
  return Math.min(
    MAX_RECONNECT_DELAY_MS,
    RECONNECT_BASE_MS * 1.5 ** attempts + Math.floor(Math.random() * RECONNECT_JITTER_MS),
  );
}

/** Parse a text/buffer relay frame as JSON, returning null on invalid JSON. */
export function parseRelayJson<T>(raw: unknown): T | null {
  try {
    return JSON.parse(typeof raw === 'string' ? raw : (raw as Buffer).toString('utf8')) as T;
  } catch {
    // Not JSON: nothing a relay speaking this protocol would send.
    return null;
  }
}

const HOST_WS_PAUSE_HIGH_BYTES = 2 * 1024 * 1024;
const HOST_WS_PAUSE_LOW_BYTES = 512 * 1024;
const HOST_WS_DRAIN_POLL_MS = 50;
/** Cap each outbound terminal frame well below WS maxPayload (5 MiB) and P2P max (8 MiB). */
const MAX_OUTPUT_FRAME_BYTES = 256 * 1024;

/** Deliver `payload` in `<= MAX_OUTPUT_FRAME_BYTES` slices without copying when already small. */
export function emitSlicedOutput(payload: Buffer, emit: (chunk: Buffer) => void): void {
  if (payload.length <= MAX_OUTPUT_FRAME_BYTES) {
    emit(payload);
    return;
  }
  for (let offset = 0; offset < payload.length; offset += MAX_OUTPUT_FRAME_BYTES) {
    emit(payload.subarray(offset, Math.min(payload.length, offset + MAX_OUTPUT_FRAME_BYTES)));
  }
}

/** Tracks named backpressure reasons per stream so multiple layers pause/resume safely. */
export class StreamPauseTracker {
  private readonly reasonsByStream = new Map<string, Set<string>>();

  isPaused(streamId: string): boolean {
    return (this.reasonsByStream.get(streamId)?.size ?? 0) > 0;
  }

  /** Returns the new aggregate pause state only when it transitions, otherwise null. */
  set(streamId: string, reason: string, paused: boolean): boolean | null {
    let reasons = this.reasonsByStream.get(streamId);
    const wasPaused = (reasons?.size ?? 0) > 0;
    if (paused) {
      if (!reasons) {
        reasons = new Set();
        this.reasonsByStream.set(streamId, reasons);
      }
      reasons.add(reason);
    } else if (reasons) {
      reasons.delete(reason);
      if (reasons.size === 0) this.reasonsByStream.delete(streamId);
    }
    const isPaused = this.isPaused(streamId);
    return wasPaused === isPaused ? null : isPaused;
  }

  streamIds(): IterableIterator<string> {
    return this.reasonsByStream.keys();
  }

  delete(streamId: string): void {
    this.reasonsByStream.delete(streamId);
  }

  clear(): void {
    this.reasonsByStream.clear();
  }
}

/** Track outbound WebSocket buffering so bursts pause PTY reads until the link drains. */
export class SocketBackpressure {
  private paused = false;
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly onChange: (paused: boolean) => void) {}

  observe(ws: HostSocket | null | undefined): void {
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      this.reset();
      return;
    }
    const buffered = Number(ws.bufferedAmount) || 0;
    if (!this.paused && buffered >= HOST_WS_PAUSE_HIGH_BYTES) {
      this.paused = true;
      this.onChange(true);
      this.startPolling(ws);
    }
  }

  reset(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.paused) {
      this.paused = false;
      this.onChange(false);
    }
  }

  private startPolling(ws: HostSocket): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      if (
        ws.readyState !== WebSocket.OPEN ||
        (Number(ws.bufferedAmount) || 0) <= HOST_WS_PAUSE_LOW_BYTES
      ) {
        this.reset();
      }
    }, HOST_WS_DRAIN_POLL_MS);
    this.timer.unref?.();
  }
}
