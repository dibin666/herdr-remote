// Host-level WebRTC NAT & AutoNAT v2 discovery coordinator:
// enumerates clean interfaces, probes fastest domestic/relay STUN servers,
// classifies RFC 5780 NAT behavior & stride, manages PCP/NAT-PMP/UPnP leases,
// coordinates AutoNAT v2 dial-back probes, and rescans on network changes.

import type os from 'node:os';
import {
  DEFAULT_COMPANION_STUN_SERVERS,
  type HostP2pStatusPayload,
  type HostReadyP2pConfig,
  type P2pIpv6Status,
  type P2pNatType,
  type P2pProbeCandidate,
  type P2pProbeResultEntry,
  type P2pUpnpMapped,
} from 'herdr-remote-relay/protocol';
import { type HostInterfaces, collectHostInterfaces } from './nat/interface-filter.js';
import { PortMapper, type PortMapperOptions, type PortMapping } from './nat/port-mapper.js';
import {
  type ClassifyNatOptions,
  type NatClassificationResult,
  type ProbeResponder,
  type ProbeResponderOptions,
  type ProbedStunServer,
  classifyNatBehavior,
  probeFastestStunServers,
  probeIpv6Reachability,
  probePreferredLocalSource,
  selectDirectStunServers,
} from './nat/stun-probe.js';
import {
  AutoNatProbeManager,
  FALLBACK_IPV6_STUN_TARGETS,
  collectBlockedInterfaceIps,
  collectIpv6StunTargets,
  collectRedundantIpv6Ips,
  collectVpnInterfaceIps,
  extractStunUrls,
  formatStunUrl,
  signatureOfInterfaces,
} from './p2p-autonat.js';
import { resolveDirectPortRange } from './p2p-loader.js';

const INTERFACE_RESCAN_INTERVAL_MS = 60_000;
const DISCOVERY_BACKOFF_DELAYS_MS = [5_000, 15_000, 30_000, 60_000] as const;

export interface HostP2pContext {
  readonly natType: P2pNatType;
  readonly portStride?: number;
  readonly ipv6Status: P2pIpv6Status;
  readonly upnpMapped: P2pUpnpMapped;
  /** False once discovery confirmed no PCP/NAT-PMP/UPnP router is available. */
  readonly upnpAvailable: boolean | undefined;
  readonly iceTcpEnabled: boolean;
  readonly directPortRange?: [number, number];
  readonly probedStunUrls: readonly string[];
  readonly blockedInterfaceIps: ReadonlySet<string>;
  readonly vpnInterfaceIps?: ReadonlySet<string>;
  readonly redundantIpv6Ips?: ReadonlySet<string>;
  readonly preferredIpv4?: string;
  readonly portMapper: PortMapper | null;
  readonly allowLoopbackForTest: boolean;
}

export interface DirectEndpointHostOptions {
  enabled: boolean;
  directPort?: number;
  iceTcpEnabled?: boolean;
  disableDiscovery?: boolean;
  allowLoopbackForTest?: boolean;
  portMapper?: PortMapper | null;
  portMapperOptions?: PortMapperOptions;
  collectInterfaces?: () => HostInterfaces;
  getRawInterfaces?: () => ReturnType<typeof os.networkInterfaces>;
  probeStun?: typeof probeFastestStunServers;
  classifyNat?: (opts: ClassifyNatOptions) => Promise<NatClassificationResult>;
  probeIpv6?: typeof probeIpv6Reachability;
  createResponder?: (opts: ProbeResponderOptions) => Promise<ProbeResponder>;
  rescanIntervalMs?: number;
  backoffDelaysMs?: readonly number[];
  probeResponderTtlMs?: number;
  onPublishStatus(status: HostP2pStatusPayload): void;
  log(message: string): void;
}

export class DirectEndpointHost {
  private readonly iceTcpEnabled: boolean;
  private readonly directPortRange: [number, number] | undefined;
  private readonly allowLoopback: boolean;
  private readonly ownsPortMapper: boolean;
  private readonly probeManager: AutoNatProbeManager;
  private portMapper: PortMapper | null = null;
  private relayConfig: HostReadyP2pConfig | null = null;
  private natType: P2pNatType = 'unknown';
  private portStride: number | undefined;
  private ipv6Status: P2pIpv6Status = 'none';
  private upnpMapped: P2pUpnpMapped = { udp: false, tcp: false };
  private upnpAvailable: boolean | undefined;
  private relayStunReachable: boolean | undefined;
  private probedStunServers: ProbedStunServer[] = [];
  private blockedInterfaceIps: Set<string> = new Set();
  private vpnInterfaceIps: Set<string> = new Set();
  private redundantIpv6Ips: Set<string> = new Set();
  private preferredIpv4: string | undefined;
  private lastInterfaceSignature = '';
  private lastPublishedSignature = '';
  private retryTimer: NodeJS.Timeout | null = null;
  private rescanTimer: NodeJS.Timeout | null = null;
  private retryAttempt = 0;
  private generation = 0;

