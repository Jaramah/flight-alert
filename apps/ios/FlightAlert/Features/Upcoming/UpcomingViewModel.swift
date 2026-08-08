import Foundation

/// Loads the device's tracked flights from the backend for the Upcoming list.
@MainActor
final class UpcomingViewModel: ObservableObject {
    @Published private(set) var subscriptions: [SubscriptionSummary] = []
    @Published private(set) var errorMessage: String?
    @Published private(set) var isLoading: Bool = false

    private let client: APIClient?

    init(client: APIClient?) {
        self.client = client
    }

    func load() async {
        guard let client else { errorMessage = "Backend not configured."; return }
        isLoading = true
        defer { isLoading = false }
        do {
            subscriptions = try await client.listSubscriptions()
            errorMessage = nil
        } catch {
            errorMessage = "Could not load your flights."
        }
    }
}
