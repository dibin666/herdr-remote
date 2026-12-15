// Unified host port mapper trying PCP (RFC 6887) -> NAT-PMP (RFC 6886) ->
// UPnP IGD v1/v2 for both UDP and TCP, with automatic renewal at 50% of lease
// duration and clean mapping teardown on close().

import { collectHostInterfaces, detectDefaultGateway } from './interface-filter.js';
import {
  PMP_PCP_DEFAULT_PORT,
  type PcpAttemptResult,
  type PcpMapOptions,
  type NatPmpMapOptions,
  type NatPmpMapResult,
  requestNatPmpMapping,
  requestPcpMapping,
} from './pmp-pcp.js';
import {
  SSDP_MULTICAST_HOST,
  SSDP_MULTICAST_PORT,
  type UpnpAddMappingOptions,
  type UpnpAddMappingResult,
  type UpnpDiscoverOptions,
  type UpnpIgdService,
  addUpnpPortMapping,
  deleteUpnpPortMapping,
  discoverUpnpIgdService,
} from './upnp-igd.js';

const DEFAULT_LEASE_DURATION_SEC = 3_600;
const PERMANENT_LEASE_REFRESH_MS = 30 * 60 * 1_000;
const MIN_RENEWAL_DELAY_MS = 50;
const FAILED_RENEWAL_RETRY_MS = 60_000;

export type PortMapProtocol = 'udp' | 'tcp';
export type PortMapMethod = 'pcp' | 'nat-pmp' | 'upnp';

export interface PortMapRequest {
  internalPort: number;
  protocol: PortMapProtocol;
  description?: string;
  leaseDurationSec?: number;
  preferredExternalPort?: number;
}

export interface PortMapping {
  protocol: PortMapProtocol;
  externalIp: string;
  externalPort: number;
  internalPort: number;
  leaseDurationSec: number;
  method: PortMapMethod;
}

export interface PortMapperOptions {
  gateway?: string | null;
  localIp?: string | null;
  detectGateway?: () => Promise<string | null>;
  detectLocalIp?: () => string | null;
  pcpPort?: number;
  natPmpPort?: number;
  ssdpHost?: string;
  ssdpPort?: number;
  timeoutMs?: number;
  ssdpSettleMs?: number;
  allowLoopbackForTest?: boolean;
  allowPrivateExternalIp?: boolean;
  onMappingChanged?: (next: PortMapping, previous: PortMapping) => void;
  onMappingLost?: (previous: PortMapping) => void;
  log?: (message: string) => void;
  // Injectable protocol transports for deterministic testing.
  requestPcp?: (options: PcpMapOptions) => Promise<PcpAttemptResult>;
  requestNatPmp?: (options: NatPmpMapOptions) => Promise<NatPmpMapResult | null>;
  discoverUpnp?: (options: UpnpDiscoverOptions) => Promise<UpnpIgdService | null>;
  addUpnpMapping?: (options: UpnpAddMappingOptions) => Promise<UpnpAddMappingResult | null>;
  deleteUpnpMapping?: (options: {
    service: UpnpIgdService;
    externalPort: number;
    protocol: PortMapProtocol;
    httpTimeoutMs?: number;
  }) => Promise<boolean>;
}

interface ActiveLease {
  key: string;
  request: Required<
    Pick<PortMapRequest, 'internalPort' | 'protocol' | 'description' | 'leaseDurationSec'>
  > & {
    preferredExternalPort?: number;
  };
  mapping: PortMapping;
  gateway?: string;
  pcpNonce?: Buffer;
  upnpService?: UpnpIgdService;
  renewTimer: NodeJS.Timeout | null;
}

function leaseKey(protocol: PortMapProtocol, internalPort: number): string {
  return `${protocol}:${internalPort}`;
}

function defaultDetectLocalIp(): string | null {
  const ifaces = collectHostInterfaces({ includeIpv6: false });
  return ifaces.lan[0]?.address ?? ifaces.publicIpv4[0]?.address ?? null;
}

/**
 * Orchestrates router port mappings across PCP, NAT-PMP, and UPnP IGD with
 * automatic half-lease renewal and clean deletion on `close()`.
 */
export class PortMapper {
  private readonly leases = new Map<string, ActiveLease>();
  private cachedGateway: string | null | undefined;
  private cachedUpnpService: UpnpIgdService | null | undefined;
  private preferredMethod: PortMapMethod | null = null;
  private pcpUnsupported = false;
  private closed = false;

  constructor(private readonly options: PortMapperOptions = {}) {
    if (options.gateway !== undefined) {
      this.cachedGateway = options.gateway;
    }
  }

