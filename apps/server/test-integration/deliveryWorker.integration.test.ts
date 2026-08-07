import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import type pg from 'pg';
import { PgRepository } from '../src/db/repository.ts';
import { DeliveryWorker } from '../src/polling/deliveryWorker.ts';
import { makePool, resetDb, flight } from './helpers.ts';
import { startMockApns, mockSender } from './apnsMock.ts';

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

const NOW = '2026-08-28T20:00:00.000Z';

/** Seed device + subscription and enqueue exactly one GATE_CHANGE alert. Returns ids. */
async function seedOneAlert(): Promise<{ deviceId: string; subscriptionId: string; apnsToken: string }> {
  const apnsToken = 'devtok-abc';
  const { deviceId } = await repo.registerDevice(apnsToken, 'production');
  const sub = await repo.createSubscription(deviceId, flight());
  await repo.applyObservationTx(flight({ sourceUpdatedAt: '2026-08-28T17:00:00.000Z', gate: 'G0' }));
  await repo.applyObservationTx(flight({ sourceUpdatedAt: '2026-08-28T17:05:00.000Z', gate: 'G1' }));
  assert.equal((await repo.alertStatusCounts(flight().id))['pending'], 1);
  return { deviceId, subscriptionId: sub.id, apnsToken };
}

async function statusOfOnlyAlert(): Promise<string> {
  const { rows } = await pool.query(`SELECT status FROM alerts LIMIT 1`);
  return rows[0].status;
}

test('200 → the alert is delivered via the shared sender', async () => {
  await seedOneAlert();
  const mock = await startMockApns(() => ({ status: 200 }));
  try {
    const worker = new DeliveryWorker(repo, mockSender(mock.url), { now: () => NOW });
    const s = await worker.tick();
    assert.equal(s.delivered, 1);
    assert.equal(mock.count(), 1);
    assert.equal(await statusOfOnlyAlert(), 'delivered');
  } finally {
    mock.server.close();
  }
});

test('410 → alert failed AND device + its active subscriptions are pruned', async () => {
  const { deviceId, subscriptionId } = await seedOneAlert();
  const mock = await startMockApns(() => ({ status: 410, body: JSON.stringify({ reason: 'Unregistered' }) }));
  try {
    const worker = new DeliveryWorker(repo, mockSender(mock.url), { now: () => NOW });
    const s = await worker.tick();
    assert.equal(s.pruned, 1);
    assert.equal(await statusOfOnlyAlert(), 'failed');

    const dev = await pool.query(`SELECT revoked_at FROM devices WHERE id=$1`, [deviceId]);
    assert.notEqual(dev.rows[0].revoked_at, null, 'device revoked');
    const sub = await pool.query(`SELECT active FROM subscriptions WHERE id=$1`, [subscriptionId]);
    assert.equal(sub.rows[0].active, false, 'subscription deactivated');
  } finally {
    mock.server.close();
  }
});

test('410 with a rotated token does NOT prune the now-valid device', async () => {
  const { deviceId, apnsToken } = await seedOneAlert();
  // Claim the alert (worker id/fence), simulating a send that got 410 for the OLD token.
  const [claim] = await repo.claimDue('w1', { now: NOW });
  // Meanwhile the device re-registered with a new token.
  await pool.query(`UPDATE devices SET apns_token='new-token' WHERE id=$1`, [deviceId]);

  const { won, pruned } = await repo.recordPruneOutcome(
    claim!.id,
    { workerId: claim!.workerId, claimToken: claim!.claimToken },
    { deviceId, sentToken: apnsToken, now: NOW },
  );
  assert.equal(won, true, 'the alert is still fenced-failed');
  assert.equal(pruned, false, 'the rotated device is left intact');
  const dev = await pool.query(`SELECT revoked_at FROM devices WHERE id=$1`, [deviceId]);
  assert.equal(dev.rows[0].revoked_at, null, 'device not revoked (token had rotated)');
});

test('429 and 5xx are retryable (alert returns to pending with backoff)', async () => {
  for (const status of [429, 503]) {
    await resetDb(pool);
    await seedOneAlert();
    const mock = await startMockApns(() => ({ status, body: JSON.stringify({ reason: 'x' }) }));
    try {
      const worker = new DeliveryWorker(repo, mockSender(mock.url), { now: () => NOW });
      const s = await worker.tick();
      assert.equal(s.retried, 1, `status ${status} retryable`);
      assert.equal(await statusOfOnlyAlert(), 'pending');
    } finally {
      mock.server.close();
    }
  }
});

test('a network failure (unreachable APNs) is retryable, not a crash', async () => {
  await seedOneAlert();
  const worker = new DeliveryWorker(repo, mockSender('http://127.0.0.1:1'), { now: () => NOW });
  const s = await worker.tick();
  assert.equal(s.retried, 1);
  assert.equal(await statusOfOnlyAlert(), 'pending');
});

test('a revoked device is terminal — no send is attempted', async () => {
  const { deviceId } = await seedOneAlert();
  await repo.revokeDevice(deviceId);
  const mock = await startMockApns(() => ({ status: 200 }));
  try {
    const worker = new DeliveryWorker(repo, mockSender(mock.url), { now: () => NOW });
    const s = await worker.tick();
    assert.equal(s.failed, 1);
    assert.equal(mock.count(), 0, 'no push sent to a revoked device');
    assert.equal(await statusOfOnlyAlert(), 'failed');
  } finally {
    mock.server.close();
  }
});

test('crash after claim → reclaimed and delivered by another worker; the stale worker writes nothing', async () => {
  await seedOneAlert();
  // W1 claims and "crashes" (never records) with a short lease.
  const [w1] = await repo.claimDue('W1', { now: NOW, leaseMs: 30_000 });
  assert.ok(w1);

  // After the lease expires, a live worker reclaims and delivers.
  const later = '2026-08-28T20:00:40.000Z';
  const mock = await startMockApns(() => ({ status: 200 }));
  try {
    const worker = new DeliveryWorker(repo, mockSender(mock.url), { workerId: 'W2', now: () => later });
    const s = await worker.tick();
    assert.equal(s.delivered, 1, 'reclaimed and delivered');
    assert.equal(await statusOfOnlyAlert(), 'delivered');

    // The crashed W1 returns late with its stale fence → zero write.
    const won = await repo.recordResult(w1!.id, 'delivered', { workerId: w1!.workerId, claimToken: w1!.claimToken }, { now: later });
    assert.equal(won, false, 'stale worker cannot overwrite the delivered result');
    assert.equal(await statusOfOnlyAlert(), 'delivered');
  } finally {
    mock.server.close();
  }
});
