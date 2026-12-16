// Every JSON message on the relay's two WebSocket channels, by direction:
//
//   host connector ──HostMessage──▶ relay ──ServerJsonMessage──▶ browser
//   host connector ◀─RelayToHostMessage── relay ◀─ClientJsonMessage── browser
//
// Browser-safe: types and constants only. Terminal bytes travel separately as
// binary frames (see ./frames).

import type * as Clipboard from './clipboard.js';
import type * as Fs from './files.js';
import type * as P2p from './p2p.js';
import type { ClientPaneActionMessage, PaneActionKind } from './pane-actions.js';
import type * as Status from './status.js';
import type { HostTerminalFont, HostTerminalPalette } from './terminal.js';

// Agent, update and pane-action definitions live in dedicated browser-safe modules.
export { PANE_REPLY_MAX_CHARS, sanitizePaneReplyText } from './pane-actions.js';
export type { ClientPaneActionMessage, PaneActionKind };
export type {
  AgentStatus,
  AgentStatusEntry,
  ServerAgentStatusMessage,
  ServerUpdateStatusMessage,
} from './status.js';

export const WS_HOST_PATH = '/ws/host';
export const WS_CLIENT_PATH = '/ws/client';

/** What a peer may announce in its hello's `capabilities`. */
export const CAPABILITY = {
  /** Keep browser sessions alive across a host reconnect. */
  hostHandoff: 'host_handoff',
  /** The host sends heartbeats only while a browser is watching. */
  idleHeartbeat: 'idle_heartbeat',
  /** The host routes output by 16-bit stream index (v2 frames). */
  binaryFrameV2: 'binary_frame_v2',
  /** The host can open an elevated PowerShell as a tab of its Windows Herdr. */
  adminTabs: 'admin_tabs',
  /** The host saves pasted files of any type, not just images. */
  pasteAnyFile: 'paste_any_file',
  /** The host pulls chunked uploads of any size, a slice at a time. */
  pasteStream: 'paste_stream',
  /** The relay hands a link the host opens to the window that clicked it. */
  openLink: 'open_link',
  /** The relay routes clipboard reads and writes to the window that owns the stream. */
  clipboardForward: 'clipboard_forward',
  /** The host lists its terminal's working directory and stages downloads from it. */
  fsBrowse: 'fs_browse',
  /** The host can focus one of its Herdr panes and send keys to it. */
  paneActions: 'pane_actions',
  /** The host can send sanitized text replies (and optional Enter) to a Herdr pane. */
  paneReply: 'pane_reply',
  /** Direct WebRTC DataChannel peer-to-peer transport coordinated by the relay. */
  p2pWebrtc: 'p2p_webrtc',
  /** Deflate-raw compression for WebRTC DataChannel frames. */
  p2pCompress: 'p2p_compress',
  /** Raw binary file/paste chunk frames (0x04) on WebRTC DataChannel. */
  p2pBinaryChunks: 'p2p_binary_chunks',
} as const;

export type ClientRole = 'controller' | 'viewer';
export type HostShellProfile = 'posix' | 'cmd' | 'powershell' | 'git-bash';

// ---------------------------------------------------------------------------
// Browser → relay
// ---------------------------------------------------------------------------

export interface ClientHelloMessage {
  type: 'hello';
  protocol: 1;
  token?: string;
  pairCode?: string;
  clientId: string;
  cols: number;
  rows: number;
  capabilities?: string[];
}

export interface ClientClaimControlMessage {
  type: 'claim_control';
  force?: boolean;
}

export interface ClientReleaseControlMessage {
  type: 'release_control';
}

export interface ClientResizeMessage {
  type: 'resize';
  cols: number;
  rows: number;
}

export interface ClientPingMessage {
  type: 'ping';
}

export interface ClientPasteFileMessage {
  type: 'paste_file';
  mime: string;
  dataBase64: string;
  /** The file's own name; only read when `mime` is `PASTE_FILE_MIME`. */
  name?: string;
}

/**
 * Announce a chunked upload (`PASTE_CHUNK_BYTES` slices pulled via `paste_file_chunk_request`).
 */
