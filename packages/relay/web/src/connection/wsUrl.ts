// Resolve configured relay URLs to WebSocket endpoints and classify relay-only messages.

import { WS_CLIENT_PATH } from '@protocol/messages';
import type { ConnectionState } from './types';

const MAX_RECONNECT_BACKOFF_MS = 30_000;
const RECONNECT_JITTER_MS = 500;

export function reconnectBackoffMs(baseMs: number | undefined, attempt: number): number {
  const base = baseMs || 2_000;
  return Math.min(
    MAX_RECONNECT_BACKOFF_MS,
    Math.floor(base * 1.5 ** (attempt - 1) + Math.random() * RECONNECT_JITTER_MS),
  );
}

export interface SocketCloseDecision {
  state: ConnectionState;
  detail: string;
  code?: string;
  rejected?: boolean;
  shouldReconnect?: boolean;
}

export function classifySocketClose(input: {
  code: number;
  reason: string;
  authFailureDetail: string | null;
  authFailureCode: string | null;
  temporaryFailureCode: string | null;
  isManuallyClosed: boolean;
  autoReconnect: boolean;
}): SocketCloseDecision {
  if (input.authFailureDetail) {
    return {
      state: 'error',
      detail: input.authFailureDetail,
      code: input.authFailureCode ?? undefined,
    };
  }
  if (input.code === 1008 && input.temporaryFailureCode) {
    return {
      state: 'reconnecting',
      detail: input.reason || 'The relay is temporarily unavailable',
      code: input.temporaryFailureCode,
      shouldReconnect: true,
    };
  }
  if (input.code === 1008) {
    return {
      state: 'error',
      detail: input.reason || 'The relay rejected the connection',
      code: String(input.code),
      rejected: true,
    };
  }
  if (!input.isManuallyClosed && input.autoReconnect) {
    return {
      state: 'reconnecting',
      detail: `Connection closed (${input.code}). Retrying...`,
      code: 'connection_closed',
      shouldReconnect: true,
    };
  }
  return {
    state: 'disconnected',
    detail: `Closed: ${input.reason || input.code}`,
    code: 'connection_closed',
  };
}

/** Messages that always travel on the relay WebSocket (auth, signaling, control). */
export const RELAY_ONLY_CLIENT_TYPES = new Set([
  'hello',
  'p2p_retry',
  'p2p_signal',
  'p2p_report',
  'e2ee_ack',
  'e2ee_msg',
  'claim_control',
  'release_control',
]);

export async function readSocketBinary(raw: unknown): Promise<Uint8Array | null> {
  if (ArrayBuffer.isView(raw)) {
    return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  }
  if (typeof Blob !== 'undefined' && raw instanceof Blob) {
    try {
      return new Uint8Array(await raw.arrayBuffer());
    } catch {
      return null;
    }
  }
  return null;
}

export function resolveWsUrl(configuredUrl: string): string {
  if (/^wss?:\/\//i.test(configuredUrl)) {
    return configuredUrl;
  }
  if (/^https?:\/\//i.test(configuredUrl)) {
    // Older settings accepted an HTTP origin in the WebSocket field. Keep
    // those credentials usable while upgrading the transport to ws/wss.
    const url = new URL(configuredUrl);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    if (!url.pathname || url.pathname === '/') url.pathname = WS_CLIENT_PATH;
    return url.toString();
  }

  if (typeof window !== 'undefined' && window.location) {
    const isHttps = window.location.protocol === 'https:';
    const wsProtocol = isHttps ? 'wss:' : 'ws:';
    const host = window.location.host;
    const path = configuredUrl.startsWith('/') ? configuredUrl : `/${configuredUrl}`;
    return `${wsProtocol}//${host}${path}`;
  }

  return `ws://127.0.0.1:8787/ws/client`;
}
