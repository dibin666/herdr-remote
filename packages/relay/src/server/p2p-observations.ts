// Bounded in-memory cache of observed browser NAT traits (from passive srflx
// candidate inspection) and per-client/subnet P2P failure telemetry.

import type {
  P2pFallbackReason,
  P2pNatType,
  P2pStatePayload,
  P2pStrategy,
} from '../protocol/index.js';
import { normalizeIpAddress } from './ip-address.js';
import type { RelayClient } from './types.js';

const P2P_OBSERVATION_TTL_MS = 30 * 60 * 1_000;
const P2P_MAX_OBSERVATIONS = 1_024;
const P2P_SEQUENTIAL_STRIDE_MAX = 64;
const P2P_MAX_TRACKED_ATTEMPTS = 2;

export interface ObservationKeys {
  clientKey: string;
  subnetKey?: string;
}

interface ObservationRecord {
  browserNatType?: P2pNatType;
  lastDirectStrategy?: P2pStrategy;
  suspectedSymmetric: boolean;
  failureCount: number;
  birthdayFailures: number;
  lastCountedAttemptId?: string;
  updatedAt: number;
  /** Attempt id -> socket key -> observed external UDP srflx ports. */
  srflxByAttempt: Map<string, Map<string, Set<number>>>;
}

interface ParsedSrflxCandidate {
  ip: string;
  port: number;
  raddr?: string;
  rport?: number;
}

function subnetKeyForIp(ip: string | null | undefined): string | undefined {
  if (!ip) return undefined;
  const normalized = normalizeIpAddress(ip, { allowZoneId: false });
  if (!normalized) return undefined;
  if (normalized.family === 'ipv4') {
    const [a, b, c] = normalized.bytes;
    // Do not share subnet state across loopback/unspecified local clients.
    if (a === 127 || a === 0) return undefined;
    return `subnet:v4:${a}.${b}.${c}`;
  }
  const bytes = normalized.bytes;
  const isLoopback = bytes.slice(0, 15).every((v) => v === 0) && bytes[15] === 1;
  const isUnspecified = bytes.every((v) => v === 0);
  if (isLoopback || isUnspecified) return undefined;
  const g0 = ((bytes[0] << 8) | bytes[1]).toString(16);
  const g1 = ((bytes[2] << 8) | bytes[3]).toString(16);
  const g2 = ((bytes[4] << 8) | bytes[5]).toString(16);
  return `subnet:v6:${g0}:${g1}:${g2}`;
}

export function clientObservationKeys(client: RelayClient): ObservationKeys {
  const clientKey = `client:${client.browserClientId || client.id}`;
  const subnetKey = subnetKeyForIp(client.ip);
  return subnetKey ? { clientKey, subnetKey } : { clientKey };
}

function parseUdpSrflxCandidate(candidateLine: string): ParsedSrflxCandidate | null {
  const tokens = candidateLine.trim().split(/\s+/);
  if (tokens.length < 8) return null;
  if (!tokens[0].startsWith('candidate:') && !tokens[0].startsWith('a=candidate:')) return null;
  if (tokens[1] !== '1' || tokens[2].toLowerCase() !== 'udp') return null;
  if (tokens[6] !== 'typ' || tokens[7].toLowerCase() !== 'srflx') return null;
  const port = Number(tokens[5]);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return null;
  const result: ParsedSrflxCandidate = { ip: tokens[4], port };
  for (let i = 8; i + 1 < tokens.length; i += 2) {
    if (tokens[i] === 'raddr') result.raddr = tokens[i + 1];
    else if (tokens[i] === 'rport') {
      const rport = Number(tokens[i + 1]);
      if (Number.isInteger(rport) && rport >= 0 && rport <= 65_535) result.rport = rport;
    }
  }
  return result;
}

function classifyObservedPorts(ports: ReadonlySet<number>): P2pNatType | undefined {
  if (ports.size < 2) return undefined;
  const sorted = [...ports].sort((a, b) => a - b);
  for (let i = 1; i < sorted.length; i += 1) {
    if (sorted[i] - sorted[i - 1] > P2P_SEQUENTIAL_STRIDE_MAX) {
      return 'symmetric_random';
    }
  }
  return 'symmetric_sequential';
}

/** Bounded in-memory cache of observed browser NAT traits & retry failures. */
export class P2pObservationStore {
  private readonly records = new Map<string, ObservationRecord>();

  private getOrCreate(key: string, now: number): ObservationRecord {
    const existing = this.records.get(key);
    if (existing && now - existing.updatedAt < P2P_OBSERVATION_TTL_MS) {
      existing.updatedAt = now;
      return existing;
    }
    if (this.records.size >= P2P_MAX_OBSERVATIONS) {
      this.prune(now);
      if (this.records.size >= P2P_MAX_OBSERVATIONS) {
        const oldest = this.records.keys().next().value;
        if (oldest !== undefined) this.records.delete(oldest);
      }
    }
    const created: ObservationRecord = {
      suspectedSymmetric: false,
      failureCount: 0,
      birthdayFailures: 0,
      updatedAt: now,
      srflxByAttempt: new Map(),
    };
    this.records.set(key, created);
    return created;
  }

  private targetKeys(keys: ObservationKeys): string[] {
    return keys.subnetKey ? [keys.clientKey, keys.subnetKey] : [keys.clientKey];
  }

