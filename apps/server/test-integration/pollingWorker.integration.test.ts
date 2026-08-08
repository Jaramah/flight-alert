import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import pg from 'pg';
import { PgRepository } from '../src/db/repository.ts';
import { PollingWorker } from '../src/polling/pollingWorker.ts';
import { MockProvider } from '../src/adapters/provider/mock/MockProvider.ts';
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

test('polling a subscribed flight walks the provider timeline and enqueues its alerts', async () => {
  await seedDeviceAndSubscription(pool, repo); // subscribes to BA286 (flight row now due to poll)
  const provider = new MockProvider();
  let nowMs = Date.parse('2026-08-28T18:00:00.000Z');
  const worker = new PollingWorker(repo, provider, { now: () => new Date(nowMs).toISOString(), leaseSeconds: 30 });

  let enqueued = 0;
  for (let i = 0; i < 8; i++) {
    const s = await worker.tick();
    enqueued += s.enqueued;
    nowMs += 3_600_000; // advance an hour so the flight is due again next tick
  }

  // The scripted timeline yields exactly the four transition types (5 alerts) for one subscriber.
  assert.equal(enqueued, 5, 'delay, gate, terminal, delay, cancellation enqueued once each');
  const counts = await repo.alertStatusCounts(flight().id);
  assert.equal(counts['pending'], 5);
});

test('a flight that reaches a terminal state stops being polled', async () => {
  await seedDeviceAndSubscription(pool, repo);
  const provider = new MockProvider();
  let nowMs = Date.parse('2026-08-28T18:00:00.000Z');
  const worker = new PollingWorker(repo, provider, { now: () => new Date(nowMs).toISOString() });
  for (let i = 0; i < 8; i++) { await worker.tick(); nowMs += 3_600_000; }

  // The flight is cancelled (terminal) by the end of the timeline → no longer claimable.
  const { rows } = await pool.query(`SELECT terminal_at FROM flights WHERE id=$1`, [flight().id]);
  assert.notEqual(rows[0].terminal_at, null, 'terminal_at set');
  const claimed = await repo.claimFlightsToPoll('w', new Date(nowMs + 3_600_000).toISOString());
  assert.equal(claimed.length, 0, 'terminal flight is not claimed again');
});

test('after a poll the flight is not immediately due again (next_poll_at advanced)', async () => {
  await seedDeviceAndSubscription(pool, repo);
  const provider = new MockProvider();
  const now = '2026-08-28T18:00:00.000Z';
  const worker = new PollingWorker(repo, provider, { now: () => now });
  const first = await worker.tick();
  assert.equal(first.claimed, 1);
  // At the SAME instant, the flight's next_poll_at is in the future → not claimable.
  const second = await worker.tick();
  assert.equal(second.claimed, 0, 'not re-polled within the cadence window');
});

test('concurrent pollers never claim the same flight (FOR UPDATE SKIP LOCKED)', async () => {
  // Seed several distinct flights by subscribing to different instances.
  const { deviceId } = await repo.registerDevice('devtok', 'production');
  for (let d = 1; d <= 6; d++) {
    const f = flight();
    const id = `BA${d}00:SFO:2026-08-28`;
    const inst = { ...f, id, flightIata: `BA${d}00`, providerRef: `MOCK-${id}` };
    await repo.createSubscription(deviceId, inst);
  }
  const now = '2026-08-28T10:00:00.000Z';
  const [a, b] = await Promise.all([
    repo.claimFlightsToPoll('wA', now, { limit: 100 }),
    repo.claimFlightsToPoll('wB', now, { limit: 100 }),
  ]);
  const ids = [...a, ...b].map((f) => f.id);
  assert.equal(new Set(ids).size, ids.length, 'no flight claimed by both pollers');
  assert.equal(ids.length, 6, 'all six flights claimed exactly once total');
});

test('polling with no tracked flights is a no-op', async () => {
  const worker = new PollingWorker(repo, new MockProvider(), { now: () => '2026-08-28T10:00:00.000Z' });
  const s = await worker.tick();
  assert.equal(s.claimed, 0);
  assert.equal(s.enqueued, 0);
});

