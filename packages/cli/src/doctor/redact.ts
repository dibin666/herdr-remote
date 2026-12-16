// Shared diagnostic types, timeout guards, check builder, and secret redaction.

import type os from 'node:os';
import type { HostTerminalPalette } from 'herdr-remote-relay/protocol';
import type { Config } from '../config.js';
import type { HerdrVersion, findHerdrCommand } from '../herdr-command.js';
import type { ServerProbe } from '../herdr-server.js';
import type { KeepaliveStatus } from '../keepalive/index.js';
import type { RuntimeState } from '../runtime.js';
import type { inspectSocket } from '../socket-discovery.js';
import type { LocalTerminalFont } from '../terminal-font/index.js';
import type {
  GatewayProbeInput,
  GatewayProbeResult,
  Ipv6ProbeInput,
  Ipv6ProbeResult,
  NatProbeInput,
  NatProbeResult,
} from './network-probes.js';

export type CheckStatus = 'ok' | 'warn' | 'fail';
export type DiagnosticCategory = 'runtime' | 'herdr' | 'relay' | 'network' | 'terminal';

export interface DiagnosticCheck {
  id: string;
  category: DiagnosticCategory;
  status: CheckStatus;
  title: string;
  summary: string;
  details?: Record<string, unknown>;
  suggestion?: string;
}

export interface DoctorReport {
  ok: boolean;
  generatedAt: string;
  version: string;
  summary: { ok: number; warn: number; fail: number };
  checks: DiagnosticCheck[];
}

export interface DoctorDeps {
  configPath: () => string;
  stateDir: () => string;
  runtimeStatePath: () => string;
  readRuntime: () => Partial<RuntimeState>;
  getKeepaliveStatus: (config: Config) => KeepaliveStatus;
  findHerdr: () => ReturnType<typeof findHerdrCommand>;
  getHerdrVersion: (opts: { command?: string | null; timeout?: number }) => HerdrVersion;
  resolveSocketPath: (configuredPath: string | null) => string;
  inspectSocket: (socketPath: string) => ReturnType<typeof inspectSocket>;
  probeHerdrServer: (
    socketPath: string,
    opts?: { timeout?: number; platform?: NodeJS.Platform },
  ) => Promise<ServerProbe>;
  isElevated: () => boolean;
  fetchJson: <T>(url: string, timeoutMs: number) => Promise<T>;
  getNetworkInterfaces: () => ReturnType<typeof os.networkInterfaces>;
  probeNat: (input: NatProbeInput) => Promise<NatProbeResult>;
  probeIpv6: (input: Ipv6ProbeInput) => Promise<Ipv6ProbeResult>;
  probeGateway: (input: GatewayProbeInput) => Promise<GatewayProbeResult>;
  getPalette: (env: NodeJS.ProcessEnv) => {
    palette: HostTerminalPalette | null;
    source: 'env' | 'runtime' | 'none';
  };
  loadHostFont: (env: NodeJS.ProcessEnv) => LocalTerminalFont | null;
  now: () => number;
}

const REDACTED = '[REDACTED]';
const SENSITIVE_QUERY_KEYS = new Set([
  'token',
  'password',
  'pass',
  'secret',
  'key',
  'code',
  'paircode',
  'admintoken',
  'hosttoken',
  'auth',
  'credential',
]);

export function makeCheck(
  id: string,
  category: DiagnosticCategory,
  title: string,
  status: CheckStatus,
  summary: string,
  details?: Record<string, unknown>,
  suggestion?: string,
): DiagnosticCheck {
  return {
    id,
    category,
    status,
    title,
    summary,
    ...(details ? { details } : {}),
    ...(suggestion ? { suggestion } : {}),
  };
}

/** Resolve `onTimeout()` if `promise` rejects or exceeds `timeoutMs` (timer is unref'd). */
export function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  onTimeout: () => T,
): Promise<T> {
  return new Promise<T>((resolve) => {
    let settled = false;
    const finish = (value: T) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => finish(onTimeout()), Math.max(10, timeoutMs));
    timer.unref?.();
    promise.then(
      (value) => finish(value),
      () => finish(onTimeout()),
    );
  });
}

/** Preserve underlying errors from `promise` while rejecting cleanly if `timeoutMs` elapses. */
export function withHardTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  timeoutMessage: string,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const finishResolve = (value: T) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const finishReject = (error: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    };
    const timer = setTimeout(
      () => finishReject(new Error(timeoutMessage)),
      Math.max(10, timeoutMs),
    );
    timer.unref?.();
    promise.then(finishResolve, finishReject);
  });
}

/** Strip credentials and sensitive query parameters from a URL before output. */
export function redactUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    let changed = false;
    if (parsed.username || parsed.password) {
      parsed.username = '';
      parsed.password = '';
      changed = true;
    }
    for (const key of [...parsed.searchParams.keys()]) {
      if (SENSITIVE_QUERY_KEYS.has(key.toLowerCase())) {
        parsed.searchParams.set(key, REDACTED);
        changed = true;
      }
    }
    if (!changed) return rawUrl;
    const rendered = parsed.toString().replace(/\/$/, '');
    return rawUrl.endsWith('/') ? `${rendered}/` : rendered;
  } catch {
    return rawUrl.replace(/([a-z][a-z0-9+.-]*:\/\/)([^/@\s]+)@/gi, `$1${REDACTED}@`);
  }
}

/** Redact tokens, passwords, Bearer headers, URL credentials, and known runtime secrets. */
export function redactSecrets(text: string, knownSecrets: readonly string[] = []): string {
  let out = text;
  for (const secret of knownSecrets) {
    if (secret && secret.length >= 4) {
      out = out.split(secret).join(REDACTED);
    }
  }
  out = out.replace(/([a-z][a-z0-9+.-]*:\/\/)([^/@\s:]+:[^/@\s]+)@/gi, `$1${REDACTED}@`);
  out = out.replace(
    /([?&](?:token|password|pass|secret|key|code|pairCode|adminToken|hostToken|auth|credential)=)([^&#\s]+)/gi,
    `$1${REDACTED}`,
  );
  out = out.replace(/\b(Bearer\s+)[^\s'",;]+/gi, `$1${REDACTED}`);
  out = out.replace(
    /\b((?:X-Herdr-Host-Token|X-Relay-Admin-Token|Authorization)\s*:\s*)[^\r\n]+/gi,
    `$1${REDACTED}`,
  );
  out = out.replace(
    /\b((?:RELAY_PASSWORD|RELAY_HOST_TOKEN|RELAY_ADMIN_TOKEN|RELAY_TURN_SECRET)=)[^\s'"]+/g,
    `$1${REDACTED}`,
  );
  return out;
}

/** Deep-clone and redact every string inside a diagnostic payload. */
export function sanitizeDiagnosticData<T>(value: T, knownSecrets: readonly string[]): T {
  if (typeof value === 'string') return redactSecrets(value, knownSecrets) as T;
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeDiagnosticData(item, knownSecrets)) as T;
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      out[key] = sanitizeDiagnosticData(entry, knownSecrets);
    }
    return out as T;
  }
  return value;
}

export function collectKnownSecrets(
  runtime: Partial<RuntimeState>,
  env: NodeJS.ProcessEnv,
): string[] {
  const candidates = [
    runtime.hostToken,
    runtime.relayPassword,
    env.RELAY_PASSWORD,
    env.RELAY_HOST_TOKEN,
    env.RELAY_ADMIN_TOKEN,
    env.RELAY_TURN_SECRET,
  ];
  return candidates.filter((v): v is string => typeof v === 'string' && v.length >= 4);
}
