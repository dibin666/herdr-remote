// Shows whether the active session is direct (WebRTC), negotiating direct
// connect in the background, relayed through the server, or local.

import type React from 'react';
import type { P2pCandidateType, P2pFallbackReason, P2pNatType, P2pScope } from '@protocol/p2p';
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

export function formatNatType(nat: P2pNatType, t: Translate): string {
  switch (nat) {
    case 'open':
      return t('transport.natOpen');
    case 'full_cone':
      return t('transport.natFullCone');
    case 'address_restricted':
      return t('transport.natAddressRestricted');
    case 'port_restricted':
      return t('transport.natPortRestricted');
    case 'symmetric_sequential':
      return t('transport.natSymmetricSequential');
    case 'symmetric_random':
      return t('transport.natSymmetricRandom');
    case 'udp_blocked':
      return t('transport.natUdpBlocked');
    case 'unknown':
      return t('transport.natUnknown');
  }
}

function formatScope(scope: P2pScope, t: Translate): string {
  switch (scope) {
    case 'lan':
      return t('transport.scopeLan');
    case 'vpn':
      return t('transport.scopeVpn');
    case 'ipv6':
      return t('transport.scopeIpv6');
    case 'upnp':
      return t('transport.scopeUpnp');
    case 'stun':
      return t('transport.scopeStun');
    case 'tcp':
      return t('transport.scopeTcp');
    case 'turn':
      return t('transport.scopeTurn');
    case 'custom':
      return t('transport.scopeCustom');
  }
}

function formatCandidateType(candidateType: P2pCandidateType, t: Translate): string {
  switch (candidateType) {
    case 'host':
      return t('transport.candidateHost');
    case 'srflx':
      return t('transport.candidateSrflx');
    case 'prflx':
      return t('transport.candidatePrflx');
    case 'relay':
      return t('transport.candidateRelay');
  }
}

function formatHostNat(details: P2pTransportDetails, t: Translate): string | null {
  if (!details.hostNatType || details.hostNatType === 'unknown') return null;
  return t('transport.hostNat', { nat: formatNatType(details.hostNatType, t) });
}

function formatBrowserNat(details: P2pTransportDetails, t: Translate): string | null {
  if (!details.browserNatType || details.browserNatType === 'unknown') return null;
  return t('transport.browserNat', { nat: formatNatType(details.browserNatType, t) });
}

function formatDirectMeta(details: P2pTransportDetails, t: Translate): string {
  const parts: string[] = [];
  if (details.protocol) parts.push(details.protocol.toUpperCase());
  if (details.ipFamily) parts.push(details.ipFamily === 'ipv6' ? 'IPv6' : 'IPv4');
  if (details.scope && !(details.scope === 'ipv6' && details.ipFamily === 'ipv6')) {
    parts.push(formatScope(details.scope, t));
  }
  if (details.candidateType) {
    parts.push(formatCandidateType(details.candidateType, t));
  }
  const hostNat = formatHostNat(details, t);
  if (hostNat) parts.push(hostNat);
  return parts.join(' · ');
}

function describeFallbackReason(
  reason: P2pFallbackReason | undefined,
  t: Translate,
): string | null {
  switch (reason) {
    case 'webrtc_unsupported':
      return t('transport.reasonUnsupported');
    case 'webrtc_blocked':
      return t('transport.reasonBlocked');
    case 'dual_random_symmetric':
      return t('transport.reasonDualSymmetric');
    case 'udp_blocked':
      return t('transport.reasonUdpBlocked');
    case 'stun_unreachable':
      return t('transport.reasonStunUnreachable');
    case 'ice_failed':
      return t('transport.reasonIceFailed');
    case 'timeout':
      return t('transport.reasonTimeout');
    case 'disconnected':
      return t('transport.reasonDisconnected');
    case 'p2p_disabled':
      return t('transport.reasonDisabled');
    case 'host_unavailable':
      return t('transport.reasonHostUnavailable');
    case 'cutover_failed':
      return t('transport.reasonCutoverFailed');
    default:
      return null;
  }
}

export function describeTransport(
  mode: TransportMode,
  details: P2pTransportDetails,
  t: Translate,
  canRetry = false,
): TransportPresentation {
  if (mode === 'direct') {
    const meta = formatDirectMeta(details, t);
    return {
      label: t('transport.direct'),
      compactLabel: t('transport.directCompact'),
      title: meta ? t('transport.directTitle', { meta }) : t('transport.directTitlePlain'),
      meta,
      toneClass: 'text-tui-ok',
      badgeTone: 'ok',
    };
  }
  if (mode === 'negotiating' || mode === 'connecting') {
    const hostNat = formatHostNat(details, t);
    const baseTitle = t('transport.connectingTitle');
    return {
      label: t('transport.connecting'),
      compactLabel: t('transport.connectingCompact'),
      title: hostNat ? `${baseTitle} (${hostNat})` : baseTitle,
      meta: hostNat ?? '',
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
  const hostNat = formatHostNat(details, t);
  const browserNat = formatBrowserNat(details, t);
  const relayMeta = [reasonText, hostNat, browserNat].filter(Boolean).join(' · ');
  const baseTitle = canRetry ? t('transport.relayRetryTitle') : t('transport.relayTitle');
  const title = relayMeta ? `${baseTitle} (${relayMeta})` : baseTitle;
  return {
    label: t('transport.relay'),
    compactLabel: t('transport.relayCompact'),
    title,
    meta: relayMeta,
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
