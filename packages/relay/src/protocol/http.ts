// Bodies of the relay's HTTP API: GET /api/info, /api/status, /api/admin/status,
// /api/host/devices, POST /api/pair/start, and DELETE /api/host/devices[/:id].
// Browser-safe: types only.

import type {
  P2pCandidateType,
  P2pFallbackReason,
  P2pIpFamily,
  P2pIpv6Status,
  P2pNatType,
  P2pProtocol,
  P2pScope,
  P2pStrategy,
  P2pUpnpMapped,
  TransportMode,
} from './p2p.js';
import type { AgentStatus } from './status.js';

export interface RelayInfoResponse {
  ok: boolean;
  version: string;
  protocol: number;
  relayMode: 'local' | 'remote';
  adminConfigured: boolean;
  adminPath: string;
  adminStatusPath: string;
  publicUrl?: string;
  p2pEnabled?: boolean;
  stunPort?: number;
  stunAltPort?: number;
  turnEnabled?: boolean;
}

export interface RelayMetadata {
  mode: 'local' | 'remote';
  adminConfigured: boolean;
  adminPath?: string;
  adminStatusPath?: string;
  dashboardPath?: string;
  publicUrl?: string;
  /** The address the relay listens on, and its port. */
  bind?: string;
  port?: number;
  maxClientsPerHost?: number;
  maxHosts?: number;
  maxPendingHandshakes?: number;
  maxBufferedBytesPerClient?: number;
  hostReconnectGraceMs?: number;
  p2pEnabled?: boolean;
  stunPort?: number;
  stunAltPort?: number;
  turnEnabled?: boolean;
}

export interface ConnectedClientInfo {
  id: string;
  role: 'controller' | 'viewer';
  /** Absent from a host-scoped response, where every row belongs to one host. */
  hostId?: string;
  /** Operator-only: which paired device this connection authenticated as. */
  deviceId?: string;
  ip?: string | null;
  userAgent?: string;
  connectedAt: string;
  lastPingAt?: string | null;
  bytesReceived?: number;
  bytesSent?: number;
  /** Active data path for this window: direct WebRTC, relayed, negotiating, connecting, or local. */
  transportMode?: TransportMode;
  p2pScope?: P2pScope;
  p2pProtocol?: P2pProtocol;
  p2pIpFamily?: P2pIpFamily;
  p2pCandidateType?: P2pCandidateType;
  p2pStrategy?: P2pStrategy;
  p2pHostNatType?: P2pNatType;
  p2pBrowserNatType?: P2pNatType;
  p2pFallbackReason?: P2pFallbackReason | string;
  p2pFatal?: boolean;
  p2pRttMs?: number;
}

/**
 * A device that completed pairing and holds a long-lived token. Served on
 * `/api/admin/status` (all hosts) and `/api/host/devices` (one host's own
 * devices), never on `/api/status`.
 */
export interface PairedDeviceInfo {
  deviceId: string;
  hostId: string;
  createdAt: string;
  lastSeenAt: string;
  expiresAt: number;
  expiresAtIso: string;
  userAgent?: string | null;
  lastIp?: string | null;
}

/** A paired device enriched with its live session state for its owning host. */
export interface HostDeviceInfo extends PairedDeviceInfo {
  online: boolean;
  activeWindows: number;
}

export type HostStatus = 'online' | 'busy' | 'reconnecting' | 'offline';

/** Compact summary of a workstation's agents, exposed in `/api/status`. */
export interface HostAgentStatusSummary {
  counts: Partial<Record<AgentStatus, number>>;
  total: number;
}

export interface HostInfo {
  id: string;
  hostname: string;
  platform: string;
  arch?: string;
  status: HostStatus;
  connectedAt: string;
  activePtyCount: number;
  /** Distinct devices attached to this host right now, not open sockets. */
  connectedDeviceCount?: number;
  /** Devices holding a valid pairing token for this host, online or not. */
  pairedDeviceCount?: number;
  /** The herdr-remote release the host runs; null when it is too old to say. */
  version?: string | null;
  /** A newer release the host found on npm, if it found one. */
  latestVersion?: string | null;
  /** Latest sanitized agent counts reported by this host, if any. */
  agentStatus?: HostAgentStatusSummary | null;
  p2pReady?: boolean;
  p2pNatType?: P2pNatType;
  p2pPortStride?: number;
  p2pIpv6Status?: P2pIpv6Status;
  p2pUpnpMapped?: P2pUpnpMapped;
  p2pIceTcpEnabled?: boolean;
}

