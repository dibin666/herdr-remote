import { test } from 'vitest';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { HostFiles } from '../src/connector/host-files.js';
import { P2pClientDispatcher } from '../src/connector/p2p-client-dispatch.js';
import { P2P_DIRECT_HOST_TYPES } from '../src/connector/p2p-loader.js';
import {
  FS_DOWNLOAD_CHUNK_BYTES,
  FS_DOWNLOAD_MAX_BYTES,
  FS_UPLOAD_CHUNK_BYTES,
  FS_UPLOAD_MAX_BYTES,
} from 'herdr-remote-relay/protocol';
import { tempDir } from './helpers.js';

function makeFiles(directory, overrides = {}) {
  const sent = [];
  const files = new HostFiles(
    {
      socketPath: path.join(directory, 'herdr.sock'),
      fallbackCwd: directory,
      downloadsDir: path.join(directory, 'downloads'),
      requestHerdr: overrides.requestHerdr || (() => Promise.resolve({ pane: null })),
      ...overrides,
    },
    (payload) => sent.push(payload),
  );
  return { files, sent };
}

/** The entries of a parsed zip archive: name → uncompressed bytes. */
function unzip(archive) {
  const entries = new Map();
  let offset = 0;
  for (;;) {
    const signature = archive.readUInt32LE(offset);
    if (signature !== 0x04034b50) break;
    const method = archive.readUInt16LE(offset + 8);
    const crc = archive.readUInt32LE(offset + 14);
    const compressed = archive.readUInt32LE(offset + 18);
    const nameLength = archive.readUInt16LE(offset + 26);
    const extraLength = archive.readUInt16LE(offset + 28);
    const name = archive.toString('utf8', offset + 30, offset + 30 + nameLength);
    const start = offset + 30 + nameLength + extraLength;
    const payload = archive.subarray(start, start + compressed);
    const data = method === 8 ? zlib.inflateRawSync(payload) : method === 0 ? payload : null;
    assert.ok(data !== null, `unknown zip method ${method}`);
    assert.equal(zlib.crc32(data) >>> 0, crc, `CRC-32 matches for ${name}`);
    entries.set(name, data);
    offset = start + compressed;
  }
  assert.equal(archive.readUInt32LE(offset), 0x02014b50, 'central directory follows entries');
  return entries;
}

/** Local header compression method per entry name (0 = STORE, 8 = DEFLATE). */
function zipMethods(archive) {
  const methods = new Map();
  let offset = 0;
  for (;;) {
    if (archive.readUInt32LE(offset) !== 0x04034b50) break;
    const method = archive.readUInt16LE(offset + 8);
    const compressed = archive.readUInt32LE(offset + 18);
    const nameLength = archive.readUInt16LE(offset + 26);
    const extraLength = archive.readUInt16LE(offset + 28);
    const name = archive.toString('utf8', offset + 30, offset + 30 + nameLength);
    methods.set(name, method);
    offset = offset + 30 + nameLength + extraLength + compressed;
  }
  return methods;
}

test('list answers the pane directory entries with file and dir kinds', async (t) => {
  const directory = tempDir(t, 'host-files-list-');
  const cwd = path.join(directory, 'workdir');
  fs.mkdirSync(path.join(cwd, 'subdir'), { recursive: true });
  fs.writeFileSync(path.join(cwd, 'a.txt'), 'hello');
  fs.writeFileSync(path.join(cwd, 'b.bin'), Buffer.alloc(10));
  fs.symlinkSync('a.txt', path.join(cwd, 'link'));

  const { files, sent } = makeFiles(directory, {
    requestHerdr: () => Promise.resolve({ pane: { foreground_cwd: cwd, cwd } }),
  });
  await files.list('stream-1', 'req-1');

  assert.equal(sent.length, 1);
  const message = sent[0];
  assert.equal(message.type, 'fs_list_response');
  assert.equal(message.clientId, 'stream-1');
  assert.equal(message.requestId, 'req-1');
  assert.equal(message.cwd, cwd);
  const byName = Object.fromEntries(message.entries.map((entry) => [entry.name, entry]));
  assert.deepEqual(
    Object.keys(byName).sort(),
    ['a.txt', 'b.bin', 'subdir'],
    'symlinks are not listed',
  );
  assert.equal(byName['a.txt'].kind, 'file');
  assert.equal(byName['a.txt'].size, 5);
  assert.equal(byName.subdir.kind, 'dir');
});

