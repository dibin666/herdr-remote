// Message formatting, provider-specific HTTP webhook payloads, and safe
// shell-free command-line splitting for workstation-side agent notifications.

import type { AgentStatus, AgentStatusEntry } from 'herdr-remote-relay/protocol';
import type { NotificationEvent, WebhookTarget } from '../notifications-config.js';

const MAX_AGENTS_IN_BODY = 5;

export interface NotificationPayload {
  event: NotificationEvent;
  hostId: string;
  hostname: string;
  timestamp: string;
  counts: Record<AgentStatus, number>;
  agents: (AgentStatusEntry & { status: AgentStatus })[];
  title: string;
  body: string;
}

export interface WebhookRequest {
  url: string;
  headers: Record<string, string>;
  body: string;
}

export function sanitizeSingleLine(value: string): string {
  return value
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * HTTP header values in undici's `fetch` must be ByteStrings (<= 0xFF).
 * Encode non-ASCII ntfy titles using RFC 2047 UTF-8 Base64, which ntfy decodes.
 */
function encodeHeaderTitle(title: string): string {
  const cleaned = sanitizeSingleLine(title);
  if (!/[^\x20-\x7E]/.test(cleaned)) return cleaned;
  return `=?UTF-8?B?${Buffer.from(cleaned, 'utf8').toString('base64')}?=`;
}

function hasHeaderCaseInsensitive(headers: Record<string, string>, name: string): boolean {
  const target = name.toLowerCase();
  return Object.keys(headers).some((key) => key.toLowerCase() === target);
}

/** Format a concise, informative title and body containing host, agent, workspace, title and hint. */
export function formatNotificationMessage(
  event: NotificationEvent,
  hostname: string,
  agents: (AgentStatusEntry & { status: AgentStatus })[],
): { title: string; body: string } {
  const host = sanitizeSingleLine(hostname) || 'workstation';
  const verb = event === 'blocked' ? 'needs attention' : 'finished';
  const pluralVerb = event === 'blocked' ? 'need attention' : 'finished';

  let title: string;
  if (agents.length === 1) {
    const label = sanitizeSingleLine(agents[0].agent || '') || 'Agent';
    title = `[${host}] ${label} ${verb}`;
  } else {
    title = `[${host}] ${agents.length} agents ${pluralVerb}`;
  }

  const lines: string[] = [];
  for (const entry of agents.slice(0, MAX_AGENTS_IN_BODY)) {
    const name = sanitizeSingleLine(entry.agent || '') || 'agent';
    const workspace = entry.workspaceId ? ` [${sanitizeSingleLine(entry.workspaceId)}]` : '';
    const detail = entry.title ? ` — ${sanitizeSingleLine(entry.title)}` : '';
    lines.push(`${name}${workspace}${detail}`);
  }
  if (agents.length > MAX_AGENTS_IN_BODY) {
    lines.push(`… (+${agents.length - MAX_AGENTS_IN_BODY} more)`);
  }

  const hint =
    event === 'blocked'
      ? 'Open Herdr Remote to review and respond.'
      : 'Open Herdr Remote to view the result.';
  lines.push(hint);

  return { title, body: lines.join('\n') };
}

function resolveTelegramUrl(target: WebhookTarget): string {
  if (!target.token) return target.url;
  try {
    const parsed = new URL(target.url);
    if (
      parsed.hostname === 'api.telegram.org' &&
      (parsed.pathname === '' || parsed.pathname === '/')
    ) {
      return `https://api.telegram.org/bot${encodeURIComponent(target.token)}/sendMessage`;
    }
  } catch {
    // URL is already validated; keep original string on unexpected parse failure.
  }
  return target.url;
}

/** Build the provider-specific HTTP request for a webhook target. */
export function buildWebhookRequest(
  target: WebhookTarget,
  payload: NotificationPayload,
): WebhookRequest {
  const headers: Record<string, string> = { ...(target.headers || {}) };
  const combinedText = `${payload.title}\n${payload.body}`;

  const addBearerToken = () => {
    if (target.token && !hasHeaderCaseInsensitive(headers, 'authorization')) {
      headers.Authorization = `Bearer ${target.token}`;
    }
  };

  switch (target.format) {
    case 'ntfy': {
      headers['Content-Type'] = 'text/plain; charset=utf-8';
      headers.Title = encodeHeaderTitle(payload.title);
      headers.Priority = payload.event === 'blocked' ? 'high' : 'default';
      headers.Tags = payload.event === 'blocked' ? 'warning,robot' : 'white_check_mark,robot';
      addBearerToken();
      return { url: target.url, headers, body: payload.body };
    }
    case 'bark': {
      headers['Content-Type'] = 'application/json; charset=utf-8';
      addBearerToken();
      return {
        url: target.url,
        headers,
        body: JSON.stringify({
          title: payload.title,
          body: payload.body,
          group: 'herdr-remote',
          level: payload.event === 'blocked' ? 'timeSensitive' : 'active',
        }),
      };
    }
    case 'feishu': {
      headers['Content-Type'] = 'application/json; charset=utf-8';
      addBearerToken();
      return {
        url: target.url,
        headers,
        body: JSON.stringify({
          msg_type: 'text',
          content: { text: combinedText },
        }),
      };
    }
    case 'dingtalk': {
      headers['Content-Type'] = 'application/json; charset=utf-8';
      addBearerToken();
      return {
        url: target.url,
        headers,
        body: JSON.stringify({
          msgtype: 'text',
          text: { content: combinedText },
        }),
      };
    }
    case 'telegram': {
      headers['Content-Type'] = 'application/json; charset=utf-8';
      return {
        url: resolveTelegramUrl(target),
        headers,
        body: JSON.stringify({
          chat_id: target.chatId || '',
          text: combinedText,
        }),
      };
    }
    default: {
      headers['Content-Type'] = 'application/json; charset=utf-8';
      addBearerToken();
      return {
        url: target.url,
        headers,
        body: JSON.stringify({
          event: payload.event,
          hostId: payload.hostId,
          hostname: payload.hostname,
          timestamp: payload.timestamp,
          counts: payload.counts,
          agents: payload.agents,
          title: payload.title,
          body: payload.body,
        }),
      };
    }
  }
}

/**
 * Split a command string into executable + arguments without invoking a shell.
 * Supports single quotes, double quotes, and POSIX backslash escapes.
 */
export function splitCommandLine(command: string): string[] {
  const args: string[] = [];
  let current = '';
  let inToken = false;
  let quote: "'" | '"' | null = null;
  const isWindows = process.platform === 'win32';

  for (let index = 0; index < command.length; index += 1) {
    const ch = command[index];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else current += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else if (ch === '\\' && index + 1 < command.length) {
        const next = command[index + 1];
        if (next === '"' || next === '\\') {
          current += next;
          index += 1;
        } else {
          current += ch;
        }
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }
    if (!isWindows && ch === '\\' && index + 1 < command.length) {
      current += command[index + 1];
      index += 1;
      inToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        args.push(current);
        current = '';
        inToken = false;
      }
      continue;
    }
    current += ch;
    inToken = true;
  }

  if (inToken) args.push(current);
  return args;
}
