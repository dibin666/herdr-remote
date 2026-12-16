// Pull-based direct file uploads into the directory a stream last listed.
//
// Security invariants:
// - Uploads only ever land inside the exact directory recorded by the stream's
//   last `fs_list_request`, under a basename validated by `isFsEntryName`.
// - Symlinks are never followed or overwritten (checked with `lstatSync`).
// - Bytes stream into an exclusive temp file (`'wx'`) in the target directory
//   and move into place only after every slice passes size checks.
// - Partial temp files are removed on error, timeout, stream drop, or shutdown.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  FS_REQUEST_ID,
  FS_UPLOAD_CHUNK_BYTES,
  FS_UPLOAD_MAX_BYTES,
  type RelayFsUploadBeginMessage,
  type RelayFsUploadChunkMessage,
  fsUploadChunkSize,
  isFsEntryName,
} from 'herdr-remote-relay/protocol';
import type { HostListing } from './host-files-io.js';

/** Slices of one direct upload the workstation pulls ahead of arrival. */
const FS_UPLOAD_WINDOW = 4;

/** An upload with no slice for this long is abandoned and its temp file deleted. */
const UPLOAD_TTL_MS = 10 * 60 * 1000;

/** Concurrent direct uploads one stream may hold open at once. */
const MAX_UPLOADS_PER_STREAM = 4;

/** Base64 of one full upload slice. */
const MAX_CHUNK_BASE64_CHARS = Math.ceil(FS_UPLOAD_CHUNK_BYTES / 3) * 4;

interface ActiveFsUpload {
  streamId: string | null;
  requestId: string;
  dir: string;
  name: string;
  targetPath: string;
  tempPath: string;
  fd: number;
  size: number;
  overwrite: boolean;
  totalChunks: number;
  pending: Set<number>;
  nextToRequest: number;
  received: number;
  touchedAtMs: number;
}

/** Check whether `targetPath` can be written without following symlinks or clobbering. */
function checkTarget(
  targetPath: string,
  name: string,
  overwrite: boolean,
): { code: string; message: string } | null {
  try {
    const stat = fs.lstatSync(targetPath);
    if (stat.isSymbolicLink()) {
      return { code: 'fs_upload_failed', message: `cannot overwrite symbolic link: ${name}` };
    }
    if (stat.isDirectory()) {
      return { code: 'fs_exists', message: `directory already exists: ${name}` };
    }
    if (!overwrite) {
      return { code: 'fs_exists', message: `already exists: ${name}` };
    }
    return null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    return { code: 'fs_upload_failed', message: (error as Error).message };
  }
}

/** Move `tempPath` into `targetPath`, keeping `!overwrite` race-free when hard links work. */
function commitTempFile(tempPath: string, targetPath: string, overwrite: boolean): void {
  if (!overwrite) {
    try {
      fs.linkSync(tempPath, targetPath);
      fs.unlinkSync(tempPath);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') throw error;
      // Filesystems without hard links (e.g. FAT/exFAT) fall through to rename after lstat.
    }
  }
  fs.renameSync(tempPath, targetPath);
}

export class HostFileUploads {
  private readonly send: (payload: unknown) => void;
  private readonly getListing: (streamId: string | null) => HostListing | undefined;
  private readonly uploads = new Map<string, ActiveFsUpload>();

  constructor(
    send: (payload: unknown) => void,
    getListing: (streamId: string | null) => HostListing | undefined,
  ) {
    this.send = send;
    this.getListing = getListing;
  }

  /** Whether `absPath` is one of this manager's in-flight temp files. */
  isTempPath(absPath: string): boolean {
    for (const upload of this.uploads.values()) {
      if (upload.tempPath === absPath) return true;
    }
    return false;
  }

  /** `fs_upload_begin`: validate target, create exclusive temp file, pull first slices. */
  begin(streamId: string | null, message: RelayFsUploadBeginMessage): void {
    this.sweep();
    const requestId = typeof message.requestId === 'string' ? message.requestId : '';
    if (!FS_REQUEST_ID.test(requestId)) return;
    const fail = (code: string, text: string) =>
      this.send({ type: 'error', clientId: streamId, code, message: text, requestId });

    const listing = this.getListing(streamId);
    if (!listing) {
      fail('fs_upload_failed', 'list the directory first');
      return;
    }
    if (!isFsEntryName(message.name)) {
      fail('fs_upload_failed', 'not a usable name');
      return;
    }
    const size = typeof message.size === 'number' ? message.size : -1;
    if (!Number.isSafeInteger(size) || size < 0) {
      fail('fs_upload_failed', 'invalid upload size');
      return;
    }
    if (size > FS_UPLOAD_MAX_BYTES) {
      fail('fs_too_large', `file exceeds ${FS_UPLOAD_MAX_BYTES} bytes`);
      return;
    }

    const key = `${streamId} ${requestId}`;
    const stale = this.uploads.get(key);
    if (stale) this.discard(key, stale);

    const streamPrefix = `${streamId} `;
    let streamCount = 0;
    const targetPath = path.join(listing.dir, message.name);
    for (const [existingKey, existing] of this.uploads) {
      if (existingKey.startsWith(streamPrefix)) streamCount += 1;
      if (existing.targetPath === targetPath) {
        fail('fs_upload_busy', `upload already in progress: ${message.name}`);
        return;
      }
    }
    if (streamCount >= MAX_UPLOADS_PER_STREAM) {
      fail('fs_upload_busy', 'another upload is still in progress');
      return;
    }

    try {
      if (!fs.lstatSync(listing.dir).isDirectory()) {
        fail('fs_upload_failed', 'listed directory is no longer a directory');
        return;
      }
    } catch (error) {
      fail('fs_upload_failed', (error as Error).message);
      return;
    }

    const overwrite = message.overwrite === true;
    const conflict = checkTarget(targetPath, message.name, overwrite);
    if (conflict) {
      fail(conflict.code, conflict.message);
      return;
    }

    const tempPath = path.join(listing.dir, `.herdr-upload-${crypto.randomUUID()}.tmp`);
    let fd: number;
    try {
      fd = fs.openSync(tempPath, 'wx', 0o666);
    } catch (error) {
      fail('fs_upload_failed', (error as Error).message);
      return;
    }

    const upload: ActiveFsUpload = {
      streamId,
      requestId,
      dir: listing.dir,
      name: message.name,
      targetPath,
      tempPath,
      fd,
      size,
      overwrite,
      totalChunks: Math.max(1, Math.ceil(size / FS_UPLOAD_CHUNK_BYTES)),
      pending: new Set(),
      nextToRequest: 0,
      received: 0,
      touchedAtMs: Date.now(),
    };
    this.uploads.set(key, upload);
    this.requestMore(upload);
  }

