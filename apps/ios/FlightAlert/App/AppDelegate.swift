import UIKit
import UserNotifications

/// Bridges UIKit's remote-notification registration callbacks into the app. This is the
/// piece a SwiftUI `App` lacks on its own: `registerForRemoteNotifications()` must be
/// called on the main thread, and the resulting APNs token arrives here — we forward it to
/// the backend via `PushRegistrationManager` (finding 4).
final class AppDelegate: NSObject, UIApplicationDelegate {
    /// The backend base URL. Injected from configuration/build settings in a real build.
    private let apiBaseURL = URL(string: "https://api.flightalert.example")!
    private lazy var pushManager = PushRegistrationManager(api: APIClient(baseURL: apiBaseURL))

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
