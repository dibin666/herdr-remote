import { describe, expect, it } from 'vitest';
import { buildRowRuns, type GlyphWidthMetrics, rowTrimmedCells } from './copyLayout';
import type { MirrorCell } from './copyMode';

function cell(chars: string, width: 1 | 2 = 1, written = true): MirrorCell {
  return { chars, width, written };
}

function makeMetrics(
  cellWidth: number,
  overrides: { asciiAdvance?: number; cjkAdvance?: number; custom?: Record<string, number> } = {},
): GlyphWidthMetrics {
  const asciiAdvance = overrides.asciiAdvance ?? cellWidth;
  const cjkAdvance = overrides.cjkAdvance ?? cellWidth * 2;
  return {
    asciiAdvance,
    cjkAdvance,
    asciiLetterSpacing: Math.round((cellWidth - asciiAdvance) * 100) / 100,
    cjkLetterSpacing: Math.round((cellWidth * 2 - cjkAdvance) * 100) / 100,
    measure: (chars, cells) =>
      overrides.custom?.[chars] ?? (cells === 2 ? cjkAdvance : asciiAdvance),
  };
}

describe('copyLayout alignment', () => {
  it('trims unwritten trailing spaces while keeping interior indentation', () => {
    const cells = [
      cell(' ', 1, true),
      cell(' ', 1, true),
      cell('a', 1, true),
      cell(' ', 1, true),
      cell('b', 1, true),
      cell(' ', 1, false),
      cell(' ', 1, false),
    ];
    expect(
      rowTrimmedCells(cells, false)
        .map((c) => c.chars)
        .join(''),
    ).toBe('  a b');
  });

  it('preserves an explicit edge space only when continuing onto a wrapped row', () => {
    const cells = [cell('a'), cell('b'), cell(' ', 1, true)];
    expect(
      rowTrimmedCells(cells, false)
        .map((c) => c.chars)
        .join(''),
    ).toBe('ab');
    expect(
      rowTrimmedCells(cells, true)
        .map((c) => c.chars)
        .join(''),
    ).toBe('ab ');
  });

  it('keeps pure ASCII lines as one uninterrupted text run', () => {
    const cells = Array.from('echo hello', (ch) => cell(ch));
    const runs = buildRowRuns(cells, 8, makeMetrics(8, { asciiAdvance: 7.8 }), false);
    expect(runs).toEqual([{ kind: 'ascii', text: 'echo hello' }]);
  });

  it('coalesces CJK runs into one inline letter-spaced span when fallback advance differs', () => {
    const cells = [
      cell('e'),
      cell(' '),
      cell('编', 2),
      cell('译', 2),
      cell('成', 2),
      cell('功', 2),
      cell(' '),
      cell('o'),
      cell('k'),
    ];
    // Simulate PingFang SC fallback where CJK is 13.6px instead of 2 * 8px = 16px.
    const runs = buildRowRuns(cells, 8, makeMetrics(8, { cjkAdvance: 13.6 }), false);
    expect(runs).toEqual([
      { kind: 'ascii', text: 'e ' },
      { kind: 'inline', text: '编译成功', letterSpacing: 2.4 },
      { kind: 'ascii', text: ' ok' },
    ]);
  });

  it('merges combining or accented Latin characters into the surrounding ASCII word', () => {
    const cells = [cell('c'), cell('a'), cell('f'), cell('e\u0301')];
    const runs = buildRowRuns(
      cells,
      8,
      makeMetrics(8, { asciiAdvance: 7.9, custom: { 'e\u0301': 7.9 } }),
      false,
    );
    expect(runs).toEqual([{ kind: 'ascii', text: 'cafe\u0301' }]);
  });

  it('isolates oversized symbols and emoji into exact cell-width boxes so later columns never drift', () => {
    const cells = [cell('⏺', 1), cell(' '), cell('o'), cell('k'), cell(' '), cell('✅', 2)];
    const runs = buildRowRuns(cells, 8, makeMetrics(8, { custom: { '⏺': 13.5, '✅': 22 } }), false);
    expect(runs).toEqual([
      { kind: 'box', text: '⏺', widthPx: 8 },
      { kind: 'ascii', text: ' ok ' },
      { kind: 'box', text: '✅', widthPx: 16 },
    ]);
  });
});
