// The relay's records for connected hosts and browser windows, and the state
// every server module works on.

import type { WebSocket } from 'ws';
import type { AuthStore } from '../auth-store.js';
import type { RelayMetrics } from '../metrics.js';
import type {
  ClientRole,
  HostPtySummary,
  HostShellProfile,
  ServerAgentStatusMessage,
  ServerUpdateStatusMessage,
} from '../protocol/messages.js';
import type {
  HostP2pStatusPayload,
  P2pStrategy,
  P2pTransportDetails,
  TransportMode,
} from '../protocol/p2p.js';
import type { HostTerminalFont, HostTerminalPalette } from '../protocol/terminal.js';
import type { RelayConfig } from '../relay-config.js';
import type { P2pObservationStore } from './p2p-strategy.js';
import type { StunServer } from './stun-server.js';
import type { WebPushService } from './web-push.js';

/** A WebSocket plus the liveness flag and last ping timestamp the heartbeat keeps on it. */
export type RelaySocket = WebSocket & { isAlive?: boolean; lastPingSentAt?: number };

/** One browser window's PTY stream on its host. */
interface ClientSession {
  streamId: string;
  /** The v2 frame index, when the host negotiated v2 frames and one was free. */
  streamIndex: number | null;
  cols: number;
  rows: number;
  ready: boolean;
  /** Nonce binding P2P signaling and DataChannel hello for this session. */
  p2pSessionId?: string;
  /** Attempt nonce distinguishing retries so stale ICE signals are dropped. */
  p2pAttemptId?: string;
  /** Hole-punching strategy selected for the active attempt. */
  p2pStrategy?: P2pStrategy;
  /** Attempt id already counted as a direct upgrade success (deduplicates host/client reports). */
  p2pSuccessAttemptId?: string;
  /** `attemptId:reason` already counted as a P2P fallback. */
  p2pFallbackKey?: string;
  /** True when both host and browser negotiated relay E2EE for this stream. */
  e2ee: boolean;
}

/** A connected workstation. */
export interface RelayHost {
  id: string;
  ws: RelaySocket | null;
  hostname: string;
  platform: string;
  shellProfile?: HostShellProfile;
  /** The host can open an administrator terminal as a Herdr tab. */
  adminTabsAvailable: boolean;
  /** The host saves pasted files of any type, not just images. */
  pasteAnyFile: boolean;
  /** The host pulls chunked uploads of any size, a slice at a time. */
  pasteStream: boolean;
  /** The host lists its terminal's working directory and stages downloads from it. */
  fsBrowse: boolean;
  /** The host creates folders and accepts direct uploads into listed directories. */
  fsWrite: boolean;
  /** The host can focus its Herdr panes and send them keys on a window's behalf. */
  paneActions: boolean;
  /** The host can send sanitized text replies into its Herdr panes. */
  paneReply: boolean;
  /** The host supports direct WebRTC DataChannel sessions. */
  p2pWebrtc: boolean;
  /** The host supports optional relay end-to-end encryption. */
  relayE2ee: boolean;
  /** Relay-minted nonce used to authenticate AutoNAT v2 dial-back probes to this host. */
  p2pProbeNonce?: string;
  /** Latest sanitized NAT / reachability profile reported via `host_p2p_status`. */
  p2pStatus?: HostP2pStatusPayload;
  /** Prevents concurrent AutoNAT probe runs against this host. */
  p2pProbeInFlight?: boolean;
  /** Epoch ms when the last AutoNAT probe started (debounce guard). */
  p2pLastProbeAt?: number;
  /** Measured WebSocket RTT between relay and host (ms, EWMA). */
  wsRttMs?: number;
  arch: string;
  connectedAt: string;
  connectedAtMs: number;
  terminalPalette: HostTerminalPalette | null;
  terminalFont: HostTerminalFont | null;
  /** Sanitized `keys.prefix` of the host's Herdr; absent when the host did not say. */
  herdrPrefixKeys?: string[];
  /** The latest agent summary, replayed to a window that joins late. */
  agentStatus: ServerAgentStatusMessage | null;
  /** Whether the workstation's herdr-remote is behind; replayed the same way. */
  updateStatus: ServerUpdateStatusMessage | null;
  /** The herdr-remote release the host runs; null when its hello did not say. */
  version: string | null;
  lastSeenAt: number;
  /** Ids of the windows attached to this host. */
  clients: Set<string>;
  controllerId: null;
  load: Record<string, unknown>;
  ptys: HostPtySummary[];
  reconnecting: boolean;
  reconnectTimer: NodeJS.Timeout | null;
  reconnectStartedAt?: number;
  connectionGeneration: string;
  handoffCapable: boolean;
  binaryFrameV2: boolean;
  /** v2 stream index → client id. */
  streamIndices: Map<number, string>;
  nextStreamIndex: number;
  shutdownRequested: boolean;
}

