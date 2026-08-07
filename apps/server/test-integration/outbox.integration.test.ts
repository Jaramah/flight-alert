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

test('concurrent workers claim every row exactly once, none lost or doubled (SKIP LOCKED)', async () => {
  const { deviceId } = await repo.registerDevice('apns-token-1', 'production');
  await repo.createSubscription(deviceId, flight());
  // Seed an initial gate (silent first-assignment), then 20 gate CHANGES = 20 alerts.
  await repo.applyObservationTx(flight({ sourceUpdatedAt: '2026-08-28T17:00:00.000Z', gate: 'G0' }));
  for (let i = 1; i <= 20; i++) {
    await repo.applyObservationTx(
      flight({ sourceUpdatedAt: `2026-08-28T17:${String(i).padStart(2, '0')}:00.000Z`, gate: `G${i}` }),
    );
  }
  assert.equal((await repo.alertStatusCounts(flight().id))['pending'], 20);

  // Drive repeated concurrent claim rounds with 4 workers until the queue drains, delivering
  // each claimed row. The SKIP LOCKED guarantee is MUTUAL EXCLUSION (never the same row
  // twice) and NO LOSS (every row ends delivered) — not that one round claims everything (a
  // row momentarily locked by another worker is skipped and picked up next round).
  const everClaimed = new Set<string>();
  let delivered = 0;
  const now = '2026-08-28T20:00:00.000Z';
  for (let round = 0; round < 30 && delivered < 20; round++) {
    const claims = await Promise.all(
      ['w1', 'w2', 'w3', 'w4'].map((w) => repo.claimDue(w, { now, leaseMs: 60_000, limit: 100 })),
    );
    for (const row of claims.flat()) {
      assert.equal(everClaimed.has(row.id), false, 'a row must never be claimed twice');
      everClaimed.add(row.id);
      const won = await repo.recordResult(
        row.id,
        'delivered',
        { workerId: row.workerId, claimToken: row.claimToken },
        { now },
      );
      assert.equal(won, true);
      delivered += 1;
    }
  }
  assert.equal(delivered, 20, 'every row delivered exactly once, none lost');
  const counts = await repo.alertStatusCounts(flight().id);
  assert.equal(counts['delivered'], 20);
  assert.equal(counts['pending'] ?? 0, 0);
});

test('a retryable result returns the row to pending with a future next_attempt', async () => {
  await seedDeviceAndSubscription(pool, repo);
  await repo.applyObservationTx(flight({ sourceUpdatedAt: '2026-08-28T17:00:00.000Z', gate: 'A10' }));
  await repo.applyObservationTx(flight({ sourceUpdatedAt: '2026-08-28T17:05:00.000Z', gate: 'A15' }));

  const now = '2026-08-28T18:00:00.000Z';
  const [claimed] = await repo.claimDue('w1', { now });
  const won = await repo.recordResult(
    claimed!.id,
    'retryable',
    { workerId: claimed!.workerId, claimToken: claimed!.claimToken },
    { now, apnsStatus: 503 },
  );
  assert.equal(won, true);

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

test('a stale worker cannot overwrite a reclaiming worker\'s delivered result (fencing)', async () => {
  await seedDeviceAndSubscription(pool, repo);
  await repo.applyObservationTx(flight({ sourceUpdatedAt: '2026-08-28T17:00:00.000Z', gate: 'A10' }));
  await repo.applyObservationTx(flight({ sourceUpdatedAt: '2026-08-28T17:05:00.000Z', gate: 'A15' }));

  // W1 claims and stalls.
  const t0 = '2026-08-28T18:00:00.000Z';
  const [w1claim] = await repo.claimDue('W1', { now: t0, leaseMs: 30_000 });
  assert.ok(w1claim);

  // Lease expires; W2 reclaims and delivers successfully.
  const t1 = '2026-08-28T18:00:40.000Z';
  const [w2claim] = await repo.claimDue('W2', { now: t1, leaseMs: 30_000 });
  assert.ok(w2claim);
  assert.notEqual(w2claim!.claimToken, w1claim!.claimToken);
  const w2won = await repo.recordResult(
    w2claim!.id,
    'delivered',
    { workerId: w2claim!.workerId, claimToken: w2claim!.claimToken },
    { now: t1 },
  );
  assert.equal(w2won, true);

  // W1 returns late with its OLD token — must change zero rows.
  const w1won = await repo.recordResult(
    w1claim!.id,
    'terminal',
    { workerId: w1claim!.workerId, claimToken: w1claim!.claimToken },
    { now: '2026-08-28T18:01:00.000Z', error: 'stale' },
  );
  assert.equal(w1won, false, 'stale worker won nothing');

  const { rows } = await pool.query(`SELECT status FROM alerts WHERE id=$1`, [w1claim!.id]);
  assert.equal(rows[0].status, 'delivered', 'delivered state remains final');
});

test('crash-loop exhaustion is capped by max_attempts during reclaim', async () => {
  const { deviceId } = await repo.registerDevice('apns-token-1', 'production');
  await repo.createSubscription(deviceId, flight());
  await repo.applyObservationTx(flight({ sourceUpdatedAt: '2026-08-28T17:00:00.000Z', gate: 'A10' }));
  await repo.applyObservationTx(flight({ sourceUpdatedAt: '2026-08-28T17:05:00.000Z', gate: 'A15' }));
  // Force a tiny cap for the test.
  await pool.query(`UPDATE alerts SET max_attempts = 3`);

  // Simulate a worker that claims then always dies (never records). Each reclaim = 1 attempt.
  let t = 0;
  for (let i = 0; i < 3; i++) {
    const now = new Date(Date.parse('2026-08-28T18:00:00.000Z') + t).toISOString();
    const claimed = await repo.claimDue('crasher', { now, leaseMs: 10_000 });
    assert.equal(claimed.length, 1, `attempt ${i + 1} claimed`);
    t += 20_000; // advance past the lease so the next iteration reclaims
  }
  // Next reclaim finds attempts >= max_attempts → reaped to failed, not claimed again.
  const finalNow = new Date(Date.parse('2026-08-28T18:00:00.000Z') + t).toISOString();
  const after = await repo.claimDue('crasher', { now: finalNow, leaseMs: 10_000 });
  assert.equal(after.length, 0, 'exhausted row is no longer claimable');
  const counts = await repo.alertStatusCounts(flight().id);
  assert.equal(counts['failed'], 1, 'row was reaped to failed');
});

test('concurrent registration of the same APNs token creates exactly one device', async () => {
  const [a, b] = await Promise.all([
    repo.registerDevice('race-token', 'production'),
    repo.registerDevice('race-token', 'production'),
  ]);
  const created = [a, b].filter((r) => r.created);
  assert.equal(created.length, 1, 'exactly one insert won the race');
  assert.equal(created[0]!.bearerToken !== null, true, 'the winner gets a bearer');
  const loser = [a, b].find((r) => !r.created)!;
  assert.equal(loser.bearerToken, null, 'the loser gets no bearer (no unauthenticated rotation)');
  const { rows } = await pool.query(`SELECT count(*)::int AS n FROM devices WHERE apns_token='race-token'`);
  assert.equal(rows[0].n, 1);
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
