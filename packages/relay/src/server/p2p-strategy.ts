// NAT-aware WebRTC P2P strategy engine (frp Analyzer + DCUtR SYNC inspired).
//
// Selects the hole-punching strategy from host NAT profile + observed/cached
// browser NAT class, computes RTT/2 start-delay compensation, and builds
// curated STUN/TURN ICE server lists (minting ephemeral coturn credentials).

import {
  DEFAULT_COMPANION_STUN_SERVERS,
  type HostP2pStatusPayload,
  type HostReadyP2pConfig,
  type IceServerConfig,
  P2P_MAX_ICE_SERVERS,
  P2P_MAX_RTT_MS,
  type P2pNatType,
  type P2pStrategy,
  sanitizeIceServers,
} from '../protocol/index.js';
import { P2pObservationStore, clientObservationKeys } from './p2p-observations.js';
import { mintTurnCredentials } from './turn-credentials.js';
import type { RelayClient, RelayContext, RelayHost } from './types.js';

export { P2pObservationStore, clientObservationKeys };

export const P2P_MAX_START_DELAY_MS = 250;
const COMPANION_STUN_WITH_RELAY = 4;
const COMPANION_STUN_WITHOUT_RELAY = 6;

export interface P2pStartDelays {
  hostStartDelayMs: number;
  browserStartDelayMs: number;
}

export interface StrategySelectionInput {
  hostProfile?: HostP2pStatusPayload | null;
  browserNatType?: P2pNatType;
  lastDirectStrategy?: P2pStrategy;
  browserSuspectedSymmetric?: boolean;
  failureCount?: number;
  birthdayFailures?: number;
  turnEnabled: boolean;
}

function isLoopbackOrWildcard(host: string): boolean {
  const lower = host.trim().toLowerCase();
  return (
    lower === '' ||
    lower === 'localhost' ||
    lower === '127.0.0.1' ||
    lower === '::1' ||
    lower === '[::1]' ||
    lower === '0.0.0.0' ||
    lower === '::'
  );
}

/** Format an IPv6 literal with brackets when building a stun: URI. */
function formatStunHost(host: string): string {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
}

/** Public hostname to advertise for the relay's built-in primary UDP STUN listener. */
export function resolveStunPublicHost(relay: RelayContext): string | null {
  const configured = relay.config.relay.stunHost.trim();
  if (configured && !isLoopbackOrWildcard(configured)) return configured;
  try {
    const parsed = new URL(relay.config.relay.publicUrl);
    if (parsed.hostname && !isLoopbackOrWildcard(parsed.hostname)) return parsed.hostname;
  } catch {
    // Public URL may be unset or malformed in local tests; omit relay STUN entry.
  }
  return null;
}

/** Secondary public IP/hostname for full 2-IP RFC 5780 STUN deployments. */
export function resolveStunAltPublicHost(relay: RelayContext): string | null {
  const configured = relay.config.relay.stunAltHost.trim();
  if (configured && !isLoopbackOrWildcard(configured)) return configured;
  if (relay.stunServer?.getPorts().altIpBound) {
    const altBind = relay.config.relay.stunAltBind.trim();
    if (altBind && !isLoopbackOrWildcard(altBind)) return altBind;
  }
  return null;
}

/** Whether ephemeral TURN REST credential minting is configured on this relay. */
export function isTurnConfigured(relay: RelayContext): boolean {
  return relay.config.relay.turnUrls.length > 0 && Boolean(relay.config.relay.turnSecret);
}

function isTurnEntry(entry: IceServerConfig): boolean {
  const urls = Array.isArray(entry.urls) ? entry.urls : [entry.urls];
  return urls.some((u) => /^turns?:/i.test(u));
}

function hasAnyTurnServer(relay: RelayContext): boolean {
  if (isTurnConfigured(relay)) return true;
  return sanitizeIceServers(relay.config.relay.iceServers).some(isTurnEntry);
}

function buildRelayStunServers(relay: RelayContext): IceServerConfig[] {
  const ports = relay.stunServer?.getPorts();
  if (!ports || ports.port <= 0) return [];
  const publicHost = resolveStunPublicHost(relay);
  if (!publicHost) return [];
  const primaryFormatted = formatStunHost(publicHost);
  const list: IceServerConfig[] = [{ urls: `stun:${primaryFormatted}:${ports.port}` }];
  if (ports.altPort > 0) {
    list.push({ urls: `stun:${primaryFormatted}:${ports.altPort}` });
  }
  const altHost = resolveStunAltPublicHost(relay);
  if (ports.altIpBound && altHost && altHost.toLowerCase() !== publicHost.toLowerCase()) {
    list.push({ urls: `stun:${formatStunHost(altHost)}:${ports.port}` });
  }
  return list;
}

function extractUrlStrings(entries: readonly IceServerConfig[]): string[] {
  const urls: string[] = [];
  for (const entry of entries) {
    if (Array.isArray(entry.urls)) urls.push(...entry.urls);
    else urls.push(entry.urls);
  }
  return urls;
}

