import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import dgram from 'node:dgram';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'vitest';
import { CAPABILITY, PROTOCOL_VERSION } from '../src/protocol/index.js';
import { configWarnings, loadRelayConfig, resolveStunAltPort } from '../src/relay-config.js';
import { RelayServer } from '../src/relay-server.js';
import { decodeProbePacket, encodeProbeAck } from '../src/server/p2p-probe.js';
import {
  P2P_MAX_START_DELAY_MS,
  P2pObservationStore,
  buildPeerIceServers,
  computeStartDelays,
  selectP2pStrategy,
} from '../src/server/p2p-strategy.js';
import { nextJson, openWebSocket, postJson, relayConfig } from './helpers.js';

function relayTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'herdr-remote-relay-p2p-'));
  t.onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function getJson(url, headers = {}) {
  return fetch(url, { headers }).then((res) => res.json());
}

/** Find two consecutive free ephemeral UDP ports on 127.0.0.1 for dual-port STUN tests. */
async function reserveFreeUdpPair() {
  for (let attempt = 0; attempt < 25; attempt += 1) {
    const first = dgram.createSocket('udp4');
    await new Promise((resolve, reject) => {
      first.once('error', reject);
      first.bind(0, '127.0.0.1', resolve);
    });
    const port = first.address().port;
    const altPort = port + 1;
    if (altPort >= 65_535) {
      await new Promise((resolve) => first.close(() => resolve()));
      continue;
    }
    const second = dgram.createSocket('udp4');
    try {
      await new Promise((resolve, reject) => {
        second.once('error', reject);
        second.bind(altPort, '127.0.0.1', resolve);
      });
      await Promise.all([
        new Promise((resolve) => first.close(() => resolve())),
        new Promise((resolve) => second.close(() => resolve())),
      ]);
      return { port, altPort };
    } catch {
      await Promise.all([
        new Promise((resolve) => first.close(() => resolve())),
        new Promise((resolve) => {
          try {
            second.close(() => resolve());
          } catch {
            resolve();
          }
        }),
      ]);
    }
  }
  throw new Error('Could not find two consecutive free UDP ports');
}

const HOST_TOKEN = 'host-secret-token-123456';
const HOST_AUTH = { 'X-Herdr-Host-Id': 'host-rtc-1', 'X-Herdr-Host-Token': HOST_TOKEN };

async function connectWebRtcHost(wsBase, hostId = 'host-rtc-1') {
  const hostWs = await openWebSocket(`${wsBase}/ws/host`);
  const hostReadyP = nextJson(hostWs, (m) => m.type === 'host_ready');
  hostWs.send(
    JSON.stringify({
      type: 'host_hello',
      protocol: PROTOCOL_VERSION,
      hostId,
      token: HOST_TOKEN,
      capabilities: [CAPABILITY.hostHandoff, CAPABILITY.p2pWebrtc],
    }),
  );
  const hostReady = await hostReadyP;
  return { hostWs, hostReady };
}

test('relay-config parses and validates stunAltPort, stunAltBind/Host, and TURN options across JSON, env, and CLI', (t) => {
  // resolveStunAltPort semantics: null = auto (stunPort + 1 when < 65535), 0 disables
  assert.equal(resolveStunAltPort(0, null), 0);
  assert.equal(resolveStunAltPort(3478, null), 3479);
  assert.equal(resolveStunAltPort(3478, 0), 0);
  assert.equal(resolveStunAltPort(3478, 3490), 3490);
  assert.equal(resolveStunAltPort(3478, 3478), 0);
  assert.equal(resolveStunAltPort(65_535, null), 0);
  assert.equal(resolveStunAltPort(65_535, 3479), 3479);

  // Environment variables: CSV TURN URLs (capped at 4), TTL clamping, alt STUN fields
  const fromEnv = loadRelayConfig({
    env: {
      RELAY_STUN_PORT: '3478',
      RELAY_STUN_ALT_PORT: '0',
      RELAY_STUN_ALT_BIND: '198.51.100.2',
      RELAY_STUN_ALT_HOST: 'stun2.example.com',
      RELAY_TURN_URLS:
        'turn:a.example:3478, http://invalid, turns:b.example:5349, turn:c.example:3478, turn:d.example:3478, turn:e.example:3478',
      RELAY_TURN_SECRET: 'super-secret-key',
      RELAY_TURN_TTL_SEC: '15',
    },
  }).config.relay;
  assert.equal(fromEnv.stunPort, 3478);
  assert.equal(fromEnv.stunAltPort, 0);
  assert.equal(fromEnv.stunAltBind, '198.51.100.2');
  assert.equal(fromEnv.stunAltHost, 'stun2.example.com');
  assert.deepEqual(fromEnv.turnUrls, [
    'turn:a.example:3478',
    'turns:b.example:5349',
    'turn:c.example:3478',
    'turn:d.example:3478',
  ]);
  assert.equal(fromEnv.turnSecret, 'super-secret-key');
  assert.equal(fromEnv.turnTtlSec, 60);

  // CLI flags override env; upper TTL clamp 86400; auto stunAltPort stays null
  const fromCli = loadRelayConfig({
    env: { RELAY_STUN_ALT_PORT: '0', RELAY_TURN_TTL_SEC: '120' },
    argv: [
      '--stun-port',
      '3478',
      '--stun-alt-port',
      'auto',
      '--stun-alt-bind',
      '203.0.113.2',
      '--stun-alt-host',
      '203.0.113.2',
      '--turn-urls',
      'turns:turn.example.com:5349?transport=tcp',
      '--turn-secret',
      'cli-secret',
      '--turn-ttl-sec',
      '999999',
    ],
  }).config.relay;
  assert.equal(fromCli.stunPort, 3478);
  assert.equal(fromCli.stunAltPort, null);
  assert.equal(fromCli.stunAltBind, '203.0.113.2');
  assert.equal(fromCli.stunAltHost, '203.0.113.2');
  assert.deepEqual(fromCli.turnUrls, ['turns:turn.example.com:5349?transport=tcp']);
  assert.equal(fromCli.turnSecret, 'cli-secret');
  assert.equal(fromCli.turnTtlSec, 86_400);

  // JSON config file support + warning when turnUrls set without turnSecret
  const dir = relayTempDir(t);
  const cfgPath = path.join(dir, 'relay.json');
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({
      relay: {
        stunPort: 3478,
        stunAltPort: 3481,
        turnUrls: ['turn:json.example:3478'],
      },
    }),
  );
  const loaded = loadRelayConfig({ argv: ['--config', cfgPath], env: {} });
  assert.equal(loaded.config.relay.stunAltPort, 3481);
  assert.deepEqual(loaded.config.relay.turnUrls, ['turn:json.example:3478']);
  assert.equal(loaded.config.relay.turnSecret, null);
  assert.equal(loaded.config.relay.turnTtlSec, 3_600);
  assert.ok(configWarnings(loaded.config).some((w) => w.includes('RELAY_TURN_SECRET')));
});

