import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MockProvider } from '../src/adapters/provider/mock/MockProvider.ts';
import { InMemoryOutbox } from '../src/domain/alerts/outbox.ts';
import {
  pollFlightOnce,
  fanOutAlerts,
  processOutboxOnce,
  initialAlertState,
  type SubscriberRef,
} from '../src/polling/scheduler.ts';
import { NoopPushSender, type PushTarget } from '../src/push/apns.ts';
import type { FlightAlertState } from '../src/domain/alerts/types.ts';
import type { FlightRef } from '../src/domain/model.ts';

const REF: FlightRef = { flightNumber: 'BA286', departureAirport: 'SFO', date: '2026-08-28' };
const SUBS: SubscriberRef[] = [{ subscriptionId: 'sub_1', deviceId: 'dev_1' }];
const target = (): PushTarget => ({ token: 'tok', environment: 'sandbox' });

test('mock provider search matches on local departure date', async () => {
  const provider = new MockProvider();
  assert.equal((await provider.search({ flightNumber: 'BA286', date: '2026-08-28' })).length, 1);
  assert.equal((await provider.search({ from: 'SFO', to: 'LHR', date: '2026-08-28' })).length, 1);
  assert.equal((await provider.search({ flightNumber: 'BA286', date: '2026-08-29' })).length, 0);
});

test('end-to-end: scripted timeline delivers the four transitions in order, once each', async () => {
  const provider = new MockProvider();
  const outbox = new InMemoryOutbox();
  const sender = new NoopPushSender();
  let state: FlightAlertState = initialAlertState();
  let now = 1_000;

  for (let i = 0; i < 8; i++) {
    const result = await pollFlightOnce(provider, REF, state);
    assert.notEqual(result, null);
    state = result!.state;
    fanOutAlerts(outbox, result!.alerts, SUBS, now);
    await processOutboxOnce(outbox, sender, target, now);
    now += 10_000;
  }

  const delivered = outbox.all().filter((r) => r.status === 'delivered');
  assert.equal(delivered.length, 5, 'exactly five unique alerts delivered');
  assert.deepEqual(
    delivered.map((r) => r.alert.type),
    ['DELAY', 'GATE_CHANGE', 'TERMINAL_CHANGE', 'DELAY', 'CANCELLATION'],
  );
});

test('fetch returns null for an unknown flight', async () => {
  const provider = new MockProvider();
  const result = await pollFlightOnce(
    provider,
    { flightNumber: 'ZZ999', departureAirport: 'XXX', date: '2026-08-28' },
    initialAlertState(),
  );
  assert.equal(result, null);
});
