import { useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import {
  decodeE2eePsk,
  decodeE2eePublicKey,
  deriveE2eePskId,
  deriveE2eeSession,
  encodeBase64Url,
  generateE2eeKeyPair,
  generateE2eePsk,
  generateE2eeSalt,
} from '@protocol/e2ee';
import { App } from '@/app/App';
import { TerminalProvider, useConnection } from '@/context/TerminalContext';
import { MobileControlSheet } from '@/features/mobile/MobileControlSheet';
import { loadSettings, saveSettings } from '@/features/settings/storage';
import type { MockWebSocket } from '@/test/setup';
import { SessionStatusLine } from './SessionStatusLine';

function latestSocket(): MockWebSocket {
  const list = (globalThis as unknown as { __webSocketInstances: MockWebSocket[] })
    .__webSocketInstances;
  return list[list.length - 1];
}

async function flushAsync(turns = 8): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

function ConnectOnMount() {
  const { connect } = useConnection();
  useEffect(() => {
    connect();
  }, [connect]);
  return null;
}

describe('E2EE URL fragment handling and WebUI indicators', () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    const list = (globalThis as unknown as { __webSocketInstances: MockWebSocket[] })
      .__webSocketInstances;
    list.length = 0;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('extracts #e2ee= from URL hash, strips it immediately, preserves it across pairing, and sends only pskId', async () => {
    const psk = generateE2eePsk();
    const pskId = await deriveE2eePskId(decodeE2eePsk(psk)!);
    const replaceStateSpy = vi.spyOn(window.history, 'replaceState');

    const originalLocation = window.location;
    delete (window as unknown as { location: unknown }).location;
    window.location = new URL(
      `http://localhost:5173/?pairCode=E2EE99#e2ee=${psk}`,
    ) as unknown as Location;

    render(<App />);

    // Both pairCode and #e2ee= are stripped from the URL bar immediately.
    expect(replaceStateSpy).toHaveBeenCalledWith({}, '', '/');
    expect(loadSettings().pairCode).toBe('E2EE99');
    expect(loadSettings().e2eeKey).toBe(psk);

    // Pairing socket receives `paired`, saves token + keeps e2eeKey, then reconnects.
    const pairWs = latestSocket();
    act(() => {
      pairWs.simulateOpen();
      pairWs.simulateMessage(
        JSON.stringify({
          type: 'paired',
          token: 'device-tok-e2ee',
          deviceId: 'dev-e2ee',
          hostId: 'host-bound',
          expiresAt: Date.now() + 60_000,
        }),
      );
    });

    expect(loadSettings().token).toBe('device-tok-e2ee');
    expect(loadSettings().e2eeKey).toBe(psk);

    // Reconnected session sends `pskId` (never raw PSK) in `e2ee_ack`.
    const liveWs = latestSocket();
    const hostKeys = await generateE2eeKeyPair();
    const salt = generateE2eeSalt();
    await act(async () => {
      liveWs.simulateOpen();
      liveWs.simulateMessage(
        JSON.stringify({
          type: 'ready',
          role: 'controller',
          hostId: 'host-bound',
          clientId: 'client-bound',
          relayMode: 'remote',
          e2eeSupported: true,
        }),
      );
      liveWs.simulateMessage(
        JSON.stringify({
          type: 'e2ee_init',
          publicKey: hostKeys.publicKeyBase64Url,
          salt: encodeBase64Url(salt),
        }),
      );
      await flushAsync();
    });

    const ackStr = liveWs.sent.find(
      (item): item is string => typeof item === 'string' && JSON.parse(item).type === 'e2ee_ack',
    );
    expect(ackStr).toBeDefined();
    expect(ackStr).not.toContain(psk);
    const ack = JSON.parse(ackStr as string) as { pskId?: string };
    expect(ack.pskId).toBe(pskId);

    window.location = originalLocation;
  });

  it('displays E2EE lock indicator and 6-char fingerprint in TransportBadge and MobileControlSheet (EN & ZH)', async () => {
    const psk = generateE2eePsk();
    saveSettings({ language: 'en', token: 'tok-ui', wsUrl: '/ws/client', e2eeKey: psk });
    render(
      <TerminalProvider>
        <ConnectOnMount />
        <SessionStatusLine />
        <MobileControlSheet
          onClose={() => {}}
          onOpenSettings={() => {}}
          onOpenPaste={() => {}}
          onOpenFiles={() => {}}
        />
      </TerminalProvider>,
    );

    const ws = latestSocket();
    const hostKeys = await generateE2eeKeyPair();
    const salt = generateE2eeSalt();

    await act(async () => {
      ws.simulateOpen();
      ws.simulateMessage(
        JSON.stringify({
          type: 'ready',
          role: 'controller',
          hostId: 'workstation',
          clientId: 'client-ui',
          relayMode: 'remote',
          e2eeSupported: true,
          p2p: {
            enabled: true,
            sessionId: 'p2p_e2ee_1',
            attemptId: 'att_e2ee_1',
            token: 'tok_e2ee_0123456789abcd',
            iceServers: [{ urls: 'stun:stun.example.com:3478' }],
            strategy: 'standard',
            relayFirst: true,
          },
        }),
      );
      ws.simulateMessage(
        JSON.stringify({
          type: 'e2ee_init',
          publicKey: hostKeys.publicKeyBase64Url,
          salt: encodeBase64Url(salt),
        }),
      );
      await flushAsync();
    });

    const ackStr = ws.sent.find(
      (item): item is string => typeof item === 'string' && JSON.parse(item).type === 'e2ee_ack',
    );
    const ack = JSON.parse(ackStr as string) as { publicKey: string };
    const hostSession = await deriveE2eeSession({
      role: 'host',
      localKeyPair: hostKeys.keyPair,
      localPublicKey: hostKeys.publicKeyBytes,
      remotePublicKey: decodeE2eePublicKey(ack.publicKey)!,
      salt,
      psk: decodeE2eePsk(psk),
    });

    // Simulate P2P fallback to relay -> TransportBadge shows "Relay (E2EE)" + lock + fingerprint tooltip.
    await act(async () => {
      ws.simulateMessage(
        JSON.stringify({
          type: 'p2p_state',
          mode: 'relay',
          fallbackReason: 'timeout',
        }),
      );
    });

    const badges = screen.getAllByTestId('transport-mode-badge');
    expect(badges[0].getAttribute('data-e2ee')).toBe('active');
    expect(badges[0].getAttribute('data-e2ee-fingerprint')).toBe(hostSession.fingerprint);
    expect(badges[0].textContent).toContain('Relay (E2EE)');
    expect(badges[0].getAttribute('title')).toContain(hostSession.fingerprint);
    expect(badges[0].getAttribute('title')).toContain('Key verified');
    expect(screen.getAllByTestId('e2ee-lock-indicator').length).toBeGreaterThan(0);

    // MobileControlSheet connection details displays E2EE verification row.
    fireEvent.click(screen.getByText('Connection details'));
    const mobileRow = screen.getByTestId('mobile-e2ee-details');
    expect(mobileRow.textContent).toContain(hostSession.fingerprint);
    expect(mobileRow.textContent).toContain('🔒');

    // Switching language to Chinese shows "中转 (端到端加密)" and localized tooltip/details.
    fireEvent.click(screen.getByLabelText('Interface language'));
    const zhBadges = screen.getAllByTestId('transport-mode-badge');
    expect(zhBadges[0].textContent).toContain('中转 (端到端加密)');
    expect(zhBadges[0].getAttribute('title')).toContain(hostSession.fingerprint);
    expect(screen.getByTestId('mobile-e2ee-details').textContent).toContain('端到端加密');
  });
});
