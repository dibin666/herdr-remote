// Pure-Node RFC 5389 / RFC 5780 STUN wire codec (IPv4 & IPv6) and AutoNAT v2
// probe packet framing (`HERDR-PROBE1\0<nonce>` -> `HERDR-PROBE-ACK1\0<nonce>`).

import crypto from 'node:crypto';

const STUN_MAGIC_COOKIE = 0x2112a442;
const STUN_HEADER_BYTES = 20;
export const STUN_TX_ID_BYTES = 12;

const STUN_BINDING_REQUEST = 0x0001;
const STUN_BINDING_SUCCESS = 0x0101;
const STUN_BINDING_ERROR = 0x0111;

const STUN_ATTR_MAPPED_ADDRESS = 0x0001;
const STUN_ATTR_CHANGE_REQUEST = 0x0003;
const STUN_ATTR_SOURCE_ADDRESS = 0x0004;
const STUN_ATTR_CHANGED_ADDRESS = 0x0005;
const STUN_ATTR_ERROR_CODE = 0x0009;
const STUN_ATTR_XOR_MAPPED_ADDRESS = 0x0020;
const STUN_ATTR_RESPONSE_ORIGIN = 0x802b;
const STUN_ATTR_OTHER_ADDRESS = 0x802c;

const STUN_CHANGE_IP_FLAG = 0x04;
const STUN_CHANGE_PORT_FLAG = 0x02;

const STUN_FAMILY_IPV4 = 0x01;
const STUN_FAMILY_IPV6 = 0x02;

const PROBE_REQUEST_PREFIX = Buffer.from('HERDR-PROBE1\0', 'ascii');
const PROBE_ACK_PREFIX = Buffer.from('HERDR-PROBE-ACK1\0', 'ascii');
const MAX_PROBE_NONCE_BYTES = 128;

export interface StunAddress {
  ip: string;
  port: number;
  family: 'IPv4' | 'IPv6';
}

export interface ParsedStunResponse {
  type: 'success' | 'error';
  transactionId: Buffer;
  mappedAddress?: StunAddress;
  responseOrigin?: StunAddress;
  otherAddress?: StunAddress;
  errorCode?: number;
  errorReason?: string;
}

/** Format 16 raw bytes as a canonical RFC 5952 compressed IPv6 string. */
function formatIpv6Bytes(bytes: Uint8Array): string {
  const groups: number[] = [];
  for (let i = 0; i < 16; i += 2) {
    groups.push((bytes[i] << 8) | bytes[i + 1]);
  }

  let bestStart = -1;
  let bestLen = 0;
  let curStart = -1;
  let curLen = 0;
  for (let i = 0; i < 8; i += 1) {
    if (groups[i] === 0) {
      if (curStart === -1) curStart = i;
      curLen += 1;
      if (curLen > bestLen) {
        bestStart = curStart;
        bestLen = curLen;
      }
    } else {
      curStart = -1;
      curLen = 0;
    }
  }

  if (bestLen < 2) {
    return groups.map((g) => g.toString(16)).join(':');
  }
  const left = groups
    .slice(0, bestStart)
    .map((g) => g.toString(16))
    .join(':');
  const right = groups
    .slice(bestStart + bestLen)
    .map((g) => g.toString(16))
    .join(':');
  return `${left}::${right}`;
}

function decodeStunAddressAttr(value: Buffer, xorMask: Buffer | null): StunAddress | null {
  if (value.length < 8) return null;
  const familyByte = value[1];
  const rawPort = value.readUInt16BE(2);
  const port = xorMask ? rawPort ^ xorMask.readUInt16BE(0) : rawPort;

  if (familyByte === STUN_FAMILY_IPV4) {
    if (value.length < 8) return null;
    const b0 = xorMask ? value[4] ^ xorMask[0] : value[4];
    const b1 = xorMask ? value[5] ^ xorMask[1] : value[5];
    const b2 = xorMask ? value[6] ^ xorMask[2] : value[6];
    const b3 = xorMask ? value[7] ^ xorMask[3] : value[7];
    return { ip: `${b0}.${b1}.${b2}.${b3}`, port, family: 'IPv4' };
  }

  if (familyByte === STUN_FAMILY_IPV6) {
    if (value.length < 20) return null;
    const addr = new Uint8Array(16);
    for (let i = 0; i < 16; i += 1) {
      addr[i] = xorMask ? value[4 + i] ^ xorMask[i] : value[4 + i];
    }
    return { ip: formatIpv6Bytes(addr), port, family: 'IPv6' };
  }

  return null;
}

/** Build an RFC 5389 / RFC 5780 STUN Binding Request with optional CHANGE-REQUEST. */
export function buildStunBindingRequest(
  txId: Buffer,
  options: { changeIp?: boolean; changePort?: boolean } = {},
): Buffer {
  const flags =
    (options.changeIp ? STUN_CHANGE_IP_FLAG : 0) | (options.changePort ? STUN_CHANGE_PORT_FLAG : 0);
  const attrBytes = flags !== 0 ? 8 : 0;
  const buf = Buffer.alloc(STUN_HEADER_BYTES + attrBytes);
  buf.writeUInt16BE(STUN_BINDING_REQUEST, 0);
  buf.writeUInt16BE(attrBytes, 2);
  buf.writeUInt32BE(STUN_MAGIC_COOKIE, 4);
  txId.copy(buf, 8, 0, STUN_TX_ID_BYTES);

  if (flags !== 0) {
    buf.writeUInt16BE(STUN_ATTR_CHANGE_REQUEST, 20);
    buf.writeUInt16BE(4, 22);
    buf.writeUInt32BE(flags, 24);
  }
  return buf;
}

