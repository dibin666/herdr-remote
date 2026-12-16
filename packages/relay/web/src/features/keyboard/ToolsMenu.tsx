// The desktop's terminal-input tools, one popover on the status line.
//
// On a fine-pointer device the touch key bar is off by default, so the
// actions that used to live at its tail — paste, uploads, the file list —
// need a home that is not a key cap. This is it: one word on the status line
// opening a small menu above it, plus the switch that brings the key bar
// back for whoever wants it.

import type React from 'react';
import { useEffect, useRef, useState } from 'react';
import { useConnection, useSettings, useTerminalIO } from '@/context/TerminalContext';
import { FileListModal } from '@/features/files/FileListModal';
import { PasteFallbackModal } from '@/features/paste/PasteFallbackModal';
import { isMacPlatform } from '@/features/terminal/find/terminalSearch';
import { GLYPH } from '@/shared/ui';
import { KeyIcon, type KeyIconName } from './KeyLabel';
import { UploadFileInputs } from './UploadControls';
import { useKeySender } from './useKeySender';

const rowClass =
  'tui-focusable group flex h-9 w-full select-none items-center gap-2 px-2 text-left text-tui transition-colors hover:bg-tui-selection hover:text-tui-accent';

const ToolRow: React.FC<{
  icon: KeyIconName;
  label: string;
  aside?: React.ReactNode;
  ariaExpanded?: boolean;
  testId?: string;
  onClick: () => void;
}> = ({ icon, label, aside, ariaExpanded, testId, onClick }) => (
  <button
    type="button"
    data-testid={testId}
    aria-expanded={ariaExpanded}
    className={rowClass}
    onClick={onClick}
  >
    <span aria-hidden="true" className="text-tui-faint group-hover:text-tui-accent">
      <KeyIcon name={icon} />
    </span>
    <span className="min-w-0 flex-1 truncate">{label}</span>
    {aside ? <span className="shrink-0 text-tui-sm text-tui-faint">{aside}</span> : null}
  </button>
);

export interface ToolsMenuProps {
  onOpenFind?: () => void;
  onOpenSnippetsSettings?: () => void;
}

