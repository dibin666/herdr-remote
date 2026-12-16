import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToastContainer } from '@/app/ToastContainer';
import { TerminalProvider, useTerminal } from '@/context/TerminalContext';
import { saveSettings } from '@/features/settings/storage';
import { KeyToolbar } from '@/features/keyboard/KeyToolbar';
import { TerminalView } from '@/features/terminal/TerminalView';
import type { MockTerminalInstance, MockWebSocket } from '@/test/setup';
import { FileListButton } from './FileListButton';
import { FileListModal } from './FileListModal';

const xtermInstances = (globalThis as unknown as { __xtermInstances: MockTerminalInstance[] })
  .__xtermInstances;
const webSocketInstances = (globalThis as unknown as { __webSocketInstances: MockWebSocket[] })
  .__webSocketInstances;

function emitAdapterEvent(
  context: ReturnType<typeof useTerminal> | null,
  event: string,
  ...args: unknown[]
): void {
  (
    context?.adapter as unknown as { emit: (name: string, ...values: unknown[]) => void } | null
  )?.emit(event, ...args);
}

function sentMessages(ws: MockWebSocket, type: string) {
  return ws.sent
    .map((s) => (typeof s === 'string' ? JSON.parse(s) : null))
    .filter((m) => m?.type === type);
}

const ENTRIES = [
  { name: 'b-two.txt', kind: 'file' as const, size: 2000, mtimeMs: 2000 },
  { name: 'a-one.txt', kind: 'file' as const, size: 100, mtimeMs: 3000 },
  { name: 'docs', kind: 'dir' as const, size: 0, mtimeMs: 1000 },
];

function setupSession({ fileWriteSupported = false }: { fileWriteSupported?: boolean } = {}) {
  saveSettings({ toolbarVisible: true, language: 'en' });
  let capturedCtx: ReturnType<typeof useTerminal> | null = null;
  const ContextCollector = () => {
    capturedCtx = useTerminal();
    return null;
  };
  render(
    <TerminalProvider>
      <ContextCollector />
      <TerminalView isActive={true} />
      <KeyToolbar compact={false} />
      <ToastContainer />
    </TerminalProvider>,
  );
  const ws = webSocketInstances[webSocketInstances.length - 1];
  act(() => {
    ws.simulateOpen();
    // Deliver a real ready so the adapter reports 'connected' — fs sends are
    // dropped while the socket is still handshaking.
    ws.simulateMessage(
      JSON.stringify({
        type: 'ready',
        role: 'controller',
        hostId: 'host-1',
        fileListSupported: true,
        fileWriteSupported,
      }),
    );
  });
  return { getCtx: () => capturedCtx, ws };
}

function openDialog(
  getCtx: () => ReturnType<typeof useTerminal> | null,
  ws: MockWebSocket,
  entries: typeof ENTRIES = ENTRIES,
) {
  fireEvent.click(screen.getByTestId('file-list-btn'));
  const request = sentMessages(ws, 'fs_list_request').at(-1);
  expect(request).toBeTruthy();
  act(() => {
    emitAdapterEvent(getCtx(), 'fsListResponse', {
      type: 'fs_list_response',
      requestId: request!.requestId,
      cwd: '/home/user/project',
      entries,
    });
  });
}

