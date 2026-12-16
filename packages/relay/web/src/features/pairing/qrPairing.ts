import { WS_CLIENT_PATH } from '@protocol/messages';

const PAIR_CODE_RE = /^[A-Z0-9]{4,12}$/;
const BARE_PAIR_CODE_RE = /^[A-Z0-9]{6}$/i;
const MAX_QR_PAYLOAD_LENGTH = 2048;

export interface ParsedPairingQr {
  pairCode: string;
  /**
   * Relay WebSocket endpoint extracted from the QR when it targets a different
   * relay origin or base path than the current page. Callers must show this to
   * the user for explicit confirmation rather than silently connecting.
   */
  suggestedWsUrl?: string;
}

function normalizeWsEndpoint(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    if (
      parsed.protocol !== 'http:' &&
      parsed.protocol !== 'https:' &&
      parsed.protocol !== 'ws:' &&
      parsed.protocol !== 'wss:'
    ) {
      return null;
    }
    const wsProtocol = parsed.protocol === 'https:' || parsed.protocol === 'wss:' ? 'wss:' : 'ws:';
    const trimmedPath = parsed.pathname.replace(/\/+$/, '');
    const wsPath = trimmedPath.endsWith(WS_CLIENT_PATH)
      ? trimmedPath
      : `${trimmedPath}${WS_CLIENT_PATH}`;
    return `${wsProtocol}//${parsed.host}${wsPath}`;
  } catch {
    return null;
  }
}

function defaultWsEndpointForOrigin(origin: string): string | null {
  return normalizeWsEndpoint(origin);
}

/**
 * Parses a scanned QR payload into a pairing code and an optional foreign relay
 * WebSocket URL. Device tokens (`?token=`) are deliberately ignored so a QR
 * code can never swap in someone else's credentials.
 */
export function parsePairingQrPayload(raw: string, currentOrigin?: string): ParsedPairingQr | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_QR_PAYLOAD_LENGTH) return null;

  if (BARE_PAIR_CODE_RE.test(trimmed)) {
    return { pairCode: trimmed.toUpperCase() };
  }

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }

  if (
    url.protocol !== 'http:' &&
    url.protocol !== 'https:' &&
    url.protocol !== 'ws:' &&
    url.protocol !== 'wss:'
  ) {
    return null;
  }

  const pairCode = (url.searchParams.get('pairCode') || '').trim().toUpperCase();
  if (!PAIR_CODE_RE.test(pairCode)) return null;

  const explicitWsParam = (
    url.searchParams.get('wsUrl') ||
    url.searchParams.get('ws') ||
    ''
  ).trim();
  const explicitWs = explicitWsParam ? normalizeWsEndpoint(explicitWsParam) : null;
  const originWs = normalizeWsEndpoint(`${url.origin}${url.pathname}`);
  const candidateWs = explicitWs ?? originWs;

  const pageOrigin =
    currentOrigin ??
    (typeof window !== 'undefined' && window.location?.origin ? window.location.origin : '');
  const currentDefaultWs = pageOrigin ? defaultWsEndpointForOrigin(pageOrigin) : null;

  if (
    candidateWs &&
    currentDefaultWs &&
    candidateWs.toLowerCase() === currentDefaultWs.toLowerCase()
  ) {
    return { pairCode };
  }

  return candidateWs ? { pairCode, suggestedWsUrl: candidateWs } : { pairCode };
}
