import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  generateDeviceCredential,
  hashToken,
  verifyToken,
  InMemoryDeviceStore,
} from '../src/api/auth.ts';

test('generated credential is high-entropy and stored only as a hash', () => {
  const a = generateDeviceCredential();
  const b = generateDeviceCredential();
  assert.notEqual(a.token, b.token, 'tokens are unique');
  assert.ok(a.token.length >= 43, '256-bit base64url token');
  assert.equal(a.tokenHash, hashToken(a.token));
  assert.notEqual(a.tokenHash, a.token, 'hash is not the token');
});

test('verifyToken accepts the right token and rejects wrong ones', () => {
  const { token, tokenHash } = generateDeviceCredential();
  assert.equal(verifyToken(token, tokenHash), true);
  assert.equal(verifyToken(token + 'x', tokenHash), false);
  assert.equal(verifyToken('', tokenHash), false);
});

test('authenticate resolves a live device and rejects unknown tokens', () => {
  const store = new InMemoryDeviceStore();
  const { record, token } = store.register({ apnsToken: 'apns1', environment: 'production', now: 0 });
  assert.equal(store.authenticate(token)?.id, record.id);
  assert.equal(store.authenticate('not-a-real-token'), null);
});

test('the raw APNs token and device id are never valid credentials', () => {
  const store = new InMemoryDeviceStore();
  const { record } = store.register({ apnsToken: 'apns-secret', environment: 'sandbox', now: 0 });
  assert.equal(store.authenticate('apns-secret'), null, 'APNs token is not auth');
  assert.equal(store.authenticate(record.id), null, 'device UUID is not auth');
});

test('rotation invalidates the previous token', () => {
  const store = new InMemoryDeviceStore();
  const { record, token: oldToken } = store.register({ apnsToken: 'a', environment: 'sandbox', now: 0 });
  const newToken = store.rotate(record.id);
  assert.equal(store.authenticate(oldToken), null, 'old token no longer works');
  assert.equal(store.authenticate(newToken)?.id, record.id);
});

test('revocation blocks authentication', () => {
  const store = new InMemoryDeviceStore();
  const { record, token } = store.register({ apnsToken: 'a', environment: 'sandbox', now: 0 });
  store.revoke(record.id, 123);
  assert.equal(store.authenticate(token), null);
});
