import Foundation
import XCTest
@testable import PocketAgentCore

final class LastUsedHostPersistenceTests: XCTestCase {

    // MARK: - Helpers

    private static func makeProfile(
        id: UUID = UUID(),
        name: String = "Home Hub",
        url: String = "https://hub.example.com",
        kind: ServerKind = .hub
    ) throws -> ServerProfile {
        try ServerProfile(
            id: id,
            name: name,
            urlString: url,
            kind: kind
        )
    }

    private static func makeHTTPResponse(url: URL, status: Int) -> HTTPURLResponse {
        HTTPURLResponse(
            url: url,
            statusCode: status,
            httpVersion: "HTTP/1.1",
            headerFields: ["Content-Type": "application/json"]
        )!
    }

    // MARK: - 1. Storage, Sanitization, Corrupt Resilience & Cap

    func testUserDefaultsLastUsedHostStorePersistenceValidationAndCap() {
        let suiteName = "com.shifamily.pocketagent.tests.lastUsedHost.\(UUID().uuidString)"
        guard let defaults = UserDefaults(suiteName: suiteName) else {
            XCTFail("Failed to create isolated UserDefaults suite")
            return
        }
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let store = UserDefaultsLastUsedHostStore(defaults: defaults, maxEntries: 3)
        let serverA = UUID()
        let serverB = UUID()

        XCTAssertNil(store.loadHostID(forServerID: serverA))

        // Save and read back (case-insensitive UUID normalization).
        store.saveHostID("agent-02", forServerID: serverA)
        XCTAssertEqual(store.loadHostID(forServerID: serverA), "agent-02")
        XCTAssertEqual(store.loadHostID(forServerID: serverA.uuidString.lowercased()), "agent-02")
        XCTAssertEqual(store.loadHostID(forServerID: serverA.uuidString.uppercased()), "agent-02")

        // Reject invalid host IDs (traversal, slashes, query/fragment, control chars, empty, overlong).
        store.saveHostID("..", forServerID: serverB)
        store.saveHostID("host/evil", forServerID: serverB)
        store.saveHostID("host?x=1", forServerID: serverB)
        store.saveHostID("host#frag", forServerID: serverB)
        store.saveHostID("host\nline", forServerID: serverB)
        store.saveHostID("   ", forServerID: serverB)
        store.saveHostID(String(repeating: "a", count: 129), forServerID: serverB)
        XCTAssertNil(store.loadHostID(forServerID: serverB))

        // Survives re-instantiation against the same UserDefaults suite.
        store.saveHostID("mbp", forServerID: serverB)
        let reloaded = UserDefaultsLastUsedHostStore(defaults: defaults, maxEntries: 3)
        XCTAssertEqual(reloaded.loadHostID(forServerID: serverA), "agent-02")
        XCTAssertEqual(reloaded.loadHostID(forServerID: serverB), "mbp")

        // Removing one server keeps the other intact; removing the last clears the underlying key.
        reloaded.clearHostID(forServerID: serverA)
        XCTAssertNil(reloaded.loadHostID(forServerID: serverA))
        XCTAssertEqual(reloaded.loadHostID(forServerID: serverB), "mbp")
        reloaded.clearHostID(forServerID: serverB)
        XCTAssertNil(defaults.object(forKey: LastUsedHostValidator.defaultStorageKey))

        // Corrupt underlying UserDefaults value is tolerated without crashing.
        defaults.set("not-a-dictionary", forKey: LastUsedHostValidator.defaultStorageKey)
        XCTAssertNil(reloaded.loadHostID(forServerID: serverA))
        reloaded.saveHostID("agent-02", forServerID: serverA)
        XCTAssertEqual(reloaded.loadHostID(forServerID: serverA), "agent-02")

        // Bounded maxEntries cap retains the newly saved key.
        reloaded.saveHostID("h1", forServerID: "srv-1")
        reloaded.saveHostID("h2", forServerID: "srv-2")
        reloaded.saveHostID("h3", forServerID: "srv-3")
        let rawMap = defaults.dictionary(forKey: LastUsedHostValidator.defaultStorageKey) as? [String: String]
        XCTAssertEqual(rawMap?.count, 3)
        XCTAssertEqual(reloaded.loadHostID(forServerID: "srv-3"), "h3")

        reloaded.clearAll()
        XCTAssertNil(defaults.object(forKey: LastUsedHostValidator.defaultStorageKey))
    }

