// Wave 2 active CGNAT pinhole warmer for Cone-NAT hosts dialing Symmetric-NAT
// browsers (e.g. mobile 4G/5G carrier CGNAT with noisy sequential or PBA port
// blocks). Sends gently paced 1-shot RFC 8445 authenticated ICE STUN Binding
// Requests directly from werift's live primary IPv4 UDP socket so the host's
// NAT3 pinhole opens and any matching packet triggers an immediate browser
// prflx Triggered Check without bloating werift's retransmission checklist.

import {
  extractCandidateIp,
  extractCandidateRaddr,
  getIpFamily,
  isBlockedCandidateIp,
} from 'herdr-remote-relay/protocol';
import type { RTCPeerConnection as WeriftPc } from 'werift';
import { normalizeIp } from './nat/interface-filter.js';
import { generatePinholeWarmingPorts } from './nat/port-predictor.js';
import type { HostP2pContext } from './p2p-endpoint-host.js';

function isVpnOverlayIp(ip: string): boolean {
  const norm = normalizeIp(ip).toLowerCase();
  if (norm.includes(':')) return /^fd7a:115c:a1e0:/i.test(norm);
  const parts = norm.split('.').map(Number);
  return parts.length === 4 && parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127;
}

/**
 * Filter a gathered local ICE candidate line before trickling to the browser:
 * rejects blocked/virtual IPs, redundant same-prefix IPv6 addresses, and `srflx`
 * mappings emitted by blocked (`docker0`/`utun`), VPN (`tailscale0`), or
 * unpaired wildcard (`0.0.0.0`) sockets.
 */
