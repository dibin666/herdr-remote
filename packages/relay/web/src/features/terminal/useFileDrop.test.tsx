import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToastContainer } from '@/app/ToastContainer';
import { TerminalProvider, useTerminal } from '@/context/TerminalContext';
import * as imagePasteModule from '@/features/paste/imagePaste';
import { saveSettings } from '@/features/settings/storage';
import type { MockTerminalInstance, MockWebSocket } from '@/test/setup';
import { TerminalView } from './TerminalView';

const xtermInstances = (globalThis as unknown as { __xtermInstances: MockTerminalInstance[] })
  .__xtermInstances;
const webSocketInstances = (globalThis as unknown as { __webSocketInstances: MockWebSocket[] })
  .__webSocketInstances;

function sentJson(ws: MockWebSocket, type: string) {
  return ws.sent
    .map((s) => (typeof s === 'string' ? JSON.parse(s) : null))
    .filter((m) => m?.type === type);
}

function emitAdapterEvent(
  ctx: ReturnType<typeof useTerminal> | null,
  event: string,
  ...args: unknown[]
) {
  (ctx?.adapter as unknown as { emit: (name: string, ...values: unknown[]) => void } | null)?.emit(
    event,
    ...args,
  );
}

function makeFileDataTransfer(files: File[]) {
  return {
    types: ['Files'],
    files,
    items: files.map((file) => ({ kind: 'file', type: file.type, getAsFile: () => file })),
    dropEffect: 'none',
  };
}

function setupTerminal(role: 'controller' | 'viewer' = 'controller') {
  saveSettings({ language: 'en', observerMode: role === 'viewer' });
  let capturedCtx: ReturnType<typeof useTerminal> | null = null;
  const Collector = () => {
    capturedCtx = useTerminal();
    return null;
  };
  render(
    <TerminalProvider>
      <Collector />
      <TerminalView isActive={true} />
      <ToastContainer />
    </TerminalProvider>,
  );
  const ws = webSocketInstances[webSocketInstances.length - 1];
  act(() => {
    ws.simulateOpen();
    ws.simulateMessage(
      JSON.stringify({
        type: 'ready',
        role: 'controller',
        hostId: 'host-1',
        pasteStreamSupported: false,
      }),
    );
  });
  return { getCtx: () => capturedCtx, ws };
}

