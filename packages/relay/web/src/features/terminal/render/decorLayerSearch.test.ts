import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Terminal } from '@xterm/headless';

// setup.ts mocks HerdrRenderer for React tests; these test the real renderer + DecorLayer.
vi.unmock('./HerdrRenderer');

import type { ThemeColors } from './colors';
import { DecorLayer } from './decorLayer';
import { HerdrRenderer } from './HerdrRenderer';
import { searchTerminalBuffer } from '@/features/terminal/find/terminalSearch';

interface DrawCall {
  op: string;
  fillStyle?: string;
  args: unknown[];
}

function recordingContext() {
  const calls: DrawCall[] = [];
  const state: Record<string | symbol, unknown> = {
    calls,
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
  };
  return new Proxy(state, {
    get(target, prop) {
      if (prop in target) return target[prop];
      if (prop === 'measureText') {
        return (text: string) => ({
          width: 8 * [...text].length,
          actualBoundingBoxRight: 7 * [...text].length,
        });
      }
      return (...args: unknown[]) => {
        calls.push({ op: String(prop), fillStyle: String(target.fillStyle ?? ''), args });
      };
    },
    set(target, prop, value) {
      target[prop] = value;
      return true;
    },
  }) as unknown as CanvasRenderingContext2D & { calls: DrawCall[] };
}

function palette(): ThemeColors {
  const color = (css: string) => ({ css, rgba: (parseInt(css.slice(1), 16) << 8) | 0xff });
  const ansi = Array.from({ length: 256 }, (_, i) =>
    color(`#${(i * 0x010101).toString(16).padStart(6, '0')}`),
  );
  return {
    foreground: color('#d0d0d0'),
    background: color('#101010'),
    cursor: color('#ffffff'),
    cursorAccent: color('#000000'),
    selectionBackgroundTransparent: color('#334455'),
    selectionInactiveBackgroundTransparent: color('#222222'),
    ansi,
  };
}

const originalGetContext = HTMLCanvasElement.prototype.getContext;
let contexts: Array<CanvasRenderingContext2D & { calls: DrawCall[] }> = [];

beforeEach(() => {
  contexts = [];
  HTMLCanvasElement.prototype.getContext = function getContext() {
    const ctx = recordingContext();
    contexts.push(ctx);
    return ctx;
  } as unknown as typeof HTMLCanvasElement.prototype.getContext;
});

afterEach(() => {
  HTMLCanvasElement.prototype.getContext = originalGetContext;
});

describe('DecorLayer & HerdrRenderer search highlights', () => {
  it('paints inactive matches, wrapped active match with accent outline, and clears on empty', () => {
    const layer = new DecorLayer(document);
    const ctx = contexts[0];
    const view = {
      dims: {
        canvas: { width: 160, height: 96 },
        cell: { width: 8, height: 16 },
        char: { width: 8, height: 16, left: 0, top: 0 },
      },
      rows: 6,
      cols: 10,
      ydisp: 0,
      colors: palette(),
      focused: true,
      dpr: 1,
      cursorWidth: 1,
    };

    layer.setSearchMatches(
      [
        { row: 0, col: 2, length: 4 },
        {
          row: 1,
          col: 8,
          length: 5,
          segments: [
            { row: 1, col: 8, length: 2 },
            { row: 2, col: 0, length: 3 },
          ],
        },
        { row: 10, col: 0, length: 4 },
      ],
      1,
    );
    layer.paint(view);

    const fills = ctx.calls.filter((c) => c.op === 'fillRect');
    const strokes = ctx.calls.filter((c) => c.op === 'strokeRect');
    expect(fills.map((c) => c.args)).toEqual([
      [16, 0, 32, 16],
      [64, 16, 16, 16],
      [0, 32, 24, 16],
    ]);
    expect(fills[1].fillStyle).not.toBe(fills[0].fillStyle);
    expect(strokes).toHaveLength(2);

    ctx.calls.length = 0;
    layer.setSearchMatches([], -1);
    layer.paint(view);
    expect(ctx.calls.filter((c) => c.op === 'fillRect')).toEqual([]);
  });

  it('repaints highlights automatically via HerdrRenderer on setSearchMatches, scroll, and resize', async () => {
    const term = new Terminal({ cols: 20, rows: 4, scrollback: 50, allowProposedApi: true });
    const headless = (term as unknown as { _core: Record<string, unknown> })._core;
    (headless.coreService as { isCursorInitialized: boolean }).isCursorInitialized = true;
    let installed: HerdrRenderer | null = null;
    const core = {
      screenElement: document.createElement('div'),
      coreService: headless.coreService,
      optionsService: headless.optionsService,
      _bufferService: headless._bufferService,
      _charSizeService: { width: 8, height: 16, hasValidSize: true },
      _coreBrowserService: { isFocused: true, dpr: 1, window, mainDocument: document },
      _themeService: { colors: palette(), onChangeColors: () => ({ dispose: () => {} }) },
      _renderService: {
        setRenderer(renderer: HerdrRenderer) {
          installed = renderer;
        },
        handleResize(c: number, r: number) {
          installed?.handleResize(c, r);
        },
        refreshRows() {},
      },
    };
    const renderer = HerdrRenderer.install({ _core: core } as never)!;
    const decorCtx = contexts[1];

    await new Promise<void>((resolve) =>
      term.write('hit 0\r\nhit 1\r\nhit 2\r\nhit 3\r\nhit 4\r\nhit 5', resolve),
    );
    renderer.renderRows(0, 3);

    const { matches } = searchTerminalBuffer(term.buffer.active, 'hit');
    expect(matches).toHaveLength(6);

    // At bottom (ydisp = 2): 4 matches visible, active match at row 0 is offscreen.
    decorCtx.calls.length = 0;
    renderer.setSearchMatches(matches, 0);
    expect(decorCtx.calls.filter((c) => c.op === 'fillRect')).toHaveLength(4);
    expect(decorCtx.calls.filter((c) => c.op === 'strokeRect')).toHaveLength(0);

    // Scroll to scrollback top (ydisp = 0): active match at row 0 becomes visible.
    decorCtx.calls.length = 0;
    term.scrollToLine(0);
    renderer.renderRows(0, 3);
    expect(decorCtx.calls.filter((c) => c.op === 'strokeRect')).toHaveLength(1);

    // Resize redraws decor layer with active highlight preserved.
    decorCtx.calls.length = 0;
    renderer.handleResize(24, 5);
    expect(decorCtx.calls.filter((c) => c.op === 'strokeRect')).toHaveLength(1);
  });
});
