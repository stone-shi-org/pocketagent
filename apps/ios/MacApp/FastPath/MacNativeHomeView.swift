#if os(macOS)
import AppKit
import Foundation
import PocketAgentCore
import SwiftUI

/// Native macOS 14+ quiet HIG-aligned `NavigationSplitView` source-list sidebar &
/// detail host (PA-418, PA-435 Option A).
///
/// Preserves the exact categories, order, and nesting from `MacSidebarModel` (99a3d043):
/// - Top: plain host switcher row (server name, address, refresh, switch server live in
///   its menu; other-host approvals show an orange indicator without opening the menu),
///   then search.
/// - Two top rows: **Inbox** (count when something waits, orange dot when needing you) and
///   **Activity** (Mission Control, running count), followed by conditional attention-only
///   rows (**Ops Console**, **Shared Browsers**, **Flashcards**, **Offline Reader**)
///   strictly when they need attention (otherwise in the menu bar).
/// - **Pocket Agents** (with Scheduled chats and Document Workspaces)
/// - **Shell** (plain shells and adopted panes only)
/// - **Notes**
/// - **Projects** (coding chats nested in their project or worktree, see `MacSidebarModel`)
/// - Bottom: always-visible thin gray usage line (`MacUsageView`, orange with reset time
///   from 80%, hidden when no provider reports usage).
///
/// Strictly memory-only: all home lists, search query, and UI expansion state clear
/// immediately on App Lock, logout, server switch, or deletion.
public struct MacNativeHomeView: View {
    @ObservedObject var appState: MacAppState
    @ObservedObject var router: FastPathRouter
    @ObservedObject var homeStore: NativeHomeStore
    @ObservedObject var tabStore: MacSessionTabStore
    @ObservedObject var missionControlStore: NativeMissionControlStore
    @ObservedObject var usageStore: NativeUsageStore
    @ObservedObject var noteEditorStore: NativeNoteEditorStore
    @ObservedObject var bridgeController: MacShellWindowBridgeController

    public let profile: ServerProfile
    public let onOpenPreviewTarget: (FastPathTargetSelection) -> Void
    public let onOpenPermanentTarget: (FastPathTargetSelection) -> Void
    public let onSelectTab: (String) -> Void
    public let onPinPreviewTab: (String) -> Void
    public let onRequestCloseTab: (String) -> Void
    public let onRequestCloseOtherTabs: (String) -> Void
    public let onRequestMoveTabToNewWindow: (String) -> Void
    public let onMoveTab: (String, Int) -> Void
    public let onOpenWebRoute: (String, WebViewHandoffReason) -> Void
    public let onOpenInNewWindow: (String) -> Void
    public let onOpenDiffViewer: (DiffViewerOpenRequest, FastPathTargetSelection?) -> Void
    public let onOpenFileBrowser: (FileBrowserOpenRequest) -> Void
    public let onOpenBrowser: (NativeBrowserOpenRequest) -> Void
    public let onOpenBrowserPicker: (String?) -> Void
    public let onOpenVoiceMode: () -> Void
    public let onOpenMeetingRecorder: (String?) -> Void
    public let onOpenOpsConsole: (MacOpsConsoleTab, String?) -> Void
    public let onOpenMissionInspector: (MissionControlCard, WorkspaceInspectorTab) -> Void
    public let onOpenInspectorInfo: (() -> Void)?
    public let onOpenChangedFileInInspector: ((NativeTurnChangedFileEntry) -> Void)?
    public let onOpenArtifacts: (() -> Void)?
    public let onSessionResumed: ((String, FastPathTargetSelection, String, [String]) -> Void)?
    public let onRequestStopSession: () -> Void
    public let onOpenWorktreeManager: (String?) -> Void
    public let onOpenServerSwitcher: () -> Void
    public let onOpenGlobalSearch: () -> Void
    public let onOpenAttentionInbox: (AttentionInboxSection?) -> Void
    public let onOpenNewSession: (NativeSessionLaunchKind, String?, String?) -> Void
    public let onAskVaultAI: (String, String, String?) -> Void
    public let onStartFlashcardStudy: (MacFlashcardStudyRequest) -> Void
    public let onOpenOfflineReader: () -> Void
    public let onOpenImportTriage: (MacImportTriageRequest) -> Void
    public let onShareRouteQR: (RouteHandoffQRPayload, String, HostColorBadgeInfo?) -> Void
    public let onToast: (NativeToastPayload) -> Void
    public let onTurnCompleted: () -> Void

    @Environment(\.colorSchemeContrast) private var colorSchemeContrast
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    @Environment(\.scenePhase) private var scenePhase
    @ObservedObject private var networkObserver = MacNetworkPathObserver.shared

    @State private var columnVisibility: NavigationSplitViewVisibility = .all
    @State private var sessionPendingStop: FleetSessionItem?
    @State private var pendingRecreateShell: (item: FleetSessionItem, prompt: AdoptedTmuxRecreatePrompt)?
    @State private var collapsedProjectIDs: Set<String> = []
    @State private var showAllChatsProjectIDs: Set<String> = []
    @State private var showsAllProjects = false
    @State private var collapsedSections: Set<SidebarSection> = []
    @State private var isScheduledChatsExpanded = false
    @State private var isDocWorkspacesExpanded = true
    @State private var showingDiscardNoteDraftAlert = false
    @State private var isWindowMiniaturized = false

    private enum SidebarSection: Hashable {
        case pocketAgents, shell, notes, projects
    }

    public init(
        appState: MacAppState,
        router: FastPathRouter,
        homeStore: NativeHomeStore,
        tabStore: MacSessionTabStore,
        missionControlStore: NativeMissionControlStore,
        usageStore: NativeUsageStore,
        noteEditorStore: NativeNoteEditorStore,
        bridgeController: MacShellWindowBridgeController,
        profile: ServerProfile,
        onOpenPreviewTarget: @escaping (FastPathTargetSelection) -> Void,
        onOpenPermanentTarget: @escaping (FastPathTargetSelection) -> Void,
        onSelectTab: @escaping (String) -> Void,
        onPinPreviewTab: @escaping (String) -> Void,
        onRequestCloseTab: @escaping (String) -> Void,
        onRequestCloseOtherTabs: @escaping (String) -> Void,
        onRequestMoveTabToNewWindow: @escaping (String) -> Void,
        onMoveTab: @escaping (String, Int) -> Void,
        onOpenWebRoute: @escaping (String, WebViewHandoffReason) -> Void,
        onOpenInNewWindow: @escaping (String) -> Void,
        onOpenDiffViewer: @escaping (DiffViewerOpenRequest, FastPathTargetSelection?) -> Void,
        onOpenFileBrowser: @escaping (FileBrowserOpenRequest) -> Void,
        onOpenBrowser: @escaping (NativeBrowserOpenRequest) -> Void,
        onOpenBrowserPicker: @escaping (String?) -> Void,
        onOpenVoiceMode: @escaping () -> Void,
        onOpenMeetingRecorder: @escaping (String?) -> Void,
        onOpenOpsConsole: @escaping (MacOpsConsoleTab, String?) -> Void,
        onOpenMissionInspector: @escaping (MissionControlCard, WorkspaceInspectorTab) -> Void,
        onOpenInspectorInfo: (() -> Void)? = nil,
        onOpenChangedFileInInspector: ((NativeTurnChangedFileEntry) -> Void)? = nil,
        onOpenArtifacts: (() -> Void)? = nil,
        onSessionResumed: ((String, FastPathTargetSelection, String, [String]) -> Void)? = nil,
        onRequestStopSession: @escaping () -> Void,
        onOpenWorktreeManager: @escaping (String?) -> Void,
        onOpenServerSwitcher: @escaping () -> Void,
        onOpenGlobalSearch: @escaping () -> Void,
        onOpenAttentionInbox: @escaping (AttentionInboxSection?) -> Void,
        onOpenNewSession: @escaping (NativeSessionLaunchKind, String?, String?) -> Void,
        onAskVaultAI: @escaping (String, String, String?) -> Void,
        onStartFlashcardStudy: @escaping (MacFlashcardStudyRequest) -> Void,
        onOpenOfflineReader: @escaping () -> Void,
        onOpenImportTriage: @escaping (MacImportTriageRequest) -> Void,
        onShareRouteQR: @escaping (RouteHandoffQRPayload, String, HostColorBadgeInfo?) -> Void,
        onToast: @escaping (NativeToastPayload) -> Void,
        onTurnCompleted: @escaping () -> Void
    ) {
        self.appState = appState
        self.router = router
        self.homeStore = homeStore
        self.tabStore = tabStore
        self.missionControlStore = missionControlStore
        self.usageStore = usageStore
        self.noteEditorStore = noteEditorStore
        self.bridgeController = bridgeController
        self.profile = profile
        self.onOpenPreviewTarget = onOpenPreviewTarget
        self.onOpenPermanentTarget = onOpenPermanentTarget
        self.onSelectTab = onSelectTab
        self.onPinPreviewTab = onPinPreviewTab
        self.onRequestCloseTab = onRequestCloseTab
        self.onRequestCloseOtherTabs = onRequestCloseOtherTabs
        self.onRequestMoveTabToNewWindow = onRequestMoveTabToNewWindow
        self.onMoveTab = onMoveTab
        self.onOpenWebRoute = onOpenWebRoute
        self.onOpenInNewWindow = onOpenInNewWindow
        self.onOpenDiffViewer = onOpenDiffViewer
        self.onOpenFileBrowser = onOpenFileBrowser
        self.onOpenBrowser = onOpenBrowser
        self.onOpenBrowserPicker = onOpenBrowserPicker
        self.onOpenVoiceMode = onOpenVoiceMode
        self.onOpenMeetingRecorder = onOpenMeetingRecorder
        self.onOpenOpsConsole = onOpenOpsConsole
        self.onOpenMissionInspector = onOpenMissionInspector
        self.onOpenInspectorInfo = onOpenInspectorInfo
        self.onOpenChangedFileInInspector = onOpenChangedFileInInspector
        self.onOpenArtifacts = onOpenArtifacts
        self.onSessionResumed = onSessionResumed
        self.onRequestStopSession = onRequestStopSession
        self.onOpenWorktreeManager = onOpenWorktreeManager
        self.onOpenServerSwitcher = onOpenServerSwitcher
        self.onOpenGlobalSearch = onOpenGlobalSearch
        self.onOpenAttentionInbox = onOpenAttentionInbox
        self.onOpenNewSession = onOpenNewSession
        self.onAskVaultAI = onAskVaultAI
        self.onStartFlashcardStudy = onStartFlashcardStudy
        self.onOpenOfflineReader = onOpenOfflineReader
        self.onOpenImportTriage = onOpenImportTriage
        self.onShareRouteQR = onShareRouteQR
        self.onToast = onToast
        self.onTurnCompleted = onTurnCompleted
    }

    private var chatStore: NativeChatStore {
        tabStore.activeChatStore
    }

    private var docWorkspacesStore: NativeDocWorkspacesStore {
        tabStore.fallbackDocWorkspacesStore
    }

    private var isIncreaseContrast: Bool {
        colorSchemeContrast == .increased
    }

    private var isMacHomePollingEligible: Bool {
        appState.isAppActive
            && scenePhase == .active
            && !isWindowMiniaturized
            && !appState.isLocked
            && AppLockPolicy.allowsFastPathNetworkActivity(isLocked: appState.isLocked)
            && appState.isAuthenticated
            && networkObserver.isOnline
            && !router.isShowingMissionControl
            && !homeStore.requiresWebLogin
    }

    private var macHomePollingTaskID: String {
        "\(profile.id.uuidString):\(profile.urlString):\(isMacHomePollingEligible)"
    }

    private var selectionBinding: Binding<FastPathTargetSelection?> {
        Binding(
            get: { appState.isLocked ? nil : (tabStore.activeTarget ?? router.selectedTarget) },
            set: { newValue in
                // The list reports nil when the selected row goes away (its folder was
                // collapsed, or a search filtered it out). That must not close the open chat.
                guard let newValue else { return }
                onOpenPreviewTarget(newValue)
            }
        )
    }

