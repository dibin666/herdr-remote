// `herdr-remote clipboard`: what the clipboard stand-ins of `tool-forward.ts`
// (`wl-copy`, `wl-paste`, `xclip`, `xsel`, `pbcopy`, `pbpaste` on POSIX;
// `clip`, `pbcopy`, `pbpaste`, `get-clipboard`, `set-clipboard`, `win32yank` on
// Windows) run when a browser window's Herdr client reads or writes the clipboard.
//
// A text write goes to the host connector, which sends it to the window's own
// clipboard. A text read asks the connector for that window's clipboard and
// prints the answer. Anything else — another argument shape, a non-text
// target, a connector that is gone or did not take it — runs the real
// command, so the workstation's clipboard still does everything it used to.

import path from 'node:path';
import { CLIPBOARD_TEXT_MAX_CHARS } from 'herdr-remote-relay/protocol';
import {
  type Connect,
  type Run,
  defaultConnect,
  findRealExecutable,
  readEnv,
  request,
  resolveToolTarget,
  runCommand,
  runReal,
} from './shim-runner.js';
import { TOOL_STREAM_ENV } from './tool-endpoint.js';

/** Clipboard writes feel instant or they never went. */
const WRITE_TIMEOUT_MS = 2_000;
/**
 * Reads wait on a relay round trip and a browser clipboard read; the
 * connector gives up a second sooner, so its answer always arrives first.
 */
const READ_TIMEOUT_MS = 6_000;

const hasFlag = (args: string[], ...names: string[]) => args.some((arg) => names.includes(arg));

/**
 * The value of a `--type`/`--type=T` argument, or null when absent. The
 * clipboard tools only forward text; any other declared target is for the
 * real command (image paste bridging stays on the workstation's clipboard).
 */
function typeArg(args: string[]): string | null {
  for (let i = 0; i < args.length; i += 1) {
    if ((args[i] === '--type' || args[i] === '-t') && i + 1 < args.length) return args[i + 1];
    if (args[i].startsWith('--type=')) return args[i].slice('--type='.length);
  }
  return null;
}

const isTextTarget = (target: string | null) =>
  target === null || target.startsWith('text/') || target === 'UTF8_STRING' || target === 'STRING';

function normalizeToolName(tool: string): string {
  return path.win32
    .basename(tool)
    .toLowerCase()
    .replace(/\.(cmd|bat|exe)$/i, '');
}

/**
 * What the invocation means, or null to run the real command. Only shapes the
 * forward path understands are claimed; primary/secondary selections, image
 * targets and service modes all keep acting on the workstation's clipboard.
 */
export function clipboardOp(tool: string, args: string[]): 'read' | 'write' | 'clear' | null {
  switch (normalizeToolName(tool)) {
    case 'pbcopy':
      return 'write';
    case 'pbpaste':
      return 'read';
    case 'clip':
      // Windows clip.exe accepts no operational arguments (only /? for help).
      return args.length === 0 ? 'write' : null;
    case 'set-clipboard':
      // Claim stdin writes only; PowerShell flags like -Path or -Value stay local.
      return args.length === 0 ? 'write' : null;
    case 'get-clipboard': {
      for (let i = 0; i < args.length; i += 1) {
        const arg = args[i].toLowerCase();
        if (arg === '-raw') continue;
        if (arg === '-format') {
          if (i + 1 >= args.length || args[i + 1].toLowerCase() !== 'text') return null;
          i += 1;
          continue;
        }
        return null;
      }
      return 'read';
    }
    case 'win32yank': {
      let op: 'read' | 'write' | null = null;
      for (const arg of args) {
        if (arg === '-i') {
          if (op && op !== 'write') return null;
          op = 'write';
        } else if (arg === '-o') {
          if (op && op !== 'read') return null;
          op = 'read';
        } else if (arg !== '--crlf' && arg !== '--lf') {
          return null;
        }
      }
      return op;
    }
    case 'wl-copy':
      if (hasFlag(args, '-p', '--primary')) return null;
      if (hasFlag(args, '-c', '--clear')) return 'clear';
      return isTextTarget(typeArg(args)) ? 'write' : null;
    case 'wl-paste':
      if (hasFlag(args, '-p', '--primary')) return null;
      if (hasFlag(args, '-l', '--list-types') || hasFlag(args, '-w', '--watch')) return null;
      return isTextTarget(typeArg(args)) ? 'read' : null;
    case 'xclip': {
      const at = args.findIndex((arg) => arg === '-selection' || arg === '--selection');
      const selection = at >= 0 && at + 1 < args.length ? args[at + 1] : null;
      // No selection flag means xclip's default `primary`, which is not the
      // browser's clipboard either way.
      if (selection !== 'clipboard' && selection !== 'clip') return null;
      if (hasFlag(args, '-out', '-o', '--out')) return 'read';
      if (hasFlag(args, '-in', '-i', '--in')) return 'write';
      return null;
    }
    case 'xsel': {
      if (!hasFlag(args, '-b', '--clipboard')) return null;
      if (hasFlag(args, '-o', '--output')) return 'read';
      if (hasFlag(args, '-i', '--input')) return 'write';
      if (hasFlag(args, '-d', '--delete')) return 'clear';
      return null;
    }
    default:
      return null;
  }
}

