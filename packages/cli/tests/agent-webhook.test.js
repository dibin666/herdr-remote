process.env.HERDR_REMOTE_UPDATE_CHECK = '0';
process.env.HERDR_CONFIG_PATH = os.devNull;

import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';

import { summarizeAgents } from '../src/agent-status.js';
import { DEFAULTS, loadConfig } from '../src/config.js';
import {
  DEFAULT_COOLDOWN_MS,
  MAX_COOLDOWN_MS,
  MAX_WEBHOOK_TARGETS,
  MIN_COOLDOWN_MS,
  hasActiveNotifications,
  validateNotificationsConfig,
  validateWebhookUrl,
} from '../src/notifications-config.js';
import { AgentWebhookDispatcher, sendTestNotification } from '../src/connector/agent-webhook.js';
import { splitCommandLine } from '../src/connector/agent-webhook-format.js';
import { HostConnector } from '../src/connector/host-connector.js';
import { createDraft, requiresRestart, saveDraft } from '../src/settings-model.js';
import { configPath } from '../src/paths.js';
import { isolateState, tempDir } from './helpers.js';

/** Start a local HTTP server that records every incoming webhook request. */
async function startWebhookServer(t, responder) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      let json = null;
      try {
        json = JSON.parse(rawBody);
      } catch {
        // Plain text bodies (e.g. ntfy) are not JSON.
      }
      const record = {
        method: req.method,
        url: req.url,
        headers: req.headers,
        rawBody,
        json,
      };
      requests.push(record);
      if (responder) {
        responder(record, res);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  t.onTestFinished(() => new Promise((resolve) => server.close(resolve)));
  return { baseUrl: `http://127.0.0.1:${port}`, requests };
}

function makeSummary(entries) {
  return summarizeAgents({
    agents: entries.map((entry) => ({
      pane_id: entry.paneId,
      workspace_id: entry.workspaceId ?? 'ws-main',
      agent: entry.agent ?? 'claude',
      agent_status: entry.status,
      terminal_title_stripped: entry.title ?? 'Working on task',
      focused: entry.focused ?? false,
    })),
  });
}

