// Browser WebTransport racing dialer with scope-tiered Happy Eyeballs and
// SHA-256 certificate hash pinning (no WebRTC required).

import type { P2pDirectEndpoint, P2pEndpointScope } from '@protocol/p2p';

/** Stagger between endpoint scope tiers so LAN/VPN/IPv6 beat slower paths. */
const TIER_STAGGER_MS = 60;

const SCOPE_ORDER: readonly P2pEndpointScope[] = ['custom', 'lan', 'vpn', 'ipv6', 'upnp', 'stun'];

interface BrowserWebTransportStream {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
}

export interface BrowserWebTransport {
  readonly ready: Promise<void>;
  readonly closed: Promise<unknown>;
  createBidirectionalStream(): Promise<BrowserWebTransportStream>;
  close(closeInfo?: { closeCode?: number; reason?: string }): void;
}

export type BrowserWebTransportConstructor = new (
  url: string,
  options?: {
    serverCertificateHashes?: Array<{ algorithm: 'sha-256'; value: BufferSource }>;
  },
) => BrowserWebTransport;

export function getWebTransportCtor(): BrowserWebTransportConstructor | null {
  const ctor = (globalThis as { WebTransport?: unknown }).WebTransport;
  return typeof ctor === 'function' ? (ctor as BrowserWebTransportConstructor) : null;
}

export function decodeBase64Sha256(base64: string): Uint8Array<ArrayBuffer> | null {
  try {
    const raw = atob(base64);
    if (raw.length !== 32) return null;
    const bytes = new Uint8Array(new ArrayBuffer(32));
    for (let i = 0; i < 32; i += 1) bytes[i] = raw.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

export function orderEndpoints(endpoints: readonly P2pDirectEndpoint[]): P2pDirectEndpoint[] {
  return [...endpoints].sort((a, b) => SCOPE_ORDER.indexOf(a.scope) - SCOPE_ORDER.indexOf(b.scope));
}

export interface DialRaceHandle {
  promise: Promise<{ wt: BrowserWebTransport; endpoint: P2pDirectEndpoint } | null>;
  cancel(): void;
}

export function startEndpointRace(
  ctor: BrowserWebTransportConstructor,
  endpoints: readonly P2pDirectEndpoint[],
  certHashBytes: Uint8Array<ArrayBuffer>,
): DialRaceHandle {
  const activeDials = new Set<BrowserWebTransport>();
  const dialTimers: Array<ReturnType<typeof setTimeout>> = [];
  let settled = false;
  let cancelled = false;
  let resolveRace!: (
    value: { wt: BrowserWebTransport; endpoint: P2pDirectEndpoint } | null,
  ) => void;

  const clearTimers = () => {
    for (const timer of dialTimers) clearTimeout(timer);
    dialTimers.length = 0;
  };

  const closeAllExcept = (winner?: BrowserWebTransport) => {
    for (const pending of activeDials) {
      if (pending === winner) continue;
      try {
        pending.close();
      } catch {
        // Losing or cancelled WebTransport is already closing.
      }
    }
    activeDials.clear();
  };

  const finish = (winner: { wt: BrowserWebTransport; endpoint: P2pDirectEndpoint } | null) => {
    if (settled) return;
    settled = true;
    clearTimers();
    closeAllExcept(winner?.wt);
    resolveRace(winner);
  };

  const promise = new Promise<{ wt: BrowserWebTransport; endpoint: P2pDirectEndpoint } | null>(
    (resolve) => {
      resolveRace = resolve;
    },
  );

  let remaining = endpoints.length;
  const onFailure = (wt?: BrowserWebTransport) => {
    if (wt) {
      activeDials.delete(wt);
      try {
        wt.close();
      } catch {
        // Failed WebTransport already closed.
      }
    }
    remaining -= 1;
    if (remaining <= 0) finish(null);
  };

  const seenScopes: P2pEndpointScope[] = [];
  for (const endpoint of endpoints) {
    let tier = seenScopes.indexOf(endpoint.scope);
    if (tier === -1) {
      tier = seenScopes.length;
      seenScopes.push(endpoint.scope);
    }
    const launch = () => {
      if (settled || cancelled) return;
      let wt: BrowserWebTransport;
      try {
        wt = new ctor(endpoint.url, {
          serverCertificateHashes: [{ algorithm: 'sha-256', value: certHashBytes }],
        });
      } catch {
        onFailure();
        return;
      }
      activeDials.add(wt);
      wt.ready.then(
        () => {
          if (settled || cancelled) {
            try {
              wt.close();
            } catch {
              // Stale winner already closed.
            }
            return;
          }
          finish({ wt, endpoint });
        },
        () => onFailure(wt),
      );
    };
    if (tier === 0) {
      launch();
    } else {
      dialTimers.push(setTimeout(launch, tier * TIER_STAGGER_MS));
    }
  }

  return {
    promise,
    cancel() {
      cancelled = true;
      finish(null);
    },
  };
}
