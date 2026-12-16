// Browser-side WebRTC DataChannel P2P transport with WSS-first instant startup,
// background Trickle ICE negotiation, lossless ordered cutover from relay,
// RTCStatsReport diagnostics, and fatal-aware smart retry.

import type { ClientJsonMessage, ServerJsonMessage } from '@protocol/messages';
import {
  type ClientP2pReportMessage,
  P2P_BIRTHDAY_ICE_TIMEOUT_MS,
  P2P_ICE_TIMEOUT_MS,
  type P2pBinaryChunkMeta,
  type P2pBootstrapConfig,
  type P2pFallbackReason,
  type P2pNatType,
  type P2pSignalPayload,
  type P2pStrategy,
  type P2pTransportDetails,
  type ResolvedP2pFrame,
  type ServerP2pStateMessage,
  type TransportMode,
  isP2pFatalFallbackReason,
  sanitizeIceServers,
  sanitizeP2pSignal,
  sanitizeP2pStatePayload,
} from '@protocol/p2p';
import {
  P2pFrameCodec,
  encodeP2pCutoverAckFrame,
  encodeP2pHelloFrame,
  localP2pCapabilities,
  negotiateP2pCapabilities,
  parseDirectJsonText,
} from './p2pCodec';
import { P2pRetryController } from './p2pRetry';
import { BirthdayPeerSession } from './webrtcBirthday';
import {
  WebRtcPeerSession,
  getRtcPeerConnectionCtor,
  getWebRtcUnavailableReason,
} from './webrtcDial';
import { detailsEqual, mergeDirectDetails } from './webrtcStats';

/** Cap early remote signals queued while waiting out `startDelayMs`. */
const MAX_PENDING_PRE_START_SIGNALS = 256;

export interface P2pTransportCallbacks {
  sendRelayRetry(reason?: P2pFallbackReason): void;
  sendRelaySignal(sessionId: string, attemptId: string, signal: P2pSignalPayload): void;
  sendRelayReport(report: Omit<ClientP2pReportMessage, 'type'>): void;
  onBeforeCutover(): void;
  onBinaryData(data: Uint8Array): void;
  onBinaryChunk?(meta: P2pBinaryChunkMeta, data: Uint8Array): void;
  onServerJson(msg: ServerJsonMessage): void;
  onStateChange(mode: TransportMode, details: P2pTransportDetails): void;
}

export class P2pTransport {
  private mode: TransportMode = 'relay';
  private details: P2pTransportDetails = {};
  private supported = false;
  private activeSessionId: string | null = null;
  private activeAttemptId: string | null = null;
  private activeHostNatType: P2pNatType | undefined;
  private activeStrategy: P2pStrategy | undefined;
  private peer: WebRtcPeerSession | BirthdayPeerSession | null = null;
  private pendingSignalsBeforeStart: P2pSignalPayload[] = [];
  private channelAuthenticated = false;
  private localCapabilities: string[] = [];
  private startDelayTimer: ReturnType<typeof setTimeout> | null = null;
  private iceTimeoutTimer: ReturnType<typeof setTimeout> | null = null;
  private attemptInFlight = false;
  private readonly retry: P2pRetryController;
  private readonly codec: P2pFrameCodec;

  constructor(private readonly callbacks: P2pTransportCallbacks) {
    this.retry = new P2pRetryController({
      canAttempt: () => this.canRetry() && !this.attemptInFlight,
      onTriggerRetry: () => this.callbacks.sendRelayRetry(this.details.fallbackReason),
    });
    this.codec = new P2pFrameCodec({
      sendRawFrame: (encoded) => Boolean(this.peer?.sendFrame(encoded)),
      onOutboundError: () => this.mode === 'direct' && this.failAttempt('disconnected'),
      onResolvedFrame: (resolved) => this.handleDirectFrame(resolved),
      onInboundError: () => this.peer && this.failAttempt('disconnected'),
    });
  }

