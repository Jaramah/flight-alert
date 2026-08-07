/**
 * App-instance attestation for the lost-bearer recovery flow.
 *
 * Possession of an APNs token is NOT authentication, so recovering a bearer for a known
 * device must prove the request comes from a genuine, untampered install of OUR app bound
 * to the server-issued challenge. This interface is shaped for Apple App Attest (key id +
 * CBOR attestation/assertion over a challenge), but is deliberately abstract so tests can
 * inject a mock and a real verifier can be dropped in later.
 */

export interface AttestationInput {
  apnsToken: string;
  environment: 'sandbox' | 'production';
  /** App Attest key identifier for this app instance. */
  keyId: string;
  /** Base64 CBOR attestation object (first recovery) or assertion (subsequent). */
  attestationBase64: string;
  /** The single-use server challenge the client attested over — binds the proof to this request. */
  challenge: string;
}

export interface AttestationResult {
  ok: boolean;
  reason?: string;
}

export interface AttestationVerifier {
  readonly name: string;
  verify(input: AttestationInput): Promise<AttestationResult>;
}

/**
 * Production default: FAIL CLOSED. Until a real App Attest verifier is configured, recovery
 * is unavailable rather than accepting unverified requests. This is intentional — shipping a
 * permissive verifier would defeat the whole control.
 */
export class FailClosedAttestationVerifier implements AttestationVerifier {
  readonly name = 'fail-closed';
  async verify(_input: AttestationInput): Promise<AttestationResult> {
    return { ok: false, reason: 'attestation verification is not configured; recovery unavailable' };
  }
}

/**
 * Select the attestation verifier. No real verifier exists yet, so this always returns the
 * fail-closed one — production stays safe by default. A real App Attest verifier would be
 * registered here behind explicit configuration.
 */
export function createAttestationVerifier(): AttestationVerifier {
  return new FailClosedAttestationVerifier();
}
