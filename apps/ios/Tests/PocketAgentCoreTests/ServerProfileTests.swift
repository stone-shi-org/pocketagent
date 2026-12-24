import XCTest
@testable import PocketAgentCore

final class ServerProfileTests: XCTestCase {
    func testNormalizesTrailingSlashesAndCase() throws {
        XCTAssertEqual(
            try ServerURLNormalizer.normalize("  HTTPS://Hub.Example.COM/  "),
            "https://hub.example.com"
        )
        XCTAssertEqual(
            try ServerURLNormalizer.normalize("http://MyServer.LOCAL:8787///"),
            "http://myserver.local:8787"
        )
        XCTAssertEqual(
            try ServerURLNormalizer.normalize("https://example.com/pocket/"),
            "https://example.com/pocket"
        )
        XCTAssertEqual(
            try ServerURLNormalizer.normalize("https://example.com/pocket///"),
            "https://example.com/pocket"
        )
    }

    func testPreservesCustomPortsAndStripsDefaultPorts() throws {
        XCTAssertEqual(
            try ServerURLNormalizer.normalize("https://hub.example.com:8443/"),
            "https://hub.example.com:8443"
        )
        XCTAssertEqual(
            try ServerURLNormalizer.normalize("http://192.168.1.42:8787"),
            "http://192.168.1.42:8787"
        )
        XCTAssertEqual(
            try ServerURLNormalizer.normalize("https://hub.example.com:443"),
            "https://hub.example.com"
        )
        XCTAssertEqual(
            try ServerURLNormalizer.normalize("http://homesrv.local:80/"),
            "http://homesrv.local"
        )
        // Cross-protocol non-default ports are preserved.
        XCTAssertEqual(
            try ServerURLNormalizer.normalize("http://homesrv.local:443"),
            "http://homesrv.local:443"
        )
        XCTAssertEqual(
            try ServerURLNormalizer.normalize("https://homesrv.local:80"),
            "https://homesrv.local:80"
        )
    }

    func testSupportsIPv6Literals() throws {
        XCTAssertEqual(
            try ServerURLNormalizer.normalize("http://[::1]:8787/"),
            "http://[::1]:8787"
        )
        XCTAssertEqual(
            try ServerURLNormalizer.normalize("https://[FD7A:115C:A1E0::1]:443/"),
            "https://[fd7a:115c:a1e0::1]"
        )
    }

    func testRejectsInvalidURLsAndSchemes() {
        XCTAssertThrowsError(try ServerURLNormalizer.normalize("")) { error in
            XCTAssertEqual(error as? ServerURLValidationError, .empty)
        }
        XCTAssertThrowsError(try ServerURLNormalizer.normalize("   \n\t ")) { error in
            XCTAssertEqual(error as? ServerURLValidationError, .empty)
        }
        XCTAssertThrowsError(try ServerURLNormalizer.normalize("192.168.1.10:8787")) { error in
            XCTAssertEqual(error as? ServerURLValidationError, .missingScheme)
        }
        XCTAssertThrowsError(try ServerURLNormalizer.normalize("hub.example.com")) { error in
            XCTAssertEqual(error as? ServerURLValidationError, .missingScheme)
        }
        for bad in ["ftp://example.com", "ws://example.com:8787", "wss://example.com", "file:///etc/hosts", "javascript:alert(1)", "data:text/html,hi"] {
            XCTAssertThrowsError(try ServerURLNormalizer.normalize(bad), "Expected failure for \(bad)") { error in
                guard case .unsupportedScheme = error as? ServerURLValidationError else {
                    return XCTFail("Expected unsupportedScheme for \(bad), got \(error)")
                }
            }
        }
        XCTAssertThrowsError(try ServerURLNormalizer.normalize("https://")) { error in
            XCTAssertEqual(error as? ServerURLValidationError, .missingHost)
        }
        XCTAssertThrowsError(try ServerURLNormalizer.normalize("https://user:pass@example.com")) { error in
            XCTAssertEqual(error as? ServerURLValidationError, .credentialsNotAllowed)
        }
        XCTAssertThrowsError(try ServerURLNormalizer.normalize("https://example.com?token=abc")) { error in
            XCTAssertEqual(error as? ServerURLValidationError, .queryOrFragmentNotAllowed)
        }
        XCTAssertThrowsError(try ServerURLNormalizer.normalize("https://example.com/#/notes")) { error in
            XCTAssertEqual(error as? ServerURLValidationError, .queryOrFragmentNotAllowed)
        }
        XCTAssertThrowsError(try ServerURLNormalizer.normalize("http://example.com:0")) { error in
            XCTAssertEqual(error as? ServerURLValidationError, .invalidPort)
        }
        XCTAssertThrowsError(try ServerURLNormalizer.normalize("http://example.com:70000")) { error in
            XCTAssertEqual(error as? ServerURLValidationError, .invalidPort)
        }
        XCTAssertThrowsError(try ServerURLNormalizer.normalize("http://example.com:")) { error in
            XCTAssertEqual(error as? ServerURLValidationError, .invalidPort)
        }
        XCTAssertThrowsError(try ServerURLNormalizer.normalize("https://bad host.com")) { error in
            XCTAssertEqual(error as? ServerURLValidationError, .invalidURL)
        }
    }

