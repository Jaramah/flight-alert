import XCTest
@testable import FlightAlert

@MainActor
final class RegistrationTests: XCTestCase {
    override func setUp() { StubURLProtocol.reset() }
    override func tearDown() { StubURLProtocol.reset() }

    private func session() -> DeviceSession {
        DeviceSession(baseURLOverride: URL(string: "https://api.example.com")!,
                      keychain: inMemoryKeychain(),
                      urlSession: StubURLProtocol.session())
    }

    /// Failure → visible error → retry → bearer issuance → authenticated list, no relaunch.
    func testRegistrationFailureThenRetrySucceeds() async {
        final class Flag { var succeed = false }
        let flag = Flag()
        StubURLProtocol.handler = { req in
            if req.url!.path.contains("/v1/devices") {
                return flag.succeed
                    ? (201, Data("{\"deviceId\":\"d\",\"deviceToken\":\"bearer-1\"}".utf8))
                    : (500, Data("{}".utf8))
            }
            if req.url!.path.contains("/v1/subscriptions") {
                guard req.value(forHTTPHeaderField: "Authorization") == "Bearer bearer-1" else { return (401, Data("{}".utf8)) }
                return (200, Data("{\"subscriptions\":[]}".utf8))
            }
            return (404, Data())
        }
        let s = session()

        // APNs token arrives → backend upload FAILS → visible, retryable error, no bearer.
        await s.registerAPNsToken(Data([0xAA, 0xBB, 0xCC, 0xDD]))
        XCTAssertEqual(s.registrationState, .failed("Couldn’t complete setup. Tap retry."))
        XCTAssertNil(s.deviceToken)

        // Retry (backend now healthy) → bearer issued; did NOT need to re-request APNs.
        flag.succeed = true
        var requestedAPNs = false
        await s.retryRegistration { requestedAPNs = true }
        XCTAssertFalse(requestedAPNs)
        XCTAssertEqual(s.registrationState, .registered)
        XCTAssertEqual(s.deviceToken, "bearer-1")

        // List now works without relaunch (authenticated).
        let vm = UpcomingViewModel(session: s)
        await vm.load()
        XCTAssertNil(vm.errorMessage)
    }

    /// Once registered, a repeat token callback does not re-register (idempotent, no overlap).
    func testAlreadyRegisteredIsIdempotent() async {
        StubURLProtocol.handler = { _ in (201, Data("{\"deviceId\":\"d\",\"deviceToken\":\"b\"}".utf8)) }
        let s = session()
        await s.registerAPNsToken(Data([1, 2, 3, 4]))
        XCTAssertEqual(s.registrationState, .registered)
        let before = StubURLProtocol.recorded.filter { $0.method == "POST" && $0.path.contains("/v1/devices") }.count
        await s.registerAPNsToken(Data([1, 2, 3, 4]))
        let after = StubURLProtocol.recorded.filter { $0.method == "POST" && $0.path.contains("/v1/devices") }.count
        XCTAssertEqual(before, after, "no duplicate registration once registered")
    }

    /// When APNs itself failed (no token), retry re-requests APNs rather than uploading.
    func testAPNsFailureRetryRequestsAPNsAgain() async {
        let s = session()
        s.registrationFailedAPNs()
        XCTAssertEqual(s.registrationState, .failed("Couldn’t register for notifications."))
        var requested = false
        await s.retryRegistration { requested = true }
        XCTAssertTrue(requested, "no token yet → retry re-requests APNs registration")
    }
}