  getActiveMappings(): PortMapping[] {
    return [...this.leases.values()].map((lease) => ({ ...lease.mapping }));
  }

  /**
   * Map `internalPort` for UDP or TCP by trying PCP -> NAT-PMP -> UPnP IGD.
   * Schedules automatic lease renewal at 50% of the granted lease duration.
   */
  async mapPort(req: PortMapRequest): Promise<PortMapping | null> {
    if (this.closed) return null;
    if (!Number.isInteger(req.internalPort) || req.internalPort < 1 || req.internalPort > 65535) {
      return null;
    }
    const normalizedReq = {
      internalPort: req.internalPort,
      protocol: req.protocol,
      description: req.description ?? 'herdr-remote',
      leaseDurationSec: req.leaseDurationSec ?? DEFAULT_LEASE_DURATION_SEC,
      preferredExternalPort: req.preferredExternalPort,
    };

    const key = leaseKey(normalizedReq.protocol, normalizedReq.internalPort);
    const existing = this.leases.get(key);
    const result = await this.acquireMapping(normalizedReq, existing);
    if (!result || this.closed) return null;

    if (existing?.renewTimer) clearTimeout(existing.renewTimer);
    const lease: ActiveLease = {
      key,
      request: normalizedReq,
      mapping: result.mapping,
      gateway: result.gateway,
      pcpNonce: result.pcpNonce,
      upnpService: result.upnpService,
      renewTimer: null,
    };
    this.leases.set(key, lease);
    this.scheduleRenewal(lease);

    if (
      existing &&
      (existing.mapping.externalIp !== result.mapping.externalIp ||
        existing.mapping.externalPort !== result.mapping.externalPort)
    ) {
      this.options.onMappingChanged?.({ ...result.mapping }, { ...existing.mapping });
    }
    return { ...result.mapping };
  }

  /** Remove one active mapping and cancel its renewal timer. */
  async unmapPort(protocol: PortMapProtocol, internalPort: number): Promise<void> {
    const key = leaseKey(protocol, internalPort);
    const lease = this.leases.get(key);
    if (!lease) return;
    if (lease.renewTimer) clearTimeout(lease.renewTimer);
    this.leases.delete(key);
    await this.releaseLease(lease);
  }

  /** Clear all renewal timers and remove every active router mapping. */
  async close(): Promise<void> {
    this.closed = true;
    const active = [...this.leases.values()];
    this.leases.clear();
    for (const lease of active) {
      if (lease.renewTimer) clearTimeout(lease.renewTimer);
    }
    await Promise.all(active.map((lease) => this.releaseLease(lease)));
  }

  private async resolveGateway(): Promise<string | null> {
    if (this.cachedGateway !== undefined) return this.cachedGateway;
    const detect = this.options.detectGateway ?? detectDefaultGateway;
    this.cachedGateway = await detect();
    return this.cachedGateway;
  }

  private resolveLocalIp(upnpFallback?: string | null): string | null {
    if (this.options.localIp) return this.options.localIp;
    if (upnpFallback) return upnpFallback;
    const detect = this.options.detectLocalIp ?? defaultDetectLocalIp;
    return detect();
  }

  private async resolveUpnpService(): Promise<UpnpIgdService | null> {
    if (this.cachedUpnpService !== undefined) return this.cachedUpnpService;
    const discover = this.options.discoverUpnp ?? discoverUpnpIgdService;
    this.cachedUpnpService = await discover({
      ssdpHost: this.options.ssdpHost ?? SSDP_MULTICAST_HOST,
      ssdpPort: this.options.ssdpPort ?? SSDP_MULTICAST_PORT,
      timeoutMs: this.options.timeoutMs,
      settleMs: this.options.ssdpSettleMs,
      httpTimeoutMs: this.options.timeoutMs,
      allowLoopbackForTest: this.options.allowLoopbackForTest,
    });
    return this.cachedUpnpService;
  }

