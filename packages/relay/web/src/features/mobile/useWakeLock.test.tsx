import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { App } from '@/app/App';
import { TerminalProvider } from '@/context/TerminalContext';
import { GeneralTab } from '@/features/settings/GeneralTab';
import { getDefaultSettings, loadSettings, saveSettings } from '@/features/settings/storage';
import { createConnectionProfile } from '@/features/pairing/connectionProfiles';
import type { MockTerminalInstance } from '@/test/setup';
import { isWakeLockSupported, useWakeLock } from './useWakeLock';

const xtermInstances = (globalThis as unknown as { __xtermInstances: MockTerminalInstance[] })
  .__xtermInstances;

interface MockWakeLockSentinel {
  released: boolean;
  release: ReturnType<typeof vi.fn>;
  addEventListener: ReturnType<typeof vi.fn>;
  removeEventListener: ReturnType<typeof vi.fn>;
  emitRelease: () => void;
}

function createMockSentinel(): MockWakeLockSentinel {
  const listeners = new Set<() => void>();
  const sentinel: MockWakeLockSentinel = {
    released: false,
    release: vi.fn(async () => {
      sentinel.released = true;
    }),
    addEventListener: vi.fn((type: string, cb: () => void) => {
      if (type === 'release') listeners.add(cb);
    }),
    removeEventListener: vi.fn((type: string, cb: () => void) => {
      if (type === 'release') listeners.delete(cb);
    }),
    emitRelease: () => {
      sentinel.released = true;
      for (const cb of [...listeners]) cb();
    },
  };
  return sentinel;
}

const originalWakeLockDescriptor = Object.getOwnPropertyDescriptor(navigator, 'wakeLock');
const originalVisibilityDescriptor = Object.getOwnPropertyDescriptor(document, 'visibilityState');
const originalMatchMedia = window.matchMedia;
const originalWidth = window.innerWidth;
const originalHeight = window.innerHeight;

function setVisibilityState(state: DocumentVisibilityState) {
  Object.defineProperty(document, 'visibilityState', { value: state, configurable: true });
}

function installWakeLockMock(requestImpl: (type: 'screen') => Promise<MockWakeLockSentinel>) {
  const request = vi.fn(requestImpl);
  Object.defineProperty(navigator, 'wakeLock', {
    value: { request },
    configurable: true,
    writable: true,
  });
  return request;
}

function removeWakeLockApi() {
  delete (navigator as unknown as { wakeLock?: unknown }).wakeLock;
}

