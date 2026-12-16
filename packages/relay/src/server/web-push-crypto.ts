// Zero-dependency RFC 8292 VAPID (ES256 JWT) and RFC 8291 Web Push payload
// encryption (`aes128gcm` / RFC 8188), built strictly on Node 22 `node:crypto`.

import crypto from 'node:crypto';

const P256_PUBLIC_KEY_BYTES = 65;
const P256_PRIVATE_KEY_BYTES = 32;
const PUSH_AUTH_SECRET_BYTES = 16;
const PUSH_SALT_BYTES = 16;
const PUSH_CEK_BYTES = 16;
const PUSH_NONCE_BYTES = 12;
const PUSH_GCM_TAG_BYTES = 16;
const PUSH_RECORD_SIZE_BYTES = 4_096;
const PUSH_HEADER_BYTES = PUSH_SALT_BYTES + 4 + 1 + P256_PUBLIC_KEY_BYTES;
const MAX_PUSH_PLAINTEXT_BYTES =
  PUSH_RECORD_SIZE_BYTES - PUSH_HEADER_BYTES - 1 - PUSH_GCM_TAG_BYTES;
const VAPID_DEFAULT_TTL_SEC = 12 * 60 * 60;
const VAPID_MIN_TTL_SEC = 60;
const VAPID_MAX_TTL_SEC = 24 * 60 * 60;

const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;
const WEBPUSH_INFO_PREFIX = Buffer.from('WebPush: info\0', 'utf8');
const CEK_INFO = Buffer.from('Content-Encoding: aes128gcm\0', 'utf8');
const NONCE_INFO = Buffer.from('Content-Encoding: nonce\0', 'utf8');
const CURVE_CHECK_SCALAR = Buffer.alloc(P256_PRIVATE_KEY_BYTES);
CURVE_CHECK_SCALAR[P256_PRIVATE_KEY_BYTES - 1] = 1;

export interface VapidKeyPair {
  /** Base64url-encoded 65-byte uncompressed P-256 public key (0x04 || X || Y). */
  publicKey: string;
  /** Base64url-encoded 32-byte raw P-256 private scalar. */
  privateKey: string;
}

export interface EncryptWebPushOptions {
  plaintext: Buffer | string;
  p256dh: string;
  auth: string;
  /** Deterministic test-only overrides for RFC 8291 vector verification. */
  salt?: Buffer;
  localPrivateKey?: Buffer;
  recordSizeBytes?: number;
}

export interface VapidJwtOptions {
  audience: string;
  subject: string;
  keyPair: VapidKeyPair;
  ttlSec?: number;
  nowSec?: number;
}

function padLeft(buffer: Buffer, targetBytes: number): Buffer {
  if (buffer.length === targetBytes) return buffer;
  if (buffer.length > targetBytes) throw new RangeError('EC coordinate exceeds P-256 byte length');
  const padded = Buffer.alloc(targetBytes);
  buffer.copy(padded, targetBytes - buffer.length);
  return padded;
}

/** Decode a base64 or base64url string strictly, rejecting non-base64 characters. */
function decodeBase64UrlStrict(value: unknown): Buffer | null {
  if (typeof value !== 'string' || value.length === 0) return null;
  const normalized = value.trim().replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  if (!normalized || !BASE64URL_PATTERN.test(normalized)) return null;
  // Base64 length mod 4 === 1 is never valid.
  if (normalized.length % 4 === 1) return null;
  return Buffer.from(normalized, 'base64url');
}

/** Verify that `point` is an uncompressed 65-byte point on NIST P-256. */
function isValidP256PublicKey(point: Buffer): boolean {
  if (point.length !== P256_PUBLIC_KEY_BYTES || point[0] !== 0x04) return false;
  try {
    const ecdh = crypto.createECDH('prime256v1');
    ecdh.setPrivateKey(CURVE_CHECK_SCALAR);
    ecdh.computeSecret(point);
    return true;
  } catch {
    // OpenSSL rejects points not on prime256v1 or the point at infinity.
    return false;
  }
}

