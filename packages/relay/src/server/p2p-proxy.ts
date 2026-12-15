// Relay-side WebRTC P2P signaling and transport coordination.
//
// The relay never inspects DTLS/SCTP payloads; it only authenticates the two
// peers (host and browser), hands them ICE servers + a session nonce, forwards
// sanitized SDP/ICE messages between the owning stream and host, and tracks
// each window's active transport mode for fallback and the admin dashboard.

import {
  type ClientP2pSignalMessage,
  type ClientP2pTransportMessage,
  type HostP2pCutoverMessage,
  type HostP2pSignalMessage,
  type IceServerConfig,
  P2P_MAX_ICE_SERVERS,
  type P2pBootstrapConfig,
  isValidP2pSessionId,
  sanitizeCandidateType,
  sanitizeIceServers,
  sanitizeP2pIpVersion,
  sanitizeP2pProtocol,
  sanitizeP2pReason,
  sanitizeP2pSignal,
} from '../protocol/index.js';
import { isOpen, jsonSend } from './sockets.js';
import type { RelayClient, RelayContext, RelayHost } from './types.js';

/** Generous per-window signaling budget for Trickle ICE + occasional retries. */
const P2P_SIGNAL_WINDOW_MS = 30_000;
const P2P_SIGNAL_MAX_PER_WINDOW = 160;

function isLoopbackOrWildcard(host: string): boolean {
  const lower = host.toLowerCase();
  return (
    lower === 'localhost' ||
    lower === '127.0.0.1' ||
    lower === '::1' ||
    lower === '[::1]' ||
    lower === '0.0.0.0' ||
    lower === '::'
  );
}

/** Public hostname to advertise for the relay's built-in UDP STUN listener. */
function resolveStunPublicHost(relay: RelayContext): string | null {
  const configured = relay.config.relay.stunHost.trim();
  if (configured && !isLoopbackOrWildcard(configured)) return configured;
  try {
    const parsed = new URL(relay.config.relay.publicUrl);
    if (parsed.hostname && !isLoopbackOrWildcard(parsed.hostname)) return parsed.hostname;
  } catch {
    // Public URL may be unset or malformed in local tests; fall back to configured STUN list.
  }
  return null;
}

/** Format an IPv6 literal with brackets when building a stun: URI. */
function formatStunHost(host: string): string {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
}

/**
 * The ICE servers this relay hands to hosts and browsers: the built-in STUN
 * endpoint first (when enabled and publicly named), followed by configured servers.
 */
export function resolveRelayIceServers(relay: RelayContext): IceServerConfig[] {
  const list: IceServerConfig[] = [];
  const stunAddr = relay.stunServer?.address();
  if (stunAddr && stunAddr.port > 0) {
    const publicHost = resolveStunPublicHost(relay);
    if (publicHost) {
      list.push({ urls: `stun:${formatStunHost(publicHost)}:${stunAddr.port}` });
    }
  }
  for (const server of sanitizeIceServers(relay.config.relay.iceServers)) {
    if (list.length >= P2P_MAX_ICE_SERVERS) break;
    list.push(server);
  }
  return list;
}

export function isP2pAvailable(relay: RelayContext, host: RelayHost, client: RelayClient): boolean {
  return Boolean(relay.p2pEnabled && host.p2pWebrtc && client.p2pWebrtc);
}

export function buildP2pBootstrap(
  relay: RelayContext,
  host: RelayHost,
  client: RelayClient,
  sessionId: string | undefined,
): P2pBootstrapConfig | undefined {
  if (!sessionId || !isP2pAvailable(relay, host, client)) return undefined;
  return {
    enabled: true,
    sessionId,
    iceServers: resolveRelayIceServers(relay),
    connectTimeoutMs: relay.config.relay.p2pConnectTimeoutMs,
  };
}

function allowP2pSignal(client: RelayClient, now = Date.now()): boolean {
  if (!client.p2pSignalWindow || now - client.p2pSignalWindow.startedAt >= P2P_SIGNAL_WINDOW_MS) {
    client.p2pSignalWindow = { startedAt: now, count: 1 };
    return true;
  }
  if (client.p2pSignalWindow.count >= P2P_SIGNAL_MAX_PER_WINDOW) return false;
  client.p2pSignalWindow.count += 1;
  return true;
}

export function forwardClientP2pSignal(
  relay: RelayContext,
  host: RelayHost,
  client: RelayClient,
  message: ClientP2pSignalMessage,
): void {
  if (!isP2pAvailable(relay, host, client) || !client.session || !isOpen(host.ws)) return;
  if (!allowP2pSignal(client)) return;
  if (!isValidP2pSessionId(message.sessionId)) return;
  const signal = sanitizeP2pSignal(message.signal);
  if (!signal) return;
  jsonSend(host.ws, {
    type: 'p2p_signal',
    clientId: client.session.streamId,
    streamId: client.session.streamId,
    sessionId: message.sessionId,
    signal,
  });
}

export function forwardHostP2pSignal(client: RelayClient, message: HostP2pSignalMessage): void {
  if (!client.ws || !isOpen(client.ws)) return;
  if (!isValidP2pSessionId(message.sessionId)) return;
  const signal = sanitizeP2pSignal(message.signal);
  if (!signal) return;
  jsonSend(client.ws, {
    type: 'p2p_signal',
    sessionId: message.sessionId,
    signal,
  });
}

export function forwardHostP2pCutover(client: RelayClient, message: HostP2pCutoverMessage): void {
  if (!client.ws || !isOpen(client.ws)) return;
  if (!isValidP2pSessionId(message.sessionId)) return;
  jsonSend(client.ws, {
    type: 'p2p_cutover',
    sessionId: message.sessionId,
  });
}

export function handleClientP2pTransport(
  relay: RelayContext,
  host: RelayHost,
  client: RelayClient,
  message: ClientP2pTransportMessage,
): void {
  if (!client.session) return;
  const mode = message.mode === 'direct' ? 'direct' : message.mode === 'relay' ? 'relay' : null;
  if (!mode) return;
  const sessionId = isValidP2pSessionId(message.sessionId) ? message.sessionId : undefined;
  const reason = sanitizeP2pReason(message.reason);

  client.transportMode =
    mode === 'direct' ? 'direct' : relay.relayMode === 'local' ? 'local' : 'relay';
  if (mode === 'direct') {
    client.p2pCandidateType = sanitizeCandidateType(message.candidateType);
    client.p2pProtocol = sanitizeP2pProtocol(message.protocol);
    client.p2pIpVersion = sanitizeP2pIpVersion(message.ipVersion);
  } else {
    client.p2pCandidateType = undefined;
    client.p2pProtocol = undefined;
    client.p2pIpVersion = undefined;
  }

  if (isOpen(host.ws) && host.p2pWebrtc) {
    jsonSend(host.ws, {
      type: 'p2p_transport',
      clientId: client.session.streamId,
      streamId: client.session.streamId,
      ...(sessionId ? { sessionId } : {}),
      mode,
      ...(reason ? { reason } : {}),
    });
  }
}
