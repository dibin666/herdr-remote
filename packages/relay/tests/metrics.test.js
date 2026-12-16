import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'vitest';
import { RelayMetrics } from '../src/metrics.js';
import { CAPABILITY, PROTOCOL_VERSION } from '../src/protocol/index.js';
import { configWarnings, loadRelayConfig } from '../src/relay-config.js';
import { RelayServer } from '../src/relay-server.js';
import { PROMETHEUS_CONTENT_TYPE } from '../src/server/prometheus.js';
import { nextJson, openWebSocket, postJson, relayConfig } from './helpers.js';

function relayTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'herdr-remote-relay-metrics-'));
  t.onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Parse Prometheus exposition text into a Map of `metricName{labels}` -> numeric value. */
function parsePrometheus(text) {
  const samples = new Map();
  const types = new Map();
  const helps = new Set();
  for (const line of text.split('\n')) {
    if (!line) continue;
    if (line.startsWith('# HELP ')) {
      const name = line.slice('# HELP '.length).split(' ')[0];
      helps.add(name);
      continue;
    }
    if (line.startsWith('# TYPE ')) {
      const [, , name, type] = line.split(' ');
      types.set(name, type);
      continue;
    }
    const match =
      /^([a-zA-Z_:][a-zA-Z0-9_:]*(\{[^}]*\})?)\s+(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)$/.exec(line);
    assert.ok(match, `invalid Prometheus line: ${line}`);
    samples.set(match[1], Number(match[3]));
  }
  return { samples, types, helps };
}

test('relay.metricsEnabled defaults to false and parses env, CLI flags, and config file', (t) => {
  assert.equal(loadRelayConfig({ env: {} }).config.relay.metricsEnabled, false);
  assert.equal(
    loadRelayConfig({ env: { RELAY_METRICS_ENABLED: 'true' } }).config.relay.metricsEnabled,
    true,
  );
  assert.equal(
    loadRelayConfig({ env: { RELAY_METRICS_ENABLED: '1' } }).config.relay.metricsEnabled,
    true,
  );
  assert.equal(
    loadRelayConfig({ env: { RELAY_METRICS_ENABLED: 'false' } }).config.relay.metricsEnabled,
    false,
  );
  assert.equal(
    loadRelayConfig({ argv: ['--metrics-enabled'], env: {} }).config.relay.metricsEnabled,
    true,
  );
  assert.equal(
    loadRelayConfig({ argv: ['--metrics-enabled=false'], env: { RELAY_METRICS_ENABLED: 'true' } })
      .config.relay.metricsEnabled,
    false,
  );

  const dir = relayTempDir(t);
  const cfgPath = path.join(dir, 'relay.json');
  fs.writeFileSync(cfgPath, JSON.stringify({ relay: { metricsEnabled: true } }));
  assert.equal(
    loadRelayConfig({ argv: ['--config', cfgPath], env: {} }).config.relay.metricsEnabled,
    true,
  );

  const unauthNonLoopback = loadRelayConfig({
    env: { RELAY_BIND: '0.0.0.0', RELAY_METRICS_ENABLED: 'true' },
  }).config;
  assert.ok(configWarnings(unauthNonLoopback).some((w) => w.includes('metricsEnabled')));

  const withAdmin = loadRelayConfig({
    env: { RELAY_BIND: '0.0.0.0', RELAY_METRICS_ENABLED: 'true', RELAY_ADMIN_TOKEN: 'secret' },
  }).config;
  assert.equal(
    configWarnings(withAdmin).some((w) => w.includes('metricsEnabled')),
    false,
  );
});

