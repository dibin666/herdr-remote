import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RelayServer } from '../src/relay-server';
import { nextJson, openWebSocket, postJson, relayConfig } from './helpers.js';

const HOST_A_ID = 'host-alpha';
const HOST_A_TOKEN = 'alpha-host-token-1234567890';
const HOST_B_ID = 'host-beta';
const HOST_B_TOKEN = 'beta-host-token-1234567890';

const HOST_A_HEADERS = { 'X-Herdr-Host-Id': HOST_A_ID, 'X-Herdr-Host-Token': HOST_A_TOKEN };
const HOST_B_HEADERS = { 'X-Herdr-Host-Id': HOST_B_ID, 'X-Herdr-Host-Token': HOST_B_TOKEN };

async function startRelay(t, options = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'herdr-remote-host-devices-'));
  const config = relayConfig();
  config.auth.adminToken = 'operator-secret-123456789';
  const relay = new RelayServer(config, {
    stateFile: path.join(directory, 'auth.json'),
    ...options,
  });
  const address = await relay.listen(0, '127.0.0.1');
  t.onTestFinished(async () => {
    await relay.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return {
    relay,
    base: `http://127.0.0.1:${address.port}`,
    wsBase: `ws://127.0.0.1:${address.port}`,
  };
}

async function connectHost(t, wsBase, hostId, token) {
  const ws = await openWebSocket(`${wsBase}/ws/host`);
  t.onTestFinished(() => ws.terminate());
  const ready = nextJson(ws, (message) => message.type === 'host_ready');
  ws.send(JSON.stringify({ type: 'host_hello', protocol: 1, hostId, token }));
  await ready;
  return ws;
}

async function pairAndConnectClient(t, base, wsBase, hostHeaders, { userAgent, clientId } = {}) {
  const pairing = await postJson(`${base}/api/pair/start`, hostHeaders);
  const ws = await openWebSocket(`${wsBase}/ws/client`, {
    headers: userAgent ? { 'User-Agent': userAgent } : {},
  });
  t.onTestFinished(() => ws.terminate());
  const paired = nextJson(ws, (message) => message.type === 'paired');
  const ready = nextJson(ws, (message) => message.type === 'ready');
  ws.send(
    JSON.stringify({
      type: 'hello',
      protocol: 1,
      pairCode: pairing.code,
      clientId: clientId || 'browser-1',
      cols: 80,
      rows: 24,
    }),
  );
  await ready;
  const { deviceId, token } = await paired;
  return { ws, deviceId, token };
}

async function connectWithToken(t, wsBase, token, { userAgent, clientId } = {}) {
  const ws = await openWebSocket(`${wsBase}/ws/client`, {
    headers: userAgent ? { 'User-Agent': userAgent } : {},
  });
  t.onTestFinished(() => ws.terminate());
  const ready = nextJson(ws, (message) => message.type === 'ready');
  ws.send(
    JSON.stringify({
      type: 'hello',
      protocol: 1,
      token,
      clientId: clientId || 'browser-window',
      cols: 80,
      rows: 24,
    }),
  );
  await ready;
  return ws;
}

test('host device routes require valid host credentials and reject device or admin tokens', async (t) => {
  const { base, wsBase } = await startRelay(t);
  await connectHost(t, wsBase, HOST_A_ID, HOST_A_TOKEN);
  const client = await pairAndConnectClient(t, base, wsBase, HOST_A_HEADERS);

  const routes = [
    ['GET', `${base}/api/host/devices`],
    ['DELETE', `${base}/api/host/devices/${encodeURIComponent(client.deviceId)}`],
    ['DELETE', `${base}/api/host/devices`],
  ];
  const badHeaders = [
    {},
    { 'X-Herdr-Host-Id': HOST_A_ID, 'X-Herdr-Host-Token': 'wrong-token-1234567890' },
    { Authorization: `Bearer ${client.token}` },
    { 'X-Relay-Admin-Token': 'operator-secret-123456789' },
  ];

  for (const [method, url] of routes) {
    for (const headers of badHeaders) {
      const response = await fetch(url, { method, headers });
      assert.equal(response.status, 401, `${method} ${url} must reject unauthorized caller`);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(response.headers.get('x-frame-options'), 'DENY');
      const body = await response.json();
      assert.equal(body.ok, false);
      assert.equal(body.code, 'host_auth_required');
    }
  }
});

test('GET /api/host/devices lists only the caller host devices with online and activeWindows counts', async (t) => {
  const { base, wsBase } = await startRelay(t);
  await connectHost(t, wsBase, HOST_A_ID, HOST_A_TOKEN);
  await connectHost(t, wsBase, HOST_B_ID, HOST_B_TOKEN);

  const a1 = await pairAndConnectClient(t, base, wsBase, HOST_A_HEADERS, {
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Safari/604.1',
    clientId: 'iphone-tab-1',
  });
  // Open a second tab for the same paired device a1.
  await connectWithToken(t, wsBase, a1.token, {
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Safari/604.1',
    clientId: 'iphone-tab-2',
  });

  // Pair a second device for host A, then close its WebSocket so it is offline.
  const a2 = await pairAndConnectClient(t, base, wsBase, HOST_A_HEADERS, {
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) Chrome/125.0.0.0 Safari/537.36',
    clientId: 'mac-tab',
  });
  const a2Closed = new Promise((resolve) => a2.ws.once('close', resolve));
  a2.ws.close();
  await a2Closed;

  // Pair a device on host B.
  const b1 = await pairAndConnectClient(t, base, wsBase, HOST_B_HEADERS, {
    userAgent: 'Mozilla/5.0 (X11; Linux x86_64) Firefox/126.0',
    clientId: 'linux-tab',
  });

  const respA = await fetch(`${base}/api/host/devices`, { headers: HOST_A_HEADERS });
  assert.equal(respA.status, 200);
  const bodyA = await respA.json();
  assert.equal(bodyA.ok, true);
  assert.equal(bodyA.hostId, HOST_A_ID);
  assert.equal(bodyA.devices.length, 2);

  // Online device is listed first with activeWindows = 2; offline device follows.
  assert.equal(bodyA.devices[0].deviceId, a1.deviceId);
  assert.equal(bodyA.devices[0].hostId, HOST_A_ID);
  assert.equal(bodyA.devices[0].online, true);
  assert.equal(bodyA.devices[0].activeWindows, 2);
  assert.match(bodyA.devices[0].userAgent, /iPhone/);
  assert.equal(Object.hasOwn(bodyA.devices[0], 'tokenHash'), false);

  assert.equal(bodyA.devices[1].deviceId, a2.deviceId);
  assert.equal(bodyA.devices[1].online, false);
  assert.equal(bodyA.devices[1].activeWindows, 0);
  assert.equal(Object.hasOwn(bodyA.devices[1], 'tokenHash'), false);

  // Host B's device must never appear in Host A's response, and vice versa.
  assert.equal(
    bodyA.devices.some((device) => device.deviceId === b1.deviceId),
    false,
  );

  const respB = await fetch(`${base}/api/host/devices`, { headers: HOST_B_HEADERS });
  assert.equal(respB.status, 200);
  const bodyB = await respB.json();
  assert.equal(bodyB.hostId, HOST_B_ID);
  assert.deepEqual(
    bodyB.devices.map((device) => ({
      deviceId: device.deviceId,
      online: device.online,
      activeWindows: device.activeWindows,
    })),
    [{ deviceId: b1.deviceId, online: true, activeWindows: 1 }],
  );
});

