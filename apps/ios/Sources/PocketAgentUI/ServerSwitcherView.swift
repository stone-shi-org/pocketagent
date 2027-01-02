#if canImport(UIKit)
import PocketAgentCore
import SwiftUI
import UIKit

/// Native switcher sheet offering Reload, Copy Current URL, server CRUD/reorder,
/// and optional Face ID / Touch ID App Lock configuration.
public struct ServerSwitcherView: View {
    @ObservedObject public var store: ServerStore
    @ObservedObject public var appLock: AppLockManager
    @ObservedObject private var sharedCoordinator = SharedContainerCoordinator.shared
    @ObservedObject private var spotlightManager = SpotlightIndexManager.shared
    @ObservedObject private var offlineNotesStore = OfflineNotesStore.shared
    @ObservedObject private var keepAwake = KeepAwakeManager.shared
    @ObservedObject private var spokenCues = SpokenCueService.shared
    @ObservedObject private var handoffManager = HandoffManager.shared
    @ObservedObject private var meetingRecorder = LongFormAudioRecorder.shared
    @ObservedObject private var summaryManager = OnDeviceSummaryManager.shared
    #if PAID_RELEASE
    @ObservedObject private var iCloudSync = ICloudProfileSyncManager.shared
    #endif
    public let windowProfile: ServerProfile?
    public let currentURL: URL?
    public let onReload: () -> Void
    public let onAddServer: () -> Void
    public let onEditServer: (ServerProfile) -> Void
    public let onDismiss: () -> Void
    public let onOpenCommandPalette: (() -> Void)?
    public let onOpenOfflineReader: (() -> Void)?
    public let onOpenDiagnostics: (() -> Void)?
    public let onOpenMeetingRecorder: (() -> Void)?
    public let onOpenOpsConsole: (() -> Void)?
    public let onOpenFleetAdmin: (() -> Void)?
    public let onOpenDeviceApproval: (() -> Void)?
    public let onShareRouteQR: ((RouteHandoffQRPayload, String, HostColorBadgeInfo?) -> Void)?
    public let fastPathRouter: FastPathRouter?

    @State private var copiedURL = false
    @State private var isClearingWebCache = false
    @State private var webCacheCleared = false
    @State private var editMode: EditMode = .inactive
    @State private var confirmDiscardDetachedCaptures = false
    @State private var confirmDiscardDetachedStudyUpdates = false

    public init(
        store: ServerStore,
        appLock: AppLockManager,
        windowProfile: ServerProfile? = nil,
        currentURL: URL?,
        onReload: @escaping () -> Void,
        onAddServer: @escaping () -> Void,
        onEditServer: @escaping (ServerProfile) -> Void,
        onDismiss: @escaping () -> Void,
        onOpenCommandPalette: (() -> Void)? = nil,
        onOpenOfflineReader: (() -> Void)? = nil,
        onOpenDiagnostics: (() -> Void)? = nil,
        onOpenMeetingRecorder: (() -> Void)? = nil,
        onOpenOpsConsole: (() -> Void)? = nil,
        onOpenFleetAdmin: (() -> Void)? = nil,
        onOpenDeviceApproval: (() -> Void)? = nil,
        onShareRouteQR: ((RouteHandoffQRPayload, String, HostColorBadgeInfo?) -> Void)? = nil,
        fastPathRouter: FastPathRouter? = nil
    ) {
        self.store = store
        self.appLock = appLock
        self.windowProfile = windowProfile
        self.currentURL = currentURL
        self.onReload = onReload
        self.onAddServer = onAddServer
        self.onEditServer = onEditServer
        self.onDismiss = onDismiss
        self.onOpenCommandPalette = onOpenCommandPalette
        self.onOpenOfflineReader = onOpenOfflineReader
        self.onOpenDiagnostics = onOpenDiagnostics
        self.onOpenMeetingRecorder = onOpenMeetingRecorder
        self.onOpenOpsConsole = onOpenOpsConsole
        self.onOpenFleetAdmin = onOpenFleetAdmin
        self.onOpenDeviceApproval = onOpenDeviceApproval
        self.onShareRouteQR = onShareRouteQR
        self.fastPathRouter = fastPathRouter
    }

    /// Profile currently displayed by the hosting window (pinned iPad window server, or
    /// the globally active server when unpinned) so Offline Captures counts and actions
    /// always scope to the exact same profile.
    private var scopedProfile: ServerProfile? {
        windowProfile ?? store.activeProfile
    }

    private var urlToCopy: String? {
        currentURL?.absoluteString ?? scopedProfile?.urlString
    }

