/**
 * Cell-grid text alignment and full-color canvas snapshot helpers for seamless
 * mobile terminal selection.
 *
 * Canvas terminals paint every cell at exact `col * cellWidth`, whereas a flat
 * plain-text control lets CJK, emoji, symbols and fallback fonts drift off the
 * grid. Grouping each row into grid-calibrated inline runs keeps native word
 * selection intact while matching every glyph to its canvas cell slot.
 */

import type { MirrorCell } from './copyMode';

const PROBE_REPEAT = 10;
const MAX_GLYPH_CACHE_ENTRIES = 512;
const INLINE_MERGE_TOLERANCE_PX = 0.04;
const INLINE_BUCKET_PX = 0.05;
const MAX_INLINE_OVERFLOW_RATIO = 1.25;
const MIN_INLINE_WIDTH_RATIO = 0.25;

export type AlignedRun =
  | { kind: 'ascii'; text: string }
  | { kind: 'inline'; text: string; letterSpacing: number }
  | { kind: 'box'; text: string; widthPx: number };

export interface GlyphWidthMetrics {
  asciiAdvance: number;
  cjkAdvance: number;
  asciiLetterSpacing: number;
  cjkLetterSpacing: number;
  measure: (chars: string, cells: 1 | 2) => number;
}

export interface PaneSnapshotRect {
  relLeft: number;
  relTop: number;
  width: number;
  height: number;
}

function roundPx(value: number): number {
  return Math.round(value * 100) / 100;
}

function bucketPx(value: number): number {
  return Math.round(value / INLINE_BUCKET_PX) * INLINE_BUCKET_PX;
}

function isPlainAsciiCell(cell: MirrorCell): boolean {
  if (cell.width !== 1 || cell.chars.length !== 1) return false;
  const code = cell.chars.charCodeAt(0);
  return code >= 0x20 && code <= 0x7e;
}

function isCjkCodePoint(code: number): boolean {
  return (
    (code >= 0x2e80 && code <= 0x9fff) ||
    (code >= 0xac00 && code <= 0xd7af) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xff00 && code <= 0xffef)
  );
}

/** Measure DOM font advances matching the terminal's font stack and grid pitch. */
export function measureGlyphMetrics(
  fontFamily: string,
  fontSize: number,
  cellWidth: number,
): GlyphWidthMetrics {
  let asciiAdvance = cellWidth;
  let cjkAdvance = cellWidth * 2;
  let domMeasured = false;

  if (typeof document !== 'undefined' && document.body) {
    const probe = document.createElement('span');
    probe.style.cssText = [
      'position:fixed',
      'visibility:hidden',
      'pointer-events:none',
      'white-space:pre',
      'line-height:1',
      `font-size:${fontSize}px`,
      `font-family:${fontFamily}`,
      'font-weight:normal',
      'font-style:normal',
      'font-variant-ligatures:none',
      'font-kerning:none',
      'font-feature-settings:"liga" 0,"calt" 0',
      'text-spacing-trim:space-all',
    ].join(';');
    document.body.appendChild(probe);

    probe.textContent = '0'.repeat(PROBE_REPEAT);
    const asciiRect = probe.getBoundingClientRect();
    if (asciiRect.width > 0) {
      asciiAdvance = asciiRect.width / PROBE_REPEAT;
      domMeasured = true;
    }

    probe.textContent = '中'.repeat(PROBE_REPEAT);
    const cjkRect = probe.getBoundingClientRect();
    if (cjkRect.width > 0) cjkAdvance = cjkRect.width / PROBE_REPEAT;

    probe.remove();
  }

  let canvasCtx: CanvasRenderingContext2D | null = null;
  let asciiScale = 1;
  let cjkScale = 1;
  if (domMeasured && typeof document !== 'undefined') {
    try {
      const canvas = document.createElement('canvas');
      const ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.font = `${fontSize}px ${fontFamily}`;
        const canvasAscii = ctx.measureText('0').width;
        const canvasCjk = ctx.measureText('中').width;
        if (canvasAscii > 0) {
          canvasCtx = ctx;
          asciiScale = asciiAdvance / canvasAscii;
          cjkScale = canvasCjk > 0 ? cjkAdvance / canvasCjk : asciiScale;
        }
      }
    } catch {
      // Canvas measurement unavailable (e.g. headless test DOM); use probe fallbacks.
    }
  }

  const cache = new Map<string, number>();
  const measure = (chars: string, cells: 1 | 2): number => {
    const key = `${cells}:${chars}`;
    const cached = cache.get(key);
    if (cached !== undefined) return cached;

    let width = cells === 2 ? cjkAdvance : asciiAdvance;
    if (canvasCtx) {
      const raw = canvasCtx.measureText(chars).width;
      if (raw > 0) {
        const code = chars.codePointAt(0) ?? 0;
        const scale = cells === 2 && isCjkCodePoint(code) ? cjkScale : asciiScale;
        width = raw * scale;
      }
    }
    if (cache.size >= MAX_GLYPH_CACHE_ENTRIES) cache.clear();
    cache.set(key, width);
    return width;
  };

  return {
    asciiAdvance,
    cjkAdvance,
    asciiLetterSpacing: roundPx(cellWidth - asciiAdvance),
    cjkLetterSpacing: roundPx(cellWidth * 2 - cjkAdvance),
    measure,
  };
}

