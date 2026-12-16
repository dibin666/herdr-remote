import { describe, it, expect, beforeEach, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { HostSwitcher } from './HostSwitcher';
import { TerminalProvider, useTerminal } from '@/context/TerminalContext';
import { MobileStatusBar } from '@/features/mobile/MobileStatusBar';
import { SessionStatusLine } from '@/features/status/SessionStatusLine';
import { loadSettings, saveSettings } from '@/features/settings/storage';
import { createConnectionProfile } from './connectionProfiles';

function profile(id: string, name: string, hostId: string) {
  return createConnectionProfile({
    id,
    displayName: name,
    wsUrl: 'wss://relay.example/ws/client',
    token: `${id}-token-123456789`,
    hostId,
    hostname: `${name.toLowerCase()}.example`,
  });
}

describe('HostSwitcher', () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    vi.restoreAllMocks();
  });

  it('shows only browser-saved profiles and switches the active profile', async () => {
    const first = profile('profile-a', 'Office', 'host-a');
    const second = profile('profile-b', 'Home', 'host-b');
    saveSettings({
      profiles: [first, second],
      activeProfileId: first.id,
      wsUrl: first.wsUrl,
      token: first.token,
    });

    const add = vi.fn();
    render(
      <TerminalProvider>
        <HostSwitcher onAddProfile={add} />
      </TerminalProvider>,
    );

    const switcher = screen.getByRole('button', { name: 'Switch Herdr instance' });
    expect(switcher).toHaveTextContent('Office');
    fireEvent.click(switcher);
    expect(screen.getByRole('menu')).toHaveTextContent('Office');
    expect(screen.getByRole('menu')).toHaveTextContent('Home');

    fireEvent.click(screen.getByRole('menuitem', { name: /Home/ }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Switch Herdr instance' })).toHaveTextContent(
        'Home',
      ),
    );
    expect(add).not.toHaveBeenCalled();
  });

  it('fits the desktop status line instead of standing out of it', () => {
    const first = profile('profile-a', 'Office', 'host-a');
    saveSettings({ profiles: [first], activeProfileId: first.id, wsUrl: first.wsUrl });
    render(
      <TerminalProvider>
        <HostSwitcher onAddProfile={() => {}} />
      </TerminalProvider>,
    );

    // A 24px button in the 20px status row made the whole page 3px taller
    // than the window, so focusing a dialog field scrolled the header off.
    const switcher = screen.getByRole('button', { name: 'Switch Herdr instance' });
    expect(switcher.className).not.toContain('min-h-[24px]');
    expect(switcher.className).toContain('h-full');
    expect(switcher.parentElement?.className).toContain('h-full');
  });

  it('opens the add-profile action without exposing tokens', () => {
    const first = profile('profile-a', 'Office', 'host-a');
    saveSettings({
      profiles: [first],
      activeProfileId: first.id,
      wsUrl: first.wsUrl,
      token: first.token,
    });
    const add = vi.fn();
    render(
      <TerminalProvider>
        <HostSwitcher onAddProfile={add} />
      </TerminalProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Switch Herdr instance' }));
    expect(screen.queryByText(first.token)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Add Herdr instance' }));
    expect(add).toHaveBeenCalledTimes(1);
  });

  it('closes on Escape, but Escape in the rename field only leaves the rename', () => {
    const first = profile('profile-a', 'Office', 'host-a');
    saveSettings({
      profiles: [first],
      activeProfileId: first.id,
      wsUrl: first.wsUrl,
      token: first.token,
    });
    render(
      <TerminalProvider>
        <HostSwitcher onAddProfile={() => {}} />
      </TerminalProvider>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Switch Herdr instance' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Rename instance' }));
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Rename instance' }), { key: 'Escape' });
    expect(screen.queryByRole('textbox', { name: 'Rename instance' })).toBeNull();
    expect(screen.getByRole('menu')).toBeInTheDocument();

    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('forgets a removal that was only asked for once when the menu closes', () => {
    const first = profile('profile-a', 'Office', 'host-a');
    saveSettings({
      profiles: [first],
      activeProfileId: first.id,
      wsUrl: first.wsUrl,
      token: first.token,
    });
    render(
      <TerminalProvider>
        <HostSwitcher onAddProfile={() => {}} />
      </TerminalProvider>,
    );

    const switcher = screen.getByRole('button', { name: 'Switch Herdr instance' });
    fireEvent.click(switcher);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Rename instance' }));
    fireEvent.click(screen.getByRole('button', { name: 'Remove locally' }));
    // Armed: one more press would delete the pairing.
    expect(screen.queryByRole('button', { name: 'Remove locally' })).toBeNull();

    fireEvent.click(switcher);
    fireEvent.click(switcher);
    // Reopened, the menu is back to its list — nothing armed behind it.
    expect(screen.queryByRole('textbox', { name: 'Rename instance' })).toBeNull();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Rename instance' }));
    expect(screen.getByRole('button', { name: 'Remove locally' })).toBeInTheDocument();
    expect(loadSettings().profiles).toHaveLength(1);
  });

  it('shows blocked/done badges in the menu and a subtle indicator dot when a background host is blocked', async () => {
    const first = profile('profile-a', 'Office', 'host-a');
    const second = profile('profile-b', 'Home', 'host-b');
    const third = profile('profile-c', 'Lab', 'host-c');
    saveSettings({
      language: 'en',
      profiles: [first, second, third],
      activeProfileId: first.id,
      wsUrl: first.wsUrl,
      token: first.token,
    });

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const auth = new Headers(init?.headers).get('Authorization');
      if (auth === `Bearer ${second.token}`) {
        return new Response(
          JSON.stringify({
            hosts: [
              {
                id: 'host-b',
                status: 'online',
                agentStatus: { counts: { blocked: 2, done: 1 }, total: 3 },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          hosts: [
            {
              id: 'host-c',
              status: 'online',
              agentStatus: { counts: { done: 3 }, total: 3 },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    let ctx: ReturnType<typeof useTerminal> | undefined;
    const Probe = () => {
      ctx = useTerminal();
      return null;
    };

    render(
      <TerminalProvider>
        <Probe />
        <HostSwitcher onAddProfile={() => {}} />
      </TerminalProvider>,
    );

    // Subtle dot appears on trigger because background host Home has 2 blocked agents.
    const dot = await screen.findByTestId('host-switcher-bg-blocked');
    expect(dot).toHaveAttribute('title', '2 blocked agent(s) on other workstation(s)');

    // Active host live status also renders its badge when connected.
    act(() => {
      // @ts-expect-error test mock
      ctx?.adapter?.emit('stateChange', 'connected');
      // @ts-expect-error test mock
      ctx?.adapter?.emit('ready', { type: 'ready', role: 'controller', hostId: 'host-a' });
      // @ts-expect-error test mock
      ctx?.adapter?.emit('agentStatus', {
        type: 'agent_status',
        counts: { done: 1 },
        total: 1,
        agents: [],
      });
    });

    fireEvent.click(screen.getByRole('button', { name: 'Switch Herdr instance' }));
    const officeItem = screen.getByRole('menuitem', { name: /Office/ });
    const homeItem = screen.getByRole('menuitem', { name: /Home/ });
    const labItem = screen.getByRole('menuitem', { name: /Lab/ });

    expect(within(officeItem).getByTestId('host-agent-badge-done')).toHaveTextContent('1');
    expect(within(homeItem).getByTestId('host-agent-badge-blocked')).toHaveTextContent('2');
    expect(within(homeItem).getByTestId('host-agent-badge-done')).toHaveTextContent('1');
    expect(within(labItem).queryByTestId('host-agent-badge-blocked')).not.toBeInTheDocument();
    expect(within(labItem).getByTestId('host-agent-badge-done')).toHaveTextContent('3');
  });

  it('hides the trigger indicator dot when background hosts only have done agents, and works on desktop & mobile status bars', async () => {
    const first = profile('profile-a', 'Office', 'host-a');
    const second = profile('profile-b', 'Home', 'host-b');
    saveSettings({
      language: 'zh',
      profiles: [first, second],
      activeProfileId: first.id,
      wsUrl: first.wsUrl,
      token: first.token,
    });

    const blockedResponse = () =>
      new Response(
        JSON.stringify({
          hosts: [
            {
              id: 'host-b',
              status: 'online',
              agentStatus: { counts: { blocked: 1 }, total: 1 },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );

    const doneOnlyResponse = () =>
      new Response(
        JSON.stringify({
          hosts: [
            {
              id: 'host-b',
              status: 'online',
              agentStatus: { counts: { done: 2 }, total: 2 },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );

    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => doneOnlyResponse());

    const { unmount } = render(
      <TerminalProvider>
        <SessionStatusLine />
      </TerminalProvider>,
    );
    await waitFor(() => expect(fetchSpy).toHaveBeenCalled());
    expect(screen.queryByTestId('host-switcher-bg-blocked')).not.toBeInTheDocument();
    unmount();

    fetchSpy.mockImplementation(async () => blockedResponse());
    render(
      <TerminalProvider>
        <MobileStatusBar onAddProfile={() => {}} onOpenMenu={() => {}} menuOpen={false} />
      </TerminalProvider>,
    );
    const mobileDot = await screen.findByTestId('host-switcher-bg-blocked');
    expect(mobileDot).toHaveAttribute('title', '其他工作站有 1 个智能体待确认');
  });
});
