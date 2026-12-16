// State and actions backing FileListModal: directory navigation (including
// breadcrumb jumps), filtering, selection, downloads, direct uploads, text and
// image previews, copy/insert path, and directory mutations.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { FsListEntry } from '@protocol/files';
import { useConnection, useSettings, useTerminalIO, useToasts } from '@/context/TerminalContext';
import type { TranslationKey } from '@/shared/i18n';
import { copyText } from '@/shared/lib/clipboard';
import { decodeImageBlob } from './decodeImageBlob';
import type { FileMenuAction } from './FileContextMenu';
import type { PreviewView } from './FilePreviewModal';
import {
  filterFsEntries,
  type FsSortDir,
  type FsSortKey,
  isImageFileName,
  joinFsPath,
  quoteShellPath,
  saveBlobAs,
  sortFsEntries,
} from './fileList';
import { FsRequestError, useHostFiles } from './useHostFiles';

/** Pause between consecutive `'..'` steps on hosts predating parent-chain `../..`. */
const LEGACY_STEP_UP_DELAY_MS = 210;

const FS_ERROR_KEYS: Record<string, TranslationKey | undefined> = {
  fs_unsupported: 'files.errors.unsupported',
  fs_list_failed: 'files.errors.listFailed',
  fs_download_failed: 'files.errors.downloadFailed',
  fs_not_found: 'files.errors.notFound',
  fs_too_large: 'files.errors.tooLarge',
  fs_download_unavailable: 'files.errors.unavailable',
  fs_timeout: 'files.errors.timeout',
  fs_not_text: 'files.errors.notText',
  fs_exists: 'files.errors.exists',
  fs_preview_failed: 'files.errors.previewFailed',
  fs_rename_failed: 'files.errors.renameFailed',
  fs_delete_failed: 'files.errors.deleteFailed',
  fs_mkdir_failed: 'files.errors.mkdirFailed',
  fs_upload_failed: 'files.errors.uploadFailed',
  fs_upload_corrupt: 'files.errors.uploadFailed',
  fs_upload_busy: 'files.errors.uploadBusy',
  disconnected: 'files.errors.disconnected',
};

function fsErrorText(error: unknown, t: (key: TranslationKey) => string): string {
  if (error instanceof FsRequestError) {
    const key = FS_ERROR_KEYS[error.code];
    return key ? t(key) : error.message || t('files.errors.failed');
  }
  return error instanceof Error && error.message ? error.message : t('files.errors.failed');
}

export type ReadyView = { state: 'ready'; cwd: string; entries: FsListEntry[] };
export type ListView = { state: 'loading' } | { state: 'error'; message: string } | ReadyView;

export interface UploadState {
  name: string;
  sent: number;
  total: number;
  index: number;
  count: number;
}

