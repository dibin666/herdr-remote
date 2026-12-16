import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { PROTOCOL_VERSION } from 'herdr-remote-relay/protocol';
import { RelayServer } from 'herdr-remote-relay';
import { test } from 'vitest';
import { parseArgs } from '../src/cli.js';
import { DEFAULTS } from '../src/config.js';
import { formatDoctorReport, redactSecrets, redactUrl, runDoctor } from '../src/doctor.js';
import {
  inspectNetworkInterfaces,
  runBoundedGatewayProbe,
  runBoundedIpv6Probe,
  runBoundedNatProbe,
} from '../src/doctor/network-probes.js';
import { createTranslator } from '../src/i18n/index.js';
import { tempDir } from './helpers.js';

const ENTRY_POINT = path.join(__dirname, '..', 'bin', 'herdr-remote.js');

function cloneDefaults() {
  return JSON.parse(JSON.stringify(DEFAULTS));
}

function makeHealthyDeps(t, overrides = {}) {
  const root = tempDir(t, 'herdr-doctor-');
  const cfgDir = path.join(root, 'config');
  const stDir = path.join(root, 'state');
  fs.mkdirSync(cfgDir, { mode: 0o700 });
  fs.mkdirSync(stDir, { mode: 0o700 });
  const cfgPath = path.join(cfgDir, 'config.json');
  const rtPath = path.join(stDir, 'runtime.json');
  fs.writeFileSync(cfgPath, JSON.stringify({ relay: { mode: 'remote' } }));
  fs.writeFileSync(rtPath, JSON.stringify({ hostId: 'host-1', hostToken: 'secret-token-xyz' }), {
    mode: 0o600,
  });

  let clock = 1_700_000_000_000;
  return {
    configPath: () => cfgPath,
    stateDir: () => stDir,
    runtimeStatePath: () => rtPath,
    readRuntime: () => ({ hostId: 'host-1', hostToken: 'secret-token-xyz' }),
    getKeepaliveStatus: () => ({
      manager: 'systemd',
      installed: true,
      active: true,
      enabled: true,
    }),
    findHerdr: () => ({ command: '/usr/local/bin/herdr', source: 'path', found: true }),
    getHerdrVersion: () => ({
      command: '/usr/local/bin/herdr',
      version: '0.9.6',
      raw: 'herdr 0.9.6',
      supported: true,
      ok: true,
    }),
    resolveSocketPath: () => '/tmp/herdr.sock',
    inspectSocket: () => ({ ok: true, path: '/tmp/herdr.sock' }),
    probeHerdrServer: async () => ({ state: 'running' }),
    isElevated: () => false,
    fetchJson: async (url) => {
      clock += 18;
      if (url.endsWith('/healthz')) {
        return { ok: true, version: '0.4.0', protocol: PROTOCOL_VERSION, uptimeSeconds: 120 };
      }
      if (url.endsWith('/api/info')) {
        return {
          ok: true,
          version: '0.4.0',
          protocol: PROTOCOL_VERSION,
          relayMode: 'remote',
          adminConfigured: true,
          adminPath: '/admin',
          adminStatusPath: '/api/admin/status',
          p2pEnabled: true,
          stunPort: 3478,
          stunAltPort: 3479,
          turnEnabled: true,
        };
      }
      throw new Error(`unexpected URL ${url}`);
    },
    getNetworkInterfaces: () => ({
      lo: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', internal: true }],
      eth0: [
        { address: '192.168.1.42', netmask: '255.255.255.0', family: 'IPv4', internal: false },
        {
          address: '2001:db8::42',
          netmask: 'ffff:ffff:ffff:ffff::',
          family: 'IPv6',
          internal: false,
        },
      ],
    }),
    probeNat: async () => ({
      natType: 'full_cone',
      mapping: 'endpoint_independent',
      filtering: 'open',
      stunReachable: true,
      stunServerCount: 3,
      rttMs: 24,
      divergentMappedIps: false,
      timedOut: false,
    }),
    probeIpv6: async () => ({ status: 'open', rttMs: 19, timedOut: false }),
    probeGateway: async () => ({
      gateway: '192.168.1.1',
      pcpAvailable: true,
      natPmpAvailable: false,
      upnpAvailable: true,
      upnpServiceType: 'urn:schemas-upnp-org:service:WANIPConnection:2',
      timedOut: false,
    }),
    getPalette: () => ({
      palette: {
        foreground: '#f8f8f2',
        background: '#282a36',
        cursor: '#f8f8f2',
        ansi: {
          black: '#21222c',
          red: '#ff5555',
          green: '#50fa7b',
          yellow: '#f1fa8c',
          blue: '#bd93f9',
          magenta: '#ff79c6',
          cyan: '#8be9fd',
          white: '#f8f8f2',
          brightBlack: '#6272a4',
          brightRed: '#ff6e6e',
          brightGreen: '#69ff94',
          brightYellow: '#ffffa5',
          brightBlue: '#d6acff',
          brightMagenta: '#ff92df',
          brightCyan: '#a4ffff',
          brightWhite: '#ffffff',
        },
      },
      source: 'env',
    }),
    loadHostFont: () => ({
      source: 'kitty',
      family: 'JetBrains Mono',
      sizePx: 14,
      faces: [
        {
          weight: 400,
          style: 'normal',
          format: 'woff2',
          path: '/fonts/jb.woff2',
          bytes: 1000,
          mtimeMs: 1,
          sha256: 'abc',
        },
      ],
      subsets: [
        {
          format: 'ttf',
          path: '/fonts/jb.ttf',
          bytes: 2000,
          mtimeMs: 1,
          weight: 400,
          style: 'normal',
        },
      ],
    }),
    now: () => clock,
    ...overrides,
  };
}