test('GET /metrics returns 404 when metricsEnabled is false', async (t) => {
  const dir = relayTempDir(t);
  const cfg = relayConfig();
  cfg.relay.metricsEnabled = false;
  const relay = new RelayServer(cfg, {
    stateFile: path.join(dir, 'auth.json'),
    adminToken: 'operator-secret',
  });
  const address = await relay.listen(0, '127.0.0.1');
  t.onTestFinished(() => relay.close());
  const base = `http://127.0.0.1:${address.port}`;

  const res = await fetch(`${base}/metrics`, {
    headers: { Authorization: 'Bearer operator-secret' },
  });
  assert.equal(res.status, 404);
  const body = await res.json();
  assert.equal(body.ok, false);
});

test('GET /metrics allows unauthenticated scraping when enabled without adminToken', async (t) => {
  const dir = relayTempDir(t);
  const cfg = relayConfig();
  cfg.relay.metricsEnabled = true;
  const relay = new RelayServer(cfg, { stateFile: path.join(dir, 'auth.json') });
  const address = await relay.listen(0, '127.0.0.1');
  t.onTestFinished(() => relay.close());
  const base = `http://127.0.0.1:${address.port}`;

  const res = await fetch(`${base}/metrics`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), PROMETHEUS_CONTENT_TYPE);
  const text = await res.text();
  assert.ok(text.endsWith('\n'));
  const parsed = parsePrometheus(text);
  assert.equal(parsed.types.get('herdr_relay_uptime_seconds'), 'gauge');
  assert.ok(parsed.samples.has('herdr_relay_uptime_seconds'));
});

test('GET /metrics enforces X-Relay-Admin-Token or Authorization Bearer when adminToken is set', async (t) => {
  const dir = relayTempDir(t);
  const cfg = relayConfig();
  cfg.relay.metricsEnabled = true;
  const relay = new RelayServer(cfg, {
    stateFile: path.join(dir, 'auth.json'),
    adminToken: 'prom-scrape-secret-123',
  });
  const address = await relay.listen(0, '127.0.0.1');
  t.onTestFinished(() => relay.close());
  const base = `http://127.0.0.1:${address.port}`;

  const noAuth = await fetch(`${base}/metrics`);
  assert.equal(noAuth.status, 401);
  assert.equal(noAuth.headers.get('www-authenticate'), 'Bearer');

  const wrongHeader = await fetch(`${base}/metrics`, {
    headers: { 'X-Relay-Admin-Token': 'wrong-token' },
  });
  assert.equal(wrongHeader.status, 401);

  const wrongBearer = await fetch(`${base}/metrics`, {
    headers: { Authorization: 'Bearer wrong-token' },
  });
  assert.equal(wrongBearer.status, 401);

  const viaAdminHeader = await fetch(`${base}/metrics`, {
    headers: { 'X-Relay-Admin-Token': 'prom-scrape-secret-123' },
  });
  assert.equal(viaAdminHeader.status, 200);
  assert.equal(viaAdminHeader.headers.get('content-type'), PROMETHEUS_CONTENT_TYPE);
  assert.match(await viaAdminHeader.text(), /herdr_relay_uptime_seconds/);

  const viaBearer = await fetch(`${base}/metrics`, {
    headers: { Authorization: 'Bearer prom-scrape-secret-123' },
  });
  assert.equal(viaBearer.status, 200);
  assert.equal(viaBearer.headers.get('content-type'), PROMETHEUS_CONTENT_TYPE);
  assert.match(await viaBearer.text(), /herdr_relay_memory_bytes\{type="rss"\}/);
});

