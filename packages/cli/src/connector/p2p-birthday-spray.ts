// Pure helpers for Tailscale-style Birthday Paradox IPv4 NAT traversal:
// STUN USERNAME parsing, range-aware random + PBA port schedule generation,
// and single-socket STUN external endpoint discovery.

import crypto from 'node:crypto';
import dgram from 'node:dgram';
import dns from 'node:dns/promises';
import {
  type IceServerConfig,
  getIpFamily,
  isBlockedCandidateIp,
} from 'herdr-remote-relay/protocol';
import { normalizeIp } from './nat/interface-filter.js';
import { generatePinholeWarmingPorts } from './nat/port-predictor.js';
import { sendStunRequest } from './nat/stun-transport.js';
import { extractStunUrls } from './p2p-autonat.js';

const STUN_MAGIC_COOKIE = 0x2112a442;
const STUN_BINDING_REQUEST = 0x0001;
const STUN_ATTR_USERNAME = 0x0006;
const MIN_EPHEMERAL_PORT = 1_024;
const MAX_PORT = 65_535;
const DEFAULT_SPRAY_TOTAL_PORTS = 4_096;
const GENTLE_SPRAY_TOTAL_PORTS = 384;
const GENTLE_SPRAY_BATCH_SIZE = 4;
const GENTLE_SPRAY_INTERVAL_MS = 110;
const DEFAULT_WAVE1_PORTS = 3_072;
const DEFAULT_SPRAY_TTL = 4;
const NORMAL_UDP_TTL = 64;
const SNIPER_BATCH_SIZE = 8;
const SNIPER_INTERVAL_MS = 25;
const DEFAULT_SNIPER_PAUSE_MS = 650;
const WAVE2_DELAY_MS = 1_400;
const LOW_TTL_PROBE_TIMEOUT_MS = 220;
const PBA_PRIORITY_BUDGET = 128;
const SUBRANGE_PRIORITY_BUDGET = 768;
const STUN_PROBE_RETRY_DELAYS_MS = [350, 700] as const;
const MAX_STUN_DISCOVERY_TARGETS = 3;

// Non-STUN / non-DTLS 16-byte probe (first byte 0xc0 per RFC 7983 demux) so
// browsers silently drop it if it arrives while still opening the host NAT3 pinhole.
export const PINHOLE_PROBE_PACKET = Buffer.from([
  0xc0, 0x00, 0x00, 0x00, 0x68, 0x65, 0x72, 0x64, 0x72, 0x2d, 0x70, 0x32, 0x70, 0x00, 0x00, 0x01,
]);

/** Extract RFC 5389 STUN Binding Request USERNAME attribute, or null for non-STUN packets. */
export function parseStunUsername(packet: Buffer): string | null {
  if (packet.length < 20) return null;
  if (packet.readUInt16BE(0) !== STUN_BINDING_REQUEST) return null;
  if (packet.readUInt32BE(4) !== STUN_MAGIC_COOKIE) return null;
  const msgLen = packet.readUInt16BE(2);
  let offset = 20;
  const end = Math.min(packet.length, 20 + msgLen);
  while (offset + 4 <= end) {
    const attrType = packet.readUInt16BE(offset);
    const attrLen = packet.readUInt16BE(offset + 2);
    if (attrType === STUN_ATTR_USERNAME && offset + 4 + attrLen <= end) {
      return packet.subarray(offset + 4, offset + 4 + attrLen).toString('utf8');
    }
    offset += 4 + ((attrLen + 3) & ~3);
  }
  return null;
}

function inferEphemeralRange(observedPorts: readonly number[]): [number, number] {
  const valid = observedPorts.filter((p) => Number.isInteger(p) && p >= MIN_EPHEMERAL_PORT);
  if (valid.length === 0) return [MIN_EPHEMERAL_PORT, MAX_PORT];
  const minObserved = Math.min(...valid);
  if (minObserved >= 49_152) return [49_152, MAX_PORT];
  if (minObserved >= 32_768) return [32_768, MAX_PORT];
  if (minObserved >= 10_000) return [10_000, MAX_PORT];
  return [MIN_EPHEMERAL_PORT, MAX_PORT];
}

function appendRandomUniquePorts(
  target: number[],
  seen: Set<number>,
  minPort: number,
  maxPort: number,
  limit: number,
): void {
  const span = maxPort - minPort + 1;
  if (span <= 0 || target.length >= limit) return;
  let attempts = 0;
  const maxAttempts = Math.min(span * 2, (limit - target.length) * 8 + 64);
  while (target.length < limit && attempts < maxAttempts) {
    attempts += 1;
    const candidate = minPort + crypto.randomInt(span);
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    target.push(candidate);
  }
}

