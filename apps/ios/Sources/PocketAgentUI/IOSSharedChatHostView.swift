#if canImport(UIKit)
import Combine
import Foundation
import PhotosUI
import PocketAgentCore
import SwiftUI
import UIKit

// MARK: - Shared iOS/iPadOS Native Chat Host (PA-444, PA-449)

/// Hosts the shared `MacNativeChatView` across every iOS/iPadOS native chat surface:
/// - Regular-width iPad (`IPadWideShellView`, `showsCompactNavigationChrome: false`)
/// - iPhone & compact/narrow iPad (`NativeHomeView`, `showsCompactNavigationChrome: true`)
/// - Global Search modal sheet (`RootShellView`, `showsCompactNavigationChrome: true`)
///
/// Delivers full macOS/iPad native chat parity (PA-430–PA-441, PA-444, PA-449):
/// - Calm turn layout, grouped tool calls, Copy buttons everywhere, neutral fail-closed
///   approval cards + native `AskUserQuestion` form, priority composer status line,
///   floating Latest pill, model/effort/thinking selector, `/` slash commands, `@` file
///   mentions, inline RAM-cached images + Quick Look, per-turn changed files + Pocket Agent
///   turn undo, Page Watch `page_delta`, compaction/command-output/suggestions, Copy/Export
///   Markdown, offline sandboxed Mermaid & KaTeX, and in-place resume.
/// - Touch-sized (`>= 44x44 pt`) `+` attach menu (Photos, Camera, Choose Files, Scan Document,
///   Live Text OCR, Voice Mode), compact phone navigation bar & standing notice strip
///   (desktop control, provider notices, live mic/recording), and adaptive sheets.
/// - Strictly memory-only; immediately wipes transient state, cancels dictation/capture sheets,
///   and purges image/rich-renderer/export caches on App Lock, logout, server switch, or URL edit.
public struct IOSSharedChatHostView: View {
    @ObservedObject public var chatStore: NativeChatStore
    @ObservedObject public var usageStore: NativeUsageStore
    @ObservedObject public var appLock: AppLockManager
    @ObservedObject public var scrollMemory: NativeChatScrollMemory
    @ObservedObject private var summaryManager = OnDeviceSummaryManager.shared
    @ObservedObject private var audioSession = AudioSessionManager.shared
    @ObservedObject private var meetingRecorder = LongFormAudioRecorder.shared

    @StateObject private var speechRecognizer: OnDeviceSpeechRecognizer
    @StateObject private var dictationBridge = ChatDictationBridge(
        isSupported: OnDeviceSpeechRecognizer.isFrameworkSupported
    )
    @State private var dictationCancellables: Set<AnyCancellable> = []
    private let approvalHapticHandler: (@MainActor (NativeHapticStyle, Bool) -> Void)?

    public let profile: ServerProfile
    public let target: FastPathTargetSelection
    public let projects: [FleetProjectItem]
    public let isManagedByTabPool: Bool
    public let isTabBarVisible: Bool
    public let showsCompactNavigationChrome: Bool
    public let isInspectorOpen: Bool
    public let initialScrollState: MacTabScrollState?
    public let onScrollStateChanged: ((MacTabScrollState) -> Void)?
    public let onDraftDidBecomeNonEmpty: (() -> Void)?
    public let shouldKeepStreamOnDisappear: () -> Bool
    public let externalCopyTranscriptToken: Int
    public let externalExportTranscriptToken: Int
    public let externalSummarizeToken: Int
    public let onOpenFullWebView: (String) -> Void
    public let onOpenDiffViewer: ((DiffViewerOpenRequest) -> Void)?
    public let onOpenFileBrowser: ((FileBrowserOpenRequest) -> Void)?
    public let onOpenBrowser: ((NativeBrowserOpenRequest) -> Void)?
    public let onOpenParentChat: ((String) -> Void)?
    public let onRequestStopSession: (() -> Void)?
    public let onSessionStopped: (() -> Void)?
    public let onToggleInspector: (() -> Void)?
    public let onOpenInspectorInfo: (() -> Void)?
    public let onOpenChangedFileInInspector: ((NativeTurnChangedFileEntry) -> Void)?
    public let onOpenArtifacts: (() -> Void)?
    public let onRequestNewSession: ((String?, String?) -> Void)?
    public let onSessionResumed: ((String, FastPathTargetSelection, String, [String]) -> Void)?
    public let onOpenVoiceMode: () -> Void
    public let onOpenMeetingRecorder: ((String?) -> Void)?
    public let onShareRouteQR: ((RouteHandoffQRPayload, String, HostColorBadgeInfo?) -> Void)?
    public let onToast: (NativeToastPayload) -> Void
    public let onApprovalResolved: ((String) -> Void)?
    public let onTurnCompleted: (() -> Void)?

    @Environment(\.horizontalSizeClass) private var horizontalSizeClass

    @State private var selectedPhotoItems: [PhotosPickerItem] = []
    @State private var showingPhotoPicker = false
    @State private var showingCameraPicker = false
    @State private var showingDocumentScanner = false
    @State private var showingLiveTextScanner = false
    @State private var showingLocalSummarySheet = false
    @State private var showingHeaderApprovalPopover = false
    @State private var confirmingStopSession = false
    @State private var memoryWipeSequence: UInt64 = 0
    @State private var authLogoutSequence: UInt64 = 0
    @State private var fileAttachmentTask: Task<Void, Never>?

    private let cookieProvider: SessionCookieProvider = ZeroLoadSessionCookieProvider()

