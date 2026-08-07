import XCTest
import Security
@testable import FlightAlert

/// Exercises the Keychain save/read/delete paths with injected `SecItem*` stubs, so the
/// failure handling is verified deterministically without depending on the real Keychain.
final class KeychainStoreTests: XCTestCase {
    func testSetPropagatesAddFailure() {
        var store = KeychainStore()
        store.remove = { _ in errSecSuccess }
        store.add = { _, _ in errSecDuplicateItem } // simulate a write failure
        XCTAssertThrowsError(try store.set("secret", for: "acct")) { error in
            XCTAssertEqual(error as? KeychainError, .unexpectedStatus(errSecDuplicateItem))
        }
    }

    func testSetPropagatesDeleteFailure() {
        var store = KeychainStore()
        store.remove = { _ in errSecIO } // a real error (not "not found")
        XCTAssertThrowsError(try store.set("secret", for: "acct")) { error in
            XCTAssertEqual(error as? KeychainError, .unexpectedStatus(errSecIO))
        }
    }

    func testSetSucceedsWhenAddSucceeds() {
        var store = KeychainStore()
        store.remove = { _ in errSecItemNotFound } // nothing to replace
        store.add = { _, _ in errSecSuccess }
        XCTAssertNoThrow(try store.set("secret", for: "acct"))
    }

    func testGetReturnsNilOnItemNotFound() throws {
        var store = KeychainStore()
        store.copy = { _, _ in errSecItemNotFound }
        XCTAssertNil(try store.get("acct"))
    }

    func testGetThrowsOnUnexpectedStatus() {
        var store = KeychainStore()
        store.copy = { _, _ in errSecAuthFailed }
        XCTAssertThrowsError(try store.get("acct")) { error in
            XCTAssertEqual(error as? KeychainError, .unexpectedStatus(errSecAuthFailed))
        }
    }

    func testDeleteTreatsNotFoundAsSuccess() {
        var store = KeychainStore()
        store.remove = { _ in errSecItemNotFound }
        XCTAssertNoThrow(try store.delete("acct"))
    }

    func testDeleteThrowsOnRealError() {
        var store = KeychainStore()
        store.remove = { _ in errSecIO }
        XCTAssertThrowsError(try store.delete("acct"))
    }

    /// A full save → read → delete → read-nil flow using injected stubs backed by an in-memory
    /// store, so the happy-path lifecycle is verified without the real Keychain (an unhosted
    /// simulator XCTest bundle lacks the keychain entitlement).
    func testLifecycleWithInMemoryBackingStore() throws {
        var backing: Data?
        var store = KeychainStore()
        store.add = { attrs, _ in
            let d = attrs as NSDictionary
            backing = d[kSecValueData as String] as? Data
            return errSecSuccess
        }
        store.copy = { _, result in
            guard let data = backing else { return errSecItemNotFound }
            result?.pointee = data as CFData
            return errSecSuccess
        }
        store.remove = { _ in backing = nil; return errSecSuccess }

        try store.set("hello-token", for: "acct")
        XCTAssertEqual(try store.get("acct"), "hello-token")
        try store.delete("acct")
        XCTAssertNil(try store.get("acct"))
    }
}
