#if canImport(UIKit)
import PhotosUI
import PocketAgentCore
import SwiftUI
import UIKit

/// Pure SwiftUI 120 Hz streaming Chat fast-path supporting both Pocket Agent chats
/// (SSE) and structured coding-agent sessions (WebSocket) (PA-361).
///
/// Features:
/// - Selectable Markdown prose + syntax-tinted code blocks with 1-tap Copy (+haptic).
/// - Collapsible tool-call summary pills (collapsed by default).
/// - Inline native Approval Card with explicit Allow / Deny buttons (NEVER auto-approving).
/// - Floating SwiftUI Liquid Glass composer supporting text, Voice Mode / on-device
///   dictation, Photo/Camera, VisionKit Document Scan, and Live Text OCR.
/// - Persistent 1-tap **"Full View"** jump into pre-warmed `WKWebView`, plus
///   **"View Diff"** wired directly to PA-362's `NativeDiffViewerView`.
public struct NativeChatView: View {
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    @ObservedObject public var chatStore: NativeChatStore
    @ObservedObject public var appLock: AppLockManager
    @ObservedObject private var summaryManager = OnDeviceSummaryManager.shared
    @StateObject private var speechRecognizer = OnDeviceSpeechRecognizer()

    public let profile: ServerProfile
    public let target: FastPathTargetSelection
    public let scrollMemory: NativeChatScrollMemory?
    public let isEmbeddedInWideFrame: Bool
    public let shouldKeepStreamOnDisappear: (() -> Bool)?
    public let onOpenFullWebView: (String) -> Void
    public let onOpenDiffViewer: (DiffViewerOpenRequest) -> Void
    public let onOpenFileBrowser: ((FileBrowserOpenRequest) -> Void)?
    public let onOpenBrowser: ((NativeBrowserOpenRequest) -> Void)?
    public let onOpenVoiceMode: () -> Void
    public let onShareRouteQR: ((RouteHandoffQRPayload, String, HostColorBadgeInfo?) -> Void)?
    public let isInspectorOpen: Bool
    public let onToggleInspector: (() -> Void)?
    public let onTurnCompleted: (() -> Void)?

    @State private var expandedToolIDs: Set<String> = []
    @State private var expandedThinkingIDs: Set<String> = []
    @State private var expandedApprovalIDs: Set<String> = []
    @State private var expandedPromptIDs: Set<String> = []
    @State private var copiedCodeBlockID: String?
    @State private var dictationBaseText: String = ""
    @State private var selectedPhotoItems: [PhotosPickerItem] = []
    @State private var showingPhotoPicker = false
    @State private var showingCameraPicker = false
    @State private var showingDocumentScanner = false
    @State private var showingLiveTextScanner = false
    @State private var editingQueuedItem: NativeQueuedPromptItem?
    @State private var editingQueuedDraftText: String = ""
    @State private var showingLocalSummarySheet = false
    @State private var visibleTimelineItemIDs: Set<String> = []
    @State private var isBottomAnchorVisible = true
    @State private var didRestoreScrollForTarget = false
    @State private var restoredScrolledUpAnchor = false
    @FocusState private var isComposerFocused: Bool

    public init(
        chatStore: NativeChatStore,
        appLock: AppLockManager,
        profile: ServerProfile,
        target: FastPathTargetSelection,
        scrollMemory: NativeChatScrollMemory? = nil,
        isEmbeddedInWideFrame: Bool = false,
        shouldKeepStreamOnDisappear: (() -> Bool)? = nil,
        onOpenFullWebView: @escaping (String) -> Void,
        onOpenDiffViewer: @escaping (DiffViewerOpenRequest) -> Void,
        onOpenFileBrowser: ((FileBrowserOpenRequest) -> Void)? = nil,
        onOpenBrowser: ((NativeBrowserOpenRequest) -> Void)? = nil,
        onOpenVoiceMode: @escaping () -> Void,
        onShareRouteQR: ((RouteHandoffQRPayload, String, HostColorBadgeInfo?) -> Void)? = nil,
        isInspectorOpen: Bool = false,
        onToggleInspector: (() -> Void)? = nil,
        onTurnCompleted: (() -> Void)? = nil
    ) {
        self.chatStore = chatStore
        self.appLock = appLock
        self.profile = profile
        self.target = target
        self.scrollMemory = scrollMemory
        self.isEmbeddedInWideFrame = isEmbeddedInWideFrame
        self.shouldKeepStreamOnDisappear = shouldKeepStreamOnDisappear
        self.onOpenFullWebView = onOpenFullWebView
        self.onOpenDiffViewer = onOpenDiffViewer
        self.onOpenFileBrowser = onOpenFileBrowser
        self.onOpenBrowser = onOpenBrowser
        self.onOpenVoiceMode = onOpenVoiceMode
        self.onShareRouteQR = onShareRouteQR
        self.isInspectorOpen = isInspectorOpen
        self.onToggleInspector = onToggleInspector
        self.onTurnCompleted = onTurnCompleted
    }

    private var resolvedColorBadge: HostColorBadgeInfo? {
        HostColorTagResolver.resolveBadge(
            for: profile,
            hostID: target.hostID
        )
    }

    private var showsSkipPermissionsBanner: Bool {
        switch target {
        case .plannerChat(_, _, _, _, let skip): return skip
        case .codingSession(_, _, _, _, _, _, let skip): return skip
        case .conversation, .notesVault, .docWorkspace, .terminalSession: return false
        }
    }

