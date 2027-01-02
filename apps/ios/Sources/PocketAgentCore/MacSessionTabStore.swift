import Combine
import Foundation

/// Pending unsaved-note confirmation queued when closing one tab, closing other
/// tabs, or moving a dirty Notes tab to a new window (PA-437, PA-445).
public struct MacPendingTabClosePrompt: Identifiable, Equatable, Sendable {
    public enum Mode: Equatable, Sendable {
        case closeTabs(remainingAfterDirty: [String], keepFocusID: String?)
        case moveToNewWindow
    }

    public let id: UUID
    public let dirtyTabID: String
    public let unsavedNote: MacTabUnsavedNoteSnapshot
    public let mode: Mode

    public init(
        id: UUID = UUID(),
        dirtyTabID: String,
        unsavedNote: MacTabUnsavedNoteSnapshot,
        mode: Mode
    ) {
        self.id = id
        self.dirtyTabID = dirtyTabID
        self.unsavedNote = unsavedNote
        self.mode = mode
    }
}

/// Per-window `@MainActor` coordinator owning the open session tab strip
/// (`MacSessionTabState`) and the bounded LRU pool of live stores
/// (`maxConnectedTabs = 4`) for chats, PTY terminals, Notes vaults, and Document
/// Workspaces (PA-437).
///
/// Design invariants:
/// - **Bounded live connections**: at most `maxConnectedTabs` (4) tabs stay
///   live-connected simultaneously (active + up to 3 most-recently-used background
///   tabs). Evicted tabs disconnect their live WS/SSE streams and wipe heavy
///   buffers while retaining lightweight metadata, scroll position (`MacTabScrollState`),
///   in-memory chat drafts and staged attachments (via the shared `promptQueueStore`),
///   and live sidebar status dots (`MacSidebarTrailingDot`), reconnecting automatically
///   when selected.
/// - **Closing a tab never stops the server session**: only local clients/sockets
///   are torn down.
/// - **Strictly memory-only**: zero disk or `UserDefaults` persistence. App Lock
///   hides and wipes all tabs and stores immediately; logout, server switch, and
///   server deletion close and wipe everything immediately.
@MainActor
public final class MacSessionTabStore: ObservableObject {
    @Published public private(set) var state: MacSessionTabState

    /// Shared strictly in-memory draft & prompt queue store across all chat tabs
    /// in this window so drafts survive tab switches and LRU eviction while wiping
    /// atomically on App Lock, logout, server switch, or server deletion.
    public let promptQueueStore: NativePromptQueueStore

    /// Shared strictly RAM-only LRU cache of recently opened transcripts across this
    /// window (`PA-466`). Wiped immediately on App Lock, logout, server switch, URL edit,
    /// server delete, and OS memory warning.
    public let transcriptCache: NativeTranscriptMemoryCache

    /// Shared strictly in-memory store for retained unsaved direct iPad PDF ink pages
    /// and Pencil Pro highlight annotations across this window (PA-459). Survives
    /// `NativeNotesBrowserView` destruction/recreation on tab switches and LRU eviction
    /// while wiping atomically on App Lock, logout, server switch, URL edit, and server delete.
    public let pendingPdfInkStore: NativePendingPdfInkSessionStore

    /// When `true` (iPad, PA-445), background tabs with a running turn, unsent draft,
    /// staged/uploaded attachment, or queued prompt are protected from silent LRU eviction
    /// until idle/cleared. When `false` (macOS), preserves the original strict 4-tab LRU
    /// bound (protecting only in-flight resume / initial launch prompts).
    public let protectsActiveTurnDraftAndQueueFromEviction: Bool

    /// When `true` (macOS default), newly created fallback and pooled `NativeChatStore`
    /// instances enable Mac native chat opt-ins (`supportsInPlaceResume`, in-memory staged
    /// attachment preservation, queued slash-command validation, per-turn changed files,
    /// `@` file mentions, Page Watch `page_delta`). When `false` (iOS/iPadOS `RootShellView`),
    /// stores start opted out so iPhone and compact iPad (`NativeChatView`) never enable
    /// in-place resume; regular-width iPad (`MacNativeChatView`) opts in explicitly while mounted.
    public let enablesMacNativeChatOptIns: Bool

    public var onUnauthorized: (@MainActor () -> Void)?

    private let cookieProvider: any SessionCookieProvider
    private let offlineNotesCache: OfflineNotesCache
    private let chatServiceFactory: (@MainActor () -> NativeChatService)?
    private let terminalServiceFactory: (@MainActor () -> NativeTerminalService)?
    private let networkOnlineProvider: @MainActor () -> Bool

    private var isAuthenticated: Bool = true

    // Bounded connected store pools (<= state.maxConnectedTabs live entries total).
    private var chatStores: [String: NativeChatStore] = [:]
    private var terminalStores: [String: NativeTerminalStore] = [:]
    private var notesStores: [String: NativeNotesBrowserStore] = [:]
    private var annotationsStores: [String: NativeAnnotationsStore] = [:]
    private var docWorkspacesStores: [String: NativeDocWorkspacesStore] = [:]
    private var storeCancellables: [String: [AnyCancellable]] = [:]

    // Idle fallback stores used when no tab of that kind is active (or when Notes /
    // Doc Workspaces are presented in standalone sheet mode with Fast-Path disabled).
    public let fallbackChatStore: NativeChatStore
    public let fallbackTerminalStore: NativeTerminalStore
    public let fallbackNotesStore: NativeNotesBrowserStore
    public let fallbackAnnotationsStore: NativeAnnotationsStore
    public let fallbackDocWorkspacesStore: NativeDocWorkspacesStore
    private var fallbackCancellables: [AnyCancellable] = []

    /// Strictly in-memory single-use pending launch prompts / search jumps staged
    /// before a tab's `NativeChatStore` is created or opened.
    private var pendingLaunchPrompts: [String: (profileID: UUID, text: String, attachmentIDs: [String])] = [:]
    private var pendingJumpTargets: [String: (profileID: UUID, turnIndex: Int?, eventID: String?)] = [:]
    /// Non-`@Published` in-memory scroll state per tab so 60–120 Hz scroll updates
    /// never trigger `objectWillChange` re-renders across the window chrome.
    private var liveScrollStates: [String: MacTabScrollState] = [:]

