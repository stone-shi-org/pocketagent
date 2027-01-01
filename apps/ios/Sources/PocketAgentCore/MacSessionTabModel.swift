import Foundation

// MARK: - Native macOS Session Tabs Model & Bounded LRU Pool State (PA-437)
//
// Foundation-only (`PocketAgentCore`) pure rules for session tabs in the main
// detail area of `PocketAgentMac`:
// - Tab bar appears strictly when 2+ items are open (`shouldShowTabBar`).
// - Supports chats (Pocket Agent, coding sessions, transcripts), PTY terminals,
//   Notes vaults, and Document Workspaces.
// - Matches `apps/web` desktop preview-tab behavior (`tab-list.ts` / `DesktopShell.tsx`):
//   single-click in the sidebar reuses the single preview slot; double-click
//   promotes/pins the tab permanently in place.
// - Bounded connected-tab LRU cap (`maxConnectedTabs = 4`) keeps memory and CPU
//   bounded when 10+ tabs are open: evicted background tabs release live streams
//   and heavy buffers while retaining lightweight in-memory metadata, scroll state,
//   shared in-memory drafts, and live status dots (`MacSidebarTrailingDot`),
//   reconnecting seamlessly on re-selection.
// - Strictly memory-only: open tabs are never written to disk or `UserDefaults`.
//   App Lock hides and wipes all tabs; logout, server switch, and server deletion
//   close and wipe all tabs immediately.

public enum MacSessionTabLimits {
    /// Active tab plus up to 3 most-recently-used background tabs stay live-connected.
    /// Evicted tabs retain only lightweight metadata, scroll position, in-memory drafts,
    /// and sidebar-backed status dots, reconnecting automatically when selected again.
    public static let defaultMaxConnectedTabs: Int = 4
    public static let minConnectedTabs: Int = 1
}

/// Strictly in-memory scroll & view state retained per open tab across tab switches
/// (including across LRU eviction and reconnection). Never persisted to disk.
public struct MacTabScrollState: Equatable, Hashable, Sendable {
    /// Distance from the top of the scroll document in points (`nil` = use default).
    public var scrollOffsetY: Double?
    /// True when a streaming chat or live terminal was pinned to the latest bottom line.
    public var isPinnedToBottom: Bool
    /// Active relative note path for `.notesVault` tabs so switching or reconnecting
    /// reopens the exact note being read or edited.
    public var activeNotePath: String?
    /// Folder tree rail visibility for `.notesVault` tabs.
    public var showsNotesSidebar: Bool?

    public init(
        scrollOffsetY: Double? = nil,
        isPinnedToBottom: Bool = true,
        activeNotePath: String? = nil,
        showsNotesSidebar: Bool? = nil
    ) {
        if let raw = scrollOffsetY, raw.isFinite, raw >= 0 {
            self.scrollOffsetY = raw
        } else {
            self.scrollOffsetY = nil
        }
        self.isPinnedToBottom = isPinnedToBottom
        let trimmedPath = activeNotePath?.trimmingCharacters(in: .whitespacesAndNewlines)
        self.activeNotePath = (trimmedPath?.isEmpty == false) ? trimmedPath : nil
        self.showsNotesSidebar = showsNotesSidebar
    }

    public static let `default` = MacTabScrollState()
}

/// Coarse tab category matching sidebar sections and SF Symbols.
public enum MacSessionTabKind: String, Equatable, Hashable, Sendable {
    case plannerChat
    case codingSession
    case conversation
    case terminalSession
    case notesVault
    case docWorkspace

    public static func from(_ target: FastPathTargetSelection) -> MacSessionTabKind {
        switch target {
        case .plannerChat: return .plannerChat
        case .codingSession: return .codingSession
        case .conversation: return .conversation
        case .terminalSession: return .terminalSession
        case .notesVault: return .notesVault
        case .docWorkspace: return .docWorkspace
        }
    }

    public var systemImage: String {
        switch self {
        case .plannerChat: return "sparkles"
        case .codingSession, .conversation: return "bubble.left"
        case .terminalSession: return "terminal"
        case .notesVault: return "book.closed"
        case .docWorkspace: return "doc.text"
        }
    }

    public var accessibilityKindLabel: String {
        switch self {
        case .plannerChat: return "Pocket Agent chat"
        case .codingSession: return "Coding session"
        case .conversation: return "Conversation"
        case .terminalSession: return "Terminal"
        case .notesVault: return "Notes"
        case .docWorkspace: return "Document workspace"
        }
    }
}

/// One open session tab inside a `MacShellWindowView`'s main area.
public struct MacSessionTab: Identifiable, Equatable, Hashable, Sendable {
    public let id: String
    public var target: FastPathTargetSelection
    /// True for the single reusable preview tab opened by a sidebar single-click
    /// (rendered in italics, matching VS Code & `apps/web/src/components/TabBar.tsx`).
    public var isPreview: Bool
    /// Optional live title refinement (e.g. terminal OSC title or updated session title).
    public var titleOverride: String?
    /// Monotonic activation clock used for deterministic LRU recency.
    public var lastActivatedTick: UInt64
    /// Strictly in-memory scroll & note-path state preserved across tab switches.
    public var scrollState: MacTabScrollState

    public init(
        target: FastPathTargetSelection,
        isPreview: Bool,
        titleOverride: String? = nil,
        lastActivatedTick: UInt64 = 0,
        scrollState: MacTabScrollState? = nil
    ) {
        self.id = target.id
        self.target = target
        self.isPreview = isPreview
        let trimmed = titleOverride?.trimmingCharacters(in: .whitespacesAndNewlines)
        self.titleOverride = (trimmed?.isEmpty == false) ? trimmed : nil
        self.lastActivatedTick = lastActivatedTick
        if let scrollState {
            self.scrollState = scrollState
        } else if case .notesVault(_, _, _, let initialPath) = target {
            self.scrollState = MacTabScrollState(
                scrollOffsetY: nil,
                isPinnedToBottom: false,
                activeNotePath: initialPath
            )
        } else {
            self.scrollState = .default
        }
    }

    public var kind: MacSessionTabKind {
        MacSessionTabKind.from(target)
    }

    public var hostID: String? {
        target.hostID
    }

    public var displayTitle: String {
        if let titleOverride, !titleOverride.isEmpty {
            return titleOverride
        }
        return target.displayTitle
    }

    /// Exact hash route for **Open Full Web** or **Move to New Window**, preserving
    /// the active note path inside `.notesVault` tabs.
    public var effectiveFullWebHashRoute: String {
        if case .notesVault(let vaultID, let hostID, _, let initialPath) = target {
            let notePath = scrollState.activeNotePath ?? initialPath
            if let notePath, !notePath.isEmpty {
                return FastPathRouteBuilder.notesDocumentHash(
                    vaultID: vaultID,
                    notePath: notePath,
                    hostID: hostID
                )
            }
            return FastPathRouteBuilder.notesVaultHash(vaultID: vaultID, hostID: hostID)
        }
        return target.fullWebHashRoute
    }
}

/// Side-effect plan emitted by every `MacSessionTabState` mutation so the window's
/// live store pool knows exactly which stores to disconnect/evict vs. tear down.
public struct MacSessionTabMutationResult: Equatable, Sendable {
    public let activeTabID: String?
    public let connectedTabIDs: [String]
    /// Tabs still open in the strip whose live streams/buffers must be disconnected
    /// due to the bounded LRU cap (`maxConnectedTabs`).
    public let evictedTabIDs: [String]
    /// Tabs removed from the strip (or replaced preview slots / wiped on lock/logout)
    /// whose live stores must be torn down immediately.
    public let closedTabIDs: [String]

    public init(
        activeTabID: String?,
        connectedTabIDs: [String],
        evictedTabIDs: [String] = [],
        closedTabIDs: [String] = []
    ) {
        self.activeTabID = activeTabID
        self.connectedTabIDs = connectedTabIDs
        self.evictedTabIDs = evictedTabIDs
        self.closedTabIDs = closedTabIDs
    }

