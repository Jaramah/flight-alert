-- Flight-alert schema, v1 (MVP vertical slice).
-- Apply with any migration runner or: psql "$DATABASE_URL" -f 001_init.sql

CREATE TABLE IF NOT EXISTS devices (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Bearer credential: only the SHA-256 hash is stored; the raw token is shown to the
  -- client once at registration/rotation. The APNs token is NOT an auth credential.
  auth_token_hash TEXT NOT NULL,
  apns_token      TEXT NOT NULL,
  environment     TEXT NOT NULL DEFAULT 'sandbox',   -- sandbox | production (APNs routing)
  token_updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  revoked_at      TIMESTAMPTZ,                        -- non-null => credential revoked
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT devices_env_chk CHECK (environment IN ('sandbox', 'production')),
  CONSTRAINT devices_auth_hash_uniq UNIQUE (auth_token_hash),
  -- APNs tokens are unique per environment (the same token string can differ across envs).
  CONSTRAINT devices_apns_env_uniq UNIQUE (apns_token, environment)
);

-- One row per real-world flight instance (flight number + local date + departure airport).
CREATE TABLE IF NOT EXISTS flights (
  id                            TEXT PRIMARY KEY,        -- flightInstanceId()
  flight_iata                   TEXT NOT NULL,
  flight_local_date             DATE NOT NULL,           -- local departure date (not UTC)
  dep_airport                   TEXT NOT NULL,
  dep_timezone                  TEXT NOT NULL,
  provider                      TEXT NOT NULL,
  provider_ref                  TEXT,
  next_poll_at                  TIMESTAMPTZ NOT NULL DEFAULT now(),
  terminal_at                   TIMESTAMPTZ,             -- set when flight reaches terminal state
  -- Poll claim fencing: a poller stamps its id + a unique token when it claims a flight, and
  -- pushes next_poll_at forward (the lease). Observation/schedule writes are fenced on
  -- (poll_worker_id, poll_claim_token) so a stale poller cannot overwrite a reclaimer's work.
  poll_worker_id                TEXT,
  poll_claim_token              TEXT,
  poll_fail_count               INTEGER NOT NULL DEFAULT 0,
  -- Ordering watermark (domain/alerts/types.ts): instant + provider sequence give a total
  -- order; observation_version is the backend-assigned durable monotonic occurrence id.
  last_applied_source_updated_at TIMESTAMPTZ,
  last_applied_source_sequence  BIGINT,
  observation_version           BIGINT NOT NULL DEFAULT 0,
  last_notified_delay_minutes   INTEGER,
  last_notified_gate            TEXT,
  last_notified_terminal        TEXT,
  cancellation_notified         BOOLEAN NOT NULL DEFAULT FALSE,
  created_at                    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS flights_due_poll_idx
  ON flights (next_poll_at)
  WHERE terminal_at IS NULL;

-- Append-only observation log — enables diffing and out-of-order detection.
CREATE TABLE IF NOT EXISTS flight_states (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  flight_id          TEXT NOT NULL REFERENCES flights (id) ON DELETE CASCADE,
  snapshot           JSONB NOT NULL,     -- NormalizedFlight
  source_updated_at  TIMESTAMPTZ NOT NULL,
  source_sequence    BIGINT,             -- provider sequence/event id when available
  observation_version BIGINT NOT NULL,   -- durable version assigned on accept
  observed_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT flight_states_version_uniq UNIQUE (flight_id, observation_version)
);

CREATE INDEX IF NOT EXISTS flight_states_flight_idx
  ON flight_states (flight_id, observation_version DESC);

CREATE TABLE IF NOT EXISTS subscriptions (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  device_id  UUID NOT NULL REFERENCES devices (id) ON DELETE CASCADE,
  flight_id  TEXT NOT NULL REFERENCES flights (id) ON DELETE CASCADE,
  active     BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT subscriptions_device_flight_uniq UNIQUE (device_id, flight_id)
);

CREATE INDEX IF NOT EXISTS subscriptions_flight_idx ON subscriptions (flight_id) WHERE active;

-- Alert OUTBOX. The UNIQUE(dedupe_key) enforces one row per logical transition occurrence;
-- delivery is a separate, RETRIED lifecycle so a crash/timeout/transient APNs error never
-- loses an alert (finding 1). `dedupe_key` embeds the accepted-observation token, so a
-- recurring change (gate A10 -> A15 -> A10) yields distinct keys and each notifies (finding 2).
CREATE TABLE IF NOT EXISTS alerts (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  flight_id       TEXT NOT NULL REFERENCES flights (id) ON DELETE CASCADE,
  subscription_id UUID NOT NULL REFERENCES subscriptions (id) ON DELETE CASCADE,
  type            TEXT NOT NULL,
  dedupe_key      TEXT NOT NULL,
  payload         JSONB NOT NULL,
  status          TEXT NOT NULL DEFAULT 'pending',   -- pending | delivering | delivered | failed
  attempts        INTEGER NOT NULL DEFAULT 0,
  max_attempts    INTEGER NOT NULL DEFAULT 6,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- Lease-based claim: a delivering row past its lease_expires_at was abandoned (worker
  -- died after claiming) and is reclaimable — no alert is stuck forever (finding: crash-after-claim).
  -- claim_token fences result writes: recordResult only wins with a compare-and-set on
  -- (id, status='delivering', worker_id, claim_token), so a stale worker whose lease was
  -- reclaimed cannot overwrite the reclaiming worker's outcome.
  worker_id       TEXT,
  claim_token     TEXT,
  claimed_at      TIMESTAMPTZ,
  lease_expires_at TIMESTAMPTZ,
  last_error      TEXT,
  delivered_at    TIMESTAMPTZ,
  apns_status     INTEGER,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT alerts_type_chk CHECK (type IN ('DELAY','CANCELLATION','GATE_CHANGE','TERMINAL_CHANGE')),
  CONSTRAINT alerts_status_chk CHECK (status IN ('pending','delivering','delivered','failed')),
  CONSTRAINT alerts_dedupe_uniq UNIQUE (subscription_id, dedupe_key)
);

-- Delivery-worker claim index: a row is claimable if pending & due, OR delivering with an
-- expired lease (reclaim). Partial index over the not-yet-terminal states.
CREATE INDEX IF NOT EXISTS alerts_claimable_idx
  ON alerts (next_attempt_at)
  WHERE status IN ('pending', 'delivering');

-- Single-use, short-lived challenges for attestation-gated bearer recovery. Consumed
-- atomically (DELETE ... RETURNING) so a replayed or concurrent recovery cannot reuse one.
CREATE TABLE IF NOT EXISTS recovery_challenges (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  challenge   TEXT NOT NULL UNIQUE,
  apns_token  TEXT NOT NULL,
  environment TEXT NOT NULL,
  expires_at  TIMESTAMPTZ NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Audit trail for recovery attempts (success and failure), for abuse investigation.
CREATE TABLE IF NOT EXISTS recovery_events (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  device_id   UUID REFERENCES devices (id) ON DELETE SET NULL,
  apns_token  TEXT NOT NULL,
  environment TEXT NOT NULL,
  outcome     TEXT NOT NULL,   -- issued_challenge | recovered | rejected
  reason      TEXT,
  client_ip   TEXT,
  at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS recovery_events_token_idx ON recovery_events (apns_token, at DESC);
