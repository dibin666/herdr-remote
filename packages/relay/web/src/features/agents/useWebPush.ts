import { useCallback, useEffect, useState } from 'react';
import type {
  PushSubscribeRequest,
  PushSubscriptionResponse,
  PushVapidKeyResponse,
} from '@protocol/http';
import { useSettings, useToasts } from '@/context/TerminalContext';
import { relayEndpoint } from '@/features/admin/relayApi';
import {
  getServiceWorkerRegistration,
  isServiceWorkerSupported,
  registerServiceWorker,
} from './serviceWorker';

/** Whether the browser supports Web Push notifications in this context. */
function isWebPushSupported(): boolean {
  return (
    isServiceWorkerSupported() &&
    typeof window !== 'undefined' &&
    'PushManager' in window &&
    'Notification' in window
  );
}

/** Decode a base64url VAPID public key into the byte buffer PushManager expects. */
export function urlBase64ToUint8Array(base64Url: string): Uint8Array<ArrayBuffer> {
  const padding = '='.repeat((4 - (base64Url.length % 4)) % 4);
  const base64 = (base64Url + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = window.atob(base64);
  const output = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i += 1) {
    output[i] = raw.charCodeAt(i);
  }
  return output;
}

function arrayBufferToBase64Url(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return window.btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function extractSubscriptionBody(subscription: PushSubscription): PushSubscribeRequest | null {
  const json = typeof subscription.toJSON === 'function' ? subscription.toJSON() : undefined;
  const endpoint = json?.endpoint || subscription.endpoint;
  let p256dh = json?.keys?.p256dh;
  let auth = json?.keys?.auth;
  if (!p256dh && typeof subscription.getKey === 'function') {
    const raw = subscription.getKey('p256dh');
    if (raw) p256dh = arrayBufferToBase64Url(raw);
  }
  if (!auth && typeof subscription.getKey === 'function') {
    const raw = subscription.getKey('auth');
    if (raw) auth = arrayBufferToBase64Url(raw);
  }
  if (!endpoint || !p256dh || !auth) return null;
  return { endpoint, keys: { p256dh, auth } };
}

function subscriptionKeyMatches(subscription: PushSubscription, expectedKey: string): boolean {
  const existingKey = subscription.options?.applicationServerKey;
  if (!existingKey) return true;
  return arrayBufferToBase64Url(existingKey) === expectedKey;
}

export interface WebPushState {
  supported: boolean;
  subscribed: boolean;
  busy: boolean;
  /** `null` until `/api/push/vapid-key` answers; `false` when disabled on the relay. */
  relayEnabled: boolean | null;
  setEnabled: (enabled: boolean) => Promise<void>;
}

/** Manage this device's VAPID Web Push subscription against the active relay. */
export function useWebPush(): WebPushState {
  const { settings, t } = useSettings();
  const { addToast } = useToasts();
  const supported = isWebPushSupported();
  const [subscribed, setSubscribed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [relayEnabled, setRelayEnabled] = useState<boolean | null>(null);
  const [vapidPublicKey, setVapidPublicKey] = useState<string | null>(null);

  useEffect(() => {
    if (!supported) return undefined;
    let cancelled = false;

    const inspectBrowser = async () => {
      try {
        const registration = await getServiceWorkerRegistration();
        const existing = await registration?.pushManager?.getSubscription();
        if (!cancelled) setSubscribed(Boolean(existing));
      } catch {
        // Inspection failures leave the switch off; the user can retry manually.
        if (!cancelled) setSubscribed(false);
      }
    };

    const inspectRelay = async () => {
      if (!settings.token) {
        setRelayEnabled(null);
        setVapidPublicKey(null);
        return;
      }
      try {
        const response = await fetch(relayEndpoint(settings.wsUrl, '/api/push/vapid-key'), {
          headers: {
            Accept: 'application/json',
            Authorization: `Bearer ${settings.token}`,
          },
        });
        if (cancelled) return;
        if (!response.ok) {
          if (response.status === 404 || response.status === 503) {
            setRelayEnabled(false);
            setVapidPublicKey(null);
          }
          return;
        }
        const data = (await response.json()) as Partial<PushVapidKeyResponse>;
        const enabled = Boolean(
          data.enabled && typeof data.publicKey === 'string' && data.publicKey,
        );
        setRelayEnabled(enabled);
        setVapidPublicKey(enabled && data.publicKey ? data.publicKey : null);
      } catch {
        // Relay unreachable right now; keep unknown so a later toggle can retry.
      }
    };

    void inspectBrowser();
    void inspectRelay();
    return () => {
      cancelled = true;
    };
  }, [supported, settings.wsUrl, settings.token]);

  const setEnabled = useCallback(
    async (next: boolean) => {
      if (!supported || busy) return;
      if (!settings.token) {
        addToast('warning', t('settings.agentAlertPushFailed'));
        return;
      }
      setBusy(true);
      try {
        if (!next) {
          try {
            await fetch(relayEndpoint(settings.wsUrl, '/api/push/subscribe'), {
              method: 'DELETE',
              headers: {
                Accept: 'application/json',
                Authorization: `Bearer ${settings.token}`,
              },
            });
          } catch {
            // Still unsubscribe locally even if the relay is temporarily unreachable.
          }
          try {
            const registration = await getServiceWorkerRegistration();
            const existing = await registration?.pushManager?.getSubscription();
            if (existing) await existing.unsubscribe();
          } catch {
            // Best-effort browser unsubscribe; server record was already removed.
          }
          setSubscribed(false);
          return;
        }

        if (Notification.permission !== 'granted') {
          const permission = await Notification.requestPermission();
          if (permission !== 'granted') {
            addToast('warning', t('settings.agentAlertNotifyDenied'));
            return;
          }
        }

        let publicKey = vapidPublicKey;
        if (!publicKey) {
          const keyRes = await fetch(relayEndpoint(settings.wsUrl, '/api/push/vapid-key'), {
            headers: {
              Accept: 'application/json',
              Authorization: `Bearer ${settings.token}`,
            },
          });
          if (!keyRes.ok) {
            setRelayEnabled(false);
            addToast('warning', t('settings.agentAlertPushUnavailable'));
            return;
          }
          const keyData = (await keyRes.json()) as Partial<PushVapidKeyResponse>;
          if (!keyData.enabled || !keyData.publicKey) {
            setRelayEnabled(false);
            setVapidPublicKey(null);
            addToast('warning', t('settings.agentAlertPushUnavailable'));
            return;
          }
          publicKey = keyData.publicKey;
          setRelayEnabled(true);
          setVapidPublicKey(publicKey);
        }

        const registration =
          (await getServiceWorkerRegistration()) ?? (await registerServiceWorker());
        if (!registration?.pushManager) {
          addToast('error', t('settings.agentAlertPushFailed'));
          return;
        }

        let subscription = await registration.pushManager.getSubscription();
        if (subscription && !subscriptionKeyMatches(subscription, publicKey)) {
          await subscription.unsubscribe();
          subscription = null;
        }
        if (!subscription) {
          subscription = await registration.pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey: urlBase64ToUint8Array(publicKey),
          });
        }

        const body = extractSubscriptionBody(subscription);
        if (!body) {
          addToast('error', t('settings.agentAlertPushFailed'));
          return;
        }

        const saveRes = await fetch(relayEndpoint(settings.wsUrl, '/api/push/subscribe'), {
          method: 'POST',
          headers: {
            Accept: 'application/json',
            'Content-Type': 'application/json',
            Authorization: `Bearer ${settings.token}`,
          },
          body: JSON.stringify(body),
        });
        if (!saveRes.ok) {
          try {
            await subscription.unsubscribe();
          } catch {
            // Keep UI consistent even if rolling back the browser subscription fails.
          }
          setSubscribed(false);
          addToast('error', t('settings.agentAlertPushFailed'));
          return;
        }
        const saved = (await saveRes.json()) as Partial<PushSubscriptionResponse>;
        setSubscribed(saved.subscribed !== false);
      } catch {
        addToast('error', t('settings.agentAlertPushFailed'));
      } finally {
        setBusy(false);
      }
    },
    [supported, busy, settings.token, settings.wsUrl, vapidPublicKey, addToast, t],
  );

  return { supported, subscribed, busy, relayEnabled, setEnabled };
}
