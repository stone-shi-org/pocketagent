import Foundation
import XCTest
@testable import PocketAgentCore

final class MacToolbarModelTests: XCTestCase {
    // MARK: - Title & Subtitle ("Never the app name" while unlocked; redacted when locked)

    func testCodingSessionTitleAndProjectBranchSubtitle() {
        let project = FleetProjectItem(
            cwd: "/src/pocketagent",
            name: "pocketagent",
            workspaceLabel: "pocketagent",
            isGitRepo: true,
            gitBranch: "master",
            gitStatus: "clean"
        )
        let target = FastPathTargetSelection.codingSession(
            sessionID: "s-1",
            hostID: "homesrv",
            title: "Fix sidebar selection",
            agentDisplayName: "Claude Code",
            cwd: "/src/pocketagent",
            isLive: true
        )
        let meta = NativeChatSessionMetadata(
            id: "s-1",
            title: "Fix sidebar selection",
            agent: "claude",
            agentDisplayName: "Claude Code",
            cwd: "/src/pocketagent",
            workspaceLabel: "pocketagent",
            gitBranch: "master"
        )

        let resolved = MacToolbarModel.resolveTitle(
            isLocked: false,
            hasActiveProfile: true,
            profileName: "Home Hub",
            profileHost: "hub.example.com",
            selectedHostLabel: "homesrv",
            isHub: true,
            isShowingNativeFastPath: true,
            isShowingMissionControl: false,
            selectedTarget: target,
            sessionMetadata: meta,
            projects: [project]
        )

        XCTAssertEqual(resolved.title, "Fix sidebar selection")
        XCTAssertEqual(resolved.subtitle, "pocketagent · master")
        XCTAssertNotEqual(resolved.title, WindowTitleConstants.defaultTitle)
    }

    func testCodingSessionResolvesProjectBranchBeforeMetadataLoadsAndIgnoresStaleMetadata() {
        let worktree = FleetProjectItem(
            cwd: "/src/pocketagent/.worktrees/epic-pa-432",
            name: "epic-pa-432",
            workspaceLabel: "epic-pa-432",
            isGitRepo: true,
            gitBranch: "epic/pa-432",
            gitStatus: "dirty"
        )
        let project = FleetProjectItem(
            cwd: "/src/pocketagent",
            name: "pocketagent",
            workspaceLabel: "pocketagent",
            isGitRepo: true,
            gitBranch: "master",
            worktrees: [worktree]
        )
        let target = FastPathTargetSelection.codingSession(
            sessionID: "s-2",
            hostID: "homesrv",
            title: "One-row toolbar",
            agentDisplayName: "Claude Code",
            cwd: "/src/pocketagent/.worktrees/epic-pa-432",
            isLive: true
        )
        // Stale metadata from a different session must be ignored.
        let staleMeta = NativeChatSessionMetadata(
            id: "s-other",
            title: "Stale Title",
            cwd: "/src/other",
            gitBranch: "stale-branch"
        )

        let resolved = MacToolbarModel.resolveTitle(
            isLocked: false,
            hasActiveProfile: true,
            profileName: "Home Hub",
            profileHost: nil,
            selectedHostLabel: nil,
            isHub: false,
            isShowingNativeFastPath: true,
            isShowingMissionControl: false,
            selectedTarget: target,
            sessionMetadata: staleMeta,
            projects: [project]
        )

        XCTAssertEqual(resolved.title, "One-row toolbar")
        XCTAssertEqual(resolved.subtitle, "pocketagent · epic/pa-432")
    }

