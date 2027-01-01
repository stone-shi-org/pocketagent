import Foundation
import XCTest
@testable import PocketAgentCore

// MARK: - PA-434 Tests: macOS Inspector Info Tab Models, Formatting & Grouping

final class WorkspaceInspectorInfoTests: XCTestCase {

    // MARK: - Tabs, Titles, Persistence & Narrow-Window Sheet Mode

    func testInspectorTabsOrderTitlesAndMacVsIOSDefaults() {
        XCTAssertEqual(
            WorkspaceInspectorTab.macTabs,
            [.info, .diff, .code, .artifacts, .terminal]
        )
        XCTAssertEqual(
            WorkspaceInspectorTab.macTabs.map(\.macTitle),
            ["Info", "Changes", "Files", "Artifacts", "Terminal"]
        )
        // Default availableTabs preserves backward compatibility when hasInfo is omitted;
        // passing hasInfo: true prepends .info for iPhone/compact iPad modal sheets (PA-449).
        XCTAssertEqual(WorkspaceInspectorTab.diff.title, "Diff")
        let iosTabsWithoutInfo = WorkspaceSplitLayoutCalculator.availableTabs(
            hasGitDiff: true,
            hasWorkspaceFiles: true,
            hasPairedTerminalCwd: true,
            hasArtifacts: true
        )
        XCTAssertFalse(iosTabsWithoutInfo.contains(.info))
        XCTAssertEqual(iosTabsWithoutInfo, [.diff, .code, .terminal, .artifacts])

        let iosTabsWithInfo = WorkspaceSplitLayoutCalculator.availableTabs(
            hasGitDiff: true,
            hasWorkspaceFiles: true,
            hasPairedTerminalCwd: true,
            hasArtifacts: true,
            hasInfo: true
        )
        XCTAssertEqual(iosTabsWithInfo, [.info, .diff, .code, .terminal, .artifacts])

        let suiteName = "com.shifamily.pocketagent.tests.infoTab.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let prefs = WorkspaceSplitPreferencesStore(defaults: defaults)
        // macOS, iPadOS (PA-445), and iPhone (PA-449) all support and default to Info.
        XCTAssertEqual(prefs.loadTab(for: .mac), .info)
        XCTAssertEqual(prefs.loadTab(for: .iphone), .info)
        XCTAssertEqual(prefs.loadTab(for: .ipadPortrait), .info)
        XCTAssertEqual(prefs.loadTab(for: .ipadLandscape), .info)

        // Remembers last tab on macOS and iPhone (including .info).
        prefs.saveTab(.artifacts, for: .mac)
        XCTAssertEqual(prefs.loadTab(for: .mac), .artifacts)
        prefs.saveTab(.info, for: .mac)
        XCTAssertEqual(prefs.loadTab(for: .mac), .info)

        prefs.saveTab(.diff, for: .iphone)
        XCTAssertEqual(prefs.loadTab(for: .iphone), .diff)
        prefs.saveTab(.info, for: .iphone)
        XCTAssertEqual(prefs.loadTab(for: .iphone), .info)
    }

    func testMacWindowPresentationModeDockedVsSheetForNarrowWindows() {
        // Native Fast-Path (visible sidebar column): docks at >= 880pt, collapses to sheet below.
        XCTAssertEqual(
            WorkspaceSplitLayoutCalculator.macWindowPresentationMode(windowWidth: 1180, hasSidebarColumn: true),
            .dockedSideBySide
        )
        XCTAssertEqual(
            WorkspaceSplitLayoutCalculator.macWindowPresentationMode(windowWidth: 880, hasSidebarColumn: true),
            .dockedSideBySide
        )
        XCTAssertEqual(
            WorkspaceSplitLayoutCalculator.macWindowPresentationMode(windowWidth: 879, hasSidebarColumn: true),
            .sheet
        )
        XCTAssertEqual(
            WorkspaceSplitLayoutCalculator.macWindowPresentationMode(windowWidth: 720, hasSidebarColumn: true),
            .sheet
        )

        // Without sidebar column (e.g. WebView / breakout): uses standard 600pt threshold.
        XCTAssertEqual(
            WorkspaceSplitLayoutCalculator.macWindowPresentationMode(windowWidth: 720, hasSidebarColumn: false),
            .dockedSideBySide
        )
        XCTAssertEqual(
            WorkspaceSplitLayoutCalculator.macWindowPresentationMode(windowWidth: 600, hasSidebarColumn: false),
            .dockedSideBySide
        )
        XCTAssertEqual(
            WorkspaceSplitLayoutCalculator.macWindowPresentationMode(windowWidth: 599, hasSidebarColumn: false),
            .sheet
        )
        XCTAssertEqual(
            WorkspaceSplitLayoutCalculator.macWindowPresentationMode(windowWidth: .nan, hasSidebarColumn: false),
            .sheet
        )
    }

