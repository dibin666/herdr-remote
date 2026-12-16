// Horizontal scrollable drawer above the touch key bar holding the user's
// custom snippets and prompt macros.

import { useSettings } from '@/context/TerminalContext';
import { cn } from '@/shared/lib/cn';
import { CAP_BASE, CAP_IDLE } from './caps';
import { KeyIcon } from './KeyLabel';
import type { UserSnippet } from './snippets';

export interface SnippetsDrawerProps {
  capHeight: string;
  onSend: (snippet: UserSnippet) => void;
  onManage?: () => void;
}

const DRAWER_ROW =
  'scrollbar-none flex items-center gap-1 overflow-x-auto border-b border-tui-border-dim bg-tui-crust p-1.5';

export function SnippetsDrawer({ capHeight, onSend, onManage }: SnippetsDrawerProps) {
  const { settings, t } = useSettings();
  const snippets = settings.snippets;

  return (
    <section
      data-testid="snippets-drawer"
      aria-label={t('snippets.drawerAria')}
      className={DRAWER_ROW}
    >
      {snippets.length === 0 ? (
        <span className="px-1 text-tui-sm text-tui-faint">{t('snippets.drawerEmpty')}</span>
      ) : (
        snippets.map((snippet) => (
          <button
            key={snippet.id}
            type="button"
            data-testid={`snippet-chip-${snippet.id}`}
            onClick={() => onSend(snippet)}
            className={cn(CAP_BASE, CAP_IDLE, capHeight, 'max-w-[14rem] gap-1.5 px-2')}
            title={
              snippet.submit
                ? t('snippets.chipTitleSubmit', { text: snippet.text })
                : t('snippets.chipTitleInsert', { text: snippet.text })
            }
          >
            <span className="truncate">{snippet.label}</span>
            {snippet.submit ? (
              <span aria-hidden="true" className="text-tui-info">
                <KeyIcon name="enter" />
              </span>
            ) : null}
          </button>
        ))
      )}

      {onManage ? (
        <button
          type="button"
          data-testid="snippets-drawer-manage"
          onClick={onManage}
          className={cn(
            CAP_BASE,
            capHeight,
            'ml-auto gap-1 border-tui-border-dim bg-transparent px-2 text-tui-faint hover:border-tui-accent hover:text-tui-accent',
          )}
          title={t('snippets.manageTitle')}
          aria-label={t('snippets.manageTitle')}
        >
          <KeyIcon name="customize" />
          <span className="text-tui-sm">{t('snippets.manageShort')}</span>
        </button>
      ) : null}
    </section>
  );
}
