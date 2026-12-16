import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { App } from '@/app/App';
import { TerminalProvider } from '@/context/TerminalContext';
import { saveSettings } from '@/features/settings/storage';
import { TerminalView } from '@/features/terminal/TerminalView';
import type { MockHerdrRenderer, MockTerminalInstance } from '@/test/setup';

const xtermInstances = (globalThis as unknown as { __xtermInstances: MockTerminalInstance[] })
  .__xtermInstances;
const herdrRenderers = (globalThis as unknown as { __herdrRenderers: MockHerdrRenderer[] })
  .__herdrRenderers;

const originalPlatform = Object.getOwnPropertyDescriptor(navigator, 'platform');
const originalMatchMedia = window.matchMedia;
const originalWidth = window.innerWidth;
const originalHeight = window.innerHeight;

function setMockBufferLines(term: MockTerminalInstance, lines: string[], viewportY = 0) {
  term.rows = 4;
  term.cols = 40;
  term.buffer.active.length = lines.length;
  term.buffer.active.baseY = Math.max(0, lines.length - term.rows);
  term.buffer.active.viewportY = viewportY;
  term.buffer.active.getLine = vi.fn((y: number) => {
    const text = lines[y];
    if (text === undefined) return undefined;
    return {
      isWrapped: false,
      length: term.cols,
      getCell: (col: number) => ({
        getWidth: () => 1,
        getChars: () => (col < text.length ? text[col] : ''),
        getCode: () => (col < text.length ? text.charCodeAt(col) : 0),
      }),
      translateToString: () => text,
    };
  });
}

function setPlatform(value: string) {
  Object.defineProperty(navigator, 'platform', { value, configurable: true, writable: true });
}

