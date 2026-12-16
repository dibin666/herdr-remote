// Pane actions a browser window sends to its paired workstation's Herdr:
// focus a pane, send a canned key (approve / reject / interrupt), or type a
// sanitized text reply (with optional Enter submit).
//
// Browser-safe: no Node APIs, so both relay/CLI and the web app share the
// exact same bounds and sanitization rules.

/** Longest reply text accepted by a `pane_action` reply, in Unicode characters. */
export const PANE_REPLY_MAX_CHARS = 500;

export type PaneActionKind = 'focus' | 'approve' | 'reject' | 'interrupt' | 'reply';

/**
 * Strip NUL and C0/DEL/C1 control characters (keeping `\n`) and clamp to
 * `PANE_REPLY_MAX_CHARS` Unicode code points. Returns `null` when the input is
 * not a string or leaves no characters after stripping controls.
 */
export function sanitizePaneReplyText(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const cleaned = value
    .replace(/\r\n/g, '\n')
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, '');
  if (cleaned.length === 0) return null;
  // Bound before spreading so a huge payload cannot allocate a huge array;
  // 2x UTF-16 code units covers the worst case of all astral characters.
  const bounded =
    cleaned.length > PANE_REPLY_MAX_CHARS
      ? [...cleaned.slice(0, PANE_REPLY_MAX_CHARS * 2)].slice(0, PANE_REPLY_MAX_CHARS).join('')
      : cleaned;
  return bounded.length > 0 ? bounded : null;
}

/** Act on one pane of the workstation's Herdr (`focus` moves every client). */
export interface ClientPaneActionMessage {
  type: 'pane_action';
  paneId: string;
  action: PaneActionKind;
  /** Sanitized text to type into the pane when `action === 'reply'`. */
  text?: string;
  /** Press Enter after sending `text` (default `true`). */
  submit?: boolean;
}
