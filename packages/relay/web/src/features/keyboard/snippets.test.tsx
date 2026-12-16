import { useEffect } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { TerminalProvider, useConnection } from '@/context/TerminalContext';
import { createConnectionProfile } from '@/features/pairing/connectionProfiles';
import { SettingsModal } from '@/features/settings/SettingsModal';
import { loadSettings, saveSettings } from '@/features/settings/storage';
import type { MockWebSocket } from '@/test/setup';
import { KeyToolbar } from './KeyToolbar';
import { formatSnippetPayload, sanitizeSnippets, type UserSnippet } from './snippets';
import { ToolsMenu } from './ToolsMenu';

const webSocketInstances = (globalThis as unknown as { __webSocketInstances: MockWebSocket[] })
  .__webSocketInstances;

function AutoConnect() {
  const { connect } = useConnection();
  useEffect(() => {
    connect();
  }, [connect]);
  return null;
}

function openControllerSession() {
  const socket = webSocketInstances[webSocketInstances.length - 1];
  act(() => {
    socket.simulateOpen();
    socket.simulateMessage(
      JSON.stringify({
        type: 'ready',
        role: 'controller',
        controllerId: 'client-me',
        hostId: 'host-1',
        clientId: 'client-me',
      }),
    );
  });
  return socket;
}

function decodedSentText(socket: MockWebSocket, fromIndex: number): string[] {
  const decoder = new TextDecoder();
  return socket.sent
    .slice(fromIndex)
    .filter((frame): frame is Uint8Array => typeof frame !== 'string')
    .map((bytes) => decoder.decode(bytes));
}

