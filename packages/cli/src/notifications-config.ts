// Workstation-side notification configuration: schema, defaults, and strict validation.

export const NOTIFICATION_EVENTS = ['blocked', 'done'] as const;
export type NotificationEvent = (typeof NOTIFICATION_EVENTS)[number];

export const WEBHOOK_FORMATS = [
  'generic',
  'ntfy',
  'bark',
  'feishu',
  'dingtalk',
  'telegram',
] as const;
export type WebhookFormat = (typeof WEBHOOK_FORMATS)[number];

export const MAX_WEBHOOK_TARGETS = 8;
export const DEFAULT_COOLDOWN_MS = 15_000;
export const MIN_COOLDOWN_MS = 1_000;
export const MAX_COOLDOWN_MS = 3_600_000;
const MAX_WEBHOOK_URL_LENGTH = 2_048;
const MAX_WEBHOOK_NAME_LENGTH = 64;
const MAX_WEBHOOK_ID_LENGTH = 64;
const MAX_WEBHOOK_TOKEN_LENGTH = 512;
const MAX_WEBHOOK_CHAT_ID_LENGTH = 128;
const MAX_WEBHOOK_HEADERS = 16;
const MAX_HEADER_NAME_LENGTH = 64;
const MAX_HEADER_VALUE_LENGTH = 1_024;
const MAX_COMMAND_LENGTH = 1_024;

// RFC 7230 token characters allowed in HTTP header field names.
const HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001F\u007F]/;

// Hop-by-hop, framing, and sensitive ambient headers that user configs must not spoof.
const FORBIDDEN_HEADER_NAMES = new Set([
  'host',
  'content-length',
  'transfer-encoding',
  'connection',
  'keep-alive',
  'upgrade',
  'te',
  'trailer',
  'proxy-authorization',
  'proxy-connection',
  'cookie',
  'set-cookie',
  'origin',
  'referer',
]);

export interface WebhookTarget {
  id: string;
  name: string;
  enabled: boolean;
  format: WebhookFormat;
  url: string;
  token?: string;
  chatId?: string;
  headers?: Record<string, string>;
}

export interface NotificationsConfig {
  enabled: boolean;
  events: NotificationEvent[];
  cooldownMs: number;
  onlyWhenNoClient: boolean;
  webhooks: WebhookTarget[];
  command?: string;
}

export const DEFAULT_NOTIFICATIONS_CONFIG: NotificationsConfig = {
  enabled: false,
  events: ['blocked', 'done'],
  cooldownMs: DEFAULT_COOLDOWN_MS,
  onlyWhenNoClient: false,
  webhooks: [],
};

function isOneOf<T extends string>(list: readonly T[], value: unknown): value is T {
  return (list as readonly unknown[]).includes(value);
}

function cleanSingleLine(value: unknown, maxLength: number): string {
  if (typeof value !== 'string') return '';
  const cleaned = value.replace(/[\u0000-\u001F\u007F]/g, ' ').trim();
  return cleaned.length > maxLength ? cleaned.slice(0, maxLength) : cleaned;
}

/** Validate a webhook URL strictly: http/https only, bounded length, no control chars. */
export function validateWebhookUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_WEBHOOK_URL_LENGTH) return null;
  if (CONTROL_CHAR_PATTERN.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (!parsed.hostname) return null;
    return trimmed;
  } catch {
    return null;
  }
}

/** Keep only well-formed, safe HTTP headers with no CRLF or framing overrides. */
function validateWebhookHeaders(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const result: Record<string, string> = {};
  let count = 0;
  for (const [rawKey, rawValue] of Object.entries(raw as Record<string, unknown>)) {
    if (count >= MAX_WEBHOOK_HEADERS) break;
    const key = rawKey.trim();
    if (
      !key ||
      key.length > MAX_HEADER_NAME_LENGTH ||
      !HEADER_NAME_PATTERN.test(key) ||
      FORBIDDEN_HEADER_NAMES.has(key.toLowerCase())
    ) {
      continue;
    }
    if (typeof rawValue !== 'string') continue;
    const value = rawValue.trim();
    if (value.length > MAX_HEADER_VALUE_LENGTH || CONTROL_CHAR_PATTERN.test(value)) {
      continue;
    }
    result[key] = value;
    count += 1;
  }
  return count > 0 ? result : undefined;
}

/** Clamp cooldown into [1_000, 3_600_000], falling back to 15_000 on non-numeric input. */
function validateCooldownMs(raw: unknown): number {
  const numeric =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'string' && raw.trim().length > 0
        ? Number(raw)
        : Number.NaN;
  if (!Number.isFinite(numeric)) return DEFAULT_COOLDOWN_MS;
  return Math.min(MAX_COOLDOWN_MS, Math.max(MIN_COOLDOWN_MS, Math.round(numeric)));
}

