// Bounded network interface inspection, STUN NAT probe, IPv6 reachability,
// and read-only UPnP/PCP/NAT-PMP gateway detection for `herdr-remote doctor`.

import dgram from 'node:dgram';
import net from 'node:net';
import os from 'node:os';
import {
  DEFAULT_COMPANION_STUN_SERVERS,
  type P2pIpv6Status,
  type P2pNatType,
  isBlockedCandidateIp as isProtocolBlockedCandidateIp,
} from 'herdr-remote-relay/protocol';
import { detectDefaultGateway } from '../connector/nat/gateway-detect.js';
import {
  type HostInterfaces,
  collectHostInterfaces,
  isClashFakeIp,
  isVirtualOrBlockedInterface,
  normalizeIp,
} from '../connector/nat/interface-filter.js';
import { PMP_PCP_DEFAULT_PORT } from '../connector/nat/pmp-pcp.js';
import {
  classifyNatBehavior,
  probeFastestStunServers,
  probeIpv6Reachability,
  selectDirectStunServers,
} from '../connector/nat/stun-probe.js';
import { discoverUpnpIgdService } from '../connector/nat/upnp-igd.js';
import { FALLBACK_IPV6_STUN_TARGETS, formatStunUrl } from '../connector/p2p-autonat.js';
import { withTimeout } from './redact.js';

export const DEFAULT_NAT_PROBE_TIMEOUT_MS = 3_000;
export const DEFAULT_IPV6_PROBE_TIMEOUT_MS = 2_500;
export const DEFAULT_GATEWAY_PROBE_TIMEOUT_MS = 2_000;

const DOCTOR_STUN_RETRY_DELAYS_MS = [350, 500] as const;
const DOCTOR_PMP_TIMEOUT_MS = 600;
const DOCTOR_UPNP_TIMEOUT_MS = 1_200;
const DOCTOR_UPNP_SETTLE_MS = 100;
const PCP_VERSION = 2;
const PCP_OPCODE_ANNOUNCE = 0;
const PCP_RESPONSE_BIT = 0x80;
const PCP_HEADER_BYTES = 24;
const NAT_PMP_VERSION = 0;
const NAT_PMP_OPCODE_ADDR = 0;
const NAT_PMP_RESPONSE_OFFSET = 128;
const NAT_PMP_ADDR_RESPONSE_BYTES = 12;

const PROXY_TUN_NAME_PATTERN = /^(?:clash[\w.-]*|mihomo[\w.-]*|sing-?box[\w.-]*)$/i;

interface ActiveInterfaceEntry {
  name: string;
  address: string;
  family: 'IPv4' | 'IPv6';
  scope: 'lan' | 'vpn' | 'ipv6' | 'publicIpv4' | 'fake_ip' | 'virtual';
}

export interface NetworkInspectionResult {
  interfaces: HostInterfaces;
  active: ActiveInterfaceEntry[];
  fakeIpDetected: boolean;
  fakeIpEntries: Array<{ name: string; address: string; family: 'IPv4' | 'IPv6' }>;
  proxyTunInterfaces: string[];
  vpnDetected: boolean;
  vpnInterfaces: string[];
  blockedCount: number;
}

export interface NatProbeInput {
  relayStunHost?: string | null;
  relayStunPort?: number;
  relayStunAltPort?: number;
  localPublicIps: readonly string[];
  timeoutMs: number;
}

export interface NatProbeResult {
  natType: P2pNatType;
  portStride?: number;
  mapping: 'endpoint_independent' | 'address_or_port_dependent' | 'unknown';
  filtering: 'open' | 'address_restricted' | 'port_restricted' | 'unknown';
  stunReachable: boolean;
  stunServerCount: number;
  rttMs?: number;
  divergentMappedIps: boolean;
  timedOut: boolean;
}

export interface Ipv6ProbeInput {
  hasGlobalIpv6: boolean;
  relayStunHost?: string | null;
  relayStunPort?: number;
  timeoutMs: number;
}