  public static isBrowserSupported = (): boolean => getRtcPeerConnectionCtor() !== null;
  public getMode = (): TransportMode => this.mode;
  public getDetails = (): P2pTransportDetails => ({ ...this.details });
  public isDirect = (): boolean => this.mode === 'direct' && Boolean(this.peer?.isChannelOpen());
  public canRetry = (): boolean =>
    this.supported && this.mode === 'relay' && P2pTransport.isBrowserSupported();
  public canAutoRetry = (): boolean => this.retry.canAutoRetry();
  public getBufferedAmount = (): number =>
    (this.peer?.getBufferedAmount() ?? 0) + this.codec.getPendingOutboundBytes();

  /** Set passive non-direct mode (local relay, or remote relay without direct support). */
  public setStaticMode(mode: 'local' | 'relay', reason?: P2pFallbackReason): void {
    this.stop(false);
    this.supported = false;
    const fatal = reason ? isP2pFatalFallbackReason(reason) : undefined;
    this.retry.setFatalBlocked(Boolean(fatal));
    this.updateState(mode, reason ? { fallbackReason: reason, fatal } : {});
    if (mode === 'relay' && (reason === 'webrtc_unsupported' || reason === 'webrtc_blocked')) {
      this.callbacks.sendRelayReport({ mode: 'relay', fallbackReason: reason, fatal: true });
    }
  }

  /** Start background WebRTC negotiation while terminal traffic stays live over WSS. */
  public start(bootstrap: P2pBootstrapConfig): void {
    this.stop(false);
    this.retry.resetAttempts();
    this.applyBootstrap(bootstrap, true);
  }

  /** Handle a relay-issued retry bundle while staying live on relay. */
  public handleRetryReady(bootstrap: P2pBootstrapConfig): void {
    this.retry.clearPendingRequest();
    if (!bootstrap.enabled || !P2pTransport.isBrowserSupported() || this.mode === 'direct') return;
    this.retry.clearBackoffTimer();
    this.applyBootstrap(bootstrap, false);
  }

  /** Request a fresh background WebRTC attempt while staying live on relay. */
  public retryNow(manual = true): void {
    this.retry.requestNow(manual);
  }

  /** Re-trigger P2P after a network transition, even if the prior network hit a fatal NAT error. */
  public handleOnline(): void {
    this.retry.handleOnline();
  }

  public handleSignal(sessionId: string, attemptId: string, rawSignal: P2pSignalPayload): void {
    if (sessionId !== this.activeSessionId || attemptId !== this.activeAttemptId) return;
    const signal = sanitizeP2pSignal(rawSignal);
    if (!signal) return;
    if (!this.peer) {
      if (
        this.startDelayTimer &&
        this.pendingSignalsBeforeStart.length < MAX_PENDING_PRE_START_SIGNALS
      ) {
        this.pendingSignalsBeforeStart.push(signal);
      }
      return;
    }
    this.peer.handleRemoteSignal(signal);
  }

  public handleServerState(msg: ServerP2pStateMessage): void {
    if (msg.sessionId && this.activeSessionId && msg.sessionId !== this.activeSessionId) return;
    if (msg.attemptId && this.activeAttemptId && msg.attemptId !== this.activeAttemptId) return;
    const payload = sanitizeP2pStatePayload(msg);
    if (!payload) return;

    const { mode, ...meta } = payload;
    if (meta.hostNatType) this.activeHostNatType = meta.hostNatType;
    if (meta.strategy) this.activeStrategy = meta.strategy;

    if (mode === 'relay' && (this.mode === 'direct' || this.mode === 'negotiating')) {
      this.resetActiveAttempt();
      const fatal =
        meta.fatal ?? (meta.fallbackReason ? isP2pFatalFallbackReason(meta.fallbackReason) : false);
      this.retry.setFatalBlocked(fatal);
      if (meta.fallbackReason === 'p2p_disabled') {
        this.supported = false;
        this.retry.setOnlineListening(false);
      }
      this.updateState('relay', { ...this.sessionMeta(), ...meta, fatal });
      if (this.supported && !fatal) this.retry.scheduleBackoff();
      return;
    }

    if (mode === this.mode) {
      this.updateState(this.mode, { ...this.details, ...meta });
      if (
        mode === 'relay' &&
        (meta.fatal === true ||
          (meta.fallbackReason && isP2pFatalFallbackReason(meta.fallbackReason)))
      ) {
        this.retry.setFatalBlocked(true);
      }
    }
  }

