// SSRF-safe Web Push endpoint validation and outbound HTTP/HTTPS delivery.
//
// Rejects non-HTTPS URLs, local hostnames, private/loopback/link-local/reserved
// IP literals at subscribe time, and validates every DNS-resolved IP again
// right before opening the outbound TCP socket (never following redirects).

import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { classifyNonPublicIp, normalizeIpAddress } from './ip-address.js';

const MAX_ENDPOINT_LENGTH = 2_048;

export interface PushDeliveryRequest {
  endpoint: string;
  headers: Record<string, string>;
  body: Buffer;
  timeoutMs: number;
}

export interface PushDeliveryResponse {
  statusCode: number;
}

export type PushRequestSender = (request: PushDeliveryRequest) => Promise<PushDeliveryResponse>;

export type EndpointValidationResult = { ok: true; url: URL } | { ok: false; reason: string };

/** Validate a Web Push endpoint URL, enforcing HTTPS and blocking SSRF IP targets. */
export function validatePushEndpoint(
  endpoint: unknown,
  options?: { allowPrivateForTest?: boolean },
): EndpointValidationResult {
  if (typeof endpoint !== 'string') return { ok: false, reason: 'endpoint must be a string' };
  const trimmed = endpoint.trim();
  if (!trimmed || trimmed.length > MAX_ENDPOINT_LENGTH) {
    return { ok: false, reason: 'endpoint is empty or too long' };
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return { ok: false, reason: 'endpoint is not a valid URL' };
  }
  const allowPrivate = Boolean(options?.allowPrivateForTest);
  if (url.protocol !== 'https:' && !(allowPrivate && url.protocol === 'http:')) {
    return { ok: false, reason: 'endpoint must use HTTPS' };
  }
  if (url.username || url.password) {
    return { ok: false, reason: 'endpoint must not contain credentials' };
  }
  const rawHost = url.hostname.toLowerCase();
  const bareHost =
    rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost;
  const cleanHost = bareHost.replace(/\.+$/, '');
  if (!cleanHost) return { ok: false, reason: 'endpoint hostname is empty' };

  if (!allowPrivate) {
    if (bareHost.includes('%')) {
      return { ok: false, reason: 'blocked_ssrf:zone_id' };
    }
    if (
      cleanHost === 'localhost' ||
      cleanHost.endsWith('.localhost') ||
      cleanHost.endsWith('.local') ||
      cleanHost.endsWith('.internal')
    ) {
      return { ok: false, reason: 'blocked_ssrf:local_hostname' };
    }
    const normalized = normalizeIpAddress(bareHost, { allowZoneId: false });
    if (normalized) {
      const rejection = classifyNonPublicIp(normalized.address);
      if (rejection) return { ok: false, reason: `blocked_ssrf:${rejection}` };
    }
  }
  return { ok: true, url };
}

function ssrfSafeLookup(
  hostname: string,
  options: dns.LookupOptions,
  callback: (
    err: NodeJS.ErrnoException | null,
    address: string | dns.LookupAddress[],
    family?: number,
  ) => void,
): void {
  dns.lookup(hostname, { all: true, verbatim: true }, (err, addresses) => {
    if (err) {
      callback(err, '');
      return;
    }
    if (!addresses || addresses.length === 0) {
      callback(new Error('DNS lookup returned no addresses'), '');
      return;
    }
    for (const entry of addresses) {
      const rejection = classifyNonPublicIp(entry.address);
      if (rejection) {
        const blockedError = Object.assign(
          new Error(`Push endpoint resolved to non-public IP (${rejection})`),
          { code: 'ERR_SSRF_BLOCKED' },
        );
        callback(blockedError, '');
        return;
      }
    }
    if (options.all) {
      callback(null, addresses);
    } else {
      callback(null, addresses[0].address, addresses[0].family);
    }
  });
}

/** POST an encrypted Web Push payload without following redirects, blocking non-public IPs. */
export function sendHttpPushRequest(
  request: PushDeliveryRequest,
  allowPrivateForTest: boolean,
): Promise<PushDeliveryResponse> {
  const checked = validatePushEndpoint(request.endpoint, { allowPrivateForTest });
  if (!checked.ok) {
    return Promise.reject(new Error(checked.reason));
  }
  const url = checked.url;
  return new Promise((resolve, reject) => {
    const transport = url.protocol === 'http:' ? http : https;
    const req = transport.request(
      url,
      {
        method: 'POST',
        headers: {
          ...request.headers,
          'Content-Length': String(request.body.length),
        },
        timeout: request.timeoutMs,
        ...(allowPrivateForTest ? {} : { lookup: ssrfSafeLookup }),
      },
      (res) => {
        // Drain response so the socket can close cleanly; we only need the status code.
        res.resume();
        res.on('end', () => resolve({ statusCode: res.statusCode ?? 0 }));
      },
    );
    req.on('timeout', () => {
      req.destroy(new Error('Web Push request timed out'));
    });
    req.on('error', reject);
    req.end(request.body);
  });
}
