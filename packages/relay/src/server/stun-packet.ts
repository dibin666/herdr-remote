// Pure-Node RFC 5389 / RFC 8489 + RFC 5780 STUN packet parser and builder.
// Supports IPv4 and IPv6 address attributes, CHANGE-REQUEST, RESPONSE-ORIGIN,
// OTHER-ADDRESS, ERROR-CODE, UNKNOWN-ATTRIBUTES, and SOFTWARE.

import crypto from 'node:crypto';
import {
  type IpFamily,
  formatIpv4Bytes,
  formatIpv6Bytes,
  normalizeIpAddress,
  parseIpv4Bytes,
  parseIpv6Bytes,
} from './ip-address.js';

export { formatIpv4Bytes, formatIpv6Bytes, normalizeIpAddress, parseIpv4Bytes, parseIpv6Bytes };

const STUN_HEADER_BYTES = 20;
const STUN_TRANSACTION_ID_BYTES = 12;
export const STUN_MAGIC_COOKIE = 0x2112a442;

export const STUN_BINDING_REQUEST = 0x0001;
export const STUN_BINDING_RESPONSE = 0x0101;
export const STUN_BINDING_ERROR_RESPONSE = 0x0111;

const STUN_ATTR_MAPPED_ADDRESS = 0x0001;
export const STUN_ATTR_CHANGE_REQUEST = 0x0003;
const STUN_ATTR_ERROR_CODE = 0x0009;
const STUN_ATTR_UNKNOWN_ATTRIBUTES = 0x000a;
export const STUN_ATTR_XOR_MAPPED_ADDRESS = 0x0020;
const STUN_ATTR_SOFTWARE = 0x8022;
const STUN_ATTR_RESPONSE_ORIGIN = 0x802b;
const STUN_ATTR_OTHER_ADDRESS = 0x802c;

const STUN_CHANGE_IP_FLAG = 0x04;
const STUN_CHANGE_PORT_FLAG = 0x02;

const STUN_FAMILY_IPV4 = 0x01;
const STUN_FAMILY_IPV6 = 0x02;

export const STUN_ERROR_BAD_REQUEST = 400;
export const STUN_ERROR_UNKNOWN_ATTRIBUTE = 420;

const STUN_ATTR_HEADER_BYTES = 4;
const STUN_MAX_PORT = 65_535;
const STUN_MAX_SOFTWARE_BYTES = 128;
const STUN_MAX_REASON_BYTES = 256;

const DEFAULT_ERROR_REASONS: Record<number, string> = {
  [STUN_ERROR_BAD_REQUEST]: 'Bad Request',
  [STUN_ERROR_UNKNOWN_ATTRIBUTE]: 'Unknown Attribute',
};

export interface StunEndpoint {
  address: string;
  port: number;
}

interface StunAddress extends StunEndpoint {
  family: IpFamily;
}

interface StunChangeRequest {
  changeIp: boolean;
  changePort: boolean;
}

interface StunErrorCode {
  code: number;
  reason: string;
}

export interface ParsedStunPacket {
  messageType: number;
  transactionId: Buffer;
  xorMappedAddress?: StunAddress;
  mappedAddress?: StunAddress;
  responseOrigin?: StunAddress;
  otherAddress?: StunAddress;
  changeRequest?: StunChangeRequest;
  errorCode?: StunErrorCode;
  unknownAttributes?: number[];
  software?: string;
  /** Comprehension-required (< 0x8000) attribute types not understood by this parser. */
  unrecognizedRequiredAttributes: number[];
}

export interface BuildStunRequestOptions {
  transactionId?: Buffer;
  changeIp?: boolean;
  changePort?: boolean;
  software?: string;
}

export interface BuildStunResponseExtra {
  includeMappedAddress?: boolean;
  responseOrigin?: StunEndpoint | null;
  otherAddress?: StunEndpoint | null;
  software?: string;
}

export interface BuildStunErrorOptions {
  transactionId: Buffer;
  code: number;
  reason?: string;
  unknownAttributes?: number[];
  responseOrigin?: StunEndpoint | null;
  software?: string;
}

function encodeTlv(type: number, value: Buffer): Buffer {
  const pad = (4 - (value.length % 4)) % 4;
  const out = Buffer.alloc(STUN_ATTR_HEADER_BYTES + value.length + pad);
  out.writeUInt16BE(type, 0);
  out.writeUInt16BE(value.length, 2);
  value.copy(out, STUN_ATTR_HEADER_BYTES);
  return out;
}

