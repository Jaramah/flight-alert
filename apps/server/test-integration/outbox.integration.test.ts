import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import type pg from 'pg';
import { PgRepository } from '../src/db/repository.ts';
import { makePool, resetDb, flight, seedDeviceAndSubscription } from './helpers.ts';

let pool: pg.Pool;
let repo: PgRepository;

before(() => {
  pool = makePool();
  repo = new PgRepository(pool);
});
after(async () => {
  await pool.end();
});
beforeEach(async () => {
  await resetDb(pool);
});

test('applyObservationTx assigns a durable monotonic version and enqueues alerts atomically', async () => {
  await seedDeviceAndSubscription(pool, repo);

  const r1 = await repo.applyObservationTx(flight({ sourceUpdatedAt: '2026-08-28T17:00:00.000Z', gate: 'A10' }));
  assert.equal(r1.accepted, true);
  assert.equal(r1.observationVersion, 1);
  assert.equal(r1.enqueued, 0, 'first gate assignment is silent');

  const r2 = await repo.applyObservationTx(flight({ sourceUpdatedAt: '2026-08-28T17:05:00.000Z', gate: 'A15' }));
  assert.equal(r2.observationVersion, 2);
  assert.equal(r2.enqueued, 1, 'gate change enqueued to the one subscriber');

  assert.equal(await repo.observationVersion(flight().id), 2);
});

test('two concurrent applies of the SAME observation enqueue the alert exactly once', async () => {
  await seedDeviceAndSubscription(pool, repo);
  // Establish a known gate first.
  await repo.applyObservationTx(flight({ sourceUpdatedAt: '2026-08-28T17:00:00.000Z', gate: 'A10' }));

  const change = flight({ sourceUpdatedAt: '2026-08-28T17:05:00.000Z', gate: 'A15' });
  const [a, b] = await Promise.all([repo.applyObservationTx(change), repo.applyObservationTx(change)]);

  const accepted = [a, b].filter((r) => r.accepted && r.observationVersion === 2);
  assert.equal(accepted.length, 1, 'exactly one apply advanced to version 2 (row lock serialized them)');
  const counts = await repo.alertStatusCounts(flight().id);
  assert.equal(counts['pending'], 1, 'the gate-change alert exists exactly once');
});

test('concurrent pollers with different snapshots cannot regress or corrupt state', async () => {
  await seedDeviceAndSubscription(pool, repo);
  await repo.applyObservationTx(flight({ sourceUpdatedAt: '2026-08-28T17:00:00.000Z', gate: 'A10' }));

  const older = flight({ sourceUpdatedAt: '2026-08-28T17:05:00.000Z', gate: 'A15' });
  const newer = flight({ sourceUpdatedAt: '2026-08-28T17:10:00.000Z', gate: 'A20' });
  // Apply both concurrently; the row lock serializes them in some order.
  await Promise.all([repo.applyObservationTx(older), repo.applyObservationTx(newer)]);

  // Whatever the order, the final state must reflect the NEWEST snapshot, never regress.
  const { rows } = await pool.query('SELECT last_notified_gate, observation_version FROM flights WHERE id=$1', [flight().id]);
  assert.equal(rows[0].last_notified_gate, 'A20', 'final gate is the newest');
});

test('two workers claiming concurrently never take the same row (FOR UPDATE SKIP LOCKED)', async () => {
  const { deviceId } = await repo.registerDevice('apns-token-1', 'production');
  const sub = await repo.createSubscription(deviceId, flight());
  // Enqueue several alerts by walking gate changes.
  let t = 0;
  for (const g of ['A10', 'A15', 'A20', 'A25', 'A30', 'A35']) {
    t += 5;
    await repo.applyObservationTx(flight({ sourceUpdatedAt: `2026-08-28T17:${String(t).padStart(2, '0')}:00.000Z`, gate: g }));
  }
  void sub;

  const [w1, w2] = await Promise.all([
    repo.claimDue('w1', { limit: 100 }),
    repo.claimDue('w2', { limit: 100 }),
  ]);
  const ids1 = new Set(w1.map((r) => r.id));
  const overlap = w2.filter((r) => ids1.has(r.id));
  assert.equal(overlap.length, 0, 'no row claimed by both workers');
  assert.equal(w1.length + w2.length, 5, 'all five gate-change alerts claimed exactly once total');
});

test('a retryable result returns the row to pending with a future next_attempt', async () => {
  await seedDeviceAndSubscription(pool, repo);
  await repo.applyObservationTx(flight({ sourceUpdatedAt: '2026-08-28T17:00:00.000Z', gate: 'A10' }));
  await repo.applyObservationTx(flight({ sourceUpdatedAt: '2026-08-28T17:05:00.000Z', gate: 'A15' }));

  const now = '2026-08-28T18:00:00.000Z';
  const [claimed] = await repo.claimDue('w1', { now });
  await repo.recordResult(claimed!.id, 'retryable', { now, apnsStatus: 503 });

  // Not immediately re-claimable (backoff pushed next_attempt into the future).
  assert.equal((await repo.claimDue('w1', { now })).length, 0);
  // Claimable well after the backoff window.
  const later = '2026-08-28T18:10:00.000Z';
  assert.equal((await repo.claimDue('w1', { now: later })).length, 1);
});

test('worker death after claim: an expired lease is reclaimed, not lost forever (finding 1)', async () => {
  await seedDeviceAndSubscription(pool, repo);
  await repo.applyObservationTx(flight({ sourceUpdatedAt: '2026-08-28T17:00:00.000Z', gate: 'A10' }));
  await repo.applyObservationTx(flight({ sourceUpdatedAt: '2026-08-28T17:05:00.000Z', gate: 'A15' }));

  const now = '2026-08-28T18:00:00.000Z';
  const claimed = await repo.claimDue('w1', { now, leaseMs: 30_000 });
  assert.equal(claimed.length, 1);
  // w1 "dies" — never records a result.

  // Before lease expiry: not claimable.
  const during = '2026-08-28T18:00:20.000Z';
  assert.equal((await repo.claimDue('w2', { now: during })).length, 0);

  // After lease expiry: w2 reclaims it.
  const afterExpiry = '2026-08-28T18:00:40.000Z';
  const reclaimed = await repo.claimDue('w2', { now: afterExpiry, leaseMs: 30_000 });
  assert.equal(reclaimed.length, 1, 'reclaimed after lease expiry');
  assert.equal(reclaimed[0]!.attempts, 2, 'reclaim is a second attempt');
});

test('a manual transaction that throws rolls back with no partial rows', async () => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO flights (id, flight_iata, flight_local_date, dep_airport, dep_timezone, provider)
       VALUES ('ROLLBACK:TEST:2026-08-28', 'RB1', '2026-08-28', 'SFO', 'America/Los_Angeles', 'mock')`,
    );
    await client.query('ROLLBACK');
  } finally {
    client.release();
  }
  const { rows } = await pool.query(`SELECT 1 FROM flights WHERE id='ROLLBACK:TEST:2026-08-28'`);
  assert.equal(rows.length, 0, 'rolled-back flight is absent');
});