function setViewport(width: number, height: number, coarse: boolean) {
  Object.defineProperty(window, 'innerWidth', { value: width, writable: true, configurable: true });
  Object.defineProperty(window, 'innerHeight', {
    value: height,
    writable: true,
    configurable: true,
  });
  window.matchMedia = ((query: string) => ({
    matches: coarse && /pointer:\s*coarse|hover:\s*none/.test(query),
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
}

describe('TerminalFindBar & TerminalView search integration', () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    xtermInstances.length = 0;
    herdrRenderers.length = 0;
    saveSettings({ language: 'en' });
    setPlatform('Linux x86_64');
  });

  afterEach(() => {
    if (originalPlatform) Object.defineProperty(navigator, 'platform', originalPlatform);
    window.matchMedia = originalMatchMedia;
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
  });

  it('opens on Ctrl+Shift+F, steps/wraps with scrollToLine, shows invalid regex, and closes on Escape', async () => {
    render(
      <TerminalProvider>
        <TerminalView />
      </TerminalProvider>,
    );

    await waitFor(() => expect(xtermInstances.length).toBe(1));
    const term = xtermInstances[0];
    const renderer = herdrRenderers[0];
    setMockBufferLines(
      term,
      [
        'row 0 alpha',
        'row 1 noise',
        'row 2 noise',
        'row 3 noise',
        'row 4 noise',
        'row 5 noise',
        'row 6 ALPHA',
        'row 7 alpha',
      ],
      4,
    );

    // Intercepts Ctrl+Shift+F while leaving plain Ctrl+F for the PTY.
    expect(
      term.customKeyEventHandler?.(
        new KeyboardEvent('keydown', { key: 'F', code: 'KeyF', ctrlKey: true, shiftKey: true }),
      ),
    ).toBe(false);
    expect(
      term.customKeyEventHandler?.(
        new KeyboardEvent('keydown', { key: 'f', code: 'KeyF', ctrlKey: true }),
      ),
    ).toBe(true);

    fireEvent.keyDown(window, { key: 'F', code: 'KeyF', ctrlKey: true, shiftKey: true });
    const input = screen.getByTestId('terminal-find-input');
    expect(document.activeElement).toBe(input);

    // Case-insensitive search starts at visible match 2 / 3 (row 6), then steps & wraps to scrollback.
    fireEvent.change(input, { target: { value: 'alpha' } });
    expect(screen.getByTestId('terminal-find-count')).toHaveTextContent('2 / 3');
    expect(renderer.searchMatches).toHaveLength(3);

    fireEvent.keyDown(input, { key: 'Enter' });
    expect(screen.getByTestId('terminal-find-count')).toHaveTextContent('3 / 3');

    fireEvent.keyDown(input, { key: 'Enter' });
    expect(screen.getByTestId('terminal-find-count')).toHaveTextContent('1 / 3');
    expect(term.scrollToLine).toHaveBeenCalledWith(0);

    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true });
    expect(screen.getByTestId('terminal-find-count')).toHaveTextContent('3 / 3');

    // Case toggle narrows to lowercase hits; invalid regex shows error without throwing.
    fireEvent.click(screen.getByTestId('terminal-find-case'));
    expect(screen.getByTestId('terminal-find-count')).toHaveTextContent('2 / 2');

    fireEvent.click(screen.getByTestId('terminal-find-regex'));
    fireEvent.change(input, { target: { value: '[bad' } });
    expect(screen.getByTestId('terminal-find-error')).toHaveTextContent('Invalid regex');
    expect(screen.getByTestId('terminal-find-next')).toBeDisabled();

    // Escape closes the bar, clears highlights, and returns focus to terminal.
    const focusBefore = term.focusCount;
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(screen.queryByTestId('terminal-find-bar')).toBeNull();
    expect(renderer.searchMatches).toEqual([]);
    expect(renderer.activeSearchIndex).toBe(-1);
    expect(term.focusCount).toBe(focusBefore + 1);
  });

  it('opens on macOS Cmd+F only while focused inside the terminal', async () => {
    setPlatform('MacIntel');
    render(
      <TerminalProvider>
        <TerminalView />
      </TerminalProvider>,
    );

    await waitFor(() => expect(xtermInstances.length).toBe(1));
    const outsideButton = document.createElement('button');
    document.body.appendChild(outsideButton);
    outsideButton.focus();
    fireEvent.keyDown(outsideButton, { key: 'f', code: 'KeyF', metaKey: true });
    expect(screen.queryByTestId('terminal-find-bar')).toBeNull();
    outsideButton.remove();

    const container = document.querySelector('#terminal-container') as HTMLElement;
    container.focus();
    fireEvent.keyDown(container, { key: 'f', code: 'KeyF', metaKey: true });
    expect(screen.getByTestId('terminal-find-bar')).toBeInTheDocument();
  });

  it('opens from desktop ToolsMenu and mobile MobileControlSheet', async () => {
    setViewport(1280, 800, false);
    saveSettings({ token: 'test-token-find-desktop', language: 'en' });
    const desktop = render(<App />);
    await waitFor(() => expect(xtermInstances.length).toBe(1));

    fireEvent.click(screen.getByTestId('tools-menu-trigger'));
    fireEvent.click(screen.getByTestId('tools-find-in-terminal'));
    expect(screen.getByTestId('terminal-find-bar')).toBeInTheDocument();
    desktop.unmount();

    xtermInstances.length = 0;
    setViewport(390, 780, true);
    saveSettings({ token: 'test-token-find-mobile', language: 'en' });
    render(<App />);
    await waitFor(() => expect(xtermInstances.length).toBe(1));

    await act(async () => {
      fireEvent.click(screen.getByTestId('mobile-chrome-trigger'));
    });
    const sheet = screen.getByTestId('mobile-control-sheet');
    await act(async () => {
      fireEvent.click(within(sheet).getByTestId('mobile-find-in-terminal'));
    });
    expect(screen.queryByTestId('mobile-control-sheet')).toBeNull();
    expect(screen.getByTestId('terminal-find-bar')).toBeInTheDocument();
  });
});
