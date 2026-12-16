import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { RelayServer } from '../src/relay-server';
import { relayConfig } from './helpers.js';

/** Raw HTTP request that preserves wire-level Content-Encoding and bytes. */
function httpGet(base, urlPath, headers = {}, method = 'GET') {
  return new Promise((resolve, reject) => {
    const url = new URL(urlPath, base);
    const req = http.request(url, { method, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks),
        });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

async function startStaticRelay(t, files, extraConfig = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'herdr-relay-static-'));
  const publicDir = path.join(directory, 'public');
  fs.mkdirSync(publicDir, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(publicDir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  const cfg = relayConfig();
  Object.assign(cfg.relay, extraConfig);
  const relay = new RelayServer(cfg, {
    stateFile: path.join(directory, 'auth.json'),
    publicDir,
  });
  const address = await relay.listen(0, '127.0.0.1');
  t.onTestFinished(async () => {
    await relay.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return { base: `http://127.0.0.1:${address.port}`, publicDir };
}

test('hashed Vite assets under assets/ are served immutable while unhashed assets revalidate', async (t) => {
  const jsBundle = `console.log(${JSON.stringify('herdr-bundle '.repeat(200))});\n`;
  const cssBundle = `body { color: #cdd6f4; }\n`.repeat(100);
  const { base } = await startStaticRelay(t, {
    'index.html': '<!doctype html><html><body>app</body></html>',
    'assets/index-Ab12Cd34.js': jsBundle,
    'assets/vendor_react-Xy9_z0-A.css': cssBundle,
    'assets/plain.js': 'console.log(1);',
  });

  const hashedJs = await httpGet(base, '/assets/index-Ab12Cd34.js');
  assert.equal(hashedJs.status, 200);
  assert.equal(hashedJs.headers['cache-control'], 'public, max-age=31536000, immutable');
  assert.ok(hashedJs.headers.etag, 'hashed JS includes ETag');
  assert.equal(hashedJs.body.toString('utf8'), jsBundle);

  const hashedCss = await httpGet(base, '/assets/vendor_react-Xy9_z0-A.css');
  assert.equal(hashedCss.status, 200);
  assert.equal(hashedCss.headers['cache-control'], 'public, max-age=31536000, immutable');
  assert.equal(hashedCss.headers['content-type'], 'text/css; charset=utf-8');

  const unhashedJs = await httpGet(base, '/assets/plain.js');
  assert.equal(unhashedJs.status, 200);
  assert.equal(unhashedJs.headers['cache-control'], 'no-cache');

  // HEAD returns headers with empty body.
  const head = await httpGet(base, '/assets/index-Ab12Cd34.js', {}, 'HEAD');
  assert.equal(head.status, 200);
  assert.equal(head.headers['cache-control'], 'public, max-age=31536000, immutable');
  assert.equal(head.body.length, 0);
});

test('index.html, SPA fallback, and fonts support ETag and If-None-Match 304', async (t) => {
  const html = `<!doctype html><html><body>${'herdr '.repeat(300)}</body></html>`;
  const fontBytes = Buffer.alloc(4_096, 0x57);
  const { base } = await startStaticRelay(t, {
    'index.html': html,
    'fonts/face.woff2': fontBytes,
  });

  // Direct root + /admin + SPA fallback all return no-cache + matching ETag.
  const root = await httpGet(base, '/');
  assert.equal(root.status, 200);
  assert.equal(root.headers['cache-control'], 'no-cache');
  const htmlEtag = root.headers.etag;
  assert.ok(htmlEtag, 'index.html carries ETag');

  const spa = await httpGet(base, '/some/spa/route');
  assert.equal(spa.status, 200);
  assert.equal(spa.headers['cache-control'], 'no-cache');
  assert.equal(spa.headers.etag, htmlEtag);
  assert.equal(spa.body.toString('utf8'), html);

  // Matching If-None-Match (weak, strong form, list, wildcard) yields 304 with empty body.
  const strongForm = htmlEtag.replace(/^W\//, '');
  for (const headerValue of [htmlEtag, strongForm, `"other", ${htmlEtag}`, '*']) {
    const notModified = await httpGet(base, '/', { 'If-None-Match': headerValue });
    assert.equal(notModified.status, 304, `304 for If-None-Match: ${headerValue}`);
    assert.equal(notModified.body.length, 0);
    assert.equal(notModified.headers.etag, htmlEtag);
    assert.equal(notModified.headers['cache-control'], 'no-cache');
    assert.match(notModified.headers.vary || '', /Accept-Encoding/i);
  }

  // SPA fallback 304 as well.
  const spa304 = await httpGet(base, '/admin', { 'If-None-Match': htmlEtag });
  assert.equal(spa304.status, 304);
  assert.equal(spa304.body.length, 0);

  // Stale ETag gets fresh 200.
  const stale = await httpGet(base, '/', { 'If-None-Match': 'W/"stale-etag"' });
  assert.equal(stale.status, 200);
  assert.equal(stale.body.toString('utf8'), html);

  // Fonts keep 7-day cache and support ETag/304 without compression.
  const font = await httpGet(base, '/fonts/face.woff2', { 'Accept-Encoding': 'br, gzip' });
  assert.equal(font.status, 200);
  assert.equal(font.headers['cache-control'], 'public, max-age=604800');
  assert.equal(font.headers['content-encoding'], undefined, 'woff2 is never re-compressed');
  assert.equal(font.headers.vary, undefined, 'incompressible binary omits Vary: Accept-Encoding');
  assert.ok(font.headers.etag, 'font includes ETag');
  assert.deepEqual(font.body, fontBytes);

  const font304 = await httpGet(base, '/fonts/face.woff2', {
    'If-None-Match': font.headers.etag,
  });
  assert.equal(font304.status, 304);
  assert.equal(font304.body.length, 0);
  assert.equal(font304.headers['cache-control'], 'public, max-age=604800');
});

test('negotiates br > gzip with Vary: Accept-Encoding for compressible static assets >= 1024 bytes', async (t) => {
  const largeJs = `export const msg = ${JSON.stringify('repeat-text-'.repeat(400))};\n`;
  const largeSvg = `<svg xmlns="http://www.w3.org/2000/svg">${'<rect width="1" height="1"/>'.repeat(100)}</svg>`;
  const largeJson = JSON.stringify({ items: Array.from({ length: 120 }, (_, i) => `item-${i}`) });
  const smallJs = 'console.log("tiny");';
  const largePng = Buffer.alloc(4_096, 0x89);

  const { base } = await startStaticRelay(
    t,
    {
      'index.html': '<!doctype html>',
      'assets/app-123456ab.js': largeJs,
      'assets/icon-abcdef12.svg': largeSvg,
      'manifest.json': largeJson,
      'assets/tiny-123456ab.js': smallJs,
      'logo.png': largePng,
    },
    { allowedOrigins: ['https://console.example'] },
  );

  // Prefer br when both br and gzip are accepted.
  const brRes = await httpGet(base, '/assets/app-123456ab.js', {
    'Accept-Encoding': 'gzip, deflate, br',
  });
  assert.equal(brRes.status, 200);
  assert.equal(brRes.headers['content-encoding'], 'br');
  assert.equal(brRes.headers.vary, 'Accept-Encoding');
  assert.ok(brRes.body.length < Buffer.byteLength(largeJs));
  assert.equal(zlib.brotliDecompressSync(brRes.body).toString('utf8'), largeJs);

  // Gzip when br is absent or rejected via q=0.
  const gzipRes = await httpGet(base, '/assets/icon-abcdef12.svg', {
    'Accept-Encoding': 'gzip, deflate',
  });
  assert.equal(gzipRes.status, 200);
  assert.equal(gzipRes.headers['content-encoding'], 'gzip');
  assert.equal(gzipRes.headers.vary, 'Accept-Encoding');
  assert.equal(zlib.gunzipSync(gzipRes.body).toString('utf8'), largeSvg);

  const qZeroBr = await httpGet(base, '/manifest.json', {
    'Accept-Encoding': 'br;q=0, gzip;q=0.8',
  });
  assert.equal(qZeroBr.status, 200);
  assert.equal(qZeroBr.headers['content-encoding'], 'gzip');
  assert.equal(zlib.gunzipSync(qZeroBr.body).toString('utf8'), largeJson);

  // Identity (no Accept-Encoding) sends raw bytes while keeping Vary: Accept-Encoding.
  const identityRes = await httpGet(base, '/assets/app-123456ab.js');
  assert.equal(identityRes.status, 200);
  assert.equal(identityRes.headers['content-encoding'], undefined);
  assert.equal(identityRes.headers.vary, 'Accept-Encoding');
  assert.equal(identityRes.body.toString('utf8'), largeJs);

  // Small file (< 1024 bytes) skips compression and Vary: Accept-Encoding.
  const tinyRes = await httpGet(base, '/assets/tiny-123456ab.js', {
    'Accept-Encoding': 'br, gzip',
  });
  assert.equal(tinyRes.status, 200);
  assert.equal(tinyRes.headers['content-encoding'], undefined);
  assert.equal(tinyRes.headers.vary, undefined);
  assert.equal(tinyRes.body.toString('utf8'), smallJs);

  // Non-compressible MIME (.png) skips compression and Vary: Accept-Encoding.
  const pngRes = await httpGet(base, '/logo.png', { 'Accept-Encoding': 'br, gzip' });
  assert.equal(pngRes.status, 200);
  assert.equal(pngRes.headers['content-encoding'], undefined);
  assert.equal(pngRes.headers.vary, undefined);
  assert.deepEqual(pngRes.body, largePng);

  // CORS Origin preserves both Origin and Accept-Encoding in Vary.
  const corsRes = await httpGet(base, '/assets/app-123456ab.js', {
    Origin: 'https://console.example',
    'Accept-Encoding': 'br',
  });
  assert.equal(corsRes.status, 200);
  assert.equal(corsRes.headers['access-control-allow-origin'], 'https://console.example');
  assert.match(corsRes.headers.vary || '', /\bOrigin\b/i);
  assert.match(corsRes.headers.vary || '', /\bAccept-Encoding\b/i);
});

test('compressed cache serves repeat requests and invalidates when file mtime/size changes', async (t) => {
  const v1 = `const version = 1; // ${'a'.repeat(2_000)}\n`;
  const v2 = `const version = 2; // ${'b'.repeat(2_500)}\n`;
  const { base, publicDir } = await startStaticRelay(t, {
    'index.html': '<!doctype html>',
    'assets/bundle-11223344.js': v1,
  });

  const first = await httpGet(base, '/assets/bundle-11223344.js', { 'Accept-Encoding': 'br' });
  const second = await httpGet(base, '/assets/bundle-11223344.js', { 'Accept-Encoding': 'br' });
  assert.equal(first.headers['content-encoding'], 'br');
  assert.equal(second.headers['content-encoding'], 'br');
  assert.deepEqual(second.body, first.body);
  assert.equal(zlib.brotliDecompressSync(second.body).toString('utf8'), v1);

  // Update file content and advance mtime so cache key and ETag both change.
  const filePath = path.join(publicDir, 'assets/bundle-11223344.js');
  fs.writeFileSync(filePath, v2);
  const future = new Date(Date.now() + 5_000);
  fs.utimesSync(filePath, future, future);

  const third = await httpGet(base, '/assets/bundle-11223344.js', {
    'Accept-Encoding': 'br',
    'If-None-Match': first.headers.etag,
  });
  assert.equal(third.status, 200, 'old ETag no longer matches updated file');
  assert.notEqual(third.headers.etag, first.headers.etag);
  assert.equal(third.headers['content-encoding'], 'br');
  assert.equal(zlib.brotliDecompressSync(third.body).toString('utf8'), v2);
});

test('API JSON responses keep Cache-Control: no-store and are never cached or encoded', async (t) => {
  const { base } = await startStaticRelay(t, {
    'index.html': '<!doctype html>',
  });

  for (const apiPath of ['/healthz', '/api/info', '/api/does-not-exist']) {
    const res = await httpGet(base, apiPath, { 'Accept-Encoding': 'br, gzip' });
    assert.equal(res.headers['cache-control'], 'no-store', `${apiPath} stays no-store`);
    assert.equal(res.headers['content-encoding'], undefined, `${apiPath} is uncompressed JSON`);
    assert.equal(res.headers.etag, undefined, `${apiPath} omits static ETag`);
  }
});