describe('terminal drag and drop file upload', () => {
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

  it('shows drop overlay on file drag without flickering on child elements, and hides on leave', async () => {
    setupTerminal('controller');
    await waitFor(() => expect(xtermInstances).toHaveLength(1));
    const container = document.getElementById('terminal-container') as HTMLElement;
    const frame = document.getElementById('terminal-frame') as HTMLElement;
    const dt = makeFileDataTransfer([new File(['a'], 'a.txt', { type: 'text/plain' })]);

    // Non-file drag does not trigger overlay.
    fireEvent.dragEnter(container, {
      dataTransfer: { types: ['text/plain'], files: [], items: [] },
    });
    expect(screen.queryByTestId('terminal-drop-overlay')).toBeNull();

    // Entering container then child keeps overlay visible when child leaves.
    fireEvent.dragEnter(container, { dataTransfer: dt });
    expect(screen.getByTestId('terminal-drop-overlay')).toHaveTextContent('Drop files to upload');
    fireEvent.dragEnter(frame, { dataTransfer: dt });
    fireEvent.dragLeave(frame, { dataTransfer: dt });
    expect(screen.getByTestId('terminal-drop-overlay')).toBeInTheDocument();

    // Leaving container clears overlay.
    fireEvent.dragLeave(container, { dataTransfer: dt });
    expect(screen.queryByTestId('terminal-drop-overlay')).toBeNull();
  });

  it('routes dropped image through uploadImage pipeline and pastes saved host path', async () => {
    vi.spyOn(imagePasteModule, 'compressAndPrepareImage').mockResolvedValue({
      mime: 'image/webp',
      bytes: new TextEncoder().encode('webp-bytes'),
      dataBase64: btoa('webp-bytes'),
      dataUrl: `data:image/webp;base64,${btoa('webp-bytes')}`,
      byteLength: 10,
      width: 64,
      height: 64,
    });

    const { getCtx, ws } = setupTerminal('controller');
    await waitFor(() => expect(xtermInstances).toHaveLength(1));
    const term = xtermInstances[0];
    term.paste = vi.fn();

    const container = document.getElementById('terminal-container') as HTMLElement;
    const imgFile = new File(['raw-png'], 'screenshot.png', { type: 'image/png' });
    fireEvent.drop(container, { dataTransfer: makeFileDataTransfer([imgFile]) });

    await waitFor(() => expect(sentJson(ws, 'paste_file')).toHaveLength(1));
    const msg = sentJson(ws, 'paste_file')[0];
    expect(msg.mime).toBe('image/webp');

    act(() => {
      emitAdapterEvent(getCtx(), 'pasteFileReady', '/state/pasted/img.webp');
    });
    expect(term.paste).toHaveBeenCalledWith('/state/pasted/img.webp');
  });

  it('routes multiple dropped non-image files through uploadFiles and pastes each host path', async () => {
    const { getCtx, ws } = setupTerminal('controller');
    await waitFor(() => expect(xtermInstances).toHaveLength(1));
    const term = xtermInstances[0];
    term.paste = vi.fn();

    const container = document.getElementById('terminal-container') as HTMLElement;
    const f1 = new File(['hello'], 'one.txt', { type: 'text/plain' });
    const f2 = new File(['world'], 'two.json', { type: 'application/json' });
    fireEvent.drop(container, { dataTransfer: makeFileDataTransfer([f1, f2]) });

    await waitFor(() => expect(sentJson(ws, 'paste_file')).toHaveLength(1));
    expect(sentJson(ws, 'paste_file')[0].name).toBe('one.txt');
    act(() => {
      emitAdapterEvent(getCtx(), 'pasteFileReady', '/state/pasted/uuid-one.txt');
    });
    expect(term.paste).toHaveBeenCalledWith('/state/pasted/uuid-one.txt');

    await waitFor(() => expect(sentJson(ws, 'paste_file')).toHaveLength(2));
    expect(sentJson(ws, 'paste_file')[1].name).toBe('two.json');
    act(() => {
      emitAdapterEvent(getCtx(), 'pasteFileReady', '/state/pasted/uuid-two.json');
    });
    expect(term.paste).toHaveBeenCalledWith('/state/pasted/uuid-two.json');
  });

  it('handles mixed image and non-image drop sequentially', async () => {
    vi.spyOn(imagePasteModule, 'compressAndPrepareImage').mockResolvedValue({
      mime: 'image/webp',
      bytes: new TextEncoder().encode('img'),
      dataBase64: btoa('img'),
      dataUrl: `data:image/webp;base64,${btoa('img')}`,
      byteLength: 3,
      width: 10,
      height: 10,
    });

    const { getCtx, ws } = setupTerminal('controller');
    await waitFor(() => expect(xtermInstances).toHaveLength(1));
    const container = document.getElementById('terminal-container') as HTMLElement;
    const img = new File(['png'], 'pic.png', { type: 'image/png' });
    const doc = new File(['txt'], 'readme.md', { type: 'text/markdown' });

    fireEvent.drop(container, { dataTransfer: makeFileDataTransfer([img, doc]) });

    await waitFor(() => expect(sentJson(ws, 'paste_file')).toHaveLength(1));
    expect(sentJson(ws, 'paste_file')[0].mime).toBe('image/webp');
    act(() => {
      emitAdapterEvent(getCtx(), 'pasteFileReady', '/state/pasted/pic.webp');
    });

    await waitFor(() => expect(sentJson(ws, 'paste_file')).toHaveLength(2));
    expect(sentJson(ws, 'paste_file')[1].name).toBe('readme.md');
  });

  it('warns in viewer/observer mode and refuses dropped files', async () => {
    const { ws } = setupTerminal('viewer');
    await waitFor(() => expect(xtermInstances).toHaveLength(1));
    const container = document.getElementById('terminal-container') as HTMLElement;
    const file = new File(['secret'], 'doc.txt', { type: 'text/plain' });
    const dt = makeFileDataTransfer([file]);

    fireEvent.dragEnter(container, { dataTransfer: dt });
    expect(screen.getByTestId('terminal-drop-overlay')).toHaveTextContent(/Viewer mode/i);

    fireEvent.drop(container, { dataTransfer: dt });
    expect(screen.queryByTestId('terminal-drop-overlay')).toBeNull();
    expect(await screen.findByText(/viewer mode/i)).toBeInTheDocument();
    expect(sentJson(ws, 'paste_file')).toHaveLength(0);
  });
});