function isDefaultCompanionPool(stunEntries: readonly IceServerConfig[]): boolean {
  if (stunEntries.length !== DEFAULT_COMPANION_STUN_SERVERS.length) return false;
  return stunEntries.every((entry, index) => entry.urls === DEFAULT_COMPANION_STUN_SERVERS[index]);
}

/** Build `host_ready.p2p` ICE server pool and companion STUN URL list. */
function buildHostReadyIceConfig(relay: RelayContext): {
  iceServers: IceServerConfig[];
  companionStunServers: string[];
} {
  const configured = sanitizeIceServers(relay.config.relay.iceServers);
  const relayStuns = buildRelayStunServers(relay);
  const seen = new Set<string>(extractUrlStrings(relayStuns));
  const iceServers: IceServerConfig[] = [...relayStuns];
  const companionStunServers: string[] = [];

  for (const entry of configured) {
    const urls = Array.isArray(entry.urls) ? entry.urls : [entry.urls];
    for (const url of urls) {
      if (/^stuns?:/i.test(url) && !companionStunServers.includes(url)) {
        companionStunServers.push(url);
      }
    }
    if (iceServers.length >= P2P_MAX_ICE_SERVERS) continue;
    if (urls.every((url) => seen.has(url))) continue;
    for (const url of urls) seen.add(url);
    iceServers.push(entry);
  }

  return { iceServers, companionStunServers };
}

export interface BuildPeerIceServersOptions {
  /** Omit relay's built-in STUN when host discovery proved its UDP port is unreachable (e.g. behind a tunnel/proxy). */
  includeRelayStun?: boolean;
}

/**
 * Build a curated per-peer ICE server list for a negotiation attempt:
 * reachable relay STUN (primary + altPort + optional altIP), balanced domestic
 * IPv4 + dual-stack IPv6 companion STUNs, plus freshly minted TURN credentials.
 */
export function buildPeerIceServers(
  relay: RelayContext,
  userId: string,
  nowMs?: number,
  options: BuildPeerIceServersOptions = {},
): IceServerConfig[] {
  const relayStuns = options.includeRelayStun === false ? [] : buildRelayStunServers(relay);
  const configured = sanitizeIceServers(relay.config.relay.iceServers);
  const turnMintEnabled = isTurnConfigured(relay);
  const staticTurns = configured.filter(isTurnEntry);
  const configuredStuns = configured.filter((entry) => !isTurnEntry(entry));

  // When using the default 6-server pool alongside reachable built-in STUN,
  // pick 2 domestic dual-stack (IPv4+IPv6) + 2 global dual-stack companions so
  // browsers in China discover direct domestic IPv6/IPv4 srflx without
  // detouring through rule-mode overseas proxies, while global peers get low-RTT STUN.
  const orderedCompanions =
    relayStuns.length > 0 && isDefaultCompanionPool(configuredStuns)
      ? [configuredStuns[0], configuredStuns[1], configuredStuns[3], configuredStuns[4]]
      : configuredStuns;

  const companionCap =
    relayStuns.length > 0 ? COMPANION_STUN_WITH_RELAY : COMPANION_STUN_WITHOUT_RELAY;
  const reservedForTurn = (turnMintEnabled ? 1 : 0) + staticTurns.length;
  const stunBudget = Math.max(0, P2P_MAX_ICE_SERVERS - reservedForTurn);

  const seen = new Set<string>();
  const result: IceServerConfig[] = [];
  const pushUnique = (entry: IceServerConfig, limit: number): boolean => {
    if (result.length >= limit) return false;
    const urls = Array.isArray(entry.urls) ? entry.urls : [entry.urls];
    if (urls.every((url) => seen.has(url))) return false;
    for (const url of urls) seen.add(url);
    result.push(entry);
    return true;
  };

  for (const stun of relayStuns) pushUnique(stun, stunBudget);
  let companionsAdded = 0;
  for (const stun of orderedCompanions) {
    if (companionsAdded >= companionCap) break;
    if (pushUnique(stun, stunBudget)) companionsAdded += 1;
  }

  for (const turn of staticTurns) pushUnique(turn, P2P_MAX_ICE_SERVERS);

  if (turnMintEnabled && relay.config.relay.turnSecret && result.length < P2P_MAX_ICE_SERVERS) {
    const creds = mintTurnCredentials({
      urls: relay.config.relay.turnUrls,
      secret: relay.config.relay.turnSecret,
      ttlSec: relay.config.relay.turnTtlSec,
      userId,
      nowMs,
    });
    result.push({
      urls: creds.urls.length === 1 ? creds.urls[0] : creds.urls,
      username: creds.username,
      credential: creds.credential,
    });
  }

  return result;
}

/** Update EWMA WS RTT estimate from one ping/pong sample. */
export function updateWsRtt(previousRttMs: number | undefined, sampleMs: number): number {
  const clamped = Math.max(0, Math.min(P2P_MAX_RTT_MS, sampleMs));
  if (previousRttMs === undefined || !Number.isFinite(previousRttMs)) {
    return Math.round(clamped);
  }
  return Math.round(previousRttMs * 0.7 + clamped * 0.3);
}