test('NAT-aware strategy engine selects expected strategies, RTT/2 sync delays, and tracks srflx observations', () => {
  // RTT/2 start-delay compensation (DCUtR SYNC) + 250ms cap
  assert.deepEqual(computeStartDelays(undefined, 40), {
    hostStartDelayMs: 0,
    browserStartDelayMs: 0,
  });
  assert.deepEqual(computeStartDelays(20, 100), { hostStartDelayMs: 40, browserStartDelayMs: 0 });
  assert.deepEqual(computeStartDelays(140, 20), { hostStartDelayMs: 0, browserStartDelayMs: 60 });
  assert.deepEqual(computeStartDelays(10, 900), {
    hostStartDelayMs: P2P_MAX_START_DELAY_MS,
    browserStartDelayMs: 0,
  });
  assert.deepEqual(computeStartDelays(900, 10), {
    hostStartDelayMs: 0,
    browserStartDelayMs: P2P_MAX_START_DELAY_MS,
  });

  // Strategy matrix
  assert.equal(
    selectP2pStrategy({
      hostProfile: { ready: true, natType: 'udp_blocked', iceTcpEnabled: true },
      turnEnabled: false,
    }),
    'tcp_preferred',
  );
  assert.equal(
    selectP2pStrategy({
      hostProfile: { ready: true, natType: 'symmetric_sequential' },
      turnEnabled: false,
    }),
    'predict_host_ports',
  );
  assert.equal(
    selectP2pStrategy({
      hostProfile: { ready: true, natType: 'port_restricted' },
      browserNatType: 'symmetric_sequential',
      turnEnabled: false,
    }),
    'predict_browser_ports',
  );
  assert.equal(
    selectP2pStrategy({
      hostProfile: { ready: true, natType: 'address_restricted' },
      browserSuspectedSymmetric: true,
      turnEnabled: false,
    }),
    'predict_browser_ports',
  );
  assert.equal(
    selectP2pStrategy({
      hostProfile: {
        ready: true,
        natType: 'symmetric_random',
        ipv6Status: 'firewalled',
        upnpMapped: { udp: false, tcp: false },
      },
      browserNatType: 'symmetric_random',
      turnEnabled: false,
    }),
    'skip_hopeless',
  );
  // UPnP, open IPv6, or TURN prevents skip_hopeless
  assert.equal(
    selectP2pStrategy({
      hostProfile: {
        ready: true,
        natType: 'symmetric_random',
        upnpMapped: { udp: true, tcp: false },
      },
      browserNatType: 'symmetric_random',
      turnEnabled: false,
    }),
    'standard',
  );
  assert.equal(
    selectP2pStrategy({
      hostProfile: { ready: true, natType: 'symmetric_random', ipv6Status: 'open' },
      browserNatType: 'symmetric_random',
      turnEnabled: false,
    }),
    'standard',
  );
  assert.equal(
    selectP2pStrategy({
      hostProfile: { ready: true, natType: 'symmetric_random' },
      browserNatType: 'symmetric_random',
      turnEnabled: true,
    }),
    'standard',
  );

  // Passive srflx symmetric NAT detection: sequential vs random stride
  const store = new P2pObservationStore();
  const seqKeys = { clientKey: 'client:seq-1', subnetKey: 'subnet:v4:203.0.113' };
  assert.equal(
    store.observeBrowserCandidate(
      seqKeys,
      'att-1',
      'candidate:1 1 udp 1677729535 203.0.113.9 50000 typ srflx raddr 192.168.1.5 rport 50000',
    ),
    undefined,
  );
  assert.equal(
    store.observeBrowserCandidate(
      seqKeys,
      'att-1',
      'candidate:2 1 udp 1677729535 203.0.113.9 50002 typ srflx raddr 192.168.1.5 rport 50000',
    ),
    'symmetric_sequential',
  );
  assert.equal(store.lookup(seqKeys).browserNatType, 'symmetric_sequential');

  const randKeys = { clientKey: 'client:rand-1' };
  store.observeBrowserCandidate(
    randKeys,
    'att-2',
    'candidate:1 1 udp 1677729535 198.51.100.7 41000 typ srflx raddr 10.0.0.2 rport 41000',
  );
  assert.equal(
    store.observeBrowserCandidate(
      randKeys,
      'att-2',
      'candidate:2 1 udp 1677729535 198.51.100.7 59321 typ srflx raddr 10.0.0.2 rport 41000',
    ),
    'symmetric_random',
  );

  // Known symmetric_random browser with IPv4-only host (ipv6Status='none') goes straight
  // to birthday_punch and stays on it.
  assert.equal(
    selectP2pStrategy({
      hostProfile: { ready: true, natType: 'port_restricted', ipv6Status: 'none' },
      browserNatType: 'symmetric_random',
      failureCount: 0,
      birthdayFailures: 0,
      turnEnabled: false,
    }),
    'birthday_punch',
  );
  assert.equal(
    selectP2pStrategy({
      hostProfile: { ready: true, natType: 'port_restricted', ipv6Status: 'none' },
      browserNatType: 'symmetric_random',
      failureCount: 3,
      birthdayFailures: 2,
      turnEnabled: false,
    }),
    'birthday_punch',
  );

  // Dual-stack host (even ipv6Status='firewalled' — simultaneous-open IPv6 works for 5G phones!)
  // MUST try dual-stack first on attempt 0, then escalate to birthday_punch after failure,
  // unless this peer previously succeeded directly via birthday_punch.
  assert.equal(
    selectP2pStrategy({
      hostProfile: { ready: true, natType: 'port_restricted', ipv6Status: 'firewalled' },
      browserNatType: 'symmetric_random',
      failureCount: 0,
      birthdayFailures: 0,
      turnEnabled: false,
    }),
    'predict_browser_ports',
  );
  assert.equal(
    selectP2pStrategy({
      hostProfile: { ready: true, natType: 'port_restricted', ipv6Status: 'firewalled' },
      browserNatType: 'symmetric_random',
      lastDirectStrategy: 'birthday_punch',
      failureCount: 0,
      birthdayFailures: 0,
      turnEnabled: false,
    }),
    'birthday_punch',
  );
  assert.equal(
    selectP2pStrategy({
      hostProfile: { ready: true, natType: 'port_restricted', ipv6Status: 'firewalled' },
      browserNatType: 'symmetric_random',
      failureCount: 1,
      birthdayFailures: 0,
      turnEnabled: false,
    }),
    'birthday_punch',
  );
  assert.equal(
    selectP2pStrategy({
      hostProfile: { ready: true, natType: 'port_restricted', ipv6Status: 'firewalled' },
      browserNatType: 'symmetric_random',
      failureCount: 2,
      birthdayFailures: 1,
      turnEnabled: false,
    }),
    'birthday_punch',
  );
  assert.equal(
    selectP2pStrategy({
      hostProfile: { ready: true, natType: 'port_restricted', ipv6Status: 'firewalled' },
      browserNatType: 'symmetric_random',
      failureCount: 3,
      birthdayFailures: 2,
      turnEnabled: false,
    }),
    'predict_browser_ports',
  );

  // Duplicate host+client reports for the same attemptId count once; direct resets counters.
  store.observeReport(
    randKeys,
    { mode: 'relay', strategy: 'standard', fallbackReason: 'timeout' },
    'port_restricted',
    'att-2',
  );
  store.observeReport(
    randKeys,
    { mode: 'relay', strategy: 'standard', fallbackReason: 'timeout' },
    'port_restricted',
    'att-2',
  );
  assert.equal(store.lookup(randKeys).failureCount, 1);
  assert.equal(store.lookup(randKeys).birthdayFailures, 0);

  store.observeReport(
    randKeys,
    { mode: 'relay', strategy: 'birthday_punch', fallbackReason: 'timeout' },
    'port_restricted',
    'att-3',
  );
  assert.equal(store.lookup(randKeys).failureCount, 2);
  assert.equal(store.lookup(randKeys).birthdayFailures, 1);

  store.observeReport(randKeys, { mode: 'direct' }, 'port_restricted', 'att-4');
  assert.equal(store.lookup(randKeys).failureCount, 0);
  assert.equal(store.lookup(randKeys).birthdayFailures, 0);

  // Curated peer ICE servers: relay primary + altPort + altIP + balanced 2 domestic + 2 dual-stack companions + minted TURN.
  const curated = buildPeerIceServers(
    {
      config: loadRelayConfig({
        env: {
          RELAY_PUBLIC_URL: 'https://relay.example.com',
          RELAY_STUN_HOST: '203.0.113.1',
          RELAY_STUN_ALT_HOST: '203.0.113.2',
          RELAY_TURN_URLS: 'turn:turn.example.com:3478?transport=udp',
          RELAY_TURN_SECRET: 'curated-secret',
        },
      }).config,
      stunServer: {
        getPorts: () => ({ port: 3478, altPort: 3479, altIpBound: true }),
      },
    },
    'client_curated',
    1_700_000_000_000,
  );
  assert.deepEqual(
    curated.slice(0, 7).map((s) => s.urls),
    [
      'stun:203.0.113.1:3478',
      'stun:203.0.113.1:3479',
      'stun:203.0.113.2:3478',
      'stun:stun.biliapi.net:3478',
      'stun:stun.pinduoduo.com:3478',
      'stun:stun.cloudflare.com:3478',
      'stun:stun.nextcloud.com:443',
    ],
  );
  assert.equal(curated[7].urls, 'turn:turn.example.com:3478?transport=udp');
  assert.equal(curated[7].username, '1700003600:client_curated');

  // Unreachable relay STUN (e.g. behind Cloudflare Tunnel) is omitted and replaced with all 6 dual-stack companions.
  const withoutDeadRelayStun = buildPeerIceServers(
    {
      config: loadRelayConfig({
        env: {
          RELAY_PUBLIC_URL: 'https://tunnel.example.com',
          RELAY_STUN_HOST: 'tunnel.example.com',
        },
      }).config,
      stunServer: {
        getPorts: () => ({ port: 3478, altPort: 3479, altIpBound: false }),
      },
    },
    'client_tunnel',
    1_700_000_000_000,
    { includeRelayStun: false },
  );
  assert.deepEqual(
    withoutDeadRelayStun.map((s) => s.urls),
    [
      'stun:stun.biliapi.net:3478',
      'stun:stun.pinduoduo.com:3478',
      'stun:stun.douyucdn.cn:18002',
      'stun:stun.cloudflare.com:3478',
      'stun:stun.nextcloud.com:443',
      'stun:stun.l.google.com:19302',
    ],
  );
});

