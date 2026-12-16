// Pure-Node dual-stack RFC 5389 + RFC 5780 STUN NAT classifier.
// Re-exports STUN probing, IPv6 reachability, wire helpers, and the AutoNAT v2
// probe responder so callers have a single import point.

import type dgram from 'node:dgram';
import { collectHostInterfaces } from './interface-filter.js';
import {
  DEFAULT_STUN_RETRY_DELAYS_MS,
  bindEphemeralUdpSocket,
  closeSocketQuietly,
  sendStunRequest,
} from './stun-transport.js';
import type { StunAddress } from './stun-wire.js';

const MAX_SEQUENTIAL_PORT_STRIDE = 64;
const MAX_NOISY_SEQUENTIAL_SPAN = 256;

export type { ProbeResponder, ProbeResponderOptions } from './probe-responder.js';
export { createProbeResponder } from './probe-responder.js';
export type { ProbedStunServer } from './stun-transport.js';
export {
  probeFastestStunServers,
  probeIpv6Reachability,
  probePreferredLocalSource,
  selectDirectStunServers,
} from './stun-transport.js';
export { decodeProbeAck, encodeProbeRequest } from './stun-wire.js';

type NatType =
  | 'open'
  | 'full_cone'
  | 'address_restricted'
  | 'port_restricted'
  | 'symmetric_sequential'
  | 'symmetric_random'
  | 'udp_blocked'
  | 'unknown';

interface StunServerTarget {
  host?: string;
  ip: string;
  port: number;
}

export interface ClassifyNatOptions {
  primaryStun: StunServerTarget;
  altPortStun?: StunServerTarget;
  companionStun?: StunServerTarget;
  localSocket?: dgram.Socket;
  localPublicIps?: readonly string[];
  timeoutMs?: number;
  retryDelaysMs?: readonly number[];
}

interface NatMappingSample {
  targetIp: string;
  targetPort: number;
  mappedIp: string;
  mappedPort: number;
}

export interface NatClassificationResult {
  natType: NatType;
  mappedIp?: string;
  mappedPort?: number;
  portStride?: number;
  samples: NatMappingSample[];
  filtering: 'open' | 'address_restricted' | 'port_restricted' | 'unknown';
  mapping: 'endpoint_independent' | 'address_or_port_dependent' | 'unknown';
  otherAddress?: StunAddress;
}

function computeRetryDelays(options: {
  timeoutMs?: number;
  retryDelaysMs?: readonly number[];
}): number[] {
  if (options.retryDelaysMs && options.retryDelaysMs.length > 0) {
    return [...options.retryDelaysMs];
  }
  if (options.timeoutMs !== undefined) {
    const total = Math.max(80, options.timeoutMs);
    const first = Math.max(40, Math.floor(total / 3));
    return [first, Math.max(40, total - first)];
  }
  return [...DEFAULT_STUN_RETRY_DELAYS_MS];
}

function analyzeSymmetricStride(
  samples: readonly NatMappingSample[],
): { sequential: true; stride: number } | { sequential: false } {
  const firstIp = samples[0].mappedIp;
  if (samples.some((s) => s.mappedIp !== firstIp)) {
    return { sequential: false };
  }

  const deltas: number[] = [];
  for (let i = 1; i < samples.length; i += 1) {
    const delta = samples[i].mappedPort - samples[i - 1].mappedPort;
    // Address-dependent NAT reuses the same mapping for the same destination IP on a different port.
    if (delta === 0 && samples[i].targetIp === samples[i - 1].targetIp) continue;
    deltas.push(delta);
  }
  if (deltas.length === 0) return { sequential: false };

  const stride = deltas[0];
  if (stride === 0 || Math.abs(stride) > MAX_SEQUENTIAL_PORT_STRIDE) {
    return { sequential: false };
  }
  if (deltas.every((d) => d === stride)) {
    return { sequential: true, stride };
  }
  // Carrier CGNATs allocate sequentially across concurrent subscribers, causing
  // noisy same-sign deltas (e.g. +1, +9 or +2, +16) within a tight port window.
  const sign = Math.sign(stride);
  const allMonotonicBounded = deltas.every(
    (d) => Math.sign(d) === sign && Math.abs(d) >= 1 && Math.abs(d) <= MAX_SEQUENTIAL_PORT_STRIDE,
  );
  const ports = samples.map((s) => s.mappedPort);
  const span = Math.max(...ports) - Math.min(...ports);
  if (allMonotonicBounded && span <= MAX_NOISY_SEQUENTIAL_SPAN) {
    const minStep = Math.min(...deltas.map((d) => Math.abs(d)));
    return { sequential: true, stride: minStep * sign };
  }
  return { sequential: false };
}