test('list falls back to the session cwd when Herdr cannot answer', async (t) => {
  const directory = tempDir(t, 'host-files-fallback-');
  const { files, sent } = makeFiles(directory, {
    requestHerdr: () => Promise.reject(new Error('socket refused')),
  });
  await files.list('stream-1', 'req-1');
  assert.equal(sent[0].type, 'fs_list_response');
  assert.equal(sent[0].cwd, directory);
});

test('a missing directory answers fs_list_failed with the request id', async (t) => {
  const directory = tempDir(t, 'host-files-error-');
  const { files, sent } = makeFiles(directory, {
    fallbackCwd: path.join(directory, 'gone'),
  });
  await files.list('stream-1', 'req-9');
  assert.equal(sent[0].type, 'error');
  assert.equal(sent[0].code, 'fs_list_failed');
  assert.equal(sent[0].requestId, 'req-9');
});

test('one file downloads as itself, a slice at a time', async (t) => {
  const directory = tempDir(t, 'host-files-single-');
  const payload = Buffer.alloc(FS_DOWNLOAD_CHUNK_BYTES + 123, 0x61);
  fs.writeFileSync(path.join(directory, 'big.bin'), payload);

  const { files, sent } = makeFiles(directory);
  await files.list('stream-1', 'list-1');
  await files.download('stream-1', 'dl-1', ['big.bin']);

  const ready = sent.find((m) => m.type === 'fs_download_ready');
  assert.equal(ready.requestId, 'dl-1');
  assert.equal(ready.name, 'big.bin');
  assert.equal(ready.size, payload.length);
  assert.equal(ready.totalChunks, 2);

  files.sendChunk('stream-1', 'dl-1', 0);
  files.sendChunk('stream-1', 'dl-1', 1);
  const chunks = sent.filter((m) => m.type === 'fs_download_chunk');
  assert.equal(chunks.length, 2);
  const received = Buffer.concat(chunks.map((m) => Buffer.from(m.dataBase64, 'base64')));
  assert.deepEqual(received, payload);
  // The transfer is done: its fd and registration are gone.
  assert.equal(files.transfers.size, 0);
});

test('several names arrive as a zip with every file inside', async (t) => {
  const directory = tempDir(t, 'host-files-zip-');
  fs.mkdirSync(path.join(directory, 'sub'));
  fs.writeFileSync(path.join(directory, 'one.txt'), 'first');
  fs.writeFileSync(path.join(directory, 'two.txt'), 'second');
  fs.writeFileSync(path.join(directory, 'sub', 'three.txt'), 'third');

  const { files, sent } = makeFiles(directory);
  await files.list('stream-1', 'list-1');
  await files.download('stream-1', 'dl-1', ['one.txt', 'two.txt', 'sub']);

  const ready = sent.find((m) => m.type === 'fs_download_ready');
  assert.equal(ready.requestId, 'dl-1');
  assert.ok(ready.name.endsWith('.zip'), `zip name, got ${ready.name}`);

  const parts = [];
  for (let index = 0; index < ready.totalChunks; index++) {
    files.sendChunk('stream-1', 'dl-1', index);
  }
  for (const message of sent.filter((m) => m.type === 'fs_download_chunk')) {
    parts.push(Buffer.from(message.dataBase64, 'base64'));
  }
  const entries = unzip(Buffer.concat(parts));
  assert.equal(entries.get('one.txt').toString(), 'first');
  assert.equal(entries.get('two.txt').toString(), 'second');
  assert.equal(entries.get('sub/three.txt').toString(), 'third');
  // The staged zip was cleaned up once the last slice went out.
  assert.equal(fs.readdirSync(path.join(directory, 'downloads')).length, 0);
});

test('a name outside the listing is refused, paths included', async (t) => {
  const directory = tempDir(t, 'host-files-traversal-');
  fs.writeFileSync(path.join(directory, 'ok.txt'), 'ok');
  const { files, sent } = makeFiles(directory);
  await files.list('stream-1', 'list-1');

  for (const name of ['../secret', 'ok.txt/../../secret', 'not-listed.txt']) {
    const before = sent.length;
    await files.download('stream-1', `dl-${name}`, [name]);
    const error = sent.slice(before).find((m) => m.type === 'error');
    assert.ok(error, `rejected ${name}`);
    assert.equal(error.code === 'fs_not_found' || error.code === 'fs_download_failed', true);
  }
  assert.equal(sent.filter((m) => m.type === 'fs_download_ready').length, 0);
});

