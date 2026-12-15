// Lightweight AutoNAT v2 UDP/TCP responder answering `HERDR-PROBE1\0<nonce>`
// with `HERDR-PROBE-ACK1\0<nonce>` for relay dial-back verification.

import dgram from 'node:dgram';
import net from 'node:net';
import { constantTimeEqual, decodeProbeRequest, encodeProbeAck } from './stun-wire.js';

const PROBE_TCP_IDLE_TIMEOUT_MS = 2_000;
const PROBE_TCP_MAX_BYTES = 256;

export interface ProbeResponderOptions {
  nonce: string | Buffer;
  udpSocket?: dgram.Socket;
  bindUdp?: { host?: string; port?: number; family?: 'udp4' | 'udp6' };
  bindTcp?: { host?: string; port?: number };
  onProbe?: (info: { proto: 'udp' | 'tcp'; remoteAddress: string; remotePort: number }) => void;
}

export interface ProbeResponder {
  handleUdpPacket(msg: Buffer): Buffer | null;
  setNonce(nonce: string | Buffer): void;
  udpAddress(): { address: string; port: number; family: string } | null;
  tcpAddress(): { address: string; port: number; family: string } | null;
  close(): Promise<void>;
}

/**
 * Create a lightweight AutoNAT v2 UDP/TCP responder that verifies the shared
 * anti-spoofing nonce and replies with `HERDR-PROBE-ACK1\0<nonce>`.
 */
export async function createProbeResponder(
  options: ProbeResponderOptions,
): Promise<ProbeResponder> {
  let expectedNonce = Buffer.isBuffer(options.nonce)
    ? Buffer.from(options.nonce)
    : Buffer.from(options.nonce, 'utf8');

  const handleUdpPacket = (msg: Buffer): Buffer | null => {
    const incomingNonce = decodeProbeRequest(msg);
    if (!incomingNonce || !constantTimeEqual(incomingNonce, expectedNonce)) return null;
    return encodeProbeAck(incomingNonce);
  };

  let ownedUdpSocket: dgram.Socket | null = null;
  let activeUdpSocket: dgram.Socket | null = options.udpSocket ?? null;
  const onUdpMessage = (msg: Buffer, rinfo: dgram.RemoteInfo) => {
    const ack = handleUdpPacket(msg);
    if (!ack || !activeUdpSocket) return;
    activeUdpSocket.send(ack, rinfo.port, rinfo.address, () => {
      // Best-effort AutoNAT probe ACK reply.
    });
    options.onProbe?.({ proto: 'udp', remoteAddress: rinfo.address, remotePort: rinfo.port });
  };

  const cleanupUdp = () => {
    if (activeUdpSocket) {
      activeUdpSocket.off('message', onUdpMessage);
    }
    if (ownedUdpSocket) {
      try {
        ownedUdpSocket.close();
      } catch {
        // Socket already closed.
      }
      ownedUdpSocket = null;
    }
    activeUdpSocket = null;
  };

  if (options.bindUdp) {
    const type = options.bindUdp.family ?? 'udp4';
    const sock = dgram.createSocket(
      type === 'udp6' ? { type: 'udp6', ipv6Only: true } : { type: 'udp4' },
    );
    await new Promise<void>((resolve, reject) => {
      const onBindError = (err: Error) => {
        try {
          sock.close();
        } catch {
          // Socket already closed after bind failure.
        }
        reject(err);
      };
      sock.once('error', onBindError);
      sock.bind(options.bindUdp?.port ?? 0, options.bindUdp?.host, () => {
        sock.off('error', onBindError);
        sock.on('error', () => {
          // Keep probe listener alive across transient UDP errors.
        });
        resolve();
      });
    });
    ownedUdpSocket = sock;
    activeUdpSocket = sock;
  }

  if (activeUdpSocket) {
    activeUdpSocket.on('message', onUdpMessage);
  }

  let tcpServer: net.Server | null = null;
  const openTcpSockets = new Set<net.Socket>();
  if (options.bindTcp) {
    const server = net.createServer((sock) => {
      openTcpSockets.add(sock);
      let received: Buffer = Buffer.alloc(0);
      sock.setTimeout(PROBE_TCP_IDLE_TIMEOUT_MS, () => sock.destroy());
      sock.on('error', () => {
        // Ignore peer reset errors on short-lived dial-back sockets.
      });
      sock.on('close', () => openTcpSockets.delete(sock));
      sock.on('data', (chunk: Buffer) => {
        if (received.length + chunk.length > PROBE_TCP_MAX_BYTES) {
          sock.destroy();
          return;
        }
        received = Buffer.concat([received, chunk]);
        const ack = handleUdpPacket(received);
        if (ack) {
          options.onProbe?.({
            proto: 'tcp',
            remoteAddress: sock.remoteAddress ?? '',
            remotePort: sock.remotePort ?? 0,
          });
          sock.end(ack);
        }
      });
    });
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(options.bindTcp?.port ?? 0, options.bindTcp?.host, () => {
          server.off('error', reject);
          server.on('error', () => {
            // Keep probe listener alive across transient TCP server errors.
          });
          resolve();
        });
      });
    } catch (error) {
      cleanupUdp();
      try {
        server.close();
      } catch {
        // Server never finished binding.
      }
      throw error;
    }
    tcpServer = server;
  }

  return {
    handleUdpPacket,
    setNonce(nonce: string | Buffer) {
      expectedNonce = Buffer.isBuffer(nonce) ? Buffer.from(nonce) : Buffer.from(nonce, 'utf8');
    },
    udpAddress() {
      if (!activeUdpSocket) return null;
      try {
        const info = activeUdpSocket.address();
        return { address: info.address, port: info.port, family: info.family };
      } catch {
        return null;
      }
    },
    tcpAddress() {
      const info = tcpServer?.address();
      if (!info || typeof info === 'string') return null;
      return { address: info.address, port: info.port, family: info.family };
    },
    async close() {
      cleanupUdp();
      for (const sock of openTcpSockets) sock.destroy();
      openTcpSockets.clear();
      if (tcpServer) {
        const srv = tcpServer;
        tcpServer = null;
        await new Promise<void>((resolve) => srv.close(() => resolve()));
      }
    },
  };
}
