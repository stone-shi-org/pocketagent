#if canImport(UIKit)
import Combine
import Foundation
import PocketAgentCore

/// Strictly in-memory store for the native `⌘K` Command Palette (`PA-352`).
///
/// Privacy & lifecycle invariants:
/// - Never writes items to disk, `UserDefaults`, or App Group containers.
/// - Holds only non-sensitive titles, kinds, optional short labels, and opaque routes.
/// - Defers incoming `syncCommandPaletteIndex` payloads strictly in memory while
///   App Lock is active and exposes `[]` until unlocked.
/// - Immediately clears active items and pending buffers on logout, server switch,
///   or server deletion.
@MainActor
public final class CommandPaletteStore: ObservableObject {
    public static let shared = CommandPaletteStore()

    public nonisolated static let resyncRequestedNotification = Notification.Name(
        "com.shifamily.pocketagent.commandPalette.resyncRequested"
    )
    public nonisolated static let resyncReasonUserInfoKey = "reason"

    @Published public private(set) var revision: Int = 0
    @Published public private(set) var isLocked: Bool = false

    private var indexState = CommandPaletteIndexState()

    public init() {}

    /// Applies a validated `syncCommandPaletteIndex` payload scoped strictly to
    /// `profile`'s authoritative server ID.
    public func syncWebItems(
        _ request: CommandPaletteSyncRequest,
        for profile: ServerProfile?,
        isLocked lockedOverride: Bool? = nil
    ) {
        guard let profile else { return }
        if lockedOverride == true || isLocked {
            deferWebItems(request, for: profile)
            return
        }
        let serverID = profile.id.uuidString.lowercased()
        if indexState.receiveSync(request, forServerID: serverID) {
            revision &+= 1
        }
    }

    /// Buffers a validated `syncCommandPaletteIndex` request deferred by `AppLockPolicy`
    /// while App Lock is active (never exposed in search results until unlocked).
    public func deferWebItems(_ request: CommandPaletteSyncRequest, for profile: ServerProfile?) {
        guard let profile else { return }
        indexState.deferSync(request, forServerID: profile.id.uuidString.lowercased())
    }

    /// Updates App Lock state. Clears visible search results while locked; drains
    /// buffered latest-wins syncs on unlock and asks the web app to resync.
    public func setLocked(_ locked: Bool) {
        isLocked = locked
        let shouldResync = indexState.setLocked(locked)
        revision &+= 1
        if !locked && shouldResync {
            postResyncRequested(reason: .unlocked)
        }
    }

    public func handleLogin(for profile: ServerProfile?) {
        guard let profile else { return }
        indexState.handleLogin(serverID: profile.id.uuidString.lowercased())
        revision &+= 1
    }

    public func handleLogout(for profile: ServerProfile?) {
        guard let profile else { return }
        indexState.handleLogout(serverID: profile.id.uuidString.lowercased())
        revision &+= 1
    }

    public func handleServerSwitched(from profileID: UUID) {
        indexState.handleServerSwitched(fromServerID: profileID.uuidString.lowercased())
        revision &+= 1
    }

    public func handleServerDeleted(_ profile: ServerProfile) {
        indexState.handleServerDeleted(serverID: profile.id.uuidString.lowercased())
        revision &+= 1
    }

    public func clearAll() {
        indexState.clearAll()
        revision &+= 1
    }

    /// Requests a fresh web index sync when the palette opens with an empty web index.
    public func requestResyncIfEmpty(for profile: ServerProfile?) {
        guard !isLocked, let profile else { return }
        let serverID = profile.id.uuidString.lowercased()
        if indexState.visibleItems(forServerID: serverID).isEmpty {
            postResyncRequested(reason: .opened)
        }
    }

    /// Returns ranked search results combining built-in quick actions, saved servers,
    /// and the active server's in-memory web-synced items. Always returns `[]` while locked.
    public func search(
        query: String,
        activeProfile: ServerProfile?,
        allProfiles: [ServerProfile],
        isMultiWindowSupported: Bool,
        hasOfflineNotes: Bool,
        isLocked lockedOverride: Bool? = nil,
        limit: Int = CommandPaletteLimits.maxDisplayedResults
    ) -> [CommandPaletteItem] {
        let effectiveLocked = lockedOverride ?? isLocked
        guard !effectiveLocked, let activeProfile else {
            return []
        }

        var combined: [CommandPaletteItem] = []
        var seenIDs = Set<String>()

        // 1. Built-in native quick actions
        let builtIns = Self.builtInActionItems(
            isMultiWindowSupported: isMultiWindowSupported,
            hasOfflineNotes: hasOfflineNotes
        )
        for item in builtIns where seenIDs.insert(item.id).inserted {
            combined.append(item)
        }

        // 2. Saved servers (active server omitted from top unless searched, or included with subtitle)
        for profile in allProfiles {
            let itemID = "server:\(profile.id.uuidString.lowercased())"
            guard seenIDs.insert(itemID).inserted else { continue }
            let isActive = profile.id == activeProfile.id
            let subtitle: String
            if isActive {
                subtitle = profile.kind == .hub ? "Active Hub" : "Active Server"
            } else {
                subtitle = profile.kind == .hub ? "Switch to Hub" : "Switch to Server"
            }
            combined.append(CommandPaletteItem(
                id: itemID,
                kind: .server,
                title: profile.name,
                subtitle: subtitle,
                route: "#/",
                serverProfileID: profile.id
            ))
        }

        // 3. Active server's strictly in-memory web-synced hosts, sessions, notes, agents, and actions
        let webItems = indexState.visibleItems(forServerID: activeProfile.id.uuidString.lowercased())
        for item in webItems where seenIDs.insert(item.id).inserted {
            combined.append(item)
        }

        return CommandPaletteFuzzyMatcher.rank(
            items: combined,
            query: query,
            limit: limit
        ).map(\.item)
    }

    public static func builtInActionItems(
        isMultiWindowSupported: Bool,
        hasOfflineNotes: Bool
    ) -> [CommandPaletteItem] {
        var actions: [CommandPaletteBuiltInAction] = [
            .globalSearch,
            .quickCapture,
            .openApprovals,
            .switchServer,
        ]
        if isMultiWindowSupported {
            actions.append(.newWindow)
        }
        if hasOfflineNotes {
            actions.append(.openOfflineReader)
        }
        return actions.map { action in
            let route: String
            switch action {
            case .openApprovals:
                route = "#/agents"
            default:
                route = "#/"
            }
            return CommandPaletteItem(
                id: action.itemID,
                kind: .action,
                title: action.title,
                subtitle: action.subtitle,
                route: route,
                builtInAction: action
            )
        }
    }

    private func postResyncRequested(reason: CommandPaletteResyncReason) {
        guard !isLocked else { return }
        NotificationCenter.default.post(
            name: Self.resyncRequestedNotification,
            object: self,
            userInfo: [Self.resyncReasonUserInfoKey: reason.rawValue]
        )
    }
}
#endif
