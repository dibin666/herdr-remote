// Pure binary record encoders and compression heuristics for zip archives.

import path from 'node:path';

export interface EntryRecordMeta {
  method: number;
  time: number;
  date: number;
  crc: number;
  compressedSize: number;
  uncompressedSize: number;
  nameLength: number;
}

export const METHOD_STORE = 0;
export const METHOD_DEFLATE = 8;
/** Bit 11: entry names are UTF-8, which modern unzip reads without a hint. */
const FLAG_UTF8 = 0x0800;
/** The format needs a version no older than this to read what we write. */
const VERSION_NEEDED = 20;
export const LOCAL_HEADER_BYTES = 30;
const CENTRAL_RECORD_BYTES = 46;
const END_RECORD_BYTES = 22;

/** Formats that are already compressed and waste CPU when deflated again. */
const PRECOMPRESSED_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.zip',
  '.gz',
  '.bz2',
  '.xz',
  '.zst',
  '.7z',
  '.mp4',
  '.mkv',
  '.webm',
  '.mp3',
  '.aac',
  '.ogg',
  '.woff',
  '.woff2',
  '.pdf',
  '.br',
]);

export function isPrecompressedExtension(name: string): boolean {
  return PRECOMPRESSED_EXTENSIONS.has(path.extname(name).toLowerCase());
}

/** The DOS timestamp a zip carries, from an mtime in milliseconds. */
export function dosTimeDate(mtimeMs: number): { time: number; date: number } {
  const d = new Date(mtimeMs);
  const year = Math.min(2107, Math.max(1980, d.getFullYear()));
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2),
    date: ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

export function buildLocalHeader(meta: EntryRecordMeta): Buffer {
  const header = Buffer.alloc(LOCAL_HEADER_BYTES);
  header.writeUInt32LE(0x04034b50, 0);
  header.writeUInt16LE(VERSION_NEEDED, 4);
  header.writeUInt16LE(FLAG_UTF8, 6);
  header.writeUInt16LE(meta.method, 8);
  header.writeUInt16LE(meta.time, 10);
  header.writeUInt16LE(meta.date, 12);
  header.writeUInt32LE(meta.crc, 14);
  header.writeUInt32LE(meta.compressedSize, 18);
  header.writeUInt32LE(meta.uncompressedSize, 22);
  header.writeUInt16LE(meta.nameLength, 26);
  header.writeUInt16LE(0, 28);
  return header;
}

export function buildCentralRecord(
  meta: EntryRecordMeta,
  isDir: boolean,
  localOffset: number,
): Buffer {
  const record = Buffer.alloc(CENTRAL_RECORD_BYTES);
  record.writeUInt32LE(0x02014b50, 0);
  record.writeUInt16LE(VERSION_NEEDED, 4);
  record.writeUInt16LE(VERSION_NEEDED, 6);
  record.writeUInt16LE(FLAG_UTF8, 8);
  record.writeUInt16LE(meta.method, 10);
  record.writeUInt16LE(meta.time, 12);
  record.writeUInt16LE(meta.date, 14);
  record.writeUInt32LE(meta.crc, 16);
  record.writeUInt32LE(meta.compressedSize, 20);
  record.writeUInt32LE(meta.uncompressedSize, 24);
  record.writeUInt16LE(meta.nameLength, 28);
  // No extra field, comment or disk number; internal attributes stay zero.
  record.writeUInt16LE(0, 30);
  record.writeUInt16LE(0, 32);
  record.writeUInt16LE(0, 34);
  record.writeUInt16LE(0, 36);
  // Unix mode in the high word so unzip restores file/dir permissions.
  // Multiplied, not shifted: << yields a signed int32, which overflows here.
  record.writeUInt32LE((isDir ? 0o40755 : 0o100644) * 0x10000, 38);
  record.writeUInt32LE(localOffset, 42);
  return record;
}

export function buildEndRecord(
  entryCount: number,
  centralSize: number,
  centralOffset: number,
): Buffer {
  const end = Buffer.alloc(END_RECORD_BYTES);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entryCount, 8);
  end.writeUInt16LE(entryCount, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(centralOffset, 16);
  end.writeUInt16LE(0, 20);
  return end;
}
