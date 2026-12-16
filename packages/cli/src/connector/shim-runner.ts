// What the tool stand-ins of `tool-forward.ts` share: ask the connector over
// its Unix socket (POSIX) or authenticated loopback TCP endpoint (Windows), and
// run the command the stand-in stands in for when nobody takes the request.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { findOnSearchPath } from '../herdr-command.js';
import {
  TOOL_ENDPOINT_ENV,
  TOOL_LOOPBACK_HOST,
  TOOL_SOCKET_ENV,
  TOOL_STREAM_ENV,
  readToolEndpoint,
} from './tool-endpoint.js';

const DEFAULT_WINDOWS_PATHEXT = '.COM;.EXE;.BAT;.CMD';

interface ShimReply {
  ok: boolean;
  /** A clipboard read's answer text; the other requests carry none. */
  text?: string;
}

type ToolTarget =
  | { kind: 'socket'; socketPath: string }
  | { kind: 'tcp'; host: string; port: number; token: string };

export type Connect = (target: string | net.TcpNetConnectOpts) => net.Socket;
export type Run = (
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  input?: string,
) => number;

export interface RunRealOptions {
  input?: string;
  platform?: NodeJS.Platform;
  /**
   * Called on fallback when no real executable matching the shim's name exists
   * on the rest of PATH. Return null to report command-not-found (127).
   */
  fallback?: (context: { name: string; restPath: string; env: NodeJS.ProcessEnv }) => number | null;
}

export function defaultConnect(target: string | net.TcpNetConnectOpts): net.Socket {
  return typeof target === 'string' ? net.connect(target) : net.connect(target);
}

/** Read an environment variable, falling back to case-insensitive match on Windows. */
export function readEnv(
  env: NodeJS.ProcessEnv,
  name: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (env[name] !== undefined) return env[name];
  if (platform !== 'win32') return undefined;
  const upper = name.toUpperCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === upper) return value;
  }
  return undefined;
}

/** Resolve how the shim reaches the host connector from its environment. */
export function resolveToolTarget(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): ToolTarget | null {
  const endpointPath = readEnv(env, TOOL_ENDPOINT_ENV, platform);
  if (endpointPath) {
    const endpoint = readToolEndpoint(endpointPath);
    if (!endpoint) return null;
    return { kind: 'tcp', host: TOOL_LOOPBACK_HOST, ...endpoint };
  }
  const socketPath = readEnv(env, TOOL_SOCKET_ENV, platform);
  if (socketPath) return { kind: 'socket', socketPath };
  return null;
}

/**
 * Send `payload` to the connector and parse its one-line answer; `null` when
 * it cannot be reached or does not answer in time, which always means: run
 * the real command.
 */
