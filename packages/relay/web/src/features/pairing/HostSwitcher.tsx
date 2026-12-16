import type React from 'react';
import { useEffect, useRef, useState } from 'react';
import type { HostAgentStatusSummary } from '@protocol/http';
import { useSettings, useConnection } from '@/context/TerminalContext';
import type { Translate } from '@/shared/i18n';
import { cn } from '@/shared/lib/cn';
import { Button, GLYPH, StatusDot } from '@/shared/ui';
import { useMultiHostAgents } from './useMultiHostAgents';

function HostAgentBadges({
  summary,
  t,
}: {
  summary: HostAgentStatusSummary | null | undefined;
  t: Translate;
}) {
  const blocked = summary?.counts?.blocked ?? 0;
  const done = summary?.counts?.done ?? 0;
  if (blocked <= 0 && done <= 0) return null;
  return (
    <span data-testid="host-agent-badges" className="flex shrink-0 items-center gap-1 text-tui-sm">
      {blocked > 0 ? (
        <span
          data-testid="host-agent-badge-blocked"
          className="inline-flex items-center gap-0.5 border border-tui-warn/60 bg-tui-warn/10 px-1 text-tui-warn"
          title={t('profiles.hostAgentsBlocked', { count: blocked })}
        >
          <span aria-hidden="true">{GLYPH.warn}</span>
          <span>{blocked}</span>
        </span>
      ) : null}
      {done > 0 ? (
        <span
          data-testid="host-agent-badge-done"
          className="inline-flex items-center gap-0.5 border border-tui-ok/60 bg-tui-ok/10 px-1 text-tui-ok"
          title={t('profiles.hostAgentsDone', { count: done })}
        >
          <span aria-hidden="true">{GLYPH.check}</span>
          <span>{done}</span>
        </span>
      ) : null}
    </span>
  );
}

interface HostSwitcherProps {
  onAddProfile: () => void;
  mobile?: boolean;
  /** Render the compact, touch-sized picker used by the phone status bar. */
  statusBar?: boolean;
}

/**
 * Browser-local host profile picker. The relay is never queried for this list:
 * it contains only pairings this browser explicitly saved, which is important
 * on a shared relay where enumerating hosts would be a tenant leak.
 */
