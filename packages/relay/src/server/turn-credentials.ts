// Ephemeral TURN REST API credential minter (draft-uberti-behave-turn-rest-00),
// compatible with `coturn --use-auth-secret`.

import crypto from 'node:crypto';

export const TURN_TTL_MIN_SEC = 60;
export const TURN_TTL_MAX_SEC = 86_400;
export const TURN_TTL_DEFAULT_SEC = 3_600;

const TURN_MAX_URLS = 8;
const TURN_USER_ID_MAX_CHARS = 64;
const TURN_DEFAULT_USER_ID = 'herdr';
const TURN_URL_PATTERN = /^turns?:[^\s,]{3,256}$/i;
const TURN_USER_ID_DISALLOWED_PATTERN = /[^A-Za-z0-9._-]/g;

export interface MintTurnCredentialsOptions {
  /** One or more `turn:` / `turns:` URLs (array or comma-separated string). */
  urls: string | readonly string[];
  /** Shared secret configured on the TURN server (`--static-auth-secret`). */
  secret: string;
  /** Lifetime in seconds, clamped to 60..86_400 (default 3_600). */
  ttlSec?: number;
  /** Optional caller/session identifier embedded after the expiry timestamp. */
  userId?: string;
  /** Optional clock override in ms since Unix epoch for deterministic testing. */
  nowMs?: number;
}

export interface TurnCredentials {
  urls: string[];
  username: string;
  credential: string;
  expiresAtMs: number;
}

/** Filter and deduplicate valid `turn:` / `turns:` URLs (max 8). */
export function sanitizeTurnUrls(urls: string | readonly string[]): string[] {
  const rawList =
    typeof urls === 'string'
      ? urls
          .split(',')
          .map((entry) => entry.trim())
          .filter(Boolean)
      : Array.isArray(urls)
        ? urls
        : [];

  const seen = new Set<string>();
  const valid: string[] = [];
  for (const entry of rawList) {
    if (valid.length >= TURN_MAX_URLS) break;
    if (typeof entry !== 'string') continue;
    const trimmed = entry.trim();
    if (!TURN_URL_PATTERN.test(trimmed) || seen.has(trimmed)) continue;
    seen.add(trimmed);
    valid.push(trimmed);
  }
  return valid;
}

function clampTurnTtlSec(ttlSec: number | undefined): number {
  if (ttlSec === undefined || !Number.isFinite(ttlSec)) {
    return TURN_TTL_DEFAULT_SEC;
  }
  return Math.min(TURN_TTL_MAX_SEC, Math.max(TURN_TTL_MIN_SEC, Math.floor(ttlSec)));
}

function sanitizeTurnUserId(userId: string | undefined): string {
  if (typeof userId !== 'string') return TURN_DEFAULT_USER_ID;
  // Strip ':' and non-token chars so coturn's `<expiry>:<user>` split stays unambiguous.
  const cleaned = userId
    .replace(TURN_USER_ID_DISALLOWED_PATTERN, '')
    .slice(0, TURN_USER_ID_MAX_CHARS);
  return cleaned || TURN_DEFAULT_USER_ID;
}

/**
 * Mint short-lived TURN REST credentials using HMAC-SHA1 over `<expiryUnixSec>:<userId>`.
 * Throws when no valid `turn:`/`turns:` URL is supplied or `secret` is empty.
 */
export function mintTurnCredentials(options: MintTurnCredentialsOptions): TurnCredentials {
  const urls = sanitizeTurnUrls(options.urls);
  if (urls.length === 0) {
    throw new Error('TURN credentials require at least one valid turn: or turns: URL');
  }
  if (typeof options.secret !== 'string' || options.secret.trim().length === 0) {
    throw new Error('TURN shared secret must be a non-empty string');
  }

  const clampedTtlSec = clampTurnTtlSec(options.ttlSec);
  const nowMs =
    options.nowMs !== undefined && Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const expiryUnixSec = Math.floor(nowMs / 1_000) + clampedTtlSec;
  const sanitizedUserId = sanitizeTurnUserId(options.userId);
  const username = `${expiryUnixSec}:${sanitizedUserId}`;
  const credential = crypto
    .createHmac('sha1', options.secret)
    .update(username, 'utf8')
    .digest('base64');

  return {
    urls,
    username,
    credential,
    expiresAtMs: expiryUnixSec * 1_000,
  };
}