test('notifications config defaults are disabled and validate strictly', (t) => {
  isolateState(t);
  const fresh = loadConfig();
  assert.deepEqual(fresh.notifications, {
    enabled: false,
    events: ['blocked', 'done'],
    cooldownMs: DEFAULT_COOLDOWN_MS,
    onlyWhenNoClient: false,
    webhooks: [],
  });
  assert.equal(hasActiveNotifications(fresh.notifications), false);

  // Cooldown clamping and fallback.
  assert.equal(validateNotificationsConfig({ cooldownMs: 100 }).cooldownMs, MIN_COOLDOWN_MS);
  assert.equal(validateNotificationsConfig({ cooldownMs: 99_999_999 }).cooldownMs, MAX_COOLDOWN_MS);
  assert.equal(validateNotificationsConfig({ cooldownMs: 'nope' }).cooldownMs, DEFAULT_COOLDOWN_MS);
  assert.equal(validateNotificationsConfig({ cooldownMs: true }).cooldownMs, DEFAULT_COOLDOWN_MS);
  assert.equal(validateNotificationsConfig({ cooldownMs: 42_000 }).cooldownMs, 42_000);

  // Strict URL validation.
  assert.equal(
    validateWebhookUrl('https://hooks.example.com/abc?k=1'),
    'https://hooks.example.com/abc?k=1',
  );
  assert.equal(validateWebhookUrl('http://127.0.0.1:8080/hook'), 'http://127.0.0.1:8080/hook');
  assert.equal(validateWebhookUrl('ftp://example.com/hook'), null);
  assert.equal(validateWebhookUrl('file:///etc/passwd'), null);
  assert.equal(validateWebhookUrl('javascript:alert(1)'), null);
  assert.equal(validateWebhookUrl(`https://example.com/${'a'.repeat(2_050)}`), null);
  assert.equal(validateWebhookUrl('https://example.com/a\r\nb'), null);

  // Safe headers, target cap (max 8), numeric chatId, invalid URL filtering, command hook validation.
  const tenTargets = Array.from({ length: 10 }, (_, index) => ({
    id: 'dup',
    name: `Hook ${index + 1}`,
    enabled: true,
    format: index === 0 ? 'telegram' : 'generic',
    url: `https://example.com/hook/${index + 1}`,
    chatId: index === 0 ? -1001234567890 : undefined,
    headers:
      index === 0
        ? {
            'X-Custom': 'ok-value',
            Host: 'evil.example',
            'Content-Length': '999',
            Cookie: 'secret=1',
            'Bad\r\nHeader': 'x',
            'X-Inject': 'line1\r\nline2',
          }
        : undefined,
  }));
  const validated = validateNotificationsConfig({
    enabled: true,
    events: ['blocked', 'unknown', 'blocked'],
    onlyWhenNoClient: true,
    webhooks: [
      { id: 'bad', name: 'Bad', enabled: true, format: 'generic', url: 'ftp://nope.test' },
      ...tenTargets,
    ],
    command: '/usr/bin/env\nrm -rf /',
  });

  assert.equal(validated.enabled, true);
  assert.deepEqual(validated.events, ['blocked']);
  assert.equal(validated.onlyWhenNoClient, true);
  assert.equal(validated.webhooks.length, MAX_WEBHOOK_TARGETS);
  assert.equal(new Set(validated.webhooks.map((w) => w.id)).size, MAX_WEBHOOK_TARGETS);
  assert.equal(validated.webhooks[0].chatId, '-1001234567890');
  assert.deepEqual(validated.webhooks[0].headers, { 'X-Custom': 'ok-value' });
  assert.equal(validated.command, undefined, 'multiline command hooks are rejected');

  // saveDraft persists notifications, clears removed command, and flags restart.
  const before = createDraft(JSON.parse(JSON.stringify(DEFAULTS)));
  const after = createDraft(before);
  after.notifications.enabled = true;
  after.notifications.cooldownMs = 30_000;
  after.notifications.command = '/bin/true';
  after.notifications.webhooks = [
    {
      id: 'ntfy-1',
      name: 'My ntfy',
      enabled: true,
      format: 'ntfy',
      url: 'https://ntfy.sh/herdr-test-topic',
      token: 'tk_secret',
    },
  ];
  assert.equal(requiresRestart(before, after), true);
  saveDraft(after);

  const reloaded = loadConfig();
  assert.equal(reloaded.notifications.enabled, true);
  assert.equal(reloaded.notifications.cooldownMs, 30_000);
  assert.equal(reloaded.notifications.command, '/bin/true');
  assert.equal(reloaded.notifications.webhooks[0].token, 'tk_secret');

  const cleared = createDraft(reloaded);
  delete cleared.notifications.command;
  saveDraft(cleared);
  const rawSaved = JSON.parse(fs.readFileSync(configPath(), 'utf8'));
  assert.equal('command' in rawSaved.notifications, false);
});

