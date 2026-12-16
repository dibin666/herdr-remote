// Sanitizers and validators for WebRTC P2P signaling, NAT registration,
// AutoNAT probe payloads, ICE server lists, and transport telemetry.
// Browser-safe (no Node APIs).

import { sanitizeBirthdaySignal } from './p2p-birthday.js';
import {
  type BlockedIpOptions,
  isBlockedCandidateIp,
  isValidIpLiteral,
  normalizeHostLiteral,
} from './p2p-ip.js';
import {
  type HostP2pStatusPayload,
  type IceServerConfig,
  P2P_CANDIDATE_TYPES,
  P2P_FALLBACK_REASONS,
  P2P_IP_FAMILIES,
  P2P_IPV6_STATUSES,
  P2P_MAX_CANDIDATE_BYTES,
  P2P_MAX_ICE_SERVERS,
  P2P_MAX_MID_LENGTH,
  P2P_MAX_PROBE_CANDIDATES,
  P2P_MAX_REASON_LENGTH,
  P2P_MAX_RTT_MS,
  P2P_MAX_SDP_BYTES,
  P2P_NAT_TYPES,
  P2P_PROTOCOLS,
  P2P_SCOPES,
  P2P_STATE_MODES,
  P2P_STRATEGIES,
  type P2pCandidateType,
  type P2pFallbackReason,
  P2pFatalFallbackReasons,
  type P2pIpFamily,
  type P2pIpv6Status,
  type P2pNatType,
  type P2pProbeCandidate,
  type P2pProbeResultEntry,
  type P2pProtocol,
  type P2pScope,
  type P2pSignalPayload,
  type P2pStateMode,
  type P2pStatePayload,
  type P2pStrategy,
} from './p2p-types.js';

const P2P_SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;
const P2P_ATTEMPT_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const P2P_TOKEN_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;
const ICE_URL_PATTERN = /^(?:stuns?|turns?):[^\s,]{3,256}$/i;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
const MAX_MLINE_INDEX = 1024;
const MAX_PORT_STRIDE = 65_535;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isOneOf<T extends string>(list: readonly T[], value: unknown): value is T {
  return (list as readonly unknown[]).includes(value);
}

function isValidPort(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 65_535;
}

// ---------------------------------------------------------------------------
// Primitive ID & enum sanitizers
// ---------------------------------------------------------------------------

export function isValidP2pSessionId(value: unknown): value is string {
  return typeof value === 'string' && P2P_SESSION_ID_PATTERN.test(value);
}

export function isValidP2pAttemptId(value: unknown): value is string {
  return typeof value === 'string' && P2P_ATTEMPT_ID_PATTERN.test(value);
}

export function isValidP2pToken(value: unknown): value is string {
  return typeof value === 'string' && P2P_TOKEN_PATTERN.test(value);
}

export function sanitizeP2pNatType(value: unknown): P2pNatType | undefined {
  return isOneOf(P2P_NAT_TYPES, value) ? value : undefined;
}

export function sanitizeP2pScope(value: unknown): P2pScope | undefined {
  return isOneOf(P2P_SCOPES, value) ? value : undefined;
}

export function sanitizeP2pProtocol(value: unknown): P2pProtocol | undefined {
  return isOneOf(P2P_PROTOCOLS, value) ? value : undefined;
}

export function sanitizeP2pIpFamily(value: unknown): P2pIpFamily | undefined {
  return isOneOf(P2P_IP_FAMILIES, value) ? value : undefined;
}

export function sanitizeP2pCandidateType(value: unknown): P2pCandidateType | undefined {
  return isOneOf(P2P_CANDIDATE_TYPES, value) ? value : undefined;
}

export function sanitizeP2pIpv6Status(value: unknown): P2pIpv6Status | undefined {
  return isOneOf(P2P_IPV6_STATUSES, value) ? value : undefined;
}

export function sanitizeP2pStrategy(value: unknown): P2pStrategy | undefined {
  return isOneOf(P2P_STRATEGIES, value) ? value : undefined;
}

export function sanitizeP2pFallbackReason(value: unknown): P2pFallbackReason | undefined {
  return isOneOf(P2P_FALLBACK_REASONS, value) ? value : undefined;
}

export function isP2pFatalFallbackReason(value: unknown): boolean {
  return isOneOf(P2P_FALLBACK_REASONS, value) && P2pFatalFallbackReasons.has(value);
}

export function sanitizeP2pStateMode(value: unknown): P2pStateMode | undefined {
  return isOneOf(P2P_STATE_MODES, value) ? value : undefined;
}

export function sanitizeP2pReason(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const cleaned = value.trim().slice(0, P2P_MAX_REASON_LENGTH);
  return cleaned || undefined;
}

