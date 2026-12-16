// herdr-remote command line: argument parsing and the subcommands.
//
// With no arguments (and a real terminal) this opens the configuration TUI;
// the subcommands exist for scripting and for the actions declared in
// herdr-plugin.toml, which Herdr runs without a terminal attached.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { LANGUAGES, loadConfig, migrateLegacyConfig } from './config.js';
import { describeDevices, formatDeviceError } from './device-format.js';
import { PACKAGE_ROOT, configPath, stateDir } from './paths.js';
import { extractPairingCode } from './relay-client.js';
import { resolvePublicUrl } from './relay-urls.js';
import { type Translate, createTranslator, detectLocale } from './i18n/index.js';
import type { fullStatus } from './lifecycle.js';
import { preferredLanAddress } from './net-interfaces.js';

const VERSION = JSON.parse(
  fs.readFileSync(path.join(PACKAGE_ROOT, 'package.json'), 'utf8'),
).version;

const USAGE = `herdr-remote ${VERSION} — browser access to Herdr workspaces

Usage: herdr-remote [command] [options]

Commands:
  (none)               Open the configuration TUI
  start                Start relay and host connector
  stop                 Stop services
  restart              Restart services
  status [--json]      Show service status
  doctor [--json]      Run diagnostics for Herdr, relay, NAT/P2P and terminal
  pair [--json]        Create pairing code
  devices [action]     list | revoke <id> | revoke-all  [--json]
  url                  Print browser access URL
  run [--daemon]       Run services in foreground (keep-alive)
  update [--json]      Install the latest release and restart services
  admin-broker install | uninstall | restart | status (Windows)
  admin-shell          Elevated PowerShell in this terminal (Windows)
  keepalive <action>   install | uninstall | restart | status
  notifications test   Send a test notification to configured targets
  plugin <action>      link | unlink | status  (Herdr plugin)

Options:
  --lang <zh|en>       Interface language
  --json               JSON output
  -h, --help           Show help
  -v, --version        Show version

Self-hosting: docs/self-hosted-relay.md
`;

/** Flags the command line understands; `unknown` is the last one it did not. */
interface CliFlags {
  json?: boolean;
  daemon?: boolean;
  elevated?: boolean;
  help?: boolean;
  version?: boolean;
  lang?: string;
  unknown?: string;
}

type FullStatus = Awaited<ReturnType<typeof fullStatus>>;

function parseArgs(argv: string[]): { positional: string[]; flags: CliFlags } {
  const positional: string[] = [];
  const flags: CliFlags = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--json') {
      flags.json = true;
      continue;
    }
    if (arg === '--daemon') {
      flags.daemon = true;
      continue;
    }
    if (arg === '--elevated') {
      flags.elevated = true;
      continue;
    }
    if (arg === '--help' || arg === '-h') {
      flags.help = true;
      continue;
    }
    if (arg === '--version' || arg === '-v') {
      flags.version = true;
      continue;
    }
    if (arg === '--lang') {
      flags.lang = argv[index + 1];
      index += 1;
      continue;
    }
    if (arg.startsWith('--lang=')) {
      flags.lang = arg.slice('--lang='.length);
      continue;
    }
    if (arg.startsWith('-')) {
      flags.unknown = arg;
      continue;
    }
    positional.push(arg);
  }
  return { positional, flags };
}