function findCheck(report, id) {
  const found = report.checks.find((c) => c.id === id);
  assert.ok(found, `missing check ${id}`);
  return found;
}

test('runDoctor reports all checks ok on a healthy setup and formats en + zh cleanly', async (t) => {
  const config = cloneDefaults();
  config.relay.mode = 'remote';
  config.relay.remoteUrl = 'wss://relay.example.com';

  const report = await runDoctor({
    config,
    nodeVersion: '22.14.0',
    platform: 'linux',
    arch: 'x64',
    version: '0.4.0',
    deps: makeHealthyDeps(t),
  });

  assert.equal(report.ok, true);
  assert.equal(report.summary.fail, 0);
  assert.equal(report.summary.warn, 0);
  assert.equal(report.summary.ok, 13);
  assert.equal(findCheck(report, 'relay.connectivity').details.rttMs, 18);
  assert.equal(findCheck(report, 'relay.p2p').details.stunPort, 3478);
  assert.equal(findCheck(report, 'relay.p2p').details.turnEnabled, true);
  assert.equal(findCheck(report, 'terminal.font').details.faceCount, 1);
  assert.equal(findCheck(report, 'terminal.font').details.subsetCount, 1);

  const enText = formatDoctorReport(report, createTranslator('en'));
  assert.match(enText, /Herdr Remote Doctor \(v0\.4\.0\)/);
  assert.match(enText, /Runtime & Environment:/);
  assert.match(enText, /\[OK\]/);
  assert.match(enText, /safe to paste into GitHub issues/);

  const zhReport = await runDoctor({
    config,
    t: createTranslator('zh'),
    nodeVersion: '22.14.0',
    platform: 'linux',
    arch: 'x64',
    version: '0.4.0',
    deps: makeHealthyDeps(t),
  });
  const zhText = formatDoctorReport(zhReport, createTranslator('zh'));
  assert.match(zhText, /Herdr Remote 诊断（v0\.4\.0）/);
  assert.match(zhText, /运行环境：|运行环境:/);
  assert.match(zhText, /网络与 NAT \/ P2P 就绪度/);
  assert.match(zhText, /自动脱敏/);
});

