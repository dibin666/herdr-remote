// AutoNAT v2 style active reachability dial-back prober (pure Node dgram + net).
//
// Sends a small authenticated UDP or TCP probe packet carrying a relay-minted
// nonce to verify that a host's advertised public/IPv6/UPnP endpoints are
// genuinely reachable from the relay's public egress before advertising them to
// browsers. Strictly rejects non-public IPs before opening any socket to
// prevent SSRF against relay-local or cloud metadata networks.

import crypto from 'node:crypto';
import dgram from 'node:dgram';
import net from 'node:net';
import { type NormalizedIp, normalizeIpAddress } from './ip-address.js';

export const PROBE_PACKET_PREFIX = 'HERDR-PROBE1\0';
export const PROBE_ACK_PREFIX = 'HERDR-PROBE-ACK1\0';
export const PROBE_MAX_CANDIDATES = 8;

const PROBE_DEFAULT_TIMEOUT_MS = 1_500;
const PROBE_DEFAULT_CONCURRENCY = 4;

const PROBE_MIN_NONCE_BYTES = 8;
const PROBE_MAX_NONCE_BYTES = 128;
const PROBE_MAX_ACK_BYTES = 512;
const PROBE_RETRY_MAX_DELAY_MS = 400;
const PROBE_MIN_TIMEOUT_MS = 50;
const PROBE_MAX_TIMEOUT_MS = 10_000;
const PROBE_MAX_PORT = 65_535;
const PROBE_NONCE_PATTERN = /^[\x21-\x7e]{8,128}$/;

const PROBE_PACKET_PREFIX_BUF = Buffer.from(PROBE_PACKET_PREFIX, 'utf8');
const PROBE_ACK_PREFIX_BUF = Buffer.from(PROBE_ACK_PREFIX, 'utf8');

export interface ProbeCandidate {
  ip: string;
  port: number;
  proto: 'udp' | 'tcp';
  scope?: string;
}

export interface ProbeHostCandidatesOptions {
  nonce: string;
  timeoutMs?: number;
  concurrency?: number;
  /** Test-only flag permitting loopback/private IPs. Never enable in production. */
  allowPrivateForTest?: boolean;
}

export interface ProbeCandidateResult {
  ip: string;
  port: number;
  proto: 'udp' | 'tcp';
  scope?: string;
  reachable: boolean;
  rttMs?: number;
  observedIp?: string;
  reason?: string;
}

/** Generate a 16-byte hex nonce for AutoNAT dial-back verification. */
export function generateProbeNonce(): string {
  return crypto.randomBytes(16).toString('hex');
}

/** Validate a probe nonce (printable ASCII, no NUL/whitespace, 8..128 bytes). */
export function isValidProbeNonce(nonce: unknown): nonce is string {
  return (
    typeof nonce === 'string' &&
    nonce.length >= PROBE_MIN_NONCE_BYTES &&
    nonce.length <= PROBE_MAX_NONCE_BYTES &&
    PROBE_NONCE_PATTERN.test(nonce)
  );
}

/** Build a dial-back probe request packet: `HERDR-PROBE1\0<nonce>`. */
export function encodeProbePacket(nonce: string): Buffer {
  if (!isValidProbeNonce(nonce)) {
    throw new RangeError('Invalid probe nonce');
  }
  return Buffer.concat([PROBE_PACKET_PREFIX_BUF, Buffer.from(nonce, 'utf8')]);
}

/** Parse a dial-back probe request packet, returning `{ nonce }` or `null`. */
export function decodeProbePacket(packet: Buffer): { nonce: string } | null {
  if (packet.length <= PROBE_PACKET_PREFIX_BUF.length) return null;
  if (!packet.subarray(0, PROBE_PACKET_PREFIX_BUF.length).equals(PROBE_PACKET_PREFIX_BUF)) {
    return null;
  }
  const nonce = packet.subarray(PROBE_PACKET_PREFIX_BUF.length).toString('utf8');
  return isValidProbeNonce(nonce) ? { nonce } : null;
}

/** Build a dial-back probe acknowledgement packet: `HERDR-PROBE-ACK1\0<nonce>`. */
export function encodeProbeAck(nonce: string): Buffer {
  if (!isValidProbeNonce(nonce)) {
    throw new RangeError('Invalid probe nonce');
  }
  return Buffer.concat([PROBE_ACK_PREFIX_BUF, Buffer.from(nonce, 'utf8')]);
}

