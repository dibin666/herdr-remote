import type React from 'react';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, act, fireEvent, within } from '@testing-library/react';
import { TerminalProvider, useTerminal } from '@/context/TerminalContext';
import { AgentInbox } from './AgentInbox';
import { saveSettings } from '@/features/settings/storage';

/**
 * The inbox is where "1 blocked" becomes "*which* agent". Pinned here: the
 * list is closed until asked, rows carry their status and title, and blocked
 * agents sit above the rest.
 */

const Probe: React.FC<{ onReady: (ctx: ReturnType<typeof useTerminal>) => void }> = ({
  onReady,
}) => {
  onReady(useTerminal());
  return null;
};

function mount(props: { compact?: boolean } = {}) {
  let ctx: ReturnType<typeof useTerminal> | undefined;
  render(
    <TerminalProvider>
      <Probe
        onReady={(value) => {
          ctx = value;
        }}
      />
      <AgentInbox {...props} />
    </TerminalProvider>,
  );
  return {
    ctx: () => {
      if (!ctx) throw new Error('TerminalContext never mounted');
      return ctx;
    },
    push: (message: Record<string, unknown>) => {
      act(() => {
        // @ts-expect-error test mock
        ctx?.adapter?.emit('agentStatus', { type: 'agent_status', ...message });
      });
    },
  };
}

const AGENTS = [
  { paneId: 'p3', workspaceId: 'qobuz', agent: 'pi', title: 'cleanup', status: 'idle' },
  {
    paneId: 'p1',
    workspaceId: 'demo',
    agent: 'claude',
    title: 'In src/routes…',
    status: 'blocked',
  },
  { paneId: 'p2', workspaceId: 'web', agent: 'pi', title: 'tests', status: 'working' },
];

describe('agent inbox', () => {
  beforeEach(() => {
    localStorage.clear();
    saveSettings({ language: 'en' });
  });

  it('stays closed until the chip is pressed', () => {
    const inbox = mount();
    inbox.push({ counts: { blocked: 1, working: 1, idle: 1 }, total: 3, agents: AGENTS });

    expect(screen.getByTestId('agent-inbox-trigger')).toBeInTheDocument();
    expect(screen.queryByTestId('agent-inbox-list')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('agent-inbox-trigger'));
    expect(screen.getByTestId('agent-inbox-list')).toBeInTheDocument();
  });

  it('lists every agent with its status and title', () => {
    const inbox = mount();
    inbox.push({ counts: { blocked: 1, working: 1, idle: 1 }, total: 3, agents: AGENTS });
    fireEvent.click(screen.getByTestId('agent-inbox-trigger'));

    const rows = screen.getAllByTestId('agent-inbox-row');
    expect(rows).toHaveLength(3);
    // The host sorts by urgency; the blocked row comes first and is marked.
    expect(rows[0]).toHaveTextContent('demo · claude');
    expect(rows[0]).toHaveTextContent('blocked');
    expect(rows[0]).toHaveTextContent('In src/routes…');
    expect(rows[0].className).toContain('border-tui-warn');
    expect(rows[1]).toHaveTextContent('web · pi');
    expect(rows[2]).toHaveTextContent('qobuz · pi');
    expect(screen.getByTestId('agent-inbox-list')).toHaveTextContent('1 waiting');
  });

  it('highlights the current pane, not another agent with the same name, and follows focus updates', () => {
    const inbox = mount();
    const agents = AGENTS.map((agent) => ({ ...agent, focused: agent.paneId === 'p3' }));
    const report = { counts: { blocked: 1, working: 1, idle: 1 }, total: 3, agents };
    inbox.push({ ...report, focusedPaneId: 'p2' });
    fireEvent.click(screen.getByTestId('agent-inbox-trigger'));

    let rows = screen.getAllByTestId('agent-inbox-row');
    expect(rows[1]).toHaveAttribute('aria-current', 'true');
    expect(rows[1].className).toContain('bg-tui-accent/10');
    expect(rows[1].className).toContain('border-tui-accent');
    expect(within(rows[1]).getByText('web · pi').className).toContain('text-tui-accent');
    expect(rows[2]).not.toHaveAttribute('aria-current');
    expect(rows.filter((row) => row.getAttribute('aria-current') === 'true')).toHaveLength(1);

    inbox.push({ ...report, focusedPaneId: 'p3' });
    rows = screen.getAllByTestId('agent-inbox-row');
    expect(rows[1]).not.toHaveAttribute('aria-current');
    expect(rows[1].className).not.toContain('bg-tui-accent/10');
    expect(rows[2]).toHaveAttribute('aria-current', 'true');
    expect(rows[2].className).toContain('bg-tui-accent/10');
  });

  it('uses legacy focused flags only when no current pane ID is reported', () => {
    const inbox = mount();
    const report = {
      counts: { idle: 1 },
      total: 1,
      agents: [{ ...AGENTS[0], focused: true }],
    };
    inbox.push(report);
    fireEvent.click(screen.getByTestId('agent-inbox-trigger'));
    expect(screen.getByTestId('agent-inbox-row')).toHaveAttribute('aria-current', 'true');

    inbox.push({ ...report, focusedPaneId: 'unlisted-shell-pane' });
    const row = screen.getByTestId('agent-inbox-row');
    expect(row).not.toHaveAttribute('aria-current');
    expect(row.className).not.toContain('bg-tui-accent/10');
  });

  it('retains the warning tone when the current agent is blocked', () => {
    const inbox = mount();
    inbox.push({
      counts: { blocked: 1 },
      total: 1,
      agents: [AGENTS[1]],
      focusedPaneId: 'p1',
    });
    fireEvent.click(screen.getByTestId('agent-inbox-trigger'));

    const row = screen.getByTestId('agent-inbox-row');
    expect(row).toHaveAttribute('aria-current', 'true');
    expect(row.className).toContain('bg-tui-accent/10');
    expect(row.className).toContain('border-tui-warn');
    expect(within(row).getByText('blocked')).toBeInTheDocument();
  });

  it('closes on Escape and on the scrim', () => {
    const inbox = mount();
    inbox.push({ counts: { blocked: 1 }, total: 1, agents: [AGENTS[1]] });
    fireEvent.click(screen.getByTestId('agent-inbox-trigger'));

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByTestId('agent-inbox-list')).not.toBeInTheDocument();
  });
});