test('DELETE /api/host/devices/:id enforces tenant isolation and immediately drops live sessions', async (t) => {
  const { relay, base, wsBase } = await startRelay(t);
  await connectHost(t, wsBase, HOST_A_ID, HOST_A_TOKEN);
  await connectHost(t, wsBase, HOST_B_ID, HOST_B_TOKEN);

  const a1 = await pairAndConnectClient(t, base, wsBase, HOST_A_HEADERS, { clientId: 'a1-win1' });
  const a1Win2 = await connectWithToken(t, wsBase, a1.token, { clientId: 'a1-win2' });
  const a2 = await pairAndConnectClient(t, base, wsBase, HOST_A_HEADERS, { clientId: 'a2-win1' });
  const b1 = await pairAndConnectClient(t, base, wsBase, HOST_B_HEADERS, { clientId: 'b1-win1' });

  // Host A trying to revoke Host B's device gets 404 device_not_found — identical to missing device.
  const crossTenant = await fetch(`${base}/api/host/devices/${encodeURIComponent(b1.deviceId)}`, {
    method: 'DELETE',
    headers: HOST_A_HEADERS,
  });
  const missing = await fetch(`${base}/api/host/devices/device-does-not-exist`, {
    method: 'DELETE',
    headers: HOST_A_HEADERS,
  });
  assert.equal(crossTenant.status, 404);
  assert.equal(missing.status, 404);
  assert.deepEqual(await crossTenant.json(), await missing.json());

  // Trailing slash with empty device id must not revoke anything.
  const trailingSlash = await fetch(`${base}/api/host/devices/`, {
    method: 'DELETE',
    headers: HOST_A_HEADERS,
  });
  assert.equal(trailingSlash.status, 404);
  assert.equal((await trailingSlash.json()).code, 'device_not_found');

  // Malformed URI encoding returns 400 rather than crashing.
  const badEncoding = await fetch(`${base}/api/host/devices/%E0%A4%A`, {
    method: 'DELETE',
    headers: HOST_A_HEADERS,
  });
  assert.equal(badEncoding.status, 400);

  // Revoking Host A's own device drops BOTH of its open WS sessions immediately.
  const win1Closed = new Promise((resolve) => a1.ws.once('close', resolve));
  const win2Closed = new Promise((resolve) => a1Win2.once('close', resolve));
  const revoked = await fetch(`${base}/api/host/devices/${encodeURIComponent(a1.deviceId)}`, {
    method: 'DELETE',
    headers: HOST_A_HEADERS,
  });
  assert.equal(revoked.status, 200);
  assert.deepEqual(await revoked.json(), {
    ok: true,
    deviceId: a1.deviceId,
    disconnected: 2,
  });
  await Promise.all([win1Closed, win2Closed]);

  // Revoked token cannot reconnect.
  const retry = await openWebSocket(`${wsBase}/ws/client`);
  t.onTestFinished(() => retry.terminate());
  const refusal = nextJson(retry, (message) => message.type === 'error');
  retry.send(JSON.stringify({ type: 'hello', protocol: 1, token: a1.token, cols: 80, rows: 24 }));
  assert.equal((await refusal).code, 'auth_required');

  // Host A's other device and Host B's device stay live and unaffected.
  assert.equal(relay.clients.size, 2);
  assert.equal(a2.ws.readyState, 1);
  assert.equal(b1.ws.readyState, 1);

  // Second revoke on same device returns 404.
  const second = await fetch(`${base}/api/host/devices/${encodeURIComponent(a1.deviceId)}`, {
    method: 'DELETE',
    headers: HOST_A_HEADERS,
  });
  assert.equal(second.status, 404);
  assert.equal((await second.json()).code, 'device_not_found');
});

