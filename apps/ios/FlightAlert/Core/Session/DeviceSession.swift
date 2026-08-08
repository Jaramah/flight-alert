import Foundation

/// How the device credential resolved at startup. A Keychain READ FAILURE must be
/// distinguished from a genuine ABSENCE: recovery/registration should run only when the
/// credential is truly missing, never because the Keychain was briefly unreadable (finding 2).
enum CredentialState: Equatable {
    case present(String)
    case missing
    case readFailed
}

/// App-wide session holding the device bearer token, persisted in the Keychain and shared
/// across features (not trapped inside the push manager's private client — finding 5).
@MainActor
final class DeviceSession: ObservableObject {
    static let shared = DeviceSession()

    private static let tokenAccount = "device-bearer-token"

    /// The persisted device bearer token, if present.
    @Published private(set) var deviceToken: String?
    /// Resolved credential state (present / missing / readFailed).
    @Published private(set) var credentialState: CredentialState = .missing
    /// The underlying error when `credentialState == .readFailed`.
    private(set) var readError: Error?

    let baseURL: URL
    private let keychain: KeychainStore

    /// Default backend base URL when the build hasn't configured one.
    static let defaultBaseURL = URL(string: "https://api.flightalert.example")!

    /// Resolve the backend base URL from the `FlightAlertAPIBaseURL` Info.plist value (set per
    /// build — e.g. the deployed URL for TestFlight), falling back to the default. Only http(s)
    /// URLs are accepted.
    static func resolveBaseURL(_ configured: String?) -> URL {
        if let s = configured, let u = URL(string: s), u.scheme == "https" || u.scheme == "http" {
            return u
        }
        return defaultBaseURL
    }

    init(baseURL: URL? = nil, keychain: KeychainStore = KeychainStore()) {
        self.baseURL = baseURL
            ?? Self.resolveBaseURL(Bundle.main.object(forInfoDictionaryKey: "FlightAlertAPIBaseURL") as? String)
        self.keychain = keychain
        do {
            if let token = try keychain.get(Self.tokenAccount) {
                deviceToken = token
                credentialState = .present(token)
            } else {
                credentialState = .missing
            }
        } catch {
            // Do NOT treat a read failure as "no credential" — that could trigger an
            // unnecessary recovery and rotate a still-valid bearer.
            readError = error
            credentialState = .readFailed
        }
    }

    /// Recovery/registration should run ONLY when the credential is genuinely missing.
    var shouldAttemptRecovery: Bool { credentialState == .missing }

    /// Persist a freshly issued bearer token. Throws if the Keychain write fails.
    func store(deviceToken: String) throws {
        try keychain.set(deviceToken, for: Self.tokenAccount)
        self.deviceToken = deviceToken
        self.credentialState = .present(deviceToken)
        self.readError = nil
    }

    /// Clear the credential (e.g. on revoke/sign-out).
    func clear() throws {
        try keychain.delete(Self.tokenAccount)
        self.deviceToken = nil
        self.credentialState = .missing
    }

    /// An API client configured with the current bearer token.
    func makeClient() -> APIClient {
        APIClient(baseURL: baseURL, deviceToken: deviceToken)
    }
}
