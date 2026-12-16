// Symmetric NAT port-stride analysis and RFC 8839 predicted ICE candidate
// generation (both remote browser-port prediction and local host-port trickle).

import net from 'node:net';
import { isBlockedCandidateIp, normalizeIp } from './interface-filter.js';

const MIN_EPHEMERAL_PORT = 1024;
const MAX_PORT = 65535;
const MAX_SEQUENTIAL_STRIDE = 64;
const MAX_NOISY_SEQUENTIAL_SPAN = 256;
const FORWARD_PREDICTION_STEPS = 12;
const JITTER_DISTANCES = [1, 2, 3, 4] as const;
const DEFAULT_REMOTE_MAX_COUNT = 32;
const DEFAULT_LOCAL_MAX_COUNT = 20;
const DEFAULT_WARM_MAX_COUNT = 256;
const WARM_PRIMARY_SWEEP = 96;
const WARM_SECONDARY_SWEEP = 24;
const CGNAT_PBA_BLOCK_SIZES = [256, 512] as const;
// RFC 8445 §5.1.2.1 srflx type preference (100) << 24 | localPref (65535) << 8 | component (255).
const DEFAULT_SRFLX_PRIORITY = ((100 << 24) | (65535 << 8) | 255) >>> 0;
const FOUNDATION_SANITIZE_PATTERN = /[^a-zA-Z0-9+/]/g;

export interface PeerSrflxCandidate {
  ip: string;
  port: number;
  foundation?: string;
  basePort?: number;
}

export type PeerNatAnalysis =
  | { natType: 'cone'; ip: string; baseExternalPort: number }
  | { natType: 'symmetric_sequential'; ip: string; lastPort: number; stride: number }
  | { natType: 'symmetric_random'; ip: string }
  | { natType: 'unknown'; ip?: string };

export interface PredictRemoteCandidatesOptions {
  ip: string;
  lastPort: number;
  stride: number;
  maxCount?: number;
  priority?: number;
  foundation?: string;
}

export interface PredictLocalCandidatesOptions {
  ip: string;
  basePort: number;
  stride: number;
  maxCount?: number;
  foundation?: string;
  priority?: number;
}

function isValidPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1 && port <= MAX_PORT;
}

function isPredictablePort(port: number): boolean {
  return Number.isInteger(port) && port >= MIN_EPHEMERAL_PORT && port <= MAX_PORT;
}

function sanitizeFoundation(raw: string | undefined, fallback: string): string {
  const cleaned = (raw ?? '').replace(FOUNDATION_SANITIZE_PATTERN, '').slice(0, 24);
  return cleaned || fallback;
}

function formatSrflxCandidate(params: {
  foundation: string;
  priority: number;
  ip: string;
  port: number;
}): string {
  const raddr = net.isIP(params.ip) === 6 ? '::' : '0.0.0.0';
  const prio = Math.max(1, Math.floor(params.priority)) >>> 0;
  return `candidate:${params.foundation} 1 udp ${prio} ${params.ip} ${params.port} typ srflx raddr ${raddr} rport 0`;
}

/**
 * Parse an RFC 8839 SDP `srflx` candidate line (with or without leading `a=`)
 * into a structured `{ ip, port, foundation, basePort }` object.
 */
export function parseSrflxCandidateLine(line: string): PeerSrflxCandidate | null {
  const trimmed = line.trim().replace(/^a=/i, '');
  const match =
    /^candidate:([a-zA-Z0-9+/]{1,32})\s+(\d+)\s+udp\s+\d+\s+(\S+)\s+(\d+)\s+typ\s+srflx(?:\s+(.*))?$/i.exec(
      trimmed,
    );
  if (!match) return null;
  const foundation = match[1];
  const component = Number.parseInt(match[2], 10);
  const ip = normalizeIp(match[3]);
  const port = Number.parseInt(match[4], 10);
  if (component !== 1 || isBlockedCandidateIp(ip) || !isValidPort(port)) return null;

  const rest = match[5] ?? '';
  const rportMatch = /\brport\s+(\d+)\b/i.exec(rest);
  const parsedRport = rportMatch ? Number.parseInt(rportMatch[1], 10) : undefined;
  const basePort = parsedRport !== undefined && isValidPort(parsedRport) ? parsedRport : undefined;

  return { ip, port, foundation, ...(basePort !== undefined ? { basePort } : {}) };
}