    // MARK: - Thin Gray / Orange (>= 80%) Meters

    func testMeterToneGrayBelow80AndOrangeFrom80() {
        XCTAssertEqual(WorkspaceInspectorInfoBuilder.meterTone(percent: 0), .neutral)
        XCTAssertEqual(WorkspaceInspectorInfoBuilder.meterTone(percent: 38), .neutral)
        XCTAssertEqual(WorkspaceInspectorInfoBuilder.meterTone(percent: 79.9), .neutral)
        XCTAssertEqual(WorkspaceInspectorInfoBuilder.meterTone(percent: 80.0), .warn)
        XCTAssertEqual(WorkspaceInspectorInfoBuilder.meterTone(percent: 95.0), .warn)
        XCTAssertEqual(WorkspaceInspectorInfoBuilder.meterTone(percent: 100.0), .warn)
        XCTAssertEqual(WorkspaceInspectorInfoBuilder.meterTone(percent: .nan), .neutral)
        XCTAssertEqual(WorkspaceInspectorInfoBuilder.meterTone(percent: -.infinity), .neutral)
    }

    func testContextMeterRowFormattingAnd80PercentThreshold() {
        let normal = WorkspaceInspectorInfoBuilder.buildContextMeterRow(
            NativeContextUsage(usedTokens: 76_000, contextWindow: 200_000)
        )
        XCTAssertEqual(normal.label, "Context")
        XCTAssertEqual(normal.valueText, "38%")
        XCTAssertEqual(normal.percent, 38)
        XCTAssertEqual(normal.fraction, 0.38, accuracy: 0.001)
        XCTAssertEqual(normal.tone, .neutral)
        XCTAssertEqual(normal.detail, "76,000 / 200,000 tokens")

        let tiny = WorkspaceInspectorInfoBuilder.buildContextMeterRow(
            NativeContextUsage(usedTokens: 50, contextWindow: 200_000)
        )
        XCTAssertEqual(tiny.valueText, "<1%")
        XCTAssertEqual(tiny.tone, .neutral)

        let boundary79 = WorkspaceInspectorInfoBuilder.buildContextMeterRow(
            NativeContextUsage(usedTokens: 158_000, contextWindow: 200_000)
        )
        XCTAssertEqual(boundary79.percent, 79)
        XCTAssertEqual(boundary79.tone, .neutral)

        let boundary80 = WorkspaceInspectorInfoBuilder.buildContextMeterRow(
            NativeContextUsage(usedTokens: 160_000, contextWindow: 200_000)
        )
        XCTAssertEqual(boundary80.percent, 80)
        XCTAssertEqual(boundary80.tone, .warn)
    }

    func testProviderLimitRowsPrioritizeActiveProviderFormatResetsAndScopeToHost() {
        let now = Date(timeIntervalSince1970: 1_750_000_000)
        let twoHoursLater = now.addingTimeInterval(2 * 3600).timeIntervalSince1970

        let claudeH1 = NativeUsageProviderSnapshot(
            provider: .claude,
            displayName: "Claude",
            available: true,
            windows: [
                NativeUsageWindow(
                    label: "5h",
                    percentUsed: 61,
                    resetsAtLabel: "4:30pm",
                    resetsAtEpochSec: twoHoursLater
                ),
                NativeUsageWindow(
                    label: "weekly",
                    percentUsed: 84,
                    resetsAtLabel: "Mon 9am"
                ),
            ],
            hostID: "h1",
            hostLabel: "homesrv"
        )
        let codexH1 = NativeUsageProviderSnapshot(
            provider: .codex,
            displayName: "Codex",
            available: true,
            windows: [
                NativeUsageWindow(label: "5h", percentUsed: 25, resetsAtLabel: "6:00pm")
            ],
            hostID: "h1",
            hostLabel: "homesrv"
        )
        let claudeH2 = NativeUsageProviderSnapshot(
            provider: .claude,
            displayName: "Claude",
            available: true,
            windows: [NativeUsageWindow(label: "5h", percentUsed: 99)],
            hostID: "h2",
            hostLabel: "other"
        )

        // Single provider on host -> clean unprefixed window labels ("5-hour limit", "Weekly limit").
        let singleRows = WorkspaceInspectorInfoBuilder.buildProviderLimitRows(
            providers: [claudeH1, claudeH2],
            isHub: true,
            selectedHostID: "h1",
            activeAgentID: "claude",
            now: now
        )
        XCTAssertEqual(singleRows.count, 2)
        XCTAssertEqual(singleRows[0].label, "5-hour limit")
        XCTAssertEqual(singleRows[0].valueText, "61%")
        XCTAssertEqual(singleRows[0].tone, .neutral)
        XCTAssertEqual(singleRows[0].detail, "Resets in 2h (4:30pm)")
        XCTAssertEqual(singleRows[1].label, "Weekly limit")
        XCTAssertEqual(singleRows[1].valueText, "84%")
        XCTAssertEqual(singleRows[1].tone, .warn)
        XCTAssertEqual(singleRows[1].detail, "Resets Mon 9am")

        // Multiple providers on host -> active agent's provider sorted first, prefixed cleanly.
        let multiRows = WorkspaceInspectorInfoBuilder.buildProviderLimitRows(
            providers: [claudeH1, codexH1, claudeH2],
            isHub: true,
            selectedHostID: "h1",
            activeAgentID: "codex",
            now: now
        )
        XCTAssertEqual(multiRows.count, 3)
        XCTAssertEqual(multiRows[0].label, "Codex · 5-hour limit")
        XCTAssertEqual(multiRows[1].label, "Claude · 5-hour limit")
        XCTAssertEqual(multiRows[2].label, "Claude · Weekly limit")
    }