export interface Ipv6ProbeResult {
  status: P2pIpv6Status;
  rttMs?: number;
  timedOut: boolean;
}

export interface GatewayProbeInput {
  timeoutMs: number;
  interfaces: ReturnType<typeof os.networkInterfaces>;
}

export interface GatewayProbeResult {
  gateway: string | null;
  pcpAvailable: boolean;
  natPmpAvailable: boolean;
  upnpAvailable: boolean;
  upnpServiceType?: string;
  timedOut: boolean;
}

/** Inspect non-internal network interfaces for LAN/VPN/IPv6/public, Fake-IP, and proxy TUNs. */
export function inspectNetworkInterfaces(
  rawInterfaces: ReturnType<typeof os.networkInterfaces> = os.networkInterfaces(),
): NetworkInspectionResult {
  const interfaces = collectHostInterfaces({ interfaces: rawInterfaces, includeIpv6: true });
  const scopeByAddress = new Map<string, 'lan' | 'vpn' | 'ipv6' | 'publicIpv4'>();
  for (const entry of interfaces.lan) scopeByAddress.set(entry.address, 'lan');
  for (const entry of interfaces.vpn) scopeByAddress.set(entry.address, 'vpn');
  for (const entry of interfaces.ipv6) scopeByAddress.set(entry.address, 'ipv6');
  for (const entry of interfaces.publicIpv4) scopeByAddress.set(entry.address, 'publicIpv4');

  const active: ActiveInterfaceEntry[] = [];
  const fakeIpEntries: Array<{ name: string; address: string; family: 'IPv4' | 'IPv6' }> = [];
  const proxyTunSet = new Set<string>();
  const vpnIfaceSet = new Set<string>(interfaces.vpn.map((entry) => entry.interfaceName));
  let blockedCount = 0;

  for (const [name, entries] of Object.entries(rawInterfaces)) {
    if (!entries || entries.length === 0) continue;
    const nonInternal = entries.filter((info) => !info.internal && Boolean(info.address));
    if (nonInternal.length === 0) continue;
    if (PROXY_TUN_NAME_PATTERN.test(name.trim())) proxyTunSet.add(name);
    const rawAddrs = nonInternal.map((info) => info.address);
    const ifaceBlocked = isVirtualOrBlockedInterface(name, rawAddrs);

    for (const info of nonInternal) {
      const rawFamily = String(info.family);
      const family: 'IPv4' | 'IPv6' = rawFamily === 'IPv4' || rawFamily === '4' ? 'IPv4' : 'IPv6';
      const addr = normalizeIp(info.address);
      if (isClashFakeIp(addr)) {
        fakeIpEntries.push({ name, address: addr, family });
        proxyTunSet.add(name);
        active.push({ name, address: addr, family, scope: 'fake_ip' });
        blockedCount += 1;
        continue;
      }
      const cleanScope = scopeByAddress.get(addr);
      if (cleanScope) {
        active.push({ name, address: addr, family, scope: cleanScope });
      } else if (
        ifaceBlocked ||
        isProtocolBlockedCandidateIp(addr, { allowLoopback: false, allowMdns: false })
      ) {
        blockedCount += 1;
        active.push({ name, address: addr, family, scope: 'virtual' });
      }
    }
  }

  return {
    interfaces,
    active,
    fakeIpDetected: fakeIpEntries.length > 0 || proxyTunSet.size > 0,
    fakeIpEntries,
    proxyTunInterfaces: [...proxyTunSet],
    vpnDetected: vpnIfaceSet.size > 0,
    vpnInterfaces: [...vpnIfaceSet],
    blockedCount,
  };
}

