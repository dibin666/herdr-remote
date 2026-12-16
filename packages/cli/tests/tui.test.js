// Render tests for the Ink interface.
//
// vitest compiles the TypeScript/JSX sources directly.

// No test here may ask npm whether a newer herdr-remote exists.
process.env.HERDR_REMOTE_UPDATE_CHECK = '0';

import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { readRuntime, setRelayPassword } from '../src/runtime.js';
import { loadConfig } from '../src/config.js';
import { bindAddress } from '../src/relay-urls.js';
import { isolateState } from './helpers.js';

function loadTui() {
  return import('../src/tui/index.tsx');
}

function writeConfig(contents) {
  const target = path.join(process.env.HERDR_REMOTE_CONFIG_DIR, 'config.json');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, JSON.stringify(contents));
}

/** Mount a screen. The mouse layer degrades to keyboard-only without a provider. */
async function mount(element) {
  const { render } = await import('ink-testing-library');
  const instance = render(element);
  // Let the first effects (status fetch, Herdr version probe) settle.
  await new Promise((resolve) => setTimeout(resolve, 60));
  return instance;
}

test('the overview renders the service picture in English', async (t) => {
  isolateState(t);
  writeConfig({ ui: { language: 'en' }, relay: { mode: 'local', port: 8787 } });

  const [{ App }, React] = await Promise.all([loadTui(), import('react')]);
  const instance = await mount(
    React.createElement(App, { initialLanguage: 'en', needsWizard: false }),
  );
  t.onTestFinished(() => instance.unmount());

  const output = instance.lastFrame();
  assert.match(output, /Herdr Remote/);
  assert.match(output, /Overview/);
  assert.match(output, /Access mode/);
  assert.match(output, /This machine only/);
  assert.match(output, /http:\/\/127\.0\.0\.1:8787/);
});

test('the overview leaves out counts the relay no longer reports', async (t) => {
  const [{ Overview }, { createTranslator }, React] = await Promise.all([
    import('../src/tui/screens/Overview.tsx'),
    import('../src/i18n/index.js'),
    import('react'),
  ]);
  const status = (health) => ({
    mode: 'local',
    publicUrl: 'http://127.0.0.1:8787',
    relay: { local: true, alive: true, bind: '127.0.0.1', port: 8787, pid: 1, health },
    host: { alive: true, pid: 1, socketPath: '/tmp/herdr.sock', socketExists: true },
    keepalive: { manager: 'systemd', installed: true, active: true },
  });
  const ctx = (health) => ({
    t: createTranslator('en'),
    status: status(health),
    config: { relay: { mode: 'local' } },
  });

  // /healthz stopped counting hosts and browsers so it cannot tell an
  // unauthenticated caller who else is on the relay; a 0 here was a lie.
  const bare = await mount(
    React.createElement(Overview, { ctx: ctx({ ok: true, uptimeSeconds: 42 }) }),
  );
  t.onTestFinished(() => bare.unmount());
  assert.equal(/Workstations|Browsers/.test(bare.lastFrame()), false);
  assert.match(bare.lastFrame(), /Relay uptime/);

  const counted = await mount(
    React.createElement(Overview, {
      ctx: ctx({ ok: true, uptimeSeconds: 42, hosts: 2, clients: 3 }),
    }),
  );
  t.onTestFinished(() => counted.unmount());
  assert.match(counted.lastFrame(), /Workstations\s+2/);
  assert.match(counted.lastFrame(), /Browsers\s+3/);
});

test('the interface switches to Chinese from the saved preference', async (t) => {
  isolateState(t);
  writeConfig({ ui: { language: 'zh' }, relay: { mode: 'local', port: 8787 } });

  const [{ App }, React] = await Promise.all([loadTui(), import('react')]);
  const instance = await mount(
    React.createElement(App, { initialLanguage: null, needsWizard: false }),
  );
  t.onTestFinished(() => instance.unmount());

  const output = instance.lastFrame();
  assert.match(output, /概览/);
  assert.match(output, /访问方式/);
  assert.match(output, /仅本机/);
  assert.equal(/Access mode/.test(output), false);
});

