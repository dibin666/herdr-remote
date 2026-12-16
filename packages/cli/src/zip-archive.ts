// A zip file, built by hand.
//
// Multi-file downloads need one archive, and no dependency the package
// already carries writes zips. The format is small: a local header and the
// bytes per file, then a central directory and an end record. Entries with
// already-compressed formats are stored raw without running deflate; other
// files are deflated asynchronously in bounded chunks and fall back to STORE
// when deflate does not shrink them.

import type fs from 'node:fs';
import fsp from 'node:fs/promises';
import { Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { crc32, createDeflateRaw, deflateRawSync } from 'node:zlib';
import {
  buildCentralRecord,
  buildEndRecord,
  buildLocalHeader,
  dosTimeDate,
  type EntryRecordMeta,
  isPrecompressedExtension,
  LOCAL_HEADER_BYTES,
  METHOD_DEFLATE,
  METHOD_STORE,
} from './zip-format.js';

export interface ZipEntry {
  /** The path inside the archive, `/`-separated; directories end in `/`. */
  name: string;
  /** Empty for a directory entry. */
  data: Buffer;
  mtimeMs: number;
}

export interface ZipFileEntry {
  /** The path inside the archive, `/`-separated; directories end in `/`. */
  name: string;
  /** Absolute path on disk for regular files; omitted for directories. */
  filePath?: string;
  mtimeMs: number;
}

export interface WriteZipOptions {
  /** Reject if uncompressed input read across entries exceeds this cap. */
  maxInputBytes?: number;
  /** Reject if the resulting archive exceeds this cap. */
  maxOutputBytes?: number;
}

interface StreamBudget {
  totalInputBytes: number;
  maxInputBytes?: number;
  maxOutputBytes?: number;
}

/** Balanced deflate level: much faster than level 9 with similar ratio. */
const ZIP_DEFLATE_LEVEL = 4;
/** Streaming I/O chunk size per entry to keep memory strictly bounded. */
const ZIP_IO_CHUNK_BYTES = 64 * 1024;
/** Extra scratch margin while testing deflate before deciding STORE fallback. */
const DEFLATE_HEADROOM_MIN_BYTES = 64 * 1024;

function codedError(code: string, message: string): NodeJS.ErrnoException {
  return Object.assign(new Error(message), { code });
}

async function writeAll(handle: fsp.FileHandle, buffer: Buffer, position: number): Promise<void> {
  let offset = 0;
  while (offset < buffer.length) {
    const { bytesWritten } = await handle.write(
      buffer,
      offset,
      buffer.length - offset,
      position + offset,
    );
    if (bytesWritten <= 0) throw new Error('short write while building zip archive');
    offset += bytesWritten;
  }
}

async function readChunk(
  handle: fsp.FileHandle,
  buffer: Buffer,
  position: number,
  entryName: string,
): Promise<number> {
  try {
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
    return bytesRead;
  } catch {
    throw codedError('fs_not_found', `unreadable file: ${entryName}`);
  }
}

async function storeEntryToHandle(
  inHandle: fsp.FileHandle,
  outHandle: fsp.FileHandle,
  payloadOffset: number,
  entryName: string,
  budget: StreamBudget,
): Promise<{ crc: number; uncompressedSize: number; compressedSize: number }> {
  let crc = 0;
  let uncompressedSize = 0;
  const chunkBuf = Buffer.allocUnsafe(ZIP_IO_CHUNK_BYTES);
  for (;;) {
    const bytesRead = await readChunk(inHandle, chunkBuf, uncompressedSize, entryName);
    if (bytesRead === 0) break;
    const slice = chunkBuf.subarray(0, bytesRead);
    const writePos = payloadOffset + uncompressedSize;
    uncompressedSize += bytesRead;
    budget.totalInputBytes += bytesRead;
    if (budget.maxInputBytes !== undefined && budget.totalInputBytes > budget.maxInputBytes) {
      throw codedError('fs_too_large', `selection exceeds ${budget.maxInputBytes} bytes`);
    }
    if (budget.maxOutputBytes !== undefined && writePos + bytesRead > budget.maxOutputBytes) {
      throw codedError('fs_too_large', `archive exceeds ${budget.maxOutputBytes} bytes`);
    }
    crc = crc32(slice, crc);
    await writeAll(outHandle, slice, writePos);
  }
  return { crc: crc >>> 0, uncompressedSize, compressedSize: uncompressedSize };
}

async function deflateEntryToHandle(
  inHandle: fsp.FileHandle,
  outHandle: fsp.FileHandle,
  payloadOffset: number,
  entryName: string,
  budget: StreamBudget,
): Promise<{ crc: number; uncompressedSize: number; compressedSize: number }> {
  let crc = 0;
  let uncompressedSize = 0;
  let compressedSize = 0;
  // Allow slight temporary deflate expansion so incompressible files can still
  // fall back to STORE when raw bytes fit within maxOutputBytes.
  const deflateLimit =
    budget.maxOutputBytes !== undefined
      ? budget.maxOutputBytes +
        Math.max(DEFLATE_HEADROOM_MIN_BYTES, Math.ceil(budget.maxOutputBytes * 0.01))
      : undefined;

  async function* readSource(): AsyncGenerator<Buffer> {
    let pos = 0;
    for (;;) {
      const buf = Buffer.allocUnsafe(ZIP_IO_CHUNK_BYTES);
      const bytesRead = await readChunk(inHandle, buf, pos, entryName);
      if (bytesRead === 0) break;
      pos += bytesRead;
      const slice = bytesRead === buf.length ? buf : buf.subarray(0, bytesRead);
      uncompressedSize += bytesRead;
      budget.totalInputBytes += bytesRead;
      if (budget.maxInputBytes !== undefined && budget.totalInputBytes > budget.maxInputBytes) {
        throw codedError('fs_too_large', `selection exceeds ${budget.maxInputBytes} bytes`);
      }
      crc = crc32(slice, crc);
      yield slice;
    }
  }

  const sink = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      const nextPos = payloadOffset + compressedSize;
      if (deflateLimit !== undefined && nextPos + chunk.length > deflateLimit) {
        callback(codedError('fs_too_large', `archive exceeds ${budget.maxOutputBytes} bytes`));
        return;
      }
      writeAll(outHandle, chunk, nextPos)
        .then(() => {
          compressedSize += chunk.length;
          callback();
        })
        .catch(callback);
    },
  });

  await pipeline(readSource, createDeflateRaw({ level: ZIP_DEFLATE_LEVEL }), sink);
  return { crc: crc >>> 0, uncompressedSize, compressedSize };
}

