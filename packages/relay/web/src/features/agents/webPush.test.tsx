import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ToastContainer } from '@/app/ToastContainer';
import { TerminalProvider } from '@/context/TerminalContext';
import { GeneralTab } from '@/features/settings/GeneralTab';
import { saveSettings } from '@/features/settings/storage';
import { urlBase64ToUint8Array } from './useWebPush';

// Valid 65-byte base64url P-256 uncompressed public key fixture.
const SAMPLE_VAPID_KEY =
  'BNUlH5SxiUu-iwCX5TBc4CItZnEyd722Ib5mq7JTsnz_Z8r6ELv1xIqA-JljLoM7Erl_3X0dIFZqZweqRVt8oxY';

function installPushEnvironment({
  permission = 'granted' as NotificationPermission,
  requestPermissionResult = 'granted' as NotificationPermission,
  initialSubscription = null as PushSubscription | null,
} = {}) {
  const prevSecure = Object.getOwnPropertyDescriptor(window, 'isSecureContext');
  const prevPushManager = Object.getOwnPropertyDescriptor(window, 'PushManager');
  const prevNotification = Object.getOwnPropertyDescriptor(window, 'Notification');
  const prevSw = Object.getOwnPropertyDescriptor(navigator, 'serviceWorker');

  let currentSubscription = initialSubscription;
  const unsubscribe = vi.fn(async () => {
    currentSubscription = null;
    return true;
  });
  const subscribe = vi.fn(async (_options?: PushSubscriptionOptionsInit) => {
    currentSubscription = {
      endpoint: 'https://fcm.googleapis.com/fcm/send/test-sub-1',
      expirationTime: null,
      options: { userVisibleOnly: true, applicationServerKey: null },
      getKey: () => null,
      toJSON: () => ({
        endpoint: 'https://fcm.googleapis.com/fcm/send/test-sub-1',
        keys: {
          p256dh: SAMPLE_VAPID_KEY,
          auth: 'AAAAAAAAAAAAAAAAAAAAAA',
        },
      }),
      unsubscribe,
    } as unknown as PushSubscription;
    return currentSubscription;
  });
  const getSubscription = vi.fn(async () => currentSubscription);
  const registration = {
    pushManager: {
      getSubscription,
      subscribe,
    },
    showNotification: vi.fn(async () => undefined),
  };

  const notificationMock = Object.assign(vi.fn(), {
    permission,
    requestPermission: vi.fn(async () => requestPermissionResult),
  });

  Object.defineProperty(window, 'isSecureContext', { value: true, configurable: true });
  Object.defineProperty(window, 'PushManager', {
    value: function PushManager() {},
    configurable: true,
  });
  Object.defineProperty(window, 'Notification', { value: notificationMock, configurable: true });
  Object.defineProperty(navigator, 'serviceWorker', {
    value: {
      getRegistration: vi.fn(async () => registration),
      register: vi.fn(async () => registration),
    },
    configurable: true,
  });

  const restore = () => {
    if (prevSecure) Object.defineProperty(window, 'isSecureContext', prevSecure);
    if (prevPushManager) Object.defineProperty(window, 'PushManager', prevPushManager);
    else delete (window as unknown as Record<string, unknown>).PushManager;
    if (prevNotification) Object.defineProperty(window, 'Notification', prevNotification);
    else delete (window as unknown as Record<string, unknown>).Notification;
    if (prevSw) Object.defineProperty(navigator, 'serviceWorker', prevSw);
    else delete (navigator as unknown as Record<string, unknown>).serviceWorker;
  };

  return { registration, subscribe, unsubscribe, getSubscription, notificationMock, restore };
}

