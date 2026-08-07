import type { FlightDataProvider } from '../adapters/provider/FlightDataProvider.ts';
import { applySnapshot } from '../domain/alerts/engine.ts';
import { initialAlertState, type FlightAlertState } from '../domain/alerts/types.ts';
import type { AlertEvent } from '../domain/alerts/types.ts';
import type { FlightRef } from '../domain/model.ts';
import type { PushSender } from '../push/apns.ts';

/**
 * The unit of work the scheduler runs per due flight. Extracted as a pure-ish function so
 * it can be tested end-to-end with the mock provider and a fake push sender, before the
 * DB-backed scheduler exists.
 *
 * Fan-out (one alert → many subscribed devices) and dedupe persistence are the caller's
 * responsibility; here we compute the transitions and the advanced alert state.
 */
export async function pollFlightOnce(
  provider: FlightDataProvider,
  ref: FlightRef,
  state: FlightAlertState,
): Promise<{ state: FlightAlertState; alerts: AlertEvent[]; accepted: boolean } | null> {
  const snapshot = await provider.fetch(ref);
  if (snapshot === null) return null;

  const result = applySnapshot(state, snapshot);
  return { state: result.state, alerts: result.alerts, accepted: result.accepted };
}

/**
 * Deliver one alert to a device's APNs token. On a 410 the caller should prune the token.
 */
export async function deliverAlert(
  sender: PushSender,
  deviceToken: string,
  alert: AlertEvent,
): Promise<{ delivered: boolean; prune: boolean }> {
  const res = await sender.send(deviceToken, alert);
  return { delivered: res.ok, prune: res.status === 410 };
}

export { initialAlertState };
