import {
  flightInstanceId,
  type Endpoint,
  type FlightStatus,
  type NormalizedFlight,
} from '../../../domain/model.ts';

/** Partial overrides applied on top of a baseline snapshot at each timeline step. */
interface Step {
  minutesAfterBase: number; // advances observedAt & sourceUpdatedAt deterministically
  status?: FlightStatus;
  depGate?: string | null;
  depTerminal?: string | null;
  depDelayMinutes?: number | null;
  depEstimatedUtc?: string | null;
}

export interface MockScenario {
  flightNumber: string;
  date: string; // local departure date at the origin airport, YYYY-MM-DD
  fromIata: string;
  toIata: string;
  fromTz: string; // IANA tz of the origin airport
  toTz: string; // IANA tz of the destination airport
  airlineIata: string;
  baseUtc: string; // ISO-8601 UTC anchor for scheduled departure & timestamps
  steps: Step[];
}

const iso = (baseUtc: string, minutesAfter: number): string =>
  new Date(Date.parse(baseUtc) + minutesAfter * 60_000).toISOString();

/**
 * Expand a scenario into an ordered list of fully-normalized snapshots. Timestamps are
 * derived deterministically from `baseUtc` + `minutesAfterBase`, so the timeline is
 * reproducible with no wall-clock dependency.
 */
export function expandScenario(s: MockScenario): NormalizedFlight[] {
  const id = flightInstanceId(s.flightNumber, s.fromIata, s.date);
  const schedDep = `${s.date}T${s.baseUtc.slice(11)}`;

  let gate: string | null = null;
  let terminal: string | null = null;
  let status: FlightStatus = 'scheduled';
  let delay: number | null = null;
  let estimated: string | null = null;

  return s.steps.map((step, index) => {
    if (step.status !== undefined) status = step.status;
    if (step.depGate !== undefined) gate = step.depGate;
    if (step.depTerminal !== undefined) terminal = step.depTerminal;
    if (step.depDelayMinutes !== undefined) delay = step.depDelayMinutes;
    if (step.depEstimatedUtc !== undefined) estimated = step.depEstimatedUtc;

    const departure: Endpoint = {
      airportIata: s.fromIata,
      terminal,
      gate,
      scheduledUtc: schedDep,
      estimatedUtc: estimated,
      actualUtc: null,
      delayMinutes: delay,
      scheduledLocalDate: s.date,
      timezone: s.fromTz,
    };
    const arrival: Endpoint = {
      airportIata: s.toIata,
      terminal: null,
      gate: null,
      scheduledUtc: iso(schedDep, 480),
      estimatedUtc: null,
      actualUtc: null,
      delayMinutes: null,
      scheduledLocalDate: s.date,
      timezone: s.toTz,
    };

    return {
      id,
      provider: 'mock',
      providerRef: `MOCK-${id}`,
      flightIata: s.flightNumber,
      flightIcao: null,
      airlineIata: s.airlineIata,
      status,
      departure,
      arrival,
      sourceUpdatedAt: iso(s.baseUtc, step.minutesAfterBase),
      sourceSequence: index, // monotonic provider sequence for deterministic ordering
      observedAt: iso(s.baseUtc, step.minutesAfterBase),
    } satisfies NormalizedFlight;
  });
}

/**
 * Default scripted timeline used for dev and integration tests. Walks a realistic
 * sequence: on time → gate assigned → 20-min delay → gate change → terminal change →
 * 40-min delay → cancelled. Exercises all four alert transitions in order.
 */
export const DEFAULT_SCENARIOS: MockScenario[] = [
  {
    flightNumber: 'BA286',
    date: '2026-08-28',
    fromIata: 'SFO',
    toIata: 'LHR',
    fromTz: 'America/Los_Angeles',
    toTz: 'Europe/London',
    airlineIata: 'BA',
    baseUtc: '2026-08-28T18:00:00.000Z',
    steps: [
      { minutesAfterBase: 0, status: 'scheduled', depTerminal: 'I', depGate: 'A10' },
      { minutesAfterBase: 10, depDelayMinutes: 20, depEstimatedUtc: '2026-08-28T18:20:00.000Z' },
      { minutesAfterBase: 20, depGate: 'A15' },
      { minutesAfterBase: 30, depTerminal: 'G' },
      { minutesAfterBase: 40, depDelayMinutes: 40, depEstimatedUtc: '2026-08-28T18:40:00.000Z' },
      { minutesAfterBase: 50, status: 'cancelled' },
    ],
  },
];
