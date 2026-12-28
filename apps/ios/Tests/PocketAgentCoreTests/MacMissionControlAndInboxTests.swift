import Foundation
@testable import PocketAgentCore
import XCTest

// MARK: - Deterministic Stubs (Zero Network, Strictly In-Memory)

private final class StubM1CLauncherService: NativeSessionLauncherService, @unchecked Sendable {
    var responsesByHost: [String: Result<NativeLaunchOptionsSnapshot, Error>] = [:]
    var lastRequestedHostID: String?

    func fetchLaunchOptions(
        profile: ServerProfile,
        hostID: String?,
        knownHosts: [FleetHostItem]
    ) async throws -> NativeLaunchOptionsSnapshot {
        let key = hostID ?? "local"
        lastRequestedHostID = hostID
        if let result = responsesByHost[key] {
            return try result.get()
        }
        return NativeLaunchOptionsSnapshot()
    }

    func launchCodingSession(
        profile: ServerProfile,
        draft: NativeCodingSessionLaunchDraft,
        agentOption: NativeLaunchAgentOption?
    ) async throws -> NativeSessionLaunchResult {
        NativeSessionLaunchResult(
            kind: .codingSession,
            id: "sess-1",
            hostID: draft.hostID,
            title: draft.title ?? "Session",
            agentDisplayName: agentOption?.displayName ?? draft.agent,
            cwd: draft.cwd,
            transport: draft.transport,
            skipPermissionsEnabled: draft.skipPermissions,
            hashRoute: FastPathRouteBuilder.sessionHash(sessionID: "sess-1", hostID: draft.hostID),
            initialPrompt: draft.initialPrompt.isEmpty ? nil : draft.initialPrompt
        )
    }

    func launchPocketChat(
        profile: ServerProfile,
        draft: NativePocketChatLaunchDraft,
        workspaceNameFallback: String?
    ) async throws -> NativeSessionLaunchResult {
        NativeSessionLaunchResult(
            kind: .pocketAgent,
            id: "chat-1",
            hostID: draft.hostID,
            title: draft.title ?? "Chat",
            agentDisplayName: workspaceNameFallback ?? "Pocket Agent",
            hashRoute: FastPathRouteBuilder.plannerChatHash(chatID: "chat-1", hostID: draft.hostID),
            initialPrompt: draft.initialPrompt.isEmpty ? nil : draft.initialPrompt
        )
    }
}

private final class StubM1CMissionService: NativeMissionControlService, @unchecked Sendable {
    var snapshot = MissionControlSnapshot()
    var resolvedCalls: [(String, String, Bool)] = []
    var stoppedCardIDs: [String] = []

    func fetchBoardSnapshot(
        profile: ServerProfile,
        knownHosts: [FleetHostItem]
    ) async throws -> MissionControlSnapshot {
        snapshot
    }

    func resolveApproval(
        profile: ServerProfile,
        card: MissionControlCard,
        expectedApprovalID: String,
        allow: Bool
    ) async -> AttentionApprovalActionOutcome {
        resolvedCalls.append((card.id, expectedApprovalID, allow))
        return .resolved(approvalID: expectedApprovalID, decision: allow ? .allow : .deny)
    }

    func stopCard(profile: ServerProfile, card: MissionControlCard) async throws {
        stoppedCardIDs.append(card.id)
    }
}

private final class StubM1CUsageService: NativeUsageService, @unchecked Sendable {
    var snapshot = NativeUsageSnapshot()

    func fetchUsageSnapshot(
        profile: ServerProfile,
        knownHosts: [FleetHostItem]
    ) async throws -> NativeUsageSnapshot {
        snapshot
    }
}

private final class StubM1CInboxService: AttentionInboxService, @unchecked Sendable {
    var snapshot = AttentionInboxSnapshot()
    var approvalSubmissions = 0

    func fetchSnapshot(
        profile: ServerProfile,
        activeHostID: String?,
        asOfDate: String
    ) async throws -> AttentionInboxSnapshot {
        snapshot
    }

    func submitApprovalDecision(
        profile: ServerProfile,
        item: AttentionApprovalItem,
        decision: AttentionApprovalDecision
    ) async -> AttentionApprovalActionOutcome {
        approvalSubmissions += 1
        return .resolved(approvalID: item.approvalID ?? "req-1", decision: decision)
    }

    func sendCIFailureToAgent(
        profile: ServerProfile,
        item: AttentionCIFailureItem
    ) async -> AttentionCISendOutcome {
        .sent(watchID: item.watchID, delivery: "sent", targetRoute: item.chatRoute)
    }