describe('Custom Snippets / Prompt Macros', () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    webSocketInstances.length = 0;
  });

  it('formats payloads, sanitizes input, and isolates snippets per Herdr instance', () => {
    expect(formatSnippetPayload({ text: '/compact', submit: true })).toBe('/compact\r');
    expect(formatSnippetPayload({ text: 'git commit -m "', submit: false })).toBe(
      'git commit -m "',
    );

    const cleaned = sanitizeSnippets([
      { id: 'a', label: 'Compact', text: '/compact', submit: true },
      { id: 'a', label: '', text: 'git status', submit: false },
      { id: 'bad', label: 'Empty', text: '', submit: true },
    ]);
    expect(cleaned).toHaveLength(2);
    expect(cleaned[1].id).not.toBe('a');
    expect(cleaned[1]).toMatchObject({ label: 'git status', submit: false });

    const office = createConnectionProfile({
      id: 'office',
      displayName: 'Office',
      wsUrl: '/ws/client',
      token: 'office-token-123456',
    });
    const home = createConnectionProfile({
      id: 'home',
      displayName: 'Home',
      wsUrl: '/ws/client',
      token: 'home-token-123456',
    });
    saveSettings({
      profiles: [office, home],
      activeProfileId: office.id,
      wsUrl: office.wsUrl,
      token: office.token,
      snippets: [{ id: 's1', label: 'Compact', text: '/compact', submit: true }],
    });
    saveSettings({ activeProfileId: home.id, wsUrl: home.wsUrl, token: home.token });
    expect(loadSettings().snippets).toEqual([]);
    saveSettings({ activeProfileId: office.id, wsUrl: office.wsUrl, token: office.token });
    expect(loadSettings().snippets[0].text).toBe('/compact');
  });

  it('supports full CRUD and coding-agent presets in SettingsModal Snippets tab', () => {
    saveSettings({ language: 'en' });
    render(
      <TerminalProvider>
        <SettingsModal isOpen onClose={() => {}} initialTab="snippets" />
      </TerminalProvider>,
    );

    // Quick-add presets
    fireEvent.click(screen.getByTestId('snippet-preset-preset-compact'));
    fireEvent.click(screen.getByTestId('snippet-preset-preset-git-status'));
    expect(loadSettings().snippets.map((s) => s.text)).toEqual(['/compact', 'git status']);
    expect(screen.getByTestId('snippet-preset-preset-compact')).toBeDisabled();

    // Add custom snippet with Auto-Enter off
    fireEvent.change(screen.getByTestId('snippet-new-label'), { target: { value: 'Commit' } });
    fireEvent.change(screen.getByTestId('snippet-new-text'), {
      target: { value: 'git commit -m "' },
    });
    fireEvent.click(screen.getByRole('checkbox', { name: 'Auto-Enter' }));
    fireEvent.click(screen.getByTestId('snippet-add-submit'));

    // Reorder up & down
    fireEvent.click(screen.getByRole('button', { name: 'Move Up Commit' }));
    fireEvent.click(screen.getByRole('button', { name: 'Move Down /compact' }));
    expect(loadSettings().snippets.map((s) => s.label)).toEqual([
      'Commit',
      '/compact',
      'git status',
    ]);

    // Edit label, text, and Auto-Enter toggle
    const commitId = loadSettings().snippets[0].id;
    fireEvent.click(screen.getByRole('button', { name: 'Edit Commit' }));
    const editForm = screen.getByTestId(`snippet-edit-form-${commitId}`);
    fireEvent.change(within(editForm).getByLabelText('Label'), { target: { value: 'Status' } });
    fireEvent.change(within(editForm).getByLabelText('Text / Command'), {
      target: { value: 'git status -sb' },
    });
    fireEvent.click(within(editForm).getByRole('checkbox', { name: 'Auto-Enter' }));
    fireEvent.click(within(editForm).getByRole('button', { name: 'Save' }));
    expect(loadSettings().snippets[0]).toMatchObject({
      label: 'Status',
      text: 'git status -sb',
      submit: true,
    });

    // Delete snippet
    fireEvent.click(screen.getByRole('button', { name: 'Delete snippet /compact' }));
    expect(loadSettings().snippets.map((s) => s.label)).toEqual(['Status', 'git status']);
  });

  it('sends snippets from KeyToolbar drawer and desktop ToolsMenu, and blocks viewer mode', async () => {
    const sampleSnippets: UserSnippet[] = [
      { id: 'snip-compact', label: '/compact', text: '/compact', submit: true },
      { id: 'snip-prefix', label: 'Fix test', text: 'Fix failing test: ', submit: false },
    ];
    saveSettings({
      language: 'en',
      toolbarVisible: true,
      token: 'token-snippets-send',
      snippets: sampleSnippets,
    });
    const onManage = vi.fn();

    const first = render(
      <TerminalProvider>
        <AutoConnect />
        <KeyToolbar onManageSnippets={onManage} />
        <ToolsMenu onOpenSnippetsSettings={onManage} />
      </TerminalProvider>,
    );
    const socket = openControllerSession();

    // KeyToolbar Snippets drawer
    fireEvent.click(screen.getByRole('button', { name: /Snippets/i }));
    const drawer = screen.getByTestId('snippets-drawer');
    const before = socket.sent.length;
    await act(async () => {
      fireEvent.click(within(drawer).getByTestId('snippet-chip-snip-compact'));
    });
    await act(async () => {
      fireEvent.click(within(drawer).getByTestId('snippet-chip-snip-prefix'));
    });
    expect(decodedSentText(socket, before)).toEqual(['/compact\r', 'Fix failing test: ']);

    // Desktop ToolsMenu Snippets
    fireEvent.click(screen.getByTestId('tools-menu-trigger'));
    fireEvent.click(screen.getByTestId('tools-snippets-toggle'));
    const beforeTools = socket.sent.length;
    await act(async () => {
      fireEvent.click(screen.getByTestId('tools-snippet-snip-compact'));
    });
    expect(decodedSentText(socket, beforeTools)).toEqual(['/compact\r']);

    fireEvent.click(within(drawer).getByTestId('snippets-drawer-manage'));
    expect(onManage).toHaveBeenCalledTimes(1);
    first.unmount();

    // Observer (viewer) mode blocks sending
    saveSettings({
      language: 'en',
      toolbarVisible: true,
      observerMode: true,
      token: 'token-snippets-viewer',
      snippets: sampleSnippets,
    });
    render(
      <TerminalProvider>
        <AutoConnect />
        <KeyToolbar />
      </TerminalProvider>,
    );
    const viewerSocket = openControllerSession();
    const beforeViewer = viewerSocket.sent.length;
    fireEvent.click(screen.getByRole('button', { name: /Snippets/i }));
    await act(async () => {
      fireEvent.click(screen.getByTestId('snippet-chip-snip-compact'));
    });
    expect(decodedSentText(viewerSocket, beforeViewer)).toEqual([]);
  });
});
