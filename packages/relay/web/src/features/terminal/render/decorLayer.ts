// The layer above the text: search match highlights, the selection highlight,
// the underline of a hovered link, and the sliding caret. Redrawn whole, and
// only when one of them changes or the viewport moves.

import type { SearchMatchSpan, TerminalSearchMatch } from '@/features/terminal/find/terminalSearch';
import type { SlidingCaret } from './caretGlide';
import type { ThemeColors } from './colors';
import { CursorShape, paintCursorShape } from './cursor';
import type { LinkEvent, RenderDimensions } from './xtermInternals';

export interface SelectionRange {
  start: [number, number];
  end: [number, number];
  columnSelectMode: boolean;
}

export interface DecorView {
  dims: RenderDimensions['device'];
  rows: number;
  cols: number;
  ydisp: number;
  colors: ThemeColors;
  focused: boolean;
  dpr: number;
  cursorWidth: number;
  /** A caret sliding between cells; see CaretGlide. */
  caret?: SlidingCaret | null;
}

/** Translucent warm highlight for non-active matches; text underneath stays legible. */
const SEARCH_MATCH_FILL = 'rgba(249, 226, 175, 0.26)';
/** Stronger accent highlight and outline for the currently focused match. */
const SEARCH_ACTIVE_FILL = 'rgba(250, 179, 135, 0.48)';
const SEARCH_ACTIVE_STROKE = 'rgba(250, 179, 135, 0.95)';

function expandMatchSpans(match: TerminalSearchMatch, cols: number): readonly SearchMatchSpan[] {
  if (match.segments && match.segments.length > 0) return match.segments;
  if (match.length <= 0 || cols <= 0 || match.col >= cols) return [];
  if (match.col + match.length <= cols) return [match];
  const spans: SearchMatchSpan[] = [];
  let row = match.row;
  let col = Math.max(0, match.col);
  let remaining = match.length;
  while (remaining > 0) {
    const take = Math.min(remaining, cols - col);
    spans.push({ row, col, length: take });
    remaining -= take;
    row += 1;
    col = 0;
  }
  return spans;
}

export class DecorLayer {
  readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private selection: SelectionRange | null = null;
  private searchMatches: readonly TerminalSearchMatch[] = [];
  private activeSearchIndex = -1;
  /** The hovered link, while xterm shows its underline. */
  link: LinkEvent | null = null;

  constructor(document: Document) {
    this.canvas = document.createElement('canvas');
    this.canvas.classList.add('xterm-decor-layer');
    this.canvas.style.zIndex = '2';
    const ctx = this.canvas.getContext('2d');
    if (!ctx) throw new Error('2D canvas unavailable');
    this.ctx = ctx;
  }

  /** An empty selection (start and end on one cell) draws nothing. */
  setSelection(
    start: [number, number] | undefined,
    end: [number, number] | undefined,
    columnSelectMode: boolean,
  ): void {
    this.selection =
      start && end && !(start[0] === end[0] && start[1] === end[1])
        ? { start: [start[0], start[1]], end: [end[0], end[1]], columnSelectMode }
        : null;
  }

  /** Stores buffer-absolute search matches and the currently active index. */
  setSearchMatches(matches: readonly TerminalSearchMatch[], activeIndex: number): void {
    this.searchMatches = matches;
    this.activeSearchIndex = activeIndex;
  }

