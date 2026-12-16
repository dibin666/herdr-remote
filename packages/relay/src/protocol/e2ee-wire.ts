// Wire types, sensitive message classification, base64url helpers, and
// URL fragment (#e2ee=...) utilities for optional Relay End-to-End Encryption.
// Browser-safe: zero Node dependencies.

import type { StreamAddressed } from './messages.js';

/** Magic prefix byte identifying an AES-256-GCM encrypted binary terminal frame. */
export const E2EE_MAGIC_BYTE = 0xee;
/** 12-byte GCM IV: 4-byte channel/direction/epoch header + 8-byte monotonic counter. */
export const E2EE_IV_BYTES = 12;
/** 1-byte magic + 12-byte IV. */
export const E2EE_HEADER_BYTES = 1 + E2EE_IV_BYTES;
/** AES-256-GCM authentication tag size in bytes (128 bits). */
export const E2EE_TAG_BYTES = 16;
/** Smallest valid encrypted binary frame (header + tag for empty plaintext). */
export const E2EE_MIN_FRAME_BYTES = E2EE_HEADER_BYTES + E2EE_TAG_BYTES;
/** Per-session random HKDF salt size in bytes. */
export const E2EE_SALT_BYTES = 32;
/** Uncompressed SEC1 P-256 public key length (0x04 || X || Y). */
export const E2EE_PUBLIC_KEY_BYTES = 65;
/** Pre-shared pairing verification key size in bytes (256-bit). */
export const E2EE_PSK_BYTES = 32;
/** One-way PSK identifier size in bytes (truncated SHA-256). */
export const E2EE_PSK_ID_BYTES = 8;
/** Length of the human-verifiable Safety Fingerprint / SAS code. */
export const E2EE_FINGERPRINT_LENGTH = 6;
/** Default upper bound for encrypted JSON message ciphertext (base64url chars). */
export const E2EE_MAX_MSG_CIPHERTEXT_CHARS = 8 * 1024 * 1024;

export const E2EE_CHANNEL_BINARY = 0x01;
export const E2EE_CHANNEL_JSON = 0x02;
export const E2EE_DIR_HOST_TO_CLIENT = 0x01;
export const E2EE_DIR_CLIENT_TO_HOST = 0x02;

/** Sensitive browser -> host JSON messages encrypted inside `e2ee_msg` over relay. */
export const E2EE_SENSITIVE_CLIENT_TYPES: ReadonlySet<string> = new Set([
  'clipboard_read_reply',
  'paste_file',
  'paste_file_begin',
  'paste_file_chunk',
  'fs_list_request',
  'fs_download_request',
  'fs_download_chunk_request',
  'fs_preview_request',
  'fs_rename_request',
  'fs_delete_request',
  'fs_mkdir_request',
  'fs_upload_begin',
  'fs_upload_chunk',
]);

/** Sensitive host -> browser JSON messages encrypted inside `e2ee_msg` over relay. */
export const E2EE_SENSITIVE_HOST_TYPES: ReadonlySet<string> = new Set([
  'clipboard_write',
  'clipboard_read',
  'open_link',
  'paste_file_ready',
  'paste_file_chunk_request',
  'fs_list_response',
  'fs_download_ready',
  'fs_download_chunk',
  'fs_preview_response',
  'fs_mutation_done',
  'fs_upload_chunk_request',
]);

/** Whether a browser-originated message must be wrapped in `e2ee_msg` when E2EE is active. */
export function isE2eeSensitiveClientMessage(message: unknown): boolean {
  if (!message || typeof message !== 'object') return false;
  const type = (message as { type?: unknown }).type;
  return typeof type === 'string' && E2EE_SENSITIVE_CLIENT_TYPES.has(type);
}

/** Whether a host-originated message must be wrapped in `e2ee_msg` when E2EE is active. */
export function isE2eeSensitiveHostMessage(message: unknown): boolean {
  if (!message || typeof message !== 'object') return false;
  const record = message as { type?: unknown; code?: unknown };
  if (typeof record.type !== 'string') return false;
  if (E2EE_SENSITIVE_HOST_TYPES.has(record.type)) return true;
  // File/paste error messages may include filenames or local paths; encrypt them too.
  if (record.type === 'error' && typeof record.code === 'string') {
    return record.code.startsWith('fs_') || record.code.startsWith('paste_file_');
  }
  return false;
}

