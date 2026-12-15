import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import http from 'node:http';
import { test } from 'vitest';
import { PortMapper } from '../src/connector/nat/port-mapper.js';
import { requestNatPmpMapping, requestPcpMapping } from '../src/connector/nat/pmp-pcp.js';
import { discoverSsdpLocations } from '../src/connector/nat/upnp-igd.js';

async function startUdpMock(t, onMessage) {
  const sock = dgram.createSocket('udp4');
  sock.on('message', (msg, rinfo) => onMessage(sock, msg, rinfo));
  await new Promise((resolve) => sock.bind(0, '127.0.0.1', resolve));
  t.onTestFinished(() => {
    try {
      sock.close();
    } catch {
      // Already closed.
    }
  });
  return { sock, port: sock.address().port };
}

function encodeIpv4Mapped(ip) {
  const out = Buffer.alloc(16);
  out[10] = 0xff;
  out[11] = 0xff;
  const parts = ip.split('.').map(Number);
  out[12] = parts[0];
  out[13] = parts[1];
  out[14] = parts[2];
  out[15] = parts[3];
  return out;
}

async function waitFor(predicate, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('Timed out waiting for condition');
}

test('PortMapper maps UDP and TCP via PCP (RFC 6887), verifies nonce, and deletes leases on close()', async (t) => {
  const requests = [];
  const server = await startUdpMock(t, (sock, msg, rinfo) => {
    assert.equal(msg[0], 2);
    assert.equal(msg[1], 1);
    const lifetime = msg.readUInt32BE(4);
    const nonce = Buffer.from(msg.subarray(24, 36));
    const proto = msg[36];
    const internalPort = msg.readUInt16BE(40);
    const suggestedExtPort = msg.readUInt16BE(42);
    requests.push({ lifetime, nonce, proto, internalPort, suggestedExtPort });

    const reply = Buffer.alloc(60);
    reply[0] = 2;
    reply[1] = 0x81;
    reply[3] = 0; // SUCCESS
    reply.writeUInt32BE(lifetime, 4);
    reply.writeUInt32BE(1234, 8);
    nonce.copy(reply, 24);
    reply[36] = proto;
    reply.writeUInt16BE(internalPort, 40);
    reply.writeUInt16BE(lifetime === 0 ? 0 : suggestedExtPort + 1000, 42);
    encodeIpv4Mapped('203.0.113.10').copy(reply, 44);
    sock.send(reply, rinfo.port, rinfo.address);
  });

  const mapper = new PortMapper({
    gateway: '127.0.0.1',
    localIp: '192.168.1.50',
    pcpPort: server.port,
    natPmpPort: server.port,
    timeoutMs: 300,
  });
  t.onTestFinished(() => mapper.close());

  const udp = await mapper.mapPort({
    internalPort: 40000,
    protocol: 'udp',
    leaseDurationSec: 3600,
  });
  assert.deepEqual(udp, {
    protocol: 'udp',
    externalIp: '203.0.113.10',
    externalPort: 41000,
    internalPort: 40000,
    leaseDurationSec: 3600,
    method: 'pcp',
  });

  const tcp = await mapper.mapPort({
    internalPort: 40001,
    protocol: 'tcp',
    leaseDurationSec: 1800,
  });
  assert.deepEqual(tcp, {
    protocol: 'tcp',
    externalIp: '203.0.113.10',
    externalPort: 41001,
    internalPort: 40001,
    leaseDurationSec: 1800,
    method: 'pcp',
  });

  assert.equal(mapper.getActiveMappings().length, 2);
  await mapper.close();

  const deletes = requests.filter((r) => r.lifetime === 0);
  assert.equal(deletes.length, 2);
  // PCP deletion must reuse the original mapping nonce for each protocol/port.
  const udpCreate = requests.find((r) => r.proto === 17 && r.lifetime > 0);
  const udpDelete = deletes.find((r) => r.proto === 17);
  assert.ok(udpCreate && udpDelete);
  assert.equal(udpDelete.nonce.equals(udpCreate.nonce), true);
  assert.equal(mapper.getActiveMappings().length, 0);
});