    // MARK: - 2. Cold-Launch Restore Across App Restarts

    @MainActor
    func testColdLaunchRestoresLastUsedHubHostAndHonorsExplicitOverride() async throws {
        let suiteName = "com.shifamily.pocketagent.tests.coldLaunch.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suiteName))
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let persistence = UserDefaultsLastUsedHostStore(defaults: defaults)
        let hubProfile = try Self.makeProfile(name: "Family Hub", url: "https://hub.example.com", kind: .hub)
        let hosts = [
            FleetHostItem(id: "homesrv", label: "Home Server", enabled: true, isDefault: true, online: true),
            FleetHostItem(id: "agent-02", label: "Agent 02", enabled: true, isDefault: false, online: true),
            FleetHostItem(id: "mbp", label: "MacBook Pro", enabled: true, isDefault: false, online: true),
        ]

        // First app session: opens on default homesrv, user switches to agent-02.
        let service1 = HostResolvingMockFleetService(hosts: hosts)
        let store1 = NativeHomeStore(service: service1, lastUsedHostStore: persistence)
        await store1.refresh(for: hubProfile)
        XCTAssertEqual(service1.requestedHostIDs, [nil])
        XCTAssertEqual(store1.selectedHostID, "homesrv")
        XCTAssertEqual(persistence.loadHostID(forServerID: hubProfile.id), "homesrv")

        await store1.selectHost("agent-02", profile: hubProfile)
        XCTAssertEqual(store1.selectedHostID, "agent-02")
        XCTAssertEqual(persistence.loadHostID(forServerID: hubProfile.id), "agent-02")

        // Simulated force-quit + cold relaunch: fresh NativeHomeStore + fresh UserDefaultsLastUsedHostStore
        // reading the same app-private UserDefaults suite.
        let relaunchedPersistence = UserDefaultsLastUsedHostStore(defaults: defaults)
        let service2 = HostResolvingMockFleetService(hosts: hosts)
        let store2 = NativeHomeStore(service: service2, lastUsedHostStore: relaunchedPersistence)
        XCTAssertNil(store2.selectedHostID)

        await store2.refresh(for: hubProfile)
        XCTAssertEqual(service2.requestedHostIDs, ["agent-02"])
        XCTAssertEqual(store2.selectedHostID, "agent-02")

        // Explicit hostIDOverride still takes precedence over remembered host.
        await store2.refresh(for: hubProfile, hostIDOverride: "mbp")
        XCTAssertEqual(service2.requestedHostIDs.last ?? nil, "mbp")
        XCTAssertEqual(store2.selectedHostID, "mbp")
        XCTAssertEqual(relaunchedPersistence.loadHostID(forServerID: hubProfile.id), "mbp")
    }

    // MARK: - 3. Survival Across App Lock Lock -> Unlock Cycles