function encodeAddressAttr(
  type: number,
  endpoint: StunEndpoint,
  xorMask: Buffer | null,
): Buffer | null {
  if (!Number.isInteger(endpoint.port) || endpoint.port < 0 || endpoint.port > STUN_MAX_PORT) {
    return null;
  }
  const normalized = normalizeIpAddress(endpoint.address);
  if (!normalized) return null;

  const value = Buffer.allocUnsafe(4 + normalized.bytes.length);
  value.writeUInt8(0, 0);
  value.writeUInt8(normalized.family === 'ipv4' ? STUN_FAMILY_IPV4 : STUN_FAMILY_IPV6, 1);
  const encodedPort = xorMask ? endpoint.port ^ (STUN_MAGIC_COOKIE >>> 16) : endpoint.port;
  value.writeUInt16BE(encodedPort, 2);

  for (let i = 0; i < normalized.bytes.length; i += 1) {
    value[4 + i] = xorMask ? normalized.bytes[i] ^ xorMask[i] : normalized.bytes[i];
  }
  return encodeTlv(type, value);
}

function decodeAddressAttr(value: Buffer, xorMask: Buffer | null): StunAddress | null {
  if (value.length < 4) return null;
  const familyCode = value.readUInt8(1);
  const expectedLen =
    familyCode === STUN_FAMILY_IPV4 ? 8 : familyCode === STUN_FAMILY_IPV6 ? 20 : 0;
  if (expectedLen === 0 || value.length !== expectedLen) return null;

  const rawPort = value.readUInt16BE(2);
  const port = xorMask ? rawPort ^ (STUN_MAGIC_COOKIE >>> 16) : rawPort;
  const addrLen = expectedLen - 4;
  const addrBytes = new Uint8Array(addrLen);
  for (let i = 0; i < addrLen; i += 1) {
    addrBytes[i] = xorMask ? value[4 + i] ^ xorMask[i] : value[4 + i];
  }
  return familyCode === STUN_FAMILY_IPV4
    ? { address: formatIpv4Bytes(addrBytes), port, family: 'ipv4' }
    : { address: formatIpv6Bytes(addrBytes), port, family: 'ipv6' };
}

function encodeSoftwareAttr(software: string): Buffer | null {
  const trimmed = software.trim();
  if (!trimmed) return null;
  const raw = Buffer.from(trimmed, 'utf8').subarray(0, STUN_MAX_SOFTWARE_BYTES);
  return encodeTlv(STUN_ATTR_SOFTWARE, raw);
}

function assembleStunMessage(
  messageType: number,
  transactionId: Buffer,
  attrs: Buffer[],
): Buffer | null {
  if (transactionId.length !== STUN_TRANSACTION_ID_BYTES) return null;
  let bodyLength = 0;
  for (const attr of attrs) bodyLength += attr.length;
  if (bodyLength > 0xffff || bodyLength % 4 !== 0) return null;

  const packet = Buffer.allocUnsafe(STUN_HEADER_BYTES + bodyLength);
  packet.writeUInt16BE(messageType, 0);
  packet.writeUInt16BE(bodyLength, 2);
  packet.writeUInt32BE(STUN_MAGIC_COOKIE, 4);
  transactionId.copy(packet, 8, 0, STUN_TRANSACTION_ID_BYTES);

  let offset = STUN_HEADER_BYTES;
  for (const attr of attrs) {
    attr.copy(packet, offset);
    offset += attr.length;
  }
  return packet;
}

function makeXorMask(transactionId: Buffer): Buffer {
  const mask = Buffer.allocUnsafe(16);
  mask.writeUInt32BE(STUN_MAGIC_COOKIE, 0);
  transactionId.copy(mask, 4, 0, STUN_TRANSACTION_ID_BYTES);
  return mask;
}

