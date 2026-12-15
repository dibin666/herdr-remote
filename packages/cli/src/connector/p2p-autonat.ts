// Host AutoNAT v2 dial-back probe lifecycle, probe result evaluation, and
// network-interface snapshot helpers used by DirectEndpointHost.

import os from 'node:os';
import {
  P2P_MAX_PROBE_CANDIDATES,
  type P2pIpv6Status,
  type P2pProbeCandidate,
  type P2pProbeResultEntry,
  type P2pUpnpMapped,
  getIpFamily,
  sanitizeP2pProbeResults,
} from 'herdr-remote-relay/protocol';
import {
  type HostInterfaces,
  isVirtualOrBlockedInterface,
  normalizeIp,
} from './nat/interface-filter.js';
import type { PortMapProtocol, PortMapper } from './nat/port-mapper.js';
import {
  type ProbeResponder,
  type ProbeResponderOptions,
  createProbeResponder,
} from './nat/stun-probe.js';

const DEFAULT_PROBE_RESPONDER_TTL_MS = 15_000;

export function signatureOfInterfaces(ifaces: HostInterfaces): string {
  const parts = [
    ...ifaces.lan.map((e) => `lan:${e.address}`),
    ...ifaces.vpn.map((e) => `vpn:${e.address}`),
    ...ifaces.ipv6.map((e) => `v6:${e.address}`),
    ...ifaces.publicIpv4.map((e) => `pub:${e.address}`),
  ];
  parts.sort();
  return parts.join('|');
}

export function collectBlockedInterfaceIps(
  rawInterfaces: ReturnType<typeof os.networkInterfaces> = os.networkInterfaces(),
): Set<string> {
  const blocked = new Set<string>();
  for (const [name, entries] of Object.entries(rawInterfaces)) {
    if (!entries || entries.length === 0) continue;
    const rawAddrs = entries
      .filter((info) => !info.internal && Boolean(info.address))
      .map((info) => info.address);
    if (rawAddrs.length === 0) continue;
    if (!isVirtualOrBlockedInterface(name, rawAddrs)) continue;
    for (const addr of rawAddrs) {
      blocked.add(normalizeIp(addr));
    }
  }
  return blocked;
}

export interface AutoNatProbeResult {
  candidates: P2pProbeCandidate[];
  upnpMapped?: P2pUpnpMapped;
  upnpAvailable?: boolean;
}

export interface AutoNatEvaluation {
  ipv6Status?: P2pIpv6Status;
  upnpUdp?: boolean;
  upnpTcp?: boolean;
  upnpDoubleNatDetected: boolean;
}

/**
 * Manages short-lived IPv4 UDP/TCP and IPv6 UDP AutoNAT v2 responders so the
 * relay can verify claimed public/UPnP/IPv6 reachability without keeping probe
 * sockets or temporary UPnP mappings open after verification finishes.
 */
export class AutoNatProbeManager {
  private responders: ProbeResponder[] = [];
  private mappedPorts: Array<{ protocol: PortMapProtocol; port: number }> = [];
  private activeTargets: P2pProbeCandidate[] = [];
  private closeTimer: NodeJS.Timeout | null = null;
  private prepareGen = 0;

  constructor(
    private readonly options: {
      allowLoopback: boolean;
      ttlMs?: number;
      createResponder?: (opts: ProbeResponderOptions) => Promise<ProbeResponder>;
      log(message: string): void;
    },
  ) {}

