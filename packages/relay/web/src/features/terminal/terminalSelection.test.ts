import { describe, it, expect } from 'vitest';
import type { Terminal } from '@xterm/xterm';
import { pointToCell } from './terminalSelection';
import { VERTICAL_BORDER_CHARS, PANE_DIVIDER_THRESHOLD, paneRegions } from './paneSelection';
import { mirrorRegion } from './copyMode';

function createMockCell(char: string, width: number) {
  return {
    getChars: () => char,
    getWidth: () => width,
    getCode: () => (char ? char.charCodeAt(0) : 0),
  };
}

function createMockBufferLine(
  textWithWidths: Array<{ char: string; width: number }>,
  lineLength: number,
) {
  return {
    isWrapped: false,
    length: lineLength,
    getCell(x: number) {
      if (x < 0 || x >= textWithWidths.length) return undefined;
      const item = textWithWidths[x];
      return createMockCell(item.char, item.width);
    },
  };
}

function buildTerminalLine(text: string, totalCols = 80) {
  const cells: Array<{ char: string; width: number }> = [];
  for (const ch of text) {
    const isCJK = /[\u4e00-\u9fa5\u3000-\u303f\uff01-\uff60]/.test(ch);
    if (isCJK) {
      cells.push({ char: ch, width: 2 });
      cells.push({ char: '', width: 0 });
    } else {
      cells.push({ char: ch, width: 1 });
    }
  }
  while (cells.length < totalCols) cells.push({ char: '', width: 1 });
  return createMockBufferLine(cells, totalCols);
}

function gridTerm(lines: ReturnType<typeof buildTerminalLine>[], cols = 80, viewportY = 0) {
  return {
    cols,
    rows: lines.length,
    buffer: {
      active: {
        viewportY,
        length: lines.length,
        getLine: (y: number) => lines[y - viewportY],
      },
    },
  } as unknown as Terminal;
}

function dividedLine(
  left: string,
  dividerCol: number,
  right: string,
  totalCols = 80,
  dividerChar = '│',
) {
  const cells: Array<{ char: string; width: number }> = [];
  for (const ch of left) {
    if (cells.length >= dividerCol) break;
    cells.push({ char: ch, width: 1 });
  }
  while (cells.length < dividerCol) cells.push({ char: ' ', width: 1 });
  cells[dividerCol] = { char: dividerChar, width: 1 };
  for (const ch of right) {
    if (cells.length >= totalCols) break;
    cells.push({ char: ch, width: 1 });
  }
  while (cells.length < totalCols) cells.push({ char: '', width: 1 });
  return createMockBufferLine(cells, totalCols);
}

