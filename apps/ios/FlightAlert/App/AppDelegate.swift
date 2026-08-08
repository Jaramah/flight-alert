import UIKit
import UserNotifications

/// Bridges UIKit's remote-notification registration callbacks into the shared `DeviceSession`,
/// which owns the registration lifecycle (state + retry). A SwiftUI `App` lacks this bridge on
/// its own: `registerForRemoteNotifications()` must be called on the main thread and the APNs
/// token/error arrive here (finding 4).
@MainActor
final class AppDelegate: NSObject, UIApplicationDelegate {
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
            UIApplication.shared.registerForRemoteNotifications()
        } catch {
            DeviceSession.shared.registrationFailedAPNs()
        }
    }

    func application(
        _ application: UIApplication,
        didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data
    ) {
        #if DEBUG
        // DEBUG-ONLY: print the token so a tester can capture it for a manual push proof.
        // Never compiled into Release builds — production must not log device tokens.
        let hex = deviceToken.map { String(format: "%02x", $0) }.joined()
        print("APNs device token (DEBUG, sandbox): \(hex)")
        #endif
        Task { await DeviceSession.shared.registerAPNsToken(deviceToken) }
    }

    func application(
        _ application: UIApplication,
        didFailToRegisterForRemoteNotificationsWithError error: Error
    ) {
        DeviceSession.shared.registrationFailedAPNs()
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
