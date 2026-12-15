// Direct WebTransport endpoint discovery: clean interface enumeration,
// TUN-proxy-safe STUN selection on the active QUIC UDP socket, best-effort
// NAT-PMP port mapping, and NAT2/firewall pinhole packets.

import crypto from 'node:crypto';
import dgram from 'node:dgram';
import dns from 'node:dns/promises';
import net from 'node:net';
import os from 'node:os';
import {
  type IceServerConfig,
  P2P_DIRECT_PATH,
  P2P_MAX_ENDPOINTS,
  type P2pDirectEndpoint,
  type P2pEndpointScope,
} from 'herdr-remote-relay/protocol';

const STUN_MAGIC_COOKIE = 0x2112a442;
const STUN_BINDING_REQUEST = 0x0001;
const STUN_BINDING_SUCCESS = 0x0101;
const STUN_ATTR_MAPPED_ADDRESS = 0x0001;
const STUN_ATTR_XOR_MAPPED_ADDRESS = 0x0020;
const STUN_PROBE_TIMEOUT_MS = 1_500;
const NAT_PMP_PORT = 5351;
const NAT_PMP_TIMEOUT_MS = 1_000;
const NAT_PMP_LIFETIME_SEC = 3_600;
/** Ports poked when opening an address-restricted NAT2 / IPv6 stateful pinhole. */
const PINHOLE_PORTS = [443, 3478, 8443];

/** Virtual bridge and fake-IP interfaces that remote peers can never reach. */
const IGNORED_IFACE_PATTERN = /^(?:lo|docker\d*|br-[0-9a-f]+|veth|virbr\d*|vmnet\d*|vboxnet\d*)/i;
const VPN_IFACE_PATTERN = /^(?:tailscale|zt|wg|tun|tap|utun)/i;

export interface StunEndpoint {
  host: string;
  port: number;
  ip: string;
  rttMs: number;
}

export interface MappedAddress {
  ip: string;
  port: number;
}

function formatEndpointUrl(host: string, port: number): string {
  const bracketed = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return `https://${bracketed}:${port}${P2P_DIRECT_PATH}`;
}

function isClashFakeIpv4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  return parts.length === 4 && parts[0] === 198 && (parts[1] === 18 || parts[1] === 19);
}

function isLinkLocalIpv4(ip: string): boolean {
  return ip.startsWith('169.254.');
}

function isCgnatIpv4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  return parts.length === 4 && parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127;
}

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4) return false;
  if (parts[0] === 10) return true;
  if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
  if (parts[0] === 192 && parts[1] === 168) return true;
  return false;
}

function isGlobalUnicastIpv6(ip: string): boolean {
  const lower = ip.toLowerCase();
  const first = Number.parseInt(lower.split(':')[0] || '0', 16);
  return Number.isFinite(first) && (first & 0xe000) === 0x2000;
}

function isTailscaleIpv6(ip: string): boolean {
  return ip.toLowerCase().startsWith('fd7a:115c:a1e0:');
}

function isClashFakeIpv6(ip: string): boolean {
  return ip.toLowerCase().startsWith('fdfe:dcba:9876:');
}

/** Parse optional custom direct URLs from `HERDR_REMOTE_DIRECT_URL`. */
export function parseCustomDirectUrls(raw: string | undefined, port: number): P2pDirectEndpoint[] {
  if (!raw?.trim()) return [];
  const endpoints: P2pDirectEndpoint[] = [];
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const candidate = /^https?:\/\//i.test(trimmed)
      ? trimmed
      : formatEndpointUrl(trimmed.replace(/^\[|\]$/g, ''), port);
    try {
      const parsed = new URL(candidate);
      if (parsed.protocol !== 'https:' || !parsed.hostname) continue;
      if (!parsed.pathname || parsed.pathname === '/') parsed.pathname = P2P_DIRECT_PATH;
      if (!parsed.port) parsed.port = String(port);
      const rawHost = parsed.hostname.replace(/^\[|\]$/g, '');
      const ipVersion = net.isIP(rawHost) === 6 ? 'ipv6' : 'ipv4';
      endpoints.push({ url: parsed.toString(), scope: 'custom', ipVersion });
    } catch {
      // Ignore malformed operator-supplied URLs rather than breaking startup.
    }
  }
  return endpoints;
}

