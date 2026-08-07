import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, verify as cryptoVerify } from 'node:crypto';
import { buildApnsJwt, ApnsJwtProvider, APNS_JWT_MAX_AGE_SEC } from '../src/push/apnsJwt.ts';

function p256() {
  return generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
}

const decode = (seg: string) => JSON.parse(Buffer.from(seg, 'base64url').toString('utf8'));

test('buildApnsJwt produces a valid ES256 header, claims, and signature', () => {
  const { privateKey, publicKey } = p256();
  const jwt = buildApnsJwt({ key: privateKey, keyId: 'KEY1234567', teamId: 'TEAM123456', nowSec: 1_700_000_000 });
  const [h, p, s] = jwt.split('.');

  assert.deepEqual(decode(h!), { alg: 'ES256', kid: 'KEY1234567' });
  assert.deepEqual(decode(p!), { iss: 'TEAM123456', iat: 1_700_000_000 });

  // The signature verifies against the public key (ES256 = ECDSA P-256 + SHA-256, P1363).
  const ok = cryptoVerify(
    'sha256',
    Buffer.from(`${h}.${p}`),
    { key: publicKey, dsaEncoding: 'ieee-p1363' },
    Buffer.from(s!, 'base64url'),
  );
  assert.equal(ok, true);
});

test('ApnsJwtProvider caches within the window and refreshes after it', () => {
  const { privateKey } = p256();
  const provider = new ApnsJwtProvider(privateKey, 'KEY1234567', 'TEAM123456');
  const a = provider.token(1000);
  const b = provider.token(1000 + APNS_JWT_MAX_AGE_SEC - 1);
  assert.equal(a, b, 'reused within the refresh window');
  const c = provider.token(1000 + APNS_JWT_MAX_AGE_SEC + 1);
  assert.notEqual(a, c, 'refreshed after the window');
});