    public init(
        cookieProvider: any SessionCookieProvider,
        offlineNotesCache: OfflineNotesCache,
        isLocked: Bool,
        maxConnectedTabs: Int = MacSessionTabLimits.defaultMaxConnectedTabs,
        protectsActiveTurnDraftAndQueueFromEviction: Bool = true,
        enablesMacNativeChatOptIns: Bool = true,
        transcriptCache: NativeTranscriptMemoryCache = NativeTranscriptMemoryCache(),
        chatServiceFactory: (@MainActor () -> NativeChatService)? = nil,
        terminalServiceFactory: (@MainActor () -> NativeTerminalService)? = nil,
        networkOnlineProvider: @escaping @MainActor () -> Bool
    ) {
        self.cookieProvider = cookieProvider
        self.offlineNotesCache = offlineNotesCache
        self.transcriptCache = transcriptCache
        self.protectsActiveTurnDraftAndQueueFromEviction = protectsActiveTurnDraftAndQueueFromEviction
        self.enablesMacNativeChatOptIns = enablesMacNativeChatOptIns
        self.chatServiceFactory = chatServiceFactory
        self.terminalServiceFactory = terminalServiceFactory
        self.networkOnlineProvider = networkOnlineProvider
        self.state = MacSessionTabState(maxConnectedTabs: maxConnectedTabs, isLocked: isLocked)
        let queueStore = NativePromptQueueStore()
        queueStore.setLocked(isLocked)
        self.promptQueueStore = queueStore

        let pdfInkStore = NativePendingPdfInkSessionStore()
        pdfInkStore.setLocked(isLocked)
        self.pendingPdfInkStore = pdfInkStore

        let chat = NativeChatStore(
            service: chatServiceFactory?() ?? NativeChatClient(cookieProvider: cookieProvider),
            promptQueueStore: queueStore,
            transcriptCache: transcriptCache
        )
        if enablesMacNativeChatOptIns {
            chat.setMacNativeChatOptIns(true)
        }
        chat.setLocked(isLocked)
        chat.configureNetworkOnlineProvider(networkOnlineProvider)
        self.fallbackChatStore = chat

        let terminal = NativeTerminalStore(
            service: terminalServiceFactory?() ?? NativeTerminalClient(cookieProvider: cookieProvider)
        )
        terminal.setLocked(isLocked)
        terminal.configureNetworkOnlineProvider(networkOnlineProvider)
        self.fallbackTerminalStore = terminal

        let notes = NativeNotesBrowserStore(
            service: NativeNotesClient(cookieProvider: cookieProvider),
            offlineCache: offlineNotesCache
        )
        notes.setLocked(isLocked)
        self.fallbackNotesStore = notes

        let annotations = NativeAnnotationsStore(
            service: NativeAnnotationsClient(cookieProvider: cookieProvider)
        )
        annotations.setLocked(isLocked)
        self.fallbackAnnotationsStore = annotations

        let docWS = NativeDocWorkspacesStore(
            service: NativeDocWorkspacesClient(cookieProvider: cookieProvider)
        )
        docWS.setLocked(isLocked)
        self.fallbackDocWorkspacesStore = docWS

        bindFallbackStoreObservations()
    }

    // MARK: - Active Store Accessors

    public var activeTab: MacSessionTab? {
        state.activeTab
    }

    public var activeTarget: FastPathTargetSelection? {
        state.activeTarget
    }

    public var activeChatStore: NativeChatStore {
        guard let tab = state.activeTab else { return fallbackChatStore }
        switch tab.kind {
        case .plannerChat, .codingSession, .conversation:
            return chatStores[tab.id] ?? ensureChatStore(for: tab.id)
        case .terminalSession, .notesVault, .docWorkspace:
            return fallbackChatStore
        }
    }

    public var activeTerminalStore: NativeTerminalStore {
        guard let tab = state.activeTab, tab.kind == .terminalSession else {
            return fallbackTerminalStore
        }
        return terminalStores[tab.id] ?? ensureTerminalStore(for: tab.id)
    }

    public var activeNotesStore: NativeNotesBrowserStore {
        guard let tab = state.activeTab, tab.kind == .notesVault else {
            return fallbackNotesStore
        }
        return notesStores[tab.id] ?? ensureNotesStores(for: tab.id).notes
    }

    public var activeAnnotationsStore: NativeAnnotationsStore {
        guard let tab = state.activeTab, tab.kind == .notesVault else {
            return fallbackAnnotationsStore
        }
        return annotationsStores[tab.id] ?? ensureNotesStores(for: tab.id).annotations
    }

    public var activeDocWorkspacesStore: NativeDocWorkspacesStore {
        guard let tab = state.activeTab, tab.kind == .docWorkspace else {
            return fallbackDocWorkspacesStore
        }
        return docWorkspacesStores[tab.id] ?? ensureDocWorkspacesStore(for: tab.id)
    }

    public func chatStore(for tabID: String) -> NativeChatStore {
        chatStores[tabID] ?? ensureChatStore(for: tabID)
    }

    public func terminalStore(for tabID: String) -> NativeTerminalStore {
        terminalStores[tabID] ?? ensureTerminalStore(for: tabID)
    }

    public func notesStore(for tabID: String) -> NativeNotesBrowserStore {
        notesStores[tabID] ?? ensureNotesStores(for: tabID).notes
    }

    public func annotationsStore(for tabID: String) -> NativeAnnotationsStore {
        annotationsStores[tabID] ?? ensureNotesStores(for: tabID).annotations
    }

    public func docWorkspacesStore(for tabID: String) -> NativeDocWorkspacesStore {
        docWorkspacesStores[tabID] ?? ensureDocWorkspacesStore(for: tabID)
    }

    // MARK: - Pre-Render Store Resolution (iPhone Non-Pooled vs iPad Pooled)

    /// Resolves the `NativeChatStore` for `target` **before** a detail view's first render.
    /// - When `useTabPool == false` (iPhone): always returns `fallbackChatStore`, keeping
    ///   iPhone's single-store behavior untouched.
    /// - When `useTabPool == true` (iPad wide & compact): resolves or creates the per-target
    ///   pooled store immediately by `target.id` so the first render binds the exact store
    ///   that `openPreview`/`openPermanent` will activate (preventing first-open blank chats).
    public func resolveChatStore(
        for target: FastPathTargetSelection?,
        useTabPool: Bool
    ) -> NativeChatStore {
        guard useTabPool else { return fallbackChatStore }
        guard let target else { return activeChatStore }
        switch target {
        case .plannerChat, .codingSession, .conversation:
            return chatStore(for: target.id)
        case .terminalSession, .notesVault, .docWorkspace:
            return activeChatStore
        }
    }

    public func resolveTerminalStore(
        for target: FastPathTargetSelection?,
        useTabPool: Bool
    ) -> NativeTerminalStore {
        guard useTabPool else { return fallbackTerminalStore }
        guard let target else { return activeTerminalStore }
        switch target {
        case .terminalSession:
            return terminalStore(for: target.id)
        case .plannerChat, .codingSession, .conversation, .notesVault, .docWorkspace:
            return activeTerminalStore
        }
    }

    public func resolveNotesStore(
        for target: FastPathTargetSelection?,
        useTabPool: Bool
    ) -> NativeNotesBrowserStore {
        guard useTabPool else { return fallbackNotesStore }
        guard let target else { return activeNotesStore }
        switch target {
        case .notesVault:
            return notesStore(for: target.id)
        case .plannerChat, .codingSession, .conversation, .terminalSession, .docWorkspace:
            return activeNotesStore
        }
    }

    public func resolveAnnotationsStore(
        for target: FastPathTargetSelection?,
        useTabPool: Bool
    ) -> NativeAnnotationsStore {
        guard useTabPool else { return fallbackAnnotationsStore }
        guard let target else { return activeAnnotationsStore }
        switch target {
        case .notesVault:
            return annotationsStore(for: target.id)
        case .plannerChat, .codingSession, .conversation, .terminalSession, .docWorkspace:
            return activeAnnotationsStore
        }
    }

