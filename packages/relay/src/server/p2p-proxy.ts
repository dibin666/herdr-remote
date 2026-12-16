// Relay-side WebRTC P2P coordination, Trickle ICE signaling, AutoNAT v2 probing,
// and transport state synchronization.
//
// The relay never inspects direct DataChannel bytes; it pairs host and browser
// credentials, computes NAT-aware strategy + RTT/2 start delays, forwards
// sanitized Trickle ICE signals (dropping Clash Fake-IP / blocked candidates),
// runs SSRF-safe AutoNAT dial-back probes, and exposes telemetry for `/api/status`.

import crypto from 'node:crypto';
import {
  type ClientP2pReportMessage,
  type ClientP2pRetryMessage,
  type ClientP2pSignalMessage,
  type HostP2pCutoverMessage,
  type HostP2pReportMessage,
  type HostP2pSignalMessage,
  type HostP2pStatusMessage,
  type HostP2pStatusPayload,
  type HostP2pSessionParams,
  type HostReadyP2pConfig,
  type P2pBootstrapConfig,
  type P2pProbeCandidate,
  type P2pProbeResultEntry,
  type P2pStatePayload,
  type P2pTransportDetails,
  extractCandidateIp,
  isBirthdaySignalIpAllowed,
  isBlockedCandidateIp,
  isP2pFatalFallbackReason,
  isValidP2pAttemptId,
  isValidP2pSessionId,
  sanitizeHostP2pStatus,
  sanitizeP2pFallbackReason,
  sanitizeP2pNatType,
  sanitizeP2pSignal,
  sanitizeP2pStatePayload,
} from '../protocol/index.js';
import { probeHostCandidates } from './p2p-probe.js';
import {
  buildHostReadyIceConfig,
  clientObservationKeys,
  planP2pAttempt,
  resolveStunAltPublicHost,
  resolveStunPublicHost,
} from './p2p-strategy.js';
import { isOpen, jsonSend, randomId } from './sockets.js';
import type { RelayClient, RelayContext, RelayHost } from './types.js';

/** Rate-limit per-window direct-connect retry requests. */
const P2P_RETRY_WINDOW_MS = 60_000;
const P2P_RETRY_MAX_PER_WINDOW = 20;

/** Minimum interval between AutoNAT v2 dial-back probe runs per host. */
const HOST_PROBE_DEBOUNCE_MS = 5_000;

function generateP2pToken(): string {
  return crypto.randomBytes(24).toString('base64url');
}

function isP2pAvailable(relay: RelayContext, host: RelayHost, client: RelayClient): boolean {
  return Boolean(relay.p2pEnabled && host.p2pWebrtc && client.p2pWebrtc && host.p2pStatus?.ready);
}

/** Build `host_ready.p2p` payload advertising STUN endpoints, companion pool, and probe nonce. */
export function buildHostReadyP2pConfig(
  relay: RelayContext,
  host: RelayHost,
): HostReadyP2pConfig | undefined {
  if (!relay.p2pEnabled || !host.p2pWebrtc) return undefined;
  const ports = relay.stunServer?.getPorts();
  const stunHost = ports && ports.port > 0 ? resolveStunPublicHost(relay) : null;
  const stunAltHost = ports?.altIpBound ? resolveStunAltPublicHost(relay) : null;
  const { iceServers, companionStunServers } = buildHostReadyIceConfig(relay);

  return {
    enabled: true,
    ...(ports && ports.port > 0 ? { stunPort: ports.port } : {}),
    ...(ports && ports.altPort > 0 ? { stunAltPort: ports.altPort } : {}),
    ...(stunHost ? { stunHost } : {}),
    ...(stunAltHost ? { stunAltHost } : {}),
    iceServers,
    companionStunServers,
    ...(host.p2pProbeNonce ? { probeNonce: host.p2pProbeNonce } : {}),
  };
}

export interface PreparedP2pAttempt {
  sessionId: string;
  attemptId: string;
  hostParams: HostP2pSessionParams;
  browserBootstrap: P2pBootstrapConfig;
}

/**
 * Prepare a new WebRTC attempt for `client`, updating `client.transportMode`
 * and `client.p2pDetails` and returning paired host + browser payloads.
 */
