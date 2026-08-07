import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { buildApp } from '../src/api/server.ts';
import { MockProvider } from '../src/adapters/provider/mock/MockProvider.ts';
import { PgRepository } from '../src/db/repository.ts';
import { makePool, resetDb } from './helpers.ts';

let pool: pg.Pool;
let app: FastifyInstance;

before(async () => {
  pool = makePool();
  app = await buildApp({ provider: new MockProvider(), repository: new PgRepository(pool), logLevel: 'silent' });
});
after(async () => {
  await app.close();
  await pool.end();
});
beforeEach(async () => {
  await resetDb(pool);
});

async function registerDevice(): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: '/v1/devices',
    payload: { apnsToken: 'apns-abc', environment: 'production' },
  });
  assert.equal(res.statusCode, 201);
  return (res.json() as { deviceToken: string }).deviceToken;
}

const auth = (token: string) => ({ authorization: `Bearer ${token}` });

test('device registration issues a bearer token', async () => {
  const token = await registerDevice();
  assert.ok(token.length >= 43, 'high-entropy bearer');
});

test('subscription routes reject missing/invalid bearer tokens', async () => {
  const noAuth = await app.inject({ method: 'GET', url: '/v1/subscriptions' });
  assert.equal(noAuth.statusCode, 401);
  const badAuth = await app.inject({ method: 'GET', url: '/v1/subscriptions', headers: auth('not-a-token') });
  assert.equal(badAuth.statusCode, 401);
});

test('full subscription lifecycle scoped to the authenticated device', async () => {
  const token = await registerDevice();

  const created = await app.inject({
    method: 'POST',
    url: '/v1/subscriptions',
    headers: auth(token),
    payload: { flightNumber: 'BA286', date: '2026-08-28' },
  });
  assert.equal(created.statusCode, 201);
  const subId = (created.json() as { subscription: { id: string } }).subscription.id;

  const list = await app.inject({ method: 'GET', url: '/v1/subscriptions', headers: auth(token) });
  assert.equal((list.json() as { subscriptions: unknown[] }).subscriptions.length, 1);

  const del = await app.inject({ method: 'DELETE', url: `/v1/subscriptions/${subId}`, headers: auth(token) });
  assert.equal(del.statusCode, 204);

  const listAfter = await app.inject({ method: 'GET', url: '/v1/subscriptions', headers: auth(token) });
  assert.equal((listAfter.json() as { subscriptions: unknown[] }).subscriptions.length, 0);
});

test('rotation invalidates the old bearer and issues a working new one', async () => {
  const oldToken = await registerDevice();
  const rot = await app.inject({ method: 'POST', url: '/v1/devices/rotate', headers: auth(oldToken) });
  assert.equal(rot.statusCode, 200);
  const newToken = (rot.json() as { deviceToken: string }).deviceToken;
  assert.notEqual(newToken, oldToken);

  const withOld = await app.inject({ method: 'GET', url: '/v1/subscriptions', headers: auth(oldToken) });
  assert.equal(withOld.statusCode, 401, 'old token no longer works');
  const withNew = await app.inject({ method: 'GET', url: '/v1/subscriptions', headers: auth(newToken) });
  assert.equal(withNew.statusCode, 200);
});

test('revocation blocks further authentication', async () => {
  const token = await registerDevice();
  const rev = await app.inject({ method: 'POST', url: '/v1/devices/revoke', headers: auth(token) });
  assert.equal(rev.statusCode, 204);
  const after = await app.inject({ method: 'GET', url: '/v1/subscriptions', headers: auth(token) });
  assert.equal(after.statusCode, 401);
});

test('re-registering a known APNs token does NOT rotate the bearer (409, use rotate)', async () => {
  const token = await registerDevice();
  // Second unauthenticated registration of the same token+env is refused, not rotated.
  const again = await app.inject({
    method: 'POST',
    url: '/v1/devices',
    payload: { apnsToken: 'apns-abc', environment: 'production' },
  });
  assert.equal(again.statusCode, 409);
  // The original bearer still works — it was not invalidated by the re-registration.
  const stillValid = await app.inject({ method: 'GET', url: '/v1/subscriptions', headers: auth(token) });
  assert.equal(stillValid.statusCode, 200);

  const { rows } = await pool.query(`SELECT count(*)::int AS n FROM devices WHERE apns_token='apns-abc'`);
  assert.equal(rows[0].n, 1, 'still one device row');
});