    public func resolveDocWorkspacesStore(
        for target: FastPathTargetSelection?,
        useTabPool: Bool
    ) -> NativeDocWorkspacesStore {
        guard useTabPool else { return fallbackDocWorkspacesStore }
        guard let target else { return activeDocWorkspacesStore }
        switch target {
        case .docWorkspace:
            return docWorkspacesStore(for: target.id)
        case .plannerChat, .codingSession, .conversation, .terminalSession, .notesVault:
            return activeDocWorkspacesStore
        }
    }

    /// Live status observed directly from a connected store so tabs reflect active
    /// streaming and incoming approval requests immediately between fleet refreshes.
    public func connectedLiveStatus(for tabID: String) -> MacTabConnectedLiveStatus? {
        guard !state.isLocked else { return nil }
        if let chat = chatStores[tabID] {
            let needsYou = !chat.pendingApprovals.isEmpty || !chat.pendingBrowserHelps.isEmpty
            let isRunning = chat.isStreaming
            if needsYou || isRunning {
                return MacTabConnectedLiveStatus(needsYou: needsYou, isRunning: isRunning)
            }
        }
        return nil
    }

    public func configureUnauthorizedHandler(_ handler: @escaping @MainActor () -> Void) {
        onUnauthorized = handler
        pendingPdfInkStore.onUnauthorized = handler
        fallbackChatStore.onUnauthorized = handler
        fallbackTerminalStore.onUnauthorized = handler
        fallbackNotesStore.onUnauthorized = handler
        fallbackAnnotationsStore.onUnauthorized = handler
        fallbackDocWorkspacesStore.onUnauthorized = handler
        for store in chatStores.values { store.onUnauthorized = handler }
        for store in terminalStores.values { store.onUnauthorized = handler }
        for store in notesStores.values { store.onUnauthorized = handler }
        for store in annotationsStores.values { store.onUnauthorized = handler }
        for store in docWorkspacesStores.values { store.onUnauthorized = handler }
    }

    /// All pooled Notes stores plus the idle fallback store (used by platform
    /// extensions such as macOS Quick Capture refresh).
    public var allNotesStores: [NativeNotesBrowserStore] {
        Array(notesStores.values) + [fallbackNotesStore]
    }