test('runDoctor reports failures and warnings with actionable fix suggestions across all categories', async (t) => {
  const config = cloneDefaults();
  config.relay.mode = 'remote';
  config.relay.remoteUrl = 'wss://relay.example.com';
  const baseDeps = makeHealthyDeps(t);
  // Make runtime.json group/world readable to trigger POSIX permission warning.
  fs.chmodSync(baseDeps.runtimeStatePath(), 0o644);

  const report = await runDoctor({
    config,
    nodeVersion: '20.11.0',
    platform: 'linux',
    arch: 'arm64',
    deps: {
      ...baseDeps,
      getKeepaliveStatus: () => ({
        manager: 'systemd',
        installed: true,
        active: false,
        enabled: true,
      }),
      getHerdrVersion: () => ({
        command: '/usr/local/bin/herdr',
        version: '0.9.4',
        raw: 'herdr 0.9.4',
        supported: false,
        ok: true,
      }),
      probeHerdrServer: async () => ({
        state: 'unavailable',
        elevated: true,
        reason: 'access denied',
      }),
      fetchJson: async (url) => {
        if (url.endsWith('/healthz')) {
          return { ok: true, version: '0.3.0', protocol: 99, uptimeSeconds: 10 };
        }
        return { ok: true, version: '0.3.0', protocol: 99, relayMode: 'remote', p2pEnabled: false };
      },
      probeNat: async () => ({
        natType: 'symmetric_sequential',
        portStride: 4,
        mapping: 'address_or_port_dependent',
        filtering: 'unknown',
        stunReachable: true,
        stunServerCount: 2,
        rttMs: 35,
        divergentMappedIps: false,
        timedOut: false,
      }),
      probeIpv6: async () => ({ status: 'firewalled', rttMs: 28, timedOut: false }),
      probeGateway: async () => ({
        gateway: '192.168.1.1',
        pcpAvailable: false,
        natPmpAvailable: false,
        upnpAvailable: false,
        timedOut: false,
      }),
      getPalette: () => ({ palette: null, source: 'none' }),
      loadHostFont: () => ({
        source: 'alacritty',
        family: 'Fira Code',
        faces: [],
        subsets: [],
      }),
    },
  });

  assert.equal(report.ok, false);
  assert.equal(findCheck(report, 'runtime.node').status, 'fail');
  assert.match(findCheck(report, 'runtime.node').suggestion, /Upgrade Node\.js/);
  assert.equal(findCheck(report, 'runtime.paths').status, 'warn');
  assert.match(findCheck(report, 'runtime.paths').suggestion, /chmod 600/);
  assert.equal(findCheck(report, 'runtime.keepalive').status, 'warn');
  assert.match(findCheck(report, 'runtime.keepalive').suggestion, /keepalive restart/);
  assert.equal(findCheck(report, 'herdr.binary').status, 'warn');
  assert.match(findCheck(report, 'herdr.binary').suggestion, /herdr update/);
  assert.equal(findCheck(report, 'herdr.server').status, 'fail');
  assert.match(findCheck(report, 'herdr.server').suggestion, /allow_unelevated_clients/);
  assert.equal(findCheck(report, 'relay.connectivity').status, 'fail');
  assert.match(findCheck(report, 'relay.connectivity').summary, /Protocol mismatch/);
  assert.equal(findCheck(report, 'relay.p2p').status, 'warn');
  assert.match(findCheck(report, 'relay.p2p').suggestion, /RELAY_P2P_ENABLED/);
  assert.equal(findCheck(report, 'network.nat').status, 'warn');
  assert.equal(findCheck(report, 'network.nat').details.portStride, 4);
  assert.equal(findCheck(report, 'network.ipv6').status, 'warn');
  assert.equal(findCheck(report, 'network.gateway').status, 'warn');
  assert.equal(findCheck(report, 'terminal.palette').status, 'warn');
  assert.equal(findCheck(report, 'terminal.font').status, 'warn');
});