/**
 * Analyze trickled remote `srflx` candidates observed from 2+ STUN targets on
 * the same base socket to classify the remote peer's NAT behavior and port stride.
 */
export function analyzePeerSrflxCandidates(
  candidates: readonly PeerSrflxCandidate[],
): PeerNatAnalysis {
  const valid: Array<{ ip: string; port: number; basePort?: number }> = [];
  for (const cand of candidates) {
    const ip = normalizeIp(cand.ip);
    if (isBlockedCandidateIp(ip) || !isValidPort(cand.port)) continue;
    const basePort =
      cand.basePort !== undefined && isValidPort(cand.basePort) ? cand.basePort : undefined;
    valid.push({ ip, port: cand.port, basePort });
  }
  if (valid.length === 0) return { natType: 'unknown' };

  // Group by (ip, basePort) when basePort is known; otherwise group by ip so
  // candidates from distinct STUN servers (which have distinct RFC 8445 foundations) stay paired.
  const groups = new Map<string, Array<{ ip: string; port: number }>>();
  for (const item of valid) {
    const key = item.basePort !== undefined ? `${item.ip}|${item.basePort}` : item.ip;
    const list = groups.get(key) ?? [];
    list.push({ ip: item.ip, port: item.port });
    groups.set(key, list);
  }

  let bestGroup: Array<{ ip: string; port: number }> = [];
  for (const group of groups.values()) {
    if (group.length > bestGroup.length) bestGroup = group;
  }

  if (bestGroup.length < 2) {
    return { natType: 'unknown', ip: bestGroup[0]?.ip };
  }

  const ip = bestGroup[0].ip;
  const firstPort = bestGroup[0].port;
  if (bestGroup.every((c) => c.port === firstPort)) {
    return { natType: 'cone', ip, baseExternalPort: firstPort };
  }

  // Collapse consecutive duplicates while preserving observation order.
  const orderedDistinct: number[] = [];
  for (const entry of bestGroup) {
    if (orderedDistinct[orderedDistinct.length - 1] !== entry.port) {
      orderedDistinct.push(entry.port);
    }
  }

  if (orderedDistinct.length < 2) {
    return { natType: 'cone', ip, baseExternalPort: firstPort };
  }

  const deltas: number[] = [];
  for (let i = 1; i < orderedDistinct.length; i += 1) {
    deltas.push(orderedDistinct[i] - orderedDistinct[i - 1]);
  }

  const stride = deltas[0];
  const absStride = Math.abs(stride);

  // Exact constant stride across all observations.
  if (
    absStride >= 1 &&
    absStride <= MAX_SEQUENTIAL_STRIDE &&
    deltas.every((delta) => delta === stride)
  ) {
    return {
      natType: 'symmetric_sequential',
      ip,
      lastPort: orderedDistinct[orderedDistinct.length - 1],
      stride,
    };
  }

  // Carrier CGNATs share port pools across concurrent subscribers, producing
  // noisy same-sign monotonic steps (e.g. +1, +9) or tight 256-port PBA clusters.
  const minPort = Math.min(...orderedDistinct);
  const maxPort = Math.max(...orderedDistinct);
  const span = maxPort - minPort;
  if (orderedDistinct.length >= 3 && span <= MAX_NOISY_SEQUENTIAL_SPAN) {
    const sign = Math.sign(stride);
    const allMonotonicBounded = deltas.every(
      (delta) =>
        Math.sign(delta) === sign &&
        Math.abs(delta) >= 1 &&
        Math.abs(delta) <= MAX_SEQUENTIAL_STRIDE,
    );
    if (allMonotonicBounded) {
      const minStep = Math.min(...deltas.map((d) => Math.abs(d)));
      return {
        natType: 'symmetric_sequential',
        ip,
        lastPort: orderedDistinct[orderedDistinct.length - 1],
        stride: minStep * sign,
      };
    }
    return {
      natType: 'symmetric_sequential',
      ip,
      lastPort: maxPort,
      stride: 1,
    };
  }

  return { natType: 'symmetric_random', ip };
}