    // MARK: - Cost, Approvals, Kept Alive & Changed Files

    func testCostRowFormattingAndTokenFallback() {
        let dollars = WorkspaceInspectorInfoBuilder.buildCostRow(
            spend: NativeUsageSpendBreakdown(spendUsd: 1.42, totalTokens: 12_500)
        )
        XCTAssertEqual(dollars?.label, "Cost")
        XCTAssertEqual(dollars?.value, "$1.42")
        XCTAssertEqual(dollars?.detail, "12.5k tokens")

        let subCent = WorkspaceInspectorInfoBuilder.buildCostRow(
            spend: NativeUsageSpendBreakdown(spendUsd: 0.0042)
        )
        XCTAssertEqual(subCent?.value, "$0.0042")
        XCTAssertNil(subCent?.detail)

        let tokensOnly = WorkspaceInspectorInfoBuilder.buildCostRow(
            spend: NativeUsageSpendBreakdown(inputTokens: 1_000_000, outputTokens: 500_000)
        )
        XCTAssertEqual(tokensOnly?.label, "Tokens")
        XCTAssertEqual(tokensOnly?.value, "1.5M tokens")

        XCTAssertNil(WorkspaceInspectorInfoBuilder.buildCostRow(spend: nil))
        XCTAssertNil(WorkspaceInspectorInfoBuilder.buildCostRow(spend: NativeUsageSpendBreakdown()))
    }

    func testApprovalsAndKeptAliveFormatting() {
        let normalSession = NativeChatSessionMetadata(id: "s1", holderMode: "held")
        let askFirst = WorkspaceInspectorInfoBuilder.buildCodingApprovalsRow(
            session: normalSession,
            currentModeID: "default",
            currentModeLabel: "Default"
        )
        XCTAssertEqual(askFirst.value, "Ask first")
        XCTAssertEqual(askFirst.tone, .primary)

        let autoMode = WorkspaceInspectorInfoBuilder.buildCodingApprovalsRow(
            session: normalSession,
            currentModeID: "auto",
            currentModeLabel: "Auto"
        )
        XCTAssertEqual(autoMode.value, "Auto-approve · Auto")
        XCTAssertEqual(autoMode.tone, .warning)

        let skipSession = NativeChatSessionMetadata(id: "s2", skipPermissionsEnabled: true)
        let bypassed = WorkspaceInspectorInfoBuilder.buildCodingApprovalsRow(
            session: skipSession,
            currentModeID: "default",
            currentModeLabel: "Default"
        )
        XCTAssertEqual(bypassed.value, "Auto-approve")
        XCTAssertEqual(bypassed.tone, .warning)

        let editsSession = NativeChatSessionMetadata(id: "s3", approvalDisclosure: "Edits auto-approved.")
        let editsRow = WorkspaceInspectorInfoBuilder.buildCodingApprovalsRow(
            session: editsSession,
            currentModeID: "default",
            currentModeLabel: "Default"
        )
        XCTAssertEqual(editsRow.value, "Edits auto-approved")
        XCTAssertEqual(editsRow.tone, .warning)

        // Kept alive variants
        let heldRow = WorkspaceInspectorInfoBuilder.buildKeptAliveRow(session: normalSession)
        XCTAssertEqual(heldRow?.value, "pa-holder")
        XCTAssertEqual(heldRow?.detail, "Survives restarts")

        let tmuxRow = WorkspaceInspectorInfoBuilder.buildKeptAliveRow(
            session: NativeChatSessionMetadata(id: "s4", backend: "tmux", transport: "terminal")
        )
        XCTAssertEqual(tmuxRow?.value, "tmux")
        XCTAssertEqual(tmuxRow?.detail, "Survives restarts")

        let directRow = WorkspaceInspectorInfoBuilder.buildKeptAliveRow(
            session: NativeChatSessionMetadata(id: "s5", backend: "direct", transport: "structured", holderMode: "direct")
        )
        XCTAssertEqual(directRow?.value, "Direct")
        XCTAssertEqual(directRow?.detail, "Stops on restart")
        XCTAssertEqual(directRow?.tone, .secondary)

        // Pocket Agent chat approvals respect versionStoreAvailable
        let wsAuto = NativeChatAttachedDocWorkspace(id: "w1", name: "Docs", autoApproveEdits: true, versionStoreAvailable: true)
        let plannerEdits = WorkspaceInspectorInfoBuilder.buildPlannerApprovalsRow(chat: nil, attachedDocWorkspace: wsAuto)
        XCTAssertEqual(plannerEdits.value, "Edits auto-approved")
        XCTAssertEqual(plannerEdits.tone, .warning)

        let wsNoVersions = NativeChatAttachedDocWorkspace(id: "w1", name: "Docs", autoApproveEdits: true, versionStoreAvailable: false)
        let plannerAsk = WorkspaceInspectorInfoBuilder.buildPlannerApprovalsRow(chat: nil, attachedDocWorkspace: wsNoVersions)
        XCTAssertEqual(plannerAsk.value, "Ask first")
        XCTAssertEqual(plannerAsk.tone, .primary)
    }

