// Structured self-contained diagnostics for `herdr-remote doctor [--json]`.
// Probes runtime/environment, Herdr binary & socket, relay connectivity/P2P,
// network interfaces/NAT/IPv6/gateway, and terminal fidelity with strict
// timeouts and full secret redaction so output is safe to share in issues.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type Config, loadConfig } from './config.js';
import { checkNetworkChecks } from './doctor/network-checks.js';
import {
  DEFAULT_GATEWAY_PROBE_TIMEOUT_MS,
  DEFAULT_IPV6_PROBE_TIMEOUT_MS,
  DEFAULT_NAT_PROBE_TIMEOUT_MS,
  runBoundedGatewayProbe,
  runBoundedIpv6Probe,
  runBoundedNatProbe,
} from './doctor/network-probes.js';
import {
  type CheckStatus,
  type DiagnosticCategory,
  type DoctorDeps,
  type DoctorReport,
  collectKnownSecrets,
  redactSecrets,
  redactUrl,
  sanitizeDiagnosticData,
  withHardTimeout,
} from './doctor/redact.js';
import { checkRelayChecks, checkTerminalChecks } from './doctor/relay-terminal-checks.js';
import { checkHerdrChecks, checkRuntimeChecks } from './doctor/system-checks.js';
import { findHerdrCommand, herdrVersion } from './herdr-command.js';
import { probeHerdrServer, runningElevated } from './herdr-server.js';
import { type Translate, createTranslator } from './i18n/index.js';
import { status as keepaliveStatus } from './keepalive/index.js';
import { PACKAGE_ROOT, configPath, runtimeStatePath, stateDir } from './paths.js';
import { requestJson } from './relay-client.js';
import { type RuntimeState, readRuntime } from './runtime.js';
import { inspectSocket, resolveSocketPath } from './socket-discovery.js';
import { loadHostTerminalFont } from './terminal-font/index.js';
import { paletteFromEnvironment, rememberedTerminalPalette } from './terminal-palette.js';

export { redactSecrets, redactUrl };

const DEFAULT_RELAY_TIMEOUT_MS = 3_000;

const CATEGORY_ORDER: readonly DiagnosticCategory[] = [
  'runtime',
  'herdr',
  'relay',
  'network',
  'terminal',
];

const PACKAGE_VERSION: string = JSON.parse(
  fs.readFileSync(path.join(PACKAGE_ROOT, 'package.json'), 'utf8'),
).version;

export interface DoctorOptions {
  config?: Config;
  t?: Translate;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  arch?: string;
  nodeVersion?: string;
  version?: string;
  relayTimeoutMs?: number;
  natProbeTimeoutMs?: number;
  ipv6ProbeTimeoutMs?: number;
  gatewayTimeoutMs?: number;
  deps?: Partial<DoctorDeps>;
}

function defaultDeps(): DoctorDeps {
  return {
    configPath,
    stateDir,
    runtimeStatePath,
    readRuntime,
    getKeepaliveStatus: keepaliveStatus,
    findHerdr: () => findHerdrCommand(),
    getHerdrVersion: (opts) => herdrVersion(opts),
    resolveSocketPath: (configured) => resolveSocketPath(configured),
    inspectSocket: (socketPath) => inspectSocket(socketPath),
    probeHerdrServer: (socketPath, opts) => probeHerdrServer(socketPath, opts),
    isElevated: () => runningElevated(),
    fetchJson: <T>(url: string, timeoutMs: number) =>
      withHardTimeout(
        requestJson<T>(url, { timeout: timeoutMs }),
        timeoutMs + 250,
        `request timed out after ${timeoutMs}ms`,
      ),
    getNetworkInterfaces: () => os.networkInterfaces(),
    probeNat: runBoundedNatProbe,
    probeIpv6: runBoundedIpv6Probe,
    probeGateway: runBoundedGatewayProbe,
    getPalette: (env) => {
      const fromEnv = paletteFromEnvironment(env);
      if (fromEnv) return { palette: fromEnv, source: 'env' };
      const remembered = rememberedTerminalPalette();
      if (remembered) return { palette: remembered, source: 'runtime' };
      return { palette: null, source: 'none' };
    },
    loadHostFont: (env) => loadHostTerminalFont({ env }),
    now: () => Date.now(),
  };
}

/** Run the complete diagnostic checklist and return a secret-redacted report. */
export async function runDoctor(options: DoctorOptions = {}): Promise<DoctorReport> {
  const deps: DoctorDeps = { ...defaultDeps(), ...options.deps };
  const config = options.config ?? loadConfig();
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const nodeVersion = options.nodeVersion ?? process.versions.node;
  const version = options.version ?? PACKAGE_VERSION;
  const t = options.t ?? createTranslator('en');

  let runtimeState: Partial<RuntimeState> = {};
  try {
    runtimeState = deps.readRuntime();
  } catch {
    // Missing or unreadable runtime state is reported by runtime.paths.
  }
  const knownSecrets = collectKnownSecrets(runtimeState, env);

  const runtimeChecks = checkRuntimeChecks(config, deps, platform, arch, nodeVersion, t);
  const [herdrChecks, relayResult] = await Promise.all([
    checkHerdrChecks(config, deps, platform, t),
    checkRelayChecks(config, deps, options.relayTimeoutMs ?? DEFAULT_RELAY_TIMEOUT_MS, t),
  ]);
  const networkChecks = await checkNetworkChecks(
    deps,
    relayResult.info,
    relayResult.relayHost,
    {
      natMs: options.natProbeTimeoutMs ?? DEFAULT_NAT_PROBE_TIMEOUT_MS,
      ipv6Ms: options.ipv6ProbeTimeoutMs ?? DEFAULT_IPV6_PROBE_TIMEOUT_MS,
      gatewayMs: options.gatewayTimeoutMs ?? DEFAULT_GATEWAY_PROBE_TIMEOUT_MS,
    },
    t,
  );
  const terminalChecks = checkTerminalChecks(deps, env, t);

  const checks = [
    ...runtimeChecks,
    ...herdrChecks,
    ...relayResult.checks,
    ...networkChecks,
    ...terminalChecks,
  ];
  const summary = {
    ok: checks.filter((c) => c.status === 'ok').length,
    warn: checks.filter((c) => c.status === 'warn').length,
    fail: checks.filter((c) => c.status === 'fail').length,
  };

  const report: DoctorReport = {
    ok: summary.fail === 0,
    generatedAt: new Date(deps.now()).toISOString(),
    version,
    summary,
    checks,
  };
  return sanitizeDiagnosticData(report, knownSecrets);
}

const STATUS_BADGE: Record<CheckStatus, string> = {
  ok: '[OK]  ',
  warn: '[WARN]',
  fail: '[FAIL]',
};

/** Render a `DoctorReport` as plain, GitHub-issue-friendly human-readable text. */
export function formatDoctorReport(report: DoctorReport, t: Translate): string {
  const lines: string[] = [t('doctor.title', { version: report.version })];
  for (const category of CATEGORY_ORDER) {
    const group = report.checks.filter((check) => check.category === category);
    if (group.length === 0) continue;
    lines.push('');
    lines.push(`${t(`doctor.category.${category}`)}:`);
    for (const check of group) {
      lines.push(`  ${STATUS_BADGE[check.status]} ${check.title}: ${check.summary}`);
      if (check.suggestion) {
        lines.push(`         -> ${check.suggestion}`);
      }
    }
  }
  lines.push('');
  lines.push(t('doctor.summary', report.summary));
  lines.push(t('doctor.redactedNote'));
  return redactSecrets(lines.join('\n'));
}