    public var body: some View {
        NavigationStack {
            List {
                if store.activeProfile != nil {
                    Section("Current Page") {
                        if let onOpenCommandPalette {
                            Button {
                                onDismiss()
                                onOpenCommandPalette()
                            } label: {
                                HStack {
                                    Label("Command Palette", systemImage: "magnifyingglass")
                                        .foregroundStyle(PocketTheme.text)
                                    Spacer()
                                    Text("⌘K")
                                        .font(.caption.monospaced())
                                        .foregroundStyle(PocketTheme.textDim)
                                }
                            }
                            .disabled(appLock.isLocked)
                            .accessibilityIdentifier("switcher.commandPaletteButton")
                        }

                        Button {
                            onReload()
                            onDismiss()
                        } label: {
                            Label("Reload", systemImage: "arrow.clockwise")
                                .foregroundStyle(PocketTheme.text)
                        }
                        .accessibilityIdentifier("switcher.reloadButton")

                        Button {
                            copyCurrentURL()
                        } label: {
                            HStack {
                                Label(
                                    copiedURL ? "URL Copied" : "Copy Current URL",
                                    systemImage: copiedURL ? "checkmark" : "doc.on.doc"
                                )
                                .foregroundStyle(copiedURL ? PocketTheme.ok : PocketTheme.text)
                                Spacer()
                            }
                        }
                        .disabled(urlToCopy == nil)
                        .accessibilityIdentifier("switcher.copyURLButton")

                        if let onShareRouteQR,
                           let active = scopedProfile,
                           case .success(let qrPayload) = RouteHandoffQRBuilder.build(
                               fromCurrentURL: currentURL,
                               profile: active
                           ) {
                            Button {
                                guard AppLockPolicy.allowsRouteHandoffQR(isLocked: appLock.isLocked) else { return }
                                let badge = HostColorTagResolver.resolveBadge(for: active)
                                onShareRouteQR(qrPayload, active.name, badge)
                            } label: {
                                HStack {
                                    Label("Share View as QR", systemImage: "qrcode")
                                        .foregroundStyle(PocketTheme.text)
                                    Spacer()
                                    Image(systemName: "chevron.right")
                                        .font(.caption.weight(.semibold))
                                        .foregroundStyle(PocketTheme.textDim)
                                }
                            }
                            .disabled(!AppLockPolicy.allowsRouteHandoffQR(isLocked: appLock.isLocked))
                            .accessibilityIdentifier("switcher.shareRouteQRButton")
                        }

                        Button {
                            clearWebCache()
                        } label: {
                            HStack {
                                Label(
                                    webCacheCleared ? "Web Cache Cleared" : "Clear Web Cache",
                                    systemImage: webCacheCleared ? "checkmark" : "trash"
                                )
                                .foregroundStyle(webCacheCleared ? PocketTheme.ok : PocketTheme.text)
                                Spacer()
                                if isClearingWebCache {
                                    ProgressView()
                                        .controlSize(.small)
                                }
                            }
                        }
                        .disabled(appLock.isLocked || isClearingWebCache)
                        .accessibilityIdentifier("switcher.clearWebCacheButton")

                        if let onOpenMeetingRecorder {
                            let pendingMeetings = meetingRecorder.pendingUploadCount(forProfileID: scopedProfile?.id)
                                + meetingRecorder.detachedSessions().count
                            Button {
                                guard AppLockPolicy.allowsMeetingRecorderPresentation(isLocked: appLock.isLocked) else {
                                    return
                                }
                                onOpenMeetingRecorder()
                            } label: {
                                HStack {
                                    Label(
                                        "Meeting Recorder",
                                        systemImage: meetingRecorder.isRecording ? "record.circle.fill" : "mic.badge.plus"
                                    )
                                    .foregroundStyle(meetingRecorder.isRecording ? PocketTheme.danger : PocketTheme.text)
                                    Spacer()
                                    if meetingRecorder.isRecording {
                                        Text(meetingRecorder.formattedElapsedTotal)
                                            .font(.caption.monospacedDigit().weight(.semibold))
                                            .foregroundStyle(PocketTheme.danger)
                                    } else if pendingMeetings > 0 {
                                        Text("\(pendingMeetings) pending")
                                            .font(.caption.weight(.medium))
                                            .foregroundStyle(PocketTheme.accent)
                                    }
                                    Image(systemName: "chevron.right")
                                        .font(.caption.weight(.semibold))
                                        .foregroundStyle(PocketTheme.textDim)
                                }
                            }
                            .disabled(!AppLockPolicy.allowsMeetingRecorderPresentation(isLocked: appLock.isLocked))
                            .accessibilityIdentifier("switcher.meetingRecorderButton")
                        }

                        if let onOpenOpsConsole {
                            Button {
                                guard AppLockPolicy.allowsOpsConsolePresentation(isLocked: appLock.isLocked) else {
                                    return
                                }
                                onOpenOpsConsole()
                            } label: {
                                HStack {
                                    Label("Cron, Webhooks & CI", systemImage: "clock.badge.checkmark")
                                        .foregroundStyle(PocketTheme.text)
                                    Spacer()
                                    Image(systemName: "chevron.right")
                                        .font(.caption.weight(.semibold))
                                        .foregroundStyle(PocketTheme.textDim)
                                }
                            }
                            .disabled(!AppLockPolicy.allowsOpsConsolePresentation(isLocked: appLock.isLocked))
                            .accessibilityIdentifier("switcher.opsConsoleButton")
                        }

                        if let onOpenFleetAdmin {
                            Button {
                                guard AppLockPolicy.allowsFleetAdminPresentation(isLocked: appLock.isLocked) else {
                                    return
                                }
                                onOpenFleetAdmin()
                            } label: {
                                HStack {
                                    Label("Fleet Admin Console", systemImage: "server.rack")
                                        .foregroundStyle(PocketTheme.text)
                                    Spacer()
                                    Image(systemName: "chevron.right")
                                        .font(.caption.weight(.semibold))
                                        .foregroundStyle(PocketTheme.textDim)
                                }
                            }
                            .disabled(!AppLockPolicy.allowsFleetAdminPresentation(isLocked: appLock.isLocked))
                            .accessibilityIdentifier("switcher.fleetAdminButton")
                        }

                        if let onOpenDeviceApproval {
                            Button {
                                guard AppLockPolicy.allowsDeviceApprovalPresentation(isLocked: appLock.isLocked) else {
                                    return
                                }
                                onOpenDeviceApproval()
                            } label: {
                                HStack {
                                    Label("Approve Device (PA-224)", systemImage: "person.badge.key")
                                        .foregroundStyle(PocketTheme.text)
                                    Spacer()
                                    Image(systemName: "chevron.right")
                                        .font(.caption.weight(.semibold))
                                        .foregroundStyle(PocketTheme.textDim)
                                }
                            }
                            .disabled(!AppLockPolicy.allowsDeviceApprovalPresentation(isLocked: appLock.isLocked))
                            .accessibilityIdentifier("switcher.approveDeviceButton")
                        }

                        if let onOpenDiagnostics {
                            Button {
                                guard AppLockPolicy.allowsDiagnosticsPresentation(isLocked: appLock.isLocked) else {
                                    return
                                }
                                onOpenDiagnostics()
                            } label: {
                                HStack {
                                    Label("Diagnostics", systemImage: "waveform.path.ecg")
                                        .foregroundStyle(PocketTheme.text)
                                    Spacer()
                                    Image(systemName: "chevron.right")
                                        .font(.caption.weight(.semibold))
                                        .foregroundStyle(PocketTheme.textDim)
                                }
                            }
                            .disabled(!AppLockPolicy.allowsDiagnosticsPresentation(isLocked: appLock.isLocked))
                            .accessibilityIdentifier("switcher.diagnosticsButton")
                        }

                        if let urlToCopy {
                            Text(urlToCopy)
                                .font(.caption.monospaced())
                                .foregroundStyle(PocketTheme.textDim)
                                .lineLimit(2)
                                .textSelection(.enabled)
                        }
                    }
                }

                Section {
                    ForEach(store.profiles) { profile in
                        serverRow(profile)
                    }
                    .onMove { source, destination in
                        store.move(fromOffsets: source, toOffset: destination)
                    }
                    .onDelete { offsets in
                        let previousActiveID = store.activeProfileID
                        var removedProfiles: [ServerProfile] = []
                        for index in offsets where store.profiles.indices.contains(index) {
                            removedProfiles.append(store.profiles[index])
                        }
                        store.delete(atOffsets: offsets)
                        let remaining = store.profiles
                        for removed in removedProfiles {
                            ServerProfileLifecycleCleanup.shared.handleServerDeleted(
                                removed,
                                remainingProfiles: remaining,
                                wasActive: removed.id == previousActiveID
                            )
                            ICloudProfileSyncManager.shared.recordProfileDeleted(id: removed.id)
                        }
                        if store.activeProfile == nil {
                            onDismiss()
                        }
                    }

                    Button {
                        onAddServer()
                    } label: {
                        Label("Add Server", systemImage: "plus.circle.fill")
                            .foregroundStyle(PocketTheme.accent)
                            .font(.body.weight(.medium))
                    }
                    .accessibilityIdentifier("switcher.addServerButton")
                } header: {
                    Text("Servers")
                }

                let _ = (
                    sharedCoordinator.pendingCaptureCount,
                    sharedCoordinator.failedCaptureCount,
                    sharedCoordinator.otherServersCaptureCount,
                    sharedCoordinator.detachedCaptureCount
                )
                let captureCounts = sharedCoordinator.captureQueueCounts(for: scopedProfile?.id)
                if captureCounts.activeTotal > 0 || captureCounts.otherServersTotal > 0 || captureCounts.detachedCount > 0 {
                    Section("Offline Captures") {
                        if captureCounts.activeTotal > 0 {
                            HStack {
                                Label(
                                    captureCounts.activePending > 0
                                        ? "\(captureCounts.activePending) queued capture\(captureCounts.activePending == 1 ? "" : "s")"
                                        : "\(captureCounts.activeFailed) failed capture\(captureCounts.activeFailed == 1 ? "" : "s")",
                                    systemImage: captureCounts.activeFailed > 0 && captureCounts.activePending == 0
                                        ? "exclamationmark.triangle"
                                        : "tray.and.arrow.up"
                                )
                                .foregroundStyle(PocketTheme.text)
                                Spacer()
                                if sharedCoordinator.isFlushingCaptures {
                                    ProgressView()
                                } else {
                                    Button("Sync Now") {
                                        let targetProfile = scopedProfile
                                        Task {
                                            await sharedCoordinator.flushCaptureQueue(
                                                for: targetProfile,
                                                forceRetry: true
                                            )
                                        }
                                    }
                                    .font(.subheadline.weight(.medium))
                                    .foregroundStyle(PocketTheme.accent)
                                    .disabled(scopedProfile == nil)
                                    .accessibilityIdentifier("switcher.syncCapturesButton")
                                }
                            }

                            if let status = sharedCoordinator.lastFlushMessage {
                                Text(status)
                                    .font(.caption)
                                    .foregroundStyle(PocketTheme.textDim)
                            }

                            if captureCounts.activeFailed > 0 {
                                Button(role: .destructive) {
                                    sharedCoordinator.discardFailedCaptures(for: scopedProfile?.id)
                                } label: {
                                    Label("Discard Failed", systemImage: "trash")
                                }
                                .accessibilityIdentifier("switcher.discardFailedCapturesButton")
                            }
                        }

                        if captureCounts.otherServersTotal > 0 {
                            Text(
                                "\(captureCounts.otherServersTotal) queued capture\(captureCounts.otherServersTotal == 1 ? "" : "s") on other servers (switch server to sync)."
                            )
                            .font(.caption)
                            .foregroundStyle(PocketTheme.textDim)
                            .accessibilityIdentifier("switcher.otherServersCapturesNote")
                        }

                        if captureCounts.detachedCount > 0 {
                            let detachedOrigin = sharedCoordinator.detachedCaptureItems.first?.serverLabel
                                ?? sharedCoordinator.detachedCaptureItems.first?.originSerialized
                                ?? "a previous server"
                            VStack(alignment: .leading, spacing: 6) {
                                Text(
                                    "\(captureCounts.detachedCount) unsent capture\(captureCounts.detachedCount == 1 ? "" : "s") belong to \(detachedOrigin) (server removed or URL changed; never sent to a different server)."
                                )
                                .font(.caption)
                                .foregroundStyle(PocketTheme.textDim)
                                Button(role: .destructive) {
                                    confirmDiscardDetachedCaptures = true
                                } label: {
                                    Label("Discard Previous Server Captures", systemImage: "trash")
                                }
                                .disabled(appLock.isLocked)
                                .accessibilityIdentifier("switcher.discardDetachedCapturesButton")
                            }
                        }
                    }
                }

                if let fastPathRouter {
                    ServerSwitcherFastPathSection(
                        router: fastPathRouter,
                        isLocked: appLock.isLocked,
                        onReturnToNativeHome: {
                            fastPathRouter.returnToNativeHome()
                            onDismiss()
                        }
                    )
                }

                Section {
                    Toggle(isOn: Binding(
                        get: { spokenCues.isEnabled },
                        set: { newValue in
                            spokenCues.setEnabled(newValue)
                        }
                    )) {
                        Label("Announce Status on Headphones", systemImage: "airpodspro")
                            .foregroundStyle(PocketTheme.text)
                    }
                    .tint(PocketTheme.accent)
                    .disabled(appLock.isLocked)
                    .accessibilityIdentifier("switcher.spokenCuesToggle")

                    if spokenCues.isEnabled {
                        Toggle(isOn: Binding(
                            get: { spokenCues.allowWhileLocked },
                            set: { newValue in
                                spokenCues.setAllowWhileLocked(newValue)
                            }
                        )) {
                            Label("Allow Cues While App Locked", systemImage: "lock.open")
                                .foregroundStyle(PocketTheme.text)
                        }
                        .tint(PocketTheme.accent)
                        .disabled(appLock.isLocked)
                        .accessibilityIdentifier("switcher.spokenCuesLockedToggle")
                    }
                } header: {
                    Text("Voice & Headphones")
                } footer: {
                    Text("Off by default. Speaks strictly generic status cues (\"Agent finished\", \"Approval needed\", \"Build failed\", \"Build passed\") with optional host label only when wired or Bluetooth headphones are connected and no voice session is active. Never reads prompts, commands, diffs, file paths, or note text.")
                }

                Section {
                    Toggle(isOn: Binding(
                        get: { keepAwake.isUserToggleEnabled },
                        set: { newValue in
                            keepAwake.setUserToggle(newValue)
                        }
                    )) {
                        Label("Keep Screen Awake", systemImage: "sun.max")
                            .foregroundStyle(PocketTheme.text)
                    }
                    .tint(PocketTheme.accent)
                    .disabled(appLock.isLocked || !keepAwake.canEnable)
                    .accessibilityIdentifier("switcher.keepAwakeToggle")
                } header: {
                    Text("Display")
                } footer: {
                    Text("Prevents auto-lock while monitoring a live session. Resets automatically when locked, backgrounded, or disconnected.")
                }

                Section {
                    Toggle(isOn: Binding(
                        get: { offlineNotesStore.isEnabled },
                        set: { newValue in
                            offlineNotesStore.setEnabled(
                                newValue,
                                activeProfile: store.activeProfile,
                                isLocked: appLock.isLocked
                            )
                        }
                    )) {
                        Label("Cache Recent Notes Offline", systemImage: "book.closed")
                            .foregroundStyle(PocketTheme.text)
                    }
                    .tint(PocketTheme.accent)
                    .disabled(appLock.isLocked)
                    .accessibilityIdentifier("switcher.offlineNotesToggle")

                    if offlineNotesStore.isEnabled {
                        if let onOpenOfflineReader {
                            Button {
                                onOpenOfflineReader()
                            } label: {
                                HStack {
                                    Label("Open Offline Reader", systemImage: "text.book.closed")
                                        .foregroundStyle(PocketTheme.accent)
                                    Spacer()
                                    if offlineNotesStore.stats.noteCount > 0 {
                                        Text("\(offlineNotesStore.stats.noteCount) cached")
                                            .font(.caption)
                                            .foregroundStyle(PocketTheme.textDim)
                                    }
                                }
                            }
                            .disabled(appLock.isLocked || store.activeProfile == nil)
                            .accessibilityIdentifier("switcher.openOfflineReaderButton")
                        }

                        if offlineNotesStore.pendingMasteryCount > 0 || offlineNotesStore.conflictMasteryCount > 0 {
                            HStack {
                                Label(
                                    offlineNotesStore.conflictMasteryCount > 0
                                        ? "\(offlineNotesStore.conflictMasteryCount) mastery conflict\(offlineNotesStore.conflictMasteryCount == 1 ? "" : "s")"
                                        : "\(offlineNotesStore.pendingMasteryCount) study update\(offlineNotesStore.pendingMasteryCount == 1 ? "" : "s") queued",
                                    systemImage: offlineNotesStore.conflictMasteryCount > 0
                                        ? "exclamationmark.triangle"
                                        : "arrow.triangle.2.circlepath"
                                )
                                .foregroundStyle(PocketTheme.text)
                                Spacer()
                                if offlineNotesStore.isFlushingStudySync {
                                    ProgressView().controlSize(.small)
                                } else {
                                    Button("Sync") {
                                        Task {
                                            await offlineNotesStore.flushStudySyncQueue(
                                                for: store.activeProfile,
                                                isLocked: appLock.isLocked
                                            )
                                        }
                                    }
                                    .font(.subheadline.weight(.medium))
                                    .foregroundStyle(PocketTheme.accent)
                                    .disabled(appLock.isLocked || store.activeProfile == nil)
                                    .accessibilityIdentifier("switcher.syncStudyUpdatesButton")
                                }
                            }
                        }

                        if offlineNotesStore.stats.noteCount > 0 {
                            Button(role: .destructive) {
                                offlineNotesStore.clearCachedNotes(for: store.activeProfile)
                            } label: {
                                Label("Clear Cached Notes", systemImage: "trash")
                            }
                            .disabled(appLock.isLocked)
                            .accessibilityIdentifier("switcher.clearOfflineNotesButton")
                        }
                    }

                    if !offlineNotesStore.detachedStudyUpdates.isEmpty {
                        let count = offlineNotesStore.detachedStudyUpdates.count
                        let oldServer = offlineNotesStore.detachedStudyUpdates.first?.serverLabel
                            ?? offlineNotesStore.detachedStudyUpdates.first?.originSerialized
                            ?? "a previous server"
                        VStack(alignment: .leading, spacing: 6) {
                            Text(
                                "\(count) unsent study update\(count == 1 ? "" : "s") belong to \(oldServer) (server removed or URL changed; never sent to a different server)."
                            )
                            .font(.caption)
                            .foregroundStyle(PocketTheme.textDim)
                            Button(role: .destructive) {
                                confirmDiscardDetachedStudyUpdates = true
                            } label: {
                                Label("Discard Previous Server Study Updates", systemImage: "trash")
                            }
                            .disabled(appLock.isLocked)
                            .accessibilityIdentifier("switcher.discardDetachedStudyUpdatesButton")
                        }
                    }
                } header: {
                    Text("Offline Reader")
                } footer: {
                    Text("Off by default. Stores up to 50 recently opened Markdown notes and Knowledge Studio lesson metadata (max 10 MB per server) on this device with iOS Data Protection, excluded from iCloud backups — never terminal logs, chat transcripts, or secrets. Turning this off, signing out, or deleting a server wipes cached notes immediately.")
                }

                Section {
                    Toggle(isOn: Binding(
                        get: { handoffManager.isEnabled },
                        set: { newValue in
                            handoffManager.setEnabled(newValue)
                        }
                    )) {
                        Label("Share Active Route via Handoff", systemImage: "laptopcomputer.and.iphone")
                            .foregroundStyle(PocketTheme.text)
                    }
                    .tint(PocketTheme.accent)
                    .disabled(appLock.isLocked)
                    .accessibilityIdentifier("switcher.handoffToggle")
                } header: {
                    Text("Apple Handoff Continuity")
                } footer: {
                    Text("Off by default. Publishes only the active same-origin PocketAgent route URL and a generic title so you can resume on your iPad or Mac Dock — never tokens, cookies, prompts, or terminal content. Invalidates immediately when locked, logged out, or disconnected.")
                }

                Section {
                    Toggle(isOn: Binding(
                        get: { spotlightManager.isEnabled },
                        set: { newValue in
                            spotlightManager.setEnabled(
                                newValue,
                                profiles: store.profiles,
                                isLocked: appLock.isLocked
                            )
                        }
                    )) {
                        Label("Index Titles in Spotlight", systemImage: "magnifyingglass")
                            .foregroundStyle(PocketTheme.text)
                    }
                    .tint(PocketTheme.accent)
                    .disabled(appLock.isLocked || !SpotlightIndexManager.isSupportedOnCurrentDevice)
                    .accessibilityIdentifier("switcher.spotlightToggle")
                } header: {
                    Text("Spotlight Search")
                } footer: {
                    Text("On-device only (never synced to iCloud). Indexes only saved server names, recent note titles, and project/workspace names — never note bodies, transcripts, prompts, or secrets. Turning this off wipes all indexed items immediately.")
                }

                if summaryManager.shouldShowSettingsToggle {
                    Section {
                        Toggle(isOn: Binding(
                            get: { summaryManager.isEnabled },
                            set: { newValue in
                                summaryManager.setEnabled(newValue, isLocked: appLock.isLocked)
                            }
                        )) {
                            Label("On-Device Summaries (Apple Intelligence)", systemImage: "sparkles")
                                .foregroundStyle(PocketTheme.text)
                        }
                        .tint(PocketTheme.accent)
                        .disabled(appLock.isLocked)
                        .accessibilityIdentifier("switcher.onDeviceSummariesToggle")
                    } header: {
                        Text("Apple Intelligence")
                    } footer: {
                        Text("Off by default. Runs strictly on-device on iOS 26 / macOS 26 to summarize long terminal error logs, multi-file Git diffs, and offline captured voice notes in memory only. Zero cloud transfer, denied while App Lock is active, and never auto-sends or runs actions.")
                    }
                }

                #if PAID_RELEASE
                Section {
                    Toggle(isOn: Binding(
                        get: { iCloudSync.isEnabled },
                        set: { newValue in
                            iCloudSync.setEnabled(newValue, isLocked: appLock.isLocked)
                        }
                    )) {
                        Label("Sync Server List & Macros via iCloud", systemImage: "icloud")
                            .foregroundStyle(PocketTheme.text)
                    }
                    .tint(PocketTheme.accent)
                    .disabled(appLock.isLocked)
                    .accessibilityIdentifier("switcher.iCloudSyncToggle")

                    if iCloudSync.isEnabled {
                        HStack {
                            Label(
                                iCloudSync.isSyncing ? "Syncing…" : "Sync Now",
                                systemImage: "arrow.triangle.2.circlepath.icloud"
                            )
                            .foregroundStyle(PocketTheme.accent)
                            Spacer()
                            if iCloudSync.isSyncing {
                                ProgressView().controlSize(.small)
                            } else if let syncedAt = iCloudSync.lastSyncedAt {
                                Text(syncedAt, style: .relative)
                                    .font(.caption)
                                    .foregroundStyle(PocketTheme.textDim)
                            }
                        }
                        .contentShape(Rectangle())
                        .onTapGesture {
                            guard !appLock.isLocked, !iCloudSync.isSyncing else { return }
                            iCloudSync.syncNow(isLocked: appLock.isLocked)
                        }
                        .accessibilityIdentifier("switcher.iCloudSyncNowButton")

                        if let error = iCloudSync.lastErrorMessage {
                            Text(error)
                                .font(.caption)
                                .foregroundStyle(PocketTheme.danger)
                        }
                        if let warning = iCloudSync.lastWarningMessage {
                            Text(warning)
                                .font(.caption)
                                .foregroundStyle(PocketTheme.warn)
                        }
                    }
                } header: {
                    Text("iCloud Sync")
                } footer: {
                    Text("Off by default. Syncs strictly non-secret saved server URLs, display labels, and custom terminal command macros across your Apple devices via iCloud Key-Value Storage. Cookies, session IDs, tokens, APNs tokens, mTLS client certificates, Spotlight indexes, notes, transcripts, and offline captures NEVER leave this device.")
                }
                #endif

                Section {
                    Toggle(isOn: Binding(
                        get: { appLock.isEnabled },
                        set: { newValue in
                            Task {
                                _ = await appLock.setEnabled(newValue)
                            }
                        }
                    )) {
                        Label("Require \(appLock.biometryDisplayName)", systemImage: appLock.biometrySystemImage)
                            .foregroundStyle(PocketTheme.text)
                    }
                    .tint(PocketTheme.accent)
                    .disabled(appLock.isAuthenticating || appLock.isLocked || !appLock.isDeviceAuthenticationAvailable)
                    .accessibilityIdentifier("switcher.appLockToggle")

                    if let error = appLock.lastErrorMessage {
                        Text(error)
                            .font(.caption)
                            .foregroundStyle(PocketTheme.danger)
                    } else if !appLock.isDeviceAuthenticationAvailable {
                        Text("Set up a passcode, Face ID, or Touch ID in iOS Settings to enable or disable App Lock.")
                            .font(.caption)
                            .foregroundStyle(PocketTheme.textDim)
                    }
                } header: {
                    Text("Security")
                } footer: {
                    Text("PocketAgent iOS v\(AppMetadata.displayVersion) · Bundle com.shifamily.pocketagent")
                        .padding(.top, 4)
                        .accessibilityIdentifier("switcher.appVersionFooter")
                }
            }
            .listStyle(.insetGrouped)
            .scrollContentBackground(.hidden)
            .background(PocketTheme.elevated)
            .environment(\.editMode, $editMode)
            .navigationTitle("PocketAgent")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    if !store.profiles.isEmpty {
                        Button(editMode.isEditing ? "Done Editing" : "Edit") {
                            withAnimation {
                                editMode = editMode.isEditing ? .inactive : .active
                            }
                        }
                        .accessibilityIdentifier("switcher.editButton")
                    }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done", action: onDismiss)
                        .fontWeight(.semibold)
                        .accessibilityIdentifier("switcher.doneButton")
                }
            }
            .confirmationDialog(
                "Discard \(sharedCoordinator.detachedCaptureCount) previous-server capture\(sharedCoordinator.detachedCaptureCount == 1 ? "" : "s")?",
                isPresented: $confirmDiscardDetachedCaptures,
                titleVisibility: .visible
            ) {
                Button("Discard Captures", role: .destructive) {
                    sharedCoordinator.discardDetachedCaptures()
                }
                Button("Cancel", role: .cancel) {}
            } message: {
                let count = sharedCoordinator.detachedCaptureCount
                let oldServer = sharedCoordinator.detachedCaptureItems.first?.serverLabel
                    ?? sharedCoordinator.detachedCaptureItems.first?.originSerialized
                    ?? "a previous server"
                Text("Permanently deletes \(count) unsent capture\(count == 1 ? "" : "s") and any staged attachments belonging to \(oldServer). This cannot be undone.")
            }
            .confirmationDialog(
                "Discard \(offlineNotesStore.detachedStudyUpdates.count) previous-server study update\(offlineNotesStore.detachedStudyUpdates.count == 1 ? "" : "s")?",
                isPresented: $confirmDiscardDetachedStudyUpdates,
                titleVisibility: .visible
            ) {
                Button("Discard Study Updates", role: .destructive) {
                    offlineNotesStore.discardDetachedStudyUpdates()
                }
                Button("Cancel", role: .cancel) {}
            } message: {
                let count = offlineNotesStore.detachedStudyUpdates.count
                let oldServer = offlineNotesStore.detachedStudyUpdates.first?.serverLabel
                    ?? offlineNotesStore.detachedStudyUpdates.first?.originSerialized
                    ?? "a previous server"
                Text("Permanently deletes \(count) unsent study update\(count == 1 ? "" : "s") belonging to \(oldServer). This cannot be undone.")
            }
            .onChange(of: appLock.isLocked) { _, locked in
                if locked {
                    confirmDiscardDetachedCaptures = false
                    confirmDiscardDetachedStudyUpdates = false
                }
            }
        }
    }

    private func serverRow(_ profile: ServerProfile) -> some View {
        let isActive = profile.id == store.activeProfileID
        return HStack(spacing: 12) {
            Button {
                store.select(id: profile.id)
                onDismiss()
            } label: {
                HStack(spacing: 12) {
                    Image(systemName: isActive ? "checkmark.circle.fill" : "circle")
                        .foregroundStyle(isActive ? PocketTheme.accent : PocketTheme.borderStrong)
                        .font(.title3)

                    VStack(alignment: .leading, spacing: 3) {
                        HStack(spacing: 6) {
                            Text(profile.name)
                                .font(.body.weight(isActive ? .semibold : .regular))
                                .foregroundStyle(PocketTheme.text)
                                .lineLimit(1)

                            if let colorTag = profile.colorTag {
                                HostColorBadgePill(
                                    tag: colorTag,
                                    label: colorTag.displayName,
                                    compact: true
                                )
                            }

                            if profile.kind != .unknown {
                                Text(profile.kind == .hub ? "Hub" : "Server")
                                    .font(.caption2.weight(.semibold))
                                    .padding(.horizontal, 6)
                                    .padding(.vertical, 2)
                                    .background(PocketTheme.elevated, in: Capsule())
                                    .foregroundStyle(PocketTheme.textDim)
                            }

                            if ClientIdentityStore.shared.metadata(forProfileID: profile.id) != nil {
                                Image(systemName: "lock.shield.fill")
                                    .font(.caption2)
                                    .foregroundStyle(PocketTheme.ok)
                                    .accessibilityLabel("mTLS client certificate configured")
                            }
                        }
                        HStack(spacing: 6) {
                            Text(profile.urlString)
                                .font(.caption.monospaced())
                                .foregroundStyle(PocketTheme.textDim)
                                .lineLimit(1)
                            if let version = profile.lastVersion {
                                Text("· v\(version)")
                                    .font(.caption2.monospaced())
                                    .foregroundStyle(PocketTheme.textDim)
                            }
                        }
                    }
                    Spacer()
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("switcher.serverRow.\(profile.name)")

            if !editMode.isEditing {
                Button {
                    onEditServer(profile)
                } label: {
                    Image(systemName: "pencil")
                        .font(.subheadline)
                        .foregroundStyle(PocketTheme.textDim)
                        .padding(6)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Edit \(profile.name)")
                .accessibilityIdentifier("switcher.editServer.\(profile.name)")
            }
        }
        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
            Button(role: .destructive) {
                let wasActive = profile.id == store.activeProfileID
                store.delete(id: profile.id)
                let remaining = store.profiles
                ServerProfileLifecycleCleanup.shared.handleServerDeleted(
                    profile,
                    remainingProfiles: remaining,
                    wasActive: wasActive
                )
                ICloudProfileSyncManager.shared.recordProfileDeleted(id: profile.id)
                if store.activeProfile == nil {
                    onDismiss()
                }
            } label: {
                Label("Delete", systemImage: "trash")
            }

            Button {
                onEditServer(profile)
            } label: {
                Label("Edit", systemImage: "pencil")
            }
            .tint(PocketTheme.accent)
        }
    }

    private func copyCurrentURL() {
        guard let urlToCopy else { return }
        UIPasteboard.general.string = urlToCopy
        copiedURL = true
        Task {
            try? await Task.sleep(nanoseconds: 1_800_000_000)
            copiedURL = false
        }
    }

    private func clearWebCache() {
        guard !appLock.isLocked, !isClearingWebCache else { return }
        isClearingWebCache = true
        Task {
            await WebCacheManager.shared.clearAllWebCache()
            isClearingWebCache = false
            webCacheCleared = true
            try? await Task.sleep(nanoseconds: 1_800_000_000)
            webCacheCleared = false
        }
    }
}

private struct ServerSwitcherFastPathSection: View {
    @ObservedObject var router: FastPathRouter
    let isLocked: Bool
    let onReturnToNativeHome: () -> Void
    @State private var wordCompletionEnabled: Bool = NativeWordCompletionPreference.isEnabled()

    var body: some View {
        Section {
            Toggle(isOn: Binding(
                get: { router.isFastPathEnabled },
                set: { newValue in
                    router.setFastPathEnabled(newValue)
                }
            )) {
                Label("Native Fast-Path Home & Chat", systemImage: "bolt.horizontal.circle")
                    .foregroundStyle(PocketTheme.text)
            }
            .tint(PocketTheme.accent)
            .disabled(isLocked)
            .accessibilityIdentifier("switcher.fastPathToggle")

            Toggle(isOn: Binding(
                get: { router.isNativeTerminalEnabled },
                set: { newValue in
                    router.setNativeTerminalEnabled(newValue)
                }
            )) {
                Label("Native PTY Terminal", systemImage: "terminal")
                    .foregroundStyle(PocketTheme.text)
            }
            .tint(PocketTheme.accent)
            .disabled(isLocked)
            .accessibilityIdentifier("switcher.nativeTerminalToggle")

            Toggle(isOn: Binding(
                get: { wordCompletionEnabled },
                set: { newValue in
                    wordCompletionEnabled = newValue
                    NativeWordCompletionPreference.setEnabled(newValue)
                }
            )) {
                Label("English Word Completion", systemImage: "text.cursor")
                    .foregroundStyle(PocketTheme.text)
            }
            .tint(PocketTheme.accent)
            .disabled(isLocked)
            .accessibilityIdentifier("switcher.wordCompletionToggle")

            if router.canReturnToNativeHome {
                Button {
                    onReturnToNativeHome()
                } label: {
                    Label("Return to Native Home", systemImage: "rectangle.grid.1x2")
                        .foregroundStyle(PocketTheme.accent)
                        .font(.body.weight(.medium))
                }
                .disabled(isLocked)
                .accessibilityIdentifier("switcher.returnToNativeHomeButton")
            }
        } header: {
            Text("Native Fast-Path")
        } footer: {
            Text(
                UIDevice.current.userInterfaceIdiom == .pad
                    ? "On by default on iPad (opt-in on iPhone). Launches directly into the native SwiftUI layout, 120 Hz streaming Chat, and native CoreText PTY Terminal while pre-warming Full Web silently in the background (always one tap away). Chat transcripts and terminal buffers stay strictly in memory and wipe immediately on dismiss, lock, logout, or server switch."
                    : "Opt-in on iPhone (on by default on iPad). Launches directly into a pure SwiftUI Home/Fleet browser, 120 Hz streaming Chat, and native CoreText PTY Terminal (with 1-tap WebView xterm.js fallback) while pre-warming the full WebView silently in the background. Chat transcripts and terminal buffers stay strictly in memory and wipe immediately on dismiss, lock, logout, or server switch."
            )
        }
    }
}
#endif