    private var topSummary: MacSidebarTopSummary {
        let inbox = appState.attentionInboxStore
        let offline = appState.offlineNotesStore
        let homeToolApprovals = homeStore.pendingApprovals.filter { $0.browserID == nil }.count
        let homeBrowserHelpCount = max(
            homeStore.browsers.reduce(0) { $0 + $1.pendingHelp },
            homeStore.pendingApprovals.filter { $0.browserID != nil }.count
        )
        return MacSidebarTopSummary.build(
            isLocked: appState.isLocked,
            isHub: profile.kind == .hub,
            hosts: homeStore.hosts,
            selectedHostID: homeStore.selectedHostID,
            sessions: homeStore.sessions,
            plannerChats: homeStore.plannerChats,
            homePendingApprovalsCount: homeToolApprovals,
            inboxApprovalsCount: inbox.approvals.count,
            inboxBrowserHelpsCount: inbox.browserHelps.count,
            homeBrowsersPendingHelpCount: homeBrowserHelpCount,
            failedCICount: inbox.ciFailures.count,
            dueReviewsCount: inbox.dueReviews.count,
            uncheckedDigestCount: inbox.digest?.uncheckedCount ?? 0,
            isOnline: appState.networkObserver.isOnline,
            isOfflineReaderEnabled: offline.isEnabled,
            offlineCachedNoteCount: offline.stats.noteCount,
            offlinePendingMasteryCount: offline.pendingMasteryCount,
            offlineConflictMasteryCount: offline.conflictMasteryCount
        )
    }

    private var openChatUsageContext: (hostID: String?, agentID: String?, modelID: String?) {
        guard !appState.isLocked, let target = tabStore.activeTarget ?? router.selectedTarget else {
            return (nil, nil, nil)
        }
        switch target {
        case .codingSession(let sessionID, let hostID, _, let agentDisplayName, _, _, _):
            let meta = (chatStore.sessionMetadata?.id == sessionID) ? chatStore.sessionMetadata : nil
            let session = homeStore.sessions.first { $0.sessionID == sessionID && $0.hostID == hostID }
            return (hostID, meta?.agent ?? session?.agent ?? agentDisplayName, meta?.model ?? session?.model)
        case .terminalSession(let sessionID, let hostID, _, let agentDisplayName, _, _, _, _):
            let session = (homeStore.shells + homeStore.sessions).first {
                $0.sessionID == sessionID && $0.hostID == hostID
            }
            return (hostID, session?.agent ?? agentDisplayName, session?.model)
        case .conversation(_, let hostID, _, let agentDisplayName, _):
            return (hostID, agentDisplayName, nil)
        case .plannerChat(let chatID, let hostID, _, _, _):
            let meta = (chatStore.plannerMetadata?.id == chatID) ? chatStore.plannerMetadata : nil
            let chat = homeStore.plannerChats.first { $0.chatID == chatID && $0.hostID == hostID }
            return (hostID, nil, meta?.lastModelId ?? chat?.lastModelID)
        case .notesVault, .docWorkspace:
            return (nil, nil, nil)
        }
    }

    /// Pending approval keys (`hostID:chatID`) for Pocket Agent chats so browser-help or
    /// approval requests always surface as an orange trailing dot on the chat row.
    private var pendingPlannerApprovalKeys: Set<String> {
        Set(
            homeStore.pendingApprovals
                .filter { $0.agentKind == .pocket }
                .map { "\($0.hostID ?? "local"):\($0.sessionID)" }
        )
    }

    public var body: some View {
        Group {
            if router.isShowingMissionControl
                && AppLockPolicy.allowsMissionControlPresentation(isLocked: appState.isLocked) {
                MacMissionControlView(
                    appState: appState,
                    missionStore: missionControlStore,
                    bridgeController: bridgeController,
                    profile: profile,
                    knownHosts: homeStore.hosts,
                    isPresentedAsSheet: false,
                    useNativeTerminal: router.shouldUseNativeTerminal,
                    onBackToHome: {
                        router.closeMissionControl()
                    },
                    onOpenNativeTarget: { target in
                        onOpenPermanentTarget(target)
                    },
                    onOpenWebRoute: onOpenWebRoute,
                    onOpenBrowser: onOpenBrowser,
                    onOpenInspector: onOpenMissionInspector,
                    onOpenNewSession: { kind, hostID in
                        onOpenNewSession(kind, hostID, nil)
                    },
                    onApprovalResolved: { approvalID, _ in
                        notifyApprovalResolved(approvalID)
                        Task { @MainActor in
                            await homeStore.refresh(for: profile)
                        }
                    }
                )
            } else {
                NavigationSplitView(columnVisibility: $columnVisibility) {
                    sidebarColumn
                        .navigationSplitViewColumnWidth(min: 240, ideal: 280, max: 380)
                } detail: {
                    detailColumn
                }
                .navigationSplitViewStyle(.balanced)
                .accessibilityIdentifier("macNativeHome.splitView")
            }
        }
        .confirmationDialog(
            sessionPendingStop?.adopted == true
                ? "Detach from tmux session \"\(sessionPendingStop?.displayTitle ?? "")\"?"
                : "Stop session \"\(sessionPendingStop?.displayTitle ?? "")\"?",
            isPresented: Binding(
                get: { sessionPendingStop != nil && !appState.isLocked },
                set: { if !$0 { sessionPendingStop = nil } }
            ),
            titleVisibility: .visible
        ) {
            if let target = sessionPendingStop {
                Button(target.adopted ? "Detach" : "Stop Session", role: .destructive) {
                    sessionPendingStop = nil
                    Task { @MainActor in
                        let stopped = await homeStore.stopSession(target, profile: profile)
                        if stopped {
                            onToast(NativeToastPayload(
                                kind: .info,
                                message: target.adopted
                                    ? "Detached from \"\(target.displayTitle)\""
                                    : "Stopped \"\(target.displayTitle)\""
                            ))
                            await appState.refreshAll()
                        }
                    }
                }
            }
            Button("Cancel", role: .cancel) {
                sessionPendingStop = nil
            }
        } message: {
            Text(
                sessionPendingStop?.adopted == true
                    ? "The underlying tmux pane will stay alive on the host so you can re-attach later."
                    : "The running process will be terminated. Conversation history stays saved."
            )
        }
        .alert(
            "Recreate tmux session",
            isPresented: Binding(
                get: { pendingRecreateShell != nil && !appState.isLocked },
                set: { if !$0 { pendingRecreateShell = nil } }
            )
        ) {
            if let pending = pendingRecreateShell {
                Button("Recreate & Attach") {
                    pendingRecreateShell = nil
                    Task { @MainActor in
                        let outcome = await homeStore.recreateAndAttachAdoptedSession(
                            pending.item,
                            prompt: pending.prompt,
                            profile: profile
                        )
                        handleReattachOutcome(outcome, original: pending.item)
                    }
                }
            }
            Button("Cancel", role: .cancel) {
                pendingRecreateShell = nil
            }
        } message: {
            if let pending = pendingRecreateShell {
                Text("The tmux session \"\(pending.prompt.sessionName)\" is no longer running on this host. Recreate it in \(pending.prompt.displayLocation) and attach?")
            }
        }
        .task(id: "\(profile.id.uuidString):\(profile.urlString):\(appState.isLocked)") {
            guard AppLockPolicy.allowsFastPathPresentation(isLocked: appState.isLocked) else {
                homeStore.clearAll()
                usageStore.clearAll()
                docWorkspacesStore.clearAll()
                return
            }
            await homeStore.refresh(for: profile)
            guard !Task.isCancelled, !appState.isLocked else { return }
            if AppLockPolicy.allowsUsageNetworkActivity(isLocked: appState.isLocked) {
                await usageStore.refresh(for: profile, knownHosts: homeStore.hosts, silent: true)
            }
            if AppLockPolicy.allowsDocWorkspacesNetworkActivity(isLocked: appState.isLocked) {
                await docWorkspacesStore.refreshWorkspaces(
                    profile: profile,
                    hostID: homeStore.selectedHostID,
                    hostLabel: homeStore.selectedHostLabel
                )
            }
        }
        .modifier(autoRefreshLifecycleModifier)
        .onReceive(NotificationCenter.default.publisher(for: .pocketAgentMacReloadActiveWindow)) { _ in
            guard bridgeController.isKeyWindow, !appState.isLocked else { return }
            refreshSidebar()
        }
        .onChange(of: profile.kind) { _, newKind in
            guard !appState.isLocked, newKind == .hub else { return }
            Task { @MainActor in
                if homeStore.hosts.isEmpty && !homeStore.isLoading {
                    await homeStore.refresh(for: profile)
                }
                if AppLockPolicy.allowsUsageNetworkActivity(isLocked: appState.isLocked) {
                    await usageStore.refresh(for: profile, knownHosts: homeStore.hosts, silent: true)
                }
                if AppLockPolicy.allowsDocWorkspacesNetworkActivity(isLocked: appState.isLocked) {
                    await docWorkspacesStore.refreshWorkspaces(
                        profile: profile,
                        hostID: homeStore.selectedHostID,
                        hostLabel: homeStore.selectedHostLabel
                    )
                }
            }
        }
        .onChange(of: homeStore.selectedHostID) { _, newHostID in
            noteEditorStore.handleHostChanged(newHostID)
            guard !appState.isLocked else { return }
            Task { @MainActor in
                if profile.kind == .hub,
                   AppLockPolicy.allowsUsageNetworkActivity(isLocked: appState.isLocked) {
                    await usageStore.refresh(for: profile, knownHosts: homeStore.hosts, silent: true)
                }
                if AppLockPolicy.allowsDocWorkspacesNetworkActivity(isLocked: appState.isLocked) {
                    await docWorkspacesStore.refreshWorkspaces(
                        profile: profile,
                        hostID: newHostID,
                        hostLabel: homeStore.selectedHostLabel
                    )
                }
            }
        }
        .alert(
            "Discard Unsaved Note Draft?",
            isPresented: Binding(
                get: { showingDiscardNoteDraftAlert && !appState.isLocked },
                set: { if !$0 { showingDiscardNoteDraftAlert = false } }
            )
        ) {
            Button("Discard Draft", role: .destructive) {
                showingDiscardNoteDraftAlert = false
                noteEditorStore.exitEditMode()
            }
            Button("Cancel", role: .cancel) {
                showingDiscardNoteDraftAlert = false
            }
        } message: {
            let summary = noteEditorStore.unsavedDraftSummary ?? "your open note"
            Text("Discard unsaved edits in \"\(summary)\"?")
        }
        .onChange(of: noteEditorStore.isEditing) { _, isEditing in
            guard isEditing,
                  !appState.isLocked,
                  let activeTab = tabStore.activeTab,
                  activeTab.isPreview,
                  case .notesVault(let vaultID, let hostID, _, _) = activeTab.target,
                  vaultID == noteEditorStore.vaultID,
                  hostID == noteEditorStore.hostID else {
                return
            }
            onPinPreviewTab(activeTab.id)
        }
        .onChange(of: appState.isLocked) { _, locked in
            if locked {
                homeStore.stopPolling()
                clearTransientSidebarState()
            }
        }
        .onChange(of: appState.memoryWipeSequence) { _, _ in
            homeStore.stopPolling()
            clearTransientSidebarState()
        }
        .onChange(of: appState.authLogoutSequence) { _, _ in
            homeStore.stopPolling()
            clearTransientSidebarState()
        }
        .onDisappear {
            homeStore.stopPolling()
        }
    }

    private func clearTransientSidebarState() {
        sessionPendingStop = nil
        collapsedProjectIDs.removeAll()
        showAllChatsProjectIDs.removeAll()
        showsAllProjects = false
        showingDiscardNoteDraftAlert = false
    }

