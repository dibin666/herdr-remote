// STUN UDP socket helpers, parallel fastest-server prober, and IPv6
// reachability / stateful-firewall prober.

import crypto from 'node:crypto';
import dgram from 'node:dgram';
import dns from 'node:dns/promises';
import net from 'node:net';
import { isBlockedCandidateIp, normalizeIp } from './interface-filter.js';
import {
  type ParsedStunResponse,
  STUN_TX_ID_BYTES,
  type StunAddress,
  buildStunBindingRequest,
  parseStunResponse,
} from './stun-wire.js';

const DEFAULT_STUN_PORT = 3478;
export const DEFAULT_STUN_RETRY_DELAYS_MS = [400, 800] as const;

type Ipv6ReachabilityStatus = 'open' | 'firewalled' | 'none';

export interface ProbedStunServer {
  url: string;
  host: string;
  ip: string;
  port: number;
  rttMs: number;
  mappedAddress: StunAddress;
  responseOrigin?: StunAddress;
  otherAddress?: StunAddress;
}

export interface ProbeFastestStunOptions {
  retryDelaysMs?: readonly number[];
  family?: 'ipv4' | 'ipv6';
  allowLoopbackForTest?: boolean;
  resolveHost?: (host: string, family: 'ipv4' | 'ipv6') => Promise<string[]>;
}

export interface Ipv6ReachabilityOptions {
  retryDelaysMs?: readonly number[];
  allowLoopbackForTest?: boolean;
  resolveHost?: (host: string) => Promise<string[]>;
}

export interface Ipv6ReachabilityResult {
  status: Ipv6ReachabilityStatus;
  mappedIp?: string;
  mappedPort?: number;
  rttMs?: number;
  changePortSupported?: boolean;
}

/** Parse a `stun:host[:port]` or `stun:[ipv6][:port]` URL. */
export function parseStunUrl(raw: string): { url: string; host: string; port: number } | null {
  const trimmed = raw.trim();
  const match = /^stun:(?:\[([^\]]+)\]|([^:?/]+))(?::(\d+))?/i.exec(trimmed);
  if (!match) return null;
  const host = (match[1] || match[2] || '').trim();
  const port = match[3] ? Number.parseInt(match[3], 10) : DEFAULT_STUN_PORT;
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { url: trimmed, host, port };
}

function isAllowedTargetIp(ip: string, family: 'ipv4' | 'ipv6', allowLoopback: boolean): boolean {
  const norm = normalizeIp(ip);
  const expectedVer = family === 'ipv6' ? 6 : 4;
  if (net.isIP(norm) !== expectedVer) return false;
  if (!isBlockedCandidateIp(norm)) return true;
  return allowLoopback && (norm === '127.0.0.1' || norm.startsWith('127.') || norm === '::1');
}

export async function bindEphemeralUdpSocket(type: 'udp4' | 'udp6'): Promise<dgram.Socket> {
  const socket = dgram.createSocket(
    type === 'udp6' ? { type: 'udp6', ipv6Only: true } : { type: 'udp4' },
  );
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once('error', reject);
      socket.bind(0, () => {
        socket.off('error', reject);
        socket.on('error', () => {
          // Keep probe socket alive across transient ICMP/send errors.
        });
        resolve();
      });
    });
    return socket;
  } catch (err) {
    closeSocketQuietly(socket);
    throw err;
  }
}

export function closeSocketQuietly(socket: dgram.Socket): void {
  try {
    socket.close();
  } catch {
    // Socket already closed.
  }
}

/**
 * Send an RFC 5389 / RFC 5780 STUN Binding Request over `socket` with RFC 5389
 * retransmission using the same transaction ID across retries.
 */