test('downloading before any listing fails instead of reading a path', async (t) => {
  const directory = tempDir(t, 'host-files-nolist-');
  const { files, sent } = makeFiles(directory);
  await files.download('stream-1', 'dl-1', ['anything']);
  assert.equal(sent[0].type, 'error');
  assert.equal(sent[0].code, 'fs_download_failed');
  assert.equal(sent[0].requestId, 'dl-1');
});

test('an empty file still transfers, as one empty slice', async (t) => {
  const directory = tempDir(t, 'host-files-empty-');
  fs.writeFileSync(path.join(directory, 'empty.txt'), '');
  const { files, sent } = makeFiles(directory);
  await files.list('stream-1', 'list-1');
  await files.download('stream-1', 'dl-1', ['empty.txt']);
  const ready = sent.find((m) => m.type === 'fs_download_ready');
  assert.equal(ready.size, 0);
  assert.equal(ready.totalChunks, 1);
  files.sendChunk('stream-1', 'dl-1', 0);
  const chunk = sent.find((m) => m.type === 'fs_download_chunk');
  assert.equal(chunk.dataBase64, '');
});

test('dir steps into a listed subdirectory, back up, and re-reads', async (t) => {
  const directory = tempDir(t, 'host-files-nav-');
  const cwd = path.join(directory, 'workdir');
  fs.mkdirSync(path.join(cwd, 'sub', 'deep'), { recursive: true });
  fs.writeFileSync(path.join(cwd, 'sub', 'inside.txt'), 'in');
  const { files, sent } = makeFiles(directory, {
    requestHerdr: () => Promise.resolve({ pane: { foreground_cwd: cwd } }),
  });

  await files.list('stream-1', 'list-1');
  await files.list('stream-1', 'list-2', 'sub');
  const into = sent.find((m) => m.requestId === 'list-2');
  assert.equal(into.cwd, path.join(cwd, 'sub'));
  assert.deepEqual(into.entries.map((e) => e.name).sort(), ['deep', 'inside.txt']);

  await files.list('stream-1', 'list-3', '..');
  const up = sent.find((m) => m.requestId === 'list-3');
  assert.equal(up.cwd, cwd);

  await files.list('stream-1', 'list-4', '.');
  const again = sent.find((m) => m.requestId === 'list-4');
  assert.equal(again.cwd, cwd);
});

test('dir names outside the last listing are refused', async (t) => {
  const directory = tempDir(t, 'host-files-navrefuse-');
  fs.mkdirSync(path.join(directory, 'real'));
  fs.writeFileSync(path.join(directory, 'a.txt'), 'a');
  const { files, sent } = makeFiles(directory);
  await files.list('stream-1', 'list-1');

  for (const dir of ['a.txt', 'ghost', '../outside', '..\\up', '/abs']) {
    const before = sent.length;
    await files.list('stream-1', `nav-${dir}`, dir);
    const error = sent.slice(before).find((m) => m.type === 'error');
    assert.ok(error, `rejected dir ${dir}`);
    assert.equal(error.code, 'fs_not_found');
  }
  // No listing yet at all: navigation has nothing to stand on.
  const { files: fresh, sent: sent2 } = makeFiles(directory);
  await fresh.list('stream-9', 'nav-fresh', '..');
  assert.equal(sent2[0].type, 'error');
  assert.equal(sent2[0].code, 'fs_list_failed');
});

test('preview returns a listed file text, cut at the cap', async (t) => {
  const directory = tempDir(t, 'host-files-preview-');
  const text = 'hello world '.repeat(10);
  fs.writeFileSync(path.join(directory, 'a.txt'), text);
  const { files, sent } = makeFiles(directory);
  await files.list('stream-1', 'list-1');
  files.preview('stream-1', 'pv-1', 'a.txt');
  const message = sent.find((m) => m.requestId === 'pv-1');
  assert.equal(message.type, 'fs_preview_response');
  assert.equal(message.text, text);
  assert.equal(message.truncated, false);
  assert.equal(message.name, 'a.txt');
});

test('preview refuses binary bytes and unlisted names', async (t) => {
  const directory = tempDir(t, 'host-files-notext-');
  fs.writeFileSync(
    path.join(directory, 'bin.dat'),
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]),
  );
  fs.writeFileSync(path.join(directory, 'a.txt'), 'text');
  fs.mkdirSync(path.join(directory, 'sub'));
  const { files, sent } = makeFiles(directory);
  await files.list('stream-1', 'list-1');

  files.preview('stream-1', 'pv-bin', 'bin.dat');
  assert.equal(sent.find((m) => m.requestId === 'pv-bin').code, 'fs_not_text');

  for (const name of ['sub', 'ghost', '../x']) {
    const before = sent.length;
    files.preview('stream-1', `pv-${name}`, name);
    assert.equal(sent.slice(before)[0].code, 'fs_not_found', `rejected ${name}`);
  }
});