test('an explicit language flag overrides the saved preference', async (t) => {
  isolateState(t);
  writeConfig({ ui: { language: 'zh' }, relay: { mode: 'local' } });

  const [{ App }, React] = await Promise.all([loadTui(), import('react')]);
  const instance = await mount(
    React.createElement(App, { initialLanguage: 'en', needsWizard: false }),
  );
  t.onTestFinished(() => instance.unmount());

  assert.match(instance.lastFrame(), /Access mode/);
});

test('every tab is reachable and titled', async (t) => {
  isolateState(t);
  writeConfig({ ui: { language: 'en' }, relay: { mode: 'local' } });

  const [{ App }, React] = await Promise.all([loadTui(), import('react')]);
  const instance = await mount(
    React.createElement(App, { initialLanguage: 'en', needsWizard: false }),
  );
  t.onTestFinished(() => instance.unmount());

  for (const label of [
    'Overview',
    'Pair a device',
    'Devices',
    'Services',
    'Relay',
    'Keep-alive',
    'Herdr',
    'Notifications',
    'Language & about',
  ]) {
    assert.match(instance.lastFrame(), new RegExp(label.replace(/[&]/g, '\\&')));
  }
});

test('the first-run wizard opens on the language step', async (t) => {
  isolateState(t);

  const [{ App }, React] = await Promise.all([loadTui(), import('react')]);
  const instance = await mount(
    React.createElement(App, { initialLanguage: 'en', needsWizard: true }),
  );
  t.onTestFinished(() => instance.unmount());

  const output = instance.lastFrame();
  assert.match(output, /First-time setup/);
  assert.match(output, /Choose language/);
  assert.match(output, /Step 1 of/);
  // The overview must not be reachable before the wizard is answered.
  assert.equal(/Access mode/.test(output), false);
});

test('the wizard walks language, access mode and finish', async (t) => {
  isolateState(t);

  const [{ App }, React] = await Promise.all([loadTui(), import('react')]);
  const instance = await mount(
    React.createElement(App, { initialLanguage: 'en', needsWizard: true }),
  );
  t.onTestFinished(() => instance.unmount());

  const settle = () => new Promise((resolve) => setTimeout(resolve, 40));

  instance.stdin.write('\r'); // accept the highlighted language
  await settle();
  assert.match(instance.lastFrame(), /Access mode/);
  assert.match(instance.lastFrame(), /Local network \/ Tailscale/);
  assert.match(instance.lastFrame(), /Self-hosted relay/);

  instance.stdin.write('\r'); // "This machine only"
  await settle();
  const finalFrame = instance.lastFrame();
  assert.match(finalFrame, /Finish/);
  assert.match(finalFrame, /Start services now/);
  assert.match(finalFrame, /Run in background/);
});

test('choosing the self-hosted relay adds the URL and credential steps', async (t) => {
  isolateState(t);

  const [{ App }, React] = await Promise.all([loadTui(), import('react')]);
  const instance = await mount(
    React.createElement(App, { initialLanguage: 'en', needsWizard: true }),
  );
  t.onTestFinished(() => instance.unmount());

  const settle = () => new Promise((resolve) => setTimeout(resolve, 40));

  instance.stdin.write('\r');
  await settle();
  instance.stdin.write('[B'); // down: local network
  instance.stdin.write('[B'); // down: official relay
  instance.stdin.write('[B'); // down: self-hosted relay
  await settle();
  assert.match(instance.lastFrame(), /Connect via self-hosted relay/);

  instance.stdin.write('\r');
  await settle();
  assert.match(instance.lastFrame(), /Relay server/);
  assert.match(instance.lastFrame(), /Relay URL/);
  assert.match(instance.lastFrame(), /Step 3 of 5/);
});