    func testChangedFilesMergeDeduplicateAndDisambiguateBasenames() {
        let diffFiles = [
            GitDiffFile(
                id: "diff-1",
                oldPath: "apps/ios/MacApp/FastPath/MacNativeHomeView.swift",
                newPath: "apps/ios/MacApp/FastPath/MacNativeHomeView.swift",
                kind: .modified,
                isBinary: false,
                additions: 3,
                deletions: 1,
                hunks: []
            ),
            GitDiffFile(
                id: "diff-2",
                oldPath: "apps/ios/README.md",
                newPath: "apps/ios/README.md",
                kind: .modified,
                isBinary: false,
                additions: 2,
                deletions: 0,
                hunks: []
            ),
        ]
        let touched = [
            "/repos/pa/apps/ios/MacApp/FastPath/MacNativeHomeView.swift", // duplicate of diff file
            "/repos/pa/apps/web/README.md", // collides on basename README.md
            "docs/architecture/ios-app.md", // unique relative path
        ]

        let merged = WorkspaceInspectorInfoBuilder.buildChangedFiles(
            diffFiles: diffFiles,
            touchedFiles: touched,
            sessionCwd: "/repos/pa"
        )
        XCTAssertEqual(merged.count, 4)

        XCTAssertEqual(merged[0].relativePath, "apps/ios/MacApp/FastPath/MacNativeHomeView.swift")
        XCTAssertEqual(merged[0].displayName, "MacNativeHomeView.swift")
        XCTAssertEqual(merged[0].additions, 3)
        XCTAssertEqual(merged[0].deletions, 1)
        XCTAssertTrue(merged[0].hasGitDiff)

        // Colliding basenames are disambiguated with immediate parent directory.
        XCTAssertEqual(merged[1].displayName, "ios/README.md")
        XCTAssertTrue(merged[1].hasGitDiff)
        XCTAssertEqual(merged[2].displayName, "web/README.md")
        XCTAssertFalse(merged[2].hasGitDiff)

        XCTAssertEqual(merged[3].displayName, "ios-app.md")
        XCTAssertEqual(merged[3].directoryHint, "docs/architecture")
        XCTAssertFalse(merged[3].hasGitDiff)
    }

    // MARK: - Complete Coding Session & Pocket Agent Snapshots

