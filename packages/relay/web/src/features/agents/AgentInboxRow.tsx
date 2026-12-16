// One row of the agent inbox: status, agent name, title, canned actions,
// quick-choice buttons (1/2/3) on blocked prompts, and an inline reply box.

import type React from 'react';
import { useState } from 'react';
import {
  type AgentStatusEntry,
  PANE_REPLY_MAX_CHARS,
  sanitizePaneReplyText,
} from '@protocol/messages';
import { cn } from '@/shared/lib/cn';
import type { Translate, TranslationKey } from '@/shared/i18n';
import { GLYPH, type StatusLevel, TONE } from '@/shared/ui';

const STATUS_TONE: Record<string, { level: StatusLevel; glyph: string; key: TranslationKey }> = {
  blocked: { level: 'warn', glyph: GLYPH.cross, key: 'agents.blocked' },
  done: { level: 'ok', glyph: GLYPH.check, key: 'agents.done' },
  working: { level: 'accent', glyph: '◐', key: 'agents.working' },
  idle: { level: 'idle', glyph: GLYPH.off, key: 'agents.idle' },
  unknown: { level: 'idle', glyph: '?', key: 'agents.unknown' },
};

const QUICK_CHOICES = ['1', '2', '3'] as const;

export type CannedPaneAction = 'focus' | 'approve' | 'reject' | 'interrupt';

const actionClass =
  'tui-focusable shrink-0 select-none whitespace-nowrap border border-tui-border bg-tui-mantle px-1.5 py-0.5 text-tui-sm transition-colors hover:border-tui-accent hover:text-tui-accent active:bg-tui-selection';

function ActionButton({
  action,
  label,
  hint,
  onAction,
}: {
  action: CannedPaneAction;
  label: string;
  hint: string;
  onAction: (action: CannedPaneAction) => void;
}) {
  return (
    <button
      type="button"
      data-testid={`agent-action-${action}`}
      onClick={() => onAction(action)}
      className={actionClass}
      title={hint}
      aria-label={hint}
    >
      {label}
    </button>
  );
}