    private func triggerForegroundSilentRefresh(assumeVisible: Bool = false) {
        guard !appState.isLocked,
              AppLockPolicy.allowsFastPathNetworkActivity(isLocked: appState.isLocked),
              appState.isAuthenticated,
              networkObserver.isOnline,
              assumeVisible || !isWindowMiniaturized,
              !router.isShowingMissionControl,
              !homeStore.requiresWebLogin else {
            return
        }
        Task { @MainActor in
            _ = await homeStore.refreshIfStale(
                for: profile,
                minAge: NativeHomeAutoRefreshPolicy.foregroundResumeCooldownSeconds
            )
        }
    }

    private var autoRefreshLifecycleModifier: MacHomeAutoRefreshLifecycleModifier {
        MacHomeAutoRefreshLifecycleModifier(
            taskID: macHomePollingTaskID,
            isEligible: isMacHomePollingEligible,
            fleetSyncTick: appState.fleetSyncTick,
            isOnline: networkObserver.isOnline,
            isAppActive: appState.isAppActive,
            attachedWindow: { bridgeController.attachedWindow },
            onRunPolling: {
                guard isMacHomePollingEligible else {
                    homeStore.stopPolling()
                    return
                }
                await homeStore.runPolling(
                    interval: NativeHomeAutoRefreshPolicy.desktopPollIntervalSeconds,
                    profileProvider: { profile },
                    isOnlineProvider: { networkObserver.isOnline },
                    onPollCycleCompleted: { cycle in
                        guard cycle % NativeHomeAutoRefreshPolicy.desktopUsageRefreshEveryNPolls == 0,
                              AppLockPolicy.allowsUsageNetworkActivity(isLocked: appState.isLocked) else {
                            return
                        }
                        await usageStore.refresh(
                            for: profile,
                            knownHosts: homeStore.hosts,
                            silent: true
                        )
                    }
                )
            },
            onStopPolling: { homeStore.stopPolling() },
            onForegroundSilentRefresh: { assumeVisible in
                triggerForegroundSilentRefresh(assumeVisible: assumeVisible)
            },
            onMiniaturizedChanged: { miniaturized in
                isWindowMiniaturized = miniaturized
                if miniaturized {
                    homeStore.stopPolling()
                }
            }
        )
    }

    private func refreshSidebar() {
        guard !appState.isLocked else { return }
        Task { @MainActor in
            await homeStore.refresh(for: profile)
            if AppLockPolicy.allowsUsageNetworkActivity(isLocked: appState.isLocked) {
                await usageStore.refresh(for: profile, knownHosts: homeStore.hosts, silent: true)
            }
            if AppLockPolicy.allowsDocWorkspacesNetworkActivity(isLocked: appState.isLocked) {
                await docWorkspacesStore.refreshWorkspaces(
                    profile: profile,
                    hostID: homeStore.selectedHostID,
                    hostLabel: homeStore.selectedHostLabel
                )
            }
            await appState.attentionInboxStore.refresh(
                for: profile,
                activeHostID: homeStore.selectedHostID
            )
        }
    }

    // MARK: - Sidebar Column

    private var sidebarColumn: some View {
        let lines = projectLines
        let summary = topSummary
        let usageContext = openChatUsageContext
        let isEmpty = homeStore.filteredPlannerChats.isEmpty
            && filteredDocWorkspaces.isEmpty
            && shellRows.isEmpty
            && effectiveVaults.isEmpty
            && lines.isEmpty

        return VStack(alignment: .leading, spacing: 0) {
            VStack(alignment: .leading, spacing: 9) {
                hostSwitcherRow(summary: summary)
                sidebarSearchField
            }
            .padding(.top, 6)
            .padding(.bottom, 6)

            List(selection: selectionBinding) {
                topNavigationSection(summary: summary)

                if !appState.isLocked && noteEditorStore.hasUnsavedChanges {
                    unsavedNoteDraftBannerSection
                }

                if let error = homeStore.errorMessage, !homeStore.requiresWebLogin {
                    Section {
                        VStack(alignment: .leading, spacing: 6) {
                            HStack(spacing: 6) {
                                Image(systemName: "exclamationmark.triangle.fill")
                                    .foregroundStyle(Color(nsColor: .systemOrange))
                                Text(error)
                                    .font(.caption)
                            }
                            HStack(spacing: 8) {
                                Button("Retry") {
                                    refreshSidebar()
                                }
                                .controlSize(.mini)
                                Button("Open Full Web") {
                                    onOpenWebRoute(
                                        FastPathRouteBuilder.homeHash(hostID: homeStore.selectedHostID),
                                        .fullWebView
                                    )
                                }
                                .controlSize(.mini)
                            }
                        }
                        .padding(.vertical, 2)
                    }
                    .accessibilityIdentifier("macNativeHome.errorBanner")
                }

                if !homeStore.partialWarnings.isEmpty {
                    Section {
                        ForEach(homeStore.partialWarnings, id: \.self) { warning in
                            Label(warning, systemImage: "info.circle")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                    }
                }

                if !homeStore.filteredPlannerChats.isEmpty || !filteredDocWorkspaces.isEmpty {
                    pocketAgentsSection
                }

                if !shellRows.isEmpty {
                    shellSection
                }

                if !effectiveVaults.isEmpty {
                    notesVaultsSection
                }

                if !lines.isEmpty {
                    projectsSection(lines)
                }

                if homeStore.hasLoadedOnce && isEmpty && homeStore.errorMessage == nil {
                    Section {
                        VStack(spacing: 8) {
                            Image(systemName: homeStore.searchQuery.isEmpty ? "tray" : "magnifyingglass")
                                .font(.title2)
                                .foregroundStyle(.secondary)
                            Text(homeStore.searchQuery.isEmpty ? "Nothing active yet" : "No matching items")
                                .font(.callout.weight(.semibold))
                            if !homeStore.searchQuery.isEmpty {
                                Button("Search All Transcripts & Notes…") {
                                    onOpenGlobalSearch()
                                }
                                .controlSize(.small)
                            }
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 24)
                    }
                } else if !homeStore.hasLoadedOnce && homeStore.isLoading {
                    Section {
                        HStack(spacing: 8) {
                            ProgressView()
                                .controlSize(.small)
                            Text("Loading fleet & sessions…")
                                .font(.callout)
                                .foregroundStyle(.secondary)
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 24)
                    }
                }
            }
            .listStyle(.sidebar)
            .refreshable {
                guard !appState.isLocked else { return }
                await homeStore.refresh(for: profile)
                if AppLockPolicy.allowsUsageNetworkActivity(isLocked: appState.isLocked) {
                    await usageStore.refresh(for: profile, knownHosts: homeStore.hosts, silent: true)
                }
            }
            .accessibilityIdentifier("macNativeHome.list")

            MacUsageView(
                appState: appState,
                usageStore: usageStore,
                profile: profile,
                selectedHostID: homeStore.selectedHostID,
                openChatHostID: usageContext.hostID,
                openChatAgentID: usageContext.agentID,
                openChatModelID: usageContext.modelID,
                knownHosts: homeStore.hosts,
                observedSessionSpend: chatStore.observedSpendSummary
            )
        }
    }

    // MARK: - Top Host Switcher (Plain Row) & Search

    private func hostSwitcherRow(summary: MacSidebarTopSummary) -> some View {
        let allHosts = homeStore.hosts
        let activeHost = allHosts.first(where: { $0.id == homeStore.selectedHostID })
            ?? allHosts.first(where: \.isDefault)
            ?? allHosts.first
        let displayTitle: String = {
            if profile.kind == .hub, let label = activeHost?.label, !label.isEmpty {
                return label
            }
            return profile.name
        }()
        let isOffline = (profile.kind == .hub && activeHost?.online == false)
            || !appState.networkObserver.isOnline
        let otherApprovals = summary.otherHubHostApprovalsCount
        let serverAddress = profile.origin?.host ?? profile.urlString

        return Menu {
            Text(profile.name)
            if serverAddress != profile.name {
                Text(serverAddress)
            }

            if profile.kind == .hub && !allHosts.isEmpty {
                Divider()
                ForEach(allHosts) { host in
                    let isSelected = host.id == activeHost?.id
                    Button {
                        guard host.enabled else { return }
                        Task { @MainActor in
                            await homeStore.selectHost(host.id, profile: profile)
                        }
                    } label: {
                        if isSelected {
                            Label(FleetSessionRowFormatter.hostMenuLabel(for: host), systemImage: "checkmark")
                        } else {
                            Text(FleetSessionRowFormatter.hostMenuLabel(for: host))
                        }
                    }
                    .disabled(!host.enabled)
                    .accessibilityIdentifier("macNativeHome.host.\(host.id)")
                }

                if let activeHost {
                    Divider()
                    Button {
                        onOpenWebRoute(FastPathRouteBuilder.homeHash(hostID: activeHost.id), .fullWebView)
                    } label: {
                        Label("Open \(activeHost.label) in Web", systemImage: "safari")
                    }
                    Button {
                        onOpenInNewWindow(FastPathRouteBuilder.homeHash(hostID: activeHost.id))
                    } label: {
                        Label("Open in New Window", systemImage: "rectangle.badge.plus")
                    }
                    Menu {
                        Button {
                            appState.serverStore.setHostColorTag(nil, forHostID: activeHost.id, onServerID: profile.id)
                        } label: {
                            Label(
                                "None",
                                systemImage: profile.hostColorTags[activeHost.id] == nil ? "checkmark" : "nosign"
                            )
                        }
                        ForEach(HostColorTag.allCases) { tag in
                            Button {
                                appState.serverStore.setHostColorTag(tag, forHostID: activeHost.id, onServerID: profile.id)
                            } label: {
                                Label(
                                    tag.displayName,
                                    systemImage: profile.hostColorTags[activeHost.id] == tag ? "checkmark.circle.fill" : "circle.fill"
                                )
                            }
                        }
                    } label: {
                        Label("Safety Color Tag", systemImage: "tag")
                    }
                }
            }

            Divider()

            Button {
                refreshSidebar()
            } label: {
                Label("Refresh", systemImage: "arrow.clockwise")
            }
            .disabled(appState.isLocked || homeStore.isLoading)
            .accessibilityIdentifier("macNativeHome.refreshButton")

            Button {
                onOpenServerSwitcher()
            } label: {
                Label("Switch Server…", systemImage: "server.rack")
            }
            .disabled(appState.isLocked)

            Button {
                onOpenGlobalSearch()
            } label: {
                Label("Global Search…", systemImage: "doc.text.magnifyingglass")
            }
            .disabled(appState.isLocked)
        } label: {
            HStack(spacing: 6) {
                Image(systemName: profile.kind == .hub ? "server.rack" : "desktopcomputer")
                    .foregroundStyle(isOffline ? Color.secondary : Color.accentColor)
                Text(displayTitle)
                    .font(.body.weight(.medium))
                    .foregroundStyle(.primary)
                    .lineLimit(1)
                    .truncationMode(.tail)
                if isOffline {
                    Text("Offline")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
                Spacer(minLength: 4)
                if homeStore.isLoading && !homeStore.hasLoadedOnce {
                    ProgressView()
                        .controlSize(.mini)
                }
                if otherApprovals > 0 {
                    HStack(spacing: 4) {
                        Text("\(otherApprovals)")
                            .font(.caption.monospacedDigit())
                            .foregroundStyle(Color(nsColor: .systemOrange))
                        NativeChatStatusDot(
                            state: .approval,
                            size: 8,
                            includeAccessibilityLabel: false
                        )
                    }
                    .accessibilityElement(children: .combine)
                    .accessibilityLabel(
                        "\(otherApprovals) approval\(otherApprovals == 1 ? "" : "s") waiting on another host"
                    )
                }
                Image(systemName: "chevron.up.chevron.down")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 8)
            .padding(.vertical, 4)
            .contentShape(Rectangle())
        }
        .menuStyle(.button)
        .buttonStyle(.plain)
        .menuIndicator(.hidden)
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 10)
        .disabled(appState.isLocked)
        .help(
            summary.otherHubHostApprovalsTooltip
                ?? "\(profile.name) · \(serverAddress) — Click to switch host, refresh, or change server"
        )
        .accessibilityLabel(
            otherApprovals > 0
                ? "\(displayTitle), \(otherApprovals) waiting on another host"
                : displayTitle
        )
        .accessibilityIdentifier("macNativeHome.hostSwitcher")
    }

    private var sidebarSearchField: some View {
        HStack(spacing: 6) {
            Image(systemName: "magnifyingglass")
                .font(.callout)
                .foregroundStyle(.secondary)
            TextField("Search", text: $homeStore.searchQuery)
                .textFieldStyle(.plain)
                .font(.callout)
                .disabled(appState.isLocked)
                .accessibilityIdentifier("macNativeHome.searchField")
            if !homeStore.searchQuery.isEmpty {
                Button {
                    homeStore.searchQuery = ""
                } label: {
                    Image(systemName: "xmark.circle.fill")
                        .font(.callout)
                        .foregroundStyle(.secondary)
                }
                .buttonStyle(.plain)
                .help("Clear search")
                .accessibilityLabel("Clear search")
            }
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 5)
        .background(
            Color(nsColor: .textBackgroundColor).opacity(reduceTransparency ? 1.0 : 0.7),
            in: RoundedRectangle(cornerRadius: 6, style: .continuous)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 6, style: .continuous)
                .strokeBorder(
                    Color(nsColor: .separatorColor).opacity(isIncreaseContrast ? 0.95 : 0.55),
                    lineWidth: isIncreaseContrast ? 1.0 : 0.75
                )
        )
        .padding(.horizontal, 10)
    }

