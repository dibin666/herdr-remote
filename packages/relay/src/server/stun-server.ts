// Built-in lightweight RFC 5389 / RFC 8489 + RFC 5780 UDP STUN Binding Server.
//
// Stateless across up to 4 UDP sockets (2 IPs x 2 ports):
// - Dual-stack IPv4+IPv6 by default ('::' with ipv6Only: false, falling back to '0.0.0.0').
// - Single-IP dual-port mode supports RFC 5780 CHANGE-REQUEST Change-Port + RESPONSE-ORIGIN.
// - Dual-IP dual-port mode adds OTHER-ADDRESS and Change-IP / Change-IP+Port.
// - Returns STUN Error 420 (Unknown Attribute) when an unavailable Change-IP or
//   Change-Port flag is requested per RFC 5780 §6.1.

import dgram from 'node:dgram';
import { type IpFamily, type NormalizedIp, normalizeIpAddress } from './ip-address.js';
import {
  STUN_ATTR_CHANGE_REQUEST,
  STUN_BINDING_REQUEST,
  STUN_ERROR_UNKNOWN_ATTRIBUTE,
  type StunEndpoint,
  buildStunBindingResponse,
  buildStunErrorResponse,
  parseStunPacket,
} from './stun-packet.js';

const DEFAULT_STUN_SOFTWARE = 'herdr-remote-relay';
const STUN_MAX_PORT = 65_535;
const IPV6_UNAVAILABLE_CODES = new Set([
  'EAFNOSUPPORT',
  'EADDRNOTAVAIL',
  'EPROTONOSUPPORT',
  'EINVAL',
]);

export interface StunServerOptions {
  port: number;
  /** Bind address for primary socket(s). Empty/'0.0.0.0'/'::' tries dual-stack '::' first. */
  host?: string;
  /** Secondary UDP port on primary (and alt) IP. 0 or undefined disables secondary port. */
  altPort?: number;
  /** Bind an OS-assigned ephemeral secondary port when altPort is 0/omitted (useful in tests). */
  enableEphemeralAltPort?: boolean;
  /** Local IP to bind for the alternate-IP sockets (RFC 5780 2-IP mode). */
  altBind?: string;
  /** Alternate public IP (also used as bind IP if altBind is omitted). */
  altHost?: string;
  /** Public IP advertised in RESPONSE-ORIGIN for the primary socket. */
  publicHost?: string;
  /** Public IP advertised in OTHER-ADDRESS / RESPONSE-ORIGIN for the alternate IP socket. */
  publicAltHost?: string;
  /** Optional IPv6 public address for RESPONSE-ORIGIN on dual-stack sockets. */
  publicIpv6Host?: string;
  /** Optional IPv6 alternate public address for OTHER-ADDRESS on dual-stack sockets. */
  publicAltIpv6Host?: string;
  /** Include legacy MAPPED-ADDRESS alongside XOR-MAPPED-ADDRESS. */
  includeMappedAddress?: boolean;
  /** SOFTWARE attribute string; pass '' to omit. Defaults to 'herdr-remote-relay'. */
  software?: string;
}

export interface StunServerPorts {
  port: number;
  altPort: number;
  altIpBound: boolean;
}

export interface StunServerStats {
  requests: number;
  changePortResponses: number;
  changeIpResponses: number;
  ipv6Requests: number;
  errors: number;
}

interface BoundStunSocket {
  socket: dgram.Socket;
  socketType: 'udp4' | 'udp6';
  ipv6Only: boolean;
  boundHost: string;
  port: number;
  ipIndex: 0 | 1;
  portIndex: 0 | 1;
}

type SocketRow = [BoundStunSocket | null, BoundStunSocket | null];

function emptyStats(): StunServerStats {
  return { requests: 0, changePortResponses: 0, changeIpResponses: 0, ipv6Requests: 0, errors: 0 };
}

function isWildcardBind(host: string): boolean {
  const trimmed = host.trim();
  return trimmed === '' || trimmed === '0.0.0.0' || trimmed === '::';
}

function isConcreteIp(address: string): boolean {
  const normalized = normalizeIpAddress(address);
  return normalized !== null && normalized.address !== '0.0.0.0' && normalized.address !== '::';
}