/** Parse an RFC 5389 / RFC 5780 STUN Binding Success or Error response. */
export function parseStunResponse(
  packet: Buffer,
  expectedTxId?: Buffer,
): ParsedStunResponse | null {
  if (packet.length < STUN_HEADER_BYTES) return null;
  const msgType = packet.readUInt16BE(0);
  if (msgType !== STUN_BINDING_SUCCESS && msgType !== STUN_BINDING_ERROR) return null;
  const bodyLength = packet.readUInt16BE(2);
  if (bodyLength % 4 !== 0 || STUN_HEADER_BYTES + bodyLength > packet.length) return null;
  if (packet.readUInt32BE(4) !== STUN_MAGIC_COOKIE) return null;

  const txId = packet.subarray(8, 20);
  if (expectedTxId && !txId.equals(expectedTxId)) return null;

  // XOR mask is the 4-byte magic cookie followed by the 12-byte transaction ID.
  const xorMask = packet.subarray(4, 20);
  const result: ParsedStunResponse = {
    type: msgType === STUN_BINDING_SUCCESS ? 'success' : 'error',
    transactionId: Buffer.from(txId),
  };

  let mappedFallback: StunAddress | undefined;
  let originFallback: StunAddress | undefined;
  let otherFallback: StunAddress | undefined;

  let offset = STUN_HEADER_BYTES;
  const end = STUN_HEADER_BYTES + bodyLength;
  while (offset + 4 <= end) {
    const attrType = packet.readUInt16BE(offset);
    const attrLen = packet.readUInt16BE(offset + 2);
    if (offset + 4 + attrLen > end) break;
    const value = packet.subarray(offset + 4, offset + 4 + attrLen);

    if (attrType === STUN_ATTR_XOR_MAPPED_ADDRESS) {
      const addr = decodeStunAddressAttr(value, xorMask);
      if (addr) result.mappedAddress = addr;
    } else if (attrType === STUN_ATTR_MAPPED_ADDRESS) {
      const addr = decodeStunAddressAttr(value, null);
      if (addr) mappedFallback = addr;
    } else if (attrType === STUN_ATTR_RESPONSE_ORIGIN) {
      const addr = decodeStunAddressAttr(value, null);
      if (addr) result.responseOrigin = addr;
    } else if (attrType === STUN_ATTR_SOURCE_ADDRESS) {
      const addr = decodeStunAddressAttr(value, null);
      if (addr) originFallback = addr;
    } else if (attrType === STUN_ATTR_OTHER_ADDRESS) {
      const addr = decodeStunAddressAttr(value, null);
      if (addr) result.otherAddress = addr;
    } else if (attrType === STUN_ATTR_CHANGED_ADDRESS) {
      const addr = decodeStunAddressAttr(value, null);
      if (addr) otherFallback = addr;
    } else if (attrType === STUN_ATTR_ERROR_CODE && value.length >= 4) {
      const errorClass = value[2] & 0x07;
      const errorNumber = value[3];
      result.errorCode = errorClass * 100 + errorNumber;
      result.errorReason = value.subarray(4).toString('utf8');
    }

    offset += 4 + ((attrLen + 3) & ~3);
  }

  result.mappedAddress ??= mappedFallback;
  result.responseOrigin ??= originFallback;
  result.otherAddress ??= otherFallback;
  return result;
}

function toNonceBuffer(nonce: string | Buffer): Buffer {
  return Buffer.isBuffer(nonce) ? nonce : Buffer.from(nonce, 'utf8');
}

export function encodeProbeRequest(nonce: string | Buffer): Buffer {
  const nonceBuf = toNonceBuffer(nonce);
  return Buffer.concat([PROBE_REQUEST_PREFIX, nonceBuf]);
}

export function decodeProbeRequest(packet: Buffer): Buffer | null {
  if (packet.length <= PROBE_REQUEST_PREFIX.length) return null;
  if (!packet.subarray(0, PROBE_REQUEST_PREFIX.length).equals(PROBE_REQUEST_PREFIX)) return null;
  const nonce = packet.subarray(PROBE_REQUEST_PREFIX.length);
  if (nonce.length === 0 || nonce.length > MAX_PROBE_NONCE_BYTES) return null;
  return nonce;
}

export function encodeProbeAck(nonce: string | Buffer): Buffer {
  const nonceBuf = toNonceBuffer(nonce);
  return Buffer.concat([PROBE_ACK_PREFIX, nonceBuf]);
}

export function decodeProbeAck(packet: Buffer): Buffer | null {
  if (packet.length <= PROBE_ACK_PREFIX.length) return null;
  if (!packet.subarray(0, PROBE_ACK_PREFIX.length).equals(PROBE_ACK_PREFIX)) return null;
  const nonce = packet.subarray(PROBE_ACK_PREFIX.length);
  if (nonce.length === 0 || nonce.length > MAX_PROBE_NONCE_BYTES) return null;
  return nonce;
}

export function constantTimeEqual(a: Buffer, b: Buffer): boolean {
  if (a.length !== b.length || a.length === 0) return false;
  return crypto.timingSafeEqual(a, b);
}
