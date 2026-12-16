import type React from 'react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { App } from '@/app/App';
import { ToastContainer } from '@/app/ToastContainer';
import { TerminalProvider, useTerminal } from '@/context/TerminalContext';
import { saveSettings } from '@/features/settings/storage';
import type { MockTerminalInstance, MockWebSocket } from '@/test/setup';
import { DRAFT_MAX_HEIGHT_PX, DraftInputBar } from './DraftInputBar';

const xtermInstances = (globalThis as unknown as { __xtermInstances: MockTerminalInstance[] })
  .__xtermInstances;
const webSocketInstances = (globalThis as unknown as { __webSocketInstances: MockWebSocket[] })
  .__webSocketInstances;

const originalMatchMedia = window.matchMedia;
const originalWidth = window.innerWidth;
const originalHeight = window.innerHeight;

function setPhoneViewport() {
  Object.defineProperty(window, 'innerWidth', { value: 390, writable: true, configurable: true });
  Object.defineProperty(window, 'innerHeight', { value: 780, writable: true, configurable: true });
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
}

describe('DraftInputBar', () => {
  let ctx: ReturnType<typeof useTerminal> | undefined;

  const Probe: React.FC = () => {
    ctx = useTerminal();
    return null;
  };

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    xtermInstances.length = 0;
    webSocketInstances.length = 0;
    ctx = undefined;
    saveSettings({ language: 'en' });
  });

  afterEach(() => {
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

  function renderStandalone({ observerMode = false }: { observerMode?: boolean } = {}) {
    saveSettings({ language: 'en', observerMode });
    const onClose = vi.fn();

    const Harness: React.FC = () => {
      const [value, setValue] = useState('');
      return (
        <TerminalProvider>
          <Probe />
          <DraftInputBar value={value} onChange={setValue} onClose={onClose} />
          <ToastContainer />
        </TerminalProvider>
      );
    };

    render(<Harness />);
    if (!ctx?.adapter) throw new Error('Terminal adapter did not initialize');
    act(() => {
      // @ts-expect-error test event
      ctx?.adapter?.emit('controlGranted');
    });
    return { sendInput: vi.spyOn(ctx.adapter, 'sendInput'), onClose };
  }

  it('sends multiline text via sendKey (with optional trailing Enter), clears, and handles Clear/Escape', () => {
    const { sendInput, onClose } = renderStandalone();
    const textarea = screen.getByTestId('draft-input-textarea');
    const sendBtn = screen.getByTestId('draft-send-btn');

    expect(sendBtn).toBeDisabled();
    fireEvent.change(textarea, { target: { value: '你好世界\n第二行' } });
    fireEvent.click(sendBtn);

    expect(sendInput).toHaveBeenCalledWith(new TextEncoder().encode('你好世界\n第二行'));
    expect(textarea).toHaveValue('');

    // Enable optional trailing Enter.
    fireEvent.click(screen.getByTestId('draft-append-enter-btn'));
    fireEvent.change(textarea, { target: { value: 'git status' } });
    fireEvent.click(sendBtn);
    expect(sendInput).toHaveBeenLastCalledWith(new TextEncoder().encode('git status\r'));

    // Clear button and Escape handling (ignoring Ctrl+Escape).
    fireEvent.change(textarea, { target: { value: 'temp' } });
    fireEvent.click(screen.getByTestId('draft-clear-btn'));
    expect(textarea).toHaveValue('');
    fireEvent.keyDown(textarea, { key: 'Escape', ctrlKey: true });
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.keyDown(textarea, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('guards IME composition, allows Shift+Enter newlines, and toggles Enter-to-send vs newline mode', () => {
    const { sendInput } = renderStandalone();
    const textarea = screen.getByTestId('draft-input-textarea');

    fireEvent.compositionStart(textarea);
    fireEvent.change(textarea, { target: { value: 'nihao' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(sendInput).not.toHaveBeenCalled();

    fireEvent.change(textarea, { target: { value: '你好' } });
    fireEvent.compositionEnd(textarea);
    fireEvent.keyDown(textarea, { key: 'Enter', keyCode: 229 });
    expect(sendInput).not.toHaveBeenCalled();

    // Shift+Enter inserts a newline instead of sending.
    fireEvent.keyDown(textarea, { key: 'Enter', shiftKey: true });
    expect(sendInput).not.toHaveBeenCalled();

    // Plain Enter sends once composition has ended.
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(sendInput).toHaveBeenCalledWith(new TextEncoder().encode('你好'));

    // Toggle to Enter-inserts-newline mode; Ctrl+Enter still sends.
    fireEvent.click(screen.getByTestId('draft-enter-mode-btn'));
    fireEvent.change(textarea, { target: { value: 'line 1' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(sendInput).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(textarea, { key: 'Enter', ctrlKey: true });
    expect(sendInput).toHaveBeenLastCalledWith(new TextEncoder().encode('line 1'));
  });

  it('respects observerMode by calling warnViewerMode without sending or clearing the draft', () => {
    const { sendInput } = renderStandalone({ observerMode: true });
    const textarea = screen.getByTestId('draft-input-textarea');

    fireEvent.change(textarea, { target: { value: 'keep unsent draft' } });
    fireEvent.click(screen.getByTestId('draft-send-btn'));

    expect(sendInput).not.toHaveBeenCalled();
    expect(textarea).toHaveValue('keep unsent draft');
    expect(
      screen.getByText('This window is in viewer mode. Switch to Full control to type.'),
    ).toBeInTheDocument();
  });

  it('auto-grows up to 4 lines and caps height with scrollable overflow beyond it', () => {
    renderStandalone();
    const textarea = screen.getByTestId('draft-input-textarea') as HTMLTextAreaElement;

    Object.defineProperty(textarea, 'scrollHeight', { value: 60, configurable: true });
    fireEvent.change(textarea, { target: { value: 'a\nb' } });
    expect(textarea.style.height).toBe('60px');
    expect(textarea.style.overflowY).toBe('hidden');

    Object.defineProperty(textarea, 'scrollHeight', { value: 180, configurable: true });
    fireEvent.change(textarea, { target: { value: '1\n2\n3\n4\n5\n6' } });
    expect(textarea.style.height).toBe(`${DRAFT_MAX_HEIGHT_PX}px`);
    expect(textarea.style.overflowY).toBe('auto');
  });

  it('preserves unsent draft across collapse/reopen via KeyToolbar and MobileControlSheet in App', async () => {
    setPhoneViewport();
    window.history.pushState({}, '', '/');
    saveSettings({ token: 'draft-test-token', toolbarVisible: true, language: 'en' });

    render(<App />);
    await waitFor(() => expect(xtermInstances.length).toBe(1));

    act(() => {
      const socket = webSocketInstances[0];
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

    fireEvent.click(screen.getByTestId('draft-toggle-btn'));
    const textarea = screen.getByTestId('draft-input-textarea');
    const contextMenuEvent = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    textarea.dispatchEvent(contextMenuEvent);
    expect(contextMenuEvent.defaultPrevented).toBe(false);

    fireEvent.change(textarea, { target: { value: '未发送的草稿\n第二行' } });
    fireEvent.click(screen.getByTestId('draft-close-btn'));
    expect(screen.queryByTestId('draft-input-bar')).toBeNull();

    // Reopen from MobileControlSheet; draft text is preserved.
    fireEvent.click(screen.getByTestId('mobile-chrome-trigger'));
    fireEvent.click(
      within(screen.getByTestId('mobile-control-sheet')).getByTestId('mobile-draft-toggle'),
    );
    expect(screen.queryByTestId('mobile-control-sheet')).toBeNull();
    expect(screen.getByTestId('draft-input-textarea')).toHaveValue('未发送的草稿\n第二行');

    const sentBefore = webSocketInstances[0].sent.length;
    await act(async () => {
      fireEvent.click(screen.getByTestId('draft-send-btn'));
    });

    const binaryFrames = webSocketInstances[0].sent
      .slice(sentBefore)
      .filter((frame): frame is Uint8Array => typeof frame !== 'string');
    expect(binaryFrames).toHaveLength(1);
    expect(new TextDecoder().decode(binaryFrames[0])).toBe('未发送的草稿\n第二行');
    expect(screen.getByTestId('draft-input-textarea')).toHaveValue('');
  });
});