test('dispatcher silences startup snapshot, detects genuine transitions, and enforces per-event cooldown', async (t) => {
  const { baseUrl, requests } = await startWebhookServer(t);
  let clock = 1_000_000;

  const dispatcher = new AgentWebhookDispatcher({
    hostId: 'host-abc',
    hostname: 'workstation-1',
    now: () => clock,
    config: {
      enabled: true,
      events: ['blocked', 'done'],
      cooldownMs: 15_000,
      onlyWhenNoClient: false,
      webhooks: [
        {
          id: 'gen',
          name: 'Generic',
          enabled: true,
          format: 'generic',
          url: `${baseUrl}/generic`,
        },
      ],
    },
  });

  // 1. Startup snapshot already has blocked & done agents -> MUST NOT notify.
  await dispatcher.handleSummary(
    makeSummary([
      { paneId: 'w1:p1', status: 'blocked', agent: 'claude', title: 'Old approval' },
      { paneId: 'w1:p2', status: 'done', agent: 'codex', title: 'Old result' },
      { paneId: 'w1:p3', status: 'working', agent: 'pi', title: 'Running build' },
    ]),
  );
  assert.equal(requests.length, 0, 'startup snapshot must not fire notifications');

  // 2. Unchanged status -> still silent.
  clock += 1_000;
  await dispatcher.handleSummary(
    makeSummary([
      { paneId: 'w1:p1', status: 'blocked', agent: 'claude', title: 'Old approval' },
      { paneId: 'w1:p2', status: 'done', agent: 'codex', title: 'Old result' },
      { paneId: 'w1:p3', status: 'working', agent: 'pi', title: 'Running build' },
    ]),
  );
  assert.equal(requests.length, 0);

  // 3. Genuine transition working -> blocked on p3 -> fires!
  clock += 1_000;
  await dispatcher.handleSummary(
    makeSummary([
      { paneId: 'w1:p1', status: 'blocked', agent: 'claude', title: 'Old approval' },
      { paneId: 'w1:p2', status: 'done', agent: 'codex', title: 'Old result' },
      {
        paneId: 'w1:p3',
        workspaceId: 'proj-api',
        status: 'blocked',
        agent: 'pi',
        title: 'Approve deploy',
      },
    ]),
  );
  assert.equal(requests.length, 1);
  assert.equal(requests[0].json.event, 'blocked');
  assert.equal(requests[0].json.agents.length, 1, 'only newly transitioned agent is reported');
  assert.equal(requests[0].json.agents[0].paneId, 'w1:p3');
  assert.match(requests[0].json.title, /workstation-1/);
  assert.match(requests[0].json.title, /pi/);
  assert.match(requests[0].json.body, /proj-api/);
  assert.match(requests[0].json.body, /Approve deploy/);
  assert.match(requests[0].json.body, /Herdr Remote/);

  // 4. Another blocked transition within 15s cooldown -> suppressed!
  clock += 5_000;
  await dispatcher.handleSummary(
    makeSummary([
      { paneId: 'w1:p1', status: 'blocked', agent: 'claude', title: 'Old approval' },
      { paneId: 'w1:p2', status: 'done', agent: 'codex', title: 'Old result' },
      { paneId: 'w1:p3', status: 'blocked', agent: 'pi', title: 'Approve deploy' },
      { paneId: 'w1:p4', status: 'blocked', agent: 'claude', title: 'Second block' },
    ]),
  );
  assert.equal(requests.length, 1, 'blocked event within cooldown is suppressed');

  // 5. Independent per-event cooldown: `done` transition fires even while `blocked` is cooling down!
  clock += 1_000;
  await dispatcher.handleSummary(
    makeSummary([{ paneId: 'w1:p3', status: 'done', agent: 'pi', title: 'Deploy done' }]),
  );
  assert.equal(requests.length, 2, 'done event has its own independent cooldown');
  assert.equal(requests[1].json.event, 'done');

  // 6. After blocked cooldown elapses (>= 15_000ms since step 3), next blocked transition fires.
  clock += 10_000; // total 16_000ms since step 3
  await dispatcher.handleSummary(
    makeSummary([{ paneId: 'w1:p3', status: 'blocked', agent: 'pi', title: 'Need input again' }]),
  );
  assert.equal(requests.length, 3);
  assert.equal(requests[2].json.event, 'blocked');
});