function canSocketSendTo(sock: BoundStunSocket, family: IpFamily): boolean {
  return sock.socketType === 'udp4' ? family === 'ipv4' : family === 'ipv6' || !sock.ipv6Only;
}

function formatSendAddress(sock: BoundStunSocket, client: NormalizedIp): string {
  if (sock.socketType === 'udp4' || client.family === 'ipv6') return client.address;
  return `::ffff:${client.address}`;
}

function bindUdpSocket(
  port: number,
  bindHost: string,
  socketType: 'udp4' | 'udp6',
  ipv6Only: boolean,
): Promise<dgram.Socket> {
  const socket = dgram.createSocket({
    type: socketType,
    reuseAddr: true,
    ...(socketType === 'udp6' ? { ipv6Only } : {}),
  });

  return new Promise((resolve, reject) => {
    const onError = (error: Error) => {
      socket.off('listening', onListening);
      try {
        socket.close();
      } catch {
        // Socket failed to bind; nothing left to release.
      }
      reject(error);
    };
    const onListening = () => {
      socket.off('error', onError);
      socket.on('error', () => {
        // Keep the UDP listener alive across transient ICMP/send errors.
      });
      resolve(socket);
    };
    socket.once('error', onError);
    socket.once('listening', onListening);
    socket.bind(port, bindHost);
  });
}

function wrapBoundSocket(
  socket: dgram.Socket,
  socketType: 'udp4' | 'udp6',
  ipv6Only: boolean,
  ipIndex: 0 | 1,
  portIndex: 0 | 1,
): BoundStunSocket {
  const info = socket.address();
  return {
    socket,
    socketType,
    ipv6Only,
    boundHost: info.address,
    port: info.port,
    ipIndex,
    portIndex,
  };
}

async function bindWithDualStackFallback(
  port: number,
  host: string,
  ipIndex: 0 | 1,
  portIndex: 0 | 1,
): Promise<BoundStunSocket> {
  const trimmed = host.trim();
  if (isWildcardBind(trimmed)) {
    try {
      const socket = await bindUdpSocket(port, '::', 'udp6', false);
      return wrapBoundSocket(socket, 'udp6', false, ipIndex, portIndex);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!code || !IPV6_UNAVAILABLE_CODES.has(code)) throw error;
      const socket = await bindUdpSocket(port, '0.0.0.0', 'udp4', false);
      return wrapBoundSocket(socket, 'udp4', false, ipIndex, portIndex);
    }
  }

  const normalized = normalizeIpAddress(trimmed);
  const isIpv6 = normalized ? normalized.family === 'ipv6' : trimmed.includes(':');
  const socketType = isIpv6 ? 'udp6' : 'udp4';
  const socket = await bindUdpSocket(
    port,
    normalized ? normalized.address : trimmed,
    socketType,
    isIpv6,
  );
  return wrapBoundSocket(socket, socketType, isIpv6, ipIndex, portIndex);
}

function validateStunOptions(
  port: number,
  altPort: number,
  host: string,
  altBindRaw: string,
): void {
  if (!Number.isInteger(port) || port < 0 || port > STUN_MAX_PORT) {
    throw new RangeError(`Invalid STUN port: ${port}`);
  }
  if (!Number.isInteger(altPort) || altPort < 0 || altPort > STUN_MAX_PORT) {
    throw new RangeError(`Invalid STUN altPort: ${altPort}`);
  }
  if (port > 0 && altPort > 0 && port === altPort) {
    throw new RangeError('STUN altPort must differ from primary port');
  }
  if (altBindRaw && !isWildcardBind(host)) {
    const pNorm = normalizeIpAddress(host);
    const aNorm = normalizeIpAddress(altBindRaw);
    if (pNorm && aNorm && pNorm.address === aNorm.address) {
      throw new RangeError('STUN altBind must differ from primary host');
    }
  }
}

export class StunServer {
  // 2x2 matrix indexed by [ipIndex][portIndex]:
  // [0][0] = IP1:P1, [0][1] = IP1:P2, [1][0] = IP2:P1, [1][1] = IP2:P2.
  private sockets: [SocketRow, SocketRow] = [
    [null, null],
    [null, null],
  ];
  private boundAddress: { host: string; port: number } | null = null;
  private publicIpBySlot: [Partial<Record<IpFamily, string>>, Partial<Record<IpFamily, string>>] = [
    {},
    {},
  ];
  private software: string = DEFAULT_STUN_SOFTWARE;
  private includeMappedAddress = false;
  private stats: StunServerStats = emptyStats();

