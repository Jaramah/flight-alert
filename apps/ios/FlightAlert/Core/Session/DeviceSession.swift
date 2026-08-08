import Foundation

/// How the device credential resolved at startup. A Keychain READ FAILURE must be
/// distinguished from a genuine ABSENCE: recovery/registration should run only when the
/// credential is truly missing, never because the Keychain was briefly unreadable (finding 2).
enum CredentialState: Equatable {
    case present(String)
    case missing
    case readFailed
}

/// Whether a usable backend base URL is configured for this build.
enum BackendConfigState: Equatable {
    case configured(URL)
    case unconfigured
}

/// App-wide session holding the device bearer token, persisted in the Keychain and shared
/// across features (not trapped inside the push manager's private client — finding 5).
@MainActor
final class DeviceSession: ObservableObject {
    static let shared = DeviceSession()

    private static let tokenAccount = "device-bearer-token"
    /// The placeholder host that ships in the project; it is NEVER a valid runtime target.
    static let placeholderHost = "api.flightalert.example"

    @Published private(set) var deviceToken: String?
    @Published private(set) var credentialState: CredentialState = .missing
    /// Whether a usable backend URL is configured (fail-closed in Release).
    @Published private(set) var backendConfig: BackendConfigState = .unconfigured
    private(set) var readError: Error?

    private let keychain: KeychainStore
    private let urlSession: URLSession

    /// Strict validation: an absolute `https://` URL with a non-empty host that is NOT the
    /// shipped placeholder. Returns nil otherwise. Pure — no environment policy, so it is
    /// deterministically testable regardless of build configuration.
    static func validatedHTTPSBaseURL(_ configured: String?) -> URL? {
        guard let s = configured, !s.isEmpty,
              let u = URL(string: s),
              u.scheme?.lowercased() == "https",
              let host = u.host, !host.isEmpty,
              host.lowercased() != placeholderHost else {
            return nil
        }
        return u
    }

    /// Resolve the backend base URL. Release requires a valid HTTPS URL (no silent fallback);
    /// Debug adds an explicit local-dev convenience only.
    static func resolveBaseURL(_ configured: String?) -> URL? {
        if let u = validatedHTTPSBaseURL(configured) { return u }
        #if DEBUG
        return URL(string: "http://127.0.0.1:8080") // Debug-only local dev convenience.
        #else
        return nil
        #endif
    }

    init(baseURLOverride: URL? = nil, keychain: KeychainStore = KeychainStore(), urlSession: URLSession = .shared) {
        self.keychain = keychain
        self.urlSession = urlSession
        if let o = baseURLOverride {
            backendConfig = .configured(o)
        } else if let u = Self.resolveBaseURL(Bundle.main.object(forInfoDictionaryKey: "FlightAlertAPIBaseURL") as? String) {
            backendConfig = .configured(u)
        } else {
            backendConfig = .unconfigured // Release + missing/invalid/placeholder → fail closed
        }
        do {
            if let token = try keychain.get(Self.tokenAccount) {
                deviceToken = token
                credentialState = .present(token)
            } else {
                credentialState = .missing
            }
        } catch {
            readError = error
            credentialState = .readFailed
        }
    }

    /// Registration/recovery should run ONLY when the backend is configured AND the credential
    /// is genuinely missing.
    var shouldAttemptRecovery: Bool {
        if case .configured = backendConfig, credentialState == .missing { return true }
        return false
    }

    var baseURL: URL? {
        if case .configured(let u) = backendConfig { return u }
        return nil
    }

    func store(deviceToken: String) throws {
        try keychain.set(deviceToken, for: Self.tokenAccount)
        self.deviceToken = deviceToken
        self.credentialState = .present(deviceToken)
        self.readError = nil
    }

    func clear() throws {
        try keychain.delete(Self.tokenAccount)
        self.deviceToken = nil
        self.credentialState = .missing
    }

    /// A configured API client with the CURRENT bearer, or nil when the backend URL is not
    /// configured (fail-closed). Build one PER REQUEST so a bearer issued after launch is used
    /// without relaunch (never snapshot a nil-bearer client).
    func makeClient() -> APIClient? {
        guard case .configured(let u) = backendConfig else { return nil }
        return APIClient(baseURL: u, deviceToken: deviceToken, session: urlSession)
    }

    // MARK: - Registration lifecycle

    /// Observable registration state for the UI. Messages are SAFE (no token/config values).
    enum RegistrationState: Equatable {
        case idle
        case registering
        case registered
        case failed(String)
    }

    @Published private(set) var registrationState: RegistrationState = .idle
    /// The APNs token (hex) once the OS delivers it — retained so a retry can re-upload without
    /// waiting for a new APNs callback.
    private var apnsTokenHex: String?
    private var registrationInFlight = false

    private var apnsEnvironment: String {
        #if DEBUG
        return "sandbox"
        #else
        return "production"
        #endif
    }

    /// The OS delivered an APNs device token — upload it to the backend to obtain the bearer.
    func registerAPNsToken(_ tokenData: Data) async {
        apnsTokenHex = tokenData.map { String(format: "%02x", $0) }.joined()
        await uploadRegistration()
    }

    /// APNs registration itself failed (no token) — surface a retryable error.
    func registrationFailedAPNs() {
        guard !registrationInFlight else { return }
        registrationState = .failed("Couldn’t register for notifications.")
    }

    /// Explicit retry. If an APNs token is already held, re-upload it; otherwise ask the caller
    /// to request APNs registration again. No-ops while a registration is in flight or already
    /// registered (prevents unsafe overlap / duplicate registration).
    func retryRegistration(requestAPNs: () -> Void) async {
        guard !registrationInFlight else { return }
        if case .registered = registrationState { return }
        if apnsTokenHex != nil {
            await uploadRegistration()
        } else {
            registrationState = .registering
            requestAPNs()
        }
    }

    private func uploadRegistration() async {
        guard !registrationInFlight else { return }
        if case .registered = registrationState, deviceToken != nil { return } // idempotent
        guard let hex = apnsTokenHex else { registrationState = .failed("Missing device token."); return }
        guard let client = makeClient() else { registrationState = .failed("Backend not configured."); return }

        registrationInFlight = true
        registrationState = .registering
        defer { registrationInFlight = false }
        do {
            let bearer = try await client.registerDevice(apnsToken: hex, environment: apnsEnvironment)
            try store(deviceToken: bearer)
            registrationState = .registered
        } catch {
            registrationState = .failed("Couldn’t complete setup. Tap retry.")
        }
    }
}