test('rename moves a listed entry and keeps the download whitelist true', async (t) => {
  const directory = tempDir(t, 'host-files-rename-');
  fs.writeFileSync(path.join(directory, 'old.txt'), 'data');
  const { files, sent } = makeFiles(directory);
  await files.list('stream-1', 'list-1');

  files.rename('stream-1', 'mv-1', 'old.txt', 'new.txt');
  assert.equal(sent.find((m) => m.requestId === 'mv-1').type, 'fs_mutation_done');
  assert.ok(fs.existsSync(path.join(directory, 'new.txt')));
  assert.ok(!fs.existsSync(path.join(directory, 'old.txt')));

  // The new name downloads; the old one is refused.
  await files.download('stream-1', 'dl-1', ['new.txt']);
  assert.equal(sent.find((m) => m.requestId === 'dl-1').type, 'fs_download_ready');
  const before = sent.length;
  await files.download('stream-1', 'dl-2', ['old.txt']);
  assert.equal(sent.slice(before).find((m) => m.type === 'error').code, 'fs_not_found');
});

test('rename onto an existing name is refused', async (t) => {
  const directory = tempDir(t, 'host-files-exists-');
  fs.writeFileSync(path.join(directory, 'a.txt'), 'a');
  fs.writeFileSync(path.join(directory, 'b.txt'), 'b');
  const { files, sent } = makeFiles(directory);
  await files.list('stream-1', 'list-1');

  files.rename('stream-1', 'mv-1', 'a.txt', 'b.txt');
  assert.equal(sent.find((m) => m.requestId === 'mv-1').code, 'fs_exists');
  assert.equal(fs.readFileSync(path.join(directory, 'b.txt'), 'utf8'), 'b');
});

test('delete removes a listed file, and a directory with everything inside', async (t) => {
  const directory = tempDir(t, 'host-files-delete-');
  fs.mkdirSync(path.join(directory, 'sub', 'deep'), { recursive: true });
  fs.writeFileSync(path.join(directory, 'sub', 'deep', 'x.txt'), 'x');
  fs.writeFileSync(path.join(directory, 'a.txt'), 'a');
  const { files, sent } = makeFiles(directory);
  await files.list('stream-1', 'list-1');

  files.remove('stream-1', 'rm-1', 'sub');
  assert.equal(sent.find((m) => m.requestId === 'rm-1').type, 'fs_mutation_done');
  assert.ok(!fs.existsSync(path.join(directory, 'sub')));

  files.remove('stream-1', 'rm-2', 'a.txt');
  assert.equal(sent.find((m) => m.requestId === 'rm-2').type, 'fs_mutation_done');
  assert.ok(!fs.existsSync(path.join(directory, 'a.txt')));

  const before = sent.length;
  await files.download('stream-1', 'dl-1', ['a.txt']);
  assert.equal(sent.slice(before).find((m) => m.type === 'error').code, 'fs_not_found');
});

test('mutations before any listing fail instead of touching a path', async (t) => {
  const directory = tempDir(t, 'host-files-nolist2-');
  const { files, sent } = makeFiles(directory);
  files.rename('stream-1', 'mv-1', 'a', 'b');
  files.remove('stream-1', 'rm-1', 'a');
  files.preview('stream-1', 'pv-1', 'a');
  assert.deepEqual(
    sent.map((m) => m.code),
    ['fs_not_found', 'fs_not_found', 'fs_not_found'],
  );
});

