// WebRTC P2P constants, NAT/strategy/diagnostic types, and wire message schemas.
// Browser-safe (types and plain JS values only, no Node APIs) so the host
// connector, relay server, and web app share one definition.

import type { P2pBirthdaySignalPayload } from './p2p-birthday.js';

/** Ordered reliable DataChannel label negotiated between browser and host. */
export const P2P_DC_LABEL = 'herdr-p2p';
/** Application chunk size that stays below every browser/SCTP maxMessageSize. */
export const P2P_DC_CHUNK_BYTES = 16_384;
/** Low-watermark threshold for DataChannel `bufferedAmountLow` backpressure. */
export const P2P_DC_BUFFERED_LOW_BYTES = 65_536;
/** High-watermark threshold above which senders pause until drained. */
export const P2P_DC_BUFFERED_HIGH_BYTES = 524_288;
/** Covers a 3 MB base64 one-shot paste and multi-MB Kitty graphics frames. */
export const P2P_MAX_MESSAGE_BYTES = 8 * 1024 * 1024;
/** Five-byte length-prefixed frame header: 1-byte kind + 4-byte uint32 BE length. */
export const P2P_FRAME_HEADER_BYTES = 5;
/** Frames smaller than this stay uncompressed so keystrokes incur zero compression latency. */
export const P2P_COMPRESS_THRESHOLD_BYTES = 1_024;
/** Max UTF-8 byte length of the JSON metadata header inside a 0x04 binary chunk frame. */
export const P2P_BINARY_CHUNK_MAX_META_BYTES = 4_096;

export const P2P_FRAME_KIND_BINARY = 0x00;
export const P2P_FRAME_KIND_JSON = 0x01;
export const P2P_FRAME_KIND_BINARY_DEFLATE = 0x02;
export const P2P_FRAME_KIND_JSON_DEFLATE = 0x03;
export const P2P_FRAME_KIND_BINARY_CHUNK = 0x04;

export interface P2pBinaryChunkMeta {
  type: string;
  requestId: string;
  index: number;
  [key: string]: unknown;
}

/** Default ceiling for one background WebRTC ICE + DTLS negotiation attempt. */
export const P2P_ICE_TIMEOUT_MS = 15_000;
/** Extended ceiling for Birthday Paradox IPv4 multi-wave punching attempts. */
export const P2P_BIRTHDAY_ICE_TIMEOUT_MS = 25_000;
export const P2P_RETRY_INITIAL_MS = 5_000;
export const P2P_RETRY_MAX_MS = 60_000;

export const P2P_MAX_ICE_SERVERS = 8;
export const P2P_MAX_PROBE_CANDIDATES = 8;
export const P2P_MAX_SDP_BYTES = 65_536;
export const P2P_MAX_CANDIDATE_BYTES = 1_024;
export const P2P_MAX_MID_LENGTH = 64;
export const P2P_MAX_RTT_MS = 60_000;

export interface IceServerConfig {
  urls: string | string[];
  username?: string;
  credential?: string;
}

/**
 * Curated domestic dual-stack + global dual-stack companion STUN pool paired
 * with the relay's built-in RFC 5780 STUN server so NAT detection, multi-sample
 * symmetric stride analysis, and direct low-latency IPv6/IPv4 srflx gathering
 * work reliably both inside and outside mainland China (including under
 * split-tunnel / rule-mode proxies where overseas STUN would return a proxied IP).
 */
export const DEFAULT_COMPANION_STUN_SERVERS: readonly string[] = [
  'stun:stun.biliapi.net:3478',
  'stun:stun.pinduoduo.com:3478',
  'stun:stun.douyucdn.cn:18002',
  'stun:stun.cloudflare.com:3478',
  'stun:stun.nextcloud.com:443',
  'stun:stun.l.google.com:19302',
];

export const DEFAULT_ICE_SERVERS: readonly IceServerConfig[] = DEFAULT_COMPANION_STUN_SERVERS.map(
  (urls) => ({ urls }),
);

// ---------------------------------------------------------------------------
// NAT, scope, strategy, and diagnostic vocabularies
// ---------------------------------------------------------------------------

export const P2P_NAT_TYPES = [
  'open',
  'full_cone',
  'address_restricted',
  'port_restricted',
  'symmetric_sequential',
  'symmetric_random',
  'udp_blocked',
  'unknown',
] as const;

export type P2pNatType = (typeof P2P_NAT_TYPES)[number];

export const P2P_SCOPES = ['lan', 'vpn', 'ipv6', 'upnp', 'stun', 'tcp', 'turn'] as const;

export type P2pScope = (typeof P2P_SCOPES)[number];

export const P2P_PROTOCOLS = ['udp', 'tcp'] as const;
export type P2pProtocol = (typeof P2P_PROTOCOLS)[number];

export const P2P_IP_FAMILIES = ['ipv4', 'ipv6'] as const;
export type P2pIpFamily = (typeof P2P_IP_FAMILIES)[number];

