import assert from 'node:assert/strict';
import { test } from 'vitest';
import {
  collectHostInterfaces,
  detectDefaultGateway,
  isBlockedCandidateIp,
  isVirtualOrBlockedInterface,
} from '../src/connector/nat/interface-filter.js';

function ifaceEntry(address, opts = {}) {
  const family = address.includes(':') ? 'IPv6' : 'IPv4';
  return {
    address,
    netmask: family === 'IPv4' ? (opts.netmask ?? '255.255.255.0') : 'ffff:ffff:ffff:ffff::',
    family,
    mac: opts.mac ?? 'aa:bb:cc:dd:ee:ff',
    internal: opts.internal ?? false,
    cidr: opts.cidr ?? `${address}/${family === 'IPv4' ? 24 : 64}`,
  };
}

test('isBlockedCandidateIp blocks Clash Fake-IP, loopback, link-local, multicast, unspecified, and invalid IPs', () => {
  const blocked = [
    '198.18.0.1',
    '198.18.12.34',
    '198.19.255.254',
    'fdfe:dcba:9876::1',
    'FDFE:DCBA:9876:1234::5',
    '127.0.0.1',
    '127.0.1.1',
    '::1',
    '::ffff:127.0.0.1',
    '::ffff:198.18.0.2',
    '169.254.1.2',
    'fe80::1',
    'fe80::abcd%en0',
    '224.0.0.251',
    '239.255.255.250',
    'ff02::1',
    '0.0.0.0',
    '::',
    '255.255.255.255',
    'not-an-ip',
    '',
  ];
  for (const ip of blocked) {
    assert.equal(isBlockedCandidateIp(ip), true, `expected ${ip} to be blocked`);
  }

  const allowed = [
    '192.168.1.42',
    '10.0.0.5',
    '172.16.10.2',
    '100.64.0.1',
    '100.127.255.254',
    '203.0.113.10',
    '198.17.255.254',
    '198.20.0.1',
    '2001:db8::1',
    '2409:8a00:1234::1',
    'fd7a:115c:a1e0::1234',
    '[2001:db8::42]',
  ];
  for (const ip of allowed) {
    assert.equal(isBlockedCandidateIp(ip), false, `expected ${ip} to be allowed`);
  }
});

test('isVirtualOrBlockedInterface blocks containers, hypervisors, Clash TUN, and bare utun while allowing Tailscale/WG utun', () => {
  const alwaysBlocked = [
    'lo',
    'lo0',
    'docker0',
    'br-1a2b3c4d5e6f',
    'virbr0',
    'veth9a8b7c',
    'vmnet1',
    'vmnet8',
    'vboxnet0',
    'cni0',
    'flannel.1',
    'podman0',
    'kube-ipvs0',
    'clash0',
    'mihomo-tun',
    'sing-box',
    'singbox0',
  ];
  for (const name of alwaysBlocked) {
    assert.equal(isVirtualOrBlockedInterface(name), true, `expected ${name} blocked`);
  }

  // Bare macOS system utun (no addresses or link-local only) and Clash utun are blocked.
  assert.equal(isVirtualOrBlockedInterface('utun0'), true);
  assert.equal(isVirtualOrBlockedInterface('utun1', ['fe80::1']), true);
  assert.equal(isVirtualOrBlockedInterface('utun2', ['198.18.0.1', 'fdfe:dcba:9876::1']), true);
  assert.equal(isVirtualOrBlockedInterface('utun2', ['198.18.0.1', '100.64.1.2']), true);
  assert.equal(isVirtualOrBlockedInterface('tun0', ['198.18.0.1']), true);

  // macOS utun carrying Tailscale, WireGuard, or ZeroTier without Fake-IP is allowed.
  assert.equal(isVirtualOrBlockedInterface('utun3', ['100.100.42.7', 'fe80::2']), false);
  assert.equal(isVirtualOrBlockedInterface('utun4', ['fd7a:115c:a1e0::42']), false);
  assert.equal(isVirtualOrBlockedInterface('utun5', ['10.8.0.2']), false);
  assert.equal(isVirtualOrBlockedInterface('en0', ['192.168.1.20']), false);
  assert.equal(isVirtualOrBlockedInterface('eth0'), false);
});