  async prepare(params: {
    nonce: string;
    interfaces: HostInterfaces;
    ipv6Status: P2pIpv6Status;
    portMapper: PortMapper | null;
    isStale: () => boolean;
  }): Promise<AutoNatProbeResult> {
    const myGen = ++this.prepareGen;
    await this.closeActive(params.portMapper);
    const isStale = () => params.isStale() || myGen !== this.prepareGen;

    const candidates: P2pProbeCandidate[] = [];
    const seen = new Set<string>();
    const pushCandidate = (candidate: P2pProbeCandidate) => {
      if (candidates.length >= P2P_MAX_PROBE_CANDIDATES) return;
      const key = `${candidate.ip}|${candidate.port}|${candidate.proto}`;
      if (seen.has(key)) return;
      seen.add(key);
      candidates.push(candidate);
    };

    const createResp = this.options.createResponder ?? createProbeResponder;
    const localResponders: ProbeResponder[] = [];
    const localMapped: Array<{ protocol: PortMapProtocol; port: number }> = [];
    const cleanupLocal = async () => {
      const toClose = localResponders.splice(0);
      const toUnmap = localMapped.splice(0);
      await Promise.allSettled(toClose.map((r) => r.close()));
      const mapper = params.portMapper;
      if (mapper && toUnmap.length > 0) {
        await Promise.allSettled(
          toUnmap.map((entry) => mapper.unmapPort(entry.protocol, entry.port)),
        );
      }
    };

    let upnpMapped: P2pUpnpMapped | undefined;
    let upnpAvailable: boolean | undefined;

    try {
      let v4Responder: ProbeResponder | null = null;
      try {
        v4Responder = await createResp({
          nonce: params.nonce,
          bindUdp: { host: '0.0.0.0', port: 0, family: 'udp4' },
          bindTcp: { host: '0.0.0.0', port: 0 },
        });
      } catch (error) {
        this.options.log(`AutoNAT probe responder bind failed: ${(error as Error).message}`);
      }
      if (v4Responder) localResponders.push(v4Responder);
      if (isStale()) {
        await cleanupLocal();
        return { candidates: [] };
      }

      if (v4Responder) {
        const udpAddr = v4Responder.udpAddress();
        const tcpAddr = v4Responder.tcpAddress();

        if (params.portMapper && params.interfaces.lan.length > 0 && udpAddr && tcpAddr) {
          const [udpRes, tcpRes] = await Promise.allSettled([
            params.portMapper.mapPort({ internalPort: udpAddr.port, protocol: 'udp' }),
            params.portMapper.mapPort({ internalPort: tcpAddr.port, protocol: 'tcp' }),
          ]);
          const udpMap = udpRes.status === 'fulfilled' ? udpRes.value : null;
          const tcpMap = tcpRes.status === 'fulfilled' ? tcpRes.value : null;
          if (udpMap) localMapped.push({ protocol: 'udp', port: udpAddr.port });
          if (tcpMap) localMapped.push({ protocol: 'tcp', port: tcpAddr.port });
          if (isStale()) {
            await cleanupLocal();
            return { candidates: [] };
          }
          upnpMapped = { udp: Boolean(udpMap), tcp: Boolean(tcpMap) };
          upnpAvailable = Boolean(udpMap || tcpMap);
          if (udpMap) {
            pushCandidate({
              ip: udpMap.externalIp,
              port: udpMap.externalPort,
              proto: 'udp',
              scope: 'upnp',
            });
          }
          if (tcpMap) {
            pushCandidate({
              ip: tcpMap.externalIp,
              port: tcpMap.externalPort,
              proto: 'tcp',
              scope: 'upnp',
            });
          }
        }

        for (const pub of params.interfaces.publicIpv4) {
          if (udpAddr) {
            pushCandidate({ ip: pub.address, port: udpAddr.port, proto: 'udp', scope: 'stun' });
          }
          if (tcpAddr) {
            pushCandidate({ ip: pub.address, port: tcpAddr.port, proto: 'tcp', scope: 'stun' });
          }
        }
      }

      if (params.interfaces.ipv6.length > 0 && params.ipv6Status !== 'none') {
        let v6Responder: ProbeResponder | null = null;
        try {
          v6Responder = await createResp({
            nonce: params.nonce,
            bindUdp: { host: '::', port: 0, family: 'udp6' },
          });
        } catch {
          // IPv6 UDP bind may fail on IPv4-only or temporary-address hosts; ignore cleanly.
        }
        if (v6Responder) localResponders.push(v6Responder);
        if (isStale()) {
          await cleanupLocal();
          return { candidates: [] };
        }
        if (v6Responder) {
          const v6Addr = v6Responder.udpAddress();
          if (v6Addr) {
            for (const entry of params.interfaces.ipv6.slice(0, 2)) {
              pushCandidate({ ip: entry.address, port: v6Addr.port, proto: 'udp', scope: 'ipv6' });
            }
          }
        }
      }

      this.responders.push(...localResponders);
      this.mappedPorts.push(...localMapped);
      this.activeTargets = candidates;
      if (this.responders.length > 0) {
        const ttlMs = this.options.ttlMs ?? DEFAULT_PROBE_RESPONDER_TTL_MS;
        this.closeTimer = setTimeout(() => {
          this.closeTimer = null;
          void this.close(params.portMapper);
        }, ttlMs);
        this.closeTimer.unref?.();
      }

      return {
        candidates,
        ...(upnpMapped ? { upnpMapped } : {}),
        ...(upnpAvailable !== undefined ? { upnpAvailable } : {}),
      };
    } catch (error) {
      await cleanupLocal();
      throw error;
    }
  }