export interface ClientPasteFileBeginMessage {
  type: 'paste_file_begin';
  requestId: string;
  mime: string;
  name?: string;
  size: number;
}

export interface ClientPasteFileChunkMessage {
  type: 'paste_file_chunk';
  requestId: string;
  index: number;
  dataBase64: string;
}

/** Start Herdr on the paired workstation. */
export interface ClientHerdrStartMessage {
  type: 'herdr_start';
}

/** Open an elevated PowerShell tab in the workstation's Herdr via its broker. */
export interface ClientAdminTabOpenMessage {
  type: 'admin_tab_open';
}

/** One slice of an announced font file, by the file's hash. */
export interface ClientHostFontChunkRequestMessage {
  type: 'host_font_chunk_request';
  sha256: string;
  index: number;
}

/** Cut `text`'s characters out of an announced large font. */
export interface ClientHostFontSubsetRequestMessage {
  type: 'host_font_subset_request';
  sha256: string;
  text: string;
  requestId: string;
}

/** Ask the workstation to read its terminal's font settings again. */
export interface ClientHostFontRefreshMessage {
  type: 'host_font_refresh';
}

export type ClientJsonMessage =
  | ClientHelloMessage
  | ClientHostFontChunkRequestMessage
  | ClientHostFontSubsetRequestMessage
  | ClientHostFontRefreshMessage
  | ClientClaimControlMessage
  | ClientReleaseControlMessage
  | ClientResizeMessage
  | ClientPingMessage
  | ClientPasteFileMessage
  | ClientPasteFileBeginMessage
  | ClientPasteFileChunkMessage
  | Clipboard.ClientClipboardReadReplyMessage
  | ClientHerdrStartMessage
  | ClientAdminTabOpenMessage
  | ClientPaneActionMessage
  | Fs.ClientFsListRequestMessage
  | Fs.ClientFsDownloadRequestMessage
  | Fs.ClientFsDownloadChunkRequestMessage
  | Fs.ClientFsPreviewRequestMessage
  | Fs.ClientFsRenameRequestMessage
  | Fs.ClientFsDeleteRequestMessage
  | P2p.ClientP2pMessage;

// ---------------------------------------------------------------------------
// Relay → browser
// ---------------------------------------------------------------------------

export interface ServerReadyMessage {
  type: 'ready';
  role: ClientRole;
  controllerId?: string | null;
  hostId?: string;
  hostname?: string;
  platform?: string;
  shellProfile?: HostShellProfile;
  /** The relay and Windows host can both open an administrator terminal tab. */
  adminTerminalSupported?: boolean;
  /** The workstation can list its terminal's working directory and send files from it. */
  fileListSupported?: boolean;
  /** The workstation pulls chunked uploads; without it only 3 MB one-shot pastes work. */
  pasteStreamSupported?: boolean;
  /** The workstation can focus its Herdr panes and send them the canned keys. */
  paneActionsSupported?: boolean;
  /** The workstation can send sanitized text replies into its Herdr panes. */
  paneReplySupported?: boolean;
  clientId?: string;
  terminalPalette?: HostTerminalPalette | null;
  terminalFont?: HostTerminalFont | null;
  /** How many windows share this terminal, this one included. */
  clientCount?: number;
  /** The workstation's herdr-remote release; null when it is too old to say. */
  hostVersion?: string | null;
  /** Prefix keys from the workstation's Herdr config, e.g. `ctrl+b`. */
  herdrPrefixKeys?: string[];
  /** Whether this relay runs locally on the workstation or on a remote host. */
  relayMode?: 'local' | 'remote';
  /** WebRTC P2P bootstrap parameters when host, relay and browser support it. */
  p2p?: P2p.P2pBootstrapConfig;
}

export interface ServerPairedMessage {
  type: 'paired';
  token: string;
  deviceId?: string;
  hostId?: string;
  expiresAt?: number | string;
}

export interface ServerControlStateMessage {
  type: 'control_state';
  role: ClientRole;
  controllerId?: string | null;
  /** How many windows share this terminal, this one included. */
  clientCount?: number;
}

