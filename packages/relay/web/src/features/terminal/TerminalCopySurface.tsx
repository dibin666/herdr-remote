/**
 * Transparent, grid-aligned DOM overlay that gives a canvas terminal seamless
 * native mobile text selection and copying without replacing the terminal with
 * an opaque plain-text control.
 */
import type { Terminal } from '@xterm/xterm';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import type { Translate } from '@/shared/i18n';
import { CopyPaneRows } from './CopyPaneRows';
import { capturePaneCanvasSnapshot, measureGlyphMetrics } from './copyLayout';
import { extractPaneSelectionText, type MirrorRegion, mirrorRegion } from './copyMode';
import {
  clearNativeCopySelection,
  nativeCopySelection,
  TERMINAL_TOUCH_DRAG_THRESHOLD_PX,
} from './nativeCopy';
import { paneRegions } from './paneSelection';
import { measureCellDimensions } from './terminalFit';

/** Buffer-quiet interval before the invisible mirror rows are refreshed. */
const MIRROR_REFRESH_MS = 100;
/**
 * Stationary hold threshold before freezing the mirror and preparing a full-color
 * canvas snapshot. Long enough that ordinary taps and scroll swipes pay zero
 * freeze/snapshot cost, yet well before OS long-press triggers (~400-500ms).
 */
const HOLD_FREEZE_MS = 180;
/**
 * Grace window after `pointercancel` on a held press so Android Chrome's
 * handoff from pointer events to native selection handles never drops the freeze.
 */
const CANCEL_GRACE_MS = 160;

interface RegionLayout {
  mirror: MirrorRegion;
  top: number;
  left: number;
  relTop: number;
  relLeft: number;
  width: number;
  height: number;
  key: string;
}

interface SnapshotBox {
  key: string;
  top: number;
  left: number;
  width: number;
  height: number;
}

