// Best-effort RTCStatsReport inspection and P2pTransportDetails helpers.

import {
  P2P_MAX_RTT_MS,
  type P2pCandidateType,
  type P2pIpFamily,
  type P2pNatType,
  type P2pProtocol,
  type P2pScope,
  type P2pStrategy,
  type P2pTransportDetails,
  getIpFamily,
  normalizeHostLiteral,
  sanitizeP2pCandidateType,
  sanitizeP2pProtocol,
} from '@protocol/p2p';

function parseProtocol(raw: unknown): P2pProtocol | undefined {
  if (typeof raw !== 'string') return undefined;
  const lower = raw.toLowerCase();
  if (lower === 'udp') return 'udp';
  if (lower === 'tcp' || lower === 'ssltcp' || lower === 'tls') return 'tcp';
  return sanitizeP2pProtocol(lower);
}

function parseIpv4FirstTwoOctets(ip: string): [number, number] | null {
  const parts = normalizeHostLiteral(ip).split('.');
  if (parts.length !== 4) return null;
  const a = Number(parts[0]);
  const b = Number(parts[1]);
  if (!Number.isInteger(a) || !Number.isInteger(b)) return null;
  return [a, b];
}

function inferScope(
  candidateType: P2pCandidateType | undefined,
  protocol: P2pProtocol | undefined,
  ipFamily: P2pIpFamily | undefined,
  remoteAddress: string | undefined,
  localAddress: string | undefined,
): P2pScope | undefined {
  if (candidateType === 'relay') return 'turn';
  if (protocol === 'tcp') return 'tcp';
  const addr = remoteAddress || localAddress;
  if (ipFamily === 'ipv6') {
    const normalized = addr ? normalizeHostLiteral(addr).toLowerCase() : '';
    // Tailscale / WireGuard ULA overlays live in fc00::/7 (`fc` or `fd` prefix).
    if (/^f[cd][0-9a-f]{2}:/.test(normalized)) return 'vpn';
    return 'ipv6';
  }
  if (candidateType === 'host') {
    if (addr && /\.local$/i.test(normalizeHostLiteral(addr))) return 'lan';
    const octets = addr ? parseIpv4FirstTwoOctets(addr) : null;
    if (octets) {
      const [a, b] = octets;
      if (a === 100 && b >= 64 && b <= 127) return 'vpn';
      if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) {
        return 'lan';
      }
    }
  }
  if (candidateType || protocol) return 'stun';
  return undefined;
}

function pickCandidateType(
  localType: P2pCandidateType | undefined,
  remoteType: P2pCandidateType | undefined,
): P2pCandidateType | undefined {
  if (localType === 'relay' || remoteType === 'relay') return 'relay';
  if (localType === 'prflx' || remoteType === 'prflx') return 'prflx';
  if (localType === 'srflx' || remoteType === 'srflx') return 'srflx';
  return localType ?? remoteType;
}

function readCandidateAddress(stat: Record<string, unknown> | undefined): string | undefined {
  if (!stat) return undefined;
  if (typeof stat.address === 'string') return stat.address;
  if (typeof stat.ip === 'string') return stat.ip;
  return undefined;
}

/**
 * Best-effort extraction of nominated candidate pair details from `pc.getStats()`.
 * Never throws; returns whatever fields the browser or test mock exposes.
 */
export async function extractWebRtcStats(
  pc: RTCPeerConnection,
): Promise<Partial<P2pTransportDetails>> {
  if (typeof pc.getStats !== 'function') return {};
  try {
    const report = await pc.getStats();
    if (!report || typeof report.forEach !== 'function') return {};

    const byId = new Map<string, Record<string, unknown>>();
    report.forEach((stat: unknown) => {
      if (!stat || typeof stat !== 'object') return;
      const rec = stat as Record<string, unknown>;
      if (typeof rec.id === 'string') byId.set(rec.id, rec);
    });

    let pair: Record<string, unknown> | undefined;
    for (const stat of byId.values()) {
      if (stat.type === 'transport' && typeof stat.selectedCandidatePairId === 'string') {
        const selected = byId.get(stat.selectedCandidatePairId);
        if (selected) {
          pair = selected;
          break;
        }
      }
    }
    if (!pair) {
      for (const stat of byId.values()) {
        if (stat.type !== 'candidate-pair') continue;
        if (stat.nominated === true && stat.state === 'succeeded') {
          pair = stat;
          break;
        }
        if (stat.selected === true || (!pair && stat.state === 'succeeded')) {
          pair = stat;
        }
      }
    }
    if (!pair) return {};

    const local =
      typeof pair.localCandidateId === 'string' ? byId.get(pair.localCandidateId) : undefined;
    const remote =
      typeof pair.remoteCandidateId === 'string' ? byId.get(pair.remoteCandidateId) : undefined;

    const protocol = parseProtocol(local?.protocol) ?? parseProtocol(remote?.protocol);
    const remoteAddr = readCandidateAddress(remote);
    const localAddr = readCandidateAddress(local);
    const ipFamily =
      (remoteAddr && getIpFamily(remoteAddr)) || (localAddr && getIpFamily(localAddr)) || undefined;
    const candidateType = pickCandidateType(
      sanitizeP2pCandidateType(local?.candidateType),
      sanitizeP2pCandidateType(remote?.candidateType),
    );
    const scope = inferScope(candidateType, protocol, ipFamily, remoteAddr, localAddr);

    const details: Partial<P2pTransportDetails> = {};
    if (protocol) details.protocol = protocol;
    if (ipFamily) details.ipFamily = ipFamily;
    if (candidateType) details.candidateType = candidateType;
    if (scope) details.scope = scope;
    if (
      typeof pair.currentRoundTripTime === 'number' &&
      Number.isFinite(pair.currentRoundTripTime) &&
      pair.currentRoundTripTime >= 0
    ) {
      const rttMs = Math.round(pair.currentRoundTripTime * 1000);
      if (rttMs <= P2P_MAX_RTT_MS) details.rttMs = rttMs;
    }
    return details;
  } catch {
    return {};
  }
}

export function detailsEqual(a: P2pTransportDetails, b: P2pTransportDetails): boolean {
  return (
    a.scope === b.scope &&
    a.protocol === b.protocol &&
    a.ipFamily === b.ipFamily &&
    a.candidateType === b.candidateType &&
    a.hostNatType === b.hostNatType &&
    a.browserNatType === b.browserNatType &&
    a.strategy === b.strategy &&
    a.fallbackReason === b.fallbackReason &&
    a.fatal === b.fatal &&
    a.rttMs === b.rttMs
  );
}

/** Merge fresh `getStats()` into direct details while keeping authoritative host-side scope hints. */
export function mergeDirectDetails(
  current: P2pTransportDetails,
  stats: Partial<P2pTransportDetails>,
  hostNatType?: P2pNatType,
  strategy?: P2pStrategy,
): P2pTransportDetails {
  const merged: P2pTransportDetails = {
    ...stats,
    ...current,
    ...(stats.protocol ? { protocol: stats.protocol } : {}),
    ...(stats.ipFamily ? { ipFamily: stats.ipFamily } : {}),
    ...(stats.candidateType ? { candidateType: stats.candidateType } : {}),
    ...(stats.rttMs !== undefined ? { rttMs: stats.rttMs } : {}),
    ...(stats.scope && current.scope !== 'upnp' && current.scope !== 'custom'
      ? { scope: stats.scope }
      : {}),
    ...(hostNatType ? { hostNatType } : {}),
    ...(strategy ? { strategy } : {}),
  };
  delete merged.fallbackReason;
  delete merged.fatal;
  return merged;
}
