// Static web asset serving for the relay: cache policy, ETag/304 revalidation,
// and async Brotli/gzip negotiation with a bounded compressed-response cache.

import type fs from 'node:fs';
import fsp from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import type { RelayContext } from './types.js';

const brotliCompressAsync = promisify(zlib.brotliCompress);
const gzipAsync = promisify(zlib.gzip);

const FONT_CACHE_SECONDS = 7 * 24 * 60 * 60;
const IMMUTABLE_ASSET_CACHE_SECONDS = 365 * 24 * 60 * 60;
const MIN_COMPRESS_BYTES = 1024;
const STATIC_CACHE_MAX_ENTRIES = 64;
const STATIC_CACHE_MAX_BYTES = 8 * 1024 * 1024;
const STATIC_CACHE_MAX_ENTRY_BYTES = 2 * 1024 * 1024;
const BROTLI_QUALITY = 4;
const GZIP_LEVEL = 6;

const HASHED_ASSET_PATTERN = /-[A-Za-z0-9_-]{6,}\.[a-z0-9]+$/i;

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

const COMPRESSIBLE_EXTENSIONS = new Set(['.html', '.js', '.css', '.json', '.webmanifest', '.svg']);

type StaticEncoding = 'br' | 'gzip';

export interface StaticResponder {
  setResponseHeaders: (res: ServerResponse, contentType?: string) => void;
  sendError: (res: ServerResponse, status: number, code: string, message: string) => void;
}

class StaticCompressedCache {
  private readonly entries = new Map<string, Buffer>();
  private totalBytes = 0;

  get(key: string): Buffer | undefined {
    const hit = this.entries.get(key);
    if (!hit) return undefined;
    // Refresh insertion order for LRU eviction.
    this.entries.delete(key);
    this.entries.set(key, hit);
    return hit;
  }

  set(key: string, value: Buffer): void {
    if (value.length > STATIC_CACHE_MAX_ENTRY_BYTES) return;
    const prev = this.entries.get(key);
    if (prev) {
      this.totalBytes -= prev.length;
      this.entries.delete(key);
    }
    while (
      this.entries.size >= STATIC_CACHE_MAX_ENTRIES ||
      (this.entries.size > 0 && this.totalBytes + value.length > STATIC_CACHE_MAX_BYTES)
    ) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.entries.get(oldestKey);
      if (oldest) this.totalBytes -= oldest.length;
      this.entries.delete(oldestKey);
    }
    if (this.totalBytes + value.length > STATIC_CACHE_MAX_BYTES) return;
    this.entries.set(key, value);
    this.totalBytes += value.length;
  }
}

const caches = new WeakMap<RelayContext, StaticCompressedCache>();

function cacheFor(relay: RelayContext): StaticCompressedCache {
  let cache = caches.get(relay);
  if (!cache) {
    cache = new StaticCompressedCache();
    caches.set(relay, cache);
  }
  return cache;
}

function appendVary(res: ServerResponse, token: string): void {
  const existing = res.getHeader('Vary');
  if (!existing) {
    res.setHeader('Vary', token);
    return;
  }
  const values = (Array.isArray(existing) ? existing.join(',') : String(existing))
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean);
  if (!values.some((v) => v.toLowerCase() === token.toLowerCase())) {
    values.push(token);
    res.setHeader('Vary', values.join(', '));
  }
}

function stripWeakPrefix(tag: string): string {
  return tag.startsWith('W/') ? tag.slice(2) : tag;
}

function etagMatches(ifNoneMatch: string | string[] | undefined, etag: string): boolean {
  if (!ifNoneMatch) return false;
  const raw = Array.isArray(ifNoneMatch) ? ifNoneMatch.join(',') : ifNoneMatch;
  const trimmed = raw.trim();
  if (trimmed === '*') return true;
  const target = stripWeakPrefix(etag);
  return trimmed.split(',').some((part) => stripWeakPrefix(part.trim()) === target);
}

function negotiateEncoding(header: string | string[] | undefined): StaticEncoding | null {
  if (!header) return null;
  const raw = Array.isArray(header) ? header.join(',') : header;
  let brQ = 0;
  let gzipQ = 0;
  for (const part of raw.split(',')) {
    const segments = part.trim().split(';');
    const coding = segments[0]?.trim().toLowerCase();
    if (coding !== 'br' && coding !== 'gzip') continue;
    let q = 1;
    for (let i = 1; i < segments.length; i++) {
      const param = segments[i]?.trim().toLowerCase();
      if (param?.startsWith('q=')) {
        const parsed = Number(param.slice(2).trim());
        q = Number.isFinite(parsed) && parsed >= 0 && parsed <= 1 ? parsed : 0;
      }
    }
    if (coding === 'br') brQ = Math.max(brQ, q);
    else gzipQ = Math.max(gzipQ, q);
  }
  if (brQ <= 0 && gzipQ <= 0) return null;
  return brQ >= gzipQ ? 'br' : 'gzip';
}

