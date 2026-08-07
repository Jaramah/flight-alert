import { randomUUID } from 'node:crypto';
import type { AlertEvent } from './types.ts';

export type OutboxStatus = 'pending' | 'delivering' | 'delivered' | 'failed';

/** Classification of an APNs response into a delivery decision. */
export type DeliveryOutcome = 'delivered' | 'retryable' | 'terminal' | 'prune';

export interface OutboxRecord {
  id: string;
  flightId: string;
  subscriptionId: string;
  deviceId: string;
  dedupeKey: string;
  alert: AlertEvent;
  status: OutboxStatus;
  attempts: number;
  maxAttempts: number;
  /** Epoch ms; a due record is pending with nextAttemptAt <= now, or a lapsed lease. */
  nextAttemptAt: number;
  /** Worker id holding the current claim (while status = delivering). */
  workerId: string | null;
  /** Unique token for the current claim; fences result writes against a stale worker. */
  claimToken: string | null;
  /** Epoch ms when the current claim was taken. */
  claimedAt: number | null;
  /** Epoch ms when the claim lease expires; a delivering row past this is reclaimable. */
  leaseExpiresAt: number | null;
  lastError: string | null;
  deliveredAt: number | null;
}

export interface ClaimOptions {
  workerId: string;
  /** Lease duration in ms; a claim not resolved within this window is reclaimable. */
  leaseMs?: number;
  limit?: number;
}

export const DEFAULT_LEASE_MS = 60_000;

/**
 * Map an APNs HTTP status (or 0 for a network/timeout failure) to a delivery decision.
 *   200         → delivered
 *   410         → prune (device token is gone; stop trying, remove the token)
 *   0/429/5xx   → retryable (transient — back off and retry)
 *   otherwise   → terminal (bad request/topic/auth — retrying cannot help)
 */
export function classifyPushOutcome(status: number): DeliveryOutcome {
  if (status === 200) return 'delivered';
  if (status === 410) return 'prune';
  if (status === 0 || status === 429 || (status >= 500 && status <= 599)) return 'retryable';
  return 'terminal';
}

/** Exponential backoff with a cap: 30s, 60s, 120s, … capped at 1h. */
export function backoffMs(attempt: number, baseMs = 30_000, capMs = 3_600_000): number {
  const raw = baseMs * 2 ** Math.max(0, attempt - 1);
  return Math.min(raw, capMs);
}

/**
 * In-memory outbox implementing the claim → deliver → outcome lifecycle. Mirrors the
 * Postgres-backed outbox (alerts table with status/attempts/next_attempt_at); the DB uses
 * `SELECT ... FOR UPDATE SKIP LOCKED` where this uses a synchronous status flip.
 *
 * Enqueue is idempotent on `dedupeKey` (the UNIQUE gate), so re-deriving the same alert
 * occurrence never creates a duplicate. Delivery is separate and RETRIED until delivered
 * or terminal/exhausted — the fix for insert-before-send alert loss (finding 1).
 */
export class InMemoryOutbox {
  private readonly byId = new Map<string, OutboxRecord>();
  private readonly byDedupe = new Map<string, string>(); // dedupeKey -> id
  private seq = 0;

  /** Enqueue an alert for a subscription/device. Returns the record; idempotent per key. */
  enqueue(params: {
    alert: AlertEvent;
    subscriptionId: string;
    deviceId: string;
    now: number;
    maxAttempts?: number;
  }): { record: OutboxRecord; created: boolean } {
    const existingId = this.byDedupe.get(params.alert.dedupeKey);
    if (existingId !== undefined) {
      return { record: this.byId.get(existingId)!, created: false };
    }
    this.seq += 1;
    const record: OutboxRecord = {
      id: `ob_${this.seq}`,
      flightId: params.alert.flightId,
      subscriptionId: params.subscriptionId,
      deviceId: params.deviceId,
      dedupeKey: params.alert.dedupeKey,
      alert: params.alert,
      status: 'pending',
      attempts: 0,
      maxAttempts: params.maxAttempts ?? 6,
      nextAttemptAt: params.now,
      workerId: null,
      claimToken: null,
      claimedAt: null,
      leaseExpiresAt: null,
      lastError: null,
      deliveredAt: null,
    };
    this.byId.set(record.id, record);
    this.byDedupe.set(record.dedupeKey, record.id);
    return { record, created: true };
  }

