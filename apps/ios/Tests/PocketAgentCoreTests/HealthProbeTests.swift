import XCTest
@testable import PocketAgentCore

private struct MockTransport: HTTPTransport {
    let handler: @Sendable (URLRequest) async throws -> (Data, HTTPURLResponse)

    func data(for request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        try await handler(request)
    }
}

private func makeResponse(url: URL, statusCode: Int) -> HTTPURLResponse {
    HTTPURLResponse(url: url, statusCode: statusCode, httpVersion: "HTTP/1.1", headerFields: nil)!
}

final class HealthProbeTests: XCTestCase {
    func testDecodesStandaloneServerAndIgnoresUnknownFields() async throws {
        let transport = MockTransport { request in
            let url = request.url!
            if url.path == "/health" {
                let json = """
                {"status":"ok","version":"0.1.0","protocol":{"min":1,"max":3},"uptimeSeconds":42.5,"futureField":"ignored"}
                """
                return (Data(json.utf8), makeResponse(url: url, statusCode: 200))
            }
            if url.path == "/api/auth/hub-bind" {
                return (Data("{}".utf8), makeResponse(url: url, statusCode: 404))
            }
            XCTFail("Unexpected request path: \(url.path)")
            return (Data(), makeResponse(url: url, statusCode: 500))
        }

        let client = HealthProbeClient(transport: transport)
        let result = await client.probe(rawURLString: "http://192.168.1.10:8787/")
        let success = try result.get()
        XCTAssertEqual(success.normalizedURLString, "http://192.168.1.10:8787")
        XCTAssertEqual(success.kind, .standalone)
        XCTAssertEqual(success.version, "0.1.0")
        XCTAssertEqual(success.protocolRange, ProtocolRange(min: 1, max: 3))
        XCTAssertEqual(success.transportNotice?.severity, .info)
        XCTAssertTrue(success.transportNotice?.message.contains("POCKETAGENT_COOKIE_SECURE=false") == true)
    }

    func testDetectsHubFromUnauthorizedHubBindEnvelope() async throws {
        let transport = MockTransport { request in
            let url = request.url!
            if url.path == "/health" {
                let json = """
                {"status":"ok","version":"0.1.0","protocol":{"min":1,"max":3},"uptimeSeconds":10}
                """
                return (Data(json.utf8), makeResponse(url: url, statusCode: 200))
            }
            let body = """
            {"error":{"code":"unauthorized","message":"Authentication required."}}
            """
            return (Data(body.utf8), makeResponse(url: url, statusCode: 401))
        }

        let client = HealthProbeClient(transport: transport)
        let success = try await client.probe(rawURLString: "https://hub.example.com").get()
        XCTAssertEqual(success.kind, .hub)
        XCTAssertNil(success.transportNotice)
    }

    func testSurfacesTLSErrorGuidance() async {
        let transport = MockTransport { _ in
            throw URLError(.serverCertificateUntrusted)
        }
        let client = HealthProbeClient(transport: transport)
        let result = await client.probe(rawURLString: "https://selfsigned.local")
        guard case .failure(let failure) = result else {
            return XCTFail("Expected TLS failure")
        }
        XCTAssertEqual(failure.kind, .tlsError)
        XCTAssertTrue(failure.guidance?.contains("Certificate Trust Settings") == true)
    }

    func testSurfacesATSAndRemoteHTTPWarning() async {
        let notice = TransportNotice.forURLString("http://public.example.com")
        XCTAssertEqual(notice?.severity, .warning)

        let transport = MockTransport { _ in
            throw URLError(.appTransportSecurityRequiresSecureConnection)
        }
        let client = HealthProbeClient(transport: transport)
        let result = await client.probe(rawURLString: "http://public.example.com")
        guard case .failure(let failure) = result else {
            return XCTFail("Expected ATS failure")
        }
        XCTAssertEqual(failure.kind, .atsBlocked)
    }

    func testWarnsOnPlainHTTPForATSBlockedPrivateDomains() async {
        let tsNotice = TransportNotice.forURLString("http://box.tailnet.ts.net:8787")
        XCTAssertEqual(tsNotice?.severity, .warning)
        XCTAssertTrue(tsNotice?.message.contains("tailscale serve") == true)
        XCTAssertTrue(tsNotice?.message.contains("100.x") == true)

        for url in [
            "http://homesrv.lan:8787",
            "http://router.home:8787",
            "http://nas.home.arpa:8787",
            "http://hub.internal:8787",
        ] {
            let notice = TransportNotice.forURLString(url)
            XCTAssertEqual(notice?.severity, .warning, "Expected warning for \(url)")
            XCTAssertTrue(notice?.message.contains("NSAllowsLocalNetworking") == true)
        }

        // Tailscale IP, unqualified MagicDNS short name, and .local remain info notices.
        for url in [
            "http://100.64.1.2:8787",
            "http://[fd7a:115c:a1e0::1]:8787",
            "http://homesrv:8787",
            "http://homesrv.local:8787",
        ] {
            let notice = TransportNotice.forURLString(url)
            XCTAssertEqual(notice?.severity, .info, "Expected info notice for \(url)")
        }

        // Tailored ATS error guidance on .ts.net and .lan failures.
        let atsTransport = MockTransport { _ in
            throw URLError(.appTransportSecurityRequiresSecureConnection)
        }
        let client = HealthProbeClient(transport: atsTransport)
        if case .failure(let tsFailure) = await client.probe(rawURLString: "http://box.tailnet.ts.net") {
            XCTAssertEqual(tsFailure.kind, .atsBlocked)
            XCTAssertTrue(tsFailure.guidance?.contains(".ts.net") == true)
        } else {
            XCTFail("Expected ATS failure for .ts.net")
        }
        if case .failure(let lanFailure) = await client.probe(rawURLString: "http://homesrv.lan") {
            XCTAssertEqual(lanFailure.kind, .atsBlocked)
            XCTAssertTrue(lanFailure.guidance?.contains(".lan") == true)
        } else {
            XCTFail("Expected ATS failure for .lan")
        }
    }

    func testDeepLinkParsing() {
        XCTAssertEqual(
            PocketAgentDeepLink.parse(URL(string: "pocketagent://switch")!),
            .openSwitcher
        )
        XCTAssertEqual(
            PocketAgentDeepLink.parse(URL(string: "pocketagent://connect?url=https%3A%2F%2Fhub.example.com%2F&name=Home")!),
            .prefillServer(urlString: "https://hub.example.com", name: "Home")
        )
        XCTAssertNil(PocketAgentDeepLink.parse(URL(string: "pocketagent://connect?url=javascript:alert(1)")!))
        XCTAssertNil(PocketAgentDeepLink.parse(URL(string: "https://hub.example.com")!))
    }
}
