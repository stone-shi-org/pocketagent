#if os(macOS)
import AppKit
import Combine
import Foundation
import PocketAgentCore
import SwiftUI
import UserNotifications

/// Strictly in-memory record of the latest `GET /health` probe per saved server profile.
/// Cleared immediately on App Lock, logout, server switch, or deletion.
public struct MacDiagnosticsHealthRecord: Equatable, Sendable {
    public let latencyMs: Int?
    public let checkedAt: Date
    public let status: DiagnosticsHealthStatus
    public let serverVersion: String?
    public let serverKind: ServerKind

    public init(
        latencyMs: Int?,
        checkedAt: Date,
        status: DiagnosticsHealthStatus,
        serverVersion: String?,
        serverKind: ServerKind
    ) {
        self.latencyMs = latencyMs
        self.checkedAt = checkedAt
        self.status = status
        self.serverVersion = serverVersion
        self.serverKind = serverKind
    }
}

@MainActor
public final class MacDiagnosticsHealthTracker: ObservableObject {
    @Published public private(set) var recordsByProfileID: [UUID: MacDiagnosticsHealthRecord] = [:]

    public init() {}

    public func record(for profileID: UUID?) -> MacDiagnosticsHealthRecord? {
        guard let profileID else { return nil }
        return recordsByProfileID[profileID]
    }

    public func recordSuccess(_ success: HealthProbeSuccess, for profileID: UUID, at now: Date = Date()) {
        recordsByProfileID[profileID] = MacDiagnosticsHealthRecord(
            latencyMs: success.latencyMs,
            checkedAt: now,
            status: .healthy,
            serverVersion: success.version,
            serverKind: success.kind
        )
    }

    public func recordFailure(
        _ failure: HealthProbeFailure,
        for profileID: UUID,
        fallbackKind: ServerKind,
        fallbackVersion: String?,
        at now: Date = Date()
    ) {
        recordsByProfileID[profileID] = MacDiagnosticsHealthRecord(
            latencyMs: nil,
            checkedAt: now,
            status: DiagnosticsHealthStatus.fromFailure(failure),
            serverVersion: fallbackVersion,
            serverKind: fallbackKind
        )
    }

    public func remove(for profileID: UUID) {
        recordsByProfileID.removeValue(forKey: profileID)
    }

    public func clearAll() {
        recordsByProfileID.removeAll()
    }
}

/// Scrubbed, zero-secret Diagnostics & Network Inspector sheet for `PocketAgentMac` (PA-417).
///
/// Reuses `DiagnosticsSnapshot` and `DiagnosticsSanitizer` so copied summaries contain
/// strictly origin-only URLs, versions, `NWPathMonitor` state, `URLCache` / `AssetPrefetcher`
/// counts, queue counts, build tier, and notification status — zero tokens, cookies,
/// headers, transcripts, or note content. Strictly denied while App Lock is active.
public struct MacDiagnosticsView: View {
    @ObservedObject public var appState: MacAppState
    @ObservedObject private var networkObserver: MacNetworkPathObserver
    @ObservedObject private var webCache: MacWebCacheManager
    @ObservedObject private var keepAwake: MacKeepAwakeManager
    @ObservedObject private var healthTracker: MacDiagnosticsHealthTracker
    @ObservedObject private var remotePush: MacRemotePushManager
    @ObservedObject private var iCloudSync: MacICloudProfileSyncManager

    public let onDismiss: () -> Void

    @State private var notificationAuth: DiagnosticsNotificationAuthStatus = .notDetermined
    @State private var urlCacheMemoryUsed = 0
    @State private var urlCacheMemoryCapacity = AssetCacheConfig.memoryCapacityBytes
    @State private var urlCacheDiskUsed = 0
    @State private var urlCacheDiskCapacity = AssetCacheConfig.diskCapacityBytes
    @State private var isProbing = false
    @State private var copiedSummary = false
    @State private var cacheNotice: String?
    @State private var probeTask: Task<Void, Never>?

    private let healthClient = HealthProbeClient()

    public init(appState: MacAppState, onDismiss: @escaping () -> Void) {
        self.appState = appState
        self._networkObserver = ObservedObject(wrappedValue: appState.networkObserver)
        self._webCache = ObservedObject(wrappedValue: appState.webCacheManager)
        self._keepAwake = ObservedObject(wrappedValue: appState.keepAwakeManager)
        self._healthTracker = ObservedObject(wrappedValue: appState.diagnosticsHealthTracker)
        self._remotePush = ObservedObject(wrappedValue: appState.remotePushManager)
        self._iCloudSync = ObservedObject(wrappedValue: appState.iCloudSyncManager)
        self.onDismiss = onDismiss
    }