test('inspectNetworkInterfaces detects IPv4/IPv6 Fake-IP, Clash/Mihomo TUN, and VPN interfaces', async (t) => {
  const raw = {
    lo: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', internal: true }],
    en0: [{ address: '192.168.10.20', netmask: '255.255.255.0', family: 'IPv4', internal: false }],
    utun4: [
      { address: '198.18.0.1', netmask: '255.254.0.0', family: 'IPv4', internal: false },
      {
        address: 'fdfe:dcba:9876::1',
        netmask: 'ffff:ffff:ffff::',
        family: 'IPv6',
        internal: false,
      },
    ],
    tailscale0: [
      { address: '100.64.12.34', netmask: '255.192.0.0', family: 'IPv4', internal: false },
    ],
    docker0: [{ address: '172.17.0.1', netmask: '255.255.0.0', family: 'IPv4', internal: false }],
  };

  const inspected = inspectNetworkInterfaces(raw);
  assert.equal(inspected.fakeIpDetected, true);
  assert.equal(inspected.fakeIpEntries.length, 2);
  assert.equal(inspected.vpnDetected, true);
  assert.deepEqual(inspected.vpnInterfaces, ['tailscale0']);
  assert.equal(inspected.interfaces.lan.length, 1);

  const report = await runDoctor({
    config: cloneDefaults(),
    deps: makeHealthyDeps(t, { getNetworkInterfaces: () => raw }),
  });
  const ifaceCheck = findCheck(report, 'network.interfaces');
  assert.equal(ifaceCheck.status, 'warn');
  assert.equal(ifaceCheck.details.fakeIpDetected, true);
  assert.match(ifaceCheck.summary, /198\.18\.0\.1/);
  assert.match(ifaceCheck.suggestion, /Clash\/Mihomo\/Sing-box/);
});

test('runDoctor and formatDoctorReport redact all secrets, tokens, passwords, and URL credentials', async (t) => {
  const hostSecret = 'super-host-token-987654321';
  const relayPass = 'ultra-relay-password-abc';
  const adminTok = 'admin-secret-token-zzz';
  const config = cloneDefaults();
  config.relay.mode = 'remote';
  config.relay.remoteUrl = `https://ops:${relayPass}@relay.example.com/?token=${adminTok}&pairCode=123456`;

  assert.equal(
    redactUrl(`https://ops:${relayPass}@relay.example.com/ws?token=${adminTok}`),
    'https://relay.example.com/ws?token=%5BREDACTED%5D',
  );
  assert.equal(
    redactSecrets(`Authorization: Bearer ${adminTok}\nRELAY_PASSWORD=${relayPass}`),
    'Authorization: [REDACTED]\nRELAY_PASSWORD=[REDACTED]',
  );

  const report = await runDoctor({
    config,
    env: { RELAY_ADMIN_TOKEN: adminTok, RELAY_PASSWORD: relayPass },
    deps: makeHealthyDeps(t, {
      readRuntime: () => ({ hostId: 'host-1', hostToken: hostSecret, relayPassword: relayPass }),
      fetchJson: async () => {
        throw new Error(
          `connect failed to https://ops:${relayPass}@relay.example.com Bearer ${adminTok} token=${hostSecret}`,
        );
      },
    }),
  });

  const serialized = JSON.stringify(report);
  const formatted = formatDoctorReport(report, createTranslator('en'));
  for (const secret of [hostSecret, relayPass, adminTok, '123456']) {
    assert.equal(serialized.includes(secret), false, `JSON report leaked secret: ${secret}`);
    assert.equal(formatted.includes(secret), false, `formatted output leaked secret: ${secret}`);
  }
  assert.match(serialized, /REDACTED/);
});