    public static let empty = MacSessionTabMutationResult(
        activeTabID: nil,
        connectedTabIDs: [],
        evictedTabIDs: [],
        closedTabIDs: []
    )
}

/// Pure, Foundation-only state machine governing one window's session tabs,
/// VS Code / web-parity preview-tab replacement, drag reordering, bounded LRU
/// live-connection eviction, and fail-closed App Lock / logout / server-switch wipes.
public struct MacSessionTabState: Equatable, Sendable {
    public private(set) var tabs: [MacSessionTab] = []
    public private(set) var activeTabID: String?
    /// Ordered from least-recently-used (index 0) to most-recently-used (last).
    /// Bounded to `<= maxConnectedTabs` under normal operation, and may briefly
    /// exceed `maxConnectedTabs` when non-active tabs are protected by an in-flight
    /// resume or initial prompt (`evictionProtectedIDs`, PA-440). Always contains
    /// `activeTabID` when an active tab exists.
    public private(set) var connectedTabIDs: [String] = []
    public let maxConnectedTabs: Int
    public private(set) var isLocked: Bool = false

    private var activationClock: UInt64 = 0

    public init(
        maxConnectedTabs: Int = MacSessionTabLimits.defaultMaxConnectedTabs,
        isLocked: Bool = false
    ) {
        self.maxConnectedTabs = max(MacSessionTabLimits.minConnectedTabs, maxConnectedTabs)
        self.isLocked = isLocked
    }

    /// Quiet single-view rule (PA-437): the tab bar is hidden whenever fewer than
    /// two tabs are open or while App Lock is active.
    public var shouldShowTabBar: Bool {
        !isLocked && tabs.count >= 2
    }

    public var activeTab: MacSessionTab? {
        guard !isLocked, let activeTabID else { return nil }
        return tabs.first(where: { $0.id == activeTabID })
    }

    public var activeTarget: FastPathTargetSelection? {
        activeTab?.target
    }

    /// True strictly when open tabs span more than one Hub host, matching `TabBar.tsx`
    /// so host labels are shown on tabs only when needed for disambiguation.
    public var spansMultipleHosts: Bool {
        guard tabs.count >= 2 else { return false }
        let distinctHosts = Set(tabs.map { $0.hostID ?? "local" })
        return distinctHosts.count > 1
    }

    public func isConnected(_ id: String) -> Bool {
        connectedTabIDs.contains(id)
    }

    public func tab(id: String) -> MacSessionTab? {
        tabs.first(where: { $0.id == id })
    }

    public func index(of id: String) -> Int? {
        tabs.firstIndex(where: { $0.id == id })
    }

    public func closeableOtherTabIDs(keeping keepID: String) -> [String] {
        guard !isLocked, tabs.contains(where: { $0.id == keepID }) else { return [] }
        return tabs.compactMap { $0.id == keepID ? nil : $0.id }
    }

    // MARK: - Open, Preview Replace, Pin on Double Click, Dedupe

    /// Single click in the sidebar:
    /// - If `target.id` is already open, deduplicates and focuses it without altering
    ///   its preview/permanent state.
    /// - Otherwise replaces the single existing preview tab **in place**, unless that
    ///   preview tab is in `protectedPreviewIDs` (e.g. holds an unsaved note draft) or
    ///   `evictionProtectedIDs` (e.g. has a resume/first prompt in flight), in which
    ///   case the protected preview tab is promoted to permanent and the new preview
    ///   tab is appended.
    @discardableResult
    public mutating func openPreview(
        _ target: FastPathTargetSelection,
        protectedPreviewIDs: Set<String> = [],
        evictionProtectedIDs: Set<String> = []
    ) -> MacSessionTabMutationResult {
        guard !isLocked else { return .empty }

        if let existingIndex = tabs.firstIndex(where: { $0.id == target.id }) {
            mergeTargetUpdate(target, at: existingIndex)
            let evicted = activateAndTouchLRU(
                id: target.id,
                at: existingIndex,
                evictionProtectedIDs: evictionProtectedIDs
            )
            return MacSessionTabMutationResult(
                activeTabID: activeTabID,
                connectedTabIDs: connectedTabIDs,
                evictedTabIDs: evicted,
                closedTabIDs: []
            )
        }

        var closedIDs: [String] = []
        let insertedIndex: Int
        let protectedFromPreviewReplace = protectedPreviewIDs.union(evictionProtectedIDs)
        if let previewIndex = tabs.firstIndex(where: \.isPreview) {
            let existingPreview = tabs[previewIndex]
            if protectedFromPreviewReplace.contains(existingPreview.id) {
                // Never silently overwrite a preview tab holding unsaved note edits or an in-flight resume.
                tabs[previewIndex].isPreview = false
                tabs.append(MacSessionTab(target: target, isPreview: true))
                insertedIndex = tabs.count - 1
            } else {
                closedIDs.append(existingPreview.id)
                connectedTabIDs.removeAll { $0 == existingPreview.id }
                tabs[previewIndex] = MacSessionTab(target: target, isPreview: true)
                insertedIndex = previewIndex
            }
        } else {
            tabs.append(MacSessionTab(target: target, isPreview: true))
            insertedIndex = tabs.count - 1
        }

        let evicted = activateAndTouchLRU(
            id: target.id,
            at: insertedIndex,
            evictionProtectedIDs: evictionProtectedIDs
        )
        return MacSessionTabMutationResult(
            activeTabID: activeTabID,
            connectedTabIDs: connectedTabIDs,
            evictedTabIDs: evicted,
            closedTabIDs: closedIDs
        )
    }

    /// Double click in the sidebar, double click on a preview tab, or explicit open
    /// (New Session, Mission Control, Global Search, Context Menu, Move to New Window):
    /// - If `target.id` is already open as a preview tab, promotes/pins it permanently
    ///   **in place** (same slot).
    /// - If already open and permanent, deduplicates and focuses it.
    /// - Otherwise appends a new permanent tab and focuses it.
    @discardableResult
    public mutating func openPermanent(
        _ target: FastPathTargetSelection,
        initialScrollState: MacTabScrollState? = nil,
        evictionProtectedIDs: Set<String> = []
    ) -> MacSessionTabMutationResult {
        guard !isLocked else { return .empty }

        if let existingIndex = tabs.firstIndex(where: { $0.id == target.id }) {
            mergeTargetUpdate(target, at: existingIndex)
            tabs[existingIndex].isPreview = false
            if let initialScrollState {
                tabs[existingIndex].scrollState = initialScrollState
            }
            let evicted = activateAndTouchLRU(
                id: target.id,
                at: existingIndex,
                evictionProtectedIDs: evictionProtectedIDs
            )
            return MacSessionTabMutationResult(
                activeTabID: activeTabID,
                connectedTabIDs: connectedTabIDs,
                evictedTabIDs: evicted,
                closedTabIDs: []
            )
        }

        tabs.append(MacSessionTab(
            target: target,
            isPreview: false,
            scrollState: initialScrollState
        ))
        let insertedIndex = tabs.count - 1
        let evicted = activateAndTouchLRU(
            id: target.id,
            at: insertedIndex,
            evictionProtectedIDs: evictionProtectedIDs
        )
        return MacSessionTabMutationResult(
            activeTabID: activeTabID,
            connectedTabIDs: connectedTabIDs,
            evictedTabIDs: evicted,
            closedTabIDs: []
        )
    }

    /// Promotes/pins an open preview tab to permanent in place (e.g. double-clicking
    /// the tab itself, or starting to type a draft / edit a note).
    @discardableResult
    public mutating func pinPreviewTab(id: String) -> Bool {
        guard !isLocked, let idx = tabs.firstIndex(where: { $0.id == id }) else {
            return false
        }
        guard tabs[idx].isPreview else { return false }
        tabs[idx].isPreview = false
        return true
    }

