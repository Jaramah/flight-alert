# APNs / Real-Device Sandbox Push Runbook

How to take the flight-alert backend + iOS app from "cleared P0" to a **single real push on a
physical iPhone (sandbox)**. No credentials live in Git; nothing here logs a token or key.

> Do not send a real push until the owner has handed off the validated secure secret location.
> The production credential-recovery path is deliberately fail-closed until Apple App Attest is wired.

## 1. Secrets layout (never committed)

Keep the `.p8` key and config outside the repo, e.g. the owner's secure folder. The server
reads them from **environment variables**, not from a file in the repo. `.env` is git-ignored;
`.env.example` holds placeholders only.

### Field mapping (owner's `APNS_CONFIG.txt` → server env)

The handoff note used Apple-portal names; the **server contract** differs. Map them exactly:

| `APNS_CONFIG.txt` field | Server env var        | Notes |
|-------------------------|-----------------------|-------|
| (path to the `.p8`)     | `APNS_KEY_PATH`       | absolute path to `AuthKey_XXXXXXXXXX.p8` |
| `APNS_KEY_ID`           | `APNS_KEY_ID`         | 10 alphanumeric chars |
| `APPLE_TEAM_ID`         | `APNS_TEAM_ID`        | 10 alphanumeric chars |
| `IOS_BUNDLE_ID`         | `APNS_BUNDLE_ID`      | `com.jarasoh.flightalert` (used as `apns-topic`) |
| —                       | `APNS_ALLOW_NOOP`     | must be `false`/unset for a real send |

## 2. Server: fail-fast config + verification

On startup with APNs configured, the server:
- verifies the `.p8` is **readable, PKCS#8 EC on P-256, and can sign** (`loadAndVerifyApnsKey`);
- validates `APNS_KEY_ID` / `APNS_TEAM_ID` are 10 alphanumeric chars and the bundle id is non-empty;
- otherwise **fails to start** (no silent no-op) unless `APNS_ALLOW_NOOP=1` (dev/test only).

Errors are **redacted** — they name the field/status, never the key contents, JWT, or full token.

The real sender (`ApnsPushSender`) uses token-based auth: an **ES256 JWT** (`kid`, `iss`, `iat`,
P-256 signature, cached ~50 min) sent over **HTTP/2** to the per-device host —
`api.sandbox.push.apple.com` for sandbox, `api.push.apple.com` for production — with headers
`apns-topic: <bundle id>`, `apns-push-type: alert`, `apns-priority: 10`. Status handling:
`200` delivered · `410` prune the token · `429`/`5xx`/network retryable · other `4xx` terminal.

## 3. iOS: signing + capabilities (owner-only Apple/Xcode actions)

The repo builds the app unsigned for CI (`CODE_SIGNING_ALLOWED=NO`). A **physical-device** build
requires the owner to do the following in Apple Developer + Xcode (these cannot be automated here):

1. **App ID**: ensure `com.jarasoh.flightalert` exists with the **Push Notifications** capability enabled.
2. **APNs key**: the Apple Push Notification service `.p8` (already created) is the server-side key. (Sandbox and production share one token-based key.)
3. **Signing**: in Xcode, select the real **Team**, let it create/download a development signing
   certificate and a provisioning profile that includes Push Notifications, and register the test
   iPhone's UDID.
4. Build target already carries the **`aps-environment: development`** entitlement and the
   `remote-notification` background mode (via `project.yml`). A development-signed build → **sandbox** APNs.

The app already: requests notification authorization, calls `registerForRemoteNotifications()`,
selects environment (`#if DEBUG` → `sandbox`), and (DEBUG only) prints the device token to the
Xcode console so it can be captured for the proof.

## 4. One-device sandbox push proof

