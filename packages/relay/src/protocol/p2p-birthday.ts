// Birthday-paradox IPv4 NAT traversal signaling types, sanitizers, and compact
// WebRTC DataChannel SDP builders (browser-safe, no Node APIs).
//
// Used when a Cone-NAT host (NAT2/NAT3) connects to a Symmetric-Random NAT4
// browser over IPv4 without external VPNs: the browser opens K lightweight
// ICE-only PeerConnections targeting the host's single STUN-mapped UDP socket
// while the host sprays paced NAT3 pinholes across the browser's ephemeral
// port space. As soon as one collision lands, the host bridges that socket
// directly to a single local WebRTC endpoint and closes the losing probes.

import {
  type BlockedIpOptions,
  getIpFamily,
  isBlockedCandidateIp,
  normalizeHostLiteral,
} from './p2p-ip.js';

export const P2P_BIRTHDAY_MAX_PEERS = 128;
export const P2P_BIRTHDAY_MAX_OBSERVED_PORTS = 16;

const UFRAG_PATTERN = /^[A-Za-z0-9+/]{4,32}$/;
const PWD_PATTERN = /^[A-Za-z0-9+/]{22,128}$/;
const FINGERPRINT_PATTERN = /^([0-9A-Fa-f]{2}:){31}[0-9A-Fa-f]{2}$/;
const MID_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;
const DEFAULT_SCTP_PORT = 5_000;
const DEFAULT_MAX_MESSAGE_SIZE = 262_144;
const MIN_MAX_MESSAGE_SIZE = 1_024;
const MAX_MAX_MESSAGE_SIZE = 16 * 1024 * 1024;

export type BirthdayDtlsSetup = 'actpass' | 'active' | 'passive';

export interface BirthdayPeerCredentials {
  ufrag: string;
  pwd: string;
}

export interface BirthdayHostReadySignal {
  kind: 'birthday_host_ready';
  hostIp: string;
  hostPort: number;
  ufrag: string;
  pwd: string;
  fingerprint: string;
}

export interface BirthdayOffersSignal {
  kind: 'birthday_offers';
  clientIp: string;
  observedPorts?: number[];
  fingerprint: string;
  setup?: BirthdayDtlsSetup;
  mid?: string;
  sctpPort?: number;
  maxMessageSize?: number;
  peers: BirthdayPeerCredentials[];
}

export interface BirthdayWinnerSignal {
  kind: 'birthday_winner';
  ufrag: string;
}

export type P2pBirthdaySignalPayload =
  | BirthdayHostReadySignal
  | BirthdayOffersSignal
  | BirthdayWinnerSignal;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isValidPort(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 65_535;
}

function sanitizeIpv4Literal(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const normalized = normalizeHostLiteral(value);
  return getIpFamily(normalized) === 'ipv4' ? normalized : null;
}

function sanitizeFingerprint(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return FINGERPRINT_PATTERN.test(trimmed) ? trimmed.toUpperCase() : null;
}

function sanitizeSetup(value: unknown): BirthdayDtlsSetup | undefined {
  return value === 'actpass' || value === 'active' || value === 'passive' ? value : undefined;
}

export function sanitizeBirthdaySignal(value: unknown): P2pBirthdaySignalPayload | null {
  if (!isRecord(value)) return null;

  if (value.kind === 'birthday_host_ready') {
    const hostIp = sanitizeIpv4Literal(value.hostIp);
    const fingerprint = sanitizeFingerprint(value.fingerprint);
    if (
      !hostIp ||
      !isValidPort(value.hostPort) ||
      typeof value.ufrag !== 'string' ||
      !UFRAG_PATTERN.test(value.ufrag) ||
      typeof value.pwd !== 'string' ||
      !PWD_PATTERN.test(value.pwd) ||
      !fingerprint
    ) {
      return null;
    }
    return {
      kind: 'birthday_host_ready',
      hostIp,
      hostPort: value.hostPort,
      ufrag: value.ufrag,
      pwd: value.pwd,
      fingerprint,
    };
  }

  if (value.kind === 'birthday_offers') {
    const clientIp = sanitizeIpv4Literal(value.clientIp);
    const fingerprint = sanitizeFingerprint(value.fingerprint);
    if (!clientIp || !fingerprint || !Array.isArray(value.peers) || value.peers.length === 0) {
      return null;
    }

    const peers: BirthdayPeerCredentials[] = [];
    const seenUfrags = new Set<string>();
    for (const raw of value.peers) {
      if (peers.length >= P2P_BIRTHDAY_MAX_PEERS) break;
      if (!isRecord(raw)) continue;
      if (
        typeof raw.ufrag !== 'string' ||
        !UFRAG_PATTERN.test(raw.ufrag) ||
        typeof raw.pwd !== 'string' ||
        !PWD_PATTERN.test(raw.pwd) ||
        seenUfrags.has(raw.ufrag)
      ) {
        continue;
      }
      seenUfrags.add(raw.ufrag);
      peers.push({ ufrag: raw.ufrag, pwd: raw.pwd });
    }
    if (peers.length === 0) return null;

    const observedPorts: number[] = [];
    if (Array.isArray(value.observedPorts)) {
      const seenPorts = new Set<number>();
      for (const rawPort of value.observedPorts) {
        if (observedPorts.length >= P2P_BIRTHDAY_MAX_OBSERVED_PORTS) break;
        if (!isValidPort(rawPort) || seenPorts.has(rawPort)) continue;
        seenPorts.add(rawPort);
        observedPorts.push(rawPort);
      }
    }

    const setup = sanitizeSetup(value.setup);
    const mid =
      typeof value.mid === 'string' && MID_PATTERN.test(value.mid) ? value.mid : undefined;
    const sctpPort = isValidPort(value.sctpPort) ? value.sctpPort : undefined;
    const maxMessageSize =
      typeof value.maxMessageSize === 'number' &&
      Number.isInteger(value.maxMessageSize) &&
      value.maxMessageSize >= MIN_MAX_MESSAGE_SIZE &&
      value.maxMessageSize <= MAX_MAX_MESSAGE_SIZE
        ? value.maxMessageSize
        : undefined;

    return {
      kind: 'birthday_offers',
      clientIp,
      ...(observedPorts.length > 0 ? { observedPorts } : {}),
      fingerprint,
      ...(setup ? { setup } : {}),
      ...(mid ? { mid } : {}),
      ...(sctpPort !== undefined ? { sctpPort } : {}),
      ...(maxMessageSize !== undefined ? { maxMessageSize } : {}),
      peers,
    };
  }

  if (value.kind === 'birthday_winner') {
    if (typeof value.ufrag !== 'string' || !UFRAG_PATTERN.test(value.ufrag)) return null;
    return { kind: 'birthday_winner', ufrag: value.ufrag };
  }

  return null;
}