    /// Replaces an existing tab in place with a new target (used when continuing a
    /// finished coding session or saved `.conversation` creates a fresh live session,
    /// PA-439 / PA-440). Preserves tab index, promotes the tab to permanent, and lists
    /// the replaced tab ID in `closedTabIDs` so its old store tears down. When
    /// `preserveActiveIfInactive == true` and `oldID` was in the background, keeps the
    /// current foreground tab active while placing `newTarget.id` in `connectedTabIDs`
    /// protected from eviction so first-prompt delivery runs without stealing focus.
    @discardableResult
    public mutating func replaceTab(
        id oldID: String,
        with newTarget: FastPathTargetSelection,
        evictionProtectedIDs: Set<String> = [],
        preserveActiveIfInactive: Bool = false
    ) -> MacSessionTabMutationResult {
        guard !isLocked else { return .empty }
        guard oldID != newTarget.id else {
            if preserveActiveIfInactive,
               let existingIndex = tabs.firstIndex(where: { $0.id == oldID }),
               activeTabID != oldID {
                mergeTargetUpdate(newTarget, at: existingIndex)
                tabs[existingIndex].isPreview = false
                if !connectedTabIDs.contains(oldID) {
                    if let activeID = activeTabID,
                       let activeIdx = connectedTabIDs.firstIndex(of: activeID) {
                        connectedTabIDs.insert(oldID, at: activeIdx)
                    } else {
                        connectedTabIDs.append(oldID)
                    }
                }
                let protected = evictionProtectedIDs.union([oldID])
                let evicted = trimConnectedTabsToCap(
                    activeID: activeTabID,
                    evictionProtectedIDs: protected
                )
                return MacSessionTabMutationResult(
                    activeTabID: activeTabID,
                    connectedTabIDs: connectedTabIDs,
                    evictedTabIDs: evicted,
                    closedTabIDs: []
                )
            }
            return openPermanent(newTarget, evictionProtectedIDs: evictionProtectedIDs)
        }
        guard let oldIndex = tabs.firstIndex(where: { $0.id == oldID }) else {
            if preserveActiveIfInactive && activeTabID != nil {
                return MacSessionTabMutationResult(
                    activeTabID: activeTabID,
                    connectedTabIDs: connectedTabIDs
                )
            }
            return openPermanent(newTarget, evictionProtectedIDs: evictionProtectedIDs)
        }

        let wasOldActive = (activeTabID == oldID)

        // If `newTarget.id` is already open in another tab, remove `oldID` and focus/connect `newTarget.id`.
        if let existingNewIndex = tabs.firstIndex(where: { $0.id == newTarget.id }) {
            mergeTargetUpdate(newTarget, at: existingNewIndex)
            tabs[existingNewIndex].isPreview = false
            tabs.remove(at: oldIndex)
            connectedTabIDs.removeAll { $0 == oldID }
            let adjustedIndex = tabs.firstIndex(where: { $0.id == newTarget.id }) ?? 0
            let evicted: [String]
            if preserveActiveIfInactive && !wasOldActive, let currentActive = activeTabID {
                if !connectedTabIDs.contains(newTarget.id) {
                    if let activeIdx = connectedTabIDs.firstIndex(of: currentActive) {
                        connectedTabIDs.insert(newTarget.id, at: activeIdx)
                    } else {
                        connectedTabIDs.append(newTarget.id)
                    }
                }
                let protected = evictionProtectedIDs.union([newTarget.id])
                evicted = trimConnectedTabsToCap(
                    activeID: currentActive,
                    evictionProtectedIDs: protected
                )
            } else {
                evicted = activateAndTouchLRU(
                    id: newTarget.id,
                    at: adjustedIndex,
                    evictionProtectedIDs: evictionProtectedIDs
                )
            }
            return MacSessionTabMutationResult(
                activeTabID: activeTabID,
                connectedTabIDs: connectedTabIDs,
                evictedTabIDs: evicted,
                closedTabIDs: [oldID]
            )
        }

        let oldConnectedIndex = connectedTabIDs.firstIndex(of: oldID)
        connectedTabIDs.removeAll { $0 == oldID }
        tabs[oldIndex] = MacSessionTab(target: newTarget, isPreview: false)
        let evicted: [String]
        if preserveActiveIfInactive && !wasOldActive, let currentActive = activeTabID {
            if let insertIdx = oldConnectedIndex, insertIdx <= connectedTabIDs.count {
                connectedTabIDs.insert(newTarget.id, at: insertIdx)
            } else if let activeIdx = connectedTabIDs.firstIndex(of: currentActive) {
                connectedTabIDs.insert(newTarget.id, at: activeIdx)
            } else {
                connectedTabIDs.append(newTarget.id)
            }
            let protected = evictionProtectedIDs.union([newTarget.id])
            evicted = trimConnectedTabsToCap(
                activeID: currentActive,
                evictionProtectedIDs: protected
            )
        } else {
            evicted = activateAndTouchLRU(
                id: newTarget.id,
                at: oldIndex,
                evictionProtectedIDs: evictionProtectedIDs
            )
        }
        return MacSessionTabMutationResult(
            activeTabID: activeTabID,
            connectedTabIDs: connectedTabIDs,
            evictedTabIDs: evicted,
            closedTabIDs: [oldID]
        )
    }

    /// Trims `connectedTabIDs` back down to `maxConnectedTabs` after a previously
    /// eviction-protected tab finishes or fails its resume/initial prompt (PA-440).
    /// Never evicts `activeTabID` or any tab still listed in `evictionProtectedIDs`.
    @discardableResult
    public mutating func evictExcessConnectedTabs(
        evictionProtectedIDs: Set<String> = []
    ) -> MacSessionTabMutationResult {
        guard !isLocked else { return .empty }
        let evicted = trimConnectedTabsToCap(
            activeID: activeTabID,
            evictionProtectedIDs: evictionProtectedIDs
        )
        return MacSessionTabMutationResult(
            activeTabID: activeTabID,
            connectedTabIDs: connectedTabIDs,
            evictedTabIDs: evicted,
            closedTabIDs: []
        )
    }

    // MARK: - Selection & Cycling

    @discardableResult
    public mutating func selectTab(
        id: String,
        evictionProtectedIDs: Set<String> = []
    ) -> MacSessionTabMutationResult {
        guard !isLocked, let idx = tabs.firstIndex(where: { $0.id == id }) else {
            return MacSessionTabMutationResult(
                activeTabID: activeTabID,
                connectedTabIDs: connectedTabIDs
            )
        }
        let evicted = activateAndTouchLRU(
            id: id,
            at: idx,
            evictionProtectedIDs: evictionProtectedIDs
        )
        return MacSessionTabMutationResult(
            activeTabID: activeTabID,
            connectedTabIDs: connectedTabIDs,
            evictedTabIDs: evicted,
            closedTabIDs: []
        )
    }

    @discardableResult
    public mutating func selectNextTab(
        evictionProtectedIDs: Set<String> = []
    ) -> MacSessionTabMutationResult {
        guard !isLocked, tabs.count >= 2 else {
            return MacSessionTabMutationResult(
                activeTabID: activeTabID,
                connectedTabIDs: connectedTabIDs
            )
        }
        let currentIndex = activeTabID.flatMap { id in tabs.firstIndex(where: { $0.id == id }) } ?? 0
        let nextIndex = (currentIndex + 1) % tabs.count
        return selectTab(id: tabs[nextIndex].id, evictionProtectedIDs: evictionProtectedIDs)
    }