test('a stale poller after reclaim performs zero writes (no next_poll_at overwrite)', async () => {
  await seedDeviceAndSubscription(pool, repo);

  // W1 claims and stalls (never applies).
  const t0 = '2026-08-28T10:00:00.000Z';
  const [w1] = await repo.claimFlightsToPoll('W1', t0, { leaseSeconds: 30 });
  assert.ok(w1);

  // Lease expires; W2 reclaims and completes (applies + schedules).
  const t1 = '2026-08-28T10:00:40.000Z';
  const [w2] = await repo.claimFlightsToPoll('W2', t1, { leaseSeconds: 30 });
  assert.ok(w2);
  assert.notEqual(w1!.claimToken, w2!.claimToken);
  const w2Next = '2026-08-28T10:07:00.000Z';
  const r2 = await repo.applyObservationForClaim(
    flight({ sourceUpdatedAt: '2026-08-28T09:00:00.000Z', gate: 'A10' }),
    { workerId: 'W2', claimToken: w2!.claimToken },
    w2Next,
    t1, // within W2's lease (t1 + 30s)
  );
  assert.equal(r2.won, true);
  const afterW2 = await pool.query(`SELECT next_poll_at, poll_worker_id FROM flights WHERE id=$1`, [flight().id]);
  assert.equal(afterW2.rows[0].poll_worker_id, null, 'W2 released the claim');

  // Stale W1 returns and tries to apply with its OLD token → zero writes.
  const r1 = await repo.applyObservationForClaim(
    flight({ sourceUpdatedAt: '2026-08-28T09:05:00.000Z', gate: 'A15' }),
    { workerId: 'W1', claimToken: w1!.claimToken },
    '2026-08-28T23:00:00.000Z',
    t1,
  );
  assert.equal(r1.won, false, 'stale worker wins nothing');
  const afterW1 = await pool.query(`SELECT next_poll_at FROM flights WHERE id=$1`, [flight().id]);
  assert.equal(afterW1.rows[0].next_poll_at.toISOString(), afterW2.rows[0].next_poll_at.toISOString(),
    'W1 did not overwrite W2 next_poll_at');
  const states = await pool.query(`SELECT count(*)::int n FROM flight_states WHERE flight_id=$1`, [flight().id]);
  assert.equal(states.rows[0].n, 1, 'only W2 appended a state');
});

test('provider failure reschedules the claimed flight with bounded exponential backoff (fenced)', async () => {
  await seedDeviceAndSubscription(pool, repo);
  const now = '2026-08-28T10:00:00.000Z';
  const nowMs = Date.parse(now);

  for (const [attempt, expectSec] of [[1, 30], [2, 60], [3, 120]] as const) {
    const [c] = await repo.claimFlightsToPoll('W', now, { leaseSeconds: 30 });
    assert.ok(c, `claimable on attempt ${attempt}`);
    const res = await repo.reschedulePollFailure(c!.id, { workerId: 'W', claimToken: c!.claimToken }, now);
    assert.equal(res.won, true);
    assert.equal(res.nextFailCount, attempt);
    const { rows } = await pool.query(`SELECT next_poll_at FROM flights WHERE id=$1`, [flight().id]);
    const deltaSec = (rows[0].next_poll_at.getTime() - nowMs) / 1000;
    assert.equal(deltaSec, expectSec, `backoff after ${attempt} failures`);
    // Move "now" past the backoff so the next iteration can re-claim.
    // (claimFlightsToPoll uses `now` = the string above; advance it by re-seeding next_poll_at.)
    await pool.query(`UPDATE flights SET next_poll_at = $2::timestamptz WHERE id=$1`, [flight().id, now]);
  }
});

test('a stale reschedule (wrong token) writes nothing', async () => {
  await seedDeviceAndSubscription(pool, repo);
  const now = '2026-08-28T10:00:00.000Z';
  const [c] = await repo.claimFlightsToPoll('W1', now);
  const res = await repo.reschedulePollFailure(c!.id, { workerId: 'W2', claimToken: 'bogus' }, now);
  assert.equal(res.won, false);
  const { rows } = await pool.query(`SELECT poll_fail_count FROM flights WHERE id=$1`, [flight().id]);
  assert.equal(rows[0].poll_fail_count, 0, 'fail count untouched by a stale worker');
});

