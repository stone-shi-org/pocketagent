import Foundation
import XCTest
@testable import PocketAgentCore

final class AppMetadataTests: XCTestCase {
    func testDisplayVersionCombinesShortVersionSevenCharShaAndUtcBuildTime() {
        let info: [String: Any] = [
            "CFBundleShortVersionString": "0.1.0",
            AppMetadata.gitShaInfoKey: "c658852",
            AppMetadata.buildTimeInfoKey: "2027-01-01 15:44 UTC",
        ]

        XCTAssertEqual(AppMetadata.shortVersion(from: info), "0.1.0")
        XCTAssertEqual(AppMetadata.gitSha(from: info), "c658852")
        XCTAssertEqual(AppMetadata.buildTime(from: info), "2027-01-01 15:44 UTC")
        XCTAssertEqual(AppMetadata.displayVersion(from: info), "0.1.0 (c658852 · 2027-01-01 15:44 UTC)")
        XCTAssertEqual(AppMetadata.aboutVersionDetail(from: info), "c658852 · 2027-01-01 15:44 UTC")
    }

    func testNormalizesFullHexShaToSevenLowercaseChars() {
        let info: [String: Any] = [
            "CFBundleShortVersionString": "1.2.3",
            AppMetadata.gitShaInfoKey: "C6588525A1B2C3D4E5F60718293A4B5C6D7E8F90",
            AppMetadata.buildTimeInfoKey: "2027-01-01 15:44 UTC",
        ]

        XCTAssertEqual(AppMetadata.gitSha(from: info), "c658852")
        XCTAssertEqual(AppMetadata.displayVersion(from: info), "1.2.3 (c658852 · 2027-01-01 15:44 UTC)")
    }

    func testMissingOrUnexpandedPlaceholdersFallBackGracefully() {
        let unexpanded: [String: Any] = [
            "CFBundleShortVersionString": "$(MARKETING_VERSION)",
            AppMetadata.gitShaInfoKey: "$(POCKETAGENT_GIT_SHA)",
            AppMetadata.buildTimeInfoKey: "$(POCKETAGENT_BUILD_TIME)",
        ]

        XCTAssertEqual(AppMetadata.shortVersion(from: unexpanded), "0.1.0")
        XCTAssertEqual(AppMetadata.gitSha(from: unexpanded), "dev")
        XCTAssertNil(AppMetadata.buildTime(from: unexpanded))
        XCTAssertEqual(AppMetadata.displayVersion(from: unexpanded), "0.1.0 (dev)")
        XCTAssertEqual(AppMetadata.aboutVersionDetail(from: unexpanded), "dev")

        XCTAssertEqual(AppMetadata.shortVersion(from: nil), "0.1.0")
        XCTAssertEqual(AppMetadata.gitSha(from: nil), "dev")
        XCTAssertNil(AppMetadata.buildTime(from: nil))
        XCTAssertEqual(AppMetadata.displayVersion(from: nil), "0.1.0 (dev)")
    }

    func testRejectsSensitiveOrMalformedBuildTimeValues() {
        let info: [String: Any] = [
            "CFBundleShortVersionString": "0.1.0",
            AppMetadata.gitShaInfoKey: "dev",
            AppMetadata.buildTimeInfoKey: "Bearer secret_token_1234567890",
        ]

        XCTAssertNil(AppMetadata.buildTime(from: info))
        XCTAssertEqual(AppMetadata.displayVersion(from: info), "0.1.0 (dev)")
    }
}
