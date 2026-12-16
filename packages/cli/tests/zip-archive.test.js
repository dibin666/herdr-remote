import { test } from 'vitest';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { buildZipArchive, writeZipArchiveToFile } from '../src/zip-archive.js';
import { tempDir } from './helpers.js';

/**
 * Full zip inspector: validates local headers, CRC-32, central directory
 * records, and end-of-central-directory record, returning per-entry metadata.
 */
function inspectZip(archive) {
  const locals = new Map();
  let offset = 0;
  for (;;) {
    const signature = archive.readUInt32LE(offset);
    if (signature !== 0x04034b50) break;
    const flags = archive.readUInt16LE(offset + 6);
    assert.equal(flags & 0x0800, 0x0800, 'UTF-8 flag set on local header');
    const method = archive.readUInt16LE(offset + 8);
    const crc = archive.readUInt32LE(offset + 14);
    const compressedSize = archive.readUInt32LE(offset + 18);
    const uncompressedSize = archive.readUInt32LE(offset + 22);
    const nameLength = archive.readUInt16LE(offset + 26);
    const extraLength = archive.readUInt16LE(offset + 28);
    const name = archive.toString('utf8', offset + 30, offset + 30 + nameLength);
    const start = offset + 30 + nameLength + extraLength;
    const payload = archive.subarray(start, start + compressedSize);
    const data =
      method === 8 ? zlib.inflateRawSync(payload) : method === 0 ? Buffer.from(payload) : null;
    assert.ok(data !== null, `unsupported method ${method}`);
    assert.equal(data.length, uncompressedSize, `uncompressed size matches for ${name}`);
    assert.equal(zlib.crc32(data) >>> 0, crc, `CRC-32 matches for ${name}`);
    locals.set(name, {
      localOffset: offset,
      method,
      crc,
      compressedSize,
      uncompressedSize,
      data,
    });
    offset = start + compressedSize;
  }

  const centralStart = offset;
  let centralCount = 0;
  while (archive.readUInt32LE(offset) === 0x02014b50) {
    const method = archive.readUInt16LE(offset + 10);
    const crc = archive.readUInt32LE(offset + 16);
    const compressedSize = archive.readUInt32LE(offset + 20);
    const uncompressedSize = archive.readUInt32LE(offset + 24);
    const nameLength = archive.readUInt16LE(offset + 28);
    const extraLength = archive.readUInt16LE(offset + 30);
    const commentLength = archive.readUInt16LE(offset + 32);
    const localOffset = archive.readUInt32LE(offset + 42);
    const name = archive.toString('utf8', offset + 46, offset + 46 + nameLength);
    const local = locals.get(name);
    assert.ok(local, `central directory entry ${name} exists in local headers`);
    assert.equal(method, local.method, `central method matches local for ${name}`);
    assert.equal(crc, local.crc, `central CRC matches local for ${name}`);
    assert.equal(compressedSize, local.compressedSize);
    assert.equal(uncompressedSize, local.uncompressedSize);
    assert.equal(localOffset, local.localOffset);
    centralCount += 1;
    offset += 46 + nameLength + extraLength + commentLength;
  }

  const centralSize = offset - centralStart;
  assert.equal(archive.readUInt32LE(offset), 0x06054b50, 'end of central directory signature');
  assert.equal(archive.readUInt16LE(offset + 8), locals.size);
  assert.equal(archive.readUInt16LE(offset + 10), centralCount);
  assert.equal(archive.readUInt32LE(offset + 12), centralSize);
  assert.equal(archive.readUInt32LE(offset + 16), centralStart);
  assert.equal(offset + 22, archive.length, 'archive ends cleanly after EOCD');
  return locals;
}