  constructor(private readonly options: DirectEndpointHostOptions) {
    this.iceTcpEnabled = options.iceTcpEnabled ?? true;
    this.directPortRange = resolveDirectPortRange(options.directPort);
    this.allowLoopback = Boolean(options.allowLoopbackForTest);
    this.ownsPortMapper = options.portMapper === undefined;
    if (options.portMapper !== undefined) this.portMapper = options.portMapper;
    this.probeManager = new AutoNatProbeManager({
      allowLoopback: this.allowLoopback,
      ttlMs: options.probeResponderTtlMs,
      createResponder: options.createResponder,
      log: options.log,
    });
  }

  get available(): boolean {
    return this.options.enabled;
  }

  getContext(): HostP2pContext {
    return {
      natType: this.natType,
      ...(this.portStride !== undefined ? { portStride: this.portStride } : {}),
      ipv6Status: this.ipv6Status,
      upnpMapped: { ...this.upnpMapped },
      upnpAvailable: this.upnpAvailable,
      iceTcpEnabled: this.iceTcpEnabled,
      ...(this.directPortRange ? { directPortRange: this.directPortRange } : {}),
      probedStunUrls: this.probedStunServers.map((s) => s.url),
      blockedInterfaceIps: this.blockedInterfaceIps,
      vpnInterfaceIps: this.vpnInterfaceIps,
      redundantIpv6Ips: this.redundantIpv6Ips,
      ...(this.preferredIpv4 ? { preferredIpv4: this.preferredIpv4 } : {}),
      portMapper: this.portMapper,
      allowLoopbackForTest: this.allowLoopback,
    };
  }

  async onRelayReady(config: HostReadyP2pConfig): Promise<void> {
    if (!this.available || !config.enabled) return;
    this.relayConfig = config;
    this.lastPublishedSignature = '';
    this.retryAttempt = 0;
    this.clearTimers();
    await this.probeManager.close(this.portMapper);

    const gen = ++this.generation;
    this.refreshBlockedIps();

    if (this.options.disableDiscovery) {
      this.natType = 'open';
      this.portStride = undefined;
      this.ipv6Status = 'none';
      this.upnpMapped = { udp: false, tcp: false };
      this.publishStatus(undefined);
      return;
    }

    this.ensurePortMapper();
    await this.runDiscovery(gen, config);
    if (gen === this.generation) this.startInterfaceRescan(gen);
  }

  handleProbeResult(rawResults: P2pProbeResultEntry[]): void {
    const evaluation = this.probeManager.evaluateResults(rawResults, this.portMapper);
    if (!evaluation) return;
    if (evaluation.ipv6Status) this.ipv6Status = evaluation.ipv6Status;
    if (evaluation.upnpUdp !== undefined) this.upnpMapped.udp = evaluation.upnpUdp;
    if (evaluation.upnpTcp !== undefined) this.upnpMapped.tcp = evaluation.upnpTcp;
    if (evaluation.upnpDoubleNatDetected) {
      this.options.log('AutoNAT v2 dial-back did not reach UPnP mapped port (possible double NAT)');
    }
    this.publishStatus(undefined);
  }

  stop(): void {
    this.generation += 1;
    this.clearTimers();
    this.relayConfig = null;
    this.lastPublishedSignature = '';
    this.lastInterfaceSignature = '';
    const mapper = this.portMapper;
    void this.probeManager.close(mapper).finally(() => {
      if (this.ownsPortMapper && mapper) {
        void mapper.close().catch(() => {
          // Best-effort port-mapper teardown on host stop.
        });
      }
    });
    if (this.ownsPortMapper) this.portMapper = null;
  }

  private ensurePortMapper(): PortMapper | null {
    if (this.portMapper || !this.ownsPortMapper) return this.portMapper;
    this.portMapper = new PortMapper({
      allowLoopbackForTest: this.allowLoopback,
      log: (msg) => this.options.log(msg),
      onMappingChanged: (next, previous) => this.handleMappingChanged(next, previous),
      onMappingLost: (previous) => this.handleMappingLost(previous),
      ...this.options.portMapperOptions,
    });
    return this.portMapper;
  }

  private handleMappingChanged(next: PortMapping, previous: PortMapping): void {
    this.options.log(
      `port mapping changed (${next.protocol}): ${previous.externalIp}:${previous.externalPort} -> ${next.externalIp}:${next.externalPort}`,
    );
    if (next.protocol === 'udp') this.upnpMapped.udp = true;
    else this.upnpMapped.tcp = true;
    this.publishStatus(undefined);
  }