// ---------------------------------------------------------------------------
// Wire messages (blindly forwarded by the relay)
// ---------------------------------------------------------------------------

/** Host -> relay: ephemeral ECDH P-256 public key and per-session salt. */
export interface HostE2eeInitMessage extends StreamAddressed {
  type: 'e2ee_init';
  publicKey: string;
  salt: string;
}

/** Relay -> browser: forwarded host E2EE init handshake. */
export interface ServerE2eeInitMessage {
  type: 'e2ee_init';
  publicKey: string;
  salt: string;
}

/** Browser -> relay: ephemeral ECDH P-256 public key and optional PSK identifier. */
export interface ClientE2eeAckMessage {
  type: 'e2ee_ack';
  publicKey: string;
  /** Optional one-way identifier of the `#e2ee=` pairing PSK (never the key itself). */
  pskId?: string;
}

/** Relay -> host: forwarded browser E2EE ack handshake. */
export interface RelayE2eeAckMessage extends StreamAddressed {
  type: 'e2ee_ack';
  publicKey: string;
  pskId?: string;
}

/** Host -> relay: encrypted sensitive JSON control message envelope. */
export interface HostE2eeMsgMessage extends StreamAddressed {
  type: 'e2ee_msg';
  iv: string;
  ciphertext: string;
}

/** Relay -> browser: blindly forwarded encrypted JSON envelope from host. */
export interface ServerE2eeMsgMessage {
  type: 'e2ee_msg';
  iv: string;
  ciphertext: string;
}

/** Browser -> relay: encrypted sensitive JSON control message envelope. */
export interface ClientE2eeMsgMessage {
  type: 'e2ee_msg';
  iv: string;
  ciphertext: string;
}

/** Relay -> host: blindly forwarded encrypted JSON envelope from browser. */
export interface RelayE2eeMsgMessage extends StreamAddressed {
  type: 'e2ee_msg';
  iv: string;
  ciphertext: string;
}

export type HostE2eeMessage = HostE2eeInitMessage | HostE2eeMsgMessage;
export type ServerE2eeMessage = ServerE2eeInitMessage | ServerE2eeMsgMessage;
export type ClientE2eeMessage = ClientE2eeAckMessage | ClientE2eeMsgMessage;
export type RelayE2eeToHostMessage = RelayE2eeAckMessage | RelayE2eeMsgMessage;

// ---------------------------------------------------------------------------
// Base64url helpers (browser & Node 22 safe, chunked for multi-MB payloads)
// ---------------------------------------------------------------------------

const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const BASE64_ENCODE_CHUNK_BYTES = 0x8000;

export function encodeBase64Url(bytes: Uint8Array): string {
  if (bytes.length === 0) return '';
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += BASE64_ENCODE_CHUNK_BYTES) {
    const slice = bytes.subarray(
      offset,
      Math.min(offset + BASE64_ENCODE_CHUNK_BYTES, bytes.length),
    );
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function decodeBase64Url(value: unknown): Uint8Array<ArrayBuffer> | null {
  if (typeof value !== 'string') return null;
  if (value.length === 0) return new Uint8Array(new ArrayBuffer(0));
  if (value.length % 4 === 1 || !BASE64URL_RE.test(value)) return null;
  const standard = value.replace(/-/g, '+').replace(/_/g, '/');
  const padded = standard + '='.repeat((4 - (standard.length % 4)) % 4);
  try {
    const binary = atob(padded);
    const out = new Uint8Array(new ArrayBuffer(binary.length));
    for (let i = 0; i < binary.length; i += 1) {
      out[i] = binary.charCodeAt(i);
    }
    return out;
  } catch {
    // Reject malformed base64url strings without throwing across untrusted inputs.
    return null;
  }
}

// ---------------------------------------------------------------------------
// Wire field validators (used by relay blind forwarding and both peers)
// ---------------------------------------------------------------------------

export function decodeE2eePublicKey(value: unknown): Uint8Array<ArrayBuffer> | null {
  if (typeof value !== 'string' || value.length > 128) return null;
  const bytes = decodeBase64Url(value);
  if (!bytes || bytes.length !== E2EE_PUBLIC_KEY_BYTES || bytes[0] !== 0x04) return null;
  return bytes;
}

export function isValidE2eePublicKey(value: unknown): value is string {
  return decodeE2eePublicKey(value) !== null;
}

export function decodeE2eeSalt(value: unknown): Uint8Array<ArrayBuffer> | null {
  if (typeof value !== 'string' || value.length > 64) return null;
  const bytes = decodeBase64Url(value);
  if (!bytes || bytes.length !== E2EE_SALT_BYTES) return null;
  return bytes;
}

export function isValidE2eeSalt(value: unknown): value is string {
  return decodeE2eeSalt(value) !== null;
}

export function decodeE2eePsk(value: unknown): Uint8Array<ArrayBuffer> | null {
  if (typeof value !== 'string' || value.length > 64) return null;
  const bytes = decodeBase64Url(value);
  if (!bytes || bytes.length !== E2EE_PSK_BYTES) return null;
  return bytes;
}

export function isValidE2eePsk(value: unknown): value is string {
  return decodeE2eePsk(value) !== null;
}

export function isValidE2eePskId(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 24) return false;
  const bytes = decodeBase64Url(value);
  return Boolean(bytes && bytes.length === E2EE_PSK_ID_BYTES);
}

