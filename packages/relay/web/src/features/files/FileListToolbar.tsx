// Interactive breadcrumb path bar, filename filter input, and write-mode action
// buttons at the top of the file list dialog.

import React, { useRef } from 'react';
import { useSettings } from '@/context/TerminalContext';
import { Button, Input } from '@/shared/ui';
import { parseBreadcrumbs } from './fileList';

export function FileListToolbar({
  cwd,
  filter,
  onFilterChange,
  shownCount,
  totalCount,
  fileWriteSupported,
  busy,
  onJumpUp,
  onOpenMkdir,
  onPickUploadFiles,
}: {
  cwd: string;
  filter: string;
  onFilterChange: (value: string) => void;
  shownCount: number;
  totalCount: number;
  fileWriteSupported: boolean;
  busy: boolean;
  onJumpUp: (stepsUp: number) => void;
  onOpenMkdir: () => void;
  onPickUploadFiles: (files: File[]) => void;
}) {
  const { t } = useSettings();
  const uploadInputRef = useRef<HTMLInputElement>(null);
  const segments = parseBreadcrumbs(cwd);
  const sep = cwd.includes('\\') && !cwd.includes('/') ? '\\' : '/';
  const filtering = filter.trim().length > 0;

  return (
    <div className="flex flex-col gap-2">
      <nav
        aria-label={t('files.breadcrumbsAria')}
        title={cwd}
        data-testid="files-breadcrumbs"
        className="flex flex-wrap items-center gap-y-0.5 border-b border-tui-border-dim pb-1.5 font-mono text-tui-sm"
      >
        {segments.map((seg, index) => {
          const prev = index > 0 ? segments[index - 1] : null;
          const needsSep = prev !== null && !prev.label.endsWith('/') && !prev.label.endsWith('\\');
          return (
            <React.Fragment key={seg.path}>
              {needsSep ? (
                <span aria-hidden="true" className="select-none text-tui-faint">
                  {sep}
                </span>
              ) : null}
              {seg.stepsUp > 0 ? (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => onJumpUp(seg.stepsUp)}
                  title={seg.path}
                  data-testid={`files-crumb-${index}`}
                  className="tui-focusable rounded-none px-0.5 text-tui-muted hover:bg-tui-selection hover:text-tui-accent disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {seg.label}
                </button>
              ) : (
                <span
                  aria-current="location"
                  data-testid={`files-crumb-${index}`}
                  className="px-0.5 font-bold text-tui-text"
                >
                  {seg.label}
                </span>
              )}
            </React.Fragment>
          );
        })}
      </nav>

      <div className="flex flex-wrap items-center gap-2">
        <div className="relative flex min-w-[12rem] flex-1 items-center gap-1.5">
          <Input
            value={filter}
            onChange={(e) => onFilterChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && filter) {
                e.preventDefault();
                e.stopPropagation();
                onFilterChange('');
              }
            }}
            placeholder={t('files.filterPlaceholder')}
            aria-label={t('files.filterAria')}
            spellCheck={false}
            autoComplete="off"
            data-testid="files-filter-input"
            className="min-w-0 flex-1 py-0.5 text-tui-sm"
          />
          {filter ? (
            <Button
              variant="ghost"
              brackets={false}
              onClick={() => onFilterChange('')}
              aria-label={t('files.clearFilter')}
              title={t('files.clearFilter')}
              data-testid="files-filter-clear"
              className="px-1.5 py-0.5 text-tui-sm"
            >
              ×
            </Button>
          ) : null}
          <span
            data-testid="files-filter-count"
            className="shrink-0 whitespace-nowrap font-mono text-tui-sm text-tui-faint"
          >
            {filtering
              ? t('files.filterCount', { shown: shownCount, total: totalCount })
              : String(totalCount)}
          </span>
        </div>

        {fileWriteSupported ? (
          <div className="flex flex-wrap items-center gap-1.5">
            <input
              ref={uploadInputRef}
              type="file"
              multiple
              className="hidden"
              data-testid="files-upload-input"
              onChange={(e) => {
                const files = Array.from(e.target.files ?? []);
                e.target.value = '';
                if (files.length > 0) onPickUploadFiles(files);
              }}
            />
            <Button
              onClick={() => uploadInputRef.current?.click()}
              disabled={busy}
              data-testid="files-upload-btn"
              className="text-tui-sm"
            >
              {t('files.uploadHere')}
            </Button>
            <Button
              onClick={onOpenMkdir}
              disabled={busy}
              data-testid="files-mkdir-btn"
              className="text-tui-sm"
            >
              {t('files.newFolder')}
            </Button>
          </div>
        ) : null}
      </div>
    </div>
  );
}