export interface PtyInfo {
  id: string;
  /** Absent from a host-scoped response, where every row belongs to one host. */
  hostId?: string;
  pid: number | null;
  command: string;
  cols: number;
  rows: number;
  cwd?: string;
  createdAt?: string;
  activeClients: number;
}

export interface ThroughputMetrics {
  bytesIn: number;
  bytesOut: number;
  bytesInPerSec: number;
  bytesOutPerSec: number;
  framesIn: number;
  framesOut: number;
  framesInPerSec: number;
  framesOutPerSec: number;
}

export interface CpuLoadMetrics {
  load1m: number;
  load5m: number;
  load15m: number;
  cpuPercent: number;
  cores: number;
}

export interface MemoryMetrics {
  rssBytes: number;
  heapUsedBytes: number;
  heapTotalBytes: number;
  externalBytes?: number;
  systemTotalBytes?: number;
  systemFreeBytes?: number;
}

export interface EventLoopDelayMetrics {
  p50Ms: number;
  p90Ms?: number;
  p95Ms?: number;
  p99Ms: number;
  maxMs: number;
  meanMs?: number;
}

export interface CleanupCounters {
  staleClientsPurged: number;
  closedPtysCleaned: number;
  deadConnectionsClosed: number;
  idleHostsTerminated: number;
  slowClientsDropped?: number;
  lastCleanupAt?: string | null;
}

export interface AdminStatusResponse {
  version: string;
  uptimeSeconds: number;
  startTime: string;
  serverTime: string;
  activeControllerId?: string | null;
  activeHostId?: string | null;
  clients: ConnectedClientInfo[];
  hosts: HostInfo[];
  ptys: PtyInfo[];
  /**
   * Distinct people attached, counted by paired device rather than by socket,
   * so several windows of one browser stay one user.
   */
  activeUserCount?: number;
  /** Operator-only roster of paired devices; absent from `/api/status`. */
  devices?: PairedDeviceInfo[];
  throughput: ThroughputMetrics;
  cpu: CpuLoadMetrics;
  memory: MemoryMetrics;
  eventLoopDelay: EventLoopDelayMetrics;
  cleanup: CleanupCounters;
  protocolVersion: number;
  relay?: RelayMetadata;
  isRemoteRelay?: boolean;
  remoteAdminUrl?: string;
  relayMode?: 'local' | 'remote';
  [key: string]: unknown;
}

/** POST /api/pair/start, answered to a workstation's own host token. */
export interface PairStartResponse {
  ok: true;
  code: string;
  hostId: string;
  publicUrl: string;
  /** Epoch milliseconds. */
  expiresAt: number;
  expiresAtIso: string;
  /** The web app's address with the code filled in. */
  pairUrl: string;
}

/** GET /api/host/devices, answered to a workstation's own host token. */
export interface HostDevicesResponse {
  ok: true;
  hostId: string;
  devices: HostDeviceInfo[];
}

/** DELETE /api/host/devices/:deviceId, answered to a workstation's own host token. */
export interface RevokeHostDeviceResponse {
  ok: true;
  deviceId: string;
  disconnected: number;
}

/** DELETE /api/host/devices, answered to a workstation's own host token. */
export interface RevokeAllHostDevicesResponse {
  ok: true;
  revokedCount: number;
  disconnected: number;
}

/** GET /api/push/vapid-key, answered to a paired device token. */
export interface PushVapidKeyResponse {
  ok: true;
  enabled: boolean;
  publicKey: string | null;
}

/** POST /api/push/subscribe body from a browser PushSubscription. */
export interface PushSubscribeRequest {
  endpoint: string;
  keys: {
    p256dh: string;
    auth: string;
  };
}

/** POST /api/push/subscribe and DELETE /api/push/subscribe response. */
export interface PushSubscriptionResponse {
  ok: true;
  subscribed: boolean;
}
