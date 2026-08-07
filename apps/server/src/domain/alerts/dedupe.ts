import type { AlertType } from './types.ts';

/**
 * Build a stable dedupe key for one logical alert transition.
 *
 * The salient value is what makes the transition unique: the new gate for a gate change,
 * the delay bucket for a delay, "cancelled" for a cancellation. The same real transition
 * always yields the same key (so retries/concurrent workers dedupe), while a *different*
 * subsequent change (e.g. a second gate move) yields a new key and is allowed through.
 */
export function dedupeKey(
  flightId: string,
  type: AlertType,
  salientValue: string | number,
): string {
  return `${flightId}|${type}|${String(salientValue)}`;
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
