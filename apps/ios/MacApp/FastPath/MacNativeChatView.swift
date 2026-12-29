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
    public let onOpenFullWebView: (String) -> Void
    public let onOpenDiffViewer: (DiffViewerOpenRequest) -> Void
    public let onOpenBrowser: ((NativeBrowserOpenRequest) -> Void)?
    public let onOpenFilesInspector: () -> Void
    public let onToggleInspector: () -> Void
    public let onToast: (NativeToastPayload) -> Void
    public let onApprovalResolved: ((String) -> Void)?
    public let onTurnCompleted: (() -> Void)?

    @State private var expandedToolIDs: Set<String> = []
    @State private var expandedThinkingIDs: Set<String> = []
    @State private var expandedApprovalIDs: Set<String> = []
    @State private var expandedPromptIDs: Set<String> = []
    @State private var copiedCodeBlockID: String?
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
        onOpenFullWebView: @escaping (String) -> Void,
        onOpenDiffViewer: @escaping (DiffViewerOpenRequest) -> Void,
        onOpenBrowser: ((NativeBrowserOpenRequest) -> Void)? = nil,
        onOpenFilesInspector: @escaping () -> Void,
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
        self.onOpenFullWebView = onOpenFullWebView
        self.onOpenDiffViewer = onOpenDiffViewer
        self.onOpenBrowser = onOpenBrowser
        self.onOpenFilesInspector = onOpenFilesInspector
        self.onToggleInspector = onToggleInspector
        self.onToast = onToast
        self.onApprovalResolved = onApprovalResolved
        self.onTurnCompleted = onTurnCompleted
    }

    private var resolvedColorBadge: HostColorBadgeInfo? {
        HostColorTagResolver.resolveBadge(for: profile, hostID: target.hostID)
    }

    private var showsSkipPermissionsBanner: Bool {
        switch target {
        case .plannerChat(_, _, _, _, let skip): return skip
        case .codingSession(_, _, _, _, _, _, let skip): return skip
        case .conversation, .notesVault, .docWorkspace, .terminalSession: return false
        }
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
        expandedToolIDs.removeAll()
        expandedThinkingIDs.removeAll()
        expandedApprovalIDs.removeAll()
        copiedCodeBlockID = nil
        editingQueuedItem = nil
        editingQueuedDraftText = ""
        dictationBaseText = ""
    }

    // MARK: - Main Column Layout

    private var chatBodyContent: some View {
        VStack(spacing: 0) {
            chatHeaderBar

            if showsSkipPermissionsBanner {
                HStack(spacing: 8) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .font(.system(size: 12))
                    Text("Approvals are bypassed for this session.")
                        .font(.system(size: 12, weight: .semibold))
                    Spacer()
                }
                .foregroundStyle(.orange)
                .padding(.horizontal, 14)
                .padding(.vertical, 6)
                .background(Color.orange.opacity(0.12))
                .accessibilityIdentifier("macNativeChat.skipPermissionsBanner")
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

    // MARK: - Header Bar

    private var chatHeaderBar: some View {
        HStack(spacing: 10) {
            Circle()
                .fill(connectionDotColor)
                .frame(width: 8, height: 8)

            VStack(alignment: .leading, spacing: 1) {
                HStack(spacing: 6) {
                    Text(target.displayTitle)
                        .font(.system(size: 14.5, weight: .semibold))
                        .lineLimit(1)
                    if let badge = resolvedColorBadge {
                        MacHostColorBadgePill(badge: badge, compact: true)
                    }
                }
                HStack(spacing: 6) {
                    Text(chatStore.isReconnecting ? "Reconnecting…" : target.subtitle)
                        .font(.system(size: 12))
                        .foregroundStyle(chatStore.isReconnecting ? .orange : .secondary)
                        .lineLimit(1)
                    if let spendLabel = observedSpendLabel {
                        Text("· \(spendLabel)")
                            .font(.system(size: 11.5).monospacedDigit())
                            .foregroundStyle(.secondary)
                    }
                }
            }

            Spacer(minLength: 8)

            if target.isCodingSession {
                Button {
                    onOpenFilesInspector()
                } label: {
                    Label("Files", systemImage: "folder")
                        .font(.caption.weight(.medium))
                }
                .controlSize(.small)
                .disabled(appState.isLocked)
                .help("Browse workspace files and Code Reader (⌘⇧O)")
                .accessibilityIdentifier("macNativeChat.filesButton")
            }

            if let diffReq = target.diffViewerRequest {
                Button {
                    onOpenDiffViewer(diffReq)
                } label: {
                    Label(
                        target.isCodingSession ? "View Diff" : "Artifacts",
                        systemImage: target.isCodingSession ? "doc.text.magnifyingglass" : "doc.richtext"
                    )
                    .font(.caption.weight(.medium))
                }
                .controlSize(.small)
                .disabled(appState.isLocked)
                .help(target.isCodingSession ? "Open full Git diff viewer (⌘⇧D)" : "Inspect planner artifacts")
                .accessibilityIdentifier("macNativeChat.viewDiffButton")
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
                Label("Full Web", systemImage: "safari")
                    .font(.caption.weight(.semibold))
            }
            .controlSize(.small)
            .disabled(appState.isLocked)
            .help("Open this conversation in the full web view")
            .accessibilityIdentifier("macNativeChat.fullWebButton")
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 9)
        .background(Color(nsColor: .controlBackgroundColor))
        .overlay(alignment: .bottom) {
            Divider()
        }
    }

    private var connectionDotColor: Color {
        if chatStore.isStreaming { return .accentColor }
        if chatStore.isReconnecting { return .orange }
        if chatStore.isConnectedStream { return .green }
        return .secondary.opacity(0.6)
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
                            if let prompt = group.promptItem {
                                Section {
                                    ForEach(group.bodyItems) { item in
                                        highlightedTimelineRow(item)
                                    }
                                } header: {
                                    pinnedPromptHeader(prompt)
                                        .id(prompt.id)
                                }
                            } else {
                                ForEach(group.bodyItems) { item in
                                    highlightedTimelineRow(item)
                                }
                            }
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
                        .padding(.horizontal, 4)
                    }

                    Color.clear
                        .frame(height: 8)
                        .id("macNativeChat.bottomAnchor")
                }
                .padding(.horizontal, 18)
                .padding(.vertical, 14)
            }
            .onChange(of: chatStore.streamTick) { _, _ in
                guard chatStore.highlightedTimelineItemID == nil else { return }
                withAnimation(.easeOut(duration: 0.12)) {
                    proxy.scrollTo("macNativeChat.bottomAnchor", anchor: .bottom)
                }
            }
            .onAppear {
                if let jumpID = chatStore.highlightedTimelineItemID {
                    proxy.scrollTo(jumpID, anchor: .center)
                }
            }
            .onChange(of: chatStore.jumpScrollTick) { _, _ in
                guard let jumpID = chatStore.highlightedTimelineItemID else { return }
                withAnimation(.easeInOut(duration: 0.25)) {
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
    private func highlightedTimelineRow(_ item: NativeChatTimelineItem) -> some View {
        let isHighlighted = chatStore.highlightedTimelineItemID == item.id
        timelineRow(item)
            .padding(isHighlighted ? 6 : 0)
            .background {
                if isHighlighted {
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .fill(Color.accentColor.opacity(0.12))
                }
            }
            .overlay {
                if isHighlighted {
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .stroke(Color.accentColor.opacity(0.6), lineWidth: 1.5)
                }
            }
            .animation(.easeInOut(duration: 0.2), value: isHighlighted)
            .id(item.id)
    }

    @ViewBuilder
    private func pinnedPromptHeader(_ item: NativeChatTimelineItem) -> some View {
        if case .message(let id, .user, let text, let attachmentNames, _, _) = item {
            let isExpandable = text.count > 220 || text.components(separatedBy: "\n").count > 3
            let isExpanded = expandedPromptIDs.contains(id)
            let isHighlighted = chatStore.highlightedTimelineItemID == item.id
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
                    withAnimation(.easeInOut(duration: 0.16)) {
                        if isExpanded {
                            expandedPromptIDs.remove(id)
                        } else {
                            expandedPromptIDs.insert(id)
                        }
                    }
                }
                .padding(.vertical, 4)
                .padding(isHighlighted ? 4 : 0)
                .overlay {
                    if isHighlighted {
                        RoundedRectangle(cornerRadius: 12, style: .continuous)
                            .stroke(Color.accentColor.opacity(0.6), lineWidth: 1.5)
                    }
                }
            }
            .frame(maxWidth: .infinity)
            .background(Color(nsColor: .windowBackgroundColor).opacity(0.96))
        }
    }

    private func userMessageBubble(
        text: String,
        attachmentNames: [String],
        lineLimit: Int? = nil,
        toggleHint: String? = nil
    ) -> some View {
        HStack {
            Spacer(minLength: 72)
            VStack(alignment: .trailing, spacing: 6) {
                if !text.isEmpty {
                    Text(text)
                        .font(.system(size: 14.5))
                        .lineSpacing(4)
                        .foregroundStyle(.white)
                        .lineLimit(lineLimit)
                        .truncationMode(.tail)
                        .textSelection(.enabled)
                }
                if let toggleHint {
                    Text(toggleHint)
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(.white.opacity(0.84))
                }
                if !attachmentNames.isEmpty {
                    HStack(spacing: 6) {
                        ForEach(attachmentNames, id: \.self) { name in
                            Label(name, systemImage: "paperclip")
                                .font(.caption2.weight(.medium))
                                .foregroundStyle(.white.opacity(0.92))
                                .padding(.horizontal, 7)
                                .padding(.vertical, 2)
                                .background(Color.white.opacity(0.2), in: Capsule())
                        }
                    }
                }
            }
            .padding(.horizontal, 13)
            .padding(.vertical, 9)
            .background(Color.accentColor, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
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
        let isCopied = copiedCodeBlockID == blockID
        let lines = code.components(separatedBy: "\n")
        return VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text((language?.isEmpty == false) ? language! : "code")
                    .font(.system(size: 11.5, weight: .semibold, design: .monospaced))
                    .foregroundStyle(Color.white.opacity(0.76))
                Spacer()
                Button {
                    NSPasteboard.general.clearContents()
                    NSPasteboard.general.setString(code, forType: .string)
                    copiedCodeBlockID = blockID
                    onToast(NativeToastPayload(kind: .clipboard, message: "Copied code block"))
                    Task { @MainActor in
                        try? await Task.sleep(nanoseconds: 1_500_000_000)
                        if copiedCodeBlockID == blockID {
                            copiedCodeBlockID = nil
                        }
                    }
                } label: {
                    Label(isCopied ? "Copied" : "Copy", systemImage: isCopied ? "checkmark" : "doc.on.doc")
                        .font(.system(size: 11.5, weight: .semibold))
                        .foregroundStyle(isCopied ? Color.green : Color.white.opacity(0.9))
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("macNativeChat.copyCode.\(blockID)")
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
        return VStack(alignment: .leading, spacing: 6) {
            Button {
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
                        .font(.system(size: 12, weight: .medium))
                    Spacer(minLength: 4)
                    Image(systemName: isExpanded ? "chevron.up" : "chevron.down")
                        .font(.caption2)
                }
                .foregroundStyle(.secondary)
                .padding(.horizontal, 10)
                .padding(.vertical, 5)
                .background(Color(nsColor: .controlBackgroundColor), in: Capsule())
                .overlay(Capsule().stroke(Color(nsColor: .separatorColor), lineWidth: 0.75))
            }
            .buttonStyle(.plain)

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
            }
        }
    }

    private func toolCallPill(_ tool: NativeChatToolCallItem) -> some View {
        let isExpanded = expandedToolIDs.contains(tool.id)
        return VStack(alignment: .leading, spacing: 6) {
            Button {
                if isExpanded { expandedToolIDs.remove(tool.id) } else { expandedToolIDs.insert(tool.id) }
            } label: {
                HStack(spacing: 7) {
                    toolStatusIcon(tool.status)
                    Text(tool.name)
                        .font(.system(size: 12, weight: .semibold, design: .monospaced))
                    Text(tool.summary)
                        .font(.system(size: 12))
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                    Spacer(minLength: 4)
                    Image(systemName: isExpanded ? "chevron.up" : "chevron.down")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(.secondary)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 5)
                .background(Color(nsColor: .controlBackgroundColor), in: Capsule())
                .overlay(Capsule().stroke(Color(nsColor: .separatorColor), lineWidth: 0.75))
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("macNativeChat.toolPill.\(tool.id)")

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
#endif
