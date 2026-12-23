import os from 'node:os';
import type { IPty, spawn } from 'node-pty';
import { nodePty } from './node-pty-loader.js';

interface PtySessionOptions {
  command?: string;
  args?: string[];
  cwd?: string;
  socketPath?: string | null;
  platform?: NodeJS.Platform;
  spawn?: typeof spawn;
  fastWindowsPty?: boolean;
  /** Set on top of the cleaned environment, after Herdr's own variables are gone. */
  env?: Record<string, string>;
}

interface PtyStartOptions {
  cols?: number;
  rows?: number;
  onData?: (data: string) => void;
  onExit?: (event: { exitCode: number; signal?: number }) => void;
}

/**
 * Variables that name the terminal this process was started from. The Herdr
 * client's outer terminal is the browser's xterm.js, and from Herdr 0.9.2 the
 * client reads these to pick image transports: one that believes it runs in
 * Ghostty, kitty or WezTerm hands images over as local file paths no browser
 * can open. Herdr strips the same list from its own panes.
 */
const OUTER_TERMINAL_ENV = [
  'TERM_PROGRAM',
  'TERM_PROGRAM_VERSION',
  'ITERM_SESSION_ID',
  'LC_TERMINAL',
  'LC_TERMINAL_VERSION',
  'WEZTERM_PANE',
  'KITTY_WINDOW_ID',
  'WT_SESSION',
  'TMUX',
  'TMUX_PANE',
  'STY',
  'ZELLIJ',
  'ZELLIJ_SESSION_NAME',
  'ZELLIJ_PANE_ID',
];

class PtySession {
  static DEFAULT_COLS = 100;
  static DEFAULT_ROWS = 30;
  static MIN_DIMENSION = 2;
  static MAX_DIMENSION = 500;

  readonly command: string;
  readonly args: string[];
  readonly cwd: string;
  readonly socketPath: string | null | undefined;
  readonly platform: NodeJS.Platform;
  readonly fastWindowsPty: boolean;
  private readonly extraEnv: Record<string, string>;
  private readonly spawnPty: typeof spawn;
  terminal: IPty | null;
  startedAt: string | null;

  constructor({
    command,
    args = [],
    cwd = os.homedir(),
    socketPath,
    platform = process.platform,
    spawn: spawnPty = nodePty().spawn,
    fastWindowsPty = false,
    env = {},
  }: PtySessionOptions = {}) {
    if (typeof command !== 'string' || command.length === 0)
      throw new TypeError('command must be a non-empty string');
    if (!Array.isArray(args) || !args.every((arg) => typeof arg === 'string'))
      throw new TypeError('args must be strings');
    this.command = command;
    this.args = args;
    this.cwd = cwd;
    this.socketPath = socketPath;
    this.platform = platform;
    this.fastWindowsPty = fastWindowsPty;
    this.extraEnv = env;
    this.spawnPty = spawnPty;
    this.terminal = null;
    this.startedAt = null;
  }

  static childEnv(
    socketPath: string | null | undefined,
    source: NodeJS.ProcessEnv = process.env,
  ): NodeJS.ProcessEnv {
    const env = { ...source };
    for (const key of Object.keys(env)) {
      if (key.startsWith('HERDR_')) delete env[key];
    }
    for (const key of OUTER_TERMINAL_ENV) delete env[key];
    if (socketPath) env.HERDR_SOCKET_PATH = socketPath;
    env.TERM = 'xterm-256color';
    env.COLORTERM = 'truecolor';
    return env;
  }

  static clampDimension(value: unknown, fallback: number): number {
    const numeric = Number(value);
    if (!Number.isInteger(numeric)) return fallback;
    return Math.min(PtySession.MAX_DIMENSION, Math.max(PtySession.MIN_DIMENSION, numeric));
  }

  static mergeEnv(
    base: NodeJS.ProcessEnv,
    extra: Record<string, string>,
    platform: NodeJS.Platform = process.platform,
  ): Record<string, string> {
    const merged = { ...base } as Record<string, string>;
    if (platform === 'win32') {
      // Windows often keys PATH as `Path`; drop case-variants before overlaying.
      const extraUpper = new Set(Object.keys(extra).map((key) => key.toUpperCase()));
      for (const key of Object.keys(merged)) {
        if (extraUpper.has(key.toUpperCase())) delete merged[key];
      }
    }
    return { ...merged, ...extra };
  }

  start({ cols, rows, onData, onExit }: PtyStartOptions): this {
    if (this.terminal) throw new Error('PTY session already started');
    // The Herdr UI needs the bundled ConPTY's Kitty and mouse reporting.
    this.terminal = this.spawnPty(this.command, this.args, {
      name: 'xterm-256color',
      cols: PtySession.clampDimension(cols, PtySession.DEFAULT_COLS),
      rows: PtySession.clampDimension(rows, PtySession.DEFAULT_ROWS),
      cwd: this.cwd,
      env: PtySession.mergeEnv(PtySession.childEnv(this.socketPath), this.extraEnv, this.platform),
      ...(this.platform === 'win32'
        ? this.fastWindowsPty
          ? { useConpty: false }
          : { useConptyDll: true }
        : {}),
    });
    this.startedAt = new Date().toISOString();
    const terminal = this.terminal;
    if (onData) terminal.onData(onData);
    if (onExit) {
      terminal.onExit((event) => {
        this.terminal = null;
        onExit(event);
      });
    }
    return this;
  }

  write(data: Buffer | string): void {
    if (!this.terminal) return;
    this.terminal.write(Buffer.isBuffer(data) ? data.toString('utf8') : String(data));
  }

  resize(cols: unknown, rows: unknown): void {
    if (!this.terminal) return;
    this.terminal.resize(
      PtySession.clampDimension(cols, PtySession.DEFAULT_COLS),
      PtySession.clampDimension(rows, PtySession.DEFAULT_ROWS),
    );
  }

  pause(): void {
    this.terminal?.pause?.();
  }

  resume(): void {
    this.terminal?.resume?.();
  }

  info(): {
    pid: number | null;
    command: string;
    cols: number | null;
    rows: number | null;
    cwd: string;
    createdAt: string | null;
  } {
    return {
      pid: this.terminal?.pid || null,
      command: this.command,
      cols: this.terminal?.cols || null,
      rows: this.terminal?.rows || null,
      cwd: this.cwd,
      createdAt: this.startedAt,
    };
  }

  kill(): void {
    try {
      this.terminal?.kill();
    } catch {
      // The process has already exited.
    }
    this.terminal = null;
  }
}

export { PtySession };