    private var fileBrowserRequestForTarget: FileBrowserOpenRequest? {
        switch target {
        case .codingSession(let sid, let hid, let title, _, let cwd, _, _):
            guard NativeChromeValidator.isValidOpaqueID(sid) else { return nil }
            return FileBrowserOpenRequest(
                source: .session(
                    sessionID: sid,
                    hostID: hid,
                    title: title,
                    cwd: cwd,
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

    public var body: some View {
        VStack(spacing: 0) {
            if showsSkipPermissionsBanner {
                HStack(spacing: 8) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .font(.caption)
                    Text("Approvals are bypassed for this session.")
                        .font(.caption.weight(.semibold))
                    Spacer()
                }
                .foregroundStyle(PocketTheme.warn)
                .padding(.horizontal, 14)
                .padding(.vertical, 7)
                .background(PocketTheme.warn.opacity(0.12))
                .accessibilityIdentifier("nativeChat.skipPermissionsBanner")
            }

            if let err = chatStore.errorMessage ?? speechRecognizer.errorMessage {
                HStack(spacing: 8) {
                    Image(systemName: "exclamationmark.circle.fill")
                        .foregroundStyle(PocketTheme.danger)
                    Text(err)
                        .font(.caption)
                        .foregroundStyle(isEmbeddedInWideFrame ? Color.primary : PocketTheme.text)
                        .lineLimit(3)
                    Spacer()
                    Button("Full View") {
                        onOpenFullWebView(target.fullWebHashRoute)
                    }
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(PocketTheme.accent)
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 8)
                .background(PocketTheme.danger.opacity(0.08))
                .accessibilityIdentifier("nativeChat.errorBanner")
            }

            transcriptScrollView
                .frame(maxHeight: .infinity)

            if !chatStore.pendingBrowserHelps.isEmpty {
                pendingBrowserHelpsDock
            }

            if !chatStore.pendingApprovals.isEmpty {
                pendingApprovalsDock
            }

            if !chatStore.queuedPrompts.isEmpty {
                promptQueueManagerDock
            }

            floatingGlassComposer
        }
        .background(isEmbeddedInWideFrame ? Color(.systemBackground) : PocketTheme.background)
        .navigationTitle(target.displayTitle)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .principal) {
                VStack(spacing: 1) {
                    HStack(spacing: 6) {
                        Text(target.displayTitle)
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(PocketTheme.text)
                            .lineLimit(1)
                        if horizontalSizeClass != .compact, let badge = resolvedColorBadge {
                            HostColorBadgePill(badge: badge, compact: true)
                                .fixedSize(horizontal: true, vertical: false)
                                .accessibilityIdentifier("nativeChat.headerColorBadge")
                        }
                    }
                    HStack(spacing: 5) {
                        if chatStore.isStreaming {
                            Circle()
                                .fill(PocketTheme.accent)
                                .frame(width: 6, height: 6)
                        } else if chatStore.isReconnecting {
                            Circle()
                                .fill(PocketTheme.warn)
                                .frame(width: 6, height: 6)
                        } else if chatStore.isConnectedStream {
                            Circle()
                                .fill(PocketTheme.ok)
                                .frame(width: 6, height: 6)
                        }
                        if horizontalSizeClass == .compact, let badge = resolvedColorBadge {
                            Text(badge.label)
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(badge.tag.swiftUIColor())
                                .lineLimit(1)
                                .accessibilityElement(children: .ignore)
                                .accessibilityLabel("\(badge.label), \(badge.tag.accessibilityLabel)")
                                .accessibilityIdentifier("nativeChat.headerColorBadge")
                        } else {
                            Text(chatStore.isReconnecting ? "Reconnecting…" : target.subtitle)
                                .font(.caption2)
                                .foregroundStyle(chatStore.isReconnecting ? PocketTheme.warn : PocketTheme.textDim)
                                .lineLimit(1)
                        }
                    }
                }
            }

            ToolbarItemGroup(placement: .topBarTrailing) {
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
                            .labelStyle(.iconOnly)
                    }
                    .disabled(!AppLockPolicy.allowsRouteHandoffQR(isLocked: appLock.isLocked))
                    .accessibilityLabel("Share View as QR")
                    .accessibilityIdentifier("nativeChat.shareRouteQRButton")
                }

                if let onOpenFileBrowser, let fileRequest = fileBrowserRequestForTarget {
                    Button {
                        HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                        onOpenFileBrowser(fileRequest)
                    } label: {
                        Label("Browse Files", systemImage: "folder")
                            .labelStyle(.iconOnly)
                    }
                    .accessibilityLabel("Browse Workspace Files")
                    .accessibilityIdentifier("nativeChat.browseFilesButton")
                }

                if let onToggleInspector {
                    Button {
                        guard AppLockPolicy.allowsWorkspaceInspectorPresentation(isLocked: appLock.isLocked) else { return }
                        HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                        onToggleInspector()
                    } label: {
                        Label(
                            isInspectorOpen ? "Hide Inspector" : "Show Inspector",
                            systemImage: isInspectorOpen ? "sidebar.right" : "sidebar.trailing"
                        )
                        .labelStyle(.iconOnly)
                        .foregroundStyle(isInspectorOpen ? PocketTheme.accent : PocketTheme.text)
                    }
                    .keyboardShortcut("i", modifiers: [.command, .option])
                    .disabled(!AppLockPolicy.allowsWorkspaceInspectorPresentation(isLocked: appLock.isLocked))
                    .accessibilityLabel(isInspectorOpen ? "Hide Inspector" : "Show Inspector")
                    .accessibilityIdentifier("nativeChat.toggleInspectorButton")
                }

                if let diffRequest = target.diffViewerRequest {
                    Button {
                        HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                        onOpenDiffViewer(diffRequest)
                    } label: {
                        Label(
                            target.isCodingSession ? "View Diff" : "Artifacts",
                            systemImage: target.isCodingSession ? "doc.text.magnifyingglass" : "doc.richtext"
                        )
                        .labelStyle(.iconOnly)
                    }
                    .accessibilityLabel(target.isCodingSession ? "View Diff" : "View Artifacts")
                    .accessibilityIdentifier("nativeChat.viewDiffButton")
                }
            }

            ToolbarItem(placement: .topBarTrailing) {
                Button {
                    HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                    onOpenFullWebView(target.fullWebHashRoute)
                } label: {
                    Text("Full View")
                        .font(.caption.weight(.semibold))
                        .lineLimit(1)
                        .fixedSize(horizontal: true, vertical: false)
                }
                .foregroundStyle(PocketTheme.accent)
                .accessibilityLabel("Open Full View in WebView")
                .accessibilityIdentifier("nativeChat.fullViewButton")
            }
        }
        .accessibilityIdentifier("nativeChat.view")
        .onAppear {
            // Compact iPhone / compact iPad `NativeChatView` must always opt out of
            // Mac/wide-iPad in-place resume, even when reusing a pooled store after a
            // wide -> compact transition on iPad (PA-445).
            chatStore.setMacNativeChatOptIns(false)
        }
        .task(id: "\(ObjectIdentifier(chatStore)):\(profile.id.uuidString):\(target.id)") {
            chatStore.setMacNativeChatOptIns(false)
            speechRecognizer.onTranscriptChanged = { recognized, _ in
                guard !appLock.isLocked else { return }
                chatStore.draftText = OnDeviceSpeechPolicy.mergeDictatedText(
                    base: dictationBaseText,
                    dictated: recognized
                )
            }
            chatStore.onApprovalHaptic = { style in
                HapticsManager.shared.trigger(style, isLocked: appLock.isLocked)
            }
            chatStore.onRequiresFullView = { route in
                onOpenFullWebView(route)
            }
            let alreadyLoadedSameTarget = chatStore.target?.id == target.id
                && (!chatStore.timeline.isEmpty || chatStore.isConnectedStream || chatStore.isStreaming)
            if alreadyLoadedSameTarget {
                await chatStore.resumeOrOpen(target: target, profile: profile)
            } else {
                await chatStore.open(target: target, profile: profile)
            }
        }
        .onChange(of: chatStore.isStreaming) { wasStreaming, isNowStreaming in
            if wasStreaming && !isNowStreaming && !appLock.isLocked {
                onTurnCompleted?()
            }
        }
        .onChange(of: appLock.isLocked) { _, locked in
            if locked {
                speechRecognizer.handleAppLock()
                expandedApprovalIDs.removeAll()
                showingPhotoPicker = false
                showingCameraPicker = false
                showingDocumentScanner = false
                showingLiveTextScanner = false
                editingQueuedItem = nil
                editingQueuedDraftText = ""
                showingLocalSummarySheet = false
            }
        }
        .onChange(of: selectedPhotoItems) { _, items in
            guard !items.isEmpty else { return }
            let picked = items
            selectedPhotoItems = []
            Task { @MainActor in
                await importPhotoItems(picked)
            }
        }
        .onDisappear {
            speechRecognizer.cancel()
            expandedApprovalIDs.removeAll()
            if shouldKeepStreamOnDisappear?() != true {
                chatStore.disconnectStreamsForDisappear(targetID: target.id)
            }
        }
        .photosPicker(
            isPresented: $showingPhotoPicker,
            selection: $selectedPhotoItems,
            maxSelectionCount: max(1, SharePayloadExtractor.maxAttachments - chatStore.stagedAttachments.count),
            matching: .images
        )
        .sheet(isPresented: $showingCameraPicker) {
            NativeChatCameraPicker(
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
        .sheet(item: $editingQueuedItem) { item in
            NavigationStack {
                Form {
                    Section("Queued Prompt #\(item.position)") {
                        TextEditor(text: $editingQueuedDraftText)
                            .frame(minHeight: 120)
                            .font(.body)
                            .accessibilityIdentifier("nativeChat.editQueuedPromptField")
                    }
                }
                .navigationTitle("Edit Queued Prompt")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("Cancel") {
                            editingQueuedItem = nil
                            editingQueuedDraftText = ""
                        }
                    }
                    ToolbarItem(placement: .confirmationAction) {
                        Button("Save") {
                            let updated = editingQueuedDraftText.trimmingCharacters(in: .whitespacesAndNewlines)
                            let targetItem = item
                            editingQueuedItem = nil
                            editingQueuedDraftText = ""
                            guard !updated.isEmpty else { return }
                            HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                            Task {
                                await chatStore.editQueuedPrompt(
                                    itemID: targetItem.id,
                                    newText: updated,
                                    profile: profile
                                )
                            }
                        }
                        .fontWeight(.semibold)
                        .disabled(editingQueuedDraftText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                        .accessibilityIdentifier("nativeChat.saveQueuedPromptButton")
                    }
                }
            }
            .presentationDetents([.medium])
            .preferredColorScheme(.light)
            .accessibilityIdentifier("nativeChat.editQueuedPromptSheet")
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
        .fullScreenCover(isPresented: $showingDocumentScanner) {
            DocumentScannerView(
                request: DocumentScanRequest(
                    requestId: "chat_\(UUID().uuidString.prefix(8))",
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
        .fullScreenCover(isPresented: $showingLiveTextScanner) {
            LiveTextScannerView(
                request: LiveTextScanRequest(
                    requestId: "chat_lt_\(UUID().uuidString.prefix(8))",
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
        .alert(
            "On-Device Dictation Unavailable",
            isPresented: Binding(
                get: { speechRecognizer.cloudDisclosureMessage != nil },
                set: { if !$0 { speechRecognizer.dismissCloudDisclosure() } }
            )
        ) {
            Button("Use Apple Dictation") {
                speechRecognizer.dismissCloudDisclosure()
                Task {
                    await speechRecognizer.start(isLocked: appLock.isLocked, allowCloudFallback: true)
                }
            }
            Button("Cancel", role: .cancel) {
                speechRecognizer.dismissCloudDisclosure()
            }
        } message: {
            Text(speechRecognizer.cloudDisclosureMessage ?? "")
        }
    }

    // MARK: - Transcript

    private var transcriptScrollView: some View {
        let turnGroups = NativeChatTurnGrouper.group(chatStore.timeline)
        return ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 12, pinnedViews: [.sectionHeaders]) {
                    if chatStore.isLoadingHistory && chatStore.timeline.isEmpty {
                        HStack(spacing: 10) {
                            ProgressView()
                            Text("Loading conversation…")
                                .font(.subheadline)
                                .foregroundStyle(PocketTheme.textDim)
                        }
                        .frame(maxWidth: .infinity, alignment: .center)
                        .padding(.vertical, 40)
                    } else if chatStore.timeline.isEmpty && !chatStore.isStreaming {
                        emptyChatPlaceholder
                    } else {
                        ForEach(turnGroups) { group in
                            if let prompt = group.promptItem {
                                Section {
                                    ForEach(group.bodyItems) { item in
                                        highlightedTimelineRow(item)
                                            .id(item.id)
                                            .onAppear {
                                                visibleTimelineItemIDs.insert(item.id)
                                                recordScrollAnchor()
                                            }
                                            .onDisappear {
                                                visibleTimelineItemIDs.remove(item.id)
                                                recordScrollAnchor()
                                            }
                                    }
                                } header: {
                                    pinnedPromptHeader(prompt)
                                        .id(prompt.id)
                                        .onAppear {
                                            visibleTimelineItemIDs.insert(prompt.id)
                                            recordScrollAnchor()
                                        }
                                        .onDisappear {
                                            visibleTimelineItemIDs.remove(prompt.id)
                                            recordScrollAnchor()
                                        }
                                }
                            } else {
                                ForEach(group.bodyItems) { item in
                                    highlightedTimelineRow(item)
                                        .id(item.id)
                                        .onAppear {
                                            visibleTimelineItemIDs.insert(item.id)
                                            recordScrollAnchor()
                                        }
                                        .onDisappear {
                                            visibleTimelineItemIDs.remove(item.id)
                                            recordScrollAnchor()
                                        }
                                }
                            }
                        }
                    }

                    if chatStore.isStreaming && !hasTrailingStreamingBubble {
                        HStack(spacing: 8) {
                            ProgressView()
                                .controlSize(.small)
                            Text("Streaming response…")
                                .font(.caption)
                                .foregroundStyle(PocketTheme.textDim)
                        }
                        .padding(.horizontal, 4)
                    }

                    Color.clear
                        .frame(height: 8)
                        .id(NativeChatScrollMemory.bottomAnchorID)
                        .onAppear {
                            isBottomAnchorVisible = true
                            restoredScrolledUpAnchor = false
                            recordScrollAnchor()
                        }
                        .onDisappear {
                            isBottomAnchorVisible = false
                            recordScrollAnchor()
                        }
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 12)
            }
            .scrollDismissesKeyboard(.interactively)
            .onChange(of: chatStore.streamTick) { _, _ in
                guard chatStore.highlightedTimelineItemID == nil else { return }
                if scrollMemory != nil && restoredScrolledUpAnchor && !isBottomAnchorVisible {
                    return
                }
                withAnimation(.easeOut(duration: 0.12)) {
                    proxy.scrollTo(NativeChatScrollMemory.bottomAnchorID, anchor: .bottom)
                }
            }
            .onAppear {
                didRestoreScrollForTarget = false
                restoredScrolledUpAnchor = false
                if let jumpID = chatStore.highlightedTimelineItemID {
                    proxy.scrollTo(jumpID, anchor: .center)
                    didRestoreScrollForTarget = true
                } else {
                    restoreSavedScrollIfNeeded(using: proxy)
                }
            }
            .onChange(of: chatStore.timeline.count) { _, newCount in
                guard newCount > 0, !didRestoreScrollForTarget, chatStore.highlightedTimelineItemID == nil else { return }
                restoreSavedScrollIfNeeded(using: proxy)
            }
            .onChange(of: chatStore.jumpScrollTick) { _, _ in
                guard let jumpID = chatStore.highlightedTimelineItemID else { return }
                withAnimation(.easeInOut(duration: 0.28)) {
                    proxy.scrollTo(jumpID, anchor: .center)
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

    private var hasTrailingStreamingBubble: Bool {
        guard let last = chatStore.timeline.last else { return false }
        if case .message(_, .assistant, _, _, true, _) = last { return true }
        if case .thinking(_, _, true) = last { return true }
        return false
    }

    private func recordScrollAnchor() {
        guard let scrollMemory, !appLock.isLocked, !chatStore.timeline.isEmpty else { return }
        if isBottomAnchorVisible {
            scrollMemory.save(anchorID: NativeChatScrollMemory.bottomAnchorID, for: target.id)
            return
        }
        if let firstVisible = chatStore.timeline.first(where: { visibleTimelineItemIDs.contains($0.id) }) {
            scrollMemory.save(anchorID: firstVisible.id, for: target.id)
        }
    }

    private func restoreSavedScrollIfNeeded(using proxy: ScrollViewProxy) {
        guard !didRestoreScrollForTarget,
              !appLock.isLocked,
              !chatStore.timeline.isEmpty,
              let savedAnchor = scrollMemory?.anchorID(for: target.id) else {
            return
        }
        didRestoreScrollForTarget = true
        restoredScrolledUpAnchor = savedAnchor != NativeChatScrollMemory.bottomAnchorID
        let anchor: UnitPoint = (savedAnchor == NativeChatScrollMemory.bottomAnchorID) ? .bottom : .top
        DispatchQueue.main.async {
            proxy.scrollTo(savedAnchor, anchor: anchor)
        }
    }

    private var emptyChatPlaceholder: some View {
        VStack(spacing: 10) {
            Image(systemName: target.isPlannerChat ? "sparkles" : "chevron.left.forwardslash.chevron.right")
                .font(.title2)
                .foregroundStyle(isEmbeddedInWideFrame ? Color.accentColor : PocketTheme.accent)
            Text("Ready to chat")
                .font(.headline)
                .foregroundStyle(isEmbeddedInWideFrame ? Color.primary : PocketTheme.text)
            Text("Send a message below for 120 Hz native streaming, or tap Full View anytime for full desktop tools.")
                .font(.footnote)
                .foregroundStyle(isEmbeddedInWideFrame ? Color.secondary : PocketTheme.textDim)
                .multilineTextAlignment(.center)
                .frame(maxWidth: 320)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 48)
    }

    @ViewBuilder
    private func timelineRow(_ item: NativeChatTimelineItem) -> some View {
        switch item {
        case .message(let id, let role, let text, let attachmentNames, let isStreaming, let isInterim):
            if role == .user {
                userMessageBubble(text: text, attachmentNames: attachmentNames)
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
                        .foregroundStyle(PocketTheme.danger)
                }
                if let label = stats.compactLabel {
                    Text(label)
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(PocketTheme.textDim)
                }
                Spacer()
            }
            .padding(.horizontal, 4)
        }
    }

    @ViewBuilder
    private func highlightedTimelineRow(_ item: NativeChatTimelineItem) -> some View {
        let isJumpHighlighted = chatStore.highlightedTimelineItemID == item.id
        timelineRow(item)
            .padding(isJumpHighlighted ? 6 : 0)
            .background {
                if isJumpHighlighted {
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .fill(PocketTheme.accent.opacity(0.11))
                }
            }
            .overlay {
                if isJumpHighlighted {
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .stroke(PocketTheme.accent.opacity(0.65), lineWidth: 1.5)
                }
            }
            .animation(.easeInOut(duration: 0.25), value: isJumpHighlighted)
            .id(item.id)
            .accessibilityAddTraits(isJumpHighlighted ? [.isSelected] : [])
    }

    @ViewBuilder
    private func pinnedPromptHeader(_ item: NativeChatTimelineItem) -> some View {
        if case .message(let id, .user, let text, let attachmentNames, _, _) = item {
            let isExpandable = text.count > 160 || text.components(separatedBy: "\n").count > 3
            let isExpanded = expandedPromptIDs.contains(id)
            let isJumpHighlighted = chatStore.highlightedTimelineItemID == item.id
            VStack(spacing: 0) {
                userMessageBubble(
                    text: text,
                    attachmentNames: attachmentNames,
                    lineLimit: (isExpandable && !isExpanded) ? 3 : nil,
                    toggleHint: isExpandable ? (isExpanded ? "Show less" : "Show more") : nil
                )
                .contentShape(Rectangle())
                .onTapGesture {
                    guard isExpandable else { return }
                    withAnimation(.easeInOut(duration: 0.18)) {
                        if isExpanded {
                            expandedPromptIDs.remove(id)
                        } else {
                            expandedPromptIDs.insert(id)
                        }
                    }
                }
                .padding(.vertical, 4)
                .padding(isJumpHighlighted ? 4 : 0)
                .overlay {
                    if isJumpHighlighted {
                        RoundedRectangle(cornerRadius: 14, style: .continuous)
                            .stroke(PocketTheme.accent.opacity(0.65), lineWidth: 1.5)
                    }
                }
            }
            .frame(maxWidth: .infinity)
            .background(PocketTheme.background.opacity(0.96))
            .accessibilityAddTraits(isJumpHighlighted ? [.isSelected] : [])
        }
    }

    private func userMessageBubble(
        text: String,
        attachmentNames: [String],
        lineLimit: Int? = nil,
        toggleHint: String? = nil
    ) -> some View {
        HStack {
            Spacer(minLength: 44)
            VStack(alignment: .trailing, spacing: 6) {
                if !text.isEmpty {
                    Text(text)
                        .font(.system(size: 15))
                        .lineSpacing(3)
                        .foregroundStyle(.white)
                        .lineLimit(lineLimit)
                        .truncationMode(.tail)
                        .textSelection(.enabled)
                }
                if let toggleHint {
                    Text(toggleHint)
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(.white.opacity(0.82))
                }
                if !attachmentNames.isEmpty {
                    HStack(spacing: 6) {
                        ForEach(attachmentNames, id: \.self) { name in
                            Label(name, systemImage: "paperclip")
                                .font(.caption2.weight(.medium))
                                .foregroundStyle(.white.opacity(0.92))
                                .padding(.horizontal, 8)
                                .padding(.vertical, 3)
                                .background(Color.white.opacity(0.18), in: Capsule())
                        }
                    }
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 10)
            .background(PocketTheme.accent, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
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
        let baseSize: CGFloat = isInterim ? 14 : 15
        let baseColor: Color = isInterim ? PocketTheme.textDim : PocketTheme.text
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
                        .fill(PocketTheme.accent)
                        .frame(width: 6, height: 6)
                    Text("Streaming…")
                        .font(.caption2)
                        .foregroundStyle(PocketTheme.textDim)
                }
                .padding(.top, 6)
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
            return level <= 2 ? 14 : 11
        case .codeBlock, .table, .callout, .blockquote:
            return 8
        case .divider:
            return 8
        case .bulletItem, .numberedItem, .checklistItem:
            return Self.isChatListBlock(previous) ? 4 : 6
        case .paragraph:
            if case .heading = previous { return 4 }
            return 8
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
            styledInlineMarkdown(headingText, fontSize: chatHeadingSize(level), weight: level <= 2 ? .bold : .semibold, color: PocketTheme.text)
                .lineSpacing(2)
                .fixedSize(horizontal: false, vertical: true)
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)

        case .paragraph(let segments):
            let raw = plainMarkdownText(from: segments)
            styledInlineMarkdown(raw, fontSize: baseSize, weight: .regular, color: baseColor)
                .lineSpacing(4)
                .fixedSize(horizontal: false, vertical: true)
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)

        case .bulletItem(let segments, let indentLevel):
            let raw = plainMarkdownText(from: segments)
            HStack(alignment: .firstTextBaseline, spacing: 7) {
                Text(indentLevel == 0 ? "•" : "◦")
                    .font(.system(size: baseSize, weight: .semibold))
                    .foregroundStyle(PocketTheme.textDim)
                    .frame(width: 10, alignment: .center)
                styledInlineMarkdown(raw, fontSize: baseSize, weight: .regular, color: baseColor)
                    .lineSpacing(4)
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .padding(.leading, 4 + CGFloat(indentLevel) * 16)

        case .numberedItem(let number, let segments, let indentLevel):
            let raw = plainMarkdownText(from: segments)
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Text("\(number).")
                    .font(.system(size: baseSize, weight: .medium).monospacedDigit())
                    .foregroundStyle(PocketTheme.textDim)
                    .frame(minWidth: 18, alignment: .trailing)
                styledInlineMarkdown(raw, fontSize: baseSize, weight: .regular, color: baseColor)
                    .lineSpacing(4)
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .padding(.leading, 2 + CGFloat(indentLevel) * 16)

        case .checklistItem(_, _, let checked, let segments, let indentLevel):
            let raw = plainMarkdownText(from: segments)
            HStack(alignment: .top, spacing: 7) {
                Image(systemName: checked ? "checkmark.square.fill" : "square")
                    .font(.system(size: 15))
                    .foregroundStyle(checked ? PocketTheme.ok : PocketTheme.textDim)
                    .padding(.top, 2)
                styledInlineMarkdown(raw, fontSize: baseSize, weight: .regular, color: checked ? PocketTheme.textDim : baseColor, strikethrough: checked)
                    .lineSpacing(4)
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .padding(.leading, 2 + CGFloat(indentLevel) * 16)

        case .blockquote(let segments):
            let raw = plainMarkdownText(from: segments)
            HStack(alignment: .top, spacing: 10) {
                RoundedRectangle(cornerRadius: 1.5)
                    .fill(PocketTheme.borderStrong)
                    .frame(width: 3)
                styledInlineMarkdown(raw, fontSize: baseSize, weight: .regular, color: PocketTheme.textDim, italic: true)
                    .lineSpacing(4)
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
                    .foregroundStyle(PocketTheme.accent)
                if !body.isEmpty {
                    styledInlineMarkdown(body, fontSize: 14, weight: .regular, color: baseColor)
                        .lineSpacing(3.5)
                        .fixedSize(horizontal: false, vertical: true)
                        .textSelection(.enabled)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 12)
            .padding(.vertical, 9)
            .background(PocketTheme.elevated, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .stroke(PocketTheme.border, lineWidth: 1)
            )

        case .table(let headers, let alignments, let rows):
            chatMarkdownTableView(headers: headers, alignments: alignments, rows: rows)

        case .divider:
            Divider()
                .overlay(PocketTheme.border)
                .padding(.vertical, 4)

        case .codeBlock(let language, let code):
            codeBlockCard(
                blockID: "\(messageID):b\(blockIndex)",
                language: language,
                code: code
            )
        }
    }

    private func chatHeadingSize(_ level: Int) -> CGFloat {
        switch level {
        case 1: return 20
        case 2: return 18
        case 3: return 16
        default: return 15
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
            return min(220, max(88, CGFloat(maxLen) * 7.6 + 24))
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
                        styledInlineMarkdown(cell, fontSize: 13, weight: .semibold, color: PocketTheme.text)
                            .frame(width: max(40, widths[col] - 18), alignment: align(col))
                            .fixedSize(horizontal: false, vertical: true)
                            .padding(.horizontal, 9)
                            .padding(.vertical, 7)
                    }
                }
                .frame(width: totalWidth, alignment: .leading)
                .background(PocketTheme.elevated)
                Divider()
                ForEach(Array(rows.enumerated()), id: \.offset) { rIdx, row in
                    HStack(alignment: .top, spacing: 0) {
                        ForEach(0..<colCount, id: \.self) { col in
                            let cell = col < row.count ? plainMarkdownText(from: row[col]) : ""
                            styledInlineMarkdown(cell, fontSize: 13, weight: .regular, color: PocketTheme.text)
                                .frame(width: max(40, widths[col] - 18), alignment: align(col))
                                .fixedSize(horizontal: false, vertical: true)
                                .padding(.horizontal, 9)
                                .padding(.vertical, 7)
                        }
                    }
                    .frame(width: totalWidth, alignment: .leading)
                    .background(rIdx.isMultiple(of: 2) ? PocketTheme.background : PocketTheme.elevated.opacity(0.45))
                    if rIdx + 1 < rows.count { Divider() }
                }
            }
            .frame(width: totalWidth, alignment: .leading)
            .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .stroke(PocketTheme.border, lineWidth: 1)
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
        let codeFont: Font = .system(size: max(11.5, fontSize - 2), weight: .regular, design: .monospaced)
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
                attributed[range].backgroundColor = PocketTheme.elevated
                attributed[range].foregroundColor = PocketTheme.ink
            }
            for range in linkRanges {
                attributed[range].foregroundColor = PocketTheme.accent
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
        let isCopied = copiedCodeBlockID == blockID
        let lines = code.components(separatedBy: "\n")
        return VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text((language?.isEmpty == false) ? language! : "code")
                    .font(.caption2.monospaced().weight(.semibold))
                    .foregroundStyle(Color.white.opacity(0.75))
                Spacer()
                Button {
                    UIPasteboard.general.string = code
                    HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                    copiedCodeBlockID = blockID
                    Task {
                        try? await Task.sleep(nanoseconds: 1_500_000_000)
                        if copiedCodeBlockID == blockID {
                            copiedCodeBlockID = nil
                        }
                    }
                } label: {
                    Label(isCopied ? "Copied" : "Copy", systemImage: isCopied ? "checkmark" : "doc.on.doc")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(isCopied ? PocketTheme.ok : Color.white.opacity(0.9))
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("nativeChat.copyCode.\(blockID)")
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 7)
            .background(Color(white: 0.14))

            ScrollView(.horizontal, showsIndicators: true) {
                VStack(alignment: .leading, spacing: 2) {
                    ForEach(Array(lines.enumerated()), id: \.offset) { _, line in
                        syntaxTintedLine(line)
                            .font(.system(size: 12.5, design: .monospaced))
                            .fixedSize(horizontal: true, vertical: false)
                    }
                }
                .textSelection(.enabled)
                .padding(12)
            }
            .background(Color(red: 0x0B / 255.0, green: 0x0E / 255.0, blue: 0x13 / 255.0))
        }
        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .stroke(Color.white.opacity(0.1), lineWidth: 0.75)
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
        case .plain: return Color(white: 0.92)
        case .keyword: return Color(red: 0xFF / 255.0, green: 0x7B / 255.0, blue: 0xB0 / 255.0)
        case .string: return Color(red: 0xA5 / 255.0, green: 0xD6 / 255.0, blue: 0xFF / 255.0)
        case .comment: return Color(white: 0.54)
        case .number: return Color(red: 0x79 / 255.0, green: 0xC0 / 255.0, blue: 0xFF / 255.0)
        case .typeName: return Color(red: 0xFF / 255.0, green: 0xA6 / 255.0, blue: 0x57 / 255.0)
        }
    }

    // MARK: - Collapsible Thinking & Tool Pills

    private func thinkingPill(id: String, text: String, isStreaming: Bool) -> some View {
        let isExpanded = expandedThinkingIDs.contains(id)
        return VStack(alignment: .leading, spacing: 6) {
            Button {
                HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                if isExpanded { expandedThinkingIDs.remove(id) } else { expandedThinkingIDs.insert(id) }
            } label: {
                HStack(spacing: 6) {
                    if isStreaming {
                        ProgressView().controlSize(.mini)
                    } else {
                        Image(systemName: "brain")
                            .font(.caption2)
                    }
                    Text(isStreaming ? "Thinking…" : "Thought process")
                        .font(.caption.weight(.medium))
                    Spacer(minLength: 4)
                    Image(systemName: isExpanded ? "chevron.up" : "chevron.down")
                        .font(.caption2)
                }
                .foregroundStyle(PocketTheme.textDim)
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .background(PocketTheme.elevated, in: Capsule())
            }
            .buttonStyle(.plain)

            if isExpanded {
                Text(text)
                    .font(.caption)
                    .foregroundStyle(PocketTheme.textDim)
                    .textSelection(.enabled)
                    .padding(10)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(PocketTheme.elevated.opacity(0.75), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            }
        }
    }

    private func toolCallPill(_ tool: NativeChatToolCallItem) -> some View {
        let isExpanded = expandedToolIDs.contains(tool.id)
        return VStack(alignment: .leading, spacing: 6) {
            Button {
                HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                if isExpanded { expandedToolIDs.remove(tool.id) } else { expandedToolIDs.insert(tool.id) }
            } label: {
                HStack(spacing: 8) {
                    toolStatusIcon(tool.status)
                    Text(tool.name)
                        .font(.caption.monospaced().weight(.semibold))
                        .foregroundStyle(PocketTheme.text)
                    Text(tool.summary)
                        .font(.caption)
                        .foregroundStyle(PocketTheme.textDim)
                        .lineLimit(1)
                    Spacer(minLength: 4)
                    Image(systemName: isExpanded ? "chevron.up" : "chevron.down")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(PocketTheme.textDim)
                }
                .padding(.horizontal, 11)
                .padding(.vertical, 7)
                .background(PocketTheme.elevated, in: Capsule())
                .overlay(Capsule().stroke(PocketTheme.border, lineWidth: 0.75))
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("nativeChat.toolPill.\(tool.id)")

            if isExpanded {
                VStack(alignment: .leading, spacing: 6) {
                    if let filePath = tool.filePath, !filePath.isEmpty {
                        Text(filePath)
                            .font(.caption2.monospaced())
                            .foregroundStyle(PocketTheme.accent)
                            .textSelection(.enabled)
                    }
                    if let input = tool.inputPreview, !input.isEmpty {
                        Text("Input: \(input)")
                            .font(.caption2.monospaced())
                            .foregroundStyle(PocketTheme.textDim)
                            .textSelection(.enabled)
                    }
                    if let output = tool.outputPreview, !output.isEmpty {
                        Divider()
                        Text(output)
                            .font(.caption2.monospaced())
                            .foregroundStyle(tool.status == .error ? PocketTheme.danger : PocketTheme.text)
                            .textSelection(.enabled)
                            .lineLimit(14)

                        if summaryManager.shouldShowAction(isLocked: appLock.isLocked),
                           (tool.status == .error || output.count >= 240) {
                            Button {
                                guard summaryManager.summarize(
                                    rawText: output,
                                    kind: .terminalErrorLog,
                                    sourceTitle: "\(tool.name) output",
                                    isLocked: appLock.isLocked
                                ) else { return }
                                showingLocalSummarySheet = true
                            } label: {
                                Label("Summarize Error Log On Device", systemImage: "sparkles")
                                    .font(.caption2.weight(.semibold))
                            }
                            .buttonStyle(.bordered)
                            .controlSize(.mini)
                            .tint(PocketTheme.accent)
                            .accessibilityIdentifier("nativeChat.toolSummarize.\(tool.id)")
                        }
                    }
                }
                .padding(10)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(PocketTheme.elevated.opacity(0.8), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .stroke(PocketTheme.border, lineWidth: 0.5)
                )
            }
        }
    }

    @ViewBuilder
    private func toolStatusIcon(_ status: NativeChatToolStatus) -> some View {
        switch status {
        case .running:
            ProgressView()
                .controlSize(.mini)
        case .ok:
            Image(systemName: "checkmark.circle.fill")
                .font(.caption)
                .foregroundStyle(PocketTheme.ok)
        case .error:
            Image(systemName: "xmark.circle.fill")
                .font(.caption)
                .foregroundStyle(PocketTheme.danger)
        case .denied:
            Image(systemName: "hand.raised.fill")
                .font(.caption)
                .foregroundStyle(PocketTheme.warn)
        }
    }

    private func noticeRow(level: String, text: String) -> some View {
        let tint: Color = level == "error" ? PocketTheme.danger : (level == "warn" ? PocketTheme.warn : PocketTheme.textDim)
        return HStack(spacing: 8) {
            Image(systemName: level == "error" ? "exclamationmark.triangle.fill" : "info.circle")
                .font(.caption)
                .foregroundStyle(tint)
            Text(text)
                .font(.caption)
                .foregroundStyle(PocketTheme.text)
                .textSelection(.enabled)
            Spacer()
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 7)
        .background(tint.opacity(0.08), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
    }

    // MARK: - Inline Shared Browser Human-Help Handoff Card (PA-400)

    private var pendingBrowserHelpsDock: some View {
        VStack(spacing: 8) {
            ForEach(chatStore.pendingBrowserHelps) { help in
                browserHelpCard(help, isInlineTimeline: false)
            }
        }
        .padding(.horizontal, 12)
        .padding(.top, 6)
    }

    private func browserHelpOpenRequest(for help: NativeChatBrowserHelpRequest) -> NativeBrowserOpenRequest {
        let chatID: String?
        if case .plannerChat(let id, _, _, _, _) = target {
            chatID = id
        } else {
            chatID = nil
        }
        return NativeBrowserOpenRequest(
            browserID: help.browserID,
            hostID: target.hostID,
            hostLabel: resolvedColorBadge?.label,
            label: target.displayTitle,
            initialHelpID: help.id,
            initialHelpReason: help.reason,
            initialChatID: chatID,
            initialChatTitle: target.displayTitle
        )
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
                    .foregroundStyle(help.resolvedOutcome == "done" ? PocketTheme.ok : PocketTheme.textDim)
                Text(
                    help.resolvedOutcome == "done"
                        ? "Browser handoff completed — handed back to agent."
                        : "Browser handoff cancelled."
                )
                .font(.caption)
                .foregroundStyle(PocketTheme.textDim)
                Spacer()
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 7)
            .background(PocketTheme.elevated, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            .accessibilityIdentifier("nativeChat.browserHelp.resolved.\(help.id)")
        } else {
            let openReq = browserHelpOpenRequest(for: help)
            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 8) {
                    Image(systemName: "globe.badge.chevron.backward")
                        .font(.title3)
                        .foregroundStyle(PocketTheme.warn)
                    VStack(alignment: .leading, spacing: 2) {
                        HStack(spacing: 6) {
                            Text("Browser help needed")
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(PocketTheme.text)
                            if let badge = resolvedColorBadge {
                                HostColorBadgePill(badge: badge, compact: true)
                            }
                        }
                        Text(help.reason)
                            .font(.caption)
                            .foregroundStyle(PocketTheme.textDim)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    Spacer()
                }

                HStack(spacing: 8) {
                    if let onOpenBrowser, NativeBrowserIDValidator.isValid(help.browserID) {
                        Button {
                            guard AppLockPolicy.allowsNativeBrowserPresentation(isLocked: appLock.isLocked) else { return }
                            HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                            onOpenBrowser(openReq)
                        } label: {
                            Label("Take Over Browser", systemImage: "hand.tap.fill")
                                .font(.caption.weight(.bold))
                                .foregroundStyle(.white)
                                .padding(.horizontal, 12)
                                .padding(.vertical, 7)
                                .background(PocketTheme.accent, in: Capsule())
                        }
                        .buttonStyle(.plain)
                        .disabled(appLock.isLocked)
                        .accessibilityIdentifier("nativeChat.browserHelp.takeOver.\(help.id)")
                    }

                    Button {
                        HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                        onOpenFullWebView(openReq.fullWebHashRoute)
                    } label: {
                        Label("Full Web View", systemImage: "safari")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(PocketTheme.accent)
                            .padding(.horizontal, 11)
                            .padding(.vertical, 7)
                            .background(PocketTheme.elevated, in: Capsule())
                            .overlay(Capsule().stroke(PocketTheme.border, lineWidth: 0.75))
                    }
                    .buttonStyle(.plain)
                    .disabled(appLock.isLocked)
                    .accessibilityIdentifier("nativeChat.browserHelp.fullWeb.\(help.id)")

                    Spacer()
                }
            }
            .padding(11)
            .background(PocketTheme.warn.opacity(isInlineTimeline ? 0.10 : 0.14), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .stroke(PocketTheme.warn.opacity(0.45), lineWidth: 1)
            )
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("nativeChat.browserHelp.card.\(help.id)")
        }
    }

    // MARK: - Inline Native Approval Card (NEVER Auto-Approves)

    private var pendingApprovalsDock: some View {
        VStack(spacing: 8) {
            ForEach(chatStore.pendingApprovals) { approval in
                approvalCard(approval)
            }
        }
        .padding(.horizontal, 12)
        .padding(.top, 6)
    }

    private func approvalCard(_ approval: NativeChatApprovalRequest) -> some View {
        let isBusy = chatStore.inFlightApprovalIDs.contains(approval.id)
        return VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Image(systemName: "hand.raised.circle.fill")
                    .font(.title3)
                    .foregroundStyle(PocketTheme.warn)
                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                        Text(approval.title)
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(PocketTheme.text)
                        if let badge = resolvedColorBadge {
                            HostColorBadgePill(badge: badge, compact: true)
                        }
                    }
                    Text(approval.displayName ?? approval.toolName)
                        .font(.caption.monospaced())
                        .foregroundStyle(PocketTheme.textDim)
                }
                Spacer()
            }

            if let path = approval.filePath, !path.isEmpty {
                Text(path)
                    .font(.caption2.monospaced())
                    .foregroundStyle(PocketTheme.accent)
                    .lineLimit(2)
                    .textSelection(.enabled)
            }
            if let reason = approval.reason, !reason.isEmpty {
                Text(reason)
                    .font(.caption)
                    .foregroundStyle(PocketTheme.textDim)
            }
            if let summary = approval.inputSummary, !summary.isEmpty {
                let isExpanded = expandedApprovalIDs.contains(approval.id)
                let needsToggle = summary.count > 160 || summary.contains("\n")

                VStack(alignment: .leading, spacing: 6) {
                    if isExpanded || !needsToggle {
                        ScrollView(.vertical) {
                            Text(summary)
                                .font(.caption2.monospaced())
                                .foregroundStyle(PocketTheme.text)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .textSelection(.enabled)
                        }
                        .frame(maxHeight: needsToggle ? 240 : 120)
                        .padding(7)
                        .background(PocketTheme.elevated, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                    } else {
                        Text(summary)
                            .font(.caption2.monospaced())
                            .foregroundStyle(PocketTheme.text)
                            .lineLimit(3)
                            .padding(7)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(PocketTheme.elevated, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                    }

                    if needsToggle {
                        Button {
                            withAnimation(.easeInOut(duration: 0.16)) {
                                if isExpanded {
                                    expandedApprovalIDs.remove(approval.id)
                                } else {
                                    expandedApprovalIDs.insert(approval.id)
                                }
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
                                        .foregroundStyle(PocketTheme.textDim)
                                }
                            }
                            .foregroundStyle(PocketTheme.accent)
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("nativeChat.approval.toggleFull.\(approval.id)")
                    }
                }
            }

            if approval.isInputTruncated {
                HStack(alignment: .top, spacing: 6) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .font(.caption)
                        .foregroundStyle(PocketTheme.warn)
                    let totalSuffix = approval.inputTotalChars.map { " (\($0) chars)" } ?? ""
                    Text("Command input exceeds the inline preview limit\(totalSuffix) and is truncated here. Open Full View to inspect the complete command before allowing.")
                        .font(.caption2)
                        .foregroundStyle(PocketTheme.text)
                }
                .padding(7)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(PocketTheme.warn.opacity(0.12), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                .accessibilityIdentifier("nativeChat.approval.truncatedNotice.\(approval.id)")
            }

            HStack(spacing: 8) {
                if approval.hasQuestions {
                    Button {
                        onOpenFullWebView(target.fullWebHashRoute)
                    } label: {
                        Label("Answer in Full View", systemImage: "arrow.up.right.square")
                            .font(.caption.weight(.semibold))
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)
                    .tint(PocketTheme.accent)
                    .accessibilityIdentifier("nativeChat.approval.openFullView.\(approval.id)")
                } else if !approval.allowsInlineApproval {
                    // Input was truncated beyond what is shown inline: strictly disable
                    // Allow / Always / Allow for Agent / Allow Globally and offer only
                    // Deny + Open Full View so hidden command tails are never approved unseen.
                    Button(role: .destructive) {
                        Task {
                            _ = await chatStore.resolveApproval(
                                approvalID: approval.id,
                                choice: .deny,
                                explicitUserAction: true,
                                profile: profile
                            )
                        }
                    } label: {
                        Label("Deny", systemImage: "xmark")
                            .font(.caption.weight(.semibold))
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .tint(PocketTheme.danger)
                    .disabled(isBusy || appLock.isLocked)
                    .accessibilityIdentifier("nativeChat.approval.deny.\(approval.id)")

                    Button {
                        onOpenFullWebView(target.fullWebHashRoute)
                    } label: {
                        Label("Full View", systemImage: "arrow.up.right.square")
                            .font(.caption.weight(.semibold))
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)
                    .tint(PocketTheme.accent)
                    .accessibilityIdentifier("nativeChat.approval.openFullView.\(approval.id)")
                } else {
                    Button {
                        Task {
                            _ = await chatStore.resolveApproval(
                                approvalID: approval.id,
                                choice: .allowOnce,
                                explicitUserAction: true,
                                profile: profile
                            )
                        }
                    } label: {
                        Label("Allow", systemImage: "checkmark")
                            .font(.caption.weight(.semibold))
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)
                    .tint(PocketTheme.ok)
                    .disabled(isBusy || appLock.isLocked)
                    .accessibilityIdentifier("nativeChat.approval.allow.\(approval.id)")

                    Button(role: .destructive) {
                        Task {
                            _ = await chatStore.resolveApproval(
                                approvalID: approval.id,
                                choice: .deny,
                                explicitUserAction: true,
                                profile: profile
                            )
                        }
                    } label: {
                        Label("Deny", systemImage: "xmark")
                            .font(.caption.weight(.semibold))
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .tint(PocketTheme.danger)
                    .disabled(isBusy || appLock.isLocked)
                    .accessibilityIdentifier("nativeChat.approval.deny.\(approval.id)")

                    if target.isPlannerChat && !approval.rememberScopes.isEmpty {
                        Menu {
                            if approval.rememberScopes.contains("workspace") {
                                Button("Allow for this Agent") {
                                    Task {
                                        _ = await chatStore.resolveApproval(
                                            approvalID: approval.id,
                                            choice: .allowWorkspace,
                                            explicitUserAction: true,
                                            profile: profile
                                        )
                                    }
                                }
                            }
                            if approval.rememberScopes.contains("global") {
                                Button("Allow Globally") {
                                    Task {
                                        _ = await chatStore.resolveApproval(
                                            approvalID: approval.id,
                                            choice: .allowGlobal,
                                            explicitUserAction: true,
                                            profile: profile
                                        )
                                    }
                                }
                            }
                        } label: {
                            Image(systemName: "ellipsis.circle")
                                .font(.subheadline)
                                .foregroundStyle(PocketTheme.textDim)
                        }
                        .disabled(isBusy || appLock.isLocked)
                        .accessibilityIdentifier("nativeChat.approval.moreScopes.\(approval.id)")
                    } else if target.isCodingSession && approval.canAllowForSession {
                        Button("Always") {
                            Task {
                                _ = await chatStore.resolveApproval(
                                    approvalID: approval.id,
                                    choice: .allowSession,
                                    explicitUserAction: true,
                                    profile: profile
                                )
                            }
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                        .disabled(isBusy || appLock.isLocked)
                        .accessibilityIdentifier("nativeChat.approval.allowSession.\(approval.id)")
                    }
                }
                Spacer()
                if isBusy {
                    ProgressView().controlSize(.small)
                }
            }
        }
        .padding(12)
        .pocketGlassSurface(in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .stroke(PocketTheme.warn.opacity(0.6), lineWidth: 1)
        )
        .accessibilityIdentifier("nativeChat.approvalCard.\(approval.id)")
    }

    // MARK: - Native Prompt Queue Manager Dock (PA-397)

    private var promptQueueManagerDock: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                Image(systemName: "text.line.first.and.arrowtriangle.forward")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(PocketTheme.accent)
                Text("Queued Follow-Ups (\(chatStore.queuedPrompts.count))")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(PocketTheme.text)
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
        .pocketGlassSurface(in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .stroke(PocketTheme.borderStrong, lineWidth: 0.75)
        )
        .padding(.horizontal, 12)
        .padding(.top, 6)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("nativeChat.promptQueueCard")
    }

    private func queuedPromptRow(_ item: NativeQueuedPromptItem) -> some View {
        let canUp = chatStore.canMoveQueuedPrompt(itemID: item.id, direction: .up)
        let canDown = chatStore.canMoveQueuedPrompt(itemID: item.id, direction: .down)
        return VStack(alignment: .leading, spacing: 5) {
            HStack(alignment: .top, spacing: 8) {
                Text("#\(item.position)")
                    .font(.caption2.monospacedDigit().weight(.bold))
                    .foregroundStyle(PocketTheme.accent)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(PocketTheme.accent.opacity(0.12), in: Capsule())

                VStack(alignment: .leading, spacing: 2) {
                    Text(item.text.isEmpty ? "(Queued prompt)" : item.text)
                        .font(.caption)
                        .foregroundStyle(PocketTheme.text)
                        .lineLimit(2)

                    if case .sessionServer(let treeRoot, let waitingForResume, let failedReason) = item.origin {
                        if let failedReason {
                            Text("Resume failed: \(failedReason)")
                                .font(.caption2)
                                .foregroundStyle(PocketTheme.danger)
                        } else if waitingForResume {
                            Text("Waiting for session resume in \(treeRoot)")
                                .font(.caption2)
                                .foregroundStyle(PocketTheme.textDim)
                        } else if !treeRoot.isEmpty {
                            Text("Waiting on working tree: \(treeRoot)")
                                .font(.caption2)
                                .foregroundStyle(PocketTheme.textDim)
                        }
                    } else if item.hasMediaAttachments {
                        Text(
                            item.attachmentNames.isEmpty
                                ? "Includes attached image"
                                : "Attachments: \(item.attachmentNames.joined(separator: ", "))"
                        )
                        .font(.caption2)
                        .foregroundStyle(PocketTheme.textDim)
                    }
                }

                Spacer(minLength: 4)
            }

            HStack(spacing: 6) {
                if canUp {
                    Button {
                        HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                        Task {
                            await chatStore.moveQueuedPrompt(itemID: item.id, direction: .up, profile: profile)
                        }
                    } label: {
                        Image(systemName: "arrow.up")
                            .font(.caption2.weight(.semibold))
                            .frame(width: 24, height: 22)
                            .background(PocketTheme.elevated, in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .disabled(chatStore.isMutatingQueue || appLock.isLocked)
                    .accessibilityLabel("Move queued prompt \(item.position) up")
                    .accessibilityIdentifier("nativeChat.queue.moveUp.\(item.id)")
                }

                if canDown {
                    Button {
                        HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                        Task {
                            await chatStore.moveQueuedPrompt(itemID: item.id, direction: .down, profile: profile)
                        }
                    } label: {
                        Image(systemName: "arrow.down")
                            .font(.caption2.weight(.semibold))
                            .frame(width: 24, height: 22)
                            .background(PocketTheme.elevated, in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .disabled(chatStore.isMutatingQueue || appLock.isLocked)
                    .accessibilityLabel("Move queued prompt \(item.position) down")
                    .accessibilityIdentifier("nativeChat.queue.moveDown.\(item.id)")
                }

                if item.canEdit {
                    Button {
                        editingQueuedDraftText = item.text
                        editingQueuedItem = item
                    } label: {
                        Label("Edit", systemImage: "pencil")
                            .font(.caption2.weight(.semibold))
                            .padding(.horizontal, 8)
                            .padding(.vertical, 3)
                            .background(PocketTheme.elevated, in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .foregroundStyle(PocketTheme.accent)
                    .disabled(chatStore.isMutatingQueue || appLock.isLocked)
                    .accessibilityIdentifier("nativeChat.queue.edit.\(item.id)")
                }

                if item.canForceSend {
                    Button {
                        HapticsManager.shared.trigger(.warning, isLocked: appLock.isLocked)
                        Task {
                            await chatStore.forceQueuedPrompt(itemID: item.id)
                        }
                    } label: {
                        Text("Send Anyway")
                            .font(.caption2.weight(.semibold))
                            .padding(.horizontal, 8)
                            .padding(.vertical, 3)
                            .background(PocketTheme.warn.opacity(0.14), in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .foregroundStyle(PocketTheme.warn)
                    .disabled(chatStore.isMutatingQueue || appLock.isLocked)
                    .accessibilityIdentifier("nativeChat.queue.force.\(item.id)")
                }

                Spacer(minLength: 4)

                Button(role: .destructive) {
                    HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                    Task {
                        await chatStore.cancelQueuedPrompt(itemID: item.id, profile: profile)
                    }
                } label: {
                    Label("Cancel", systemImage: "xmark")
                        .font(.caption2.weight(.semibold))
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3)
                        .background(PocketTheme.danger.opacity(0.12), in: Capsule())
                }
                .buttonStyle(.plain)
                .foregroundStyle(PocketTheme.danger)
                .disabled(chatStore.isMutatingQueue || appLock.isLocked)
                .accessibilityIdentifier("nativeChat.queue.cancel.\(item.id)")
            }
        }
        .padding(8)
        .background(PocketTheme.background, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .stroke(PocketTheme.border, lineWidth: 0.5)
        )
        .accessibilityIdentifier("nativeChat.queue.row.\(item.id)")
    }

    // MARK: - Floating Liquid Glass Composer

    private var floatingGlassComposer: some View {
        VStack(alignment: .leading, spacing: 6) {
            if chatStore.draftRecoveredBanner && !chatStore.draftText.isEmpty {
                HStack(spacing: 6) {
                    Image(systemName: "arrow.uturn.backward.circle.fill")
                        .font(.caption2)
                        .foregroundStyle(PocketTheme.accent)
                    Text("Recovered unsent draft")
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(PocketTheme.textDim)
                    Spacer()
                    Button("Clear") {
                        chatStore.discardCurrentDraft()
                    }
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(PocketTheme.danger)
                    .accessibilityIdentifier("nativeChat.clearRecoveredDraftButton")
                    Button {
                        chatStore.dismissRecoveredDraftBanner()
                    } label: {
                        Image(systemName: "xmark")
                            .font(.caption2)
                            .foregroundStyle(PocketTheme.textDim)
                    }
                    .buttonStyle(.plain)
                }
                .padding(.horizontal, 8)
                .accessibilityIdentifier("nativeChat.draftRecoveredBanner")
            }

            if !chatStore.stagedAttachments.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        ForEach(chatStore.stagedAttachments) { item in
                            HStack(spacing: 5) {
                                Image(systemName: item.systemImage)
                                    .font(.caption2)
                                    .foregroundStyle(PocketTheme.accent)
                                Text(item.fileName)
                                    .font(.caption2.weight(.medium))
                                    .foregroundStyle(PocketTheme.text)
                                    .lineLimit(1)
                                Button {
                                    chatStore.removeAttachment(id: item.id)
                                } label: {
                                    Image(systemName: "xmark.circle.fill")
                                        .font(.caption2)
                                        .foregroundStyle(PocketTheme.textDim)
                                }
                                .buttonStyle(.plain)
                            }
                            .padding(.horizontal, 8)
                            .padding(.vertical, 4)
                            .background(PocketTheme.elevated, in: Capsule())
                        }
                    }
                    .padding(.horizontal, 4)
                }
            }

            if chatStore.queuedPromptCount > 0 && chatStore.queuedPrompts.isEmpty {
                Text("\(chatStore.queuedPromptCount) queued follow-up\(chatStore.queuedPromptCount == 1 ? "" : "s")")
                    .font(.caption2.weight(.medium))
                    .foregroundStyle(PocketTheme.accent)
                    .padding(.horizontal, 6)
            }

            HStack(alignment: .bottom, spacing: 8) {
                Menu {
                    Button {
                        showingPhotoPicker = true
                    } label: {
                        Label("Photo Library", systemImage: "photo.on.rectangle")
                    }

                    if UIImagePickerController.isSourceTypeAvailable(.camera) {
                        Button {
                            showingCameraPicker = true
                        } label: {
                            Label("Take Photo", systemImage: "camera")
                        }
                    }

                    if DocumentScannerPresenter.isSupportedOnCurrentDevice {
                        Button {
                            showingDocumentScanner = true
                        } label: {
                            Label("Scan Document", systemImage: "doc.viewfinder")
                        }
                    }

                    if LiveTextScannerPresenter.isSupportedOnCurrentDevice {
                        Button {
                            showingLiveTextScanner = true
                        } label: {
                            Label("Live Text OCR", systemImage: "text.viewfinder")
                        }
                    }

                    Divider()

                    Button {
                        onOpenVoiceMode()
                    } label: {
                        Label("Full-Screen Voice Mode", systemImage: "waveform.circle")
                    }
                } label: {
                    Image(systemName: "plus.circle.fill")
                        .font(.title2)
                        .foregroundStyle(PocketTheme.accent)
                }
                .disabled(appLock.isLocked || !chatStore.sessionIsLive)
                .accessibilityLabel("Attach media, scan document, or Live Text OCR")
                .accessibilityIdentifier("nativeChat.attachMenuButton")

                TextField(
                    composerPlaceholder,
                    text: $chatStore.draftText,
                    axis: .vertical
                )
                .lineLimit(1...5)
                .font(.body)
                .focused($isComposerFocused)
                .disabled(appLock.isLocked || !chatStore.sessionIsLive)
                .padding(.vertical, 7)
                .padding(.horizontal, 10)
                .background(PocketTheme.background.opacity(0.75), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                .accessibilityIdentifier("nativeChat.composerInput")

                Button {
                    toggleDictation()
                } label: {
                    Image(systemName: speechRecognizer.isListening ? "mic.fill" : "mic")
                        .font(.body.weight(.semibold))
                        .foregroundStyle(speechRecognizer.isListening ? PocketTheme.danger : PocketTheme.textDim)
                        .frame(width: 32, height: 32)
                }
                .buttonStyle(.plain)
                .disabled(appLock.isLocked || !chatStore.sessionIsLive || !OnDeviceSpeechRecognizer.isFrameworkSupported)
                .accessibilityLabel(speechRecognizer.isListening ? "Stop dictation" : "On-device dictation")
                .accessibilityIdentifier("nativeChat.dictateButton")

                if chatStore.isStreaming && !canSendFromCompactComposer {
                    Button {
                        HapticsManager.shared.trigger(.warning, isLocked: appLock.isLocked)
                        Task { await chatStore.interrupt(profile: profile) }
                    } label: {
                        Image(systemName: "stop.circle.fill")
                            .font(.title2)
                            .foregroundStyle(PocketTheme.danger)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Interrupt")
                    .accessibilityIdentifier("nativeChat.interruptButton")
                } else {
                    Button {
                        guard canSendFromCompactComposer else { return }
                        speechRecognizer.stop()
                        restoredScrolledUpAnchor = false
                        HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                        Task { await chatStore.sendDraft(profile: profile) }
                    } label: {
                        Image(systemName: "arrow.up.circle.fill")
                            .font(.title2)
                            .foregroundStyle(canSendFromCompactComposer ? PocketTheme.accent : PocketTheme.borderStrong)
                    }
                    .buttonStyle(.plain)
                    .disabled(!canSendFromCompactComposer)
                    .accessibilityLabel("Send message")
                    .accessibilityIdentifier("nativeChat.sendButton")
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 8)
            .pocketGlassSurface(in: RoundedRectangle(cornerRadius: 24, style: .continuous))
        }
        .padding(.horizontal, 12)
        .padding(.top, 6)
        .padding(.bottom, 10)
    }

    private var canSendFromCompactComposer: Bool {
        chatStore.sessionIsLive && chatStore.canSendCurrentDraft
    }

    private var composerPlaceholder: String {
        if !chatStore.sessionIsLive {
            return "Finished — tap Full View to resume"
        }
        if speechRecognizer.isListening {
            return "Listening on device…"
        }
        if chatStore.isStreaming {
            return target.isPlannerChat ? "Queue follow-up message…" : "Queue follow-up after turn…"
        }
        return "Message \(target.displayTitle)…"
    }

    // MARK: - Capture Helpers

    private func toggleDictation() {
        guard !appLock.isLocked else { return }
        HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
        if speechRecognizer.isListening {
            speechRecognizer.stop()
        } else {
            dictationBaseText = chatStore.draftText
            Task {
                await speechRecognizer.start(isLocked: appLock.isLocked, allowCloudFallback: false)
            }
        }
    }

    private func attachCameraImage(_ image: UIImage) {
        guard let data = image.jpegData(compressionQuality: 0.85) else { return }
        chatStore.addAttachment(NativeChatComposerAttachment(
            fileName: "photo-\(Self.stamp()).jpg",
            mimeType: "image/jpeg",
            data: data,
            systemImage: "camera"
        ))
    }

    private func attachDocumentScan(_ result: DocumentScanResultPayload) {
        guard result.status == "done" else { return }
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

private struct NativeChatCameraPicker: UIViewControllerRepresentable {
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
