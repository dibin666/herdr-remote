// What this window knows about its relay session, and how each relay event
// changes it. Pure, so the transitions can be read (and tested) in one place.

import type { ClientRole, ServerAgentStatusMessage, ServerReadyMessage } from '@protocol/messages';
import type { HostTerminalPalette } from '@protocol/terminal';
import type {
  ConnectionState,
  E2eeStatus,
  P2pTransportDetails,
  TransportMode,
} from '@/connection/types';
import { defaultShellProfile, type ShellProfile } from '@/features/keyboard/shellProfile';

export interface SessionState {
  connectionState: ConnectionState;
  stateDetail?: string;
  /** The relay's machine-readable reason for the current state, if it gave one. */
  stateCode?: string;
  role: ClientRole;
  controllerId?: string | null;
  hostId?: string;
  hostname?: string;
  platform?: string;
  shellProfile: ShellProfile;
  adminTerminalSupported?: boolean;
  /** The workstation can list its terminal's working directory and send files from it. */
  fileListSupported?: boolean;
  /** The workstation accepts folder creation and direct uploads into listed directories. */
  fileWriteSupported?: boolean;
  /** The workstation pulls chunked uploads; without it only 3 MB one-shot pastes work. */
  pasteStreamSupported?: boolean;
  /** The workstation can focus its Herdr panes and send them the canned keys. */
  paneActionsSupported?: boolean;
  /** The workstation can send sanitized text replies into its Herdr panes. */
  paneReplySupported?: boolean;
  /**
   * The workstation's herdr-remote release: null when it is too old to say,
   * undefined before the relay has said anything.
   */
  hostVersion?: string | null;
  assignedClientId?: string;
  /**
   * The keys that put the workstation's Herdr into prefix mode, as its config
   * spells them. Undefined when the host is too old to say; windows then
   * assume Herdr's default `ctrl+b`.
   */
  herdrPrefixKeys?: string[];
  /** The host terminal's own colors, or null when the host could not report them. */
  hostPalette: HostTerminalPalette | null;
  /** Active data transport mode (direct WebRTC, negotiating, relay fallback, or local). */
  transportMode: TransportMode;
  transportDetails: P2pTransportDetails;
  p2pSupported: boolean;
  /** End-to-end encryption status over the relay link (with 6-char SAS fingerprint). */
  e2ee: E2eeStatus;
  rttMs: number | null;
  /** How many windows currently connect to this host, this one included. */
  sharedWindowCount: number;
  /** Incremented when a profile/session needs the xterm buffer reset. */
  terminalResetVersion: number;
  /**
   * What the workstation's agents are doing, or null before it has said.
   * Absence is not "no agents".
   */
  agentStatus: ServerAgentStatusMessage | null;
  /**
   * Timestamp of the most recent successful pairing, or null if this session
   * has not paired. Consumers watch it to leave the pairing UI: the pairing
   * screen must not stay up once the relay has accepted the code.
   */
  lastPairedAt: number | null;
}

export const INITIAL_SESSION: SessionState = {
  connectionState: 'disconnected',
  role: 'viewer',
  shellProfile: 'posix',
  hostPalette: null,
  transportMode: 'relay',
  transportDetails: {},
  p2pSupported: false,
  e2ee: { active: false },
  rttMs: null,
  sharedWindowCount: 1,
  terminalResetVersion: 0,
  agentStatus: null,
  lastPairedAt: null,
};

export type SessionEvent =
  | { type: 'stateChange'; state: ConnectionState; detail?: string; code?: string }
  | { type: 'ready'; message: ServerReadyMessage; resetTerminal: boolean }
  | { type: 'hostReconnecting'; code: string; detail: string }
  | {
      type: 'sessionRestarted';
      hostname?: string;
      platform?: string;
      shellProfile?: ShellProfile;
      adminTerminalSupported?: boolean;
      fileListSupported?: boolean;
      fileWriteSupported?: boolean;
      pasteStreamSupported?: boolean;
      paneActionsSupported?: boolean;
      paneReplySupported?: boolean;
      palette?: HostTerminalPalette | null;
      hostVersion?: string | null;
      herdrPrefixKeys?: string[];
    }
  | {
      type: 'roleChange';
      role: ClientRole;
      controllerId?: string | null;
      hostId?: string;
      assignedClientId?: string;
    }
  | { type: 'controlGranted' }
  | { type: 'paired'; at: number }
  | { type: 'rtt'; rttMs: number }
  | { type: 'transport'; mode: TransportMode; details: P2pTransportDetails }
  | { type: 'e2ee'; status: E2eeStatus }
  | { type: 'peerCount'; count: number }
  | { type: 'sessionReady' }
  | { type: 'agentStatus'; status: ServerAgentStatusMessage }
  | { type: 'shellProfile'; profile: ShellProfile }
  /** A profile switch or new connection: forget the last host, optionally its screen. */
  | { type: 'reset'; resetTerminal: boolean };

