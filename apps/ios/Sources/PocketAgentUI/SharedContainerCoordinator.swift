#if canImport(UIKit)
import Foundation
import PocketAgentCore
import WebKit
#if canImport(WidgetKit) && PAID_RELEASE
import WidgetKit
#endif

/// `SessionCookieProvider` reading strictly matching PocketAgent session cookies
/// from the main app's persistent `WKWebsiteDataStore.default().httpCookieStore`.
public struct WebKitSessionCookieProvider: SessionCookieProvider, Sendable {
    public init() {}

    public func cookieHeader(for url: URL) async -> String? {
        await fetchCookieHeader(for: url)
    }

    @MainActor
    private func fetchCookieHeader(for url: URL) async -> String? {
        let all = await WKWebsiteDataStore.default().httpCookieStore.allCookies()
        return NativePushCookieFilter.cookieHeader(from: all, for: url)
    }
}

/// Coordinates mirroring non-secret `ServerProfile` metadata, Keychain session cookies,
/// offline capture queue flushing, Share Sheet vault/host hints, and WidgetKit timelines
/// between the main app and the `group.com.shifamily.pocketagent` App Group.
///
/// On `FreeDev` and SwiftPM/`xtool` builds, automatically resolves to the local sandbox
/// fallback directory and leaves `SharedSessionKeychain` / `WidgetCenter` disabled.
/// Never writes terminal logs, transcripts, chat titles, or secrets to the shared container.
@MainActor
public final class SharedContainerCoordinator: ObservableObject {
    public static let shared = SharedContainerCoordinator()

    public let container: ResolvedAppGroupContainer
    public let serverSnapshotStore: SharedServerSnapshotStore
    public let queueStore: OfflineCaptureQueueStore
    public let widgetSnapshotStore: WidgetSummarySnapshotStore
    public let widgetThrottleStore: WidgetRefreshThrottleStore
    public let pendingLaunchStore: SharedPendingLaunchStore
    public let hintsStore: SharedCaptureHintsStore
    public let entityCacheStore: PocketAgentEntityCacheStore

    /// Pending (non-permanently-failed) offline captures scoped to the active server profile.
    @Published public private(set) var pendingCaptureCount: Int = 0
    /// Permanently failed offline captures scoped to the active server profile.
    @Published public private(set) var failedCaptureCount: Int = 0
    /// Queued/failed offline captures belonging to other (non-active) saved servers.
    @Published public private(set) var otherServersCaptureCount: Int = 0
    /// Unsent captures detached from a removed or URL-changed server (never silently deleted).
    @Published public private(set) var detachedCaptureCount: Int = 0
    @Published public private(set) var detachedCaptureItems: [QueuedCaptureItem] = []
    @Published public private(set) var isFlushingCaptures = false
    @Published public private(set) var lastFlushMessage: String?

    private let session: URLSession
    private let webKitCookies: WebKitSessionCookieProvider
    private let sharedKeychain: SharedSessionKeychain
    private var lastHintsRefresh: [UUID: Date] = [:]
    private var lastEntityRefresh: [UUID: Date] = [:]
    private var widgetSummaryGeneration: UInt64 = 0
    private var entityRefreshGeneration: UInt64 = 0
    private var activeProfileID: UUID?

    public init(
        container: ResolvedAppGroupContainer = AppGroupContainerResolver.resolve(),
        session: URLSession = .shared,
        sharedKeychain: SharedSessionKeychain = .shared
    ) {
        self.container = container
        self.serverSnapshotStore = SharedServerSnapshotStore(paths: container.paths)
        self.queueStore = OfflineCaptureQueueStore(paths: container.paths)
        self.widgetSnapshotStore = WidgetSummarySnapshotStore(paths: container.paths)
        self.widgetThrottleStore = WidgetRefreshThrottleStore(paths: container.paths)
        self.pendingLaunchStore = SharedPendingLaunchStore(paths: container.paths)
        self.hintsStore = SharedCaptureHintsStore(paths: container.paths)
        self.entityCacheStore = PocketAgentEntityCacheStore(paths: container.paths)
        self.session = session
        self.webKitCookies = WebKitSessionCookieProvider()
        self.sharedKeychain = sharedKeychain
        _ = queueStore.recoverInterruptedUploads(staleAfterSeconds: 180)
        _ = queueStore.pruneOrphanedAttachmentFiles()
        _ = VoiceMemoStagingStore(paths: container.paths).pruneStaleFiles()
        QuickLookPresenter.pruneStalePreviews()
        NativePdfInkPresenter.pruneStaleFiles()
        self.activeProfileID = serverSnapshotStore.load()?.activeProfileID
        refreshPendingCounts()
    }

