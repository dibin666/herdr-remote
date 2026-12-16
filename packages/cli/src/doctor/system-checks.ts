// Local runtime/environment and Herdr binary/socket diagnostic checks.

import fs from 'node:fs';
import path from 'node:path';
import type { Config } from '../config.js';
import { MIN_HERDR_VERSION } from '../herdr-command.js';
import type { Translate } from '../i18n/index.js';
import { type DiagnosticCheck, type DoctorDeps, makeCheck, withTimeout } from './redact.js';

const MIN_NODE_MAJOR = 22;
const HERDR_VERSION_TIMEOUT_MS = 3_000;
const HERDR_SOCKET_TIMEOUT_MS = 1_500;

function nearestExistingDir(targetPath: string): string | null {
  let cursor = targetPath;
  for (let depth = 0; depth < 12; depth += 1) {
    if (fs.existsSync(cursor)) return cursor;
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return null;
}

function checkPaths(
  cfgPath: string,
  stDir: string,
  rtPath: string,
  platform: NodeJS.Platform,
  t: Translate,
): DiagnosticCheck {
  const title = t('doctor.check.paths.title');
  const configExists = fs.existsSync(cfgPath);
  let configValidJson = true;
  if (configExists) {
    try {
      JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    } catch {
      configValidJson = false;
    }
  }

  const stateDirExists = fs.existsSync(stDir);
  let stateDirWritable = false;
  let stateDirMode: string | null = null;
  let runtimeFileMode: string | null = null;
  const permissionIssues: string[] = [];

  try {
    const target = stateDirExists ? stDir : nearestExistingDir(stDir);
    if (target) {
      fs.accessSync(target, fs.constants.R_OK | fs.constants.W_OK);
      stateDirWritable = true;
    }
  } catch {
    stateDirWritable = false;
  }

  if (platform !== 'win32') {
    if (stateDirExists) {
      try {
        const mode = fs.statSync(stDir).mode & 0o777;
        stateDirMode = `0${mode.toString(8)}`;
        if ((mode & 0o002) !== 0) permissionIssues.push(`stateDir ${stateDirMode}`);
      } catch {
        // Unreadable stat is already reflected by writability check.
      }
    }
    if (fs.existsSync(rtPath)) {
      try {
        const mode = fs.statSync(rtPath).mode & 0o777;
        runtimeFileMode = `0${mode.toString(8)}`;
        if ((mode & 0o077) !== 0) permissionIssues.push(`runtime.json ${runtimeFileMode}`);
      } catch {
        // Ignore stat failures on optional runtime file.
      }
    }
  }

  const details = {
    configPath: cfgPath,
    configExists,
    configValidJson,
    stateDir: stDir,
    stateDirExists,
    stateDirWritable,
    ...(stateDirMode ? { stateDirMode } : {}),
    ...(runtimeFileMode ? { runtimeFileMode } : {}),
  };

  if (!configValidJson) {
    return makeCheck(
      'runtime.paths',
      'runtime',
      title,
      'fail',
      t('doctor.paths.configInvalid', { configPath: cfgPath }),
      details,
      t('doctor.paths.configInvalidFix', { configPath: cfgPath }),
    );
  }
  if (!stateDirWritable) {
    return makeCheck(
      'runtime.paths',
      'runtime',
      title,
      'fail',
      t('doctor.paths.notWritable', { stateDir: stDir }),
      details,
      t('doctor.paths.notWritableFix', { stateDir: stDir }),
    );
  }
  if (permissionIssues.length > 0) {
    return makeCheck(
      'runtime.paths',
      'runtime',
      title,
      'warn',
      t('doctor.paths.loosePerms', { detail: permissionIssues.join(', ') }),
      details,
      t('doctor.paths.loosePermsFix', { stateDir: stDir, runtimePath: rtPath }),
    );
  }
  return makeCheck(
    'runtime.paths',
    'runtime',
    title,
    'ok',
    t('doctor.paths.ok', { configPath: cfgPath, stateDir: stDir }),
    details,
  );
}

export function checkRuntimeChecks(
  config: Config,
  deps: DoctorDeps,
  platform: NodeJS.Platform,
  arch: string,
  nodeVersion: string,
  t: Translate,
): DiagnosticCheck[] {
  const major = Number.parseInt(nodeVersion.split('.')[0] || '0', 10);
  const nodeOk = Number.isInteger(major) && major >= MIN_NODE_MAJOR;
  const nodeCheck = makeCheck(
    'runtime.node',
    'runtime',
    t('doctor.check.node.title'),
    nodeOk ? 'ok' : 'fail',
    nodeOk
      ? t('doctor.node.ok', { version: nodeVersion, platform, arch })
      : t('doctor.node.old', { version: nodeVersion, minimum: MIN_NODE_MAJOR, platform, arch }),
    { nodeVersion, minNodeMajor: MIN_NODE_MAJOR, platform, arch },
    nodeOk ? undefined : t('doctor.node.fix', { minimum: MIN_NODE_MAJOR }),
  );

  const pathsCheck = checkPaths(
    deps.configPath(),
    deps.stateDir(),
    deps.runtimeStatePath(),
    platform,
    t,
  );

  const kaTitle = t('doctor.check.keepalive.title');
  let keepaliveCheck: DiagnosticCheck;
  try {
    const ka = deps.getKeepaliveStatus(config);
    const details: Record<string, unknown> = {
      manager: ka.manager,
      installed: ka.installed,
      active: ka.active,
      enabled: ka.enabled,
      ...(ka.linger !== undefined ? { linger: ka.linger } : {}),
    };
    if (ka.active) {
      keepaliveCheck = makeCheck(
        'runtime.keepalive',
        'runtime',
        kaTitle,
        'ok',
        t('doctor.keepalive.active', { manager: ka.manager }),
        details,
      );
    } else if (ka.manager === 'none') {
      keepaliveCheck = makeCheck(
        'runtime.keepalive',
        'runtime',
        kaTitle,
        'ok',
        t('doctor.keepalive.disabled'),
        details,
      );
    } else if (ka.installed) {
      keepaliveCheck = makeCheck(
        'runtime.keepalive',
        'runtime',
        kaTitle,
        'warn',
        t('doctor.keepalive.stopped', { manager: ka.manager }),
        details,
        t('doctor.keepalive.stoppedFix'),
      );
    } else {
      keepaliveCheck = makeCheck(
        'runtime.keepalive',
        'runtime',
        kaTitle,
        'warn',
        t('doctor.keepalive.notInstalled', { manager: ka.manager }),
        details,
        t('doctor.keepalive.notInstalledFix'),
      );
    }
  } catch (error) {
    keepaliveCheck = makeCheck(
      'runtime.keepalive',
      'runtime',
      kaTitle,
      'warn',
      t('doctor.keepalive.error', { message: (error as Error).message }),
    );
  }

  return [nodeCheck, pathsCheck, keepaliveCheck];
}

export async function checkHerdrChecks(
  config: Config,
  deps: DoctorDeps,
  platform: NodeJS.Platform,
  t: Translate,
): Promise<DiagnosticCheck[]> {
  const discovered = deps.findHerdr();
  const ver = discovered.found
    ? deps.getHerdrVersion({ command: discovered.command, timeout: HERDR_VERSION_TIMEOUT_MS })
    : { command: discovered.command, version: null, raw: null, supported: false, ok: false };

  const binTitle = t('doctor.check.herdrBinary.title');
  const binaryDetails = {
    command: discovered.command,
    source: discovered.source,
    found: discovered.found,
    version: ver.version,
    minimumVersion: MIN_HERDR_VERSION,
    supported: ver.supported,
  };
  let binaryCheck: DiagnosticCheck;
  if (!discovered.found || !ver.ok) {
    binaryCheck = makeCheck(
      'herdr.binary',
      'herdr',
      binTitle,
      'fail',
      t('doctor.herdr.missing'),
      binaryDetails,
      t('doctor.herdr.missingFix'),
    );
  } else if (!ver.version) {
    binaryCheck = makeCheck(
      'herdr.binary',
      'herdr',
      binTitle,
      'warn',
      t('doctor.herdr.versionUnknown', { command: discovered.command, source: discovered.source }),
      binaryDetails,
      t('doctor.herdr.versionUnknownFix', { command: discovered.command }),
    );
  } else if (!ver.supported) {
    binaryCheck = makeCheck(
      'herdr.binary',
      'herdr',
      binTitle,
      'warn',
      t('doctor.herdr.outdated', {
        command: discovered.command,
        version: ver.version,
        minimum: MIN_HERDR_VERSION,
      }),
      binaryDetails,
      t('doctor.herdr.outdatedFix', { minimum: MIN_HERDR_VERSION }),
    );
  } else {
    binaryCheck = makeCheck(
      'herdr.binary',
      'herdr',
      binTitle,
      'ok',
      t('doctor.herdr.ok', {
        command: discovered.command,
        version: ver.version,
        source: discovered.source,
      }),
      binaryDetails,
    );
  }

  const socketPath = deps.resolveSocketPath(config.herdr.socketPath);
  const inspection = deps.inspectSocket(socketPath);
  const elevatedProcess = deps.isElevated();
  const probe = await withTimeout(
    deps.probeHerdrServer(socketPath, { timeout: HERDR_SOCKET_TIMEOUT_MS, platform }),
    HERDR_SOCKET_TIMEOUT_MS + 250,
    () => ({ state: 'unavailable' as const, reason: 'socket probe timed out' }),
  );

  const srvTitle = t('doctor.check.herdrServer.title');
  const serverDetails = {
    socketPath,
    socketExists: inspection.ok || !inspection.missing,
    socketOk: inspection.ok,
    state: probe.state,
    stale: probe.state === 'stopped' && Boolean(probe.stale),
    elevatedProcess,
    elevatedRefusal: probe.state === 'unavailable' && Boolean(probe.elevated),
    ...(probe.state === 'unavailable' && probe.reason ? { reason: probe.reason } : {}),
  };

  let serverCheck: DiagnosticCheck;
  if (probe.state === 'running') {
    serverCheck = makeCheck(
      'herdr.server',
      'herdr',
      srvTitle,
      'ok',
      t('doctor.herdrServer.running', { socketPath }),
      serverDetails,
    );
  } else if (probe.state === 'stopped') {
    serverCheck = makeCheck(
      'herdr.server',
      'herdr',
      srvTitle,
      'warn',
      probe.stale
        ? t('doctor.herdrServer.stale', { socketPath })
        : t('doctor.herdrServer.stopped', { socketPath }),
      serverDetails,
      probe.stale ? t('doctor.herdrServer.staleFix') : t('doctor.herdrServer.stoppedFix'),
    );
  } else if (probe.elevated) {
    serverCheck = makeCheck(
      'herdr.server',
      'herdr',
      srvTitle,
      'fail',
      t('doctor.herdrServer.elevated', { socketPath }),
      serverDetails,
      t('doctor.herdrServer.elevatedFix'),
    );
  } else {
    serverCheck = makeCheck(
      'herdr.server',
      'herdr',
      srvTitle,
      'fail',
      t('doctor.herdrServer.unavailable', {
        socketPath,
        reason: probe.reason || 'unknown error',
      }),
      serverDetails,
      t('doctor.herdrServer.unavailableFix'),
    );
  }

  return [binaryCheck, serverCheck];
}
