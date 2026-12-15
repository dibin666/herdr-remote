import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { test } from 'vitest';
import {
  TURN_TTL_DEFAULT_SEC,
  TURN_TTL_MAX_SEC,
  TURN_TTL_MIN_SEC,
  mintTurnCredentials,
  sanitizeTurnUrls,
} from '../src/server/turn-credentials.js';

test('mintTurnCredentials matches coturn TURN REST HMAC-SHA1 test vector', () => {
  const secret = 'my-super-secret-coturn-key';
  const nowMs = 1_700_000_000_500;
  const creds = mintTurnCredentials({
    urls: ['turn:turn.example.com:3478?transport=udp', 'turns:turn.example.com:5349?transport=tcp'],
    secret,
    ttlSec: 600,
    userId: 'host-42',
    nowMs,
  });

  // Floor(1_700_000_000_500 / 1000) + 600 = 1_700_000_600.
  assert.equal(creds.username, '1700000600:host-42');
  assert.equal(creds.expiresAtMs, 1_700_000_600_000);
  assert.deepEqual(creds.urls, [
    'turn:turn.example.com:3478?transport=udp',
    'turns:turn.example.com:5349?transport=tcp',
  ]);

  // Hardcoded independent HMAC-SHA1 base64 vectors (coturn --use-auth-secret).
  assert.equal(creds.credential, 'DZirxoTcy1UmTAUO8tq2PJ0WcIk=');

  const expectedCredential = crypto
    .createHmac('sha1', secret)
    .update('1700000600:host-42', 'utf8')
    .digest('base64');
  assert.equal(creds.credential, expectedCredential);

  const vector = mintTurnCredentials({
    urls: 'turn:relay.example:3478',
    secret: 'secret',
    ttlSec: 3600,
    userId: 'alice',
    nowMs: 1_000_000_000_000,
  });
  assert.equal(vector.username, '1000003600:alice');
  assert.equal(vector.credential, 'UilPMdkYZvSm74dWNcj0xmQaPZ8=');
});

test('mintTurnCredentials clamps TTL to 60..86400 and defaults to 3600', () => {
  const nowMs = 1_700_000_000_000;
  const baseSec = 1_700_000_000;

  const low = mintTurnCredentials({
    urls: ['turn:a.example:3478'],
    secret: 's',
    ttlSec: 5,
    userId: 'u',
    nowMs,
  });
  assert.equal(low.username, `${baseSec + TURN_TTL_MIN_SEC}:u`);
  assert.equal(low.expiresAtMs, (baseSec + TURN_TTL_MIN_SEC) * 1_000);

  const high = mintTurnCredentials({
    urls: ['turn:a.example:3478'],
    secret: 's',
    ttlSec: 999_999,
    userId: 'u',
    nowMs,
  });
  assert.equal(high.username, `${baseSec + TURN_TTL_MAX_SEC}:u`);
  assert.equal(high.expiresAtMs, (baseSec + TURN_TTL_MAX_SEC) * 1_000);

  const fallback = mintTurnCredentials({
    urls: ['turn:a.example:3478'],
    secret: 's',
    nowMs,
  });
  assert.equal(fallback.username, `${baseSec + TURN_TTL_DEFAULT_SEC}:herdr`);

  const nanTtl = mintTurnCredentials({
    urls: ['turn:a.example:3478'],
    secret: 's',
    ttlSec: Number.NaN,
    userId: 'u',
    nowMs,
  });
  assert.equal(nanTtl.username, `${baseSec + TURN_TTL_DEFAULT_SEC}:u`);
});

test('sanitizeTurnUrls and mintTurnCredentials filter non-TURN URLs, sanitize userId, and reject invalid config', () => {
  const filtered = sanitizeTurnUrls(
    'stun:stun.example:3478, turn:a.example:3478, http://evil.example, turns:b.example:5349, turn:a.example:3478',
  );
  assert.deepEqual(filtered, ['turn:a.example:3478', 'turns:b.example:5349']);

  // Strips ':' and unsafe chars from userId so coturn's timestamp:user split cannot be forged.
  const sanitized = mintTurnCredentials({
    urls: ['turn:a.example:3478'],
    secret: 'key123',
    userId: 'bad:user/name?x=1',
    nowMs: 1_700_000_000_000,
  });
  assert.equal(sanitized.username.split(':').length, 2);
  assert.equal(sanitized.username, '1700003600:badusernamex1');

  // Empty userId after sanitization falls back to default.
  const emptyUser = mintTurnCredentials({
    urls: ['turn:a.example:3478'],
    secret: 'key123',
    userId: ':::/',
    nowMs: 1_700_000_000_000,
  });
  assert.equal(emptyUser.username, '1700003600:herdr');

  // Invalid inputs throw descriptive errors.
  assert.throws(
    () => mintTurnCredentials({ urls: ['stun:only-stun.example:3478'], secret: 'key' }),
    /turn: or turns:/,
  );
  assert.throws(() => mintTurnCredentials({ urls: [], secret: 'key' }), /turn: or turns:/);
  assert.throws(
    () => mintTurnCredentials({ urls: ['turn:a.example:3478'], secret: '' }),
    /non-empty/,
  );
  assert.throws(
    () => mintTurnCredentials({ urls: ['turn:a.example:3478'], secret: '   ' }),
    /non-empty/,
  );
});