    func toggleDigestCheckbox(
        profile: ServerProfile,
        digest: AttentionDigestDocument,
        line: Int
    ) async -> AttentionDigestToggleOutcome {
        .toggled(line: line, checked: true, newVersion: "v2")
    }
}

private final class StubM1CChatService: NativeChatService, @unchecked Sendable {
    func fetchHistory(profile: ServerProfile, target: FastPathTargetSelection) async throws -> [NativeChatEvent] { [] }
    func subscribePlannerEvents(profile: ServerProfile, chatID: String, hostID: String?, onEvent: @escaping @Sendable (NativeChatEvent) -> Void) async throws {}
    func sendPlannerMessage(profile: ServerProfile, chatID: String, hostID: String?, content: String, attachmentIDs: [String], onEvent: @escaping @Sendable (NativeChatEvent) -> Void) async throws {}
    func queuePlannerMessage(profile: ServerProfile, chatID: String, hostID: String?, content: String, attachmentIDs: [String]) async throws -> Int { 1 }
    func resolvePlannerApproval(profile: ServerProfile, chatID: String, hostID: String?, approvalID: String, choice: NativeChatApprovalChoice, onEvent: @escaping @Sendable (NativeChatEvent) -> Void) async throws {}
    func interruptPlannerChat(profile: ServerProfile, chatID: String, hostID: String?) async throws {}
    func resolveSessionPermission(profile: ServerProfile, sessionID: String, hostID: String?, requestID: String, choice: NativeChatApprovalChoice) async throws {}
    func connectStructuredSession(profile: ServerProfile, sessionID: String, hostID: String?, afterSeq: Int?, epoch: String?, onFrame: @escaping @Sendable (NativeStructuredWSFrame) -> Void, onClosed: @escaping @Sendable (NativeChatError?) -> Void) async throws -> NativeStructuredSessionSocket {
        fatalError("unused")
    }
    func uploadAttachment(profile: ServerProfile, hostID: String?, fileName: String, mimeType: String, data: Data) async throws -> String { "att-1" }
    func markRead(profile: ServerProfile, target: FastPathTargetSelection) async {}
}

// MARK: - PA-419 macOS M1C Policy & Lifecycle Tests

final class MacMissionControlAndInboxTests: XCTestCase {
    private func makeProfile(kind: ServerKind = .hub) throws -> ServerProfile {
        try ServerProfile(
            name: kind == .hub ? "Home Hub" : "Local Server",
            urlString: "https://hub.example.com",
            kind: kind
        )
    }

    func testMacOSDefaultCapabilitiesAdvertiseAttentionInbox() {
        let caps = BridgeCapabilities.macOSDefault()
        XCTAssertTrue(caps.attentionInbox)
        XCTAssertTrue(caps.commandPalette)
        XCTAssertTrue(caps.multiWindow)
        XCTAssertFalse(caps.apns)
    }

    func testEffectiveMissionControlWarningsIncludePartialOfflineHubHosts() {
        let hosts = [
            FleetHostItem(id: "h1", label: "Alpha", enabled: true, online: true),
            FleetHostItem(id: "h2", label: "Beta", enabled: true, online: false),
            FleetHostItem(id: "h3", label: "Gamma", enabled: false, online: false),
            FleetHostItem(id: "h4", label: "Delta", enabled: true, online: false),
        ]

        let warnings = MacFastPathPolicy.effectiveMissionControlWarnings(
            storeWarnings: ["Alpha: could not fetch active sessions.", "Alpha: could not fetch active sessions."],
            hosts: hosts,
            isHub: true
        )

        XCTAssertEqual(warnings, [
            "Alpha: could not fetch active sessions.",
            "Beta: host is offline (not included in board).",
            "Delta: host is offline (not included in board).",
        ])
    }

    func testEffectiveMissionControlWarningsSuppressDuplicateAllOfflineAndStandalone() {
        let allOffline = [
            FleetHostItem(id: "h1", label: "Alpha", enabled: true, online: false),
            FleetHostItem(id: "h2", label: "Beta", enabled: true, online: false),
        ]

        XCTAssertEqual(
            MacFastPathPolicy.effectiveMissionControlWarnings(
                storeWarnings: ["All Hub hosts are currently offline."],
                hosts: allOffline,
                isHub: true
            ),
            ["All Hub hosts are currently offline."]
        )

        XCTAssertEqual(
            MacFastPathPolicy.effectiveMissionControlWarnings(
                storeWarnings: [],
                hosts: allOffline,
                isHub: true
            ),
            ["All Hub hosts are currently offline."]
        )

        XCTAssertEqual(
            MacFastPathPolicy.effectiveMissionControlWarnings(
                storeWarnings: ["Server: partial warning"],
                hosts: allOffline,
                isHub: false
            ),
            ["Server: partial warning"]
        )
    }

