// Built-in lightweight RFC 5389 UDP STUN Binding Server.
//
// Stateless: answers STUN Binding Requests (0x0001) with a Binding Success
// Response (0x0101) carrying XOR-MAPPED-ADDRESS (0x0020) for both IPv4 and
// IPv6. Operators who expose a UDP port on the relay gain zero-dependency STUN
// without running coturn alongside it.

import dgram from 'node:dgram';

const STUN_HEADER_BYTES = 20;
const STUN_MAGIC_COOKIE = 0x2112a442;
const STUN_BINDING_REQUEST = 0x0001;
const STUN_BINDING_RESPONSE = 0x0101;
const STUN_ATTR_XOR_MAPPED_ADDRESS = 0x0020;
const STUN_FAMILY_IPV4 = 0x01;
const STUN_FAMILY_IPV6 = 0x02;

/** Extract the 12-byte transaction ID of a valid STUN Binding Request, else null. */
export function parseStunBindingRequest(packet: Buffer): Buffer | null {
  if (packet.length < STUN_HEADER_BYTES) return null;
  // RFC 5389 §6: top two bits must be zero; Binding Request is 0x0001.
  if (packet.readUInt16BE(0) !== STUN_BINDING_REQUEST) return null;
  const bodyLength = packet.readUInt16BE(2);
  if (bodyLength % 4 !== 0 || packet.length !== STUN_HEADER_BYTES + bodyLength) return null;
  if (packet.readUInt32BE(4) !== STUN_MAGIC_COOKIE) return null;
  return packet.subarray(8, 20);
}

function parseIpv4(address: string): Uint8Array | null {
  const normalized = address.startsWith('::ffff:') ? address.slice(7) : address;
  const parts = normalized.split('.');
  if (parts.length !== 4) return null;
  const out = new Uint8Array(4);
  for (let i = 0; i < 4; i += 1) {
    const n = Number(parts[i]);
    if (!Number.isInteger(n) || n < 0 || n > 255 || parts[i] === '') return null;
    out[i] = n;
  }
  return out;
}

function parseIpv6(address: string): Uint8Array | null {
  const zoneIndex = address.indexOf('%');
  const clean = zoneIndex === -1 ? address : address.slice(0, zoneIndex);
  const halves = clean.split('::');
  if (halves.length > 2) return null;
  const parsePart = (part: string): number[] | null => {
    if (!part) return [];
    const groups = part.split(':');
    const values: number[] = [];
    for (const group of groups) {
      if (!/^[0-9a-fA-F]{1,4}$/.test(group)) return null;
      values.push(Number.parseInt(group, 16));
    }
    return values;
  };
  const left = parsePart(halves[0]);
  const right = halves.length === 2 ? parsePart(halves[1]) : [];
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const groups = [...left, ...new Array<number>(missing).fill(0), ...right];
  const out = new Uint8Array(16);
  for (let i = 0; i < 8; i += 1) {
    out[i * 2] = (groups[i] >> 8) & 0xff;
    out[i * 2 + 1] = groups[i] & 0xff;
  }
  return out;
}

/** Build an RFC 5389 Binding Success Response with XOR-MAPPED-ADDRESS. */
export function buildStunBindingResponse(
  transactionId: Buffer,
  remoteAddress: string,
  remotePort: number,
): Buffer | null {
  if (transactionId.length !== 12 || remotePort < 0 || remotePort > 0xffff) return null;
  const ipv4 = parseIpv4(remoteAddress);
  const ipv6 = ipv4 ? null : parseIpv6(remoteAddress);
  if (!ipv4 && !ipv6) return null;

  const addrBytes = ipv4 ?? (ipv6 as Uint8Array);
  const attrValueLen = 4 + addrBytes.length;
  const attrTotalLen = 4 + attrValueLen;
  const response = Buffer.allocUnsafe(STUN_HEADER_BYTES + attrTotalLen);

  response.writeUInt16BE(STUN_BINDING_RESPONSE, 0);
  response.writeUInt16BE(attrTotalLen, 2);
  response.writeUInt32BE(STUN_MAGIC_COOKIE, 4);
  transactionId.copy(response, 8, 0, 12);

  // XOR-MAPPED-ADDRESS attribute
  response.writeUInt16BE(STUN_ATTR_XOR_MAPPED_ADDRESS, 20);
  response.writeUInt16BE(attrValueLen, 22);
  response.writeUInt8(0, 24);
  response.writeUInt8(ipv4 ? STUN_FAMILY_IPV4 : STUN_FAMILY_IPV6, 25);
  response.writeUInt16BE(remotePort ^ (STUN_MAGIC_COOKIE >>> 16), 26);

  // XOR mask is the magic cookie (4 bytes) followed by the transaction ID (12 bytes).
  for (let i = 0; i < addrBytes.length; i += 1) {
    response[28 + i] = addrBytes[i] ^ response[4 + i];
  }
  return response;
}

export class StunServer {
  private socket: dgram.Socket | null = null;
  private boundAddress: { host: string; port: number } | null = null;

  listen(port: number, host = '0.0.0.0'): Promise<{ host: string; port: number }> {
    const isIpv6 = host.includes(':');
    const socket = dgram.createSocket({
      type: isIpv6 ? 'udp6' : 'udp4',
      reuseAddr: true,
      ...(isIpv6 ? { ipv6Only: host !== '::' } : {}),
    });
    this.socket = socket;

    socket.on('message', (msg, rinfo) => {
      const txId = parseStunBindingRequest(msg);
      if (!txId) return;
      const reply = buildStunBindingResponse(txId, rinfo.address, rinfo.port);
      if (!reply) return;
      socket.send(reply, rinfo.port, rinfo.address, () => {
        // Best-effort UDP reply; unreachable peers retry via ICE timers.
      });
    });

    return new Promise((resolve, reject) => {
      const onError = (error: Error) => {
        socket.off('listening', onListening);
        this.socket = null;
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
        const info = socket.address();
        this.boundAddress = { host: info.address, port: info.port };
        resolve(this.boundAddress);
      };
      socket.once('error', onError);
      socket.once('listening', onListening);
      socket.bind(port, host);
    });
  }

  address(): { host: string; port: number } | null {
    return this.boundAddress;
  }

  async close(): Promise<void> {
    const socket = this.socket;
    this.socket = null;
    this.boundAddress = null;
    if (!socket) return;
    await new Promise<void>((resolve) => {
      try {
        socket.close(() => resolve());
      } catch {
        // Already closed.
        resolve();
      }
    });
  }
}
