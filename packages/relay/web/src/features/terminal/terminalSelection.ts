/**
 * Pure coordinate resolution mapping viewport points to terminal buffer cells.
 * Reuses `measureCellDimensions` and `screenToLogicalCoords` to stay identical
 * with `touchMouseAdapter`'s coordinate resolution.
 */

import type { Terminal } from '@xterm/xterm';
import { measureCellDimensions, screenToLogicalCoords } from './terminalFit';

export interface SelectionPoint {
  clientX: number;
  clientY: number;
}

export interface TerminalCellCoords {
  col: number;
  bufferRow: number;
}

/**
 * Converts a viewport point into terminal grid coordinates (0-based column
 * and absolute buffer row).
 */
export function pointToCell(
  point: SelectionPoint,
  term: Terminal,
  screenEl?: HTMLElement | null,
  scale: number = 1.0,
): TerminalCellCoords | null {
  if (!term?.buffer?.active || term.cols <= 0 || term.rows <= 0) {
    return null;
  }

  const screen =
    screenEl ||
    (term.element?.querySelector('.xterm-screen') as HTMLElement | null) ||
    (term.element as HTMLElement | null);

  if (!screen || typeof screen.getBoundingClientRect !== 'function') {
    return null;
  }

  const rect = screen.getBoundingClientRect();
  const logical = screenToLogicalCoords(point.clientX, point.clientY, rect, scale);
  const cell = measureCellDimensions(term);

  if (cell.cellWidth <= 0 || cell.cellHeight <= 0) {
    return null;
  }

  const width = Math.max(1, rect.width || term.cols * cell.cellWidth);
  const height = Math.max(1, rect.height || term.rows * cell.cellHeight);
  const x = Math.max(0, Math.min(width - 1, logical.clientX - rect.left));
  const y = Math.max(0, Math.min(height - 1, logical.clientY - rect.top));

  const col = Math.max(0, Math.min(term.cols - 1, Math.floor(x / cell.cellWidth)));
  const visibleRow = Math.max(0, Math.min(term.rows - 1, Math.floor(y / cell.cellHeight)));

  const viewportY = term.buffer.active.viewportY ?? 0;
  const bufferRow = viewportY + visibleRow;

  return { col, bufferRow };
}