describe('useWakeLock and keepScreenAwake', () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    xtermInstances.length = 0;
    setVisibilityState('visible');
    removeWakeLockApi();
  });

  afterEach(() => {
    if (originalWakeLockDescriptor) {
      Object.defineProperty(navigator, 'wakeLock', originalWakeLockDescriptor);
    } else {
      removeWakeLockApi();
    }
    if (originalVisibilityDescriptor) {
      Object.defineProperty(document, 'visibilityState', originalVisibilityDescriptor);
    } else {
      setVisibilityState('visible');
    }
    Object.defineProperty(window, 'innerWidth', {
      value: originalWidth,
      writable: true,
      configurable: true,
    });
    Object.defineProperty(window, 'innerHeight', {
      value: originalHeight,
      writable: true,
      configurable: true,
    });
    window.matchMedia = originalMatchMedia;
  });

  it('defaults keepScreenAwake to false and persists it across profiles', () => {
    expect(getDefaultSettings().keepScreenAwake).toBe(false);
    const office = createConnectionProfile({
      id: 'profile-office',
      wsUrl: '/ws/client',
      token: 'office-token-123456',
      hostId: 'host-office',
    });
    const home = createConnectionProfile({
      id: 'profile-home',
      wsUrl: '/ws/client',
      token: 'home-token-123456',
      hostId: 'host-home',
    });

    saveSettings({
      profiles: [office, home],
      activeProfileId: office.id,
      wsUrl: office.wsUrl,
      token: office.token,
      keepScreenAwake: true,
    });
    saveSettings({ activeProfileId: home.id, wsUrl: home.wsUrl, token: home.token });
    expect(loadSettings().keepScreenAwake).toBe(true);
  });

  it('handles unsupported browsers and rejected wake lock requests gracefully', async () => {
    expect(isWakeLockSupported()).toBe(false);
    const unsupported = renderHook(() => useWakeLock(true));
    expect(unsupported.result.current).toEqual({ supported: false, active: false });
    unsupported.unmount();

    const request = installWakeLockMock(async () => {
      throw new DOMException('Low battery', 'NotAllowedError');
    });
    const rejected = renderHook(() => useWakeLock(true));
    await waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    expect(rejected.result.current).toEqual({ supported: true, active: false });
    rejected.unmount();
  });

  it('acquires wake lock on enable, releases on disable/unmount, and cleans up late-resolved locks', async () => {
    const first = createMockSentinel();
    const late = createMockSentinel();
    let resolveSecond: ((s: MockWakeLockSentinel) => void) | null = null;
    let calls = 0;
    const request = installWakeLockMock(() => {
      calls += 1;
      if (calls === 1) return Promise.resolve(first);
      return new Promise<MockWakeLockSentinel>((resolve) => {
        resolveSecond = resolve;
      });
    });

    const { result, rerender, unmount } = renderHook(
      ({ enabled }: { enabled: boolean }) => useWakeLock(enabled),
      { initialProps: { enabled: false } },
    );
    expect(request).not.toHaveBeenCalled();

    rerender({ enabled: true });
    await waitFor(() => expect(result.current.active).toBe(true));
    expect(request).toHaveBeenCalledWith('screen');

    rerender({ enabled: false });
    await waitFor(() => expect(result.current.active).toBe(false));
    expect(first.release).toHaveBeenCalledTimes(1);

    rerender({ enabled: true });
    await waitFor(() => expect(resolveSecond).not.toBeNull());
    unmount();
    await act(async () => {
      resolveSecond?.(late);
      await Promise.resolve();
    });
    expect(late.release).toHaveBeenCalledTimes(1);
  });

  it('re-acquires wake lock on visibilitychange after background release', async () => {
    const first = createMockSentinel();
    const second = createMockSentinel();
    const queue = [first, second];
    const request = installWakeLockMock(async () => queue.shift()!);

    const { result } = renderHook(() => useWakeLock(true));
    await waitFor(() => expect(result.current.active).toBe(true));

    act(() => {
      setVisibilityState('hidden');
      first.emitRelease();
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(result.current.active).toBe(false);

    act(() => {
      setVisibilityState('visible');
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await waitFor(() => expect(result.current.active).toBe(true));
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('surfaces the toggle in GeneralTab (when supported) and live status in MobileControlSheet', async () => {
    saveSettings({ language: 'en' });
    const hidden = render(
      <TerminalProvider>
        <GeneralTab />
      </TerminalProvider>,
    );
    expect(screen.queryByRole('checkbox', { name: 'Keep screen awake' })).toBeNull();
    hidden.unmount();

    const sentinel = createMockSentinel();
    installWakeLockMock(async () => sentinel);

    const shown = render(
      <TerminalProvider>
        <GeneralTab />
      </TerminalProvider>,
    );
    const checkbox = screen.getByRole('checkbox', { name: 'Keep screen awake' });
    expect(checkbox).not.toBeChecked();
    fireEvent.click(checkbox);
    expect(loadSettings().keepScreenAwake).toBe(true);
    shown.unmount();

    // MobileControlSheet displays live Active status when wake lock is held.
    Object.defineProperty(window, 'innerWidth', { value: 390, writable: true, configurable: true });
    Object.defineProperty(window, 'innerHeight', {
      value: 780,
      writable: true,
      configurable: true,
    });
    window.matchMedia = ((query: string) => ({
      matches: /pointer:\s*coarse|hover:\s*none/.test(query),
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia;
    window.history.pushState({}, '', '/');
    saveSettings({ token: 'wake-lock-mobile-token', language: 'en', keepScreenAwake: false });

    render(<App />);
    await waitFor(() => expect(xtermInstances.length).toBe(1));

    fireEvent.click(screen.getByTestId('mobile-chrome-trigger'));
    const row = within(screen.getByTestId('mobile-control-sheet')).getByTestId(
      'mobile-wake-lock-toggle',
    );
    expect(within(row).getByTestId('mobile-wake-lock-status')).toHaveTextContent('Off');

    fireEvent.click(row);
    await waitFor(() =>
      expect(within(row).getByTestId('mobile-wake-lock-status')).toHaveTextContent('Active'),
    );

    fireEvent.click(row);
    await waitFor(() =>
      expect(within(row).getByTestId('mobile-wake-lock-status')).toHaveTextContent('Off'),
    );
    expect(sentinel.release).toHaveBeenCalled();
  });
});