  public handleCutover(sessionId: string, attemptId?: string): void {
    if (this.mode === 'direct') return;
    if (sessionId !== this.activeSessionId || !this.peer || !this.peer.isChannelOpen()) return;
    if (attemptId && this.activeAttemptId && attemptId !== this.activeAttemptId) return;
    this.callbacks.onBeforeCutover();
    const ackAttemptId = this.activeAttemptId ?? attemptId;
    if (!this.peer.sendFrame(encodeP2pCutoverAckFrame(sessionId, ackAttemptId))) {
      this.failAttempt('cutover_failed');
      return;
    }
    this.activateDirect(sessionId, ackAttemptId);
  }

  public handleSilentDrop(): void {
    if (this.mode === 'direct') this.failAttempt('disconnected');
  }

  public sendBinary(data: Uint8Array): boolean {
    if (!this.isDirect()) return false;
    if (this.codec.sendBinary(data)) return true;
    this.failAttempt('disconnected');
    return false;
  }

  public sendJson(msg: ClientJsonMessage): boolean {
    if (!this.isDirect()) return false;
    if (this.codec.sendJson(msg)) return true;
    this.failAttempt('disconnected');
    return false;
  }

  public sendBinaryChunk(meta: P2pBinaryChunkMeta, data: Uint8Array): boolean {
    if (!this.isDirect() || !this.codec.isBinaryChunksEnabled()) return false;
    if (this.codec.sendBinaryChunk(meta, data)) return true;
    this.failAttempt('disconnected');
    return false;
  }

  public stop(resetMode = true): void {
    this.retry.stop(resetMode);
    this.resetActiveAttempt();
    if (resetMode) {
      this.supported = false;
      this.activeHostNatType = undefined;
      this.activeStrategy = undefined;
      this.updateState('relay', {});
    }
  }

  private applyBootstrap(bootstrap: P2pBootstrapConfig, isInitial: boolean): void {
    this.supported = bootstrap.enabled;
    this.retry.setFatalBlocked(false);
    this.activeHostNatType = bootstrap.hostNatType;
    this.activeStrategy = bootstrap.strategy;

    if (!bootstrap.enabled) {
      this.retry.setFatalBlocked(true);
      this.updateState('relay', { fallbackReason: 'p2p_disabled', fatal: true });
      return;
    }
    if (!P2pTransport.isBrowserSupported()) {
      this.supported = false;
      this.retry.setFatalBlocked(true);
      const details: P2pTransportDetails = {
        fallbackReason: getWebRtcUnavailableReason(),
        fatal: true,
        ...(bootstrap.hostNatType ? { hostNatType: bootstrap.hostNatType } : {}),
      };
      this.updateState('relay', details);
      if (isInitial) {
        this.callbacks.sendRelayReport({
          mode: 'relay',
          sessionId: bootstrap.sessionId,
          attemptId: bootstrap.attemptId,
          ...details,
        });
      }
      return;
    }

    this.retry.setOnlineListening(true);
    if (bootstrap.strategy === 'skip_hopeless') {
      this.resetActiveAttempt();
      this.retry.setFatalBlocked(true);
      const details: P2pTransportDetails = {
        fallbackReason: 'dual_random_symmetric',
        fatal: true,
        strategy: 'skip_hopeless',
        ...(bootstrap.hostNatType ? { hostNatType: bootstrap.hostNatType } : {}),
      };
      this.updateState('relay', details);
      this.callbacks.sendRelayReport({
        mode: 'relay',
        sessionId: bootstrap.sessionId,
        attemptId: bootstrap.attemptId,
        ...details,
      });
      return;
    }

    this.beginAttempt(bootstrap);
  }

