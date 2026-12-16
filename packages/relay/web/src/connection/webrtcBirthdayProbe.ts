// Probe-pool & STUN IPv4 discovery helpers for browser-side Birthday Paradox
// IPv4 hole punching.

import {
  type BirthdayDtlsSetup,
  type IceServerConfig,
  P2P_BIRTHDAY_MAX_OBSERVED_PORTS,
  P2P_BIRTHDAY_MAX_PEERS,
  P2P_DC_LABEL,
  getIpFamily,
  isBlockedCandidateIp,
} from '@protocol/p2p';
import type { BrowserRtcPeerConnectionCtor } from './webrtcDial';

const PROBE_CREATE_BATCH_SIZE = 16;
const STUN_DISCOVERY_MAX_MS = 900;
const STUN_DISCOVERY_FIRST_SETTLE_MS = 320;
const STUN_DISCOVERY_SETTLE_MS = 120;
const MAX_LOCAL_PORTS_PER_PROBE = 2;
const SRFLX_UDP_RE = /^candidate:\S+\s+1\s+udp\s+\d+\s+(\S+)\s+(\d+)\s+typ\s+srflx\b/i;
const HOST_UDP_RE = /^candidate:\S+\s+1\s+udp\s+\d+\s+\S+\s+(\d+)\s+typ\s+host\b/i;

export interface BirthdayProbeEntry {
  pc: RTCPeerConnection;
  dc: RTCDataChannel;
  ufrag: string;
  pwd: string;
  localPorts: number[];
}

export interface ParsedOfferMeta {
  fingerprint: string;
  setup: BirthdayDtlsSetup;
  mid: string;
  sctpPort: number;
  maxMessageSize: number;
}

export function closePcQuietly(pc: RTCPeerConnection, dc?: RTCDataChannel | null): void {
  if (dc) {
    dc.onopen = dc.onmessage = dc.onbufferedamountlow = dc.onclose = dc.onerror = null;
    try {
      dc.close();
    } catch {
      // DataChannel already closed.
    }
  }
  pc.onicecandidate =
    pc.onicegatheringstatechange =
    pc.oniceconnectionstatechange =
    pc.onconnectionstatechange =
      null;
  try {
    pc.close();
  } catch {
    // PeerConnection already closed.
  }
}

function parseOfferMeta(sdp: string): ParsedOfferMeta | null {
  const fp = /a=fingerprint:sha-256\s+([0-9A-Fa-f:]+)/i.exec(sdp)?.[1];
  if (!fp) return null;
  const rawSetup = /a=setup:(actpass|active|passive)\b/i.exec(sdp)?.[1]?.toLowerCase();
  const setup: BirthdayDtlsSetup =
    rawSetup === 'active' || rawSetup === 'passive' ? rawSetup : 'actpass';
  const mid = /a=mid:(\S+)/.exec(sdp)?.[1] ?? '0';
  const sctpPort = Number.parseInt(/a=sctp-port:(\d+)/.exec(sdp)?.[1] ?? '5000', 10);
  const maxMessageSize = Number.parseInt(/a=max-message-size:(\d+)/.exec(sdp)?.[1] ?? '262144', 10);
  return {
    fingerprint: fp.toUpperCase(),
    setup,
    mid,
    sctpPort: Number.isInteger(sctpPort) && sctpPort > 0 ? sctpPort : 5_000,
    maxMessageSize:
      Number.isInteger(maxMessageSize) && maxMessageSize >= 1_024 ? maxMessageSize : 262_144,
  };
}

export async function discoverBrowserDirectIpv4(params: {
  ctor: BrowserRtcPeerConnectionCtor;
  iceServers: IceServerConfig[];
  isClosed: () => boolean;
  onProbeCreated: (pc: RTCPeerConnection) => void;
  onProbeClosed: (pc: RTCPeerConnection) => void;
  onRawCandidate: () => void;
}): Promise<{ clientIp: string; observedPorts: number[] } | null> {
  let pc: RTCPeerConnection;
  try {
    pc = new params.ctor({ iceServers: params.iceServers });
  } catch {
    return null;
  }
  params.onProbeCreated(pc);

  return new Promise((resolve) => {
    let finished = false;
    let firstIp: string | null = null;
    const ports: number[] = [];
    let settleTimer: ReturnType<typeof setTimeout> | null = null;

    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(hardTimer);
      if (settleTimer) clearTimeout(settleTimer);
      closePcQuietly(pc);
      params.onProbeClosed(pc);
      resolve(firstIp ? { clientIp: firstIp, observedPorts: ports } : null);
    };

    const hardTimer = setTimeout(finish, STUN_DISCOVERY_MAX_MS);

    pc.onicecandidate = (ev) => {
      if (finished || params.isClosed()) return;
      const line = ev.candidate?.candidate;
      if (!line) {
        finish();
        return;
      }
      params.onRawCandidate();
      const m = SRFLX_UDP_RE.exec(line.trim());
      if (!m) return;
      const ip = m[1];
      const port = Number.parseInt(m[2], 10);
      if (
        getIpFamily(ip) !== 'ipv4' ||
        isBlockedCandidateIp(ip, { allowMdns: false }) ||
        !Number.isInteger(port) ||
        port < 1 ||
        port > 65_535
      ) {
        return;
      }
      if (!firstIp) firstIp = ip;
      if (ip !== firstIp) return;
      if (!ports.includes(port) && ports.length < P2P_BIRTHDAY_MAX_OBSERVED_PORTS) {
        ports.push(port);
      }
      if (ports.length >= 2) {
        if (settleTimer) clearTimeout(settleTimer);
        settleTimer = setTimeout(finish, STUN_DISCOVERY_SETTLE_MS);
      } else if (!settleTimer) {
        settleTimer = setTimeout(finish, STUN_DISCOVERY_FIRST_SETTLE_MS);
      }
    };

    pc.onicegatheringstatechange = () => {
      if (pc.iceGatheringState === 'complete') finish();
    };

    try {
      pc.createDataChannel('herdr-probe', { ordered: true });
      void pc
        .createOffer()
        .then((offer) =>
          finished || params.isClosed() ? undefined : pc.setLocalDescription(offer),
        )
        .catch(finish);
    } catch {
      finish();
    }
  });
}