1. Owner completes §3 and installs a **Debug** build on the iPhone; accept the notification prompt.
2. Copy the `APNs device token (DEBUG, sandbox): <hex>` line from the Xcode console.
3. On the Mac, with the secret env exported (from the secure folder), run the guarded tool —
   **only after Hercules hands off the validated secret location**:

   ```bash
   cd apps/server
   CONFIRM_SEND_PUSH=1 \
   APNS_KEY_PATH=/…/AuthKey_XXXXXXXXXX.p8 APNS_KEY_ID=XXXXXXXXXX APNS_TEAM_ID=YYYYYYYYYY \
   APNS_BUNDLE_ID=com.jarasoh.flightalert APNS_ALLOW_NOOP=false \
   node --experimental-strip-types scripts/send-test-push.ts <deviceToken> sandbox
   ```

   It prints only `push result: ok=… status=… reason=…` (redacted). A banner on the device confirms the pipe.

## 4a. TestFlight-first distribution (production APNs)

TestFlight uses a **Release/distribution build** and **production** APNs — not sandbox. The
project is prepared for this:

- **`aps-environment`** is per-config: `development` (Debug) and **`production`** (Release/TestFlight),
  via `FlightAlert.Debug.entitlements` / `FlightAlert.Release.entitlements`.
- The Release build registers with `environment=production` (`#if DEBUG` is off), the server
  persists that, and the delivery worker routes to `api.push.apple.com`. The **same** token-based
  `.p8` key signs both sandbox and production JWTs.
- **Export compliance:** `ITSAppUsesNonExemptEncryption=NO` is set (HTTPS-only) to avoid the
  per-upload prompt.
- **Backend URL:** the app reads `FlightAlertAPIBaseURL` from Info.plist — set it to the deployed
  backend URL for the TestFlight build (default is a placeholder).
- **App Attest:** the fail-closed verifier guards ONLY `/v1/devices/recover`. First-run
  registration (`POST /v1/devices`) does **not** require attestation, so it does not block a
  TestFlight tester's first launch. (Reinstall/lost-bearer recovery stays fail-closed until a
  real App Attest verifier is wired — a tester who deletes+reinstalls with the same APNs token
  gets a 409 and cannot self-recover a bearer yet.)

### Owner-only Xcode / App Store Connect steps
1. **App icon (required):** add a tracked **Xcode asset catalog** (`Assets.xcassets` with an
   `AppIcon` set incl. the **1024×1024** marketing icon) and wire `ASSETCATALOG_COMPILER_APPICON_NAME`.
   The repo ships no icon yet — this is an owner branding decision.
2. **App Store Connect app record** for `com.jarasoh.flightalert`: set name, primary language,
   category, bundle ID, and SKU. A **privacy policy URL is required app information** (not
   external-testing-only) and the App Privacy answers must be completed. Each uploaded build needs
   a **unique build number** (`CURRENT_PROJECT_VERSION`); bump it per upload (marketing version
   `0.1.0` can stay).
3. **Xcode signing:** sign in with the Apple Developer account, select the **Team** under Signing
   & Capabilities (automatic signing), confirm **Push Notifications** is present.
4. **Archive + inspect:** **Product → Archive** (Release). In the Organizer, before uploading,
   verify the **distribution-signed** archive's entitlements show `aps-environment = production`
   (Right-click archive → Show in Finder → show package contents → the `.app`'s embedded
   entitlements; or `codesign -d --entitlements :- <App>.app`). Then **Distribute App → App Store
   Connect → Upload**.
5. **TestFlight:** in App Store Connect → TestFlight, add yourself to an **Internal Testing** group
   (internal testers must have an App Store Connect role — e.g. Admin/App Manager/Developer),
   assign the build, and install via the TestFlight app on the iPhone.

### Blockers to a real end-to-end TestFlight push (beyond signing)
- **Deployed backend:** the app must reach a running backend (set `FlightAlertAPIBaseURL`). No
  backend is deployed yet.
- **A way to enqueue an alert:** the Search/Upcoming/Detail UI is still placeholder, so a first
  push proof needs either the subscribe flow implemented or a manual server-side enqueue for the
  registered device.

## 5. Security invariants
- No `.p8`, `.env`, or token is committed (`.gitignore` covers `*.p8`, `.env`, `AuthKey_*`).
- The sender never logs the JWT, key, or full device token; only status/reason + a redacted token suffix.
- `scripts/send-test-push.ts` refuses to run without `CONFIRM_SEND_PUSH=1` and never prints the token.