test('writeZipArchiveToFile streams multi-chunk files, directories, UTF-8 names, and verifies CRCs', async (t) => {
  const dir = tempDir(t, 'zip-stream-');
  const textPayload = Buffer.from('Herdr remote streaming zip line.\n'.repeat(12_000), 'utf8');
  const emptyPath = path.join(dir, 'empty.txt');
  const textPath = path.join(dir, 'notes.txt');
  const utf8Path = path.join(dir, '中文-readme.md');
  fs.writeFileSync(emptyPath, '');
  fs.writeFileSync(textPath, textPayload);
  fs.writeFileSync(utf8Path, 'hello 世界 '.repeat(500));

  const outPath = path.join(dir, 'out.zip');
  const { size, entryCount } = await writeZipArchiveToFile(
    [
      { name: 'docs/', mtimeMs: Date.now() },
      { name: 'docs/notes.txt', filePath: textPath, mtimeMs: Date.now() },
      { name: 'docs/empty.txt', filePath: emptyPath, mtimeMs: Date.now() },
      { name: 'docs/中文-readme.md', filePath: utf8Path, mtimeMs: Date.now() },
    ],
    outPath,
  );

  const archive = fs.readFileSync(outPath);
  assert.equal(size, archive.length);
  assert.equal(entryCount, 4);
  const entries = inspectZip(archive);
  assert.equal(entries.get('docs/').data.length, 0);
  assert.equal(entries.get('docs/').method, 0);
  assert.deepEqual(entries.get('docs/notes.txt').data, textPayload);
  assert.equal(entries.get('docs/notes.txt').method, 8, 'compressible text uses DEFLATE');
  assert.ok(entries.get('docs/notes.txt').compressedSize < textPayload.length);
  assert.equal(entries.get('docs/empty.txt').data.length, 0);
  assert.equal(entries.get('docs/empty.txt').method, 0);
  assert.equal(entries.get('docs/中文-readme.md').data.toString('utf8'), 'hello 世界 '.repeat(500));
  assert.equal(entries.get('docs/中文-readme.md').method, 8);
});

test('writeZipArchiveToFile uses STORE without deflating already-compressed extensions', async (t) => {
  const dir = tempDir(t, 'zip-store-ext-');
  // Highly repetitive payload: if deflate ran, it would shrink from 20 KiB to < 100 bytes.
  const repetitive = Buffer.alloc(20_000, 0x41);
  const precompressedNames = [
    'photo.png',
    'PHOTO.JPG',
    'pic.jpeg',
    'img.webp',
    'anim.gif',
    'nested.zip',
    'data.gz',
    'arc.bz2',
    'arc.xz',
    'arc.zst',
    'arc.7z',
    'video.mp4',
    'clip.mkv',
    'clip.webm',
    'song.mp3',
    'tone.aac',
    'voice.ogg',
    'font.woff',
    'font.woff2',
    'doc.pdf',
    'bundle.br',
  ];
  const entries = precompressedNames.map((name) => {
    const filePath = path.join(dir, name);
    fs.writeFileSync(filePath, repetitive);
    return { name, filePath, mtimeMs: Date.now() };
  });
  const textPath = path.join(dir, 'plain.txt');
  fs.writeFileSync(textPath, repetitive);
  entries.push({ name: 'plain.txt', filePath: textPath, mtimeMs: Date.now() });

  const outPath = path.join(dir, 'mixed.zip');
  await writeZipArchiveToFile(entries, outPath);
  const parsed = inspectZip(fs.readFileSync(outPath));

  for (const name of precompressedNames) {
    const item = parsed.get(name);
    assert.equal(item.method, 0, `${name} must use STORE without deflating`);
    assert.equal(item.compressedSize, repetitive.length);
    assert.deepEqual(item.data, repetitive);
  }
  const plain = parsed.get('plain.txt');
  assert.equal(plain.method, 8, 'plain.txt must use DEFLATE');
  assert.ok(plain.compressedSize < repetitive.length / 10);
});

