// Pure-Node ECDSA P-256 self-signed X.509 v3 certificate generator for WebTransport.
//
// Browsers accepting `serverCertificateHashes` enforce ECDSA / RSA certs with a
// validity period of at most 14 days. Building the minimal DER directly with
// `node:crypto` avoids spawning `openssl` and works identically on Linux, macOS
// and Windows.

import crypto from 'node:crypto';

/** Keep well below the W3C WebTransport 14-day validity ceiling. */
const DEFAULT_VALIDITY_DAYS = 10;
/** Backdate `notBefore` slightly so minor clock skew never rejects a fresh cert. */
const CLOCK_SKEW_MARGIN_MS = 5 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface WebTransportCertificate {
  certPem: string;
  privPem: string;
  /** Standard base64 SHA-256 digest of the DER-encoded X.509 certificate. */
  hashBase64: string;
  expiresAtMs: number;
}

function derLength(length: number): Buffer {
  if (length < 0x80) return Buffer.from([length]);
  const bytes: number[] = [];
  let value = length;
  while (value > 0) {
    bytes.unshift(value & 0xff);
    value >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTag(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLength(content.length), content]);
}

function derSeq(...items: Buffer[]): Buffer {
  return derTag(0x30, Buffer.concat(items));
}

function derSet(...items: Buffer[]): Buffer {
  return derTag(0x31, Buffer.concat(items));
}

function derInt(input: Buffer | number[]): Buffer {
  let bytes = Buffer.isBuffer(input) ? input : Buffer.from(input);
  while (bytes.length > 1 && bytes[0] === 0 && (bytes[1] & 0x80) === 0) {
    bytes = bytes.subarray(1);
  }
  if (bytes[0] & 0x80) bytes = Buffer.concat([Buffer.from([0x00]), bytes]);
  return derTag(0x02, bytes);
}

function derBitString(content: Buffer, unusedBits = 0): Buffer {
  return derTag(0x03, Buffer.concat([Buffer.from([unusedBits]), content]));
}

function derOctetString(content: Buffer): Buffer {
  return derTag(0x04, content);
}

function derBool(value: boolean): Buffer {
  return derTag(0x01, Buffer.from([value ? 0xff : 0x00]));
}

function derContext(tagNumber: number, content: Buffer): Buffer {
  return derTag(0xa0 | tagNumber, content);
}

function derOid(dotted: string): Buffer {
  const parts = dotted.split('.').map(Number);
  const out = [parts[0] * 40 + parts[1]];
  for (let i = 2; i < parts.length; i += 1) {
    let value = parts[i];
    const encoded = [value & 0x7f];
    value >>= 7;
    while (value > 0) {
      encoded.unshift((value & 0x7f) | 0x80);
      value >>= 7;
    }
    out.push(...encoded);
  }
  return derTag(0x06, Buffer.from(out));
}

function derUtf8String(text: string): Buffer {
  return derTag(0x0c, Buffer.from(text, 'utf8'));
}

function derUtcTime(date: Date): Buffer {
  const pad = (n: number) => String(n).padStart(2, '0');
  const formatted =
    String(date.getUTCFullYear()).slice(-2) +
    pad(date.getUTCMonth() + 1) +
    pad(date.getUTCDate()) +
    pad(date.getUTCHours()) +
    pad(date.getUTCMinutes()) +
    pad(date.getUTCSeconds()) +
    'Z';
  return derTag(0x17, Buffer.from(formatted, 'ascii'));
}

export function generateWebTransportCert(
  validityDays = DEFAULT_VALIDITY_DAYS,
): WebTransportCertificate {
  const clampedDays = Math.max(1, Math.min(13, Math.floor(validityDays)));
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
  });
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
  const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;

  const nowMs = Date.now();
  const notBefore = new Date(nowMs - CLOCK_SKEW_MARGIN_MS);
  const expiresAtMs = nowMs + clampedDays * DAY_MS;
  const notAfter = new Date(expiresAtMs);

  const serial = crypto.randomBytes(16);
  serial[0] &= 0x7f;
  if (serial[0] === 0) serial[0] = 1;

  // ecdsa-with-SHA256 = 1.2.840.10045.4.3.2
  const sigAlg = derSeq(derOid('1.2.840.10045.4.3.2'));
  const subject = derSeq(derSet(derSeq(derOid('2.5.4.3'), derUtf8String('herdr-remote'))));
  const validity = derSeq(derUtcTime(notBefore), derUtcTime(notAfter));

  // X.509 v3 extensions required by BoringSSL/quiche ProofSourceX509.
  const extBasicConstraints = derSeq(derOid('2.5.29.19'), derBool(true), derOctetString(derSeq()));
  const extKeyUsage = derSeq(
    derOid('2.5.29.15'),
    derBool(true),
    derOctetString(derBitString(Buffer.from([0x80]), 7)), // digitalSignature
  );
  const extExtendedKeyUsage = derSeq(
    derOid('2.5.29.37'),
    derOctetString(derSeq(derOid('1.3.6.1.5.5.7.3.1'))), // serverAuth
  );
  const extSan = derSeq(
    derOid('2.5.29.17'),
    derOctetString(
      derSeq(
        derTag(0x82, Buffer.from('localhost', 'ascii')),
        derTag(0x87, Buffer.from([127, 0, 0, 1])),
      ),
    ),
  );
  const extensions = derContext(
    3,
    derSeq(extBasicConstraints, extKeyUsage, extExtendedKeyUsage, extSan),
  );

  const tbsCertificate = derSeq(
    derContext(0, derInt([0x02])), // v3
    derInt(serial),
    sigAlg,
    subject,
    validity,
    subject,
    spkiDer,
    extensions,
  );
  const signature = crypto.sign('sha256', tbsCertificate, privateKey);
  const certDer = derSeq(tbsCertificate, sigAlg, derBitString(signature));

  const pemLines = certDer.toString('base64').match(/.{1,64}/g) ?? [];
  const certPem = `-----BEGIN CERTIFICATE-----\n${pemLines.join('\n')}\n-----END CERTIFICATE-----\n`;
  const hashBase64 = crypto.createHash('sha256').update(certDer).digest('base64');

  return { certPem, privPem, hashBase64, expiresAtMs };
}
