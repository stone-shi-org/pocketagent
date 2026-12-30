#if os(macOS)
import AppKit
import Foundation
import PocketAgentCore
import SwiftUI

/// Native macOS 14+ Docked Side-by-Side Workspace Inspector pane (PA-401, PA-434).
///
/// Hosts all five inspector tabs inside `MacShellWindowView` (docked or as a sheet
/// in narrow windows) using shared Foundation-only `PocketAgentCoreMac` clients & stores:
/// - **Info**: Quiet session details, usage meters, background tasks, changed files,
///   standing notices, and Pocket Agent workspace / Gemini Live / parent-chat controls.
/// - **Changes (Diff)**: Live Git Diff (`SessionDiffAPIClient` + `GitDiffParser`) with
///   line-level **Ask Agent** pre-filling the adjacent composer via
///   `pocketagent:native-diff-ask-agent` (pre-fill only, NEVER auto-sends).
/// - **Files**: Workspace File Browser & syntax-highlighted Code Reader
///   (`NativeFileBrowserStore` + `CodeReaderSyntaxHighlighter`) with line-tap
///   **Ask Agent** pre-fill (never auto-sends).
/// - **Artifacts**: Session / Planner artifacts list (`SessionDiffAPIClient.fetchArtifacts`)
///   opening same-origin previews into an ephemeral temp directory cleaned on dismiss/logout.
/// - **Terminal**: Paired PTY Terminal (`NativeTerminalStore` + `NativeTerminalClient`
///   + `NativeSessionLauncherClient`) attaching to an existing shell in the same
///   project/worktree or starting a new shell (`skipPermissions: false`).
///
/// Strictly memory-only: all session metadata, diff, file, terminal, and artifact buffers
/// wipe immediately on App Lock, logout (`appState.authLogoutSequence` /
/// `isAuthenticated == false`), server switch (`profile.id` change), server deletion,
/// or inspector close. All host/session transitions route through `MacInspectorSessionState`
/// with monotonic generation tokens so stale or cross-server responses are strictly discarded.
public struct MacWorkspaceInspectorView: View {
    @ObservedObject var appState: MacAppState
    @ObservedObject var inspectorStore: WorkspaceInspectorStore
    @ObservedObject var bridgeController: MacShellWindowBridgeController
    @ObservedObject var chatStore: NativeChatStore
    @ObservedObject var usageStore: NativeUsageStore
    @ObservedObject var homeStore: NativeHomeStore

    public let profile: ServerProfile
    public let isSheet: Bool
    public let onOpenWorktreeManager: (String?) -> Void
    public let onOpenFullDiffViewer: (DiffViewerOpenRequest) -> Void
    public let onOpenFullFileBrowser: (FileBrowserOpenRequest) -> Void
    public let onOpenRouteInWindow: (String) -> Void
    public let onSelectTarget: ((FastPathTargetSelection) -> Void)?
    public let onOpenDocWorkspace: ((String, String, String?) -> Void)?
    public let onOpenVoiceMode: (() -> Void)?
    public let onOpenBrowser: ((NativeBrowserOpenRequest) -> Void)?
    public let onToast: (NativeToastPayload) -> Void

    @StateObject private var fileBrowserStore: NativeFileBrowserStore
    @StateObject private var pairedTerminalStore: NativeTerminalStore

    private let diffClient: SessionDiffAPIClient
    private let fleetClient: NativeFleetClient
    private let launcherClient: NativeSessionLauncherClient
    private let chatClient: NativeChatClient

    // Strictly in-memory session, diff, artifact, info, and generation state
    @State private var sessionState: MacInspectorSessionState
    @State private var activeQuickLookHandle: MacQuickLookPresentationHandle?
    @State private var rateLimitScheduledSuccess: Bool = false
    @State private var isSchedulingRateLimitContinue: Bool = false
    @State private var isUpdatingDocWorkspace: Bool = false

    public init(
        appState: MacAppState,
        inspectorStore: WorkspaceInspectorStore,
        bridgeController: MacShellWindowBridgeController,
        chatStore: NativeChatStore,
        usageStore: NativeUsageStore,
        homeStore: NativeHomeStore,
        profile: ServerProfile,
        isSheet: Bool = false,
        onOpenWorktreeManager: @escaping (String?) -> Void,
        onOpenFullDiffViewer: @escaping (DiffViewerOpenRequest) -> Void,
        onOpenFullFileBrowser: @escaping (FileBrowserOpenRequest) -> Void,
        onOpenRouteInWindow: @escaping (String) -> Void,
        onSelectTarget: ((FastPathTargetSelection) -> Void)? = nil,
        onOpenDocWorkspace: ((String, String, String?) -> Void)? = nil,
        onOpenVoiceMode: (() -> Void)? = nil,
        onOpenBrowser: ((NativeBrowserOpenRequest) -> Void)? = nil,
        onToast: @escaping (NativeToastPayload) -> Void
    ) {
        self.appState = appState
        self.inspectorStore = inspectorStore
        self.bridgeController = bridgeController
        self.chatStore = chatStore
        self.usageStore = usageStore
        self.homeStore = homeStore
        self.profile = profile
        self.isSheet = isSheet
        self.onOpenWorktreeManager = onOpenWorktreeManager
        self.onOpenFullDiffViewer = onOpenFullDiffViewer
        self.onOpenFullFileBrowser = onOpenFullFileBrowser
        self.onOpenRouteInWindow = onOpenRouteInWindow
        self.onSelectTarget = onSelectTarget
        self.onOpenDocWorkspace = onOpenDocWorkspace
        self.onOpenVoiceMode = onOpenVoiceMode
        self.onOpenBrowser = onOpenBrowser
        self.onToast = onToast

        let cookieProvider = appState.cookieProvider
        self.diffClient = SessionDiffAPIClient(cookieProvider: cookieProvider)
        self.fleetClient = NativeFleetClient(cookieProvider: cookieProvider)
        self.launcherClient = NativeSessionLauncherClient(cookieProvider: cookieProvider)
        self.chatClient = NativeChatClient(cookieProvider: cookieProvider)
        _fileBrowserStore = StateObject(
            wrappedValue: NativeFileBrowserStore(
                service: NativeFileBrowserClient(cookieProvider: cookieProvider)
            )
        )
        let paired = NativeTerminalStore(
            service: NativeTerminalClient(cookieProvider: cookieProvider)
        )
        paired.setLocked(appState.isLocked)
        let netObserver = appState.networkObserver
        paired.configureNetworkOnlineProvider { netObserver.isOnline }
        _pairedTerminalStore = StateObject(wrappedValue: paired)
        _sessionState = State(initialValue: MacInspectorSessionState(activeProfileID: profile.id))
    }

    private var effectiveHostID: String? {
        sessionState.effectiveHostID(for: profile)
    }

    private var activeSessionItem: FleetSessionItem? {
        sessionState.activeSessionItem
    }

    private var activeCwd: String? {
        sessionState.activeCwd
    }

    private var activeDiffRequest: DiffViewerOpenRequest? {
        guard let sid = sessionState.selectedSessionID,
              NativeChromeValidator.isValidOpaqueID(sid) else {
            return nil
        }
        let safeHost = effectiveHostID.flatMap { NativeChromeValidator.isValidOpaqueID($0) ? $0 : nil }
        return DiffViewerOpenRequest(
            sessionId: sid,
            hostId: safeHost,
            kind: sessionState.selectedSessionKind,
            initialTab: inspectorStore.selectedTab == .artifacts ? .artifacts : .diff
        )
    }

    private var activeFileBrowserRequest: FileBrowserOpenRequest? {
        if let sid = sessionState.selectedSessionID,
           sessionState.selectedSessionKind == .session,
           NativeChromeValidator.isValidOpaqueID(sid) {
            return FileBrowserOpenRequest(
                source: .session(
                    sessionID: sid,
                    hostID: effectiveHostID,
                    title: activeSessionItem?.title ?? "Workspace Files",
                    cwd: activeCwd,
                    transport: activeSessionItem?.isTerminal == true ? .terminal : .structured
                )
            )
        }
        if let cwd = activeCwd, !cwd.isEmpty {
            return FileBrowserOpenRequest(
                source: .workspace(
                    cwd: cwd,
                    hostID: effectiveHostID,
                    name: (cwd as NSString).lastPathComponent,
                    askAgentSessionID: sessionState.selectedSessionKind == .session ? sessionState.selectedSessionID : nil,
                    askAgentTransport: .structured
                )
            )
        }
        return nil
    }

    private var matchingWorkspaceShells: [FleetSessionItem] {
        sessionState.matchingWorkspaceShells
    }

    /// True when the inspector's active `(sessionID, kind, hostID)` matches the live
    /// `chatStore.target` so Info reads streaming context/modes/tasks/spend directly
    /// without opening duplicate streams.
    private var isInspectingActiveChatStore: Bool {
        guard let selectedID = sessionState.selectedSessionID,
              let chatTarget = chatStore.target else {
            return false
        }
        switch (sessionState.selectedSessionKind, chatTarget) {
        case (.session, .codingSession(let sid, let hid, _, _, _, _, _)):
            return sid == selectedID && (profile.kind != .hub || hid == effectiveHostID)
        case (.plannerChat, .plannerChat(let cid, let hid, _, _, _)):
            return cid == selectedID && (profile.kind != .hub || hid == effectiveHostID)
        default:
            return false
        }
    }

