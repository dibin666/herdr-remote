import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import dgram from 'node:dgram';
import { test } from 'vitest';
import {
  STUN_ATTR_CHANGE_REQUEST,
  STUN_ATTR_XOR_MAPPED_ADDRESS,
  STUN_BINDING_ERROR_RESPONSE,
  STUN_BINDING_REQUEST,
  STUN_BINDING_RESPONSE,
  STUN_ERROR_BAD_REQUEST,
  STUN_ERROR_UNKNOWN_ATTRIBUTE,
  STUN_MAGIC_COOKIE,
  buildStunBindingRequest,
  buildStunBindingResponse,
  buildStunErrorResponse,
  formatIpv4Bytes,
  formatIpv6Bytes,
  normalizeIpAddress,
  parseIpv4Bytes,
  parseIpv6Bytes,
  parseStunBindingRequest,
  parseStunPacket,
} from '../src/server/stun-packet.js';
import { StunServer, createStunServer } from '../src/server/stun-server.js';

function createUdpClient(t, type = 'udp4', bindHost = type === 'udp6' ? '::1' : '127.0.0.1') {
  const client = dgram.createSocket(type);
  t.onTestFinished(() => new Promise((resolve) => client.close(() => resolve())));
  return new Promise((resolve, reject) => {
    client.once('error', reject);
    client.bind(0, bindHost, () => {
      client.off('error', reject);
      resolve(client);
    });
  });
}

function sendAndReceive(client, packet, port, host, timeoutMs = 2_000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      client.off('message', onMessage);
      reject(new Error(`STUN timeout waiting for reply from ${host}:${port}`));
    }, timeoutMs);
    const onMessage = (msg, rinfo) => {
      clearTimeout(timer);
      resolve({ msg, rinfo });
    };
    client.once('message', onMessage);
    client.send(packet, port, host, (error) => {
      if (error) {
        clearTimeout(timer);
        client.off('message', onMessage);
        reject(error);
      }
    });
  });
}

