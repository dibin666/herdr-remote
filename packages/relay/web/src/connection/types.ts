// The browser's own connection state. Wire messages are defined once, in the
// relay's protocol module (`@protocol/messages`, `@protocol/terminal`, `@protocol/p2p`).

export type { P2pTransportDetails, TransportMode } from '@protocol/p2p';

export type ConnectionState =
  | 'disconnected'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'error';

export interface E2eeStatus {
  /** True once ECDH + HKDF completed and relay frames are end-to-end encrypted. */
  active: boolean;
  /** Deterministic 6-character Safety Fingerprint (SAS) derived from both public keys. */
  fingerprint?: string;
  /** True when a `#e2ee=` pairing pre-shared key was bound into HKDF. */
  pskBound?: boolean;
}

export interface ConnectionConfig {
  wsUrl: string;
  token?: string;
  pairCode?: string;
  /** Optional 256-bit base64url pre-shared key from `#e2ee=` URL fragment. */
  e2eeKey?: string;
  clientId: string;
  autoReconnect: boolean;
  reconnectIntervalMs: number;
  maxReconnectAttempts: number;
  pingIntervalMs: number;
}
