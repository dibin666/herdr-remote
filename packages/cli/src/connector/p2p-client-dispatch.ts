// Validates and dispatches browser JSON messages arriving directly over a
// WebRTC DataChannel, enforcing the same bounds and rate limits the relay
// applies on the proxied WebSocket path.

import {
  type ClientJsonMessage,
  FS_REQUEST_ID,
  type P2pBinaryChunkMeta,
  PASTE_FILE_MIME,
  type PaneActionKind,
  type RelayFsRequestMessage,
  sanitizeClipboardRequestId,
  sanitizeClipboardText,
  sanitizePaneReplyText,
  sanitizePasteFileName,
} from 'herdr-remote-relay/protocol';
import type { PasteUploads } from '../pasted-files.js';
import type { FontServer } from './font-server.js';
import type { HostFiles } from './host-files.js';
import type { Sessions } from './sessions.js';
import type { ToolForward } from './tool-forward.js';

const MIN_COLS = 20;
const MIN_ROWS = 6;
const MAX_DIMENSION = 500;
const HERDR_START_REPEAT_MS = 3_000;
const ADMIN_TAB_REPEAT_MS = 1_000;
const FONT_REFRESH_REPEAT_MS = 2_000;
const FS_LIST_REPEAT_MS = 200;
const MAX_PANE_ID_LENGTH = 128;
const MAX_FONT_SUBSET_TEXT_BYTES = 32 * 1024;

export interface P2pDispatchTargets {
  sessions: Sessions;
  font: FontServer;
  files: HostFiles;
  pasteUploads: PasteUploads;
  tools: ToolForward;
  openAdminTab(streamId: string): Promise<void> | undefined;
  runPaneAction(
    streamId: string,
    message: { paneId: string; action: PaneActionKind; text?: string; submit?: boolean },
  ): Promise<void> | undefined;
  sendDirectJson(streamId: string, payload: unknown): void;
}

interface RateState {
  herdrStartAt?: number;
  adminTabAt?: number;
  fontRefreshAt?: number;
  fsListAt?: number;
}

function clampDim(value: unknown, fallback: number, min: number): number {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(MAX_DIMENSION, Math.floor(num)));
}

export class P2pClientDispatcher {
  private readonly rates = new Map<string, RateState>();

  constructor(private readonly targets: P2pDispatchTargets) {}

  drop(streamId: string): void {
    this.rates.delete(streamId);
  }

  clear(): void {
    this.rates.clear();
  }

  /** Route a raw 0x04 binary chunk frame directly without Base64 round-trip. */
  dispatchBinaryChunk(streamId: string, meta: P2pBinaryChunkMeta, data: Buffer): void {
    if (meta.type !== 'paste_file_chunk') return;
    this.targets.pasteUploads.chunkBytes(streamId, meta.requestId, meta.index, data);
  }

  private rateFor(streamId: string): RateState {
    let state = this.rates.get(streamId);
    if (!state) {
      state = {};
      this.rates.set(streamId, state);
    }
    return state;
  }