test('onlyWhenNoClient suppresses notifications while a client is attached without replaying later', async (t) => {
  const { baseUrl, requests } = await startWebhookServer(t);
  let clients = 1;
  let clock = 100_000;

  const dispatcher = new AgentWebhookDispatcher({
    hostId: 'host-1',
    hostname: 'devbox',
    getClientCount: () => clients,
    now: () => clock,
    config: {
      enabled: true,
      events: ['blocked', 'done'],
      cooldownMs: 1_000,
      onlyWhenNoClient: true,
      webhooks: [
        { id: 'w1', name: 'Hook', enabled: true, format: 'generic', url: `${baseUrl}/hook` },
      ],
    },
  });

  await dispatcher.handleSummary(makeSummary([{ paneId: 'p1', status: 'working' }]));
  clock += 2_000;
  // Transition happens while browser is connected -> suppressed.
  await dispatcher.handleSummary(makeSummary([{ paneId: 'p1', status: 'blocked' }]));
  assert.equal(requests.length, 0);

  // Browser disconnects -> existing blocked state must NOT replay.
  clients = 0;
  clock += 2_000;
  await dispatcher.handleSummary(makeSummary([{ paneId: 'p1', status: 'blocked' }]));
  assert.equal(requests.length, 0);

  // New transition while disconnected -> delivers!
  clock += 2_000;
  await dispatcher.handleSummary(makeSummary([{ paneId: 'p1', status: 'done' }]));
  assert.equal(requests.length, 1);
  assert.equal(requests[0].json.event, 'done');
});

test('all six webhook providers format payloads and headers cleanly against HTTP server', async (t) => {
  const { baseUrl, requests } = await startWebhookServer(t);
  let clock = 500_000;

  const dispatcher = new AgentWebhookDispatcher({
    hostId: 'host-fmt',
    hostname: 'studio-mac',
    now: () => clock,
    config: {
      enabled: true,
      events: ['blocked', 'done'],
      cooldownMs: 1_000,
      onlyWhenNoClient: false,
      webhooks: [
        {
          id: 't-generic',
          name: 'Generic',
          enabled: true,
          format: 'generic',
          url: `${baseUrl}/generic`,
          token: 'gen-tok',
          headers: { 'X-Team': 'infra' },
        },
        {
          id: 't-ntfy',
          name: 'Ntfy',
          enabled: true,
          format: 'ntfy',
          url: `${baseUrl}/ntfy`,
          token: 'ntfy-tok',
        },
        {
          id: 't-bark',
          name: 'Bark',
          enabled: true,
          format: 'bark',
          url: `${baseUrl}/bark`,
        },
        {
          id: 't-feishu',
          name: 'Feishu',
          enabled: true,
          format: 'feishu',
          url: `${baseUrl}/feishu`,
        },
        {
          id: 't-dingtalk',
          name: 'DingTalk',
          enabled: true,
          format: 'dingtalk',
          url: `${baseUrl}/dingtalk`,
        },
        {
          id: 't-telegram',
          name: 'Telegram',
          enabled: true,
          format: 'telegram',
          url: `${baseUrl}/telegram`,
          chatId: '-100998877',
        },
        {
          id: 't-disabled',
          name: 'Disabled',
          enabled: false,
          format: 'generic',
          url: `${baseUrl}/disabled`,
        },
      ],
    },
  });

  // Startup baseline.
  await dispatcher.handleSummary(makeSummary([{ paneId: 'p1', status: 'working' }]));

  // Trigger blocked event.
  clock += 2_000;
  await dispatcher.handleSummary(
    makeSummary([
      {
        paneId: 'p1',
        workspaceId: 'ws-1',
        agent: 'claude',
        status: 'blocked',
        title: 'Run tests?',
      },
    ]),
  );

  assert.equal(requests.length, 6, 'disabled target must not be called');
  const byPath = (pathname) => requests.find((req) => req.url === pathname);

  const generic = byPath('/generic');
  assert.equal(generic.headers.authorization, 'Bearer gen-tok');
  assert.equal(generic.headers['x-team'], 'infra');
  assert.equal(generic.json.event, 'blocked');
  assert.equal(generic.json.hostId, 'host-fmt');
  assert.equal(generic.json.hostname, 'studio-mac');
  assert.equal(typeof generic.json.timestamp, 'string');
  assert.equal(generic.json.counts.blocked, 1);
  assert.equal(generic.json.agents[0].agent, 'claude');
  assert.match(generic.json.title, /studio-mac/);
  assert.match(generic.json.body, /ws-1/);

  const ntfy = byPath('/ntfy');
  assert.equal(ntfy.headers.authorization, 'Bearer ntfy-tok');
  assert.equal(ntfy.headers.priority, 'high');
  assert.match(ntfy.headers.title, /studio-mac/);
  assert.match(ntfy.headers.tags, /warning/);
  assert.match(ntfy.rawBody, /Run tests\?/);

  const bark = byPath('/bark');
  assert.equal(bark.json.group, 'herdr-remote');
  assert.equal(bark.json.level, 'timeSensitive');
  assert.match(bark.json.title, /studio-mac/);
  assert.match(bark.json.body, /Run tests\?/);

  const feishu = byPath('/feishu');
  assert.equal(feishu.json.msg_type, 'text');
  assert.match(feishu.json.content.text, /studio-mac/);
  assert.match(feishu.json.content.text, /Run tests\?/);

  const dingtalk = byPath('/dingtalk');
  assert.equal(dingtalk.json.msgtype, 'text');
  assert.match(dingtalk.json.text.content, /studio-mac/);
  assert.match(dingtalk.json.text.content, /Run tests\?/);

  const telegram = byPath('/telegram');
  assert.equal(telegram.json.chat_id, '-100998877');
  assert.match(telegram.json.text, /studio-mac/);
  assert.match(telegram.json.text, /Run tests\?/);

  // Trigger done event to verify priority/level differences and non-ASCII ntfy title encoding.
  requests.length = 0;
  clock += 2_000;
  await dispatcher.handleSummary(
    makeSummary([
      { paneId: 'p1', workspaceId: 'ws-1', agent: '助手', status: 'done', title: '构建完成' },
    ]),
  );
  assert.equal(byPath('/ntfy').headers.priority, 'default');
  assert.match(
    byPath('/ntfy').headers.title,
    /^=\?UTF-8\?B\?/,
    'non-ASCII ntfy title uses RFC 2047',
  );
  assert.equal(byPath('/bark').json.level, 'active');
});