describe('terminalSelection utils', () => {
  describe('pointToCell', () => {
    function createMockTerm(cols = 80, rows = 24, viewportY = 0) {
      return {
        cols,
        rows,
        buffer: {
          active: {
            viewportY,
            length: 100,
          },
        },
        _core: {
          _renderService: {
            dimensions: {
              css: {
                cell: { width: 9, height: 18 },
              },
            },
          },
        },
      } as unknown as Terminal;
    }

    function createMockScreenEl(left = 10, top = 20, width = 720, height = 432) {
      return {
        getBoundingClientRect: () => ({
          left,
          top,
          width,
          height,
          right: left + width,
          bottom: top + height,
        }),
      } as unknown as HTMLElement;
    }

    it('maps client coordinates to 0-based column and visible row', () => {
      const term = createMockTerm(80, 24, 0);
      const screenEl = createMockScreenEl(10, 20);
      expect(pointToCell({ clientX: 59, clientY: 61 }, term, screenEl)).toEqual({
        col: 5,
        bufferRow: 2,
      });
    });

    it('adds viewportY to visible row to produce absolute buffer row', () => {
      const term = createMockTerm(80, 24, 15);
      const screenEl = createMockScreenEl(10, 20);
      expect(pointToCell({ clientX: 59, clientY: 61 }, term, screenEl)).toEqual({
        col: 5,
        bufferRow: 17,
      });
    });

    it('clamps coordinates exceeding terminal bounds', () => {
      const term = createMockTerm(80, 24, 0);
      const screenEl = createMockScreenEl(10, 20, 720, 432);
      expect(pointToCell({ clientX: -50, clientY: -100 }, term, screenEl)).toEqual({
        col: 0,
        bufferRow: 0,
      });
      expect(pointToCell({ clientX: 1000, clientY: 1000 }, term, screenEl)).toEqual({
        col: 79,
        bufferRow: 23,
      });
    });

    it('compensates for scale via screenToLogicalCoords', () => {
      const term = createMockTerm(80, 24, 0);
      const screenEl = createMockScreenEl(10, 20, 720, 432);
      expect(pointToCell({ clientX: 100, clientY: 128 }, term, screenEl, 2.0)).toEqual({
        col: 5,
        bufferRow: 3,
      });
    });

    it('returns null if screen element is missing or not measurable', () => {
      const term = createMockTerm(80, 24, 0);
      expect(pointToCell({ clientX: 10, clientY: 10 }, term, null)).toBeNull();
    });
  });

  describe('paneRegions', () => {
    it('exports a 0.6 (60%) divider threshold constant', () => {
      expect(PANE_DIVIDER_THRESHOLD).toBe(0.6);
    });

    it('splits left and right panes when >= 60% of rows have a vertical border and ignores incidental bars', () => {
      const lines60 = Array.from({ length: 10 }, (_, r) =>
        r < 6 ? dividedLine(`left ${r}`, 30, `right ${r}`) : buildTerminalLine(`plain ${r}`),
      );
      expect(paneRegions(gridTerm(lines60, 80))).toEqual([
        { startCol: 0, endCol: 29, startRow: 0, endRow: 9 },
        { startCol: 31, endCol: 79, startRow: 0, endRow: 9 },
      ]);

      const lines50 = Array.from({ length: 10 }, (_, r) =>
        r < 5 ? dividedLine(`left ${r}`, 30, `right ${r}`) : buildTerminalLine(`plain ${r}`),
      );
      expect(paneRegions(gridTerm(lines50, 80))).toEqual([
        { startCol: 0, endCol: 79, startRow: 0, endRow: 9 },
      ]);
    });

    it('recognizes all supported vertical border characters and triple-pane splits', () => {
      for (const ch of VERTICAL_BORDER_CHARS) {
        const lines = Array.from({ length: 6 }, (_, r) =>
          dividedLine(`left ${r}`, 20, `right ${r}`, 50, ch),
        );
        expect(paneRegions(gridTerm(lines, 50))).toEqual([
          { startCol: 0, endCol: 19, startRow: 0, endRow: 5 },
          { startCol: 21, endCol: 49, startRow: 0, endRow: 5 },
        ]);
      }

      const tripleLines = Array.from({ length: 6 }, () => {
        const cells = Array.from({ length: 80 }, () => ({ char: ' ', width: 1 }));
        cells[25] = { char: '│', width: 1 };
        cells[55] = { char: '│', width: 1 };
        return createMockBufferLine(cells, 80);
      });
      expect(paneRegions(gridTerm(tripleLines, 80))).toEqual([
        { startCol: 0, endCol: 24, startRow: 0, endRow: 5 },
        { startCol: 26, endCol: 54, startRow: 0, endRow: 5 },
        { startCol: 56, endCol: 79, startRow: 0, endRow: 5 },
      ]);
    });

    it('enumerates a stacked layout (full-width top above split bottom) into three leaf panes', () => {
      const lines: ReturnType<typeof buildTerminalLine>[] = [];
      for (let r = 0; r < 5; r++) lines.push(buildTerminalLine(`top line ${r}`, 80));
      lines.push(buildTerminalLine('─'.repeat(80), 80));
      for (let r = 6; r < 10; r++) lines.push(dividedLine(`left ${r}`, 40, `right ${r}`));

      const regions = paneRegions(gridTerm(lines, 80));
      expect(regions).toHaveLength(3);
      expect(regions).toContainEqual({ startCol: 0, endCol: 79, startRow: 0, endRow: 4 });
      expect(regions).toContainEqual({ startCol: 0, endCol: 39, startRow: 6, endRow: 9 });
      expect(regions).toContainEqual({ startCol: 41, endCol: 79, startRow: 6, endRow: 9 });
    });

    it('splits per-pane horizontal rules independently inside a side-by-side layout', () => {
      const lines = Array.from({ length: 10 }, (_, r) =>
        r === 4
          ? dividedLine('─'.repeat(40), 40, `right ${r}`)
          : dividedLine(`left ${r}`, 40, `right ${r}`),
      );
      expect(paneRegions(gridTerm(lines, 80))).toEqual([
        { startCol: 0, endCol: 39, startRow: 0, endRow: 3 },
        { startCol: 0, endCol: 39, startRow: 5, endRow: 9 },
        { startCol: 41, endCol: 79, startRow: 0, endRow: 9 },
      ]);
    });

    it('an unsplit screen is one full-width region', () => {
      const lines = Array.from({ length: 5 }, (_, r) => buildTerminalLine(`plain ${r}`, 80));
      expect(paneRegions(gridTerm(lines, 80))).toEqual([
        { startCol: 0, endCol: 79, startRow: 0, endRow: 4 },
      ]);
    });
  });

  describe('copyMode mirror', () => {
    it('mirrorRegion preserves CJK double-width cells and skips width-0 continuation cells', () => {
      const lines = [buildTerminalLine('ab中文cd', 80)];
      const region = { startCol: 0, endCol: 7, startRow: 0, endRow: 0 };
      const mirror = mirrorRegion(gridTerm(lines, 80), region);
      expect(mirror.rows).toHaveLength(1);
      expect(mirror.rows[0].cells).toEqual([
        { chars: 'a', width: 1, written: true },
        { chars: 'b', width: 1, written: true },
        { chars: '中', width: 2, written: true },
        { chars: '文', width: 2, written: true },
        { chars: 'c', width: 1, written: true },
        { chars: 'd', width: 1, written: true },
      ]);
    });
  });
});