  evaluateResults(
    rawResults: P2pProbeResultEntry[],
    portMapper: PortMapper | null,
  ): AutoNatEvaluation | null {
    const results = sanitizeP2pProbeResults(rawResults, {
      allowLoopback: this.options.allowLoopback,
    });
    const targets = this.activeTargets;
    this.activeTargets = [];
    void this.close(portMapper);
    if (results.length === 0) return null;

    const byKey = new Map<string, P2pProbeCandidate>();
    for (const candidate of targets) {
      byKey.set(`${candidate.ip}|${candidate.port}|${candidate.proto}`, candidate);
    }

    let sawIpv6 = false;
    let ipv6Reachable = false;
    let sawUpnpUdp = false;
    let upnpUdpReachable = false;
    let sawUpnpTcp = false;
    let upnpTcpReachable = false;

    for (const entry of results) {
      const matched = byKey.get(`${entry.ip}|${entry.port}|${entry.proto}`);
      if (matched?.scope === 'ipv6' || getIpFamily(entry.ip) === 'ipv6') {
        sawIpv6 = true;
        if (entry.reachable) ipv6Reachable = true;
      }
      if (matched?.scope === 'upnp') {
        if (entry.proto === 'udp') {
          sawUpnpUdp = true;
          if (entry.reachable) upnpUdpReachable = true;
        } else {
          sawUpnpTcp = true;
          if (entry.reachable) upnpTcpReachable = true;
        }
      }
    }

    return {
      ...(sawIpv6 ? { ipv6Status: ipv6Reachable ? 'open' : 'firewalled' } : {}),
      ...(sawUpnpUdp ? { upnpUdp: upnpUdpReachable } : {}),
      ...(sawUpnpTcp ? { upnpTcp: upnpTcpReachable } : {}),
      upnpDoubleNatDetected: sawUpnpUdp && !upnpUdpReachable && (!sawUpnpTcp || !upnpTcpReachable),
    };
  }

  async close(portMapper: PortMapper | null): Promise<void> {
    this.prepareGen += 1;
    await this.closeActive(portMapper);
  }

  private async closeActive(portMapper: PortMapper | null): Promise<void> {
    if (this.closeTimer) {
      clearTimeout(this.closeTimer);
      this.closeTimer = null;
    }
    const responders = this.responders.splice(0);
    const mapped = this.mappedPorts.splice(0);
    await Promise.allSettled(responders.map((r) => r.close()));
    if (portMapper && mapped.length > 0) {
      await Promise.allSettled(
        mapped.map((entry) => portMapper.unmapPort(entry.protocol, entry.port)),
      );
    }
  }
}
