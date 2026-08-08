import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type pg from 'pg';

export interface MigrationResult {
  applied: string[];
  skipped: string[];
}

/**
 * Apply SQL migrations against a (possibly persistent) database, in filename order, exactly
 * once each. A `schema_migrations` ledger records applied versions, so re-running is a no-op —
 * safe to run on every deploy. Each migration runs in its OWN transaction: a failure rolls that
 * migration back and aborts the run, leaving earlier migrations committed and the ledger
 * accurate. Migration files are also written to be idempotent (`IF NOT EXISTS`) as defense in
 * depth. Deterministic and side-effect-scoped; callable from the CLI and from tests.
 */
export async function runMigrations(pool: pg.Pool, migrationsDir: string): Promise<MigrationResult> {
  await pool.query(
    `CREATE TABLE IF NOT EXISTS schema_migrations (
       version    TEXT PRIMARY KEY,
       applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
     )`,
  );

  const files = readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort();
  const { rows } = await pool.query<{ version: string }>('SELECT version FROM schema_migrations');
  const done = new Set(rows.map((r) => r.version));

  const applied: string[] = [];
  const skipped: string[] = [];
  for (const file of files) {
    if (done.has(file)) {
      skipped.push(file);
      continue;
    }
    const sql = readFileSync(join(migrationsDir, file), 'utf8');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(sql);
      await client.query('INSERT INTO schema_migrations (version) VALUES ($1)', [file]);
      await client.query('COMMIT');
      applied.push(file);
    } catch (err) {
      await client.query('ROLLBACK');
      throw new Error(`migration ${file} failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      client.release();
    }
  }
  return { applied, skipped };
}