test('bounded probes and doctor checks strictly honour short timeouts and never hang', async (t) => {
  const never = () => new Promise(() => {});
  const startedAt = Date.now();
  const report = await runDoctor({
    config: cloneDefaults(),
    relayTimeoutMs: 40,
    natProbeTimeoutMs: 40,
    ipv6ProbeTimeoutMs: 40,
    gatewayTimeoutMs: 40,
    deps: makeHealthyDeps(t, {
      probeHerdrServer: async () => ({ state: 'stopped', stale: true }),
      fetchJson: async () => {
        throw new Error('request timed out after 40ms');
      },
      probeNat: () =>
        runBoundedNatProbe({
          relayStunHost: '192.0.2.1',
          relayStunPort: 3478,
          localPublicIps: [],
          timeoutMs: 40,
        }),
      probeIpv6: () =>
        runBoundedIpv6Probe({
          hasGlobalIpv6: true,
          relayStunHost: '2001:db8::1',
          relayStunPort: 3478,
          timeoutMs: 40,
        }),
      probeGateway: () =>
        runBoundedGatewayProbe({
          timeoutMs: 40,
          interfaces: {
            eth0: [
              {
                address: '192.168.99.2',
                netmask: '255.255.255.0',
                family: 'IPv4',
                internal: false,
              },
            ],
          },
        }),
    }),
  });
  const elapsedMs = Date.now() - startedAt;
  assert.ok(elapsedMs < 2_000, `bounded doctor took too long: ${elapsedMs}ms`);
  assert.equal(findCheck(report, 'herdr.server').status, 'warn');
  assert.equal(findCheck(report, 'herdr.server').details.stale, true);
  assert.equal(findCheck(report, 'relay.connectivity').status, 'fail');
  assert.equal(findCheck(report, 'network.nat').status, 'warn');

  // Also ensure `withTimeout` inside checkHerdrChecks guards a hung probeHerdrServer.
  const hungCheck = await runDoctor({
    config: cloneDefaults(),
    deps: makeHealthyDeps(t, {
      probeHerdrServer: never,
    }),
  });
  assert.equal(findCheck(hungCheck, 'herdr.server').status, 'fail');
  assert.match(findCheck(hungCheck, 'herdr.server').summary, /timed out/);
});

test('runDoctor probes a real local RelayServer and live Unix socket end-to-end', async (t) => {
  const dir = tempDir(t, 'herdr-doctor-live-');
  const relay = new RelayServer(
    {
      relay: { mode: 'local', host: '127.0.0.1', port: 0, publicUrl: 'http://127.0.0.1:0' },
    },
    { stateFile: path.join(dir, 'relay-auth.json') },
  );
  const addr = await relay.listen(0, '127.0.0.1');
  t.onTestFinished(() => relay.close());

  const socketPath = path.join(dir, 'herdr.sock');
  const sockServer = net.createServer((conn) => conn.end());
  await new Promise((resolve) => sockServer.listen(socketPath, resolve));
  t.onTestFinished(() => new Promise((resolve) => sockServer.close(() => resolve())));

  const config = cloneDefaults();
  config.relay.mode = 'local';
  config.relay.port = addr.port;
  config.herdr.socketPath = socketPath;

  const liveDeps = makeHealthyDeps(t);
  // Use the real HTTP client and real Herdr socket inspector/prober against live local servers.
  delete liveDeps.fetchJson;
  delete liveDeps.resolveSocketPath;
  delete liveDeps.inspectSocket;
  delete liveDeps.probeHerdrServer;

  const liveReport = await runDoctor({ config, deps: liveDeps });
  assert.equal(liveReport.ok, true);
  assert.equal(findCheck(liveReport, 'herdr.server').status, 'ok');
  assert.equal(findCheck(liveReport, 'relay.connectivity').status, 'ok');
  assert.equal(findCheck(liveReport, 'relay.connectivity').details.protocolCompatible, true);
  assert.equal(findCheck(liveReport, 'relay.p2p').status, 'ok');
});