    /// Tab IDs protected from LRU eviction (and from silent preview replacement).
    /// - On macOS (`protectsActiveTurnDraftAndQueueFromEviction == false`): protects only
    ///   tabs with an in-flight resume or pending initial launch prompt (strict 4-tab LRU).
    /// - On iPad (`protectsActiveTurnDraftAndQueueFromEviction == true`, PA-445): also
    ///   protects tabs with a running turn, non-empty draft or staged/uploaded attachment,
    ///   or queued prompt until they become idle/cleared.
    /// Always empty while locked.
    public var evictionProtectedTabIDs: Set<String> {
        guard !state.isLocked else { return [] }
        var protected = Set(pendingLaunchPrompts.keys)
        for (tabID, store) in chatStores {
            if store.hasInFlightResumeOrInitialPrompt {
                protected.insert(tabID)
                continue
            }
            if protectsActiveTurnDraftAndQueueFromEviction,
               store.isStreaming
                || !store.draftText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                || !store.stagedAttachments.isEmpty
                || !store.pendingUploadedAttachmentIDs.isEmpty
                || !store.queuedPrompts.isEmpty {
                protected.insert(tabID)
            }
        }
        guard protectsActiveTurnDraftAndQueueFromEviction else {
            return protected
        }
        for (key, draft) in promptQueueStore.draftsBySession
            where !draft.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            if state.tab(id: key.targetID) != nil {
                protected.insert(key.targetID)
            }
        }
        for (key, staged) in promptQueueStore.stagedAttachmentsBySession
            where !staged.attachments.isEmpty {
            if state.tab(id: key.targetID) != nil {
                protected.insert(key.targetID)
            }
        }
        for (key, uploaded) in promptQueueStore.uploadedAttachmentIDsBySession
            where !uploaded.ids.isEmpty {
            if state.tab(id: key.targetID) != nil {
                protected.insert(key.targetID)
            }
        }
        for (key, queue) in promptQueueStore.queuesBySession
            where !queue.isEmpty {
            if state.tab(id: key.targetID) != nil {
                protected.insert(key.targetID)
            }
        }
        return protected
    }

    // MARK: - Tab Mutations

    @discardableResult
    public func openPreview(
        _ target: FastPathTargetSelection,
        protectedPreviewIDs: Set<String> = []
    ) -> MacSessionTabMutationResult {
        let evictionProtected = evictionProtectedTabIDs
        let result = state.openPreview(
            target,
            protectedPreviewIDs: protectedPreviewIDs.union(evictionProtected),
            evictionProtectedIDs: evictionProtected
        )
        applyMutation(result)
        return result
    }

    @discardableResult
    public func openPermanent(
        _ target: FastPathTargetSelection,
        initialScrollState: MacTabScrollState? = nil
    ) -> MacSessionTabMutationResult {
        let result = state.openPermanent(
            target,
            initialScrollState: initialScrollState,
            evictionProtectedIDs: evictionProtectedTabIDs
        )
        if let initialScrollState {
            liveScrollStates[target.id] = initialScrollState
        }
        applyMutation(result)
        return result
    }

    @discardableResult
    public func pinPreviewTab(id: String) -> Bool {
        state.pinPreviewTab(id: id)
    }

    /// Replaces a finished coding session or `.conversation` tab in place with a newly
    /// resumed live coding session, staging the user's prompt & uploaded attachment IDs
    /// strictly in RAM so the new tab sends them immediately upon connecting — even if
    /// the resume completed while the tab was in the background (PA-439 / PA-440).
    @discardableResult
    public func replaceTabWithResumedSession(
        oldTabID: String,
        newTarget: FastPathTargetSelection,
        initialPrompt: String,
        initialAttachmentIDs: [String] = [],
        profileID: UUID,
        profile: ServerProfile? = nil
    ) -> MacSessionTabMutationResult {
        guard !state.isLocked,
              AppLockPolicy.allowsFastPathNetworkActivity(isLocked: state.isLocked) else {
            return .empty
        }
        let trimmed = initialPrompt.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty || !initialAttachmentIDs.isEmpty {
            pendingLaunchPrompts[newTarget.id] = (
                profileID: profileID,
                text: trimmed,
                attachmentIDs: initialAttachmentIDs
            )
        }
        var protected = evictionProtectedTabIDs
        protected.remove(oldTabID)
        protected.insert(newTarget.id)
        let result = state.replaceTab(
            id: oldTabID,
            with: newTarget,
            evictionProtectedIDs: protected,
            preserveActiveIfInactive: profile != nil
        )
        applyMutation(result, profileIDForDraftCleanup: profileID)
        if let profile, state.tab(id: newTarget.id) != nil {
            let newStore = ensureChatStore(for: newTarget.id)
            let isForeground = (state.activeTabID == newTarget.id)
            newStore.ensureOpenForPendingInitialPrompt(
                target: newTarget,
                profile: profile,
                attachView: isForeground
            )
        }
        return result
    }

    /// Trims connected tabs back down to `state.maxConnectedTabs` once an in-flight
    /// resume or initial prompt completes or fails (PA-440).
    @discardableResult
    public func evictExcessConnectedTabsIfNeeded() -> MacSessionTabMutationResult {
        guard !state.isLocked, state.connectedTabIDs.count > state.maxConnectedTabs else {
            return MacSessionTabMutationResult(
                activeTabID: state.activeTabID,
                connectedTabIDs: state.connectedTabIDs
            )
        }
        let result = state.evictExcessConnectedTabs(evictionProtectedIDs: evictionProtectedTabIDs)
        applyMutation(result)
        return result
    }

    @discardableResult
    public func selectTab(id: String) -> MacSessionTabMutationResult {
        let result = state.selectTab(id: id, evictionProtectedIDs: evictionProtectedTabIDs)
        applyMutation(result)
        return result
    }

    @discardableResult
    public func selectNextTab() -> MacSessionTabMutationResult {
        let result = state.selectNextTab(evictionProtectedIDs: evictionProtectedTabIDs)
        applyMutation(result)
        return result
    }

    @discardableResult
    public func selectPreviousTab() -> MacSessionTabMutationResult {
        let result = state.selectPreviousTab(evictionProtectedIDs: evictionProtectedTabIDs)
        applyMutation(result)
        return result
    }

    @discardableResult
    public func closeTab(
        id: String,
        profileID: UUID? = nil,
        clearDraft: Bool = true
    ) -> MacSessionTabMutationResult {
        let result = state.closeTab(id: id, evictionProtectedIDs: evictionProtectedTabIDs)
        applyMutation(result, profileIDForDraftCleanup: clearDraft ? profileID : nil)
        return result
    }

    @discardableResult
    public func closeOtherTabs(
        keeping keepID: String,
        protectedIDs: Set<String> = [],
        profileID: UUID? = nil
    ) -> MacSessionTabMutationResult {
        let result = state.closeOtherTabs(
            keeping: keepID,
            protectedIDs: protectedIDs,
            evictionProtectedIDs: evictionProtectedTabIDs
        )
        applyMutation(result, profileIDForDraftCleanup: profileID)
        return result
    }

    @discardableResult
    public func closeTerminalTabs() -> MacSessionTabMutationResult {
        let result = state.closeTerminalTabs(evictionProtectedIDs: evictionProtectedTabIDs)
        applyMutation(result)
        return result
    }

    public func reorder(orderedIDs: [String]) {
        state.reorder(orderedIDs: orderedIDs)
    }

    @discardableResult
    public func moveTab(id: String, toIndex destinationIndex: Int) -> Bool {
        state.moveTab(id: id, toIndex: destinationIndex)
    }

    @discardableResult
    public func moveTab(movingID: String, toTargetID targetID: String) -> Bool {
        state.moveTab(movingID: movingID, toTargetID: targetID)
    }

    /// Returns the latest in-memory scroll & view state for `id`, merging high-frequency
    /// scroll offsets with the tab's persisted-in-RAM note path and sidebar visibility.
    public func scrollState(for id: String) -> MacTabScrollState {
        guard !state.isLocked else { return .default }
        let base = state.tab(id: id)?.scrollState ?? .default
        guard var live = liveScrollStates[id] else { return base }
        if live.activeNotePath == nil {
            live.activeNotePath = base.activeNotePath
        }
        if live.showsNotesSidebar == nil {
            live.showsNotesSidebar = base.showsNotesSidebar
        }
        return live
    }

    public func updateScrollState(_ scrollState: MacTabScrollState, for id: String) {
        guard !state.isLocked, state.tab(id: id) != nil else { return }
        var merged = scrollState
        if merged.activeNotePath == nil {
            merged.activeNotePath = liveScrollStates[id]?.activeNotePath
                ?? state.tab(id: id)?.scrollState.activeNotePath
        }
        if merged.showsNotesSidebar == nil {
            merged.showsNotesSidebar = liveScrollStates[id]?.showsNotesSidebar
                ?? state.tab(id: id)?.scrollState.showsNotesSidebar
        }
        liveScrollStates[id] = merged
    }

    public func updateActiveNotePath(_ notePath: String?, for id: String) {
        guard !state.isLocked else { return }
        let current = state.tab(id: id)?.scrollState.activeNotePath
        let normalized = notePath?.trimmingCharacters(in: .whitespacesAndNewlines)
        let effective = (normalized?.isEmpty == false) ? normalized : nil
        if var live = liveScrollStates[id] {
            live.activeNotePath = effective
            liveScrollStates[id] = live
        }
        if current != effective {
            state.updateActiveNotePath(effective, for: id)
        }
    }

    public func updateNotesSidebarVisible(_ showsSidebar: Bool, for id: String) {
        guard !state.isLocked else { return }
        if var live = liveScrollStates[id] {
            live.showsNotesSidebar = showsSidebar
            liveScrollStates[id] = live
        } else if var base = state.tab(id: id)?.scrollState {
            base.showsNotesSidebar = showsSidebar
            liveScrollStates[id] = base
        }
        if state.tab(id: id)?.scrollState.showsNotesSidebar != showsSidebar {
            state.updateNotesSidebarVisible(showsSidebar, for: id)
        }
    }

    public func updateTitleOverride(_ title: String?, for id: String) {
        guard !state.isLocked else { return }
        let normalized = title?.trimmingCharacters(in: .whitespacesAndNewlines)
        let effective = (normalized?.isEmpty == false) ? normalized : nil
        if state.tab(id: id)?.titleOverride != effective {
            state.updateTitleOverride(effective, for: id)
        }
    }

    // MARK: - Drafts, Initial Prompts, Search Jumps & Background Events

    public func queueInitialPromptForLaunch(
        _ text: String,
        profileID: UUID,
        targetID: String,
        attachmentIDs: [String] = [],
        useTabPool: Bool = true
    ) {
        guard !state.isLocked, AppLockPolicy.allowsFastPathNetworkActivity(isLocked: state.isLocked) else {
            return
        }
        guard useTabPool else {
            fallbackChatStore.queueInitialPromptForLaunch(
                text,
                profileID: profileID,
                targetID: targetID,
                attachmentIDs: attachmentIDs
            )
            return
        }
        if let existing = chatStores[targetID] {
            existing.queueInitialPromptForLaunch(
                text,
                profileID: profileID,
                targetID: targetID,
                attachmentIDs: attachmentIDs
            )
        } else {
            pendingLaunchPrompts[targetID] = (profileID: profileID, text: text, attachmentIDs: attachmentIDs)
        }
    }

    public func prefillDraftInMemory(
        _ text: String,
        profileID: UUID,
        targetID: String,
        useTabPool: Bool = true
    ) {
        guard !state.isLocked else { return }
        guard useTabPool else {
            fallbackChatStore.prefillDraftInMemory(text, profileID: profileID, targetID: targetID)
            return
        }
        if let existing = chatStores[targetID] {
            existing.prefillDraftInMemory(text, profileID: profileID, targetID: targetID)
        } else {
            let key = NativePromptSessionKey(profileID: profileID, targetID: targetID)
            let existingDraft = promptQueueStore.draft(for: key)
            let combined: String
            if existingDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                combined = text
            } else {
                combined = "\(existingDraft)\n\n\(text)"
            }
            promptQueueStore.saveDraft(combined, for: key)
        }
    }

    public func draftText(forProfileID profileID: UUID, targetID: String) -> String? {
        guard !state.isLocked else { return nil }
        if let existing = chatStores[targetID] {
            let live = existing.draftText
            if !live.isEmpty { return live }
        }
        let stored = promptQueueStore.draft(for: NativePromptSessionKey(profileID: profileID, targetID: targetID))
        return stored.isEmpty ? nil : stored
    }

    public func prefillStagedAttachmentsInMemory(
        _ attachments: [NativeChatComposerAttachment],
        profileID: UUID,
        targetID: String
    ) {
        guard !state.isLocked, !attachments.isEmpty else { return }
        if let existing = chatStores[targetID] {
            existing.prefillStagedAttachmentsInMemory(attachments, profileID: profileID, targetID: targetID)
        } else {
            let key = NativePromptSessionKey(profileID: profileID, targetID: targetID)
            var merged = promptQueueStore.stagedAttachments(for: key)
            for attachment in attachments where !merged.contains(where: { $0.id == attachment.id }) {
                merged.append(attachment)
            }
            promptQueueStore.saveStagedAttachments(merged, for: key)
        }
    }

    public func stagedAttachments(
        forProfileID profileID: UUID,
        targetID: String
    ) -> [NativeChatComposerAttachment] {
        guard !state.isLocked else { return [] }
        let key = NativePromptSessionKey(profileID: profileID, targetID: targetID)
        if let existing = chatStores[targetID], existing.activeSessionKey == key {
            return existing.stagedAttachments
        }
        return promptQueueStore.stagedAttachments(for: key)
    }

    public func prefillUploadedAttachmentIDsInMemory(
        _ ids: [String],
        profileID: UUID,
        targetID: String
    ) {
        guard !state.isLocked, !ids.isEmpty else { return }
        if let existing = chatStores[targetID] {
            existing.prefillUploadedAttachmentIDsInMemory(ids, profileID: profileID, targetID: targetID)
        } else {
            let key = NativePromptSessionKey(profileID: profileID, targetID: targetID)
            var merged = promptQueueStore.uploadedAttachmentIDs(for: key)
            for raw in ids {
                let id = raw.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !id.isEmpty, !merged.contains(id) else { continue }
                merged.append(id)
            }
            promptQueueStore.saveUploadedAttachmentIDs(merged, for: key)
        }
    }

    public func pendingUploadedAttachmentIDs(
        forProfileID profileID: UUID,
        targetID: String
    ) -> [String] {
        guard !state.isLocked else { return [] }
        let key = NativePromptSessionKey(profileID: profileID, targetID: targetID)
        if let existing = chatStores[targetID], existing.activeSessionKey == key {
            return existing.pendingUploadedAttachmentIDs
        }
        return promptQueueStore.uploadedAttachmentIDs(for: key)
    }

    public func requestJumpToTurn(
        profileID: UUID,
        targetID: String,
        turnIndex: Int?,
        eventID: String?,
        useTabPool: Bool = true
    ) {
        guard !state.isLocked else { return }
        guard useTabPool else {
            fallbackChatStore.requestJumpToTurn(
                profileID: profileID,
                targetID: targetID,
                turnIndex: turnIndex,
                eventID: eventID
            )
            return
        }
        if let existing = chatStores[targetID] {
            existing.requestJumpToTurn(
                profileID: profileID,
                targetID: targetID,
                turnIndex: turnIndex,
                eventID: eventID
            )
        } else {
            pendingJumpTargets[targetID] = (profileID: profileID, turnIndex: turnIndex, eventID: eventID)
        }
    }

    public func markBrowserHelpResolvedLocally(
        helpID: String,
        outcome: NativeBrowserHelpOutcome
    ) {
        fallbackChatStore.markBrowserHelpResolvedLocally(helpID: helpID, outcome: outcome)
        for store in chatStores.values {
            store.markBrowserHelpResolvedLocally(helpID: helpID, outcome: outcome)
        }
    }

    public func handleSceneDidEnterBackground() {
        fallbackChatStore.handleSceneDidEnterBackground()
        for store in chatStores.values {
            store.handleSceneDidEnterBackground()
        }
    }

    public func handleSceneDidBecomeActive(profile: ServerProfile?) {
        guard !state.isLocked else { return }
        fallbackChatStore.handleSceneDidBecomeActive(profile: profile)
        for store in chatStores.values {
            store.handleSceneDidBecomeActive(profile: profile)
        }
    }

    public func handleNetworkPathChanged(isOnline: Bool, profile: ServerProfile?) {
        fallbackChatStore.handleNetworkPathChanged(isOnline: isOnline, profile: profile)
        fallbackTerminalStore.handleNetworkPathChanged(isOnline: isOnline, profile: profile)
        for store in chatStores.values {
            store.handleNetworkPathChanged(isOnline: isOnline, profile: profile)
        }
        for store in terminalStores.values {
            store.handleNetworkPathChanged(isOnline: isOnline, profile: profile)
        }
    }

    public func recordNetworkReachability(isOnline: Bool) {
        fallbackChatStore.recordNetworkReachability(isOnline: isOnline)
        fallbackTerminalStore.recordNetworkReachability(isOnline: isOnline)
        for store in chatStores.values {
            store.recordNetworkReachability(isOnline: isOnline)
        }
        for store in terminalStores.values {
            store.recordNetworkReachability(isOnline: isOnline)
        }
    }

    public func refreshOfflineNotesTabsIfOnline(
        profile: ServerProfile,
        noteEditorStore: NativeNoteEditorStore
    ) async {
        guard !state.isLocked else { return }
        for store in allNotesStores where store.isOfflineMode {
            guard let vault = store.activeVault,
                  !(noteEditorStore.hasUnsavedChanges
                    && noteEditorStore.vaultID == vault.vaultID
                    && noteEditorStore.hostID == vault.hostID) else {
                continue
            }
            await store.openVault(
                profile: profile,
                vaultID: vault.vaultID,
                vaultName: vault.name,
                hostID: vault.hostID,
                initialNotePath: store.activeDocument?.path,
                isOnline: true
            )
        }
    }

    // MARK: - Fail-Closed App Lock, Logout, Server Switch & Window Close Wipes

    public func setLocked(_ locked: Bool) {
        let result = state.setLocked(locked)
        if locked {
            transcriptCache.removeAll()
            wipeAllPooledStores(alsoClearPromptQueue: false)
            promptQueueStore.setLocked(true)
            pendingPdfInkStore.setLocked(true)
            fallbackChatStore.setLocked(true)
            fallbackTerminalStore.setLocked(true)
            fallbackNotesStore.setLocked(true)
            fallbackAnnotationsStore.setLocked(true)
            fallbackDocWorkspacesStore.setLocked(true)
            pendingLaunchPrompts.removeAll()
            pendingJumpTargets.removeAll()
        } else {
            promptQueueStore.setLocked(false)
            pendingPdfInkStore.setLocked(false)
            fallbackChatStore.setLocked(false)
            fallbackTerminalStore.setLocked(false)
            fallbackNotesStore.setLocked(false)
            fallbackAnnotationsStore.setLocked(false)
            fallbackDocWorkspacesStore.setLocked(false)
            for chat in chatStores.values {
                chat.setLocked(false)
            }
            for terminal in terminalStores.values {
                terminal.setLocked(false)
            }
            for notes in notesStores.values {
                notes.setLocked(false)
            }
            for annotations in annotationsStores.values {
                annotations.setLocked(false)
            }
            for docs in docWorkspacesStores.values {
                docs.setLocked(false)
            }
        }
        _ = result
    }

    public func setAuthenticated(_ authenticated: Bool) {
        isAuthenticated = authenticated
        if !authenticated {
            transcriptCache.removeAll()
            _ = state.wipeAll()
            wipeAllPooledStores(alsoClearPromptQueue: false)
            pendingLaunchPrompts.removeAll()
            pendingJumpTargets.removeAll()
        }
        promptQueueStore.setAuthenticated(authenticated)
        pendingPdfInkStore.setAuthenticated(authenticated)
        fallbackChatStore.setAuthenticated(authenticated)
        fallbackTerminalStore.setAuthenticated(authenticated)
        fallbackNotesStore.setAuthenticated(authenticated)
        fallbackAnnotationsStore.setAuthenticated(authenticated)
        fallbackDocWorkspacesStore.setAuthenticated(authenticated)
        if authenticated {
            for chat in chatStores.values {
                chat.setAuthenticated(true)
            }
            for terminal in terminalStores.values {
                terminal.setAuthenticated(true)
            }
            for notes in notesStores.values {
                notes.setAuthenticated(true)
            }
            for annotations in annotationsStores.values {
                annotations.setAuthenticated(true)
            }
            for docs in docWorkspacesStores.values {
                docs.setAuthenticated(true)
            }
        }
    }

    public func handleServerSwitched() {
        transcriptCache.removeAll()
        _ = state.wipeAll()
        wipeAllPooledStores(alsoClearPromptQueue: false)
        pendingLaunchPrompts.removeAll()
        pendingJumpTargets.removeAll()
        promptQueueStore.handleServerSwitched()
        pendingPdfInkStore.handleServerSwitched()
        fallbackChatStore.handleServerSwitched()
        fallbackTerminalStore.handleServerSwitched()
        fallbackNotesStore.handleServerSwitched()
        fallbackAnnotationsStore.handleServerSwitched()
        fallbackDocWorkspacesStore.handleServerSwitched()
    }

    public func handleServerDeleted() {
        transcriptCache.removeAll()
        _ = state.wipeAll()
        wipeAllPooledStores(alsoClearPromptQueue: false)
        pendingLaunchPrompts.removeAll()
        pendingJumpTargets.removeAll()
        promptQueueStore.handleServerDeleted()
        pendingPdfInkStore.handleServerDeleted()
        fallbackChatStore.handleServerDeleted()
        fallbackTerminalStore.handleServerDeleted()
        fallbackNotesStore.handleServerDeleted()
        fallbackAnnotationsStore.handleServerDeleted()
        fallbackDocWorkspacesStore.handleServerDeleted()
    }

    public func clearAll() {
        transcriptCache.removeAll()
        _ = state.wipeAll()
        wipeAllPooledStores(alsoClearPromptQueue: true)
        pendingPdfInkStore.clearAll()
        pendingLaunchPrompts.removeAll()
        pendingJumpTargets.removeAll()
        fallbackChatStore.clearAll()
        fallbackTerminalStore.disconnectAndWipe()
        fallbackNotesStore.clearAll()
        fallbackAnnotationsStore.clearAll()
        fallbackDocWorkspacesStore.clearAll()
    }

    // MARK: - Pool Internals

    private func applyMutation(
        _ result: MacSessionTabMutationResult,
        profileIDForDraftCleanup: UUID? = nil
    ) {
        for evictedID in result.evictedTabIDs {
            teardownPooledStore(id: evictedID, preserveDraft: true, profileIDForDraftCleanup: nil)
        }
        for closedID in result.closedTabIDs {
            teardownPooledStore(
                id: closedID,
                preserveDraft: false,
                profileIDForDraftCleanup: profileIDForDraftCleanup
            )
            pendingLaunchPrompts.removeValue(forKey: closedID)
            pendingJumpTargets.removeValue(forKey: closedID)
            liveScrollStates.removeValue(forKey: closedID)
        }
        if let active = state.activeTab {
            switch active.kind {
            case .plannerChat, .codingSession, .conversation:
                _ = ensureChatStore(for: active.id)
            case .terminalSession:
                _ = ensureTerminalStore(for: active.id)
            case .notesVault:
                _ = ensureNotesStores(for: active.id)
            case .docWorkspace:
                _ = ensureDocWorkspacesStore(for: active.id)
            }
        }
    }

    private func teardownPooledStore(
        id: String,
        preserveDraft: Bool,
        profileIDForDraftCleanup: UUID?
    ) {
        if let chat = chatStores.removeValue(forKey: id) {
            chat.disconnectAndWipePreservingSharedDraftStore(saveActiveDraftFirst: preserveDraft)
        }
        if !preserveDraft, let profileID = profileIDForDraftCleanup {
            let key = NativePromptSessionKey(profileID: profileID, targetID: id)
            promptQueueStore.clearDraft(for: key)
            promptQueueStore.clearStagedAttachments(for: key)
            promptQueueStore.clearUploadedAttachmentIDs(for: key)
        }
        if let terminal = terminalStores.removeValue(forKey: id) {
            terminal.disconnectAndWipe()
        }
        if let notes = notesStores.removeValue(forKey: id) {
            if preserveDraft, let path = notes.activeDocument?.path {
                state.updateActiveNotePath(path, for: id)
            }
            notes.clearAll()
        }
        if let annotations = annotationsStores.removeValue(forKey: id) {
            annotations.clearAll()
        }
        if let docs = docWorkspacesStores.removeValue(forKey: id) {
            docs.clearAll()
        }
        storeCancellables.removeValue(forKey: id)
    }

    private func wipeAllPooledStores(alsoClearPromptQueue: Bool) {
        for chat in chatStores.values {
            chat.disconnectAndWipePreservingSharedDraftStore(saveActiveDraftFirst: false)
        }
        chatStores.removeAll()
        for terminal in terminalStores.values {
            terminal.disconnectAndWipe()
        }
        terminalStores.removeAll()
        for notes in notesStores.values {
            notes.clearAll()
        }
        notesStores.removeAll()
        for annotations in annotationsStores.values {
            annotations.clearAll()
        }
        annotationsStores.removeAll()
        for docs in docWorkspacesStores.values {
            docs.clearAll()
        }
        docWorkspacesStores.removeAll()
        storeCancellables.removeAll()
        liveScrollStates.removeAll()
        if alsoClearPromptQueue {
            promptQueueStore.clearAll()
        }
    }

    /// Immediately purges all RAM-only cached transcripts on OS memory warning (`PA-466`).
    public func handleMemoryWarning() {
        transcriptCache.removeAll()
    }

    private func ensureChatStore(for tabID: String) -> NativeChatStore {
        if let existing = chatStores[tabID] {
            return existing
        }
        let store = NativeChatStore(
            service: chatServiceFactory?() ?? NativeChatClient(cookieProvider: cookieProvider),
            promptQueueStore: promptQueueStore,
            transcriptCache: transcriptCache
        )
        if enablesMacNativeChatOptIns {
            store.setMacNativeChatOptIns(true)
        }
        store.setLocked(state.isLocked)
        store.setAuthenticated(isAuthenticated)
        store.configureNetworkOnlineProvider(networkOnlineProvider)
        store.onUnauthorized = onUnauthorized
        if let launch = pendingLaunchPrompts.removeValue(forKey: tabID) {
            store.queueInitialPromptForLaunch(
                launch.text,
                profileID: launch.profileID,
                targetID: tabID,
                attachmentIDs: launch.attachmentIDs
            )
        }
        if let jump = pendingJumpTargets.removeValue(forKey: tabID) {
            store.requestJumpToTurn(
                profileID: jump.profileID,
                targetID: tabID,
                turnIndex: jump.turnIndex,
                eventID: jump.eventID
            )
        }
        chatStores[tabID] = store
        observeChatStore(store, for: tabID)
        let resumeToken = store.$isResumingSession
            .removeDuplicates()
            .dropFirst()
            .sink { [weak self] isResuming in
                guard !isResuming else { return }
                Task { @MainActor [weak self] in
                    self?.evictExcessConnectedTabsIfNeeded()
                }
            }
        let initialPromptToken = store.$hasPendingInitialPrompt
            .removeDuplicates()
            .dropFirst()
            .sink { [weak self] hasPending in
                guard !hasPending else { return }
                Task { @MainActor [weak self] in
                    self?.evictExcessConnectedTabsIfNeeded()
                }
            }
        var extraTokens: [AnyCancellable] = [resumeToken, initialPromptToken]
        if protectsActiveTurnDraftAndQueueFromEviction {
            let streamingToken = store.$isStreaming
                .removeDuplicates()
                .dropFirst()
                .sink { [weak self] isStreaming in
                    guard !isStreaming else { return }
                    Task { @MainActor [weak self] in
                        self?.evictExcessConnectedTabsIfNeeded()
                    }
                }
            let draftToken = store.$draftText
                .map { $0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
                .removeDuplicates()
                .dropFirst()
                .sink { [weak self] isEmpty in
                    guard isEmpty else { return }
                    Task { @MainActor [weak self] in
                        self?.evictExcessConnectedTabsIfNeeded()
                    }
                }
            let attachmentsToken = store.$stagedAttachments
                .map(\.isEmpty)
                .removeDuplicates()
                .dropFirst()
                .sink { [weak self] isEmpty in
                    guard isEmpty else { return }
                    Task { @MainActor [weak self] in
                        self?.evictExcessConnectedTabsIfNeeded()
                    }
                }
            let queueToken = store.$queuedPrompts
                .map(\.isEmpty)
                .removeDuplicates()
                .dropFirst()
                .sink { [weak self] isEmpty in
                    guard isEmpty else { return }
                    Task { @MainActor [weak self] in
                        self?.evictExcessConnectedTabsIfNeeded()
                    }
                }
            extraTokens.append(contentsOf: [
                streamingToken,
                draftToken,
                attachmentsToken,
                queueToken,
            ])
        }
        storeCancellables[tabID, default: []].append(contentsOf: extraTokens)
        return store
    }

    private func ensureTerminalStore(for tabID: String) -> NativeTerminalStore {
        if let existing = terminalStores[tabID] {
            return existing
        }
        let store = NativeTerminalStore(
            service: terminalServiceFactory?() ?? NativeTerminalClient(cookieProvider: cookieProvider)
        )
        store.setLocked(state.isLocked)
        store.setAuthenticated(isAuthenticated)
        store.configureNetworkOnlineProvider(networkOnlineProvider)
        store.onUnauthorized = onUnauthorized
        terminalStores[tabID] = store
        observeTerminalStore(store, for: tabID)
        return store
    }

    private func ensureNotesStores(for tabID: String) -> (notes: NativeNotesBrowserStore, annotations: NativeAnnotationsStore) {
        if let notes = notesStores[tabID], let annotations = annotationsStores[tabID] {
            return (notes, annotations)
        }
        let notes = NativeNotesBrowserStore(
            service: NativeNotesClient(cookieProvider: cookieProvider),
            offlineCache: offlineNotesCache
        )
        notes.setLocked(state.isLocked)
        notes.setAuthenticated(isAuthenticated)
        notes.onUnauthorized = onUnauthorized

        let annotations = NativeAnnotationsStore(
            service: NativeAnnotationsClient(cookieProvider: cookieProvider)
        )
        annotations.setLocked(state.isLocked)
        annotations.setAuthenticated(isAuthenticated)
        annotations.onUnauthorized = onUnauthorized

        notesStores[tabID] = notes
        annotationsStores[tabID] = annotations
        observeStore(notes, for: tabID)
        observeStore(annotations, for: tabID)
        return (notes, annotations)
    }

    private func ensureDocWorkspacesStore(for tabID: String) -> NativeDocWorkspacesStore {
        if let existing = docWorkspacesStores[tabID] {
            return existing
        }
        let store = NativeDocWorkspacesStore(
            service: NativeDocWorkspacesClient(cookieProvider: cookieProvider)
        )
        store.setLocked(state.isLocked)
        store.setAuthenticated(isAuthenticated)
        store.onUnauthorized = onUnauthorized
        docWorkspacesStores[tabID] = store
        observeStore(store, for: tabID)
        return store
    }

    private func observeChatStore(_ store: NativeChatStore, for tabID: String) {
        let lastBox = MacTabChromeSignatureBox(MacTabChatChromeSignature(store: store))
        let token = store.objectWillChange.sink { [weak self, weak store] _ in
            guard let self, let store else { return }
            Task { @MainActor [weak self, weak store] in
                guard let self, let store else { return }
                let next = MacTabChatChromeSignature(store: store)
                if next != lastBox.value {
                    lastBox.value = next
                    self.objectWillChange.send()
                }
            }
        }
        storeCancellables[tabID, default: []].append(token)
    }

    private func observeTerminalStore(_ store: NativeTerminalStore, for tabID: String) {
        let lastBox = MacTabChromeSignatureBox(MacTabTerminalChromeSignature(store: store))
        let token = store.objectWillChange.sink { [weak self, weak store] _ in
            guard let self, let store else { return }
            Task { @MainActor [weak self, weak store] in
                guard let self, let store else { return }
                let next = MacTabTerminalChromeSignature(store: store)
                if next != lastBox.value {
                    lastBox.value = next
                    self.objectWillChange.send()
                }
            }
        }
        storeCancellables[tabID, default: []].append(token)
    }

    private func observeStore<Store: ObservableObject>(_ store: Store, for tabID: String)
    where Store.ObjectWillChangePublisher == ObservableObjectPublisher {
        let token = store.objectWillChange.sink { [weak self] _ in
            self?.objectWillChange.send()
        }
        storeCancellables[tabID, default: []].append(token)
    }

    private func bindFallbackStoreObservations() {
        let lastFallbackChat = MacTabChromeSignatureBox(MacTabChatChromeSignature(store: fallbackChatStore))
        let lastFallbackTerminal = MacTabChromeSignatureBox(MacTabTerminalChromeSignature(store: fallbackTerminalStore))
        fallbackCancellables = [
            fallbackChatStore.objectWillChange.sink { [weak self] _ in
                guard let self else { return }
                Task { @MainActor [weak self] in
                    guard let self else { return }
                    let next = MacTabChatChromeSignature(store: self.fallbackChatStore)
                    if next != lastFallbackChat.value {
                        lastFallbackChat.value = next
                        self.objectWillChange.send()
                    }
                }
            },
            fallbackTerminalStore.objectWillChange.sink { [weak self] _ in
                guard let self else { return }
                Task { @MainActor [weak self] in
                    guard let self else { return }
                    let next = MacTabTerminalChromeSignature(store: self.fallbackTerminalStore)
                    if next != lastFallbackTerminal.value {
                        lastFallbackTerminal.value = next
                        self.objectWillChange.send()
                    }
                }
            },
            fallbackNotesStore.objectWillChange.sink { [weak self] _ in self?.objectWillChange.send() },
            fallbackAnnotationsStore.objectWillChange.sink { [weak self] _ in self?.objectWillChange.send() },
            fallbackDocWorkspacesStore.objectWillChange.sink { [weak self] _ in self?.objectWillChange.send() },
        ]
    }
}