export function TerminalCopySurface({
  term,
  surface,
  container,
  t,
  onSelectionChange,
}: {
  term: Terminal;
  surface: HTMLElement | null;
  container: HTMLElement | null;
  t: Translate;
  onSelectionChange: (active: boolean) => void;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const snapshotCanvasRef = useRef<HTMLCanvasElement>(null);
  const layoutRef = useRef<{
    regions: RegionLayout[];
    cellWidth: number;
    cellHeight: number;
  } | null>(null);
  const dirtyRef = useRef(false);
  const frozenRef = useRef(false);
  const refreshTimerRef = useRef<number | null>(null);
  const holdTimerRef = useRef<number | null>(null);
  const graceTimerRef = useRef<number | null>(null);
  const pressRef = useRef<{ paneKey: string; x: number; y: number; held: boolean } | null>(null);
  const selectedPaneKeyRef = useRef<string | null>(null);
  const snapshotCapturedKeyRef = useRef<string | null>(null);

  const [revision, setRevision] = useState(0);
  const [fontRevision, setFontRevision] = useState(0);
  const [lockedPaneKey, setLockedPaneKey] = useState<string | null>(null);
  const [selectedPaneKey, setSelectedPaneKey] = useState<string | null>(null);
  const [snapshotBox, setSnapshotBox] = useState<SnapshotBox | null>(null);

  const cancelHoldTimer = useCallback(() => {
    if (holdTimerRef.current !== null) {
      window.clearTimeout(holdTimerRef.current);
      holdTimerRef.current = null;
    }
  }, []);

  const clearGraceTimer = useCallback(() => {
    if (graceTimerRef.current !== null) {
      window.clearTimeout(graceTimerRef.current);
      graceTimerRef.current = null;
    }
  }, []);

  const releaseSnapshot = useCallback(() => {
    snapshotCapturedKeyRef.current = null;
    const canvas = snapshotCanvasRef.current;
    if (canvas && (canvas.width !== 0 || canvas.height !== 0)) {
      canvas.width = 0;
      canvas.height = 0;
    }
    setSnapshotBox(null);
  }, []);

  const captureSnapshotFor = useCallback(
    (paneKey: string) => {
      const canvas = snapshotCanvasRef.current;
      const region = layoutRef.current?.regions.find((item) => item.key === paneKey);
      if (!canvas || !region) return;
      if (
        capturePaneCanvasSnapshot(surface, canvas, {
          relLeft: region.relLeft,
          relTop: region.relTop,
          width: region.width,
          height: region.height,
        })
      ) {
        snapshotCapturedKeyRef.current = paneKey;
        setSnapshotBox({
          key: paneKey,
          top: region.top,
          left: region.left,
          width: region.width,
          height: region.height,
        });
      }
    },
    [surface],
  );

  // Buffer churn during a scroll swipe arrives every frame; wait for a quiet
  // trailing edge before rewriting the invisible text layer.
  const refresh = useCallback(() => {
    dirtyRef.current = true;
    if (refreshTimerRef.current !== null) window.clearTimeout(refreshTimerRef.current);
    refreshTimerRef.current = window.setTimeout(() => {
      refreshTimerRef.current = null;
      const root = rootRef.current;
      if (frozenRef.current || (root && nativeCopySelection(root))) return;
      dirtyRef.current = false;
      setRevision((value) => value + 1);
    }, MIRROR_REFRESH_MS);
  }, []);

  // Catch up synchronously before a press or freeze only when output arrived
  // since the last mirror sync.
  const refreshNowIfDirty = useCallback(() => {
    if (!dirtyRef.current && refreshTimerRef.current === null) return;
    if (refreshTimerRef.current !== null) {
      window.clearTimeout(refreshTimerRef.current);
      refreshTimerRef.current = null;
    }
    const root = rootRef.current;
    if (frozenRef.current || (root && nativeCopySelection(root))) return;
    dirtyRef.current = false;
    flushSync(() => setRevision((value) => value + 1));
  }, []);

  const readSelection = useCallback(() => {
    const root = rootRef.current;
    const pane = root ? nativeCopySelection(root) : null;
    if (pane) {
      clearGraceTimer();
      const sel = window.getSelection?.();
      if (sel && sel.rangeCount > 0) {
        const range = sel.getRangeAt(0);
        // Confine browser "Select All" strictly to the active pane so sibling
        // panes and app chrome cannot highlight or leak into the selection.
        if (!pane.contains(range.startContainer) || !pane.contains(range.endContainer)) {
          const clamped = document.createRange();
          clamped.selectNodeContents(pane);
          sel.removeAllRanges();
          sel.addRange(clamped);
        }
      }
      const paneKey = pane.dataset.copyPaneKey ?? null;
      frozenRef.current = true;
      selectedPaneKeyRef.current = paneKey;
      if (paneKey && snapshotCapturedKeyRef.current !== paneKey) {
        captureSnapshotFor(paneKey);
      }
      setLockedPaneKey(paneKey);
      setSelectedPaneKey(paneKey);
      onSelectionChange(true);
      return;
    }

    selectedPaneKeyRef.current = null;
    setSelectedPaneKey(null);
    onSelectionChange(false);
    if (!pressRef.current?.held && graceTimerRef.current === null) {
      frozenRef.current = false;
      setLockedPaneKey(null);
      releaseSnapshot();
      if (dirtyRef.current) refresh();
    }
  }, [captureSnapshotFor, clearGraceTimer, onSelectionChange, refresh, releaseSnapshot]);

  useEffect(() => {
    const render = term.onRender(refresh);
    // The custom canvas renderer can paint without xterm's public render event.
    const parsed = term.onWriteParsed(refresh);
    const scroll = term.onScroll(refresh);
    const resize = term.onResize(() => {
      const root = rootRef.current;
      if (root) clearNativeCopySelection(root);
      cancelHoldTimer();
      clearGraceTimer();
      pressRef.current = null;
      frozenRef.current = false;
      selectedPaneKeyRef.current = null;
      releaseSnapshot();
      setLockedPaneKey(null);
      setSelectedPaneKey(null);
      onSelectionChange(false);
      refresh();
    });
    const fonts = document.fonts;
    const onFontsLoaded = () => {
      setFontRevision((value) => value + 1);
      refresh();
    };
    const onCopy = (event: ClipboardEvent) => {
      const root = rootRef.current;
      if (!root || !event.clipboardData) return;
      const pane = nativeCopySelection(root);
      if (!pane) return;
      const sel = window.getSelection?.();
      if (!sel || sel.isCollapsed || sel.rangeCount === 0) return;
      const paneKey = pane.dataset.copyPaneKey;
      const region = layoutRef.current?.regions.find((item) => item.key === paneKey);
      if (!region) return;
      const text = extractPaneSelectionText(pane, region.mirror, sel.getRangeAt(0));
      if (!text) return;
      event.clipboardData.setData('text/plain', text);
      event.preventDefault();
      event.stopPropagation();
    };

    document.addEventListener('selectionchange', readSelection);
    document.addEventListener('copy', onCopy, true);
    fonts?.addEventListener?.('loadingdone', onFontsLoaded);
    refresh();
    return () => {
      render.dispose();
      parsed.dispose();
      scroll.dispose();
      resize.dispose();
      document.removeEventListener('selectionchange', readSelection);
      document.removeEventListener('copy', onCopy, true);
      fonts?.removeEventListener?.('loadingdone', onFontsLoaded);
      if (refreshTimerRef.current !== null) window.clearTimeout(refreshTimerRef.current);
      refreshTimerRef.current = null;
      cancelHoldTimer();
      clearGraceTimer();
      if (rootRef.current) clearNativeCopySelection(rootRef.current);
      releaseSnapshot();
      onSelectionChange(false);
    };
  }, [
    term,
    cancelHoldTimer,
    clearGraceTimer,
    onSelectionChange,
    readSelection,
    refresh,
    releaseSnapshot,
  ]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: revision invalidates the mutable xterm buffer and measured geometry
  const layout = useMemo(() => {
    const screen = (surface?.querySelector('.xterm-screen') as HTMLElement | null) || surface;
    if (!screen || !container) return null;
    const cell = measureCellDimensions(term);
    if (cell.cellWidth <= 0 || cell.cellHeight <= 0) return null;
    const screenRect = screen.getBoundingClientRect();
    const containerRect = container.getBoundingClientRect();
    const viewportY = term.buffer.active.viewportY;
    const regions: RegionLayout[] = [];
    for (const region of paneRegions(term)) {
      const row = region.startRow - viewportY;
      const relTop = row * cell.cellHeight;
      const relLeft = region.startCol * cell.cellWidth;
      regions.push({
        mirror: mirrorRegion(term, region),
        top: screenRect.top - containerRect.top + relTop,
        left: screenRect.left - containerRect.left + relLeft,
        relTop,
        relLeft,
        width: (region.endCol - region.startCol + 1) * cell.cellWidth,
        height: (region.endRow - region.startRow + 1) * cell.cellHeight,
        // A buffer scroll must not replace the element holding the touch.
        key: `${region.startCol}:${region.endCol}:${row}`,
      });
    }
    return { regions, cellWidth: cell.cellWidth, cellHeight: cell.cellHeight };
  }, [term, surface, container, revision, fontRevision]);

  layoutRef.current = layout;

  const family = term.options.fontFamily || 'monospace';
  const baseFontSize = term.options.fontSize || 14;
  const cellWidth = layout?.cellWidth || 0;
  // biome-ignore lint/correctness/useExhaustiveDependencies: a loaded font can change its advance without changing its family name
  const metrics = useMemo(
    () => measureGlyphMetrics(family, baseFontSize, cellWidth),
    [family, baseFontSize, cellWidth, fontRevision],
  );

  const prepare = (paneKey: string, point: { clientX: number; clientY: number }) => {
    clearGraceTimer();
    cancelHoldTimer();
    refreshNowIfDirty();
    pressRef.current = { paneKey, x: point.clientX, y: point.clientY, held: false };
    holdTimerRef.current = window.setTimeout(() => {
      holdTimerRef.current = null;
      const press = pressRef.current;
      if (!press || press.paneKey !== paneKey) return;
      refreshNowIfDirty();
      press.held = true;
      frozenRef.current = true;
      setLockedPaneKey(paneKey);
      captureSnapshotFor(paneKey);
    }, HOLD_FREEZE_MS);
  };

  const release = (fromCancel = false) => {
    cancelHoldTimer();
    const wasHeld = pressRef.current?.held === true;
    pressRef.current = null;
    const root = rootRef.current;
    if (fromCancel && wasHeld && !(root && nativeCopySelection(root))) {
      clearGraceTimer();
      graceTimerRef.current = window.setTimeout(() => {
        graceTimerRef.current = null;
        readSelection();
      }, CANCEL_GRACE_MS);
      return;
    }
    readSelection();
  };

  const move = (point: { clientX: number; clientY: number }) => {
    const press = pressRef.current;
    if (
      press &&
      !selectedPaneKeyRef.current &&
      Math.hypot(point.clientX - press.x, point.clientY - press.y) >
        TERMINAL_TOUCH_DRAG_THRESHOLD_PX
    ) {
      release(false);
    }
  };

  const usesPointerEvents = typeof window.PointerEvent !== 'undefined';
  const showSnapshot = Boolean(
    selectedPaneKey && snapshotBox && snapshotBox.key === selectedPaneKey,
  );

  if (!layout) return null;
  return (
    <div
      ref={rootRef}
      data-testid="terminal-copy-surface"
      className="pointer-events-none absolute inset-0 z-20"
    >
      <canvas
        ref={snapshotCanvasRef}
        data-testid="terminal-copy-snapshot"
        width={0}
        height={0}
        className="pointer-events-none absolute z-0"
        style={{
          display: showSnapshot ? 'block' : 'none',
          top: snapshotBox?.top ?? 0,
          left: snapshotBox?.left ?? 0,
          width: snapshotBox?.width ?? 0,
          height: snapshotBox?.height ?? 0,
        }}
      />
      {layout.regions.map((region) => {
        const locked = lockedPaneKey !== null && lockedPaneKey !== region.key;
        return (
          <section
            key={region.key}
            data-testid="terminal-copy-pane"
            data-terminal-copy-pane=""
            data-copy-pane-key={region.key}
            data-copy-locked={locked ? 'true' : undefined}
            aria-label={t('clipboard.nativeCopyRegion')}
            className="terminal-copy-pane absolute z-10 overflow-hidden"
            style={{
              top: region.top,
              left: region.left,
              width: region.width,
              height: region.height,
              fontSize: baseFontSize,
              lineHeight: `${layout.cellHeight}px`,
              fontFamily: family,
              fontWeight: 'normal',
              fontStyle: 'normal',
              pointerEvents: locked ? 'none' : 'auto',
              userSelect: locked ? 'none' : 'text',
              WebkitUserSelect: locked ? 'none' : 'text',
              WebkitTouchCallout: locked ? 'none' : 'default',
              touchAction: 'none',
            }}
            onPointerDown={(event) => {
              if (event.pointerType === 'mouse') return;
              if (event.isPrimary) prepare(region.key, event);
              else release(false);
            }}
            onPointerMove={(event) => {
              if (event.pointerType !== 'mouse') move(event);
            }}
            onPointerUp={() => release(false)}
            onPointerCancel={() => release(true)}
            onTouchStart={(event) => {
              if (!usesPointerEvents && event.touches.length === 1)
                prepare(region.key, event.touches[0]);
            }}
            onTouchMove={(event) => {
              if (!usesPointerEvents && event.touches.length === 1) move(event.touches[0]);
            }}
            onTouchEnd={() => {
              if (!usesPointerEvents) release(false);
            }}
            onTouchCancel={() => {
              if (!usesPointerEvents) release(true);
            }}
          >
            <CopyPaneRows
              mirror={region.mirror}
              cellWidth={layout.cellWidth}
              cellHeight={layout.cellHeight}
              metrics={metrics}
            />
          </section>
        );
      })}
    </div>
  );
}
