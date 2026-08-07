# Flight-Alert App — Build-Ready Architecture (28 Aug TestFlight Vertical Slice)

Owner: Hades (Coder) · Delegated by Hercules · Target: internal TestFlight 2026-08-28
Live Activities deferred to 2026-09-11 (out of this slice).

## 1. Shape of the system

Two deployables: a **thin SwiftUI iOS app** and a **server-side backend**. The backend
owns all flight-data integration, polling, alert computation, and APNs. The phone never
talks to the flight-data vendor and never holds the vendor key.

Why server-side (non-negotiable for this product):
- Push alerts must fire when the app is backgrounded or killed — only a server that polls
  continuously can send APNs.
- The vendor API key and APNs `.p8` key must never ship in the client binary.
- One poll per flight-instance serves all subscribers; on-device polling can't.

## 2. Components

### iOS (SwiftUI, MVVM)
- `Search` (search/add by flight number + date, or route + date)
- `Upcoming` (tracked-flight list)
- `Detail` (current state + recent history)
- `Core/Networking` — APIClient → **our backend only**
- `Core/Push` — APNs registration, device-token upload
- `Core/Persistence` — lightweight SwiftData cache (backend is source of truth; cache is
  for offline display)

### Backend (single service; recommend TypeScript + Fastify + Postgres; Go acceptable)
- **API layer** (REST, `/v1`)
- **Provider Adapter** (interface + one concrete impl; vendor isolated here)
- **Normalizer** (vendor payload → `NormalizedFlight`; adapter returns already-normalized
  objects so nothing downstream is vendor-aware)
- **Poller/Scheduler** (adaptive cadence per tracked flight)
- **Alert Engine** (diff prev vs new snapshot → transitions → dedupe → enqueue push)
- **APNs Sender** (token-based JWT auth over HTTP/2, handles 410 token pruning)
- **Datastore** (Postgres)

## 3. Provider adapter (keeps the vendor abstract — Ares's pick slots in unchanged)

```ts
interface FlightDataProvider {
  readonly name: string;
  readonly capabilities: ProviderCapabilities; // hasGate, hasTerminal, hasWebhooks, freshnessSeconds
  search(q: FlightSearchQuery): Promise<NormalizedFlight[]>;
  fetch(ref: FlightRef): Promise<NormalizedFlight | null>;
}
```

The interface returns `NormalizedFlight`, so the Alert Engine is vendor-agnostic. Ship a
deterministic **mock adapter** now; swap the real one in when Ares decides (10 Aug) —
only the concrete adapter + status-vocab mapping change, engine untouched.

## 4. Normalized flight model

```
NormalizedFlight {
  id            // our stable id: hash(flightIata, schedDepDate, depAirport)
  provider, providerRef        // vendor id, for reconciliation
  flightIata, flightIcao?, airlineIata
  status                       // scheduled|active|landed|cancelled|diverted|unknown
  departure: Endpoint, arrival: Endpoint
  sourceUpdatedAt              // vendor's own updated-at → out-of-order guard
  observedAt                   // when WE fetched it
}
Endpoint { airportIata, terminal?, gate?, scheduledUtc, estimatedUtc?, actualUtc?, delayMinutes? }
```

## 5. Postgres schema

- `devices(id, apns_token, token_updated_at, app_env, last_seen_at)`
- `flights(id, flight_iata, flight_date, dep_airport, provider, provider_ref,
   next_poll_at, terminal_at, last_applied_source_updated_at)` — one row per flight-instance
- `flight_states(id, flight_id, snapshot JSONB, source_updated_at, observed_at)` — append-only observation log (enables diffing + out-of-order)
- `subscriptions(id, device_id, flight_id, active, created_at)` — who tracks what
- `alerts(id, flight_id, subscription_id, type, dedupe_key, payload JSONB, created_at,
   delivered_at, apns_status)` — **UNIQUE(flight_id, subscription_id, dedupe_key)** = dedupe
- `poll_log` (optional, ops)

## 6. Alert state machine

Lifecycle: `SCHEDULED → ACTIVE(departed) → LANDED`, terminal branches `CANCELLED`,
`DIVERTED`. Polling stops on terminal state (+ short grace).

Transitions are computed by diffing the last **applied** snapshot against each new applied
snapshot. Four MVP alert types:

| Type | Fires when | Remembered state |
|------|-----------|------------------|
| **DELAY** | delayMinutes crosses a new step bucket (≥15 min) vs last notified | last-notified delay bucket |
| **CANCELLATION** | status → cancelled (one-shot, terminal). **Precedence:** a cancelled snapshot emits ONLY this alert; simultaneous gate/terminal/delay changes are absorbed | cancellationNotified flag |
| **GATE_CHANGE** | departure.gate changes from a known non-null value to a different one (first assignment is silent) | prev→new gate + occurrence token |
| **TERMINAL_CHANGE** | departure.terminal changes similarly | prev→new terminal + occurrence token |

Calm-by-default: notify on *meaningful change*, never every poll.