  /** Start single-port STUN listener (backwards-compatible with existing callers). */
  async listen(port: number, host = '0.0.0.0'): Promise<{ host: string; port: number }> {
    await this.start({ port, host });
    return this.boundAddress as { host: string; port: number };
  }

  /** Start full single- or dual-port / single- or dual-IP RFC 5780 STUN server. */
  async start(options: StunServerOptions): Promise<StunServerPorts> {
    if (this.boundAddress) await this.close();

    const host = (options.host ?? '').trim();
    const port = options.port;
    const altPort = options.altPort ?? 0;
    const wantAltPort = altPort > 0 || Boolean(options.enableEphemeralAltPort);
    const altBindRaw = (options.altBind ?? options.altHost ?? '').trim();
    validateStunOptions(port, altPort, host, altBindRaw);

    this.software = options.software !== undefined ? options.software : DEFAULT_STUN_SOFTWARE;
    this.includeMappedAddress = Boolean(options.includeMappedAddress);
    this.stats = emptyStats();

    try {
      const primary = await bindWithDualStackFallback(port, host, 0, 0);
      this.sockets[0][0] = primary;
      this.boundAddress = { host: primary.boundHost, port: primary.port };

      // Reuse the resolved bind address for the secondary port so IPv4 fallback stays consistent.
      const primaryBindHost =
        primary.socketType === 'udp6' && !primary.ipv6Only ? '::' : primary.boundHost;

      if (wantAltPort) {
        const secondary = await bindUdpSocket(
          altPort > 0 ? altPort : 0,
          primaryBindHost,
          primary.socketType,
          primary.ipv6Only,
        );
        this.sockets[0][1] = wrapBoundSocket(secondary, primary.socketType, primary.ipv6Only, 0, 1);
      }

      if (altBindRaw) {
        this.sockets[1][0] = await this.bindAltSocket(altBindRaw, primary.port, port === 0, 1, 0);
        if (this.sockets[0][1]) {
          this.sockets[1][1] = await this.bindAltSocket(
            altBindRaw,
            this.sockets[0][1].port,
            altPort === 0,
            1,
            1,
          );
        }
      }

      this.configurePublicIps(options);
      for (const row of this.sockets) {
        for (const sock of row) {
          if (sock) sock.socket.on('message', (msg, rinfo) => this.handleMessage(sock, msg, rinfo));
        }
      }
    } catch (error) {
      await this.close();
      throw error;
    }

    return this.getPorts();
  }

  private async bindAltSocket(
    altBind: string,
    preferredPort: number,
    allowEphemeralFallback: boolean,
    ipIndex: 0 | 1,
    portIndex: 0 | 1,
  ): Promise<BoundStunSocket> {
    try {
      return await bindWithDualStackFallback(preferredPort, altBind, ipIndex, portIndex);
    } catch (error) {
      if (allowEphemeralFallback && (error as NodeJS.ErrnoException).code === 'EADDRINUSE') {
        return await bindWithDualStackFallback(0, altBind, ipIndex, portIndex);
      }
      throw error;
    }
  }

  private configurePublicIps(options: StunServerOptions): void {
    this.publicIpBySlot = [{}, {}];
    const record = (slot: 0 | 1, raw?: string) => {
      if (!raw) return;
      const normalized = normalizeIpAddress(raw);
      if (!normalized || !isConcreteIp(normalized.address)) return;
      if (!this.publicIpBySlot[slot][normalized.family]) {
        this.publicIpBySlot[slot][normalized.family] = normalized.address;
      }
    };

    record(0, options.publicHost);
    record(0, options.publicIpv6Host);
    record(0, this.sockets[0][0]?.boundHost);

    record(1, options.publicAltHost);
    record(1, options.altHost);
    record(1, options.publicAltIpv6Host);
    record(1, this.sockets[1][0]?.boundHost);
  }

  private resolveAdvertisedEndpoint(sock: BoundStunSocket, family: IpFamily): StunEndpoint | null {
    const ip = this.publicIpBySlot[sock.ipIndex][family];
    return ip ? { address: ip, port: sock.port } : null;
  }

