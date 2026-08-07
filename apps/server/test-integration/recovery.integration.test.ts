import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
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

// --- Atomicity of consume + rotate + success-audit (repo-level, real transactions) ---

async function seedDeviceWithChallenge(): Promise<{ deviceId: string; oldBearer: string; challenge: string }> {
  const reg = await repo.registerDevice(TOK, ENV);
  const challenge = randomUUID();
  await repo.createRecoveryChallenge({
    challenge,
    apnsToken: TOK,
    environment: ENV,
    expiresAt: new Date(Date.now() + 300_000).toISOString(),
  });
  return { deviceId: reg.deviceId, oldBearer: reg.bearerToken!, challenge };
}

test('audit-insert failure rolls back the challenge AND the credential rotation', async () => {
  const { deviceId, oldBearer, challenge } = await seedDeviceWithChallenge();

  await assert.rejects(
    () =>
      repo.recoverWithChallenge(
        { challenge, apnsToken: TOK, environment: ENV, clientIp: '1.2.3.4' },
        { auditWriter: async () => { throw new Error('audit boom'); } },
      ),
    /audit boom/,
  );

  // Challenge NOT consumed.
  const chal = await pool.query('SELECT count(*)::int n FROM recovery_challenges WHERE challenge=$1', [challenge]);
  assert.equal(chal.rows[0].n, 1, 'challenge remains');
  // Old credential still valid (no rotation committed).
  assert.equal((await repo.authenticate(oldBearer))?.id, deviceId, 'old bearer still works');
  // No success audit row.
  assert.equal((await repo.recoveryEventCounts(TOK))['recovered'] ?? 0, 0);
});

test('successful recovery commits consumption, rotation, and exactly one audit row together', async () => {
  const { oldBearer, challenge } = await seedDeviceWithChallenge();

  const res = await repo.recoverWithChallenge({ challenge, apnsToken: TOK, environment: ENV, clientIp: '9.9.9.9' });
  assert.equal(res.ok, true);
  if (!res.ok) return;

  // Challenge consumed.
  const chal = await pool.query('SELECT count(*)::int n FROM recovery_challenges WHERE challenge=$1', [challenge]);
  assert.equal(chal.rows[0].n, 0);
  // Old bearer invalid, new bearer valid.
  assert.equal(await repo.authenticate(oldBearer), null);
  assert.ok((await repo.authenticate(res.bearerToken)) !== null);
  // Exactly one success audit row.
  assert.equal((await repo.recoveryEventCounts(TOK))['recovered'], 1);
});

test('concurrent recovery commits exactly one winner and exactly one success audit row', async () => {
  const { challenge } = await seedDeviceWithChallenge();

  const [a, b] = await Promise.all([
    repo.recoverWithChallenge({ challenge, apnsToken: TOK, environment: ENV, clientIp: 'a' }),
    repo.recoverWithChallenge({ challenge, apnsToken: TOK, environment: ENV, clientIp: 'b' }),
  ]);
  assert.equal([a, b].filter((r) => r.ok).length, 1, 'exactly one winner');
  assert.equal((await repo.recoveryEventCounts(TOK))['recovered'], 1, 'exactly one audit row');
});