    // MARK: - Top Navigation Rows (Inbox, Activity, Conditional Attention Rows)

    private func topNavigationSection(summary: MacSidebarTopSummary) -> some View {
        Section {
            Button {
                onOpenAttentionInbox(nil)
            } label: {
                HStack(spacing: 6) {
                    Label {
                        Text("Inbox")
                            .lineLimit(1)
                    } icon: {
                        Image(systemName: summary.inboxCount > 0 ? "tray.full" : "tray")
                            .foregroundStyle(Color.accentColor)
                    }
                    Spacer(minLength: 4)
                    if summary.inboxCount > 0 {
                        Text(summary.inboxCount > 99 ? "99+" : "\(summary.inboxCount)")
                            .font(.callout.monospacedDigit())
                            .foregroundStyle(
                                summary.inboxNeedsYou ? Color(nsColor: .systemOrange) : .secondary
                            )
                    }
                    sidebarDotView(summary.inboxDot)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(appState.isLocked)
            .help(summary.inboxTooltip)
            .accessibilityLabel(summary.inboxAccessibilityLabel)
            .accessibilityIdentifier("macNativeHome.attentionInboxRow")

            Button {
                router.openMissionControl()
            } label: {
                HStack(spacing: 6) {
                    Label {
                        Text("Activity")
                            .lineLimit(1)
                    } icon: {
                        Image(systemName: "rectangle.split.3x1")
                            .foregroundStyle(Color.accentColor)
                    }
                    Spacer(minLength: 4)
                    if summary.activityRunningCount > 0 {
                        Text(summary.activityRunningCount > 99 ? "99+" : "\(summary.activityRunningCount)")
                            .font(.callout.monospacedDigit())
                            .foregroundStyle(.secondary)
                    }
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(appState.isLocked)
            .help(summary.activityTooltip)
            .accessibilityLabel(summary.activityAccessibilityLabel)
            .accessibilityIdentifier("macNativeHome.missionControlRow")

            ForEach(summary.attentionRows) { row in
                attentionToolRow(row)
            }
        }
    }

    private func attentionToolRow(_ row: MacSidebarAttentionRow) -> some View {
        Button {
            handleAttentionRowTap(row.kind)
        } label: {
            HStack(spacing: 6) {
                Label {
                    Text(row.title)
                        .lineLimit(1)
                } icon: {
                    Image(systemName: row.systemImage)
                        .foregroundStyle(Color.accentColor)
                }
                Spacer(minLength: 4)
                if let detail = row.detailLabel, !detail.isEmpty {
                    Text(detail)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                } else if row.count > 0 {
                    Text(row.count > 99 ? "99+" : "\(row.count)")
                        .font(.callout.monospacedDigit())
                        .foregroundStyle(
                            row.dot.tone == .orange ? Color(nsColor: .systemOrange) : .secondary
                        )
                }
                sidebarDotView(row.dot)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(appState.isLocked)
        .help(row.tooltip)
        .accessibilityLabel(row.accessibilityLabel)
        .accessibilityIdentifier(attentionRowIdentifier(for: row.kind))
    }

    private func attentionRowIdentifier(for kind: MacSidebarAttentionToolKind) -> String {
        switch kind {
        case .opsConsole: return "macNativeHome.opsConsoleRow"
        case .sharedBrowsers: return "macNativeHome.sharedBrowsersRow"
        case .flashcards: return "macNativeHome.flashcardsRow"
        case .offlineReader: return "macNativeHome.offlineReaderRow"
        }
    }

    private func handleAttentionRowTap(_ kind: MacSidebarAttentionToolKind) {
        switch kind {
        case .opsConsole:
            guard AppLockPolicy.allowsOpsConsolePresentation(isLocked: appState.isLocked) else { return }
            onOpenOpsConsole(.ciBuilds, homeStore.selectedHostID)
        case .sharedBrowsers:
            guard AppLockPolicy.allowsNativeBrowserPresentation(isLocked: appState.isLocked) else { return }
            if let waitingBrowser = homeStore.browsers.first(where: { $0.pendingHelp > 0 }) {
                onOpenBrowser(waitingBrowser.openRequest)
            } else {
                onOpenBrowserPicker(homeStore.selectedHostID)
            }
        case .flashcards:
            startFlashcards()
        case .offlineReader:
            guard AppLockPolicy.allowsNativeNotesPresentation(isLocked: appState.isLocked) else { return }
            onOpenOfflineReader()
        }
    }

    private func startFlashcards() {
        guard AppLockPolicy.allowsFlashcardStudyPresentation(isLocked: appState.isLocked) else { return }
        if let firstDue = appState.attentionInboxStore.dueReviews.first {
            onStartFlashcardStudy(MacNotesPolicy.flashcardRequest(from: firstDue))
        } else if let firstVault = effectiveVaults.first {
            onStartFlashcardStudy(MacFlashcardStudyRequest(
                vaultID: firstVault.vaultID,
                vaultName: firstVault.name,
                hostID: firstVault.hostID
            ))
        }
    }

    private func notifyApprovalResolved(_ approvalID: String) {
        NotificationCenter.default.post(
            name: .pocketAgentMacAttentionAction,
            object: MacScopedAttentionAction(
                profileID: profile.id,
                payload: AttentionInboxWebEventPayload(kind: .approvalResolved, approvalId: approvalID)
            )
        )
        Task { @MainActor in
            await appState.refreshAll()
        }
    }

    // MARK: - Section Helpers

    /// A search opens every section, so a hit is never hidden in a collapsed one.
    private func sectionExpansion(_ section: SidebarSection) -> Binding<Bool> {
        Binding(
            get: { homeStore.isSearching || !collapsedSections.contains(section) },
            set: { isExpanded in
                if isExpanded {
                    collapsedSections.remove(section)
                } else {
                    collapsedSections.insert(section)
                }
            }
        )
    }

    /// Coding agents running in a terminal arrive in `shells` too, but belong to their project.
    private var projectSessions: [FleetSessionItem] {
        guard !appState.isLocked else { return [] }
        return homeStore.sessions + homeStore.shells.filter { !MacSidebarModel.isShell($0) }
    }

    private var shellRows: [FleetSessionItem] {
        homeStore.filteredShells.filter(MacSidebarModel.isShell)
    }

    private var projectLines: [MacSidebarProjectLine] {
        guard !appState.isLocked else { return [] }
        return MacSidebarModel.projectLines(
            projects: homeStore.projects,
            sessions: projectSessions,
            searchQuery: homeStore.searchQuery,
            collapsedProjectIDs: collapsedProjectIDs,
            showAllChatsProjectIDs: showAllChatsProjectIDs,
            showAllProjects: showsAllProjects
        )
    }

    // MARK: - Pocket Agents Section

    private var pocketAgentsSection: some View {
        let partition = homeStore.partitionedPlannerChats
        let autoApproveMode = FleetSessionRowFormatter.autoApproveDisclosure(
            flags: homeStore.plannerChats.map(\.skipToolApprovalsEnabled)
        )
        let pendingKeys = pendingPlannerApprovalKeys
        let pendingChatIDs = Set(
            homeStore.pendingApprovals
                .filter { $0.agentKind == .pocket && $0.hostID == homeStore.selectedHostID }
                .map(\.sessionID)
        )
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        let isScheduledOpen = homeStore.isSearching || isScheduledChatsExpanded
        let scheduledDot = MacSidebarTrailingDot.forCollapsedScheduledFolder(
            partition,
            isExpanded: isScheduledOpen,
            pendingApprovalChatIDs: pendingChatIDs
        )

        return Section(isExpanded: sectionExpansion(.pocketAgents)) {
            ForEach(partition.regular) { chat in
                plannerChatRow(
                    chat,
                    showAutoApproveShield: autoApproveMode == .perRow && chat.skipToolApprovalsEnabled,
                    hasPendingApprovalOverride: pendingKeys.contains("\(chat.hostID ?? "local"):\(chat.chatID)"),
                    nowMs: nowMs
                )
            }
            if !partition.scheduled.isEmpty {
                DisclosureGroup(
                    isExpanded: Binding(
                        get: { homeStore.isSearching || isScheduledChatsExpanded },
                        set: { isScheduledChatsExpanded = $0 }
                    )
                ) {
                    ForEach(partition.scheduled) { chat in
                        plannerChatRow(
                            chat,
                            showAutoApproveShield: autoApproveMode == .perRow && chat.skipToolApprovalsEnabled,
                            hasPendingApprovalOverride: pendingKeys.contains("\(chat.hostID ?? "local"):\(chat.chatID)"),
                            nowMs: nowMs
                        )
                    }
                } label: {
                    HStack(spacing: 6) {
                        Label {
                            Text("Scheduled")
                                .lineLimit(1)
                        } icon: {
                            Image(systemName: "clock.arrow.circlepath")
                                .foregroundStyle(Color.accentColor)
                        }
                        Spacer(minLength: 4)
                        if !isScheduledOpen {
                            Text("\(partition.scheduled.count)")
                                .font(.callout.monospacedDigit())
                                .foregroundStyle(.secondary)
                        }
                        sidebarDotView(scheduledDot)
                    }
                }
                .accessibilityIdentifier("macNativeHome.planner.scheduledFolder")
            }
            if !filteredDocWorkspaces.isEmpty {
                DisclosureGroup(
                    isExpanded: Binding(
                        get: { homeStore.isSearching || isDocWorkspacesExpanded },
                        set: { isDocWorkspacesExpanded = $0 }
                    )
                ) {
                    docWorkspaceRows
                } label: {
                    Label {
                        Text("Document Workspaces")
                            .lineLimit(1)
                    } icon: {
                        Image(systemName: "doc.on.doc")
                            .foregroundStyle(Color.accentColor)
                    }
                }
                .accessibilityIdentifier("macNativeHome.docWorkspacesFolder")
            }
        } header: {
            HStack(spacing: 6) {
                Text("Pocket Agents")
                Spacer(minLength: 4)
                if autoApproveMode == .sectionHeader {
                    quietAutoApproveShield(
                        tooltip: "Auto-approve enabled for Pocket Agent chats",
                        accessibilityLabel: "Auto-approve enabled for Pocket Agents"
                    )
                }
            }
        }
    }

    @ViewBuilder
    private func plannerChatRow(
        _ chat: FleetPlannerChatItem,
        showAutoApproveShield: Bool,
        hasPendingApprovalOverride: Bool,
        nowMs: Int64
    ) -> some View {
        let target = chat.nativeChatTarget
        let isSelected = (tabStore.activeTarget ?? router.selectedTarget) == target
        let dot = MacSidebarTrailingDot.forPlannerChat(
            chat,
            hasPendingApprovalOverride: hasPendingApprovalOverride
        )

        NavigationLink(value: target) {
            HStack(spacing: 6) {
                Label {
                    Text(chat.displayTitle)
                        .lineLimit(1)
                        .truncationMode(.tail)
                } icon: {
                    MacWebSidebarIcon(.pocketAgent)
                        .foregroundStyle(.tint)
                }
                Spacer(minLength: 4)
                if chat.pinned {
                    quietPinIcon
                }
                if showAutoApproveShield {
                    quietAutoApproveShield()
                }
                sidebarDotView(dot, isSelected: isSelected)
            }
            .contentShape(Rectangle())
        }
        .simultaneousGesture(TapGesture(count: 2).onEnded {
            onOpenPermanentTarget(target)
        })
        .swipeActions(edge: .leading, allowsFullSwipe: true) {
            Button {
                Task { @MainActor in
                    await homeStore.togglePinPlannerChat(chat, profile: profile)
                }
            } label: {
                Label(chat.pinned ? "Unpin" : "Pin", systemImage: chat.pinned ? "pin.slash" : "pin")
            }
            .tint(.accentColor)
        }
        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
            Button {
                onOpenWebRoute(chat.hashRoute, .fullWebView)
            } label: {
                Label("Full Web", systemImage: "safari")
            }
            .tint(.indigo)
        }
        .contextMenu {
            Button {
                onOpenPermanentTarget(target)
            } label: {
                Label("Open Native Chat", systemImage: "bubble.left.and.bubble.right")
            }
            Button {
                onOpenWebRoute(chat.hashRoute, .fullWebView)
            } label: {
                Label("Open Full Web", systemImage: "safari")
            }
            Button {
                onOpenInNewWindow(chat.hashRoute)
            } label: {
                Label("Open in New Window", systemImage: "rectangle.badge.plus")
            }
            if let diffReq = chat.diffViewerRequest {
                Button {
                    onOpenDiffViewer(diffReq, target)
                } label: {
                    Label("View Artifacts", systemImage: "doc.richtext")
                }
            }
            Divider()
            Button {
                Task { @MainActor in
                    await homeStore.togglePinPlannerChat(chat, profile: profile)
                }
            } label: {
                Label(chat.pinned ? "Unpin" : "Pin", systemImage: chat.pinned ? "pin.slash" : "pin")
            }
        }
        .help(MacSidebarRowFormatter.plannerChatTooltip(for: chat, nowMs: nowMs))
        .accessibilityIdentifier("macNativeHome.planner.\(chat.chatID)")
    }

    // MARK: - Shell Section

    private var shellSection: some View {
        let rows = shellRows
        let autoApproveMode = FleetSessionRowFormatter.autoApproveDisclosure(
            flags: rows.map(\.skipPermissionsEnabled)
        )
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)

        return Section(isExpanded: sectionExpansion(.shell)) {
            ForEach(rows) { shell in
                terminalShellRow(
                    shell,
                    showAutoApproveShield: autoApproveMode == .perRow && shell.skipPermissionsEnabled,
                    nowMs: nowMs
                )
            }
        } header: {
            HStack(spacing: 6) {
                Text("Shell")
                Spacer(minLength: 4)
                if autoApproveMode == .sectionHeader {
                    quietAutoApproveShield(
                        tooltip: "Auto-approve enabled for shells",
                        accessibilityLabel: "Auto-approve enabled for Shell"
                    )
                }
            }
        }
    }

    @ViewBuilder
    private func codingSessionRow(
        _ session: FleetSessionItem,
        showAutoApproveShield: Bool,
        depth: Int = 0,
        nowMs: Int64
    ) -> some View {
        if let target = session.nativeChatTarget {
            let isSelected = (tabStore.activeTarget ?? router.selectedTarget) == target
            let dot = MacSidebarTrailingDot.forSession(session)
            let rowA11yLabel = MacSidebarRowFormatter.codingSessionAccessibilityLabel(
                for: session,
                showAutoApproveShield: showAutoApproveShield,
                dot: dot
            )

            NavigationLink(value: target) {
                HStack(spacing: 6) {
                    if depth > 0 {
                        // Coding chat rows omit the bubble icon (PA-438) while reserving
                        // the exact sidebar icon column width so titles stay aligned
                        // under their project or worktree title across all sidebar icon sizes.
                        Label {
                            Text(session.displayTitle)
                                .lineLimit(1)
                                .truncationMode(.tail)
                        } icon: {
                            Image(systemName: "folder")
                                .hidden()
                                .accessibilityHidden(true)
                        }
                    } else {
                        Text(session.displayTitle)
                            .lineLimit(1)
                            .truncationMode(.tail)
                    }
                    Spacer(minLength: 4)
                    if session.pinned {
                        quietPinIcon
                    }
                    if showAutoApproveShield {
                        quietAutoApproveShield()
                    }
                    sidebarDotView(dot, isSelected: isSelected)
                }
                .padding(.leading, depth > 0 ? CGFloat(depth - 1) * 14 : 0)
                .contentShape(Rectangle())
                .accessibilityElement(children: .combine)
                .accessibilityLabel(rowA11yLabel)
            }
            .simultaneousGesture(TapGesture(count: 2).onEnded {
                onOpenPermanentTarget(target)
            })
            .swipeActions(edge: .leading, allowsFullSwipe: true) {
                Button {
                    Task { @MainActor in
                        await homeStore.togglePinSession(session, profile: profile)
                    }
                } label: {
                    Label(session.pinned ? "Unpin" : "Pin", systemImage: session.pinned ? "pin.slash" : "pin")
                }
                .tint(.accentColor)
            }
            .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                if session.isLive {
                    Button(role: .destructive) {
                        sessionPendingStop = session
                    } label: {
                        Label("Stop", systemImage: "stop.circle")
                    }
                }
                Button {
                    onOpenWebRoute(session.hashRoute, .fullWebView)
                } label: {
                    Label("Full Web", systemImage: "safari")
                }
                .tint(.indigo)
            }
            .contextMenu {
                Button {
                    onOpenPermanentTarget(target)
                } label: {
                    Label("Open Native Chat", systemImage: "bubble.left.and.bubble.right")
                }
                Button {
                    onOpenWebRoute(session.hashRoute, .fullWebView)
                } label: {
                    Label("Open Full Web", systemImage: "safari")
                }
                Button {
                    onOpenInNewWindow(session.hashRoute)
                } label: {
                    Label("Open in New Window", systemImage: "rectangle.badge.plus")
                }
                if let diffReq = session.diffViewerRequest {
                    Button {
                        onOpenDiffViewer(diffReq, target)
                    } label: {
                        Label("View Diff", systemImage: "doc.text.magnifyingglass")
                    }
                }
                if let fileReq = MacOpsPolicy.resolveFileBrowserRequest(for: session) {
                    Button {
                        onOpenFileBrowser(fileReq)
                    } label: {
                        Label("Browse Files…", systemImage: "folder")
                    }
                }
                Divider()
                Button {
                    Task { @MainActor in
                        await homeStore.togglePinSession(session, profile: profile)
                    }
                } label: {
                    Label(session.pinned ? "Unpin" : "Pin", systemImage: session.pinned ? "pin.slash" : "pin")
                }
                if session.isLive {
                    Button(role: .destructive) {
                        sessionPendingStop = session
                    } label: {
                        Label("Stop Session…", systemImage: "stop.circle")
                    }
                }
            }
            .help(MacSidebarRowFormatter.sessionTooltip(for: session, nowMs: nowMs))
            .accessibilityIdentifier("macNativeHome.session.\(session.sessionID)")
        } else {
            terminalShellRow(
                session,
                showAutoApproveShield: showAutoApproveShield,
                indent: CGFloat(depth) * 14,
                nowMs: nowMs
            )
        }
    }

    @ViewBuilder
    private func terminalShellRow(
        _ shell: FleetSessionItem,
        showAutoApproveShield: Bool = false,
        indent: CGFloat = 0,
        nowMs: Int64
    ) -> some View {
        let nativeTarget = shell.nativeTerminalTarget
        let useNative = router.shouldUseNativeTerminal && nativeTarget != nil
        let isSelected = useNative && nativeTarget != nil && (tabStore.activeTarget ?? router.selectedTarget) == nativeTarget
        let dot = MacSidebarTrailingDot.forSession(shell)

        let rowContent = HStack(spacing: 6) {
            Label {
                Text(shell.displayTitle)
                    .lineLimit(1)
                    .truncationMode(.tail)
            } icon: {
                Image(systemName: "terminal")
                    .foregroundStyle(Color.accentColor)
            }
            Spacer(minLength: 4)
            if shell.pinned {
                quietPinIcon
            }
            if showAutoApproveShield {
                quietAutoApproveShield()
            }
            sidebarDotView(dot, isSelected: isSelected)
        }
        .padding(.leading, indent)
        .contentShape(Rectangle())

        Group {
            if useNative, let nativeTarget {
                NavigationLink(value: nativeTarget) {
                    rowContent
                }
                .simultaneousGesture(TapGesture(count: 2).onEnded {
                    onOpenPermanentTarget(nativeTarget)
                })
            } else {
                Button {
                    onOpenWebRoute(shell.hashRoute, .terminal)
                } label: {
                    rowContent
                }
                .buttonStyle(.plain)
            }
        }
        .swipeActions(edge: .leading, allowsFullSwipe: true) {
            Button {
                Task { @MainActor in
                    await homeStore.togglePinSession(shell, profile: profile)
                }
            } label: {
                Label(shell.pinned ? "Unpin" : "Pin", systemImage: shell.pinned ? "pin.slash" : "pin")
            }
            .tint(.accentColor)
        }
        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
            if shell.isLive {
                Button(role: .destructive) {
                    sessionPendingStop = shell
                } label: {
                    Label(shell.adopted ? "Detach" : "Stop", systemImage: shell.adopted ? "rectangle.portrait.and.arrow.right" : "stop.circle")
                }
            } else if let targetID = shell.adoptTargetID, !targetID.isEmpty {
                Button {
                    triggerShellReattach(shell)
                } label: {
                    Label("Re-attach", systemImage: "arrow.triangle.2.circlepath")
                }
                .tint(.accentColor)
            }
            Button {
                onOpenWebRoute(shell.hashRoute, .terminal)
            } label: {
                Label("Web Terminal", systemImage: "safari")
            }
            .tint(.indigo)
        }
        .contextMenu {
            if let nativeTarget {
                Button {
                    onOpenPermanentTarget(nativeTarget)
                } label: {
                    Label("Open Native Terminal", systemImage: "terminal")
                }
            }
            Button {
                onOpenWebRoute(shell.hashRoute, .terminal)
            } label: {
                Label("Open in Web Terminal", systemImage: "safari")
            }
            Button {
                onOpenInNewWindow(shell.hashRoute)
            } label: {
                Label("Open in New Window", systemImage: "rectangle.badge.plus")
            }
            if let diffReq = shell.diffViewerRequest {
                Button {
                    onOpenDiffViewer(diffReq, nativeTarget)
                } label: {
                    Label("View Diff", systemImage: "doc.text.magnifyingglass")
                }
            }
            if let fileReq = MacOpsPolicy.resolveFileBrowserRequest(for: shell) {
                Button {
                    onOpenFileBrowser(fileReq)
                } label: {
                    Label("Browse Files…", systemImage: "folder")
                }
            }
            Divider()
            Button {
                Task { @MainActor in
                    await homeStore.togglePinSession(shell, profile: profile)
                }
            } label: {
                Label(shell.pinned ? "Unpin" : "Pin", systemImage: shell.pinned ? "pin.slash" : "pin")
            }
            if shell.isLive {
                Button(role: .destructive) {
                    sessionPendingStop = shell
                } label: {
                    Label(shell.adopted ? "Detach…" : "Stop Session…", systemImage: shell.adopted ? "rectangle.portrait.and.arrow.right" : "stop.circle")
                }
            } else if let targetID = shell.adoptTargetID, !targetID.isEmpty {
                Button {
                    triggerShellReattach(shell)
                } label: {
                    Label("Re-attach", systemImage: "arrow.triangle.2.circlepath")
                }
            }
        }
        .help(MacSidebarRowFormatter.sessionTooltip(for: shell, nowMs: nowMs))
        .accessibilityIdentifier("macNativeHome.terminal.\(shell.sessionID)")
    }

    private func triggerShellReattach(_ shell: FleetSessionItem) {
        guard !appState.isLocked else { return }
        Task { @MainActor in
            let outcome = await homeStore.reattachAdoptedSession(shell, profile: profile)
            handleReattachOutcome(outcome, original: shell)
        }
    }

    private func handleReattachOutcome(_ outcome: NativeHomeStore.FleetReattachOutcome, original: FleetSessionItem) {
        switch outcome {
        case .attached(let created):
            onToast(NativeToastPayload(kind: .info, message: "Re-attached to \"\(created.title)\""))
            let target = FastPathTargetSelection.terminalSession(
                sessionID: created.id,
                hostID: original.hostID,
                title: created.title.isEmpty ? original.displayTitle : created.title,
                agentDisplayName: original.agentDisplayName,
                cwd: created.cwd.isEmpty ? (original.cwd.isEmpty ? nil : original.cwd) : created.cwd,
                isLive: true,
                adopted: created.adopted,
                skipPermissionsEnabled: created.skipPermissionsEnabled
            )
            onOpenPermanentTarget(target)
        case .missingTarget(let prompt):
            pendingRecreateShell = (original, prompt)
        case .failed(let msg):
            onToast(NativeToastPayload(kind: .info, message: msg))
        case .unauthorized, .blocked:
            break
        }
    }

    // MARK: - Notes & Document Workspaces

    private var effectiveVaults: [FleetVaultItem] {
        let offlineEnabled = appState.offlineNotesCache.isEnabled
        let cached = (offlineEnabled && !appState.isLocked)
            ? appState.offlineNotesCache.notes(forServerID: profile.id.uuidString)
            : []
        return MacNotesPolicy.effectiveVaults(
            onlineVaults: homeStore.filteredVaults,
            offlineNotes: cached,
            isOfflineCacheEnabled: offlineEnabled,
            isLocked: appState.isLocked,
            searchQuery: homeStore.searchQuery
        )
    }

    private var unsavedNoteDraftBannerSection: some View {
        let draftSummary = noteEditorStore.unsavedDraftSummary ?? "an open note"
        let hasConflict = noteEditorStore.parkedConflict != nil
        let draftVaultID = noteEditorStore.vaultID
        let draftHostID = noteEditorStore.hostID
        let draftVaultName = noteEditorStore.vaultName ?? draftVaultID ?? "Notes"
        let draftPath = noteEditorStore.notePath

        return Section {
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 6) {
                    Image(systemName: hasConflict ? "exclamationmark.triangle.fill" : "pencil.and.ellipsis.rectangle")
                        .foregroundStyle(Color(nsColor: .systemOrange))
                    VStack(alignment: .leading, spacing: 1) {
                        Text(hasConflict ? "Unsaved Note Conflict" : "Unsaved Note Draft")
                            .font(.callout.weight(.semibold))
                        Text(draftSummary)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                            .truncationMode(.middle)
                    }
                    Spacer(minLength: 4)
                }

                HStack(spacing: 6) {
                    if let draftVaultID, let draftPath {
                        Button("Resume") {
                            resumeUnsavedNoteDraft(
                                vaultID: draftVaultID,
                                hostID: draftHostID,
                                vaultName: draftVaultName,
                                notePath: draftPath
                            )
                        }
                        .buttonStyle(.borderedProminent)
                        .controlSize(.mini)
                        .accessibilityIdentifier("macNativeHome.resumeNoteDraftButton")
                    }

                    Button("Discard", role: .destructive) {
                        showingDiscardNoteDraftAlert = true
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.mini)
                    .accessibilityIdentifier("macNativeHome.discardNoteDraftButton")
                }
            }
            .padding(.vertical, 3)
        }
        .accessibilityIdentifier("macNativeHome.unsavedNoteDraftBanner")
    }