test('collectHostInterfaces separates scopes, keeps Tailscale utun, drops Clash/virtual, and prefers stable IPv6 over temporary', () => {
  const interfaces = {
    lo0: [ifaceEntry('127.0.0.1', { internal: true }), ifaceEntry('::1', { internal: true })],
    docker0: [ifaceEntry('172.17.0.1')],
    'br-deadbeef': [ifaceEntry('172.18.0.1')],
    utun0: [ifaceEntry('fe80::1')],
    utun1: [ifaceEntry('198.18.0.1'), ifaceEntry('fdfe:dcba:9876::1')],
    utun2: [ifaceEntry('100.96.12.34'), ifaceEntry('fd7a:115c:a1e0::99')],
    en0: [
      ifaceEntry('192.168.50.25'),
      ifaceEntry('169.254.10.20'),
      // Random RFC 4941 temporary IPv6 listed first
      ifaceEntry('2409:8a00:1111:2222:7a91:4c2e:8b3f:1042', { mac: 'aa:bb:cc:dd:ee:ff' }),
      // Deprecated IPv6 that should be omitted
      ifaceEntry('2409:8a00:1111:2222::dead', { mac: 'aa:bb:cc:dd:ee:ff' }),
      // Stable EUI-64 global IPv6 listed second -> should sort first
      ifaceEntry('2409:8a00:1111:2222:a8bb:ccff:fedd:eeff', { mac: 'aa:bb:cc:dd:ee:ff' }),
    ],
    eth1: [ifaceEntry('203.0.113.88')],
  };

  const collected = collectHostInterfaces({
    interfaces,
    deprecatedAddresses: new Set(['2409:8a00:1111:2222::dead']),
  });

  assert.deepEqual(
    collected.lan.map((e) => e.address),
    ['192.168.50.25'],
  );
  assert.deepEqual(
    collected.vpn.map((e) => e.address),
    ['100.96.12.34', 'fd7a:115c:a1e0::99'],
  );
  assert.deepEqual(
    collected.publicIpv4.map((e) => e.address),
    ['203.0.113.88'],
  );
  assert.deepEqual(
    collected.ipv6.map((e) => e.address),
    ['2409:8a00:1111:2222:a8bb:ccff:fedd:eeff', '2409:8a00:1111:2222:7a91:4c2e:8b3f:1042'],
  );
  assert.equal(collected.ipv6[0].isTemporary, false);
  assert.equal(collected.ipv6[1].isTemporary, true);
});

test('detectDefaultGateway parses Linux /proc/net/route including non-.1 gateway and lowest metric', async () => {
  // 192.168.50.254 in little-endian hex = FE32A8C0; 10.0.0.2 = 0200000A
  const procRoute = [
    'Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\tMTU\tWindow\tIRTT',
    'clash0\t00000000\t010012C6\t0003\t0\t0\t10\t00000000\t0\t0\t0',
    'wlan0\t00000000\t0200000A\t0003\t0\t0\t600\t00000000\t0\t0\t0',
    'eth0\t00000000\tFE32A8C0\t0003\t0\t0\t100\t00000000\t0\t0\t0',
    'eth0\t0032A8C0\t00000000\t0001\t0\t0\t100\t00FFFFFF\t0\t0\t0',
  ].join('\n');

  const gw = await detectDefaultGateway({
    platform: 'linux',
    endianness: 'LE',
    interfaces: { eth0: [ifaceEntry('192.168.50.25')] },
    readFile: async () => procRoute,
  });
  assert.equal(gw, '192.168.50.254');

  // Verify big-endian decoding as well (C0A832FE -> 192.168.50.254).
  const beProcRoute = [
    'Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask',
    'eth0\t00000000\tC0A832FE\t0003\t0\t0\t50\t00000000',
  ].join('\n');
  const beGw = await detectDefaultGateway({
    platform: 'linux',
    endianness: 'BE',
    interfaces: { eth0: [ifaceEntry('192.168.50.25')] },
    readFile: async () => beProcRoute,
  });
  assert.equal(beGw, '192.168.50.254');
});

test('detectDefaultGateway parses macOS and Windows route output and falls back to LAN subnet only on failure', async () => {
  const darwinGw = await detectDefaultGateway({
    platform: 'darwin',
    interfaces: { en0: [ifaceEntry('10.20.30.40')] },
    execFile: async () => ({
      stdout: [
        '   route to: default',
        'destination: default',
        '       mask: default',
        '    gateway: 10.20.30.254',
        '  interface: en0',
      ].join('\n'),
      stderr: '',
    }),
  });
  assert.equal(darwinGw, '10.20.30.254');

  const winGw = await detectDefaultGateway({
    platform: 'win32',
    interfaces: { Ethernet: [ifaceEntry('192.168.88.10')] },
    execFile: async () => ({
      stdout: [
        'IPv4 Route Table',
        'Active Routes:',
        'Network Destination        Netmask          Gateway       Interface  Metric',
        '          0.0.0.0          0.0.0.0     192.168.88.2    192.168.88.10     55',
        '          0.0.0.0          0.0.0.0    192.168.88.254    192.168.88.10     25',
      ].join('\r\n'),
      stderr: '',
    }),
  });
  assert.equal(winGw, '192.168.88.254');

  // OS detection throws -> falls back to active LAN subnet first host (.1 for /24, network+1 for /22).
  const fallbackGw = await detectDefaultGateway({
    platform: 'linux',
    interfaces: {
      eth0: [ifaceEntry('10.10.5.42', { netmask: '255.255.252.0' })],
    },
    readFile: async () => {
      throw new Error('ENOENT');
    },
  });
  assert.equal(fallbackGw, '10.10.4.1');
});
