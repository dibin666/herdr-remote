// `herdr-remote open-link`: what the `xdg-open`, `open` and Windows `open-link`
// stand-ins of `tool-forward.ts` run when a browser window's Herdr client opens
// a link.
//
// A lone web link goes to the host connector, which sends it to the window
// that clicked it. Anything else — another argument shape, a client outside a
// browser window, a connector that is gone or did not take it — runs the real
// command (or `cmd /d /c start` on Windows when no opener binary exists), so
// nothing that used to open on the workstation stops opening.

import { sanitizeOpenLinkUrl } from 'herdr-remote-relay/protocol';
import {
  type Connect,
  type Run,
  defaultConnect,
  readEnv,
  request,
  resolveToolTarget,
  runCommand,
  runReal,
} from './shim-runner.js';
import { TOOL_STREAM_ENV } from './tool-endpoint.js';

/** Long enough for a busy connector, short enough that a click still feels like one. */
const FORWARD_TIMEOUT_MS = 2_000;

/**
 * Prepare a single target for `cmd.exe /d /c start "" <target>`.
 *
 * Rejects control characters and double quotes so fallback targets cannot break
 * out of `start`; escapes cmd metacharacters when the target has no whitespace
 * (Node/libuv only wraps whitespace-containing arguments in quotes).
 */
export function escapeCmdStartArg(value: string): string | null {
  if (!value || /[\r\n\0"]/.test(value)) return null;
  if (/\s/.test(value)) return value.includes('%') ? null : value;
  return value.replace(/[&|<>^()!]/g, '^$&');
}

function runWindowsStartFallback(args: string[], env: NodeJS.ProcessEnv, run: Run): number | null {
  if (args.length !== 1 || args[0].startsWith('-')) return null;
  const target = escapeCmdStartArg(args[0]);
  if (!target) return null;
  const comspec = readEnv(env, 'ComSpec', 'win32') || 'cmd.exe';
  return run(comspec, ['/d', '/c', 'start', '', target], env);
}

export async function runLinkShim(
  argv: string[],
  {
    env = process.env,
    connect = defaultConnect,
    run = runCommand,
    platform = process.platform,
  }: {
    env?: NodeJS.ProcessEnv;
    connect?: Connect;
    run?: Run;
    platform?: NodeJS.Platform;
  } = {},
): Promise<number> {
  const [shim, ...args] = argv;
  if (!shim) return 2;
  const stream = readEnv(env, TOOL_STREAM_ENV, platform);
  const target = resolveToolTarget(env, platform);
  const url = args.length === 1 ? sanitizeOpenLinkUrl(args[0]) : null;
  if (url && stream && target) {
    const reply = await request(target, { stream, kind: 'link', url }, FORWARD_TIMEOUT_MS, connect);
    if (reply?.ok) return 0;
  }
  return runReal(shim, args, env, run, {
    platform,
    fallback: ({ env: nextEnv }) =>
      platform === 'win32' ? runWindowsStartFallback(args, nextEnv, run) : null,
  });
}
