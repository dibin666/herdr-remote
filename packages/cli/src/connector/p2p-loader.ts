// Lazy loader for `node-datachannel` (libdatachannel + libjuice + usrsctp).
//
// Loaded only when the host connector actually runs so CLI commands, TUI and
// updater never pay for or hold the native binary. If the platform lacks a
// prebuild (or HERDR_REMOTE_P2P=0), returns null and the connector degrades
// cleanly to relay-only mode.

import { createRequire } from 'node:module';
import {
  FRAME_TYPE_OUTPUT,
  type IceServerConfig,
  packStreamFrame,
  packStreamFrameV2,
  sanitizeClipboardRequestId,
  sanitizeClipboardText,
  sanitizeOpenLinkUrl,
} from 'herdr-remote-relay/protocol';
import type * as Ndc from 'node-datachannel';

export type NativePeerConnection = Pick<
  Ndc.PeerConnection,
  | 'close'
  | 'setRemoteDescription'
  | 'addRemoteCandidate'
  | 'onLocalDescription'
  | 'onLocalCandidate'
  | 'onStateChange'
  | 'onIceStateChange'
  | 'onDataChannel'
  | 'getSelectedCandidatePair'
>;

export type NativeDataChannel = Pick<
  Ndc.DataChannel,
  | 'getLabel'
  | 'close'
  | 'sendMessageBinary'
  | 'isOpen'
  | 'bufferedAmount'
  | 'onOpen'
  | 'onClosed'
  | 'onError'
  | 'onMessage'
>;

export type PeerConnectionFactory = (
  peerName: string,
  config: Ndc.RtcConfig,
) => NativePeerConnection;

const require = createRequire(import.meta.url);

let cachedFactory: PeerConnectionFactory | null | undefined;
let loggerInitialized = false;

function isHostP2pEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const flag = env.HERDR_REMOTE_P2P?.trim().toLowerCase();
  return flag !== '0' && flag !== 'false' && flag !== 'off';
}

export function loadPeerConnectionFactory(
  env: NodeJS.ProcessEnv = process.env,
): PeerConnectionFactory | null {
  if (!isHostP2pEnabled(env)) return null;
  if (cachedFactory !== undefined) return cachedFactory;
  try {
    const mod = require('node-datachannel') as typeof Ndc & { default?: typeof Ndc };
    const api = mod.PeerConnection ? mod : mod.default;
    if (!api?.PeerConnection) {
      cachedFactory = null;
      return null;
    }
    if (!loggerInitialized && typeof api.initLogger === 'function') {
      loggerInitialized = true;
      api.initLogger('Error', () => {
        // Silence libdatachannel's internal stderr chatter; failures surface through state callbacks.
      });
    }
    cachedFactory = (peerName, config) => new api.PeerConnection(peerName, config);
    return cachedFactory;
  } catch (error) {
    process.stderr.write(
      `herdr-remote host connector: P2P unavailable (${(error as Error).message}); using relay mode\n`,
    );
    cachedFactory = null;
    return null;
  }
}

/** Convert standard W3C IceServerConfig entries into libdatachannel's RtcConfig format. */
export function toNativeIceServers(
  servers: readonly IceServerConfig[],
): (string | Ndc.IceServer)[] {
  const result: (string | Ndc.IceServer)[] = [];
  for (const entry of servers) {
    const urls = Array.isArray(entry.urls) ? entry.urls : [entry.urls];
    for (const rawUrl of urls) {
      const url = rawUrl.trim();
      if (!url) continue;
      if (/^stuns?:/i.test(url)) {
        result.push(url);
        continue;
      }
      const turnMatch = /^(turns?):([^?]+)(?:\?(.*))?$/i.exec(url);
      if (!turnMatch) continue;
      const scheme = turnMatch[1].toLowerCase();
      const hostPort = turnMatch[2];
      const query = turnMatch[3] || '';
      const ipv6Match = /^\[([^\]]+)\](?::(\d+))?$/.exec(hostPort);
      let hostname: string;
      let portStr: string | undefined;
      if (ipv6Match) {
        hostname = ipv6Match[1];
        portStr = ipv6Match[2];
      } else {
        const colon = hostPort.lastIndexOf(':');
        hostname = colon === -1 ? hostPort : hostPort.slice(0, colon);
        portStr = colon === -1 ? undefined : hostPort.slice(colon + 1);
      }
      if (!hostname) continue;
      const defaultPort = scheme === 'turns' ? 5349 : 3478;
      const port = portStr ? Number.parseInt(portStr, 10) || defaultPort : defaultPort;
      const relayType: Ndc.RelayType =
        scheme === 'turns' ? 'TurnTls' : /transport=tcp/i.test(query) ? 'TurnTcp' : 'TurnUdp';
      result.push({
        hostname,
        port,
        ...(entry.username ? { username: entry.username } : {}),
        ...(entry.credential ? { password: entry.credential } : {}),
        relayType,
      });
    }
  }
  return result;
}

/** Per-stream host JSON messages that bypass the relay when P2P is direct. */
export const P2P_DIRECT_HOST_TYPES = new Set([
  'host_font_chunk',
  'host_font_subset_ready',
  'fs_list_response',
  'fs_download_ready',
  'fs_download_chunk',
  'fs_preview_response',
  'fs_mutation_done',
  'paste_file_ready',
  'paste_file_chunk_request',
  'open_link',
  'clipboard_write',
  'clipboard_read',
  'error',
]);

/** Normalize a host message to the exact browser-facing shape the relay emits. */
export function toBrowserJsonPayload(
  payload: Record<string, unknown>,
): Record<string, unknown> | null {
  const { clientId: _c, streamId: _s, ...rest } = payload;
  if (rest.type === 'open_link') {
    const url = sanitizeOpenLinkUrl(rest.url);
    return url ? { type: 'open_link', url } : null;
  }
  if (rest.type === 'clipboard_write') {
    const text = sanitizeClipboardText(rest.text);
    return text !== null ? { type: 'clipboard_write', text } : null;
  }
  if (rest.type === 'clipboard_read') {
    const requestId = sanitizeClipboardRequestId(rest.requestId);
    return requestId ? { type: 'clipboard_read', requestId } : null;
  }
  return rest;
}

export function packRelayOutput(
  streamId: string,
  payload: Buffer,
  streamIndex: number | null,
): Buffer {
  return streamIndex !== null
    ? packStreamFrameV2(FRAME_TYPE_OUTPUT, streamIndex, payload)
    : packStreamFrame('output', streamId, payload);
}

export function addCandidateSafe(
  pc: NativePeerConnection | null,
  candidate: string,
  mid: string,
): void {
  if (!pc || !candidate) return;
  try {
    pc.addRemoteCandidate(candidate, mid || '0');
  } catch {
    // Ignore mDNS (.local) or unsupported candidates; real IP/STUN pairs still connect.
  }
}

export function closeChannelAndPeer(
  dc: NativeDataChannel | null,
  pc: NativePeerConnection | null,
): void {
  if (dc) {
    try {
      dc.close();
    } catch {
      // Channel already closed or failing.
    }
  }
  if (pc) {
    try {
      pc.close();
    } catch {
      // PeerConnection already closed.
    }
  }
}
