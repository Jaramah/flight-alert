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

// Placeholder feature views — implemented in Phase 2 against the backend contract.

struct UpcomingView: View {
    var body: some View {
        NavigationStack {
            Text("Upcoming flights")
                .navigationTitle("Flights")
        }
    }
}

struct SearchView: View {
    var body: some View { Text("Search & add a flight") }
}

struct FlightDetailView: View {
    let flight: NormalizedFlight
    var body: some View { Text(flight.flightIata) }
}
