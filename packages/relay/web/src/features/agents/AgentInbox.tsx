// The agent inbox: which of the workstation's agents is waiting on a person,
// listed so the blocked ones surface first — and, when the host can act,
// acted on or replied to directly from here.
//
// The status bar chip is its handle. On a phone the list is a bottom sheet
// the thumb reaches; on a desktop it is a popover above the chip. Rows carry
// the canned actions of `pane_action` (jump / approve / reject / interrupt)
// plus quick choices (1, 2, 3) and inline text replies when the host supports
// `pane_reply`.

import type React from 'react';
import { useEffect, useRef, useState } from 'react';
import type { ServerAgentStatusMessage } from '@protocol/messages';
import { useConnection, useSettings } from '@/context/TerminalContext';
import { useMobileShell } from '@/features/mobile/mobileShell';
import { useSheetDragClose } from '@/features/mobile/sheetDrag';
import { cn } from '@/shared/lib/cn';
import { AgentInboxRow, type CannedPaneAction } from './AgentInboxRow';
import { AgentStatusChip, agentStatusHasContent } from './AgentStatusChip';

/**
 * The rows, shared by the sheet and the popover. The host already sorts by
 * urgency, so the list only groups the waiting count for its heading.
 */
const URGENCY = ['blocked', 'done', 'working', 'idle', 'unknown'];

function AgentInboxList({
  status,
  actionable,
  replyable,
  onAction,
  onReply,
}: {
  status: ServerAgentStatusMessage;
  actionable: boolean;
  replyable: boolean;
  onAction: (paneId: string, action: CannedPaneAction) => void;
  onReply: (paneId: string, text: string) => void;
}) {
  const { t } = useSettings();
  const blocked = status.counts?.blocked ?? 0;
  const done = status.counts?.done ?? 0;
  /* The host already sorts by urgency; sort again cheaply so an unsorted or
     older report cannot bury the agent that needs someone at the bottom. */
  const urgencyOf = (value: string | null) => {
    const index = URGENCY.indexOf(value ?? 'unknown');
    return index === -1 ? URGENCY.length : index;
  };
  const agents = [...status.agents].sort((a, b) => urgencyOf(a.status) - urgencyOf(b.status));
  return (
    <div data-testid="agent-inbox-list" className="flex flex-col gap-1">
      <div className="flex items-baseline justify-between gap-2 px-0.5">
        <span
          className={cn(
            'font-bold uppercase',
            blocked > 0 ? 'text-tui-warn' : done > 0 ? 'text-tui-ok' : 'text-tui-muted',
          )}
        >
          {t('agents.inboxPending', { count: blocked + done })}
        </span>
        <span className="text-tui-sm text-tui-faint">
          {t('agents.inboxTotal', { count: status.total })}
        </span>
      </div>
      {agents.length === 0 ? (
        <p className="px-0.5 py-1 text-tui-sm text-tui-muted">{t('agents.inboxEmpty')}</p>
      ) : (
        agents.map((agent) => (
          <AgentInboxRow
            key={agent.paneId ?? agent.title}
            agent={agent}
            current={
              agent.paneId !== null &&
              (status.focusedPaneId
                ? agent.paneId === status.focusedPaneId
                : agent.focused === true)
            }
            actionable={actionable && agent.paneId !== null}
            replyable={replyable && agent.paneId !== null}
            onAction={onAction}
            onReply={onReply}
            t={t}
          />
        ))
      )}
    </div>
  );
}

export const AgentInbox: React.FC<{ compact?: boolean; className?: string }> = ({
  compact = false,
  className,
}) => {
  const { t } = useSettings();
  const { agentStatus, adapter, isController, paneActionsSupported, paneReplySupported } =
    useConnection();
  // Canned actions and replies need a host new enough to run them, a pane id
  // from its own report, and this window holding input.
  const actionable = paneActionsSupported !== false && isController;
  const replyable = paneReplySupported === true && isController;
  const onAction = (paneId: string, action: CannedPaneAction) => {
    adapter?.sendPaneAction(paneId, action);
    if (action === 'focus') setOpen(false);
  };
  const onReply = (paneId: string, text: string) => {
    adapter?.sendPaneAction(paneId, 'reply', { text, submit: true });
  };
  const isMobileShell = useMobileShell();
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLSpanElement>(null);
  const sheetRef = useRef<HTMLDivElement>(null);
  const closeSheet = () => setOpen(false);
  const { onTouchStart, onTouchMove, onTouchEnd } = useSheetDragClose(closeSheet, sheetRef);

  const isMobileSheet = open && isMobileShell;
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    // The phone sheet has a scrim of its own — outside presses there close it
    // through the scrim, and listening for them here would close the sheet the
    // instant a drag on the terminal lands. Escape still applies on both.
    if (!isMobileSheet) document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      if (!isMobileSheet) document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open, isMobileSheet]);

  // Nothing to list until the workstation has reported — the chip hides then
  // too, so the affordance and the panel appear together.
  if (!agentStatusHasContent(agentStatus)) return null;

  const chip = <AgentStatusChip compact={compact} />;
  const blocked = agentStatus?.counts?.blocked ?? 0;

  return (
    <span ref={rootRef} className={cn('relative inline-flex min-w-0 items-center', className)}>
      <button
        type="button"
        data-testid="agent-inbox-trigger"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={t('agents.title')}
        title={t('agents.title')}
        className={cn(
          'tui-focusable min-w-0 text-left',
          blocked > 0 && 'font-bold',
          open && 'text-tui-accent',
        )}
      >
        {chip}
      </button>

      {/* Phone: a bottom sheet; the chip sits in the status bar, so the list
          rises to meet the thumb. */}
      {open && isMobileShell && (
        <>
          <div
            data-testid="agent-inbox-scrim"
            className="fixed inset-0 z-40 bg-tui-crust/70"
            onClick={() => setOpen(false)}
            aria-hidden="true"
          />
          <div
            ref={sheetRef}
            role="dialog"
            aria-modal="true"
            aria-label={t('agents.title')}
            data-testid="agent-inbox-sheet"
            className="herdr-sheet fixed inset-x-0 bottom-0 z-50 max-h-[70%] overflow-y-auto border-t border-tui-border bg-tui-base px-3 pb-4 pt-1"
          >
            {/* The same pull-down the session sheet's handle teaches. */}
            <div
              data-testid="agent-inbox-handle"
              aria-hidden="true"
              className="flex touch-none items-start justify-center pb-1 pt-1.5"
              onTouchStart={onTouchStart}
              onTouchMove={onTouchMove}
              onTouchEnd={onTouchEnd}
              onTouchCancel={onTouchEnd}
            >
              <span className="h-1 w-9 bg-tui-border-bright" />
            </div>
            <AgentInboxList
              status={agentStatus!}
              actionable={actionable}
              replyable={replyable}
              onAction={onAction}
              onReply={onReply}
            />
          </div>
        </>
      )}

      {/* Desktop: a popover above the status line, aligned to the chip. */}
      {open && !isMobileShell && (
        <div
          role="dialog"
          aria-label={t('agents.title')}
          data-testid="agent-inbox-panel"
          className="absolute bottom-full right-0 z-[100] mb-1 max-h-[60vh] w-96 max-w-[calc(100vw-1rem)] overflow-y-auto border border-tui-border bg-tui-base p-2 shadow-lg"
        >
          <AgentInboxList
            status={agentStatus!}
            actionable={actionable}
            replyable={replyable}
            onAction={onAction}
            onReply={onReply}
          />
        </div>
      )}
    </span>
  );
};