    func testTitleNeverShowsAppNameWhenUnlockedAcrossAllSurfaces() {
        // Home with profile literally named "PocketAgent"
        let homeWithAppNameProfile = MacToolbarModel.resolveTitle(
            isLocked: false,
            hasActiveProfile: true,
            profileName: "PocketAgent",
            profileHost: "dev.local",
            selectedHostLabel: nil,
            isHub: false,
            isShowingNativeFastPath: true,
            isShowingMissionControl: false,
            selectedTarget: nil
        )
        XCTAssertEqual(homeWithAppNameProfile.title, "dev.local")
        XCTAssertNotEqual(homeWithAppNameProfile.title, WindowTitleConstants.defaultTitle)

        // Home with no host and profile named "PocketAgent"
        let homeFallback = MacToolbarModel.resolveTitle(
            isLocked: false,
            hasActiveProfile: true,
            profileName: "PocketAgent",
            profileHost: nil,
            selectedHostLabel: nil,
            isHub: false,
            isShowingNativeFastPath: true,
            isShowingMissionControl: false,
            selectedTarget: nil
        )
        XCTAssertEqual(homeFallback.title, "Home")
        XCTAssertNotEqual(homeFallback.title, WindowTitleConstants.defaultTitle)

        // Full Web sending { title: "PocketAgent", subtitle: "All Hosts" }
        let fullWebNormalized = MacToolbarModel.normalizeWebWindowTitle(
            WindowTitlePayload(title: "PocketAgent", subtitle: "All Hosts"),
            profileName: "Home Hub",
            profileHost: "hub.example.com",
            handoffReason: .fullWebView,
            isLocked: false
        )
        XCTAssertEqual(fullWebNormalized.title, "All Hosts")
        XCTAssertEqual(fullWebNormalized.subtitle, "Home Hub")

        // Full Web sending { title: "homesrv", subtitle: "PocketAgent" }
        let fullWebScrubSub = MacToolbarModel.normalizeWebWindowTitle(
            WindowTitlePayload(title: "homesrv", subtitle: "PocketAgent"),
            profileName: "Home Hub",
            profileHost: "hub.example.com",
            handoffReason: .fullWebView,
            isLocked: false
        )
        XCTAssertEqual(fullWebScrubSub.title, "homesrv")
        XCTAssertNil(fullWebScrubSub.subtitle)

        // Onboarding
        let onboarding = MacToolbarModel.resolveTitle(
            isLocked: false,
            hasActiveProfile: false,
            profileName: nil,
            profileHost: nil,
            selectedHostLabel: nil,
            isHub: false,
            isShowingNativeFastPath: false,
            isShowingMissionControl: false,
            selectedTarget: nil
        )
        XCTAssertEqual(onboarding.title, "Connect Server")
    }

    func testLockedWindowTitleRedactsToDefaultTitle() {
        let target = FastPathTargetSelection.codingSession(
            sessionID: "s-secret",
            hostID: "prod",
            title: "Rotate production credentials",
            agentDisplayName: "Claude Code",
            cwd: "/srv/prod-secrets",
            isLive: true,
            skipPermissionsEnabled: true
        )
        let resolved = MacToolbarModel.resolveTitle(
            isLocked: true,
            hasActiveProfile: true,
            profileName: "Prod Hub",
            profileHost: "prod.example.com",
            selectedHostLabel: "prod",
            isHub: true,
            isShowingNativeFastPath: true,
            isShowingMissionControl: false,
            selectedTarget: target
        )
        XCTAssertEqual(resolved, .lockedRedacted)
        XCTAssertEqual(resolved.title, WindowTitleConstants.defaultTitle)
        XCTAssertNil(resolved.subtitle)
    }

    func testTerminalNotesAndPlannerTitles() {
        let project = FleetProjectItem(
            cwd: "/src/pocketagent",
            name: "pocketagent",
            workspaceLabel: "pocketagent",
            isGitRepo: true,
            gitBranch: "main"
        )
        let termTarget = FastPathTargetSelection.terminalSession(
            sessionID: "t-1",
            hostID: "homesrv",
            title: "zsh",
            agentDisplayName: "Shell",
            cwd: "/src/pocketagent",
            isLive: true
        )
        let termTitle = MacToolbarModel.resolveTitle(
            isLocked: false,
            hasActiveProfile: true,
            profileName: "Home Hub",
            profileHost: nil,
            selectedHostLabel: nil,
            isHub: true,
            isShowingNativeFastPath: true,
            isShowingMissionControl: false,
            selectedTarget: termTarget,
            terminalSessionID: "t-1",
            terminalTitle: "vim README.md",
            projects: [project]
        )
        XCTAssertEqual(termTitle.title, "vim README.md")
        XCTAssertEqual(termTitle.subtitle, "pocketagent · main")

        let notesTarget = FastPathTargetSelection.notesVault(
            vaultID: "v-1",
            hostID: "homesrv",
            name: "Personal wiki"
        )
        let noteTitle = MacToolbarModel.resolveTitle(
            isLocked: false,
            hasActiveProfile: true,
            profileName: "Home Hub",
            profileHost: nil,
            selectedHostLabel: nil,
            isHub: true,
            isShowingNativeFastPath: true,
            isShowingMissionControl: false,
            selectedTarget: notesTarget,
            activeNoteVaultID: "v-1",
            activeNoteHostID: "homesrv",
            activeNoteTitle: "Release notes",
            activeVaultName: "Personal wiki",
            activeVaultGitBranch: "main"
        )
        XCTAssertEqual(noteTitle.title, "Release notes")
        XCTAssertEqual(noteTitle.subtitle, "Personal wiki · main")

        let plannerTarget = FastPathTargetSelection.plannerChat(
            chatID: "p-1",
            hostID: nil,
            title: "Weekly digest",
            workspaceName: "Ops Bot"
        )
        let plannerTitle = MacToolbarModel.resolveTitle(
            isLocked: false,
            hasActiveProfile: true,
            profileName: "Local",
            profileHost: nil,
            selectedHostLabel: nil,
            isHub: false,
            isShowingNativeFastPath: true,
            isShowingMissionControl: false,
            selectedTarget: plannerTarget,
            plannerMetadata: NativeChatPlannerMetadata(id: "p-1", workspaceName: "Ops Bot", title: "Weekly digest"),
            attachedDocWorkspace: NativeChatAttachedDocWorkspace(id: "dw-1", name: "Q4 Reports")
        )
        XCTAssertEqual(plannerTitle.title, "Weekly digest")
        XCTAssertEqual(plannerTitle.subtitle, "Ops Bot · Q4 Reports")
    }

