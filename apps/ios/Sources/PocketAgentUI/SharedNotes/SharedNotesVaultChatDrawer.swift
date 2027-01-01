import Foundation
import PocketAgentCore
import SwiftUI

// MARK: - Embedded Native Vault AI Chat Drawer / Side-Panel (PA-459)

/// Cross-platform collapsible Vault AI Chat drawer / side-panel reusing `MacNativeChatView`
/// (`SharedChat/`), attaching **visible, dismissible** current-note and selected-passage
/// context chips (NEVER hidden) and surfacing per-turn changed files cleanly on both
/// iOS/iPadOS and macOS.
///
/// Security & privacy invariants:
/// - Never auto-approves; inline Approval Cards keep fail-closed Allow & zero timers.
/// - Strictly memory-only; wipes `vaultChatStore`, `tier2Store.vaultChats`, and note context
///   chips immediately on App Lock, logout, server switch, URL edit, or server deletion.
public struct SharedNotesVaultChatDrawer: View {
    @ObservedObject public var tier2Store: NativeNotesTier2Store
    @ObservedObject public var vaultChatStore: NativeChatStore
    @ObservedObject public var usageStore: NativeUsageStore
    @StateObject private var dictationBridge = ChatDictationBridge(isSupported: false)

    public let profile: ServerProfile
    public let vaultID: String
    public let vaultName: String
    public let hostID: String?
    public let activeNotePath: String?
    @Binding public var includeNoteChip: Bool
    @Binding public var attachedSelection: NativeNoteSelectionContext?
    public let prefillPrompt: String?
    public let prefillNonce: UInt64
    public let isLocked: Bool
    public let cookieProvider: SessionCookieProvider
    public let onOpenFullWebView: (String) -> Void
    public let onOpenChangedNote: ((String) -> Void)?
    public let onToast: ((NativeToastPayload) -> Void)?
    public let onClose: () -> Void

    @State private var selectedTarget: FastPathTargetSelection?
    @State private var lastConsumedPrefillNonce: UInt64 = 0

    public init(
        tier2Store: NativeNotesTier2Store,
        vaultChatStore: NativeChatStore,
        usageStore: NativeUsageStore,
        profile: ServerProfile,
        vaultID: String,
        vaultName: String,
        hostID: String?,
        activeNotePath: String?,
        includeNoteChip: Binding<Bool>,
        attachedSelection: Binding<NativeNoteSelectionContext?>,
        prefillPrompt: String? = nil,
        prefillNonce: UInt64 = 0,
        isLocked: Bool,
        cookieProvider: SessionCookieProvider,
        onOpenFullWebView: @escaping (String) -> Void,
        onOpenChangedNote: ((String) -> Void)? = nil,
        onToast: ((NativeToastPayload) -> Void)? = nil,
        onClose: @escaping () -> Void
    ) {
        self.tier2Store = tier2Store
        self.vaultChatStore = vaultChatStore
        self.usageStore = usageStore
        self.profile = profile
        self.vaultID = vaultID
        self.vaultName = vaultName
        self.hostID = hostID
        self.activeNotePath = activeNotePath
        self._includeNoteChip = includeNoteChip
        self._attachedSelection = attachedSelection
        self.prefillPrompt = prefillPrompt
        self.prefillNonce = prefillNonce
        self.isLocked = isLocked
        self.cookieProvider = cookieProvider
        self.onOpenFullWebView = onOpenFullWebView
        self.onOpenChangedNote = onOpenChangedNote
        self.onToast = onToast
        self.onClose = onClose
    }

    private var minTouch: CGFloat { NotesPlatform.isMac ? 26 : 44 }

    private var effectiveContext: NativeNotePromptContext {
        NativeNotePromptContext(
            notePath: activeNotePath,
            includeNotePath: includeNoteChip,
            selection: attachedSelection,
            includeSelection: attachedSelection != nil
        )
    }

    public var body: some View {
        attachLifecycleObservers(to: drawerCoreContent)
            .accessibilityIdentifier("\(NotesPlatform.accessibilityPrefix).vaultChatDrawer")
    }

    private var currentAgentModeLabel: String? {
        guard let effectiveID = vaultChatStore.effectiveModeID else { return nil }
        return vaultChatStore.availableModes.first(where: { $0.id == effectiveID })?.name ?? effectiveID
    }

    private var drawerStandingDisclosures: [NativeDisclosureItem] {
        NativeVaultChatDisclosureHelper.buildStandingDisclosures(
            isLocked: isLocked,
            target: selectedTarget,
            sessionMetadata: vaultChatStore.sessionMetadata,
            effectiveModeID: vaultChatStore.effectiveModeID,
            currentModeLabel: currentAgentModeLabel,
            plannerMetadata: vaultChatStore.plannerMetadata,
            attachedDocWorkspace: vaultChatStore.attachedDocWorkspace
        )
    }

