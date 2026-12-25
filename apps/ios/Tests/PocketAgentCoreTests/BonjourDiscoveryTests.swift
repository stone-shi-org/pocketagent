import XCTest
@testable import PocketAgentCore

final class BonjourDiscoveryTests: XCTestCase {
    func testParsesStandardPocketAgentTXTRecordAndNormalizesURL() throws {
        let server = try BonjourDiscoveryParser.makeServer(
            serviceName: "homesrv (8787)",
            domain: "local.",
            host: "homesrv.local.",
            srvPort: 8787,
            txt: [
                "txtvers": "1",
                "role": "server",
                "version": "1.2.3",
                "proto": "14-14",
                "scheme": "http",
                "label": "  Home\tLab\nServer  ",
            ]
        )

        XCTAssertEqual(server.urlString, "http://homesrv.local:8787")
        XCTAssertEqual(server.role, .standalone)
        XCTAssertEqual(server.displayName, "Home Lab Server")
        XCTAssertEqual(server.version, "1.2.3")
        XCTAssertEqual(server.protocolRange, "14-14")
        XCTAssertEqual(server.scheme, "http")
        XCTAssertEqual(server.port, 8787)
    }

    func testParsesHubRoleAndStripsDefaultHTTPSPortAndBracketsIPv6() throws {
        let hub = try BonjourDiscoveryParser.makeServer(
            serviceName: "office-hub",
            domain: "local.",
            host: "hub.local.",
            srvPort: 443,
            txt: [
                "role": "hub",
                "scheme": "HTTPS",
                "version": "2.0.0",
            ]
        )
        XCTAssertEqual(hub.urlString, "https://hub.local")
        XCTAssertEqual(hub.role, .hub)
        XCTAssertEqual(hub.displayName, "office-hub")

        let ipv6 = try BonjourDiscoveryParser.makeServer(
            serviceName: "ipv6-box",
            domain: "local.",
            host: "fd7a:115c:a1e0::1",
            srvPort: 8788,
            txt: ["role": "hub", "scheme": "http"]
        )
        XCTAssertEqual(ipv6.urlString, "http://[fd7a:115c:a1e0::1]:8788")

        // Falls back to TXT port when SRV port is omitted.
        let txtPortServer = try BonjourDiscoveryParser.makeServer(
            serviceName: "lan-box",
            domain: "local.",
            host: "192.168.1.42",
            srvPort: nil,
            txt: ["port": "8787"]
        )
        XCTAssertEqual(txtPortServer.urlString, "http://192.168.1.42:8787")
        XCTAssertEqual(txtPortServer.port, 8787)
    }

    func testParsesDataTXTDictionarySafely() throws {
        let parsed = try BonjourTXTRecordParser.parse(dataDictionary: [
            "role": Data("hub".utf8),
            "scheme": Data("https".utf8),
            "label": Data("Studio Hub".utf8),
            "version": Data("1.5.0".utf8),
            "proto": Data("14-15".utf8),
        ])
        XCTAssertEqual(parsed.role, .hub)
        XCTAssertEqual(parsed.scheme, "https")
        XCTAssertEqual(parsed.label, "Studio Hub")
        XCTAssertEqual(parsed.version, "1.5.0")
        XCTAssertEqual(parsed.protocolRange, "14-15")
    }

    func testRejectsUnsafeSchemesInTXTAndURLNormalizer() {
        for unsafeScheme in ["javascript", "file", "ftp", "data", "ws", "wss", "ssh"] {
            XCTAssertThrowsError(
                try BonjourTXTRecordParser.parse(stringDictionary: ["scheme": unsafeScheme]),
                "Expected unsafeScheme for \(unsafeScheme)"
            ) { error in
                XCTAssertEqual(error as? BonjourDiscoveryError, .unsafeScheme(unsafeScheme))
            }

            XCTAssertThrowsError(
                try BonjourURLNormalizer.buildServerURL(scheme: unsafeScheme, host: "192.168.1.5", port: 8787),
                "Expected unsafeScheme for \(unsafeScheme)"
            ) { error in
                XCTAssertEqual(error as? BonjourDiscoveryError, .unsafeScheme(unsafeScheme))
            }
        }
    }

    func testRejectsInvalidPortsAndInjectedHosts() {
        for badPort in [-1, 0, 65536, 99999] {
            XCTAssertThrowsError(
                try BonjourURLNormalizer.buildServerURL(scheme: "http", host: "192.168.1.5", port: badPort)
            ) { error in
                XCTAssertEqual(error as? BonjourDiscoveryError, .invalidPort(badPort))
            }
        }

        for badTXTPort in ["0", "70000", "-80", "8787/evil", "abc"] {
            XCTAssertThrowsError(
                try BonjourTXTRecordParser.parse(stringDictionary: ["port": badTXTPort]),
                "Expected invalidPortValue for \(badTXTPort)"
            ) { error in
                XCTAssertEqual(error as? BonjourDiscoveryError, .invalidPortValue(badTXTPort))
            }
        }

        let hostileHosts = [
            "",
            "   ",
            "user:pass@192.168.1.5",
            "192.168.1.5/admin",
            "192.168.1.5\\evil",
            "192.168.1.5?token=1",
            "192.168.1.5#frag",
            "fe80::1%en0",
            "bad host.local",
            "bad\nhost.local",
            "a..b.local",
        ]
        for host in hostileHosts {
            XCTAssertThrowsError(
                try BonjourURLNormalizer.buildServerURL(scheme: "http", host: host, port: 8787),
                "Expected rejection for hostile host \(host)"
            ) { error in
                XCTAssertEqual(error as? BonjourDiscoveryError, .invalidHost(host))
            }
        }
    }

    func testCapsOversizedTXTLabelByUnicodeScalars() throws {
        let longLabel = String(repeating: "A", count: 200)
        let parsed = try BonjourTXTRecordParser.parse(stringDictionary: ["label": longLabel])
        XCTAssertEqual(parsed.label?.unicodeScalars.count, BonjourDiscoveryConstants.maxDisplayLabelLength)
    }
}