/**
 * Classify host IPv4 NAT mapping & filtering behavior from one local UDP socket
 * using RFC 5389 multi-destination probing + RFC 5780 CHANGE-REQUEST.
 */
export async function classifyNatBehavior(
  options: ClassifyNatOptions,
): Promise<NatClassificationResult> {
  const retryDelaysMs = computeRetryDelays(options);
  const ownsSocket = !options.localSocket;
  const socket = options.localSocket ?? (await bindEphemeralUdpSocket('udp4'));

  try {
    const localPort = socket.address().port;
    const primaryRes = await sendStunRequest(
      socket,
      options.primaryStun.ip,
      options.primaryStun.port,
      { retryDelaysMs },
    );
    if (primaryRes?.response.type !== 'success' || !primaryRes.response.mappedAddress) {
      return {
        natType: 'udp_blocked',
        samples: [],
        filtering: 'unknown',
        mapping: 'unknown',
      };
    }

    const mapped1 = primaryRes.response.mappedAddress;
    const otherAddress = primaryRes.response.otherAddress;
    const samples: NatMappingSample[] = [
      {
        targetIp: options.primaryStun.ip,
        targetPort: options.primaryStun.port,
        mappedIp: mapped1.ip,
        mappedPort: mapped1.port,
      },
    ];

    const extraTargets: StunServerTarget[] = [];
    const seenTargets = new Set<string>([`${options.primaryStun.ip}:${options.primaryStun.port}`]);
    const pushTarget = (target: StunServerTarget | undefined) => {
      if (!target) return;
      const key = `${target.ip}:${target.port}`;
      if (seenTargets.has(key)) return;
      seenTargets.add(key);
      extraTargets.push(target);
    };

    if (options.altPortStun) {
      pushTarget(options.altPortStun);
    } else if (otherAddress && otherAddress.port !== options.primaryStun.port) {
      pushTarget({ ip: options.primaryStun.ip, port: otherAddress.port });
    }
    pushTarget(options.companionStun);
    if (otherAddress && otherAddress.ip !== options.primaryStun.ip) {
      pushTarget({ ip: otherAddress.ip, port: otherAddress.port });
    }

    // Probe mapping targets sequentially so port-incrementing NATs allocate deterministically.
    for (const target of extraTargets) {
      const res = await sendStunRequest(socket, target.ip, target.port, { retryDelaysMs });
      if (res && res.response.type === 'success' && res.response.mappedAddress) {
        samples.push({
          targetIp: target.ip,
          targetPort: target.port,
          mappedIp: res.response.mappedAddress.ip,
          mappedPort: res.response.mappedAddress.port,
        });
      }
    }

    const mappingChanged = samples.some(
      (s) => s.mappedIp !== mapped1.ip || s.mappedPort !== mapped1.port,
    );
    if (mappingChanged) {
      const strideInfo = analyzeSymmetricStride(samples);
      return {
        natType: strideInfo.sequential ? 'symmetric_sequential' : 'symmetric_random',
        mappedIp: mapped1.ip,
        mappedPort: mapped1.port,
        ...(strideInfo.sequential ? { portStride: strideInfo.stride } : {}),
        samples,
        filtering: 'unknown',
        mapping: 'address_or_port_dependent',
        otherAddress,
      };
    }

    const eimProven = samples.length >= 2;
    const mapping = eimProven ? 'endpoint_independent' : 'unknown';
    const localPublicIps =
      options.localPublicIps ??
      collectHostInterfaces({ includeIpv6: false }).publicIpv4.map((entry) => entry.address);
    const hasLocalPublicMatch = localPublicIps.includes(mapped1.ip) && localPort === mapped1.port;

    let changeIpRejectedByFirewall = false;
    // RFC 5780 §4.4: run filtering tests from a fresh local socket when earlier
    // mapping probes contacted alternate ports/IPs on `socket`, so those probes
    // cannot pre-open a NAT3 pinhole and misclassify Port-Restricted as Cone.
    const needsFreshFilterSocket = ownsSocket && extraTargets.length > 0;
    const filterSocket = needsFreshFilterSocket ? await bindEphemeralUdpSocket('udp4') : socket;
    try {
      let filterReady = true;
      if (needsFreshFilterSocket) {
        const primeRes = await sendStunRequest(
          filterSocket,
          options.primaryStun.ip,
          options.primaryStun.port,
          { retryDelaysMs },
        );
        filterReady = primeRes?.response.type === 'success';
      }

      if (filterReady && otherAddress) {
        const changeBoth = await sendStunRequest(
          filterSocket,
          options.primaryStun.ip,
          options.primaryStun.port,
          { changeIp: true, changePort: true, retryDelaysMs },
        );
        const validChangeBoth =
          changeBoth?.response.type === 'success' &&
          (changeBoth.fromIp !== options.primaryStun.ip ||
            (otherAddress.ip === options.primaryStun.ip &&
              changeBoth.fromPort !== options.primaryStun.port));
        if (validChangeBoth) {
          return {
            natType: hasLocalPublicMatch ? 'open' : 'full_cone',
            mappedIp: mapped1.ip,
            mappedPort: mapped1.port,
            samples,
            filtering: 'open',
            mapping,
            otherAddress,
          };
        }
        if (!changeBoth) {
          changeIpRejectedByFirewall = true;
        }
      }

      const changePort = filterReady
        ? await sendStunRequest(filterSocket, options.primaryStun.ip, options.primaryStun.port, {
            changePort: true,
            retryDelaysMs,
          })
        : null;

      // RFC 5780: a reply from the SAME port means the server ignored CHANGE-REQUEST.
      if (
        changePort?.response.type === 'success' &&
        changePort.fromPort !== options.primaryStun.port
      ) {
        const isOpen = hasLocalPublicMatch && !changeIpRejectedByFirewall;
        return {
          natType: isOpen ? 'open' : eimProven ? 'address_restricted' : 'unknown',
          mappedIp: mapped1.ip,
          mappedPort: mapped1.port,
          samples,
          filtering: isOpen ? 'open' : 'address_restricted',
          mapping,
          otherAddress,
        };
      }

      const changePortIgnored =
        changePort?.response.type === 'success' && changePort.fromPort === options.primaryStun.port;
      if (changePort?.response.type === 'error' || changePortIgnored) {
        return {
          natType:
            hasLocalPublicMatch && eimProven ? 'open' : eimProven ? 'port_restricted' : 'unknown',
          mappedIp: mapped1.ip,
          mappedPort: mapped1.port,
          samples,
          filtering: 'unknown',
          mapping,
          otherAddress,
        };
      }
    } finally {
      if (needsFreshFilterSocket) closeSocketQuietly(filterSocket);
    }

    return {
      natType: eimProven ? 'port_restricted' : 'unknown',
      mappedIp: mapped1.ip,
      mappedPort: mapped1.port,
      samples,
      filtering: 'port_restricted',
      mapping,
      otherAddress,
    };
  } finally {
    if (ownsSocket) closeSocketQuietly(socket);
  }
}
