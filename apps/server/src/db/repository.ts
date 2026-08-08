import type pg from 'pg';
import { generateDeviceCredential, hashToken } from '../api/auth.ts';
import { applySnapshot } from '../domain/alerts/engine.ts';
import type { DeliveryOutcome } from '../domain/alerts/outbox.ts';
import type { FlightAlertState } from '../domain/alerts/types.ts';
import { TERMINAL_STATUSES, type NormalizedFlight } from '../domain/model.ts';

/** A device row as needed by auth. */
export interface DeviceRow {
  id: string;
  environment: 'sandbox' | 'production';
  apnsToken: string;
}

export interface SubscriptionRow {
  id: string;
  flightId: string;
  active: boolean;
  createdAt: string;
  /** Latest normalized snapshot for the flight, or null if none observed yet. */
  flight: NormalizedFlight | null;
}

/** A flight the poller has claimed to fetch this tick. */
export interface PollableFlight {
  id: string;
  flightIata: string;
  depAirport: string;
  flightLocalDate: string;
  providerRef: string | null;
  /** This poller's fencing token for the claim — pass it back to the fenced write methods. */
  claimToken: string;
}

export interface ApplyObservationResult {
  accepted: boolean;
  observationVersion: number;
  enqueued: number;
}

/** A claimed outbox row handed to the delivery worker. */
export interface ClaimedAlertRow {
  id: string;
  deviceId: string;
  dedupeKey: string;
  type: string;
  payload: unknown;
  attempts: number;
  maxAttempts: number;
  /** Owner of the claim — pass both back to recordResult to fence the write. */
  workerId: string;
  claimToken: string;
  /** Delivery target resolved from the subscription's device (for the worker's send). */
  apnsToken: string;
  environment: 'sandbox' | 'production';
  /** True if the device credential is revoked — the worker should not send. */
  deviceRevoked: boolean;
}

/**
 * Postgres data layer. All multi-row invariants run inside a single transaction with the
 * flight row locked (`SELECT ... FOR UPDATE`), and the delivery worker claims rows with
 * `FOR UPDATE SKIP LOCKED` under a lease. This is the production replacement for the
 * in-memory primitives.
 */
export class PgRepository {
  private readonly pool: pg.Pool;

  constructor(pool: pg.Pool) {
    this.pool = pool;
  }

  /**
   * Readiness probe: verify the database is reachable. Throws if the pool cannot acquire a
   * connection or run a trivial query, so `/v1/ready` can report 503 until Postgres is up.
   */
  async ping(): Promise<void> {
    await this.pool.query('SELECT 1');
  }

  // ---- Devices / auth -------------------------------------------------------

  /**
   * Register a device. A genuinely new (apns_token, environment) is created and gets a
   * one-time bearer. Re-registration of a KNOWN token does NOT rotate the existing bearer
   * (that would let an unauthenticated caller hijack an installed device); it returns
   * `created: false` with no token, and the caller must use the authenticated
   * `rotateDevice` to refresh a bearer they already hold. Concurrency-safe via
   * `ON CONFLICT DO NOTHING` — exactly one racing insert wins.
   */
  async registerDevice(
    apnsToken: string,
    environment: 'sandbox' | 'production',
  ): Promise<{ deviceId: string; bearerToken: string | null; created: boolean }> {
    const { token, tokenHash } = generateDeviceCredential();
    const inserted = await this.pool.query(
      `INSERT INTO devices (auth_token_hash, apns_token, environment)
       VALUES ($1, $2, $3)
       ON CONFLICT (apns_token, environment) DO NOTHING
       RETURNING id`,
      [tokenHash, apnsToken, environment],
    );
    if (inserted.rows.length > 0) {
      return { deviceId: inserted.rows[0].id, bearerToken: token, created: true };
    }
    const existing = await this.pool.query(
      `SELECT id FROM devices WHERE apns_token = $1 AND environment = $2`,
      [apnsToken, environment],
    );
    return { deviceId: existing.rows[0].id, bearerToken: null, created: false };
  }