/**
 * DCUtR SYNC inspired RTT/2 start-delay compensation: hold the closer peer back
 * by `|browserRtt - hostRtt| / 2` (capped at 250ms) so both sides open NAT
 * pinholes at roughly the same instant.
 */
export function computeStartDelays(
  hostRttMs: number | undefined,
  browserRttMs: number | undefined,
): P2pStartDelays {
  if (
    hostRttMs === undefined ||
    browserRttMs === undefined ||
    !Number.isFinite(hostRttMs) ||
    !Number.isFinite(browserRttMs) ||
    hostRttMs < 0 ||
    browserRttMs < 0
  ) {
    return { hostStartDelayMs: 0, browserStartDelayMs: 0 };
  }
  const halfDiff = Math.round((browserRttMs - hostRttMs) / 2);
  if (halfDiff > 0) {
    return { hostStartDelayMs: Math.min(P2P_MAX_START_DELAY_MS, halfDiff), browserStartDelayMs: 0 };
  }
  if (halfDiff < 0) {
    return {
      hostStartDelayMs: 0,
      browserStartDelayMs: Math.min(P2P_MAX_START_DELAY_MS, -halfDiff),
    };
  }
  return { hostStartDelayMs: 0, browserStartDelayMs: 0 };
}

/** Choose the P2P hole-punching strategy from host NAT profile, browser NAT, and TURN availability. */
export function selectP2pStrategy({
  hostProfile,
  browserNatType,
  lastDirectStrategy,
  browserSuspectedSymmetric = false,
  failureCount = 0,
  birthdayFailures = 0,
  turnEnabled,
}: StrategySelectionInput): P2pStrategy {
  if (!hostProfile) return 'standard';
  const hostNat = hostProfile.natType;

  if (hostNat === 'udp_blocked') {
    return hostProfile.iceTcpEnabled ? 'tcp_preferred' : 'standard';
  }
  if (hostNat === 'symmetric_sequential') {
    return 'predict_host_ports';
  }
  if (hostNat === 'port_restricted' || hostNat === 'address_restricted') {
    const browserSymmetric =
      browserSuspectedSymmetric ||
      browserNatType === 'symmetric_sequential' ||
      browserNatType === 'symmetric_random';
    // Both 'open' and 'firewalled' mean the host has a routable global IPv6
    // address that supports dual-stack ICE simultaneous-open (e.g. 5G phones
    // with Symmetric NAT4 on IPv4 but direct IPv6). Only skip initial
    // dual-stack probing when the host has no IPv6 at all ('none') or when
    // this peer already succeeded via birthday_punch.
    const hostHasIpv6 = hostProfile.ipv6Status !== 'none';
    if (browserNatType === 'symmetric_random' && !hostHasIpv6) {
      return 'birthday_punch';
    }
    if (lastDirectStrategy === 'birthday_punch' && birthdayFailures < 2) {
      return 'birthday_punch';
    }
    if (browserSymmetric && failureCount >= 1 && birthdayFailures % 3 !== 2) {
      return 'birthday_punch';
    }
    return browserSymmetric ? 'predict_browser_ports' : 'standard';
  }
  if (hostNat === 'symmetric_random') {
    const hasUpnp = Boolean(hostProfile.upnpMapped?.udp || hostProfile.upnpMapped?.tcp);
    const hasOpenIpv6 = hostProfile.ipv6Status === 'open';
    if (browserNatType === 'symmetric_random' && !hasUpnp && !hasOpenIpv6 && !turnEnabled) {
      return 'skip_hopeless';
    }
  }
  return 'standard';
}

/** Plan strategy, RTT/2 start delays, and ICE servers for one host+browser pair. */
export function planP2pAttempt(
  relay: RelayContext,
  host: RelayHost,
  client: RelayClient,
  sessionId: string,
): {
  strategy: P2pStrategy;
  hostStartDelayMs: number;
  browserStartDelayMs: number;
  hostIceServers: IceServerConfig[];
  browserIceServers: IceServerConfig[];
  observedBrowserNat?: P2pNatType;
} {
  const observation = relay.p2pObservations.lookup(clientObservationKeys(client));
  const strategy = selectP2pStrategy({
    hostProfile: host.p2pStatus,
    browserNatType: observation.browserNatType,
    lastDirectStrategy: observation.lastDirectStrategy,
    browserSuspectedSymmetric: observation.suspectedSymmetric,
    failureCount: observation.failureCount,
    birthdayFailures: observation.birthdayFailures,
    turnEnabled: hasAnyTurnServer(relay),
  });
  const { hostStartDelayMs, browserStartDelayMs } = computeStartDelays(
    host.wsRttMs,
    client.wsRttMs,
  );
  const includeRelayStun = host.p2pStatus?.relayStunReachable !== false;
  const hostIceServers = buildPeerIceServers(relay, `host_${host.id}_${sessionId}`, undefined, {
    includeRelayStun,
  });
  const browserIceServers = buildPeerIceServers(
    relay,
    `client_${client.id}_${sessionId}`,
    undefined,
    { includeRelayStun },
  );
  return {
    strategy,
    hostStartDelayMs,
    browserStartDelayMs,
    hostIceServers,
    browserIceServers,
    observedBrowserNat: observation.browserNatType,
  };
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