test('the Herdr screen shows the installed version and offers no plugin registration', async (t) => {
  isolateState(t);
  writeConfig({ ui: { language: 'en' }, relay: { mode: 'local' } });

  // A stand-in herdr that answers --version, old enough to draw the warning.
  const fake = path.join(process.env.HERDR_REMOTE_CONFIG_DIR, 'herdr');
  fs.writeFileSync(fake, '#!/bin/sh\necho "herdr 0.8.2"\n', { mode: 0o755 });
  const previous = process.env.HERDR_BIN_PATH;
  process.env.HERDR_BIN_PATH = fake;
  t.onTestFinished(() => {
    if (previous === undefined) delete process.env.HERDR_BIN_PATH;
    else process.env.HERDR_BIN_PATH = previous;
  });

  const [{ App }, React] = await Promise.all([loadTui(), import('react')]);
  const instance = await mount(
    React.createElement(App, { initialLanguage: 'en', needsWizard: false }),
  );
  t.onTestFinished(() => instance.unmount());

  instance.stdin.write('7'); // Herdr tab
  await new Promise((resolve) => setTimeout(resolve, 60));

  const output = instance.lastFrame();
  assert.match(output, /Socket path/);
  assert.match(output, /Herdr version/);
  assert.match(output, /0\.8\.2/);
  assert.match(output, /is older than/);
  // Registering changed nothing a user could see in Herdr, so it is not offered.
  assert.doesNotMatch(output, /Register as Herdr plugin|Unregister plugin|Plugin registration/);
});

test('the Herdr screen switches starting Herdr with herdr-remote, off by default', async (t) => {
  isolateState(t);
  writeConfig({ ui: { language: 'zh' }, relay: { mode: 'local' } });

  const [{ App }, React] = await Promise.all([loadTui(), import('react')]);
  const instance = await mount(
    React.createElement(App, { initialLanguage: 'zh', needsWizard: false }),
  );
  t.onTestFinished(() => instance.unmount());

  const settle = () => new Promise((resolve) => setTimeout(resolve, 40));
  instance.stdin.write('7'); // Herdr tab
  await settle();
  assert.match(instance.lastFrame(), /随服务启动 Herdr\s+\[ \] 关/);

  instance.stdin.write('\u001b[B'); // herdrArgs
  await settle();
  instance.stdin.write('\u001b[B'); // the switch
  await settle();
  // Selecting it explains what each position means.
  assert.match(instance.lastFrame(), /浏览器里确认后才启动/);

  instance.stdin.write('\r');
  await settle();
  assert.match(instance.lastFrame(), /随服务启动 Herdr\s+\[×\] 开/);
  assert.match(instance.lastFrame(), /有未保存修改/);
});

test('the relay screen offers a password only for a self-hosted relay', async (t) => {
  isolateState(t);
  writeConfig({
    ui: { language: 'en' },
    relay: { mode: 'remote', remoteUrl: 'wss://relay.example.com' },
  });

  const [{ App }, React] = await Promise.all([loadTui(), import('react')]);
  const instance = await mount(
    React.createElement(App, { initialLanguage: 'en', needsWizard: false }),
  );
  t.onTestFinished(() => instance.unmount());

  instance.stdin.write('5'); // jump to the Relay tab
  await new Promise((resolve) => setTimeout(resolve, 40));

  const output = instance.lastFrame();
  assert.match(output, /Relay settings/);
  assert.match(output, /Relay password/);
  assert.match(output, /not set \(public\)/);
  // The host token is a credential and is never rendered.
  const runtime = readRuntime();
  if (runtime.hostToken) assert.equal(output.includes(runtime.hostToken), false);
});

test('a local relay needs no password, so the field is not offered', async (t) => {
  isolateState(t);
  writeConfig({ ui: { language: 'en' }, relay: { mode: 'local' } });

  const [{ App }, React] = await Promise.all([loadTui(), import('react')]);
  const instance = await mount(
    React.createElement(App, { initialLanguage: 'en', needsWizard: false }),
  );
  t.onTestFinished(() => instance.unmount());

  instance.stdin.write('5');
  await new Promise((resolve) => setTimeout(resolve, 40));

  const output = instance.lastFrame();
  assert.match(output, /Relay settings/);
  assert.match(output, /Listen address/);
  assert.match(output, /127\.0\.0\.1:8787/);
  assert.equal(/Relay password/.test(output), false);
});