  private async acquireMapping(
    req: ActiveLease['request'],
    existing?: ActiveLease,
  ): Promise<{
    mapping: PortMapping;
    gateway?: string;
    pcpNonce?: Buffer;
    upnpService?: UpnpIgdService;
  } | null> {
    const gateway = existing?.gateway ?? (await this.resolveGateway());
    const preferredExternalPort =
      existing?.mapping.externalPort ?? req.preferredExternalPort ?? req.internalPort;

    const tryUpnp = async () => {
      const service = existing?.upnpService ?? (await this.resolveUpnpService());
      if (!service) return null;
      const internalClient = this.resolveLocalIp(service.localIp);
      if (!internalClient) return null;

      const addUpnp = this.options.addUpnpMapping ?? addUpnpPortMapping;
      const upnpRes = await addUpnp({
        service,
        internalPort: req.internalPort,
        externalPort: preferredExternalPort,
        internalClient,
        protocol: req.protocol,
        description: req.description,
        leaseDurationSec: req.leaseDurationSec,
        httpTimeoutMs: this.options.timeoutMs,
        allowPrivateExternalIp: this.options.allowPrivateExternalIp,
      });
      if (!upnpRes) return null;
      this.preferredMethod = 'upnp';
      return {
        upnpService: service,
        mapping: {
          protocol: req.protocol,
          externalIp: upnpRes.externalIp,
          externalPort: upnpRes.externalPort,
          internalPort: upnpRes.internalPort,
          leaseDurationSec: upnpRes.leaseDurationSec,
          method: 'upnp' as const,
        },
      };
    };

    // Fast path: if UPnP already won on this router, avoid re-waiting for PCP/NAT-PMP timeouts.
    if (this.preferredMethod === 'upnp') {
      const fastUpnp = await tryUpnp();
      if (fastUpnp) return fastUpnp;
      this.preferredMethod = null;
    }

    // 1. Try PCP (RFC 6887) first when a gateway is known and PCP is supported.
    if (gateway && !this.pcpUnsupported) {
      const pcpCall = this.options.requestPcp ?? requestPcpMapping;
      const pcpRes = await pcpCall({
        gateway,
        port: this.options.pcpPort ?? PMP_PCP_DEFAULT_PORT,
        localIp: this.options.localIp ?? undefined,
        internalPort: req.internalPort,
        suggestedExternalPort: preferredExternalPort,
        suggestedExternalIp: existing?.mapping.externalIp,
        protocol: req.protocol,
        leaseDurationSec: req.leaseDurationSec,
        nonce: existing?.pcpNonce,
        timeoutMs: this.options.timeoutMs,
        allowPrivateExternalIp: this.options.allowPrivateExternalIp,
      });
      if (pcpRes.status === 'ok') {
        this.preferredMethod = 'pcp';
        return {
          gateway,
          pcpNonce: pcpRes.mapping.nonce,
          mapping: {
            protocol: req.protocol,
            externalIp: pcpRes.mapping.externalIp,
            externalPort: pcpRes.mapping.externalPort,
            internalPort: pcpRes.mapping.internalPort,
            leaseDurationSec: pcpRes.mapping.leaseDurationSec,
            method: 'pcp',
          },
        };
      }
      if (pcpRes.status === 'unsupported') {
        this.pcpUnsupported = true;
      }
    }

    // 2. Try NAT-PMP (RFC 6886) on the default gateway.
    if (gateway) {
      const pmpCall = this.options.requestNatPmp ?? requestNatPmpMapping;
      const pmpRes = await pmpCall({
        gateway,
        port: this.options.natPmpPort ?? PMP_PCP_DEFAULT_PORT,
        internalPort: req.internalPort,
        suggestedExternalPort: preferredExternalPort,
        protocol: req.protocol,
        leaseDurationSec: req.leaseDurationSec,
        timeoutMs: this.options.timeoutMs,
        allowPrivateExternalIp: this.options.allowPrivateExternalIp,
      });
      if (pmpRes) {
        this.preferredMethod = 'nat-pmp';
        return {
          gateway,
          mapping: {
            protocol: req.protocol,
            externalIp: pmpRes.externalIp,
            externalPort: pmpRes.externalPort,
            internalPort: pmpRes.internalPort,
            leaseDurationSec: pmpRes.leaseDurationSec,
            method: 'nat-pmp',
          },
        };
      }
    }

    // 3. Fall back to UPnP IGD v1/v2 (SSDP + SOAP).
    return tryUpnp();
  }

  private scheduleRenewal(lease: ActiveLease): void {
    if (this.closed || this.leases.get(lease.key) !== lease) return;
    if (lease.renewTimer) clearTimeout(lease.renewTimer);
    const delayMs =
      lease.mapping.leaseDurationSec > 0
        ? Math.max(MIN_RENEWAL_DELAY_MS, Math.floor((lease.mapping.leaseDurationSec * 1_000) / 2))
        : PERMANENT_LEASE_REFRESH_MS;

    lease.renewTimer = setTimeout(() => {
      void this.renewLease(lease);
    }, delayMs);
    lease.renewTimer.unref?.();
  }

