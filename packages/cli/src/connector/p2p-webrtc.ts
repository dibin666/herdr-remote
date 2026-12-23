// Per-session `werift` WebRTC PeerConnection engine:
// - Blocks Clash Fake-IP / Docker / virtual interfaces on checks and trickle
// - Enables RFC 6544 ICE-TCP passive without EADDRNOTAVAIL on UPnP external IPs
// - Delegates UPnP mapping & Symmetric NAT stride prediction to HostCandidateEnhancer
// - Withholds remote `end_of_candidates` (`null`) until predicted candidates are added

import {
  type DecodedP2pFrame,
  type HostP2pSessionParams,
  P2P_DC_LABEL,
  P2P_ICE_TIMEOUT_MS,
  P2pDataChannelBridge,
  type P2pFallbackReason,
  type P2pNatType,
  type P2pSignalPayload,
  type P2pTransportDetails,
  extractCandidateIp,
  extractWebRtcStats,
  getIpFamily,
  isBlockedCandidateIp,
} from 'herdr-remote-relay/protocol';
import type { RTCPeerConnection as WeriftPc } from 'werift';
import type { HostP2pContext } from './p2p-endpoint-host.js';
import { HostCandidateEnhancer, mergeHostIceServers } from './p2p-ice-helpers.js';
import type { WeriftModule } from './p2p-loader.js';
import {
  P2pPinholeWarmer,
  type P2pPinholeWarmerOptions,
  isAllowedCandidatePair,
  isBlockedLocalCandidateLine,
} from './p2p-punch.js';

const MAX_PENDING_REMOTE_SIGNALS = 256;
const DISCONNECT_GRACE_MS = 3_000;
const DEFAULT_UPNP_MAP_TIMEOUT_MS = 1_200;

export interface WebRtcHostCallbacks {
  onLocalSignal(signal: P2pSignalPayload): void;
  onChannelOpen(): void;
  onFrame(frame: DecodedP2pFrame): void;
  onFailure(reason: P2pFallbackReason): void;
  onBackpressureChange?(paused: boolean): void;
  onBrowserNatDetected?(natType: P2pNatType, stride?: number): void;
  log?(message: string): void;
}

export interface WebRtcHostSessionOptions {
  /** Override local bind addresses per family (primarily for deterministic loopback tests). */
  iceInterfaceAddresses?: { udp4?: string; udp6?: string };
  iceTimeoutMs?: number;
  upnpMapTimeoutMs?: number;
  pinholeWarmerOptions?: P2pPinholeWarmerOptions;
}

interface QueuedRemoteCandidate {
  candidate: string;
  sdpMid?: string | null;
  sdpMLineIndex?: number | null;
}