/** Reject loopback/private/Fake-IP endpoints inside birthday signaling to prevent SSRF/abuse. */
export function isBirthdaySignalIpAllowed(
  signal: { kind: string; hostIp?: string; clientIp?: string },
  options: Pick<BlockedIpOptions, 'allowLoopback'> = {},
): boolean {
  if (signal.kind === 'birthday_host_ready') {
    return (
      typeof signal.hostIp === 'string' &&
      !isBlockedCandidateIp(signal.hostIp, {
        allowLoopback: options.allowLoopback,
        allowMdns: false,
      })
    );
  }
  if (signal.kind === 'birthday_offers') {
    return (
      typeof signal.clientIp === 'string' &&
      !isBlockedCandidateIp(signal.clientIp, {
        allowLoopback: options.allowLoopback,
        allowMdns: false,
      })
    );
  }
  return true;
}

/** Reconstruct a minimal RFC-compliant DataChannel SDP offer for the winning birthday probe. */
export function buildBirthdayOfferSdp(params: {
  ufrag: string;
  pwd: string;
  fingerprint: string;
  setup?: BirthdayDtlsSetup;
  mid?: string;
  sctpPort?: number;
  maxMessageSize?: number;
}): string {
  const mid = params.mid || '0';
  const setup = params.setup || 'actpass';
  const sctpPort = params.sctpPort ?? DEFAULT_SCTP_PORT;
  const maxMessageSize = params.maxMessageSize ?? DEFAULT_MAX_MESSAGE_SIZE;
  return [
    'v=0',
    'o=- 1 2 IN IP4 127.0.0.1',
    's=-',
    't=0 0',
    `a=group:BUNDLE ${mid}`,
    'a=msid-semantic: WMS',
    'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
    'c=IN IP4 0.0.0.0',
    `a=ice-ufrag:${params.ufrag}`,
    `a=ice-pwd:${params.pwd}`,
    'a=ice-options:trickle',
    `a=fingerprint:sha-256 ${params.fingerprint}`,
    `a=setup:${setup}`,
    `a=mid:${mid}`,
    `a=sctp-port:${sctpPort}`,
    `a=max-message-size:${maxMessageSize}`,
    '',
  ].join('\r\n');
}

/** Build the synthetic DataChannel SDP answer pointing every browser probe PC at the host socket. */
export function buildBirthdayAnswerSdp(params: {
  hostIp: string;
  hostPort: number;
  ufrag: string;
  pwd: string;
  fingerprint: string;
  mid?: string;
  sctpPort?: number;
  maxMessageSize?: number;
}): string {
  const mid = params.mid || '0';
  const sctpPort = params.sctpPort ?? DEFAULT_SCTP_PORT;
  const maxMessageSize = params.maxMessageSize ?? DEFAULT_MAX_MESSAGE_SIZE;
  return [
    'v=0',
    'o=- 1 2 IN IP4 127.0.0.1',
    's=-',
    't=0 0',
    `a=group:BUNDLE ${mid}`,
    'a=msid-semantic: WMS',
    'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
    'c=IN IP4 0.0.0.0',
    `a=ice-ufrag:${params.ufrag}`,
    `a=ice-pwd:${params.pwd}`,
    'a=ice-options:trickle',
    `a=fingerprint:sha-256 ${params.fingerprint}`,
    // werift answerer takes the DTLS client (active) role against an actpass offer.
    'a=setup:active',
    `a=mid:${mid}`,
    `a=sctp-port:${sctpPort}`,
    `a=max-message-size:${maxMessageSize}`,
    `a=candidate:bday1 1 udp 2122260223 ${params.hostIp} ${params.hostPort} typ srflx raddr 0.0.0.0 rport 0`,
    'a=end-of-candidates',
    '',
  ].join('\r\n');
}
