// The browser side of the relay: a window's WebSocket, from its hello and
// pairing to every message and keystroke it sends after.

import type { IncomingMessage } from 'node:http';
import type { RawData } from 'ws';
import {
  CAPABILITY,
  type ClientHelloMessage,
  type ClientJsonMessage,
  FRAME_TYPE_INPUT,
  PROTOCOL_VERSION,
  packStreamFrame,
  packStreamFrameV2,
  sanitizeClipboardRequestId,
  sanitizeClipboardText,
  sanitizePaneReplyText,
} from '../protocol/index.js';
import { forwardClientE2eeAck, forwardClientE2eeMsg } from './e2ee-proxy.js';
import { requestPasteFile, requestPasteFileBegin, requestPasteFileChunk } from './paste-proxy.js';
import { handleClientP2pReport, handleClientP2pRetry, handleClientP2pSignal } from './p2p-proxy.js';
import { updateWsRtt } from './p2p-strategy.js';
import { requestFontChunk, requestFontSubset } from './font-proxy.js';
import {
  requestFsChunk,
  requestFsDelete,
  requestFsDownload,
  requestFsList,
  requestFsMkdir,
  requestFsPreview,
  requestFsRename,
  requestFsUploadBegin,
  requestFsUploadChunk,
} from './fs-proxy.js';
import {
  allowClientHandshake,
  allowPairGuess,
  clientAddress,
  recordPairFailure,
} from './requests.js';
import {
  MIN_SESSION_COLS,
  MIN_SESSION_ROWS,
  beginHostReconnect,
  broadcastControlState,
  detachClient,
  startSession,
} from './sessions.js';
import {
  clampDimension,
  closeSocket,
  isOpen,
  jsonSend,
  parseJson,
  randomId,
  rejectHandshake,
  sendWsPing,
} from './sockets.js';
import { enqueueDelayedSend, notifyHostClientCount } from './transport.js';
import type { RelayClient, RelayContext, RelaySocket } from './types.js';

/** A window's socket between its connection and its hello, and the record after. */
interface PendingClient {
  ws: RelaySocket;
  req: IncomingMessage;
  authenticated: boolean;
  client?: RelayClient;
}

/** A window asks to start its workstation's Herdr at most this often. */
const HERDR_START_REPEAT_MS = 3_000;

/** A window asks its workstation to re-read the terminal font at most this often. */
const FONT_REFRESH_REPEAT_MS = 2_000;

/** A window opens an administrator tab at most this often. */
const ADMIN_TAB_REPEAT_MS = 1_000;

/** Pane ids come from the host's own report; this caps what can be echoed back. */
const MAX_PANE_ID_LENGTH = 128;