    // MARK: - Always-Visible Toolbar Items (Empty When Quiet, Present While Active)

    func testAttentionItemsEmptyWhenNothingNeedsAttention() {
        let target = FastPathTargetSelection.codingSession(
            sessionID: "s-1",
            hostID: nil,
            title: "Normal chat",
            agentDisplayName: "Claude Code",
            cwd: "/src/repo",
            isLive: true,
            skipPermissionsEnabled: false
        )
        let meta = NativeChatSessionMetadata(
            id: "s-1",
            title: "Normal chat",
            skipPermissionsEnabled: false,
            providerDisclosure: nil,
            approvalDisclosure: nil,
            desktopMcpAttached: false
        )

        let items = MacToolbarModel.buildAttentionItems(
            isLocked: false,
            surface: .codingSession,
            selectedTarget: target,
            sessionMetadata: meta,
            effectiveModeID: "default",
            currentModeLabel: "Default"
        )
        XCTAssertTrue(items.isEmpty)
    }

    func testAttentionItemsIncludeAllActiveDisclosuresAndLiveAudio() {
        let target = FastPathTargetSelection.codingSession(
            sessionID: "s-1",
            hostID: nil,
            title: "Privileged session",
            agentDisplayName: "Claude Code",
            cwd: "/src/repo",
            isLive: true,
            skipPermissionsEnabled: true
        )
        let meta = NativeChatSessionMetadata(
            id: "s-1",
            title: "Privileged session",
            skipPermissionsEnabled: true,
            providerDisclosure: "Using custom Anthropic proxy endpoint.",
            approvalDisclosure: "File edits auto-approved by host policy.",
            desktopMcpAttached: true
        )

        let items = MacToolbarModel.buildAttentionItems(
            isLocked: false,
            surface: .codingSession,
            selectedTarget: target,
            sessionMetadata: meta,
            effectiveModeID: "auto",
            currentModeLabel: "Auto",
            hasActiveWebVoiceLease: true,
            isMeetingRecording: true,
            meetingElapsedText: "04:12"
        )

        // PA-436: auto-approve and edits auto-approved move into the composer on
        // chat surfaces; provider notices, desktop control, and live mic/recording
        // remain in the toolbar while active.
        XCTAssertEqual(items.map(\.kind), [
            .providerNotice,
            .desktopControl,
            .meetingRecording,
            .liveVoiceMic,
        ])
        XCTAssertEqual(items[0].tone, .orange)
        XCTAssertEqual(items[0].label, "Provider notice")
        XCTAssertEqual(items[1].tone, .orange)
        XCTAssertEqual(items[1].label, "Desktop control")
        XCTAssertEqual(items[2].tone, .red)
        XCTAssertEqual(items[2].label, "Recording 04:12")
        XCTAssertEqual(items[3].tone, .red)
        XCTAssertEqual(items[3].label, "Mic Live")
    }