    public func syncServers(profiles: [ServerProfile], activeProfileID: UUID?) {
        let previousActive = serverSnapshotStore.load()?.activeProfileID
        let mtlsProfileIDs = Set(
            profiles
                .filter { ClientIdentityStore.shared.metadata(forProfileID: $0.id) != nil }
                .map(\.id)
        )
        let snapshot = SharedServerSnapshot(
            profiles: profiles,
            activeProfileID: activeProfileID,
            mtlsProfileIDs: mtlsProfileIDs
        )
        self.activeProfileID = snapshot.activeProfileID
        if previousActive != snapshot.activeProfileID || profiles.isEmpty {
            widgetSummaryGeneration &+= 1
            entityRefreshGeneration &+= 1
            entityCacheStore.clearAll()
            lastEntityRefresh.removeAll()
        }
        try? serverSnapshotStore.save(snapshot)
        if profiles.isEmpty {
            widgetSnapshotStore.saveSafely(WidgetSummaryMapper.unconfigured())
            sharedKeychain.deleteAll()
        }
        refreshPendingCounts(forActiveProfileID: snapshot.activeProfileID)
        reloadWidgets()
    }

    public func setAuthenticated(_ authenticated: Bool, for profile: ServerProfile?) {
        guard let profile else { return }
        if authenticated {
            Task { @MainActor in
                await syncSessionCookie(for: profile)
                await refreshCaptureHints(for: profile, force: false)
                await refreshEntityCache(for: profile, force: false)
                await refreshWidgetSummary(for: profile)
                await flushCaptureQueue(for: profile)
            }
        } else {
            widgetSummaryGeneration &+= 1
            entityRefreshGeneration &+= 1
            entityCacheStore.clearAll()
            lastEntityRefresh.removeValue(forKey: profile.id)
            if let origin = profile.origin {
                sharedKeychain.delete(for: origin)
            }
            widgetSnapshotStore.saveSafely(WidgetSummaryMapper.unauthenticated(profile: profile))
            reloadWidgets()
        }
    }

    public func syncSessionCookie(for profile: ServerProfile) async {
        guard let url = profile.url,
              let origin = profile.origin else {
            return
        }
        let all = await WKWebsiteDataStore.default().httpCookieStore.allCookies()
        let matched = NativePushCookieFilter.matchingSessionCookies(from: all, for: url)
        guard !matched.isEmpty,
              let header = HTTPCookie.requestHeaderFields(with: matched)["Cookie"] else {
            sharedKeychain.delete(for: origin)
            return
        }
        let earliestExpiry = matched.compactMap(\.expiresDate).min()
        sharedKeychain.save(cookieHeader: header, for: origin, expiresAt: earliestExpiry)
    }

    public func clearSessionCookie(for profile: ServerProfile) {
        if let origin = profile.origin {
            sharedKeychain.delete(for: origin)
        }
    }

    public func handleServerDeleted(_ profile: ServerProfile) {
        widgetSummaryGeneration &+= 1
        entityRefreshGeneration &+= 1
        clearSessionCookie(for: profile)
        ClientIdentityStore.shared.handleServerDeleted(profile)
        let detachReason = ServerLifecycleCleanupPolicy.detachedServerReason(
            previousProfile: profile,
            mutation: .deleted
        )
        // Preserve unsent captures and active/pending meeting recordings detached to
        // the removed server's origin until explicit user Export or Discard.
        _ = queueStore.detachItemsFromServer(
            forProfileID: profile.id,
            previousProfileName: profile.name,
            previousOrigin: profile.origin,
            reason: detachReason
        )
        hintsStore.remove(forProfileID: profile.id)
        entityCacheStore.clear(forProfileID: profile.id)
        lastHintsRefresh.removeValue(forKey: profile.id)
        lastEntityRefresh.removeValue(forKey: profile.id)
        LongFormAudioRecorder.shared.handleServerDeleted(profile)
        if widgetSnapshotStore.load()?.profileID == profile.id {
            widgetSnapshotStore.clear()
            widgetThrottleStore.clear()
        }
        refreshPendingCounts()
        reloadWidgets()
        let remaining = serverSnapshotStore.load()?.profiles.first { $0.id != profile.id }
        WatchConnectivityBridge.shared.handleServerDeleted(
            profile,
            remainingActiveProfile: remaining
        )
    }

