import XCTest
@testable import PocketAgentCore
#if canImport(UIKit) && canImport(AppIntents)
@testable import PocketAgentUI
#endif

private struct FakeEntityHTTPTransport: HeadlessHTTPTransport {
    typealias DataHandler = @Sendable (URLRequest, OriginGuard) async throws -> (Data, HTTPURLResponse)
    typealias SSEHandler = @Sendable (URLRequest, OriginGuard, Int, @Sendable (String) -> Bool) async throws -> HTTPURLResponse

    let dataHandler: DataHandler
    let sseHandler: SSEHandler?

    init(
        dataHandler: @escaping DataHandler,
        sseHandler: SSEHandler? = nil
    ) {
        self.dataHandler = dataHandler
        self.sseHandler = sseHandler
    }

    func data(for request: URLRequest, originGuard: OriginGuard) async throws -> (Data, HTTPURLResponse) {
        try await dataHandler(request, originGuard)
    }

    func streamSSE(
        for request: URLRequest,
        originGuard: OriginGuard,
        maxBytes: Int,
        onLine: @Sendable (String) -> Bool
    ) async throws -> HTTPURLResponse {
        if let sseHandler {
            return try await sseHandler(request, originGuard, maxBytes, onLine)
        }
        return HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: nil)!
    }
}

private struct StaticEntityCookieProvider: SessionCookieProvider {
    let header: String?
    func cookieHeader(for url: URL) async -> String? { header }
}

private final class LockedUUIDBox: @unchecked Sendable {
    private let lock = NSLock()
    private var value: UUID?

    init(_ initial: UUID?) { self.value = initial }

    func set(_ next: UUID?) {
        lock.lock()
        value = next
        lock.unlock()
    }

    func get() -> UUID? {
        lock.lock()
        defer { lock.unlock() }
        return value
    }
}

private final class LockedBoolBox: @unchecked Sendable {
    private let lock = NSLock()
    private var value: Bool

    init(_ initial: Bool) { self.value = initial }

    func set(_ next: Bool) {
        lock.lock()
        value = next
        lock.unlock()
    }

    func get() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return value
    }
}

private struct MutableEntityLockChecker: HeadlessAppLockChecker {
    let box: LockedBoolBox
    func isLockedForHeadlessExecution() -> Bool { box.get() }
}

final class PocketAgentEntitiesTests: XCTestCase {
    private var tempRoot: URL!
    private var paths: AppGroupPaths!
    private var cacheStore: PocketAgentEntityCacheStore!
    private var hubProfile: ServerProfile!
    private var otherProfile: ServerProfile!

    override func setUpWithError() throws {
        tempRoot = FileManager.default.temporaryDirectory
            .appendingPathComponent("PocketAgentCoreTests-Entities-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tempRoot, withIntermediateDirectories: true)
        paths = AppGroupPaths(rootURL: tempRoot)
        cacheStore = PocketAgentEntityCacheStore(paths: paths)
        hubProfile = try ServerProfile(name: "Home Hub", urlString: "https://hub.example.com", kind: .hub)
        otherProfile = try ServerProfile(name: "Work Server", urlString: "https://work.example.com", kind: .standalone)
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: tempRoot)
    }

