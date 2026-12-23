import type { Terminal } from '@xterm/xterm';
import React, { useEffect, useRef, useState } from 'react';
import '@xterm/xterm/css/xterm.css';
import {
  useConnection,
  useSettings,
  useTerminalIO,
  useToasts,
  useUpload,
} from '@/context/TerminalContext';
import { attentionCounts } from '@/features/agents/agentAttention';
import { applyDocumentTitle } from '@/features/agents/documentTitle';
import { cn } from '@/shared/lib/cn';
import { KeyboardOfferButton, useKeyboardOffer } from './KeyboardOfferButton';
import { isCoarsePointerDevice } from './terminalLayout';
import type { AttachedRenderer } from './terminalRenderer';
import { TerminalCopySurface } from './TerminalCopySurface';
import { nativeCopyPane } from './nativeCopy';
import { hostPaletteToTheme } from './theme';
import { ImageLightbox } from './images/ImageLightbox';
import type { TerminalImageHit, TerminalImages } from './images/attachTerminalImages';
import { TerminalFindBar } from './find/TerminalFindBar';
import { useTerminalFind } from './find/useTerminalFind';
import {
  INITIAL_TOUCH_DEBUG,
  isTouchDebugEnabled,
  TouchDebugOverlay,
  type TouchDebugState,
  useInboundMetrics,
} from './touchDebug';
import { useFileDrop } from './useFileDrop';
import { useLatest } from './useLatest';
import { usePasteActions } from './usePasteActions';
import { usePredictiveEcho } from '@/features/prediction/usePredictiveEcho';
import { useTerminalFit } from './useTerminalFit';
import { useXterm, type XtermLive } from './useXterm';

export {
  PREDICTIVE_ECHO_AUTO_THRESHOLD_MS,
  shouldShowPredictiveEcho,
} from '@/features/prediction/prediction';
export { RESIZE_NOTIFY_DEBOUNCE_MS } from './useTerminalFit';

interface TerminalViewProps {
  onTerminalFocus?: () => void;
  /**
   * False while another view (e.g. Admin) is on top. The terminal stays mounted
   * and measurable — only PTY resize notifications and focus are suppressed —
   * so no xterm state, buffer or WebSocket session is torn down.
   */
  isActive?: boolean;
  /** Incrementing this opens and focuses the terminal Find bar. */
  findTrigger?: number;
}