// ---------------------------------------------------------------------------
// Structured message payload sanitizers
// ---------------------------------------------------------------------------

export function sanitizeIceServers(value: unknown): IceServerConfig[] {
  if (!Array.isArray(value)) return [];
  const result: IceServerConfig[] = [];
  for (const raw of value) {
    if (result.length >= P2P_MAX_ICE_SERVERS) break;
    if (typeof raw === 'string') {
      const url = raw.trim();
      if (ICE_URL_PATTERN.test(url)) result.push({ urls: url });
      continue;
    }
    if (!isRecord(raw)) continue;
    const rawUrls = Array.isArray(raw.urls)
      ? raw.urls
      : typeof raw.urls === 'string'
        ? [raw.urls]
        : [];
    const urls = rawUrls
      .filter((u): u is string => typeof u === 'string')
      .map((u) => u.trim())
      .filter((u) => ICE_URL_PATTERN.test(u));
    if (urls.length === 0) continue;
    const sanitized: IceServerConfig = { urls: urls.length === 1 ? urls[0] : urls };
    if (typeof raw.username === 'string' && raw.username.length <= 256) {
      sanitized.username = raw.username;
    }
    if (typeof raw.credential === 'string' && raw.credential.length <= 256) {
      sanitized.credential = raw.credential;
    }
    result.push(sanitized);
  }
  return result;
}

/** Parse STUN/TURN ICE servers from an array, JSON array string, or comma-separated URLs. */
export function parseIceServers(value: unknown): IceServerConfig[] | null {
  if (Array.isArray(value)) return sanitizeIceServers(value);
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('[')) {
    try {
      return sanitizeIceServers(JSON.parse(trimmed));
    } catch {
      return null;
    }
  }
  return sanitizeIceServers(
    trimmed
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean),
  );
}

export function sanitizeP2pSignal(value: unknown): P2pSignalPayload | null {
  if (!isRecord(value)) return null;
  if (value.kind === 'offer' || value.kind === 'answer') {
    if (
      typeof value.sdp !== 'string' ||
      value.sdp.length === 0 ||
      value.sdp.length > P2P_MAX_SDP_BYTES ||
      value.sdp.includes('\0')
    ) {
      return null;
    }
    return { kind: value.kind, sdp: value.sdp };
  }
  if (value.kind === 'candidate') {
    if (
      typeof value.candidate !== 'string' ||
      value.candidate.length === 0 ||
      value.candidate.length > P2P_MAX_CANDIDATE_BYTES ||
      CONTROL_CHAR_PATTERN.test(value.candidate)
    ) {
      return null;
    }
    const signal: Extract<P2pSignalPayload, { kind: 'candidate' }> = {
      kind: 'candidate',
      candidate: value.candidate,
    };
    if (value.sdpMid !== undefined) {
      if (value.sdpMid === null) {
        signal.sdpMid = null;
      } else if (
        typeof value.sdpMid === 'string' &&
        value.sdpMid.length <= P2P_MAX_MID_LENGTH &&
        !CONTROL_CHAR_PATTERN.test(value.sdpMid)
      ) {
        signal.sdpMid = value.sdpMid;
      } else {
        return null;
      }
    }
    if (value.sdpMLineIndex !== undefined) {
      if (value.sdpMLineIndex === null) {
        signal.sdpMLineIndex = null;
      } else if (
        typeof value.sdpMLineIndex === 'number' &&
        Number.isInteger(value.sdpMLineIndex) &&
        value.sdpMLineIndex >= 0 &&
        value.sdpMLineIndex <= MAX_MLINE_INDEX
      ) {
        signal.sdpMLineIndex = value.sdpMLineIndex;
      } else {
        return null;
      }
    }
    return signal;
  }
  if (value.kind === 'end_of_candidates') {
    return { kind: 'end_of_candidates' };
  }
  return sanitizeBirthdaySignal(value);
}

