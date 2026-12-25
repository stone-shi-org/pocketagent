#if canImport(UIKit)
import Combine
import Foundation
import PocketAgentCore
#if canImport(CoreSpotlight)
import CoreSpotlight
#endif
#if canImport(UniformTypeIdentifiers)
import UniformTypeIdentifiers
#endif

/// Opt-in, strictly on-device CoreSpotlight index manager (free Apple ID compatible,
/// zero iCloud sync).
///
/// Indexes **only** non-sensitive titles and opaque route URLs (saved Server/Hub
/// display names, recent Note titles, Project/Workspace names) under per-server
/// `domainIdentifier` `com.shifamily.pocketagent.server.<serverId>`. Never indexes
/// note bodies, transcripts, prompts, secrets, or terminal output.
///
/// Immediately wipes a server's Spotlight domain on logout, server deletion, or
/// disabling the opt-in toggle.
@MainActor
public final class SpotlightIndexManager: ObservableObject {
    public static let shared = SpotlightIndexManager()
    public nonisolated static let resyncRequestedNotification = Notification.Name(
        "com.shifamily.pocketagent.spotlight.resyncRequested"
    )
    public nonisolated static let resyncReasonUserInfoKey = "reason"

    public static var isSupportedOnCurrentDevice: Bool {
        #if canImport(CoreSpotlight)
        return CSSearchableIndex.isIndexingAvailable()
        #else
        return false
        #endif
    }

    @Published public private(set) var isEnabled: Bool

    private let defaults: UserDefaults
    private var syncState: SpotlightSyncState

