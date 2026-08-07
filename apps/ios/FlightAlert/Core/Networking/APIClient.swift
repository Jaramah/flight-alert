import Foundation

/// Talks to our backend only. The flight-data vendor key never reaches the device.
struct APIClient {
    let baseURL: URL
    /// Device-scoped bearer token issued by POST /v1/devices.
    var deviceToken: String?
    var session: URLSession = .shared

    enum APIError: Error {
        case badStatus(Int)
        case decoding(Error)
    }

    /// GET /v1/flights/search — normalized candidates for a flight number or route + date.
    func searchFlights(flightNumber: String, date: String) async throws -> [NormalizedFlight] {
        var comps = URLComponents(url: baseURL.appendingPathComponent("v1/flights/search"),
                                  resolvingAgainstBaseURL: false)!
        comps.queryItems = [
            URLQueryItem(name: "flightNumber", value: flightNumber),
            URLQueryItem(name: "date", value: date),
        ]
        let response: SearchResponse = try await get(comps.url!)
        return response.results
    }

    private func get<T: Decodable>(_ url: URL) async throws -> T {
        var request = URLRequest(url: url)
        if let deviceToken {
            request.setValue("Bearer \(deviceToken)", forHTTPHeaderField: "Authorization")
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