/**
 * Generate a range-aware Birthday Paradox pinhole spray schedule:
 * 0) exact observed ports (Wave-0 local UDP ports for port-preserving NAT4 + STUN srflx ports),
 * 1) tight sequential/PBA window around observed ports,
 * 2) uniformly random ports inside the inferred NAT4 ephemeral sub-range,
 * 3) uniformly random ports across the full 1024..65535 space.
 */
export function generateBirthdaySprayPorts(options: {
  observedPorts?: readonly number[];
  totalPorts?: number;
}): number[] {
  const total = Math.max(0, Math.floor(options.totalPorts ?? DEFAULT_SPRAY_TOTAL_PORTS));
  if (total === 0) return [];

  const observed = (options.observedPorts ?? []).filter(
    (p) => Number.isInteger(p) && p >= MIN_EPHEMERAL_PORT && p <= MAX_PORT,
  );
  const ports: number[] = [];
  const seen = new Set<number>();

  // Phase 0: spray exact observed ports first (hits port-preserving corporate NAT4
  // in ~12 packets before any speculative sweep ever runs).
  for (const port of observed) {
    if (ports.length >= total) break;
    if (seen.has(port)) continue;
    seen.add(port);
    ports.push(port);
  }

  if (observed.length > 0 && ports.length < total) {
    for (const port of generatePinholeWarmingPorts({
      observedPorts: observed,
      maxCount: Math.min(PBA_PRIORITY_BUDGET, total - ports.length),
    })) {
      if (ports.length >= total) break;
      if (seen.has(port)) continue;
      seen.add(port);
      ports.push(port);
    }
  }

  const [subMin, subMax] = inferEphemeralRange(observed);
  if (subMin > MIN_EPHEMERAL_PORT && ports.length < total) {
    const subLimit = Math.min(total, ports.length + SUBRANGE_PRIORITY_BUDGET);
    appendRandomUniquePorts(ports, seen, subMin, subMax, subLimit);
  }

  appendRandomUniquePorts(ports, seen, MIN_EPHEMERAL_PORT, MAX_PORT, total);
  return ports;
}

/** Build spray port list and stealth-aware pacing options for one birthday attempt. */
export function buildBirthdaySprayPlan(options: {
  observedPorts?: readonly number[];
  stealthTtl: boolean;
  totalPorts?: number;
  batchSize?: number;
  intervalMs?: number;
}): { ports: number[]; sniperCount: number; batchSize?: number; intervalMs?: number } {
  const ports = generateBirthdaySprayPorts({
    observedPorts: options.observedPorts,
    totalPorts:
      options.totalPorts ??
      (options.stealthTtl ? DEFAULT_SPRAY_TOTAL_PORTS : GENTLE_SPRAY_TOTAL_PORTS),
  });
  const uniqueObserved = new Set(
    (options.observedPorts ?? []).filter(
      (p) => Number.isInteger(p) && p >= MIN_EPHEMERAL_PORT && p <= MAX_PORT,
    ),
  );
  return {
    ports,
    sniperCount: Math.min(uniqueObserved.size, ports.length),
    batchSize: options.batchSize ?? (options.stealthTtl ? undefined : GENTLE_SPRAY_BATCH_SIZE),
    intervalMs: options.intervalMs ?? (options.stealthTtl ? undefined : GENTLE_SPRAY_INTERVAL_MS),
  };
}

export function randomIceToken(length: number): string {
  return crypto.randomBytes(length).toString('base64').replace(/[=]/g, '').slice(0, length);
}

function bindUdpSocket(socket: dgram.Socket, ip: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (err: Error) => {
      socket.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      socket.off('error', onError);
      resolve();
    };
    socket.once('error', onError);
    socket.once('listening', onListening);
    socket.bind(0, ip);
  });
}

function parseStunHostPort(url: string): { host: string; port: number } | null {
  const match = /^stun:(?:\[([^\]]+)\]|([^:?/]+))(?::(\d+))?/i.exec(url.trim());
  if (!match) return null;
  const host = match[1] || match[2];
  const port = match[3] ? Number.parseInt(match[3], 10) : 3_478;
  if (!host || !Number.isInteger(port) || port < 1 || port > MAX_PORT) return null;
  return { host, port };
}

async function resolveIpv4StunEndpoint(
  host: string,
  allowLoopback: boolean,
): Promise<string | null> {
  const normalized = normalizeIp(host);
  if (getIpFamily(normalized) === 'ipv4') {
    return isBlockedCandidateIp(normalized, { allowLoopback, allowMdns: false })
      ? null
      : normalized;
  }
  if (getIpFamily(normalized) === 'ipv6') return null;
  try {
    const addrs = await dns.resolve4(host);
    for (const addr of addrs) {
      const ip = normalizeIp(addr);
      if (!isBlockedCandidateIp(ip, { allowLoopback, allowMdns: false })) return ip;
    }
  } catch {
    // DNS failures fall through to the next candidate STUN server.
  }
  return null;
}

