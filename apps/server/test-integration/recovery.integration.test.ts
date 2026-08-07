import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { buildApp } from '../src/api/server.ts';
import { MockProvider } from '../src/adapters/provider/mock/MockProvider.ts';
import { PgRepository } from '../src/db/repository.ts';
import type { AttestationVerifier } from '../src/api/attestation.ts';
import { makePool, resetDb } from './helpers.ts';

// Mock verifier: accepts only a specific "valid" attestation blob + key id. Deterministic,
// mockable — the real App Attest verifier would replace this behind the same interface.
const mockVerifier: AttestationVerifier = {
  name: 'mock',
  async verify(input) {
    return input.keyId === 'key-1' && input.attestationBase64 === 'valid-attestation'
      ? { ok: true }
      : { ok: false, reason: 'mock attestation rejected' };
  },
};

let pool: pg.Pool;
let repo: PgRepository;
let app: FastifyInstance; // with the mock verifier
let failClosedApp: FastifyInstance; // uses the default fail-closed verifier

before(() => {
  pool = makePool();
  repo = new PgRepository(pool);
});
after(async () => {
  await pool.end();
});
// Fresh apps per test → fresh rate limiters (the recovery limiter is intentionally strict).
beforeEach(async () => {
  await resetDb(pool);
  app = await buildApp({ provider: new MockProvider(), repository: repo, attestation: mockVerifier, logLevel: 'silent' });
  failClosedApp = await buildApp({ provider: new MockProvider(), repository: repo, logLevel: 'silent' });
});
afterEach(async () => {
  await app.close();
  await failClosedApp.close();
});

const TOK = 'apns-recover';
const ENV = 'production';

async function registerAndForgetBearer(): Promise<void> {
  const res = await app.inject({ method: 'POST', url: '/v1/devices', payload: { apnsToken: TOK, environment: ENV } });
  assert.equal(res.statusCode, 201); // the bearer is intentionally discarded ("lost")
}

async function getChallenge(target = app): Promise<string> {
  const res = await target.inject({
    method: 'POST',
    url: '/v1/devices/recover/challenge',
    payload: { apnsToken: TOK, environment: ENV },
  });
  assert.equal(res.statusCode, 201);
  return (res.json() as { challenge: string }).challenge;
}

function recover(challenge: string, attestationBase64 = 'valid-attestation', keyId = 'key-1', target = app) {
  return target.inject({
    method: 'POST',
    url: '/v1/devices/recover',
    payload: { apnsToken: TOK, environment: ENV, keyId, attestationBase64, challenge },
  });
}

test('valid recovery of a known token + missing bearer issues one new working bearer', async () => {
  await registerAndForgetBearer();
  const challenge = await getChallenge();
  const res = await recover(challenge);
  assert.equal(res.statusCode, 200);
  const newToken = (res.json() as { deviceToken: string }).deviceToken;

  // The recovered bearer authenticates.
  const check = await app.inject({ method: 'GET', url: '/v1/subscriptions', headers: { authorization: `Bearer ${newToken}` } });
  assert.equal(check.statusCode, 200);
  assert.equal((await repo.recoveryEventCounts(TOK))['recovered'], 1);
});

test('a replayed challenge is rejected (single-use)', async () => {
  await registerAndForgetBearer();
  const challenge = await getChallenge();
  assert.equal((await recover(challenge)).statusCode, 200);
  const replay = await recover(challenge);
  assert.equal(replay.statusCode, 409, 'the consumed challenge cannot be reused');
});

test('invalid attestation is rejected and does not recover', async () => {
  await registerAndForgetBearer();
  const challenge = await getChallenge();
  const res = await recover(challenge, 'forged-attestation');
  assert.equal(res.statusCode, 403);
  // The challenge was not consumed by a failed attestation, but recovery still requires a valid proof.
  assert.equal((await repo.recoveryEventCounts(TOK))['recovered'] ?? 0, 0);
});

test('missing attestation fields are a 400', async () => {
  await registerAndForgetBearer();
  const challenge = await getChallenge();
  const res = await app.inject({
    method: 'POST',
    url: '/v1/devices/recover',
    payload: { apnsToken: TOK, environment: ENV, challenge }, // no keyId/attestation
  });
  assert.equal(res.statusCode, 400);
});

test('the production fail-closed verifier makes recovery unavailable (403)', async () => {
  await registerAndForgetBearer();
  const challenge = await getChallenge(failClosedApp);
  const res = await recover(challenge, 'valid-attestation', 'key-1', failClosedApp);
  assert.equal(res.statusCode, 403, 'no permissive default: recovery fails closed');
});

test('concurrent recovery with one challenge yields exactly one success', async () => {
  await registerAndForgetBearer();
  const challenge = await getChallenge();
  const [a, b] = await Promise.all([recover(challenge), recover(challenge)]);
  const codes = [a.statusCode, b.statusCode].sort();
  assert.deepEqual(codes, [200, 409], 'one recovers, the other loses the challenge race');
});

test('a challenge is only issued for a known device', async () => {
  const res = await app.inject({
    method: 'POST',
    url: '/v1/devices/recover/challenge',
    payload: { apnsToken: 'never-registered', environment: ENV },
  });
  assert.equal(res.statusCode, 404);
});
