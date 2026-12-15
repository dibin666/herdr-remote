// Network interface classification and candidate IP sanitization (blocking
// Clash Fake-IP, link-local, loopback, virtual bridges, and bare system utun).
// Re-exports `detectDefaultGateway` from `./gateway-detect.js`.

import net from 'node:net';
import os from 'node:os';

export { detectDefaultGateway } from './gateway-detect.js';

/**
 * Interface names belonging to container bridges, hypervisors, or proxy TUN
 * devices that remote peers can never reach directly.
 */
const ALWAYS_BLOCKED_IFACE_PATTERN =
  /^(?:lo\d*|docker\d*|br-[0-9a-f]+|virbr\d*|veth[\w.-]*|vmnet\d*|vboxnet\d*|lxcbr\d*|cni\d*|flannel[\w.-]*|podman\d*|kube(?:[-_]|$|\d)[\w.-]*|clash[\w.-]*|mihomo[\w.-]*|sing-?box[\w.-]*|vmware network adapter|virtualbox host-only|vethernet\s*\((?:wsl|default switch))/i;

/** macOS utun interfaces need address inspection to allow Tailscale/WG/ZT while blocking Clash/system utun. */
const UTUN_IFACE_PATTERN = /^utun\d*$/i;
const GENERIC_TUN_IFACE_PATTERN = /^tun\d*$/i;
const EXPLICIT_VPN_IFACE_PATTERN = /^(?:tailscale\d*|ts\d+|zt[\w-]*|wg\d*|wireguard[\w-]*)$/i;

type HostInterfaceScope = 'lan' | 'vpn' | 'ipv6' | 'publicIpv4';

interface HostInterfaceEntry {
  address: string;
  interfaceName: string;
  family: 'IPv4' | 'IPv6';
  scope: HostInterfaceScope;
  netmask?: string;
  cidr?: string | null;
  isTemporary?: boolean;
}

export interface HostInterfaces {
  lan: HostInterfaceEntry[];
  vpn: HostInterfaceEntry[];
  ipv6: HostInterfaceEntry[];
  publicIpv4: HostInterfaceEntry[];
}

export interface CollectHostInterfacesOptions {
  interfaces?: ReturnType<typeof os.networkInterfaces>;
  includeIpv6?: boolean;
  deprecatedAddresses?: ReadonlySet<string>;
  temporaryAddresses?: ReadonlySet<string>;
}

/** Strip brackets, IPv6 zone IDs, and `::ffff:` IPv4-mapped prefixes. */
export function normalizeIp(raw: string): string {
  let cleaned = raw.trim();
  if (cleaned.startsWith('[') && cleaned.endsWith(']')) {
    cleaned = cleaned.slice(1, -1);
  }
  const zoneIdx = cleaned.indexOf('%');
  if (zoneIdx !== -1) {
    cleaned = cleaned.slice(0, zoneIdx);
  }
  if (/^::ffff:/i.test(cleaned)) {
    const tail = cleaned.slice(7);
    if (net.isIP(tail) === 4) return tail;
    const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(tail);
    if (hexMatch) {
      const hi = Number.parseInt(hexMatch[1], 16);
      const lo = Number.parseInt(hexMatch[2], 16);
      return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
    }
  }
  return cleaned;
}

export function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  if (net.isIP(ip) !== 4) return null;
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  return [Number(parts[0]), Number(parts[1]), Number(parts[2]), Number(parts[3])];
}

function parseIpv6Groups(ip: string): number[] | null {
  if (net.isIP(ip) !== 6) return null;
  const halves = ip.toLowerCase().split('::');
  if (halves.length > 2) return null;

  const parseSegment = (segment: string): number[] | null => {
    if (!segment) return [];
    const tokens = segment.split(':');
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i];
      if (tok.includes('.') && i === tokens.length - 1) {
        const v4 = parseIpv4Octets(tok);
        if (!v4) return null;
        out.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      } else if (/^[0-9a-f]{1,4}$/.test(tok)) {
        out.push(Number.parseInt(tok, 16));
      } else {
        return null;
      }
    }
    return out;
  };

  const left = parseSegment(halves[0]);
  const right = halves.length === 2 ? parseSegment(halves[1]) : [];
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function isClashFakeIp(ip: string): boolean {
  const norm = normalizeIp(ip);
  const v4 = parseIpv4Octets(norm);
  if (v4) return v4[0] === 198 && (v4[1] === 18 || v4[1] === 19);
  const v6 = parseIpv6Groups(norm);
  if (v6) return v6[0] === 0xfdfe && v6[1] === 0xdcba && v6[2] === 0x9876;
  return false;
}

