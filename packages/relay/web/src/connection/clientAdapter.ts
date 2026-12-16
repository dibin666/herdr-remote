/**
 * The client adapter: what the relay's JSON messages mean for this window, and
 * the messages it sends. The socket underneath is `RelaySocket`.
 */

import {
  CAPABILITY,
  type ClientClaimControlMessage,
  type ClientHelloMessage,
  type ClientReleaseControlMessage,
  type ClientResizeMessage,
  type ClientRole,
  type PaneActionKind,
  type ServerJsonMessage,
  type ServerReadyMessage,
} from '@protocol/messages';
import type { P2pBinaryChunkMeta } from '@protocol/p2p';
import { ClientE2eeTransport } from './e2ee';
import { P2pTransport } from './p2pTransport';
import { RelaySocket } from './relaySocket';
import { getWebRtcUnavailableReason } from './webrtcDial';

export class HerdrClientAdapter extends RelaySocket {
  private currentRole: ClientRole = 'viewer';
  private controllerId?: string | null;
  private hostId?: string;
  private assignedClientId?: string;

  public getRole(): ClientRole {
    return this.currentRole;
  }

  public getControllerId(): string | null | undefined {
    return this.controllerId;
  }

  public getHostId(): string | undefined {
    return this.hostId;
  }

  public getAssignedClientId(): string | undefined {
    return this.assignedClientId;
  }

  protected handleServerMessage(msg: ServerJsonMessage): void {
    switch (msg.type) {
      case 'ready': {
        this.reconnectAttempts = 0;
        this.setState('connected');
        this.currentRole = msg.role;
        this.controllerId = msg.controllerId;
        this.hostId = msg.hostId;
        this.assignedClientId = msg.clientId;
        this.emit('ready', msg);
        this.emit('roleChange', msg.role, msg.controllerId, msg.hostId, msg.clientId);
        if (typeof msg.clientCount === 'number') this.emit('peerCount', msg.clientCount);
        this.emit('terminalFont', msg.terminalFont ?? null);
        if (msg.e2eeSupported) this.e2ee.expectHandshake();
        this.applySessionP2p(msg);
        break;
      }

      case 'paired': {
        this.emit('paired', {
          token: msg.token,
          deviceId: msg.deviceId,
          hostId: msg.hostId,
          expiresAt: msg.expiresAt,
        });
        break;
      }

      case 'control_state': {
        this.currentRole = msg.role;
        this.controllerId = msg.controllerId;
        this.emit('controlState', msg.role, msg.controllerId);
        this.emit('roleChange', msg.role, msg.controllerId, this.hostId, this.assignedClientId);
        if (typeof msg.clientCount === 'number') this.emit('peerCount', msg.clientCount);
        break;
      }

      case 'host_reconnecting': {
        this.e2ee.reset();
        this.p2p.stop(true);
        this.temporaryFailureCode = 'host_reconnecting';
        this.setState(
          'reconnecting',
          'Herdr host is reconnecting',
          msg.code || 'host_reconnecting',
        );
        this.emit('hostReconnecting', msg.code);
        break;
      }

      case 'session_restarted': {
        this.e2ee.reset();
        if (msg.e2eeSupported) this.e2ee.expectHandshake();
        this.setState('reconnecting', 'Herdr session is restarting', 'session_restarted');
        this.emit(
          'sessionRestarted',
          msg.cols,
          msg.rows,
          msg.terminalPalette,
          msg.hostname,
          msg.platform,
          msg.shellProfile,
          msg.adminTerminalSupported,
          msg.hostVersion,
          msg.herdrPrefixKeys,
          msg.fileListSupported,
          msg.pasteStreamSupported,
          msg.paneActionsSupported,
          msg.paneReplySupported,
          msg.fileWriteSupported,
        );
        this.emit('terminalFont', msg.terminalFont ?? null);
        if (msg.e2eeSupported) this.e2ee.expectHandshake();
        this.applySessionP2p(msg);
        break;
      }

      case 'session_ready': {
        this.setState('connected');
        this.emit('sessionReady', msg);
        break;
      }

      case 'exit': {
        this.e2ee.runAfterInbound(() => this.emit('exit', msg.code, msg.reason));
        break;
      }

      case 'control_granted': {
        this.currentRole = 'controller';
        this.controllerId = this.assignedClientId || this.config.clientId;
        this.emit('controlGranted');
        this.emit(
          'roleChange',
          'controller',
          this.controllerId,
          this.hostId,
          this.assignedClientId,
        );
        break;
      }

      case 'error': {
        const temporary =
          msg.code === 'host_offline' ||
          msg.code === 'host_reconnecting' ||
          msg.code === 'host_reconnect_timeout' ||
          msg.code === 'rate_limited';
        if (temporary) {
          this.temporaryFailureCode = String(msg.code);
          this.setState('reconnecting', msg.message, String(msg.code));
        } else if (
          msg.code === 'auth_required' ||
          msg.code === 'unauthorized' ||
          msg.code === 'device_revoked' ||
          msg.code === 'invalid_handshake' ||
          msg.code === 'too_many_hosts' ||
          msg.code === 401 ||
          msg.code === 403
        ) {
          this.authFailureDetail = msg.message;
          this.authFailureCode = String(msg.code);
          this.setState('error', msg.message, this.authFailureCode);
        }
        this.emit('error', {
          code: msg.code,
          message: msg.message,
          ...(msg.requestId ? { requestId: msg.requestId } : {}),
        });
        break;
      }

      case 'paste_file_ready': {
        this.emit('pasteFileReady', msg.path, msg.requestId);
        break;
      }

      case 'paste_file_chunk_request': {
        this.emit('pasteFileChunkRequest', msg.requestId, msg.index);
        break;
      }

      case 'open_link': {
        this.emit('openLink', msg.url);
        break;
      }

      case 'clipboard_write': {
        this.emit('clipboardWrite', msg.text);
        break;
      }

      case 'clipboard_read': {
        this.emit('clipboardRead', msg.requestId);
        break;
      }

      case 'agent_status': {
        this.emit('agentStatus', msg);
        break;
      }

      case 'update_status': {
        this.emit('updateStatus', msg);
        break;
      }

      case 'terminal_font': {
        this.emit('terminalFont', msg.terminalFont ?? null);
        break;
      }

      case 'host_font_chunk': {
        this.emit('hostFontChunk', msg);
        break;
      }

      case 'host_font_subset_ready': {
        this.emit('hostFontSubset', msg);
        break;
      }

      case 'fs_list_response': {
        this.emit('fsListResponse', msg);
        break;
      }

      case 'fs_download_ready': {
        this.emit('fsDownloadReady', msg);
        break;
      }

      case 'fs_download_chunk': {
        this.emit('fsDownloadChunk', msg);
        break;
      }

      case 'fs_preview_response': {
        this.emit('fsPreviewResponse', msg);
        break;
      }

      case 'fs_mutation_done': {
        this.emit('fsMutationDone', msg);
        break;
      }

      case 'fs_upload_chunk_request': {
        this.emit('fsUploadChunkRequest', msg);
        break;
      }

      case 'p2p_retry_ready': {
        this.p2p.handleRetryReady(msg.p2p);
        break;
      }

      case 'p2p_signal': {
        this.p2p.handleSignal(msg.sessionId, msg.attemptId, msg.signal);
        break;
      }

      case 'p2p_state': {
        this.p2p.handleServerState(msg);
        break;
      }

      case 'p2p_cutover': {
        this.e2ee.runAfterInbound(() => this.p2p.handleCutover(msg.sessionId, msg.attemptId));
        break;
      }

      default:
        break;
    }
  }