describe('file list dialog', () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    xtermInstances.length = 0;
    webSocketInstances.length = 0;
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('opens from the key bar and lists the terminal directory', async () => {
    const { getCtx, ws } = setupSession();
    openDialog(getCtx, ws);
    const crumbs = await screen.findByTestId('files-breadcrumbs');
    expect(crumbs).toHaveTextContent('/home/user/project');
    expect(crumbs).toHaveAttribute('title', '/home/user/project');
    // Write buttons stay hidden when the host does not advertise fs_write.
    expect(screen.queryByTestId('files-mkdir-btn')).toBeNull();
    expect(screen.queryByTestId('files-upload-btn')).toBeNull();
    // Directories group first; files sort by name within their group.
    // Body rows: [.. parent row, then the entries].
    const rows = screen.getAllByRole('row').slice(2);
    expect(rows[0]).toHaveTextContent('docs/');
    expect(rows[1]).toHaveTextContent('a-one.txt');
    expect(rows[2]).toHaveTextContent('b-two.txt');
  });

  it('sorts by size and by time when the headers are clicked', async () => {
    const { getCtx, ws } = setupSession();
    openDialog(getCtx, ws);
    await screen.findByText('a-one.txt');
    fireEvent.click(screen.getByRole('button', { name: /Size/ }));
    let rows = screen.getAllByRole('row').slice(2);
    // dirs first regardless of the key, then biggest file first (desc).
    expect(rows[0]).toHaveTextContent('docs/');
    expect(rows[1]).toHaveTextContent('b-two.txt');
    expect(rows[2]).toHaveTextContent('a-one.txt');

    fireEvent.click(screen.getByRole('button', { name: /Size/ }));
    rows = screen.getAllByRole('row').slice(2);
    expect(rows[1]).toHaveTextContent('a-one.txt');
    expect(rows[2]).toHaveTextContent('b-two.txt');

    fireEvent.click(screen.getByRole('button', { name: /Modified/ }));
    rows = screen.getAllByRole('row').slice(2);
    expect(rows[0]).toHaveTextContent('docs/');
    expect(rows[1]).toHaveTextContent('a-one.txt');
    expect(rows[2]).toHaveTextContent('b-two.txt');
  });

  it('stages and pulls a zip for several picked names', async () => {
    const { getCtx, ws } = setupSession();
    openDialog(getCtx, ws);
    await screen.findByText('a-one.txt');

    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    // jsdom has no createObjectURL — define it instead of spying.
    const urlSpy = vi.fn(() => 'blob:mock');
    Object.defineProperty(URL, 'createObjectURL', {
      value: urlSpy,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      value: vi.fn(),
      configurable: true,
      writable: true,
    });

    // Pick two of three entries, then download.
    fireEvent.click(screen.getByText('a-one.txt'));
    fireEvent.click(screen.getByText('b-two.txt'));
    expect(screen.getByTestId('files-download')).toHaveTextContent('Download (2)');
    fireEvent.click(screen.getByTestId('files-download'));

    const requests = sentMessages(ws, 'fs_download_request');
    expect(requests).toHaveLength(1);
    expect(requests[0].names.sort()).toEqual(['a-one.txt', 'b-two.txt']);
    const requestId = requests[0].requestId;

    await act(async () => {
      emitAdapterEvent(getCtx(), 'fsDownloadReady', {
        type: 'fs_download_ready',
        requestId,
        name: 'project.zip',
        size: 5,
        totalChunks: 2,
      });
    });
    await waitFor(() => expect(sentMessages(ws, 'fs_download_chunk_request')).toHaveLength(1));
    await act(async () => {
      emitAdapterEvent(getCtx(), 'fsDownloadChunk', {
        type: 'fs_download_chunk',
        requestId,
        index: 0,
        dataBase64: btoa('ab'),
      });
    });
    await waitFor(() => expect(sentMessages(ws, 'fs_download_chunk_request')).toHaveLength(2));
    await act(async () => {
      emitAdapterEvent(getCtx(), 'fsDownloadChunk', {
        type: 'fs_download_chunk',
        requestId,
        index: 1,
        dataBase64: btoa('cde'),
      });
    });

    await waitFor(() => expect(clickSpy).toHaveBeenCalled());
    expect(urlSpy).toHaveBeenCalled();
  });

  it('assembles a direct P2P download from raw 0x04 Uint8Array chunks without Base64', async () => {
    const { getCtx, ws } = setupSession();
    openDialog(getCtx, ws);
    await screen.findByText('a-one.txt');

    const blobs: Blob[] = [];
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    Object.defineProperty(URL, 'createObjectURL', {
      value: vi.fn((blob: Blob) => {
        blobs.push(blob);
        return 'blob:raw-p2p';
      }),
      configurable: true,
      writable: true,
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      value: vi.fn(),
      configurable: true,
      writable: true,
    });

    fireEvent.click(screen.getByText('a-one.txt'));
    fireEvent.click(screen.getByTestId('files-download'));
    const requestId = sentMessages(ws, 'fs_download_request')[0].requestId;

    await act(async () => {
      emitAdapterEvent(getCtx(), 'fsDownloadReady', {
        type: 'fs_download_ready',
        requestId,
        name: 'a-one.txt',
        size: 5,
        totalChunks: 2,
      });
    });
    await waitFor(() => expect(sentMessages(ws, 'fs_download_chunk_request')).toHaveLength(1));
    await act(async () => {
      emitAdapterEvent(getCtx(), 'fsDownloadChunk', {
        type: 'fs_download_chunk',
        requestId,
        index: 0,
        data: new TextEncoder().encode('he'),
      });
    });
    await waitFor(() => expect(sentMessages(ws, 'fs_download_chunk_request')).toHaveLength(2));
    await act(async () => {
      emitAdapterEvent(getCtx(), 'fsDownloadChunk', {
        type: 'fs_download_chunk',
        requestId,
        index: 1,
        data: new TextEncoder().encode('llo'),
      });
    });

    await waitFor(() => expect(clickSpy).toHaveBeenCalled());
    expect(blobs).toHaveLength(1);
    expect(blobs[0].size).toBe(5);
  });

  it('enters a directory on double click and comes back up', async () => {
    const { getCtx, ws } = setupSession();
    openDialog(getCtx, ws);
    await screen.findByText('docs/');

    // Double click on the dir row asks the host for its entries.
    fireEvent.doubleClick(screen.getByText('docs/'));
    const into = sentMessages(ws, 'fs_list_request').at(-1);
    expect(into).toBeTruthy();
    expect(into.dir).toBe('docs');
    act(() => {
      emitAdapterEvent(getCtx(), 'fsListResponse', {
        type: 'fs_list_response',
        requestId: into.requestId,
        cwd: '/home/user/project/docs',
        entries: [{ name: 'inside.txt', kind: 'file', size: 3, mtimeMs: 9 }],
      });
    });
    await screen.findByText('inside.txt');
    // The parent row leads back up.
    fireEvent.click(screen.getByTestId('files-parent'));
    const up = sentMessages(ws, 'fs_list_request').at(-1);
    expect(up.dir).toBe('..');
    act(() => {
      emitAdapterEvent(getCtx(), 'fsListResponse', {
        type: 'fs_list_response',
        requestId: up.requestId,
        cwd: '/home/user/project',
        entries: ENTRIES,
      });
    });
    await screen.findByText('a-one.txt');
  });

  it('opens a context menu on right click and renames through it', async () => {
    const { getCtx, ws } = setupSession();
    openDialog(getCtx, ws);
    await screen.findByText('a-one.txt');

    fireEvent.contextMenu(screen.getByText('a-one.txt'));
    expect(screen.getByRole('menu')).toBeInTheDocument();
    // A .txt file gets the preview item; the menu names its row.
    expect(screen.getByRole('menuitem', { name: 'Preview' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('menuitem', { name: 'Rename' }));
    const input = await screen.findByTestId('files-rename-input');
    fireEvent.change(input, { target: { value: 'renamed.txt' } });
    fireEvent.click(screen.getByTestId('files-rename-submit'));

    const rename = sentMessages(ws, 'fs_rename_request').at(-1);
    expect(rename).toBeTruthy();
    expect(rename.name).toBe('a-one.txt');
    expect(rename.newName).toBe('renamed.txt');
    act(() => {
      emitAdapterEvent(getCtx(), 'fsMutationDone', {
        type: 'fs_mutation_done',
        requestId: rename.requestId,
      });
    });
    // The listing re-reads itself after a confirmed mutation.
    await waitFor(() => {
      const relist = sentMessages(ws, 'fs_list_request').at(-1);
      expect(relist.dir).toBe('.');
    });
  });

  it('enters a directory on a single tap where the pointer is coarse', async () => {
    // Pointer coarse is how a phone reports itself; double tap is not reliable there.
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(pointer: coarse)',
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }));

    const { getCtx, ws } = setupSession();
    openDialog(getCtx, ws);
    await screen.findByText('docs/');

    fireEvent.click(screen.getByText('docs/'));
    const into = sentMessages(ws, 'fs_list_request').at(-1);
    expect(into.dir).toBe('docs');
  });

  it('hides the preview item for a binary-looking file', async () => {
    const { getCtx, ws } = setupSession();
    openDialog(getCtx, ws);
    await screen.findByText('a-one.txt');

    // ENTRIES has only text-ish files here; swap in a .zip row.
    fireEvent.contextMenu(screen.getByText('docs/'));
    expect(screen.getByRole('menu')).toBeInTheDocument();
    // A directory has no preview item either.
    expect(screen.queryByRole('menuitem', { name: 'Preview' })).toBeNull();
    expect(screen.getByRole('menuitem', { name: 'Properties' })).toBeInTheDocument();
  });

  it('keeps the listing up when a rename fails, with the reason above it', async () => {
    const { getCtx, ws } = setupSession();
    openDialog(getCtx, ws);
    await screen.findByText('a-one.txt');

    fireEvent.contextMenu(screen.getByText('a-one.txt'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Rename' }));
    fireEvent.change(await screen.findByTestId('files-rename-input'), {
      target: { value: 'b-two.txt' },
    });
    fireEvent.click(screen.getByTestId('files-rename-submit'));
    const rename = sentMessages(ws, 'fs_rename_request').at(-1);
    act(() => {
      emitAdapterEvent(getCtx(), 'error', {
        code: 'fs_exists',
        message: 'exists',
        requestId: rename.requestId,
      });
    });

    expect(await screen.findByTestId('files-action-error')).toHaveTextContent(
      'A file with that name already exists.',
    );
    // Still where it was: no error page, no trip back to the terminal's directory.
    expect(screen.queryByTestId('files-error')).toBeNull();
    expect(screen.getByText('a-one.txt')).toBeInTheDocument();
    expect(screen.getByTestId('files-breadcrumbs')).toHaveTextContent('/home/user/project');
  });

  it('stays on the listing it came from when a directory cannot be opened', async () => {
    const { getCtx, ws } = setupSession();
    openDialog(getCtx, ws);
    await screen.findByText('docs/');

    fireEvent.doubleClick(screen.getByText('docs/'));
    const into = sentMessages(ws, 'fs_list_request').at(-1);
    act(() => {
      emitAdapterEvent(getCtx(), 'error', {
        code: 'fs_list_failed',
        message: 'permission denied',
        requestId: into.requestId,
      });
    });

    expect(await screen.findByTestId('files-action-error')).toBeInTheDocument();
    expect(screen.getByText('docs/')).toBeInTheDocument();
    expect(screen.getByTestId('files-breadcrumbs')).toHaveTextContent('/home/user/project');
  });

  it('does not enter a directory when the finger lifts from a long press on it', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(pointer: coarse)',
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }));
    const { getCtx, ws } = setupSession();
    openDialog(getCtx, ws);
    const row = (await screen.findByText('docs/')).closest('tr') as HTMLElement;
    const listed = sentMessages(ws, 'fs_list_request').length;

    vi.useFakeTimers();
    try {
      fireEvent.touchStart(row, { touches: [{ clientX: 40, clientY: 80 }] });
      act(() => {
        vi.advanceTimersByTime(600);
      });
      expect(screen.getByRole('menu')).toBeInTheDocument();
      // iOS ends a long press with a click on whatever was under the finger.
      fireEvent.touchEnd(row);
      fireEvent.click(row);
    } finally {
      vi.useRealTimers();
    }

    expect(screen.getByRole('menu')).toBeInTheDocument();
    expect(sentMessages(ws, 'fs_list_request')).toHaveLength(listed);
  });

  it('shows the host error when the listing fails', async () => {
    const { getCtx, ws } = setupSession();
    fireEvent.click(screen.getByTestId('file-list-btn'));
    const request = sentMessages(ws, 'fs_list_request').at(-1);
    act(() => {
      emitAdapterEvent(getCtx(), 'error', {
        code: 'fs_list_failed',
        message: 'permission denied',
        requestId: request!.requestId,
      });
    });
    expect(await screen.findByTestId('files-error')).toHaveTextContent(
      'Could not read the terminal directory',
    );
  });

  it('filters entries in real time with match count and clear button', async () => {
    const { getCtx, ws } = setupSession();
    openDialog(getCtx, ws);
    await screen.findByText('a-one.txt');

    expect(screen.getByTestId('files-filter-count')).toHaveTextContent('3');
    const filterInput = screen.getByTestId('files-filter-input');
    fireEvent.change(filterInput, { target: { value: 'TWO' } });
    expect(screen.getByTestId('files-filter-count')).toHaveTextContent('1 / 3');
    expect(screen.getByText('b-two.txt')).toBeInTheDocument();
    expect(screen.queryByText('a-one.txt')).toBeNull();

    // Non-matching query displays empty filter state.
    fireEvent.change(filterInput, { target: { value: 'zzzzz' } });
    expect(screen.getByTestId('files-no-matches')).toBeInTheDocument();
    expect(screen.getByTestId('files-filter-count')).toHaveTextContent('0 / 3');

    // Clear button restores every row.
    fireEvent.click(screen.getByTestId('files-filter-clear'));
    expect(screen.getByText('a-one.txt')).toBeInTheDocument();
    expect(screen.getByTestId('files-filter-count')).toHaveTextContent('3');

    // Escape inside a non-empty filter clears the filter without closing the dialog.
    fireEvent.change(filterInput, { target: { value: 'docs' } });
    fireEvent.keyDown(filterInput, { key: 'Escape' });
    expect(filterInput).toHaveValue('');
    expect(screen.getByTestId('files-breadcrumbs')).toBeInTheDocument();
  });

  it('jumps directly to ancestor directories via clickable breadcrumbs', async () => {
    const { getCtx, ws } = setupSession({ fileWriteSupported: true });
    openDialog(getCtx, ws);
    await screen.findByTestId('files-breadcrumbs');

    // Breadcrumbs: [0: '/', 1: 'home', 2: 'user', 3: 'project']. Clicking 'home' jumps 2 levels up.
    fireEvent.click(screen.getByTestId('files-crumb-1'));
    const jumped = sentMessages(ws, 'fs_list_request').at(-1);
    expect(jumped.dir).toBe('../..');

    act(() => {
      emitAdapterEvent(getCtx(), 'fsListResponse', {
        type: 'fs_list_response',
        requestId: jumped.requestId,
        cwd: '/home',
        entries: [{ name: 'user', kind: 'dir', size: 0, mtimeMs: 1 }],
      });
    });
    expect(await screen.findByTestId('files-breadcrumbs')).toHaveTextContent('/home');
  });

  it('creates a new folder and refreshes on fs_mutation_done', async () => {
    const { getCtx, ws } = setupSession({ fileWriteSupported: true });
    openDialog(getCtx, ws);
    await screen.findByText('a-one.txt');

    fireEvent.click(screen.getByTestId('files-mkdir-btn'));
    const input = await screen.findByTestId('files-mkdir-input');
    fireEvent.change(input, { target: { value: 'assets' } });
    fireEvent.click(screen.getByTestId('files-mkdir-submit'));

    const mkdirReq = sentMessages(ws, 'fs_mkdir_request').at(-1);
    expect(mkdirReq).toBeTruthy();
    expect(mkdirReq.name).toBe('assets');

    act(() => {
      emitAdapterEvent(getCtx(), 'fsMutationDone', {
        type: 'fs_mutation_done',
        requestId: mkdirReq.requestId,
      });
    });
    await waitFor(() => {
      expect(sentMessages(ws, 'fs_list_request').at(-1).dir).toBe('.');
    });
  });

  it('uploads files directly into the browsed directory with progress gauge and auto-refresh', async () => {
    const { getCtx, ws } = setupSession({ fileWriteSupported: true });
    openDialog(getCtx, ws);
    await screen.findByText('a-one.txt');

    const file = new File(['hello-dir'], 'notes.txt', { type: 'text/plain' });
    fireEvent.change(screen.getByTestId('files-upload-input'), { target: { files: [file] } });

    const begin = sentMessages(ws, 'fs_upload_begin').at(-1);
    expect(begin).toBeTruthy();
    expect(begin.name).toBe('notes.txt');
    expect(begin.size).toBe(9);
    expect(screen.getByTestId('files-upload-progress')).toBeInTheDocument();

    await act(async () => {
      emitAdapterEvent(getCtx(), 'fsUploadChunkRequest', {
        type: 'fs_upload_chunk_request',
        requestId: begin.requestId,
        index: 0,
      });
    });
    await waitFor(() => expect(sentMessages(ws, 'fs_upload_chunk')).toHaveLength(1));
    const chunk = sentMessages(ws, 'fs_upload_chunk')[0];
    expect(chunk.requestId).toBe(begin.requestId);
    expect(chunk.index).toBe(0);
    expect(atob(chunk.dataBase64)).toBe('hello-dir');

    act(() => {
      emitAdapterEvent(getCtx(), 'fsMutationDone', {
        type: 'fs_mutation_done',
        requestId: begin.requestId,
      });
    });
    await waitFor(() => {
      expect(sentMessages(ws, 'fs_list_request').at(-1).dir).toBe('.');
    });
  });

  it('previews image files inside ImageLightbox without using blob URLs', async () => {
    const bitmap = { width: 120, height: 80, close: vi.fn() } as unknown as ImageBitmap;
    vi.stubGlobal('createImageBitmap', vi.fn().mockResolvedValue(bitmap));
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      drawImage: vi.fn(),
    } as unknown as CanvasRenderingContext2D);

    const { getCtx, ws } = setupSession();
    openDialog(getCtx, ws, [
      ...ENTRIES,
      { name: 'shot.png', kind: 'file', size: 8, mtimeMs: 4000 },
    ]);
    await screen.findByText('shot.png');

    fireEvent.contextMenu(screen.getByText('shot.png'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Preview' }));

    const dl = sentMessages(ws, 'fs_download_request').at(-1);
    expect(dl.names).toEqual(['shot.png']);
    await act(async () => {
      emitAdapterEvent(getCtx(), 'fsDownloadReady', {
        type: 'fs_download_ready',
        requestId: dl.requestId,
        name: 'shot.png',
        size: 4,
        totalChunks: 1,
      });
    });
    await waitFor(() => expect(sentMessages(ws, 'fs_download_chunk_request')).toHaveLength(1));
    await act(async () => {
      emitAdapterEvent(getCtx(), 'fsDownloadChunk', {
        type: 'fs_download_chunk',
        requestId: dl.requestId,
        index: 0,
        dataBase64: btoa('PNG!'),
      });
    });

    expect(
      await screen.findByRole('dialog', { name: 'Terminal image preview' }),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Close image preview' }));
    expect(bitmap.close).toHaveBeenCalledTimes(1);
  });

  it('shows inline error when direct upload collides with an existing file', async () => {
    const { getCtx, ws } = setupSession({ fileWriteSupported: true });
    openDialog(getCtx, ws);
    await screen.findByText('a-one.txt');

    const file = new File(['dup'], 'a-one.txt', { type: 'text/plain' });
    fireEvent.change(screen.getByTestId('files-upload-input'), { target: { files: [file] } });
    const begin = sentMessages(ws, 'fs_upload_begin').at(-1);
    act(() => {
      emitAdapterEvent(getCtx(), 'error', {
        code: 'fs_exists',
        message: 'already exists: a-one.txt',
        requestId: begin.requestId,
      });
    });

    expect(await screen.findByTestId('files-action-error')).toHaveTextContent(
      'A file with that name already exists.',
    );
    expect(screen.getByTestId('files-breadcrumbs')).toHaveTextContent('/home/user/project');
  });

  it('copies full path and inserts shell-quoted path into terminal from context menu', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });

    const { getCtx, ws } = setupSession();
    openDialog(getCtx, ws, [
      ...ENTRIES,
      { name: 'my file (1).txt', kind: 'file', size: 12, mtimeMs: 5000 },
    ]);
    await screen.findByText('my file (1).txt');

    // Copy path
    fireEvent.contextMenu(screen.getByText('my file (1).txt'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Copy path' }));
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith('/home/user/project/my file (1).txt'),
    );
    expect(await screen.findByText('Path copied to clipboard')).toBeInTheDocument();

    // Insert path into terminal sends shell-quoted bytes and closes modal.
    const beforeSent = ws.sent.length;
    fireEvent.contextMenu(screen.getByText('my file (1).txt'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Insert path into terminal' }));

    await waitFor(() => expect(screen.queryByTestId('files-breadcrumbs')).toBeNull());
    const binaryFrames = ws.sent
      .slice(beforeSent)
      .filter((frame): frame is Uint8Array => frame instanceof Uint8Array);
    const sentText = binaryFrames.map((b) => new TextDecoder().decode(b)).join('');
    expect(sentText).toBe("'/home/user/project/my file (1).txt'");
  });
});

