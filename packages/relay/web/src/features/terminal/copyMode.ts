/**
 * The text mirror behind seamless mobile copy: the visible buffer rendered as
 * transparent grid-aligned DOM text so the browser's own selection handles and
 * copy menu work directly over the full-color terminal canvas.
 */

import type { Terminal } from '@xterm/xterm';
import type { PaneRegion } from './paneSelection';

/** One visible terminal cell inside a mirrored row (continuation cells omitted). */
export interface MirrorCell {
  chars: string;
  width: 1 | 2;
  /** False when the buffer cell was never written (empty padding space). */
  written: boolean;
}

/** One mirrored row: its buffer row, wrap flag, and cell list. */
interface MirrorRow {
  bufferRow: number;
  isWrapped: boolean;
  cells: MirrorCell[];
}

/** A pane region rendered for the mirror, with its rows in buffer order. */
export interface MirrorRegion {
  region: PaneRegion;
  rows: MirrorRow[];
}

/**
 * Read the region's visible rows into `MirrorCell` entries preserving each
 * cell's grid width and written flag for exact DOM alignment.
 */
export function mirrorRegion(term: Terminal, region: PaneRegion): MirrorRegion {
  const active = term?.buffer?.active;
  const rows: MirrorRow[] = [];
  if (!active) return { region, rows };

  const width = region.endCol - region.startCol + 1;
  for (let row = region.startRow; row <= region.endRow; row++) {
    const line = active.getLine(row);
    const cells: MirrorCell[] = [];
    if (line) {
      for (let c = region.startCol; c <= region.endCol; c++) {
        if (c < line.length) {
          const cell = line.getCell(c);
          if (cell) {
            // A continuation cell (width 0) carries no glyph of its own —
            // appending a space would push the wide char's DOM twin out of
            // its two-column span.
            const cellWidth = cell.getWidth?.() ?? 1;
            if (cellWidth === 0) continue;
            const chars = cell.getChars();
            cells.push({
              chars: chars || ' ',
              width: cellWidth === 2 ? 2 : 1,
              written: chars !== '',
            });
            continue;
          }
        }
        cells.push({ chars: ' ', width: 1, written: false });
      }
    } else {
      for (let i = 0; i < width; i++) cells.push({ chars: ' ', width: 1, written: false });
    }
    rows.push({ bufferRow: row, isWrapped: line?.isWrapped === true, cells });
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
