import type React from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useSettings, useTerminalIO } from '@/context/TerminalContext';
import { ANSI_KEYS } from '@/shared/keys/keyEncoder';
import { cn } from '@/shared/lib/cn';
import { DEFAULT_TOOLBAR_KEYS, getLocalizedKeyTitle, type ToolbarKeyDef } from './virtualKeys';
import { AgentKeyActions } from './AgentKeyActions';
import { CAP_ACTIVE, CAP_BASE, CAP_COMMIT, CAP_IDLE, capSizes } from './caps';
import { ChordsDrawer, FnKeysDrawer, SymbolsDrawer } from './KeyDrawers';
import { SnippetsDrawer } from './SnippetsDrawer';
import { FileListButton } from '@/features/files/FileListButton';
import { PasteButton } from './PasteButton';
import { UploadButton, UploadFileInputs, UploadProgressBar } from './UploadControls';
import { useKeySender } from './useKeySender';
import { KeyIcon, KeyLabel } from './KeyLabel';
import { AdminTerminalButton } from './AdminTerminalButton';

/** Keys drawn as an icon alone, which makes them square. */
const ICON_KEYS = new Set(['left', 'up', 'down', 'right', 'enter']);

const MODIFIER_LONG_PRESS_DELAY_MS = 500;
const MODIFIER_MOVE_THRESHOLD_PX = 8;
interface KeyToolbarProps {
  /**
   * Phone shell density: shorter keys in a single row that scrolls sideways
   */
  compact?: boolean;
  /** Opens settings on the agent keys tab, where the user picks what the bar shows. */
  onCustomize?: () => void;
  /** Whether the native multiline draft bar above this toolbar is expanded. */
  draftOpen?: boolean;
  /** Whether an unsent draft is waiting while the bar is collapsed. */
  hasDraft?: boolean;
  /** Toggles the native draft input bar above this toolbar. */
  onToggleDraft?: () => void;
  /** Opens settings on the Snippets tab. */
  onManageSnippets?: () => void;
}

