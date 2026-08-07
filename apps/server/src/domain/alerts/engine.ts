import { createHash } from 'node:crypto';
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

/**
 * Apply one normalized snapshot to a flight's alert state, returning any alerts to send.
 *
 *   1. Out-of-order / stale guard — compare PARSED instants, not raw strings, so equivalent
 *      timestamps that differ textually order correctly (finding 8). A snapshot older than
 *      the watermark is rejected. A snapshot with the SAME instant as the watermark is
 *      rejected only if its content is unchanged; changed content at an equal timestamp is
 *      still applied via a content-hash tie-breaker (finding 7).
 *   2. Cancellation precedence — a cancelled snapshot emits ONLY the cancellation alert;
 *      simultaneous delay/gate/terminal changes are absorbed silently (finding 10).
 *   3. Otherwise diff the salient fields and emit occurrence-keyed alerts (finding 2).
 *
 * Pure and deterministic; the input state is never mutated.
 */
export function applySnapshot(
  state: FlightAlertState,
  snapshot: NormalizedFlight,
  options: EngineOptions = {},
): ApplyResult {
  const step = options.delayStepMinutes ?? DELAY_STEP_MINUTES;

  // Validate + parse the observation instant. Invalid data is rejected, never crashes.
  let newInstant: number;
  try {
    newInstant = parseInstantMs(snapshot.sourceUpdatedAt);
  } catch {
    return { accepted: false, state, alerts: [] };
  }

  const newHash = contentHash(snapshot);

  // (1) Out-of-order / stale protection with equal-timestamp tie-breaker.
  if (state.lastAppliedSourceUpdatedAt !== null) {
    const lastInstant = parseInstantMs(state.lastAppliedSourceUpdatedAt);
    if (newInstant < lastInstant) {
      return { accepted: false, state, alerts: [] };
    }
    if (newInstant === lastInstant && newHash === state.lastAppliedContentHash) {
      return { accepted: false, state, alerts: [] };
    }
  }

  const next: FlightAlertState = { ...state };
  const alerts: AlertEvent[] = [];
  const dep = snapshot.departure;
  const token = snapshot.sourceUpdatedAt; // occurrence token (strictly increasing when accepted)

  if (snapshot.status === 'cancelled') {
    // (2) Cancellation precedence: emit only CANCELLATION (one-shot), absorb other changes.
    if (!next.cancellationNotified) {
      next.cancellationNotified = true;
      alerts.push({
        flightId: snapshot.id,
        type: 'CANCELLATION',
        dedupeKey: dedupeKey(snapshot.id, 'CANCELLATION', 'cancelled', token),
        title: `${snapshot.flightIata} cancelled`,
        body: `Your flight ${snapshot.flightIata} has been cancelled.`,
        data: { status: 'cancelled' },
      });
    }
    // Absorb current gate/terminal/delay so a post-cancel reinstatement diffs cleanly.
    if (dep.gate !== null) next.lastNotifiedGate = dep.gate;
    if (dep.terminal !== null) next.lastNotifiedTerminal = dep.terminal;
    if (dep.delayMinutes !== null && dep.delayMinutes > 0) {
      next.lastNotifiedDelayMinutes = dep.delayMinutes;
    }
  } else {
    // (3a) Delay — fire when the departure delay crosses a new step bucket.
    const delay = dep.delayMinutes;
    if (delay !== null && delay > 0) {
      const last = next.lastNotifiedDelayMinutes ?? 0;
      if (bucket(delay, step) > bucket(last, step)) {
        next.lastNotifiedDelayMinutes = delay;
        alerts.push({
          flightId: snapshot.id,
          type: 'DELAY',
          dedupeKey: dedupeKey(snapshot.id, 'DELAY', `${bucket(delay, step)}`, token),
          title: `${snapshot.flightIata} delayed`,
          body: `Departure now delayed about ${delay} min.`,
          data: { delayMinutes: delay, estimatedUtc: dep.estimatedUtc },
        });
      }
    }

    // (3b) Gate change — from a known gate to a different known gate.
    if (
      dep.gate !== null &&
      next.lastNotifiedGate !== null &&
      dep.gate !== next.lastNotifiedGate
    ) {
      alerts.push({
        flightId: snapshot.id,
        type: 'GATE_CHANGE',
        dedupeKey: dedupeKey(snapshot.id, 'GATE_CHANGE', `${next.lastNotifiedGate}>${dep.gate}`, token),
        title: `Gate changed to ${dep.gate}`,
        body: `${snapshot.flightIata} now departs from gate ${dep.gate}.`,
        data: { gate: dep.gate, previousGate: next.lastNotifiedGate },
      });
    }
    if (dep.gate !== null) next.lastNotifiedGate = dep.gate;

    // (3c) Terminal change — same shape as gate change.
    if (
      dep.terminal !== null &&
      next.lastNotifiedTerminal !== null &&
      dep.terminal !== next.lastNotifiedTerminal
    ) {
      alerts.push({
        flightId: snapshot.id,
        type: 'TERMINAL_CHANGE',
        dedupeKey: dedupeKey(snapshot.id, 'TERMINAL_CHANGE', `${next.lastNotifiedTerminal}>${dep.terminal}`, token),
        title: `Terminal changed to ${dep.terminal}`,
        body: `${snapshot.flightIata} now departs from terminal ${dep.terminal}.`,
        data: { terminal: dep.terminal, previousTerminal: next.lastNotifiedTerminal },
      });
    }
    if (dep.terminal !== null) next.lastNotifiedTerminal = dep.terminal;
  }

  // Advance the watermark + content hash.
  next.lastAppliedSourceUpdatedAt = snapshot.sourceUpdatedAt;
  next.lastAppliedContentHash = newHash;

  return { accepted: true, state: next, alerts };
}

/** Which step bucket a delay falls into: 0 below one step, 1 = [step,2*step), and so on. */
function bucket(delayMinutes: number, step: number): number {
  if (delayMinutes <= 0) return 0;
  return Math.floor(delayMinutes / step);
}

/** Stable hash over the salient fields that can drive an alert. */
function contentHash(f: NormalizedFlight): string {
  const d = f.departure;
  const material = JSON.stringify([f.status, d.gate, d.terminal, d.delayMinutes, d.estimatedUtc]);
  return createHash('sha1').update(material).digest('hex');
}