    func testAttentionItemsCoverPlannerMovedToComposerTerminalSkipAndLockedWipe() {
        let plannerTarget = FastPathTargetSelection.plannerChat(
            chatID: "p-1",
            hostID: nil,
            title: "Cron bot",
            workspaceName: "Ops",
            skipToolApprovalsEnabled: true
        )
        let plannerItems = MacToolbarModel.buildAttentionItems(
            isLocked: false,
            surface: .plannerChat,
            selectedTarget: plannerTarget,
            plannerMetadata: NativeChatPlannerMetadata(
                id: "p-1",
                workspaceName: "Ops",
                skipToolApprovalsEnabled: true,
                docWorkspaceName: "Docs",
                docWorkspaceAutoApproveEdits: true
            )
        )
        // PA-436: Pocket Agent approval status lives in the composer, not the toolbar.
        XCTAssertTrue(plannerItems.isEmpty)

        // Terminal sessions have no chat composer, so Auto-approve stays in the toolbar.
        let termTarget = FastPathTargetSelection.terminalSession(
            sessionID: "t-1",
            hostID: nil,
            title: "claude",
            agentDisplayName: "Claude",
            cwd: "/src/repo",
            isLive: true,
            skipPermissionsEnabled: true
        )
        let termItems = MacToolbarModel.buildAttentionItems(
            isLocked: false,
            surface: .terminal,
            selectedTarget: termTarget,
            terminalSessionID: "t-1",
            terminalSkipPermissionsEnabled: true
        )
        XCTAssertEqual(termItems.map(\.kind), [.autoApprove])
        XCTAssertEqual(termItems[0].tone, .orange)

        // Locked MUST return zero items even if auto-approve and live mic are active.
        let lockedItems = MacToolbarModel.buildAttentionItems(
            isLocked: true,
            surface: .terminal,
            selectedTarget: termTarget,
            terminalSessionID: "t-1",
            terminalSkipPermissionsEnabled: true,
            hasActiveWebVoiceLease: true,
            isMeetingRecording: true,
            meetingElapsedText: "01:00"
        )
        XCTAssertTrue(lockedItems.isEmpty)
    }

    // MARK: - Single Status Line Above the Composer

    func testComposerStatusLineNilWhenHealthyAndShowsOnlyWhenApplicable() {
        let healthy = MacToolbarModel.buildComposerStatusLine(
            isLocked: false,
            isCodingSession: true,
            isPlannerChat: false,
            sessionIsLive: true,
            connectionState: .connected,
            isReconnecting: false,
            isResuming: false,
            resumingReason: nil,
            rateLimit: nil,
            rateLimitScheduledSuccess: false,
            chatErrorMessage: nil,
            dictationErrorMessage: nil
        )
        XCTAssertNil(healthy)

        // Finished historical coding session should not show "Disconnected".
        let finishedSession = MacToolbarModel.buildComposerStatusLine(
            isLocked: false,
            isCodingSession: true,
            isPlannerChat: false,
            sessionIsLive: false,
            connectionState: .disconnected,
            isReconnecting: false,
            isResuming: false,
            resumingReason: nil,
            rateLimit: nil,
            rateLimitScheduledSuccess: false,
            chatErrorMessage: nil,
            dictationErrorMessage: nil
        )
        XCTAssertNil(finishedSession)

        // Reconnecting live session
        let reconnecting = MacToolbarModel.buildComposerStatusLine(
            isLocked: false,
            isCodingSession: true,
            isPlannerChat: false,
            sessionIsLive: true,
            connectionState: .reconnecting,
            isReconnecting: true,
            isResuming: false,
            resumingReason: nil,
            rateLimit: nil,
            rateLimitScheduledSuccess: false,
            chatErrorMessage: nil,
            dictationErrorMessage: nil
        )
        XCTAssertEqual(reconnecting?.tone, .orange)
        XCTAssertEqual(reconnecting?.showProgress, true)
        XCTAssertEqual(reconnecting?.text, "Reconnecting…")

        // Rate-limited live session
        let limit = NativeRateLimitInfo(provider: "claude", resetsAtLabel: "3:00 PM")
        let rateLimited = MacToolbarModel.buildComposerStatusLine(
            isLocked: false,
            isCodingSession: true,
            isPlannerChat: false,
            sessionIsLive: true,
            connectionState: .connected,
            isReconnecting: false,
            isResuming: false,
            resumingReason: nil,
            rateLimit: limit,
            rateLimitScheduledSuccess: false,
            chatErrorMessage: nil,
            dictationErrorMessage: nil
        )
        XCTAssertEqual(rateLimited?.tone, .orange)
        XCTAssertEqual(rateLimited?.showsScheduleContinue, true)
        XCTAssertTrue(rateLimited?.text.contains("3:00 PM") == true)

        // Reconnecting + rate limit merges cleanly into one line without losing schedule action.
        let combined = MacToolbarModel.buildComposerStatusLine(
            isLocked: false,
            isCodingSession: true,
            isPlannerChat: false,
            sessionIsLive: true,
            connectionState: .reconnecting,
            isReconnecting: true,
            isResuming: false,
            resumingReason: nil,
            rateLimit: limit,
            rateLimitScheduledSuccess: false,
            chatErrorMessage: nil,
            dictationErrorMessage: nil
        )
        XCTAssertEqual(combined?.tone, .orange)
        XCTAssertEqual(combined?.showsScheduleContinue, true)
        XCTAssertTrue(combined?.text.contains("Reconnecting…") == true)
        XCTAssertTrue(combined?.text.contains("3:00 PM") == true)

        // Locked returns nil
        let locked = MacToolbarModel.buildComposerStatusLine(
            isLocked: true,
            isCodingSession: true,
            isPlannerChat: false,
            sessionIsLive: true,
            connectionState: .disconnected,
            isReconnecting: true,
            isResuming: true,
            resumingReason: "Restarting",
            rateLimit: limit,
            rateLimitScheduledSuccess: false,
            chatErrorMessage: "Boom",
            dictationErrorMessage: nil
        )
        XCTAssertNil(locked)
    }