export function sanitizeP2pProbeCandidates(
  value: unknown,
  options: Pick<BlockedIpOptions, 'allowLoopback'> = {},
): P2pProbeCandidate[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const result: P2pProbeCandidate[] = [];
  for (const raw of value) {
    if (result.length >= P2P_MAX_PROBE_CANDIDATES) break;
    if (!isRecord(raw)) continue;
    if (typeof raw.ip !== 'string') continue;
    const ip = normalizeHostLiteral(raw.ip);
    if (isBlockedCandidateIp(ip, { allowLoopback: options.allowLoopback, allowMdns: false })) {
      continue;
    }
    if (!isValidPort(raw.port)) continue;
    const proto = sanitizeP2pProtocol(raw.proto);
    const scope = sanitizeP2pScope(raw.scope);
    if (!proto || !scope) continue;
    const key = `${ip}|${raw.port}|${proto}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({ ip, port: raw.port, proto, scope });
  }
  return result;
}

export function sanitizeP2pProbeResults(
  value: unknown,
  options: Pick<BlockedIpOptions, 'allowLoopback'> = {},
): P2pProbeResultEntry[] {
  if (!Array.isArray(value)) return [];
  const result: P2pProbeResultEntry[] = [];
  for (const raw of value) {
    if (result.length >= P2P_MAX_PROBE_CANDIDATES) break;
    if (!isRecord(raw)) continue;
    if (typeof raw.ip !== 'string' || typeof raw.reachable !== 'boolean') continue;
    const ip = normalizeHostLiteral(raw.ip);
    if (isBlockedCandidateIp(ip, { allowLoopback: options.allowLoopback, allowMdns: false })) {
      continue;
    }
    if (!isValidPort(raw.port)) continue;
    const proto = sanitizeP2pProtocol(raw.proto);
    if (!proto) continue;
    const entry: P2pProbeResultEntry = {
      ip,
      port: raw.port,
      proto,
      reachable: raw.reachable,
    };
    if (typeof raw.observedIp === 'string') {
      const observedIp = normalizeHostLiteral(raw.observedIp);
      if (isValidIpLiteral(observedIp)) entry.observedIp = observedIp;
    }
    result.push(entry);
  }
  return result;
}

export function sanitizeHostP2pStatus(
  value: unknown,
  options: Pick<BlockedIpOptions, 'allowLoopback'> = {},
): HostP2pStatusPayload | null {
  if (!isRecord(value)) return null;
  if (typeof value.ready !== 'boolean') return null;
  const natType = sanitizeP2pNatType(value.natType);
  if (!natType) return null;

  const status: HostP2pStatusPayload = { ready: value.ready, natType };
  if (
    typeof value.portStride === 'number' &&
    Number.isInteger(value.portStride) &&
    Math.abs(value.portStride) <= MAX_PORT_STRIDE
  ) {
    status.portStride = value.portStride;
  }
  const ipv6Status = sanitizeP2pIpv6Status(value.ipv6Status);
  if (ipv6Status) status.ipv6Status = ipv6Status;

  if (
    isRecord(value.upnpMapped) &&
    typeof value.upnpMapped.udp === 'boolean' &&
    typeof value.upnpMapped.tcp === 'boolean'
  ) {
    status.upnpMapped = { udp: value.upnpMapped.udp, tcp: value.upnpMapped.tcp };
  }
  if (typeof value.iceTcpEnabled === 'boolean') {
    status.iceTcpEnabled = value.iceTcpEnabled;
  }
  if (typeof value.relayStunReachable === 'boolean') {
    status.relayStunReachable = value.relayStunReachable;
  }
  if (value.probeCandidates !== undefined) {
    status.probeCandidates = sanitizeP2pProbeCandidates(value.probeCandidates, options);
  }
  return status;
}

export function sanitizeP2pStatePayload(value: unknown): P2pStatePayload | null {
  if (!isRecord(value)) return null;
  const mode = sanitizeP2pStateMode(value.mode);
  if (!mode) return null;

  const payload: P2pStatePayload = { mode };
  const scope = sanitizeP2pScope(value.scope);
  if (scope) payload.scope = scope;
  const protocol = sanitizeP2pProtocol(value.protocol);
  if (protocol) payload.protocol = protocol;
  const ipFamily = sanitizeP2pIpFamily(value.ipFamily);
  if (ipFamily) payload.ipFamily = ipFamily;
  const candidateType = sanitizeP2pCandidateType(value.candidateType);
  if (candidateType) payload.candidateType = candidateType;
  const hostNatType = sanitizeP2pNatType(value.hostNatType);
  if (hostNatType) payload.hostNatType = hostNatType;
  const browserNatType = sanitizeP2pNatType(value.browserNatType);
  if (browserNatType) payload.browserNatType = browserNatType;
  const strategy = sanitizeP2pStrategy(value.strategy);
  if (strategy) payload.strategy = strategy;
  const fallbackReason = sanitizeP2pFallbackReason(value.fallbackReason);
  if (fallbackReason) payload.fallbackReason = fallbackReason;
  if (typeof value.fatal === 'boolean') payload.fatal = value.fatal;
  if (typeof value.rttMs === 'number' && Number.isFinite(value.rttMs)) {
    if (value.rttMs >= 0 && value.rttMs <= P2P_MAX_RTT_MS) {
      payload.rttMs = Math.round(value.rttMs);
    }
  }
  return payload;
}
