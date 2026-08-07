import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import type pg from 'pg';
import { ServerRuntime } from '../src/runtime.ts';
import { PgRepository } from '../src/db/repository.ts';
import type { AppConfig } from '../src/config/config.ts';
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

function baseConfig(overrides: Partial<AppConfig['apns']> = {}): AppConfig {
  return {
    port: 0, logLevel: 'silent',
    databaseUrl: process.env['DATABASE_URL']!,
    provider: 'mock', providerApiKey: null, providerBaseUrl: null,
    apns: { keyPath: null, keyId: null, teamId: null, bundleId: 'com.jarasoh.flightalert', configured: false, allowNoop: true, ...overrides },
    pollMaxConcurrency: 8,
  };
}

async function seedOneAlert(): Promise<void> {
  const { deviceId } = await repo.registerDevice('devtok', 'production');
  await repo.createSubscription(deviceId, flight());
  await repo.applyObservationTx(flight({ sourceUpdatedAt: '2026-08-28T17:00:00.000Z', gate: 'G0' }));
  await repo.applyObservationTx(flight({ sourceUpdatedAt: '2026-08-28T17:05:00.000Z', gate: 'G1' }));
}

test('the runtime worker drains the queue on its loop and stops cleanly', async () => {
  await seedOneAlert();
  const mock = await startMockApns(() => ({ status: 200 }));
  try {
    const runtime = await ServerRuntime.create(baseConfig(), {
      pool,
      sender: mockSender(mock.url),
      workerOptions: { intervalMs: 20, now: () => '2026-08-28T20:00:00.000Z' },
    });
    assert.notEqual(runtime.worker, null, 'worker wired when a sender is present');
    await runtime.start({ listen: false });

    // Give the loop a few ticks to deliver, then stop.
    for (let i = 0; i < 50 && (await repo.alertStatusCounts(flight().id))['delivered'] !== 1; i++) {
      await delay(20);
    }
    assert.equal((await repo.alertStatusCounts(flight().id))['delivered'], 1);

    await runtime.stop(); // graceful: drains in-flight, clears timer

    // After stop, enqueue more work and confirm the worker no longer processes it.
    await repo.applyObservationTx(flight({ sourceUpdatedAt: '2026-08-28T17:10:00.000Z', gate: 'G2' }));
    await delay(80);
    assert.equal((await repo.alertStatusCounts(flight().id))['pending'], 1, 'stopped worker does no further work');
  } finally {
    mock.server.close();
  }
});

test('no delivery worker starts when APNs is not configured (dev/no-op)', async () => {
  const runtime = await ServerRuntime.create(baseConfig(), { pool }); // no sender, not configured
  assert.equal(runtime.worker, null, 'no worker in no-op/misconfigured mode');
  await runtime.start({ listen: false });
  await runtime.stop();
});

test('startup fails fast on an unusable key and leaves no orphan pool/connection', async () => {
  const datname = 'flightalert';
  const before = await pool.query(`SELECT count(*)::int n FROM pg_stat_activity WHERE datname=$1`, [datname]);

  // Configured but the key path is unreadable → create() must reject and end its OWN pool.
  const badConfig = baseConfig({ keyPath: '/nonexistent/AuthKey_NOPE.p8', keyId: 'KEY1234567', teamId: 'TEAM123456', configured: true, allowNoop: false });
  await assert.rejects(() => ServerRuntime.create(badConfig), /not readable/);

  // The DB is still healthy and connection count did not grow (its own pool was closed).
  await delay(50);
  const after = await pool.query(`SELECT count(*)::int n FROM pg_stat_activity WHERE datname=$1`, [datname]);
  assert.ok(after.rows[0].n <= before.rows[0].n + 1, 'no leaked backend connections from the failed startup');
});
