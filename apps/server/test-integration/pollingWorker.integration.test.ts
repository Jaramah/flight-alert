import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import type pg from 'pg';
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
  const claimed = await repo.claimFlightsToPoll(new Date(nowMs + 3_600_000).toISOString());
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
    repo.claimFlightsToPoll(now, { limit: 100 }),
    repo.claimFlightsToPoll(now, { limit: 100 }),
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
