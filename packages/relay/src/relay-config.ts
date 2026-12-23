// Standalone relay configuration.
//
// The relay is deliberately decoupled from the herdr-remote plugin: it never
// reads the plugin's config directory and never imports plugin code. Settings
// come from (lowest to highest precedence) built-in defaults, an optional JSON
// config file, environment variables, then command line flags.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_ICE_SERVERS, type IceServerConfig, sanitizeIceServers } from './protocol/p2p.js';
import {
  MAX_PORT,
  type RelayConfigDraft,
  type RelayOptions,
  applyEnvironment,
  applyOptions,
  parseArgv,
  parseBoolean,
  parseClampedInteger,
  parseInteger,
  parseOptionalPort,
  parseTurnUrls,
} from './relay-config-cli.js';
import {
  TURN_TTL_DEFAULT_SEC,
  TURN_TTL_MAX_SEC,
  TURN_TTL_MIN_SEC,
} from './server/turn-credentials.js';

const PACKAGE_ROOT = path.resolve(import.meta.dirname, '..');

export type RelayMode = 'local' | 'remote';
export type { RelayOptions };

/** A relay configuration after `validate`: every field present and in range. */
export interface RelayConfig {
  relay: {
    mode: RelayMode;
    host: string;
    port: number;
    publicUrl: string;
    maxPayloadBytes: number;
    maxClientsPerHost: number;
    maxHosts: number;
    maxPendingHandshakes: number;
    maxBufferedBytesPerClient: number;
    allowedOrigins: string[];
    trustProxy: boolean;
    hostReconnectGraceMs: number;
    /** Null means automatic: enabled in remote mode, off in local mode. */
    p2pEnabled: boolean | null;
    iceServers: IceServerConfig[];
    /** Built-in UDP STUN server port; 0 disables it. */
    stunPort: number;
    stunBind: string;
    stunHost: string;
    /** Secondary UDP STUN port for RFC 5780 Change-Port; null = auto (stunPort + 1), 0 disables. */
    stunAltPort: number | null;
    stunAltBind: string;
    stunAltHost: string;
    /** External TURN server URLs (max 4) paired with `turnSecret` for ephemeral REST creds. */
    turnUrls: string[];
    turnSecret: string | null;
    turnTtlSec: number;
    /** Expose Prometheus text metrics on `GET /metrics` (default false). */
    metricsEnabled: boolean;
    /** Null means automatic: enabled in remote mode when publicUrl uses HTTPS. */
    pushEnabled: boolean | null;
    /** Optional pre-configured VAPID P-256 public key (base64url uncompressed). */
    vapidPublicKey: string | null;
    /** Optional pre-configured VAPID P-256 private key (base64url raw scalar). */
    vapidPrivateKey: string | null;
    /** Optional RFC 8292 VAPID subject (`mailto:` or `https:` URI). */
    vapidSubject: string | null;
    /** Development only: simulated round-trip latency. */
    devLatencyMs?: number;
  };
  auth: {
    pairingTtlMs: number;
    deviceTtlMs: number;
    maxDevices: number;
    password: string | null;
    adminToken: string | null;
    stateFile: string | null;
  };
  cleanup: {
    intervalMs: number;
    heartbeatIntervalMs: number;
    staleAfterMs: number;
  };
}

function defaultStateDir(): string {
  if (process.env.RELAY_STATE_DIR) return process.env.RELAY_STATE_DIR;
  const stateHome = process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state');
  return path.join(stateHome, 'herdr-remote-relay');
}