test('DELETE /api/host/devices revokes all devices for that host only and drops their sessions', async (t) => {
  const { relay, base, wsBase } = await startRelay(t);
  await connectHost(t, wsBase, HOST_A_ID, HOST_A_TOKEN);
  await connectHost(t, wsBase, HOST_B_ID, HOST_B_TOKEN);

  const a1 = await pairAndConnectClient(t, base, wsBase, HOST_A_HEADERS, { clientId: 'a1' });
  const a1SecondTab = await connectWithToken(t, wsBase, a1.token, { clientId: 'a1-tab2' });
  const a2 = await pairAndConnectClient(t, base, wsBase, HOST_A_HEADERS, { clientId: 'a2' });
  const a2Close = new Promise((resolve) => a2.ws.once('close', resolve));
  a2.ws.close();
  await a2Close;

  const b1 = await pairAndConnectClient(t, base, wsBase, HOST_B_HEADERS, { clientId: 'b1' });

  const c1 = new Promise((resolve) => a1.ws.once('close', resolve));
  const c2 = new Promise((resolve) => a1SecondTab.once('close', resolve));
  const response = await fetch(`${base}/api/host/devices`, {
    method: 'DELETE',
    headers: HOST_A_HEADERS,
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    ok: true,
    revokedCount: 2,
    disconnected: 2,
  });
  await Promise.all([c1, c2]);

  // Host A now has 0 paired devices; both tokens are dead.
  const afterA = await (
    await fetch(`${base}/api/host/devices`, { headers: HOST_A_HEADERS })
  ).json();
  assert.deepEqual(afterA, { ok: true, hostId: HOST_A_ID, devices: [] });

  for (const deadToken of [a1.token, a2.token]) {
    const ws = await openWebSocket(`${wsBase}/ws/client`);
    t.onTestFinished(() => ws.terminate());
    const err = nextJson(ws, (message) => message.type === 'error');
    ws.send(JSON.stringify({ type: 'hello', protocol: 1, token: deadToken, cols: 80, rows: 24 }));
    assert.equal((await err).code, 'auth_required');
  }

  // Host B's paired device and live WS session are completely untouched.
  assert.equal(relay.clients.size, 1);
  assert.equal(b1.ws.readyState, 1);
  const afterB = await (
    await fetch(`${base}/api/host/devices`, { headers: HOST_B_HEADERS })
  ).json();
  assert.equal(afterB.devices.length, 1);
  assert.equal(afterB.devices[0].deviceId, b1.deviceId);
  assert.equal(afterB.devices[0].online, true);

  // Calling revoke-all when no devices remain succeeds with zeros.
  const again = await fetch(`${base}/api/host/devices`, {
    method: 'DELETE',
    headers: HOST_A_HEADERS,
  });
  assert.equal(again.status, 200);
  assert.deepEqual(await again.json(), { ok: true, revokedCount: 0, disconnected: 0 });
});

