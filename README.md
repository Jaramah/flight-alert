# flight-alert-ios

A premium, calm, worldwide iPhone flight-alert app: track flights and receive push
alerts for delays, cancellations, and gate/terminal changes.

This is a **monorepo**:

| Path | What |
|------|------|
| `apps/server` | TypeScript backend — flight-data integration, polling, alert engine, APNs. Source of truth. |
| `apps/ios` | SwiftUI app — search/add flights, upcoming list, detail, receive pushes. |
| `infra/` | Local dev infra (Postgres via docker-compose). |
| `docs/` | Architecture reference. |

The backend owns all vendor integration and never ships the vendor key to the client.
The flight-data vendor is isolated behind a `FlightDataProvider` adapter, so the
concrete provider can be swapped without touching the alert engine. A deterministic
**mock provider** ships now so the whole system can be built and tested before the real
provider is selected.

See [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) for the full design.

## Quick start (backend)

```bash
cd apps/server
cp .env.example .env          # fill in local values; NEVER commit .env
npm install
npm test                      # runs the pure-logic test suite (no DB required)
npm run dev                   # starts the API on PORT (default 8080)
```

Local Postgres for integration work:

```bash
docker compose -f infra/docker-compose.yml up -d
```

## Security

- Real credentials (vendor API key, APNs `.p8`) live only in `.env` / secret storage and
  are git-ignored. `.env.example` documents the shape with placeholders only.
- The iOS app talks only to this backend, never to the flight-data vendor.