  protected override handleBinaryChunk(meta: P2pBinaryChunkMeta, data: Uint8Array): void {
    if (meta.type === 'fs_download_chunk') {
      this.emit('fsDownloadChunk', {
        type: 'fs_download_chunk',
        requestId: meta.requestId,
        index: meta.index,
        data,
      });
    }
  }

  private applySessionP2p(msg: {
    p2p?: ServerReadyMessage['p2p'];
    relayMode?: 'local' | 'remote';
  }): void {
    if (msg.p2p?.enabled) {
      this.p2p.start(msg.p2p);
      return;
    }
    if (msg.relayMode === 'local') {
      this.p2p.setStaticMode('local');
      return;
    }
    const reason =
      msg.p2p && !msg.p2p.enabled
        ? 'p2p_disabled'
        : msg.relayMode === 'remote' && !P2pTransport.isBrowserSupported()
          ? getWebRtcUnavailableReason()
          : undefined;
    this.p2p.setStaticMode('relay', reason);
  }

  public sendHello(): void {
    const capabilities: string[] = [CAPABILITY.hostHandoff];
    if (P2pTransport.isBrowserSupported()) capabilities.push(CAPABILITY.p2pWebrtc);
    if (ClientE2eeTransport.isBrowserSupported()) capabilities.push(CAPABILITY.relayE2ee);
    const msg: ClientHelloMessage = {
      type: 'hello',
      protocol: 1,
      clientId: this.config.clientId,
      cols: this.terminalCols,
      rows: this.terminalRows,
      capabilities,
    };

    if (this.config.token) {
      msg.token = this.config.token;
    }
    if (this.config.pairCode) {
      msg.pairCode = this.config.pairCode;
    }

    this.sendJson(msg);
  }

  public claimControl(force: boolean = false): void {
    const msg: ClientClaimControlMessage = {
      type: 'claim_control',
      ...(force ? { force: true } : {}),
    };
    this.sendJson(msg);
  }

  public releaseControl(): void {
    const msg: ClientReleaseControlMessage = {
      type: 'release_control',
    };
    this.sendJson(msg);
  }

  public sendResize(cols: number, rows: number): void {
    this.terminalCols = cols;
    this.terminalRows = rows;

    const msg: ClientResizeMessage = {
      type: 'resize',
      cols,
      rows,
    };
    this.sendJson(msg);
  }