    public init(
        chatStore: NativeChatStore,
        usageStore: NativeUsageStore,
        appLock: AppLockManager,
        scrollMemory: NativeChatScrollMemory,
        profile: ServerProfile,
        target: FastPathTargetSelection,
        projects: [FleetProjectItem] = [],
        isManagedByTabPool: Bool = false,
        isTabBarVisible: Bool = false,
        showsCompactNavigationChrome: Bool = false,
        isInspectorOpen: Bool = false,
        initialScrollState: MacTabScrollState? = nil,
        onScrollStateChanged: ((MacTabScrollState) -> Void)? = nil,
        onDraftDidBecomeNonEmpty: (() -> Void)? = nil,
        shouldKeepStreamOnDisappear: @escaping () -> Bool,
        externalCopyTranscriptToken: Int = 0,
        externalExportTranscriptToken: Int = 0,
        externalSummarizeToken: Int = 0,
        onOpenFullWebView: @escaping (String) -> Void,
        onOpenDiffViewer: ((DiffViewerOpenRequest) -> Void)? = nil,
        onOpenFileBrowser: ((FileBrowserOpenRequest) -> Void)? = nil,
        onOpenBrowser: ((NativeBrowserOpenRequest) -> Void)? = nil,
        onOpenParentChat: ((String) -> Void)? = nil,
        onRequestStopSession: (() -> Void)? = nil,
        onSessionStopped: (() -> Void)? = nil,
        onToggleInspector: (() -> Void)? = nil,
        onOpenInspectorInfo: (() -> Void)? = nil,
        onOpenChangedFileInInspector: ((NativeTurnChangedFileEntry) -> Void)? = nil,
        onOpenArtifacts: (() -> Void)? = nil,
        onRequestNewSession: ((String?, String?) -> Void)? = nil,
        onSessionResumed: ((String, FastPathTargetSelection, String, [String]) -> Void)? = nil,
        onOpenVoiceMode: @escaping () -> Void,
        onOpenMeetingRecorder: ((String?) -> Void)? = nil,
        onShareRouteQR: ((RouteHandoffQRPayload, String, HostColorBadgeInfo?) -> Void)? = nil,
        onToast: @escaping (NativeToastPayload) -> Void,
        onApprovalResolved: ((String) -> Void)? = nil,
        onTurnCompleted: (() -> Void)? = nil
    ) {
        self.chatStore = chatStore
        self.usageStore = usageStore
        self.appLock = appLock
        self.scrollMemory = scrollMemory
        _speechRecognizer = StateObject(wrappedValue: OnDeviceSpeechRecognizer())
        self.approvalHapticHandler = nil
        self.profile = profile
        self.target = target
        self.projects = projects
        self.isManagedByTabPool = isManagedByTabPool
        self.isTabBarVisible = isTabBarVisible
        self.showsCompactNavigationChrome = showsCompactNavigationChrome
        self.isInspectorOpen = isInspectorOpen
        self.initialScrollState = initialScrollState
        self.onScrollStateChanged = onScrollStateChanged
        self.onDraftDidBecomeNonEmpty = onDraftDidBecomeNonEmpty
        self.shouldKeepStreamOnDisappear = shouldKeepStreamOnDisappear
        self.externalCopyTranscriptToken = externalCopyTranscriptToken
        self.externalExportTranscriptToken = externalExportTranscriptToken
        self.externalSummarizeToken = externalSummarizeToken
        self.onOpenFullWebView = onOpenFullWebView
        self.onOpenDiffViewer = onOpenDiffViewer
        self.onOpenFileBrowser = onOpenFileBrowser
        self.onOpenBrowser = onOpenBrowser
        self.onOpenParentChat = onOpenParentChat
        self.onRequestStopSession = onRequestStopSession
        self.onSessionStopped = onSessionStopped
        self.onToggleInspector = onToggleInspector
        self.onOpenInspectorInfo = onOpenInspectorInfo
        self.onOpenChangedFileInInspector = onOpenChangedFileInInspector
        self.onOpenArtifacts = onOpenArtifacts
        self.onRequestNewSession = onRequestNewSession
        self.onSessionResumed = onSessionResumed
        self.onOpenVoiceMode = onOpenVoiceMode
        self.onOpenMeetingRecorder = onOpenMeetingRecorder
        self.onShareRouteQR = onShareRouteQR
        self.onToast = onToast
        self.onApprovalResolved = onApprovalResolved
        self.onTurnCompleted = onTurnCompleted
    }

    #if DEBUG
    init(
        chatStore: NativeChatStore,
        usageStore: NativeUsageStore,
        appLock: AppLockManager,
        scrollMemory: NativeChatScrollMemory,
        speechRecognizer: OnDeviceSpeechRecognizer,
        approvalHapticHandler: (@MainActor (NativeHapticStyle, Bool) -> Void)? = nil,
        profile: ServerProfile,
        target: FastPathTargetSelection,
        projects: [FleetProjectItem] = [],
        isManagedByTabPool: Bool = false,
        isTabBarVisible: Bool = false,
        showsCompactNavigationChrome: Bool = false,
        isInspectorOpen: Bool = false,
        initialScrollState: MacTabScrollState? = nil,
        onScrollStateChanged: ((MacTabScrollState) -> Void)? = nil,
        onDraftDidBecomeNonEmpty: (() -> Void)? = nil,
        shouldKeepStreamOnDisappear: @escaping () -> Bool,
        externalCopyTranscriptToken: Int = 0,
        externalExportTranscriptToken: Int = 0,
        externalSummarizeToken: Int = 0,
        onOpenFullWebView: @escaping (String) -> Void,
        onOpenDiffViewer: ((DiffViewerOpenRequest) -> Void)? = nil,
        onOpenFileBrowser: ((FileBrowserOpenRequest) -> Void)? = nil,
        onOpenBrowser: ((NativeBrowserOpenRequest) -> Void)? = nil,
        onOpenParentChat: ((String) -> Void)? = nil,
        onRequestStopSession: (() -> Void)? = nil,
        onSessionStopped: (() -> Void)? = nil,
        onToggleInspector: (() -> Void)? = nil,
        onOpenInspectorInfo: (() -> Void)? = nil,
        onOpenChangedFileInInspector: ((NativeTurnChangedFileEntry) -> Void)? = nil,
        onOpenArtifacts: (() -> Void)? = nil,
        onRequestNewSession: ((String?, String?) -> Void)? = nil,
        onSessionResumed: ((String, FastPathTargetSelection, String, [String]) -> Void)? = nil,
        onOpenVoiceMode: @escaping () -> Void,
        onOpenMeetingRecorder: ((String?) -> Void)? = nil,
        onShareRouteQR: ((RouteHandoffQRPayload, String, HostColorBadgeInfo?) -> Void)? = nil,
        onToast: @escaping (NativeToastPayload) -> Void,
        onApprovalResolved: ((String) -> Void)? = nil,
        onTurnCompleted: (() -> Void)? = nil
    ) {
        self.chatStore = chatStore
        self.usageStore = usageStore
        self.appLock = appLock
        self.scrollMemory = scrollMemory
        _speechRecognizer = StateObject(wrappedValue: speechRecognizer)
        self.approvalHapticHandler = approvalHapticHandler
        self.profile = profile
        self.target = target
        self.projects = projects
        self.isManagedByTabPool = isManagedByTabPool
        self.isTabBarVisible = isTabBarVisible
        self.showsCompactNavigationChrome = showsCompactNavigationChrome
        self.isInspectorOpen = isInspectorOpen
        self.initialScrollState = initialScrollState
        self.onScrollStateChanged = onScrollStateChanged
        self.onDraftDidBecomeNonEmpty = onDraftDidBecomeNonEmpty
        self.shouldKeepStreamOnDisappear = shouldKeepStreamOnDisappear
        self.externalCopyTranscriptToken = externalCopyTranscriptToken
        self.externalExportTranscriptToken = externalExportTranscriptToken
        self.externalSummarizeToken = externalSummarizeToken
        self.onOpenFullWebView = onOpenFullWebView
        self.onOpenDiffViewer = onOpenDiffViewer
        self.onOpenFileBrowser = onOpenFileBrowser
        self.onOpenBrowser = onOpenBrowser
        self.onOpenParentChat = onOpenParentChat
        self.onRequestStopSession = onRequestStopSession
        self.onSessionStopped = onSessionStopped
        self.onToggleInspector = onToggleInspector
        self.onOpenInspectorInfo = onOpenInspectorInfo
        self.onOpenChangedFileInInspector = onOpenChangedFileInInspector
        self.onOpenArtifacts = onOpenArtifacts
        self.onRequestNewSession = onRequestNewSession
        self.onSessionResumed = onSessionResumed
        self.onOpenVoiceMode = onOpenVoiceMode
        self.onOpenMeetingRecorder = onOpenMeetingRecorder
        self.onShareRouteQR = onShareRouteQR
        self.onToast = onToast
        self.onApprovalResolved = onApprovalResolved
        self.onTurnCompleted = onTurnCompleted
    }
    #endif