/** Discover the external IPv4:port of `sock` via the fastest verified IPv4 STUN target. */
async function discoverSocketExternalIpv4(
  sock: dgram.Socket,
  params: {
    probedStunUrls: readonly string[];
    iceServers: readonly IceServerConfig[];
    allowLoopback: boolean;
    isClosed: () => boolean;
  },
): Promise<{ ip: string; port: number; stunIp: string; stunPort: number } | null> {
  const urls = [...params.probedStunUrls, ...extractStunUrls(params.iceServers)];
  const seen = new Set<string>();
  let tried = 0;

  for (const url of urls) {
    if (params.isClosed() || tried >= MAX_STUN_DISCOVERY_TARGETS) break;
    const parsed = parseStunHostPort(url);
    if (!parsed) continue;
    const key = `${parsed.host.toLowerCase()}:${parsed.port}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const ip = await resolveIpv4StunEndpoint(parsed.host, params.allowLoopback);
    if (params.isClosed() || !ip) continue;
    tried += 1;

    const res = await sendStunRequest(sock, ip, parsed.port, {
      retryDelaysMs: STUN_PROBE_RETRY_DELAYS_MS,
    });
    if (params.isClosed()) return null;
    const mapped = res?.response.type === 'success' ? res.response.mappedAddress : undefined;
    if (mapped && getIpFamily(mapped.ip) === 'ipv4') {
      return { ip: mapped.ip, port: mapped.port, stunIp: ip, stunPort: parsed.port };
    }
  }
  return null;
}

/**
 * Check whether low IP TTL actually expires before reaching the public STUN server.
 * Local TUN proxies (e.g. Clash/mihomo utun) rewrite outbound UDP sockets to TTL=64,
 * causing high-rate low-TTL pinhole sprays to leak straight into remote firewalls.
 */
async function isLowTtlStealthEffective(
  sock: dgram.Socket,
  stunIp: string,
  stunPort: number,
  ttl = DEFAULT_SPRAY_TTL,
): Promise<boolean> {
  setSocketTtlSafe(sock, ttl);
  try {
    const res = await sendStunRequest(sock, stunIp, stunPort, {
      retryDelaysMs: [LOW_TTL_PROBE_TIMEOUT_MS],
    });
    return res?.response.type !== 'success';
  } finally {
    setSocketTtlSafe(sock, NORMAL_UDP_TTL);
  }
}

/** Bind an ephemeral IPv4 UDP socket preferring `preferredIp` with wildcard fallback. */
export async function createBoundIpv4Socket(preferredIp?: string): Promise<dgram.Socket> {
  const sock = dgram.createSocket('udp4');
  sock.on('error', () => {
    // Ignore transient UDP socket errors during speculative NAT3 pinhole spraying.
  });
  try {
    await bindUdpSocket(sock, preferredIp ?? '0.0.0.0');
  } catch {
    await bindUdpSocket(sock, '0.0.0.0');
  }
  return sock;
}

/**
 * Discover the external IPv4:port of `sock` and verify whether low IP TTL expires
 * before reaching the public STUN server (returns `stealthTtl: false` when a local
 * TUN proxy rewrites outbound sockets to TTL=64).
 */
export async function probeHostBirthdayEndpoint(
  sock: dgram.Socket,
  params: {
    probedStunUrls: readonly string[];
    iceServers: readonly IceServerConfig[];
    allowLoopback: boolean;
    sprayTtl: number;
    override?: { ip: string; port?: number };
    isClosed: () => boolean;
  },
): Promise<{ ip: string; port: number; stealthTtl: boolean } | null> {
  if (params.override) {
    return {
      ip: params.override.ip,
      port: params.override.port ?? sock.address().port,
      stealthTtl: true,
    };
  }
  const mapped = await discoverSocketExternalIpv4(sock, params);
  if (!mapped || params.isClosed()) return null;
  const stealthTtl = await isLowTtlStealthEffective(
    sock,
    mapped.stunIp,
    mapped.stunPort,
    params.sprayTtl,
  );
  if (params.isClosed()) return null;
  return { ip: mapped.ip, port: mapped.port, stealthTtl };
}

/** Bind a local 127.0.0.1 UDP socket forwarding outbound werift packets to `remoteIp:remotePort`. */
export async function createLoopbackBridgeSocket(
  hostSock: dgram.Socket,
  remoteIp: string,
  remotePort: number,
  isAlive: () => boolean,
  onOutbound?: (packet: Buffer) => void,
): Promise<{ socket: dgram.Socket; port: number }> {
  const bridge = dgram.createSocket('udp4');
  bridge.on('error', () => {
    // Ignore bridge UDP errors during close.
  });
  await bindUdpSocket(bridge, '127.0.0.1');
  bridge.on('message', (outMsg) => {
    if (!isAlive()) return;
    onOutbound?.(outMsg);
    try {
      hostSock.send(outMsg, remotePort, remoteIp);
    } catch {
      // Ignore outbound send errors on teardown.
    }
  });
  return { socket: bridge, port: bridge.address().port };
}

function setSocketTtlSafe(socket: dgram.Socket, ttl: number): void {
  try {
    socket.setTTL(ttl);
  } catch {
    // Ignore unsupported TTL errors on virtual/test sockets.
  }
}

export interface BirthdaySprayScheduleOptions {
  socket: dgram.Socket;
  clientIp: string;
  ports: readonly number[];
  sniperCount?: number;
  sniperPauseMs?: number;
  sprayTtl?: number;
  batchSize?: number;
  intervalMs?: number;
  isAlive: () => boolean;
}

/**
 * Spray NAT3 pinholes in paced waves while keeping `sprayTtl` set across every
 * awaited `dgram.send()` callback (Node defers `uv_udp_send` to nextTick, so
 * restoring TTL synchronously would leak packets with TTL=64). Starts with a
 * short exact-port sniper burst + pause so port-preserving NAT4 peers collide
 * in ~12 packets without triggering remote IPS port-scan blacklists.
 */
export function startBirthdaySpraySchedule(options: BirthdaySprayScheduleOptions): () => void {
  const { socket, clientIp, ports, isAlive } = options;
  const sprayTtl = Math.max(1, Math.min(255, Math.floor(options.sprayTtl ?? DEFAULT_SPRAY_TTL)));
  const batchSize = Math.max(1, Math.floor(options.batchSize ?? 32));
  const intervalMs = Math.max(5, Math.floor(options.intervalMs ?? 10));
  const sniperCount = Math.max(0, Math.min(ports.length, Math.floor(options.sniperCount ?? 0)));
  const sniperPauseMs = Math.max(0, Math.floor(options.sniperPauseMs ?? DEFAULT_SNIPER_PAUSE_MS));
  const timers = new Set<NodeJS.Timeout>();
  let stopped = false;

  const schedule = (fn: () => void, delayMs: number) => {
    if (stopped || !isAlive()) return;
    const timer = setTimeout(() => {
      timers.delete(timer);
      if (!stopped && isAlive()) fn();
    }, delayMs);
    timer.unref?.();
    timers.add(timer);
  };

  const sendOne = (port: number): Promise<void> =>
    new Promise((resolve) => {
      try {
        socket.send(PINHOLE_PROBE_PACKET, port, clientIp, () => resolve());
      } catch {
        resolve();
      }
    });

  const sendSlice = (
    slice: readonly number[],
    perBatch: number,
    stepMs: number,
    onDone: () => void,
  ) => {
    if (slice.length === 0) {
      onDone();
      return;
    }
    let cursor = 0;
    const tick = () => {
      if (stopped || !isAlive()) return;
      const batch = slice.slice(cursor, cursor + perBatch);
      cursor += batch.length;
      if (sprayTtl !== NORMAL_UDP_TTL) setSocketTtlSafe(socket, sprayTtl);
      void Promise.all(batch.map(sendOne)).then(() => {
        if (stopped || !isAlive()) return;
        if (cursor < slice.length) schedule(tick, stepMs);
        else onDone();
      });
    };
    tick();
  };

  const finishAll = () => {
    if (!stopped) setSocketTtlSafe(socket, NORMAL_UDP_TTL);
  };

  const sniper = ports.slice(0, sniperCount);
  const rest = ports.slice(sniperCount);
  const wave1End = Math.min(rest.length, DEFAULT_WAVE1_PORTS);
  const wave1 = rest.slice(0, wave1End);
  const wave2 = rest.slice(wave1End);

  const launchMainWaves = () => {
    sendSlice(wave1, batchSize, intervalMs, () => {
      if (wave2.length > 0) {
        schedule(() => sendSlice(wave2, batchSize, intervalMs, finishAll), WAVE2_DELAY_MS);
      } else {
        finishAll();
      }
    });
  };

  if (sniper.length > 0) {
    sendSlice(sniper, SNIPER_BATCH_SIZE, SNIPER_INTERVAL_MS, () => {
      setSocketTtlSafe(socket, NORMAL_UDP_TTL);
      if (rest.length === 0) return;
      if (sniperPauseMs > 0) schedule(launchMainWaves, sniperPauseMs);
      else launchMainWaves();
    });
  } else {
    launchMainWaves();
  }

  return () => {
    stopped = true;
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
    setSocketTtlSafe(socket, NORMAL_UDP_TTL);
  };
}