/**
 * Generate RFC 8839 predicted remote `srflx` candidate lines for a
 * `symmetric_sequential` browser peer: forward stride steps (`lastPort + k * stride`,
 * `k = 1..12`) plus tight adjacent jitter offsets (`±1..±4`) around the predicted
 * window, deduplicated, clamped to `1024..65535`, and capped at `maxCount`.
 */
export function generatePredictedRemoteCandidates(
  options: PredictRemoteCandidatesOptions,
): string[] {
  const ip = normalizeIp(options.ip);
  const maxCount = Math.max(0, Math.floor(options.maxCount ?? DEFAULT_REMOTE_MAX_COUNT));
  if (
    maxCount === 0 ||
    isBlockedCandidateIp(ip) ||
    !isValidPort(options.lastPort) ||
    !Number.isInteger(options.stride) ||
    options.stride === 0 ||
    Math.abs(options.stride) > MAX_SEQUENTIAL_STRIDE
  ) {
    return [];
  }

  const seen = new Set<number>([options.lastPort]);
  const ports: number[] = [];
  const pushPort = (port: number): boolean => {
    if (ports.length >= maxCount) return false;
    if (!isPredictablePort(port) || seen.has(port)) return false;
    seen.add(port);
    ports.push(port);
    return true;
  };

  // 1. Forward predicted ports along the observed stride (k = 1..12).
  const forwardCenters: number[] = [];
  for (let k = 1; k <= FORWARD_PREDICTION_STEPS && ports.length < maxCount; k += 1) {
    const predicted = options.lastPort + k * options.stride;
    if (isPredictablePort(predicted)) {
      forwardCenters.push(predicted);
      pushPort(predicted);
    }
  }

  // 2. Tight symmetric jitter offsets (±1..±4) around leading predicted ports to
  // absorb concurrent background NAT allocations without starving negative offsets.
  for (const dist of JITTER_DISTANCES) {
    if (ports.length >= maxCount) break;
    for (const center of forwardCenters) {
      if (ports.length >= maxCount) break;
      pushPort(center + dist);
      pushPort(center - dist);
    }
    pushPort(options.lastPort + dist);
    pushPort(options.lastPort - dist);
  }

  const basePriority = options.priority ?? DEFAULT_SRFLX_PRIORITY;
  const foundationPrefix = sanitizeFoundation(options.foundation, 'predr');

  return ports.map((port, idx) =>
    formatSrflxCandidate({
      foundation: `${foundationPrefix}${idx + 1}`,
      priority: Math.max(1, basePriority - idx * 256),
      ip,
      port,
    }),
  );
}

/**
 * Generate RFC 8839 predicted local `srflx` candidate lines (`basePort + k * stride`)
 * to trickle to a Cone-NAT browser when the host sits behind a `symmetric_sequential` NAT.
 */
