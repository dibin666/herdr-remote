// What `/api/status` and `/api/admin/status` report: the relay's metrics plus
// the hosts, windows and PTYs it can see, scoped to one tenant when asked.

import { countActiveUsers } from '../metrics.js';
import type {
  AdminStatusResponse,
  HostAgentStatusSummary,
  HostInfo,
  PtyInfo,
} from '../protocol/http.js';
import type { AgentStatus, ServerAgentStatusMessage } from '../protocol/status.js';
import { isTurnConfigured } from './p2p-strategy.js';
import type { RelayClient, RelayContext } from './types.js';

const AGENT_STATUS_KEYS: readonly AgentStatus[] = ['blocked', 'done', 'working', 'idle', 'unknown'];

function summarizeHostAgentStatus(
  status: ServerAgentStatusMessage | null,
): HostAgentStatusSummary | null {
  if (!status) return null;
  const counts: Partial<Record<AgentStatus, number>> = {};
  for (const key of AGENT_STATUS_KEYS) {
    const value = status.counts?.[key];
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
      counts[key] = Math.min(9999, Math.trunc(value));
    }
  }
  return {
    counts,
    total: Number.isFinite(status.total) ? Math.max(0, Math.trunc(status.total)) : 0,
  };
}

export interface StatusOptions {
  /** Advance the throughput sample; off for reads that must not skew the rates. */
  sample?: boolean;
  /** Include the paired-device roster, which only the relay operator may see. */
  includeDevices?: boolean;
  /** Report only this workstation and its windows. */
  scopeHostId?: string | null;
}