test('network failures and HTTP errors log concisely and never crash or leak tokens', async (t) => {
  const { baseUrl } = await startWebhookServer(t, (_req, res) => {
    res.writeHead(502);
    res.end('bad gateway');
  });
  const logs = [];
  const dispatcher = new AgentWebhookDispatcher({
    hostId: 'host-err',
    hostname: 'box',
    timeoutMs: 150,
    log: (line) => logs.push(line),
    config: {
      enabled: true,
      events: ['blocked'],
      cooldownMs: 1_000,
      onlyWhenNoClient: false,
      webhooks: [
        {
          id: 'failing',
          name: 'FailingHook',
          enabled: true,
          format: 'generic',
          url: `${baseUrl}/fail`,
          token: 'super-secret-token-xyz',
        },
        {
          id: 'dead',
          name: 'DeadPort',
          enabled: true,
          format: 'generic',
          url: 'http://127.0.0.1:1/unreachable',
          token: 'another-secret-xyz',
        },
      ],
    },
  });

  await dispatcher.handleSummary(makeSummary([{ paneId: 'p1', status: 'working' }]));
  const results = await dispatcher.handleSummary(
    makeSummary([{ paneId: 'p1', status: 'blocked' }]),
  );

  assert.equal(results.length, 2);
  assert.equal(
    results.every((r) => r.ok === false),
    true,
  );
  assert.ok(logs.some((line) => line.includes('FailingHook') && line.includes('HTTP 502')));
  assert.ok(logs.some((line) => line.includes('DeadPort')));
  assert.equal(
    logs.some(
      (line) => line.includes('super-secret-token-xyz') || line.includes('another-secret-xyz'),
    ),
    false,
    'logs must never expose webhook tokens',
  );
});