  private handleMappingLost(previous: PortMapping): void {
    this.options.log(`port mapping lost (${previous.protocol}/${previous.internalPort})`);
    if (previous.protocol === 'udp') this.upnpMapped.udp = false;
    else this.upnpMapped.tcp = false;
    this.publishStatus(undefined);
  }

  private refreshBlockedIps(): void {
    this.blockedInterfaceIps = collectBlockedInterfaceIps(
      this.options.getRawInterfaces ? this.options.getRawInterfaces() : undefined,
    );
  }

  private buildCandidateStunUrls(config: HostReadyP2pConfig): {
    allUrls: string[];
    primaryUrl?: string;
    altPortUrl?: string;
    altHostUrl?: string;
  } {
    const urls: string[] = [];
    let primaryUrl: string | undefined;
    let altPortUrl: string | undefined;
    let altHostUrl: string | undefined;

    if (config.stunHost && config.stunPort) {
      primaryUrl = formatStunUrl(config.stunHost, config.stunPort);
      urls.push(primaryUrl);
      if (config.stunAltPort && config.stunAltPort !== config.stunPort) {
        altPortUrl = formatStunUrl(config.stunHost, config.stunAltPort);
        urls.push(altPortUrl);
      }
      if (config.stunAltHost) {
        altHostUrl = formatStunUrl(config.stunAltHost, config.stunAltPort ?? config.stunPort);
        urls.push(altHostUrl);
      }
    }

    urls.push(...extractStunUrls(config.iceServers));
    urls.push(...config.companionStunServers);
    if (urls.length === 0) urls.push(...DEFAULT_COMPANION_STUN_SERVERS);
    return { allUrls: urls, primaryUrl, altPortUrl, altHostUrl };
  }

  private async runDiscovery(gen: number, config: HostReadyP2pConfig): Promise<void> {
    try {
      await this.performDiscovery(gen, config);
    } catch (error) {
      if (gen !== this.generation) return;
      this.options.log(`NAT discovery failed: ${(error as Error).message}`);
      this.natType = 'unknown';
      this.portStride = undefined;
      this.scheduleDiscoveryRetry(gen);
      this.publishStatus(undefined);
    }
  }

  private async performDiscovery(gen: number, config: HostReadyP2pConfig): Promise<void> {
    this.refreshBlockedIps();
    const interfaces = this.options.collectInterfaces
      ? this.options.collectInterfaces()
      : collectHostInterfaces();
    this.lastInterfaceSignature = signatureOfInterfaces(interfaces);

    const { allUrls, primaryUrl, altPortUrl, altHostUrl } = this.buildCandidateStunUrls(config);
    const probeStun = this.options.probeStun ?? probeFastestStunServers;
    const probed = await probeStun(allUrls, { allowLoopbackForTest: this.allowLoopback });
    if (gen !== this.generation) return;
    this.relayStunReachable = primaryUrl ? probed.some((s) => s.url === primaryUrl) : undefined;
    const directProbed = selectDirectStunServers(probed);
    this.probedStunServers = directProbed;

    // Prefer reachable relay STUN or an RFC 5780 OTHER-ADDRESS capable server for filtering probes.
    const primaryServer =
      (primaryUrl ? directProbed.find((s) => s.url === primaryUrl) : undefined) ??
      directProbed.find((s) => Boolean(s.otherAddress)) ??
      directProbed[0];
    const altPortServer = altPortUrl ? directProbed.find((s) => s.url === altPortUrl) : undefined;
    const altHostServer = altHostUrl ? directProbed.find((s) => s.url === altHostUrl) : undefined;
    const companionServer =
      (altHostServer && primaryServer && altHostServer.ip !== primaryServer.ip
        ? altHostServer
        : undefined) ??
      (primaryServer ? directProbed.find((s) => s.ip !== primaryServer.ip) : undefined);

    this.vpnInterfaceIps = collectVpnInterfaceIps(interfaces);
    const [prefV4, prefV6] = await Promise.all([
      primaryServer
        ? probePreferredLocalSource('ipv4', primaryServer.ip, primaryServer.port)
        : Promise.resolve(null),
      interfaces.ipv6.length > 1
        ? probePreferredLocalSource('ipv6', FALLBACK_IPV6_STUN_TARGETS[0].host, 3478)
        : Promise.resolve(null),
    ]);
    if (gen !== this.generation) return;
    this.preferredIpv4 = prefV4 ?? undefined;
    this.redundantIpv6Ips = collectRedundantIpv6Ips(interfaces, prefV6);

    if (primaryServer) {
      const classify = this.options.classifyNat ?? classifyNatBehavior;
      const result = await classify({
        primaryStun: { host: primaryServer.host, ip: primaryServer.ip, port: primaryServer.port },
        ...(altPortServer
          ? {
              altPortStun: {
                host: altPortServer.host,
                ip: altPortServer.ip,
                port: altPortServer.port,
              },
            }
          : {}),
        ...(companionServer
          ? {
              companionStun: {
                host: companionServer.host,
                ip: companionServer.ip,
                port: companionServer.port,
              },
            }
          : {}),
        localPublicIps: interfaces.publicIpv4.map((entry) => entry.address),
      });
      if (gen !== this.generation) return;
      this.natType = result.natType;
      this.portStride = result.portStride;
      this.retryAttempt = 0;
      this.options.log(
        `NAT classified as ${this.natType}${this.portStride !== undefined ? ` (stride ${this.portStride})` : ''} via ${primaryServer.host}:${primaryServer.port} (${primaryServer.rttMs}ms)`,
      );
    } else if (allUrls.length > 0) {
      this.natType = 'udp_blocked';
      this.portStride = undefined;
      this.options.log('all STUN servers unreachable; scheduling discovery backoff retry');
      this.scheduleDiscoveryRetry(gen);
    } else {
      this.natType = 'unknown';
      this.portStride = undefined;
    }

    if (interfaces.ipv6.length > 0) {
      const probeV6 = this.options.probeIpv6 ?? probeIpv6Reachability;
      let ipv6Status: P2pIpv6Status = 'none';
      for (const target of collectIpv6StunTargets(config, probed)) {
        const v6Result = await probeV6(target.host, target.port, {
          allowLoopbackForTest: this.allowLoopback,
        });
        if (gen !== this.generation) return;
        if (v6Result.status !== 'none') {
          ipv6Status = v6Result.status;
          break;
        }
      }
      this.ipv6Status = ipv6Status;
    } else {
      this.ipv6Status = 'none';
    }

    let probeCandidates: P2pProbeCandidate[] | undefined;
    if (config.probeNonce) {
      const probe = await this.probeManager.prepare({
        nonce: config.probeNonce,
        interfaces,
        ipv6Status: this.ipv6Status,
        portMapper: this.portMapper,
        isStale: () => gen !== this.generation,
      });
      if (gen !== this.generation) return;
      if (probe.upnpMapped) this.upnpMapped = probe.upnpMapped;
      if (probe.upnpAvailable !== undefined) this.upnpAvailable = probe.upnpAvailable;
      if (probe.candidates.length > 0) probeCandidates = probe.candidates;
    }

    this.publishStatus(probeCandidates);
  }