    private static func httpResponse(url: URL, status: Int) -> HTTPURLResponse {
        HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: nil)!
    }

    // MARK: - 1. EntityQuery Lookup, Filtering & Suggestions

    func testEntityQueryLookupFilteringAndRankingAcrossHostsBotsAndVaults() throws {
        let hosts = [
            CachedHostEntityRecord(id: "mbp", displayName: "mbp", isDefault: false)!,
            CachedHostEntityRecord(id: "homesrv", displayName: "homesrv", isDefault: true)!,
            CachedHostEntityRecord(id: "gpu-box", displayName: "GPU Box", isDefault: false)!,
        ]
        let bots = [
            CachedBotEntityRecord(workspaceID: "ws-sec", displayName: "Security Reviewer", hostID: "homesrv", hostLabel: "homesrv", isDefault: false)!,
            CachedBotEntityRecord(workspaceID: "ws-mentor", displayName: "Knowledge Mentor", hostID: "homesrv", hostLabel: "homesrv", isDefault: true)!,
            CachedBotEntityRecord(workspaceID: "ws-ios", displayName: "iOS Builder", hostID: "mbp", hostLabel: "mbp", isDefault: false)!,
        ]
        let vaults = [
            CachedVaultEntityRecord(vaultID: "v-eng", displayName: "Engineering", hostID: "homesrv", hostLabel: "homesrv")!,
            CachedVaultEntityRecord(vaultID: "v-personal", displayName: "Personal", hostID: "homesrv", hostLabel: "homesrv")!,
            CachedVaultEntityRecord(vaultID: "v-mac", displayName: "Mac Scratchpad", hostID: "mbp", hostLabel: "mbp")!,
        ]

        try cacheStore.save(
            PocketAgentEntityCacheSnapshot(
                profileID: hubProfile.id,
                hosts: hosts,
                bots: bots,
                vaults: vaults
            )
        )

        let activeID = LockedUUIDBox(hubProfile.id)
        let lockedBox = LockedBoolBox(false)
        let engine = PocketAgentEntityQueryEngine(
            store: cacheStore,
            lockChecker: MutableEntityLockChecker(box: lockedBox),
            activeProfileIDProvider: { activeID.get() }
        )

        // Suggested hosts: default host first, then alphabetical.
        let suggestedHosts = try engine.suggestedHosts()
        XCTAssertEqual(suggestedHosts.map(\.id), ["homesrv", "gpu-box", "mbp"])

        // Lookup by identifiers preserves order and ignores unknown IDs.
        let lookedUpHosts = try engine.hosts(forIdentifiers: ["mbp", "unknown", "homesrv"])
        XCTAssertEqual(lookedUpHosts.map(\.id), ["mbp", "homesrv"])

        // Filtering hosts by substring (case-insensitive).
        XCTAssertEqual(try engine.matchingHosts("HOME").map(\.id), ["homesrv"])
        XCTAssertEqual(try engine.matchingHosts("gpu").map(\.id), ["gpu-box"])

        // Suggested bots: default bot first, then alphabetical.
        let suggestedBots = try engine.suggestedBots()
        XCTAssertEqual(suggestedBots.map(\.displayName), ["Knowledge Mentor", "iOS Builder", "Security Reviewer"])

        // Composite ID lookup (`hostID::workspaceID`) + fallback by bare workspaceID.
        let botByComposite = try engine.bots(forIdentifiers: ["homesrv::ws-sec", "mbp::ws-ios"])
        XCTAssertEqual(botByComposite.map(\.workspaceID), ["ws-sec", "ws-ios"])
        XCTAssertEqual(botByComposite.map(\.hostID), ["homesrv", "mbp"])
        let botByBareID = try engine.bots(forIdentifiers: ["ws-mentor"])
        XCTAssertEqual(botByBareID.first?.displayName, "Knowledge Mentor")

        // Filtering bots by name and by hostLabel.
        XCTAssertEqual(try engine.matchingBots("mentor").map(\.workspaceID), ["ws-mentor"])
        XCTAssertEqual(try engine.matchingBots("mbp").map(\.workspaceID), ["ws-ios"])

        // Vault lookup, suggestion sorting, and filtering.
        XCTAssertEqual(try engine.suggestedVaults().map(\.displayName), ["Engineering", "Mac Scratchpad", "Personal"])
        XCTAssertEqual(try engine.vaults(forIdentifiers: ["homesrv::v-personal"]).first?.displayName, "Personal")
        XCTAssertEqual(try engine.matchingVaults("eng").map(\.vaultID), ["v-eng"])
        XCTAssertEqual(try engine.matchingVaults("mbp").map(\.vaultID), ["v-mac"])
    }

    #if canImport(UIKit) && canImport(AppIntents)
    func testAppEntityQueriesDelegateCleanlyAndRefuseWhileLocked() async throws {
        try cacheStore.save(
            PocketAgentEntityCacheSnapshot(
                profileID: hubProfile.id,
                hosts: [CachedHostEntityRecord(id: "homesrv", displayName: "homesrv", isDefault: true)!],
                bots: [CachedBotEntityRecord(workspaceID: "ws-1", displayName: "Knowledge Mentor", hostID: "homesrv", hostLabel: "homesrv", isDefault: true)!],
                vaults: [CachedVaultEntityRecord(vaultID: "v-1", displayName: "Personal", hostID: "homesrv", hostLabel: "homesrv")!]
            )
        )

        let activeID = LockedUUIDBox(hubProfile.id)
        let lockedBox = LockedBoolBox(false)
        let engine = PocketAgentEntityQueryEngine(
            store: cacheStore,
            lockChecker: MutableEntityLockChecker(box: lockedBox),
            activeProfileIDProvider: { activeID.get() }
        )

        let hostQuery = PocketAgentHostEntityQuery(engine: engine)
        let botQuery = PocketAgentBotEntityQuery(engine: engine)
        let vaultQuery = PocketAgentVaultEntityQuery(engine: engine)

        let hosts = try await hostQuery.suggestedEntities()
        XCTAssertEqual(hosts.map(\.id), ["homesrv"])
        let matchedHosts = try await hostQuery.entities(matching: "home")
        XCTAssertEqual(matchedHosts.first?.displayName, "homesrv")
        let lookedUpHosts = try await hostQuery.entities(for: ["homesrv"])
        XCTAssertEqual(lookedUpHosts.first?.kind, "host")

        let bots = try await botQuery.suggestedEntities()
        XCTAssertEqual(bots.first?.workspaceID, "ws-1")
        XCTAssertEqual(bots.first?.hostID, "homesrv")
        let matchedBots = try await botQuery.entities(matching: "mentor")
        XCTAssertEqual(matchedBots.first?.displayName, "Knowledge Mentor")

        let vaults = try await vaultQuery.suggestedEntities()
        XCTAssertEqual(vaults.first?.vaultID, "v-1")
        let matchedVaults = try await vaultQuery.entities(matching: "pers")
        XCTAssertEqual(matchedVaults.first?.displayName, "Personal")

        // Engage App Lock -> EVERY EntityQuery refuses with .appLocked!
        lockedBox.set(true)
        do {
            _ = try await hostQuery.suggestedEntities()
            XCTFail("Expected appLocked for hostQuery")
        } catch let err as HeadlessClientError {
            XCTAssertEqual(err, .appLocked)
        }
        do {
            _ = try await botQuery.entities(matching: "mentor")
            XCTFail("Expected appLocked for botQuery")
        } catch let err as HeadlessClientError {
            XCTAssertEqual(err, .appLocked)
        }
        do {
            _ = try await vaultQuery.entities(for: ["homesrv::v-1"])
            XCTFail("Expected appLocked for vaultQuery")
        } catch let err as HeadlessClientError {
            XCTAssertEqual(err, .appLocked)
        }
    }
    #endif

    // MARK: - 2. Cache Clearing on Logout, Server Switch & Deletion

    func testCacheClearsOnLogoutServerSwitchAndUnauthorizedRefresh() async throws {
        let activeID = LockedUUIDBox(hubProfile.id)
        let lockedBox = LockedBoolBox(false)
        let engine = PocketAgentEntityQueryEngine(
            store: cacheStore,
            lockChecker: MutableEntityLockChecker(box: lockedBox),
            activeProfileIDProvider: { activeID.get() }
        )

        // Populate cache via foreground refresher on Hub.
        let hubTransport = FakeEntityHTTPTransport { req, _ in
            let url = req.url!
            switch url.path {
            case "/api/hub/hosts":
                return (
                    Data("""
                    {"hosts":[
                      {"id":"homesrv","label":"homesrv","isDefault":true,"enabled":true},
                      {"id":"disabled-box","label":"Old Box","isDefault":false,"enabled":false}
                    ]}
                    """.utf8),
                    Self.httpResponse(url: url, status: 200)
                )
            case "/h/homesrv/api/planner/workspaces":
                return (
                    Data("{\"workspaces\":[{\"id\":\"ws-1\",\"name\":\"Knowledge Mentor\",\"isDefault\":true}]}".utf8),
                    Self.httpResponse(url: url, status: 200)
                )
            case "/h/homesrv/api/notes/vaults":
                return (
                    Data("{\"vaults\":[{\"id\":\"v-1\",\"name\":\"Engineering\"}]}".utf8),
                    Self.httpResponse(url: url, status: 200)
                )
            default:
                return (Data(), Self.httpResponse(url: url, status: 404))
            }
        }

        let refresher = PocketAgentEntityRefresher(
            store: cacheStore,
            transport: hubTransport,
            cookieProvider: StaticEntityCookieProvider(header: "pocketagent_hub_sid=valid"),
            lockChecker: MutableEntityLockChecker(box: lockedBox)
        )
        let refreshed = await refresher.refresh(for: hubProfile)
        XCTAssertNotNil(refreshed)
        XCTAssertEqual(try engine.suggestedHosts().map(\.id), ["homesrv"]) // disabled host excluded
        XCTAssertEqual(try engine.suggestedBots().map(\.displayName), ["Knowledge Mentor"])
        XCTAssertEqual(try engine.suggestedVaults().map(\.displayName), ["Engineering"])

        // 1) Server switch -> active profile changes -> queries immediately return empty for new profile.
        activeID.set(otherProfile.id)
        XCTAssertTrue(try engine.suggestedHosts().isEmpty)
        XCTAssertTrue(try engine.suggestedBots().isEmpty)
        XCTAssertTrue(try engine.suggestedVaults().isEmpty)

        // Explicit clear on server switch deletes persisted file.
        cacheStore.clearAll()
        XCTAssertNil(cacheStore.load())

        // 2) Re-populate for hubProfile, then HTTP 401 on refresh (logout/session expired) clears cache!
        activeID.set(hubProfile.id)
        _ = await refresher.refresh(for: hubProfile)
        XCTAssertFalse(try engine.suggestedHosts().isEmpty)

        let unauthorizedRefresher = PocketAgentEntityRefresher(
            store: cacheStore,
            transport: FakeEntityHTTPTransport { req, _ in
                (Data(), Self.httpResponse(url: req.url!, status: 401))
            },
            cookieProvider: StaticEntityCookieProvider(header: "pocketagent_hub_sid=expired"),
            lockChecker: MutableEntityLockChecker(box: lockedBox)
        )
        let result401 = await unauthorizedRefresher.refresh(for: hubProfile)
        XCTAssertNil(result401)
        XCTAssertNil(cacheStore.load())
        XCTAssertTrue(try engine.suggestedHosts().isEmpty)

        // 3) Signed out (nil cookie) also clears cache.
        _ = await refresher.refresh(for: hubProfile)
        XCTAssertNotNil(cacheStore.load())
        let signedOutRefresher = PocketAgentEntityRefresher(
            store: cacheStore,
            transport: hubTransport,
            cookieProvider: StaticEntityCookieProvider(header: nil),
            lockChecker: MutableEntityLockChecker(box: lockedBox)
        )
        _ = await signedOutRefresher.refresh(for: hubProfile)
        XCTAssertNil(cacheStore.load())
    }

    // MARK: - 3. AppLockPolicy Refusal & Sanitizer Hygiene

    func testAppLockPolicyRefusesEntityQueriesAndRefreshWhenLockedAndSanitizerBlocksSecrets() async throws {
        XCTAssertTrue(AppLockPolicy.allowsEntityQuery(isLocked: false))
        XCTAssertFalse(AppLockPolicy.allowsEntityQuery(isLocked: true))
        XCTAssertTrue(AppLockPolicy.allowsEntityQuery(state: AppLockState(isEnabled: true, isLocked: false)))
        XCTAssertFalse(AppLockPolicy.allowsEntityQuery(state: AppLockState(isEnabled: true, isLocked: true)))

        // Sanitizer rejects secret-like names, traversal IDs, and control characters.
        XCTAssertNil(CachedHostEntityRecord(id: "../etc", displayName: "Bad"))
        XCTAssertNil(CachedBotEntityRecord(workspaceID: "ws-1", displayName: "Bearer sk-1234567890abcdef1234567890"))
        XCTAssertNil(CachedVaultEntityRecord(vaultID: "v/1", displayName: "Vault"))

        try cacheStore.save(
            PocketAgentEntityCacheSnapshot(
                profileID: hubProfile.id,
                hosts: [CachedHostEntityRecord(id: "homesrv", displayName: "homesrv", isDefault: true)!],
                bots: [CachedBotEntityRecord(workspaceID: "ws-1", displayName: "Mentor", hostID: "homesrv", hostLabel: "homesrv")!],
                vaults: [CachedVaultEntityRecord(vaultID: "v-1", displayName: "Personal", hostID: "homesrv", hostLabel: "homesrv")!]
            )
        )

        let lockedBox = LockedBoolBox(true)
        let hubID = hubProfile.id
        let engine = PocketAgentEntityQueryEngine(
            store: cacheStore,
            lockChecker: MutableEntityLockChecker(box: lockedBox),
            activeProfileIDProvider: { hubID }
        )

        XCTAssertThrowsError(try engine.suggestedHosts()) { err in
            XCTAssertEqual(err as? HeadlessClientError, .appLocked)
        }
        XCTAssertThrowsError(try engine.matchingBots("Mentor")) { err in
            XCTAssertEqual(err as? HeadlessClientError, .appLocked)
        }
        XCTAssertThrowsError(try engine.vaults(forIdentifiers: ["homesrv::v-1"])) { err in
            XCTAssertEqual(err as? HeadlessClientError, .appLocked)
        }

        // Refresher makes zero network calls while locked.
        let calledNetwork = LockedBoolBox(false)
        let lockedRefresher = PocketAgentEntityRefresher(
            store: cacheStore,
            transport: FakeEntityHTTPTransport { req, _ in
                calledNetwork.set(true)
                return (Data(), Self.httpResponse(url: req.url!, status: 200))
            },
            cookieProvider: StaticEntityCookieProvider(header: "pocketagent_hub_sid=valid"),
            lockChecker: MutableEntityLockChecker(box: lockedBox)
        )
        let snapshot = await lockedRefresher.refresh(for: hubProfile)
        XCTAssertNil(snapshot)
        XCTAssertFalse(calledNetwork.get())
    }

    // MARK: - 4. HeadlessClient Typed Entity Parameters & Never-Auto-Approve Invariant

    func testHeadlessClientHonorsTypedHostVaultAndBotParametersAndNeverAutoApproves() async throws {
        let captureRequests = LockedStringArrayBox()

        let transport = FakeEntityHTTPTransport(
            dataHandler: { req, _ in
                let url = req.url!
                captureRequests.append("\(req.httpMethod ?? "GET") \(url.path)")
                switch url.path {
                case "/h/mbp/api/agents/summary":
                    return (
                        Data("""
                        {
                          "needYou": 1,
                          "running": 2,
                          "unread": 0,
                          "idle": 0,
                          "queued": 0,
                          "byKind": {
                            "coding": { "needYou": 1, "running": 1, "unread": 0, "idle": 0 },
                            "pocket": { "needYou": 0, "running": 1, "unread": 0 }
                          },
                          "computedAt": 1750000000
                        }
                        """.utf8),
                        Self.httpResponse(url: url, status: 200)
                    )
                case "/h/homesrv/api/notes/vaults/v-eng/capture":
                    return (
                        Data("{\"ok\":true,\"path\":\"Inbox/note.md\",\"deduplicated\":false}".utf8),
                        Self.httpResponse(url: url, status: 201)
                    )
                case "/h/mbp/api/planner/chats":
                    let body = try JSONSerialization.jsonObject(with: req.httpBody ?? Data()) as? [String: Any]
                    XCTAssertEqual(body?["workspaceId"] as? String, "ws-sec")
                    return (Data("{\"id\":\"chat-sec-1\"}".utf8), Self.httpResponse(url: url, status: 201))
                default:
                    XCTFail("Unexpected path \(url.path)")
                    return (Data(), Self.httpResponse(url: url, status: 404))
                }
            },
            sseHandler: { req, _, _, onLine in
                captureRequests.append("SSE \(req.url!.path)")
                // Trigger permission_request -> must immediately stop without auto-approving!
                _ = onLine("data: {\"kind\":\"permission_request\",\"approvalId\":\"ap-99\"}")
                return Self.httpResponse(url: req.url!, status: 200)
            }
        )

        let client = HeadlessClient(
            transport: transport,
            cookieProvider: StaticEntityCookieProvider(header: "pocketagent_hub_sid=valid"),
            lockChecker: StaticHeadlessAppLockChecker(locked: false)
        )

        // 1) Check status scoped to chosen Hub host `mbp`.
        let status = try await client.checkStatus(profile: hubProfile, hostID: "mbp", hostDisplayName: "mbp")
        XCTAssertEqual(status.serverName, "mbp")
        XCTAssertEqual(status.runningAgents, 2)
        XCTAssertEqual(status.pendingApprovals, 1)

        // 2) Capture targeted explicitly at host `homesrv` + vault `v-eng`.
        let captured = try await client.capture(
            profile: hubProfile,
            text: "Structured shortcut output",
            destination: .inbox,
            hostID: "homesrv",
            vaultID: "v-eng"
        )
        XCTAssertEqual(captured.dialog, "Saved to Notes Inbox.")

        // 3) Ask Pocket Agent targeted explicitly at bot `ws-sec` on host `mbp` -> never auto-approves!
        let ask = try await client.askPocketAgent(
            profile: hubProfile,
            prompt: "Audit repo permissions",
            agentName: "Security Reviewer",
            workspaceID: "ws-sec",
            hostID: "mbp"
        )
        XCTAssertTrue(ask.needsApproval)
        XCTAssertEqual(ask.dialog, HeadlessAskResult.approvalNeededMessage)
        XCTAssertEqual(ask.agentName, "Security Reviewer")

        let paths = captureRequests.all()
        XCTAssertEqual(paths, [
            "GET /h/mbp/api/agents/summary",
            "POST /h/homesrv/api/notes/vaults/v-eng/capture",
            "POST /h/mbp/api/planner/chats",
            "SSE /h/mbp/api/planner/chats/chat-sec-1/messages",
        ])
    }
}

private final class LockedStringArrayBox: @unchecked Sendable {
    private let lock = NSLock()
    private var items: [String] = []

    func append(_ s: String) {
        lock.lock()
        items.append(s)
        lock.unlock()
    }

    func all() -> [String] {
        lock.lock()
        defer { lock.unlock() }
        return items
    }
}
