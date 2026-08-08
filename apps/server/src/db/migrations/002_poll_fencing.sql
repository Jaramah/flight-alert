-- 002: Poll-claim fencing. Additive and IDEMPOTENT — safe to apply to an existing database
-- created from 001 that predates these columns, and a no-op if already present.
--
-- A poller stamps its worker id + a unique claim token and a lease when it claims a flight to
-- poll. Every completion/failure write is fenced on (poll_worker_id, poll_claim_token) AND an
-- unexpired lease, so a stale poller cannot overwrite a reclaiming worker's schedule/state, and
-- a worker that finishes after its lease expired writes nothing even if nobody has reclaimed yet.

ALTER TABLE flights ADD COLUMN IF NOT EXISTS poll_worker_id        TEXT;
ALTER TABLE flights ADD COLUMN IF NOT EXISTS poll_claim_token      TEXT;
ALTER TABLE flights ADD COLUMN IF NOT EXISTS poll_lease_expires_at TIMESTAMPTZ;
ALTER TABLE flights ADD COLUMN IF NOT EXISTS poll_fail_count       INTEGER NOT NULL DEFAULT 0;
