# Backend Deployment Readiness

Host-agnostic operational contract for the flight-alert backend (`apps/server`). This document
describes **how to deploy**, not **where** — no host is chosen, nothing is provisioned, purchased,
or deployed here. It is written so any container/PaaS/VM host with a managed Postgres can run the
service safely. The smallest remaining **owner decisions** are listed at the end.

> Scope note: today the only flight-data provider implemented is `mock`. A production deployment
> is not *useful* until a real provider is selected and a reachable backend URL is handed back to
> the iOS app. This document makes the service **deployable**; it does not select a vendor.

---

## 1. Runtime & process contract

| Property | Value |
|---|---|
| Language/runtime | Node.js **≥ 22.6.0** (`engines` in `package.json`) — required for `--experimental-strip-types` |
| Build step | **None.** TypeScript sources run directly; no emitted JS, no bundler |
| Install | `npm ci --omit=dev` (production deps: `fastify`, `pg`) |
| Migrate (once per release) | `npm run migrate` |
| Start | `npm start` → `node --experimental-strip-types src/index.ts` |
| Listen | HTTP on `PORT` (default `8080`), bound `0.0.0.0` |
| Process model | Single long-lived process; stateless except for the shared Postgres |
| Container image | `apps/server/Dockerfile` (`node:22-slim`, runs `npm start`) — optional, portable |

### Graceful shutdown
`src/index.ts` traps `SIGINT`/`SIGTERM` and calls `ServerRuntime.stop()` **once** (idempotent):
it stops accepting connections, drains the delivery and polling worker loops to a safe point, and
closes the pg pool. `stop()` is safe to call twice (guarded flag; `pool.end()` never double-called).
Give the platform a shutdown grace period of **≥ 15s** so in-flight worker ticks finish; unfinished
polling claims are protected by lease expiry (below), so a hard kill cannot corrupt state.

### Worker lifecycle
Two background workers run **inside** the API process, started only *after* the HTTP listener is up
(resource-transactional start; a failed start rolls everything back and exits non-zero):
- **Delivery worker** — drains the transactional APNs outbox. Started **only when APNs is fully
  configured** (see §3); absent otherwise. Uses leased `FOR UPDATE SKIP LOCKED` claims with token
  fencing, bounded exponential backoff, and atomic 410 device/subscription pruning.
- **Polling worker** — claims due flights (`FOR UPDATE SKIP LOCKED` + worker id + unique claim
  token + **lease expiry**), fetches from the provider, and applies observations/alerts/schedule in
  one fenced transaction. A worker whose lease has expired performs **zero** writes even if nobody
  has reclaimed the flight.

---

## 2. Database & migrations

Postgres **16**. The service assumes a **persistent** database; do not treat it as ephemeral.

### Applying migrations (safe for persistent DBs)
Run `npm run migrate` (`scripts/migrate.ts`) as a **separate pre-deploy / release step** — *not* from
the app's start command, and *not* per-instance. Behavior:
- Applies `src/db/migrations/*.sql` in **filename order** (`001_…`, `002_…`).
- Records applied versions in a `schema_migrations(version, applied_at)` ledger, so re-running is a
  **no-op** — safe on every deploy.
- **Concurrency-safe:** the whole discovery→apply→record sequence runs under a session-level
  Postgres advisory lock, so two release jobs running `migrate` at the same time cannot double-apply
  a migration or race the ledger — the second blocks, then observes the first's result and migrates
  nothing. The lock is released on success, error, and connection teardown.
- Each migration runs in its **own transaction**: a failure rolls that migration back, aborts the
  run, and exits **non-zero** — the release pipeline halts before any new instance serves an
  unmigrated schema. Earlier migrations remain committed and correctly recorded.
- Migration files are additionally written idempotently (`CREATE TABLE IF NOT EXISTS`,
  `ADD COLUMN IF NOT EXISTS`) as defense in depth.
- Requires only `DATABASE_URL` (decoupled from APNs config).

### Startup ordering
`migrate` (release step) **→** roll out new app instances **→** old instances drain out. Because
migrations to date are **purely additive** (e.g. `002_poll_fencing.sql` only `ADD COLUMN IF NOT
EXISTS`), the **prior** app version tolerates the new columns and the **new** app version requires
them — so the correct order is *migrate first, then deploy code* (expand-migrate-contract).