    @discardableResult
    public mutating func selectPreviousTab(
        evictionProtectedIDs: Set<String> = []
    ) -> MacSessionTabMutationResult {
        guard !isLocked, tabs.count >= 2 else {
            return MacSessionTabMutationResult(
                activeTabID: activeTabID,
                connectedTabIDs: connectedTabIDs
            )
        }
        let currentIndex = activeTabID.flatMap { id in tabs.firstIndex(where: { $0.id == id }) } ?? 0
        let prevIndex = (currentIndex - 1 + tabs.count) % tabs.count
        return selectTab(id: tabs[prevIndex].id, evictionProtectedIDs: evictionProtectedIDs)
    }

    // MARK: - Close, Close Others & Terminal Preference Removal

    /// Closes one tab without stopping its underlying server session.
    /// When the active tab closes, focuses the neighbor that slides into its slot
    /// (else the preceding tab, else `nil`), matching `apps/web/src/agent/tab-list.ts`.
    @discardableResult
    public mutating func closeTab(
        id: String,
        evictionProtectedIDs: Set<String> = []
    ) -> MacSessionTabMutationResult {
        guard !isLocked, let index = tabs.firstIndex(where: { $0.id == id }) else {
            return MacSessionTabMutationResult(
                activeTabID: activeTabID,
                connectedTabIDs: connectedTabIDs
            )
        }

        let wasActive = (activeTabID == id)
        tabs.remove(at: index)
        connectedTabIDs.removeAll { $0 == id }

        var evicted: [String] = []
        if wasActive {
            if tabs.isEmpty {
                activeTabID = nil
            } else {
                let fallbackIndex = min(index, tabs.count - 1)
                let fallbackID = tabs[fallbackIndex].id
                evicted = activateAndTouchLRU(
                    id: fallbackID,
                    at: fallbackIndex,
                    evictionProtectedIDs: evictionProtectedIDs
                )
            }
        }

        return MacSessionTabMutationResult(
            activeTabID: activeTabID,
            connectedTabIDs: connectedTabIDs,
            evictedTabIDs: evicted,
            closedTabIDs: [id]
        )
    }

    /// Closes every tab except `keepID` (and any caller-protected IDs such as an
    /// unsaved note paused on a confirmation prompt), focusing `keepID`.
    @discardableResult
    public mutating func closeOtherTabs(
        keeping keepID: String,
        protectedIDs: Set<String> = [],
        evictionProtectedIDs: Set<String> = []
    ) -> MacSessionTabMutationResult {
        guard !isLocked, tabs.contains(where: { $0.id == keepID }) else {
            return MacSessionTabMutationResult(
                activeTabID: activeTabID,
                connectedTabIDs: connectedTabIDs
            )
        }

        var closedIDs: [String] = []
        tabs.removeAll { tab in
            if tab.id == keepID || protectedIDs.contains(tab.id) {
                return false
            }
            closedIDs.append(tab.id)
            return true
        }
        let closedSet = Set(closedIDs)
        connectedTabIDs.removeAll { closedSet.contains($0) }

        var evicted: [String] = []
        if let keepIndex = tabs.firstIndex(where: { $0.id == keepID }) {
            evicted = activateAndTouchLRU(
                id: keepID,
                at: keepIndex,
                evictionProtectedIDs: evictionProtectedIDs
            )
        }

        return MacSessionTabMutationResult(
            activeTabID: activeTabID,
            connectedTabIDs: connectedTabIDs,
            evictedTabIDs: evicted,
            closedTabIDs: closedIDs
        )
    }

    /// Closes every open `.terminalSession` tab (used when the user toggles Native PTY
    /// Terminal OFF in Settings).
    @discardableResult
    public mutating func closeTerminalTabs(
        evictionProtectedIDs: Set<String> = []
    ) -> MacSessionTabMutationResult {
        guard !isLocked else { return .empty }
        let terminalIDs = tabs.filter { $0.kind == .terminalSession }.map(\.id)
        guard !terminalIDs.isEmpty else {
            return MacSessionTabMutationResult(
                activeTabID: activeTabID,
                connectedTabIDs: connectedTabIDs
            )
        }
        let terminalSet = Set(terminalIDs)
        let activeRemoved = activeTabID.map { terminalSet.contains($0) } ?? false
        let previousActiveIndex = activeTabID.flatMap { id in tabs.firstIndex(where: { $0.id == id }) } ?? 0

        tabs.removeAll { terminalSet.contains($0.id) }
        connectedTabIDs.removeAll { terminalSet.contains($0) }

        var evicted: [String] = []
        if activeRemoved {
            if tabs.isEmpty {
                activeTabID = nil
            } else {
                let fallbackIdx = min(previousActiveIndex, tabs.count - 1)
                evicted = activateAndTouchLRU(
                    id: tabs[fallbackIdx].id,
                    at: fallbackIdx,
                    evictionProtectedIDs: evictionProtectedIDs
                )
            }
        }

        return MacSessionTabMutationResult(
            activeTabID: activeTabID,
            connectedTabIDs: connectedTabIDs,
            evictedTabIDs: evicted,
            closedTabIDs: terminalIDs
        )
    }

    // MARK: - Reorder (Drag-to-Reorder)

    /// Reorders `tabs` to match `orderedIDs`, ignoring unknown/duplicate IDs and
    /// appending any omitted open tabs so no tab is ever silently dropped.
    public mutating func reorder(orderedIDs: [String]) {
        guard !isLocked, tabs.count >= 2 else { return }
        let byID = Dictionary(uniqueKeysWithValues: tabs.map { ($0.id, $0) })
        var seen: Set<String> = []
        var next: [MacSessionTab] = []
        next.reserveCapacity(tabs.count)
        for id in orderedIDs {
            if let tab = byID[id], seen.insert(id).inserted {
                next.append(tab)
            }
        }
        for tab in tabs where !seen.contains(tab.id) {
            next.append(tab)
        }
        tabs = next
    }

    /// Moves tab `id` to `destinationIndex` (clamped to valid bounds).
    @discardableResult
    public mutating func moveTab(id: String, toIndex destinationIndex: Int) -> Bool {
        guard !isLocked, tabs.count >= 2,
              let fromIndex = tabs.firstIndex(where: { $0.id == id }) else {
            return false
        }
        let clamped = max(0, min(tabs.count - 1, destinationIndex))
        guard clamped != fromIndex else { return false }
        let moving = tabs.remove(at: fromIndex)
        tabs.insert(moving, at: clamped)
        return true
    }

    /// Moves tab `movingID` into the slot currently occupied by `targetID`.
    @discardableResult
    public mutating func moveTab(movingID: String, toTargetID targetID: String) -> Bool {
        guard movingID != targetID,
              let destinationIndex = tabs.firstIndex(where: { $0.id == targetID }) else {
            return false
        }
        return moveTab(id: movingID, toIndex: destinationIndex)
    }

    // MARK: - In-Memory Scroll & Metadata Updates

    public mutating func updateScrollState(_ scrollState: MacTabScrollState, for id: String) {
        guard !isLocked, let idx = tabs.firstIndex(where: { $0.id == id }) else { return }
        var merged = scrollState
        if merged.activeNotePath == nil {
            merged.activeNotePath = tabs[idx].scrollState.activeNotePath
        }
        if merged.showsNotesSidebar == nil {
            merged.showsNotesSidebar = tabs[idx].scrollState.showsNotesSidebar
        }
        tabs[idx].scrollState = merged
    }

    public mutating func updateActiveNotePath(_ notePath: String?, for id: String) {
        guard !isLocked, let idx = tabs.firstIndex(where: { $0.id == id }) else { return }
        let trimmed = notePath?.trimmingCharacters(in: .whitespacesAndNewlines)
        tabs[idx].scrollState.activeNotePath = (trimmed?.isEmpty == false) ? trimmed : nil
    }

    public mutating func updateNotesSidebarVisible(_ showsSidebar: Bool, for id: String) {
        guard !isLocked, let idx = tabs.firstIndex(where: { $0.id == id }) else { return }
        tabs[idx].scrollState.showsNotesSidebar = showsSidebar
    }