test('directory zip skips symlinks and applies STORE to .png/.zip and DEFLATE to text', async (t) => {
  const directory = tempDir(t, 'host-files-zip-methods-');
  const outside = tempDir(t, 'host-files-outside-');
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'must not be archived');
  const bundle = path.join(directory, 'bundle');
  fs.mkdirSync(bundle, { recursive: true });
  const repetitive = Buffer.alloc(8_192, 0x43);
  fs.writeFileSync(path.join(bundle, 'photo.png'), repetitive);
  fs.writeFileSync(path.join(bundle, 'inner.zip'), repetitive);
  fs.writeFileSync(path.join(bundle, 'notes.txt'), repetitive);
  fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(bundle, 'file-link.txt'));
  fs.symlinkSync(outside, path.join(bundle, 'dir-link'));

  const { files, sent } = makeFiles(directory);
  await files.list('stream-1', 'list-1');
  await files.download('stream-1', 'dl-1', ['bundle']);

  const ready = sent.find((m) => m.type === 'fs_download_ready');
  assert.ok(ready, 'download ready sent');
  const parts = [];
  for (let i = 0; i < ready.totalChunks; i++) {
    files.sendChunk('stream-1', 'dl-1', i);
  }
  for (const msg of sent.filter((m) => m.type === 'fs_download_chunk')) {
    parts.push(Buffer.from(msg.dataBase64, 'base64'));
  }
  const archive = Buffer.concat(parts);
  const entries = unzip(archive);
  const methods = zipMethods(archive);

  assert.equal(entries.has('bundle/file-link.txt'), false, 'file symlinks skipped');
  assert.equal(entries.has('bundle/dir-link/'), false, 'dir symlinks skipped');
  assert.equal(entries.has('bundle/dir-link/secret.txt'), false, 'symlink target skipped');
  assert.equal(methods.get('bundle/photo.png'), 0, '.png stored raw');
  assert.equal(methods.get('bundle/inner.zip'), 0, '.zip stored raw');
  assert.equal(methods.get('bundle/notes.txt'), 8, '.txt deflated');
  assert.deepEqual(entries.get('bundle/photo.png'), repetitive);
  assert.deepEqual(entries.get('bundle/notes.txt'), repetitive);
});

test('downloads exceeding 128 MiB fail with fs_too_large for both single file and zip', async (t) => {
  const directory = tempDir(t, 'host-files-oversized-');
  const hugeSingle = path.join(directory, 'huge.bin');
  fs.writeFileSync(hugeSingle, '');
  fs.truncateSync(hugeSingle, FS_DOWNLOAD_MAX_BYTES + 1);

  const half = Math.floor(FS_DOWNLOAD_MAX_BYTES / 2) + 1024;
  const partA = path.join(directory, 'part-a.bin');
  const partB = path.join(directory, 'part-b.bin');
  fs.writeFileSync(partA, '');
  fs.truncateSync(partA, half);
  fs.writeFileSync(partB, '');
  fs.truncateSync(partB, half);

  const { files, sent } = makeFiles(directory);
  await files.list('stream-1', 'list-1');

  await files.download('stream-1', 'dl-single', ['huge.bin']);
  const singleErr = sent.find((m) => m.requestId === 'dl-single');
  assert.equal(singleErr.type, 'error');
  assert.equal(singleErr.code, 'fs_too_large');

  await files.download('stream-1', 'dl-zip', ['part-a.bin', 'part-b.bin']);
  const zipErr = sent.find((m) => m.requestId === 'dl-zip');
  assert.equal(zipErr.type, 'error');
  assert.equal(zipErr.code, 'fs_too_large');
  assert.equal(
    fs.existsSync(path.join(directory, 'downloads'))
      ? fs.readdirSync(path.join(directory, 'downloads')).length
      : 0,
    0,
    'no temp zip left behind after fs_too_large',
  );
});

test('concurrent async list calls across streams resolve independently with sorted entries', async (t) => {
  const directory = tempDir(t, 'host-files-concurrent-');
  const dirA = path.join(directory, 'a');
  const dirB = path.join(directory, 'b');
  fs.mkdirSync(dirA);
  fs.mkdirSync(dirB);
  for (let i = 0; i < 80; i++) {
    fs.writeFileSync(path.join(dirA, `file-${String(i).padStart(3, '0')}.txt`), `a-${i}`);
  }
  fs.writeFileSync(path.join(dirB, 'only.txt'), 'b');

  let call = 0;
  const { files, sent } = makeFiles(directory, {
    requestHerdr: async () => ({ pane: { foreground_cwd: call++ === 0 ? dirA : dirB } }),
  });

  await Promise.all([files.list('stream-a', 'req-a'), files.list('stream-b', 'req-b')]);

  const resA = sent.find((m) => m.requestId === 'req-a');
  const resB = sent.find((m) => m.requestId === 'req-b');
  assert.equal(resA.type, 'fs_list_response');
  assert.equal(resA.clientId, 'stream-a');
  assert.equal(resA.cwd, dirA);
  assert.equal(resA.entries.length, 80);
  assert.equal(resA.entries[0].name, 'file-000.txt');
  assert.equal(resA.entries[79].name, 'file-079.txt');

  assert.equal(resB.type, 'fs_list_response');
  assert.equal(resB.clientId, 'stream-b');
  assert.equal(resB.cwd, dirB);
  assert.deepEqual(
    resB.entries.map((e) => e.name),
    ['only.txt'],
  );
});