test('requestPcpMapping rejects forged nonces and double-NAT CGNAT external IPs', async (t) => {
  const badNonceServer = await startUdpMock(t, (sock, msg, rinfo) => {
    const reply = Buffer.alloc(60);
    reply[0] = 2;
    reply[1] = 0x81;
    reply[3] = 0;
    reply.writeUInt32BE(3600, 4);
    Buffer.alloc(12, 0xaa).copy(reply, 24); // Wrong nonce!
    reply[36] = msg[36];
    reply.writeUInt16BE(msg.readUInt16BE(40), 40);
    reply.writeUInt16BE(msg.readUInt16BE(42), 42);
    encodeIpv4Mapped('203.0.113.10').copy(reply, 44);
    sock.send(reply, rinfo.port, rinfo.address);
  });

  const badNonce = await requestPcpMapping({
    gateway: '127.0.0.1',
    port: badNonceServer.port,
    internalPort: 41234,
    protocol: 'udp',
    leaseDurationSec: 600,
    timeoutMs: 200,
  });
  assert.equal(badNonce.status, 'failed');

  const cgnatServer = await startUdpMock(t, (sock, msg, rinfo) => {
    const reply = Buffer.alloc(60);
    reply[0] = 2;
    reply[1] = 0x81;
    reply[3] = 0;
    reply.writeUInt32BE(3600, 4);
    msg.subarray(24, 36).copy(reply, 24);
    reply[36] = msg[36];
    reply.writeUInt16BE(msg.readUInt16BE(40), 40);
    reply.writeUInt16BE(msg.readUInt16BE(42), 42);
    encodeIpv4Mapped('100.64.12.34').copy(reply, 44); // CGNAT external IP -> reject
    sock.send(reply, rinfo.port, rinfo.address);
  });

  const cgnatRes = await requestPcpMapping({
    gateway: '127.0.0.1',
    port: cgnatServer.port,
    internalPort: 41234,
    protocol: 'udp',
    leaseDurationSec: 600,
    timeoutMs: 200,
  });
  assert.equal(cgnatRes.status, 'failed');
});

test('PortMapper falls back from PCP UNSUPP_VERSION to NAT-PMP for UDP & TCP and deletes on close()', async (t) => {
  const deleted = [];
  const server = await startUdpMock(t, (sock, msg, rinfo) => {
    // Reply NAT-PMP UNSUPP_VERSION (version=0, resultCode=1) when PCP v2 arrives.
    if (msg[0] === 2) {
      const errReply = Buffer.alloc(8);
      errReply[0] = 0;
      errReply[1] = 128;
      errReply.writeUInt16BE(1, 2); // UNSUPP_VERSION
      sock.send(errReply, rinfo.port, rinfo.address);
      return;
    }
    if (msg[0] === 0 && msg[1] === 0) {
      const addrReply = Buffer.alloc(12);
      addrReply[0] = 0;
      addrReply[1] = 128;
      addrReply.writeUInt16BE(0, 2);
      addrReply.writeUInt32BE(99, 4);
      addrReply[8] = 198;
      addrReply[9] = 51;
      addrReply[10] = 100;
      addrReply[11] = 7;
      sock.send(addrReply, rinfo.port, rinfo.address);
      return;
    }
    if (msg[0] === 0 && (msg[1] === 1 || msg[1] === 2)) {
      const internalPort = msg.readUInt16BE(4);
      const suggestedExtPort = msg.readUInt16BE(6);
      const lifetime = msg.readUInt32BE(8);
      if (lifetime === 0) deleted.push({ opcode: msg[1], internalPort });
      const reply = Buffer.alloc(16);
      reply[0] = 0;
      reply[1] = 128 + msg[1];
      reply.writeUInt16BE(0, 2);
      reply.writeUInt32BE(100, 4);
      reply.writeUInt16BE(internalPort, 8);
      reply.writeUInt16BE(lifetime === 0 ? 0 : suggestedExtPort + 5, 10);
      reply.writeUInt32BE(lifetime, 12);
      sock.send(reply, rinfo.port, rinfo.address);
    }
  });

  const mapper = new PortMapper({
    gateway: '127.0.0.1',
    pcpPort: server.port,
    natPmpPort: server.port,
    timeoutMs: 300,
  });
  t.onTestFinished(() => mapper.close());

  const udp = await mapper.mapPort({
    internalPort: 50000,
    protocol: 'udp',
    leaseDurationSec: 3600,
  });
  assert.deepEqual(udp, {
    protocol: 'udp',
    externalIp: '198.51.100.7',
    externalPort: 50005,
    internalPort: 50000,
    leaseDurationSec: 3600,
    method: 'nat-pmp',
  });

  const tcp = await mapper.mapPort({
    internalPort: 50010,
    protocol: 'tcp',
    leaseDurationSec: 3600,
  });
  assert.deepEqual(tcp, {
    protocol: 'tcp',
    externalIp: '198.51.100.7',
    externalPort: 50015,
    internalPort: 50010,
    leaseDurationSec: 3600,
    method: 'nat-pmp',
  });

  await mapper.close();
  assert.equal(deleted.length, 2);
  assert.ok(deleted.some((d) => d.opcode === 1 && d.internalPort === 50000));
  assert.ok(deleted.some((d) => d.opcode === 2 && d.internalPort === 50010));

  // Verify double-NAT private IP rejected by NAT-PMP directly.
  const privatePmp = await startUdpMock(t, (sock, msg, rinfo) => {
    if (msg[0] === 0 && msg[1] === 0) {
      const addrReply = Buffer.from([0, 128, 0, 0, 0, 0, 0, 1, 192, 168, 100, 2]);
      sock.send(addrReply, rinfo.port, rinfo.address);
    }
  });
  const rejected = await requestNatPmpMapping({
    gateway: '127.0.0.1',
    port: privatePmp.port,
    internalPort: 50020,
    protocol: 'udp',
    leaseDurationSec: 600,
    timeoutMs: 200,
  });
  assert.equal(rejected, null);
});

