// Relay-side WebTransport (HTTP/3 QUIC) direct-connect coordination.
//
// The relay never inspects direct QUIC payloads; it authenticates the host and
// browser, stores the host's advertised endpoints + certificate SHA-256 hash,
// mints short-lived per-attempt session tokens, passes the browser's IP to the
// host for best-effort NAT pinhole packets, and tracks each window's transport
// state for fallback and the admin dashboard.

import crypto from 'node:crypto';
import {
  type ClientP2pTransportMessage,
  type HostP2pCutoverMessage,
  type HostP2pEndpointsMessage,
  type IceServerConfig,
  P2P_MAX_ICE_SERVERS,
  type P2pBootstrapConfig,
  isValidP2pCertHash,
  isValidP2pSessionId,
  sanitizeIceServers,
  sanitizeP2pEndpointScope,
  sanitizeP2pEndpoints,
  sanitizeP2pIpVersion,
  sanitizeP2pProtocol,
  sanitizeP2pReason,
} from '../protocol/index.js';
import { isOpen, jsonSend, randomId } from './sockets.js';
import type { RelayClient, RelayContext, RelayHost } from './types.js';

/** Rate-limit per-window direct-connect retry requests. */
const P2P_RETRY_WINDOW_MS = 60_000;
const P2P_RETRY_MAX_PER_WINDOW = 20;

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
 * The STUN servers this relay hands to hosts: the built-in STUN endpoint first
 * (when enabled and publicly named), followed by configured STUN servers.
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

export function generateP2pToken(): string {
  return crypto.randomBytes(24).toString('base64url');
}

export function isP2pAvailable(relay: RelayContext, host: RelayHost, client: RelayClient): boolean {
  return Boolean(
    relay.p2pEnabled &&
      host.p2pWebtransport &&
      client.p2pWebtransport &&
      host.p2pCertHash &&
      host.p2pEndpoints &&
      host.p2pEndpoints.length > 0,
  );
}

export function buildP2pBootstrap(
  relay: RelayContext,
  host: RelayHost,
  client: RelayClient,
  sessionId: string | undefined,
  token: string | undefined,
): P2pBootstrapConfig | undefined {
  if (!sessionId || !token || !isP2pAvailable(relay, host, client)) return undefined;
  return {
    enabled: true,
    sessionId,
    token,
    certHash: host.p2pCertHash as string,
    endpoints: host.p2pEndpoints ?? [],
    connectTimeoutMs: relay.config.relay.p2pConnectTimeoutMs,
  };
}

function allowP2pRetry(client: RelayClient, now = Date.now()): boolean {
  if (!client.p2pRetryWindow || now - client.p2pRetryWindow.startedAt >= P2P_RETRY_WINDOW_MS) {
    client.p2pRetryWindow = { startedAt: now, count: 1 };
    return true;
  }
  if (client.p2pRetryWindow.count >= P2P_RETRY_MAX_PER_WINDOW) return false;
  client.p2pRetryWindow.count += 1;
  return true;
}

function dispatchRetryAttempt(relay: RelayContext, host: RelayHost, client: RelayClient): void {
  if (!isP2pAvailable(relay, host, client) || !client.session) return;
  if (!isOpen(host.ws) || !isOpen(client.ws)) return;
  const sessionId = randomId('p2p');
  const token = generateP2pToken();
  client.session.p2pSessionId = sessionId;
  jsonSend(host.ws, {
    type: 'p2p_prepare',
    clientId: client.session.streamId,
    streamId: client.session.streamId,
    sessionId,
    token,
    ...(client.ip ? { clientIp: client.ip } : {}),
  });
  const p2p = buildP2pBootstrap(relay, host, client, sessionId, token);
  if (p2p) jsonSend(client.ws, { type: 'p2p_retry_ready', p2p });
}

export function handleHostP2pEndpoints(
  relay: RelayContext,
  host: RelayHost,
  message: HostP2pEndpointsMessage,
): void {
  if (!host.p2pWebtransport) return;
  const hadEndpoints = Boolean(host.p2pCertHash && host.p2pEndpoints?.length);
  if (!isValidP2pCertHash(message.certHash)) return;
  const endpoints = sanitizeP2pEndpoints(message.endpoints);
  host.p2pCertHash = message.certHash;
  host.p2pEndpoints = endpoints;

  // If a browser connected before the host finished its initial endpoint discovery,
  // kick off a background direct-upgrade attempt now that endpoints are known.
  if (!hadEndpoints && endpoints.length > 0 && relay.p2pEnabled) {
    for (const clientId of host.clients) {
      const client = relay.clients.get(clientId);
      if (client && client.transportMode === 'relay' && client.p2pWebtransport && client.session) {
        dispatchRetryAttempt(relay, host, client);
      }
    }
  }
}

export function handleClientP2pRetry(
  relay: RelayContext,
  host: RelayHost,
  client: RelayClient,
): void {
  if (!allowP2pRetry(client)) return;
  dispatchRetryAttempt(relay, host, client);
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
    client.p2pEndpointScope = sanitizeP2pEndpointScope(message.endpointScope);
    client.p2pProtocol = sanitizeP2pProtocol(message.protocol) ?? 'quic';
    client.p2pIpVersion = sanitizeP2pIpVersion(message.ipVersion);
    client.p2pFallbackReason = undefined;
  } else {
    client.p2pEndpointScope = undefined;
    client.p2pProtocol = undefined;
    client.p2pIpVersion = undefined;
    client.p2pFallbackReason = reason;
  }

  if (isOpen(host.ws) && host.p2pWebtransport) {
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
