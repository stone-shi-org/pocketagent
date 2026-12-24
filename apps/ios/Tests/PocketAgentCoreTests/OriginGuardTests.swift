import XCTest
@testable import PocketAgentCore

final class OriginGuardTests: XCTestCase {
    func testExactOriginMatchIncludingDefaultPortEquivalence() throws {
        let httpsGuard = try XCTUnwrap(OriginGuard(allowedURLString: "https://hub.example.com"))
        XCTAssertTrue(httpsGuard.isAllowed(url: URL(string: "https://hub.example.com"), isMainFrame: true))
        XCTAssertTrue(httpsGuard.isAllowed(url: URL(string: "https://hub.example.com/sessions/1#/notes"), isMainFrame: true))
        XCTAssertTrue(httpsGuard.isAllowed(url: URL(string: "HTTPS://HUB.EXAMPLE.COM:443/"), isMainFrame: true))

        let httpGuard = try XCTUnwrap(OriginGuard(allowedURLString: "http://192.168.1.50"))
        XCTAssertTrue(httpGuard.isAllowed(url: URL(string: "http://192.168.1.50:80/"), isMainFrame: true))
    }

    func testRejectsSchemeHostSubdomainAndPortMismatches() throws {
        let guardObj = try XCTUnwrap(OriginGuard(allowedURLString: "https://hub.example.com:8443"))

        // Scheme downgrade
        XCTAssertFalse(guardObj.isAllowed(url: URL(string: "http://hub.example.com:8443"), isMainFrame: true))
        // Port mismatch
        XCTAssertFalse(guardObj.isAllowed(url: URL(string: "https://hub.example.com"), isMainFrame: true))
        XCTAssertFalse(guardObj.isAllowed(url: URL(string: "https://hub.example.com:443"), isMainFrame: true))
        XCTAssertFalse(guardObj.isAllowed(url: URL(string: "https://hub.example.com:8444"), isMainFrame: true))
        // Subdomain & suffix spoofing
        XCTAssertFalse(guardObj.isAllowed(url: URL(string: "https://evil.hub.example.com:8443"), isMainFrame: true))
        XCTAssertFalse(guardObj.isAllowed(url: URL(string: "https://hub.example.com.evil.com:8443"), isMainFrame: true))
        XCTAssertFalse(guardObj.isAllowed(url: URL(string: "https://nothub.example.com:8443"), isMainFrame: true))
        XCTAssertFalse(guardObj.isAllowed(url: URL(string: "https://example.com:8443"), isMainFrame: true))
        // Non-web schemes
        XCTAssertFalse(guardObj.isAllowed(url: URL(string: "about:blank"), isMainFrame: true))
        XCTAssertFalse(guardObj.isAllowed(url: URL(string: "file:///etc/hosts"), isMainFrame: true))
        XCTAssertFalse(guardObj.isAllowed(url: nil, isMainFrame: true))
    }

    func testAlwaysRejectsSubframesEvenOnSameOrigin() throws {
        let guardObj = try XCTUnwrap(OriginGuard(allowedURLString: "https://hub.example.com"))
        XCTAssertFalse(guardObj.isAllowed(url: URL(string: "https://hub.example.com"), isMainFrame: false))
        XCTAssertFalse(guardObj.isAllowed(scheme: "https", host: "hub.example.com", port: 443, isMainFrame: false))
        XCTAssertTrue(guardObj.isSameOriginNavigation(url: URL(string: "https://hub.example.com/api/docs/preview")))
        XCTAssertFalse(guardObj.isSameOriginNavigation(url: URL(string: "https://other.example.com")))
    }

    func testMediaCapturePermissionBoundary() throws {
        let httpsGuard = try XCTUnwrap(OriginGuard(allowedURLString: "https://hub.example.com"))

        // WebKit passes port 0 to indicate the scheme's default port.
        XCTAssertTrue(httpsGuard.shouldGrantMediaPermission(
            securityOriginScheme: "https",
            host: "hub.example.com",
            port: 0,
            isMainFrame: true,
            frameURL: URL(string: "https://hub.example.com/#/notes")
        ))
        XCTAssertTrue(httpsGuard.shouldGrantMediaPermission(
            securityOriginScheme: "https",
            host: "hub.example.com",
            port: 443,
            isMainFrame: true,
            frameURL: URL(string: "https://hub.example.com/")
        ))

        // Reject subframes, mismatched ports, negative ports, opaque/about:blank frames.
        XCTAssertFalse(httpsGuard.shouldGrantMediaPermission(
            securityOriginScheme: "https",
            host: "hub.example.com",
            port: 0,
            isMainFrame: false,
            frameURL: URL(string: "https://hub.example.com/embed")
        ))
        XCTAssertFalse(httpsGuard.shouldGrantMediaPermission(
            securityOriginScheme: "https",
            host: "hub.example.com",
            port: 8443,
            isMainFrame: true,
            frameURL: URL(string: "https://hub.example.com:8443/")
        ))
        XCTAssertFalse(httpsGuard.shouldGrantMediaPermission(
            securityOriginScheme: "https",
            host: "hub.example.com",
            port: -1,
            isMainFrame: true,
            frameURL: URL(string: "https://hub.example.com/")
        ))
        XCTAssertFalse(httpsGuard.shouldGrantMediaPermission(
            securityOriginScheme: "https",
            host: "hub.example.com",
            port: 0,
            isMainFrame: true,
            frameURL: URL(string: "about:blank")
        ))

        // Custom-port server rejects default port (0).
        let customGuard = try XCTUnwrap(OriginGuard(allowedURLString: "http://192.168.1.5:8787"))
        XCTAssertFalse(customGuard.shouldGrantMediaPermission(
            securityOriginScheme: "http",
            host: "192.168.1.5",
            port: 0,
            isMainFrame: true,
            frameURL: URL(string: "http://192.168.1.5/")
        ))
        XCTAssertTrue(customGuard.shouldGrantMediaPermission(
            securityOriginScheme: "http",
            host: "192.168.1.5",
            port: 8787,
            isMainFrame: true,
            frameURL: URL(string: "http://192.168.1.5:8787/")
        ))
    }
}