  /** `fs_upload_chunk`: write one requested slice into the temp file. */
  chunk(streamId: string | null, message: RelayFsUploadChunkMessage): void {
    this.sweep();
    const key = `${streamId} ${message.requestId}`;
    const upload = this.uploads.get(key);
    if (!upload || !Number.isInteger(message.index) || typeof message.dataBase64 !== 'string') {
      return;
    }
    const index = message.index;
    if (!upload.pending.has(index)) return;
    if (message.dataBase64.length > MAX_CHUNK_BASE64_CHARS) {
      this.abort(key, upload, 'fs_upload_corrupt', `slice ${index} exceeds chunk limit`);
      return;
    }
    const buf = Buffer.from(message.dataBase64, 'base64');
    if (buf.length !== fsUploadChunkSize(upload.size, upload.totalChunks, index)) {
      this.abort(key, upload, 'fs_upload_corrupt', `slice ${index} is ${buf.length} bytes`);
      return;
    }
    try {
      if (buf.length > 0) {
        fs.writeSync(upload.fd, buf, 0, buf.length, index * FS_UPLOAD_CHUNK_BYTES);
      }
    } catch (error) {
      this.abort(key, upload, 'fs_upload_failed', (error as Error).message);
      return;
    }
    upload.pending.delete(index);
    upload.received += 1;
    upload.touchedAtMs = Date.now();
    if (upload.received === upload.totalChunks) {
      this.finish(key, upload);
      return;
    }
    this.requestMore(upload);
  }

  private requestMore(upload: ActiveFsUpload): void {
    while (upload.pending.size < FS_UPLOAD_WINDOW && upload.nextToRequest < upload.totalChunks) {
      const index = upload.nextToRequest++;
      upload.pending.add(index);
      this.send({
        type: 'fs_upload_chunk_request',
        clientId: upload.streamId,
        requestId: upload.requestId,
        index,
      });
    }
  }

  private finish(key: string, upload: ActiveFsUpload): void {
    this.uploads.delete(key);
    try {
      fs.closeSync(upload.fd);
    } catch {
      // Already closed; proceed to final check and atomic move.
    }
    const conflict = checkTarget(upload.targetPath, upload.name, upload.overwrite);
    if (conflict) {
      this.unlinkTemp(upload.tempPath);
      this.send({
        type: 'error',
        clientId: upload.streamId,
        code: conflict.code,
        message: conflict.message,
        requestId: upload.requestId,
      });
      return;
    }
    try {
      commitTempFile(upload.tempPath, upload.targetPath, upload.overwrite);
    } catch (error) {
      this.unlinkTemp(upload.tempPath);
      const code =
        (error as NodeJS.ErrnoException).code === 'EEXIST' ? 'fs_exists' : 'fs_upload_failed';
      this.send({
        type: 'error',
        clientId: upload.streamId,
        code,
        message: (error as Error).message,
        requestId: upload.requestId,
      });
      return;
    }
    const currentListing = this.getListing(upload.streamId);
    if (currentListing?.dir === upload.dir) {
      currentListing.entries.set(upload.name, 'file');
    }
    this.send({
      type: 'fs_mutation_done',
      clientId: upload.streamId,
      requestId: upload.requestId,
    });
  }

  private abort(key: string, upload: ActiveFsUpload, code: string, message: string): void {
    this.discard(key, upload);
    this.send({
      type: 'error',
      clientId: upload.streamId,
      code,
      message,
      requestId: upload.requestId,
    });
  }

  private discard(key: string, upload: ActiveFsUpload): void {
    this.uploads.delete(key);
    try {
      fs.closeSync(upload.fd);
    } catch {
      // Already closed.
    }
    this.unlinkTemp(upload.tempPath);
  }

  private unlinkTemp(tempPath: string): void {
    try {
      fs.rmSync(tempPath, { force: true });
    } catch {
      // Temp file already removed or directory vanished.
    }
  }

  /** Discard every unfinished upload belonging to a disconnected stream. */
  drop(streamId: string | null): void {
    const prefix = `${streamId} `;
    for (const [key, upload] of [...this.uploads]) {
      if (key.startsWith(prefix)) this.discard(key, upload);
    }
  }

  stopAll(): void {
    for (const [key, upload] of [...this.uploads]) this.discard(key, upload);
  }

  /** Abandon stalled uploads and remove their partial temp files. */
  sweep(now = Date.now()): void {
    for (const [key, upload] of [...this.uploads]) {
      if (now - upload.touchedAtMs <= UPLOAD_TTL_MS) continue;
      this.abort(key, upload, 'fs_upload_failed', 'upload timed out');
    }
  }
}
