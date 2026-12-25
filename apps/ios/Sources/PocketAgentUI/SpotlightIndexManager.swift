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

    public static var isSupportedOnCurrentDevice: Bool {
        #if canImport(CoreSpotlight)
        return CSSearchableIndex.isIndexingAvailable()
        #else
        return false
        #endif
    }

    @Published public private(set) var isEnabled: Bool

    private let defaults: UserDefaults

    public init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        // Opt-in strictly off by default until the user enables it in ServerSwitcherView.
        self.isEnabled = defaults.bool(forKey: SpotlightConstants.enabledDefaultsKey)
    }

    /// Toggles on-device Spotlight indexing. Disabling immediately wipes every
    /// PocketAgent Spotlight domain from the on-device index.
    public func setEnabled(_ enabled: Bool, profiles: [ServerProfile] = []) {
        isEnabled = enabled
        defaults.set(enabled, forKey: SpotlightConstants.enabledDefaultsKey)
        if enabled {
            syncServerProfiles(profiles)
        } else {
            wipeAll(extraProfiles: profiles)
        }
    }

    /// Keeps saved Server/Hub display names indexed when Spotlight is enabled and
    /// removes domains belonging to deleted profiles.
    public func syncServerProfiles(_ profiles: [ServerProfile]) {
        let currentDomains = Set(profiles.map { SpotlightDomain.identifier(forProfileID: $0.id) })
        let staleDomains = Array(trackedDomains().subtracting(currentDomains))
        if !staleDomains.isEmpty {
            deleteDomains(staleDomains)
        }

        guard isEnabled, Self.isSupportedOnCurrentDevice else {
            return
        }

        for profile in profiles {
            syncServerProfile(profile)
        }
    }

    public func syncServerProfile(_ profile: ServerProfile) {
        guard isEnabled, Self.isSupportedOnCurrentDevice else { return }
        guard let safeTitle = try? SpotlightRequestValidator.normalizeTitle(profile.name) else {
            return
        }
        let serverID = profile.id.uuidString.lowercased()
        let item = SpotlightItem(
            id: "server-\(serverID)",
            kind: .server,
            title: safeTitle,
            route: "#/"
        )
        index(items: [item], serverID: serverID, replaceDomain: false)
    }

    /// Indexes validated, strictly non-sensitive titles and routes reported by the
    /// web app, scoped strictly to `activeProfile`'s authoritative domain identifier
    /// so one server can never write into or overwrite another server's domain.
    public func syncWebItems(_ request: SpotlightSyncRequest, for profile: ServerProfile?) {
        guard isEnabled, Self.isSupportedOnCurrentDevice, let profile else { return }

        let serverID = profile.id.uuidString.lowercased()
        var items = Array(request.items.prefix(SpotlightLimits.maxItemsPerSync))

        if !items.contains(where: { $0.kind == .server }),
           let safeName = try? SpotlightRequestValidator.normalizeTitle(profile.name) {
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

    /// Immediately wipes a server's Spotlight domain on logout.
    public func handleLogout(for profile: ServerProfile?) {
        guard let profile else { return }
        wipeServer(profileID: profile.id)
    }

    /// Immediately wipes a server's Spotlight domain on deletion.
    public func handleServerDeleted(_ profile: ServerProfile) {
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