export interface ServerControlGrantedMessage {
  type: 'control_granted';
}

export interface ServerHostReconnectingMessage {
  type: 'host_reconnecting';
  code?: string;
}

export interface ServerSessionReadyMessage {
  type: 'session_ready';
  clientId?: string;
}

export interface ServerSessionRestartedMessage {
  type: 'session_restarted';
  streamId?: string;
  cols?: number;
  rows?: number;
  hostname?: string;
  platform?: string;
  shellProfile?: HostShellProfile;
  adminTerminalSupported?: boolean;
  /** As in `ready`: the host may have come back on another release. */
  fileListSupported?: boolean;
  /** As in `ready`: the host may have come back on another release. */
  pasteStreamSupported?: boolean;
  /** As in `ready`: the host may have come back on another release. */
  paneActionsSupported?: boolean;
  /** As in `ready`: the host may have come back on another release. */
  paneReplySupported?: boolean;
  terminalPalette?: HostTerminalPalette | null;
  terminalFont?: HostTerminalFont | null;
  /** As in `ready`: the host may have come back on another release. */
  hostVersion?: string | null;
  /** As in `ready`: the host may have come back with another Herdr config. */
  herdrPrefixKeys?: string[];
  relayMode?: 'local' | 'remote';
  p2p?: P2p.P2pBootstrapConfig;
}

export interface ServerExitMessage {
  type: 'exit';
  code?: number | null;
  reason?: string;
}

export interface ServerErrorMessage {
  type: 'error';
  code: string | number;
  message: string;
  /** The fs request the error answers, when it answers one. */
  requestId?: string;
}

export interface ServerPongMessage {
  type: 'pong';
}

export interface ServerPasteFileReadyMessage {
  type: 'paste_file_ready';
  path: string;
  /** The chunked upload it answers; a one-shot `paste_file` has none. */
  requestId?: string;
}

/** The workstation asks for one slice of an upload this window announced. */
export interface ServerPasteFileChunkRequestMessage {
  type: 'paste_file_chunk_request';
  requestId: string;
  index: number;
}

/** A link this window clicked in Herdr, to open in this browser. */
export interface ServerOpenLinkMessage {
  type: 'open_link';
  url: string;
}

/** The workstation re-read its terminal font; sent to every window. */
export interface ServerTerminalFontMessage {
  type: 'terminal_font';
  terminalFont: HostTerminalFont | null;
}

export interface ServerHostFontChunkMessage {
  type: 'host_font_chunk';
  sha256: string;
  index: number;
  total: number;
  dataBase64: string;
}

/**
 * A cut is ready. Small ones carry their bytes; a large one is pulled like a
 * font file, by `subsetSha`, a slice at a time.
 */
export interface ServerHostFontSubsetMessage {
  type: 'host_font_subset_ready';
  requestId: string;
  sha256: string;
  subsetSha: string;
  bytes: number;
  dataBase64?: string;
}

export type ServerJsonMessage =
  | ServerTerminalFontMessage
  | ServerHostFontSubsetMessage
  | ServerHostFontChunkMessage
  | ServerReadyMessage
  | ServerPairedMessage
  | ServerControlStateMessage
  | ServerControlGrantedMessage
  | ServerHostReconnectingMessage
  | ServerSessionRestartedMessage
  | ServerSessionReadyMessage
  | ServerExitMessage
  | ServerErrorMessage
  | ServerPongMessage
  | ServerPasteFileReadyMessage
  | ServerPasteFileChunkRequestMessage
  | ServerOpenLinkMessage
  | Fs.ServerFsListResponseMessage
  | Fs.ServerFsDownloadReadyMessage
  | Fs.ServerFsDownloadChunkMessage
  | Fs.ServerFsPreviewResponseMessage
  | Fs.ServerFsMutationDoneMessage
  | Clipboard.ServerClipboardWriteMessage
  | Clipboard.ServerClipboardReadMessage
  | Status.ServerAgentStatusMessage
  | Status.ServerUpdateStatusMessage
  | P2p.ServerP2pMessage;