export function handleClientConnection(
  relay: RelayContext,
  ws: RelaySocket,
  req: IncomingMessage,
): void {
  const pending: PendingClient = { ws, req, authenticated: false };
  const deadline = setTimeout(() => {
    if (!pending.authenticated) closeSocket(ws, 1008, 'client hello timeout');
  }, 10000);
  ws.isAlive = true;
  ws.on('pong', () => {
    ws.isAlive = true;
    const now = Date.now();
    if (pending.client) {
      pending.client.lastSeenAt = now;
      pending.client.lastPingAt = new Date(now).toISOString();
      if (typeof ws.lastPingSentAt === 'number') {
        pending.client.wsRttMs = updateWsRtt(pending.client.wsRttMs, now - ws.lastPingSentAt);
        ws.lastPingSentAt = undefined;
      }
    }
  });
  ws.on('ping', () => {
    ws.isAlive = true;
    if (pending.client) {
      pending.client.lastSeenAt = Date.now();
      pending.client.lastPingAt = new Date().toISOString();
    }
  });
  ws.on('message', (raw: RawData, isBinary: boolean) => {
    if (!pending.authenticated) {
      if (isBinary) return rejectHandshake(ws, 'client hello must be JSON');
      const message = parseJson<ClientHelloMessage>(raw.toString());
      if (message?.type !== 'hello' || message.protocol !== PROTOCOL_VERSION)
        return rejectHandshake(ws, 'invalid client hello');
      if (!allowClientHandshake(relay, req))
        return rejectHandshake(ws, 'too many connection attempts', 'rate_limited');
      let device: { deviceId: string; hostId: string } | null = null;
      let paired: ReturnType<typeof relay.auth.completePairing> = null;
      if (message.pairCode) {
        if (!allowPairGuess(relay, req))
          return rejectHandshake(ws, 'too many pairing attempts', 'rate_limited');
        paired = relay.auth.completePairing(message.pairCode);
        if (!paired) recordPairFailure(relay);
      }
      if (paired) device = paired;
      else if (message.token) device = relay.auth.authenticateDevice(message.token);
      if (!device)
        return rejectHandshake(ws, 'valid device token or pairing code required', 'auth_required');
      const host = relay.hosts.get(device.hostId);
      if (!host || host.reconnecting || !isOpen(host.ws))
        return rejectHandshake(
          ws,
          'paired Herdr host is offline',
          host?.reconnecting ? 'host_reconnecting' : 'host_offline',
        );

      // Two tabs of one browser are separate windows with their own PTY sessions,
      // not rivals. Nothing is retired here: each connection gets its own stream
      // without evicting existing clients.
      if (host.clients.size >= relay.config.relay.maxClientsPerHost)
        return rejectHandshake(ws, 'host client limit reached', 'too_many_clients');
      clearTimeout(deadline);
      relay.finishHandshake(ws);
      const clientId = randomId('client');
      const client: RelayClient = {
        id: clientId,
        ws,
        hostId: host.id,
        deviceId: device.deviceId,
        // Stable per browser profile; used to recognise a reconnect from the
        // same browser rather than a genuinely separate viewer.
        browserClientId:
          typeof message.clientId === 'string' ? message.clientId.slice(0, 128) : null,
        handoffCapable:
          Array.isArray(message.capabilities) &&
          message.capabilities.includes(CAPABILITY.hostHandoff),
        p2pWebrtc:
          Array.isArray(message.capabilities) &&
          message.capabilities.includes(CAPABILITY.p2pWebrtc),
        relayE2ee:
          Array.isArray(message.capabilities) &&
          message.capabilities.includes(CAPABILITY.relayE2ee),
        transportMode: relay.relayMode === 'local' ? 'local' : 'relay',
        session: null,
        // Every paired window gets its own interactive PTY session. Pairing
        // is the permission boundary; once a device is through it, every
        // window can type into its own terminal.
        role: 'controller',
        controllerId: null,
        connectedAt: new Date().toISOString(),
        connectedAtMs: Date.now(),
        lastSeenAt: Date.now(),
        lastPingAt: null,
        bytesReceived: 0,
        bytesSent: 0,
        ip: clientAddress(relay, req),
        userAgent: String(req.headers['user-agent'] || '').slice(0, 256),
        cols: clampDimension(message.cols, 80),
        rows: clampDimension(message.rows, 24),
      };
      client.controllerId = null;
      // Persist how this device identifies itself so the operator dashboard
      // can name it in the revoke list instead of showing a bare device id.
      relay.auth.noteDeviceSeen(device.deviceId, { userAgent: client.userAgent, ip: client.ip });
      pending.authenticated = true;
      pending.client = client;
      relay.clients.set(client.id, client);
      host.clients.add(client.id);
      relay.metrics.syncClientTransports(relay.clients.values());
      notifyHostClientCount(host);
      ws.isAlive = true;
      if (paired)
        jsonSend(ws, {
          type: 'paired',
          token: paired.token,
          deviceId: paired.deviceId,
          hostId: paired.hostId,
          expiresAt: paired.expiresAtIso,
        });
      // Start the host session (sending `session_start` with P2P params) BEFORE
      // delivering `ready` to the browser so an immediate WebRTC offer cannot
      // race ahead of host session setup.
      const p2p = startSession(relay, host, client);
      // Expose the relay-assigned connection id so clients can distinguish
      // their own controller lease from another device's lease. The browser
      // supplied clientId identifies a device, not this live WebSocket.
      jsonSend(ws, {
        type: 'ready',
        role: client.role,
        // There is no controller to name: every window has full input. The
        // field stays in the message for clients built against protocol 1,
        // which read it to decide whether somebody else held the lease — and
        // `null` is exactly the answer that means "nobody does".
        controllerId: null,
        hostId: host.id,
        hostname: host.hostname,
        platform: host.platform,
        ...(host.shellProfile ? { shellProfile: host.shellProfile } : {}),
        adminTerminalSupported: host.adminTabsAvailable,
        fileListSupported: host.fsBrowse,
        fileWriteSupported: host.fsWrite,
        pasteStreamSupported: host.pasteStream,
        paneActionsSupported: host.paneActions,
        paneReplySupported: host.paneReply,
        clientId: client.id,
        // Delivered with `ready`, before the first PTY byte, so the terminal
        // is painted in the host's colors from its very first frame.
        terminalPalette: host.terminalPalette || null,
        terminalFont: host.terminalFont || null,
        clientCount: host.clients.size,
        hostVersion: host.version,
        ...(host.herdrPrefixKeys ? { herdrPrefixKeys: host.herdrPrefixKeys } : {}),
        relayMode: relay.relayMode,
        ...(p2p ? { p2p } : {}),
        ...(client.session?.e2ee ? { e2eeSupported: true } : {}),
      });
      if (host.agentStatus) jsonSend(ws, host.agentStatus);
      if (host.updateStatus) jsonSend(ws, host.updateStatus);
      broadcastControlState(relay, host);
      sendWsPing(ws);
      return;
    }
    if (pending.client) handleClientMessage(relay, pending.client, raw, isBinary);
  });
  ws.on('close', () => {
    clearTimeout(deadline);
    if (pending.client) detachClient(relay, pending.client, { notify: true });
  });
  ws.on('error', () => {});
}

