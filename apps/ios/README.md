# FlightAlert (iOS)

SwiftUI client. Thin by design: it talks only to our backend (`apps/server`), never to the
flight-data vendor. It searches/adds flights, shows the upcoming list and detail, registers
its APNs token, and receives push alerts.

## Structure

```
FlightAlert/
  App/            FlightAlertApp entry, app-level wiring
  Features/
    Search/       search & add a flight (by number+date or route+date)
    Upcoming/     tracked-flight list
    Detail/       flight detail + recent history
  Core/
    Networking/   APIClient — calls our backend /v1 endpoints
    Push/         PushRegistrationManager — APNs token registration
    Models/       Codable DTOs mirroring the backend NormalizedFlight
    Persistence/  lightweight local cache (backend is source of truth)
```

## Backend contract (`/v1`, `Authorization: Bearer <deviceToken>`)

- `POST /v1/devices` `{ apnsToken }` → `{ deviceToken }`
- `GET  /v1/flights/search?flightNumber=&date=` (or `?from=&to=&date=`) → `{ results: NormalizedFlight[] }`
- `POST /v1/subscriptions` `{ flightNumber, date, from }` → `{ subscription }`
- `GET  /v1/subscriptions` → `{ subscriptions: [...] }`
- `GET  /v1/subscriptions/{id}` → `{ subscription, history: [...] }`
- `DELETE /v1/subscriptions/{id}` → 204

## Building

The Swift sources here are the scaffold. The Xcode project (`FlightAlert.xcodeproj`) and
signing are created on a Mac with Xcode in Phase 1 — it is intentionally not committed as a
hand-authored file to avoid a broken project. Live Activities are out of this MVP slice
(targeted 11 Sep).