export function request(
  target: ToolTarget,
  payload: Record<string, unknown>,
  timeoutMs: number,
  connect: Connect = defaultConnect,
): Promise<ShimReply | null> {
  return new Promise((resolve) => {
    let reply = '';
    let settled = false;
    let socket: net.Socket | undefined;
    const finish = (answer: ShimReply | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket?.destroy();
      resolve(answer);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    try {
      socket =
        target.kind === 'socket'
          ? connect(target.socketPath)
          : connect({ host: target.host, port: target.port });
    } catch {
      // A bad endpoint or unavailable transport falls back to the real command.
      finish(null);
      return;
    }
    const body = target.kind === 'tcp' ? { ...payload, token: target.token } : payload;
    socket.setEncoding('utf8');
    socket.on('connect', () => socket?.write(`${JSON.stringify(body)}\n`));
    socket.on('data', (chunk: string) => {
      reply += chunk;
      if (!reply.includes('\n')) return;
      try {
        finish(JSON.parse(reply) as ShimReply);
      } catch {
        finish(null);
      }
    });
    socket.on('error', () => finish(null));
    socket.on('close', () => finish(null));
  });
}

export function runCommand(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  input?: string,
): number {
  const result = spawnSync(command, args, {
    // A clipboard write the connector did not take still carries its text to
    // the real tool's stdin; every other fallback inherits the streams as-is.
    stdio: input === undefined ? 'inherit' : ['pipe', 'inherit', 'inherit'],
    env,
    input,
    // Node refuses direct spawns of .cmd/.bat scripts on Windows (CVE-2024-27980).
    shell: process.platform === 'win32' && /\.(cmd|bat)$/i.test(command),
  });
  return result.status ?? 1;
}

function unquotePathEntry(entry: string, platform: NodeJS.Platform): string {
  const trimmed = entry.trim();
  return platform === 'win32' ? trimmed.replace(/^"+|"+$/g, '') : trimmed;
}

function canonicalDir(directory: string, platform: NodeJS.Platform): string {
  const cleaned = unquotePathEntry(directory, platform);
  if (platform !== 'win32') return path.resolve(cleaned);
  if (/^[a-zA-Z]:|^\\\\/.test(cleaned)) {
    return path.win32.resolve(cleaned).toLowerCase();
  }
  return path.resolve(cleaned).replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase();
}

function isRegularFile(candidate: string): boolean {
  try {
    return fs.statSync(candidate).isFile();
  } catch {
    // Missing or unreadable candidate simply continues the PATH search.
    return false;
  }
}

function isExecutableFile(candidate: string): boolean {
  try {
    if (!fs.statSync(candidate).isFile()) return false;
    fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    // Missing or non-executable candidate simply continues the PATH search.
    return false;
  }
}

function windowsPathExts(env: NodeJS.ProcessEnv): string[] {
  const raw = readEnv(env, 'PATHEXT', 'win32') || DEFAULT_WINDOWS_PATHEXT;
  const seen = new Set<string>();
  const exts: string[] = [];
  for (const part of raw.split(';')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const ext = trimmed.startsWith('.') ? trimmed : `.${trimmed}`;
    const lower = ext.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    exts.push(ext);
  }
  return exts.length > 0 ? exts : ['.COM', '.EXE', '.BAT', '.CMD'];
}

function windowsCandidates(baseName: string, ext: string): string[] {
  if (process.platform === 'win32') return [`${baseName}${ext}`];
  // Linux/macOS filesystems are case-sensitive when testing win32 PATHEXT (.EXE vs .exe).
  return [
    ...new Set([
      `${baseName}${ext}`,
      `${baseName}${ext.toLowerCase()}`,
      `${baseName.toLowerCase()}${ext.toLowerCase()}`,
    ]),
  ];
}

/** Locate the real command on `searchPath`, respecting Windows PATHEXT when needed. */
export function findRealExecutable(
  name: string,
  searchPath: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (platform !== 'win32') return findOnSearchPath(searchPath, [name]);
  // Our Windows wrappers use .cmd; strip that so `clip.cmd` resolves `clip.exe`.
  const baseName = name.replace(/\.cmd$/i, '');
  const exts = windowsPathExts(env);
  const hasKnownExt = exts.some((ext) => baseName.toLowerCase().endsWith(ext.toLowerCase()));
  for (const rawEntry of searchPath.split(path.win32.delimiter)) {
    const directory = unquotePathEntry(rawEntry, 'win32');
    if (!directory) continue;
    if (hasKnownExt) {
      for (const candidateName of windowsCandidates(baseName, '')) {
        const candidate = path.join(directory, candidateName);
        if (isRegularFile(candidate)) return candidate;
      }
      continue;
    }
    for (const ext of exts) {
      for (const candidateName of windowsCandidates(baseName, ext)) {
        const candidate = path.join(directory, candidateName);
        if (isRegularFile(candidate)) return candidate;
      }
    }
    const bare = path.join(directory, baseName);
    if (isExecutableFile(bare)) return bare;
  }
  return null;
}

function prepareFallbackEnv(
  shim: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): { name: string; restPath: string; env: NodeJS.ProcessEnv } {
  const delimiter = platform === 'win32' ? path.win32.delimiter : path.posix.delimiter;
  const rawShimDir = platform === 'win32' ? path.win32.dirname(shim) : path.dirname(shim);
  const shimDir = canonicalDir(rawShimDir, platform);
  const currentPath = readEnv(env, 'PATH', platform) || '';
  const restPath = currentPath
    .split(delimiter)
    .filter((entry) => entry.trim() && canonicalDir(entry, platform) !== shimDir)
    .join(delimiter);
  // Without the stand-ins or the stream, whatever the real command starts
  // works on this workstation the ordinary way.
  const next: NodeJS.ProcessEnv = { ...env };
  const stripKeys = new Set([TOOL_STREAM_ENV, TOOL_SOCKET_ENV, TOOL_ENDPOINT_ENV]);
  if (platform === 'win32') {
    const stripUpper = new Set([...stripKeys, 'PATH'].map((key) => key.toUpperCase()));
    for (const key of Object.keys(next)) {
      if (stripUpper.has(key.toUpperCase())) delete next[key];
    }
  } else {
    for (const key of stripKeys) delete next[key];
  }
  next.PATH = restPath;
  const name = platform === 'win32' ? path.win32.basename(shim) : path.basename(shim);
  return { name, restPath, env: next };
}

/** Run the command the stand-in at `shim` stands in for, from the rest of PATH. */
export function runReal(
  shim: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  run: Run,
  { input, platform = process.platform, fallback }: RunRealOptions = {},
): number {
  const { name, restPath, env: next } = prepareFallbackEnv(shim, env, platform);
  const real = findRealExecutable(name, restPath, next, platform);
  if (real) return run(real, args, next, input);
  if (fallback) {
    const code = fallback({ name, restPath, env: next });
    if (code !== null) return code;
  }
  process.stderr.write(`herdr-remote: ${name} was not found on PATH\n`);
  return 127;
}
