import Foundation

/// Talks to our backend only. The flight-data vendor key never reaches the device.
struct APIClient {
    let baseURL: URL
    /// Device-scoped bearer token issued by POST /v1/devices. High-entropy secret, not the
    /// APNs token — the server stores only its hash.
    var deviceToken: String?
    var session: URLSession = .shared

    enum APIError: Error {
        case badStatus(Int)
        case decoding(Error)
    }

    struct RegisterDeviceRequest: Encodable {
        let apnsToken: String
        let environment: String  // "sandbox" | "production"
    }

    struct RegisterDeviceResponse: Decodable {
        let deviceToken: String
    }

    /// Placeholder body type for requests that carry no payload (e.g. GET).
    private struct EmptyBody: Encodable {}

    /// POST /v1/devices — register/refresh the APNs token, receive the device bearer token.
    func registerDevice(apnsToken: String, environment: String) async throws -> String {
        let url = baseURL.appendingPathComponent("v1/devices")
        let body = RegisterDeviceRequest(apnsToken: apnsToken, environment: environment)
        let response: RegisterDeviceResponse = try await send(url, method: "POST", body: body)
        return response.deviceToken
    }

    /// GET /v1/flights/search — normalized candidates for a flight number or route + date.
    func searchFlights(flightNumber: String, date: String) async throws -> [NormalizedFlight] {
        var comps = URLComponents(url: baseURL.appendingPathComponent("v1/flights/search"),
                                  resolvingAgainstBaseURL: false)!
        comps.queryItems = [
            URLQueryItem(name: "flightNumber", value: flightNumber),
            URLQueryItem(name: "date", value: date),
        ]
        let response: SearchResponse = try await send(comps.url!, method: "GET", body: Optional<EmptyBody>.none)
        return response.results
    }

    struct CreateSubscriptionRequest: Encodable {
        let flightNumber: String
        let date: String
    }

    /// POST /v1/subscriptions — start tracking a flight (auth required).
    func createSubscription(flightNumber: String, date: String) async throws -> CreateSubscriptionResponse {
        let url = baseURL.appendingPathComponent("v1/subscriptions")
        return try await send(url, method: "POST", body: CreateSubscriptionRequest(flightNumber: flightNumber, date: date))
    }

    /// GET /v1/subscriptions — this device's tracked flights (auth required).
    func listSubscriptions() async throws -> [SubscriptionSummary] {
        let url = baseURL.appendingPathComponent("v1/subscriptions")
        let response: SubscriptionsResponse = try await send(url, method: "GET", body: Optional<EmptyBody>.none)
        return response.subscriptions
    }

    private func send<Body: Encodable, T: Decodable>(
        _ url: URL,
        method: String,
        body: Body?
    ) async throws -> T {
        var request = URLRequest(url: url)
        request.httpMethod = method
        if let deviceToken {
            request.setValue("Bearer \(deviceToken)", forHTTPHeaderField: "Authorization")
        }
        if let body {
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONEncoder().encode(body)
        }
        let (data, response) = try await session.data(for: request)
        guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
            throw APIError.badStatus((response as? HTTPURLResponse)?.statusCode ?? -1)
        }
        do {
            return try JSONDecoder().decode(T.self, from: data)
        } catch {
            throw APIError.decoding(error)
        }
    }
}
