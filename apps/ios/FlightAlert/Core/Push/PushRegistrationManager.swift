import Foundation
import UserNotifications

/// Uploads the APNs device token to the backend and holds the returned device bearer token.
@MainActor
final class PushRegistrationManager {
    private var api: APIClient

    init(api: APIClient) {
        self.api = api
    }

    /// The APNs environment this build registered under. Development/simulator builds use
    /// sandbox; TestFlight and App Store builds use production (finding 6). Resolved from the
    /// embedded provisioning at runtime in a real build; defaulted here for the scaffold.
    private var apnsEnvironment: String {
        #if DEBUG
        return "sandbox"
        #else
        return "production"
        #endif
    }

    /// Forward the raw APNs token to POST /v1/devices and store the issued device bearer token.
    func register(token: Data) async throws {
        let hex = token.map { String(format: "%02x", $0) }.joined()
        let deviceToken = try await api.registerDevice(apnsToken: hex, environment: apnsEnvironment)
        api.deviceToken = deviceToken
    }
}
