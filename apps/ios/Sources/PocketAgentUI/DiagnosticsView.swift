#if canImport(UIKit)
import Foundation
import PocketAgentCore
import SwiftUI
import UIKit
import UserNotifications

/// Strictly in-memory record of the latest `GET /health` probe result per saved server
/// profile so `DiagnosticsView` displays round-trip latency immediately and updates live
/// without writing any telemetry to disk.
public struct DiagnosticsHealthRecord: Equatable, Sendable {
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
public final class DiagnosticsHealthTracker: ObservableObject {
    public static let shared = DiagnosticsHealthTracker()

    @Published public private(set) var recordsByProfileID: [UUID: DiagnosticsHealthRecord] = [:]

    public init() {}

    public func record(for profileID: UUID?) -> DiagnosticsHealthRecord? {
        guard let profileID else { return nil }
        return recordsByProfileID[profileID]
    }

    public func recordSuccess(
        _ success: HealthProbeSuccess,
        for profileID: UUID,
        at now: Date = Date()
    ) {
        recordsByProfileID[profileID] = DiagnosticsHealthRecord(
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
        recordsByProfileID[profileID] = DiagnosticsHealthRecord(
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

/// On-device Diagnostics & Network Inspector sheet (`FreeDev` + `PaidRelease`, PA-359).
///
/// Security & privacy invariants:
/// - Strictly denied and dismissed while App Lock is active (`AppLockPolicy.allowsDiagnosticsPresentation`).
/// - Displays and copies ONLY sanitized operational metadata (origin-only URL, versions,
///   `NWPathMonitor` state & reconnect counter, `URLCache` / `AssetPrefetcher` / offline queue
///   & cache counts, build tier, notification auth, 8-hex-char APNs prefix + sync timestamp,
///   active Live Activity count, and native capability flags).
/// - Zero secrets, cookies, raw tokens, `Authorization` headers, terminal logs, transcripts,
///   or note content are ever displayed or copied.
public struct DiagnosticsView: View {
    @ObservedObject public var store: ServerStore
    @ObservedObject public var appLock: AppLockManager
    @ObservedObject private var networkObserver = NetworkPathObserver.shared
    @ObservedObject private var webCache = WebCacheManager.shared
    @ObservedObject private var sharedCoordinator = SharedContainerCoordinator.shared
    @ObservedObject private var offlineNotesStore = OfflineNotesStore.shared
    @ObservedObject private var pushManager = RemotePushManager.shared
    @ObservedObject private var healthTracker = DiagnosticsHealthTracker.shared

    public let onDismiss: () -> Void

    @State private var notificationAuth: DiagnosticsNotificationAuthStatus = .notDetermined
    @State private var urlCacheMemoryUsed: Int = 0
    @State private var urlCacheMemoryCapacity: Int = AssetCacheConfig.memoryCapacityBytes
    @State private var urlCacheDiskUsed: Int = 0
    @State private var urlCacheDiskCapacity: Int = AssetCacheConfig.diskCapacityBytes
    @State private var activeLiveActivities: Int = 0
    @State private var isProbingHealth = false
    @State private var copiedSummary = false
    @State private var showingDiscardConfirmation = false
    @State private var probeTask: Task<Void, Never>?

    private let healthClient = HealthProbeClient()

    public init(
        store: ServerStore,
        appLock: AppLockManager,
        onDismiss: @escaping () -> Void
    ) {
        self.store = store
        self.appLock = appLock
        self.onDismiss = onDismiss
    }

    private var activeProfile: ServerProfile? {
        store.activeProfile
    }

    private var isAllowed: Bool {
        AppLockPolicy.allowsDiagnosticsPresentation(isLocked: appLock.isLocked)
    }

    private var currentSnapshot: DiagnosticsSnapshot {
        let profile = activeProfile
        let healthRecord = healthTracker.record(for: profile?.id)
        let effectiveMode: ServerKind = {
            if let recordKind = healthRecord?.serverKind, recordKind != .unknown {
                return recordKind
            }
            return profile?.kind ?? .unknown
        }()
        let effectiveHealthStatus: DiagnosticsHealthStatus = {
            if isProbingHealth {
                return .checking
            }
            return healthRecord?.status ?? .notChecked
        }()
        let effectiveServerVersion = healthRecord?.serverVersion ?? profile?.lastVersion

        let connectivity = DiagnosticsConnectivitySnapshot(
            serverOrigin: profile?.urlString,
            serverMode: effectiveMode,
            lastHealthLatencyMs: healthRecord?.latencyMs,
            lastHealthCheckedAt: healthRecord?.checkedAt,
            lastHealthStatus: effectiveHealthStatus,
            serverVersion: effectiveServerVersion,
            appVersion: AppMetadata.displayVersion,
            networkState: DiagnosticsNetworkState.from(
                isOnline: networkObserver.isOnline,
                interfaceType: networkObserver.currentInterfaceType
            ),
            reconnectCount: networkObserver.reconnectCount
        )

        // Touch published counts so SwiftUI re-renders immediately when the queue updates,
        // then compute counts scoped strictly to the active profile matching Retry/Discard.
        _ = (
            sharedCoordinator.pendingCaptureCount,
            sharedCoordinator.failedCaptureCount,
            sharedCoordinator.otherServersCaptureCount
        )
        let scopedCaptures = sharedCoordinator.captureQueueCounts(for: profile?.id)

        let cache = DiagnosticsCacheSnapshot(
            urlCacheMemoryUsageBytes: urlCacheMemoryUsed,
            urlCacheMemoryCapacityBytes: urlCacheMemoryCapacity,
            urlCacheDiskUsageBytes: urlCacheDiskUsed,
            urlCacheDiskCapacityBytes: urlCacheDiskCapacity,
            urlCacheHitCount: webCache.urlCacheHitCount,
            assetPrefetchStatus: webCache.lastPrefetchStatus,
            pendingCaptureCount: scopedCaptures.activePending,
            failedCaptureCount: scopedCaptures.activeFailed,
            otherServersCaptureCount: scopedCaptures.otherServersTotal,
            offlineNotesEnabled: offlineNotesStore.isEnabled,
            offlineNotesCount: offlineNotesStore.stats.noteCount,
            offlineNotesBytes: offlineNotesStore.stats.totalBytes
        )

        let push = DiagnosticsPushSnapshot(
            buildTier: BuildTier.current,
            notificationAuthorization: notificationAuth,
            apnsState: pushManager.diagnosticsAPNsState,
            apnsRawOrPrefixedToken: pushManager.redactedTokenPrefix,
            apnsLastSyncedAt: pushManager.lastSyncedAt(for: profile),
            activeLiveActivityCount: activeLiveActivities
        )

        let capabilities = DiagnosticsCapabilitiesSnapshot(
            haptics: true,
            pencilKit: NativeInkSheetPresenter.isSupportedOnCurrentDevice,
            documentScanner: DocumentScannerPresenter.isSupportedOnCurrentDevice,
            liveTextScanner: LiveTextScannerPresenter.isSupportedOnCurrentDevice,
            quickLook: QuickLookPresenter.isSupportedOnCurrentDevice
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
        Group {
            if isAllowed {
                NavigationStack {
                    diagnosticsList
                        .listStyle(.insetGrouped)
                        .scrollContentBackground(.hidden)
                        .background(PocketTheme.elevated)
                        .navigationTitle("Diagnostics")
                        .navigationBarTitleDisplayMode(.inline)
                        .toolbar {
                            ToolbarItem(placement: .topBarLeading) {
                                Button {
                                    refreshAll(runHealthProbe: true)
                                } label: {
                                    if isProbingHealth {
                                        ProgressView()
                                            .controlSize(.small)
                                    } else {
                                        Image(systemName: "arrow.clockwise")
                                    }
                                }
                                .disabled(isProbingHealth || !isAllowed)
                                .accessibilityLabel("Refresh diagnostics")
                                .accessibilityIdentifier("diagnostics.refreshButton")
                            }
                            ToolbarItem(placement: .confirmationAction) {
                                Button("Done", action: onDismiss)
                                    .fontWeight(.semibold)
                                    .accessibilityIdentifier("diagnostics.doneButton")
                            }
                        }
                        .confirmationDialog(
                            "Discard Offline Captures?",
                            isPresented: $showingDiscardConfirmation,
                            titleVisibility: .visible
                        ) {
                            Button(
                                "Discard \(currentSnapshot.cache.totalQueuedCaptureCount) Capture\(currentSnapshot.cache.totalQueuedCaptureCount == 1 ? "" : "s")",
                                role: .destructive
                            ) {
                                guard isAllowed, let profileID = activeProfile?.id else { return }
                                sharedCoordinator.discardAllCaptures(for: profileID)
                                HapticsManager.shared.trigger(.warning, isLocked: appLock.isLocked)
                            }
                            Button("Cancel", role: .cancel) {}
                        } message: {
                            Text("Queued offline captures for the active server that have not been uploaded yet will be permanently deleted from this device.")
                        }
                }
            } else {
                Color.clear
            }
        }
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
        .onChange(of: appLock.isLocked) { _, newLocked in
            if newLocked {
                probeTask?.cancel()
                probeTask = nil
                showingDiscardConfirmation = false
                onDismiss()
            }
        }
    }

    private var diagnosticsList: some View {
        let snapshot = currentSnapshot
        return List {
            connectivitySection(snapshot.connectivity)
            cacheAndOfflineSection(snapshot.cache)
            pushAndCapabilitiesSection(push: snapshot.push, capabilities: snapshot.capabilities)
            copySummarySection(snapshot)
        }
        .accessibilityIdentifier("diagnostics.list")
    }

    // MARK: - Section 1: Connectivity & Server

    private func connectivitySection(_ conn: DiagnosticsConnectivitySnapshot) -> some View {
        Section {
            metricRow(
                label: "Server Origin",
                value: conn.serverOrigin ?? "None",
                monospaced: true,
                identifier: "diagnostics.serverOrigin"
            )
            metricRow(
                label: "Server Mode",
                value: conn.serverMode.displayName,
                identifier: "diagnostics.serverMode"
            )

            HStack {
                Text("/health Latency")
                    .foregroundStyle(PocketTheme.text)
                Spacer(minLength: 8)
                if isProbingHealth {
                    HStack(spacing: 6) {
                        ProgressView().controlSize(.small)
                        Text("Probing…")
                            .font(.subheadline)
                            .foregroundStyle(PocketTheme.textDim)
                    }
                } else if let ms = conn.lastHealthLatencyMs {
                    Text("\(ms) ms")
                        .font(.subheadline.monospacedDigit().weight(.medium))
                        .foregroundStyle(PocketTheme.ok)
                } else {
                    Text(conn.lastHealthStatus.displayLabel)
                        .font(.subheadline)
                        .foregroundStyle(healthStatusColor(conn.lastHealthStatus))
                }
            }
            .accessibilityIdentifier("diagnostics.healthLatency")

            metricRow(
                label: "Server Version",
                value: conn.serverVersion.map { "v\($0)" } ?? "Unknown",
                monospaced: true,
                identifier: "diagnostics.serverVersion"
            )
            metricRow(
                label: "App Version",
                value: "v\(conn.appVersion)",
                monospaced: true,
                identifier: "diagnostics.appVersion"
            )

            HStack {
                Text("Network Path")
                    .foregroundStyle(PocketTheme.text)
                Spacer(minLength: 8)
                HStack(spacing: 6) {
                    Circle()
                        .fill(networkStateColor(conn.networkState))
                        .frame(width: 8, height: 8)
                    Text(conn.networkState.rawValue)
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(networkStateColor(conn.networkState))
                }
            }
            .accessibilityIdentifier("diagnostics.networkState")

            metricRow(
                label: "Reconnect Counter",
                value: "\(conn.reconnectCount)",
                monospaced: true,
                identifier: "diagnostics.reconnectCount"
            )
        } header: {
            Text("Connectivity & Server")
        } footer: {
            Text("Displays origin only (no paths, query strings, or credentials). Reconnect counter tracks debounced Wi-Fi, Cellular, and VPN/Tailscale path transitions.")
        }
    }

    // MARK: - Section 2: Cache & Offline

    private func cacheAndOfflineSection(_ cache: DiagnosticsCacheSnapshot) -> some View {
        Section {
            metricRow(
                label: "URLCache Memory",
                value: "\(DiagnosticsSanitizer.formatByteCount(cache.urlCacheMemoryUsageBytes)) / \(DiagnosticsSanitizer.formatByteCount(cache.urlCacheMemoryCapacityBytes))",
                monospaced: true,
                identifier: "diagnostics.urlCacheMemory"
            )
            metricRow(
                label: "URLCache Disk",
                value: "\(DiagnosticsSanitizer.formatByteCount(cache.urlCacheDiskUsageBytes)) / \(DiagnosticsSanitizer.formatByteCount(cache.urlCacheDiskCapacityBytes))",
                monospaced: true,
                identifier: "diagnostics.urlCacheDisk"
            )
            metricRow(
                label: "Prefetch Cache Hits",
                value: "\(cache.urlCacheHitCount) (this launch)",
                monospaced: true,
                identifier: "diagnostics.urlCacheHits"
            )
            metricRow(
                label: "Asset Prefetcher",
                value: cache.assetPrefetchStatus.shortLabel,
                identifier: "diagnostics.assetPrefetchStatus"
            )

            VStack(alignment: .leading, spacing: 8) {
                HStack {
                    Text("Offline Capture Queue")
                        .foregroundStyle(PocketTheme.text)
                    Spacer(minLength: 8)
                    Text(
                        cache.failedCaptureCount > 0
                            ? "\(cache.pendingCaptureCount) pending · \(cache.failedCaptureCount) failed"
                            : "\(cache.pendingCaptureCount) pending"
                    )
                    .font(.subheadline.monospacedDigit())
                    .foregroundStyle(cache.totalQueuedCaptureCount > 0 ? PocketTheme.warn : PocketTheme.textDim)
                }
                .accessibilityIdentifier("diagnostics.pendingCaptures")

                if cache.otherServersCaptureCount > 0 {
                    Text(
                        "Other servers: \(cache.otherServersCaptureCount) queued (switch server to retry or discard)"
                    )
                    .font(.caption)
                    .foregroundStyle(PocketTheme.textDim)
                    .accessibilityIdentifier("diagnostics.otherServersCaptures")
                }

                HStack(spacing: 10) {
                    Button {
                        guard isAllowed else { return }
                        Task {
                            await sharedCoordinator.flushCaptureQueue(
                                for: activeProfile,
                                forceRetry: true
                            )
                        }
                    } label: {
                        HStack(spacing: 4) {
                            if sharedCoordinator.isFlushingCaptures {
                                ProgressView().controlSize(.mini)
                            } else {
                                Image(systemName: "arrow.clockwise")
                            }
                            Text("Retry Now")
                        }
                        .font(.caption.weight(.semibold))
                    }
                    .buttonStyle(.bordered)
                    .tint(PocketTheme.accent)
                    .disabled(
                        !isAllowed
                            || activeProfile == nil
                            || sharedCoordinator.isFlushingCaptures
                            || cache.totalQueuedCaptureCount == 0
                    )
                    .accessibilityIdentifier("diagnostics.retryCapturesButton")

                    Button(role: .destructive) {
                        guard isAllowed, activeProfile != nil, cache.totalQueuedCaptureCount > 0 else { return }
                        showingDiscardConfirmation = true
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "trash")
                            Text("Discard")
                        }
                        .font(.caption.weight(.semibold))
                    }
                    .buttonStyle(.bordered)
                    .tint(PocketTheme.danger)
                    .disabled(!isAllowed || activeProfile == nil || cache.totalQueuedCaptureCount == 0)
                    .accessibilityIdentifier("diagnostics.discardCapturesButton")

                    Spacer(minLength: 0)
                }
            }
            .padding(.vertical, 2)

            VStack(alignment: .leading, spacing: 8) {
                HStack {
                    Text("Offline Notes Cache")
                        .foregroundStyle(PocketTheme.text)
                    Spacer(minLength: 8)
                    Text(
                        cache.offlineNotesEnabled
                            ? "\(cache.offlineNotesCount) note\(cache.offlineNotesCount == 1 ? "" : "s") · \(DiagnosticsSanitizer.formatByteCount(cache.offlineNotesBytes))"
                            : "Disabled"
                    )
                    .font(.subheadline.monospacedDigit())
                    .foregroundStyle(PocketTheme.textDim)
                }
                .accessibilityIdentifier("diagnostics.offlineNotesStats")

                if cache.offlineNotesEnabled || cache.offlineNotesCount > 0 {
                    Button(role: .destructive) {
                        guard isAllowed else { return }
                        offlineNotesStore.clearCachedNotes(for: activeProfile)
                        HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "trash")
                            Text("Clear Cache")
                        }
                        .font(.caption.weight(.semibold))
                    }
                    .buttonStyle(.bordered)
                    .tint(PocketTheme.danger)
                    .disabled(!isAllowed || activeProfile == nil || cache.offlineNotesCount == 0)
                    .accessibilityIdentifier("diagnostics.clearOfflineNotesButton")
                }
            }
            .padding(.vertical, 2)
        } header: {
            Text("Cache & Offline")
        }
    }

    // MARK: - Section 3: Push & Capabilities

    private func pushAndCapabilitiesSection(
        push: DiagnosticsPushSnapshot,
        capabilities: DiagnosticsCapabilitiesSnapshot
    ) -> some View {
        Section {
            HStack {
                Text("Build Tier")
                    .foregroundStyle(PocketTheme.text)
                Spacer(minLength: 8)
                Text(push.buildTier.rawValue)
                    .font(.caption.weight(.semibold).monospaced())
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .background(
                        (push.buildTier.supportsPaidCapabilities ? PocketTheme.ok : PocketTheme.accent).opacity(0.14),
                        in: Capsule()
                    )
                    .foregroundStyle(push.buildTier.supportsPaidCapabilities ? PocketTheme.ok : PocketTheme.accent)
            }
            .accessibilityIdentifier("diagnostics.buildTier")

            metricRow(
                label: "Notifications",
                value: push.notificationAuthorization.rawValue,
                identifier: "diagnostics.notificationAuth"
            )
            metricRow(
                label: "APNs Registration",
                value: push.apnsState.displayLabel,
                identifier: "diagnostics.apnsState"
            )
            metricRow(
                label: "APNs Token Prefix",
                value: push.apnsTokenPrefix ?? "None",
                monospaced: true,
                identifier: "diagnostics.apnsTokenPrefix"
            )
            metricRow(
                label: "APNs Last Registered",
                value: push.apnsLastSyncedAt.map(DiagnosticsSanitizer.formatISO8601) ?? "Never",
                monospaced: true,
                identifier: "diagnostics.apnsLastSynced"
            )
            metricRow(
                label: "Active Live Activities",
                value: "\(push.activeLiveActivityCount)",
                monospaced: true,
                identifier: "diagnostics.liveActivityCount"
            )

            ForEach(capabilities.orderedEntries, id: \.name) { entry in
                HStack {
                    Text(entry.name)
                        .font(.subheadline.monospaced())
                        .foregroundStyle(PocketTheme.text)
                    Spacer()
                    Image(systemName: entry.enabled ? "checkmark.circle.fill" : "minus.circle")
                        .foregroundStyle(entry.enabled ? PocketTheme.ok : PocketTheme.textDim)
                    Text(entry.enabled ? "Enabled" : "Unavailable")
                        .font(.caption.weight(.medium))
                        .foregroundStyle(entry.enabled ? PocketTheme.ok : PocketTheme.textDim)
                }
                .accessibilityIdentifier("diagnostics.capability.\(entry.name)")
            }
        } header: {
            Text("Push & Capabilities")
        } footer: {
            Text("APNs shows only an 8-character hex prefix and last-synced timestamp — never the full device token.")
        }
    }

    // MARK: - Section 4: Copy Sanitized Summary

    private func copySummarySection(_ snapshot: DiagnosticsSnapshot) -> some View {
        Section {
            Button {
                copySanitizedSummary(snapshot)
            } label: {
                HStack {
                    Label(
                        copiedSummary ? "Sanitized Summary Copied" : "Copy Sanitized Summary",
                        systemImage: copiedSummary ? "checkmark.circle.fill" : "doc.on.doc"
                    )
                    .font(.body.weight(.semibold))
                    .foregroundStyle(copiedSummary ? PocketTheme.ok : PocketTheme.accent)
                    Spacer()
                }
            }
            .disabled(!isAllowed)
            .accessibilityIdentifier("diagnostics.copySummaryButton")
        } footer: {
            Text("Copies a strictly redacted plain-text report safe for bug triage. Guaranteed zero tokens, cookies, credentials, terminal logs, transcripts, or note content.")
        }
    }

    // MARK: - Helpers & Refresh

    private func metricRow(
        label: String,
        value: String,
        monospaced: Bool = false,
        identifier: String
    ) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Text(label)
                .foregroundStyle(PocketTheme.text)
            Spacer(minLength: 8)
            Text(value)
                .font(monospaced ? .caption.monospaced() : .subheadline)
                .foregroundStyle(PocketTheme.textDim)
                .multilineTextAlignment(.trailing)
                .lineLimit(2)
        }
        .accessibilityIdentifier(identifier)
    }

