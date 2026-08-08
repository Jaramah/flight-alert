import XCTest
@testable import FlightAlert

private let flightJSON = """
{
  "id":"BA286:SFO:2026-08-28","provider":"mock","providerRef":"MOCK-1",
  "flightIata":"BA286","flightIcao":null,"airlineIata":"BA","status":"scheduled",
  "departure":{"airportIata":"SFO","terminal":"I","gate":"A10","scheduledUtc":"2026-08-28T18:00:00.000Z","estimatedUtc":null,"actualUtc":null,"delayMinutes":null,"scheduledLocalDate":"2026-08-28","timezone":"America/Los_Angeles"},
  "arrival":{"airportIata":"LHR","terminal":null,"gate":null,"scheduledUtc":"2026-08-29T02:00:00.000Z","estimatedUtc":null,"actualUtc":null,"delayMinutes":null,"scheduledLocalDate":"2026-08-28","timezone":"Europe/London"},
  "sourceUpdatedAt":"2026-08-28T17:00:00.000Z","sourceSequence":0,"observedAt":"2026-08-28T17:00:00.000Z"
}
"""

@MainActor
final class ViewModelTests: XCTestCase {
    override func setUp() { StubURLProtocol.reset() }
    override func tearDown() { StubURLProtocol.reset() }

    private func client() -> APIClient {
        APIClient(baseURL: URL(string: "https://api.example.com")!, deviceToken: "tok", session: StubURLProtocol.session())
    }

    func testSearchPopulatesResults() async {
        StubURLProtocol.handler = { _ in (200, Data("{\"results\":[\(flightJSON)]}".utf8)) }
        let vm = SearchViewModel(client: client())
        vm.flightNumber = "BA286"
        vm.date = "2026-08-28"
        await vm.search()
        XCTAssertEqual(vm.results.count, 1)
        XCTAssertEqual(vm.results.first?.flightIata, "BA286")
        XCTAssertNil(vm.errorMessage)
        // The request went to the search endpoint with the query.
        XCTAssertTrue(StubURLProtocol.recorded.contains { $0.path.contains("/v1/flights/search") })
    }

    func testSubscribePostsToSubscriptions() async {
        StubURLProtocol.handler = { _ in
            (201, Data("{\"subscription\":{\"id\":\"sub1\",\"flightId\":\"BA286:SFO:2026-08-28\",\"active\":true,\"flight\":\(flightJSON)},\"flight\":\(flightJSON)}".utf8))
        }
        let vm = SearchViewModel(client: client())
        let decoded = try! JSONDecoder().decode(NormalizedFlight.self, from: Data(flightJSON.utf8))
        let ok = await vm.subscribe(to: decoded)
        XCTAssertTrue(ok)
        let post = StubURLProtocol.recorded.first { $0.method == "POST" && $0.path.contains("/v1/subscriptions") }
        XCTAssertNotNil(post)
        let bodyString = String(data: post?.body ?? Data(), encoding: .utf8) ?? ""
        XCTAssertTrue(bodyString.contains("BA286"), "subscribe body carries the flight number")
    }

    func testSearchWithoutBackendSurfacesError() async {
        let vm = SearchViewModel(client: nil)
        vm.flightNumber = "BA286"; vm.date = "2026-08-28"
        await vm.search()
        XCTAssertTrue(vm.results.isEmpty)
        XCTAssertEqual(vm.errorMessage, "Backend not configured.")
    }

    func testUpcomingLoadsSubscriptions() async {
        StubURLProtocol.handler = { _ in
            (200, Data("{\"subscriptions\":[{\"id\":\"sub1\",\"flightId\":\"BA286:SFO:2026-08-28\",\"active\":true,\"flight\":\(flightJSON)}]}".utf8))
        }
        let vm = UpcomingViewModel(client: client())
        await vm.load()
        XCTAssertEqual(vm.subscriptions.count, 1)
        XCTAssertEqual(vm.subscriptions.first?.flight?.flightIata, "BA286")
        XCTAssertNil(vm.errorMessage)
    }

    func testUpcomingSurfacesServerError() async {
        StubURLProtocol.handler = { _ in (500, Data("{}".utf8)) }
        let vm = UpcomingViewModel(client: client())
        await vm.load()
        XCTAssertTrue(vm.subscriptions.isEmpty)
        XCTAssertNotNil(vm.errorMessage)
    }
}
