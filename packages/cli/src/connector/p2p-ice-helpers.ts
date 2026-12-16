// Host WebRTC ICE helpers: local host candidate parsing, UPnP/PCP/NAT-PMP
// mapped candidate trickling, Symmetric NAT port-stride prediction tracking,
// ICE server merging, and nominated pair `RTCStatsReport` extraction.

import {
  type HostP2pSessionParams,
  type IceServerConfig,
  P2P_MAX_ICE_SERVERS,
  P2P_MAX_RTT_MS,
  type P2pCandidateType,
  type P2pIpFamily,
  type P2pNatType,
  type P2pProtocol,
  type P2pScope,
  type P2pSignalPayload,
  type P2pTransportDetails,
  getIpFamily,
  normalizeHostLiteral,
  sanitizeIceServers,
  sanitizeP2pCandidateType,
  sanitizeP2pProtocol,
} from 'herdr-remote-relay/protocol';
import type { RTCPeerConnection as WeriftPc } from 'werift';
import { isPrivateIpv4, normalizeIp } from './nat/interface-filter.js';
import type { PortMapProtocol } from './nat/port-mapper.js';
import {
  type PeerSrflxCandidate,
  analyzePeerSrflxCandidates,
  generatePredictedLocalSrflxCandidates,
  generatePredictedRemoteCandidates,
  parseSrflxCandidateLine,
} from './nat/port-predictor.js';
import type { HostP2pContext } from './p2p-endpoint-host.js';
import type { PinholeWarmingTarget } from './p2p-punch.js';

const UPNP_UDP_PRIORITY = ((105 << 24) | (65_535 << 8) | 255) >>> 0;
const UPNP_TCP_PRIORITY = ((95 << 24) | (65_535 << 8) | 255) >>> 0;
const HOST_PREDICTION_MAX_COUNT = 20;
const REMOTE_PREDICTION_MAX_COUNT = 32;
const MAX_HOST_PROBED_STUNS = 3;

interface ParsedHostCandidate {
  protocol: PortMapProtocol;
  ip: string;
  port: number;
  tcpType?: string;
}

function parseLocalHostCandidate(line: string): ParsedHostCandidate | null {
  const trimmed = line.trim().replace(/^a=/i, '');
  const match =
    /^candidate:[a-zA-Z0-9+/]{1,32}\s+1\s+(udp|tcp)\s+\d+\s+(\S+)\s+(\d+)\s+typ\s+host(?:\s+(.*))?$/i.exec(
      trimmed,
    );
  if (!match) return null;
  const protocol = match[1].toLowerCase() as PortMapProtocol;
  const ip = normalizeIp(match[2]);
  const port = Number.parseInt(match[3], 10);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return null;
  const rest = match[4] ?? '';
  const tcpMatch = /\btcptype\s+(passive|active|so)\b/i.exec(rest);
  return { protocol, ip, port, ...(tcpMatch ? { tcpType: tcpMatch[1].toLowerCase() } : {}) };
}

/** Format an RFC 8839 synthesized `srflx` candidate for a UPnP/PCP/NAT-PMP mapped port. */
function formatUpnpCandidateLine(params: {
  protocol: PortMapProtocol;
  externalIp: string;
  externalPort: number;
  localIp: string;
  localPort: number;
}): string {
  if (params.protocol === 'tcp') {
    return `candidate:upnpt${params.localPort} 1 tcp ${UPNP_TCP_PRIORITY} ${params.externalIp} ${params.externalPort} typ srflx raddr ${params.localIp} rport ${params.localPort} tcptype passive`;
  }
  return `candidate:upnpu${params.localPort} 1 udp ${UPNP_UDP_PRIORITY} ${params.externalIp} ${params.externalPort} typ srflx raddr ${params.localIp} rport ${params.localPort}`;
}

function isTurnEntry(entry: IceServerConfig): boolean {
  const urls = Array.isArray(entry.urls) ? entry.urls : [entry.urls];
  return urls.some((u) => /^turns?:/i.test(u));
}

/**
 * Build host-side `iceServers` for `werift`: when host discovery already
 * verified fast direct STUN servers, use only those verified direct STUNs plus
 * any TURN servers from the relay so unreachable relay STUN ports or
 * proxy-exited overseas STUNs never delay gathering or poison `srflx` candidates.
 */