    private func resumeUnsavedNoteDraft(
        vaultID: String,
        hostID: String?,
        vaultName: String,
        notePath: String
    ) {
        guard !appState.isLocked else { return }
        if profile.kind == .hub, let hostID, hostID != homeStore.selectedHostID {
            Task { @MainActor in
                await homeStore.selectHost(hostID, profile: profile)
            }
        }
        let vaultTarget = FastPathTargetSelection.notesVault(
            vaultID: vaultID,
            hostID: hostID,
            name: vaultName,
            initialNotePath: notePath
        )
        tabStore.notesStore(for: vaultTarget.id).bumpOpenNoteRequestNonce()
        onOpenPermanentTarget(vaultTarget)
    }

    private var notesVaultsSection: some View {
        Section("Notes", isExpanded: sectionExpansion(.notes)) {
            ForEach(effectiveVaults) { vault in
                let target = FastPathTargetSelection.notesVault(
                    vaultID: vault.vaultID,
                    hostID: vault.hostID,
                    name: vault.name
                )
                NavigationLink(value: target) {
                    Label {
                        Text(vault.name)
                            .lineLimit(1)
                            .truncationMode(.tail)
                    } icon: {
                        Image(systemName: "book.closed")
                            .foregroundStyle(Color.accentColor)
                    }
                    .contentShape(Rectangle())
                }
                .simultaneousGesture(TapGesture(count: 2).onEnded {
                    onOpenPermanentTarget(target)
                })
                .contextMenu {
                    Button {
                        onOpenPermanentTarget(target)
                    } label: {
                        Label("Open Native Notes", systemImage: "book.pages")
                    }
                    Button {
                        onStartFlashcardStudy(MacFlashcardStudyRequest(
                            vaultID: vault.vaultID,
                            vaultName: vault.name,
                            hostID: vault.hostID
                        ))
                    } label: {
                        Label("Flashcard Study", systemImage: "rectangle.stack")
                    }
                    Button {
                        onOpenImportTriage(MacImportTriageRequest(
                            vaultID: vault.vaultID,
                            vaultName: vault.name,
                            hostID: vault.hostID
                        ))
                    } label: {
                        Label("Import Triage Queue", systemImage: "tray.and.arrow.down")
                    }
                    Divider()
                    Button {
                        let inkRoute = MacNotesPolicy.resolveInkBreakoutHashRoute(
                            vaultID: vault.vaultID,
                            hostID: vault.hostID
                        )
                        onOpenWebRoute(inkRoute, .notes)
                    } label: {
                        Label("Open Ink Breakout", systemImage: "pencil.and.scribble")
                    }
                    Button {
                        onOpenWebRoute(vault.hashRoute, .notes)
                    } label: {
                        Label("Open Full Web", systemImage: "safari")
                    }
                    Button {
                        onOpenInNewWindow(vault.hashRoute)
                    } label: {
                        Label("Open in New Window", systemImage: "rectangle.badge.plus")
                    }
                }
                .help(MacSidebarRowFormatter.vaultTooltip(for: vault))
                .accessibilityIdentifier("macNativeHome.vault.\(vault.vaultID)")
            }
        }
    }

