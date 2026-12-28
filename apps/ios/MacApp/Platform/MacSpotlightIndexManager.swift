#if os(macOS)
import Combine
import Foundation
import PocketAgentCore
#if canImport(CoreSpotlight)
@preconcurrency import CoreSpotlight
#endif
#if canImport(UniformTypeIdentifiers)
import UniformTypeIdentifiers
#endif

/// Opt-in, strictly on-device CoreSpotlight index manager for `PocketAgentMac` (PA-426,
/// mirrors iOS PA-349 `SpotlightIndexManager`, zero paid entitlements).
///
/// Privacy & security invariants:
/// - **Default OFF**: strictly disabled until explicitly enabled in `MacPreferencesView`.
/// - **Non-sensitive titles + opaque SHA-256 IDs only**: indexes only saved Server/Hub
///   display names, recent Note titles, and Project/Workspace names under per-server
///   domain `com.shifamily.pocketagent.server.<serverId>` with opaque SHA-256 item IDs
///   (`SpotlightOpaqueIDBuilder`) and fixed generic category descriptions — never note
///   bodies, transcripts, prompts, secrets, or terminal output.
/// - **App Lock deferral**: buffers latest sync per server strictly in memory while
///   locked and writes ZERO items to CoreSpotlight until unlock.
/// - **Immediate wipes**: wipes affected domain(s) and pending buffers immediately on
///   logout, server deletion, server origin change, or toggling Spotlight OFF.
@MainActor
public final class MacSpotlightIndexManager: ObservableObject {
    public static let shared = MacSpotlightIndexManager()
    public nonisolated static let resyncRequestedNotification = Notification.Name(
        "com.shifamily.pocketagent.macos.spotlight.resyncRequested"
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
    @Published public private(set) var indexedDomainCount: Int = 0

    private let defaults: UserDefaults
    private var syncState: SpotlightSyncState

    public init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        let enabled = defaults.bool(forKey: SpotlightConstants.enabledDefaultsKey)
        self.isEnabled = enabled
        self.syncState = SpotlightSyncState(isEnabled: enabled, isLocked: false)
        self.indexedDomainCount = trackedDomains().count
    }

    /// Toggles opt-in on-device CoreSpotlight indexing.
    ///
    /// - Disabling clears every buffered pending request and immediately wipes all
    ///   PocketAgent Spotlight domains.
    /// - Enabling while locked indexes nothing until App Lock unlocks.
    /// - Enabling while unlocked indexes eligible saved server profiles, flushes any
    ///   buffered requests, and notifies mounted `WKWebView`s via
    ///   `pocketagent:native-spotlight-resync`.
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

    /// Synchronizes App Lock state so nothing is indexed while locked and deferred
    /// per-server requests apply cleanly on unlock.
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

    /// Keeps saved Server/Hub display names indexed when Spotlight is enabled, unlocked,
    /// and not logged out, and removes domains for deleted profiles.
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
              Self.isSupportedOnCurrentDevice,
              let item = SpotlightOpaqueIDBuilder.serverItem(for: profile) else {
            return
        }
        index(items: [item], serverID: serverID, replaceDomain: false)
    }

    /// Indexes validated non-sensitive titles and routes received from `WKWebView`
    /// (`syncSpotlightItems`), scoped strictly to `profile`'s authoritative domain ID.
    /// Defers strictly in memory while disabled or locked.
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
        indexWebRequest(readyRequest, serverID: serverID, profile: profile)
    }

    /// Indexes validated non-sensitive Native Fast-Path projects & vaults with opaque
    /// SHA-256 item IDs (defers strictly in memory while disabled or locked).
    public func syncNativeHomeItems(
        profile: ServerProfile?,
        projects: [FleetProjectItem],
        vaults: [FleetVaultItem],
        isLocked lockedOverride: Bool? = nil
    ) {
        guard Self.isSupportedOnCurrentDevice, let profile else { return }
        let serverID = profile.id.uuidString.lowercased()
        let items = SpotlightOpaqueIDBuilder.buildNativeItems(
            profile: profile,
            projects: projects,
            vaults: vaults
        )
        let request = SpotlightSyncRequest(serverId: serverID, items: items)
        syncWebItems(request, for: profile, isLocked: lockedOverride)
    }

    /// Buffers a `syncSpotlightItems` request deferred by `AppLockPolicy` while locked.
    public func deferWebItems(_ request: SpotlightSyncRequest, for profile: ServerProfile?) {
        guard Self.isSupportedOnCurrentDevice, let profile else { return }
        syncState.deferWebSync(request, forServerID: profile.id.uuidString.lowercased())
    }

    public func handleLogin(for profile: ServerProfile?, isLocked lockedOverride: Bool? = nil) {
        guard let profile else { return }
        let canIndex = syncState.handleLogin(serverID: profile.id.uuidString.lowercased())
        if canIndex && lockedOverride != true {
            syncServerProfile(profile)
        }
    }

    public func handleLogout(for profile: ServerProfile?) {
        guard let profile else { return }
        syncState.handleLogout(serverID: profile.id.uuidString.lowercased())
        wipeServer(profileID: profile.id)
    }

    public func handleServerSwitched(from profileID: UUID) {
        syncState.handleServerSwitched(fromServerID: profileID.uuidString.lowercased())
    }

    public func handleServerOriginChanged(previous: ServerProfile) {
        syncState.handleServerDeleted(serverID: previous.id.uuidString.lowercased())
        wipeServer(profileID: previous.id)
    }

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
        indexedDomainCount = 0
    }

    // MARK: - CoreSpotlight Bridge

    private func applyFlushedRequests(
        _ flushed: [SpotlightPendingFlush],
        profiles: [ServerProfile]
    ) {
        guard syncState.isEnabled, !syncState.isLocked, Self.isSupportedOnCurrentDevice else {
            return
        }
        let profilesByServerID = Dictionary(
            uniqueKeysWithValues: profiles.map { ($0.id.uuidString.lowercased(), $0) }
        )
        for entry in flushed {
            let matchedProfile = profilesByServerID[entry.serverID]
            if !profiles.isEmpty && matchedProfile == nil {
                continue
            }
            indexWebRequest(entry.request, serverID: entry.serverID, profile: matchedProfile)
        }
    }

    private func indexWebRequest(
        _ request: SpotlightSyncRequest,
        serverID: String,
        profile: ServerProfile?
    ) {
        guard syncState.canIndexServerProfile(serverID: serverID),
              Self.isSupportedOnCurrentDevice else {
            return
        }
        var items = Array(request.items.prefix(SpotlightLimits.maxItemsPerSync)).map {
            SpotlightOpaqueIDBuilder.ensureOpaqueItem($0, serverID: serverID)
        }
        if !items.contains(where: { $0.kind == .server }),
           let profile,
           let serverEntry = SpotlightOpaqueIDBuilder.serverItem(for: profile) {
            items.insert(serverEntry, at: 0)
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

        let searchableItems = items.map { rawItem -> CSSearchableItem in
            let item = SpotlightOpaqueIDBuilder.ensureOpaqueItem(rawItem, serverID: serverID)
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
                CSSearchableIndex.default().indexSearchableItems(searchableItems, completionHandler: nil)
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
        indexedDomainCount = domains.count
    }
}
#endif
