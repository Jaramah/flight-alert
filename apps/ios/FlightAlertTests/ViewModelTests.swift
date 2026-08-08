import XCTest
import Security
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

/// In-memory Keychain backing so a DeviceSession starts `.missing` and `store()` works.
private func inMemoryKeychain() -> KeychainStore {
    final class Box { var data: Data? }
    let box = Box()
    var kc = KeychainStore()
    kc.remove = { _ in box.data = nil; return errSecSuccess }
    kc.add = { attrs, _ in box.data = (attrs as NSDictionary)[kSecValueData as String] as? Data; return errSecSuccess }
    kc.copy = { _, result in
        guard let d = box.data else { return errSecItemNotFound }
        result?.pointee = d as CFData
        return errSecSuccess
    }
    return kc
}

@MainActor
final class ViewModelTests: XCTestCase {
    override func setUp() { StubURLProtocol.reset() }
    override func tearDown() { StubURLProtocol.reset() }

    /// A session with a valid HTTPS backend, the stub URLSession, and an empty in-memory Keychain.
    private func session() -> DeviceSession {
        DeviceSession(baseURLOverride: URL(string: "https://api.example.com")!,
                      keychain: inMemoryKeychain(),
                      urlSession: StubURLProtocol.session())
    }

    func testSearchPopulatesResults() async {
        StubURLProtocol.handler = { _ in (200, Data("{\"results\":[\(flightJSON)]}".utf8)) }
        let vm = SearchViewModel(session: session())
        vm.flightNumber = "BA286"; vm.date = "2026-08-28"
        await vm.search()
        XCTAssertEqual(vm.results.count, 1)
        XCTAssertEqual(vm.results.first?.flightIata, "BA286")
        XCTAssertTrue(StubURLProtocol.recorded.contains { $0.path.contains("/v1/flights/search") })
    }

    func testSubscribeGatedUntilRegistered() async {
        StubURLProtocol.handler = { _ in (201, Data("{\"subscription\":{\"id\":\"s\",\"flightId\":\"f\",\"active\":true,\"flight\":\(flightJSON)},\"flight\":\(flightJSON)}".utf8)) }
        let s = session() // .missing (no bearer yet)
        let vm = SearchViewModel(session: s)
        let flight = try! JSONDecoder().decode(NormalizedFlight.self, from: Data(flightJSON.utf8))

        // Before registration → gated, no request made.
        let early = await vm.subscribe(to: flight)
        XCTAssertFalse(early)
        XCTAssertFalse(StubURLProtocol.recorded.contains { $0.method == "POST" })

        // After the bearer arrives → subscribe succeeds and carries the bearer.
        try! s.store(deviceToken: "bearer-abc")
        let ok = await vm.subscribe(to: flight)
        XCTAssertTrue(ok)
        let post = StubURLProtocol.recorded.first { $0.method == "POST" && $0.path.contains("/v1/subscriptions") }
        XCTAssertEqual(post?.authorization, "Bearer bearer-abc")
    }

    // End-to-end: launch with no bearer → registration issues one → list loads WITHOUT relaunch,
    // and no eager unauthenticated request was made before the bearer existed.
    func testLaunchThenBearerEnablesListWithoutRelaunch() async {
        StubURLProtocol.handler = { req in
            guard req.value(forHTTPHeaderField: "Authorization") == "Bearer bearer-xyz" else {
                return (401, Data("{\"error\":\"unauthorized\"}".utf8))
            }
            return (200, Data("{\"subscriptions\":[{\"id\":\"s1\",\"flightId\":\"BA286:SFO:2026-08-28\",\"active\":true,\"flight\":\(flightJSON)}]}".utf8))
        }
        let s = session()
        let vm = UpcomingViewModel(session: s)

        // Launch: no bearer → idle, NO network request.
        await vm.load()
        XCTAssertTrue(vm.subscriptions.isEmpty)
        XCTAssertFalse(StubURLProtocol.recorded.contains { $0.path.contains("/v1/subscriptions") },
                       "no eager unauthenticated request before the bearer exists")

        // Registration issues the bearer; reload succeeds without relaunch.
        try! s.store(deviceToken: "bearer-xyz")
        await vm.load()
        XCTAssertEqual(vm.subscriptions.count, 1)
        XCTAssertEqual(vm.subscriptions.first?.flight?.flightIata, "BA286")
        XCTAssertNil(vm.errorMessage)
    }

    func testUpcomingSurfacesServerError() async {
        StubURLProtocol.handler = { _ in (500, Data("{}".utf8)) }
        let s = session()
        try! s.store(deviceToken: "bearer")
        let vm = UpcomingViewModel(session: s)
        await vm.load()
        XCTAssertTrue(vm.subscriptions.isEmpty)
        XCTAssertNotNil(vm.errorMessage)
    }
}