    private var filteredDocWorkspaces: [NativeDocWorkspace] {
        docWorkspacesStore.filteredWorkspaces(matching: homeStore.searchQuery)
    }

    private var docWorkspaceRows: some View {
        ForEach(filteredDocWorkspaces) { ws in
            let target = FastPathTargetSelection.docWorkspace(
                workspaceID: ws.workspaceID,
                hostID: ws.hostID,
                name: ws.name
            )
            NavigationLink(value: target) {
                HStack(spacing: 6) {
                    Label {
                        Text(ws.name)
                            .lineLimit(1)
                            .truncationMode(.tail)
                    } icon: {
                        Image(systemName: "doc.text")
                            .foregroundStyle(Color.accentColor)
                    }
                    Spacer(minLength: 4)
                    if ws.autoApproveEdits {
                        quietAutoApproveShield(
                            tooltip: "Edits auto-approved",
                            accessibilityLabel: "Edits auto-approved"
                        )
                    }
                }
                .contentShape(Rectangle())
            }
            .simultaneousGesture(TapGesture(count: 2).onEnded {
                onOpenPermanentTarget(target)
            })
            .contextMenu {
                Button {
                    onOpenPermanentTarget(target)
                } label: {
                    Label("Browse Documents", systemImage: "doc.on.doc")
                }
                Button {
                    onOpenWebRoute(target.fullWebHashRoute, .fullWebView)
                } label: {
                    Label("Open Full Web", systemImage: "safari")
                }
            }
            .help(MacSidebarRowFormatter.docWorkspaceTooltip(for: ws))
            .accessibilityIdentifier("macNativeHome.docWorkspace.\(ws.workspaceID)")
        }
    }

    // MARK: - Projects Section (Preserving `MacSidebarModel` Nesting & Paging)

    private func projectsSection(_ lines: [MacSidebarProjectLine]) -> some View {
        let sessions = projectSessions
        let autoApproveMode = FleetSessionRowFormatter.autoApproveDisclosure(
            flags: sessions.map(\.skipPermissionsEnabled)
        )
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)

