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

    private init(baseURL: URL = URL(string: "https://api.flightalert.example")!) {
        self.baseURL = baseURL
        self.deviceToken = KeychainStore.get(Self.tokenAccount)
    }

    /// Persist a freshly issued bearer token (from registration or rotation).
    func store(deviceToken: String) {
        KeychainStore.set(deviceToken, for: Self.tokenAccount)
        self.deviceToken = deviceToken
    }

    /// Clear the credential (e.g. on revoke/sign-out).
    func clear() {
        KeychainStore.delete(Self.tokenAccount)
        self.deviceToken = nil
    }

    /// An API client configured with the current bearer token.
    func makeClient() -> APIClient {
        APIClient(baseURL: baseURL, deviceToken: deviceToken)
    }
}