export const HostSwitcher: React.FC<HostSwitcherProps> = ({
  onAddProfile,
  mobile = false,
  statusBar = false,
}) => {
  const {
    profiles,
    activeProfileId,
    activeProfile,
    switchProfile,
    renameProfile,
    removeProfile,
    t,
  } = useSettings();
  const { connectionState, agentStatus } = useConnection();
  const { byProfileId, backgroundBlockedCount, refresh } = useMultiHostAgents(
    profiles,
    activeProfileId,
  );
  const [open, setOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [nameDraft, setNameDraft] = useState('');
  /* Removing a pairing has no undo, so the row asks once more in place of the
     browser's `confirm`, which never matched the dialog around it anyway. */
  const [confirmingRemove, setConfirmingRemove] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) {
      // A half-finished rename — or a removal already asked for once — does
      // not wait behind a closed menu: opened again, its first press deleted.
      setEditingId(null);
      setConfirmingRemove(false);
      return;
    }
    refresh();
    const handlePointerDown = (event: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpen(false);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [open, refresh]);

  const beginRename = (profileId: string, currentName: string) => {
    setEditingId(profileId);
    setNameDraft(currentName);
    setConfirmingRemove(false);
  };

  const commitRename = (profileId: string) => {
    const value = nameDraft.trim();
    if (value) renameProfile(profileId, value);
    setEditingId(null);
    setConfirmingRemove(false);
  };

  const remove = (profileId: string) => {
    if (!confirmingRemove) {
      setConfirmingRemove(true);
      return;
    }
    removeProfile(profileId);
    setEditingId(null);
    setConfirmingRemove(false);
  };

  const label = activeProfile?.displayName || t('profiles.addHost');
  const statusLevel =
    connectionState === 'connected'
      ? 'ok'
      : connectionState === 'connecting' || connectionState === 'reconnecting'
        ? 'warn'
        : connectionState === 'error'
          ? 'bad'
          : 'idle';

  return (
    <div
      ref={rootRef}
      className={cn(
        'relative min-w-0',
        mobile && 'w-full',
        statusBar && 'flex-1',
        // The desktop status line is one 20px row; a taller button stood out of
        // it and made the page 3px taller than the window.
        !mobile && !statusBar && 'h-full',
        // On the desktop status line the name holds its width (up to the
        // button's max) and the session ids beside it truncate instead.
        !mobile && !statusBar && 'shrink-0',
      )}
    >
      <button
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={t('profiles.switcherLabel')}
        title={
          backgroundBlockedCount > 0
            ? t('profiles.backgroundBlockedTitle', { count: backgroundBlockedCount })
            : undefined
        }
        onClick={() => setOpen((value) => !value)}
        className={cn(
          'tui-focusable flex min-w-0 items-center gap-1.5 border border-transparent text-left text-tui-muted transition-colors hover:border-tui-border hover:text-tui-accent',
          statusBar
            ? 'min-h-11 w-full max-w-none px-2'
            : mobile
              ? 'min-h-11 w-full px-2'
              : 'h-full max-w-[18rem] px-1',
        )}
      >
        <StatusDot level={statusLevel} />
        <span className={cn('min-w-0 truncate text-tui-text', statusBar && 'flex-1')}>{label}</span>
        {backgroundBlockedCount > 0 ? (
          <span
            data-testid="host-switcher-bg-blocked"
            title={t('profiles.backgroundBlockedTitle', { count: backgroundBlockedCount })}
            className="h-1.5 w-1.5 shrink-0 rounded-full bg-tui-warn"
          />
        ) : null}
        <span aria-hidden="true" className="shrink-0 text-tui-faint">
          {open ? GLYPH.chevronDown : GLYPH.chevronRight}
        </span>
      </button>

      {open && (
        <div
          role="menu"
          aria-label={t('profiles.switcherLabel')}
          className={cn(
            'absolute bottom-full left-0 z-[100] mb-1 max-h-[min(70vh,24rem)] overflow-y-auto border border-tui-border bg-tui-base p-1 shadow-lg',
            statusBar
              ? 'w-80 max-w-[calc(100vw-1rem)]'
              : mobile
                ? 'inset-x-0 bottom-auto top-full mt-1 mb-0 w-full'
                : 'w-80 max-w-[calc(100vw-1rem)]',
          )}
        >
          <div className="border-b border-tui-border-dim px-2 py-1 text-tui-sm uppercase text-tui-faint">
            {t('profiles.title')}
          </div>

          {profiles.length === 0 ? (
            <p className="px-2 py-2 text-tui-sm text-tui-muted">{t('profiles.empty')}</p>
          ) : (
            profiles.map((profile) => {
              const active = profile.id === activeProfileId;
              const editing = profile.id === editingId;
              const summary: HostAgentStatusSummary | null | undefined = active
                ? agentStatus
                  ? { counts: agentStatus.counts, total: agentStatus.total }
                  : null
                : byProfileId[profile.id];
              // A profile named after its host has nothing else to say under
              // itself — printing the same string twice reads as a duplicate
              // row, not a subtitle.
              const sub = profile.hostname || profile.hostId || profile.wsUrl;
              const showSub = sub && sub !== profile.displayName;
              return (
                <div
                  key={profile.id}
                  role="none"
                  className="border-b border-tui-border-dim last:border-b-0"
                >
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      role="menuitem"
                      aria-current={active ? 'true' : undefined}
                      onClick={() => {
                        switchProfile(profile.id);
                        setOpen(false);
                      }}
                      className={cn(
                        'tui-focusable flex min-h-11 min-w-0 flex-1 items-center gap-2 px-2 text-left text-tui transition-colors hover:bg-tui-selection',
                        active ? 'text-tui-accent' : 'text-tui-text',
                      )}
                    >
                      <span aria-hidden="true" className="w-3 shrink-0">
                        {active ? GLYPH.cursor : ''}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate font-bold">{profile.displayName}</span>
                        {showSub ? (
                          <span className="block truncate text-tui-sm text-tui-faint" title={sub}>
                            {sub}
                          </span>
                        ) : null}
                      </span>
                      <HostAgentBadges summary={summary} t={t} />
                      {active && (
                        <span className="shrink-0 text-tui-sm text-tui-ok">
                          {t('profiles.current')}
                        </span>
                      )}
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      aria-label={t('profiles.rename')}
                      title={t('profiles.rename')}
                      onClick={() => beginRename(profile.id, profile.displayName)}
                      className="tui-focusable min-h-11 min-w-11 px-2 text-tui-muted hover:text-tui-accent"
                    >
                      {GLYPH.ellipsis}
                    </button>
                  </div>

                  {editing && (
                    <div className="grid grid-cols-2 gap-1 px-2 pb-2">
                      {confirmingRemove && (
                        <p className="col-span-2 text-tui-sm leading-snug text-tui-warn">
                          {t('profiles.removeConfirm')}
                        </p>
                      )}
                      <input
                        // biome-ignore lint/a11y/noAutofocus: the user just asked to rename; the field is what they came for
                        autoFocus
                        value={nameDraft}
                        maxLength={64}
                        onChange={(event) => setNameDraft(event.target.value)}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter') commitRename(profile.id);
                          if (event.key === 'Escape') {
                            // Leaves the rename, not the whole menu.
                            event.stopPropagation();
                            setEditingId(null);
                          }
                        }}
                        aria-label={t('profiles.rename')}
                        className="tui-input col-span-2 h-11 min-w-0 px-2 py-1 text-tui"
                      />
                      <Button
                        onClick={() => commitRename(profile.id)}
                        variant="primary"
                        className="h-11 w-full min-w-0 whitespace-nowrap"
                      >
                        {t('common.save')}
                      </Button>
                      <Button
                        onClick={() => remove(profile.id)}
                        variant="danger"
                        className="h-11 w-full min-w-0 whitespace-nowrap"
                      >
                        {confirmingRemove ? t('profiles.removeConfirmYes') : t('profiles.remove')}
                      </Button>
                      {confirmingRemove && (
                        <Button
                          onClick={() => setConfirmingRemove(false)}
                          className="col-span-2 h-11 w-full min-w-0 whitespace-nowrap"
                        >
                          {t('common.cancel')}
                        </Button>
                      )}
                    </div>
                  )}
                </div>
              );
            })
          )}

          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setOpen(false);
              onAddProfile();
            }}
            className="tui-focusable flex min-h-11 w-full items-center gap-2 px-2 text-left text-tui-accent hover:bg-tui-selection"
          >
            <span aria-hidden="true">+</span>
            <span>{t('profiles.addHost')}</span>
          </button>
        </div>
      )}
    </div>
  );
};