describe('agent inbox actions', () => {
  const blockedAgent = AGENTS[1];

  it('keeps Jump at the trailing edge beside the details and blocked controls', () => {
    const inbox = mount();
    act(() => {
      // @ts-expect-error test mock
      inbox.ctx().adapter.emit('controlGranted');
    });
    inbox.push({ counts: { blocked: 1, working: 1, idle: 1 }, total: 3, agents: AGENTS });
    fireEvent.click(screen.getByTestId('agent-inbox-trigger'));

    const rows = screen.getAllByTestId('agent-inbox-row');
    for (const row of rows) {
      const jump = within(row).getByTestId('agent-action-focus');
      const details = row.firstElementChild as HTMLElement;
      expect(row.className).toContain('flex');
      expect(row.className).toContain('items-center');
      expect(details.className).toContain('flex-1');
      expect(details.className).toContain('min-w-0');
      expect(row.lastElementChild).toBe(jump);
      expect(jump.className).toContain('shrink-0');
      expect(details).not.toContainElement(jump);
    }
    const blockedDetails = rows[0].firstElementChild as HTMLElement;
    expect(within(blockedDetails).getByTestId('agent-action-approve')).toBeInTheDocument();
    expect(within(blockedDetails).getByTestId('agent-action-reject')).toBeInTheDocument();
    expect(within(blockedDetails).getByTestId('agent-action-interrupt')).toBeInTheDocument();
  });

  it('sends the canned actions for a blocked agent, and a jump for any other', () => {
    const inbox = mount();
    const sendPaneAction = vi.spyOn(inbox.ctx().adapter!, 'sendPaneAction');
    act(() => {
      // @ts-expect-error test mock
      inbox.ctx().adapter.emit('controlGranted');
    });
    inbox.push({ counts: { blocked: 1, working: 1, idle: 1 }, total: 3, agents: AGENTS });
    fireEvent.click(screen.getByTestId('agent-inbox-trigger'));

    const rows = screen.getAllByTestId('agent-inbox-row');
    // Blocked: approve, reject, interrupt and jump; the rest only jump.
    expect(rows[0].querySelectorAll('button')).toHaveLength(4);
    expect(rows[1].querySelectorAll('button')).toHaveLength(1);
    expect(rows[2].querySelectorAll('button')).toHaveLength(1);

    fireEvent.click(within(rows[0]).getByTestId('agent-action-approve'));
    expect(sendPaneAction).toHaveBeenCalledWith('p1', 'approve');

    // Jump focuses the pane and closes the list.
    fireEvent.click(within(rows[1]).getByTestId('agent-action-focus'));
    expect(sendPaneAction).toHaveBeenCalledWith('p2', 'focus');
    expect(screen.queryByTestId('agent-inbox-list')).not.toBeInTheDocument();
  });

  it('keeps the list read-only for a viewer', () => {
    const inbox = mount();
    // Sessions open as viewer until the lease is granted; granted then the
    // role is pulled back, the buttons disappear again.
    act(() => {
      // @ts-expect-error test mock
      inbox.ctx().adapter.emit('controlGranted');
      // @ts-expect-error test mock
      inbox.ctx().adapter.emit('roleChange', 'viewer');
    });
    inbox.push({ counts: { blocked: 1 }, total: 1, agents: [blockedAgent] });
    fireEvent.click(screen.getByTestId('agent-inbox-trigger'));
    expect(screen.getAllByTestId('agent-inbox-row')[0].querySelectorAll('button')).toHaveLength(0);
  });

  it('keeps the list read-only when the host cannot act on panes', () => {
    const inbox = mount();
    act(() => {
      const adapter = inbox.ctx().adapter;
      // sessionRestarted, with paneActionsSupported = false like an old host.
      // @ts-expect-error test mock
      adapter.emit(
        'sessionRestarted',
        0,
        0,
        null,
        '',
        '',
        'posix',
        false,
        null,
        [],
        false,
        false,
        false,
      );
    });
    inbox.push({ counts: { blocked: 1 }, total: 1, agents: [blockedAgent] });
    fireEvent.click(screen.getByTestId('agent-inbox-trigger'));
    expect(screen.getAllByTestId('agent-inbox-row')[0].querySelectorAll('button')).toHaveLength(0);
  });

  it('offers no buttons for a row the host reported without a pane id', () => {
    const inbox = mount();
    act(() => {
      // @ts-expect-error test mock
      inbox.ctx().adapter.emit('controlGranted');
    });
    inbox.push({
      counts: { blocked: 1 },
      total: 1,
      agents: [{ ...blockedAgent, paneId: null, focused: true }],
      focusedPaneId: null,
    });
    fireEvent.click(screen.getByTestId('agent-inbox-trigger'));
    const row = screen.getByTestId('agent-inbox-row');
    expect(row.querySelectorAll('button')).toHaveLength(0);
    expect(row).not.toHaveAttribute('aria-current');
  });
});