export async function sendStunRequest(
  socket: dgram.Socket,
  targetIp: string,
  targetPort: number,
  options: {
    changeIp?: boolean;
    changePort?: boolean;
    retryDelaysMs?: readonly number[];
  } = {},
): Promise<{
  response: ParsedStunResponse;
  rttMs: number;
  fromIp: string;
  fromPort: number;
} | null> {
  const delays = options.retryDelaysMs?.length
    ? options.retryDelaysMs
    : DEFAULT_STUN_RETRY_DELAYS_MS;
  const txId = crypto.randomBytes(STUN_TX_ID_BYTES);
  const packet = buildStunBindingRequest(txId, {
    changeIp: options.changeIp,
    changePort: options.changePort,
  });

  // Measure total elapsed time from the first send so packet-loss retries rank behind clean replies.
  const startedAt = performance.now();
  for (const waitMs of delays) {
    const reply = await new Promise<{
      response: ParsedStunResponse;
      fromIp: string;
      fromPort: number;
    } | null>((resolve) => {
      let settled = false;
      const finish = (
        value: { response: ParsedStunResponse; fromIp: string; fromPort: number } | null,
      ) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.off('message', onMessage);
        resolve(value);
      };
      const onMessage = (msg: Buffer, rinfo: dgram.RemoteInfo) => {
        const parsed = parseStunResponse(msg, txId);
        if (parsed) {
          finish({
            response: parsed,
            fromIp: normalizeIp(rinfo.address),
            fromPort: rinfo.port,
          });
        }
      };
      const timer = setTimeout(() => finish(null), waitMs);
      timer.unref?.();
      socket.on('message', onMessage);
      socket.send(packet, targetPort, targetIp, (err) => {
        if (err) finish(null);
      });
    });
    if (reply) {
      return {
        ...reply,
        rttMs: Math.max(0, Math.round(performance.now() - startedAt)),
      };
    }
  }
  return null;
}

/**
 * Filter out proxy-divergent STUN servers (e.g. overseas STUN routed through a
 * Clash/Mihomo TUN proxy returning a different VPN exit IP) by keeping the
 * lowest-RTT mapped-IP group with 2+ consistent servers when multiple distinct
 * public IPs are observed. Preserves all servers when every server returns a
 * unique IP (true multi-IP symmetric CGNAT).
 */
export function selectDirectStunServers(probed: readonly ProbedStunServer[]): ProbedStunServer[] {
  if (probed.length <= 1) return [...probed];
  const byMappedIp = new Map<string, ProbedStunServer[]>();
  for (const server of probed) {
    const key = normalizeIp(server.mappedAddress.ip);
    const list = byMappedIp.get(key) ?? [];
    list.push(server);
    byMappedIp.set(key, list);
  }
  if (byMappedIp.size <= 1) return [...probed];

  let bestGroup: ProbedStunServer[] | null = null;
  let bestMinRtt = Number.POSITIVE_INFINITY;
  for (const group of byMappedIp.values()) {
    if (group.length < 2) continue;
    const minRtt = Math.min(...group.map((s) => s.rttMs));
    if (minRtt < bestMinRtt) {
      bestMinRtt = minRtt;
      bestGroup = group;
    }
  }
  return bestGroup ? [...bestGroup].sort((a, b) => a.rttMs - b.rttMs) : [...probed];
}

/**
 * Ask the OS routing table which local source IP it selects toward `targetIp`
 * using a connected UDP socket (sends zero packets on the wire).
 */
export async function probePreferredLocalSource(
  family: 'ipv4' | 'ipv6',
  targetIp: string,
  targetPort: number,
): Promise<string | null> {
  return new Promise<string | null>((resolve) => {
    let settled = false;
    const done = (addr: string | null) => {
      if (settled) return;
      settled = true;
      closeSocketQuietly(socket);
      resolve(addr);
    };
    let socket: dgram.Socket;
    try {
      socket = dgram.createSocket(
        family === 'ipv6' ? { type: 'udp6', ipv6Only: true } : { type: 'udp4' },
      );
    } catch {
      resolve(null);
      return;
    }
    socket.once('error', () => done(null));
    try {
      socket.connect(targetPort, targetIp, () => {
        try {
          const addr = normalizeIp(socket.address().address);
          done(isBlockedCandidateIp(addr) ? null : addr);
        } catch {
          done(null);
        }
      });
    } catch {
      done(null);
    }
  });
}

/**
 * Probe candidate STUN URLs in parallel on isolated ephemeral sockets (2
 * attempts: 400ms / 800ms by default) and return RTT-sorted reachable servers.
 */
