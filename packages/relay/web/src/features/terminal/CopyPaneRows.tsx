/**
 * Memoized transparent row grid for one mobile copy pane.
 *
 * Kept separate from selection-state updates so locking sibling panes or
 * revealing the frozen canvas snapshot never reconciles text nodes inside an
 * active browser Range.
 */
import { memo } from 'react';
import { buildRowRuns, type GlyphWidthMetrics } from './copyLayout';
import type { MirrorRegion } from './copyMode';

export const CopyPaneRows = memo(function CopyPaneRows({
  mirror,
  cellWidth,
  cellHeight,
  metrics,
}: {
  mirror: MirrorRegion;
  cellWidth: number;
  cellHeight: number;
  metrics: GlyphWidthMetrics;
}) {
  const rowLetterSpacing = metrics.asciiLetterSpacing
    ? `${metrics.asciiLetterSpacing}px`
    : undefined;

  return (
    <>
      {mirror.rows.map((row, rowIndex) => {
        const preserveEdgeSpace =
          rowIndex < mirror.rows.length - 1 && mirror.rows[rowIndex + 1].isWrapped;
        const runs = buildRowRuns(row.cells, cellWidth, metrics, preserveEdgeSpace);
        return (
          <div
            // biome-ignore lint/suspicious/noArrayIndexKey: visual row index inside the fixed pane grid
            key={rowIndex}
            data-copy-row={rowIndex}
            className="terminal-copy-row absolute left-0 right-0 overflow-hidden whitespace-pre"
            style={{
              top: rowIndex * cellHeight,
              height: cellHeight,
              lineHeight: `${cellHeight}px`,
              letterSpacing: rowLetterSpacing,
            }}
          >
            {runs.map((run, runIndex) => {
              if (run.kind === 'ascii') return run.text;
              if (run.kind === 'inline') {
                return (
                  <span
                    // biome-ignore lint/suspicious/noArrayIndexKey: ordered runs within one visual row
                    key={runIndex}
                    className="terminal-copy-run"
                    style={{ letterSpacing: `${run.letterSpacing}px` }}
                  >
                    {run.text}
                  </span>
                );
              }
              return (
                <span
                  // biome-ignore lint/suspicious/noArrayIndexKey: ordered runs within one visual row
                  key={runIndex}
                  className="terminal-copy-run inline-block overflow-hidden align-top"
                  style={{
                    width: `${run.widthPx}px`,
                    height: `${cellHeight}px`,
                    lineHeight: `${cellHeight}px`,
                    letterSpacing: 0,
                  }}
                >
                  {run.text}
                </span>
              );
            })}
          </div>
        );
      })}
    </>
  );
});