/** Parse a dial-back probe acknowledgement packet, returning `{ nonce }` or `null`. */
export function decodeProbeAck(packet: Buffer): { nonce: string } | null {
  if (packet.length <= PROBE_ACK_PREFIX_BUF.length) return null;
  if (!packet.subarray(0, PROBE_ACK_PREFIX_BUF.length).equals(PROBE_ACK_PREFIX_BUF)) {
    return null;
  }
  const nonce = packet.subarray(PROBE_ACK_PREFIX_BUF.length).toString('utf8');
  return isValidProbeNonce(nonce) ? { nonce } : null;
}

function timingSafeEqualUtf8(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function classifyIpv4BlockReason(bytes: Uint8Array): string | null {
  const [b0, b1, b2] = bytes;
  if (b0 === 0) return 'unspecified';
  if (b0 === 10) return 'private_rfc1918';
  if (b0 === 100 && b1 >= 64 && b1 <= 127) return 'cgnat';
  if (b0 === 127) return 'loopback';
  if (b0 === 169 && b1 === 254) return 'link_local';
  if (b0 === 172 && b1 >= 16 && b1 <= 31) return 'private_rfc1918';
  if (b0 === 192 && b1 === 0 && b2 === 0) return 'reserved';
  if (b0 === 192 && b1 === 88 && b2 === 99) return 'reserved';
  if (b0 === 192 && b1 === 168) return 'private_rfc1918';
  if (b0 === 198 && (b1 === 18 || b1 === 19)) return 'clash_fake_ip';
  if (b0 >= 224 && b0 <= 239) return 'multicast';
  if (b0 >= 240) return 'reserved';
  return null;
}

function isAllZero(bytes: Uint8Array, start: number, end: number): boolean {
  for (let i = start; i < end; i += 1) {
    if (bytes[i] !== 0) return false;
  }
  return true;
}

function classifyIpv6BlockReason(bytes: Uint8Array): string | null {
  if (isAllZero(bytes, 0, 16)) return 'unspecified';
  if (isAllZero(bytes, 0, 15) && bytes[15] === 1) return 'loopback';
  // Clash / Mihomo IPv6 Fake-IP pool: fdfe:dcba:9876::/48.
  if (
    bytes[0] === 0xfd &&
    bytes[1] === 0xfe &&
    bytes[2] === 0xdc &&
    bytes[3] === 0xba &&
    bytes[4] === 0x98 &&
    bytes[5] === 0x76
  ) {
    return 'clash_fake_ip';
  }
  if ((bytes[0] & 0xfe) === 0xfc) return 'ula';
  if (bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0x80) return 'link_local';
  if (bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0xc0) return 'reserved';
  if (bytes[0] === 0xff) return 'multicast';
  // Only Global Unicast (2000::/3) is publicly routable on the Internet.
  if ((bytes[0] & 0xe0) !== 0x20) return 'non_global_ipv6';
  // 6to4 (2002::/16) embeds an IPv4 address in bytes 2..5; reject if that IPv4 is non-public.
  if (bytes[0] === 0x20 && bytes[1] === 0x02) {
    const embeddedReason = classifyIpv4BlockReason(bytes.subarray(2, 6));
    if (embeddedReason) return embeddedReason;
  }
  return null;
}

const TEST_ALLOWED_PRIVATE_REASONS = new Set(['loopback', 'private_rfc1918', 'ula']);

/**
 * Inspect an IP literal for SSRF safety.
 * Returns `null` when allowed to probe, or a short rejection reason string.
 * Rejects hostnames and IPv6 zone IDs unconditionally so DNS is never queried.
 */
export function classifyProbeIpRejection(
  ip: string,
  options?: { allowPrivateForTest?: boolean },
): string | null {
  if (typeof ip !== 'string' || !ip.trim()) return 'invalid_ip';
  const normalized = normalizeIpAddress(ip, { allowZoneId: false });
  if (!normalized) return 'invalid_ip';

  const reason =
    normalized.family === 'ipv4'
      ? classifyIpv4BlockReason(normalized.bytes)
      : classifyIpv6BlockReason(normalized.bytes);
  if (!reason) return null;
  if (options?.allowPrivateForTest && TEST_ALLOWED_PRIVATE_REASONS.has(reason)) {
    return null;
  }
  return reason;
}

/** Return true iff `ip` is a valid, publicly routable IPv4 or IPv6 literal. */
export function isPublicProbeIp(ip: string): boolean {
  return classifyProbeIpRejection(ip) === null;
}

function closeUdpSafe(socket: dgram.Socket): void {
  try {
    socket.close();
  } catch {
    // Already closed.
  }
}

function probeUdpCandidate(
  candidate: ProbeCandidate,
  target: NormalizedIp,
  packet: Buffer,
  nonce: string,
  timeoutMs: number,
): Promise<ProbeCandidateResult> {
  return new Promise((resolve) => {
    const socket = dgram.createSocket(target.family === 'ipv6' ? 'udp6' : 'udp4');
    const startedAt = performance.now();
    let settled = false;
    let sawBadNonce = false;
    let retryTimer: NodeJS.Timeout | null = null;

    const finish = (result: ProbeCandidateResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (retryTimer) clearTimeout(retryTimer);
      closeUdpSafe(socket);
      resolve(result);
    };

    const base = {
      ip: candidate.ip,
      port: candidate.port,
      proto: 'udp' as const,
      ...(candidate.scope !== undefined ? { scope: candidate.scope } : {}),
    };

    const timeoutTimer = setTimeout(() => {
      finish({ ...base, reachable: false, reason: sawBadNonce ? 'bad_nonce' : 'timeout' });
    }, timeoutMs);

    socket.on('error', (error: NodeJS.ErrnoException) => {
      const reason = error.code === 'ECONNREFUSED' ? 'refused' : 'error';
      finish({ ...base, reachable: false, reason });
    });

    socket.on('message', (msg, rinfo) => {
      const sender = normalizeIpAddress(rinfo.address);
      if (!sender || sender.address !== target.address || rinfo.port !== candidate.port) {
        return;
      }
      const ack = decodeProbeAck(msg);
      if (ack && timingSafeEqualUtf8(ack.nonce, nonce)) {
        const rttMs = Math.max(0, Math.round(performance.now() - startedAt));
        finish({ ...base, reachable: true, rttMs, observedIp: sender.address });
        return;
      }
      sawBadNonce = true;
    });

    const sendOnce = () => {
      if (settled) return;
      socket.send(packet, candidate.port, target.address, (error) => {
        if (error && !settled) {
          finish({ ...base, reachable: false, reason: 'error' });
        }
      });
    };

    sendOnce();
    if (timeoutMs >= 200) {
      const retryDelayMs = Math.min(PROBE_RETRY_MAX_DELAY_MS, Math.floor(timeoutMs / 2));
      retryTimer = setTimeout(sendOnce, retryDelayMs);
    }
  });
}

function probeTcpCandidate(
  candidate: ProbeCandidate,
  target: NormalizedIp,
  packet: Buffer,
  expectedAck: Buffer,
  nonce: string,
  timeoutMs: number,
): Promise<ProbeCandidateResult> {
  return new Promise((resolve) => {
    const startedAt = performance.now();
    let settled = false;
    let totalBytes = 0;
    const chunks: Buffer[] = [];

    const base = {
      ip: candidate.ip,
      port: candidate.port,
      proto: 'tcp' as const,
      ...(candidate.scope !== undefined ? { scope: candidate.scope } : {}),
    };

    const socket = net.createConnection({
      host: target.address,
      port: candidate.port,
      family: target.family === 'ipv6' ? 6 : 4,
      autoSelectFamily: false,
    });

    const finish = (result: ProbeCandidateResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      socket.removeAllListeners();
      socket.on('error', () => {
        // Suppress late teardown errors after the probe has already settled.
      });
      socket.destroy();
      resolve(result);
    };

    const timeoutTimer = setTimeout(() => {
      finish({ ...base, reachable: false, reason: 'timeout' });
    }, timeoutMs);

    socket.once('connect', () => {
      socket.write(packet);
    });

    socket.on('data', (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes > PROBE_MAX_ACK_BYTES) {
        finish({ ...base, reachable: false, reason: 'bad_nonce' });
        return;
      }
      chunks.push(chunk);
      const buf = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);

      const prefixCheckLen = Math.min(buf.length, PROBE_ACK_PREFIX_BUF.length);
      if (
        !buf.subarray(0, prefixCheckLen).equals(PROBE_ACK_PREFIX_BUF.subarray(0, prefixCheckLen))
      ) {
        finish({ ...base, reachable: false, reason: 'bad_nonce' });
        return;
      }

      if (buf.length >= expectedAck.length) {
        const ack = decodeProbeAck(buf);
        if (ack && timingSafeEqualUtf8(ack.nonce, nonce)) {
          const rttMs = Math.max(0, Math.round(performance.now() - startedAt));
          const observed =
            (socket.remoteAddress && normalizeIpAddress(socket.remoteAddress)?.address) ||
            target.address;
          finish({ ...base, reachable: true, rttMs, observedIp: observed });
          return;
        }
        finish({ ...base, reachable: false, reason: 'bad_nonce' });
      }
    });

    socket.once('error', (error: NodeJS.ErrnoException) => {
      const reason = error.code === 'ECONNREFUSED' ? 'refused' : 'error';
      finish({ ...base, reachable: false, reason });
    });

    socket.once('end', () => {
      finish({ ...base, reachable: false, reason: totalBytes > 0 ? 'bad_nonce' : 'closed' });
    });

    socket.once('close', () => {
      finish({ ...base, reachable: false, reason: totalBytes > 0 ? 'bad_nonce' : 'closed' });
    });
  });
}