    func testResolveNewSessionDestinationRespectsFastPathAndTerminalFlags() {
        let structured = NativeSessionLaunchResult(
            kind: .codingSession,
            id: "s1",
            hostID: "h1",
            title: "Fix bug",
            agentDisplayName: "Claude",
            cwd: "/repo",
            transport: .structured,
            hashRoute: "#/h/h1/s/s1",
            initialPrompt: "Investigate test failure"
        )
        let terminal = NativeSessionLaunchResult(
            kind: .codingSession,
            id: "s2",
            hostID: nil,
            title: "Shell",
            agentDisplayName: "Shell",
            cwd: "/repo",
            transport: .terminal,
            hashRoute: "#/s/s2"
        )
        let pocket = NativeSessionLaunchResult(
            kind: .pocketAgent,
            id: "p1",
            hostID: nil,
            title: "Planner",
            agentDisplayName: "Default",
            hashRoute: "#/planner/p1",
            initialPrompt: "Plan M2"
        )

        if case .nativeChat(let target, let prompt) = MacFastPathPolicy.resolveNewSessionDestination(
            result: structured,
            isFastPathEnabled: true,
            useNativeTerminal: false
        ) {
            XCTAssertTrue(target.isCodingSession)
            XCTAssertEqual(prompt, "Investigate test failure")
        } else {
            XCTFail("Expected nativeChat for structured session when Fast-Path is enabled")
        }

        XCTAssertEqual(
            MacFastPathPolicy.resolveNewSessionDestination(
                result: terminal,
                isFastPathEnabled: true,
                useNativeTerminal: false
            ),
            .webView(hashRoute: "#/s/s2", reason: .terminal)
        )

        if case .nativeTerminal(let target) = MacFastPathPolicy.resolveNewSessionDestination(
            result: terminal,
            isFastPathEnabled: true,
            useNativeTerminal: true
        ) {
            XCTAssertTrue(target.isTerminalSession)
        } else {
            XCTFail("Expected nativeTerminal when useNativeTerminal is true")
        }

        XCTAssertEqual(
            MacFastPathPolicy.resolveNewSessionDestination(
                result: pocket,
                isFastPathEnabled: false,
                useNativeTerminal: true
            ),
            .webView(hashRoute: "#/planner/p1", reason: .route)
        )
    }

    func testInitialPromptQueueingUsageRingsAndWindowTitleHonorLockState() {
        XCTAssertTrue(MacFastPathPolicy.canQueueInitialPromptOnLaunch(isFastPathEnabled: true, isLocked: false))
        XCTAssertFalse(MacFastPathPolicy.canQueueInitialPromptOnLaunch(isFastPathEnabled: false, isLocked: false))
        XCTAssertFalse(MacFastPathPolicy.canQueueInitialPromptOnLaunch(isFastPathEnabled: true, isLocked: true))

        XCTAssertTrue(MacFastPathPolicy.shouldPresentUsageRings(renderableCount: 2, isLoading: false, isLocked: false))
        XCTAssertTrue(MacFastPathPolicy.shouldPresentUsageRings(renderableCount: 0, isLoading: true, isLocked: false))
        XCTAssertFalse(MacFastPathPolicy.shouldPresentUsageRings(renderableCount: 0, isLoading: false, isLocked: false))
        XCTAssertFalse(MacFastPathPolicy.shouldPresentUsageRings(renderableCount: 3, isLoading: true, isLocked: true))

        let unlocked = MacFastPathPolicy.effectiveNativeWindowTitle(
            profileName: "Home Hub",
            selectedTarget: nil,
            isLocked: false,
            isShowingMissionControl: true
        )
        XCTAssertEqual(unlocked.title, "Mission Control")
        XCTAssertEqual(unlocked.subtitle, "Home Hub")

        let locked = MacFastPathPolicy.effectiveNativeWindowTitle(
            profileName: "Home Hub",
            selectedTarget: nil,
            isLocked: true,
            isShowingMissionControl: true
        )
        XCTAssertEqual(locked.title, WindowTitleConstants.defaultTitle)
        XCTAssertNil(locked.subtitle)
    }