  private publishStatus(probeCandidates: P2pProbeCandidate[] | undefined): void {
    const status: HostP2pStatusPayload = {
      ready: true,
      natType: this.natType,
      ...(this.portStride !== undefined ? { portStride: this.portStride } : {}),
      ipv6Status: this.ipv6Status,
      upnpMapped: { ...this.upnpMapped },
      iceTcpEnabled: this.iceTcpEnabled,
      ...(this.relayStunReachable !== undefined
        ? { relayStunReachable: this.relayStunReachable }
        : {}),
      ...(probeCandidates && probeCandidates.length > 0 ? { probeCandidates } : {}),
    };
    const signature = JSON.stringify(status);
    if (signature === this.lastPublishedSignature) return;
    this.lastPublishedSignature = signature;
    this.options.onPublishStatus(status);
  }

  private scheduleDiscoveryRetry(gen: number): void {
    if (this.retryTimer || !this.relayConfig) return;
    const delays = this.options.backoffDelaysMs?.length
      ? this.options.backoffDelaysMs
      : DISCOVERY_BACKOFF_DELAYS_MS;
    const delay = delays[Math.min(this.retryAttempt, delays.length - 1)];
    this.retryAttempt += 1;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (gen !== this.generation || !this.relayConfig) return;
      void this.runDiscovery(gen, this.relayConfig);
    }, delay);
    this.retryTimer.unref?.();
  }

  private startInterfaceRescan(gen: number): void {
    if (this.rescanTimer) clearInterval(this.rescanTimer);
    const interval = this.options.rescanIntervalMs ?? INTERFACE_RESCAN_INTERVAL_MS;
    this.rescanTimer = setInterval(() => {
      if (gen !== this.generation || !this.relayConfig) return;
      try {
        const interfaces = this.options.collectInterfaces
          ? this.options.collectInterfaces()
          : collectHostInterfaces();
        const nextSig = signatureOfInterfaces(interfaces);
        if (nextSig !== this.lastInterfaceSignature) {
          this.options.log('network interfaces changed; re-running NAT discovery');
          this.retryAttempt = 0;
          void this.runDiscovery(gen, this.relayConfig);
        }
      } catch (error) {
        this.options.log(`interface rescan failed: ${(error as Error).message}`);
      }
    }, interval);
    this.rescanTimer.unref?.();
  }

  private clearTimers(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (this.rescanTimer) clearInterval(this.rescanTimer);
    this.retryTimer = null;
    this.rescanTimer = null;
  }
}
