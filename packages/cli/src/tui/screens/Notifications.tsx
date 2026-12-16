import { useState } from 'react';
import { Box, Text, useInput } from 'ink';
import type { AppContext } from '../App.js';
import { theme } from '../theme.js';
import { FieldRow, Message, Panel, Selectable } from '../components/common.js';
import { TextField } from '../components/TextField.js';
import { WebhookEditor } from './WebhookEditor.js';
import {
  MAX_COOLDOWN_MS,
  MAX_WEBHOOK_TARGETS,
  MIN_COOLDOWN_MS,
  type NotificationEvent,
  type NotificationsConfig,
  type WebhookTarget,
  hasNotificationTargets,
  saveDraft,
  sendTestNotification,
  validateCommandHook,
} from '../api.js';

const MS_PER_SECOND = 1_000;
const MAX_DISPLAY_URL_CHARS = 36;
const FIELD_LABEL_WIDTH = 26;

type Entry =
  | { id: 'enabled' | 'event:blocked' | 'event:done' | 'onlyWhenNoClient'; kind: 'toggle' }
  | { id: 'cooldown' | 'command'; kind: 'field' }
  | { id: string; kind: 'target'; target: WebhookTarget }
  | { id: 'add' | 'save' | 'test'; kind: 'action'; disabled?: boolean };

function formatUrlPreview(url: string): string {
  return url.length > MAX_DISPLAY_URL_CHARS ? `${url.slice(0, MAX_DISPLAY_URL_CHARS - 1)}…` : url;
}

function formatCooldownSeconds(cooldownMs: number): string {
  const seconds = cooldownMs / MS_PER_SECOND;
  return Number.isInteger(seconds) ? String(seconds) : seconds.toFixed(1);
}