test('RelayMetrics tracks P2P counters, deduplicated reports, transport gauges, NAT distribution, and p95 delay', (t) => {
  const metrics = new RelayMetrics({ version: '0.4.0', protocolVersion: PROTOCOL_VERSION });
  t.onTestFinished(() => metrics.close());

  metrics.recordP2pAttempt();
  metrics.recordP2pAttempt();
  metrics.recordP2pDirectSuccess();
  metrics.recordP2pFallback('ice_failed');
  metrics.recordP2pFallback('ice_failed');
  metrics.recordP2pFallback('not_a_real_reason');

  const session = { streamId: 'stream-1', p2pAttemptId: 'att-1' };
  metrics.recordP2pReport(session, 'negotiating', 'direct', 'att-1');
  // Duplicate report for the same attempt must not double-count.
  metrics.recordP2pReport(session, 'direct', 'direct', 'att-1');
  metrics.recordP2pReport(session, 'direct', 'relay', 'att-1', 'disconnected');
  metrics.recordP2pReport(session, 'relay', 'relay', 'att-1', 'disconnected');
  // Fresh retry attempt with a new attemptId counts again.
  metrics.recordP2pReport(session, 'negotiating', 'relay', 'att-2', 'timeout');

  metrics.syncClientTransports([
    { transportMode: 'direct' },
    { transportMode: 'relay' },
    { transportMode: 'negotiating' },
    { transportMode: 'local' },
  ]);
  metrics.syncHostNatTypes([
    { p2pStatus: { natType: 'full_cone' } },
    { p2pStatus: { natType: 'full_cone' } },
    { p2pStatus: { natType: 'symmetric_random' } },
    {},
  ]);

  const telemetry = metrics.p2pTelemetry();
  assert.equal(telemetry.upgradeAttempts, 2);
  assert.equal(telemetry.directSuccesses, 2);
  assert.deepEqual(telemetry.fallbacks, {
    disconnected: 1,
    ice_failed: 2,
    timeout: 1,
    unknown: 1,
  });
  assert.equal(telemetry.clientsDirect, 1);
  assert.equal(telemetry.clientsRelay, 3);
  assert.deepEqual(telemetry.hostNatTypes, {
    full_cone: 2,
    symmetric_random: 1,
    unknown: 1,
  });

  const delay = metrics.eventLoopDelay();
  assert.equal(typeof delay.p50Ms, 'number');
  assert.equal(typeof delay.p95Ms, 'number');
  assert.equal(typeof delay.p99Ms, 'number');
});