// ---------------------------------------------------------------------------
// Host connector → relay
// ---------------------------------------------------------------------------

/**
 * Every host message about one browser's session names it by stream. The
 * relay sends both fields with the same value; a host reads `clientId` first.
 */
export interface StreamAddressed {
  clientId?: string;
  streamId?: string;
}

export interface HostHelloMessage {
  type: 'host_hello';
  protocol: 1;
  hostId: string;
  token: string;
  password?: string | null;
  hostname?: string;
  platform?: string;
  shellProfile?: HostShellProfile;
  arch?: string;
  /** The herdr-remote release the host runs. Connectors before 0.2.31 leave it out. */
  version?: string;
  terminalPalette?: HostTerminalPalette | null;
  terminalFont?: HostTerminalFont | null;
  /**
   * The keys `keys.prefix` in the workstation's Herdr config names, as the
   * host read them. The relay sanitizes them; older connectors leave them out.
   */
  herdrPrefixKeys?: string[];
  capabilities?: string[];
}

/** One PTY the host is running, as the relay's status page lists it. */
export interface HostPtySummary {
  id: string;
  pid: number | null;
  command: string;
  cols: number;
  rows: number;
  cwd?: string;
  createdAt?: string;
  [key: string]: unknown;
}

export interface HostHeartbeatMessage {
  type: 'heartbeat';
  load: {
    load1m?: number;
    load5m?: number;
    load15m?: number;
    rssBytes?: number;
    heapUsedBytes?: number;
  };
  ptys: HostPtySummary[];
}

export interface HostShutdownMessage {
  type: 'host_shutdown';
}

export interface HostSessionReadyMessage extends StreamAddressed {
  type: 'session_ready';
}

export interface HostSessionExitMessage extends StreamAddressed {
  type: 'session_exit';
  code: number | null;
}

export interface HostPasteFileReadyMessage extends StreamAddressed {
  type: 'paste_file_ready';
  path: string;
  /** The chunked upload it answers; a one-shot `paste_file` has none. */
  requestId?: string;
}

/** The host asks the window behind this stream for one slice of its upload. */
export interface HostPasteFileChunkRequestMessage extends StreamAddressed {
  type: 'paste_file_chunk_request';
  requestId: string;
  index: number;
}

/**
 * A link the Herdr client in this stream's PTY asked to open: the window
 * behind the stream clicked it, so that browser is where it belongs.
 */
export interface HostOpenLinkMessage extends StreamAddressed {
  type: 'open_link';
  url: string;
}

export interface HostErrorMessage extends StreamAddressed {
  type: 'error';
  code: string;
  message: string;
  /** The fs request the error answers, when it answers one. */
  requestId?: string;
}

export type HostAgentStatusMessage = Status.ServerAgentStatusMessage;
export type HostUpdateStatusMessage = Status.ServerUpdateStatusMessage;
export type HostTerminalFontMessage = ServerTerminalFontMessage;
export type HostFontChunkMessage = ServerHostFontChunkMessage & StreamAddressed;
export type HostFontSubsetMessage = ServerHostFontSubsetMessage & StreamAddressed;

export type HostMessage =
  | HostHelloMessage
  | HostHeartbeatMessage
  | HostShutdownMessage
  | HostAgentStatusMessage
  | HostUpdateStatusMessage
  | HostTerminalFontMessage
  | HostSessionReadyMessage
  | HostSessionExitMessage
  | HostFontChunkMessage
  | HostFontSubsetMessage
  | HostPasteFileReadyMessage
  | HostPasteFileChunkRequestMessage
  | HostOpenLinkMessage
  | Fs.HostFsListResponseMessage
  | Fs.HostFsDownloadReadyMessage
  | Fs.HostFsDownloadChunkMessage
  | Fs.HostFsPreviewResponseMessage
  | Fs.HostFsMutationDoneMessage
  | Clipboard.HostClipboardWriteMessage
  | Clipboard.HostClipboardReadMessage
  | P2p.HostP2pMessage
  | HostErrorMessage;