test('relay starts dual-port STUN automatically and falls back cleanly when altPort is busy', async (t) => {
  const dir = relayTempDir(t);
  const { port, altPort } = await reserveFreeUdpPair();

  // Case 1: Dual-port STUN binds both primary and auto altPort (port + 1).
  const cfg = relayConfig();
  cfg.relay.mode = 'remote';
  cfg.relay.publicUrl = 'https://relay.example.com';
  cfg.relay.stunPort = port;
  cfg.relay.stunBind = '127.0.0.1';
  cfg.relay.stunHost = 'relay.example.com';

  const relay = new RelayServer(cfg, { stateFile: path.join(dir, 'auth1.json') });
  const addr = await relay.listen(0, '127.0.0.1');
  t.onTestFinished(() => relay.close());

  const info = await getJson(`http://127.0.0.1:${addr.port}/api/info`);
  assert.equal(info.stunPort, port);
  assert.equal(info.stunAltPort, altPort);
  assert.equal(info.turnEnabled, false);

  const { hostWs, hostReady } = await connectWebRtcHost(`ws://127.0.0.1:${addr.port}`);
  t.onTestFinished(() => hostWs.close());
  assert.equal(hostReady.p2p.enabled, true);
  assert.equal(hostReady.p2p.stunPort, port);
  assert.equal(hostReady.p2p.stunAltPort, altPort);
  assert.equal(hostReady.p2p.stunHost, 'relay.example.com');
  assert.ok(hostReady.p2p.iceServers.some((s) => s.urls === `stun:relay.example.com:${port}`));
  assert.ok(hostReady.p2p.iceServers.some((s) => s.urls === `stun:relay.example.com:${altPort}`));
  assert.ok(typeof hostReady.p2p.probeNonce === 'string' && hostReady.p2p.probeNonce.length >= 16);

  await relay.close();

  // Case 2: Occupy altPort so binding altPort fails with EADDRINUSE -> graceful primary-only fallback.
  const blocker = dgram.createSocket('udp4');
  t.onTestFinished(() => new Promise((resolve) => blocker.close(() => resolve())));
  await new Promise((resolve, reject) => {
    blocker.once('error', reject);
    blocker.bind(altPort, '127.0.0.1', resolve);
  });

  const stderrChunks = [];
  const origWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = (chunk, ...rest) => {
    stderrChunks.push(String(chunk));
    return origWrite(chunk, ...rest);
  };
  t.onTestFinished(() => {
    process.stderr.write = origWrite;
  });

  const relayFallback = new RelayServer(cfg, { stateFile: path.join(dir, 'auth2.json') });
  const addr2 = await relayFallback.listen(0, '127.0.0.1');
  t.onTestFinished(() => relayFallback.close());
  process.stderr.write = origWrite;

  const info2 = await getJson(`http://127.0.0.1:${addr2.port}/api/info`);
  assert.equal(info2.stunPort, port);
  assert.equal(info2.stunAltPort, 0);
  assert.ok(stderrChunks.join('').includes(`alt UDP ${altPort} unavailable`));
});