    @MainActor
    func testAppLockWipesInMemoryFleetDataWhilePreservingLastUsedHubHostAcrossUnlock() async throws {
        let persistence = InMemoryLastUsedHostStore()
        let hubProfile = try Self.makeProfile(url: "https://hub.example.com", kind: .hub)
        let hosts = [
            FleetHostItem(id: "homesrv", label: "Home Server", enabled: true, isDefault: true, online: true),
            FleetHostItem(id: "agent-02", label: "Agent 02", enabled: true, isDefault: false, online: true),
        ]
        let service = HostResolvingMockFleetService(hosts: hosts)
        let store = NativeHomeStore(service: service, lastUsedHostStore: persistence)

        await store.selectHost("agent-02", profile: hubProfile)
        XCTAssertEqual(store.selectedHostID, "agent-02")
        XCTAssertFalse(store.hosts.isEmpty)
        XCTAssertFalse(store.sessions.isEmpty)
        XCTAssertFalse(store.pendingApprovals.isEmpty)
        XCTAssertFalse(store.plannerChats.isEmpty)
        store.searchQuery = "secret"

        // Lock App Lock: all live in-memory fleet data is immediately wiped,
        // while the opaque device-local hostID preference is preserved.
        store.setLocked(true)
        XCTAssertTrue(store.isLocked)
        XCTAssertNil(store.selectedHostID)
        XCTAssertTrue(store.hosts.isEmpty)
        XCTAssertTrue(store.sessions.isEmpty)
        XCTAssertTrue(store.pendingApprovals.isEmpty)
        XCTAssertTrue(store.plannerChats.isEmpty)
        XCTAssertEqual(store.searchQuery, "")
        XCTAssertEqual(persistence.loadHostID(forServerID: hubProfile.id), "agent-02")

        // While locked, refresh and selectHost refuse network/mutation and do not corrupt persistence.
        let callsBeforeLockedOps = service.requestedHostIDs.count
        await store.refresh(for: hubProfile)
        await store.selectHost("homesrv", profile: hubProfile)
        XCTAssertEqual(service.requestedHostIDs.count, callsBeforeLockedOps)
        XCTAssertEqual(persistence.loadHostID(forServerID: hubProfile.id), "agent-02")

        // Unlock App Lock and refresh -> resumes directly on agent-02 rather than jumping back to homesrv.
        store.setLocked(false)
        await store.refresh(for: hubProfile)
        XCTAssertEqual(service.requestedHostIDs.last ?? nil, "agent-02")
        XCTAssertEqual(store.selectedHostID, "agent-02")
        XCTAssertEqual(store.sessions.first?.hostID, "agent-02")
    }

    // MARK: - 4. Cleanup on Logout & Server Delete (With Multi-Server Isolation)

    @MainActor
    func testLogoutAndServerDeleteClearPersistedHostWhileIsolatingOtherServers() async throws {
        let persistence = InMemoryLastUsedHostStore()
        let hubA = try Self.makeProfile(name: "Hub A", url: "https://hub-a.example.com", kind: .hub)
        let hubB = try Self.makeProfile(name: "Hub B", url: "https://hub-b.example.com", kind: .hub)
        let hostsA = [
            FleetHostItem(id: "homesrv", label: "Home", enabled: true, isDefault: true, online: true),
            FleetHostItem(id: "agent-02", label: "Agent 02", enabled: true, isDefault: false, online: true),
        ]
        let hostsB = [
            FleetHostItem(id: "hub-b-default", label: "B Default", enabled: true, isDefault: true, online: true),
            FleetHostItem(id: "mbp", label: "MBP", enabled: true, isDefault: false, online: true),
        ]
        let service = PerProfileMockFleetService(hostsByProfileID: [
            hubA.id: hostsA,
            hubB.id: hostsB,
        ])
        let store = NativeHomeStore(service: service, lastUsedHostStore: persistence)

        // Seed remembered hosts for both Hub A and Hub B.
        await store.selectHost("mbp", profile: hubB)
        store.handleServerSwitched()
        await store.selectHost("agent-02", profile: hubA)
        XCTAssertEqual(persistence.loadHostID(forServerID: hubA.id), "agent-02")
        XCTAssertEqual(persistence.loadHostID(forServerID: hubB.id), "mbp")

        // 1. Logout on Hub A clears ONLY Hub A's persisted host; Hub B stays intact.
        store.setAuthenticated(false)
        XCTAssertTrue(store.requiresWebLogin)
        XCTAssertNil(store.selectedHostID)
        XCTAssertNil(persistence.loadHostID(forServerID: hubA.id))
        XCTAssertEqual(persistence.loadHostID(forServerID: hubB.id), "mbp")

        // Re-authenticating on Hub A starts fresh on Hub A's default host.
        store.setAuthenticated(true)
        await store.refresh(for: hubA)
        XCTAssertEqual(service.requestedHostIDs(for: hubA.id).last ?? "non-nil", nil)
        XCTAssertEqual(store.selectedHostID, "homesrv")

        // 2. Server delete on active Hub A clears ONLY Hub A; Hub B stays intact.
        await store.selectHost("agent-02", profile: hubA)
        XCTAssertEqual(persistence.loadHostID(forServerID: hubA.id), "agent-02")
        store.handleServerDeleted()
        XCTAssertNil(store.selectedHostID)
        XCTAssertNil(persistence.loadHostID(forServerID: hubA.id))
        XCTAssertEqual(persistence.loadHostID(forServerID: hubB.id), "mbp")

        // 3. Deleting an INACTIVE server by explicit serverID leaves the active server's host intact.
        await store.selectHost("agent-02", profile: hubA)
        store.handleServerDeleted(serverID: hubB.id)
        XCTAssertNil(persistence.loadHostID(forServerID: hubB.id))
        XCTAssertEqual(persistence.loadHostID(forServerID: hubA.id), "agent-02")

        // 4. Logout with explicit serverID clears even on a fresh store before any refresh.
        let freshStore = NativeHomeStore(service: service, lastUsedHostStore: persistence)
        freshStore.setAuthenticated(false, serverID: hubA.id)
        XCTAssertNil(persistence.loadHostID(forServerID: hubA.id))
    }

