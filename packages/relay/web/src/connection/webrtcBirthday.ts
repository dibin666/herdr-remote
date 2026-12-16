// Browser-side Tailscale-inspired Birthday Paradox IPv4 dialer:
// discovers the browser's direct public IPv4 via fast STUN, opens K lightweight
// ICE-only RTCPeerConnections (sharing one ECDSA DTLS certificate, zero per-PC
// STUN traffic) aimed at the host's single UDP socket, promotes the first
// probe that collides with the host's NAT3 pinhole spray, and closes all losers.

import {
  type BirthdayDtlsSetup,
  type BirthdayHostReadySignal,
  type BirthdayPeerCredentials,
  type IceServerConfig,
  P2P_BIRTHDAY_MAX_OBSERVED_PORTS,
  P2P_BIRTHDAY_MAX_PEERS,
  P2P_DC_LABEL,
  type P2pFallbackReason,
  type P2pSignalPayload,
  type P2pTransportDetails,
  buildBirthdayAnswerSdp,
  getIpFamily,
  isBlockedCandidateIp,
} from '@protocol/p2p';
import { BrowserDataChannelBridge } from './webrtcChannel';
import type { BrowserRtcPeerConnectionCtor, WebRtcPeerCallbacks } from './webrtcDial';
import { extractWebRtcStats } from './webrtcStats';

const CHROME_PROBE_COUNT = 96;
const SAFARI_PROBE_COUNT = 32;
const PROBE_CREATE_BATCH_SIZE = 16;
const DIAL_BATCH_SIZE = 16;
const DIAL_BATCH_INTERVAL_MS = 25;
const DIAL_AFTER_OFFERS_DELAY_MS = 350;
const STUN_DISCOVERY_MAX_MS = 900;
const STUN_DISCOVERY_SETTLE_MS = 120;
const DISCONNECT_GRACE_MS = 3_000;

const SRFLX_UDP_RE = /^candidate:\S+\s+1\s+udp\s+\d+\s+(\S+)\s+(\d+)\s+typ\s+srflx\b/i;

interface BirthdayProbeEntry {
  pc: RTCPeerConnection;
  dc: RTCDataChannel;
  ufrag: string;
  pwd: string;
}

interface ParsedOfferMeta {
  fingerprint: string;
  setup: BirthdayDtlsSetup;
  mid: string;
  sctpPort: number;
  maxMessageSize: number;
}

function defaultProbeCount(): number {
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
  const isSafari = /Safari/i.test(ua) && !/Chrome|Chromium|CriOS|Edg|Firefox|FxiOS/i.test(ua);
  return Math.min(P2P_BIRTHDAY_MAX_PEERS, isSafari ? SAFARI_PROBE_COUNT : CHROME_PROBE_COUNT);
}

function parseOfferMeta(sdp: string): ParsedOfferMeta | null {
  const fp = /a=fingerprint:sha-256\s+([0-9A-Fa-f:]+)/i.exec(sdp)?.[1];
  if (!fp) return null;
  const rawSetup = /a=setup:(actpass|active|passive)\b/i.exec(sdp)?.[1]?.toLowerCase();
  const setup: BirthdayDtlsSetup =
    rawSetup === 'active' || rawSetup === 'passive' ? rawSetup : 'actpass';
  const mid = /a=mid:(\S+)/.exec(sdp)?.[1] ?? '0';
  const sctpPort = Number.parseInt(/a=sctp-port:(\d+)/.exec(sdp)?.[1] ?? '5000', 10);
  const maxMessageSize = Number.parseInt(/a=max-message-size:(\d+)/.exec(sdp)?.[1] ?? '262144', 10);
  return {
    fingerprint: fp.toUpperCase(),
    setup,
    mid,
    sctpPort: Number.isInteger(sctpPort) && sctpPort > 0 ? sctpPort : 5_000,
    maxMessageSize:
      Number.isInteger(maxMessageSize) && maxMessageSize >= 1_024 ? maxMessageSize : 262_144,
  };
}

function closePcQuietly(pc: RTCPeerConnection, dc?: RTCDataChannel | null): void {
  if (dc) {
    dc.onopen = dc.onmessage = dc.onbufferedamountlow = dc.onclose = dc.onerror = null;
    try {
      dc.close();
    } catch {
      // DataChannel already closed.
    }
  }
  pc.onicecandidate =
    pc.onicegatheringstatechange =
    pc.oniceconnectionstatechange =
    pc.onconnectionstatechange =
      null;
  try {
    pc.close();
  } catch {
    // PeerConnection already closed.
  }
}

