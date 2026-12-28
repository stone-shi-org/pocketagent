import XCTest
@testable import PocketAgentCore

final class AppGroupContainerTests: XCTestCase {
    private var tempRoot: URL!

    override func setUpWithError() throws {
        tempRoot = FileManager.default.temporaryDirectory
            .appendingPathComponent("PocketAgentCoreTests-AppGroup-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tempRoot, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: tempRoot)
    }

    func testContainerResolverUsesAppGroupWhenPreferredAndAvailable() {
        let groupURL = tempRoot.appendingPathComponent("group-container", isDirectory: true)
        let fallbackURL = tempRoot.appendingPathComponent("fallback-container", isDirectory: true)

        let resolved = AppGroupContainerResolver.resolve(
            preferAppGroup: true,
            containerURLProvider: { suite in
                XCTAssertEqual(suite, AppGroupConfig.suiteName)
                return groupURL
            },
            fallbackRootURL: fallbackURL
        )
        XCTAssertTrue(resolved.isUsingAppGroup)
        XCTAssertEqual(resolved.rootURL, groupURL.standardizedFileURL)
    }

    func testContainerResolverFallsBackWhenUnavailableOrFreeDev() {
        let groupURL = tempRoot.appendingPathComponent("group-container", isDirectory: true)
        let fallbackURL = tempRoot.appendingPathComponent("fallback-container", isDirectory: true)

        // App Group preferred, containerURL returns nil -> fallback
        let unavailable = AppGroupContainerResolver.resolve(
            preferAppGroup: true,
            containerURLProvider: { _ in nil },
            fallbackRootURL: fallbackURL
        )
        XCTAssertFalse(unavailable.isUsingAppGroup)
        XCTAssertEqual(unavailable.rootURL, fallbackURL.standardizedFileURL)

        // FreeDev (preferAppGroup == false) -> never calls containerURLProvider, uses fallback
        var called = false
        let freeDev = AppGroupContainerResolver.resolve(
            preferAppGroup: false,
            containerURLProvider: { _ in
                called = true
                return groupURL
            },
            fallbackRootURL: fallbackURL
        )
        XCTAssertFalse(called)
        XCTAssertFalse(freeDev.isUsingAppGroup)
        XCTAssertEqual(freeDev.rootURL, fallbackURL.standardizedFileURL)
    }

    func testKeychainAccessGroupResolutionAndQuerySpec() throws {
        // FreeDev always omits kSecAttrAccessGroup
        XCTAssertNil(AppGroupConfig.resolveKeychainAccessGroup(appIdentifierPrefix: "ABCDE12345.", isPaidRelease: false))
        // Unexpanded Xcode variable ignored (e.g. xtool)
        XCTAssertNil(AppGroupConfig.resolveKeychainAccessGroup(appIdentifierPrefix: "$(AppIdentifierPrefix)", isPaidRelease: true))
        XCTAssertNil(AppGroupConfig.resolveKeychainAccessGroup(appIdentifierPrefix: "   ", isPaidRelease: true))
        XCTAssertNil(AppGroupConfig.resolveKeychainAccessGroup(appIdentifierPrefix: nil, isPaidRelease: true))

        // PaidRelease with expanded prefix (with or without trailing dot)
        XCTAssertEqual(
            AppGroupConfig.resolveKeychainAccessGroup(appIdentifierPrefix: "ABCDE12345.", isPaidRelease: true),
            "ABCDE12345.com.shifamily.pocketagent.shared"
        )
        XCTAssertEqual(
            AppGroupConfig.resolveKeychainAccessGroup(appIdentifierPrefix: "ABCDE12345", isPaidRelease: true),
            "ABCDE12345.com.shifamily.pocketagent.shared"
        )

        let origin = try XCTUnwrap(Origin(urlString: "https://Hub.Example.com:8443/path"))
        let paidSpec = SharedKeychainQuerySpec.make(
            for: origin,
            appIdentifierPrefix: "ABCDE12345.",
            isPaidRelease: true
        )
        XCTAssertEqual(paidSpec.service, AppGroupConfig.sharedSessionKeychainService)
        XCTAssertEqual(paidSpec.account, "https://hub.example.com:8443")
        XCTAssertEqual(paidSpec.accessGroup, "ABCDE12345.com.shifamily.pocketagent.shared")
        XCTAssertTrue(paidSpec.accessibleAfterFirstUnlockThisDeviceOnly)
        XCTAssertTrue(paidSpec.usesDataProtectionKeychainOnMacOS)

        let freeSpec = SharedKeychainQuerySpec.make(
            for: origin,
            appIdentifierPrefix: "ABCDE12345.",
            isPaidRelease: false
        )
        XCTAssertNil(freeSpec.accessGroup)
        XCTAssertFalse(freeSpec.usesDataProtectionKeychainOnMacOS)

        let unexpandedPaidSpec = SharedKeychainQuerySpec.make(
            for: origin,
            appIdentifierPrefix: "$(AppIdentifierPrefix)",
            isPaidRelease: true
        )
        XCTAssertNil(unexpandedPaidSpec.accessGroup)
        XCTAssertFalse(unexpandedPaidSpec.usesDataProtectionKeychainOnMacOS)
    }

    func testSharedSessionCookieRecordExpiry() {
        let now = Date(timeIntervalSince1970: 1_750_000_000)
        let active = SharedSessionCookieRecord(
            origin: "https://hub.example.com",
            cookieHeader: "pocketagent_hub_sid=abc",
            expiresAtEpochSec: 1_750_000_100,
            updatedAtEpochSec: 1_750_000_000
        )
        XCTAssertFalse(active.isExpired(at: now))
        XCTAssertTrue(active.isExpired(at: now.addingTimeInterval(100)))

        let sessionScoped = SharedSessionCookieRecord(
            origin: "https://hub.example.com",
            cookieHeader: "pocketagent_hub_sid=abc",
            expiresAtEpochSec: nil,
            updatedAtEpochSec: 1_750_000_000
        )
        XCTAssertFalse(sessionScoped.isExpired(at: now.addingTimeInterval(99_999)))
    }

    func testSharedServerSnapshotAndCaptureHintsRoundTrip() throws {
        let paths = AppGroupPaths(rootURL: tempRoot)
        let serverStore = SharedServerSnapshotStore(paths: paths)
        XCTAssertNil(serverStore.load())

        let p1 = try ServerProfile(name: "Hub", urlString: "https://hub.example.com", kind: .hub)
        let p2 = try ServerProfile(name: "Local", urlString: "http://192.168.1.5:8787", kind: .standalone)
        try serverStore.save(SharedServerSnapshot(profiles: [p1, p2], activeProfileID: p2.id))

        let loaded = try XCTUnwrap(serverStore.load())
        XCTAssertEqual(loaded.profiles.count, 2)
        XCTAssertEqual(loaded.activeProfile?.id, p2.id)

        // Verify raw JSON carries metadata only — no cookie/token/password keys
        let raw = try String(contentsOf: paths.serverSnapshotURL, encoding: .utf8)
        XCTAssertFalse(raw.contains("cookie"))
        XCTAssertFalse(raw.contains("password"))
        XCTAssertFalse(raw.contains("token"))

        // Hints store
        let hintsStore = SharedCaptureHintsStore(paths: paths)
        let hints = SharedCaptureHints(
            profileID: p1.id,
            hosts: [SharedHostHint(id: "mac01", label: "MacBook", isDefault: true)],
            vaultsByHost: ["mac01": [SharedVaultHint(id: "v1", name: "Notes")]],
            lastHostID: "mac01",
            lastVaultID: "v1",
            lastDestination: .dailyNote
        )
        try hintsStore.save(hints)
        let loadedHints = try XCTUnwrap(hintsStore.load(forProfileID: p1.id))
        XCTAssertEqual(loadedHints.vaults(forHostID: "mac01").map(\.name), ["Notes"])
        XCTAssertEqual(loadedHints.lastDestination, .dailyNote)

        hintsStore.remove(forProfileID: p1.id)
        XCTAssertNil(hintsStore.load(forProfileID: p1.id))
    }
}
