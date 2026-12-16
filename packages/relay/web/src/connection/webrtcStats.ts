// Browser P2pTransportDetails comparison and direct-state merge helpers.

import type { P2pNatType, P2pStrategy, P2pTransportDetails } from '@protocol/p2p';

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

/** Merge fresh `getStats()` into direct details while keeping authoritative host-side UPnP scope. */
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
    ...(stats.scope && current.scope !== 'upnp' ? { scope: stats.scope } : {}),
    ...(hostNatType ? { hostNatType } : {}),
    ...(strategy ? { strategy } : {}),
  };
  delete merged.fallbackReason;
  delete merged.fatal;
  return merged;
}
