import Foundation
import UserNotifications

/// Uploads the APNs device token to the backend and persists the returned device bearer
/// token into the shared `DeviceSession` (Keychain-backed), so it survives relaunch and is
/// available to the rest of the app (finding 5).
@MainActor
final class PushRegistrationManager {
    private let session: DeviceSession

    init(session: DeviceSession) {
        self.session = session
    }

    /// The APNs environment this build registered under. Development/simulator builds use
    /// sandbox; TestFlight and App Store builds use production (finding 6).
    private var apnsEnvironment: String {
        #if DEBUG
        return "sandbox"
        #else
        return "production"
        #endif
    }

    /// Forward the raw APNs token to POST /v1/devices and persist the issued bearer token.
    func register(token: Data) async throws {
        let hex = token.map { String(format: "%02x", $0) }.joined()
        let client = session.makeClient()
        let deviceToken = try await client.registerDevice(apnsToken: hex, environment: apnsEnvironment)
        try session.store(deviceToken: deviceToken)
    }
}
