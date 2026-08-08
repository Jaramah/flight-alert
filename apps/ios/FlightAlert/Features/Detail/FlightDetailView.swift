import SwiftUI

struct FlightDetailView: View {
    let subscription: SubscriptionSummary

    var body: some View {
        List {
            if let f = subscription.flight {
                Section("Flight") {
                    LabeledContent("Flight", value: f.flightIata)
                    LabeledContent("Status", value: f.status.rawValue)
                    LabeledContent("From", value: f.departure.airportIata)
                    LabeledContent("To", value: f.arrival.airportIata)
                    if let gate = f.departure.gate { LabeledContent("Gate", value: gate) }
                    if let terminal = f.departure.terminal { LabeledContent("Terminal", value: terminal) }
                    if let delay = f.departure.delayMinutes, delay > 0 {
                        LabeledContent("Delay", value: "\(delay) min")
                    }
                }
            } else {
                Text("Waiting for the first update…").foregroundStyle(.secondary)
            }
        }
        .navigationTitle(subscription.flight?.flightIata ?? subscription.flightId)
    }
}