  private async renewLease(lease: ActiveLease): Promise<void> {
    if (this.closed || this.leases.get(lease.key) !== lease) return;
    const previous = { ...lease.mapping };
    const refreshed = await this.renewWithActiveMethod(lease);
    if (this.closed || this.leases.get(lease.key) !== lease) return;

    if (refreshed) {
      lease.mapping = refreshed.mapping;
      lease.pcpNonce = refreshed.pcpNonce ?? lease.pcpNonce;
      lease.upnpService = refreshed.upnpService ?? lease.upnpService;
      if (
        previous.externalIp !== refreshed.mapping.externalIp ||
        previous.externalPort !== refreshed.mapping.externalPort
      ) {
        this.options.onMappingChanged?.({ ...refreshed.mapping }, previous);
      }
      this.scheduleRenewal(lease);
      return;
    }

    this.options.log?.(
      `port mapping renewal failed for ${lease.request.protocol}/${lease.request.internalPort}`,
    );
    this.options.onMappingLost?.(previous);
    lease.renewTimer = setTimeout(
      () => {
        void this.renewLease(lease);
      },
      Math.min(
        FAILED_RENEWAL_RETRY_MS,
        Math.max(MIN_RENEWAL_DELAY_MS, lease.request.leaseDurationSec * 500),
      ),
    );
    lease.renewTimer.unref?.();
  }

  private async renewWithActiveMethod(lease: ActiveLease) {
    // First retry using the same method; if it fails, run the full protocol chain.
    if (lease.mapping.method === 'upnp' && lease.upnpService) {
      const internalClient = this.resolveLocalIp(lease.upnpService.localIp);
      if (internalClient) {
        const addUpnp = this.options.addUpnpMapping ?? addUpnpPortMapping;
        const upnpRes = await addUpnp({
          service: lease.upnpService,
          internalPort: lease.request.internalPort,
          externalPort: lease.mapping.externalPort,
          internalClient,
          protocol: lease.request.protocol,
          description: lease.request.description,
          leaseDurationSec: lease.request.leaseDurationSec,
          httpTimeoutMs: this.options.timeoutMs,
          allowPrivateExternalIp: this.options.allowPrivateExternalIp,
        });
        if (upnpRes) {
          return {
            upnpService: lease.upnpService,
            mapping: {
              protocol: lease.request.protocol,
              externalIp: upnpRes.externalIp,
              externalPort: upnpRes.externalPort,
              internalPort: upnpRes.internalPort,
              leaseDurationSec: upnpRes.leaseDurationSec,
              method: 'upnp' as const,
            },
          };
        }
      }
    }
    return this.acquireMapping(lease.request, lease);
  }

  private async releaseLease(lease: ActiveLease): Promise<void> {
    try {
      if (lease.mapping.method === 'pcp' && lease.gateway) {
        const pcpCall = this.options.requestPcp ?? requestPcpMapping;
        await pcpCall({
          gateway: lease.gateway,
          port: this.options.pcpPort ?? PMP_PCP_DEFAULT_PORT,
          localIp: this.options.localIp ?? undefined,
          internalPort: lease.mapping.internalPort,
          suggestedExternalPort: 0,
          protocol: lease.mapping.protocol,
          leaseDurationSec: 0,
          nonce: lease.pcpNonce,
          timeoutMs: this.options.timeoutMs,
          allowPrivateExternalIp: this.options.allowPrivateExternalIp,
        });
      } else if (lease.mapping.method === 'nat-pmp' && lease.gateway) {
        const pmpCall = this.options.requestNatPmp ?? requestNatPmpMapping;
        await pmpCall({
          gateway: lease.gateway,
          port: this.options.natPmpPort ?? PMP_PCP_DEFAULT_PORT,
          internalPort: lease.mapping.internalPort,
          suggestedExternalPort: 0,
          protocol: lease.mapping.protocol,
          leaseDurationSec: 0,
          timeoutMs: this.options.timeoutMs,
          allowPrivateExternalIp: this.options.allowPrivateExternalIp,
        });
      } else if (lease.mapping.method === 'upnp' && lease.upnpService) {
        const delUpnp = this.options.deleteUpnpMapping ?? deleteUpnpPortMapping;
        await delUpnp({
          service: lease.upnpService,
          externalPort: lease.mapping.externalPort,
          protocol: lease.mapping.protocol,
          httpTimeoutMs: this.options.timeoutMs,
        });
      }
    } catch {
      // Best-effort router cleanup on close; stale leases expire naturally.
    }
  }
}