export function isBlockedLocalCandidateLine(
  line: string,
  hostContext: HostP2pContext,
  hasConcreteIpv4Host: boolean,
): boolean {
  const ip = extractCandidateIp(line);
  if (!ip) return true;
  const normIp = normalizeIp(ip);
  if (
    isBlockedCandidateIp(normIp, {
      allowLoopback: hostContext.allowLoopbackForTest,
      allowMdns: false,
    }) ||
    hostContext.blockedInterfaceIps.has(normIp) ||
    hostContext.redundantIpv6Ips?.has(normIp)
  ) {
    return true;
  }

  const raddr = extractCandidateRaddr(line);
  if (raddr) {
    const normRaddr = normalizeIp(raddr);
    if (normRaddr === '0.0.0.0' && hasConcreteIpv4Host) return true;
    if (normRaddr === '::') return true;
    if (
      normRaddr !== '0.0.0.0' &&
      (isBlockedCandidateIp(normRaddr, {
        allowLoopback: hostContext.allowLoopbackForTest,
        allowMdns: false,
      }) ||
        hostContext.blockedInterfaceIps.has(normRaddr) ||
        hostContext.vpnInterfaceIps?.has(normRaddr) ||
        isVpnOverlayIp(normRaddr))
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Filter a werift candidate pair before scheduling checks: rejects blocked
 * interfaces, redundant same-prefix IPv6 addresses, and VPN local sockets
 * paired against non-VPN remote addresses.
 */
export function isAllowedCandidatePair(
  pair: { localCandidate?: { host?: string }; remoteCandidate?: { host?: string } },
  hostContext: HostP2pContext,
): boolean {
  const localHost = pair.localCandidate?.host;
  const remoteHost = pair.remoteCandidate?.host;
  if (!localHost || !remoteHost) return false;
  const normLocal = normalizeIp(localHost);
  const normRemote = normalizeIp(remoteHost);
  if (
    isBlockedCandidateIp(normLocal, {
      allowLoopback: hostContext.allowLoopbackForTest,
      allowMdns: false,
    }) ||
    hostContext.blockedInterfaceIps.has(normLocal) ||
    hostContext.redundantIpv6Ips?.has(normLocal)
  ) {
    return false;
  }
  if (
    isBlockedCandidateIp(normRemote, {
      allowLoopback: hostContext.allowLoopbackForTest,
      allowMdns: true,
    })
  ) {
    return false;
  }
  const localIsVpn = Boolean(
    hostContext.vpnInterfaceIps?.has(normLocal) || isVpnOverlayIp(normLocal),
  );
  if (localIsVpn && !isVpnOverlayIp(normRemote)) {
    return false;
  }
  return true;
}

const DEFAULT_START_DELAY_MS = 1_200;
const DEFAULT_BATCH_SIZE = 8;
const DEFAULT_BATCH_INTERVAL_MS = 25;
const WAVE_2A_MAX_PORTS = 256;
const WAVE_2B_DELAY_MS = 2_500;
const WAVE_2B_MAX_PORTS = 128;
const WARMING_SPRAY_TTL = 4;
const NORMAL_UDP_TTL = 64;

interface WeriftStunMessageLike {
  addIntegrity(key: Buffer): WeriftStunMessageLike;
  addFingerprint(): WeriftStunMessageLike;
}

interface WeriftUdpProtocolLike {
  type?: string;
  closed?: boolean;
  localIp?: string;
  transport?: {
    socket?: { setTTL?: (ttl: number) => void };
  };
  localCandidate?: {
    transport?: string;
    host?: string;
    type?: string;
    tcptype?: string;
  };
  sendStun?: (message: WeriftStunMessageLike, addr: [string, number]) => Promise<void>;
}

interface WeriftIceConnectionLike {
  localUsername?: string;
  remoteUsername?: string;
  remotePassword?: string;
  iceControlling?: boolean;
  protocols?: WeriftUdpProtocolLike[];
  buildRequest?: (params: {
    nominate?: boolean;
    localUsername: string;
    remoteUsername: string;
    iceControlling: boolean;
    localCandidate: WeriftUdpProtocolLike['localCandidate'];
  }) => WeriftStunMessageLike;
}

export interface PinholeWarmingTarget {
  ip: string;
  observedPorts: number[];
  excludePorts: Set<number>;
  stride?: number;
}

export interface P2pPinholeWarmerOptions {
  startDelayMs?: number;
  batchSize?: number;
  batchIntervalMs?: number;
  wave2aMaxPorts?: number;
  wave2bDelayMs?: number;
  wave2bMaxPorts?: number;
  resolveIceConnection?: (pc: WeriftPc) => WeriftIceConnectionLike | null;
}

function defaultResolveIceConnection(pc: WeriftPc): WeriftIceConnectionLike | null {
  const sctp = (pc as unknown as { sctp?: unknown }).sctp as
    | { transport?: { iceTransport?: { connection?: WeriftIceConnectionLike } } }
    | undefined;
  return sctp?.transport?.iceTransport?.connection ?? null;
}

function isConeEligibleHostNat(hostContext: HostP2pContext): boolean {
  return (
    hostContext.natType === 'open' ||
    hostContext.natType === 'full_cone' ||
    hostContext.natType === 'address_restricted' ||
    hostContext.natType === 'port_restricted' ||
    hostContext.natType === 'unknown'
  );
}

function selectPrimaryIpv4UdpProtocol(
  protocols: readonly WeriftUdpProtocolLike[],
  hostContext: HostP2pContext,
): WeriftUdpProtocolLike | null {
  const vpnIps = hostContext.vpnInterfaceIps;
  const preferredIpv4 = hostContext.preferredIpv4
    ? normalizeIp(hostContext.preferredIpv4)
    : undefined;

  let wildcardFallback: WeriftUdpProtocolLike | null = null;
  let firstCleanHost: WeriftUdpProtocolLike | null = null;

  for (const proto of protocols) {
    if (proto.closed || typeof proto.sendStun !== 'function') continue;
    if (proto.type !== 'stun') continue;
    const cand = proto.localCandidate;
    if (cand?.transport?.toLowerCase() !== 'udp') continue;

    const rawLocalIp = proto.localIp ?? cand.host;
    if (!rawLocalIp) continue;
    const localIp = normalizeIp(rawLocalIp);
    if (localIp === '0.0.0.0') {
      if (!wildcardFallback) wildcardFallback = proto;
      continue;
    }
    if (getIpFamily(localIp) !== 'ipv4') continue;
    if (
      isBlockedCandidateIp(localIp, {
        allowLoopback: hostContext.allowLoopbackForTest,
        allowMdns: false,
      }) ||
      hostContext.blockedInterfaceIps.has(localIp) ||
      vpnIps?.has(localIp)
    ) {
      continue;
    }
    if (preferredIpv4 && localIp === preferredIpv4) return proto;
    if (!firstCleanHost) firstCleanHost = proto;
  }
  return firstCleanHost ?? wildcardFallback;
}

/**
 * Coordinates delayed Wave 2a / 2b NAT pinhole warming for one WebRTC session
 * and cancels immediately on ICE connection, DataChannel open, or close.
 */
export class P2pPinholeWarmer {
  private stopped = false;
  private scheduled = false;
  private startTimer: NodeJS.Timeout | null = null;
  private batchTimer: NodeJS.Timeout | null = null;
  private readonly sentPorts = new Set<number>();

  constructor(
    private readonly hostContext: HostP2pContext,
    private readonly callbacks: {
      getPc(): WeriftPc | null;
      isDone(): boolean;
      getTarget(): PinholeWarmingTarget | null;
      log?(message: string): void;
    },
    private readonly options: P2pPinholeWarmerOptions = {},
  ) {}

  /** Arm Wave 2 after the first remote IPv4 srflx candidate arrives (no-op if already armed). */
  arm(): void {
    if (this.stopped || this.scheduled || !isConeEligibleHostNat(this.hostContext)) return;
    this.scheduled = true;
    const delayMs = this.options.startDelayMs ?? DEFAULT_START_DELAY_MS;
    this.startTimer = setTimeout(() => {
      this.startTimer = null;
      this.launchWave('2a', this.options.wave2aMaxPorts ?? WAVE_2A_MAX_PORTS);
    }, delayMs);
    this.startTimer.unref?.();
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    if (this.startTimer) clearTimeout(this.startTimer);
    if (this.batchTimer) clearTimeout(this.batchTimer);
    this.startTimer = null;
    this.batchTimer = null;
  }

  private launchWave(label: '2a' | '2b', maxPorts: number): void {
    if (this.stopped || this.callbacks.isDone()) return;
    const pc = this.callbacks.getPc();
    const target = this.callbacks.getTarget();
    if (!pc || !target || getIpFamily(target.ip) !== 'ipv4') return;

    const resolveConn = this.options.resolveIceConnection ?? defaultResolveIceConnection;
    const conn = resolveConn(pc);
    if (
      !conn?.localUsername ||
      !conn.remoteUsername ||
      !conn.remotePassword ||
      typeof conn.buildRequest !== 'function' ||
      !Array.isArray(conn.protocols)
    ) {
      return;
    }

    const protocol = selectPrimaryIpv4UdpProtocol(conn.protocols, this.hostContext);
    const sendStun = protocol?.sendStun;
    const buildRequest = conn.buildRequest;
    const localUsername = conn.localUsername;
    const remoteUsername = conn.remoteUsername;
    if (!protocol || !sendStun) return;

    const exclude = new Set<number>(target.excludePorts);
    for (const p of this.sentPorts) exclude.add(p);
    const ports = generatePinholeWarmingPorts({
      observedPorts: target.observedPorts,
      excludePorts: exclude,
      maxCount: maxPorts,
      stride: target.stride,
    });
    if (ports.length === 0) return;

    this.callbacks.log?.(
      `Wave ${label} pinhole warming ${ports.length} ports -> ${target.ip} (from ${protocol.localIp ?? 'udp4'})`,
    );

    const batchSize = Math.max(1, this.options.batchSize ?? DEFAULT_BATCH_SIZE);
    const intervalMs = Math.max(5, this.options.batchIntervalMs ?? DEFAULT_BATCH_INTERVAL_MS);
    const integrityKey = Buffer.from(conn.remotePassword, 'utf8');
    const rawSock = protocol.transport?.socket;
    const setTtlSafe = (ttl: number) => {
      try {
        rawSock?.setTTL?.(ttl);
      } catch {
        // Ignore unsupported TTL mutations on virtual/test sockets.
      }
    };
    let cursor = 0;

    const sendNextBatch = () => {
      if (this.stopped || this.callbacks.isDone() || protocol.closed) {
        this.stop();
        return;
      }
      const end = Math.min(cursor + batchSize, ports.length);
      // Warm only local/ISP NAT pinholes (TTL=4) so speculative probes never hit
      // remote enterprise firewalls and trigger UDP port-scan blacklisting.
      setTtlSafe(WARMING_SPRAY_TTL);
      try {
        for (let i = cursor; i < end; i += 1) {
          const port = ports[i];
          this.sentPorts.add(port);
          try {
            const req = buildRequest.call(conn, {
              nominate: false,
              localUsername,
              remoteUsername,
              iceControlling: Boolean(conn.iceControlling),
              localCandidate: protocol.localCandidate,
            });
            req.addIntegrity(integrityKey).addFingerprint();
            void sendStun.call(protocol, req, [target.ip, port]).catch(() => {
              // Individual UDP send errors during speculative warming are non-fatal.
            });
          } catch {
            // Ignore individual packet build errors without aborting remaining ports.
          }
        }
      } finally {
        setTtlSafe(NORMAL_UDP_TTL);
      }
      cursor = end;
      if (cursor < ports.length) {
        this.batchTimer = setTimeout(sendNextBatch, intervalMs);
        this.batchTimer.unref?.();
        return;
      }
      if (label === '2a') {
        const wave2bDelay = this.options.wave2bDelayMs ?? WAVE_2B_DELAY_MS;
        const wave2bMax = this.options.wave2bMaxPorts ?? WAVE_2B_MAX_PORTS;
        if (wave2bMax > 0) {
          this.startTimer = setTimeout(() => {
            this.startTimer = null;
            this.launchWave('2b', wave2bMax);
          }, wave2bDelay);
          this.startTimer.unref?.();
        }
      }
    };

    sendNextBatch();
  }
}
