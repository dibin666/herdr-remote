// Host-side Tailscale-inspired Birthday Paradox IPv4 hole puncher for
// Cone-NAT hosts (NAT2/NAT3) dialing Symmetric-Random NAT4 browsers without
// requiring external VPN software.

import type dgram from 'node:dgram';
import {
  type BirthdayOffersSignal,
  type HostP2pSessionParams,
  P2P_DC_LABEL,
  P2P_ICE_TIMEOUT_MS,
  type P2pFallbackReason,
  type P2pSignalPayload,
  type P2pTransportDetails,
  buildBirthdayOfferSdp,
  getIpFamily,
  isBlockedCandidateIp,
} from 'herdr-remote-relay/protocol';
import type { RTCPeerConnection as WeriftPc } from 'werift';
import { closeSocketQuietly } from './nat/stun-transport.js';
import {
  createBoundIpv4Socket,
  createLoopbackBridgeSocket,
  generateBirthdaySprayPorts,
  parseStunUsername,
  probeHostBirthdayEndpoint,
  randomIceToken,
  startBirthdaySpraySchedule,
} from './p2p-birthday-spray.js';
import { P2pDataChannelBridge } from './p2p-datachannel.js';
import type { HostP2pContext } from './p2p-endpoint-host.js';
import { extractHostWebRtcStats } from './p2p-ice-helpers.js';
import type { WeriftModule } from './p2p-loader.js';
import type { WebRtcHostCallbacks } from './p2p-webrtc.js';

const DEFAULT_SPRAY_TOTAL_PORTS = 4_096;
const GENTLE_SPRAY_TOTAL_PORTS = 512;
const GENTLE_SPRAY_BATCH_SIZE = 4;
const GENTLE_SPRAY_INTERVAL_MS = 100;
const DEFAULT_SPRAY_TTL = 4;
const WINNER_HANDOFF_TIMEOUT_MS = 8_000;
const DISCONNECT_GRACE_MS = 3_000;
const MAX_BUFFERED_PRE_BRIDGE_PACKETS = 64;
const MAX_RX_DEBUG_SAMPLES = 4;

export interface BirthdayHostSessionOptions {
  iceTimeoutMs?: number;
  sprayTotalPorts?: number;
  sprayBatchSize?: number;
  sprayIntervalMs?: number;
  sprayTtl?: number;
  bindIp?: string;
  overrideHostEndpoint?: { ip: string; port?: number };
}

interface WeriftIceConnectionPatchable {
  localUsername?: string;
  localPassword?: string;
  protocols?: Array<{
    type?: string;
    localCandidate?: { transport?: string; port?: number };
  }>;
}

interface BirthdayWinner {
  ip: string;
  port: number;
  ufrag: string;
  pwd: string;
}

