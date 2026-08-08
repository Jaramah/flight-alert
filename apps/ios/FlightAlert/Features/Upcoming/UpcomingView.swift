import SwiftUI
import UIKit

struct UpcomingView: View {
    @ObservedObject private var session = DeviceSession.shared
    @StateObject private var model = UpcomingViewModel(session: DeviceSession.shared)

    var body: some View {
        NavigationStack {
            List {
                registrationBanner
                if let msg = model.errorMessage {
                    Text(msg).foregroundStyle(.secondary)
                }
                if model.subscriptions.isEmpty && model.errorMessage == nil {
                    Text("No tracked flights yet. Tap + to add one.").foregroundStyle(.secondary)
                }
                ForEach(model.subscriptions) { sub in
                    NavigationLink(value: sub) { SubscriptionRow(subscription: sub) }
                }
            }
            .navigationTitle("Flights")
            .toolbar {
                ToolbarItem(placement: .primaryAction) {
                    NavigationLink { SearchView() } label: { Image(systemName: "plus") }
                }
            }
            .navigationDestination(for: SubscriptionSummary.self) { FlightDetailView(subscription: $0) }
            .refreshable { await model.load() }
            // Re-run when the bearer changes (nil → issued after registration): loads without relaunch.
            .task(id: session.deviceToken) { await model.load() }
        }
    }

    /// Surfaces registration progress/failure with an explicit, safe retry action.
    @ViewBuilder private var registrationBanner: some View {
        switch session.registrationState {
        case .registering:
            Label("Setting up notifications…", systemImage: "clock")
                .foregroundStyle(.secondary)
        case .failed(let message):
            VStack(alignment: .leading, spacing: 6) {
                Label(message, systemImage: "exclamationmark.triangle")
                    .foregroundStyle(.orange)
                Button("Retry setup") {
                    Task {
                        await session.retryRegistration {
                            UIApplication.shared.registerForRemoteNotifications()
                        }
                    }
                }
            }
        case .idle, .registered:
            EmptyView()
        }
    }
}

struct SubscriptionRow: View {
    let subscription: SubscriptionSummary

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(subscription.flight?.flightIata ?? subscription.flightId).font(.headline)
            if let f = subscription.flight {
                Text("\(f.departure.airportIata) → \(f.arrival.airportIata) · \(f.status.rawValue)")
                    .font(.caption).foregroundStyle(.secondary)
            } else {
                Text("Waiting for the first update…").font(.caption).foregroundStyle(.secondary)
            }
        }
    }
}
