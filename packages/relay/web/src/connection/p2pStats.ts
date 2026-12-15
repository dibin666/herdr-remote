// Browser WebRTC stats inspection and DataChannel message decoding helpers.

import type {
  P2pCandidateType,
  P2pIpVersion,
  P2pProtocol,
  P2pTransportDetails,
} from '@protocol/p2p';

export function generateP2pSessionId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `p2p-${crypto.randomUUID().replace(/-/g, '')}`;
  }
  return `p2p-${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
}

export async function readChannelBytes(raw: unknown): Promise<Uint8Array | null> {
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
  if (ArrayBuffer.isView(raw)) return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  if (typeof Blob !== 'undefined' && raw instanceof Blob) {
    try {
      return new Uint8Array(await raw.arrayBuffer());
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Inspect the nominated ICE candidate pair on a connected RTCPeerConnection so
 * the WebUI can show how the peer link connected (LAN/STUN/IPv6/UDP/TCP).
 */
export async function inspectSelectedPair(pc: RTCPeerConnection): Promise<P2pTransportDetails> {
  if (typeof pc.getStats !== 'function') return {};
  try {
    const stats = await pc.getStats();
    let selectedPairId: string | null = null;
    let fallbackPair: Record<string, unknown> | null = null;
    const reports = new Map<string, Record<string, unknown>>();
    stats.forEach((entry) => {
      const rec = entry as unknown as Record<string, unknown>;
      if (typeof rec.id === 'string') reports.set(rec.id, rec);
      if (rec.type === 'transport' && typeof rec.selectedCandidatePairId === 'string') {
        selectedPairId = rec.selectedCandidatePairId;
      }
      if (
        rec.type === 'candidate-pair' &&
        (rec.nominated === true || rec.selected === true || rec.state === 'succeeded')
      ) {
        fallbackPair = rec;
      }
    });
    const pair = (selectedPairId ? reports.get(selectedPairId) : null) ?? fallbackPair;
    if (!pair) return {};
    const local =
      typeof pair.localCandidateId === 'string' ? reports.get(pair.localCandidateId) : undefined;
    const remote =
      typeof pair.remoteCandidateId === 'string' ? reports.get(pair.remoteCandidateId) : undefined;

    const toType = (value: unknown): P2pCandidateType => {
      if (value === 'host' || value === 'srflx' || value === 'prflx' || value === 'relay') {
        return value;
      }
      return 'unknown';
    };
    const localType = toType(local?.candidateType);
    const remoteType = toType(remote?.candidateType);
    const candidateType: P2pCandidateType =
      localType === 'relay' || remoteType === 'relay'
        ? 'relay'
        : localType === 'prflx' || remoteType === 'prflx'
          ? 'prflx'
          : localType === 'srflx' || remoteType === 'srflx'
            ? 'srflx'
            : localType !== 'unknown'
              ? localType
              : remoteType;

    const rawProtocol = String(local?.protocol ?? remote?.protocol ?? '').toLowerCase();
    const protocol: P2pProtocol | undefined =
      rawProtocol === 'udp' || rawProtocol === 'tcp' ? rawProtocol : undefined;
    const rawAddr = String(local?.address ?? local?.ip ?? remote?.address ?? remote?.ip ?? '');
    const ipVersion: P2pIpVersion | undefined = rawAddr
      ? rawAddr.includes(':')
        ? 'ipv6'
        : 'ipv4'
      : undefined;
    return { candidateType, protocol, ipVersion };
  } catch {
    return {};
  }
}
