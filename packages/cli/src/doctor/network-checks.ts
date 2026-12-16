// Network interfaces, Fake-IP/VPN detection, STUN NAT classification, IPv6
// reachability, and UPnP/PCP/NAT-PMP gateway diagnostic checks.

import type { RelayInfoResponse } from 'herdr-remote-relay/protocol';
import type { Translate } from '../i18n/index.js';
import { inspectNetworkInterfaces } from './network-probes.js';
import { type DiagnosticCheck, type DoctorDeps, makeCheck } from './redact.js';

export async function checkNetworkChecks(
  deps: DoctorDeps,
  relayInfo: RelayInfoResponse | null,
  relayHost: string | null,
  timeouts: { natMs: number; ipv6Ms: number; gatewayMs: number },
  t: Translate,
): Promise<DiagnosticCheck[]> {
  const rawIfaces = deps.getNetworkInterfaces();
  const netInfo = inspectNetworkInterfaces(rawIfaces);
  const cleanCount =
    netInfo.interfaces.lan.length +
    netInfo.interfaces.vpn.length +
    netInfo.interfaces.ipv6.length +
    netInfo.interfaces.publicIpv4.length;
  const scopeParts = [
    netInfo.interfaces.lan.length ? `LAN:${netInfo.interfaces.lan.length}` : '',
    netInfo.interfaces.publicIpv4.length
      ? `publicIPv4:${netInfo.interfaces.publicIpv4.length}`
      : '',
    netInfo.interfaces.ipv6.length ? `IPv6:${netInfo.interfaces.ipv6.length}` : '',
    netInfo.interfaces.vpn.length ? `VPN:${netInfo.interfaces.vpn.length}` : '',
  ]
    .filter(Boolean)
    .join(', ');

  const ifaceTitle = t('doctor.check.interfaces.title');
  const ifaceDetails = {
    activeCount: cleanCount,
    interfaces: netInfo.active,
    fakeIpDetected: netInfo.fakeIpDetected,
    fakeIpEntries: netInfo.fakeIpEntries,
    proxyTunInterfaces: netInfo.proxyTunInterfaces,
    vpnDetected: netInfo.vpnDetected,
    vpnInterfaces: netInfo.vpnInterfaces,
    blockedCount: netInfo.blockedCount,
  };
  let ifaceCheck: DiagnosticCheck;
  if (cleanCount === 0) {
    ifaceCheck = makeCheck(
      'network.interfaces',
      'network',
      ifaceTitle,
      'fail',
      t('doctor.interfaces.none'),
      ifaceDetails,
      t('doctor.interfaces.noneFix'),
    );
  } else if (netInfo.fakeIpDetected) {
    const fakeList =
      netInfo.fakeIpEntries.length > 0
        ? netInfo.fakeIpEntries.map((e) => `${e.name}=${e.address}`).join(', ')
        : netInfo.proxyTunInterfaces.join(', ');
    ifaceCheck = makeCheck(
      'network.interfaces',
      'network',
      ifaceTitle,
      'warn',
      t('doctor.interfaces.fakeIp', { entries: fakeList, clean: scopeParts || String(cleanCount) }),
      ifaceDetails,
      t('doctor.interfaces.fakeIpFix'),
    );
  } else if (netInfo.vpnDetected) {
    ifaceCheck = makeCheck(
      'network.interfaces',
      'network',
      ifaceTitle,
      'ok',
      t('doctor.interfaces.okVpn', {
        count: cleanCount,
        summary: scopeParts,
        vpns: netInfo.vpnInterfaces.join(', '),
      }),
      ifaceDetails,
    );
  } else {
    ifaceCheck = makeCheck(
      'network.interfaces',
      'network',
      ifaceTitle,
      'ok',
      t('doctor.interfaces.ok', { count: cleanCount, summary: scopeParts }),
      ifaceDetails,
    );
  }

  const [nat, ipv6, gateway] = await Promise.all([
    deps.probeNat({
      relayStunHost: relayInfo?.stunPort ? relayHost : null,
      relayStunPort: relayInfo?.stunPort,
      relayStunAltPort: relayInfo?.stunAltPort,
      localPublicIps: netInfo.interfaces.publicIpv4.map((entry) => entry.address),
      timeoutMs: timeouts.natMs,
    }),
    deps.probeIpv6({
      hasGlobalIpv6: netInfo.interfaces.ipv6.length > 0,
      relayStunHost: relayInfo?.stunPort ? relayHost : null,
      relayStunPort: relayInfo?.stunPort,
      timeoutMs: timeouts.ipv6Ms,
    }),
    deps.probeGateway({ timeoutMs: timeouts.gatewayMs, interfaces: rawIfaces }),
  ]);

  const natTitle = t('doctor.check.nat.title');
  const natDetails = {
    natType: nat.natType,
    ...(nat.portStride !== undefined ? { portStride: nat.portStride } : {}),
    mapping: nat.mapping,
    filtering: nat.filtering,
    stunReachable: nat.stunReachable,
    stunServerCount: nat.stunServerCount,
    ...(nat.rttMs !== undefined ? { rttMs: nat.rttMs } : {}),
    divergentMappedIps: nat.divergentMappedIps,
    timedOut: nat.timedOut,
  };
  let natCheck: DiagnosticCheck;
  if (nat.timedOut) {
    natCheck = makeCheck(
      'network.nat',
      'network',
      natTitle,
      'warn',
      t('doctor.nat.timeout', { timeoutMs: timeouts.natMs }),
      natDetails,
      t('doctor.nat.timeoutFix'),
    );
  } else if (nat.natType === 'udp_blocked') {
    natCheck = makeCheck(
      'network.nat',
      'network',
      natTitle,
      'warn',
      t('doctor.nat.udpBlocked'),
      natDetails,
      t('doctor.nat.udpBlockedFix'),
    );
  } else if (nat.natType === 'symmetric_sequential') {
    natCheck = makeCheck(
      'network.nat',
      'network',
      natTitle,
      'warn',
      t('doctor.nat.symmetricSeq', { stride: nat.portStride ?? 0, rttMs: nat.rttMs ?? 0 }),
      natDetails,
      t('doctor.nat.symmetricSeqFix'),
    );
  } else if (nat.natType === 'symmetric_random') {
    natCheck = makeCheck(
      'network.nat',
      'network',
      natTitle,
      'warn',
      t('doctor.nat.symmetricRand', { rttMs: nat.rttMs ?? 0 }),
      natDetails,
      t('doctor.nat.symmetricRandFix'),
    );
  } else if (nat.divergentMappedIps) {
    natCheck = makeCheck(
      'network.nat',
      'network',
      natTitle,
      'warn',
      t('doctor.nat.divergent', { natType: nat.natType, rttMs: nat.rttMs ?? 0 }),
      natDetails,
      t('doctor.nat.divergentFix'),
    );
  } else {
    natCheck = makeCheck(
      'network.nat',
      'network',
      natTitle,
      nat.natType === 'unknown' ? 'warn' : 'ok',
      t('doctor.nat.ok', {
        natType: nat.natType,
        rttMs: nat.rttMs ?? 0,
        count: nat.stunServerCount,
      }),
      natDetails,
    );
  }

  const ipv6Title = t('doctor.check.ipv6.title');
  const ipv6Details = {
    hasGlobalAddress: netInfo.interfaces.ipv6.length > 0,
    addressCount: netInfo.interfaces.ipv6.length,
    status: ipv6.status,
    ...(ipv6.rttMs !== undefined ? { rttMs: ipv6.rttMs } : {}),
    timedOut: ipv6.timedOut,
  };
  let ipv6Check: DiagnosticCheck;
  if (netInfo.interfaces.ipv6.length === 0) {
    ipv6Check = makeCheck(
      'network.ipv6',
      'network',
      ipv6Title,
      'ok',
      t('doctor.ipv6.none'),
      ipv6Details,
    );
  } else if (ipv6.status === 'open') {
    ipv6Check = makeCheck(
      'network.ipv6',
      'network',
      ipv6Title,
      'ok',
      t('doctor.ipv6.open', { rttMs: ipv6.rttMs ?? 0 }),
      ipv6Details,
    );
  } else if (ipv6.status === 'firewalled') {
    ipv6Check = makeCheck(
      'network.ipv6',
      'network',
      ipv6Title,
      'warn',
      t('doctor.ipv6.firewalled', { rttMs: ipv6.rttMs ?? 0 }),
      ipv6Details,
      t('doctor.ipv6.firewalledFix'),
    );
  } else {
    ipv6Check = makeCheck(
      'network.ipv6',
      'network',
      ipv6Title,
      'warn',
      t('doctor.ipv6.unreachable'),
      ipv6Details,
      t('doctor.ipv6.unreachableFix'),
    );
  }

  const supportedProtocols = [
    gateway.pcpAvailable ? 'PCP' : '',
    gateway.natPmpAvailable ? 'NAT-PMP' : '',
    gateway.upnpAvailable ? 'UPnP IGD' : '',
  ].filter(Boolean);
  const gwTitle = t('doctor.check.gateway.title');
  const gwDetails = {
    gateway: gateway.gateway,
    pcpAvailable: gateway.pcpAvailable,
    natPmpAvailable: gateway.natPmpAvailable,
    upnpAvailable: gateway.upnpAvailable,
    ...(gateway.upnpServiceType ? { upnpServiceType: gateway.upnpServiceType } : {}),
    timedOut: gateway.timedOut,
  };
  let gatewayCheck: DiagnosticCheck;
  if (supportedProtocols.length > 0) {
    gatewayCheck = makeCheck(
      'network.gateway',
      'network',
      gwTitle,
      'ok',
      t('doctor.gateway.available', {
        gateway: gateway.gateway || t('common.unknown'),
        protocols: supportedProtocols.join(', '),
      }),
      gwDetails,
    );
  } else if (gateway.gateway) {
    const behindNat = netInfo.interfaces.publicIpv4.length === 0;
    gatewayCheck = makeCheck(
      'network.gateway',
      'network',
      gwTitle,
      behindNat ? 'warn' : 'ok',
      t('doctor.gateway.noProtocol', { gateway: gateway.gateway }),
      gwDetails,
      behindNat ? t('doctor.gateway.noProtocolFix') : undefined,
    );
  } else {
    gatewayCheck = makeCheck(
      'network.gateway',
      'network',
      gwTitle,
      'warn',
      t('doctor.gateway.none'),
      gwDetails,
    );
  }

  return [ifaceCheck, natCheck, ipv6Check, gatewayCheck];
}
