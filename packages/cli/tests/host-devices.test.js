import { test } from 'vitest';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { WebSocket } from 'ws';
import { RelayServer } from 'herdr-remote-relay';
import { DEFAULTS } from '../src/config.js';
import {
  describeDevices,
  describeUserAgent,
  formatDeviceError,
  formatExpiry,
  formatRelativePast,
} from '../src/device-format.js';
import { createTranslator } from '../src/i18n/index.js';
import { listHostDevices, revokeAllHostDevices, revokeHostDevice } from '../src/relay-client.js';
import { ensureRuntime } from '../src/runtime.js';
import { listDevices, revokeAllDevices, revokeDevice } from '../src/service.js';
import { isolateState, tempDir } from './helpers.js';

const ENTRY_POINT = path.join(__dirname, '..', 'bin', 'herdr-remote.js');

function openWs(url, options = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, options);
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}

function nextJson(ws, predicate = () => true, timeoutMs = 5_000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off('message', onMessage);
      reject(new Error('timed out waiting for WebSocket message'));
    }, timeoutMs);
    const onMessage = (data, isBinary) => {
      if (isBinary) return;
      let parsed;
      try {
        parsed = JSON.parse(data.toString());
      } catch {
        return;
      }
      if (!predicate(parsed)) return;
      clearTimeout(timer);
      ws.off('message', onMessage);
      resolve(parsed);
    };
    ws.on('message', onMessage);
  });
}

async function startTestRelay(t) {
  const dir = tempDir(t, 'herdr-remote-cli-devices-relay-');
  const relay = new RelayServer(
    {
      relay: {
        mode: 'local',
        host: '127.0.0.1',
        port: 0,
        publicUrl: 'http://127.0.0.1:0',
        p2pEnabled: false,
        stunPort: 0,
      },
      auth: { pairingTtlMs: 60_000, deviceTtlMs: 86_400_000, maxDevices: 16 },
      cleanup: { intervalMs: 60_000, heartbeatIntervalMs: 60_000, staleAfterMs: 180_000 },
    },
    { stateFile: path.join(dir, 'relay-auth.json') },
  );
  const address = await relay.listen(0, '127.0.0.1');
  t.onTestFinished(() => relay.close());
  return {
    relay,
    port: address.port,
    base: `http://127.0.0.1:${address.port}`,
    wsBase: `ws://127.0.0.1:${address.port}`,
  };
}

async function enrollAndPair(t, base, wsBase, hostId, hostToken, devicesSpec) {
  const hostWs = await openWs(`${wsBase}/ws/host`);
  t.onTestFinished(() => hostWs.terminate());
  const hostReady = nextJson(hostWs, (msg) => msg.type === 'host_ready');
  hostWs.send(JSON.stringify({ type: 'host_hello', protocol: 1, hostId, token: hostToken }));
  await hostReady;

  const headers = { 'X-Herdr-Host-Id': hostId, 'X-Herdr-Host-Token': hostToken };
  const paired = [];
  for (const spec of devicesSpec) {
    const startResp = await fetch(`${base}/api/pair/start`, { method: 'POST', headers });
    assert.equal(startResp.status, 200);
    const { code } = await startResp.json();
    const ws = await openWs(`${wsBase}/ws/client`, {
      headers: spec.userAgent ? { 'User-Agent': spec.userAgent } : {},
    });
    t.onTestFinished(() => ws.terminate());
    const pairedMsg = nextJson(ws, (msg) => msg.type === 'paired');
    const readyMsg = nextJson(ws, (msg) => msg.type === 'ready');
    ws.send(JSON.stringify({ type: 'hello', protocol: 1, pairCode: code, cols: 80, rows: 24 }));
    await readyMsg;
    const { deviceId, token } = await pairedMsg;
    if (spec.disconnect) {
      const closed = new Promise((resolve) => ws.once('close', resolve));
      ws.close();
      await closed;
    }
    paired.push({ ws, deviceId, token });
  }
  return { hostWs, paired };
}

function runCliAsync(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [ENTRY_POINT, ...args], {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.once('error', reject);
    child.once('close', (status) => resolve({ status, stdout, stderr }));
  });
}

