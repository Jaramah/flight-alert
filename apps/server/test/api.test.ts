import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildApp } from '../src/api/server.ts';
import { MockProvider } from '../src/adapters/provider/mock/MockProvider.ts';

async function makeApp() {
  return buildApp({ provider: new MockProvider(), logLevel: 'silent' });
}

test('GET /v1/health reports ok and the active provider', async () => {
  const app = await makeApp();
  const res = await app.inject({ method: 'GET', url: '/v1/health' });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { status: 'ok', provider: 'mock' });
  await app.close();
});

test('GET /v1/flights/search returns normalized candidates', async () => {
  const app = await makeApp();
  const res = await app.inject({
    method: 'GET',
    url: '/v1/flights/search?flightNumber=BA286&date=2026-08-28',
  });
  assert.equal(res.statusCode, 200);
  const body = res.json() as { results: Array<{ flightIata: string }> };
  assert.equal(body.results.length, 1);
  assert.equal(body.results[0]!.flightIata, 'BA286');
  await app.close();
});

test('search requires a valid date', async () => {
  const app = await makeApp();
  const res = await app.inject({ method: 'GET', url: '/v1/flights/search?flightNumber=BA286' });
  assert.equal(res.statusCode, 400);
  await app.close();
});

test('search requires flightNumber or from+to', async () => {
  const app = await makeApp();
  const res = await app.inject({ method: 'GET', url: '/v1/flights/search?date=2026-08-28' });
  assert.equal(res.statusCode, 400);
  await app.close();
});

test('subscription endpoints are registered as Phase 2 stubs (501)', async () => {
  const app = await makeApp();
  const res = await app.inject({ method: 'GET', url: '/v1/subscriptions' });
  assert.equal(res.statusCode, 501);
  await app.close();
});
