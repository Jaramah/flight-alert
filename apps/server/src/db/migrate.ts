import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type pg from 'pg';

export interface MigrationResult {
  applied: string[];
  skipped: string[];
}

/**
 * A fixed, application-wide key for the Postgres session advisory lock that serializes migration
 * runs. Any process running `runMigrations` against the same database contends on this one key, so
 * two concurrent release jobs cannot apply the same migration twice or race the ledger.
 */
const MIGRATION_LOCK_KEY = 4816180310300100;

/**
 * Apply SQL migrations against a (possibly persistent) database, in filename order, exactly
 * once each — safe to run on every deploy AND safe when two release jobs run it concurrently.
 *
 * Concurrency: the entire discovery → apply → record sequence runs under a single session-level
 * `pg_advisory_lock` on one dedicated connection. The lock is taken BEFORE the ledger table is
 * created (`CREATE TABLE IF NOT EXISTS` is itself not concurrency-safe) and the ledger is read
 * only while holding it, so a second caller blocks until the first finishes and then observes the
 * updated ledger — it applies nothing already applied. A session advisory lock persists across the
 * per-migration transactions (it is NOT released by COMMIT), and is released on success, on error,
 * and on connection teardown.
 *
 * Atomicity: each migration's SQL plus its ledger insert commit together in their own transaction;
 * a failure rolls that migration back (schema AND ledger) and aborts the run, leaving earlier
 * migrations committed and recorded. Migration files are also written idempotently (`IF NOT
 * EXISTS`) as defense in depth. Deterministic and side-effect-scoped; callable from CLI and tests.
 */
export async function runMigrations(pool: pg.Pool, migrationsDir: string): Promise<MigrationResult> {
  const files = readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort();
  const applied: string[] = [];
  const skipped: string[] = [];

  const client = await pool.connect();
  try {
    // Serialize the whole run across concurrent release jobs before touching any migration state.
    await client.query('SELECT pg_advisory_lock($1::bigint)', [MIGRATION_LOCK_KEY]);
    try {
      await client.query(
        `CREATE TABLE IF NOT EXISTS schema_migrations (
           version    TEXT PRIMARY KEY,
           applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
         )`,
      );
      // Read the ledger UNDER the lock so the decision of what is pending is race-free.
      const { rows } = await client.query<{ version: string }>('SELECT version FROM schema_migrations');
      const done = new Set(rows.map((r) => r.version));

      for (const file of files) {
        if (done.has(file)) {
          skipped.push(file);
          continue;
        }
        const sql = readFileSync(join(migrationsDir, file), 'utf8');
        try {
          await client.query('BEGIN');
          await client.query(sql);
          await client.query('INSERT INTO schema_migrations (version) VALUES ($1)', [file]);
          await client.query('COMMIT');
          applied.push(file);
        } catch (err) {
          await client.query('ROLLBACK').catch(() => undefined);
          throw new Error(`migration ${file} failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    } finally {
      // Release the lock even on error; ignore failures (a dead connection frees it anyway).
      await client.query('SELECT pg_advisory_unlock($1::bigint)', [MIGRATION_LOCK_KEY]).catch(() => undefined);
    }
  } finally {
    client.release();
  }
  return { applied, skipped };
}
