#if os(macOS)
import AppKit
import Foundation
import PocketAgentCore
import SwiftUI
import UniformTypeIdentifiers

/// Native macOS 14+ streaming Chat fast-path supporting both Pocket Agent chats
/// (SSE) and structured coding-agent sessions (WebSocket `/api/ws?v=21`) (PA-418).
///
/// Reuses Foundation-only `NativeChatStore`, `NativeChatClient`, and
/// `NativePromptQueueStore` from `PocketAgentCoreMac`, `MacSpeechDictationController`
/// from `MacQuickCapturePanel.swift`, and `MacDropHostingView` / `DropPayloadValidator`
/// from `MacDropTargetView.swift`.
///
/// Security & privacy invariants:
/// - **Strictly memory-only**: transcripts, queues, staged attachments, and drafts live
///   exclusively in RAM and wipe immediately on App Lock, logout, server switch, or deletion.
/// - **Never auto-approves**: every inline Approval Card action requires an explicit human
///   click (`explicitUserAction == true`), with zero timers; truncated/question/409 prompts
///   hand off to Full Web.
/// - **Pre-fill only**: drag-dropped text/URLs and Ask Agent diff/code references only
///   pre-fill the composer and never auto-send.
/// - **Skip-permissions disclosure**: displayed whenever the active session/chat bypasses
///   approvals.
public struct MacNativeChatView: View {
    @ObservedObject var appState: MacAppState
    @ObservedObject var chatStore: NativeChatStore
    @StateObject private var dictation = MacSpeechDictationController()