export function decodeE2eeIv(value: unknown): Uint8Array<ArrayBuffer> | null {
  if (typeof value !== 'string' || value.length > 24) return null;
  const bytes = decodeBase64Url(value);
  if (!bytes || bytes.length !== E2EE_IV_BYTES) return null;
  return bytes;
}

export function isValidE2eeIv(value: unknown): value is string {
  return decodeE2eeIv(value) !== null;
}

export function isValidE2eeCiphertext(
  value: unknown,
  maxChars = E2EE_MAX_MSG_CIPHERTEXT_CHARS,
): value is string {
  // Smallest AES-GCM ciphertext is the 16-byte tag = 22 base64url chars.
  if (typeof value !== 'string' || value.length < 22 || value.length > maxChars) return false;
  return value.length % 4 !== 1 && BASE64URL_RE.test(value);
}

// ---------------------------------------------------------------------------
// URL fragment (#e2ee=<base64url>) helpers — never sent over HTTP to the relay
// ---------------------------------------------------------------------------

/** Append `#e2ee=<psk>` (or `&e2ee=<psk>` if a hash already exists) to a pairing URL. */
export function appendE2eeFragment(url: string, psk: string): string {
  if (!isValidE2eePsk(psk)) throw new RangeError('invalid E2EE pre-shared key');
  const hashIndex = url.indexOf('#');
  if (hashIndex < 0) return `${url}#e2ee=${psk}`;
  const base = url.slice(0, hashIndex);
  const existing = url.slice(hashIndex + 1);
  if (!existing) return `${base}#e2ee=${psk}`;
  const filtered = existing.split('&').filter((part) => !part.startsWith('e2ee='));
  filtered.push(`e2ee=${psk}`);
  return `${base}#${filtered.join('&')}`;
}

export interface ExtractedE2eeFragment {
  /** Validated base64url PSK if present and well-formed, else null. */
  key: string | null;
  /** Hash string with any `e2ee=...` parameter removed ('' or '#...'). */
  cleanHash: string;
  /** True if an `e2ee=` parameter appeared in the hash (even if invalid). */
  hadParam: boolean;
}

/** Extract and strip `e2ee=<base64url>` from `window.location.hash`. */
export function extractE2eeFragment(hash: string): ExtractedE2eeFragment {
  if (!hash || hash === '#') return { key: null, cleanHash: hash, hadParam: false };
  const body = hash.startsWith('#') ? hash.slice(1) : hash;
  const parts = body.split('&');
  const kept: string[] = [];
  let key: string | null = null;
  let hadParam = false;
  for (const part of parts) {
    if (part.startsWith('e2ee=')) {
      hadParam = true;
      const candidate = part.slice('e2ee='.length).trim();
      if (isValidE2eePsk(candidate)) key = candidate;
    } else if (part.length > 0) {
      kept.push(part);
    }
  }
  const cleanHash = kept.length > 0 ? `#${kept.join('&')}` : '';
  return { key, cleanHash, hadParam };
}
