import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { createConnectionProfile } from './connectionProfiles';
import { MULTI_HOST_AGENT_POLL_MS, useMultiHostAgents } from './useMultiHostAgents';

function makeProfile(
  id: string,
  hostId: string,
  token = `${id}-token`,
  wsUrl = 'wss://relay.example/ws/client',
) {
  return createConnectionProfile({
    id,
    displayName: id,
    wsUrl,
    token,
    pairCode: token ? undefined : 'ABC123',
    hostId,
  });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('useMultiHostAgents', () => {
  let visibilityState: DocumentVisibilityState = 'visible';

  beforeEach(() => {
    vi.useFakeTimers();
    visibilityState = 'visible';
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => visibilityState,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('does not poll when only one profile has a device token', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const profiles = [makeProfile('p1', 'host-1'), makeProfile('p2', 'host-2', '')];

    const { result } = renderHook(() => useMultiHostAgents(profiles, 'p1'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(MULTI_HOST_AGENT_POLL_MS * 2);
    });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(result.current.byProfileId).toEqual({});
    expect(result.current.backgroundBlockedCount).toBe(0);
  });

  it('polls only non-active profiles every 20s and aggregates blocked counts', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const headers = new Headers(init?.headers);
      const auth = headers.get('Authorization');
      if (auth === 'Bearer p2-token') {
        return jsonResponse({
          hosts: [
            {
              id: 'host-2',
              status: 'online',
              agentStatus: { counts: { blocked: 2, done: 1 }, total: 3 },
            },
          ],
        });
      }
      if (auth === 'Bearer p3-token') {
        return jsonResponse({
          hosts: [
            {
              id: 'host-3',
              status: 'busy',
              agentStatus: { counts: { blocked: 1, working: 2 }, total: 3 },
            },
          ],
        });
      }
      throw new Error(`unexpected fetch: ${String(input)}`);
    });

    const profiles = [
      makeProfile('p1', 'host-1'),
      makeProfile('p2', 'host-2'),
      makeProfile('p3', 'host-3', 'p3-token', 'wss://other.example/ws/client'),
    ];

    const { result } = renderHook(() => useMultiHostAgents(profiles, 'p1'));
    await act(async () => {
      await Promise.resolve();
    });

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(fetchSpy.mock.calls[0][0]).toBe('https://relay.example/api/status');
    expect(fetchSpy.mock.calls[1][0]).toBe('https://other.example/api/status');
    expect(result.current.byProfileId).toEqual({
      p2: { counts: { blocked: 2, done: 1 }, total: 3 },
      p3: { counts: { blocked: 1, working: 2 }, total: 3 },
    });
    expect(result.current.backgroundBlockedCount).toBe(3);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(MULTI_HOST_AGENT_POLL_MS);
    });
    expect(fetchSpy).toHaveBeenCalledTimes(4);
  });

  it('pauses polling while document is hidden and resumes when visible again', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse({
        hosts: [{ id: 'host-2', status: 'online', agentStatus: { counts: { done: 1 }, total: 1 } }],
      }),
    );

    const profiles = [makeProfile('p1', 'host-1'), makeProfile('p2', 'host-2')];
    renderHook(() => useMultiHostAgents(profiles, 'p1'));
    await act(async () => {
      await Promise.resolve();
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    visibilityState = 'hidden';
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(MULTI_HOST_AGENT_POLL_MS * 3);
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    visibilityState = 'visible';
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await Promise.resolve();
    });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('gracefully ignores offline, CORS, and 401 errors without breaking healthy profiles', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const auth = new Headers(init?.headers).get('Authorization');
      if (auth === 'Bearer p2-token') return jsonResponse({ ok: false }, 401);
      if (auth === 'Bearer p3-token') throw new TypeError('Failed to fetch');
      return jsonResponse({
        hosts: [
          { id: 'host-4', status: 'online', agentStatus: { counts: { blocked: 1 }, total: 1 } },
        ],
      });
    });

    const profiles = [
      makeProfile('p1', 'host-1'),
      makeProfile('p2', 'host-2'),
      makeProfile('p3', 'host-3'),
      makeProfile('p4', 'host-4'),
    ];
    const { result } = renderHook(() => useMultiHostAgents(profiles, 'p1'));
    await act(async () => {
      await Promise.resolve();
    });

    expect(result.current.byProfileId).toEqual({
      p4: { counts: { blocked: 1 }, total: 1 },
    });
    expect(result.current.backgroundBlockedCount).toBe(1);
  });

  it('prunes the newly active profile and polls the previous one after switching', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const auth = new Headers(init?.headers).get('Authorization');
      if (auth === 'Bearer p2-token') {
        return jsonResponse({
          hosts: [
            { id: 'host-2', status: 'online', agentStatus: { counts: { blocked: 2 }, total: 2 } },
          ],
        });
      }
      return jsonResponse({
        hosts: [{ id: 'host-1', status: 'online', agentStatus: { counts: { done: 1 }, total: 1 } }],
      });
    });

    const profiles = [makeProfile('p1', 'host-1'), makeProfile('p2', 'host-2')];
    const { result, rerender } = renderHook(
      ({ activeId }) => useMultiHostAgents(profiles, activeId),
      { initialProps: { activeId: 'p1' } },
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(result.current.byProfileId.p2).toEqual({ counts: { blocked: 2 }, total: 2 });
    expect(result.current.backgroundBlockedCount).toBe(2);

    rerender({ activeId: 'p2' });
    await act(async () => {
      await Promise.resolve();
    });
    expect(result.current.byProfileId.p2).toBeUndefined();
    expect(result.current.byProfileId.p1).toEqual({ counts: { done: 1 }, total: 1 });
    expect(result.current.backgroundBlockedCount).toBe(0);
  });
});
