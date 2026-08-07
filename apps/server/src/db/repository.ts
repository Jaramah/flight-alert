import type pg from 'pg';
import { generateDeviceCredential, hashToken } from '../api/auth.ts';
import { applySnapshot } from '../domain/alerts/engine.ts';
import { backoffMs, type DeliveryOutcome } from '../domain/alerts/outbox.ts';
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

  // ---- Devices / auth -------------------------------------------------------

  /** Register (or re-register) a device; returns the one-time bearer token. */
  async registerDevice(
    apnsToken: string,
    environment: 'sandbox' | 'production',
  ): Promise<{ deviceId: string; bearerToken: string }> {
    const { token, tokenHash } = generateDeviceCredential();
    const { rows } = await this.pool.query(
      `INSERT INTO devices (auth_token_hash, apns_token, environment)
       VALUES ($1, $2, $3)
       ON CONFLICT (apns_token, environment)
       DO UPDATE SET auth_token_hash = EXCLUDED.auth_token_hash,
                     token_updated_at = now(), revoked_at = NULL
       RETURNING id`,
      [tokenHash, apnsToken, environment],
    );
    return { deviceId: rows[0].id, bearerToken: token };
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
      return { id: r.id, flightId: r.flight_id, active: r.active, createdAt: r.created_at };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async listSubscriptions(deviceId: string): Promise<SubscriptionRow[]> {
    const { rows } = await this.pool.query(
      `SELECT id, flight_id, active, created_at FROM subscriptions
       WHERE device_id = $1 AND active ORDER BY created_at DESC`,
      [deviceId],
    );
    return rows.map((r) => ({ id: r.id, flightId: r.flight_id, active: r.active, createdAt: r.created_at }));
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
      const state = stateFromRow(rows[0]);

      const result = applySnapshot(state, flight);
      if (!result.accepted) {
        await client.query('COMMIT');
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
        `SELECT id, device_id FROM subscriptions WHERE flight_id = $1 AND active`,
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

      await client.query('COMMIT');
      return { accepted: true, observationVersion: ns.observationVersion, enqueued };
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
    const { rows } = await this.pool.query(
      `UPDATE alerts a SET
         status = 'delivering',
         worker_id = $1,
         claimed_at = $2::timestamptz,
         lease_expires_at = $2::timestamptz + make_interval(secs => $3::float8 / 1000.0),
         attempts = attempts + 1
       WHERE a.id IN (
         SELECT id FROM alerts
         WHERE (status = 'pending'    AND next_attempt_at  <= $2::timestamptz)
            OR (status = 'delivering' AND lease_expires_at <= $2::timestamptz)
         ORDER BY next_attempt_at
         FOR UPDATE SKIP LOCKED
         LIMIT $4
       )
       RETURNING id, flight_id, subscription_id, type, dedupe_key, payload, attempts, max_attempts,
         (SELECT device_id FROM subscriptions s WHERE s.id = a.subscription_id) AS device_id`,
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
    }));
  }

  /** Record a delivery attempt's outcome and transition the outbox row. */
  async recordResult(
    id: string,
    outcome: DeliveryOutcome,
    opts: { now?: string; apnsStatus?: number; error?: string } = {},
  ): Promise<void> {
    const now = opts.now ?? new Date().toISOString();
    if (outcome === 'delivered') {
      await this.pool.query(
        `UPDATE alerts SET status='delivered', delivered_at=$2::timestamptz, apns_status=$3,
           worker_id=NULL, claimed_at=NULL, lease_expires_at=NULL, last_error=NULL WHERE id=$1`,
        [id, now, opts.apnsStatus ?? 200],
      );
      return;
    }
    if (outcome === 'terminal' || outcome === 'prune') {
      await this.pool.query(
        `UPDATE alerts SET status='failed', apns_status=$3, last_error=$4,
           worker_id=NULL, claimed_at=NULL, lease_expires_at=NULL WHERE id=$1`,
        [id, now, opts.apnsStatus ?? null, opts.error ?? outcome],
      );
      return;
    }
    // retryable: back off, or fail if attempts exhausted.
    const { rows } = await this.pool.query(`SELECT attempts, max_attempts FROM alerts WHERE id=$1`, [id]);
    const attempts = rows[0].attempts as number;
    const maxAttempts = rows[0].max_attempts as number;
    if (attempts >= maxAttempts) {
      await this.pool.query(
        `UPDATE alerts SET status='failed', apns_status=$3, last_error=$4,
           worker_id=NULL, claimed_at=NULL, lease_expires_at=NULL WHERE id=$1`,
        [id, now, opts.apnsStatus ?? null, opts.error ?? 'exhausted'],
      );
    } else {
      await this.pool.query(
        `UPDATE alerts SET status='pending',
           next_attempt_at = $2::timestamptz + make_interval(secs => $3::float8 / 1000.0),
           worker_id=NULL, claimed_at=NULL, lease_expires_at=NULL, apns_status=$4, last_error=$5
         WHERE id=$1`,
        [id, now, backoffMs(attempts), opts.apnsStatus ?? null, opts.error ?? 'retryable'],
      );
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
