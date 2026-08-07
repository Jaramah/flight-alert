/** Alert types for the MVP vertical slice. */
export type AlertType =
  | 'DELAY'
  | 'CANCELLATION'
  | 'GATE_CHANGE'
  | 'TERMINAL_CHANGE';

/** A computed, ready-to-deliver alert transition. */
export interface AlertEvent {
  flightId: string;
  type: AlertType;
  /**
   * Idempotency key for ONE occurrence of a transition. It includes the accepted-
   * observation token (the snapshot's `sourceUpdatedAt`), so distinct occurrences of the
   * same salient value — e.g. gate `A10 → A15 → A10` — get distinct keys and each
   * notifies, while a re-processing/retry of the same occurrence reuses the key and
   * dedupes (finding 2). The outbox enforces UNIQUE(flight_id, subscription_id, dedupe_key).
   */
  dedupeKey: string;
  /** Human-facing summary, e.g. "Gate changed to B12". */
  title: string;
  body: string;
  /** Structured payload for the client / audit log. */
  data: Record<string, string | number | null>;
}

/**
 * Per-flight alerting state carried between polls. This is what lets the engine notify
 * only on *meaningful change* and reject stale/out-of-order snapshots.
 */
export interface FlightAlertState {
  /**
   * Watermark: the vendor `sourceUpdatedAt` of the last snapshot we accepted. Snapshots
   * that do not advance this are ignored (out-of-order / stale protection).
   */
  lastAppliedSourceUpdatedAt: string | null;
  /**
   * Content hash of the last accepted snapshot's salient fields. Tie-breaker for the case
   * where a new snapshot carries the SAME `sourceUpdatedAt` as the watermark: identical
   * content is rejected as a duplicate, changed content is still applied (finding 7).
   */
  lastAppliedContentHash: string | null;
  /** Last departure delay (minutes) we notified on, for delay-step debouncing. */
  lastNotifiedDelayMinutes: number | null;
  /** Last departure gate we notified on. */
  lastNotifiedGate: string | null;
  /** Last departure terminal we notified on. */
  lastNotifiedTerminal: string | null;
  /** Whether we have already sent the one-shot cancellation alert. */
  cancellationNotified: boolean;
}

export function initialAlertState(): FlightAlertState {
  return {
    lastAppliedSourceUpdatedAt: null,
    lastAppliedContentHash: null,
    lastNotifiedDelayMinutes: null,
    lastNotifiedGate: null,
    lastNotifiedTerminal: null,
    cancellationNotified: false,
  };
}

/** Result of applying one snapshot to a flight's alert state. */
export interface ApplyResult {
  /** False when the snapshot was rejected as stale/out-of-order. */
  accepted: boolean;
  /** The new state (unchanged when not accepted). */
  state: FlightAlertState;
  /** Alerts to deliver (empty when rejected or nothing changed). */
  alerts: AlertEvent[];
}