export function mergeHostIceServers(
  relayServers: readonly IceServerConfig[],
  probedStunUrls: readonly string[],
): IceServerConfig[] {
  const sanitizedRelay = sanitizeIceServers(relayServers);
  if (probedStunUrls.length === 0) return sanitizedRelay;

  const turnEntries = sanitizedRelay.filter(isTurnEntry);
  const stunBudget = Math.max(0, P2P_MAX_ICE_SERVERS - turnEntries.length);
  const result: IceServerConfig[] = [];
  const seen = new Set<string>();

  for (const url of probedStunUrls) {
    if (result.length >= Math.min(stunBudget, MAX_HOST_PROBED_STUNS)) break;
    const key = url.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({ urls: url });
  }
  for (const turn of turnEntries) {
    if (result.length >= P2P_MAX_ICE_SERVERS) break;
    result.push(turn);
  }
  return result;
}

/**
 * Coordinates per-session UPnP/PCP/NAT-PMP mapped candidate trickling and
 * bidirectional Symmetric NAT port-stride prediction.
 */
export class HostCandidateEnhancer {
  private readonly observedRemoteSrflx: PeerSrflxCandidate[] = [];
  private readonly predictedRemotePorts = new Set<number>();
  private readonly injectedPredictionKeys = new Set<string>();
  private readonly trickledLocalPredictionKeys = new Set<string>();
  private readonly upnpRequestedKeys = new Set<string>();
  readonly mappedPorts = new Set<string>();
  private readonly pendingUpnpTasks = new Set<Promise<void>>();
  private lastBrowserNat: P2pNatType | undefined;
  private detectedRemoteStride: number | undefined;

  constructor(
    private readonly params: HostP2pSessionParams,
    private readonly hostContext: HostP2pContext,
    private readonly callbacks: {
      isClosed(): boolean;
      onLocalSignal(signal: P2pSignalPayload): void;
      onBrowserNatDetected?(natType: P2pNatType, stride?: number): void;
    },
  ) {}

  handleLocalCandidate(
    line: string,
    sdpMid: string | undefined,
    sdpMLineIndex: number | undefined,
  ): void {
    this.maybeMapLocalHostCandidate(line, sdpMid, sdpMLineIndex);
    this.maybeTrickleLocalPredictions(line, sdpMid, sdpMLineIndex);
  }

  observeRemoteCandidate(line: string): string[] {
    const parsed = parseSrflxCandidateLine(line);
    if (!parsed) return [];
    this.observedRemoteSrflx.push(parsed);
    return this.buildPendingRemotePredictions();
  }

  buildPendingRemotePredictions(): string[] {
    const analysis = analyzePeerSrflxCandidates(this.observedRemoteSrflx);
    if (analysis.natType === 'unknown') return [];

    const reportedNat: P2pNatType =
      analysis.natType === 'cone' ? 'port_restricted' : analysis.natType;
    if (reportedNat !== this.lastBrowserNat) {
      this.lastBrowserNat = reportedNat;
      this.callbacks.onBrowserNatDetected?.(
        reportedNat,
        analysis.natType === 'symmetric_sequential' ? analysis.stride : undefined,
      );
    }
    if (analysis.natType !== 'symmetric_sequential') return [];
    this.detectedRemoteStride = analysis.stride;

    const key = `${analysis.ip}|${analysis.lastPort}|${analysis.stride}`;
    if (this.injectedPredictionKeys.has(key)) return [];
    this.injectedPredictionKeys.add(key);

    const predicted = generatePredictedRemoteCandidates({
      ip: analysis.ip,
      lastPort: analysis.lastPort,
      stride: analysis.stride,
      maxCount: REMOTE_PREDICTION_MAX_COUNT,
    });
    for (const line of predicted) {
      const parsed = parseSrflxCandidateLine(line);
      if (parsed) this.predictedRemotePorts.add(parsed.port);
    }
    return predicted;
  }