    @MainActor
    func testLauncherSwitchHostIsolatesStaleStateAndResetsSkipPermissions() async throws {
        let profile = try makeProfile(kind: .hub)
        let service = StubM1CLauncherService()
        let hostA = FleetHostItem(id: "host-a", label: "Host A", enabled: true, online: true)
        let hostB = FleetHostItem(id: "host-b", label: "Host B", enabled: true, online: false)

        service.responsesByHost["host-a"] = .success(NativeLaunchOptionsSnapshot(
            hosts: [hostA, hostB],
            selectedHostID: "host-a",
            workspaces: [NativeLaunchWorkspaceOption(path: "/srv/a/repo", name: "repo", isGitRepo: true)],
            agents: [NativeLaunchAgentOption(
                id: "claude",
                displayName: "Claude",
                available: true,
                transports: [.structured, .terminal],
                defaultTransport: .structured,
                supportsSkipPermissions: true
            )],
            pocketAgents: [NativeLaunchPocketAgentOption(id: "pa-a", name: "Alpha Bot", isDefault: true)],
            pocketModels: [NativeLaunchModelOption(value: "m-a", displayName: "Model A")]
        ))
        service.responsesByHost["host-b"] = .failure(NativeSessionLauncherError.networkError("Host B offline"))

        let store = NativeSessionLauncherStore(service: service)
        await store.loadOptions(profile: profile, hostID: "host-a")

        XCTAssertEqual(store.selectedHostID, "host-a")
        XCTAssertEqual(store.selectedWorkspacePath, "/srv/a/repo")
        XCTAssertEqual(store.selectedAgentID, "claude")
        XCTAssertFalse(store.skipPermissions, "skipPermissions must always default to false")

        store.skipPermissions = true
        store.worktreeMode = .newWorktree
        store.branchName = "feature/stale"
        XCTAssertTrue(store.canSubmit)

        await store.switchHost(to: "host-b", profile: profile)

        XCTAssertEqual(store.selectedHostID, "host-b")
        XCTAssertFalse(store.skipPermissions, "switching host must reset skipPermissions to false")
        XCTAssertTrue(store.workspaces.isEmpty)
        XCTAssertTrue(store.agents.isEmpty)
        XCTAssertTrue(store.pocketAgents.isEmpty)
        XCTAssertTrue(store.pocketModels.isEmpty)
        XCTAssertEqual(store.selectedWorkspacePath, "")
        XCTAssertEqual(store.selectedAgentID, "")
        XCTAssertEqual(store.branchName, "")
        XCTAssertEqual(store.worktreeMode, .main)
        XCTAssertFalse(store.canSubmit, "must not allow submitting stale host-a options while host-b is selected")
        XCTAssertNotNil(store.errorMessage)
    }