    // MARK: - Toolbar Capabilities

    func testCapabilitiesForCodingTerminalNotesAndFullWeb() {
        let codingTarget = FastPathTargetSelection.codingSession(
            sessionID: "s-1",
            hostID: "homesrv",
            title: "Fix bug",
            agentDisplayName: "Claude",
            cwd: "/src/repo",
            isLive: true
        )
        let codingCaps = MacToolbarModel.resolveCapabilities(
            isLocked: false,
            hasActiveProfile: true,
            isFastPathEnabled: true,
            isShowingNativeFastPath: true,
            canReturnToNativeHome: false,
            isShowingMissionControl: false,
            selectedTarget: codingTarget,
            effectiveInspectorURL: URL(string: "https://hub.example.com/#/h/homesrv/s/s-1"),
            sessionMetadata: NativeChatSessionMetadata(id: "s-1", status: "running"),
            sessionIsLive: true,
            artifactsSupported: true,
            artifactsTotalCount: 3,
            primaryArtifactCount: 2
        )
        XCTAssertTrue(codingCaps.canShowDiff)
        XCTAssertTrue(codingCaps.canBrowseFiles)
        XCTAssertTrue(codingCaps.canShowArtifacts)
        XCTAssertEqual(codingCaps.artifactsCount, 2)
        XCTAssertTrue(codingCaps.canStopSession)
        XCTAssertTrue(codingCaps.canOpenFullWeb)
        XCTAssertFalse(codingCaps.canReturnToNativeHome)

        let termTarget = FastPathTargetSelection.terminalSession(
            sessionID: "t-1",
            hostID: "homesrv",
            title: "zsh",
            agentDisplayName: "Shell",
            cwd: "/src/repo",
            isLive: true
        )
        let termCaps = MacToolbarModel.resolveCapabilities(
            isLocked: false,
            hasActiveProfile: true,
            isFastPathEnabled: true,
            isShowingNativeFastPath: true,
            canReturnToNativeHome: false,
            isShowingMissionControl: false,
            selectedTarget: termTarget,
            effectiveInspectorURL: URL(string: "https://hub.example.com/#/h/homesrv/s/t-1"),
            terminalSessionID: "t-1",
            terminalIsAlive: true
        )
        XCTAssertTrue(termCaps.canShowDiff)
        XCTAssertTrue(termCaps.canBrowseFiles)
        XCTAssertTrue(termCaps.canStopSession)
        XCTAssertEqual(termCaps.stopSessionLabel, "Stop Terminal…")

        let notesTarget = FastPathTargetSelection.notesVault(
            vaultID: "v-1",
            hostID: nil,
            name: "Wiki"
        )
        let notesCaps = MacToolbarModel.resolveCapabilities(
            isLocked: false,
            hasActiveProfile: true,
            isFastPathEnabled: true,
            isShowingNativeFastPath: true,
            canReturnToNativeHome: false,
            isShowingMissionControl: false,
            selectedTarget: notesTarget,
            effectiveInspectorURL: URL(string: "https://hub.example.com/#/notes/v-1")
        )
        XCTAssertFalse(notesCaps.canShowDiff)
        XCTAssertFalse(notesCaps.canBrowseFiles)
        XCTAssertFalse(notesCaps.canStopSession)
        XCTAssertTrue(notesCaps.canOpenFullWeb)

        let fullWebCaps = MacToolbarModel.resolveCapabilities(
            isLocked: false,
            hasActiveProfile: true,
            isFastPathEnabled: true,
            isShowingNativeFastPath: false,
            canReturnToNativeHome: true,
            isShowingMissionControl: false,
            selectedTarget: nil,
            effectiveInspectorURL: URL(string: "https://hub.example.com/#/h/homesrv/s/s-1")
        )
        XCTAssertEqual(fullWebCaps.surface, .fullWeb)
        XCTAssertTrue(fullWebCaps.canShowDiff)
        XCTAssertTrue(fullWebCaps.canBrowseFiles)
        XCTAssertTrue(fullWebCaps.canReturnToNativeHome)
        XCTAssertFalse(fullWebCaps.canOpenFullWeb)
    }

