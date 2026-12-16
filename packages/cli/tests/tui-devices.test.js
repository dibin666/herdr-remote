// Render and keyboard interaction tests for the TUI Devices screen.

process.env.HERDR_REMOTE_UPDATE_CHECK = '0';

import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { WebSocket } from 'ws';
import { RelayServer } from 'herdr-remote-relay';
import { createTranslator } from '../src/i18n/index.js';
import { ensureRuntime } from '../src/runtime.js';
import { isolateState, tempDir } from './helpers.js';

const settle = (ms = 50) => new Promise((resolve) => setTimeout(resolve, ms));

async function mount(element) {
  const { render } = await import('ink-testing-library');
  const instance = render(element);
  await settle(60);
  return instance;
}

function makeCtx(locale = 'en') {
  const t = createTranslator(locale);
  const notices = [];
  const ctx = {
    t,
    locale,
    config: { relay: { mode: 'local', port: 8787 }, ui: { language: locale } },
    draft: { relay: { mode: 'local', port: 8787 }, ui: { language: locale } },
    status: null,
    runtime: { hostId: 'host-test', hostToken: 'host-token-1234567890' },
    busy: false,
    dirty: false,
    editingId: null,
    updateDraft: () => {},
    reloadConfig: () => {},
    setEditing: () => {},
    notify: (notice, level = 'info') => {
      const text = typeof notice === 'function' ? notice(t) : notice;
      notices.push({ text, level });
      ctx.message = { text, level };
    },
    run: (task) => {
      void Promise.resolve().then(task);
    },
    refresh: () => {},
    message: null,
    updateCheck: null,
    setUpdateCheck: () => {},
  };
  return { ctx, notices };
}

function sampleDevices(now = Date.now()) {
  return [
    {
      deviceId: 'device-iphone',
      hostId: 'host-test',
      createdAt: new Date(now - 3_600_000).toISOString(),
      lastSeenAt: new Date(now - 10_000).toISOString(),
      expiresAt: now + 29 * 86_400_000,
      expiresAtIso: new Date(now + 29 * 86_400_000).toISOString(),
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Safari/604.1',
      lastIp: '203.0.113.5',
      online: true,
      activeWindows: 2,
    },
    {
      deviceId: 'device-mac',
      hostId: 'host-test',
      createdAt: new Date(now - 86_400_000).toISOString(),
      lastSeenAt: new Date(now - 3 * 3_600_000).toISOString(),
      expiresAt: now + 15 * 86_400_000,
      expiresAtIso: new Date(now + 15 * 86_400_000).toISOString(),
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) Chrome/125.0.0.0 Safari/537.36',
      lastIp: '198.51.100.8',
      online: false,
      activeWindows: 0,
    },
  ];
}

test('DevicesScreen renders online status, browser/OS, IP, last seen, and expiry in English and Chinese', async (t) => {
  const [{ DevicesScreen }, React] = await Promise.all([
    import('../src/tui/screens/Devices.tsx'),
    import('react'),
  ]);
  const list = sampleDevices();
  const api = {
    listDevices: async () => ({ ok: true, hostId: 'host-test', devices: list }),
    revokeDevice: async () => ({ ok: true, deviceId: '', disconnected: 0 }),
    revokeAllDevices: async () => ({ ok: true, revokedCount: 0, disconnected: 0 }),
  };

  const en = makeCtx('en');
  const enInst = await mount(React.createElement(DevicesScreen, { ctx: en.ctx, api }));
  t.onTestFinished(() => enInst.unmount());
  const enFrame = enInst.lastFrame();
  assert.match(enFrame, /Paired devices \(2\)/);
  assert.match(enFrame, /online \(2\)/);
  assert.match(enFrame, /iPhone · Safari/);
  assert.match(enFrame, /device-iphone/);
  assert.match(enFrame, /203\.0\.113\.5/);
  assert.match(enFrame, /in 29d/);
  assert.match(enFrame, /offline/);
  assert.match(enFrame, /macOS · Chrome/);
  assert.match(enFrame, /198\.51\.100\.8/);
  assert.match(enFrame, /3h ago/);

  const zh = makeCtx('zh');
  const zhInst = await mount(React.createElement(DevicesScreen, { ctx: zh.ctx, api }));
  t.onTestFinished(() => zhInst.unmount());
  const zhFrame = zhInst.lastFrame();
  assert.match(zhFrame, /已配对设备（2）/);
  assert.match(zhFrame, /在线 \(2\)/);
  assert.match(zhFrame, /离线/);
  assert.match(zhFrame, /3 小时前/);
  assert.match(zhFrame, /29 天后/);
});