test('the relay screen commits an access-mode change to disk from its own row', async (t) => {
  // The reported failure: the relay was switched to the LAN and the services
  // restarted, but the relay kept binding loopback — every field here only
  // edits an in-memory draft, and the sole way to commit one was an
  // undocumented `s`, so the restart read the untouched file.
  isolateState(t);
  writeConfig({ ui: { language: 'en' }, relay: { mode: 'local', port: 8787 } });

  const [{ App }, React] = await Promise.all([loadTui(), import('react')]);
  const instance = await mount(
    React.createElement(App, { initialLanguage: 'en', needsWizard: false }),
  );
  t.onTestFinished(() => instance.unmount());

  const settle = () => new Promise((resolve) => setTimeout(resolve, 60));

  instance.stdin.write('5'); // Relay tab
  await settle();
  assert.match(instance.lastFrame(), /Save settings/);

  instance.stdin.write('\r'); // open the access-mode chooser
  await settle();
  instance.stdin.write('[B'); // Local network / Tailscale
  await settle();
  instance.stdin.write('\r');
  await settle();

  // Still only a draft: nothing has touched the file, and the screen says so.
  assert.match(instance.lastFrame(), /Unsaved changes/);
  assert.match(instance.lastFrame(), /Listen address/);
  assert.match(instance.lastFrame(), /0\.0\.0\.0:8787/);
  assert.equal(loadConfig().relay.mode, 'local');

  // Walk down to the Save row and activate it.
  for (let step = 0; step < 4; step += 1) {
    instance.stdin.write('[B');
    await settle();
  }
  assert.match(instance.lastFrame(), /▸ Save settings/);
  instance.stdin.write('\r');
  await settle();

  assert.equal(loadConfig().relay.mode, 'lan');
  assert.equal(bindAddress(loadConfig()), '0.0.0.0');
});

test('the services screen refuses to restart onto a stale configuration', async (t) => {
  isolateState(t);
  writeConfig({ ui: { language: 'en' }, relay: { mode: 'local', port: 8787 } });

  const [{ App }, React] = await Promise.all([loadTui(), import('react')]);
  const instance = await mount(
    React.createElement(App, { initialLanguage: 'en', needsWizard: false }),
  );
  t.onTestFinished(() => instance.unmount());

  const settle = () => new Promise((resolve) => setTimeout(resolve, 60));

  instance.stdin.write('5');
  await settle();
  instance.stdin.write('\r');
  await settle();
  instance.stdin.write('[B');
  await settle();
  instance.stdin.write('\r');
  await settle();

  instance.stdin.write('4'); // Services, with the draft still uncommitted
  await settle();
  assert.match(instance.lastFrame(), /unsaved changes/i);
});