export function statusSnapshot(
  relay: RelayContext,
  { sample = true, includeDevices = false, scopeHostId = null }: StatusOptions = {},
): AdminStatusResponse {
  const scopedClients = scopeHostId
    ? [...relay.clients.values()].filter((client) => client.hostId === scopeHostId)
    : [...relay.clients.values()];
  const scopedHosts = scopeHostId
    ? [...relay.hosts.values()].filter((host) => host.id === scopeHostId)
    : [...relay.hosts.values()];
  const clients = scopedClients.map((client) => {
    const host = relay.hosts.get(client.hostId);
    const details = client.p2pDetails;
    const hostNatType = details?.hostNatType ?? host?.p2pStatus?.natType;
    return {
      id: client.id,
      role: client.role,
      ...(scopeHostId ? {} : { hostId: client.hostId }),
      ...(includeDevices ? { deviceId: client.deviceId } : {}),
      userAgent: client.userAgent,
      connectedAt: client.connectedAt,
      lastPingAt: client.lastPingAt,
      bytesReceived: client.bytesReceived,
      bytesSent: client.bytesSent,
      ip: client.ip,
      transportMode: client.transportMode,
      ...(details?.scope ? { p2pScope: details.scope } : {}),
      ...(details?.protocol ? { p2pProtocol: details.protocol } : {}),
      ...(details?.ipFamily ? { p2pIpFamily: details.ipFamily } : {}),
      ...(details?.candidateType ? { p2pCandidateType: details.candidateType } : {}),
      ...(details?.strategy ? { p2pStrategy: details.strategy } : {}),
      ...(hostNatType ? { p2pHostNatType: hostNatType } : {}),
      ...(details?.browserNatType ? { p2pBrowserNatType: details.browserNatType } : {}),
      ...(details?.fallbackReason ? { p2pFallbackReason: details.fallbackReason } : {}),
      ...(details?.fatal !== undefined ? { p2pFatal: details.fatal } : {}),
      ...(details?.rttMs !== undefined ? { p2pRttMs: details.rttMs } : {}),
    };
  });
  // The roster is read once and used twice: the operator response carries it
  // whole, and every response carries the per-host tally derived from it. A
  // public caller learns how many devices a workstation has paired, never
  // which ones.
  const pairedDevices = relay.auth.listDevices();
  const pairedPerHost = new Map<string, number>();
  for (const device of pairedDevices) {
    pairedPerHost.set(device.hostId, (pairedPerHost.get(device.hostId) || 0) + 1);
  }
  const hosts: HostInfo[] = scopedHosts.map((host) => ({
    id: host.id,
    hostname: host.hostname,
    platform: host.platform,
    arch: host.arch,
    status: host.reconnecting ? 'reconnecting' : host.clients.size ? 'busy' : 'online',
    connectedAt: host.connectedAt,
    activePtyCount: host.ptys.length,
    // Distinct devices attached to this workstation, not open sockets: a
    // phone with two tabs open is one device on the operator's board.
    connectedDeviceCount: countActiveUsers(
      [...host.clients]
        .map((id) => relay.clients.get(id))
        .filter((client): client is RelayClient => Boolean(client)),
    ),
    pairedDeviceCount: pairedPerHost.get(host.id) || 0,
    // A connector too old to name itself in its hello may still have said
    // which release it runs when it checked npm.
    version: host.version ?? host.updateStatus?.current ?? null,
    latestVersion: host.updateStatus?.updateAvailable ? host.updateStatus.latest : null,
    ...(host.agentStatus ? { agentStatus: summarizeHostAgentStatus(host.agentStatus) } : {}),
    ...(host.p2pStatus
      ? {
          p2pReady: host.p2pStatus.ready,
          p2pNatType: host.p2pStatus.natType,
          ...(host.p2pStatus.portStride !== undefined
            ? { p2pPortStride: host.p2pStatus.portStride }
            : {}),
          ...(host.p2pStatus.ipv6Status ? { p2pIpv6Status: host.p2pStatus.ipv6Status } : {}),
          ...(host.p2pStatus.upnpMapped ? { p2pUpnpMapped: host.p2pStatus.upnpMapped } : {}),
          ...(host.p2pStatus.iceTcpEnabled !== undefined
            ? { p2pIceTcpEnabled: host.p2pStatus.iceTcpEnabled }
            : {}),
        }
      : {}),
    load: host.load,
  }));
  // The workstation counts one PTY per stream and cannot know how many
  // windows are watching it; the relay does, and that is the number an
  // operator needs when the session is shared. Scoped callers only receive
  // the PTYs belonging to their authenticated host.
  const ptys: PtyInfo[] = scopedHosts.flatMap((host) =>
    host.ptys.map((pty) => ({
      ...pty,
      ...(scopeHostId ? {} : { hostId: host.id }),
      activeClients: host.clients.size,
    })),
  );
  // The paired-device roster identifies people's hardware, so it is served to
  // the relay operator only — never on /api/status, which any paired device
  // may read.
  const devices = includeDevices ? pairedDevices : undefined;
  const address = relay.address();
  const stunPorts = relay.stunServer?.getPorts();
  return {
    ...relay.metrics.snapshot({
      clients,
      hosts,
      ptys,
      sample,
      scopeHostId,
      // Counted from the unredacted records: the mapped rows above only carry
      // `deviceId` for the operator, and a public caller must still see the
      // same number of users the operator does.
      activeUserCount: countActiveUsers(scopedClients),
    }),
    ...(devices ? { devices } : {}),
    relayMode: relay.relayMode,
    isRemoteRelay: relay.relayMode === 'remote',
    remoteAdminUrl:
      relay.relayMode === 'remote'
        ? `${String(relay.config.relay.publicUrl || '').replace(/\/+$/, '')}/admin`
        : undefined,
    relay: {
      mode: relay.relayMode,
      publicUrl: relay.config.relay.publicUrl,
      bind: relay.config.relay.host,
      port: (address && 'port' in address ? address.port : undefined) || relay.config.relay.port,
      maxClientsPerHost: relay.config.relay.maxClientsPerHost,
      maxHosts: relay.config.relay.maxHosts,
      maxPendingHandshakes: relay.config.relay.maxPendingHandshakes,
      maxBufferedBytesPerClient: relay.config.relay.maxBufferedBytesPerClient,
      hostReconnectGraceMs: relay.config.relay.hostReconnectGraceMs,
      adminConfigured: Boolean(relay.adminToken),
      adminStatusPath: '/api/admin/status',
      dashboardPath: '/admin',
      p2pEnabled: relay.p2pEnabled,
      stunPort: stunPorts?.port ?? 0,
      stunAltPort: stunPorts?.altPort ?? 0,
      turnEnabled: isTurnConfigured(relay),
    },
  };
}
