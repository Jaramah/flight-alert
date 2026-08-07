/**
 * Dev tool: send ONE real APNs push to a single device, for the physical-device sandbox proof.
 *
 *   APNS_KEY_PATH=/path/AuthKey_XXXX.p8 APNS_KEY_ID=XXXX APNS_TEAM_ID=YYYY \
 *   APNS_BUNDLE_ID=com.jarasoh.flightalert APNS_ALLOW_NOOP=false \
 *   node --experimental-strip-types scripts/send-test-push.ts <deviceToken> [sandbox|production]
 *
 * Safety: it refuses to run unless CONFIRM_SEND_PUSH=1 is set, and prints only a redacted
 * result — never the device token, JWT, or key. Secrets come from the environment / the
 * secure local folder and are never committed. Do NOT run until the owner hands off the
 * validated secret location.
 */
import { loadConfig } from '../src/config/config.ts';
import { ApnsPushSender } from '../src/push/apns.ts';
import type { AlertEvent } from '../src/domain/alerts/types.ts';

async function main(): Promise<void> {
  if (process.env['CONFIRM_SEND_PUSH'] !== '1') {
    console.error('Refusing to send: set CONFIRM_SEND_PUSH=1 to acknowledge this sends a real push.');
    process.exitCode = 2;
    return;
  }
  const deviceToken = process.argv[2];
  const environmentArg = process.argv[3] ?? 'sandbox';
  if (deviceToken === undefined || deviceToken.trim() === '') {
    console.error('Usage: send-test-push.ts <deviceToken> [sandbox|production]');
    process.exitCode = 2;
    return;
  }
  // Strictly validate the environment BEFORE any key/config access.
  if (environmentArg !== 'sandbox' && environmentArg !== 'production') {
    console.error(`Invalid environment "${environmentArg}"; must be "sandbox" or "production".`);
    process.exitCode = 2;
    return;
  }
  const environment: 'sandbox' | 'production' = environmentArg;

  const config = loadConfig();
  if (!config.apns.configured) {
    console.error('APNs is not configured; set APNS_KEY_PATH/APNS_KEY_ID/APNS_TEAM_ID/APNS_BUNDLE_ID.');
    process.exitCode = 2;
    return;
  }

  const alert: AlertEvent = {
    flightId: 'TEST:SFO:2026-08-28',
    type: 'GATE_CHANGE',
    dedupeKey: 'test',
    title: 'Flight Alert test',
    body: 'Sandbox push proof — if you see this, the pipe works.',
    data: {},
  };

  const sender = new ApnsPushSender(config);
  const res = await sender.send({ token: deviceToken, environment }, alert);
  // Redacted: status + reason only, never the token/JWT/key.
  console.log(`push result: ok=${res.ok} status=${res.status}${res.reason ? ` reason=${res.reason}` : ''}`);
  process.exitCode = res.ok ? 0 : 1;
}

main().catch((err) => {
  console.error('send-test-push failed:', err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