test('stun-packet round-trips RFC 5389 / RFC 5780 requests, responses, and errors for IPv4 and IPv6', () => {
  // IP parsing and canonical formatting.
  assert.equal(formatIpv4Bytes(parseIpv4Bytes('::ffff:192.0.2.5')), '192.0.2.5');
  assert.equal(parseIpv4Bytes('0177.0.0.1'), null);
  assert.equal(
    formatIpv6Bytes(parseIpv6Bytes('2001:0db8:0000:0000:0000:0000:0000:0001')),
    '2001:db8::1',
  );
  assert.equal(formatIpv6Bytes(parseIpv6Bytes('2001:db8:0:1:2:3:4:5')), '2001:db8:0:1:2:3:4:5');
  assert.deepEqual(normalizeIpAddress('::ffff:7f00:1')?.address, '127.0.0.1');
  assert.deepEqual(normalizeIpAddress('::ffff:7f00:1')?.family, 'ipv4');

  // Binding Request with CHANGE-REQUEST and SOFTWARE.
  const { packet: reqPacket, transactionId } = buildStunBindingRequest({
    changeIp: true,
    changePort: true,
    software: 'test-client',
  });
  const parsedReq = parseStunPacket(reqPacket);
  assert.ok(parsedReq);
  assert.equal(parsedReq.messageType, STUN_BINDING_REQUEST);
  assert.deepEqual(parsedReq.transactionId, transactionId);
  assert.deepEqual(parsedReq.changeRequest, { changeIp: true, changePort: true });
  assert.equal(parsedReq.software, 'test-client');
  assert.deepEqual(parseStunBindingRequest(reqPacket), transactionId);

  // Binding Response (IPv4) with all attributes, verifying XOR-MAPPED-ADDRESS is first.
  const v4Resp = buildStunBindingResponse(transactionId, '203.0.113.42', 49_152, {
    includeMappedAddress: true,
    responseOrigin: { address: '198.51.100.1', port: 3478 },
    otherAddress: { address: '198.51.100.2', port: 3479 },
    software: 'herdr-remote-relay',
  });
  assert.ok(v4Resp);
  assert.equal(v4Resp.readUInt16BE(20), STUN_ATTR_XOR_MAPPED_ADDRESS);
  const parsedV4 = parseStunPacket(v4Resp);
  assert.ok(parsedV4);
  assert.equal(parsedV4.messageType, STUN_BINDING_RESPONSE);
  assert.deepEqual(parsedV4.xorMappedAddress, {
    address: '203.0.113.42',
    port: 49_152,
    family: 'ipv4',
  });
  assert.deepEqual(parsedV4.mappedAddress, {
    address: '203.0.113.42',
    port: 49_152,
    family: 'ipv4',
  });
  assert.deepEqual(parsedV4.responseOrigin, {
    address: '198.51.100.1',
    port: 3478,
    family: 'ipv4',
  });
  assert.deepEqual(parsedV4.otherAddress, {
    address: '198.51.100.2',
    port: 3479,
    family: 'ipv4',
  });
  assert.equal(parsedV4.software, 'herdr-remote-relay');

  // Binding Response (IPv6).
  const v6Resp = buildStunBindingResponse(transactionId, '2001:db8::cafe', 54_321, {
    responseOrigin: { address: '2001:db8::1', port: 3478 },
    otherAddress: { address: '2001:db8::2', port: 3479 },
  });
  assert.ok(v6Resp);
  const parsedV6 = parseStunPacket(v6Resp);
  assert.ok(parsedV6);
  assert.deepEqual(parsedV6.xorMappedAddress, {
    address: '2001:db8::cafe',
    port: 54_321,
    family: 'ipv6',
  });
  assert.deepEqual(parsedV6.responseOrigin, {
    address: '2001:db8::1',
    port: 3478,
    family: 'ipv6',
  });
  assert.deepEqual(parsedV6.otherAddress, {
    address: '2001:db8::2',
    port: 3479,
    family: 'ipv6',
  });

  // Error Response (420 Unknown Attribute + 400 Bad Request).
  const err420 = buildStunErrorResponse({
    transactionId,
    code: STUN_ERROR_UNKNOWN_ATTRIBUTE,
    unknownAttributes: [STUN_ATTR_CHANGE_REQUEST],
    responseOrigin: { address: '198.51.100.1', port: 3478 },
    software: 'herdr-remote-relay',
  });
  assert.ok(err420);
  const parsed420 = parseStunPacket(err420);
  assert.ok(parsed420);
  assert.equal(parsed420.messageType, STUN_BINDING_ERROR_RESPONSE);
  assert.deepEqual(parsed420.errorCode, { code: 420, reason: 'Unknown Attribute' });
  assert.deepEqual(parsed420.unknownAttributes, [STUN_ATTR_CHANGE_REQUEST]);
  assert.deepEqual(parsed420.responseOrigin, {
    address: '198.51.100.1',
    port: 3478,
    family: 'ipv4',
  });

  const err400 = buildStunErrorResponse({ transactionId, code: STUN_ERROR_BAD_REQUEST });
  assert.ok(err400);
  assert.deepEqual(parseStunPacket(err400)?.errorCode, { code: 400, reason: 'Bad Request' });

  // Malformed packets return null.
  assert.equal(parseStunPacket(Buffer.alloc(10)), null);
  const badCookie = Buffer.from(reqPacket);
  badCookie.writeUInt32BE(0xdeadbeef, 4);
  assert.equal(parseStunPacket(badCookie), null);
  const badTopBits = Buffer.alloc(20);
  badTopBits.writeUInt16BE(0xc001, 0);
  badTopBits.writeUInt32BE(STUN_MAGIC_COOKIE, 4);
  assert.equal(parseStunPacket(badTopBits), null);
});

