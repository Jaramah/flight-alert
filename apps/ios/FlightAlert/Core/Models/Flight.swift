import Foundation

/// Codable DTOs mirroring the backend's normalized model (apps/server/src/domain/model.ts).
/// Keep these in sync with the server; they are the wire contract.

enum FlightStatus: String, Codable {
    case scheduled, active, landed, cancelled, diverted, unknown
}

struct Endpoint: Codable, Hashable {
    let airportIata: String
    let terminal: String?
    let gate: String?
    let scheduledUtc: String
    let estimatedUtc: String?
    let actualUtc: String?
    let delayMinutes: Int?
    let scheduledLocalDate: String
    let timezone: String
}

struct NormalizedFlight: Codable, Identifiable, Hashable {
    let id: String
    let provider: String
    let providerRef: String
    let flightIata: String
    let flightIcao: String?
    let airlineIata: String
    let status: FlightStatus
    let departure: Endpoint
    let arrival: Endpoint
    let sourceUpdatedAt: String
    let sourceSequence: Int?
    let observedAt: String
}

struct SearchResponse: Codable {
    let results: [NormalizedFlight]
}

/// A tracked subscription plus the flight's latest known state (nil until first observed).
struct SubscriptionSummary: Codable, Identifiable, Hashable {
    let id: String
    let flightId: String
    let active: Bool
    let flight: NormalizedFlight?
}

struct SubscriptionsResponse: Codable {
    let subscriptions: [SubscriptionSummary]
}

struct CreateSubscriptionResponse: Codable {
    let subscription: SubscriptionSummary
    let flight: NormalizedFlight
}