  /** Return the primary remote IPv4 srflx peer target for Wave 2 sequential pinhole warming. */
  getPinholeWarmingTarget(): PinholeWarmingTarget | null {
    // Only warm once the remote NAT is confirmed symmetric_sequential: Cone peers
    // do not need speculative bursts, and arming before NAT classification completes
    // leaks 256-port bursts at symmetric_random corporate firewalls before birthday_punch.
    if (this.lastBrowserNat !== 'symmetric_sequential') return null;
    const byIp = new Map<string, number[]>();
    for (const cand of this.observedRemoteSrflx) {
      if (getIpFamily(cand.ip) !== 'ipv4') continue;
      const list = byIp.get(cand.ip) ?? [];
      if (!list.includes(cand.port)) list.push(cand.port);
      byIp.set(cand.ip, list);
    }
    let bestIp: string | null = null;
    let bestPorts: number[] = [];
    for (const [ip, ports] of byIp.entries()) {
      if (ports.length > bestPorts.length) {
        bestIp = ip;
        bestPorts = ports;
      }
    }
    if (!bestIp || bestPorts.length === 0) return null;
    return {
      ip: bestIp,
      observedPorts: bestPorts,
      excludePorts: new Set(this.predictedRemotePorts),
      ...(this.detectedRemoteStride !== undefined ? { stride: this.detectedRemoteStride } : {}),
    };
  }

  async waitForUpnpMappings(timeoutMs: number): Promise<void> {
    if (this.pendingUpnpTasks.size === 0) return;
    await Promise.race([
      Promise.allSettled([...this.pendingUpnpTasks]),
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      }),
    ]);
  }

  releaseMappedPorts(): void {
    const mapper = this.hostContext.portMapper;
    if (mapper && this.mappedPorts.size > 0) {
      for (const entry of this.mappedPorts) {
        const [proto, portStr] = entry.split(':');
        void mapper.unmapPort(proto as PortMapProtocol, Number.parseInt(portStr, 10)).catch(() => {
          // Best-effort UPnP lease cleanup on session close.
        });
      }
    }
    this.mappedPorts.clear();
  }

  private maybeMapLocalHostCandidate(
    line: string,
    sdpMid: string | undefined,
    sdpMLineIndex: number | undefined,
  ): void {
    const mapper = this.hostContext.portMapper;
    if (!mapper || this.hostContext.upnpAvailable === false) return;
    const hostCand = parseLocalHostCandidate(line);
    if (!hostCand || !isPrivateIpv4(hostCand.ip)) return;
    if (hostCand.protocol === 'tcp' && hostCand.tcpType !== 'passive') return;

    const key = `${hostCand.protocol}:${hostCand.port}`;
    if (this.upnpRequestedKeys.has(key)) return;
    this.upnpRequestedKeys.add(key);

    const task = (async () => {
      const mapping = await mapper.mapPort({
        internalPort: hostCand.port,
        protocol: hostCand.protocol,
      });
      if (!mapping) return;
      if (this.callbacks.isClosed()) {
        await mapper.unmapPort(hostCand.protocol, hostCand.port);
        return;
      }
      this.mappedPorts.add(key);
      this.callbacks.onLocalSignal({
        kind: 'candidate',
        candidate: formatUpnpCandidateLine({
          protocol: hostCand.protocol,
          externalIp: mapping.externalIp,
          externalPort: mapping.externalPort,
          localIp: hostCand.ip,
          localPort: hostCand.port,
        }),
        ...(sdpMid !== undefined ? { sdpMid } : {}),
        ...(sdpMLineIndex !== undefined ? { sdpMLineIndex } : {}),
      });
    })();
    this.pendingUpnpTasks.add(task);
    void task.finally(() => this.pendingUpnpTasks.delete(task));
  }

  private maybeTrickleLocalPredictions(
    line: string,
    sdpMid: string | undefined,
    sdpMLineIndex: number | undefined,
  ): void {
    const stride = this.hostContext.portStride;
    if (
      stride === undefined ||
      (this.params.strategy !== 'predict_host_ports' &&
        this.hostContext.natType !== 'symmetric_sequential')
    ) {
      return;
    }
    const srflx = parseSrflxCandidateLine(line);
    if (!srflx) return;
    const key = `${srflx.ip}|${srflx.port}|${stride}`;
    if (this.trickledLocalPredictionKeys.has(key)) return;
    this.trickledLocalPredictionKeys.add(key);

    const predicted = generatePredictedLocalSrflxCandidates({
      ip: srflx.ip,
      basePort: srflx.port,
      stride,
      maxCount: HOST_PREDICTION_MAX_COUNT,
    });
    for (const candidate of predicted) {
      this.callbacks.onLocalSignal({
        kind: 'candidate',
        candidate,
        ...(sdpMid !== undefined ? { sdpMid } : {}),
        ...(sdpMLineIndex !== undefined ? { sdpMLineIndex } : {}),
      });
    }
  }
}

