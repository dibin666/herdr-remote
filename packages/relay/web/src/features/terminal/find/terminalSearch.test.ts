import { describe, expect, it } from 'vitest';
import { Terminal } from '@xterm/headless';
import {
  isMacPlatform,
  nearestMatchIndex,
  searchTerminalBuffer,
  stepSearchIndex,
} from './terminalSearch';

async function createBuffer(text: string, cols = 20, rows = 6, scrollback = 100) {
  const term = new Terminal({ cols, rows, scrollback, allowProposedApi: true });
  await new Promise<void>((resolve) => term.write(text, resolve));
  return term;
}

describe('terminalSearch', () => {
  it('supports case toggle, literal metacharacters, regex mode, and invalid/zero-width regex safely', async () => {
    const term = await createBuffer('Alpha a.b err-102 ERR-305\r\nalpha', 40);

    expect(searchTerminalBuffer(term.buffer.active, '')).toEqual({ matches: [], error: null });
    expect(searchTerminalBuffer(term.buffer.active, 'alpha').matches).toEqual([
      { row: 0, col: 0, length: 5 },
      { row: 1, col: 0, length: 5 },
    ]);
    expect(
      searchTerminalBuffer(term.buffer.active, 'alpha', { caseSensitive: true }).matches,
    ).toEqual([{ row: 1, col: 0, length: 5 }]);
    expect(searchTerminalBuffer(term.buffer.active, 'a.b').matches).toEqual([
      { row: 0, col: 6, length: 3 },
    ]);

    expect(searchTerminalBuffer(term.buffer.active, 'err-\\d+', { regex: true }).matches).toEqual([
      { row: 0, col: 10, length: 7 },
      { row: 0, col: 18, length: 7 },
    ]);
    expect(
      searchTerminalBuffer(term.buffer.active, 'err-\\d+', { regex: true, caseSensitive: true })
        .matches,
    ).toEqual([{ row: 0, col: 10, length: 7 }]);

    const invalid = searchTerminalBuffer(term.buffer.active, '[unterminated', { regex: true });
    expect(invalid.matches).toEqual([]);
    expect(invalid.error).toBeTruthy();

    expect(searchTerminalBuffer(term.buffer.active, '^', { regex: true }).matches).toEqual([]);
  });

  it('handles wrapped ASCII lines, CJK wide chars, wrap padding, and scrollback', async () => {
    const wrapped = await createBuffer('hello world\r\n123456789你好世界', 10, 6);
    expect(searchTerminalBuffer(wrapped.buffer.active, 'world').matches).toEqual([
      {
        row: 0,
        col: 6,
        length: 5,
        segments: [
          { row: 0, col: 6, length: 4 },
          { row: 1, col: 0, length: 1 },
        ],
      },
    ]);
    // 9 narrow digits + wide CJK on 10 cols leaves col 9 as wrap padding; 好世 is 4 cells wide.
    expect(searchTerminalBuffer(wrapped.buffer.active, '89你好').matches).toEqual([
      {
        row: 2,
        col: 7,
        length: 6,
        segments: [
          { row: 2, col: 7, length: 2 },
          { row: 3, col: 0, length: 4 },
        ],
      },
    ]);
    expect(searchTerminalBuffer(wrapped.buffer.active, '好世').matches).toEqual([
      { row: 3, col: 2, length: 4 },
    ]);

    const scroll = await createBuffer(
      Array.from({ length: 10 }, (_, i) => `log-${i}: needle`).join('\r\n'),
      30,
      4,
      50,
    );
    expect(scroll.buffer.active.baseY).toBeGreaterThan(0);
    const hits = searchTerminalBuffer(scroll.buffer.active, 'needle').matches;
    expect(hits).toHaveLength(10);
    expect(hits[0]).toEqual({ row: 0, col: 7, length: 6 });
    expect(hits[9]).toEqual({ row: 9, col: 7, length: 6 });
  });

  it('navigates with wrap-around, viewport affinity, and macOS detection', () => {
    expect(stepSearchIndex(-1, 0, 'next')).toBe(-1);
    expect(stepSearchIndex(3, 4, 'next')).toBe(0);
    expect(stepSearchIndex(0, 4, 'prev')).toBe(3);

    const matches = [
      { row: 2, col: 0, length: 3 },
      { row: 15, col: 0, length: 3 },
      { row: 30, col: 0, length: 3 },
    ];
    expect(nearestMatchIndex(matches, 12, 8)).toBe(1);
    expect(nearestMatchIndex(matches, 20, 6)).toBe(1);
    expect(nearestMatchIndex(matches, 0, 2)).toBe(0);

    expect(isMacPlatform({ platform: 'MacIntel', userAgent: '' })).toBe(true);
    expect(isMacPlatform({ platform: 'Linux x86_64', userAgent: 'Chrome/120' })).toBe(false);
  });
});
