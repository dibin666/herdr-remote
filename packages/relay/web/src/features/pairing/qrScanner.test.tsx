import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { WS_CLIENT_PATH } from '@protocol/messages';
import { ToastContainer } from '@/app/ToastContainer';
import { TerminalProvider } from '@/context/TerminalContext';
import { loadSettings, saveSettings } from '@/features/settings/storage';
import { AddHostModal } from './AddHostModal';
import { createConnectionProfile } from './connectionProfiles';
import { OnboardingView } from './OnboardingView';
import { parsePairingQrPayload } from './qrPairing';
import { QrScannerModal } from './QrScannerModal';

function createMockStream() {
  const track = { stop: vi.fn() };
  const stream = { getTracks: vi.fn(() => [track]) } as unknown as MediaStream;
  return { stream, track };
}

const originalMediaDevices = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');
const originalBarcodeDetector = Object.getOwnPropertyDescriptor(globalThis, 'BarcodeDetector');
const originalPlay = HTMLMediaElement.prototype.play;

function installCamera(
  getUserMediaImpl: (constraints: MediaStreamConstraints) => Promise<MediaStream>,
) {
  const getUserMedia = vi.fn(getUserMediaImpl);
  Object.defineProperty(navigator, 'mediaDevices', {
    value: { getUserMedia },
    configurable: true,
    writable: true,
  });
  return getUserMedia;
}

function removeCamera() {
  Object.defineProperty(navigator, 'mediaDevices', {
    value: undefined,
    configurable: true,
    writable: true,
  });
}

function installBarcodeDetector(
  detectImpl: (source: unknown) => Promise<Array<{ rawValue?: string }>>,
) {
  const detect = vi.fn(detectImpl);
  const constructedWith: unknown[] = [];

  class MockBarcodeDetector {
    static getSupportedFormats = vi.fn(async () => ['qr_code']);
    constructor(opts?: unknown) {
      constructedWith.push(opts);
    }
    detect = detect;
  }

  Object.defineProperty(globalThis, 'BarcodeDetector', {
    value: MockBarcodeDetector,
    configurable: true,
    writable: true,
  });

  return { detect, constructedWith };
}

function removeBarcodeDetector() {
  delete (globalThis as unknown as { BarcodeDetector?: unknown }).BarcodeDetector;
}

