import type { NormalizedFlight } from '../model.ts';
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

/**
 * Apply one normalized snapshot to a flight's alert state, returning any alerts to send.
 *
 * Ordering of concerns:
 *   1. Out-of-order / stale guard — reject snapshots that do not advance the vendor
 *      `sourceUpdatedAt` watermark. This is what stops a stale cached response from
 *      "un-delaying" a flight and firing a spurious recovery alert.
 *   2. Diff the salient fields against last-notified values and emit alerts.
 *   3. Advance the watermark and last-notified state.
 *
 * Pure and deterministic: same (state, snapshot) always yields the same result. The
 * returned state is a fresh object; the input is never mutated.
 */
export function applySnapshot(
  state: FlightAlertState,
  snapshot: NormalizedFlight,
  options: EngineOptions = {},
): ApplyResult {
  const step = options.delayStepMinutes ?? DELAY_STEP_MINUTES;

  // (1) Out-of-order / stale protection.
  if (
    state.lastAppliedSourceUpdatedAt !== null &&
    snapshot.sourceUpdatedAt <= state.lastAppliedSourceUpdatedAt
  ) {
    return { accepted: false, state, alerts: [] };
  }

  const next: FlightAlertState = { ...state };
  const alerts: AlertEvent[] = [];
  const dep = snapshot.departure;

  // (2a) Cancellation — one-shot terminal alert.
  if (snapshot.status === 'cancelled' && !next.cancellationNotified) {
    next.cancellationNotified = true;
    alerts.push({
      flightId: snapshot.id,
      type: 'CANCELLATION',
      dedupeKey: dedupeKey(snapshot.id, 'CANCELLATION', 'cancelled'),
      title: `${snapshot.flightIata} cancelled`,
      body: `Your flight ${snapshot.flightIata} has been cancelled.`,
      data: { status: 'cancelled' },
    });
  }

  // (2b) Delay — fire when the departure delay crosses a new step bucket vs last notified.
  const delay = dep.delayMinutes;
  if (delay !== null && delay > 0) {
    const last = next.lastNotifiedDelayMinutes ?? 0;
    if (bucket(delay, step) > bucket(last, step)) {
      next.lastNotifiedDelayMinutes = delay;
      alerts.push({
        flightId: snapshot.id,
        type: 'DELAY',
        dedupeKey: dedupeKey(snapshot.id, 'DELAY', bucket(delay, step)),
        title: `${snapshot.flightIata} delayed`,
        body: `Departure now delayed about ${delay} min.`,
        data: { delayMinutes: delay, estimatedUtc: dep.estimatedUtc },
      });
    }
  }

  // (2c) Gate change — only when moving from a known gate to a different known gate.
  if (
    dep.gate !== null &&
    next.lastNotifiedGate !== null &&
    dep.gate !== next.lastNotifiedGate
  ) {
    alerts.push({
      flightId: snapshot.id,
      type: 'GATE_CHANGE',
      dedupeKey: dedupeKey(snapshot.id, 'GATE_CHANGE', dep.gate),
      title: `Gate changed to ${dep.gate}`,
      body: `${snapshot.flightIata} now departs from gate ${dep.gate}.`,
      data: { gate: dep.gate, previousGate: next.lastNotifiedGate },
    });
  }
  if (dep.gate !== null) next.lastNotifiedGate = dep.gate;

  // (2d) Terminal change — same shape as gate change.
  if (
    dep.terminal !== null &&
    next.lastNotifiedTerminal !== null &&
    dep.terminal !== next.lastNotifiedTerminal
  ) {
    alerts.push({
      flightId: snapshot.id,
      type: 'TERMINAL_CHANGE',
      dedupeKey: dedupeKey(snapshot.id, 'TERMINAL_CHANGE', dep.terminal),
      title: `Terminal changed to ${dep.terminal}`,
      body: `${snapshot.flightIata} now departs from terminal ${dep.terminal}.`,
      data: { terminal: dep.terminal, previousTerminal: next.lastNotifiedTerminal },
    });
  }
  if (dep.terminal !== null) next.lastNotifiedTerminal = dep.terminal;

  // (3) Advance the watermark.
  next.lastAppliedSourceUpdatedAt = snapshot.sourceUpdatedAt;

  return { accepted: true, state: next, alerts };
}

/**
 * Which step bucket a delay falls into: bucket 0 is "not meaningfully delayed" (below one
 * step), bucket 1 is [step, 2*step), and so on. A new alert fires only when the bucket
 * increases, so a 5-min delay is silent, 15 min fires, 30 min fires again, 20→25 does not.
 */
function bucket(delayMinutes: number, step: number): number {
  if (delayMinutes <= 0) return 0;
  return Math.floor(delayMinutes / step);
}
