import Foundation

/// Loads the device's tracked flights. Requires a bearer, so it is gated on
/// `credentialState == .present`: before device registration issues a token it stays idle
/// (no eager unauthenticated request), and it loads once the bearer arrives — no relaunch.
@MainActor
final class UpcomingViewModel: ObservableObject {
    @Published private(set) var subscriptions: [SubscriptionSummary] = []
    @Published private(set) var errorMessage: String?
    @Published private(set) var isLoading: Bool = false

    private let session: DeviceSession

    init(session: DeviceSession) {
        self.session = session
    }

    func load() async {
        guard case .present = session.credentialState, let client = session.makeClient() else {
            // Not yet registered (or backend unconfigured): stay idle, don't hit the network.
            errorMessage = session.baseURL == nil ? "Backend not configured." : nil
            return
        }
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