    func testCodingSessionAndPlannerChatInfoSnapshots() throws {
        let profile = try ServerProfile(name: "Hub", urlString: "https://hub.example.com", kind: .hub)
        let session = NativeChatSessionMetadata(
            id: "s-1",
            title: "Fix sidebar",
            agent: "claude",
            agentDisplayName: "Claude Code",
            cwd: "/repos/pocketagent",
            workspaceLabel: "pocketagent",
            status: "running",
            skipPermissionsEnabled: false,
            providerDisclosure: "Custom endpoint active.",
            backgroundCommands: ["pnpm test"],
            desktopMcpAttached: true,
            holderMode: "held",
            additionalDirectories: ["/repos/shared", "/repos/shared", "  ", "/repos/docs"],
            model: "claude-opus-4-6",
            gitBranch: "master",
            gitStatus: "dirty",
            gitCommit: "99a3d043abc"
        )

        let codingSnapshot = WorkspaceInspectorInfoBuilder.buildCodingSessionSnapshot(
            profile: profile,
            hostLabel: "homesrv",
            selectedHostID: "homesrv",
            session: session,
            fallbackSessionItem: nil,
            projects: [],
            availableModels: [NativeChatModelInfo(value: "claude-opus-4-6", displayName: "Opus")],
            activeModelID: "claude-opus-4-6",
            currentModeID: "default",
            currentModeLabel: "Default",
            contextUsage: NativeContextUsage(usedTokens: 76_000, contextWindow: 200_000),
            usageProviders: [],
            rateLimit: nil,
            observedSpend: NativeUsageSpendBreakdown(spendUsd: 1.42),
            backgroundTasks: [.command(id: "c1", command: "pnpm test")],
            diffFiles: [],
            touchedFiles: ["/repos/pocketagent/docs/architecture/ios-app.md"],
            artifactsCount: 2,
            primaryArtifactsCount: 1,
            artifactsSupported: true,
            sharedBrowser: NativeChatSharedBrowserScope(id: "b1", label: "PA", state: "running"),
            sessionStatusLabel: "Running"
        )

        XCTAssertEqual(codingSnapshot.kind, .codingSession)
        XCTAssertEqual(codingSnapshot.sessionRows.first(where: { $0.id == "agent" })?.value, "Claude Code")
        XCTAssertEqual(codingSnapshot.sessionRows.first(where: { $0.id == "model" })?.value, "Opus")
        XCTAssertEqual(codingSnapshot.sessionRows.first(where: { $0.id == "host" })?.value, "homesrv")
        XCTAssertEqual(codingSnapshot.sessionRows.first(where: { $0.id == "branch" })?.value, "master")
        XCTAssertEqual(codingSnapshot.sessionRows.first(where: { $0.id == "approvals" })?.value, "Ask first")
        XCTAssertEqual(codingSnapshot.sessionRows.first(where: { $0.id == "kept-alive" })?.value, "pa-holder")
        XCTAssertEqual(codingSnapshot.extraFolders, ["/repos/shared", "/repos/docs"])
        XCTAssertEqual(codingSnapshot.standingNotices.map(\.id), ["provider-disclosure", "desktop-mcp"])
        XCTAssertEqual(codingSnapshot.contextMeter?.valueText, "38%")
        XCTAssertEqual(codingSnapshot.costRow?.value, "$1.42")
        XCTAssertTrue(codingSnapshot.hasUsageSection)
        XCTAssertTrue(codingSnapshot.hasActiveBackgroundTasks)
        XCTAssertEqual(codingSnapshot.changedFiles.map(\.displayName), ["ios-app.md"])
        XCTAssertEqual(codingSnapshot.sharedBrowser?.id, "b1")

        // Pocket Agent chat snapshot
        let planner = NativeChatPlannerMetadata(
            id: "chat-1",
            workspaceId: "ws-pa",
            workspaceName: "Weekly Digest",
            title: "Digest",
            lastModelId: "gemini-2.5-pro",
            skipToolApprovalsEnabled: true,
            parentChatId: "parent-99",
            docWorkspaceId: "doc-1",
            docWorkspaceName: "Specs",
            docWorkspaceAutoApproveEdits: true
        )
        let docWs = NativeChatAttachedDocWorkspace(
            id: "doc-1",
            name: "Specs",
            path: "/docs/specs",
            autoApproveEdits: true,
            versionStoreAvailable: true
        )
        let gemini = NativeChatGeminiLiveStatus(selectedForAgent: true, serverAvailable: true)

        let plannerSnapshot = WorkspaceInspectorInfoBuilder.buildPlannerChatSnapshot(
            profile: profile,
            hostLabel: "homesrv",
            selectedHostID: "homesrv",
            planner: planner,
            fallbackPlannerItem: nil,
            availableModels: [],
            activeModelID: nil,
            attachedDocWorkspace: docWs,
            attachedDocWorkspaceFileCount: 7,
            docWorkspaces: [docWs],
            artifactsCount: 3,
            geminiLiveStatus: gemini,
            contextUsage: nil,
            usageProviders: [],
            observedSpend: nil,
            backgroundTasks: [],
            sharedBrowser: nil,
            sessionStatusLabel: "Idle"
        )

        XCTAssertEqual(plannerSnapshot.kind, .plannerChat)
        XCTAssertEqual(plannerSnapshot.sessionRows.first(where: { $0.id == "agent" })?.value, "Weekly Digest")
        XCTAssertEqual(plannerSnapshot.sessionRows.first(where: { $0.id == "approvals" })?.value, "Auto-approve")
        XCTAssertEqual(plannerSnapshot.attachedDocWorkspace?.name, "Specs")
        XCTAssertEqual(plannerSnapshot.attachedDocWorkspaceFileCount, 7)
        XCTAssertEqual(plannerSnapshot.artifactsCount, 3)
        XCTAssertTrue(plannerSnapshot.geminiLiveStatus.isConfigured)
        XCTAssertEqual(plannerSnapshot.parentChatID, "parent-99")
        XCTAssertEqual(plannerSnapshot.standingNotices.map(\.id), ["skip-tool-approvals", "workspace-auto-approve-edits"])
    }