    private var resolvedHostLabel: String? {
        if profile.kind == .hub {
            if let hid = effectiveHostID {
                if let match = sessionState.hosts.first(where: { $0.id == hid })
                    ?? homeStore.hosts.first(where: { $0.id == hid }) {
                    return match.label
                }
                return hid
            }
            return homeStore.selectedHostLabel ?? profile.name
        }
        return profile.name
    }

    private var resolvedProjects: [FleetProjectItem] {
        !homeStore.projects.isEmpty ? homeStore.projects : sessionState.projects
    }

    private var inspectorSelectionTag: String {
        guard let sid = sessionState.selectedSessionID else { return "" }
        return sessionState.selectedSessionKind == .plannerChat ? "p:\(sid)" : "s:\(sid)"
    }

    public var body: some View {
        VStack(spacing: 0) {
            headerBar

            if !appState.isAuthenticated || appState.isLocked {
                VStack(spacing: 8) {
                    Image(systemName: "lock.fill")
                        .font(.title2)
                        .foregroundStyle(.secondary)
                    Text(appState.isLocked ? "Locked" : "Signed Out")
                        .font(.headline)
                    Text(appState.isLocked
                        ? "Unlock PocketAgent to inspect session details, diffs, files, terminals, or artifacts."
                        : "Sign in to \(profile.name) to inspect session details, diffs, files, terminals, or artifacts.")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .multilineTextAlignment(.center)
                }
                .padding(24)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                Group {
                    switch inspectorStore.selectedTab {
                    case .info:
                        infoTabView
                    case .diff:
                        diffTabView
                    case .code:
                        filesTabView
                    case .artifacts:
                        artifactsTabView
                    case .terminal:
                        terminalTabView
                    }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .background(Color(nsColor: .windowBackgroundColor))
        .task(id: "\(profile.id.uuidString):\(bridgeController.effectiveInspectorURL?.absoluteString ?? "")") {
            if sessionState.activeProfileID != profile.id {
                wipeAllMemory(nextProfileID: profile.id)
            }
            guard appState.isAuthenticated, !appState.isLocked else {
                wipeAllMemory(nextProfileID: profile.id)
                return
            }
            applyRouteFromWebView(bridgeController.effectiveInspectorURL)
            await refreshSessionsAndActiveTab()
        }
        .onChange(of: profile.id) { _, newProfileID in
            wipeAllMemory(nextProfileID: newProfileID)
        }
        .onChange(of: inspectorStore.selectedTab) { _, _ in
            guard appState.isAuthenticated, !appState.isLocked else { return }
            Task { await refreshActiveTabContent() }
        }
        .onChange(of: inspectorStore.diffAutoRefreshToken) { _, _ in
            guard appState.isAuthenticated,
                  !appState.isLocked,
                  inspectorStore.selectedTab == .diff || inspectorStore.selectedTab == .info else { return }
            Task { await refreshActiveTabContent() }
        }
        .onChange(of: inspectorStore.pendingDiffFileSelectionToken, initial: true) { _, _ in
            guard appState.isAuthenticated,
                  !appState.isLocked,
                  let requested = inspectorStore.pendingDiffFilePath,
                  !requested.isEmpty else {
                return
            }
            if let matched = NativeTurnChangedFilesExtractor.matchDiffFilePath(
                requestedRelPath: requested,
                in: sessionState.diffDocument.files
            ) {
                sessionState.selectedDiffFilePath = matched
            } else {
                sessionState.selectedDiffFilePath = requested
            }
        }
        .onChange(of: chatStore.effectiveRateLimit) { _, limit in
            if limit == nil {
                rateLimitScheduledSuccess = false
            }
        }
        .onChange(of: appState.authLogoutSequence) { _, _ in
            wipeAllMemory(nextProfileID: profile.id)
        }
        .onChange(of: appState.memoryWipeSequence) { _, _ in
            wipeAllMemory(nextProfileID: profile.id)
        }
        .onChange(of: appState.isLocked) { _, locked in
            pairedTerminalStore.setLocked(locked)
            if locked {
                wipeAllMemory(nextProfileID: nil)
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: MacNetworkPathObserver.networkDidChangeNotification)) { _ in
            let online = appState.networkObserver.isOnline
            if appState.isAuthenticated && !appState.isLocked && inspectorStore.selectedTab == .terminal {
                pairedTerminalStore.handleNetworkPathChanged(isOnline: online, profile: profile)
            } else {
                pairedTerminalStore.recordNetworkReachability(isOnline: online)
            }
        }
        .onChange(of: appState.isAuthenticated) { _, authenticated in
            if !authenticated {
                wipeAllMemory(nextProfileID: profile.id)
            } else {
                Task { await refreshSessionsAndActiveTab() }
            }
        }
        .onDisappear {
            wipeAllMemory(nextProfileID: nil)
        }
    }

    // MARK: - Header & Session / Host Picker

    private var headerBar: some View {
        VStack(spacing: 6) {
            HStack(spacing: 8) {
                Label("Inspector", systemImage: "sidebar.right")
                    .font(.subheadline.weight(.semibold))
                Spacer()
                if let diffReq = activeDiffRequest,
                   inspectorStore.selectedTab == .diff || inspectorStore.selectedTab == .artifacts {
                    Button {
                        guard AppLockPolicy.allowsDiffViewerPresentation(isLocked: appState.isLocked) else { return }
                        onOpenFullDiffViewer(DiffViewerOpenRequest(
                            sessionId: diffReq.sessionId,
                            hostId: diffReq.hostId,
                            initialPath: diffReq.initialPath,
                            kind: diffReq.kind,
                            initialTab: inspectorStore.selectedTab == .artifacts ? .artifacts : .diff,
                            transport: activeSessionItem?.isTerminal == true ? .terminal : .structured
                        ))
                    } label: {
                        Image(systemName: "arrow.up.left.and.arrow.down.right")
                    }
                    .buttonStyle(.borderless)
                    .disabled(!appState.isAuthenticated || appState.isLocked)
                    .help(inspectorStore.selectedTab == .artifacts ? "Open Artifacts in Full Viewer" : "Open Side-by-Side Diff Viewer (⌘⇧D)")
                    .accessibilityLabel("Open Full Diff Viewer")
                    .accessibilityIdentifier("macInspector.expandDiffButton")
                } else if let fileReq = activeFileBrowserRequest,
                          inspectorStore.selectedTab == .code {
                    Button {
                        guard AppLockPolicy.allowsFileBrowserPresentation(isLocked: appState.isLocked) else { return }
                        onOpenFullFileBrowser(FileBrowserOpenRequest(
                            source: fileReq.source,
                            initialPath: sessionState.selectedFilePath,
                            initialLine: sessionState.selectedCodeLine
                        ))
                    } label: {
                        Image(systemName: "arrow.up.left.and.arrow.down.right")
                    }
                    .buttonStyle(.borderless)
                    .disabled(!appState.isAuthenticated || appState.isLocked)
                    .help("Open Full File Browser & Code Reader (⌘⇧O)")
                    .accessibilityLabel("Open Full Code Reader")
                    .accessibilityIdentifier("macInspector.expandFilesButton")
                }
                Button {
                    onOpenWorktreeManager(effectiveHostID)
                } label: {
                    Label("Worktrees", systemImage: "arrow.triangle.branch")
                        .font(.caption.weight(.medium))
                }
                .controlSize(.small)
                .disabled(!appState.isAuthenticated)

                Button {
                    Task { await refreshSessionsAndActiveTab() }
                } label: {
                    Image(systemName: "arrow.clockwise")
                }
                .buttonStyle(.borderless)
                .disabled(!appState.isAuthenticated)
                .help("Refresh Inspector")

                if isSheet {
                    Button("Done") {
                        inspectorStore.closeInspector()
                    }
                    .controlSize(.small)
                    .keyboardShortcut(.escape, modifiers: [])
                    .help("Close Inspector (Esc / ⌘⌥I)")
                    .accessibilityIdentifier("macInspector.sheetDoneButton")
                } else {
                    Button {
                        inspectorStore.closeInspector()
                    } label: {
                        Image(systemName: "xmark")
                    }
                    .buttonStyle(.borderless)
                    .help("Close Inspector (⌘⌥I)")
                    .accessibilityLabel("Close Inspector")
                    .accessibilityIdentifier("macInspector.closeButton")
                }
            }

            if appState.isAuthenticated {
                HStack(spacing: 6) {
                    if profile.kind == .hub && !sessionState.hosts.isEmpty {
                        Picker(
                            "Host",
                            selection: Binding(
                                get: { sessionState.selectedHostID ?? "" },
                                set: { newHost in
                                    guard !newHost.isEmpty else { return }
                                    if sessionState.selectHost(newHost) {
                                        resetPerSessionSubstores()
                                        Task { await refreshSessionsAndActiveTab() }
                                    }
                                }
                            )
                        ) {
                            ForEach(sessionState.hosts.filter(\.enabled)) { host in
                                Text(host.label).tag(host.id)
                            }
                        }
                        .labelsHidden()
                        .controlSize(.small)
                        .frame(maxWidth: 130)
                    }

                    if !sessionState.sessions.isEmpty || !sessionState.plannerChats.isEmpty {
                        Picker(
                            "Session",
                            selection: Binding(
                                get: { inspectorSelectionTag },
                                set: { newTag in
                                    guard newTag.count > 2 else { return }
                                    let kind: DiffViewerTargetKind = newTag.hasPrefix("p:") ? .plannerChat : .session
                                    let id = String(newTag.dropFirst(2))
                                    if selectSessionInInspector(sessionID: id, kind: kind) {
                                        Task { await refreshActiveTabContent() }
                                    }
                                }
                            )
                        ) {
                            if !sessionState.sessions.isEmpty {
                                Section("Coding Sessions") {
                                    ForEach(sessionState.sessions) { session in
                                        Text(session.title).tag("s:\(session.sessionID)")
                                    }
                                }
                            }
                            if !sessionState.plannerChats.isEmpty {
                                Section("Pocket Agent Chats") {
                                    ForEach(sessionState.plannerChats) { chat in
                                        let label = (chat.title?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false)
                                            ? chat.title!
                                            : chat.workspaceName
                                        Text(label).tag("p:\(chat.chatID)")
                                    }
                                }
                            }
                        }
                        .labelsHidden()
                        .controlSize(.small)
                    }
                }
            }

            Picker(
                "Inspector Tab",
                selection: Binding(
                    get: { inspectorStore.selectedTab },
                    set: { inspectorStore.selectTab($0) }
                )
            ) {
                ForEach(WorkspaceInspectorTab.macTabs) { tab in
                    Text(tab.macTitle).tag(tab)
                }
            }
            .pickerStyle(.segmented)
            .controlSize(.small)
            .labelsHidden()
            .accessibilityIdentifier("macInspector.tabPicker")
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
        .background(Color(nsColor: .controlBackgroundColor))
        .overlay(alignment: .bottom) {
            Divider()
        }
    }

    // MARK: - Tab 0: Session Info (PA-434)

    private var infoTabView: some View {
        TimelineView(.periodic(from: .now, by: 30.0)) { context in
            let snapshot = buildInfoSnapshot(now: context.date)
            let canEditLiveChatMode = isInspectingActiveChatStore
                && sessionState.selectedSessionKind == .session
                && chatStore.sessionIsLive
                && chatStore.connectionBadgeState == .connected
                && !chatStore.availableModes.isEmpty
            let effectiveModes = isInspectingActiveChatStore ? chatStore.availableModes : []
            let effectiveModeID = isInspectingActiveChatStore
                ? chatStore.effectiveModeID
                : sessionState.fetchedSessionMetadata?.agentMode
            let effectiveModeLabel = isInspectingActiveChatStore
                ? (chatStore.currentModeInfo?.name ?? chatStore.effectiveModeID)
                : sessionState.fetchedSessionMetadata?.agentMode
            let effectiveSkipPermissions: Bool = {
                if isInspectingActiveChatStore {
                    return chatStore.sessionMetadata?.skipPermissionsEnabled
                        ?? activeSessionItem?.skipPermissionsEnabled
                        ?? false
                }
                return sessionState.fetchedSessionMetadata?.skipPermissionsEnabled
                    ?? activeSessionItem?.skipPermissionsEnabled
                    ?? false
            }()

            MacWorkspaceInspectorInfoView(
                snapshot: snapshot,
                isLoading: sessionState.isLoadingInfo || (isInspectingActiveChatStore && chatStore.isLoadingHistory),
                isLocked: appState.isLocked,
                availableModes: effectiveModes,
                currentModeID: effectiveModeID,
                currentModeLabel: effectiveModeLabel,
                canChangeMode: canEditLiveChatMode,
                skipPermissionsEnabled: effectiveSkipPermissions,
                isSchedulingRateLimitContinue: isInspectingActiveChatStore
                    ? chatStore.isSchedulingRateLimitContinue
                    : isSchedulingRateLimitContinue,
                rateLimitScheduledSuccess: rateLimitScheduledSuccess,
                isCancellingWakeTimer: isInspectingActiveChatStore ? chatStore.isCancellingWakeTimer : false,
                isUpdatingDocWorkspace: isInspectingActiveChatStore
                    ? chatStore.isUpdatingDocWorkspace
                    : isUpdatingDocWorkspace,
                onPickAgentMode: canEditLiveChatMode ? { pickedModeID in
                    Task { @MainActor in
                        await chatStore.setAgentMode(pickedModeID, profile: profile)
                    }
                } : nil,
                onScheduleContinueAfterLimit: {
                    Task { @MainActor in
                        await handleScheduleContinueAfterLimit()
                    }
                },
                onInterruptBackgroundTasks: snapshot.hasActiveBackgroundTasks ? {
                    Task { @MainActor in
                        await handleInterruptBackgroundTasks()
                    }
                } : nil,
                onCancelWakeTimer: (isInspectingActiveChatStore && sessionState.selectedSessionKind == .plannerChat) ? {
                    Task { @MainActor in
                        await chatStore.cancelPlannerWakeTimer(profile: profile)
                    }
                } : nil,
                onSelectTarget: { nextTarget in
                    if let onSelectTarget {
                        onSelectTarget(nextTarget)
                    } else {
                        onOpenRouteInWindow(nextTarget.fullWebHashRoute)
                    }
                },
                onOpenParentChat: { parentID in
                    let workspaceName = (isInspectingActiveChatStore
                        ? chatStore.plannerMetadata?.workspaceName
                        : sessionState.fetchedPlannerMetadata?.workspaceName)
                        ?? sessionState.activePlannerChatItem?.workspaceName
                    let parentTarget = FastPathTargetSelection.plannerChat(
                        chatID: parentID,
                        hostID: effectiveHostID,
                        title: "Parent Chat",
                        workspaceName: workspaceName
                    )
                    if let onSelectTarget {
                        onSelectTarget(parentTarget)
                    } else {
                        onOpenRouteInWindow(parentTarget.fullWebHashRoute)
                    }
                },
                onOpenFileInDiff: { relativePath in
                    sessionState.selectedDiffFilePath = relativePath
                    inspectorStore.selectTab(.diff)
                },
                onOpenFileInCodeReader: { relativePath in
                    sessionState.selectedFilePath = relativePath
                    sessionState.selectedCodeLine = nil
                    inspectorStore.selectTab(.code)
                },
                onOpenArtifactsTab: {
                    inspectorStore.selectTab(.artifacts)
                },
                onOpenDocWorkspace: { wsID, wsName in
                    if let onOpenDocWorkspace {
                        onOpenDocWorkspace(wsID, wsName, effectiveHostID)
                    } else {
                        let hash = FastPathRouteBuilder.homeHash(hostID: effectiveHostID)
                        onOpenRouteInWindow(hash)
                    }
                },
                onAttachDocWorkspace: sessionState.selectedSessionKind == .plannerChat ? { docWorkspaceID in
                    Task { @MainActor in
                        await handleAttachDocWorkspace(docWorkspaceID)
                    }
                } : nil,
                onBrowseHostDirectory: sessionState.selectedSessionKind == .plannerChat ? { path in
                    if isInspectingActiveChatStore {
                        return try await chatStore.browseHostDirectory(path: path, profile: profile)
                    }
                    return try await chatClient.browseHostDirectory(
                        profile: profile,
                        hostID: effectiveHostID,
                        path: path
                    )
                } : nil,
                onCreateAndAttachDocWorkspace: sessionState.selectedSessionKind == .plannerChat ? { pickedPath, shouldCreate in
                    Task { @MainActor in
                        await handleCreateAndAttachDocWorkspace(path: pickedPath, createPath: shouldCreate)
                    }
                } : nil,
                onOpenVoiceMode: onOpenVoiceMode,
                onOpenSharedBrowser: { browser in
                    let req = browser.openRequest(
                        hostID: effectiveHostID,
                        hostLabel: resolvedHostLabel
                    )
                    if let onOpenBrowser {
                        onOpenBrowser(req)
                    } else {
                        onOpenRouteInWindow(FastPathRouteBuilder.browserHash(
                            browserID: browser.id,
                            hostID: effectiveHostID
                        ))
                    }
                },
                onToast: onToast
            )
        }
    }

    private func buildInfoSnapshot(now: Date) -> WorkspaceInspectorInfoSnapshot {
        guard let selectedID = sessionState.selectedSessionID, !selectedID.isEmpty else {
            return .empty
        }

        let live = isInspectingActiveChatStore
        switch sessionState.selectedSessionKind {
        case .session:
            let sessionMeta = live ? chatStore.sessionMetadata : sessionState.fetchedSessionMetadata
            let backgroundTasks: [NativeChatBackgroundTaskItem] = {
                if live { return chatStore.backgroundTasks }
                let cmds = sessionMeta?.backgroundCommands ?? []
                return cmds.enumerated().map { idx, cmd in
                    .command(id: "cmd-\(idx)-\(cmd.hashValue)", command: cmd)
                }
            }()
            let artifactsTotal = live
                ? max(chatStore.artifactsTotalCount, sessionState.artifacts.count)
                : max(sessionState.fetchedArtifactsSummary.totalCount, sessionState.artifacts.count)
            let primaryArtifacts = live
                ? chatStore.primaryArtifactCount
                : sessionState.fetchedArtifactsSummary.primaryCount
            let artifactsSupported = live
                ? (chatStore.artifactsSupported || !sessionState.artifacts.isEmpty)
                : (sessionState.fetchedArtifactsSummary.supported || !sessionState.artifacts.isEmpty)
            let statusLabel: String? = live
                ? chatStore.sessionStatusBadge.label
                : sessionMeta.map { meta in
                    if meta.resuming { return "Resuming" }
                    if meta.busy { return "Running" }
                    return meta.isLive ? "Idle" : meta.status.capitalized
                }

            return WorkspaceInspectorInfoBuilder.buildCodingSessionSnapshot(
                profile: profile,
                hostLabel: resolvedHostLabel,
                selectedHostID: effectiveHostID,
                session: sessionMeta,
                fallbackSessionItem: activeSessionItem,
                projects: resolvedProjects,
                availableModels: live ? chatStore.availableModels : [],
                activeModelID: live ? chatStore.activeModelID : sessionMeta?.model,
                currentModeID: live ? chatStore.effectiveModeID : sessionMeta?.agentMode,
                currentModeLabel: live ? (chatStore.currentModeInfo?.name ?? chatStore.effectiveModeID) : sessionMeta?.agentMode,
                contextUsage: live ? chatStore.contextUsage : nil,
                usageProviders: usageStore.providers,
                rateLimit: live ? chatStore.effectiveRateLimit : sessionMeta?.rateLimit,
                observedSpend: live ? chatStore.observedSpendSummary : nil,
                backgroundTasks: backgroundTasks,
                diffFiles: sessionState.diffDocument.files,
                touchedFiles: live ? chatStore.touchedFiles : [],
                artifactsCount: artifactsTotal,
                primaryArtifactsCount: primaryArtifacts,
                artifactsSupported: artifactsSupported,
                sharedBrowser: live ? chatStore.sharedBrowser : sessionState.fetchedSharedBrowser,
                sessionStatusLabel: statusLabel,
                now: now
            )

        case .plannerChat:
            let plannerMeta = live ? chatStore.plannerMetadata : sessionState.fetchedPlannerMetadata
            let docWorkspaces = live ? chatStore.docWorkspaces : sessionState.fetchedDocWorkspaces
            let attachedWorkspace: NativeChatAttachedDocWorkspace? = {
                if live { return chatStore.attachedDocWorkspace }
                guard let id = plannerMeta?.docWorkspaceId, !id.isEmpty else { return nil }
                if let match = docWorkspaces.first(where: { $0.id == id }) {
                    return match
                }
                return NativeChatAttachedDocWorkspace(
                    id: id,
                    name: plannerMeta?.docWorkspaceName ?? id,
                    autoApproveEdits: plannerMeta?.docWorkspaceAutoApproveEdits ?? false
                )
            }()
            let backgroundTasks: [NativeChatBackgroundTaskItem] = {
                if live { return chatStore.backgroundTasks }
                var items = sessionState.fetchedPlannerSubagents
                if let timer = plannerMeta?.pendingWakeTimer {
                    items.insert(.wakeTimer(id: "wake-\(timer.dueAtMs)", dueAtMs: timer.dueAtMs, delaySeconds: timer.delaySeconds), at: 0)
                }
                return items
            }()
            let artifactsTotal = live
                ? max(chatStore.artifactsTotalCount, sessionState.artifacts.count)
                : max(sessionState.fetchedArtifactsSummary.totalCount, sessionState.artifacts.count)
            let statusLabel: String? = live
                ? chatStore.sessionStatusBadge.label
                : (plannerMeta?.busy == true ? "Running" : nil)

            return WorkspaceInspectorInfoBuilder.buildPlannerChatSnapshot(
                profile: profile,
                hostLabel: resolvedHostLabel,
                selectedHostID: effectiveHostID,
                planner: plannerMeta,
                fallbackPlannerItem: sessionState.activePlannerChatItem,
                availableModels: live ? chatStore.availableModels : [],
                activeModelID: live ? chatStore.activeModelID : plannerMeta?.lastModelId,
                attachedDocWorkspace: attachedWorkspace,
                attachedDocWorkspaceFileCount: live ? chatStore.attachedDocWorkspaceFileCount : sessionState.fetchedDocWorkspaceFileCount,
                docWorkspaces: docWorkspaces,
                artifactsCount: artifactsTotal,
                geminiLiveStatus: live ? chatStore.geminiLiveStatus : sessionState.fetchedGeminiLiveStatus,
                contextUsage: live ? chatStore.contextUsage : nil,
                usageProviders: usageStore.providers,
                observedSpend: live ? chatStore.observedSpendSummary : nil,
                backgroundTasks: backgroundTasks,
                sharedBrowser: live ? chatStore.sharedBrowser : sessionState.fetchedSharedBrowser,
                sessionStatusLabel: statusLabel,
                now: now
            )
        }
    }

    // MARK: - Tab 1: Live Git Diff

    @ViewBuilder
    private var plannerChangedFilesDiffTabView: some View {
        let plannerFiles = isInspectingActiveChatStore ? chatStore.allPlannerChangedFiles : []
        if plannerFiles.isEmpty {
            emptyPlaceholder(
                icon: "doc.richtext",
                title: "No Workspace Changes",
                detail: "Changed files from this Pocket Agent chat's turns will appear here."
            )
        } else {
            ScrollViewReader { scrollProxy in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 8) {
                        HStack(spacing: 8) {
                            Text("\(plannerFiles.count) changed file\(plannerFiles.count == 1 ? "" : "s")")
                                .font(.caption.weight(.semibold))
                            Spacer()
                            if let ws = chatStore.attachedDocWorkspace, let onOpenDocWorkspace {
                                Button("Open Workspace") {
                                    onOpenDocWorkspace(ws.id, ws.name, effectiveHostID)
                                }
                                .controlSize(.mini)
                                .disabled(appState.isLocked)
                            }
                        }

                        ForEach(plannerFiles) { file in
                            let isSelected = sessionState.selectedDiffFilePath == file.relPath
                            VStack(alignment: .leading, spacing: 4) {
                                HStack(spacing: 6) {
                                    Text(file.relPath)
                                        .font(.caption.monospaced().weight(.semibold))
                                        .lineLimit(1)
                                        .truncationMode(.middle)
                                    if file.tombstone {
                                        Text("(deleted)")
                                            .font(.caption2)
                                            .foregroundStyle(.secondary)
                                    }
                                    Spacer(minLength: 4)
                                    if let action = file.action, !action.isEmpty {
                                        Text(action)
                                            .font(.caption2)
                                            .foregroundStyle(.secondary)
                                    }
                                }
                                if let summaryText = file.summary, !summaryText.isEmpty {
                                    Text(summaryText)
                                        .font(.caption)
                                        .foregroundStyle(.secondary)
                                        .fixedSize(horizontal: false, vertical: true)
                                }
                            }
                            .padding(8)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(Color(nsColor: .controlBackgroundColor))
                            .overlay(
                                RoundedRectangle(cornerRadius: 6)
                                    .stroke(
                                        isSelected ? Color.accentColor : Color(nsColor: .separatorColor),
                                        lineWidth: isSelected ? 1.5 : 1
                                    )
                            )
                            .clipShape(RoundedRectangle(cornerRadius: 6))
                            .id(file.relPath)
                        }
                    }
                    .padding(10)
                }
                .onAppear {
                    if let targetPath = sessionState.selectedDiffFilePath {
                        scrollProxy.scrollTo(targetPath, anchor: .top)
                    }
                }
                .onChange(of: sessionState.selectedDiffFilePath) { _, targetPath in
                    if let targetPath {
                        scrollProxy.scrollTo(targetPath, anchor: .top)
                    }
                }
            }
        }
    }

    private var diffTabView: some View {
        VStack(spacing: 0) {
            if let diffError = sessionState.diffError {
                Label(diffError, systemImage: "exclamationmark.triangle.fill")
                    .font(.caption)
                    .foregroundStyle(.orange)
                    .padding(10)
            }

            if sessionState.isLoadingDiff && sessionState.diffDocument.files.isEmpty {
                ProgressView("Loading Git diff…")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if sessionState.selectedSessionID == nil {
                emptyPlaceholder(
                    icon: "doc.text.magnifyingglass",
                    title: "No Coding Session Selected",
                    detail: "Open or pick a coding session to inspect its live working-tree diff."
                )
            } else if sessionState.selectedSessionKind == .plannerChat {
                plannerChangedFilesDiffTabView
            } else if sessionState.diffDocument.files.isEmpty {
                emptyPlaceholder(
                    icon: "checkmark.circle",
                    title: "Working Tree Clean",
                    detail: "No uncommitted diff lines reported for this session."
                )
            } else {
                ScrollViewReader { scrollProxy in
                    ScrollView {
                        LazyVStack(alignment: .leading, spacing: 10) {
                            HStack(spacing: 8) {
                                Text("\(sessionState.diffDocument.files.count) file\(sessionState.diffDocument.files.count == 1 ? "" : "s")")
                                    .font(.caption.weight(.semibold))
                                Text("+\(sessionState.diffDocument.totalAdditions)")
                                    .font(.caption.monospacedDigit())
                                    .foregroundStyle(.green)
                                Text("-\(sessionState.diffDocument.totalDeletions)")
                                    .font(.caption.monospacedDigit())
                                    .foregroundStyle(.red)
                                Spacer()
                                Text("Click any line to Ask Agent (pre-fill only)")
                                    .font(.caption2)
                                    .foregroundStyle(.secondary)
                                if let diffReq = activeDiffRequest {
                                    Button {
                                        guard AppLockPolicy.allowsDiffViewerPresentation(isLocked: appState.isLocked) else { return }
                                        onOpenFullDiffViewer(DiffViewerOpenRequest(
                                            sessionId: diffReq.sessionId,
                                            hostId: diffReq.hostId,
                                            kind: diffReq.kind,
                                            initialTab: .diff,
                                            transport: activeSessionItem?.isTerminal == true ? .terminal : .structured
                                        ))
                                    } label: {
                                        Label("Full Viewer", systemImage: "arrow.up.left.and.arrow.down.right")
                                            .font(.caption2.weight(.medium))
                                    }
                                    .controlSize(.mini)
                                    .disabled(appState.isLocked)
                                }
                            }

                            ForEach(sessionState.diffDocument.files) { file in
                                VStack(alignment: .leading, spacing: 4) {
                                    HStack {
                                        Text(file.newPath)
                                            .font(.caption.monospaced().weight(.semibold))
                                        Spacer()
                                        Button("Open File") {
                                            sessionState.selectedFilePath = file.newPath
                                            sessionState.selectedCodeLine = nil
                                            inspectorStore.selectTab(.code)
                                        }
                                        .controlSize(.mini)
                                    }
                                    .padding(.horizontal, 8)
                                    .padding(.vertical, 5)
                                    .background(Color(nsColor: .controlBackgroundColor))

                                    ForEach(file.hunks) { hunk in
                                        Text(hunk.header)
                                            .font(.caption2.monospaced())
                                            .foregroundStyle(.secondary)
                                            .padding(.horizontal, 8)

                                        ForEach(hunk.lines) { line in
                                            Button {
                                                askAgentAboutDiffLine(file: file, line: line)
                                            } label: {
                                                HStack(spacing: 6) {
                                                    Text(line.anchorLineNumber.map(String.init) ?? "")
                                                        .font(.system(size: 11, design: .monospaced))
                                                        .foregroundStyle(.secondary)
                                                        .frame(width: 34, alignment: .trailing)
                                                    Text(linePrefix(line.kind))
                                                        .font(.system(size: 11, weight: .bold, design: .monospaced))
                                                        .foregroundStyle(lineColor(line.kind))
                                                    Text(line.text)
                                                        .font(.system(size: 11, design: .monospaced))
                                                        .foregroundStyle(.primary)
                                                        .frame(maxWidth: .infinity, alignment: .leading)
                                                }
                                                .padding(.horizontal, 6)
                                                .padding(.vertical, 1)
                                                .background(lineBackground(line.kind))
                                            }
                                            .buttonStyle(.plain)
                                            .help("Pre-fill PromptBox with \(file.newPath):\(line.anchorLineNumber ?? 1) (never auto-sends)")
                                        }
                                    }
                                }
                                .id(file.newPath)
                                .overlay(
                                    RoundedRectangle(cornerRadius: 6)
                                        .stroke(
                                            sessionState.selectedDiffFilePath == file.newPath
                                                ? Color.accentColor
                                                : Color(nsColor: .separatorColor),
                                            lineWidth: sessionState.selectedDiffFilePath == file.newPath ? 1.5 : 1
                                        )
                                )
                                .clipShape(RoundedRectangle(cornerRadius: 6))
                            }
                        }
                        .padding(10)
                    }
                    .onAppear {
                        if let targetPath = sessionState.selectedDiffFilePath {
                            scrollProxy.scrollTo(targetPath, anchor: .top)
                        }
                    }
                    .onChange(of: sessionState.selectedDiffFilePath) { _, targetPath in
                        if let targetPath {
                            scrollProxy.scrollTo(targetPath, anchor: .top)
                        }
                    }
                }
            }
        }
    }

    // MARK: - Tab 2: Workspace Files & Code Reader

    @ViewBuilder
    private var filesTabView: some View {
        if let filePath = sessionState.selectedFilePath, let req = activeFileBrowserRequest {
            VStack(spacing: 0) {
                HStack(spacing: 8) {
                    Button {
                        sessionState.selectedFilePath = nil
                        sessionState.selectedCodeLine = nil
                    } label: {
                        Label("Files", systemImage: "chevron.left")
                            .font(.caption.weight(.semibold))
                    }
                    .buttonStyle(.borderless)

                    Text(filePath)
                        .font(.caption.monospaced().weight(.semibold))
                        .lineLimit(1)
                        .truncationMode(.middle)
                    Spacer()

                    if let preview = fileBrowserStore.activePreview, fileBrowserStore.activeFilePath == filePath {
                        Button("Copy") {
                            NSPasteboard.general.clearContents()
                            NSPasteboard.general.setString(preview.content, forType: .string)
                            onToast(NativeToastPayload(kind: .clipboard, message: "Copied file preview"))
                        }
                        .controlSize(.mini)
                    }
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .background(Color(nsColor: .controlBackgroundColor))
                .overlay(alignment: .bottom) { Divider() }

                if fileBrowserStore.isLoadingFile && fileBrowserStore.activeFilePath != filePath {
                    ProgressView("Loading \(filePath)…")
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else if let preview = fileBrowserStore.activePreview, fileBrowserStore.activeFilePath == filePath {
                    ScrollView([.vertical, .horizontal]) {
                        LazyVStack(alignment: .leading, spacing: 0) {
                            ForEach(Array(preview.lines.enumerated()), id: \.offset) { idx, lineText in
                                let lineNum = idx + 1
                                Button {
                                    sessionState.selectedCodeLine = lineNum
                                    askAgentAboutCodeLine(request: req, preview: preview, lineNumber: lineNum, lineText: lineText)
                                } label: {
                                    HStack(spacing: 8) {
                                        Text("\(lineNum)")
                                            .font(.system(size: 11, design: .monospaced))
                                            .foregroundStyle(.secondary)
                                            .frame(width: 36, alignment: .trailing)
                                        syntaxTintedLine(lineText, language: preview.language)
                                            .font(.system(size: 11.5, design: .monospaced))
                                    }
                                    .padding(.horizontal, 8)
                                    .padding(.vertical, 1)
                                    .background(sessionState.selectedCodeLine == lineNum ? Color.accentColor.opacity(0.22) : Color.clear)
                                }
                                .buttonStyle(.plain)
                                .help("Click to Ask Agent about line \(lineNum) (pre-fills only, never auto-sends)")
                            }
                        }
                        .padding(.vertical, 6)
                    }
                    .background(Color(red: 0x0B / 255.0, green: 0x0E / 255.0, blue: 0x13 / 255.0))
                } else if let err = fileBrowserStore.fileError {
                    emptyPlaceholder(icon: "exclamationmark.triangle", title: "Could Not Open File", detail: err)
                }
            }
            .task(id: "\(profile.id.uuidString):\(req.id):\(filePath)") {
                await fileBrowserStore.openFile(profile: profile, source: req.source, filePath: filePath)
            }
        } else if let req = activeFileBrowserRequest {
            VStack(spacing: 0) {
                HStack(spacing: 6) {
                    TextField("Filter workspace files…", text: $fileBrowserStore.searchQuery)
                        .textFieldStyle(.roundedBorder)
                        .controlSize(.small)
                    if !fileBrowserStore.currentDirPath.isEmpty {
                        Button("Up") {
                            let parent = (fileBrowserStore.currentDirPath as NSString).deletingLastPathComponent
                            let nextDir = parent == "." ? "" : parent
                            Task {
                                await fileBrowserStore.loadDirectory(profile: profile, source: req.source, dirPath: nextDir)
                            }
                        }
                        .controlSize(.small)
                    }
                }
                .padding(8)

                List {
                    if let err = fileBrowserStore.directoryError {
                        Text(err).font(.caption).foregroundStyle(.red)
                    }
                    let trimmedQuery = fileBrowserStore.searchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
                    if !trimmedQuery.isEmpty {
                        ForEach(fileBrowserStore.fuzzySearchMatches) { match in
                            Button {
                                sessionState.selectedFilePath = match.entry.path
                                sessionState.selectedCodeLine = nil
                            } label: {
                                Label(match.entry.path, systemImage: "doc.text")
                                    .font(.caption.monospaced())
                            }
                            .buttonStyle(.plain)
                        }
                    } else {
                        ForEach(fileBrowserStore.entries) { entry in
                            Button {
                                if entry.kind == .dir {
                                    Task {
                                        await fileBrowserStore.loadDirectory(profile: profile, source: req.source, dirPath: entry.path)
                                    }
                                } else {
                                    sessionState.selectedFilePath = entry.path
                                    sessionState.selectedCodeLine = nil
                                }
                            } label: {
                                Label(entry.name, systemImage: entry.kind == .dir ? "folder.fill" : "doc.text")
                                    .font(.caption.monospaced())
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }
                .listStyle(.inset)
            }
            .onChange(of: fileBrowserStore.searchQuery) { _, newValue in
                guard !newValue.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                      !fileBrowserStore.hasLoadedRecursiveIndex else { return }
                Task {
                    await fileBrowserStore.loadSearchIndexIfNeeded(profile: profile, source: req.source)
                }
            }
            .task(id: "\(profile.id.uuidString):\(req.id)") {
                await fileBrowserStore.loadDirectory(profile: profile, source: req.source, dirPath: "", forceRefresh: true)
            }
        } else {
            emptyPlaceholder(
                icon: "folder",
                title: "Workspace Files Unavailable",
                detail: "Select a coding session with a workspace directory to browse files."
            )
        }
    }

    // MARK: - Tab 3: Paired PTY Terminal (120 Hz CoreText)

    @ViewBuilder
    private var terminalTabView: some View {
        if let binding = inspectorStore.pairedTerminal {
            MacCompactTerminalView(
                appState: appState,
                terminalStore: pairedTerminalStore,
                macroStore: .shared,
                title: binding.title,
                onOpenWeb: {
                    onOpenRouteInWindow(FastPathRouteBuilder.sessionHash(sessionID: binding.sessionID, hostID: binding.hostID))
                },
                onDetach: {
                    pairedTerminalStore.disconnectAndWipe()
                    inspectorStore.clearPairedTerminal()
                },
                onToast: onToast
            )
            .id("\(profile.id.uuidString):\(binding.hostID ?? ""):\(binding.sessionID)")
            .task(id: "\(profile.id.uuidString):\(binding.hostID ?? ""):\(binding.sessionID)") {
                attachPairedTerminal(binding)
            }
        } else {
            VStack(spacing: 12) {
                Image(systemName: "terminal")
                    .font(.system(size: 28, weight: .semibold))
                    .foregroundStyle(Color.accentColor)
                Text("Paired PTY Terminal")
                    .font(.subheadline.weight(.semibold))
                if let cwd = activeCwd, !cwd.isEmpty {
                    Text(cwd)
                        .font(.caption2.monospaced())
                        .foregroundStyle(.secondary)
                        .lineLimit(2)
                        .multilineTextAlignment(.center)

                    if !matchingWorkspaceShells.isEmpty {
                        ForEach(matchingWorkspaceShells.prefix(4)) { shell in
                            Button("Attach: \(shell.title)") {
                                let binding = WorkspacePairedTerminalBinding(
                                    sessionID: shell.sessionID,
                                    hostID: shell.hostID ?? effectiveHostID,
                                    cwd: shell.cwd,
                                    title: shell.title,
                                    adopted: shell.adopted,
                                    skipPermissionsEnabled: shell.skipPermissionsEnabled
                                )
                                inspectorStore.bindPairedTerminal(binding)
                                attachPairedTerminal(binding)
                            }
                            .controlSize(.small)
                        }
                    }

                    Button {
                        let launchToken = sessionState.currentContentToken(for: profile.id)
                        Task {
                            await inspectorStore.launchPairedShell(
                                profile: profile,
                                hostID: effectiveHostID,
                                cwd: cwd,
                                launcher: launcherClient
                            )
                            guard sessionState.isContentTokenCurrent(launchToken, activeProfileID: profile.id),
                                  appState.isAuthenticated else {
                                pairedTerminalStore.disconnectAndWipe()
                                inspectorStore.clearPairedTerminal()
                                return
                            }
                            if let bound = inspectorStore.pairedTerminal {
                                attachPairedTerminal(bound)
                            }
                        }
                    } label: {
                        if inspectorStore.isStartingPairedTerminal {
                            ProgressView().controlSize(.small)
                        } else {
                            Label("Start Shell in Workspace", systemImage: "plus.circle.fill")
                        }
                    }
                    .buttonStyle(.borderedProminent)
                    .disabled(inspectorStore.isStartingPairedTerminal)
                } else {
                    Text("Select a coding session with a workspace folder to attach or start a paired shell.")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .multilineTextAlignment(.center)
                }

                if let err = inspectorStore.pairedTerminalError {
                    Text(err).font(.caption).foregroundStyle(.red)
                }
            }
            .padding(20)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
    }

    // MARK: - Tab 4: Session Artifacts

    private var artifactsTabView: some View {
        VStack(spacing: 0) {
            if let artifactsError = sessionState.artifactsError {
                Label(artifactsError, systemImage: "exclamationmark.triangle.fill")
                    .font(.caption)
                    .foregroundStyle(.orange)
                    .padding(10)
            }
            if sessionState.isLoadingArtifacts && sessionState.artifacts.isEmpty {
                ProgressView("Loading session artifacts…")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if sessionState.artifacts.isEmpty {
                emptyPlaceholder(
                    icon: "doc.richtext",
                    title: "No Session Artifacts",
                    detail: "Files and previews generated during this session appear here."
                )
            } else {
                List(sessionState.artifacts) { item in
                    HStack(spacing: 8) {
                        Image(systemName: "doc.richtext")
                            .foregroundStyle(Color.accentColor)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(item.displayName)
                                .font(.caption.weight(.semibold))
                            if let summary = item.summary, !summary.isEmpty {
                                Text(summary)
                                    .font(.caption2)
                                    .foregroundStyle(.secondary)
                                    .lineLimit(2)
                            }
                        }
                        Spacer()
                        Button("Open") {
                            Task { await openArtifactPreview(item) }
                        }
                        .controlSize(.mini)
                    }
                }
                .listStyle(.inset)
            }
        }
    }

    // MARK: - Unified Selection, Route Sync & Loaders

    /// Single unified entry point for changing the active session (used by the session picker,
    /// `applyRouteFromWebView`, and initial default selection). Resets all per-session state
    /// and substores and bumps generations so late responses can never overwrite the new session.
    @discardableResult
    private func selectSessionInInspector(sessionID: String?, kind: DiffViewerTargetKind) -> Bool {
        let changed = sessionState.selectSession(sessionID: sessionID, kind: kind)
        if changed {
            resetPerSessionSubstores()
        }
        return changed
    }

    private func applyRouteFromWebView(_ url: URL?) {
        let result = sessionState.applyRoute(url: url, profile: profile)
        if result.requiresSubstoreReset {
            resetPerSessionSubstores()
        }
    }

    private func refreshSessionsAndActiveTab() async {
        guard appState.isAuthenticated else { return }
        let fleetToken = sessionState.beginFleetFetchToken(for: profile.id)
        do {
            let snapshot = try await fleetClient.fetchHomeSnapshot(
                profile: profile,
                selectedHostID: sessionState.selectedHostID
            )
            guard sessionState.isFleetTokenCurrent(fleetToken, activeProfileID: profile.id),
                  appState.isAuthenticated else {
                return
            }
            sessionState.hosts = snapshot.hosts
            if profile.kind == .hub {
                if let resolvedHost = snapshot.selectedHostID, resolvedHost != sessionState.selectedHostID {
                    if sessionState.selectedHostID == nil {
                        sessionState.selectedHostID = resolvedHost
                    } else if sessionState.selectHost(resolvedHost) {
                        resetPerSessionSubstores()
                    }
                }
            } else {
                sessionState.selectedHostID = nil
            }
            sessionState.sessions = snapshot.sessions
            sessionState.shells = snapshot.shells
            sessionState.plannerChats = snapshot.plannerChats
            sessionState.projects = snapshot.projects
            if sessionState.selectedSessionID == nil {
                if let first = sessionState.sessions.first(where: { !$0.isTerminal }) ?? sessionState.sessions.first {
                    selectSessionInInspector(sessionID: first.sessionID, kind: .session)
                } else if let firstChat = sessionState.plannerChats.first {
                    selectSessionInInspector(sessionID: firstChat.chatID, kind: .plannerChat)
                }
            }
        } catch {
            guard sessionState.isFleetTokenCurrent(fleetToken, activeProfileID: profile.id) else { return }
            // Keep inspector usable even if home summary failed transiently.
        }
        guard sessionState.activeProfileID == profile.id, appState.isAuthenticated else { return }
        await refreshActiveTabContent()
    }

    private func refreshActiveTabContent() async {
        guard appState.isAuthenticated, !appState.isLocked else { return }
        let contentToken = sessionState.beginContentFetchToken(for: profile.id)
        switch inspectorStore.selectedTab {
        case .info:
            await refreshInfoTabContent(contentToken: contentToken)

        case .diff, .artifacts:
            guard let req = activeDiffRequest else {
                sessionState.diffDocument = .empty
                sessionState.diffCwd = ""
                sessionState.artifacts = []
                sessionState.isLoadingDiff = false
                sessionState.isLoadingArtifacts = false
                return
            }
            sessionState.diffError = nil
            sessionState.artifactsError = nil
            if req.kind == .session {
                sessionState.isLoadingDiff = true
                do {
                    let dto = try await diffClient.fetchDiff(profile: profile, request: req, maxChars: 120_000)
                    guard sessionState.isContentTokenCurrent(contentToken, activeProfileID: profile.id),
                          appState.isAuthenticated else {
                        return
                    }
                    sessionState.diffCwd = dto.cwd
                    sessionState.diffDocument = GitDiffParser.parse(
                        dto.diff,
                        statusFiles: dto.files,
                        serverTruncated: dto.truncated
                    )
                    if let requested = sessionState.selectedDiffFilePath ?? inspectorStore.pendingDiffFilePath,
                       let matched = NativeTurnChangedFilesExtractor.matchDiffFilePath(
                           requestedRelPath: requested,
                           in: sessionState.diffDocument.files
                       ) {
                        sessionState.selectedDiffFilePath = matched
                    }
                } catch {
                    guard sessionState.isContentTokenCurrent(contentToken, activeProfileID: profile.id) else {
                        return
                    }
                    sessionState.diffError = error.localizedDescription
                }
                guard sessionState.isContentTokenCurrent(contentToken, activeProfileID: profile.id) else {
                    return
                }
                sessionState.isLoadingDiff = false
            } else {
                sessionState.diffDocument = .empty
                sessionState.diffCwd = ""
                sessionState.isLoadingDiff = false
            }

            sessionState.isLoadingArtifacts = true
            do {
                let res = try await diffClient.fetchArtifacts(profile: profile, request: req)
                guard sessionState.isContentTokenCurrent(contentToken, activeProfileID: profile.id),
                      appState.isAuthenticated else {
                    return
                }
                sessionState.artifacts = res.items
            } catch {
                guard sessionState.isContentTokenCurrent(contentToken, activeProfileID: profile.id) else {
                    return
                }
                sessionState.artifactsError = error.localizedDescription
            }
            guard sessionState.isContentTokenCurrent(contentToken, activeProfileID: profile.id) else {
                return
            }
            sessionState.isLoadingArtifacts = false

        case .code:
            if let req = activeFileBrowserRequest {
                await fileBrowserStore.loadDirectory(
                    profile: profile,
                    source: req.source,
                    dirPath: fileBrowserStore.currentDirPath,
                    forceRefresh: true
                )
            }

        case .terminal:
            if inspectorStore.pairedTerminal == nil, let firstShell = matchingWorkspaceShells.first {
                let binding = WorkspacePairedTerminalBinding(
                    sessionID: firstShell.sessionID,
                    hostID: firstShell.hostID ?? effectiveHostID,
                    cwd: firstShell.cwd,
                    title: firstShell.title,
                    adopted: firstShell.adopted,
                    skipPermissionsEnabled: firstShell.skipPermissionsEnabled
                )
                inspectorStore.bindPairedTerminal(binding)
                attachPairedTerminal(binding)
            }
        }
    }

    private func refreshInfoTabContent(contentToken: MacInspectorFetchToken) async {
        // Ensure provider usage limits are loaded at least once for the Usage section.
        if !usageStore.hasLoadedOnce && !usageStore.isLoading {
            let hosts = !sessionState.hosts.isEmpty ? sessionState.hosts : homeStore.hosts
            await usageStore.refresh(for: profile, knownHosts: hosts, silent: true)
            guard sessionState.isContentTokenCurrent(contentToken, activeProfileID: profile.id),
                  appState.isAuthenticated, !appState.isLocked else {
                return
            }
        }

        guard let req = activeDiffRequest else {
            sessionState.isLoadingInfo = false
            return
        }

        sessionState.isLoadingInfo = true
        defer {
            if sessionState.isContentTokenCurrent(contentToken, activeProfileID: profile.id) {
                sessionState.isLoadingInfo = false
            }
        }

        // Fetch live git diff for coding sessions so Changed Files displays +N -M counts.
        if req.kind == .session {
            if let dto = try? await diffClient.fetchDiff(profile: profile, request: req, maxChars: 120_000),
               sessionState.isContentTokenCurrent(contentToken, activeProfileID: profile.id),
               appState.isAuthenticated, !appState.isLocked {
                sessionState.diffCwd = dto.cwd
                sessionState.diffDocument = GitDiffParser.parse(
                    dto.diff,
                    statusFiles: dto.files,
                    serverTruncated: dto.truncated
                )
            }
        }

        // When inspecting the live active chatStore target, refresh its header metadata
        // (and artifacts list) rather than duplicating REST calls.
        if isInspectingActiveChatStore {
            await chatStore.refreshHeaderMetadata(profile: profile)
            if let res = try? await diffClient.fetchArtifacts(profile: profile, request: req),
               sessionState.isContentTokenCurrent(contentToken, activeProfileID: profile.id),
               appState.isAuthenticated, !appState.isLocked {
                sessionState.artifacts = res.items
            }
            return
        }

        // Fallback REST metadata fetch when inspecting in WebView mode or a different session.
        let hostID = effectiveHostID
        switch req.kind {
        case .session:
            async let detailTask = chatClient.fetchSessionDetail(profile: profile, sessionID: req.sessionId, hostID: hostID)
            async let browserTask = chatClient.fetchSharedBrowserScope(profile: profile, hostID: hostID, sessionID: req.sessionId, plannerChatID: nil)
            async let artifactsSummaryTask = chatClient.fetchSessionArtifactsSummary(profile: profile, sessionID: req.sessionId, hostID: hostID)
            async let artifactsListTask = diffClient.fetchArtifacts(profile: profile, request: req)

            let detail = (try? await detailTask) ?? nil
            let browser = (try? await browserTask) ?? nil
            let summary = try? await artifactsSummaryTask
            let artifactsRes = try? await artifactsListTask
            guard sessionState.isContentTokenCurrent(contentToken, activeProfileID: profile.id),
                  appState.isAuthenticated, !appState.isLocked else {
                return
            }
            if let detail {
                sessionState.fetchedSessionMetadata = detail
            }
            sessionState.fetchedSharedBrowser = browser
            if let summary {
                sessionState.fetchedArtifactsSummary = summary
            }
            if let artifactsRes {
                sessionState.artifacts = artifactsRes.items
            }

        case .plannerChat:
            async let detailTask = chatClient.fetchPlannerChatDetail(profile: profile, chatID: req.sessionId, hostID: hostID)
            async let workspacesTask = chatClient.fetchDocWorkspaces(profile: profile, hostID: hostID)
            async let subagentsTask = chatClient.fetchPlannerSubagents(profile: profile, chatID: req.sessionId, hostID: hostID)
            async let browserTask = chatClient.fetchSharedBrowserScope(profile: profile, hostID: hostID, sessionID: nil, plannerChatID: req.sessionId)
            async let artifactsListTask = diffClient.fetchArtifacts(profile: profile, request: req)

            let detail = (try? await detailTask) ?? nil
            let workspaces = try? await workspacesTask
            let subagents = try? await subagentsTask
            let browser = (try? await browserTask) ?? nil
            let artifactsRes = try? await artifactsListTask
            guard sessionState.isContentTokenCurrent(contentToken, activeProfileID: profile.id),
                  appState.isAuthenticated, !appState.isLocked else {
                return
            }
            if let detail {
                sessionState.fetchedPlannerMetadata = detail
            }
            if let workspaces {
                sessionState.fetchedDocWorkspaces = workspaces
            }
            if let subagents {
                sessionState.fetchedPlannerSubagents = subagents
            }
            sessionState.fetchedSharedBrowser = browser
            if let artifactsRes {
                sessionState.artifacts = artifactsRes.items
                sessionState.fetchedArtifactsSummary = NativeChatSessionArtifactsSummary(
                    supported: true,
                    totalCount: artifactsRes.items.count,
                    primaryCount: artifactsRes.items.count
                )
            }

            let resolvedDetail = detail ?? sessionState.fetchedPlannerMetadata
            if let wsID = resolvedDetail?.docWorkspaceId, !wsID.isEmpty,
               let (_, count) = try? await chatClient.fetchDocWorkspaceFileCount(profile: profile, workspaceID: wsID, hostID: hostID),
               sessionState.isContentTokenCurrent(contentToken, activeProfileID: profile.id),
               appState.isAuthenticated, !appState.isLocked {
                sessionState.fetchedDocWorkspaceFileCount = count
            }
            if let gemini = try? await chatClient.fetchGeminiLiveStatus(profile: profile, hostID: hostID, workspaceID: resolvedDetail?.workspaceId),
               sessionState.isContentTokenCurrent(contentToken, activeProfileID: profile.id),
               appState.isAuthenticated, !appState.isLocked {
                sessionState.fetchedGeminiLiveStatus = gemini
            }
        }
    }

    // MARK: - Info Tab Actions

    private func handleScheduleContinueAfterLimit() async {
        guard appState.isAuthenticated, !appState.isLocked else { return }
        if isInspectingActiveChatStore {
            let ok = await chatStore.scheduleContinueAfterLimit(profile: profile)
            if ok {
                rateLimitScheduledSuccess = true
                onToast(NativeToastPayload(kind: .success, message: "Continuation scheduled"))
            }
            return
        }
        guard let sid = sessionState.selectedSessionID, sessionState.selectedSessionKind == .session else { return }
        isSchedulingRateLimitContinue = true
        defer { isSchedulingRateLimitContinue = false }
        do {
            try await chatClient.scheduleContinueAfterLimit(profile: profile, sessionID: sid, hostID: effectiveHostID)
            rateLimitScheduledSuccess = true
            onToast(NativeToastPayload(kind: .success, message: "Continuation scheduled"))
        } catch {
            onToast(NativeToastPayload(kind: .info, message: error.localizedDescription))
        }
    }

    private func handleInterruptBackgroundTasks() async {
        guard appState.isAuthenticated, !appState.isLocked else { return }
        if isInspectingActiveChatStore {
            await chatStore.interrupt(profile: profile)
            return
        }
        guard let sid = sessionState.selectedSessionID else { return }
        if sessionState.selectedSessionKind == .plannerChat {
            try? await chatClient.interruptPlannerChat(profile: profile, chatID: sid, hostID: effectiveHostID)
            await refreshActiveTabContent()
        }
    }

    private func handleAttachDocWorkspace(_ docWorkspaceID: String?) async {
        guard appState.isAuthenticated, !appState.isLocked else { return }
        if isInspectingActiveChatStore {
            let ok = await chatStore.attachDocWorkspace(docWorkspaceID, profile: profile)
            if ok {
                onToast(NativeToastPayload(
                    kind: docWorkspaceID == nil ? .info : .success,
                    message: docWorkspaceID == nil ? "Detached workspace" : "Workspace updated"
                ))
            }
            return
        }
        guard let chatID = sessionState.selectedSessionID,
              sessionState.selectedSessionKind == .plannerChat else { return }
        isUpdatingDocWorkspace = true
        defer { isUpdatingDocWorkspace = false }
        do {
            if let updated = try await chatClient.updatePlannerChatDocWorkspace(
                profile: profile,
                chatID: chatID,
                hostID: effectiveHostID,
                docWorkspaceID: docWorkspaceID
            ) {
                sessionState.fetchedPlannerMetadata = updated
                sessionState.fetchedDocWorkspaceFileCount = 0
                onToast(NativeToastPayload(
                    kind: docWorkspaceID == nil ? .info : .success,
                    message: docWorkspaceID == nil ? "Detached workspace" : "Workspace updated"
                ))
                await refreshActiveTabContent()
            }
        } catch {
            onToast(NativeToastPayload(kind: .info, message: error.localizedDescription))
        }
    }

    private func handleCreateAndAttachDocWorkspace(path: String, createPath: Bool) async {
        guard appState.isAuthenticated, !appState.isLocked else { return }
        if isInspectingActiveChatStore {
            let ok = await chatStore.createAndAttachDocWorkspace(path: path, createPath: createPath, profile: profile)
            if ok {
                onToast(NativeToastPayload(kind: .success, message: "Workspace attached"))
            }
            return
        }
        guard let chatID = sessionState.selectedSessionID,
              sessionState.selectedSessionKind == .plannerChat else { return }
        isUpdatingDocWorkspace = true
        defer { isUpdatingDocWorkspace = false }
        do {
            let created = try await chatClient.createDocWorkspace(
                profile: profile,
                hostID: effectiveHostID,
                path: path,
                createPath: createPath
            )
            if let updated = try await chatClient.updatePlannerChatDocWorkspace(
                profile: profile,
                chatID: chatID,
                hostID: effectiveHostID,
                docWorkspaceID: created.id
            ) {
                sessionState.fetchedPlannerMetadata = updated
                if !sessionState.fetchedDocWorkspaces.contains(where: { $0.id == created.id }) {
                    sessionState.fetchedDocWorkspaces.append(created)
                }
                onToast(NativeToastPayload(kind: .success, message: "Workspace attached"))
                await refreshActiveTabContent()
            }
        } catch {
            onToast(NativeToastPayload(kind: .info, message: error.localizedDescription))
        }
    }

    private func askAgentAboutDiffLine(file: GitDiffFile, line: GitDiffLine) {
        guard let req = activeDiffRequest else { return }
        let prompt = GitDiffPromptFormatter.askAgentPrompt(
            filePath: file.newPath,
            lineNumber: line.anchorLineNumber,
            snippet: line.text
        )
        let payload = DiffViewerAskAgentPayload(
            sessionId: req.sessionId,
            hostId: req.hostId,
            kind: req.kind,
            filePath: file.newPath,
            lineNumber: line.anchorLineNumber,
            promptText: prompt
        )
        deliverAskAgentPrefillOnly(payload)
    }

    private func askAgentAboutCodeLine(
        request: FileBrowserOpenRequest,
        preview: WorkspaceFilePreviewResponseDTO,
        lineNumber: Int,
        lineText: String
    ) {
        if let payload = CodeReaderAskAgentFormatter.buildAskAgentPayload(
            request: request,
            filePath: preview.path,
            lineNumber: lineNumber,
            endLineNumber: nil,
            snippet: lineText,
            language: preview.language
        ) {
            deliverAskAgentPrefillOnly(payload)
        } else {
            let formatted = CodeReaderAskAgentFormatter.formatLineReference(
                filePath: preview.path,
                lineNumber: lineNumber,
                endLineNumber: nil,
                snippet: lineText,
                language: preview.language
            )
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(formatted, forType: .string)
            onToast(NativeToastPayload(kind: .clipboard, message: "Copied Ask Agent reference"))
        }
    }

    /// Pre-fills the adjacent native chat composer (when Fast-Path is active) or
    /// `WKWebView` composer via `pocketagent:native-diff-ask-agent` (NEVER auto-sends),
    /// falling back to clipboard copy if no composer can receive it.
    private func deliverAskAgentPrefillOnly(_ payload: DiffViewerAskAgentPayload) {
        if bridgeController.dispatchDiffAskAgent(payload) {
            if isSheet {
                inspectorStore.closeInspector()
            }
            onToast(NativeToastPayload(kind: .success, message: "Pre-filled composer (not sent)"))
        } else {
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(payload.promptText, forType: .string)
            onToast(NativeToastPayload(kind: .clipboard, message: "Copied Ask Agent reference (not sent)"))
        }
    }

    private func attachPairedTerminal(_ binding: WorkspacePairedTerminalBinding) {
        guard appState.isAuthenticated, !appState.isLocked else { return }
        pairedTerminalStore.attach(
            profile: profile,
            sessionID: binding.sessionID,
            hostID: binding.hostID,
            title: binding.title,
            agentDisplayName: "Shell",
            cwd: binding.cwd,
            isLive: true,
            adopted: binding.adopted,
            skipPermissionsEnabled: binding.skipPermissionsEnabled
        )
    }

    private func openArtifactPreview(_ item: DiffViewerArtifactItem) async {
        guard appState.isAuthenticated,
              !appState.isLocked,
              let originGuard = OriginGuard(allowedURLString: profile.urlString) else {
            sessionState.artifactsError = "Server origin is unavailable."
            return
        }
        switch MacOpsPolicy.resolveQuickLookRequest(for: item, profile: profile, requestIDPrefix: "insp_art_") {
        case .failure(let error):
            sessionState.artifactsError = error.message
        case .success(let qlRequest):
            sessionState.artifactsError = nil
            cleanupPreviewTempDir()
            let lockState = appState
            activeQuickLookHandle = MacQuickLookPresenter.shared.present(
                request: qlRequest,
                originGuard: originGuard,
                cookieProvider: appState.cookieProvider,
                isLockedProvider: { [weak lockState] in lockState?.isLocked ?? true }
            ) { result in
                activeQuickLookHandle = nil
                if result.status == "cancelled",
                   let reason = result.reason,
                   reason != .unmodified && reason != .user && reason != .dismissed {
                    sessionState.artifactsError = "Could not preview \(item.displayName) (\(reason.rawValue))."
                }
            }
        }
    }

    private func cleanupPreviewTempDir() {
        activeQuickLookHandle?.cancelAndDismiss(notifyReason: nil)
        activeQuickLookHandle = nil
    }

    private func resetPerSessionSubstores() {
        fileBrowserStore.clearAll()
        pairedTerminalStore.disconnectAndWipe()
        inspectorStore.clearPairedTerminal()
        cleanupPreviewTempDir()
        rateLimitScheduledSuccess = false
        isSchedulingRateLimitContinue = false
        isUpdatingDocWorkspace = false
    }

    private func wipeAllMemory(nextProfileID: UUID? = nil) {
        sessionState.wipeAll(nextProfileID: nextProfileID)
        resetPerSessionSubstores()
    }

    private func emptyPlaceholder(icon: String, title: String, detail: String) -> some View {
        VStack(spacing: 8) {
            Image(systemName: icon)
                .font(.title2)
                .foregroundStyle(.secondary)
            Text(title)
                .font(.subheadline.weight(.semibold))
            Text(detail)
                .font(.caption)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
        }
        .padding(20)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private func linePrefix(_ kind: GitDiffLineKind) -> String {
        switch kind {
        case .addition: return "+"
        case .deletion: return "-"
        case .context, .noNewline: return " "
        }
    }

    private func lineColor(_ kind: GitDiffLineKind) -> Color {
        switch kind {
        case .addition: return .green
        case .deletion: return .red
        case .context, .noNewline: return .secondary
        }
    }

    private func lineBackground(_ kind: GitDiffLineKind) -> Color {
        switch kind {
        case .addition: return Color.green.opacity(0.10)
        case .deletion: return Color.red.opacity(0.10)
        case .context, .noNewline: return Color.clear
        }
    }

    private func syntaxTintedLine(_ line: String, language: String?) -> Text {
        let tokens = CodeReaderSyntaxHighlighter.tokenizeLine(line, language: language)
        guard !tokens.isEmpty else { return Text(" ") }
        return tokens.reduce(Text("")) { partial, token in
            partial + Text(token.text).foregroundColor(codeTokenColor(token.kind))
        }
    }

    private func codeTokenColor(_ kind: NativeCodeTokenKind) -> Color {
        switch kind {
        case .plain: return Color(red: 0xE6 / 255.0, green: 0xEC / 255.0, blue: 0xF5 / 255.0)
        case .keyword: return Color(red: 0xFF / 255.0, green: 0x7B / 255.0, blue: 0xB0 / 255.0)
        case .string: return Color(red: 0xA5 / 255.0, green: 0xD6 / 255.0, blue: 0xFF / 255.0)
        case .comment: return Color(red: 0x8B / 255.0, green: 0x99 / 255.0, blue: 0xAF / 255.0)
        case .number: return Color(red: 0x79 / 255.0, green: 0xC0 / 255.0, blue: 0xFF / 255.0)
        case .typeName: return Color(red: 0xFF / 255.0, green: 0xA6 / 255.0, blue: 0x57 / 255.0)
        }
    }
}
#endif
