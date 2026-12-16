// Pure search engine over xterm's active buffer (scrollback + viewport).
// Logical lines are reconstructed across soft-wrapped rows while preserving
// exact (row, col, cellWidth) coordinates for CJK wide characters, surrogate
// pairs, and matches that cross a wrap boundary.

interface SearchableCell {
  getWidth(): number;
  getChars(): string;
}

interface SearchableLine {
  readonly isWrapped: boolean;
  readonly length: number;
  getCell(col: number, cell?: SearchableCell): SearchableCell | undefined;
  translateToString(trimRight?: boolean): string;
}

export interface SearchableBuffer {
  readonly length: number;
  readonly viewportY?: number;
  getLine(y: number): SearchableLine | undefined;
  getNullCell?(): SearchableCell;
}

export interface SearchMatchSpan {
  /** 0-based absolute buffer row (scrollback + viewport). */
  row: number;
  /** 0-based starting column in terminal cells. */
  col: number;
  /** Width of this span in terminal cells. */
  length: number;
}

export interface TerminalSearchMatch extends SearchMatchSpan {
  /**
   * Per-row cell spans when a match crosses one or more wrapped line boundaries.
   * Omitted for single-row matches so `{ row, col, length }` is sufficient on its own.
   */
  segments?: readonly SearchMatchSpan[];
}

export interface TerminalSearchOptions {
  caseSensitive?: boolean;
  regex?: boolean;
}

export interface TerminalSearchResult {
  matches: TerminalSearchMatch[];
  error: string | null;
}

/** Cap matches to keep pathological patterns like `.` on deep scrollback responsive. */
const MAX_SEARCH_MATCHES = 10_000;

const REGEXP_SPECIAL = /[.*+?^${}()|[\]\\]/g;

function escapeRegExp(literal: string): string {
  return literal.replace(REGEXP_SPECIAL, '\\$&');
}

function advanceCodePoint(text: string, index: number): number {
  const code = text.charCodeAt(index);
  // Skip both halves of a surrogate pair so lastIndex never lands mid-character.
  if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
    return index + 2;
  }
  return index + 1;
}

interface LogicalLine {
  text: string;
  charRows: number[];
  charCols: number[];
  charWidths: number[];
}

function findLastContentCol(
  line: SearchableLine,
  reusableCell: SearchableCell | undefined,
): number {
  for (let col = line.length - 1; col >= 0; col--) {
    const cell = line.getCell(col, reusableCell);
    if (!cell) continue;
    if (cell.getWidth() > 0 && cell.getChars().length > 0) return col;
  }
  return -1;
}

function readLogicalLine(
  buffer: SearchableBuffer,
  startRow: number,
  reusableCell: SearchableCell | undefined,
): { logical: LogicalLine; nextRow: number } {
  const parts: string[] = [];
  const charRows: number[] = [];
  const charCols: number[] = [];
  const charWidths: number[] = [];

  let row = startRow;
  while (row < buffer.length) {
    const line = buffer.getLine(row);
    if (!line) {
      row++;
      break;
    }
    if (row > startRow && !line.isWrapped) break;

    if (typeof line.getCell === 'function') {
      const lastCol = findLastContentCol(line, reusableCell);
      for (let col = 0; col <= lastCol; col++) {
        const cell = line.getCell(col, reusableCell);
        if (!cell) continue;
        const width = cell.getWidth();
        // Width-0 cells are the trailing half of a preceding wide glyph.
        if (width === 0) continue;
        const raw = cell.getChars();
        const chars = raw.length > 0 ? raw : ' ';
        parts.push(chars);
        for (let i = 0; i < chars.length; i++) {
          charRows.push(row);
          charCols.push(col);
          charWidths.push(width);
        }
      }
    } else {
      const fallback = line.translateToString(true);
      parts.push(fallback);
      for (let i = 0; i < fallback.length; i++) {
        charRows.push(row);
        charCols.push(i);
        charWidths.push(1);
      }
    }

    row++;
  }

  return {
    logical: { text: parts.join(''), charRows, charCols, charWidths },
    nextRow: row,
  };
}

