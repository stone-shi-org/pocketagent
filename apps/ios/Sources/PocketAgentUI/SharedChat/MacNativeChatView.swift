import Foundation
import PocketAgentCore
import SwiftUI
import UniformTypeIdentifiers

/// Native macOS 14+ streaming Chat fast-path supporting both Pocket Agent chats
/// (SSE) and structured coding-agent sessions (WebSocket `/api/ws?v=21`) (PA-418, PA-430, PA-436).
///
/// Option A calm layout (PA-436):
/// - Centered readable text column (~680 pt) with neutral user prompt bubbles,
///   single-fill light/dark code blocks, and plain gray single-line activity rows
///   (consecutive completed calls summarized and expandable; failures stay red with
///   a text label; zero tinted capsules in finished turns).
/// - Preserves PA-430 3-slot sticky pinned prompts, turn layout, and copy actions
///   (pinned back panel uses Liquid Glass on macOS 26 as an explicit user-approved
///   exception to the Option A "glass only on controls" rule (PA-438), `.regularMaterial`
///   on macOS 14/15, an opaque surface under Reduce Transparency, and a single glass
///   layer with no glass on the prompt bubbles inside; copy buttons appear on hover
///   and remain keyboard-reachable).
/// - One rounded floating composer (Liquid Glass on macOS 26, standard material on
///   macOS 14/15, solid fill under Reduce Transparency) holding attach, always-visible
///   approval mode, dictate, and send/stop, with at most one priority-ordered status
///   line directly above it.
///
/// Security & privacy invariants:
/// - **Strictly memory-only**: transcripts, queues, staged attachments, and drafts live
///   exclusively in RAM and wipe immediately on App Lock, logout, server switch, or deletion.
/// - **Never auto-approves**: every inline Approval Card action requires an explicit human
///   click (`explicitUserAction == true`), with zero timers; truncated, unloaded, question,
///   or HTTP 409 prompts disable Allow and hand off to Full Web.
/// - **Pre-fill only**: drag-dropped text/URLs and Ask Agent diff/code references only
///   pre-fill the composer and never auto-send.
/// - **Always-visible approval disclosure**: the active session/chat's real approval mode
///   (`Ask first`, `Edits auto-approved`, or `Auto-approve` in orange with its icon) stays
///   visible inside the composer on every visit.
public struct MacNativeChatView: View {
    @ObservedObject public var chatStore: NativeChatStore
    @ObservedObject public var usageStore: NativeUsageStore
    @ObservedObject public var dictation: ChatDictationBridge

    public let profile: ServerProfile
    public let target: FastPathTargetSelection
    public let isLocked: Bool
    public let memoryWipeSequence: UInt64
    public let authLogoutSequence: UInt64
    public let cookieProvider: SessionCookieProvider
    public let isManagedByTabPool: Bool
    public let preservesStagedAttachmentsInMemory: Bool
    public let isTabBarVisible: Bool
    public let hidesComposerApprovalControl: Bool
    public let shouldKeepStreamOnDisappear: (() -> Bool)?
    public let initialScrollState: MacTabScrollState?
    public let onScrollStateChanged: ((MacTabScrollState) -> Void)?
    public let onDraftDidBecomeNonEmpty: (() -> Void)?
    public let customAttachButton: ((_ isDisabled: Bool, _ remainingSlots: Int) -> AnyView)?
    public let onOpenFullWebView: (String) -> Void
    public let onOpenBrowser: ((NativeBrowserOpenRequest) -> Void)?
    public let onRequestStopSession: (() -> Void)?
    public let onOpenApprovalMode: (() -> Void)?
    public let onOpenInspectorInfo: (() -> Void)?
    public let onOpenChangedFileInInspector: ((NativeTurnChangedFileEntry) -> Void)?
    public let onOpenArtifacts: (() -> Void)?
    public let onRequestNewSession: ((String?, String?) -> Void)?
    public let onSessionResumed: ((String, FastPathTargetSelection, String, [String]) -> Void)?
    public let onSummarizeToolOutput: ((NativeChatToolCallItem, String) -> Void)?
    public let onToast: (NativeToastPayload) -> Void
    public let onApprovalResolved: ((String) -> Void)?
    public let onTurnCompleted: (() -> Void)?

    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast
    @Environment(\.chatIsCompactWidth) private var isCompactWidth
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    private static let transcriptCoordSpace = "macNativeChat.transcript"
    private static let readableColumnMaxWidth: CGFloat = 680
    private static let transcriptHorizontalInset: CGFloat = 16
    private static let turnBodyLeadingInset: CGFloat = 4
    private static let turnBodyTrailingInset: CGFloat = 4

    @State private var expandedToolIDs: Set<String> = []
    @State private var expandedToolGroupIDs: Set<String> = []
    @State private var expandedThinkingIDs: Set<String> = []
    @State private var expandedPromptIDs: Set<String> = []
    @State private var expandedChangedFilesTurnIDs: Set<String> = []
    @State private var expandedPageDeltaIDs: Set<String> = []
    @State private var pendingUndoConfirmation: PendingTurnUndoConfirmation?
    @State private var rateLimitScheduledSuccess: Bool = false
    @State private var windowWidth: Double = 0
    @State private var windowHeight: Double = 0
    @State private var transcriptViewportHeight: Double = 0
    @State private var bottomDockHeight: Double = 0
    @State private var measuredContentWidth: CGFloat = 0
    @State private var composerAvailableWidth: Double = 0
    /// Non-observable cache for high-frequency 120 Hz scroll geometry and header height
    /// measurements so scrolling a long transcript never triggers SwiftUI `body` re-evaluations
    /// unless `stickyOverlay` actually changes (PA-446).
    private final class StickyMeasurementCache {
        var headerHeights: [String: Double] = [:]
        var lastScrollGeometry: TranscriptScrollGeometry = .empty
        var lastStreamingScrollUptime: TimeInterval = 0

        func reset() {
            headerHeights.removeAll()
            lastScrollGeometry = .empty
            lastStreamingScrollUptime = 0
        }
    }

    @State private var stickyCache = StickyMeasurementCache()
    @State private var stickyOverlay: NativeChatStickyOverlayState = .empty
    @State private var isTranscriptPinnedToBottom: Bool
    @State private var jumpHighlightedTurnID: String?
    @State private var jumpHighlightIntensity: Double = 0
    @State private var jumpHighlightTask: Task<Void, Never>?
    @State private var dictationBaseText: String = ""
    @State private var editingQueuedItem: NativeQueuedPromptItem?
    @State private var editingQueuedDraftText: String = ""
    @State private var editingQueuedErrorMessage: String?
    @State private var attachmentLoadTask: Task<Void, Never>?
    @State private var scrollToBottomTrigger: UInt64 = 0
    @State private var modelPopoverOpenTrigger: UInt64 = 0
    @State private var approvalModePopoverOpenTrigger: UInt64 = 0
    @State private var slashPickerSelectedIndex: Int = 0
    @State private var slashPickerDismissedFragment: String?
    @State private var mentionPickerSelectedIndex: Int = 0
    @State private var mentionPickerDismissedFragment: String?
    @State private var historyNavigator = NativeChatPromptHistoryNavigator()
    @State private var isHistoryPickerOpen: Bool = false
    @State private var composerCaret: NativeInlineCompletionCaret?
    @State private var isComposerComposing: Bool = false
    @FocusState private var isComposerInputFocused: Bool

    public init(
        chatStore: NativeChatStore,
        usageStore: NativeUsageStore,
        dictation: ChatDictationBridge,
        profile: ServerProfile,
        target: FastPathTargetSelection,
        isLocked: Bool,
        memoryWipeSequence: UInt64 = 0,
        authLogoutSequence: UInt64 = 0,
        cookieProvider: SessionCookieProvider,
        isManagedByTabPool: Bool = false,
        preservesStagedAttachmentsInMemory: Bool = true,
        isTabBarVisible: Bool = false,
        hidesComposerApprovalControl: Bool = false,
        shouldKeepStreamOnDisappear: (() -> Bool)? = nil,
        initialScrollState: MacTabScrollState? = nil,
        onScrollStateChanged: ((MacTabScrollState) -> Void)? = nil,
        onDraftDidBecomeNonEmpty: (() -> Void)? = nil,
        customAttachButton: ((_ isDisabled: Bool, _ remainingSlots: Int) -> AnyView)? = nil,
        onOpenFullWebView: @escaping (String) -> Void,
        onOpenBrowser: ((NativeBrowserOpenRequest) -> Void)? = nil,
        onRequestStopSession: (() -> Void)? = nil,
        onOpenApprovalMode: (() -> Void)? = nil,
        onOpenInspectorInfo: (() -> Void)? = nil,
        onOpenChangedFileInInspector: ((NativeTurnChangedFileEntry) -> Void)? = nil,
        onOpenArtifacts: (() -> Void)? = nil,
        onRequestNewSession: ((String?, String?) -> Void)? = nil,
        onSessionResumed: ((String, FastPathTargetSelection, String, [String]) -> Void)? = nil,
        onSummarizeToolOutput: ((NativeChatToolCallItem, String) -> Void)? = nil,
        onToast: @escaping (NativeToastPayload) -> Void,
        onApprovalResolved: ((String) -> Void)? = nil,
        onTurnCompleted: (() -> Void)? = nil
    ) {
        self.chatStore = chatStore
        self.usageStore = usageStore
        self.dictation = dictation
        self.profile = profile
        self.target = target
        self.isLocked = isLocked
        self.memoryWipeSequence = memoryWipeSequence
        self.authLogoutSequence = authLogoutSequence
        self.cookieProvider = cookieProvider
        self.isManagedByTabPool = isManagedByTabPool
        self.preservesStagedAttachmentsInMemory = preservesStagedAttachmentsInMemory
        self.isTabBarVisible = isTabBarVisible
        self.hidesComposerApprovalControl = hidesComposerApprovalControl
        self.shouldKeepStreamOnDisappear = shouldKeepStreamOnDisappear
        self.initialScrollState = initialScrollState
        self.onScrollStateChanged = onScrollStateChanged
        self.onDraftDidBecomeNonEmpty = onDraftDidBecomeNonEmpty
        self.customAttachButton = customAttachButton
        self.onOpenFullWebView = onOpenFullWebView
        self.onOpenBrowser = onOpenBrowser
        self.onRequestStopSession = onRequestStopSession
        self.onOpenApprovalMode = onOpenApprovalMode
        self.onOpenInspectorInfo = onOpenInspectorInfo
        self.onOpenChangedFileInInspector = onOpenChangedFileInInspector
        self.onOpenArtifacts = onOpenArtifacts
        self.onRequestNewSession = onRequestNewSession
        self.onSessionResumed = onSessionResumed
        self.onSummarizeToolOutput = onSummarizeToolOutput
        self.onToast = onToast
        self.onApprovalResolved = onApprovalResolved
        self.onTurnCompleted = onTurnCompleted
        _isTranscriptPinnedToBottom = State(initialValue: initialScrollState?.isPinnedToBottom ?? true)
    }

    private var isIncreaseContrast: Bool {
        colorSchemeContrast == .increased
    }

    private var horizontalInset: CGFloat {
        isCompactWidth ? 12 : Self.transcriptHorizontalInset
    }

    private var columnContainerMaxWidth: CGFloat {
        Self.readableColumnMaxWidth + horizontalInset * 2
    }

    private var composerLayoutMode: NativeChatCompactComposerLayoutMode {
        NativeChatCompactComposerPolicy.resolveLayout(
            isCompactWidth: isCompactWidth,
            availableWidth: composerAvailableWidth > 0 ? composerAvailableWidth : windowWidth,
            hasApprovalMode: !hidesComposerApprovalControl && composerApprovalMode != nil,
            isApprovalWarning: !hidesComposerApprovalControl && composerApprovalMode?.isWarning == true,
            hasModelPicker: shouldShowModelPicker,
            isAccessibilityDynamicType: dynamicTypeSize.isAccessibilitySize
        )
    }

    private var maxPickerListHeight: CGFloat {
        CGFloat(NativeChatCompactComposerPolicy.maxPickerHeight(
            visibleTranscriptHeight: visibleTranscriptHeight,
            isCompactWidth: isCompactWidth
        ))
    }

    private var visibleTranscriptHeight: Double {
        max(0, transcriptViewportHeight - bottomDockHeight)
    }

    private var resolvedColorBadge: HostColorBadgeInfo? {
        HostColorTagResolver.resolveBadge(for: profile, hostID: target.hostID)
    }