    // MARK: - Key-Window Surface Menu Bar Capabilities

    func testToolbarMenuCapabilitiesFailClosedWhenLockedSheetOrNoProfile() {
        let codingToolbarCaps = MacToolbarCapabilities(surface: .codingSession, parentChatID: "p-1")
        let modes = [NativeAgentModeInfo(id: "default", name: "Default")]

        let locked = MacWindowToolbarMenuCapabilities.build(
            isLocked: true,
            hasActiveProfile: true,
            hasAttachedSheet: false,
            toolbarCapabilities: codingToolbarCaps,
            sessionIsLive: true,
            isChatConnected: true,
            availableAgentModes: modes,
            currentAgentModeID: "default",
            hasConversationTimeline: true,
            hasNewWindowRoute: true
        )
        XCTAssertEqual(locked, .empty)

        let sheetOpen = MacWindowToolbarMenuCapabilities.build(
            isLocked: false,
            hasActiveProfile: true,
            hasAttachedSheet: true,
            toolbarCapabilities: codingToolbarCaps,
            sessionIsLive: true,
            isChatConnected: true,
            availableAgentModes: modes,
            currentAgentModeID: "default",
            hasConversationTimeline: true,
            hasNewWindowRoute: true
        )
        XCTAssertEqual(sheetOpen, .empty)

        let noProfile = MacWindowToolbarMenuCapabilities.build(
            isLocked: false,
            hasActiveProfile: false,
            hasAttachedSheet: false,
            toolbarCapabilities: codingToolbarCaps,
            sessionIsLive: true,
            isChatConnected: true,
            availableAgentModes: modes,
            currentAgentModeID: "default",
            hasConversationTimeline: true,
            hasNewWindowRoute: true
        )
        XCTAssertEqual(noProfile, .empty)
    }

    func testToolbarMenuCapabilitiesForCodingSessionAndPlannerChat() {
        let modes = [
            NativeAgentModeInfo(id: "default", name: "Default"),
            NativeAgentModeInfo(id: "plan", name: "Plan")
        ]
        let codingToolbarCaps = MacToolbarCapabilities(surface: .codingSession)

        // Connected live coding session exposes Agent Mode + Markdown export + New Window,
        // while keeping terminal, notes, parent chat, and document actions disabled.
        let liveConnected = MacWindowToolbarMenuCapabilities.build(
            isLocked: false,
            hasActiveProfile: true,
            toolbarCapabilities: codingToolbarCaps,
            sessionIsLive: true,
            isChatConnected: true,
            availableAgentModes: modes,
            currentAgentModeID: "plan",
            hasConversationTimeline: true,
            hasNewWindowRoute: true,
            hasTerminalShowLinksHandler: true,
            hasNotesVaultTarget: true,
            hasNotesToggleSidebarHandler: true,
            hasDocWorkspaceRefreshHandler: true
        )
        XCTAssertTrue(liveConnected.hasAgentModes)
        XCTAssertTrue(liveConnected.canSelectAgentMode)
        XCTAssertEqual(liveConnected.currentAgentModeID, "plan")
        XCTAssertTrue(liveConnected.canExportConversation)
        XCTAssertTrue(liveConnected.canOpenCurrentInNewWindow)
        XCTAssertFalse(liveConnected.canOpenParentChat)
        XCTAssertFalse(liveConnected.isTerminalSurface)
        XCTAssertFalse(liveConnected.canTerminalShowLinks)
        XCTAssertFalse(liveConnected.isNotesSurface)
        XCTAssertFalse(liveConnected.canNotesToggleSidebar)
        XCTAssertFalse(liveConnected.canRefreshDocuments)

        // Disconnected live session retains mode list for display, but disables selection.
        let disconnected = MacWindowToolbarMenuCapabilities.build(
            isLocked: false,
            hasActiveProfile: true,
            toolbarCapabilities: codingToolbarCaps,
            sessionIsLive: true,
            isChatConnected: false,
            availableAgentModes: modes,
            currentAgentModeID: "default",
            hasConversationTimeline: false
        )
        XCTAssertTrue(disconnected.hasAgentModes)
        XCTAssertFalse(disconnected.canSelectAgentMode)
        XCTAssertFalse(disconnected.canExportConversation)

        // Exited coding session clears modes completely.
        let exited = MacWindowToolbarMenuCapabilities.build(
            isLocked: false,
            hasActiveProfile: true,
            toolbarCapabilities: codingToolbarCaps,
            sessionIsLive: false,
            isChatConnected: true,
            availableAgentModes: modes,
            currentAgentModeID: "default",
            hasConversationTimeline: true
        )
        XCTAssertFalse(exited.hasAgentModes)
        XCTAssertFalse(exited.canSelectAgentMode)
        XCTAssertTrue(exited.canExportConversation)

        // Planner chat with parentChatID enables Open Parent Chat, disables Agent Mode.
        let planner = MacWindowToolbarMenuCapabilities.build(
            isLocked: false,
            hasActiveProfile: true,
            toolbarCapabilities: MacToolbarCapabilities(surface: .plannerChat, parentChatID: "parent-42"),
            sessionIsLive: true,
            isChatConnected: true,
            availableAgentModes: modes,
            hasConversationTimeline: true,
            hasNewWindowRoute: true
        )
        XCTAssertTrue(planner.canOpenParentChat)
        XCTAssertFalse(planner.hasAgentModes)
        XCTAssertFalse(planner.canSelectAgentMode)
        XCTAssertTrue(planner.canExportConversation)
        XCTAssertTrue(planner.canOpenCurrentInNewWindow)
    }