export function generatePredictedLocalSrflxCandidates(
  options: PredictLocalCandidatesOptions,
): string[] {
  const ip = normalizeIp(options.ip);
  const maxCount = Math.max(0, Math.floor(options.maxCount ?? DEFAULT_LOCAL_MAX_COUNT));
  if (
    maxCount === 0 ||
    isBlockedCandidateIp(ip) ||
    !isValidPort(options.basePort) ||
    !Number.isInteger(options.stride) ||
    options.stride === 0 ||
    Math.abs(options.stride) > MAX_SEQUENTIAL_STRIDE
  ) {
    return [];
  }

  const seen = new Set<number>([options.basePort]);
  const ports: number[] = [];
  for (let k = 1; ports.length < maxCount && k <= maxCount * 2; k += 1) {
    const predicted = options.basePort + k * options.stride;
    if (!isPredictablePort(predicted)) break;
    if (seen.has(predicted)) continue;
    seen.add(predicted);
    ports.push(predicted);
  }

  const basePriority = options.priority ?? DEFAULT_SRFLX_PRIORITY;
  const foundationPrefix = sanitizeFoundation(options.foundation, 'predl');

  return ports.map((port, idx) =>
    formatSrflxCandidate({
      foundation: `${foundationPrefix}${idx + 1}`,
      priority: Math.max(1, basePriority - idx * 256),
      ip,
      port,
    }),
  );
}

export interface PinholeWarmingOptions {
  observedPorts: readonly number[];
  excludePorts?: ReadonlySet<number>;
  maxCount?: number;
  stride?: number;
}

/**
 * Build a prioritized list of candidate remote UDP ports for Wave 2 active
 * NAT pinhole warming on a Cone-NAT host: covers noisy sequential CGNAT drift
 * (+1..+96 / -1..-24) and aligned carrier Port Block Allocation (PBA) 256/512
 * windows around the peer's observed srflx port(s).
 */
export function generatePinholeWarmingPorts(options: PinholeWarmingOptions): number[] {
  const validObserved = options.observedPorts.filter(isPredictablePort);
  const maxCount = Math.max(0, Math.floor(options.maxCount ?? DEFAULT_WARM_MAX_COUNT));
  if (validObserved.length === 0 || maxCount === 0) return [];

  const seen = new Set<number>(validObserved);
  if (options.excludePorts) {
    for (const p of options.excludePorts) seen.add(p);
  }
  const ports: number[] = [];
  const push = (port: number): boolean => {
    if (ports.length >= maxCount) return false;
    if (!isPredictablePort(port) || seen.has(port)) return false;
    seen.add(port);
    ports.push(port);
    return true;
  };

  const minObserved = Math.min(...validObserved);
  const maxObserved = Math.max(...validObserved);
  const anchor = validObserved[validObserved.length - 1];
  const negativeDir = typeof options.stride === 'number' && options.stride < 0;

  // 1. Primary directional sweep for noisy sequential carrier CGNATs.
  if (negativeDir) {
    for (let d = 1; d <= WARM_PRIMARY_SWEEP && ports.length < maxCount; d += 1) {
      push(minObserved - d);
    }
    for (let d = 1; d <= WARM_SECONDARY_SWEEP && ports.length < maxCount; d += 1) {
      push(maxObserved + d);
    }
  } else {
    for (let d = 1; d <= WARM_PRIMARY_SWEEP && ports.length < maxCount; d += 1) {
      push(maxObserved + d);
    }
    for (let d = 1; d <= WARM_SECONDARY_SWEEP && ports.length < maxCount; d += 1) {
      push(minObserved - d);
    }
  }

  // 2. Aligned carrier CGNAT PBA blocks (256-port then 512-port) expanding outward from anchor.
  for (const blockSize of CGNAT_PBA_BLOCK_SIZES) {
    if (ports.length >= maxCount) break;
    const blockStart = Math.max(MIN_EPHEMERAL_PORT, Math.floor(anchor / blockSize) * blockSize);
    const blockEnd = Math.min(MAX_PORT, blockStart + blockSize - 1);
    const maxRadius = Math.max(anchor - blockStart, blockEnd - anchor);
    for (let radius = 1; radius <= maxRadius && ports.length < maxCount; radius += 1) {
      const hi = anchor + radius;
      if (hi <= blockEnd) push(hi);
      const lo = anchor - radius;
      if (lo >= blockStart) push(lo);
    }
  }

  return ports;
}