  paint({ dims, rows, cols, ydisp, colors, focused, dpr, cursorWidth, caret }: DecorView): void {
    const ctx = this.ctx;
    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    if (!dims.cell.width || !rows) return;
    const { selection, link } = this;
    const fill = (x: number, y: number, w: number, h: number) =>
      ctx.fillRect(
        x * dims.cell.width,
        y * dims.cell.height,
        w * dims.cell.width,
        h * dims.cell.height,
      );

    if (this.searchMatches.length > 0) {
      const activeSpans: Array<{ x: number; y: number; w: number }> = [];
      ctx.fillStyle = SEARCH_MATCH_FILL;
      for (let i = 0; i < this.searchMatches.length; i++) {
        const match = this.searchMatches[i];
        const isActive = i === this.activeSearchIndex;
        for (const span of expandMatchSpans(match, cols)) {
          const viewRow = span.row - ydisp;
          if (viewRow < 0 || viewRow >= rows) continue;
          const startCol = Math.max(0, span.col);
          const endCol = Math.min(cols, span.col + span.length);
          if (endCol <= startCol) continue;
          const width = endCol - startCol;
          if (isActive) {
            activeSpans.push({ x: startCol, y: viewRow, w: width });
          } else {
            fill(startCol, viewRow, width, 1);
          }
        }
      }
      if (activeSpans.length > 0) {
        const strokeWidth = Math.max(1, dpr);
        const inset = strokeWidth / 2;
        ctx.fillStyle = SEARCH_ACTIVE_FILL;
        ctx.strokeStyle = SEARCH_ACTIVE_STROKE;
        ctx.lineWidth = strokeWidth;
        for (const span of activeSpans) {
          fill(span.x, span.y, span.w, 1);
          ctx.strokeRect(
            span.x * dims.cell.width + inset,
            span.y * dims.cell.height + inset,
            Math.max(0, span.w * dims.cell.width - strokeWidth),
            Math.max(0, dims.cell.height - strokeWidth),
          );
        }
      }
    }

    if (selection) {
      const startRow = selection.start[1] - ydisp;
      const endRow = selection.end[1] - ydisp;
      const cappedStart = Math.max(startRow, 0);
      const cappedEnd = Math.min(endRow, rows - 1);
      if (cappedStart < rows && cappedEnd >= 0) {
        ctx.fillStyle = (
          focused
            ? colors.selectionBackgroundTransparent
            : colors.selectionInactiveBackgroundTransparent
        ).css;
        if (selection.columnSelectMode) {
          fill(
            selection.start[0],
            cappedStart,
            selection.end[0] - selection.start[0],
            cappedEnd - cappedStart + 1,
          );
        } else {
          const startCol = startRow === cappedStart ? selection.start[0] : 0;
          const firstEnd = cappedStart === endRow ? selection.end[0] : cols;
          fill(startCol, cappedStart, firstEnd - startCol, 1);
          fill(0, cappedStart + 1, cols, Math.max(cappedEnd - cappedStart - 1, 0));
          if (cappedStart !== cappedEnd) {
            fill(0, cappedEnd, endRow === cappedEnd ? selection.end[0] : cols, 1);
          }
        }
      }
    }

    if (link) {
      ctx.fillStyle =
        link.fg === 257
          ? colors.background.css
          : link.fg !== undefined && link.fg < 256
            ? (colors.ansi[link.fg]?.css ?? colors.foreground.css)
            : colors.foreground.css;
      const underline = (x: number, y: number, w: number) =>
        ctx.fillRect(
          x * dims.cell.width,
          (y + 1) * dims.cell.height - dpr - 1,
          w * dims.cell.width,
          dpr,
        );
      if (link.y1 === link.y2) {
        underline(link.x1, link.y1, link.x2 - link.x1);
      } else {
        underline(link.x1, link.y1, link.cols - link.x1);
        for (let y = link.y1 + 1; y < link.y2; y++) underline(0, y, link.cols);
        underline(0, link.y2, link.x2);
      }
    }

    if (caret) {
      const px = Math.round(caret.x * dims.cell.width);
      const py = caret.y * dims.cell.height;
      if (caret.shape === CursorShape.BLOCK) {
        ctx.fillStyle = caret.css;
        ctx.fillRect(px, py, dims.cell.width, dims.cell.height);
      } else {
        paintCursorShape(ctx, dims, px, py, dims.cell.width, caret.shape, {
          css: caret.css,
          dpr,
          cursorWidth,
        });
      }
    }
  }
}