const DEFAULTS: RelayConfig = {
  relay: {
    // A relay package is remote/operator-facing by default. The workstation
    // service sets this to local for the private relay it starts itself so the
    // web client can distinguish its own status page from the operator console.
    mode: 'remote',
    // Bind to loopback by default: the common production shape is a TLS
    // reverse proxy on the same machine. Containers and LAN deployments set
    // RELAY_BIND=0.0.0.0 explicitly.
    host: '127.0.0.1',
    port: 8787,
    publicUrl: 'http://127.0.0.1:8787',
    // Sized for a pasted image, not for keystrokes. `ws` closes a connection
    // that receives an oversized frame (1009) rather than dropping the frame,
    // so this ceiling is what a client's own upload cap has to stay under.
    maxPayloadBytes: 5 * 1024 * 1024,
    maxClientsPerHost: 16,
    maxHosts: 1_024,
    maxPendingHandshakes: 1_024,
    // Kitty image bursts can reach tens of megabytes of base64; backpressure
    // pauses modern hosts far earlier, while this cap protects legacy hosts
    // and slow links from forced reconnects.
    maxBufferedBytesPerClient: 32 * 1024 * 1024,
    allowedOrigins: [],
    trustProxy: false,
    hostReconnectGraceMs: 30_000,
    p2pEnabled: null,
    iceServers: [...DEFAULT_ICE_SERVERS],
    stunPort: 0,
    stunBind: '',
    stunHost: '',
    stunAltPort: null,
    stunAltBind: '',
    stunAltHost: '',
    turnUrls: [],
    turnSecret: null,
    turnTtlSec: TURN_TTL_DEFAULT_SEC,
    metricsEnabled: false,
    pushEnabled: null,
    vapidPublicKey: null,
    vapidPrivateKey: null,
    vapidSubject: null,
  },
  auth: {
    pairingTtlMs: 10 * 60 * 1_000,
    deviceTtlMs: 30 * 24 * 60 * 60 * 1_000,
    maxDevices: 32,
    // Optional shared password. Unset means a public relay: anyone may connect
    // a workstation, and each one is still reachable only through its own host
    // token.
    password: null,
    // Optional operator credential for the standalone relay dashboard. This is
    // deliberately separate from the join password and from device tokens:
    // the former is shared with workstations, while the latter is scoped to a
    // single workstation.
    adminToken: null,
    stateFile: null,
  },
  cleanup: {
    intervalMs: 60_000,
    heartbeatIntervalMs: 30_000,
    staleAfterMs: 90_000,
  },
};

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value));
}

function readJsonFile(filePath: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (error) {
    const { code, message } = error as NodeJS.ErrnoException;
    if (code === 'ENOENT') return null;
    throw new Error(`cannot read relay config ${filePath}: ${message}`);
  }
}

function mergeSection(target: Record<string, unknown>, source: unknown): void {
  if (!source || typeof source !== 'object') return;
  const values = source as Record<string, unknown>;
  for (const key of Object.keys(target)) {
    if (values[key] !== undefined) target[key] = values[key];
  }
}

function applyFile(config: RelayConfigDraft, fileConfig: unknown): void {
  if (!fileConfig || typeof fileConfig !== 'object') return;
  const sections = fileConfig as Partial<Record<keyof RelayConfig, unknown>>;
  mergeSection(config.relay, sections.relay);
  mergeSection(config.auth, sections.auth);
  mergeSection(config.cleanup, sections.cleanup);
}

/** Resolve effective secondary STUN port: null = auto (stunPort + 1 when < 65535), 0 = disabled. */
function resolveStunAltPort(stunPort: number, stunAltPort: number | null | undefined): number {
  if (!Number.isInteger(stunPort) || stunPort <= 0) return 0;
  if (stunAltPort === 0) return 0;
  if (stunAltPort === null || stunAltPort === undefined) {
    return stunPort < MAX_PORT ? stunPort + 1 : 0;
  }
  if (!Number.isInteger(stunAltPort) || stunAltPort < 0 || stunAltPort > MAX_PORT) return 0;
  return stunAltPort === stunPort ? 0 : stunAltPort;
}