    public init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        // Opt-in strictly off by default until the user enables it in ServerSwitcherView.
        let enabled = defaults.bool(forKey: SpotlightConstants.enabledDefaultsKey)
        self.isEnabled = enabled
        self.syncState = SpotlightSyncState(isEnabled: enabled, isLocked: false)
    }

    /// Toggles on-device Spotlight indexing.
    ///
    /// - Disabling immediately wipes every PocketAgent Spotlight domain and clears
    ///   any in-memory buffered sync requests.
    /// - Enabling while unlocked immediately indexes eligible server names, applies
    ///   any buffered per-server web sync requests, and notifies mounted WebViews
    ///   to dispatch `pocketagent:native-spotlight-resync`.
    /// - Enabling while locked indexes nothing until App Lock unlocks.
    public func setEnabled(
        _ enabled: Bool,
        profiles: [ServerProfile] = [],
        isLocked: Bool? = nil
    ) {
        isEnabled = enabled
        defaults.set(enabled, forKey: SpotlightConstants.enabledDefaultsKey)
        let transition = syncState.setEnabled(enabled, isLocked: isLocked)
        if transition.shouldWipeAll {
            wipeAll(extraProfiles: profiles)
            return
        }
        guard !syncState.isLocked else { return }
        syncServerProfiles(profiles)
        applyFlushedRequests(transition.flushed, profiles: profiles)
        if transition.shouldRequestWebResync {
            postResyncRequested(reason: .enabled)
        }
    }

    /// Synchronizes App Lock state so nothing is indexed while locked and any
    /// deferred per-server Spotlight sync requests are applied on unlock.
    public func setLocked(_ locked: Bool, profiles: [ServerProfile] = []) {
        let transition = syncState.setLocked(locked)
        guard !locked else { return }
        if transition.shouldSyncServerProfiles {
            syncServerProfiles(profiles)
        }
        applyFlushedRequests(transition.flushed, profiles: profiles)
        if transition.shouldRequestWebResync {
            postResyncRequested(reason: .unlocked)
        }
    }

    /// Keeps saved Server/Hub display names indexed when Spotlight is enabled,
    /// unlocked, and the server is not logged out, and removes domains belonging
    /// to deleted profiles.
    public func syncServerProfiles(_ profiles: [ServerProfile]) {
        let currentDomains = Set(profiles.map { SpotlightDomain.identifier(forProfileID: $0.id) })
        let staleDomains = Array(trackedDomains().subtracting(currentDomains))
        if !staleDomains.isEmpty {
            deleteDomains(staleDomains)
        }

        guard syncState.isEnabled, !syncState.isLocked, Self.isSupportedOnCurrentDevice else {
            return
        }

        for profile in profiles {
            syncServerProfile(profile)
        }
    }

    public func syncServerProfile(_ profile: ServerProfile) {
        let serverID = profile.id.uuidString.lowercased()
        guard syncState.canIndexServerProfile(serverID: serverID),
              Self.isSupportedOnCurrentDevice else {
            return
        }
        guard let safeTitle = try? SpotlightRequestValidator.normalizeTitle(profile.name) else {
            return
        }
        let item = SpotlightItem(
            id: "server-\(serverID)",
            kind: .server,
            title: safeTitle,
            route: "#/"
        )
        index(items: [item], serverID: serverID, replaceDomain: false)
    }

    /// Indexes validated, strictly non-sensitive titles and routes reported by the
    /// web app, scoped strictly to `activeProfile`'s authoritative domain identifier.
    /// When the toggle is off or App Lock is active, retains only the latest
    /// validated request per server in memory (never persisted) instead of dropping it.
    public func syncWebItems(
        _ request: SpotlightSyncRequest,
        for profile: ServerProfile?,
        isLocked lockedOverride: Bool? = nil
    ) {
        guard Self.isSupportedOnCurrentDevice, let profile else { return }
        if lockedOverride == true {
            deferWebItems(request, for: profile)
            return
        }

        let serverID = profile.id.uuidString.lowercased()
        guard let readyRequest = syncState.receiveWebSync(request, forServerID: serverID) else {
            return
        }
        indexWebRequest(readyRequest, serverID: serverID, serverName: profile.name)
    }

    /// Buffers a `syncSpotlightItems` request deferred by `AppLockPolicy` while App Lock
    /// is active. Strictly never indexes into CoreSpotlight while locked.
    public func deferWebItems(_ request: SpotlightSyncRequest, for profile: ServerProfile?) {
        guard Self.isSupportedOnCurrentDevice, let profile else { return }
        syncState.deferWebSync(request, forServerID: profile.id.uuidString.lowercased())
    }

    /// Clears per-server logout state on sign-in and indexes the server display name
    /// when Spotlight is enabled and unlocked.
    public func handleLogin(for profile: ServerProfile?, isLocked lockedOverride: Bool? = nil) {
        guard let profile else { return }
        let canIndex = syncState.handleLogin(serverID: profile.id.uuidString.lowercased())
        if canIndex && lockedOverride != true {
            syncServerProfile(profile)
        }
    }

    /// Immediately wipes a server's Spotlight domain on logout, clears any buffered
    /// pending sync for that server, and prevents later server-list edits from
    /// re-indexing its display name until signed back in.
    public func handleLogout(for profile: ServerProfile?) {
        guard let profile else { return }
        syncState.handleLogout(serverID: profile.id.uuidString.lowercased())
        wipeServer(profileID: profile.id)
    }

    /// Clears any buffered in-memory sync for a server being switched away from.
    public func handleServerSwitched(from profileID: UUID) {
        syncState.handleServerSwitched(fromServerID: profileID.uuidString.lowercased())
    }

    /// Immediately wipes a server's Spotlight domain and pending buffer on deletion.
    public func handleServerDeleted(_ profile: ServerProfile) {
        syncState.handleServerDeleted(serverID: profile.id.uuidString.lowercased())
        wipeServer(profileID: profile.id)
    }

    public func wipeServer(profileID: UUID) {
        wipeServer(serverID: profileID.uuidString.lowercased())
    }

    public func wipeServer(serverID: String) {
        let domain = SpotlightDomain.identifier(forServerID: serverID)
        deleteDomains([domain])
    }

    public func wipeAll(extraProfiles: [ServerProfile] = []) {
        var domains = trackedDomains()
        for profile in extraProfiles {
            domains.insert(SpotlightDomain.identifier(forProfileID: profile.id))
        }
        if !domains.isEmpty {
            deleteDomains(Array(domains))
        }
        #if canImport(CoreSpotlight)
        if Self.isSupportedOnCurrentDevice {
            CSSearchableIndex.default().deleteAllSearchableItems(completionHandler: nil)
        }
        #endif
        defaults.removeObject(forKey: SpotlightConstants.trackedDomainsDefaultsKey)
    }

    // MARK: - CoreSpotlight bridge

    private func applyFlushedRequests(
        _ flushed: [SpotlightPendingFlush],
        profiles: [ServerProfile]
    ) {
        guard syncState.isEnabled, !syncState.isLocked, Self.isSupportedOnCurrentDevice else {
            return
        }
        let profileNamesByServerID = Dictionary(
            uniqueKeysWithValues: profiles.map { ($0.id.uuidString.lowercased(), $0.name) }
        )
        for entry in flushed {
            if !profiles.isEmpty && profileNamesByServerID[entry.serverID] == nil {
                continue
            }
            indexWebRequest(
                entry.request,
                serverID: entry.serverID,
                serverName: profileNamesByServerID[entry.serverID]
            )
        }
    }

    private func indexWebRequest(
        _ request: SpotlightSyncRequest,
        serverID: String,
        serverName: String?
    ) {
        guard syncState.canIndexServerProfile(serverID: serverID),
              Self.isSupportedOnCurrentDevice else {
            return
        }
        var items = Array(request.items.prefix(SpotlightLimits.maxItemsPerSync))
        if !items.contains(where: { $0.kind == .server }),
           let serverName,
           let safeName = try? SpotlightRequestValidator.normalizeTitle(serverName) {
            items.insert(
                SpotlightItem(
                    id: "server-\(serverID)",
                    kind: .server,
                    title: safeName,
                    route: "#/"
                ),
                at: 0
            )
        }
        index(items: items, serverID: serverID, replaceDomain: true)
    }

    private func postResyncRequested(reason: SpotlightResyncReason) {
        guard syncState.isEnabled, !syncState.isLocked else { return }
        NotificationCenter.default.post(
            name: Self.resyncRequestedNotification,
            object: self,
            userInfo: [Self.resyncReasonUserInfoKey: reason.rawValue]
        )
    }

    private func index(items: [SpotlightItem], serverID: String, replaceDomain: Bool) {
        #if canImport(CoreSpotlight)
        guard Self.isSupportedOnCurrentDevice else { return }
        let domain = SpotlightDomain.identifier(forServerID: serverID)
        recordTrackedDomain(domain)

        let searchableItems = items.map { item -> CSSearchableItem in
            let attributes: CSSearchableItemAttributeSet
            #if canImport(UniformTypeIdentifiers)
            attributes = CSSearchableItemAttributeSet(contentType: .content)
            #else
            attributes = CSSearchableItemAttributeSet(itemContentType: "public.content")
            #endif
            attributes.title = item.title
            attributes.displayName = item.title
            // Strictly fixed generic category label — never body text or snippets.
            attributes.contentDescription = item.kind.categoryDescription
            attributes.keywords = [item.kind.rawValue, "PocketAgent"]

            let uniqueID = SpotlightDomain.uniqueIdentifier(serverID: serverID, item: item)
            return CSSearchableItem(
                uniqueIdentifier: uniqueID,
                domainIdentifier: domain,
                attributeSet: attributes
            )
        }

        let searchableIndex = CSSearchableIndex.default()
        if replaceDomain {
            searchableIndex.deleteSearchableItems(withDomainIdentifiers: [domain]) { _ in
                guard !searchableItems.isEmpty else { return }
                searchableIndex.indexSearchableItems(searchableItems, completionHandler: nil)
            }
        } else if !searchableItems.isEmpty {
            searchableIndex.indexSearchableItems(searchableItems, completionHandler: nil)
        }
        #endif
    }

    private func deleteDomains(_ domains: [String]) {
        guard !domains.isEmpty else { return }
        var remaining = trackedDomains()
        for domain in domains {
            remaining.remove(domain)
        }
        saveTrackedDomains(remaining)
        #if canImport(CoreSpotlight)
        if Self.isSupportedOnCurrentDevice {
            CSSearchableIndex.default().deleteSearchableItems(
                withDomainIdentifiers: domains,
                completionHandler: nil
            )
        }
        #endif
    }

    private func trackedDomains() -> Set<String> {
        Set(defaults.stringArray(forKey: SpotlightConstants.trackedDomainsDefaultsKey) ?? [])
    }

    private func recordTrackedDomain(_ domain: String) {
        var domains = trackedDomains()
        if domains.insert(domain).inserted {
            saveTrackedDomains(domains)
        }
    }

    private func saveTrackedDomains(_ domains: Set<String>) {
        if domains.isEmpty {
            defaults.removeObject(forKey: SpotlightConstants.trackedDomainsDefaultsKey)
        } else {
            defaults.set(Array(domains).sorted(), forKey: SpotlightConstants.trackedDomainsDefaultsKey)
        }
    }
}
#endif
