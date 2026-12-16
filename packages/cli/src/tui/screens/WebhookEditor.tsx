import { useState } from 'react';
import { Box, Text, useInput } from 'ink';
import { theme } from '../theme.js';
import { FieldRow, Message, Panel, Selectable } from '../components/common.js';
import { TextField } from '../components/TextField.js';
import { ChoiceList } from './Relay.js';
import {
  WEBHOOK_FORMATS,
  type Translate,
  type WebhookFormat,
  type WebhookTarget,
  validateWebhookUrl,
} from '../api.js';

type EditorRowId =
  | 'enabled'
  | 'format'
  | 'name'
  | 'url'
  | 'token'
  | 'chatId'
  | 'apply'
  | 'delete'
  | 'cancel';

type ActiveField = 'format' | 'name' | 'url' | 'token' | 'chatId' | null;

export type WebhookEditorProps = {
  t: Translate;
  initial: WebhookTarget | null;
  existingIds: string[];
  onSave: (target: WebhookTarget) => void;
  onDelete?: () => void;
  onCancel: () => void;
};

function nextTargetId(existingIds: string[]): string {
  const taken = new Set(existingIds);
  let index = 1;
  while (taken.has(`webhook-${index}`)) index += 1;
  return `webhook-${index}`;
}

function defaultTargetName(format: WebhookFormat, url: string): string {
  try {
    const host = new URL(url).hostname;
    if (host) return `${format} (${host})`;
  } catch {
    // URL is validated before naming; fallback to format label.
  }
  return format;
}