test('DevicesScreen requires two-step confirmation to revoke a device and supports cancel and refresh', async (t) => {
  const [{ DevicesScreen }, React] = await Promise.all([
    import('../src/tui/screens/Devices.tsx'),
    import('react'),
  ]);
  let devices = sampleDevices();
  let listCalls = 0;
  const revoked = [];
  const api = {
    listDevices: async () => {
      listCalls += 1;
      return { ok: true, hostId: 'host-test', devices: [...devices] };
    },
    revokeDevice: async (deviceId) => {
      revoked.push(deviceId);
      devices = devices.filter((entry) => entry.deviceId !== deviceId);
      return { ok: true, deviceId, disconnected: 2 };
    },
    revokeAllDevices: async () => ({ ok: true, revokedCount: 0, disconnected: 0 }),
  };

  const { ctx, notices } = makeCtx('en');
  const inst = await mount(React.createElement(DevicesScreen, { ctx, api }));
  t.onTestFinished(() => inst.unmount());
  assert.equal(listCalls, 1);

  // Refresh via `r`.
  inst.stdin.write('r');
  await settle();
  assert.equal(listCalls, 2);

  // First Enter asks for confirmation without revoking.
  inst.stdin.write('\r');
  await settle();
  assert.equal(revoked.length, 0);
  assert.match(inst.lastFrame(), /Revoke "iPhone · Safari" \(device-iphone\)\?/);

  // Pressing `n` cancels without revoking.
  inst.stdin.write('n');
  await settle();
  assert.equal(revoked.length, 0);
  assert.doesNotMatch(inst.lastFrame(), /Press Enter or y to confirm/);

  // Move down to the second device, press `d` then `y` to revoke it.
  inst.stdin.write('\u001b[B');
  await settle();
  inst.stdin.write('d');
  await settle();
  assert.match(inst.lastFrame(), /Revoke "macOS · Chrome" \(device-mac\)\?/);
  inst.stdin.write('y');
  await settle(80);

  assert.deepEqual(revoked, ['device-mac']);
  assert.equal(devices.length, 1);
  assert.match(inst.lastFrame(), /Paired devices \(1\)/);
  assert.doesNotMatch(inst.lastFrame(), /macOS · Chrome/);
  assert.match(inst.lastFrame(), /Revoked device device-mac/);
  assert.ok(notices.some((entry) => entry.level === 'success' && /device-mac/.test(entry.text)));
});

test('DevicesScreen supports two-step confirmation for revoke-all and handles relay errors', async (t) => {
  const [{ DevicesScreen }, React] = await Promise.all([
    import('../src/tui/screens/Devices.tsx'),
    import('react'),
  ]);
  let devices = sampleDevices();
  let revokeAllCalls = 0;
  const api = {
    listDevices: async () => ({ ok: true, hostId: 'host-test', devices: [...devices] }),
    revokeDevice: async () => ({ ok: true, deviceId: '', disconnected: 0 }),
    revokeAllDevices: async () => {
      revokeAllCalls += 1;
      const count = devices.length;
      devices = [];
      return { ok: true, revokedCount: count, disconnected: 2 };
    },
  };

  const { ctx } = makeCtx('en');
  const inst = await mount(React.createElement(DevicesScreen, { ctx, api }));
  t.onTestFinished(() => inst.unmount());

  // Press `a` -> confirm banner appears, not yet revoked.
  inst.stdin.write('a');
  await settle();
  assert.equal(revokeAllCalls, 0);
  assert.match(inst.lastFrame(), /Revoke all 2 paired device\(s\)\?/);

  // Confirm with Enter -> revokes all and transitions to empty state.
  inst.stdin.write('\r');
  await settle(80);
  assert.equal(revokeAllCalls, 1);
  assert.match(inst.lastFrame(), /No paired devices for this workstation/);

  // Error state renders clear guidance when host is unenrolled.
  const failingApi = {
    listDevices: async () => {
      throw Object.assign(new Error('auth required'), {
        statusCode: 401,
        body: { code: 'host_auth_required' },
      });
    },
    revokeDevice: async () => ({ ok: true, deviceId: '', disconnected: 0 }),
    revokeAllDevices: async () => ({ ok: true, revokedCount: 0, disconnected: 0 }),
  };
  const errCtx = makeCtx('en');
  const errInst = await mount(
    React.createElement(DevicesScreen, { ctx: errCtx.ctx, api: failingApi }),
  );
  t.onTestFinished(() => errInst.unmount());
  assert.match(errInst.lastFrame(), /not enrolled on the relay yet/);
  assert.match(errInst.lastFrame(), /Press r to retry/);
});

