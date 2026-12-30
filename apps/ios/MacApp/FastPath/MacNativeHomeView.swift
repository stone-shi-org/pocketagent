#if os(macOS)
import AppKit
import Foundation
import PocketAgentCore
import SwiftUI

/// Native macOS 14+ `NavigationSplitView` Home / Fleet & Sessions browser (PA-418).
///
/// Mirrors iOS `NativeHomeView` (PA-361) with a persistent macOS sidebar covering:
/// - **Pending Approvals** (explicit inline Allow/Deny, zero timers, fail-closed on
///   unloaded/truncated inputs, questions -> Full Web)
/// - **Hosts** (Hub deployments, with per-host safety color tags)
/// - **Coding Agents & Sessions** (structured sessions inline in `MacNativeChatView`;
///   PTY terminal shells inline in `MacNativeTerminalView` when enabled or pre-warmed `WKWebView`)
/// - **Pocket Agents** (inline SSE streaming in `MacNativeChatView`)
/// - **Notes Vaults** (1-click handoff to pre-warmed `WKWebView`)
/// - **Projects** (expandable rows with git branch & chats)
///
/// Strictly memory-only: all home lists, search query, and UI expansion state clear
/// immediately on App Lock, logout, server switch, or deletion.
public struct MacNativeHomeView: View {
    @ObservedObject var appState: MacAppState
    @ObservedObject var router: FastPathRouter
    @ObservedObject var homeStore: NativeHomeStore
    @ObservedObject var chatStore: NativeChatStore
    @ObservedObject var terminalStore: NativeTerminalStore
    @ObservedObject var missionControlStore: NativeMissionControlStore
    @ObservedObject var usageStore: NativeUsageStore
    @ObservedObject var notesStore: NativeNotesBrowserStore
    @ObservedObject var noteEditorStore: NativeNoteEditorStore
    @ObservedObject var annotationsStore: NativeAnnotationsStore
    @ObservedObject var docWorkspacesStore: NativeDocWorkspacesStore
    @ObservedObject var bridgeController: MacShellWindowBridgeController

    public let profile: ServerProfile
    public let isInspectorOpen: Bool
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
    public let onOpenFilesInspector: () -> Void
    public let onToggleInspector: () -> Void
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

    @State private var columnVisibility: NavigationSplitViewVisibility = .all
    @State private var sessionPendingStop: FleetSessionItem?
    @State private var expandedProjectIDs: Set<String> = []
    @State private var expandedApprovalIDs: Set<String> = []
    @State private var isScheduledChatsExpanded = false
    @State private var showingDiscardNoteDraftAlert = false