function validate(config: RelayConfigDraft): RelayConfig {
  const r = config.relay;
  const a = config.auth;
  const c = config.cleanup;
  const dr = DEFAULTS.relay;
  const da = DEFAULTS.auth;
  const dc = DEFAULTS.cleanup;

  if (r.mode !== 'local' && r.mode !== 'remote') r.mode = dr.mode;
  r.port = parseInteger(r.port, dr.port, 0, MAX_PORT);
  r.maxPayloadBytes = parseInteger(r.maxPayloadBytes, dr.maxPayloadBytes, 4_096, 16 * 1024 * 1024);
  r.maxClientsPerHost = parseInteger(r.maxClientsPerHost, dr.maxClientsPerHost, 1, 256);
  r.maxHosts = parseInteger(r.maxHosts, dr.maxHosts, 1, 100_000);
  r.maxPendingHandshakes = parseInteger(
    r.maxPendingHandshakes,
    dr.maxPendingHandshakes,
    16,
    100_000,
  );
  r.maxBufferedBytesPerClient = parseInteger(
    r.maxBufferedBytesPerClient,
    dr.maxBufferedBytesPerClient,
    64 * 1024,
    256 * 1024 * 1024,
  );
  r.hostReconnectGraceMs = parseInteger(
    r.hostReconnectGraceMs,
    dr.hostReconnectGraceMs,
    1_000,
    24 * 60 * 60 * 1_000,
  );
  r.p2pEnabled =
    r.p2pEnabled === null || r.p2pEnabled === undefined ? null : parseBoolean(r.p2pEnabled, null);
  r.iceServers = Array.isArray(r.iceServers)
    ? sanitizeIceServers(r.iceServers)
    : [...DEFAULT_ICE_SERVERS];
  r.stunPort = parseInteger(r.stunPort, dr.stunPort, 0, MAX_PORT);
  r.stunBind = typeof r.stunBind === 'string' ? r.stunBind : '';
  r.stunHost = typeof r.stunHost === 'string' ? r.stunHost : '';
  r.stunAltPort = parseOptionalPort(r.stunAltPort);
  r.stunAltBind = typeof r.stunAltBind === 'string' ? r.stunAltBind.trim() : '';
  r.stunAltHost = typeof r.stunAltHost === 'string' ? r.stunAltHost.trim() : '';
  r.turnUrls = parseTurnUrls(r.turnUrls) ?? [];
  r.turnSecret =
    typeof r.turnSecret === 'string' && r.turnSecret.trim().length > 0 ? r.turnSecret : null;
  r.turnTtlSec = parseClampedInteger(
    r.turnTtlSec,
    dr.turnTtlSec,
    TURN_TTL_MIN_SEC,
    TURN_TTL_MAX_SEC,
  );
  r.metricsEnabled = parseBoolean(r.metricsEnabled, dr.metricsEnabled);
  r.pushEnabled =
    r.pushEnabled === null || r.pushEnabled === undefined
      ? null
      : parseBoolean(r.pushEnabled, null);
  r.vapidPublicKey =
    typeof r.vapidPublicKey === 'string' && r.vapidPublicKey.trim().length > 0
      ? r.vapidPublicKey.trim()
      : null;
  r.vapidPrivateKey =
    typeof r.vapidPrivateKey === 'string' && r.vapidPrivateKey.trim().length > 0
      ? r.vapidPrivateKey.trim()
      : null;
  r.vapidSubject =
    typeof r.vapidSubject === 'string' && r.vapidSubject.trim().length > 0
      ? r.vapidSubject.trim()
      : null;

  a.pairingTtlMs = parseInteger(a.pairingTtlMs, da.pairingTtlMs, 30_000, 24 * 60 * 60 * 1_000);
  a.deviceTtlMs = parseInteger(a.deviceTtlMs, da.deviceTtlMs, 60_000, 365 * 24 * 60 * 60 * 1_000);
  a.maxDevices = parseInteger(a.maxDevices, da.maxDevices, 1, 10_000);
  c.intervalMs = parseInteger(c.intervalMs, dc.intervalMs, 1_000, 24 * 60 * 60 * 1_000);
  c.heartbeatIntervalMs = parseInteger(
    c.heartbeatIntervalMs,
    dc.heartbeatIntervalMs,
    1_000,
    10 * 60 * 1_000,
  );
  c.staleAfterMs = parseInteger(
    c.staleAfterMs,
    dc.staleAfterMs,
    (c.heartbeatIntervalMs as number) * 2,
    24 * 60 * 60 * 1_000,
  );

  if (typeof r.host !== 'string' || r.host.length === 0) r.host = dr.host;
  if (typeof r.publicUrl !== 'string' || r.publicUrl.length === 0) {
    r.publicUrl = `http://${r.host}:${r.port}`;
  }
  r.publicUrl = String(r.publicUrl).replace(/\/+$/, '');
  if (!Array.isArray(r.allowedOrigins)) r.allowedOrigins = [];
  r.trustProxy = parseBoolean(r.trustProxy, false);
  if (!a.stateFile) a.stateFile = path.join(defaultStateDir(), 'relay-auth.json');
  // Every field `RelayConfig` promises has been normalised above.
  return config as unknown as RelayConfig;
}