### Rollback compatibility
Migrations are **forward-only** (no down-migrations by design). Roll back by **redeploying the
previous app image**; the additive schema remains backward-compatible with it, so no schema
rollback is needed. Only introduce a destructive migration (dropping/renaming a column) with an
explicit two-release expand-then-contract plan, never in the same release that stops using it.

### Backup / restore expectations
- Use the platform's **managed automated backups** (point-in-time recovery preferred) or a scheduled
  `pg_dump`. Target **daily** full backups with **≥ 7 days** retention as a starting policy.
- Restore drill: `pg_restore`/`psql` into a fresh database, then run `npm run migrate` (a no-op if
  the dump already contains `schema_migrations`, otherwise it reconciles to head).
- The delivery outbox and polling claims are **crash-safe**: after a restore, unfinished claims
  expire by lease and are retried; at-least-once delivery is preserved.

---

## 3. Secrets & environment variables

Every variable read by `src/config/config.ts`. **Secrets** must come from the platform's secret
store, never committed. Names and validation only — no values are inspected or shown here.

| Variable | Required | Default | Secret | Validation / behavior |
|---|---|---|---|---|
| `PORT` | no | `8080` | no | Integer; non-integer → startup error |
| `LOG_LEVEL` | no | `info` | no | pino level (`fatal`…`trace`, `silent`) |
| `DATABASE_URL` | **yes (prod)** | localhost dev URL | **yes** | Postgres connection string. The localhost default is dev-only; production **must** set it or `/v1/ready` fails closed |
| `PROVIDER` | no | `mock` | no | Provider adapter id: `mock` or `aerodatabox` |
| `PROVIDER_API_KEY` | provider-dependent | — | **yes** | Passed to the provider adapter. **Required** when `PROVIDER=aerodatabox` |
| `PROVIDER_BASE_URL` | provider-dependent | — | no | Provider endpoint override. For `aerodatabox`, defaults to the RapidAPI host (`X-RapidAPI-*` auth); set a direct/API.Market URL to use `x-api-key` auth |
| `APNS_KEY_PATH` | for real push | — | **yes (file)** | Path to the APNs `.p8`. Absent → delivery worker off unless `APNS_ALLOW_NOOP` |
| `APNS_KEY_ID` | for real push | — | **yes** | **Exactly 10 alphanumeric chars** (validated; error redacts value, reports length) |
| `APNS_TEAM_ID` | for real push | — | **yes** | **Exactly 10 alphanumeric chars** (validated; redacted) |
| `APNS_BUNDLE_ID` | no | `com.jarasoh.flightalert` | no | Must be non-empty |
| `APNS_ALLOW_NOOP` | no | off | no | `1`/`true` permits a no-op sender for dev/test (also implied by `NODE_ENV=test`) |
| `POLL_MAX_CONCURRENCY` | no | `8` | no | Integer poll fan-out cap |
| `NODE_ENV` | recommended | — | no | Set `production`. `test` implies `APNS_ALLOW_NOOP` |

**Fail-fast validation:** if APNs is **incompletely** configured *and* `APNS_ALLOW_NOOP` is unset,
startup throws — a real deployment can never silently fall back to a no-op sender. When APNs is
configured, malformed Key/Team IDs are rejected at startup (not at first push). Error messages are
redacted: they report *which* field and its length, never the value.

For real pushes the platform must allow **outbound HTTPS to Apple**
(`api.push.apple.com:443`, or `api.sandbox.push.apple.com:443` for the development environment).

---

## 4. HTTPS, domain & proxy

- The app serves **plain HTTP** on `PORT`. **Terminate TLS** at the platform router / load balancer
  / reverse proxy in front of it. Do not expose the Node process directly without TLS.
- Requires a **stable HTTPS domain**. The iOS client enforces an **HTTPS** base URL and rejects
  `http`, hostless, malformed, or the placeholder host (fail-closed). After deploy, set the app's
  `FlightAlertAPIBaseURL` (Info.plist) to the deployed `https://…` origin — this is an owner action.