test('single-port RFC 5389 STUN server answers Binding Requests and returns 420 for Change-Port/Change-IP', async (t) => {
  const stun = new StunServer();
  const addr = await stun.listen(0, '127.0.0.1');
  t.onTestFinished(() => stun.close());

  assert.deepEqual(stun.getPorts(), { port: addr.port, altPort: 0, altIpBound: false });

  const client = await createUdpClient(t, 'udp4', '127.0.0.1');
  const localPort = client.address().port;

  const { packet: req, transactionId } = buildStunBindingRequest();
  const { msg } = await sendAndReceive(client, req, addr.port, '127.0.0.1');
  const parsed = parseStunPacket(msg);
  assert.ok(parsed);
  assert.equal(parsed.messageType, STUN_BINDING_RESPONSE);
  assert.deepEqual(parsed.transactionId, transactionId);
  assert.deepEqual(parsed.xorMappedAddress, {
    address: '127.0.0.1',
    port: localPort,
    family: 'ipv4',
  });
  assert.deepEqual(parsed.responseOrigin, {
    address: '127.0.0.1',
    port: addr.port,
    family: 'ipv4',
  });
  assert.equal(parsed.otherAddress, undefined);

  // Change-Port on single-port server -> 420.
  const { packet: cpReq, transactionId: cpTx } = buildStunBindingRequest({ changePort: true });
  const { msg: cpReply } = await sendAndReceive(client, cpReq, addr.port, '127.0.0.1');
  const parsedCp = parseStunPacket(cpReply);
  assert.ok(parsedCp);
  assert.equal(parsedCp.messageType, STUN_BINDING_ERROR_RESPONSE);
  assert.deepEqual(parsedCp.transactionId, cpTx);
  assert.equal(parsedCp.errorCode?.code, STUN_ERROR_UNKNOWN_ATTRIBUTE);
  assert.deepEqual(parsedCp.unknownAttributes, [STUN_ATTR_CHANGE_REQUEST]);

  // Change-IP on single-port server -> 420.
  const { packet: ciReq } = buildStunBindingRequest({ changeIp: true });
  const { msg: ciReply } = await sendAndReceive(client, ciReq, addr.port, '127.0.0.1');
  assert.equal(parseStunPacket(ciReply)?.errorCode?.code, STUN_ERROR_UNKNOWN_ATTRIBUTE);

  assert.deepEqual(stun.getStats(), {
    requests: 3,
    changePortResponses: 0,
    changeIpResponses: 0,
    ipv6Requests: 0,
    errors: 2,
  });
});

test('dual-port single-IP STUN server supports Change-Port and RESPONSE-ORIGIN, omits OTHER-ADDRESS, and returns 420 on Change-IP', async (t) => {
  const stun = await createStunServer({
    port: 0,
    host: '127.0.0.1',
    enableEphemeralAltPort: true,
    publicHost: '203.0.113.10',
  });
  t.onTestFinished(() => stun.close());

  const ports = stun.getPorts();
  assert.ok(ports.port > 0);
  assert.ok(ports.altPort > 0);
  assert.notEqual(ports.port, ports.altPort);
  assert.equal(ports.altIpBound, false);

  const client = await createUdpClient(t, 'udp4', '127.0.0.1');
  const localPort = client.address().port;

  // Normal request to primary port -> reply from primary port, no OTHER-ADDRESS.
  const plain = buildStunBindingRequest();
  const r1 = await sendAndReceive(client, plain.packet, ports.port, '127.0.0.1');
  assert.equal(r1.rinfo.port, ports.port);
  const p1 = parseStunPacket(r1.msg);
  assert.ok(p1);
  assert.equal(p1.messageType, STUN_BINDING_RESPONSE);
  assert.deepEqual(p1.xorMappedAddress, { address: '127.0.0.1', port: localPort, family: 'ipv4' });
  assert.deepEqual(p1.responseOrigin, {
    address: '203.0.113.10',
    port: ports.port,
    family: 'ipv4',
  });
  assert.equal(p1.otherAddress, undefined);

  // Change-Port to primary port -> reply arrives FROM altPort!
  const cp1 = buildStunBindingRequest({ changePort: true });
  const r2 = await sendAndReceive(client, cp1.packet, ports.port, '127.0.0.1');
  assert.equal(r2.rinfo.port, ports.altPort);
  const p2 = parseStunPacket(r2.msg);
  assert.ok(p2);
  assert.equal(p2.messageType, STUN_BINDING_RESPONSE);
  assert.deepEqual(p2.transactionId, cp1.transactionId);
  assert.deepEqual(p2.responseOrigin, {
    address: '203.0.113.10',
    port: ports.altPort,
    family: 'ipv4',
  });
  assert.equal(p2.otherAddress, undefined);

  // Reverse: Change-Port sent to altPort -> reply arrives FROM primary port!
  const cp2 = buildStunBindingRequest({ changePort: true });
  const r3 = await sendAndReceive(client, cp2.packet, ports.altPort, '127.0.0.1');
  assert.equal(r3.rinfo.port, ports.port);
  const p3 = parseStunPacket(r3.msg);
  assert.deepEqual(p3?.responseOrigin, {
    address: '203.0.113.10',
    port: ports.port,
    family: 'ipv4',
  });

  // Change-IP on single-IP server -> STUN error 420 from primary port.
  const ci = buildStunBindingRequest({ changeIp: true });
  const r4 = await sendAndReceive(client, ci.packet, ports.port, '127.0.0.1');
  assert.equal(r4.rinfo.port, ports.port);
  const p4 = parseStunPacket(r4.msg);
  assert.equal(p4?.messageType, STUN_BINDING_ERROR_RESPONSE);
  assert.equal(p4?.errorCode?.code, STUN_ERROR_UNKNOWN_ATTRIBUTE);

  assert.deepEqual(stun.getStats(), {
    requests: 4,
    changePortResponses: 2,
    changeIpResponses: 0,
    ipv6Requests: 0,
    errors: 1,
  });
});

