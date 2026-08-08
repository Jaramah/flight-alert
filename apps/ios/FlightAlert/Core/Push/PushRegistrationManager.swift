import Foundation
import UserNotifications

/// Uploads the APNs device token to the backend and persists the returned device bearer
/// token into the shared `DeviceSession` (Keychain-backed), so it survives relaunch and is
/// available to the rest of the app (finding 5).
@MainActor
final class PushRegistrationManager {
    enum RegistrationError: Error {
        /// The backend base URL is not configured — fail closed before any network work.
        case backendNotConfigured
    }

    private let session: DeviceSession

    init(session: DeviceSession) {
        self.session = session
    }

    /// Development/simulator builds use sandbox; TestFlight/App Store use production (finding 6).
    private var apnsEnvironment: String {
        #if DEBUG
        return "sandbox"
        #else
        return "production"
        #endif
    }

    /// Forward the raw APNs token to POST /v1/devices and persist the issued bearer token.
    /// Surfaces a clear configuration failure BEFORE any network call if the backend URL is unset.
    func register(token: Data) async throws {
        guard let client = session.makeClient() else {
            throw RegistrationError.backendNotConfigured
        }
        let hex = token.map { String(format: "%02x", $0) }.joined()
        let deviceToken = try await client.registerDevice(apnsToken: hex, environment: apnsEnvironment)
        try session.store(deviceToken: deviceToken)
    }
}
