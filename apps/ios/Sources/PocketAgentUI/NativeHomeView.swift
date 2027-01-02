#if canImport(UIKit)
import PocketAgentCore
import SwiftUI
import UIKit

/// Pure SwiftUI `NavigationSplitView` Home / Fleet & Sessions browser (PA-361, PA-449).
///
/// Renders immediately on cold launch (zero WebView wait) with a persistent sidebar
/// on compact/narrow iPad and native push stack on iPhone. Tapping structured coding
/// sessions, saved conversations, or Pocket Agent chats opens `IOSSharedChatHostView`
/// (`MacNativeChatView`) inline; tapping PTY terminals, Notes vaults, or "Full Web"
/// transitions into native Terminal/Notes or the silently pre-warmed `WKWebView`.
public struct NativeHomeView: View {
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    @Environment(\.scenePhase) private var scenePhase

    @ObservedObject public var profileStore: ServerStore
    @ObservedObject public var appLock: AppLockManager
    @ObservedObject public var router: FastPathRouter
    @ObservedObject public var homeStore: NativeHomeStore
    @ObservedObject public var chatStore: NativeChatStore
    @ObservedObject public var notesStore: NativeNotesBrowserStore
    @ObservedObject public var noteEditorStore: NativeNoteEditorStore
    @ObservedObject public var annotationsStore: NativeAnnotationsStore
    @ObservedObject public var pendingPdfInkStore: NativePendingPdfInkSessionStore
    @ObservedObject public var docWorkspacesStore: NativeDocWorkspacesStore
    @ObservedObject public var terminalStore: NativeTerminalStore
    @ObservedObject public var pairedTerminalStore: NativeTerminalStore
    @ObservedObject public var inspectorStore: WorkspaceInspectorStore
    @ObservedObject public var inspectorDiffStore: NativeDiffViewerStore
    @ObservedObject public var inspectorFileBrowserStore: NativeFileBrowserStore
    @ObservedObject public var missionControlStore: NativeMissionControlStore
    @ObservedObject public var usageStore: NativeUsageStore
    @ObservedObject public var macroStore: TerminalMacroStore
    @ObservedObject private var offlineNotesStore = OfflineNotesStore.shared
    @ObservedObject private var networkObserver = NetworkPathObserver.shared

    public let profile: ServerProfile
    public let launcherService: NativeSessionLauncherService
    public let isMultiWindowSupported: Bool
    public let isManagedByTabPool: Bool
    public let scrollMemory: NativeChatScrollMemory
    public let shouldKeepChatStreamOnDisappear: ((String) -> Bool)?
    public let shouldKeepTerminalConnectionOnDisappear: ((String) -> Bool)?
    public let onDraftDidBecomeNonEmpty: ((String) -> Void)?
    public let onSessionResumed: ((String, FastPathTargetSelection, String, [String]) -> Void)?
    public let onOpenWebRoute: (String, WebViewHandoffReason) -> Void
    public let onOpenInNewWindow: (String) -> Void
    public let onOpenDiffViewer: (DiffViewerOpenRequest) -> Void
    public let onOpenFileBrowser: (FileBrowserOpenRequest) -> Void
    public let onOpenBrowser: (NativeBrowserOpenRequest) -> Void
    public let onAskAgentFromInspector: (DiffViewerAskAgentPayload) -> DiffViewerAskAgentDeliveryOutcome
    public let onOpenWorktreeManager: (String?, String?) -> Void
    public let onOpenOpsConsole: (NativeOpsConsoleTab, String?) -> Void
    public let onOpenNewSession: (NativeSessionLaunchKind, String?, String?) -> Void
    public let onOpenUsageDetail: () -> Void
    public let onOpenMacroEditor: () -> Void
    public let onSummarizeTerminalLog: ((String) -> Void)?
    public let onShowToast: (NativeToastPayload) -> Void
    public let onOpenServerSwitcher: () -> Void
    public let onOpenQuickCapture: (String?) -> Void
    public let onOpenAttentionInbox: () -> Void
    public let onOpenCommandPalette: () -> Void
    public let onOpenGlobalSearch: (String?) -> Void
    public let onOpenVoiceMode: () -> Void
    public let onOpenMeetingRecorder: ((String?) -> Void)?
    public let onStartFlashcardStudy: (String, String, String?, String?) -> Void
    public let onOpenImportTriage: (String, String, String?) -> Void
    public let onAskVaultAI: (String, String, String?) -> Void
    public let onShareRouteQR: ((RouteHandoffQRPayload, String, HostColorBadgeInfo?) -> Void)?

    @State private var columnVisibility: NavigationSplitViewVisibility = .all
    @State private var sessionPendingStop: FleetSessionItem?
    @State private var pendingRecreateShell: (item: FleetSessionItem, prompt: AdoptedTmuxRecreatePrompt)?
    @State private var expandedProjectIDs: Set<String> = []
    @State private var expandedApprovalIDs: Set<String> = []
    @State private var isScheduledChatsExpanded = false
    @State private var showingDiscardNoteDraftAlert = false
    @State private var isSchedulingRateLimitContinue = false
    @State private var rateLimitScheduledSuccess = false
    @State private var isCancellingWakeTimer = false
    @State private var isUpdatingDocWorkspace = false

    public init(
        profileStore: ServerStore,
        appLock: AppLockManager,
        router: FastPathRouter,
        homeStore: NativeHomeStore,
        chatStore: NativeChatStore,
        notesStore: NativeNotesBrowserStore,
        noteEditorStore: NativeNoteEditorStore,
        annotationsStore: NativeAnnotationsStore,
        pendingPdfInkStore: NativePendingPdfInkSessionStore = NativePendingPdfInkSessionStore(),
        docWorkspacesStore: NativeDocWorkspacesStore,
        terminalStore: NativeTerminalStore,
        pairedTerminalStore: NativeTerminalStore,
        inspectorStore: WorkspaceInspectorStore,
        inspectorDiffStore: NativeDiffViewerStore,
        inspectorFileBrowserStore: NativeFileBrowserStore,
        missionControlStore: NativeMissionControlStore,
        usageStore: NativeUsageStore,
        macroStore: TerminalMacroStore = .shared,
        profile: ServerProfile,
        launcherService: NativeSessionLauncherService,
        isMultiWindowSupported: Bool,
        isManagedByTabPool: Bool = false,
        scrollMemory: NativeChatScrollMemory = NativeChatScrollMemory(),
        shouldKeepChatStreamOnDisappear: ((String) -> Bool)? = nil,
        shouldKeepTerminalConnectionOnDisappear: ((String) -> Bool)? = nil,
        onDraftDidBecomeNonEmpty: ((String) -> Void)? = nil,
        onSessionResumed: ((String, FastPathTargetSelection, String, [String]) -> Void)? = nil,
        onOpenWebRoute: @escaping (String, WebViewHandoffReason) -> Void,
        onOpenInNewWindow: @escaping (String) -> Void,
        onOpenDiffViewer: @escaping (DiffViewerOpenRequest) -> Void,
        onOpenFileBrowser: @escaping (FileBrowserOpenRequest) -> Void = { _ in },
        onOpenBrowser: @escaping (NativeBrowserOpenRequest) -> Void = { _ in },
        onAskAgentFromInspector: @escaping (DiffViewerAskAgentPayload) -> DiffViewerAskAgentDeliveryOutcome = { _ in .unavailable("Composer unavailable.") },
        onOpenWorktreeManager: @escaping (String?, String?) -> Void = { _, _ in },
        onOpenOpsConsole: @escaping (NativeOpsConsoleTab, String?) -> Void = { _, _ in },
        onOpenNewSession: @escaping (NativeSessionLaunchKind, String?, String?) -> Void = { _, _, _ in },
        onOpenUsageDetail: @escaping () -> Void = {},
        onOpenMacroEditor: @escaping () -> Void = {},
        onSummarizeTerminalLog: ((String) -> Void)? = nil,
        onShowToast: @escaping (NativeToastPayload) -> Void = { _ in },
        onOpenServerSwitcher: @escaping () -> Void,
        onOpenQuickCapture: @escaping (String?) -> Void,
        onOpenAttentionInbox: @escaping () -> Void,
        onOpenCommandPalette: @escaping () -> Void,
        onOpenGlobalSearch: @escaping (String?) -> Void = { _ in },
        onOpenVoiceMode: @escaping () -> Void,
        onOpenMeetingRecorder: ((String?) -> Void)? = nil,
        onStartFlashcardStudy: @escaping (String, String, String?, String?) -> Void = { _, _, _, _ in },
        onOpenImportTriage: @escaping (String, String, String?) -> Void = { _, _, _ in },
        onAskVaultAI: @escaping (String, String, String?) -> Void = { _, _, _ in },
        onShareRouteQR: ((RouteHandoffQRPayload, String, HostColorBadgeInfo?) -> Void)? = nil
    ) {
        self.profileStore = profileStore
        self.appLock = appLock
        self.router = router
        self.homeStore = homeStore
        self.chatStore = chatStore
        self.notesStore = notesStore
        self.noteEditorStore = noteEditorStore
        self.annotationsStore = annotationsStore
        self.pendingPdfInkStore = pendingPdfInkStore
        self.docWorkspacesStore = docWorkspacesStore
        self.terminalStore = terminalStore
        self.pairedTerminalStore = pairedTerminalStore
        self.inspectorStore = inspectorStore
        self.inspectorDiffStore = inspectorDiffStore
        self.inspectorFileBrowserStore = inspectorFileBrowserStore
        self.missionControlStore = missionControlStore
        self.usageStore = usageStore
        self.macroStore = macroStore
        self.profile = profile
        self.launcherService = launcherService
        self.isMultiWindowSupported = isMultiWindowSupported
        self.isManagedByTabPool = isManagedByTabPool
        self.scrollMemory = scrollMemory
        self.shouldKeepChatStreamOnDisappear = shouldKeepChatStreamOnDisappear
        self.shouldKeepTerminalConnectionOnDisappear = shouldKeepTerminalConnectionOnDisappear
        self.onDraftDidBecomeNonEmpty = onDraftDidBecomeNonEmpty
        self.onSessionResumed = onSessionResumed
        self.onOpenWebRoute = onOpenWebRoute
        self.onOpenInNewWindow = onOpenInNewWindow
        self.onOpenDiffViewer = onOpenDiffViewer
        self.onOpenFileBrowser = onOpenFileBrowser
        self.onOpenBrowser = onOpenBrowser
        self.onAskAgentFromInspector = onAskAgentFromInspector
        self.onOpenWorktreeManager = onOpenWorktreeManager
        self.onOpenOpsConsole = onOpenOpsConsole
        self.onOpenNewSession = onOpenNewSession
        self.onOpenUsageDetail = onOpenUsageDetail
        self.onOpenMacroEditor = onOpenMacroEditor
        self.onSummarizeTerminalLog = onSummarizeTerminalLog
        self.onShowToast = onShowToast
        self.onOpenServerSwitcher = onOpenServerSwitcher
        self.onOpenQuickCapture = onOpenQuickCapture
        self.onOpenAttentionInbox = onOpenAttentionInbox
        self.onOpenCommandPalette = onOpenCommandPalette
        self.onOpenGlobalSearch = onOpenGlobalSearch
        self.onOpenVoiceMode = onOpenVoiceMode
        self.onOpenMeetingRecorder = onOpenMeetingRecorder
        self.onStartFlashcardStudy = onStartFlashcardStudy
        self.onOpenImportTriage = onOpenImportTriage
        self.onAskVaultAI = onAskVaultAI
        self.onShareRouteQR = onShareRouteQR
    }

    private var selectionBinding: Binding<FastPathTargetSelection?> {
        Binding(
            get: { appLock.isLocked ? nil : router.selectedTarget },
            set: { newValue in
                router.selectNativeTarget(newValue)
            }
        )
    }

    private var isHomeListVisible: Bool {
        !router.isShowingMissionControl
            && (horizontalSizeClass != .compact || router.selectedTarget == nil)
    }

    private var isHomePollingEligible: Bool {
        scenePhase == .active
            && !appLock.isLocked
            && AppLockPolicy.allowsFastPathNetworkActivity(isLocked: appLock.isLocked)
            && networkObserver.isOnline
            && isHomeListVisible
            && !homeStore.requiresWebLogin
    }

    private var homePollingTaskID: String {
        "\(profile.id.uuidString):\(profile.urlString):\(isHomePollingEligible)"
    }

    private func refreshHomeManually() async {
        guard !appLock.isLocked else { return }
        await homeStore.refresh(for: profile)
        await usageStore.refresh(for: profile, knownHosts: homeStore.hosts, silent: true)
        await docWorkspacesStore.refreshWorkspaces(
            profile: profile,
            hostID: profile.kind == .hub ? homeStore.selectedHostID : nil,
            hostLabel: homeStore.selectedHostLabel
        )
    }

