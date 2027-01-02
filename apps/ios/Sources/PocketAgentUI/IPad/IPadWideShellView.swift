#if canImport(UIKit)
import Foundation
import PocketAgentCore
import SwiftUI
import UIKit

// MARK: - Wide iPad Mac-Style Shell Frame (PA-443)

/// One-shot hardware keyboard command routed from `RootShellView` / `PocketAgentMenuCommands`
/// into `IPadWideShellView` (sidebar toggle, tab cycling/closing, Diff/Files, Full Web, Stop).
public struct IPadWideShellKeyCommand: Equatable, Sendable {
    public let id: UUID
    public let action: HardwareKeyAction

    public init(id: UUID = UUID(), action: HardwareKeyAction) {
        self.id = id
        self.action = action
    }
}

/// Top-level frame for regular-width iPad windows when Native Fast-Path is active
/// (PA-443).
///
/// Architectural guarantees:
/// - Uses a single stable `ZStack(alignment: .leading)` so the detail content never
///   unmounts when rotating between landscape and portrait or when toggling the sidebar
///   (preserving open chat, draft, live stream, and scroll position).
/// - Stays strictly inside the safe area with breathing margin below the status bar so
///   the clock and status indicators never touch or overlap the sidebar corner or toolbar.
/// - Landscape: sidebar docks open on the left and can be hidden.
/// - Portrait: sidebar starts hidden, opens from the toolbar button or a safe left-edge
///   swipe (disabled on Terminal, Full Web, Notes/Ink/PDF, locked, or modal overlays),
///   slides over content with a dimmed scrim, and closes after picking a row.
/// - One-row toolbar (`IPadWideToolbarView`, driven by `MacToolbarModel`) stays visible
///   across chat, terminal, notes, documents, Activity, and Full Web without a second
///   header or bottom dock.
/// - Strictly memory-only transient state; App Lock, logout, and server switch hide and
///   wipe every title, sidebar row, and usage figure.
public struct IPadWideShellView: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.scenePhase) private var scenePhase

    @ObservedObject public var profileStore: ServerStore
    @ObservedObject public var appLock: AppLockManager
    @ObservedObject public var router: FastPathRouter
    @ObservedObject public var homeStore: NativeHomeStore
    @ObservedObject public var tabStore: MacSessionTabStore
    @ObservedObject public var noteEditorStore: NativeNoteEditorStore
    @ObservedObject public var pairedTerminalStore: NativeTerminalStore
    @ObservedObject public var inspectorStore: WorkspaceInspectorStore
    @ObservedObject public var inspectorDiffStore: NativeDiffViewerStore
    @ObservedObject public var inspectorFileBrowserStore: NativeFileBrowserStore
    @ObservedObject public var missionControlStore: NativeMissionControlStore
    @ObservedObject public var usageStore: NativeUsageStore
    @ObservedObject public var attentionInboxStore: AttentionInboxStore
    @ObservedObject public var macroStore: TerminalMacroStore
    @ObservedObject public var webShellState: WebShellState
    @ObservedObject public var chatScrollMemory: NativeChatScrollMemory
    @ObservedObject private var audioSession = AudioSessionManager.shared
    @ObservedObject private var meetingRecorder = LongFormAudioRecorder.shared
    @ObservedObject private var keepAwake = KeepAwakeManager.shared
    @ObservedObject private var summaryManager = OnDeviceSummaryManager.shared
    @ObservedObject private var networkObserver = NetworkPathObserver.shared

    public let profile: ServerProfile
    public let launcherService: NativeSessionLauncherService
    public let isMultiWindowSupported: Bool
    public let hasModalOverlay: Bool
    public let isShowingFullWeb: Bool
    public let externalKeyCommand: IPadWideShellKeyCommand?

    public let onDockedLeadingInsetChanged: (CGFloat) -> Void
    public let onDockedTrailingInsetChanged: (CGFloat) -> Void
    public let onReloadWebView: () -> Void
    public let onOpenWebRoute: (String, WebViewHandoffReason) -> Void
    public let onOpenInNewWindow: (String) -> Void
    public let onOpenDiffViewer: (DiffViewerOpenRequest) -> Void
    public let onOpenFileBrowser: (FileBrowserOpenRequest) -> Void
    public let onOpenBrowser: (NativeBrowserOpenRequest) -> Void
    public let onAskAgentFromInspector: (DiffViewerAskAgentPayload) -> DiffViewerAskAgentDeliveryOutcome
    public let onOpenWorktreeManager: (String?, String?) -> Void
    public let onOpenOpsConsole: (NativeOpsConsoleTab, String?) -> Void
    public let onOpenNewSession: (NativeSessionLaunchKind, String?, String?) -> Void
    public let onOpenMacroEditor: () -> Void
    public let onSummarizeTerminalLog: ((String) -> Void)?
    public let onShowToast: (NativeToastPayload) -> Void
    public let onOpenServerSwitcher: () -> Void
    public let onOpenQuickCapture: (String?) -> Void
    public let onOpenAttentionInbox: (AttentionInboxSection?) -> Void
    public let onOpenCommandPalette: () -> Void
    public let onOpenGlobalSearch: (String?) -> Void
    public let onOpenOfflineReader: () -> Void
    public let onOpenFleetAdmin: (String?) -> Void
    public let onOpenVoiceMode: () -> Void
    public let onOpenMeetingRecorder: (String?) -> Void
    public let onStartFlashcardStudy: (String, String, String?, String?) -> Void
    public let onOpenImportTriage: (String, String, String?) -> Void
    public let onAskVaultAI: (String, String, String?) -> Void
    public let onShareRouteQR: ((RouteHandoffQRPayload, String, HostColorBadgeInfo?) -> Void)?

    @State private var sidebarVisibility = IPadSidebarVisibilityState()
    @State private var containerSize: CGSize = .zero
    @State private var edgeSwipeDragOffset: CGFloat = 0
    @State private var isEdgeSwipeDragging = false
    @State private var overlayCloseDragOffset: CGFloat = 0

    @State private var collapsedProjectIDs: Set<String> = []
    @State private var showAllChatsProjectIDs: Set<String> = []
    @State private var showsAllProjects = false
    @State private var isScheduledChatsExpanded = false
    @State private var isDocWorkspacesExpanded = true

    @State private var sessionPendingStop: FleetSessionItem?
    @State private var pendingRecreateShell: (item: FleetSessionItem, prompt: AdoptedTmuxRecreatePrompt)?
    @State private var confirmingStopActiveSession = false
    @State private var showingDiscardNoteDraftAlert = false
    @State private var pendingTabClosePrompt: MacPendingTabClosePrompt?
    @State private var isInspectorDocked = false
    @State private var isSchedulingRateLimitContinue = false
    @State private var rateLimitScheduledSuccess = false
    @State private var isCancellingWakeTimer = false
    @State private var isUpdatingDocWorkspace = false
    @State private var lastHandledExternalKeyCommandID: UUID?

    // Coordination tokens forwarded into embedded views when triggered from the one-row More menu
    @State private var chatCopyTranscriptToken = 0
    @State private var chatExportTranscriptToken = 0
    @State private var chatSummarizeToken = 0
    @State private var notesToggleTreeToken = 0
    @State private var terminalToggleSelectToken = 0
    @State private var terminalToggleTrackpadToken = 0
    @State private var terminalSummarizeToken = 0
    @State private var isTerminalTrackpadActive = false

    public init(
        profileStore: ServerStore,
        appLock: AppLockManager,
        router: FastPathRouter,
        homeStore: NativeHomeStore,
        tabStore: MacSessionTabStore,
        noteEditorStore: NativeNoteEditorStore,
        pairedTerminalStore: NativeTerminalStore,
        inspectorStore: WorkspaceInspectorStore,
        inspectorDiffStore: NativeDiffViewerStore,
        inspectorFileBrowserStore: NativeFileBrowserStore,
        missionControlStore: NativeMissionControlStore,
        usageStore: NativeUsageStore,
        attentionInboxStore: AttentionInboxStore,
        macroStore: TerminalMacroStore,
        webShellState: WebShellState,
        chatScrollMemory: NativeChatScrollMemory,
        profile: ServerProfile,
        launcherService: NativeSessionLauncherService,
        isMultiWindowSupported: Bool,
        hasModalOverlay: Bool,
        isShowingFullWeb: Bool,
        externalKeyCommand: IPadWideShellKeyCommand? = nil,
        onDockedLeadingInsetChanged: @escaping (CGFloat) -> Void,
        onDockedTrailingInsetChanged: @escaping (CGFloat) -> Void = { _ in },
        onReloadWebView: @escaping () -> Void,
        onOpenWebRoute: @escaping (String, WebViewHandoffReason) -> Void,
        onOpenInNewWindow: @escaping (String) -> Void,
        onOpenDiffViewer: @escaping (DiffViewerOpenRequest) -> Void,
        onOpenFileBrowser: @escaping (FileBrowserOpenRequest) -> Void,
        onOpenBrowser: @escaping (NativeBrowserOpenRequest) -> Void,
        onAskAgentFromInspector: @escaping (DiffViewerAskAgentPayload) -> DiffViewerAskAgentDeliveryOutcome,
        onOpenWorktreeManager: @escaping (String?, String?) -> Void,
        onOpenOpsConsole: @escaping (NativeOpsConsoleTab, String?) -> Void,
        onOpenNewSession: @escaping (NativeSessionLaunchKind, String?, String?) -> Void,
        onOpenMacroEditor: @escaping () -> Void,
        onSummarizeTerminalLog: ((String) -> Void)?,
        onShowToast: @escaping (NativeToastPayload) -> Void,
        onOpenServerSwitcher: @escaping () -> Void,
        onOpenQuickCapture: @escaping (String?) -> Void,
        onOpenAttentionInbox: @escaping (AttentionInboxSection?) -> Void,
        onOpenCommandPalette: @escaping () -> Void,
        onOpenGlobalSearch: @escaping (String?) -> Void,
        onOpenOfflineReader: @escaping () -> Void,
        onOpenFleetAdmin: @escaping (String?) -> Void,
        onOpenVoiceMode: @escaping () -> Void,
        onOpenMeetingRecorder: @escaping (String?) -> Void,
        onStartFlashcardStudy: @escaping (String, String, String?, String?) -> Void,
        onOpenImportTriage: @escaping (String, String, String?) -> Void,
        onAskVaultAI: @escaping (String, String, String?) -> Void,
        onShareRouteQR: ((RouteHandoffQRPayload, String, HostColorBadgeInfo?) -> Void)?
    ) {
        self.profileStore = profileStore
        self.appLock = appLock
        self.router = router
        self.homeStore = homeStore
        self.tabStore = tabStore
        self.noteEditorStore = noteEditorStore
        self.pairedTerminalStore = pairedTerminalStore
        self.inspectorStore = inspectorStore
        self.inspectorDiffStore = inspectorDiffStore
        self.inspectorFileBrowserStore = inspectorFileBrowserStore
        self.missionControlStore = missionControlStore
        self.usageStore = usageStore
        self.attentionInboxStore = attentionInboxStore
        self.macroStore = macroStore
        self.webShellState = webShellState
        self.chatScrollMemory = chatScrollMemory
        self.profile = profile
        self.launcherService = launcherService
        self.isMultiWindowSupported = isMultiWindowSupported
        self.hasModalOverlay = hasModalOverlay
        self.isShowingFullWeb = isShowingFullWeb
        self.externalKeyCommand = externalKeyCommand
        self.onDockedLeadingInsetChanged = onDockedLeadingInsetChanged
        self.onDockedTrailingInsetChanged = onDockedTrailingInsetChanged
        self.onReloadWebView = onReloadWebView
        self.onOpenWebRoute = onOpenWebRoute
        self.onOpenInNewWindow = onOpenInNewWindow
        self.onOpenDiffViewer = onOpenDiffViewer
        self.onOpenFileBrowser = onOpenFileBrowser
        self.onOpenBrowser = onOpenBrowser
        self.onAskAgentFromInspector = onAskAgentFromInspector
        self.onOpenWorktreeManager = onOpenWorktreeManager
        self.onOpenOpsConsole = onOpenOpsConsole
        self.onOpenNewSession = onOpenNewSession
        self.onOpenMacroEditor = onOpenMacroEditor
        self.onSummarizeTerminalLog = onSummarizeTerminalLog
        self.onShowToast = onShowToast
        self.onOpenServerSwitcher = onOpenServerSwitcher
        self.onOpenQuickCapture = onOpenQuickCapture
        self.onOpenAttentionInbox = onOpenAttentionInbox
        self.onOpenCommandPalette = onOpenCommandPalette
        self.onOpenGlobalSearch = onOpenGlobalSearch
        self.onOpenOfflineReader = onOpenOfflineReader
        self.onOpenFleetAdmin = onOpenFleetAdmin
        self.onOpenVoiceMode = onOpenVoiceMode
        self.onOpenMeetingRecorder = onOpenMeetingRecorder
        self.onStartFlashcardStudy = onStartFlashcardStudy
        self.onOpenImportTriage = onOpenImportTriage
        self.onAskVaultAI = onAskVaultAI
        self.onShareRouteQR = onShareRouteQR
    }

    // MARK: - Active Pooled Stores (Driven by Shared `MacSessionTabStore`)

    private var activeNativeTarget: FastPathTargetSelection? {
        tabStore.activeTarget ?? router.selectedTarget
    }

    private var chatStore: NativeChatStore {
        tabStore.resolveChatStore(for: activeNativeTarget, useTabPool: true)
    }
    private var notesStore: NativeNotesBrowserStore {
        tabStore.resolveNotesStore(for: activeNativeTarget, useTabPool: true)
    }
    private var annotationsStore: NativeAnnotationsStore {
        tabStore.resolveAnnotationsStore(for: activeNativeTarget, useTabPool: true)
    }
    private var docWorkspacesStore: NativeDocWorkspacesStore {
        tabStore.resolveDocWorkspacesStore(for: activeNativeTarget, useTabPool: true)
    }
    private var terminalStore: NativeTerminalStore {
        tabStore.resolveTerminalStore(for: activeNativeTarget, useTabPool: true)
    }

    // MARK: - Derived Toolbar & Surface State (Driven by `MacToolbarModel`)

    private var isShowingNativeFastPath: Bool {
        !isShowingFullWeb
    }

    private var isSidebarOrNativeVisible: Bool {
        isShowingNativeFastPath || sidebarVisibility.isOpen
    }

    private var isIPadHomePollingEligible: Bool {
        scenePhase == .active
            && !appLock.isLocked
            && AppLockPolicy.allowsFastPathNetworkActivity(isLocked: appLock.isLocked)
            && networkObserver.isOnline
            && !router.isShowingMissionControl
            && isSidebarOrNativeVisible
            && !homeStore.requiresWebLogin
    }

    private var ipadHomePollingTaskID: String {
        "\(profile.id.uuidString):\(profile.urlString):\(isIPadHomePollingEligible)"
    }

    private var webHandoffReason: WebViewHandoffReason? {
        if case .webView(let reason) = router.activeSurface {
            return reason
        }
        return nil
    }

    private var activeToolbarSurface: MacToolbarSurfaceKind {
        MacToolbarModel.resolveSurface(
            hasActiveProfile: true,
            isShowingNativeFastPath: isShowingNativeFastPath,
            isShowingMissionControl: router.isShowingMissionControl,
            selectedTarget: router.selectedTarget
        )
    }

    private var resolvedToolbarTitle: MacToolbarTitlePresentation {
        MacToolbarModel.resolveTitle(
            isLocked: appLock.isLocked,
            hasActiveProfile: true,
            profileName: profile.name,
            profileHost: profile.origin?.host ?? profile.urlString,
            selectedHostLabel: homeStore.selectedHostLabel,
            isHub: profile.kind == .hub,
            isShowingNativeFastPath: isShowingNativeFastPath,
            isShowingMissionControl: router.isShowingMissionControl,
            selectedTarget: router.selectedTarget,
            sessionMetadata: chatStore.sessionMetadata,
            plannerMetadata: chatStore.plannerMetadata,
            attachedDocWorkspace: chatStore.attachedDocWorkspace,
            terminalSessionID: terminalStore.activeSessionID,
            terminalTitle: terminalStore.title,
            activeNoteVaultID: notesStore.activeVault?.vaultID,
            activeNoteHostID: notesStore.activeVault?.hostID,
            activeNoteTitle: notesStore.activeDocument?.title,
            activeVaultName: notesStore.activeVault?.name,
            activeVaultGitBranch: nil,
            activeDocWorkspaceID: docWorkspacesStore.activeWorkspace?.workspaceID,
            activeDocWorkspaceName: docWorkspacesStore.activeWorkspace?.name,
            activeDocWorkspaceFolder: docWorkspacesStore.currentFolderPath.isEmpty ? nil : docWorkspacesStore.currentFolderPath,
            projects: homeStore.projects,
            webWindowTitle: webShellState.windowTitle,
            webHandoffReason: webHandoffReason
        )
    }

    private var resolvedToolbarHostID: String? {
        router.selectedTarget?.hostID ?? homeStore.selectedHostID
    }

    private var resolvedToolbarHostBadge: HostColorBadgeInfo? {
        HostColorTagResolver.resolveBadge(
            for: profile,
            hostID: resolvedToolbarHostID,
            hostLabel: homeStore.selectedHostLabel
        )
    }

    private var currentAgentModeLabel: String? {
        guard let effectiveID = chatStore.effectiveModeID else { return nil }
        return chatStore.availableModes.first(where: { $0.id == effectiveID })?.name ?? effectiveID
    }

    private var toolbarAttentionItems: [MacToolbarAttentionItem] {
        var items = MacToolbarModel.buildAttentionItems(
            isLocked: appLock.isLocked,
            surface: activeToolbarSurface,
            selectedTarget: router.selectedTarget,
            sessionMetadata: chatStore.sessionMetadata,
            effectiveModeID: chatStore.effectiveModeID,
            currentModeLabel: currentAgentModeLabel,
            plannerMetadata: chatStore.plannerMetadata,
            attachedDocWorkspace: chatStore.attachedDocWorkspace,
            terminalSessionID: terminalStore.activeSessionID,
            terminalSkipPermissionsEnabled: terminalStore.skipPermissionsEnabled,
            hasActiveWebVoiceLease: audioSession.hasActiveWebVoiceLease,
            activeMicOwner: audioSession.activeMicOwner,
            isMeetingRecording: meetingRecorder.isRecording,
            isMeetingRecordingPaused: meetingRecorder.isPaused,
            meetingElapsedText: meetingRecorder.formattedElapsedTotal
        )
        // Until PA-444 replaces `NativeChatView` with the Mac composer, keep
        // `Edits auto-approved` visible in the toolbar on chat surfaces so no
        // auto-approval disclosure is ever hidden on any visit.
        if !appLock.isLocked,
           activeToolbarSurface == .codingSession || activeToolbarSurface == .plannerChat,
           let composerApproval = MacToolbarModel.resolveComposerApprovalMode(
               isLocked: appLock.isLocked,
               target: router.selectedTarget,
               sessionMetadata: chatStore.sessionMetadata,
               effectiveModeID: chatStore.effectiveModeID,
               currentModeLabel: currentAgentModeLabel,
               plannerMetadata: chatStore.plannerMetadata,
               attachedDocWorkspace: chatStore.attachedDocWorkspace,
               sessionIsLive: chatStore.sessionIsLive,
               connectionState: chatStore.isConnectedStream ? .connected : (chatStore.isReconnecting ? .reconnecting : .disconnected),
               availableModes: chatStore.availableModes
           ),
           composerApproval.kind == .editsAutoApproved {
            items.insert(
                MacToolbarAttentionItem(
                    id: "toolbar.editsAutoApproved",
                    kind: .editsAutoApproved,
                    label: composerApproval.label,
                    systemImage: composerApproval.systemImage,
                    tone: .orange,
                    detail: composerApproval.explanation
                ),
                at: 0
            )
        }
        return items
    }

    private var toolbarCapabilities: MacToolbarCapabilities {
        MacToolbarModel.resolveCapabilities(
            isLocked: appLock.isLocked,
            hasActiveProfile: true,
            isFastPathEnabled: router.isFastPathEnabled,
            isShowingNativeFastPath: isShowingNativeFastPath,
            canReturnToNativeHome: router.canReturnToNativeHome,
            isShowingMissionControl: router.isShowingMissionControl,
            selectedTarget: router.selectedTarget,
            effectiveInspectorURL: webShellState.currentURL,
            sessionMetadata: chatStore.sessionMetadata,
            sessionIsLive: chatStore.sessionIsLive,
            plannerMetadata: chatStore.plannerMetadata,
            sharedBrowser: chatStore.sharedBrowser,
            artifactsSupported: chatStore.artifactsSupported,
            artifactsTotalCount: chatStore.artifactsTotalCount,
            primaryArtifactCount: chatStore.primaryArtifactCount,
            terminalSessionID: terminalStore.activeSessionID,
            terminalIsAlive: terminalStore.isSessionAlive,
            terminalAdopted: terminalStore.adopted
        )
    }

    private var currentShareQRPayload: RouteHandoffQRPayload? {
        guard !appLock.isLocked else { return nil }
        if isShowingFullWeb {
            if case .success(let payload) = RouteHandoffQRBuilder.build(
                fromCurrentURL: webShellState.currentURL,
                profile: profile
            ) {
                return payload
            }
            return nil
        }
        let route = currentFullWebRoute
        if case .success(let payload) = RouteHandoffQRBuilder.build(profile: profile, hashRoute: route) {
            return payload
        }
        return nil
    }

    private var currentFullWebRoute: String {
        if router.isShowingMissionControl {
            return FastPathRouteBuilder.agentsHash(
                serverKind: profile.kind,
                hostID: missionControlStore.selectedHostFilterID
            )
        }
        if case .notesVault(let vaultID, let hostID, _, _) = router.selectedTarget {
            return MacNotesPolicy.resolveHandoffWebRoute(
                vaultID: vaultID,
                hostID: hostID,
                notePath: notesStore.activeDocument?.path
            )
        }
        return router.selectedTarget?.fullWebHashRoute
            ?? FastPathRouteBuilder.homeHash(hostID: homeStore.selectedHostID)
    }

    private var currentNewWindowHashRoute: String? {
        if isShowingFullWeb {
            if let fragment = webShellState.currentURL?.fragment, !fragment.isEmpty {
                return "#\(fragment)"
            }
            return FastPathRouteBuilder.homeHash(hostID: homeStore.selectedHostID)
        }
        if case .notesVault(let vaultID, let hostID, _, _) = router.selectedTarget {
            return MacNotesPolicy.resolveHandoffWebRoute(
                vaultID: vaultID,
                hostID: hostID,
                notePath: notesStore.activeDocument?.path
            )
        }
        return router.selectedTarget?.fullWebHashRoute
    }

    // MARK: - Body

    public var body: some View {
        GeometryReader { proxy in
            let size = proxy.size
            let isLandscape = IPadWideLayoutPolicy.isLandscape(size: size)
            let canDockSidebar = IPadWideLayoutPolicy.canDockSidebar(containerSize: size)
            let sidebarWidth = IPadWideLayoutPolicy.sidebarWidth(forContainerWidth: size.width)
            let isSidebarOpen = sidebarVisibility.isOpen
            let dockedInset = IPadWideLayoutPolicy.dockedLeadingInset(
                containerSize: size,
                isSidebarOpen: isSidebarOpen
            )
            let isOverlayMode = !canDockSidebar
            let showOverlayScrim = isOverlayMode && (isSidebarOpen || isEdgeSwipeDragging)
            let overlaySidebarVisible = isSidebarOpen || isEdgeSwipeDragging
            let sidebarXOffset: CGFloat = {
                if canDockSidebar {
                    return isSidebarOpen ? 0 : -(sidebarWidth + IPadWideLayoutPolicy.sidebarLeadingPadding * 2)
                }
                if isSidebarOpen {
                    return min(0, overlayCloseDragOffset)
                }
                if isEdgeSwipeDragging {
                    let hiddenX = -(sidebarWidth + IPadWideLayoutPolicy.sidebarLeadingPadding * 2)
                    return min(0, hiddenX + edgeSwipeDragOffset)
                }
                return -(sidebarWidth + IPadWideLayoutPolicy.sidebarLeadingPadding * 2)
            }()
            let scrimProgress: Double = {
                guard showOverlayScrim else { return 0 }
                if isSidebarOpen {
                    let ratio = 1.0 + Double(min(0, overlayCloseDragOffset) / max(1, sidebarWidth))
                    return max(0, min(1, ratio))
                }
                return max(0, min(1, Double(edgeSwipeDragOffset / max(1, sidebarWidth))))
            }()
            let allowsEdgeSwipe = IPadWideLayoutPolicy.allowsSidebarEdgeSwipe(
                surface: activeToolbarSurface,
                isLocked: appLock.isLocked,
                isSidebarOpen: isSidebarOpen,
                hasModalOverlay: hasModalOverlay
            )
            let inspectorSupported = IPadWideLayoutPolicy.supportsInspector(for: activeToolbarSurface)
            let splitContext = activeWorkspaceSplitContext
            let showTabBar = isShowingNativeFastPath
                && !router.isShowingMissionControl
                && tabStore.state.shouldShowTabBar
                && !appLock.isLocked

            ZStack(alignment: .leading) {
                // Single stable detail + inspector split container: NEVER unmounts across
                // landscape <-> portrait rotations, tab switches, or sidebar open/close toggles.
                NativeWorkspaceSplitView(
                    inspectorStore: inspectorStore,
                    diffStore: inspectorDiffStore,
                    fileBrowserStore: inspectorFileBrowserStore,
                    pairedTerminalStore: pairedTerminalStore,
                    macroStore: macroStore,
                    homeStore: homeStore,
                    appLock: appLock,
                    profile: profile,
                    context: splitContext,
                    launcherService: launcherService,
                    style: .wideIPad,
                    isWideIPadLandscape: isLandscape,
                    wideIPadPresentationModeOverride: IPadWideLayoutPolicy.inspectorPresentationMode(
                        containerSize: size,
                        isSidebarOpen: isSidebarOpen
                    ),
                    isInspectorSupported: inspectorSupported,
                    infoTabContent: { isSheet in
                        AnyView(inspectorInfoTabView(isSheet: isSheet))
                    },
                    onDockedInspectorInsetChanged: { trailingInset in
                        onDockedTrailingInsetChanged(trailingInset)
                    },
                    onDockedPresentationChanged: { docked in
                        if isInspectorDocked != docked {
                            isInspectorDocked = docked
                        }
                    },
                    onPerformDeferredInspectorAction: { action in
                        executeDeferredInspectorAction(action)
                    },
                    onAskAgent: onAskAgentFromInspector,
                    onOpenWorktreeManager: onOpenWorktreeManager,
                    onOpenWebRoute: onOpenWebRoute,
                    onOpenMacroEditor: onOpenMacroEditor,
                    onShowToast: onShowToast,
                    onRequestCollapseOuterSidebar: nil
                ) {
                    VStack(spacing: 0) {
                        toolbarView(
                            isSidebarOpen: isSidebarOpen,
                            showsInspectorToggleButton: !isInspectorDocked
                        )

                        if showTabBar {
                            IPadSessionTabBarView(
                                tabStore: tabStore,
                                homeStore: homeStore,
                                noteEditorStore: noteEditorStore,
                                attentionInboxStore: attentionInboxStore,
                                isLocked: appLock.isLocked,
                                isMultiWindowSupported: isMultiWindowSupported,
                                onSelectTab: { tabID in
                                    selectTab(id: tabID)
                                },
                                onPinPreviewTab: { tabID in
                                    _ = tabStore.pinPreviewTab(id: tabID)
                                },
                                onRequestCloseTab: { tabID in
                                    requestCloseTab(id: tabID)
                                },
                                onRequestCloseOtherTabs: { keepID in
                                    requestCloseOtherTabs(keeping: keepID)
                                },
                                onRequestOpenTabInNewWindow: { tabID in
                                    requestOpenTabInNewWindow(id: tabID)
                                },
                                onMoveTab: { tabID, destinationIndex in
                                    _ = tabStore.moveTab(id: tabID, toIndex: destinationIndex)
                                }
                            )
                        }

                        if isShowingNativeFastPath {
                            detailSurface
                                .frame(maxWidth: .infinity, maxHeight: .infinity)
                        } else {
                            // Transparent viewport letting touches pass through to `WebShellView`
                            // positioned directly underneath by `RootShellView`.
                            Color.clear
                                .frame(maxWidth: .infinity, maxHeight: .infinity)
                                .allowsHitTesting(false)
                        }
                    }
                }
                .padding(.leading, dockedInset)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .accessibilitySortPriority(1)
                .accessibilityHidden(isOverlayMode && isSidebarOpen)
                .animation(
                    reduceMotion ? nil : .spring(response: 0.30, dampingFraction: 0.88),
                    value: dockedInset
                )

                // Dimmed scrim behind overlaid portrait sidebar
                if showOverlayScrim {
                    Color.black
                        .opacity(0.28 * scrimProgress)
                        .ignoresSafeArea()
                        .contentShape(Rectangle())
                        .onTapGesture {
                            closeSidebarAnimated()
                        }
                        .accessibilityLabel("Dismiss Sidebar")
                        .accessibilityAddTraits(.isButton)
                        .accessibilityIdentifier("ipadWide.sidebar.scrim")
                        .zIndex(15)
                }

                // Floating rounded sidebar strictly inside safe area (clock never touches corner)
                if overlaySidebarVisible {
                    IPadWideSidebarView(
                        profileStore: profileStore,
                        appLock: appLock,
                        router: router,
                        homeStore: homeStore,
                        chatStore: chatStore,
                        noteEditorStore: noteEditorStore,
                        docWorkspacesStore: docWorkspacesStore,
                        usageStore: usageStore,
                        attentionInboxStore: attentionInboxStore,
                        profile: profile,
                        isMultiWindowSupported: isMultiWindowSupported,
                        collapsedProjectIDs: $collapsedProjectIDs,
                        showAllChatsProjectIDs: $showAllChatsProjectIDs,
                        showsAllProjects: $showsAllProjects,
                        isScheduledChatsExpanded: $isScheduledChatsExpanded,
                        isDocWorkspacesExpanded: $isDocWorkspacesExpanded,
                        onToggleSidebar: {
                            toggleSidebarAnimated()
                        },
                        onSelectTarget: { target in
                            openPreviewTarget(target)
                            handleSidebarNavigationSelection(canDockSidebar: canDockSidebar)
                        },
                        onOpenTargetInNewTab: { target in
                            openPermanentTarget(target)
                            handleSidebarNavigationSelection(canDockSidebar: canDockSidebar)
                        },
                        onOpenAttentionInbox: { section in
                            onOpenAttentionInbox(section)
                            handleSidebarNavigationSelection(canDockSidebar: canDockSidebar)
                        },
                        onOpenActivity: {
                            router.openMissionControl()
                            handleSidebarNavigationSelection(canDockSidebar: canDockSidebar)
                        },
                        onOpenWebRoute: { hashRoute, reason in
                            onOpenWebRoute(hashRoute, reason)
                            handleSidebarNavigationSelection(canDockSidebar: canDockSidebar)
                        },
                        onOpenInNewWindow: onOpenInNewWindow,
                        onOpenDiffViewer: onOpenDiffViewer,
                        onOpenFileBrowser: onOpenFileBrowser,
                        onOpenBrowser: { req in
                            onOpenBrowser(req)
                            handleSidebarNavigationSelection(canDockSidebar: canDockSidebar)
                        },
                        onOpenWorktreeManager: onOpenWorktreeManager,
                        onOpenOpsConsole: { tab, hostID in
                            onOpenOpsConsole(tab, hostID)
                            handleSidebarNavigationSelection(canDockSidebar: canDockSidebar)
                        },
                        onOpenNewSession: onOpenNewSession,
                        onOpenServerSwitcher: onOpenServerSwitcher,
                        onOpenCommandPalette: onOpenCommandPalette,
                        onOpenGlobalSearch: onOpenGlobalSearch,
                        onOpenOfflineReader: {
                            onOpenOfflineReader()
                            handleSidebarNavigationSelection(canDockSidebar: canDockSidebar)
                        },
                        onOpenFleetAdmin: onOpenFleetAdmin,
                        onStartFlashcardStudy: onStartFlashcardStudy,
                        onOpenImportTriage: onOpenImportTriage,
                        onRequestStopSession: { session in
                            sessionPendingStop = session
                        },
                        onRequestReattachSession: { shell in
                            triggerSidebarShellReattach(shell)
                        },
                        onRequestDiscardNoteDraft: {
                            showingDiscardNoteDraftAlert = true
                        },
                        onResumeUnsavedNoteDraft: { draftVaultID, draftHostID, draftVaultName, draftNotePath in
                            resumeUnsavedNoteDraft(
                                vaultID: draftVaultID,
                                hostID: draftHostID,
                                vaultName: draftVaultName,
                                notePath: draftNotePath
                            )
                            handleSidebarNavigationSelection(canDockSidebar: canDockSidebar)
                        },
                        onRefreshAll: {
                            refreshSidebarAndUsage()
                        }
                    )
                    .frame(width: sidebarWidth)
                    .padding(.leading, IPadWideLayoutPolicy.sidebarLeadingPadding)
                    .padding(.top, IPadWideLayoutPolicy.sidebarTopPadding)
                    .padding(.bottom, IPadWideLayoutPolicy.sidebarBottomPadding)
                    .offset(x: sidebarXOffset)
                    .gesture(
                        isOverlayMode && isSidebarOpen
                            ? overlayCloseSwipeGesture(sidebarWidth: sidebarWidth)
                            : nil
                    )
                    .transition(reduceMotion ? .opacity : .move(edge: .leading))
                    .accessibilitySortPriority(2)
                    .zIndex(20)
                }
            }
            .coordinateSpace(name: "ipadWideShell")
            .simultaneousGesture(
                allowsEdgeSwipe
                    ? leftEdgeOpenSwipeGesture(sidebarWidth: sidebarWidth)
                    : nil
            )
            .background(
                IPadWindowSceneTitleSyncHost(
                    titlePresentation: resolvedToolbarTitle,
                    isLocked: appLock.isLocked,
                    isActive: isShowingNativeFastPath
                )
                .frame(width: 0, height: 0)
                .allowsHitTesting(false)
            )
            .onAppear {
                containerSize = size
                sidebarVisibility.applyDockCapability(canDockSidebar: canDockSidebar)
                reportDockedInset(containerSize: size)
                if !appLock.isLocked {
                    if let existing = router.selectedTarget {
                        if tabStore.activeTarget != existing {
                            _ = tabStore.openPermanent(existing)
                        }
                    } else if !router.isShowingMissionControl,
                              !isShowingFullWeb,
                              let activeTabTarget = tabStore.activeTarget {
                        // Reconcile after returning to Home in compact width and then
                        // widening back to regular width so sidebar selection, toolbar
                        // title, and detail content stay in sync (PA-445).
                        router.selectNativeTarget(activeTabTarget)
                    }
                }
            }
            .onChange(of: externalKeyCommand) { _, command in
                guard let command,
                      command.id != lastHandledExternalKeyCommandID else { return }
                lastHandledExternalKeyCommandID = command.id
                handleExternalKeyAction(command.action)
            }
            .onChange(of: size) { _, newSize in
                containerSize = newSize
                let newCanDockSidebar = IPadWideLayoutPolicy.canDockSidebar(containerSize: newSize)
                if reduceMotion {
                    sidebarVisibility.applyDockCapability(canDockSidebar: newCanDockSidebar)
                } else {
                    withAnimation(.spring(response: 0.30, dampingFraction: 0.88)) {
                        sidebarVisibility.applyDockCapability(canDockSidebar: newCanDockSidebar)
                    }
                }
                reportDockedInset(containerSize: newSize)
            }
            .onChange(of: router.selectedTarget) { _, newTarget in
                guard !appLock.isLocked else { return }
                if let newTarget, tabStore.activeTarget != newTarget {
                    _ = tabStore.openPermanent(newTarget)
                }
            }
            .onChange(of: noteEditorStore.isEditing) { _, isEditing in
                guard isEditing,
                      !appLock.isLocked,
                      let activeTab = tabStore.activeTab,
                      activeTab.isPreview,
                      case .notesVault(let vaultID, let hostID, _, _) = activeTab.target,
                      vaultID == noteEditorStore.vaultID,
                      hostID == noteEditorStore.hostID else {
                    return
                }
                _ = tabStore.pinPreviewTab(id: activeTab.id)
            }
            .onChange(of: sidebarVisibility.isOpen) { _, newIsOpen in
                reportDockedInset(containerSize: containerSize)
                if newIsOpen,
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
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("ipadWide.shell")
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
                        let stopped = await homeStore.stopSession(target, profile: profile)
                        if stopped {
                            onShowToast(NativeToastPayload(
                                kind: .info,
                                message: target.adopted
                                    ? "Detached from \"\(target.displayTitle)\""
                                    : "Stopped \"\(target.displayTitle)\""
                            ))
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
                        handleSidebarReattachOutcome(outcome, original: pending.item)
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
        .confirmationDialog(
            "\(toolbarCapabilities.stopSessionLabel.replacingOccurrences(of: "…", with: ""))?",
            isPresented: Binding(
                get: { confirmingStopActiveSession && !appLock.isLocked },
                set: { if !$0 { confirmingStopActiveSession = false } }
            ),
            titleVisibility: .visible
        ) {
            Button(
                activeToolbarSurface == .terminal
                    ? (terminalStore.adopted ? "Detach" : "Stop Terminal")
                    : "Stop Session",
                role: .destructive
            ) {
                confirmingStopActiveSession = false
                performStopActiveSession()
            }
            Button("Cancel", role: .cancel) {
                confirmingStopActiveSession = false
            }
        } message: {
            Text(
                activeToolbarSurface == .terminal && terminalStore.adopted
                    ? "The underlying tmux pane will stay alive on the host so you can re-attach later."
                    : "The running process will be terminated. Conversation history stays saved."
            )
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
        .alert(
            "Unsaved Note Changes",
            isPresented: Binding(
                get: { pendingTabClosePrompt != nil && !appLock.isLocked },
                set: { if !$0 { pendingTabClosePrompt = nil } }
            ),
            presenting: pendingTabClosePrompt
        ) { prompt in
            if prompt.unsavedNote.canSave {
                Button("Save & Close") {
                    performSaveAndContinuePendingTabPrompt(prompt)
                }
            }
            Button("Discard Changes", role: .destructive) {
                performDiscardAndContinuePendingTabPrompt(prompt)
            }
            Button("Cancel", role: .cancel) {
                pendingTabClosePrompt = nil
            }
        } message: { prompt in
            Text("Save or discard unsaved edits in \"\(prompt.unsavedNote.summary)\" before closing this tab?")
        }
        .task(id: "\(profile.id.uuidString):\(profile.urlString):\(appLock.isLocked)") {
            guard AppLockPolicy.allowsFastPathPresentation(isLocked: appLock.isLocked) else {
                homeStore.clearAll()
                usageStore.clearAll()
                docWorkspacesStore.clearAll()
                return
            }
            await homeStore.refresh(for: profile)
            await usageStore.refresh(for: profile, knownHosts: homeStore.hosts, silent: true)
            await docWorkspacesStore.refreshWorkspaces(
                profile: profile,
                hostID: profile.kind == .hub ? homeStore.selectedHostID : nil,
                hostLabel: homeStore.selectedHostLabel
            )
            await attentionInboxStore.refresh(for: profile, activeHostID: homeStore.selectedHostID)
        }
        .task(id: ipadHomePollingTaskID) {
            guard isIPadHomePollingEligible else {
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
                      isSidebarOrNativeVisible,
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
        .onChange(of: networkObserver.isOnline) { oldOnline, online in
            if !online {
                homeStore.stopPolling()
            } else if !oldOnline,
                      scenePhase == .active,
                      !appLock.isLocked,
                      AppLockPolicy.allowsFastPathNetworkActivity(isLocked: appLock.isLocked),
                      isSidebarOrNativeVisible,
                      !homeStore.requiresWebLogin {
                Task {
                    await homeStore.refresh(for: profile, silent: true)
                }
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
                await attentionInboxStore.refresh(for: profile, activeHostID: homeStore.selectedHostID)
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
                clearTransientState()
                onDockedLeadingInsetChanged(0)
                onDockedTrailingInsetChanged(0)
            }
        }
        .onChange(of: profile.id) { _, _ in
            clearTransientState()
            onDockedTrailingInsetChanged(0)
        }
        .onDisappear {
            homeStore.stopPolling()
            onDockedLeadingInsetChanged(0)
            onDockedTrailingInsetChanged(0)
        }
    }

    // MARK: - Toolbar Builder

    private func toolbarView(
        isSidebarOpen: Bool,
        showsInspectorToggleButton: Bool
    ) -> some View {
        let caps = toolbarCapabilities
        let inspectorSupported = IPadWideLayoutPolicy.supportsInspector(for: caps.surface)
        let hostID = resolvedToolbarHostID

        return IPadWideToolbarView(
            titlePresentation: resolvedToolbarTitle,
            capabilities: caps,
            attentionItems: toolbarAttentionItems,
            hostColorBadge: resolvedToolbarHostBadge,
            isSidebarOpen: isSidebarOpen,
            isInspectorOpen: inspectorStore.isInspectorOpen,
            isInspectorSupported: inspectorSupported,
            showsInspectorToggleButton: showsInspectorToggleButton,
            isLocked: appLock.isLocked,
            isMultiWindowSupported: isMultiWindowSupported,
            isKeepAwakeActive: keepAwake.isIdleTimerDisabled,
            canEnableKeepAwake: !appLock.isLocked,
            isMeetingRecording: meetingRecorder.isRecording,
            meetingElapsedText: meetingRecorder.formattedElapsedTotal,
            isStoppingSession: chatStore.isStoppingSession || terminalStore.isStopping,
            availableAgentModes: chatStore.availableModes,
            currentAgentModeID: chatStore.effectiveModeID,
            isChatConnected: chatStore.isConnectedStream,
            canShowChatSummarize: summaryManager.shouldShowAction(isLocked: appLock.isLocked) && !chatStore.timeline.isEmpty,
            canShowTerminalSummarize: onSummarizeTerminalLog != nil && summaryManager.shouldShowAction(isLocked: appLock.isLocked),
            isTerminalTrackpadEnabled: isTerminalTrackpadActive,
            isTerminalSelectionModeActive: terminalStore.isSelectionModeActive,
            hasActiveNotesVault: router.selectedTarget?.isNotesVault == true,
            canShareRouteQR: currentShareQRPayload != nil,
            canOpenInNewWindow: currentNewWindowHashRoute != nil,
            onToggleSidebar: {
                toggleSidebarAnimated()
            },
            onNewCodingSession: {
                onOpenNewSession(.codingSession, hostID, nil)
            },
            onNewPocketAgentChat: {
                onOpenNewSession(.pocketAgent, hostID, nil)
            },
            onOpenQuickCapture: {
                onOpenQuickCapture(hostID)
            },
            onOpenVoiceMode: {
                onOpenVoiceMode()
            },
            onOpenMeetingRecorder: {
                onOpenMeetingRecorder(hostID)
            },
            onOpenDiff: {
                guard let diffReq = caps.diffRequest else { return }
                if inspectorSupported {
                    inspectorStore.openInspector(
                        tab: diffReq.initialTab == .artifacts ? .artifacts : .diff,
                        isLocked: appLock.isLocked
                    )
                } else {
                    onOpenDiffViewer(diffReq)
                }
            },
            onBrowseFiles: {
                guard let fileReq = caps.fileBrowserRequest else { return }
                if inspectorSupported {
                    inspectorStore.openInspector(tab: .code, isLocked: appLock.isLocked)
                } else {
                    onOpenFileBrowser(fileReq)
                }
            },
            onViewArtifacts: {
                guard let artifactsReq = caps.artifactsRequest else { return }
                if inspectorSupported {
                    inspectorStore.openInspector(tab: .artifacts, isLocked: appLock.isLocked)
                } else {
                    onOpenDiffViewer(artifactsReq)
                }
            },
            onOpenSharedBrowser: { browser in
                let req = browser.openRequest(
                    hostID: hostID,
                    hostLabel: resolvedToolbarHostBadge?.label ?? homeStore.selectedHostLabel
                )
                onOpenBrowser(req)
            },
            onOpenParentChat: { parentChatID in
                router.selectNativeTarget(.plannerChat(
                    chatID: parentChatID,
                    hostID: router.selectedTarget?.hostID,
                    title: "Parent Chat",
                    workspaceName: chatStore.plannerMetadata?.workspaceName
                ))
            },
            onSelectAgentMode: { modeID in
                Task {
                    await chatStore.setAgentMode(modeID, profile: profile)
                }
            },
            onCopyConversationMarkdown: {
                chatCopyTranscriptToken &+= 1
            },
            onExportConversationMarkdown: {
                chatExportTranscriptToken &+= 1
            },
            onSummarizeConversation: {
                chatSummarizeToken &+= 1
            },
            onToggleTerminalSelect: {
                terminalToggleSelectToken &+= 1
            },
            onToggleTerminalTrackpad: {
                terminalToggleTrackpadToken &+= 1
            },
            onOpenTerminalMacros: {
                onOpenMacroEditor()
            },
            onSummarizeTerminalLog: {
                terminalSummarizeToken &+= 1
            },
            onToggleNotesTree: {
                notesToggleTreeToken &+= 1
            },
            onStartFlashcardStudy: {
                if case .notesVault(let vaultID, let vaultHostID, let vaultName, _) = router.selectedTarget {
                    onStartFlashcardStudy(
                        vaultID,
                        notesStore.activeVault?.name ?? vaultName,
                        vaultHostID,
                        notesStore.activeDocument?.path
                    )
                }
            },
            onOpenImportTriage: {
                if case .notesVault(let vaultID, let vaultHostID, let vaultName, _) = router.selectedTarget {
                    onOpenImportTriage(
                        vaultID,
                        notesStore.activeVault?.name ?? vaultName,
                        vaultHostID
                    )
                }
            },
            onOpenInkBreakout: {
                if case .notesVault(let vaultID, let vaultHostID, _, _) = router.selectedTarget {
                    let inkRoute = MacNotesPolicy.resolveInkBreakoutHashRoute(vaultID: vaultID, hostID: vaultHostID)
                    onOpenWebRoute(inkRoute, .notes)
                }
            },
            onRefreshDocuments: {
                if case .docWorkspace(let wsID, let wsHostID, let wsName) = router.selectedTarget {
                    Task {
                        await docWorkspacesStore.openWorkspace(
                            profile: profile,
                            workspaceID: wsID,
                            workspaceName: wsName,
                            hostID: wsHostID
                        )
                    }
                }
            },
            onReloadWebPage: {
                onReloadWebView()
            },
            onOpenFullWeb: {
                let reason: WebViewHandoffReason = {
                    switch caps.surface {
                    case .terminal: return .terminal
                    case .notes: return .notes
                    default: return .fullWebView
                    }
                }()
                onOpenWebRoute(currentFullWebRoute, reason)
            },
            onReturnToNativeHome: {
                router.returnToNativeHome()
            },
            onOpenInNewWindow: {
                if let route = currentNewWindowHashRoute {
                    onOpenInNewWindow(route)
                }
            },
            onShareRouteQR: {
                if let qr = currentShareQRPayload {
                    onShareRouteQR?(qr, profile.name, resolvedToolbarHostBadge)
                }
            },
            onToggleKeepAwake: {
                keepAwake.setUserToggle(!keepAwake.isUserToggleEnabled)
            },
            onOpenWorktreeManager: {
                onOpenWorktreeManager(hostID, nil)
            },
            onOpenCommandPalette: {
                onOpenCommandPalette()
            },
            onOpenGlobalSearch: {
                onOpenGlobalSearch(nil)
            },
            onOpenOpsConsole: {
                onOpenOpsConsole(.cron, hostID)
            },
            onOpenServerSwitcher: {
                onOpenServerSwitcher()
            },
            onRequestStopSession: {
                confirmingStopActiveSession = true
            },
            onToggleInspector: {
                guard inspectorSupported else { return }
                inspectorStore.toggleInspector(isLocked: appLock.isLocked)
            }
        )
    }

    // MARK: - Detail Surface (Existing Views Without a Second Header)

    @ViewBuilder
    private var detailSurface: some View {
        if router.isShowingMissionControl
            && AppLockPolicy.allowsMissionControlPresentation(isLocked: appLock.isLocked) {
            NativeMissionControlView(
                missionStore: missionControlStore,
                appLock: appLock,
                profile: profile,
                knownHosts: homeStore.hosts,
                useNativeTerminal: router.shouldUseNativeTerminal,
                isEmbeddedInWideFrame: true,
                onBackToHome: {
                    router.closeMissionControl()
                },
                onOpenNativeTarget: { target in
                    openPermanentTarget(target)
                },
                onOpenWebRoute: onOpenWebRoute,
                onOpenDiffViewer: onOpenDiffViewer,
                onOpenBrowser: onOpenBrowser,
                onOpenNewSession: { kind, hostID in
                    onOpenNewSession(kind, hostID ?? homeStore.selectedHostID, nil)
                }
            )
        } else if let target = activeNativeTarget, !appLock.isLocked {
            switch target {
            case .notesVault(let vaultID, let hostID, let name, let initialNotePath):
                let tabID = target.id
                let savedScroll = tabStore.scrollState(for: tabID)
                NativeNotesBrowserView(
                    notesStore: tabStore.notesStore(for: tabID),
                    editorStore: noteEditorStore,
                    annotationsStore: tabStore.annotationsStore(for: tabID),
                    pendingPdfInkStore: tabStore.pendingPdfInkStore,
                    appLock: appLock,
                    profile: profile,
                    vaultID: vaultID,
                    vaultName: name,
                    hostID: hostID,
                    initialNotePath: initialNotePath,
                    isEmbeddedInWideFrame: true,
                    isManagedByTabPool: true,
                    initialScrollState: savedScroll,
                    toggleTreeToken: notesToggleTreeToken,
                    onActiveNotePathChanged: { updatedPath in
                        tabStore.updateActiveNotePath(updatedPath, for: tabID)
                    },
                    onShowsSidebarChanged: { shown in
                        tabStore.updateNotesSidebarVisible(shown, for: tabID)
                    },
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
                .id(tabID)

            case .docWorkspace(let workspaceID, let hostID, let name):
                let tabID = target.id
                NativeDocWorkspacesView(
                    docsStore: tabStore.docWorkspacesStore(for: tabID),
                    appLock: appLock,
                    profile: profile,
                    workspaceID: workspaceID,
                    workspaceName: name,
                    hostID: hostID,
                    isEmbeddedInWideFrame: true,
                    onOpenWebHome: {
                        onOpenWebRoute(FastPathRouteBuilder.homeHash(hostID: hostID), .fullWebView)
                    }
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
                let tabID = target.id
                let matchingFleetShell = homeStore.sessions.first {
                    $0.sessionID == sessionID && $0.hostID == hostID
                }
                NativeTerminalView(
                    terminalStore: tabStore.terminalStore(for: tabID),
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
                    onBack: nil,
                    onOpenWebFallback: { hashRoute in
                        onOpenWebRoute(hashRoute, .terminal)
                    },
                    onOpenDiffViewer: { _ in
                        inspectorStore.openInspector(tab: .diff, isLocked: appLock.isLocked)
                    },
                    onOpenFileBrowser: { _ in
                        inspectorStore.openInspector(tab: .code, isLocked: appLock.isLocked)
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
                        openPermanentTarget(newTarget)
                    },
                    onShareRouteQR: onShareRouteQR,
                    isInspectorOpen: inspectorStore.isInspectorOpen,
                    onToggleInspector: {
                        inspectorStore.toggleInspector(isLocked: appLock.isLocked)
                    },
                    isEmbeddedInWideFrame: true,
                    shouldKeepConnectionOnDisappear: {
                        tabStore.state.isConnected(tabID)
                            && !appLock.isLocked
                            && router.shouldShowNativeSurface
                    },
                    externalToggleSelectToken: terminalToggleSelectToken,
                    externalToggleTrackpadToken: terminalToggleTrackpadToken,
                    externalSummarizeToken: terminalSummarizeToken,
                    onTrackpadActiveChanged: { active in
                        isTerminalTrackpadActive = active
                    }
                )
                .id(tabID)

            case .plannerChat, .codingSession, .conversation:
                let tabID = target.id
                IOSSharedChatHostView(
                    chatStore: tabStore.chatStore(for: tabID),
                    usageStore: usageStore,
                    appLock: appLock,
                    scrollMemory: chatScrollMemory,
                    profile: profile,
                    target: target,
                    projects: homeStore.projects,
                    isManagedByTabPool: true,
                    isTabBarVisible: tabStore.state.shouldShowTabBar && !appLock.isLocked,
                    showsCompactNavigationChrome: false,
                    initialScrollState: tabStore.scrollState(for: tabID),
                    onScrollStateChanged: { nextScroll in
                        tabStore.updateScrollState(nextScroll, for: tabID)
                    },
                    onDraftDidBecomeNonEmpty: {
                        _ = tabStore.pinPreviewTab(id: tabID)
                    },
                    shouldKeepStreamOnDisappear: {
                        tabStore.state.isConnected(tabID)
                            && !appLock.isLocked
                            && router.shouldShowNativeSurface
                    },
                    externalCopyTranscriptToken: chatCopyTranscriptToken,
                    externalExportTranscriptToken: chatExportTranscriptToken,
                    externalSummarizeToken: chatSummarizeToken,
                    onOpenFullWebView: { hashRoute in
                        onOpenWebRoute(hashRoute, .fullWebView)
                    },
                    onOpenBrowser: onOpenBrowser,
                    onRequestStopSession: {
                        confirmingStopActiveSession = true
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
                        chatScrollMemory.clear(targetID: oldTargetID)
                        _ = tabStore.replaceTabWithResumedSession(
                            oldTabID: oldTargetID,
                            newTarget: newTarget,
                            initialPrompt: prompt,
                            initialAttachmentIDs: attachmentIDs,
                            profileID: profile.id,
                            profile: profile
                        )
                        if let activeTarget = tabStore.activeTarget {
                            router.selectNativeTarget(activeTarget)
                        }
                        Task { @MainActor in
                            await homeStore.refresh(for: profile)
                        }
                    },
                    onOpenVoiceMode: onOpenVoiceMode,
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
                .id(tabID)
            }
        } else {
            emptyDetailView
        }
    }

    private var emptyDetailView: some View {
        let approvalCount = homeStore.pendingApprovals.filter { $0.browserID == nil }.count
        let runningCount = homeStore.sessions.filter { $0.isLive && $0.isBusy }.count
            + homeStore.plannerChats.filter(\.isBusy).count

        return VStack(spacing: 16) {
            PocketAgentBrandMark(size: 56)

            VStack(spacing: 6) {
                Text(profile.name)
                    .font(.title3.weight(.semibold))
                    .foregroundStyle(.primary)
                Text(
                    approvalCount > 0
                        ? "\(approvalCount) pending approval\(approvalCount == 1 ? "" : "s") · \(runningCount) running"
                        : "\(homeStore.sessions.count) session\(homeStore.sessions.count == 1 ? "" : "s") · \(homeStore.plannerChats.count) Pocket Agent chat\(homeStore.plannerChats.count == 1 ? "" : "s")"
                )
                .font(.callout)
                .foregroundStyle(approvalCount > 0 ? Color(.systemOrange) : .secondary)
            }

            Text("Select a Pocket Agent chat, coding session, shell, or Notes vault from the sidebar.")
                .font(.subheadline)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
                .frame(maxWidth: 380)

            HStack(spacing: 10) {
                Button {
                    onOpenNewSession(.codingSession, homeStore.selectedHostID, nil)
                } label: {
                    Label("New Session", systemImage: "square.and.pencil")
                }
                .buttonStyle(.borderedProminent)
                .frame(minHeight: IPadWideLayoutPolicy.minTapTargetSize)
                .pocketPointerEffect(.lift, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                .accessibilityIdentifier("ipadWide.emptyDetail.newSessionButton")

                Button {
                    router.openMissionControl()
                } label: {
                    Label("Activity", systemImage: "waveform.path.ecg")
                }
                .buttonStyle(.bordered)
                .frame(minHeight: IPadWideLayoutPolicy.minTapTargetSize)
                .pocketPointerEffect(.lift, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                .accessibilityIdentifier("ipadWide.emptyDetail.activityButton")

                Button {
                    onOpenAttentionInbox(nil)
                } label: {
                    Label("Inbox", systemImage: "tray")
                }
                .buttonStyle(.bordered)
                .frame(minHeight: IPadWideLayoutPolicy.minTapTargetSize)
                .pocketPointerEffect(.lift, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                .accessibilityIdentifier("ipadWide.emptyDetail.inboxButton")
            }
        }
        .padding(32)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Color(.systemBackground))
        .accessibilityIdentifier("ipadWide.emptyDetail")
    }

    // MARK: - Gestures (Safe Left-Edge Open & Overlay Swipe Close)

    private func leftEdgeOpenSwipeGesture(sidebarWidth: CGFloat) -> some Gesture {
        DragGesture(minimumDistance: 16, coordinateSpace: .named("ipadWideShell"))
            .onChanged { value in
                guard value.startLocation.x <= IPadWideLayoutPolicy.edgeSwipeActivationWidth else { return }
                guard value.translation.width > 0 else { return }
                guard isEdgeSwipeDragging || abs(value.translation.width) > abs(value.translation.height) * 1.5 else {
                    return
                }
                isEdgeSwipeDragging = true
                edgeSwipeDragOffset = min(sidebarWidth, max(0, value.translation.width))
            }
            .onEnded { value in
                guard isEdgeSwipeDragging else { return }
                let shouldOpen = value.translation.width >= IPadWideLayoutPolicy.edgeSwipeCommitDistance
                    || value.predictedEndTranslation.width >= IPadWideLayoutPolicy.edgeSwipeCommitPredictedDistance
                isEdgeSwipeDragging = false
                edgeSwipeDragOffset = 0
                if shouldOpen {
                    HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                    openSidebarAnimated()
                }
            }
    }

    private func overlayCloseSwipeGesture(sidebarWidth: CGFloat) -> some Gesture {
        DragGesture(minimumDistance: 16)
            .onChanged { value in
                guard value.translation.width < 0 else { return }
                guard abs(value.translation.width) > abs(value.translation.height) else { return }
                overlayCloseDragOffset = max(-sidebarWidth, value.translation.width)
            }
            .onEnded { value in
                let shouldClose = value.translation.width <= -IPadWideLayoutPolicy.edgeSwipeCommitDistance
                    || value.predictedEndTranslation.width <= -IPadWideLayoutPolicy.edgeSwipeCommitPredictedDistance
                overlayCloseDragOffset = 0
                if shouldClose {
                    HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                    closeSidebarAnimated()
                }
            }
    }

    // MARK: - Helpers

    private func handleExternalKeyAction(_ action: HardwareKeyAction) {
        guard AppLockPolicy.allows(.keyCommand, isLocked: appLock.isLocked) else { return }
        let caps = toolbarCapabilities
        let inspectorSupported = IPadWideLayoutPolicy.supportsInspector(for: caps.surface)
        switch action {
        case .toggleSidebar:
            HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
            toggleSidebarAnimated()
        case .closeTab:
            guard let activeID = tabStore.state.activeTabID else { return }
            HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
            requestCloseTab(id: activeID)
        case .closeOtherTabs:
            guard let activeID = tabStore.state.activeTabID,
                  tabStore.state.tabs.count >= 2 else { return }
            HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
            requestCloseOtherTabs(keeping: activeID)
        case .previousTab:
            guard tabStore.state.tabs.count >= 2 else { return }
            HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
            _ = tabStore.selectPreviousTab()
            syncRouterToActiveTab()
        case .nextTab:
            guard tabStore.state.tabs.count >= 2 else { return }
            HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
            _ = tabStore.selectNextTab()
            syncRouterToActiveTab()
        case .pinActivePreviewTab:
            guard let activeTab = tabStore.state.activeTab, activeTab.isPreview else { return }
            HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
            _ = tabStore.pinPreviewTab(id: activeTab.id)
        case .openDiff:
            guard let diffReq = caps.diffRequest else { return }
            HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
            if inspectorSupported {
                inspectorStore.openInspector(
                    tab: diffReq.initialTab == .artifacts ? .artifacts : .diff,
                    isLocked: appLock.isLocked
                )
            } else {
                onOpenDiffViewer(diffReq)
            }
        case .openFiles:
            guard let fileReq = caps.fileBrowserRequest else { return }
            HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
            if inspectorSupported {
                inspectorStore.openInspector(tab: .code, isLocked: appLock.isLocked)
            } else {
                onOpenFileBrowser(fileReq)
            }
        case .toggleFullWeb:
            HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
            if caps.canOpenFullWeb {
                let reason: WebViewHandoffReason = {
                    switch caps.surface {
                    case .terminal: return .terminal
                    case .notes: return .notes
                    default: return .fullWebView
                    }
                }()
                onOpenWebRoute(currentFullWebRoute, reason)
            } else if caps.canReturnToNativeHome {
                router.returnToNativeHome()
            }
        case .stopActiveSession:
            guard caps.canStopSession,
                  !(chatStore.isStoppingSession || terminalStore.isStopping) else { return }
            confirmingStopActiveSession = true
        default:
            break
        }
    }

    private func toggleSidebarAnimated() {
        if reduceMotion {
            sidebarVisibility.toggle()
        } else {
            withAnimation(.spring(response: 0.30, dampingFraction: 0.88)) {
                sidebarVisibility.toggle()
            }
        }
    }

    private func openSidebarAnimated() {
        if reduceMotion {
            sidebarVisibility.open()
        } else {
            withAnimation(.spring(response: 0.30, dampingFraction: 0.88)) {
                sidebarVisibility.open()
            }
        }
    }

    private func closeSidebarAnimated() {
        if reduceMotion {
            sidebarVisibility.close()
        } else {
            withAnimation(.spring(response: 0.28, dampingFraction: 0.90)) {
                sidebarVisibility.close()
            }
        }
    }

    private func handleSidebarNavigationSelection(canDockSidebar: Bool) {
        guard IPadWideLayoutPolicy.shouldCloseSidebarAfterSelection(isLandscape: canDockSidebar) else { return }
        closeSidebarAnimated()
    }

    // MARK: - Session Tab Coordination (PA-445)

    private var currentUnsavedNoteSnapshot: MacTabUnsavedNoteSnapshot? {
        guard !appLock.isLocked,
              noteEditorStore.hasUnsavedChanges,
              let vaultID = noteEditorStore.vaultID else {
            return nil
        }
        return MacTabUnsavedNoteSnapshot(
            vaultID: vaultID,
            hostID: noteEditorStore.hostID,
            summary: noteEditorStore.unsavedDraftSummary ?? "unsaved note",
            canSave: noteEditorStore.canSave,
            hasConflict: noteEditorStore.parkedConflict != nil
        )
    }

    private func openPreviewTarget(_ target: FastPathTargetSelection) {
        guard !appLock.isLocked else { return }
        var protectedPreviewIDs: Set<String> = []
        if let unsaved = currentUnsavedNoteSnapshot {
            for tab in tabStore.state.tabs
                where MacSessionTabClosePlanner.tabMatchesUnsavedNote(tab, unsavedNote: unsaved) {
                protectedPreviewIDs.insert(tab.id)
            }
        }
        _ = tabStore.openPreview(target, protectedPreviewIDs: protectedPreviewIDs)
        router.selectNativeTarget(target)
    }

    private func openPermanentTarget(_ target: FastPathTargetSelection) {
        guard !appLock.isLocked else { return }
        _ = tabStore.openPermanent(target)
        router.selectNativeTarget(target)
    }

    private func selectTab(id: String) {
        guard !appLock.isLocked else { return }
        _ = tabStore.selectTab(id: id)
        if let nextTarget = tabStore.activeTarget {
            router.selectNativeTarget(nextTarget)
        }
    }

    private func requestCloseTab(id: String) {
        guard !appLock.isLocked else { return }
        let plan = MacSessionTabClosePlanner.planClose(
            candidateTabIDs: [id],
            in: tabStore.state,
            unsavedNote: currentUnsavedNoteSnapshot
        )
        switch plan {
        case .closeImmediately(let ids):
            for closeID in ids {
                chatScrollMemory.clear(targetID: closeID)
                _ = tabStore.closeTab(id: closeID, profileID: profile.id, clearDraft: true)
            }
            syncRouterToActiveTab()
        case .closeCleanThenPrompt(let cleanIDs, let dirtyTabID, let remaining, let unsaved):
            for closeID in cleanIDs {
                chatScrollMemory.clear(targetID: closeID)
                _ = tabStore.closeTab(id: closeID, profileID: profile.id, clearDraft: true)
            }
            selectTab(id: dirtyTabID)
            pendingTabClosePrompt = MacPendingTabClosePrompt(
                dirtyTabID: dirtyTabID,
                unsavedNote: unsaved,
                mode: .closeTabs(remainingAfterDirty: remaining, keepFocusID: nil)
            )
        }
    }

    private func requestCloseOtherTabs(keeping keepID: String) {
        guard !appLock.isLocked else { return }
        let candidates = tabStore.state.closeableOtherTabIDs(keeping: keepID)
        let plan = MacSessionTabClosePlanner.planClose(
            candidateTabIDs: candidates,
            in: tabStore.state,
            unsavedNote: currentUnsavedNoteSnapshot
        )
        switch plan {
        case .closeImmediately:
            for closeID in candidates {
                chatScrollMemory.clear(targetID: closeID)
            }
            _ = tabStore.closeOtherTabs(keeping: keepID, profileID: profile.id)
            syncRouterToActiveTab()
        case .closeCleanThenPrompt(let cleanIDs, let dirtyTabID, let remaining, let unsaved):
            for closeID in cleanIDs {
                chatScrollMemory.clear(targetID: closeID)
                _ = tabStore.closeTab(id: closeID, profileID: profile.id, clearDraft: true)
            }
            selectTab(id: dirtyTabID)
            pendingTabClosePrompt = MacPendingTabClosePrompt(
                dirtyTabID: dirtyTabID,
                unsavedNote: unsaved,
                mode: .closeTabs(remainingAfterDirty: remaining, keepFocusID: keepID)
            )
        }
    }

    private func requestOpenTabInNewWindow(id: String) {
        guard !appLock.isLocked, isMultiWindowSupported,
              let tab = tabStore.state.tab(id: id) else {
            return
        }
        onOpenInNewWindow(tab.effectiveFullWebHashRoute)
    }

    private func performSaveAndContinuePendingTabPrompt(_ prompt: MacPendingTabClosePrompt) {
        pendingTabClosePrompt = nil
        Task { @MainActor in
            let outcome = await noteEditorStore.save(profile: profile)
            guard !appLock.isLocked else { return }
            switch outcome {
            case .saved(let snapshot):
                tabStore.notesStore(for: prompt.dirtyTabID).applyQuickEditorSave(
                    vaultID: snapshot.vaultID,
                    hostID: snapshot.hostID,
                    path: snapshot.path,
                    content: snapshot.content,
                    version: snapshot.version,
                    size: snapshot.size,
                    mtimeMs: snapshot.mtimeMs,
                    profile: profile
                )
                noteEditorStore.exitEditMode()
                continueAfterResolvedDirtyTab(prompt)
            case .versionConflict:
                onShowToast(NativeToastPayload(kind: .info, message: "Save conflict detected — resolve it before closing."))
            case .forbiddenPath(let path):
                onShowToast(NativeToastPayload(kind: .info, message: "Cannot save \(path) — protected path."))
            case .offline(let message), .failed(let message):
                onShowToast(NativeToastPayload(kind: .info, message: message))
            case .unauthorized:
                onShowToast(NativeToastPayload(kind: .info, message: "Session expired — sign in to save."))
            }
        }
    }

    private func performDiscardAndContinuePendingTabPrompt(_ prompt: MacPendingTabClosePrompt) {
        pendingTabClosePrompt = nil
        noteEditorStore.exitEditMode()
        continueAfterResolvedDirtyTab(prompt)
    }

    private func continueAfterResolvedDirtyTab(_ prompt: MacPendingTabClosePrompt) {
        guard !appLock.isLocked else { return }
        switch prompt.mode {
        case .closeTabs(let remaining, let keepFocusID):
            chatScrollMemory.clear(targetID: prompt.dirtyTabID)
            _ = tabStore.closeTab(id: prompt.dirtyTabID, profileID: profile.id, clearDraft: true)
            for nextID in remaining {
                chatScrollMemory.clear(targetID: nextID)
                _ = tabStore.closeTab(id: nextID, profileID: profile.id, clearDraft: true)
            }
            if let keepFocusID, tabStore.state.tab(id: keepFocusID) != nil {
                _ = tabStore.selectTab(id: keepFocusID)
            }
            syncRouterToActiveTab()
        case .moveToNewWindow:
            requestOpenTabInNewWindow(id: prompt.dirtyTabID)
        }
    }

    private func syncRouterToActiveTab() {
        router.selectNativeTarget(tabStore.activeTarget)
    }

    // MARK: - Inspector Context & Info Tab Snapshot (PA-445)

    private var activeWorkspaceSplitContext: WorkspaceSplitContext {
        if !isShowingNativeFastPath {
            let parsed = MacInspectorRouteParser.parse(url: webShellState.currentURL)
            let matchedSession = parsed.sessionID.flatMap { sid in
                (homeStore.sessions + homeStore.shells).first {
                    $0.sessionID == sid && (profile.kind != .hub || $0.hostID == parsed.hostID)
                }
            }
            let cwd = matchedSession?.cwd.isEmpty == false ? matchedSession?.cwd : nil
            let fileReq: FileBrowserOpenRequest? = {
                if let sid = parsed.sessionID, parsed.kind == .session,
                   NativeChromeValidator.isValidOpaqueID(sid) {
                    return FileBrowserOpenRequest(
                        source: .session(
                            sessionID: sid,
                            hostID: parsed.hostID,
                            title: matchedSession?.displayTitle ?? "Workspace Files",
                            cwd: cwd,
                            transport: matchedSession?.isTerminal == true ? .terminal : .structured
                        )
                    )
                }
                return nil
            }()
            return WorkspaceSplitContext(
                primaryKind: .web,
                sessionID: parsed.sessionID,
                hostID: parsed.hostID ?? homeStore.selectedHostID,
                title: resolvedToolbarTitle.title,
                cwd: cwd,
                diffRequest: parsed.diffRequest,
                fileBrowserRequest: fileReq,
                supportsArtifacts: parsed.diffRequest != nil
            )
        }
        guard let target = activeNativeTarget else {
            return WorkspaceSplitContext(
                primaryKind: .chat,
                sessionID: nil,
                hostID: homeStore.selectedHostID,
                title: profile.name,
                cwd: nil,
                diffRequest: nil,
                fileBrowserRequest: nil,
                supportsArtifacts: false
            )
        }
        return workspaceSplitContext(for: target)
    }

    private var inspectorInfoSnapshot: WorkspaceInspectorInfoSnapshot {
        guard !appLock.isLocked else { return .empty }
        let hostID = activeWorkspaceSplitContext.hostID
        let hostLabel: String? = {
            if profile.kind == .hub {
                if let hid = hostID {
                    return homeStore.hosts.first(where: { $0.id == hid })?.label ?? hid
                }
                return homeStore.selectedHostLabel ?? profile.name
            }
            return profile.name
        }()

        if isShowingNativeFastPath, let target = activeNativeTarget {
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

            case .notesVault, .docWorkspace:
                return .empty
            }
        }

        // Full Web mode: build snapshot from parsed web route when inspecting a session/planner chat.
        let parsed = MacInspectorRouteParser.parse(url: webShellState.currentURL)
        guard let sid = parsed.sessionID, let kind = parsed.kind else {
            return .empty
        }
        switch kind {
        case .session:
            let fallbackItem = (homeStore.sessions + homeStore.shells).first {
                $0.sessionID == sid && (profile.kind != .hub || $0.hostID == parsed.hostID)
            }
            return WorkspaceInspectorInfoBuilder.buildCodingSessionSnapshot(
                profile: profile,
                hostLabel: hostLabel,
                selectedHostID: parsed.hostID,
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
                sessionStatusLabel: fallbackItem.map { $0.isLive ? ($0.isBusy ? "Running" : "Idle") : "Exited" }
            )
        case .plannerChat:
            let fallbackItem = homeStore.plannerChats.first {
                $0.chatID == sid && (profile.kind != .hub || $0.hostID == parsed.hostID)
            }
            return WorkspaceInspectorInfoBuilder.buildPlannerChatSnapshot(
                profile: profile,
                hostLabel: hostLabel,
                selectedHostID: parsed.hostID,
                planner: nil,
                fallbackPlannerItem: fallbackItem,
                availableModels: [],
                activeModelID: fallbackItem?.lastModelID,
                attachedDocWorkspace: nil,
                attachedDocWorkspaceFileCount: 0,
                docWorkspaces: [],
                artifactsCount: inspectorDiffStore.artifacts.count,
                geminiLiveStatus: .default,
                contextUsage: nil,
                usageProviders: usageStore.providers,
                observedSpend: nil,
                backgroundTasks: [],
                sharedBrowser: nil,
                sessionStatusLabel: fallbackItem?.isBusy == true ? "Running" : nil
            )
        }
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
        case .selectTarget(let target):
            openPermanentTarget(target)
        case .openDocWorkspace(let wsID, let wsName, let hostID):
            openPermanentTarget(.docWorkspace(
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

    private func inspectorInfoTabView(isSheet: Bool) -> some View {
        let isLiveActiveChat = isShowingNativeFastPath && chatStore.target?.id == activeNativeTarget?.id
        return IPadWorkspaceInspectorInfoView(
            snapshot: inspectorInfoSnapshot,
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
                Task {
                    await chatStore.setAgentMode(modeID, profile: profile)
                }
            } : nil,
            onScheduleContinueAfterLimit: isLiveActiveChat ? {
                Task {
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
                Task {
                    await chatStore.interrupt(profile: profile)
                }
            } : nil,
            onCancelWakeTimer: isLiveActiveChat ? {
                Task {
                    isCancellingWakeTimer = true
                    defer { isCancellingWakeTimer = false }
                    await chatStore.cancelPlannerWakeTimer(profile: profile)
                }
            } : nil,
            onSelectTarget: { target in
                performInspectorAction(.selectTarget(target), fromSheet: isSheet)
            },
            onOpenParentChat: { parentChatID in
                let parentTarget = FastPathTargetSelection.plannerChat(
                    chatID: parentChatID,
                    hostID: activeWorkspaceSplitContext.hostID,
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
                        hostID: activeWorkspaceSplitContext.hostID
                    ),
                    fromSheet: isSheet
                )
            },
            onAttachDocWorkspace: isLiveActiveChat ? { wsID in
                Task {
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
                    hostID: activeWorkspaceSplitContext.hostID,
                    hostLabel: resolvedToolbarHostBadge?.label ?? homeStore.selectedHostLabel
                )
                performInspectorAction(.openBrowser(req), fromSheet: isSheet)
            },
            onToast: onShowToast
        )
    }

    private func reportDockedInset(containerSize: CGSize) {
        let inset = IPadWideLayoutPolicy.dockedLeadingInset(
            containerSize: containerSize,
            isSidebarOpen: sidebarVisibility.isOpen
        )
        onDockedLeadingInsetChanged(inset)
    }

    private func refreshSidebarAndUsage() {
        guard !appLock.isLocked else { return }
        Task {
            await homeStore.refresh(for: profile)
            await usageStore.refresh(for: profile, knownHosts: homeStore.hosts, silent: true)
            await docWorkspacesStore.refreshWorkspaces(
                profile: profile,
                hostID: profile.kind == .hub ? homeStore.selectedHostID : nil,
                hostLabel: homeStore.selectedHostLabel
            )
            await attentionInboxStore.refresh(for: profile, activeHostID: homeStore.selectedHostID)
        }
    }

    private func triggerSidebarShellReattach(_ shell: FleetSessionItem) {
        guard !appLock.isLocked else { return }
        HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
        Task {
            let outcome = await homeStore.reattachAdoptedSession(shell, profile: profile)
            handleSidebarReattachOutcome(outcome, original: shell)
        }
    }

    private func handleSidebarReattachOutcome(_ outcome: NativeHomeStore.FleetReattachOutcome, original: FleetSessionItem) {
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
            openPermanentTarget(target)
        case .missingTarget(let prompt):
            pendingRecreateShell = (original, prompt)
        case .failed(let msg):
            onShowToast(NativeToastPayload(kind: .info, message: msg))
        case .unauthorized, .blocked:
            break
        }
    }

    private func performStopActiveSession() {
        guard !appLock.isLocked else { return }
        switch activeToolbarSurface {
        case .codingSession:
            Task {
                let stopped = await chatStore.stopActiveCodingSession(profile: profile)
                if stopped {
                    onShowToast(NativeToastPayload(kind: .info, message: "Session stopped"))
                    await homeStore.refresh(for: profile)
                }
            }
        case .terminal:
            Task {
                let stopped = await terminalStore.stopActiveSession()
                if stopped {
                    onShowToast(NativeToastPayload(kind: .info, message: "Terminal stopped"))
                    await homeStore.refresh(for: profile)
                }
            }
        default:
            break
        }
    }

    private func clearTransientState() {
        sessionPendingStop = nil
        confirmingStopActiveSession = false
        showingDiscardNoteDraftAlert = false
        pendingTabClosePrompt = nil
        isInspectorDocked = false
        isSchedulingRateLimitContinue = false
        rateLimitScheduledSuccess = false
        isCancellingWakeTimer = false
        isUpdatingDocWorkspace = false
        collapsedProjectIDs.removeAll()
        showAllChatsProjectIDs.removeAll()
        showsAllProjects = false
        edgeSwipeDragOffset = 0
        isEdgeSwipeDragging = false
        overlayCloseDragOffset = 0
        MacChatImageCache.shared.wipeAll()
        MacSandboxedRichRenderer.shared.wipeAll()
        ChatPlatformQuickLook.cancelAndDismissAll(reason: appLock.isLocked ? .locked : .dismissed)
        ChatPlatformFilePanels.wipeAllTemporaryFiles()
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
        let vaultTarget = FastPathTargetSelection.notesVault(
            vaultID: vaultID,
            hostID: hostID,
            name: vaultName,
            initialNotePath: notePath
        )
        tabStore.notesStore(for: vaultTarget.id).bumpOpenNoteRequestNonce()
        openPermanentTarget(vaultTarget)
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
        case .terminalSession(let sid, let hid, let title, _, let cwd, _, _, _):
            let resolvedCwd = terminalStore.cwd.isEmpty ? cwd : terminalStore.cwd
            return WorkspaceSplitContext(
                primaryKind: .terminal,
                sessionID: sid,
                hostID: hid,
                title: title,
                cwd: resolvedCwd,
                diffRequest: target.diffViewerRequest,
                fileBrowserRequest: NativeChromeValidator.isValidOpaqueID(sid)
                    ? FileBrowserOpenRequest(
                        source: .session(
                            sessionID: sid,
                            hostID: hid,
                            title: title,
                            cwd: resolvedCwd,
                            transport: .terminal
                        )
                    )
                    : nil,
                supportsArtifacts: true
            )
        case .notesVault, .docWorkspace:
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
}

// MARK: - Stage Manager / Multi-Window Scene Title Sync

/// Updates `UIWindowScene.title` and `.subtitle` to match `MacToolbarModel` while
/// native fast-path surfaces are visible, strictly redacting to `"PocketAgent"` under
/// App Lock.
private struct IPadWindowSceneTitleSyncHost: UIViewRepresentable {
    let titlePresentation: MacToolbarTitlePresentation
    let isLocked: Bool
    let isActive: Bool

    func makeUIView(context: Context) -> UIView {
        let view = UIView(frame: .zero)
        view.isHidden = true
        view.isUserInteractionEnabled = false
        return view
    }

    func updateUIView(_ uiView: UIView, context: Context) {
        guard isActive, let scene = uiView.window?.windowScene else { return }
        let effective = AppLockPolicy.effectiveWindowTitle(
            titlePresentation.windowTitlePayload,
            isLocked: isLocked
        )
        if scene.title != effective.title {
            scene.title = effective.title
        }
        let nextSubtitle = effective.subtitle ?? ""
        if scene.subtitle != nextSubtitle {
            scene.subtitle = nextSubtitle
        }
    }
}
#endif
