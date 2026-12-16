// Relay connectivity, protocol compatibility, P2P capabilities, and terminal
// fidelity (palette + font) diagnostic checks.

import { PROTOCOL_VERSION, type RelayInfoResponse } from 'herdr-remote-relay/protocol';
import type { Config } from '../config.js';
import type { Translate } from '../i18n/index.js';
import { resolveAdminOrigin, runsLocalRelay } from '../relay-urls.js';
import { type DiagnosticCheck, type DoctorDeps, makeCheck, redactUrl } from './redact.js';

interface HealthzResponse {
  ok?: boolean;
  version?: string;
  protocol?: number;
  uptimeSeconds?: number;
}

export async function checkRelayChecks(
  config: Config,
  deps: DoctorDeps,
  timeoutMs: number,
  t: Translate,
): Promise<{
  checks: DiagnosticCheck[];
  info: RelayInfoResponse | null;
  relayHost: string | null;
}> {
  const isLocal = runsLocalRelay(config);
  const origin = resolveAdminOrigin(config);
  const safeOrigin = redactUrl(origin);
  let relayHost: string | null = null;
  try {
    relayHost = new URL(origin).hostname;
  } catch {
    relayHost = null;
  }

  const startedAt = deps.now();
  let health: HealthzResponse | null = null;
  let healthError: string | null = null;
  try {
    health = await deps.fetchJson<HealthzResponse>(`${origin}/healthz`, timeoutMs);
  } catch (error) {
    healthError = (error as Error).message;
  }
  const rttMs = Math.max(0, Math.round(deps.now() - startedAt));

  let info: RelayInfoResponse | null = null;
  let infoError: string | null = null;
  if (health) {
    try {
      info = await deps.fetchJson<RelayInfoResponse>(`${origin}/api/info`, timeoutMs);
    } catch (error) {
      infoError = (error as Error).message;
    }
  }

  const remoteProtocol = info?.protocol ?? health?.protocol ?? null;
  const protocolCompatible = remoteProtocol === null || remoteProtocol === PROTOCOL_VERSION;
  const relayVersion = info?.version ?? health?.version ?? 'unknown';
  const connTitle = t('doctor.check.relayConnectivity.title');
  const connectivityDetails = {
    mode: config.relay.mode,
    local: isLocal,
    url: safeOrigin,
    healthReachable: Boolean(health),
    infoReachable: Boolean(info),
    rttMs: health ? rttMs : null,
    relayVersion: health ? relayVersion : null,
    protocolVersion: remoteProtocol,
    expectedProtocolVersion: PROTOCOL_VERSION,
    protocolCompatible,
    ...(info?.relayMode ? { relayMode: info.relayMode } : {}),
  };

  let connectivityCheck: DiagnosticCheck;
  if (!health) {
    connectivityCheck = makeCheck(
      'relay.connectivity',
      'relay',
      connTitle,
      'fail',
      t('doctor.relay.unreachable', {
        mode: config.relay.mode,
        url: safeOrigin,
        message: healthError || 'unreachable',
      }),
      connectivityDetails,
      isLocal
        ? t('doctor.relay.unreachableLocalFix', { port: config.relay.port })
        : t('doctor.relay.unreachableRemoteFix'),
    );
  } else if (!protocolCompatible) {
    connectivityCheck = makeCheck(
      'relay.connectivity',
      'relay',
      connTitle,
      'fail',
      t('doctor.relay.protocolMismatch', {
        url: safeOrigin,
        remote: String(remoteProtocol),
        expected: PROTOCOL_VERSION,
      }),
      connectivityDetails,
      t('doctor.relay.protocolMismatchFix'),
    );
  } else if (!info) {
    connectivityCheck = makeCheck(
      'relay.connectivity',
      'relay',
      connTitle,
      'warn',
      t('doctor.relay.infoFailed', {
        mode: config.relay.mode,
        url: safeOrigin,
        rttMs,
        message: infoError || 'request failed',
      }),
      connectivityDetails,
      t('doctor.relay.infoFailedFix'),
    );
  } else {
    connectivityCheck = makeCheck(
      'relay.connectivity',
      'relay',
      connTitle,
      'ok',
      t('doctor.relay.ok', {
        mode: config.relay.mode,
        url: safeOrigin,
        version: relayVersion,
        protocol: String(remoteProtocol ?? PROTOCOL_VERSION),
        rttMs,
      }),
      connectivityDetails,
    );
  }

  const p2pTitle = t('doctor.check.relayP2p.title');
  let p2pCheck: DiagnosticCheck;
  if (!info) {
    p2pCheck = makeCheck('relay.p2p', 'relay', p2pTitle, 'warn', t('doctor.relayP2p.skipped'), {
      p2pEnabled: null,
      stunPort: null,
      stunAltPort: null,
      turnEnabled: null,
    });
  } else {
    const p2pDetails = {
      p2pEnabled: Boolean(info.p2pEnabled),
      stunPort: info.stunPort ?? 0,
      stunAltPort: info.stunAltPort ?? 0,
      turnEnabled: Boolean(info.turnEnabled),
      relayMode: info.relayMode,
    };
    if (isLocal || info.relayMode === 'local') {
      p2pCheck = makeCheck(
        'relay.p2p',
        'relay',
        p2pTitle,
        'ok',
        t('doctor.relayP2p.localMode'),
        p2pDetails,
      );
    } else if (info.p2pEnabled) {
      const stunLabel =
        info.stunPort && info.stunPort > 0
          ? info.stunAltPort && info.stunAltPort > 0
            ? `udp:${info.stunPort}/${info.stunAltPort}`
            : `udp:${info.stunPort}`
          : t('common.off');
      const turnLabel = info.turnEnabled ? t('common.on') : t('common.off');
      p2pCheck = makeCheck(
        'relay.p2p',
        'relay',
        p2pTitle,
        'ok',
        t('doctor.relayP2p.enabled', { stun: stunLabel, turn: turnLabel }),
        p2pDetails,
      );
    } else {
      p2pCheck = makeCheck(
        'relay.p2p',
        'relay',
        p2pTitle,
        'warn',
        t('doctor.relayP2p.disabled'),
        p2pDetails,
        t('doctor.relayP2p.disabledFix'),
      );
    }
  }

  return { checks: [connectivityCheck, p2pCheck], info, relayHost };
}

