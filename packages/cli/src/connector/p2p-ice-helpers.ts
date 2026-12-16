// Host WebRTC ICE helpers: local host candidate parsing, UPnP/PCP/NAT-PMP
// mapped candidate trickling, Symmetric NAT port-stride prediction tracking,
// and ICE server merging.

import {
  type HostP2pSessionParams,
  type IceServerConfig,
  P2P_MAX_ICE_SERVERS,
  type P2pNatType,
  type P2pSignalPayload,
  getIpFamily,
  sanitizeIceServers,
} from 'herdr-remote-relay/protocol';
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
