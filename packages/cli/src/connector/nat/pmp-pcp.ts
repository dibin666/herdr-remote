// Pure-Node PCP (RFC 6887) and NAT-PMP (RFC 6886) UDP port-mapping clients.
// Supports both UDP and TCP external mappings, PCP nonce verification, and
// clean mapping deletion (lifetime = 0).

import crypto from 'node:crypto';
import dgram from 'node:dgram';
import net from 'node:net';
import { isBlockedCandidateIp, isPublicIpv4, normalizeIp } from './interface-filter.js';

export const PMP_PCP_DEFAULT_PORT = 5351;
const DEFAULT_EXCHANGE_TIMEOUT_MS = 1_000;
const DEFAULT_RETRY_DELAYS_MS = [250, 500] as const;

const PCP_VERSION = 2;
const PCP_OPCODE_MAP = 1;
const PCP_RESPONSE_BIT = 0x80;
const PCP_HEADER_BYTES = 24;
const PCP_MAP_REQUEST_BYTES = 60;
const PCP_MAP_RESPONSE_MIN_BYTES = 60;
const PCP_NONCE_BYTES = 12;
const PCP_RESULT_SUCCESS = 0;
const PCP_RESULT_UNSUPP_VERSION = 1;
const PCP_PROTO_TCP = 6;
const PCP_PROTO_UDP = 17;

const NAT_PMP_VERSION = 0;
const NAT_PMP_OPCODE_ADDR = 0;
const NAT_PMP_OPCODE_UDP = 1;
const NAT_PMP_OPCODE_TCP = 2;
const NAT_PMP_RESPONSE_OFFSET = 128;
const NAT_PMP_ADDR_RESPONSE_BYTES = 12;
const NAT_PMP_MAP_REQUEST_BYTES = 12;
const NAT_PMP_MAP_RESPONSE_BYTES = 16;

type PmpProtocol = 'udp' | 'tcp';

export interface PcpMapOptions {
  gateway: string;
  port?: number;
  localIp?: string;
  internalPort: number;
  suggestedExternalPort?: number;
  suggestedExternalIp?: string;
  protocol: PmpProtocol;
  leaseDurationSec: number;
  nonce?: Buffer;
  timeoutMs?: number;
  allowPrivateExternalIp?: boolean;
}

interface PcpMapResult {
  externalIp: string;
  externalPort: number;
  internalPort: number;
  leaseDurationSec: number;
  protocol: PmpProtocol;
  nonce: Buffer;
}

export type PcpAttemptResult =
  | { status: 'ok'; mapping: PcpMapResult }
  | { status: 'unsupported' }
  | { status: 'failed'; resultCode?: number };

export interface NatPmpMapOptions {
  gateway: string;
  port?: number;
  internalPort: number;
  suggestedExternalPort?: number;
  protocol: PmpProtocol;
  leaseDurationSec: number;
  timeoutMs?: number;
  allowPrivateExternalIp?: boolean;
}

export interface NatPmpMapResult {
  externalIp: string;
  externalPort: number;
  internalPort: number;
  leaseDurationSec: number;
  protocol: PmpProtocol;
}

function encodeIpv4MappedAddress(ip: string): Buffer {
  const buf = Buffer.alloc(16);
  const norm = normalizeIp(ip);
  if (net.isIP(norm) === 4) {
    buf[10] = 0xff;
    buf[11] = 0xff;
    const octets = norm.split('.').map(Number);
    buf[12] = octets[0];
    buf[13] = octets[1];
    buf[14] = octets[2];
    buf[15] = octets[3];
    return buf;
  }
  // Default IPv4 unspecified (::ffff:0.0.0.0) signals IPv4 mapping per RFC 6887 §11.1.
  buf[10] = 0xff;
  buf[11] = 0xff;
  return buf;
}

function decodePcpAddress(buf: Buffer): string | null {
  if (buf.length < 16) return null;
  let isV4Mapped = buf[10] === 0xff && buf[11] === 0xff;
  for (let i = 0; i < 10 && isV4Mapped; i += 1) {
    if (buf[i] !== 0) isV4Mapped = false;
  }
  if (isV4Mapped) {
    return `${buf[12]}.${buf[13]}.${buf[14]}.${buf[15]}`;
  }
  const groups: string[] = [];
  for (let i = 0; i < 16; i += 2) {
    groups.push(buf.readUInt16BE(i).toString(16));
  }
  return groups.join(':');
}

function isAcceptableExternalIp(ip: string, allowPrivate: boolean): boolean {
  const norm = normalizeIp(ip);
  if (net.isIP(norm) === 4) {
    if (allowPrivate) return norm !== '0.0.0.0';
    return isPublicIpv4(norm);
  }
  if (net.isIP(norm) === 6) {
    return !isBlockedCandidateIp(norm);
  }
  return false;
}

function buildRetrySchedule(timeoutMs: number): number[] {
  if (timeoutMs <= DEFAULT_RETRY_DELAYS_MS[0]) return [Math.max(50, timeoutMs)];
  const first = Math.min(DEFAULT_RETRY_DELAYS_MS[0], Math.floor(timeoutMs / 3));
  const second = Math.max(50, timeoutMs - first);
  return [first, second];
}

