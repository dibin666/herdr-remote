// Short-lived host-side store for ephemeral `#e2ee=` pairing verification keys.
//
// `herdr-remote pair` (CLI or TUI) runs in a separate process from the running
// host connector, so pairing keys are exchanged through a mode-0600 JSON file
// inside `stateDir()`. Unredeemed keys expire with their pairing code; once
// redeemed by a paired browser, a key is retained up to the device TTL so
// subsequent reconnects remain cryptographically bound without re-pairing.

import path from 'node:path';
import {
  decodeE2eePsk,
  deriveE2eePskId,
  generateE2eePsk,
  isValidE2eePsk,
  isValidE2eePskId,
} from 'herdr-remote-relay/protocol';
import { ensureDir, readJson, writeJsonAtomic } from 'herdr-remote-relay/state';
import { stateDir } from '../paths.js';

const STORE_VERSION = 1;
const DEFAULT_PAIR_PSK_TTL_MS = 15 * 60_000;
const REDEEMED_PSK_TTL_MS = 30 * 24 * 60 * 60 * 1_000;
const MAX_STORED_PSKS = 64;

interface StoredE2eePairingKey {
  id: string;
  key: string;
  createdAt: number;
  expiresAt: number;
  redeemed?: boolean;
}

interface PairingStoreFile {
  version?: number;
  keys?: unknown;
}

export function e2eePairingStorePath(directory = stateDir()): string {
  return path.join(directory, 'e2ee-pairing.json');
}

function readValidEntries(filePath: string, now: number): StoredE2eePairingKey[] {
  const raw = readJson<PairingStoreFile | null>(filePath, null);
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.keys)) return [];
  const valid: StoredE2eePairingKey[] = [];
  for (const item of raw.keys) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Partial<StoredE2eePairingKey>;
    if (
      !isValidE2eePskId(rec.id) ||
      !isValidE2eePsk(rec.key) ||
      typeof rec.createdAt !== 'number' ||
      typeof rec.expiresAt !== 'number'
    ) {
      continue;
    }
    const redeemed = rec.redeemed === true;
    if (!redeemed && rec.expiresAt <= now) continue;
    if (redeemed && now - rec.createdAt > REDEEMED_PSK_TTL_MS) continue;
    valid.push({
      id: rec.id,
      key: rec.key,
      createdAt: rec.createdAt,
      expiresAt: rec.expiresAt,
      ...(redeemed ? { redeemed: true } : {}),
    });
  }
  return valid.slice(-MAX_STORED_PSKS);
}

/** Generate, persist (mode 0600), and return an ephemeral pairing PSK for `#e2ee=...`. */
export async function recordPairingE2eeKey(
  options: { expiresAt?: number; stateDirectory?: string; now?: number } = {},
): Promise<{ id: string; key: string; expiresAt: number }> {
  const directory = options.stateDirectory ?? stateDir();
  const now = options.now ?? Date.now();
  const expiresAt =
    typeof options.expiresAt === 'number' && options.expiresAt > now
      ? options.expiresAt
      : now + DEFAULT_PAIR_PSK_TTL_MS;
  const key = generateE2eePsk();
  const keyBytes = decodeE2eePsk(key);
  if (!keyBytes) throw new Error('failed to generate valid E2EE pairing key');
  const id = await deriveE2eePskId(keyBytes);

  ensureDir(directory);
  const filePath = e2eePairingStorePath(directory);
  const entries = readValidEntries(filePath, now).filter((entry) => entry.id !== id);
  entries.push({ id, key, createdAt: now, expiresAt });
  writeJsonAtomic(filePath, { version: STORE_VERSION, keys: entries.slice(-MAX_STORED_PSKS) });
  return { id, key, expiresAt };
}

/** Look up a pairing PSK by its one-way `pskId`, optionally marking it redeemed. */
export function lookupPairingE2eeKey(
  pskId: string,
  options: {
    stateDirectory?: string;
    now?: number;
    redeem?: boolean;
  } = {},
): Uint8Array<ArrayBuffer> | null {
  if (!isValidE2eePskId(pskId)) return null;
  const directory = options.stateDirectory ?? stateDir();
  const now = options.now ?? Date.now();
  const filePath = e2eePairingStorePath(directory);
  const entries = readValidEntries(filePath, now);
  const match = entries.find((entry) => entry.id === pskId);
  if (!match) return null;
  const decoded = decodeE2eePsk(match.key);
  if (!decoded) return null;

  if (options.redeem !== false && !match.redeemed) {
    match.redeemed = true;
    try {
      writeJsonAtomic(filePath, { version: STORE_VERSION, keys: entries });
    } catch {
      // Best-effort persistence: the current handshake already holds the key.
    }
  }
  return decoded;
}