    public mutating func updateTitleOverride(_ title: String?, for id: String) {
        guard !isLocked, let idx = tabs.firstIndex(where: { $0.id == id }) else { return }
        let trimmed = title?.trimmingCharacters(in: .whitespacesAndNewlines)
        tabs[idx].titleOverride = (trimmed?.isEmpty == false) ? trimmed : nil
    }

    // MARK: - Fail-Closed App Lock, Logout & Server Switch Wipes

    /// On App Lock (`locked == true`), immediately hides and wipes every open tab,
    /// scroll state, and connected-tab reference so zero session metadata remains in RAM.
    @discardableResult
    public mutating func setLocked(_ locked: Bool) -> MacSessionTabMutationResult {
        isLocked = locked
        guard locked else {
            return MacSessionTabMutationResult(
                activeTabID: activeTabID,
                connectedTabIDs: connectedTabIDs
            )
        }
        return wipeAll()
    }

    /// Closes and wipes every open tab and connected-tab reference immediately
    /// (called on App Lock, logout, HTTP 401, server switch, server deletion,
    /// toggling Fast-Path OFF, or window close).
    @discardableResult
    public mutating func wipeAll() -> MacSessionTabMutationResult {
        let previouslyOpen = tabs.map(\.id)
        tabs.removeAll()
        activeTabID = nil
        connectedTabIDs.removeAll()
        return MacSessionTabMutationResult(
            activeTabID: nil,
            connectedTabIDs: [],
            evictedTabIDs: [],
            closedTabIDs: previouslyOpen
        )
    }

    // MARK: - Private Helpers

    private mutating func mergeTargetUpdate(_ incoming: FastPathTargetSelection, at index: Int) {
        let existing = tabs[index]
        tabs[index].target = incoming
        if case .notesVault(_, _, _, let incomingPath) = incoming,
           let incomingPath,
           !incomingPath.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            tabs[index].scrollState.activeNotePath = incomingPath
        } else if case .notesVault = existing.target {
            // Preserve previously browsed note path inside this vault tab.
        }
    }

    private mutating func activateAndTouchLRU(
        id: String,
        at index: Int,
        evictionProtectedIDs: Set<String> = []
    ) -> [String] {
        activationClock &+= 1
        tabs[index].lastActivatedTick = activationClock
        activeTabID = id

        connectedTabIDs.removeAll { $0 == id }
        connectedTabIDs.append(id)

        return trimConnectedTabsToCap(
            activeID: id,
            evictionProtectedIDs: evictionProtectedIDs
        )
    }

    private mutating func trimConnectedTabsToCap(
        activeID: String?,
        evictionProtectedIDs: Set<String>
    ) -> [String] {
        var evicted: [String] = []
        while connectedTabIDs.count > maxConnectedTabs {
            if let lruIndex = connectedTabIDs.firstIndex(where: {
                $0 != activeID && !evictionProtectedIDs.contains($0)
            }) {
                let evictedID = connectedTabIDs.remove(at: lruIndex)
                evicted.append(evictedID)
            } else {
                // Every remaining connected tab is either active or protected by an
                // in-flight resume/initial prompt; allow `connectedTabIDs` to exceed
                // `maxConnectedTabs` briefly until protection ends (PA-440).
                break
            }
        }
        return evicted
    }
}

// MARK: - Status Dot & Title Resolution (Reusing `MacSidebarTrailingDot`)

/// Live status observed directly on a connected background store (`NativeChatStore` /
/// `NativeTerminalStore`) so connected tabs reflect streaming or incoming approvals
/// instantaneously between fleet refreshes.
public struct MacTabConnectedLiveStatus: Equatable, Hashable, Sendable {
    public let needsYou: Bool
    public let isRunning: Bool
    public let isUnread: Bool

    public init(needsYou: Bool = false, isRunning: Bool = false, isUnread: Bool = false) {
        self.needsYou = needsYou
        self.isRunning = isRunning
        self.isUnread = isUnread
    }
}

/// Resolves each tab's trailing status dot strictly through `MacSidebarTrailingDot`
/// so tabs and sidebar rows always agree on orange-before-blue priority and VoiceOver copy.
/// Works identically for BOTH connected tabs and LRU-evicted background tabs.
public enum MacSessionTabStatusResolver {
    public static func resolveDot(
        for tab: MacSessionTab,
        sessions: [FleetSessionItem],
        shells: [FleetSessionItem],
        plannerChats: [FleetPlannerChatItem],
        projects: [FleetProjectItem],
        pendingApprovals: [FleetPendingApprovalItem] = [],
        inboxApprovals: [AttentionApprovalItem] = [],
        inboxBrowserHelps: [AttentionBrowserHelpItem] = [],
        connectedLiveStatus: MacTabConnectedLiveStatus? = nil,
        isLocked: Bool = false
    ) -> MacSidebarTrailingDot {
        guard !isLocked else { return .none }

        switch tab.target {
        case .codingSession(let sessionID, let hostID, _, _, _, _, _):
            let matched = sessions.first { $0.sessionID == sessionID && $0.hostID == hostID }
                ?? shells.first { $0.sessionID == sessionID && $0.hostID == hostID }
            let fleetDot = matched.map(MacSidebarTrailingDot.forSession) ?? .none
            let hasPendingApproval = pendingApprovals.contains {
                $0.agentKind == .coding && $0.sessionID == sessionID && $0.hostID == hostID
            } || inboxApprovals.contains {
                $0.agentKind == .coding && $0.sessionID == sessionID && $0.hostID == hostID
            }
            return merge(fleetDot: fleetDot, needsYouOverride: hasPendingApproval, live: connectedLiveStatus)

        case .terminalSession(let sessionID, let hostID, _, _, _, _, _, _):
            let matched = shells.first { $0.sessionID == sessionID && $0.hostID == hostID }
                ?? sessions.first { $0.sessionID == sessionID && $0.hostID == hostID }
            let fleetDot = matched.map(MacSidebarTrailingDot.forSession) ?? .none
            let hasPendingApproval = pendingApprovals.contains {
                $0.agentKind == .coding && $0.sessionID == sessionID && $0.hostID == hostID
            } || inboxApprovals.contains {
                $0.agentKind == .coding && $0.sessionID == sessionID && $0.hostID == hostID
            }
            return merge(fleetDot: fleetDot, needsYouOverride: hasPendingApproval, live: connectedLiveStatus)

        case .plannerChat(let chatID, let hostID, _, _, _):
            let matched = plannerChats.first { $0.chatID == chatID && $0.hostID == hostID }
            let hasPendingApproval = pendingApprovals.contains {
                $0.agentKind == .pocket && $0.sessionID == chatID && $0.hostID == hostID
            } || inboxApprovals.contains {
                $0.agentKind == .pocket && $0.sessionID == chatID && $0.hostID == hostID
            } || inboxBrowserHelps.contains {
                $0.chatID == chatID && $0.hostID == hostID
            }
            let fleetDot = matched.map {
                MacSidebarTrailingDot.forPlannerChat($0, hasPendingApprovalOverride: hasPendingApproval)
            } ?? MacSidebarTrailingDot.resolve(needsYou: hasPendingApproval, isRunning: false, isUnread: false)
            return merge(fleetDot: fleetDot, needsYouOverride: hasPendingApproval, live: connectedLiveStatus)

        case .conversation(let conversationID, let hostID, _, _, _):
            if let liveSession = sessions.first(where: {
                $0.conversationID == conversationID && $0.hostID == hostID
            }) {
                return merge(
                    fleetDot: MacSidebarTrailingDot.forSession(liveSession),
                    needsYouOverride: false,
                    live: connectedLiveStatus
                )
            }
            if let ref = findProjectChatRef(
                conversationID: conversationID,
                hostID: hostID,
                in: projects
            ) {
                return merge(
                    fleetDot: MacSidebarTrailingDot.forProjectChat(ref),
                    needsYouOverride: false,
                    live: connectedLiveStatus
                )
            }
            return merge(fleetDot: .none, needsYouOverride: false, live: connectedLiveStatus)

        case .notesVault, .docWorkspace:
            return .none
        }
    }