export function NotificationsScreen({ ctx }: { ctx: AppContext }) {
  const { t, draft, editingId } = ctx;
  const notifications = draft.notifications;
  const [selected, setSelected] = useState('enabled');

  const updateNotifications = (updater: (current: NotificationsConfig) => NotificationsConfig) => {
    ctx.updateDraft({
      ...draft,
      notifications: updater(draft.notifications),
    });
  };

  const toggleEvent = (event: NotificationEvent) => {
    updateNotifications((current) => {
      const hasEvent = current.events.includes(event);
      const events = hasEvent
        ? current.events.filter((item) => item !== event)
        : [...current.events, event];
      return { ...current, events };
    });
  };

  const toggleTarget = (targetId: string) => {
    updateNotifications((current) => ({
      ...current,
      webhooks: current.webhooks.map((target) =>
        target.id === targetId ? { ...target, enabled: !target.enabled } : target,
      ),
    }));
  };

  const deleteTarget = (targetId: string) => {
    updateNotifications((current) => ({
      ...current,
      webhooks: current.webhooks.filter((target) => target.id !== targetId),
    }));
    ctx.notify((translate) => translate('notifications.targetDeleted'), 'info');
  };

  const save = () => {
    try {
      const result = saveDraft(draft);
      ctx.reloadConfig();
      ctx.notify((translate) => translate('common.saved', { path: result.path }), 'success');
    } catch (error) {
      ctx.notify(
        (translate) => translate('error.saveFailed', { message: (error as Error).message }),
        'error',
      );
    }
  };

  const sendTest = () => {
    if (!hasNotificationTargets(notifications)) {
      ctx.notify((translate) => translate('notifications.testNoTargets'), 'info');
      return;
    }
    ctx.run(async () => {
      const results = await sendTestNotification(notifications, { hostId: ctx.runtime.hostId });
      const failed = results.filter((entry) => !entry.ok);
      if (failed.length === 0) {
        ctx.notify(
          (translate) => translate('notifications.testOk', { count: results.length }),
          'success',
        );
        return;
      }
      const detail = failed
        .map((entry) => `${entry.targetName}: ${entry.error ?? 'error'}`)
        .join('; ');
      ctx.notify(
        (translate) =>
          translate('notifications.testFailed', {
            ok: results.length - failed.length,
            total: results.length,
            detail,
          }),
        'error',
      );
    });
  };

  const entries: Entry[] = [
    { id: 'enabled', kind: 'toggle' },
    { id: 'event:blocked', kind: 'toggle' },
    { id: 'event:done', kind: 'toggle' },
    { id: 'onlyWhenNoClient', kind: 'toggle' },
    { id: 'cooldown', kind: 'field' },
    { id: 'command', kind: 'field' },
    ...notifications.webhooks.map((target) => ({
      id: `target:${target.id}`,
      kind: 'target' as const,
      target,
    })),
    {
      id: 'add',
      kind: 'action',
      disabled: notifications.webhooks.length >= MAX_WEBHOOK_TARGETS,
    },
    { id: 'save', kind: 'action' },
    { id: 'test', kind: 'action' },
  ];

  const activeEntry = entries.find((entry) => entry.id === selected) ?? entries[0];

  const activate = (entry: Entry) => {
    if (entry.kind === 'action' && entry.disabled) {
      ctx.notify(
        (translate) => translate('notifications.maxTargets', { max: MAX_WEBHOOK_TARGETS }),
        'info',
      );
      return;
    }
    switch (entry.id) {
      case 'enabled':
        updateNotifications((current) => ({ ...current, enabled: !current.enabled }));
        return;
      case 'event:blocked':
        toggleEvent('blocked');
        return;
      case 'event:done':
        toggleEvent('done');
        return;
      case 'onlyWhenNoClient':
        updateNotifications((current) => ({
          ...current,
          onlyWhenNoClient: !current.onlyWhenNoClient,
        }));
        return;
      case 'cooldown':
      case 'command':
        ctx.setEditing(entry.id);
        return;
      case 'add':
        ctx.setEditing('target:new');
        return;
      case 'save':
        save();
        return;
      case 'test':
        sendTest();
        return;
      default:
        if (entry.kind === 'target') {
          ctx.setEditing(entry.id);
        }
    }
  };

  useInput(
    (input, key) => {
      const index = entries.findIndex((entry) => entry.id === activeEntry.id);
      const safeIndex = index >= 0 ? index : 0;
      if (key.upArrow) {
        setSelected(entries[(safeIndex - 1 + entries.length) % entries.length].id);
      } else if (key.downArrow) {
        setSelected(entries[(safeIndex + 1) % entries.length].id);
      } else if (key.return) {
        activate(entries[safeIndex]);
      } else if (input === 's') {
        save();
      } else if (activeEntry.kind === 'target' && input === ' ') {
        toggleTarget(activeEntry.target.id);
      } else if (activeEntry.kind === 'target' && (input === 'd' || key.backspace || key.delete)) {
        deleteTarget(activeEntry.target.id);
        setSelected('add');
      }
    },
    { isActive: editingId === null },
  );

  // Full-panel modal editor for adding or editing a webhook target.
  if (editingId === 'target:new' || editingId?.startsWith('target:')) {
    const targetId = editingId === 'target:new' ? null : editingId.slice('target:'.length);
    const existing = targetId
      ? (notifications.webhooks.find((item) => item.id === targetId) ?? null)
      : null;
    return (
      <WebhookEditor
        t={t}
        initial={existing}
        existingIds={notifications.webhooks.map((item) => item.id)}
        onSave={(target) => {
          updateNotifications((current) => {
            if (existing) {
              return {
                ...current,
                webhooks: current.webhooks.map((item) => (item.id === existing.id ? target : item)),
              };
            }
            return {
              ...current,
              webhooks: [...current.webhooks, target].slice(0, MAX_WEBHOOK_TARGETS),
            };
          });
          setSelected(`target:${target.id}`);
          ctx.setEditing(null);
          ctx.notify(
            (translate) =>
              translate(existing ? 'notifications.targetUpdated' : 'notifications.targetAdded'),
            'success',
          );
        }}
        onDelete={
          existing
            ? () => {
                deleteTarget(existing.id);
                setSelected('add');
                ctx.setEditing(null);
              }
            : undefined
        }
        onCancel={() => ctx.setEditing(null)}
      />
    );
  }

  const toggleRows: Array<{ id: Entry['id']; label: string; checked: boolean }> = [
    { id: 'enabled', label: t('notifications.enabled'), checked: notifications.enabled },
    {
      id: 'event:blocked',
      label: t('notifications.eventBlocked'),
      checked: notifications.events.includes('blocked'),
    },
    {
      id: 'event:done',
      label: t('notifications.eventDone'),
      checked: notifications.events.includes('done'),
    },
    {
      id: 'onlyWhenNoClient',
      label: t('notifications.onlyWhenNoClient'),
      checked: notifications.onlyWhenNoClient,
    },
  ];

  const applyCooldown = (raw: string) => {
    const seconds = Number(raw.trim());
    const ms = Math.round(seconds * MS_PER_SECOND);
    if (!Number.isFinite(seconds) || ms < MIN_COOLDOWN_MS || ms > MAX_COOLDOWN_MS) {
      ctx.notify((translate) => translate('error.invalidCooldown'), 'error');
      return false;
    }
    updateNotifications((current) => ({ ...current, cooldownMs: ms }));
    return true;
  };

  const applyCommand = (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed) {
      updateNotifications((current) => {
        const next = { ...current };
        delete next.command;
        return next;
      });
      return true;
    }
    const valid = validateCommandHook(trimmed);
    if (!valid) {
      ctx.notify((translate) => translate('error.invalidCommandHook'), 'error');
      return false;
    }
    updateNotifications((current) => ({ ...current, command: valid }));
    return true;
  };

  return (
    <Panel title={t('notifications.title')}>
      {toggleRows.map((row) => (
        <FieldRow
          key={row.id}
          label={row.label}
          labelWidth={FIELD_LABEL_WIDTH}
          selected={activeEntry.id === row.id}
          onSelect={() => {
            setSelected(row.id);
            const entry = entries.find((item) => item.id === row.id);
            if (entry) activate(entry);
          }}
          onHover={() => setSelected(row.id)}
        >
          <Text color={row.checked ? theme.ok : theme.muted}>
            {row.checked ? `[×] ${t('common.on')}` : `[ ] ${t('common.off')}`}
          </Text>
        </FieldRow>
      ))}

      <FieldRow
        label={t('notifications.cooldown')}
        labelWidth={FIELD_LABEL_WIDTH}
        selected={activeEntry.id === 'cooldown'}
        onSelect={() => {
          setSelected('cooldown');
          ctx.setEditing('cooldown');
        }}
        onHover={() => setSelected('cooldown')}
      >
        <TextField
          value={formatCooldownSeconds(notifications.cooldownMs)}
          placeholder="15"
          active={editingId === 'cooldown'}
          onSubmit={(value) => {
            if (applyCooldown(value)) ctx.setEditing(null);
          }}
          onCancel={() => ctx.setEditing(null)}
        />
      </FieldRow>

      <FieldRow
        label={t('notifications.command')}
        labelWidth={FIELD_LABEL_WIDTH}
        selected={activeEntry.id === 'command'}
        onSelect={() => {
          setSelected('command');
          ctx.setEditing('command');
        }}
        onHover={() => setSelected('command')}
      >
        <TextField
          value={notifications.command ?? ''}
          placeholder={t('placeholder.none')}
          active={editingId === 'command'}
          onSubmit={(value) => {
            if (applyCommand(value)) ctx.setEditing(null);
          }}
          onCancel={() => ctx.setEditing(null)}
        />
      </FieldRow>

      <Box marginTop={1} flexDirection="column">
        <Text color={theme.muted}>
          {t('notifications.targets', {
            count: notifications.webhooks.length,
            max: MAX_WEBHOOK_TARGETS,
          })}
        </Text>
        {notifications.webhooks.length === 0 ? (
          <Text color={theme.muted}>{`  ${t('notifications.noTargets')}`}</Text>
        ) : (
          notifications.webhooks.map((target) => {
            const rowId = `target:${target.id}`;
            return (
              <Selectable
                key={rowId}
                selected={activeEntry.id === rowId}
                onSelect={() => {
                  setSelected(rowId);
                  ctx.setEditing(rowId);
                }}
                onHover={() => setSelected(rowId)}
              >
                {`${target.enabled ? '[×]' : '[ ]'} ${target.name} (${target.format})  ${formatUrlPreview(target.url)}`}
              </Selectable>
            );
          })
        )}
      </Box>

      <Box marginTop={1} flexDirection="column">
        <Selectable
          selected={activeEntry.id === 'add'}
          disabled={notifications.webhooks.length >= MAX_WEBHOOK_TARGETS}
          onSelect={() => {
            setSelected('add');
            const entry = entries.find((item) => item.id === 'add');
            if (entry) activate(entry);
          }}
          onHover={() => setSelected('add')}
        >
          {t('notifications.addTarget')}
        </Selectable>
        <Selectable
          selected={activeEntry.id === 'save'}
          onSelect={() => {
            setSelected('save');
            save();
          }}
          onHover={() => setSelected('save')}
        >
          {t('common.save')}
        </Selectable>
        <Selectable
          selected={activeEntry.id === 'test'}
          onSelect={() => {
            setSelected('test');
            sendTest();
          }}
          onHover={() => setSelected('test')}
        >
          {t('notifications.test')}
        </Selectable>
      </Box>

      {activeEntry.id === 'onlyWhenNoClient' ? (
        <Box marginTop={1}>
          <Text color={theme.muted}>{t('notifications.onlyWhenNoClientHint')}</Text>
        </Box>
      ) : activeEntry.id === 'command' ? (
        <Box marginTop={1}>
          <Text color={theme.muted}>{t('notifications.commandHint')}</Text>
        </Box>
      ) : activeEntry.kind === 'target' ? (
        <Box marginTop={1}>
          <Text color={theme.muted}>{t('notifications.targetHint')}</Text>
        </Box>
      ) : null}

      {ctx.dirty ? (
        <Box marginTop={1}>
          <Text color={theme.warn}>{t('hint.unsavedChanges')}</Text>
        </Box>
      ) : null}

      <Message text={ctx.message?.text ?? null} level={ctx.message?.level ?? 'info'} />
    </Panel>
  );
}