- If a proxy is used, forward the standard `X-Forwarded-*` headers; the app does not currently trust
  proxy headers for routing decisions, so no additional config is required for the current routes.

---

## 5. Observability & operations

- **Structured logs:** Fastify's pino logger emits **JSON to stdout** at `LOG_LEVEL`. Ship stdout to
  the platform's log aggregator. **Sensitive** identifiers are never logged — APNs device tokens,
  bearer tokens, JWTs, private-key material, and sensitive Apple configuration (Key/Team IDs); APNs
  errors are redacted and the DEBUG-only iOS token print is excluded from Release. Fastify **does**
  emit per-request IDs and ordinary network metadata (method, path, status, latency, remote address),
  which are operationally useful and non-sensitive.
- **Health probes:**
  - `GET /v1/health` — **liveness** (process up; never touches the DB). Use for restart decisions.
  - `GET /v1/ready` — **readiness** (pings Postgres; `200` ready / **`503` not-ready**). Use to gate
    traffic; withholds traffic during a DB outage.
- **Recommended alerts:** sustained `/v1/ready` 503s; APNs 5xx / 410 spike; delivery-outbox backlog
  growth; polling backlog (`flights.next_poll_at` falling behind); process restart loops.
- **Backup policy:** see §2 (daily managed backups, ≥ 7-day retention, periodic restore drill).
- **Rollback procedure:** redeploy the previous image (schema is additive/backward-compatible; no
  schema rollback). Confirm `/v1/ready` = 200 and log volume normal.

### Single-instance vs multi-instance
The service is **horizontally scalable**. All shared state is in Postgres; there is no in-process
session state, and bearer auth is DB-backed. Both workers use `FOR UPDATE SKIP LOCKED` with
worker-id + unique-token + lease fencing, so multiple instances **safely compete** for delivery and
polling work: at any instant a row is claimed by at most one worker, and an instance that dies
mid-claim has its work reclaimed after lease expiry.

**Delivery/processing semantics are at-least-once, not exactly-once.** The lease bounds how long a
claim is protected; if a worker's *external* call (an APNs push, or a provider fetch) runs slower
than the lease and the claim is reclaimed, a second attempt can overlap the first. The **database**
side effects are fenced/idempotent where implemented — a completion/failure write requires the
matching worker + token + an unexpired lease, so a stale worker's DB writes are dropped, and alert
enqueue is deduped by `UNIQUE(flight_id, subscription_id, dedupe_key)`. But the external calls
themselves may be delivered more than once. Operational consequence: APNs is inherently
duplicate-tolerant per notification, and provider fetches are read-only/idempotent, so this is safe
today; **any future provider or side-effecting call must be idempotent (or externally deduped)**.
Tune the lease comfortably above the p99 external-call latency to keep overlap rare.

**Constraint:** run `npm run migrate` **once per release** as a separate step. It is now safe under
concurrent invocation (a Postgres advisory lock serializes runners), but running it as a distinct
release step — not on every instance boot — keeps rollout ordering explicit.

---

## 6. Smallest remaining owner decisions

No purchase is recommended without evidence; these are **categories** and **actions**, not vendor
endorsements.

1. **Compute host** — anything that runs a long-lived Node ≥ 22.6 process with outbound HTTPS to
   Apple and TLS termination in front. Reasonable **free/hobby** categories to evaluate: container
   PaaS free tiers and small always-on VMs. (No specific paid plan recommended here.)
2. **Managed Postgres 16** — a persistent, backed-up instance. Reasonable **free-tier** categories:
   managed serverless Postgres offerings. Provide its connection string as the `DATABASE_URL`
   secret.
3. **Domain + TLS** — a stable HTTPS hostname for the API, and setting the iOS
   `FlightAlertAPIBaseURL` to it. Owner action (DNS is not mutated by this repo).
4. **APNs secret placement** — mount/inject the `.p8` and set `APNS_KEY_PATH`/`APNS_KEY_ID`/
   `APNS_TEAM_ID` from the platform secret store (owner-held; already staged locally, never in git).

Once (1)–(4) are chosen and a real provider is selected, a reachable production URL can be handed to
the iOS app and an end-to-end TestFlight push becomes possible. **None of that is performed here.**