test('host_p2p_status runs AutoNAT v2 dial-back probes, replies with p2p_probe_result, and nudges relayed clients', async (t) => {
  const dir = relayTempDir(t);
  const cfg = relayConfig();
  cfg.relay.mode = 'remote';
  cfg.relay.publicUrl = 'https://relay.example.com';

  const relay = new RelayServer(cfg, {
    stateFile: path.join(dir, 'auth.json'),
    allowPrivateP2pProbeForTest: true,
  });
  const addr = await relay.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${addr.port}`;
  const wsBase = `ws://127.0.0.1:${addr.port}`;
  t.onTestFinished(() => relay.close());

  const { hostWs, hostReady } = await connectWebRtcHost(wsBase);
  t.onTestFinished(() => hostWs.close());
  const probeNonce = hostReady.p2p.probeNonce;
  assert.ok(probeNonce);

  // Browser connects BEFORE host reports P2P ready -> starts on WSS immediately without p2p.
  const pair = await postJson(`${base}/api/pair/start`, HOST_AUTH);
  const clientWs = await openWebSocket(`${wsBase}/ws/client`);
  t.onTestFinished(() => clientWs.close());
  const readyP = nextJson(clientWs, (m) => m.type === 'ready');
  clientWs.send(
    JSON.stringify({
      type: 'hello',
      protocol: PROTOCOL_VERSION,
      pairCode: pair.code,
      clientId: 'browser-early',
      cols: 80,
      rows: 24,
      capabilities: [CAPABILITY.p2pWebrtc],
    }),
  );
  const earlyReady = await readyP;
  assert.equal(earlyReady.p2p, undefined);

  // Start UDP + TCP echo responders for AutoNAT v2 probe verification.
  const udpServer = dgram.createSocket('udp4');
  t.onTestFinished(() => new Promise((resolve) => udpServer.close(() => resolve())));
  udpServer.on('message', (msg, rinfo) => {
    const decoded = decodeProbePacket(msg);
    if (decoded && decoded.nonce === probeNonce) {
      udpServer.send(encodeProbeAck(decoded.nonce), rinfo.port, rinfo.address);
    }
  });
  await new Promise((resolve) => udpServer.bind(0, '127.0.0.1', resolve));
  const udpPort = udpServer.address().port;

  const tcpServer = net.createServer((socket) => {
    socket.once('data', (chunk) => {
      const decoded = decodeProbePacket(chunk);
      if (decoded && decoded.nonce === probeNonce) {
        socket.end(encodeProbeAck(decoded.nonce));
      } else {
        socket.destroy();
      }
    });
  });
  t.onTestFinished(() => new Promise((resolve) => tcpServer.close(() => resolve())));
  await new Promise((resolve) => tcpServer.listen(0, '127.0.0.1', resolve));
  const tcpPort = tcpServer.address().port;

  // Host sends host_p2p_status -> triggers AutoNAT probe AND nudges relayed client (bug #7).
  const probeResultP = nextJson(hostWs, (m) => m.type === 'p2p_probe_result');
  const prepareP = nextJson(hostWs, (m) => m.type === 'p2p_prepare');
  const retryReadyP = nextJson(clientWs, (m) => m.type === 'p2p_retry_ready');

  hostWs.send(
    JSON.stringify({
      type: 'host_p2p_status',
      ready: true,
      natType: 'port_restricted',
      ipv6Status: 'open',
      upnpMapped: { udp: true, tcp: false },
      iceTcpEnabled: true,
      probeCandidates: [
        { ip: '127.0.0.1', port: udpPort, proto: 'udp', scope: 'upnp' },
        { ip: '127.0.0.1', port: tcpPort, proto: 'tcp', scope: 'tcp' },
      ],
    }),
  );

  const [probeResult, prepare, retryReady] = await Promise.all([
    probeResultP,
    prepareP,
    retryReadyP,
  ]);
  assert.equal(probeResult.results.length, 2);
  assert.equal(probeResult.results[0].reachable, true);
  assert.equal(probeResult.results[0].observedIp, '127.0.0.1');
  assert.equal(probeResult.results[1].reachable, true);
  assert.equal(prepare.sessionId, retryReady.p2p.sessionId);
  assert.equal(prepare.attemptId, retryReady.p2p.attemptId);
  assert.equal(retryReady.p2p.relayFirst, true);

  // Host NAT profile appears in /api/status.
  const status = await getJson(`${base}/api/status`, HOST_AUTH);
  assert.equal(status.hosts[0].p2pReady, true);
  assert.equal(status.hosts[0].p2pNatType, 'port_restricted');
  assert.equal(status.hosts[0].p2pIpv6Status, 'open');
  assert.deepEqual(status.hosts[0].p2pUpnpMapped, { udp: true, tcp: false });
  assert.equal(status.hosts[0].p2pIceTcpEnabled, true);

  // Fatal client must NOT be nudged when host materially updates NAT status.
  const hostStateP = nextJson(hostWs, (m) => m.type === 'p2p_state');
  clientWs.send(
    JSON.stringify({
      type: 'p2p_report',
      sessionId: retryReady.p2p.sessionId,
      attemptId: retryReady.p2p.attemptId,
      mode: 'relay',
      fallbackReason: 'webrtc_blocked',
      fatal: true,
    }),
  );
  await hostStateP;

  let unexpectedNudge = false;
  clientWs.on('message', (raw) => {
    try {
      if (JSON.parse(raw.toString()).type === 'p2p_retry_ready') unexpectedNudge = true;
    } catch {
      // Ignore non-JSON frames.
    }
  });
  hostWs.send(
    JSON.stringify({
      type: 'host_p2p_status',
      ready: true,
      natType: 'full_cone',
    }),
  );
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(unexpectedNudge, false);
});

