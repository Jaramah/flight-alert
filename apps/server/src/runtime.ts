import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { createProvider } from './adapters/provider/index.ts';
import { buildApp } from './api/server.ts';
import type { AppConfig } from './config/config.ts';
import { createPool } from './db/index.ts';
import { PgRepository } from './db/repository.ts';
import { DeliveryWorker, type DeliveryWorkerOptions } from './polling/deliveryWorker.ts';
import { PollingWorker, type PollingWorkerOptions } from './polling/pollingWorker.ts';
import { ApnsPushSender, loadAndVerifyApnsKey, type PushSender } from './push/apns.ts';

/** The lifecycle surface the runtime needs from a worker (lets tests inject a faulty stub). */
export interface WorkerHandle {
  start(): void;
  stop(): Promise<void>;
}

export interface RuntimeDeps {
  /** Inject a pool (tests own its lifecycle). Otherwise the runtime creates and closes one. */
  pool?: pg.Pool;
  /** Inject a sender (tests point it at a mock). Otherwise a real ApnsPushSender is built. */
  sender?: PushSender;
  /** Worker tuning (tests use short intervals / fixed clocks). */
  workerOptions?: DeliveryWorkerOptions;
  /** Replace the worker entirely (tests inject one whose start() throws). */
  workerOverride?: WorkerHandle;
  /** Run the polling worker (default true). Delivery-focused tests set false for exact counts. */
  pollingEnabled?: boolean;
  /** Polling worker tuning (tests use short intervals / fixed clocks). */
  pollingOptions?: PollingWorkerOptions;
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
  readonly worker: WorkerHandle | null;
  readonly pollingWorker: WorkerHandle | null;
  private readonly ownsPool: boolean;
  private listening = false;
  private stopped = false;

  private constructor(
    config: AppConfig,
    pool: pg.Pool,
    repo: PgRepository,
    app: FastifyInstance,
    worker: WorkerHandle | null,
    pollingWorker: WorkerHandle | null,
    ownsPool: boolean,
  ) {
    this.config = config;
    this.pool = pool;
    this.repo = repo;
    this.app = app;
    this.worker = worker;
    this.pollingWorker = pollingWorker;
    this.ownsPool = ownsPool;
  }

  static async create(config: AppConfig, deps: RuntimeDeps = {}): Promise<ServerRuntime> {
    const ownsPool = deps.pool === undefined;
    const pool = deps.pool ?? createPool(config);
    try {
      const repo = new PgRepository(pool);
      const provider = createProvider(config);
      const app = await buildApp({ provider, repository: repo, logLevel: config.logLevel });

      let worker: WorkerHandle | null = null;
      if (deps.workerOverride !== undefined) {
        worker = deps.workerOverride;
      } else if (deps.sender !== undefined) {
        // Test injection: run the worker against the provided (mock) sender.
        worker = new DeliveryWorker(repo, deps.sender, deps.workerOptions);
      } else if (config.apns.configured) {
        // Fail-fast: prove the key is usable before we start delivering.
        loadAndVerifyApnsKey(config.apns.keyPath!);
        worker = new DeliveryWorker(repo, new ApnsPushSender(config), deps.workerOptions);
      }
      // else: APNs not configured (dev/no-op) → NO delivery worker starts in production.

      // The polling worker turns tracked flights into observations (→ enqueued alerts). It
      // drives whatever provider is configured and is independent of APNs delivery.
      const pollingWorker: WorkerHandle | null =
        (deps.pollingEnabled ?? true) ? new PollingWorker(repo, provider, deps.pollingOptions) : null;

      return new ServerRuntime(config, pool, repo, app, worker, pollingWorker, ownsPool);
    } catch (err) {
      if (ownsPool) await pool.end().catch(() => undefined);
      throw err;
    }
  }

  /**
   * Resource-transactional startup: bind the listener FIRST, then start the worker. If either
   * step fails, run the idempotent `stop()` cleanup so no listener, worker timer, or owned pool
   * survives a partial start — then re-throw.
   */
  async start(opts: { listen?: boolean } = {}): Promise<void> {
    try {
      if (opts.listen !== false) {
        await this.app.listen({ port: this.config.port, host: '0.0.0.0' });
        this.listening = true;
      }
      this.worker?.start(); // sync; may throw in tests → cleaned up below
      this.pollingWorker?.start();
    } catch (err) {
      await this.stop().catch(() => undefined);
      throw err;
    }
  }

  /**
   * Graceful shutdown: drain the worker, close the app, end the owned pool. Idempotent — safe
   * to call after a partial start and to call more than once (pg `pool.end()` throws if called
   * twice, so it is guarded by `stopped`).
   */
  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    if (this.pollingWorker !== null) await this.pollingWorker.stop();
    if (this.worker !== null) await this.worker.stop();
    if (this.listening) {
      await this.app.close();
      this.listening = false;
    }
    if (this.ownsPool) await this.pool.end();
  }
}