export function isPrivateIpv4(ip: string): boolean {
  const v4 = parseIpv4Octets(normalizeIp(ip));
  if (!v4) return false;
  if (v4[0] === 10) return true;
  if (v4[0] === 172 && v4[1] >= 16 && v4[1] <= 31) return true;
  return v4[0] === 192 && v4[1] === 168;
}

function isCgnatIpv4(ip: string): boolean {
  const v4 = parseIpv4Octets(normalizeIp(ip));
  return v4 !== null && v4[0] === 100 && v4[1] >= 64 && v4[1] <= 127;
}

function isGlobalUnicastIpv6(ip: string): boolean {
  const v6 = parseIpv6Groups(normalizeIp(ip));
  return v6 !== null && (v6[0] & 0xe000) === 0x2000;
}

function isTailscaleIpv6(ip: string): boolean {
  const v6 = parseIpv6Groups(normalizeIp(ip));
  return v6 !== null && v6[0] === 0xfd7a && v6[1] === 0x115c && v6[2] === 0xa1e0;
}

/**
 * Returns true if `ip` must never be advertised or dialed as an ICE/NAT
 * candidate: Clash Fake-IP (`198.18.0.0/15`, `fdfe:dcba:9876::/48`), loopback,
 * link-local (`169.254.0.0/16`, `fe80::/10`), multicast, unspecified, or invalid.
 */
export function isBlockedCandidateIp(ip: string): boolean {
  const norm = normalizeIp(ip);
  const version = net.isIP(norm);
  if (version === 0) return true;

  if (version === 4) {
    const v4 = parseIpv4Octets(norm);
    if (!v4) return true;
    const [a, b] = v4;
    if (a === 0 || a === 127 || a >= 224) return true;
    if (a === 169 && b === 254) return true;
    if (a === 198 && (b === 18 || b === 19)) return true;
    return false;
  }

  const v6 = parseIpv6Groups(norm);
  if (!v6) return true;
  if (v6.every((g) => g === 0)) return true;
  if (v6.slice(0, 7).every((g) => g === 0) && v6[7] === 1) return true;
  if ((v6[0] & 0xffc0) === 0xfe80) return true;
  if ((v6[0] & 0xff00) === 0xff00) return true;
  if (v6[0] === 0xfdfe && v6[1] === 0xdcba && v6[2] === 0x9876) return true;
  return false;
}

export function isPublicIpv4(ip: string): boolean {
  const norm = normalizeIp(ip);
  return (
    net.isIP(norm) === 4 &&
    !isBlockedCandidateIp(norm) &&
    !isPrivateIpv4(norm) &&
    !isCgnatIpv4(norm)
  );
}

function isRoutableVpnAddressOnUtun(ip: string): boolean {
  const norm = normalizeIp(ip);
  if (isBlockedCandidateIp(norm)) return false;
  return (
    isCgnatIpv4(norm) ||
    isPrivateIpv4(norm) ||
    isPublicIpv4(norm) ||
    isTailscaleIpv6(norm) ||
    isGlobalUnicastIpv6(norm)
  );
}

/**
 * Returns true for virtual bridges, container/hypervisor adapters, proxy TUNs,
 * and bare macOS system `utun*` interfaces. When `addresses` are provided for a
 * `utun*` / `tun*` interface, Tailscale (`100.64.0.0/10` / `fd7a:115c:a1e0::/48`),
 * WireGuard, or ZeroTier interfaces without Clash Fake-IP are allowed.
 */
export function isVirtualOrBlockedInterface(name: string, addresses?: readonly string[]): boolean {
  const trimmed = name.trim();
  if (!trimmed || ALWAYS_BLOCKED_IFACE_PATTERN.test(trimmed)) return true;

  const normalizedAddrs = addresses?.map((addr) => normalizeIp(addr)) ?? [];
  if (normalizedAddrs.some((addr) => isClashFakeIp(addr))) return true;

  if (UTUN_IFACE_PATTERN.test(trimmed)) {
    if (normalizedAddrs.length === 0) return true;
    return !normalizedAddrs.some((addr) => isRoutableVpnAddressOnUtun(addr));
  }

  if (GENERIC_TUN_IFACE_PATTERN.test(trimmed)) {
    if (normalizedAddrs.length === 0) return false;
    return !normalizedAddrs.some((addr) => isRoutableVpnAddressOnUtun(addr));
  }

  return false;
}

