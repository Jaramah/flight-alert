import { TERMINAL_STATUSES, type NormalizedFlight } from '../domain/model.ts';

/**
 * Adaptive polling cadence. Returns the seconds until the next poll given how far the
 * flight is from scheduled departure, tightening as departure approaches and stopping once
 * the flight reaches a terminal state. Pure and deterministic — `nowMs` is injected.
 */
export function nextPollDelaySeconds(flight: NormalizedFlight, nowMs: number): number | null {
  if (TERMINAL_STATUSES.has(flight.status)) return null; // stop polling

  const departureMs = Date.parse(
    flight.departure.estimatedUtc ?? flight.departure.scheduledUtc,
  );
  const minutesToDeparture = (departureMs - nowMs) / 60_000;

  if (flight.status === 'active') return 12 * 60; // en route: every 12 min
  if (minutesToDeparture > 24 * 60) return 6 * 60 * 60; // >24h out: every 6h
  if (minutesToDeparture > 3 * 60) return 60 * 60; // 24h–3h: hourly
  if (minutesToDeparture > -3 * 60) return 7 * 60; // ±3h of departure: every 7 min
  return 15 * 60; // past the window but not terminal yet: every 15 min
}
