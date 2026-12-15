// Shows whether the active session is direct (WebTransport QUIC),
// negotiating direct connect, relayed through the server, or local.

import type React from 'react';
import type { P2pTransportDetails, TransportMode } from '@/connection/types';
import { useConnection, useSettings } from '@/context/TerminalContext';
import type { Translate } from '@/shared/i18n';
import { cn } from '@/shared/lib/cn';

export interface TransportPresentation {
  label: string;
  compactLabel: string;
  title: string;
  meta: string;
  toneClass: string;
  badgeTone: 'ok' | 'warn' | 'muted';
}

function formatTransportMeta(details: P2pTransportDetails, t: Translate): string {
  const parts: string[] = [];
  if (details.protocol) parts.push(details.protocol.toUpperCase());
  if (details.ipVersion) parts.push(details.ipVersion === 'ipv6' ? 'IPv6' : 'IPv4');
  if (details.endpointScope === 'lan') parts.push(t('transport.scopeLan'));
  else if (details.endpointScope === 'vpn') parts.push(t('transport.scopeVpn'));
  else if (details.endpointScope === 'ipv6') parts.push(t('transport.scopeIpv6'));
  else if (details.endpointScope === 'upnp') parts.push(t('transport.scopeUpnp'));
  else if (details.endpointScope === 'stun') parts.push(t('transport.scopeStun'));
  else if (details.endpointScope === 'custom') parts.push(t('transport.scopeCustom'));
  return parts.join(' · ');
}

function describeFallbackReason(reason: string | undefined, t: Translate): string | null {
  if (!reason) return null;
  if (reason === 'webtransport_unsupported') return t('transport.reasonUnsupported');
  if (reason === 'timeout' || reason === 'priority_timeout' || reason === 'connect_failed') {
    return t('transport.reasonUnreachable');
  }
  if (reason === 'no_endpoints') return t('transport.reasonNoEndpoints');
  return null;
}

export function describeTransport(
  mode: TransportMode,
  details: P2pTransportDetails,
  t: Translate,
  canRetry = false,
): TransportPresentation {
  const meta = formatTransportMeta(details, t);
  if (mode === 'direct') {
    return {
      label: t('transport.direct'),
      compactLabel: t('transport.directCompact'),
      title: meta ? t('transport.directTitle', { meta }) : t('transport.directTitlePlain'),
      meta,
      toneClass: 'text-tui-ok',
      badgeTone: 'ok',
    };
  }
  if (mode === 'connecting') {
    return {
      label: t('transport.connecting'),
      compactLabel: t('transport.connectingCompact'),
      title: t('transport.connectingTitle'),
      meta: '',
      toneClass: 'text-tui-muted',
      badgeTone: 'muted',
    };
  }
  if (mode === 'local') {
    return {
      label: t('transport.local'),
      compactLabel: t('transport.localCompact'),
      title: t('transport.localTitle'),
      meta: '',
      toneClass: 'text-tui-muted',
      badgeTone: 'ok',
    };
  }
  const reasonText = describeFallbackReason(details.fallbackReason, t);
  const baseTitle = canRetry ? t('transport.relayRetryTitle') : t('transport.relayTitle');
  const title = reasonText ? `${baseTitle} (${reasonText})` : baseTitle;
  return {
    label: t('transport.relay'),
    compactLabel: t('transport.relayCompact'),
    title,
    meta: reasonText ?? '',
    toneClass: 'text-tui-warn',
    badgeTone: 'warn',
  };
}

interface TransportBadgeProps {
  compact?: boolean;
  className?: string;
}

export const TransportBadge: React.FC<TransportBadgeProps> = ({ compact = false, className }) => {
  const { t } = useSettings();
  const { connectionState, transportMode, transportDetails, p2pSupported, retryP2p } =
    useConnection();
  if (connectionState !== 'connected') return null;

  const canRetry = transportMode === 'relay' && p2pSupported;
  const info = describeTransport(transportMode, transportDetails, t, canRetry);
  const text = compact ? info.compactLabel : info.label;

  if (canRetry) {
    return (
      <button
        type="button"
        data-testid="transport-mode-badge"
        data-transport-mode={transportMode}
        onClick={retryP2p}
        title={info.title}
        aria-label={info.title}
        className={cn(
          'tui-focusable inline-flex items-center gap-1 whitespace-nowrap font-bold hover:underline',
          info.toneClass,
          className,
        )}
      >
        <span>{text}</span>
      </button>
    );
  }

  return (
    <span
      data-testid="transport-mode-badge"
      data-transport-mode={transportMode}
      title={info.title}
      className={cn(
        'inline-flex items-center gap-1 whitespace-nowrap font-bold',
        info.toneClass,
        className,
      )}
    >
      <span>{text}</span>
    </span>
  );
};