export const ToolsMenu: React.FC<ToolsMenuProps> = ({ onOpenFind, onOpenSnippetsSettings }) => {
  const { settings, updateSettings, t } = useSettings();
  const { isController } = useConnection();
  const { sendKey, warnViewerMode } = useTerminalIO();
  const { sendSnippet } = useKeySender();
  const [open, setOpen] = useState(false);
  const [snippetsOpen, setSnippetsOpen] = useState(false);
  const [pasteOpen, setPasteOpen] = useState(false);
  const [filesOpen, setFilesOpen] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const anyFileInputRef = useRef<HTMLInputElement | null>(null);
  const rootRef = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    if (!open) {
      setSnippetsOpen(false);
      return;
    }
    const onPointerDown = (event: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  const pick = (action: () => void) => () => {
    if (!isController) {
      warnViewerMode();
      return;
    }
    setOpen(false);
    action();
  };

  return (
    <span ref={rootRef} className="relative inline-flex items-center">
      <UploadFileInputs fileInputRef={fileInputRef} anyFileInputRef={anyFileInputRef} />
      <button
        type="button"
        data-testid="tools-menu-trigger"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        aria-haspopup="menu"
        className="tui-focusable select-none whitespace-nowrap text-tui-muted hover:text-tui-accent"
      >
        {t('tools.label')} ▴
      </button>

      {open && (
        <div
          role="menu"
          aria-label={t('tools.label')}
          data-testid="tools-menu"
          className="absolute bottom-full right-0 z-[100] mb-1 w-64 max-w-[calc(100vw-1rem)] border border-tui-border bg-tui-base p-1 shadow-lg"
        >
          {onOpenFind ? (
            <ToolRow
              icon="find"
              testId="tools-find-in-terminal"
              label={t('find.menuLabel')}
              aside={isMacPlatform() ? '⌘F' : 'Ctrl+Shift+F'}
              onClick={() => {
                setOpen(false);
                onOpenFind();
              }}
            />
          ) : null}
          <ToolRow
            icon="snippets"
            testId="tools-snippets-toggle"
            label={t('snippets.menuLabel')}
            ariaExpanded={snippetsOpen}
            aside={
              <span className="inline-flex items-center gap-1">
                {settings.snippets.length > 0 ? <span>{settings.snippets.length}</span> : null}
                <span aria-hidden="true">
                  {snippetsOpen ? GLYPH.chevronDown : GLYPH.chevronRight}
                </span>
              </span>
            }
            onClick={() => setSnippetsOpen((value) => !value)}
          />
          {snippetsOpen && (
            <div
              data-testid="tools-snippets-list"
              className="my-0.5 ml-3 max-h-48 space-y-0.5 overflow-y-auto border-l border-tui-border-dim pl-1"
            >
              {settings.snippets.length === 0 ? (
                <div className="px-2 py-1 text-tui-sm text-tui-faint">
                  {t('snippets.drawerEmpty')}
                </div>
              ) : (
                settings.snippets.map((snippet) => (
                  <button
                    key={snippet.id}
                    type="button"
                    data-testid={`tools-snippet-${snippet.id}`}
                    className="tui-focusable flex h-8 w-full select-none items-center gap-1.5 px-2 text-left text-tui-sm text-tui-text transition-colors hover:bg-tui-selection hover:text-tui-accent"
                    title={
                      snippet.submit
                        ? t('snippets.chipTitleSubmit', { text: snippet.text })
                        : t('snippets.chipTitleInsert', { text: snippet.text })
                    }
                    onClick={() => {
                      setOpen(false);
                      sendSnippet(snippet);
                    }}
                  >
                    <span className="min-w-0 flex-1 truncate">{snippet.label}</span>
                    {snippet.submit ? (
                      <span aria-hidden="true" className="shrink-0 text-tui-info">
                        <KeyIcon name="enter" />
                      </span>
                    ) : null}
                  </button>
                ))
              )}
              {onOpenSnippetsSettings ? (
                <button
                  type="button"
                  data-testid="tools-snippets-manage"
                  className="tui-focusable flex h-8 w-full select-none items-center gap-1.5 px-2 text-left text-tui-sm text-tui-muted transition-colors hover:bg-tui-selection hover:text-tui-accent"
                  onClick={() => {
                    setOpen(false);
                    onOpenSnippetsSettings();
                  }}
                >
                  <KeyIcon name="customize" />
                  <span className="truncate">{t('snippets.manageAction')}</span>
                </button>
              ) : null}
            </div>
          )}
          <div aria-hidden="true" className="mx-1 my-1 h-px bg-tui-border-dim" />
          <ToolRow
            icon="paste"
            label={t('clipboard.paste')}
            onClick={pick(() => setPasteOpen(true))}
          />
          <ToolRow
            icon="image"
            label={t('virtualKeyboard.uploadImage')}
            onClick={pick(() => fileInputRef.current?.click())}
          />
          <ToolRow
            icon="attach"
            label={t('virtualKeyboard.uploadFile')}
            onClick={pick(() => anyFileInputRef.current?.click())}
          />
          <ToolRow
            icon="folder"
            label={t('virtualKeyboard.fileList')}
            onClick={pick(() => setFilesOpen(true))}
          />
          <div aria-hidden="true" className="mx-1 my-1 h-px bg-tui-border-dim" />
          <ToolRow
            icon="customize"
            label={t('settings.touchKeyToolbar')}
            aside={
              <span className={settings.toolbarVisible ? 'text-tui-ok' : 'text-tui-faint'}>
                {settings.toolbarVisible ? t('settings.toggleOn') : t('settings.toggleOff')}
              </span>
            }
            onClick={() => {
              updateSettings({ toolbarVisible: !settings.toolbarVisible });
              setOpen(false);
            }}
          />
        </div>
      )}

      <PasteFallbackModal
        isOpen={pasteOpen}
        allowImage={false}
        onClose={() => setPasteOpen(false)}
        onSend={(text) => sendKey(text)}
      />
      <FileListModal isOpen={filesOpen} onClose={() => setFilesOpen(false)} />
    </span>
  );
};
