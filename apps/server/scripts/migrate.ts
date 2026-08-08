import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { runMigrations } from '../src/db/migrate.ts';

/**
 * Deploy-time migration entrypoint: `npm run migrate`.
 *
 * Intentionally decoupled from the full server config (it does NOT require APNs credentials) —
 * a migration step should need only a database. Reads DATABASE_URL, applies every
 * `src/db/migrations/*.sql` in filename order exactly once via the ledger, and exits non-zero
 * on failure so a release pipeline halts before starting the app against an unmigrated schema.
 */
const databaseUrl = process.env.DATABASE_URL;
if (databaseUrl === undefined || databaseUrl.trim() === '') {
  console.error('DATABASE_URL is required to run migrations.');
  process.exit(1);
}

const migrationsDir = fileURLToPath(new URL('../src/db/migrations/', import.meta.url));
const pool = new pg.Pool({ connectionString: databaseUrl });
try {
  const { applied, skipped } = await runMigrations(pool, migrationsDir);
  console.log(
    `migrations complete: applied=${applied.length}` +
      (applied.length > 0 ? ` [${applied.join(', ')}]` : '') +
      ` skipped=${skipped.length}`,
  );
} catch (err) {
  console.error(`migration failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
} finally {
  await pool.end();
}