/**
 * Trim trailing empty padding cells while keeping any explicit trailing space
 * right at the pane's right edge before a soft-wrapped continuation row.
 */
export function rowTrimmedCells(
  cells: readonly MirrorCell[],
  preserveEdgeSpace: boolean,
): readonly MirrorCell[] {
  let end = cells.length;
  if (preserveEdgeSpace && end > 0 && cells[end - 1].written) {
    return cells;
  }
  while (end > 0) {
    const cell = cells[end - 1];
    if (cell.written && cell.chars !== ' ') break;
    end--;
  }
  return end === cells.length ? cells : cells.slice(0, end);
}

/** Group one row's trimmed cells into minimal pixel-aligned inline/box runs. */
export function buildRowRuns(
  cells: readonly MirrorCell[],
  cellWidth: number,
  metrics: GlyphWidthMetrics,
  preserveEdgeSpace: boolean,
): AlignedRun[] {
  const trimmed = rowTrimmedCells(cells, preserveEdgeSpace);
  if (trimmed.length === 0) return [];

  const runs: AlignedRun[] = [];
  const pushAscii = (text: string) => {
    const last = runs[runs.length - 1];
    if (last && last.kind === 'ascii') last.text += text;
    else runs.push({ kind: 'ascii', text });
  };
  const pushInline = (text: string, letterSpacing: number) => {
    const last = runs[runs.length - 1];
    if (last && last.kind === 'inline' && last.letterSpacing === letterSpacing) {
      last.text += text;
    } else {
      runs.push({ kind: 'inline', text, letterSpacing });
    }
  };

  for (const cell of trimmed) {
    if (isPlainAsciiCell(cell)) {
      pushAscii(cell.chars);
      continue;
    }

    const target = cell.width * cellWidth;
    const actual = metrics.measure(cell.chars, cell.width);
    const delta = roundPx(target - actual);

    if (Math.abs(delta - metrics.asciiLetterSpacing) <= INLINE_MERGE_TOLERANCE_PX) {
      pushAscii(cell.chars);
      continue;
    }

    if (actual > target * MAX_INLINE_OVERFLOW_RATIO || actual < target * MIN_INLINE_WIDTH_RATIO) {
      runs.push({ kind: 'box', text: cell.chars, widthPx: roundPx(target) });
      continue;
    }

    pushInline(cell.chars, roundPx(bucketPx(delta)));
  }

  return runs;
}

/**
 * Blit the live terminal's full-color canvas pixels for one pane onto `target`
 * at exact 1:1 device-pixel resolution so streaming output cannot desync the
 * frozen selection from what the user sees under the handles.
 */
export function capturePaneCanvasSnapshot(
  surface: HTMLElement | null,
  target: HTMLCanvasElement,
  rect: PaneSnapshotRect,
): boolean {
  if (!surface || rect.width <= 0 || rect.height <= 0) return false;
  const screen = (surface.querySelector('.xterm-screen') as HTMLElement | null) || surface;
  const textCanvas = screen.querySelector<HTMLCanvasElement>('canvas.xterm-text-layer');
  if (!textCanvas || textCanvas.width <= 0 || textCanvas.height <= 0) return false;

  const screenRect = screen.getBoundingClientRect();
  if (screenRect.width <= 0 || screenRect.height <= 0) return false;

  const scaleX = textCanvas.width / screenRect.width;
  const scaleY = textCanvas.height / screenRect.height;
  const sx = Math.max(0, Math.round(rect.relLeft * scaleX));
  const sy = Math.max(0, Math.round(rect.relTop * scaleY));
  const sw = Math.max(1, Math.min(textCanvas.width - sx, Math.round(rect.width * scaleX)));
  const sh = Math.max(1, Math.min(textCanvas.height - sy, Math.round(rect.height * scaleY)));
  if (sw <= 0 || sh <= 0) return false;

  let ctx: CanvasRenderingContext2D | null = null;
  try {
    target.width = sw;
    target.height = sh;
    ctx = target.getContext('2d', { alpha: false }) || target.getContext('2d');
    if (!ctx) return false;
    ctx.drawImage(textCanvas, sx, sy, sw, sh, 0, 0, sw, sh);

    const imageCanvas = screen.querySelector<HTMLCanvasElement>('canvas.xterm-image-layer');
    if (imageCanvas && imageCanvas.width > 0 && imageCanvas.height > 0) {
      const imgScaleX = imageCanvas.width / screenRect.width;
      const imgScaleY = imageCanvas.height / screenRect.height;
      const isx = Math.max(0, Math.round(rect.relLeft * imgScaleX));
      const isy = Math.max(0, Math.round(rect.relTop * imgScaleY));
      const isw = Math.max(
        1,
        Math.min(imageCanvas.width - isx, Math.round(rect.width * imgScaleX)),
      );
      const ish = Math.max(
        1,
        Math.min(imageCanvas.height - isy, Math.round(rect.height * imgScaleY)),
      );
      if (isw > 0 && ish > 0) {
        ctx.drawImage(imageCanvas, isx, isy, isw, ish, 0, 0, sw, sh);
      }
    }
    return true;
  } catch {
    // Missing or unreadable 2D context (e.g. jsdom); live canvas remains visible.
    target.width = 0;
    target.height = 0;
    return false;
  }
}