    // MARK: - Compact Chrome Derived State

    private var toolbarSurface: MacToolbarSurfaceKind {
        switch target {
        case .codingSession: return .codingSession
        case .plannerChat: return .plannerChat
        case .conversation: return .conversation
        case .terminalSession: return .terminal
        case .notesVault: return .notes
        case .docWorkspace: return .docWorkspace
        }
    }

    private var resolvedToolbarTitle: MacToolbarTitlePresentation {
        MacToolbarModel.resolveTitle(
            isLocked: appLock.isLocked,
            hasActiveProfile: true,
            profileName: profile.name,
            profileHost: profile.origin?.host ?? profile.urlString,
            selectedHostLabel: nil,
            isHub: profile.kind == .hub,
            isShowingNativeFastPath: true,
            isShowingMissionControl: false,
            selectedTarget: target,
            sessionMetadata: chatStore.sessionMetadata,
            plannerMetadata: chatStore.plannerMetadata,
            attachedDocWorkspace: chatStore.attachedDocWorkspace,
            projects: projects
        )
    }

    private var resolvedColorBadge: HostColorBadgeInfo? {
        HostColorTagResolver.resolveBadge(for: profile, hostID: target.hostID)
    }

    private var currentAgentModeLabel: String? {
        guard let effectiveID = chatStore.effectiveModeID else { return nil }
        return chatStore.availableModes.first(where: { $0.id == effectiveID })?.name ?? effectiveID
    }

    private var headerApprovalMode: MacComposerApprovalModePresentation? {
        MacToolbarModel.resolveComposerApprovalMode(
            isLocked: appLock.isLocked,
            target: target,
            sessionMetadata: chatStore.sessionMetadata,
            effectiveModeID: chatStore.effectiveModeID,
            currentModeLabel: chatStore.currentModeInfo?.name ?? chatStore.effectiveModeID,
            plannerMetadata: chatStore.plannerMetadata,
            attachedDocWorkspace: chatStore.attachedDocWorkspace,
            sessionIsLive: chatStore.sessionIsLive,
            connectionState: chatStore.connectionBadgeState,
            availableModes: chatStore.availableModes
        )
    }

    private var compactAttentionItems: [MacToolbarAttentionItem] {
        guard showsCompactNavigationChrome, !appLock.isLocked else { return [] }
        return MacToolbarModel.buildAttentionItems(
            isLocked: appLock.isLocked,
            surface: toolbarSurface,
            selectedTarget: target,
            sessionMetadata: chatStore.sessionMetadata,
            effectiveModeID: chatStore.effectiveModeID,
            currentModeLabel: currentAgentModeLabel,
            plannerMetadata: chatStore.plannerMetadata,
            attachedDocWorkspace: chatStore.attachedDocWorkspace,
            hasActiveWebVoiceLease: audioSession.hasActiveWebVoiceLease,
            activeMicOwner: audioSession.activeMicOwner,
            isMeetingRecording: meetingRecorder.isRecording,
            isMeetingRecordingPaused: meetingRecorder.isPaused,
            meetingElapsedText: meetingRecorder.formattedElapsedTotal
        )
    }

    private var standingNoticesForPopover: [NativeDisclosureItem] {
        guard !appLock.isLocked else { return [] }
        switch target {
        case .codingSession(let sessionID, _, _, let fallbackAgent, _, _, let fallbackSkip):
            let matchingMeta = (chatStore.sessionMetadata?.id == sessionID) ? chatStore.sessionMetadata : nil
            return NativeDisclosureBuilder.buildCodingSessionDisclosures(
                session: matchingMeta,
                currentModeID: matchingMeta != nil ? chatStore.effectiveModeID : nil,
                currentModeLabel: matchingMeta != nil ? currentAgentModeLabel : nil,
                fallbackSkipPermissions: fallbackSkip,
                fallbackAgentDisplayName: fallbackAgent
            )
        case .plannerChat(let chatID, _, _, _, let fallbackSkip):
            let matchingMeta = (chatStore.plannerMetadata?.id == chatID) ? chatStore.plannerMetadata : nil
            return NativeDisclosureBuilder.buildPlannerChatDisclosures(
                chat: matchingMeta,
                attachedDocWorkspace: matchingMeta != nil ? chatStore.attachedDocWorkspace : nil,
                fallbackSkipToolApprovals: fallbackSkip
            )
        case .conversation, .terminalSession, .notesVault, .docWorkspace:
            return []
        }
    }

    private var fileBrowserRequestForTarget: FileBrowserOpenRequest? {
        switch target {
        case .codingSession(let sid, let hid, let title, _, let cwd, _, _):
            guard NativeChromeValidator.isValidOpaqueID(sid) else { return nil }
            let resolvedCwd = (chatStore.sessionMetadata?.id == sid && !chatStore.sessionMetadata!.cwd.isEmpty)
                ? chatStore.sessionMetadata!.cwd
                : cwd
            return FileBrowserOpenRequest(
                source: .session(
                    sessionID: sid,
                    hostID: hid,
                    title: title,
                    cwd: resolvedCwd,
                    transport: .structured
                )
            )
        case .conversation(_, let hid, let title, _, let cwd):
            guard let cwd, !cwd.isEmpty else { return nil }
            return FileBrowserOpenRequest(
                source: .workspace(
                    cwd: cwd,
                    hostID: hid,
                    name: title,
                    askAgentSessionID: nil,
                    askAgentTransport: nil
                )
            )
        case .plannerChat, .notesVault, .docWorkspace, .terminalSession:
            return nil
        }
    }

    private var artifactsRequestForTarget: DiffViewerOpenRequest? {
        guard let base = target.diffViewerRequest else { return nil }
        switch target {
        case .codingSession:
            guard chatStore.artifactsSupported || chatStore.artifactsTotalCount > 0 || base.kind == .session else {
                return nil
            }
            return DiffViewerOpenRequest(
                sessionId: base.sessionId,
                hostId: base.hostId,
                initialPath: base.initialPath,
                kind: base.kind,
                initialTab: .artifacts,
                transport: base.transport
            )
        case .plannerChat:
            return DiffViewerOpenRequest(
                sessionId: base.sessionId,
                hostId: base.hostId,
                initialPath: base.initialPath,
                kind: .plannerChat,
                initialTab: .artifacts,
                transport: base.transport
            )
        case .conversation, .terminalSession, .notesVault, .docWorkspace:
            return nil
        }
    }

    private var canStopActiveCodingSession: Bool {
        guard case .codingSession(let sid, _, _, _, _, let fallbackLive, _) = target else {
            return false
        }
        if let meta = chatStore.sessionMetadata, meta.id == sid {
            return chatStore.sessionIsLive || meta.resuming
        }
        return fallbackLive
    }

    private var resolvedStopHandler: (() -> Void)? {
        guard canStopActiveCodingSession else { return nil }
        if let onRequestStopSession {
            return onRequestStopSession
        }
        return {
            confirmingStopSession = true
        }
    }

    /// Per-tool "Summarize Error Log On Device" callback (PA-397 / PA-449).
    /// Supplied strictly for compact iPhone / compact iPad hosts when Apple Intelligence
    /// summaries are enabled and unlocked, leaving wide iPad and macOS unchanged (`nil`).
    private var resolvedToolOutputSummarizer: ((NativeChatToolCallItem, String) -> Void)? {
        guard showsCompactNavigationChrome,
              summaryManager.shouldShowAction(isLocked: appLock.isLocked) else {
            return nil
        }
        return { tool, output in
            triggerToolOutputSummary(tool: tool, output: output)
        }
    }