    func testToolbarMenuCapabilitiesForTerminalZoomBoundsAndActions() {
        let termToolbarCaps = MacToolbarCapabilities(surface: .terminal)

        // At default font size: Zoom In + Zoom Out enabled, Reset Zoom disabled.
        let atDefault = MacWindowToolbarMenuCapabilities.build(
            isLocked: false,
            hasActiveProfile: true,
            toolbarCapabilities: termToolbarCaps,
            hasNewWindowRoute: true,
            terminalFontSizePt: MacTerminalFontZoom.defaultFontSizePt,
            terminalCols: 120,
            terminalRows: 40,
            hasTerminalZoomInHandler: true,
            hasTerminalZoomOutHandler: true,
            hasTerminalZoomResetHandler: true,
            hasTerminalShowLinksHandler: true,
            hasTerminalSummarizeHandler: true,
            canShowSummaryAction: true
        )
        XCTAssertTrue(atDefault.isTerminalSurface)
        XCTAssertTrue(atDefault.canTerminalZoomIn)
        XCTAssertTrue(atDefault.canTerminalZoomOut)
        XCTAssertFalse(atDefault.canTerminalZoomReset)
        XCTAssertTrue(atDefault.canTerminalShowLinks)
        XCTAssertTrue(atDefault.canTerminalSummarize)
        XCTAssertEqual(atDefault.terminalTextSizeLabel, "Text Size (120×40 · \(MacTerminalFontZoom.defaultFontSizePt)pt)")
        XCTAssertFalse(atDefault.isNotesSurface)
        XCTAssertFalse(atDefault.canRefreshDocuments)

        // At max font size: Zoom In disabled, Zoom Out + Reset Zoom enabled.
        let atMax = MacWindowToolbarMenuCapabilities.build(
            isLocked: false,
            hasActiveProfile: true,
            toolbarCapabilities: termToolbarCaps,
            terminalFontSizePt: MacTerminalFontZoom.maxFontSizePt,
            hasTerminalZoomInHandler: true,
            hasTerminalZoomOutHandler: true,
            hasTerminalZoomResetHandler: true,
            hasTerminalSummarizeHandler: true,
            canShowSummaryAction: false
        )
        XCTAssertFalse(atMax.canTerminalZoomIn)
        XCTAssertTrue(atMax.canTerminalZoomOut)
        XCTAssertTrue(atMax.canTerminalZoomReset)
        XCTAssertFalse(atMax.canTerminalSummarize)

        // At min font size: Zoom Out disabled, Zoom In + Reset Zoom enabled.
        let atMin = MacWindowToolbarMenuCapabilities.build(
            isLocked: false,
            hasActiveProfile: true,
            toolbarCapabilities: termToolbarCaps,
            terminalFontSizePt: MacTerminalFontZoom.minFontSizePt,
            hasTerminalZoomInHandler: true,
            hasTerminalZoomOutHandler: true,
            hasTerminalZoomResetHandler: true
        )
        XCTAssertTrue(atMin.canTerminalZoomIn)
        XCTAssertFalse(atMin.canTerminalZoomOut)
        XCTAssertTrue(atMin.canTerminalZoomReset)
    }