export async function createBirthdayProbePool(params: {
  ctor: BrowserRtcPeerConnectionCtor;
  probeCount: number;
  sniperProbeCount?: number;
  isClosed: () => boolean;
  onEntryOpen: (entry: BirthdayProbeEntry) => void;
}): Promise<{ probes: BirthdayProbeEntry[]; meta: ParsedOfferMeta } | null> {
  let cert: RTCCertificate | undefined;
  try {
    const gen = (
      params.ctor as unknown as {
        generateCertificate?: (algo: EcKeyGenParams) => Promise<RTCCertificate>;
      }
    ).generateCertificate;
    if (typeof gen === 'function') {
      cert = await gen.call(params.ctor, { name: 'ECDSA', namedCurve: 'P-256' });
    }
  } catch {
    // Fallback to default browser-generated certificate when generateCertificate is unavailable.
  }
  if (params.isClosed()) return null;

  const targetCount = Math.max(1, Math.min(params.probeCount, P2P_BIRTHDAY_MAX_PEERS));
  const sniperCount = Math.max(0, Math.min(params.sniperProbeCount ?? 0, targetCount));
  const probes: BirthdayProbeEntry[] = [];
  let meta: ParsedOfferMeta | null = null;
  const config: RTCConfiguration = cert
    ? { iceServers: [], certificates: [cert] }
    : { iceServers: [] };

  const initOne = async (pc: RTCPeerConnection, dc: RTCDataChannel, captureLocalPort: boolean) => {
    const localPorts: number[] = [];
    if (captureLocalPort) {
      // Capture each Wave-0 probe's exact local UDP port (exposed even with mDNS).
      // Port-preserving corporate NAT4 firewalls map these exact ports 1:1, letting
      // the host hit Wave 0 in ~12 packets without triggering UDP scan IPS bans.
      pc.onicecandidate = (ev) => {
        const line = ev.candidate?.candidate;
        if (!line || localPorts.length >= MAX_LOCAL_PORTS_PER_PROBE) return;
        const m = HOST_UDP_RE.exec(line.trim());
        if (!m) return;
        const port = Number.parseInt(m[1], 10);
        if (port >= 1_024 && port <= 65_535 && !localPorts.includes(port)) {
          localPorts.push(port);
        }
      };
    }
    try {
      const offer = await pc.createOffer();
      if (params.isClosed()) return closePcQuietly(pc, dc);
      await pc.setLocalDescription(offer);
      if (params.isClosed()) return closePcQuietly(pc, dc);
      const sdp = pc.localDescription?.sdp || offer.sdp || '';
      const ufrag = /a=ice-ufrag:(\S+)/.exec(sdp)?.[1];
      const pwd = /a=ice-pwd:(\S+)/.exec(sdp)?.[1];
      const parsed = parseOfferMeta(sdp);
      if (!ufrag || !pwd || !parsed) return closePcQuietly(pc, dc);
      if (!meta) meta = parsed;
      if (parsed.fingerprint !== meta.fingerprint) return closePcQuietly(pc, dc);
      const entry: BirthdayProbeEntry = { pc, dc, ufrag, pwd, localPorts };
      dc.onopen = () => {
        if (!params.isClosed()) params.onEntryOpen(entry);
      };
      probes.push(entry);
    } catch {
      closePcQuietly(pc, dc);
    }
  };

  for (let base = 0; base < targetCount && !params.isClosed(); base += PROBE_CREATE_BATCH_SIZE) {
    const batchEnd = Math.min(base + PROBE_CREATE_BATCH_SIZE, targetCount);
    let quotaHit = false;
    const tasks: Array<Promise<void>> = [];
    for (let i = base; i < batchEnd; i += 1) {
      try {
        const pc = new params.ctor(config);
        const dc = pc.createDataChannel(P2P_DC_LABEL, { ordered: true });
        dc.binaryType = 'arraybuffer';
        tasks.push(initOne(pc, dc, i < sniperCount));
      } catch {
        quotaHit = true;
        break;
      }
    }
    await Promise.all(tasks);
    if (quotaHit) break;
  }

  if (params.isClosed() || !meta || probes.length === 0) {
    for (const entry of probes) closePcQuietly(entry.pc, entry.dc);
    return null;
  }
  return { probes, meta };
}

/** Merge Wave-0 local UDP ports (primary adapter first) with STUN srflx ports. */
export function collectPriorityObservedPorts(
  probes: readonly BirthdayProbeEntry[],
  stunObservedPorts: readonly number[],
  sniperProbeCount: number,
): number[] {
  const result: number[] = [];
  const push = (port: number) => {
    if (result.length >= P2P_BIRTHDAY_MAX_OBSERVED_PORTS) return;
    if (Number.isInteger(port) && port >= 1_024 && port <= 65_535 && !result.includes(port)) {
      result.push(port);
    }
  };
  const wave0 = probes.slice(0, sniperProbeCount);
  for (let pass = 0; pass < MAX_LOCAL_PORTS_PER_PROBE; pass += 1) {
    for (const entry of wave0) {
      const port = entry.localPorts[pass];
      if (port !== undefined) push(port);
    }
  }
  for (const port of stunObservedPorts) push(port);
  return result;
}