test('WSS-first ordering sends session_start before ready, forwards Trickle ICE safely, mints TURN creds, and adapts strategy', async (t) => {
  const dir = relayTempDir(t);
  const cfg = relayConfig();
  cfg.relay.mode = 'remote';
  cfg.relay.publicUrl = 'https://relay.example.com';
  cfg.relay.iceServers = [{ urls: 'stun:stun.example.com:3478' }];
  cfg.relay.turnUrls = ['turn:turn.example.com:3478?transport=udp'];
  cfg.relay.turnSecret = 'coturn-shared-secret';
  cfg.relay.turnTtlSec = 1800;

  const relay = new RelayServer(cfg, { stateFile: path.join(dir, 'auth.json') });
  const addr = await relay.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${addr.port}`;
  const wsBase = `ws://127.0.0.1:${addr.port}`;
  t.onTestFinished(() => relay.close());

  const info = await getJson(`${base}/api/info`);
  assert.equal(info.p2pEnabled, true);
  assert.equal(info.turnEnabled, true);

  const { hostWs } = await connectWebRtcHost(wsBase);
  t.onTestFinished(() => hostWs.close());

  // Host registers as port_restricted NAT.
  hostWs.send(
    JSON.stringify({
      type: 'host_p2p_status',
      ready: true,
      natType: 'port_restricted',
    }),
  );
  await new Promise((resolve) => setTimeout(resolve, 30));

  // Verify server-side dispatch order: host `session_start` is sent BEFORE browser `ready` (bug #6).
  const sendOrder = [];
  const hostRecord = relay.hosts.get('host-rtc-1');
  const origHostSend = hostRecord.ws.send.bind(hostRecord.ws);
  hostRecord.ws.send = (data, ...rest) => {
    if (typeof data === 'string') {
      const parsed = JSON.parse(data);
      if (parsed.type === 'session_start') sendOrder.push('host:session_start');
    }
    return origHostSend(data, ...rest);
  };
  const origHandleUpgrade = relay.wss.handleUpgrade.bind(relay.wss);
  relay.wss.handleUpgrade = (req, socket, head, cb) =>
    origHandleUpgrade(req, socket, head, (clientServerWs) => {
      const origClientSend = clientServerWs.send.bind(clientServerWs);
      clientServerWs.send = (data, ...rest) => {
        if (typeof data === 'string') {
          const parsed = JSON.parse(data);
          if (parsed.type === 'ready') sendOrder.push('client:ready');
        }
        return origClientSend(data, ...rest);
      };
      cb(clientServerWs);
    });

  const pair = await postJson(`${base}/api/pair/start`, HOST_AUTH);
  const clientWs = await openWebSocket(`${wsBase}/ws/client`);
  t.onTestFinished(() => clientWs.close());

  const sessionStartP = nextJson(hostWs, (m) => m.type === 'session_start');
  const clientReadyP = nextJson(clientWs, (m) => m.type === 'ready');
  clientWs.send(
    JSON.stringify({
      type: 'hello',
      protocol: PROTOCOL_VERSION,
      pairCode: pair.code,
      clientId: 'browser-rtc-1',
      cols: 80,
      rows: 24,
      capabilities: [CAPABILITY.hostHandoff, CAPABILITY.p2pWebrtc],
    }),
  );

  const [sessionStart, clientReady] = await Promise.all([sessionStartP, clientReadyP]);
  assert.deepEqual(sendOrder, ['host:session_start', 'client:ready']);
  assert.equal(clientReady.relayMode, 'remote');
  assert.equal(clientReady.p2p.enabled, true);
  assert.equal(clientReady.p2p.relayFirst, true);
  assert.equal(clientReady.p2p.strategy, 'standard');
  assert.equal(clientReady.p2p.hostNatType, 'port_restricted');
  assert.equal(sessionStart.p2p.sessionId, clientReady.p2p.sessionId);
  assert.equal(sessionStart.p2p.attemptId, clientReady.p2p.attemptId);
  assert.equal(sessionStart.p2p.token, clientReady.p2p.token);

  // Verify freshly minted coturn TURN credentials on browser & host iceServers.
  const turnEntry = clientReady.p2p.iceServers.find(
    (s) => s.urls === 'turn:turn.example.com:3478?transport=udp',
  );
  assert.ok(turnEntry, 'ready.p2p.iceServers must include ephemeral TURN entry');
  assert.match(turnEntry.username, /^\d+:client_/);
  const expectedCred = crypto
    .createHmac('sha1', 'coturn-shared-secret')
    .update(turnEntry.username, 'utf8')
    .digest('base64');
  assert.equal(turnEntry.credential, expectedCred);

  const { sessionId, attemptId } = clientReady.p2p;

  // Bidirectional Trickle ICE signaling: offer, candidate filtering (Clash Fake-IP dropped),
  // mismatched attemptId dropped, passive browser srflx symmetric NAT detection, answer & end_of_candidates.
  const hostSignals = [];
  hostWs.on('message', (raw, isBinary) => {
    if (isBinary) return;
    const msg = JSON.parse(raw.toString());
    if (msg.type === 'p2p_signal') hostSignals.push(msg);
  });

  const endP = nextJson(
    hostWs,
    (m) => m.type === 'p2p_signal' && m.signal.kind === 'end_of_candidates',
  );
  // 1. Valid offer
  clientWs.send(
    JSON.stringify({
      type: 'p2p_signal',
      sessionId,
      attemptId,
      signal: { kind: 'offer', sdp: 'v=0\r\no=- 1 2 IN IP4 0.0.0.0\r\n' },
    }),
  );
  // 2. Mismatched attemptId -> MUST be dropped
  clientWs.send(
    JSON.stringify({
      type: 'p2p_signal',
      sessionId,
      attemptId: 'stale-attempt-999',
      signal: { kind: 'offer', sdp: 'v=0\r\nstale\r\n' },
    }),
  );
  // 3. Clash Fake-IPv4, Fake-IPv6, and loopback -> MUST be dropped
  for (const blockedIp of ['198.18.0.1', 'fdfe:dcba:9876::1', '127.0.0.1']) {
    clientWs.send(
      JSON.stringify({
        type: 'p2p_signal',
        sessionId,
        attemptId,
        signal: {
          kind: 'candidate',
          candidate: `candidate:9 1 udp 1677729535 ${blockedIp} 50000 typ host`,
          sdpMid: '0',
          sdpMLineIndex: 0,
        },
      }),
    );
  }
  // 4. Two valid srflx candidates with shifting external ports -> forwarded AND detected as symmetric_sequential
  clientWs.send(
    JSON.stringify({
      type: 'p2p_signal',
      sessionId,
      attemptId,
      signal: {
        kind: 'candidate',
        candidate:
          'candidate:1 1 udp 1677729535 203.0.113.50 51000 typ srflx raddr 192.168.1.9 rport 51000',
        sdpMid: '0',
        sdpMLineIndex: 0,
      },
    }),
  );
  clientWs.send(
    JSON.stringify({
      type: 'p2p_signal',
      sessionId,
      attemptId,
      signal: {
        kind: 'candidate',
        candidate:
          'candidate:2 1 udp 1677729535 203.0.113.50 51002 typ srflx raddr 192.168.1.9 rport 51000',
        sdpMid: '0',
        sdpMLineIndex: 0,
      },
    }),
  );
  // 5. Valid mDNS .local candidate -> forwarded
  clientWs.send(
    JSON.stringify({
      type: 'p2p_signal',
      sessionId,
      attemptId,
      signal: {
        kind: 'candidate',
        candidate:
          'candidate:3 1 udp 2122252543 12345678-abcd-ef01-2345-6789abcdef01.local 51000 typ host',
      },
    }),
  );
  // 6. end_of_candidates
  clientWs.send(
    JSON.stringify({
      type: 'p2p_signal',
      sessionId,
      attemptId,
      signal: { kind: 'end_of_candidates' },
    }),
  );
  await endP;

  assert.equal(hostSignals.length, 5);
  assert.equal(hostSignals[0].signal.kind, 'offer');
  assert.equal(hostSignals[1].signal.kind, 'candidate');
  assert.match(hostSignals[1].signal.candidate, /203\.0\.113\.50 51000/);
  assert.match(hostSignals[2].signal.candidate, /203\.0\.113\.50 51002/);
  assert.match(hostSignals[3].signal.candidate, /\.local/);
  assert.equal(hostSignals[4].signal.kind, 'end_of_candidates');

  // Host -> Browser signaling: Clash Fake-IP dropped, valid answer forwarded.
  const browserAnswerP = nextJson(clientWs, (m) => m.type === 'p2p_signal');
  hostWs.send(
    JSON.stringify({
      type: 'p2p_signal',
      clientId: sessionStart.streamId,
      streamId: sessionStart.streamId,
      sessionId,
      attemptId,
      signal: {
        kind: 'candidate',
        candidate: 'candidate:9 1 udp 1677729535 198.18.0.2 50000 typ host',
      },
    }),
  );
  hostWs.send(
    JSON.stringify({
      type: 'p2p_signal',
      clientId: sessionStart.streamId,
      streamId: sessionStart.streamId,
      sessionId,
      attemptId,
      signal: { kind: 'answer', sdp: 'v=0\r\ns=answer\r\n' },
    }),
  );
  const browserAnswer = await browserAnswerP;
  assert.equal(browserAnswer.signal.kind, 'answer');
  assert.equal(browserAnswer.signal.sdp, 'v=0\r\ns=answer\r\n');

  // Browser p2p_report -> updates /api/status and syncs p2p_state to host.
  const hostStateP = nextJson(hostWs, (m) => m.type === 'p2p_state');
  clientWs.send(
    JSON.stringify({
      type: 'p2p_report',
      sessionId,
      attemptId,
      mode: 'direct',
      scope: 'stun',
      protocol: 'udp',
      ipFamily: 'ipv4',
      candidateType: 'srflx',
      rttMs: 22,
    }),
  );
  const hostState = await hostStateP;
  assert.equal(hostState.mode, 'direct');
  assert.equal(hostState.scope, 'stun');
  assert.equal(hostState.browserNatType, 'symmetric_sequential');

  const status = await getJson(`${base}/api/status`, HOST_AUTH);
  assert.equal(status.relay.turnEnabled, true);
  assert.equal(status.clients[0].transportMode, 'direct');
  assert.equal(status.clients[0].p2pScope, 'stun');
  assert.equal(status.clients[0].p2pProtocol, 'udp');
  assert.equal(status.clients[0].p2pIpFamily, 'ipv4');
  assert.equal(status.clients[0].p2pCandidateType, 'srflx');
  assert.equal(status.clients[0].p2pBrowserNatType, 'symmetric_sequential');
  assert.equal(status.clients[0].p2pRttMs, 22);

  // Host p2p_report(scope: 'upnp') is authoritative: a subsequent browser p2p_report(scope: 'stun')
  // must NOT downgrade client.p2pDetails.scope or p2p_state from 'upnp' to 'stun'.
  const upnpStateP = nextJson(clientWs, (m) => m.type === 'p2p_state' && m.scope === 'upnp');
  hostWs.send(
    JSON.stringify({
      type: 'p2p_report',
      clientId: sessionStart.streamId,
      streamId: sessionStart.streamId,
      sessionId,
      attemptId,
      mode: 'direct',
      scope: 'upnp',
      protocol: 'udp',
      ipFamily: 'ipv4',
      candidateType: 'srflx',
    }),
  );
  const upnpState = await upnpStateP;
  assert.equal(upnpState.scope, 'upnp');

  const preservedStateP = nextJson(hostWs, (m) => m.type === 'p2p_state' && m.mode === 'direct');
  clientWs.send(
    JSON.stringify({
      type: 'p2p_report',
      sessionId,
      attemptId,
      mode: 'direct',
      scope: 'stun',
      protocol: 'udp',
      ipFamily: 'ipv4',
      candidateType: 'srflx',
      rttMs: 18,
    }),
  );
  const preservedState = await preservedStateP;
  assert.equal(preservedState.scope, 'upnp');
  assert.equal(preservedState.rttMs, 18);

  const upnpStatus = await getJson(`${base}/api/status`, HOST_AUTH);
  assert.equal(upnpStatus.clients[0].p2pScope, 'upnp');
  assert.equal(upnpStatus.clients[0].p2pRttMs, 18);

  // Host can update to 'custom' (authoritative), and browser 'stun' preserves 'custom'.
  const customStateP = nextJson(clientWs, (m) => m.type === 'p2p_state' && m.scope === 'custom');
  hostWs.send(
    JSON.stringify({
      type: 'p2p_report',
      clientId: sessionStart.streamId,
      streamId: sessionStart.streamId,
      sessionId,
      attemptId,
      mode: 'direct',
      scope: 'custom',
    }),
  );
  await customStateP;
  const customPreservedP = nextJson(hostWs, (m) => m.type === 'p2p_state' && m.mode === 'direct');
  clientWs.send(
    JSON.stringify({
      type: 'p2p_report',
      sessionId,
      attemptId,
      mode: 'direct',
      scope: 'stun',
    }),
  );
  assert.equal((await customPreservedP).scope, 'custom');

  // Host p2p_report -> pushes p2p_state to browser.
  const browserStateP = nextJson(clientWs, (m) => m.type === 'p2p_state');
  hostWs.send(
    JSON.stringify({
      type: 'p2p_report',
      clientId: sessionStart.streamId,
      streamId: sessionStart.streamId,
      sessionId,
      attemptId,
      mode: 'relay',
      fallbackReason: 'disconnected',
    }),
  );
  const browserState = await browserStateP;
  assert.equal(browserState.mode, 'relay');
  assert.equal(browserState.fallbackReason, 'disconnected');

  // Subsequent p2p_retry adapts strategy to `predict_browser_ports` thanks to passive srflx detection!
  const prepareP = nextJson(hostWs, (m) => m.type === 'p2p_prepare');
  const retryReadyP = nextJson(clientWs, (m) => m.type === 'p2p_retry_ready');
  clientWs.send(JSON.stringify({ type: 'p2p_retry', reason: 'disconnected' }));
  const [prepare, retryReady] = await Promise.all([prepareP, retryReadyP]);
  assert.equal(prepare.strategy, 'predict_browser_ports');
  assert.equal(retryReady.p2p.strategy, 'predict_browser_ports');
  assert.notEqual(prepare.attemptId, attemptId);

  // Host p2p_cutover forwards sessionId + attemptId cleanly.
  const cutoverP = nextJson(clientWs, (m) => m.type === 'p2p_cutover');
  hostWs.send(
    JSON.stringify({
      type: 'p2p_cutover',
      clientId: sessionStart.streamId,
      streamId: sessionStart.streamId,
      sessionId: prepare.sessionId,
      attemptId: prepare.attemptId,
    }),
  );
  const cutover = await cutoverP;
  assert.equal(cutover.sessionId, prepare.sessionId);
  assert.equal(cutover.attemptId, prepare.attemptId);
});