/** Collect clean local/VPN/global-IPv6 endpoints bound to `port`. */
export function collectInterfaceEndpoints(
  port: number,
  options: { customUrls?: string; ipv4Only?: boolean } = {},
): P2pDirectEndpoint[] {
  const byScope: Record<P2pEndpointScope, P2pDirectEndpoint[]> = {
    custom: parseCustomDirectUrls(options.customUrls, port),
    lan: [],
    vpn: [],
    ipv6: [],
    upnp: [],
    stun: [],
  };

  const interfaces = os.networkInterfaces();
  for (const [name, entries] of Object.entries(interfaces)) {
    if (!entries || IGNORED_IFACE_PATTERN.test(name)) continue;
    const isVpnIface = VPN_IFACE_PATTERN.test(name);
    for (const info of entries) {
      if (info.internal || !info.address) continue;
      const addr = info.address.split('%')[0];
      if (info.family === 'IPv4') {
        if (isLinkLocalIpv4(addr) || isClashFakeIpv4(addr)) continue;
        if (isCgnatIpv4(addr) || isVpnIface) {
          byScope.vpn.push({ url: formatEndpointUrl(addr, port), scope: 'vpn', ipVersion: 'ipv4' });
        } else if (isPrivateIpv4(addr)) {
          byScope.lan.push({ url: formatEndpointUrl(addr, port), scope: 'lan', ipVersion: 'ipv4' });
        } else {
          // Host already holds a directly routable public IPv4 address.
          byScope.stun.push({
            url: formatEndpointUrl(addr, port),
            scope: 'stun',
            ipVersion: 'ipv4',
          });
        }
      } else if (info.family === 'IPv6' && !options.ipv4Only) {
        if (isClashFakeIpv6(addr)) continue;
        if (isTailscaleIpv6(addr)) {
          byScope.vpn.push({ url: formatEndpointUrl(addr, port), scope: 'vpn', ipVersion: 'ipv6' });
        } else if (isGlobalUnicastIpv6(addr) && byScope.ipv6.length < 2) {
          byScope.ipv6.push({
            url: formatEndpointUrl(addr, port),
            scope: 'ipv6',
            ipVersion: 'ipv6',
          });
        }
      }
    }
  }

  return mergeEndpoints([
    ...byScope.custom,
    ...byScope.lan,
    ...byScope.vpn,
    ...byScope.ipv6,
    ...byScope.upnp,
    ...byScope.stun,
  ]);
}

export function mergeEndpoints(list: readonly P2pDirectEndpoint[]): P2pDirectEndpoint[] {
  const seen = new Set<string>();
  const result: P2pDirectEndpoint[] = [];
  for (const entry of list) {
    if (result.length >= P2P_MAX_ENDPOINTS) break;
    if (seen.has(entry.url)) continue;
    seen.add(entry.url);
    result.push(entry);
  }
  return result;
}

// ---------------------------------------------------------------------------
// RFC 5389 STUN probing & mapping on the active WebTransport UDP socket
// ---------------------------------------------------------------------------

function extractStunServers(
  servers: readonly IceServerConfig[],
): Array<{ host: string; port: number }> {
  const result: Array<{ host: string; port: number }> = [];
  const seen = new Set<string>();
  for (const entry of servers) {
    const urls = Array.isArray(entry.urls) ? entry.urls : [entry.urls];
    for (const raw of urls) {
      const match = /^stun:(?:\[([^\]]+)\]|([^:?]+))(?::(\d+))?/i.exec(raw.trim());
      if (!match) continue;
      const host = (match[1] || match[2] || '').trim();
      const port = match[3] ? Number.parseInt(match[3], 10) : 3478;
      if (!host || !Number.isInteger(port) || port < 1 || port > 65535) continue;
      const key = `${host.toLowerCase()}:${port}`;
      if (seen.has(key)) continue;
      seen.add(key);
      result.push({ host, port });
    }
  }
  return result;
}

function buildStunBindingRequest(txId: Buffer): Buffer {
  const buf = Buffer.alloc(20);
  buf.writeUInt16BE(STUN_BINDING_REQUEST, 0);
  buf.writeUInt16BE(0, 2);
  buf.writeUInt32BE(STUN_MAGIC_COOKIE, 4);
  txId.copy(buf, 8);
  return buf;
}