function looksLikeTemporaryIpv6(address: string, mac?: string): boolean {
  const groups = parseIpv6Groups(normalizeIp(address));
  if (!groups) return false;
  const [, , , , g4, g5, g6, g7] = groups;

  // Modified EUI-64 embeds 0xfffe in the middle of the interface ID.
  if ((g5 & 0x00ff) === 0x00ff && (g6 & 0xff00) === 0xfe00) return false;
  if (mac && mac !== '00:00:00:00:00:00') {
    const octets = mac.split(/[:-]/).map((hex) => Number.parseInt(hex, 16));
    if (octets.length === 6 && octets.every((n) => Number.isFinite(n))) {
      const eui4 = ((octets[0] ^ 0x02) << 8) | octets[1];
      const eui5 = (octets[2] << 8) | 0xff;
      const eui6 = (0xfe << 8) | octets[3];
      const eui7 = (octets[4] << 8) | octets[5];
      if (g4 === eui4 && g5 === eui5 && g6 === eui6 && g7 === eui7) return false;
    }
  }
  return !(g4 === 0 && g5 === 0);
}

/**
 * Enumerates clean host addresses into `lan`, `vpn`, `ipv6` (stable before
 * temporary, non-deprecated global unicast `2000::/3`), and `publicIpv4`.
 */
export function collectHostInterfaces(options: CollectHostInterfacesOptions = {}): HostInterfaces {
  const rawInterfaces = options.interfaces ?? os.networkInterfaces();
  const includeIpv6 = options.includeIpv6 ?? true;
  const deprecated = options.deprecatedAddresses;
  const temporary = options.temporaryAddresses;

  const result: HostInterfaces = { lan: [], vpn: [], ipv6: [], publicIpv4: [] };
  const seen = new Set<string>();

  for (const [name, entries] of Object.entries(rawInterfaces)) {
    if (!entries || entries.length === 0) continue;
    const rawAddresses = entries
      .filter((info) => !info.internal && Boolean(info.address))
      .map((info) => info.address);
    if (rawAddresses.length === 0) continue;
    if (isVirtualOrBlockedInterface(name, rawAddresses)) continue;

    const isVpnIface =
      EXPLICIT_VPN_IFACE_PATTERN.test(name) ||
      UTUN_IFACE_PATTERN.test(name) ||
      GENERIC_TUN_IFACE_PATTERN.test(name);

    for (const info of entries) {
      if (info.internal || !info.address) continue;
      const rawFamily = String(info.family);
      const family = rawFamily === 'IPv4' || rawFamily === '4' ? 'IPv4' : 'IPv6';
      const addr = normalizeIp(info.address);
      if (isBlockedCandidateIp(addr)) continue;
      if (deprecated?.has(addr) || deprecated?.has(info.address)) continue;
      if (seen.has(addr)) continue;

      if (family === 'IPv4') {
        seen.add(addr);
        const scope =
          isCgnatIpv4(addr) || isVpnIface ? 'vpn' : isPrivateIpv4(addr) ? 'lan' : 'publicIpv4';
        result[scope].push({
          address: addr,
          interfaceName: name,
          family: 'IPv4',
          scope,
          netmask: info.netmask,
          cidr: info.cidr,
        });
      } else if (includeIpv6) {
        if (isTailscaleIpv6(addr)) {
          seen.add(addr);
          result.vpn.push({
            address: addr,
            interfaceName: name,
            family: 'IPv6',
            scope: 'vpn',
            netmask: info.netmask,
            cidr: info.cidr,
          });
        } else if (isGlobalUnicastIpv6(addr)) {
          seen.add(addr);
          const isTemp = temporary
            ? temporary.has(addr) || temporary.has(info.address)
            : looksLikeTemporaryIpv6(addr, info.mac);
          result.ipv6.push({
            address: addr,
            interfaceName: name,
            family: 'IPv6',
            scope: 'ipv6',
            netmask: info.netmask,
            cidr: info.cidr,
            isTemporary: isTemp,
          });
        }
      }
    }
  }

  result.ipv6.sort((a, b) => Number(Boolean(a.isTemporary)) - Number(Boolean(b.isTemporary)));
  return result;
}
