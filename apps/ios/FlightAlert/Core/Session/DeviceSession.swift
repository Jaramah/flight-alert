import Foundation

/// App-wide session holding the device bearer token, persisted in the Keychain and shared
/// across features (not trapped inside the push manager's private client — finding 5).
@MainActor
final class DeviceSession: ObservableObject {
    static let shared = DeviceSession()

    private static let tokenAccount = "device-bearer-token"

    /// The persisted device bearer token, if the device has registered.
    @Published private(set) var deviceToken: String?

    let baseURL: URL
    private let keychain: KeychainStore

    init(baseURL: URL = URL(string: "https://api.flightalert.example")!, keychain: KeychainStore = KeychainStore()) {
        self.baseURL = baseURL
        self.keychain = keychain
        // A read failure here is non-fatal (treat as "no token"), but must not crash.
        self.deviceToken = try? keychain.get(Self.tokenAccount)
    }

    /// Persist a freshly issued bearer token. Throws if the Keychain write fails, so the
    /// caller learns the credential was NOT persisted rather than assuming success.
    func store(deviceToken: String) throws {
        try keychain.set(deviceToken, for: Self.tokenAccount)
        self.deviceToken = deviceToken
    }

    /// Clear the credential (e.g. on revoke/sign-out).
    func clear() throws {
        try keychain.delete(Self.tokenAccount)
        self.deviceToken = nil
    }

    /// An API client configured with the current bearer token.
    func makeClient() -> APIClient {
        APIClient(baseURL: baseURL, deviceToken: deviceToken)
    }
}