test('the polling worker survives a throwing provider and start()/stop() drains cleanly', async () => {
  await seedDeviceAndSubscription(pool, repo);
  const throwingProvider = {
    name: 'boom',
    capabilities: { hasGate: true, hasTerminal: true, hasWebhooks: false, freshnessSeconds: 60 },
    async search() { return []; },
    async fetch() { throw new Error('provider down'); },
  };
  const worker = new PollingWorker(repo, throwingProvider, { now: () => '2026-08-28T10:00:00.000Z', intervalMs: 15 });
  // A throwing provider does not crash the tick; the flight is rescheduled (notFound).
  const s = await worker.tick();
  assert.equal(s.claimed, 1);
  assert.equal(s.notFound, 1);
  assert.equal(s.polled, 0);

  worker.start();
  await new Promise((r) => setTimeout(r, 50));
  await worker.stop(); // drains without throwing
});

test('a worker completing AFTER its lease expired (no reclaim) writes nothing', async () => {
  await seedDeviceAndSubscription(pool, repo);
  const t0 = '2026-08-28T10:00:00.000Z';
  const [c] = await repo.claimFlightsToPoll('W1', t0, { leaseSeconds: 30 }); // lease → 10:00:30
  assert.ok(c);
  const before = await pool.query(`SELECT next_poll_at FROM flights WHERE id=$1`, [flight().id]);

  // W1 finishes at 10:00:45 — past its own lease; nobody has reclaimed.
  const late = '2026-08-28T10:00:45.000Z';
  const r = await repo.applyObservationForClaim(
    flight({ sourceUpdatedAt: '2026-08-28T09:00:00.000Z', gate: 'A10' }),
    { workerId: 'W1', claimToken: c!.claimToken },
    '2026-08-28T10:07:00.000Z',
    late,
  );
  assert.equal(r.won, false, 'expired-lease completion wins nothing');
  const after = await pool.query(`SELECT next_poll_at FROM flights WHERE id=$1`, [flight().id]);
  assert.equal(after.rows[0].next_poll_at.toISOString(), before.rows[0].next_poll_at.toISOString(), 'no schedule overwrite');
  const states = await pool.query(`SELECT count(*)::int n FROM flight_states WHERE flight_id=$1`, [flight().id]);
  assert.equal(states.rows[0].n, 0, 'no state appended');

  // The failure path is fenced on the lease too.
  const rf = await repo.reschedulePollFailure(flight().id, { workerId: 'W1', claimToken: c!.claimToken }, late);
  assert.equal(rf.won, false, 'expired-lease failure write wins nothing');
});

test('upgrade path: apply 001 then 002 on a fresh database and poll claims work', async () => {
  const upName = 'flightalert_upgrade';
  await pool.query(`DROP DATABASE IF EXISTS ${upName}`);
  await pool.query(`CREATE DATABASE ${upName}`);
  const upUrl = process.env['DATABASE_URL']!.replace(/\/[^/]+$/, `/${upName}`);
  const up = new pg.Pool({ connectionString: upUrl });
  try {
    const migDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'db', 'migrations');
    await up.query(readFileSync(join(migDir, '001_init.sql'), 'utf8')); // prior base (no poll cols)
    await up.query(readFileSync(join(migDir, '002_poll_fencing.sql'), 'utf8')); // additive: poll cols
    // Idempotent: re-applying 002 is a no-op.
    await up.query(readFileSync(join(migDir, '002_poll_fencing.sql'), 'utf8'));

    const upRepo = new PgRepository(up);
    const { deviceId } = await upRepo.registerDevice('t', 'production');
    await upRepo.createSubscription(deviceId, flight());
    const claimed = await upRepo.claimFlightsToPoll('w', '2026-08-28T10:00:00.000Z');
    assert.equal(claimed.length, 1, 'polling works after the additive migration');
    assert.ok(claimed[0]!.claimToken, 'poll-fencing columns exist post-upgrade');
  } finally {
    await up.end();
    await pool.query(`DROP DATABASE IF EXISTS ${upName}`);
  }
});