function buildMatch(
  logical: LogicalLine,
  startIdx: number,
  endIdx: number,
): TerminalSearchMatch | null {
  const { charRows, charCols, charWidths } = logical;
  const segments: SearchMatchSpan[] = [];
  let prevRow = -1;
  let prevCol = -1;
  let totalLength = 0;

  for (let i = startIdx; i < endIdx; i++) {
    const row = charRows[i];
    const col = charCols[i];
    const width = charWidths[i];
    if (row === undefined || col === undefined || width === undefined) continue;
    // Surrogate pairs and combining sequences occupy one cell across multiple UTF-16 units.
    if (row === prevRow && col === prevCol) continue;
    prevRow = row;
    prevCol = col;
    totalLength += width;

    const current = segments[segments.length - 1];
    if (current && current.row === row) {
      current.length = col + width - current.col;
    } else {
      segments.push({ row, col, length: width });
    }
  }

  if (segments.length === 0) return null;
  const first = segments[0];
  if (segments.length === 1) {
    return { row: first.row, col: first.col, length: first.length };
  }
  return { row: first.row, col: first.col, length: totalLength, segments };
}

/**
 * Searches all rows in `buffer` (scrollback + viewport) for `query`.
 * Never throws on invalid regular expressions; returns `{ matches: [], error }` instead.
 */
export function searchTerminalBuffer(
  buffer: SearchableBuffer | null | undefined,
  query: string,
  options: TerminalSearchOptions = {},
): TerminalSearchResult {
  if (!buffer || query.length === 0) {
    return { matches: [], error: null };
  }

  const flags = options.caseSensitive ? 'g' : 'gi';
  const source = options.regex ? query : escapeRegExp(query);
  let pattern: RegExp;
  try {
    pattern = new RegExp(source, flags);
  } catch (err) {
    return {
      matches: [],
      error: err instanceof Error ? err.message : 'Invalid regular expression',
    };
  }

  const matches: TerminalSearchMatch[] = [];
  const reusableCell = buffer.getNullCell?.();
  let row = 0;

  while (row < buffer.length && matches.length < MAX_SEARCH_MATCHES) {
    const { logical, nextRow } = readLogicalLine(buffer, row, reusableCell);
    row = nextRow;
    if (logical.text.length === 0) continue;

    pattern.lastIndex = 0;
    let found = pattern.exec(logical.text);
    while (found !== null && matches.length < MAX_SEARCH_MATCHES) {
      if (found[0].length === 0) {
        if (found.index >= logical.text.length) break;
        pattern.lastIndex = advanceCodePoint(logical.text, found.index);
      } else {
        const match = buildMatch(logical, found.index, found.index + found[0].length);
        if (match) matches.push(match);
      }
      found = pattern.exec(logical.text);
    }
  }

  return { matches, error: null };
}

/** Wrap-around next/previous match index navigation. */
export function stepSearchIndex(
  currentIndex: number,
  matchCount: number,
  direction: 'next' | 'prev',
): number {
  if (matchCount <= 0) return -1;
  if (currentIndex < 0 || currentIndex >= matchCount) {
    return direction === 'next' ? 0 : matchCount - 1;
  }
  return direction === 'next'
    ? (currentIndex + 1) % matchCount
    : (currentIndex - 1 + matchCount) % matchCount;
}

/**
 * Picks the most natural initial match for the visible viewport: the first
 * match currently on screen, otherwise the closest match above it, or the first
 * match overall.
 */
export function nearestMatchIndex(
  matches: readonly TerminalSearchMatch[],
  viewportTop: number,
  viewportRows: number,
): number {
  if (matches.length === 0) return -1;
  const viewportBottom = viewportTop + Math.max(1, viewportRows) - 1;
  let lastAbove = -1;
  for (let i = 0; i < matches.length; i++) {
    const row = matches[i].row;
    if (row >= viewportTop && row <= viewportBottom) return i;
    if (row < viewportTop) lastAbove = i;
  }
  return lastAbove >= 0 ? lastAbove : 0;
}

/** True on macOS browsers where Cmd+F is the native find shortcut. */
export function isMacPlatform(
  nav: { platform?: string; userAgent?: string } = typeof navigator !== 'undefined'
    ? navigator
    : {},
): boolean {
  return /mac/i.test(nav.platform ?? '') || /macintosh/i.test(nav.userAgent ?? '');
}
