import type { AlertType } from './types.ts';

/**
 * Build a dedupe key for ONE occurrence of a transition.
 *
 * `salientValue` describes the change (e.g. `A10>A15`, the delay bucket, `cancelled`).
 * `occurrenceToken` is the accepted-observation token — the snapshot's `sourceUpdatedAt` —
 * which is strictly increasing across accepted snapshots. Including it means:
 *   - `A10 → A15 → A10` produces three DISTINCT keys → all three notify (finding 2);
 *   - re-processing or a delivery retry of the SAME occurrence reuses the SAME key → dedupe.
 */
export function dedupeKey(
  flightId: string,
  type: AlertType,
  salientValue: string | number,
  occurrenceToken: string,
): string {
  return `${flightId}|${type}|${String(salientValue)}|${occurrenceToken}`;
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