    // MARK: - Strictly Memory-Only Wipe Invariants

    func testMacInspectorSessionStateWipesAllInfoMetadataOnSessionChangeHostChangeAndWipe() {
        let profileA = UUID()
        let profileB = UUID()
        var state = MacInspectorSessionState(activeProfileID: profileA)
        state.selectedHostID = "h1"
        state.projects = [FleetProjectItem(cwd: "/repos/a", name: "a", workspaceLabel: "a")]
        state.plannerChats = [FleetPlannerChatItem(chatID: "c1", workspaceName: "PA")]
        state.selectSession(sessionID: "s1", kind: .session)
        state.fetchedSessionMetadata = NativeChatSessionMetadata(id: "s1", title: "Session 1")
        state.fetchedPlannerMetadata = NativeChatPlannerMetadata(id: "c1", workspaceName: "PA")
        state.fetchedDocWorkspaces = [NativeChatAttachedDocWorkspace(id: "d1", name: "Docs")]
        state.fetchedDocWorkspaceFileCount = 4
        state.fetchedGeminiLiveStatus = NativeChatGeminiLiveStatus(selectedForAgent: true, serverAvailable: true)
        state.fetchedPlannerSubagents = [.command(id: "cmd1", command: "sleep 1")]
        state.fetchedSharedBrowser = NativeChatSharedBrowserScope(id: "b1", label: "Browser", state: "running")
        state.fetchedArtifactsSummary = NativeChatSessionArtifactsSummary(supported: true, totalCount: 5, primaryCount: 2)
        state.selectedDiffFilePath = "a.swift"
        state.isLoadingInfo = true

        // Switching session clears all per-session fetched Info fields while preserving host lists.
        XCTAssertTrue(state.selectSession(sessionID: "c1", kind: .plannerChat))
        XCTAssertNil(state.fetchedSessionMetadata)
        XCTAssertNil(state.fetchedPlannerMetadata)
        XCTAssertTrue(state.fetchedDocWorkspaces.isEmpty)
        XCTAssertEqual(state.fetchedDocWorkspaceFileCount, 0)
        XCTAssertEqual(state.fetchedGeminiLiveStatus, .default)
        XCTAssertTrue(state.fetchedPlannerSubagents.isEmpty)
        XCTAssertNil(state.fetchedSharedBrowser)
        XCTAssertEqual(state.fetchedArtifactsSummary, .empty)
        XCTAssertNil(state.selectedDiffFilePath)
        XCTAssertFalse(state.isLoadingInfo)
        XCTAssertEqual(state.activePlannerChatItem?.chatID, "c1")

        // Switching host clears plannerChats and projects too.
        XCTAssertTrue(state.selectHost("h2"))
        XCTAssertTrue(state.projects.isEmpty)
        XCTAssertTrue(state.plannerChats.isEmpty)
        XCTAssertNil(state.activePlannerChatItem)

        // Full wipe (App Lock / logout / server switch) clears everything and bumps generations.
        state.projects = [FleetProjectItem(cwd: "/repos/b", name: "b", workspaceLabel: "b")]
        state.plannerChats = [FleetPlannerChatItem(chatID: "c2", workspaceName: "PA2")]
        let prevContentGen = state.contentGeneration
        let prevFleetGen = state.fleetGeneration
        state.wipeAll(nextProfileID: profileB)
        XCTAssertEqual(state.activeProfileID, profileB)
        XCTAssertTrue(state.projects.isEmpty)
        XCTAssertTrue(state.plannerChats.isEmpty)
        XCTAssertNil(state.selectedSessionID)
        XCTAssertGreaterThan(state.contentGeneration, prevContentGen)
        XCTAssertGreaterThan(state.fleetGeneration, prevFleetGen)
    }