describe('Web Push settings UI', () => {
  const originalFetch = global.fetch;
  let restoreEnv: (() => void) | null = null;

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
  });

  afterEach(() => {
    restoreEnv?.();
    restoreEnv = null;
    global.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('decodes a base64url VAPID public key into a 65-byte Uint8Array', () => {
    const bytes = urlBase64ToUint8Array(SAMPLE_VAPID_KEY);
    expect(bytes).toBeInstanceOf(Uint8Array);
    expect(bytes.length).toBe(65);
    expect(bytes[0]).toBe(0x04);
  });

  it('hides the Push notifications row when PushManager or secure context is unavailable', () => {
    saveSettings({ language: 'en', token: 'device-token-abc' });
    render(
      <TerminalProvider>
        <GeneralTab />
      </TerminalProvider>,
    );
    expect(screen.queryByLabelText('Push notifications')).toBeNull();
  });

  it('subscribes via /api/push/vapid-key + PushManager.subscribe + POST /api/push/subscribe and unsubscribes cleanly', async () => {
    const env = installPushEnvironment({
      permission: 'default',
      requestPermissionResult: 'granted',
    });
    restoreEnv = env.restore;
    saveSettings({ language: 'en', token: 'device-token-123', wsUrl: '/ws/client' });

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method || 'GET';
      if (url === '/api/push/vapid-key' && method === 'GET') {
        return new Response(
          JSON.stringify({ ok: true, enabled: true, publicKey: SAMPLE_VAPID_KEY }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === '/api/push/subscribe' && method === 'POST') {
        return new Response(JSON.stringify({ ok: true, subscribed: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url === '/api/push/subscribe' && method === 'DELETE') {
        return new Response(JSON.stringify({ ok: true, subscribed: false }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ ok: false }), { status: 404 });
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    render(
      <TerminalProvider>
        <GeneralTab />
        <ToastContainer />
      </TerminalProvider>,
    );

    const toggle = (await screen.findByLabelText('Push notifications')) as HTMLInputElement;
    expect(toggle.checked).toBe(false);

    // Wait for initial VAPID key discovery.
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/push/vapid-key',
        expect.objectContaining({
          headers: expect.objectContaining({ Authorization: 'Bearer device-token-123' }),
        }),
      );
    });

    // Enable push notifications.
    fireEvent.click(toggle);
    await waitFor(() => {
      expect(toggle.checked).toBe(true);
    });

    expect(env.notificationMock.requestPermission).toHaveBeenCalledTimes(1);
    expect(env.subscribe).toHaveBeenCalledTimes(1);
    const subscribeCall = env.subscribe.mock.calls[0]?.[0];
    expect(subscribeCall?.userVisibleOnly).toBe(true);
    expect(subscribeCall?.applicationServerKey).toBeInstanceOf(Uint8Array);
    expect((subscribeCall?.applicationServerKey as Uint8Array | undefined)?.length).toBe(65);

    const postCall = fetchMock.mock.calls.find(
      ([url, init]) => url === '/api/push/subscribe' && init?.method === 'POST',
    );
    expect(postCall).toBeDefined();
    const sentBody = JSON.parse(String(postCall?.[1]?.body));
    expect(sentBody).toEqual({
      endpoint: 'https://fcm.googleapis.com/fcm/send/test-sub-1',
      keys: {
        p256dh: SAMPLE_VAPID_KEY,
        auth: 'AAAAAAAAAAAAAAAAAAAAAA',
      },
    });

    // Disable push notifications -> DELETE /api/push/subscribe + browser unsubscribe.
    fireEvent.click(toggle);
    await waitFor(() => {
      expect(toggle.checked).toBe(false);
    });
    expect(
      fetchMock.mock.calls.some(
        ([url, init]) => url === '/api/push/subscribe' && init?.method === 'DELETE',
      ),
    ).toBe(true);
    expect(env.unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('disables the toggle and explains why when the relay reports push disabled', async () => {
    const env = installPushEnvironment();
    restoreEnv = env.restore;
    saveSettings({ language: 'en', token: 'device-token-123', wsUrl: '/ws/client' });

    global.fetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ ok: true, enabled: false, publicKey: null }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    ) as unknown as typeof fetch;

    render(
      <TerminalProvider>
        <GeneralTab />
      </TerminalProvider>,
    );

    const toggle = (await screen.findByLabelText('Push notifications')) as HTMLInputElement;
    await waitFor(() => {
      expect(toggle.disabled).toBe(true);
    });
    expect(
      screen.getByText('Push notifications are not enabled on this relay'),
    ).toBeInTheDocument();
  });

  it('rolls back browser subscription and shows an error toast when POST /api/push/subscribe fails', async () => {
    const env = installPushEnvironment({ permission: 'granted' });
    restoreEnv = env.restore;
    saveSettings({ language: 'en', token: 'device-token-123', wsUrl: '/ws/client' });

    global.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/push/vapid-key') {
        return new Response(
          JSON.stringify({ ok: true, enabled: true, publicKey: SAMPLE_VAPID_KEY }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === '/api/push/subscribe' && init?.method === 'POST') {
        return new Response(JSON.stringify({ ok: false, code: 'invalid_subscription' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ ok: false }), { status: 404 });
    }) as unknown as typeof fetch;

    render(
      <TerminalProvider>
        <GeneralTab />
        <ToastContainer />
      </TerminalProvider>,
    );

    const toggle = (await screen.findByLabelText('Push notifications')) as HTMLInputElement;
    await waitFor(() => {
      expect(toggle.disabled).toBe(false);
    });

    fireEvent.click(toggle);
    await waitFor(() => {
      expect(env.unsubscribe).toHaveBeenCalledTimes(1);
    });
    expect(toggle.checked).toBe(false);
    expect(
      screen.getByText('Could not update push notification subscription.'),
    ).toBeInTheDocument();
  });
});