test('relay propagates RTT/2 startDelayMs, selects skip_hopeless on dual random symmetric NAT, and guards AutoNAT probe spam', async (t) => {
  const dir = relayTempDir(t);
  const cfg = relayConfig();
  cfg.relay.mode = 'remote';
  cfg.relay.publicUrl = 'https://relay.example.com';

  const relay = new RelayServer(cfg, { stateFile: path.join(dir, 'auth.json') });
  const addr = await relay.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${addr.port}`;
  const wsBase = `ws://127.0.0.1:${addr.port}`;
  t.onTestFinished(() => relay.close());

  const { hostWs } = await connectWebRtcHost(wsBase);
  t.onTestFinished(() => hostWs.close());

  // Without allowPrivateP2pProbeForTest, RFC1918 probe candidate is SSRF-blocked (reachable: false).
  const ssrfProbeP = nextJson(hostWs, (m) => m.type === 'p2p_probe_result');
  hostWs.send(
    JSON.stringify({
      type: 'host_p2p_status',
      ready: true,
      natType: 'symmetric_random',
      ipv6Status: 'firewalled',
      upnpMapped: { udp: false, tcp: false },
      probeCandidates: [{ ip: '192.168.1.25', port: 44_444, proto: 'udp', scope: 'lan' }],
    }),
  );
  const ssrfProbe = await ssrfProbeP;
  assert.equal(ssrfProbe.results.length, 1);
  assert.equal(ssrfProbe.results[0].reachable, false);

  // Rapid second status with probe candidates is debounced (no second p2p_probe_result).
  let extraProbe = false;
  hostWs.on('message', (raw, isBinary) => {
    if (!isBinary && JSON.parse(raw.toString()).type === 'p2p_probe_result') extraProbe = true;
  });
  hostWs.send(
    JSON.stringify({
      type: 'host_p2p_status',
      ready: true,
      natType: 'symmetric_random',
      ipv6Status: 'firewalled',
      upnpMapped: { udp: false, tcp: false },
      probeCandidates: [{ ip: '10.0.0.9', port: 44_445, proto: 'udp', scope: 'lan' }],
    }),
  );
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(extraProbe, false);

  // Pair browser, inject asymmetric WS RTTs (host 20ms, browser 140ms -> hostStartDelayMs 60ms),
  // and verify skip_hopeless when browser hints symmetric_random.
  const pair = await postJson(`${base}/api/pair/start`, HOST_AUTH);
  const clientWs = await openWebSocket(`${wsBase}/ws/client`);
  t.onTestFinished(() => clientWs.close());
  const readyP = nextJson(clientWs, (m) => m.type === 'ready');
  clientWs.send(
    JSON.stringify({
      type: 'hello',
      protocol: PROTOCOL_VERSION,
      pairCode: pair.code,
      clientId: 'browser-sym',
      cols: 80,
      rows: 24,
      capabilities: [CAPABILITY.p2pWebrtc],
    }),
  );
  await readyP;

  const hostRec = relay.hosts.get('host-rtc-1');
  const clientRec = [...relay.clients.values()][0];
  hostRec.wsRttMs = 20;
  clientRec.wsRttMs = 140;

  const prepareP = nextJson(hostWs, (m) => m.type === 'p2p_prepare');
  const retryReadyP = nextJson(clientWs, (m) => m.type === 'p2p_retry_ready');
  clientWs.send(
    JSON.stringify({
      type: 'p2p_retry',
      browserNatType: 'symmetric_random',
      reason: 'ice_failed',
    }),
  );
  const [prepare, retryReady] = await Promise.all([prepareP, retryReadyP]);
  assert.equal(prepare.strategy, 'skip_hopeless');
  assert.equal(retryReady.p2p.strategy, 'skip_hopeless');
  assert.equal(prepare.startDelayMs, 60);
  assert.equal(retryReady.p2p.startDelayMs, undefined);
  assert.equal(prepare.clientRttMs, 140);
});