export const P2P_CANDIDATE_TYPES = ['host', 'srflx', 'prflx', 'relay'] as const;
export type P2pCandidateType = (typeof P2P_CANDIDATE_TYPES)[number];

export const P2P_IPV6_STATUSES = ['open', 'firewalled', 'none'] as const;
export type P2pIpv6Status = (typeof P2P_IPV6_STATUSES)[number];

export const P2P_STRATEGIES = [
  'standard',
  'predict_browser_ports',
  'predict_host_ports',
  'birthday_punch',
  'tcp_preferred',
  'skip_hopeless',
] as const;

export type P2pStrategy = (typeof P2P_STRATEGIES)[number];

export const P2P_FALLBACK_REASONS = [
  'webrtc_unsupported',
  'webrtc_blocked',
  'dual_random_symmetric',
  'udp_blocked',
  'stun_unreachable',
  'ice_failed',
  'timeout',
  'disconnected',
  'p2p_disabled',
  'host_unavailable',
  'cutover_failed',
] as const;

export type P2pFallbackReason = (typeof P2P_FALLBACK_REASONS)[number];

/**
 * Deterministic failures where periodic background retries cannot succeed
 * without an environment change; the browser halts automatic backoff and only
 * retries on explicit user action or network/session reset.
 */
export const P2pFatalFallbackReasons: ReadonlySet<P2pFallbackReason> = new Set<P2pFallbackReason>([
  'webrtc_unsupported',
  'webrtc_blocked',
  'dual_random_symmetric',
  'udp_blocked',
  'p2p_disabled',
]);

export const P2P_STATE_MODES = ['direct', 'relay', 'negotiating'] as const;
export type P2pStateMode = (typeof P2P_STATE_MODES)[number];

export type TransportMode = 'local' | 'connecting' | 'negotiating' | 'direct' | 'relay';

// ---------------------------------------------------------------------------
// Shared payload structures
// ---------------------------------------------------------------------------

export interface P2pUpnpMapped {
  udp: boolean;
  tcp: boolean;
}

export interface P2pProbeCandidate {
  ip: string;
  port: number;
  proto: P2pProtocol;
  scope: P2pScope;
}

export interface P2pProbeResultEntry {
  ip: string;
  port: number;
  proto: P2pProtocol;
  reachable: boolean;
  observedIp?: string;
}

export interface HostP2pStatusPayload {
  ready: boolean;
  natType: P2pNatType;
  portStride?: number;
  ipv6Status?: P2pIpv6Status;
  upnpMapped?: P2pUpnpMapped;
  iceTcpEnabled?: boolean;
  /** False when the host probed the relay's advertised UDP STUN port and got no reply (e.g. behind a reverse proxy/tunnel). */
  relayStunReachable?: boolean;
  probeCandidates?: P2pProbeCandidate[];
}

export interface HostReadyP2pConfig {
  enabled: boolean;
  stunPort?: number;
  stunAltPort?: number;
  stunHost?: string;
  stunAltHost?: string;
  iceServers: IceServerConfig[];
  companionStunServers: string[];
  probeNonce?: string;
}

/** Browser-side WebRTC bootstrap sent in `ready.p2p`, `session_restarted.p2p`, and `p2p_retry_ready`. */
export interface P2pBootstrapConfig {
  enabled: boolean;
  attemptId: string;
  sessionId: string;
  token: string;
  iceServers: IceServerConfig[];
  startDelayMs?: number;
  strategy: P2pStrategy;
  hostNatType?: P2pNatType;
  /** Terminal I/O always starts on WSS immediately; P2P upgrades in the background. */
  relayFirst: true;
}

/** Host-side WebRTC session parameters sent in `session_start.p2p` and `p2p_prepare`. */
export interface HostP2pSessionParams {
  sessionId: string;
  attemptId: string;
  token: string;
  iceServers: IceServerConfig[];
  startDelayMs?: number;
  strategy: P2pStrategy;
}

export type P2pSignalPayload =
  | { kind: 'offer'; sdp: string }
  | { kind: 'answer'; sdp: string }
  | {
      kind: 'candidate';
      candidate: string;
      sdpMid?: string | null;
      sdpMLineIndex?: number | null;
    }
  | { kind: 'end_of_candidates' }
  | P2pBirthdaySignalPayload;

export interface P2pStatePayload {
  mode: P2pStateMode;
  scope?: P2pScope;
  protocol?: P2pProtocol;
  ipFamily?: P2pIpFamily;
  candidateType?: P2pCandidateType;
  hostNatType?: P2pNatType;
  browserNatType?: P2pNatType;
  strategy?: P2pStrategy;
  fallbackReason?: P2pFallbackReason;
  fatal?: boolean;
  rttMs?: number;
}

export type P2pTransportDetails = Omit<P2pStatePayload, 'mode'>;

// ---------------------------------------------------------------------------
// Coordination & signaling messages across the relay WebSocket
// ---------------------------------------------------------------------------

/** Browser asks the relay for a fresh WebRTC negotiation attempt. */
export interface ClientP2pRetryMessage {
  type: 'p2p_retry';
  browserNatType?: P2pNatType;
  reason?: P2pFallbackReason;
}