function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function describeStatus(status: FullStatus, t: Translate): string {
  const lines: string[] = [];
  lines.push(`${t('overview.mode')}: ${t(`mode.${status.mode}`)}`);
  if (status.relay.local) {
    lines.push(
      `${t('overview.relay')}: ${status.relay.alive ? t('common.running') : t('common.stopped')} (${status.relay.bind}:${status.relay.port})`,
    );
  } else {
    lines.push(`${t('overview.relay')}: ${status.relay.remoteUrl}`);
  }
  lines.push(
    `${t('overview.host')}: ${status.host.alive ? t('common.running') : t('common.stopped')}`,
  );
  lines.push(
    `${t('overview.socket')}: ${status.host.socketPath}${status.host.socketExists ? '' : ` (${t('overview.socketMissing')})`}`,
  );
  lines.push(`${t('overview.webUrl')}: ${status.publicUrl}`);
  if (status.keepalive) {
    const state = status.keepalive.active
      ? t('common.running')
      : status.keepalive.installed
        ? t('common.installed')
        : t('common.notInstalled');
    lines.push(`${t('overview.keepalive')}: ${status.keepalive.manager} — ${state}`);
  }
  if (status.relay.health && status.relay.health.ok === false) {
    lines.push(
      `${t('overview.relay')}: ${t('overview.unreachable', { message: status.relay.health.message ?? '' })}`,
    );
  }
  return lines.join('\n');
}

async function runTui(options: { language: string | null }): Promise<void> {
  const { startTui } = await import('./tui/index.js');
  await startTui(options);
}