    func testDefaultDisplayNameAndProfileProperties() throws {
        let withPort = try ServerProfile(name: "  ", urlString: "http://192.168.1.5:8787/")
        XCTAssertEqual(withPort.name, "192.168.1.5:8787")
        XCTAssertEqual(withPort.urlString, "http://192.168.1.5:8787")
        XCTAssertTrue(withPort.isPlainHTTP)
        XCTAssertTrue(withPort.isLocalNetworkHost)

        let custom = try ServerProfile(name: "  Home Hub  ", urlString: "https://hub.example.com/")
        XCTAssertEqual(custom.name, "Home Hub")
        XCTAssertFalse(custom.isPlainHTTP)
        XCTAssertFalse(custom.isLocalNetworkHost)
    }

    func testLocalNetworkClassifier() {
        XCTAssertTrue(LocalNetworkClassifier.isLoopback(host: "localhost"))
        XCTAssertTrue(LocalNetworkClassifier.isLoopback(host: "127.0.0.1"))
        XCTAssertTrue(LocalNetworkClassifier.isLoopback(host: "::1"))
        XCTAssertFalse(LocalNetworkClassifier.isLoopback(host: "192.168.1.1"))

        // Hosts covered by Apple's NSAllowsLocalNetworking: loopback, local/Tailscale
        // IP literals, unqualified hostnames, and `.local` (mDNS).
        for local in [
            "localhost", "127.0.0.1", "::1",
            "10.0.0.5", "172.16.0.1", "172.31.255.254", "192.168.0.10",
            "100.64.0.1", "100.127.255.254", "169.254.1.2",
            "homesrv", "homesrv.local",
            "fd7a:115c:a1e0::1", "fe80::1",
        ] {
            XCTAssertTrue(LocalNetworkClassifier.isLocalNetwork(host: local), "Expected local for \(local)")
            XCTAssertFalse(LocalNetworkClassifier.isATSBlockedPrivateDomain(host: local), "Did not expect ATS-blocked private domain for \(local)")
        }

        // Qualified private/VPN suffixes are NOT exempted by NSAllowsLocalNetworking.
        for privateQualified in [
            "box.tailnet.ts.net",
            "homesrv.lan",
            "router.home",
            "nas.home.arpa",
            "hub.internal",
        ] {
            XCTAssertFalse(LocalNetworkClassifier.isLocalNetwork(host: privateQualified), "Expected ATS-restricted for \(privateQualified)")
            XCTAssertTrue(LocalNetworkClassifier.isATSBlockedPrivateDomain(host: privateQualified), "Expected private ATS-blocked domain for \(privateQualified)")
        }
        XCTAssertTrue(LocalNetworkClassifier.isTailscaleDomain(host: "box.tailnet.ts.net"))
        XCTAssertFalse(LocalNetworkClassifier.isTailscaleDomain(host: "homesrv.lan"))
        XCTAssertFalse(LocalNetworkClassifier.isLocalNetwork(host: ".local"))
        XCTAssertFalse(LocalNetworkClassifier.isLocalNetwork(host: ""))

        for remote in ["hub.example.com", "app.localhost", "8.8.8.8", "172.32.0.1", "100.128.0.1", "1.1.1.1", "2606:4700:4700::1111"] {
            XCTAssertFalse(LocalNetworkClassifier.isLocalNetwork(host: remote), "Expected remote for \(remote)")
        }
    }
}