        return Section(isExpanded: sectionExpansion(.projects)) {
            ForEach(lines) { line in
                projectLineRow(
                    line,
                    sessions: sessions,
                    autoApproveMode: autoApproveMode,
                    nowMs: nowMs
                )
            }
        } header: {
            HStack(spacing: 6) {
                Text("Projects")
                Spacer(minLength: 4)
                if autoApproveMode == .sectionHeader {
                    quietAutoApproveShield(
                        tooltip: "Auto-approve enabled for project sessions",
                        accessibilityLabel: "Auto-approve enabled for Projects"
                    )
                }
            }
        }
    }

    @ViewBuilder
    private func projectLineRow(
        _ line: MacSidebarProjectLine,
        sessions: [FleetSessionItem],
        autoApproveMode: FleetAutoApproveDisclosure,
        nowMs: Int64
    ) -> some View {
        switch line {
        case .folder(let project, let depth, let isExpanded, let chatCount, let awaitingApproval):
            projectRow(
                project,
                sessions: sessions,
                depth: depth,
                isExpanded: isExpanded,
                chatCount: chatCount,
                awaitingApproval: awaitingApproval
            )
        case .chat(.session(let session), let depth):
            codingSessionRow(
                session,
                showAutoApproveShield: autoApproveMode == .perRow && session.skipPermissionsEnabled,
                depth: depth,
                nowMs: nowMs
            )
        case .chat(.reference(let ref), let depth):
            projectChatRow(ref, depth: depth, nowMs: nowMs)
        case .moreChats(let projectID, let hidden, let depth):
            moreRow("Show \(hidden) more", depth: depth) {
                showAllChatsProjectIDs.insert(projectID)
            }
        case .moreProjects(let hidden):
            moreRow("Show \(hidden) more project\(hidden == 1 ? "" : "s")", depth: 0) {
                showsAllProjects = true
            }
        case .otherSessionsHeader:
            Text("Other Sessions")
                .font(.caption.weight(.semibold))
                .foregroundStyle(.secondary)
                .padding(.top, 4)
        }
    }

    private func moreRow(_ title: String, depth: Int, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Label {
                Text(title)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .frame(maxWidth: .infinity, alignment: .leading)
            } icon: {
                Image(systemName: "folder")
                    .hidden()
                    .accessibilityHidden(true)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .padding(.leading, depth > 0 ? CGFloat(depth - 1) * 14 : 0)
    }

    private func projectRow(
        _ project: FleetProjectItem,
        sessions: [FleetSessionItem],
        depth: Int,
        isExpanded: Bool,
        chatCount: Int,
        awaitingApproval: Bool
    ) -> some View {
        let collapsedDot = MacSidebarTrailingDot.forCollapsedProject(
            project,
            sessions: sessions,
            isExpanded: isExpanded,
            awaitingApproval: awaitingApproval
        )

        return Button {
            if chatCount == 0 && project.worktrees.isEmpty {
                onOpenWebRoute(project.composeHashRoute, .compose)
            } else if isExpanded {
                collapsedProjectIDs.insert(project.id)
            } else {
                collapsedProjectIDs.remove(project.id)
            }
        } label: {
            HStack(spacing: 6) {
                Label {
                    Text(project.name)
                        .lineLimit(1)
                        .truncationMode(.tail)
                } icon: {
                    if depth > 0 {
                        MacWebSidebarIcon(.branch)
                            .foregroundStyle(.tint)
                    } else {
                        Image(systemName: "folder")
                            .foregroundStyle(.tint)
                    }
                }
                Spacer(minLength: 4)
                sidebarDotView(collapsedDot)
                if chatCount > 0 || !project.worktrees.isEmpty {
                    if !isExpanded {
                        Text("\(chatCount)")
                            .font(.callout.monospacedDigit())
                            .foregroundStyle(.secondary)
                    }
                    Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                }
            }
            .padding(.leading, CGFloat(depth) * 14)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .contextMenu {
            Button {
                onOpenNewSession(.codingSession, project.hostID ?? homeStore.selectedHostID, project.cwd)
            } label: {
                Label("New Coding Session…", systemImage: "plus.circle")
            }
            Button {
                onOpenWebRoute(project.composeHashRoute, .compose)
            } label: {
                Label("New Session in Full Web", systemImage: "safari")
            }
            Button {
                onOpenInNewWindow(project.composeHashRoute)
            } label: {
                Label("Open in New Window", systemImage: "rectangle.badge.plus")
            }
            if let fileReq = MacOpsPolicy.resolveFileBrowserRequest(for: project) {
                Button {
                    onOpenFileBrowser(fileReq)
                } label: {
                    Label("Browse Files…", systemImage: "folder")
                }
            }
            if let browserID = project.browserID {
                Button {
                    onOpenBrowser(NativeBrowserOpenRequest(
                        browserID: browserID,
                        hostID: project.hostID ?? homeStore.selectedHostID,
                        hostLabel: project.hostLabel ?? homeStore.selectedHostLabel,
                        label: project.name
                    ))
                } label: {
                    Label("Open Shared Browser", systemImage: "globe")
                }
            }
            if project.isGitRepo {
                Button {
                    onOpenWorktreeManager(project.hostID ?? homeStore.selectedHostID)
                } label: {
                    Label("Git Worktrees…", systemImage: "arrow.triangle.branch")
                }
            }
        }
        .help(MacSidebarRowFormatter.projectTooltip(for: project))
        .accessibilityIdentifier("macNativeHome.project.\(project.name)")
    }

    @ViewBuilder
    private func projectChatRow(_ ref: FleetProjectChatRef, depth: Int, nowMs: Int64) -> some View {
        let dot = MacSidebarTrailingDot.forProjectChat(ref)
        let selectedTarget: FastPathTargetSelection? = ref.nativeChatTarget
            ?? (router.shouldUseNativeTerminal ? ref.nativeTerminalTarget : nil)
        let isSelected = selectedTarget != nil && (tabStore.activeTarget ?? router.selectedTarget) == selectedTarget
        let rowA11yLabel = MacSidebarRowFormatter.projectChatAccessibilityLabel(for: ref, dot: dot)

        let content = HStack(spacing: 6) {
            if ref.isTerminal {
                Label {
                    Text(ref.title)
                        .lineLimit(1)
                        .truncationMode(.tail)
                } icon: {
                    Image(systemName: "terminal")
                        .foregroundStyle(.tint)
                }
            } else if depth > 0 {
                // Omit the bubble icon on coding chat rows (PA-438) while keeping the
                // title aligned under its project or worktree title.
                Label {
                    Text(ref.title)
                        .lineLimit(1)
                        .truncationMode(.tail)
                } icon: {
                    Image(systemName: "folder")
                        .hidden()
                        .accessibilityHidden(true)
                }
            } else {
                Text(ref.title)
                    .lineLimit(1)
                    .truncationMode(.tail)
            }
            Spacer(minLength: 4)
            if ref.pinned {
                quietPinIcon
            }
            sidebarDotView(dot, isSelected: isSelected)
        }
        .padding(.leading, ref.isTerminal ? CGFloat(depth) * 14 : (depth > 0 ? CGFloat(depth - 1) * 14 : 0))
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
        .accessibilityLabel(rowA11yLabel)

        if let target = ref.nativeChatTarget {
            NavigationLink(value: target) {
                content
            }
            .simultaneousGesture(TapGesture(count: 2).onEnded {
                onOpenPermanentTarget(target)
            })
            .contextMenu {
                Button {
                    onOpenPermanentTarget(target)
                } label: {
                    Label("Open Native Chat", systemImage: "bubble.left.and.bubble.right")
                }
                Button {
                    onOpenWebRoute(ref.hashRoute, .fullWebView)
                } label: {
                    Label("Open Full Web", systemImage: "safari")
                }
                Button {
                    onOpenInNewWindow(ref.hashRoute)
                } label: {
                    Label("Open in New Window", systemImage: "rectangle.badge.plus")
                }
                if let diffReq = target.diffViewerRequest {
                    Button {
                        onOpenDiffViewer(diffReq, target)
                    } label: {
                        Label("View Diff", systemImage: "doc.text.magnifyingglass")
                    }
                }
            }
            .help(MacSidebarRowFormatter.projectChatTooltip(for: ref, nowMs: nowMs))
        } else if router.shouldUseNativeTerminal, let termTarget = ref.nativeTerminalTarget {
            NavigationLink(value: termTarget) {
                content
            }
            .simultaneousGesture(TapGesture(count: 2).onEnded {
                onOpenPermanentTarget(termTarget)
            })
            .contextMenu {
                Button {
                    onOpenPermanentTarget(termTarget)
                } label: {
                    Label("Open Native Terminal", systemImage: "terminal")
                }
                Button {
                    onOpenWebRoute(ref.hashRoute, .terminal)
                } label: {
                    Label("Open in Web Terminal", systemImage: "safari")
                }
                Button {
                    onOpenInNewWindow(ref.hashRoute)
                } label: {
                    Label("Open in New Window", systemImage: "rectangle.badge.plus")
                }
            }
            .help(MacSidebarRowFormatter.projectChatTooltip(for: ref, nowMs: nowMs))
        } else {
            Button {
                onOpenWebRoute(ref.hashRoute, .terminal)
            } label: {
                content
            }
            .buttonStyle(.plain)
            .contextMenu {
                if let termTarget = ref.nativeTerminalTarget {
                    Button {
                        onOpenPermanentTarget(termTarget)
                    } label: {
                        Label("Open Native Terminal", systemImage: "terminal")
                    }
                }
                Button {
                    onOpenWebRoute(ref.hashRoute, .terminal)
                } label: {
                    Label("Open Full Web", systemImage: "safari")
                }
                Button {
                    onOpenInNewWindow(ref.hashRoute)
                } label: {
                    Label("Open in New Window", systemImage: "rectangle.badge.plus")
                }
            }
            .help(MacSidebarRowFormatter.projectChatTooltip(for: ref, nowMs: nowMs))
        }
    }

    // MARK: - Detail Column (Quiet Session Tab Strip at 2+ Tabs, PA-437)

    @ViewBuilder
    private var detailColumn: some View {
        VStack(spacing: 0) {
            if tabStore.state.shouldShowTabBar && !appState.isLocked {
                MacSessionTabBarView(
                    appState: appState,
                    tabStore: tabStore,
                    homeStore: homeStore,
                    noteEditorStore: noteEditorStore,
                    onSelectTab: onSelectTab,
                    onPinPreviewTab: onPinPreviewTab,
                    onRequestCloseTab: onRequestCloseTab,
                    onRequestCloseOtherTabs: onRequestCloseOtherTabs,
                    onRequestMoveTabToNewWindow: onRequestMoveTabToNewWindow,
                    onMoveTab: onMoveTab
                )
            }

            if let activeTab = tabStore.activeTab, !appState.isLocked {
                activeTabDetailView(for: activeTab)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                emptyDetailView
            }
        }
    }

    @ViewBuilder
    private func activeTabDetailView(for activeTab: MacSessionTab) -> some View {
        let target = activeTab.target
        let tabID = activeTab.id
        let savedScroll = tabStore.scrollState(for: tabID)
        switch target {
        case .plannerChat, .codingSession, .conversation:
            MacAppNativeChatHostView(
                appState: appState,
                chatStore: tabStore.chatStore(for: tabID),
                usageStore: usageStore,
                profile: profile,
                target: target,
                isManagedByTabPool: true,
                initialScrollState: savedScroll,
                onScrollStateChanged: { nextScroll in
                    tabStore.updateScrollState(nextScroll, for: tabID)
                },
                onDraftDidBecomeNonEmpty: {
                    onPinPreviewTab(tabID)
                },
                onOpenFullWebView: { hashRoute in
                    onOpenWebRoute(hashRoute, .fullWebView)
                },
                onOpenBrowser: { browserReq in
                    onOpenBrowser(browserReq)
                },
                onRequestStopSession: onRequestStopSession,
                onOpenInspectorInfo: onOpenInspectorInfo,
                onOpenChangedFileInInspector: onOpenChangedFileInInspector,
                onOpenArtifacts: onOpenArtifacts,
                onRequestNewSession: { hostID, cwd in
                    onOpenNewSession(.codingSession, hostID ?? homeStore.selectedHostID, cwd)
                },
                onSessionResumed: onSessionResumed,
                onToast: onToast,
                onApprovalResolved: { approvalID in
                    notifyApprovalResolved(approvalID)
                    Task { @MainActor in
                        await homeStore.refresh(for: profile)
                    }
                },
                onTurnCompleted: onTurnCompleted
            )
            .id(tabID)

        case .terminalSession(
            let sessionID,
            let hostID,
            let title,
            let agentDisplayName,
            let cwd,
            let isLive,
            let adopted,
            let skipPermissionsEnabled
        ):
            let matchingFleetShell = homeStore.sessions.first {
                $0.sessionID == sessionID && $0.hostID == hostID
            }
            MacNativeTerminalView(
                appState: appState,
                terminalStore: tabStore.terminalStore(for: tabID),
                macroStore: .shared,
                profile: profile,
                sessionID: sessionID,
                hostID: hostID,
                initialTitle: title,
                agentDisplayName: agentDisplayName,
                cwd: cwd,
                isLive: isLive,
                adopted: adopted,
                adoptTargetID: matchingFleetShell?.adoptTargetID,
                adoptSessionName: matchingFleetShell?.adoptSessionName,
                skipPermissionsEnabled: skipPermissionsEnabled,
                bridgeController: bridgeController,
                isManagedByTabPool: true,
                initialScrollState: savedScroll,
                onScrollStateChanged: { nextScroll in
                    tabStore.updateScrollState(nextScroll, for: tabID)
                },
                onTitleChanged: { updatedTitle in
                    tabStore.updateTitleOverride(updatedTitle, for: tabID)
                },
                onUserInteracted: {
                    onPinPreviewTab(tabID)
                },
                onOpenWebFallback: { hashRoute in
                    onOpenWebRoute(hashRoute, .terminal)
                },
                onSessionReattached: { created in
                    Task { @MainActor in
                        await homeStore.refresh(for: profile)
                    }
                    let newTarget = FastPathTargetSelection.terminalSession(
                        sessionID: created.id,
                        hostID: hostID,
                        title: created.title.isEmpty ? title : created.title,
                        agentDisplayName: agentDisplayName,
                        cwd: created.cwd.isEmpty ? cwd : created.cwd,
                        isLive: true,
                        adopted: created.adopted,
                        skipPermissionsEnabled: created.skipPermissions
                    )
                    onOpenPermanentTarget(newTarget)
                },
                onToast: onToast
            )
            .id(tabID)

        case .notesVault(let vaultID, let hostID, let name, let initialNotePath):
            MacNotesBrowserView(
                appState: appState,
                notesStore: tabStore.notesStore(for: tabID),
                editorStore: noteEditorStore,
                annotationsStore: tabStore.annotationsStore(for: tabID),
                bridgeController: bridgeController,
                profile: profile,
                vaultID: vaultID,
                vaultName: name,
                hostID: hostID,
                initialNotePath: initialNotePath,
                isPresentedAsSheet: false,
                isManagedByTabPool: true,
                initialScrollState: savedScroll,
                onScrollStateChanged: { nextScroll in
                    tabStore.updateScrollState(nextScroll, for: tabID)
                },
                onActiveNotePathChanged: { updatedPath in
                    tabStore.updateActiveNotePath(updatedPath, for: tabID)
                },
                onShowsSidebarChanged: { shown in
                    tabStore.updateNotesSidebarVisible(shown, for: tabID)
                },
                onOpenFullWebView: { hashRoute in
                    onOpenWebRoute(hashRoute, .notes)
                },
                onOpenInNewWindow: onOpenInNewWindow,
                onAskVaultAI: onAskVaultAI,
                onShareRouteQR: onShareRouteQR,
                onResumeUnsavedDraft: { draftVaultID, draftHostID, draftVaultName, draftNotePath in
                    resumeUnsavedNoteDraft(
                        vaultID: draftVaultID,
                        hostID: draftHostID,
                        vaultName: draftVaultName,
                        notePath: draftNotePath
                    )
                },
                onStartFlashcardStudy: onStartFlashcardStudy,
                onOpenImportTriage: onOpenImportTriage,
                onOpenOfflineReader: onOpenOfflineReader
            )
            .id(tabID)

        case .docWorkspace(let workspaceID, let hostID, let name):
            MacDocWorkspacesView(
                appState: appState,
                docsStore: tabStore.docWorkspacesStore(for: tabID),
                profile: profile,
                workspaceID: workspaceID,
                workspaceName: name,
                hostID: hostID,
                isPresentedAsSheet: false,
                bridgeController: bridgeController,
                onOpenWebHome: {
                    onOpenWebRoute(target.fullWebHashRoute, .fullWebView)
                }
            )
            .id(tabID)
        }
    }

    private var emptyDetailView: some View {
        let summary = topSummary
        let approvalCount = homeStore.pendingApprovals.filter { $0.browserID == nil }.count

        return VStack(spacing: 14) {
            Image(systemName: "bolt.horizontal.circle")
                .font(.largeTitle)
                .foregroundStyle(Color.accentColor)

            VStack(spacing: 4) {
                Text(profile.name)
                    .font(.title3.weight(.semibold))
                Text(
                    approvalCount > 0
                        ? "\(approvalCount) pending approval\(approvalCount == 1 ? "" : "s") · \(summary.activityRunningCount) running"
                        : "\(homeStore.sessions.count) session\(homeStore.sessions.count == 1 ? "" : "s") · \(homeStore.plannerChats.count) Pocket Agent chat\(homeStore.plannerChats.count == 1 ? "" : "s")"
                )
                .font(.callout)
                .foregroundStyle(approvalCount > 0 ? Color(nsColor: .systemOrange) : .secondary)
            }

            Text("Select a Pocket Agent chat, coding session, PTY terminal, or Notes vault from the sidebar.")
                .font(.callout)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
                .frame(maxWidth: 380)

            HStack(spacing: 10) {
                Button {
                    onOpenNewSession(.codingSession, homeStore.selectedHostID, nil)
                } label: {
                    Label("New Session", systemImage: "plus")
                }
                .buttonStyle(.borderedProminent)
                .disabled(appState.isLocked)

                Button {
                    router.openMissionControl()
                } label: {
                    Label("Activity", systemImage: "rectangle.split.3x1")
                }
                .buttonStyle(.bordered)
                .disabled(appState.isLocked)

                Button {
                    onOpenAttentionInbox(nil)
                } label: {
                    Label("Inbox", systemImage: "tray")
                }
                .buttonStyle(.bordered)
                .disabled(appState.isLocked)
            }
        }
        .padding(32)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Color(nsColor: .textBackgroundColor))
    }

    // MARK: - Quiet Indicators (Single Trailing Dot, Quiet Auto-Approve Shield, Pin)

    private var quietPinIcon: some View {
        Image(systemName: "pin.fill")
            .font(.caption2)
            .foregroundStyle(.secondary)
            .accessibilityLabel("Pinned")
    }

    private func quietAutoApproveShield(
        tooltip: String = "Auto-approve enabled",
        accessibilityLabel: String = "Auto-approve enabled"
    ) -> some View {
        Image(systemName: "bolt.shield")
            .font(.caption)
            .foregroundStyle(.secondary)
            .help(tooltip)
            .accessibilityLabel(accessibilityLabel)
    }

    @ViewBuilder
    private func sidebarDotView(_ dot: MacSidebarTrailingDot, isSelected: Bool = false) -> some View {
        NativeChatStatusDot(
            state: dot,
            size: 8,
            isOnSelectedAccentRow: isSelected
        )
    }
}

