// Floating TUI-styled Find bar anchored to the top-right of the terminal.

import type React from 'react';
import { useEffect, useRef } from 'react';
import { useSettings } from '@/context/TerminalContext';
import { KeyIcon } from '@/features/keyboard/KeyLabel';
import { cn } from '@/shared/lib/cn';
import { GLYPH } from '@/shared/ui';

export interface TerminalFindBarProps {
  isOpen: boolean;
  focusToken: number;
  query: string;
  caseSensitive: boolean;
  regex: boolean;
  matchCount: number;
  activeIndex: number;
  error: string | null;
  onQueryChange: (value: string) => void;
  onToggleCaseSensitive: () => void;
  onToggleRegex: () => void;
  onNext: () => void;
  onPrev: () => void;
  onClose: () => void;
}

const TOOL_BUTTON_BASE =
  'tui-focusable inline-flex h-7 shrink-0 select-none items-center justify-center border px-1.5 text-tui-sm font-medium transition-colors';

const TOOL_BUTTON_IDLE =
  'border-tui-border bg-tui-surface text-tui-muted hover:border-tui-accent hover:text-tui-accent active:bg-tui-selection disabled:cursor-not-allowed disabled:border-tui-border-dim disabled:text-tui-faint disabled:hover:border-tui-border-dim disabled:hover:text-tui-faint';

const TOOL_BUTTON_ACTIVE = 'border-tui-accent bg-tui-accent font-bold text-tui-crust';

export const TerminalFindBar: React.FC<TerminalFindBarProps> = ({
  isOpen,
  focusToken,
  query,
  caseSensitive,
  regex,
  matchCount,
  activeIndex,
  error,
  onQueryChange,
  onToggleCaseSensitive,
  onToggleRegex,
  onNext,
  onPrev,
  onClose,
}) => {
  const { t } = useSettings();
  const inputRef = useRef<HTMLInputElement | null>(null);

  // Focus and select the existing query whenever the bar opens or is re-invoked.
  // biome-ignore lint/correctness/useExhaustiveDependencies: focusToken explicitly requests re-focusing while open
  useEffect(() => {
    if (!isOpen) return;
    const input = inputRef.current;
    if (!input) return;
    input.focus();
    input.select();
  }, [isOpen, focusToken]);

  if (!isOpen) return null;

  const handleKeyDown = (event: React.KeyboardEvent) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Escape' && !event.ctrlKey && !event.altKey && !event.metaKey) {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }
    if (event.key === 'Enter' && !event.ctrlKey && !event.altKey && !event.metaKey) {
      event.preventDefault();
      event.stopPropagation();
      if (event.shiftKey) onPrev();
      else onNext();
    }
  };

  const hasQuery = query.length > 0;
  const counterText =
    matchCount > 0 && activeIndex >= 0
      ? `${activeIndex + 1} / ${matchCount}`
      : hasQuery
        ? '0 / 0'
        : '';

  return (
    <section
      data-testid="terminal-find-bar"
      aria-label={t('find.barAria')}
      onKeyDown={handleKeyDown}
      className="absolute right-2 top-2 z-30 flex max-w-[calc(100%-1rem)] flex-wrap items-center gap-1 border border-tui-border bg-tui-base px-1.5 py-1 text-tui text-tui-text shadow-lg"
    >
      <input
        ref={inputRef}
        type="text"
        data-testid="terminal-find-input"
        value={query}
        onChange={(event) => onQueryChange(event.target.value)}
        placeholder={t('find.placeholder')}
        aria-label={t('find.inputAria')}
        aria-invalid={error ? true : undefined}
        spellCheck={false}
        autoComplete="off"
        className={cn(
          'tui-input h-7 w-40 min-w-[8rem] flex-1 px-1.5 py-0 text-tui sm:w-52',
          error && 'border-tui-bad focus:border-tui-bad',
        )}
      />

      {error ? (
        <span
          data-testid="terminal-find-error"
          role="alert"
          title={error}
          className="shrink-0 px-1 text-tui-sm font-bold text-tui-bad"
        >
          {t('find.invalidRegex')}
        </span>
      ) : counterText ? (
        <span
          data-testid="terminal-find-count"
          aria-live="polite"
          title={matchCount === 0 ? t('find.noMatches') : undefined}
          className={cn(
            'min-w-[3.5rem] shrink-0 px-1 text-right text-tui-sm tabular-nums',
            matchCount === 0 ? 'text-tui-warn' : 'text-tui-muted',
          )}
        >
          {counterText}
        </span>
      ) : null}

      <button
        type="button"
        data-testid="terminal-find-case"
        onClick={onToggleCaseSensitive}
        aria-pressed={caseSensitive}
        aria-label={t('find.caseSensitive')}
        title={t('find.caseSensitive')}
        className={cn(
          TOOL_BUTTON_BASE,
          'w-7 px-0',
          caseSensitive ? TOOL_BUTTON_ACTIVE : TOOL_BUTTON_IDLE,
        )}
      >
        Aa
      </button>

      <button
        type="button"
        data-testid="terminal-find-regex"
        onClick={onToggleRegex}
        aria-pressed={regex}
        aria-label={t('find.regex')}
        title={t('find.regex')}
        className={cn(TOOL_BUTTON_BASE, 'w-7 px-0', regex ? TOOL_BUTTON_ACTIVE : TOOL_BUTTON_IDLE)}
      >
        .*
      </button>

      <span aria-hidden="true" className="mx-0.5 h-5 w-px shrink-0 bg-tui-border-dim" />

      <button
        type="button"
        data-testid="terminal-find-prev"
        onClick={onPrev}
        disabled={matchCount === 0}
        aria-label={t('find.previous')}
        title={t('find.previousTitle')}
        className={cn(TOOL_BUTTON_BASE, 'w-7 px-0', TOOL_BUTTON_IDLE)}
      >
        <KeyIcon name="up" />
      </button>

      <button
        type="button"
        data-testid="terminal-find-next"
        onClick={onNext}
        disabled={matchCount === 0}
        aria-label={t('find.next')}
        title={t('find.nextTitle')}
        className={cn(TOOL_BUTTON_BASE, 'w-7 px-0', TOOL_BUTTON_IDLE)}
      >
        <KeyIcon name="down" />
      </button>

      <button
        type="button"
        data-testid="terminal-find-close"
        onClick={onClose}
        aria-label={t('find.close')}
        title={t('find.closeTitle')}
        className={cn(TOOL_BUTTON_BASE, 'w-7 px-0', TOOL_BUTTON_IDLE)}
      >
        <span aria-hidden="true">{GLYPH.cross}</span>
      </button>
    </section>
  );
};