export function checkTerminalChecks(
  deps: DoctorDeps,
  env: NodeJS.ProcessEnv,
  t: Translate,
): DiagnosticCheck[] {
  const { palette, source: paletteSource } = deps.getPalette(env);
  const ansiCount = palette?.ansi ? Object.keys(palette.ansi).length : 0;
  const paletteCheck = palette
    ? makeCheck(
        'terminal.palette',
        'terminal',
        t('doctor.check.palette.title'),
        'ok',
        t('doctor.palette.ok', {
          source: paletteSource,
          fg: palette.foreground ?? t('common.none'),
          bg: palette.background ?? t('common.none'),
          ansiCount,
        }),
        {
          captured: true,
          source: paletteSource,
          foreground: palette.foreground ?? null,
          background: palette.background ?? null,
          cursor: palette.cursor ?? null,
          ansiCount,
        },
      )
    : makeCheck(
        'terminal.palette',
        'terminal',
        t('doctor.check.palette.title'),
        'warn',
        t('doctor.palette.missing'),
        { captured: false, source: 'none', ansiCount: 0 },
        t('doctor.palette.missingFix'),
      );

  const font = deps.loadHostFont(env);
  const fontTitle = t('doctor.check.font.title');
  if (!font) {
    return [
      paletteCheck,
      makeCheck(
        'terminal.font',
        'terminal',
        fontTitle,
        'warn',
        t('doctor.font.missing'),
        { detected: false, family: null, source: null, faceCount: 0, subsetCount: 0 },
        t('doctor.font.missingFix'),
      ),
    ];
  }

  const fontDetails = {
    detected: true,
    family: font.family,
    source: font.source,
    ...(font.sizePx !== undefined ? { sizePx: font.sizePx } : {}),
    faceCount: font.faces.length,
    subsetCount: font.subsets.length,
  };
  const sourceLabel = font.source || t('common.unknown');
  const fontCheck =
    font.faces.length > 0
      ? makeCheck(
          'terminal.font',
          'terminal',
          fontTitle,
          'ok',
          t('doctor.font.ok', {
            family: font.family,
            source: sourceLabel,
            faces: font.faces.length,
            subsets: font.subsets.length,
          }),
          fontDetails,
        )
      : makeCheck(
          'terminal.font',
          'terminal',
          fontTitle,
          'warn',
          t('doctor.font.noFaces', { family: font.family, source: sourceLabel }),
          fontDetails,
          t('doctor.font.noFacesFix'),
        );

  return [paletteCheck, fontCheck];
}