test('GET /metrics exports all runtime, host, client, PTY, traffic, cleanup, and P2P Prometheus series', async (t) => {
  const dir = relayTempDir(t);
  const cfg = relayConfig();
  cfg.relay.mode = 'remote';
  cfg.relay.p2pEnabled = true;
  cfg.relay.metricsEnabled = true;
  cfg.relay.hostReconnectGraceMs = 5_000;

  const relay = new RelayServer(cfg, { stateFile: path.join(dir, 'auth.json') });
  const address = await relay.listen(0, '127.0.0.1');
  t.onTestFinished(() => relay.close());
  const base = `http://127.0.0.1:${address.port}`;
  const wsBase = `ws://127.0.0.1:${address.port}`;

  const tokenA = 'host-a-secret-token-123456';
  const tokenB = 'host-b-secret-token-123456';
  const tokenC = 'host-c-secret-token-123456';

  const connectHost = async (hostId, token) => {
    const ws = await openWebSocket(`${wsBase}/ws/host`);
    const readyP = nextJson(ws, (m) => m.type === 'host_ready');
    ws.send(
      JSON.stringify({
        type: 'host_hello',
        protocol: PROTOCOL_VERSION,
        hostId,
        token,
        capabilities: [CAPABILITY.hostHandoff, CAPABILITY.p2pWebrtc],
      }),
    );
    await readyP;
    t.onTestFinished(() => ws.close());
    return ws;
  };

  const hostA = await connectHost('host-a', tokenA);
  const hostB = await connectHost('host-b', tokenB);
  const hostC = await connectHost('host-c', tokenC);

  // Report NAT classifications and active PTYs.
  hostA.send(JSON.stringify({ type: 'host_p2p_status', ready: true, natType: 'full_cone' }));
  hostB.send(
    JSON.stringify({
      type: 'host_p2p_status',
      ready: true,
      natType: 'symmetric_sequential',
      portStride: 2,
    }),
  );
  hostC.send(JSON.stringify({ type: 'host_p2p_status', ready: true, natType: 'port_restricted' }));
  hostA.send(
    JSON.stringify({
      type: 'heartbeat',
      ptys: [
        { id: 'pty-1', pid: 101, command: 'zsh', cols: 80, rows: 24 },
        { id: 'pty-2', pid: 102, command: 'bash', cols: 80, rows: 24 },
      ],
    }),
  );
  hostB.send(
    JSON.stringify({
      type: 'heartbeat',
      ptys: [{ id: 'pty-3', pid: 103, command: 'fish', cols: 80, rows: 24 }],
    }),
  );

  // Wait for host status messages to be processed before pairing.
  await new Promise((resolve) => setTimeout(resolve, 40));

  const pairA = await postJson(`${base}/api/pair/start`, {
    'X-Herdr-Host-Id': 'host-a',
    'X-Herdr-Host-Token': tokenA,
  });
  const pairC = await postJson(`${base}/api/pair/start`, {
    'X-Herdr-Host-Id': 'host-c',
    'X-Herdr-Host-Token': tokenC,
  });

  // Connect client 1 to host-a (busy host, upgrades to direct WebRTC).
  const clientA = await openWebSocket(`${wsBase}/ws/client`);
  t.onTestFinished(() => clientA.close());
  const readyAP = nextJson(clientA, (m) => m.type === 'ready');
  clientA.send(
    JSON.stringify({
      type: 'hello',
      protocol: PROTOCOL_VERSION,
      pairCode: pairA.code,
      capabilities: [CAPABILITY.hostHandoff, CAPABILITY.p2pWebrtc],
      cols: 80,
      rows: 24,
    }),
  );
  const readyA = await readyAP;
  assert.ok(readyA.p2p?.attemptId);

  // Connect client 2 to host-c, then drop host-c to put it in `reconnecting` state.
  const clientC = await openWebSocket(`${wsBase}/ws/client`);
  t.onTestFinished(() => clientC.close());
  const readyCP = nextJson(clientC, (m) => m.type === 'ready');
  clientC.send(
    JSON.stringify({
      type: 'hello',
      protocol: PROTOCOL_VERSION,
      pairCode: pairC.code,
      capabilities: [CAPABILITY.hostHandoff, CAPABILITY.p2pWebrtc],
      cols: 80,
      rows: 24,
    }),
  );
  const readyC = await readyCP;
  assert.ok(readyC.p2p?.attemptId);

  // Client A upgrades to direct; duplicate host report must not double-count.
  const hostP2pStateP = nextJson(hostA, (m) => m.type === 'p2p_state' && m.mode === 'direct');
  clientA.send(
    JSON.stringify({
      type: 'p2p_report',
      sessionId: readyA.p2p.sessionId,
      attemptId: readyA.p2p.attemptId,
      mode: 'direct',
      scope: 'stun',
      protocol: 'udp',
      ipFamily: 'ipv4',
    }),
  );
  await hostP2pStateP;
  hostA.send(
    JSON.stringify({
      type: 'p2p_report',
      streamId: [...relay.streams.keys()][0],
      sessionId: readyA.p2p.sessionId,
      attemptId: readyA.p2p.attemptId,
      mode: 'direct',
    }),
  );

  // Client C falls back to relay with `ice_failed`.
  const hostCFallbackP = nextJson(hostC, (m) => m.type === 'p2p_state' && m.mode === 'relay');
  clientC.send(
    JSON.stringify({
      type: 'p2p_report',
      sessionId: readyC.p2p.sessionId,
      attemptId: readyC.p2p.attemptId,
      mode: 'relay',
      fallbackReason: 'ice_failed',
    }),
  );
  await hostCFallbackP;

  // Drop host-c abruptly so it enters `reconnecting` during grace window.
  const reconnectingP = nextJson(clientC, (m) => m.type === 'host_reconnecting');
  hostC.close();
  await reconnectingP;

  // Record explicit traffic and cleanup activity to verify those counters too.
  relay.metrics.recordIn(1_234, 'host-a');
  relay.metrics.recordOut(5_678, 'host-a');
  relay.metrics.recordCleanup('staleClientsPurged', 3);

  const res = await fetch(`${base}/metrics`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), PROMETHEUS_CONTENT_TYPE);
  const body = await res.text();
  const { samples, types, helps } = parsePrometheus(body);

  for (const name of [
    'herdr_relay_uptime_seconds',
    'herdr_relay_hosts_connected',
    'herdr_relay_clients_connected',
    'herdr_relay_ptys_active',
    'herdr_relay_paired_devices_total',
    'herdr_relay_bytes_total',
    'herdr_relay_frames_total',
    'herdr_relay_event_loop_delay_ms',
    'herdr_relay_memory_bytes',
    'herdr_relay_cleanup_total',
    'herdr_relay_p2p_upgrade_attempts_total',
    'herdr_relay_p2p_direct_successes_total',
    'herdr_relay_p2p_fallbacks_total',
    'herdr_relay_host_nat_type',
  ]) {
    assert.ok(helps.has(name), `missing # HELP for ${name}`);
    assert.ok(types.has(name), `missing # TYPE for ${name}`);
  }

  assert.ok(samples.get('herdr_relay_uptime_seconds') >= 0);
  assert.equal(samples.get('herdr_relay_hosts_connected{status="online"}'), 1);
  assert.equal(samples.get('herdr_relay_hosts_connected{status="busy"}'), 1);
  assert.equal(samples.get('herdr_relay_hosts_connected{status="reconnecting"}'), 1);
  assert.equal(samples.get('herdr_relay_clients_connected{transport="direct"}'), 1);
  assert.equal(samples.get('herdr_relay_clients_connected{transport="relay"}'), 1);
  assert.equal(samples.get('herdr_relay_ptys_active'), 3);
  assert.equal(samples.get('herdr_relay_paired_devices_total'), 2);
  assert.ok(samples.get('herdr_relay_bytes_total{direction="in"}') >= 1_234);
  assert.ok(samples.get('herdr_relay_bytes_total{direction="out"}') >= 5_678);
  assert.ok(samples.get('herdr_relay_frames_total{direction="in"}') >= 1);
  assert.ok(samples.get('herdr_relay_frames_total{direction="out"}') >= 1);
  assert.ok(samples.get('herdr_relay_event_loop_delay_ms{quantile="0.5"}') >= 0);
  assert.ok(samples.get('herdr_relay_event_loop_delay_ms{quantile="0.95"}') >= 0);
  assert.ok(samples.get('herdr_relay_event_loop_delay_ms{quantile="0.99"}') >= 0);
  assert.ok(samples.get('herdr_relay_memory_bytes{type="rss"}') > 0);
  assert.ok(samples.get('herdr_relay_memory_bytes{type="heap_used"}') > 0);
  assert.ok(samples.get('herdr_relay_memory_bytes{type="heap_total"}') > 0);
  assert.equal(samples.get('herdr_relay_cleanup_total{kind="stale_clients_purged"}'), 3);
  assert.equal(samples.get('herdr_relay_cleanup_total{kind="closed_ptys_cleaned"}'), 0);
  assert.equal(samples.get('herdr_relay_p2p_upgrade_attempts_total'), 2);
  assert.equal(samples.get('herdr_relay_p2p_direct_successes_total'), 1);
  assert.equal(samples.get('herdr_relay_p2p_fallbacks_total{reason="ice_failed"}'), 1);
  assert.equal(samples.get('herdr_relay_host_nat_type{nat_type="full_cone"}'), 1);
  assert.equal(samples.get('herdr_relay_host_nat_type{nat_type="symmetric_sequential"}'), 1);
  assert.equal(samples.get('herdr_relay_host_nat_type{nat_type="port_restricted"}'), 1);
});
