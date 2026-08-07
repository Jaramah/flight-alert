import type {
  FlightRef,
  FlightSearchQuery,
  NormalizedFlight,
} from '../../domain/model.ts';

/** What a given provider can supply — lets the engine/UI degrade gracefully per vendor. */
export interface ProviderCapabilities {
  hasGate: boolean;
  hasTerminal: boolean;
  hasWebhooks: boolean;
  /** Typical data freshness in seconds (used to tune polling cadence). */
  freshnessSeconds: number;
}

/**
 * The single seam between this backend and any flight-data vendor. Adapters return
 * already-normalized objects, so the alert engine, API, and persistence never see a
 * vendor-specific shape. Swapping vendors means adding one implementation of this
 * interface — the rest of the system is untouched.
 */
export interface FlightDataProvider {
  readonly name: string;
  readonly capabilities: ProviderCapabilities;

  /** Find candidate flights for a search query. Returns [] when none match. */
  search(query: FlightSearchQuery): Promise<NormalizedFlight[]>;

  /** Re-fetch the current state of a known flight. Returns null if not found. */
  fetch(ref: FlightRef): Promise<NormalizedFlight | null>;
}