test('command hook executes without shell interpolation and passes safe HERDR_* env vars', async (t) => {
  const dir = tempDir(t, 'herdr-remote-cmd-hook-');
  const captureFile = path.join(dir, 'captured.json');
  const pwnFile = path.join(dir, 'pwned');
  const scriptFile = path.join(dir, 'hook script.mjs');

  fs.writeFileSync(
    scriptFile,
    `import fs from 'node:fs';
fs.writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify({
  event: process.env.HERDR_AGENT_EVENT,
  name: process.env.HERDR_AGENT_NAME,
  title: process.env.HERDR_AGENT_TITLE,
  count: process.env.HERDR_AGENT_COUNT,
  host: process.env.HERDR_HOST_NAME,
  workspace: process.env.HERDR_AGENT_WORKSPACE,
}));
`,
  );

  // Verify quote-aware tokenizer handles paths with spaces cleanly.
  const command = `"${process.execPath}" "${scriptFile}"`;
  assert.deepEqual(splitCommandLine(command), [process.execPath, scriptFile]);

  const maliciousTitle = `$(touch ${pwnFile}) \`touch ${pwnFile}\`; echo hi`;
  const dispatcher = new AgentWebhookDispatcher({
    hostId: 'host-cmd',
    hostname: 'build-node',
    config: {
      enabled: true,
      events: ['blocked'],
      cooldownMs: 1_000,
      onlyWhenNoClient: false,
      webhooks: [],
      command,
    },
  });

  await dispatcher.handleSummary(makeSummary([{ paneId: 'p1', status: 'working' }]));
  const results = await dispatcher.handleSummary(
    makeSummary([
      {
        paneId: 'p1',
        workspaceId: 'ws-sec',
        agent: 'claude',
        status: 'blocked',
        title: maliciousTitle,
      },
    ]),
  );

  assert.equal(results.length, 1);
  assert.equal(results[0].ok, true);
  assert.equal(
    fs.existsSync(pwnFile),
    false,
    'untrusted agent title must never be executed by a shell',
  );

  const captured = JSON.parse(fs.readFileSync(captureFile, 'utf8'));
  assert.equal(captured.event, 'blocked');
  assert.equal(captured.name, 'claude');
  assert.equal(captured.title, maliciousTitle.slice(0, 48));
  assert.equal(captured.count, '1');
  assert.equal(captured.host, 'build-node');
  assert.equal(captured.workspace, 'ws-sec');
});

