// Sortable table view of a directory's entries inside the file list dialog.

import type { FsListEntry } from '@protocol/files';
import { useSettings } from '@/context/TerminalContext';
import { formatByteSize } from '@/features/paste/imagePaste';
import { cn } from '@/shared/lib/cn';
import { formatFsTime, type FsSortDir, type FsSortKey } from './fileList';
import type { useRowLongPress } from './useRowLongPress';

export function FileListTable({
  entries,
  selected,
  hasParent,
  filtering,
  sortKey,
  sortDir,
  coarse,
  longPress,
  onToggleSort,
  onToggle,
  onToggleAll,
  onNavigate,
  onOpenMenu,
}: {
  entries: FsListEntry[];
  selected: ReadonlySet<string>;
  hasParent: boolean;
  filtering: boolean;
  sortKey: FsSortKey;
  sortDir: FsSortDir;
  coarse: boolean;
  longPress: ReturnType<typeof useRowLongPress<FsListEntry>>;
  onToggleSort: (key: FsSortKey) => void;
  onToggle: (name: string) => void;
  onToggleAll: () => void;
  onNavigate: (dir: string) => void;
  onOpenMenu: (x: number, y: number, entry: FsListEntry) => void;
}) {
  const { t } = useSettings();
  const selectedInView = entries.filter((entry) => selected.has(entry.name)).length;
  const allSelected = entries.length > 0 && selectedInView === entries.length;

  const sortMark = (key: FsSortKey) => (sortKey === key ? (sortDir === 'asc' ? ' ▲' : ' ▼') : '');
  const sortAria = (key: FsSortKey) =>
    sortKey === key ? (sortDir === 'asc' ? 'ascending' : 'descending') : 'none';

  const headerButton = (key: FsSortKey, label: string, alignRight = false) => (
    <button
      type="button"
      onClick={() => onToggleSort(key)}
      className={cn(
        'tui-focusable w-full select-none whitespace-nowrap text-tui-sm font-bold text-tui-muted hover:text-tui-accent',
        alignRight ? 'text-right' : 'text-left',
      )}
    >
      {label}
      {sortMark(key)}
    </button>
  );

  return (
    <div className="w-full overflow-x-auto">
      <table className="w-full border-collapse text-tui">
        <thead>
          <tr className="border-b border-tui-border">
            <th scope="col" className="w-[3ch] px-1 py-1 text-left">
              <input
                type="checkbox"
                checked={allSelected}
                ref={(el) => {
                  // Half the rows picked shows the in-between mark.
                  if (el) el.indeterminate = selectedInView > 0 && !allSelected;
                }}
                onChange={onToggleAll}
                aria-label={t('files.selectAll')}
                className="tui-focusable accent-tui-accent"
                data-testid="files-select-all"
              />
            </th>
            <th scope="col" className="px-2 py-1 text-left" aria-sort={sortAria('name')}>
              {headerButton('name', t('files.colName'))}
            </th>
            <th scope="col" className="w-[10ch] px-2 py-1 text-right" aria-sort={sortAria('size')}>
              {headerButton('size', t('files.colSize'), true)}
            </th>
            <th
              scope="col"
              className="hidden w-[18ch] px-2 py-1 text-right sm:table-cell"
              aria-sort={sortAria('mtime')}
            >
              {headerButton('mtime', t('files.colModified'), true)}
            </th>
          </tr>
        </thead>
        <tbody>
          {hasParent ? (
            <tr
              onClick={() => onNavigate('..')}
              className="cursor-pointer border-b border-tui-border-dim hover:bg-tui-selection"
              title={t('files.parentDir')}
              data-testid="files-parent"
            >
              <td className="px-1 py-1" />
              <td className="px-2 py-1 text-tui-muted">../</td>
              <td className="whitespace-nowrap px-2 py-1 text-right text-tui-muted">—</td>
              <td className="hidden whitespace-nowrap px-2 py-1 text-right text-tui-muted sm:table-cell">
                —
              </td>
            </tr>
          ) : null}
          {entries.length === 0 && filtering ? (
            <tr>
              <td
                colSpan={4}
                data-testid="files-no-matches"
                className="px-2 py-4 text-center text-tui text-tui-faint"
              >
                {t('files.noMatches')}
              </td>
            </tr>
          ) : null}
          {entries.map((entry) => {
            const checked = selected.has(entry.name);
            return (
              <tr
                key={entry.name}
                onClick={() => {
                  if (longPress.isReleaseClick()) return;
                  // On a coarse pointer there is no reliable double tap: a
                  // dir opens on the first tap, selection goes through the
                  // row's checkbox. Desktop keeps click to pick, double
                  // click to enter.
                  if (entry.kind === 'dir' && coarse) onNavigate(entry.name);
                  else onToggle(entry.name);
                }}
                onDoubleClick={entry.kind === 'dir' ? () => onNavigate(entry.name) : undefined}
                onContextMenu={(e) => {
                  e.preventDefault();
                  onOpenMenu(e.clientX, e.clientY, entry);
                }}
                {...longPress.touchHandlers(entry)}
                className={cn(
                  'cursor-pointer border-b border-tui-border-dim last:border-b-0 hover:bg-tui-selection',
                  checked && 'bg-tui-selection',
                )}
                data-selected={checked || undefined}
              >
                <td className="px-1 py-1 text-left text-tui-muted">
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={() => onToggle(entry.name)}
                    onClick={(e) => e.stopPropagation()}
                    aria-label={entry.name}
                    className="accent-tui-accent"
                  />
                </td>
                <td className="max-w-0 truncate px-2 py-1 text-tui-text" title={entry.name}>
                  {entry.name}
                  {entry.kind === 'dir' ? '/' : ''}
                </td>
                <td className="whitespace-nowrap px-2 py-1 text-right text-tui-muted">
                  {entry.kind === 'dir' ? '—' : formatByteSize(entry.size)}
                </td>
                <td className="hidden whitespace-nowrap px-2 py-1 text-right text-tui-muted sm:table-cell">
                  {formatFsTime(entry.mtimeMs)}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