    // MARK: - 5. Multi-Server Isolation & Standalone Server Unaffected

    @MainActor
    func testMultiServerIsolationAndStandaloneUnaffected() async throws {
        let persistence = InMemoryLastUsedHostStore()
        let hubA = try Self.makeProfile(name: "Hub A", url: "https://hub-a.example.com", kind: .hub)
        let hubB = try Self.makeProfile(name: "Hub B", url: "https://hub-b.example.com", kind: .hub)
        let standalone = try Self.makeProfile(name: "Standalone", url: "https://solo.example.com", kind: .standalone)

        let service = PerProfileMockFleetService(hostsByProfileID: [
            hubA.id: [
                FleetHostItem(id: "a-default", label: "A Default", enabled: true, isDefault: true, online: true),
                FleetHostItem(id: "a-worker", label: "A Worker", enabled: true, isDefault: false, online: true),
            ],
            hubB.id: [
                FleetHostItem(id: "b-default", label: "B Default", enabled: true, isDefault: true, online: true),
                FleetHostItem(id: "b-gpu", label: "B GPU", enabled: true, isDefault: false, online: true),
            ],
            standalone.id: [],
        ])
        let store = NativeHomeStore(service: service, lastUsedHostStore: persistence)

        // Select a-worker on Hub A.
        await store.selectHost("a-worker", profile: hubA)
        XCTAssertEqual(store.selectedHostID, "a-worker")

        // Switch to Hub B via handleServerSwitched() -> Hub A's host must NEVER leak to Hub B.
        store.handleServerSwitched()
        await store.refresh(for: hubB)
        XCTAssertEqual(service.requestedHostIDs(for: hubB.id), [nil])
        XCTAssertEqual(store.selectedHostID, "b-default")

        // Select b-gpu on Hub B.
        await store.selectHost("b-gpu", profile: hubB)
        XCTAssertEqual(store.selectedHostID, "b-gpu")

        // Switch directly to Hub A WITHOUT calling handleServerSwitched() -> still isolated,
        // loads Hub A's remembered a-worker instead of leaking b-gpu!
        await store.refresh(for: hubA)
        XCTAssertEqual(service.requestedHostIDs(for: hubA.id).last ?? nil, "a-worker")
        XCTAssertEqual(store.selectedHostID, "a-worker")

        // Standalone server stays completely unaffected: selectedHostID remains nil and nothing persisted.
        store.handleServerSwitched()
        await store.refresh(for: standalone)
        XCTAssertEqual(service.requestedHostIDs(for: standalone.id), [nil])
        XCTAssertNil(store.selectedHostID)
        XCTAssertNil(persistence.loadHostID(forServerID: standalone.id))

        await store.selectHost("a-worker", profile: standalone)
        XCTAssertNil(store.selectedHostID)
        XCTAssertNil(persistence.loadHostID(forServerID: standalone.id))
    }