    @MainActor
    func testM1CStoresRefuseImplicitApprovalsAndWipeOnLockLogoutSwitchDelete() async throws {
        let profile = try makeProfile(kind: .standalone)

        let inboxService = StubM1CInboxService()
        let approvalItem = AttentionApprovalItem(
            approvalID: "apr-1",
            sessionID: "s-1",
            agentKind: .coding,
            title: "Run tests",
            route: "#/s/s-1"
        )
        inboxService.snapshot = AttentionInboxSnapshot(approvals: [approvalItem])
        let inboxStore = AttentionInboxStore(service: inboxService)
        await inboxStore.refresh(for: profile)
        XCTAssertEqual(inboxStore.approvals.count, 1)

        let implicitOutcome = await inboxStore.resolveApproval(
            itemID: approvalItem.id,
            decision: .allow,
            explicitUserAction: false,
            profile: profile
        )
        XCTAssertEqual(implicitOutcome, .requiresExplicitUserAction)
        XCTAssertEqual(inboxService.approvalSubmissions, 0)

        let missionService = StubM1CMissionService()
        let card = MissionControlCard(
            kind: .codingSession,
            itemID: "s-1",
            title: "Run tests",
            agentDisplayName: "Claude",
            awaitingApproval: true,
            pendingApprovalsCount: 1,
            pendingApprovalID: "apr-1",
            approvalToolName: "bash",
            approvalInputPreview: "npm test",
            isApprovalPreviewLoaded: true
        )
        missionService.snapshot = MissionControlSnapshot(cards: [card])
        let missionStore = NativeMissionControlStore(service: missionService)
        await missionStore.refresh(for: profile)
        XCTAssertEqual(missionStore.needsYouCards.count, 1)

        let missionImplicit = await missionStore.resolveApproval(
            cardID: card.id,
            expectedApprovalID: "apr-1",
            allow: true,
            explicitUserAction: false,
            profile: profile
        )
        XCTAssertEqual(missionImplicit, .requiresExplicitUserAction)
        XCTAssertTrue(missionService.resolvedCalls.isEmpty)

        let unconfirmedStop = await missionStore.stopCard(
            cardID: card.id,
            confirmedByUser: false,
            profile: profile
        )
        XCTAssertFalse(unconfirmedStop)
        XCTAssertTrue(missionService.stoppedCardIDs.isEmpty)

        let usageService = StubM1CUsageService()
        usageService.snapshot = NativeUsageSnapshot(providers: [
            NativeUsageProviderSnapshot(
                provider: .claude,
                available: true,
                percentUsed: 42,
                windowLabel: "5h"
            ),
        ])
        let usageStore = NativeUsageStore(service: usageService)
        await usageStore.refresh(for: profile)
        XCTAssertEqual(usageStore.renderableProviders.count, 1)

        let chatStore = NativeChatStore(service: StubM1CChatService())
        chatStore.queueInitialPromptForLaunch("secret prompt", profileID: profile.id, targetID: "session:local:s-1")

        let launcherStore = NativeSessionLauncherStore(service: StubM1CLauncherService())
        launcherStore.initialPrompt = "secret draft"
        launcherStore.skipPermissions = true

        // Lock wipes all stores and denies approvals.
        inboxStore.setLocked(true)
        missionStore.setLocked(true)
        usageStore.setLocked(true)
        launcherStore.setLocked(true)
        chatStore.setLocked(true)

        XCTAssertTrue(inboxStore.isEmpty)
        XCTAssertTrue(missionStore.allCards.isEmpty)
        XCTAssertTrue(usageStore.providers.isEmpty)
        XCTAssertEqual(launcherStore.initialPrompt, "")
        XCTAssertFalse(launcherStore.skipPermissions)

        let lockedInboxOutcome = await inboxStore.resolveApproval(
            itemID: approvalItem.id,
            decision: .allow,
            explicitUserAction: true,
            profile: profile
        )
        XCTAssertEqual(lockedInboxOutcome, .deniedWhileLocked)

        // Unlock, repopulate, verify logout / server switch / server delete wipe.
        for lifecycle in ["logout", "switch", "delete"] {
            inboxStore.setLocked(false)
            missionStore.setLocked(false)
            usageStore.setLocked(false)
            launcherStore.setLocked(false)
            inboxStore.setAuthenticated(true)
            missionStore.setAuthenticated(true)
            usageStore.setAuthenticated(true)
            launcherStore.setAuthenticated(true)

            await inboxStore.refresh(for: profile)
            await missionStore.refresh(for: profile)
            await usageStore.refresh(for: profile)
            launcherStore.initialPrompt = "draft-\(lifecycle)"
            launcherStore.skipPermissions = true

            XCTAssertEqual(inboxStore.approvals.count, 1)
            XCTAssertEqual(missionStore.allCards.count, 1)
            XCTAssertEqual(usageStore.providers.count, 1)

            switch lifecycle {
            case "logout":
                inboxStore.setAuthenticated(false)
                missionStore.setAuthenticated(false)
                usageStore.setAuthenticated(false)
                launcherStore.setAuthenticated(false)
            case "switch":
                inboxStore.handleServerSwitched()
                missionStore.handleServerSwitched()
                usageStore.handleServerSwitched()
                launcherStore.handleServerSwitched()
            default:
                inboxStore.handleServerDeleted()
                missionStore.handleServerDeleted()
                usageStore.handleServerDeleted()
                launcherStore.handleServerDeleted()
            }

            XCTAssertTrue(inboxStore.isEmpty, "inbox must wipe on \(lifecycle)")
            XCTAssertTrue(missionStore.allCards.isEmpty, "mission must wipe on \(lifecycle)")
            XCTAssertTrue(usageStore.providers.isEmpty, "usage must wipe on \(lifecycle)")
            XCTAssertEqual(launcherStore.initialPrompt, "", "launcher prompt must wipe on \(lifecycle)")
            XCTAssertFalse(launcherStore.skipPermissions, "launcher skipPermissions must reset on \(lifecycle)")
        }
    }

    func testUsageParserIgnoresUnknownProvidersCleanly() throws {
        let json = """
        {
          "usage": [
            { "agent": "claude", "available": true, "percentUsed": 35, "windowLabel": "5h" },
            { "agent": "future-unknown-cli", "available": true, "percentUsed": 99, "windowLabel": "5h" },
            { "agent": "codex", "available": true, "windows": [{ "label": "5h", "percentUsed": 18 }] }
          ]
        }
        """
        let decoded = try NativeUsageParser.decodeUsageResponse(data: Data(json.utf8))
        XCTAssertEqual(decoded.providers.map(\.provider), [.claude, .codex])
        XCTAssertEqual(decoded.ignoredProviderCount, 1)
    }
}