    public let profile: ServerProfile
    public let target: FastPathTargetSelection
    public let isInspectorOpen: Bool
    public let projects: [FleetProjectItem]
    public let onOpenFullWebView: (String) -> Void
    public let onOpenDiffViewer: (DiffViewerOpenRequest) -> Void
    public let onOpenBrowser: ((NativeBrowserOpenRequest) -> Void)?
    public let onOpenFilesInspector: () -> Void
    public let onOpenFilePath: ((String) -> Void)?
    public let onSelectTarget: ((FastPathTargetSelection) -> Void)?
    public let onOpenDocWorkspace: ((String, String) -> Void)?
    public let onOpenVoiceMode: (() -> Void)?
    public let onSessionStopped: (() -> Void)?
    public let onToggleInspector: () -> Void
    public let onToast: (NativeToastPayload) -> Void
    public let onApprovalResolved: ((String) -> Void)?
    public let onTurnCompleted: (() -> Void)?

    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.colorScheme) private var colorScheme

    private static let transcriptCoordSpace = "macNativeChat.transcript"
    private static let transcriptHorizontalInset: CGFloat = 12
    private static let turnBodyLeadingInset: CGFloat = 20
    private static let turnBodyTrailingInset: CGFloat = 12

    @State private var expandedToolIDs: Set<String> = []
    @State private var expandedThinkingIDs: Set<String> = []
    @State private var expandedApprovalIDs: Set<String> = []
    @State private var expandedPromptIDs: Set<String> = []
    @State private var headerWidth: CGFloat = 900
    @State private var showDisclosures: Bool = false
    @State private var showBackgroundTasks: Bool = false
    @State private var showTouchedFiles: Bool = false
    @State private var showingModePicker: Bool = false
    @State private var showingGeminiInfoPopover: Bool = false
    @State private var showingStopConfirmAlert: Bool = false
    @State private var showingDocWorkspacePickerSheet: Bool = false
    @State private var rateLimitScheduledSuccess: Bool = false
    @State private var windowHeight: Double = 0
    @State private var transcriptViewportHeight: Double = 0
    @State private var measuredContentWidth: CGFloat = 0
    @State private var headerHeights: [String: Double] = [:]
    @State private var stickyOverlay: NativeChatStickyOverlayState = .empty
    @State private var lastScrollGeometry: TranscriptScrollGeometry = .empty
    @State private var jumpHighlightedTurnID: String?
    @State private var jumpHighlightIntensity: Double = 0
    @State private var jumpHighlightTask: Task<Void, Never>?
    @State private var dictationBaseText: String = ""
    @State private var editingQueuedItem: NativeQueuedPromptItem?
    @State private var editingQueuedDraftText: String = ""
    @State private var attachmentLoadTask: Task<Void, Never>?

    public init(
        appState: MacAppState,
        chatStore: NativeChatStore,
        profile: ServerProfile,
        target: FastPathTargetSelection,
        isInspectorOpen: Bool,
        projects: [FleetProjectItem] = [],
        onOpenFullWebView: @escaping (String) -> Void,
        onOpenDiffViewer: @escaping (DiffViewerOpenRequest) -> Void,
        onOpenBrowser: ((NativeBrowserOpenRequest) -> Void)? = nil,
        onOpenFilesInspector: @escaping () -> Void,
        onOpenFilePath: ((String) -> Void)? = nil,
        onSelectTarget: ((FastPathTargetSelection) -> Void)? = nil,
        onOpenDocWorkspace: ((String, String) -> Void)? = nil,
        onOpenVoiceMode: (() -> Void)? = nil,
        onSessionStopped: (() -> Void)? = nil,
        onToggleInspector: @escaping () -> Void,
        onToast: @escaping (NativeToastPayload) -> Void,
        onApprovalResolved: ((String) -> Void)? = nil,
        onTurnCompleted: (() -> Void)? = nil
    ) {
        self.appState = appState
        self.chatStore = chatStore
        self.profile = profile
        self.target = target
        self.isInspectorOpen = isInspectorOpen
        self.projects = projects
        self.onOpenFullWebView = onOpenFullWebView
        self.onOpenDiffViewer = onOpenDiffViewer
        self.onOpenBrowser = onOpenBrowser
        self.onOpenFilesInspector = onOpenFilesInspector
        self.onOpenFilePath = onOpenFilePath
        self.onSelectTarget = onSelectTarget
        self.onOpenDocWorkspace = onOpenDocWorkspace
        self.onOpenVoiceMode = onOpenVoiceMode
        self.onSessionStopped = onSessionStopped
        self.onToggleInspector = onToggleInspector
        self.onToast = onToast
        self.onApprovalResolved = onApprovalResolved
        self.onTurnCompleted = onTurnCompleted
    }

    private var resolvedColorBadge: HostColorBadgeInfo? {
        HostColorTagResolver.resolveBadge(for: profile, hostID: target.hostID)
    }

    private var fallbackSkipPermissionsFlag: Bool {
        switch target {
        case .plannerChat(_, _, _, _, let skip): return skip
        case .codingSession(_, _, _, _, _, _, let skip): return skip
        case .conversation, .notesVault, .docWorkspace, .terminalSession: return false
        }
    }

    private var fallbackAgentDisplayName: String? {
        switch target {
        case .codingSession(_, _, _, let agentDisplayName, _, _, _),
             .conversation(_, _, _, let agentDisplayName, _):
            return agentDisplayName
        case .plannerChat, .notesVault, .docWorkspace, .terminalSession:
            return nil
        }
    }

    private var targetCwd: String? {
        switch target {
        case .codingSession(_, _, _, _, let cwd, _, _),
             .conversation(_, _, _, _, let cwd):
            return cwd
        default:
            return nil
        }
    }

    private var activeDisclosures: [NativeDisclosureItem] {
        switch target {
        case .codingSession:
            return NativeDisclosureBuilder.buildCodingSessionDisclosures(
                session: chatStore.sessionMetadata,
                currentModeID: chatStore.effectiveModeID,
                currentModeLabel: chatStore.currentModeInfo?.name ?? chatStore.effectiveModeID,
                fallbackSkipPermissions: fallbackSkipPermissionsFlag,
                fallbackAgentDisplayName: fallbackAgentDisplayName
            )
        case .plannerChat:
            return NativeDisclosureBuilder.buildPlannerChatDisclosures(
                chat: chatStore.plannerMetadata,
                attachedDocWorkspace: chatStore.attachedDocWorkspace,
                fallbackSkipToolApprovals: fallbackSkipPermissionsFlag
            )
        case .conversation, .notesVault, .docWorkspace, .terminalSession:
            return []
        }
    }

    private var resolvedGitContext: NativeChatGitContext? {
        guard target.isCodingSession else { return nil }
        return NativeChatHeaderFormatter.resolveGitContext(
            session: chatStore.sessionMetadata,
            projects: projects
        )
    }

    private var headerDisplayTitle: String {
        if let title = chatStore.sessionMetadata?.title.trimmingCharacters(in: .whitespacesAndNewlines),
           !title.isEmpty {
            return title
        }
        if let title = chatStore.plannerMetadata?.title?.trimmingCharacters(in: .whitespacesAndNewlines),
           !title.isEmpty {
            return title
        }
        return target.displayTitle
    }

    private var headerTitleTooltip: String {
        NativeChatHeaderFormatter.formatTitleTooltip(
            title: headerDisplayTitle,
            workspaceLabel: chatStore.sessionMetadata?.workspaceLabel ?? chatStore.plannerMetadata?.workspaceName,
            cwd: chatStore.sessionMetadata?.cwd ?? targetCwd
        )
    }

    private var showsStopButton: Bool {
        target.isCodingSession && (chatStore.sessionIsLive || chatStore.sessionMetadata?.resuming == true)
    }

    private var isCompactHeaderControls: Bool {
        headerWidth > 0 && headerWidth < 740
    }

    private var isCompactDisclosurePill: Bool {
        headerWidth > 0 && headerWidth < 620
    }

    private var supportsComposerInput: Bool {
        switch target {
        case .plannerChat:
            return true
        case .codingSession:
            return chatStore.sessionIsLive
        case .conversation, .notesVault, .docWorkspace, .terminalSession:
            return false
        }
    }

    private var canAcceptComposerMedia: Bool {
        !appState.isLocked && supportsComposerInput
    }

    private var observedSpendLabel: String? {
        guard let spend = chatStore.observedSpendSummary, spend.hasAnyMetric else { return nil }
        var parts: [String] = []
        if let tokens = spend.totalTokens, tokens > 0 {
            parts.append("\(tokens) tok")
        }
        if let usd = spend.spendUsd, usd > 0 {
            parts.append(String(format: "$%.4f", usd))
        }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    public var body: some View {
        MacDropHostingView(
            isDropEnabled: canAcceptComposerMedia,
            onDropValidated: { batch in
                handleValidatedDrop(batch)
            }
        ) {
            chatBodyContent
        }
        .accessibilityIdentifier("macNativeChat.view")
        .task(id: "\(profile.id.uuidString):\(target.id)") {
            dictation.onTranscriptUpdate = { recognized in
                guard !appState.isLocked else { return }
                chatStore.draftText = OnDeviceSpeechPolicy.mergeDictatedText(
                    base: dictationBaseText,
                    dictated: recognized
                )
            }
            chatStore.onRequiresFullView = { route in
                onOpenFullWebView(route)
            }
            resetTransientUIState()
            await chatStore.open(target: target, profile: profile)
        }
        .onChange(of: chatStore.isStreaming) { wasStreaming, isNowStreaming in
            if wasStreaming && !isNowStreaming && !appState.isLocked {
                onTurnCompleted?()
            }
        }
        .onChange(of: appState.isLocked) { _, locked in
            if locked {
                dictation.cancel()
                resetTransientUIState()
            }
        }
        .onChange(of: appState.memoryWipeSequence) { _, _ in
            dictation.cancel()
            resetTransientUIState()
        }
        .onChange(of: appState.authLogoutSequence) { _, _ in
            dictation.cancel()
            resetTransientUIState()
        }
        .onDisappear {
            dictation.cancel()
            resetTransientUIState()
            chatStore.disconnectStreamsForDisappear(targetID: target.id)
        }
        .sheet(item: $editingQueuedItem) { item in
            editQueuedPromptSheet(item)
        }
        .sheet(isPresented: $showingDocWorkspacePickerSheet) {
            MacDocWorkspaceFolderPickerSheet(
                isLocked: appState.isLocked,
                onBrowse: { path in
                    try await chatStore.browseHostDirectory(path: path, profile: profile)
                },
                onPick: { pickedPath, shouldCreate in
                    showingDocWorkspacePickerSheet = false
                    Task { @MainActor in
                        let ok = await chatStore.createAndAttachDocWorkspace(
                            path: pickedPath,
                            createPath: shouldCreate,
                            profile: profile
                        )
                        if ok {
                            onToast(NativeToastPayload(kind: .success, message: "Workspace attached"))
                        }
                    }
                },
                onCancel: {
                    showingDocWorkspacePickerSheet = false
                }
            )
        }
        .alert(
            "Terminate this session?",
            isPresented: $showingStopConfirmAlert
        ) {
            Button(chatStore.isStoppingSession ? "Stopping…" : "Terminate", role: .destructive) {
                Task { @MainActor in
                    let stopped = await chatStore.stopActiveCodingSession(profile: profile)
                    if stopped {
                        onToast(NativeToastPayload(kind: .info, message: "Session stopped"))
                        onSessionStopped?()
                    }
                }
            }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("The agent will be stopped.")
        }
        .onChange(of: activeDisclosures.isEmpty) { _, isEmpty in
            if isEmpty { showDisclosures = false }
        }
        .onChange(of: chatStore.backgroundTasks.isEmpty) { _, isEmpty in
            if isEmpty { showBackgroundTasks = false }
        }
        .onChange(of: chatStore.touchedFiles.isEmpty) { _, isEmpty in
            if isEmpty { showTouchedFiles = false }
        }
        .onChange(of: chatStore.effectiveRateLimit) { _, limit in
            if limit == nil { rateLimitScheduledSuccess = false }
        }
        .alert(
            "On-Device Dictation Unavailable",
            isPresented: Binding(
                get: { dictation.cloudDisclosureMessage != nil && !appState.isLocked },
                set: { if !$0 { dictation.cloudDisclosureMessage = nil } }
            )
        ) {
            Button("Use Apple Dictation") {
                dictation.cloudDisclosureMessage = nil
                Task { @MainActor in
                    await dictation.start(allowCloudFallback: true)
                }
            }
            Button("Cancel", role: .cancel) {
                dictation.cloudDisclosureMessage = nil
            }
        } message: {
            Text(dictation.cloudDisclosureMessage ?? "")
        }
    }

    private func resetTransientUIState() {
        attachmentLoadTask?.cancel()
        attachmentLoadTask = nil
        jumpHighlightTask?.cancel()
        jumpHighlightTask = nil
        jumpHighlightedTurnID = nil
        jumpHighlightIntensity = 0
        expandedToolIDs.removeAll()
        expandedThinkingIDs.removeAll()
        expandedApprovalIDs.removeAll()
        expandedPromptIDs.removeAll()
        showDisclosures = false
        showBackgroundTasks = false
        showTouchedFiles = false
        showingModePicker = false
        showingGeminiInfoPopover = false
        showingStopConfirmAlert = false
        showingDocWorkspacePickerSheet = false
        rateLimitScheduledSuccess = false
        headerHeights.removeAll()
        stickyOverlay = .empty
        lastScrollGeometry = .empty
        editingQueuedItem = nil
        editingQueuedDraftText = ""
        dictationBaseText = ""
    }

    // MARK: - Main Column Layout

    private var chatBodyContent: some View {
        VStack(spacing: 0) {
            chatHeaderBar

            if showDisclosures && !activeDisclosures.isEmpty {
                MacDisclosureDrawer(
                    items: activeDisclosures,
                    enableEscapeDismiss: true,
                    onClose: { showDisclosures = false }
                )
            }

            if showsAgentStrip {
                agentStripBar
            }

            if showBackgroundTasks && !chatStore.backgroundTasks.isEmpty {
                MacBackgroundTasksDrawer(
                    items: chatStore.backgroundTasks,
                    busyNote: target.isCodingSession ? "Session stays busy until finished" : nil,
                    isLocked: appState.isLocked,
                    isCancellingTimer: chatStore.isCancellingWakeTimer,
                    enableEscapeDismiss: !(showDisclosures && !activeDisclosures.isEmpty),
                    onInterrupt: target.isCodingSession ? {
                        Task { @MainActor in
                            await chatStore.interrupt(profile: profile)
                        }
                    } : nil,
                    onCancelWakeTimer: target.isPlannerChat ? {
                        Task { @MainActor in
                            await chatStore.cancelPlannerWakeTimer(profile: profile)
                        }
                    } : nil,
                    onOpenTarget: { subTarget in
                        if let onSelectTarget {
                            onSelectTarget(subTarget)
                        } else {
                            onOpenFullWebView(subTarget.fullWebHashRoute)
                        }
                    },
                    onToast: onToast,
                    onClose: { showBackgroundTasks = false }
                )
            }

            if showTouchedFiles && !chatStore.touchedFiles.isEmpty {
                MacTouchedFilesDrawer(
                    files: chatStore.touchedFiles,
                    sessionCwd: chatStore.sessionMetadata?.cwd ?? targetCwd,
                    isDisabled: appState.isLocked,
                    enableEscapeDismiss: !(showDisclosures && !activeDisclosures.isEmpty)
                        && !(showBackgroundTasks && !chatStore.backgroundTasks.isEmpty),
                    onOpenCodeReader: { relPath in
                        if let onOpenFilePath {
                            onOpenFilePath(relPath)
                        } else {
                            onOpenFilesInspector()
                        }
                    },
                    onOpenDiff: { relPath in
                        if let base = target.diffViewerRequest {
                            onOpenDiffViewer(DiffViewerOpenRequest(
                                sessionId: base.sessionId,
                                hostId: base.hostId,
                                initialPath: relPath,
                                kind: base.kind,
                                initialTab: .diff,
                                transport: base.transport
                            ))
                        }
                    },
                    onClose: { showTouchedFiles = false }
                )
            }

            if target.isCodingSession, let limit = chatStore.effectiveRateLimit {
                MacRateLimitBanner(
                    limit: limit,
                    isScheduling: chatStore.isSchedulingRateLimitContinue,
                    scheduledSuccess: rateLimitScheduledSuccess,
                    isDisabled: appState.isLocked,
                    onScheduleContinue: {
                        Task { @MainActor in
                            let ok = await chatStore.scheduleContinueAfterLimit(profile: profile)
                            if ok {
                                rateLimitScheduledSuccess = true
                                onToast(NativeToastPayload(kind: .success, message: "Continuation scheduled"))
                            }
                        }
                    }
                )
            }

            if target.isPlannerChat,
               let parentChatID = chatStore.plannerMetadata?.parentChatId,
               !parentChatID.isEmpty {
                subagentParentChatBanner(parentChatID: parentChatID)
            }

            if target.isCodingSession && chatStore.sessionMetadata?.resuming == true {
                HStack(spacing: 8) {
                    ProgressView()
                        .controlSize(.mini)
                    Text(chatStore.sessionMetadata?.resumingReason ?? "Resuming after a server restart…")
                        .font(.system(size: 12))
                        .foregroundStyle(.secondary)
                    Spacer()
                    Button("Stop") {
                        showingStopConfirmAlert = true
                    }
                    .controlSize(.mini)
                    .disabled(appState.isLocked)
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 6)
                .background(Color.orange.opacity(0.09))
                .overlay(alignment: .bottom) { Divider() }
                .accessibilityIdentifier("macNativeChat.resumingBanner")
            }

            if let err = chatStore.errorMessage ?? dictation.errorMessage {
                HStack(spacing: 8) {
                    Image(systemName: "exclamationmark.circle.fill")
                        .foregroundStyle(.red)
                    Text(err)
                        .font(.system(size: 12))
                        .lineLimit(3)
                    Spacer()
                    if dictation.errorMessage != nil && chatStore.errorMessage == nil {
                        Button("Dismiss") {
                            dictation.errorMessage = nil
                        }
                        .controlSize(.mini)
                    }
                    Button("Open Full Web") {
                        onOpenFullWebView(target.fullWebHashRoute)
                    }
                    .controlSize(.mini)
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 7)
                .background(Color.red.opacity(0.08))
                .accessibilityIdentifier("macNativeChat.errorBanner")
            }

            transcriptScrollView

            if !chatStore.pendingBrowserHelps.isEmpty {
                pendingBrowserHelpsDock
            }

            if !chatStore.pendingApprovals.isEmpty {
                pendingApprovalsDock
            }

            if !chatStore.queuedPrompts.isEmpty {
                promptQueueManagerDock
            }

            composerBar
        }
        .background(Color(nsColor: .textBackgroundColor))
    }

    // MARK: - Header Bar (PA-431 Topbar Parity)

    private var chatHeaderBar: some View {
        HStack(spacing: 8) {
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text(headerDisplayTitle)
                        .font(.system(size: 14, weight: .semibold))
                        .lineLimit(1)
                        .truncationMode(.tail)
                        .help(headerTitleTooltip)
                    if let badge = resolvedColorBadge {
                        MacHostColorBadgePill(badge: badge, compact: true)
                    }
                }
                MacSessionHeaderSubtitle(
                    target: target,
                    session: chatStore.sessionMetadata,
                    planner: chatStore.plannerMetadata,
                    git: resolvedGitContext,
                    modelLabel: chatStore.resolvedModelLabel,
                    isReconnecting: chatStore.isReconnecting
                )
            }
            .frame(minWidth: 140, alignment: .leading)
            .layoutPriority(1)

            Spacer(minLength: 6)

            if !activeDisclosures.isEmpty {
                MacDisclosurePillButton(
                    items: activeDisclosures,
                    isOpen: showDisclosures,
                    isCompact: isCompactDisclosurePill,
                    isDisabled: appState.isLocked,
                    onToggle: {
                        withAnimation(reduceMotion ? nil : .easeInOut(duration: 0.14)) {
                            showDisclosures.toggle()
                        }
                    }
                )
            }

            MacConnectionStatusBadges(
                connection: chatStore.connectionBadgeState,
                status: chatStore.sessionStatusBadge
            )

            if let browser = chatStore.sharedBrowser {
                Button {
                    guard !appState.isLocked else { return }
                    let req = browser.openRequest(
                        hostID: target.hostID,
                        hostLabel: resolvedColorBadge?.label
                    )
                    if let onOpenBrowser {
                        onOpenBrowser(req)
                    } else {
                        onOpenFullWebView(FastPathRouteBuilder.browserHash(
                            browserID: browser.id,
                            hostID: target.hostID
                        ))
                    }
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: "globe")
                            .font(.system(size: 11, weight: .medium))
                        if !isCompactHeaderControls {
                            Text("Browser")
                                .font(.caption.weight(.medium))
                        }
                        if browser.isRunning {
                            Circle()
                                .fill(Color.green)
                                .frame(width: 6, height: 6)
                        }
                    }
                }
                .controlSize(.small)
                .disabled(appState.isLocked)
                .help(browser.tooltip)
                .accessibilityLabel(browser.isRunning ? "Shared Browser (running)" : "Open Shared Browser")
                .accessibilityIdentifier("macNativeChat.sharedBrowserButton")
            }

            if showsStopButton {
                Button(role: .destructive) {
                    showingStopConfirmAlert = true
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: "stop.fill")
                            .font(.system(size: 10, weight: .bold))
                        if !isCompactHeaderControls {
                            Text("Stop")
                                .font(.caption.weight(.semibold))
                        }
                    }
                }
                .buttonStyle(.bordered)
                .tint(.red)
                .controlSize(.small)
                .disabled(appState.isLocked || chatStore.isStoppingSession)
                .help("Terminate this coding session")
                .accessibilityLabel("Stop session")
                .accessibilityIdentifier("macNativeChat.stopSessionButton")
            }

            if target.isCodingSession {
                Button {
                    onOpenFilesInspector()
                } label: {
                    if isCompactHeaderControls {
                        Image(systemName: "folder")
                            .font(.caption.weight(.medium))
                    } else {
                        Label("Files", systemImage: "folder")
                            .font(.caption.weight(.medium))
                    }
                }
                .controlSize(.small)
                .disabled(appState.isLocked)
                .help("Browse workspace files and Code Reader (⌘⇧O)")
                .accessibilityLabel("Browse workspace files")
                .accessibilityIdentifier("macNativeChat.filesButton")
            }

            Button {
                onToggleInspector()
            } label: {
                Image(systemName: isInspectorOpen ? "sidebar.right" : "sidebar.trailing")
                    .foregroundStyle(isInspectorOpen ? Color.accentColor : .secondary)
            }
            .buttonStyle(.borderless)
            .disabled(appState.isLocked)
            .help(isInspectorOpen ? "Hide Workspace Inspector (⌘⌥I)" : "Show Workspace Inspector (⌘⌥I)")
            .accessibilityLabel(isInspectorOpen ? "Hide Inspector" : "Show Inspector")
            .accessibilityIdentifier("macNativeChat.toggleInspectorButton")

            Button {
                onOpenFullWebView(target.fullWebHashRoute)
            } label: {
                if isCompactHeaderControls {
                    Image(systemName: "safari")
                        .font(.caption.weight(.semibold))
                } else {
                    Label("Full Web", systemImage: "safari")
                        .font(.caption.weight(.semibold))
                }
            }
            .controlSize(.small)
            .disabled(appState.isLocked)
            .help("Open this conversation in the full web view")
            .accessibilityLabel("Open Full Web")
            .accessibilityIdentifier("macNativeChat.fullWebButton")
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
        .background(Color(nsColor: .controlBackgroundColor))
        .background {
            GeometryReader { geo in
                Color.clear.onChange(of: geo.size.width, initial: true) { _, newWidth in
                    if abs(newWidth - headerWidth) > 2 {
                        headerWidth = newWidth
                    }
                }
            }
        }
        .overlay(alignment: .bottom) {
            Divider()
        }
    }

    // MARK: - Secondary .agent-strip Status & Chip Bar (PA-431)

    private var showsAgentStrip: Bool {
        switch target {
        case .codingSession:
            return true
        case .plannerChat:
            return true
        case .conversation:
            return !chatStore.touchedFiles.isEmpty || observedSpendLabel != nil
        case .notesVault, .docWorkspace, .terminalSession:
            return false
        }
    }

    private var agentStripBar: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                if target.isCodingSession || target.id.hasPrefix("conv:") {
                    codingSessionStripChips
                } else if target.isPlannerChat {
                    plannerChatStripChips
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 6)
        }
        .frame(minHeight: 36)
        .background(Color(nsColor: .controlBackgroundColor).opacity(0.65))
        .overlay(alignment: .bottom) {
            Divider()
        }
        .accessibilityIdentifier("macNativeChat.agentStrip")
    }

    @ViewBuilder
    private var codingSessionStripChips: some View {
        if let session = chatStore.sessionMetadata,
           let holder = NativeChatHeaderFormatter.describeHolderMode(session: session) {
            let holderTint: Color = (holder.mode == .held || holder.mode == .tmux) ? .green : .secondary
            HStack(spacing: 5) {
                Circle()
                    .fill(holderTint)
                    .frame(width: 6, height: 6)
                Text(holder.label)
                    .font(.system(size: 11, weight: holder.mode == .direct ? .medium : .semibold))
            }
            .foregroundStyle(holderTint)
            .padding(.horizontal, 8)
            .frame(height: 24)
            .background(
                holder.mode == .direct
                    ? Color.primary.opacity(0.04)
                    : holderTint.opacity(0.11),
                in: Capsule()
            )
            .overlay(
                Capsule().stroke(
                    holder.mode == .direct
                        ? Color.primary.opacity(0.12)
                        : holderTint.opacity(0.30),
                    lineWidth: 1
                )
            )
            .help(holder.tooltip)
            .accessibilityLabel("Session durability: \(holder.label). \(holder.tooltip)")
            .accessibilityIdentifier("macNativeChat.holderModeChip")
        }

        if chatStore.sessionMetadata?.desktopMcpAttached == true {
            HStack(spacing: 4) {
                Image(systemName: "laptopcomputer")
                    .font(.system(size: 10.5, weight: .semibold))
                Text("Desktop control")
                    .font(.system(size: 11, weight: .semibold))
            }
            .foregroundStyle(Color(nsColor: .systemRed))
            .padding(.horizontal, 8)
            .frame(height: 24)
            .background(Color.red.opacity(0.11), in: Capsule())
            .overlay(Capsule().stroke(Color.red.opacity(0.30), lineWidth: 1))
            .help("Desktop MCP is attached — this agent can capture the screen and send approval-gated input on this host.")
            .accessibilityIdentifier("macNativeChat.desktopControlChip")
        }

        if !chatStore.backgroundTasks.isEmpty {
            MacBackgroundTasksPill(
                items: chatStore.backgroundTasks,
                isOpen: showBackgroundTasks,
                isDisabled: appState.isLocked,
                onToggle: {
                    withAnimation(reduceMotion ? nil : .easeInOut(duration: 0.14)) {
                        showBackgroundTasks.toggle()
                    }
                },
                onTimerElapsed: nil
            )
        }

        if chatStore.sessionIsLive && !chatStore.availableModes.isEmpty {
            let currentMode = chatStore.currentModeInfo
            let modeName = currentMode?.name ?? chatStore.effectiveModeID ?? "Default"
            let autoApproves = NativeDisclosureBuilder.isAutoApprovingAgentMode(currentMode?.id ?? chatStore.effectiveModeID)
            let isPlan = (currentMode?.id ?? chatStore.effectiveModeID)?.lowercased() == "plan"
            let chipTint: Color = autoApproves ? Color(nsColor: .systemRed) : (isPlan ? Color.accentColor : .primary)
            let isDisconnected = chatStore.connectionBadgeState != .connected

            Button {
                showingModePicker.toggle()
            } label: {
                HStack(spacing: 4) {
                    Text("Mode: \(modeName)")
                        .font(.system(size: 11, weight: (autoApproves || isPlan) ? .semibold : .medium))
                    Image(systemName: "chevron.down")
                        .font(.system(size: 9, weight: .bold))
                        .opacity(0.75)
                }
                .foregroundStyle(chipTint)
                .padding(.horizontal, 8)
                .frame(height: 24)
                .background(
                    autoApproves
                        ? Color.red.opacity(0.11)
                        : (isPlan ? Color.accentColor.opacity(0.11) : Color.primary.opacity(0.05)),
                    in: Capsule()
                )
                .overlay(
                    Capsule().stroke(
                        autoApproves
                            ? Color.red.opacity(0.32)
                            : (isPlan ? Color.accentColor.opacity(0.32) : Color.primary.opacity(0.14)),
                        lineWidth: 1
                    )
                )
            }
            .buttonStyle(.plain)
            .disabled(isDisconnected || appState.isLocked)
            .opacity(isDisconnected ? 0.55 : 1.0)
            .popover(isPresented: $showingModePicker, arrowEdge: .bottom) {
                MacAgentModePopover(
                    modes: chatStore.availableModes,
                    currentModeID: currentMode?.id ?? chatStore.effectiveModeID,
                    skipPermissionsEnabled: chatStore.sessionMetadata?.skipPermissionsEnabled ?? fallbackSkipPermissionsFlag,
                    onPick: { pickedModeID in
                        showingModePicker = false
                        Task { @MainActor in
                            await chatStore.setAgentMode(pickedModeID, profile: profile)
                        }
                    }
                )
            }
            .help("Agent mode: \(modeName). Click to switch mode.")
            .accessibilityLabel("Agent mode: \(modeName)")
            .accessibilityIdentifier("macNativeChat.agentModeChip")
        }

        if let usage = chatStore.contextUsage {
            let meter = NativeChatHeaderFormatter.formatContextUsage(usage)
            let fillTint: Color = {
                switch meter.level {
                case .normal: return Color.accentColor
                case .warn: return Color(nsColor: .systemOrange)
                case .danger: return Color(nsColor: .systemRed)
                }
            }()
            let textTint: Color = meter.level == .normal ? .secondary : fillTint

            HStack(spacing: 6) {
                ZStack(alignment: .leading) {
                    Capsule()
                        .fill(Color.primary.opacity(0.12))
                        .frame(width: 36, height: 5)
                    Capsule()
                        .fill(fillTint)
                        .frame(width: max(2, 36 * CGFloat(meter.percent) / 100.0), height: 5)
                }
                Text(meter.label)
                    .font(.system(size: 11, weight: meter.level == .danger ? .semibold : .medium).monospacedDigit())
                    .foregroundStyle(textTint)
            }
            .padding(.horizontal, 8)
            .frame(height: 24)
            .background(Color.primary.opacity(0.045), in: Capsule())
            .overlay(Capsule().stroke(Color.primary.opacity(0.12), lineWidth: 1))
            .help(meter.detail)
            .accessibilityLabel(meter.detail)
            .accessibilityIdentifier("macNativeChat.contextMeterChip")
        }

        if !chatStore.touchedFiles.isEmpty {
            let count = chatStore.touchedFiles.count
            Button {
                withAnimation(reduceMotion ? nil : .easeInOut(duration: 0.14)) {
                    showTouchedFiles.toggle()
                }
            } label: {
                HStack(spacing: 4) {
                    Image(systemName: "doc.on.doc")
                        .font(.system(size: 10, weight: .medium))
                    Text("\(count) file\(count == 1 ? "" : "s") touched")
                        .font(.system(size: 11, weight: .medium).monospacedDigit())
                    Image(systemName: "chevron.down")
                        .font(.system(size: 9, weight: .bold))
                        .rotationEffect(.degrees(showTouchedFiles ? 180 : 0))
                        .opacity(0.75)
                }
                .foregroundStyle(showTouchedFiles ? Color.accentColor : .primary)
                .padding(.horizontal, 8)
                .frame(height: 24)
                .background(
                    showTouchedFiles ? Color.accentColor.opacity(0.12) : Color.primary.opacity(0.05),
                    in: Capsule()
                )
                .overlay(
                    Capsule().stroke(
                        showTouchedFiles ? Color.accentColor.opacity(0.35) : Color.primary.opacity(0.14),
                        lineWidth: 1
                    )
                )
            }
            .buttonStyle(.plain)
            .disabled(appState.isLocked)
            .help("Toggle touched files list")
            .accessibilityIdentifier("macNativeChat.filesTouchedChip")
        }

        if let diffReq = target.diffViewerRequest, target.isCodingSession {
            Button {
                onOpenDiffViewer(diffReq)
            } label: {
                HStack(spacing: 4) {
                    Image(systemName: "doc.text.magnifyingglass")
                        .font(.system(size: 10.5, weight: .medium))
                    Text("Diff")
                        .font(.system(size: 11, weight: .medium))
                }
                .foregroundStyle(.primary)
                .padding(.horizontal, 8)
                .frame(height: 24)
                .background(Color.primary.opacity(0.05), in: Capsule())
                .overlay(Capsule().stroke(Color.primary.opacity(0.14), lineWidth: 1))
            }
            .buttonStyle(.plain)
            .disabled(appState.isLocked)
            .help("Review working-tree Git Diff (⌘⇧D)")
            .accessibilityIdentifier("macNativeChat.diffChip")
        }

        if target.isCodingSession,
           (chatStore.artifactsSupported || chatStore.artifactsTotalCount > 0),
           let baseDiff = target.diffViewerRequest {
            Button {
                onOpenDiffViewer(DiffViewerOpenRequest(
                    sessionId: baseDiff.sessionId,
                    hostId: baseDiff.hostId,
                    kind: baseDiff.kind,
                    initialTab: .artifacts,
                    transport: baseDiff.transport
                ))
            } label: {
                HStack(spacing: 4) {
                    Image(systemName: "doc.richtext")
                        .font(.system(size: 10.5, weight: .medium))
                    Text("Artifacts")
                        .font(.system(size: 11, weight: .medium))
                    if chatStore.primaryArtifactCount > 0 {
                        Text("\(chatStore.primaryArtifactCount)")
                            .font(.system(size: 10, weight: .bold).monospacedDigit())
                            .foregroundStyle(.white)
                            .padding(.horizontal, 5)
                            .padding(.vertical, 0.5)
                            .background(Color.accentColor, in: Capsule())
                    }
                }
                .foregroundStyle(.primary)
                .padding(.horizontal, 8)
                .frame(height: 24)
                .background(Color.primary.opacity(0.05), in: Capsule())
                .overlay(Capsule().stroke(Color.primary.opacity(0.14), lineWidth: 1))
            }
            .buttonStyle(.plain)
            .disabled(appState.isLocked)
            .help("View session artifacts")
            .accessibilityIdentifier("macNativeChat.artifactsChip")
        }

        if let extraDirs = chatStore.sessionMetadata?.additionalDirectories, !extraDirs.isEmpty {
            Text("+\(extraDirs.count) dir\(extraDirs.count == 1 ? "" : "s")")
                .font(.system(size: 11, weight: .medium).monospacedDigit())
                .foregroundStyle(.secondary)
                .padding(.horizontal, 8)
                .frame(height: 24)
                .background(Color.primary.opacity(0.04), in: Capsule())
                .overlay(Capsule().stroke(Color.primary.opacity(0.12), lineWidth: 1))
                .help("Additional directories:\n\(extraDirs.joined(separator: "\n"))")
                .accessibilityIdentifier("macNativeChat.additionalDirsChip")
        }

        if let spendLabel = observedSpendLabel {
            Text(spendLabel)
                .font(.system(size: 11, weight: .medium).monospacedDigit())
                .foregroundStyle(.secondary)
                .padding(.horizontal, 8)
                .frame(height: 24)
                .background(Color.primary.opacity(0.04), in: Capsule())
                .overlay(Capsule().stroke(Color.primary.opacity(0.12), lineWidth: 1))
                .help("Observed session usage and cost")
                .accessibilityIdentifier("macNativeChat.spendChip")
        }
    }

    @ViewBuilder
    private var plannerChatStripChips: some View {
        if !chatStore.backgroundTasks.isEmpty {
            MacBackgroundTasksPill(
                items: chatStore.backgroundTasks,
                isOpen: showBackgroundTasks,
                isDisabled: appState.isLocked,
                onToggle: {
                    withAnimation(reduceMotion ? nil : .easeInOut(duration: 0.14)) {
                        showBackgroundTasks.toggle()
                    }
                },
                onTimerElapsed: {
                    Task { @MainActor in
                        await chatStore.refreshHeaderMetadata(profile: profile)
                    }
                }
            )
        }

        // Document Workspace attach / switch / detach controls (mirrors PlannerChatPane.tsx)
        HStack(spacing: 4) {
            if let attached = chatStore.attachedDocWorkspace {
                Button {
                    guard !appState.isLocked else { return }
                    if let onOpenDocWorkspace {
                        onOpenDocWorkspace(attached.id, attached.name)
                    } else {
                        onOpenFullWebView(target.fullWebHashRoute)
                    }
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: "folder.fill")
                            .font(.system(size: 10.5))
                            .foregroundStyle(Color.accentColor)
                        Text(attached.name)
                            .font(.system(size: 11, weight: .semibold))
                            .lineLimit(1)
                        if chatStore.attachedDocWorkspaceFileCount > 0 {
                            Text("\(chatStore.attachedDocWorkspaceFileCount)")
                                .font(.system(size: 10, weight: .bold).monospacedDigit())
                                .foregroundStyle(.white)
                                .padding(.horizontal, 5)
                                .padding(.vertical, 0.5)
                                .background(Color.accentColor, in: Capsule())
                        }
                    }
                    .foregroundStyle(.primary)
                    .padding(.horizontal, 8)
                    .frame(height: 24)
                    .background(Color.accentColor.opacity(0.10), in: Capsule())
                    .overlay(Capsule().stroke(Color.accentColor.opacity(0.28), lineWidth: 1))
                }
                .buttonStyle(.plain)
                .disabled(appState.isLocked)
                .help(attached.path.isEmpty ? "Workspace: \(attached.name)" : "Workspace: \(attached.name) (\(attached.path))")
                .accessibilityIdentifier("macNativeChat.attachedDocWorkspaceButton")
            }

            Menu {
                if chatStore.docWorkspaces.isEmpty {
                    Text("No document workspaces yet")
                } else {
                    ForEach(chatStore.docWorkspaces) { ws in
                        let isCurrent = ws.id == chatStore.plannerMetadata?.docWorkspaceId
                        Button {
                            Task { @MainActor in
                                let ok = await chatStore.attachDocWorkspace(ws.id, profile: profile)
                                if ok {
                                    onToast(NativeToastPayload(kind: .success, message: "Attached \(ws.name)"))
                                }
                            }
                        } label: {
                            if isCurrent {
                                Label("\(ws.name) — \(ws.path)", systemImage: "checkmark")
                            } else {
                                Text(ws.path.isEmpty ? ws.name : "\(ws.name) — \(ws.path)")
                            }
                        }
                    }
                }

                Divider()

                Button {
                    showingDocWorkspacePickerSheet = true
                } label: {
                    Label("+ New workspace folder…", systemImage: "folder.badge.plus")
                }

                if chatStore.plannerMetadata?.docWorkspaceId != nil {
                    Button(role: .destructive) {
                        Task { @MainActor in
                            let ok = await chatStore.attachDocWorkspace(nil, profile: profile)
                            if ok {
                                onToast(NativeToastPayload(kind: .info, message: "Detached workspace"))
                            }
                        }
                    } label: {
                        Label("Detach workspace", systemImage: "folder.badge.minus")
                    }
                }
            } label: {
                HStack(spacing: 4) {
                    Image(systemName: "folder")
                        .font(.system(size: 10.5))
                    if chatStore.attachedDocWorkspace == nil {
                        Text("Workspace")
                            .font(.system(size: 11, weight: .medium))
                    }
                    Image(systemName: "chevron.down")
                        .font(.system(size: 9, weight: .bold))
                        .opacity(0.75)
                }
                .foregroundStyle(.primary)
                .padding(.horizontal, 8)
                .frame(height: 24)
                .background(Color.primary.opacity(0.05), in: Capsule())
                .overlay(Capsule().stroke(Color.primary.opacity(0.14), lineWidth: 1))
            }
            .menuStyle(.borderlessButton)
            .fixedSize()
            .disabled(appState.isLocked || chatStore.isUpdatingDocWorkspace)
            .help(chatStore.attachedDocWorkspace != nil ? "Switch or detach document workspace" : "Attach a document workspace folder")
            .accessibilityIdentifier("macNativeChat.docWorkspaceMenu")
        }

        if let diffReq = target.diffViewerRequest {
            Button {
                onOpenDiffViewer(diffReq)
            } label: {
                HStack(spacing: 4) {
                    Image(systemName: "doc.richtext")
                        .font(.system(size: 10.5, weight: .medium))
                    Text("Artifacts")
                        .font(.system(size: 11, weight: .medium))
                    if chatStore.artifactsTotalCount > 0 {
                        Text("\(chatStore.artifactsTotalCount)")
                            .font(.system(size: 10, weight: .bold).monospacedDigit())
                            .foregroundStyle(.white)
                            .padding(.horizontal, 5)
                            .padding(.vertical, 0.5)
                            .background(Color.accentColor, in: Capsule())
                    }
                }
                .foregroundStyle(.primary)
                .padding(.horizontal, 8)
                .frame(height: 24)
                .background(Color.primary.opacity(0.05), in: Capsule())
                .overlay(Capsule().stroke(Color.primary.opacity(0.14), lineWidth: 1))
            }
            .buttonStyle(.plain)
            .disabled(appState.isLocked)
            .help("Artifacts generated in this workspace")
            .accessibilityIdentifier("macNativeChat.plannerArtifactsButton")
        }

        // Gemini Live toggle + standing ⓘ disclosure popover (mirrors PlannerChatPane.tsx)
        HStack(spacing: 3) {
            let gemini = chatStore.geminiLiveStatus
            Button {
                guard !appState.isLocked, gemini.isConfigured else { return }
                if let onOpenVoiceMode {
                    onOpenVoiceMode()
                } else {
                    onOpenFullWebView(target.fullWebHashRoute)
                }
            } label: {
                HStack(spacing: 4) {
                    Image(systemName: "waveform.circle")
                        .font(.system(size: 11, weight: .medium))
                    Text("Gemini Live")
                        .font(.system(size: 11, weight: .medium))
                }
                .foregroundStyle(gemini.isConfigured ? Color.primary : Color.secondary)
                .padding(.horizontal, 8)
                .frame(height: 24)
                .background(Color.primary.opacity(gemini.isConfigured ? 0.05 : 0.03), in: Capsule())
                .overlay(Capsule().stroke(Color.primary.opacity(gemini.isConfigured ? 0.14 : 0.08), lineWidth: 1))
            }
            .buttonStyle(.plain)
            .disabled(appState.isLocked || !gemini.isConfigured)
            .opacity(gemini.isConfigured ? 1.0 : 0.6)
            .help(gemini.toggleTooltip(isActive: false))
            .accessibilityIdentifier("macNativeChat.geminiLiveToggle")

            if gemini.selectedForAgent {
                Button {
                    showingGeminiInfoPopover.toggle()
                } label: {
                    Image(systemName: "info.circle.fill")
                        .font(.system(size: 12.5))
                        .foregroundStyle(gemini.serverAvailable ? Color.secondary : Color.orange)
                        .frame(width: 24, height: 24)
                        .contentShape(Circle())
                }
                .buttonStyle(.plain)
                .disabled(appState.isLocked)
                .popover(isPresented: $showingGeminiInfoPopover, arrowEdge: .bottom) {
                    VStack(alignment: .leading, spacing: 6) {
                        Label(
                            gemini.serverAvailable ? "Gemini Live Notice" : "Gemini Live Unavailable",
                            systemImage: gemini.serverAvailable ? "info.circle.fill" : "exclamationmark.triangle.fill"
                        )
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(gemini.serverAvailable ? Color.accentColor : Color.orange)

                        Text(gemini.disclosureText)
                            .font(.system(size: 12))
                            .foregroundStyle(.primary)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    .padding(12)
                    .frame(width: 320)
                }
                .help("About Gemini Live in this chat")
                .accessibilityLabel("About Gemini Live in this chat")
                .accessibilityIdentifier("macNativeChat.geminiLiveInfoButton")
            }
        }

        if let spendLabel = observedSpendLabel {
            Text(spendLabel)
                .font(.system(size: 11, weight: .medium).monospacedDigit())
                .foregroundStyle(.secondary)
                .padding(.horizontal, 8)
                .frame(height: 24)
                .background(Color.primary.opacity(0.04), in: Capsule())
                .overlay(Capsule().stroke(Color.primary.opacity(0.12), lineWidth: 1))
                .help("Observed chat usage and cost")
                .accessibilityIdentifier("macNativeChat.spendChip")
        }
    }

    private func subagentParentChatBanner(parentChatID: String) -> some View {
        HStack(spacing: 6) {
            Image(systemName: "sparkles")
                .font(.system(size: 11.5))
                .foregroundStyle(.secondary)
            Text("Spawned as a subagent by")
                .font(.system(size: 12))
                .foregroundStyle(.secondary)
            Button("parent chat") {
                guard !appState.isLocked else { return }
                let parentTarget = FastPathTargetSelection.plannerChat(
                    chatID: parentChatID,
                    hostID: target.hostID,
                    title: "Parent Chat",
                    workspaceName: chatStore.plannerMetadata?.workspaceName
                )
                if let onSelectTarget {
                    onSelectTarget(parentTarget)
                } else {
                    onOpenFullWebView(parentTarget.fullWebHashRoute)
                }
            }
            .buttonStyle(.link)
            .font(.system(size: 12, weight: .semibold))
            .disabled(appState.isLocked)
            .accessibilityIdentifier("macNativeChat.parentChatLink")
            Spacer()
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 6)
        .background(Color.accentColor.opacity(0.06))
        .overlay(alignment: .bottom) {
            Divider()
        }
        .accessibilityIdentifier("macNativeChat.parentChatBanner")
    }

    // MARK: - Transcript

    private var transcriptScrollView: some View {
        let turnGroups = NativeChatTurnGrouper.group(chatStore.timeline)
        let promptTurnIDs = turnGroups.compactMap { $0.promptItem != nil ? $0.id : nil }
        let promptIndexByID = Dictionary(
            uniqueKeysWithValues: promptTurnIDs.enumerated().map { ($0.element, $0.offset) }
        )
        let groupsByID = Dictionary(uniqueKeysWithValues: turnGroups.map { ($0.id, $0) })
        let dockedGroups = stickyOverlay.dockedTurnIDs.compactMap { groupsByID[$0] }
        let dockedIDSet = Set(stickyOverlay.dockedTurnIDs)

        return GeometryReader { viewportGeo in
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 0) {
                        if chatStore.isLoadingHistory && chatStore.timeline.isEmpty {
                            HStack(spacing: 10) {
                                ProgressView()
                                    .controlSize(.small)
                                Text("Loading conversation…")
                                    .font(.subheadline)
                                    .foregroundStyle(.secondary)
                            }
                            .frame(maxWidth: .infinity, alignment: .center)
                            .padding(.vertical, 48)
                        } else if chatStore.timeline.isEmpty && !chatStore.isStreaming {
                            emptyChatPlaceholder
                        } else {
                            ForEach(turnGroups) { group in
                                turnGroupContent(
                                    group: group,
                                    promptIndex: promptIndexByID[group.id],
                                    isDocked: dockedIDSet.contains(group.id)
                                )
                            }
                        }

                        if chatStore.isStreaming && !hasTrailingStreamingBubble {
                            HStack(spacing: 8) {
                                ProgressView()
                                    .controlSize(.mini)
                                Text("Streaming response…")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                            .padding(.leading, Self.turnBodyLeadingInset)
                            .padding(.trailing, Self.turnBodyTrailingInset)
                            .padding(.top, 8)
                        }

                        Color.clear
                            .frame(height: 16)
                            .id("macNativeChat.bottomAnchor")
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background {
                        GeometryReader { contentGeo in
                            let frame = contentGeo.frame(in: .named(Self.transcriptCoordSpace))
                            Color.clear.preference(
                                key: TranscriptScrollGeometryKey.self,
                                value: TranscriptScrollGeometry(
                                    contentMinY: Double(frame.minY),
                                    contentWidth: Double(frame.width)
                                )
                            )
                        }
                    }
                }
                .coordinateSpace(name: Self.transcriptCoordSpace)
                .overlay(alignment: .topLeading) {
                    if stickyOverlay.isVisible && !dockedGroups.isEmpty {
                        dockedPromptOverlay(
                            dockedGroups: dockedGroups,
                            onJumpToReply: { groupID in
                                jumpToTurnReply(
                                    groupID: groupID,
                                    promptTurnIDs: promptTurnIDs,
                                    proxy: proxy
                                )
                            }
                        )
                    }
                }
                .onPreferenceChange(TranscriptScrollGeometryKey.self) { geometry in
                    lastScrollGeometry = geometry
                    recomputeStickyOverlay(promptTurnIDs: promptTurnIDs, geometry: geometry)
                }
                .onPreferenceChange(DockedHeaderHeightsKey.self) { dockedHeights in
                    var changed = false
                    for (id, height) in dockedHeights where height.isFinite && height > 1 {
                        if let existing = headerHeights[id] {
                            if abs(existing - height) > 0.5 {
                                headerHeights[id] = height
                                changed = true
                            }
                        } else {
                            headerHeights[id] = height
                            changed = true
                        }
                    }
                    if changed {
                        recomputeStickyOverlay(promptTurnIDs: promptTurnIDs, geometry: lastScrollGeometry)
                    }
                }
                .onChange(of: Double(viewportGeo.size.height), initial: true) { _, newHeight in
                    guard abs(newHeight - transcriptViewportHeight) > 0.5 else { return }
                    transcriptViewportHeight = newHeight
                    recomputeStickyOverlay(promptTurnIDs: promptTurnIDs, geometry: lastScrollGeometry)
                }
                .onChange(of: windowHeight) { _, _ in
                    recomputeStickyOverlay(promptTurnIDs: promptTurnIDs, geometry: lastScrollGeometry)
                }
                .onChange(of: promptTurnIDs) { _, updatedIDs in
                    let liveSet = Set(updatedIDs)
                    headerHeights = headerHeights.filter { liveSet.contains($0.key) }
                    recomputeStickyOverlay(promptTurnIDs: updatedIDs, geometry: lastScrollGeometry)
                }
                .onChange(of: chatStore.streamTick) { _, _ in
                    guard chatStore.highlightedTimelineItemID == nil,
                          jumpHighlightedTurnID == nil else { return }
                    if reduceMotion {
                        proxy.scrollTo("macNativeChat.bottomAnchor", anchor: .bottom)
                    } else {
                        withAnimation(.easeOut(duration: 0.12)) {
                            proxy.scrollTo("macNativeChat.bottomAnchor", anchor: .bottom)
                        }
                    }
                }
                .onAppear {
                    if let jumpID = chatStore.highlightedTimelineItemID {
                        proxy.scrollTo(jumpID, anchor: .center)
                    }
                }
                .onChange(of: chatStore.jumpScrollTick) { _, _ in
                    guard let jumpID = chatStore.highlightedTimelineItemID else { return }
                    if reduceMotion {
                        proxy.scrollTo(jumpID, anchor: .center)
                    } else {
                        withAnimation(.easeInOut(duration: 0.25)) {
                            proxy.scrollTo(jumpID, anchor: .center)
                        }
                    }
                    Task { @MainActor in
                        try? await Task.sleep(nanoseconds: 3_500_000_000)
                        guard !Task.isCancelled else { return }
                        if chatStore.highlightedTimelineItemID == jumpID {
                            chatStore.clearJumpHighlight()
                        }
                    }
                }
            }
        }
        .background {
            MacWindowHeightReader { newHeight in
                if abs(newHeight - windowHeight) > 0.5 {
                    windowHeight = newHeight
                }
            }
            .allowsHitTesting(false)
        }
    }

    private func recomputeStickyOverlay(
        promptTurnIDs: [String],
        geometry: TranscriptScrollGeometry
    ) {
        for (id, frame) in geometry.headerFrames where frame.height.isFinite && frame.height > 1 {
            if let existing = headerHeights[id] {
                if abs(existing - frame.height) > 0.5 {
                    headerHeights[id] = frame.height
                }
            } else {
                headerHeights[id] = frame.height
            }
        }

        if geometry.contentWidth > 1,
           abs(CGFloat(geometry.contentWidth) - measuredContentWidth) > 0.5 {
            measuredContentWidth = CGFloat(geometry.contentWidth)
        }

        let effectiveWindow = NativeChatStickyPromptLayout.effectiveStickyWindow(
            viewportHeight: windowHeight > 0 ? windowHeight : nil,
            viewportWidth: nil,
            containerHeight: transcriptViewportHeight > 0 ? transcriptViewportHeight : nil,
            isPhone: false
        )
        let scrollTop = max(0, -(geometry.contentMinY ?? 0))
        let headerRelTops = geometry.headerFrames.mapValues(\.minY)
        let firstMountedTurnID: String?
        if let minIdx = geometry.minMountedPromptIndex,
           minIdx >= 0,
           minIdx < promptTurnIDs.count {
            firstMountedTurnID = promptTurnIDs[minIdx]
        } else {
            firstMountedTurnID = nil
        }

        let next = NativeChatStickyPromptLayout.computeOverlay(
            promptTurnIDs: promptTurnIDs,
            headerRelTops: headerRelTops,
            firstMountedTurnID: firstMountedTurnID,
            headerHeights: headerHeights,
            scrollTop: scrollTop,
            effectiveWindow: effectiveWindow
        )
        if next != stickyOverlay {
            stickyOverlay = next
        }
    }

    private func jumpToTurnReply(
        groupID: String,
        promptTurnIDs: [String],
        proxy: ScrollViewProxy
    ) {
        let effectiveWindow = NativeChatStickyPromptLayout.effectiveStickyWindow(
            viewportHeight: windowHeight > 0 ? windowHeight : nil,
            viewportWidth: nil,
            containerHeight: transcriptViewportHeight > 0 ? transcriptViewportHeight : nil,
            isPhone: false
        )
        let dockHeight = NativeChatStickyPromptLayout.expectedDockHeight(
            for: groupID,
            promptTurnIDs: promptTurnIDs,
            headerHeights: headerHeights,
            effectiveWindow: effectiveWindow
        )
        let unitY = NativeChatStickyPromptLayout.jumpToReplyUnitY(
            dockHeight: dockHeight,
            viewportHeight: transcriptViewportHeight
        )
        triggerTurnJumpHighlight(groupID: groupID)
        let targetAnchorID = "replyTop:\(groupID)"
        if reduceMotion {
            proxy.scrollTo(targetAnchorID, anchor: UnitPoint(x: 0.5, y: unitY))
        } else {
            withAnimation(.easeInOut(duration: 0.25)) {
                proxy.scrollTo(targetAnchorID, anchor: UnitPoint(x: 0.5, y: unitY))
            }
        }
    }

    private func triggerTurnJumpHighlight(groupID: String) {
        jumpHighlightTask?.cancel()
        jumpHighlightedTurnID = groupID
        if reduceMotion {
            jumpHighlightIntensity = 0.85
            jumpHighlightTask = Task { @MainActor in
                try? await Task.sleep(nanoseconds: 3_000_000_000)
                guard !Task.isCancelled else { return }
                if jumpHighlightedTurnID == groupID {
                    jumpHighlightedTurnID = nil
                    jumpHighlightIntensity = 0
                }
            }
            return
        }

        jumpHighlightIntensity = 1.0
        jumpHighlightTask = Task { @MainActor in
            try? await Task.sleep(nanoseconds: 250_000_000)
            guard !Task.isCancelled, jumpHighlightedTurnID == groupID else { return }
            withAnimation(.easeOut(duration: 1.25)) {
                jumpHighlightIntensity = 0.45
            }
            try? await Task.sleep(nanoseconds: 1_250_000_000)
            guard !Task.isCancelled, jumpHighlightedTurnID == groupID else { return }
            withAnimation(.easeOut(duration: 1.5)) {
                jumpHighlightIntensity = 0
            }
            try? await Task.sleep(nanoseconds: 1_500_000_000)
            guard !Task.isCancelled, jumpHighlightedTurnID == groupID else { return }
            jumpHighlightedTurnID = nil
        }
    }

    private func togglePromptExpanded(_ promptID: String) {
        let update = {
            if expandedPromptIDs.contains(promptID) {
                expandedPromptIDs.remove(promptID)
            } else {
                expandedPromptIDs.insert(promptID)
            }
        }
        if reduceMotion {
            update()
        } else {
            withAnimation(.easeInOut(duration: 0.16)) {
                update()
            }
        }
    }

    private func dockedPromptOverlay(
        dockedGroups: [NativeChatTurnGroup],
        onJumpToReply: @escaping (String) -> Void
    ) -> some View {
        ZStack(alignment: .topLeading) {
            dockedGlassBackPanel
                .frame(maxWidth: .infinity)
                .frame(height: stickyOverlay.panelHeight)
                .allowsHitTesting(false)

            VStack(alignment: .leading, spacing: NativeChatStickyPromptLayout.stickyGap) {
                ForEach(dockedGroups) { group in
                    if let prompt = group.promptItem {
                        promptHeaderView(
                            groupID: group.id,
                            prompt: prompt,
                            isDocked: true,
                            onJumpToReply: { onJumpToReply(group.id) }
                        )
                        .background {
                            GeometryReader { pillGeo in
                                Color.clear.preference(
                                    key: DockedHeaderHeightsKey.self,
                                    value: [group.id: Double(pillGeo.size.height)]
                                )
                            }
                        }
                    }
                }
            }
            .padding(.top, NativeChatStickyPromptLayout.topInset)
            .padding(.horizontal, Self.transcriptHorizontalInset)
            .frame(
                width: measuredContentWidth > 0 ? measuredContentWidth : nil,
                alignment: .leading
            )
            .offset(y: -stickyOverlay.pushOffset)
        }
        .frame(maxWidth: .infinity, alignment: .topLeading)
        .frame(height: stickyOverlay.panelHeight, alignment: .top)
        .clipped()
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("macNativeChat.dockedPromptPanel")
    }

    /// Single unified edge-to-edge glass back panel behind only the currently
    /// docked prompt pills. Docked pills themselves never apply their own blur,
    /// preserving the single-panel non-nested blur invariant.
    @ViewBuilder
    private var dockedGlassBackPanel: some View {
        if reduceTransparency {
            Color(nsColor: .windowBackgroundColor)
                .opacity(0.98)
                .overlay(alignment: .bottom) {
                    Divider()
                }
        } else {
            #if compiler(>=6.2) && os(macOS)
            if #available(macOS 26, *) {
                Color.clear
                    .glassEffect(.regular, in: Rectangle())
                    .overlay(
                        Color(nsColor: .textBackgroundColor)
                            .opacity(colorScheme == .dark ? 0.14 : 0.20)
                    )
                    .overlay(alignment: .bottom) {
                        Rectangle()
                            .fill(Color(nsColor: .separatorColor).opacity(0.55))
                            .frame(height: 0.75)
                    }
                    .shadow(
                        color: .black.opacity(colorScheme == .dark ? 0.24 : 0.06),
                        radius: 10,
                        x: 0,
                        y: 3
                    )
            } else {
                materialGlassBackPanel
            }
            #else
            materialGlassBackPanel
            #endif
        }
    }

    private var materialGlassBackPanel: some View {
        Rectangle()
            .fill(.ultraThinMaterial)
            .overlay(
                Color(nsColor: .textBackgroundColor)
                    .opacity(colorScheme == .dark ? 0.22 : 0.34)
            )
            .overlay(alignment: .bottom) {
                Rectangle()
                    .fill(Color(nsColor: .separatorColor).opacity(0.6))
                    .frame(height: 0.75)
            }
            .shadow(
                color: .black.opacity(colorScheme == .dark ? 0.26 : 0.07),
                radius: 10,
                x: 0,
                y: 3
            )
    }

    @ViewBuilder
    private func turnGroupContent(
        group: NativeChatTurnGroup,
        promptIndex: Int?,
        isDocked: Bool
    ) -> some View {
        let isTurnJumped = jumpHighlightedTurnID == group.id && jumpHighlightIntensity > 0.01
        let turnIntensity = isTurnJumped ? jumpHighlightIntensity : 0

        if let prompt = group.promptItem, let promptIndex {
            let display = promptDisplay(for: prompt)
            promptHeaderView(
                groupID: group.id,
                prompt: prompt,
                isDocked: false,
                onJumpToReply: nil
            )
            .background {
                GeometryReader { headerGeo in
                    let frame = headerGeo.frame(in: .named(Self.transcriptCoordSpace))
                    Color.clear.preference(
                        key: TranscriptScrollGeometryKey.self,
                        value: TranscriptScrollGeometry(
                            headerFrames: [
                                group.id: TranscriptHeaderFrame(
                                    minY: Double(frame.minY),
                                    height: Double(frame.height)
                                ),
                            ],
                            minMountedPromptIndex: promptIndex
                        )
                    )
                }
            }
            // Preserve exact layout height when docked so scrolling causes zero layout shift.
            .opacity(isDocked ? 0 : 1)
            .allowsHitTesting(!isDocked)
            .accessibilityHidden(isDocked)
            .padding(.horizontal, Self.transcriptHorizontalInset)
            .padding(.top, NativeChatStickyPromptLayout.topInset)
            .padding(.bottom, display.hasSiblingChips ? 6 : 8)
            .id(prompt.id)

            if display.hasSiblingChips {
                promptAttachmentChipsRow(display: display)
                    .padding(.horizontal, Self.transcriptHorizontalInset)
                    .padding(.bottom, 8)
                    .background(mountedTurnIndexTracker(promptIndex))
            }

            Color.clear
                .frame(height: 1)
                .id("replyTop:\(group.id)")
                .background(mountedTurnIndexTracker(promptIndex))
        }

        ForEach(Array(group.bodyItems.enumerated()), id: \.element.id) { idx, item in
            let isFirst = idx == 0
            let isLast = idx == group.bodyItems.count - 1
            highlightedTimelineRow(
                item,
                turnHighlightIntensity: turnIntensity,
                isFirstInTurnBody: isFirst,
                isLastInTurnBody: isLast
            )
            .padding(.leading, Self.turnBodyLeadingInset)
            .padding(.trailing, Self.turnBodyTrailingInset)
            .padding(.top, (group.promptItem == nil && isFirst) ? NativeChatStickyPromptLayout.topInset : 0)
            .padding(.bottom, isLast ? 4 : 0)
            .background {
                if let promptIndex {
                    mountedTurnIndexTracker(promptIndex)
                }
            }
        }
    }

    private func mountedTurnIndexTracker(_ promptIndex: Int) -> some View {
        Color.clear.preference(
            key: TranscriptScrollGeometryKey.self,
            value: TranscriptScrollGeometry(minMountedPromptIndex: promptIndex)
        )
    }

    private func promptDisplay(for item: NativeChatTimelineItem) -> NativeChatPromptDisplay {
        if case .message(_, .user, let text, let attachmentNames, _, _) = item {
            return NativeChatPromptFormatter.parsePromptDisplay(
                text: text,
                attachmentNames: attachmentNames,
                hasImage: chatStore.promptHasImageIDs.contains(item.id)
            )
        }
        return NativeChatPromptFormatter.parsePromptDisplay(text: "", attachmentNames: [], hasImage: false)
    }

    @ViewBuilder
    private func promptHeaderView(
        groupID: String,
        prompt: NativeChatTimelineItem,
        isDocked: Bool,
        onJumpToReply: (() -> Void)?
    ) -> some View {
        if case .message(_, .user, _, _, _, _) = prompt {
            let display = promptDisplay(for: prompt)
            let isSearchHighlighted = chatStore.highlightedTimelineItemID == prompt.id
            let turnIntensity = (jumpHighlightedTurnID == groupID) ? jumpHighlightIntensity : 0
            let highlightIntensity = isSearchHighlighted ? max(0.85, turnIntensity) : turnIntensity
            MacPromptHeaderRow(
                promptID: prompt.id,
                display: display,
                isExpanded: expandedPromptIDs.contains(prompt.id),
                isDocked: isDocked,
                isLocked: appState.isLocked,
                highlightIntensity: highlightIntensity,
                onToggleExpand: { togglePromptExpanded(prompt.id) },
                onJumpToReply: onJumpToReply,
                onToast: onToast
            )
        }
    }

    private func promptAttachmentChipsRow(display: NativeChatPromptDisplay) -> some View {
        MacFlowLayout(horizontalSpacing: 6, verticalSpacing: 6) {
            if display.hasImage {
                Label("Image", systemImage: "photo")
                    .font(.system(size: 11.5, weight: .medium))
                    .foregroundStyle(.secondary)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3.5)
                    .background(
                        Color(nsColor: .controlBackgroundColor),
                        in: RoundedRectangle(cornerRadius: 7, style: .continuous)
                    )
                    .overlay(
                        RoundedRectangle(cornerRadius: 7, style: .continuous)
                            .stroke(Color(nsColor: .separatorColor).opacity(0.8), lineWidth: 0.75)
                    )
            }
            ForEach(Array(display.attachmentNames.enumerated()), id: \.offset) { _, name in
                Label(name, systemImage: Self.attachmentSymbolName(for: name))
                    .font(.system(size: 11.5, weight: .medium))
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3.5)
                    .background(
                        Color(nsColor: .controlBackgroundColor),
                        in: RoundedRectangle(cornerRadius: 7, style: .continuous)
                    )
                    .overlay(
                        RoundedRectangle(cornerRadius: 7, style: .continuous)
                            .stroke(Color(nsColor: .separatorColor).opacity(0.8), lineWidth: 0.75)
                    )
            }
            if let notePath = display.notePath, !notePath.isEmpty {
                Label("About \(notePath)", systemImage: "doc.text")
                    .font(.system(size: 11.5, weight: .medium))
                    .foregroundStyle(Color.accentColor)
                    .lineLimit(1)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3.5)
                    .background(
                        Color.accentColor.opacity(colorScheme == .dark ? 0.14 : 0.08),
                        in: RoundedRectangle(cornerRadius: 7, style: .continuous)
                    )
                    .overlay(
                        RoundedRectangle(cornerRadius: 7, style: .continuous)
                            .stroke(Color.accentColor.opacity(0.28), lineWidth: 0.75)
                    )
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private static func attachmentSymbolName(for filename: String) -> String {
        if NativeChatPromptFormatter.isImageFilename(filename) {
            return "photo"
        }
        let ext = (filename as NSString).pathExtension.lowercased()
        switch ext {
        case "pdf":
            return "doc.richtext"
        case "md", "markdown", "txt", "json", "yaml", "yml", "swift", "ts", "tsx", "js", "py", "rs", "go", "sh", "log", "csv":
            return "doc.text"
        default:
            return "paperclip"
        }
    }

    private var hasTrailingStreamingBubble: Bool {
        guard let last = chatStore.timeline.last else { return false }
        if case .message(_, .assistant, _, _, true, _) = last { return true }
        if case .thinking(_, _, true) = last { return true }
        return false
    }

    private var emptyChatPlaceholder: some View {
        VStack(spacing: 10) {
            Image(systemName: target.isPlannerChat ? "sparkles" : "chevron.left.forwardslash.chevron.right")
                .font(.system(size: 28, weight: .semibold))
                .foregroundStyle(Color.accentColor)
            Text("Ready to chat")
                .font(.headline)
            Text("Send a message below for native streaming, drop files or click the paperclip to attach, or switch to Full Web anytime.")
                .font(.caption)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
                .frame(maxWidth: 360)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 60)
    }

    @ViewBuilder
    private func timelineRow(_ item: NativeChatTimelineItem) -> some View {
        switch item {
        case .message(let id, let role, let text, _, let isStreaming, let isInterim):
            if role == .user {
                promptHeaderView(
                    groupID: item.id,
                    prompt: item,
                    isDocked: false,
                    onJumpToReply: nil
                )
            } else {
                assistantMessageBlock(
                    id: id,
                    text: text,
                    isStreaming: isStreaming,
                    isInterim: isInterim
                )
            }

        case .thinking(let id, let text, let isStreaming):
            thinkingPill(id: id, text: text, isStreaming: isStreaming)

        case .toolCall(let tool):
            toolCallPill(tool)

        case .browserHelp(let help):
            browserHelpCard(help, isInlineTimeline: true)

        case .notice(_, let level, let text):
            noticeRow(level: level, text: text)

        case .turnFooter(_, let stats):
            HStack(spacing: 6) {
                if stats.isError {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .font(.caption2)
                        .foregroundStyle(.red)
                }
                if let label = stats.compactLabel {
                    Text(label)
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(.secondary)
                }
                Spacer()
            }
            .padding(.horizontal, 2)
        }
    }

    @ViewBuilder
    private func highlightedTimelineRow(
        _ item: NativeChatTimelineItem,
        turnHighlightIntensity: Double = 0,
        isFirstInTurnBody: Bool = false,
        isLastInTurnBody: Bool = false
    ) -> some View {
        let isItemHighlighted = chatStore.highlightedTimelineItemID == item.id
        let topRadius: CGFloat = isFirstInTurnBody ? 10 : 0
        let bottomRadius: CGFloat = isLastInTurnBody ? 10 : 0
        let turnShape = UnevenRoundedRectangle(
            topLeadingRadius: topRadius,
            bottomLeadingRadius: bottomRadius,
            bottomTrailingRadius: bottomRadius,
            topTrailingRadius: topRadius,
            style: .continuous
        )
        timelineRow(item)
            .padding(.vertical, 5)
            .padding(.horizontal, isItemHighlighted ? 6 : (turnHighlightIntensity > 0.01 ? 6 : 0))
            .background {
                if isItemHighlighted {
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .fill(Color.accentColor.opacity(0.12))
                } else if turnHighlightIntensity > 0.01 {
                    turnShape
                        .fill(Color.accentColor.opacity(0.14 * turnHighlightIntensity))
                }
            }
            .overlay(alignment: .leading) {
                if !isItemHighlighted && turnHighlightIntensity > 0.01 {
                    Rectangle()
                        .fill(Color.accentColor.opacity(0.55 * turnHighlightIntensity))
                        .frame(width: 2.5)
                        .clipShape(turnShape)
                }
            }
            .overlay {
                if isItemHighlighted {
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .stroke(Color.accentColor.opacity(0.6), lineWidth: 1.5)
                }
            }
            .animation(reduceMotion ? nil : .easeInOut(duration: 0.2), value: isItemHighlighted)
            .id(item.id)
    }

    private func copyToPasteboard(_ text: String, toastMessage: String) {
        guard !appState.isLocked else { return }
        let pb = NSPasteboard.general
        pb.clearContents()
        if pb.setString(text, forType: .string) {
            onToast(NativeToastPayload(kind: .clipboard, message: toastMessage))
        }
    }

    private func assistantMessageBlock(
        id: String,
        text: String,
        isStreaming: Bool,
        isInterim: Bool
    ) -> some View {
        let blocks = NativeNoteMarkdownParser.parse(
            text,
            parseFrontmatter: false,
            parseObsidianInline: false
        ).blocks
        let baseSize: CGFloat = isInterim ? 13.5 : 14.5
        let baseColor: Color = isInterim ? .secondary : .primary
        return VStack(alignment: .leading, spacing: 0) {
            ForEach(Array(blocks.enumerated()), id: \.offset) { idx, block in
                let prev = idx > 0 ? blocks[idx - 1] : nil
                chatMarkdownBlockView(
                    messageID: id,
                    blockIndex: idx,
                    block: block,
                    baseSize: baseSize,
                    baseColor: baseColor
                )
                .padding(.top, chatBlockTopSpacing(for: block, previous: prev, isFirst: idx == 0))
            }

            if isStreaming {
                HStack(spacing: 5) {
                    Circle()
                        .fill(Color.accentColor)
                        .frame(width: 6, height: 6)
                    Text("Streaming…")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                }
                .padding(.top, 6)
            } else if !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                HStack(spacing: 4) {
                    MacChatCopyButton(
                        text: text,
                        label: "Copy answer",
                        toastMessage: "Copied answer",
                        isDisabled: appState.isLocked,
                        accessibilityID: "macNativeChat.copyAnswer.\(id)",
                        onToast: onToast
                    )
                    .contextMenu {
                        Button("Copy Markdown") {
                            copyToPasteboard(text, toastMessage: "Copied answer")
                        }
                        Button("Copy Plain Text") {
                            copyToPasteboard(
                                NativeChatCopyFormatter.plainText(fromMarkdown: text),
                                toastMessage: "Copied plain text"
                            )
                        }
                    }
                    Spacer()
                }
                .padding(.top, 4)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.vertical, 2)
    }

    private static func isChatListBlock(_ block: NativeNoteMarkdownBlock) -> Bool {
        switch block {
        case .bulletItem, .numberedItem, .checklistItem: return true
        default: return false
        }
    }

    private func chatBlockTopSpacing(
        for block: NativeNoteMarkdownBlock,
        previous: NativeNoteMarkdownBlock?,
        isFirst: Bool
    ) -> CGFloat {
        guard !isFirst, let previous else { return 0 }
        switch block {
        case .heading(let level, _, _):
            return level <= 2 ? 12 : 9
        case .codeBlock, .table, .callout, .blockquote, .divider:
            return 8
        case .bulletItem, .numberedItem, .checklistItem:
            return Self.isChatListBlock(previous) ? 3.5 : 5
        case .paragraph:
            if case .heading = previous { return 3 }
            return 7
        }
    }

    @ViewBuilder
    private func chatMarkdownBlockView(
        messageID: String,
        blockIndex: Int,
        block: NativeNoteMarkdownBlock,
        baseSize: CGFloat,
        baseColor: Color
    ) -> some View {
        switch block {
        case .heading(let level, let headingText, _):
            let size: CGFloat = level == 1 ? 20 : (level == 2 ? 17.5 : (level == 3 ? 15.5 : 14.5))
            styledInlineMarkdown(headingText, fontSize: size, weight: level <= 2 ? .bold : .semibold, color: .primary)
                .lineSpacing(2)
                .fixedSize(horizontal: false, vertical: true)
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)

        case .paragraph(let segments):
            styledInlineMarkdown(plainMarkdownText(from: segments), fontSize: baseSize, weight: .regular, color: baseColor)
                .lineSpacing(4.5)
                .fixedSize(horizontal: false, vertical: true)
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)

        case .bulletItem(let segments, let indentLevel):
            HStack(alignment: .firstTextBaseline, spacing: 7) {
                Text(indentLevel == 0 ? "•" : "◦")
                    .font(.system(size: baseSize, weight: .semibold))
                    .foregroundStyle(.secondary)
                    .frame(width: 10, alignment: .center)
                styledInlineMarkdown(plainMarkdownText(from: segments), fontSize: baseSize, weight: .regular, color: baseColor)
                    .lineSpacing(4.5)
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .padding(.leading, 4 + CGFloat(indentLevel) * 16)

        case .numberedItem(let number, let segments, let indentLevel):
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Text("\(number).")
                    .font(.system(size: baseSize, weight: .medium).monospacedDigit())
                    .foregroundStyle(.secondary)
                    .frame(minWidth: 18, alignment: .trailing)
                styledInlineMarkdown(plainMarkdownText(from: segments), fontSize: baseSize, weight: .regular, color: baseColor)
                    .lineSpacing(4.5)
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .padding(.leading, 2 + CGFloat(indentLevel) * 16)

        case .checklistItem(_, _, let checked, let segments, let indentLevel):
            HStack(alignment: .top, spacing: 6) {
                Image(systemName: checked ? "checkmark.square.fill" : "square")
                    .font(.system(size: 14.5))
                    .foregroundStyle(checked ? Color.green : .secondary)
                    .padding(.top, 2)
                styledInlineMarkdown(plainMarkdownText(from: segments), fontSize: baseSize, weight: .regular, color: checked ? .secondary : baseColor, strikethrough: checked)
                    .lineSpacing(4.5)
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .padding(.leading, 2 + CGFloat(indentLevel) * 16)

        case .blockquote(let segments):
            HStack(alignment: .top, spacing: 9) {
                RoundedRectangle(cornerRadius: 1.5)
                    .fill(Color.secondary.opacity(0.45))
                    .frame(width: 3)
                styledInlineMarkdown(plainMarkdownText(from: segments), fontSize: baseSize, weight: .regular, color: .secondary, italic: true)
                    .lineSpacing(4.5)
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .padding(.vertical, 2)

        case .callout(let kind, let title, _, _, let bodyLines):
            let label = title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? kind.capitalized : title
            let body = bodyLines.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
            VStack(alignment: .leading, spacing: 4) {
                Text(label)
                    .font(.system(size: 13.5, weight: .semibold))
                    .foregroundStyle(Color.accentColor)
                if !body.isEmpty {
                    styledInlineMarkdown(body, fontSize: 14, weight: .regular, color: baseColor)
                        .lineSpacing(3.5)
                        .fixedSize(horizontal: false, vertical: true)
                        .textSelection(.enabled)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 11)
            .padding(.vertical, 8)
            .background(Color.primary.opacity(0.045), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .stroke(Color.primary.opacity(0.1), lineWidth: 1)
            )

        case .table(let headers, let alignments, let rows):
            chatMarkdownTableView(headers: headers, alignments: alignments, rows: rows)

        case .divider:
            Divider().padding(.vertical, 3)

        case .codeBlock(let language, let code):
            codeBlockCard(
                blockID: "\(messageID):b\(blockIndex)",
                language: language,
                code: code
            )
        }
    }

    private func plainMarkdownText(from segments: [NativeMarkdownInlineSegment]) -> String {
        segments.compactMap { seg in
            if case .text(let s) = seg { return s }
            return nil
        }.joined()
    }

    private func chatMarkdownTableView(
        headers: [[NativeMarkdownInlineSegment]],
        alignments: [NativeMarkdownTableAlignment],
        rows: [[[NativeMarkdownInlineSegment]]]
    ) -> some View {
        let colCount = max(headers.count, alignments.count)
        let widths: [CGFloat] = (0..<colCount).map { col in
            var maxLen = col < headers.count ? plainMarkdownText(from: headers[col]).count : 0
            for row in rows where col < row.count {
                maxLen = max(maxLen, plainMarkdownText(from: row[col]).count)
            }
            return min(300, max(100, CGFloat(maxLen) * 7.8 + 24))
        }
        let totalWidth = widths.reduce(0, +)
        func align(_ col: Int) -> Alignment {
            guard col < alignments.count else { return .leading }
            switch alignments[col] {
            case .leading: return .leading
            case .center: return .center
            case .trailing: return .trailing
            }
        }
        return ScrollView(.horizontal, showsIndicators: true) {
            VStack(alignment: .leading, spacing: 0) {
                HStack(alignment: .top, spacing: 0) {
                    ForEach(0..<colCount, id: \.self) { col in
                        let cell = col < headers.count ? plainMarkdownText(from: headers[col]) : ""
                        styledInlineMarkdown(cell, fontSize: 13.5, weight: .semibold, color: .primary)
                            .frame(width: max(40, widths[col] - 18), alignment: align(col))
                            .fixedSize(horizontal: false, vertical: true)
                            .padding(.horizontal, 9)
                            .padding(.vertical, 6)
                    }
                }
                .frame(width: totalWidth, alignment: .leading)
                .background(Color.primary.opacity(0.055))
                Divider()
                ForEach(Array(rows.enumerated()), id: \.offset) { rIdx, row in
                    HStack(alignment: .top, spacing: 0) {
                        ForEach(0..<colCount, id: \.self) { col in
                            let cell = col < row.count ? plainMarkdownText(from: row[col]) : ""
                            styledInlineMarkdown(cell, fontSize: 13.5, weight: .regular, color: .primary)
                                .frame(width: max(40, widths[col] - 18), alignment: align(col))
                                .fixedSize(horizontal: false, vertical: true)
                                .padding(.horizontal, 9)
                                .padding(.vertical, 6)
                        }
                    }
                    .frame(width: totalWidth, alignment: .leading)
                    .background(rIdx.isMultiple(of: 2) ? Color.clear : Color.primary.opacity(0.025))
                    if rIdx + 1 < rows.count { Divider() }
                }
            }
            .frame(width: totalWidth, alignment: .leading)
            .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .stroke(Color.primary.opacity(0.12), lineWidth: 1)
            )
            .padding(.bottom, 2)
        }
        .fixedSize(horizontal: false, vertical: true)
    }

    private func styledInlineMarkdown(
        _ raw: String,
        fontSize: CGFloat,
        weight: Font.Weight,
        color: Color,
        italic: Bool = false,
        strikethrough: Bool = false
    ) -> Text {
        let baseFont: Font = .system(size: fontSize, weight: weight)
        let codeFont: Font = .system(size: max(12, fontSize - 1.5), weight: .regular, design: .monospaced)
        if var attributed = try? AttributedString(
            markdown: raw,
            options: AttributedString.MarkdownParsingOptions(
                interpretedSyntax: .inlineOnlyPreservingWhitespace
            )
        ) {
            let codeRanges = attributed.runs.compactMap { run in
                run.inlinePresentationIntent?.contains(.code) == true ? run.range : nil
            }
            let linkRanges = attributed.runs.compactMap { run in
                run.link != nil ? run.range : nil
            }
            for range in codeRanges {
                attributed[range].font = codeFont
                attributed[range].backgroundColor = Color.primary.opacity(0.075)
                attributed[range].foregroundColor = .primary
            }
            for range in linkRanges {
                attributed[range].foregroundColor = .accentColor
            }
            var view = Text(attributed).font(baseFont).foregroundStyle(color)
            if italic { view = view.italic() }
            if strikethrough { view = view.strikethrough(true, color: color) }
            return view
        }
        var fallback = Text(raw).font(baseFont).foregroundStyle(color)
        if italic { fallback = fallback.italic() }
        if strikethrough { fallback = fallback.strikethrough(true, color: color) }
        return fallback
    }

    private func codeBlockCard(blockID: String, language: String?, code: String) -> some View {
        let lines = code.components(separatedBy: "\n")
        return VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text((language?.isEmpty == false) ? language! : "code")
                    .font(.system(size: 11.5, weight: .semibold, design: .monospaced))
                    .foregroundStyle(Color.white.opacity(0.76))
                Spacer()
                MacChatCopyButton(
                    text: code,
                    label: "Copy code",
                    toastMessage: "Copied code block",
                    showsTitle: true,
                    tone: .onDark,
                    isDisabled: appState.isLocked,
                    accessibilityID: "macNativeChat.copyCode.\(blockID)",
                    onToast: onToast
                )
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 6)
            .background(Color(white: 0.14))

            ScrollView(.horizontal, showsIndicators: true) {
                VStack(alignment: .leading, spacing: 2) {
                    ForEach(Array(lines.enumerated()), id: \.offset) { _, line in
                        syntaxTintedLine(line)
                            .font(.system(size: 13, design: .monospaced))
                            .fixedSize(horizontal: true, vertical: false)
                    }
                }
                .textSelection(.enabled)
                .padding(11)
            }
            .background(Color(red: 0x0B / 255.0, green: 0x0E / 255.0, blue: 0x13 / 255.0))
        }
        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .stroke(Color.white.opacity(0.12), lineWidth: 0.75)
        )
    }

    private func syntaxTintedLine(_ line: String) -> Text {
        let tokens = NativeCodeHighlighter.tokenizeLine(line)
        guard !tokens.isEmpty else { return Text(" ") }
        return tokens.reduce(Text("")) { partial, token in
            partial + Text(token.text).foregroundColor(codeTokenColor(token.kind))
        }
    }

    private func codeTokenColor(_ kind: NativeCodeTokenKind) -> Color {
        switch kind {
        case .plain: return Color(red: 0xE6 / 255.0, green: 0xED / 255.0, blue: 0xF3 / 255.0)
        case .keyword: return Color(red: 0xFF / 255.0, green: 0x7B / 255.0, blue: 0xB0 / 255.0)
        case .string: return Color(red: 0xA5 / 255.0, green: 0xD6 / 255.0, blue: 0xFF / 255.0)
        case .comment: return Color(red: 0x8B / 255.0, green: 0x99 / 255.0, blue: 0xAF / 255.0)
        case .number: return Color(red: 0x79 / 255.0, green: 0xC0 / 255.0, blue: 0xFF / 255.0)
        case .typeName: return Color(red: 0xFF / 255.0, green: 0xA6 / 255.0, blue: 0x57 / 255.0)
        }
    }

    // MARK: - Collapsible Thinking & Tool Pills

    private func thinkingPill(id: String, text: String, isStreaming: Bool) -> some View {
        let isExpanded = expandedThinkingIDs.contains(id)
        let toggle = {
            if isExpanded { expandedThinkingIDs.remove(id) } else { expandedThinkingIDs.insert(id) }
        }
        return VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 4) {
                Button(action: toggle) {
                    HStack(spacing: 6) {
                        if isStreaming {
                            ProgressView().controlSize(.mini)
                        } else {
                            Image(systemName: "brain")
                                .font(.caption2)
                        }
                        Text(isStreaming ? "Thinking…" : "Thought process")
                            .font(.system(size: 12, weight: .medium))
                        Spacer(minLength: 4)
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)

                if isExpanded && !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    MacChatCopyButton(
                        text: text,
                        label: "Copy thought process",
                        toastMessage: "Copied thought process",
                        isDisabled: appState.isLocked,
                        accessibilityID: "macNativeChat.copyThinking.\(id)",
                        onToast: onToast
                    )
                }

                Button(action: toggle) {
                    Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                        .font(.system(size: 10.5, weight: .semibold))
                        .frame(width: 18, height: 18)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(isExpanded ? "Collapse thought process" : "Expand thought process")
            }
            .foregroundStyle(.secondary)
            .padding(.horizontal, 10)
            .padding(.vertical, 5)
            .background(Color(nsColor: .controlBackgroundColor), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).stroke(Color(nsColor: .separatorColor), lineWidth: 0.75))

            if isExpanded {
                ScrollView(.vertical) {
                    Text(text)
                        .font(.system(size: 13))
                        .lineSpacing(3)
                        .foregroundStyle(.secondary)
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .frame(maxHeight: 220)
                .padding(10)
                .background(Color(nsColor: .controlBackgroundColor).opacity(0.75), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .stroke(Color(nsColor: .separatorColor), lineWidth: 0.6)
                )
            }
        }
    }

    private func toolCallPill(_ tool: NativeChatToolCallItem) -> some View {
        let isExpanded = expandedToolIDs.contains(tool.id)
        let toggle = {
            if isExpanded { expandedToolIDs.remove(tool.id) } else { expandedToolIDs.insert(tool.id) }
        }
        return VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 4) {
                Button(action: toggle) {
                    HStack(spacing: 7) {
                        toolStatusIcon(tool.status)
                        Text(tool.name)
                            .font(.system(size: 12, weight: .semibold, design: .monospaced))
                        Text(tool.summary)
                            .font(.system(size: 12))
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                        Spacer(minLength: 4)
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("macNativeChat.toolPill.\(tool.id)")

                MacChatCopyButton(
                    textProvider: { NativeChatCopyFormatter.toolCallText(tool) },
                    label: "Copy tool call",
                    toastMessage: "Copied tool call",
                    isDisabled: appState.isLocked,
                    accessibilityID: "macNativeChat.copyTool.\(tool.id)",
                    onToast: onToast
                )

                Button(action: toggle) {
                    Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                        .font(.system(size: 10.5, weight: .semibold))
                        .foregroundStyle(.secondary)
                        .frame(width: 18, height: 18)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(isExpanded ? "Collapse tool call" : "Expand tool call")
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 5)
            .background(Color(nsColor: .controlBackgroundColor), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).stroke(Color(nsColor: .separatorColor), lineWidth: 0.75))

            if isExpanded {
                VStack(alignment: .leading, spacing: 6) {
                    if let filePath = tool.filePath, !filePath.isEmpty {
                        Text(filePath)
                            .font(.system(size: 12, design: .monospaced))
                            .foregroundStyle(Color.accentColor)
                            .textSelection(.enabled)
                    }
                    if let input = tool.inputPreview, !input.isEmpty {
                        Text("Input: \(input)")
                            .font(.system(size: 12, design: .monospaced))
                            .foregroundStyle(.secondary)
                            .textSelection(.enabled)
                    }
                    if let output = tool.outputPreview, !output.isEmpty {
                        Divider()
                        ScrollView(.vertical) {
                            Text(output)
                                .font(.system(size: 12, design: .monospaced))
                                .foregroundStyle(tool.status == .error ? .red : .primary)
                                .textSelection(.enabled)
                                .frame(maxWidth: .infinity, alignment: .leading)
                        }
                        .frame(maxHeight: 220)
                    }
                }
                .padding(10)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Color(nsColor: .controlBackgroundColor).opacity(0.8), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .stroke(Color(nsColor: .separatorColor), lineWidth: 0.6)
                )
            }
        }
    }

    @ViewBuilder
    private func toolStatusIcon(_ status: NativeChatToolStatus) -> some View {
        switch status {
        case .running:
            ProgressView().controlSize(.mini)
        case .ok:
            Image(systemName: "checkmark.circle.fill")
                .font(.caption)
                .foregroundStyle(.green)
        case .error:
            Image(systemName: "xmark.circle.fill")
                .font(.caption)
                .foregroundStyle(.red)
        case .denied:
            Image(systemName: "hand.raised.fill")
                .font(.caption)
                .foregroundStyle(.orange)
        }
    }

    private func noticeRow(level: String, text: String) -> some View {
        let tint: Color = level == "error" ? .red : (level == "warn" ? .orange : .secondary)
        return HStack(spacing: 8) {
            Image(systemName: level == "error" ? "exclamationmark.triangle.fill" : "info.circle")
                .font(.caption)
                .foregroundStyle(tint)
            Text(text)
                .font(.caption)
                .textSelection(.enabled)
            Spacer()
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .background(tint.opacity(0.08), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
    }

    // MARK: - Inline Shared Browser Human-Help Handoff Card

    private var pendingBrowserHelpsDock: some View {
        VStack(spacing: 8) {
            ForEach(chatStore.pendingBrowserHelps) { help in
                browserHelpCard(help, isInlineTimeline: false)
            }
        }
        .padding(.horizontal, 14)
        .padding(.top, 6)
    }

    @ViewBuilder
    private func browserHelpCard(
        _ help: NativeChatBrowserHelpRequest,
        isInlineTimeline: Bool
    ) -> some View {
        if help.isResolved {
            HStack(spacing: 8) {
                Image(systemName: help.resolvedOutcome == "done" ? "checkmark.circle.fill" : "xmark.circle.fill")
                    .font(.caption)
                    .foregroundStyle(help.resolvedOutcome == "done" ? .green : .secondary)
                Text(
                    help.resolvedOutcome == "done"
                        ? "Browser handoff completed — handed back to agent."
                        : "Browser handoff cancelled."
                )
                .font(.system(size: 12))
                .foregroundStyle(.secondary)
                Spacer()
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .background(Color(nsColor: .controlBackgroundColor), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
        } else {
            let route = FastPathRouteBuilder.browserHash(browserID: help.browserID, hostID: target.hostID)
            let initialChatID: String? = {
                if case .plannerChat(let chatID, _, _, _, _) = target { return chatID }
                return nil
            }()
            let browserReq = NativeBrowserOpenRequest(
                browserID: help.browserID,
                hostID: target.hostID,
                label: target.displayTitle,
                initialHelpID: help.id,
                initialHelpReason: help.reason,
                initialChatID: initialChatID,
                initialChatTitle: target.displayTitle
            )
            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 8) {
                    Image(systemName: "globe.badge.chevron.backward")
                        .font(.title3)
                        .foregroundStyle(.orange)
                    VStack(alignment: .leading, spacing: 2) {
                        HStack(spacing: 6) {
                            Text("Browser help needed")
                                .font(.system(size: 13.5, weight: .semibold))
                            if let badge = resolvedColorBadge {
                                MacHostColorBadgePill(badge: badge, compact: true)
                            }
                        }
                        Text(help.reason)
                            .font(.system(size: 12.5))
                            .foregroundStyle(.secondary)
                    }
                    Spacer()
                }
                HStack(spacing: 8) {
                    if let onOpenBrowser {
                        Button {
                            guard AppLockPolicy.allowsNativeBrowserPresentation(isLocked: appState.isLocked) else { return }
                            onOpenBrowser(browserReq)
                        } label: {
                            Label("Take Over Browser", systemImage: "cursorarrow.click.2")
                                .font(.caption.weight(.semibold))
                        }
                        .buttonStyle(.borderedProminent)
                        .tint(.orange)
                        .controlSize(.small)
                        .disabled(appState.isLocked)
                        .accessibilityIdentifier("macNativeChat.browserHelp.takeOver.\(help.id)")

                        Button {
                            onOpenFullWebView(route)
                        } label: {
                            Label("Full Web", systemImage: "safari")
                                .font(.caption.weight(.medium))
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                        .disabled(appState.isLocked)
                        .accessibilityIdentifier("macNativeChat.browserHelp.fullWeb.\(help.id)")
                    } else {
                        Button {
                            onOpenFullWebView(route)
                        } label: {
                            Label("Open Browser in Full Web", systemImage: "safari")
                                .font(.caption.weight(.semibold))
                        }
                        .buttonStyle(.borderedProminent)
                        .controlSize(.small)
                        .disabled(appState.isLocked)
                    }
                }
            }
            .padding(10)
            .background(Color.orange.opacity(isInlineTimeline ? 0.08 : 0.13), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .stroke(Color.orange.opacity(0.45), lineWidth: 1)
            )
        }
    }

    // MARK: - Inline Native Approval Card (Explicit Only, Zero Timers)

    private var pendingApprovalsDock: some View {
        VStack(spacing: 8) {
            ForEach(chatStore.pendingApprovals) { approval in
                approvalCard(approval)
            }
        }
        .padding(.horizontal, 14)
        .padding(.top, 6)
    }

    private func approvalCard(_ approval: NativeChatApprovalRequest) -> some View {
        let isBusy = chatStore.inFlightApprovalIDs.contains(approval.id)
        return VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Image(systemName: "hand.raised.circle.fill")
                    .font(.title3)
                    .foregroundStyle(.orange)
                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                        Text(approval.title)
                            .font(.system(size: 13.5, weight: .semibold))
                        if let badge = resolvedColorBadge {
                            MacHostColorBadgePill(badge: badge, compact: true)
                        }
                    }
                    Text(approval.displayName ?? approval.toolName)
                        .font(.system(size: 12.5, design: .monospaced))
                        .foregroundStyle(.secondary)
                }
                Spacer()
            }

            if let path = approval.filePath, !path.isEmpty {
                Text(path)
                    .font(.system(size: 12, design: .monospaced))
                    .foregroundStyle(Color.accentColor)
                    .lineLimit(2)
                    .textSelection(.enabled)
            }

            if let reason = approval.reason, !reason.isEmpty {
                Text(reason)
                    .font(.system(size: 12.5))
                    .foregroundStyle(.secondary)
            }

            if let summary = approval.inputSummary, !summary.isEmpty {
                let isExpanded = expandedApprovalIDs.contains(approval.id)
                let needsToggle = summary.count > 160 || summary.contains("\n")

                VStack(alignment: .leading, spacing: 5) {
                    HStack(spacing: 6) {
                        Text(approval.isInputTruncated ? "Command preview (truncated)" : "Command / input")
                            .font(.caption2.weight(.medium))
                            .foregroundStyle(.secondary)
                        Spacer()
                        MacChatCopyButton(
                            text: summary,
                            label: NativeChatCopyFormatter.approvalInputLabel(isTruncated: approval.isInputTruncated),
                            toastMessage: NativeChatCopyFormatter.approvalInputToast(isTruncated: approval.isInputTruncated),
                            showsTitle: true,
                            isDisabled: appState.isLocked,
                            accessibilityID: "macNativeChat.copyApproval.\(approval.id)",
                            onToast: onToast
                        )
                    }

                    if isExpanded || !needsToggle {
                        ScrollView(.vertical) {
                            Text(summary)
                                .font(.system(size: 12, design: .monospaced))
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .textSelection(.enabled)
                        }
                        .frame(maxHeight: needsToggle ? 240 : 120)
                        .padding(7)
                        .background(Color(nsColor: .textBackgroundColor), in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                    } else {
                        Text(summary)
                            .font(.system(size: 12, design: .monospaced))
                            .lineLimit(3)
                            .padding(7)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(Color(nsColor: .textBackgroundColor), in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                    }

                    if needsToggle {
                        Button {
                            if isExpanded {
                                expandedApprovalIDs.remove(approval.id)
                            } else {
                                expandedApprovalIDs.insert(approval.id)
                            }
                        } label: {
                            HStack(spacing: 4) {
                                Image(systemName: isExpanded ? "chevron.up" : "chevron.down")
                                    .font(.caption2.weight(.semibold))
                                Text(isExpanded ? "Hide full command" : "Show full command")
                                    .font(.caption2.weight(.semibold))
                                if let total = approval.inputTotalChars {
                                    Text("(\(total) chars)")
                                        .font(.caption2)
                                        .foregroundStyle(.secondary)
                                }
                            }
                            .foregroundStyle(Color.accentColor)
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("macNativeChat.approval.toggleFull.\(approval.id)")
                    }
                }
            }

            if approval.isInputTruncated {
                HStack(alignment: .top, spacing: 6) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .font(.caption)
                        .foregroundStyle(.orange)
                    let totalSuffix = approval.inputTotalChars.map { " (\($0) chars)" } ?? ""
                    Text("Command input exceeds the inline preview limit\(totalSuffix) and is truncated here. Open Full Web to inspect the complete command before allowing.")
                        .font(.caption2)
                }
                .padding(7)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Color.orange.opacity(0.12), in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                .accessibilityIdentifier("macNativeChat.approval.truncatedNotice.\(approval.id)")
            }

            HStack(spacing: 8) {
                if approval.hasQuestions {
                    Button {
                        onOpenFullWebView(target.fullWebHashRoute)
                    } label: {
                        Label("Answer in Full Web", systemImage: "arrow.up.right.square")
                            .font(.caption.weight(.semibold))
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)
                    .accessibilityIdentifier("macNativeChat.approval.openFullWeb.\(approval.id)")
                } else if !approval.allowsInlineApproval {
                    // Fail closed: truncated inputs strictly disable Allow and offer only Deny + Full Web.
                    Button(role: .destructive) {
                        submitApproval(approvalID: approval.id, choice: .deny)
                    } label: {
                        Label("Deny", systemImage: "xmark")
                            .font(.caption.weight(.semibold))
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .tint(.red)
                    .disabled(isBusy || appState.isLocked)
                    .accessibilityIdentifier("macNativeChat.approval.deny.\(approval.id)")

                    Button {
                        onOpenFullWebView(target.fullWebHashRoute)
                    } label: {
                        Label("Open Full Web", systemImage: "arrow.up.right.square")
                            .font(.caption.weight(.semibold))
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)
                    .accessibilityIdentifier("macNativeChat.approval.openFullWeb.\(approval.id)")
                } else {
                    Button {
                        submitApproval(approvalID: approval.id, choice: .allowOnce)
                    } label: {
                        Label("Allow", systemImage: "checkmark")
                            .font(.caption.weight(.semibold))
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)
                    .tint(.green)
                    .disabled(isBusy || appState.isLocked)
                    .accessibilityIdentifier("macNativeChat.approval.allow.\(approval.id)")

                    Button(role: .destructive) {
                        submitApproval(approvalID: approval.id, choice: .deny)
                    } label: {
                        Label("Deny", systemImage: "xmark")
                            .font(.caption.weight(.semibold))
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .tint(.red)
                    .disabled(isBusy || appState.isLocked)
                    .accessibilityIdentifier("macNativeChat.approval.deny.\(approval.id)")

                    if target.isPlannerChat && !approval.rememberScopes.isEmpty {
                        Menu("More") {
                            if approval.rememberScopes.contains("workspace") {
                                Button("Allow for this Agent") {
                                    submitApproval(approvalID: approval.id, choice: .allowWorkspace)
                                }
                            }
                            if approval.rememberScopes.contains("global") {
                                Button("Allow Globally") {
                                    submitApproval(approvalID: approval.id, choice: .allowGlobal)
                                }
                            }
                        }
                        .controlSize(.small)
                        .disabled(isBusy || appState.isLocked)
                        .accessibilityIdentifier("macNativeChat.approval.moreScopes.\(approval.id)")
                    } else if target.isCodingSession && approval.canAllowForSession {
                        Button("Always (Session)") {
                            submitApproval(approvalID: approval.id, choice: .allowSession)
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                        .disabled(isBusy || appState.isLocked)
                        .accessibilityIdentifier("macNativeChat.approval.allowSession.\(approval.id)")
                    }
                }

                Spacer()
                if isBusy {
                    ProgressView().controlSize(.small)
                }
            }
        }
        .padding(11)
        .background(Color(nsColor: .controlBackgroundColor), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .stroke(Color.orange.opacity(0.65), lineWidth: 1)
        )
        .accessibilityIdentifier("macNativeChat.approvalCard.\(approval.id)")
    }

    private func submitApproval(approvalID: String, choice: NativeChatApprovalChoice) {
        guard !appState.isLocked else { return }
        Task { @MainActor in
            let ok = await chatStore.resolveApproval(
                approvalID: approvalID,
                choice: choice,
                explicitUserAction: true,
                profile: profile
            )
            if ok {
                onApprovalResolved?(approvalID)
            }
        }
    }

    // MARK: - Prompt Queue Manager Dock

    private var promptQueueManagerDock: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                Image(systemName: "text.line.first.and.arrowtriangle.forward")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(Color.accentColor)
                Text("Queued Follow-Ups (\(chatStore.queuedPrompts.count))")
                    .font(.caption.weight(.semibold))
                Spacer()
                if chatStore.isMutatingQueue {
                    ProgressView().controlSize(.mini)
                }
            }

            VStack(spacing: 6) {
                ForEach(chatStore.queuedPrompts) { item in
                    queuedPromptRow(item)
                }
            }
        }
        .padding(10)
        .background(Color(nsColor: .controlBackgroundColor), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .stroke(Color(nsColor: .separatorColor), lineWidth: 0.75)
        )
        .padding(.horizontal, 14)
        .padding(.top, 6)
        .accessibilityIdentifier("macNativeChat.promptQueueCard")
    }

    private func queuedPromptRow(_ item: NativeQueuedPromptItem) -> some View {
        let canUp = chatStore.canMoveQueuedPrompt(itemID: item.id, direction: .up)
        let canDown = chatStore.canMoveQueuedPrompt(itemID: item.id, direction: .down)
        return VStack(alignment: .leading, spacing: 5) {
            HStack(alignment: .top, spacing: 8) {
                Text("#\(item.position)")
                    .font(.caption2.monospacedDigit().weight(.bold))
                    .foregroundStyle(Color.accentColor)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(Color.accentColor.opacity(0.14), in: Capsule())

                VStack(alignment: .leading, spacing: 2) {
                    Text(item.text.isEmpty ? "(Queued prompt)" : item.text)
                        .font(.system(size: 12.5))
                        .lineLimit(2)

                    if case .sessionServer(let treeRoot, let waitingForResume, let failedReason) = item.origin {
                        if let failedReason {
                            Text("Resume failed: \(failedReason)")
                                .font(.caption2)
                                .foregroundStyle(.red)
                        } else if waitingForResume {
                            Text("Waiting for session resume in \(treeRoot)")
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                        } else if !treeRoot.isEmpty {
                            Text("Waiting on working tree: \(treeRoot)")
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                        }
                    } else if item.hasMediaAttachments {
                        Text(
                            item.attachmentNames.isEmpty
                                ? "Includes attached image"
                                : "Attachments: \(item.attachmentNames.joined(separator: ", "))"
                        )
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                    }
                }
                Spacer(minLength: 4)
            }

            HStack(spacing: 6) {
                if canUp {
                    Button {
                        Task { @MainActor in
                            await chatStore.moveQueuedPrompt(itemID: item.id, direction: .up, profile: profile)
                        }
                    } label: {
                        Image(systemName: "arrow.up")
                    }
                    .controlSize(.mini)
                    .disabled(chatStore.isMutatingQueue || appState.isLocked)
                    .help("Move up")
                }

                if canDown {
                    Button {
                        Task { @MainActor in
                            await chatStore.moveQueuedPrompt(itemID: item.id, direction: .down, profile: profile)
                        }
                    } label: {
                        Image(systemName: "arrow.down")
                    }
                    .controlSize(.mini)
                    .disabled(chatStore.isMutatingQueue || appState.isLocked)
                    .help("Move down")
                }

                if item.canEdit {
                    Button("Edit") {
                        editingQueuedDraftText = item.text
                        editingQueuedItem = item
                    }
                    .controlSize(.mini)
                    .disabled(chatStore.isMutatingQueue || appState.isLocked)
                }

                if item.canForceSend {
                    Button("Send Anyway") {
                        Task { @MainActor in
                            await chatStore.forceQueuedPrompt(itemID: item.id)
                        }
                    }
                    .controlSize(.mini)
                    .tint(.orange)
                    .disabled(chatStore.isMutatingQueue || appState.isLocked)
                }

                Spacer()

                Button("Cancel", role: .destructive) {
                    Task { @MainActor in
                        await chatStore.cancelQueuedPrompt(itemID: item.id, profile: profile)
                    }
                }
                .controlSize(.mini)
                .disabled(chatStore.isMutatingQueue || appState.isLocked)
            }
        }
        .padding(8)
        .background(Color(nsColor: .textBackgroundColor), in: RoundedRectangle(cornerRadius: 7, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 7, style: .continuous)
                .stroke(Color(nsColor: .separatorColor), lineWidth: 0.5)
        )
    }

    private func editQueuedPromptSheet(_ item: NativeQueuedPromptItem) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("Edit Queued Prompt #\(item.position)")
                .font(.headline)

            TextEditor(text: $editingQueuedDraftText)
                .font(.body)
                .frame(minHeight: 120)
                .overlay(
                    RoundedRectangle(cornerRadius: 6)
                        .stroke(Color(nsColor: .separatorColor), lineWidth: 1)
                )
                .accessibilityIdentifier("macNativeChat.editQueuedPromptField")

            HStack {
                Spacer()
                Button("Cancel") {
                    editingQueuedItem = nil
                    editingQueuedDraftText = ""
                }
                .keyboardShortcut(.escape, modifiers: [])

                Button("Save") {
                    let updated = editingQueuedDraftText.trimmingCharacters(in: .whitespacesAndNewlines)
                    let targetItem = item
                    editingQueuedItem = nil
                    editingQueuedDraftText = ""
                    guard !updated.isEmpty else { return }
                    Task { @MainActor in
                        await chatStore.editQueuedPrompt(
                            itemID: targetItem.id,
                            newText: updated,
                            profile: profile
                        )
                    }
                }
                .buttonStyle(.borderedProminent)
                .disabled(editingQueuedDraftText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                .accessibilityIdentifier("macNativeChat.saveQueuedPromptButton")
            }
        }
        .padding(16)
        .frame(width: 440, height: 240)
    }

    // MARK: - Composer

    private var composerBar: some View {
        VStack(alignment: .leading, spacing: 6) {
            if chatStore.draftRecoveredBanner && !chatStore.draftText.isEmpty {
                HStack(spacing: 6) {
                    Image(systemName: "arrow.uturn.backward.circle.fill")
                        .font(.caption2)
                        .foregroundStyle(Color.accentColor)
                    Text("Recovered unsent draft (memory-only)")
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(.secondary)
                    Spacer()
                    Button("Clear") {
                        chatStore.discardCurrentDraft()
                    }
                    .buttonStyle(.borderless)
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(.red)
                    Button {
                        chatStore.dismissRecoveredDraftBanner()
                    } label: {
                        Image(systemName: "xmark")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                    }
                    .buttonStyle(.plain)
                }
                .padding(.horizontal, 4)
                .accessibilityIdentifier("macNativeChat.draftRecoveredBanner")
            }

            if !chatStore.stagedAttachments.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        ForEach(chatStore.stagedAttachments) { item in
                            HStack(spacing: 5) {
                                Image(systemName: item.systemImage)
                                    .font(.caption2)
                                    .foregroundStyle(Color.accentColor)
                                Text(item.fileName)
                                    .font(.caption2.weight(.medium))
                                    .lineLimit(1)
                                Button {
                                    chatStore.removeAttachment(id: item.id)
                                } label: {
                                    Image(systemName: "xmark.circle.fill")
                                        .font(.caption2)
                                        .foregroundStyle(.secondary)
                                }
                                .buttonStyle(.plain)
                            }
                            .padding(.horizontal, 8)
                            .padding(.vertical, 4)
                            .background(Color(nsColor: .controlBackgroundColor), in: Capsule())
                            .overlay(Capsule().stroke(Color(nsColor: .separatorColor), lineWidth: 0.6))
                        }
                    }
                }
            }

            HStack(alignment: .bottom, spacing: 8) {
                Button {
                    presentAttachmentPanel()
                } label: {
                    Image(systemName: "paperclip")
                        .font(.body.weight(.medium))
                }
                .buttonStyle(.borderless)
                .disabled(!canAcceptComposerMedia || chatStore.stagedAttachments.count >= SharePayloadExtractor.maxAttachments)
                .help("Attach files (up to \(SharePayloadExtractor.maxAttachments), max \(SharePayloadExtractor.maxAttachmentBytes / (1024 * 1024)) MB each)")
                .accessibilityLabel("Attach files")
                .accessibilityIdentifier("macNativeChat.attachButton")

                TextField(
                    composerPlaceholder,
                    text: $chatStore.draftText,
                    axis: .vertical
                )
                .textFieldStyle(.plain)
                .lineLimit(1...6)
                .font(.system(size: 14.5))
                .disabled(!canAcceptComposerMedia)
                .padding(.horizontal, 10)
                .padding(.vertical, 8)
                .background(
                    Color(nsColor: .textBackgroundColor),
                    in: RoundedRectangle(cornerRadius: 8, style: .continuous)
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .stroke(Color(nsColor: .separatorColor), lineWidth: 1)
                )
                .onSubmit {
                    submitDraftIfPossible()
                }
                .accessibilityIdentifier("macNativeChat.composerInput")

                Button {
                    toggleDictation()
                } label: {
                    Image(systemName: dictation.isListening ? "mic.fill" : "mic")
                        .font(.body.weight(.medium))
                        .foregroundStyle(dictation.isListening ? .red : .secondary)
                }
                .buttonStyle(.borderless)
                .disabled(!canAcceptComposerMedia)
                .help(dictation.isListening ? "Stop dictation" : "Dictate (prefers on-device speech recognition)")
                .accessibilityLabel(dictation.isListening ? "Stop dictation" : "Dictate")
                .accessibilityIdentifier("macNativeChat.dictateButton")

                Button {
                    guard !appState.isLocked else { return }
                    if dictation.isListening {
                        dictation.stop()
                    }
                    appState.openVoiceModeInWindow(MacVoiceModeOpenPayload(
                        mode: nil,
                        hostLabel: profile.name,
                        triggerWebStart: true
                    ))
                } label: {
                    Image(systemName: "waveform")
                        .font(.body.weight(.medium))
                        .foregroundStyle(appState.audioCoordinator.hasActiveWebVoiceLease ? .green : .secondary)
                }
                .buttonStyle(.borderless)
                .disabled(appState.isLocked)
                .help("Open Voice Mode (⌘⇧V)")
                .accessibilityLabel("Open Voice Mode")
                .accessibilityIdentifier("macNativeChat.voiceModeButton")

                if chatStore.isStreaming && !chatStore.canSendCurrentDraft {
                    Button {
                        Task { @MainActor in
                            await chatStore.interrupt(profile: profile)
                        }
                    } label: {
                        Image(systemName: "stop.circle.fill")
                            .font(.title2)
                            .foregroundStyle(.red)
                    }
                    .buttonStyle(.plain)
                    .help("Interrupt current turn")
                    .accessibilityLabel("Interrupt")
                    .accessibilityIdentifier("macNativeChat.interruptButton")
                } else {
                    Button {
                        submitDraftIfPossible()
                    } label: {
                        Image(systemName: "arrow.up.circle.fill")
                            .font(.title2)
                            .foregroundStyle(chatStore.canSendCurrentDraft ? Color.accentColor : Color.secondary.opacity(0.4))
                    }
                    .buttonStyle(.plain)
                    .disabled(!chatStore.canSendCurrentDraft)
                    .help(chatStore.isStreaming ? "Queue follow-up prompt" : "Send message")
                    .accessibilityLabel(chatStore.isStreaming ? "Queue follow-up" : "Send message")
                    .accessibilityIdentifier("macNativeChat.sendButton")
                }
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .background(Color(nsColor: .controlBackgroundColor))
        .overlay(alignment: .top) {
            Divider()
        }
    }

    private var composerPlaceholder: String {
        if case .conversation = target {
            return "Read-only transcript — open Full Web to resume"
        }
        if !chatStore.sessionIsLive {
            return "Finished — open Full Web to resume"
        }
        if dictation.isListening {
            return "Listening…"
        }
        if chatStore.isStreaming {
            return target.isPlannerChat ? "Queue follow-up message…" : "Queue follow-up after turn…"
        }
        return "Message \(target.displayTitle)… (Return to send, ⌥Return for newline)"
    }

    private func submitDraftIfPossible() {
        guard chatStore.canSendCurrentDraft, !appState.isLocked else { return }
        dictation.stop()
        Task { @MainActor in
            await chatStore.sendDraft(profile: profile)
        }
    }

    private func toggleDictation() {
        guard canAcceptComposerMedia else { return }
        if dictation.isListening {
            dictation.stop()
        } else {
            dictationBaseText = chatStore.draftText
            Task { @MainActor in
                await dictation.start(allowCloudFallback: false)
            }
        }
    }

    // MARK: - Attachments (NSOpenPanel + Validated Drag-and-Drop)

    private func presentAttachmentPanel() {
        guard canAcceptComposerMedia else { return }
        let remaining = max(0, SharePayloadExtractor.maxAttachments - chatStore.stagedAttachments.count)
        guard remaining > 0 else { return }

        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = true
        panel.canChooseDirectories = false
        panel.canChooseFiles = true
        panel.prompt = "Attach"

        let handleURLs: @MainActor ([URL]) -> Void = { urls in
            guard !urls.isEmpty, !appState.isLocked else { return }
            let selected = Array(urls.prefix(remaining))
            let truncatedCount = urls.count - selected.count
            attachmentLoadTask?.cancel()
            attachmentLoadTask = Task { @MainActor in
                defer { attachmentLoadTask = nil }
                let loaded = await Task.detached(priority: .userInitiated) {
                    selected.map { Self.readPickedFileAttachment(url: $0) }
                }.value
                guard !Task.isCancelled, !appState.isLocked else { return }
                var firstWarning: String?
                for result in loaded {
                    switch result {
                    case .success(let attachment):
                        chatStore.addAttachment(attachment)
                    case .failure(let err):
                        if firstWarning == nil {
                            firstWarning = err.localizedDescription
                        }
                    }
                }
                if firstWarning == nil && truncatedCount > 0 {
                    firstWarning = "Only the first \(SharePayloadExtractor.maxAttachments) attachments can be staged at once."
                }
                if let firstWarning {
                    onToast(NativeToastPayload(kind: .info, message: firstWarning))
                }
            }
        }

        if let window = NSApp.keyWindow {
            panel.beginSheetModal(for: window) { response in
                if response == .OK {
                    handleURLs(panel.urls)
                }
            }
        } else {
            panel.begin { response in
                if response == .OK {
                    handleURLs(panel.urls)
                }
            }
        }
    }

    private func handleValidatedDrop(_ batch: ValidatedDropBatch) {
        guard canAcceptComposerMedia else { return }
        for item in batch.items {
            switch item.kind {
            case .image, .pdf:
                guard let b64 = item.dataBase64,
                      let data = Data(base64Encoded: b64),
                      !data.isEmpty else { continue }
                let defaultName = item.kind == .pdf ? "document.pdf" : "image.png"
                let name = FilenameSanitizer.sanitize(item.filename ?? defaultName)
                let icon = item.kind == .pdf ? "doc.richtext" : "photo"
                chatStore.addAttachment(NativeChatComposerAttachment(
                    fileName: name,
                    mimeType: item.mimeType,
                    data: data,
                    systemImage: icon
                ))
            case .text:
                if let text = item.text, !text.isEmpty {
                    chatStore.appendCapturedText(text)
                }
            case .url:
                if let url = item.url, !url.isEmpty {
                    chatStore.appendCapturedText(url)
                }
            }
        }
        if let warning = batch.warningMessage {
            onToast(NativeToastPayload(kind: .info, message: warning))
        }
    }

    private struct PickedFileError: LocalizedError, Sendable {
        let message: String
        var errorDescription: String? { message }
    }

    private nonisolated static func readPickedFileAttachment(
        url: URL
    ) -> Result<NativeChatComposerAttachment, PickedFileError> {
        let maxBytes = SharePayloadExtractor.maxAttachmentBytes
        let resolved = url.standardizedFileURL
        guard let values = try? resolved.resourceValues(forKeys: [.isDirectoryKey, .contentTypeKey, .fileSizeKey]),
              values.isDirectory != true else {
            return .failure(PickedFileError(message: "Folders cannot be attached directly."))
        }
        let safeName = FilenameSanitizer.sanitize(resolved.lastPathComponent)
        if let fileSize = values.fileSize, fileSize > maxBytes {
            return .failure(PickedFileError(message: "\"\(safeName)\" exceeds the \(maxBytes / (1024 * 1024)) MB attachment limit."))
        }
        guard let handle = try? FileHandle(forReadingFrom: resolved) else {
            return .failure(PickedFileError(message: "Could not read \"\(safeName)\"."))
        }
        defer { try? handle.close() }
        guard let data = (try? handle.read(upToCount: maxBytes + 1)) ?? nil, !data.isEmpty else {
            return .failure(PickedFileError(message: "\"\(safeName)\" is empty or unreadable."))
        }
        if data.count > maxBytes {
            return .failure(PickedFileError(message: "\"\(safeName)\" exceeds the \(maxBytes / (1024 * 1024)) MB attachment limit."))
        }
        let contentType = values.contentType ?? (resolved.pathExtension.isEmpty ? nil : UTType(filenameExtension: resolved.pathExtension))
        let mimeType = contentType?.preferredMIMEType ?? "application/octet-stream"
        let icon: String
        if let contentType, contentType.conforms(to: .image) {
            icon = "photo"
        } else if let contentType, contentType.conforms(to: .pdf) {
            icon = "doc.richtext"
        } else if let contentType, contentType.conforms(to: .text) {
            icon = "doc.text"
        } else {
            icon = "paperclip"
        }
        return .success(NativeChatComposerAttachment(
            fileName: safeName,
            mimeType: mimeType,
            data: data,
            systemImage: icon
        ))
    }
}