test('PortMapper falls back to UPnP IGD (SSDP + root XML + SOAP) for UDP & TCP, handles 718/725, and deletes on close()', async (t) => {
  const soapCalls = [];
  let fail718Once = true;
  let fail725Once = true;

  const httpServer = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/rootDesc.xml') {
      res.writeHead(200, { 'Content-Type': 'text/xml' });
      res.end(`<?xml version="1.0"?>
        <root xmlns="urn:schemas-upnp-org:device-1-0">
          <device>
            <serviceList>
              <service>
                <serviceType>urn:schemas-upnp-org:service:WANIPConnection:2</serviceType>
                <controlURL>/ctl/IPConn</controlURL>
              </service>
            </serviceList>
          </device>
        </root>`);
      return;
    }

    if (req.method === 'POST' && req.url === '/ctl/IPConn') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        const action = String(req.headers.soapaction || '');
        soapCalls.push({ action, body });

        if (action.includes('#GetExternalIPAddress')) {
          res.writeHead(200, { 'Content-Type': 'text/xml' });
          res.end(
            '<s:Envelope><s:Body><u:GetExternalIPAddressResponse><NewExternalIPAddress>203.0.113.99</NewExternalIPAddress></u:GetExternalIPAddressResponse></s:Body></s:Envelope>',
          );
          return;
        }
        if (action.includes('#AddPortMapping')) {
          if (body.includes('<NewProtocol>UDP</NewProtocol>') && fail725Once) {
            fail725Once = false;
            res.writeHead(500, { 'Content-Type': 'text/xml' });
            res.end('<UPnPError><errorCode>725</errorCode></UPnPError>');
            return;
          }
          if (body.includes('<NewProtocol>TCP</NewProtocol>') && fail718Once) {
            fail718Once = false;
            res.writeHead(500, { 'Content-Type': 'text/xml' });
            res.end('<UPnPError><errorCode>718</errorCode></UPnPError>');
            return;
          }
          res.writeHead(200, { 'Content-Type': 'text/xml' });
          res.end('<s:Envelope><s:Body><u:AddPortMappingResponse/></s:Body></s:Envelope>');
          return;
        }
        if (action.includes('#DeletePortMapping')) {
          res.writeHead(200, { 'Content-Type': 'text/xml' });
          res.end('<s:Envelope><s:Body><u:DeletePortMappingResponse/></s:Body></s:Envelope>');
          return;
        }
        res.writeHead(404);
        res.end();
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  t.onTestFinished(() => new Promise((resolve) => httpServer.close(() => resolve())));
  const httpPort = httpServer.address().port;

  // Mock SSDP responder sending both a malicious external URL (must be ignored) and our local router XML.
  const ssdpServer = await startUdpMock(t, (sock, msg, rinfo) => {
    const text = msg.toString('utf8');
    if (!text.startsWith('M-SEARCH')) return;
    const rogue = Buffer.from(
      'HTTP/1.1 200 OK\r\nLOCATION: http://169.254.169.254/latest/meta-data/\r\nST: urn:schemas-upnp-org:device:InternetGatewayDevice:1\r\n\r\n',
    );
    const valid = Buffer.from(
      `HTTP/1.1 200 OK\r\nLOCATION: http://127.0.0.1:${httpPort}/rootDesc.xml\r\nST: urn:schemas-upnp-org:device:InternetGatewayDevice:2\r\n\r\n`,
    );
    sock.send(rogue, rinfo.port, rinfo.address);
    sock.send(valid, rinfo.port, rinfo.address);
  });

  // SSRF guard must reject metadata URL and keep only allowed local location.
  const locations = await discoverSsdpLocations({
    ssdpHost: '127.0.0.1',
    ssdpPort: ssdpServer.port,
    timeoutMs: 300,
    settleMs: 50,
    allowLoopbackForTest: true,
  });
  assert.deepEqual(locations, [`http://127.0.0.1:${httpPort}/rootDesc.xml`]);

  // Point gateway to null so PCP/NAT-PMP are skipped cleanly and UPnP handles both UDP and TCP.
  const mapper = new PortMapper({
    gateway: null,
    localIp: '192.168.1.42',
    ssdpHost: '127.0.0.1',
    ssdpPort: ssdpServer.port,
    timeoutMs: 400,
    ssdpSettleMs: 50,
    allowLoopbackForTest: true,
  });
  t.onTestFinished(() => mapper.close());

  const udp = await mapper.mapPort({
    internalPort: 45000,
    protocol: 'udp',
    description: 'herdr-udp',
    leaseDurationSec: 3600,
  });
  // Error 725 triggered retry with permanent leaseDurationSec = 0.
  assert.deepEqual(udp, {
    protocol: 'udp',
    externalIp: '203.0.113.99',
    externalPort: 45000,
    internalPort: 45000,
    leaseDurationSec: 0,
    method: 'upnp',
  });

  const tcp = await mapper.mapPort({
    internalPort: 45001,
    protocol: 'tcp',
    description: 'herdr-tcp',
    leaseDurationSec: 3600,
  });
  // Error 718 triggered retry on alternate external port.
  assert.equal(tcp?.method, 'upnp');
  assert.equal(tcp?.protocol, 'tcp');
  assert.equal(tcp?.externalIp, '203.0.113.99');
  assert.equal(tcp?.internalPort, 45001);
  assert.notEqual(tcp?.externalPort, 45001);

  await mapper.close();
  const deleteCalls = soapCalls.filter((c) => c.action.includes('#DeletePortMapping'));
  assert.equal(deleteCalls.length, 2);
  assert.ok(deleteCalls.some((c) => c.body.includes('<NewProtocol>UDP</NewProtocol>')));
  assert.ok(deleteCalls.some((c) => c.body.includes('<NewProtocol>TCP</NewProtocol>')));
});