  /**
   * Atomically claim due work under a lease. "Due" = a pending row whose nextAttemptAt has
   * passed, OR a `delivering` row whose lease has EXPIRED (its worker died after claiming —
   * finding: crash-after-claim). Claiming flips status to `delivering`, stamps the worker id
   * and a fresh lease, and bumps attempts, so a concurrent claim cannot take the same row.
   */
  claimDue(now: number, opts: ClaimOptions): OutboxRecord[] {
    const leaseMs = opts.leaseMs ?? DEFAULT_LEASE_MS;
    const limit = opts.limit ?? 100;
    const claimed: OutboxRecord[] = [];
    for (const record of this.byId.values()) {
      if (claimed.length >= limit) break;
      const lapsedLease =
        record.status === 'delivering' &&
        record.leaseExpiresAt !== null &&
        record.leaseExpiresAt <= now;
      // Reap crash-loop-exhausted rows instead of reclaiming forever (max_attempts bypass).
      if (lapsedLease && record.attempts >= record.maxAttempts) {
        record.status = 'failed';
        record.lastError = 'exhausted (crash loop)';
        record.workerId = null;
        record.claimToken = null;
        record.claimedAt = null;
        record.leaseExpiresAt = null;
        continue;
      }
      const duePending = record.status === 'pending' && record.nextAttemptAt <= now;
      if (duePending || lapsedLease) {
        record.status = 'delivering';
        record.attempts += 1;
        record.workerId = opts.workerId;
        record.claimToken = randomUUID();
        record.claimedAt = now;
        record.leaseExpiresAt = now + leaseMs;
        // Return a SNAPSHOT copy: the caller must retain the token/worker at claim time so a
        // later fence check compares against the live record (which a reclaim will have moved).
        claimed.push({ ...record });
      }
    }
    return claimed;
  }

  /**
   * Record the result of a delivery attempt, FENCED by the claim. If `fence` is supplied,
   * the write wins only when the record is still `delivering` under the same worker/token —
   * so a stale worker whose lease was reclaimed cannot overwrite the reclaiming worker's
   * outcome. Returns whether the write won.
   */
  recordResult(
    id: string,
    outcome: DeliveryOutcome,
    now: number,
    fence?: { workerId: string; claimToken: string },
    error?: string,
  ): { record: OutboxRecord; won: boolean } {
    const record = this.byId.get(id);
    if (record === undefined) throw new Error(`Unknown outbox record ${id}`);

    if (
      fence !== undefined &&
      (record.status !== 'delivering' ||
        record.workerId !== fence.workerId ||
        record.claimToken !== fence.claimToken)
    ) {
      return { record, won: false };
    }

    // Any resolution releases the claim lease.
    record.workerId = null;
    record.claimToken = null;
    record.claimedAt = null;
    record.leaseExpiresAt = null;

    switch (outcome) {
      case 'delivered':
        record.status = 'delivered';
        record.deliveredAt = now;
        record.lastError = null;
        break;
      case 'prune':
      case 'terminal':
        record.status = 'failed';
        record.lastError = error ?? outcome;
        break;
      case 'retryable':
        record.lastError = error ?? 'retryable';
        if (record.attempts >= record.maxAttempts) {
          record.status = 'failed';
        } else {
          record.status = 'pending';
          record.nextAttemptAt = now + backoffMs(record.attempts);
        }
        break;
    }
    return { record, won: true };
  }

  get(id: string): OutboxRecord | undefined {
    return this.byId.get(id);
  }

  all(): OutboxRecord[] {
    return [...this.byId.values()];
  }
}