test('enrolled host can list and revoke its devices even while host connector is offline', async (t) => {
  const { base, wsBase } = await startRelay(t);
  const hostWs = await connectHost(t, wsBase, HOST_A_ID, HOST_A_TOKEN);
  const client = await pairAndConnectClient(t, base, wsBase, HOST_A_HEADERS);

  // Disconnect the host connector completely.
  const hostClosed = new Promise((resolve) => hostWs.once('close', resolve));
  hostWs.close();
  await hostClosed;

  const list = await (await fetch(`${base}/api/host/devices`, { headers: HOST_A_HEADERS })).json();
  assert.equal(list.devices.length, 1);
  assert.equal(list.devices[0].deviceId, client.deviceId);
  assert.equal(list.devices[0].online, false);

  const del = await fetch(`${base}/api/host/devices/${encodeURIComponent(client.deviceId)}`, {
    method: 'DELETE',
    headers: HOST_A_HEADERS,
  });
  assert.equal(del.status, 200);
  assert.deepEqual(await del.json(), { ok: true, deviceId: client.deviceId, disconnected: 0 });
});

test('host device routes are rate-limited per client address', async (t) => {
  const { base } = await startRelay(t, { trustProxy: true });
  for (let i = 0; i < 60; i += 1) {
    const response = await fetch(`${base}/api/host/devices`, {
      headers: { 'X-Forwarded-For': `198.51.100.${i % 50}, 203.0.113.9` },
    });
    assert.equal(response.status, 401);
  }
  const limited = await fetch(`${base}/api/host/devices`, {
    headers: { 'X-Forwarded-For': '198.51.100.99, 203.0.113.9' },
  });
  assert.equal(limited.status, 429);
  assert.equal((await limited.json()).code, 'rate_limited');
});
