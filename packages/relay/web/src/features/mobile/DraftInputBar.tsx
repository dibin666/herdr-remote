import type React from 'react';
import { useEffect, useRef, useState } from 'react';
import { useConnection, useSettings, useTerminalIO } from '@/context/TerminalContext';
import { ANSI_KEYS } from '@/shared/keys/keyEncoder';
import { cn } from '@/shared/lib/cn';
import { Button, GLYPH } from '@/shared/ui';

const DRAFT_MAX_LINES = 4;
const DRAFT_LINE_HEIGHT_PX = 20;
const DRAFT_VERTICAL_CHROME_PX = 14;
export const DRAFT_MAX_HEIGHT_PX =
  DRAFT_LINE_HEIGHT_PX * DRAFT_MAX_LINES + DRAFT_VERTICAL_CHROME_PX;

export interface DraftInputBarProps {
  value: string;
  onChange: (next: string) => void;
  onClose: () => void;
  compact?: boolean;
  enterToSend?: boolean;
  onEnterToSendChange?: (next: boolean) => void;
  appendEnter?: boolean;
  onAppendEnterChange?: (next: boolean) => void;
}

/**
 * Native multiline draft bar docked above the touch key toolbar.
 *
 * Mobile CJK IME composition and voice dictation frequently misbehave against
 * xterm.js's hidden textarea; composing in a visible native `<textarea>` lets
 * the OS input method, spellcheck and clipboard operate normally, then sends
 * the finished text straight to the terminal through `sendKey`.
 */
export const DraftInputBar: React.FC<DraftInputBarProps> = ({
  value,
  onChange,
  onClose,
  compact = false,
  enterToSend: controlledEnterToSend,
  onEnterToSendChange,
  appendEnter: controlledAppendEnter,
  onAppendEnterChange,
}) => {
  const { t } = useSettings();
  const { isController } = useConnection();
  const { sendKey, warnViewerMode } = useTerminalIO();

  const [localEnterToSend, setLocalEnterToSend] = useState(true);
  const [localAppendEnter, setLocalAppendEnter] = useState(false);

  const enterToSend = controlledEnterToSend ?? localEnterToSend;
  const setEnterToSend = onEnterToSendChange ?? setLocalEnterToSend;
  const appendEnter = controlledAppendEnter ?? localAppendEnter;
  const setAppendEnter = onAppendEnterChange ?? setLocalAppendEnter;

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const isComposingRef = useRef(false);

  useEffect(() => {
    textareaRef.current?.focus({ preventScroll: true });
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: value drives scrollHeight measurement on every text change
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    const nextHeight = Math.min(el.scrollHeight, DRAFT_MAX_HEIGHT_PX);
    if (nextHeight > 0) {
      el.style.height = `${nextHeight}px`;
    }
    el.style.overflowY = el.scrollHeight > DRAFT_MAX_HEIGHT_PX ? 'auto' : 'hidden';
  }, [value]);

  const canSend = value.trim().length > 0;

  const handleSend = () => {
    if (!canSend) return;
    if (!isController) {
      warnViewerMode();
      return;
    }
    const payload = appendEnter ? `${value}${ANSI_KEYS.ENTER}` : value;
    sendKey(payload);
    onChange('');
  };

  const handleClear = () => {
    onChange('');
    textareaRef.current?.focus({ preventScroll: true });
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // Never intercept keys during an active IME composition (229 is the legacy
    // Android/WebKit composition keyCode fallback).
    if (isComposingRef.current || event.nativeEvent.isComposing || event.keyCode === 229) {
      return;
    }

    if (event.key === 'Escape' && !event.ctrlKey && !event.altKey && !event.metaKey) {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }

    if (event.key !== 'Enter') return;

    if (enterToSend) {
      if (event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) return;
      event.preventDefault();
      handleSend();
      return;
    }

    if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey) {
      event.preventDefault();
      handleSend();
    }
  };

  const toggleClass = (active: boolean) =>
    cn(
      'tui-focusable inline-flex h-6 shrink-0 select-none items-center border px-1.5 text-tui-sm transition-colors',
      active
        ? 'border-tui-accent bg-tui-selection text-tui-accent'
        : 'border-tui-border bg-tui-surface text-tui-muted hover:border-tui-accent hover:text-tui-accent',
    );

  return (
    <section
      data-testid="draft-input-bar"
      aria-label={t('mobile.draftInput')}
      className="z-20 flex shrink-0 flex-col border-t border-tui-border bg-tui-mantle"
    >
      <div
        className={cn(
          'flex items-center gap-1.5 border-b border-tui-border-dim text-tui-sm',
          compact ? 'px-1.5 py-1' : 'px-2 py-1',
        )}
      >
        <span className="truncate font-bold uppercase text-tui-accent">
          {t('mobile.draftInput')}
        </span>

        <button
          type="button"
          data-testid="draft-enter-mode-btn"
          onClick={() => setEnterToSend(!enterToSend)}
          aria-pressed={enterToSend}
          title={t('mobile.draftEnterModeTitle')}
          className={toggleClass(enterToSend)}
        >
          {enterToSend ? t('mobile.draftEnterSends') : t('mobile.draftEnterNewline')}
        </button>

        <button
          type="button"
          data-testid="draft-append-enter-btn"
          onClick={() => setAppendEnter(!appendEnter)}
          aria-pressed={appendEnter}
          title={t('mobile.draftAppendEnterTitle')}
          className={toggleClass(appendEnter)}
        >
          {t('mobile.draftAppendEnter')}
        </button>

        <div className="ml-auto flex shrink-0 items-center gap-1">
          <button
            type="button"
            data-testid="draft-clear-btn"
            onClick={handleClear}
            disabled={value.length === 0}
            className="tui-focusable inline-flex h-6 items-center border border-transparent px-1.5 text-tui-sm text-tui-muted transition-colors hover:border-tui-border hover:text-tui-text disabled:cursor-not-allowed disabled:text-tui-faint disabled:hover:border-transparent"
          >
            {t('mobile.draftClear')}
          </button>
          <button
            type="button"
            data-testid="draft-close-btn"
            onClick={onClose}
            aria-label={t('mobile.draftClose')}
            title={t('mobile.draftClose')}
            className="tui-focusable inline-flex h-6 w-6 items-center justify-center border border-transparent text-tui text-tui-muted transition-colors hover:border-tui-border hover:text-tui-accent"
          >
            {GLYPH.cross}
          </button>
        </div>
      </div>

      <div
        className={cn(
          'flex select-text items-end gap-1.5',
          compact ? 'px-1.5 py-1.5' : 'px-2 py-1.5',
        )}
      >
        <textarea
          ref={textareaRef}
          data-testid="draft-input-textarea"
          rows={1}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onCompositionStart={() => {
            isComposingRef.current = true;
          }}
          onCompositionEnd={() => {
            isComposingRef.current = false;
          }}
          onKeyDown={handleKeyDown}
          placeholder={t('mobile.draftPlaceholder')}
          aria-label={t('mobile.draftTextareaAria')}
          spellCheck
          autoCorrect="on"
          autoCapitalize="sentences"
          enterKeyHint={enterToSend ? 'send' : 'enter'}
          className="tui-input min-h-[2.25rem] min-w-0 flex-1 resize-none px-2 py-1.5 text-tui leading-[20px]"
        />
        <Button
          data-testid="draft-send-btn"
          variant="primary"
          onClick={handleSend}
          disabled={!canSend}
          className="h-9 shrink-0"
        >
          {t('mobile.draftSend')}
        </Button>
      </div>
    </section>
  );
};