async function openConnectedUdp4(
  gateway: string,
  port: number,
): Promise<{ socket: dgram.Socket; localAddress: string }> {
  const socket = dgram.createSocket('udp4');
  try {
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        socket.off('connect', onConnect);
        reject(err);
      };
      const onConnect = () => {
        socket.off('error', onError);
        resolve();
      };
      socket.once('error', onError);
      socket.once('connect', onConnect);
      socket.connect(port, gateway);
    });
    const addr = socket.address();
    return { socket, localAddress: addr.address };
  } catch (err) {
    try {
      socket.close();
    } catch {
      // Socket already closed during connect failure.
    }
    throw err;
  }
}

async function sendAndReceiveUdp(
  socket: dgram.Socket,
  packet: Buffer,
  matcher: (msg: Buffer) => boolean,
  timeoutMs: number,
): Promise<Buffer | null> {
  const delays = buildRetrySchedule(timeoutMs);
  for (const waitMs of delays) {
    const reply = await new Promise<Buffer | null | 'error'>((resolve) => {
      let settled = false;
      const finish = (value: Buffer | null | 'error') => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.off('message', onMessage);
        socket.off('error', onError);
        resolve(value);
      };
      const onMessage = (msg: Buffer) => {
        if (matcher(msg)) finish(msg);
      };
      const onError = () => {
        // ICMP port unreachable or routing error: abort retries immediately.
        finish('error');
      };
      const timer = setTimeout(() => finish(null), waitMs);
      timer.unref?.();
      socket.on('message', onMessage);
      socket.on('error', onError);
      socket.send(packet, (err) => {
        if (err) finish('error');
      });
    });
    if (reply === 'error') return null;
    if (reply) return reply;
  }
  return null;
}

/** Build a 60-byte RFC 6887 PCP MAP request packet. */
function buildPcpMapRequest(params: {
  clientIp: string;
  nonce: Buffer;
  protocol: PmpProtocol;
  internalPort: number;
  suggestedExternalPort: number;
  suggestedExternalIp?: string;
  leaseDurationSec: number;
}): Buffer {
  const buf = Buffer.alloc(PCP_MAP_REQUEST_BYTES);
  buf[0] = PCP_VERSION;
  buf[1] = PCP_OPCODE_MAP;
  buf.writeUInt32BE(Math.max(0, Math.floor(params.leaseDurationSec)), 4);
  encodeIpv4MappedAddress(params.clientIp).copy(buf, 8);
  params.nonce.copy(buf, PCP_HEADER_BYTES, 0, PCP_NONCE_BYTES);
  buf[36] = params.protocol === 'tcp' ? PCP_PROTO_TCP : PCP_PROTO_UDP;
  buf.writeUInt16BE(params.internalPort, 40);
  buf.writeUInt16BE(params.suggestedExternalPort, 42);
  encodeIpv4MappedAddress(params.suggestedExternalIp ?? '0.0.0.0').copy(buf, 44);
  return buf;
}

/** Request (or renew/delete when `leaseDurationSec === 0`) a PCP MAP lease. */
export async function requestPcpMapping(options: PcpMapOptions): Promise<PcpAttemptResult> {
  const port = options.port ?? PMP_PCP_DEFAULT_PORT;
  const timeoutMs = options.timeoutMs ?? DEFAULT_EXCHANGE_TIMEOUT_MS;
  const nonce =
    options.nonce && options.nonce.length === PCP_NONCE_BYTES
      ? options.nonce
      : crypto.randomBytes(PCP_NONCE_BYTES);
  const protoNum = options.protocol === 'tcp' ? PCP_PROTO_TCP : PCP_PROTO_UDP;

  let socket: dgram.Socket | null = null;
  try {
    const conn = await openConnectedUdp4(options.gateway, port);
    socket = conn.socket;
    const clientIp = options.localIp || conn.localAddress;
    const req = buildPcpMapRequest({
      clientIp,
      nonce,
      protocol: options.protocol,
      internalPort: options.internalPort,
      suggestedExternalPort:
        options.leaseDurationSec === 0
          ? 0
          : (options.suggestedExternalPort ?? options.internalPort),
      suggestedExternalIp: options.suggestedExternalIp,
      leaseDurationSec: options.leaseDurationSec,
    });

    const reply = await sendAndReceiveUdp(
      socket,
      req,
      (msg) => {
        if (msg.length < 4) return false;
        // NAT-PMP routers reply with version 0 + UNSUPP_VERSION (1) to PCP v2 packets.
        if (msg[0] === NAT_PMP_VERSION && msg.readUInt16BE(2) === PCP_RESULT_UNSUPP_VERSION) {
          return true;
        }
        return msg[0] === PCP_VERSION && msg[1] === (PCP_RESPONSE_BIT | PCP_OPCODE_MAP);
      },
      timeoutMs,
    );
    if (!reply) return { status: 'failed' };

    if (reply[0] === NAT_PMP_VERSION) return { status: 'unsupported' };
    const resultCode = reply[3];
    if (resultCode === PCP_RESULT_UNSUPP_VERSION) return { status: 'unsupported' };
    if (resultCode !== PCP_RESULT_SUCCESS || reply.length < PCP_MAP_RESPONSE_MIN_BYTES) {
      return { status: 'failed', resultCode };
    }

    // Verify nonce, protocol, and internal port per RFC 6887 §11.3.
    if (!reply.subarray(24, 36).equals(nonce)) return { status: 'failed' };
    if (reply[36] !== protoNum) return { status: 'failed' };
    const respInternalPort = reply.readUInt16BE(40);
    if (respInternalPort !== options.internalPort) return { status: 'failed' };

    const grantedLifetime = reply.readUInt32BE(4);
    const externalPort = reply.readUInt16BE(42);
    const externalIp = decodePcpAddress(reply.subarray(44, 60));

    if (options.leaseDurationSec === 0) {
      return {
        status: 'ok',
        mapping: {
          externalIp: externalIp ?? '0.0.0.0',
          externalPort,
          internalPort: options.internalPort,
          leaseDurationSec: 0,
          protocol: options.protocol,
          nonce,
        },
      };
    }

    if (
      !externalIp ||
      !isAcceptableExternalIp(externalIp, Boolean(options.allowPrivateExternalIp)) ||
      externalPort < 1 ||
      externalPort > 65535
    ) {
      return { status: 'failed' };
    }

    return {
      status: 'ok',
      mapping: {
        externalIp,
        externalPort,
        internalPort: options.internalPort,
        leaseDurationSec: grantedLifetime,
        protocol: options.protocol,
        nonce,
      },
    };
  } catch {
    return { status: 'failed' };
  } finally {
    if (socket) {
      try {
        socket.close();
      } catch {
        // Socket already closed.
      }
    }
  }
}

