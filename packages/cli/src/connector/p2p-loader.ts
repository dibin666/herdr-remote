// Lazy loader and runtime wrapper for `@fails-components/webtransport` (HTTP/3
// QUIC server built on Chromium's quiche).
//
// Loaded only when the host connector runs so CLI commands, TUI and updater
// never touch the native binary. If the platform lacks a prebuild (or
// HERDR_REMOTE_P2P=0), returns null and the connector runs in relay-only mode.

import crypto from 'node:crypto';
import type dgram from 'node:dgram';
import fs from 'node:fs';
import path from 'node:path';
import {
  FRAME_TYPE_OUTPUT,
  P2P_DIRECT_PATH,
  packStreamFrame,
  packStreamFrameV2,
  sanitizeClipboardRequestId,
  sanitizeClipboardText,
  sanitizeOpenLinkUrl,
} from 'herdr-remote-relay/protocol';
import { PACKAGE_ROOT } from '../paths.js';
import { type WebTransportCertificate, generateWebTransportCert } from './p2p-cert.js';

/** Safety ceiling for an incoming QUIC session to open its stream and authenticate. */
const STREAM_OPEN_TIMEOUT_MS = 5_000;
/** Drop a stalled direct stream if queued outgoing bytes exceed this limit. */
const MAX_STREAM_BUFFERED_BYTES = 16 * 1024 * 1024;

export interface DirectTransportStream {
  readonly peerAddress: string;
  send(packet: Uint8Array): boolean;
  close(): void;
  onData(handler: (chunk: Uint8Array) => void): void;
  onClose(handler: () => void): void;
}

export interface DirectTransportServer {
  readonly port: number;
  readonly family: 'IPv4' | 'IPv6';
  readonly certHash: string;
  readonly socket: dgram.Socket | null;
  onStream(handler: (stream: DirectTransportStream) => void): void;
  rotateCert(): WebTransportCertificate;
  close(): void;
}

export type DirectServerFactory = (options: {
  port?: number;
}) => Promise<DirectTransportServer | null>;

interface RawHttp3Server {
  startServer(): void;
  stopServer(): void;
  updateCert(cert: string, privKey: string, http2only: boolean): void;
  address(): { port: number; host: string; family: 'IPv4' | 'IPv6' } | null;
  sessionStream(path: string): ReadableStream<RawWebTransportSession>;
  ready: Promise<unknown>;
  transportInt?: { socket?: { socketInt?: dgram.Socket } };
}

interface RawWebTransportSession {
  peerAddress?: string;
  ready: Promise<unknown>;
  closed: Promise<unknown>;
  incomingBidirectionalStreams: ReadableStream<{
    readable: ReadableStream<Uint8Array>;
    writable: WritableStream<Uint8Array>;
  }>;
  close(info?: { closeCode?: number; reason?: string }): void;
}

interface WebTransportModule {
  Http3Server: new (args: Record<string, unknown>) => RawHttp3Server;
}

let cachedModule: WebTransportModule | null | undefined;
let cachedAvailable: boolean | undefined;

export function isHostP2pEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const flag = env.HERDR_REMOTE_P2P?.trim().toLowerCase();
  return flag !== '0' && flag !== 'false' && flag !== 'off';
}

function resolveDirectPort(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.HERDR_REMOTE_DIRECT_PORT?.trim();
  if (!raw) return 0;
  const parsed = Number.parseInt(raw, 10);
  return Number.isInteger(parsed) && parsed >= 0 && parsed <= 65535 ? parsed : 0;
}

async function loadWebTransportModule(
  env: NodeJS.ProcessEnv = process.env,
): Promise<WebTransportModule | null> {
  if (!isHostP2pEnabled(env)) return null;
  if (cachedModule !== undefined) return cachedModule;
  try {
    const mod = (await import(
      '@fails-components/webtransport'
    )) as unknown as WebTransportModule & {
      default?: WebTransportModule;
    };
    const api = mod.Http3Server ? mod : mod.default;
    if (!api?.Http3Server) {
      cachedModule = null;
      cachedAvailable = false;
      return null;
    }
    cachedModule = api;
    cachedAvailable = true;
    return cachedModule;
  } catch (error) {
    process.stderr.write(
      `herdr-remote host connector: direct WebTransport unavailable (${(error as Error).message}); using relay mode\n`,
    );
    cachedModule = null;
    cachedAvailable = false;
    return null;
  }
}

