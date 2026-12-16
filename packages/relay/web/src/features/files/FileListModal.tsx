// The file list dialog: browse the terminal's working directory with
// breadcrumbs and live search, preview text or images, copy/insert paths,
// create folders, upload directly into the browsed directory, and download.

import type { FsListEntry } from '@protocol/files';
import { useSettings } from '@/context/TerminalContext';
import { ImageLightbox } from '@/features/terminal/images/ImageLightbox';
import { isCoarsePointerDevice } from '@/features/terminal/terminalLayout';
import { Button, Gauge, Modal, Notice, Spinner } from '@/shared/ui';
import { FileContextMenu } from './FileContextMenu';
import { DeleteDialog, MkdirDialog, PropertiesDialog, RenameDialog } from './FileDialogs';
import { FileListTable } from './FileListTable';
import { FileListToolbar } from './FileListToolbar';
import { FilePreviewModal } from './FilePreviewModal';
import { parentDirOf } from './fileList';
import { useFileListController } from './useFileListController';
import { useRowLongPress } from './useRowLongPress';

export function FileListModal({ isOpen, onClose }: { isOpen: boolean; onClose: () => void }) {
  const { t } = useSettings();
  // Dir rows enter on one tap where double tap is not a thing.
  const coarse = isCoarsePointerDevice();
  const ctrl = useFileListController(isOpen, onClose);
  const longPress = useRowLongPress<FsListEntry>((x, y, entry) => ctrl.setMenu({ x, y, entry }));

  const uploadLabel = ctrl.upload
    ? `${t('files.uploadingFile', { name: ctrl.upload.name })}${ctrl.upload.count > 1 ? ` (${ctrl.upload.index + 1}/${ctrl.upload.count})` : ''}`
    : t('files.uploading');

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title={t('files.title')}
      closeLabel={t('common.closeDialog')}
      size="lg"
      className="max-h-[75dvh] min-h-[10rem] sm:max-h-[85dvh] sm:min-h-[16rem]"
      footer={
        ctrl.view.state === 'ready' ? (
          <>
            <Button
              onClick={() => void ctrl.navigate('.')}
              disabled={ctrl.busy}
              title={t('files.refresh')}
            >
              {t('files.refresh')}
            </Button>
            <Button
              variant="primary"
              onClick={() => void ctrl.startDownload([...ctrl.selected])}
              disabled={ctrl.selected.size === 0 || ctrl.busy}
              data-testid="files-download"
            >
              {t('files.download', { count: ctrl.selected.size })}
            </Button>
          </>
        ) : undefined
      }
    >
      {ctrl.view.state === 'loading' ? (
        <div className="flex items-center justify-center gap-2 px-1 py-8 text-tui text-tui-faint">
          <Spinner />
          <span>{t('files.loading')}</span>
        </div>
      ) : ctrl.view.state === 'error' ? (
        <div className="flex flex-col items-start gap-3 px-1 py-4">
          <p className="text-tui text-tui-bad" data-testid="files-error">
            {ctrl.view.message}
          </p>
          <Button onClick={() => void ctrl.navigate()}>{t('files.retry')}</Button>
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          <FileListToolbar
            cwd={ctrl.view.cwd}
            filter={ctrl.filter}
            onFilterChange={ctrl.setFilter}
            shownCount={ctrl.sorted.length}
            totalCount={ctrl.view.entries.length}
            fileWriteSupported={ctrl.fileWriteSupported}
            busy={ctrl.busy}
            onJumpUp={(steps) => void ctrl.jumpUp(steps)}
            onOpenMkdir={() => ctrl.setMkdirOpen(true)}
            onPickUploadFiles={(files) => void ctrl.startUpload(files)}
          />
          {ctrl.actionError ? (
            <Notice
              tone="bad"
              action={
                <Button onClick={() => ctrl.setActionError(null)}>{t('common.close')}</Button>
              }
            >
              <span data-testid="files-action-error">{ctrl.actionError}</span>
            </Notice>
          ) : null}
          {ctrl.download ? (
            <Gauge
              ratio={ctrl.download.total > 0 ? ctrl.download.received / ctrl.download.total : 0}
              label={t('files.downloading')}
              tone="accent"
              aria-label={t('files.downloading')}
            />
          ) : null}
          {ctrl.upload ? (
            <div data-testid="files-upload-progress">
              <Gauge
                ratio={ctrl.upload.total > 0 ? ctrl.upload.sent / ctrl.upload.total : 1}
                label={uploadLabel}
                tone="accent"
                aria-label={uploadLabel}
              />
            </div>
          ) : null}
          {ctrl.view.entries.length === 0 && !parentDirOf(ctrl.view.cwd) ? (
            <div className="px-1 py-4 text-center text-tui text-tui-faint">{t('files.empty')}</div>
          ) : (
            <FileListTable
              entries={ctrl.sorted}
              selected={ctrl.selected}
              hasParent={Boolean(parentDirOf(ctrl.view.cwd))}
              filtering={ctrl.filter.trim().length > 0}
              sortKey={ctrl.sortKey}
              sortDir={ctrl.sortDir}
              coarse={coarse}
              longPress={longPress}
              onToggleSort={ctrl.toggleSort}
              onToggle={ctrl.toggle}
              onToggleAll={ctrl.toggleAll}
              onNavigate={(dir) => void ctrl.navigate(dir)}
              onOpenMenu={(x, y, entry) => ctrl.setMenu({ x, y, entry })}
            />
          )}
        </div>
      )}
      {ctrl.menu ? (
        <FileContextMenu
          entry={ctrl.menu.entry}
          anchor={{ x: ctrl.menu.x, y: ctrl.menu.y }}
          onAction={(action) => void ctrl.onMenuAction(action)}
          onClose={() => ctrl.setMenu(null)}
        />
      ) : null}
      {ctrl.preview ? (
        <FilePreviewModal
          name={ctrl.preview.name}
          view={ctrl.preview.view}
          onClose={() => ctrl.setPreview(null)}
        />
      ) : null}
      {ctrl.imagePreview ? (
        <ImageLightbox image={ctrl.imagePreview} onClose={ctrl.closeImagePreview} />
      ) : null}
      {ctrl.renaming ? (
        <RenameDialog
          entry={ctrl.renaming}
          busy={ctrl.mutating}
          onSubmit={(newName) => void ctrl.submitRename(newName)}
          onClose={() => ctrl.setRenaming(null)}
        />
      ) : null}
      {ctrl.deleting ? (
        <DeleteDialog
          entry={ctrl.deleting}
          busy={ctrl.mutating}
          onConfirm={() => void ctrl.submitDelete()}
          onClose={() => ctrl.setDeleting(null)}
        />
      ) : null}
      {ctrl.mkdirOpen ? (
        <MkdirDialog
          busy={ctrl.mutating}
          onSubmit={(name) => void ctrl.submitMkdir(name)}
          onClose={() => ctrl.setMkdirOpen(false)}
        />
      ) : null}
      {ctrl.propsOf && ctrl.view.state === 'ready' ? (
        <PropertiesDialog
          entry={ctrl.propsOf}
          cwd={ctrl.view.cwd}
          onClose={() => ctrl.setPropsOf(null)}
        />
      ) : null}
    </Modal>
  );
}