@MainActor
private final class MacTabChromeSignatureBox<Value: Equatable> {
    var value: Value
    init(_ value: Value) { self.value = value }
}

/// Lightweight chrome-only fingerprint for pooled `NativeChatStore`s so high-frequency
/// streaming tokens (`streamTick` / `timeline` text deltas) and composer keystrokes
/// (`draftText`) do not trigger outer shell, toolbar, or tab-bar re-renders when up to
/// 10 tabs are open, while every property read by the Info inspector, Mac/iPad toolbar,
/// and menus stays strictly up to date (PA-446).
public struct MacTabChatChromeSignature: Equatable, Sendable {
    public let targetID: String?
    public let isStreaming: Bool
    public let pendingApprovalsCount: Int
    public let pendingBrowserHelpsCount: Int
    public let isConnectedStream: Bool
    public let isReconnecting: Bool
    public let sessionIsLive: Bool
    public let isLoadingHistory: Bool
    public let isStoppingSession: Bool
    public let isResumingSession: Bool
    public let isSchedulingRateLimitContinue: Bool
    public let isCancellingWakeTimer: Bool
    public let isUpdatingDocWorkspace: Bool
    public let sessionMetadata: NativeChatSessionMetadata?
    public let plannerMetadata: NativeChatPlannerMetadata?
    public let effectiveModeID: String?
    public let availableModes: [NativeAgentModeInfo]
    public let availableModels: [NativeChatModelInfo]
    public let activeModelID: String?
    public let sharedBrowser: NativeChatSharedBrowserScope?
    public let artifactsSupported: Bool
    public let artifactsTotalCount: Int
    public let primaryArtifactCount: Int
    public let observedSpendSummary: NativeUsageSpendBreakdown?
    public let hasTimelineItems: Bool
    public let contextUsage: NativeContextUsage?
    public let backgroundTasks: [NativeChatBackgroundTaskItem]
    public let touchedFiles: [String]
    public let attachedDocWorkspace: NativeChatAttachedDocWorkspace?
    public let docWorkspaces: [NativeChatAttachedDocWorkspace]
    public let attachedDocWorkspaceFileCount: Int
    public let geminiLiveStatus: NativeChatGeminiLiveStatus
    public let effectiveRateLimit: NativeRateLimitInfo?
    public let sessionStatusBadge: NativeChatSessionStatusBadge
    public let connectionBadgeState: NativeChatConnectionBadgeState
    public let turnChangedFilesByFooterID: [String: NativeTurnChangedFileRecord]