  private beginAttempt(bootstrap: P2pBootstrapConfig): void {
    this.resetActiveAttempt();
    this.activeSessionId = bootstrap.sessionId;
    this.activeAttemptId = bootstrap.attemptId;
    this.attemptInFlight = true;
    this.updateState('negotiating', this.sessionMeta());

    const delayMs =
      typeof bootstrap.startDelayMs === 'number' &&
      Number.isFinite(bootstrap.startDelayMs) &&
      bootstrap.startDelayMs > 0
        ? Math.min(Math.round(bootstrap.startDelayMs), P2P_ICE_TIMEOUT_MS)
        : 0;

    if (delayMs > 0) {
      this.startDelayTimer = setTimeout(() => {
        this.startDelayTimer = null;
        if (this.matchesAttempt(bootstrap)) this.launchPeer(bootstrap);
      }, delayMs);
    } else {
      this.launchPeer(bootstrap);
    }
  }

  private launchPeer(bootstrap: P2pBootstrapConfig): void {
    const ctor = getRtcPeerConnectionCtor();
    if (!ctor) {
      this.supported = false;
      this.failAttempt(getWebRtcUnavailableReason());
      return;
    }

    const armIceTimeout = (ms: number) => {
      if (this.iceTimeoutTimer) clearTimeout(this.iceTimeoutTimer);
      this.iceTimeoutTimer = setTimeout(() => {
        this.iceTimeoutTimer = null;
        if (!this.matchesAttempt(bootstrap) || this.mode === 'direct') return;
        const blocked =
          this.peer?.getRawLocalCandidateCount() === 0 && this.peer.hasGatheringCompleted();
        this.failAttempt(
          this.channelAuthenticated ? 'cutover_failed' : blocked ? 'webrtc_blocked' : 'timeout',
        );
      }, ms);
    };
    const isBirthday = bootstrap.strategy === 'birthday_punch';
    armIceTimeout(isBirthday ? P2P_BIRTHDAY_ICE_TIMEOUT_MS : P2P_ICE_TIMEOUT_MS);

    const PeerCtor = isBirthday ? BirthdayPeerSession : WebRtcPeerSession;
    const isActive = () => this.peer === peer && this.matchesAttempt(bootstrap);
    const peer: WebRtcPeerSession | BirthdayPeerSession = new PeerCtor(
      ctor,
      sanitizeIceServers(bootstrap.iceServers),
      {
        onLocalSignal: (signal) =>
          isActive() &&
          this.callbacks.sendRelaySignal(bootstrap.sessionId, bootstrap.attemptId, signal),
        onProgress: () => isActive() && this.mode !== 'direct' && armIceTimeout(8_000),
        onChannelOpen: () => {
          if (!isActive()) return;
          this.localCapabilities = localP2pCapabilities();
          if (!peer.sendFrame(encodeP2pHelloFrame(bootstrap, this.localCapabilities))) {
            this.failAttempt('disconnected');
          }
        },
        onFrame: (frame) => isActive() && this.codec.handleInbound(frame),
        onFailure: (reason) => this.peer === peer && this.failAttempt(reason),
      },
    );

    this.peer = peer;
    void peer.start();
    for (const signal of this.pendingSignalsBeforeStart.splice(0)) {
      if (this.peer !== peer) break;
      peer.handleRemoteSignal(signal);
    }
  }

