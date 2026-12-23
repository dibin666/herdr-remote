// Routes JSON messages received from the relay WebSocket to the connector's
// subsystems so HostConnector stays focused on socket lifecycle and keepalive.

import type { HostReadyP2pConfig, RelayToHostMessage } from 'herdr-remote-relay/protocol';
import type { PasteUploads } from '../pasted-files.js';
import { openAdminTabFor } from './admin-tab.js';
import type { HostE2eeManager } from './e2ee.js';
import type { FontServer } from './font-server.js';
import type { HostFiles } from './host-files.js';
import { runPaneActionFor } from './pane-action.js';
import type { P2pClientDispatcher } from './p2p-client-dispatch.js';
import type { P2pPeers } from './p2p-peers.js';
import type { Sessions } from './sessions.js';
import type { ToolForward } from './tool-forward.js';
import { streamOf } from './wire.js';

const AUTH_ERROR_CODES = [
  'relay_password_required',
  'host_auth_failed',
  'invalid_host_credentials',
];

export interface RelayMessageTargets {
  socketPath: string;
  language?: string;
  sessions: Sessions;
  font: FontServer;
  files: HostFiles;
  pasteUploads: PasteUploads;
  tools: ToolForward;
  e2ee: HostE2eeManager;
  p2p: P2pPeers;
  p2pDispatch: P2pClientDispatcher;
  onAuthFailure(): void;
  onHostReady(message: {
    clientCount?: number;
    capabilities?: unknown;
    p2p?: HostReadyP2pConfig;
  }): void;
  onClientCount(value: unknown): void;
  onSessionStart(
    message: Extract<RelayToHostMessage, { type: 'session_start' }>,
  ): Promise<void> | undefined;
}

export function dispatchRelayMessage(
  targets: RelayMessageTargets,
  message: RelayToHostMessage,
): Promise<void> | undefined {
  switch (message.type) {
    case 'error':
      if ((message as { clientId?: string }).clientId) return undefined;
      if (AUTH_ERROR_CODES.includes(message.code)) targets.onAuthFailure();
      process.stderr.write(
        `herdr-remote host connector: relay rejected the connection: ${message.message || message.code}\n`,
      );
      return undefined;
    case 'host_ready':
      targets.onHostReady(message);
      return undefined;
    case 'client_count':
      targets.onClientCount(message.clientCount);
      return undefined;
    case 'session_start':
      return targets.onSessionStart(message);
    case 'herdr_start':
      return targets.sessions.startHerdrFor(streamOf(message));
    case 'admin_tab_open':
      return openAdminTabFor(streamOf(message), {
        socketPath: targets.socketPath,
        language: targets.language,
        send: (payload) => targets.p2p.sendJson(payload),
      });
    case 'pane_action':
      return runPaneActionFor(streamOf(message), message, {
        socketPath: targets.socketPath,
        language: targets.language,
        send: (payload) => targets.p2p.sendJson(payload),
      });
    case 'session_stop': {
      const streamId = streamOf(message);
      if (streamId) {
        targets.e2ee.drop(streamId);
        targets.p2p.drop(streamId);
        targets.p2pDispatch.drop(streamId);
        targets.sessions.stop(streamId);
      }
      targets.pasteUploads.drop(streamId);
      targets.files.drop(streamId);
      return undefined;
    }
    case 'session_pause': {
      const streamId = streamOf(message);
      if (streamId) targets.sessions.setOutputPaused(streamId, 'relay_flow', true);
      return undefined;
    }
    case 'session_resume': {
      const streamId = streamOf(message);
      if (streamId) targets.sessions.setOutputPaused(streamId, 'relay_flow', false);
      return undefined;
    }
    case 'e2ee_ack':
      targets.e2ee.handleAck(message);
      return undefined;
    case 'e2ee_msg':
      targets.e2ee.handleRelayMsg(message);
      return undefined;
    case 'p2p_probe_result':
      targets.p2p.handleProbeResult(message);
      return undefined;
    case 'p2p_prepare':
      targets.p2p.handlePrepare(message);
      return undefined;
    case 'p2p_signal':
      targets.p2p.handleSignal(message);
      return undefined;
    case 'p2p_state':
      targets.p2p.handleState(message);
      return undefined;
    case 'resize':
      targets.sessions.resize(message);
      return undefined;
    case 'paste_file':
    case 'paste_file_begin':
    case 'paste_file_chunk':
      targets.pasteUploads.handle(streamOf(message), message);
      return undefined;
    case 'fs_list_request':
    case 'fs_download_request':
    case 'fs_download_chunk_request':
    case 'fs_preview_request':
    case 'fs_rename_request':
    case 'fs_delete_request':
    case 'fs_mkdir_request':
    case 'fs_upload_begin':
    case 'fs_upload_chunk':
      return targets.files.handle(streamOf(message), message);
    case 'clipboard_read_reply':
      targets.tools.resolveClipboardReadReply(message.requestId, message.text);
      return undefined;
    case 'host_font_chunk_request':
      targets.font.sendChunk(streamOf(message), message);
      return undefined;
    case 'host_font_subset_request':
      targets.font.sendSubset(streamOf(message), message);
      return undefined;
    case 'host_font_refresh':
      targets.font.refresh();
      return undefined;
    default:
      return undefined;
  }
}
