import SwiftUI
import UIKit

@main
struct FlightAlertApp: App {
    @UIApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate

    var body: some Scene {
        WindowGroup {
            UpcomingView()
        }
    }
}
