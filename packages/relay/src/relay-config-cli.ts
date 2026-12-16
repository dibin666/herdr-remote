// CLI flag and environment variable parsers for standalone relay configuration.

import { parseIceServers } from './protocol/p2p.js';
import { sanitizeTurnUrls } from './server/turn-credentials.js';

export const MAX_PORT = 65_535;
const TURN_MAX_CONFIG_URLS = 4;

/** Flags given as `--name value` or `--name=value`, by name. */
export type RelayOptions = Record<string, string>;

/** Mutable config draft assembled before `validate`. */
export type RelayConfigDraft = {
  relay: Record<string, unknown>;
  auth: Record<string, unknown>;
  cleanup: Record<string, unknown>;
};

export function parseBoolean<T>(value: unknown, fallback: T): boolean | T {
  if (value === undefined || value === null || value === '') return fallback;
  if (value === true || value === false) return value;
  const normalized = String(value).trim().toLowerCase();
  if (['true', '1', 'yes', 'on'].includes(normalized)) return true;
  if (['false', '0', 'no', 'off'].includes(normalized)) return false;
  return fallback;
}

export function parseInteger(value: unknown, fallback: number, min: number, max: number): number {
  const numeric = Number(value);
  if (!Number.isInteger(numeric) || numeric < min || numeric > max) return fallback;
  return numeric;
}

export function parseClampedInteger(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
): number {
  if (value === undefined || value === null || value === '') return fallback;
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(numeric)));
}

export function parseOptionalPort(value: unknown): number | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'string' && value.trim().toLowerCase() === 'auto') return null;
  const numeric = Number(value);
  if (!Number.isInteger(numeric) || numeric < 0 || numeric > MAX_PORT) return null;
  return numeric;
}

export function parseTurnUrls(value: unknown): string[] | null {
  if (Array.isArray(value)) return sanitizeTurnUrls(value).slice(0, TURN_MAX_CONFIG_URLS);
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      return Array.isArray(parsed) ? sanitizeTurnUrls(parsed).slice(0, TURN_MAX_CONFIG_URLS) : null;
    } catch {
      return null;
    }
  }
  return sanitizeTurnUrls(trimmed).slice(0, TURN_MAX_CONFIG_URLS);
}

function parseOriginList(value: unknown): string[] | null {
  if (Array.isArray(value)) return value.map((entry) => String(entry).trim()).filter(Boolean);
  if (typeof value !== 'string') return null;
  return value
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
}

/**
 * Parse `--flag value` / `--flag=value` pairs plus the standalone flags the
 * relay binary understands. Returns { options, help, version, errors }.
 */
export function parseArgv(argv: readonly string[] = []): {
  options: RelayOptions;
  help: boolean;
  version: boolean;
  errors: string[];
} {
  const options: RelayOptions = {};
  const errors: string[] = [];
  let help = false;
  let version = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') {
      help = true;
      continue;
    }
    if (arg === '--version' || arg === '-v') {
      version = true;
      continue;
    }
    if (!arg.startsWith('--')) {
      errors.push(`unexpected argument: ${arg}`);
      continue;
    }
    const equals = arg.indexOf('=');
    const name = equals === -1 ? arg.slice(2) : arg.slice(2, equals);
    let value = equals === -1 ? undefined : arg.slice(equals + 1);
    if (value === undefined) {
      const next = argv[index + 1];
      if (next === undefined || next.startsWith('--')) {
        // Bare boolean flag.
        value = 'true';
      } else {
        value = next;
        index += 1;
      }
    }
    options[name] = value;
  }
  return { options, help, version, errors };
}

interface FieldBinding {
  key: string;
  section: 'relay' | 'auth';
  field: string;
  allowEmpty?: boolean;
}