    // MARK: - 6. Stale / Disabled / Removed Host Fallback (Real NativeFleetClient)

    @MainActor
    func testStaleOrDisabledHostFallsBackCleanlyAndUpdatesPersistedHost() async throws {
        let suiteName = "com.shifamily.pocketagent.tests.staleFallback.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suiteName))
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let hubProfile = try Self.makeProfile(name: "Hub", url: "https://hub.example.com", kind: .hub)
        let persistence = UserDefaultsLastUsedHostStore(defaults: defaults)

        // Scenario A: remembered host `agent-02` is disabled -> falls back to default online `homesrv`
        // and updates the persisted host to `homesrv`.
        persistence.saveHostID("agent-02", forServerID: hubProfile.id)
        let transportA = RecordingHubTransport(hostsJSON: """
        {
          "hosts": [
            { "id": "homesrv", "label": "Home Server", "enabled": true, "isDefault": true, "status": { "online": true } },
            { "id": "agent-02", "label": "Agent 02", "enabled": false, "isDefault": false, "status": { "online": false } }
          ]
        }
        """)
        let clientA = NativeFleetClient(
            transport: transportA,
            cookieProvider: StaticCookieProvider(header: "pocketagent_sid=valid")
        )
        let storeA = NativeHomeStore(service: clientA, lastUsedHostStore: persistence)

        await storeA.refresh(for: hubProfile)
        XCTAssertNil(storeA.errorMessage)
        XCTAssertEqual(storeA.selectedHostID, "homesrv")
        XCTAssertEqual(persistence.loadHostID(forServerID: hubProfile.id), "homesrv")
        XCTAssertTrue(transportA.paths().contains("/h/homesrv/api/sessions"))
        XCTAssertFalse(transportA.paths().contains("/h/agent-02/api/sessions"))

        // Scenario B: remembered host `retired-box` was removed and default `homesrv` is offline ->
        // falls back to first online host `mbp` and updates persistence to `mbp`.
        persistence.saveHostID("retired-box", forServerID: hubProfile.id)
        let transportB = RecordingHubTransport(hostsJSON: """
        {
          "hosts": [
            { "id": "homesrv", "label": "Home Server", "enabled": true, "isDefault": true, "status": { "online": false } },
            { "id": "mbp", "label": "MacBook Pro", "enabled": true, "isDefault": false, "status": { "online": true } }
          ]
        }
        """)
        let clientB = NativeFleetClient(
            transport: transportB,
            cookieProvider: StaticCookieProvider(header: "pocketagent_sid=valid")
        )
        let storeB = NativeHomeStore(service: clientB, lastUsedHostStore: persistence)

        await storeB.refresh(for: hubProfile)
        XCTAssertNil(storeB.errorMessage)
        XCTAssertEqual(storeB.selectedHostID, "mbp")
        XCTAssertEqual(persistence.loadHostID(forServerID: hubProfile.id), "mbp")
        XCTAssertTrue(transportB.paths().contains("/h/mbp/api/sessions"))
    }
}

// MARK: - Test Doubles

private final class HostResolvingMockFleetService: NativeFleetService, @unchecked Sendable {
    private let lock = NSLock()
    private let hosts: [FleetHostItem]
    private var _requestedHostIDs: [String?] = []

    init(hosts: [FleetHostItem]) {
        self.hosts = hosts
    }