async function writeFileEntry(
  entry: ZipFileEntry,
  outHandle: fsp.FileHandle,
  payloadOffset: number,
  budget: StreamBudget,
): Promise<{ method: number; crc: number; uncompressedSize: number; compressedSize: number }> {
  if (!entry.filePath) {
    return { method: METHOD_STORE, crc: 0, uncompressedSize: 0, compressedSize: 0 };
  }
  let inHandle: fsp.FileHandle;
  let stat: fs.Stats;
  try {
    inHandle = await fsp.open(entry.filePath, 'r');
    try {
      stat = await inHandle.stat();
      if (!stat.isFile()) throw new Error('not a file');
    } catch (error) {
      await inHandle.close().catch(() => {
        // Best-effort close on an unusable handle.
      });
      throw error;
    }
  } catch {
    throw codedError('fs_not_found', `unreadable file: ${entry.name}`);
  }

  try {
    if (stat.size === 0) {
      return { method: METHOD_STORE, crc: 0, uncompressedSize: 0, compressedSize: 0 };
    }
    if (isPrecompressedExtension(entry.name)) {
      const stored = await storeEntryToHandle(
        inHandle,
        outHandle,
        payloadOffset,
        entry.name,
        budget,
      );
      return { method: METHOD_STORE, ...stored };
    }
    const deflated = await deflateEntryToHandle(
      inHandle,
      outHandle,
      payloadOffset,
      entry.name,
      budget,
    );
    if (deflated.uncompressedSize === 0) {
      await outHandle.truncate(payloadOffset);
      return { method: METHOD_STORE, crc: 0, uncompressedSize: 0, compressedSize: 0 };
    }
    if (deflated.compressedSize >= deflated.uncompressedSize) {
      await outHandle.truncate(payloadOffset);
      budget.totalInputBytes -= deflated.uncompressedSize;
      const stored = await storeEntryToHandle(
        inHandle,
        outHandle,
        payloadOffset,
        entry.name,
        budget,
      );
      return { method: METHOD_STORE, ...stored };
    }
    if (
      budget.maxOutputBytes !== undefined &&
      payloadOffset + deflated.compressedSize > budget.maxOutputBytes
    ) {
      throw codedError('fs_too_large', `archive exceeds ${budget.maxOutputBytes} bytes`);
    }
    return { method: METHOD_DEFLATE, ...deflated };
  } finally {
    await inHandle.close().catch(() => {
      // Best-effort close after streaming the source entry.
    });
  }
}

/**
 * Streams `entries` from disk straight into a zip file at `outputPath` using
 * async I/O and libuv deflate, keeping memory bounded regardless of archive size.
 */