test('HostConnector runs AgentWatch at clientCount=0 when webhooks are enabled without leaking relay WS traffic', async (t) => {
  const { baseUrl, requests } = await startWebhookServer(t);
  const dir = tempDir(t, 'herdr-remote-offline-watch-');
  let onEvent;
  let currentStatus = 'working';
  let reads = 0;

  const connector = new HostConnector({
    relayUrl: 'ws://127.0.0.1:1/ws/host',
    hostId: 'host-offline',
    hostToken: 'token-1234567890',
    lockPath: path.join(dir, 'connector.lock'),
    socketPath: path.join(dir, 'herdr.sock'),
    terminalPalette: null,
    terminalFont: null,
    loadTerminalFont: () => null,
    config: {
      ...JSON.parse(JSON.stringify(DEFAULTS)),
      cleanup: { intervalMs: 60_000, heartbeatIntervalMs: 60_000, staleAfterMs: 120_000 },
      notifications: {
        enabled: true,
        events: ['blocked', 'done'],
        cooldownMs: 1_000,
        onlyWhenNoClient: false,
        webhooks: [
          {
            id: 'offline-hook',
            name: 'Offline',
            enabled: true,
            format: 'generic',
            url: `${baseUrl}/offline`,
          },
        ],
      },
    },
    subscribeHerdr(_socketPath, _subscriptions, callback) {
      onEvent = callback;
      return { close() {} };
    },
    async requestHerdr() {
      reads += 1;
      return {
        snapshot: {
          agents: [
            {
              pane_id: 'w1:p1',
              workspace_id: 'w1',
              agent: 'claude',
              agent_status: currentStatus,
              terminal_title_stripped: 'Offline task',
            },
          ],
        },
      };
    },
  });
  t.onTestFinished(() => connector.stop());

  const sent = [];
  connector.ws = {
    readyState: WebSocket.OPEN,
    send(raw) {
      sent.push(JSON.parse(raw));
    },
    ping() {},
    close() {},
  };

  // Relay reports 0 connected browsers.
  connector.handleMessage(JSON.stringify({ type: 'host_ready', clientCount: 0 }));
  await new Promise((resolve) => setTimeout(resolve, 40));

  assert.equal(
    connector.agents.running,
    true,
    'AgentWatch must run at clientCount=0 when notifications are active',
  );
  assert.equal(reads, 1, 'initial baseline snapshot was read');
  assert.equal(requests.length, 0, 'startup baseline does not spam webhook');
  assert.equal(
    sent.filter((msg) => msg.type === 'agent_status').length,
    0,
    'must not leak agent_status messages over relay WS when clientCount=0',
  );

  // Agent transitions to blocked while phone is disconnected (clientCount=0).
  currentStatus = 'blocked';
  onEvent({ event: 'pane_agent_detected', data: { pane_id: 'w1:p1' } });
  await new Promise((resolve) => setTimeout(resolve, 260));

  assert.equal(requests.length, 1, 'webhook fired while clientCount=0');
  assert.equal(requests[0].json.event, 'blocked');
  assert.equal(
    sent.filter((msg) => msg.type === 'agent_status').length,
    0,
    'still zero agent_status WS traffic at clientCount=0',
  );

  // When a browser attaches (clientCount=1), the current summary is immediately forwarded.
  connector.setClientCount(1);
  const statusMessages = sent.filter((msg) => msg.type === 'agent_status');
  assert.equal(
    statusMessages.length,
    1,
    'attaching browser immediately receives current agent_status',
  );
  assert.equal(statusMessages[0].counts.blocked, 1);

  // When browser disconnects again (clientCount=0), watcher stays alive for offline alerts.
  connector.setClientCount(0);
  assert.equal(connector.agents.running, true);
  currentStatus = 'done';
  onEvent({ event: 'pane_agent_detected', data: { pane_id: 'w1:p1' } });
  await new Promise((resolve) => setTimeout(resolve, 260));

  assert.equal(requests.length, 2, 'subsequent done webhook fired after browser disconnected');
  assert.equal(requests[1].json.event, 'done');
  assert.equal(
    sent.filter((msg) => msg.type === 'agent_status').length,
    1,
    'no additional agent_status messages sent after clientCount returned to 0',
  );

  connector.stop();
  assert.equal(connector.agents.running, false, 'stop() shuts down AgentWatch');

  // With notifications disabled (default), AgentWatch stays stopped at clientCount=0.
  const quiet = new HostConnector({
    relayUrl: 'ws://127.0.0.1:1/ws/host',
    hostId: 'host-quiet',
    hostToken: 'token-1234567890',
    lockPath: path.join(dir, 'quiet.lock'),
    socketPath: path.join(dir, 'quiet.sock'),
    terminalPalette: null,
    terminalFont: null,
    loadTerminalFont: () => null,
    config: JSON.parse(JSON.stringify(DEFAULTS)),
  });
  t.onTestFinished(() => quiet.stop());
  quiet.handleMessage(JSON.stringify({ type: 'host_ready', clientCount: 0 }));
  assert.equal(quiet.agents.running, false);
});

test('sendTestNotification delivers immediately even while notifications.enabled is false', async (t) => {
  const { baseUrl, requests } = await startWebhookServer(t);
  const results = await sendTestNotification(
    {
      enabled: false,
      events: ['blocked'],
      cooldownMs: 15_000,
      onlyWhenNoClient: true,
      webhooks: [
        {
          id: 'test-bark',
          name: 'My Bark',
          enabled: true,
          format: 'bark',
          url: `${baseUrl}/bark-test`,
        },
      ],
    },
    { hostId: 'host-test', hostname: 'laptop' },
  );

  assert.equal(results.length, 1);
  assert.equal(results[0].ok, true);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].json.group, 'herdr-remote');
  assert.match(requests[0].json.title, /laptop/);
  assert.match(requests[0].json.title, /test notification/i);
});