  public sendPasteFile(mime: string, dataBase64: string, name?: string): void {
    this.sendJson({
      type: 'paste_file',
      mime,
      dataBase64,
      ...(name === undefined ? {} : { name }),
    });
  }

  /** Announce a chunked upload the workstation then pulls a slice at a time. */
  public sendPasteFileBegin(requestId: string, mime: string, size: number, name?: string): void {
    this.sendJson({
      type: 'paste_file_begin',
      requestId,
      mime,
      size,
      ...(name === undefined ? {} : { name }),
    });
  }

  /** One slice of an upload, answering the workstation's pull. */
  public sendPasteFileChunk(requestId: string, index: number, dataBase64: string): void {
    this.sendJson({ type: 'paste_file_chunk', requestId, index, dataBase64 });
  }

  /** Send one upload slice as a raw 0x04 binary frame when direct P2P supports it. */
  public sendPasteFileChunkBinary(requestId: string, index: number, data: Uint8Array): boolean {
    return this.sendBinaryChunk({ type: 'paste_file_chunk', requestId, index }, data);
  }

  /** One slice of an announced terminal font file, by the file's hash. */
  public sendHostFontChunkRequest(sha256: string, index: number): void {
    this.sendJson({ type: 'host_font_chunk_request', sha256, index });
  }

  /** Cut `text`'s characters out of an announced large font. */
  public sendHostFontSubsetRequest(sha256: string, text: string, requestId: string): void {
    this.sendJson({ type: 'host_font_subset_request', sha256, text, requestId });
  }

  /** Ask the workstation to read its terminal's font settings again. */
  public sendHostFontRefresh(): void {
    this.sendJson({ type: 'host_font_refresh' });
  }

  /** Answer a `clipboard_read` with this window's own clipboard text. */
  public sendClipboardReadReply(requestId: string, text: string): void {
    this.sendJson({ type: 'clipboard_read_reply', requestId, text });
  }

  /** Ask the paired workstation to start its Herdr; see `ClientHerdrStartMessage`. */
  public sendHerdrStart(): void {
    this.sendJson({ type: 'herdr_start' });
  }

  /** Open an elevated PowerShell as a tab of the workstation's Herdr. */
  public sendAdminTabOpen(): void {
    this.sendJson({ type: 'admin_tab_open' });
  }

  /**
   * Act on one of the workstation's Herdr panes; see `ClientPaneActionMessage`.
   * The pane ids come from the host's own agent_status report, and the focus
   * every action implies moves every client attached to that Herdr.
   */
  public sendPaneAction(
    paneId: string,
    action: PaneActionKind,
    options?: { text?: string; submit?: boolean },
  ): void {
    if (action === 'reply') {
      this.sendJson({
        type: 'pane_action',
        paneId,
        action,
        ...(options?.text !== undefined ? { text: options.text } : {}),
        ...(options?.submit !== undefined ? { submit: options.submit } : {}),
      });
      return;
    }
    this.sendJson({ type: 'pane_action', paneId, action });
  }

  /**
   * What the terminal's working directory holds. `dir` moves relative to the
   * last listing: `'.'` re-reads it, `'..'` steps up, a name enters it.
   */
  public sendFsListRequest(requestId: string, dir?: string): void {
    this.sendJson({ type: 'fs_list_request', requestId, ...(dir ? { dir } : {}) });
  }

  /** Stage a download of the listed entries named `names`. */
  public sendFsDownloadRequest(requestId: string, names: string[]): void {
    this.sendJson({ type: 'fs_download_request', requestId, names });
  }

  /** One slice of a staged download, by index. */
  public sendFsDownloadChunkRequest(requestId: string, index: number): void {
    this.sendJson({ type: 'fs_download_chunk_request', requestId, index });
  }

  /** Read a listed file's text for the preview window. */
  public sendFsPreviewRequest(requestId: string, name: string): void {
    this.sendJson({ type: 'fs_preview_request', requestId, name });
  }

  /** Give a listed entry a new name in the same directory. */
  public sendFsRenameRequest(requestId: string, name: string, newName: string): void {
    this.sendJson({ type: 'fs_rename_request', requestId, name, newName });
  }

  /** Remove a listed entry. */
  public sendFsDeleteRequest(requestId: string, name: string): void {
    this.sendJson({ type: 'fs_delete_request', requestId, name });
  }

  /** Create a new folder inside the currently listed directory. */
  public sendFsMkdirRequest(requestId: string, name: string): void {
    this.sendJson({ type: 'fs_mkdir_request', requestId, name });
  }

  /** Announce a direct file upload into the currently listed directory. */
  public sendFsUploadBegin(
    requestId: string,
    name: string,
    size: number,
    overwrite?: boolean,
  ): void {
    this.sendJson({
      type: 'fs_upload_begin',
      requestId,
      name,
      size,
      ...(overwrite ? { overwrite: true } : {}),
    });
  }

  /** One slice of a direct directory upload, answering the workstation's pull. */
  public sendFsUploadChunk(requestId: string, index: number, dataBase64: string): void {
    this.sendJson({ type: 'fs_upload_chunk', requestId, index, dataBase64 });
  }
}
