import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import { Terminal } from '@xterm/xterm';
import { App } from '@/app/App';
import { TerminalProvider } from '@/context/TerminalContext';
import { saveSettings } from '@/features/settings/storage';
import type { Translate } from '@/shared/i18n';
import * as clipboard from '@/shared/lib/clipboard';
import { createTestScreen } from '@/test/helpers/screenFixture';
import type { MockTerminalInstance, MockWebSocket } from '@/test/setup';
import { TerminalCopySurface } from './TerminalCopySurface';
import { TerminalView } from './TerminalView';

const terminals = (globalThis as unknown as { __xtermInstances: MockTerminalInstance[] })
  .__xtermInstances;
const sockets = (globalThis as unknown as { __webSocketInstances: MockWebSocket[] })
  .__webSocketInstances;
const originalMatchMedia = window.matchMedia;

const panes = () => screen.getAllByTestId('terminal-copy-pane');
const paneRow = (pane: HTMLElement, index: number) =>
  pane.querySelector<HTMLElement>(`[data-copy-row="${index}"]`)!;

async function mount(app = false) {
  render(
    app ? (
      <App />
    ) : (
      <TerminalProvider>
        <TerminalView />
      </TerminalProvider>
    ),
  );
  await waitFor(() => expect(terminals).toHaveLength(1));
  const term = terminals[0];
  const grid = createTestScreen(term.cols, term.rows);
  grid.write(0, 0, 'echo hello world');
  term.buffer.active.getLine = (row) => {
    const line = grid.getLine(row);
    return line ? { ...line, length: term.cols, isWrapped: false } : undefined;
  };
  act(() => term.emitRender?.({ start: 0, end: term.rows - 1 }));
  await waitFor(() => expect(paneRow(panes()[0], 0).textContent).toBe('echo hello world'));
  return { term, grid };
}

function selectTextRange(startNode: Node, startOffset: number, endNode: Node, endOffset: number) {
  act(() => {
    const range = document.createRange();
    range.setStart(startNode, startOffset);
    range.setEnd(endNode, endOffset);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
    document.dispatchEvent(new Event('selectionchange'));
  });
}

function clearBrowserSelection() {
  act(() => {
    window.getSelection()?.removeAllRanges();
    document.dispatchEvent(new Event('selectionchange'));
  });
}