test('dual-stack STUN server handles IPv6 and IPv4 clients with Change-Port and stats tracking', async (t) => {
  let stun;
  try {
    stun = await createStunServer({
      port: 0,
      host: '::',
      enableEphemeralAltPort: true,
      publicHost: '203.0.113.10',
      publicIpv6Host: '2001:db8::10',
    });
  } catch (error) {
    if (['EAFNOSUPPORT', 'EADDRNOTAVAIL'].includes(error?.code)) return;
    throw error;
  }
  t.onTestFinished(() => stun.close());

  const ports = stun.getPorts();
  const addr = stun.address();
  // Skip IPv6 assertions only if the kernel forced IPv4 fallback.
  if (addr?.host === '::') {
    const v6Client = await createUdpClient(t, 'udp6', '::1');
    const v6LocalPort = v6Client.address().port;

    const req1 = buildStunBindingRequest();
    const res1 = await sendAndReceive(v6Client, req1.packet, ports.port, '::1');
    const parsed1 = parseStunPacket(res1.msg);
    assert.ok(parsed1);
    assert.deepEqual(parsed1.xorMappedAddress, {
      address: '::1',
      port: v6LocalPort,
      family: 'ipv6',
    });
    assert.deepEqual(parsed1.responseOrigin, {
      address: '2001:db8::10',
      port: ports.port,
      family: 'ipv6',
    });

    const req2 = buildStunBindingRequest({ changePort: true });
    const res2 = await sendAndReceive(v6Client, req2.packet, ports.port, '::1');
    assert.equal(res2.rinfo.port, ports.altPort);
    const parsed2 = parseStunPacket(res2.msg);
    assert.deepEqual(parsed2?.responseOrigin, {
      address: '2001:db8::10',
      port: ports.altPort,
      family: 'ipv6',
    });

    // IPv4 client also hits the same dual-stack '::' listener.
    const v4Client = await createUdpClient(t, 'udp4', '127.0.0.1');
    const v4LocalPort = v4Client.address().port;
    const req3 = buildStunBindingRequest({ changePort: true });
    const res3 = await sendAndReceive(v4Client, req3.packet, ports.port, '127.0.0.1');
    assert.equal(res3.rinfo.port, ports.altPort);
    const parsed3 = parseStunPacket(res3.msg);
    assert.deepEqual(parsed3?.xorMappedAddress, {
      address: '127.0.0.1',
      port: v4LocalPort,
      family: 'ipv4',
    });
    assert.deepEqual(parsed3?.responseOrigin, {
      address: '203.0.113.10',
      port: ports.altPort,
      family: 'ipv4',
    });

    assert.deepEqual(stun.getStats(), {
      requests: 3,
      changePortResponses: 2,
      changeIpResponses: 0,
      ipv6Requests: 2,
      errors: 0,
    });
  }
});