export async function writeZipArchiveToFile(
  entries: ZipFileEntry[],
  outputPath: string,
  options: WriteZipOptions = {},
): Promise<{ size: number; entryCount: number }> {
  if (entries.length > 0xffff) throw new Error('too many files for a zip archive');
  const budget: StreamBudget = {
    totalInputBytes: 0,
    maxInputBytes: options.maxInputBytes,
    maxOutputBytes: options.maxOutputBytes,
  };
  const central: Buffer[] = [];
  let offset = 0;

  const outHandle = await fsp.open(outputPath, 'w', 0o600);
  let closed = false;
  const closeOut = async () => {
    if (closed) return;
    closed = true;
    await outHandle.close().catch(() => {
      // Best-effort close on an already-ended handle.
    });
  };

  try {
    for (const entry of entries) {
      const nameBuf = Buffer.from(entry.name, 'utf8');
      const isDir = entry.name.endsWith('/');
      const { time, date } = dosTimeDate(entry.mtimeMs);
      const headerOffset = offset;
      const payloadOffset = headerOffset + LOCAL_HEADER_BYTES + nameBuf.length;

      if (budget.maxOutputBytes !== undefined && payloadOffset > budget.maxOutputBytes) {
        throw codedError('fs_too_large', `archive exceeds ${budget.maxOutputBytes} bytes`);
      }

      // Reserve the local header slot, stream payload, then patch exact sizes and CRC.
      await writeAll(
        outHandle,
        buildLocalHeader({
          method: METHOD_STORE,
          time,
          date,
          crc: 0,
          compressedSize: 0,
          uncompressedSize: 0,
          nameLength: nameBuf.length,
        }),
        headerOffset,
      );
      await writeAll(outHandle, nameBuf, headerOffset + LOCAL_HEADER_BYTES);

      const written = isDir
        ? { method: METHOD_STORE, crc: 0, uncompressedSize: 0, compressedSize: 0 }
        : await writeFileEntry(entry, outHandle, payloadOffset, budget);

      const meta: EntryRecordMeta = {
        method: written.method,
        time,
        date,
        crc: written.crc,
        compressedSize: written.compressedSize,
        uncompressedSize: written.uncompressedSize,
        nameLength: nameBuf.length,
      };
      await writeAll(outHandle, buildLocalHeader(meta), headerOffset);
      central.push(buildCentralRecord(meta, isDir, headerOffset), nameBuf);
      offset = payloadOffset + written.compressedSize;
    }

    const centralOffset = offset;
    let centralSize = 0;
    for (const part of central) {
      if (budget.maxOutputBytes !== undefined && offset + part.length > budget.maxOutputBytes) {
        throw codedError('fs_too_large', `archive exceeds ${budget.maxOutputBytes} bytes`);
      }
      await writeAll(outHandle, part, offset);
      offset += part.length;
      centralSize += part.length;
    }

    const endRecord = buildEndRecord(entries.length, centralSize, centralOffset);
    if (budget.maxOutputBytes !== undefined && offset + endRecord.length > budget.maxOutputBytes) {
      throw codedError('fs_too_large', `archive exceeds ${budget.maxOutputBytes} bytes`);
    }
    await writeAll(outHandle, endRecord, offset);
    return { size: offset + endRecord.length, entryCount: entries.length };
  } catch (error) {
    await closeOut();
    await fsp.rm(outputPath, { force: true }).catch(() => {
      // Stale zips are also swept on connector startup.
    });
    throw error;
  } finally {
    await closeOut();
  }
}

/** The whole archive as one buffer, kept for small in-memory callers and tests. */
export function buildZipArchive(entries: ZipEntry[]): Buffer {
  if (entries.length > 0xffff) throw new Error('too many files for a zip archive');
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const isDir = entry.name.endsWith('/');
    const data = isDir ? Buffer.alloc(0) : entry.data;
    let method = METHOD_STORE;
    let payload = data;
    if (data.length > 0 && !isPrecompressedExtension(entry.name)) {
      const deflated = deflateRawSync(data, { level: ZIP_DEFLATE_LEVEL });
      if (deflated.length < data.length) {
        payload = deflated;
        method = METHOD_DEFLATE;
      }
    }
    const { time, date } = dosTimeDate(entry.mtimeMs);
    const meta: EntryRecordMeta = {
      method,
      time,
      date,
      crc: crc32(data) >>> 0,
      compressedSize: payload.length,
      uncompressedSize: data.length,
      nameLength: name.length,
    };
    const header = buildLocalHeader(meta);
    local.push(header, name, payload);
    central.push(buildCentralRecord(meta, isDir, offset), name);
    offset += header.length + name.length + payload.length;
  }

  const centralSize = central.reduce((sum, part) => sum + part.length, 0);
  const end = buildEndRecord(entries.length, centralSize, offset);
  return Buffer.concat([...local, ...central, end]);
}