export class BirthdayHostSession {
  private readonly channel: P2pDataChannelBridge;
  private closed = false;
  private started = false;
  private sHost: dgram.Socket | null = null;
  private bridgeSock: dgram.Socket | null = null;
  private hostPc: WeriftPc | null = null;
  private hostCert: unknown = null;
  private hostUfrag = '';
  private hostPwd = '';
  private weriftPort = 0;
  private hostReady = false;
  private lowTtlStealthEffective = true;
  private offersMeta: BirthdayOffersSignal | null = null;
  private peerPasswords = new Map<string, string>();
  private winner: BirthdayWinner | null = null;
  private bufferedBeforeBridge: Buffer[] = [];
  private stopSprayFn: (() => void) | null = null;
  private rxPacketCount = 0;
  private rxSamples: string[] = [];
  private bridgeTxTypes: string[] = [];
  private bridgeRxTypes: string[] = [];
  private iceTimeoutTimer: NodeJS.Timeout | null = null;
  private disconnectGraceTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly werift: WeriftModule,
    private readonly params: HostP2pSessionParams,
    private readonly hostContext: HostP2pContext,
    private readonly callbacks: WebRtcHostCallbacks,
    private readonly options: BirthdayHostSessionOptions = {},
  ) {
    this.channel = new P2pDataChannelBridge({
      onOpen: () => {
        if (this.closed) return;
        this.clearTimers();
        this.callbacks.onChannelOpen();
      },
      onFrame: (frame) => !this.closed && this.callbacks.onFrame(frame),
      onClose: (wasOpen) => !this.closed && this.fail(wasOpen ? 'disconnected' : 'ice_failed'),
    });
  }

  start(): void {
    if (this.closed || this.started) return;
    this.started = true;
    this.armIceTimeout(this.options.iceTimeoutMs ?? P2P_ICE_TIMEOUT_MS);
    void this.prepareHostSocket();
  }

  isChannelOpen = (): boolean => !this.closed && this.channel.isOpen();
  getBufferedAmount = (): number => this.channel.getBufferedAmount();
  sendFrame = (encodedFrame: Uint8Array): boolean =>
    !this.closed && this.channel.sendFrame(encodedFrame);

  handleRemoteSignal(signal: P2pSignalPayload): void {
    if (this.closed || signal.kind !== 'birthday_offers' || this.offersMeta) return;
    if (
      isBlockedCandidateIp(signal.clientIp, {
        allowLoopback: this.hostContext.allowLoopbackForTest,
        allowMdns: false,
      })
    ) {
      return;
    }
    this.offersMeta = signal;
    this.peerPasswords = new Map(signal.peers.map((p) => [p.ufrag, p.pwd]));
    if (this.hostReady && !this.winner) this.startSpray();
  }

  async getTransportDetails(): Promise<Partial<P2pTransportDetails>> {
    if (this.closed) return {};
    const stats = this.hostPc ? await extractHostWebRtcStats(this.hostPc, new Set()) : {};
    return {
      protocol: 'udp',
      ipFamily: 'ipv4',
      scope: 'stun',
      candidateType: 'prflx',
      ...(stats.rttMs !== undefined ? { rttMs: stats.rttMs } : {}),
    };
  }

  close(): void {
    if (this.closed) return;
    if (this.winner && !this.channel.hasOpened()) {
      this.callbacks.log?.(this.formatWinnerDiag('Birthday bridge closed before open'));
    }
    this.closed = true;
    this.clearTimers();
    this.channel.close();
    this.bufferedBeforeBridge = [];
    const hostSock = this.sHost;
    this.sHost = null;
    if (hostSock) closeSocketQuietly(hostSock);
    const bridge = this.bridgeSock;
    this.bridgeSock = null;
    if (bridge) closeSocketQuietly(bridge);
    const pc = this.hostPc;
    this.hostPc = null;
    if (pc) {
      pc.oniceconnectionstatechange = pc.onconnectionstatechange = pc.ondatachannel = null;
      void pc.close().catch(() => {
        // PeerConnection already closed.
      });
    }
  }

  private async prepareHostSocket(): Promise<void> {
    try {
      const dtls = this.werift.RTCDtlsTransport;
      const cert = await dtls?.generateCertificate?.();
      if (this.closed) return;
      const fpEntry = cert
        ?.getFingerprints()
        .find((entry) => entry.algorithm.toLowerCase() === 'sha-256');
      if (!cert || !fpEntry?.value) {
        this.fail('ice_failed');
        return;
      }
      this.hostCert = cert;
      this.hostUfrag = randomIceToken(8);
      this.hostPwd = randomIceToken(24);

      const sock = await createBoundIpv4Socket(
        this.options.bindIp ?? this.hostContext.preferredIpv4,
      );
      if (this.closed) {
        closeSocketQuietly(sock);
        return;
      }
      this.sHost = sock;

      const probed = await probeHostBirthdayEndpoint(sock, {
        probedStunUrls: this.hostContext.probedStunUrls,
        iceServers: this.params.iceServers,
        allowLoopback: this.hostContext.allowLoopbackForTest,
        sprayTtl: this.options.sprayTtl ?? DEFAULT_SPRAY_TTL,
        override: this.options.overrideHostEndpoint,
        isClosed: () => this.closed,
      });
      if (this.closed) return;
      if (!probed) {
        this.fail('stun_unreachable');
        return;
      }
      this.lowTtlStealthEffective = probed.stealthTtl;

      sock.on('message', (msg, rinfo) => this.handleHostSocketMessage(msg, rinfo));
      this.hostReady = true;
      const local = sock.address();
      this.callbacks.log?.(
        `Birthday punch host ready at ${probed.ip}:${probed.port} (local=${local.address}:${local.port}, ufrag=${this.hostUfrag}, stealthTtl=${probed.stealthTtl})`,
      );
      this.callbacks.onLocalSignal({
        kind: 'birthday_host_ready',
        hostIp: probed.ip,
        hostPort: probed.port,
        ufrag: this.hostUfrag,
        pwd: this.hostPwd,
        fingerprint: fpEntry.value.toUpperCase(),
      });
      if (this.offersMeta && !this.winner) this.startSpray();
    } catch (error) {
      this.callbacks.log?.(`Birthday punch host init failed: ${(error as Error).message}`);
      this.fail('ice_failed');
    }
  }

  private startSpray(): void {
    const offers = this.offersMeta;
    const sock = this.sHost;
    if (this.closed || this.winner || !offers || !sock || this.stopSprayFn) return;
    const stealth = this.lowTtlStealthEffective;
    const ports = generateBirthdaySprayPorts({
      observedPorts: offers.observedPorts,
      totalPorts:
        this.options.sprayTotalPorts ??
        (stealth ? DEFAULT_SPRAY_TOTAL_PORTS : GENTLE_SPRAY_TOTAL_PORTS),
    });
    if (ports.length === 0) return;

    const sprayTtl = this.options.sprayTtl ?? DEFAULT_SPRAY_TTL;
    this.callbacks.log?.(
      `Birthday punch spraying ${ports.length} NAT3 pinholes (ttl=${sprayTtl}, stealth=${stealth}) -> ${offers.clientIp} (observed=${offers.observedPorts?.join(',') || 'none'}, probes=${offers.peers.length})`,
    );
    this.stopSprayFn = startBirthdaySpraySchedule({
      socket: sock,
      clientIp: offers.clientIp,
      ports,
      sprayTtl,
      batchSize: this.options.sprayBatchSize ?? (stealth ? undefined : GENTLE_SPRAY_BATCH_SIZE),
      intervalMs: this.options.sprayIntervalMs ?? (stealth ? undefined : GENTLE_SPRAY_INTERVAL_MS),
      isAlive: () => !this.closed && !this.winner && this.sHost === sock,
    });
  }

  private handleHostSocketMessage(msg: Buffer, rinfo: dgram.RemoteInfo): void {
    if (this.closed) return;
    if (this.winner) {
      if (rinfo.address !== this.winner.ip || rinfo.port !== this.winner.port) return;
      if (this.bridgeRxTypes.length < 12)
        this.bridgeRxTypes.push(`0x${(msg[0] ?? 0).toString(16)}(${msg.length})`);
      if (this.bridgeSock && this.weriftPort > 0) {
        try {
          this.bridgeSock.send(msg, this.weriftPort, '127.0.0.1');
        } catch {
          // Ignore bridge send error on shutdown race.
        }
      } else if (this.bufferedBeforeBridge.length < MAX_BUFFERED_PRE_BRIDGE_PACKETS) {
        this.bufferedBeforeBridge.push(Buffer.from(msg));
      }
      return;
    }

    this.rxPacketCount += 1;
    const uname = parseStunUsername(msg);
    if (this.rxSamples.length < MAX_RX_DEBUG_SAMPLES) {
      this.rxSamples.push(
        `${rinfo.address}:${rinfo.port} len=${msg.length} stun=${uname ?? `0x${msg.subarray(0, 4).toString('hex')}`}`,
      );
    }

    if (!this.offersMeta) return;
    if (
      getIpFamily(rinfo.address) !== 'ipv4' ||
      isBlockedCandidateIp(rinfo.address, {
        allowLoopback: this.hostContext.allowLoopbackForTest,
        allowMdns: false,
      })
    ) {
      return;
    }

    const prefix = `${this.hostUfrag}:`;
    if (!uname?.startsWith(prefix)) return;
    const browserUfrag = uname.slice(prefix.length);
    const browserPwd = this.peerPasswords.get(browserUfrag);
    if (!browserPwd) return;

    this.stopSpray();
    this.winner = { ip: rinfo.address, port: rinfo.port, ufrag: browserUfrag, pwd: browserPwd };
    this.bufferedBeforeBridge.push(Buffer.from(msg));
    // Grant a fresh DTLS/SCTP handoff window even if collision landed late in the attempt.
    this.armIceTimeout(WINNER_HANDOFF_TIMEOUT_MS);
    this.callbacks.log?.(
      `Birthday punch collision won from ${rinfo.address}:${rinfo.port} (ufrag=${browserUfrag})`,
    );
    this.callbacks.onLocalSignal({ kind: 'birthday_winner', ufrag: browserUfrag });
    void this.attachWinningPeer(this.winner);
  }

  private async attachWinningPeer(winner: BirthdayWinner): Promise<void> {
    const offers = this.offersMeta;
    const hostSock = this.sHost;
    if (this.closed || !offers || !hostSock) return;
    try {
      const { socket: bridge, port: bridgePort } = await createLoopbackBridgeSocket(
        hostSock,
        winner.ip,
        winner.port,
        () => !this.closed && this.sHost === hostSock,
        (pkt) => {
          if (this.bridgeTxTypes.length < 12) {
            this.bridgeTxTypes.push(`0x${(pkt[0] ?? 0).toString(16)}(${pkt.length})`);
          }
        },
      );
      if (this.closed) {
        closeSocketQuietly(bridge);
        return;
      }
      this.bridgeSock = bridge;

      const pc = new this.werift.RTCPeerConnection({
        certificates: this.hostCert ? [this.hostCert as never] : undefined,
        iceServers: [],
        iceUseDefaultStunServer: false,
        iceInterfaceAddresses: { udp4: '127.0.0.1' },
        iceUseIpv6: false,
        iceUseTcp: false,
      });
      this.hostPc = pc;
      this.attachWinnerHandlers(pc);

      const offerSdp = buildBirthdayOfferSdp({
        ufrag: winner.ufrag,
        pwd: winner.pwd,
        fingerprint: offers.fingerprint,
        setup: offers.setup,
        mid: offers.mid,
        sctpPort: offers.sctpPort,
        maxMessageSize: offers.maxMessageSize,
      });
      await pc.setRemoteDescription({ type: 'offer', sdp: offerSdp });
      if (this.closed || this.hostPc !== pc) return;

      const iceConn = (
        pc as unknown as {
          sctp?: { transport?: { iceTransport?: { connection?: WeriftIceConnectionPatchable } } };
        }
      ).sctp?.transport?.iceTransport?.connection;
      if (!iceConn) {
        this.fail('ice_failed');
        return;
      }
      iceConn.localUsername = this.hostUfrag;
      iceConn.localPassword = this.hostPwd;

      const answer = await pc.createAnswer();
      if (this.closed || this.hostPc !== pc) return;
      await pc.setLocalDescription(answer);
      if (this.closed || this.hostPc !== pc) return;

      const udpProto = iceConn.protocols?.find(
        (proto) =>
          proto.type === 'stun' && proto.localCandidate?.transport?.toLowerCase() === 'udp',
      );
      const localPort = udpProto?.localCandidate?.port;
      if (!localPort) {
        this.fail('ice_failed');
        return;
      }
      this.weriftPort = localPort;

      await pc.addIceCandidate({
        candidate: `candidate:br1 1 udp 2122260223 127.0.0.1 ${bridgePort} typ host`,
        sdpMid: offers.mid ?? '0',
        sdpMLineIndex: 0,
      });
      if (this.closed || this.hostPc !== pc) return;

      const replayed = this.bufferedBeforeBridge.splice(0);
      for (const pkt of replayed) {
        try {
          bridge.send(pkt, localPort, '127.0.0.1');
        } catch {
          // Ignore replay error if socket closed concurrently.
        }
      }
      this.callbacks.log?.(
        `Birthday bridge ready: ${winner.ip}:${winner.port} <-> 127.0.0.1:${bridgePort}/${localPort} (replayed=${replayed.length})`,
      );
    } catch (error) {
      this.callbacks.log?.(`Birthday bridge handoff failed: ${(error as Error).message}`);
      this.fail('ice_failed');
    }
  }

  private attachWinnerHandlers(pc: WeriftPc): void {
    const onState = () => !this.closed && this.hostPc === pc && this.handlePeerStateChange(pc);
    pc.oniceconnectionstatechange = pc.onconnectionstatechange = onState;
    pc.ondatachannel = (event) => {
      if (this.closed || this.hostPc !== pc) return;
      if (event.channel.label !== P2P_DC_LABEL) {
        try {
          event.channel.close();
        } catch {
          // Ignore unexpected channel close error.
        }
        return;
      }
      this.channel.attach(event.channel);
    };
  }

  private handlePeerStateChange(pc: WeriftPc): void {
    const ice = pc.iceConnectionState;
    const conn = pc.connectionState;
    if (ice === 'connected' || ice === 'completed' || conn === 'connected') {
      if (this.disconnectGraceTimer) clearTimeout(this.disconnectGraceTimer);
      this.disconnectGraceTimer = null;
      return;
    }
    if (ice === 'failed' || conn === 'failed' || ice === 'closed' || conn === 'closed') {
      this.fail(this.channel.hasOpened() ? 'disconnected' : 'ice_failed');
      return;
    }
    if (
      (ice === 'disconnected' || conn === 'disconnected') &&
      this.channel.hasOpened() &&
      !this.disconnectGraceTimer
    ) {
      this.disconnectGraceTimer = setTimeout(() => {
        this.disconnectGraceTimer = null;
        if (!this.closed && this.hostPc === pc) this.fail('disconnected');
      }, DISCONNECT_GRACE_MS);
      this.disconnectGraceTimer.unref?.();
    }
  }

  private armIceTimeout(ms: number): void {
    if (this.iceTimeoutTimer) clearTimeout(this.iceTimeoutTimer);
    this.iceTimeoutTimer = setTimeout(() => {
      this.iceTimeoutTimer = null;
      if (!this.closed && !this.channel.hasOpened()) this.fail('timeout');
    }, ms);
    this.iceTimeoutTimer.unref?.();
  }

  private stopSpray(): void {
    this.stopSprayFn?.();
    this.stopSprayFn = null;
  }

  private clearTimers(): void {
    this.stopSpray();
    if (this.iceTimeoutTimer) clearTimeout(this.iceTimeoutTimer);
    if (this.disconnectGraceTimer) clearTimeout(this.disconnectGraceTimer);
    this.iceTimeoutTimer = this.disconnectGraceTimer = null;
  }

  private formatWinnerDiag(prefix: string): string {
    return `${prefix} (${this.winner?.ip}:${this.winner?.port}): ice=${this.hostPc?.iceConnectionState ?? 'none'} conn=${this.hostPc?.connectionState ?? 'none'} tx=[${this.bridgeTxTypes.join(',')}] rx=[${this.bridgeRxTypes.join(',')}]`;
  }

  private fail(reason: P2pFallbackReason): void {
    if (this.closed) return;
    this.callbacks.log?.(
      this.winner
        ? this.formatWinnerDiag(`Birthday punch failed (${reason})`)
        : `Birthday punch failed (${reason}) without collision: rxPackets=${this.rxPacketCount}, samples=[${this.rxSamples.join('; ')}]`,
    );
    this.close();
    this.callbacks.onFailure(reason);
  }
}