async function main(argv = process.argv.slice(2)) {
  // Run by the `xdg-open`/`open` stand-ins in a browser window's Herdr client,
  // with whatever arguments Herdr gave the real command: none of them are ours.
  if (argv[0] === 'open-link') {
    const { runLinkShim } = await import('./connector/link-shim.js');
    process.exitCode = await runLinkShim(argv.slice(1));
    return;
  }
  // The clipboard-tool stand-ins in the same Herdr clients run this one.
  if (argv[0] === 'clipboard') {
    const { runClipboardShim } = await import('./connector/clipboard-shim.js');
    process.exitCode = await runClipboardShim(argv.slice(1));
    return;
  }
  const { positional, flags } = parseArgs(argv);
  if (process.platform === 'win32') {
    const relative = path.relative(PACKAGE_ROOT, process.cwd());
    const insidePackage =
      relative === '' ||
      (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
    if (insidePackage) {
      // Herdr starts plugin panels in PACKAGE_ROOT; Windows locks the cwd,
      // preventing npm from replacing that directory.
      process.chdir(os.homedir());
    }
  }
  const command = positional[0] || null;

  // Answered before anything reads the config or queries the terminal.
  if (flags.help) {
    process.stdout.write(USAGE);
    return;
  }
  if (flags.version) {
    process.stdout.write(`${VERSION}\n`);
    return;
  }
  if (flags.unknown) {
    process.stderr.write(`herdr-remote: unknown option "${flags.unknown}"\n\n${USAGE}`);
    process.exitCode = 2;
    return;
  }

  migrateLegacyConfig();

  // Ask the terminal for its colors while it is still a plain terminal: the
  // TUI takes the screen a few lines below, and the services this command
  // starts usually run detached with nothing to ask. Everything downstream
  // inherits the answer through the environment.
  await (await import('./terminal-palette.js')).captureTerminalPalette();
  // The font, likewise, is read while this process still knows which terminal
  // it runs in: its variables and its parent process are gone once a service
  // manager or Herdr's detached server starts the connector.
  (await import('./terminal-font/index.js')).captureTerminalFont();

  const config = loadConfig();
  const preference =
    flags.lang && (LANGUAGES as readonly string[]).includes(flags.lang)
      ? flags.lang
      : config.ui.language;
  const t = createTranslator(detectLocale({ preference }));

  // Loaded lazily so that the TUI does not pay for loading the
  // service layer (which pulls in the relay package and node-pty).
  const lifecycle = await import('./lifecycle.js');
  const service = await import('./service.js');

  switch (command) {
    case null: {
      if (process.stdin.isTTY && process.stdout.isTTY) {
        await runTui({ language: flags.lang || null });
        return;
      }
      // Herdr runs plugin panes and actions without a TTY; emit status instead
      // of trying to paint an interface into a pipe.
      printJson(await lifecycle.fullStatus(config));
      return;
    }
    case 'start': {
      const result = lifecycle.startAll(config);
      if (flags.json) printJson(result);
      else
        process.stdout.write(
          `${t('services.started')}\n${describeStatus(await lifecycle.fullStatus(config), t)}\n`,
        );
      return;
    }
    case 'stop': {
      const result = lifecycle.stopAll(config);
      if (flags.json) printJson(result);
      else process.stdout.write(`${t('services.stopped')}\n`);
      return;
    }
    case 'restart': {
      const result = lifecycle.restartAll(config);
      if (flags.json) printJson(result);
      else process.stdout.write(`${t('services.restarted')}\n`);
      return;
    }
    case 'status': {
      const status = await lifecycle.fullStatus(config);
      if (flags.json) printJson(status);
      else process.stdout.write(`${describeStatus(status, t)}\n`);
      return;
    }
    case 'doctor': {
      const { formatDoctorReport, runDoctor } = await import('./doctor.js');
      const report = await runDoctor({ config, t });
      if (flags.json) printJson(report);
      else process.stdout.write(`${formatDoctorReport(report, t)}\n`);
      if (!report.ok) process.exitCode = 1;
      return;
    }
    case 'pair': {
      const pairing = await service.pair();
      if (flags.json) {
        printJson(pairing);
        return;
      }
      const code = extractPairingCode(pairing);
      const url =
        pairing.pairUrl ||
        `${resolvePublicUrl(config, preferredLanAddress())}/?pairCode=${encodeURIComponent(code)}`;
      const minutes = `${Math.round((config.auth.pairingTtlMs || 600000) / 60000)}m`;
      const e2eeLine =
        pairing.e2eeBound || url.includes('#e2ee=')
          ? `${t('pair.e2ee')}: ${t('pair.e2eeBound')}\n`
          : '';
      process.stdout.write(
        `${t('pair.code')}: ${code}\n${t('pair.url')}: ${url}\n${e2eeLine}${t('pair.expires', { minutes, time: new Date(pairing.expiresAt).toLocaleTimeString() })}\n`,
      );
      return;
    }
    case 'devices': {
      const action = positional[1] || 'list';
      if (action === 'list') {
        try {
          const result = await service.listDevices(config);
          if (flags.json) printJson(result);
          else process.stdout.write(`${describeDevices(result, t)}\n`);
        } catch (error) {
          throw new Error(formatDeviceError(error, t));
        }
        return;
      }
      if (action === 'revoke') {
        const deviceId = positional[2];
        if (!deviceId) {
          process.stderr.write(`herdr-remote: ${t('devices.deviceIdRequired')}\n`);
          process.exitCode = 2;
          return;
        }
        try {
          const result = await service.revokeDevice(deviceId, config);
          if (flags.json) printJson(result);
          else {
            process.stdout.write(
              `${t('devices.revoked', { deviceId: result.deviceId, disconnected: result.disconnected })}\n`,
            );
          }
        } catch (error) {
          throw new Error(formatDeviceError(error, t));
        }
        return;
      }
      if (action === 'revoke-all') {
        try {
          const result = await service.revokeAllDevices(config);
          if (flags.json) printJson(result);
          else if (result.revokedCount === 0 && result.disconnected === 0) {
            process.stdout.write(`${t('devices.revokeAllEmpty')}\n`);
          } else {
            process.stdout.write(
              `${t('devices.revokedAll', { revokedCount: result.revokedCount, disconnected: result.disconnected })}\n`,
            );
          }
        } catch (error) {
          throw new Error(formatDeviceError(error, t));
        }
        return;
      }
      process.stderr.write(`herdr-remote: unknown devices action "${action}"\n\n${USAGE}`);
      process.exitCode = 2;
      return;
    }
    case 'url': {
      process.stdout.write(`${resolvePublicUrl(config, preferredLanAddress())}\n`);
      return;
    }
    case 'update': {
      const { runUpdate } = await import('./update-command.js');
      const outcome = await runUpdate(t, {
        config,
        ...(flags.json ? { report: () => {} } : {}),
      });
      if (flags.json) printJson(outcome);
      if (!outcome.ok) process.exitCode = 1;
      return;
    }
    case 'run': {
      const { runForeground } = await import('./supervisor.js');
      await runForeground({ logToFiles: Boolean(flags.daemon) });
      return;
    }
    case 'admin-broker': {
      const broker = await import('./connector/admin-broker.js');
      const action = positional[1] || 'status';
      if (action === 'install') {
        broker.installAdminBroker(t);
        printJson({ installed: true, available: await broker.waitForAdminBroker() });
      } else if (action === 'uninstall') {
        broker.uninstallAdminBroker(t);
        printJson({ installed: false });
      } else if (action === 'restart') {
        if ((await broker.stopAdminBroker()) === 'busy') throw new Error(t('adminBroker.busy'));
        broker.startAdminBrokerTask(t);
        printJson({ available: await broker.waitForAdminBroker() });
      } else if (action === 'status') {
        printJson({ available: await broker.adminBrokerStatus() });
      } else {
        throw new Error(`unknown administrator broker action: ${action}`);
      }
      return;
    }
    case 'admin-shell': {
      const { runAdminShell } = await import('./connector/admin-shell.js');
      process.exitCode = await runAdminShell(t);
      return;
    }
    case 'keepalive': {
      const keepalive = await import('./keepalive/index.js');
      const action = positional[1] || 'status';
      if (action === 'install' && flags.elevated) {
        const { completeServiceInstall } = await import('./keepalive/windows-service-setup.js');
        process.exitCode = await completeServiceInstall(t);
      } else if (action === 'install') printJson(await keepalive.install(config));
      else if (action === 'uninstall') printJson(await keepalive.uninstall(config));
      else if (action === 'restart') printJson(keepalive.restart(config));
      else if (action === 'status') printJson(keepalive.status(config));
      else throw new Error(`unknown keepalive action: ${action}`);
      return;
    }
    case 'plugin': {
      const plugin = await import('./herdr-plugin.js');
      const action = positional[1] || 'status';
      if (action === 'link') printJson(plugin.register());
      else if (action === 'unlink') printJson(plugin.unregister());
      else if (action === 'status') printJson(plugin.registrationStatus());
      else throw new Error(`unknown plugin action: ${action}`);
      return;
    }
    case 'notifications': {
      const action = positional[1] || 'test';
      if (action !== 'test') throw new Error(`unknown notifications action: ${action}`);
      const { hasNotificationTargets } = await import('./notifications-config.js');
      if (!hasNotificationTargets(config.notifications)) {
        const message = t('notifications.testNoTargets');
        if (flags.json) printJson({ ok: false, results: [], message });
        else process.stderr.write(`${message}\n`);
        process.exitCode = 1;
        return;
      }
      const { sendTestNotification } = await import('./connector/agent-webhook.js');
      const { ensureRuntime } = await import('./runtime.js');
      const runtime = ensureRuntime();
      const results = await sendTestNotification(config.notifications, { hostId: runtime.hostId });
      const failed = results.filter((entry) => !entry.ok);
      const ok = failed.length === 0 && results.length > 0;
      if (flags.json) {
        printJson({ ok, results });
      } else if (ok) {
        process.stdout.write(`${t('notifications.testOk', { count: results.length })}\n`);
      } else {
        const detail = failed
          .map((entry) => `${entry.targetName}: ${entry.error ?? 'error'}`)
          .join('; ');
        process.stderr.write(
          `${t('notifications.testFailed', { ok: results.length - failed.length, total: results.length, detail })}\n`,
        );
      }
      if (!ok) process.exitCode = 1;
      return;
    }
    case 'config': {
      // Handy when reporting a problem: where does this install read from?
      printJson({ configPath: configPath(), stateDir: stateDir(), config });
      return;
    }
    default:
      process.stderr.write(`herdr-remote: unknown command "${command}"\n\n${USAGE}`);
      process.exitCode = 2;
  }
}

/** Runs the command line and reports a failure as the exit code. */
function run() {
  main().catch((error) => {
    process.stderr.write(`herdr-remote: ${error.message}\n`);
    process.exitCode = 1;
  });
}

export { run, parseArgs, describeStatus };
