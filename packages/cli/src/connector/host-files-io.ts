// Non-blocking filesystem listing and zip-entry gathering used by HostFiles.

import type fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { FS_LIST_MAX_ENTRIES, type FsListEntry, isFsEntryName } from 'herdr-remote-relay/protocol';
import type { ZipFileEntry } from '../zip-archive.js';

/** What one stream was last shown; downloads and mutations are whitelisted against it. */
export interface HostListing {
  dir: string;
  entries: Map<string, 'file' | 'dir'>;
}

/** Max concurrent stat calls while listing a large directory. */
const LIST_STAT_CONCURRENCY = 32;

/** Read a directory asynchronously, skipping symlinks and capping entries. */
export async function readDirectoryListing(
  target: string,
  exclude?: (fullPath: string) => boolean,
): Promise<{
  entries: FsListEntry[];
  kinds: Map<string, 'file' | 'dir'>;
}> {
  const dirents = await fsp.readdir(target, { withFileTypes: true });
  const candidates: { name: string; kind: 'file' | 'dir' }[] = [];
  for (const dirent of dirents) {
    if (!isFsEntryName(dirent.name)) continue;
    if (exclude?.(path.join(target, dirent.name))) continue;
    const kind = dirent.isDirectory() ? 'dir' : dirent.isFile() ? 'file' : null;
    // Links stay out: nothing a name points at outside this directory is listed.
    if (kind) candidates.push({ name: dirent.name, kind });
  }
  const kinds = new Map<string, 'file' | 'dir'>();
  const entries: FsListEntry[] = [];
  for (let i = 0; i < candidates.length && entries.length < FS_LIST_MAX_ENTRIES; ) {
    const batchSize = Math.min(LIST_STAT_CONCURRENCY, FS_LIST_MAX_ENTRIES - entries.length);
    const batch = candidates.slice(i, i + batchSize);
    i += batch.length;
    const stats = await Promise.all(
      batch.map((item) =>
        fsp.stat(path.join(target, item.name)).catch(() => {
          // Vanished or unreadable between readdir and stat: not an entry to show.
          return null;
        }),
      ),
    );
    for (let j = 0; j < batch.length; j++) {
      const stat = stats[j];
      if (!stat) continue;
      const { name, kind } = batch[j];
      kinds.set(name, kind);
      entries.push({
        name,
        kind,
        size: kind === 'file' ? stat.size : 0,
        mtimeMs: Math.floor(stat.mtimeMs),
      });
    }
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { entries, kinds };
}

/**
 * Walk selected names asynchronously to build zip file descriptors without
 * reading file contents into memory, enforcing `maxInputBytes` upfront.
 */
export async function collectZipEntries(
  dir: string,
  kinds: Map<string, 'file' | 'dir'>,
  names: string[],
  maxInputBytes: number,
): Promise<ZipFileEntry[]> {
  const entries: ZipFileEntry[] = [];
  let gathered = 0;
  const addFile = async (rel: string, abs: string) => {
    let stat: fs.Stats;
    try {
      stat = await fsp.stat(abs);
      if (!stat.isFile()) throw new Error('not a file');
    } catch {
      throw Object.assign(new Error(`unreadable file: ${rel}`), { code: 'fs_not_found' });
    }
    gathered += stat.size;
    if (gathered > maxInputBytes) {
      throw Object.assign(new Error(`selection exceeds ${maxInputBytes} bytes`), {
        code: 'fs_too_large',
      });
    }
    entries.push({ name: rel, filePath: abs, mtimeMs: stat.mtimeMs });
  };
  const addDir = async (rel: string, abs: string) => {
    for (const dirent of await fsp.readdir(abs, { withFileTypes: true })) {
      const childRel = `${rel}/${dirent.name}`;
      const childAbs = path.join(abs, dirent.name);
      if (dirent.isDirectory()) {
        entries.push({ name: `${childRel}/`, mtimeMs: Date.now() });
        await addDir(childRel, childAbs);
      } else if (dirent.isFile()) {
        await addFile(childRel, childAbs);
      }
      // Links are skipped like in the listing: a name may not point outside.
    }
  };
  for (const name of names) {
    const abs = path.join(dir, name);
    if (kinds.get(name) === 'dir') {
      entries.push({ name: `${name}/`, mtimeMs: Date.now() });
      await addDir(name, abs);
    } else {
      await addFile(name, abs);
    }
  }
  return entries;
}