    public var body: some View {
        Group {
            if router.isShowingMissionControl
                && AppLockPolicy.allowsMissionControlPresentation(isLocked: appLock.isLocked) {
                NativeMissionControlView(
                    missionStore: missionControlStore,
                    appLock: appLock,
                    profile: profile,
                    knownHosts: homeStore.hosts,
                    useNativeTerminal: router.shouldUseNativeTerminal,
                    onBackToHome: {
                        router.closeMissionControl()
                    },
                    onOpenNativeTarget: { target in
                        router.selectNativeTarget(target)
                    },
                    onOpenWebRoute: onOpenWebRoute,
                    onOpenDiffViewer: onOpenDiffViewer,
                    onOpenBrowser: onOpenBrowser,
                    onOpenNewSession: { kind, hostID in
                        onOpenNewSession(kind, hostID ?? homeStore.selectedHostID, nil)
                    }
                )
            } else {
                NavigationSplitView(columnVisibility: $columnVisibility) {
                    sidebarList
                } detail: {
                    detailColumn
                }
                .navigationSplitViewStyle(.balanced)
                .accessibilityIdentifier("nativeHome.splitView")
            }
        }
        .tint(PocketTheme.accent)
        .preferredColorScheme(.light)
        .confirmationDialog(
            sessionPendingStop?.adopted == true
                ? "Detach from tmux session \"\(sessionPendingStop?.displayTitle ?? "")\"?"
                : "Stop session \"\(sessionPendingStop?.displayTitle ?? "")\"?",
            isPresented: Binding(
                get: { sessionPendingStop != nil && !appLock.isLocked },
                set: { if !$0 { sessionPendingStop = nil } }
            ),
            titleVisibility: .visible
        ) {
            if let target = sessionPendingStop {
                Button(target.adopted ? "Detach" : "Stop Session", role: .destructive) {
                    sessionPendingStop = nil
                    HapticsManager.shared.trigger(.warning, isLocked: appLock.isLocked)
                    Task {
                        _ = await homeStore.stopSession(target, profile: profile)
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
                get: { pendingRecreateShell != nil && !appLock.isLocked },
                set: { if !$0 { pendingRecreateShell = nil } }
            )
        ) {
            if let pending = pendingRecreateShell {
                Button("Recreate & Attach") {
                    pendingRecreateShell = nil
                    HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                    Task {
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
        .alert(
            "Discard Unsaved Note Draft?",
            isPresented: Binding(
                get: { showingDiscardNoteDraftAlert && !appLock.isLocked },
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
            let existing = noteEditorStore.unsavedDraftSummary ?? "your open note"
            Text("Discard unsaved edits in \"\(existing)\"?")
        }
        .task(id: "\(profile.id.uuidString):\(profile.urlString):\(appLock.isLocked)") {
            guard AppLockPolicy.allowsFastPathPresentation(isLocked: appLock.isLocked) else {
                homeStore.clearAll()
                usageStore.clearAll()
                docWorkspacesStore.clearAll()
                return
            }
            await refreshHomeManually()
        }
        .task(id: homePollingTaskID) {
            guard isHomePollingEligible else {
                homeStore.stopPolling()
                return
            }
            await homeStore.runPolling(
                interval: NativeHomeAutoRefreshPolicy.mobilePollIntervalSeconds,
                profileProvider: { profile },
                isOnlineProvider: { networkObserver.isOnline },
                onPollCycleCompleted: { cycle in
                    guard cycle % NativeHomeAutoRefreshPolicy.mobileUsageRefreshEveryNPolls == 0,
                          AppLockPolicy.allowsUsageNetworkActivity(isLocked: appLock.isLocked) else {
                        return
                    }
                    await usageStore.refresh(
                        for: profile,
                        knownHosts: homeStore.hosts,
                        silent: true
                    )
                }
            )
        }
        .onChange(of: scenePhase) { _, newPhase in
            if newPhase == .active {
                guard !appLock.isLocked,
                      AppLockPolicy.allowsFastPathNetworkActivity(isLocked: appLock.isLocked),
                      networkObserver.isOnline,
                      isHomeListVisible,
                      !homeStore.requiresWebLogin else {
                    return
                }
                Task {
                    _ = await homeStore.refreshIfStale(
                        for: profile,
                        minAge: NativeHomeAutoRefreshPolicy.foregroundResumeCooldownSeconds
                    )
                }
            } else {
                homeStore.stopPolling()
            }
        }
        .onChange(of: networkObserver.isOnline) { _, online in
            if !online {
                homeStore.stopPolling()
            }
        }
        .onChange(of: profile.kind) { _, newKind in
            guard !appLock.isLocked, newKind == .hub else { return }
            Task {
                if homeStore.hosts.isEmpty && !homeStore.isLoading {
                    await homeStore.refresh(for: profile)
                }
                await usageStore.refresh(for: profile, knownHosts: homeStore.hosts, silent: true)
                await docWorkspacesStore.refreshWorkspaces(
                    profile: profile,
                    hostID: homeStore.selectedHostID,
                    hostLabel: homeStore.selectedHostLabel
                )
            }
        }
        .onChange(of: homeStore.selectedHostID) { _, newHostID in
            noteEditorStore.handleHostChanged(newHostID)
            guard !appLock.isLocked, profile.kind == .hub else { return }
            Task {
                await usageStore.refresh(for: profile, knownHosts: homeStore.hosts, silent: true)
                await docWorkspacesStore.refreshWorkspaces(
                    profile: profile,
                    hostID: newHostID,
                    hostLabel: homeStore.selectedHostLabel
                )
            }
        }
        .onChange(of: appLock.isLocked) { _, locked in
            if locked {
                homeStore.stopPolling()
                sessionPendingStop = nil
                showingDiscardNoteDraftAlert = false
                expandedApprovalIDs.removeAll()
                isSchedulingRateLimitContinue = false
                rateLimitScheduledSuccess = false
                isCancellingWakeTimer = false
                isUpdatingDocWorkspace = false
                usageStore.clearAll()
                docWorkspacesStore.clearAll()
            }
        }
        .onChange(of: router.selectedTarget?.id) { oldID, newID in
            rateLimitScheduledSuccess = false
            // Single-column phone detail-chat return: silently refresh if stale > 5 s
            // so session status dots reflect finished turns immediately (PA-462).
            if horizontalSizeClass == .compact,
               oldID != nil,
               newID == nil,
               scenePhase == .active,
               !appLock.isLocked,
               AppLockPolicy.allowsFastPathNetworkActivity(isLocked: appLock.isLocked),
               networkObserver.isOnline,
               !homeStore.requiresWebLogin {
                Task {
                    _ = await homeStore.refreshIfStale(
                        for: profile,
                        minAge: NativeHomeAutoRefreshPolicy.detailReturnStaleThresholdSeconds
                    )
                }
            }
        }
        .onDisappear {
            homeStore.stopPolling()
        }
    }

    // MARK: - Sidebar

    private var sidebarList: some View {
        List(selection: selectionBinding) {
            if let headerBadge = HostColorTagResolver.resolveBadge(
                for: profile,
                hostID: homeStore.selectedHostID,
                hostLabel: homeStore.selectedHostLabel
            ) {
                Section {
                    HStack(spacing: 8) {
                        HostColorBadgePill(badge: headerBadge, compact: true)
                            .fixedSize(horizontal: true, vertical: false)
                            .accessibilityIdentifier("nativeHome.headerColorBadge")
                        Spacer(minLength: 4)
                        Text(profile.origin?.host ?? profile.urlString)
                            .font(.caption2.monospaced())
                            .foregroundStyle(PocketTheme.textDim)
                            .lineLimit(1)
                            .truncationMode(.middle)
                    }
                    .listRowInsets(EdgeInsets(top: 2, leading: 2, bottom: 2, trailing: 2))
                    .listRowBackground(Color.clear)
                }
            }

            if !appLock.isLocked {
                summaryHeaderSection
            }

            if !appLock.isLocked && noteEditorStore.hasUnsavedChanges {
                unsavedNoteDraftBannerSection
            }

            if !appLock.isLocked && !homeStore.searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                Section {
                    Button {
                        HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                        onOpenGlobalSearch(homeStore.searchQuery)
                    } label: {
                        HStack(spacing: 10) {
                            Image(systemName: "doc.text.magnifyingglass")
                                .foregroundStyle(PocketTheme.accent)
                            VStack(alignment: .leading, spacing: 2) {
                                Text("Search all transcripts & notes")
                                    .font(.subheadline.weight(.semibold))
                                    .foregroundStyle(PocketTheme.text)
                                Text("Full-text search for \"\(homeStore.searchQuery.trimmingCharacters(in: .whitespacesAndNewlines))\"")
                                    .font(.caption)
                                    .foregroundStyle(PocketTheme.textDim)
                                    .lineLimit(1)
                            }
                            Spacer()
                            Image(systemName: "chevron.right")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(PocketTheme.textDim)
                        }
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("nativeHome.searchAllBannerButton")
                }
            }

            if let error = homeStore.errorMessage, !homeStore.requiresWebLogin {
                Section {
                    HStack(spacing: 10) {
                        Image(systemName: "exclamationmark.triangle.fill")
                            .foregroundStyle(PocketTheme.warn)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(error)
                                .font(.footnote)
                                .foregroundStyle(PocketTheme.text)
                            Button("Open Full Web View") {
                                onOpenWebRoute(
                                    FastPathRouteBuilder.homeHash(hostID: homeStore.selectedHostID),
                                    .fullWebView
                                )
                            }
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(PocketTheme.accent)
                        }
                    }
                    .padding(.vertical, 4)
                }
                .accessibilityIdentifier("nativeHome.errorBanner")
            }

            if !homeStore.filteredPendingApprovals.isEmpty {
                pendingApprovalsSection
            }

            if profile.kind == .hub && !homeStore.hosts.isEmpty {
                hostsSection
            }

            if !homeStore.filteredSessions.isEmpty || !homeStore.filteredShells.isEmpty {
                codingSessionsSection
            }

            if !homeStore.filteredPlannerChats.isEmpty {
                pocketAgentsSection
            }

            if !effectiveVaults.isEmpty {
                notesVaultsSection
            }

            if !filteredDocWorkspaces.isEmpty {
                docWorkspacesSection
            }

            if !homeStore.filteredBrowsers.isEmpty {
                sharedBrowsersSection
            }

            if !homeStore.filteredProjects.isEmpty {
                projectsSection
            }

            if homeStore.hasLoadedOnce && homeStore.isEffectivelyEmpty && filteredDocWorkspaces.isEmpty && homeStore.errorMessage == nil {
                Section {
                    emptyStateCard
                }
                .listRowBackground(Color.clear)
            } else if !homeStore.hasLoadedOnce && homeStore.isLoading {
                Section {
                    HStack(spacing: 10) {
                        ProgressView()
                        Text("Loading fleet & sessions…")
                            .font(.subheadline)
                            .foregroundStyle(PocketTheme.textDim)
                    }
                    .frame(maxWidth: .infinity, alignment: .center)
                    .padding(.vertical, 28)
                }
                .listRowBackground(Color.clear)
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .background(PocketTheme.elevated)
        .refreshable {
            guard !appLock.isLocked else { return }
            HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
            await homeStore.refresh(for: profile)
            await usageStore.refresh(for: profile, knownHosts: homeStore.hosts, silent: true)
            await docWorkspacesStore.refreshWorkspaces(
                profile: profile,
                hostID: profile.kind == .hub ? homeStore.selectedHostID : nil,
                hostLabel: homeStore.selectedHostLabel
            )
        }
        .searchable(
            text: $homeStore.searchQuery,
            placement: .navigationBarDrawer(displayMode: .automatic),
            prompt: "Search hosts, agents, chats, projects"
        )
        .navigationTitle(profile.name)
        .navigationBarTitleDisplayMode(.large)
        .safeAreaInset(edge: .bottom) {
            if !appLock.isLocked {
                fastPathBottomDockBar
            }
        }
        .toolbar {
            ToolbarItemGroup(placement: .topBarLeading) {
                Button {
                    HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                    onOpenServerSwitcher()
                } label: {
                    Image(systemName: "ellipsis.circle")
                        .font(.body.weight(.semibold))
                }
                .accessibilityLabel("Server Switcher and Settings")
                .accessibilityIdentifier("nativeHome.switcherButton")

                Button {
                    HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                    Task {
                        await refreshHomeManually()
                    }
                } label: {
                    Image(systemName: "arrow.clockwise")
                }
                .disabled(appLock.isLocked || homeStore.isLoading)
                .accessibilityLabel("Refresh")
                .accessibilityIdentifier("nativeHome.refreshButton")
            }

            ToolbarItemGroup(placement: .topBarTrailing) {
                Menu {
                    Button {
                        HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                        onOpenNewSession(.codingSession, homeStore.selectedHostID, nil)
                    } label: {
                        Label("New Session", systemImage: "terminal")
                    }
                    .accessibilityIdentifier("nativeHome.newSessionButton")

                    Button {
                        HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                        onOpenNewSession(.pocketAgent, homeStore.selectedHostID, nil)
                    } label: {
                        Label("New Chat", systemImage: "sparkles")
                    }
                    .accessibilityIdentifier("nativeHome.newChatButton")

                    Divider()

                    Button {
                        HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                        onOpenQuickCapture(homeStore.selectedHostID)
                    } label: {
                        Label("Quick Capture", systemImage: "square.and.pencil")
                    }
                    .accessibilityIdentifier("nativeHome.quickCaptureMenuItem")
                } label: {
                    Image(systemName: "plus.circle.fill")
                        .foregroundStyle(PocketTheme.accent)
                }
                .accessibilityLabel("New Session or Chat")
                .accessibilityIdentifier("nativeHome.newMenu")

                Button {
                    HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                    onOpenAttentionInbox()
                } label: {
                    Image(systemName: homeStore.pendingApprovals.isEmpty ? "tray" : "tray.full.fill")
                        .foregroundStyle(homeStore.pendingApprovals.isEmpty ? PocketTheme.accent : PocketTheme.warn)
                }
                .accessibilityLabel("Attention Inbox")
                .accessibilityIdentifier("nativeHome.inboxButton")

                Button {
                    HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                    onOpenWebRoute(
                        FastPathRouteBuilder.homeHash(hostID: homeStore.selectedHostID),
                        .fullWebView
                    )
                } label: {
                    Label("Full Web", systemImage: "safari")
                        .labelStyle(.iconOnly)
                }
                .accessibilityLabel("Open Full Web View")
                .accessibilityIdentifier("nativeHome.fullWebButton")

                Button {
                    HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                    onOpenGlobalSearch(homeStore.searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : homeStore.searchQuery)
                } label: {
                    Image(systemName: "magnifyingglass")
                }
                .accessibilityLabel("Global Search Transcripts and Notes")
                .accessibilityIdentifier("nativeHome.globalSearchButton")

                Button {
                    HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                    onOpenOpsConsole(.cron, homeStore.selectedHostID)
                } label: {
                    Image(systemName: "clock.badge.checkmark")
                }
                .accessibilityLabel("Cron, Webhooks and CI Ops Console")
                .accessibilityIdentifier("nativeHome.opsConsoleButton")
            }
        }
        .accessibilityIdentifier("nativeHome.list")
    }

    // MARK: - Header Summary (Mission Control & 120 Hz Usage Rings)

    private var summaryHeaderSection: some View {
        let usageProviders = usageStore.renderableProviders(
            forHostID: profile.kind == .hub ? homeStore.selectedHostID : nil
        )
        let runningSessionsCount = homeStore.sessions.filter { $0.isLive && $0.isBusy }.count
            + homeStore.plannerChats.filter(\.isBusy).count
        let approvalCount = homeStore.pendingApprovals.count

        return Section {
            VStack(spacing: 8) {
                Button {
                    HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                    router.openMissionControl()
                } label: {
                    HStack(spacing: 10) {
                        Image(systemName: "rectangle.3.group.fill")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(.white)
                            .frame(width: 30, height: 30)
                            .background(PocketTheme.accent, in: RoundedRectangle(cornerRadius: 8, style: .continuous))

                        VStack(alignment: .leading, spacing: 2) {
                            Text("Agent Mission Control")
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(PocketTheme.text)
                            Text(
                                approvalCount > 0
                                    ? "\(approvalCount) need you · \(runningSessionsCount) running"
                                    : (runningSessionsCount > 0 ? "\(runningSessionsCount) running · Kanban board" : "Kanban board for live agents")
                            )
                            .font(.caption2)
                            .foregroundStyle(approvalCount > 0 ? PocketTheme.warn : PocketTheme.textDim)
                        }

                        Spacer(minLength: 4)

                        if approvalCount > 0 {
                            Text("\(approvalCount)")
                                .font(.caption2.weight(.bold).monospacedDigit())
                                .foregroundStyle(.white)
                                .padding(.horizontal, 7)
                                .padding(.vertical, 2)
                                .background(PocketTheme.warn, in: Capsule())
                        }
                        Image(systemName: "chevron.right")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(PocketTheme.textDim)
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 10)
                    .background(PocketTheme.background, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 12, style: .continuous)
                            .stroke(approvalCount > 0 ? PocketTheme.warn.opacity(0.45) : PocketTheme.border, lineWidth: 1)
                    )
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("nativeHome.missionControlCard")

                if AppLockPolicy.allowsUsagePresentation(isLocked: appLock.isLocked),
                   !usageProviders.isEmpty {
                    NativeUsageSummaryCard(
                        providers: usageProviders,
                        hostLabel: profile.kind == .hub ? homeStore.selectedHostLabel : nil,
                        isLoading: usageStore.isLoading,
                        onTapExpand: {
                            HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                            onOpenUsageDetail()
                        }
                    )
                }
            }
            .listRowInsets(EdgeInsets(top: 4, leading: 0, bottom: 4, trailing: 0))
            .listRowBackground(Color.clear)
        }
    }

    // MARK: - Sections

    private var pendingApprovalsSection: some View {
        Section {
            ForEach(homeStore.filteredPendingApprovals) { item in
                approvalRow(item)
            }
        } header: {
            Label("Pending Approvals (\(homeStore.filteredPendingApprovals.count))", systemImage: "exclamationmark.shield.fill")
                .foregroundStyle(PocketTheme.warn)
                .accessibilityIdentifier("nativeHome.section.approvals")
        }
    }

    private func approvalRow(_ item: FleetPendingApprovalItem) -> some View {
        let isBusy = homeStore.inFlightActionIDs.contains(item.id)
        let isExpanded = expandedApprovalIDs.contains(item.id)
        return VStack(alignment: .leading, spacing: 8) {
            Button {
                HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                router.selectNativeTarget(item.nativeChatTarget)
            } label: {
                HStack(spacing: 10) {
                    NativeChatStatusDot(state: .approval, size: 9)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(item.title)
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(PocketTheme.text)
                            .lineLimit(1)
                        HStack(spacing: 6) {
                            Text(item.subtitle)
                                .font(.caption)
                                .foregroundStyle(PocketTheme.textDim)
                            if let badge = HostColorTagResolver.resolveBadge(
                                for: profile,
                                hostID: item.hostID,
                                hostLabel: item.hostLabel
                            ) {
                                HostColorBadgePill(badge: badge, compact: true)
                            } else if let host = item.hostLabel {
                                Text("· \(host)")
                                    .font(.caption)
                                    .foregroundStyle(PocketTheme.textDim)
                            }
                            if let toolName = item.toolName, !toolName.isEmpty {
                                Text(toolName)
                                    .font(.caption2.monospaced())
                                    .foregroundStyle(PocketTheme.text)
                                    .padding(.horizontal, 5)
                                    .padding(.vertical, 1)
                                    .background(PocketTheme.elevated, in: RoundedRectangle(cornerRadius: 4, style: .continuous))
                            }
                        }
                    }
                    Spacer()
                    Image(systemName: "chevron.right")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(PocketTheme.textDim)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if let preview = item.inputPreview, !preview.isEmpty {
                let needsToggle = preview.count > 140 || preview.contains("\n")
                VStack(alignment: .leading, spacing: 4) {
                    if isExpanded || !needsToggle {
                        ScrollView(.vertical) {
                            Text(preview)
                                .font(.caption2.monospaced())
                                .foregroundStyle(PocketTheme.text)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .textSelection(.enabled)
                        }
                        .frame(maxHeight: needsToggle ? 180 : 96)
                        .padding(6)
                        .background(PocketTheme.elevated, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                    } else {
                        Text(preview)
                            .font(.caption2.monospaced())
                            .foregroundStyle(PocketTheme.text)
                            .lineLimit(3)
                            .padding(6)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(PocketTheme.elevated, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                    }

                    if needsToggle {
                        Button {
                            withAnimation(.easeInOut(duration: 0.16)) {
                                if isExpanded {
                                    expandedApprovalIDs.remove(item.id)
                                } else {
                                    expandedApprovalIDs.insert(item.id)
                                }
                            }
                        } label: {
                            HStack(spacing: 4) {
                                Image(systemName: isExpanded ? "chevron.up" : "chevron.down")
                                    .font(.caption2.weight(.semibold))
                                Text(isExpanded ? "Hide full command" : "Show full command")
                                    .font(.caption2.weight(.semibold))
                            }
                            .foregroundStyle(PocketTheme.accent)
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("nativeHome.approval.toggleFull.\(item.sessionID)")
                    }
                }
            } else if item.isPreviewLoaded {
                Text("No tool arguments")
                    .font(.caption2.monospaced())
                    .foregroundStyle(PocketTheme.textDim)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 4)
                    .background(PocketTheme.elevated, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
            }

            if item.isInputTruncated {
                Text("Command truncated (>16 KB) — inspect in Full View before allowing.")
                    .font(.caption2)
                    .foregroundStyle(PocketTheme.warn)
                    .accessibilityIdentifier("nativeHome.approval.truncatedNotice.\(item.sessionID)")
            } else if !item.isPreviewLoaded && item.canDecideDirectly && !item.hasQuestions {
                Text("Open chat or Full View to inspect command before allowing.")
                    .font(.caption2)
                    .foregroundStyle(PocketTheme.textDim)
                    .accessibilityIdentifier("nativeHome.approval.unloadedNotice.\(item.sessionID)")
            }

            if let browserReq = item.browserHelpOpenRequest {
                VStack(alignment: .leading, spacing: 6) {
                    if let reason = item.browserHelpReason, !reason.isEmpty {
                        Text(reason)
                            .font(.caption)
                            .foregroundStyle(PocketTheme.textDim)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    HStack(spacing: 8) {
                        Button {
                            guard AppLockPolicy.allowsNativeBrowserPresentation(isLocked: appLock.isLocked) else { return }
                            HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                            onOpenBrowser(browserReq)
                        } label: {
                            Label("Take Over Browser", systemImage: "hand.tap.fill")
                                .font(.caption.weight(.bold))
                                .foregroundStyle(.white)
                                .padding(.horizontal, 12)
                                .padding(.vertical, 6)
                                .background(PocketTheme.accent, in: Capsule())
                        }
                        .buttonStyle(.plain)
                        .disabled(appLock.isLocked)
                        .accessibilityIdentifier("nativeHome.approval.takeOverBrowser.\(item.sessionID)")

                        Button {
                            onOpenWebRoute(browserReq.fullWebHashRoute, .fullWebView)
                        } label: {
                            Label("Full Web View", systemImage: "safari")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(PocketTheme.accent)
                                .padding(.horizontal, 10)
                                .padding(.vertical, 6)
                                .background(PocketTheme.elevated, in: Capsule())
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("nativeHome.approval.browserFullWeb.\(item.sessionID)")
                    }
                }
            } else {
            HStack(spacing: 8) {
                if !item.canDecideDirectly || item.hasQuestions {
                    Button {
                        onOpenWebRoute(item.route, .fullWebView)
                    } label: {
                        Label("Review in Full View", systemImage: "arrow.up.right.square")
                            .font(.caption.weight(.semibold))
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .accessibilityIdentifier("nativeHome.approval.openFullView.\(item.sessionID)")
                } else if !item.allowsInlineApproval {
                    // Input not loaded or truncated beyond 16 KB: strictly disable Allow
                    // and offer only Deny + Full View so no command is approved unseen.
                    Button(role: .destructive) {
                        HapticsManager.shared.trigger(.warning, isLocked: appLock.isLocked)
                        Task {
                            _ = await homeStore.resolveApproval(
                                itemID: item.id,
                                allow: false,
                                explicitUserAction: true,
                                profile: profile
                            )
                        }
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "xmark")
                                .font(.caption2.weight(.bold))
                            Text("Deny")
                                .font(.caption.weight(.semibold))
                        }
                        .foregroundStyle(PocketTheme.danger)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 6)
                        .background(PocketTheme.danger.opacity(0.14), in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .disabled(isBusy || appLock.isLocked)
                    .accessibilityIdentifier("nativeHome.approval.deny.\(item.sessionID)")

                    Button {
                        onOpenWebRoute(item.route, .fullWebView)
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "arrow.up.right.square")
                                .font(.caption2.weight(.bold))
                            Text("Full View")
                                .font(.caption.weight(.semibold))
                        }
                        .foregroundStyle(.white)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 6)
                        .background(PocketTheme.accent, in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("nativeHome.approval.openFullView.\(item.sessionID)")
                } else {
                    Button {
                        HapticsManager.shared.trigger(.success, isLocked: appLock.isLocked)
                        Task {
                            let outcome = await homeStore.resolveApproval(
                                itemID: item.id,
                                allow: true,
                                explicitUserAction: true,
                                profile: profile
                            )
                            if case .requiresInApp(let route) = outcome {
                                onOpenWebRoute(route, .fullWebView)
                            }
                        }
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "checkmark")
                                .font(.caption2.weight(.bold))
                            Text("Allow")
                                .font(.caption.weight(.semibold))
                        }
                        .foregroundStyle(.white)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 6)
                        .background(PocketTheme.ok, in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .disabled(isBusy || appLock.isLocked)
                    .accessibilityIdentifier("nativeHome.approval.allow.\(item.sessionID)")

                    Button(role: .destructive) {
                        HapticsManager.shared.trigger(.warning, isLocked: appLock.isLocked)
                        Task {
                            _ = await homeStore.resolveApproval(
                                itemID: item.id,
                                allow: false,
                                explicitUserAction: true,
                                profile: profile
                            )
                        }
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "xmark")
                                .font(.caption2.weight(.bold))
                            Text("Deny")
                                .font(.caption.weight(.semibold))
                        }
                        .foregroundStyle(PocketTheme.danger)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 6)
                        .background(PocketTheme.danger.opacity(0.14), in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .disabled(isBusy || appLock.isLocked)
                    .accessibilityIdentifier("nativeHome.approval.deny.\(item.sessionID)")
                }
                Spacer()
                if isBusy {
                    ProgressView().controlSize(.small)
                }
            }
            }
        }
        .padding(.vertical, 4)
    }

    private var sharedBrowsersSection: some View {
        Section {
            ForEach(homeStore.filteredBrowsers) { browser in
                Button {
                    guard AppLockPolicy.allowsNativeBrowserPresentation(isLocked: appLock.isLocked) else { return }
                    HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                    onOpenBrowser(browser.openRequest)
                } label: {
                    HStack(spacing: 10) {
                        Image(systemName: "globe")
                            .font(.subheadline)
                            .foregroundStyle(browser.pendingHelp > 0 ? PocketTheme.warn : PocketTheme.ok)
                            .frame(width: 20)
                        VStack(alignment: .leading, spacing: 2) {
                            HStack(spacing: 6) {
                                Text(browser.label)
                                    .font(.subheadline.weight(.medium))
                                    .foregroundStyle(PocketTheme.text)
                                    .lineLimit(1)
                                if browser.pendingHelp > 0 {
                                    Text("Needs Help")
                                        .font(.caption2.weight(.bold))
                                        .foregroundStyle(.white)
                                        .padding(.horizontal, 6)
                                        .padding(.vertical, 2)
                                        .background(PocketTheme.warn, in: Capsule())
                                }
                            }
                            Text("\(browser.state.displayLabel) · Shared Chromium")
                                .font(.caption)
                                .foregroundStyle(PocketTheme.textDim)
                        }
                        Spacer(minLength: 4)
                        Image(systemName: "chevron.right")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(PocketTheme.textDim)
                    }
                    .padding(.vertical, 2)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .contextMenu {
                    Button {
                        onOpenBrowser(browser.openRequest)
                    } label: {
                        Label("Open Native Browser", systemImage: "hand.tap.fill")
                    }
                    Button {
                        onOpenWebRoute(browser.openRequest.fullWebHashRoute, .fullWebView)
                    } label: {
                        Label("Open Full Web View", systemImage: "safari")
                    }
                }
                .accessibilityIdentifier("nativeHome.browser.\(browser.id)")
            }
        } header: {
            Text("Shared Browsers")
                .accessibilityIdentifier("nativeHome.section.browsers")
        }
    }

    private var hostsSection: some View {
        let allHosts = homeStore.hosts
        let activeHost = allHosts.first(where: { $0.id == homeStore.selectedHostID })
            ?? allHosts.first(where: \.isDefault)
            ?? allHosts.first
        let otherApprovals = allHosts
            .filter { $0.id != activeHost?.id }
            .reduce(0) { $0 + max(0, $1.pendingApprovalsCount) }

        return Section {
            Menu {
                ForEach(allHosts) { host in
                    let isSelected = host.id == activeHost?.id
                    Button {
                        guard host.enabled else { return }
                        HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                        Task {
                            await homeStore.selectHost(host.id, profile: profile)
                        }
                    } label: {
                        Label(
                            FleetSessionRowFormatter.hostMenuLabel(for: host),
                            systemImage: isSelected ? "checkmark" : (host.online ? "circle.fill" : "circle")
                        )
                    }
                    .disabled(!host.enabled)
                    .accessibilityIdentifier("nativeHome.host.\(host.id)")
                }
                if let activeHost {
                    Divider()
                    Menu {
                        Button {
                            profileStore.setHostColorTag(nil, forHostID: activeHost.id, onServerID: profile.id)
                        } label: {
                            Label(
                                "None",
                                systemImage: profile.hostColorTags[activeHost.id] == nil ? "checkmark" : "nosign"
                            )
                        }
                        ForEach(HostColorTag.allCases) { tag in
                            Button {
                                profileStore.setHostColorTag(tag, forHostID: activeHost.id, onServerID: profile.id)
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
            } label: {
                HStack(spacing: 8) {
                    Circle()
                        .fill((activeHost?.online ?? false) ? PocketTheme.ok : PocketTheme.borderStrong)
                        .frame(width: 8, height: 8)
                    Text(activeHost?.label ?? "Select Host")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(PocketTheme.text)
                        .lineLimit(1)
                    if let activeHost, let hostTag = profile.hostColorTags[activeHost.id] {
                        HostColorBadgePill(
                            tag: hostTag,
                            label: hostTag.displayName,
                            compact: true
                        )
                    }
                    if let activeHost, activeHost.runningCount > 0 {
                        Text("· \(activeHost.runningCount) running")
                            .font(.caption)
                            .foregroundStyle(PocketTheme.textDim)
                            .lineLimit(1)
                    } else if let activeHost, !activeHost.online {
                        Text("· Offline")
                            .font(.caption)
                            .foregroundStyle(PocketTheme.textDim)
                            .lineLimit(1)
                    }
                    Spacer(minLength: 4)
                    if otherApprovals > 0 {
                        Text("\(otherApprovals)")
                            .font(.caption2.weight(.bold).monospacedDigit())
                            .foregroundStyle(.white)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 1.5)
                            .background(PocketTheme.warn, in: Capsule())
                    }
                    Image(systemName: "chevron.up.chevron.down")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(PocketTheme.textDim)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 9)
                .background(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .fill(PocketTheme.elevated)
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .strokeBorder(PocketTheme.border, lineWidth: 1)
                )
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .menuIndicator(.hidden)
            .listRowInsets(EdgeInsets(top: 4, leading: 10, bottom: 4, trailing: 10))
            .listRowBackground(Color.clear)
            .accessibilityIdentifier("nativeHome.hostSwitcher")
        }
    }

    private var autoApproveHeaderBadge: some View {
        HStack(spacing: 3) {
            Image(systemName: "bolt.shield.fill")
                .font(.system(size: 9))
            Text("Auto-approve")
                .font(.caption2.weight(.semibold))
        }
        .foregroundStyle(PocketTheme.warn)
        .padding(.horizontal, 6)
        .padding(.vertical, 1.5)
        .background(PocketTheme.warn.opacity(0.12), in: Capsule())
        .textCase(nil)
    }

    private var codingSessionsSection: some View {
        let allRawPaths = (homeStore.sessions + homeStore.shells).map { $0.cwd.isEmpty ? $0.workspaceLabel : $0.cwd }
        let shortPaths = FleetSessionRowFormatter.shortWorkspaceLabels(for: allRawPaths)
        let autoApproveMode = FleetSessionRowFormatter.autoApproveDisclosure(
            flags: homeStore.sessions.map(\.skipPermissionsEnabled)
        )
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)

        return Section {
            ForEach(homeStore.filteredSessions) { session in
                let rawPath = session.cwd.isEmpty ? session.workspaceLabel : session.cwd
                codingSessionRow(
                    session,
                    shortWorkspace: shortPaths[rawPath] ?? FleetSessionRowFormatter.shortWorkspaceName(rawPath),
                    showAutoApproveShield: autoApproveMode == .perRow && session.skipPermissionsEnabled,
                    nowMs: nowMs
                )
            }
            ForEach(homeStore.filteredShells) { shell in
                let rawPath = shell.cwd.isEmpty ? shell.workspaceLabel : shell.cwd
                terminalShellRow(
                    shell,
                    shortWorkspace: shortPaths[rawPath] ?? FleetSessionRowFormatter.shortWorkspaceName(rawPath),
                    nowMs: nowMs
                )
            }
        } header: {
            HStack(spacing: 6) {
                Text("Coding Agents")
                Spacer(minLength: 4)
                if autoApproveMode == .sectionHeader {
                    autoApproveHeaderBadge
                }
            }
            .accessibilityIdentifier("nativeHome.section.sessions")
        }
    }

    @ViewBuilder
    private func codingSessionRow(
        _ session: FleetSessionItem,
        shortWorkspace: String,
        showAutoApproveShield: Bool,
        nowMs: Int64
    ) -> some View {
        let isSelected = session.nativeChatTarget != nil && router.selectedTarget == session.nativeChatTarget
        let primaryColor: Color = isSelected ? .white : PocketTheme.text
        let secondaryColor: Color = isSelected ? .white.opacity(0.82) : PocketTheme.textDim
        let pinColor: Color = isSelected ? .white : PocketTheme.accent
        let relativeTime = FleetSessionRowFormatter.compactRelativeTime(fromMs: session.updatedAtMs, nowMs: nowMs)
        let subtitle = FleetSessionRowFormatter.sessionSubtitle(
            shortWorkspace: shortWorkspace,
            agent: session.agent,
            displayName: session.agentDisplayName
        )

        let hasPendingApproval = homeStore.pendingApprovals.contains {
            $0.agentKind == .coding && $0.sessionID == session.sessionID && $0.hostID == session.hostID
        }
        let dotState = NativeChatStatusDotState.forSession(
            session,
            hasPendingApprovalOverride: hasPendingApproval
        )

        let rowBody = HStack(spacing: 10) {
            NativeChatStatusDot(
                state: dotState,
                size: 9,
                isOnSelectedAccentRow: isSelected
            )

            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 5) {
                    if session.pinned {
                        Image(systemName: "pin.fill")
                            .font(.caption2)
                            .foregroundStyle(pinColor)
                    }
                    Text(session.displayTitle)
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(primaryColor)
                        .lineLimit(1)
                        .layoutPriority(1)
                    Spacer(minLength: 4)
                    if !relativeTime.isEmpty {
                        Text(relativeTime)
                            .font(.caption2.monospacedDigit())
                            .foregroundStyle(secondaryColor)
                            .lineLimit(1)
                            .fixedSize()
                    }
                }
                HStack(spacing: 4) {
                    Text(subtitle)
                        .font(.caption)
                        .foregroundStyle(secondaryColor)
                        .lineLimit(1)
                    if showAutoApproveShield {
                        Spacer(minLength: 2)
                        Image(systemName: "bolt.shield.fill")
                            .font(.system(size: 10))
                            .foregroundStyle(isSelected ? .white : PocketTheme.warn)
                            .accessibilityLabel("Auto-approve enabled")
                    }
                }
            }
        }
        .padding(.vertical, 2)
        .contentShape(Rectangle())

        if let target = session.nativeChatTarget {
            NavigationLink(value: target) {
                rowBody
            }
            .swipeActions(edge: .leading, allowsFullSwipe: true) {
                Button {
                    HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                    Task { await homeStore.togglePinSession(session, profile: profile) }
                } label: {
                    Label(session.pinned ? "Unpin" : "Pin", systemImage: session.pinned ? "pin.slash" : "pin")
                }
                .tint(PocketTheme.accent)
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
                    onOpenWebRoute(session.hashRoute, .terminal)
                } label: {
                    Label("Terminal", systemImage: "terminal")
                }
                .tint(.indigo)
            }
            .contextMenu {
                Button {
                    router.selectNativeTarget(target)
                } label: {
                    Label("Open Native Chat", systemImage: "bubble.left.and.bubble.right")
                }
                Button {
                    onOpenWebRoute(session.hashRoute, .fullWebView)
                } label: {
                    Label("Open Full Web View", systemImage: "safari")
                }
                if isMultiWindowSupported {
                    Button {
                        onOpenInNewWindow(session.hashRoute)
                    } label: {
                        Label("Open in New iPad Window", systemImage: "rectangle.badge.plus")
                    }
                }
                if let diffReq = session.diffViewerRequest {
                    Button {
                        onOpenDiffViewer(diffReq)
                    } label: {
                        Label("View Diff", systemImage: "doc.text.magnifyingglass")
                    }
                }
                Button {
                    onOpenFileBrowser(FileBrowserOpenRequest(
                        source: .session(
                            sessionID: session.sessionID,
                            hostID: session.hostID,
                            title: session.displayTitle,
                            cwd: session.cwd.isEmpty ? nil : session.cwd,
                            transport: .structured
                        )
                    ))
                } label: {
                    Label("Browse Files", systemImage: "folder")
                }
                Divider()
                Button {
                    Task { await homeStore.togglePinSession(session, profile: profile) }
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
            .accessibilityIdentifier("nativeHome.session.\(session.sessionID)")
        } else {
            terminalShellRow(session, shortWorkspace: shortWorkspace, nowMs: nowMs)
        }
    }

    @ViewBuilder
    private func terminalShellRow(
        _ shell: FleetSessionItem,
        shortWorkspace: String,
        nowMs: Int64
    ) -> some View {
        let nativeTarget = shell.nativeTerminalTarget
        let useNative = router.shouldUseNativeTerminal && nativeTarget != nil
        let isSelected = useNative && router.selectedTarget == nativeTarget
        let primaryColor: Color = isSelected ? .white : PocketTheme.text
        let secondaryColor: Color = isSelected ? .white.opacity(0.82) : PocketTheme.textDim
        let relativeTime = FleetSessionRowFormatter.compactRelativeTime(fromMs: shell.updatedAtMs, nowMs: nowMs)

        let hasPendingApproval = homeStore.pendingApprovals.contains {
            $0.agentKind == .coding && $0.sessionID == shell.sessionID && $0.hostID == shell.hostID
        }
        let shellDot = NativeChatStatusDotState.forSession(
            shell,
            hasPendingApprovalOverride: hasPendingApproval
        )

        let rowContent = HStack(spacing: 10) {
            NativeChatStatusDot(
                state: shellDot,
                size: 9,
                isOnSelectedAccentRow: isSelected
            )
            Image(systemName: "terminal.fill")
                .font(.subheadline)
                .foregroundStyle(isSelected ? .white : PocketTheme.textDim)
                .frame(width: 18)

            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 5) {
                    if shell.pinned {
                        Image(systemName: "pin.fill")
                            .font(.caption2)
                            .foregroundStyle(isSelected ? .white : PocketTheme.accent)
                    }
                    Text(shell.displayTitle)
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(primaryColor)
                        .lineLimit(1)
                        .layoutPriority(1)
                    Spacer(minLength: 4)
                    if !relativeTime.isEmpty {
                        Text(relativeTime)
                            .font(.caption2.monospacedDigit())
                            .foregroundStyle(secondaryColor)
                            .lineLimit(1)
                            .fixedSize()
                    }
                }
                HStack(spacing: 4) {
                    Text(
                        shortWorkspace.isEmpty
                            ? (useNative ? "Native Terminal" : "Terminal (WebView)")
                            : "\(shortWorkspace) · \(useNative ? "Native PTY" : "Terminal")"
                    )
                    .font(.caption)
                    .foregroundStyle(secondaryColor)
                    .lineLimit(1)
                    if !useNative {
                        Spacer(minLength: 2)
                        Image(systemName: "arrow.up.right.square")
                            .font(.caption)
                            .foregroundStyle(secondaryColor)
                    }
                }
            }
        }
        .padding(.vertical, 2)
        .contentShape(Rectangle())

        Group {
            if useNative, let nativeTarget {
                NavigationLink(value: nativeTarget) {
                    rowContent
                }
            } else {
                Button {
                    HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                    onOpenWebRoute(shell.hashRoute, .terminal)
                } label: {
                    rowContent
                }
                .buttonStyle(.plain)
            }
        }
        .swipeActions(edge: .leading, allowsFullSwipe: true) {
            Button {
                HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                Task { await homeStore.togglePinSession(shell, profile: profile) }
            } label: {
                Label(shell.pinned ? "Unpin" : "Pin", systemImage: shell.pinned ? "pin.slash" : "pin")
            }
            .tint(PocketTheme.accent)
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
                .tint(PocketTheme.accent)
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
                    router.selectNativeTarget(nativeTarget)
                } label: {
                    Label("Open Native Terminal", systemImage: "terminal.fill")
                }
            }
            Button {
                onOpenWebRoute(shell.hashRoute, .terminal)
            } label: {
                Label("Open Web Terminal (xterm.js)", systemImage: "safari")
            }
            if isMultiWindowSupported {
                Button {
                    onOpenInNewWindow(shell.hashRoute)
                } label: {
                    Label("Open in New iPad Window", systemImage: "rectangle.badge.plus")
                }
            }
            if let diffReq = shell.diffViewerRequest {
                Button {
                    onOpenDiffViewer(diffReq)
                } label: {
                    Label("View Diff", systemImage: "doc.text.magnifyingglass")
                }
            }
            Button {
                onOpenFileBrowser(FileBrowserOpenRequest(
                    source: .session(
                        sessionID: shell.sessionID,
                        hostID: shell.hostID,
                        title: shell.displayTitle,
                        cwd: shell.cwd.isEmpty ? nil : shell.cwd,
                        transport: .terminal
                    )
                ))
            } label: {
                Label("Browse Files", systemImage: "folder")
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
        .accessibilityIdentifier("nativeHome.terminal.\(shell.sessionID)")
    }

    private func triggerShellReattach(_ shell: FleetSessionItem) {
        guard !appLock.isLocked else { return }
        HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
        Task {
            let outcome = await homeStore.reattachAdoptedSession(shell, profile: profile)
            handleReattachOutcome(outcome, original: shell)
        }
    }

    private func handleReattachOutcome(_ outcome: NativeHomeStore.FleetReattachOutcome, original: FleetSessionItem) {
        switch outcome {
        case .attached(let created):
            onShowToast(NativeToastPayload(kind: .info, message: "Re-attached to \"\(created.title)\""))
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
            router.selectNativeTarget(target)
        case .missingTarget(let prompt):
            pendingRecreateShell = (original, prompt)
        case .failed(let msg):
            onShowToast(NativeToastPayload(kind: .info, message: msg))
        case .unauthorized, .blocked:
            break
        }
    }

    private var pocketAgentsSection: some View {
        let partition = homeStore.partitionedPlannerChats
        let autoApproveMode = FleetSessionRowFormatter.autoApproveDisclosure(
            flags: homeStore.plannerChats.map(\.skipToolApprovalsEnabled)
        )
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)

        let pendingPlannerApprovalIDs = Set(
            homeStore.pendingApprovals
                .filter { $0.agentKind == .pocket }
                .map(\.sessionID)
        )
        let isScheduledExpanded = homeStore.isSearching || isScheduledChatsExpanded
        let scheduledDot = NativeChatStatusDotState.forCollapsedScheduledFolder(
            partition,
            isExpanded: isScheduledExpanded,
            pendingApprovalChatIDs: pendingPlannerApprovalIDs
        )

        return Section {
            ForEach(partition.regular) { chat in
                plannerChatRow(
                    chat,
                    showAutoApproveShield: autoApproveMode == .perRow && chat.skipToolApprovalsEnabled,
                    hasPendingApprovalOverride: pendingPlannerApprovalIDs.contains(chat.chatID),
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
                            hasPendingApprovalOverride: pendingPlannerApprovalIDs.contains(chat.chatID),
                            nowMs: nowMs
                        )
                    }
                } label: {
                    HStack(spacing: 8) {
                        Image(systemName: "clock.arrow.circlepath")
                            .font(.subheadline)
                            .foregroundStyle(PocketTheme.textDim)
                        Text("Scheduled")
                            .font(.subheadline.weight(.medium))
                            .foregroundStyle(PocketTheme.text)
                        Text("\(partition.scheduled.count)")
                            .font(.caption2.monospacedDigit().weight(.semibold))
                            .foregroundStyle(PocketTheme.textDim)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(PocketTheme.elevated, in: Capsule())
                        NativeChatStatusDot(state: scheduledDot, size: 8)
                        Spacer()
                    }
                }
                .accessibilityIdentifier("nativeHome.planner.scheduledFolder")
            }
        } header: {
            HStack(spacing: 6) {
                Text("Pocket Agents")
                Spacer(minLength: 4)
                if autoApproveMode == .sectionHeader {
                    autoApproveHeaderBadge
                }
            }
            .accessibilityIdentifier("nativeHome.section.pocketAgents")
        }
    }

    @ViewBuilder
    private func plannerChatRow(
        _ chat: FleetPlannerChatItem,
        showAutoApproveShield: Bool,
        hasPendingApprovalOverride: Bool = false,
        nowMs: Int64
    ) -> some View {
        let isSelected = router.selectedTarget == chat.nativeChatTarget
        let primaryColor: Color = isSelected ? .white : PocketTheme.text
        let secondaryColor: Color = isSelected ? .white.opacity(0.82) : PocketTheme.textDim
        let pinColor: Color = isSelected ? .white : PocketTheme.accent
        let relativeTime = FleetSessionRowFormatter.compactRelativeTime(fromMs: chat.lastActivityAtMs, nowMs: nowMs)
        let dotState = NativeChatStatusDotState.forPlannerChat(
            chat,
            hasPendingApprovalOverride: hasPendingApprovalOverride
        )

        NavigationLink(value: chat.nativeChatTarget) {
                    HStack(spacing: 10) {
                        NativeChatStatusDot(
                            state: dotState,
                            size: 9,
                            isOnSelectedAccentRow: isSelected
                        )
                        VStack(alignment: .leading, spacing: 3) {
                            HStack(spacing: 5) {
                                if chat.pinned {
                                    Image(systemName: "pin.fill")
                                        .font(.caption2)
                                        .foregroundStyle(pinColor)
                                }
                                Text(chat.displayTitle)
                                    .font(.subheadline.weight(.medium))
                                    .foregroundStyle(primaryColor)
                                    .lineLimit(1)
                                    .layoutPriority(1)
                                Spacer(minLength: 4)
                                if !relativeTime.isEmpty {
                                    Text(relativeTime)
                                        .font(.caption2.monospacedDigit())
                                        .foregroundStyle(secondaryColor)
                                        .lineLimit(1)
                                        .fixedSize()
                                }
                            }
                            HStack(spacing: 4) {
                                Text(chat.workspaceName)
                                    .font(.caption)
                                    .foregroundStyle(secondaryColor)
                                    .lineLimit(1)
                                if showAutoApproveShield {
                                    Spacer(minLength: 2)
                                    Image(systemName: "bolt.shield.fill")
                                        .font(.system(size: 10))
                                        .foregroundStyle(isSelected ? .white : PocketTheme.warn)
                                        .accessibilityLabel("Auto-approve enabled")
                                }
                            }
                        }
                    }
                    .padding(.vertical, 2)
                }
                .swipeActions(edge: .leading, allowsFullSwipe: true) {
                    Button {
                        HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                        Task { await homeStore.togglePinPlannerChat(chat, profile: profile) }
                    } label: {
                        Label(chat.pinned ? "Unpin" : "Pin", systemImage: chat.pinned ? "pin.slash" : "pin")
                    }
                    .tint(PocketTheme.accent)
                }
                .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                    Button {
                        onOpenWebRoute(chat.hashRoute, .fullWebView)
                    } label: {
                        Label("Full View", systemImage: "safari")
                    }
                    .tint(.indigo)
                }
                .contextMenu {
                    Button {
                        router.selectNativeTarget(chat.nativeChatTarget)
                    } label: {
                        Label("Open Native Chat", systemImage: "bubble.left.and.bubble.right")
                    }
                    Button {
                        onOpenWebRoute(chat.hashRoute, .fullWebView)
                    } label: {
                        Label("Open Full Web View", systemImage: "safari")
                    }
                    if isMultiWindowSupported {
                        Button {
                            onOpenInNewWindow(chat.hashRoute)
                        } label: {
                            Label("Open in New iPad Window", systemImage: "rectangle.badge.plus")
                        }
                    }
                    if let diffReq = chat.diffViewerRequest {
                        Button {
                            onOpenDiffViewer(diffReq)
                        } label: {
                            Label("View Artifacts", systemImage: "doc.richtext")
                        }
                    }
                    Divider()
                    Button {
                        Task { await homeStore.togglePinPlannerChat(chat, profile: profile) }
                    } label: {
                        Label(chat.pinned ? "Unpin" : "Pin", systemImage: chat.pinned ? "pin.slash" : "pin")
                    }
                }
                .accessibilityIdentifier("nativeHome.planner.\(chat.chatID)")
    }

    private var effectiveVaults: [FleetVaultItem] {
        if !homeStore.filteredVaults.isEmpty {
            return homeStore.filteredVaults
        }
        guard offlineNotesStore.isEnabled, !appLock.isLocked else { return [] }
        let q = homeStore.searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        var seen: Set<String> = []
        var offlineVaults: [FleetVaultItem] = []
        for note in offlineNotesStore.cachedNotes {
            let key = "\(note.hostId ?? "local"):\(note.vaultId)"
            guard seen.insert(key).inserted else { continue }
            let name = (note.vaultName?.isEmpty == false) ? note.vaultName! : note.vaultId
            if !q.isEmpty && !name.lowercased().contains(q) { continue }
            offlineVaults.append(FleetVaultItem(
                vaultID: note.vaultId,
                name: name,
                hostID: note.hostId,
                pinned: false
            ))
        }
        return offlineVaults
    }

    private var fastPathBottomDockBar: some View {
        let isNotesActive = router.selectedTarget?.isNotesVault == true
        let approvalCount = homeStore.pendingApprovals.count
        let runningCount = homeStore.sessions.filter { $0.isLive && $0.isBusy }.count
            + homeStore.plannerChats.filter(\.isBusy).count

        return HStack(spacing: 2) {
            Button {
                HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                router.closeMissionControl()
                router.selectNativeTarget(nil)
            } label: {
                HStack(spacing: 4) {
                    Image(systemName: isNotesActive ? "house" : "house.fill")
                    Text("Home")
                        .lineLimit(1)
                        .fixedSize(horizontal: true, vertical: false)
                }
                .font(.caption.weight(.semibold))
                .foregroundStyle(isNotesActive ? PocketTheme.textDim : PocketTheme.accent)
                .padding(.horizontal, 10)
                .padding(.vertical, 8)
                .background(
                    isNotesActive ? Color.clear : PocketTheme.accent.opacity(0.12),
                    in: Capsule()
                )
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("nativeHome.dock.homeButton")

            Button {
                HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                router.openMissionControl()
            } label: {
                HStack(spacing: 4) {
                    ZStack(alignment: .topTrailing) {
                        Image(systemName: "rectangle.3.group")
                        if approvalCount > 0 {
                            Circle()
                                .fill(PocketTheme.warn)
                                .frame(width: 7, height: 7)
                                .offset(x: 4, y: -3)
                        } else if runningCount > 0 {
                            Circle()
                                .fill(PocketTheme.accent)
                                .frame(width: 6, height: 6)
                                .offset(x: 4, y: -2)
                        }
                    }
                    Text("Agents")
                        .lineLimit(1)
                        .fixedSize(horizontal: true, vertical: false)
                }
                .font(.caption.weight(.semibold))
                .foregroundStyle(approvalCount > 0 ? PocketTheme.warn : PocketTheme.textDim)
                .padding(.horizontal, 10)
                .padding(.vertical, 8)
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("nativeHome.dock.agentsButton")

            if !effectiveVaults.isEmpty {
                Button {
                    guard let firstVault = effectiveVaults.first else { return }
                    HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                    router.selectNativeTarget(.notesVault(
                        vaultID: firstVault.vaultID,
                        hostID: firstVault.hostID,
                        name: firstVault.name
                    ))
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: isNotesActive ? "book.closed.fill" : "book.closed")
                        Text("Notes")
                            .lineLimit(1)
                            .fixedSize(horizontal: true, vertical: false)
                    }
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(isNotesActive ? PocketTheme.accent : PocketTheme.textDim)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 8)
                    .background(
                        isNotesActive ? PocketTheme.accent.opacity(0.12) : Color.clear,
                        in: Capsule()
                    )
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("nativeHome.dock.notesButton")

                Button {
                    guard let firstVault = effectiveVaults.first else { return }
                    HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                    onStartFlashcardStudy(firstVault.vaultID, firstVault.name, firstVault.hostID, nil)
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: "rectangle.stack.fill")
                        Text("Study")
                            .lineLimit(1)
                            .fixedSize(horizontal: true, vertical: false)
                    }
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(PocketTheme.textDim)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 8)
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("nativeHome.dock.studyButton")
            }
        }
        .padding(.horizontal, 6)
        .padding(.vertical, 4)
        .pocketGlassSurface(in: Capsule(), interactive: true, isDarkSurface: false)
        .padding(.bottom, 8)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("nativeHome.fastPathDock")
    }

    private var notesVaultsSection: some View {
        Section {
            ForEach(effectiveVaults) { vault in
                let target = FastPathTargetSelection.notesVault(
                    vaultID: vault.vaultID,
                    hostID: vault.hostID,
                    name: vault.name
                )
                let isSelected = router.selectedTarget?.id == target.id
                let primaryColor: Color = isSelected ? .white : PocketTheme.text
                let secondaryColor: Color = isSelected ? .white.opacity(0.82) : PocketTheme.textDim

                NavigationLink(value: target) {
                    HStack(spacing: 10) {
                        Image(systemName: "book.closed.fill")
                            .font(.subheadline)
                            .foregroundStyle(isSelected ? .white : PocketTheme.accent)
                            .frame(width: 18)
                        Text(vault.name)
                            .font(.subheadline.weight(.medium))
                            .foregroundStyle(primaryColor)
                            .lineLimit(1)
                        Spacer()
                        Text("Reader")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(secondaryColor)
                    }
                    .padding(.vertical, 2)
                }
                .contextMenu {
                    Button {
                        router.selectNativeTarget(target)
                    } label: {
                        Label("Open Native Notes Reader", systemImage: "book.pages")
                    }
                    Button {
                        onStartFlashcardStudy(vault.vaultID, vault.name, vault.hostID, nil)
                    } label: {
                        Label("Flashcard Study Mode", systemImage: "rectangle.stack.fill")
                    }
                    Button {
                        onOpenImportTriage(vault.vaultID, vault.name, vault.hostID)
                    } label: {
                        Label("Knowledge Import Triage", systemImage: "tray.and.arrow.down")
                    }
                    Button {
                        onOpenWebRoute(vault.hashRoute, .notes)
                    } label: {
                        Label("Open Full Editor / Ink", systemImage: "pencil.and.scribble")
                    }
                    if isMultiWindowSupported {
                        Button {
                            onOpenInNewWindow(vault.hashRoute)
                        } label: {
                            Label("Open in New iPad Window", systemImage: "rectangle.badge.plus")
                        }
                    }
                }
                .accessibilityIdentifier("nativeHome.vault.\(vault.vaultID)")
            }
        } header: {
            Text("Notes Vaults")
                .accessibilityIdentifier("nativeHome.section.vaults")
        }
    }

    private var filteredDocWorkspaces: [NativeDocWorkspace] {
        docWorkspacesStore.filteredWorkspaces(matching: homeStore.searchQuery)
    }

    private var docWorkspacesSection: some View {
        Section {
            ForEach(filteredDocWorkspaces) { ws in
                let target = FastPathTargetSelection.docWorkspace(
                    workspaceID: ws.workspaceID,
                    hostID: ws.hostID,
                    name: ws.name
                )
                let isSelected = router.selectedTarget?.id == target.id
                let primaryColor: Color = isSelected ? .white : PocketTheme.text
                let secondaryColor: Color = isSelected ? .white.opacity(0.82) : PocketTheme.textDim

                NavigationLink(value: target) {
                    HStack(spacing: 10) {
                        Image(systemName: "doc.on.doc.fill")
                            .font(.subheadline)
                            .foregroundStyle(isSelected ? .white : PocketTheme.accent)
                            .frame(width: 18)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(ws.name)
                                .font(.subheadline.weight(.medium))
                                .foregroundStyle(primaryColor)
                                .lineLimit(1)
                            if !ws.path.isEmpty {
                                Text(ws.path)
                                    .font(.caption2.monospaced())
                                    .foregroundStyle(secondaryColor)
                                    .lineLimit(1)
                                    .truncationMode(.middle)
                            }
                        }
                        Spacer()
                        Text("Quick Look")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(secondaryColor)
                    }
                    .padding(.vertical, 2)
                }
                .accessibilityIdentifier("nativeHome.docWorkspace.\(ws.workspaceID)")
            }
        } header: {
            Text("Document Workspaces")
                .accessibilityIdentifier("nativeHome.section.docWorkspaces")
        }
    }

    private var projectsSection: some View {
        Section {
            ForEach(homeStore.filteredProjects) { project in
                projectRow(project)
            }
        } header: {
            Text("Projects")
                .accessibilityIdentifier("nativeHome.section.projects")
        }
    }

    private func projectFileBrowserRequest(for project: FleetProjectItem) -> FileBrowserOpenRequest {
        let activeRef = project.chats.first(where: { $0.isLive && $0.sessionID != nil })
            ?? project.chats.first(where: { $0.sessionID != nil })
        let transport: DiffViewerSessionTransport? = activeRef.map {
            $0.isTerminal ? .terminal : .structured
        }
        return FileBrowserOpenRequest(
            source: .workspace(
                cwd: project.cwd,
                hostID: project.hostID ?? homeStore.selectedHostID,
                name: project.name,
                askAgentSessionID: activeRef?.sessionID,
                askAgentTransport: transport
            )
        )
    }

    private func projectRow(_ project: FleetProjectItem) -> some View {
        let isExpanded = expandedProjectIDs.contains(project.id)
        let allSessions = homeStore.sessions + homeStore.shells
        let collapsedDot = NativeChatStatusDotState.forCollapsedProject(
            project,
            sessions: allSessions,
            isExpanded: isExpanded
        )
        return VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                Button {
                    HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                    if project.chats.isEmpty {
                        onOpenFileBrowser(projectFileBrowserRequest(for: project))
                    } else if isExpanded {
                        expandedProjectIDs.remove(project.id)
                    } else {
                        expandedProjectIDs.insert(project.id)
                    }
                } label: {
                    HStack(spacing: 10) {
                        Image(systemName: project.isGitRepo ? "folder.badge.gearshape" : "folder.fill")
                            .font(.subheadline)
                            .foregroundStyle(PocketTheme.accent)
                            .frame(width: 18)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(project.name)
                                .font(.subheadline.weight(.medium))
                                .foregroundStyle(PocketTheme.text)
                                .lineLimit(1)
                            HStack(spacing: 6) {
                                if let branch = project.gitBranch, !branch.isEmpty {
                                    Label(branch, systemImage: "arrow.triangle.branch")
                                        .font(.caption2.monospaced())
                                        .foregroundStyle(gitStatusColor(project.gitStatus))
                                        .lineLimit(1)
                                } else {
                                    Text(project.workspaceLabel)
                                        .font(.caption2)
                                        .foregroundStyle(PocketTheme.textDim)
                                        .lineLimit(1)
                                }
                                if project.liveChatCount > 0 {
                                    Text("· \(project.liveChatCount) live")
                                        .font(.caption2.weight(.semibold))
                                        .foregroundStyle(PocketTheme.ok)
                                }
                            }
                        }
                        Spacer()
                        NativeChatStatusDot(state: collapsedDot, size: 8)
                        if !project.chats.isEmpty {
                            Text("\(project.chats.count)")
                                .font(.caption2.monospacedDigit())
                                .foregroundStyle(PocketTheme.textDim)
                            Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(PocketTheme.textDim)
                        }
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)

                Button {
                    HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                    onOpenFileBrowser(projectFileBrowserRequest(for: project))
                } label: {
                    Image(systemName: "doc.text.magnifyingglass")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(PocketTheme.accent)
                        .padding(6)
                        .background(PocketTheme.accent.opacity(0.12), in: Circle())
                }
                .buttonStyle(.plain)
                .disabled(appLock.isLocked)
                .accessibilityLabel("Browse files in \(project.name)")
                .accessibilityIdentifier("nativeHome.project.browseFiles.\(project.name)")
            }
            .contextMenu {
                Button {
                    onOpenNewSession(.codingSession, project.hostID ?? homeStore.selectedHostID, project.cwd)
                } label: {
                    Label("New Session Here…", systemImage: "plus.circle")
                }
                if project.isGitRepo {
                    Button {
                        onOpenWorktreeManager(project.hostID ?? homeStore.selectedHostID, project.cwd)
                    } label: {
                        Label("Manage Git Worktrees…", systemImage: "arrow.triangle.branch")
                    }
                }
                Button {
                    onOpenFileBrowser(projectFileBrowserRequest(for: project))
                } label: {
                    Label("Browse Workspace Files", systemImage: "folder")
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
                Button {
                    onOpenWebRoute(project.composeHashRoute, .compose)
                } label: {
                    Label("New Session in Web View", systemImage: "safari")
                }
                if isMultiWindowSupported {
                    Button {
                        onOpenInNewWindow(project.composeHashRoute)
                    } label: {
                        Label("Open in New iPad Window", systemImage: "rectangle.badge.plus")
                    }
                }
            }

            if isExpanded {
                ForEach(project.chats.prefix(8)) { chatRef in
                    if let target = chatRef.nativeChatTarget {
                        NavigationLink(value: target) {
                            projectChatSubrow(chatRef)
                        }
                        .padding(.leading, 22)
                    } else if router.shouldUseNativeTerminal, let termTarget = chatRef.nativeTerminalTarget {
                        NavigationLink(value: termTarget) {
                            projectChatSubrow(chatRef)
                        }
                        .padding(.leading, 22)
                    } else {
                        Button {
                            onOpenWebRoute(chatRef.hashRoute, .terminal)
                        } label: {
                            projectChatSubrow(chatRef)
                        }
                        .buttonStyle(.plain)
                        .padding(.leading, 22)
                    }
                }
            }
        }
        .padding(.vertical, 2)
        .accessibilityIdentifier("nativeHome.project.\(project.name)")
    }

    private func projectChatSubrow(_ ref: FleetProjectChatRef) -> some View {
        let allSessions = homeStore.sessions + homeStore.shells
        let matchedSession = allSessions.first { session in
            guard session.hostID == ref.hostID else { return false }
            if let sid = ref.sessionID, session.sessionID == sid { return true }
            if let cid = ref.conversationID, session.conversationID == cid { return true }
            return false
        }
        let dotState: NativeChatStatusDotState = matchedSession.map {
            NativeChatStatusDotState.forSession($0)
        } ?? .forProjectChat(ref)

        return HStack(spacing: 8) {
            NativeChatStatusDot(state: dotState, size: 8)
            VStack(alignment: .leading, spacing: 1) {
                Text(ref.title)
                    .font(.footnote.weight(.medium))
                    .foregroundStyle(PocketTheme.text)
                    .lineLimit(1)
                Text(ref.agentDisplayName)
                    .font(.caption2)
                    .foregroundStyle(PocketTheme.textDim)
            }
            Spacer()
        }
        .padding(.vertical, 2)
    }

    // MARK: - Detail Column

    @ViewBuilder
    private var detailColumn: some View {
        if let target = router.selectedTarget, !appLock.isLocked {
            switch target {
            case .notesVault(let vaultID, let hostID, let name, let initialNotePath):
                NativeNotesBrowserView(
                    notesStore: notesStore,
                    editorStore: noteEditorStore,
                    annotationsStore: annotationsStore,
                    pendingPdfInkStore: pendingPdfInkStore,
                    appLock: appLock,
                    profile: profile,
                    vaultID: vaultID,
                    vaultName: name,
                    hostID: hostID,
                    initialNotePath: initialNotePath,
                    onOpenFullWebView: { hashRoute in
                        onOpenWebRoute(hashRoute, .notes)
                    },
                    onStartFlashcardStudy: onStartFlashcardStudy,
                    onOpenImportTriage: onOpenImportTriage,
                    onAskVaultAI: onAskVaultAI,
                    onShareRouteQR: onShareRouteQR,
                    onResumeUnsavedDraft: { draftVaultID, draftHostID, draftVaultName, draftNotePath in
                        resumeUnsavedNoteDraft(
                            vaultID: draftVaultID,
                            hostID: draftHostID,
                            vaultName: draftVaultName,
                            notePath: draftNotePath
                        )
                    }
                )
                .id(target.id)
            case .docWorkspace(let workspaceID, let hostID, let name):
                NativeDocWorkspacesView(
                    docsStore: docWorkspacesStore,
                    appLock: appLock,
                    profile: profile,
                    workspaceID: workspaceID,
                    workspaceName: name,
                    hostID: hostID,
                    onOpenWebHome: {
                        onOpenWebRoute(FastPathRouteBuilder.homeHash(hostID: hostID), .fullWebView)
                    }
                )
                .id(target.id)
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
                let resolvedCwd = terminalStore.cwd.isEmpty ? cwd : terminalStore.cwd
                let termContext = WorkspaceSplitContext(
                    primaryKind: .terminal,
                    sessionID: sessionID,
                    hostID: hostID,
                    title: title,
                    cwd: resolvedCwd,
                    diffRequest: target.diffViewerRequest,
                    fileBrowserRequest: NativeChromeValidator.isValidOpaqueID(sessionID)
                        ? FileBrowserOpenRequest(
                            source: .session(
                                sessionID: sessionID,
                                hostID: hostID,
                                title: title,
                                cwd: resolvedCwd,
                                transport: .terminal
                            )
                        )
                        : nil,
                    supportsArtifacts: true
                )
                NativeWorkspaceSplitView(
                    inspectorStore: inspectorStore,
                    diffStore: inspectorDiffStore,
                    fileBrowserStore: inspectorFileBrowserStore,
                    pairedTerminalStore: pairedTerminalStore,
                    macroStore: macroStore,
                    homeStore: homeStore,
                    appLock: appLock,
                    profile: profile,
                    context: termContext,
                    launcherService: launcherService,
                    infoTabContent: { isSheet in
                        AnyView(inspectorInfoTabView(for: target, context: termContext, isSheet: isSheet))
                    },
                    onPerformDeferredInspectorAction: { action in
                        executeDeferredInspectorAction(action)
                    },
                    onAskAgent: onAskAgentFromInspector,
                    onOpenWorktreeManager: onOpenWorktreeManager,
                    onOpenWebRoute: onOpenWebRoute,
                    onOpenMacroEditor: onOpenMacroEditor,
                    onShowToast: onShowToast,
                    onRequestCollapseOuterSidebar: {
                        withAnimation(.easeInOut(duration: 0.2)) {
                            columnVisibility = .detailOnly
                        }
                    }
                ) {
                    let matchingFleetShell = homeStore.sessions.first {
                        $0.sessionID == sessionID && $0.hostID == hostID
                    }
                    NativeTerminalView(
                        terminalStore: terminalStore,
                        macroStore: macroStore,
                        appLock: appLock,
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
                        onBack: horizontalSizeClass == .compact ? {
                            router.selectNativeTarget(nil)
                        } : nil,
                        onOpenWebFallback: { hashRoute in
                            onOpenWebRoute(hashRoute, .terminal)
                        },
                        onOpenDiffViewer: { diffReq in
                            if horizontalSizeClass == .regular {
                                inspectorStore.openInspector(tab: .diff, isLocked: appLock.isLocked)
                            } else {
                                onOpenDiffViewer(diffReq)
                            }
                        },
                        onOpenFileBrowser: { fileReq in
                            if horizontalSizeClass == .regular {
                                inspectorStore.openInspector(tab: .code, isLocked: appLock.isLocked)
                            } else {
                                onOpenFileBrowser(fileReq)
                            }
                        },
                        onOpenMacroEditor: onOpenMacroEditor,
                        onSummarizeTerminalLog: onSummarizeTerminalLog,
                        onShowToast: onShowToast,
                        onSessionStopped: {
                            Task {
                                await homeStore.refresh(for: profile)
                            }
                        },
                        onSessionReattached: { created in
                            Task {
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
                            router.selectNativeTarget(newTarget)
                        },
                        onShareRouteQR: onShareRouteQR,
                        isInspectorOpen: horizontalSizeClass == .regular && inspectorStore.isInspectorOpen,
                        onToggleInspector: horizontalSizeClass == .regular ? {
                            inspectorStore.toggleInspector(isLocked: appLock.isLocked)
                        } : nil,
                        shouldKeepConnectionOnDisappear: {
                            shouldKeepTerminalConnectionOnDisappear?(target.id) ?? false
                        }
                    )
                }
                .id(target.id)
            case .plannerChat, .codingSession, .conversation:
                let chatContext = workspaceSplitContext(for: target)
                NativeWorkspaceSplitView(
                    inspectorStore: inspectorStore,
                    diffStore: inspectorDiffStore,
                    fileBrowserStore: inspectorFileBrowserStore,
                    pairedTerminalStore: pairedTerminalStore,
                    macroStore: macroStore,
                    homeStore: homeStore,
                    appLock: appLock,
                    profile: profile,
                    context: chatContext,
                    launcherService: launcherService,
                    infoTabContent: { isSheet in
                        AnyView(inspectorInfoTabView(for: target, context: chatContext, isSheet: isSheet))
                    },
                    onPerformDeferredInspectorAction: { action in
                        executeDeferredInspectorAction(action)
                    },
                    onAskAgent: onAskAgentFromInspector,
                    onOpenWorktreeManager: onOpenWorktreeManager,
                    onOpenWebRoute: onOpenWebRoute,
                    onOpenMacroEditor: onOpenMacroEditor,
                    onShowToast: onShowToast,
                    onRequestCollapseOuterSidebar: {
                        withAnimation(.easeInOut(duration: 0.2)) {
                            columnVisibility = .detailOnly
                        }
                    }
                ) {
                    IOSSharedChatHostView(
                        chatStore: chatStore,
                        usageStore: usageStore,
                        appLock: appLock,
                        scrollMemory: scrollMemory,
                        profile: profile,
                        target: target,
                        projects: homeStore.projects,
                        isManagedByTabPool: isManagedByTabPool,
                        isTabBarVisible: false,
                        showsCompactNavigationChrome: true,
                        isInspectorOpen: inspectorStore.isInspectorOpen,
                        onDraftDidBecomeNonEmpty: {
                            onDraftDidBecomeNonEmpty?(target.id)
                        },
                        shouldKeepStreamOnDisappear: {
                            shouldKeepChatStreamOnDisappear?(target.id) ?? false
                        },
                        onOpenFullWebView: { hashRoute in
                            onOpenWebRoute(hashRoute, .fullWebView)
                        },
                        onOpenDiffViewer: { diffReq in
                            inspectorStore.openInspector(
                                tab: diffReq.initialTab == .artifacts ? .artifacts : .diff,
                                isLocked: appLock.isLocked
                            )
                        },
                        onOpenFileBrowser: { _ in
                            inspectorStore.openInspector(tab: .code, isLocked: appLock.isLocked)
                        },
                        onOpenBrowser: onOpenBrowser,
                        onOpenParentChat: { parentChatID in
                            let parentTarget = FastPathTargetSelection.plannerChat(
                                chatID: parentChatID,
                                hostID: target.hostID,
                                title: "Parent Chat",
                                workspaceName: chatStore.plannerMetadata?.workspaceName
                            )
                            router.selectNativeTarget(parentTarget)
                        },
                        onSessionStopped: {
                            Task { @MainActor in
                                await homeStore.refresh(for: profile)
                            }
                        },
                        onToggleInspector: {
                            inspectorStore.toggleInspector(isLocked: appLock.isLocked)
                        },
                        onOpenInspectorInfo: {
                            inspectorStore.openInspector(tab: .info, isLocked: appLock.isLocked)
                        },
                        onOpenChangedFileInInspector: { entry in
                            inspectorStore.openDiffFile(entry.relPath, isLocked: appLock.isLocked)
                        },
                        onOpenArtifacts: {
                            inspectorStore.openInspector(tab: .artifacts, isLocked: appLock.isLocked)
                        },
                        onRequestNewSession: { hostID, cwd in
                            onOpenNewSession(.codingSession, hostID ?? homeStore.selectedHostID, cwd)
                        },
                        onSessionResumed: { oldTargetID, newTarget, prompt, attachmentIDs in
                            guard !appLock.isLocked else { return }
                            if let onSessionResumed {
                                onSessionResumed(oldTargetID, newTarget, prompt, attachmentIDs)
                            } else {
                                scrollMemory.clear(targetID: oldTargetID)
                                chatStore.queueInitialPromptForLaunch(
                                    prompt,
                                    profileID: profile.id,
                                    targetID: newTarget.id,
                                    attachmentIDs: attachmentIDs
                                )
                                router.selectNativeTarget(newTarget)
                                Task { @MainActor in
                                    await homeStore.refresh(for: profile)
                                }
                            }
                        },
                        onOpenVoiceMode: onOpenVoiceMode,
                        onOpenMeetingRecorder: onOpenMeetingRecorder,
                        onShareRouteQR: onShareRouteQR,
                        onToast: onShowToast,
                        onApprovalResolved: { _ in
                            Task { @MainActor in
                                await homeStore.refresh(for: profile)
                            }
                        },
                        onTurnCompleted: {
                            inspectorStore.notifyAdjacentTurnCompleted(isLocked: appLock.isLocked)
                        }
                    )
                }
                .id(target.id)
            }
        } else {
            detailPlaceholder
        }
    }

    // MARK: - Inspector Info Tab & Deferred Actions (iPhone / Compact iPad, PA-449)

    private func inspectorInfoSnapshot(
        for target: FastPathTargetSelection,
        context: WorkspaceSplitContext
    ) -> WorkspaceInspectorInfoSnapshot {
        guard !appLock.isLocked else { return .empty }
        let hostID = context.hostID
        let hostLabel: String? = {
            if profile.kind == .hub {
                if let hid = hostID {
                    return homeStore.hosts.first(where: { $0.id == hid })?.label ?? hid
                }
                return homeStore.selectedHostLabel ?? profile.name
            }
            return profile.name
        }()

        switch target {
        case .codingSession(let sid, let hid, _, _, _, _, _):
            let fallbackItem = homeStore.sessions.first { $0.sessionID == sid && $0.hostID == hid }
            let meta = (chatStore.sessionMetadata?.id == sid) ? chatStore.sessionMetadata : nil
            let isLiveChat = (chatStore.target?.id == target.id)
            let currentModeLabel = isLiveChat
                ? (chatStore.currentModeInfo?.name ?? chatStore.effectiveModeID)
                : meta?.agentMode
            return WorkspaceInspectorInfoBuilder.buildCodingSessionSnapshot(
                profile: profile,
                hostLabel: hostLabel,
                selectedHostID: hid,
                session: meta,
                fallbackSessionItem: fallbackItem,
                projects: homeStore.projects,
                availableModels: isLiveChat ? chatStore.availableModels : [],
                activeModelID: isLiveChat ? chatStore.activeModelID : (meta?.model ?? fallbackItem?.model),
                currentModeID: isLiveChat ? chatStore.effectiveModeID : meta?.agentMode,
                currentModeLabel: currentModeLabel,
                contextUsage: isLiveChat ? chatStore.contextUsage : nil,
                usageProviders: usageStore.providers,
                rateLimit: isLiveChat ? chatStore.effectiveRateLimit : meta?.rateLimit,
                observedSpend: isLiveChat ? chatStore.observedSpendSummary : nil,
                backgroundTasks: isLiveChat ? chatStore.backgroundTasks : [],
                diffFiles: inspectorDiffStore.document.files,
                touchedFiles: isLiveChat ? chatStore.touchedFiles : [],
                artifactsCount: max(chatStore.artifactsTotalCount, inspectorDiffStore.artifacts.count),
                primaryArtifactsCount: chatStore.primaryArtifactCount,
                artifactsSupported: chatStore.artifactsSupported || inspectorDiffStore.artifactsSupported,
                sharedBrowser: isLiveChat ? chatStore.sharedBrowser : nil,
                sessionStatusLabel: isLiveChat ? chatStore.sessionStatusBadge.label : nil
            )

        case .plannerChat(let cid, let hid, _, _, _):
            let fallbackItem = homeStore.plannerChats.first { $0.chatID == cid && $0.hostID == hid }
            let meta = (chatStore.plannerMetadata?.id == cid) ? chatStore.plannerMetadata : nil
            let isLiveChat = (chatStore.target?.id == target.id)
            return WorkspaceInspectorInfoBuilder.buildPlannerChatSnapshot(
                profile: profile,
                hostLabel: hostLabel,
                selectedHostID: hid,
                planner: meta,
                fallbackPlannerItem: fallbackItem,
                availableModels: isLiveChat ? chatStore.availableModels : [],
                activeModelID: isLiveChat ? chatStore.activeModelID : (meta?.lastModelId ?? fallbackItem?.lastModelID),
                attachedDocWorkspace: isLiveChat ? chatStore.attachedDocWorkspace : nil,
                attachedDocWorkspaceFileCount: isLiveChat ? chatStore.attachedDocWorkspaceFileCount : 0,
                docWorkspaces: isLiveChat ? chatStore.docWorkspaces : [],
                artifactsCount: max(chatStore.artifactsTotalCount, inspectorDiffStore.artifacts.count),
                geminiLiveStatus: isLiveChat ? chatStore.geminiLiveStatus : .default,
                contextUsage: isLiveChat ? chatStore.contextUsage : nil,
                usageProviders: usageStore.providers,
                observedSpend: isLiveChat ? chatStore.observedSpendSummary : nil,
                backgroundTasks: isLiveChat ? chatStore.backgroundTasks : [],
                sharedBrowser: isLiveChat ? chatStore.sharedBrowser : nil,
                sessionStatusLabel: isLiveChat ? chatStore.sessionStatusBadge.label : nil
            )

        case .conversation(_, let hid, _, _, _):
            let isLiveChat = (chatStore.target?.id == target.id)
            return WorkspaceInspectorInfoBuilder.buildCodingSessionSnapshot(
                profile: profile,
                hostLabel: hostLabel,
                selectedHostID: hid,
                session: isLiveChat ? chatStore.sessionMetadata : nil,
                fallbackSessionItem: nil,
                projects: homeStore.projects,
                availableModels: isLiveChat ? chatStore.availableModels : [],
                activeModelID: isLiveChat ? chatStore.activeModelID : nil,
                currentModeID: isLiveChat ? chatStore.effectiveModeID : nil,
                currentModeLabel: isLiveChat ? (chatStore.currentModeInfo?.name ?? chatStore.effectiveModeID) : nil,
                contextUsage: isLiveChat ? chatStore.contextUsage : nil,
                usageProviders: usageStore.providers,
                rateLimit: isLiveChat ? chatStore.effectiveRateLimit : nil,
                observedSpend: isLiveChat ? chatStore.observedSpendSummary : nil,
                backgroundTasks: [],
                diffFiles: inspectorDiffStore.document.files,
                touchedFiles: isLiveChat ? chatStore.touchedFiles : [],
                artifactsCount: inspectorDiffStore.artifacts.count,
                primaryArtifactsCount: inspectorDiffStore.artifacts.filter { !$0.scratch }.count,
                artifactsSupported: inspectorDiffStore.artifactsSupported,
                sharedBrowser: nil,
                sessionStatusLabel: "Saved"
            )

        case .terminalSession(let sid, let hid, _, _, _, _, _, _):
            let fallbackItem = (homeStore.shells + homeStore.sessions).first {
                $0.sessionID == sid && $0.hostID == hid
            }
            return WorkspaceInspectorInfoBuilder.buildCodingSessionSnapshot(
                profile: profile,
                hostLabel: hostLabel,
                selectedHostID: hid,
                session: nil,
                fallbackSessionItem: fallbackItem,
                projects: homeStore.projects,
                availableModels: [],
                activeModelID: fallbackItem?.model,
                currentModeID: nil,
                currentModeLabel: nil,
                contextUsage: nil,
                usageProviders: usageStore.providers,
                rateLimit: nil,
                observedSpend: nil,
                backgroundTasks: [],
                diffFiles: inspectorDiffStore.document.files,
                touchedFiles: [],
                artifactsCount: inspectorDiffStore.artifacts.count,
                primaryArtifactsCount: inspectorDiffStore.artifacts.filter { !$0.scratch }.count,
                artifactsSupported: inspectorDiffStore.artifactsSupported,
                sharedBrowser: nil,
                sessionStatusLabel: terminalStore.isSessionAlive ? "Running" : "Exited"
            )

        case .notesVault, .docWorkspace:
            return .empty
        }
    }

    private func inspectorInfoTabView(
        for target: FastPathTargetSelection,
        context: WorkspaceSplitContext,
        isSheet: Bool
    ) -> some View {
        let isLiveActiveChat = chatStore.target?.id == target.id
        let hostBadgeLabel = HostColorTagResolver.resolveBadge(for: profile, hostID: context.hostID)?.label
            ?? homeStore.selectedHostLabel
        return IPadWorkspaceInspectorInfoView(
            snapshot: inspectorInfoSnapshot(for: target, context: context),
            isLoading: isLiveActiveChat && chatStore.isLoadingHistory,
            isLocked: appLock.isLocked,
            availableModes: isLiveActiveChat ? chatStore.availableModes : [],
            currentModeID: isLiveActiveChat ? chatStore.effectiveModeID : nil,
            currentModeLabel: isLiveActiveChat ? (chatStore.currentModeInfo?.name ?? chatStore.effectiveModeID) : nil,
            canChangeMode: isLiveActiveChat && chatStore.isConnectedStream && chatStore.sessionIsLive,
            skipPermissionsEnabled: chatStore.sessionMetadata?.skipPermissionsEnabled == true,
            isSchedulingRateLimitContinue: isSchedulingRateLimitContinue || chatStore.isSchedulingRateLimitContinue,
            rateLimitScheduledSuccess: rateLimitScheduledSuccess,
            isCancellingWakeTimer: isCancellingWakeTimer || chatStore.isCancellingWakeTimer,
            isUpdatingDocWorkspace: isUpdatingDocWorkspace || chatStore.isUpdatingDocWorkspace,
            onPickAgentMode: isLiveActiveChat ? { modeID in
                Task { @MainActor in
                    await chatStore.setAgentMode(modeID, profile: profile)
                }
            } : nil,
            onScheduleContinueAfterLimit: isLiveActiveChat ? {
                Task { @MainActor in
                    isSchedulingRateLimitContinue = true
                    defer { isSchedulingRateLimitContinue = false }
                    let ok = await chatStore.scheduleContinueAfterLimit(profile: profile)
                    if ok {
                        rateLimitScheduledSuccess = true
                        onShowToast(NativeToastPayload(kind: .success, message: "Continuation scheduled"))
                    }
                }
            } : nil,
            onInterruptBackgroundTasks: isLiveActiveChat ? {
                Task { @MainActor in
                    await chatStore.interrupt(profile: profile)
                }
            } : nil,
            onCancelWakeTimer: isLiveActiveChat ? {
                Task { @MainActor in
                    isCancellingWakeTimer = true
                    defer { isCancellingWakeTimer = false }
                    await chatStore.cancelPlannerWakeTimer(profile: profile)
                }
            } : nil,
            onSelectTarget: { nextTarget in
                performInspectorAction(.selectTarget(nextTarget), fromSheet: isSheet)
            },
            onOpenParentChat: { parentChatID in
                let parentTarget = FastPathTargetSelection.plannerChat(
                    chatID: parentChatID,
                    hostID: context.hostID,
                    title: "Parent Chat",
                    workspaceName: chatStore.plannerMetadata?.workspaceName
                )
                performInspectorAction(.selectTarget(parentTarget), fromSheet: isSheet)
            },
            onOpenFileInDiff: { relPath in
                inspectorStore.openDiffFile(relPath, isLocked: appLock.isLocked)
            },
            onOpenFileInCodeReader: { relPath in
                inspectorStore.openCodeFile(relPath, isLocked: appLock.isLocked)
            },
            onOpenArtifactsTab: {
                inspectorStore.selectTab(.artifacts)
            },
            onOpenDocWorkspace: { wsID, wsName in
                performInspectorAction(
                    .openDocWorkspace(
                        workspaceID: wsID,
                        workspaceName: wsName,
                        hostID: context.hostID
                    ),
                    fromSheet: isSheet
                )
            },
            onAttachDocWorkspace: isLiveActiveChat ? { wsID in
                Task { @MainActor in
                    isUpdatingDocWorkspace = true
                    defer { isUpdatingDocWorkspace = false }
                    _ = await chatStore.attachDocWorkspace(wsID, profile: profile)
                }
            } : nil,
            onOpenVoiceMode: {
                performInspectorAction(.openVoiceMode, fromSheet: isSheet)
            },
            onOpenSharedBrowser: { browser in
                let req = browser.openRequest(
                    hostID: context.hostID,
                    hostLabel: hostBadgeLabel
                )
                performInspectorAction(.openBrowser(req), fromSheet: isSheet)
            },
            onToast: onShowToast
        )
    }

    private func performInspectorAction(
        _ action: WorkspaceInspectorDeferredAction,
        fromSheet: Bool
    ) {
        guard !appLock.isLocked,
              AppLockPolicy.allowsWorkspaceInspectorPresentation(isLocked: appLock.isLocked) else {
            inspectorStore.clearPendingAction()
            return
        }
        if fromSheet {
            _ = inspectorStore.requestDeferredActionFromSheet(
                action,
                profileID: profile.id,
                isLocked: appLock.isLocked,
                isAuthenticated: true
            )
        } else {
            executeDeferredInspectorAction(action)
        }
    }

    private func executeDeferredInspectorAction(_ action: WorkspaceInspectorDeferredAction) {
        guard !appLock.isLocked else { return }
        switch action {
        case .openWorktreeManager(let hostID, let cwd):
            guard AppLockPolicy.allowsWorktreeManagerPresentation(isLocked: appLock.isLocked) else { return }
            onOpenWorktreeManager(hostID, cwd)
        case .openFullDiffViewer(let diffReq):
            onOpenDiffViewer(diffReq)
        case .openFullFileBrowser(let fileReq):
            onOpenFileBrowser(fileReq)
        case .openRouteInWindow(let hashRoute):
            let reason = FastPathRouteBuilder.classifyWebHandoffReason(for: hashRoute)
            onOpenWebRoute(hashRoute, reason)
        case .selectTarget(let nextTarget):
            router.selectNativeTarget(nextTarget)
        case .openDocWorkspace(let wsID, let wsName, let hostID):
            router.selectNativeTarget(.docWorkspace(
                workspaceID: wsID,
                hostID: hostID,
                name: wsName
            ))
        case .openVoiceMode:
            onOpenVoiceMode()
        case .openBrowser(let browserReq):
            onOpenBrowser(browserReq)
        case .openMacroEditor:
            onOpenMacroEditor()
        }
    }

    private func workspaceSplitContext(for target: FastPathTargetSelection) -> WorkspaceSplitContext {
        switch target {
        case .codingSession(let sid, let hid, let title, _, let cwd, _, _):
            let fileReq: FileBrowserOpenRequest? = NativeChromeValidator.isValidOpaqueID(sid)
                ? FileBrowserOpenRequest(
                    source: .session(
                        sessionID: sid,
                        hostID: hid,
                        title: title,
                        cwd: cwd,
                        transport: .structured
                    )
                )
                : nil
            return WorkspaceSplitContext(
                primaryKind: .chat,
                sessionID: sid,
                hostID: hid,
                title: title,
                cwd: cwd,
                diffRequest: target.diffViewerRequest,
                fileBrowserRequest: fileReq,
                supportsArtifacts: true
            )
        case .plannerChat(let cid, let hid, let title, _, _):
            return WorkspaceSplitContext(
                primaryKind: .chat,
                sessionID: cid,
                hostID: hid,
                title: title,
                cwd: nil,
                diffRequest: target.diffViewerRequest,
                fileBrowserRequest: nil,
                supportsArtifacts: true
            )
        case .conversation(_, let hid, let title, _, let cwd):
            let fileReq: FileBrowserOpenRequest? = (cwd?.isEmpty == false)
                ? FileBrowserOpenRequest(
                    source: .workspace(
                        cwd: cwd!,
                        hostID: hid,
                        name: title,
                        askAgentSessionID: nil,
                        askAgentTransport: nil
                    )
                )
                : nil
            return WorkspaceSplitContext(
                primaryKind: .chat,
                sessionID: nil,
                hostID: hid,
                title: title,
                cwd: cwd,
                diffRequest: nil,
                fileBrowserRequest: fileReq,
                supportsArtifacts: false
            )
        case .terminalSession, .notesVault, .docWorkspace:
            return WorkspaceSplitContext(
                primaryKind: .chat,
                sessionID: nil,
                hostID: target.hostID,
                title: target.displayTitle,
                cwd: nil,
                diffRequest: nil,
                fileBrowserRequest: nil,
                supportsArtifacts: false
            )
        }
    }

    private var detailPlaceholder: some View {
        VStack(spacing: 16) {
            PocketAgentBrandMark(size: 56)

            VStack(spacing: 6) {
                Text(profile.name)
                    .font(.title3.weight(.semibold))
                    .foregroundStyle(PocketTheme.text)
                Text("Select a Pocket Agent chat or coding session from the sidebar, or jump straight into Full Web View for terminals, Notes, Ink, and /code/.")
                    .font(.subheadline)
                    .foregroundStyle(PocketTheme.textDim)
                    .multilineTextAlignment(.center)
                    .frame(maxWidth: 360)
            }

            HStack(spacing: 10) {
                Button {
                    onOpenNewSession(.codingSession, homeStore.selectedHostID, nil)
                } label: {
                    Label("New Session", systemImage: "plus.circle.fill")
                        .font(.subheadline.weight(.semibold))
                }
                .buttonStyle(.borderedProminent)
                .tint(PocketTheme.accent)
                .accessibilityIdentifier("nativeHome.detailNewSessionButton")

                Button {
                    router.openMissionControl()
                } label: {
                    Label("Mission Control", systemImage: "rectangle.3.group")
                        .font(.subheadline.weight(.semibold))
                }
                .buttonStyle(.bordered)
                .accessibilityIdentifier("nativeHome.detailMissionControlButton")

                Button {
                    onOpenWebRoute(
                        FastPathRouteBuilder.homeHash(hostID: homeStore.selectedHostID),
                        .fullWebView
                    )
                } label: {
                    Label("Full Web", systemImage: "safari")
                        .font(.subheadline.weight(.semibold))
                }
                .buttonStyle(.bordered)
            }

            if router.warmupState == .ready {
                Label("Full WebView pre-warmed and ready", systemImage: "bolt.fill")
                    .font(.caption2)
                    .foregroundStyle(PocketTheme.ok)
            }
        }
        .padding(24)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(PocketTheme.background)
        .accessibilityIdentifier("nativeHome.detailPlaceholder")
    }

    private var emptyStateCard: some View {
        VStack(spacing: 10) {
            Image(systemName: homeStore.searchQuery.isEmpty ? "tray" : "magnifyingglass")
                .font(.title2)
                .foregroundStyle(PocketTheme.textDim)
            Text(homeStore.searchQuery.isEmpty ? "No sessions or chats yet" : "No matches for \"\(homeStore.searchQuery)\"")
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(PocketTheme.text)
            if homeStore.searchQuery.isEmpty {
                HStack(spacing: 8) {
                    Button("New Session") {
                        onOpenNewSession(.codingSession, homeStore.selectedHostID, nil)
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(PocketTheme.accent)
                    .controlSize(.small)

                    Button("Full Web") {
                        onOpenWebRoute(
                            FastPathRouteBuilder.homeHash(hostID: homeStore.selectedHostID),
                            .fullWebView
                        )
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                }
            }
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 28)
    }

    private var unsavedNoteDraftBannerSection: some View {
        let draftSummary = noteEditorStore.unsavedDraftSummary ?? "an open note"
        let hasConflict = noteEditorStore.parkedConflict != nil
        let draftVaultID = noteEditorStore.vaultID
        let draftHostID = noteEditorStore.hostID
        let draftVaultName = noteEditorStore.vaultName ?? draftVaultID ?? "Notes"
        let draftPath = noteEditorStore.notePath

        return Section {
            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 8) {
                    Image(systemName: hasConflict ? "exclamationmark.triangle.fill" : "pencil.and.ellipsis.rectangle")
                        .foregroundStyle(PocketTheme.warn)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(hasConflict ? "Unsaved Note Conflict" : "Unsaved Note Draft")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(PocketTheme.text)
                        Text(draftSummary)
                            .font(.caption)
                            .foregroundStyle(PocketTheme.textDim)
                            .lineLimit(1)
                            .truncationMode(.middle)
                    }
                    Spacer(minLength: 4)
                }

                HStack(spacing: 8) {
                    if let draftVaultID, let draftPath {
                        Button("Resume") {
                            HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                            resumeUnsavedNoteDraft(
                                vaultID: draftVaultID,
                                hostID: draftHostID,
                                vaultName: draftVaultName,
                                notePath: draftPath
                            )
                        }
                        .font(.caption.weight(.semibold))
                        .buttonStyle(.borderedProminent)
                        .controlSize(.small)
                        .tint(PocketTheme.accent)
                        .accessibilityIdentifier("nativeHome.resumeNoteDraftButton")
                    }

                    Button("Discard", role: .destructive) {
                        HapticsManager.shared.trigger(.warning, isLocked: appLock.isLocked)
                        showingDiscardNoteDraftAlert = true
                    }
                    .font(.caption.weight(.semibold))
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .accessibilityIdentifier("nativeHome.discardNoteDraftButton")
                }
            }
            .padding(.vertical, 4)
        }
        .accessibilityIdentifier("nativeHome.unsavedNoteDraftBanner")
    }

    private func resumeUnsavedNoteDraft(
        vaultID: String,
        hostID: String?,
        vaultName: String,
        notePath: String
    ) {
        guard !appLock.isLocked else { return }
        if profile.kind == .hub, let hostID, hostID != homeStore.selectedHostID {
            Task {
                await homeStore.selectHost(hostID, profile: profile)
            }
        }
        notesStore.bumpOpenNoteRequestNonce()
        router.selectNativeTarget(.notesVault(
            vaultID: vaultID,
            hostID: hostID,
            name: vaultName,
            initialNotePath: notePath
        ))
    }

    private func gitStatusColor(_ status: String?) -> Color {
        switch status {
        case "dirty": return PocketTheme.warn
        case "unpushed": return PocketTheme.accent
        case "clean": return PocketTheme.ok
        default: return PocketTheme.textDim
        }
    }
}
#endif