### Stale / out-of-order protection
Persist `last_applied_source_updated_at` (watermark) and `last_applied_content_hash` per
flight. Compare **parsed instants**, not raw strings, so equivalent timestamps that differ
textually (offsets, fractional seconds, `Z` vs `+00:00`) order correctly. Reject a snapshot
older than the watermark. A snapshot with the **same** instant as the watermark is rejected
only if its content hash is unchanged; changed content at an equal timestamp is still
applied (tie-breaker) so a coarse vendor clock cannot discard a real change. This stops a
stale cached response from "un-delaying" a flight and firing a spurious recovery.

### Occurrence-based dedupe
`dedupe_key = flight|type|salient|occurrence_token`, where the occurrence token is the
accepted snapshot's `sourceUpdatedAt` (strictly increasing across accepted snapshots). So a
recurring change (gate `A10 → A15 → A10`) yields **distinct** keys and each notifies, while
re-derivation/retry of the same occurrence reuses the key and dedupes.

### Reliable delivery (transactional outbox)
Alerts are written to an **outbox** (`alerts` table) with a delivery lifecycle
`pending → delivering → delivered | failed`, `attempts`, and `next_attempt_at`. Enqueue is
idempotent on `dedupe_key`. A delivery worker claims due rows (`FOR UPDATE SKIP LOCKED`),
sends via APNs, then classifies the result: **200** → delivered; **429/5xx/network** →
retryable (return to `pending` with exponential backoff, capped, up to `max_attempts`);
**410** → mark failed and prune the device token; other 4xx → terminal. A crash, timeout, or
transient error therefore never loses an alert — the antithesis of insert-before-send.

## 7. Adaptive polling
- >24h out: every 6h · 24h–3h: hourly · 3h–arrival window: every 5–10 min · en route:
  every 10–15 min · post-landing/cancel: stop (+ grace).
- Worker: `SELECT flights WHERE next_poll_at <= now AND terminal_at IS NULL` → poll →
  write snapshot → run engine → set `next_poll_at`.
- One poll per flight-instance; alerts fan out per subscription. Provider protection:
  concurrency cap, exponential backoff, circuit breaker on vendor errors.

## 8. API (`/v1`, `Authorization: Bearer <device-token>`)
Device auth: `POST /v1/devices` returns a **high-entropy bearer secret** shown to the client
once; the server stores only its SHA-256 hash and supports rotation + revocation. The APNs
token and device UUID are never used as credentials. Each device also records its APNs
**environment** (sandbox for dev, production for TestFlight/App Store), used to route pushes
to the correct APNs host. If APNs is not fully configured the server fails to start unless
`APNS_ALLOW_NOOP=1` is set for dev/test.

- `POST /v1/devices` — register/update APNs token + environment → returns device bearer token
- `GET  /v1/flights/search?flightNumber=&date=` (and/or `?from=&to=&date=`) — normalized candidates, no tracking
- `POST /v1/subscriptions` — start tracking (creates flight row if new)
- `GET  /v1/subscriptions` — upcoming list (current normalized state each)
- `GET  /v1/subscriptions/{id}` — detail + recent history
- `DELETE /v1/subscriptions/{id}` — stop tracking
- `GET  /v1/health`

## 9. Repo layout (monorepo)
```
flightalert/
  apps/ios/FlightAlert/{App,Features/{Search,Upcoming,Detail},Core/{Networking,Push,Models,Persistence}}
  apps/server/src/{api, adapters/provider/{FlightDataProvider.ts,<vendor>/,mock/},
                   domain/{model.ts,alerts/}, polling/, push/, db/, config/}
  infra/{docker,migrations}
  docs/ARCHITECTURE.md
```

## 10. Fastest safe implementation sequence
- **P0 (D0–1):** scaffold, Postgres migrations, **deterministic mock adapter**, Fastify skeleton + health. Unblocks iOS without waiting on Ares (10 Aug).
- **P1 (D1–3):** device registration + APNs end-to-end on mock — *prove the push pipe first* (riskiest integration): register token → force test push → phone receives.
- **P2 (D3–5):** subscriptions CRUD + upcoming/detail endpoints (mock); iOS Search/Upcoming/Detail wired.
- **P3 (D5–8):** poller + alert engine + dedupe + stale/out-of-order, validated against the mock's scripted delay→gate→terminal→cancel timeline. Correctness lives here.
- **P4 (D8–10):** swap in real provider adapter once Ares decides. Only adapter + mapping change.
- **P5 (D10–20):** hardening — rate limits/backoff, APNs 410 pruning, tz/overnight/codeshare edge cases, real-flight soak.
- **P6 (D20–27):** TestFlight build, signing, internal distribution, dogfood; buffer to 28 Aug.

**Critical path:** APNs auth key + provider decision (10 Aug). The mock adapter is what
keeps 28 Aug credible independently of the provider decision — build everything against it first.

**Complexity:** alert diff is O(1) per poll per flight; poll load O(active flights / cadence);
dedupe is one indexed upsert; storage is one appended snapshot per poll (roll up/prune
after terminal).
