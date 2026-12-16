// Optional zero-dependency End-to-End Encryption (E2EE) primitives for relayed
// sessions using the standard Web Crypto API (`globalThis.crypto.subtle`),
// which runs identically in Node >= 22 and all modern browsers.
//
// Key exchange: Ephemeral ECDH P-256 + HKDF-SHA256 deriving independent
// directional AES-256-GCM keys (host->client and client->host) plus a
// deterministic 6-character Safety Fingerprint (SAS) derived from both public
// keys. An optional 256-bit pre-shared key delivered via URL fragment (#e2ee=)
// is mixed into HKDF IKM/info so even a malicious public relay cannot MITM.

import {
  E2EE_CHANNEL_BINARY,
  E2EE_CHANNEL_JSON,
  E2EE_DIR_CLIENT_TO_HOST,
  E2EE_DIR_HOST_TO_CLIENT,
  E2EE_FINGERPRINT_LENGTH,
  E2EE_HEADER_BYTES,
  E2EE_IV_BYTES,
  E2EE_MAGIC_BYTE,
  E2EE_MIN_FRAME_BYTES,
  E2EE_PSK_BYTES,
  E2EE_PSK_ID_BYTES,
  E2EE_PUBLIC_KEY_BYTES,
  E2EE_SALT_BYTES,
  decodeBase64Url,
  decodeE2eeIv,
  encodeBase64Url,
} from './e2ee-wire.js';

export * from './e2ee-wire.js';

export type E2eeRole = 'host' | 'client';
type GlobalWebCrypto = typeof globalThis.crypto;
export type E2eeCryptoKey = Awaited<ReturnType<GlobalWebCrypto['subtle']['importKey']>>;
export interface E2eeCryptoKeyPair {
  publicKey: E2eeCryptoKey;
  privateKey: E2eeCryptoKey;
}

/** Unambiguous 32-character alphabet (no 0/O or 1/I/L) for the 6-char SAS code. */
const SAS_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const ECDH_PARAMS = { name: 'ECDH', namedCurve: 'P-256' } as const;
const ECDH_SHARED_BITS = 256;
const AES_KEY_BITS = 256;
const AES_TAG_BITS = 128;
const EPOCH_ZERO = 0;
const MAX_UINT64 = 0xffff_ffff_ffff_ffffn;

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

const AAD_BIN_H2C = toOwnedBytes(encoder.encode('herdr-e2ee-v1:bin:h2c'));
const AAD_BIN_C2H = toOwnedBytes(encoder.encode('herdr-e2ee-v1:bin:c2h'));
const AAD_MSG_H2C = toOwnedBytes(encoder.encode('herdr-e2ee-v1:msg:h2c'));
const AAD_MSG_C2H = toOwnedBytes(encoder.encode('herdr-e2ee-v1:msg:c2h'));
const SAS_PREFIX = encoder.encode('herdr-e2ee-v1:sas:');
const PSK_ID_PREFIX = encoder.encode('herdr-e2ee-v1:psk-id:');

function toOwnedBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  out.set(bytes);
  return out;
}