    /// Cleans up origin-scoped credentials and read-only caches (mirrored cookies,
    /// hints, entity cache, widget snapshot) when a profile's normalized origin
    /// changes, while DETACHING (never silently deleting) unsent captures and active
    /// or pending meeting recordings so they can never be sent to the new origin and
    /// stay available for Export or explicit user Discard.
    public func handleServerOriginChanged(previous: ServerProfile, updated: ServerProfile) {
        guard ServerLifecycleCleanupPolicy.classifyEdit(previous: previous, updated: updated) == .originChanged else {
            return
        }
        widgetSummaryGeneration &+= 1
        entityRefreshGeneration &+= 1
        clearSessionCookie(for: previous)
        let detachReason = ServerLifecycleCleanupPolicy.detachedServerReason(
            previousProfile: previous,
            mutation: .originChanged
        )
        _ = queueStore.detachItemsFromServer(
            forProfileID: previous.id,
            previousProfileName: previous.name,
            previousOrigin: previous.origin,
            reason: detachReason
        )
        hintsStore.remove(forProfileID: previous.id)
        entityCacheStore.clear(forProfileID: previous.id)
        lastHintsRefresh.removeValue(forKey: previous.id)
        lastEntityRefresh.removeValue(forKey: previous.id)
        LongFormAudioRecorder.shared.handleServerOriginChanged(previous: previous, updated: updated)
        if widgetSnapshotStore.load()?.profileID == previous.id {
            widgetSnapshotStore.clear()
            widgetThrottleStore.clear()
        }
        refreshPendingCounts()
        reloadWidgets()
        WatchConnectivityBridge.shared.handleServerDeleted(
            previous,
            remainingActiveProfile: updated
        )
    }

    /// Explicitly discards all detached captures belonging to removed or URL-changed servers.
    public func discardDetachedCaptures() {
        queueStore.discardDetachedItems()
        refreshPendingCounts()
    }

    /// Computes live active-server vs other-servers capture counts for `profileID`.
    public func captureQueueCounts(for profileID: UUID?) -> ScopedCaptureQueueCounts {
        queueStore.scopedCounts(forActiveProfileID: profileID)
    }

    public func refreshPendingCounts(forActiveProfileID overrideProfileID: UUID? = nil) {
        if let overrideProfileID {
            activeProfileID = overrideProfileID
        } else if activeProfileID == nil {
            activeProfileID = serverSnapshotStore.load()?.activeProfileID
        }
        let scoped = queueStore.scopedCounts(forActiveProfileID: activeProfileID)
        pendingCaptureCount = scoped.activePending
        failedCaptureCount = scoped.activeFailed
        otherServersCaptureCount = scoped.otherServersTotal
        detachedCaptureCount = scoped.detachedCount
        detachedCaptureItems = queueStore.detachedItems()
        if let indexErr = queueStore.lastIndexError {
            lastFlushMessage = indexErr
        }
    }