  /** Resolve a bearer token to a live (non-revoked) device, or null. */
  async authenticate(bearerToken: string): Promise<DeviceRow | null> {
    const { rows } = await this.pool.query(
      `SELECT id, environment, apns_token FROM devices
       WHERE auth_token_hash = $1 AND revoked_at IS NULL`,
      [hashToken(bearerToken)],
    );
    if (rows.length === 0) return null;
    return { id: rows[0].id, environment: rows[0].environment, apnsToken: rows[0].apns_token };
  }

  /** Issue a fresh bearer for a device, invalidating the previous one. */
  async rotateDevice(deviceId: string): Promise<string> {
    const { token, tokenHash } = generateDeviceCredential();
    await this.pool.query(
      `UPDATE devices SET auth_token_hash = $2, token_updated_at = now(), revoked_at = NULL
       WHERE id = $1`,
      [deviceId, tokenHash],
    );
    return token;
  }

  /** Revoke a device's credential; subsequent authentication fails. */
  async revokeDevice(deviceId: string): Promise<void> {
    await this.pool.query(`UPDATE devices SET revoked_at = now() WHERE id = $1`, [deviceId]);
  }

  // ---- Attestation-gated recovery ------------------------------------------

  /** True if a device exists for this APNs token + environment (recovery is only for known devices). */
  async deviceExists(apnsToken: string, environment: string): Promise<boolean> {
    const { rows } = await this.pool.query(
      `SELECT 1 FROM devices WHERE apns_token = $1 AND environment = $2`,
      [apnsToken, environment],
    );
    return rows.length > 0;
  }

  /** Store a single-use recovery challenge with an expiry. */
  async createRecoveryChallenge(params: {
    challenge: string;
    apnsToken: string;
    environment: string;
    expiresAt: string;
  }): Promise<void> {
    await this.pool.query(
      `INSERT INTO recovery_challenges (challenge, apns_token, environment, expires_at)
       VALUES ($1, $2, $3, $4::timestamptz)`,
      [params.challenge, params.apnsToken, params.environment, params.expiresAt],
    );
  }