function parseStunMappedAddress(msg: Buffer, expectedTxId: Buffer): MappedAddress | null {
  if (msg.length < 20) return null;
  if (msg.readUInt16BE(0) !== STUN_BINDING_SUCCESS) return null;
  if (msg.readUInt32BE(4) !== STUN_MAGIC_COOKIE) return null;
  if (!msg.subarray(8, 20).equals(expectedTxId)) return null;

  let fallback: MappedAddress | null = null;
  let offset = 20;
  while (offset + 4 <= msg.length) {
    const type = msg.readUInt16BE(offset);
    const length = msg.readUInt16BE(offset + 2);
    const value = msg.subarray(offset + 4, offset + 4 + length);
    if (length >= 8 && value[1] === 0x01) {
      if (type === STUN_ATTR_XOR_MAPPED_ADDRESS) {
        const port = value.readUInt16BE(2) ^ 0x2112;
        const ip = [value[4] ^ 0x21, value[5] ^ 0x12, value[6] ^ 0xa4, value[7] ^ 0x42].join('.');
        return { ip, port };
      }
      if (type === STUN_ATTR_MAPPED_ADDRESS) {
        fallback = {
          ip: `${value[4]}.${value[5]}.${value[6]}.${value[7]}`,
          port: value.readUInt16BE(2),
        };
      }
    }
    offset += 4 + ((length + 3) & ~3);
  }
  return fallback;
}

function formatDestForSocket(ip: string, socketFamily: 'IPv4' | 'IPv6'): string | null {
  const version = net.isIP(ip);
  if (version === 4) return socketFamily === 'IPv6' ? `::ffff:${ip}` : ip;
  if (version === 6) return socketFamily === 'IPv6' ? ip : null;
  return null;
}

/**
 * Send one RFC 5389 Binding Request over `socket` (typically the live Http3Server
 * UDP socket, so the mapped external port matches the QUIC listener).
 */
export function queryStunOnSocket(
  socket: dgram.Socket,
  socketFamily: 'IPv4' | 'IPv6',
  targetIp: string,
  targetPort: number,
  timeoutMs = STUN_PROBE_TIMEOUT_MS,
): Promise<MappedAddress | null> {
  const dest = formatDestForSocket(targetIp, socketFamily);
  if (!dest) return Promise.resolve(null);
  const txId = crypto.randomBytes(12);
  const packet = buildStunBindingRequest(txId);

  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: MappedAddress | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.off('message', onMessage);
      resolve(value);
    };
    const onMessage = (msg: Buffer) => {
      const mapped = parseStunMappedAddress(msg, txId);
      if (mapped) finish(mapped);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    timer.unref?.();
    socket.on('message', onMessage);
    socket.send(packet, targetPort, dest, (err) => {
      if (err) finish(null);
    });
  });
}

/**
 * Probe each configured STUN server on its own ephemeral UDP4 socket so that
 * proxied overseas STUN probes never poison the live Http3Server UDP socket's
 * NAT/TUN routing session. Returns the lowest-latency reachable STUN server.
 */
export async function pickFastestStunServer(
  servers: readonly IceServerConfig[],
  timeoutMs = STUN_PROBE_TIMEOUT_MS,
): Promise<StunEndpoint | null> {
  const parsed = extractStunServers(servers);
  if (parsed.length === 0) return null;

  const probes = parsed.map(async ({ host, port }): Promise<StunEndpoint | null> => {
    let ip: string;
    if (net.isIP(host) === 4) {
      ip = host;
    } else {
      try {
        const resolved = await dns.resolve4(host);
        if (!resolved[0] || isClashFakeIpv4(resolved[0])) return null;
        ip = resolved[0];
      } catch {
        return null;
      }
    }
    const probeSock = dgram.createSocket('udp4');
    try {
      await new Promise<void>((resolve, reject) => {
        probeSock.once('error', reject);
        probeSock.bind(0, () => {
          probeSock.off('error', reject);
          resolve();
        });
      });
      const startedAt = Date.now();
      const mapped = await queryStunOnSocket(probeSock, 'IPv4', ip, port, timeoutMs);
      if (!mapped) return null;
      return { host, port, ip, rttMs: Date.now() - startedAt };
    } catch {
      return null;
    } finally {
      try {
        probeSock.close();
      } catch {
        // Probe socket already closed.
      }
    }
  });

  const results = (await Promise.all(probes)).filter((x): x is StunEndpoint => x !== null);
  results.sort((a, b) => a.rttMs - b.rttMs);
  return results[0] ?? null;
}

/**
 * Best-effort NAT-PMP UDP mapping against the LAN gateway (e.g. `.1`).
 * Silently returns null on routers that do not speak NAT-PMP.
 */