    var requestedHostIDs: [String?] {
        lock.withLock { _requestedHostIDs }
    }

    func fetchHomeSnapshot(profile: ServerProfile, selectedHostID: String?) async throws -> NativeFleetSnapshot {
        lock.withLock { _requestedHostIDs.append(selectedHostID) }
        if profile.kind == .standalone {
            return NativeFleetSnapshot(hosts: [], selectedHostID: nil)
        }
        let enabled = hosts.filter(\.enabled)
        let resolved = selectedHostID.flatMap { id in enabled.first(where: { $0.id == id }) }
            ?? enabled.first(where: { $0.isDefault && $0.online })
            ?? enabled.first(where: \.online)
            ?? enabled.first
        let hostID = resolved?.id
        return NativeFleetSnapshot(
            hosts: hosts,
            selectedHostID: hostID,
            pendingApprovals: hostID.map { hid in
                [
                    FleetPendingApprovalItem(
                        approvalID: "ap-\(hid)",
                        sessionID: "sess-\(hid)",
                        hostID: hid,
                        hostLabel: resolved?.label,
                        agentKind: .coding,
                        title: "Approve on \(hid)",
                        subtitle: "Claude",
                        route: "#/h/\(hid)/s/sess-\(hid)",
                        isPreviewLoaded: true
                    )
                ]
            } ?? [],
            sessions: hostID.map { hid in
                [
                    FleetSessionItem(
                        sessionID: "sess-\(hid)",
                        hostID: hid,
                        hostLabel: resolved?.label,
                        title: "Session on \(hid)",
                        agent: "claude",
                        agentDisplayName: "Claude",
                        cwd: "/repo",
                        workspaceLabel: "repo",
                        transport: .structured,
                        status: "running",
                        isLive: true,
                        isBusy: false
                    )
                ]
            } ?? [],
            plannerChats: hostID.map { hid in
                [
                    FleetPlannerChatItem(
                        chatID: "chat-\(hid)",
                        hostID: hid,
                        hostLabel: resolved?.label,
                        workspaceName: "Main",
                        title: "Chat on \(hid)"
                    )
                ]
            } ?? []
        )
    }

    func setPinned(
        profile: ServerProfile,
        hostID: String?,
        kind: NativeFleetPinKind,
        id: String,
        pinned: Bool,
        sessionID: String?,
        conversationID: String?
    ) async throws -> Bool { pinned }

    func stopSession(profile: ServerProfile, hostID: String?, sessionID: String) async throws {}

    func reattachAdoptedSession(
        profile: ServerProfile,
        hostID: String?,
        agent: String,
        cwd: String,
        cols: Int,
        rows: Int,
        adoptTargetID: String
    ) async throws -> FleetReattachSessionResult {
        throw NativeFleetError.notConfigured
    }

    func recreateAndAttachAdoptedSession(
        profile: ServerProfile,
        hostID: String?,
        sessionName: String,
        cwd: String
    ) async throws -> FleetReattachSessionResult {
        throw NativeFleetError.notConfigured
    }

    func resolvePendingApproval(
        profile: ServerProfile,
        item: FleetPendingApprovalItem,
        allow: Bool
    ) async -> AttentionApprovalActionOutcome { .resolved(approvalID: item.approvalID ?? "ap", decision: allow ? .allow : .deny) }
}

private final class PerProfileMockFleetService: NativeFleetService, @unchecked Sendable {
    private let lock = NSLock()
    private let hostsByProfileID: [UUID: [FleetHostItem]]
    private var requestedByProfile: [UUID: [String?]] = [:]

    init(hostsByProfileID: [UUID: [FleetHostItem]]) {
        self.hostsByProfileID = hostsByProfileID
    }

    func requestedHostIDs(for profileID: UUID) -> [String?] {
        lock.withLock { requestedByProfile[profileID] ?? [] }
    }