/** Generate a fresh P-256 VAPID keypair in raw base64url form. */
export function generateVapidKeyPair(): VapidKeyPair {
  const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const jwk = privateKey.export({ format: 'jwk' });
  if (!jwk.x || !jwk.y || !jwk.d) {
    throw new Error('Failed to export generated P-256 VAPID keypair');
  }
  const x = padLeft(Buffer.from(jwk.x, 'base64url'), P256_PRIVATE_KEY_BYTES);
  const y = padLeft(Buffer.from(jwk.y, 'base64url'), P256_PRIVATE_KEY_BYTES);
  const d = padLeft(Buffer.from(jwk.d, 'base64url'), P256_PRIVATE_KEY_BYTES);
  const uncompressed = Buffer.concat([Buffer.from([0x04]), x, y]);
  return {
    publicKey: uncompressed.toString('base64url'),
    privateKey: d.toString('base64url'),
  };
}

/** Validate a P-256 VAPID keypair and confirm the public key derives from the private scalar. */
export function validateVapidKeyPair(publicKey: unknown, privateKey: unknown): VapidKeyPair | null {
  const pubBytes = decodeBase64UrlStrict(publicKey);
  const privBytes = decodeBase64UrlStrict(privateKey);
  if (!pubBytes || pubBytes.length !== P256_PUBLIC_KEY_BYTES || pubBytes[0] !== 0x04) return null;
  if (!privBytes || privBytes.length !== P256_PRIVATE_KEY_BYTES) return null;
  try {
    const ecdh = crypto.createECDH('prime256v1');
    ecdh.setPrivateKey(privBytes);
    const derived = ecdh.getPublicKey();
    if (derived.length !== P256_PUBLIC_KEY_BYTES || !crypto.timingSafeEqual(derived, pubBytes)) {
      return null;
    }
    return {
      publicKey: pubBytes.toString('base64url'),
      privateKey: privBytes.toString('base64url'),
    };
  } catch {
    // Reject out-of-range scalars (e.g. zero or >= curve order).
    return null;
  }
}

/** Validate RFC 8292 `sub` claim: must be a `mailto:` or `https:` URI. */
export function isValidVapidSubject(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 256) return false;
  if (trimmed.startsWith('mailto:')) {
    return trimmed.length > 'mailto:'.length && trimmed.includes('@');
  }
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' && parsed.hostname.length > 0;
  } catch {
    return false;
  }
}

/** Validate browser subscription `keys.p256dh` (65-byte P-256 point) and `keys.auth` (16 bytes). */
export function validateSubscriptionKeys(
  p256dh: unknown,
  auth: unknown,
): { p256dh: string; auth: string; p256dhBytes: Buffer; authBytes: Buffer } | null {
  const p256dhBytes = decodeBase64UrlStrict(p256dh);
  const authBytes = decodeBase64UrlStrict(auth);
  if (!p256dhBytes || !isValidP256PublicKey(p256dhBytes)) return null;
  if (!authBytes || authBytes.length !== PUSH_AUTH_SECRET_BYTES) return null;
  return {
    p256dh: p256dhBytes.toString('base64url'),
    auth: authBytes.toString('base64url'),
    p256dhBytes,
    authBytes,
  };
}

function createVapidPrivateKeyObject(keyPair: VapidKeyPair): crypto.KeyObject {
  const pubBytes = decodeBase64UrlStrict(keyPair.publicKey);
  const privBytes = decodeBase64UrlStrict(keyPair.privateKey);
  if (
    !pubBytes ||
    pubBytes.length !== P256_PUBLIC_KEY_BYTES ||
    pubBytes[0] !== 0x04 ||
    !privBytes ||
    privBytes.length !== P256_PRIVATE_KEY_BYTES
  ) {
    throw new TypeError('Invalid VAPID keypair');
  }
  return crypto.createPrivateKey({
    key: {
      kty: 'EC',
      crv: 'P-256',
      x: pubBytes.subarray(1, 33).toString('base64url'),
      y: pubBytes.subarray(33, 65).toString('base64url'),
      d: privBytes.toString('base64url'),
    },
    format: 'jwk',
  });
}