export class BirthdayPeerSession {
  private readonly channel: BrowserDataChannelBridge;
  private closed = false;
  private rawLocalCandidates = 0;
  private gatheringDone = false;
  private probePc: RTCPeerConnection | null = null;
  private probes: BirthdayProbeEntry[] = [];
  private offerMeta: ParsedOfferMeta | null = null;
  private offersSentAtMs = 0;
  private pendingHostReady: BirthdayHostReadySignal | null = null;
  private dialing = false;
  private winner: BirthdayProbeEntry | null = null;
  private dialTimer: ReturnType<typeof setTimeout> | null = null;
  private disconnectGraceTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly ctor: BrowserRtcPeerConnectionCtor,
    private readonly iceServers: IceServerConfig[],
    private readonly callbacks: WebRtcPeerCallbacks,
    private readonly probeCount = defaultProbeCount(),
  ) {
    this.channel = new BrowserDataChannelBridge({
      onOpen: () => {
        if (this.closed) return;
        this.clearDisconnectGrace();
        this.callbacks.onChannelOpen();
      },
      onFrame: (frame) => {
        if (!this.closed) this.callbacks.onFrame(frame);
      },
      onDown: (wasOpen) => {
        if (!this.closed) this.fail(wasOpen ? 'disconnected' : 'ice_failed');
      },
    });
  }

  public async start(): Promise<void> {
    if (this.closed) return;
    try {
      const [ipv4Info, pool] = await Promise.all([
        this.discoverDirectIpv4(),
        this.createProbePool(),
      ]);
      if (this.closed) return;
      this.gatheringDone = true;

      if (!ipv4Info) {
        this.fail(this.rawLocalCandidates === 0 ? 'webrtc_blocked' : 'timeout');
        return;
      }
      if (!pool || pool.probes.length === 0) {
        this.fail('webrtc_blocked');
        return;
      }

      this.probes = pool.probes;
      this.offerMeta = pool.meta;
      const peers: BirthdayPeerCredentials[] = pool.probes.map(({ ufrag, pwd }) => ({
        ufrag,
        pwd,
      }));
      this.offersSentAtMs = Date.now();
      this.callbacks.onLocalSignal({
        kind: 'birthday_offers',
        clientIp: ipv4Info.clientIp,
        ...(ipv4Info.observedPorts.length > 0 ? { observedPorts: ipv4Info.observedPorts } : {}),
        fingerprint: pool.meta.fingerprint,
        setup: pool.meta.setup,
        mid: pool.meta.mid,
        sctpPort: pool.meta.sctpPort,
        maxMessageSize: pool.meta.maxMessageSize,
        peers,
      });

      if (this.pendingHostReady) {
        const ready = this.pendingHostReady;
        this.pendingHostReady = null;
        this.dialAllProbes(ready);
      }
    } catch {
      if (!this.closed) this.fail('ice_failed');
    }
  }

  public isChannelOpen(): boolean {
    return !this.closed && this.channel.isOpen();
  }

  public getBufferedAmount(): number {
    return this.channel.getBufferedAmount();
  }

  public getRawLocalCandidateCount(): number {
    return this.rawLocalCandidates;
  }

  public hasGatheringCompleted(): boolean {
    return this.gatheringDone;
  }

  public async getStats(): Promise<Partial<P2pTransportDetails>> {
    if (this.closed || !this.winner) return {};
    const stats = await extractWebRtcStats(this.winner.pc);
    return {
      protocol: 'udp',
      ipFamily: 'ipv4',
      scope: 'stun',
      candidateType: 'srflx',
      ...stats,
    };
  }

  public handleRemoteSignal(signal: P2pSignalPayload): void {
    if (this.closed) return;
    if (signal.kind === 'birthday_host_ready') {
      if (this.probes.length === 0 || !this.offerMeta) {
        this.pendingHostReady = signal;
        return;
      }
      this.dialAllProbes(signal);
      return;
    }
    if (signal.kind === 'birthday_winner') {
      const matched = this.probes.find((p) => p.ufrag === signal.ufrag);
      if (matched) this.promoteWinner(matched);
    }
  }

  public sendFrame(encodedFrame: Uint8Array): boolean {
    return !this.closed && this.channel.sendFrame(encodedFrame);
  }

  public close(): void {
    if (this.closed) return;
    this.closed = true;
    this.clearTimers();
    this.channel.close();

    if (this.probePc) {
      closePcQuietly(this.probePc);
      this.probePc = null;
    }
    const winner = this.winner;
    this.winner = null;
    if (winner) closePcQuietly(winner.pc);
    for (const entry of this.probes.splice(0)) {
      if (entry !== winner) closePcQuietly(entry.pc, entry.dc);
    }
  }

  private async discoverDirectIpv4(): Promise<{
    clientIp: string;
    observedPorts: number[];
  } | null> {
    let pc: RTCPeerConnection;
    try {
      pc = new this.ctor({ iceServers: this.iceServers });
    } catch {
      return null;
    }
    this.probePc = pc;

    return new Promise((resolve) => {
      let finished = false;
      let firstIp: string | null = null;
      const ports: number[] = [];
      let settleTimer: ReturnType<typeof setTimeout> | null = null;

      const finish = () => {
        if (finished) return;
        finished = true;
        clearTimeout(hardTimer);
        if (settleTimer) clearTimeout(settleTimer);
        closePcQuietly(pc);
        if (this.probePc === pc) this.probePc = null;
        resolve(firstIp ? { clientIp: firstIp, observedPorts: ports } : null);
      };

      const hardTimer = setTimeout(finish, STUN_DISCOVERY_MAX_MS);

      pc.onicecandidate = (ev) => {
        if (finished || this.closed) return;
        const line = ev.candidate?.candidate;
        if (!line) {
          finish();
          return;
        }
        this.rawLocalCandidates += 1;
        const m = SRFLX_UDP_RE.exec(line.trim());
        if (!m) return;
        const ip = m[1];
        const port = Number.parseInt(m[2], 10);
        if (
          getIpFamily(ip) !== 'ipv4' ||
          isBlockedCandidateIp(ip, { allowMdns: false }) ||
          !Number.isInteger(port) ||
          port < 1 ||
          port > 65_535
        ) {
          return;
        }
        if (!firstIp) firstIp = ip;
        if (ip !== firstIp) return;
        if (!ports.includes(port) && ports.length < P2P_BIRTHDAY_MAX_OBSERVED_PORTS) {
          ports.push(port);
        }
        if (ports.length >= 2 && !settleTimer) {
          settleTimer = setTimeout(finish, STUN_DISCOVERY_SETTLE_MS);
        }
      };

      pc.onicegatheringstatechange = () => {
        if (pc.iceGatheringState === 'complete') finish();
      };

      try {
        pc.createDataChannel('herdr-probe', { ordered: true });
        void pc
          .createOffer()
          .then((offer) => (finished || this.closed ? undefined : pc.setLocalDescription(offer)))
          .catch(finish);
      } catch {
        finish();
      }
    });
  }

  private async createProbePool(): Promise<{
    probes: BirthdayProbeEntry[];
    meta: ParsedOfferMeta;
  } | null> {
    let cert: RTCCertificate | undefined;
    try {
      const gen = (
        this.ctor as unknown as {
          generateCertificate?: (algo: EcKeyGenParams) => Promise<RTCCertificate>;
        }
      ).generateCertificate;
      if (typeof gen === 'function') {
        cert = await gen.call(this.ctor, { name: 'ECDSA', namedCurve: 'P-256' });
      }
    } catch {
      // Fallback to default browser-generated certificate when generateCertificate is unavailable.
    }
    if (this.closed) return null;

    const targetCount = Math.max(1, Math.min(this.probeCount, P2P_BIRTHDAY_MAX_PEERS));
    const probes: BirthdayProbeEntry[] = [];
    let meta: ParsedOfferMeta | null = null;
    const config: RTCConfiguration = cert
      ? { iceServers: [], certificates: [cert] }
      : { iceServers: [] };

    const initOne = async (pc: RTCPeerConnection, dc: RTCDataChannel) => {
      try {
        const offer = await pc.createOffer();
        if (this.closed) return closePcQuietly(pc, dc);
        await pc.setLocalDescription(offer);
        if (this.closed) return closePcQuietly(pc, dc);
        const sdp = pc.localDescription?.sdp || offer.sdp || '';
        const ufrag = /a=ice-ufrag:(\S+)/.exec(sdp)?.[1];
        const pwd = /a=ice-pwd:(\S+)/.exec(sdp)?.[1];
        const parsed = parseOfferMeta(sdp);
        if (!ufrag || !pwd || !parsed) return closePcQuietly(pc, dc);
        if (!meta) meta = parsed;
        if (parsed.fingerprint !== meta.fingerprint) return closePcQuietly(pc, dc);
        const entry: BirthdayProbeEntry = { pc, dc, ufrag, pwd };
        dc.onopen = () => {
          if (!this.closed) this.promoteWinner(entry);
        };
        probes.push(entry);
      } catch {
        closePcQuietly(pc, dc);
      }
    };

    for (let base = 0; base < targetCount && !this.closed; base += PROBE_CREATE_BATCH_SIZE) {
      const batchEnd = Math.min(base + PROBE_CREATE_BATCH_SIZE, targetCount);
      let quotaHit = false;
      const tasks: Array<Promise<void>> = [];
      for (let i = base; i < batchEnd; i += 1) {
        try {
          const pc = new this.ctor(config);
          const dc = pc.createDataChannel(P2P_DC_LABEL, { ordered: true });
          dc.binaryType = 'arraybuffer';
          tasks.push(initOne(pc, dc));
        } catch {
          quotaHit = true;
          break;
        }
      }
      await Promise.all(tasks);
      if (quotaHit) break;
    }

    if (this.closed || !meta || probes.length === 0) {
      for (const entry of probes) closePcQuietly(entry.pc, entry.dc);
      return null;
    }
    return { probes, meta };
  }

  private dialAllProbes(hostReady: BirthdayHostReadySignal): void {
    if (this.closed || this.dialing || this.winner || !this.offerMeta) return;
    this.dialing = true;

    const answerSdp = buildBirthdayAnswerSdp({
      hostIp: hostReady.hostIp,
      hostPort: hostReady.hostPort,
      ufrag: hostReady.ufrag,
      pwd: hostReady.pwd,
      fingerprint: hostReady.fingerprint,
      mid: this.offerMeta.mid,
      sctpPort: this.offerMeta.sctpPort,
      maxMessageSize: this.offerMeta.maxMessageSize,
    });

    let cursor = 0;
    let failedCount = 0;
    const totalProbes = this.probes.length;
    const dialBatch = () => {
      this.dialTimer = null;
      if (this.closed || this.winner) return;
      const end = Math.min(cursor + DIAL_BATCH_SIZE, this.probes.length);
      for (let i = cursor; i < end; i += 1) {
        const entry = this.probes[i];
        void entry.pc.setRemoteDescription({ type: 'answer', sdp: answerSdp }).catch(() => {
          failedCount += 1;
          if (!this.closed && !this.winner && failedCount >= totalProbes) {
            this.fail('ice_failed');
          }
        });
      }
      cursor = end;
      if (cursor < this.probes.length) {
        this.dialTimer = setTimeout(dialBatch, DIAL_BATCH_INTERVAL_MS);
      }
    };
    const elapsed = this.offersSentAtMs > 0 ? Date.now() - this.offersSentAtMs : 0;
    const waitMs = Math.max(0, DIAL_AFTER_OFFERS_DELAY_MS - elapsed);
    if (waitMs > 0) this.dialTimer = setTimeout(dialBatch, waitMs);
    else dialBatch();
  }

  private promoteWinner(entry: BirthdayProbeEntry): void {
    if (this.closed) return;
    if (this.winner) return;
    this.winner = entry;
    if (this.dialTimer) clearTimeout(this.dialTimer);
    this.dialTimer = null;
    for (const other of this.probes) {
      if (other !== entry) closePcQuietly(other.pc, other.dc);
    }
    this.probes = [entry];

    const { pc, dc } = entry;
    const onState = () => {
      if (this.closed || this.winner !== entry) return;
      const ice = pc.iceConnectionState;
      const conn = pc.connectionState;
      if (ice === 'connected' || ice === 'completed' || conn === 'connected') {
        this.clearDisconnectGrace();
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
          if (!this.closed && this.winner === entry) this.fail('disconnected');
        }, DISCONNECT_GRACE_MS);
      }
    };
    pc.oniceconnectionstatechange = onState;
    pc.onconnectionstatechange = onState;
    this.channel.attach(dc);
  }

  private clearDisconnectGrace(): void {
    if (this.disconnectGraceTimer) clearTimeout(this.disconnectGraceTimer);
    this.disconnectGraceTimer = null;
  }

  private clearTimers(): void {
    if (this.dialTimer) clearTimeout(this.dialTimer);
    this.dialTimer = null;
    this.clearDisconnectGrace();
  }

  private fail(reason: P2pFallbackReason): void {
    if (this.closed) return;
    this.close();
    this.callbacks.onFailure(reason);
  }
}