/** Everything a host told this window, forgotten while it is away. */
const HOST_PRESENTATION = {
  role: 'viewer',
  controllerId: undefined,
  hostname: undefined,
  platform: undefined,
  adminTerminalSupported: undefined,
  fileListSupported: undefined,
  fileWriteSupported: undefined,
  pasteStreamSupported: undefined,
  paneActionsSupported: undefined,
  paneReplySupported: undefined,
  hostVersion: undefined,
  herdrPrefixKeys: undefined,
  shellProfile: 'posix',
  hostPalette: null,
  transportMode: 'relay',
  transportDetails: {},
  p2pSupported: false,
  e2ee: { active: false },
  rttMs: null,
  sharedWindowCount: 1,
} as const satisfies Partial<SessionState>;

export function sessionReducer(state: SessionState, event: SessionEvent): SessionState {
  switch (event.type) {
    case 'stateChange':
      return {
        ...state,
        connectionState: event.state,
        stateCode: event.code,
        stateDetail: event.detail,
        // A count from a workstation this window is no longer talking to is
        // worse than no count: it reads as current.
        agentStatus: event.state === 'connected' ? state.agentStatus : null,
      };
    case 'ready': {
      const { message } = event;
      return {
        ...state,
        terminalResetVersion: state.terminalResetVersion + (event.resetTerminal ? 1 : 0),
        role: message.role,
        controllerId: message.controllerId,
        hostId: message.hostId,
        hostname: message.hostname,
        platform: message.platform,
        adminTerminalSupported: message.adminTerminalSupported,
        fileListSupported: message.fileListSupported,
        fileWriteSupported: message.fileWriteSupported,
        pasteStreamSupported: message.pasteStreamSupported,
        paneActionsSupported: message.paneActionsSupported,
        paneReplySupported: message.paneReplySupported,
        hostVersion: message.hostVersion,
        herdrPrefixKeys: message.herdrPrefixKeys,
        shellProfile: defaultShellProfile(message.platform, message.shellProfile),
        assignedClientId: message.clientId || state.assignedClientId,
        // The workstation tells us what its terminal looks like; nothing here
        // decides a color, and an absent palette leaves xterm on its defaults.
        hostPalette: message.terminalPalette || null,
        p2pSupported: Boolean(message.p2p?.enabled),
        transportMode: message.p2p?.enabled
          ? 'negotiating'
          : message.relayMode === 'local'
            ? 'local'
            : 'relay',
        transportDetails: message.p2p?.enabled
          ? {
              ...(message.p2p.hostNatType ? { hostNatType: message.p2p.hostNatType } : {}),
              ...(message.p2p.strategy ? { strategy: message.p2p.strategy } : {}),
            }
          : {},
      };
    }
    case 'hostReconnecting':
      return { ...state, ...HOST_PRESENTATION, stateCode: event.code, stateDetail: event.detail };
    case 'sessionRestarted':
      return {
        ...state,
        hostname: event.hostname,
        platform: event.platform,
        adminTerminalSupported: event.adminTerminalSupported,
        fileListSupported: event.fileListSupported,
        fileWriteSupported: event.fileWriteSupported,
        pasteStreamSupported: event.pasteStreamSupported,
        paneActionsSupported: event.paneActionsSupported,
        paneReplySupported: event.paneReplySupported,
        hostVersion: event.hostVersion,
        herdrPrefixKeys: event.herdrPrefixKeys,
        shellProfile: defaultShellProfile(event.platform, event.shellProfile),
        hostPalette: event.palette || null,
        e2ee: { active: false },
        terminalResetVersion: state.terminalResetVersion + 1,
      };
    case 'roleChange':
      return {
        ...state,
        role: event.role,
        controllerId: event.controllerId,
        hostId: event.hostId || state.hostId,
        assignedClientId: event.assignedClientId || state.assignedClientId,
      };
    case 'controlGranted':
      return { ...state, role: 'controller' };
    case 'paired':
      return { ...state, lastPairedAt: event.at };
    case 'rtt':
      return { ...state, rttMs: event.rttMs };
    case 'transport':
      return {
        ...state,
        transportMode: event.mode,
        transportDetails: event.details,
        p2pSupported:
          event.mode === 'connecting' || event.mode === 'negotiating' || event.mode === 'direct'
            ? true
            : event.mode === 'local' ||
                event.details.fallbackReason === 'webrtc_unsupported' ||
                event.details.fallbackReason === 'p2p_disabled'
              ? false
              : state.p2pSupported,
      };
    case 'e2ee':
      return { ...state, e2ee: event.status };
    case 'peerCount':
      return { ...state, sharedWindowCount: Math.max(1, event.count) };
    case 'sessionReady':
      return { ...state, connectionState: 'connected' };
    case 'agentStatus':
      return { ...state, agentStatus: event.status };
    case 'shellProfile':
      return state.shellProfile === event.profile
        ? state
        : { ...state, shellProfile: event.profile };
    case 'reset':
      return {
        ...state,
        ...HOST_PRESENTATION,
        hostId: undefined,
        platform: undefined,
        assignedClientId: undefined,
        terminalResetVersion: state.terminalResetVersion + (event.resetTerminal ? 1 : 0),
      };
  }
}
