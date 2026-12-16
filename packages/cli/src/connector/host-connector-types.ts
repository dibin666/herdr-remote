// Options accepted by HostConnector, separated from the orchestration class to keep modules concise.

import type { Config } from '../config.js';
import type { AgentWatchOptions } from './agent-watch.js';
import type { AgentWebhookDispatcherOptions } from './agent-webhook.js';
import type { HostE2eeOptions } from './e2ee.js';
import type { FontServerOptions } from './font-server.js';
import type { P2pPeersOptions } from './p2p-peers.js';
import type { SessionsOptions } from './sessions.js';
import type { ToolForwardOptions } from './tool-forward.js';
import type { UpdateReportOptions } from './update-report.js';

export type HostConnectorOptions = Partial<
  Omit<SessionsOptions, 'herdrArgs' | 'cwd' | 'herdrLogPath' | 'socketPath'>
> &
  FontServerOptions &
  Omit<AgentWatchOptions, 'socketPath'> &
  UpdateReportOptions & {
    config?: Config;
    relayUrl?: string;
    hostId?: string;
    hostToken?: string;
    relayPassword?: string;
    socketPath?: string;
    herdrArgs?: string[];
    cwd?: string;
    herdrLogPath?: string;
    terminalPalette?: unknown;
    lockPath?: string;
    tools?: Partial<ToolForwardOptions>;
    /** Optional Relay E2EE manager options (timeouts, PSK lookup override for tests). */
    e2ee?: HostE2eeOptions;
    /** Direct WebRTC P2P options (enable/disable or test overrides). */
    p2p?: P2pPeersOptions;
    /** Notification dispatcher overrides for tests. */
    notifications?: Partial<
      Omit<AgentWebhookDispatcherOptions, 'config' | 'hostId' | 'getClientCount'>
    >;
    /** Where staged download zips are written; tests keep it inside temp dirs. */
    downloadsDir?: string;
    /**
     * Called when the connector must end its process: replaced by another
     * instance, or refused by the relay. The entry point exits with the code.
     */
    onFatal?: (exitCode: number) => void;
  };