const ENV_BINDINGS: readonly FieldBinding[] = [
  { key: 'RELAY_BIND', section: 'relay', field: 'host' },
  { key: 'RELAY_PORT', section: 'relay', field: 'port' },
  { key: 'RELAY_PUBLIC_URL', section: 'relay', field: 'publicUrl' },
  { key: 'RELAY_MAX_PAYLOAD_BYTES', section: 'relay', field: 'maxPayloadBytes' },
  { key: 'RELAY_MAX_CLIENTS_PER_HOST', section: 'relay', field: 'maxClientsPerHost' },
  { key: 'RELAY_MAX_HOSTS', section: 'relay', field: 'maxHosts' },
  { key: 'RELAY_MAX_PENDING_HANDSHAKES', section: 'relay', field: 'maxPendingHandshakes' },
  {
    key: 'RELAY_MAX_BUFFERED_BYTES_PER_CLIENT',
    section: 'relay',
    field: 'maxBufferedBytesPerClient',
  },
  { key: 'RELAY_HOST_RECONNECT_GRACE_MS', section: 'relay', field: 'hostReconnectGraceMs' },
  { key: 'RELAY_STUN_PORT', section: 'relay', field: 'stunPort', allowEmpty: true },
  { key: 'RELAY_STUN_BIND', section: 'relay', field: 'stunBind', allowEmpty: true },
  { key: 'RELAY_STUN_HOST', section: 'relay', field: 'stunHost', allowEmpty: true },
  { key: 'RELAY_STUN_ALT_PORT', section: 'relay', field: 'stunAltPort', allowEmpty: true },
  { key: 'RELAY_STUN_ALT_BIND', section: 'relay', field: 'stunAltBind', allowEmpty: true },
  { key: 'RELAY_STUN_ALT_HOST', section: 'relay', field: 'stunAltHost', allowEmpty: true },
  { key: 'RELAY_TURN_SECRET', section: 'relay', field: 'turnSecret', allowEmpty: true },
  { key: 'RELAY_TURN_TTL_SEC', section: 'relay', field: 'turnTtlSec', allowEmpty: true },
  { key: 'RELAY_VAPID_PUBLIC_KEY', section: 'relay', field: 'vapidPublicKey', allowEmpty: true },
  { key: 'RELAY_VAPID_PRIVATE_KEY', section: 'relay', field: 'vapidPrivateKey', allowEmpty: true },
  { key: 'RELAY_VAPID_SUBJECT', section: 'relay', field: 'vapidSubject', allowEmpty: true },
  { key: 'RELAY_PASSWORD', section: 'auth', field: 'password' },
  { key: 'RELAY_ADMIN_TOKEN', section: 'auth', field: 'adminToken' },
  { key: 'RELAY_AUTH_STATE_FILE', section: 'auth', field: 'stateFile' },
  { key: 'RELAY_PAIRING_TTL_MS', section: 'auth', field: 'pairingTtlMs' },
  { key: 'RELAY_DEVICE_TTL_MS', section: 'auth', field: 'deviceTtlMs' },
  { key: 'RELAY_MAX_DEVICES', section: 'auth', field: 'maxDevices' },
];

const OPTION_BINDINGS: readonly FieldBinding[] = [
  { key: 'bind', section: 'relay', field: 'host' },
  { key: 'port', section: 'relay', field: 'port' },
  { key: 'public-url', section: 'relay', field: 'publicUrl' },
  { key: 'password', section: 'auth', field: 'password' },
  { key: 'admin-token', section: 'auth', field: 'adminToken' },
  { key: 'state-file', section: 'auth', field: 'stateFile' },
  { key: 'max-clients', section: 'relay', field: 'maxClientsPerHost' },
  { key: 'max-hosts', section: 'relay', field: 'maxHosts' },
  { key: 'max-pending-handshakes', section: 'relay', field: 'maxPendingHandshakes' },
  { key: 'max-buffered-bytes', section: 'relay', field: 'maxBufferedBytesPerClient' },
  { key: 'host-reconnect-grace-ms', section: 'relay', field: 'hostReconnectGraceMs' },
  { key: 'stun-port', section: 'relay', field: 'stunPort', allowEmpty: true },
  { key: 'stun-bind', section: 'relay', field: 'stunBind', allowEmpty: true },
  { key: 'stun-host', section: 'relay', field: 'stunHost', allowEmpty: true },
  { key: 'stun-alt-port', section: 'relay', field: 'stunAltPort', allowEmpty: true },
  { key: 'stun-alt-bind', section: 'relay', field: 'stunAltBind', allowEmpty: true },
  { key: 'stun-alt-host', section: 'relay', field: 'stunAltHost', allowEmpty: true },
  { key: 'turn-secret', section: 'relay', field: 'turnSecret', allowEmpty: true },
  { key: 'turn-ttl-sec', section: 'relay', field: 'turnTtlSec', allowEmpty: true },
  { key: 'vapid-public-key', section: 'relay', field: 'vapidPublicKey', allowEmpty: true },
  { key: 'vapid-private-key', section: 'relay', field: 'vapidPrivateKey', allowEmpty: true },
  { key: 'vapid-subject', section: 'relay', field: 'vapidSubject', allowEmpty: true },
];