    public func flushCaptureQueue(for profile: ServerProfile?, forceRetry: Bool = false) async {
        guard let profile, !isFlushingCaptures else {
            refreshPendingCounts(forActiveProfileID: profile?.id)
            return
        }
        activeProfileID = profile.id
        if forceRetry {
            for item in queueStore.items(forProfileID: profile.id) where item.status != .uploading {
                _ = queueStore.resetForImmediateRetry(id: item.id)
            }
        }
        guard !queueStore.dueItems(forProfileID: profile.id).isEmpty else {
            refreshPendingCounts(forActiveProfileID: profile.id)
            return
        }
        isFlushingCaptures = true
        defer {
            isFlushingCaptures = false
            refreshPendingCounts(forActiveProfileID: profile.id)
        }

        let transport = URLSessionCaptureTransport(session: session, cookieProvider: webKitCookies)
        let flusher = CaptureQueueFlusher(store: queueStore, transport: transport)
        let report = await flusher.flush(for: profile)

        let delivered = report.succeeded + report.deduplicated
        if report.pausedForAuth {
            lastFlushMessage = "Sign in to sync \(report.remainingPending) queued capture(s)."
        } else if delivered > 0 && report.remainingPending == 0 && report.permanentFailed == 0 {
            lastFlushMessage = "Synced \(delivered) queued capture\(delivered == 1 ? "" : "s")."
        } else if delivered > 0 {
            lastFlushMessage = "Synced \(delivered); \(report.remainingPending) pending."
        } else if report.permanentFailed > 0 {
            lastFlushMessage = "\(report.permanentFailed) capture(s) could not be sent."
        } else if report.pausedForOffline {
            lastFlushMessage = "Offline — \(report.remainingPending) item(s) waiting for connection."
        } else if report.retryScheduled > 0 {
            lastFlushMessage = "Server unreachable — will retry \(report.remainingPending) item(s)."
        }
    }

    public func discardFailedCaptures(for profileID: UUID?) {
        guard let profileID else { return }
        for item in queueStore.items(forProfileID: profileID) where item.status == .failedPermanent {
            queueStore.remove(id: item.id)
        }
        refreshPendingCounts(forActiveProfileID: profileID)
    }

    /// Discards all pending and failed queued offline captures belonging strictly to `profileID`
    /// after explicit user confirmation in Diagnostics. Never deletes items for other servers.
    public func discardAllCaptures(for profileID: UUID) {
        queueStore.removeAll(forProfileID: profileID)
        lastFlushMessage = nil
        refreshPendingCounts(forActiveProfileID: profileID)
    }

    public func markWidgetLocked(for profile: ServerProfile?) {
        widgetSummaryGeneration &+= 1
        widgetSnapshotStore.saveSafely(WidgetSummaryMapper.locked(profile: profile))
        reloadWidgets()
        WatchConnectivityBridge.shared.handleAppLockChanged(
            isLocked: true,
            activeProfile: profile
        )
    }

    public func refreshWidgetSummary(for profile: ServerProfile?, isLocked: Bool = false) async {
        if isLocked || AppLockRuntimeTracker.shared.isLockedForHeadlessExecution() {
            markWidgetLocked(for: profile)
            return
        }
        guard let profile else {
            widgetSummaryGeneration &+= 1
            let unconfigured = WidgetSummaryMapper.unconfigured()
            widgetSnapshotStore.saveSafely(unconfigured)
            reloadWidgets()
            WatchConnectivityBridge.shared.handleSummarySnapshotUpdated(
                unconfigured,
                profile: nil,
                isLocked: false
            )
            return
        }
        let startGeneration = widgetSummaryGeneration
        let client = WidgetSummaryClient(session: session, cookieProvider: webKitCookies)
        let previous = widgetSnapshotStore.load()
        let snapshot = await client.fetchSummary(
            for: profile,
            previous: previous,
            includeCIStatus: true
        )
        guard widgetSummaryGeneration == startGeneration,
              !AppLockRuntimeTracker.shared.isLockedForHeadlessExecution() else {
            if AppLockRuntimeTracker.shared.isLockedForHeadlessExecution() {
                markWidgetLocked(for: profile)
            }
            return
        }
        widgetSnapshotStore.saveSafely(snapshot)
        reloadWidgets()
        WatchConnectivityBridge.shared.handleSummarySnapshotUpdated(
            snapshot,
            profile: profile,
            isLocked: false
        )
    }