export async function tryNatPmpMapping(
  localPort: number,
  lifetimeSec = NAT_PMP_LIFETIME_SEC,
): Promise<{ externalIp: string; externalPort: number; gateway: string } | null> {
  const gateways = new Set<string>();
  for (const [name, entries] of Object.entries(os.networkInterfaces())) {
    if (!entries || IGNORED_IFACE_PATTERN.test(name) || VPN_IFACE_PATTERN.test(name)) continue;
    for (const info of entries) {
      if (info.family === 'IPv4' && !info.internal && isPrivateIpv4(info.address)) {
        const parts = info.address.split('.');
        gateways.add(`${parts[0]}.${parts[1]}.${parts[2]}.1`);
      }
    }
  }
  if (gateways.size === 0) return null;

  for (const gateway of gateways) {
    const mapped = await requestNatPmpOnGateway(gateway, localPort, lifetimeSec);
    if (mapped) return { ...mapped, gateway };
  }
  return null;
}

async function requestNatPmpOnGateway(
  gateway: string,
  localPort: number,
  lifetimeSec: number,
): Promise<{ externalIp: string; externalPort: number } | null> {
  const sock = dgram.createSocket('udp4');
  try {
    await new Promise<void>((resolve, reject) => {
      sock.once('error', reject);
      sock.bind(0, () => {
        sock.off('error', reject);
        resolve();
      });
    });

    const exchange = (req: Buffer, expectedOpcode: number): Promise<Buffer | null> =>
      new Promise((resolve) => {
        let settled = false;
        const finish = (reply: Buffer | null) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          sock.off('message', onMsg);
          resolve(reply);
        };
        const onMsg = (msg: Buffer) => {
          if (msg.length >= 4 && msg[0] === 0 && msg[1] === expectedOpcode) finish(msg);
        };
        const timer = setTimeout(() => finish(null), NAT_PMP_TIMEOUT_MS);
        timer.unref?.();
        sock.on('message', onMsg);
        sock.send(req, NAT_PMP_PORT, gateway, (err) => {
          if (err) finish(null);
        });
      });

    // Opcode 0: request router's external IPv4 address.
    const addrReply = await exchange(Buffer.from([0, 0]), 128);
    if (!addrReply || addrReply.length < 12 || addrReply.readUInt16BE(2) !== 0) return null;
    const externalIp = `${addrReply[8]}.${addrReply[9]}.${addrReply[10]}.${addrReply[11]}`;
    if (isPrivateIpv4(externalIp) || isCgnatIpv4(externalIp)) return null;

    // Opcode 1: map UDP internal port -> external port.
    const mapReq = Buffer.alloc(12);
    mapReq[0] = 0;
    mapReq[1] = 1; // UDP
    mapReq.writeUInt16BE(localPort, 4);
    mapReq.writeUInt16BE(localPort, 6);
    mapReq.writeUInt32BE(lifetimeSec, 8);
    const mapReply = await exchange(mapReq, 129);
    if (!mapReply || mapReply.length < 16 || mapReply.readUInt16BE(2) !== 0) return null;
    const externalPort = mapReply.readUInt16BE(10);
    if (externalPort < 1 || externalPort > 65535) return null;
    return { externalIp, externalPort };
  } catch {
    return null;
  } finally {
    try {
      sock.close();
    } catch {
      // Socket already closed.
    }
  }
}

/**
 * Send small outbound UDP packets from the WebTransport socket to the remote
 * browser's public IP to open Address-Restricted NAT (NAT2) and stateful IPv6
 * firewall pinholes right before the browser initiates QUIC.
 */
export function sendNatPinhole(
  socket: dgram.Socket | null,
  socketFamily: 'IPv4' | 'IPv6',
  clientIp: string | undefined,
): void {
  if (!socket || !clientIp) return;
  const trimmed = clientIp.trim().replace(/^::ffff:/i, '');
  const version = net.isIP(trimmed);
  if (version === 0) return;
  if (trimmed === '127.0.0.1' || trimmed === '::1') return;
  const dest = formatDestForSocket(trimmed, socketFamily);
  if (!dest) return;
  const probe = Buffer.from([0x00]);
  for (const port of PINHOLE_PORTS) {
    try {
      socket.send(probe, port, dest, () => {
        // Best-effort pinhole: unreachable destinations are expected and ignored.
      });
    } catch {
      // Socket closing or address family unsupported.
    }
  }
}

export function buildDirectEndpoint(
  ip: string,
  port: number,
  scope: P2pEndpointScope,
): P2pDirectEndpoint {
  return {
    url: formatEndpointUrl(ip, port),
    scope,
    ipVersion: net.isIP(ip) === 6 ? 'ipv6' : 'ipv4',
  };
}