test('list supports multi-level parent chains like ../..', async (t) => {
  const directory = tempDir(t, 'host-files-chain-');
  const deep = path.join(directory, 'a', 'b', 'c');
  fs.mkdirSync(deep, { recursive: true });
  const { files, sent } = makeFiles(directory, {
    requestHerdr: () => Promise.resolve({ pane: { foreground_cwd: deep } }),
  });

  await files.list('stream-1', 'l1');
  await files.list('stream-1', 'l2', '../..');
  const jumped = sent.find((m) => m.requestId === 'l2');
  assert.equal(jumped.type, 'fs_list_response');
  assert.equal(jumped.cwd, path.join(directory, 'a'));
});

test('mkdir creates a directory in the listed dir, updates whitelist, and rejects duplicates', async (t) => {
  const directory = tempDir(t, 'host-files-mkdir-');
  fs.writeFileSync(path.join(directory, 'existing.txt'), 'hi');
  const { files, sent } = makeFiles(directory);

  // Before listing: refused without touching disk.
  files.mkdir('stream-1', 'mk-0', 'early');
  assert.equal(sent.find((m) => m.requestId === 'mk-0').code, 'fs_mkdir_failed');
  assert.ok(!fs.existsSync(path.join(directory, 'early')));

  await files.list('stream-1', 'l1');
  files.mkdir('stream-1', 'mk-1', 'new-folder');
  assert.equal(sent.find((m) => m.requestId === 'mk-1').type, 'fs_mutation_done');
  assert.ok(fs.statSync(path.join(directory, 'new-folder')).isDirectory());

  // Whitelist updated: entering the freshly created folder works immediately.
  await files.list('stream-1', 'l2', 'new-folder');
  assert.equal(sent.find((m) => m.requestId === 'l2').cwd, path.join(directory, 'new-folder'));

  // Step back and verify duplicate / traversal rejections.
  await files.list('stream-1', 'l3', '..');
  files.mkdir('stream-1', 'mk-dup', 'new-folder');
  assert.equal(sent.find((m) => m.requestId === 'mk-dup').code, 'fs_exists');
  files.mkdir('stream-1', 'mk-file', 'existing.txt');
  assert.equal(sent.find((m) => m.requestId === 'mk-file').code, 'fs_exists');

  for (const bad of ['../escape', 'sub/dir', '.', '..']) {
    files.mkdir('stream-1', `mk-${bad}`, bad);
    assert.equal(sent.find((m) => m.requestId === `mk-${bad}`).code, 'fs_mkdir_failed');
  }
});

/** Feed every fs_upload_chunk_request emitted for `requestId` from `bytes`. */
function feedFsUpload(files, sent, streamId, requestId, bytes) {
  let answered = 0;
  for (;;) {
    const pulls = sent.filter(
      (m) => m.type === 'fs_upload_chunk_request' && m.requestId === requestId,
    );
    if (pulls.length <= answered) break;
    const pull = pulls[answered];
    const offset = pull.index * FS_UPLOAD_CHUNK_BYTES;
    const slice = bytes.subarray(offset, Math.min(bytes.length, offset + FS_UPLOAD_CHUNK_BYTES));
    files.handle(streamId, {
      type: 'fs_upload_chunk',
      requestId,
      index: pull.index,
      dataBase64: Buffer.from(slice).toString('base64'),
    });
    answered += 1;
  }
}

