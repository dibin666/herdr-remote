// Prometheus text exposition format (0.0.4) serializer for `GET /metrics`.

import type { RelayContext } from './types.js';

export const PROMETHEUS_CONTENT_TYPE = 'text/plain; version=0.0.4; charset=utf-8';

type MetricType = 'counter' | 'gauge';

interface MetricSample {
  labels?: Record<string, string>;
  value: number;
}

const CLEANUP_LABEL_MAP: ReadonlyArray<
  readonly [keyof Omit<RelayContext['metrics']['cleanup'], 'lastCleanupAt'>, string]
> = [
  ['staleClientsPurged', 'stale_clients_purged'],
  ['closedPtysCleaned', 'closed_ptys_cleaned'],
  ['deadConnectionsClosed', 'dead_connections_closed'],
  ['idleHostsTerminated', 'idle_hosts_terminated'],
  ['slowClientsDropped', 'slow_clients_dropped'],
];

function escapeHelp(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/\n/g, '\\n');
}

function escapeLabelValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/"/g, '\\"');
}

function formatNumber(value: number): string {
  return Number.isFinite(value) ? String(value) : '0';
}

function formatLabels(labels?: Record<string, string>): string {
  if (!labels) return '';
  const entries = Object.entries(labels);
  if (entries.length === 0) return '';
  return `{${entries.map(([k, v]) => `${k}="${escapeLabelValue(v)}"`).join(',')}}`;
}

function pushMetricFamily(
  lines: string[],
  name: string,
  help: string,
  type: MetricType,
  samples: readonly MetricSample[],
): void {
  lines.push(`# HELP ${name} ${escapeHelp(help)}`);
  lines.push(`# TYPE ${name} ${type}`);
  for (const sample of samples) {
    lines.push(`${name}${formatLabels(sample.labels)} ${formatNumber(sample.value)}`);
  }
}

/**
 * Render all relay runtime, traffic, cleanup, and P2P metrics in standard
 * Prometheus text exposition format (version 0.0.4).
 */
export function formatPrometheusMetrics(relay: RelayContext, now = Date.now()): string {
  relay.metrics.syncClientTransports(relay.clients.values());
  relay.metrics.syncHostNatTypes(relay.hosts.values());

  let hostsOnline = 0;
  let hostsBusy = 0;
  let hostsReconnecting = 0;
  let ptysActive = 0;

  for (const host of relay.hosts.values()) {
    if (host.reconnecting) hostsReconnecting += 1;
    else if (host.clients.size > 0) hostsBusy += 1;
    else hostsOnline += 1;
    ptysActive += host.ptys.length;
  }

  const p2p = relay.metrics.p2pTelemetry();
  const uptimeSeconds = Math.max(0, Math.floor((now - relay.metrics.startedAt) / 1_000));
  const pairedDevices = relay.auth.listDevices().length;
  const eventLoop = relay.metrics.eventLoopDelay();
  const memory = process.memoryUsage();
  const lines: string[] = [];

  pushMetricFamily(
    lines,
    'herdr_relay_uptime_seconds',
    'Relay process uptime in seconds.',
    'gauge',
    [{ value: uptimeSeconds }],
  );

  pushMetricFamily(
    lines,
    'herdr_relay_hosts_connected',
    'Number of connected workstation hosts by status.',
    'gauge',
    [
      { labels: { status: 'online' }, value: hostsOnline },
      { labels: { status: 'busy' }, value: hostsBusy },
      { labels: { status: 'reconnecting' }, value: hostsReconnecting },
    ],
  );

  pushMetricFamily(
    lines,
    'herdr_relay_clients_connected',
    'Number of connected browser clients by active transport path.',
    'gauge',
    [
      { labels: { transport: 'direct' }, value: p2p.clientsDirect },
      { labels: { transport: 'relay' }, value: p2p.clientsRelay },
    ],
  );

  pushMetricFamily(
    lines,
    'herdr_relay_ptys_active',
    'Number of active PTY sessions reported across connected hosts.',
    'gauge',
    [{ value: ptysActive }],
  );

  pushMetricFamily(
    lines,
    'herdr_relay_paired_devices_total',
    'Current number of paired browser devices registered on this relay.',
    'gauge',
    [{ value: pairedDevices }],
  );

  pushMetricFamily(
    lines,
    'herdr_relay_bytes_total',
    'Total WebSocket payload bytes processed by the relay.',
    'counter',
    [
      { labels: { direction: 'in' }, value: relay.metrics.bytesIn },
      { labels: { direction: 'out' }, value: relay.metrics.bytesOut },
    ],
  );

  pushMetricFamily(
    lines,
    'herdr_relay_frames_total',
    'Total WebSocket frames processed by the relay.',
    'counter',
    [
      { labels: { direction: 'in' }, value: relay.metrics.framesIn },
      { labels: { direction: 'out' }, value: relay.metrics.framesOut },
    ],
  );

  pushMetricFamily(
    lines,
    'herdr_relay_event_loop_delay_ms',
    'Node.js event loop delay quantiles in milliseconds.',
    'gauge',
    [
      { labels: { quantile: '0.5' }, value: eventLoop.p50Ms },
      { labels: { quantile: '0.95' }, value: eventLoop.p95Ms ?? eventLoop.p90Ms ?? 0 },
      { labels: { quantile: '0.99' }, value: eventLoop.p99Ms },
    ],
  );

  pushMetricFamily(
    lines,
    'herdr_relay_memory_bytes',
    'Relay process memory usage in bytes.',
    'gauge',
    [
      { labels: { type: 'rss' }, value: memory.rss },
      { labels: { type: 'heap_used' }, value: memory.heapUsed },
      { labels: { type: 'heap_total' }, value: memory.heapTotal },
    ],
  );

  pushMetricFamily(
    lines,
    'herdr_relay_cleanup_total',
    'Total relay housekeeping cleanup actions performed by kind.',
    'counter',
    CLEANUP_LABEL_MAP.map(([field, kind]) => ({
      labels: { kind },
      value: relay.metrics.cleanup[field],
    })),
  );

  pushMetricFamily(
    lines,
    'herdr_relay_p2p_upgrade_attempts_total',
    'Total direct WebRTC P2P upgrade attempts initiated by the relay.',
    'counter',
    [{ value: p2p.upgradeAttempts }],
  );

  pushMetricFamily(
    lines,
    'herdr_relay_p2p_direct_successes_total',
    'Total sessions that successfully upgraded to a direct WebRTC transport.',
    'counter',
    [{ value: p2p.directSuccesses }],
  );

  pushMetricFamily(
    lines,
    'herdr_relay_p2p_fallbacks_total',
    'Total P2P fallbacks back to relayed WebSocket transport by reason.',
    'counter',
    Object.entries(p2p.fallbacks).map(([reason, count]) => ({
      labels: { reason },
      value: count,
    })),
  );

  pushMetricFamily(
    lines,
    'herdr_relay_host_nat_type',
    'Connected host distribution by reported NAT classification.',
    'gauge',
    Object.entries(p2p.hostNatTypes).map(([natType, count]) => ({
      labels: { nat_type: natType },
      value: count,
    })),
  );

  return `${lines.join('\n')}\n`;
}