    /// Resolves the freshest human-readable title for a tab from fleet snapshots,
    /// falling back to `tab.displayTitle`.
    public static func resolveTitle(
        for tab: MacSessionTab,
        sessions: [FleetSessionItem],
        shells: [FleetSessionItem],
        plannerChats: [FleetPlannerChatItem],
        vaults: [FleetVaultItem]
    ) -> String {
        if let override = tab.titleOverride, !override.isEmpty {
            return override
        }
        switch tab.target {
        case .codingSession(let sessionID, let hostID, _, _, _, _, _):
            if let match = sessions.first(where: { $0.sessionID == sessionID && $0.hostID == hostID }) {
                return match.displayTitle
            }
        case .terminalSession(let sessionID, let hostID, _, _, _, _, _, _):
            if let match = shells.first(where: { $0.sessionID == sessionID && $0.hostID == hostID })
                ?? sessions.first(where: { $0.sessionID == sessionID && $0.hostID == hostID }) {
                return match.displayTitle
            }
        case .plannerChat(let chatID, let hostID, _, _, _):
            if let match = plannerChats.first(where: { $0.chatID == chatID && $0.hostID == hostID }) {
                return match.displayTitle
            }
        case .notesVault(let vaultID, let hostID, _, _):
            if let notePath = tab.scrollState.activeNotePath {
                return NativeNotesPathPolicy.displayTitle(for: notePath)
            }
            if let match = vaults.first(where: { $0.vaultID == vaultID && $0.hostID == hostID }) {
                return match.name
            }
        case .conversation, .docWorkspace:
            break
        }
        return tab.displayTitle
    }

    /// Builds a descriptive VoiceOver accessibility label combining title, tab kind,
    /// `MacSidebarTrailingDot.accessibilityLabel`, preview state, and unsaved edits.
    public static func accessibilityLabel(
        title: String,
        kind: MacSessionTabKind,
        dot: MacSidebarTrailingDot,
        isPreview: Bool,
        hasUnsavedNote: Bool,
        hostLabel: String? = nil
    ) -> String {
        var parts: [String] = [title, kind.accessibilityKindLabel]
        if let host = hostLabel?.trimmingCharacters(in: .whitespacesAndNewlines), !host.isEmpty {
            parts.append(host)
        }
        if let dotLabel = dot.accessibilityLabel {
            parts.append(dotLabel)
        }
        if hasUnsavedNote {
            parts.append("Unsaved edits")
        }
        if isPreview {
            parts.append("Preview tab")
        }
        return parts.joined(separator: ", ")
    }

    private static func merge(
        fleetDot: MacSidebarTrailingDot,
        needsYouOverride: Bool,
        live: MacTabConnectedLiveStatus?
    ) -> MacSidebarTrailingDot {
        let fleetNeedsYou = (fleetDot == .needsYou)
        let fleetRunning: Bool
        let fleetUnread: Bool
        switch fleetDot {
        case .active(.running):
            fleetRunning = true
            fleetUnread = false
        case .active(.unread):
            fleetRunning = false
            fleetUnread = true
        case .active(.runningAndUnread):
            fleetRunning = true
            fleetUnread = true
        case .none, .needsYou:
            fleetRunning = false
            fleetUnread = false
        }
        return MacSidebarTrailingDot.resolve(
            needsYou: fleetNeedsYou || needsYouOverride || (live?.needsYou ?? false),
            isRunning: fleetRunning || (live?.isRunning ?? false),
            isUnread: fleetUnread || (live?.isUnread ?? false)
        )
    }

    private static func findProjectChatRef(
        conversationID: String,
        hostID: String?,
        in projects: [FleetProjectItem]
    ) -> FleetProjectChatRef? {
        for project in projects {
            if let match = project.chats.first(where: {
                $0.conversationID == conversationID && $0.hostID == hostID
            }) {
                return match
            }
            if let nested = findProjectChatRef(
                conversationID: conversationID,
                hostID: hostID,
                in: project.worktrees
            ) {
                return nested
            }
        }
        return nil
    }
}

// MARK: - Unsaved Note Tab Close Guard Planner

/// Lightweight snapshot of an active dirty note draft / parked HTTP 409 conflict
/// used to guard closing or moving a Notes tab without silently losing edits.
public struct MacTabUnsavedNoteSnapshot: Equatable, Hashable, Sendable {
    public let vaultID: String
    public let hostID: String?
    public let summary: String
    public let canSave: Bool
    public let hasConflict: Bool

    public init(
        vaultID: String,
        hostID: String?,
        summary: String,
        canSave: Bool,
        hasConflict: Bool
    ) {
        self.vaultID = vaultID
        self.hostID = hostID
        self.summary = summary
        self.canSave = canSave
        self.hasConflict = hasConflict
    }
}

/// Pure close plan for single-tab close, Close Others, and Move to New Window.
public enum MacTabCloseActionPlan: Equatable, Sendable {
    case closeImmediately([String])
    case closeCleanThenPrompt(
        cleanTabIDs: [String],
        dirtyTabID: String,
        remainingAfterDirty: [String],
        unsavedNote: MacTabUnsavedNoteSnapshot
    )
}

public enum MacSessionTabClosePlanner {
    public static func tabMatchesUnsavedNote(
        _ tab: MacSessionTab,
        unsavedNote: MacTabUnsavedNoteSnapshot?
    ) -> Bool {
        guard let unsavedNote else { return false }
        guard case .notesVault(let vaultID, let hostID, _, _) = tab.target else {
            return false
        }
        return vaultID == unsavedNote.vaultID && hostID == unsavedNote.hostID
    }

    /// Evaluates closing `candidateTabIDs` in order:
    /// - If none holds an unsaved note, returns `.closeImmediately(candidateTabIDs)`.
    /// - If one holds an unsaved note, closes clean tabs preceding it and pauses on
    ///   the dirty tab so the UI focuses it and asks the user before discarding edits.
    public static func planClose(
        candidateTabIDs: [String],
        in state: MacSessionTabState,
        unsavedNote: MacTabUnsavedNoteSnapshot?
    ) -> MacTabCloseActionPlan {
        guard !state.isLocked, !candidateTabIDs.isEmpty else {
            return .closeImmediately([])
        }
        guard let unsavedNote else {
            let valid = candidateTabIDs.filter { state.tab(id: $0) != nil }
            return .closeImmediately(valid)
        }

        var cleanBefore: [String] = []
        for (idx, id) in candidateTabIDs.enumerated() {
            guard let tab = state.tab(id: id) else { continue }
            if tabMatchesUnsavedNote(tab, unsavedNote: unsavedNote) {
                let remaining = Array(candidateTabIDs[(idx + 1)...]).filter { state.tab(id: $0) != nil }
                return .closeCleanThenPrompt(
                    cleanTabIDs: cleanBefore,
                    dirtyTabID: id,
                    remainingAfterDirty: remaining,
                    unsavedNote: unsavedNote
                )
            }
            cleanBefore.append(id)
        }
        return .closeImmediately(cleanBefore)
    }
}

// MARK: - macOS Tab Shortcut Mapping & Key-Window Menu Capabilities

public enum MacSessionTabShortcutAction: String, Equatable, Hashable, Sendable {
    case newTab
    case closeTab
    case nextTab
    case previousTab
}