    private var activeProfile: ServerProfile? {
        appState.serverStore.activeProfile
    }

    private var isAllowed: Bool {
        AppLockPolicy.allowsDiagnosticsPresentation(isLocked: appState.isLocked)
    }

    private var appVersion: String {
        (Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String) ?? "0.1.0"
    }

    private var currentSnapshot: DiagnosticsSnapshot {
        let profile = activeProfile
        let record = healthTracker.record(for: profile?.id)
        let effectiveMode: ServerKind = (record?.serverKind != nil && record?.serverKind != .unknown)
            ? record!.serverKind
            : (profile?.kind ?? .unknown)
        let effectiveStatus: DiagnosticsHealthStatus = isProbing ? .checking : (record?.status ?? .notChecked)

        let connectivity = DiagnosticsConnectivitySnapshot(
            serverOrigin: profile?.urlString,
            serverMode: effectiveMode,
            lastHealthLatencyMs: record?.latencyMs,
            lastHealthCheckedAt: record?.checkedAt,
            lastHealthStatus: effectiveStatus,
            serverVersion: record?.serverVersion ?? profile?.lastVersion,
            appVersion: appVersion,
            networkState: DiagnosticsNetworkState.from(
                isOnline: networkObserver.isOnline,
                interfaceType: networkObserver.currentInterfaceType
            ),
            reconnectCount: networkObserver.reconnectCount
        )

        let scoped = appState.queueStore.scopedCounts(forActiveProfileID: profile?.id)
        let offlineEnabled = !appState.isLocked && appState.offlineNotesCache.isEnabled
        let offlineStats = (offlineEnabled && profile != nil)
            ? appState.offlineNotesCache.stats(forServerID: profile!.id.uuidString)
            : OfflineNotesCacheStats()
        let cache = DiagnosticsCacheSnapshot(
            urlCacheMemoryUsageBytes: urlCacheMemoryUsed,
            urlCacheMemoryCapacityBytes: urlCacheMemoryCapacity,
            urlCacheDiskUsageBytes: urlCacheDiskUsed,
            urlCacheDiskCapacityBytes: urlCacheDiskCapacity,
            urlCacheHitCount: webCache.urlCacheHitCount,
            assetPrefetchStatus: webCache.lastPrefetchStatus,
            pendingCaptureCount: scoped.activePending,
            failedCaptureCount: scoped.activeFailed,
            otherServersCaptureCount: scoped.otherServersTotal,
            offlineNotesEnabled: offlineEnabled,
            offlineNotesCount: offlineStats.noteCount,
            offlineNotesBytes: offlineStats.totalBytes
        )

        let push = DiagnosticsPushSnapshot(
            buildTier: BuildTier.current,
            notificationAuthorization: notificationAuth,
            apnsState: remotePush.diagnosticsAPNsState,
            apnsRawOrPrefixedToken: remotePush.redactedTokenPrefix,
            apnsLastSyncedAt: remotePush.lastSyncedAt(for: profile),
            activeLiveActivityCount: 0
        )

        let capabilities = DiagnosticsCapabilitiesSnapshot(
            haptics: false,
            pencilKit: false,
            documentScanner: false,
            liveTextScanner: false,
            quickLook: false
        )

        return DiagnosticsSnapshot(
            connectivity: connectivity,
            cache: cache,
            push: push,
            capabilities: capabilities,
            capturedAt: Date()
        )
    }