    // MARK: - Body

    public var body: some View {
        let baseContent = VStack(spacing: 0) {
            if showsCompactNavigationChrome && !compactAttentionItems.isEmpty && !appLock.isLocked {
                compactStandingNoticeStrip
            }

            MacNativeChatView(
                chatStore: chatStore,
                usageStore: usageStore,
                dictation: dictationBridge,
                profile: profile,
                target: target,
                isLocked: appLock.isLocked,
                memoryWipeSequence: memoryWipeSequence,
                authLogoutSequence: authLogoutSequence,
                cookieProvider: cookieProvider,
                isManagedByTabPool: isManagedByTabPool,
                preservesStagedAttachmentsInMemory: isManagedByTabPool,
                isTabBarVisible: isTabBarVisible,
                hidesComposerApprovalControl: showsCompactNavigationChrome,
                shouldKeepStreamOnDisappear: shouldKeepStreamOnDisappear,
                initialScrollState: initialScrollState ?? scrollMemory.tabScrollState(for: target.id),
                onScrollStateChanged: { nextScroll in
                    scrollMemory.save(tabScrollState: nextScroll, for: target.id)
                    onScrollStateChanged?(nextScroll)
                },
                onDraftDidBecomeNonEmpty: onDraftDidBecomeNonEmpty,
                customAttachButton: { isDisabled, remainingSlots in
                    AnyView(attachMenuButton(isDisabled: isDisabled, remainingSlots: remainingSlots))
                },
                onOpenFullWebView: onOpenFullWebView,
                onOpenBrowser: onOpenBrowser,
                onRequestStopSession: resolvedStopHandler,
                onOpenApprovalMode: showsCompactNavigationChrome ? {
                    guard !appLock.isLocked, headerApprovalMode != nil else { return }
                    showingHeaderApprovalPopover = true
                } : nil,
                onOpenInspectorInfo: onOpenInspectorInfo,
                onOpenChangedFileInInspector: onOpenChangedFileInInspector,
                onOpenArtifacts: onOpenArtifacts ?? artifactsRequestForTarget.map { req in
                    { onOpenDiffViewer?(req) }
                },
                onRequestNewSession: onRequestNewSession,
                onSessionResumed: onSessionResumed,
                onSummarizeToolOutput: resolvedToolOutputSummarizer,
                onToast: onToast,
                onApprovalResolved: onApprovalResolved,
                onTurnCompleted: onTurnCompleted
            )
        }
        .chatPlatformSyncCompactWidth()

        applyCompactNavigationChrome(to: baseContent)
            .onAppear {
                bindDictationIfNeeded()
                bindApprovalHaptics()
            }
            .onChange(of: ObjectIdentifier(chatStore)) { _, _ in
                bindApprovalHaptics()
            }
            .onChange(of: target.id) { _, _ in
                speechRecognizer.cancel()
            }
            .onDisappear {
                fileAttachmentTask?.cancel()
                fileAttachmentTask = nil
                speechRecognizer.cancel()
                // Intentionally leave `chatStore.onApprovalHaptic` intact on disappear:
                // it captures `appLock` weakly and checks lock state on every trigger, while
                // clearing it here would race with overlapping `.id(target.id)` transitions
                // (in-place resume / parent-chat switches) and clear the underlying chat's
                // handler when dismissing a Global Search sheet sharing `fallbackChatStore`.
            }
            .onChange(of: appLock.isLocked) { _, locked in
                if locked {
                    cancelAllCaptureSheetsAndWipe(isAppLock: true)
                }
            }
            .onChange(of: chatStore.requiresWebLogin) { _, needsLogin in
                if needsLogin {
                    authLogoutSequence &+= 1
                    cancelAllCaptureSheetsAndWipe(isAppLock: false)
                }
            }
            .onChange(of: profile.id) { _, _ in
                cancelAllCaptureSheetsAndWipe(isAppLock: false)
            }
            .onChange(of: profile.urlString) { _, _ in
                cancelAllCaptureSheetsAndWipe(isAppLock: false)
            }
            .onChange(of: externalCopyTranscriptToken) { _, newValue in
                guard newValue > 0, !appLock.isLocked else { return }
                copyTranscriptAsMarkdown()
            }
            .onChange(of: externalExportTranscriptToken) { _, newValue in
                guard newValue > 0, !appLock.isLocked else { return }
                exportTranscriptAsMarkdown()
            }
            .onChange(of: externalSummarizeToken) { _, newValue in
                guard newValue > 0, !appLock.isLocked else { return }
                triggerConversationSummary()
            }
            .confirmationDialog(
                "Stop session \"\(resolvedToolbarTitle.title)\"?",
                isPresented: Binding(
                    get: { confirmingStopSession && !appLock.isLocked },
                    set: { if !$0 { confirmingStopSession = false } }
                ),
                titleVisibility: .visible
            ) {
                Button("Stop Session", role: .destructive) {
                    confirmingStopSession = false
                    HapticsManager.shared.trigger(.warning, isLocked: appLock.isLocked)
                    Task { @MainActor in
                        let stopped = await chatStore.stopActiveCodingSession(profile: profile)
                        if stopped {
                            onToast(NativeToastPayload(kind: .info, message: "Session stopped"))
                            onSessionStopped?()
                        }
                    }
                }
                Button("Cancel", role: .cancel) {
                    confirmingStopSession = false
                }
            } message: {
                Text("The running process will be terminated. Conversation history stays saved.")
            }
            .photosPicker(
                isPresented: Binding(
                    get: { showingPhotoPicker && !appLock.isLocked },
                    set: { showingPhotoPicker = appLock.isLocked ? false : $0 }
                ),
                selection: $selectedPhotoItems,
                maxSelectionCount: max(1, SharePayloadExtractor.maxAttachments - chatStore.stagedAttachments.count),
                matching: .images
            )
            .onChange(of: selectedPhotoItems) { _, items in
                guard !items.isEmpty, !appLock.isLocked else { return }
                Task { @MainActor in
                    await importPhotoItems(items)
                    selectedPhotoItems = []
                }
            }
            .fullScreenCover(
                isPresented: Binding(
                    get: { showingCameraPicker && !appLock.isLocked },
                    set: { showingCameraPicker = appLock.isLocked ? false : $0 }
                )
            ) {
                IOSChatCameraPicker(
                    onPicked: { image in
                        showingCameraPicker = false
                        attachCameraImage(image)
                    },
                    onCancel: {
                        showingCameraPicker = false
                    }
                )
                .ignoresSafeArea()
            }
            .sheet(
                isPresented: Binding(
                    get: { showingLocalSummarySheet && !appLock.isLocked },
                    set: { showingLocalSummarySheet = appLock.isLocked ? false : $0 }
                )
            ) {
                OnDeviceSummarySheet(
                    manager: summaryManager,
                    appLock: appLock,
                    onDismiss: {
                        showingLocalSummarySheet = false
                    }
                )
                .presentationDetents([.medium, .large])
                .presentationDragIndicator(.visible)
            }
            #if canImport(VisionKit)
            .fullScreenCover(
                isPresented: Binding(
                    get: { showingDocumentScanner && !appLock.isLocked },
                    set: { showingDocumentScanner = appLock.isLocked ? false : $0 }
                )
            ) {
                DocumentScannerView(
                    request: DocumentScanRequest(
                        requestId: "ios_chat_\(UUID().uuidString.prefix(8))",
                        outputFormat: .pdf,
                        maxPages: 12
                    ),
                    onComplete: { result in
                        showingDocumentScanner = false
                        attachDocumentScan(result)
                    }
                )
                .ignoresSafeArea()
            }
            .fullScreenCover(
                isPresented: Binding(
                    get: { showingLiveTextScanner && !appLock.isLocked },
                    set: { showingLiveTextScanner = appLock.isLocked ? false : $0 }
                )
            ) {
                LiveTextScannerView(
                    request: LiveTextScanRequest(
                        requestId: "ios_chat_lt_\(UUID().uuidString.prefix(8))",
                        mode: .all
                    ),
                    onComplete: { result in
                        showingLiveTextScanner = false
                        if result.status == "done", let scanned = result.text, !scanned.isEmpty {
                            chatStore.appendCapturedText(scanned)
                            HapticsManager.shared.trigger(.success, isLocked: appLock.isLocked)
                        }
                    }
                )
                .ignoresSafeArea()
            }
            #endif
    }

