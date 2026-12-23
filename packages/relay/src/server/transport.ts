// Sending to windows and hosts: terminal output with back-pressure, JSON
// broadcasts, and the development-only latency queue.

import { detachClient } from './sessions.js';
import { isOpen, jsonSend } from './sockets.js';
import type { RelayClient, RelayContext, RelayHost, RelaySocket, SendQueue } from './types.js';

/** Minimum client buffer ceiling before flow-control hints are emitted. */
const FLOW_CONTROL_MIN_LIMIT_BYTES = 64 * 1024;
/** Pause host PTY reads once a client's outbound queue reaches this mark. */
const FLOW_PAUSE_MAX_HIGH_BYTES = 2 * 1024 * 1024;
/** Fallback poll interval while waiting for ws/perMessageDeflate to drain. */
const FLOW_DRAIN_POLL_MS = 50;

interface UnderlyingDrainSocket {
  once?(event: 'drain', listener: () => void): void;
  off?(event: 'drain', listener: () => void): void;
}

/** Stop any active backpressure drain watcher on `client`. */
export function clearClientBackpressure(client: RelayClient | null | undefined): void {
  if (!client) return;
  client.clearOutputBackpressure?.();
  client.clearOutputBackpressure = undefined;
  client.outputPaused = false;
}

function pauseClientOutputIfNeeded(host: RelayHost, client: RelayClient, limit: number): void {
  if (client.outputPaused || !client.session || !isOpen(host.ws) || !isOpen(client.ws)) return;
  if (limit < FLOW_CONTROL_MIN_LIMIT_BYTES) return;
  const highWater = Math.min(FLOW_PAUSE_MAX_HIGH_BYTES, Math.floor(limit / 2));
  const buffered = Number(client.ws.bufferedAmount) || 0;
  if (buffered < highWater) return;

  const lowWater = Math.floor(highWater / 4);
  const streamId = client.session.streamId;
  const watchedWs = client.ws;
  client.outputPaused = true;
  jsonSend(host.ws, { type: 'session_pause', clientId: streamId, streamId });

  const rawSock = (watchedWs as unknown as { _socket?: UnderlyingDrainSocket })._socket;
  let timer: NodeJS.Timeout | null = null;

  const cleanup = () => {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    rawSock?.off?.('drain', checkDrained);
  };

  const checkDrained = () => {
    if (client.ws !== watchedWs || !isOpen(watchedWs) || client.session?.streamId !== streamId) {
      cleanup();
      client.clearOutputBackpressure = undefined;
      client.outputPaused = false;
      return;
    }
    if ((Number(watchedWs.bufferedAmount) || 0) > lowWater) return;
    cleanup();
    client.clearOutputBackpressure = undefined;
    client.outputPaused = false;
    if (isOpen(host.ws)) {
      jsonSend(host.ws, { type: 'session_resume', clientId: streamId, streamId });
    }
  };

  client.clearOutputBackpressure = cleanup;
  rawSock?.once?.('drain', checkDrained);
  timer = setInterval(checkDrained, FLOW_DRAIN_POLL_MS);
  timer.unref?.();
}

/** Notify the host whether any browser currently needs business telemetry. */
export function notifyHostClientCount(host: RelayHost | null | undefined): void {
  if (!host || !isOpen(host.ws)) return;
  jsonSend(host.ws, { type: 'client_count', clientCount: host.clients.size });
}

/**
 * Forward output without allowing one slow browser to grow an unbounded ws
 * queue. Closing only that browser preserves low latency for the other views.
 */
export function sendClientBinary(
  relay: RelayContext,
  host: RelayHost,
  client: RelayClient | null | undefined,
  payload: Buffer,
): boolean {
  if (!client || !isOpen(client.ws)) return false;
  const limit = relay.config.relay.maxBufferedBytesPerClient;
  const buffered = Number(client.ws.bufferedAmount) || 0;
  if (buffered + payload.length > limit) {
    relay.metrics.recordCleanup('slowClientsDropped');
    detachClient(relay, client, { notify: true, reason: 'slow_client', closeCode: 1013 });
    return false;
  }
  let sent = false;
  const doSend = () => {
    if (!isOpen(client.ws)) return;
    try {
      client.ws.send(payload);
      client.bytesSent += payload.length;
      relay.metrics.recordOut(payload.length, host.id);
      sent = true;
      pauseClientOutputIfNeeded(host, client, limit);
    } catch {
      detachClient(relay, client, { notify: false, reason: 'client_send_failed', closeCode: 1011 });
    }
  };
  if (relay.devLatencyMs > 0) enqueueDelayedSend(relay, client.ws, doSend);
  else doSend();
  return relay.devLatencyMs > 0 ? true : sent;
}

/**
 * Queue artificial delay per-socket rather than using naked setTimeout calls.
 * Concurrent timers experience event loop jitter that can deliver frames out of order;
 * a single FIFO queue per socket guarantees strict in-order delivery of terminal frames.
 */
export function enqueueDelayedSend(
  relay: RelayContext,
  socket: RelaySocket,
  task: () => void,
): void {
  let queue = relay.sendQueues.get(socket);
  if (!queue) {
    const created: SendQueue = { items: [], timer: null };
    queue = created;
    relay.sendQueues.set(socket, created);
    socket.once('close', () => {
      if (created.timer) {
        clearTimeout(created.timer);
        relay.activeDelayTimers.delete(created.timer);
        created.timer = null;
      }
      created.items = [];
    });
  }
  const sendAt = Date.now() + relay.devDelayMs;
  queue.items.push({ sendAt, task });
  if (!queue.timer) {
    const pending = queue;
    const timer = setTimeout(() => flushSendQueue(relay, socket, pending), relay.devDelayMs);
    queue.timer = timer;
    relay.activeDelayTimers.add(timer);
  }
}

/**
 * Drain ready frames in FIFO order up to the current timestamp, then schedule the
 * single next timer if items remain. Ensures only one timer runs per socket at a time.
 */
function flushSendQueue(relay: RelayContext, socket: RelaySocket, queue: SendQueue): void {
  if (queue.timer) {
    relay.activeDelayTimers.delete(queue.timer);
    queue.timer = null;
  }
  const now = Date.now();
  while (queue.items.length > 0 && queue.items[0].sendAt <= now) {
    const item = queue.items.shift();
    try {
      item?.task();
    } catch {
      // A send to a socket that closed while queued is dropped like any other.
    }
  }
  if (queue.items.length > 0 && !queue.timer) {
    const nextDelay = Math.max(0, queue.items[0].sendAt - Date.now());
    const timer = setTimeout(() => flushSendQueue(relay, socket, queue), nextDelay);
    queue.timer = timer;
    relay.activeDelayTimers.add(timer);
  }
}

/** Send one JSON message to every browser attached to `host`. */
export function broadcastToClients(
  relay: RelayContext,
  host: RelayHost,
  build: (client: RelayClient) => unknown,
): void {
  for (const clientId of [...host.clients]) {
    const client = relay.clients.get(clientId);
    if (!client) continue;
    const payload = build(client);
    if (payload) jsonSend(client.ws, payload);
  }
}
