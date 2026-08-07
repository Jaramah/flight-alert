import Foundation
import Security

/// Errors surfaced by Keychain operations so callers can react instead of silently losing
/// the credential (finding 7 — do not ignore `SecItemAdd` status).
enum KeychainError: Error, Equatable {
    case unexpectedStatus(OSStatus)
}

/// Keychain wrapper for the device bearer token. The token is a credential, so it is stored
/// in the Keychain (not UserDefaults) with `WhenUnlockedThisDeviceOnly` accessibility.
///
/// The three `SecItem*` calls are injectable so the save/read/delete failure paths can be
/// unit-tested without a live Keychain.
struct KeychainStore {
    private let service = "com.jarasoh.flightalert.credentials"

    var add: (CFDictionary, UnsafeMutablePointer<CFTypeRef?>?) -> OSStatus = SecItemAdd
    var copy: (CFDictionary, UnsafeMutablePointer<CFTypeRef?>?) -> OSStatus = SecItemCopyMatching
    var remove: (CFDictionary) -> OSStatus = SecItemDelete

    /// Store (replacing any existing item). Throws on failure so persistence can't fail silently.
    func set(_ value: String, for account: String) throws {
        let base: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
        // Remove any existing item first; ignore "not found".
        let deleteStatus = remove(base as CFDictionary)
        guard deleteStatus == errSecSuccess || deleteStatus == errSecItemNotFound else {
            throw KeychainError.unexpectedStatus(deleteStatus)
        }
        var attributes = base
        attributes[kSecValueData as String] = Data(value.utf8)
        attributes[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        let status = add(attributes as CFDictionary, nil)
        guard status == errSecSuccess else { throw KeychainError.unexpectedStatus(status) }
    }

    /// Read a value, or nil if absent. Throws on unexpected errors (not on "not found").
    func get(_ account: String) throws -> String? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var item: CFTypeRef?
        let status = copy(query as CFDictionary, &item)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess else { throw KeychainError.unexpectedStatus(status) }
        guard let data = item as? Data, let value = String(data: data, encoding: .utf8) else {
            return nil
        }
        return value
    }

    /// Delete a value. "Not found" is treated as success; other errors throw.
    func delete(_ account: String) throws {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
        let status = remove(query as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else {
            throw KeychainError.unexpectedStatus(status)
        }
    }
}
