import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import pg from 'pg';
import { runMigrations } from '../src/db/migrate.ts';
import { PgRepository } from '../src/db/repository.ts';
import { buildApp } from '../src/api/server.ts';
import { MockProvider } from '../src/adapters/provider/mock/MockProvider.ts';
import { makePool, flight } from './helpers.ts';

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'db', 'migrations');

// ---- Deploy-time migration runner (the production `npm run migrate` code path) ----

test('runMigrations applies all migrations in order once, is idempotent, and yields a working schema', async () => {
  const dbName = 'flightalert_migrate';
  const admin = makePool();
  await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
  await admin.query(`CREATE DATABASE ${dbName}`);
  await admin.end();

  const url = new URL(process.env['DATABASE_URL']!);
  url.pathname = `/${dbName}`;
  const pool = new pg.Pool({ connectionString: url.toString() });
  try {
    // First run on a blank database: every migration applies, in filename order.
    const first = await runMigrations(pool, migrationsDir);
    assert.deepEqual(first.applied, ['001_init.sql', '002_poll_fencing.sql'], 'applies in order');
    assert.deepEqual(first.skipped, []);

    const ledger = await pool.query<{ version: string }>(
      'SELECT version FROM schema_migrations ORDER BY version',
    );
    assert.deepEqual(
      ledger.rows.map((r) => r.version),
      ['001_init.sql', '002_poll_fencing.sql'],
      'ledger records applied versions',
    );

    // Second run (a redeploy against the SAME persistent DB): a pure no-op.
    const second = await runMigrations(pool, migrationsDir);
    assert.deepEqual(second.applied, [], 're-running migrates nothing');
    assert.deepEqual(second.skipped, ['001_init.sql', '002_poll_fencing.sql']);

    // The migrated schema actually works: register, subscribe, and claim polling work.
    const repo = new PgRepository(pool);
    const { deviceId } = await repo.registerDevice('apns-token-migrate', 'production');
    await repo.createSubscription(deviceId, flight());
    const claimed = await repo.claimFlightsToPoll('w-migrate', '2026-08-28T18:00:00.000Z', { leaseSeconds: 30 });
    assert.equal(claimed.length, 1, 'the flight is claimable after migration');
    assert.ok(claimed[0]!.claimToken, 'poll-fencing columns exist and lease a claim token');
  } finally {
    await pool.end();
  }
});

// ---- Liveness / readiness endpoints (orchestrator health probes) ----

test('liveness is always ok and readiness reports the database as reachable', async () => {
  let pool: pg.Pool | null = null;
  let app: Awaited<ReturnType<typeof buildApp>> | null = null;
  try {
    pool = makePool();
    app = await buildApp({ provider: new MockProvider(), repository: new PgRepository(pool), logLevel: 'silent' });

    const health = await app.inject({ method: 'GET', url: '/v1/health' });
    assert.equal(health.statusCode, 200);
    assert.equal(health.json().status, 'ok');

    const ready = await app.inject({ method: 'GET', url: '/v1/ready' });
    assert.equal(ready.statusCode, 200);
    assert.deepEqual(ready.json(), { status: 'ready', database: 'ok' });
  } finally {
    if (app !== null) await app.close();
    if (pool !== null) await pool.end();
  }
});

test('readiness reports 503 not-ready when the database is unreachable', async () => {
  // A pool pointed at a closed port: ping() fails, so /v1/ready must fail closed (503).
  const deadPool = new pg.Pool({ connectionString: 'postgres://nobody@127.0.0.1:1/nope', connectionTimeoutMillis: 500 });
  const app = await buildApp({ provider: new MockProvider(), repository: new PgRepository(deadPool), logLevel: 'silent' });
  try {
    const ready = await app.inject({ method: 'GET', url: '/v1/ready' });
    assert.equal(ready.statusCode, 503);
    assert.equal(ready.json().status, 'not-ready');
  } finally {
    await app.close();
    await deadPool.end();
  }
});