// MARK: - Web-Matched Sidebar Template Icons (PA-438)

/// Renders the web app's `branch` and `agent-generic` (Pocket Agent) icons from
/// `apps/web/src/components/Icon.tsx` as resolution-independent template `NSImage`s
/// so they follow accent color, selection emphasis, light/dark mode, and macOS's
/// Sidebar icon size setting identically to SF Symbols.
private struct MacWebSidebarIcon: View {
    enum Kind {
        case branch
        case pocketAgent
    }

    let kind: Kind

    init(_ kind: Kind) {
        self.kind = kind
    }

    var body: some View {
        Image(systemName: "folder")
            .hidden()
            .accessibilityHidden(true)
            .overlay {
                Image(nsImage: MacWebSidebarIconRenderer.templateImage(for: kind))
                    .renderingMode(.template)
                    .resizable()
                    .interpolation(.high)
                    .aspectRatio(1, contentMode: .fit)
            }
    }
}

@MainActor
private enum MacWebSidebarIconRenderer {
    static let branch: NSImage = makeBranchTemplateImage()
    static let pocketAgent: NSImage = makePocketAgentTemplateImage()

    static func templateImage(for kind: MacWebSidebarIcon.Kind) -> NSImage {
        switch kind {
        case .branch: return branch
        case .pocketAgent: return pocketAgent
        }
    }

    /// Exact 24 px grid `branch` path from `apps/web/src/components/Icon.tsx`
    /// (`strokeWidth: 1.7`, round caps and joins).
    private static func makeBranchTemplateImage() -> NSImage {
        let image = NSImage(size: NSSize(width: 24, height: 24), flipped: true) { rect in
            guard rect.width > 0, rect.height > 0,
                  let cgContext = NSGraphicsContext.current?.cgContext else {
                return false
            }
            cgContext.saveGState()
            defer { cgContext.restoreGState() }
            cgContext.translateBy(x: rect.minX, y: rect.minY)
            cgContext.scaleBy(x: rect.width / 24.0, y: rect.height / 24.0)

            NSColor.black.setStroke()

            let stroke = NSBezierPath()
            stroke.lineWidth = 1.7
            stroke.lineCapStyle = .round
            stroke.lineJoinStyle = .round
            stroke.appendOval(in: NSRect(x: 7.0 - 2.2, y: 6.0 - 2.2, width: 4.4, height: 4.4))
            stroke.appendOval(in: NSRect(x: 7.0 - 2.2, y: 18.0 - 2.2, width: 4.4, height: 4.4))
            stroke.appendOval(in: NSRect(x: 17.0 - 2.2, y: 9.0 - 2.2, width: 4.4, height: 4.4))
            stroke.move(to: NSPoint(x: 7.0, y: 8.2))
            stroke.line(to: NSPoint(x: 7.0, y: 15.8))
            stroke.move(to: NSPoint(x: 17.0, y: 11.2))
            stroke.curve(
                to: NSPoint(x: 12.0, y: 15.8),
                controlPoint1: NSPoint(x: 17.0, y: 14.2),
                controlPoint2: NSPoint(x: 14.6, y: 15.5)
            )
            stroke.stroke()
            return true
        }
        image.isTemplate = true
        return image
    }

    /// Exact 24 px grid `agent-generic` (Pocket Agent robot face) path from
    /// `apps/web/src/components/Icon.tsx` (`strokeWidth: 1.7`, round caps and joins).
    private static func makePocketAgentTemplateImage() -> NSImage {
        let image = NSImage(size: NSSize(width: 24, height: 24), flipped: true) { rect in
            guard rect.width > 0, rect.height > 0,
                  let cgContext = NSGraphicsContext.current?.cgContext else {
                return false
            }
            cgContext.saveGState()
            defer { cgContext.restoreGState() }
            cgContext.translateBy(x: rect.minX, y: rect.minY)
            cgContext.scaleBy(x: rect.width / 24.0, y: rect.height / 24.0)

            NSColor.black.setStroke()
            NSColor.black.setFill()

            let stroke = NSBezierPath()
            stroke.lineWidth = 1.7
            stroke.lineCapStyle = .round
            stroke.lineJoinStyle = .round
            stroke.appendRoundedRect(
                NSRect(x: 5.0, y: 6.0, width: 14.0, height: 12.0),
                xRadius: 3.0,
                yRadius: 3.0
            )
            stroke.move(to: NSPoint(x: 12.0, y: 3.0))
            stroke.line(to: NSPoint(x: 12.0, y: 6.0))
            stroke.stroke()

            let fills = NSBezierPath()
            fills.appendOval(in: NSRect(x: 9.5 - 1.2, y: 12.0 - 1.2, width: 2.4, height: 2.4))
            fills.appendOval(in: NSRect(x: 14.5 - 1.2, y: 12.0 - 1.2, width: 2.4, height: 2.4))
            fills.appendOval(in: NSRect(x: 12.0 - 0.9, y: 2.4 - 0.9, width: 1.8, height: 1.8))
            fills.fill()
            return true
        }
        image.isTemplate = true
        return image
    }
}

/// Extracted `ViewModifier` hosting `MacNativeHomeView`'s active-window polling and
/// foreground/window-activation silent refresh subscriptions so `body` stays fast for
/// the Swift 6 Release type-checker (PA-462).
private struct MacHomeAutoRefreshLifecycleModifier: ViewModifier {
    let taskID: String
    let isEligible: Bool
    let fleetSyncTick: UInt64
    let isOnline: Bool
    let isAppActive: Bool
    let attachedWindow: @MainActor () -> NSWindow?
    let onRunPolling: @MainActor () async -> Void
    let onStopPolling: @MainActor () -> Void
    let onForegroundSilentRefresh: @MainActor (Bool) -> Void
    let onMiniaturizedChanged: @MainActor (Bool) -> Void

    func body(content: Content) -> some View {
        content
            .task(id: taskID) {
                await onRunPolling()
            }
            .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in
                onForegroundSilentRefresh(false)
            }
            .onReceive(NotificationCenter.default.publisher(for: NSApplication.didResignActiveNotification)) { _ in
                onStopPolling()
            }
            .onReceive(NotificationCenter.default.publisher(for: NSWindow.didBecomeKeyNotification)) { note in
                guard let win = note.object as? NSWindow,
                      win === attachedWindow() else { return }
                onForegroundSilentRefresh(false)
            }
            .onReceive(NotificationCenter.default.publisher(for: NSWindow.didMiniaturizeNotification)) { note in
                guard let win = note.object as? NSWindow,
                      win === attachedWindow() else { return }
                onMiniaturizedChanged(true)
            }
            .onReceive(NotificationCenter.default.publisher(for: NSWindow.didDeminiaturizeNotification)) { note in
                guard let win = note.object as? NSWindow,
                      win === attachedWindow() else { return }
                onMiniaturizedChanged(false)
                if isAppActive {
                    onForegroundSilentRefresh(true)
                }
            }
            .onChange(of: fleetSyncTick) { _, _ in
                if isEligible {
                    onForegroundSilentRefresh(false)
                }
            }
            .onChange(of: isOnline) { _, online in
                if !online {
                    onStopPolling()
                }
            }
    }
}
#endif