/** Browser sends a Trickle ICE offer/answer/candidate/end_of_candidates to its host. */
export interface ClientP2pSignalMessage {
  type: 'p2p_signal';
  sessionId: string;
  attemptId: string;
  signal: P2pSignalPayload;
}

/** Browser reports its active transport state and diagnostics to the relay. */
export interface ClientP2pReportMessage extends P2pStatePayload {
  type: 'p2p_report';
  sessionId?: string;
  attemptId?: string;
}

export type ClientP2pMessage =
  | ClientP2pRetryMessage
  | ClientP2pSignalMessage
  | ClientP2pReportMessage;

/** Relay answers `p2p_retry` with fresh session/attempt credentials and ICE strategy. */
export interface ServerP2pRetryReadyMessage {
  type: 'p2p_retry_ready';
  p2p: P2pBootstrapConfig;
}

/** Relay forwards a Trickle ICE signal from host to browser. */
export interface ServerP2pSignalMessage {
  type: 'p2p_signal';
  sessionId: string;
  attemptId: string;
  signal: P2pSignalPayload;
}

/** Relay pushes synchronized P2P transport state or strategy feedback to browser. */
export interface ServerP2pStateMessage extends P2pStatePayload {
  type: 'p2p_state';
  sessionId?: string;
  attemptId?: string;
}

/**
 * Ordered cutover marker sent over the relay WebSocket right before the host
 * moves an already-relayed stream onto an open DataChannel, guaranteeing every
 * earlier relayed byte reaches the terminal before any direct byte does.
 */
export interface ServerP2pCutoverMessage {
  type: 'p2p_cutover';
  sessionId: string;
  attemptId?: string;
}

export type ServerP2pMessage =
  | ServerP2pRetryReadyMessage
  | ServerP2pSignalMessage
  | ServerP2pStateMessage
  | ServerP2pCutoverMessage;

/** Host registers its NAT classification, reachability flags, and AutoNAT probe targets. */
export interface HostP2pStatusMessage extends HostP2pStatusPayload {
  type: 'host_p2p_status';
}

/** Host sends a Trickle ICE signal for a client stream via the relay. */
export interface HostP2pSignalMessage {
  type: 'p2p_signal';
  clientId?: string;
  streamId?: string;
  sessionId: string;
  attemptId: string;
  signal: P2pSignalPayload;
}

/** Host reports observed transport telemetry or fallback details to the relay. */
export interface HostP2pReportMessage extends P2pStatePayload {
  type: 'p2p_report';
  clientId?: string;
  streamId?: string;
  sessionId?: string;
  attemptId?: string;
}

export interface HostP2pCutoverMessage {
  type: 'p2p_cutover';
  clientId?: string;
  streamId?: string;
  sessionId: string;
  attemptId?: string;
}

export type HostP2pMessage =
  | HostP2pStatusMessage
  | HostP2pSignalMessage
  | HostP2pReportMessage
  | HostP2pCutoverMessage;

/** Relay returns AutoNAT v2 dial-back reachability results to the host. */
export interface RelayP2pProbeResultMessage {
  type: 'p2p_probe_result';
  results: P2pProbeResultEntry[];
}

/** Relay authorizes a fresh WebRTC attempt for an active stream. */
export interface RelayP2pPrepareMessage extends HostP2pSessionParams {
  type: 'p2p_prepare';
  clientId?: string;
  streamId?: string;
}

/** Relay forwards a browser Trickle ICE signal to the host stream. */
export interface RelayP2pSignalMessage {
  type: 'p2p_signal';
  clientId?: string;
  streamId?: string;
  sessionId: string;
  attemptId: string;
  signal: P2pSignalPayload;
}

/** Relay notifies the host of a browser's current P2P transport state. */
export interface RelayP2pStateMessage extends P2pStatePayload {
  type: 'p2p_state';
  clientId?: string;
  streamId?: string;
  sessionId?: string;
  attemptId?: string;
}

export type RelayP2pToHostMessage =
  | RelayP2pProbeResultMessage
  | RelayP2pPrepareMessage
  | RelayP2pSignalMessage
  | RelayP2pStateMessage;

// ---------------------------------------------------------------------------
// Control messages carried inside the direct WebRTC DataChannel
// ---------------------------------------------------------------------------

export interface P2pChannelHelloMessage {
  type: 'p2p_hello';
  sessionId: string;
  attemptId?: string;
  token: string;
  capabilities?: string[];
}

export interface P2pChannelReadyMessage {
  type: 'p2p_ready';
  sessionId: string;
  attemptId?: string;
  capabilities?: string[];
}

export interface P2pChannelCutoverAckMessage {
  type: 'p2p_cutover_ack';
  sessionId: string;
  attemptId?: string;
}

export type P2pChannelControlMessage =
  | P2pChannelHelloMessage
  | P2pChannelReadyMessage
  | P2pChannelCutoverAckMessage;