    /// Caches only non-secret Hub host `{id, label, isDefault}` and Notes vault `{id, name}`
    /// metadata so the Share Sheet works cleanly offline.
    public func refreshCaptureHints(for profile: ServerProfile, force: Bool = false) async {
        if !force, let last = lastHintsRefresh[profile.id], Date().timeIntervalSince(last) < 120 {
            return
        }
        guard let baseURL = profile.url,
              let originGuard = OriginGuard(allowedURLString: profile.urlString),
              let cookieHeader = await webKitCookies.cookieHeader(for: baseURL),
              !cookieHeader.isEmpty else {
            return
        }

        let delegate = SameOriginRedirectDelegate(originGuard: originGuard)
        var hints = hintsStore.load(forProfileID: profile.id) ?? SharedCaptureHints(profileID: profile.id)
        var didUpdate = false

        if profile.kind == .hub,
           let hostsReq = CaptureRequestBuilder.listHubHostsRequest(baseURLString: profile.urlString, cookieHeader: cookieHeader),
           let (data, resp) = try? await session.data(for: hostsReq, delegate: delegate),
           !delegate.didBlockCrossOriginRedirect,
           let http = resp as? HTTPURLResponse,
           (200...299).contains(http.statusCode) {
            struct HostsEnvelope: Decodable {
                let hosts: [SharedHostHint]
            }
            if let parsed = try? JSONDecoder().decode(HostsEnvelope.self, from: data) {
                hints.hosts = parsed.hosts.filter(\.enabled)
                didUpdate = true
            }
        } else if profile.kind == .standalone {
            hints.hosts = []
        }

        let targetHostID = hints.lastHostID ?? hints.hosts.first(where: \.isDefault)?.id ?? hints.hosts.first?.id
        let hostForVaults = profile.kind == .hub ? targetHostID : nil
        if let vaultsReq = CaptureRequestBuilder.listVaultsRequest(
            baseURLString: profile.urlString,
            hostID: hostForVaults,
            cookieHeader: cookieHeader
        ),
           let (data, resp) = try? await session.data(for: vaultsReq, delegate: delegate),
           !delegate.didBlockCrossOriginRedirect,
           let http = resp as? HTTPURLResponse,
           (200...299).contains(http.statusCode) {
            struct VaultsEnvelope: Decodable {
                let vaults: [SharedVaultHint]
            }
            if let parsed = try? JSONDecoder().decode(VaultsEnvelope.self, from: data) {
                let key = hostForVaults ?? SharedCaptureHints.defaultHostKey
                hints.vaultsByHost[key] = parsed.vaults
                if hostForVaults == nil {
                    hints.vaultsByHost[SharedCaptureHints.defaultHostKey] = parsed.vaults
                }
                didUpdate = true
            }
        }

        if didUpdate {
            hints.updatedAt = Date()
            try? hintsStore.save(hints)
            lastHintsRefresh[profile.id] = Date()
        }
    }

    /// Immediately wipes cached dynamic AppEntity metadata (called on logout or server switch).
    public func clearEntityCache() {
        entityRefreshGeneration &+= 1
        entityCacheStore.clearAll()
        lastEntityRefresh.removeAll()
    }

    /// Refreshes strictly non-sensitive Hosts, Pocket Agents, and Notes Vaults metadata
    /// powering dynamic Siri & Shortcuts `AppEntity` pickers (`PA-363`).
    public func refreshEntityCache(for profile: ServerProfile, force: Bool = false) async {
        guard AppLockPolicy.allowsEntityQuery(
            isLocked: AppLockRuntimeTracker.shared.isLockedForHeadlessExecution()
        ) else {
            return
        }
        if !force, let last = lastEntityRefresh[profile.id], Date().timeIntervalSince(last) < 60 {
            return
        }
        let startGeneration = entityRefreshGeneration
        let targetProfileID = profile.id
        let refresher = PocketAgentEntityRefresher(
            store: entityCacheStore,
            transport: URLSessionHeadlessTransport(),
            cookieProvider: webKitCookies,
            lockChecker: RuntimeHeadlessAppLockChecker()
        )
        let snapshot = await refresher.refresh(for: profile)
        guard entityRefreshGeneration == startGeneration,
              activeProfileID == nil || activeProfileID == targetProfileID else {
            // Server switched or logged out while request was in flight; ensure cache stays empty.
            entityCacheStore.clear(forProfileID: targetProfileID)
            return
        }
        if snapshot != nil {
            lastEntityRefresh[targetProfileID] = Date()
        }
    }

    public func reloadWidgets() {
        #if canImport(WidgetKit) && PAID_RELEASE
        WidgetCenter.shared.reloadAllTimelines()
        #endif
    }
}

private extension WidgetSummarySnapshotStore {
    func saveSafely(_ snapshot: WidgetSummarySnapshot) {
        try? save(snapshot)
    }
}
#endif