export class WebRtcHostSession {
  private pc: WeriftPc | null = null;
  private readonly channel: P2pDataChannelBridge<Buffer>;
  private readonly enhancer: HostCandidateEnhancer;
  private readonly warmer: P2pPinholeWarmer;
  private closed = false;
  private started = false;
  private hasConcreteIpv4Host = false;
  private remoteDescriptionSet = false;
  private remoteEndOfCandidatesQueued = false;
  private remoteEndOfCandidatesSent = false;
  private localEndOfCandidatesSent = false;
  private preStartSignals: P2pSignalPayload[] = [];
  private pendingRemoteCandidates: QueuedRemoteCandidate[] = [];
  private signalChain = Promise.resolve();
  private lastRemoteMid: string | null = '0';
  private lastRemoteMLineIndex: number | null = 0;
  private startDelayTimer: NodeJS.Timeout | null = null;
  private iceTimeoutTimer: NodeJS.Timeout | null = null;
  private disconnectGraceTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly werift: WeriftModule,
    private readonly params: HostP2pSessionParams,
    private readonly hostContext: HostP2pContext,
    private readonly callbacks: WebRtcHostCallbacks,
    private readonly options: WebRtcHostSessionOptions = {},
  ) {
    this.channel = new P2pDataChannelBridge<Buffer>(
      {
        onOpen: () => {
          if (this.closed) return;
          this.warmer.stop();
          if (this.iceTimeoutTimer) {
            clearTimeout(this.iceTimeoutTimer);
            this.iceTimeoutTimer = null;
          }
          this.clearDisconnectGrace();
          this.callbacks.onChannelOpen();
        },
        onFrame: (frame) => {
          if (!this.closed) this.callbacks.onFrame(frame);
        },
        onClose: (wasOpen) => {
          if (!this.closed) this.fail(wasOpen ? 'disconnected' : 'ice_failed');
        },
      },
      {
        toSendPayload: (chunk) => Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength),
        onBackpressureChange: (paused) =>
          !this.closed && this.callbacks.onBackpressureChange?.(paused),
      },
    );
    this.enhancer = new HostCandidateEnhancer(params, hostContext, {
      isClosed: () => this.closed,
      onLocalSignal: (signal) => {
        if (!this.closed) this.callbacks.onLocalSignal(signal);
      },
      onBrowserNatDetected: (natType, stride) => {
        if (natType === 'symmetric_random') this.warmer.stop();
        this.callbacks.onBrowserNatDetected?.(natType, stride);
      },
    });
    this.warmer = new P2pPinholeWarmer(
      hostContext,
      {
        getPc: () => this.pc,
        isDone: () =>
          this.closed ||
          this.channel.hasOpened() ||
          this.pc?.iceConnectionState === 'connected' ||
          this.pc?.iceConnectionState === 'completed' ||
          this.pc?.connectionState === 'connected',
        getTarget: () => this.enhancer.getPinholeWarmingTarget(),
        log: (msg) => this.callbacks.log?.(msg),
      },
      options.pinholeWarmerOptions,
    );
  }

  start(): void {
    if (this.closed || this.started) return;
    this.started = true;
    if (this.params.strategy === 'skip_hopeless') {
      this.fail('dual_random_symmetric');
      return;
    }

    const delayMs =
      typeof this.params.startDelayMs === 'number' &&
      Number.isFinite(this.params.startDelayMs) &&
      this.params.startDelayMs > 0
        ? Math.min(Math.round(this.params.startDelayMs), P2P_ICE_TIMEOUT_MS)
        : 0;

    if (delayMs > 0) {
      this.startDelayTimer = setTimeout(() => {
        this.startDelayTimer = null;
        if (!this.closed) this.launchPeer();
      }, delayMs);
      this.startDelayTimer.unref?.();
    } else {
      this.launchPeer();
    }
  }

  isChannelOpen(): boolean {
    return !this.closed && this.channel.isOpen();
  }

  getBufferedAmount(): number {
    return this.channel.getBufferedAmount();
  }

  handleRemoteSignal(signal: P2pSignalPayload): void {
    if (this.closed) return;
    if (!this.pc) {
      if (this.preStartSignals.length < MAX_PENDING_REMOTE_SIGNALS) {
        this.preStartSignals.push(signal);
      }
      return;
    }
    this.signalChain = this.signalChain
      .then(() => this.processRemoteSignal(signal))
      .catch(() => {
        if (!this.closed) this.fail('ice_failed');
      });
  }

  sendFrame(encodedFrame: Uint8Array): boolean {
    if (this.closed) return false;
    return this.channel.sendFrame(encodedFrame);
  }

  async getTransportDetails(): Promise<Partial<P2pTransportDetails>> {
    if (this.closed || !this.pc) return {};
    return extractWebRtcStats(this.pc, { mappedPorts: this.enhancer.mappedPorts });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.clearTimers();
    this.warmer.stop();
    this.channel.close();
    this.enhancer.releaseMappedPorts();

    const pc = this.pc;
    this.pc = null;
    this.preStartSignals = [];
    this.pendingRemoteCandidates = [];

    if (pc) {
      pc.onicecandidate = null;
      pc.onicegatheringstatechange = null;
      pc.oniceconnectionstatechange = null;
      pc.onconnectionstatechange = null;
      pc.ondatachannel = null;
      void pc.close().catch(() => {
        // PeerConnection already closed.
      });
    }
  }

  private isBlockedRemote(host: string | undefined): boolean {
    if (!host) return true;
    return isBlockedCandidateIp(host, {
      allowLoopback: this.hostContext.allowLoopbackForTest,
      allowMdns: true,
    });
  }

  private launchPeer(): void {
    const iceServers = mergeHostIceServers(this.params.iceServers, this.hostContext.probedStunUrls);
    const iceTimeoutMs = this.options.iceTimeoutMs ?? P2P_ICE_TIMEOUT_MS;
    this.iceTimeoutTimer = setTimeout(() => {
      this.iceTimeoutTimer = null;
      if (!this.closed && !this.channel.hasOpened()) this.fail('timeout');
    }, iceTimeoutMs);
    this.iceTimeoutTimer.unref?.();

    let pc: WeriftPc;
    try {
      // Never pass external mapped IPs in `iceAdditionalHostAddresses` when `iceUseTcp` is
      // enabled: werift binds a TCP listener on every host address and throws EADDRNOTAVAIL.
      pc = new this.werift.RTCPeerConnection({
        iceServers,
        iceUseDefaultStunServer: false,
        iceGatheringCompletion: 'standard',
        iceUseTcp: this.hostContext.iceTcpEnabled,
        iceTcpPassive: this.hostContext.iceTcpEnabled,
        iceStunGatherTimeout: this.params.strategy === 'tcp_preferred' ? 1 : 3,
        ...(this.hostContext.directPortRange
          ? { icePortRange: this.hostContext.directPortRange }
          : {}),
        ...(this.options.iceInterfaceAddresses
          ? { iceInterfaceAddresses: this.options.iceInterfaceAddresses }
          : {}),
        iceFilterCandidatePair: (pair) => isAllowedCandidatePair(pair, this.hostContext),
      });
    } catch (error) {
      this.callbacks.log?.(`failed to create RTCPeerConnection: ${(error as Error).message}`);
      this.fail('ice_failed');
      return;
    }
    this.pc = pc;
    this.attachPeerHandlers(pc);

    for (const signal of this.preStartSignals.splice(0)) {
      this.handleRemoteSignal(signal);
    }
  }

  private attachPeerHandlers(pc: WeriftPc): void {
    pc.onicecandidate = (event) => {
      if (this.closed || this.pc !== pc) return;
      const cand = event.candidate;
      if (!cand?.candidate) {
        void this.finishLocalGathering();
        return;
      }
      const line = cand.candidate;
      const ip = extractCandidateIp(line);
      if (
        !ip ||
        isBlockedLocalCandidateLine(
          line,
          this.hostContext,
          this.hasConcreteIpv4Host || Boolean(this.hostContext.preferredIpv4),
        )
      ) {
        return;
      }
      if (getIpFamily(ip) === 'ipv4' && /\btyp\s+host\b/i.test(line)) {
        this.hasConcreteIpv4Host = true;
      }

      const sdpMid = cand.sdpMid ?? undefined;
      const sdpMLineIndex = cand.sdpMLineIndex ?? undefined;
      this.callbacks.onLocalSignal({
        kind: 'candidate',
        candidate: line,
        ...(sdpMid !== undefined ? { sdpMid } : {}),
        ...(sdpMLineIndex !== undefined ? { sdpMLineIndex } : {}),
      });
      this.enhancer.handleLocalCandidate(line, sdpMid, sdpMLineIndex);
    };

    pc.onicegatheringstatechange = () => {
      if (this.closed || this.pc !== pc) return;
      if (pc.iceGatheringState === 'complete') void this.finishLocalGathering();
    };

    const onState = () => {
      if (this.closed || this.pc !== pc) return;
      this.handlePeerStateChange(pc);
    };
    pc.oniceconnectionstatechange = onState;
    pc.onconnectionstatechange = onState;

    pc.ondatachannel = (event) => {
      if (this.closed || this.pc !== pc) return;
      if (event.channel.label !== P2P_DC_LABEL) {
        try {
          event.channel.close();
        } catch {
          // Ignore close errors on unexpected DataChannel labels.
        }
        return;
      }
      this.channel.attach(event.channel);
    };
  }

  private async finishLocalGathering(): Promise<void> {
    if (this.localEndOfCandidatesSent || this.closed) return;
    await this.enhancer.waitForUpnpMappings(
      this.options.upnpMapTimeoutMs ?? DEFAULT_UPNP_MAP_TIMEOUT_MS,
    );
    if (this.localEndOfCandidatesSent || this.closed) return;
    this.localEndOfCandidatesSent = true;
    this.callbacks.onLocalSignal({ kind: 'end_of_candidates' });
  }

  private async processRemoteSignal(signal: P2pSignalPayload): Promise<void> {
    const pc = this.pc;
    if (this.closed || !pc) return;

    if (signal.kind === 'offer') {
      if (this.remoteDescriptionSet) return;
      await pc.setRemoteDescription({ type: 'offer', sdp: signal.sdp });
      if (this.closed || this.pc !== pc) return;
      this.remoteDescriptionSet = true;

      for (const item of this.pendingRemoteCandidates.splice(0)) {
        if (this.closed || this.pc !== pc) return;
        await this.addRemoteCandidateSafe(pc, item);
      }
      if (this.remoteEndOfCandidatesQueued) await this.finalizeRemoteCandidates(pc);

      const answer = await pc.createAnswer();
      if (this.closed || this.pc !== pc) return;
      await pc.setLocalDescription(answer);
      if (this.closed || this.pc !== pc) return;
      const sdp = pc.localDescription?.sdp || answer.sdp;
      if (!sdp) {
        this.fail('ice_failed');
        return;
      }
      this.callbacks.onLocalSignal({ kind: 'answer', sdp });
      return;
    }

    if (signal.kind === 'candidate') {
      if (this.remoteEndOfCandidatesSent) return;
      const ip = extractCandidateIp(signal.candidate);
      if (!ip || this.isBlockedRemote(ip)) return;

      const sdpMid = signal.sdpMid ?? this.lastRemoteMid;
      const sdpMLineIndex = signal.sdpMLineIndex ?? this.lastRemoteMLineIndex;
      if (signal.sdpMid !== undefined) this.lastRemoteMid = signal.sdpMid;
      if (signal.sdpMLineIndex !== undefined) this.lastRemoteMLineIndex = signal.sdpMLineIndex;

      await this.enqueueOrAddRemoteCandidate(pc, {
        candidate: signal.candidate,
        sdpMid,
        sdpMLineIndex,
      });
      const predicted = this.enhancer.observeRemoteCandidate(signal.candidate);
      for (const candidate of predicted) {
        await this.enqueueOrAddRemoteCandidate(pc, { candidate, sdpMid, sdpMLineIndex });
      }
      if (this.enhancer.getPinholeWarmingTarget()) {
        this.warmer.arm();
      }
      return;
    }

    if (signal.kind === 'end_of_candidates') {
      this.remoteEndOfCandidatesQueued = true;
      if (this.remoteDescriptionSet) await this.finalizeRemoteCandidates(pc);
    }
  }

  private async enqueueOrAddRemoteCandidate(
    pc: WeriftPc,
    item: QueuedRemoteCandidate,
  ): Promise<void> {
    if (!this.remoteDescriptionSet) {
      if (this.pendingRemoteCandidates.length < MAX_PENDING_REMOTE_SIGNALS) {
        this.pendingRemoteCandidates.push(item);
      }
      return;
    }
    await this.addRemoteCandidateSafe(pc, item);
  }

  /** Withhold forwarding remote `null` until predicted candidates are added (RFC 8838). */
  private async finalizeRemoteCandidates(pc: WeriftPc): Promise<void> {
    if (this.remoteEndOfCandidatesSent || this.closed || this.pc !== pc) return;
    for (const candidate of this.enhancer.buildPendingRemotePredictions()) {
      await this.addRemoteCandidateSafe(pc, {
        candidate,
        sdpMid: this.lastRemoteMid,
        sdpMLineIndex: this.lastRemoteMLineIndex,
      });
    }
    this.remoteEndOfCandidatesSent = true;
    await this.addRemoteCandidateSafe(pc, null);
  }

  private async addRemoteCandidateSafe(
    pc: WeriftPc,
    candidate: QueuedRemoteCandidate | null,
  ): Promise<void> {
    if (this.closed || this.pc !== pc) return;
    try {
      await pc.addIceCandidate(candidate as Parameters<WeriftPc['addIceCandidate']>[0]);
    } catch {
      // Ignore individual malformed or late ICE candidates without aborting checks.
    }
  }

  private handlePeerStateChange(pc: WeriftPc): void {
    const ice = pc.iceConnectionState;
    const conn = pc.connectionState;
    if (ice === 'connected' || ice === 'completed' || conn === 'connected') {
      this.warmer.stop();
      this.clearDisconnectGrace();
      return;
    }
    if (ice === 'failed' || conn === 'failed' || ice === 'closed' || conn === 'closed') {
      this.fail(this.channel.hasOpened() ? 'disconnected' : 'ice_failed');
      return;
    }
    if ((ice === 'disconnected' || conn === 'disconnected') && this.channel.hasOpened()) {
      if (!this.disconnectGraceTimer) {
        this.disconnectGraceTimer = setTimeout(() => {
          this.disconnectGraceTimer = null;
          if (!this.closed && this.pc === pc) this.fail('disconnected');
        }, DISCONNECT_GRACE_MS);
        this.disconnectGraceTimer.unref?.();
      }
    }
  }

  private clearDisconnectGrace(): void {
    if (this.disconnectGraceTimer) {
      clearTimeout(this.disconnectGraceTimer);
      this.disconnectGraceTimer = null;
    }
  }

  private clearTimers(): void {
    if (this.startDelayTimer) clearTimeout(this.startDelayTimer);
    if (this.iceTimeoutTimer) clearTimeout(this.iceTimeoutTimer);
    this.startDelayTimer = null;
    this.iceTimeoutTimer = null;
    this.clearDisconnectGrace();
  }

  private fail(reason: P2pFallbackReason): void {
    if (this.closed) return;
    this.close();
    this.callbacks.onFailure(reason);
  }
}