function hasWebTransportPackage(): boolean {
  let dir = PACKAGE_ROOT;
  for (let depth = 0; depth < 8; depth += 1) {
    const candidate = path.join(
      dir,
      'node_modules',
      '@fails-components',
      'webtransport',
      'lib',
      'index.node.js',
    );
    if (fs.existsSync(candidate)) return true;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return false;
}

export function isDirectTransportAvailable(env: NodeJS.ProcessEnv = process.env): boolean {
  if (!isHostP2pEnabled(env)) return false;
  if (cachedAvailable !== undefined) return cachedAvailable;
  if (typeof import.meta.resolve === 'function') {
    try {
      import.meta.resolve('@fails-components/webtransport');
      cachedAvailable = true;
      return true;
    } catch {
      // Fall back to walking node_modules from PACKAGE_ROOT (needed under Vitest/bundles).
    }
  }
  cachedAvailable = hasWebTransportPackage();
  return cachedAvailable;
}

function wrapBidiStream(
  session: RawWebTransportSession,
  stream: {
    readable: ReadableStream<Uint8Array>;
    writable: WritableStream<Uint8Array>;
  },
): DirectTransportStream {
  const reader = stream.readable.getReader();
  const writer = stream.writable.getWriter();
  let closed = false;
  let queuedBytes = 0;
  let writeChain = Promise.resolve();
  const callbacks: {
    data: ((chunk: Uint8Array) => void) | null;
    close: (() => void) | null;
  } = { data: null, close: null };
  const earlyChunks: Uint8Array[] = [];

  const markClosed = () => {
    if (closed) return;
    closed = true;
    try {
      reader.cancel().catch(() => {
        // Reader already closed.
      });
    } catch {
      // Ignore cancel race.
    }
    try {
      writer.abort().catch(() => {
        // Writer already closed.
      });
    } catch {
      // Ignore abort race.
    }
    try {
      session.close();
    } catch {
      // Session already closed.
    }
    callbacks.close?.();
  };

  session.closed.then(markClosed, markClosed);

  void (async () => {
    try {
      while (!closed) {
        const { value, done } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        if (callbacks.data) callbacks.data(value);
        else earlyChunks.push(value);
      }
    } catch {
      // Peer closed or reset the QUIC stream.
    } finally {
      markClosed();
    }
  })();

  return {
    peerAddress: session.peerAddress || '',
    send(packet: Uint8Array): boolean {
      if (closed || queuedBytes + packet.byteLength > MAX_STREAM_BUFFERED_BYTES) return false;
      queuedBytes += packet.byteLength;
      writeChain = writeChain
        .then(() => {
          if (closed) return;
          return writer.write(packet);
        })
        .catch(() => {
          markClosed();
        })
        .finally(() => {
          queuedBytes = Math.max(0, queuedBytes - packet.byteLength);
        });
      return true;
    },
    close: markClosed,
    onData(handler) {
      callbacks.data = handler;
      if (earlyChunks.length > 0) {
        const queued = earlyChunks.splice(0);
        for (const chunk of queued) handler(chunk);
      }
    },
    onClose(handler) {
      callbacks.close = handler;
      if (closed) handler();
    },
  };
}

async function bindHttp3Server(
  api: WebTransportModule,
  port: number,
  cert: WebTransportCertificate,
  secret: string,
  host: '::' | '0.0.0.0',
): Promise<RawHttp3Server> {
  const server = new api.Http3Server({
    port,
    host,
    secret,
    cert: cert.certPem,
    privKey: cert.privPem,
    quicheNodeSocketOptions:
      host === '::'
        ? { type: 'udp6', ipv6Only: false, reuseAddr: true }
        : { type: 'udp4', reuseAddr: true },
  });
  server.startServer();
  await server.ready;
  return server;
}

export async function createDirectTransportServer(
  options: { port?: number; env?: NodeJS.ProcessEnv } = {},
): Promise<DirectTransportServer | null> {
  const env = options.env ?? process.env;
  const api = await loadWebTransportModule(env);
  if (!api) return null;

  let currentCert = generateWebTransportCert();
  const secret = crypto.randomBytes(32).toString('hex');
  const requestedPort = options.port ?? resolveDirectPort(env);

  let rawServer: RawHttp3Server;
  try {
    rawServer = await bindHttp3Server(api, requestedPort, currentCert, secret, '::');
  } catch {
    try {
      rawServer = await bindHttp3Server(api, requestedPort, currentCert, secret, '0.0.0.0');
    } catch (error) {
      process.stderr.write(
        `herdr-remote host connector: failed to bind WebTransport UDP server (${(error as Error).message}); using relay mode\n`,
      );
      return null;
    }
  }

  const addr = rawServer.address();
  if (!addr?.port) {
    rawServer.stopServer();
    return null;
  }

  let streamHandler: ((stream: DirectTransportStream) => void) | null = null;
  let stopped = false;
  const sessionReader = rawServer.sessionStream(P2P_DIRECT_PATH).getReader();

  void (async () => {
    try {
      while (!stopped) {
        const { value: session, done } = await sessionReader.read();
        if (done || !session) break;
        void handleIncomingSession(session, () => streamHandler);
      }
    } catch {
      // Session stream terminates when stopServer() closes the controller.
    }
  })();

  return {
    port: addr.port,
    family: addr.family,
    get certHash() {
      return currentCert.hashBase64;
    },
    get socket() {
      return rawServer.transportInt?.socket?.socketInt ?? null;
    },
    onStream(handler) {
      streamHandler = handler;
    },
    rotateCert() {
      currentCert = generateWebTransportCert();
      rawServer.updateCert(currentCert.certPem, currentCert.privPem, false);
      return currentCert;
    },
    close() {
      if (stopped) return;
      stopped = true;
      try {
        sessionReader.cancel().catch(() => {
          // Reader already closed.
        });
      } catch {
        // Ignore cancel race.
      }
      try {
        rawServer.stopServer();
      } catch {
        // Server already stopped.
      }
    },
  };
}

async function handleIncomingSession(
  session: RawWebTransportSession,
  getHandler: () => ((stream: DirectTransportStream) => void) | null,
): Promise<void> {
  const timer = setTimeout(() => {
    try {
      session.close({ closeCode: 4008, reason: 'stream_timeout' });
    } catch {
      // Session already closed.
    }
  }, STREAM_OPEN_TIMEOUT_MS);
  timer.unref?.();

  try {
    await session.ready;
    const biReader = session.incomingBidirectionalStreams.getReader();
    const { value: bidi, done } = await biReader.read();
    biReader.releaseLock();
    clearTimeout(timer);
    if (done || !bidi) {
      session.close();
      return;
    }
    const handler = getHandler();
    if (!handler) {
      session.close();
      return;
    }
    handler(wrapBidiStream(session, bidi));
  } catch {
    clearTimeout(timer);
    try {
      session.close();
    } catch {
      // Session already closed or failed handshake.
    }
  }
}

/** Per-stream host JSON messages that bypass the relay when direct QUIC is active. */
export const P2P_DIRECT_HOST_TYPES = new Set([
  'host_font_chunk',
  'host_font_subset_ready',
  'fs_list_response',
  'fs_download_ready',
  'fs_download_chunk',
  'fs_preview_response',
  'fs_mutation_done',
  'paste_file_ready',
  'paste_file_chunk_request',
  'open_link',
  'clipboard_write',
  'clipboard_read',
  'error',
]);

/** Normalize a host message to the exact browser-facing shape the relay emits. */
export function toBrowserJsonPayload(
  payload: Record<string, unknown>,
): Record<string, unknown> | null {
  const { clientId: _c, streamId: _s, ...rest } = payload;
  if (rest.type === 'open_link') {
    const url = sanitizeOpenLinkUrl(rest.url);
    return url ? { type: 'open_link', url } : null;
  }
  if (rest.type === 'clipboard_write') {
    const text = sanitizeClipboardText(rest.text);
    return text !== null ? { type: 'clipboard_write', text } : null;
  }
  if (rest.type === 'clipboard_read') {
    const requestId = sanitizeClipboardRequestId(rest.requestId);
    return requestId ? { type: 'clipboard_read', requestId } : null;
  }
  return rest;
}

export function timingSafeTokenEquals(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

export function parseJsonObject(rawText: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(rawText);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function packRelayOutput(
  streamId: string,
  payload: Buffer,
  streamIndex: number | null,
): Buffer {
  return streamIndex !== null
    ? packStreamFrameV2(FRAME_TYPE_OUTPUT, streamIndex, payload)
    : packStreamFrame('output', streamId, payload);
}