// MARK: - Transcript Geometry Preference Keys (PA-430)

private struct TranscriptHeaderFrame: Equatable, Sendable {
    let minY: Double
    let height: Double
}

private struct TranscriptScrollGeometry: Equatable, Sendable {
    var contentMinY: Double?
    var contentWidth: Double = 0
    var headerFrames: [String: TranscriptHeaderFrame] = [:]
    var minMountedPromptIndex: Int?

    static let empty = TranscriptScrollGeometry()
}

private struct TranscriptScrollGeometryKey: PreferenceKey {
    static let defaultValue = TranscriptScrollGeometry.empty

    static func reduce(
        value: inout TranscriptScrollGeometry,
        nextValue: () -> TranscriptScrollGeometry
    ) {
        let next = nextValue()
        if let minY = next.contentMinY {
            value.contentMinY = minY
        }
        if next.contentWidth > 0 {
            value.contentWidth = next.contentWidth
        }
        if !next.headerFrames.isEmpty {
            value.headerFrames.merge(next.headerFrames) { _, newest in newest }
        }
        if let nextIdx = next.minMountedPromptIndex {
            if let current = value.minMountedPromptIndex {
                value.minMountedPromptIndex = min(current, nextIdx)
            } else {
                value.minMountedPromptIndex = nextIdx
            }
        }
    }
}