test('device-format parses User-Agents, relative times, expiry, and relay errors', () => {
  assert.equal(
    describeUserAgent(
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1',
    ),
    'iPhone · Safari',
  );
  assert.equal(
    describeUserAgent(
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/125.0.0.0 Safari/537.36 Edg/125.0.0.0',
    ),
    'Windows · Edge',
  );
  assert.equal(
    describeUserAgent('Mozilla/5.0 (Linux; Android 14) Chrome/125.0.0.0 Mobile Safari/537.36'),
    'Android · Chrome',
  );
  assert.equal(
    describeUserAgent('Mozilla/5.0 (X11; Linux x86_64; rv:126.0) Gecko/20100101 Firefox/126.0'),
    'Linux · Firefox',
  );
  assert.equal(describeUserAgent('custom-cli-agent/1.0'), 'custom-cli-agent/1.0');
  assert.equal(describeUserAgent(''), '');
  assert.equal(describeUserAgent(null), '');

  const en = createTranslator('en');
  const zh = createTranslator('zh');
  const now = 1_700_000_000_000;

  assert.equal(formatRelativePast(new Date(now - 20_000).toISOString(), en, now), 'just now');
  assert.equal(formatRelativePast(new Date(now - 5 * 60_000).toISOString(), en, now), '5m ago');
  assert.equal(
    formatRelativePast(new Date(now - 3 * 3_600_000).toISOString(), zh, now),
    '3 小时前',
  );
  assert.equal(formatRelativePast(new Date(now - 2 * 86_400_000).toISOString(), en, now), '2d ago');

  assert.equal(formatExpiry(now - 1_000, en, now), 'expired');
  assert.equal(formatExpiry(now + 15 * 60_000, en, now), 'in 15m');
  assert.equal(formatExpiry(now + 10 * 3_600_000, en, now), 'in 10h');
  assert.equal(formatExpiry(now + 10 * 86_400_000, zh, now), '10 天后');

  const listing = describeDevices(
    {
      ok: true,
      hostId: 'host-demo',
      devices: [
        {
          deviceId: 'device-1',
          hostId: 'host-demo',
          createdAt: new Date(now - 3_600_000).toISOString(),
          lastSeenAt: new Date(now - 10_000).toISOString(),
          expiresAt: now + 30 * 86_400_000,
          expiresAtIso: new Date(now + 30 * 86_400_000).toISOString(),
          userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Safari/604.1',
          lastIp: '203.0.113.5',
          online: true,
          activeWindows: 2,
        },
      ],
    },
    en,
    now,
  );
  assert.match(listing, /Paired devices for host-demo \(1\):/);
  assert.match(listing, /online \(2\)/);
  assert.match(listing, /device-1/);
  assert.match(listing, /iPhone · Safari/);
  assert.match(listing, /203\.0\.113\.5/);
  assert.match(listing, /in 30d/);

  assert.equal(
    formatDeviceError(
      Object.assign(new Error('missing'), { body: { code: 'device_not_found' } }),
      en,
    ),
    en('devices.errorNotFound'),
  );
  assert.equal(
    formatDeviceError(
      Object.assign(new Error('auth'), { body: { code: 'host_auth_required' } }),
      en,
    ),
    en('devices.errorUnenrolled'),
  );
  assert.equal(
    formatDeviceError(
      Object.assign(new Error('not found'), { statusCode: 404, body: { code: 'not_found' } }),
      en,
    ),
    en('devices.errorUnsupported'),
  );
});

test('relay-client and service layer list and revoke only this workstation devices', async (t) => {
  isolateState(t);
  const { port, base, wsBase } = await startTestRelay(t);
  const runtime = ensureRuntime();
  const config = structuredClone(DEFAULTS);
  config.relay.mode = 'local';
  config.relay.port = port;

  const { paired: ownDevices } = await enrollAndPair(
    t,
    base,
    wsBase,
    runtime.hostId,
    runtime.hostToken,
    [
      { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Safari/604.1' },
      {
        userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) Chrome/125.0.0.0',
        disconnect: true,
      },
    ],
  );
  // Also enroll a separate host on the same relay to prove isolation.
  const { paired: otherDevices } = await enrollAndPair(
    t,
    base,
    wsBase,
    'host-other',
    'other-host-secret-token-123456',
    [{ userAgent: 'Mozilla/5.0 (X11; Linux x86_64) Firefox/126.0' }],
  );

  // Works both via relay-client helpers and service wrappers (local and remote mode configs).
  const listed = await listHostDevices(config);
  assert.equal(listed.ok, true);
  assert.equal(listed.hostId, runtime.hostId);
  assert.equal(listed.devices.length, 2);
  assert.equal(listed.devices[0].deviceId, ownDevices[0].deviceId);
  assert.equal(listed.devices[0].online, true);
  assert.equal(listed.devices[0].activeWindows, 1);
  assert.equal(listed.devices[1].deviceId, ownDevices[1].deviceId);
  assert.equal(listed.devices[1].online, false);

  const remoteConfig = structuredClone(DEFAULTS);
  remoteConfig.relay.mode = 'remote';
  remoteConfig.relay.remoteUrl = wsBase;
  const listedRemote = await listDevices(remoteConfig);
  assert.equal(listedRemote.devices.length, 2);

  // Empty device id is rejected before hitting the relay.
  await assert.rejects(() => revokeDevice('   ', config), /device id is required/);

  // Attempting to revoke another host's device fails with 404.
  await assert.rejects(
    () => revokeHostDevice(config, otherDevices[0].deviceId),
    (err) => err.statusCode === 404 && err.body?.code === 'device_not_found',
  );

  // Revoking one of our own devices drops its live WS immediately.
  const closed = new Promise((resolve) => ownDevices[0].ws.once('close', resolve));
  const single = await revokeDevice(ownDevices[0].deviceId, config);
  assert.deepEqual(single, { ok: true, deviceId: ownDevices[0].deviceId, disconnected: 1 });
  await closed;

  // Revoking all remaining devices clears our workstation without touching host-other.
  const all = await revokeAllDevices(config);
  assert.deepEqual(all, { ok: true, revokedCount: 1, disconnected: 0 });
  assert.deepEqual((await listDevices(config)).devices, []);
  assert.equal(otherDevices[0].ws.readyState, 1);

  // Direct revokeAllHostDevices when empty returns zeros.
  assert.deepEqual(await revokeAllHostDevices(config), {
    ok: true,
    revokedCount: 0,
    disconnected: 0,
  });
});

