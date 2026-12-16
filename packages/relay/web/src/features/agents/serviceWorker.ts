// Service Worker registration and notification helpers.
//
// Mobile browsers (notably Android Chrome and iOS PWA) forbid `new Notification()`
// from a page and require `ServiceWorkerRegistration.showNotification()` instead.

const SERVICE_WORKER_URL = '/sw.js';

export function isServiceWorkerSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    window.isSecureContext &&
    typeof navigator !== 'undefined' &&
    'serviceWorker' in navigator
  );
}

/** Register `/sw.js` in secure contexts; returns `null` when unsupported or blocked. */
export async function registerServiceWorker(): Promise<ServiceWorkerRegistration | null> {
  if (!isServiceWorkerSupported()) return null;
  try {
    return await navigator.serviceWorker.register(SERVICE_WORKER_URL, { scope: '/' });
  } catch {
    // Registration can fail in private browsing or when the host serves plain HTTP.
    return null;
  }
}

/** Return the active Service Worker registration if one is registered for this origin. */
export async function getServiceWorkerRegistration(): Promise<ServiceWorkerRegistration | null> {
  if (!isServiceWorkerSupported()) return null;
  try {
    if (typeof navigator.serviceWorker.getRegistration === 'function') {
      const existing = await navigator.serviceWorker.getRegistration();
      if (existing) return existing;
    }
    if (navigator.serviceWorker.controller && navigator.serviceWorker.ready) {
      return await navigator.serviceWorker.ready;
    }
  } catch {
    // Service worker lookup can reject in restricted contexts; callers fall back.
  }
  return null;
}

/**
 * Show a system notification, preferring the active Service Worker registration
 * and falling back to the window `Notification` constructor.
 */
export async function showAgentNotification(
  title: string,
  options: NotificationOptions,
): Promise<boolean> {
  if (isServiceWorkerSupported()) {
    try {
      const registration = await getServiceWorkerRegistration();
      if (registration && typeof registration.showNotification === 'function') {
        await registration.showNotification(title, options);
        return true;
      }
    } catch {
      // Fall back to direct Notification construction when SW delivery fails.
    }
  }
  if (typeof Notification !== 'undefined') {
    try {
      new Notification(title, options);
      return true;
    } catch {
      // Some mobile browsers only allow notifications from a service worker.
    }
  }
  return false;
}
