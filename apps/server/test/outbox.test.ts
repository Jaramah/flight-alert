import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  InMemoryOutbox,
  classifyPushOutcome,
  backoffMs,
} from '../src/domain/alerts/outbox.ts';
import { processOutboxOnce } from '../src/polling/scheduler.ts';
import type { PushResult, PushSender, PushTarget } from '../src/push/apns.ts';
import type { AlertEvent } from '../src/domain/alerts/types.ts';

function alert(dedupeKey: string): AlertEvent {
  return {
    flightId: 'BA286:SFO:2026-08-28',
    type: 'GATE_CHANGE',
    dedupeKey,
    title: 't',
    body: 'b',
    data: {},
  };
}

/** A sender whose per-attempt status is scripted, so we can drive retry/terminal paths. */
class ScriptedSender implements PushSender {
  calls = 0;
  private readonly statuses: number[];
  constructor(statuses: number[]) {
    this.statuses = statuses;
  }
  async send(_t: PushTarget, _a: AlertEvent): Promise<PushResult> {
    const status = this.statuses[Math.min(this.calls, this.statuses.length - 1)]!;
    this.calls += 1;
    if (status === 0) throw new Error('network');
    return { ok: status === 200, status };
  }
}

const target = (): PushTarget => ({ token: 'tok', environment: 'production' });

test('classifyPushOutcome maps statuses correctly', () => {
  assert.equal(classifyPushOutcome(200), 'delivered');
  assert.equal(classifyPushOutcome(410), 'prune');
  assert.equal(classifyPushOutcome(429), 'retryable');
  assert.equal(classifyPushOutcome(503), 'retryable');
  assert.equal(classifyPushOutcome(0), 'retryable');
  assert.equal(classifyPushOutcome(400), 'terminal');
  assert.equal(classifyPushOutcome(403), 'terminal');
});

test('backoff grows exponentially and is capped', () => {
  assert.equal(backoffMs(1), 30_000);
  assert.equal(backoffMs(2), 60_000);
  assert.equal(backoffMs(3), 120_000);
  assert.equal(backoffMs(100), 3_600_000);
});

test('enqueue is idempotent per dedupe key', () => {
  const outbox = new InMemoryOutbox();
  const a = outbox.enqueue({ alert: alert('k1'), subscriptionId: 's', deviceId: 'd', now: 0 });
  const b = outbox.enqueue({ alert: alert('k1'), subscriptionId: 's', deviceId: 'd', now: 0 });
  assert.equal(a.created, true);
  assert.equal(b.created, false);
  assert.equal(outbox.all().length, 1);
});

test('a transient failure retries with backoff, then delivers — no alert lost (finding 1)', async () => {
  const outbox = new InMemoryOutbox();
  const sender = new ScriptedSender([500, 0, 200]); // fail, network-fail, succeed
  outbox.enqueue({ alert: alert('k1'), subscriptionId: 's', deviceId: 'd', now: 0 });

  // Attempt 1 at t=0 → retryable, scheduled for +30s.
  let s = await processOutboxOnce(outbox, sender, target, 0);
  assert.equal(s.retried, 1);
  assert.equal(outbox.get('ob_1')!.status, 'pending');

  // Not yet due at t=1s → nothing claimed.
  s = await processOutboxOnce(outbox, sender, target, 1_000);
  assert.equal(s.delivered + s.retried + s.failed, 0);

  // Due at +30s → retryable again (+60s).
  s = await processOutboxOnce(outbox, sender, target, 30_000);
  assert.equal(s.retried, 1);

  // Due at +90s → delivered.
  s = await processOutboxOnce(outbox, sender, target, 90_000);
  assert.equal(s.delivered, 1);
  assert.equal(outbox.get('ob_1')!.status, 'delivered');
});

test('a 410 marks the record failed and flags the device for pruning', async () => {
  const outbox = new InMemoryOutbox();
  const sender = new ScriptedSender([410]);
  outbox.enqueue({ alert: alert('k1'), subscriptionId: 's', deviceId: 'dev_dead', now: 0 });
  const s = await processOutboxOnce(outbox, sender, target, 0);
  assert.deepEqual(s.prune, ['dev_dead']);
  assert.equal(outbox.get('ob_1')!.status, 'failed');
});

test('a terminal error does not retry', async () => {
  const outbox = new InMemoryOutbox();
  const sender = new ScriptedSender([400]);
  outbox.enqueue({ alert: alert('k1'), subscriptionId: 's', deviceId: 'd', now: 0 });
  await processOutboxOnce(outbox, sender, target, 0);
  assert.equal(outbox.get('ob_1')!.status, 'failed');
  assert.equal(sender.calls, 1);
});

test('retries stop after maxAttempts', async () => {
  const outbox = new InMemoryOutbox();
  const sender = new ScriptedSender([500]);
  outbox.enqueue({ alert: alert('k1'), subscriptionId: 's', deviceId: 'd', now: 0, maxAttempts: 2 });
  await processOutboxOnce(outbox, sender, target, 0);
  assert.equal(outbox.get('ob_1')!.status, 'pending');
  await processOutboxOnce(outbox, sender, target, backoffMs(1));
  assert.equal(outbox.get('ob_1')!.status, 'failed', 'exhausted after maxAttempts');
});

test('claimDue leases records so a concurrent claim cannot double-send', () => {
  const outbox = new InMemoryOutbox();
  outbox.enqueue({ alert: alert('k1'), subscriptionId: 's', deviceId: 'd', now: 0 });
  const firstWorker = outbox.claimDue(0, { workerId: 'w1', leaseMs: 30_000 });
  const secondWorker = outbox.claimDue(0, { workerId: 'w2', leaseMs: 30_000 });
  assert.equal(firstWorker.length, 1);
  assert.equal(secondWorker.length, 0, 'second concurrent claim gets nothing while lease holds');
  assert.equal(firstWorker[0]!.workerId, 'w1');
});

test('an expired lease is reclaimable (crash-after-claim recovery, finding 1)', () => {
  const outbox = new InMemoryOutbox();
  outbox.enqueue({ alert: alert('k1'), subscriptionId: 's', deviceId: 'd', now: 0 });
  // w1 claims but "dies" (never records a result). Lease is 30s.
  const w1 = outbox.claimDue(0, { workerId: 'w1', leaseMs: 30_000 });
  assert.equal(w1.length, 1);
  // Before the lease expires, nobody else can take it.
  assert.equal(outbox.claimDue(10_000, { workerId: 'w2' }).length, 0);
  // After the lease expires, w2 reclaims it — the alert is not stuck forever.
  const w2 = outbox.claimDue(31_000, { workerId: 'w2', leaseMs: 30_000 });
  assert.equal(w2.length, 1);
  assert.equal(w2[0]!.workerId, 'w2');
  assert.equal(w2[0]!.attempts, 2, 'reclaim counts as another attempt');
});