export const TerminalView: React.FC<TerminalViewProps> = ({
  onTerminalFocus,
  isActive = true,
  findTrigger = 0,
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const frameRef = useRef<HTMLDivElement>(null);
  const surfaceRef = useRef<HTMLDivElement>(null);
  const mainRef = useRef<HTMLElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  /**
   * The surface is never transformed, so this stays 1. It exists because the
   * pointer layer routes every coordinate through the same inverse transform,
   * and that has to keep working if a scale is ever reintroduced.
   */
  const currentScaleRef = useRef<number>(1.0);
  const rendererRef = useRef<AttachedRenderer | null>(null);
  const initialBannerWrittenRef = useRef<boolean>(false);
  const isTouchDevice = isCoarsePointerDevice();
  const touchInputCapable =
    isTouchDevice ||
    (typeof navigator !== 'undefined' && navigator.maxTouchPoints > 0) ||
    (typeof window !== 'undefined' && 'ontouchstart' in window);
  const touchDebugEnabled = isTouchDebugEnabled();
  const [touchDebug, setTouchDebug] = useState<TouchDebugState>(INITIAL_TOUCH_DEBUG);
  const { metrics: inboundMetrics, record: recordInbound } = useInboundMetrics(touchDebugEnabled);
  const [rendererKind, setRendererKind] = useState<string | null>(null);
  /** The pane image open in the zoom overlay, while one is. */
  const [previewImage, setPreviewImage] = useState<ImageBitmap | null>(null);
  const previewStateRef = useRef<{
    token: number;
    image: ImageBitmap;
    owned: boolean;
    images: TerminalImages;
  } | null>(null);
  const previewTokenRef = useRef(0);

  const closeImagePreview = React.useCallback(() => {
    previewTokenRef.current += 1;
    const active = previewStateRef.current;
    previewStateRef.current = null;
    if (active) {
      if (active.owned) active.image.close?.();
      else active.images.unpinImage(active.image);
    }
    setPreviewImage(null);
  }, []);

  const openImagePreview = React.useCallback(
    (hit: TerminalImageHit, images: TerminalImages) => {
      closeImagePreview();
      const token = ++previewTokenRef.current;
      images.pinImage(hit.image);
      previewStateRef.current = { token, image: hit.image, owned: false, images };
      setPreviewImage(hit.image);
      if (hit.imageId !== 0) {
        void images.decodeFullRes(hit.imageId).then((fullRes) => {
          if (!fullRes) return;
          if (previewTokenRef.current !== token || previewStateRef.current?.token !== token) {
            fullRes.close?.();
            return;
          }
          images.unpinImage(hit.image);
          previewStateRef.current = { token, image: fullRes, owned: true, images };
          setPreviewImage(fullRes);
        });
      }
    },
    [closeImagePreview],
  );

  useEffect(() => () => closeImagePreview(), [closeImagePreview]);

  const {
    settings,
    terminalFontFamily,
    terminalFontSize,
    hostFont,
    ensureHostGlyphs,
    profiles,
    activeProfileId,
    t,
  } = useSettings();
  const {
    isController,
    connectionState,
    hostPalette,
    herdrPrefixKeys,
    terminalResetVersion,
    agentStatus,
    platform,
    reportShellProfile,
    connect,
    rttMs,
  } = useConnection();
  const { addToast } = useToasts();
  const {
    sendResize,
    sendBinary,
    observeKeyInput,
    consumeModifierLatch,
    warnViewerMode,
    subscribeToOutput,
    subscribeToPasteFileReady,
  } = useTerminalIO();
  const { uploadImage, uploadImages, uploadFiles, resetUploadProgress } = useUpload();
  const fileDrop = useFileDrop({
    isController,
    warnViewerMode,
    uploadImage,
    uploadImages,
    uploadFiles,
    resetUploadProgress,
  });

  /**
   * The host's own terminal colors, in xterm's theme shape. Not a theme this
   * client chose: it is what the workstation's emulator answered to the OSC
   * color queries. Without it xterm keeps its defaults rather than inventing
   * a palette here.
   */
  const hostTheme = React.useMemo(() => hostPaletteToTheme(hostPalette), [hostPalette]);

  const tapOpensKeyboard = settings.touchKeyboardTrigger !== 'button';
  const keyboardOffer = useKeyboardOffer({
    termRef,
    enabled: isTouchDevice && !tapOpensKeyboard && isController,
    onOpen: onTerminalFocus,
  });

  // What the listeners xterm and the document hold, bound once at mount, read
  // at call time instead of from a stale render.
  const live = useLatest<XtermLive>({
    isController,
    sendBinary,
    sendResize,
    warnViewerMode,
    uploadImage,
    t,
    consumeModifierLatch,
    hostTheme,
    onTerminalFocus,
    tapOpensKeyboard,
    offerKeyboard: keyboardOffer.offer,
    dismissKeyboardOffer: keyboardOffer.dismiss,
    // Characters on screen are offered to the host font's cut, when there is one.
    ensureHostGlyphs,
    glyphScan: hostFont.glyphs.status === 'ready',
    platform,
    reportShellProfile,
    openImagePreview,
  });
  const isActiveRef = useLatest(isActive);

  const prediction = usePredictiveEcho({
    termRef,
    rendererRef,
    mode: settings.predictiveEcho,
    connectionState,
    observeKeyInput,
    herdrPrefixKeys,
  });

  /**
   * What this window's own Herdr client calls itself, via OSC 2. Only this
   * window's, which Herdr guarantees from 0.9.1 on; see `features/agents/documentTitle`.
   */
  const [terminalTitle, setTerminalTitle] = useState<string | null>(null);

  const [nativeCopyActive, setNativeCopyActive] = useState(false);

  usePasteActions({
    termRef,
    addToast,
    t,
    onPaste: () => prediction.discard('paste'),
    subscribeToPasteFileReady,
  });

  const fit = useTerminalFit({
    termRef,
    containerRef,
    frameRef,
    surfaceRef,
    currentScaleRef,
    rendererRef,
    initialBannerWrittenRef,
    isActiveRef,
    sendResize,
    // Herdr lays every pane out again, so no field is where it was.
    onResized: () => prediction.forget('resize'),
  });

  useXterm({
    containerRef,
    surfaceRef,
    termRef,
    rendererRef,
    currentScaleRef,
    initialBannerWrittenRef,
    live,
    prediction,
    fit,
    isTouchDevice,
    debug: touchDebugEnabled ? setTouchDebug : null,
    terminalFontSize,
    terminalFontFamily,
    hostTheme,
    glyphRevision: hostFont.glyphRevision,
    terminalResetVersion,
    isActive,
    subscribeToOutput,
    onOutput: touchDebugEnabled ? recordInbound : null,
    onTitle: setTerminalTitle,
    onRendererKind: setRendererKind,
  });

  const find = useTerminalFind({
    termRef,
    rendererRef,
    isActive,
    terminalResetVersion,
    findTrigger,
  });

  const activeProfileName = React.useMemo(
    () => profiles.find((profile) => profile.id === activeProfileId)?.displayName ?? null,
    [profiles, activeProfileId],
  );

  /**
   * A dropped session takes its title with it.
   *
   * Reconnecting starts a *fresh* Herdr client rather than rejoining the old
   * one, so the previous view's name is not something this window is still
   * looking at. The profile name is the honest thing to show until the new
   * client announces itself.
   */
  useEffect(() => {
    if (connectionState !== 'connected') setTerminalTitle(null);
  }, [connectionState]);

  /**
   * Only the visible terminal layer renames the tab. While the admin dashboard
   * is up the terminal is still mounted and still receiving output, and a tab
   * named after a session nobody is looking at would be a lie.
   */
  useEffect(() => {
    const showing = isActive && connectionState === 'connected';
    const attention = settings.agentAlertBadge ? attentionCounts(agentStatus) : null;
    applyDocumentTitle(showing ? terminalTitle : null, activeProfileName, attention);
  }, [
    isActive,
    connectionState,
    terminalTitle,
    activeProfileName,
    agentStatus,
    settings.agentAlertBadge,
  ]);

  // Auto-connect on mount if disconnected; later drops are the adapter's to recover.
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs once, on mount
  useEffect(() => {
    if (connectionState === 'disconnected') {
      connect();
    }
  }, []);

  /**
   * The browser's own menu is all that is suppressed here. The right-click
   * itself stays with xterm, which reports it to Herdr — that report is what
   * makes Herdr's own menu appear, at the cell the user actually clicked.
   */
  const suppressBrowserMenu = (e: React.MouseEvent) => {
    if (!nativeCopyPane(e.target)) e.preventDefault();
  };

  return (
    <main
      ref={mainRef}
      className="flex-1 w-full min-w-0 min-h-0 overflow-hidden relative flex flex-col"
      onContextMenu={suppressBrowserMenu}
      aria-label={t('terminal.windowAriaLabel')}
    >
      {/* biome-ignore lint/a11y/useSemanticElements: kept a div; xterm and the gesture layer attach to it by id and style */}
      <div
        id="terminal-container"
        ref={containerRef}
        className="absolute inset-0 overflow-hidden cursor-text"
        style={{
          // The controller owns mobile scrolling so Android cannot leave the
          // nested absolute xterm viewport at a fixed scroll position.
          touchAction: touchInputCapable ? 'none' : 'auto',
        }}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: the terminal surface takes focus, like a text field
        tabIndex={0}
        onContextMenu={suppressBrowserMenu}
        {...fileDrop.handlers}
        aria-label={t('terminal.bufferAriaLabel')}
        role="region"
      >
        <div
          id="terminal-frame"
          ref={frameRef}
          className="relative overflow-hidden"
          style={{
            width: '100%',
            height: '100%',
          }}
        >
          <div
            id="terminal-surface"
            ref={surfaceRef}
            className="absolute top-0 left-0"
            style={{
              transformOrigin: 'top left',
              width: '100%',
              height: '100%',
            }}
          />
          {isTouchDevice && isActive && termRef.current && (
            <TerminalCopySurface
              term={termRef.current}
              surface={surfaceRef.current}
              container={containerRef.current}
              t={t}
              onSelectionChange={setNativeCopyActive}
            />
          )}
        </div>
      </div>

      {touchDebugEnabled && (
        <TouchDebugOverlay
          debug={touchDebug}
          rttMs={rttMs}
          metrics={inboundMetrics}
          rendererKind={rendererKind}
          predictiveEcho={settings.predictiveEcho}
          predictor={prediction.predictorRef.current}
          field={prediction.fieldProbeRef.current?.detect() ?? null}
          renderer={rendererRef.current}
        />
      )}

      {/* The native selection owns the finger until it is dismissed. */}
      {keyboardOffer.box && !nativeCopyActive && (
        <KeyboardOfferButton
          term={termRef.current}
          surface={surfaceRef.current}
          main={mainRef.current}
          box={keyboardOffer.box}
          label={t('terminal.showKeyboard')}
          onOpen={keyboardOffer.open}
        />
      )}

      {fileDrop.isDragging ? (
        <div
          data-testid="terminal-drop-overlay"
          className="pointer-events-none absolute inset-0 z-30 flex items-center justify-center bg-tui-crust/80 p-4"
        >
          <div
            className={cn(
              'flex max-w-md flex-col items-center gap-1.5 border-2 border-dashed bg-tui-base/95 px-6 py-5 text-center font-mono',
              isController ? 'border-tui-accent text-tui-accent' : 'border-tui-warn text-tui-warn',
            )}
          >
            <span className="text-tui-lg font-bold">
              {isController ? t('terminal.dropOverlayTitle') : t('terminal.dropOverlayViewer')}
            </span>
            {isController ? (
              <span className="text-tui-sm text-tui-muted">{t('terminal.dropOverlayHint')}</span>
            ) : null}
          </div>
        </div>
      ) : null}

      <TerminalFindBar
        isOpen={find.isOpen}
        focusToken={find.focusToken}
        query={find.query}
        caseSensitive={find.caseSensitive}
        regex={find.regex}
        matchCount={find.matches.length}
        activeIndex={find.activeIndex}
        error={find.error}
        onQueryChange={find.setQuery}
        onToggleCaseSensitive={find.toggleCaseSensitive}
        onToggleRegex={find.toggleRegex}
        onNext={find.next}
        onPrev={find.prev}
        onClose={find.close}
      />

      {previewImage ? <ImageLightbox image={previewImage} onClose={closeImagePreview} /> : null}
    </main>
  );
};