/** Request (or delete when `leaseDurationSec === 0`) a NAT-PMP (RFC 6886) mapping. */
export async function requestNatPmpMapping(
  options: NatPmpMapOptions,
): Promise<NatPmpMapResult | null> {
  const port = options.port ?? PMP_PCP_DEFAULT_PORT;
  const timeoutMs = options.timeoutMs ?? DEFAULT_EXCHANGE_TIMEOUT_MS;
  const opcode = options.protocol === 'tcp' ? NAT_PMP_OPCODE_TCP : NAT_PMP_OPCODE_UDP;

  let socket: dgram.Socket | null = null;
  try {
    const conn = await openConnectedUdp4(options.gateway, port);
    socket = conn.socket;

    let externalIp = '0.0.0.0';
    if (options.leaseDurationSec > 0) {
      const addrReq = Buffer.from([NAT_PMP_VERSION, NAT_PMP_OPCODE_ADDR]);
      const addrReply = await sendAndReceiveUdp(
        socket,
        addrReq,
        (msg) =>
          msg.length >= NAT_PMP_ADDR_RESPONSE_BYTES &&
          msg[0] === NAT_PMP_VERSION &&
          msg[1] === NAT_PMP_RESPONSE_OFFSET + NAT_PMP_OPCODE_ADDR,
        timeoutMs,
      );
      if (addrReply?.readUInt16BE(2) !== 0) return null;
      externalIp = `${addrReply[8]}.${addrReply[9]}.${addrReply[10]}.${addrReply[11]}`;
      if (!isAcceptableExternalIp(externalIp, Boolean(options.allowPrivateExternalIp))) {
        return null;
      }
    }

    const mapReq = Buffer.alloc(NAT_PMP_MAP_REQUEST_BYTES);
    mapReq[0] = NAT_PMP_VERSION;
    mapReq[1] = opcode;
    mapReq.writeUInt16BE(options.internalPort, 4);
    mapReq.writeUInt16BE(
      options.leaseDurationSec === 0 ? 0 : (options.suggestedExternalPort ?? options.internalPort),
      6,
    );
    mapReq.writeUInt32BE(Math.max(0, Math.floor(options.leaseDurationSec)), 8);

    const mapReply = await sendAndReceiveUdp(
      socket,
      mapReq,
      (msg) =>
        msg.length >= NAT_PMP_MAP_RESPONSE_BYTES &&
        msg[0] === NAT_PMP_VERSION &&
        msg[1] === NAT_PMP_RESPONSE_OFFSET + opcode,
      timeoutMs,
    );
    if (mapReply?.readUInt16BE(2) !== 0) return null;
    if (mapReply.readUInt16BE(8) !== options.internalPort) return null;

    const externalPort = mapReply.readUInt16BE(10);
    const grantedLifetime = mapReply.readUInt32BE(12);
    if (options.leaseDurationSec > 0 && (externalPort < 1 || externalPort > 65535)) {
      return null;
    }

    return {
      externalIp,
      externalPort,
      internalPort: options.internalPort,
      leaseDurationSec: grantedLifetime,
      protocol: options.protocol,
    };
  } catch {
    return null;
  } finally {
    if (socket) {
      try {
        socket.close();
      } catch {
        // Socket already closed.
      }
    }
  }
}