test('runDoctor covers additional edge branches (invalid config, missing herdr, symmetric_random, udp_blocked, divergent STUN, IPv4-only, missing font)', async (t) => {
  const baseDeps = makeHealthyDeps(t);
  fs.writeFileSync(baseDeps.configPath(), '{broken json');

  const report = await runDoctor({
    config: cloneDefaults(),
    deps: {
      ...baseDeps,
      getKeepaliveStatus: () => ({
        manager: 'none',
        installed: false,
        active: false,
        enabled: false,
      }),
      findHerdr: () => ({ command: 'herdr', source: 'unresolved', found: false }),
      fetchJson: async (url) => {
        if (url.endsWith('/healthz')) {
          return { ok: true, version: '0.4.0', protocol: PROTOCOL_VERSION, uptimeSeconds: 5 };
        }
        throw new Error('HTTP 502');
      },
      getNetworkInterfaces: () => ({
        eth0: [
          { address: '192.168.1.10', netmask: '255.255.255.0', family: 'IPv4', internal: false },
        ],
      }),
      probeNat: async () => ({
        natType: 'symmetric_random',
        mapping: 'address_or_port_dependent',
        filtering: 'unknown',
        stunReachable: true,
        stunServerCount: 2,
        rttMs: 40,
        divergentMappedIps: false,
        timedOut: false,
      }),
      probeIpv6: async () => ({ status: 'none', timedOut: false }),
      probeGateway: async () => ({
        gateway: null,
        pcpAvailable: false,
        natPmpAvailable: false,
        upnpAvailable: false,
        timedOut: false,
      }),
      loadHostFont: () => null,
    },
  });

  assert.equal(findCheck(report, 'runtime.paths').status, 'fail');
  assert.equal(findCheck(report, 'runtime.keepalive').status, 'ok');
  assert.equal(findCheck(report, 'herdr.binary').status, 'fail');
  assert.equal(findCheck(report, 'relay.connectivity').status, 'warn');
  assert.equal(findCheck(report, 'relay.p2p').status, 'warn');
  assert.equal(findCheck(report, 'network.nat').status, 'warn');
  assert.match(findCheck(report, 'network.nat').summary, /symmetric_random/);
  assert.equal(findCheck(report, 'network.ipv6').status, 'ok');
  assert.equal(findCheck(report, 'network.gateway').status, 'warn');
  assert.equal(findCheck(report, 'terminal.font').status, 'warn');

  const divergentReport = await runDoctor({
    config: cloneDefaults(),
    deps: makeHealthyDeps(t, {
      probeNat: async () => ({
        natType: 'port_restricted',
        mapping: 'endpoint_independent',
        filtering: 'port_restricted',
        stunReachable: true,
        stunServerCount: 4,
        rttMs: 22,
        divergentMappedIps: true,
        timedOut: false,
      }),
    }),
  });
  assert.equal(findCheck(divergentReport, 'network.nat').status, 'warn');
  assert.match(findCheck(divergentReport, 'network.nat').summary, /split-tunnel/);

  const udpBlockedReport = await runDoctor({
    config: cloneDefaults(),
    deps: makeHealthyDeps(t, {
      getNetworkInterfaces: () => ({
        lo: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', internal: true }],
      }),
      probeNat: async () => ({
        natType: 'udp_blocked',
        mapping: 'unknown',
        filtering: 'unknown',
        stunReachable: false,
        stunServerCount: 0,
        divergentMappedIps: false,
        timedOut: false,
      }),
    }),
  });
  assert.equal(findCheck(udpBlockedReport, 'network.interfaces').status, 'fail');
  assert.equal(findCheck(udpBlockedReport, 'network.nat').status, 'warn');
  assert.match(findCheck(udpBlockedReport, 'network.nat').summary, /UDP\/STUN/);
});

test('CLI exposes doctor [--json] in help and argument parser', () => {
  assert.deepEqual(parseArgs(['doctor', '--json', '--lang', 'zh']), {
    positional: ['doctor'],
    flags: { json: true, lang: 'zh' },
  });

  const help = spawnSync(process.execPath, [ENTRY_POINT, '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /doctor \[--json\]/);
});
