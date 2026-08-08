import XCTest
import Security
@testable import FlightAlert

/// Verifies that a Keychain READ FAILURE at startup is surfaced as `.readFailed` and does NOT
/// masquerade as a missing credential (which would wrongly trigger recovery — finding 2).
@MainActor
final class DeviceSessionTests: XCTestCase {
    private func session(copy: @escaping (CFDictionary, UnsafeMutablePointer<CFTypeRef?>?) -> OSStatus) -> DeviceSession {
        var keychain = KeychainStore()
        keychain.copy = copy
        return DeviceSession(keychain: keychain)
    }

    func testPresentCredentialIsLoaded() {
        let s = session { _, result in
            result?.pointee = Data("saved-token".utf8) as CFData
            return errSecSuccess
        }
        XCTAssertEqual(s.credentialState, .present("saved-token"))
        XCTAssertEqual(s.deviceToken, "saved-token")
        XCTAssertFalse(s.shouldAttemptRecovery)
    }

    func testMissingCredentialAllowsRecovery() {
        let s = session { _, _ in errSecItemNotFound }
        XCTAssertEqual(s.credentialState, .missing)
        XCTAssertNil(s.deviceToken)
        XCTAssertTrue(s.shouldAttemptRecovery, "a true absence may recover")
    }

    func testReadFailureIsDistinctAndDoesNotTriggerRecovery() {
        let s = session { _, _ in errSecIO } // a real Keychain error, not "not found"
        XCTAssertEqual(s.credentialState, .readFailed)
        XCTAssertNil(s.deviceToken)
        XCTAssertNotNil(s.readError)
        XCTAssertFalse(s.shouldAttemptRecovery, "a read failure must NOT trigger recovery")
    }

    // Strict validation is fail-closed and environment-independent (pure), so it is tested
    // directly for every rejected shape plus the one accepted shape.
    func testValidatedHTTPSBaseURLAcceptsOnlyRealHTTPS() {
        XCTAssertEqual(DeviceSession.validatedHTTPSBaseURL("https://api.example.com")?.absoluteString,
                       "https://api.example.com")
    }

    func testValidatedHTTPSBaseURLRejectsMissingMalformedHTTPHostlessAndPlaceholder() {
        XCTAssertNil(DeviceSession.validatedHTTPSBaseURL(nil), "missing")
        XCTAssertNil(DeviceSession.validatedHTTPSBaseURL(""), "empty")
        XCTAssertNil(DeviceSession.validatedHTTPSBaseURL("not a url"), "malformed")
        XCTAssertNil(DeviceSession.validatedHTTPSBaseURL("http://api.example.com"), "http rejected")
        XCTAssertNil(DeviceSession.validatedHTTPSBaseURL("https://"), "hostless rejected")
        XCTAssertNil(DeviceSession.validatedHTTPSBaseURL("https://api.flightalert.example"), "placeholder rejected")
    }
}
