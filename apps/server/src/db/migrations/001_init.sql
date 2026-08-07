-- Flight-alert schema, v1 (MVP vertical slice).
-- Apply with any migration runner or: psql "$DATABASE_URL" -f 001_init.sql

CREATE TABLE IF NOT EXISTS devices (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  apns_token      TEXT NOT NULL,
  token_updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  app_env         TEXT NOT NULL DEFAULT 'sandbox',  -- sandbox | production
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT devices_apns_token_uniq UNIQUE (apns_token)
);

-- One row per real-world flight instance (flight number + date + departure airport).
CREATE TABLE IF NOT EXISTS flights (
  id                            TEXT PRIMARY KEY,        -- flightInstanceId()
  flight_iata                   TEXT NOT NULL,
  flight_date                   DATE NOT NULL,
  dep_airport                   TEXT NOT NULL,
  provider                      TEXT NOT NULL,
  provider_ref                  TEXT,
  next_poll_at                  TIMESTAMPTZ NOT NULL DEFAULT now(),
  terminal_at                   TIMESTAMPTZ,             -- set when flight reaches terminal state
  -- Alerting watermark & last-notified values (see domain/alerts/types.ts).
  last_applied_source_updated_at TIMESTAMPTZ,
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
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  flight_id         TEXT NOT NULL REFERENCES flights (id) ON DELETE CASCADE,
  snapshot          JSONB NOT NULL,     -- NormalizedFlight
  source_updated_at TIMESTAMPTZ NOT NULL,
  observed_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS flight_states_flight_idx
  ON flight_states (flight_id, source_updated_at DESC);

CREATE TABLE IF NOT EXISTS subscriptions (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  device_id  UUID NOT NULL REFERENCES devices (id) ON DELETE CASCADE,
  flight_id  TEXT NOT NULL REFERENCES flights (id) ON DELETE CASCADE,
  active     BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT subscriptions_device_flight_uniq UNIQUE (device_id, flight_id)
);

CREATE INDEX IF NOT EXISTS subscriptions_flight_idx ON subscriptions (flight_id) WHERE active;

-- Delivered-alert ledger. The UNIQUE index IS the dedupe gate: insert before sending,
-- push only if the insert wins → at-most-once per logical transition.
CREATE TABLE IF NOT EXISTS alerts (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  flight_id       TEXT NOT NULL REFERENCES flights (id) ON DELETE CASCADE,
  subscription_id UUID NOT NULL REFERENCES subscriptions (id) ON DELETE CASCADE,
  type            TEXT NOT NULL,   -- DELAY | CANCELLATION | GATE_CHANGE | TERMINAL_CHANGE
  dedupe_key      TEXT NOT NULL,
  payload         JSONB NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  delivered_at    TIMESTAMPTZ,
  apns_status     TEXT,
  CONSTRAINT alerts_dedupe_uniq UNIQUE (flight_id, subscription_id, dedupe_key)
);