    @MainActor
    public init(store: NativeChatStore) {
        self.targetID = store.target?.id
        self.isStreaming = store.isStreaming
        self.pendingApprovalsCount = store.pendingApprovals.count
        self.pendingBrowserHelpsCount = store.pendingBrowserHelps.count
        self.isConnectedStream = store.isConnectedStream
        self.isReconnecting = store.isReconnecting
        self.sessionIsLive = store.sessionIsLive
        self.isLoadingHistory = store.isLoadingHistory
        self.isStoppingSession = store.isStoppingSession
        self.isResumingSession = store.isResumingSession
        self.isSchedulingRateLimitContinue = store.isSchedulingRateLimitContinue
        self.isCancellingWakeTimer = store.isCancellingWakeTimer
        self.isUpdatingDocWorkspace = store.isUpdatingDocWorkspace
        self.sessionMetadata = store.sessionMetadata
        self.plannerMetadata = store.plannerMetadata
        self.effectiveModeID = store.effectiveModeID
        self.availableModes = store.availableModes
        self.availableModels = store.availableModels
        self.activeModelID = store.activeModelID
        self.sharedBrowser = store.sharedBrowser
        self.artifactsSupported = store.artifactsSupported
        self.artifactsTotalCount = store.artifactsTotalCount
        self.primaryArtifactCount = store.primaryArtifactCount
        self.observedSpendSummary = store.observedSpendSummary
        self.hasTimelineItems = !store.timeline.isEmpty
        self.contextUsage = store.contextUsage
        self.backgroundTasks = store.backgroundTasks
        self.touchedFiles = store.touchedFiles
        self.attachedDocWorkspace = store.attachedDocWorkspace
        self.docWorkspaces = store.docWorkspaces
        self.attachedDocWorkspaceFileCount = store.attachedDocWorkspaceFileCount
        self.geminiLiveStatus = store.geminiLiveStatus
        self.effectiveRateLimit = store.effectiveRateLimit
        self.sessionStatusBadge = store.sessionStatusBadge
        self.connectionBadgeState = store.connectionBadgeState
        self.turnChangedFilesByFooterID = store.turnChangedFilesByFooterID
    }
}