  /**
   * Atomically consume a valid challenge and rotate the matching device's credential, issuing
   * exactly one new bearer. The challenge is consumed with `DELETE ... RETURNING` so a replay
   * or a concurrent second call finds nothing to consume and is rejected. Returns the new
   * bearer, or a rejection reason. All in one transaction — old credential is revoked/replaced
   * and the new one issued together, or not at all.
   */
  async recoverWithChallenge(
    params: { challenge: string; apnsToken: string; environment: string; clientIp?: string; now?: string },
    opts: { auditWriter?: (client: pg.PoolClient, ctx: RecoveryAuditContext) => Promise<void> } = {},
  ): Promise<{ ok: true; deviceId: string; bearerToken: string } | { ok: false; reason: string }> {
    const now = params.now ?? new Date().toISOString();
    const auditWriter = opts.auditWriter ?? defaultRecoveryAuditWriter;
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // Consume the challenge (single-use, unexpired, matching the claimed token/env).
      const consumed = await client.query(
        `DELETE FROM recovery_challenges
         WHERE challenge = $1 AND apns_token = $2 AND environment = $3 AND expires_at > $4::timestamptz
         RETURNING id`,
        [params.challenge, params.apnsToken, params.environment, now],
      );
      if (consumed.rows.length === 0) {
        await client.query('ROLLBACK');
        return { ok: false, reason: 'invalid, expired, or already-used challenge' };
      }
      // Rotate the device's credential (revoke old + issue new atomically).
      const { token, tokenHash } = generateDeviceCredential();
      const updated = await client.query(
        `UPDATE devices SET auth_token_hash = $3, token_updated_at = $4::timestamptz, revoked_at = NULL
         WHERE apns_token = $1 AND environment = $2
         RETURNING id`,
        [params.apnsToken, params.environment, tokenHash, now],
      );
      if (updated.rows.length === 0) {
        await client.query('ROLLBACK');
        return { ok: false, reason: 'unknown device' };
      }
      // Write the SUCCESS audit row in the SAME transaction — challenge consumption, credential
      // rotation, and the audit either all commit or all roll back. A failed audit write must
      // not leave the old bearer invalidated with no record and no new bearer delivered.
      await auditWriter(client, {
        deviceId: updated.rows[0].id,
        apnsToken: params.apnsToken,
        environment: params.environment,
        clientIp: params.clientIp ?? null,
      });
      await client.query('COMMIT');
      return { ok: true, deviceId: updated.rows[0].id, bearerToken: token };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  /** Append a recovery audit event. */
  async logRecoveryEvent(params: {
    apnsToken: string;
    environment: string;
    outcome: 'issued_challenge' | 'recovered' | 'rejected';
    reason?: string;
    deviceId?: string;
    clientIp?: string;
  }): Promise<void> {
    await this.pool.query(
      `INSERT INTO recovery_events (device_id, apns_token, environment, outcome, reason, client_ip)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [params.deviceId ?? null, params.apnsToken, params.environment, params.outcome, params.reason ?? null, params.clientIp ?? null],
    );
  }

  /** Test/ops helper: count recovery events by outcome for a token. */
  async recoveryEventCounts(apnsToken: string): Promise<Record<string, number>> {
    const { rows } = await this.pool.query(
      `SELECT outcome, count(*)::int n FROM recovery_events WHERE apns_token = $1 GROUP BY outcome`,
      [apnsToken],
    );
    const out: Record<string, number> = {};
    for (const r of rows) out[r.outcome] = r.n;
    return out;
  }

  // ---- Subscriptions --------------------------------------------------------

  /** Ensure the flight row exists (without touching its alert state). */
  private async upsertFlight(client: pg.PoolClient, f: NormalizedFlight): Promise<void> {
    await client.query(
      `INSERT INTO flights (id, flight_iata, flight_local_date, dep_airport, dep_timezone, provider, provider_ref)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (id) DO NOTHING`,
      [
        f.id,
        f.flightIata,
        f.departure.scheduledLocalDate,
        f.departure.airportIata,
        f.departure.timezone,
        f.provider,
        f.providerRef,
      ],
    );
  }

  /** Start tracking a flight for a device (idempotent). */
  async createSubscription(deviceId: string, flight: NormalizedFlight): Promise<SubscriptionRow> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await this.upsertFlight(client, flight);
      const { rows } = await client.query(
        `INSERT INTO subscriptions (device_id, flight_id) VALUES ($1, $2)
         ON CONFLICT (device_id, flight_id) DO UPDATE SET active = TRUE
         RETURNING id, flight_id, active, created_at`,
        [deviceId, flight.id],
      );
      await client.query('COMMIT');
      const r = rows[0];
      return { id: r.id, flightId: r.flight_id, active: r.active, createdAt: r.created_at, flight: null };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async listSubscriptions(deviceId: string): Promise<SubscriptionRow[]> {
    const { rows } = await this.pool.query(
      `SELECT s.id, s.flight_id, s.active, s.created_at, fs.snapshot
       FROM subscriptions s
       LEFT JOIN LATERAL (
         SELECT snapshot FROM flight_states fs2
         WHERE fs2.flight_id = s.flight_id
         ORDER BY fs2.observation_version DESC LIMIT 1
       ) fs ON TRUE
       WHERE s.device_id = $1 AND s.active
       ORDER BY s.created_at DESC`,
      [deviceId],
    );
    return rows.map((r) => ({
      id: r.id,
      flightId: r.flight_id,
      active: r.active,
      createdAt: r.created_at,
      flight: (r.snapshot as NormalizedFlight | null) ?? null,
    }));
  }

  // ---- Polling ------------------------------------------------------------

  /**
   * Atomically claim due, non-terminal flights to poll and push their `next_poll_at` forward
   * by a short lease (so a concurrent poller skips them and a failed poll retries after the
   * lease). Uses the canonical CTE `FOR UPDATE SKIP LOCKED` dequeue.
   */
  async claimFlightsToPoll(
    workerId: string,
    now: string,
    opts: { leaseSeconds?: number; limit?: number } = {},
  ): Promise<PollableFlight[]> {
    const leaseSeconds = opts.leaseSeconds ?? 30;
    const limit = opts.limit ?? 50;
    const { rows } = await this.pool.query(
      `WITH due AS (
         SELECT id FROM flights
         WHERE terminal_at IS NULL AND next_poll_at <= $1::timestamptz
         ORDER BY next_poll_at
         FOR UPDATE SKIP LOCKED
         LIMIT $3
       )
       UPDATE flights f
         SET next_poll_at = $1::timestamptz + make_interval(secs => $2::float8),
             poll_worker_id = $4,
             poll_claim_token = gen_random_uuid()::text,
             poll_lease_expires_at = $1::timestamptz + make_interval(secs => $2::float8)
       FROM due WHERE f.id = due.id
       RETURNING f.id, f.flight_iata, f.dep_airport,
         to_char(f.flight_local_date, 'YYYY-MM-DD') AS flight_local_date, f.provider_ref, f.poll_claim_token`,
      [now, leaseSeconds, limit, workerId],
    );
    return rows.map((r) => ({
      id: r.id,
      flightIata: r.flight_iata,
      depAirport: r.dep_airport,
      flightLocalDate: r.flight_local_date,
      providerRef: r.provider_ref,
      claimToken: r.poll_claim_token,
    }));
  }

  async deactivateSubscription(deviceId: string, subscriptionId: string): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      `UPDATE subscriptions SET active = FALSE WHERE id = $1 AND device_id = $2 AND active`,
      [subscriptionId, deviceId],
    );
    return (rowCount ?? 0) > 0;
  }

  // ---- Atomic observation apply --------------------------------------------

  /**
   * Apply one snapshot atomically: lock the flight, validate ordering, assign the durable
   * observation version, append the accepted state, and enqueue subscriber alerts — all in
   * one transaction. Concurrent pollers serialize on the row lock, so neither state
   * advancement nor enqueue can interleave on stale state (findings 2, 4).
   */
  async applyObservationTx(flight: NormalizedFlight): Promise<ApplyObservationResult> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await this.upsertFlight(client, flight);
      const { rows } = await client.query(`SELECT * FROM flights WHERE id = $1 FOR UPDATE`, [flight.id]);
      const applied = await this.applyObservationLocked(client, flight, rows[0]);
      await client.query('COMMIT');
      return applied;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Core observation apply, run against an already-locked flight row. Advances ordering/version/
   * state, appends the snapshot, and enqueues subscriber alerts. Shared by the direct apply and
   * the fenced poll apply.
   */
  private async applyObservationLocked(
    client: pg.PoolClient,
    flight: NormalizedFlight,
    row: Parameters<typeof stateFromRow>[0],
  ): Promise<ApplyObservationResult> {
    const state = stateFromRow(row);
    const result = applySnapshot(state, flight);
    if (!result.accepted) {
      return { accepted: false, observationVersion: state.observationVersion, enqueued: 0 };
    }
    const ns = result.state;
    const terminalAt = TERMINAL_STATUSES.has(flight.status) ? flight.observedAt : null;

    await client.query(
      `UPDATE flights SET
         last_applied_source_updated_at = $2,
         last_applied_source_sequence   = $3,
         observation_version            = $4,
         last_notified_delay_minutes    = $5,
         last_notified_gate             = $6,
         last_notified_terminal         = $7,
         cancellation_notified          = $8,
         terminal_at                    = COALESCE($9, terminal_at)
       WHERE id = $1`,
      [
        flight.id,
        ns.lastAppliedSourceUpdatedAt,
        ns.lastAppliedSourceSequence,
        ns.observationVersion,
        ns.lastNotifiedDelayMinutes,
        ns.lastNotifiedGate,
        ns.lastNotifiedTerminal,
        ns.cancellationNotified,
        terminalAt,
      ],
    );
    await client.query(
      `INSERT INTO flight_states (flight_id, snapshot, source_updated_at, source_sequence, observation_version)
       VALUES ($1, $2, $3, $4, $5)`,
      [flight.id, JSON.stringify(flight), flight.sourceUpdatedAt, flight.sourceSequence, ns.observationVersion],
    );

    const subs = await client.query(
      `SELECT id FROM subscriptions WHERE flight_id = $1 AND active`,
      [flight.id],
    );
    let enqueued = 0;
    for (const alert of result.alerts) {
      for (const sub of subs.rows) {
        const perSubKey = `${alert.dedupeKey}|${sub.id}`;
        const ins = await client.query(
          `INSERT INTO alerts (flight_id, subscription_id, type, dedupe_key, payload)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (subscription_id, dedupe_key) DO NOTHING`,
          [flight.id, sub.id, alert.type, perSubKey, JSON.stringify(alert)],
        );
        enqueued += ins.rowCount ?? 0;
      }
    }
    return { accepted: true, observationVersion: ns.observationVersion, enqueued };
  }

  /**
   * Apply a polled observation FENCED by the poll claim: in one transaction, lock the flight,
   * verify it is still owned by (workerId, claimToken), apply the observation, schedule the next
   * poll, reset the failure counter, and release the claim. A stale poller whose lease was
   * reclaimed matches nothing and performs ZERO writes — no next_poll_at overwrite. `nextPollAt`
   * is null for a terminal observation (its terminal_at excludes it from future claims).
   */
  async applyObservationForClaim(
    flight: NormalizedFlight,
    fence: { workerId: string; claimToken: string },
    nextPollAt: string | null,
    now: string,
  ): Promise<{ won: boolean; accepted: boolean; enqueued: number }> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(`SELECT * FROM flights WHERE id = $1 FOR UPDATE`, [flight.id]);
      // Fence on worker + token AND an unexpired lease: a worker completing after its lease
      // expired writes nothing, even if nobody has reclaimed yet.
      if (!ownsLiveClaim(rows[0], fence, now)) {
        await client.query('ROLLBACK');
        return { won: false, accepted: false, enqueued: 0 };
      }
      const applied = await this.applyObservationLocked(client, flight, rows[0]);
      await client.query(
        `UPDATE flights SET
           next_poll_at = COALESCE($2::timestamptz, next_poll_at),
           poll_fail_count = 0,
           poll_worker_id = NULL, poll_claim_token = NULL, poll_lease_expires_at = NULL
         WHERE id = $1`,
        [flight.id, nextPollAt],
      );
      await client.query('COMMIT');
      return { won: true, accepted: applied.accepted, enqueued: applied.enqueued };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * A provider fetch failed for a claimed flight: FENCED, bump the failure counter and reschedule
   * with bounded exponential backoff, then release the claim. Isolated per flight; a stale poller
   * writes nothing. Returns { won, nextFailCount }.
   */
  async reschedulePollFailure(
    flightId: string,
    fence: { workerId: string; claimToken: string },
    now: string,
  ): Promise<{ won: boolean; nextFailCount: number }> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(
        `SELECT poll_worker_id, poll_claim_token, poll_lease_expires_at, poll_fail_count FROM flights WHERE id=$1 FOR UPDATE`,
        [flightId],
      );
      if (!ownsLiveClaim(rows[0], fence, now)) {
        await client.query('ROLLBACK');
        return { won: false, nextFailCount: 0 };
      }
      const next = (rows[0].poll_fail_count as number) + 1;
      await client.query(
        `UPDATE flights SET
           poll_fail_count = $2,
           next_poll_at = $3::timestamptz + make_interval(secs => LEAST(30 * power(2, $2 - 1)::float8, 3600)),
           poll_worker_id = NULL, poll_claim_token = NULL, poll_lease_expires_at = NULL
         WHERE id = $1`,
        [flightId, next, now],
      );
      await client.query('COMMIT');
      return { won: true, nextFailCount: next };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  // ---- Outbox delivery ------------------------------------------------------

  /**
   * Claim due outbox rows under a lease using `FOR UPDATE SKIP LOCKED`. Due = pending & past
   * next_attempt_at, OR delivering with an expired lease (abandoned by a dead worker →
   * reclaimed). `now` is injected so lease-expiry tests are deterministic.
   */
  async claimDue(
    workerId: string,
    opts: { now?: string; leaseMs?: number; limit?: number } = {},
  ): Promise<ClaimedAlertRow[]> {
    const now = opts.now ?? new Date().toISOString();
    const leaseMs = opts.leaseMs ?? 60_000;
    const limit = opts.limit ?? 100;

    // Reap crash-loop-exhausted rows first (only touches delivering rows past their lease
    // that already hit max_attempts — never a claimable row).
    await this.reapExhausted(now);

    // Claim due work under a fresh per-row token. The CTE form runs the locking SELECT once
    // and joins the UPDATE to it — the canonical race-free SKIP LOCKED dequeue (the
    // `id IN (SELECT … FOR UPDATE SKIP LOCKED)` form can re-scan under concurrency and drop a
    // row). Exhausted rows are excluded by attempts < max_attempts.
    const { rows } = await this.pool.query(
      `WITH due AS (
         SELECT id FROM alerts
         WHERE attempts < max_attempts
           AND ((status = 'pending'    AND next_attempt_at  <= $2::timestamptz)
             OR (status = 'delivering' AND lease_expires_at <= $2::timestamptz))
         ORDER BY next_attempt_at
         FOR UPDATE SKIP LOCKED
         LIMIT $4
       )
       UPDATE alerts a SET
         status = 'delivering',
         worker_id = $1,
         claim_token = gen_random_uuid()::text,
         claimed_at = $2::timestamptz,
         lease_expires_at = $2::timestamptz + make_interval(secs => $3::float8 / 1000.0),
         attempts = attempts + 1
       FROM due, subscriptions s, devices dev
       WHERE a.id = due.id AND s.id = a.subscription_id AND dev.id = s.device_id
       RETURNING a.id, a.flight_id, a.subscription_id, a.type, a.dedupe_key, a.payload,
         a.attempts, a.max_attempts, a.worker_id, a.claim_token,
         dev.id AS device_id, dev.apns_token, dev.environment, (dev.revoked_at IS NOT NULL) AS device_revoked`,
      [workerId, now, leaseMs, limit],
    );
    return rows.map((r) => ({
      id: r.id,
      deviceId: r.device_id,
      dedupeKey: r.dedupe_key,
      type: r.type,
      payload: r.payload,
      attempts: r.attempts,
      maxAttempts: r.max_attempts,
      apnsToken: r.apns_token,
      environment: r.environment,
      deviceRevoked: r.device_revoked,
      workerId: r.worker_id,
      claimToken: r.claim_token,
    }));
  }

  /**
   * Mark crash-loop-exhausted rows failed: a `delivering` row past its lease whose attempts
   * already reached max_attempts is never reclaimed again (enforces the cap on the crash-only
   * path that never reaches recordResult). Returns how many were reaped.
   */
  async reapExhausted(now?: string): Promise<number> {
    const ts = now ?? new Date().toISOString();
    const { rowCount } = await this.pool.query(
      `UPDATE alerts SET status='failed', last_error='exhausted (crash loop)',
         worker_id=NULL, claim_token=NULL, claimed_at=NULL, lease_expires_at=NULL
       WHERE status='delivering' AND lease_expires_at <= $1::timestamptz AND attempts >= max_attempts`,
      [ts],
    );
    return rowCount ?? 0;
  }

  /**
   * Record a delivery attempt's outcome, FENCED by the claim. The write wins only if the
   * row is still `delivering` under this worker + claim token. A stale worker whose lease
   * was reclaimed changes zero rows and cannot overwrite the reclaiming worker's outcome.
   * Returns whether the write won.
   */
  async recordResult(
    id: string,
    outcome: DeliveryOutcome,
    fence: { workerId: string; claimToken: string },
    opts: { now?: string; apnsStatus?: number; error?: string } = {},
  ): Promise<boolean> {
    const now = opts.now ?? new Date().toISOString();
    const fenceSql = `id=$1 AND status='delivering' AND worker_id=$2 AND claim_token=$3`;

    if (outcome === 'delivered') {
      const { rowCount } = await this.pool.query(
        `UPDATE alerts SET status='delivered', delivered_at=$4::timestamptz, apns_status=$5,
           worker_id=NULL, claim_token=NULL, claimed_at=NULL, lease_expires_at=NULL, last_error=NULL
         WHERE ${fenceSql}`,
        [id, fence.workerId, fence.claimToken, now, opts.apnsStatus ?? 200],
      );
      return (rowCount ?? 0) > 0;
    }
    if (outcome === 'terminal' || outcome === 'prune') {
      const { rowCount } = await this.pool.query(
        `UPDATE alerts SET status='failed', apns_status=$4, last_error=$5,
           worker_id=NULL, claim_token=NULL, claimed_at=NULL, lease_expires_at=NULL
         WHERE ${fenceSql}`,
        [id, fence.workerId, fence.claimToken, opts.apnsStatus ?? null, opts.error ?? outcome],
      );
      return (rowCount ?? 0) > 0;
    }
    // retryable: fenced single-statement CAS. attempts (already incremented at claim) decides
    // whether this becomes failed (exhausted) or pending with backoff. Backoff mirrors backoffMs.
    const { rowCount } = await this.pool.query(
      `UPDATE alerts SET
         status = CASE WHEN attempts >= max_attempts THEN 'failed' ELSE 'pending' END,
         next_attempt_at = CASE WHEN attempts < max_attempts
           THEN $4::timestamptz + make_interval(secs => LEAST(30 * power(2, attempts - 1)::float8, 3600))
           ELSE next_attempt_at END,
         worker_id=NULL, claim_token=NULL, claimed_at=NULL, lease_expires_at=NULL,
         apns_status=$5, last_error=$6
       WHERE ${fenceSql}`,
      [id, fence.workerId, fence.claimToken, now, opts.apnsStatus ?? null, opts.error ?? 'retryable'],
    );
    return (rowCount ?? 0) > 0;
  }

  /**
   * Handle an APNs 410 (Unregistered) atomically: fence-fail the alert AND, in the SAME
   * transaction, deactivate/revoke the device and its active subscriptions — but ONLY when
   * the token we sent still matches the stored one. If the token has since rotated (via
   * re-registration or recovery), the 410 refers to a stale token and the now-valid device is
   * left intact. A stale worker (lost fence) writes nothing and prunes nothing.
   * Returns { won, pruned }.
   */
  async recordPruneOutcome(
    id: string,
    fence: { workerId: string; claimToken: string },
    opts: { deviceId: string; sentToken: string; now?: string },
  ): Promise<{ won: boolean; pruned: boolean }> {
    const now = opts.now ?? new Date().toISOString();
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const failed = await client.query(
        `UPDATE alerts SET status='failed', apns_status=410, last_error='Unregistered (410)',
           worker_id=NULL, claim_token=NULL, claimed_at=NULL, lease_expires_at=NULL
         WHERE id=$1 AND status='delivering' AND worker_id=$2 AND claim_token=$3`,
        [id, fence.workerId, fence.claimToken],
      );
      if ((failed.rowCount ?? 0) === 0) {
        await client.query('COMMIT');
        return { won: false, pruned: false }; // stale worker — do not prune
      }
      // Revoke the device only if the token we sent is still the stored one.
      const dev = await client.query(
        `UPDATE devices SET revoked_at=$3::timestamptz
         WHERE id=$1 AND apns_token=$2 AND revoked_at IS NULL`,
        [opts.deviceId, opts.sentToken, now],
      );
      const pruned = (dev.rowCount ?? 0) > 0;
      if (pruned) {
        await client.query(
          `UPDATE subscriptions SET active=FALSE WHERE device_id=$1 AND active`,
          [opts.deviceId],
        );
      }
      await client.query('COMMIT');
      return { won: true, pruned };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  /** Test/ops helper: counts of outbox rows by status for a flight. */
  async alertStatusCounts(flightId: string): Promise<Record<string, number>> {
    const { rows } = await this.pool.query(
      `SELECT status, count(*)::int AS n FROM alerts WHERE flight_id=$1 GROUP BY status`,
      [flightId],
    );
    const out: Record<string, number> = {};
    for (const r of rows) out[r.status] = r.n;
    return out;
  }

  /** Test/ops helper: read the durable observation version for a flight. */
  async observationVersion(flightId: string): Promise<number> {
    const { rows } = await this.pool.query(`SELECT observation_version FROM flights WHERE id=$1`, [flightId]);
    return rows.length ? Number(rows[0].observation_version) : 0;
  }
}

/**
 * True iff the given locked flight row is still owned by this poll claim AND the lease has not
 * expired at `now`. A stale worker (token replaced by a reclaimer) OR a worker finishing after
 * its own lease expired (even with no reclaim yet) fails this check and must write nothing.
 */
function ownsLiveClaim(
  row: { poll_worker_id: string | null; poll_claim_token: string | null; poll_lease_expires_at: Date | null } | undefined,
  fence: { workerId: string; claimToken: string },
  now: string,
): boolean {
  if (row === undefined) return false;
  if (row.poll_worker_id !== fence.workerId || row.poll_claim_token !== fence.claimToken) return false;
  if (row.poll_lease_expires_at === null) return false;
  return row.poll_lease_expires_at.getTime() > Date.parse(now);
}

/** Context for the in-transaction success-audit write. */
export interface RecoveryAuditContext {
  deviceId: string;
  apnsToken: string;
  environment: string;
  clientIp: string | null;
}

/** Default success-audit writer: one `recovered` row, on the SAME client/transaction. */
async function defaultRecoveryAuditWriter(client: pg.PoolClient, ctx: RecoveryAuditContext): Promise<void> {
  await client.query(
    `INSERT INTO recovery_events (device_id, apns_token, environment, outcome, reason, client_ip)
     VALUES ($1, $2, $3, 'recovered', NULL, $4)`,
    [ctx.deviceId, ctx.apnsToken, ctx.environment, ctx.clientIp],
  );
}

/** Reconstruct the engine's FlightAlertState from a locked flights row. */
function stateFromRow(row: {
  last_applied_source_updated_at: Date | null;
  last_applied_source_sequence: string | number | null;
  observation_version: string | number;
  last_notified_delay_minutes: number | null;
  last_notified_gate: string | null;
  last_notified_terminal: string | null;
  cancellation_notified: boolean;
}): FlightAlertState {
  return {
    lastAppliedSourceUpdatedAt:
      row.last_applied_source_updated_at === null ? null : row.last_applied_source_updated_at.toISOString(),
    lastAppliedSourceSequence:
      row.last_applied_source_sequence === null ? null : Number(row.last_applied_source_sequence),
    observationVersion: Number(row.observation_version),
    lastNotifiedDelayMinutes: row.last_notified_delay_minutes,
    lastNotifiedGate: row.last_notified_gate,
    lastNotifiedTerminal: row.last_notified_terminal,
    cancellationNotified: row.cancellation_notified,
  };
}
