import Foundation
import Security
@testable import FlightAlert

/// An in-memory-backed KeychainStore so a DeviceSession starts `.missing` and `store()` works.
func inMemoryKeychain() -> KeychainStore {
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

/// A URLProtocol that returns canned responses so view models / the API client can be tested
/// deterministically without a live backend (no hardcoded success in the app itself).
final class StubURLProtocol: URLProtocol {
    /// (statusCode, body) resolver keyed off the request. Set per test.
    static var handler: ((URLRequest) -> (Int, Data))?
    /// Records the requests seen (method + path + body + Authorization), for assertions.
    static var recorded: [(method: String, path: String, body: Data?, authorization: String?)] = []

    static func reset() {
        handler = nil
        recorded = []
    }

    static func session() -> URLSession {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StubURLProtocol.self]
        return URLSession(configuration: config)
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let bodyData = request.httpBody ?? request.httpBodyStream.map { stream -> Data in
            stream.open(); defer { stream.close() }
            var data = Data()
            let bufSize = 4096
            let buffer = UnsafeMutablePointer<UInt8>.allocate(capacity: bufSize)
            defer { buffer.deallocate() }
            while stream.hasBytesAvailable {
                let read = stream.read(buffer, maxLength: bufSize)
                if read <= 0 { break }
                data.append(buffer, count: read)
            }
            return data
        }
        Self.recorded.append((request.httpMethod ?? "GET", request.url?.path ?? "", bodyData,
                              request.value(forHTTPHeaderField: "Authorization")))

        guard let handler = Self.handler else {
            client?.urlProtocol(self, didFailWithError: URLError(.badServerResponse))
            return
        }
        let (status, data) = handler(request)
        let response = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: "HTTP/1.1", headerFields: nil)!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: data)
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}
