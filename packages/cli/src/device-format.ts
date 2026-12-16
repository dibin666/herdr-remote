// Formatting paired devices for the CLI and workstation TUI: coarse browser/OS
// summary from User-Agent, relative timestamps, expiry, and error translation.

import type { HostDeviceInfo, HostDevicesResponse } from 'herdr-remote-relay/protocol';

type TranslateFn = (key: string, values?: Record<string, string | number>) => string;

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const FALLBACK_UA_MAX_CHARS = 32;

const PLATFORM_RULES: Array<[RegExp, string]> = [
  [/\biPhone\b/i, 'iPhone'],
  [/\biPad\b/i, 'iPad'],
  [/\biPod\b/i, 'iPod'],
  // Some Android tablets include "Windows" in UA strings, so Android goes first.
  [/\bAndroid\b/i, 'Android'],
  [/\bCrOS\b/i, 'ChromeOS'],
  [/\bWindows NT\b/i, 'Windows'],
  [/\bMac OS X\b|\bMacintosh\b/i, 'macOS'],
  [/\bLinux\b/i, 'Linux'],
];

const BROWSER_RULES: Array<[RegExp, string]> = [
  // Order matters: Chromium browsers also include "Chrome", and iOS browsers include "Safari".
  [/\bEdgA?\/|\bEdge\//i, 'Edge'],
  [/\bOPR\/|\bOpera\//i, 'Opera'],
  [/\bSamsungBrowser\//i, 'Samsung Internet'],
  [/\bFirefox\/|\bFxiOS\//i, 'Firefox'],
  [/\bCriOS\//i, 'Chrome'],
  [/\bChrome\//i, 'Chrome'],
  [/\bSafari\//i, 'Safari'],
];

function matchFirst(rules: Array<[RegExp, string]>, value: string): string | null {
  for (const [pattern, name] of rules) {
    if (pattern.test(value)) return name;
  }
  return null;
}

/** Best-effort short label for a User-Agent string, such as `iPhone · Safari`. */
export function describeUserAgent(userAgent?: string | null): string {
  const raw = typeof userAgent === 'string' ? userAgent.trim() : '';
  if (!raw) return '';

  const platform = matchFirst(PLATFORM_RULES, raw);
  const browser = matchFirst(BROWSER_RULES, raw);

  if (platform && browser) return `${platform} · ${browser}`;
  if (platform) return platform;
  if (browser) return browser;

  return raw.length > FALLBACK_UA_MAX_CHARS ? `${raw.slice(0, FALLBACK_UA_MAX_CHARS)}…` : raw;
}

export function deviceLabel(device: Pick<HostDeviceInfo, 'userAgent'>, t: TranslateFn): string {
  return describeUserAgent(device.userAgent) || t('devices.unknownClient');
}

export function formatDeviceStatus(
  device: Pick<HostDeviceInfo, 'online' | 'activeWindows'>,
  t: TranslateFn,
): string {
  if (!device.online) return t('devices.offline');
  if (device.activeWindows > 1) {
    return t('devices.onlineWindows', { count: device.activeWindows });
  }
  return t('devices.online');
}

export function formatRelativePast(
  isoValue: string | undefined,
  t: TranslateFn,
  now = Date.now(),
): string {
  if (!isoValue) return '—';
  const at = Date.parse(isoValue);
  if (Number.isNaN(at)) return '—';
  const elapsedMs = Math.max(0, now - at);
  if (elapsedMs < MINUTE_MS) return t('devices.relJustNow');
  if (elapsedMs < HOUR_MS) {
    return t('devices.relMinutesAgo', { count: Math.floor(elapsedMs / MINUTE_MS) });
  }
  if (elapsedMs < DAY_MS) {
    return t('devices.relHoursAgo', { count: Math.floor(elapsedMs / HOUR_MS) });
  }
  return t('devices.relDaysAgo', { count: Math.floor(elapsedMs / DAY_MS) });
}

export function formatExpiry(
  expiresAtMs: number | undefined,
  t: TranslateFn,
  now = Date.now(),
): string {
  if (typeof expiresAtMs !== 'number' || !Number.isFinite(expiresAtMs)) return '—';
  const remainingMs = expiresAtMs - now;
  if (remainingMs <= 0) return t('devices.expired');
  if (remainingMs < HOUR_MS) {
    return t('devices.expiresMinutes', { count: Math.max(1, Math.ceil(remainingMs / MINUTE_MS)) });
  }
  if (remainingMs < 2 * DAY_MS) {
    return t('devices.expiresHours', { count: Math.max(1, Math.ceil(remainingMs / HOUR_MS)) });
  }
  return t('devices.expiresDays', { count: Math.max(1, Math.ceil(remainingMs / DAY_MS)) });
}

/** Human-readable multi-line listing for `herdr-remote devices [list]`. */
export function describeDevices(
  response: HostDevicesResponse,
  t: TranslateFn,
  now = Date.now(),
): string {
  if (response.devices.length === 0) return t('devices.empty');
  const lines: string[] = [
    t('devices.listHeader', { hostId: response.hostId, count: response.devices.length }),
  ];
  for (const device of response.devices) {
    const marker = device.online ? '●' : '○';
    const status = formatDeviceStatus(device, t);
    const label = deviceLabel(device, t);
    const ip = device.lastIp || '—';
    const lastSeen = formatRelativePast(device.lastSeenAt, t, now);
    const expires = formatExpiry(device.expiresAt, t, now);
    lines.push(`${marker} ${status}  ${device.deviceId}  ${label}`);
    lines.push(
      `  ${t('devices.ip')}: ${ip}  ${t('devices.lastSeen')}: ${lastSeen}  ${t('devices.expires')}: ${expires}`,
    );
  }
  return lines.join('\n');
}

/** Translate relay HTTP/network errors from `/api/host/devices*` into clear copy. */
export function formatDeviceError(error: unknown, t: TranslateFn): string {
  const err = error as Error & { statusCode?: number; body?: { code?: unknown } };
  const code = typeof err?.body?.code === 'string' ? err.body.code : '';
  if (code === 'device_not_found') return t('devices.errorNotFound');
  if (code === 'host_auth_required') return t('devices.errorUnenrolled');
  if (code === 'rate_limited') return t('devices.errorRateLimited');
  if (code === 'not_found' && err.statusCode === 404) return t('devices.errorUnsupported');
  const message = err instanceof Error ? err.message : String(error);
  return t('devices.errorFailed', { message });
}