function windowsPowerShell(restPath: string, env: NodeJS.ProcessEnv): string {
  const onPath = findRealExecutable('powershell', restPath, env, 'win32');
  if (onPath) return onPath;
  const root = readEnv(env, 'SystemRoot', 'win32') || readEnv(env, 'WINDIR', 'win32');
  if (root) {
    return path.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  }
  return 'powershell.exe';
}

function runWindowsClipboardFallback(
  toolName: string,
  op: 'read' | 'write' | 'clear',
  restPath: string,
  env: NodeJS.ProcessEnv,
  run: Run,
  input?: string,
): number | null {
  const normalized = normalizeToolName(toolName);
  if (
    (normalized === 'pbcopy' || normalized === 'set-clipboard' || normalized === 'win32yank') &&
    (op === 'write' || op === 'clear')
  ) {
    const clip = findRealExecutable('clip', restPath, env, 'win32');
    if (!clip) return null;
    return run(clip, [], env, input ?? '');
  }
  if (
    (normalized === 'pbpaste' || normalized === 'get-clipboard' || normalized === 'win32yank') &&
    op === 'read'
  ) {
    return run(
      windowsPowerShell(restPath, env),
      ['-NoProfile', '-NonInteractive', '-Command', 'Get-Clipboard -Raw'],
      env,
    );
  }
  return null;
}

async function readAll(stream: NodeJS.ReadableStream): Promise<string> {
  let data = '';
  stream.setEncoding('utf8');
  for await (const chunk of stream) data += chunk;
  return data;
}

export async function runClipboardShim(
  argv: string[],
  {
    env = process.env,
    stdin = process.stdin,
    stdout = process.stdout,
    connect = defaultConnect,
    run = runCommand,
    platform = process.platform,
  }: {
    env?: NodeJS.ProcessEnv;
    stdin?: NodeJS.ReadableStream;
    stdout?: NodeJS.WritableStream;
    connect?: Connect;
    run?: Run;
    platform?: NodeJS.Platform;
  } = {},
): Promise<number> {
  const [shim, ...args] = argv;
  if (!shim) return 2;
  const op = clipboardOp(path.win32.basename(shim), args);
  if (!op) return runReal(shim, args, env, run, { platform });
  const stream = readEnv(env, TOOL_STREAM_ENV, platform);
  const target = resolveToolTarget(env, platform);
  if (op === 'write' || op === 'clear') {
    const text = op === 'clear' ? '' : await readAll(stdin);
    if (stream && target && text.length <= CLIPBOARD_TEXT_MAX_CHARS) {
      const reply = await request(
        target,
        { stream, kind: 'clipboard_write', text },
        WRITE_TIMEOUT_MS,
        connect,
      );
      if (reply?.ok) return 0;
    }
    // The write still belongs on this workstation's clipboard then — with its
    // stdin, which the real command can no longer read itself.
    return runReal(shim, args, env, run, {
      input: text,
      platform,
      fallback: ({ name, restPath, env: nextEnv }) =>
        platform === 'win32'
          ? runWindowsClipboardFallback(name, op, restPath, nextEnv, run, text)
          : null,
    });
  }
  if (stream && target) {
    const reply = await request(
      target,
      { stream, kind: 'clipboard_read' },
      READ_TIMEOUT_MS,
      connect,
    );
    if (reply?.ok && typeof reply.text === 'string') {
      stdout.write(reply.text);
      return 0;
    }
  }
  return runReal(shim, args, env, run, {
    platform,
    fallback: ({ name, restPath, env: nextEnv }) =>
      platform === 'win32' ? runWindowsClipboardFallback(name, op, restPath, nextEnv, run) : null,
  });
}
