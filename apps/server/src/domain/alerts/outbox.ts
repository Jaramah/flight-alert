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
  /** Epoch ms; a due record has status pending and nextAttemptAt <= now. */
  nextAttemptAt: number;
  lastError: string | null;
  deliveredAt: number | null;
}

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
      lastError: null,
      deliveredAt: null,
    };
    this.byId.set(record.id, record);
    this.byDedupe.set(record.dedupeKey, record.id);
    return { record, created: true };
  }

  /**
   * Atomically claim due records (status pending, nextAttemptAt <= now), flipping them to
   * `delivering` so a concurrent claim cannot pick the same record (finding: concurrent claim).
   */
  claimDue(now: number, limit = 100): OutboxRecord[] {
    const claimed: OutboxRecord[] = [];
    for (const record of this.byId.values()) {
      if (claimed.length >= limit) break;
      if (record.status === 'pending' && record.nextAttemptAt <= now) {
        record.status = 'delivering';
        record.attempts += 1;
        claimed.push(record);
      }
    }
    return claimed;
  }

  /** Record the result of a delivery attempt and transition the record's lifecycle. */
  recordResult(id: string, outcome: DeliveryOutcome, now: number, error?: string): OutboxRecord {
    const record = this.byId.get(id);
    if (record === undefined) throw new Error(`Unknown outbox record ${id}`);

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
    return record;
  }

  get(id: string): OutboxRecord | undefined {
    return this.byId.get(id);
  }

  all(): OutboxRecord[] {
    return [...this.byId.values()];
  }
}