function applyMappedFields(
  config: RelayConfigDraft,
  source: Record<string, string | undefined>,
  bindings: readonly FieldBinding[],
): void {
  for (const { key, section, field, allowEmpty } of bindings) {
    const value = source[key];
    if (allowEmpty ? value !== undefined : Boolean(value)) config[section][field] = value;
  }
}

function applyStructuredFields(
  config: RelayConfigDraft,
  source: Record<string, string | undefined>,
  keys: {
    mode: string;
    origins: string;
    trustProxy: string;
    p2pEnabled: string;
    pushEnabled: string;
    iceServers: string;
    turnUrls: string;
    metricsEnabled: string;
  },
): void {
  const mode = source[keys.mode];
  if (mode === 'local' || mode === 'remote') config.relay.mode = mode;
  if (source[keys.origins] !== undefined) {
    const origins = parseOriginList(source[keys.origins]);
    if (origins) config.relay.allowedOrigins = origins;
  }
  if (source[keys.trustProxy] !== undefined) {
    config.relay.trustProxy = parseBoolean(source[keys.trustProxy], config.relay.trustProxy);
  }
  if (source[keys.p2pEnabled] !== undefined) {
    config.relay.p2pEnabled = parseBoolean(source[keys.p2pEnabled], config.relay.p2pEnabled);
  }
  if (source[keys.pushEnabled] !== undefined) {
    config.relay.pushEnabled = parseBoolean(source[keys.pushEnabled], config.relay.pushEnabled);
  }
  if (source[keys.iceServers] !== undefined) {
    const parsed = parseIceServers(source[keys.iceServers]);
    if (parsed !== null) config.relay.iceServers = parsed;
  }
  if (source[keys.turnUrls] !== undefined) {
    const parsed = parseTurnUrls(source[keys.turnUrls]);
    if (parsed !== null) config.relay.turnUrls = parsed;
  }
  if (source[keys.metricsEnabled] !== undefined) {
    config.relay.metricsEnabled = parseBoolean(
      source[keys.metricsEnabled],
      config.relay.metricsEnabled,
    );
  }
}

export function applyEnvironment(config: RelayConfigDraft, env: NodeJS.ProcessEnv): void {
  applyMappedFields(config, env, ENV_BINDINGS);
  applyStructuredFields(config, env, {
    mode: 'RELAY_DEPLOYMENT_MODE',
    origins: 'RELAY_ALLOWED_ORIGINS',
    trustProxy: 'RELAY_TRUST_PROXY',
    p2pEnabled: 'RELAY_P2P_ENABLED',
    pushEnabled: 'RELAY_PUSH_ENABLED',
    iceServers: 'RELAY_ICE_SERVERS',
    turnUrls: 'RELAY_TURN_URLS',
    metricsEnabled: 'RELAY_METRICS_ENABLED',
  });
}

export function applyOptions(config: RelayConfigDraft, options: RelayOptions): void {
  applyMappedFields(config, options, OPTION_BINDINGS);
  applyStructuredFields(config, options, {
    mode: 'deployment-mode',
    origins: 'allowed-origins',
    trustProxy: 'trust-proxy',
    p2pEnabled: 'p2p-enabled',
    pushEnabled: 'push-enabled',
    iceServers: 'ice-servers',
    turnUrls: 'turn-urls',
    metricsEnabled: 'metrics-enabled',
  });
}