export async function probeFastestStunServers(
  urls: readonly (string | { urls: string | string[] })[],
  options: ProbeFastestStunOptions = {},
): Promise<ProbedStunServer[]> {
  const family = options.family ?? 'ipv4';
  const allowLoopback = Boolean(options.allowLoopbackForTest);
  const retryDelaysMs = options.retryDelaysMs?.length
    ? options.retryDelaysMs
    : DEFAULT_STUN_RETRY_DELAYS_MS;
  const resolveHost =
    options.resolveHost ??
    ((host, fam) => (fam === 'ipv6' ? dns.resolve6(host) : dns.resolve4(host)));

  const parsedTargets: Array<{ url: string; host: string; port: number }> = [];
  const seen = new Set<string>();
  for (const entry of urls) {
    const rawList =
      typeof entry === 'string' ? [entry] : Array.isArray(entry.urls) ? entry.urls : [entry.urls];
    for (const raw of rawList) {
      const parsed = parseStunUrl(raw);
      if (!parsed) continue;
      const key = `${parsed.host.toLowerCase()}:${parsed.port}`;
      if (seen.has(key)) continue;
      seen.add(key);
      parsedTargets.push(parsed);
    }
  }

  const probes = parsedTargets.map(
    async ({ url, host, port }): Promise<ProbedStunServer | null> => {
      let ip: string | null = null;
      const normHost = normalizeIp(host);
      if (net.isIP(normHost) !== 0) {
        if (isAllowedTargetIp(normHost, family, allowLoopback)) ip = normHost;
      } else {
        try {
          const resolved = await resolveHost(host, family);
          ip =
            resolved.find((candidate) => isAllowedTargetIp(candidate, family, allowLoopback)) ??
            null;
        } catch {
          return null;
        }
      }
      if (!ip) return null;

      let socket: dgram.Socket | null = null;
      try {
        socket = await bindEphemeralUdpSocket(family === 'ipv6' ? 'udp6' : 'udp4');
        const result = await sendStunRequest(socket, ip, port, { retryDelaysMs });
        if (result?.response.type !== 'success' || !result.response.mappedAddress) {
          return null;
        }
        return {
          url,
          host,
          ip,
          port,
          rttMs: result.rttMs,
          mappedAddress: result.response.mappedAddress,
          responseOrigin: result.response.responseOrigin,
          otherAddress: result.response.otherAddress,
        };
      } catch {
        return null;
      } finally {
        if (socket) closeSocketQuietly(socket);
      }
    },
  );

  const reachable = (await Promise.all(probes)).filter((x): x is ProbedStunServer => x !== null);
  reachable.sort((a, b) => a.rttMs - b.rttMs);
  return reachable;
}

/**
 * Probe IPv6 UDP connectivity and stateful firewalling via `udp6` STUN +
 * RFC 5780 Change-Port (`'open'` vs `'firewalled'` vs `'none'`).
 */
export async function probeIpv6Reachability(
  stunHost: string,
  stunPort = DEFAULT_STUN_PORT,
  options: Ipv6ReachabilityOptions = {},
): Promise<Ipv6ReachabilityResult> {
  const allowLoopback = Boolean(options.allowLoopbackForTest);
  const retryDelaysMs = options.retryDelaysMs?.length
    ? options.retryDelaysMs
    : DEFAULT_STUN_RETRY_DELAYS_MS;
  const resolveHost = options.resolveHost ?? ((host) => dns.resolve6(host));

  let ip: string | null = null;
  const normHost = normalizeIp(stunHost);
  if (net.isIP(normHost) === 6) {
    if (isAllowedTargetIp(normHost, 'ipv6', allowLoopback)) ip = normHost;
  } else {
    try {
      const resolved = await resolveHost(stunHost);
      ip =
        resolved.find((candidate) => isAllowedTargetIp(candidate, 'ipv6', allowLoopback)) ?? null;
    } catch {
      return { status: 'none' };
    }
  }
  if (!ip) return { status: 'none' };

  let socket: dgram.Socket | null = null;
  try {
    socket = await bindEphemeralUdpSocket('udp6');
    const initial = await sendStunRequest(socket, ip, stunPort, { retryDelaysMs });
    if (initial?.response.type !== 'success' || !initial.response.mappedAddress) {
      return { status: 'none' };
    }

    const mapped = initial.response.mappedAddress;
    const changePort = await sendStunRequest(socket, ip, stunPort, {
      changePort: true,
      retryDelaysMs,
    });
    // RFC 5780: a reply from the SAME port means the STUN server ignored CHANGE-REQUEST.
    if (changePort?.response.type === 'success' && changePort.fromPort !== stunPort) {
      return {
        status: 'open',
        mappedIp: mapped.ip,
        mappedPort: mapped.port,
        rttMs: initial.rttMs,
        changePortSupported: true,
      };
    }

    const ignoredChangePort =
      changePort?.response.type === 'success' && changePort.fromPort === stunPort;
    return {
      status: 'firewalled',
      mappedIp: mapped.ip,
      mappedPort: mapped.port,
      rttMs: initial.rttMs,
      changePortSupported: !ignoredChangePort && changePort?.response.type !== 'error',
    };
  } catch {
    return { status: 'none' };
  } finally {
    if (socket) closeSocketQuietly(socket);
  }
}