test('writeZipArchiveToFile falls back to STORE when deflate does not shrink an entry', async (t) => {
  const dir = tempDir(t, 'zip-incompressible-');
  const randomData = crypto.randomBytes(128 * 1024);
  const tinyData = Buffer.from('ok');
  const binPath = path.join(dir, 'random.bin');
  const tinyPath = path.join(dir, 'tiny.txt');
  fs.writeFileSync(binPath, randomData);
  fs.writeFileSync(tinyPath, tinyData);

  const outPath = path.join(dir, 'fallback.zip');
  await writeZipArchiveToFile(
    [
      { name: 'random.bin', filePath: binPath, mtimeMs: Date.now() },
      { name: 'tiny.txt', filePath: tinyPath, mtimeMs: Date.now() },
    ],
    outPath,
  );
  const parsed = inspectZip(fs.readFileSync(outPath));
  assert.equal(parsed.get('random.bin').method, 0);
  assert.deepEqual(parsed.get('random.bin').data, randomData);
  assert.equal(parsed.get('tiny.txt').method, 0);
  assert.deepEqual(parsed.get('tiny.txt').data, tinyData);
});

test('writeZipArchiveToFile enforces input/output limits and removes partial zip on failure', async (t) => {
  const dir = tempDir(t, 'zip-limits-');
  const bigPath = path.join(dir, 'big.txt');
  fs.writeFileSync(bigPath, Buffer.alloc(10_000, 0x62));

  const outInput = path.join(dir, 'too-big-input.zip');
  await assert.rejects(
    writeZipArchiveToFile([{ name: 'big.txt', filePath: bigPath, mtimeMs: Date.now() }], outInput, {
      maxInputBytes: 5_000,
    }),
    (error) => error.code === 'fs_too_large',
  );
  assert.equal(fs.existsSync(outInput), false, 'partial archive removed after input cap error');

  const pngPath = path.join(dir, 'big.png');
  fs.writeFileSync(pngPath, Buffer.alloc(4_000, 0x42));
  const outOutput = path.join(dir, 'too-big-output.zip');
  await assert.rejects(
    writeZipArchiveToFile(
      [{ name: 'big.png', filePath: pngPath, mtimeMs: Date.now() }],
      outOutput,
      {
        maxOutputBytes: 2_000,
      },
    ),
    (error) => error.code === 'fs_too_large',
  );
  assert.equal(fs.existsSync(outOutput), false, 'partial archive removed after output cap error');

  const outMissing = path.join(dir, 'missing.zip');
  await assert.rejects(
    writeZipArchiveToFile(
      [{ name: 'gone.txt', filePath: path.join(dir, 'gone.txt'), mtimeMs: Date.now() }],
      outMissing,
    ),
    (error) => error.code === 'fs_not_found',
  );
  assert.equal(fs.existsSync(outMissing), false, 'partial archive removed after missing file');
});

test('writeZipArchiveToFile yields to the event loop while compressing large input', async (t) => {
  const dir = tempDir(t, 'zip-async-');
  const filePath = path.join(dir, 'large.log');
  fs.writeFileSync(filePath, Buffer.from('log entry payload 0123456789\n'.repeat(100_000)));
  const outPath = path.join(dir, 'large.zip');

  let ticks = 0;
  const timer = setInterval(() => {
    ticks += 1;
  }, 1);
  try {
    await writeZipArchiveToFile([{ name: 'large.log', filePath, mtimeMs: Date.now() }], outPath);
  } finally {
    clearInterval(timer);
  }
  assert.ok(ticks > 0, 'event loop remained responsive during async zip compression');
  const parsed = inspectZip(fs.readFileSync(outPath));
  assert.equal(parsed.get('large.log').method, 8);
});

test('buildZipArchive stays backwards-compatible and applies STORE for compressed extensions', () => {
  const repetitive = Buffer.alloc(4_096, 0x7a);
  const archive = buildZipArchive([
    { name: 'dir/', data: Buffer.alloc(0), mtimeMs: Date.now() },
    { name: 'dir/image.png', data: repetitive, mtimeMs: Date.now() },
    { name: 'dir/archive.zip', data: repetitive, mtimeMs: Date.now() },
    { name: 'dir/text.txt', data: repetitive, mtimeMs: Date.now() },
  ]);
  const parsed = inspectZip(archive);
  assert.equal(parsed.get('dir/image.png').method, 0);
  assert.equal(parsed.get('dir/archive.zip').method, 0);
  assert.equal(parsed.get('dir/text.txt').method, 8);
  assert.deepEqual(parsed.get('dir/text.txt').data, repetitive);
});