/** The touch key bar; see `keyToolbar/caps.ts` for how its keys are drawn. */
export const KeyToolbar: React.FC<KeyToolbarProps> = ({
  compact = false,
  onCustomize,
  draftOpen = false,
  hasDraft = false,
  onToggleDraft,
  onManageSnippets,
}) => {
  const { settings, updateSettings, t } = useSettings();
  const { modifierLatch, toggleModifierLatch } = useTerminalIO();
  const { vibrate, pressKey: handleKeyPress, sendCombo, sendSnippet } = useKeySender();
  const { capHeight, keyClass, squareKeyClass, drawerToggleClass } = capSizes(compact);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const anyFileInputRef = useRef<HTMLInputElement | null>(null);

  const modifierPressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const modifierPressRef = useRef<{
    pointerId: number;
    clientX: number;
    clientY: number;
    triggered: boolean;
  } | null>(null);
  const suppressModifierClickRef = useRef(false);

  useEffect(
    () => () => {
      if (modifierPressTimerRef.current) clearTimeout(modifierPressTimerRef.current);
    },
    [],
  );
  // Expandable drawers (only one open at a time)
  const [activeDrawer, setActiveDrawer] = useState<'fn' | 'chords' | 'symbols' | 'snippets' | null>(
    null,
  );

  const scrollRef = useRef<HTMLDivElement | null>(null);

  // Whether the sideways strip hides keys past its right edge, which is when it
  // fades out there to say so.
  const [moreToRight, setMoreToRight] = useState(false);
  const measureScroll = useCallback(() => {
    const strip = scrollRef.current;
    setMoreToRight(
      Boolean(strip) && strip!.scrollLeft + strip!.clientWidth < strip!.scrollWidth - 1,
    );
  }, []);
  // Keys can come and go without the strip changing size (a profile switch, a
  // key added in settings), so every render re-measures; an unchanged answer
  // does not render again.
  useEffect(measureScroll);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the strip only exists while the bar is shown, so it is observed again when it appears
  useEffect(() => {
    const strip = scrollRef.current;
    if (!strip || typeof ResizeObserver !== 'function') return undefined;
    const observer = new ResizeObserver(measureScroll);
    observer.observe(strip);
    return () => observer.disconnect();
  }, [measureScroll, settings.toolbarVisible]);

  const clearModifierPressTimer = () => {
    if (modifierPressTimerRef.current) clearTimeout(modifierPressTimerRef.current);
    modifierPressTimerRef.current = null;
  };

  const startModifierLongPress = (keyDef: ToolbarKeyDef, event: React.PointerEvent) => {
    const modifier = keyDef.modifierType;
    if (
      keyDef.type !== 'modifier' ||
      event.button !== 0 ||
      (modifier !== 'ctrl' && modifier !== 'alt' && modifier !== 'shift')
    ) {
      return;
    }

    clearModifierPressTimer();
    suppressModifierClickRef.current = false;
    modifierPressRef.current = {
      pointerId: event.pointerId,
      clientX: event.clientX,
      clientY: event.clientY,
      triggered: false,
    };
    modifierPressTimerRef.current = setTimeout(() => {
      const press = modifierPressRef.current;
      if (!press || press.pointerId !== event.pointerId) return;
      press.triggered = true;
      suppressModifierClickRef.current = true;
      if (!modifierLatch[modifier]) toggleModifierLatch(modifier);
      vibrate();
    }, MODIFIER_LONG_PRESS_DELAY_MS);
  };

  const moveModifierPress = (event: React.PointerEvent) => {
    const press = modifierPressRef.current;
    if (!press || press.pointerId !== event.pointerId) return;
    if (
      Math.hypot(event.clientX - press.clientX, event.clientY - press.clientY) <=
      MODIFIER_MOVE_THRESHOLD_PX
    ) {
      return;
    }
    clearModifierPressTimer();
    if (!press.triggered) modifierPressRef.current = null;
  };

  const endModifierPress = (event: React.PointerEvent) => {
    const press = modifierPressRef.current;
    if (!press || press.pointerId !== event.pointerId) return;
    clearModifierPressTimer();
    modifierPressRef.current = null;
    if (press.triggered) {
      setTimeout(() => {
        suppressModifierClickRef.current = false;
      }, 0);
    }
  };

  const cancelModifierPress = (event: React.PointerEvent) => {
    const press = modifierPressRef.current;
    if (!press || press.pointerId !== event.pointerId) return;
    clearModifierPressTimer();
    modifierPressRef.current = null;
    suppressModifierClickRef.current = false;
  };

  // Collapsed, the bar leaves a handle behind rather than vanishing: a key bar
  // with no way back is a setting the user has to go hunting for.
  if (!settings.toolbarVisible) {
    return (
      <div
        data-testid="key-toolbar-collapsed"
        className={cn(
          'z-20 flex shrink-0 flex-col border-t border-tui-border bg-tui-mantle',
          !compact && 'pb-[max(env(safe-area-inset-bottom,0px),0.125rem)]',
        )}
      >
        <UploadFileInputs fileInputRef={fileInputRef} anyFileInputRef={anyFileInputRef} />
        <UploadProgressBar collapsed />
        <div className="flex items-center justify-center px-2 py-0.5">
          <button
            type="button"
            onClick={() => updateSettings({ toolbarVisible: true })}
            className="tui-focusable flex h-6 w-28 items-center justify-center gap-1 text-tui uppercase text-tui-faint transition-colors hover:text-tui-accent"
            title={t('virtualKeyboard.expandToolbar')}
            aria-label={t('virtualKeyboard.expandToolbar')}
            aria-expanded={false}
          >
            <KeyIcon name="open" />
            <span aria-hidden="true">{t('common.keyBar')}</span>
          </button>
        </div>
      </div>
    );
  }

  // Get configured keys or defaults, filter only enabled keys
  const configuredKeys: ToolbarKeyDef[] =
    settings.virtualKeys && settings.virtualKeys.length > 0
      ? settings.virtualKeys.filter((k) => k.enabled)
      : DEFAULT_TOOLBAR_KEYS;

  /** What a cap says: its name, or a solid icon for arrows and Enter. */
  const renderKeyIconOrLabel = (keyDef: ToolbarKeyDef) => {
    if (keyDef.id === 'left') return <KeyIcon name="left" />;
    if (keyDef.id === 'up') return <KeyIcon name="up" />;
    if (keyDef.id === 'down') return <KeyIcon name="down" />;
    if (keyDef.id === 'right') return <KeyIcon name="right" />;
    if (keyDef.id === 'enter') return <KeyIcon name="enter" />;
    if (keyDef.id === 'drawer_chords') return <span>^C</span>;
    if (keyDef.id === 'drawer_fn') {
      // The drawer opens *above* this row, so the caret points at where the
      // keys will appear: up to open, down to put them away.
      return (
        <>
          <span>Fn</span>
          <KeyIcon name={activeDrawer === 'fn' ? 'close' : 'open'} />
        </>
      );
    }
    if (keyDef.id === 'drawer_snippets') {
      return (
        <>
          <KeyIcon name="snippets" />
          <span>{t('snippets.drawerButton')}</span>
          <KeyIcon name={activeDrawer === 'snippets' ? 'close' : 'open'} />
        </>
      );
    }
    return <KeyLabel text={keyDef.label} />;
  };

  const handleKeyClick = (keyDef: ToolbarKeyDef) => {
    vibrate();

    // Modifier toggles
    if (keyDef.type === 'modifier') {
      if (
        keyDef.modifierType === 'ctrl' ||
        keyDef.modifierType === 'alt' ||
        keyDef.modifierType === 'shift'
      ) {
        toggleModifierLatch(keyDef.modifierType);
      } else if (keyDef.modifierType === 'meta') {
        handleKeyPress(ANSI_KEYS.ESC);
      }
      return;
    }

    // Drawer toggles
    if (keyDef.type === 'drawer' && keyDef.drawerType) {
      setActiveDrawer((current) => (current === keyDef.drawerType ? null : keyDef.drawerType!));
      return;
    }

    // Direct key send
    handleKeyPress(keyDef.code, keyDef.type !== 'chord');
  };

  const isKeyActive = (keyDef: ToolbarKeyDef) => {
    if (keyDef.type === 'modifier') {
      if (keyDef.modifierType === 'ctrl') return modifierLatch.ctrl;
      if (keyDef.modifierType === 'alt') return modifierLatch.alt;
      if (keyDef.modifierType === 'shift') return modifierLatch.shift;
    }
    if (keyDef.type === 'drawer' && keyDef.drawerType) {
      return activeDrawer === keyDef.drawerType;
    }
    return false;
  };

  const renderKey = (keyDef: ToolbarKeyDef) => {
    const active = isKeyActive(keyDef);
    const accessibleTitle = getLocalizedKeyTitle(keyDef, t);

    return (
      <button
        key={keyDef.id}
        type="button"
        onPointerDown={(event) => startModifierLongPress(keyDef, event)}
        onPointerMove={moveModifierPress}
        onPointerUp={endModifierPress}
        onPointerCancel={cancelModifierPress}
        onClick={() => {
          if (suppressModifierClickRef.current) {
            suppressModifierClickRef.current = false;
            return;
          }
          handleKeyClick(keyDef);
        }}
        className={cn(
          CAP_BASE,
          ICON_KEYS.has(keyDef.id)
            ? squareKeyClass
            : keyDef.type === 'drawer'
              ? drawerToggleClass
              : keyClass,
          keyDef.id === 'enter' ? CAP_COMMIT : active ? CAP_ACTIVE : CAP_IDLE,
        )}
        title={accessibleTitle}
        aria-label={accessibleTitle}
        aria-pressed={active}
      >
        {renderKeyIconOrLabel(keyDef)}
      </button>
    );
  };

  const enterKey = configuredKeys.find((keyDef) => keyDef.id === 'enter');

  return (
    <div
      data-testid="key-toolbar"
      className={cn(
        'z-20 flex shrink-0 select-none flex-col border-t border-tui-border bg-tui-mantle',
        // The phone shell owns the safe area below its status bar.
        compact ? 'pb-0' : 'pb-[max(env(safe-area-inset-bottom,0px),0.25rem)]',
      )}
      role="toolbar"
      aria-label={t('virtualKeyboard.touchKeyboardShortcuts')}
    >
      <UploadFileInputs fileInputRef={fileInputRef} anyFileInputRef={anyFileInputRef} />
      <UploadProgressBar collapsed={false} />
      {activeDrawer === 'fn' && <FnKeysDrawer capHeight={capHeight} onKey={handleKeyPress} />}
      {activeDrawer === 'chords' && <ChordsDrawer capHeight={capHeight} onKey={handleKeyPress} />}
      {activeDrawer === 'symbols' && (
        <SymbolsDrawer squareKeyClass={squareKeyClass} onKey={handleKeyPress} />
      )}
      {activeDrawer === 'snippets' && (
        <SnippetsDrawer capHeight={capHeight} onSend={sendSnippet} onManage={onManageSnippets} />
      )}

      {/* Native scrolling lets a drag cross every key group without replacing
          the content. Paste, image and Enter stay pinned so the frequent
          actions never scroll out of reach. */}
      <div
        data-testid="key-toolbar-row"
        className={cn(
          'flex flex-nowrap items-center justify-start gap-1',
          compact ? 'px-1.5 py-1' : 'px-2 py-1.5',
        )}
      >
        <div className="relative min-w-0">
          <div
            ref={scrollRef}
            data-testid="key-toolbar-scroll"
            onScroll={measureScroll}
            className="scrollbar-none flex flex-nowrap touch-pan-x items-center gap-1 overflow-x-auto overscroll-x-contain [-webkit-overflow-scrolling:touch]"
          >
            {configuredKeys.filter((keyDef) => keyDef.id !== 'enter').map(renderKey)}
            <AdminTerminalButton squareKeyClass={squareKeyClass} />
            <AgentKeyActions keyClass={keyClass} onCustomize={onCustomize} sendCombo={sendCombo} />
            <UploadButton
              kind="file"
              inputRef={anyFileInputRef}
              keyClass={keyClass}
              vibrate={vibrate}
              iconOnly={compact}
            />
            <FileListButton capClass={keyClass} vibrate={vibrate} iconOnly={compact} />
          </div>
          {moreToRight && (
            <span
              aria-hidden="true"
              data-testid="key-toolbar-more"
              className="pointer-events-none absolute inset-y-0 right-0 flex w-8 items-center justify-end bg-gradient-to-l from-tui-mantle via-tui-mantle/80 pr-0.5 text-tui-faint"
            >
              ›
            </span>
          )}
        </div>
        {onToggleDraft && (
          <button
            type="button"
            data-testid="draft-toggle-btn"
            onClick={() => {
              vibrate();
              onToggleDraft();
            }}
            className={cn(
              CAP_BASE,
              keyClass,
              draftOpen
                ? CAP_ACTIVE
                : cn(CAP_IDLE, hasDraft && 'border-tui-accent text-tui-accent'),
            )}
            title={t('mobile.draftToggleTitle')}
            aria-label={t('mobile.draftToggleAria')}
            aria-pressed={draftOpen}
          >
            <KeyIcon name="compose" />
            {!compact && <span>{t('mobile.draftInput')}</span>}
          </button>
        )}
        <PasteButton capClass={keyClass} vibrate={vibrate} iconOnly={compact} />
        <UploadButton
          kind="image"
          inputRef={fileInputRef}
          keyClass={keyClass}
          vibrate={vibrate}
          iconOnly={compact}
        />
        {enterKey && renderKey(enterKey)}
      </div>
    </div>
  );
};