/** Run a strictly bounded IPv4 STUN NAT classification probe (never exceeds `timeoutMs`). */
export async function runBoundedNatProbe(input: NatProbeInput): Promise<NatProbeResult> {
  const fallback: NatProbeResult = {
    natType: 'unknown',
    mapping: 'unknown',
    filtering: 'unknown',
    stunReachable: false,
    stunServerCount: 0,
    divergentMappedIps: false,
    timedOut: true,
  };

  const stunUrls: string[] = [];
  if (input.relayStunHost && input.relayStunPort && input.relayStunPort > 0) {
    stunUrls.push(formatStunUrl(input.relayStunHost, input.relayStunPort));
  }
  stunUrls.push(...DEFAULT_COMPANION_STUN_SERVERS);

  const task = async (): Promise<NatProbeResult> => {
    const probed = await probeFastestStunServers(stunUrls, {
      family: 'ipv4',
      retryDelaysMs: DOCTOR_STUN_RETRY_DELAYS_MS,
    });
    if (probed.length === 0) {
      return {
        natType: 'udp_blocked',
        mapping: 'unknown',
        filtering: 'unknown',
        stunReachable: false,
        stunServerCount: 0,
        divergentMappedIps: false,
        timedOut: false,
      };
    }

    const distinctIps = new Set(probed.map((server) => normalizeIp(server.mappedAddress.ip)));
    const directServers = selectDirectStunServers(probed);
    const primary = directServers[0] ?? probed[0];
    const companion = directServers.find(
      (server) => server.ip !== primary.ip || server.port !== primary.port,
    );
    const altPortStun =
      input.relayStunHost &&
      input.relayStunAltPort &&
      input.relayStunAltPort > 0 &&
      primary.host === input.relayStunHost
        ? { ip: primary.ip, port: input.relayStunAltPort }
        : undefined;

    const classification = await classifyNatBehavior({
      primaryStun: { ip: primary.ip, port: primary.port, host: primary.host },
      ...(altPortStun ? { altPortStun } : {}),
      ...(companion ? { companionStun: { ip: companion.ip, port: companion.port } } : {}),
      localPublicIps: input.localPublicIps,
      retryDelaysMs: DOCTOR_STUN_RETRY_DELAYS_MS,
    });

    return {
      natType: classification.natType,
      ...(classification.portStride !== undefined ? { portStride: classification.portStride } : {}),
      mapping: classification.mapping,
      filtering: classification.filtering,
      stunReachable: true,
      stunServerCount: probed.length,
      rttMs: primary.rttMs,
      divergentMappedIps: distinctIps.size > 1 && directServers.length < probed.length,
      timedOut: false,
    };
  };

  return withTimeout(task(), input.timeoutMs, () => fallback);
}

/** Run a strictly bounded IPv6 UDP STUN reachability probe. */
export async function runBoundedIpv6Probe(input: Ipv6ProbeInput): Promise<Ipv6ProbeResult> {
  if (!input.hasGlobalIpv6) return { status: 'none', timedOut: false };

  const targets: Array<{ host: string; port: number }> = [];
  if (input.relayStunHost && net.isIP(input.relayStunHost) !== 4) {
    targets.push({ host: input.relayStunHost, port: input.relayStunPort || 3478 });
  }
  targets.push({ host: 'stun.cloudflare.com', port: 3478 });
  targets.push(...FALLBACK_IPV6_STUN_TARGETS.slice(0, 2));

  const task = async (): Promise<Ipv6ProbeResult> => {
    for (const target of targets) {
      const result = await probeIpv6Reachability(target.host, target.port, {
        retryDelaysMs: DOCTOR_STUN_RETRY_DELAYS_MS,
      });
      if (result.status !== 'none') {
        return {
          status: result.status,
          ...(result.rttMs !== undefined ? { rttMs: result.rttMs } : {}),
          timedOut: false,
        };
      }
    }
    return { status: 'none', timedOut: false };
  };

  return withTimeout(task(), input.timeoutMs, () => ({ status: 'none', timedOut: true }));
}

function probeUdpGatewayPacket(
  gateway: string,
  port: number,
  payload: Buffer,
  validate: (msg: Buffer) => boolean,
  timeoutMs: number,
): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false;
    let socket: dgram.Socket | null = null;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (socket) {
        try {
          socket.close();
        } catch {
          // Socket may already be closed after an error or timeout.
        }
      }
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    timer.unref?.();
    try {
      socket = dgram.createSocket('udp4');
      socket.once('error', () => finish(false));
      socket.on('message', (msg) => {
        if (validate(msg)) finish(true);
      });
      socket.connect(port, gateway, () => {
        socket?.send(payload, (error) => {
          if (error) finish(false);
        });
      });
    } catch {
      // UDP probe socket creation/connect errors simply mean the protocol is unavailable.
      finish(false);
    }
  });
}

