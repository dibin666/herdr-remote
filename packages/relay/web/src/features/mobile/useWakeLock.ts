import { useEffect, useState } from 'react';

interface ScreenWakeLockSentinel {
  readonly released?: boolean;
  release: () => Promise<void>;
  addEventListener?: (type: 'release', listener: () => void) => void;
  removeEventListener?: (type: 'release', listener: () => void) => void;
}

interface ScreenWakeLockApi {
  request: (type: 'screen') => Promise<ScreenWakeLockSentinel>;
}

function getWakeLockApi(): ScreenWakeLockApi | null {
  if (typeof navigator === 'undefined' || !('wakeLock' in navigator)) return null;
  const wakeLock = (navigator as Navigator & { wakeLock?: ScreenWakeLockApi }).wakeLock;
  return wakeLock && typeof wakeLock.request === 'function' ? wakeLock : null;
}

export function isWakeLockSupported(): boolean {
  return getWakeLockApi() !== null;
}

export interface WakeLockState {
  supported: boolean;
  active: boolean;
}

/**
 * Holds a Screen Wake Lock while `enabled` and the document is visible.
 *
 * Browsers drop screen wake locks when a tab or standalone PWA moves to the
 * background, so this hook listens to `visibilitychange` and re-acquires the
 * lock automatically upon returning to the foreground.
 */
export function useWakeLock(enabled: boolean): WakeLockState {
  const supported = isWakeLockSupported();
  const [active, setActive] = useState(false);

  useEffect(() => {
    const wakeLock = getWakeLockApi();
    if (!enabled || !wakeLock || typeof document === 'undefined') {
      setActive(false);
      return;
    }

    let cancelled = false;
    let acquiring = false;
    let sentinel: ScreenWakeLockSentinel | null = null;

    const handleRelease = () => {
      sentinel = null;
      if (!cancelled) setActive(false);
    };

    const releaseSentinel = (target: ScreenWakeLockSentinel | null) => {
      if (!target) return;
      target.removeEventListener?.('release', handleRelease);
      void target.release().catch(() => {
        // The browser may have already released the sentinel on hide or sleep.
      });
    };

    const acquire = async () => {
      if (cancelled || acquiring || document.visibilityState !== 'visible') return;
      if (sentinel && !sentinel.released) return;
      acquiring = true;
      try {
        const next = await wakeLock.request('screen');
        if (cancelled || document.visibilityState !== 'visible') {
          releaseSentinel(next);
          return;
        }
        sentinel = next;
        next.addEventListener?.('release', handleRelease);
        setActive(true);
      } catch {
        // Browsers may reject wake lock requests (e.g., low battery or denied policy).
        if (!cancelled) setActive(false);
      } finally {
        acquiring = false;
      }
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        void acquire();
      } else if (sentinel) {
        const current = sentinel;
        sentinel = null;
        releaseSentinel(current);
        setActive(false);
      }
    };

    void acquire();
    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      const current = sentinel;
      sentinel = null;
      releaseSentinel(current);
      setActive(false);
    };
  }, [enabled]);

  return { supported, active };
}
