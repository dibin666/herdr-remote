// Endpoint file and token helpers for Windows loopback tool forwarding.
//
// Linux and macOS talk to the host connector over a mode-0600 Unix domain
// socket. On Windows the connector binds a random ephemeral loopback port on
// 127.0.0.1 and publishes `{ port, token }` in a private file inside its state
// directory, keeping the secret out of child process environment variables.

import { randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** The window a Herdr client belongs to, as its stand-ins see it. */
export const TOOL_STREAM_ENV = 'HERDR_REMOTE_TOOL_STREAM';
/** Where POSIX stand-ins reach the connector's Unix domain socket. */
export const TOOL_SOCKET_ENV = 'HERDR_REMOTE_TOOL_SOCKET';
/** Where Windows stand-ins read the connector's loopback endpoint JSON file. */
export const TOOL_ENDPOINT_ENV = 'HERDR_REMOTE_TOOL_ENDPOINT';
export const TOOL_LOOPBACK_HOST = '127.0.0.1';

const TOOL_TOKEN_BYTES = 32;
const TEMP_SUFFIX_BYTES = 4;

interface ToolEndpoint {
  port: number;
  token: string;
}

export function generateToolToken(): string {
  return randomBytes(TOOL_TOKEN_BYTES).toString('hex');
}

export function toolTokenMatches(expected: string | null, received: unknown): boolean {
  if (!expected || typeof received !== 'string') return false;
  const want = Buffer.from(expected, 'utf8');
  const got = Buffer.from(received, 'utf8');
  return want.length === got.length && timingSafeEqual(want, got);
}

/** Atomically record the Windows loopback port and fresh token for stand-ins. */
export function publishToolEndpoint(file: string, port: number, token: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const suffix = randomBytes(TEMP_SUFFIX_BYTES).toString('hex');
  const temporary = `${file}.${process.pid}.${suffix}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify({ port, token }), { mode: 0o600 });
    fs.renameSync(temporary, file);
  } catch (error) {
    try {
      fs.rmSync(temporary, { force: true });
    } catch {
      // Best-effort cleanup of the temporary file after a failed publish.
    }
    throw error;
  }
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    // The state directory is already private to this account.
  }
}

/** Read a published Windows loopback endpoint, or null when absent or invalid. */
export function readToolEndpoint(file: string): ToolEndpoint | null {
  let raw: { port?: unknown; token?: unknown };
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    // Missing or unreadable endpoint file means no connector is listening.
    return null;
  }
  if (
    !raw ||
    typeof raw !== 'object' ||
    !Number.isInteger(raw.port) ||
    (raw.port as number) < 1 ||
    (raw.port as number) > 65_535 ||
    typeof raw.token !== 'string' ||
    raw.token.length === 0
  ) {
    return null;
  }
  return { port: raw.port as number, token: raw.token };
}