    // MARK: - Narrow-Window Inspector Sheet Action Sequencing & Security Wipes

    func testPendingActionQueueHappyPathSingleConsumptionAndNextTurnValidation() {
        let profileA = UUID()
        var queue = WorkspaceInspectorPendingActionQueue<WorkspaceInspectorDeferredAction>()

        XCTAssertFalse(queue.hasPendingAction)
        XCTAssertTrue(queue.enqueue(
            .openWorktreeManager(hostID: "homesrv"),
            profileID: profileA,
            isLocked: false,
            isAuthenticated: true
        ))
        XCTAssertTrue(queue.hasPendingAction)

        let ticket = queue.takeOnDismiss(
            isLocked: false,
            isAuthenticated: true,
            activeProfileID: profileA
        )
        XCTAssertEqual(ticket?.action, .openWorktreeManager(hostID: "homesrv"))
        XCTAssertEqual(ticket?.profileID, profileA)
        XCTAssertFalse(queue.hasPendingAction)

        // Single-shot: a second dismiss callback returns nil.
        XCTAssertNil(queue.takeOnDismiss(
            isLocked: false,
            isAuthenticated: true,
            activeProfileID: profileA
        ))

        if let ticket {
            XCTAssertTrue(queue.shouldExecute(
                ticket,
                isLocked: false,
                isAuthenticated: true,
                activeProfileID: profileA
            ))
        } else {
            XCTFail("Expected pending action ticket on sheet dismiss")
        }
    }

    func testPendingActionQueueRefusesLockLogoutAndServerSwitchBeforeAndAfterDismiss() {
        let profileA = UUID()
        let profileB = UUID()
        var queue = WorkspaceInspectorPendingActionQueue<WorkspaceInspectorDeferredAction>()

        // Enqueue fails closed when locked or signed out.
        XCTAssertFalse(queue.enqueue(
            .openVoiceMode,
            profileID: profileA,
            isLocked: true,
            isAuthenticated: true
        ))
        XCTAssertFalse(queue.hasPendingAction)
        XCTAssertFalse(queue.enqueue(
            .openVoiceMode,
            profileID: profileA,
            isLocked: false,
            isAuthenticated: false
        ))
        XCTAssertFalse(queue.hasPendingAction)

        // Server switch before dismiss drops Server A's pending action.
        XCTAssertTrue(queue.enqueue(
            .openRouteInWindow(hashRoute: "#/s/sess-1"),
            profileID: profileA,
            isLocked: false,
            isAuthenticated: true
        ))
        XCTAssertNil(queue.takeOnDismiss(
            isLocked: false,
            isAuthenticated: true,
            activeProfileID: profileB
        ))
        XCTAssertFalse(queue.hasPendingAction)

        // Lock before dismiss drops the pending action.
        XCTAssertTrue(queue.enqueue(
            .openDocWorkspace(workspaceID: "ws-1", workspaceName: "Docs", hostID: "h1"),
            profileID: profileA,
            isLocked: false,
            isAuthenticated: true
        ))
        XCTAssertNil(queue.takeOnDismiss(
            isLocked: true,
            isAuthenticated: true,
            activeProfileID: profileA
        ))
        XCTAssertFalse(queue.hasPendingAction)

        // Even after takeOnDismiss hands off a ticket, an intervening wipe/lock/logout/server-switch invalidates execution.
        XCTAssertTrue(queue.enqueue(
            .openWorktreeManager(hostID: nil),
            profileID: profileA,
            isLocked: false,
            isAuthenticated: true
        ))
        guard let ticket = queue.takeOnDismiss(
            isLocked: false,
            isAuthenticated: true,
            activeProfileID: profileA
        ) else {
            XCTFail("Expected valid ticket")
            return
        }
        XCTAssertFalse(queue.shouldExecute(ticket, isLocked: true, isAuthenticated: true, activeProfileID: profileA))
        XCTAssertFalse(queue.shouldExecute(ticket, isLocked: false, isAuthenticated: false, activeProfileID: profileA))
        XCTAssertFalse(queue.shouldExecute(ticket, isLocked: false, isAuthenticated: true, activeProfileID: profileB))
        XCTAssertFalse(queue.shouldExecute(ticket, isLocked: false, isAuthenticated: true, activeProfileID: nil))

        queue.wipe()
        XCTAssertFalse(queue.shouldExecute(ticket, isLocked: false, isAuthenticated: true, activeProfileID: profileA))
    }