export function useFileListController(isOpen: boolean, onClose: () => void) {
  const { t } = useSettings();
  const { adapter, fileWriteSupported, shellProfile } = useConnection();
  const { sendKey } = useTerminalIO();
  const { addToast } = useToasts();
  const {
    listFiles,
    downloadFiles,
    previewFile,
    renameEntry,
    deleteEntry,
    createDir,
    uploadFileToDir,
  } = useHostFiles(adapter);

  const [view, setView] = useState<ListView>({ state: 'loading' });
  const [sortKey, setSortKey] = useState<FsSortKey>('name');
  const [sortDir, setSortDir] = useState<FsSortDir>('asc');
  const [filter, setFilter] = useState('');
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [download, setDownload] = useState<{ received: number; total: number } | null>(null);
  const [upload, setUpload] = useState<UploadState | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; entry: FsListEntry } | null>(null);
  const [preview, setPreview] = useState<{ name: string; view: PreviewView } | null>(null);
  const [imagePreview, setImagePreview] = useState<ImageBitmap | null>(null);
  const [renaming, setRenaming] = useState<FsListEntry | null>(null);
  const [deleting, setDeleting] = useState<FsListEntry | null>(null);
  const [propsOf, setPropsOf] = useState<FsListEntry | null>(null);
  const [mkdirOpen, setMkdirOpen] = useState(false);
  const [mutating, setMutating] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const shownRef = useRef<ReadyView | null>(null);
  const imagePreviewRef = useRef<ImageBitmap | null>(null);

  const replaceImagePreview = useCallback((next: ImageBitmap | null) => {
    const prev = imagePreviewRef.current;
    if (prev && prev !== next) prev.close?.();
    imagePreviewRef.current = next;
    setImagePreview(next);
  }, []);

  useEffect(() => () => replaceImagePreview(null), [replaceImagePreview]);

  const navigate = useCallback(
    async (dir?: string) => {
      if (dir === undefined) shownRef.current = null;
      if (dir !== '.') setFilter('');
      setView({ state: 'loading' });
      setSelected(new Set());
      setMenu(null);
      setActionError(null);
      try {
        const result = await listFiles(dir);
        const ready: ReadyView = { state: 'ready', cwd: result.cwd, entries: result.entries };
        shownRef.current = ready;
        setView(ready);
      } catch (error) {
        const message = fsErrorText(error, t);
        if (shownRef.current) {
          setView(shownRef.current);
          setActionError(message);
        } else {
          setView({ state: 'error', message });
        }
      }
    },
    [listFiles, t],
  );

  const jumpUp = useCallback(
    async (stepsUp: number) => {
      if (stepsUp <= 0) return;
      if (stepsUp === 1) {
        await navigate('..');
        return;
      }
      if (fileWriteSupported) {
        await navigate(Array(stepsUp).fill('..').join('/'));
        return;
      }
      // Older hosts only understand single `'..'` steps, rate-limited by the relay.
      setFilter('');
      setView({ state: 'loading' });
      setSelected(new Set());
      setMenu(null);
      setActionError(null);
      try {
        let latest = shownRef.current;
        for (let step = 0; step < stepsUp; step++) {
          if (step > 0) await new Promise((r) => setTimeout(r, LEGACY_STEP_UP_DELAY_MS));
          const result = await listFiles('..');
          latest = { state: 'ready', cwd: result.cwd, entries: result.entries };
          shownRef.current = latest;
        }
        if (latest) setView(latest);
      } catch (error) {
        const message = fsErrorText(error, t);
        if (shownRef.current) {
          setView(shownRef.current);
          setActionError(message);
        } else {
          setView({ state: 'error', message });
        }
      }
    },
    [fileWriteSupported, listFiles, navigate, t],
  );

  useEffect(() => {
    if (isOpen) {
      void navigate();
      return;
    }
    setMenu(null);
    setPreview(null);
    setRenaming(null);
    setDeleting(null);
    setPropsOf(null);
    setMkdirOpen(false);
    setFilter('');
    replaceImagePreview(null);
  }, [isOpen, navigate, replaceImagePreview]);

  const filtered = useMemo(
    () => (view.state === 'ready' ? filterFsEntries(view.entries, filter) : []),
    [view, filter],
  );
  const sorted = useMemo(
    () => sortFsEntries(filtered, sortKey, sortDir),
    [filtered, sortKey, sortDir],
  );

  const toggleSort = (key: FsSortKey) => {
    if (key === sortKey) setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'));
    else {
      setSortKey(key);
      setSortDir(key === 'name' ? 'asc' : 'desc');
    }
  };

  const toggle = (name: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  };

  const toggleAll = () => {
    const allInView = sorted.length > 0 && sorted.every((entry) => selected.has(entry.name));
    setSelected((prev) => {
      const next = new Set(prev);
      for (const entry of sorted) {
        if (allInView) next.delete(entry.name);
        else next.add(entry.name);
      }
      return next;
    });
  };

  const busy = Boolean(download || upload || mutating);

  const startDownload = async (names: string[]) => {
    if (names.length === 0 || busy) return;
    setDownload({ received: 0, total: 0 });
    setActionError(null);
    try {
      const result = await downloadFiles(names, (received, total) =>
        setDownload({ received, total }),
      );
      saveBlobAs(result.name, result.blob);
      setSelected(new Set());
    } catch (error) {
      setActionError(fsErrorText(error, t));
    } finally {
      setDownload(null);
    }
  };

  const startUpload = async (files: File[]) => {
    if (files.length === 0 || busy) return;
    setActionError(null);
    let uploaded = 0;
    let firstError: string | null = null;
    try {
      for (let i = 0; i < files.length; i++) {
        const file = files[i];
        setUpload({ name: file.name, sent: 0, total: file.size, index: i, count: files.length });
        try {
          await uploadFileToDir(file, {
            onProgress: (sent, total) =>
              setUpload({ name: file.name, sent, total, index: i, count: files.length }),
          });
          uploaded += 1;
        } catch (error) {
          firstError =
            error instanceof FsRequestError && error.code === 'fs_too_large'
              ? t('files.errors.uploadTooLarge')
              : fsErrorText(error, t);
          break;
        }
      }
    } finally {
      setUpload(null);
    }
    if (uploaded > 0) await navigate('.');
    if (firstError) setActionError(firstError);
  };

  const previewImageEntry = async (entry: FsListEntry) => {
    if (busy) return;
    setDownload({ received: 0, total: 0 });
    setActionError(null);
    try {
      const result = await downloadFiles([entry.name], (received, total) =>
        setDownload({ received, total }),
      );
      const bitmap = await decodeImageBlob(result.blob, entry.name);
      replaceImagePreview(bitmap);
    } catch (error) {
      setActionError(
        error instanceof FsRequestError
          ? fsErrorText(error, t)
          : t('files.errors.imagePreviewFailed'),
      );
    } finally {
      setDownload(null);
    }
  };

  const onMenuAction = async (action: FileMenuAction) => {
    const entry = action.entry;
    setMenu(null);
    switch (action.kind) {
      case 'preview': {
        if (isImageFileName(entry.name)) {
          await previewImageEntry(entry);
          return;
        }
        setPreview({ name: entry.name, view: { state: 'loading' } });
        try {
          const result = await previewFile(entry.name);
          setPreview({
            name: entry.name,
            view: { state: 'ready', text: result.text, truncated: result.truncated },
          });
        } catch (error) {
          setPreview({
            name: entry.name,
            view: { state: 'error', message: fsErrorText(error, t) },
          });
        }
        break;
      }
      case 'download':
        await startDownload([entry.name]);
        break;
      case 'copyPath': {
        if (view.state !== 'ready') return;
        const result = await copyText(joinFsPath(view.cwd, entry.name));
        addToast(
          result === 'failed' ? 'error' : 'success',
          t(result === 'failed' ? 'clipboard.copyFailed' : 'files.pathCopied'),
        );
        break;
      }
      case 'insertPath': {
        if (view.state !== 'ready') return;
        sendKey(quoteShellPath(joinFsPath(view.cwd, entry.name), shellProfile));
        onClose();
        break;
      }
      case 'rename':
        setRenaming(entry);
        break;
      case 'delete':
        setDeleting(entry);
        break;
      case 'properties':
        setPropsOf(entry);
        break;
    }
  };

  const submitRename = async (newName: string) => {
    const entry = renaming;
    if (!entry) return;
    setMutating(true);
    try {
      await renameEntry(entry.name, newName);
      setRenaming(null);
      await navigate('.');
    } catch (error) {
      setRenaming(null);
      setActionError(fsErrorText(error, t));
    } finally {
      setMutating(false);
    }
  };

  const submitDelete = async () => {
    const entry = deleting;
    if (!entry) return;
    setMutating(true);
    try {
      await deleteEntry(entry.name);
      setDeleting(null);
      await navigate('.');
    } catch (error) {
      setDeleting(null);
      setActionError(fsErrorText(error, t));
    } finally {
      setMutating(false);
    }
  };

  const submitMkdir = async (name: string) => {
    setMutating(true);
    try {
      await createDir(name);
      setMkdirOpen(false);
      await navigate('.');
    } catch (error) {
      setMkdirOpen(false);
      setActionError(fsErrorText(error, t));
    } finally {
      setMutating(false);
    }
  };

  return {
    view,
    sortKey,
    sortDir,
    filter,
    setFilter,
    selected,
    sorted,
    download,
    upload,
    menu,
    setMenu,
    preview,
    setPreview,
    imagePreview,
    closeImagePreview: () => replaceImagePreview(null),
    renaming,
    setRenaming,
    deleting,
    setDeleting,
    propsOf,
    setPropsOf,
    mkdirOpen,
    setMkdirOpen,
    mutating,
    busy,
    actionError,
    setActionError,
    fileWriteSupported: Boolean(fileWriteSupported),
    navigate,
    jumpUp,
    toggleSort,
    toggle,
    toggleAll,
    startDownload,
    startUpload,
    onMenuAction,
    submitRename,
    submitDelete,
    submitMkdir,
  };
}