test('App tab 3 lists live paired devices from a real relay and drops the WS on revoke', async (t) => {
  isolateState(t);
  const relayDir = tempDir(t, 'herdr-remote-tui-devices-relay-');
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
      auth: { pairingTtlMs: 60_000, deviceTtlMs: 86_400_000, maxDevices: 8 },
      cleanup: { intervalMs: 60_000, heartbeatIntervalMs: 60_000, staleAfterMs: 180_000 },
    },
    { stateFile: path.join(relayDir, 'relay-auth.json') },
  );
  const address = await relay.listen(0, '127.0.0.1');
  t.onTestFinished(() => relay.close());

  const runtime = ensureRuntime();
  fs.writeFileSync(
    path.join(process.env.HERDR_REMOTE_CONFIG_DIR, 'config.json'),
    JSON.stringify({ ui: { language: 'en' }, relay: { mode: 'local', port: address.port } }),
  );

  // Connect host and pair one browser window.
  const hostWs = new WebSocket(`ws://127.0.0.1:${address.port}/ws/host`);
  t.onTestFinished(() => hostWs.terminate());
  await new Promise((resolve, reject) => {
    hostWs.once('open', resolve);
    hostWs.once('error', reject);
  });
  const hostReady = new Promise((resolve) => {
    hostWs.on('message', (data) => {
      if (JSON.parse(data.toString()).type === 'host_ready') resolve();
    });
  });
  hostWs.send(
    JSON.stringify({
      type: 'host_hello',
      protocol: 1,
      hostId: runtime.hostId,
      token: runtime.hostToken,
    }),
  );
  await hostReady;

  const pairResp = await fetch(`http://127.0.0.1:${address.port}/api/pair/start`, {
    method: 'POST',
    headers: { 'X-Herdr-Host-Id': runtime.hostId, 'X-Herdr-Host-Token': runtime.hostToken },
  });
  const { code } = await pairResp.json();

  const clientWs = new WebSocket(`ws://127.0.0.1:${address.port}/ws/client`, {
    headers: { 'User-Agent': 'Mozilla/5.0 (Linux; Android 14) Chrome/125.0.0.0 Mobile' },
  });
  t.onTestFinished(() => clientWs.terminate());
  await new Promise((resolve, reject) => {
    clientWs.once('open', resolve);
    clientWs.once('error', reject);
  });
  let deviceId = '';
  const clientReady = new Promise((resolve) => {
    clientWs.on('message', (data) => {
      const msg = JSON.parse(data.toString());
      if (msg.type === 'paired') deviceId = msg.deviceId;
      if (msg.type === 'ready') resolve();
    });
  });
  clientWs.send(JSON.stringify({ type: 'hello', protocol: 1, pairCode: code, cols: 80, rows: 24 }));
  await clientReady;

  const [{ App }, React] = await Promise.all([import('../src/tui/index.tsx'), import('react')]);
  const instance = await mount(
    React.createElement(App, { initialLanguage: 'en', needsWizard: false }),
  );
  t.onTestFinished(() => instance.unmount());

  // Switch to tab 3 (Devices).
  instance.stdin.write('3');
  await settle(120);

  const frame = instance.lastFrame();
  assert.match(frame, /Paired devices \(1\)/);
  assert.match(frame, /Android · Chrome/);
  assert.match(frame, new RegExp(deviceId));
  assert.match(frame, /online/);

  // Two-step revoke via Enter -> Enter drops the live client WS immediately.
  const closed = new Promise((resolve) => clientWs.once('close', resolve));
  instance.stdin.write('\r');
  await settle();
  assert.match(instance.lastFrame(), /Press Enter or y to confirm/);
  instance.stdin.write('\r');
  await closed;
  await settle(120);

  assert.match(instance.lastFrame(), /No paired devices for this workstation/);
});
