import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { createServer as netCreateServer, type Server as NetServer } from 'node:net';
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
      pollingEnabled: false, // isolate delivery counts from the poller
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

test('listener startup failure (port occupied) rolls back the worker and the owned pool', async () => {
  // Occupy the SAME wildcard address the runtime binds (0.0.0.0), so app.listen() reliably
  // fails with EADDRINUSE.
  const blocker: NetServer = netCreateServer();
  await new Promise<void>((res) => blocker.listen(0, '0.0.0.0', res));
  const port = (blocker.address() as { port: number }).port;

  const config = baseConfig();
  config.port = port;
  // Configured active worker (via injected sender) + OWNED pool (no pool injected).
  const runtime = await ServerRuntime.create(config, {
    sender: mockSender('http://127.0.0.1:1'),
    workerOptions: { intervalMs: 20 },
  });
  try {
    assert.notEqual(runtime.worker, null);

    await assert.rejects(() => runtime.start(), /EADDRINUSE|listen/i);

    // The owned pool was ended — a query on it now rejects.
    await assert.rejects(() => runtime.pool.query('SELECT 1'), /pool/i);
    // No HTTP listener survived from the runtime.
    assert.equal(runtime.app.server.listening, false);
    // No worker work continues: enqueue and confirm it stays pending.
    await seedOneAlert();
    await delay(80);
    assert.equal((await repo.alertStatusCounts(flight().id))['pending'], 1);

    // stop() after a failed start, and again, are both safe (no throw).
    await runtime.stop();
    await runtime.stop();
  } finally {
    await runtime.stop().catch(() => undefined); // guarantee no leak even if an assertion fails
    await new Promise<void>((res) => blocker.close(() => res()));
  }
});

test('worker start failure after a successful listen rolls back the listener and pool', async () => {
  const config = baseConfig();
  config.port = 0; // OS-assigned free port so listen() succeeds
  const runtime = await ServerRuntime.create(config, {
    // Worker whose start() throws → listen succeeds first, then rollback.
    workerOverride: { start: () => { throw new Error('worker boom'); }, stop: async () => undefined },
  });

  await assert.rejects(() => runtime.start(), /worker boom/);
  // Listener rolled back and owned pool ended.
  assert.equal(runtime.app.server.listening, false);
  await assert.rejects(() => runtime.pool.query('SELECT 1'), /pool/i);
  await runtime.stop(); // double-stop safe
});

test('double stop after a normal start is safe', async () => {
  const runtime = await ServerRuntime.create(baseConfig(), {
    pool, // injected → not owned; stop() must not end it
    sender: mockSender('http://127.0.0.1:1'),
    workerOptions: { intervalMs: 20 },
  });
  await runtime.start({ listen: false });
  await runtime.stop();
  await runtime.stop();
  // The injected pool is still usable (runtime did not own it).
  assert.equal((await pool.query('SELECT 1 AS x')).rows[0].x, 1);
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