/// Lightweight chrome-only fingerprint for pooled `NativeTerminalStore`s so 60-120 Hz
/// PTY `bufferRevision` updates never re-render the outer shell or tab strip, while
/// every property read by the Mac/iPad toolbar, menus (including `"Text Size (cols×rows)"`),
/// and Info tab stays strictly up to date (PA-446).
public struct MacTabTerminalChromeSignature: Equatable, Sendable {
    public let activeSessionID: String?
    public let activeHostID: String?
    public let title: String
    public let agentDisplayName: String
    public let cwd: String
    public let sessionStatus: String
    public let isSessionAlive: Bool
    public let exitCode: Int?
    public let exitSignal: Int?
    public let isStopping: Bool
    public let skipPermissionsEnabled: Bool
    public let isSelectionModeActive: Bool
    public let connectionState: NativeTerminalConnectionState
    public let cols: Int
    public let rows: Int
    public let adopted: Bool
    public let takeOverAdoptedSize: Bool

    @MainActor
    public init(store: NativeTerminalStore) {
        self.activeSessionID = store.activeSessionID
        self.activeHostID = store.activeHostID
        self.title = store.title
        self.agentDisplayName = store.agentDisplayName
        self.cwd = store.cwd
        self.sessionStatus = store.sessionStatus
        self.isSessionAlive = store.isSessionAlive
        self.exitCode = store.exitCode
        self.exitSignal = store.exitSignal
        self.isStopping = store.isStopping
        self.skipPermissionsEnabled = store.skipPermissionsEnabled
        self.isSelectionModeActive = store.isSelectionModeActive
        self.connectionState = store.connectionState
        self.cols = store.cols
        self.rows = store.rows
        self.adopted = store.adopted
        self.takeOverAdoptedSize = store.takeOverAdoptedSize
    }
}
