import {
  flightInstanceId,
  type FlightRef,
  type FlightSearchQuery,
  type NormalizedFlight,
} from '../../../domain/model.ts';
import type {
  FlightDataProvider,
  ProviderCapabilities,
} from '../FlightDataProvider.ts';
import {
  DEFAULT_SCENARIOS,
  expandScenario,
  type MockScenario,
} from './scenarios.ts';

/**
 * Deterministic, in-memory provider used until the real vendor is selected. Each flight
 * has a scripted timeline of snapshots; `fetch` walks one step further each call, so a
 * poller sees the flight evolve exactly as scripted with no wall-clock dependency. This
 * is what lets the entire pipeline (poller → alert engine → dedupe) be built and tested
 * before any provider credentials exist.
 */
export class MockProvider implements FlightDataProvider {
  readonly name = 'mock';
  readonly capabilities: ProviderCapabilities = {
    hasGate: true,
    hasTerminal: true,
    hasWebhooks: false,
    freshnessSeconds: 60,
  };

  /** flightId -> ordered snapshots. */
  private readonly timelines = new Map<string, NormalizedFlight[]>();
  /** flightId -> current step cursor (advances on each fetch, clamped at the end). */
  private readonly cursors = new Map<string, number>();

  constructor(scenarios: MockScenario[] = DEFAULT_SCENARIOS) {
    for (const scenario of scenarios) {
      const snapshots = expandScenario(scenario);
      if (snapshots.length === 0) continue;
      this.timelines.set(snapshots[0]!.id, snapshots);
      this.cursors.set(snapshots[0]!.id, 0);
    }
  }

  async search(query: FlightSearchQuery): Promise<NormalizedFlight[]> {
    const results: NormalizedFlight[] = [];
    for (const snapshots of this.timelines.values()) {
      const first = snapshots[0]!;
      const matchesNumber =
        query.flightNumber !== undefined &&
        first.flightIata.toUpperCase() === query.flightNumber.toUpperCase();
      const matchesRoute =
        query.from !== undefined &&
        query.to !== undefined &&
        first.departure.airportIata.toUpperCase() === query.from.toUpperCase() &&
        first.arrival.airportIata.toUpperCase() === query.to.toUpperCase();
      // Match the traveller's LOCAL departure date, not the UTC calendar day (finding 9).
      const matchesDate = first.departure.scheduledLocalDate === query.date;
      if ((matchesNumber || matchesRoute) && matchesDate) {
        results.push(first);
      }
    }
    return results;
  }

  async fetch(ref: FlightRef): Promise<NormalizedFlight | null> {
    const id = this.resolveId(ref);
    if (id === null) return null;
    const snapshots = this.timelines.get(id);
    if (snapshots === undefined) return null;

    const cursor = this.cursors.get(id) ?? 0;
    const snapshot = snapshots[Math.min(cursor, snapshots.length - 1)]!;
    // Advance toward the end of the scripted timeline, clamped.
    this.cursors.set(id, Math.min(cursor + 1, snapshots.length - 1));
    return snapshot;
  }

  /** Reset a flight's cursor — useful for repeatable tests. */
  reset(id: string): void {
    this.cursors.set(id, 0);
  }

  private resolveId(ref: FlightRef): string | null {
    if (ref.providerRef !== undefined) {
      for (const snapshots of this.timelines.values()) {
        if (snapshots[0]!.providerRef === ref.providerRef) return snapshots[0]!.id;
      }
      return null;
    }
    if (ref.flightNumber !== undefined && ref.departureAirport !== undefined) {
      return flightInstanceId(ref.flightNumber, ref.departureAirport, ref.date);
    }
    return null;
  }
}