export function AgentInboxRow({
  agent,
  current,
  actionable,
  replyable,
  onAction,
  onReply,
  t,
}: {
  agent: AgentStatusEntry;
  current: boolean;
  actionable: boolean;
  replyable: boolean;
  onAction: (paneId: string, action: CannedPaneAction) => void;
  onReply: (paneId: string, text: string) => void;
  t: Translate;
}) {
  const [replyOpen, setReplyOpen] = useState(false);
  const [draft, setDraft] = useState('');
  const tone = STATUS_TONE[agent.status ?? 'unknown'] ?? STATUS_TONE.unknown;
  const blocked = agent.status === 'blocked';
  const showInlineReply = replyable && (blocked || replyOpen);
  const sanitizedDraft = sanitizePaneReplyText(draft.trim());

  const submitReply = (event: React.FormEvent) => {
    event.preventDefault();
    if (!sanitizedDraft || !agent.paneId) return;
    onReply(agent.paneId, sanitizedDraft);
    setDraft('');
    if (!blocked) setReplyOpen(false);
  };

  const handleReplyKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== 'Escape') return;
    if (draft.length > 0) {
      event.stopPropagation();
      setDraft('');
    } else if (!blocked && replyOpen) {
      event.stopPropagation();
      setReplyOpen(false);
    }
  };

  return (
    <div
      data-testid="agent-inbox-row"
      aria-current={current ? 'true' : undefined}
      className={cn(
        'flex items-center gap-2 border border-tui-border px-2 py-1.5 text-tui',
        blocked && 'border-tui-warn',
        current && 'bg-tui-accent/10',
        current && !blocked && 'border-tui-accent',
      )}
    >
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5">
          <span aria-hidden="true" className={cn('shrink-0', TONE[tone.level].text)}>
            {tone.glyph}
          </span>
          <span className={cn('shrink-0 text-tui-sm', TONE[tone.level].text)}>{t(tone.key)}</span>
          <span
            className={cn(
              'min-w-0 flex-1 truncate',
              current ? 'font-bold text-tui-accent' : 'text-tui-text',
            )}
          >
            {[agent.workspaceId, agent.agent].filter(Boolean).join(' · ') || t('agents.unnamed')}
          </span>
          {current ? (
            <span aria-hidden="true" className="shrink-0 text-tui-sm text-tui-accent">
              {GLYPH.cursor}
            </span>
          ) : null}
        </div>
        {agent.title ? (
          <div className="truncate pl-4 text-tui-sm text-tui-muted" title={agent.title}>
            {agent.title}
          </div>
        ) : null}
        {blocked && (actionable || replyable) ? (
          <div className="mt-1 flex flex-wrap items-center gap-1 pl-4">
            {actionable ? (
              <>
                <ActionButton
                  action="approve"
                  label={`${t('agents.approve')} ⏎`}
                  hint={t('agents.approveHint')}
                  onAction={(action) => onAction(agent.paneId as string, action)}
                />
                <ActionButton
                  action="reject"
                  label={`${t('agents.reject')} Esc`}
                  hint={t('agents.rejectHint')}
                  onAction={(action) => onAction(agent.paneId as string, action)}
                />
                <ActionButton
                  action="interrupt"
                  label={`${t('agents.interrupt')} ^C`}
                  hint={t('agents.interruptHint')}
                  onAction={(action) => onAction(agent.paneId as string, action)}
                />
              </>
            ) : null}
            {replyable
              ? QUICK_CHOICES.map((choice) => {
                  const hint = t('agents.quickChoiceHint', { choice });
                  return (
                    <button
                      key={choice}
                      type="button"
                      data-testid={`agent-quick-choice-${choice}`}
                      onClick={() => onReply(agent.paneId as string, choice)}
                      className={cn(actionClass, 'min-w-[1.6rem] text-center font-bold')}
                      title={hint}
                      aria-label={hint}
                    >
                      {choice}
                    </button>
                  );
                })
              : null}
          </div>
        ) : null}
        {!blocked && replyable ? (
          <div className="mt-1 flex items-center gap-1 pl-4">
            <button
              type="button"
              data-testid="agent-reply-toggle"
              aria-expanded={replyOpen}
              onClick={() => setReplyOpen((value) => !value)}
              className={cn(actionClass, replyOpen && 'border-tui-accent text-tui-accent')}
              title={t('agents.replyHint')}
            >
              {t('agents.reply')}
            </button>
          </div>
        ) : null}
        {showInlineReply ? (
          <form
            data-testid="agent-reply-form"
            onSubmit={submitReply}
            className="mt-1.5 flex items-center gap-1 pl-4"
          >
            <input
              type="text"
              data-testid="agent-reply-input"
              // biome-ignore lint/a11y/noAutofocus: focused only after the user opens a non-blocked row's reply field
              autoFocus={!blocked && replyOpen}
              value={draft}
              maxLength={PANE_REPLY_MAX_CHARS}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={handleReplyKeyDown}
              placeholder={t('agents.replyPlaceholder')}
              aria-label={t('agents.replyPlaceholder')}
              className="tui-input min-w-0 flex-1 px-1.5 py-0.5 text-tui-sm"
            />
            <button
              type="submit"
              data-testid="agent-reply-send"
              disabled={sanitizedDraft === null}
              title={t('agents.replySendHint')}
              aria-label={t('agents.replySendHint')}
              className={cn(
                actionClass,
                sanitizedDraft === null &&
                  'cursor-not-allowed opacity-50 hover:border-tui-border hover:text-inherit',
              )}
            >
              {t('agents.replySend')}
            </button>
          </form>
        ) : null}
      </div>
      {actionable ? (
        <ActionButton
          action="focus"
          label={`${t('agents.jumpTo')} ›`}
          hint={t('agents.jumpToHint')}
          onAction={(action) => onAction(agent.paneId as string, action)}
        />
      ) : null}
    </div>
  );
}
