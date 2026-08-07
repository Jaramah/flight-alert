import { randomUUID } from 'node:crypto';
import { classifyPushOutcome } from '../domain/alerts/outbox.ts';
import type { AlertEvent } from '../domain/alerts/types.ts';
import type { PgRepository } from '../db/repository.ts';
import type { PushSender, ApnsEnvironment } from '../push/apns.ts';

export interface DeliverySummary {
  claimed: number;
  delivered: number;
  retried: number;
  failed: number;
  pruned: number;
  /** Results dropped because our lease had been reclaimed (fencing lost). */
  staleSkipped: number;
}

export interface DeliveryWorkerOptions {
  /** Unique id for this worker instance (fences its claims). Defaults to a random id. */
  workerId?: string;
  /** Lease held on each claimed row (ms). */
  leaseMs?: number;
  /** Max rows claimed per tick. */
  batchLimit?: number;
  /** Poll interval between ticks (ms) when running via start(). */
  intervalMs?: number;
  /** Injected clock for deterministic tests. */
  now?: () => string;
}

/**
 * The production delivery loop: claim due outbox rows (leased, `FOR UPDATE SKIP LOCKED`),
 * send each via the shared APNs sender, and record the fenced outcome. On a 410 it prunes the
 * device atomically with the result. Never logs tokens/JWTs/keys — only aggregate counts.
 */
export class DeliveryWorker {
  private readonly repo: PgRepository;
  private readonly sender: PushSender;
  private readonly workerId: string;
  private readonly leaseMs: number;
  private readonly batchLimit: number;
  private readonly intervalMs: number;
  private readonly now: () => string;

  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private inFlight: Promise<void> | null = null;

  constructor(repo: PgRepository, sender: PushSender, opts: DeliveryWorkerOptions = {}) {
    this.repo = repo;
    this.sender = sender;
    this.workerId = opts.workerId ?? `worker-${randomUUID()}`;
    this.leaseMs = opts.leaseMs ?? 60_000;
    this.batchLimit = opts.batchLimit ?? 50;
    this.intervalMs = opts.intervalMs ?? 1_000;
    this.now = opts.now ?? (() => new Date().toISOString());
  }

  /** Run one claim→send→record cycle and return a summary. Deterministic for tests. */
  async tick(): Promise<DeliverySummary> {
    const now = this.now();
    const summary: DeliverySummary = { claimed: 0, delivered: 0, retried: 0, failed: 0, pruned: 0, staleSkipped: 0 };
    const claimed = await this.repo.claimDue(this.workerId, { now, leaseMs: this.leaseMs, limit: this.batchLimit });
    summary.claimed = claimed.length;

    for (const row of claimed) {
      const fence = { workerId: row.workerId, claimToken: row.claimToken };

      // Never send to a revoked device (or one missing a token).
      if (row.deviceRevoked || row.apnsToken === null || row.apnsToken === undefined) {
        const won = await this.repo.recordResult(row.id, 'terminal', fence, { now, error: 'device inactive' });
        if (won) summary.failed += 1; else summary.staleSkipped += 1;
        continue;
      }

      let status = 0;
      let reason: string | undefined;
      try {
        const res = await this.sender.send(
          { token: row.apnsToken, environment: row.environment as ApnsEnvironment },
          row.payload as AlertEvent,
        );
        status = res.status;
        reason = res.reason;
      } catch (err) {
        status = 0;
        reason = err instanceof Error ? err.message : 'send error';
      }

      const outcome = classifyPushOutcome(status);
      if (outcome === 'prune') {
        const { won, pruned } = await this.repo.recordPruneOutcome(row.id, fence, {
          deviceId: row.deviceId,
          sentToken: row.apnsToken,
          now,
        });
        if (won) {
          summary.failed += 1;
          if (pruned) summary.pruned += 1;
        } else {
          summary.staleSkipped += 1;
        }
      } else {
        const won = await this.repo.recordResult(row.id, outcome, fence, { now, apnsStatus: status, error: reason });
        if (!won) {
          summary.staleSkipped += 1;
        } else if (outcome === 'delivered') {
          summary.delivered += 1;
        } else if (outcome === 'retryable') {
          summary.retried += 1;
        } else {
          summary.failed += 1;
        }
      }
    }
    return summary;
  }

  /** Start the interval loop. Ticks never overlap (each awaits the previous). */
  start(): void {
    if (this.running) return;
    this.running = true;
    const loop = (): void => {
      if (!this.running) return;
      this.inFlight = this.tick()
        .then(() => undefined)
        .catch(() => undefined) // a tick error must not kill the loop
        .finally(() => {
          this.inFlight = null;
          if (this.running) this.timer = setTimeout(loop, this.intervalMs);
        });
    };
    this.timer = setTimeout(loop, this.intervalMs);
  }

  /** Stop the loop and await any in-flight tick — no orphan timer or work. */
  async stop(): Promise<void> {
    this.running = false;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.inFlight !== null) await this.inFlight;
  }

  get id(): string {
    return this.workerId;
  }
}
