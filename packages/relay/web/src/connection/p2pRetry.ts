// Fatal-aware exponential backoff retry controller and `window` `online` hook
// for background WebRTC P2P negotiation.

import { P2P_RETRY_INITIAL_MS, P2P_RETRY_MAX_MS } from '@protocol/p2p';

export interface P2pRetryCallbacks {
  canAttempt(): boolean;
  onTriggerRetry(): void;
}

export class P2pRetryController {
  private fatalBlocked = false;
  private retryAttempts = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private requestCooldownTimer: ReturnType<typeof setTimeout> | null = null;
  private requestPending = false;
  private onlineInstalled = false;
  private readonly onWindowOnline = (): void => {
    this.handleOnline();
  };

  constructor(private readonly callbacks: P2pRetryCallbacks) {}

  public isFatalBlocked(): boolean {
    return this.fatalBlocked;
  }

  public setFatalBlocked(blocked: boolean): void {
    this.fatalBlocked = blocked;
    if (blocked) this.clearBackoffTimer();
  }

  public setOnlineListening(enabled: boolean): void {
    if (typeof window === 'undefined' || this.onlineInstalled === enabled) return;
    if (enabled) window.addEventListener('online', this.onWindowOnline);
    else window.removeEventListener('online', this.onWindowOnline);
    this.onlineInstalled = enabled;
  }

  public canAutoRetry(): boolean {
    return this.callbacks.canAttempt() && !this.fatalBlocked;
  }

  /** Clear cooldown after relay responds with `p2p_retry_ready` or session resets. */
  public clearPendingRequest(): void {
    if (this.requestCooldownTimer) clearTimeout(this.requestCooldownTimer);
    this.requestCooldownTimer = null;
    this.requestPending = false;
  }

  /** Request a fresh retry immediately; manual/online triggers clear fatal holds. */
  public requestNow(manual: boolean): void {
    const allowed = manual ? this.callbacks.canAttempt() : this.canAutoRetry();
    if (!allowed || this.requestPending) return;
    this.clearBackoffTimer();
    if (manual) this.fatalBlocked = false;
    this.requestPending = true;
    this.requestCooldownTimer = setTimeout(() => {
      this.requestCooldownTimer = null;
      this.requestPending = false;
    }, P2P_RETRY_INITIAL_MS);
    this.callbacks.onTriggerRetry();
  }

  public handleOnline(): void {
    this.requestNow(true);
  }

  public scheduleBackoff(): void {
    if (this.retryTimer || this.fatalBlocked) return;
    const delay = Math.min(
      P2P_RETRY_MAX_MS,
      Math.floor(P2P_RETRY_INITIAL_MS * 2 ** this.retryAttempts),
    );
    this.retryAttempts += 1;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.requestNow(false);
    }, delay);
  }

  public onDirectConnected(): void {
    this.clearBackoffTimer();
    this.clearPendingRequest();
    this.retryAttempts = 0;
    this.fatalBlocked = false;
  }

  public resetAttempts(): void {
    this.retryAttempts = 0;
    this.fatalBlocked = false;
    this.clearPendingRequest();
  }

  public clearBackoffTimer(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }

  public stop(resetCounters: boolean): void {
    this.clearBackoffTimer();
    this.clearPendingRequest();
    this.setOnlineListening(false);
    if (resetCounters) {
      this.retryAttempts = 0;
      this.fatalBlocked = false;
    }
  }
}