function concatBytes(...chunks: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  let total = 0;
  for (const chunk of chunks) total += chunk.byteLength;
  const out = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function getCrypto(): GlobalWebCrypto {
  const cryptoObj = globalThis.crypto;
  if (!cryptoObj?.subtle || typeof cryptoObj.getRandomValues !== 'function') {
    throw new Error('Web Crypto API (crypto.subtle) is unavailable in this environment');
  }
  return cryptoObj;
}

/** Whether Web Crypto P-256 ECDH + HKDF + AES-GCM is available (false on plain-HTTP LAN). */
export function isE2eeCryptoSupported(): boolean {
  const cryptoObj = globalThis.crypto;
  return Boolean(
    cryptoObj &&
      typeof cryptoObj.getRandomValues === 'function' &&
      cryptoObj.subtle &&
      typeof cryptoObj.subtle.generateKey === 'function' &&
      typeof cryptoObj.subtle.deriveKey === 'function' &&
      typeof cryptoObj.subtle.encrypt === 'function' &&
      typeof cryptoObj.subtle.decrypt === 'function',
  );
}

/** Generate a fresh 256-bit pre-shared pairing key encoded as base64url. */
export function generateE2eePsk(): string {
  const raw = new Uint8Array(new ArrayBuffer(E2EE_PSK_BYTES));
  getCrypto().getRandomValues(raw);
  return encodeBase64Url(raw);
}

/** Generate a fresh 32-byte HKDF salt for a session handshake. */
export function generateE2eeSalt(): Uint8Array<ArrayBuffer> {
  const salt = new Uint8Array(new ArrayBuffer(E2EE_SALT_BYTES));
  getCrypto().getRandomValues(salt);
  return salt;
}

/**
 * Derive a one-way 8-byte base64url identifier for a PSK so the browser can
 * tell the host which pairing key it holds without revealing the key to the relay.
 */
export async function deriveE2eePskId(psk: Uint8Array): Promise<string> {
  if (psk.byteLength !== E2EE_PSK_BYTES) {
    throw new RangeError(`E2EE PSK must be ${E2EE_PSK_BYTES} bytes`);
  }
  const digest = await getCrypto().subtle.digest('SHA-256', concatBytes(PSK_ID_PREFIX, psk));
  return encodeBase64Url(new Uint8Array(digest, 0, E2EE_PSK_ID_BYTES));
}

export interface EphemeralE2eeKeyPair {
  keyPair: E2eeCryptoKeyPair;
  publicKeyBytes: Uint8Array<ArrayBuffer>;
  publicKeyBase64Url: string;
}

/** Generate an ephemeral ECDH P-256 keypair and export its 65-byte raw public key. */
export async function generateE2eeKeyPair(): Promise<EphemeralE2eeKeyPair> {
  const { subtle } = getCrypto();
  const keyPair = (await subtle.generateKey(ECDH_PARAMS, false, [
    'deriveBits',
  ])) as E2eeCryptoKeyPair;
  const rawPublic = await subtle.exportKey('raw', keyPair.publicKey);
  const publicKeyBytes = toOwnedBytes(new Uint8Array(rawPublic));
  if (publicKeyBytes.byteLength !== E2EE_PUBLIC_KEY_BYTES || publicKeyBytes[0] !== 0x04) {
    throw new Error('Unexpected ECDH P-256 raw public key format');
  }
  return {
    keyPair,
    publicKeyBytes,
    publicKeyBase64Url: encodeBase64Url(publicKeyBytes),
  };
}

/**
 * Derive a deterministic 6-character Safety Fingerprint / SAS code from both
 * peers' uncompressed P-256 public keys (`hostPublicKey || clientPublicKey`).
 */
export async function deriveSafetyFingerprint(
  hostPublicKey: Uint8Array,
  clientPublicKey: Uint8Array,
): Promise<string> {
  if (
    hostPublicKey.byteLength !== E2EE_PUBLIC_KEY_BYTES ||
    clientPublicKey.byteLength !== E2EE_PUBLIC_KEY_BYTES
  ) {
    throw new RangeError('Invalid P-256 public key length for safety fingerprint');
  }
  const digest = await getCrypto().subtle.digest(
    'SHA-256',
    concatBytes(SAS_PREFIX, hostPublicKey, clientPublicKey),
  );
  const bytes = new Uint8Array(digest);
  let code = '';
  for (let i = 0; i < E2EE_FINGERPRINT_LENGTH; i += 1) {
    // 32 divides 256 evenly, so taking the low 5 bits has zero modulo bias.
    code += SAS_ALPHABET[bytes[i] & 0x1f];
  }
  return code;
}

function buildIv(channel: number, direction: number, counter: bigint): Uint8Array<ArrayBuffer> {
  if (counter <= 0n || counter > MAX_UINT64) {
    throw new RangeError('E2EE nonce counter out of range');
  }
  const iv = new Uint8Array(new ArrayBuffer(E2EE_IV_BYTES));
  const view = new DataView(iv.buffer);
  view.setUint8(0, channel);
  view.setUint8(1, direction);
  view.setUint16(2, EPOCH_ZERO, false);
  view.setBigUint64(4, counter, false);
  return iv;
}

function parseAndCheckIv(
  iv: Uint8Array,
  expectedChannel: number,
  expectedDirection: number,
  lastCounter: bigint,
): bigint {
  if (iv.byteLength !== E2EE_IV_BYTES) {
    throw new Error('Invalid E2EE IV length');
  }
  const view = new DataView(iv.buffer, iv.byteOffset, iv.byteLength);
  const channel = view.getUint8(0);
  const direction = view.getUint8(1);
  const epoch = view.getUint16(2, false);
  const counter = view.getBigUint64(4, false);
  if (channel !== expectedChannel) {
    throw new Error('E2EE IV channel mismatch');
  }
  if (direction !== expectedDirection) {
    throw new Error('E2EE IV direction mismatch (possible reflection)');
  }
  if (epoch !== EPOCH_ZERO) {
    throw new Error('Unsupported E2EE IV epoch');
  }
  if (counter === 0n || counter <= lastCounter) {
    throw new Error('E2EE nonce replay or out-of-order frame detected');
  }
  return counter;
}

export interface E2eeHandshakeParams {
  role: E2eeRole;
  localKeyPair: E2eeCryptoKeyPair;
  localPublicKey: Uint8Array;
  remotePublicKey: Uint8Array;
  salt: Uint8Array;
  /** Optional 32-byte pre-shared pairing key from `#e2ee=...`. */
  psk?: Uint8Array | null;
}

export interface E2eeEncryptedEnvelope {
  iv: string;
  ciphertext: string;
}

/** Stateful per-stream E2EE cipher with directional AES-256-GCM keys and monotonic nonces. */
export class E2eeSession {
  public readonly role: E2eeRole;
  public readonly fingerprint: string;
  public readonly pskBound: boolean;
  private readonly sendKey: E2eeCryptoKey;
  private readonly recvKey: E2eeCryptoKey;
  private readonly sendDirection: number;
  private readonly recvDirection: number;
  private readonly sendBinAad: Uint8Array<ArrayBuffer>;
  private readonly recvBinAad: Uint8Array<ArrayBuffer>;
  private readonly sendMsgAad: Uint8Array<ArrayBuffer>;
  private readonly recvMsgAad: Uint8Array<ArrayBuffer>;
  private sendBinaryCounter = 0n;
  private recvBinaryCounter = 0n;
  private sendMsgCounter = 0n;
  private recvMsgCounter = 0n;

  constructor(params: {
    role: E2eeRole;
    fingerprint: string;
    pskBound: boolean;
    sendKey: E2eeCryptoKey;
    recvKey: E2eeCryptoKey;
  }) {
    this.role = params.role;
    this.fingerprint = params.fingerprint;
    this.pskBound = params.pskBound;
    this.sendKey = params.sendKey;
    this.recvKey = params.recvKey;
    const isHost = params.role === 'host';
    this.sendDirection = isHost ? E2EE_DIR_HOST_TO_CLIENT : E2EE_DIR_CLIENT_TO_HOST;
    this.recvDirection = isHost ? E2EE_DIR_CLIENT_TO_HOST : E2EE_DIR_HOST_TO_CLIENT;
    this.sendBinAad = isHost ? AAD_BIN_H2C : AAD_BIN_C2H;
    this.recvBinAad = isHost ? AAD_BIN_C2H : AAD_BIN_H2C;
    this.sendMsgAad = isHost ? AAD_MSG_H2C : AAD_MSG_C2H;
    this.recvMsgAad = isHost ? AAD_MSG_C2H : AAD_MSG_H2C;
  }

  /** Encrypt a binary PTY frame into `0xEE || IV(12) || ciphertext+tag`. */
  public async encryptBinary(plaintext: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
    this.sendBinaryCounter += 1n;
    const iv = buildIv(E2EE_CHANNEL_BINARY, this.sendDirection, this.sendBinaryCounter);
    const ciphertext = await getCrypto().subtle.encrypt(
      {
        name: 'AES-GCM',
        iv,
        additionalData: this.sendBinAad,
        tagLength: AES_TAG_BITS,
      },
      this.sendKey,
      toOwnedBytes(plaintext),
    );
    const cipherBytes = new Uint8Array(ciphertext);
    const frame = new Uint8Array(new ArrayBuffer(E2EE_HEADER_BYTES + cipherBytes.byteLength));
    frame[0] = E2EE_MAGIC_BYTE;
    frame.set(iv, 1);
    frame.set(cipherBytes, E2EE_HEADER_BYTES);
    return frame;
  }

  /** Decrypt and authenticate a `0xEE || IV(12) || ciphertext+tag` binary frame. */
  public async decryptBinary(frame: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
    if (frame.byteLength < E2EE_MIN_FRAME_BYTES) {
      throw new Error('Truncated E2EE binary frame');
    }
    if (frame[0] !== E2EE_MAGIC_BYTE) {
      throw new Error('Missing E2EE magic prefix byte');
    }
    const iv = toOwnedBytes(frame.subarray(1, E2EE_HEADER_BYTES));
    const counter = parseAndCheckIv(
      iv,
      E2EE_CHANNEL_BINARY,
      this.recvDirection,
      this.recvBinaryCounter,
    );
    const ciphertext = toOwnedBytes(frame.subarray(E2EE_HEADER_BYTES));
    const plaintext = await getCrypto().subtle.decrypt(
      {
        name: 'AES-GCM',
        iv,
        additionalData: this.recvBinAad,
        tagLength: AES_TAG_BITS,
      },
      this.recvKey,
      ciphertext,
    );
    // Advance anti-replay watermark only after GCM authentication succeeds.
    this.recvBinaryCounter = counter;
    return toOwnedBytes(new Uint8Array(plaintext));
  }

  /** Encrypt a sensitive JSON control message into `{ iv, ciphertext }` (base64url). */
  public async encryptMessage(payload: unknown): Promise<E2eeEncryptedEnvelope> {
    this.sendMsgCounter += 1n;
    const iv = buildIv(E2EE_CHANNEL_JSON, this.sendDirection, this.sendMsgCounter);
    const encoded = toOwnedBytes(encoder.encode(JSON.stringify(payload)));
    const ciphertext = await getCrypto().subtle.encrypt(
      {
        name: 'AES-GCM',
        iv,
        additionalData: this.sendMsgAad,
        tagLength: AES_TAG_BITS,
      },
      this.sendKey,
      encoded,
    );
    return {
      iv: encodeBase64Url(iv),
      ciphertext: encodeBase64Url(new Uint8Array(ciphertext)),
    };
  }

  /** Decrypt and parse a sensitive JSON control message from `{ iv, ciphertext }`. */
  public async decryptMessage<T = Record<string, unknown>>(
    ivBase64Url: string,
    ciphertextBase64Url: string,
  ): Promise<T> {
    const iv = decodeE2eeIv(ivBase64Url);
    if (!iv) throw new Error('Invalid E2EE message IV');
    const ciphertext = decodeBase64Url(ciphertextBase64Url);
    if (!ciphertext || ciphertext.byteLength < 16) {
      throw new Error('Invalid E2EE message ciphertext');
    }
    const counter = parseAndCheckIv(iv, E2EE_CHANNEL_JSON, this.recvDirection, this.recvMsgCounter);
    const plaintext = await getCrypto().subtle.decrypt(
      {
        name: 'AES-GCM',
        iv,
        additionalData: this.recvMsgAad,
        tagLength: AES_TAG_BITS,
      },
      this.recvKey,
      ciphertext,
    );
    // Advance anti-replay watermark only after GCM authentication succeeds.
    this.recvMsgCounter = counter;
    const text = decoder.decode(plaintext);
    return JSON.parse(text) as T;
  }
}

/**
 * Complete ephemeral ECDH P-256 + HKDF-SHA256 key derivation and return a
 * bidirectional `E2eeSession` with distinct directional AES-256-GCM keys.
 */
export async function deriveE2eeSession(params: E2eeHandshakeParams): Promise<E2eeSession> {
  const { role, localKeyPair, localPublicKey, remotePublicKey, salt, psk } = params;
  if (localPublicKey.byteLength !== E2EE_PUBLIC_KEY_BYTES || localPublicKey[0] !== 0x04) {
    throw new RangeError('Invalid local P-256 public key');
  }
  if (remotePublicKey.byteLength !== E2EE_PUBLIC_KEY_BYTES || remotePublicKey[0] !== 0x04) {
    throw new RangeError('Invalid remote P-256 public key');
  }
  if (salt.byteLength !== E2EE_SALT_BYTES) {
    throw new RangeError(`E2EE salt must be ${E2EE_SALT_BYTES} bytes`);
  }
  if (psk && psk.byteLength !== E2EE_PSK_BYTES) {
    throw new RangeError(`E2EE PSK must be ${E2EE_PSK_BYTES} bytes`);
  }

  const { subtle } = getCrypto();
  const importedRemotePublic = await subtle.importKey(
    'raw',
    toOwnedBytes(remotePublicKey),
    ECDH_PARAMS,
    false,
    [],
  );
  const sharedBits = await subtle.deriveBits(
    { name: 'ECDH', public: importedRemotePublic },
    localKeyPair.privateKey,
    ECDH_SHARED_BITS,
  );
  const sharedSecret = new Uint8Array(sharedBits);
  const ikm = psk ? concatBytes(sharedSecret, psk) : toOwnedBytes(sharedSecret);
  const hkdfKey = await subtle.importKey('raw', ikm, 'HKDF', false, ['deriveKey']);

  const hostPublicKey = role === 'host' ? localPublicKey : remotePublicKey;
  const clientPublicKey = role === 'client' ? localPublicKey : remotePublicKey;
  const mode = psk ? 'psk' : 'ecdh';
  const transcript = concatBytes(hostPublicKey, clientPublicKey);
  const ownedSalt = toOwnedBytes(salt);

  const h2cInfo = concatBytes(encoder.encode(`herdr-e2ee-v1:h2c:${mode}:`), transcript);
  const c2hInfo = concatBytes(encoder.encode(`herdr-e2ee-v1:c2h:${mode}:`), transcript);

  const isHost = role === 'host';
  const [hostToClientKey, clientToHostKey, fingerprint] = await Promise.all([
    subtle.deriveKey(
      { name: 'HKDF', hash: 'SHA-256', salt: ownedSalt, info: h2cInfo },
      hkdfKey,
      { name: 'AES-GCM', length: AES_KEY_BITS },
      false,
      isHost ? ['encrypt'] : ['decrypt'],
    ),
    subtle.deriveKey(
      { name: 'HKDF', hash: 'SHA-256', salt: ownedSalt, info: c2hInfo },
      hkdfKey,
      { name: 'AES-GCM', length: AES_KEY_BITS },
      false,
      isHost ? ['decrypt'] : ['encrypt'],
    ),
    deriveSafetyFingerprint(hostPublicKey, clientPublicKey),
  ]);

  return new E2eeSession({
    role,
    fingerprint,
    pskBound: Boolean(psk),
    sendKey: isHost ? hostToClientKey : clientToHostKey,
    recvKey: isHost ? clientToHostKey : hostToClientKey,
  });
}
