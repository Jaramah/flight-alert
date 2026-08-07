import type { FlightDataProvider } from '../adapters/provider/FlightDataProvider.ts';
import { applySnapshot } from '../domain/alerts/engine.ts';
import { classifyPushOutcome, type InMemoryOutbox } from '../domain/alerts/outbox.ts';
import { initialAlertState, type FlightAlertState } from '../domain/alerts/types.ts';
import type { AlertEvent } from '../domain/alerts/types.ts';
import type { FlightRef } from '../domain/model.ts';
import type { PushSender, PushTarget } from '../push/apns.ts';

/**
 * Poll a flight once and compute alert transitions. Pure w.r.t. persistence: fan-out and
 * delivery are handled separately (below), so this is testable with the mock provider.
 */
export async function pollFlightOnce(
  provider: FlightDataProvider,
  ref: FlightRef,
  state: FlightAlertState,
): Promise<{ state: FlightAlertState; alerts: AlertEvent[]; accepted: boolean } | null> {
  const snapshot = await provider.fetch(ref);
  if (snapshot === null) return null;
  const result = applySnapshot(state, snapshot);
  return { state: result.state, alerts: result.alerts, accepted: result.accepted };
}

/** A device subscribed to a flight — the fan-out target set. */
export interface SubscriberRef {
  subscriptionId: string;
  deviceId: string;
}

/**
 * Enqueue each computed alert to every subscriber's outbox. Enqueue is idempotent per
 * dedupe key, so re-deriving the same occurrence never double-enqueues.
 */
export function fanOutAlerts(
  outbox: InMemoryOutbox,
  alerts: AlertEvent[],
  subscribers: SubscriberRef[],
  now: number,
): void {
  for (const alert of alerts) {
    for (const sub of subscribers) {
      outbox.enqueue({
        alert: { ...alert, dedupeKey: `${alert.dedupeKey}|${sub.subscriptionId}` },
        subscriptionId: sub.subscriptionId,
        deviceId: sub.deviceId,
        now,
      });
    }
  }
}

export interface DeliverySummary {
  delivered: number;
  retried: number;
  failed: number;
  /** Device ids whose token APNs reported as gone (410) — caller should prune/revoke. */
  prune: string[];
}

/**
 * Drain the outbox once: claim due records, attempt delivery, classify the result, and
 * record the lifecycle transition. Retries are driven by re-running this on a schedule —
 * a failed-but-retryable record returns to `pending` with a backoff, so nothing is lost on
 * a crash, timeout, or transient APNs error (finding 1).
 */
export async function processOutboxOnce(
  outbox: InMemoryOutbox,
  sender: PushSender,
  resolveTarget: (deviceId: string) => PushTarget | null,
  now: number,
  opts: { workerId?: string; leaseMs?: number } = {},
): Promise<DeliverySummary> {
  const summary: DeliverySummary = { delivered: 0, retried: 0, failed: 0, prune: [] };
  const workerId = opts.workerId ?? 'worker-inmem';

  for (const record of outbox.claimDue(now, { workerId, leaseMs: opts.leaseMs })) {
    const fence = { workerId, claimToken: record.claimToken! };
    const target = resolveTarget(record.deviceId);
    if (target === null) {
      outbox.recordResult(record.id, 'terminal', now, fence, 'no target/device');
      summary.failed += 1;
      continue;
    }

    let status = 0;
    let reason: string | undefined;
    try {
      const res = await sender.send(target, record.alert);
      status = res.status;
      reason = res.reason;
    } catch (err) {
      status = 0; // network/exception → retryable
      reason = err instanceof Error ? err.message : String(err);
    }

    const outcome = classifyPushOutcome(status);
    const { won } = outbox.recordResult(record.id, outcome, now, fence, reason);
    if (!won) continue; // our lease was reclaimed; another worker owns the outcome
    if (outcome === 'delivered') summary.delivered += 1;
    else if (outcome === 'retryable') summary.retried += 1;
    else summary.failed += 1;
    if (outcome === 'prune') summary.prune.push(record.deviceId);
  }

  return summary;
}

export { initialAlertState };