/// Pure matcher for secondary `⌃Tab` / `⌃⇧Tab` tab-cycling key events handled
/// alongside the native menu bar shortcuts (`⌘T`, `⌘W`, `⌘⇧W`, `⌘⇧[`, `⌘⇧]`).
public enum MacSessionTabShortcutMatcher {
    /// Standard ANSI macOS virtual key code for Tab (`kVK_Tab = 0x30`).
    public static let keyCodeTab: UInt16 = 0x30

    /// Matches `⌃Tab` -> `.nextTab` and `⌃⇧Tab` -> `.previousTab` strictly when
    /// unlocked and the window has at least two open tabs (`tabCount >= 2`).
    /// Leaves single-tab windows and other modifier combinations untouched.
    public static func matchControlTabEvent(
        keyCode: UInt16,
        modifiers: MacTerminalKeyModifiers,
        isLocked: Bool,
        tabCount: Int
    ) -> MacSessionTabShortcutAction? {
        guard !isLocked, tabCount >= 2, keyCode == keyCodeTab else {
            return nil
        }
        let primary = modifiers.primary
        if primary == [.control] {
            return .nextTab
        }
        if primary == [.control, .shift] {
            return .previousTab
        }
        return nil
    }
}

/// Key-window tab menu enablement published on `MacAppState` so SwiftUI `Commands`
/// enables `Close Tab (⌘W)` strictly when the key shell window has 2+ tabs (or a single
/// tab with unsaved note edits), letting AppKit's default `Close (⌘W)` close Settings,
/// sheets, and single-clean-tab windows normally.
public struct MacWindowTabMenuCapabilities: Equatable, Hashable, Sendable {
    public let tabCount: Int
    public let canCloseTab: Bool
    public let canCycleTabs: Bool
    public let canCloseOtherTabs: Bool
    public let canMoveTabToNewWindow: Bool
    public let canPinActivePreviewTab: Bool

    public init(
        tabCount: Int = 0,
        canCloseTab: Bool = false,
        canCycleTabs: Bool = false,
        canCloseOtherTabs: Bool = false,
        canMoveTabToNewWindow: Bool = false,
        canPinActivePreviewTab: Bool = false
    ) {
        self.tabCount = max(0, tabCount)
        self.canCloseTab = canCloseTab
        self.canCycleTabs = canCycleTabs
        self.canCloseOtherTabs = canCloseOtherTabs
        self.canMoveTabToNewWindow = canMoveTabToNewWindow
        self.canPinActivePreviewTab = canPinActivePreviewTab
    }

    public static let empty = MacWindowTabMenuCapabilities()

    public static func build(
        isLocked: Bool,
        isNativeFastPathActive: Bool,
        isShowingMissionControl: Bool = false,
        hasAttachedSheet: Bool,
        state: MacSessionTabState,
        activeTabHasUnsavedNote: Bool
    ) -> MacWindowTabMenuCapabilities {
        guard !isLocked, isNativeFastPathActive, !isShowingMissionControl, !hasAttachedSheet else {
            return .empty
        }
        let count = state.tabs.count
        let activeTab = state.activeTab
        return MacWindowTabMenuCapabilities(
            tabCount: count,
            canCloseTab: count >= 2 || (count == 1 && activeTabHasUnsavedNote),
            canCycleTabs: count >= 2,
            canCloseOtherTabs: count >= 2 && activeTab != nil,
            canMoveTabToNewWindow: activeTab != nil,
            canPinActivePreviewTab: activeTab?.isPreview == true
        )
    }
}

// MARK: - Drag-to-Reorder Midpoint Geometry (Matches `TabBar.tsx`)

/// Measured horizontal bounds of one tab in the tab bar's coordinate space.
public struct MacTabFrameBounds: Equatable, Hashable, Sendable {
    public let minX: Double
    public let width: Double

    public init(minX: Double, width: Double) {
        self.minX = minX
        self.width = max(0, width)
    }

    public var midX: Double {
        minX + width / 2.0
    }
}

/// Pure midpoint-crossing target index calculator mirroring `computeTabDragTargetIndex`
/// in `apps/web/src/components/TabBar.tsx`.
public enum MacSessionTabDragLayout {
    public static func targetIndex(
        pointerX: Double,
        fromIndex: Int,
        tabFrames: [MacTabFrameBounds]
    ) -> Int {
        guard !tabFrames.isEmpty, fromIndex >= 0, fromIndex < tabFrames.count else {
            return fromIndex
        }
        for i in 0..<fromIndex {
            if pointerX < tabFrames[i].midX {
                return i
            }
        }
        if fromIndex + 1 < tabFrames.count {
            for i in stride(from: tabFrames.count - 1, through: fromIndex + 1, by: -1) {
                if pointerX > tabFrames[i].midX {
                    return i
                }
            }
        }
        return fromIndex
    }
}

// MARK: - Private Own-Process Tab Reorder Drag Payload & State (PA-445)

private final class IPadTabDragProviderLifetimeToken: @unchecked Sendable {
    private let onDeinit: @Sendable () -> Void

    init(onDeinit: @escaping @Sendable () -> Void) {
        self.onDeinit = onDeinit
    }

    deinit {
        onDeinit()
    }
}

/// Private, process-local drag payload definition for iPad session-tab reordering (PA-445).
///
/// Uses a custom UTType identifier (`com.shifamily.pocketagent.internal.session-tab-reorder`)
/// with `.ownProcess` visibility and empty opaque `Data()` so:
/// - Zero session IDs, titles, or text are ever exposed to the drag system or external apps.
/// - The chat composer (`ChatPlatformDropContainer`) and WebView (`DropTargetController`)
///   never accept tab drags (they only accept images, PDFs, URLs, and plain text).
/// - Plain-text drags from outside or inside the app never trigger tab reordering.
public enum IPadSessionTabDragPayload {
    public static let typeIdentifier = "com.shifamily.pocketagent.internal.session-tab-reorder"

    public static func isTabReorderTypeIdentifier(_ identifier: String) -> Bool {
        identifier.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == typeIdentifier
    }

    /// Creates an `.ownProcess`-only `NSItemProvider` carrying zero session data and invokes
    /// `onDeinit` as soon as UIKit tears down the drag session (whether dropped or cancelled).
    public static func makeOwnProcessItemProvider(
        onDeinit: @escaping @Sendable () -> Void
    ) -> NSItemProvider {
        let token = IPadTabDragProviderLifetimeToken(onDeinit: onDeinit)
        let provider = NSItemProvider()
        provider.registerDataRepresentation(
            forTypeIdentifier: typeIdentifier,
            visibility: .ownProcess
        ) { completion in
            withExtendedLifetime(token) {
                completion(Data(), nil)
            }
            return nil
        }
        return provider
    }
}

/// Pure, testable drag-state coordinator for the iPad session tab strip (PA-445).
/// Ensures cancelled drags, tab removals, lock events, and view dismissal always restore
/// the tab's visual state, and rejects drops that do not carry the private tab-reorder UTI.
public struct IPadTabReorderDragState: Equatable, Sendable {
    public private(set) var draggingTabID: String?
    public private(set) var activeSessionToken: UUID?
    public private(set) var dragTranslationX: Double = 0

    public init() {}

    @discardableResult
    public mutating func beginDrag(tabID: String, isLocked: Bool) -> UUID? {
        guard !isLocked else {
            cancelAll()
            return nil
        }
        let token = UUID()
        draggingTabID = tabID
        activeSessionToken = token
        dragTranslationX = 0
        return token
    }

    public mutating func updateTranslation(_ translationX: Double) {
        guard draggingTabID != nil else { return }
        dragTranslationX = translationX
    }

    public mutating func endDrag(token: UUID? = nil) {
        if let token, activeSessionToken != token {
            return
        }
        draggingTabID = nil
        activeSessionToken = nil
        dragTranslationX = 0
    }

    public mutating func cancelAll() {
        draggingTabID = nil
        activeSessionToken = nil
        dragTranslationX = 0
    }

