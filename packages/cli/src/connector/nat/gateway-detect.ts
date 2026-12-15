// Cross-platform IPv4 default gateway detection (Linux /proc/net/route,
// macOS `route -n get default`, Windows `route print 0.0.0.0`), falling back
// to the active LAN interface's subnet `.1` only when OS detection fails.

import { execFile as execFileCb } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import { promisify } from 'node:util';
import {
  collectHostInterfaces,
  isBlockedCandidateIp,
  isVirtualOrBlockedInterface,
  normalizeIp,
  parseIpv4Octets,
} from './interface-filter.js';

const execFileAsync = promisify(execFileCb);
const GATEWAY_CMD_TIMEOUT_MS = 2_000;

export interface DetectDefaultGatewayOptions {
  platform?: NodeJS.Platform;
  endianness?: 'BE' | 'LE';
  interfaces?: ReturnType<typeof os.networkInterfaces>;
  readFile?: (filePath: string, encoding: BufferEncoding) => Promise<string>;
  execFile?: (
    file: string,
    args: readonly string[],
    options: { timeout: number },
  ) => Promise<{ stdout: string; stderr: string }>;
}

function parseHexGateway(hex: string, endianness: 'BE' | 'LE'): string | null {
  if (!/^[0-9a-fA-F]{8}$/.test(hex)) return null;
  const value = Number.parseInt(hex, 16) >>> 0;
  if (value === 0) return null;
  const bytes =
    endianness === 'LE'
      ? [value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff]
      : [(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff];
  return bytes.join('.');
}

function parseLinuxProcNetRoute(
  content: string,
  endianness: 'BE' | 'LE',
  interfaces: ReturnType<typeof os.networkInterfaces>,
): string | null {
  const candidates: Array<{ gateway: string; metric: number }> = [];
  const lines = content.split(/\r?\n/);
  for (let i = 1; i < lines.length; i += 1) {
    const cols = lines[i].trim().split(/\s+/);
    if (cols.length < 8) continue;
    const [iface, destination, gatewayHex, flagsHex, , , metricStr, mask] = cols;
    if (destination !== '00000000' || mask !== '00000000') continue;
    const flags = Number.parseInt(flagsHex, 16);
    // Require RTF_UP (0x1) and RTF_GATEWAY (0x2).
    if ((flags & 0x3) !== 0x3) continue;
    const ifaceAddrs = (interfaces[iface] ?? []).map((e) => e.address);
    if (isVirtualOrBlockedInterface(iface, ifaceAddrs)) continue;
    const gateway = parseHexGateway(gatewayHex, endianness);
    if (!gateway || isBlockedCandidateIp(gateway)) continue;
    const metric = Number.parseInt(metricStr, 10);
    candidates.push({ gateway, metric: Number.isFinite(metric) ? metric : 1_000 });
  }
  candidates.sort((a, b) => a.metric - b.metric);
  return candidates[0]?.gateway ?? null;
}

function parseDarwinRouteOutput(
  stdout: string,
  interfaces: ReturnType<typeof os.networkInterfaces>,
): string | null {
  const gatewayMatch = /^\s*gateway:\s*(\S+)/m.exec(stdout);
  if (!gatewayMatch) return null;
  const gateway = normalizeIp(gatewayMatch[1]);
  if (net.isIP(gateway) !== 4 || isBlockedCandidateIp(gateway)) return null;
  const ifaceMatch = /^\s*interface:\s*(\S+)/m.exec(stdout);
  if (ifaceMatch) {
    const iface = ifaceMatch[1];
    const ifaceAddrs = (interfaces[iface] ?? []).map((e) => e.address);
    if (isVirtualOrBlockedInterface(iface, ifaceAddrs)) return null;
  }
  return gateway;
}

function parseWindowsRouteOutput(stdout: string): string | null {
  const candidates: Array<{ gateway: string; metric: number }> = [];
  for (const line of stdout.split(/\r?\n/)) {
    const match = /^\s*0\.0\.0\.0\s+0\.0\.0\.0\s+(\d+\.\d+\.\d+\.\d+)\s+\S+\s+(\d+)\s*$/.exec(line);
    if (!match) continue;
    const gateway = match[1];
    if (net.isIP(gateway) !== 4 || isBlockedCandidateIp(gateway)) continue;
    const metric = Number.parseInt(match[2], 10);
    candidates.push({ gateway, metric: Number.isFinite(metric) ? metric : 1_000 });
  }
  candidates.sort((a, b) => a.metric - b.metric);
  return candidates[0]?.gateway ?? null;
}

function fallbackGatewayFromLan(
  interfaces: ReturnType<typeof os.networkInterfaces>,
): string | null {
  const { lan } = collectHostInterfaces({ interfaces, includeIpv6: false });
  const primary = lan[0];
  if (!primary) return null;
  const ip = parseIpv4Octets(primary.address);
  if (!ip) return null;
  const mask = primary.netmask ? parseIpv4Octets(primary.netmask) : null;
  if (mask) {
    const ipInt = ((ip[0] << 24) | (ip[1] << 16) | (ip[2] << 8) | ip[3]) >>> 0;
    const maskInt = ((mask[0] << 24) | (mask[1] << 16) | (mask[2] << 8) | mask[3]) >>> 0;
    // Compute first host address in the subnet when mask has at least /30 space.
    if (~maskInt >>> 0 >= 3) {
      const gwInt = ((ipInt & maskInt) + 1) >>> 0;
      return `${(gwInt >>> 24) & 0xff}.${(gwInt >>> 16) & 0xff}.${(gwInt >>> 8) & 0xff}.${gwInt & 0xff}`;
    }
  }
  return `${ip[0]}.${ip[1]}.${ip[2]}.1`;
}

/**
 * Detect the real IPv4 default gateway using OS routing tables (Linux
 * `/proc/net/route`, macOS `route -n get default`, Windows `route print 0.0.0.0`),
 * falling back to the active LAN interface's `.1` gateway only if OS detection fails.
 */
export async function detectDefaultGateway(
  options: DetectDefaultGatewayOptions = {},
): Promise<string | null> {
  const platform = options.platform ?? process.platform;
  const endianness = options.endianness ?? os.endianness();
  const interfaces = options.interfaces ?? os.networkInterfaces();
  const readFile = options.readFile ?? ((p, enc) => fs.readFile(p, enc));
  const execFile =
    options.execFile ??
    ((file, args, opts) =>
      execFileAsync(file, [...args], { timeout: opts.timeout, encoding: 'utf8' }));

  try {
    if (platform === 'linux') {
      const content = await readFile('/proc/net/route', 'utf8');
      const gw = parseLinuxProcNetRoute(content, endianness, interfaces);
      if (gw) return gw;
    } else if (platform === 'darwin') {
      const { stdout } = await execFile('route', ['-n', 'get', 'default'], {
        timeout: GATEWAY_CMD_TIMEOUT_MS,
      });
      const gw = parseDarwinRouteOutput(stdout, interfaces);
      if (gw) return gw;
    } else if (platform === 'win32') {
      const { stdout } = await execFile('route', ['print', '0.0.0.0'], {
        timeout: GATEWAY_CMD_TIMEOUT_MS,
      });
      const gw = parseWindowsRouteOutput(stdout);
      if (gw) return gw;
    }
  } catch {
    // OS route command or /proc/net/route unavailable; fall back to LAN subnet heuristic.
  }

  return fallbackGatewayFromLan(interfaces);
}