/** Sign an RFC 8292 VAPID JWT using ES256 with raw IEEE P1363 signature encoding. */
export function createVapidJwt({
  audience,
  subject,
  keyPair,
  ttlSec = VAPID_DEFAULT_TTL_SEC,
  nowSec = Math.floor(Date.now() / 1_000),
}: VapidJwtOptions): string {
  const clampedTtl = Math.min(VAPID_MAX_TTL_SEC, Math.max(VAPID_MIN_TTL_SEC, Math.trunc(ttlSec)));
  const header = Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' }), 'utf8').toString(
    'base64url',
  );
  const payload = Buffer.from(
    JSON.stringify({ aud: audience, exp: nowSec + clampedTtl, sub: subject }),
    'utf8',
  ).toString('base64url');
  const signingInput = `${header}.${payload}`;
  const signature = crypto.sign('sha256', Buffer.from(signingInput, 'utf8'), {
    key: createVapidPrivateKeyObject(keyPair),
    dsaEncoding: 'ieee-p1363',
  });
  return `${signingInput}.${signature.toString('base64url')}`;
}

/** Build the RFC 8292 `Authorization: vapid t=..., k=...` header value. */
export function createVapidAuthHeader(options: VapidJwtOptions): string {
  const jwt = createVapidJwt(options);
  return `vapid t=${jwt}, k=${options.keyPair.publicKey}`;
}

/**
 * Encrypt a Web Push payload using RFC 8291 (`aes128gcm` content coding, RFC 8188).
 * Returns the complete HTTP request body: 86-byte header + ciphertext + 16-byte GCM tag.
 */
export function encryptWebPushPayload({
  plaintext,
  p256dh,
  auth,
  salt,
  localPrivateKey,
  recordSizeBytes = PUSH_RECORD_SIZE_BYTES,
}: EncryptWebPushOptions): Buffer {
  const payloadBuf = Buffer.isBuffer(plaintext) ? plaintext : Buffer.from(plaintext, 'utf8');
  if (payloadBuf.length > MAX_PUSH_PLAINTEXT_BYTES) {
    throw new RangeError(`Push payload exceeds ${MAX_PUSH_PLAINTEXT_BYTES} bytes`);
  }
  const validated = validateSubscriptionKeys(p256dh, auth);
  if (!validated) {
    throw new TypeError('Invalid Web Push subscription keys');
  }
  const saltBuf = salt ?? crypto.randomBytes(PUSH_SALT_BYTES);
  if (saltBuf.length !== PUSH_SALT_BYTES) {
    throw new RangeError(`Salt must be ${PUSH_SALT_BYTES} bytes`);
  }

  const asEcdh = crypto.createECDH('prime256v1');
  if (localPrivateKey) {
    asEcdh.setPrivateKey(localPrivateKey);
  } else {
    asEcdh.generateKeys();
  }
  const asPublicKey = asEcdh.getPublicKey();
  const ecdhSecret = asEcdh.computeSecret(validated.p256dhBytes);

  // RFC 8291 Section 3.3: IKM = HKDF(salt=auth_secret, ikm=ecdh_secret, info="WebPush: info\0" || ua_pub || as_pub, 32)
  const keyInfo = Buffer.concat([WEBPUSH_INFO_PREFIX, validated.p256dhBytes, asPublicKey]);
  const ikm = Buffer.from(
    crypto.hkdfSync('sha256', ecdhSecret, validated.authBytes, keyInfo, P256_PRIVATE_KEY_BYTES),
  );

  // RFC 8291 Section 3.4: CEK (16 bytes) and NONCE (12 bytes) from HKDF(salt=salt, ikm=IKM)
  const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, saltBuf, CEK_INFO, PUSH_CEK_BYTES));
  const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, saltBuf, NONCE_INFO, PUSH_NONCE_BYTES));

  // RFC 8188 Section 2: single final record delimited with 0x02.
  const padded = Buffer.concat([payloadBuf, Buffer.from([0x02])]);
  const rs = Math.max(recordSizeBytes, padded.length + PUSH_GCM_TAG_BYTES);
  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const encrypted = Buffer.concat([cipher.update(padded), cipher.final()]);
  const authTag = cipher.getAuthTag();

  // RFC 8188 Section 2.1 header: salt (16) || rs (4 BE) || idlen (1) || keyid (65).
  const header = Buffer.alloc(PUSH_HEADER_BYTES);
  saltBuf.copy(header, 0);
  header.writeUInt32BE(rs, PUSH_SALT_BYTES);
  header[PUSH_SALT_BYTES + 4] = asPublicKey.length;
  asPublicKey.copy(header, PUSH_SALT_BYTES + 5);

  return Buffer.concat([header, encrypted, authTag]);
}