    public mutating func reconcileTabs(_ validTabIDs: Set<String>) {
        if let draggingTabID, !validTabIDs.contains(draggingTabID) {
            cancelAll()
        }
    }

    public func canAcceptDrop(isLocked: Bool, hasTabReorderPayload: Bool) -> Bool {
        !isLocked && hasTabReorderPayload && draggingTabID != nil
    }

    public func resolvedMoveSourceTabID(
        targetTabID: String,
        isLocked: Bool,
        hasTabReorderPayload: Bool
    ) -> String? {
        guard canAcceptDrop(isLocked: isLocked, hasTabReorderPayload: hasTabReorderPayload),
              let sourceID = draggingTabID,
              sourceID != targetTabID else {
            return nil
        }
        return sourceID
    }
}

// MARK: - Active Server Context Identity (Server Switch & Active URL Edit Wipe)

/// Identifies the active server endpoint for a window (`profileID` + `urlString`) so both
/// switching between profiles AND editing the active profile's URL trigger the exact same
/// fail-closed memory wipe across tabs, scroll memory, and inspector stores (PA-445).
public struct ActiveServerContextKey: Equatable, Hashable, Sendable {
    public let profileID: UUID?
    public let urlString: String?

    public init(profileID: UUID?, urlString: String?) {
        self.profileID = profileID
        self.urlString = urlString
    }

    public static func requiresServerSwitchWipe(
        from previous: ActiveServerContextKey,
        to next: ActiveServerContextKey
    ) -> Bool {
        guard previous != next else { return false }
        // Transitioning from no configured server (fresh onboarding) to the first server
        // has no prior server session state to wipe.
        if previous.profileID == nil && previous.urlString == nil {
            return false
        }
        return previous.profileID != next.profileID || previous.urlString != next.urlString
    }

    /// Returns `true` when transitioning from no active server (`previous.profileID == nil`)
    /// to a newly configured server (`next.profileID != nil`), so `FastPathRouter.handleServerSwitched()`
    /// restores `.native` (when `isFastPathEnabled == true`) after `handleServerDeleted(remainingEmpty: true)`
    /// parked the surface in `.webView(.fastPathDisabled)`, without dismissing sheets or wiping.
    public static func requiresInitialServerActivation(
        from previous: ActiveServerContextKey,
        to next: ActiveServerContextKey
    ) -> Bool {
        previous.profileID == nil && next.profileID != nil
    }

    /// Returns `true` strictly when the same profile stays active in this window and its
    /// configured `urlString` changed.
    public static func requiresURLEditWipe(
        from previous: ActiveServerContextKey,
        to next: ActiveServerContextKey
    ) -> Bool {
        guard let prevID = previous.profileID,
              prevID == next.profileID else {
            return false
        }
        return previous.urlString != next.urlString
    }
}

/// Minimal Foundation-only server endpoint summary used by `ActiveServerContextTransition`
/// to resolve a window's effective server context and reconcile stale window pins.
public struct ActiveServerProfileSummary: Equatable, Hashable, Sendable {
    public let id: UUID
    public let urlString: String

    public init(id: UUID, urlString: String) {
        self.id = id
        self.urlString = urlString
    }
}

/// Action a window must execute when its effective server context changes.
public enum ActiveServerContextTransitionAction: Equatable, Sendable {
    /// Same effective server ID and URL (e.g. rename, non-active server edited/deleted, or
    /// duplicate SwiftUI `onChange` after an already-handled synchronous wipe).
    case none
    /// Transitioned from no active server (`nil`) to a first configured server (`non-nil`):
    /// restore `.native` via `fastPathRouter.handleServerSwitched()` when Fast-Path is enabled,
    /// without dismissing sheets or wiping caches.
    case activateFirstServer
    /// Effective server ID or URL changed (or all servers were removed when `remainingEmpty == true`):
    /// run the full fail-closed server-switch/delete wipe using `previous` for teardown
    /// (e.g. `LiveActivityManager.endAll(forServerURL:)`, Spotlight, command palette, KeepAwake).
    case wipeAndReset(previous: ActiveServerContextKey, remainingEmpty: Bool)
}

/// Result of evaluating a window's effective server-context transition.
public struct ActiveServerContextDecision: Equatable, Sendable {
    public let action: ActiveServerContextTransitionAction
    /// Reconciled `pinnedProfileID` for this window (`nil` if the pinned profile was deleted).
    public let reconciledPinnedProfileID: UUID?
    /// Updated `lastHandledContext` to store so subsequent triggers for the same context are no-ops.
    public let nextHandledContext: ActiveServerContextKey

    public init(
        action: ActiveServerContextTransitionAction,
        reconciledPinnedProfileID: UUID?,
        nextHandledContext: ActiveServerContextKey
    ) {
        self.action = action
        self.reconciledPinnedProfileID = reconciledPinnedProfileID
        self.nextHandledContext = nextHandledContext
    }
}

/// Pure, Foundation-only decision engine shared by `RootShellView` and unit tests so every
/// unpinned and pinned window applies identical wipe, pin-reconciliation, and first-server
/// activation rules without double-wiping (PA-445).
public enum ActiveServerContextTransition {
    public static func resolveEffectiveContext(
        pinnedProfileID: UUID?,
        globalActiveProfileID: UUID?,
        availableProfiles: [ActiveServerProfileSummary]
    ) -> (context: ActiveServerContextKey, reconciledPinnedProfileID: UUID?) {
        let reconciledPin: UUID? = pinnedProfileID.flatMap { pin in
            availableProfiles.contains(where: { $0.id == pin }) ? pin : nil
        }
        let effectiveProfile: ActiveServerProfileSummary?
        if let reconciledPin,
           let pinned = availableProfiles.first(where: { $0.id == reconciledPin }) {
            effectiveProfile = pinned
        } else if let globalActiveProfileID,
                  let global = availableProfiles.first(where: { $0.id == globalActiveProfileID }) {
            effectiveProfile = global
        } else {
            effectiveProfile = nil
        }
        return (
            ActiveServerContextKey(
                profileID: effectiveProfile?.id,
                urlString: effectiveProfile?.urlString
            ),
            reconciledPin
        )
    }

    public static func evaluate(
        previousHandledContext: ActiveServerContextKey,
        pinnedProfileID: UUID?,
        globalActiveProfileID: UUID?,
        availableProfiles: [ActiveServerProfileSummary]
    ) -> ActiveServerContextDecision {
        let resolved = resolveEffectiveContext(
            pinnedProfileID: pinnedProfileID,
            globalActiveProfileID: globalActiveProfileID,
            availableProfiles: availableProfiles
        )
        return evaluate(
            previousHandledContext: previousHandledContext,
            newEffectiveContext: resolved.context,
            reconciledPinnedProfileID: resolved.reconciledPinnedProfileID
        )
    }

    public static func evaluate(
        previousHandledContext: ActiveServerContextKey,
        newEffectiveContext: ActiveServerContextKey,
        reconciledPinnedProfileID: UUID?
    ) -> ActiveServerContextDecision {
        if previousHandledContext == newEffectiveContext {
            return ActiveServerContextDecision(
                action: .none,
                reconciledPinnedProfileID: reconciledPinnedProfileID,
                nextHandledContext: newEffectiveContext
            )
        }
        if ActiveServerContextKey.requiresInitialServerActivation(
            from: previousHandledContext,
            to: newEffectiveContext
        ) {
            return ActiveServerContextDecision(
                action: .activateFirstServer,
                reconciledPinnedProfileID: reconciledPinnedProfileID,
                nextHandledContext: newEffectiveContext
            )
        }
        return ActiveServerContextDecision(
            action: .wipeAndReset(
                previous: previousHandledContext,
                remainingEmpty: newEffectiveContext.profileID == nil
            ),
            reconciledPinnedProfileID: reconciledPinnedProfileID,
            nextHandledContext: newEffectiveContext
        )
    }
}