test('local relay mode disables WebRTC P2P and reports transportMode=local', async (t) => {
  const dir = relayTempDir(t);
  const cfg = relayConfig();
  cfg.relay.mode = 'local';

  const relay = new RelayServer(cfg, { stateFile: path.join(dir, 'auth.json') });
  const addr = await relay.listen(0, '127.0.0.1');
  t.onTestFinished(() => relay.close());

  const info = await getJson(`http://127.0.0.1:${addr.port}/api/info`);
  assert.equal(info.p2pEnabled, false);
  assert.equal(info.stunPort, 0);
  assert.equal(info.stunAltPort, 0);
  assert.equal(info.turnEnabled, false);

  const { hostWs, hostReady } = await connectWebRtcHost(
    `ws://127.0.0.1:${addr.port}`,
    'host-local',
  );
  t.onTestFinished(() => hostWs.close());
  assert.equal(hostReady.capabilities.includes(CAPABILITY.p2pWebrtc), false);
  assert.equal(hostReady.p2p, undefined);

  const pair = await postJson(`http://127.0.0.1:${addr.port}/api/pair/start`, {
    'X-Herdr-Host-Id': 'host-local',
    'X-Herdr-Host-Token': HOST_TOKEN,
  });
  const clientWs = await openWebSocket(`ws://127.0.0.1:${addr.port}/ws/client`);
  t.onTestFinished(() => clientWs.close());
  const readyP = nextJson(clientWs, (m) => m.type === 'ready');
  clientWs.send(
    JSON.stringify({
      type: 'hello',
      protocol: PROTOCOL_VERSION,
      pairCode: pair.code,
      clientId: 'browser-local',
      cols: 80,
      rows: 24,
      capabilities: [CAPABILITY.p2pWebrtc],
    }),
  );
  const ready = await readyP;
  assert.equal(ready.relayMode, 'local');
  assert.equal(ready.p2p, undefined);
});