    func testToolbarMenuCapabilitiesForNotesAndDocumentWorkspace() {
        let notesToolbarCaps = MacToolbarCapabilities(surface: .notes)
        let notesWithDoc = MacWindowToolbarMenuCapabilities.build(
            isLocked: false,
            hasActiveProfile: true,
            toolbarCapabilities: notesToolbarCaps,
            hasNewWindowRoute: true,
            canShowSummaryAction: true,
            hasNotesVaultTarget: true,
            hasActiveNoteDocument: true,
            notesShowsSidebar: false,
            hasNotesToggleSidebarHandler: true,
            notesCanNavigateBack: true,
            hasNotesNavigateBackHandler: true,
            notesCanQuickEdit: true,
            hasNotesQuickEditHandler: true,
            notesShowsAnnotations: true,
            notesAnnotationCount: 4,
            hasNotesToggleAnnotationsHandler: true,
            hasNotesRefreshHandler: true,
            notesCanSummarize: true,
            hasNotesSummarizeHandler: true
        )
        XCTAssertTrue(notesWithDoc.isNotesSurface)
        XCTAssertTrue(notesWithDoc.canNotesToggleSidebar)
        XCTAssertEqual(notesWithDoc.notesToggleSidebarLabel, "Show Vault Sidebar")
        XCTAssertTrue(notesWithDoc.canNotesNavigateBack)
        XCTAssertTrue(notesWithDoc.canNotesQuickEdit)
        XCTAssertTrue(notesWithDoc.canNotesToggleAnnotations)
        XCTAssertTrue(notesWithDoc.notesShowsAnnotations)
        XCTAssertEqual(notesWithDoc.notesAnnotationCount, 4)
        XCTAssertEqual(notesWithDoc.notesAnnotationsLabel, "Annotations (4)")
        XCTAssertTrue(notesWithDoc.canNotesRefreshVault)
        XCTAssertTrue(notesWithDoc.canNotesOpenInkBreakout)
        XCTAssertTrue(notesWithDoc.canNotesSummarize)
        XCTAssertFalse(notesWithDoc.isTerminalSurface)
        XCTAssertFalse(notesWithDoc.canRefreshDocuments)

        // Notes without an active note document suppresses Annotations and annotation count.
        let notesWithoutDoc = MacWindowToolbarMenuCapabilities.build(
            isLocked: false,
            hasActiveProfile: true,
            toolbarCapabilities: notesToolbarCaps,
            hasNotesVaultTarget: true,
            hasActiveNoteDocument: false,
            notesShowsSidebar: true,
            hasNotesToggleSidebarHandler: true,
            notesShowsAnnotations: true,
            notesAnnotationCount: 9,
            hasNotesToggleAnnotationsHandler: true,
            hasNotesRefreshHandler: true
        )
        XCTAssertEqual(notesWithoutDoc.notesToggleSidebarLabel, "Hide Vault Sidebar")
        XCTAssertFalse(notesWithoutDoc.canNotesToggleAnnotations)
        XCTAssertFalse(notesWithoutDoc.notesShowsAnnotations)
        XCTAssertEqual(notesWithoutDoc.notesAnnotationCount, 0)
        XCTAssertEqual(notesWithoutDoc.notesAnnotationsLabel, "Annotations")
        XCTAssertTrue(notesWithoutDoc.canNotesOpenInkBreakout)

        // Document Workspace enables only Refresh Documents + New Window.
        let docWs = MacWindowToolbarMenuCapabilities.build(
            isLocked: false,
            hasActiveProfile: true,
            toolbarCapabilities: MacToolbarCapabilities(surface: .docWorkspace),
            hasNewWindowRoute: true,
            hasNotesVaultTarget: false,
            hasNotesToggleSidebarHandler: true,
            hasDocWorkspaceRefreshHandler: true
        )
        XCTAssertTrue(docWs.canRefreshDocuments)
        XCTAssertTrue(docWs.canOpenCurrentInNewWindow)
        XCTAssertFalse(docWs.isNotesSurface)
        XCTAssertFalse(docWs.canNotesToggleSidebar)
        XCTAssertFalse(docWs.isTerminalSurface)

        // Home surface with no target disables all surface-specific menu actions.
        let home = MacWindowToolbarMenuCapabilities.build(
            isLocked: false,
            hasActiveProfile: true,
            toolbarCapabilities: MacToolbarCapabilities(surface: .home),
            hasNewWindowRoute: false,
            hasDocWorkspaceRefreshHandler: true
        )
        XCTAssertFalse(home.canRefreshDocuments)
        XCTAssertFalse(home.canOpenCurrentInNewWindow)
        XCTAssertFalse(home.canOpenParentChat)
        XCTAssertFalse(home.canExportConversation)
        XCTAssertFalse(home.isTerminalSurface)
        XCTAssertFalse(home.isNotesSurface)
    }
}
