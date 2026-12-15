// The browser's own connection state. Wire messages are defined once, in the
// relay's protocol module (`@protocol/messages`, `@protocol/terminal`, `@protocol/p2p`).

export type { P2pTransportDetails, TransportMode } from '@protocol/p2p';

export type ConnectionState =
  | 'disconnected'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'error';

export interface ConnectionConfig {
  wsUrl: string;
  token?: string;
  pairCode?: string;
  clientId: string;
  autoReconnect: boolean;
  reconnectIntervalMs: number;
  maxReconnectAttempts: number;
  pingIntervalMs: number;
}