    // MARK: - Compact Navigation Bar & Always-Visible Standing Notice Strip (iPhone / Compact iPad)

    @ViewBuilder
    private func applyCompactNavigationChrome<Content: View>(to content: Content) -> some View {
        if showsCompactNavigationChrome {
            content
                .navigationTitle(appLock.isLocked ? WindowTitleConstants.defaultTitle : resolvedToolbarTitle.title)
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .principal) {
                        compactPrincipalTitleView
                    }

                    ToolbarItemGroup(placement: .topBarTrailing) {
                        if let onToggleInspector {
                            Button {
                                guard AppLockPolicy.allowsWorkspaceInspectorPresentation(isLocked: appLock.isLocked) else { return }
                                HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                                onToggleInspector()
                            } label: {
                                Image(systemName: isInspectorOpen ? "sidebar.right" : "sidebar.trailing")
                                    .foregroundStyle(isInspectorOpen ? Color.accentColor : Color.primary)
                            }
                            .keyboardShortcut("i", modifiers: [.command, .option])
                            .disabled(!AppLockPolicy.allowsWorkspaceInspectorPresentation(isLocked: appLock.isLocked))
                            .accessibilityLabel(isInspectorOpen ? "Hide Inspector" : "Show Inspector and Diff")
                            .accessibilityIdentifier("iosChat.inspectorButton")
                        } else if let diffReq = target.diffViewerRequest, let onOpenDiffViewer {
                            Button {
                                HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                                onOpenDiffViewer(diffReq)
                            } label: {
                                Image(systemName: target.isCodingSession ? "doc.text.magnifyingglass" : "doc.richtext")
                            }
                            .disabled(appLock.isLocked)
                            .accessibilityLabel(target.isCodingSession ? "View Diff" : "View Artifacts")
                            .accessibilityIdentifier("iosChat.diffButton")
                        }

                        compactMoreMenu
                    }
                }
        } else {
            content
        }
    }

    @ViewBuilder
    private var compactPrincipalTitleView: some View {
        if appLock.isLocked {
            Text(WindowTitleConstants.defaultTitle)
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(.primary)
                .lineLimit(1)
        } else {
            VStack(spacing: 1) {
                HStack(spacing: 5) {
                    Text(resolvedToolbarTitle.title)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(.primary)
                        .lineLimit(1)
                        .truncationMode(.tail)
                    if horizontalSizeClass != .compact, let badge = resolvedColorBadge {
                        HostColorBadgePill(badge: badge, compact: true)
                            .fixedSize(horizontal: true, vertical: false)
                            .accessibilityIdentifier("iosChat.headerColorBadge")
                    }
                }
                HStack(spacing: 4) {
                    if chatStore.isStreaming {
                        Circle()
                            .fill(Color.accentColor)
                            .frame(width: 6, height: 6)
                            .accessibilityHidden(true)
                    } else if chatStore.isReconnecting {
                        Circle()
                            .fill(Color(.systemOrange))
                            .frame(width: 6, height: 6)
                            .accessibilityHidden(true)
                    } else if chatStore.isConnectedStream {
                        Circle()
                            .fill(Color(.systemGreen))
                            .frame(width: 6, height: 6)
                            .accessibilityHidden(true)
                    }

                    if horizontalSizeClass == .compact, let badge = resolvedColorBadge {
                        Text(badge.label)
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(badge.tag.swiftUIColor())
                            .lineLimit(1)
                            .truncationMode(.tail)
                            .accessibilityElement(children: .ignore)
                            .accessibilityLabel("\(badge.label), \(badge.tag.accessibilityLabel)")
                            .accessibilityIdentifier("iosChat.headerColorBadge")
                    } else {
                        Text(chatStore.isReconnecting ? "Reconnecting…" : (resolvedToolbarTitle.subtitle ?? target.subtitle))
                            .font(.caption2)
                            .foregroundStyle(chatStore.isReconnecting ? Color(.systemOrange) : .secondary)
                            .lineLimit(1)
                            .truncationMode(.tail)
                    }

                    if let approvalMode = headerApprovalMode {
                        Text("·")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                            .accessibilityHidden(true)

                        Button {
                            guard !appLock.isLocked else { return }
                            HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                            showingHeaderApprovalPopover = true
                        } label: {
                            HStack(spacing: 2) {
                                Image(systemName: approvalMode.systemImage)
                                    .font(.system(size: 9, weight: approvalMode.isWarning ? .semibold : .regular))
                                Text(approvalMode.label)
                                    .font(.caption2.weight(approvalMode.isWarning ? .semibold : .medium))
                                    .lineLimit(1)
                            }
                            .foregroundStyle(approvalMode.isWarning ? Color(.systemOrange) : .secondary)
                            .fixedSize(horizontal: approvalMode.isWarning, vertical: false)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .layoutPriority(approvalMode.isWarning ? 2 : 0)
                        .disabled(appLock.isLocked)
                        .accessibilityLabel(approvalMode.accessibilityLabel)
                        .accessibilityValue(approvalMode.accessibilityValue)
                        .accessibilityHint(approvalMode.accessibilityHint)
                        .accessibilityIdentifier("macNativeChat.approvalModeButton")
                        .chatPlatformPopoverOrCompactSheet(
                            isPresented: Binding(
                                get: { showingHeaderApprovalPopover && !appLock.isLocked },
                                set: { showingHeaderApprovalPopover = appLock.isLocked ? false : $0 }
                            ),
                            isCompactWidth: horizontalSizeClass == .compact,
                            arrowEdge: .top
                        ) {
                            MacComposerApprovalModePopover(
                                presentation: approvalMode,
                                availableModes: chatStore.availableModes,
                                isCompactSheet: horizontalSizeClass == .compact,
                                onDismiss: {
                                    showingHeaderApprovalPopover = false
                                },
                                onPickAgentMode: approvalMode.supportsModeSelection ? { modeID in
                                    showingHeaderApprovalPopover = false
                                    Task { @MainActor in
                                        await chatStore.setAgentMode(modeID, profile: profile)
                                    }
                                } : nil,
                                onOpenInspectorInfo: onOpenInspectorInfo.map { openInfo in
                                    {
                                        showingHeaderApprovalPopover = false
                                        openInfo()
                                    }
                                }
                            )
                        }
                    }
                }
            }
            .accessibilityElement(children: headerApprovalMode == nil ? .combine : .contain)
            .accessibilityIdentifier("iosChat.navigationTitle")
        }
    }

    private var compactStandingNoticeStrip: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(compactAttentionItems) { item in
                    MacToolbarAttentionButton(
                        item: item,
                        standingNotices: standingNoticesForPopover,
                        isDisabled: appLock.isLocked,
                        onActivateAudio: {
                            HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                            switch item.kind {
                            case .meetingRecording, .meetingRecordingPaused:
                                onOpenMeetingRecorder?(target.hostID)
                            case .liveVoiceMic:
                                onOpenVoiceMode()
                            case .autoApprove, .editsAutoApproved, .desktopControl, .providerNotice:
                                break
                            }
                        },
                        onOpenInspectorInfo: {
                            onOpenInspectorInfo?()
                        }
                    )
                }
            }
            .padding(.horizontal, 12)
        }
        .background(ChatPlatformColors.textBackground)
        .overlay(alignment: .bottom) {
            Rectangle()
                .fill(ChatPlatformColors.separator.opacity(0.45))
                .frame(height: 0.5)
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("iosChat.standingNoticeBar")
    }

    private var compactMoreMenu: some View {
        Menu {
            Section {
                if let onOpenInspectorInfo {
                    Button {
                        HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                        onOpenInspectorInfo()
                    } label: {
                        Label("Session Info", systemImage: "info.circle")
                    }
                }

                if let diffReq = target.diffViewerRequest,
                   diffReq.kind == .session,
                   let onOpenDiffViewer {
                    Button {
                        HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                        onOpenDiffViewer(diffReq)
                    } label: {
                        Label("View Diff", systemImage: "doc.text.magnifyingglass")
                    }
                }

                if let fileReq = fileBrowserRequestForTarget,
                   let onOpenFileBrowser {
                    Button {
                        HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                        onOpenFileBrowser(fileReq)
                    } label: {
                        Label("Browse Files", systemImage: "folder")
                    }
                }

                if let artifactsReq = artifactsRequestForTarget {
                    let count = chatStore.primaryArtifactCount > 0
                        ? chatStore.primaryArtifactCount
                        : chatStore.artifactsTotalCount
                    let title = count > 0 ? "Artifacts (\(count))" : "Artifacts"
                    if let onOpenArtifacts {
                        Button {
                            HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                            onOpenArtifacts()
                        } label: {
                            Label(title, systemImage: "doc.richtext")
                        }
                    } else if let onOpenDiffViewer {
                        Button {
                            HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                            onOpenDiffViewer(artifactsReq)
                        } label: {
                            Label(title, systemImage: "doc.richtext")
                        }
                    }
                }

                if let browser = chatStore.sharedBrowser, let onOpenBrowser {
                    Button {
                        HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                        onOpenBrowser(browser.openRequest(
                            hostID: target.hostID,
                            hostLabel: resolvedColorBadge?.label
                        ))
                    } label: {
                        Label("Shared Browser", systemImage: "globe")
                    }
                }

                if target.isPlannerChat,
                   let parentID = chatStore.plannerMetadata?.parentChatId,
                   !parentID.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                   let onOpenParentChat {
                    Button {
                        HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                        onOpenParentChat(parentID)
                    } label: {
                        Label("Open Parent Chat", systemImage: "arrow.uturn.up")
                    }
                }
            }

            Section {
                Button {
                    copyTranscriptAsMarkdown()
                } label: {
                    Label("Copy Conversation as Markdown", systemImage: "doc.on.doc")
                }
                .disabled(chatStore.timeline.isEmpty || appLock.isLocked)

                Button {
                    exportTranscriptAsMarkdown()
                } label: {
                    Label("Export Conversation as Markdown…", systemImage: "square.and.arrow.up")
                }
                .disabled(chatStore.timeline.isEmpty || appLock.isLocked)

                if summaryManager.shouldShowAction(isLocked: appLock.isLocked) {
                    Button {
                        triggerConversationSummary()
                    } label: {
                        Label("Summarize Conversation", systemImage: "sparkles")
                    }
                    .disabled(chatStore.timeline.isEmpty || appLock.isLocked)
                }

                if let onShareRouteQR,
                   case .success(let qrPayload) = RouteHandoffQRBuilder.build(
                       profile: profile,
                       hashRoute: target.fullWebHashRoute
                   ) {
                    Button {
                        guard AppLockPolicy.allowsRouteHandoffQR(isLocked: appLock.isLocked) else { return }
                        HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                        onShareRouteQR(qrPayload, profile.name, resolvedColorBadge)
                    } label: {
                        Label("Share View as QR", systemImage: "qrcode")
                    }
                    .disabled(!AppLockPolicy.allowsRouteHandoffQR(isLocked: appLock.isLocked))
                }
            }

            Section {
                Button {
                    HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                    onOpenFullWebView(target.fullWebHashRoute)
                } label: {
                    Label("Open Full Web", systemImage: "safari")
                }

                if let stopAction = resolvedStopHandler {
                    Button(role: .destructive) {
                        HapticsManager.shared.trigger(.warning, isLocked: appLock.isLocked)
                        stopAction()
                    } label: {
                        Label("Stop Session…", systemImage: "stop.circle")
                    }
                }
            }
        } label: {
            Image(systemName: "ellipsis.circle")
        }
        .disabled(appLock.isLocked)
        .accessibilityLabel("More actions")
        .accessibilityIdentifier("iosChat.moreMenuButton")
    }

    // MARK: - Touch-Sized "+" Attach Menu (Photos, Camera, Files, Scan, Live Text, Voice)

    private func attachMenuButton(isDisabled: Bool, remainingSlots: Int) -> some View {
        Menu {
            Button {
                HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                showingPhotoPicker = true
            } label: {
                Label("Photo Library", systemImage: "photo.on.rectangle")
            }

            if UIImagePickerController.isSourceTypeAvailable(.camera) {
                Button {
                    HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                    showingCameraPicker = true
                } label: {
                    Label("Take Photo", systemImage: "camera")
                }
            }

            Button {
                HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                presentFilePicker(remainingSlots: remainingSlots)
            } label: {
                Label("Choose Files…", systemImage: "doc")
            }

            if DocumentScannerPresenter.isSupportedOnCurrentDevice {
                Button {
                    HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                    showingDocumentScanner = true
                } label: {
                    Label("Scan Document", systemImage: "doc.viewfinder")
                }
            }

            if LiveTextScannerPresenter.isSupportedOnCurrentDevice {
                Button {
                    HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                    showingLiveTextScanner = true
                } label: {
                    Label("Live Text OCR", systemImage: "text.viewfinder")
                }
            }

            Divider()

            Button {
                HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                onOpenVoiceMode()
            } label: {
                Label("Full-Screen Voice Mode", systemImage: "waveform.circle")
            }
        } label: {
            Image(systemName: "plus")
                .font(.title3.weight(.medium))
                .foregroundStyle(isDisabled ? ChatPlatformColors.tertiaryLabel : Color.secondary)
                .frame(width: 44, height: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .pocketPointerEffect(.highlight, in: Circle())
        .disabled(isDisabled)
        .accessibilityLabel("Attach photos, files, scan document, Live Text OCR, or Voice Mode")
        .accessibilityIdentifier("macNativeChat.attachButton")
    }

    // MARK: - Dictation Binding

    private func bindDictationIfNeeded() {
        guard dictationCancellables.isEmpty else { return }
        speechRecognizer.$transcript
            .dropFirst()
            .sink { [weak dictationBridge, weak speechRecognizer] text in
                guard speechRecognizer?.isListening == true else { return }
                dictationBridge?.onTranscriptUpdate?(text)
            }
            .store(in: &dictationCancellables)
        dictationBridge.configure(
            isSupported: OnDeviceSpeechRecognizer.isFrameworkSupported,
            start: { [weak speechRecognizer, weak appLock] allowCloud in
                let locked = appLock?.isLocked ?? true
                guard !locked else { return }
                HapticsManager.shared.trigger(.selection, isLocked: locked)
                await speechRecognizer?.start(isLocked: locked, allowCloudFallback: allowCloud)
            },
            stop: { [weak speechRecognizer] in
                speechRecognizer?.stop()
            },
            cancel: { [weak speechRecognizer] in
                speechRecognizer?.cancel()
            },
            dismissCloudDisclosure: { [weak speechRecognizer] in
                speechRecognizer?.dismissCloudDisclosure()
            }
        )
        speechRecognizer.$isListening
            .sink { [weak dictationBridge] value in
                dictationBridge?.isListening = value
            }
            .store(in: &dictationCancellables)
        speechRecognizer.$cloudDisclosureMessage
            .sink { [weak dictationBridge] value in
                dictationBridge?.cloudDisclosureMessage = value
            }
            .store(in: &dictationCancellables)
        speechRecognizer.$errorMessage
            .sink { [weak dictationBridge] value in
                dictationBridge?.errorMessage = value
            }
            .store(in: &dictationCancellables)
    }

    private func bindApprovalHaptics() {
        let handler = approvalHapticHandler
        chatStore.onApprovalHaptic = { [weak appLock] style in
            let locked = appLock?.isLocked ?? true
            guard !locked else { return }
            if let handler {
                handler(style, locked)
            } else {
                HapticsManager.shared.trigger(style, isLocked: locked)
            }
        }
    }

    // MARK: - Toolbar Actions (Copy/Export Markdown & On-Device Summary)

    private func copyTranscriptAsMarkdown() {
        guard !appLock.isLocked else { return }
        let markdown = NativeChatTranscriptExporter.toMarkdown(
            title: target.displayTitle,
            timeline: chatStore.timeline,
            compactionSummaries: chatStore.compactionDetailsByID,
            commandOutputIDs: chatStore.commandOutputIDs,
            pageDeltaIDs: Set(chatStore.pageDeltasByID.keys)
        )
        guard !markdown.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            onToast(NativeToastPayload(kind: .info, message: "Nothing to copy yet."))
            return
        }
        if ChatPlatformClipboard.copy(markdown) {
            HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
            onToast(NativeToastPayload(kind: .clipboard, message: "Copied conversation as Markdown"))
        }
    }

    private func exportTranscriptAsMarkdown() {
        guard !appLock.isLocked else { return }
        let markdown = NativeChatTranscriptExporter.toMarkdown(
            title: target.displayTitle,
            timeline: chatStore.timeline,
            compactionSummaries: chatStore.compactionDetailsByID,
            commandOutputIDs: chatStore.commandOutputIDs,
            pageDeltaIDs: Set(chatStore.pageDeltasByID.keys)
        )
        guard !markdown.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            onToast(NativeToastPayload(kind: .info, message: "Nothing to export yet."))
            return
        }
        let suggested = FilenameSanitizer.sanitize(
            NativeChatTranscriptExporter.suggestedFilename(
                title: target.displayTitle,
                customArg: nil
            )
        )
        ChatPlatformFilePanels.presentSaveMarkdown(
            suggestedFilename: suggested,
            markdown: markdown,
            isLockedProvider: { appLock.isLocked },
            onResult: { result in
                switch result {
                case .success(let filename):
                    onToast(NativeToastPayload(kind: .success, message: "Exported \(filename)"))
                case .failure(let error):
                    onToast(NativeToastPayload(kind: .info, message: "Export failed: \(error.localizedDescription)"))
                }
            }
        )
    }

    private func triggerConversationSummary() {
        guard summaryManager.shouldShowAction(isLocked: appLock.isLocked) else { return }
        let markdown = NativeChatTranscriptExporter.toMarkdown(
            title: target.displayTitle,
            timeline: chatStore.timeline,
            compactionSummaries: chatStore.compactionDetailsByID,
            commandOutputIDs: chatStore.commandOutputIDs,
            pageDeltaIDs: Set(chatStore.pageDeltasByID.keys)
        )
        guard !markdown.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            onToast(NativeToastPayload(kind: .info, message: "Nothing to summarize yet."))
            return
        }
        guard summaryManager.summarize(
            rawText: markdown,
            kind: .conversation,
            sourceTitle: target.displayTitle,
            isLocked: appLock.isLocked
        ) else {
            return
        }
        showingLocalSummarySheet = true
    }

    private func triggerToolOutputSummary(tool: NativeChatToolCallItem, output: String) {
        guard summaryManager.shouldShowAction(isLocked: appLock.isLocked),
              OnDeviceSummaryPolicy.isToolOutputEligibleForSummary(
                  status: tool.status,
                  outputPreview: output
              ) else {
            return
        }
        guard summaryManager.summarize(
            rawText: output,
            kind: .terminalErrorLog,
            sourceTitle: "\(tool.name) output",
            isLocked: appLock.isLocked
        ) else {
            if let err = summaryManager.errorMessage {
                onToast(NativeToastPayload(kind: .info, message: err))
            }
            return
        }
        HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
        showingLocalSummarySheet = true
    }

    // MARK: - Media & File Attachment Helpers (Strictly In Memory)

    private func cancelAllCaptureSheetsAndWipe(isAppLock: Bool) {
        fileAttachmentTask?.cancel()
        fileAttachmentTask = nil
        if isAppLock {
            speechRecognizer.handleAppLock()
        } else {
            speechRecognizer.cancel()
        }
        summaryManager.clearAll()
        showingPhotoPicker = false
        showingCameraPicker = false
        showingDocumentScanner = false
        showingLiveTextScanner = false
        showingLocalSummarySheet = false
        showingHeaderApprovalPopover = false
        confirmingStopSession = false
        selectedPhotoItems = []
        ChatPlatformFilePanels.wipeAllTemporaryFiles()
        memoryWipeSequence &+= 1
    }

    private func presentFilePicker(remainingSlots: Int) {
        guard !appLock.isLocked, remainingSlots > 0 else { return }
        ChatPlatformFilePanels.presentOpenFiles(
            remaining: remainingSlots,
            isLockedProvider: { appLock.isLocked },
            onPicked: { urls in
                guard !urls.isEmpty else { return }
                guard !appLock.isLocked else {
                    ChatPlatformFilePanels.deleteTemporaryPickedCopies(urls)
                    return
                }
                let selected = Array(urls.prefix(remainingSlots))
                let overflow = Array(urls.dropFirst(remainingSlots))
                if !overflow.isEmpty {
                    ChatPlatformFilePanels.deleteTemporaryPickedCopies(overflow)
                }
                let truncatedCount = overflow.count
                fileAttachmentTask?.cancel()
                fileAttachmentTask = Task { @MainActor in
                    defer { fileAttachmentTask = nil }
                    let loaded = await Task.detached(priority: .userInitiated) {
                        selected.map { Self.readFileAttachment(url: $0) }
                    }.value
                    guard !Task.isCancelled, !appLock.isLocked else { return }
                    var firstWarning: String?
                    for result in loaded {
                        switch result {
                        case .success(let attachment):
                            chatStore.addAttachment(attachment)
                        case .failure(let error):
                            if firstWarning == nil {
                                firstWarning = error.localizedDescription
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
        )
    }

    nonisolated static func readFileAttachment(url: URL) -> Result<NativeChatComposerAttachment, Error> {
        let accessed = url.startAccessingSecurityScopedResource()
        defer {
            if accessed { url.stopAccessingSecurityScopedResource() }
            // Delete the `asCopy: true` sandbox temporary copy immediately after reading
            // bytes into RAM — on both success and failure — so attachments stay memory-only.
            ChatPlatformFilePanels.cleanupTemporaryPickedFile(at: url)
        }
        do {
            let values = try url.resourceValues(forKeys: [.fileSizeKey, .isRegularFileKey, .contentTypeKey])
            if let isRegular = values.isRegularFile, !isRegular {
                return .failure(NSError(
                    domain: "IOSSharedChatHost",
                    code: 1,
                    userInfo: [NSLocalizedDescriptionKey: "\(url.lastPathComponent) is not a regular file."]
                ))
            }
            if let fileSize = values.fileSize, fileSize > SharePayloadExtractor.maxAttachmentBytes {
                let limitMB = SharePayloadExtractor.maxAttachmentBytes / (1024 * 1024)
                return .failure(NSError(
                    domain: "IOSSharedChatHost",
                    code: 2,
                    userInfo: [NSLocalizedDescriptionKey: "\(url.lastPathComponent) exceeds the \(limitMB) MB attachment limit."]
                ))
            }
            let data = try Data(contentsOf: url)
            guard !data.isEmpty else {
                return .failure(NSError(
                    domain: "IOSSharedChatHost",
                    code: 3,
                    userInfo: [NSLocalizedDescriptionKey: "\(url.lastPathComponent) is empty."]
                ))
            }
            guard data.count <= SharePayloadExtractor.maxAttachmentBytes else {
                let limitMB = SharePayloadExtractor.maxAttachmentBytes / (1024 * 1024)
                return .failure(NSError(
                    domain: "IOSSharedChatHost",
                    code: 2,
                    userInfo: [NSLocalizedDescriptionKey: "\(url.lastPathComponent) exceeds the \(limitMB) MB attachment limit."]
                ))
            }
            let mime = values.contentType?.preferredMIMEType ?? "application/octet-stream"
            let icon: String = mime.hasPrefix("image/") ? "photo" : (mime == "application/pdf" ? "doc.richtext" : "doc")
            return .success(NativeChatComposerAttachment(
                fileName: FilenameSanitizer.sanitize(url.lastPathComponent),
                mimeType: mime,
                data: data,
                systemImage: icon
            ))
        } catch {
            return .failure(error)
        }
    }

    private func attachCameraImage(_ image: UIImage) {
        guard !appLock.isLocked, let data = image.jpegData(compressionQuality: 0.85) else { return }
        chatStore.addAttachment(NativeChatComposerAttachment(
            fileName: "photo-\(Self.stamp()).jpg",
            mimeType: "image/jpeg",
            data: data,
            systemImage: "camera"
        ))
    }

    private func attachDocumentScan(_ result: DocumentScanResultPayload) {
        guard !appLock.isLocked, result.status == "done" else { return }
        if result.outputFormat == .pdf,
           let b64 = result.pdfBase64,
           let data = Data(base64Encoded: b64),
           !data.isEmpty {
            chatStore.addAttachment(NativeChatComposerAttachment(
                fileName: "scan-\(Self.stamp()).pdf",
                mimeType: "application/pdf",
                data: data,
                systemImage: "doc.viewfinder"
            ))
        } else if result.outputFormat == .jpeg, let pages = result.pages {
            let stamp = Self.stamp()
            for (idx, page) in pages.enumerated() {
                guard let data = Data(base64Encoded: page.jpegBase64), !data.isEmpty else { continue }
                let suffix = pages.count > 1 ? "-p\(idx + 1)" : ""
                chatStore.addAttachment(NativeChatComposerAttachment(
                    fileName: "scan-\(stamp)\(suffix).jpg",
                    mimeType: "image/jpeg",
                    data: data,
                    systemImage: "doc.viewfinder"
                ))
            }
        }
    }

    private func importPhotoItems(_ items: [PhotosPickerItem]) async {
        let stamp = Self.stamp()
        for (idx, item) in items.enumerated() {
            guard !appLock.isLocked else { return }
            if let raw = try? await item.loadTransferable(type: Data.self), !raw.isEmpty {
                let isPNG = raw.prefix(4) == Data([0x89, 0x50, 0x4E, 0x47])
                let mime = isPNG ? "image/png" : "image/jpeg"
                let ext = isPNG ? "png" : "jpg"
                let suffix = items.count > 1 ? "-\(idx + 1)" : ""
                chatStore.addAttachment(NativeChatComposerAttachment(
                    fileName: "photo-\(stamp)\(suffix).\(ext)",
                    mimeType: mime,
                    data: raw,
                    systemImage: "photo"
                ))
            }
        }
    }

    private static func stamp() -> String {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.timeZone = TimeZone(secondsFromGMT: 0)
        f.dateFormat = "yyyyMMdd-HHmmss"
        return f.string(from: Date())
    }
}

private struct IOSChatCameraPicker: UIViewControllerRepresentable {
    let onPicked: (UIImage) -> Void
    let onCancel: () -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(onPicked: onPicked, onCancel: onCancel)
    }

    func makeUIViewController(context: Context) -> UIImagePickerController {
        let picker = UIImagePickerController()
        picker.sourceType = .camera
        picker.delegate = context.coordinator
        return picker
    }

    func updateUIViewController(_ uiViewController: UIImagePickerController, context: Context) {}

    final class Coordinator: NSObject, UINavigationControllerDelegate, UIImagePickerControllerDelegate {
        let onPicked: (UIImage) -> Void
        let onCancel: () -> Void

        init(onPicked: @escaping (UIImage) -> Void, onCancel: @escaping () -> Void) {
            self.onPicked = onPicked
            self.onCancel = onCancel
        }

        func imagePickerControllerDidCancel(_ picker: UIImagePickerController) {
            onCancel()
        }

        func imagePickerController(
            _ picker: UIImagePickerController,
            didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]
        ) {
            if let image = info[.originalImage] as? UIImage {
                onPicked(image)
            } else {
                onCancel()
            }
        }
    }
}
#endif
