// State, live buffer syncing, smooth scrolling, and desktop shortcut handling
// for the terminal Find bar.

import type { Terminal } from '@xterm/xterm';
import { type RefObject, useCallback, useEffect, useRef, useState } from 'react';
import { isEventFromTerminal } from '@/shared/keys/dialogEscape';
import type { AttachedRenderer } from '@/features/terminal/terminalRenderer';
import {
  isMacPlatform,
  nearestMatchIndex,
  searchTerminalBuffer,
  stepSearchIndex,
  type TerminalSearchMatch,
} from './terminalSearch';

/** Coalesce live terminal output/resize re-searches while the Find bar is open. */
const FIND_REFRESH_DEBOUNCE_MS = 120;

function scrollMatchIntoView(term: Terminal | null, match: TerminalSearchMatch | undefined): void {
  if (!term || !match || typeof term.scrollToLine !== 'function') return;
  const active = term.buffer?.active;
  if (!active) return;
  const rows = Math.max(1, term.rows || 1);
  const viewportY = active.viewportY ?? 0;
  if (match.row >= viewportY && match.row < viewportY + rows) return;
  const baseY = active.baseY ?? Math.max(0, active.length - rows);
  // Leave roughly a third of the viewport above the hit for surrounding context.
  const targetLine = Math.max(0, Math.min(baseY, match.row - Math.floor(rows / 3)));
  term.scrollToLine(targetLine);
}

function isFindShortcut(event: KeyboardEvent): { matched: boolean; macCmdF: boolean } {
  const isF = event.code === 'KeyF' || event.key.toLowerCase() === 'f';
  if (!isF) return { matched: false, macCmdF: false };
  if (event.ctrlKey && event.shiftKey && !event.altKey && !event.metaKey) {
    return { matched: true, macCmdF: false };
  }
  if (isMacPlatform() && event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey) {
    return { matched: true, macCmdF: true };
  }
  return { matched: false, macCmdF: false };
}

export interface UseTerminalFindOptions {
  termRef: RefObject<Terminal | null>;
  rendererRef: RefObject<AttachedRenderer | null>;
  isActive: boolean;
  terminalResetVersion: number;
  /** Incrementing this prop opens and focuses the Find bar from external menus. */
  findTrigger?: number;
}