/** A connected browser window. */
export interface RelayClient {
  id: string;
  ws: RelaySocket | null;
  hostId: string;
  deviceId: string;
  /** Stable per browser profile, supplied by the browser itself. */
  browserClientId: string | null;
  handoffCapable: boolean;
  p2pWebrtc: boolean;
  relayE2ee: boolean;
  transportMode: TransportMode;
  p2pDetails?: P2pTransportDetails;
  p2pRetryWindow?: AttemptWindow;
  /** Measured WebSocket RTT between relay and browser (ms, EWMA). */
  wsRttMs?: number;
  session: ClientSession | null;
  role: ClientRole;
  controllerId: null;
  connectedAt: string;
  connectedAtMs: number;
  lastSeenAt: number;
  lastPingAt: string | null;
  bytesReceived: number;
  bytesSent: number;
  ip: string | null;
  userAgent: string;
  cols: number;
  rows: number;
  herdrStartAt?: number;
  adminTabAt?: number;
  fontRefreshAt?: number;
  /** When each outstanding font chunk request was sent. */
  fontChunkRequests?: number[];
  fontSubsetRequests?: number[];
  /** Cut fonts this window may pull by hash, with their sizes. */
  fontSubsets?: Map<string, number>;
  /** When this window last asked for a directory listing. */
  fsListAt?: number;
  /** When each outstanding file download chunk request was sent. */
  fsChunkRequests?: number[];
  /** Transfers this window may pull by request id, with their chunk counts. */
  fsDownloads?: Map<string, number>;
  /** Direct directory uploads this window announced, by request id. */
  fsUploads?: Map<string, FsUpload>;
  /** Chunked uploads this window announced, by request id. */
  pasteUploads?: Map<string, PasteUpload>;
  /** True while the relay has asked the host to pause PTY reads for this client. */
  outputPaused?: boolean;
  /** Cleanup callback for the active socket drain/poll backpressure watcher. */
  clearOutputBackpressure?: () => void;
}

/** What the relay remembers about one direct directory upload a window announced. */
interface FsUpload {
  /** Slices the upload consists of: `max(1, ceil(size / FS_UPLOAD_CHUNK_BYTES))`. */
  totalChunks: number;
  /** Slices the workstation asked for and the window has not yet answered. */
  requested: Set<number>;
}

/** What the relay remembers about one chunked upload a window announced. */
interface PasteUpload {
  /** Slices the upload consists of: `ceil(size / PASTE_CHUNK_BYTES)`. */
  totalChunks: number;
  /** Declared content type; the first slice's bytes must prove an image. */
  mime: string;
  /** Slices the workstation asked for and the window has not yet answered. */
  requested: Set<number>;
}

/** Requests from one address within the current minute. */
export interface AttemptWindow {
  startedAt: number;
  count: number;
}

/** Frames held back by the development latency switch, in order. */
export interface SendQueue {
  items: { sendAt: number; task: () => void }[];
  timer: NodeJS.Timeout | null;
}

/** What the server modules share: the relay's state and two of its methods. */
export interface RelayContext {
  config: RelayConfig;
  relayMode: 'local' | 'remote';
  p2pEnabled: boolean;
  stunServer: StunServer | null;
  p2pObservations: P2pObservationStore;
  /** Test-only override permitting loopback/private AutoNAT probes; always false in production. */
  allowPrivateP2pProbeForTest: boolean;
  hosts: Map<string, RelayHost>;
  clients: Map<string, RelayClient>;
  /** Stream id → client id. */
  streams: Map<string, string>;
  pairAttempts: Map<string, AttemptWindow>;
  /** Wrong pairing codes relay-wide in the current window. */
  pairFailures: AttemptWindow;
  clientHandshakeAttempts: Map<string, AttemptWindow>;
  hostHandshakeAttempts: Map<string, AttemptWindow>;
  hostApiAttempts: Map<string, AttemptWindow>;
  startedAt: number;
  metrics: RelayMetrics;
  auth: AuthStore;
  webPush: WebPushService;
  adminToken: string | null;
  metricsEnabled: boolean;
  trustProxy: boolean;
  devLatencyMs: number;
  devDelayMs: number;
  /** Where the built web client is served from. */
  publicDir: string;
  sendQueues: WeakMap<RelaySocket, SendQueue>;
  activeDelayTimers: Set<NodeJS.Timeout>;
  finishHandshake(ws: RelaySocket): void;
  address(): { host: string; port: number } | { path: string } | null;
}