    private var drawerAttentionItems: [MacToolbarAttentionItem] {
        NativeVaultChatDisclosureHelper.buildAttentionItems(
            isLocked: isLocked,
            target: selectedTarget,
            sessionMetadata: vaultChatStore.sessionMetadata,
            effectiveModeID: vaultChatStore.effectiveModeID,
            currentModeLabel: currentAgentModeLabel,
            plannerMetadata: vaultChatStore.plannerMetadata,
            attachedDocWorkspace: vaultChatStore.attachedDocWorkspace
        )
    }

    private var drawerCoreContent: some View {
        VStack(spacing: 0) {
            drawerHeaderBar
            Divider()

            if isLocked {
                Color.clear
            } else {
                if !drawerAttentionItems.isEmpty {
                    drawerStandingNoticeStrip
                }
                visibleContextChipsBar
                Divider()
                drawerChatArea
            }
        }
        .background(NotesPlatformColor.background)
    }

    private var drawerStandingNoticeStrip: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(drawerAttentionItems) { item in
                    MacToolbarAttentionButton(
                        item: item,
                        standingNotices: drawerStandingDisclosures,
                        isDisabled: isLocked,
                        onActivateAudio: {},
                        onOpenInspectorInfo: {
                            if let target = selectedTarget {
                                onOpenFullWebView(target.fullWebHashRoute)
                            }
                        }
                    )
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 4)
        }
        .background(ChatPlatformColors.textBackground)
        .overlay(alignment: .bottom) {
            Rectangle()
                .fill(ChatPlatformColors.separator.opacity(0.45))
                .frame(height: 0.5)
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("\(NotesPlatform.accessibilityPrefix).vaultChat.standingNoticeBar")
    }

    @ViewBuilder
    private var drawerChatArea: some View {
        if let target = selectedTarget {
            MacNativeChatView(
                chatStore: vaultChatStore,
                usageStore: usageStore,
                dictation: dictationBridge,
                profile: profile,
                target: target,
                isLocked: isLocked,
                cookieProvider: cookieProvider,
                isManagedByTabPool: false,
                preservesStagedAttachmentsInMemory: false,
                isTabBarVisible: false,
                shouldKeepStreamOnDisappear: { false },
                onOpenFullWebView: onOpenFullWebView,
                onOpenChangedFileInInspector: { entry in
                    guard !isLocked else { return }
                    onOpenChangedNote?(entry.relPath)
                },
                onToast: { payload in
                    onToast?(payload)
                }
            )
            .environment(\.chatIsCompactWidth, true)
        } else {
            emptyChatPickerState
        }
    }

    private var drawerTaskKey: String {
        "\(profile.id.uuidString):\(hostID ?? "local"):\(vaultID):\(isLocked)"
    }

    private func attachLifecycleObservers<Content: View>(to content: Content) -> some View {
        content
            .task(id: drawerTaskKey) {
                guard !isLocked else {
                    wipeDrawerState()
                    return
                }
                syncContextToChatStore()
                await loadChatsAndSelectInitial()
            }
            .onChange(of: activeNotePath) { _, _ in syncContextToChatStore() }
            .onChange(of: includeNoteChip) { _, _ in syncContextToChatStore() }
            .onChange(of: attachedSelection) { _, _ in syncContextToChatStore() }
            .onChange(of: prefillNonce) { _, nextNonce in
                applyPendingPrefillIfNeeded(nextNonce)
            }
            .onChange(of: isLocked) { _, locked in
                if locked {
                    wipeDrawerState()
                    onClose()
                }
            }
            .onChange(of: profile.id) { _, _ in
                wipeDrawerState()
            }
            .onChange(of: profile.urlString) { _, _ in
                wipeDrawerState()
            }
            .onAppear {
                let chatStoreRef = vaultChatStore
                chatStoreRef.onDidSendWithNoteContext = { [weak chatStoreRef] in
                    // Clear one-shot selection chip after sending; keep current-note chip visible.
                    attachedSelection = nil
                    chatStoreRef?.activeNotePromptContext = NativeNotePromptContext(
                        notePath: activeNotePath,
                        includeNotePath: includeNoteChip,
                        selection: nil,
                        includeSelection: false
                    )
                }
                applyPendingPrefillIfNeeded(prefillNonce)
            }
    }

    // MARK: - Header Bar (Chat Switcher + New Vault Chat + Close)

    private var drawerHeaderBar: some View {
        HStack(spacing: 8) {
            Image(systemName: "sparkles")
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(NotesPlatformColor.accent)

            Menu {
                if let chats = tier2Store.vaultChats {
                    if !chats.plannerChats.isEmpty {
                        Section("Vault Pocket Agent Chats") {
                            ForEach(chats.plannerChats) { chat in
                                Button {
                                    selectTarget(chat.toFastPathTarget(hostID: hostID, hostLabel: vaultName))
                                } label: {
                                    Label(
                                        chat.title,
                                        systemImage: chat.awaitingApproval ? "exclamationmark.circle.fill" : "bubble.left.and.bubble.right"
                                    )
                                }
                            }
                        }
                    }
                    if !chats.codingChats.isEmpty {
                        Section("Vault Coding Sessions") {
                            ForEach(chats.codingChats) { chat in
                                if let target = chat.toFastPathTarget(hostID: hostID, hostLabel: vaultName) {
                                    Button {
                                        selectTarget(target)
                                    } label: {
                                        Label(
                                            chat.title,
                                            systemImage: chat.isLive ? "bolt.horizontal.circle.fill" : "terminal"
                                        )
                                    }
                                }
                            }
                        }
                    }
                }
                Divider()
                Button {
                    Task { await createAndOpenNewVaultChat() }
                } label: {
                    Label("New Vault Chat", systemImage: "plus.bubble")
                }
                Button {
                    Task { await tier2Store.loadVaultChats(profile: profile, vaultID: vaultID, hostID: hostID) }
                } label: {
                    Label("Refresh Chats", systemImage: "arrow.clockwise")
                }
            } label: {
                HStack(spacing: 4) {
                    Text(selectedTarget?.displayTitle ?? "Vault AI")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(NotesPlatformColor.text)
                        .lineLimit(1)
                    Image(systemName: "chevron.down")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(NotesPlatformColor.textDim)
                }
                .frame(minHeight: minTouch)
            }
            .accessibilityIdentifier("\(NotesPlatform.accessibilityPrefix).vaultChat.switcherMenu")

            Spacer(minLength: 4)

            Button {
                Task { await createAndOpenNewVaultChat() }
            } label: {
                if tier2Store.isCreatingVaultChat {
                    ProgressView().controlSize(.mini)
                        .frame(minWidth: minTouch, minHeight: minTouch)
                } else {
                    Image(systemName: "square.and.pencil")
                        .frame(minWidth: minTouch, minHeight: minTouch)
                }
            }
            .buttonStyle(.plain)
            .disabled(tier2Store.isCreatingVaultChat || isLocked)
            .help("New Vault AI Chat")
            .accessibilityLabel("New Vault Chat")
            .accessibilityIdentifier("\(NotesPlatform.accessibilityPrefix).vaultChat.newChatButton")

            Button(action: onClose) {
                Image(systemName: "xmark.circle.fill")
                    .font(.body)
                    .foregroundStyle(NotesPlatformColor.textDim)
                    .frame(minWidth: minTouch, minHeight: minTouch)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Close Vault AI chat")
            .accessibilityIdentifier("\(NotesPlatform.accessibilityPrefix).vaultChat.closeButton")
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 6)
        .background(NotesPlatformColor.elevated)
    }

    // MARK: - Visible, Dismissible Note & Selection Context Chips (NEVER Hidden)

    private var visibleContextChipsBar: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                if let path = activeNotePath, !path.isEmpty {
                    if includeNoteChip {
                        HStack(spacing: 5) {
                            Image(systemName: "doc.text")
                                .font(.caption2)
                            Text(NativeNotesPathPolicy.displayTitle(for: path))
                                .font(.caption.weight(.medium))
                                .lineLimit(1)
                            Button {
                                includeNoteChip = false
                            } label: {
                                Image(systemName: "xmark")
                                    .font(.caption2.weight(.bold))
                                    .frame(minWidth: 20, minHeight: 20)
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel("Detach current note context")
                        }
                        .foregroundStyle(NotesPlatformColor.accent)
                        .padding(.horizontal, 9)
                        .padding(.vertical, 4)
                        .background(NotesPlatformColor.accent.opacity(0.12), in: Capsule())
                        .accessibilityIdentifier("\(NotesPlatform.accessibilityPrefix).vaultChat.noteContextChip")
                    } else {
                        Button {
                            includeNoteChip = true
                        } label: {
                            HStack(spacing: 4) {
                                Image(systemName: "plus.circle")
                                    .font(.caption2)
                                Text("Attach \(NativeNotesPathPolicy.displayTitle(for: path))")
                                    .font(.caption)
                                    .lineLimit(1)
                            }
                            .foregroundStyle(NotesPlatformColor.textDim)
                            .padding(.horizontal, 9)
                            .padding(.vertical, 4)
                            .background(NotesPlatformColor.elevated, in: Capsule())
                        }
                        .buttonStyle(.plain)
                    }
                }

                if let sel = attachedSelection {
                    HStack(spacing: 5) {
                        Image(systemName: "text.quote")
                            .font(.caption2)
                        Text("Selection · \(sel.compactChipLabel)")
                            .font(.caption.weight(.medium))
                            .lineLimit(1)
                        Button {
                            attachedSelection = nil
                        } label: {
                            Image(systemName: "xmark")
                                .font(.caption2.weight(.bold))
                                .frame(minWidth: 20, minHeight: 20)
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("Detach selected passage context")
                    }
                    .foregroundStyle(Color.purple)
                    .padding(.horizontal, 9)
                    .padding(.vertical, 4)
                    .background(Color.purple.opacity(0.12), in: Capsule())
                    .accessibilityIdentifier("\(NotesPlatform.accessibilityPrefix).vaultChat.selectionContextChip")
                }

                if activeNotePath == nil && attachedSelection == nil {
                    Text("Vault context · \(vaultName)")
                        .font(.caption2)
                        .foregroundStyle(NotesPlatformColor.textDim)
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 6)
        }
        .background(NotesPlatformColor.background)
    }

    private var emptyChatPickerState: some View {
        VStack(spacing: 12) {
            if tier2Store.isLoadingVaultChats {
                ProgressView()
                Text("Loading vault chats…")
                    .font(.subheadline)
                    .foregroundStyle(NotesPlatformColor.textDim)
            } else {
                if let err = tier2Store.vaultChatsError {
                    SharedNotesBannerCard(
                        icon: "exclamationmark.circle.fill",
                        tint: NotesPlatformColor.danger,
                        message: err,
                        identifier: "\(NotesPlatform.accessibilityPrefix).vaultChat.error"
                    )
                    .padding(.horizontal, 12)
                }
                Image(systemName: "bubble.left.and.sparkles")
                    .font(.largeTitle)
                    .foregroundStyle(NotesPlatformColor.accent.opacity(0.75))
                Text("Vault AI Chat")
                    .font(.headline)
                Text("Ask questions about \"\(vaultName)\" with visible current-note and passage context chips.")
                    .font(.caption)
                    .foregroundStyle(NotesPlatformColor.textDim)
                    .multilineTextAlignment(.center)
                    .padding(.horizontal, 20)
                Button {
                    Task { await createAndOpenNewVaultChat() }
                } label: {
                    Label("Start Vault Chat", systemImage: "plus.bubble.fill")
                        .font(.subheadline.weight(.semibold))
                        .frame(minHeight: minTouch)
                }
                .buttonStyle(.borderedProminent)
                .disabled(tier2Store.isCreatingVaultChat || isLocked)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    // MARK: - Helpers

    private func syncContextToChatStore() {
        guard !isLocked else {
            vaultChatStore.activeNotePromptContext = nil
            return
        }
        let ctx = effectiveContext
        vaultChatStore.activeNotePromptContext = ctx.hasAnyActiveChip ? ctx : nil
    }

    private func loadChatsAndSelectInitial() async {
        await tier2Store.loadVaultChats(profile: profile, vaultID: vaultID, hostID: hostID)
        guard !isLocked else { return }
        if selectedTarget == nil, let chats = tier2Store.vaultChats {
            if let firstPlanner = chats.plannerChats.first {
                selectTarget(firstPlanner.toFastPathTarget(hostID: hostID, hostLabel: vaultName))
            } else if let firstCoding = chats.codingChats.first?.toFastPathTarget(hostID: hostID, hostLabel: vaultName) {
                selectTarget(firstCoding)
            }
        }
        applyPendingPrefillIfNeeded(prefillNonce)
    }

    private func createAndOpenNewVaultChat() async {
        guard !isLocked else { return }
        if let created = await tier2Store.createVaultPlannerChat(
            profile: profile,
            vaultID: vaultID,
            hostID: hostID
        ) {
            selectTarget(created.toFastPathTarget(hostID: hostID, hostLabel: vaultName))
            applyPendingPrefillIfNeeded(prefillNonce)
        }
    }

    private func selectTarget(_ target: FastPathTargetSelection) {
        selectedTarget = target
        syncContextToChatStore()
        Task { @MainActor in
            await vaultChatStore.open(target: target, profile: profile)
            applyPendingPrefillIfNeeded(prefillNonce)
        }
    }

    private func applyPendingPrefillIfNeeded(_ nonce: UInt64) {
        guard !isLocked,
              nonce > 0,
              nonce != lastConsumedPrefillNonce,
              let prompt = prefillPrompt,
              !prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            return
        }
        lastConsumedPrefillNonce = nonce
        // Strictly pre-fill only — NEVER auto-send!
        vaultChatStore.draftText = prompt
    }

    private func wipeDrawerState() {
        selectedTarget = nil
        attachedSelection = nil
        vaultChatStore.activeNotePromptContext = nil
        vaultChatStore.clearAll()
    }
}