function inferScope(
  candidateType: P2pCandidateType | undefined,
  protocol: P2pProtocol | undefined,
  ipFamily: P2pIpFamily | undefined,
  localPort: number | undefined,
  localAddr: string | undefined,
  remoteAddr: string | undefined,
  mappedPorts: ReadonlySet<string>,
): P2pScope | undefined {
  if (candidateType === 'relay') return 'turn';
  if (protocol && localPort && mappedPorts.has(`${protocol}:${localPort}`)) return 'upnp';
  if (protocol === 'tcp') return 'tcp';
  const addr = remoteAddr || localAddr;
  if (ipFamily === 'ipv6') {
    const norm = addr ? normalizeHostLiteral(addr).toLowerCase() : '';
    if (/^f[cd][0-9a-f]{2}:/.test(norm)) return 'vpn';
    return 'ipv6';
  }
  if (candidateType === 'host' && addr) {
    const norm = normalizeIp(addr);
    const parts = norm.split('.').map(Number);
    if (parts.length === 4 && parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) return 'vpn';
    if (isPrivateIpv4(norm)) return 'lan';
  }
  if (candidateType || protocol) return 'stun';
  return undefined;
}

export async function extractHostWebRtcStats(
  pc: WeriftPc,
  mappedPorts: ReadonlySet<string>,
): Promise<Partial<P2pTransportDetails>> {
  if (typeof pc.getStats !== 'function') return {};
  try {
    const report = await pc.getStats();
    const byId = new Map<string, Record<string, unknown>>();
    report.forEach((stat: unknown) => {
      if (!stat || typeof stat !== 'object') return;
      const rec = stat as Record<string, unknown>;
      if (typeof rec.id === 'string') byId.set(rec.id, rec);
    });

    let pair: Record<string, unknown> | undefined;
    for (const stat of byId.values()) {
      if (stat.type === 'transport' && typeof stat.selectedCandidatePairId === 'string') {
        pair = byId.get(stat.selectedCandidatePairId);
        if (pair) break;
      }
    }
    if (!pair) {
      for (const stat of byId.values()) {
        if (
          stat.type === 'candidate-pair' &&
          stat.nominated === true &&
          stat.state === 'succeeded'
        ) {
          pair = stat;
          break;
        }
      }
    }
    if (!pair) return {};

    const local =
      typeof pair.localCandidateId === 'string' ? byId.get(pair.localCandidateId) : undefined;
    const remote =
      typeof pair.remoteCandidateId === 'string' ? byId.get(pair.remoteCandidateId) : undefined;
    const protocol =
      sanitizeP2pProtocol(String(local?.protocol ?? '').toLowerCase()) ??
      sanitizeP2pProtocol(String(remote?.protocol ?? '').toLowerCase());
    const localAddr = typeof local?.address === 'string' ? local.address : undefined;
    const remoteAddr = typeof remote?.address === 'string' ? remote.address : undefined;
    const localPort = typeof local?.port === 'number' ? local.port : undefined;
    const ipFamily =
      (remoteAddr && getIpFamily(remoteAddr)) || (localAddr && getIpFamily(localAddr)) || undefined;
    const localType = sanitizeP2pCandidateType(local?.candidateType);
    const remoteType = sanitizeP2pCandidateType(remote?.candidateType);
    const candidateType =
      localType === 'relay' || remoteType === 'relay'
        ? 'relay'
        : localType === 'prflx' || remoteType === 'prflx'
          ? 'prflx'
          : localType === 'srflx' || remoteType === 'srflx'
            ? 'srflx'
            : (localType ?? remoteType);
    const scope = inferScope(
      candidateType,
      protocol,
      ipFamily,
      localPort,
      localAddr,
      remoteAddr,
      mappedPorts,
    );

    const details: Partial<P2pTransportDetails> = {};
    if (scope) details.scope = scope;
    if (protocol) details.protocol = protocol;
    if (ipFamily) details.ipFamily = ipFamily;
    if (candidateType) details.candidateType = candidateType;
    if (
      typeof pair.currentRoundTripTime === 'number' &&
      Number.isFinite(pair.currentRoundTripTime)
    ) {
      const rttMs = Math.round(pair.currentRoundTripTime * 1_000);
      if (rttMs >= 0 && rttMs <= P2P_MAX_RTT_MS) details.rttMs = rttMs;
    }
    return details;
  } catch {
    // Stats inspection is best-effort telemetry; never disrupt an active DataChannel.
    return {};
  }
}