describe('agent inbox quick options and custom reply', () => {
  const MIXED_AGENTS = [
    { paneId: 'p1', workspaceId: 'demo', agent: 'claude', title: 'Choose DB?', status: 'blocked' },
    { paneId: 'p2', workspaceId: 'api', agent: 'codex', title: 'PR ready', status: 'done' },
    { paneId: 'p3', workspaceId: 'web', agent: 'pi', title: 'standby', status: 'idle' },
  ];

  function mountWithReply(
    paneReplySupported: boolean,
    role: 'controller' | 'viewer' = 'controller',
  ) {
    const inbox = mount();
    act(() => {
      // @ts-expect-error test mock
      inbox.ctx().adapter.emit('ready', {
        type: 'ready',
        role,
        paneActionsSupported: true,
        paneReplySupported,
      });
    });
    inbox.push({
      counts: { blocked: 1, done: 1, idle: 1 },
      total: 3,
      agents: MIXED_AGENTS,
    });
    return inbox;
  }

  it('shows quick choices 1/2/3 and inline reply on blocked rows when paneReplySupported is true', () => {
    const inbox = mountWithReply(true);
    const sendPaneAction = vi.spyOn(inbox.ctx().adapter!, 'sendPaneAction');
    fireEvent.click(screen.getByTestId('agent-inbox-trigger'));

    const rows = screen.getAllByTestId('agent-inbox-row');
    const blockedRow = rows[0];
    // Jump still stays at the trailing edge beside the details and controls.
    expect(blockedRow.lastElementChild).toBe(within(blockedRow).getByTestId('agent-action-focus'));

    for (const choice of ['1', '2', '3']) {
      fireEvent.click(within(blockedRow).getByTestId(`agent-quick-choice-${choice}`));
      expect(sendPaneAction).toHaveBeenLastCalledWith('p1', 'reply', {
        text: choice,
        submit: true,
      });
    }
    // Replying keeps the inbox open so multiple agents can be answered in place.
    expect(screen.getByTestId('agent-inbox-list')).toBeInTheDocument();

    const input = within(blockedRow).getByTestId('agent-reply-input') as HTMLInputElement;
    const sendBtn = within(blockedRow).getByTestId('agent-reply-send') as HTMLButtonElement;
    expect(sendBtn).toBeDisabled();

    fireEvent.change(input, { target: { value: '   ' } });
    expect(sendBtn).toBeDisabled();

    fireEvent.change(input, { target: { value: 'use postgres' } });
    expect(sendBtn).not.toBeDisabled();
    fireEvent.submit(within(blockedRow).getByTestId('agent-reply-form'));

    expect(sendPaneAction).toHaveBeenLastCalledWith('p1', 'reply', {
      text: 'use postgres',
      submit: true,
    });
    expect(input.value).toBe('');
    expect(screen.getByTestId('agent-inbox-list')).toBeInTheDocument();
  });

  it('offers a compact Reply toggle on done and idle rows that expands an inline reply input', () => {
    const inbox = mountWithReply(true);
    const sendPaneAction = vi.spyOn(inbox.ctx().adapter!, 'sendPaneAction');
    fireEvent.click(screen.getByTestId('agent-inbox-trigger'));

    const rows = screen.getAllByTestId('agent-inbox-row');
    const doneRow = rows[1];
    const idleRow = rows[2];

    // Non-blocked rows stay uncluttered until Reply is toggled.
    expect(within(doneRow).queryByTestId('agent-reply-input')).not.toBeInTheDocument();
    expect(within(idleRow).queryByTestId('agent-reply-input')).not.toBeInTheDocument();

    fireEvent.click(within(doneRow).getByTestId('agent-reply-toggle'));
    const doneInput = within(doneRow).getByTestId('agent-reply-input') as HTMLInputElement;
    fireEvent.change(doneInput, { target: { value: 'now add docs' } });
    fireEvent.submit(within(doneRow).getByTestId('agent-reply-form'));

    expect(sendPaneAction).toHaveBeenCalledWith('p2', 'reply', {
      text: 'now add docs',
      submit: true,
    });
    // Collapses back to compact state after sending.
    expect(within(doneRow).queryByTestId('agent-reply-input')).not.toBeInTheDocument();

    // Pressing Escape on an expanded empty non-blocked reply input collapses it without closing the inbox.
    fireEvent.click(within(idleRow).getByTestId('agent-reply-toggle'));
    const idleInput = within(idleRow).getByTestId('agent-reply-input');
    fireEvent.keyDown(idleInput, { key: 'Escape' });
    expect(within(idleRow).queryByTestId('agent-reply-input')).not.toBeInTheDocument();
    expect(screen.getByTestId('agent-inbox-list')).toBeInTheDocument();
  });

  it('gates reply controls on paneReplySupported, controller role, and sessionRestarted updates', () => {
    const inbox = mountWithReply(false);
    fireEvent.click(screen.getByTestId('agent-inbox-trigger'));
    expect(screen.queryByTestId('agent-quick-choice-1')).not.toBeInTheDocument();
    expect(screen.queryByTestId('agent-reply-input')).not.toBeInTheDocument();
    expect(screen.queryByTestId('agent-reply-toggle')).not.toBeInTheDocument();

    act(() => {
      const adapter = inbox.ctx().adapter;
      // @ts-expect-error test mock
      adapter?.emit(
        'sessionRestarted',
        80,
        24,
        null,
        'box',
        'linux',
        'posix',
        false,
        '0.4.0',
        [],
        true,
        true,
        true,
        true,
      );
    });
    expect(screen.getByTestId('agent-quick-choice-1')).toBeInTheDocument();
    expect(screen.getByTestId('agent-reply-input')).toBeInTheDocument();

    act(() => {
      // @ts-expect-error test mock
      inbox.ctx().adapter.emit('roleChange', 'viewer');
    });
    expect(screen.queryByTestId('agent-quick-choice-1')).not.toBeInTheDocument();
    expect(screen.queryByTestId('agent-reply-input')).not.toBeInTheDocument();
  });
});
