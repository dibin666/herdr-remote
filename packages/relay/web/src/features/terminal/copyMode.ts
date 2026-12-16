/**
 * The text mirror behind seamless mobile copy: the visible buffer rendered as
 * transparent grid-aligned DOM text so the browser's own selection handles and
 * copy menu work directly over the full-color terminal canvas.
 */

import type { Terminal } from '@xterm/xterm';
import type { FlowRange } from './flowSelection';
import type { PaneRegion } from './paneSelection';

/** One visible terminal cell inside a mirrored row (continuation cells omitted). */
export interface MirrorCell {
  chars: string;
  width: 1 | 2;
  /** False when the buffer cell was never written (empty padding space). */
  written: boolean;
}

/** One mirrored row: its buffer row, cell list, and char-index map per column. */
interface MirrorRow {
  bufferRow: number;
  text: string;
  isWrapped: boolean;
  /**
   * Char offset in `text` where each column begins (length = region width +
   * 1). A cell boundary at column c is `colCharStart[c - region.startCol]`.
   * Needed because a CJK cell contributes two columns but one code unit —
   * naive col == charIndex alignment silently breaks on wide glyphs.
   */
  colCharStart: number[];
  cells: MirrorCell[];
}

/** A pane region rendered for the mirror, with its rows in buffer order. */
export interface MirrorRegion {
  region: PaneRegion;
  rows: MirrorRow[];
}

/**
 * Read the region's visible rows verbatim — including trailing spaces in
 * `text` for stable column offsets, while `cells` preserves each cell's grid
 * width and written flag for exact DOM alignment.
 */
export function mirrorRegion(term: Terminal, region: PaneRegion): MirrorRegion {
  const active = term?.buffer?.active;
  const rows: MirrorRow[] = [];
  if (!active) return { region, rows };

  const width = region.endCol - region.startCol + 1;
  for (let row = region.startRow; row <= region.endRow; row++) {
    const line = active.getLine(row);
    const colCharStart = new Array<number>(width + 1).fill(0);
    const cells: MirrorCell[] = [];
    let text = '';
    if (line) {
      for (let c = region.startCol; c <= region.endCol; c++) {
        const charIndex = c - region.startCol;
        colCharStart[charIndex] = text.length;
        if (c < line.length) {
          const cell = line.getCell(c);
          if (cell) {
            // A continuation cell (width 0) carries no glyph of its own —
            // appending a space would push the wide char's DOM twin out of
            // its two-column span. Skip it so offsets stay on cells.
            const cellWidth = cell.getWidth?.() ?? 1;
            if (cellWidth === 0) continue;
            const chars = cell.getChars();
            const display = chars || ' ';
            text += display;
            cells.push({
              chars: display,
              width: cellWidth === 2 ? 2 : 1,
              written: chars !== '',
            });
            continue;
          }
        }
        text += ' ';
        cells.push({ chars: ' ', width: 1, written: false });
      }
    } else {
      text = ' '.repeat(width);
      for (let i = 0; i < width; i++) cells.push({ chars: ' ', width: 1, written: false });
    }
    colCharStart[width] = text.length;
    rows.push({ bufferRow: row, text, colCharStart, isWrapped: line?.isWrapped === true, cells });
  }
  return { region, rows };
}

/**
 * Extract cleaned terminal text for a DOM `Range` inside one copy pane.
 *
 * Reads only the rows belonging to `paneEl`, joins soft-wrapped rows without
 * inserting spurious newlines, and preserves real line breaks and blank lines.
 */
export function extractPaneSelectionText(
  paneEl: HTMLElement,
  mirror: MirrorRegion,
  range: Range,
): string {
  if (range.collapsed || mirror.rows.length === 0) return '';

  const doc = paneEl.ownerDocument;
  const rowEls = paneEl.querySelectorAll<HTMLElement>('[data-copy-row]');
  const rowRange = doc.createRange();
  const selected: Array<{ index: number; text: string }> = [];

  for (const rowEl of rowEls) {
    const index = Number(rowEl.dataset.copyRow);
    if (!Number.isInteger(index) || index < 0 || index >= mirror.rows.length) continue;

    rowRange.selectNodeContents(rowEl);
    // W3C compareBoundaryPoints: START_TO_END compares range.end vs rowRange.start;
    // END_TO_START compares range.start vs rowRange.end.
    if (range.compareBoundaryPoints(Range.START_TO_END, rowRange) <= 0) break;
    if (range.compareBoundaryPoints(Range.END_TO_START, rowRange) >= 0) continue;

    if (range.compareBoundaryPoints(Range.START_TO_START, rowRange) > 0) {
      rowRange.setStart(range.startContainer, range.startOffset);
    }
    if (range.compareBoundaryPoints(Range.END_TO_END, rowRange) < 0) {
      rowRange.setEnd(range.endContainer, range.endOffset);
    }
    selected.push({ index, text: rowRange.toString() });
  }

  let out = '';
  for (let i = 0; i < selected.length; i++) {
    const current = selected[i];
    if (i > 0) {
      const prev = selected[i - 1];
      const continues =
        current.index === prev.index + 1 && mirror.rows[current.index]?.isWrapped === true;
      if (!continues) out += '\n'.repeat(Math.max(1, current.index - prev.index));
    }
    out += current.text;
  }
  return out.replace(/\u00a0/g, ' ').replace(/^\n+|\n+$/g, '');
}

/**
 * Where in a mirror region's DOM text a flow range sits: the flat offsets a
 * `Range` needs — rows joined with '\n', anchor and caret clamped into the
 * region the range belongs to.
 */
export function mirrorRangeOffsets(
  mirror: MirrorRegion,
  range: FlowRange,
): { anchor: number; caret: number } | null {
  const { region, rows } = mirror;
  if (rows.length === 0) return null;

  const rowStart = region.startRow;
  const rowOffset = new Array<number>(rows.length + 1).fill(0);
  for (let i = 0; i < rows.length; i++) {
    rowOffset[i + 1] = rowOffset[i] + rows[i].text.length + (i < rows.length - 1 ? 1 : 0);
  }

  const cellToOffset = (cell: { col: number; row: number }): number => {
    const clampedRow = Math.max(region.startRow, Math.min(region.endRow, cell.row));
    const clampedCol = Math.max(region.startCol, Math.min(region.endCol, cell.col));
    const ri = clampedRow - rowStart;
    return rowOffset[ri] + rows[ri].colCharStart[clampedCol - region.startCol];
  };

  return { anchor: cellToOffset(range.anchor), caret: cellToOffset(range.caret) };
}