test('CLI devices commands support list, revoke, revoke-all, --json, and error handling', async (t) => {
  isolateState(t);
  const { port, base, wsBase } = await startTestRelay(t);
  const runtime = ensureRuntime();
  fs.writeFileSync(
    path.join(process.env.HERDR_REMOTE_CONFIG_DIR, 'config.json'),
    JSON.stringify({ ui: { language: 'en' }, relay: { mode: 'local', port } }),
  );

  const { paired } = await enrollAndPair(t, base, wsBase, runtime.hostId, runtime.hostToken, [
    { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Safari/604.1' },
    {
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) Chrome/125.0.0.0',
      disconnect: true,
    },
  ]);

  const env = {
    HERDR_REMOTE_CONFIG_DIR: process.env.HERDR_REMOTE_CONFIG_DIR,
    HERDR_REMOTE_STATE_DIR: process.env.HERDR_REMOTE_STATE_DIR,
  };

  // Default action (`devices`) prints human-readable English list.
  const listText = await runCliAsync(['devices'], env);
  assert.equal(listText.status, 0, listText.stderr);
  assert.match(listText.stdout, /Paired devices for/);
  assert.match(listText.stdout, /iPhone · Safari/);
  assert.match(listText.stdout, new RegExp(paired[0].deviceId));
  assert.match(listText.stdout, /macOS · Chrome/);

  // Chinese output with `devices list --lang zh`.
  const listZh = await runCliAsync(['devices', 'list', '--lang', 'zh'], env);
  assert.equal(listZh.status, 0, listZh.stderr);
  assert.match(listZh.stdout, /已配对设备/);
  assert.match(listZh.stdout, /在线/);
  assert.match(listZh.stdout, /离线/);

  // JSON output.
  const listJson = await runCliAsync(['devices', 'list', '--json'], env);
  assert.equal(listJson.status, 0, listJson.stderr);
  const parsedList = JSON.parse(listJson.stdout);
  assert.equal(parsedList.ok, true);
  assert.equal(parsedList.hostId, runtime.hostId);
  assert.equal(parsedList.devices.length, 2);

  // Missing deviceId for `devices revoke` exits 2.
  const missingId = await runCliAsync(['devices', 'revoke'], env);
  assert.equal(missingId.status, 2);
  assert.match(missingId.stderr, /device id is required/i);

  // Unknown sub-action exits 2.
  const bogus = await runCliAsync(['devices', 'bogus'], env);
  assert.equal(bogus.status, 2);
  assert.match(bogus.stderr, /unknown devices action/);

  // Revoking non-existent device exits 1 with friendly error.
  const notFound = await runCliAsync(['devices', 'revoke', 'device-does-not-exist'], env);
  assert.equal(notFound.status, 1);
  assert.match(notFound.stderr, /Paired device not found/);

  // Revoking a live device drops its WS and reports JSON.
  const wsClosed = new Promise((resolve) => paired[0].ws.once('close', resolve));
  const revokeOne = await runCliAsync(['devices', 'revoke', paired[0].deviceId, '--json'], env);
  assert.equal(revokeOne.status, 0, revokeOne.stderr);
  assert.deepEqual(JSON.parse(revokeOne.stdout), {
    ok: true,
    deviceId: paired[0].deviceId,
    disconnected: 1,
  });
  await wsClosed;

  // Revoking all remaining devices via CLI text mode.
  const revokeAll = await runCliAsync(['devices', 'revoke-all'], env);
  assert.equal(revokeAll.status, 0, revokeAll.stderr);
  assert.match(revokeAll.stdout, /Revoked 1 device\(s\)/);

  // Subsequent revoke-all prints empty notice and --json returns zeros.
  const revokeAllEmpty = await runCliAsync(['devices', 'revoke-all', '--json'], env);
  assert.equal(revokeAllEmpty.status, 0, revokeAllEmpty.stderr);
  assert.deepEqual(JSON.parse(revokeAllEmpty.stdout), {
    ok: true,
    revokedCount: 0,
    disconnected: 0,
  });
});
