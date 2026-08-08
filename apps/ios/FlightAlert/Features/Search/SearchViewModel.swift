import Foundation

/// Drives flight search + subscribe against the backend. All network is via the injected
/// `APIClient` (nil when the backend URL is unconfigured → surfaced as an error, never a
/// hardcoded success).
@MainActor
final class SearchViewModel: ObservableObject {
    @Published var flightNumber: String = ""
    @Published var date: String = ""
    @Published private(set) var results: [NormalizedFlight] = []
    @Published private(set) var errorMessage: String?
    @Published private(set) var isBusy: Bool = false

    private let client: APIClient?

    init(client: APIClient?) {
        self.client = client
    }

    func search() async {
        guard let client else { errorMessage = "Backend not configured."; return }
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

    /// Subscribe to a flight. Returns true on success.
    func subscribe(to flight: NormalizedFlight) async -> Bool {
        guard let client else { errorMessage = "Backend not configured."; return false }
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