// The official relay answers the "which relay" question by itself, so setup
// must not go on to ask for a URL: picking it lands straight on the last step.
test('the official relay is offered during setup and needs no further answers', async (t) => {
  isolateState(t);

  const [{ App }, React] = await Promise.all([loadTui(), import('react')]);
  const instance = await mount(
    React.createElement(App, { initialLanguage: 'en', needsWizard: true }),
  );
  t.onTestFinished(() => instance.unmount());

  const settle = () => new Promise((resolve) => setTimeout(resolve, 40));

  instance.stdin.write('\r');
  await settle();
  assert.match(instance.lastFrame(), /Official relay/);

  instance.stdin.write('[B'); // down: local network
  instance.stdin.write('[B'); // down: official relay
  await settle();
  assert.match(instance.lastFrame(), /Connect via official relay/);

  instance.stdin.write('\r');
  await settle();
  const frame = instance.lastFrame();
  assert.doesNotMatch(frame, /Relay URL/, 'the official relay URL is already known');
  // Three screens, and the counter has to say so: the official relay is a
  // remote relay, but it asks neither the URL nor the password question.
  assert.match(frame, /Step 3 of 3/);

  // The wizard commits the draft only on the final confirmation, which would
  // also start the services, so the flow above is what this test pins down.
  // The address it fills in is asserted separately, on the constant itself.
  const { OFFICIAL_RELAY_URL } = await import('../src/config.js');
  assert.equal(OFFICIAL_RELAY_URL, 'wss://herdr-remote.564616.xyz');
  assert.match(OFFICIAL_RELAY_URL, /^wss:\/\//, 'the official relay must be reached over TLS');
});

// Picking the official relay sets two fields at once. Each was applied through
// its own helper call, and because both started from the draft captured at the
// beginning of the render, the second committed the stale copy back over the
// first: the URL landed but the access mode silently stayed put.
test('choosing the official relay sets both the mode and the URL', async (t) => {
  isolateState(t);
  writeConfig({ ui: { language: 'en' }, relay: { mode: 'local' } });

  const [{ App }, React] = await Promise.all([loadTui(), import('react')]);
  const instance = await mount(
    React.createElement(App, { initialLanguage: 'en', needsWizard: false }),
  );
  t.onTestFinished(() => instance.unmount());

  const settle = () => new Promise((resolve) => setTimeout(resolve, 60));

  instance.stdin.write('5'); // Relay tab
  await settle();
  instance.stdin.write('\r'); // open the access-mode chooser
  await settle();
  assert.match(instance.lastFrame(), /Official relay/);

  instance.stdin.write('[B'); // local network
  instance.stdin.write('[B'); // official relay
  await settle();
  instance.stdin.write('\r');
  await settle();
  instance.stdin.write('s'); // save
  await settle();

  const saved = loadConfig();
  assert.equal(saved.relay.mode, 'remote', 'the access mode must survive the second field write');
  assert.equal(saved.relay.remoteUrl, 'wss://herdr-remote.564616.xyz');
});

// Choosing the official relay used to leave every row below it describing a
// self-hosted relay that merely happened to hold our address: the mode read
// "Self-hosted relay", the URL sat in an editable box, and a password field
// invited a credential the official relay does not take.
test('the official relay is shown as itself, with a fixed address and no password', async (t) => {
  isolateState(t);
  writeConfig({
    ui: { language: 'en' },
    relay: { mode: 'remote', remoteUrl: 'wss://herdr-remote.564616.xyz' },
  });

  const [{ App }, React] = await Promise.all([loadTui(), import('react')]);
  const instance = await mount(
    React.createElement(App, { initialLanguage: 'en', needsWizard: false }),
  );
  t.onTestFinished(() => instance.unmount());

  const settle = () => new Promise((resolve) => setTimeout(resolve, 60));

  instance.stdin.write('5'); // Relay tab
  await settle();

  const frame = instance.lastFrame();
  assert.match(frame, /Official relay/, 'the mode names the relay that is actually in use');
  assert.doesNotMatch(frame, /Self-hosted relay/);
  assert.match(
    frame,
    /wss:\/\/herdr-remote\.564616\.xyz\s+\(fixed\)/,
    'the address is stated, not offered for editing',
  );
  assert.doesNotMatch(frame, /Relay password/, 'the official relay takes no password');
  assert.match(frame, /no password is needed/);
});

test('switching from the official relay to a self-hosted one clears the address', async (t) => {
  isolateState(t);
  writeConfig({
    ui: { language: 'en' },
    relay: { mode: 'remote', remoteUrl: 'wss://herdr-remote.564616.xyz' },
  });

  const [{ App }, React] = await Promise.all([loadTui(), import('react')]);
  const instance = await mount(
    React.createElement(App, { initialLanguage: 'en', needsWizard: false }),
  );
  t.onTestFinished(() => instance.unmount());

  const settle = () => new Promise((resolve) => setTimeout(resolve, 60));

  instance.stdin.write('5'); // Relay tab
  await settle();
  instance.stdin.write('\r'); // open the access-mode chooser
  await settle();
  // The cursor starts on the current answer, which is the official relay.
  instance.stdin.write('\u001B[B'); // self-hosted relay, the next row down
  await settle();
  instance.stdin.write('\r');
  await settle();

  const frame = instance.lastFrame();
  assert.match(frame, /Self-hosted relay/);
  // The address belongs to our server, not to theirs: it is cleared, and the
  // field asks for one rather than presenting ours as if it were already set.
  assert.doesNotMatch(frame, /wss:\/\/herdr-remote\.564616\.xyz/);
  assert.match(frame, /Relay password/, 'a relay somebody else runs may need a password');
});

// A password is a credential for one particular relay. Switching to the
// official one, which takes none, used to leave the old self-hosted password in
// the runtime file — where the next connection would have sent it.
test('choosing the official relay drops the password typed for a self-hosted one', async (t) => {
  isolateState(t);
  writeConfig({
    ui: { language: 'en' },
    relay: { mode: 'remote', remoteUrl: 'wss://relay.example.com' },
  });

  setRelayPassword('self-hosted-secret');
  assert.equal(readRuntime().relayPassword, 'self-hosted-secret');

  const [{ App }, React] = await Promise.all([loadTui(), import('react')]);
  const instance = await mount(
    React.createElement(App, { initialLanguage: 'en', needsWizard: false }),
  );
  t.onTestFinished(() => instance.unmount());

  const settle = () => new Promise((resolve) => setTimeout(resolve, 60));

  instance.stdin.write('5'); // Relay tab
  await settle();
  instance.stdin.write('\r'); // open the access-mode chooser
  await settle();
  // The cursor starts on the current answer, the self-hosted relay.
  instance.stdin.write('\u001B[A'); // official relay, the row above
  await settle();
  instance.stdin.write('\r');
  await settle();

  assert.equal(readRuntime().relayPassword, '');
  const frame = instance.lastFrame();
  assert.match(frame, /Official relay/);
  assert.doesNotMatch(frame, /Relay password/);
  // The browser URL follows from the fixed address, so it is stated too.
  assert.match(frame, /https:\/\/herdr-remote\.564616\.xyz\s+\(fixed\)/);
});

test('opening the TUI checks for a newer release and says so where it opens', async (t) => {
  isolateState(t);
  writeConfig({ ui: { language: 'zh' }, relay: { mode: 'local' } });

  let checks = 0;
  const updateChecker = async () => {
    checks += 1;
    return {
      ok: true,
      current: '0.2.16',
      latest: '0.3.0',
      source: 'https://github.com/dibin666/herdr-remote/releases',
      updateAvailable: true,
    };
  };
  const [{ App }, React] = await Promise.all([loadTui(), import('react')]);
  const instance = await mount(
    React.createElement(App, { initialLanguage: 'zh', needsWizard: false, updateChecker }),
  );
  t.onTestFinished(() => instance.unmount());

  assert.equal(checks, 1);
  assert.match(instance.lastFrame(), /herdr-remote 0\.3\.0 已发布（当前 0\.2\.16）/);

  // The About tab starts from that answer instead of asking the user to check.
  instance.stdin.write('9');
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.match(instance.lastFrame(), /新版本 0\.3\.0 可用（按 Enter 安装）/);
});

test('a TUI that is up to date says nothing about updates', async (t) => {
  isolateState(t);
  writeConfig({ ui: { language: 'en' }, relay: { mode: 'local' } });

  const updateChecker = async () => ({
    ok: true,
    current: '0.3.0',
    latest: '0.3.0',
    updateAvailable: false,
  });
  const [{ App }, React] = await Promise.all([loadTui(), import('react')]);
  const instance = await mount(
    React.createElement(App, { initialLanguage: 'en', needsWizard: false, updateChecker }),
  );
  t.onTestFinished(() => instance.unmount());

  assert.doesNotMatch(instance.lastFrame(), /is out \(running/);
});

test('a notice already on screen changes language with the interface', async (t) => {
  isolateState(t);
  writeConfig({ ui: { language: 'en' }, relay: { mode: 'local', port: 8787 } });

  const [{ App }, React] = await Promise.all([loadTui(), import('react')]);
  const instance = await mount(
    React.createElement(App, { initialLanguage: null, needsWizard: false }),
  );
  t.onTestFinished(() => instance.unmount());
  const settle = () => new Promise((resolve) => setTimeout(resolve, 60));

  instance.stdin.write('9');
  await settle();
  instance.stdin.write('\u001b[B'); // 中文
  await settle();
  instance.stdin.write('\r');
  await settle();
  // Saving the choice is announced in the language just chosen.
  assert.match(instance.lastFrame(), /配置已保存至/);
  assert.equal(/Configuration saved/.test(instance.lastFrame()), false);

  instance.stdin.write('\u001b[B'); // English
  await settle();
  instance.stdin.write('\r');
  await settle();
  assert.match(instance.lastFrame(), /Configuration saved to/);
  assert.equal(/配置已保存至/.test(instance.lastFrame()), false);
});

test('the About tab names the bundled relay only where this machine runs it', async (t) => {
  isolateState(t);
  const [{ About }, { createTranslator }, { installedRelayVersion }, React] = await Promise.all([
    import('../src/tui/screens/About.tsx'),
    import('../src/i18n/index.js'),
    import('../src/updater.js'),
    import('react'),
  ]);
  const render = async (mode) => {
    const config = {
      relay: { mode, remoteUrl: 'https://relay.example.com' },
      ui: { language: 'en' },
    };
    const ctx = {
      t: createTranslator('en'),
      config,
      draft: config,
      status: null,
      editingId: null,
      message: null,
      updateCheck: null,
      notify: () => {},
      run: () => {},
      setUpdateCheck: () => {},
    };
    const instance = await mount(React.createElement(About, { ctx }));
    t.onTestFinished(() => instance.unmount());
    return instance.lastFrame();
  };

  const installed = installedRelayVersion().replace(/\./g, '\\.');
  assert.match(await render('local'), new RegExp(`Relay package\\s+${installed}`));
  assert.doesNotMatch(await render('remote'), /Relay package/);
});

test('the Notifications tab toggles settings, adds a webhook, saves, and sends a test alert', async (t) => {
  isolateState(t);
  writeConfig({ ui: { language: 'en' }, relay: { mode: 'local' } });

  const received = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      received.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      res.writeHead(200);
      res.end('ok');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const webhookUrl = `http://127.0.0.1:${server.address().port}/hook`;
  t.onTestFinished(() => new Promise((resolve) => server.close(resolve)));

  const [{ App }, React] = await Promise.all([loadTui(), import('react')]);
  const instance = await mount(
    React.createElement(App, { initialLanguage: 'en', needsWizard: false }),
  );
  t.onTestFinished(() => instance.unmount());
  const settle = () => new Promise((resolve) => setTimeout(resolve, 60));

  // Open Notifications tab (tab 8).
  instance.stdin.write('8');
  await settle();
  assert.match(instance.lastFrame(), /Agent notifications/);
  assert.match(instance.lastFrame(), /Enable notifications\s+\[ \] off/);

  // Toggle enabled -> on.
  instance.stdin.write('\r');
  await settle();
  assert.match(instance.lastFrame(), /Enable notifications\s+\[×\] on/);

  // Navigate to "Add webhook target" (past event:blocked, event:done, onlyWhenNoClient, cooldown, command).
  for (let step = 0; step < 6; step += 1) {
    instance.stdin.write('\u001b[B');
    await settle();
  }
  assert.match(instance.lastFrame(), /▸ Add webhook target/);
  instance.stdin.write('\r');
  await settle();
  assert.match(instance.lastFrame(), /Webhook URL/);

  // Move from format -> name -> url and enter the test server URL.
  instance.stdin.write('\u001b[B'); // name
  await settle();
  instance.stdin.write('\u001b[B'); // url
  await settle();
  instance.stdin.write('\r'); // start editing url
  await settle();
  instance.stdin.write(webhookUrl);
  await settle();
  instance.stdin.write('\r'); // submit url
  await settle();

  // Move from url -> token -> apply target.
  instance.stdin.write('\u001b[B'); // token
  await settle();
  instance.stdin.write('\u001b[B'); // apply
  await settle();
  instance.stdin.write('\r'); // add target
  await settle();

  assert.match(instance.lastFrame(), /Webhook targets \(1\/8\)/);

  // Save settings with `s`.
  instance.stdin.write('s');
  await settle();
  const saved = loadConfig();
  assert.equal(saved.notifications.enabled, true);
  assert.equal(saved.notifications.webhooks.length, 1);
  assert.equal(saved.notifications.webhooks[0].url, webhookUrl);

  // Move from the newly selected target row down to "Send test notification" (target -> add -> save -> test).
  for (let step = 0; step < 3; step += 1) {
    instance.stdin.write('\u001b[B');
    await settle();
  }
  assert.match(instance.lastFrame(), /▸ Send test notification/);
  instance.stdin.write('\r');
  await new Promise((resolve) => setTimeout(resolve, 150));

  assert.equal(received.length, 1, 'test notification button delivered to webhook server');
  assert.equal(received[0].event, 'blocked');
  assert.match(instance.lastFrame(), /Test notification delivered to 1 target\(s\)/);

  // Navigate back to the webhook target row and delete it with `d`.
  for (let step = 0; step < 3; step += 1) {
    instance.stdin.write('\u001b[A');
    await settle();
  }
  instance.stdin.write('d');
  await settle();
  assert.match(instance.lastFrame(), /Webhook targets \(0\/8\)/);
});