describe('QR pairing parser and scanner integration', () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    saveSettings({ language: 'en' });
    removeCamera();
    removeBarcodeDetector();
    HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
  });

  afterEach(() => {
    if (originalMediaDevices) {
      Object.defineProperty(navigator, 'mediaDevices', originalMediaDevices);
    } else {
      removeCamera();
    }
    if (originalBarcodeDetector) {
      Object.defineProperty(globalThis, 'BarcodeDetector', originalBarcodeDetector);
    } else {
      removeBarcodeDetector();
    }
    HTMLMediaElement.prototype.play = originalPlay;
  });

  it('parses same-origin, cross-origin and bare pairing QR payloads while ignoring tokens and bad schemes', () => {
    expect(
      parsePairingQrPayload('https://relay.example/?pairCode=7x9k2a', 'https://relay.example'),
    ).toEqual({ pairCode: '7X9K2A' });

    expect(
      parsePairingQrPayload(
        'http://192.168.1.20:8787/herdr/?pairCode=ab12cd&token=attacker-secret',
        'https://home.example',
      ),
    ).toEqual({
      pairCode: 'AB12CD',
      suggestedWsUrl: 'ws://192.168.1.20:8787/herdr/ws/client',
    });

    expect(parsePairingQrPayload('ab12cd')).toEqual({ pairCode: 'AB12CD' });
    expect(parsePairingQrPayload('javascript:alert(1)?pairCode=AB12CD')).toBeNull();
    expect(parsePairingQrPayload('https://example.com/no-code')).toBeNull();
  });

  it('shows clear fallbacks when BarcodeDetector is unsupported or camera permission is denied', async () => {
    const getUserMedia = installCamera(async () => createMockStream().stream);
    const first = render(
      <TerminalProvider>
        <QrScannerModal isOpen onClose={vi.fn()} onScan={vi.fn()} />
      </TerminalProvider>,
    );
    expect(await screen.findByText(/BarcodeDetector unavailable/i)).toBeInTheDocument();
    expect(getUserMedia).not.toHaveBeenCalled();
    first.unmount();

    installBarcodeDetector(async () => []);
    installCamera(async () => {
      throw new DOMException('Permission denied', 'NotAllowedError');
    });
    render(
      <TerminalProvider>
        <QrScannerModal isOpen onClose={vi.fn()} onScan={vi.fn()} />
      </TerminalProvider>,
    );
    expect(await screen.findByText(/Camera access was denied/i)).toBeInTheDocument();
  });

  it('streams rear camera via video.srcObject, retries invalid QR, scans code, and stops tracks on cleanup', async () => {
    const { stream, track } = createMockStream();
    const getUserMedia = installCamera(async () => stream);
    let attempt = 0;
    const { constructedWith } = installBarcodeDetector(async () => {
      attempt += 1;
      if (attempt === 1) return [{ rawValue: 'https://example.com/unrelated' }];
      return [{ rawValue: `${window.location.origin}/?pairCode=QR42XY` }];
    });
    const onScan = vi.fn();
    const onClose = vi.fn();

    render(
      <TerminalProvider>
        <QrScannerModal isOpen onClose={onClose} onScan={onScan} />
      </TerminalProvider>,
    );

    expect(await screen.findByText(/does not contain a Herdr pairing code/i)).toBeInTheDocument();
    const video = screen.getByTestId('qr-scanner-video') as HTMLVideoElement;
    expect(video.srcObject).toBe(stream);
    expect(video.getAttribute('src')).toBeNull();

    await waitFor(() => expect(onScan).toHaveBeenCalledWith({ pairCode: 'QR42XY' }));
    expect(constructedWith).toEqual([{ formats: ['qr_code'] }]);
    expect(getUserMedia).toHaveBeenCalledWith({ video: { facingMode: 'environment' } });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(track.stop).toHaveBeenCalledTimes(1);

    // Late-resolved getUserMedia after unmount also stops tracks cleanly.
    let resolveLate: ((s: MediaStream) => void) | null = null;
    installBarcodeDetector(async () => []);
    installCamera(
      () =>
        new Promise<MediaStream>((resolve) => {
          resolveLate = resolve;
        }),
    );
    const lateModal = render(
      <TerminalProvider>
        <QrScannerModal isOpen onClose={vi.fn()} onScan={vi.fn()} />
      </TerminalProvider>,
    );
    await waitFor(() => expect(resolveLate).not.toBeNull());
    lateModal.unmount();
    const late = createMockStream();
    await act(async () => {
      resolveLate?.(late.stream);
      await Promise.resolve();
    });
    expect(late.track.stop).toHaveBeenCalledTimes(1);
  });

  it('hides Scan QR without camera and fills pairCode on same-relay scan in AddHostModal', async () => {
    const hidden = render(
      <TerminalProvider>
        <AddHostModal isOpen onClose={vi.fn()} />
      </TerminalProvider>,
    );
    expect(screen.queryByTestId('add-host-scan-qr-btn')).toBeNull();
    hidden.unmount();

    const own = createConnectionProfile({
      id: 'profile-own',
      wsUrl: WS_CLIENT_PATH,
      token: 'home-device-token-123456',
      hostId: 'host-home',
    });
    saveSettings({
      language: 'en',
      profiles: [own],
      activeProfileId: own.id,
      wsUrl: own.wsUrl,
      token: own.token,
    });

    const { stream, track } = createMockStream();
    installCamera(async () => stream);
    installBarcodeDetector(async () => [
      { rawValue: `${window.location.origin}/?pairCode=SAME77` },
    ]);

    render(
      <TerminalProvider>
        <AddHostModal isOpen onClose={vi.fn()} />
        <ToastContainer />
      </TerminalProvider>,
    );

    fireEvent.click(screen.getByTestId('add-host-scan-qr-btn'));
    await waitFor(() => expect(screen.getByLabelText(/Pairing Code/)).toHaveValue('SAME77'));
    expect(track.stop).toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Pair & Connect' }));
    const added = loadSettings().profiles.find((p) => p.id !== own.id);
    expect(added).toMatchObject({ pairCode: 'SAME77', wsUrl: WS_CLIENT_PATH, token: '' });
  });

  it('auto-fills only pairCode on cross-relay QR in AddHostModal until user confirms wsUrl', async () => {
    const own = createConnectionProfile({
      id: 'profile-own',
      wsUrl: WS_CLIENT_PATH,
      token: 'home-device-token-123456',
      hostId: 'host-home',
    });
    saveSettings({
      language: 'en',
      profiles: [own],
      activeProfileId: own.id,
      wsUrl: own.wsUrl,
      token: own.token,
    });

    const { stream } = createMockStream();
    installCamera(async () => stream);
    installBarcodeDetector(async () => [
      { rawValue: 'https://office-relay.example/?pairCode=OFF123&token=attacker-token' },
    ]);

    render(
      <TerminalProvider>
        <AddHostModal isOpen onClose={vi.fn()} />
        <ToastContainer />
      </TerminalProvider>,
    );

    fireEvent.click(screen.getByRole('button', { name: /Advanced/ }));
    fireEvent.change(screen.getByLabelText(/Access Token/), { target: { value: 'manual-secret' } });

    fireEvent.click(screen.getByTestId('add-host-scan-qr-btn'));
    await waitFor(() => expect(screen.getByLabelText(/Pairing Code/)).toHaveValue('OFF123'));

    // Security invariant: wsUrl stays unchanged until explicitly confirmed.
    expect(screen.getByLabelText(/Relay WebSocket/)).toHaveValue(WS_CLIENT_PATH);
    expect(screen.getByText(/wss:\/\/office-relay\.example\/ws\/client/)).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('confirm-qr-relay-btn'));
    expect(screen.getByLabelText(/Relay WebSocket/)).toHaveValue(
      'wss://office-relay.example/ws/client',
    );
    expect(screen.getByLabelText(/Access Token/)).toHaveValue('');

    fireEvent.click(screen.getByRole('button', { name: 'Pair & Connect' }));
    const saved = loadSettings();
    expect(saved.profiles.find((p) => p.id === own.id)?.token).toBe(own.token);
    expect(saved.profiles.find((p) => p.id !== own.id)).toMatchObject({
      pairCode: 'OFF123',
      wsUrl: 'wss://office-relay.example/ws/client',
      token: '',
    });
  });

  it('integrates Scan QR into OnboardingView with cross-relay confirmation', async () => {
    const { stream } = createMockStream();
    installCamera(async () => stream);
    installBarcodeDetector(async () => [
      { rawValue: 'https://remote-work.example/?pairCode=OB4567' },
    ]);

    render(
      <TerminalProvider>
        <OnboardingView />
        <ToastContainer />
      </TerminalProvider>,
    );

    fireEvent.click(screen.getByTestId('onboarding-scan-qr-btn'));
    await waitFor(() =>
      expect(screen.getByLabelText(/6-character Pairing Code/i)).toHaveValue('OB4567'),
    );
    expect(loadSettings().wsUrl).toBe(WS_CLIENT_PATH);

    fireEvent.click(screen.getByTestId('onboarding-confirm-qr-relay-btn'));
    expect(screen.getByLabelText(/Relay WebSocket Endpoint/i)).toHaveValue(
      'wss://remote-work.example/ws/client',
    );
  });
});
