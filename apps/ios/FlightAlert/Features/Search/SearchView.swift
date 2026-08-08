import SwiftUI

struct SearchView: View {
    @StateObject private var model = SearchViewModel(client: DeviceSession.shared.makeClient())
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        Form {
            Section("Find a flight") {
                TextField("Flight number (e.g. BA286)", text: $model.flightNumber)
                    .textInputAutocapitalization(.characters)
                    .autocorrectionDisabled()
                TextField("Date (YYYY-MM-DD)", text: $model.date)
                    .keyboardType(.numbersAndPunctuation)
                Button("Search") { Task { await model.search() } }
                    .disabled(model.isBusy)
            }
            if let msg = model.errorMessage {
                Text(msg).foregroundStyle(.secondary)
            }
            if !model.results.isEmpty {
                Section("Results") {
                    ForEach(model.results) { flight in
                        HStack {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(flight.flightIata).font(.headline)
                                Text("\(flight.departure.airportIata) → \(flight.arrival.airportIata)")
                                    .font(.caption).foregroundStyle(.secondary)
                            }
                            Spacer()
                            Button("Track") {
                                Task { if await model.subscribe(to: flight) { dismiss() } }
                            }
                            .buttonStyle(.borderedProminent)
                        }
                    }
                }
            }
        }
        .navigationTitle("Add flight")
    }
}
