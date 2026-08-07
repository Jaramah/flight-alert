import type { AlertType } from './types.ts';

/**
 * Build a dedupe key for ONE occurrence of a transition.
 *
 * `salientValue` describes the change (e.g. `A10>A15`, the delay bucket, `cancelled`).
 * `observationVersion` is the backend-assigned DURABLE monotonic version of the accepted
 * snapshot (strictly increasing, persisted under the flight row lock). Including it means:
 *   - `A10 → A15 → A10` produces three DISTINCT keys → all three notify (finding 2);
 *   - re-processing or a delivery retry of the SAME occurrence reuses the SAME key → dedupe.
 * Unlike a raw provider timestamp, the version is unique even across equal-timestamp
 * snapshots and never regresses (finding 3).
 */
export function dedupeKey(
  flightId: string,
  type: AlertType,
  salientValue: string | number,
  observationVersion: number,
): string {
  return `${flightId}|${type}|${String(salientValue)}|v${observationVersion}`;
}

/**
 * In-memory dedupe store. Mirrors the DB UNIQUE constraint for unit tests and single-node
 * dev. Production uses the `alerts` table's unique index as the real gate.
 */
export class InMemoryDedupeStore {
  private readonly seen = new Set<string>();

  /** Returns true if this key was newly claimed (send it); false if already seen (skip). */
  claim(key: string): boolean {
    if (this.seen.has(key)) return false;
    this.seen.add(key);
    return true;
  }

  has(key: string): boolean {
    return this.seen.has(key);
  }
}