    private var activeAgentIDForUsage: String? {
        if let metaAgent = chatStore.sessionMetadata?.agent,
           !metaAgent.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return metaAgent
        }
        if case .codingSession(_, _, _, let agentDisplayName, _, _, _) = target {
            return agentDisplayName
        }
        return nil
    }

    private var activeModelIDForUsage: String? {
        if target.isCodingSession {
            return chatStore.sessionMetadata?.model
        }
        if target.isPlannerChat {
            return chatStore.plannerMetadata?.lastModelId
        }
        return nil
    }

    private var composerApprovalMode: MacComposerApprovalModePresentation? {
        MacToolbarModel.resolveComposerApprovalMode(
            isLocked: isLocked,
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

    private var composerStatusLine: MacComposerStatusLine? {
        let cannotResumeReason: String? = {
            if case .cannotResume(let reason) = chatStore.resumeState,
               target.isCodingSession || target.isConversation {
                return reason
            }
            return nil
        }()
        return MacToolbarModel.buildComposerStatusLine(
            isLocked: isLocked,
            isCodingSession: target.isCodingSession,
            isPlannerChat: target.isPlannerChat,
            sessionIsLive: chatStore.sessionIsLive,
            connectionState: chatStore.connectionBadgeState,
            isReconnecting: chatStore.isReconnecting,
            isResuming: chatStore.sessionMetadata?.resuming == true || chatStore.isBootResuming,
            resumingReason: chatStore.sessionMetadata?.resumingReason,
            rateLimit: chatStore.effectiveRateLimit,
            rateLimitScheduledSuccess: rateLimitScheduledSuccess,
            chatErrorMessage: chatStore.errorMessage,
            dictationErrorMessage: dictation.errorMessage,
            contextUsage: chatStore.contextUsage,
            usageProviders: usageStore.providers,
            isHub: profile.kind == .hub,
            selectedHostID: target.hostID,
            activeAgentID: activeAgentIDForUsage,
            activeModelID: activeModelIDForUsage,
            hasRecoveredDraft: chatStore.draftRecoveredBanner
                && !chatStore.draftText.isEmpty
                && supportsComposerInput,
            cannotResumeReason: cannotResumeReason
        )
    }

    private var supportsComposerInput: Bool {
        switch target {
        case .plannerChat:
            return true
        case .codingSession:
            return chatStore.sessionIsLive || chatStore.canResumeInComposer
        case .conversation:
            return chatStore.canResumeInComposer
        case .notesVault, .docWorkspace, .terminalSession:
            return false
        }
    }

    private var canAcceptComposerMedia: Bool {
        !isLocked && supportsComposerInput && !chatStore.isResumingSession
    }

    private var activeSlashFragment: String? {
        guard canAcceptComposerMedia else { return nil }
        return NativeSlashCommandEngine.slashFragment(in: chatStore.draftText)
    }

    private var slashCommandResolution: NativeSlashCommandResolution {
        chatStore.effectiveSlashCommandsResolution
    }

    private var filteredSlashCommands: [NativeSlashCommandInfo] {
        guard let fragment = activeSlashFragment else { return [] }
        return NativeSlashCommandEngine.filterCommands(
            slashCommandResolution.commands,
            fragment: fragment
        )
    }

    private var isSlashPickerVisible: Bool {
        guard let fragment = activeSlashFragment,
              fragment != slashPickerDismissedFragment else {
            return false
        }
        return !filteredSlashCommands.isEmpty
    }

    private var activeMentionFragment: String? {
        guard canAcceptComposerMedia, !isSlashPickerVisible else { return nil }
        return NativeFileMentionEngine.mentionFragment(in: chatStore.draftText)
    }

    private var filteredMentionFiles: [String] {
        guard let fragment = activeMentionFragment else { return [] }
        return NativeFileMentionEngine.filterWorkspaceFiles(
            chatStore.mentionableWorkspaceFiles,
            fragment: fragment
        )
    }

    private var isMentionPickerVisible: Bool {
        guard let fragment = activeMentionFragment,
              fragment != mentionPickerDismissedFragment,
              !isSlashPickerVisible else {
            return false
        }
        return !filteredMentionFiles.isEmpty || chatStore.isLoadingMentionFiles
    }

    private var shouldShowModelPicker: Bool {
        guard !isLocked else { return false }
        guard target.isPlannerChat || target.isCodingSession || target.isConversation else {
            return false
        }
        return !chatStore.effectiveModels.isEmpty
            || chatStore.supportsEffortControl
            || chatStore.effectiveModelID != nil
    }

    private var isModelPickerDisabled: Bool {
        if isLocked || chatStore.isResumingSession || chatStore.isBootResuming || !supportsComposerInput {
            return true
        }
        if target.isCodingSession && chatStore.sessionIsLive && chatStore.connectionBadgeState != .connected {
            return true
        }
        return false
    }

    private var activeTurnSuggestions: [String] {
        guard !isLocked, !chatStore.isStreaming, canAcceptComposerMedia else {
            return []
        }
        if !chatStore.latestTurnSuggestions.isEmpty {
            return chatStore.latestTurnSuggestions
        }
        if let single = chatStore.promptSuggestion, !single.isEmpty {
            return [single]
        }
        return []
    }

    public var body: some View {
        chatBodyWithPresentations(chatBodyWithLifecycle)
            .chatPlatformSyncCompactWidth()
    }

    private var chatBodyWithLifecycle: some View {
        ChatPlatformDropContainer(
            isDropEnabled: canAcceptComposerMedia,
            onDropValidated: { batch in
                handleValidatedDrop(batch)
            }
        ) {
            chatBodyContent
        }
        .accessibilityIdentifier("macNativeChat.view")
        .onAppear {
            chatStore.setMacNativeChatOptIns(
                true,
                preservesStagedAttachmentsInMemory: preservesStagedAttachmentsInMemory
            )
            chatStore.configureAutocomplete(
                device: resolvedAutocompleteDevice,
                wordCompletionEnabled: NativeWordCompletionPreference.isEnabled()
            )
            syncAutocompleteComposerContext()
        }
        .task(id: "\(ObjectIdentifier(chatStore)):\(profile.id.uuidString):\(target.id)") {
            dictation.onTranscriptUpdate = { recognized in
                guard !isLocked else { return }
                chatStore.draftText = OnDeviceSpeechPolicy.mergeDictatedText(
                    base: dictationBaseText,
                    dictated: recognized
                )
            }
            chatStore.setMacNativeChatOptIns(
                true,
                preservesStagedAttachmentsInMemory: preservesStagedAttachmentsInMemory
            )
            chatStore.configureAutocomplete(
                device: resolvedAutocompleteDevice,
                wordCompletionEnabled: NativeWordCompletionPreference.isEnabled()
            )
            chatStore.onRequiresFullView = { route in
                onOpenFullWebView(route)
            }
            chatStore.onSessionResumed = { oldTargetID, newTarget, prompt, attachmentIDs in
                onSessionResumed?(oldTargetID, newTarget, prompt, attachmentIDs)
            }
            resetTransientUIState()
            syncAutocompleteComposerContext()
            if isManagedByTabPool || chatStore.target?.id == target.id {
                await chatStore.resumeOrOpen(target: target, profile: profile)
            } else {
                await chatStore.open(target: target, profile: profile)
            }
        }
        .onChange(of: chatStore.draftText) { oldDraft, newDraft in
            handleDraftTextChange(oldDraft: oldDraft, newDraft: newDraft)
        }
        .onChange(of: isComposerInputFocused) { _, focused in
            if focused && !isLocked {
                chatStore.handleComposerFocusGained(profile: profile)
            }
        }
        .onChange(of: isHistoryPickerOpen) { _, _ in
            syncAutocompleteComposerContext()
        }
        .onChange(of: isSlashPickerVisible) { _, _ in
            syncAutocompleteComposerContext()
        }
        .onChange(of: isMentionPickerVisible) { _, _ in
            syncAutocompleteComposerContext()
        }
        .onChange(of: dictation.isListening) { _, _ in
            syncAutocompleteComposerContext()
        }
        .onReceive(NotificationCenter.default.publisher(for: NativeWordCompletionPreference.didChangeNotification)) { _ in
            chatStore.setWordCompletionEnabled(NativeWordCompletionPreference.isEnabled())
        }
        .onChange(of: chatStore.isStreaming) { wasStreaming, isNowStreaming in
            if wasStreaming && !isNowStreaming && !isLocked {
                onTurnCompleted?()
            }
        }
        .onChange(of: isLocked) { _, locked in
            if locked {
                dictation.cancel()
                resetTransientUIState()
            }
        }
        .onChange(of: memoryWipeSequence) { _, _ in
            dictation.cancel()
            resetTransientUIState()
        }
        .onChange(of: authLogoutSequence) { _, _ in
            dictation.cancel()
            resetTransientUIState()
        }
        .onDisappear {
            dictation.cancel()
            resetTransientUIState()
            if isManagedByTabPool || shouldKeepStreamOnDisappear?() == true {
                chatStore.detachViewKeepingStreamWarm(targetID: target.id)
            } else {
                chatStore.disconnectStreamsForDisappear(targetID: target.id)
            }
        }
        .onChange(of: chatStore.effectiveRateLimit) { _, limit in
            if limit == nil { rateLimitScheduledSuccess = false }
        }
    }

    private func handleDraftTextChange(oldDraft: String, newDraft: String) {
        if !newDraft.isEmpty && !isLocked {
            onDraftDidBecomeNonEmpty?()
        }
        historyNavigator.handleDraftDidChange(newDraft, history: chatStore.sentPromptHistory)
        let previousFragment = NativeSlashCommandEngine.slashFragment(in: oldDraft)
        let currentFragment = NativeSlashCommandEngine.slashFragment(in: newDraft)
        if currentFragment != slashPickerDismissedFragment {
            slashPickerDismissedFragment = nil
        }
        let commands = currentFragment.map {
            NativeSlashCommandEngine.filterCommands(slashCommandResolution.commands, fragment: $0)
        } ?? []
        slashPickerSelectedIndex = commands.firstIndex(where: { !$0.isTerminalOnly }) ?? 0

        let previousMentionFragment = NativeFileMentionEngine.mentionFragment(in: oldDraft)
        let currentMentionFragment = NativeFileMentionEngine.mentionFragment(in: newDraft)
        if currentMentionFragment != mentionPickerDismissedFragment {
            mentionPickerDismissedFragment = nil
        }
        mentionPickerSelectedIndex = 0
        if currentMentionFragment != nil,
           currentFragment == nil,
           !isLocked,
           (previousMentionFragment == nil || previousFragment != nil) {
            chatStore.ensureMentionFilesLoaded(profile: profile)
        }
        syncAutocompleteComposerContext()
    }

    private var resolvedAutocompleteDevice: NativeAutocompleteDevice {
        #if os(macOS)
        return .desktop
        #else
        return ChatPlatformCapabilities.isPhone ? .phone : .tablet
        #endif
    }

    private func syncAutocompleteComposerContext() {
        chatStore.updateAutocompleteComposerContext(
            caret: composerCaret,
            isComposing: isComposerComposing,
            disabled: !canAcceptComposerMedia || !supportsComposerInput,
            slashPickerOpen: isSlashPickerVisible,
            mentionPickerOpen: isMentionPickerVisible && !filteredMentionFiles.isEmpty,
            historyPickerOpen: isHistoryPickerOpen,
            isVoiceRecording: dictation.isListening,
            isTranscribing: false
        )
    }

    private func handleInlineCompletionKey(_ action: NativeInlineCompletionKeyAction) -> Bool {
        guard !isLocked else { return false }
        let handled: Bool
        switch action {
        case .acceptAll:
            handled = chatStore.acceptInlineCompletionFull()
        case .acceptWord:
            handled = chatStore.acceptInlineCompletionNextWord()
        case .dismiss:
            handled = chatStore.dismissInlineCompletion()
        }
        if handled {
            composerCaret = NativeInlineCompletionCaret.collapsedAtEnd(of: chatStore.draftText)
            syncAutocompleteComposerContext()
        }
        return handled
    }

    private func chatBodyWithPresentations<Content: View>(_ content: Content) -> some View {
        content
            .sheet(item: $editingQueuedItem) { item in
                editQueuedPromptSheet(item)
            }
            .alert(
                "Undo this turn?",
                isPresented: Binding(
                    get: { pendingUndoConfirmation != nil && !isLocked },
                    set: { if !$0 { pendingUndoConfirmation = nil } }
                ),
                presenting: pendingUndoConfirmation
            ) { pending in
                Button("Undo Turn", role: .destructive) {
                    let targetTurnID = pending.turnID
                    pendingUndoConfirmation = nil
                    Task { @MainActor in
                        let ok = await chatStore.undoPlannerTurn(
                            turnID: targetTurnID,
                            confirm: false,
                            profile: profile
                        )
                        if ok {
                            onTurnCompleted?()
                            onToast(NativeToastPayload(kind: .info, message: "Turn changes undone"))
                        }
                    }
                }
                Button("Cancel", role: .cancel) {
                    pendingUndoConfirmation = nil
                }
            } message: { pending in
                Text(pending.confirmationMessage)
            }
            .alert(
                "Files changed since this turn",
                isPresented: Binding(
                    get: { chatStore.pendingUndoConflict != nil && !isLocked },
                    set: { if !$0 { chatStore.dismissPendingUndoConflict() } }
                ),
                presenting: chatStore.pendingUndoConflict
            ) { conflict in
                Button("Overwrite Anyway", role: .destructive) {
                    let targetTurnID = conflict.turnID
                    Task { @MainActor in
                        let ok = await chatStore.undoPlannerTurn(
                            turnID: targetTurnID,
                            confirm: true,
                            profile: profile
                        )
                        if ok {
                            onTurnCompleted?()
                            onToast(NativeToastPayload(kind: .info, message: "Turn changes undone"))
                        }
                    }
                }
                Button("Cancel", role: .cancel) {
                    chatStore.dismissPendingUndoConflict()
                }
            } message: { conflict in
                Text(conflict.dialogMessage)
            }
            .alert(
                "On-Device Dictation Unavailable",
                isPresented: Binding(
                    get: { dictation.cloudDisclosureMessage != nil && !isLocked },
                    set: { if !$0 { dictation.dismissCloudDisclosure() } }
                )
            ) {
                Button("Use Apple Dictation") {
                    dictation.dismissCloudDisclosure()
                    Task { @MainActor in
                        await dictation.start(allowCloudFallback: true)
                    }
                }
                Button("Cancel", role: .cancel) {
                    dictation.dismissCloudDisclosure()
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
        expandedToolGroupIDs.removeAll()
        expandedThinkingIDs.removeAll()
        expandedPromptIDs.removeAll()
        expandedChangedFilesTurnIDs.removeAll()
        expandedPageDeltaIDs.removeAll()
        pendingUndoConfirmation = nil
        rateLimitScheduledSuccess = false
        stickyCache.reset()
        stickyOverlay = .empty
        isTranscriptPinnedToBottom = initialScrollState?.isPinnedToBottom ?? true
        editingQueuedItem = nil
        editingQueuedDraftText = ""
        editingQueuedErrorMessage = nil
        dictationBaseText = ""
        slashPickerSelectedIndex = 0
        slashPickerDismissedFragment = nil
        mentionPickerSelectedIndex = 0
        mentionPickerDismissedFragment = nil
        historyNavigator.reset()
        isHistoryPickerOpen = false
        composerCaret = nil
        isComposerComposing = false
        isComposerInputFocused = false
    }

    // MARK: - Main Canvas Layout

    private var chatBodyContent: some View {
        transcriptScrollView
            .background(ChatPlatformColors.textBackground)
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
                            ForEach(Array(turnGroups.enumerated()), id: \.element.id) { turnIdx, group in
                                turnGroupContent(
                                    group: group,
                                    promptIndex: promptIndexByID[group.id],
                                    isDocked: dockedIDSet.contains(group.id),
                                    isLastTurn: turnIdx == turnGroups.count - 1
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

                        if !activeTurnSuggestions.isEmpty {
                            MacTurnSuggestionsRow(
                                suggestions: activeTurnSuggestions,
                                isDisabled: isLocked,
                                onPick: { picked in
                                    chatStore.draftText = picked
                                }
                            )
                            .padding(.leading, Self.turnBodyLeadingInset)
                            .padding(.trailing, Self.turnBodyTrailingInset)
                        }

                        Color.clear
                            .frame(height: 16)
                            .id("macNativeChat.bottomAnchor")
                    }
                    .padding(.horizontal, horizontalInset)
                    .frame(maxWidth: columnContainerMaxWidth, alignment: .leading)
                    .frame(maxWidth: .infinity, alignment: .center)
                    .background {
                        ZStack {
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
                            ChatPlatformScrollTracker(
                                tabID: target.id,
                                initialScrollState: initialScrollState,
                                isContentReady: !chatStore.isLoadingHistory && !chatStore.timeline.isEmpty,
                                hasActiveJumpTarget: chatStore.highlightedTimelineItemID != nil || jumpHighlightedTurnID != nil,
                                scrollToBottomTrigger: scrollToBottomTrigger,
                                reduceMotion: reduceMotion,
                                isTabBarVisible: isTabBarVisible,
                                onReanchorBottom: {
                                    guard isTranscriptPinnedToBottom,
                                          chatStore.highlightedTimelineItemID == nil,
                                          jumpHighlightedTurnID == nil else { return }
                                    proxy.scrollTo("macNativeChat.bottomAnchor", anchor: .bottom)
                                },
                                onScrollStateChanged: { next in
                                    isTranscriptPinnedToBottom = next.isPinnedToBottom
                                    onScrollStateChanged?(next)
                                }
                            )
                            .allowsHitTesting(false)
                        }
                    }
                }
                .chatPlatformScrollDismissesKeyboardInteractively()
                .coordinateSpace(name: Self.transcriptCoordSpace)
                .overlay(alignment: .bottom) {
                    if NativeChatLatestScrollPolicy.shouldShowLatestButton(
                        isPinnedToBottom: isTranscriptPinnedToBottom,
                        hasTimelineContent: !chatStore.timeline.isEmpty,
                        isLocked: isLocked
                    ) {
                        latestJumpButton(proxy: proxy)
                            .padding(.bottom, 10)
                            .transition(reduceMotion ? .identity : .opacity.combined(with: .move(edge: .bottom)))
                    }
                }
                .safeAreaInset(edge: .bottom, spacing: 0) {
                    floatingBottomDock
                }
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
                    stickyCache.lastScrollGeometry = geometry
                    recomputeStickyOverlay(promptTurnIDs: promptTurnIDs, geometry: geometry)
                }
                .onPreferenceChange(DockedHeaderHeightsKey.self) { dockedHeights in
                    var changed = false
                    for (id, height) in dockedHeights where height.isFinite && height > 1 {
                        if let existing = stickyCache.headerHeights[id] {
                            if abs(existing - height) > 0.5 {
                                stickyCache.headerHeights[id] = height
                                changed = true
                            }
                        } else {
                            stickyCache.headerHeights[id] = height
                            changed = true
                        }
                    }
                    if changed {
                        recomputeStickyOverlay(promptTurnIDs: promptTurnIDs, geometry: stickyCache.lastScrollGeometry)
                    }
                }
                .onChange(of: Double(viewportGeo.size.height), initial: true) { _, newHeight in
                    guard abs(newHeight - transcriptViewportHeight) > 0.5 else { return }
                    transcriptViewportHeight = newHeight
                    recomputeStickyOverlay(promptTurnIDs: promptTurnIDs, geometry: stickyCache.lastScrollGeometry)
                }
                .onChange(of: bottomDockHeight) { _, _ in
                    recomputeStickyOverlay(promptTurnIDs: promptTurnIDs, geometry: stickyCache.lastScrollGeometry)
                }
                .onChange(of: windowHeight) { _, _ in
                    recomputeStickyOverlay(promptTurnIDs: promptTurnIDs, geometry: stickyCache.lastScrollGeometry)
                }
                .onChange(of: windowWidth) { _, _ in
                    recomputeStickyOverlay(promptTurnIDs: promptTurnIDs, geometry: stickyCache.lastScrollGeometry)
                }
                .onChange(of: promptTurnIDs) { _, updatedIDs in
                    let liveSet = Set(updatedIDs)
                    stickyCache.headerHeights = stickyCache.headerHeights.filter { liveSet.contains($0.key) }
                    recomputeStickyOverlay(promptTurnIDs: updatedIDs, geometry: stickyCache.lastScrollGeometry)
                }
                .onChange(of: !chatStore.isLoadingHistory && !chatStore.timeline.isEmpty, initial: true) { _, isReady in
                    guard isReady,
                          isTranscriptPinnedToBottom,
                          chatStore.highlightedTimelineItemID == nil,
                          jumpHighlightedTurnID == nil else { return }
                    proxy.scrollTo("macNativeChat.bottomAnchor", anchor: .bottom)
                }
                .onChange(of: chatStore.streamTick) { _, _ in
                    guard isTranscriptPinnedToBottom,
                          chatStore.highlightedTimelineItemID == nil,
                          jumpHighlightedTurnID == nil else { return }
                    if ChatPlatformCapabilities.isTouchPlatform {
                        let now = ProcessInfo.processInfo.systemUptime
                        guard !chatStore.isStreaming || (now - stickyCache.lastStreamingScrollUptime) >= 0.05 else {
                            return
                        }
                        stickyCache.lastStreamingScrollUptime = now
                        proxy.scrollTo("macNativeChat.bottomAnchor", anchor: .bottom)
                    } else if reduceMotion {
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
            ChatPlatformWindowHeightReader { newSize in
                let w = Double(newSize.width)
                let h = Double(newSize.height)
                if abs(w - windowWidth) > 0.5 {
                    windowWidth = w
                }
                if abs(h - windowHeight) > 0.5 {
                    windowHeight = h
                }
            }
            .allowsHitTesting(false)
        }
    }

    private var floatingBottomTrays: some View {
        VStack(alignment: .leading, spacing: 8) {
            if !chatStore.pendingBrowserHelps.isEmpty {
                pendingBrowserHelpsDock
            }
            if !chatStore.pendingApprovals.isEmpty {
                pendingApprovalsDock
            }
            if !chatStore.queuedPrompts.isEmpty {
                promptQueueManagerDock
            }
        }
    }

    private var floatingBottomDock: some View {
        let hasPendingTrays = !chatStore.pendingBrowserHelps.isEmpty
            || !chatStore.pendingApprovals.isEmpty
            || !chatStore.queuedPrompts.isEmpty
        return VStack(alignment: .leading, spacing: 8) {
            if hasPendingTrays {
                ChatPlatformTouchTrayScrollContainer(
                    viewportHeight: CGFloat(transcriptViewportHeight)
                ) {
                    floatingBottomTrays
                }
            }

            if let statusLine = composerStatusLine {
                MacComposerStatusLineView(
                    status: statusLine,
                    isSchedulingContinue: chatStore.isSchedulingRateLimitContinue,
                    isDisabled: isLocked,
                    onScheduleContinue: {
                        Task { @MainActor in
                            let ok = await chatStore.scheduleContinueAfterLimit(profile: profile)
                            if ok {
                                rateLimitScheduledSuccess = true
                                onToast(NativeToastPayload(kind: .success, message: "Continuation scheduled"))
                            }
                        }
                    },
                    onStop: onRequestStopSession,
                    onOpenFullWeb: {
                        onOpenFullWebView(target.fullWebHashRoute)
                    },
                    onDismissDictationError: {
                        dictation.errorMessage = nil
                    },
                    onOpenInspectorInfo: onOpenInspectorInfo,
                    onClearRecoveredDraft: {
                        chatStore.discardCurrentDraft()
                    },
                    onDismissRecoveredDraft: {
                        chatStore.dismissRecoveredDraftBanner()
                    }
                )
            }

            if isSlashPickerVisible {
                MacSlashCommandPickerView(
                    commands: filteredSlashCommands,
                    selectedIndex: slashPickerSelectedIndex,
                    staleNotice: slashCommandResolution.isStale ? slashCommandResolution.staleNotice : nil,
                    agentID: chatStore.effectiveAgentID,
                    isPlannerChat: target.isPlannerChat,
                    maxListHeight: maxPickerListHeight,
                    onSelectIndex: { idx in
                        slashPickerSelectedIndex = idx
                    },
                    onPickCommand: { cmd in
                        pickSlashCommand(cmd)
                    }
                )
            } else if isMentionPickerVisible {
                MacFileMentionPickerView(
                    files: filteredMentionFiles,
                    selectedIndex: mentionPickerSelectedIndex,
                    isLoading: chatStore.isLoadingMentionFiles,
                    maxListHeight: min(220, maxPickerListHeight),
                    onSelectIndex: { idx in
                        mentionPickerSelectedIndex = idx
                    },
                    onPickFile: { filePath in
                        pickMentionFile(filePath)
                    }
                )
            }

            floatingComposerField
        }
        .padding(.horizontal, horizontalInset)
        .padding(.top, 6)
        .padding(.bottom, isCompactWidth ? 8 : 12)
        .frame(maxWidth: columnContainerMaxWidth, alignment: .leading)
        .frame(maxWidth: .infinity, alignment: .center)
        .chatPlatformFloatingKeyboardLift(composerMaxWidth: columnContainerMaxWidth)
        .background {
            GeometryReader { dockGeo in
                Color.clear
                    .onChange(of: Double(dockGeo.size.height), initial: true) { _, newHeight in
                        if newHeight.isFinite && abs(newHeight - bottomDockHeight) > 0.5 {
                            bottomDockHeight = newHeight
                        }
                    }
            }
        }
    }

    private func recomputeStickyOverlay(
        promptTurnIDs: [String],
        geometry: TranscriptScrollGeometry
    ) {
        for (id, frame) in geometry.headerFrames where frame.height.isFinite && frame.height > 1 {
            if let existing = stickyCache.headerHeights[id] {
                if abs(existing - frame.height) > 0.5 {
                    stickyCache.headerHeights[id] = frame.height
                }
            } else {
                stickyCache.headerHeights[id] = frame.height
            }
        }

        if geometry.contentWidth > 1,
           abs(CGFloat(geometry.contentWidth) - measuredContentWidth) > 0.5 {
            measuredContentWidth = CGFloat(geometry.contentWidth)
        }

        let effectiveContainerHeight = visibleTranscriptHeight > 0
            ? visibleTranscriptHeight
            : (transcriptViewportHeight > 0 ? transcriptViewportHeight : nil)
        let effectiveWindow = NativeChatStickyPromptLayout.effectiveStickyWindow(
            viewportHeight: windowHeight > 0 ? windowHeight : nil,
            viewportWidth: windowWidth > 0 ? windowWidth : nil,
            containerHeight: effectiveContainerHeight,
            isPhone: ChatPlatformCapabilities.isPhone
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
            headerHeights: stickyCache.headerHeights,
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
        let effectiveContainerHeight = visibleTranscriptHeight > 0
            ? visibleTranscriptHeight
            : transcriptViewportHeight
        let effectiveWindow = NativeChatStickyPromptLayout.effectiveStickyWindow(
            viewportHeight: windowHeight > 0 ? windowHeight : nil,
            viewportWidth: windowWidth > 0 ? windowWidth : nil,
            containerHeight: effectiveContainerHeight > 0 ? effectiveContainerHeight : nil,
            isPhone: ChatPlatformCapabilities.isPhone
        )
        let dockHeight = NativeChatStickyPromptLayout.expectedDockHeight(
            for: groupID,
            promptTurnIDs: promptTurnIDs,
            headerHeights: stickyCache.headerHeights,
            effectiveWindow: effectiveWindow
        )
        let unitY = NativeChatStickyPromptLayout.jumpToReplyUnitY(
            dockHeight: dockHeight,
            viewportHeight: effectiveContainerHeight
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
        let pillStack = VStack(alignment: .leading, spacing: NativeChatStickyPromptLayout.stickyGap) {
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
        .padding(.horizontal, horizontalInset)
        .frame(maxWidth: columnContainerMaxWidth, alignment: .leading)

        return ZStack(alignment: .topLeading) {
            dockedMaterialBackPanel
                .frame(maxWidth: .infinity)
                .frame(height: stickyOverlay.panelHeight)
                .allowsHitTesting(false)

            Group {
                if measuredContentWidth > 0 {
                    pillStack
                        .frame(width: measuredContentWidth, alignment: .center)
                } else {
                    pillStack
                        .frame(maxWidth: .infinity, alignment: .center)
                }
            }
            .offset(y: -stickyOverlay.pushOffset)
        }
        .frame(maxWidth: .infinity, alignment: .topLeading)
        .frame(height: stickyOverlay.panelHeight, alignment: .top)
        .clipped()
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("macNativeChat.dockedPromptPanel")
    }

    /// Single-layer back panel behind the currently docked pinned prompts (PA-438).
    ///
    /// Intentional exception to the Option A "glass only on controls" rule: the user
    /// explicitly chose Liquid Glass on macOS 26 (`#available(macOS 26, *)`) for the
    /// pinned-prompts back panel (recorded in `docs/architecture/ios-app.md` under
    /// "macOS layout (Option A)"). Do NOT revert this back to `.regularMaterial` on
    /// macOS 26.
    ///
    /// Invariants:
    /// - One glass layer only: docked `MacPromptHeaderRow` bubbles inside this panel
    ///   use plain neutral tints and never apply `.glassEffect` or materials.
    /// - macOS 14 and 15 keep `.regularMaterial`.
    /// - Reduce Transparency renders an opaque `windowBackgroundColor` surface, and
    ///   Increase Contrast strengthens both readability scrim and bottom edge.
    @ViewBuilder
    private var dockedMaterialBackPanel: some View {
        ChatDockedMaterialBackPanel(
            reduceTransparency: reduceTransparency,
            isIncreaseContrast: isIncreaseContrast,
            colorScheme: colorScheme
        )
    }

    private struct PendingTurnUndoConfirmation: Identifiable {
        var id: String { turnID }
        let turnID: String
        let files: [NativeTurnChangedFileEntry]

        var confirmationMessage: String {
            let count = files.count
            let preview = files.prefix(5).map { "• \($0.relPath)" }.joined(separator: "\n")
            let more = count > 5 ? "\n• …and \(count - 5) more" : ""
            return "Restore \(count) file\(count == 1 ? "" : "s") touched by this turn to their pre-turn state?\n\(preview)\(more)"
        }
    }

    @ViewBuilder
    private func turnGroupContent(
        group: NativeChatTurnGroup,
        promptIndex: Int?,
        isDocked: Bool,
        isLastTurn: Bool
    ) -> some View {
        let isTurnJumped = jumpHighlightedTurnID == group.id && jumpHighlightIntensity > 0.01
        let turnIntensity = isTurnJumped ? jumpHighlightIntensity : 0
        let bodyRows = MacTranscriptActivityGrouper.groupBodyItems(group.bodyItems)
        let isTurnFinished = !isLastTurn || !chatStore.isStreaming
        let changedFilesSummary = chatStore.changedFilesSummary(
            for: group,
            isTurnFinished: isTurnFinished
        )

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
            .padding(.top, NativeChatStickyPromptLayout.topInset)
            .padding(.bottom, (display.hasSiblingChips || chatStore.promptImagesByTimelineID[prompt.id] != nil) ? 6 : 10)
            .id(prompt.id)

            if let inlinePromptImage = chatStore.promptImagesByTimelineID[prompt.id] {
                MacChatInlineBase64ImageView(
                    inlineImage: inlinePromptImage,
                    cacheKey: "prompt:\(target.id):\(prompt.id)",
                    altText: "Attached image",
                    filename: inlinePromptImage.preferredFilename(prefix: "prompt-image"),
                    maxHeight: 280,
                    isLocked: isLocked
                )
                .padding(.bottom, display.hasSiblingChips ? 6 : 10)
                .background(mountedTurnIndexTracker(promptIndex))
            }

            if display.hasSiblingChips {
                promptAttachmentChipsRow(
                    display: display,
                    suppressImageChip: chatStore.promptImagesByTimelineID[prompt.id] != nil
                )
                    .padding(.bottom, 10)
                    .background(mountedTurnIndexTracker(promptIndex))
            }

            Color.clear
                .frame(height: 1)
                .id("replyTop:\(group.id)")
                .background(mountedTurnIndexTracker(promptIndex))
        }

        ForEach(Array(bodyRows.enumerated()), id: \.element.id) { idx, row in
            let isFirst = idx == 0
            let isLast = idx == bodyRows.count - 1
            highlightedBodyRow(
                row,
                turnHighlightIntensity: turnIntensity,
                isFirstInTurnBody: isFirst,
                isLastInTurnBody: isLast && changedFilesSummary == nil
            )
            .padding(.leading, Self.turnBodyLeadingInset)
            .padding(.trailing, Self.turnBodyTrailingInset)
            .padding(.top, (group.promptItem == nil && isFirst) ? NativeChatStickyPromptLayout.topInset : 0)
            .padding(.bottom, (isLast && changedFilesSummary == nil) ? 8 : 0)
            .background {
                if let promptIndex {
                    mountedTurnIndexTracker(promptIndex)
                }
            }
        }

        if let changedFilesSummary {
            MacTurnChangedFilesRow(
                turnGroupID: group.id,
                summary: changedFilesSummary,
                isPlannerChat: target.isPlannerChat,
                isBusy: chatStore.isStreaming,
                isLocked: isLocked,
                isExpanded: expandedChangedFilesTurnIDs.contains(group.id),
                inFlightUndoTurnID: chatStore.undoingTurnID,
                undoErrorMessage: changedFilesSummary.turnID.flatMap { chatStore.undoErrorByTurnID[$0] },
                onToggleExpanded: {
                    let update = {
                        if expandedChangedFilesTurnIDs.contains(group.id) {
                            expandedChangedFilesTurnIDs.remove(group.id)
                        } else {
                            expandedChangedFilesTurnIDs.insert(group.id)
                        }
                    }
                    if reduceMotion {
                        update()
                    } else {
                        withAnimation(.easeInOut(duration: 0.14)) {
                            update()
                        }
                    }
                },
                onOpenFileInInspector: { file in
                    onOpenChangedFileInInspector?(file)
                },
                onRequestUndo: { turnID, files in
                    guard !isLocked else { return }
                    pendingUndoConfirmation = PendingTurnUndoConfirmation(turnID: turnID, files: files)
                }
            )
            .padding(.leading, Self.turnBodyLeadingInset)
            .padding(.trailing, Self.turnBodyTrailingInset)
            .padding(.top, 2)
            .padding(.bottom, 8)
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
                isLocked: isLocked,
                highlightIntensity: highlightIntensity,
                onToggleExpand: { togglePromptExpanded(prompt.id) },
                onJumpToReply: onJumpToReply,
                onToast: onToast
            )
        }
    }

    @ViewBuilder
    private func promptAttachmentChipsRow(
        display: NativeChatPromptDisplay,
        suppressImageChip: Bool = false
    ) -> some View {
        let showImageChip = display.hasImage && !suppressImageChip
        let hasAnyChip = showImageChip
            || !display.attachmentNames.isEmpty
            || (display.notePath?.isEmpty == false)
        if hasAnyChip {
            MacFlowLayout(horizontalSpacing: 6, verticalSpacing: 6) {
                if showImageChip {
                    neutralPromptChip(label: "Image", systemImage: "photo")
                }
                ForEach(Array(display.attachmentNames.enumerated()), id: \.offset) { _, name in
                    neutralPromptChip(label: name, systemImage: Self.attachmentSymbolName(for: name))
                }
                if let notePath = display.notePath, !notePath.isEmpty {
                    neutralPromptChip(label: "About \(notePath)", systemImage: "doc.text")
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private func neutralPromptChip(label: String, systemImage: String) -> some View {
        Label(label, systemImage: systemImage)
            .font(.caption)
            .foregroundStyle(.secondary)
            .lineLimit(1)
            .padding(.horizontal, 8)
            .padding(.vertical, 3)
            .background(
                Color.primary.opacity(colorScheme == .dark ? 0.07 : 0.045),
                in: RoundedRectangle(cornerRadius: 6, style: .continuous)
            )
            .overlay(
                RoundedRectangle(cornerRadius: 6, style: .continuous)
                    .stroke(
                        ChatPlatformColors.separator.opacity(isIncreaseContrast ? 0.85 : 0.45),
                        lineWidth: isIncreaseContrast ? 1.0 : 0.75
                    )
            )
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
        if case .toolCall(let tool) = last, tool.status == .running { return true }
        return false
    }

    private var emptyChatPlaceholder: some View {
        VStack(spacing: 8) {
            Image(systemName: target.isPlannerChat ? "sparkles" : "chevron.left.forwardslash.chevron.right")
                .font(.title2.weight(.medium))
                .foregroundStyle(.secondary)
            Text("Ready to chat")
                .font(.headline)
            Text("Send a message below, attach files or drop them here, or switch to Full Web anytime.")
                .font(.callout)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
                .frame(maxWidth: 380)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 64)
    }

    @ViewBuilder
    private func bodyRowView(_ row: MacTranscriptBodyRow) -> some View {
        switch row {
        case .toolGroup(let group):
            let containsHighlight = group.containsTimelineID(chatStore.highlightedTimelineItemID ?? "")
            let isExpanded = expandedToolGroupIDs.contains(group.id) || containsHighlight
            MacToolGroupActivityRow(
                group: group,
                isExpanded: isExpanded,
                expandedToolIDs: expandedToolIDs,
                highlightedTimelineID: chatStore.highlightedTimelineItemID,
                isLocked: isLocked,
                onToggleGroup: {
                    toggleToolGroup(group.id)
                },
                onToggleTool: { toolID in
                    toggleTool(toolID)
                },
                onSummarizeToolOutput: onSummarizeToolOutput,
                onToast: onToast
            )

        case .timelineItem(let item):
            timelineRow(item)
        }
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
                MacAssistantMessageBlockView(
                    id: id,
                    text: text,
                    isStreaming: isStreaming,
                    isInterim: isInterim,
                    isLocked: isLocked,
                    profile: profile,
                    target: target,
                    cookieProvider: cookieProvider,
                    onCopyRaw: { value, toast in
                        copyToPasteboard(value, toastMessage: toast)
                    },
                    onToast: onToast
                )
            }

        case .thinking(let id, let text, let isStreaming):
            MacThinkingActivityRow(
                id: id,
                text: text,
                isStreaming: isStreaming,
                isExpanded: expandedThinkingIDs.contains(id),
                isLocked: isLocked,
                onToggle: {
                    toggleThinking(id)
                },
                onToast: onToast
            )

        case .toolCall(let tool):
            MacSingleToolActivityRow(
                tool: tool,
                isExpanded: expandedToolIDs.contains(tool.id),
                isLocked: isLocked,
                onToggle: {
                    toggleTool(tool.id)
                },
                onSummarizeToolOutput: onSummarizeToolOutput,
                onToast: onToast
            )

        case .browserHelp(let help):
            browserHelpCard(help, isInlineTimeline: true)

        case .notice(let id, let level, let text):
            if let pageDelta = chatStore.pageDeltasByID[id] {
                MacPageDeltaRow(
                    item: pageDelta,
                    isExpanded: expandedPageDeltaIDs.contains(id),
                    onToggle: {
                        let update = {
                            if expandedPageDeltaIDs.contains(id) {
                                expandedPageDeltaIDs.remove(id)
                            } else {
                                expandedPageDeltaIDs.insert(id)
                            }
                        }
                        if reduceMotion {
                            update()
                        } else {
                            withAnimation(.easeInOut(duration: 0.14)) {
                                update()
                            }
                        }
                    }
                )
            } else if let compaction = chatStore.compactionDetailsByID[id] {
                MacCompactionSummaryRow(
                    detail: compaction,
                    isLocked: isLocked,
                    onCopy: { value, toast in
                        copyToPasteboard(value, toastMessage: toast)
                    }
                )
            } else if chatStore.commandOutputIDs.contains(id) {
                MacCommandOutputRow(
                    text: text,
                    isLocked: isLocked,
                    onCopy: { value, toast in
                        copyToPasteboard(value, toastMessage: toast)
                    }
                )
            } else {
                noticeRow(level: level, text: text)
            }

        case .turnFooter(_, let stats):
            HStack(spacing: 6) {
                if stats.isError {
                    Image(systemName: "exclamationmark.triangle")
                        .font(.caption2)
                        .foregroundStyle(ChatPlatformColors.systemRed)
                }
                if let label = stats.compactLabel {
                    Text(label)
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(.secondary)
                }
                Spacer()
            }
            .padding(.top, 2)
        }
    }

    @ViewBuilder
    private func highlightedBodyRow(
        _ row: MacTranscriptBodyRow,
        turnHighlightIntensity: Double = 0,
        isFirstInTurnBody: Bool = false,
        isLastInTurnBody: Bool = false
    ) -> some View {
        let isItemHighlighted: Bool = {
            if case .timelineItem(let item) = row {
                return chatStore.highlightedTimelineItemID == item.id
            }
            return false
        }()
        let topRadius: CGFloat = isFirstInTurnBody ? 10 : 0
        let bottomRadius: CGFloat = isLastInTurnBody ? 10 : 0
        let turnShape = UnevenRoundedRectangle(
            topLeadingRadius: topRadius,
            bottomLeadingRadius: bottomRadius,
            bottomTrailingRadius: bottomRadius,
            topTrailingRadius: topRadius,
            style: .continuous
        )
        bodyRowView(row)
            .padding(.vertical, 4)
            .padding(.horizontal, isItemHighlighted ? 6 : (turnHighlightIntensity > 0.01 ? 6 : 0))
            .background {
                if isItemHighlighted {
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .fill(Color.accentColor.opacity(0.12))
                } else if turnHighlightIntensity > 0.01 {
                    turnShape
                        .fill(Color.accentColor.opacity(0.12 * turnHighlightIntensity))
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
            .id(row.id)
    }

    private func toggleToolGroup(_ id: String) {
        let update = {
            if expandedToolGroupIDs.contains(id) {
                expandedToolGroupIDs.remove(id)
            } else {
                expandedToolGroupIDs.insert(id)
            }
        }
        if reduceMotion {
            update()
        } else {
            withAnimation(.easeInOut(duration: 0.14)) {
                update()
            }
        }
    }

    private func toggleTool(_ id: String) {
        let update = {
            if expandedToolIDs.contains(id) {
                expandedToolIDs.remove(id)
            } else {
                expandedToolIDs.insert(id)
            }
        }
        if reduceMotion {
            update()
        } else {
            withAnimation(.easeInOut(duration: 0.14)) {
                update()
            }
        }
    }

    private func toggleThinking(_ id: String) {
        let update = {
            if expandedThinkingIDs.contains(id) {
                expandedThinkingIDs.remove(id)
            } else {
                expandedThinkingIDs.insert(id)
            }
        }
        if reduceMotion {
            update()
        } else {
            withAnimation(.easeInOut(duration: 0.14)) {
                update()
            }
        }
    }

    private func copyToPasteboard(_ text: String, toastMessage: String) {
        guard !isLocked else { return }
        if ChatPlatformClipboard.copy(text) {
            onToast(NativeToastPayload(kind: .clipboard, message: toastMessage))
        }
    }

    private func noticeRow(level: String, text: String) -> some View {
        let isError = level == "error"
        let isWarn = level == "warn"
        let iconTint: Color = isError
            ? ChatPlatformColors.systemRed
            : (isWarn ? ChatPlatformColors.systemOrange : .secondary)
        return HStack(alignment: .firstTextBaseline, spacing: 7) {
            Image(systemName: isError ? "exclamationmark.triangle" : "info.circle")
                .font(.caption)
                .foregroundStyle(iconTint)
            Text(text)
                .font(.callout)
                .foregroundStyle(isError ? ChatPlatformColors.systemRed : Color.secondary)
                .textSelection(.enabled)
            Spacer(minLength: 0)
        }
        .padding(.vertical, 2)
    }

    // MARK: - Inline Shared Browser Human-Help Handoff Card

    private var pendingBrowserHelpsDock: some View {
        VStack(spacing: 8) {
            ForEach(chatStore.pendingBrowserHelps) { help in
                browserHelpCard(help, isInlineTimeline: false)
            }
        }
    }

    @ViewBuilder
    private func browserHelpCard(
        _ help: NativeChatBrowserHelpRequest,
        isInlineTimeline: Bool
    ) -> some View {
        if help.isResolved {
            HStack(spacing: 6) {
                Image(systemName: "globe")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                Text(
                    help.resolvedOutcome == "done"
                        ? "Browser handoff completed"
                        : "Browser handoff cancelled"
                )
                .font(.callout)
                .foregroundStyle(.secondary)
                Spacer(minLength: 0)
            }
            .padding(.vertical, 2)
            .accessibilityElement(children: .combine)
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
                HStack(alignment: .top, spacing: 8) {
                    Image(systemName: "globe.badge.chevron.backward")
                        .font(.title3)
                        .foregroundStyle(ChatPlatformColors.systemOrange)
                    VStack(alignment: .leading, spacing: 2) {
                        HStack(spacing: 6) {
                            Text("Browser help needed")
                                .font(.subheadline.weight(.semibold))
                            if let badge = resolvedColorBadge {
                                ChatHostColorBadgePill(badge: badge, compact: true)
                            }
                        }
                        Text(help.reason)
                            .font(.callout)
                            .foregroundStyle(.secondary)
                    }
                    Spacer(minLength: 0)
                }
                HStack(spacing: 8) {
                    if let onOpenBrowser {
                        Button("Take Over Browser") {
                            guard AppLockPolicy.allowsNativeBrowserPresentation(isLocked: isLocked) else { return }
                            onOpenBrowser(browserReq)
                        }
                        .buttonStyle(.borderedProminent)
                        .controlSize(ChatPlatformCapabilities.isTouchPlatform ? .large : .regular)
                        .disabled(isLocked)
                        .accessibilityIdentifier("macNativeChat.browserHelp.takeOver.\(help.id)")

                        Button("Open Full Web") {
                            onOpenFullWebView(route)
                        }
                        .buttonStyle(.bordered)
                        .controlSize(ChatPlatformCapabilities.isTouchPlatform ? .large : .regular)
                        .disabled(isLocked)
                        .accessibilityIdentifier("macNativeChat.browserHelp.fullWeb.\(help.id)")
                    } else {
                        Button("Open Browser in Full Web") {
                            onOpenFullWebView(route)
                        }
                        .buttonStyle(.borderedProminent)
                        .controlSize(ChatPlatformCapabilities.isTouchPlatform ? .large : .regular)
                        .disabled(isLocked)
                    }
                    Spacer(minLength: 0)
                }
            }
            .padding(12)
            .background(
                ChatPlatformColors.controlBackground,
                in: RoundedRectangle(cornerRadius: 12, style: .continuous)
            )
            .overlay(
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .stroke(
                        ChatPlatformColors.separator.opacity(isIncreaseContrast ? 0.90 : (isInlineTimeline ? 0.55 : 0.70)),
                        lineWidth: isIncreaseContrast ? 1.25 : 0.75
                    )
            )
        }
    }

    // MARK: - Inline Native Approval Card (Neutral, Explicit Only, Zero Timers, PA-436)

    private var pendingApprovalsDock: some View {
        VStack(spacing: 8) {
            ForEach(chatStore.pendingApprovals) { approval in
                MacApprovalCardView(
                    approval: approval,
                    colorBadge: resolvedColorBadge,
                    isPlannerChat: target.isPlannerChat,
                    isCodingSession: target.isCodingSession,
                    isConnectedStream: chatStore.isConnectedStream,
                    isBusy: chatStore.inFlightApprovalIDs.contains(approval.id),
                    isLocked: isLocked,
                    onResolve: { choice in
                        submitApproval(approvalID: approval.id, choice: choice)
                    },
                    onSubmitQuestionAnswer: { answer in
                        submitQuestionAnswer(approvalID: approval.id, answer: answer)
                    },
                    onDeclineQuestion: { reason in
                        declineQuestion(approvalID: approval.id, reason: reason)
                    },
                    onOpenFullWeb: {
                        onOpenFullWebView(target.fullWebHashRoute)
                    },
                    onToast: onToast
                )
            }
        }
    }

    private func submitApproval(approvalID: String, choice: NativeChatApprovalChoice) {
        guard !isLocked else { return }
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

    private func submitQuestionAnswer(approvalID: String, answer: NativeChatQuestionAnswer) {
        guard !isLocked else { return }
        Task { @MainActor in
            let ok = await chatStore.submitQuestionAnswer(
                approvalID: approvalID,
                answer: answer,
                explicitUserAction: true,
                profile: profile
            )
            if ok {
                onApprovalResolved?(approvalID)
            }
        }
    }

    private func declineQuestion(approvalID: String, reason: String?) {
        guard !isLocked else { return }
        Task { @MainActor in
            let ok = await chatStore.declineQuestion(
                approvalID: approvalID,
                reason: reason,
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
                    .font(.caption.weight(.medium))
                    .foregroundStyle(.secondary)
                Text("Queued Follow-Ups (\(chatStore.queuedPrompts.count))")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.secondary)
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
        .background(
            ChatPlatformColors.controlBackground,
            in: RoundedRectangle(cornerRadius: 12, style: .continuous)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .stroke(
                    ChatPlatformColors.separator.opacity(isIncreaseContrast ? 0.9 : 0.65),
                    lineWidth: isIncreaseContrast ? 1.25 : 0.75
                )
        )
        .accessibilityIdentifier("macNativeChat.promptQueueCard")
    }

    private func queuedPromptRow(_ item: NativeQueuedPromptItem) -> some View {
        let canUp = chatStore.canMoveQueuedPrompt(itemID: item.id, direction: .up)
        let canDown = chatStore.canMoveQueuedPrompt(itemID: item.id, direction: .down)
        return VStack(alignment: .leading, spacing: 5) {
            HStack(alignment: .top, spacing: 8) {
                Text("#\(item.position)")
                    .font(.caption.monospacedDigit().weight(.semibold))
                    .foregroundStyle(.secondary)

                VStack(alignment: .leading, spacing: 2) {
                    Text(item.text.isEmpty ? "(Queued prompt)" : item.text)
                        .font(.callout)
                        .lineLimit(2)

                    if case .sessionServer(let treeRoot, let waitingForResume, let failedReason) = item.origin {
                        if let failedReason {
                            Text("Resume failed: \(failedReason)")
                                .font(.caption)
                                .foregroundStyle(ChatPlatformColors.systemRed)
                        } else if waitingForResume {
                            Text("Waiting for session resume in \(treeRoot)")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        } else if !treeRoot.isEmpty {
                            Text("Waiting on working tree: \(treeRoot)")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                    } else if item.hasMediaAttachments {
                        Text(
                            item.attachmentNames.isEmpty
                                ? "Includes attached image"
                                : "Attachments: \(item.attachmentNames.joined(separator: ", "))"
                        )
                        .font(.caption)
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
                            .chatPlatformTouchTarget()
                    }
                    .controlSize(ChatPlatformCapabilities.isTouchPlatform ? .regular : .mini)
                    .disabled(chatStore.isMutatingQueue || isLocked)
                    .help("Move up")
                    .accessibilityLabel("Move queued prompt up")
                }

                if canDown {
                    Button {
                        Task { @MainActor in
                            await chatStore.moveQueuedPrompt(itemID: item.id, direction: .down, profile: profile)
                        }
                    } label: {
                        Image(systemName: "arrow.down")
                            .chatPlatformTouchTarget()
                    }
                    .controlSize(ChatPlatformCapabilities.isTouchPlatform ? .regular : .mini)
                    .disabled(chatStore.isMutatingQueue || isLocked)
                    .help("Move down")
                    .accessibilityLabel("Move queued prompt down")
                }

                if item.canEdit {
                    Button {
                        editingQueuedDraftText = item.text
                        editingQueuedErrorMessage = nil
                        editingQueuedItem = item
                    } label: {
                        Text("Edit")
                            .chatPlatformTouchTarget()
                    }
                    .controlSize(ChatPlatformCapabilities.isTouchPlatform ? .regular : .mini)
                    .disabled(chatStore.isMutatingQueue || isLocked)
                }

                if item.canForceSend {
                    Button {
                        Task { @MainActor in
                            await chatStore.forceQueuedPrompt(itemID: item.id)
                        }
                    } label: {
                        Text("Send Anyway")
                            .chatPlatformTouchTarget()
                    }
                    .controlSize(ChatPlatformCapabilities.isTouchPlatform ? .regular : .mini)
                    .disabled(chatStore.isMutatingQueue || isLocked)
                }

                Spacer()

                Button(role: .destructive) {
                    Task { @MainActor in
                        await chatStore.cancelQueuedPrompt(itemID: item.id, profile: profile)
                    }
                } label: {
                    Text("Cancel")
                        .chatPlatformTouchTarget()
                }
                .controlSize(ChatPlatformCapabilities.isTouchPlatform ? .regular : .mini)
                .disabled(chatStore.isMutatingQueue || isLocked)
            }
        }
        .padding(8)
        .background(
            ChatPlatformColors.textBackground,
            in: RoundedRectangle(cornerRadius: 8, style: .continuous)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 8, style: .continuous)
                .stroke(ChatPlatformColors.separator.opacity(0.6), lineWidth: 0.5)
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
                        .stroke(ChatPlatformColors.separator, lineWidth: 1)
                )
                .onChange(of: editingQueuedDraftText) { _, _ in
                    if editingQueuedErrorMessage != nil {
                        editingQueuedErrorMessage = nil
                    }
                }
                .accessibilityIdentifier("macNativeChat.editQueuedPromptField")

            if let errorText = editingQueuedErrorMessage, !errorText.isEmpty {
                Text(errorText)
                    .font(.caption)
                    .foregroundStyle(.red)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("macNativeChat.editQueuedPromptError")
            }

            HStack {
                Spacer()
                Button("Cancel") {
                    if let shownError = editingQueuedErrorMessage,
                       chatStore.errorMessage == shownError {
                        chatStore.clearErrorMessage()
                    }
                    editingQueuedItem = nil
                    editingQueuedDraftText = ""
                    editingQueuedErrorMessage = nil
                }
                .keyboardShortcut(.escape, modifiers: [])

                Button("Save") {
                    let updated = editingQueuedDraftText.trimmingCharacters(in: .whitespacesAndNewlines)
                    let targetItem = item
                    guard !updated.isEmpty else { return }
                    editingQueuedErrorMessage = nil
                    Task { @MainActor in
                        let saved = await chatStore.editQueuedPrompt(
                            itemID: targetItem.id,
                            newText: updated,
                            profile: profile
                        )
                        guard !isLocked, !chatStore.requiresWebLogin else { return }
                        if saved {
                            editingQueuedItem = nil
                            editingQueuedDraftText = ""
                            editingQueuedErrorMessage = nil
                        } else {
                            // Keep the user's edit in the editor and show why it could not be queued.
                            editingQueuedErrorMessage = chatStore.errorMessage ?? "That prompt cannot be queued."
                        }
                    }
                }
                .buttonStyle(.borderedProminent)
                .disabled(
                    editingQueuedDraftText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                        || chatStore.isMutatingQueue
                        || isLocked
                )
                .accessibilityIdentifier("macNativeChat.saveQueuedPromptButton")
            }
        }
        .padding(16)
        .frame(
            minWidth: isCompactWidth ? nil : (ChatPlatformCapabilities.isTouchPlatform ? 320 : 440),
            idealWidth: isCompactWidth ? nil : 440,
            maxWidth: isCompactWidth ? .infinity : (ChatPlatformCapabilities.isTouchPlatform ? 560 : 440)
        )
        .frame(minHeight: 240)
        .chatPlatformAdaptiveSheetDetents()
    }

    // MARK: - One Rounded Floating Composer Field (PA-436, PA-449 Compact Adaptation)

    @ViewBuilder
    private var composerAttachControl: some View {
        let remainingAttachmentSlots = max(0, SharePayloadExtractor.maxAttachments - chatStore.stagedAttachments.count)
        let attachDisabled = !canAcceptComposerMedia || remainingAttachmentSlots <= 0
        if let customAttachButton {
            customAttachButton(attachDisabled, remainingAttachmentSlots)
        } else {
            Button {
                presentAttachmentPanel()
            } label: {
                Image(systemName: "paperclip")
                    .font(.body)
                    .foregroundStyle(
                        canAcceptComposerMedia
                            ? Color.secondary
                            : ChatPlatformColors.tertiaryLabel
                    )
                    .frame(
                        width: ChatPlatformCapabilities.minControlSize,
                        height: ChatPlatformCapabilities.minControlSize
                    )
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(attachDisabled)
            .help("Attach files (up to \(SharePayloadExtractor.maxAttachments), max \(SharePayloadExtractor.maxAttachmentBytes / (1024 * 1024)) MB each)")
            .accessibilityLabel("Attach files")
            .accessibilityIdentifier("macNativeChat.attachButton")
        }
    }

    @ViewBuilder
    private var composerRecentPromptsControl: some View {
        if !chatStore.promptHistoryEntries.isEmpty,
           AppLockPolicy.allowsPromptHistoryPickerPresentation(isLocked: isLocked) {
            MacComposerRecentPromptsButton(
                entries: chatStore.promptHistoryEntries,
                isDisabled: !canAcceptComposerMedia || isLocked,
                isPresented: $isHistoryPickerOpen,
                onSelectEntry: { entry in
                    historyNavigator.reset()
                    composerCaret = NativeInlineCompletionCaret.collapsedAtEnd(of: entry.text)
                    chatStore.draftText = entry.text
                    isComposerInputFocused = true
                    syncAutocompleteComposerContext()
                },
                onDeleteEntry: { entry in
                    chatStore.deletePromptHistoryEntry(entry, profile: profile)
                }
            )
        }
    }

    @ViewBuilder
    private var composerApprovalControl: some View {
        if !hidesComposerApprovalControl, let approvalMode = composerApprovalMode {
            MacComposerApprovalModeButton(
                presentation: approvalMode,
                availableModes: chatStore.availableModes,
                isDisabled: isLocked,
                externalOpenTrigger: approvalModePopoverOpenTrigger,
                onPickAgentMode: approvalMode.supportsModeSelection ? { modeID in
                    Task { @MainActor in
                        await chatStore.setAgentMode(modeID, profile: profile)
                    }
                } : nil,
                onOpenInspectorInfo: onOpenInspectorInfo
            )
            .layoutPriority(approvalMode.isWarning ? 2 : 1)
        }
    }

    @ViewBuilder
    private var composerModelControl: some View {
        if shouldShowModelPicker {
            MacComposerModelButton(
                models: chatStore.effectiveModels,
                currentModel: chatStore.currentModelInfo,
                currentModelID: chatStore.effectiveModelID,
                supportsEffort: chatStore.supportsEffortControl,
                currentEffort: chatStore.effectiveEffort,
                thinkingEnabled: chatStore.effectiveThinkingEnabled,
                isPlannerChat: target.isPlannerChat,
                isCodingSessionOrConversation: target.isCodingSession || target.isConversation,
                isDisabled: isModelPickerDisabled,
                externalOpenTrigger: modelPopoverOpenTrigger,
                onSelectModel: { modelValue in
                    Task { @MainActor in
                        await chatStore.setModel(modelValue, profile: profile)
                    }
                },
                onSelectEffort: { effort in
                    Task { @MainActor in
                        await chatStore.setEffort(effort, profile: profile)
                    }
                },
                onToggleThinking: {
                    Task { @MainActor in
                        await chatStore.toggleThinking(profile: profile)
                    }
                }
            )
            .layoutPriority(0)
        }
    }

    private var composerDictateControl: some View {
        Button {
            toggleDictation()
        } label: {
            Image(systemName: dictation.isListening ? "mic.fill" : "mic")
                .font(.body)
                .foregroundStyle(
                    dictation.isListening
                        ? ChatPlatformColors.systemRed
                        : (canAcceptComposerMedia ? Color.secondary : ChatPlatformColors.tertiaryLabel)
                )
                .frame(
                    width: ChatPlatformCapabilities.minControlSize,
                    height: ChatPlatformCapabilities.minControlSize
                )
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(!canAcceptComposerMedia || !dictation.isSupported)
        .help(dictation.isListening ? "Stop dictation" : "Dictate (prefers on-device speech recognition)")
        .accessibilityLabel(dictation.isListening ? "Stop dictation" : "Dictate")
        .accessibilityIdentifier("macNativeChat.dictateButton")
    }

    @ViewBuilder
    private var composerSendOrStopControl: some View {
        if chatStore.isResumingSession {
            ProgressView()
                .controlSize(.small)
                .frame(
                    width: ChatPlatformCapabilities.isTouchPlatform ? 44 : 24,
                    height: ChatPlatformCapabilities.isTouchPlatform ? 44 : 24
                )
                .help("Resuming session…")
                .accessibilityLabel("Resuming session")
        } else if chatStore.isStreaming && !chatStore.canSendCurrentDraft {
            Button {
                Task { @MainActor in
                    await chatStore.interrupt(profile: profile)
                }
            } label: {
                Image(systemName: "stop.circle.fill")
                    .font(ChatPlatformCapabilities.isTouchPlatform ? .title : .title2)
                    .foregroundStyle(ChatPlatformColors.systemRed)
                    .frame(
                        minWidth: ChatPlatformCapabilities.isTouchPlatform ? 44 : nil,
                        minHeight: ChatPlatformCapabilities.isTouchPlatform ? 44 : nil
                    )
                    .contentShape(Circle())
            }
            .buttonStyle(.plain)
            .help("Stop current turn")
            .accessibilityLabel("Stop")
            .accessibilityIdentifier("macNativeChat.interruptButton")
        } else {
            Button {
                submitDraftIfPossible()
            } label: {
                Image(systemName: "arrow.up.circle.fill")
                    .font(ChatPlatformCapabilities.isTouchPlatform ? .title : .title2)
                    .foregroundStyle(
                        chatStore.canSendCurrentDraft
                            ? Color.accentColor
                            : Color.secondary.opacity(0.35)
                    )
                    .frame(
                        minWidth: ChatPlatformCapabilities.isTouchPlatform ? 44 : nil,
                        minHeight: ChatPlatformCapabilities.isTouchPlatform ? 44 : nil
                    )
                    .contentShape(Circle())
            }
            .buttonStyle(.plain)
            .disabled(!chatStore.canSendCurrentDraft)
            .help(
                chatStore.canResumeInComposer
                    ? "Continue chat"
                    : (chatStore.isStreaming ? "Queue follow-up prompt" : "Send message")
            )
            .accessibilityLabel(
                chatStore.canResumeInComposer
                    ? "Continue chat"
                    : (chatStore.isStreaming ? "Queue follow-up" : "Send message")
            )
            .accessibilityIdentifier("macNativeChat.sendButton")
        }
    }

    private var floatingComposerField: some View {
        let shape = RoundedRectangle(cornerRadius: 18, style: .continuous)
        return VStack(alignment: .leading, spacing: isCompactWidth ? 4 : 8) {
            if !chatStore.stagedAttachments.isEmpty || !chatStore.pendingUploadedAttachmentIDs.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        if !chatStore.pendingUploadedAttachmentIDs.isEmpty {
                            let count = chatStore.pendingUploadedAttachmentIDs.count
                            HStack(spacing: 5) {
                                Image(systemName: "paperclip")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                                Text(count == 1 ? "1 uploaded attachment" : "\(count) uploaded attachments")
                                    .font(.caption)
                                    .lineLimit(1)
                                Button {
                                    chatStore.clearPendingUploadedAttachments()
                                } label: {
                                    Image(systemName: "xmark")
                                        .font(.caption2)
                                        .foregroundStyle(.secondary)
                                        .chatPlatformTouchTarget()
                                }
                                .buttonStyle(.plain)
                                .accessibilityLabel("Remove uploaded attachments")
                            }
                            .padding(.leading, 8)
                            .padding(.trailing, ChatPlatformCapabilities.isTouchPlatform ? 0 : 8)
                            .padding(.vertical, ChatPlatformCapabilities.isTouchPlatform ? 0 : 4)
                            .background(
                                Color.primary.opacity(colorScheme == .dark ? 0.08 : 0.05),
                                in: RoundedRectangle(cornerRadius: 8, style: .continuous)
                            )
                            .overlay(
                                RoundedRectangle(cornerRadius: 8, style: .continuous)
                                    .stroke(ChatPlatformColors.separator.opacity(0.6), lineWidth: 0.6)
                            )
                        }
                        ForEach(chatStore.stagedAttachments) { item in
                            HStack(spacing: 5) {
                                Image(systemName: item.systemImage)
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                                Text(item.fileName)
                                    .font(.caption)
                                    .lineLimit(1)
                                Button {
                                    chatStore.removeAttachment(id: item.id)
                                } label: {
                                    Image(systemName: "xmark")
                                        .font(.caption2)
                                        .foregroundStyle(.secondary)
                                        .chatPlatformTouchTarget()
                                }
                                .buttonStyle(.plain)
                                .accessibilityLabel("Remove \(item.fileName)")
                            }
                            .padding(.leading, 8)
                            .padding(.trailing, ChatPlatformCapabilities.isTouchPlatform ? 0 : 8)
                            .padding(.vertical, ChatPlatformCapabilities.isTouchPlatform ? 0 : 4)
                            .background(
                                Color.primary.opacity(colorScheme == .dark ? 0.08 : 0.05),
                                in: RoundedRectangle(cornerRadius: 8, style: .continuous)
                            )
                            .overlay(
                                RoundedRectangle(cornerRadius: 8, style: .continuous)
                                    .stroke(ChatPlatformColors.separator.opacity(0.6), lineWidth: 0.6)
                            )
                        }
                    }
                }
            }

            if ChatPlatformCapabilities.isTouchPlatform,
               let activeCompletion = chatStore.inlineCompletion,
               !isLocked,
               supportsComposerInput {
                MacComposerInlineCompletionBar(
                    completion: activeCompletion,
                    currentTextIsEmpty: chatStore.draftText.isEmpty,
                    onAcceptFull: {
                        _ = handleInlineCompletionKey(.acceptAll)
                    },
                    onAcceptWord: {
                        _ = handleInlineCompletionKey(.acceptWord)
                    },
                    onDismiss: {
                        _ = handleInlineCompletionKey(.dismiss)
                    }
                )
            }

            ChatPlatformComposerTextInput(
                placeholder: composerPlaceholder,
                text: $chatStore.draftText,
                inlineCompletion: chatStore.inlineCompletion,
                isDisabled: !canAcceptComposerMedia,
                isLocked: isLocked || !supportsComposerInput,
                isFocused: $isComposerInputFocused,
                isSlashPickerOpen: isSlashPickerVisible,
                isMentionPickerOpen: isMentionPickerVisible && !filteredMentionFiles.isEmpty,
                isHistoryPickerOpen: isHistoryPickerOpen,
                isInHistoryRecall: historyNavigator.index != nil,
                onSubmit: {
                    submitDraftIfPossible()
                },
                onSlashKey: { action in
                    handleSlashPickerKey(action)
                },
                onMentionKey: { action in
                    handleMentionPickerKey(action)
                },
                onHistoryKey: { action in
                    handlePromptHistoryKey(action)
                },
                onCompletionKey: { action in
                    handleInlineCompletionKey(action)
                },
                onSelectionAndCompositionChanged: { caret, composing in
                    composerCaret = caret
                    isComposerComposing = composing
                    syncAutocompleteComposerContext()
                }
            )

            switch composerLayoutMode {
            case .singleRow:
                HStack(alignment: .center, spacing: isCompactWidth ? 2 : 8) {
                    composerAttachControl
                    composerRecentPromptsControl
                    if !hidesComposerApprovalControl {
                        composerApprovalControl
                    }
                    composerModelControl
                    Spacer(minLength: isCompactWidth ? 2 : 8)
                    composerDictateControl
                    composerSendOrStopControl
                }

            case .twoRowInlineChips:
                VStack(alignment: .leading, spacing: 2) {
                    if composerApprovalMode != nil || shouldShowModelPicker {
                        MacCompactChipWrapLayout(horizontalSpacing: 6, verticalSpacing: 2) {
                            composerApprovalControl
                            composerModelControl
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                    }

                    HStack(alignment: .center, spacing: 8) {
                        composerAttachControl
                        composerRecentPromptsControl
                        Spacer(minLength: 8)
                        composerDictateControl
                        composerSendOrStopControl
                    }
                }

            case .twoRowStackedChips:
                VStack(alignment: .leading, spacing: 2) {
                    if composerApprovalMode != nil || shouldShowModelPicker {
                        VStack(alignment: .leading, spacing: 0) {
                            composerApprovalControl
                            composerModelControl
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                    }

                    HStack(alignment: .center, spacing: 8) {
                        composerAttachControl
                        composerRecentPromptsControl
                        Spacer(minLength: 8)
                        composerDictateControl
                        composerSendOrStopControl
                    }
                }
            }
        }
        .padding(.horizontal, isCompactWidth ? 10 : 14)
        .padding(.top, isCompactWidth ? 8 : 12)
        .padding(.bottom, isCompactWidth ? 6 : 10)
        .background {
            GeometryReader { geo in
                Color.clear
                    .onChange(of: Double(geo.size.width), initial: true) { _, newWidth in
                        if newWidth.isFinite && newWidth > 1 && abs(newWidth - composerAvailableWidth) > 1 {
                            composerAvailableWidth = newWidth
                        }
                    }
            }
            .allowsHitTesting(false)
        }
        .background {
            ZStack {
                floatingComposerSurface(shape: shape)
                ChatPlatformComposerKeyMonitor(
                    isLocked: isLocked || !supportsComposerInput,
                    isComposerFocused: isComposerInputFocused,
                    isSlashPickerOpen: isSlashPickerVisible,
                    isMentionPickerOpen: isMentionPickerVisible && !filteredMentionFiles.isEmpty,
                    isHistoryPickerOpen: isHistoryPickerOpen,
                    isInHistoryRecall: historyNavigator.index != nil,
                    inlineCompletion: chatStore.inlineCompletion,
                    onSlashKey: { action in
                        handleSlashPickerKey(action)
                    },
                    onMentionKey: { action in
                        handleMentionPickerKey(action)
                    },
                    onHistoryKey: { action in
                        handlePromptHistoryKey(action)
                    },
                    onCompletionKey: { action in
                        handleInlineCompletionKey(action)
                    }
                )
                .allowsHitTesting(false)
            }
        }
        .overlay {
            shape.stroke(
                ChatPlatformColors.separator.opacity(
                    isIncreaseContrast ? 0.95 : (colorScheme == .dark ? 0.55 : 0.45)
                ),
                lineWidth: isIncreaseContrast ? 1.25 : 0.75
            )
        }
        .shadow(
            color: .black.opacity(
                reduceTransparency ? 0.08 : (colorScheme == .dark ? 0.28 : 0.08)
            ),
            radius: 12,
            x: 0,
            y: 4
        )
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("macNativeChat.composerField")
    }

    /// Floating composer backdrop: Liquid Glass on macOS 26 (floating control over
    /// scrollable content), standard `.regularMaterial` on macOS 14/15, and solid
    /// `controlBackgroundColor` under Reduce Transparency.
    @ViewBuilder
    private func floatingComposerSurface(shape: RoundedRectangle) -> some View {
        ChatFloatingComposerSurface(
            shape: shape,
            reduceTransparency: reduceTransparency
        )
    }

    /// Floating "Latest" jump-to-bottom capsule button rendered over the transcript
    /// strictly when scrolled away from the end (PA-439 Part 1).
    private func latestJumpButton(proxy: ScrollViewProxy) -> some View {
        Button {
            isTranscriptPinnedToBottom = true
            scrollToBottomTrigger &+= 1
            // On touch platforms, `ChatPlatformScrollTracker` cancels momentum deceleration
            // and re-anchors strictly through SwiftUI's `proxy.scrollTo` (`onReanchorBottom`)
            // so a `LazyVStack` never jumps to an estimated `maxY` with blank rows.
            if !ChatPlatformCapabilities.isTouchPlatform {
                if reduceMotion {
                    proxy.scrollTo("macNativeChat.bottomAnchor", anchor: .bottom)
                } else {
                    withAnimation(.easeOut(duration: 0.2)) {
                        proxy.scrollTo("macNativeChat.bottomAnchor", anchor: .bottom)
                    }
                }
            }
        } label: {
            HStack(spacing: 5) {
                Image(systemName: "arrow.down")
                    .font(.caption.weight(.semibold))
                Text("Latest")
                    .font(.callout.weight(.medium))
            }
            .foregroundStyle(.primary)
            .padding(.horizontal, ChatPlatformCapabilities.isTouchPlatform ? 16 : 12)
            .padding(.vertical, ChatPlatformCapabilities.isTouchPlatform ? 10 : 6)
            .frame(minHeight: ChatPlatformCapabilities.isTouchPlatform ? 44 : nil)
            .background {
                floatingCapsuleSurface
            }
            .overlay(
                Capsule().stroke(
                    ChatPlatformColors.separator.opacity(isIncreaseContrast ? 0.90 : 0.55),
                    lineWidth: isIncreaseContrast ? 1.25 : 0.75
                )
            )
            .shadow(
                color: .black.opacity(reduceTransparency ? 0.08 : (colorScheme == .dark ? 0.30 : 0.10)),
                radius: 8,
                x: 0,
                y: 3
            )
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .chatPlatformPointerEffect(lift: true, in: Capsule())
        .help("Jump to the latest output")
        .accessibilityLabel("Jump to latest")
        .accessibilityIdentifier("macNativeChat.latestButton")
    }

    @ViewBuilder
    private var floatingCapsuleSurface: some View {
        ChatFloatingCapsuleSurface(reduceTransparency: reduceTransparency)
    }

    private var composerPlaceholder: String {
        if chatStore.isResumingSession {
            return "Resuming session…"
        }
        if target.isCodingSession || target.isConversation {
            switch chatStore.resumeState {
            case .bootResuming(let reason):
                return reason ?? "Resuming session after server restart…"
            case .loadingMetadata:
                return "Loading session…"
            case .cannotResume(let reason):
                return reason
            case .canResume:
                return "Continue \(target.displayTitle)…"
            case .live:
                break
            }
        }
        if dictation.isListening {
            return "Listening…"
        }
        if chatStore.isStreaming {
            return target.isPlannerChat ? "Queue follow-up message…" : "Queue follow-up after turn…"
        }
        return "Message \(target.displayTitle)…"
    }

    private func submitDraftIfPossible() {
        guard !isLocked else { return }
        if isSlashPickerVisible {
            let cmds = filteredSlashCommands
            if slashPickerSelectedIndex >= 0 && slashPickerSelectedIndex < cmds.count {
                let candidate = cmds[slashPickerSelectedIndex]
                if !candidate.isTerminalOnly {
                    pickSlashCommand(candidate)
                    return
                }
            }
        }
        if isMentionPickerVisible {
            let files = filteredMentionFiles
            if mentionPickerSelectedIndex >= 0 && mentionPickerSelectedIndex < files.count {
                pickMentionFile(files[mentionPickerSelectedIndex])
                return
            }
        }
        guard chatStore.canSendCurrentDraft else { return }
        dictation.stop()
        if handleSlashCommandIfIntercepted() {
            return
        }
        isTranscriptPinnedToBottom = true
        scrollToBottomTrigger &+= 1
        historyNavigator.reset()
        isHistoryPickerOpen = false
        Task { @MainActor in
            await chatStore.sendDraft(profile: profile)
        }
    }

    // MARK: - Slash Command Picking, Keyboard Navigation & Local Interception (PA-439 Part 4)

    private func pickSlashCommand(_ cmd: NativeSlashCommandInfo) {
        let family = NativeSlashCommandEngine.canonicalAgentFamily(chatStore.effectiveAgentID)
        let skillPrefix = (family == "codex") ? "$" : "/"
        guard let picked = NativeSlashCommandEngine.pickText(for: cmd, skillPrefix: skillPrefix) else {
            return
        }
        slashPickerDismissedFragment = nil
        chatStore.draftText = picked
    }

    private func handleSlashPickerKey(_ action: ChatComposerKeyAction.Picker) -> Bool {
        let cmds = filteredSlashCommands
        guard !cmds.isEmpty else { return false }
        let selectableIndices = cmds.indices.filter { !cmds[$0].isTerminalOnly }

        switch action {
        case .dismiss:
            slashPickerDismissedFragment = activeSlashFragment
            return true
        case .moveUp:
            guard !selectableIndices.isEmpty else { return true }
            if let pos = selectableIndices.firstIndex(of: slashPickerSelectedIndex) {
                let prev = (pos - 1 + selectableIndices.count) % selectableIndices.count
                slashPickerSelectedIndex = selectableIndices[prev]
            } else {
                slashPickerSelectedIndex = selectableIndices.last ?? 0
            }
            return true
        case .moveDown:
            guard !selectableIndices.isEmpty else { return true }
            if let pos = selectableIndices.firstIndex(of: slashPickerSelectedIndex) {
                let next = (pos + 1) % selectableIndices.count
                slashPickerSelectedIndex = selectableIndices[next]
            } else {
                slashPickerSelectedIndex = selectableIndices.first ?? 0
            }
            return true
        case .confirm:
            guard slashPickerSelectedIndex >= 0 && slashPickerSelectedIndex < cmds.count else {
                return false
            }
            let chosen = cmds[slashPickerSelectedIndex]
            guard !chosen.isTerminalOnly else { return true }
            pickSlashCommand(chosen)
            return true
        }
    }

    private func pickMentionFile(_ filePath: String) {
        mentionPickerDismissedFragment = nil
        mentionPickerSelectedIndex = 0
        chatStore.draftText = NativeFileMentionEngine.applyMentionPick(
            composerText: chatStore.draftText,
            filePath: filePath
        )
    }

    private func handleMentionPickerKey(_ action: ChatComposerKeyAction.Picker) -> Bool {
        let files = filteredMentionFiles
        guard !files.isEmpty else { return false }

        switch action {
        case .dismiss:
            mentionPickerDismissedFragment = activeMentionFragment
            return true
        case .moveUp:
            mentionPickerSelectedIndex = (mentionPickerSelectedIndex - 1 + files.count) % files.count
            return true
        case .moveDown:
            mentionPickerSelectedIndex = (mentionPickerSelectedIndex + 1) % files.count
            return true
        case .confirm:
            guard mentionPickerSelectedIndex >= 0 && mentionPickerSelectedIndex < files.count else {
                return false
            }
            pickMentionFile(files[mentionPickerSelectedIndex])
            return true
        }
    }

    private func handlePromptHistoryKey(_ action: ChatComposerKeyAction.History) -> Bool {
        let history = chatStore.sentPromptHistory
        let result: NativePromptHistoryStepResult
        switch action {
        case .previous:
            result = historyNavigator.stepPrevious(
                currentDraft: chatStore.draftText,
                history: history
            )
        case .next:
            result = historyNavigator.stepNext(history: history)
        }
        if let nextDraft = result.nextDraft {
            chatStore.draftText = nextDraft
        }
        return result.consumed
    }

    /// Intercepts local, Full-Web-only, and terminal-only slash commands BEFORE sending or
    /// resuming so they are NEVER sent to the agent as plain text. Returns `true` if handled.
    private func handleSlashCommandIfIntercepted() -> Bool {
        let trimmed = chatStore.draftText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.hasPrefix("/") else { return false }

        let hasAnyAttachments = !chatStore.stagedAttachments.isEmpty || !chatStore.pendingUploadedAttachmentIDs.isEmpty
        let result: NativeSlashCommandInterceptResult
        if target.isPlannerChat {
            result = NativeSlashCommandEngine.interceptPlannerChatSend(
                text: trimmed,
                hasAttachments: hasAnyAttachments,
                isBusy: chatStore.isStreaming
            )
        } else {
            result = NativeSlashCommandEngine.interceptCodingSessionSend(
                text: trimmed,
                hasAttachments: hasAnyAttachments,
                agentID: chatStore.effectiveAgentID,
                sessionAlive: chatStore.sessionIsLive,
                bootResuming: chatStore.isBootResuming,
                artifactsSupported: chatStore.artifactsSupported,
                hasArtifacts: chatStore.artifactsTotalCount > 0,
                effectiveCommands: slashCommandResolution.commands
            )
        }

        switch result {
        case .passThrough:
            return false

        case .nativeArtifact:
            chatStore.discardCurrentDraft()
            if let onOpenArtifacts {
                onOpenArtifacts()
            } else {
                chatStore.setLocalCommandNotice("Open View Artifacts from the toolbar More menu.")
            }
            return true

        case .nativeModelPicker(let query):
            chatStore.discardCurrentDraft()
            let cleanQuery = query.trimmingCharacters(in: .whitespacesAndNewlines)
            if cleanQuery.isEmpty {
                modelPopoverOpenTrigger &+= 1
            } else if let match = matchModel(query: cleanQuery, in: chatStore.effectiveModels) {
                Task { @MainActor in
                    await chatStore.setModel(match.value, profile: profile)
                    onToast(NativeToastPayload(kind: .info, message: "Model: \(match.displayName)"))
                }
            } else {
                chatStore.setLocalCommandNotice("No model matched \"\(cleanQuery)\". Choose a model from the picker.")
                modelPopoverOpenTrigger &+= 1
            }
            return true

        case .nativeModePicker(let query):
            chatStore.discardCurrentDraft()
            let cleanQuery = query.trimmingCharacters(in: .whitespacesAndNewlines)
            if cleanQuery.isEmpty {
                if hidesComposerApprovalControl, let onOpenApprovalMode {
                    onOpenApprovalMode()
                } else {
                    approvalModePopoverOpenTrigger &+= 1
                }
            } else if let match = chatStore.availableModes.first(where: {
                $0.id.caseInsensitiveCompare(cleanQuery) == .orderedSame
                    || $0.name.caseInsensitiveCompare(cleanQuery) == .orderedSame
            }) {
                Task { @MainActor in
                    await chatStore.setAgentMode(match.id, profile: profile)
                    onToast(NativeToastPayload(kind: .info, message: "Mode: \(match.name)"))
                }
            } else {
                chatStore.setLocalCommandNotice("Unknown mode \"\(cleanQuery)\". Choose from the approval mode popover.")
                if hidesComposerApprovalControl, let onOpenApprovalMode {
                    onOpenApprovalMode()
                } else {
                    approvalModePopoverOpenTrigger &+= 1
                }
            }
            return true

        case .nativeCopyLastReply:
            chatStore.discardCurrentDraft()
            if let reply = chatStore.lastAssistantReplyText {
                copyToPasteboard(reply, toastMessage: "Copied last reply")
            } else {
                chatStore.setLocalCommandNotice("No assistant reply to copy yet.")
            }
            return true

        case .nativeExportMarkdown(let filenameArg):
            chatStore.discardCurrentDraft()
            exportTranscriptMarkdown(customFilename: filenameArg)
            return true

        case .nativeNewSession:
            chatStore.discardCurrentDraft()
            let cwd = chatStore.sessionMetadata?.cwd ?? chatStore.conversationMetadata?.cwd
            if let onRequestNewSession {
                onRequestNewSession(target.hostID, cwd)
            } else {
                chatStore.setLocalCommandNotice("Use New Session in the toolbar to start a fresh session.")
            }
            return true

        case .nativePlannerClear:
            Task { @MainActor in
                let ok = await chatStore.executePlannerClear(profile: profile)
                if ok {
                    onToast(NativeToastPayload(kind: .info, message: "Conversation cleared"))
                }
            }
            return true

        case .nativePlannerCompact(let focus):
            Task { @MainActor in
                _ = await chatStore.executePlannerCompact(focus: focus, profile: profile)
            }
            return true

        case .nativePlannerMcp:
            Task { @MainActor in
                _ = await chatStore.executePlannerMcp(profile: profile)
            }
            return true

        case .nativePlannerAttach:
            chatStore.discardCurrentDraft()
            presentAttachmentPanel()
            return true

        case .serverLocalCommand(let name, let args):
            isTranscriptPinnedToBottom = true
            scrollToBottomTrigger &+= 1
            Task { @MainActor in
                let ok = await chatStore.sendLocalCommand(name: name, args: args)
                if !ok && chatStore.errorMessage == nil {
                    chatStore.setLocalCommandNotice("Could not run /\(name) — session is not connected.")
                }
            }
            return true

        case .fullWebOnly(_, let reason), .terminalOnly(_, let reason), .blocked(_, let reason):
            chatStore.setLocalCommandNotice(reason)
            return true
        }
    }

    private func matchModel(query: String, in models: [NativeChatModelInfo]) -> NativeChatModelInfo? {
        let lower = query.lowercased()
        if let exact = models.first(where: {
            $0.value.lowercased() == lower
                || $0.displayName.lowercased() == lower
                || $0.resolvedModel?.lowercased() == lower
        }) {
            return exact
        }
        return models.first(where: {
            $0.value.lowercased().contains(lower) || $0.displayName.lowercased().contains(lower)
        })
    }

    private func exportTranscriptMarkdown(customFilename: String?) {
        guard !isLocked else { return }
        let markdown = NativeChatTranscriptExporter.toMarkdown(
            title: target.displayTitle,
            timeline: chatStore.timeline,
            compactionSummaries: chatStore.compactionDetailsByID,
            commandOutputIDs: chatStore.commandOutputIDs,
            pageDeltaIDs: Set(chatStore.pageDeltasByID.keys)
        )
        guard !markdown.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            chatStore.setLocalCommandNotice("Nothing to export yet.")
            return
        }
        let suggested = FilenameSanitizer.sanitize(
            NativeChatTranscriptExporter.suggestedFilename(
                title: target.displayTitle,
                customArg: customFilename
            )
        )
        ChatPlatformFilePanels.presentSaveMarkdown(
            suggestedFilename: suggested,
            markdown: markdown,
            isLockedProvider: { isLocked },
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

    // MARK: - Attachments (Platform File Picker + Validated Drag-and-Drop)

    private func presentAttachmentPanel() {
        guard canAcceptComposerMedia else { return }
        let remaining = max(0, SharePayloadExtractor.maxAttachments - chatStore.stagedAttachments.count)
        guard remaining > 0 else { return }

        ChatPlatformFilePanels.presentOpenFiles(
            remaining: remaining,
            isLockedProvider: { isLocked },
            onPicked: { urls in
                guard !urls.isEmpty else { return }
                guard !isLocked else {
                    for url in urls {
                        ChatPlatformFilePanels.cleanupTemporaryPickedFile(at: url)
                    }
                    return
                }
                let selected = Array(urls.prefix(remaining))
                let overflow = Array(urls.dropFirst(remaining))
                for url in overflow {
                    ChatPlatformFilePanels.cleanupTemporaryPickedFile(at: url)
                }
                let truncatedCount = overflow.count
                attachmentLoadTask?.cancel()
                attachmentLoadTask = Task { @MainActor in
                    defer { attachmentLoadTask = nil }
                    let loaded = await Task.detached(priority: .userInitiated) {
                        selected.map { Self.readPickedFileAttachment(url: $0) }
                    }.value
                    guard !Task.isCancelled, !isLocked else { return }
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
        )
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
        defer {
            ChatPlatformFilePanels.cleanupTemporaryPickedFile(at: url)
        }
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

// MARK: - Calm Plain Activity Rows (Thinking, Single Tool, Grouped Tools, PA-436)

private struct MacThinkingActivityRow: View {
    let id: String
    let text: String
    let isStreaming: Bool
    let isExpanded: Bool
    let isLocked: Bool
    let onToggle: () -> Void
    let onToast: (NativeToastPayload) -> Void

    @State private var isHovered = false

    private var accessibilityText: String {
        MacTranscriptActivityFormatter.thinkingAccessibilityLabel(
            isStreaming: isStreaming,
            isExpanded: isExpanded
        )
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                Button(action: onToggle) {
                    HStack(spacing: 6) {
                        Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(.secondary)
                            .frame(width: 10, alignment: .center)
                        if isStreaming {
                            ProgressView()
                                .controlSize(.mini)
                        }
                        Text(isStreaming ? "Thinking…" : "Thought process")
                            .font(.callout)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                        Spacer(minLength: 4)
                    }
                    .chatPlatformTouchTarget()
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(accessibilityText)
                .accessibilityIdentifier("macNativeChat.thinkingLine.\(id)")

                if isExpanded && !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    MacChatCopyButton(
                        text: text,
                        label: "Copy thought process",
                        toastMessage: "Copied thought process",
                        isParentHovered: isHovered,
                        isDisabled: isLocked,
                        accessibilityID: "macNativeChat.copyThinking.\(id)",
                        onToast: onToast
                    )
                }
            }
            .padding(.vertical, 2)

            if isExpanded {
                HStack(alignment: .top, spacing: 10) {
                    Rectangle()
                        .fill(ChatPlatformColors.separator.opacity(0.65))
                        .frame(width: 1.5)
                        .padding(.leading, 4)

                    ScrollView(.vertical) {
                        Text(text)
                            .font(.callout)
                            .lineSpacing(3)
                            .foregroundStyle(.secondary)
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .frame(maxHeight: 220)
                }
                .padding(.bottom, 2)
            }
        }
        .onHover { hovering in
            isHovered = hovering
        }
    }
}

private struct MacToolGroupActivityRow: View {
    let group: MacTranscriptToolGroup
    let isExpanded: Bool
    let expandedToolIDs: Set<String>
    let highlightedTimelineID: String?
    let isLocked: Bool
    let onToggleGroup: () -> Void
    let onToggleTool: (String) -> Void
    var onSummarizeToolOutput: ((NativeChatToolCallItem, String) -> Void)? = nil
    let onToast: (NativeToastPayload) -> Void

    private var accessibilityText: String {
        MacTranscriptActivityFormatter.toolGroupAccessibilityLabel(
            group,
            isExpanded: isExpanded
        )
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Button(action: onToggleGroup) {
                HStack(spacing: 6) {
                    Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(.secondary)
                        .frame(width: 10, alignment: .center)
                    Text(group.summaryText)
                        .font(.callout)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                        .truncationMode(.tail)
                    Spacer(minLength: 4)
                }
                .padding(.vertical, 2)
                .chatPlatformTouchTarget()
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(accessibilityText)
            .accessibilityIdentifier("macNativeChat.toolGroup.\(group.id)")

            if isExpanded {
                VStack(alignment: .leading, spacing: 2) {
                    ForEach(group.tools) { tool in
                        let timelineID = "tool:\(tool.id)"
                        let isHighlighted = highlightedTimelineID == timelineID
                        MacSingleToolActivityRow(
                            tool: tool,
                            isExpanded: expandedToolIDs.contains(tool.id),
                            isLocked: isLocked,
                            onToggle: { onToggleTool(tool.id) },
                            onSummarizeToolOutput: onSummarizeToolOutput,
                            onToast: onToast
                        )
                        .padding(.horizontal, isHighlighted ? 6 : 0)
                        .padding(.vertical, isHighlighted ? 2 : 0)
                        .background {
                            if isHighlighted {
                                RoundedRectangle(cornerRadius: 8, style: .continuous)
                                    .fill(Color.accentColor.opacity(0.12))
                            }
                        }
                        .overlay {
                            if isHighlighted {
                                RoundedRectangle(cornerRadius: 8, style: .continuous)
                                    .stroke(Color.accentColor.opacity(0.6), lineWidth: 1.5)
                            }
                        }
                        .id(timelineID)
                    }
                }
                .padding(.leading, 16)
                .padding(.top, 2)
            }
        }
    }
}

private struct MacSingleToolActivityRow: View {
    let tool: NativeChatToolCallItem
    let isExpanded: Bool
    let isLocked: Bool
    let onToggle: () -> Void
    var onSummarizeToolOutput: ((NativeChatToolCallItem, String) -> Void)? = nil
    let onToast: (NativeToastPayload) -> Void

    @State private var isHovered = false

    private var isFailure: Bool {
        tool.status == .error || tool.status == .denied
    }

    private var titleText: String {
        MacTranscriptActivityFormatter.singleToolTitle(tool)
    }

    private var statusLabel: String? {
        MacTranscriptActivityFormatter.visibleStatusText(for: tool.status)
    }

    private var lineColor: Color {
        isFailure ? ChatPlatformColors.systemRed : .secondary
    }

    private var accessibilityText: String {
        MacTranscriptActivityFormatter.toolAccessibilityLabel(tool, isExpanded: isExpanded)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                Button(action: onToggle) {
                    HStack(spacing: 6) {
                        Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(lineColor)
                            .frame(width: 10, alignment: .center)

                        if tool.status == .running {
                            ProgressView()
                                .controlSize(.mini)
                        }

                        Text(titleText)
                            .font(.callout)
                            .foregroundStyle(lineColor)
                            .lineLimit(1)
                            .truncationMode(.tail)

                        if let statusLabel {
                            Text(statusLabel)
                                .font(.caption.weight(.medium))
                                .foregroundStyle(ChatPlatformColors.systemRed)
                        }

                        Spacer(minLength: 4)
                    }
                    .chatPlatformTouchTarget()
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(accessibilityText)
                .accessibilityIdentifier("macNativeChat.toolLine.\(tool.id)")

                MacChatCopyButton(
                    textProvider: { NativeChatCopyFormatter.toolCallText(tool) },
                    label: "Copy tool call",
                    toastMessage: "Copied tool call",
                    isParentHovered: isHovered,
                    isDisabled: isLocked,
                    accessibilityID: "macNativeChat.copyTool.\(tool.id)",
                    onToast: onToast
                )
            }
            .padding(.vertical, 2)

            if isExpanded {
                HStack(alignment: .top, spacing: 10) {
                    Rectangle()
                        .fill(
                            isFailure
                                ? ChatPlatformColors.systemRed.opacity(0.45)
                                : ChatPlatformColors.separator.opacity(0.65)
                        )
                        .frame(width: 1.5)
                        .padding(.leading, 4)

                    VStack(alignment: .leading, spacing: 6) {
                        if let filePath = tool.filePath, !filePath.isEmpty {
                            Text(filePath)
                                .font(.caption.monospaced())
                                .foregroundStyle(.secondary)
                                .textSelection(.enabled)
                        }
                        if let input = tool.inputPreview, !input.isEmpty {
                            Text("Input: \(input)")
                                .font(.caption.monospaced())
                                .foregroundStyle(.secondary)
                                .textSelection(.enabled)
                        }
                        if let output = tool.outputPreview, !output.isEmpty {
                            ScrollView(.vertical) {
                                Text(output)
                                    .font(.caption.monospaced())
                                    .foregroundStyle(tool.status == .error ? ChatPlatformColors.systemRed : Color.primary)
                                    .textSelection(.enabled)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                            }
                            .frame(maxHeight: 220)

                            if let onSummarizeToolOutput,
                               !isLocked,
                               OnDeviceSummaryPolicy.isToolOutputEligibleForSummary(
                                   status: tool.status,
                                   outputPreview: output
                               ) {
                                Button {
                                    onSummarizeToolOutput(tool, output)
                                } label: {
                                    Label("Summarize Error Log On Device", systemImage: "sparkles")
                                        .font(.caption.weight(.semibold))
                                }
                                .buttonStyle(.bordered)
                                .controlSize(.small)
                                .chatPlatformTouchTarget()
                                .accessibilityIdentifier("macNativeChat.toolSummarize.\(tool.id)")
                            }
                        }
                        if let resultImage = tool.resultImage {
                            MacChatInlineBase64ImageView(
                                inlineImage: resultImage,
                                cacheKey: "tool:\(tool.id)",
                                altText: "Image returned by \(tool.name)",
                                filename: resultImage.preferredFilename(prefix: tool.name),
                                maxHeight: 280,
                                isLocked: isLocked
                            )
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                .padding(.bottom, 2)
            }
        }
        .onHover { hovering in
            isHovered = hovering
        }
    }
}

// MARK: - Assistant Markdown Message Block & Single-Fill Code Blocks (PA-436)

private struct MacAssistantMessageBlockView: View {
    let id: String
    let text: String
    let isStreaming: Bool
    let isInterim: Bool
    let isLocked: Bool
    let profile: ServerProfile
    let target: FastPathTargetSelection
    let cookieProvider: SessionCookieProvider
    let onCopyRaw: (String, String) -> Void
    let onToast: (NativeToastPayload) -> Void

    @State private var isHovered = false

    var body: some View {
        let segments = NativeChatRichMarkdownSplitter.parseBlocks(text, isStreaming: isStreaming)
        let baseFont: Font = isInterim ? .callout : .body
        let baseCodeFont: Font = isInterim ? .caption.monospaced() : .callout.monospaced()
        let baseColor: Color = isInterim ? .secondary : .primary

        VStack(alignment: .leading, spacing: 0) {
            ForEach(Array(segments.enumerated()), id: \.offset) { idx, segment in
                let prev = idx > 0 ? segments[idx - 1] : nil
                richBlockView(
                    blockIndex: idx,
                    segment: segment,
                    baseFont: baseFont,
                    baseCodeFont: baseCodeFont,
                    baseColor: baseColor
                )
                .padding(.top, richBlockTopSpacing(for: segment, previous: prev, isFirst: idx == 0))
            }

            if isStreaming {
                HStack(spacing: 6) {
                    Circle()
                        .fill(Color.accentColor)
                        .frame(width: 6, height: 6)
                    Text("Streaming…")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                .padding(.top, 6)
            } else if !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                HStack(spacing: 4) {
                    MacChatCopyButton(
                        text: text,
                        label: "Copy answer",
                        toastMessage: "Copied answer",
                        isParentHovered: isHovered,
                        isDisabled: isLocked,
                        accessibilityID: "macNativeChat.copyAnswer.\(id)",
                        onToast: onToast
                    )
                    .contextMenu {
                        Button("Copy Markdown") {
                            onCopyRaw(text, "Copied answer")
                        }
                        Button("Copy Plain Text") {
                            onCopyRaw(
                                NativeChatCopyFormatter.plainText(fromMarkdown: text),
                                "Copied plain text"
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
        .chatPlatformTouchContextMenu {
            if !isStreaming && !isLocked && !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                Button("Copy Markdown") {
                    onCopyRaw(text, "Copied answer")
                }
                Button("Copy Plain Text") {
                    onCopyRaw(
                        NativeChatCopyFormatter.plainText(fromMarkdown: text),
                        "Copied plain text"
                    )
                }
            }
        }
        .onHover { hovering in
            isHovered = hovering
        }
    }

    private static func isChatListBlock(_ block: NativeNoteMarkdownBlock) -> Bool {
        switch block {
        case .bulletItem, .numberedItem, .checklistItem: return true
        default: return false
        }
    }

    private func richBlockTopSpacing(
        for segment: NativeRichBlockSegment,
        previous: NativeRichBlockSegment?,
        isFirst: Bool
    ) -> CGFloat {
        guard !isFirst, let previous else { return 0 }
        switch segment {
        case .mermaidDiagram, .mathBlock:
            return 10
        case .markdown(let block):
            if case .markdown(let prevBlock) = previous {
                return chatBlockTopSpacing(for: block, previous: prevBlock, isFirst: false)
            }
            return 10
        }
    }

    @ViewBuilder
    private func richBlockView(
        blockIndex: Int,
        segment: NativeRichBlockSegment,
        baseFont: Font,
        baseCodeFont: Font,
        baseColor: Color
    ) -> some View {
        switch segment {
        case .markdown(let block):
            chatMarkdownBlockView(
                blockIndex: blockIndex,
                block: block,
                baseFont: baseFont,
                baseCodeFont: baseCodeFont,
                baseColor: baseColor
            )
        case .mermaidDiagram(let source, let isComplete):
            MacMermaidDiagramCardView(
                blockID: "\(id):m\(blockIndex)",
                source: source,
                isComplete: isComplete,
                isStreaming: isStreaming,
                isLocked: isLocked,
                onCopySource: onCopyRaw
            )
        case .mathBlock(let tex):
            MacMathBlockCardView(
                blockID: "\(id):k\(blockIndex)",
                tex: tex,
                isStreaming: isStreaming,
                isLocked: isLocked,
                onCopySource: onCopyRaw
            )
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
            return level <= 2 ? 14 : 10
        case .codeBlock, .table, .callout, .blockquote, .divider:
            return 10
        case .bulletItem, .numberedItem, .checklistItem:
            return Self.isChatListBlock(previous) ? 4 : 6
        case .paragraph:
            if case .heading = previous { return 4 }
            return 8
        }
    }

    @ViewBuilder
    private func chatMarkdownBlockView(
        blockIndex: Int,
        block: NativeNoteMarkdownBlock,
        baseFont: Font,
        baseCodeFont: Font,
        baseColor: Color
    ) -> some View {
        switch block {
        case .heading(let level, let headingText, _):
            let headingFont: Font = {
                switch level {
                case 1: return .title2.bold()
                case 2: return .title3.bold()
                case 3: return .headline
                default: return .subheadline.weight(.semibold)
                }
            }()
            styledInlineMarkdown(
                headingText,
                font: headingFont,
                codeFont: .callout.monospaced(),
                color: .primary
            )
            .lineSpacing(2)
            .fixedSize(horizontal: false, vertical: true)
            .textSelection(.enabled)
            .frame(maxWidth: .infinity, alignment: .leading)

        case .paragraph(let segments):
            markdownTextAndImagesView(
                plainMarkdownText(from: segments),
                font: baseFont,
                codeFont: baseCodeFont,
                color: baseColor
            )
            .frame(maxWidth: .infinity, alignment: .leading)

        case .bulletItem(let segments, let indentLevel):
            HStack(alignment: .firstTextBaseline, spacing: 7) {
                Text(indentLevel == 0 ? "•" : "◦")
                    .font(baseFont)
                    .foregroundStyle(.secondary)
                    .frame(width: 10, alignment: .center)
                markdownTextAndImagesView(
                    plainMarkdownText(from: segments),
                    font: baseFont,
                    codeFont: baseCodeFont,
                    color: baseColor
                )
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .padding(.leading, 4 + CGFloat(indentLevel) * 16)

        case .numberedItem(let number, let segments, let indentLevel):
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Text("\(number).")
                    .font(baseFont.monospacedDigit())
                    .foregroundStyle(.secondary)
                    .frame(minWidth: 18, alignment: .trailing)
                markdownTextAndImagesView(
                    plainMarkdownText(from: segments),
                    font: baseFont,
                    codeFont: baseCodeFont,
                    color: baseColor
                )
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .padding(.leading, 2 + CGFloat(indentLevel) * 16)

        case .checklistItem(_, _, let checked, let segments, let indentLevel):
            HStack(alignment: .top, spacing: 6) {
                Image(systemName: checked ? "checkmark.square" : "square")
                    .font(.body)
                    .foregroundStyle(.secondary)
                    .padding(.top, 1)
                markdownTextAndImagesView(
                    plainMarkdownText(from: segments),
                    font: baseFont,
                    codeFont: baseCodeFont,
                    color: checked ? .secondary : baseColor,
                    strikethrough: checked
                )
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .padding(.leading, 2 + CGFloat(indentLevel) * 16)

        case .blockquote(let segments):
            HStack(alignment: .top, spacing: 9) {
                RoundedRectangle(cornerRadius: 1.5)
                    .fill(Color.secondary.opacity(0.45))
                    .frame(width: 2.5)
                markdownTextAndImagesView(
                    plainMarkdownText(from: segments),
                    font: baseFont,
                    codeFont: baseCodeFont,
                    color: .secondary,
                    italic: true
                )
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .padding(.vertical, 2)

        case .callout(let kind, let title, _, _, let bodyLines):
            let label = title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? kind.capitalized : title
            let body = bodyLines.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
            VStack(alignment: .leading, spacing: 4) {
                Text(label)
                    .font(.callout.weight(.semibold))
                    .foregroundStyle(.primary)
                if !body.isEmpty {
                    styledInlineMarkdown(
                        body,
                        font: .callout,
                        codeFont: .caption.monospaced(),
                        color: baseColor
                    )
                    .lineSpacing(3.5)
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 11)
            .padding(.vertical, 8)
            .background(Color.primary.opacity(0.04), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .stroke(ChatPlatformColors.separator.opacity(0.55), lineWidth: 0.75)
            )

        case .table(let headers, let alignments, let rows):
            chatMarkdownTableView(headers: headers, alignments: alignments, rows: rows)

        case .divider:
            Divider().padding(.vertical, 4)

        case .codeBlock(let language, let code):
            MacCodeBlockCardView(
                blockID: "\(id):b\(blockIndex)",
                language: language,
                code: code,
                isLocked: isLocked,
                onToast: onToast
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
            return min(280, max(96, CGFloat(maxLen) * 7.8 + 24))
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
                        styledInlineMarkdown(
                            cell,
                            font: .callout.weight(.semibold),
                            codeFont: .caption.monospaced(),
                            color: .primary
                        )
                        .frame(width: max(40, widths[col] - 18), alignment: align(col))
                        .fixedSize(horizontal: false, vertical: true)
                        .padding(.horizontal, 9)
                        .padding(.vertical, 6)
                    }
                }
                .frame(width: totalWidth, alignment: .leading)
                .background(Color.primary.opacity(0.045))
                Divider()
                ForEach(Array(rows.enumerated()), id: \.offset) { rIdx, row in
                    HStack(alignment: .top, spacing: 0) {
                        ForEach(0..<colCount, id: \.self) { col in
                            let cell = col < row.count ? plainMarkdownText(from: row[col]) : ""
                            styledInlineMarkdown(
                                cell,
                                font: .callout,
                                codeFont: .caption.monospaced(),
                                color: .primary
                            )
                            .frame(width: max(40, widths[col] - 18), alignment: align(col))
                            .fixedSize(horizontal: false, vertical: true)
                            .padding(.horizontal, 9)
                            .padding(.vertical, 6)
                        }
                    }
                    .frame(width: totalWidth, alignment: .leading)
                    .background(rIdx.isMultiple(of: 2) ? Color.clear : Color.primary.opacity(0.02))
                    if rIdx + 1 < rows.count { Divider() }
                }
            }
            .frame(width: totalWidth, alignment: .leading)
            .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .stroke(ChatPlatformColors.separator.opacity(0.65), lineWidth: 0.75)
            )
            .padding(.bottom, 2)
        }
        .fixedSize(horizontal: false, vertical: true)
    }

    @ViewBuilder
    private func markdownTextAndImagesView(
        _ raw: String,
        font: Font,
        codeFont: Font,
        color: Color,
        italic: Bool = false,
        strikethrough: Bool = false
    ) -> some View {
        let tokens = NativeChatImageRefParser.splitMarkdownProseAndImages(raw)
        if tokens.count == 1, case .text(let onlyText) = tokens[0] {
            inlineMarkdownOrMathView(
                onlyText,
                font: font,
                codeFont: codeFont,
                color: color,
                italic: italic,
                strikethrough: strikethrough
            )
        } else {
            VStack(alignment: .leading, spacing: 8) {
                ForEach(Array(tokens.enumerated()), id: \.offset) { _, token in
                    switch token {
                    case .text(let segment):
                        let trimmed = segment.trimmingCharacters(in: .whitespacesAndNewlines)
                        if !trimmed.isEmpty {
                            inlineMarkdownOrMathView(
                                trimmed,
                                font: font,
                                codeFont: codeFont,
                                color: color,
                                italic: italic,
                                strikethrough: strikethrough
                            )
                            .frame(maxWidth: .infinity, alignment: .leading)
                        }
                    case .image(let alt, let href):
                        MacChatServerImageView(
                            resolution: NativeChatImageRefParser.resolveMarkdownImage(
                                alt: alt,
                                href: href,
                                target: target,
                                baseURLString: profile.urlString
                            ),
                            profile: profile,
                            cookieProvider: cookieProvider,
                            isLocked: isLocked
                        )
                    }
                }
            }
        }
    }

    @ViewBuilder
    private func inlineMarkdownOrMathView(
        _ raw: String,
        font: Font,
        codeFont: Font,
        color: Color,
        italic: Bool,
        strikethrough: Bool
    ) -> some View {
        let mathTokens: [NativeInlineMathToken] = isStreaming
            ? [.text(raw)]
            : NativeChatMathParser.splitInlineMath(raw)
        let hasInlineMath = mathTokens.contains { token in
            if case .math = token { return true }
            return false
        }
        if hasInlineMath {
            MacInlineMathProseView(
                tokens: mathTokens,
                font: font,
                codeFont: codeFont,
                color: color,
                italic: italic,
                strikethrough: strikethrough,
                isStreaming: isStreaming,
                isLocked: isLocked,
                renderInlineMarkdown: { segment in
                    styledInlineMarkdown(
                        segment,
                        font: font,
                        codeFont: codeFont,
                        color: color,
                        italic: italic,
                        strikethrough: strikethrough
                    )
                },
                onCopySource: onCopyRaw
            )
        } else {
            styledInlineMarkdown(
                raw,
                font: font,
                codeFont: codeFont,
                color: color,
                italic: italic,
                strikethrough: strikethrough
            )
            .lineSpacing(4.5)
            .fixedSize(horizontal: false, vertical: true)
            .textSelection(.enabled)
        }
    }

    private func styledInlineMarkdown(
        _ raw: String,
        font: Font,
        codeFont: Font,
        color: Color,
        italic: Bool = false,
        strikethrough: Bool = false
    ) -> Text {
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
                attributed[range].backgroundColor = Color.primary.opacity(0.06)
                attributed[range].foregroundColor = .primary
            }
            for range in linkRanges {
                attributed[range].foregroundColor = .accentColor
            }
            var view = Text(attributed).font(font).foregroundStyle(color)
            if italic { view = view.italic() }
            if strikethrough { view = view.strikethrough(true, color: color) }
            return view
        }
        var fallback = Text(raw).font(font).foregroundStyle(color)
        if italic { fallback = fallback.italic() }
        if strikethrough { fallback = fallback.strikethrough(true, color: color) }
        return fallback
    }
}

/// Code block rendered with ONE unified quiet neutral fill in both light and dark modes
/// (no two-tone dark header bar or harsh black box in light mode) and a hover/keyboard-
/// reachable Copy button (PA-436).
private struct MacCodeBlockCardView: View {
    let blockID: String
    let language: String?
    let code: String
    let isLocked: Bool
    let onToast: (NativeToastPayload) -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast
    @State private var isHovered = false

    private var isIncreaseContrast: Bool {
        colorSchemeContrast == .increased
    }

    private var quietFill: Color {
        if colorScheme == .dark {
            return Color.primary.opacity(isIncreaseContrast ? 0.11 : 0.065)
        }
        return Color.primary.opacity(isIncreaseContrast ? 0.07 : 0.04)
    }

    var body: some View {
        let lines = code.components(separatedBy: "\n")
        let shape = RoundedRectangle(cornerRadius: 10, style: .continuous)

        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                if let lang = language, !lang.isEmpty {
                    Text(lang)
                        .font(.caption.monospaced())
                        .foregroundStyle(.secondary)
                }
                Spacer(minLength: 8)
                MacChatCopyButton(
                    text: code,
                    label: "Copy code",
                    toastMessage: "Copied code block",
                    showsTitle: true,
                    isParentHovered: isHovered,
                    isDisabled: isLocked,
                    accessibilityID: "macNativeChat.copyCode.\(blockID)",
                    onToast: onToast
                )
            }
            .padding(.horizontal, 12)
            .padding(.top, 7)
            .padding(.bottom, 2)

            ScrollView(.horizontal, showsIndicators: true) {
                VStack(alignment: .leading, spacing: 2) {
                    ForEach(Array(lines.enumerated()), id: \.offset) { _, line in
                        syntaxTintedLine(line)
                            .font(.callout.monospaced())
                            .fixedSize(horizontal: true, vertical: false)
                    }
                }
                .textSelection(.enabled)
                .padding(.horizontal, 12)
                .padding(.top, 4)
                .padding(.bottom, 10)
            }
        }
        .background(quietFill, in: shape)
        .overlay(
            shape.stroke(
                ChatPlatformColors.separator.opacity(isIncreaseContrast ? 0.85 : 0.40),
                lineWidth: isIncreaseContrast ? 1.0 : 0.75
            )
        )
        .chatPlatformTouchContextMenu {
            if !isLocked {
                Button("Copy Code") {
                    if ChatPlatformClipboard.copy(code) {
                        onToast(NativeToastPayload(kind: .clipboard, message: "Copied code block"))
                    }
                }
            }
        }
        .onHover { hovering in
            isHovered = hovering
        }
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
        case .plain:
            return .primary
        case .keyword:
            return colorScheme == .dark
                ? Color(red: 0.96, green: 0.53, blue: 0.70)
                : Color(red: 0.65, green: 0.11, blue: 0.36)
        case .string:
            return colorScheme == .dark
                ? Color(red: 0.58, green: 0.82, blue: 0.98)
                : Color(red: 0.05, green: 0.35, blue: 0.62)
        case .comment:
            return .secondary
        case .number:
            return colorScheme == .dark
                ? Color(red: 0.52, green: 0.76, blue: 1.0)
                : Color(red: 0.11, green: 0.32, blue: 0.76)
        case .typeName:
            return colorScheme == .dark
                ? Color(red: 0.95, green: 0.68, blue: 0.40)
                : Color(red: 0.52, green: 0.30, blue: 0.04)
        }
    }
}

// MARK: - Neutral Approval Card (Full Command Visible, Prominent Allow, Plain Deny, PA-436)

private struct MacApprovalCardView: View {
    let approval: NativeChatApprovalRequest
    let colorBadge: HostColorBadgeInfo?
    let isPlannerChat: Bool
    let isCodingSession: Bool
    let isConnectedStream: Bool
    let isBusy: Bool
    let isLocked: Bool
    let onResolve: (NativeChatApprovalChoice) -> Void
    let onSubmitQuestionAnswer: (NativeChatQuestionAnswer) -> Void
    let onDeclineQuestion: (String?) -> Void
    let onOpenFullWeb: () -> Void
    let onToast: (NativeToastPayload) -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast
    @Environment(\.chatIsCompactWidth) private var isCompactWidth
    @State private var isHovered = false

    private var isIncreaseContrast: Bool {
        colorSchemeContrast == .increased
    }

    private var canAnswerQuestionsNatively: Bool {
        approval.hasQuestions && !approval.questions.isEmpty && isCodingSession && isConnectedStream
    }

    private var canAllow: Bool {
        approval.allowsInlineApproval && !isBusy && !isLocked
    }

    private var allowDisabledHelp: String {
        if approval.isInputTruncated {
            return "Allow is disabled because the command input is truncated. Inspect in Full Web."
        }
        if !approval.isInputLoaded {
            return "Allow is disabled because the command input was not loaded. Inspect in Full Web."
        }
        return "Allow this tool call once"
    }

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 12, style: .continuous)
        VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .top, spacing: 8) {
                Image(systemName: "hand.raised.circle.fill")
                    .font(.title3)
                    .foregroundStyle(ChatPlatformColors.systemOrange)
                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                        Text(approval.title)
                            .font(.subheadline.weight(.semibold))
                        if let colorBadge {
                            ChatHostColorBadgePill(badge: colorBadge, compact: true)
                        }
                    }
                    Text(approval.displayName ?? approval.toolName)
                        .font(.caption.monospaced())
                        .foregroundStyle(.secondary)
                }
                Spacer(minLength: 0)
                if isBusy {
                    ProgressView()
                        .controlSize(.small)
                }
            }

            if let path = approval.filePath, !path.isEmpty {
                Text(path)
                    .font(.caption.monospaced())
                    .foregroundStyle(.secondary)
                    .lineLimit(2)
                    .textSelection(.enabled)
            }

            if let reason = approval.reason, !reason.isEmpty {
                Text(reason)
                    .font(.callout)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }

            if !canAnswerQuestionsNatively, let summary = approval.inputSummary, !summary.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    HStack(spacing: 6) {
                        Text(approval.isInputTruncated ? "Command preview (truncated)" : "Command / input")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                        Spacer()
                        MacChatCopyButton(
                            text: summary,
                            label: NativeChatCopyFormatter.approvalInputLabel(isTruncated: approval.isInputTruncated),
                            toastMessage: NativeChatCopyFormatter.approvalInputToast(isTruncated: approval.isInputTruncated),
                            showsTitle: true,
                            isParentHovered: isHovered,
                            isDisabled: isLocked,
                            accessibilityID: "macNativeChat.copyApproval.\(approval.id)",
                            onToast: onToast
                        )
                    }

                    let isMultilineOrLong = summary.count > 240 || summary.contains("\n")
                    Group {
                        if isMultilineOrLong {
                            ScrollView(.vertical) {
                                Text(summary)
                                    .font(.caption.monospaced())
                                    .fixedSize(horizontal: false, vertical: true)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                    .textSelection(.enabled)
                            }
                            .frame(minHeight: 44, maxHeight: 260)
                        } else {
                            Text(summary)
                                .font(.caption.monospaced())
                                .fixedSize(horizontal: false, vertical: true)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .textSelection(.enabled)
                        }
                    }
                    .padding(8)
                    .background(
                        Color.primary.opacity(colorScheme == .dark ? 0.06 : 0.04),
                        in: RoundedRectangle(cornerRadius: 8, style: .continuous)
                    )
                    .overlay(
                        RoundedRectangle(cornerRadius: 8, style: .continuous)
                            .stroke(ChatPlatformColors.separator.opacity(0.45), lineWidth: 0.75)
                    )
                }
            }

            if approval.isInputTruncated {
                HStack(alignment: .top, spacing: 6) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .font(.caption)
                        .foregroundStyle(ChatPlatformColors.systemOrange)
                    let totalSuffix = approval.inputTotalChars.map { " (\($0) chars)" } ?? ""
                    Text("Command input exceeds the inline preview limit\(totalSuffix) and is truncated here. Open Full Web to inspect the complete command before allowing.")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .accessibilityIdentifier("macNativeChat.approval.truncatedNotice.\(approval.id)")
            } else if !approval.isInputLoaded {
                HStack(alignment: .top, spacing: 6) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .font(.caption)
                        .foregroundStyle(ChatPlatformColors.systemOrange)
                    Text("Command input was not loaded. Open Full Web to inspect the complete command before allowing.")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .accessibilityIdentifier("macNativeChat.approval.unloadedNotice.\(approval.id)")
            }

            if canAnswerQuestionsNatively {
                MacQuestionApprovalFormView(
                    approval: approval,
                    isBusy: isBusy,
                    isLocked: isLocked,
                    onSubmit: onSubmitQuestionAnswer,
                    onDecline: onDeclineQuestion
                )
            } else if isCompactWidth {
                MacFlowLayout(horizontalSpacing: 8, verticalSpacing: 8) {
                    approvalActionButtons
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            } else {
                HStack(spacing: 8) {
                    approvalActionButtons
                    Spacer(minLength: 0)
                }
            }
        }
        .padding(12)
        .background(ChatPlatformColors.controlBackground, in: shape)
        .overlay(
            shape.stroke(
                ChatPlatformColors.separator.opacity(isIncreaseContrast ? 0.90 : 0.70),
                lineWidth: isIncreaseContrast ? 1.25 : 0.75
            )
        )
        .onHover { hovering in
            isHovered = hovering
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("macNativeChat.approvalCard.\(approval.id)")
    }

    @ViewBuilder
    private var approvalActionButtons: some View {
        if approval.hasQuestions {
            Button("Answer in Full Web", action: onOpenFullWeb)
                .buttonStyle(.borderedProminent)
                .controlSize(ChatPlatformCapabilities.isTouchPlatform ? .large : .regular)
                .chatPlatformTouchTarget(minHeight: 44)
                .disabled(isLocked)
                .accessibilityIdentifier("macNativeChat.approval.openFullWeb.\(approval.id)")
        } else {
            Button("Allow") {
                onResolve(.allowOnce)
            }
            .buttonStyle(.borderedProminent)
            .controlSize(ChatPlatformCapabilities.isTouchPlatform ? .large : .regular)
            .disabled(!canAllow)
            .help(allowDisabledHelp)
            .accessibilityIdentifier("macNativeChat.approval.allow.\(approval.id)")

            Button("Deny") {
                onResolve(.deny)
            }
            .buttonStyle(.bordered)
            .controlSize(ChatPlatformCapabilities.isTouchPlatform ? .large : .regular)
            .disabled(isBusy || isLocked)
            .accessibilityIdentifier("macNativeChat.approval.deny.\(approval.id)")

            if !approval.allowsInlineApproval {
                Button("Open Full Web", action: onOpenFullWeb)
                    .buttonStyle(.bordered)
                    .controlSize(ChatPlatformCapabilities.isTouchPlatform ? .large : .regular)
                    .disabled(isLocked)
                    .accessibilityIdentifier("macNativeChat.approval.openFullWeb.\(approval.id)")
            } else if isPlannerChat && !approval.rememberScopes.isEmpty {
                Menu("More") {
                    if approval.rememberScopes.contains("workspace") {
                        Button("Allow for this Agent") {
                            onResolve(.allowWorkspace)
                        }
                    }
                    if approval.rememberScopes.contains("global") {
                        Button("Allow Globally") {
                            onResolve(.allowGlobal)
                        }
                    }
                }
                .controlSize(ChatPlatformCapabilities.isTouchPlatform ? .large : .regular)
                .disabled(isBusy || isLocked)
                .accessibilityIdentifier("macNativeChat.approval.moreScopes.\(approval.id)")
            } else if isCodingSession && approval.canAllowForSession {
                Button("Always (Session)") {
                    onResolve(.allowSession)
                }
                .buttonStyle(.bordered)
                .controlSize(ChatPlatformCapabilities.isTouchPlatform ? .large : .regular)
                .disabled(isBusy || isLocked)
                .accessibilityIdentifier("macNativeChat.approval.allowSession.\(approval.id)")
            }
        }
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

// MARK: - Hover-Revealed, Keyboard-Reachable Copy Button (PA-430 / PA-436)

private struct MacChatCopyButton: View {
    private enum CopyState {
        case idle
        case copied
        case failed
    }

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @FocusState private var isFocused: Bool

    let textProvider: () -> String
    let label: String
    let toastMessage: String
    let showsTitle: Bool
    let isParentHovered: Bool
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
        isParentHovered: Bool = true,
        isDisabled: Bool = false,
        accessibilityID: String,
        onToast: @escaping (NativeToastPayload) -> Void
    ) {
        self.textProvider = { text }
        self.label = label
        self.toastMessage = toastMessage
        self.showsTitle = showsTitle
        self.isParentHovered = isParentHovered
        self.isDisabled = isDisabled
        self.accessibilityID = accessibilityID
        self.onToast = onToast
    }

    init(
        textProvider: @escaping () -> String,
        label: String,
        toastMessage: String,
        showsTitle: Bool = false,
        isParentHovered: Bool = true,
        isDisabled: Bool = false,
        accessibilityID: String,
        onToast: @escaping (NativeToastPayload) -> Void
    ) {
        self.textProvider = textProvider
        self.label = label
        self.toastMessage = toastMessage
        self.showsTitle = showsTitle
        self.isParentHovered = isParentHovered
        self.isDisabled = isDisabled
        self.accessibilityID = accessibilityID
        self.onToast = onToast
    }

    private var isVisuallyRevealed: Bool {
        !ChatPlatformCapabilities.hoverHidesCopyButton
            || isParentHovered
            || isHovered
            || isFocused
            || copyState != .idle
    }

    var body: some View {
        Button {
            performCopy()
        } label: {
            HStack(spacing: 4) {
                Image(systemName: iconName)
                    .font(.caption.weight(copyState == .copied ? .semibold : .regular))
                if showsTitle || copyState == .failed {
                    Text(titleText)
                        .font(.caption)
                }
            }
            .foregroundStyle(foregroundColor)
            .padding(.horizontal, showsTitle || copyState == .failed ? 6 : 5)
            .padding(.vertical, ChatPlatformCapabilities.isTouchPlatform ? 6 : 3)
            .frame(
                minWidth: ChatPlatformCapabilities.isTouchPlatform ? 44 : nil,
                minHeight: ChatPlatformCapabilities.isTouchPlatform ? 44 : nil
            )
            .background(
                hoverFill,
                in: RoundedRectangle(cornerRadius: 6, style: .continuous)
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .focused($isFocused)
        .disabled(isDisabled)
        .onHover { hovering in
            isHovered = hovering
        }
        // Keep in the view & focus hierarchy at near-zero opacity when idle so
        // keyboard Tab navigation and VoiceOver can always reach and reveal it.
        .opacity(isVisuallyRevealed ? 1 : 0.001)
        .animation(reduceMotion ? nil : .easeInOut(duration: 0.12), value: isVisuallyRevealed)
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
            return .primary
        case .failed:
            return ChatPlatformColors.systemRed
        case .idle:
            return isHovered || isFocused ? .primary : .secondary
        }
    }

    private var hoverFill: Color {
        (isHovered || isFocused) ? Color.primary.opacity(0.08) : .clear
    }

    private func performCopy() {
        guard !isDisabled else { return }
        let value = textProvider()
        let ok = ChatPlatformClipboard.copy(value)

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

// MARK: - Neutral User Prompt Bubble (In-Flow & Docked, PA-430 / PA-436)

private struct MacPromptHeaderRow: View {
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast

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

    private var isIncreaseContrast: Bool {
        colorSchemeContrast == .increased
    }

    private var canExpand: Bool {
        display.hasHiddenContent || isExpanded || isTruncated
    }

    private var canJumpToReply: Bool {
        isDocked && onJumpToReply != nil
    }

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 12, style: .continuous)
        HStack(alignment: isExpanded ? .top : .center, spacing: 6) {
            interactivePromptTextArea
                .help(canJumpToReply ? "Jump to top of reply" : "")
                .accessibilityAddTraits(canJumpToReply ? .isButton : [])
                .accessibilityLabel(promptAccessibilityLabel)

            HStack(spacing: 2) {
                if !display.copyText.isEmpty {
                    MacChatCopyButton(
                        text: display.copyText,
                        label: "Copy prompt",
                        toastMessage: "Copied prompt",
                        isParentHovered: isHovered,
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
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(.secondary)
                            .frame(
                                width: ChatPlatformCapabilities.isTouchPlatform ? 44 : 22,
                                height: ChatPlatformCapabilities.isTouchPlatform ? 44 : 22
                            )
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
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background {
            neutralBubbleBackground(shape: shape)
        }
        .overlay {
            shape.stroke(
                borderColor,
                lineWidth: highlightIntensity > 0.01 ? 1.5 : (isIncreaseContrast ? 1.25 : 0.75)
            )
        }
        .chatPlatformTouchContextMenu {
            if !isLocked && !display.copyText.isEmpty {
                Button("Copy Prompt") {
                    if ChatPlatformClipboard.copy(display.copyText) {
                        onToast(NativeToastPayload(kind: .clipboard, message: "Copied prompt"))
                    }
                }
            }
            if canExpand {
                Button(isExpanded ? "Collapse Prompt" : "Expand Prompt") {
                    onToggleExpand()
                }
            }
        }
        .onHover { hovering in
            isHovered = hovering
            updateCursor(hovering: hovering, docked: canJumpToReply)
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
                        .font(.body)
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
                .font(.body)
                .lineSpacing(3.5)
                .foregroundStyle(.primary)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
        } else {
            Text(display.rawText)
                .font(.body)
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
                        .font(.body)
                        .lineLimit(1)
                        .truncationMode(.tail)
                        .layoutPriority(0)
                    Text("\(NativeChatPromptFormatter.headlineSeparator)\(change)")
                        .font(.body.weight(.semibold))
                        .lineLimit(1)
                        .truncationMode(.tail)
                        .layoutPriority(1)
                }
                .foregroundStyle(.primary)
            } else {
                Text(headline.lead)
                    .font(.body)
                    .foregroundStyle(.primary)
                    .lineLimit(1)
                    .truncationMode(.tail)
            }
        } else {
            Text(display.fallbackLabel)
                .font(.body)
                .foregroundStyle(.secondary)
                .lineLimit(1)
                .truncationMode(.tail)
        }
    }

    /// Neutral bubble fill in both in-flow and docked states (no accent tint in finished
    /// turns; strictly one glass layer total — zero glass or material on docked bubbles
    /// sitting inside `dockedMaterialBackPanel`, PA-438).
    @ViewBuilder
    private func neutralBubbleBackground(shape: RoundedRectangle) -> some View {
        ZStack {
            if isDocked {
                if reduceTransparency || isIncreaseContrast {
                    shape.fill(ChatPlatformColors.controlBackground)
                } else if colorScheme == .dark {
                    shape.fill(Color.white.opacity(isHovered ? 0.11 : 0.07))
                } else {
                    shape.fill(Color.black.opacity(isHovered ? 0.065 : 0.04))
                }
            } else {
                if isIncreaseContrast {
                    shape.fill(ChatPlatformColors.controlBackground)
                } else if colorScheme == .dark {
                    shape.fill(Color.primary.opacity(0.08))
                } else {
                    shape.fill(Color.primary.opacity(0.05))
                }
            }

            if highlightIntensity > 0.01 {
                shape.fill(Color.accentColor.opacity(0.16 * highlightIntensity))
            }
        }
    }

    private var borderColor: Color {
        if highlightIntensity > 0.01 {
            return Color.accentColor.opacity(max(0.45, highlightIntensity))
        }
        if isIncreaseContrast {
            return ChatPlatformColors.separator.opacity(0.90)
        }
        if isDocked {
            return ChatPlatformColors.separator.opacity(isHovered ? 0.75 : 0.50)
        }
        return ChatPlatformColors.separator.opacity(colorScheme == .dark ? 0.45 : 0.40)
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
        let next = ChatPlatformTextMetrics.headlineExceedsWidth(
            lead: headline.lead,
            change: headline.change,
            separator: NativeChatPromptFormatter.headlineSeparator,
            availableWidth: width
        )
        if next != isTruncated {
            isTruncated = next
        }
    }

    private func updateCursor(hovering: Bool, docked: Bool) {
        let shouldPush = hovering && docked
        if shouldPush && !pushedPointingCursor {
            ChatPlatformCursor.pushPointingHand()
            pushedPointingCursor = true
        } else if !shouldPush && pushedPointingCursor {
            ChatPlatformCursor.pop()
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

/// Priority-preserving compact chip row layout for the iPhone/compact-iPad floating
/// composer metadata bar (`Approval Mode` + `Model/Effort`, PA-449):
/// - First chip (Approval Mode, carrying orange Auto-approve warnings) receives its full
///   ideal width (clamped to container width) so warnings never truncate away.
/// - Second chip (Model/Effort) sits beside it when at least `minSideBySideSecondWidth`
///   remains (truncating its tail gracefully if needed), and wraps cleanly onto a second
///   line underneath if remaining space is too tight (e.g. long warning + large Dynamic Type).
private struct MacCompactChipWrapLayout: Layout {
    let horizontalSpacing: CGFloat
    let verticalSpacing: CGFloat
    let minSideBySideSecondWidth: CGFloat = 104

    func sizeThatFits(
        proposal: ProposedViewSize,
        subviews: Subviews,
        cache: inout ()
    ) -> CGSize {
        guard !subviews.isEmpty else { return .zero }
        let maxWidth = proposal.width ?? .infinity
        if subviews.count == 1 {
            let s0 = subviews[0].sizeThatFits(ProposedViewSize(width: maxWidth, height: nil))
            return CGSize(width: min(maxWidth, s0.width), height: s0.height)
        }

        let firstIdeal = subviews[0].sizeThatFits(.unspecified)
        let firstWidth = min(maxWidth, firstIdeal.width)
        let firstSize = subviews[0].sizeThatFits(ProposedViewSize(width: firstWidth, height: nil))
        let remainingWidth = maxWidth - firstWidth - horizontalSpacing

        if remainingWidth >= minSideBySideSecondWidth {
            let secondSize = subviews[1].sizeThatFits(ProposedViewSize(width: remainingWidth, height: nil))
            return CGSize(
                width: min(maxWidth, firstSize.width + horizontalSpacing + secondSize.width),
                height: max(firstSize.height, secondSize.height)
            )
        } else {
            let secondSize = subviews[1].sizeThatFits(ProposedViewSize(width: maxWidth, height: nil))
            return CGSize(
                width: min(maxWidth, max(firstSize.width, secondSize.width)),
                height: firstSize.height + verticalSpacing + secondSize.height
            )
        }
    }

    func placeSubviews(
        in bounds: CGRect,
        proposal: ProposedViewSize,
        subviews: Subviews,
        cache: inout ()
    ) {
        guard !subviews.isEmpty else { return }
        let maxWidth = bounds.width
        if subviews.count == 1 {
            let s0 = subviews[0].sizeThatFits(ProposedViewSize(width: maxWidth, height: nil))
            subviews[0].place(
                at: CGPoint(x: bounds.minX, y: bounds.minY),
                proposal: ProposedViewSize(width: min(maxWidth, s0.width), height: s0.height)
            )
            return
        }

        let firstIdeal = subviews[0].sizeThatFits(.unspecified)
        let firstWidth = min(maxWidth, firstIdeal.width)
        let firstSize = subviews[0].sizeThatFits(ProposedViewSize(width: firstWidth, height: nil))
        let remainingWidth = maxWidth - firstWidth - horizontalSpacing

        if remainingWidth >= minSideBySideSecondWidth {
            let secondSize = subviews[1].sizeThatFits(ProposedViewSize(width: remainingWidth, height: nil))
            let rowHeight = max(firstSize.height, secondSize.height)
            subviews[0].place(
                at: CGPoint(x: bounds.minX, y: bounds.minY + (rowHeight - firstSize.height) / 2),
                proposal: ProposedViewSize(width: firstSize.width, height: firstSize.height)
            )
            subviews[1].place(
                at: CGPoint(
                    x: bounds.minX + firstSize.width + horizontalSpacing,
                    y: bounds.minY + (rowHeight - secondSize.height) / 2
                ),
                proposal: ProposedViewSize(width: min(remainingWidth, secondSize.width), height: secondSize.height)
            )
        } else {
            let secondSize = subviews[1].sizeThatFits(ProposedViewSize(width: maxWidth, height: nil))
            subviews[0].place(
                at: CGPoint(x: bounds.minX, y: bounds.minY),
                proposal: ProposedViewSize(width: firstSize.width, height: firstSize.height)
            )
            subviews[1].place(
                at: CGPoint(x: bounds.minX, y: bounds.minY + firstSize.height + verticalSpacing),
                proposal: ProposedViewSize(width: min(maxWidth, secondSize.width), height: secondSize.height)
            )
        }
    }
}
