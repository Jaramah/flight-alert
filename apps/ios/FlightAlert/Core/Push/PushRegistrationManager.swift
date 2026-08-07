import Foundation
import UserNotifications

/// Requests notification authorization and uploads the APNs device token to the backend.
/// Phase 1 ("prove the push pipe first") completes the upload + test-push round trip.
@MainActor
final class PushRegistrationManager: NSObject {
    private let api: APIClient

    init(api: APIClient) {
        self.api = api
    }

    /// Ask for permission and trigger APNs registration. The token arrives in the
    /// UIApplicationDelegate callback and is forwarded to `register(token:)`.
    func requestAuthorization() async throws {
        let granted = try await UNUserNotificationCenter.current()
            .requestAuthorization(options: [.alert, .sound, .badge])
        guard granted else { return }
        // UIApplication.shared.registerForRemoteNotifications() is called on the main actor
        // from the app layer once authorization is granted.
    }

    /// Send the raw APNs token to POST /v1/devices. Returns the device bearer token.
    func register(token: Data) async throws {
        let hex = token.map { String(format: "%02x", $0) }.joined()
        // TODO(Phase 1): POST { apnsToken: hex } to /v1/devices, persist deviceToken.
        _ = hex
    }
}