export function prepareP2pAttempt(
  relay: RelayContext,
  host: RelayHost,
  client: RelayClient,
): PreparedP2pAttempt | null {
  if (!isP2pAvailable(relay, host, client)) return null;
  const sessionId = randomId('p2p');
  const attemptId = randomId('att');
  const token = generateP2pToken();
  const plan = planP2pAttempt(relay, host, client, sessionId);

  client.transportMode = plan.strategy === 'skip_hopeless' ? 'relay' : 'negotiating';
  client.p2pDetails = {
    strategy: plan.strategy,
    ...(host.p2pStatus?.natType ? { hostNatType: host.p2pStatus.natType } : {}),
    ...(plan.observedBrowserNat ? { browserNatType: plan.observedBrowserNat } : {}),
  };

  const hostParams: HostP2pSessionParams = {
    sessionId,
    attemptId,
    token,
    ...(client.ip ? { clientIp: client.ip } : {}),
    ...(typeof client.wsRttMs === 'number' ? { clientRttMs: client.wsRttMs } : {}),
    iceServers: plan.hostIceServers,
    ...(plan.hostStartDelayMs > 0 ? { startDelayMs: plan.hostStartDelayMs } : {}),
    strategy: plan.strategy,
  };

  const browserBootstrap: P2pBootstrapConfig = {
    enabled: true,
    attemptId,
    sessionId,
    token,
    iceServers: plan.browserIceServers,
    ...(plan.browserStartDelayMs > 0 ? { startDelayMs: plan.browserStartDelayMs } : {}),
    strategy: plan.strategy,
    ...(host.p2pStatus?.natType ? { hostNatType: host.p2pStatus.natType } : {}),
    relayFirst: true,
  };

  return { sessionId, attemptId, hostParams, browserBootstrap };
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

/** Send `p2p_prepare` to host BEFORE `p2p_retry_ready` to browser so signaling cannot race. */
function dispatchP2pAttempt(relay: RelayContext, host: RelayHost, client: RelayClient): void {
  if (!client.session || !isOpen(host.ws) || !isOpen(client.ws)) return;
  const prepared = prepareP2pAttempt(relay, host, client);
  if (!prepared) return;

  client.session.p2pSessionId = prepared.sessionId;
  client.session.p2pAttemptId = prepared.attemptId;
  client.session.p2pStrategy = prepared.hostParams.strategy;

  jsonSend(host.ws, {
    type: 'p2p_prepare',
    clientId: client.session.streamId,
    streamId: client.session.streamId,
    ...prepared.hostParams,
  });
  jsonSend(client.ws, {
    type: 'p2p_retry_ready',
    p2p: prepared.browserBootstrap,
  });
}

function probeCandidateSignature(candidates: readonly P2pProbeCandidate[] | undefined): string {
  if (!candidates || candidates.length === 0) return '';
  return candidates
    .map((c) => `${c.proto}:${c.ip}:${c.port}:${c.scope}`)
    .sort()
    .join('|');
}

function hostStatusMateriallyChanged(
  prev: HostP2pStatusPayload | undefined,
  next: HostP2pStatusPayload,
): boolean {
  if (!prev) return next.ready;
  return (
    (!prev.ready && next.ready) ||
    prev.natType !== next.natType ||
    prev.ipv6Status !== next.ipv6Status ||
    prev.iceTcpEnabled !== next.iceTcpEnabled ||
    prev.relayStunReachable !== next.relayStunReachable ||
    prev.upnpMapped?.udp !== next.upnpMapped?.udp ||
    prev.upnpMapped?.tcp !== next.upnpMapped?.tcp ||
    probeCandidateSignature(prev.probeCandidates) !== probeCandidateSignature(next.probeCandidates)
  );
}

function triggerHostAutoNatProbe(
  relay: RelayContext,
  host: RelayHost,
  candidates: readonly P2pProbeCandidate[],
): void {
  if (candidates.length === 0 || !host.p2pProbeNonce) return;
  const now = Date.now();
  if (host.p2pProbeInFlight) return;
  if (host.p2pLastProbeAt !== undefined && now - host.p2pLastProbeAt < HOST_PROBE_DEBOUNCE_MS) {
    return;
  }

  host.p2pProbeInFlight = true;
  host.p2pLastProbeAt = now;
  const expectedWs = host.ws;
  const nonce = host.p2pProbeNonce;

  void probeHostCandidates(candidates, {
    nonce,
    allowPrivateForTest: relay.allowPrivateP2pProbeForTest,
  })
    .then((rawResults) => {
      if (relay.hosts.get(host.id) !== host || host.ws !== expectedWs || !isOpen(expectedWs)) {
        return;
      }
      const results: P2pProbeResultEntry[] = rawResults.map((entry) => ({
        ip: entry.ip,
        port: entry.port,
        proto: entry.proto,
        reachable: entry.reachable,
        ...(entry.observedIp ? { observedIp: entry.observedIp } : {}),
      }));
      jsonSend(expectedWs, { type: 'p2p_probe_result', results });
    })
    .catch(() => {
      // Dial-back probing is best-effort; never disrupt the host WebSocket on socket errors.
    })
    .finally(() => {
      host.p2pProbeInFlight = false;
    });
}

export function handleHostP2pStatus(
  relay: RelayContext,
  host: RelayHost,
  message: HostP2pStatusMessage,
): void {
  if (!relay.p2pEnabled || !host.p2pWebrtc) return;
  const status = sanitizeHostP2pStatus(message, {
    allowLoopback: relay.allowPrivateP2pProbeForTest,
  });
  if (!status) return;

  const changed = hostStatusMateriallyChanged(host.p2pStatus, status);
  host.p2pStatus = status;

  if (status.probeCandidates && status.probeCandidates.length > 0) {
    triggerHostAutoNatProbe(relay, host, status.probeCandidates);
  }

  // Nudge eligible non-fatal relayed clients whenever host newly becomes ready
  // or materially updates NAT / UPnP / IPv6 / endpoint reachability.
  if (status.ready && changed) {
    for (const clientId of host.clients) {
      const client = relay.clients.get(clientId);
      if (
        client?.p2pWebrtc &&
        client.session &&
        client.transportMode === 'relay' &&
        !client.p2pDetails?.fatal
      ) {
        dispatchP2pAttempt(relay, host, client);
      }
    }
  }
}

export function handleClientP2pRetry(
  relay: RelayContext,
  host: RelayHost,
  client: RelayClient,
  message: ClientP2pRetryMessage,
): void {
  if (!allowP2pRetry(client)) return;
  const browserNatType = sanitizeP2pNatType(message.browserNatType);
  const reason = sanitizeP2pFallbackReason(message.reason);
  relay.p2pObservations.observeRetryHint(
    clientObservationKeys(client),
    browserNatType,
    reason,
    host.p2pStatus?.natType,
  );
  dispatchP2pAttempt(relay, host, client);
}

function validateSignalEnvelope(
  relay: RelayContext,
  host: RelayHost,
  client: RelayClient,
  message: { sessionId?: unknown; attemptId?: unknown; signal?: unknown },
) {
  if (!relay.p2pEnabled || !host.p2pWebrtc || !client.p2pWebrtc || !client.session) return null;
  if (!isValidP2pSessionId(message.sessionId) || !isValidP2pAttemptId(message.attemptId)) {
    return null;
  }
  if (
    message.sessionId !== client.session.p2pSessionId ||
    message.attemptId !== client.session.p2pAttemptId
  ) {
    return null;
  }
  const signal = sanitizeP2pSignal(message.signal);
  if (!signal) return null;
  const allowLoopback = relay.allowPrivateP2pProbeForTest;
  if (signal.kind === 'candidate') {
    const ip = extractCandidateIp(signal.candidate);
    if (!ip || isBlockedCandidateIp(ip, { allowLoopback, allowMdns: true })) return null;
  } else if (!isBirthdaySignalIpAllowed(signal, { allowLoopback })) {
    return null;
  }
  return { sessionId: message.sessionId, attemptId: message.attemptId, signal };
}

export function handleClientP2pSignal(
  relay: RelayContext,
  host: RelayHost,
  client: RelayClient,
  message: ClientP2pSignalMessage,
): void {
  const validated = validateSignalEnvelope(relay, host, client, message);
  if (!validated || !client.session || !isOpen(host.ws)) return;

  if (validated.signal.kind === 'candidate') {
    const detectedNat = relay.p2pObservations.observeBrowserCandidate(
      clientObservationKeys(client),
      validated.attemptId,
      validated.signal.candidate,
    );
    if (detectedNat) {
      client.p2pDetails = { ...client.p2pDetails, browserNatType: detectedNat };
    }
  }

  jsonSend(host.ws, {
    type: 'p2p_signal',
    clientId: client.session.streamId,
    streamId: client.session.streamId,
    sessionId: validated.sessionId,
    attemptId: validated.attemptId,
    signal: validated.signal,
  });
}

export function handleHostP2pSignal(
  relay: RelayContext,
  host: RelayHost,
  client: RelayClient,
  message: HostP2pSignalMessage,
): void {
  const validated = validateSignalEnvelope(relay, host, client, message);
  if (!validated || !isOpen(client.ws)) return;

  jsonSend(client.ws, {
    type: 'p2p_signal',
    sessionId: validated.sessionId,
    attemptId: validated.attemptId,
    signal: validated.signal,
  });
}

function applyP2pReport(
  relay: RelayContext,
  host: RelayHost,
  client: RelayClient,
  message: ClientP2pReportMessage | HostP2pReportMessage,
  origin: 'host' | 'client',
): { state: P2pStatePayload; sessionId?: string; attemptId?: string } | null {
  if (!client.session) return null;
  const parsed = sanitizeP2pStatePayload(message);
  if (!parsed) return null;

  const sessionId = isValidP2pSessionId(message.sessionId) ? message.sessionId : undefined;
  const attemptId = isValidP2pAttemptId(message.attemptId) ? message.attemptId : undefined;
  if (sessionId && client.session.p2pSessionId && sessionId !== client.session.p2pSessionId) {
    return null;
  }
  if (attemptId && client.session.p2pAttemptId && attemptId !== client.session.p2pAttemptId) {
    return null;
  }

  const prev = client.p2pDetails;
  const wasDirect = client.transportMode === 'direct';
  const keys = clientObservationKeys(client);
  const observed = relay.p2pObservations.lookup(keys);

  const strategy = parsed.strategy ?? prev?.strategy ?? client.session.p2pStrategy;
  const hostNatType = parsed.hostNatType ?? host.p2pStatus?.natType ?? prev?.hostNatType;
  const browserNatType = parsed.browserNatType ?? prev?.browserNatType ?? observed.browserNatType;

  const baseDetails: P2pTransportDetails = {
    ...(hostNatType ? { hostNatType } : {}),
    ...(browserNatType ? { browserNatType } : {}),
    ...(strategy ? { strategy } : {}),
  };

  let details: P2pTransportDetails = baseDetails;
  if (parsed.mode === 'direct') {
    const keepHostScope =
      origin === 'client' &&
      wasDirect &&
      (prev?.scope === 'upnp' || prev?.scope === 'custom') &&
      parsed.scope !== 'upnp' &&
      parsed.scope !== 'custom';
    const scope = keepHostScope
      ? prev.scope
      : (parsed.scope ?? (wasDirect ? prev?.scope : undefined));
    const protocol = parsed.protocol ?? (wasDirect ? prev?.protocol : undefined);
    const ipFamily = parsed.ipFamily ?? (wasDirect ? prev?.ipFamily : undefined);
    const candidateType = parsed.candidateType ?? (wasDirect ? prev?.candidateType : undefined);
    const rttMs = parsed.rttMs ?? (wasDirect ? prev?.rttMs : undefined);
    details = {
      ...baseDetails,
      ...(scope ? { scope } : {}),
      ...(protocol ? { protocol } : {}),
      ...(ipFamily ? { ipFamily } : {}),
      ...(candidateType ? { candidateType } : {}),
      ...(rttMs !== undefined ? { rttMs } : {}),
    };
    client.transportMode = 'direct';
  } else if (parsed.mode === 'relay') {
    const fallbackReason = parsed.fallbackReason;
    const fatal =
      parsed.fatal ?? (fallbackReason ? isP2pFatalFallbackReason(fallbackReason) : undefined);
    details = {
      ...baseDetails,
      ...(fallbackReason ? { fallbackReason } : {}),
      ...(fatal !== undefined ? { fatal } : {}),
    };
    client.transportMode = relay.relayMode === 'local' ? 'local' : 'relay';
  } else {
    client.transportMode = 'negotiating';
  }

  client.p2pDetails = details;
  const effectiveState: P2pStatePayload = { mode: parsed.mode, ...details };
  relay.p2pObservations.observeReport(
    keys,
    effectiveState,
    host.p2pStatus?.natType,
    attemptId ?? client.session.p2pAttemptId,
  );
  return { state: effectiveState, sessionId, attemptId };
}

export function handleClientP2pReport(
  relay: RelayContext,
  host: RelayHost,
  client: RelayClient,
  message: ClientP2pReportMessage,
): void {
  const applied = applyP2pReport(relay, host, client, message, 'client');
  if (!applied || !client.session) return;
  if (isOpen(host.ws) && host.p2pWebrtc) {
    jsonSend(host.ws, {
      type: 'p2p_state',
      clientId: client.session.streamId,
      streamId: client.session.streamId,
      ...(applied.sessionId ? { sessionId: applied.sessionId } : {}),
      ...(applied.attemptId ? { attemptId: applied.attemptId } : {}),
      ...applied.state,
    });
  }
}

export function handleHostP2pReport(
  relay: RelayContext,
  host: RelayHost,
  client: RelayClient,
  message: HostP2pReportMessage,
): void {
  const applied = applyP2pReport(relay, host, client, message, 'host');
  if (!applied) return;
  if (isOpen(client.ws) && client.p2pWebrtc) {
    jsonSend(client.ws, {
      type: 'p2p_state',
      ...(applied.sessionId ? { sessionId: applied.sessionId } : {}),
      ...(applied.attemptId ? { attemptId: applied.attemptId } : {}),
      ...applied.state,
    });
  }
}

export function forwardHostP2pCutover(client: RelayClient, message: HostP2pCutoverMessage): void {
  if (!client.ws || !isOpen(client.ws)) return;
  if (!isValidP2pSessionId(message.sessionId)) return;
  const attemptId = isValidP2pAttemptId(message.attemptId) ? message.attemptId : undefined;
  jsonSend(client.ws, {
    type: 'p2p_cutover',
    sessionId: message.sessionId,
    ...(attemptId ? { attemptId } : {}),
  });
}