private struct DockedHeaderHeightsKey: PreferenceKey {
    static let defaultValue: [String: Double] = [:]

    static func reduce(value: inout [String: Double], nextValue: () -> [String: Double]) {
        value.merge(nextValue()) { _, newest in newest }
    }
}

// MARK: - Reusable Copy Button (Matches CopyButton.tsx, PA-430)

private struct MacChatCopyButton: View {
    enum Tone {
        case standard
        case onDark
    }

    private enum CopyState {
        case idle
        case copied
        case failed
    }

    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    let textProvider: () -> String
    let label: String
    let toastMessage: String
    let showsTitle: Bool
    let tone: Tone
    let isDisabled: Bool
    let accessibilityID: String
    let onToast: (NativeToastPayload) -> Void

    @State private var copyState: CopyState = .idle
    @State private var isHovered = false
    @State private var resetTask: Task<Void, Never>?

    init(
        text: String,
        label: String,
        toastMessage: String,
        showsTitle: Bool = false,
        tone: Tone = .standard,
        isDisabled: Bool = false,
        accessibilityID: String,
        onToast: @escaping (NativeToastPayload) -> Void
    ) {
        self.textProvider = { text }
        self.label = label
        self.toastMessage = toastMessage
        self.showsTitle = showsTitle
        self.tone = tone
        self.isDisabled = isDisabled
        self.accessibilityID = accessibilityID
        self.onToast = onToast
    }

