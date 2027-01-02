import Foundation
import XCTest
@testable import PocketAgentCore

final class AppMetadataTests: XCTestCase {
    private let utc = TimeZone(identifier: "UTC")!
    private let pacific = TimeZone(identifier: "America/Los_Angeles")!
    private let tokyo = TimeZone(identifier: "Asia/Tokyo")!
    private let india = TimeZone(identifier: "Asia/Kolkata")!

    func testDisplayVersionCombinesShortVersionSevenCharShaAndBuildTimeInDeviceTimeZone() {
        let info: [String: Any] = [
            "CFBundleShortVersionString": "0.1.0",
            AppMetadata.gitShaInfoKey: "c658852",
            AppMetadata.buildTimeInfoKey: "2027-01-01 15:44 UTC",
        ]

        XCTAssertEqual(AppMetadata.shortVersion(from: info), "0.1.0")
        XCTAssertEqual(AppMetadata.gitSha(from: info), "c658852")

        // UTC stays UTC
        XCTAssertEqual(AppMetadata.buildTime(from: info, timeZone: utc), "2027-01-01 15:44 UTC")
        XCTAssertEqual(
            AppMetadata.displayVersion(from: info, timeZone: utc),
            "0.1.0 (c658852 · 2027-01-01 15:44 UTC)"
        )
        XCTAssertEqual(
            AppMetadata.aboutVersionDetail(from: info, timeZone: utc),
            "c658852 · 2027-01-01 15:44 UTC"
        )

        // America/Los_Angeles in winter (UTC-8 -> PST)
        XCTAssertEqual(AppMetadata.buildTime(from: info, timeZone: pacific), "2027-01-01 07:44 PST")
        XCTAssertEqual(
            AppMetadata.displayVersion(from: info, timeZone: pacific),
            "0.1.0 (c658852 · 2027-01-01 07:44 PST)"
        )
        XCTAssertEqual(
            AppMetadata.aboutVersionDetail(from: info, timeZone: pacific),
            "c658852 · 2027-01-01 07:44 PST"
        )

        // Date rollover forward in Asia/Tokyo (UTC+9 -> 2027-01-02 00:44)
        let tokyoStamp = AppMetadata.buildTime(from: info, timeZone: tokyo)
        XCTAssertNotNil(tokyoStamp)
        XCTAssertTrue(tokyoStamp?.hasPrefix("2027-01-02 00:44 ") == true, "Unexpected Tokyo stamp: \(String(describing: tokyoStamp))")
        XCTAssertEqual(
            DiagnosticsSanitizer.sanitizeVersion(AppMetadata.displayVersion(from: info, timeZone: tokyo)),
            AppMetadata.displayVersion(from: info, timeZone: tokyo)
        )

        // Half-hour offset in Asia/Kolkata (UTC+5:30 -> 2027-01-01 21:14)
        let indiaStamp = AppMetadata.buildTime(from: info, timeZone: india)
        XCTAssertNotNil(indiaStamp)
        XCTAssertTrue(indiaStamp?.hasPrefix("2027-01-01 21:14 ") == true, "Unexpected India stamp: \(String(describing: indiaStamp))")
        XCTAssertEqual(
            DiagnosticsSanitizer.sanitizeVersion(AppMetadata.displayVersion(from: info, timeZone: india)),
            AppMetadata.displayVersion(from: info, timeZone: india)
        )
    }

    func testConvertsDstAndIso8601TimestampsIntoDeviceTimeZone() {
        let summerInfo: [String: Any] = [
            "CFBundleShortVersionString": "0.1.0",
            AppMetadata.gitShaInfoKey: "c658852",
            AppMetadata.buildTimeInfoKey: "2027-07-01T15:44:00Z",
        ]

        // America/Los_Angeles in summer (UTC-7 -> PDT)
        XCTAssertEqual(AppMetadata.buildTime(from: summerInfo, timeZone: pacific), "2027-07-01 08:44 PDT")
        XCTAssertEqual(
            AppMetadata.displayVersion(from: summerInfo, timeZone: pacific),
            "0.1.0 (c658852 · 2027-07-01 08:44 PDT)"
        )
    }

    func testNormalizesFullHexShaToSevenLowercaseChars() {
        let info: [String: Any] = [
            "CFBundleShortVersionString": "1.2.3",
            AppMetadata.gitShaInfoKey: "C6588525A1B2C3D4E5F60718293A4B5C6D7E8F90",
            AppMetadata.buildTimeInfoKey: "2027-01-01 15:44 UTC",
        ]

        XCTAssertEqual(AppMetadata.gitSha(from: info), "c658852")
        XCTAssertEqual(
            AppMetadata.displayVersion(from: info, timeZone: pacific),
            "1.2.3 (c658852 · 2027-01-01 07:44 PST)"
        )
    }

    func testMissingOrUnexpandedPlaceholdersFallBackGracefully() {
        let unexpanded: [String: Any] = [
            "CFBundleShortVersionString": "$(MARKETING_VERSION)",
            AppMetadata.gitShaInfoKey: "$(POCKETAGENT_GIT_SHA)",
            AppMetadata.buildTimeInfoKey: "$(POCKETAGENT_BUILD_TIME)",
        ]

        XCTAssertEqual(AppMetadata.shortVersion(from: unexpanded), "0.1.0")
        XCTAssertEqual(AppMetadata.gitSha(from: unexpanded), "dev")
        XCTAssertNil(AppMetadata.buildTime(from: unexpanded, timeZone: pacific))
        XCTAssertEqual(AppMetadata.displayVersion(from: unexpanded, timeZone: pacific), "0.1.0 (dev)")
        XCTAssertEqual(AppMetadata.aboutVersionDetail(from: unexpanded, timeZone: pacific), "dev")

        XCTAssertEqual(AppMetadata.shortVersion(from: nil), "0.1.0")
        XCTAssertEqual(AppMetadata.gitSha(from: nil), "dev")
        XCTAssertNil(AppMetadata.buildTime(from: nil, timeZone: pacific))
        XCTAssertEqual(AppMetadata.displayVersion(from: nil, timeZone: pacific), "0.1.0 (dev)")
    }

    func testRejectsSensitiveOrMalformedBuildTimeValues() {
        let info: [String: Any] = [
            "CFBundleShortVersionString": "0.1.0",
            AppMetadata.gitShaInfoKey: "dev",
            AppMetadata.buildTimeInfoKey: "Bearer secret_token_1234567890",
        ]

        XCTAssertNil(AppMetadata.buildTime(from: info, timeZone: pacific))
        XCTAssertEqual(AppMetadata.displayVersion(from: info, timeZone: pacific), "0.1.0 (dev)")
    }
}
