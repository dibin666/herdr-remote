// Shows whether the active session is peer-to-peer direct (hole-punched),
// negotiating P2P, relayed through the server, or connected to a local service.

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
  if (details.candidateType === 'host') parts.push(t('transport.candidateHost'));
  else if (details.candidateType === 'srflx') parts.push(t('transport.candidateSrflx'));
  else if (details.candidateType === 'prflx') parts.push(t('transport.candidatePrflx'));
  else if (details.candidateType === 'relay') parts.push(t('transport.candidateRelay'));
  return parts.join(' · ');
}

export function describeTransport(
  mode: TransportMode,
  details: P2pTransportDetails,
  t: Translate,
  canRetry = false,
): TransportPresentation {
  const meta = formatTransportMeta(details, t);
  if (mode === 'direct') {
    if (details.candidateType === 'relay') {
      return {
        label: t('transport.turn'),
        compactLabel: t('transport.turnCompact'),
        title: t('transport.turnTitle', { meta: meta || 'TURN' }),
        meta,
        toneClass: 'text-tui-warn',
        badgeTone: 'warn',
      };
    }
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
  return {
    label: t('transport.relay'),
    compactLabel: t('transport.relayCompact'),
    title: canRetry ? t('transport.relayRetryTitle') : t('transport.relayTitle'),
    meta: '',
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
