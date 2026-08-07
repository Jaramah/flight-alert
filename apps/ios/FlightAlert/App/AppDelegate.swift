import UIKit
import UserNotifications

/// Bridges UIKit's remote-notification registration callbacks into the app. This is the
/// piece a SwiftUI `App` lacks on its own: `registerForRemoteNotifications()` must be
/// called on the main thread, and the resulting APNs token arrives here — we forward it to
/// the backend via `PushRegistrationManager` (finding 4).
@MainActor
final class AppDelegate: NSObject, UIApplicationDelegate {
    private let pushManager = PushRegistrationManager(session: .shared)

    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
    ) -> Bool {
        UNUserNotificationCenter.current().delegate = self
        Task { await requestAndRegister() }
        return true
    }

    private func requestAndRegister() async {
        do {
            let granted = try await UNUserNotificationCenter.current()
                .requestAuthorization(options: [.alert, .sound, .badge])
            guard granted else { return }
            await MainActor.run { UIApplication.shared.registerForRemoteNotifications() }
        } catch {
            // Authorization failure is non-fatal; the user can enable notifications later.
        }
    }

    func application(
        _ application: UIApplication,
        didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data
    ) {
        #if DEBUG
        // DEBUG-ONLY: print the token so a tester can capture it for the one-device sandbox
        // push proof (the backend isn't reachable on-device yet). Never compiled into
        // Release builds — production must not log device tokens.
        let hex = deviceToken.map { String(format: "%02x", $0) }.joined()
        print("APNs device token (DEBUG, sandbox): \(hex)")
        #endif
        Task {
            do {
                try await pushManager.register(token: deviceToken)
            } catch {
                // A registration upload failure should be retried by the app later.
            }
        }
    }

    func application(
        _ application: UIApplication,
        didFailToRegisterForRemoteNotificationsWithError error: Error
    ) {
        // Surfaced for logging; registration can be retried on next launch.
    }
}

extension AppDelegate: UNUserNotificationCenterDelegate {
    /// Show alerts while the app is foregrounded (calm banner, no sound spam).
    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification
    ) async -> UNNotificationPresentationOptions {
        [.banner, .list]
    }
}