test('full dual-IP RFC 5780 STUN server sets OTHER-ADDRESS and answers Change-IP and Change-IP+Port', async (t) => {
  const stun = await createStunServer({
    port: 0,
    host: '127.0.0.1',
    enableEphemeralAltPort: true,
    altBind: '127.0.0.2',
    publicHost: '198.51.100.1',
    publicAltHost: '198.51.100.2',
  });
  t.onTestFinished(() => stun.close());

  const ports = stun.getPorts();
  assert.ok(ports.port > 0);
  assert.ok(ports.altPort > 0);
  assert.equal(ports.altIpBound, true);

  const client = await createUdpClient(t, 'udp4', '127.0.0.1');

  // Plain request to IP1:P1 -> RESPONSE-ORIGIN=IP1:P1, OTHER-ADDRESS=IP2:P2.
  const r1 = await sendAndReceive(
    client,
    buildStunBindingRequest().packet,
    ports.port,
    '127.0.0.1',
  );
  assert.equal(r1.rinfo.address, '127.0.0.1');
  assert.equal(r1.rinfo.port, ports.port);
  const p1 = parseStunPacket(r1.msg);
  assert.deepEqual(p1?.responseOrigin, {
    address: '198.51.100.1',
    port: ports.port,
    family: 'ipv4',
  });
  assert.deepEqual(p1?.otherAddress, {
    address: '198.51.100.2',
    port: ports.altPort,
    family: 'ipv4',
  });

  // Change-IP only -> reply from 127.0.0.2:P1.
  const r2 = await sendAndReceive(
    client,
    buildStunBindingRequest({ changeIp: true }).packet,
    ports.port,
    '127.0.0.1',
  );
  assert.equal(r2.rinfo.address, '127.0.0.2');
  assert.equal(r2.rinfo.port, ports.port);
  const p2 = parseStunPacket(r2.msg);
  assert.deepEqual(p2?.responseOrigin, {
    address: '198.51.100.2',
    port: ports.port,
    family: 'ipv4',
  });
  assert.deepEqual(p2?.otherAddress, {
    address: '198.51.100.2',
    port: ports.altPort,
    family: 'ipv4',
  });

  // Change-IP + Change-Port -> reply from 127.0.0.2:P2.
  const r3 = await sendAndReceive(
    client,
    buildStunBindingRequest({ changeIp: true, changePort: true }).packet,
    ports.port,
    '127.0.0.1',
  );
  assert.equal(r3.rinfo.address, '127.0.0.2');
  assert.equal(r3.rinfo.port, ports.altPort);
  const p3 = parseStunPacket(r3.msg);
  assert.deepEqual(p3?.responseOrigin, {
    address: '198.51.100.2',
    port: ports.altPort,
    family: 'ipv4',
  });

  assert.deepEqual(stun.getStats(), {
    requests: 3,
    changePortResponses: 1,
    changeIpResponses: 2,
    ipv6Requests: 0,
    errors: 0,
  });
});

test('createStunServer validates invalid port and duplicate bind options cleanly', async () => {
  await assert.rejects(
    () => createStunServer({ port: 3478, altPort: 3478, host: '127.0.0.1' }),
    /altPort must differ/,
  );
  await assert.rejects(
    () => createStunServer({ port: 0, host: '127.0.0.1', altBind: '127.0.0.1' }),
    /altBind must differ/,
  );
  await assert.rejects(
    () => createStunServer({ port: 70_000, host: '127.0.0.1' }),
    /Invalid STUN port/,
  );

  // Sanity-check random txId rejected when wrong length.
  assert.equal(buildStunBindingResponse(crypto.randomBytes(8), '127.0.0.1', 1234), null);
});

test('STUN server ignores non-STUN UDP packets, honors altPort: 0, and supports includeMappedAddress', async (t) => {
  const stun = await createStunServer({
    port: 0,
    host: '127.0.0.1',
    altPort: 0,
    includeMappedAddress: true,
    software: '',
  });
  t.onTestFinished(() => stun.close());

  const ports = stun.getPorts();
  assert.equal(ports.altPort, 0);
  assert.equal(ports.altIpBound, false);

  const client = await createUdpClient(t, 'udp4', '127.0.0.1');
  const localPort = client.address().port;

  // Send non-STUN garbage first; server must ignore it without incrementing stats.
  await new Promise((resolve, reject) =>
    client.send(Buffer.from('not-a-stun-packet'), ports.port, '127.0.0.1', (err) =>
      err ? reject(err) : resolve(),
    ),
  );

  const { packet, transactionId } = buildStunBindingRequest();
  const { msg } = await sendAndReceive(client, packet, ports.port, '127.0.0.1');
  const parsed = parseStunPacket(msg);
  assert.ok(parsed);
  assert.deepEqual(parsed.transactionId, transactionId);
  assert.deepEqual(parsed.xorMappedAddress, {
    address: '127.0.0.1',
    port: localPort,
    family: 'ipv4',
  });
  assert.deepEqual(parsed.mappedAddress, {
    address: '127.0.0.1',
    port: localPort,
    family: 'ipv4',
  });
  assert.equal(parsed.software, undefined);
  assert.equal(stun.getStats().requests, 1);
});