function probePcpAnnounce(
  gateway: string,
  localIp: string | null,
  timeoutMs: number,
): Promise<boolean> {
  const req = Buffer.alloc(PCP_HEADER_BYTES);
  req[0] = PCP_VERSION;
  req[1] = PCP_OPCODE_ANNOUNCE;
  req[18] = 0xff;
  req[19] = 0xff;
  if (localIp && net.isIP(localIp) === 4) {
    const octets = localIp.split('.').map(Number);
    req[20] = octets[0];
    req[21] = octets[1];
    req[22] = octets[2];
    req[23] = octets[3];
  }
  return probeUdpGatewayPacket(
    gateway,
    PMP_PCP_DEFAULT_PORT,
    req,
    (msg) =>
      msg.length >= PCP_HEADER_BYTES &&
      msg[0] === PCP_VERSION &&
      msg[1] === (PCP_RESPONSE_BIT | PCP_OPCODE_ANNOUNCE) &&
      msg[3] === 0,
    timeoutMs,
  );
}

function probeNatPmpExternalAddress(gateway: string, timeoutMs: number): Promise<boolean> {
  const req = Buffer.from([NAT_PMP_VERSION, NAT_PMP_OPCODE_ADDR]);
  return probeUdpGatewayPacket(
    gateway,
    PMP_PCP_DEFAULT_PORT,
    req,
    (msg) =>
      msg.length >= NAT_PMP_ADDR_RESPONSE_BYTES &&
      msg[0] === NAT_PMP_VERSION &&
      msg[1] === NAT_PMP_RESPONSE_OFFSET + NAT_PMP_OPCODE_ADDR &&
      msg.readUInt16BE(2) === 0,
    timeoutMs,
  );
}

/** Read-only bounded detection of default gateway + PCP / NAT-PMP / UPnP IGD support. */
export async function runBoundedGatewayProbe(
  input: GatewayProbeInput,
): Promise<GatewayProbeResult> {
  const fallback: GatewayProbeResult = {
    gateway: null,
    pcpAvailable: false,
    natPmpAvailable: false,
    upnpAvailable: false,
    timedOut: true,
  };

  const task = async (): Promise<GatewayProbeResult> => {
    const gateway = await detectDefaultGateway({ interfaces: input.interfaces });
    const cleanIfaces = collectHostInterfaces({
      interfaces: input.interfaces,
      includeIpv6: false,
    });
    const localIp = cleanIfaces.lan[0]?.address ?? cleanIfaces.publicIpv4[0]?.address ?? null;
    const pmpTimeout = Math.min(DOCTOR_PMP_TIMEOUT_MS, Math.max(100, input.timeoutMs - 100));
    const upnpTimeout = Math.min(DOCTOR_UPNP_TIMEOUT_MS, Math.max(200, input.timeoutMs - 100));

    const [pcpAvailable, natPmpAvailable, upnpService] = await Promise.all([
      gateway ? probePcpAnnounce(gateway, localIp, pmpTimeout) : Promise.resolve(false),
      gateway ? probeNatPmpExternalAddress(gateway, pmpTimeout) : Promise.resolve(false),
      discoverUpnpIgdService({
        timeoutMs: upnpTimeout,
        settleMs: DOCTOR_UPNP_SETTLE_MS,
        httpTimeoutMs: upnpTimeout,
      }).catch(() => null),
    ]);

    return {
      gateway,
      pcpAvailable,
      natPmpAvailable,
      upnpAvailable: Boolean(upnpService),
      ...(upnpService ? { upnpServiceType: upnpService.serviceType } : {}),
      timedOut: false,
    };
  };

  return withTimeout(task(), input.timeoutMs, () => fallback);
}