  dispatch(streamId: string, rawText: string): void {
    let message: ClientJsonMessage;
    try {
      message = JSON.parse(rawText) as ClientJsonMessage;
    } catch {
      // Malformed JSON on DataChannel is dropped without tearing down the session.
      return;
    }
    if (!message || typeof message !== 'object' || typeof message.type !== 'string') return;
    const now = Date.now();

    switch (message.type) {
      case 'ping':
        this.targets.sendDirectJson(streamId, { type: 'pong' });
        return;

      case 'resize':
        this.targets.sessions.resize({
          type: 'resize',
          clientId: streamId,
          streamId,
          cols: clampDim(message.cols, 80, MIN_COLS),
          rows: clampDim(message.rows, 24, MIN_ROWS),
        });
        return;

      case 'herdr_start': {
        const rate = this.rateFor(streamId);
        if (rate.herdrStartAt && now - rate.herdrStartAt < HERDR_START_REPEAT_MS) return;
        rate.herdrStartAt = now;
        void this.targets.sessions.startHerdrFor(streamId);
        return;
      }

      case 'admin_tab_open': {
        const rate = this.rateFor(streamId);
        if (rate.adminTabAt && now - rate.adminTabAt < ADMIN_TAB_REPEAT_MS) return;
        rate.adminTabAt = now;
        void this.targets.openAdminTab(streamId);
        return;
      }

      case 'pane_action': {
        const paneId =
          typeof message.paneId === 'string' ? message.paneId.slice(0, MAX_PANE_ID_LENGTH) : '';
        const action = message.action;
        if (action === 'reply') {
          const text = sanitizePaneReplyText(message.text);
          if (!paneId || text === null) return;
          void this.targets.runPaneAction(streamId, {
            paneId,
            action: 'reply',
            text,
            submit: message.submit !== false,
          });
          return;
        }
        if (
          !paneId ||
          (action !== 'focus' &&
            action !== 'approve' &&
            action !== 'reject' &&
            action !== 'interrupt')
        ) {
          return;
        }
        void this.targets.runPaneAction(streamId, { paneId, action });
        return;
      }

      case 'clipboard_read_reply': {
        const requestId = sanitizeClipboardRequestId(message.requestId);
        const text = sanitizeClipboardText(message.text);
        if (requestId && text !== null) {
          this.targets.tools.resolveClipboardReadReply(requestId, text);
        }
        return;
      }

      case 'host_font_refresh': {
        const rate = this.rateFor(streamId);
        if (rate.fontRefreshAt && now - rate.fontRefreshAt < FONT_REFRESH_REPEAT_MS) return;
        rate.fontRefreshAt = now;
        this.targets.font.refresh();
        return;
      }

      case 'host_font_chunk_request': {
        if (typeof message.sha256 !== 'string' || !Number.isInteger(message.index)) return;
        this.targets.font.sendChunk(streamId, { sha256: message.sha256, index: message.index });
        return;
      }

      case 'host_font_subset_request': {
        if (
          typeof message.sha256 !== 'string' ||
          typeof message.requestId !== 'string' ||
          typeof message.text !== 'string' ||
          Buffer.byteLength(message.text, 'utf8') > MAX_FONT_SUBSET_TEXT_BYTES
        ) {
          return;
        }
        this.targets.font.sendSubset(streamId, {
          sha256: message.sha256,
          requestId: message.requestId,
          text: message.text,
        });
        return;
      }

      case 'paste_file': {
        const name =
          message.mime === PASTE_FILE_MIME ? sanitizePasteFileName(message.name) : undefined;
        this.targets.pasteUploads.handle(streamId, {
          type: 'paste_file',
          clientId: streamId,
          streamId,
          mime: message.mime,
          dataBase64: message.dataBase64,
          ...(name ? { name } : {}),
        });
        return;
      }

      case 'paste_file_begin': {
        const name =
          message.mime === PASTE_FILE_MIME ? sanitizePasteFileName(message.name) : undefined;
        this.targets.pasteUploads.handle(streamId, {
          type: 'paste_file_begin',
          clientId: streamId,
          streamId,
          requestId: message.requestId,
          mime: message.mime,
          size: message.size,
          ...(name ? { name } : {}),
        });
        return;
      }

      case 'paste_file_chunk': {
        this.targets.pasteUploads.handle(streamId, {
          type: 'paste_file_chunk',
          clientId: streamId,
          streamId,
          requestId: message.requestId,
          index: message.index,
          dataBase64: message.dataBase64,
        });
        return;
      }

      case 'fs_list_request': {
        if (typeof message.requestId !== 'string' || !FS_REQUEST_ID.test(message.requestId)) return;
        const rate = this.rateFor(streamId);
        if (rate.fsListAt && now - rate.fsListAt < FS_LIST_REPEAT_MS) return;
        rate.fsListAt = now;
        void this.targets.files.handle(streamId, {
          ...message,
          clientId: streamId,
          streamId,
        } as RelayFsRequestMessage);
        return;
      }

      case 'fs_download_request':
      case 'fs_download_chunk_request':
      case 'fs_preview_request':
      case 'fs_rename_request':
      case 'fs_delete_request':
      case 'fs_mkdir_request':
      case 'fs_upload_begin':
      case 'fs_upload_chunk': {
        if (typeof message.requestId !== 'string' || !FS_REQUEST_ID.test(message.requestId)) return;
        void this.targets.files.handle(streamId, {
          ...message,
          clientId: streamId,
          streamId,
        } as RelayFsRequestMessage);
        return;
      }

      default:
        return;
    }
  }
}