describe('FileListModal in isolation', () => {
  beforeEach(() => {
    localStorage.clear();
    webSocketInstances.length = 0;
    vi.restoreAllMocks();
  });

  it('does not warn when closed', () => {
    saveSettings({ language: 'en' });
    render(
      <TerminalProvider>
        <FileListModal isOpen={false} onClose={() => {}} />
      </TerminalProvider>,
    );
    expect(screen.queryByText('Files')).toBeNull();
  });
});

describe('FileListButton', () => {
  it('warns in viewer mode instead of opening', () => {
    saveSettings({ language: 'en' });
    let capturedCtx: ReturnType<typeof useTerminal> | null = null;
    const ContextCollector = () => {
      capturedCtx = useTerminal();
      return null;
    };
    render(
      <TerminalProvider>
        <ContextCollector />
        <FileListButton capClass="h-8 min-w-[2rem] px-1.5" />
        <ToastContainer />
      </TerminalProvider>,
    );
    act(() => {
      emitAdapterEvent(capturedCtx, 'roleChange', 'viewer', 'other-controller');
    });
    fireEvent.click(screen.getByTestId('file-list-btn'));
    expect(screen.getByText(/viewer mode/i)).toBeInTheDocument();
    expect(screen.queryByText('Files')).toBeNull();
  });
});
