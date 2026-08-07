import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { createProvider } from './adapters/provider/index.ts';
import { buildApp } from './api/server.ts';
import type { AppConfig } from './config/config.ts';
import { createPool } from './db/index.ts';
import { PgRepository } from './db/repository.ts';
import { DeliveryWorker, type DeliveryWorkerOptions } from './polling/deliveryWorker.ts';
import { ApnsPushSender, loadAndVerifyApnsKey, type PushSender } from './push/apns.ts';

export interface RuntimeDeps {
  /** Inject a pool (tests own its lifecycle). Otherwise the runtime creates and closes one. */
  pool?: pg.Pool;
  /** Inject a sender (tests point it at a mock). Otherwise a real ApnsPushSender is built. */
  sender?: PushSender;
  /** Worker tuning (tests use short intervals / fixed clocks). */
  workerOptions?: DeliveryWorkerOptions;
}

/**
 * Composes the server: pool, repository, HTTP app, and — when APNs is really configured — the
 * shared sender and the lifecycle-managed delivery worker. `create()` validates the signing
 * key up front and cleans up (closes any pool it created) if startup fails, so a bad key never
 * leaves an orphan pool. `stop()` drains the worker, closes the app, and ends the pool.
 */
export class ServerRuntime {
  readonly config: AppConfig;
  readonly pool: pg.Pool;
  readonly repo: PgRepository;
  readonly app: FastifyInstance;
  readonly worker: DeliveryWorker | null;
  private readonly ownsPool: boolean;
  private listening = false;

  private constructor(
    config: AppConfig,
    pool: pg.Pool,
    repo: PgRepository,
    app: FastifyInstance,
    worker: DeliveryWorker | null,
    ownsPool: boolean,
  ) {
    this.config = config;
    this.pool = pool;
    this.repo = repo;
    this.app = app;
    this.worker = worker;
    this.ownsPool = ownsPool;
  }

  static async create(config: AppConfig, deps: RuntimeDeps = {}): Promise<ServerRuntime> {
    const ownsPool = deps.pool === undefined;
    const pool = deps.pool ?? createPool(config);
    try {
      const repo = new PgRepository(pool);
      const provider = createProvider(config);
      const app = await buildApp({ provider, repository: repo, logLevel: config.logLevel });

      let worker: DeliveryWorker | null = null;
      if (deps.sender !== undefined) {
        // Test injection: run the worker against the provided (mock) sender.
        worker = new DeliveryWorker(repo, deps.sender, deps.workerOptions);
      } else if (config.apns.configured) {
        // Fail-fast: prove the key is usable before we start delivering.
        loadAndVerifyApnsKey(config.apns.keyPath!);
        worker = new DeliveryWorker(repo, new ApnsPushSender(config), deps.workerOptions);
      }
      // else: APNs not configured (dev/no-op) → NO delivery worker starts in production.

      return new ServerRuntime(config, pool, repo, app, worker, ownsPool);
    } catch (err) {
      if (ownsPool) await pool.end().catch(() => undefined);
      throw err;
    }
  }

  /** Start the delivery worker and (optionally) the HTTP listener. */
  async start(opts: { listen?: boolean } = {}): Promise<void> {
    this.worker?.start();
    if (opts.listen !== false) {
      await this.app.listen({ port: this.config.port, host: '0.0.0.0' });
      this.listening = true;
    }
  }

  /** Graceful shutdown: drain the worker, close the app, end the pool. No orphans. */
  async stop(): Promise<void> {
    if (this.worker !== null) await this.worker.stop();
    if (this.listening) {
      await this.app.close();
      this.listening = false;
    }
    if (this.ownsPool) await this.pool.end();
  }
}