  private handleDirectFrame(frame: ResolvedP2pFrame): void {
    if (frame.kind === 'binary') {
      this.callbacks.onBinaryData(frame.data);
      return;
    }
    if (frame.kind === 'binary_chunk') {
      this.callbacks.onBinaryChunk?.(frame.meta, frame.data);
      return;
    }
    const parsed = parseDirectJsonText(frame.text);
    if (!parsed) return;
    if (parsed.kind === 'ready') {
      if (
        parsed.sessionId === this.activeSessionId &&
        (!parsed.attemptId || parsed.attemptId === this.activeAttemptId)
      ) {
        this.channelAuthenticated = true;
        this.codec.setCapabilities(
          negotiateP2pCapabilities(this.localCapabilities, parsed.capabilities),
        );
      }
      return;
    }
    this.callbacks.onServerJson(parsed.message);
  }

  private activateDirect(sessionId: string, attemptId?: string): void {
    const activePeer = this.peer;
    if (!activePeer) return;
    this.clearAttemptTimers();
    this.retry.onDirectConnected();
    this.attemptInFlight = false;

    const initial = mergeDirectDetails(
      this.details,
      {},
      this.activeHostNatType,
      this.activeStrategy,
    );
    this.updateState('direct', initial);

    void activePeer.getStats().then((stats) => {
      if (this.peer !== activePeer || this.mode !== 'direct' || this.activeSessionId !== sessionId)
        return;
      const merged = mergeDirectDetails(
        this.details,
        stats,
        this.activeHostNatType,
        this.activeStrategy,
      );
      this.updateState('direct', merged);
      this.callbacks.sendRelayReport({
        mode: 'direct',
        sessionId,
        ...(attemptId ? { attemptId } : {}),
        ...merged,
      });
    });
  }

  private failAttempt(reason: P2pFallbackReason): void {
    const sessionId = this.activeSessionId ?? undefined;
    const attemptId = this.activeAttemptId ?? undefined;
    const shouldNotifyRelay =
      this.mode === 'negotiating' || this.mode === 'direct' || Boolean(sessionId);
    const fatal = isP2pFatalFallbackReason(reason);

    this.resetActiveAttempt();
    this.retry.setFatalBlocked(fatal);

    const details: P2pTransportDetails = {
      fallbackReason: reason,
      fatal,
      ...this.sessionMeta(),
    };
    this.updateState('relay', details);

    if (shouldNotifyRelay) {
      this.callbacks.sendRelayReport({
        mode: 'relay',
        ...(sessionId ? { sessionId } : {}),
        ...(attemptId ? { attemptId } : {}),
        ...details,
      });
    }
    if (this.supported && !fatal) this.retry.scheduleBackoff();
  }

  private matchesAttempt(bootstrap: P2pBootstrapConfig): boolean {
    return (
      this.activeSessionId === bootstrap.sessionId && this.activeAttemptId === bootstrap.attemptId
    );
  }

  private sessionMeta = (): Partial<P2pTransportDetails> => ({
    ...(this.activeHostNatType ? { hostNatType: this.activeHostNatType } : {}),
    ...(this.activeStrategy ? { strategy: this.activeStrategy } : {}),
  });

  private resetActiveAttempt(): void {
    this.clearAttemptTimers();
    this.codec.reset();
    this.peer?.close();
    this.peer = null;
    this.activeSessionId = this.activeAttemptId = null;
    this.pendingSignalsBeforeStart = [];
    this.localCapabilities = [];
    this.attemptInFlight = this.channelAuthenticated = false;
  }

  private updateState(mode: TransportMode, details: P2pTransportDetails = {}): void {
    const changed = this.mode !== mode || !detailsEqual(this.details, details);
    this.mode = mode;
    this.details = details;
    if (changed) this.callbacks.onStateChange(mode, { ...details });
  }

  private clearAttemptTimers(): void {
    if (this.startDelayTimer) clearTimeout(this.startDelayTimer);
    if (this.iceTimeoutTimer) clearTimeout(this.iceTimeoutTimer);
    this.startDelayTimer = this.iceTimeoutTimer = null;
  }
}