  /** Passively inspect a browser trickled candidate to spot symmetric NAT port shifts. */
  observeBrowserCandidate(
    keys: ObservationKeys,
    attemptId: string,
    candidateLine: string,
    now = Date.now(),
  ): P2pNatType | undefined {
    const parsed = parseUdpSrflxCandidate(candidateLine);
    if (!parsed) return undefined;
    const hasConcreteBase =
      Boolean(parsed.raddr) &&
      parsed.raddr !== '0.0.0.0' &&
      parsed.raddr !== '::' &&
      typeof parsed.rport === 'number' &&
      parsed.rport > 0;
    const socketKey = hasConcreteBase ? `${parsed.raddr}:${parsed.rport}` : `masked:${parsed.ip}`;

    let detected: P2pNatType | undefined;
    for (const key of this.targetKeys(keys)) {
      const record = this.getOrCreate(key, now);
      let bySocket = record.srflxByAttempt.get(attemptId);
      if (!bySocket) {
        if (record.srflxByAttempt.size >= P2P_MAX_TRACKED_ATTEMPTS) {
          const oldest = record.srflxByAttempt.keys().next().value;
          if (oldest !== undefined) record.srflxByAttempt.delete(oldest);
        }
        bySocket = new Map();
        record.srflxByAttempt.set(attemptId, bySocket);
      }
      let ports = bySocket.get(socketKey);
      if (!ports) {
        ports = new Set();
        bySocket.set(socketKey, ports);
      }
      ports.add(parsed.port);
      const classified = classifyObservedPorts(ports);
      if (classified) {
        record.browserNatType = classified;
        record.suspectedSymmetric = true;
        detected = classified;
      }
    }
    return detected;
  }

  /** Record transport outcome and optional NAT hints from `p2p_report`. */
  observeReport(
    keys: ObservationKeys,
    report: P2pStatePayload,
    hostNatType?: P2pNatType,
    attemptId?: string,
    now = Date.now(),
  ): void {
    for (const key of this.targetKeys(keys)) {
      const record = this.getOrCreate(key, now);
      if (report.browserNatType && report.browserNatType !== 'unknown') {
        record.browserNatType = report.browserNatType;
        if (
          report.browserNatType === 'symmetric_sequential' ||
          report.browserNatType === 'symmetric_random'
        ) {
          record.suspectedSymmetric = true;
        }
      }
      if (report.fallbackReason === 'dual_random_symmetric') {
        record.browserNatType = 'symmetric_random';
        record.suspectedSymmetric = true;
      }
      if (report.mode === 'direct') {
        record.failureCount = 0;
        record.birthdayFailures = 0;
        record.lastCountedAttemptId = undefined;
        if (report.strategy) record.lastDirectStrategy = report.strategy;
      } else if (
        report.mode === 'relay' &&
        (report.fallbackReason === 'ice_failed' || report.fallbackReason === 'timeout')
      ) {
        const duplicateAttempt =
          attemptId !== undefined && record.lastCountedAttemptId === attemptId;
        if (!duplicateAttempt) {
          if (attemptId !== undefined) record.lastCountedAttemptId = attemptId;
          record.failureCount += 1;
          if (report.strategy === 'birthday_punch') {
            record.birthdayFailures += 1;
            if (record.birthdayFailures >= 2 && record.lastDirectStrategy === 'birthday_punch') {
              record.lastDirectStrategy = undefined;
            }
          } else {
            record.birthdayFailures = 0;
          }
        }
        if (hostNatType === 'port_restricted' || hostNatType === 'address_restricted') {
          record.suspectedSymmetric = true;
        }
      }
    }
  }

  /** Record optional hints supplied by a browser on `p2p_retry`. */
  observeRetryHint(
    keys: ObservationKeys,
    browserNatType: P2pNatType | undefined,
    reason: P2pFallbackReason | undefined,
    hostNatType: P2pNatType | undefined,
    now = Date.now(),
  ): void {
    if (!browserNatType && !reason) return;
    // Retry hints reinforce NAT classification without double-counting an already-reported failure.
    for (const key of this.targetKeys(keys)) {
      const record = this.getOrCreate(key, now);
      if (browserNatType && browserNatType !== 'unknown') {
        record.browserNatType = browserNatType;
        if (browserNatType === 'symmetric_sequential' || browserNatType === 'symmetric_random') {
          record.suspectedSymmetric = true;
        }
      }
      if (
        (reason === 'ice_failed' || reason === 'timeout') &&
        (hostNatType === 'port_restricted' || hostNatType === 'address_restricted')
      ) {
        record.suspectedSymmetric = true;
        if (record.failureCount === 0) record.failureCount = 1;
      }
    }
  }

  lookup(
    keys: ObservationKeys,
    now = Date.now(),
  ): {
    browserNatType?: P2pNatType;
    lastDirectStrategy?: P2pStrategy;
    suspectedSymmetric: boolean;
    failureCount: number;
    birthdayFailures: number;
  } {
    const read = (key: string | undefined): ObservationRecord | undefined => {
      if (!key) return undefined;
      const entry = this.records.get(key);
      if (!entry) return undefined;
      if (now - entry.updatedAt >= P2P_OBSERVATION_TTL_MS) {
        this.records.delete(key);
        return undefined;
      }
      return entry;
    };
    const byClient = read(keys.clientKey);
    const bySubnet = read(keys.subnetKey);
    return {
      browserNatType: byClient?.browserNatType ?? bySubnet?.browserNatType,
      lastDirectStrategy: byClient?.lastDirectStrategy ?? bySubnet?.lastDirectStrategy,
      suspectedSymmetric: Boolean(byClient?.suspectedSymmetric || bySubnet?.suspectedSymmetric),
      failureCount: byClient?.failureCount ?? bySubnet?.failureCount ?? 0,
      birthdayFailures: byClient?.birthdayFailures ?? bySubnet?.birthdayFailures ?? 0,
    };
  }

  prune(now = Date.now()): void {
    for (const [key, entry] of this.records.entries()) {
      if (now - entry.updatedAt >= P2P_OBSERVATION_TTL_MS) {
        this.records.delete(key);
      }
    }
  }

  clear(): void {
    this.records.clear();
  }
}