export function useTerminalFind({
  termRef,
  rendererRef,
  isActive,
  terminalResetVersion,
  findTrigger = 0,
}: UseTerminalFindOptions) {
  const [isOpen, setIsOpen] = useState(false);
  const [focusToken, setFocusToken] = useState(0);
  const [query, setQuery] = useState('');
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [regex, setRegex] = useState(false);
  const [matches, setMatches] = useState<TerminalSearchMatch[]>([]);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [error, setError] = useState<string | null>(null);

  const matchesRef = useRef<TerminalSearchMatch[]>(matches);
  matchesRef.current = matches;
  const activeIndexRef = useRef(activeIndex);
  activeIndexRef.current = activeIndex;
  const lastTriggerRef = useRef(findTrigger);

  const syncRenderer = useCallback(
    (nextMatches: readonly TerminalSearchMatch[], nextIndex: number) => {
      rendererRef.current?.canvas?.setSearchMatches(nextMatches, nextIndex);
    },
    [rendererRef],
  );

  const runSearch = useCallback(
    (nextQuery: string, nextCaseSensitive: boolean, nextRegex: boolean, shouldScroll: boolean) => {
      const term = termRef.current;
      if (!term || nextQuery.length === 0) {
        setMatches([]);
        setActiveIndex(-1);
        setError(null);
        syncRenderer([], -1);
        return;
      }

      const result = searchTerminalBuffer(term.buffer?.active, nextQuery, {
        caseSensitive: nextCaseSensitive,
        regex: nextRegex,
      });

      if (result.error) {
        setMatches([]);
        setActiveIndex(-1);
        setError(result.error);
        syncRenderer([], -1);
        return;
      }

      setError(null);
      setMatches(result.matches);

      let nextIndex = -1;
      if (result.matches.length > 0) {
        if (shouldScroll) {
          const viewportY = term.buffer?.active?.viewportY ?? 0;
          nextIndex = nearestMatchIndex(result.matches, viewportY, term.rows || 24);
        } else {
          const prev = activeIndexRef.current;
          nextIndex =
            prev >= 0 && prev < result.matches.length
              ? prev
              : Math.min(Math.max(0, prev), result.matches.length - 1);
        }
      }

      setActiveIndex(nextIndex);
      if (shouldScroll && nextIndex >= 0) {
        scrollMatchIntoView(term, result.matches[nextIndex]);
      }
      syncRenderer(result.matches, nextIndex);
    },
    [syncRenderer, termRef],
  );

  const open = useCallback(() => {
    setIsOpen(true);
    setFocusToken((token) => token + 1);
  }, []);

  const close = useCallback(() => {
    setIsOpen(false);
    syncRenderer([], -1);
    const term = termRef.current;
    if (term) {
      try {
        term.focus();
      } catch {
        // Terminal may already be tearing down.
      }
    }
  }, [syncRenderer, termRef]);

  const step = useCallback(
    (direction: 'next' | 'prev') => {
      const list = matchesRef.current;
      if (list.length === 0) return;
      const nextIndex = stepSearchIndex(activeIndexRef.current, list.length, direction);
      setActiveIndex(nextIndex);
      scrollMatchIntoView(termRef.current, list[nextIndex]);
      syncRenderer(list, nextIndex);
    },
    [syncRenderer, termRef],
  );

  const next = useCallback(() => step('next'), [step]);
  const prev = useCallback(() => step('prev'), [step]);

  // Open from external callers (desktop ToolsMenu / mobile MobileControlSheet).
  useEffect(() => {
    if (findTrigger === lastTriggerRef.current) return;
    lastTriggerRef.current = findTrigger;
    if (findTrigger > 0) open();
  }, [findTrigger, open]);

  // Re-evaluate search when the bar opens or query/options change.
  useEffect(() => {
    if (!isOpen) return;
    runSearch(query, caseSensitive, regex, true);
  }, [isOpen, query, caseSensitive, regex, runSearch]);

  // Refresh matches when a session resets while the Find bar is open.
  // biome-ignore lint/correctness/useExhaustiveDependencies: terminalResetVersion is the explicit trigger
  useEffect(() => {
    if (!isOpen) return;
    runSearch(query, caseSensitive, regex, false);
  }, [terminalResetVersion]);

  // Keep matches and highlights accurate on live output and terminal resize.
  useEffect(() => {
    if (!isOpen || query.length === 0) return;
    const term = termRef.current;
    if (!term) return;

    let timer: ReturnType<typeof setTimeout> | null = null;
    const scheduleRefresh = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        runSearch(query, caseSensitive, regex, false);
      }, FIND_REFRESH_DEBOUNCE_MS);
    };

    const writeDispose =
      typeof term.onWriteParsed === 'function' ? term.onWriteParsed(scheduleRefresh) : null;
    const resizeDispose =
      typeof term.onResize === 'function' ? term.onResize(scheduleRefresh) : null;

    return () => {
      if (timer) clearTimeout(timer);
      writeDispose?.dispose();
      resizeDispose?.dispose();
    };
  }, [isOpen, query, caseSensitive, regex, runSearch, termRef]);

  // Desktop shortcut: Ctrl+Shift+F everywhere in the terminal view, and Cmd+F
  // on macOS when the terminal or Find bar is focused.
  useEffect(() => {
    if (!isActive) return;
    const onKeyDown = (event: KeyboardEvent) => {
      const { matched, macCmdF } = isFindShortcut(event);
      if (!matched) return;

      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest('[role="dialog"]')) return;

      if (macCmdF) {
        const insideFindBar = Boolean(target?.closest('[data-testid="terminal-find-bar"]'));
        if (!isEventFromTerminal(event) && !insideFindBar) return;
      }

      event.preventDefault();
      event.stopPropagation();
      open();
    };

    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [isActive, open]);

  // Clear highlights on unmount.
  useEffect(() => () => syncRenderer([], -1), [syncRenderer]);

  return {
    isOpen,
    focusToken,
    query,
    setQuery,
    caseSensitive,
    toggleCaseSensitive: () => setCaseSensitive((prev) => !prev),
    regex,
    toggleRegex: () => setRegex((prev) => !prev),
    matches,
    activeIndex,
    error,
    open,
    close,
    next,
    prev,
  };
}
