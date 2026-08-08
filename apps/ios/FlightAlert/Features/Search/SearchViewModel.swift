import Foundation

/// Drives flight search + subscribe against the backend. Builds a FRESH client per request from
/// the session (never snapshots a nil-bearer client), so a bearer issued after launch is used
/// without relaunch. Subscribe (which requires auth) is gated on `credentialState == .present`.
@MainActor
final class SearchViewModel: ObservableObject {
    @Published var flightNumber: String = ""
    @Published var date: String = ""
    @Published private(set) var results: [NormalizedFlight] = []
    @Published private(set) var errorMessage: String?
    @Published private(set) var isBusy: Bool = false

    private let session: DeviceSession

    init(session: DeviceSession) {
        self.session = session
    }

    /// Flight search is unauthenticated — it only needs a configured backend.
    func search() async {
        guard let client = session.makeClient() else { errorMessage = "Backend not configured."; return }
        let number = flightNumber.trimmingCharacters(in: .whitespaces)
        guard !number.isEmpty, !date.isEmpty else { errorMessage = "Enter a flight number and date."; return }
        isBusy = true
        defer { isBusy = false }
        do {
            results = try await client.searchFlights(flightNumber: number, date: date)
            errorMessage = results.isEmpty ? "No flights found." : nil
        } catch {
            errorMessage = "Search failed. Try again."
        }
    }

    /// Subscribe requires a bearer → gate on `.present`; surface a retryable message otherwise.
    func subscribe(to flight: NormalizedFlight) async -> Bool {
        guard case .present = session.credentialState, let client = session.makeClient() else {
            errorMessage = "Finishing device setup — try again in a moment."
            return false
        }
        do {
            _ = try await client.createSubscription(flightNumber: flight.flightIata,
                                                    date: flight.departure.scheduledLocalDate)
            return true
        } catch {
            errorMessage = "Could not subscribe. Try again."
            return false
        }
    }
}