/** Parse any RFC 5389 / RFC 5780 STUN message into structured attributes, else null. */
export function parseStunPacket(packet: Buffer): ParsedStunPacket | null {
  if (packet.length < STUN_HEADER_BYTES) return null;
  const messageType = packet.readUInt16BE(0);
  // RFC 5389 §6: top two bits must be zero.
  if ((messageType & 0xc000) !== 0) return null;
  const bodyLength = packet.readUInt16BE(2);
  if (bodyLength % 4 !== 0 || packet.length !== STUN_HEADER_BYTES + bodyLength) return null;
  if (packet.readUInt32BE(4) !== STUN_MAGIC_COOKIE) return null;

  const transactionId = Buffer.from(packet.subarray(8, STUN_HEADER_BYTES));
  const xorMask = packet.subarray(4, STUN_HEADER_BYTES);
  const result: ParsedStunPacket = {
    messageType,
    transactionId,
    unrecognizedRequiredAttributes: [],
  };

  let offset = STUN_HEADER_BYTES;
  while (offset < packet.length) {
    if (offset + STUN_ATTR_HEADER_BYTES > packet.length) return null;
    const attrType = packet.readUInt16BE(offset);
    const attrLen = packet.readUInt16BE(offset + 2);
    const valueStart = offset + STUN_ATTR_HEADER_BYTES;
    const valueEnd = valueStart + attrLen;
    const paddedEnd = valueEnd + ((4 - (attrLen % 4)) % 4);
    if (paddedEnd > packet.length) return null;
    const value = packet.subarray(valueStart, valueEnd);

    switch (attrType) {
      case STUN_ATTR_XOR_MAPPED_ADDRESS: {
        const addr = decodeAddressAttr(value, xorMask);
        if (addr) result.xorMappedAddress = addr;
        break;
      }
      case STUN_ATTR_MAPPED_ADDRESS: {
        const addr = decodeAddressAttr(value, null);
        if (addr) result.mappedAddress = addr;
        break;
      }
      case STUN_ATTR_RESPONSE_ORIGIN: {
        const addr = decodeAddressAttr(value, null);
        if (addr) result.responseOrigin = addr;
        break;
      }
      case STUN_ATTR_OTHER_ADDRESS: {
        const addr = decodeAddressAttr(value, null);
        if (addr) result.otherAddress = addr;
        break;
      }
      case STUN_ATTR_CHANGE_REQUEST: {
        if (value.length !== 4) return null;
        const flags = value.readUInt32BE(0);
        result.changeRequest = {
          changeIp: (flags & STUN_CHANGE_IP_FLAG) !== 0,
          changePort: (flags & STUN_CHANGE_PORT_FLAG) !== 0,
        };
        break;
      }
      case STUN_ATTR_ERROR_CODE: {
        if (value.length < 4) return null;
        const errClass = value.readUInt8(2) & 0x07;
        const errNumber = value.readUInt8(3);
        if (errClass < 3 || errClass > 6 || errNumber > 99) return null;
        result.errorCode = {
          code: errClass * 100 + errNumber,
          reason: value.subarray(4).toString('utf8'),
        };
        break;
      }
      case STUN_ATTR_UNKNOWN_ATTRIBUTES: {
        if (value.length % 2 !== 0) return null;
        const types: number[] = [];
        for (let i = 0; i < value.length; i += 2) {
          types.push(value.readUInt16BE(i));
        }
        result.unknownAttributes = types;
        break;
      }
      case STUN_ATTR_SOFTWARE: {
        result.software = value.toString('utf8');
        break;
      }
      default: {
        if (attrType < 0x8000) {
          result.unrecognizedRequiredAttributes.push(attrType);
        }
        break;
      }
    }
    offset = paddedEnd;
  }

  return result;
}

/** Extract the 12-byte transaction ID of a valid STUN Binding Request, else null. */
export function parseStunBindingRequest(packet: Buffer): Buffer | null {
  const parsed = parseStunPacket(packet);
  if (!parsed || parsed.messageType !== STUN_BINDING_REQUEST) return null;
  return parsed.transactionId;
}

/** Build a STUN Binding Request with optional RFC 5780 CHANGE-REQUEST flags. */
export function buildStunBindingRequest(options: BuildStunRequestOptions = {}): {
  packet: Buffer;
  transactionId: Buffer;
} {
  const transactionId = options.transactionId ?? crypto.randomBytes(STUN_TRANSACTION_ID_BYTES);
  if (transactionId.length !== STUN_TRANSACTION_ID_BYTES) {
    throw new RangeError('STUN transactionId must be 12 bytes');
  }
  const attrs: Buffer[] = [];
  if (options.changeIp || options.changePort) {
    const flags =
      (options.changeIp ? STUN_CHANGE_IP_FLAG : 0) |
      (options.changePort ? STUN_CHANGE_PORT_FLAG : 0);
    const value = Buffer.allocUnsafe(4);
    value.writeUInt32BE(flags, 0);
    attrs.push(encodeTlv(STUN_ATTR_CHANGE_REQUEST, value));
  }
  if (options.software) {
    const sw = encodeSoftwareAttr(options.software);
    if (sw) attrs.push(sw);
  }
  const packet = assembleStunMessage(STUN_BINDING_REQUEST, transactionId, attrs);
  if (!packet) throw new Error('Failed to assemble STUN Binding Request');
  return { packet, transactionId };
}