function cacheControlFor(relative: string, isFallbackIndex: boolean): string {
  if (isFallbackIndex || relative === 'index.html') return 'no-cache';
  if (relative.startsWith('assets/') && HASHED_ASSET_PATTERN.test(relative)) {
    return `public, max-age=${IMMUTABLE_ASSET_CACHE_SECONDS}, immutable`;
  }
  if (relative.startsWith('fonts/')) {
    return `public, max-age=${FONT_CACHE_SECONDS}`;
  }
  return 'no-cache';
}

async function statFile(filePath: string): Promise<fs.BigIntStats | null> {
  try {
    const stat = await fsp.stat(filePath, { bigint: true });
    return stat.isFile() ? stat : null;
  } catch {
    // Missing or inaccessible file is answered as 404 or SPA fallback by the caller.
    return null;
  }
}

async function compressPayload(raw: Buffer, encoding: StaticEncoding): Promise<Buffer> {
  if (encoding === 'br') {
    return await brotliCompressAsync(raw, {
      params: {
        [zlib.constants.BROTLI_PARAM_QUALITY]: BROTLI_QUALITY,
        [zlib.constants.BROTLI_PARAM_MODE]: zlib.constants.BROTLI_MODE_TEXT,
      },
    });
  }
  return await gzipAsync(raw, { level: GZIP_LEVEL });
}

export function serveStatic(
  relay: RelayContext,
  requestPath: string,
  req: IncomingMessage,
  res: ServerResponse,
  responder: StaticResponder,
): void {
  void serveStaticAsync(relay, requestPath, req, res, responder).catch(() => {
    if (!res.headersSent) {
      responder.sendError(res, 500, 'internal_error', 'failed to serve static file');
    } else if (!res.writableEnded) {
      res.destroy();
    }
  });
}

async function serveStaticAsync(
  relay: RelayContext,
  requestPath: string,
  req: IncomingMessage,
  res: ServerResponse,
  responder: StaticResponder,
): Promise<void> {
  const { publicDir } = relay;
  const relative =
    requestPath === '/' || requestPath === '/admin'
      ? 'index.html'
      : requestPath.replace(/^\/+/, '');
  const candidate = path.resolve(publicDir, relative);
  const indexPath = path.join(publicDir, 'index.html');
  if (!candidate.startsWith(`${publicDir}${path.sep}`) && candidate !== indexPath) {
    responder.sendError(res, 403, 'forbidden', 'path is not allowed');
    return;
  }

  let filePath = candidate;
  let isFallbackIndex = false;
  let stat = await statFile(candidate);
  if (!stat && !path.extname(relative)) {
    filePath = indexPath;
    isFallbackIndex = true;
    stat = await statFile(indexPath);
    if (!stat) {
      responder.sendError(res, 503, 'web_not_built', 'frontend has not been built');
      return;
    }
  } else if (!stat) {
    responder.sendError(res, 404, 'not_found', 'file not found');
    return;
  }

  const extension = path.extname(filePath).toLowerCase();
  const size = Number(stat.size);
  const etag = `W/"${stat.size.toString(16)}-${stat.mtimeNs.toString(16)}"`;
  const compressible = COMPRESSIBLE_EXTENSIONS.has(extension) && size >= MIN_COMPRESS_BYTES;

  responder.setResponseHeaders(res, MIME_TYPES[extension] || 'application/octet-stream');
  res.setHeader('Cache-Control', cacheControlFor(relative, isFallbackIndex));
  res.setHeader('ETag', etag);
  if (compressible) appendVary(res, 'Accept-Encoding');

  if (etagMatches(req.headers['if-none-match'], etag)) {
    res.writeHead(304);
    res.end();
    return;
  }

  const encoding = compressible ? negotiateEncoding(req.headers['accept-encoding']) : null;
  const cache = cacheFor(relay);
  const cacheKey = encoding ? `${filePath}\0${stat.size}\0${stat.mtimeNs}\0${encoding}` : null;

  let body: Buffer;
  let appliedEncoding: StaticEncoding | null = null;

  if (encoding && cacheKey) {
    const cached = cache.get(cacheKey);
    if (cached) {
      body = cached;
      appliedEncoding = encoding;
    } else {
      let raw: Buffer;
      try {
        raw = await fsp.readFile(filePath);
      } catch {
        responder.sendError(
          res,
          isFallbackIndex ? 503 : 404,
          isFallbackIndex ? 'web_not_built' : 'not_found',
          isFallbackIndex ? 'frontend has not been built' : 'file not found',
        );
        return;
      }
      const compressed = await compressPayload(raw, encoding);
      if (compressed.length < raw.length) {
        cache.set(cacheKey, compressed);
        body = compressed;
        appliedEncoding = encoding;
      } else {
        body = raw;
      }
    }
  } else {
    try {
      body = await fsp.readFile(filePath);
    } catch {
      responder.sendError(
        res,
        isFallbackIndex ? 503 : 404,
        isFallbackIndex ? 'web_not_built' : 'not_found',
        isFallbackIndex ? 'frontend has not been built' : 'file not found',
      );
      return;
    }
  }

  if (appliedEncoding) res.setHeader('Content-Encoding', appliedEncoding);
  res.setHeader('Content-Length', String(body.length));
  res.writeHead(200);
  res.end(req.method === 'HEAD' ? undefined : body);
}