test('direct upload streams chunks into temp file, renames atomically, and updates whitelist', async (t) => {
  const directory = tempDir(t, 'host-files-upload-');
  const bytes = crypto.randomBytes(FS_UPLOAD_CHUNK_BYTES * 2 + 512);
  const { files, sent } = makeFiles(directory);
  await files.list('stream-1', 'l1');

  files.handle('stream-1', {
    type: 'fs_upload_begin',
    requestId: 'up-1',
    name: 'uploaded.bin',
    size: bytes.length,
  });

  // In-flight temp file is hidden from concurrent listings.
  await files.list('stream-1', 'l-mid', '.');
  const mid = sent.find((m) => m.requestId === 'l-mid');
  assert.deepEqual(mid.entries, []);

  feedFsUpload(files, sent, 'stream-1', 'up-1', bytes);
  assert.equal(
    sent.find((m) => m.requestId === 'up-1' && m.type === 'fs_mutation_done')?.type,
    'fs_mutation_done',
  );
  assert.deepEqual(fs.readFileSync(path.join(directory, 'uploaded.bin')), bytes);
  assert.deepEqual(fs.readdirSync(directory), ['uploaded.bin'], 'no temp files left behind');

  // Whitelist updated: file can be downloaded immediately without re-listing.
  await files.download('stream-1', 'dl-1', ['uploaded.bin']);
  assert.equal(sent.find((m) => m.requestId === 'dl-1').type, 'fs_download_ready');

  // 0-byte empty file uploads via one empty slice.
  files.handle('stream-1', {
    type: 'fs_upload_begin',
    requestId: 'up-empty',
    name: '.gitkeep',
    size: 0,
  });
  feedFsUpload(files, sent, 'stream-1', 'up-empty', Buffer.alloc(0));
  assert.equal(
    sent.find((m) => m.requestId === 'up-empty' && m.type === 'fs_mutation_done')?.type,
    'fs_mutation_done',
  );
  assert.equal(fs.statSync(path.join(directory, '.gitkeep')).size, 0);
});

test('direct upload refuses existing files by default, symlinks always, traversal, and oversized files', async (t) => {
  const directory = tempDir(t, 'host-files-upload-sec-');
  const outside = tempDir(t, 'host-files-outside-');
  const outsideFile = path.join(outside, 'secret.txt');
  fs.writeFileSync(outsideFile, 'untouched');
  fs.writeFileSync(path.join(directory, 'exist.txt'), 'original');
  fs.mkdirSync(path.join(directory, 'folder'));
  fs.symlinkSync(outsideFile, path.join(directory, 'link.txt'));
  fs.symlinkSync(path.join(outside, 'missing.txt'), path.join(directory, 'broken-link.txt'));

  const { files, sent } = makeFiles(directory);

  // Before listing: refused.
  files.handle('stream-1', {
    type: 'fs_upload_begin',
    requestId: 'u-nolist',
    name: 'a.txt',
    size: 1,
  });
  assert.equal(sent.find((m) => m.requestId === 'u-nolist').code, 'fs_upload_failed');

  await files.list('stream-1', 'l1');

  // Existing file refused without overwrite.
  files.handle('stream-1', {
    type: 'fs_upload_begin',
    requestId: 'u-exists',
    name: 'exist.txt',
    size: 3,
  });
  assert.equal(sent.find((m) => m.requestId === 'u-exists').code, 'fs_exists');
  assert.equal(fs.readFileSync(path.join(directory, 'exist.txt'), 'utf8'), 'original');

  // Existing file replaced when overwrite: true.
  files.handle('stream-1', {
    type: 'fs_upload_begin',
    requestId: 'u-over',
    name: 'exist.txt',
    size: 3,
    overwrite: true,
  });
  feedFsUpload(files, sent, 'stream-1', 'u-over', Buffer.from('new'));
  assert.equal(
    sent.find((m) => m.requestId === 'u-over' && m.type === 'fs_mutation_done')?.type,
    'fs_mutation_done',
  );
  assert.equal(fs.readFileSync(path.join(directory, 'exist.txt'), 'utf8'), 'new');

  // Directory refused even with overwrite: true.
  files.handle('stream-1', {
    type: 'fs_upload_begin',
    requestId: 'u-dir',
    name: 'folder',
    size: 3,
    overwrite: true,
  });
  assert.equal(sent.find((m) => m.requestId === 'u-dir').code, 'fs_exists');

  // Symlinks (live and broken) ALWAYS refused even with overwrite: true.
  for (const [id, name] of [
    ['u-link', 'link.txt'],
    ['u-broken', 'broken-link.txt'],
  ]) {
    files.handle('stream-1', {
      type: 'fs_upload_begin',
      requestId: id,
      name,
      size: 5,
      overwrite: true,
    });
    assert.equal(sent.find((m) => m.requestId === id).code, 'fs_upload_failed');
  }
  assert.equal(fs.readFileSync(outsideFile, 'utf8'), 'untouched');

  // Traversal & oversized rejected.
  files.handle('stream-1', {
    type: 'fs_upload_begin',
    requestId: 'u-trav',
    name: '../escape.txt',
    size: 2,
  });
  assert.equal(sent.find((m) => m.requestId === 'u-trav').code, 'fs_upload_failed');
  files.handle('stream-1', {
    type: 'fs_upload_begin',
    requestId: 'u-big',
    name: 'giant.bin',
    size: FS_UPLOAD_MAX_BYTES + 1,
  });
  assert.equal(sent.find((m) => m.requestId === 'u-big').code, 'fs_too_large');
});

