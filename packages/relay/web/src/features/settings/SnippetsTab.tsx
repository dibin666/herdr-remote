// Settings tab for managing user-defined terminal snippets / prompt macros.

import type React from 'react';
import { useState } from 'react';
import { useSettings } from '@/context/TerminalContext';
import {
  createSnippetId,
  deriveSnippetLabel,
  MAX_SNIPPETS,
  MAX_SNIPPET_LABEL_LENGTH,
  MAX_SNIPPET_TEXT_LENGTH,
  SNIPPET_PRESETS,
  type SnippetPreset,
  type UserSnippet,
} from '@/features/keyboard/snippets';
import { cn } from '@/shared/lib/cn';
import { Button, FieldLabel, GLYPH, IconButton, Input, SettingSection, Toggle } from '@/shared/ui';
import { COMPACT, COMPACT_FIELD, CONTROL_FIELD, toggleWords } from './styles';

export const SnippetsTab: React.FC = () => {
  const { settings, updateSettings, t } = useSettings();
  const toggles = toggleWords(t);
  const snippets = settings.snippets;

  const [draftLabel, setDraftLabel] = useState('');
  const [draftText, setDraftText] = useState('');
  const [draftSubmit, setDraftSubmit] = useState(true);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editLabel, setEditLabel] = useState('');
  const [editText, setEditText] = useState('');
  const [editSubmit, setEditSubmit] = useState(true);

  const canAddMore = snippets.length < MAX_SNIPPETS;

  const handleAdd = (event: React.FormEvent) => {
    event.preventDefault();
    if (!canAddMore || draftText.trim().length === 0) return;
    const text = draftText.slice(0, MAX_SNIPPET_TEXT_LENGTH);
    const label = (draftLabel.trim() || deriveSnippetLabel(text)).slice(
      0,
      MAX_SNIPPET_LABEL_LENGTH,
    );
    if (!label) return;
    const created: UserSnippet = {
      id: createSnippetId(),
      label,
      text,
      submit: draftSubmit,
    };
    updateSettings({ snippets: [...snippets, created] });
    setDraftLabel('');
    setDraftText('');
    setDraftSubmit(true);
  };

  const startEdit = (snippet: UserSnippet) => {
    setEditingId(snippet.id);
    setEditLabel(snippet.label);
    setEditText(snippet.text);
    setEditSubmit(snippet.submit);
  };

  const cancelEdit = () => {
    setEditingId(null);
  };

  const saveEdit = (id: string) => {
    if (editText.trim().length === 0) return;
    const text = editText.slice(0, MAX_SNIPPET_TEXT_LENGTH);
    const label = (editLabel.trim() || deriveSnippetLabel(text)).slice(0, MAX_SNIPPET_LABEL_LENGTH);
    if (!label) return;
    const updated = snippets.map((item) =>
      item.id === id ? { ...item, label, text, submit: editSubmit } : item,
    );
    updateSettings({ snippets: updated });
    setEditingId(null);
  };

  const handleMove = (index: number, direction: 'up' | 'down') => {
    const targetIndex = direction === 'up' ? index - 1 : index + 1;
    if (targetIndex < 0 || targetIndex >= snippets.length) return;
    const next = [...snippets];
    const current = next[index];
    next[index] = next[targetIndex];
    next[targetIndex] = current;
    updateSettings({ snippets: next });
  };

  const handleDelete = (id: string) => {
    updateSettings({ snippets: snippets.filter((item) => item.id !== id) });
    if (editingId === id) setEditingId(null);
  };

  const isPresetAdded = (preset: SnippetPreset) =>
    snippets.some((item) => item.text === preset.text && item.submit === preset.submit);

  const handleAddPreset = (preset: SnippetPreset) => {
    if (!canAddMore || isPresetAdded(preset)) return;
    const created: UserSnippet = {
      id: createSnippetId(),
      label: preset.label,
      text: preset.text,
      submit: preset.submit,
    };
    updateSettings({ snippets: [...snippets, created] });
  };

  return (
    <div className="space-y-4">
      <SettingSection
        title={t('snippets.sectionSaved')}
        aside={
          <span className="text-tui-sm text-tui-faint">
            {t('snippets.count', { count: snippets.length })}
          </span>
        }
      >
        {snippets.length === 0 ? (
          <div className="py-2 text-tui-sm text-tui-faint">{t('snippets.emptyList')}</div>
        ) : (
          <div className="divide-y divide-tui-border-dim">
            {snippets.map((snippet, index) =>
              editingId === snippet.id ? (
                <div
                  key={snippet.id}
                  data-testid={`snippet-edit-form-${snippet.id}`}
                  className="space-y-2 py-2"
                >
                  <div className="grid gap-2 sm:grid-cols-2">
                    <div className="space-y-1">
                      <FieldLabel htmlFor={`snippet-edit-label-${snippet.id}`}>
                        {t('snippets.labelField')}
                      </FieldLabel>
                      <Input
                        id={`snippet-edit-label-${snippet.id}`}
                        value={editLabel}
                        maxLength={MAX_SNIPPET_LABEL_LENGTH}
                        onChange={(event) => setEditLabel(event.target.value)}
                        className={COMPACT_FIELD}
                      />
                    </div>
                    <div className="space-y-1">
                      <span className="block text-tui-sm font-bold text-tui-muted">
                        {t('snippets.submitField')}
                      </span>
                      <Toggle
                        label={t('snippets.submitField')}
                        {...toggles}
                        checked={editSubmit}
                        onChange={setEditSubmit}
                        className="h-7 w-28"
                      />
                    </div>
                  </div>
                  <div className="space-y-1">
                    <FieldLabel htmlFor={`snippet-edit-text-${snippet.id}`}>
                      {t('snippets.textField')}
                    </FieldLabel>
                    <textarea
                      id={`snippet-edit-text-${snippet.id}`}
                      rows={2}
                      value={editText}
                      maxLength={MAX_SNIPPET_TEXT_LENGTH}
                      onChange={(event) => setEditText(event.target.value)}
                      className="tui-input w-full resize-y px-2 py-1 text-tui"
                    />
                  </div>
                  <div className="flex items-center justify-end gap-1.5">
                    <Button variant="ghost" onClick={cancelEdit} className={COMPACT}>
                      {t('common.cancel')}
                    </Button>
                    <Button
                      variant="primary"
                      disabled={editText.trim().length === 0}
                      onClick={() => saveEdit(snippet.id)}
                      className={COMPACT}
                    >
                      {t('common.save')}
                    </Button>
                  </div>
                </div>
              ) : (
                <div
                  key={snippet.id}
                  data-testid={`snippet-row-${snippet.id}`}
                  className="flex items-center gap-2 py-1.5"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="truncate font-bold text-tui-text">{snippet.label}</span>
                      {snippet.submit ? (
                        <span className="shrink-0 border border-tui-info/40 px-1 text-tui-sm text-tui-info">
                          {t('snippets.autoEnterBadge')}
                        </span>
                      ) : null}
                    </div>
                    <div className="truncate text-tui-sm text-tui-faint">{snippet.text}</div>
                  </div>
                  <Button
                    variant="ghost"
                    onClick={() => startEdit(snippet)}
                    className={COMPACT}
                    aria-label={`${t('snippets.editAction')} ${snippet.label}`}
                  >
                    {t('snippets.editAction')}
                  </Button>
                  <IconButton
                    disabled={index === 0}
                    onClick={() => handleMove(index, 'up')}
                    title={t('virtualKeyboard.moveUp')}
                    aria-label={`${t('virtualKeyboard.moveUp')} ${snippet.label}`}
                  >
                    ↑
                  </IconButton>
                  <IconButton
                    disabled={index === snippets.length - 1}
                    onClick={() => handleMove(index, 'down')}
                    title={t('virtualKeyboard.moveDown')}
                    aria-label={`${t('virtualKeyboard.moveDown')} ${snippet.label}`}
                  >
                    ↓
                  </IconButton>
                  <IconButton
                    variant="danger"
                    onClick={() => handleDelete(snippet.id)}
                    title={t('snippets.deleteAction')}
                    aria-label={`${t('snippets.deleteAction')} ${snippet.label}`}
                  >
                    {GLYPH.cross}
                  </IconButton>
                </div>
              ),
            )}
          </div>
        )}
      </SettingSection>

      <SettingSection title={t('snippets.sectionAdd')}>
        <form onSubmit={handleAdd} className="space-y-2 py-1.5">
          <div className="grid gap-2 sm:grid-cols-2">
            <div className="space-y-1">
              <FieldLabel htmlFor="snippet-new-label">{t('snippets.labelField')}</FieldLabel>
              <Input
                id="snippet-new-label"
                data-testid="snippet-new-label"
                value={draftLabel}
                maxLength={MAX_SNIPPET_LABEL_LENGTH}
                placeholder={t('snippets.labelPlaceholder')}
                onChange={(event) => setDraftLabel(event.target.value)}
                className={CONTROL_FIELD}
              />
            </div>
            <div className="space-y-1">
              <span className="block text-tui-sm font-bold text-tui-muted">
                {t('snippets.submitField')}
              </span>
              <Toggle
                label={t('snippets.submitField')}
                {...toggles}
                checked={draftSubmit}
                onChange={setDraftSubmit}
                className="h-8 w-28"
              />
            </div>
          </div>
          <div className="space-y-1">
            <FieldLabel htmlFor="snippet-new-text" hint={t('snippets.textHint')}>
              {t('snippets.textField')}
            </FieldLabel>
            <textarea
              id="snippet-new-text"
              data-testid="snippet-new-text"
              rows={2}
              value={draftText}
              maxLength={MAX_SNIPPET_TEXT_LENGTH}
              placeholder={t('snippets.textPlaceholder')}
              onChange={(event) => setDraftText(event.target.value)}
              className="tui-input w-full resize-y px-2 py-1 text-tui"
            />
          </div>
          <Button
            type="submit"
            variant="primary"
            glyph="+"
            disabled={!canAddMore || draftText.trim().length === 0}
            className={CONTROL_FIELD}
            data-testid="snippet-add-submit"
          >
            {t('snippets.addAction')}
          </Button>
        </form>
      </SettingSection>

      <SettingSection title={t('snippets.sectionPresets')}>
        <div className="flex flex-wrap gap-1.5 py-1.5">
          {SNIPPET_PRESETS.map((preset) => {
            const added = isPresetAdded(preset);
            return (
              <button
                key={preset.id}
                type="button"
                data-testid={`snippet-preset-${preset.id}`}
                disabled={added || !canAddMore}
                onClick={() => handleAddPreset(preset)}
                title={preset.text}
                className={cn(
                  'tui-focusable flex h-7 select-none items-center gap-1 border px-2 text-tui-sm transition-colors',
                  added
                    ? 'cursor-default border-tui-border-dim text-tui-faint'
                    : 'border-tui-border text-tui-text hover:border-tui-accent hover:text-tui-accent',
                )}
              >
                <span>{preset.label}</span>
                <span aria-hidden="true" className={added ? 'text-tui-ok' : 'text-tui-accent'}>
                  {added ? GLYPH.check : '+'}
                </span>
              </button>
            );
          })}
        </div>
      </SettingSection>
    </div>
  );
};