test('PortMapper automatically renews leases at 50% duration and triggers onMappingChanged when IP/port rotates', async (t) => {
  let mapCount = 0;
  const changes = [];

  const server = await startUdpMock(t, (sock, msg, rinfo) => {
    const lifetime = msg.readUInt32BE(4);
    const nonce = msg.subarray(24, 36);
    const proto = msg[36];
    const internalPort = msg.readUInt16BE(40);
    if (lifetime > 0) mapCount += 1;

    const extIp = mapCount >= 2 ? '203.0.113.200' : '203.0.113.100';
    const extPort = mapCount >= 2 ? 49100 : 49000;

    const reply = Buffer.alloc(60);
    reply[0] = 2;
    reply[1] = 0x81;
    reply[3] = 0;
    // Grant 1-second lease -> PortMapper renews at ~500ms.
    reply.writeUInt32BE(lifetime === 0 ? 0 : 1, 4);
    nonce.copy(reply, 24);
    reply[36] = proto;
    reply.writeUInt16BE(internalPort, 40);
    reply.writeUInt16BE(lifetime === 0 ? 0 : extPort, 42);
    encodeIpv4Mapped(extIp).copy(reply, 44);
    sock.send(reply, rinfo.port, rinfo.address);
  });

  const mapper = new PortMapper({
    gateway: '127.0.0.1',
    pcpPort: server.port,
    natPmpPort: server.port,
    timeoutMs: 200,
    onMappingChanged: (next, previous) => changes.push({ next, previous }),
  });
  t.onTestFinished(() => mapper.close());

  const initial = await mapper.mapPort({
    internalPort: 49000,
    protocol: 'udp',
    leaseDurationSec: 1,
  });
  assert.equal(initial?.externalIp, '203.0.113.100');
  assert.equal(initial?.externalPort, 49000);

  await waitFor(() => changes.length >= 1, 2_000);
  assert.equal(changes[0].previous.externalIp, '203.0.113.100');
  assert.equal(changes[0].previous.externalPort, 49000);
  assert.equal(changes[0].next.externalIp, '203.0.113.200');
  assert.equal(changes[0].next.externalPort, 49100);

  const active = mapper.getActiveMappings();
  assert.equal(active[0].externalIp, '203.0.113.200');
  assert.equal(active[0].externalPort, 49100);
});
