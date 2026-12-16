// Pure-Node strict IPv4 / IPv6 literal parser, normalizer, and RFC 5952 formatter
// shared by the relay's STUN packet codec, STUN server, and AutoNAT dial-back prober.

const DECIMAL_OCTET_PATTERN = /^(?:0|[1-9]\d{0,2})$/;
const HEX_GROUP_PATTERN = /^[0-9a-fA-F]{1,4}$/;

export type IpFamily = 'ipv4' | 'ipv6';

export interface NormalizedIp {
  address: string;
  family: IpFamily;
  bytes: Uint8Array;
}

/** Parse a strict dotted-decimal IPv4 string (unwrapping ::ffff: if present). */
export function parseIpv4Bytes(address: string): Uint8Array | null {
  const trimmed = address.trim();
  const normalized = trimmed.toLowerCase().startsWith('::ffff:') ? trimmed.slice(7) : trimmed;
  const parts = normalized.split('.');
  if (parts.length !== 4) return null;
  const out = new Uint8Array(4);
  for (let i = 0; i < 4; i += 1) {
    if (!DECIMAL_OCTET_PATTERN.test(parts[i])) return null;
    const n = Number(parts[i]);
    if (n > 255) return null;
    out[i] = n;
  }
  return out;
}

/** Parse an IPv6 string (handling :: compression, optional zone ID, and embedded IPv4). */
export function parseIpv6Bytes(
  address: string,
  options?: { allowZoneId?: boolean },
): Uint8Array | null {
  const trimmed = address.trim();
  const zoneIndex = trimmed.indexOf('%');
  if (zoneIndex !== -1 && options?.allowZoneId === false) return null;
  const clean = zoneIndex === -1 ? trimmed : trimmed.slice(0, zoneIndex);
  if (!clean.includes(':')) return null;

  // Handle dotted-quad IPv4 suffix (e.g., ::ffff:192.0.2.1 or 64:ff9b::192.0.2.1).
  let expanded = clean;
  const lastColon = clean.lastIndexOf(':');
  const tail = clean.slice(lastColon + 1);
  if (tail.includes('.')) {
    const v4 = parseIpv4Bytes(tail);
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    expanded = `${clean.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = expanded.split('::');
  if (halves.length > 2) return null;

  const parseGroups = (part: string): number[] | null => {
    if (!part) return [];
    const groups = part.split(':');
    const values: number[] = [];
    for (const group of groups) {
      if (!HEX_GROUP_PATTERN.test(group)) return null;
      values.push(Number.parseInt(group, 16));
    }
    return values;
  };

  const left = parseGroups(halves[0]);
  const right = halves.length === 2 ? parseGroups(halves[1]) : [];
  if (!left || !right) return null;

  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;

  const groups = [...left, ...new Array<number>(missing).fill(0), ...right];
  const out = new Uint8Array(16);
  for (let i = 0; i < 8; i += 1) {
    out[i * 2] = (groups[i] >> 8) & 0xff;
    out[i * 2 + 1] = groups[i] & 0xff;
  }
  return out;
}

export function formatIpv4Bytes(bytes: Uint8Array): string {
  return `${bytes[0]}.${bytes[1]}.${bytes[2]}.${bytes[3]}`;
}

/** Format 16 IPv6 bytes in canonical RFC 5952 compressed lowercase hex. */
export function formatIpv6Bytes(bytes: Uint8Array): string {
  const groups = new Array<number>(8);
  for (let i = 0; i < 8; i += 1) {
    groups[i] = (bytes[i * 2] << 8) | bytes[i * 2 + 1];
  }

  let bestStart = -1;
  let bestLen = 1;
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

  if (bestStart === -1) {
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

function isIpv4MappedV6Bytes(bytes: Uint8Array): boolean {
  for (let i = 0; i < 10; i += 1) {
    if (bytes[i] !== 0) return false;
  }
  return bytes[10] === 0xff && bytes[11] === 0xff;
}

/** Normalize an IPv4 or IPv6 literal, unwrapping IPv4-mapped IPv6 (::ffff:0:0/96) to IPv4. */
export function normalizeIpAddress(
  address: string,
  options?: { allowZoneId?: boolean },
): NormalizedIp | null {
  const v4 = parseIpv4Bytes(address);
  if (v4) {
    return { address: formatIpv4Bytes(v4), family: 'ipv4', bytes: v4 };
  }
  const v6 = parseIpv6Bytes(address, options);
  if (!v6) return null;
  if (isIpv4MappedV6Bytes(v6)) {
    const mapped = v6.subarray(12, 16);
    return { address: formatIpv4Bytes(mapped), family: 'ipv4', bytes: new Uint8Array(mapped) };
  }
  return { address: formatIpv6Bytes(v6), family: 'ipv6', bytes: v6 };
}

function classifyIpv4NonPublicReason(bytes: Uint8Array): string | null {
  const [b0, b1, b2] = bytes;
  if (b0 === 0) return 'unspecified';
  if (b0 === 10) return 'private_rfc1918';
  if (b0 === 100 && b1 >= 64 && b1 <= 127) return 'cgnat';
  if (b0 === 127) return 'loopback';
  if (b0 === 169 && b1 === 254) return 'link_local';
  if (b0 === 172 && b1 >= 16 && b1 <= 31) return 'private_rfc1918';
  if (b0 === 192 && b1 === 0 && b2 === 0) return 'reserved';
  if (b0 === 192 && b1 === 88 && b2 === 99) return 'reserved';
  if (b0 === 192 && b1 === 168) return 'private_rfc1918';
  if (b0 === 198 && (b1 === 18 || b1 === 19)) return 'clash_fake_ip';
  if (b0 >= 224 && b0 <= 239) return 'multicast';
  if (b0 >= 240) return 'reserved';
  return null;
}

function isZeroRange(bytes: Uint8Array, start: number, end: number): boolean {
  for (let i = start; i < end; i += 1) {
    if (bytes[i] !== 0) return false;
  }
  return true;
}

function classifyIpv6NonPublicReason(bytes: Uint8Array): string | null {
  if (isZeroRange(bytes, 0, 16)) return 'unspecified';
  if (isZeroRange(bytes, 0, 15) && bytes[15] === 1) return 'loopback';
  // Clash / Mihomo IPv6 Fake-IP pool: fdfe:dcba:9876::/48.
  if (
    bytes[0] === 0xfd &&
    bytes[1] === 0xfe &&
    bytes[2] === 0xdc &&
    bytes[3] === 0xba &&
    bytes[4] === 0x98 &&
    bytes[5] === 0x76
  ) {
    return 'clash_fake_ip';
  }
  if ((bytes[0] & 0xfe) === 0xfc) return 'ula';
  if (bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0x80) return 'link_local';
  if (bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0xc0) return 'reserved';
  if (bytes[0] === 0xff) return 'multicast';
  // Only Global Unicast (2000::/3) is publicly routable on the Internet.
  if ((bytes[0] & 0xe0) !== 0x20) return 'non_global_ipv6';
  // 6to4 (2002::/16) embeds an IPv4 address in bytes 2..5.
  if (bytes[0] === 0x20 && bytes[1] === 0x02) {
    const embeddedReason = classifyIpv4NonPublicReason(bytes.subarray(2, 6));
    if (embeddedReason) return embeddedReason;
  }
  return null;
}

/**
 * Return a short rejection reason when `address` is a non-public IP literal
 * (loopback, RFC 1918, ULA, link-local, CGNAT, multicast, reserved), or `null`
 * when it is publicly routable. Returns `'invalid_ip'` for non-IP strings.
 */
export function classifyNonPublicIp(address: string): string | null {
  if (typeof address !== 'string' || !address.trim()) return 'invalid_ip';
  const normalized = normalizeIpAddress(address, { allowZoneId: false });
  if (!normalized) return 'invalid_ip';
  return normalized.family === 'ipv4'
    ? classifyIpv4NonPublicReason(normalized.bytes)
    : classifyIpv6NonPublicReason(normalized.bytes);
}
