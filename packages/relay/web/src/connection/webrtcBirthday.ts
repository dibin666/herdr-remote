// Browser-side Tailscale-inspired Birthday Paradox IPv4 dialer:
// discovers the browser's direct public IPv4 via fast STUN, prepares a pool of
// lightweight ICE-only RTCPeerConnections (sharing one ECDSA DTLS certificate,
// zero per-PC STUN traffic), dials them in small rotating waves (12 active PCs
// at a time -> ~190 PPS) so NAT4/carrier flood limiters never blackhole the
// handshake, promotes the first colliding probe, and closes all losers.

import {
  type BirthdayHostReadySignal,
  type BirthdayPeerCredentials,
  type IceServerConfig,
  P2P_BIRTHDAY_MAX_PEERS,
  type P2pFallbackReason,
  type P2pSignalPayload,
  type P2pTransportDetails,
  buildBirthdayAnswerSdp,
} from '@protocol/p2p';
import {
  type BirthdayProbeEntry,
  type ParsedOfferMeta,
  closePcQuietly,
  collectPriorityObservedPorts,
  createBirthdayProbePool,
  discoverBrowserDirectIpv4,
} from './webrtcBirthdayProbe';
import { BrowserDataChannelBridge } from './webrtcChannel';
import type { BrowserRtcPeerConnectionCtor, WebRtcPeerCallbacks } from './webrtcDial';
import { extractWebRtcStats } from './webrtcStats';

const CHROME_PROBE_COUNT = 72;
const SAFARI_PROBE_COUNT = 32;
const DIAL_WAVE_SIZE = 12;
const DIAL_WAVE_DURATION_MS = 2_600;
const DISCONNECT_GRACE_MS = 3_000;

function defaultProbeCount(): number {
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
  const isSafari = /Safari/i.test(ua) && !/Chrome|Chromium|CriOS|Edg|Firefox|FxiOS/i.test(ua);
  return Math.min(P2P_BIRTHDAY_MAX_PEERS, isSafari ? SAFARI_PROBE_COUNT : CHROME_PROBE_COUNT);
}

function isWinningIceState(pc: RTCPeerConnection): boolean {
  return (
    pc.iceConnectionState === 'connected' ||
    pc.iceConnectionState === 'completed' ||
    pc.connectionState === 'connected'
  );
}

export class BirthdayPeerSession {
  private readonly channel: BrowserDataChannelBridge;
  private closed = false;
  private rawLocalCandidates = 0;
  private gatheringDone = false;
  private probePc: RTCPeerConnection | null = null;
  private probes: BirthdayProbeEntry[] = [];
  private offerMeta: ParsedOfferMeta | null = null;
  private pendingHostReady: BirthdayHostReadySignal | null = null;
  private dialing = false;
  private winner: BirthdayProbeEntry | null = null;
  private waveTimer: ReturnType<typeof setTimeout> | null = null;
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
        discoverBrowserDirectIpv4({
          ctor: this.ctor,
          iceServers: this.iceServers,
          isClosed: () => this.closed,
          onProbeCreated: (pc) => {
            this.probePc = pc;
          },
          onProbeClosed: (pc) => {
            if (this.probePc === pc) this.probePc = null;
          },
          onRawCandidate: () => {
            this.rawLocalCandidates += 1;
          },
        }),
        createBirthdayProbePool({
          ctor: this.ctor,
          probeCount: this.probeCount,
          sniperProbeCount: DIAL_WAVE_SIZE,
          isClosed: () => this.closed,
          onEntryOpen: (entry) => this.promoteWinner(entry),
        }),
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
      const observedPorts = collectPriorityObservedPorts(
        pool.probes,
        ipv4Info.observedPorts,
        DIAL_WAVE_SIZE,
      );
      this.callbacks.onLocalSignal({
        kind: 'birthday_offers',
        clientIp: ipv4Info.clientIp,
        ...(observedPorts.length > 0 ? { observedPorts } : {}),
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

  public isChannelOpen = (): boolean => !this.closed && this.channel.isOpen();
  public getBufferedAmount = (): number => this.channel.getBufferedAmount();
  public getRawLocalCandidateCount = (): number => this.rawLocalCandidates;
  public hasGatheringCompleted = (): boolean => this.gatheringDone;
  public sendFrame = (encodedFrame: Uint8Array): boolean =>
    !this.closed && this.channel.sendFrame(encodedFrame);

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

    const snapshot = [...this.probes];
    let failedCount = 0;
    let activeWave: BirthdayProbeEntry[] = [];
    let cursor = 0;

    const launchWave = () => {
      this.waveTimer = null;
      if (this.closed || this.winner) return;

      for (const prev of activeWave) {
        if (isWinningIceState(prev.pc)) {
          this.promoteWinner(prev);
          return;
        }
        closePcQuietly(prev.pc, prev.dc);
      }
      activeWave = [];

      if (cursor >= snapshot.length) {
        if (snapshot.length > 0 && failedCount >= snapshot.length) this.fail('ice_failed');
        return;
      }

      const batch = snapshot.slice(cursor, cursor + DIAL_WAVE_SIZE);
      cursor += batch.length;
      activeWave = batch;

      for (const entry of batch) {
        entry.pc.oniceconnectionstatechange = () => {
          if (!this.closed && !this.winner && isWinningIceState(entry.pc)) {
            this.promoteWinner(entry);
          }
        };
        void entry.pc.setRemoteDescription({ type: 'answer', sdp: answerSdp }).catch(() => {
          failedCount += 1;
          if (!this.closed && !this.winner && failedCount >= snapshot.length) {
            this.fail('ice_failed');
          }
        });
      }

      if (cursor < snapshot.length) {
        this.waveTimer = setTimeout(launchWave, DIAL_WAVE_DURATION_MS);
      }
    };

    launchWave();
  }

  private promoteWinner(entry: BirthdayProbeEntry): void {
    if (this.closed || this.winner) return;
    this.winner = entry;
    if (this.waveTimer) clearTimeout(this.waveTimer);
    this.waveTimer = null;
    this.callbacks.onProgress?.();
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
    if (this.waveTimer) clearTimeout(this.waveTimer);
    this.waveTimer = null;
    this.clearDisconnectGrace();
  }

  private fail(reason: P2pFallbackReason): void {
    if (this.closed) return;
    this.close();
    this.callbacks.onFailure(reason);
  }
}