    public init(
        appState: MacAppState,
        router: FastPathRouter,
        homeStore: NativeHomeStore,
        chatStore: NativeChatStore,
        terminalStore: NativeTerminalStore,
        missionControlStore: NativeMissionControlStore,
        usageStore: NativeUsageStore,
        notesStore: NativeNotesBrowserStore,
        noteEditorStore: NativeNoteEditorStore,
        annotationsStore: NativeAnnotationsStore,
        docWorkspacesStore: NativeDocWorkspacesStore,
        bridgeController: MacShellWindowBridgeController,
        profile: ServerProfile,
        isInspectorOpen: Bool,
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
        onOpenFilesInspector: @escaping () -> Void,
        onToggleInspector: @escaping () -> Void,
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
        self.chatStore = chatStore
        self.terminalStore = terminalStore
        self.missionControlStore = missionControlStore
        self.usageStore = usageStore
        self.notesStore = notesStore
        self.noteEditorStore = noteEditorStore
        self.annotationsStore = annotationsStore
        self.docWorkspacesStore = docWorkspacesStore
        self.bridgeController = bridgeController
        self.profile = profile
        self.isInspectorOpen = isInspectorOpen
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
        self.onOpenFilesInspector = onOpenFilesInspector
        self.onToggleInspector = onToggleInspector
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

    private var selectionBinding: Binding<FastPathTargetSelection?> {
        Binding(
            get: { appState.isLocked ? nil : router.selectedTarget },
            set: { newValue in
                router.selectNativeTarget(newValue)
            }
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
                        router.selectNativeTarget(target)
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
                        .navigationSplitViewColumnWidth(min: 260, ideal: 308, max: 420)
                } detail: {
                    detailColumn
                }
                .navigationSplitViewStyle(.balanced)
                .accessibilityIdentifier("macNativeHome.splitView")
            }
        }
        .confirmationDialog(
            "Stop session \"\(sessionPendingStop?.displayTitle ?? "")\"?",
            isPresented: Binding(
                get: { sessionPendingStop != nil && !appState.isLocked },
                set: { if !$0 { sessionPendingStop = nil } }
            ),
            titleVisibility: .visible
        ) {
            if let target = sessionPendingStop {
                Button("Stop Session", role: .destructive) {
                    sessionPendingStop = nil
                    Task { @MainActor in
                        let stopped = await homeStore.stopSession(target, profile: profile)
                        if stopped {
                            onToast(NativeToastPayload(kind: .info, message: "Stopped \"\(target.displayTitle)\""))
                            await appState.refreshAll()
                        }
                    }
                }
            }
            Button("Cancel", role: .cancel) {
                sessionPendingStop = nil
            }
        } message: {
            Text("The running process will be terminated. Conversation history stays saved.")
        }
        .task(id: "\(profile.id.uuidString):\(profile.urlString)") {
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
        .onReceive(NotificationCenter.default.publisher(for: .pocketAgentMacReloadActiveWindow)) { _ in
            guard bridgeController.isKeyWindow, !appState.isLocked else { return }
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
            }
        }
        .onChange(of: homeStore.selectedHostID) { _, newHostID in
            noteEditorStore.handleHostChanged(newHostID)
            guard !appState.isLocked,
                  AppLockPolicy.allowsDocWorkspacesNetworkActivity(isLocked: appState.isLocked) else { return }
            Task { @MainActor in
                await docWorkspacesStore.refreshWorkspaces(
                    profile: profile,
                    hostID: newHostID,
                    hostLabel: homeStore.selectedHostLabel
                )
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
        .onChange(of: appState.isLocked) { _, locked in
            if locked {
                clearTransientSidebarState()
            }
        }
        .onChange(of: appState.memoryWipeSequence) { _, _ in
            clearTransientSidebarState()
        }
        .onChange(of: appState.authLogoutSequence) { _, _ in
            clearTransientSidebarState()
        }
    }

    private func clearTransientSidebarState() {
        sessionPendingStop = nil
        expandedProjectIDs.removeAll()
        expandedApprovalIDs.removeAll()
        showingDiscardNoteDraftAlert = false
    }

    // MARK: - Sidebar

    private var sidebarColumn: some View {
        VStack(spacing: 0) {
            List(selection: selectionBinding) {
                sidebarHeaderSection
                overviewSection

                if !appState.isLocked && noteEditorStore.hasUnsavedChanges {
                    unsavedNoteDraftBannerSection
                }

                if let error = homeStore.errorMessage, !homeStore.requiresWebLogin {
                    Section {
                        VStack(alignment: .leading, spacing: 6) {
                            HStack(spacing: 6) {
                                Image(systemName: "exclamationmark.triangle.fill")
                                    .foregroundStyle(.orange)
                                Text(error)
                                    .font(.system(size: 12))
                            }
                            HStack(spacing: 8) {
                                Button("Retry") {
                                    Task { @MainActor in
                                        await homeStore.refresh(for: profile)
                                    }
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
                                .font(.system(size: 11.5))
                                .foregroundStyle(.secondary)
                        }
                    }
                }

                if !homeStore.filteredPendingApprovals.isEmpty {
                    pendingApprovalsSection
                }

                if profile.kind == .hub && homeStore.hosts.count > 1 {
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

                if homeStore.hasLoadedOnce && homeStore.isEffectivelyEmpty && homeStore.errorMessage == nil {
                    Section {
                        VStack(spacing: 8) {
                            Image(systemName: homeStore.searchQuery.isEmpty ? "tray" : "magnifyingglass")
                                .font(.title2)
                                .foregroundStyle(.secondary)
                            Text(homeStore.searchQuery.isEmpty ? "Nothing active yet" : "No matching items")
                                .font(.system(size: 13, weight: .semibold))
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
                                .font(.system(size: 12))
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
            .searchable(
                text: $homeStore.searchQuery,
                placement: .sidebar,
                prompt: "Search hosts, agents, chats, projects"
            )
            .accessibilityIdentifier("macNativeHome.list")

            sidebarFooterBar
        }
    }

    private var sidebarHeaderSection: some View {
        Section {
            HStack(spacing: 8) {
                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                        Text(profile.name)
                            .font(.system(size: 13, weight: .semibold))
                            .lineLimit(1)
                        if let badge = HostColorTagResolver.resolveBadge(
                            for: profile,
                            hostID: homeStore.selectedHostID,
                            hostLabel: homeStore.selectedHostLabel
                        ) {
                            MacHostColorBadgePill(badge: badge, compact: true)
                        }
                    }
                    Text(profile.origin?.host ?? profile.urlString)
                        .font(.system(size: 11, design: .monospaced))
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                        .truncationMode(.middle)
                }
                Spacer(minLength: 4)
                Button {
                    Task { @MainActor in
                        await homeStore.refresh(for: profile)
                        if AppLockPolicy.allowsUsageNetworkActivity(isLocked: appState.isLocked) {
                            await usageStore.refresh(for: profile, knownHosts: homeStore.hosts, silent: true)
                        }
                    }
                } label: {
                    if homeStore.isLoading {
                        ProgressView().controlSize(.mini)
                    } else {
                        Image(systemName: "arrow.clockwise")
                            .font(.system(size: 12))
                    }
                }
                .buttonStyle(.borderless)
                .disabled(appState.isLocked || homeStore.isLoading)
                .help("Refresh (⌘R)")
                .accessibilityLabel("Refresh Home")
                .accessibilityIdentifier("macNativeHome.refreshButton")

                Button {
                    onOpenServerSwitcher()
                } label: {
                    Image(systemName: "server.rack")
                        .font(.system(size: 12))
                }
                .buttonStyle(.borderless)
                .disabled(appState.isLocked)
                .help("Switch Server (⌘⇧S)")
                .accessibilityLabel("Switch Server")
            }
            .padding(.vertical, 2)

            HStack(spacing: 6) {
                Button {
                    onOpenNewSession(.codingSession, homeStore.selectedHostID, nil)
                } label: {
                    Label("New Session", systemImage: "plus")
                        .font(.system(size: 12, weight: .semibold))
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.small)
                .disabled(appState.isLocked)
                .help("Start a new coding session (⌘⇧N)")
                .accessibilityIdentifier("macNativeHome.newSessionButton")

                Button {
                    onOpenNewSession(.pocketAgent, homeStore.selectedHostID, nil)
                } label: {
                    Label("New Chat", systemImage: "sparkles")
                        .font(.system(size: 12, weight: .semibold))
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .disabled(appState.isLocked)
                .help("Start a new Pocket Agent chat (⌘⌥N)")
                .accessibilityIdentifier("macNativeHome.newChatButton")
            }
            .padding(.top, 2)

            MacUsageView(
                appState: appState,
                usageStore: usageStore,
                profile: profile,
                selectedHostID: homeStore.selectedHostID,
                hostLabel: homeStore.selectedHostLabel,
                knownHosts: homeStore.hosts,
                observedSessionSpend: chatStore.observedSpendSummary
            )
            .padding(.top, 2)
        }
    }

    private var overviewSection: some View {
        let inboxCount = appState.attentionInboxStore.totalBadgeCount
        let needsYouCount = homeStore.pendingApprovals.count
        let runningCount = homeStore.sessions.filter { $0.isLive && $0.isBusy }.count
            + homeStore.plannerChats.filter(\.isBusy).count
        return Section("Overview") {
            Button {
                onOpenAttentionInbox(nil)
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: inboxCount > 0 ? "tray.full.fill" : "tray.full")
                        .font(.system(size: 12))
                        .foregroundStyle(appState.attentionInboxStore.approvals.isEmpty ? Color.accentColor : Color.red)
                        .frame(width: 14)
                    Text("Attention Inbox")
                        .font(.system(size: 13, weight: .medium))
                    Spacer(minLength: 4)
                    if inboxCount > 0 {
                        Text("\(inboxCount)")
                            .font(.system(size: 10.5, weight: .bold).monospacedDigit())
                            .foregroundStyle(.white)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 1)
                            .background(
                                appState.attentionInboxStore.approvals.isEmpty ? Color.accentColor : Color.red,
                                in: Capsule()
                            )
                    } else {
                        Text("⌘⇧I")
                            .font(.system(size: 11.5))
                            .foregroundStyle(.tertiary)
                    }
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(appState.isLocked)
            .accessibilityIdentifier("macNativeHome.attentionInboxRow")

            Button {
                router.openMissionControl()
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: "rectangle.split.3x1")
                        .font(.system(size: 12))
                        .foregroundStyle(needsYouCount > 0 ? Color.orange : Color.accentColor)
                        .frame(width: 14)
                    Text("Mission Control")
                        .font(.system(size: 13, weight: .medium))
                    Spacer(minLength: 4)
                    if needsYouCount > 0 {
                        Text("\(needsYouCount) waiting")
                            .font(.system(size: 10.5, weight: .bold).monospacedDigit())
                            .foregroundStyle(.white)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 1)
                            .background(Color.orange, in: Capsule())
                    } else if runningCount > 0 {
                        Text("\(runningCount) running")
                            .font(.system(size: 10.5, weight: .semibold).monospacedDigit())
                            .foregroundStyle(Color.accentColor)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 1)
                            .background(Color.accentColor.opacity(0.14), in: Capsule())
                    } else {
                        Text("⌘⇧M")
                            .font(.system(size: 11.5))
                            .foregroundStyle(.tertiary)
                    }
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(appState.isLocked)
            .accessibilityIdentifier("macNativeHome.missionControlRow")

            let failedCICount = appState.attentionInboxStore.ciFailures.count
            Button {
                guard AppLockPolicy.allowsOpsConsolePresentation(isLocked: appState.isLocked) else { return }
                onOpenOpsConsole(failedCICount > 0 ? .ciBuilds : .cron, homeStore.selectedHostID)
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: "clock.badge.checkmark")
                        .font(.system(size: 12))
                        .foregroundStyle(failedCICount > 0 ? Color.red : Color.accentColor)
                        .frame(width: 14)
                    Text("Ops Console")
                        .font(.system(size: 13, weight: .medium))
                    Spacer(minLength: 4)
                    if failedCICount > 0 {
                        Text("\(failedCICount) CI failed")
                            .font(.system(size: 10.5, weight: .bold).monospacedDigit())
                            .foregroundStyle(.white)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 1)
                            .background(Color.red, in: Capsule())
                    } else {
                        Text("⌘⌥O")
                            .font(.system(size: 11.5))
                            .foregroundStyle(.tertiary)
                    }
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(appState.isLocked)
            .accessibilityIdentifier("macNativeHome.opsConsoleRow")

            let browserHelpCount = max(
                appState.attentionInboxStore.browserHelps.count,
                homeStore.browsers.reduce(0) { $0 + $1.pendingHelp }
            )
            let activeBrowserCount = homeStore.browsers.filter { $0.state.isActive }.count
            Button {
                guard AppLockPolicy.allowsNativeBrowserPresentation(isLocked: appState.isLocked) else { return }
                onOpenBrowserPicker(homeStore.selectedHostID)
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: "globe")
                        .font(.system(size: 12))
                        .foregroundStyle(browserHelpCount > 0 ? Color.orange : Color.accentColor)
                        .frame(width: 14)
                    Text("Shared Browsers")
                        .font(.system(size: 13, weight: .medium))
                    Spacer(minLength: 4)
                    if browserHelpCount > 0 {
                        Text("\(browserHelpCount) help")
                            .font(.system(size: 10.5, weight: .bold).monospacedDigit())
                            .foregroundStyle(.white)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 1)
                            .background(Color.orange, in: Capsule())
                    } else if activeBrowserCount > 0 {
                        Text("\(activeBrowserCount) live")
                            .font(.system(size: 10.5, weight: .semibold).monospacedDigit())
                            .foregroundStyle(.green)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 1)
                            .background(Color.green.opacity(0.14), in: Capsule())
                    } else {
                        Text("⌘⌥B")
                            .font(.system(size: 11.5))
                            .foregroundStyle(.tertiary)
                    }
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(appState.isLocked)
            .accessibilityIdentifier("macNativeHome.sharedBrowsersRow")

            Button {
                guard AppLockPolicy.allowsVoiceModePresentation(isLocked: appState.isLocked) else { return }
                onOpenVoiceMode()
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: "waveform.circle")
                        .font(.system(size: 12))
                        .foregroundStyle(appState.audioCoordinator.hasActiveWebVoiceLease ? Color.green : Color.accentColor)
                        .frame(width: 14)
                    Text("Voice Mode")
                        .font(.system(size: 13, weight: .medium))
                    Spacer(minLength: 4)
                    if appState.audioCoordinator.hasActiveWebVoiceLease {
                        Text("Live")
                            .font(.system(size: 10.5, weight: .bold))
                            .foregroundStyle(.white)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 1)
                            .background(Color.green, in: Capsule())
                    } else {
                        Text("⌘⇧V")
                            .font(.system(size: 11.5))
                            .foregroundStyle(.tertiary)
                    }
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(appState.isLocked)
            .accessibilityIdentifier("macNativeHome.voiceModeRow")

            let pendingMeetingsCount = appState.meetingRecorder.pendingUploadCount(forProfileID: profile.id)
            Button {
                guard AppLockPolicy.allowsMeetingRecorderPresentation(isLocked: appState.isLocked) else { return }
                onOpenMeetingRecorder(homeStore.selectedHostID)
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: appState.meetingRecorder.isRecording ? "record.circle.fill" : "waveform.badge.mic")
                        .font(.system(size: 12))
                        .foregroundStyle(
                            appState.meetingRecorder.isRecording
                                ? Color.red
                                : (appState.meetingRecorder.isPaused ? Color.orange : Color.accentColor)
                        )
                        .frame(width: 14)
                    Text("Meeting Recorder")
                        .font(.system(size: 13, weight: .medium))
                    Spacer(minLength: 4)
                    if appState.meetingRecorder.isRecording {
                        Text(appState.meetingRecorder.formattedElapsedTotal)
                            .font(.system(size: 10.5, weight: .bold).monospacedDigit())
                            .foregroundStyle(.white)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 1)
                            .background(Color.red, in: Capsule())
                    } else if appState.meetingRecorder.isPaused {
                        Text("Paused")
                            .font(.system(size: 10.5, weight: .bold))
                            .foregroundStyle(.white)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 1)
                            .background(Color.orange, in: Capsule())
                    } else if pendingMeetingsCount > 0 {
                        Text("\(pendingMeetingsCount) pending")
                            .font(.system(size: 10.5, weight: .semibold).monospacedDigit())
                            .foregroundStyle(Color.accentColor)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 1)
                            .background(Color.accentColor.opacity(0.14), in: Capsule())
                    } else {
                        Text("⌘⌥R")
                            .font(.system(size: 11.5))
                            .foregroundStyle(.tertiary)
                    }
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(appState.isLocked)
            .accessibilityIdentifier("macNativeHome.meetingRecorderRow")

            if !effectiveVaults.isEmpty || !appState.attentionInboxStore.dueReviews.isEmpty {
                let dueCount = appState.attentionInboxStore.dueReviews.count
                Button {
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
                } label: {
                    HStack(spacing: 8) {
                        Image(systemName: "rectangle.stack.fill")
                            .font(.system(size: 12))
                            .foregroundStyle(Color.accentColor)
                            .frame(width: 14)
                        Text("Flashcard Study")
                            .font(.system(size: 13, weight: .medium))
                        Spacer(minLength: 4)
                        if dueCount > 0 {
                            Text("\(dueCount) due")
                                .font(.system(size: 10.5, weight: .bold).monospacedDigit())
                                .foregroundStyle(.white)
                                .padding(.horizontal, 6)
                                .padding(.vertical, 1)
                                .background(Color.accentColor, in: Capsule())
                        } else {
                            Text("⌘⇧L")
                                .font(.system(size: 11.5))
                                .foregroundStyle(.tertiary)
                        }
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(appState.isLocked)
                .accessibilityIdentifier("macNativeHome.flashcardsRow")
            }

            if appState.offlineNotesStore.isEnabled {
                Button {
                    guard AppLockPolicy.allowsNativeNotesPresentation(isLocked: appState.isLocked) else { return }
                    onOpenOfflineReader()
                } label: {
                    HStack(spacing: 8) {
                        Image(systemName: "book.pages")
                            .font(.system(size: 12))
                            .foregroundStyle(Color.accentColor)
                            .frame(width: 14)
                        Text("Offline Reader")
                            .font(.system(size: 13, weight: .medium))
                        Spacer(minLength: 4)
                        if appState.offlineNotesStore.stats.noteCount > 0 {
                            Text("\(appState.offlineNotesStore.stats.noteCount)")
                                .font(.system(size: 11.5).monospacedDigit())
                                .foregroundStyle(.secondary)
                        }
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(appState.isLocked)
                .accessibilityIdentifier("macNativeHome.offlineReaderRow")
            }
        }
    }

    private var sidebarFooterBar: some View {
        HStack(spacing: 8) {
            HStack(spacing: 5) {
                Circle()
                    .fill(warmupDotColor)
                    .frame(width: 6, height: 6)
                Text(warmupStatusLabel)
                    .font(.system(size: 11.5))
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }
            Spacer(minLength: 4)
            Button {
                onOpenGlobalSearch()
            } label: {
                Image(systemName: "doc.text.magnifyingglass")
                    .font(.system(size: 12))
            }
            .buttonStyle(.borderless)
            .disabled(appState.isLocked)
            .help("Global Search Transcripts & Notes (⌘⇧F)")
            .accessibilityLabel("Global Search")

            Button {
                let route = router.selectedTarget?.fullWebHashRoute
                    ?? FastPathRouteBuilder.homeHash(hostID: homeStore.selectedHostID)
                onOpenWebRoute(route, .fullWebView)
            } label: {
                Label("Full Web", systemImage: "safari")
                    .font(.system(size: 12, weight: .semibold))
            }
            .controlSize(.small)
            .disabled(appState.isLocked)
            .help("Switch to the pre-warmed full web view")
            .accessibilityIdentifier("macNativeHome.fullWebButton")
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
        .background(Color(nsColor: .controlBackgroundColor))
        .overlay(alignment: .top) {
            Divider()
        }
    }

    private var warmupDotColor: Color {
        if !appState.networkObserver.isOnline { return .orange }
        switch router.warmupState {
        case .ready: return .green
        case .warming: return .accentColor
        case .idle: return .secondary.opacity(0.6)
        }
    }

    private var warmupStatusLabel: String {
        if !appState.networkObserver.isOnline { return "Offline" }
        switch router.warmupState {
        case .ready: return "Web ready"
        case .warming: return "Warming web…"
        case .idle: return "Fast-Path"
        }
    }

    // MARK: - Sidebar Sections

    private var pendingApprovalsSection: some View {
        Section {
            ForEach(homeStore.filteredPendingApprovals) { item in
                approvalRow(item)
            }
        } header: {
            Label("Pending Approvals (\(homeStore.filteredPendingApprovals.count))", systemImage: "exclamationmark.shield.fill")
                .foregroundStyle(.orange)
                .accessibilityIdentifier("macNativeHome.section.approvals")
        }
    }

    private func approvalRow(_ item: FleetPendingApprovalItem) -> some View {
        let isBusy = homeStore.inFlightActionIDs.contains(item.id)
        let isExpanded = expandedApprovalIDs.contains(item.id)
        return VStack(alignment: .leading, spacing: 6) {
            Button {
                router.selectNativeTarget(item.nativeChatTarget)
            } label: {
                HStack(spacing: 8) {
                    Circle()
                        .fill(Color.orange)
                        .frame(width: 8, height: 8)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(item.title)
                            .font(.system(size: 13, weight: .semibold))
                            .lineLimit(1)
                        HStack(spacing: 5) {
                            Text(item.subtitle)
                                .font(.system(size: 11.5))
                                .foregroundStyle(.secondary)
                            if let badge = HostColorTagResolver.resolveBadge(
                                for: profile,
                                hostID: item.hostID,
                                hostLabel: item.hostLabel
                            ) {
                                MacHostColorBadgePill(badge: badge, compact: true)
                            } else if let host = item.hostLabel {
                                Text("· \(host)")
                                    .font(.system(size: 11.5))
                                    .foregroundStyle(.secondary)
                            }
                            if let toolName = item.toolName, !toolName.isEmpty {
                                Text(toolName)
                                    .font(.system(size: 11, design: .monospaced))
                                    .padding(.horizontal, 4)
                                    .padding(.vertical, 1)
                                    .background(Color(nsColor: .controlBackgroundColor), in: RoundedRectangle(cornerRadius: 3))
                            }
                        }
                    }
                    Spacer()
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if let preview = item.inputPreview, !preview.isEmpty {
                let needsToggle = preview.count > 120 || preview.contains("\n")
                VStack(alignment: .leading, spacing: 3) {
                    if isExpanded || !needsToggle {
                        ScrollView(.vertical) {
                            Text(preview)
                                .font(.system(size: 11, design: .monospaced))
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .textSelection(.enabled)
                        }
                        .frame(maxHeight: needsToggle ? 150 : 72)
                        .padding(5)
                        .background(Color(nsColor: .textBackgroundColor), in: RoundedRectangle(cornerRadius: 5))
                    } else {
                        Text(preview)
                            .font(.system(size: 11, design: .monospaced))
                            .lineLimit(2)
                            .padding(5)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(Color(nsColor: .textBackgroundColor), in: RoundedRectangle(cornerRadius: 5))
                    }
                    if needsToggle {
                        Button(isExpanded ? "Hide full command" : "Show full command") {
                            if isExpanded {
                                expandedApprovalIDs.remove(item.id)
                            } else {
                                expandedApprovalIDs.insert(item.id)
                            }
                        }
                        .buttonStyle(.plain)
                        .font(.system(size: 10.5, weight: .semibold))
                        .foregroundStyle(Color.accentColor)
                    }
                }
            } else if item.isPreviewLoaded {
                Text("No tool arguments")
                    .font(.system(size: 11, design: .monospaced))
                    .foregroundStyle(.secondary)
            }

            if item.isInputTruncated {
                Text("Command truncated (>16 KB) — inspect in Full Web before allowing.")
                    .font(.system(size: 11.5))
                    .foregroundStyle(.orange)
            } else if !item.isPreviewLoaded && item.canDecideDirectly && !item.hasQuestions {
                Text("Open chat or Full Web to inspect command before allowing.")
                    .font(.system(size: 11.5))
                    .foregroundStyle(.secondary)
            }

            if let browserReq = item.browserHelpOpenRequest {
                VStack(alignment: .leading, spacing: 4) {
                    if let reason = item.browserHelpReason, !reason.isEmpty {
                        Text(reason)
                            .font(.system(size: 11.5))
                            .foregroundStyle(.secondary)
                    }
                    HStack(spacing: 6) {
                        Button {
                            guard AppLockPolicy.allowsNativeBrowserPresentation(isLocked: appState.isLocked) else { return }
                            onOpenBrowser(browserReq)
                        } label: {
                            Label("Take Over Browser", systemImage: "cursorarrow.click.2")
                                .font(.system(size: 10.5, weight: .semibold))
                        }
                        .controlSize(.mini)
                        .buttonStyle(.borderedProminent)
                        .tint(.orange)
                        .disabled(appState.isLocked)
                        .accessibilityIdentifier("macNativeHome.approval.takeOverBrowser.\(item.sessionID)")

                        Button {
                            onOpenWebRoute(browserReq.fullWebHashRoute, .fullWebView)
                        } label: {
                            Label("Full Web", systemImage: "safari")
                                .font(.system(size: 10.5, weight: .medium))
                        }
                        .controlSize(.mini)
                        .buttonStyle(.bordered)
                        .disabled(appState.isLocked)
                    }
                }
            } else {
                HStack(spacing: 6) {
                    if !item.canDecideDirectly || item.hasQuestions {
                        Button("Review in Full Web") {
                            onOpenWebRoute(item.route, .fullWebView)
                        }
                        .controlSize(.mini)
                        .buttonStyle(.bordered)
                    } else if !item.allowsInlineApproval {
                        Button("Deny", role: .destructive) {
                            resolveHomeApproval(item: item, allow: false)
                        }
                        .controlSize(.mini)
                        .buttonStyle(.bordered)
                        .tint(.red)
                        .disabled(isBusy || appState.isLocked)

                        Button("Full Web") {
                            onOpenWebRoute(item.route, .fullWebView)
                        }
                        .controlSize(.mini)
                        .buttonStyle(.borderedProminent)
                    } else {
                        Button("Allow") {
                            resolveHomeApproval(item: item, allow: true)
                        }
                        .controlSize(.mini)
                        .buttonStyle(.borderedProminent)
                        .tint(.green)
                        .disabled(isBusy || appState.isLocked)

                        Button("Deny", role: .destructive) {
                            resolveHomeApproval(item: item, allow: false)
                        }
                        .controlSize(.mini)
                        .buttonStyle(.bordered)
                        .tint(.red)
                        .disabled(isBusy || appState.isLocked)
                    }
                    Spacer()
                    if isBusy {
                        ProgressView().controlSize(.mini)
                    }
                }
            }
        }
        .padding(.vertical, 4)
        .accessibilityIdentifier("macNativeHome.approval.\(item.sessionID)")
    }

    private func resolveHomeApproval(item: FleetPendingApprovalItem, allow: Bool) {
        guard !appState.isLocked else { return }
        Task { @MainActor in
            let outcome = await homeStore.resolveApproval(
                itemID: item.id,
                allow: allow,
                explicitUserAction: true,
                profile: profile
            )
            switch outcome {
            case .resolved(let approvalID, _), .alreadyResolved(let approvalID):
                notifyApprovalResolved(approvalID)
            case .requiresInApp(let route):
                onOpenWebRoute(route, .fullWebView)
            case .needsReauth, .deniedWhileLocked, .requiresExplicitUserAction, .notPending, .staleGeneration, .failed:
                break
            }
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
                        Task { @MainActor in
                            await homeStore.selectHost(host.id, profile: profile)
                        }
                    } label: {
                        Label(
                            FleetSessionRowFormatter.hostMenuLabel(for: host),
                            systemImage: isSelected ? "checkmark" : (host.online ? "circle.fill" : "circle")
                        )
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
            } label: {
                HStack(spacing: 7) {
                    Circle()
                        .fill((activeHost?.online ?? false) ? Color.green : Color.secondary.opacity(0.45))
                        .frame(width: 8, height: 8)
                    Text(activeHost?.label ?? "Select Host")
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(.primary)
                        .lineLimit(1)
                    if let activeHost, let hostTag = profile.hostColorTags[activeHost.id] {
                        MacHostColorBadgePill(tag: hostTag, label: hostTag.displayName, compact: true)
                    }
                    if let activeHost, activeHost.runningCount > 0 {
                        Text("· \(activeHost.runningCount) running")
                            .font(.system(size: 11.5))
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    } else if let activeHost, !activeHost.online {
                        Text("· Offline")
                            .font(.system(size: 11.5))
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    }
                    Spacer(minLength: 4)
                    if otherApprovals > 0 {
                        Text("\(otherApprovals)")
                            .font(.system(size: 10.5, weight: .bold).monospacedDigit())
                            .foregroundStyle(.white)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 1)
                            .background(Color.orange, in: Capsule())
                    }
                    Image(systemName: "chevron.up.chevron.down")
                        .font(.system(size: 10.5, weight: .semibold))
                        .foregroundStyle(.secondary)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 7)
                .background(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .fill(Color(nsColor: .controlBackgroundColor).opacity(0.88))
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .strokeBorder(Color.primary.opacity(0.08), lineWidth: 1)
                )
                .contentShape(Rectangle())
            }
            .menuStyle(.borderlessButton)
            .menuIndicator(.hidden)
            .listRowInsets(EdgeInsets(top: 4, leading: 8, bottom: 2, trailing: 8))
            .help(
                otherApprovals > 0
                    ? "Switch Hub host (\(otherApprovals) pending approval(s) on other hosts)"
                    : "Switch Hub host"
            )
            .accessibilityIdentifier("macNativeHome.hostSwitcher")
        }
    }

    private var autoApproveHeaderBadge: some View {
        HStack(spacing: 3) {
            Image(systemName: "bolt.shield.fill")
                .font(.system(size: 10))
            Text("Auto-approve")
                .font(.system(size: 10.5, weight: .semibold))
        }
        .foregroundStyle(.orange)
        .padding(.horizontal, 6)
        .padding(.vertical, 1.5)
        .background(Color.orange.opacity(0.12), in: Capsule())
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
        }
    }

    @ViewBuilder
    private func codingSessionRow(
        _ session: FleetSessionItem,
        shortWorkspace: String,
        showAutoApproveShield: Bool,
        nowMs: Int64
    ) -> some View {
        let relativeTime = FleetSessionRowFormatter.compactRelativeTime(fromMs: session.updatedAtMs, nowMs: nowMs)
        let subtitle = FleetSessionRowFormatter.sessionSubtitle(
            shortWorkspace: shortWorkspace,
            agent: session.agent,
            displayName: session.agentDisplayName
        )
        let rowBody = HStack(spacing: 8) {
            sessionStatusDot(
                isLive: session.isLive,
                isBusy: session.isBusy,
                awaitingApproval: session.awaitingApproval,
                unread: session.unread
            )
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 4) {
                    if session.pinned {
                        Image(systemName: "pin.fill")
                            .font(.system(size: 11.5))
                            .foregroundStyle(Color.accentColor)
                    }
                    Text(session.displayTitle)
                        .font(.system(size: 13, weight: .medium))
                        .lineLimit(1)
                        .layoutPriority(1)
                    Spacer(minLength: 4)
                    if !relativeTime.isEmpty {
                        Text(relativeTime)
                            .font(.system(size: 11.5).monospacedDigit())
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                            .fixedSize()
                    }
                }
                HStack(spacing: 4) {
                    Text(subtitle)
                        .font(.system(size: 11.5))
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                    if showAutoApproveShield {
                        Spacer(minLength: 2)
                        Image(systemName: "bolt.shield.fill")
                            .font(.system(size: 11))
                            .foregroundStyle(.orange)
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
                    router.selectNativeTarget(target)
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
            .help(FleetSessionRowFormatter.sessionTooltip(for: session))
            .accessibilityIdentifier("macNativeHome.session.\(session.sessionID)")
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
        let relativeTime = FleetSessionRowFormatter.compactRelativeTime(fromMs: shell.updatedAtMs, nowMs: nowMs)
        let rowContent = HStack(spacing: 8) {
            Image(systemName: "terminal.fill")
                .font(.system(size: 12))
                .foregroundStyle(shell.isLive ? .green : .secondary)
                .frame(width: 14)
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 4) {
                    if shell.pinned {
                        Image(systemName: "pin.fill")
                            .font(.system(size: 11.5))
                            .foregroundStyle(Color.accentColor)
                    }
                    Text(shell.displayTitle)
                        .font(.system(size: 13, weight: .medium))
                        .lineLimit(1)
                        .layoutPriority(1)
                    Spacer(minLength: 4)
                    if !relativeTime.isEmpty {
                        Text(relativeTime)
                            .font(.system(size: 11.5).monospacedDigit())
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                            .fixedSize()
                    }
                }
                HStack(spacing: 4) {
                    Text(
                        shortWorkspace.isEmpty
                            ? (useNative ? "Native Terminal" : "Terminal (Web)")
                            : "\(shortWorkspace) · \(useNative ? "Native PTY" : "Terminal")"
                    )
                    .font(.system(size: 11.5))
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    if !useNative {
                        Spacer(minLength: 2)
                        Image(systemName: "arrow.up.right.square")
                            .font(.system(size: 11.5))
                            .foregroundStyle(.secondary)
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
                    Label("Stop", systemImage: "stop.circle")
                }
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
                    Label("Stop Session…", systemImage: "stop.circle")
                }
            }
        }
        .help(FleetSessionRowFormatter.sessionTooltip(for: shell))
        .accessibilityIdentifier("macNativeHome.terminal.\(shell.sessionID)")
    }

    private var pocketAgentsSection: some View {
        let partition = homeStore.partitionedPlannerChats
        let autoApproveMode = FleetSessionRowFormatter.autoApproveDisclosure(
            flags: homeStore.plannerChats.map(\.skipToolApprovalsEnabled)
        )
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)

        return Section {
            ForEach(partition.regular) { chat in
                plannerChatRow(
                    chat,
                    showAutoApproveShield: autoApproveMode == .perRow && chat.skipToolApprovalsEnabled,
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
                            nowMs: nowMs
                        )
                    }
                } label: {
                    HStack(spacing: 6) {
                        Image(systemName: "clock.arrow.circlepath")
                            .font(.system(size: 12))
                            .foregroundStyle(.secondary)
                        Text("Scheduled")
                            .font(.system(size: 13, weight: .medium))
                        Text("\(partition.scheduled.count)")
                            .font(.system(size: 10.5, weight: .semibold).monospacedDigit())
                            .foregroundStyle(.secondary)
                            .padding(.horizontal, 5)
                            .padding(.vertical, 1)
                            .background(Color.primary.opacity(0.07), in: Capsule())
                        if partition.scheduledApprovalCount > 0 {
                            Circle()
                                .fill(Color.orange)
                                .frame(width: 6, height: 6)
                        } else if partition.scheduledBusyCount > 0 {
                            Circle()
                                .fill(Color.accentColor)
                                .frame(width: 6, height: 6)
                        }
                        Spacer(minLength: 4)
                    }
                }
                .accessibilityIdentifier("macNativeHome.planner.scheduledFolder")
            }
        } header: {
            HStack(spacing: 6) {
                Text("Pocket Agents")
                Spacer(minLength: 4)
                if autoApproveMode == .sectionHeader {
                    autoApproveHeaderBadge
                }
            }
        }
    }

    @ViewBuilder
    private func plannerChatRow(
        _ chat: FleetPlannerChatItem,
        showAutoApproveShield: Bool,
        nowMs: Int64
    ) -> some View {
        let relativeTime = FleetSessionRowFormatter.compactRelativeTime(fromMs: chat.lastActivityAtMs, nowMs: nowMs)
        NavigationLink(value: chat.nativeChatTarget) {
                    HStack(spacing: 8) {
                        plannerStatusDot(
                            isBusy: chat.isBusy,
                            awaitingApproval: chat.awaitingApproval,
                            unread: chat.unread
                        )
                        VStack(alignment: .leading, spacing: 2) {
                            HStack(spacing: 4) {
                                if chat.pinned {
                                    Image(systemName: "pin.fill")
                                        .font(.system(size: 11.5))
                                        .foregroundStyle(Color.accentColor)
                                }
                                Text(chat.displayTitle)
                                    .font(.system(size: 13, weight: .medium))
                                    .lineLimit(1)
                                    .layoutPriority(1)
                                Spacer(minLength: 4)
                                if !relativeTime.isEmpty {
                                    Text(relativeTime)
                                        .font(.system(size: 11.5).monospacedDigit())
                                        .foregroundStyle(.secondary)
                                        .lineLimit(1)
                                        .fixedSize()
                                }
                            }
                            HStack(spacing: 4) {
                                Text(chat.workspaceName)
                                    .font(.system(size: 11.5))
                                    .foregroundStyle(.secondary)
                                    .lineLimit(1)
                                if showAutoApproveShield {
                                    Spacer(minLength: 2)
                                    Image(systemName: "bolt.shield.fill")
                                        .font(.system(size: 11))
                                        .foregroundStyle(.orange)
                                        .accessibilityLabel("Auto-approve enabled")
                                }
                            }
                        }
                    }
                    .padding(.vertical, 2)
                }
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
                        router.selectNativeTarget(chat.nativeChatTarget)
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
                            onOpenDiffViewer(diffReq, chat.nativeChatTarget)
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
                .accessibilityIdentifier("macNativeHome.planner.\(chat.chatID)")
    }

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
                        .foregroundStyle(.orange)
                    VStack(alignment: .leading, spacing: 1) {
                        Text(hasConflict ? "Unsaved Note Conflict" : "Unsaved Note Draft")
                            .font(.system(size: 12, weight: .semibold))
                        Text(draftSummary)
                            .font(.system(size: 11.5))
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
        notesStore.bumpOpenNoteRequestNonce()
        router.selectNativeTarget(.notesVault(
            vaultID: vaultID,
            hostID: hostID,
            name: vaultName,
            initialNotePath: notePath
        ))
    }

    private var notesVaultsSection: some View {
        Section("Notes Vaults") {
            ForEach(effectiveVaults) { vault in
                let target = FastPathTargetSelection.notesVault(
                    vaultID: vault.vaultID,
                    hostID: vault.hostID,
                    name: vault.name
                )
                NavigationLink(value: target) {
                    HStack(spacing: 8) {
                        Image(systemName: "book.closed.fill")
                            .font(.system(size: 12))
                            .foregroundStyle(Color.accentColor)
                            .frame(width: 14)
                        Text(vault.name)
                            .font(.system(size: 13, weight: .medium))
                            .lineLimit(1)
                        Spacer(minLength: 4)
                        Text("Reader")
                            .font(.system(size: 11.5))
                            .foregroundStyle(.secondary)
                    }
                    .padding(.vertical, 2)
                }
                .contextMenu {
                    Button {
                        router.selectNativeTarget(target)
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
                        Label("Flashcard Study", systemImage: "rectangle.stack.fill")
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
                .accessibilityIdentifier("macNativeHome.vault.\(vault.vaultID)")
            }
        }
    }

    private var filteredDocWorkspaces: [NativeDocWorkspace] {
        docWorkspacesStore.filteredWorkspaces(matching: homeStore.searchQuery)
    }

    private var docWorkspacesSection: some View {
        Section("Document Workspaces") {
            ForEach(filteredDocWorkspaces) { ws in
                let target = FastPathTargetSelection.docWorkspace(
                    workspaceID: ws.workspaceID,
                    hostID: ws.hostID,
                    name: ws.name
                )
                NavigationLink(value: target) {
                    HStack(spacing: 8) {
                        Image(systemName: "doc.on.doc.fill")
                            .font(.system(size: 12))
                            .foregroundStyle(Color.accentColor)
                            .frame(width: 14)
                        VStack(alignment: .leading, spacing: 1) {
                            Text(ws.name)
                                .font(.system(size: 13, weight: .medium))
                                .lineLimit(1)
                            if !ws.path.isEmpty {
                                Text(ws.path)
                                    .font(.system(size: 11, design: .monospaced))
                                    .foregroundStyle(.secondary)
                                    .lineLimit(1)
                                    .truncationMode(.middle)
                            }
                        }
                        Spacer(minLength: 4)
                    }
                    .padding(.vertical, 2)
                }
                .contextMenu {
                    Button {
                        router.selectNativeTarget(target)
                    } label: {
                        Label("Browse Documents", systemImage: "doc.on.doc")
                    }
                    Button {
                        onOpenWebRoute(target.fullWebHashRoute, .fullWebView)
                    } label: {
                        Label("Open Full Web", systemImage: "safari")
                    }
                }
                .accessibilityIdentifier("macNativeHome.docWorkspace.\(ws.workspaceID)")
            }
        }
    }

    private var sharedBrowsersSection: some View {
        Section {
            ForEach(homeStore.filteredBrowsers) { browser in
                Button {
                    guard AppLockPolicy.allowsNativeBrowserPresentation(isLocked: appState.isLocked) else { return }
                    onOpenBrowser(browser.openRequest)
                } label: {
                    HStack(spacing: 8) {
                        Image(systemName: "globe")
                            .font(.system(size: 12))
                            .foregroundStyle(browser.pendingHelp > 0 ? Color.orange : (browser.state.isActive ? Color.green : Color.secondary))
                            .frame(width: 14)
                        VStack(alignment: .leading, spacing: 1) {
                            HStack(spacing: 5) {
                                Text(browser.label)
                                    .font(.system(size: 13, weight: .medium))
                                    .lineLimit(1)
                                if browser.pendingHelp > 0 {
                                    Text("Needs Help")
                                        .font(.system(size: 10.5, weight: .bold))
                                        .foregroundStyle(.white)
                                        .padding(.horizontal, 5)
                                        .padding(.vertical, 1)
                                        .background(Color.orange, in: Capsule())
                                }
                            }
                            Text("\(browser.state.displayLabel) · Shared Chromium")
                                .font(.system(size: 11.5))
                                .foregroundStyle(.secondary)
                                .lineLimit(1)
                        }
                        Spacer(minLength: 4)
                    }
                    .padding(.vertical, 2)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(appState.isLocked)
                .contextMenu {
                    Button {
                        onOpenBrowser(browser.openRequest)
                    } label: {
                        Label("Open Native Browser", systemImage: "cursorarrow.click.2")
                    }
                    Button {
                        onOpenWebRoute(browser.openRequest.fullWebHashRoute, .fullWebView)
                    } label: {
                        Label("Open Full Web", systemImage: "safari")
                    }
                    Button {
                        onOpenInNewWindow(browser.openRequest.fullWebHashRoute)
                    } label: {
                        Label("Open in New Window", systemImage: "rectangle.badge.plus")
                    }
                }
                .accessibilityIdentifier("macNativeHome.browser.\(browser.id)")
            }
        } header: {
            Text("Shared Browsers")
                .accessibilityIdentifier("macNativeHome.section.browsers")
        }
    }

    private var projectsSection: some View {
        Section("Projects") {
            ForEach(homeStore.filteredProjects) { project in
                projectRow(project)
            }
        }
    }

    private func projectRow(_ project: FleetProjectItem) -> some View {
        let isExpanded = expandedProjectIDs.contains(project.id)
        return VStack(alignment: .leading, spacing: 4) {
            Button {
                if project.chats.isEmpty {
                    onOpenWebRoute(project.composeHashRoute, .compose)
                } else if isExpanded {
                    expandedProjectIDs.remove(project.id)
                } else {
                    expandedProjectIDs.insert(project.id)
                }
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: project.isGitRepo ? "folder.badge.gearshape" : "folder.fill")
                        .font(.system(size: 12))
                        .foregroundStyle(Color.accentColor)
                        .frame(width: 14)
                    VStack(alignment: .leading, spacing: 1) {
                        Text(project.name)
                            .font(.system(size: 13, weight: .medium))
                            .lineLimit(1)
                        HStack(spacing: 5) {
                            if let branch = project.gitBranch, !branch.isEmpty {
                                Label(branch, systemImage: "arrow.triangle.branch")
                                    .font(.system(size: 11, design: .monospaced))
                                    .foregroundStyle(gitStatusColor(project.gitStatus))
                                    .lineLimit(1)
                            } else {
                                Text(project.workspaceLabel)
                                    .font(.system(size: 11.5))
                                    .foregroundStyle(.secondary)
                                    .lineLimit(1)
                            }
                            if project.liveChatCount > 0 {
                                Text("· \(project.liveChatCount) live")
                                    .font(.system(size: 10.5, weight: .semibold))
                                    .foregroundStyle(.green)
                            }
                        }
                    }
                    Spacer(minLength: 4)
                    if !project.chats.isEmpty {
                        Text("\(project.chats.count)")
                            .font(.system(size: 11.5).monospacedDigit())
                            .foregroundStyle(.secondary)
                        Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                            .font(.system(size: 11.5))
                            .foregroundStyle(.secondary)
                    }
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .contextMenu {
                Button {
                    onOpenNewSession(.codingSession, project.hostID ?? homeStore.selectedHostID, project.cwd)
                } label: {
                    Label("New Coding Session…", systemImage: "plus.circle.fill")
                }
                Button {
                    onOpenWebRoute(project.composeHashRoute, .compose)
                } label: {
                    Label("New Session in Full Web", systemImage: "plus.circle")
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

            if isExpanded {
                ForEach(project.chats.prefix(12)) { chatRef in
                    projectChatRow(chatRef)
                }
            }
        }
        .padding(.vertical, 2)
        .accessibilityIdentifier("macNativeHome.project.\(project.name)")
    }

    @ViewBuilder
    private func projectChatRow(_ ref: FleetProjectChatRef) -> some View {
        let content = HStack(spacing: 7) {
            sessionStatusDot(
                isLive: ref.isLive,
                isBusy: ref.isBusy,
                awaitingApproval: ref.awaitingApproval,
                unread: ref.unread
            )
            VStack(alignment: .leading, spacing: 1) {
                Text(ref.title)
                    .font(.system(size: 12, weight: .medium))
                    .lineLimit(1)
                Text(ref.agentDisplayName)
                    .font(.system(size: 11.5))
                    .foregroundStyle(.secondary)
            }
            Spacer(minLength: 4)
        }
        .padding(.vertical, 1)
        .padding(.leading, 18)

        if let target = ref.nativeChatTarget {
            NavigationLink(value: target) {
                content
            }
            .contextMenu {
                Button {
                    router.selectNativeTarget(target)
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
        } else if router.shouldUseNativeTerminal, let termTarget = ref.nativeTerminalTarget {
            NavigationLink(value: termTarget) {
                content
            }
            .contextMenu {
                Button {
                    router.selectNativeTarget(termTarget)
                } label: {
                    Label("Open Native Terminal", systemImage: "terminal.fill")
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
                        router.selectNativeTarget(termTarget)
                    } label: {
                        Label("Open Native Terminal", systemImage: "terminal.fill")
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
        }
    }

    // MARK: - Detail Column

    @ViewBuilder
    private var detailColumn: some View {
        if let target = router.selectedTarget, !appState.isLocked {
            switch target {
            case .plannerChat, .codingSession, .conversation:
                MacNativeChatView(
                    appState: appState,
                    chatStore: chatStore,
                    profile: profile,
                    target: target,
                    isInspectorOpen: isInspectorOpen,
                    projects: homeStore.projects,
                    onOpenFullWebView: { hashRoute in
                        onOpenWebRoute(hashRoute, .fullWebView)
                    },
                    onOpenDiffViewer: { diffReq in
                        onOpenDiffViewer(diffReq, target)
                    },
                    onOpenBrowser: { browserReq in
                        onOpenBrowser(browserReq)
                    },
                    onOpenFilesInspector: {
                        if let fileReq = MacOpsPolicy.resolveFileBrowserRequest(for: target) {
                            onOpenFileBrowser(fileReq)
                        } else {
                            onOpenFilesInspector()
                        }
                    },
                    onOpenFilePath: { relativePath in
                        if let baseReq = MacOpsPolicy.resolveFileBrowserRequest(for: target) {
                            onOpenFileBrowser(FileBrowserOpenRequest(
                                source: baseReq.source,
                                initialPath: relativePath
                            ))
                        } else {
                            onOpenFilesInspector()
                        }
                    },
                    onSelectTarget: { nextTarget in
                        router.selectNativeTarget(nextTarget)
                    },
                    onOpenDocWorkspace: { wsID, wsName in
                        router.selectNativeTarget(.docWorkspace(
                            workspaceID: wsID,
                            hostID: target.hostID,
                            name: wsName
                        ))
                    },
                    onOpenVoiceMode: onOpenVoiceMode,
                    onSessionStopped: {
                        Task { @MainActor in
                            await homeStore.refresh(for: profile)
                            await appState.refreshAll()
                        }
                    },
                    onToggleInspector: onToggleInspector,
                    onToast: onToast,
                    onApprovalResolved: { approvalID in
                        notifyApprovalResolved(approvalID)
                        Task { @MainActor in
                            await homeStore.refresh(for: profile)
                        }
                    },
                    onTurnCompleted: onTurnCompleted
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
                MacNativeTerminalView(
                    appState: appState,
                    terminalStore: terminalStore,
                    macroStore: .shared,
                    profile: profile,
                    sessionID: sessionID,
                    hostID: hostID,
                    initialTitle: title,
                    agentDisplayName: agentDisplayName,
                    cwd: cwd,
                    isLive: isLive,
                    adopted: adopted,
                    skipPermissionsEnabled: skipPermissionsEnabled,
                    isInspectorOpen: isInspectorOpen,
                    onOpenWebFallback: { hashRoute in
                        onOpenWebRoute(hashRoute, .terminal)
                    },
                    onOpenDiffViewer: { diffReq in
                        onOpenDiffViewer(diffReq, target)
                    },
                    onOpenFilesInspector: {
                        if let fileReq = MacOpsPolicy.resolveFileBrowserRequest(for: target) {
                            onOpenFileBrowser(fileReq)
                        } else {
                            onOpenFilesInspector()
                        }
                    },
                    onToggleInspector: onToggleInspector,
                    onToast: onToast,
                    onSessionStopped: {
                        Task { @MainActor in
                            await homeStore.refresh(for: profile)
                            await appState.refreshAll()
                        }
                    }
                )
                .id(target.id)

            case .notesVault(let vaultID, let hostID, let name, let initialNotePath):
                MacNotesBrowserView(
                    appState: appState,
                    notesStore: notesStore,
                    editorStore: noteEditorStore,
                    annotationsStore: annotationsStore,
                    bridgeController: bridgeController,
                    profile: profile,
                    vaultID: vaultID,
                    vaultName: name,
                    hostID: hostID,
                    initialNotePath: initialNotePath,
                    isPresentedAsSheet: false,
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
                .id(target.id)

            case .docWorkspace(let workspaceID, let hostID, let name):
                MacDocWorkspacesView(
                    appState: appState,
                    docsStore: docWorkspacesStore,
                    profile: profile,
                    workspaceID: workspaceID,
                    workspaceName: name,
                    hostID: hostID,
                    isPresentedAsSheet: false,
                    onOpenWebHome: {
                        onOpenWebRoute(target.fullWebHashRoute, .fullWebView)
                    }
                )
                .id(target.id)
            }
        } else {
            emptyDetailView
        }
    }

    private var emptyDetailView: some View {
        let runningCount = homeStore.sessions.filter { $0.isLive && $0.isBusy }.count
            + homeStore.plannerChats.filter(\.isBusy).count
        let approvalCount = homeStore.pendingApprovals.count

        return VStack(spacing: 14) {
            Image(systemName: "bolt.horizontal.circle")
                .font(.system(size: 38, weight: .medium))
                .foregroundStyle(Color.accentColor)

            VStack(spacing: 4) {
                Text(profile.name)
                    .font(.title3.weight(.semibold))
                Text(
                    approvalCount > 0
                        ? "\(approvalCount) pending approval\(approvalCount == 1 ? "" : "s") · \(runningCount) running"
                        : "\(homeStore.sessions.count) session\(homeStore.sessions.count == 1 ? "" : "s") · \(homeStore.plannerChats.count) Pocket Agent chat\(homeStore.plannerChats.count == 1 ? "" : "s")"
                )
                .font(.system(size: 13))
                .foregroundStyle(approvalCount > 0 ? .orange : .secondary)
            }

            Text("Select a Pocket Agent chat, coding session, PTY terminal, or Notes vault from the sidebar, or switch to Full Web anytime.")
                .font(.system(size: 12))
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
                    Label("Mission Control", systemImage: "rectangle.split.3x1")
                }
                .buttonStyle(.bordered)
                .disabled(appState.isLocked)

                Button {
                    onOpenAttentionInbox(nil)
                } label: {
                    Label("Attention Inbox", systemImage: "tray.full")
                }
                .buttonStyle(.bordered)
                .disabled(appState.isLocked)

                Button {
                    onOpenWebRoute(
                        FastPathRouteBuilder.homeHash(hostID: homeStore.selectedHostID),
                        .fullWebView
                    )
                } label: {
                    Label("Full Web", systemImage: "safari")
                }
                .buttonStyle(.bordered)
                .disabled(appState.isLocked)
            }
        }
        .padding(32)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Color(nsColor: .textBackgroundColor))
    }

    // MARK: - Status Dots & Helpers

    private func sessionStatusDot(
        isLive: Bool,
        isBusy: Bool,
        awaitingApproval: Bool,
        unread: Bool
    ) -> some View {
        let color: Color
        if awaitingApproval {
            color = .orange
        } else if isBusy {
            color = .accentColor
        } else if isLive {
            color = .green
        } else if unread {
            color = .blue
        } else {
            color = .secondary.opacity(0.45)
        }
        return Circle()
            .fill(color)
            .frame(width: 8, height: 8)
    }

    private func plannerStatusDot(
        isBusy: Bool,
        awaitingApproval: Bool,
        unread: Bool
    ) -> some View {
        let color: Color
        if awaitingApproval {
            color = .orange
        } else if isBusy {
            color = .accentColor
        } else if unread {
            color = .blue
        } else {
            color = .secondary.opacity(0.5)
        }
        return Circle()
            .fill(color)
            .frame(width: 8, height: 8)
    }

    private func gitStatusColor(_ status: String?) -> Color {
        guard let status = status?.lowercased(), !status.isEmpty else { return .secondary }
        if status.contains("dirty") || status.contains("modified") || status.contains("conflict") {
            return .orange
        }
        return .secondary
    }
}
#endif