/**
 * Build an RFC 5389 / RFC 5780 Binding Success Response.
 * Always places XOR-MAPPED-ADDRESS first (offset 20) for compatibility with
 * minimal STUN clients and existing tests.
 */
export function buildStunBindingResponse(
  transactionId: Buffer,
  remoteAddress: string,
  remotePort: number,
  extra: BuildStunResponseExtra = {},
): Buffer | null {
  if (transactionId.length !== STUN_TRANSACTION_ID_BYTES) return null;
  const xorMask = makeXorMask(transactionId);
  const xorMapped = encodeAddressAttr(
    STUN_ATTR_XOR_MAPPED_ADDRESS,
    { address: remoteAddress, port: remotePort },
    xorMask,
  );
  if (!xorMapped) return null;

  const attrs: Buffer[] = [xorMapped];

  if (extra.includeMappedAddress) {
    const mapped = encodeAddressAttr(
      STUN_ATTR_MAPPED_ADDRESS,
      { address: remoteAddress, port: remotePort },
      null,
    );
    if (mapped) attrs.push(mapped);
  }
  if (extra.responseOrigin) {
    const origin = encodeAddressAttr(STUN_ATTR_RESPONSE_ORIGIN, extra.responseOrigin, null);
    if (origin) attrs.push(origin);
  }
  if (extra.otherAddress) {
    const other = encodeAddressAttr(STUN_ATTR_OTHER_ADDRESS, extra.otherAddress, null);
    if (other) attrs.push(other);
  }
  if (extra.software) {
    const sw = encodeSoftwareAttr(extra.software);
    if (sw) attrs.push(sw);
  }

  return assembleStunMessage(STUN_BINDING_RESPONSE, transactionId, attrs);
}

/** Build an RFC 5389 Binding Error Response (0x0111) with ERROR-CODE. */
export function buildStunErrorResponse(options: BuildStunErrorOptions): Buffer | null {
  const { transactionId, code } = options;
  if (transactionId.length !== STUN_TRANSACTION_ID_BYTES) return null;
  if (!Number.isInteger(code) || code < 300 || code > 699) return null;

  const reasonText = (options.reason ?? DEFAULT_ERROR_REASONS[code] ?? 'Error').trim();
  const reasonBytes = Buffer.from(reasonText, 'utf8').subarray(0, STUN_MAX_REASON_BYTES);
  const errValue = Buffer.allocUnsafe(4 + reasonBytes.length);
  errValue.writeUInt16BE(0, 0);
  errValue.writeUInt8(Math.floor(code / 100), 2);
  errValue.writeUInt8(code % 100, 3);
  reasonBytes.copy(errValue, 4);

  const attrs: Buffer[] = [encodeTlv(STUN_ATTR_ERROR_CODE, errValue)];

  if (options.unknownAttributes && options.unknownAttributes.length > 0) {
    const unknownVal = Buffer.allocUnsafe(options.unknownAttributes.length * 2);
    for (let i = 0; i < options.unknownAttributes.length; i += 1) {
      unknownVal.writeUInt16BE(options.unknownAttributes[i] & 0xffff, i * 2);
    }
    attrs.push(encodeTlv(STUN_ATTR_UNKNOWN_ATTRIBUTES, unknownVal));
  }
  if (options.responseOrigin) {
    const origin = encodeAddressAttr(STUN_ATTR_RESPONSE_ORIGIN, options.responseOrigin, null);
    if (origin) attrs.push(origin);
  }
  if (options.software) {
    const sw = encodeSoftwareAttr(options.software);
    if (sw) attrs.push(sw);
  }

  return assembleStunMessage(STUN_BINDING_ERROR_RESPONSE, transactionId, attrs);
}