    init(
        textProvider: @escaping () -> String,
        label: String,
        toastMessage: String,
        showsTitle: Bool = false,
        tone: Tone = .standard,
        isDisabled: Bool = false,
        accessibilityID: String,
        onToast: @escaping (NativeToastPayload) -> Void
    ) {
        self.textProvider = textProvider
        self.label = label
        self.toastMessage = toastMessage
        self.showsTitle = showsTitle
        self.tone = tone
        self.isDisabled = isDisabled
        self.accessibilityID = accessibilityID
        self.onToast = onToast
    }

    var body: some View {
        Button {
            performCopy()
        } label: {
            HStack(spacing: 4) {
                Image(systemName: iconName)
                    .font(.system(size: 11.5, weight: copyState == .copied ? .semibold : .medium))
                if showsTitle || copyState == .failed {
                    Text(titleText)
                        .font(.system(size: 11.5, weight: .medium))
                }
            }
            .foregroundStyle(foregroundColor)
            .padding(.horizontal, showsTitle || copyState == .failed ? 7 : 5)
            .padding(.vertical, 3.5)
            .background(
                hoverFill,
                in: RoundedRectangle(cornerRadius: 6, style: .continuous)
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(isDisabled)
        .onHover { hovering in
            isHovered = hovering
        }
        .help(copyState == .failed ? "Could not copy — select the text instead" : label)
        .accessibilityLabel(label)
        .accessibilityIdentifier(accessibilityID)
        .onDisappear {
            resetTask?.cancel()
            resetTask = nil
        }
    }

    private var iconName: String {
        switch copyState {
        case .idle: return "doc.on.doc"
        case .copied: return "checkmark"
        case .failed: return "exclamationmark.triangle"
        }
    }

    private var titleText: String {
        switch copyState {
        case .idle: return "Copy"
        case .copied: return "Copied"
        case .failed: return "Couldn't copy"
        }
    }

    private var foregroundColor: Color {
        switch copyState {
        case .copied:
            return .green
        case .failed:
            return .red
        case .idle:
            switch tone {
            case .standard:
                return isHovered ? .primary : .secondary
            case .onDark:
                return isHovered ? .white : Color.white.opacity(0.78)
            }
        }
    }

    private var hoverFill: Color {
        guard isHovered else { return .clear }
        switch tone {
        case .standard: return Color.primary.opacity(0.08)
        case .onDark: return Color.white.opacity(0.12)
        }
    }

    private func performCopy() {
        guard !isDisabled else { return }
        let value = textProvider()
        let pb = NSPasteboard.general
        pb.clearContents()
        let ok = pb.setString(value, forType: .string)

        resetTask?.cancel()
        if reduceMotion {
            copyState = ok ? .copied : .failed
        } else {
            withAnimation(.easeInOut(duration: 0.12)) {
                copyState = ok ? .copied : .failed
            }
        }

        if ok {
            onToast(NativeToastPayload(kind: .clipboard, message: toastMessage))
        }

        let delayNs: UInt64 = ok ? 1_400_000_000 : 2_600_000_000
        resetTask = Task { @MainActor in
            try? await Task.sleep(nanoseconds: delayNs)
            guard !Task.isCancelled else { return }
            if reduceMotion {
                copyState = .idle
            } else {
                withAnimation(.easeInOut(duration: 0.15)) {
                    copyState = .idle
                }
            }
        }
    }
}

// MARK: - Turn Prompt Header Row (In-Flow & Docked, PA-430)

private struct MacPromptHeaderRow: View {
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.colorScheme) private var colorScheme

    let promptID: String
    let display: NativeChatPromptDisplay
    let isExpanded: Bool
    let isDocked: Bool
    let isLocked: Bool
    let highlightIntensity: Double
    let onToggleExpand: () -> Void
    let onJumpToReply: (() -> Void)?
    let onToast: (NativeToastPayload) -> Void

    @State private var isHovered = false
    @State private var isTruncated = false
    @State private var availableTextWidth: CGFloat = 0
    @State private var pushedPointingCursor = false

    private var canExpand: Bool {
        display.hasHiddenContent || isExpanded || isTruncated
    }

    private var canJumpToReply: Bool {
        isDocked && onJumpToReply != nil
    }

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 10, style: .continuous)
        HStack(alignment: isExpanded ? .top : .center, spacing: 6) {
            interactivePromptTextArea
                .onHover { hovering in
                    isHovered = hovering
                    updateCursor(hovering: hovering, docked: canJumpToReply)
                }
                .help(canJumpToReply ? "Jump to top of reply" : "")
                .accessibilityAddTraits(canJumpToReply ? .isButton : [])
                .accessibilityLabel(promptAccessibilityLabel)

            HStack(spacing: 2) {
                if !display.copyText.isEmpty {
                    MacChatCopyButton(
                        text: display.copyText,
                        label: "Copy prompt",
                        toastMessage: "Copied prompt",
                        isDisabled: isLocked,
                        accessibilityID: "macNativeChat.copyPrompt.\(promptID)\(isDocked ? ".docked" : "")",
                        onToast: onToast
                    )
                }
                if canExpand {
                    Button {
                        onToggleExpand()
                    } label: {
                        Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                            .font(.system(size: 10.5, weight: .semibold))
                            .foregroundStyle(.secondary)
                            .frame(width: 22, height: 22)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .help(isExpanded ? "Collapse prompt" : "Expand prompt")
                    .accessibilityLabel(isExpanded ? "Collapse prompt" : "Expand prompt")
                    .accessibilityIdentifier("macNativeChat.expandPrompt.\(promptID)\(isDocked ? ".docked" : "")")
                }
            }
            .fixedSize()
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
        .background {
            pillBackground(shape: shape)
        }
        .overlay {
            shape.stroke(borderColor, lineWidth: highlightIntensity > 0.01 ? 1.5 : 1)
        }
        .overlay(alignment: .top) {
            if isDocked && !reduceTransparency {
                shape
                    .stroke(
                        Color.white.opacity(colorScheme == .dark ? 0.14 : 0.65),
                        lineWidth: 0.75
                    )
                    .mask(
                        VStack(spacing: 0) {
                            Rectangle().frame(height: 1.5)
                            Spacer(minLength: 0)
                        }
                    )
                    .allowsHitTesting(false)
            }
        }
        .animation(reduceMotion ? nil : .easeInOut(duration: 0.12), value: isHovered)
        .onChange(of: canJumpToReply) { _, newValue in
            updateCursor(hovering: isHovered, docked: newValue)
        }
        .onChange(of: display) { _, newDisplay in
            recomputeTruncation(display: newDisplay, width: availableTextWidth)
        }
        .onDisappear {
            updateCursor(hovering: false, docked: false)
        }
        .accessibilityIdentifier("macNativeChat.promptHeader.\(promptID)\(isDocked ? ".docked" : "")")
    }

    @ViewBuilder
    private var interactivePromptTextArea: some View {
        let base = promptTextContent
            .frame(maxWidth: .infinity, alignment: .leading)
            .contentShape(Rectangle())
        if canJumpToReply {
            base.onTapGesture {
                onJumpToReply?()
            }
        } else {
            base
        }
    }

    @ViewBuilder
    private var promptTextContent: some View {
        if isExpanded && !display.rawText.isEmpty {
            let needsInnerScroll = isDocked && (
                display.rawText.count > 400
                    || display.rawText.filter { $0 == "\n" }.count > 8
            )
            if needsInnerScroll {
                ScrollView(.vertical) {
                    Text(display.rawText)
                        .font(.system(size: 14))
                        .lineSpacing(3.5)
                        .foregroundStyle(.primary)
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .frame(maxHeight: 200)
            } else {
                expandedTextView
            }
        } else {
            collapsedTextView
                .background {
                    GeometryReader { geo in
                        Color.clear.onChange(of: geo.size.width, initial: true) { _, newWidth in
                            if abs(newWidth - availableTextWidth) > 0.5 {
                                availableTextWidth = newWidth
                                recomputeTruncation(display: display, width: newWidth)
                            }
                        }
                    }
                }
        }
    }

    @ViewBuilder
    private var expandedTextView: some View {
        if isDocked {
            Text(display.rawText)
                .font(.system(size: 14))
                .lineSpacing(3.5)
                .foregroundStyle(.primary)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
        } else {
            Text(display.rawText)
                .font(.system(size: 14))
                .lineSpacing(3.5)
                .foregroundStyle(.primary)
                .fixedSize(horizontal: false, vertical: true)
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    @ViewBuilder
    private var collapsedTextView: some View {
        if !display.displayText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
           let headline = display.headline {
            if let change = headline.change, !change.isEmpty {
                // Lead gives way first on narrow windows so "— change" stays readable (PA-114).
                HStack(alignment: .firstTextBaseline, spacing: 0) {
                    Text(headline.lead)
                        .font(.system(size: 14))
                        .lineLimit(1)
                        .truncationMode(.tail)
                        .layoutPriority(0)
                    Text("\(NativeChatPromptFormatter.headlineSeparator)\(change)")
                        .font(.system(size: 14, weight: .semibold))
                        .lineLimit(1)
                        .truncationMode(.tail)
                        .layoutPriority(1)
                }
                .foregroundStyle(.primary)
            } else {
                Text(headline.lead)
                    .font(.system(size: 14))
                    .foregroundStyle(.primary)
                    .lineLimit(1)
                    .truncationMode(.tail)
            }
        } else {
            Text(display.fallbackLabel)
                .font(.system(size: 14))
                .foregroundStyle(.secondary)
                .lineLimit(1)
                .truncationMode(.tail)
        }
    }

    /// Lightweight translucent tint when docked (NO nested blur — the unified
    /// `dockedGlassBackPanel` owns the sole Liquid Glass / material blur layer).
    @ViewBuilder
    private func pillBackground(shape: RoundedRectangle) -> some View {
        ZStack {
            if isDocked {
                if reduceTransparency {
                    shape.fill(Color(nsColor: .controlBackgroundColor))
                    shape.fill(Color.accentColor.opacity(isHovered ? 0.16 : 0.10))
                } else if colorScheme == .dark {
                    shape.fill(Color.white.opacity(isHovered ? 0.10 : 0.06))
                    shape.fill(Color.accentColor.opacity(isHovered ? 0.24 : 0.16))
                } else {
                    shape.fill(Color.white.opacity(isHovered ? 0.50 : 0.38))
                    shape.fill(Color.accentColor.opacity(isHovered ? 0.18 : 0.11))
                }
            } else {
                shape.fill(Color(nsColor: .textBackgroundColor))
                shape.fill(Color.accentColor.opacity(colorScheme == .dark ? 0.12 : 0.06))
            }

            if highlightIntensity > 0.01 {
                shape.fill(Color.accentColor.opacity(0.18 * highlightIntensity))
            }
        }
    }

    private var borderColor: Color {
        if highlightIntensity > 0.01 {
            return Color.accentColor.opacity(max(0.45, highlightIntensity))
        }
        if isDocked {
            if reduceTransparency {
                return Color.accentColor.opacity(isHovered ? 0.55 : 0.38)
            }
            if colorScheme == .dark {
                return Color.accentColor.opacity(isHovered ? 0.50 : 0.34)
            }
            return Color.accentColor.opacity(isHovered ? 0.42 : 0.26)
        }
        return Color.accentColor.opacity(colorScheme == .dark ? 0.32 : 0.25)
    }

    private var promptAccessibilityLabel: String {
        let summary = display.singleLineSummary.trimmingCharacters(in: .whitespacesAndNewlines)
        if canJumpToReply {
            return summary.isEmpty
                ? "Jump to top of reply"
                : "Jump to top of reply: \(String(summary.prefix(80)))"
        }
        return summary.isEmpty ? "User prompt" : summary
    }

    private func recomputeTruncation(display: NativeChatPromptDisplay, width: CGFloat) {
        guard width > 1,
              !display.hasHiddenContent,
              !display.displayText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              let headline = display.headline else {
            if isTruncated { isTruncated = false }
            return
        }
        let regularAttrs: [NSAttributedString.Key: Any] = [
            .font: NSFont.systemFont(ofSize: 14, weight: .regular),
        ]
        var totalWidth = (headline.lead as NSString).size(withAttributes: regularAttrs).width
        if let change = headline.change, !change.isEmpty {
            let semiboldAttrs: [NSAttributedString.Key: Any] = [
                .font: NSFont.systemFont(ofSize: 14, weight: .semibold),
            ]
            totalWidth += ("\(NativeChatPromptFormatter.headlineSeparator)\(change)" as NSString)
                .size(withAttributes: semiboldAttrs).width
        }
        let next = totalWidth > width + 1
        if next != isTruncated {
            isTruncated = next
        }
    }

    private func updateCursor(hovering: Bool, docked: Bool) {
        let shouldPush = hovering && docked
        if shouldPush && !pushedPointingCursor {
            NSCursor.pointingHand.push()
            pushedPointingCursor = true
        } else if !shouldPush && pushedPointingCursor {
            NSCursor.pop()
            pushedPointingCursor = false
        }
    }
}

// MARK: - Wrapping Chip Layout & Window Height Observer (PA-430)

private struct MacFlowLayout: Layout {
    let horizontalSpacing: CGFloat
    let verticalSpacing: CGFloat

    func sizeThatFits(
        proposal: ProposedViewSize,
        subviews: Subviews,
        cache: inout ()
    ) -> CGSize {
        let maxWidth = proposal.width ?? .infinity
        var currentX: CGFloat = 0
        var currentY: CGFloat = 0
        var rowHeight: CGFloat = 0
        var usedWidth: CGFloat = 0

        for subview in subviews {
            let size = subview.sizeThatFits(.unspecified)
            if currentX > 0 && currentX + size.width > maxWidth {
                currentY += rowHeight + verticalSpacing
                currentX = 0
                rowHeight = 0
            }
            usedWidth = max(usedWidth, currentX + size.width)
            rowHeight = max(rowHeight, size.height)
            currentX += size.width + horizontalSpacing
        }
        return CGSize(width: usedWidth, height: currentY + rowHeight)
    }

    func placeSubviews(
        in bounds: CGRect,
        proposal: ProposedViewSize,
        subviews: Subviews,
        cache: inout ()
    ) {
        var currentX = bounds.minX
        var currentY = bounds.minY
        var rowHeight: CGFloat = 0

        for subview in subviews {
            let size = subview.sizeThatFits(.unspecified)
            if currentX > bounds.minX && currentX + size.width > bounds.maxX {
                currentY += rowHeight + verticalSpacing
                currentX = bounds.minX
                rowHeight = 0
            }
            subview.place(
                at: CGPoint(x: currentX, y: currentY),
                proposal: ProposedViewSize(size)
            )
            rowHeight = max(rowHeight, size.height)
            currentX += size.width + horizontalSpacing
        }
    }
}

private struct MacWindowHeightReader: NSViewRepresentable {
    let onHeightChange: (Double) -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(onHeightChange: onHeightChange)
    }

    func makeNSView(context: Context) -> ObserverView {
        let view = ObserverView()
        view.coordinator = context.coordinator
        return view
    }

    func updateNSView(_ nsView: ObserverView, context: Context) {
        context.coordinator.onHeightChange = onHeightChange
        context.coordinator.attach(to: nsView.window)
    }

    static func dismantleNSView(_ nsView: ObserverView, coordinator: Coordinator) {
        coordinator.detach()
    }

    @MainActor
    final class Coordinator: NSObject {
        var onHeightChange: (Double) -> Void
        private weak var observedWindow: NSWindow?
        private var lastReportedHeight: Double = 0

        init(onHeightChange: @escaping (Double) -> Void) {
            self.onHeightChange = onHeightChange
        }

        func attach(to window: NSWindow?) {
            guard observedWindow !== window else {
                reportIfNeeded()
                return
            }
            detach()
            guard let window else { return }
            observedWindow = window
            NotificationCenter.default.addObserver(
                self,
                selector: #selector(handleWindowResize(_:)),
                name: NSWindow.didResizeNotification,
                object: window
            )
            reportIfNeeded()
        }

        func detach() {
            if let observedWindow {
                NotificationCenter.default.removeObserver(
                    self,
                    name: NSWindow.didResizeNotification,
                    object: observedWindow
                )
            }
            observedWindow = nil
        }

        @objc private func handleWindowResize(_ notification: Notification) {
            reportIfNeeded()
        }

        private func reportIfNeeded() {
            guard let window = observedWindow else { return }
            let rawHeight = window.contentLayoutRect.height > 0
                ? window.contentLayoutRect.height
                : window.frame.height
            let height = Double(rawHeight)
            guard height.isFinite, height > 0, abs(height - lastReportedHeight) > 0.5 else { return }
            lastReportedHeight = height
            Task { @MainActor [weak self] in
                self?.onHeightChange(height)
            }
        }
    }

    final class ObserverView: NSView {
        weak var coordinator: Coordinator?

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            coordinator?.attach(to: window)
        }
    }
}
#endif