    public var body: some View {
        let snapshot = currentSnapshot
        VStack(spacing: 0) {
            HStack(spacing: 10) {
                Label("Diagnostics", systemImage: "stethoscope")
                    .font(.headline)
                Spacer()
                Button {
                    refreshAll(runHealthProbe: true)
                } label: {
                    if isProbing {
                        ProgressView().controlSize(.small)
                    } else {
                        Label("Refresh", systemImage: "arrow.clockwise")
                    }
                }
                .controlSize(.small)
                .disabled(isProbing || !isAllowed)

                Button("Done", action: onDismiss)
                    .keyboardShortcut(.escape, modifiers: [])
            }
            .padding(14)

            Divider()

            if !isAllowed {
                VStack(spacing: 8) {
                    Image(systemName: "lock.fill")
                        .font(.title2)
                        .foregroundStyle(.secondary)
                    Text("Unlock PocketAgent to view diagnostics.")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                Form {
                    Section("Connectivity & Server") {
                        row("Server Origin", snapshot.connectivity.serverOrigin ?? "None", monospaced: true)
                        row("Server Mode", snapshot.connectivity.serverMode.displayName)
                        row("Health Status", snapshot.connectivity.lastHealthStatus.displayLabel)
                        row(
                            "Last /health Latency",
                            snapshot.connectivity.lastHealthLatencyMs.map { "\($0) ms" } ?? "N/A"
                        )
                        row("Server Version", snapshot.connectivity.serverVersion ?? "Unknown")
                        row("App Version", snapshot.connectivity.appVersion)
                        row("Network State", snapshot.connectivity.networkState.rawValue)
                        row("Reconnect Counter", "\(snapshot.connectivity.reconnectCount)")
                    }

                    Section("Cache & Offline Queue") {
                        row(
                            "URLCache Memory",
                            "\(DiagnosticsSanitizer.formatByteCount(snapshot.cache.urlCacheMemoryUsageBytes)) / \(DiagnosticsSanitizer.formatByteCount(snapshot.cache.urlCacheMemoryCapacityBytes))"
                        )
                        row(
                            "URLCache Disk",
                            "\(DiagnosticsSanitizer.formatByteCount(snapshot.cache.urlCacheDiskUsageBytes)) / \(DiagnosticsSanitizer.formatByteCount(snapshot.cache.urlCacheDiskCapacityBytes))"
                        )
                        row("Prefetch Cache Hits", "\(snapshot.cache.urlCacheHitCount)")
                        row("Asset Prefetcher", snapshot.cache.assetPrefetchStatus.shortLabel)
                        row(
                            "Offline Captures (Active)",
                            "\(snapshot.cache.pendingCaptureCount) pending, \(snapshot.cache.failedCaptureCount) failed"
                        )
                        if snapshot.cache.otherServersCaptureCount > 0 {
                            row("Other Servers", "\(snapshot.cache.otherServersCaptureCount) queued")
                        }
                        HStack {
                            Button("Clear Web Cache") {
                                Task { @MainActor in
                                    await appState.clearWebCachePreservingCookies()
                                    refreshCacheStats()
                                    cacheNotice = "Cleared cached static assets (cookies preserved)."
                                }
                            }
                            if snapshot.cache.totalQueuedCaptureCount > 0 {
                                Button("Retry Queued") {
                                    Task { @MainActor in
                                        await appState.flushOfflineCaptures()
                                    }
                                }
                            }
                        }
                        if let cacheNotice {
                            Text(cacheNotice)
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                    }

                    Section("Platform & Security") {
                        row("Build Tier", snapshot.push.buildTier.rawValue)
                        row(
                            "App Group",
                            appState.container.isUsingAppGroup ? AppGroupConfig.suiteName : "Local Fallback"
                        )
                        row(
                            "Keychain Scope",
                            appState.keychain.isUsingSharedAccessGroup ? "Shared Access Group" : "App-Private"
                        )
                        row(
                            "Desktop Extensions",
                            AppGroupConfig.isPaidRelease ? "Widgets & Share (PaidRelease)" : "Excluded (Free)"
                        )
                        row("Notifications", snapshot.push.notificationAuthorization.rawValue)
                        row("APNs Registration", snapshot.push.apnsState.displayLabel)
                        if let tokenPrefix = snapshot.push.apnsTokenPrefix {
                            row("APNs Token Prefix", tokenPrefix, monospaced: true)
                        }
                        row(
                            "iCloud KVS Sync",
                            MacICloudProfileSyncManager.isSupportedOnCurrentBuild
                                ? (iCloudSync.isEnabled ? "On (Non-Secret Profiles & Macros)" : "Off")
                                : "Disabled (PaidRelease only)"
                        )
                        row("App Lock", appState.appLock.isEnabled ? "Enabled (\(appState.appLock.biometryDisplayName))" : "Off")
                        row("Keep Awake", keepAwake.isAssertionActive ? "Active (\(keepAwake.activeLeaseCount) lease\(keepAwake.activeLeaseCount == 1 ? "" : "s"))" : "Inactive")
                        if let profile = activeProfile,
                           let cert = ClientIdentityStore.shared.metadata(forProfileID: profile.id) {
                            row("mTLS Certificate", cert.sha256FingerprintPrefix, monospaced: true)
                        } else {
                            row("mTLS Certificate", "None")
                        }
                        row("Native Drop", "Enabled")
                        row("Command Palette", "Enabled")
                        row(
                            "Audio Output",
                            appState.audioCoordinator.hasHeadphoneOutput ? "Headphones" : "Non-Headphone"
                        )
                        row(
                            "Active Mic Lease",
                            appState.audioCoordinator.activeMicOwner?.displayName ?? "None"
                        )
                        row(
                            "Spoken Cues",
                            appState.spokenCues.isEnabled
                                ? (appState.spokenCues.allowWhileLocked ? "On (Incl. Locked)" : "On (Unlocked Only)")
                                : "Off"
                        )
                        row(
                            "Pending Meetings",
                            "\(appState.meetingRecorder.pendingUploadCount(forProfileID: activeProfile?.id))"
                        )
                        row(
                            "CoreSpotlight",
                            appState.spotlightManager.isEnabled
                                ? "On (\(appState.spotlightManager.indexedDomainCount) domains)"
                                : "Off"
                        )
                        row(
                            "Handoff",
                            appState.handoffManager.isEnabled
                                ? (appState.handoffManager.publishedPayload != nil ? "On (Advertising)" : "On (Idle)")
                                : "Off"
                        )
                        row(
                            "Floating Mini-Monitor",
                            appState.floatingMonitor.isFeatureEnabled
                                ? (appState.floatingMonitor.isPanelVisible ? "On (Visible)" : "On (Idle)")
                                : "Off"
                        )
                        row(
                            "On-Device Summaries",
                            appState.summaryManager.availabilitySummaryText
                        )
                        if let activeID = activeProfile?.id,
                           let entitySnap = appState.entityCacheStore.load(forProfileID: activeID) {
                            row(
                                "Shortcuts Entities",
                                "\(entitySnap.hosts.count) hosts · \(entitySnap.bots.count) bots · \(entitySnap.vaults.count) vaults"
                            )
                        } else {
                            row("Shortcuts Entities", "0 cached")
                        }
                    }

                    Section {
                        Text("Copied summaries pass through DiagnosticsSanitizer and include only origin URLs, versions, counters, and cache sizes — never cookies, tokens, headers, certificates, transcripts, or notes.")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }
                .formStyle(.grouped)
            }

            Divider()

            HStack {
                Spacer()
                Button {
                    guard isAllowed else { return }
                    let report = currentSnapshot.formattedSanitizedReport()
                    let pb = NSPasteboard.general
                    pb.clearContents()
                    pb.setString(report, forType: .string)
                    copiedSummary = true
                    Task { @MainActor in
                        try? await Task.sleep(for: .seconds(1.5))
                        copiedSummary = false
                    }
                } label: {
                    Label(
                        copiedSummary ? "Sanitized Summary Copied" : "Copy Sanitized Summary",
                        systemImage: copiedSummary ? "checkmark" : "doc.on.doc"
                    )
                }
                .buttonStyle(.borderedProminent)
                .disabled(!isAllowed)
            }
            .padding(12)
        }
        .frame(width: 500, height: 560)
        .onAppear {
            if !isAllowed {
                onDismiss()
                return
            }
            refreshAll(runHealthProbe: true)
        }
        .onDisappear {
            probeTask?.cancel()
            probeTask = nil
        }
        .onChange(of: appState.isLocked) { _, locked in
            if locked {
                probeTask?.cancel()
                probeTask = nil
                onDismiss()
            }
        }
    }

    private func row(_ label: String, _ value: String, monospaced: Bool = false) -> some View {
        LabeledContent(label) {
            Text(value)
                .font(monospaced ? .caption.monospaced() : .caption)
                .foregroundStyle(.secondary)
                .textSelection(.enabled)
        }
    }

    private func refreshCacheStats() {
        let cache = URLCache.shared
        urlCacheMemoryUsed = cache.currentMemoryUsage
        urlCacheMemoryCapacity = cache.memoryCapacity
        urlCacheDiskUsed = cache.currentDiskUsage
        urlCacheDiskCapacity = cache.diskCapacity
    }

    private func refreshAll(runHealthProbe: Bool) {
        guard isAllowed else { return }
        refreshCacheStats()
        appState.refreshCaptureCounts()

        Task { @MainActor in
            let settings = await UNUserNotificationCenter.current().notificationSettings()
            switch settings.authorizationStatus {
            case .notDetermined: notificationAuth = .notDetermined
            case .denied: notificationAuth = .denied
            case .authorized: notificationAuth = .authorized
            case .provisional: notificationAuth = .provisional
            case .ephemeral: notificationAuth = .ephemeral
            @unknown default: notificationAuth = .unknown
            }
        }

        guard runHealthProbe, let profile = activeProfile else { return }
        probeTask?.cancel()
        isProbing = true
        let client = healthClient
        probeTask = Task { @MainActor in
            defer { isProbing = false }
            let result = await client.probe(rawURLString: profile.urlString)
            guard !Task.isCancelled, isAllowed else { return }
            switch result {
            case .success(let ok):
                healthTracker.recordSuccess(ok, for: profile.id)
            case .failure(let fail):
                healthTracker.recordFailure(
                    fail,
                    for: profile.id,
                    fallbackKind: profile.kind,
                    fallbackVersion: profile.lastVersion
                )
            }
        }
    }
}
#endif