/** Validate an optional command hook string: bounded, single-line, no control chars. */
export function validateCommandHook(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_COMMAND_LENGTH) return undefined;
  if (CONTROL_CHAR_PATTERN.test(trimmed)) return undefined;
  return trimmed;
}

function validateEvents(raw: unknown): NotificationEvent[] {
  if (!Array.isArray(raw)) return [...DEFAULT_NOTIFICATIONS_CONFIG.events];
  if (raw.length === 0) return [];
  const seen = new Set<NotificationEvent>();
  for (const entry of raw) {
    if (isOneOf(NOTIFICATION_EVENTS, entry)) seen.add(entry);
  }
  // An array containing only unrecognised event names falls back to defaults.
  return seen.size > 0 ? [...seen] : [...DEFAULT_NOTIFICATIONS_CONFIG.events];
}

function validateWebhookTarget(
  raw: unknown,
  index: number,
  usedIds: Set<string>,
): WebhookTarget | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const entry = raw as Record<string, unknown>;
  const url = validateWebhookUrl(entry.url);
  if (!url) return null;

  const format: WebhookFormat = isOneOf(WEBHOOK_FORMATS, entry.format) ? entry.format : 'generic';
  let id = cleanSingleLine(entry.id, MAX_WEBHOOK_ID_LENGTH) || `webhook-${index + 1}`;
  if (usedIds.has(id)) {
    let suffix = 2;
    while (usedIds.has(`${id}-${suffix}`)) suffix += 1;
    id = `${id}-${suffix}`;
  }
  usedIds.add(id);

  let defaultHost: string = format;
  try {
    defaultHost = new URL(url).hostname || format;
  } catch {
    // URL was already parsed above; fallback keeps naming resilient.
  }
  const name = cleanSingleLine(entry.name, MAX_WEBHOOK_NAME_LENGTH) || `${format} (${defaultHost})`;
  const enabled = entry.enabled === undefined ? true : entry.enabled === true;

  const target: WebhookTarget = { id, name, enabled, format, url };

  if (typeof entry.token === 'string') {
    const token = entry.token.trim();
    if (token && token.length <= MAX_WEBHOOK_TOKEN_LENGTH && !CONTROL_CHAR_PATTERN.test(token)) {
      target.token = token;
    }
  }

  const rawChatId =
    typeof entry.chatId === 'number' && Number.isFinite(entry.chatId)
      ? String(entry.chatId)
      : entry.chatId;
  if (typeof rawChatId === 'string') {
    const chatId = rawChatId.trim();
    if (
      chatId &&
      chatId.length <= MAX_WEBHOOK_CHAT_ID_LENGTH &&
      !CONTROL_CHAR_PATTERN.test(chatId)
    ) {
      target.chatId = chatId;
    }
  }

  const headers = validateWebhookHeaders(entry.headers);
  if (headers) target.headers = headers;

  return target;
}

/** Validate and normalize the `notifications` section of Config. */
export function validateNotificationsConfig(raw: unknown): NotificationsConfig {
  const source =
    raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};

  const webhooks: WebhookTarget[] = [];
  if (Array.isArray(source.webhooks)) {
    const usedIds = new Set<string>();
    for (let index = 0; index < source.webhooks.length; index += 1) {
      if (webhooks.length >= MAX_WEBHOOK_TARGETS) break;
      const target = validateWebhookTarget(source.webhooks[index], index, usedIds);
      if (target) webhooks.push(target);
    }
  }

  const config: NotificationsConfig = {
    enabled: source.enabled === true,
    events: validateEvents(source.events),
    cooldownMs: validateCooldownMs(source.cooldownMs),
    onlyWhenNoClient: source.onlyWhenNoClient === true,
    webhooks,
  };

  const command = validateCommandHook(source.command);
  if (command) config.command = command;

  return config;
}

/** True when at least one enabled webhook or command hook is configured. */
export function hasNotificationTargets(config: NotificationsConfig | undefined): boolean {
  if (!config) return false;
  const hasWebhook = Array.isArray(config.webhooks) && config.webhooks.some((t) => t.enabled);
  const hasCommand = typeof config.command === 'string' && config.command.trim().length > 0;
  return hasWebhook || hasCommand;
}

/** True when notifications are turned on, subscribed to an event, and have an active target. */
export function hasActiveNotifications(config: NotificationsConfig | undefined): boolean {
  if (!config?.enabled) return false;
  if (!Array.isArray(config.events) || config.events.length === 0) return false;
  return hasNotificationTargets(config);
}
