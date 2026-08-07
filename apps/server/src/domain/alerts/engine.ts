import { parseInstantMs, type NormalizedFlight } from '../model.ts';
import { dedupeKey } from './dedupe.ts';
import {
  type AlertEvent,
  type ApplyResult,
  type FlightAlertState,
} from './types.ts';

/**
 * Minimum change in departure delay (minutes) before we re-notify. Keeps alerts calm:
 * a flight creeping from 15→18 min late does not fire again; 15→35 does.
 */
export const DELAY_STEP_MINUTES = 15;

export interface EngineOptions {
  delayStepMinutes?: number;
}

/** Ordering verdict for a snapshot vs. the last accepted state. */
export type OrderingDecision = 'accept' | 'stale';

/**
 * Total order over snapshots: primary key is the parsed `sourceUpdatedAt` instant; the
 * tie-breaker at an equal instant is the provider `sourceSequence`. A snapshot is accepted
 * only if it strictly advances that order. If two snapshots share an instant and there is
 * no usable sequence, the newer one is REJECTED rather than guessed — a content difference
 * is not evidence of recency (findings 3, 7, 8). This makes `A@T → B@T → replay A@T` safe:
 * the replay has sequence ≤ the last applied and is rejected, so state cannot regress.
 */
export function decideOrdering(state: FlightAlertState, snapshot: NormalizedFlight): OrderingDecision {
  let newInstant: number;
  try {
    newInstant = parseInstantMs(snapshot.sourceUpdatedAt);
  } catch {
    return 'stale';
  }
  if (state.lastAppliedSourceUpdatedAt === null) return 'accept';

  const lastInstant = parseInstantMs(state.lastAppliedSourceUpdatedAt);
  if (newInstant > lastInstant) return 'accept';
  if (newInstant < lastInstant) return 'stale';

  // Equal instant: require a strictly greater provider sequence on both sides.
  if (snapshot.sourceSequence === null || state.lastAppliedSourceSequence === null) return 'stale';
  return snapshot.sourceSequence > state.lastAppliedSourceSequence ? 'accept' : 'stale';
}

/**
 * Apply one normalized snapshot to a flight's alert state.
 *
 *   1. Ordering (see `decideOrdering`) — reject stale/out-of-order/equal-time snapshots.
 *   2. On accept, assign the next durable `observationVersion` and use it in every dedupe
 *      key, so each accepted transition occurrence is uniquely and monotonically keyed.
 *   3. Cancellation precedence — a cancelled snapshot emits ONLY the cancellation alert.
 *   4. Otherwise diff the salient fields and emit alerts.
 *
 * Pure and deterministic; the input state is never mutated. When run inside the DB
 * transaction the caller passes the row-locked persisted state, so `observationVersion` is
 * globally serialized and durable.
 */
export function applySnapshot(
  state: FlightAlertState,
  snapshot: NormalizedFlight,
  options: EngineOptions = {},
): ApplyResult {
  const step = options.delayStepMinutes ?? DELAY_STEP_MINUTES;

  if (decideOrdering(state, snapshot) === 'stale') {
    return { accepted: false, state, alerts: [] };
  }

  const next: FlightAlertState = { ...state };
  next.observationVersion = state.observationVersion + 1;
  const version = next.observationVersion;
  const alerts: AlertEvent[] = [];
  const dep = snapshot.departure;

  if (snapshot.status === 'cancelled') {
    // (3) Cancellation precedence: emit only CANCELLATION (one-shot), absorb other changes.
    if (!next.cancellationNotified) {
      next.cancellationNotified = true;
      alerts.push({
        flightId: snapshot.id,
        type: 'CANCELLATION',
        dedupeKey: dedupeKey(snapshot.id, 'CANCELLATION', 'cancelled', version),
        title: `${snapshot.flightIata} cancelled`,
        body: `Your flight ${snapshot.flightIata} has been cancelled.`,
        data: { status: 'cancelled' },
      });
    }
    if (dep.gate !== null) next.lastNotifiedGate = dep.gate;
    if (dep.terminal !== null) next.lastNotifiedTerminal = dep.terminal;
    if (dep.delayMinutes !== null && dep.delayMinutes > 0) {
      next.lastNotifiedDelayMinutes = dep.delayMinutes;
    }
  } else {
    // (4a) Delay — fire when the departure delay crosses a new step bucket.
    const delay = dep.delayMinutes;
    if (delay !== null && delay > 0) {
      const last = next.lastNotifiedDelayMinutes ?? 0;
      if (bucket(delay, step) > bucket(last, step)) {
        next.lastNotifiedDelayMinutes = delay;
        alerts.push({
          flightId: snapshot.id,
          type: 'DELAY',
          dedupeKey: dedupeKey(snapshot.id, 'DELAY', `${bucket(delay, step)}`, version),
          title: `${snapshot.flightIata} delayed`,
          body: `Departure now delayed about ${delay} min.`,
          data: { delayMinutes: delay, estimatedUtc: dep.estimatedUtc },
        });
      }
    }

    // (4b) Gate change — from a known gate to a different known gate.
    if (dep.gate !== null && next.lastNotifiedGate !== null && dep.gate !== next.lastNotifiedGate) {
      alerts.push({
        flightId: snapshot.id,
        type: 'GATE_CHANGE',
        dedupeKey: dedupeKey(snapshot.id, 'GATE_CHANGE', `${next.lastNotifiedGate}>${dep.gate}`, version),
        title: `Gate changed to ${dep.gate}`,
        body: `${snapshot.flightIata} now departs from gate ${dep.gate}.`,
        data: { gate: dep.gate, previousGate: next.lastNotifiedGate },
      });
    }
    if (dep.gate !== null) next.lastNotifiedGate = dep.gate;

    // (4c) Terminal change — same shape as gate change.
    if (dep.terminal !== null && next.lastNotifiedTerminal !== null && dep.terminal !== next.lastNotifiedTerminal) {
      alerts.push({
        flightId: snapshot.id,
        type: 'TERMINAL_CHANGE',
        dedupeKey: dedupeKey(snapshot.id, 'TERMINAL_CHANGE', `${next.lastNotifiedTerminal}>${dep.terminal}`, version),
        title: `Terminal changed to ${dep.terminal}`,
        body: `${snapshot.flightIata} now departs from terminal ${dep.terminal}.`,
        data: { terminal: dep.terminal, previousTerminal: next.lastNotifiedTerminal },
      });
    }
    if (dep.terminal !== null) next.lastNotifiedTerminal = dep.terminal;
  }

  // (2) Advance the durable watermark + sequence.
  next.lastAppliedSourceUpdatedAt = snapshot.sourceUpdatedAt;
  next.lastAppliedSourceSequence = snapshot.sourceSequence;

  return { accepted: true, state: next, alerts };
}

/** Which step bucket a delay falls into: 0 below one step, 1 = [step,2*step), and so on. */
function bucket(delayMinutes: number, step: number): number {
  if (delayMinutes <= 0) return 0;
  return Math.floor(delayMinutes / step);
}
