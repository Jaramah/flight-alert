import pg from 'pg';
import type { AppConfig } from '../config/config.ts';

/**
 * Lazily-constructed Postgres pool. The pure domain logic (model, alert engine, mock
 * provider) has no DB dependency and is fully unit-tested without a running database;
 * this pool is only needed once the API/poller are wired against real persistence.
 */
export function createPool(config: AppConfig): pg.Pool {
  return new pg.Pool({ connectionString: config.databaseUrl, max: 10 });
}

export type Pool = pg.Pool;