/**
 * Warnings a standalone operator should see at startup. These are advisory —
 * the relay still starts, because a loopback-only development run legitimately
 * needs neither TLS nor tokens.
 */
function configWarnings(config: RelayConfig): string[] {
  const warnings: string[] = [];
  const isLoopbackBind = ['127.0.0.1', 'localhost', '::1'].includes(config.relay.host);
  let publicUrl: URL | undefined;
  try {
    publicUrl = new URL(config.relay.publicUrl);
  } catch {
    warnings.push(`publicUrl is not a valid URL: ${config.relay.publicUrl}`);
  }
  if (!config.auth.password) {
    warnings.push(
      'no password set (RELAY_PASSWORD): this is a public relay, anyone may connect a workstation to it',
    );
  }
  if (config.relay.mode === 'remote' && !config.auth.adminToken) {
    warnings.push(
      'no admin token set (RELAY_ADMIN_TOKEN): the relay operator dashboard is unavailable',
    );
  }
  if (
    !isLoopbackBind &&
    publicUrl &&
    publicUrl.protocol === 'http:' &&
    !['127.0.0.1', 'localhost'].includes(publicUrl.hostname)
  ) {
    warnings.push(
      `publicUrl uses plain http on a non-loopback address (${config.relay.publicUrl}); terminate TLS in front of the relay`,
    );
  }
  if (config.relay.turnUrls.length > 0 && !config.relay.turnSecret) {
    warnings.push(
      'turnUrls is set without turnSecret (RELAY_TURN_SECRET): TURN credentials will not be minted',
    );
  }
  if (config.relay.turnSecret && config.relay.turnUrls.length === 0) {
    warnings.push(
      'turnSecret is set without turnUrls (RELAY_TURN_URLS): TURN fallback is inactive',
    );
  }
  if (config.relay.metricsEnabled && !config.auth.adminToken && !isLoopbackBind) {
    warnings.push(
      'metricsEnabled is true without adminToken (RELAY_ADMIN_TOKEN): /metrics is unauthenticated on a non-loopback address',
    );
  }
  if (Boolean(config.relay.vapidPublicKey) !== Boolean(config.relay.vapidPrivateKey)) {
    warnings.push(
      'both RELAY_VAPID_PUBLIC_KEY and RELAY_VAPID_PRIVATE_KEY must be set together for custom VAPID keys',
    );
  }
  return warnings;
}

function loadRelayConfig({
  argv = [],
  env = process.env,
}: {
  argv?: readonly string[];
  env?: NodeJS.ProcessEnv;
} = {}) {
  const { options, help, version, errors } = parseArgv(argv);
  const draft = clone(DEFAULTS) as unknown as RelayConfigDraft;

  const configFile = options.config || env.HERDR_RELAY_CONFIG || null;
  if (configFile) {
    const fileConfig = readJsonFile(path.resolve(configFile));
    if (fileConfig === null) throw new Error(`relay config not found: ${configFile}`);
    applyFile(draft, fileConfig);
  }
  applyEnvironment(draft, env);
  applyOptions(draft, options);
  const config = validate(draft);

  return { config, help, version, errors, configFile, warnings: configWarnings(config) };
}

export {
  PACKAGE_ROOT,
  DEFAULTS,
  loadRelayConfig,
  parseArgv,
  validate,
  resolveStunAltPort,
  configWarnings,
  defaultStateDir,
};