    private func networkStateColor(_ state: DiagnosticsNetworkState) -> Color {
        switch state {
        case .wifi, .wired, .vpnTailscale:
            return PocketTheme.ok
        case .cellular, .other:
            return PocketTheme.accent
        case .offline:
            return PocketTheme.danger
        }
    }

    private func healthStatusColor(_ status: DiagnosticsHealthStatus) -> Color {
        switch status {
        case .healthy:
            return PocketTheme.ok
        case .failed:
            return PocketTheme.danger
        case .notChecked, .checking:
            return PocketTheme.textDim
        }
    }

    private func copySanitizedSummary(_ snapshot: DiagnosticsSnapshot) {
        guard isAllowed else { return }
        let report = snapshot.formattedSanitizedReport()
        UIPasteboard.general.string = report
        HapticsManager.shared.trigger(.success, isLocked: appLock.isLocked)
        copiedSummary = true
        Task {
            try? await Task.sleep(nanoseconds: 2_000_000_000)
            copiedSummary = false
        }
    }

    private func refreshAll(runHealthProbe: Bool) {
        guard isAllowed else { return }
        WebCacheManager.shared.configureSharedCache()
        let sharedCache = URLCache.shared
        urlCacheMemoryUsed = sharedCache.currentMemoryUsage
        urlCacheMemoryCapacity = sharedCache.memoryCapacity
        urlCacheDiskUsed = sharedCache.currentDiskUsage
        urlCacheDiskCapacity = sharedCache.diskCapacity
        activeLiveActivities = LiveActivityManager.shared.activeActivityCount
        sharedCoordinator.refreshPendingCounts(forActiveProfileID: activeProfile?.id)
        offlineNotesStore.refresh(for: activeProfile)

        Task { @MainActor in
            let settings = await UNUserNotificationCenter.current().notificationSettings()
            notificationAuth = Self.mapNotificationAuth(settings.authorizationStatus)
        }

        guard runHealthProbe, let profile = activeProfile else { return }
        probeTask?.cancel()
        isProbingHealth = true
        let targetProfile = profile
        let client = healthClient
        probeTask = Task { @MainActor in
            let result = await client.probe(rawURLString: targetProfile.urlString)
            guard !Task.isCancelled else { return }
            isProbingHealth = false
            guard isAllowed else { return }
            switch result {
            case .success(let success):
                healthTracker.recordSuccess(success, for: targetProfile.id)
                store.updateProbeMetadata(
                    id: targetProfile.id,
                    kind: success.kind,
                    version: success.version
                )
            case .failure(let failure):
                healthTracker.recordFailure(
                    failure,
                    for: targetProfile.id,
                    fallbackKind: targetProfile.kind,
                    fallbackVersion: targetProfile.lastVersion
                )
            }
        }
    }

    private static func mapNotificationAuth(_ status: UNAuthorizationStatus) -> DiagnosticsNotificationAuthStatus {
        switch status {
        case .notDetermined:
            return .notDetermined
        case .denied:
            return .denied
        case .authorized:
            return .authorized
        case .provisional:
            return .provisional
        case .ephemeral:
            return .ephemeral
        @unknown default:
            return .unknown
        }
    }
}
#endif