function nativeCopy(target: EventTarget) {
  const setData = vi.fn();
  const event = new Event('copy', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', { value: { setData } });
  act(() => {
    target.dispatchEvent(event);
  });
  return { setData, event };
}

describe('Seamless native terminal copy selection', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    window.getSelection()?.removeAllRanges();
    terminals.length = 0;
    sockets.length = 0;
    saveSettings({ language: 'zh', token: 'native-copy-test-token' });
    window.matchMedia = ((query: string) => ({
      matches: /pointer:\s*coarse|hover:\s*none/.test(query),
      media: query,
      addEventListener() {},
      removeEventListener() {},
    })) as unknown as typeof window.matchMedia;
  });

  afterEach(() => {
    window.getSelection()?.removeAllRanges();
    window.matchMedia = originalMatchMedia;
    vi.useRealTimers();
  });

  it('renders transparent non-focusable DOM copy panes instead of opaque textareas', async () => {
    await mount();
    for (const pane of panes()) {
      expect(pane.tagName).toBe('SECTION');
      expect(pane).toHaveAttribute('data-terminal-copy-pane');
      expect(pane.hasAttribute('tabindex')).toBe(false);
      expect(pane.style.userSelect).toBe('text');
      expect(pane.style.backgroundColor).toBe('');
      expect(pane.style.color).toBe('');
    }
    expect(document.querySelectorAll('textarea[data-terminal-copy-field]')).toHaveLength(0);
    expect(screen.queryByRole('menu', { name: '终端选择操作' })).toBeNull();
  });

  it('leaves the long-press gesture to the browser without stealing focus or turning opaque', async () => {
    const { term } = await mount();
    const pane = panes()[0];
    const row = paneRow(pane, 0);
    vi.useFakeTimers();

    const down = new PointerEvent('pointerdown', {
      pointerType: 'touch',
      isPrimary: true,
      clientX: 10,
      clientY: 10,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      row.dispatchEvent(down);
    });
    act(() => vi.advanceTimersByTime(1_200));

    expect(down.defaultPrevented).toBe(false);
    expect(pane.contains(document.activeElement)).toBe(false);
    expect(term.focus).not.toHaveBeenCalled();
    expect(pane.style.backgroundColor).toBe('');
    expect(pane.style.color).toBe('');
    expect(screen.queryByRole('menu', { name: '终端选择操作' })).toBeNull();
    expect(screen.queryByTestId('terminal-selection-overlay')).toBeNull();

    act(() => {
      row.dispatchEvent(
        new PointerEvent('pointercancel', {
          pointerType: 'touch',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
  });

  it('allows the system context menu through all App and terminal containers', async () => {
    await mount(true);
    const row = paneRow(panes()[0], 0);
    const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    act(() => {
      row.dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(false);
    expect(screen.queryByRole('menu', { name: '终端选择操作' })).toBeNull();
  });

  it('uses the native copy event rather than the permission-gated clipboard API', async () => {
    const copyText = vi.spyOn(clipboard, 'copyText');
    await mount();
    const pane = panes()[0];
    const textNode = paneRow(pane, 0).firstChild!;
    selectTextRange(textNode, 0, textNode, 4);

    // Selection stays transparent over the live canvas instead of swapping in a solid box.
    expect(pane.style.backgroundColor).toBe('');
    expect(pane.style.color).toBe('');

    const { setData, event } = nativeCopy(pane);
    expect(setData).toHaveBeenCalledWith('text/plain', 'echo');
    expect(event.defaultPrevented).toBe(true);
    expect(copyText).not.toHaveBeenCalled();
  });

  it('refreshes transparent rows on parsed output even when the renderer emits no render callback', async () => {
    const { term, grid } = await mount();
    grid.write(0, 0, 'parsed output   ');
    act(() => term.emitWriteParsed?.());
    await waitFor(() => expect(paneRow(panes()[0], 0).textContent).toBe('parsed output'));
  });

  it('resumes snapshot updates when its event subscriptions are reattached', async () => {
    const term = new Terminal({ cols: 20, rows: 2 });
    const mock = term as unknown as MockTerminalInstance;
    const grid = createTestScreen(20, 2);
    grid.write(0, 0, 'echo');
    mock.buffer.active.getLine = (row) => {
      const line = grid.getLine(row);
      return line ? { ...line, length: 20, isWrapped: false } : undefined;
    };
    const box = document.createElement('div');
    const t: Translate = (key) => key;
    const { rerender } = render(
      <TerminalCopySurface
        term={term}
        surface={box}
        container={box}
        t={t}
        onSelectionChange={vi.fn()}
      />,
    );
    rerender(
      <TerminalCopySurface
        term={term}
        surface={box}
        container={box}
        t={t}
        onSelectionChange={vi.fn()}
      />,
    );
    grid.write(0, 0, 'updated');
    act(() => mock.emitWriteParsed?.());
    await waitFor(() => expect(paneRow(panes()[0], 0).textContent).toBe('updated'));
  });

  it('keeps the text and native selection stable while new terminal output arrives', async () => {
    const { term, grid } = await mount();
    const pane = panes()[0];
    const textNode = paneRow(pane, 0).firstChild!;
    selectTextRange(textNode, 0, textNode, 4);

    grid.write(0, 0, 'changed output  ');
    act(() => {
      term.emitWriteParsed?.();
      term.emitRender?.({ start: 0, end: 1 });
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 140));
    });

    expect(paneRow(pane, 0).textContent).toBe('echo hello world');
    expect(nativeCopy(pane).setData).toHaveBeenCalledWith('text/plain', 'echo');

    clearBrowserSelection();
    await waitFor(() => expect(paneRow(panes()[0], 0).textContent).toBe('changed output'));
  });

  it('captures a full-color canvas snapshot during active selection and frees it on clear', async () => {
    await mount();
    const screenEl =
      document.querySelector<HTMLElement>('#terminal-surface .xterm-screen') ||
      document.getElementById('terminal-surface')!;
    const liveCanvas = document.createElement('canvas');
    liveCanvas.className = 'xterm-text-layer';
    liveCanvas.width = 640;
    liveCanvas.height = 480;
    screenEl.appendChild(liveCanvas);
    vi.spyOn(screenEl, 'getBoundingClientRect').mockReturnValue({
      top: 0,
      left: 0,
      right: 320,
      bottom: 240,
      width: 320,
      height: 240,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    const drawImage = vi.fn();
    const snapshot = screen.getByTestId('terminal-copy-snapshot') as HTMLCanvasElement;
    vi.spyOn(snapshot, 'getContext').mockReturnValue({
      drawImage,
    } as unknown as CanvasRenderingContext2D);

    expect(snapshot.style.display).toBe('none');
    const pane = panes()[0];
    const textNode = paneRow(pane, 0).firstChild!;
    selectTextRange(textNode, 0, textNode, 4);

    expect(drawImage).toHaveBeenCalledTimes(1);
    expect(drawImage.mock.calls[0][0]).toBe(liveCanvas);
    expect(snapshot.style.display).toBe('block');
    expect(snapshot.width).toBeGreaterThan(0);
    expect(snapshot.height).toBeGreaterThan(0);

    clearBrowserSelection();
    expect(snapshot.style.display).toBe('none');
    expect(snapshot.width).toBe(0);
    expect(snapshot.height).toBe(0);
  });

  it('confines native Select All and copying strictly to one pane', async () => {
    const { term, grid } = await mount();
    const divider = Math.floor(term.cols / 2);
    for (let row = 0; row < term.rows; row++) {
      grid.write(row, 0, 'LEFT            ');
      grid.write(row, divider, '│RIGHT_SECRET');
    }
    act(() => term.emitRender?.({ start: 0, end: term.rows - 1 }));
    await waitFor(() => expect(panes()).toHaveLength(2));

    const [left, right] = panes();
    expect(left.textContent).toContain('LEFT');
    expect(left.textContent).not.toContain('RIGHT_SECRET');

    const leftText = paneRow(left, 0).firstChild!;
    selectTextRange(leftText, 0, leftText, 4);
    expect(right).toHaveAttribute('data-copy-locked', 'true');
    expect(right.style.userSelect).toBe('none');
    expect(right.style.pointerEvents).toBe('none');

    // Simulate a browser Select All whose range momentarily stretches over body.
    selectTextRange(document.body, 0, document.body, document.body.childNodes.length);
    const sel = window.getSelection()!;
    expect(left.contains(sel.getRangeAt(0).startContainer)).toBe(true);
    expect(left.contains(sel.getRangeAt(0).endContainer)).toBe(true);

    const { setData } = nativeCopy(document);
    expect(setData).toHaveBeenCalledTimes(1);
    expect(setData.mock.calls[0][1]).toContain('LEFT');
    expect(setData.mock.calls[0][1]).not.toContain('RIGHT_SECRET');
  });

  it('copies CJK, emoji and combining characters accurately', async () => {
    const { term, grid } = await mount();
    const text = '中😀 e\u0301文本';
    grid.write(0, 0, `${text}        `);
    act(() => term.emitRender?.({ start: 0, end: 0 }));
    await waitFor(() => expect(paneRow(panes()[0], 0).textContent).toBe(text));

    const pane = panes()[0];
    const row = paneRow(pane, 0);
    selectTextRange(row, 0, row, row.childNodes.length);
    expect(nativeCopy(pane).setData).toHaveBeenCalledWith('text/plain', text);
  });

  it('joins wrapped terminal lines while preserving real line breaks and blank lines', async () => {
    const { term, grid } = await mount();
    grid.write(0, 0, 'https://example.com/');
    grid.write(1, 0, 'wrapped/path');
    grid.write(3, 0, 'after blank');
    const readLine = term.buffer.active.getLine!;
    term.buffer.active.getLine = (row) => {
      const line = readLine(row) as object | undefined;
      return line ? { ...line, isWrapped: row === 1 } : undefined;
    };
    act(() => term.emitRender?.({ start: 0, end: 3 }));
    await waitFor(() => expect(paneRow(panes()[0], 0).textContent).toBe('https://example.com/'));

    const pane = panes()[0];
    const startNode = paneRow(pane, 0).firstChild!;
    const endNode = paneRow(pane, 3).firstChild!;
    selectTextRange(startNode, 0, endNode, endNode.textContent!.length);
    expect(nativeCopy(pane).setData).toHaveBeenCalledWith(
      'text/plain',
      'https://example.com/wrapped/path\n\nafter blank',
    );
  });

  it('preserves an explicit space at the pane edge before a soft-wrapped line', async () => {
    const { term, grid } = await mount();
    const prefix = `${'a'.repeat(term.cols - 1)} `;
    grid.write(0, 0, prefix);
    grid.write(1, 0, 'next');
    const readLine = term.buffer.active.getLine!;
    term.buffer.active.getLine = (row) => {
      const line = readLine(row) as object | undefined;
      return line ? { ...line, isWrapped: row === 1 } : undefined;
    };
    act(() => term.emitRender?.({ start: 0, end: 1 }));
    await waitFor(() => expect(paneRow(panes()[0], 0).textContent).toBe(prefix));

    const pane = panes()[0];
    selectTextRange(paneRow(pane, 0), 0, paneRow(pane, 1), paneRow(pane, 1).childNodes.length);
    expect(nativeCopy(pane).setData).toHaveBeenCalledWith('text/plain', `${prefix}next`);
  });

  it('keeps ordinary native-pane taps as terminal input gestures', async () => {
    const { term } = await mount();
    act(() => {
      sockets[0].simulateOpen();
      sockets[0].simulateMessage(
        JSON.stringify({ type: 'ready', role: 'controller', hostId: 'host', clientId: 'client' }),
      );
    });
    const row = paneRow(panes()[0], 0);
    act(() => {
      row.dispatchEvent(
        new PointerEvent('pointerdown', {
          pointerType: 'touch',
          isPrimary: true,
          clientX: 10,
          clientY: 10,
          bubbles: true,
          cancelable: true,
        }),
      );
      row.dispatchEvent(
        new PointerEvent('pointerup', {
          pointerType: 'touch',
          isPrimary: true,
          clientX: 10,
          clientY: 10,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(term.focus).toHaveBeenCalledTimes(1);
    const end = new TouchEvent('touchend', { bubbles: true, cancelable: true });
    act(() => {
      row.dispatchEvent(end);
    });
    expect(end.defaultPrevented).toBe(true);
  });

  it('keeps vertical drags on copy panes in the terminal scroll path without opening the IME', async () => {
    const { term } = await mount();
    const row = paneRow(panes()[0], 0);
    act(() => {
      row.dispatchEvent(
        new PointerEvent('pointerdown', {
          pointerType: 'touch',
          isPrimary: true,
          clientX: 10,
          clientY: 100,
          bubbles: true,
          cancelable: true,
        }),
      );
      row.dispatchEvent(
        new PointerEvent('pointermove', {
          pointerType: 'touch',
          isPrimary: true,
          clientX: 10,
          clientY: 160,
          bubbles: true,
          cancelable: true,
        }),
      );
      row.dispatchEvent(
        new PointerEvent('pointerup', {
          pointerType: 'touch',
          isPrimary: true,
          clientX: 10,
          clientY: 160,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(term.scrollLines).toHaveBeenCalled();
    expect(term.focus).not.toHaveBeenCalled();
    const snapshot = screen.getByTestId('terminal-copy-snapshot') as HTMLCanvasElement;
    expect(snapshot.style.display).toBe('none');
    expect(snapshot.width).toBe(0);
  });

  it('keeps the freeze alive across pointercancel before selectionchange arrives', async () => {
    const { term, grid } = await mount();
    const pane = panes()[0];
    const row = paneRow(pane, 0);
    vi.useFakeTimers();

    act(() => {
      row.dispatchEvent(
        new PointerEvent('pointerdown', {
          pointerType: 'touch',
          isPrimary: true,
          clientX: 10,
          clientY: 10,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    // Past HOLD_FREEZE_MS: mirror is now frozen for the incoming OS selection.
    act(() => vi.advanceTimersByTime(200));

    // Browser cancels the pointer stream right before opening selection handles.
    const cancel = new PointerEvent('pointercancel', {
      pointerType: 'touch',
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      row.dispatchEvent(cancel);
    });
    expect(cancel.defaultPrevented).toBe(false);

    // Output arriving during the handoff window must not overwrite the frozen rows.
    grid.write(0, 0, 'streamed update ');
    act(() => {
      term.emitWriteParsed?.();
      vi.advanceTimersByTime(120);
    });
    expect(paneRow(pane, 0).textContent).toBe('echo hello world');

    // Selection arrives inside the grace window and locks the frozen snapshot.
    const textNode = paneRow(pane, 0).firstChild!;
    selectTextRange(textNode, 0, textNode, 4);
    expect(nativeCopy(pane).setData).toHaveBeenCalledWith('text/plain', 'echo');
  });

  it('clears the active selection when tapping outside the selected pane', async () => {
    await mount();
    const pane = panes()[0];
    const textNode = paneRow(pane, 0).firstChild!;
    selectTextRange(textNode, 0, textNode, 4);
    expect(window.getSelection()?.isCollapsed).toBe(false);

    const container = document.getElementById('terminal-container')!;
    const outsideTap = new PointerEvent('pointerdown', {
      pointerType: 'touch',
      isPrimary: true,
      clientX: 1,
      clientY: 1,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      container.dispatchEvent(outsideTap);
    });
    expect(outsideTap.defaultPrevented).toBe(true);
    expect(window.getSelection()?.isCollapsed ?? true).toBe(true);
  });
});