/**
 * Actively dial-back probe up to 8 host candidates over UDP or TCP with a
 * relay-issued nonce. Non-public IPs are blocked before any socket is created
 * unless `allowPrivateForTest: true` is explicitly set in unit tests.
 */
export async function probeHostCandidates(
  candidates: readonly ProbeCandidate[],
  options: ProbeHostCandidatesOptions,
): Promise<ProbeCandidateResult[]> {
  if (!isValidProbeNonce(options.nonce)) {
    throw new RangeError('Invalid probe nonce');
  }
  const packet = encodeProbePacket(options.nonce);
  const expectedAck = encodeProbeAck(options.nonce);
  const rawTimeout = options.timeoutMs ?? PROBE_DEFAULT_TIMEOUT_MS;
  const timeoutMs = Number.isFinite(rawTimeout)
    ? Math.min(PROBE_MAX_TIMEOUT_MS, Math.max(PROBE_MIN_TIMEOUT_MS, Math.floor(rawTimeout)))
    : PROBE_DEFAULT_TIMEOUT_MS;
  const rawConcurrency = options.concurrency ?? PROBE_DEFAULT_CONCURRENCY;
  const concurrency = Number.isFinite(rawConcurrency)
    ? Math.min(PROBE_MAX_CANDIDATES, Math.max(1, Math.floor(rawConcurrency)))
    : PROBE_DEFAULT_CONCURRENCY;

  const limited = candidates.slice(0, PROBE_MAX_CANDIDATES);
  const results = new Array<ProbeCandidateResult>(limited.length);
  let cursor = 0;

  const probeOne = async (candidate: ProbeCandidate): Promise<ProbeCandidateResult> => {
    const base = {
      ip: candidate.ip,
      port: candidate.port,
      proto: candidate.proto,
      ...(candidate.scope !== undefined ? { scope: candidate.scope } : {}),
    };

    if (candidate.proto !== 'udp' && candidate.proto !== 'tcp') {
      return { ...base, reachable: false, reason: 'invalid_proto' };
    }
    if (
      !Number.isInteger(candidate.port) ||
      candidate.port <= 0 ||
      candidate.port > PROBE_MAX_PORT
    ) {
      return { ...base, reachable: false, reason: 'invalid_port' };
    }

    const rejection = classifyProbeIpRejection(candidate.ip, {
      allowPrivateForTest: options.allowPrivateForTest,
    });
    if (rejection) {
      return {
        ...base,
        reachable: false,
        reason: rejection === 'invalid_ip' ? 'invalid_ip' : `blocked_ssrf:${rejection}`,
      };
    }

    const target = normalizeIpAddress(candidate.ip, { allowZoneId: false });
    if (!target) {
      return { ...base, reachable: false, reason: 'invalid_ip' };
    }

    if (candidate.proto === 'udp') {
      return probeUdpCandidate(candidate, target, packet, options.nonce, timeoutMs);
    }
    return probeTcpCandidate(candidate, target, packet, expectedAck, options.nonce, timeoutMs);
  };

  const worker = async () => {
    while (cursor < limited.length) {
      const idx = cursor;
      cursor += 1;
      results[idx] = await probeOne(limited[idx]);
    }
  };

  const workerCount = Math.min(concurrency, limited.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}
