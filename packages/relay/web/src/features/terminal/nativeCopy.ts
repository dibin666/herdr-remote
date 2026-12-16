export const TERMINAL_TOUCH_DRAG_THRESHOLD_PX = 8;

const COPY_PANE_SELECTOR = '[data-terminal-copy-pane]';

/** Only the transparent terminal copy panes may use the browser's edit menu. */
export function nativeCopyPane(target: EventTarget | null): HTMLElement | null {
  const element =
    target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
  return element?.closest<HTMLElement>(COPY_PANE_SELECTOR) ?? null;
}

/** Active browser text selection owned by a copy pane inside `container`. */
export function nativeCopySelection(container: HTMLElement): HTMLElement | null {
  const selection = window.getSelection?.();
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null;

  const anchorPane = nativeCopyPane(selection.anchorNode);
  if (anchorPane && container.contains(anchorPane)) return anchorPane;
  const focusPane = nativeCopyPane(selection.focusNode);
  if (focusPane && container.contains(focusPane)) return focusPane;

  // Browser "Select All" can anchor its Range on an ancestor (e.g. body)
  // above the pane; resolve back to the single unlocked pane it intersects.
  const range = selection.getRangeAt(0);
  const panes = container.querySelectorAll<HTMLElement>(COPY_PANE_SELECTOR);
  for (const pane of panes) {
    if (pane.dataset.copyLocked === 'true') continue;
    try {
      if (range.intersectsNode(pane)) return pane;
    } catch {
      // Detached or cross-document ranges cannot belong to this terminal.
    }
  }
  return null;
}

/** Clear an active selection only when it belongs to `container`'s copy layer. */
export function clearNativeCopySelection(container: HTMLElement): void {
  if (!nativeCopySelection(container)) return;
  window.getSelection?.()?.removeAllRanges();
}