test('direct upload cleans up partial temp files on corrupt slice, stream drop, and timeout', async (t) => {
  const directory = tempDir(t, 'host-files-upload-clean-');
  const { files, sent } = makeFiles(directory);
  await files.list('stream-1', 'l1');

  // 1. Corrupt slice aborts and removes temp file.
  files.handle('stream-1', {
    type: 'fs_upload_begin',
    requestId: 'u-bad',
    name: 'bad.bin',
    size: 100,
  });
  files.handle('stream-1', {
    type: 'fs_upload_chunk',
    requestId: 'u-bad',
    index: 0,
    dataBase64: Buffer.from('wrong-size').toString('base64'),
  });
  assert.equal(
    sent.find((m) => m.requestId === 'u-bad' && m.type === 'error')?.code,
    'fs_upload_corrupt',
  );
  assert.deepEqual(fs.readdirSync(directory), []);

  // 2. Disconnect (`drop`) removes partial temp file.
  files.handle('stream-1', {
    type: 'fs_upload_begin',
    requestId: 'u-drop',
    name: 'dropped.bin',
    size: FS_UPLOAD_CHUNK_BYTES * 2,
  });
  assert.equal(fs.readdirSync(directory).length, 1);
  files.drop('stream-1');
  assert.deepEqual(fs.readdirSync(directory), []);

  // 3. Timeout (`sweep`) aborts stalled upload and removes temp file.
  await files.list('stream-2', 'l2');
  files.handle('stream-2', {
    type: 'fs_upload_begin',
    requestId: 'u-stale',
    name: 'stale.bin',
    size: FS_UPLOAD_CHUNK_BYTES * 2,
  });
  assert.equal(fs.readdirSync(directory).length, 1);
  files.sweep(Date.now() + 11 * 60 * 1000);
  assert.equal(
    sent.find((m) => m.requestId === 'u-stale' && m.type === 'error')?.code,
    'fs_upload_failed',
  );
  assert.deepEqual(fs.readdirSync(directory), []);
});

test('P2P direct dispatcher routes fs_mkdir_request and fs_upload_* and routes pulls directly', async (t) => {
  const directory = tempDir(t, 'host-files-p2p-');
  const { files, sent } = makeFiles(directory);
  const dispatcher = new P2pClientDispatcher({
    sessions: { resize() {}, startHerdrFor() {} },
    font: { refresh() {}, sendChunk() {}, sendSubset() {} },
    files,
    pasteUploads: { handle() {} },
    tools: { resolveClipboardReadReply() {} },
    openAdminTab() {},
    runPaneAction() {},
    sendDirectJson() {},
  });

  assert.equal(P2P_DIRECT_HOST_TYPES.has('fs_upload_chunk_request'), true);

  await files.list('stream-p2p', 'l1');
  dispatcher.dispatch(
    'stream-p2p',
    JSON.stringify({ type: 'fs_mkdir_request', requestId: 'mk-p2p', name: 'direct-dir' }),
  );
  assert.equal(sent.find((m) => m.requestId === 'mk-p2p')?.type, 'fs_mutation_done');
  assert.ok(fs.statSync(path.join(directory, 'direct-dir')).isDirectory());

  const payload = Buffer.from('direct-upload-payload');
  dispatcher.dispatch(
    'stream-p2p',
    JSON.stringify({
      type: 'fs_upload_begin',
      requestId: 'up-p2p',
      name: 'direct.txt',
      size: payload.length,
    }),
  );
  const pull = sent.find((m) => m.type === 'fs_upload_chunk_request' && m.requestId === 'up-p2p');
  assert.ok(pull);
  dispatcher.dispatch(
    'stream-p2p',
    JSON.stringify({
      type: 'fs_upload_chunk',
      requestId: 'up-p2p',
      index: pull.index,
      dataBase64: payload.toString('base64'),
    }),
  );
  assert.equal(
    sent.find((m) => m.requestId === 'up-p2p' && m.type === 'fs_mutation_done')?.type,
    'fs_mutation_done',
  );
  assert.deepEqual(fs.readFileSync(path.join(directory, 'direct.txt')), payload);
});