export function WebhookEditor({
  t,
  initial,
  existingIds,
  onSave,
  onDelete,
  onCancel,
}: WebhookEditorProps) {
  const [enabled, setEnabled] = useState(initial ? initial.enabled : true);
  const [format, setFormat] = useState<WebhookFormat>(initial ? initial.format : 'generic');
  const [name, setName] = useState(initial ? initial.name : '');
  const [url, setUrl] = useState(initial ? initial.url : '');
  const [token, setToken] = useState(initial?.token ?? '');
  const [chatId, setChatId] = useState(initial?.chatId ?? '');
  const [selected, setSelected] = useState<EditorRowId>(initial ? 'enabled' : 'format');
  const [activeField, setActiveField] = useState<ActiveField>(null);
  const [error, setError] = useState<string | null>(null);

  const rows: EditorRowId[] = [
    ...(initial ? (['enabled'] as const) : []),
    'format',
    'name',
    'url',
    'token',
    ...(format === 'telegram' ? (['chatId'] as const) : []),
    'apply',
    ...(initial && onDelete ? (['delete'] as const) : []),
    'cancel',
  ];

  const apply = () => {
    const validUrl = validateWebhookUrl(url);
    if (!validUrl) {
      setError(t('error.invalidWebhookUrl'));
      setSelected('url');
      return;
    }
    const target: WebhookTarget = {
      id: initial ? initial.id : nextTargetId(existingIds),
      name: name.trim() || defaultTargetName(format, validUrl),
      enabled,
      format,
      url: validUrl,
      ...(token.trim() ? { token: token.trim() } : {}),
      ...(format === 'telegram' && chatId.trim() ? { chatId: chatId.trim() } : {}),
      ...(initial?.headers ? { headers: initial.headers } : {}),
    };
    onSave(target);
  };

  const activate = (id: EditorRowId) => {
    setError(null);
    if (id === 'enabled') {
      setEnabled((current) => !current);
      return;
    }
    if (id === 'format' || id === 'name' || id === 'url' || id === 'token' || id === 'chatId') {
      setActiveField(id);
      return;
    }
    if (id === 'apply') {
      apply();
      return;
    }
    if (id === 'delete') {
      onDelete?.();
      return;
    }
    if (id === 'cancel') {
      onCancel();
    }
  };

  useInput(
    (_input, key) => {
      if (key.escape) {
        onCancel();
        return;
      }
      const index = rows.indexOf(selected);
      const safeIndex = index >= 0 ? index : 0;
      if (key.upArrow) setSelected(rows[(safeIndex - 1 + rows.length) % rows.length]);
      else if (key.downArrow) setSelected(rows[(safeIndex + 1) % rows.length]);
      else if (key.return) activate(rows[safeIndex]);
    },
    { isActive: activeField === null },
  );

  if (activeField === 'format') {
    return (
      <Panel title={t('notifications.targetFormat')}>
        <ChoiceList
          options={WEBHOOK_FORMATS.map((fmt) => ({
            id: fmt,
            label: t(`notifications.format.${fmt}`),
            description: t(`notifications.format.${fmt}.description`),
          }))}
          current={format}
          onPick={(picked) => {
            setFormat(picked as WebhookFormat);
            setActiveField(null);
          }}
          onCancel={() => setActiveField(null)}
        />
      </Panel>
    );
  }

  return (
    <Panel title={initial ? t('notifications.editorEditTitle') : t('notifications.editorAddTitle')}>
      {initial ? (
        <FieldRow
          label={t('notifications.targetEnabled')}
          selected={selected === 'enabled'}
          onSelect={() => {
            setSelected('enabled');
            activate('enabled');
          }}
          onHover={() => setSelected('enabled')}
        >
          <Text color={enabled ? theme.ok : theme.muted}>
            {enabled ? `[×] ${t('common.on')}` : `[ ] ${t('common.off')}`}
          </Text>
        </FieldRow>
      ) : null}

      <FieldRow
        label={t('notifications.targetFormat')}
        selected={selected === 'format'}
        onSelect={() => {
          setSelected('format');
          activate('format');
        }}
        onHover={() => setSelected('format')}
      >
        <Text>{t(`notifications.format.${format}`)}</Text>
      </FieldRow>

      <FieldRow
        label={t('notifications.targetName')}
        selected={selected === 'name'}
        onSelect={() => {
          setSelected('name');
          activate('name');
        }}
        onHover={() => setSelected('name')}
      >
        <TextField
          value={name}
          placeholder={t(`notifications.format.${format}`)}
          active={activeField === 'name'}
          onSubmit={(value) => {
            setName(value.trim());
            setActiveField(null);
          }}
          onCancel={() => setActiveField(null)}
        />
      </FieldRow>

      <FieldRow
        label={t('notifications.targetUrl')}
        selected={selected === 'url'}
        onSelect={() => {
          setSelected('url');
          activate('url');
        }}
        onHover={() => setSelected('url')}
      >
        <TextField
          value={url}
          placeholder="https://…"
          active={activeField === 'url'}
          onSubmit={(value) => {
            setUrl(value.trim());
            setActiveField(null);
          }}
          onCancel={() => setActiveField(null)}
        />
      </FieldRow>

      <FieldRow
        label={t('notifications.targetToken')}
        selected={selected === 'token'}
        onSelect={() => {
          setSelected('token');
          activate('token');
        }}
        onHover={() => setSelected('token')}
      >
        <TextField
          value={token}
          placeholder={t('placeholder.none')}
          active={activeField === 'token'}
          mask
          onSubmit={(value) => {
            setToken(value.trim());
            setActiveField(null);
          }}
          onCancel={() => setActiveField(null)}
        />
      </FieldRow>

      {format === 'telegram' ? (
        <FieldRow
          label={t('notifications.targetChatId')}
          selected={selected === 'chatId'}
          onSelect={() => {
            setSelected('chatId');
            activate('chatId');
          }}
          onHover={() => setSelected('chatId')}
        >
          <TextField
            value={chatId}
            placeholder="-1001234567890"
            active={activeField === 'chatId'}
            onSubmit={(value) => {
              setChatId(value.trim());
              setActiveField(null);
            }}
            onCancel={() => setActiveField(null)}
          />
        </FieldRow>
      ) : null}

      <Box flexDirection="column" marginTop={1}>
        <Selectable
          selected={selected === 'apply'}
          onSelect={() => {
            setSelected('apply');
            activate('apply');
          }}
          onHover={() => setSelected('apply')}
        >
          {t('notifications.targetSave')}
        </Selectable>
        {initial && onDelete ? (
          <Selectable
            selected={selected === 'delete'}
            onSelect={() => {
              setSelected('delete');
              activate('delete');
            }}
            onHover={() => setSelected('delete')}
          >
            {t('notifications.targetDelete')}
          </Selectable>
        ) : null}
        <Selectable
          selected={selected === 'cancel'}
          onSelect={() => {
            setSelected('cancel');
            activate('cancel');
          }}
          onHover={() => setSelected('cancel')}
        >
          {t('common.cancel')}
        </Selectable>
      </Box>

      <Message text={error} level="error" />
    </Panel>
  );
}