    func fetchHomeSnapshot(profile: ServerProfile, selectedHostID: String?) async throws -> NativeFleetSnapshot {
        lock.withLock {
            requestedByProfile[profile.id, default: []].append(selectedHostID)
        }
        if profile.kind == .standalone {
            return NativeFleetSnapshot(hosts: [], selectedHostID: nil)
        }
        let hosts = hostsByProfileID[profile.id] ?? []
        let enabled = hosts.filter(\.enabled)
        let resolved = selectedHostID.flatMap { id in enabled.first(where: { $0.id == id }) }
            ?? enabled.first(where: { $0.isDefault && $0.online })
            ?? enabled.first(where: \.online)
            ?? enabled.first
        return NativeFleetSnapshot(hosts: hosts, selectedHostID: resolved?.id)
    }

    func setPinned(
        profile: ServerProfile,
        hostID: String?,
        kind: NativeFleetPinKind,
        id: String,
        pinned: Bool,
        sessionID: String?,
        conversationID: String?
    ) async throws -> Bool { pinned }

    func stopSession(profile: ServerProfile, hostID: String?, sessionID: String) async throws {}

    func reattachAdoptedSession(
        profile: ServerProfile,
        hostID: String?,
        agent: String,
        cwd: String,
        cols: Int,
        rows: Int,
        adoptTargetID: String
    ) async throws -> FleetReattachSessionResult {
        throw NativeFleetError.notConfigured
    }

    func recreateAndAttachAdoptedSession(
        profile: ServerProfile,
        hostID: String?,
        sessionName: String,
        cwd: String
    ) async throws -> FleetReattachSessionResult {
        throw NativeFleetError.notConfigured
    }

    func resolvePendingApproval(
        profile: ServerProfile,
        item: FleetPendingApprovalItem,
        allow: Bool
    ) async -> AttentionApprovalActionOutcome { .resolved(approvalID: item.approvalID ?? "ap", decision: allow ? .allow : .deny) }
}

private final class RecordingHubTransport: HeadlessHTTPTransport, @unchecked Sendable {
    private let lock = NSLock()
    private let hostsJSON: String
    private var recordedPaths: [String] = []

    init(hostsJSON: String) {
        self.hostsJSON = hostsJSON
    }

    func paths() -> [String] {
        lock.withLock { recordedPaths }
    }

    func data(for request: URLRequest, originGuard: OriginGuard) async throws -> (Data, HTTPURLResponse) {
        let url = request.url!
        lock.withLock { recordedPaths.append(url.path) }
        let body: String
        switch url.path {
        case "/api/hub/hosts":
            body = hostsJSON
        case "/api/hub/agents/summary":
            body = "{\"hosts\":[]}"
        case let p where p.hasSuffix("/api/projects"):
            body = "{\"projects\":[]}"
        case let p where p.hasSuffix("/api/sessions"):
            body = "{\"sessions\":[]}"
        case let p where p.hasSuffix("/api/planner/chats"):
            body = "{\"chats\":[]}"
        case let p where p.hasSuffix("/api/notes/vaults"):
            body = "{\"vaults\":[]}"
        case let p where p.hasSuffix("/api/browsers"):
            body = "{\"browsers\":[]}"
        default:
            body = "{}"
        }
        let response = HTTPURLResponse(
            url: url,
            statusCode: 200,
            httpVersion: "HTTP/1.1",
            headerFields: ["Content-Type": "application/json"]
        )!
        return (Data(body.utf8), response)
    }

    func streamSSE(
        for request: URLRequest,
        originGuard: OriginGuard,
        maxBytes: Int,
        onLine: @Sendable (String) -> Bool
    ) async throws -> HTTPURLResponse {
        HTTPURLResponse(
            url: request.url!,
            statusCode: 200,
            httpVersion: "HTTP/1.1",
            headerFields: ["Content-Type": "text/event-stream"]
        )!
    }
}

private struct StaticCookieProvider: SessionCookieProvider, Sendable {
    let header: String?
    func cookieHeader(for url: URL) async -> String? { header }
}
