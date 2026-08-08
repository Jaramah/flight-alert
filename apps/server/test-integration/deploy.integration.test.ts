import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import pg from 'pg';
import { runMigrations } from '../src/db/migrate.ts';
import { PgRepository } from '../src/db/repository.ts';
import { buildApp } from '../src/api/server.ts';
import { MockProvider } from '../src/adapters/provider/mock/MockProvider.ts';
import { makePool, flight } from './helpers.ts';

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'db', 'migrations');

/** Create a fresh, empty database and return a pool bound to it (dropping any prior copy). */
async function freshDbPool(name: string): Promise<pg.Pool> {
  const admin = makePool();
  await admin.query(`DROP DATABASE IF EXISTS ${name}`);
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  const url = new URL(process.env['DATABASE_URL']!);
  url.pathname = `/${name}`;
  return new pg.Pool({ connectionString: url.toString() });
}

// ---- Deploy-time migration runner (the production `npm run migrate` code path) ----

test('runMigrations applies all migrations in order once, is idempotent, and yields a working schema', async () => {
  const pool = await freshDbPool('flightalert_migrate');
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

test('two concurrent runMigrations callers both complete; every migration is applied exactly once', async () => {
  // Two independent pools stand in for two release jobs racing on the same fresh database.
  const poolA = await freshDbPool('flightalert_migrate_concurrent');
  const url = new URL(process.env['DATABASE_URL']!);
  url.pathname = '/flightalert_migrate_concurrent';
  const poolB = new pg.Pool({ connectionString: url.toString() });
  try {
    // Both run at once. The advisory lock serializes them: neither throws, and no migration is
    // applied twice (one caller applies all pending, the other blocks then sees them done).
    const [a, b] = await Promise.all([
      runMigrations(poolA, migrationsDir),
      runMigrations(poolB, migrationsDir),
    ]);

    const appliedTwice = a.applied.filter((v) => b.applied.includes(v));
    assert.deepEqual(appliedTwice, [], 'no migration applied by both callers');
    assert.deepEqual(
      [...a.applied, ...b.applied].sort(),
      ['001_init.sql', '002_poll_fencing.sql'],
      'every migration applied exactly once across the two callers',
    );

    const ledger = await poolA.query<{ version: string; n: string }>(
      'SELECT version, count(*)::text AS n FROM schema_migrations GROUP BY version ORDER BY version',
    );
    assert.deepEqual(
      ledger.rows,
      [
        { version: '001_init.sql', n: '1' },
        { version: '002_poll_fencing.sql', n: '1' },
      ],
      'each ledger row recorded exactly once',
    );

    // The lock was released by both runs: a subsequent run proceeds (and is a no-op).
    const third = await runMigrations(poolA, migrationsDir);
    assert.deepEqual(third.applied, [], 'lock released — a later run acquires it and migrates nothing');
  } finally {
    await poolA.end();
    await poolB.end();
  }
});

test('a failing migration rolls back schema+ledger, keeps earlier migrations, and a corrected one resumes', async () => {
  const pool = await freshDbPool('flightalert_migrate_fail');
  const badDir = mkdtempSync(join(tmpdir(), 'mig-bad-'));
  const fixedDir = mkdtempSync(join(tmpdir(), 'mig-fixed-'));
  try {
    // 001 is valid; 002 makes a partial schema change then fails on a bad statement.
    writeFileSync(join(badDir, '001_a.sql'), 'CREATE TABLE mtest_a (id INTEGER);');
    writeFileSync(
      join(badDir, '002_b.sql'),
      'CREATE TABLE mtest_b (id INTEGER);\nSELECT * FROM table_that_does_not_exist;',
    );

    await assert.rejects(runMigrations(pool, badDir), /migration 002_b\.sql failed/);

    // 001 committed and recorded; 002's partial table AND its ledger row rolled back.
    const a = await pool.query("SELECT to_regclass('public.mtest_a') AS t");
    const b = await pool.query("SELECT to_regclass('public.mtest_b') AS t");
    assert.notEqual(a.rows[0]!.t, null, '001 committed its table');
    assert.equal(b.rows[0]!.t, null, 'failed 002 left no partial table');
    const led = await pool.query<{ version: string }>('SELECT version FROM schema_migrations ORDER BY version');
    assert.deepEqual(led.rows.map((r) => r.version), ['001_a.sql'], 'only the successful migration is recorded');

    // A corrected 002 (same filename) resumes cleanly: 001 skipped, 002 now applied.
    writeFileSync(join(fixedDir, '001_a.sql'), 'CREATE TABLE mtest_a (id INTEGER);');
    writeFileSync(join(fixedDir, '002_b.sql'), 'CREATE TABLE mtest_b (id INTEGER);');
    const resumed = await runMigrations(pool, fixedDir);
    assert.deepEqual(resumed.applied, ['002_b.sql'], 'the corrected migration resumes');
    assert.deepEqual(resumed.skipped, ['001_a.sql'], 'the already-applied migration is skipped');
    const b2 = await pool.query("SELECT to_regclass('public.mtest_b') AS t");
    assert.notEqual(b2.rows[0]!.t, null, 'corrected 002 committed its table');
  } finally {
    rmSync(badDir, { recursive: true, force: true });
    rmSync(fixedDir, { recursive: true, force: true });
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