  private handleMessage(receiving: BoundStunSocket, msg: Buffer, rinfo: dgram.RemoteInfo): void {
    const parsed = parseStunPacket(msg);
    if (!parsed || parsed.messageType !== STUN_BINDING_REQUEST) return;

    const client = normalizeIpAddress(rinfo.address);
    if (!client) return;

    this.stats.requests += 1;
    if (client.family === 'ipv6') this.stats.ipv6Requests += 1;

    const changeIp = Boolean(parsed.changeRequest?.changeIp);
    const changePort = Boolean(parsed.changeRequest?.changePort);
    const targetIpIndex: 0 | 1 = changeIp ? (receiving.ipIndex === 0 ? 1 : 0) : receiving.ipIndex;
    const targetPortIndex: 0 | 1 = changePort
      ? receiving.portIndex === 0
        ? 1
        : 0
      : receiving.portIndex;

    const replySocket = this.sockets[targetIpIndex][targetPortIndex];
    if (!replySocket || !canSocketSendTo(replySocket, client.family)) {
      this.stats.errors += 1;
      const errPacket = buildStunErrorResponse({
        transactionId: parsed.transactionId,
        code: STUN_ERROR_UNKNOWN_ATTRIBUTE,
        reason: changeIp ? 'Change-IP not supported' : 'Change-Port not supported',
        unknownAttributes: [STUN_ATTR_CHANGE_REQUEST],
        responseOrigin: this.resolveAdvertisedEndpoint(receiving, client.family),
        software: this.software || undefined,
      });
      if (errPacket) this.sendUdp(receiving, errPacket, rinfo.port, client);
      return;
    }

    // RFC 5780 §6.1: include OTHER-ADDRESS only when BOTH alternate IP and alternate port exist.
    const otherSocket =
      this.sockets[receiving.ipIndex === 0 ? 1 : 0][receiving.portIndex === 0 ? 1 : 0];
    const otherAddress =
      otherSocket && canSocketSendTo(otherSocket, client.family)
        ? this.resolveAdvertisedEndpoint(otherSocket, client.family)
        : null;

    const reply = buildStunBindingResponse(parsed.transactionId, client.address, rinfo.port, {
      includeMappedAddress: this.includeMappedAddress,
      responseOrigin: this.resolveAdvertisedEndpoint(replySocket, client.family),
      otherAddress,
      software: this.software || undefined,
    });
    if (!reply) {
      this.stats.errors += 1;
      return;
    }

    if (changeIp) this.stats.changeIpResponses += 1;
    if (changePort) this.stats.changePortResponses += 1;
    this.sendUdp(replySocket, reply, rinfo.port, client);
  }

  private sendUdp(
    sock: BoundStunSocket,
    payload: Buffer,
    port: number,
    client: NormalizedIp,
  ): void {
    sock.socket.send(payload, port, formatSendAddress(sock, client), () => {
      // Best-effort UDP reply; unreachable peers retry via STUN/ICE timers.
    });
  }

  address(): { host: string; port: number } | null {
    return this.boundAddress;
  }

  getPorts(): StunServerPorts {
    return {
      port: this.sockets[0][0]?.port ?? 0,
      altPort: this.sockets[0][1]?.port ?? 0,
      altIpBound: this.sockets[1][0] !== null,
    };
  }

  getStats(): StunServerStats {
    return { ...this.stats };
  }

  async close(): Promise<void> {
    const toClose: dgram.Socket[] = [];
    for (let ipIdx = 0; ipIdx < 2; ipIdx += 1) {
      for (let portIdx = 0; portIdx < 2; portIdx += 1) {
        const bound = this.sockets[ipIdx][portIdx];
        if (bound) {
          toClose.push(bound.socket);
          this.sockets[ipIdx][portIdx] = null;
        }
      }
    }
    this.boundAddress = null;
    await Promise.all(
      toClose.map(
        (socket) =>
          new Promise<void>((resolve) => {
            try {
              socket.close(() => resolve());
            } catch {
              // Already closed.
              resolve();
            }
          }),
      ),
    );
  }
}

/** Create, bind, and return a running RFC 5389 / RFC 5780 STUN server. */
export async function createStunServer(options: StunServerOptions): Promise<StunServer> {
  const server = new StunServer();
  await server.start(options);
  return server;
}
