// Browser-safe IPv4/IPv6 literal parsing and ICE candidate address filtering
// (Clash/TUN Fake-IP, unspecified, loopback, link-local, multicast, invalid).

import type { P2pIpFamily } from './p2p-types.js';

const MDNS_HOST_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.local$/i;
const IPV4_OCTET_PATTERN = /^(?:0|[1-9]\d{0,2})$/;
const IPV6_HEX_GROUP_PATTERN = /^[0-9a-f]{1,4}$/i;
const MAX_IP_LENGTH = 255;

export interface BlockedIpOptions {
  /** Permit 127.0.0.0/8 and ::1 (for local loopback integration tests). */
  allowLoopback?: boolean;
  /** Permit RFC 6762 `.local` mDNS hostnames emitted by browsers (default true). */
  allowMdns?: boolean;
}

export function normalizeHostLiteral(raw: string): string {
  let host = raw.trim();
  if (host.startsWith('[') && host.endsWith(']')) {
    host = host.slice(1, -1);
  }
  const zoneIndex = host.indexOf('%');
  if (zoneIndex !== -1) {
    host = host.slice(0, zoneIndex);
  }
  return host;
}

function parseIpv4Octets(host: string): [number, number, number, number] | null {
  const parts = host.split('.');
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!IPV4_OCTET_PATTERN.test(part)) return null;
    const value = Number(part);
    if (value < 0 || value > 255) return null;
    octets.push(value);
  }
  return octets as [number, number, number, number];
}

function parseIpv6Half(segment: string): number[] | null {
  if (!segment) return [];
  const rawParts = segment.split(':');
  const groups: number[] = [];
  for (let i = 0; i < rawParts.length; i += 1) {
    const part = rawParts[i];
    if (i === rawParts.length - 1 && part.includes('.')) {
      const octets = parseIpv4Octets(part);
      if (!octets) return null;
      groups.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
      continue;
    }
    if (!IPV6_HEX_GROUP_PATTERN.test(part)) return null;
    groups.push(Number.parseInt(part, 16));
  }
  return groups;
}

function parseIpv6Groups(host: string): number[] | null {
  if (!host.includes(':')) return null;
  const halves = host.split('::');
  if (halves.length > 2) return null;
  if (halves.length === 1) {
    const groups = parseIpv6Half(halves[0]);
    return groups && groups.length === 8 ? groups : null;
  }
  const left = parseIpv6Half(halves[0]);
  const right = parseIpv6Half(halves[1]);
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function isBlockedIpv4Octets(
  octets: [number, number, number, number],
  allowLoopback: boolean,
): boolean {
  const [a, b] = octets;
  // Unspecified 0.0.0.0/8
  if (a === 0) return true;
  // Loopback 127.0.0.0/8
  if (a === 127) return !allowLoopback;
  // APIPA link-local 169.254.0.0/16
  if (a === 169 && b === 254) return true;
  // Clash / Mihomo / Sing-box Fake-IP 198.18.0.0/15
  if (a === 198 && (b === 18 || b === 19)) return true;
  // Multicast (224.0.0.0/4), reserved (240.0.0.0/4), and broadcast (255.255.255.255)
  if (a >= 224) return true;
  return false;
}

function isBlockedIpv6Groups(groups: number[], allowLoopback: boolean): boolean {
  // Unspecified ::
  if (groups.every((group) => group === 0)) return true;
  // Loopback ::1
  if (
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0 &&
    groups[6] === 0 &&
    groups[7] === 1
  ) {
    return !allowLoopback;
  }
  // IPv4-mapped IPv6 ::ffff:0:0/96 -> enforce the same IPv4 rules
  if (
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0xffff
  ) {
    return isBlockedIpv4Octets(
      [(groups[6] >> 8) & 0xff, groups[6] & 0xff, (groups[7] >> 8) & 0xff, groups[7] & 0xff],
      allowLoopback,
    );
  }
  // Clash / Mihomo IPv6 Fake-IP fdfe:dcba:9876::/48
  if (groups[0] === 0xfdfe && groups[1] === 0xdcba && groups[2] === 0x9876) return true;
  // Link-local fe80::/10
  if ((groups[0] & 0xffc0) === 0xfe80) return true;
  // Multicast ff00::/8
  if ((groups[0] & 0xff00) === 0xff00) return true;
  return false;
}

/** Return `'ipv4'` or `'ipv6'` when `value` is a valid numeric IP literal, else `null`. */
export function getIpFamily(value: unknown): P2pIpFamily | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_IP_LENGTH) return null;
  const host = normalizeHostLiteral(value);
  if (!host) return null;
  if (parseIpv4Octets(host)) return 'ipv4';
  if (parseIpv6Groups(host)) return 'ipv6';
  return null;
}

/** Whether `value` is a syntactically valid numeric IPv4 or IPv6 literal. */
export function isValidIpLiteral(value: unknown): value is string {
  return getIpFamily(value) !== null;
}

/**
 * Whether an ICE candidate address should be rejected before signaling or
 * pairing: blocks Clash/TUN Fake-IP (`198.18.0.0/15`, `fdfe:dcba:9876::/48`),
 * unspecified, link-local, multicast/broadcast, malformed inputs, and (by
 * default) loopback addresses, while permitting valid `.local` mDNS names.
 */
export function isBlockedCandidateIp(ip: string, options: BlockedIpOptions = {}): boolean {
  if (typeof ip !== 'string' || ip.length === 0 || ip.length > MAX_IP_LENGTH) return true;
  const allowLoopback = options.allowLoopback ?? false;
  const allowMdns = options.allowMdns ?? true;
  const host = normalizeHostLiteral(ip);
  if (!host) return true;

  if (allowMdns && MDNS_HOST_PATTERN.test(host)) return false;

  const v4 = parseIpv4Octets(host);
  if (v4) return isBlockedIpv4Octets(v4, allowLoopback);

  const v6 = parseIpv6Groups(host);
  if (v6) return isBlockedIpv6Groups(v6, allowLoopback);

  return true;
}

/** Extract the connection-address (IP or `.local` host) from an RFC 8839 candidate line. */
export function extractCandidateIp(candidateLine: string): string | null {
  if (typeof candidateLine !== 'string') return null;
  const trimmed = candidateLine.trim();
  if (!trimmed) return null;
  const tokens = trimmed.split(/\s+/);
  if (tokens.length < 8) return null;
  if (!tokens[0].startsWith('candidate:') && !tokens[0].startsWith('a=candidate:')) return null;
  if (tokens[6] !== 'typ') return null;
  return tokens[4] || null;
}

/** Extract the `raddr` related address from an RFC 8839 candidate line when present. */
export function extractCandidateRaddr(candidateLine: string): string | null {
  if (typeof candidateLine !== 'string') return null;
  const trimmed = candidateLine.trim();
  if (!trimmed) return null;
  const tokens = trimmed.split(/\s+/);
  if (tokens.length < 10) return null;
  if (!tokens[0].startsWith('candidate:') && !tokens[0].startsWith('a=candidate:')) return null;
  for (let i = 8; i + 1 < tokens.length; i += 2) {
    if (tokens[i] === 'raddr') return tokens[i + 1] || null;
  }
  return null;
}
