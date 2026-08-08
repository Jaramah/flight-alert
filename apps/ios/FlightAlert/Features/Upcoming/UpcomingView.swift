import SwiftUI

struct UpcomingView: View {
    @ObservedObject private var session = DeviceSession.shared
    @StateObject private var model = UpcomingViewModel(session: DeviceSession.shared)

    var body: some View {
        NavigationStack {
            List {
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