    @MainActor
    func testWorkspaceInspectorStoreSheetDeferredActionLifecycleAndWipes() {
        let suiteName = "com.shifamily.pocketagent.tests.sheetActions.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let profileA = UUID()
        let profileB = UUID()
        let store = WorkspaceInspectorStore(
            preferences: WorkspaceSplitPreferencesStore(defaults: defaults),
            initialDeviceClass: .mac
        )

        // Cannot defer a sheet action while the inspector is closed.
        XCTAssertFalse(store.requestDeferredActionFromSheet(
            .openWorktreeManager(hostID: "h1"),
            profileID: profileA,
            isLocked: false,
            isAuthenticated: true
        ))
        XCTAssertFalse(store.hasPendingSheetAction)

        // Open inspector in sheet mode, then trigger an action: closes inspector and retains pending action.
        store.openInspector(tab: .info, isLocked: false)
        XCTAssertTrue(store.isInspectorOpen)
        let parentTarget = FastPathTargetSelection.plannerChat(
            chatID: "parent-1",
            hostID: "h1",
            title: "Parent Chat",
            workspaceName: "Assistant"
        )
        XCTAssertTrue(store.requestDeferredActionFromSheet(
            .selectTarget(parentTarget),
            profileID: profileA,
            isLocked: false,
            isAuthenticated: true
        ))
        XCTAssertFalse(store.isInspectorOpen)
        XCTAssertTrue(store.hasPendingSheetAction)

        // Binding setter / duplicate closeInspector() while already closing must NOT wipe the pending action.
        store.closeInspector()
        XCTAssertTrue(store.hasPendingSheetAction)

        // Rapid second action while already closing is ignored and preserves the original action.
        XCTAssertFalse(store.requestDeferredActionFromSheet(
            .openVoiceMode,
            profileID: profileA,
            isLocked: false,
            isAuthenticated: true
        ))

        let ticket = store.takePendingActionOnSheetDismiss(
            isLocked: false,
            isAuthenticated: true,
            activeProfileID: profileA
        )
        XCTAssertEqual(ticket?.action, .selectTarget(parentTarget))
        XCTAssertFalse(store.hasPendingSheetAction)
        if let ticket {
            XCTAssertTrue(store.shouldExecuteDeferredAction(
                ticket,
                isLocked: false,
                isAuthenticated: true,
                activeProfileID: profileA
            ))

            // Reopening the inspector before next-turn execution invalidates the in-flight ticket.
            store.openInspector(tab: .info, isLocked: false)
            XCTAssertFalse(store.shouldExecuteDeferredAction(
                ticket,
                isLocked: false,
                isAuthenticated: true,
                activeProfileID: profileA
            ))
        } else {
            XCTFail("Expected deferred ticket on dismiss")
        }

        // App Lock wipes pending sheet actions immediately.
        XCTAssertTrue(store.requestDeferredActionFromSheet(
            .openBrowser(NativeBrowserOpenRequest(browserID: "proj-1", hostID: "h1", hostLabel: "homesrv", label: "Browser")),
            profileID: profileA,
            isLocked: false,
            isAuthenticated: true
        ))
        XCTAssertTrue(store.hasPendingSheetAction)
        store.setLocked(true)
        XCTAssertFalse(store.hasPendingSheetAction)
        XCTAssertNil(store.takePendingActionOnSheetDismiss(
            isLocked: false,
            isAuthenticated: true,
            activeProfileID: profileA
        ))

        // Unlock, queue a Diff Viewer action, then simulate logout / server switch via clearTransientState().
        store.setLocked(false)
        store.openInspector(tab: .diff, isLocked: false)
        let diffReq = DiffViewerOpenRequest(sessionId: "sess-1", hostId: "h1", kind: .session, initialTab: .diff)
        XCTAssertTrue(store.requestDeferredActionFromSheet(
            .openFullDiffViewer(diffReq),
            profileID: profileA,
            isLocked: false,
            isAuthenticated: true
        ))
        guard let takenTicket = store.takePendingActionOnSheetDismiss(
            isLocked: false,
            isAuthenticated: true,
            activeProfileID: profileA
        ) else {
            XCTFail("Expected diff viewer ticket")
            return
        }
        store.clearTransientState()
        XCTAssertFalse(store.shouldExecuteDeferredAction(
            takenTicket,
            isLocked: false,
            isAuthenticated: true,
            activeProfileID: profileA
        ))
        XCTAssertFalse(store.shouldExecuteDeferredAction(
            takenTicket,
            isLocked: false,
            isAuthenticated: true,
            activeProfileID: profileB
        ))
    }
}