function handleClientMessage(
  relay: RelayContext,
  client: RelayClient,
  raw: RawData,
  isBinary: boolean,
): void {
  client.lastSeenAt = Date.now();
  const host = relay.hosts.get(client.hostId);
  if (!host) {
    detachClient(relay, client, { notify: true, reason: 'host_offline' });
    return;
  }
  if (isBinary) {
    // The server keeps ws's default binaryType, so a binary frame is one Buffer.
    const bytes = raw as Buffer;
    if (bytes.length > relay.config.relay.maxPayloadBytes) return;
    if (!client.session) return;
    // Each window owns its own PTY session, so input is stamped with the
    // client's dedicated stream id or streamIndex.
    const frame =
      host.binaryFrameV2 && typeof client.session.streamIndex === 'number'
        ? packStreamFrameV2(FRAME_TYPE_INPUT, client.session.streamIndex, bytes)
        : packStreamFrame('input', client.session.streamId, bytes);
    if (isOpen(host.ws)) {
      const doSend = () => {
        if (!isOpen(host.ws)) return;
        try {
          host.ws.send(frame);
          client.bytesReceived += bytes.length;
          relay.metrics.recordIn(bytes.length, host.id);
        } catch {
          beginHostReconnect(relay, host, 'host_send_failed');
        }
      };
      if (relay.devLatencyMs > 0) enqueueDelayedSend(relay, host.ws, doSend);
      else doSend();
    }
    return;
  }
  // Untrusted: each branch reads only the fields its message type defines.
  const message = parseJson<ClientJsonMessage>(raw.toString());
  if (!message) {
    jsonSend(client.ws, { type: 'error', code: 'invalid_json', message: 'message must be JSON' });
    return;
  }
  if (message.type === 'ping') {
    client.lastPingAt = new Date().toISOString();
    jsonSend(client.ws, { type: 'pong' });
  } else if (message.type === 'resize') {
    // Each client owns its own PTY session, so resizing directly forwards
    // the new geometry for this client's stream to the host.
    client.cols = clampDimension(message.cols, client.cols);
    client.rows = clampDimension(message.rows, client.rows);
    if (client.session) {
      client.session.cols = client.cols;
      client.session.rows = client.rows;
      if (isOpen(host.ws)) {
        jsonSend(host.ws, {
          type: 'resize',
          clientId: client.session.streamId,
          streamId: client.session.streamId,
          cols: Math.max(MIN_SESSION_COLS, client.cols),
          rows: Math.max(MIN_SESSION_ROWS, client.rows),
        });
      }
    }
  } else if (message.type === 'herdr_start') {
    // The window's own workstation, and nobody else's: `host` was fixed by
    // the device token at handshake, and nothing in this message can name
    // another one. The host starts Herdr as its own user, at its own socket.
    // Repeats are dropped — one click is enough, and the host shares a
    // start between windows anyway.
    if (!client.session) {
      jsonSend(client.ws, {
        type: 'error',
        code: 'no_session',
        message: 'terminal session is not ready',
      });
      return;
    }
    const now = Date.now();
    if (client.herdrStartAt && now - client.herdrStartAt < HERDR_START_REPEAT_MS) return;
    client.herdrStartAt = now;
    if (isOpen(host.ws)) {
      jsonSend(host.ws, {
        type: 'herdr_start',
        clientId: client.session.streamId,
        streamId: client.session.streamId,
      });
    }
  } else if (message.type === 'admin_tab_open') {
    // Routed like herdr_start. The host runs the fixed elevated PowerShell of
    // its own broker; nothing in this message chooses what starts.
    if (!client.session || !isOpen(host.ws)) return;
    if (!host.adminTabsAvailable) {
      jsonSend(client.ws, {
        type: 'error',
        code: 'admin_terminal_unsupported',
        message: 'Update the host connector to open administrator terminals.',
      });
      return;
    }
    // A double tap is one request; a second tab needs a second, later tap.
    const now = Date.now();
    if (client.adminTabAt && now - client.adminTabAt < ADMIN_TAB_REPEAT_MS) return;
    client.adminTabAt = now;
    jsonSend(host.ws, {
      type: 'admin_tab_open',
      clientId: client.session.streamId,
      streamId: client.session.streamId,
    });
  } else if (message.type === 'pane_action') {
    // Routed like admin_tab_open: only the workstation this window is paired
    // to, and only when it said it can act on panes. The pane ids a window
    // can name all came from this host's own agent_status report.
    if (!client.session || !isOpen(host.ws)) return;
    if (client.role !== 'controller') {
      jsonSend(client.ws, {
        type: 'error',
        code: 'controller_required',
        message: 'this window is a viewer and cannot act on agents',
      });
      return;
    }
    const paneId =
      typeof message.paneId === 'string' ? message.paneId.slice(0, MAX_PANE_ID_LENGTH) : '';
    const action = message.action;
    if (action === 'reply') {
      if (!host.paneReply) {
        jsonSend(client.ws, {
          type: 'error',
          code: 'pane_actions_unsupported',
          message: 'Update the host connector to reply to agents.',
        });
        return;
      }
      const text = sanitizePaneReplyText(message.text);
      if (!paneId || text === null) return;
      jsonSend(host.ws, {
        type: 'pane_action',
        clientId: client.session.streamId,
        streamId: client.session.streamId,
        paneId,
        action: 'reply',
        text,
        submit: message.submit !== false,
      });
      return;
    }
    if (!host.paneActions) {
      jsonSend(client.ws, {
        type: 'error',
        code: 'pane_actions_unsupported',
        message: 'Update the host connector to act on agents.',
      });
      return;
    }
    if (
      !paneId ||
      (action !== 'focus' && action !== 'approve' && action !== 'reject' && action !== 'interrupt')
    )
      return;
    jsonSend(host.ws, {
      type: 'pane_action',
      clientId: client.session.streamId,
      streamId: client.session.streamId,
      paneId,
      action,
    });
  } else if (message.type === 'host_font_chunk_request') {
    requestFontChunk(host, client, message);
  } else if (message.type === 'host_font_subset_request') {
    requestFontSubset(host, client, message);
  } else if (message.type === 'host_font_refresh') {
    // Same routing as herdr_start: only the workstation this window is
    // bound to, and only what it offered. Repeats inside the window are
    // dropped; the answer is broadcast to every window anyway.
    if (!client.session || !isOpen(host.ws)) return;
    const now = Date.now();
    if (client.fontRefreshAt && now - client.fontRefreshAt < FONT_REFRESH_REPEAT_MS) return;
    client.fontRefreshAt = now;
    jsonSend(host.ws, {
      type: 'host_font_refresh',
      clientId: client.session.streamId,
      streamId: client.session.streamId,
    });
  } else if (message.type === 'fs_list_request') {
    requestFsList(host, client, message);
  } else if (message.type === 'fs_download_request') {
    requestFsDownload(host, client, message);
  } else if (message.type === 'fs_download_chunk_request') {
    requestFsChunk(host, client, message);
  } else if (message.type === 'fs_preview_request') {
    requestFsPreview(host, client, message);
  } else if (message.type === 'fs_rename_request') {
    requestFsRename(host, client, message);
  } else if (message.type === 'fs_delete_request') {
    requestFsDelete(host, client, message);
  } else if (message.type === 'fs_mkdir_request') {
    requestFsMkdir(host, client, message);
  } else if (message.type === 'fs_upload_begin') {
    requestFsUploadBegin(host, client, message);
  } else if (message.type === 'fs_upload_chunk') {
    requestFsUploadChunk(host, client, message);
  } else if (message.type === 'claim_control') {
    // Control is no longer a lease. Answering the old request keeps clients
    // built against the previous protocol working.
    client.role = 'controller';
    jsonSend(client.ws, { type: 'control_granted' });
  } else if (message.type === 'release_control') {
    // Nothing to release: the window keeps its input either way, and saying
    // so beats a silence an older client would wait on.
    jsonSend(client.ws, { type: 'control_state', role: 'controller', controllerId: null });
  } else if (message.type === 'clipboard_read_reply') {
    // The window's answer to its own session's clipboard_read goes back to
    // the workstation it is paired with; the host matches it to the shim call
    // by requestId.
    const requestId = sanitizeClipboardRequestId(message.requestId);
    const text = sanitizeClipboardText(message.text);
    // A reply without its session has nobody waiting on the host side.
    if (!requestId || text === null || !client.session || !isOpen(host.ws)) return;
    jsonSend(host.ws, {
      type: 'clipboard_read_reply',
      clientId: client.session.streamId,
      streamId: client.session.streamId,
      requestId,
      text,
    });
  } else if (message.type === 'paste_file') {
    requestPasteFile(host, client, message);
  } else if (message.type === 'paste_file_begin') {
    requestPasteFileBegin(host, client, message);
  } else if (message.type === 'paste_file_chunk') {
    requestPasteFileChunk(host, client, message);
  } else if (message.type === 'p2p_retry') {
    handleClientP2pRetry(relay, host, client, message);
  } else if (message.type === 'p2p_signal') {
    handleClientP2pSignal(relay, host, client, message);
  } else if (message.type === 'p2p_report') {
    handleClientP2pReport(relay, host, client, message);
  } else if (message.type === 'e2ee_ack') {
    forwardClientE2eeAck(host, client, message);
  } else if (message.type === 'e2ee_msg') {
    forwardClientE2eeMsg(relay, host, client, message);
  }
}
