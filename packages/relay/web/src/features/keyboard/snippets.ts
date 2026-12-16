// User-defined terminal snippets / prompt macros, their presets, and storage sanitization.

import { ANSI_KEYS } from '@/shared/keys/keyEncoder';

export interface UserSnippet {
  id: string;
  label: string;
  text: string;
  /** When true, appends Enter (`\r`) immediately after `text`. */
  submit: boolean;
}

export interface SnippetPreset {
  id: string;
  label: string;
  text: string;
  submit: boolean;
}

export const MAX_SNIPPETS = 64;
export const MAX_SNIPPET_LABEL_LENGTH = 48;
export const MAX_SNIPPET_TEXT_LENGTH = 2_000;

/** Common coding-agent and shell commands offered for one-tap setup in Settings. */
export const SNIPPET_PRESETS: readonly SnippetPreset[] = [
  { id: 'preset-compact', label: '/compact', text: '/compact', submit: true },
  { id: 'preset-clear', label: '/clear', text: '/clear', submit: true },
  { id: 'preset-model', label: '/model', text: '/model', submit: true },
  { id: 'preset-git-status', label: 'git status', text: 'git status', submit: true },
  { id: 'preset-git-diff', label: 'git diff', text: 'git diff', submit: true },
  { id: 'preset-continue', label: 'Continue', text: 'Continue', submit: true },
  {
    id: 'preset-run-tests',
    label: 'Run tests',
    text: 'Run the test suite and fix any failures.',
    submit: true,
  },
  {
    id: 'preset-review-diff',
    label: 'Review diff',
    text: 'Review the current git diff and summarize any issues.',
    submit: true,
  },
];

export function createSnippetId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `snip-${crypto.randomUUID().slice(0, 8)}`;
  }
  return `snip-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

/** Derives a compact display label when the user leaves the label field blank. */
export function deriveSnippetLabel(text: string): string {
  const firstLine = text.split(/\r?\n/, 1)[0]?.trim() ?? '';
  return firstLine.slice(0, MAX_SNIPPET_LABEL_LENGTH);
}

/** Formats the exact terminal payload for a snippet, appending Enter when `submit` is true. */
export function formatSnippetPayload(snippet: Pick<UserSnippet, 'text' | 'submit'>): string {
  return snippet.submit ? `${snippet.text}${ANSI_KEYS.ENTER}` : snippet.text;
}

/** Cleans stored snippet data from localStorage into valid, bounded entries. */
export function sanitizeSnippets(value: unknown): UserSnippet[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const output: UserSnippet[] = [];

  for (const item of value) {
    if (output.length >= MAX_SNIPPETS) break;
    if (!item || typeof item !== 'object') continue;
    const raw = item as Record<string, unknown>;
    if (typeof raw.text !== 'string' || raw.text.length === 0) continue;

    const text = raw.text.slice(0, MAX_SNIPPET_TEXT_LENGTH);
    const rawLabel = typeof raw.label === 'string' ? raw.label.trim() : '';
    const label = (rawLabel || deriveSnippetLabel(text)).slice(0, MAX_SNIPPET_LABEL_LENGTH);
    if (!label) continue;

    let id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim().slice(0, 64) : '';
    if (!id || seen.has(id)) {
      id = `snip-${output.length + 1}`;
      while (seen.has(id)) id = `${id}-x`;
    }
    seen.add(id);

    output.push({
      id,
      label,
      text,
      submit: raw.submit !== false,
    });
  }

  return output;
}
