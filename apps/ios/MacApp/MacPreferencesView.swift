#if os(macOS)
import PocketAgentCore
import SwiftUI

/// Native macOS `Settings` window (`⌘,`) for Launch at Login (`SMAppService.mainApp`),
/// opt-in global Carbon shortcuts (`⌥Space`, `⌥⌘K`), server management, and cache controls.
public struct MacPreferencesView: View {
    @ObservedObject var appState: MacAppState

    public init(appState: MacAppState) {
        self.appState = appState
    }

    public var body: some View {
        ZStack {
            TabView {
                MacGeneralPreferencesTab(appState: appState)
                    .tabItem {
                        Label("General", systemImage: "gearshape")
                    }

                MacShortcutsPreferencesTab(appState: appState)
                    .tabItem {
                        Label("Shortcuts", systemImage: "keyboard")
                    }

                MacIntegrationsPreferencesTab(appState: appState)
                    .tabItem {
                        Label("Integrations", systemImage: "puzzlepiece.extension")
                    }

                MacServersPreferencesTab(appState: appState)
                    .tabItem {
                        Label("Servers", systemImage: "server.rack")
                    }

                MacFleetAdminView(appState: appState)
                    .tabItem {
                        Label("Fleet Admin", systemImage: "wrench.and.screwdriver")
                    }
            }
            .opacity(appState.isLocked ? 0 : 1)
            .allowsHitTesting(!appState.isLocked)
            .accessibilityHidden(appState.isLocked)

            if appState.isLocked {
                MacLockScreenView(appLock: appState.appLock, compact: true)
            }
        }
        .frame(width: 620, height: 520)
        .padding(12)
    }
}

private struct MacGeneralPreferencesTab: View {
    @ObservedObject var appState: MacAppState
    @ObservedObject private var loginItem: MacLoginItemManager
    @ObservedObject private var appLock: MacAppLockManager
    @ObservedObject private var keepAwake: MacKeepAwakeManager
    @ObservedObject private var offlineNotes: MacOfflineNotesStore
    @ObservedObject private var spokenCues: MacSpokenCueService
    @ObservedObject private var audioCoordinator: MacAudioCoordinator
    @State private var cacheNotice: String?
    @State private var showDiagnostics = false
    @State private var wordCompletionEnabled = NativeWordCompletionPreference.isEnabled()

    init(appState: MacAppState) {
        self.appState = appState
        self._loginItem = ObservedObject(wrappedValue: appState.loginItemManager)
        self._appLock = ObservedObject(wrappedValue: appState.appLock)
        self._keepAwake = ObservedObject(wrappedValue: appState.keepAwakeManager)
        self._offlineNotes = ObservedObject(wrappedValue: appState.offlineNotesStore)
        self._spokenCues = ObservedObject(wrappedValue: appState.spokenCues)
        self._audioCoordinator = ObservedObject(wrappedValue: appState.audioCoordinator)
    }

    var body: some View {
        Form {
            Section("Security (App Lock)") {
                Toggle(
                    "Require \(appLock.biometryDisplayName) or Account Password",
                    isOn: Binding(
                        get: { appLock.isEnabled },
                        set: { requested in
                            Task { @MainActor in
                                _ = await appLock.setEnabled(requested)
                            }
                        }
                    )
                )
                .disabled(appLock.isAuthenticating || appLock.isLocked || !appLock.isDeviceAuthenticationAvailable)

                if appLock.isEnabled {
                    Picker(
                        "Lock After Inactivity",
                        selection: Binding(
                            get: { appLock.idleTimeout },
                            set: { appLock.setIdleTimeout($0) }
                        )
                    ) {
                        ForEach(MacAppLockIdleTimeout.allCases) { timeout in
                            Text(timeout.displayName).tag(timeout)
                        }
                    }

                    Toggle(
                        "Lock When Display Sleeps",
                        isOn: Binding(
                            get: { appLock.lockOnDisplaySleep },
                            set: { appLock.setLockOnDisplaySleep($0) }
                        )
                    )

                    HStack {
                        Button("Lock Now") {
                            appLock.lockIfEnabled()
                        }
                        .controlSize(.small)
                        Spacer()
                    }
                }

                if let err = appLock.lastErrorMessage, !err.isEmpty {
                    Text(err)
                        .font(.caption)
                        .foregroundStyle(.red)
                } else {
                    Text("Hides all windows, menu-bar status, and panels while locked, and immediately wipes memory-only stores.")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }

            Section("Native Fast-Path") {
                Toggle(
                    "Native Fast-Path Home & Chat",
                    isOn: Binding(
                        get: { appState.fastPathRouter.isFastPathEnabled },
                        set: { appState.setFastPathEnabled($0) }
                    )
                )
                .disabled(appState.isLocked)
                .accessibilityIdentifier("preferences.fastPathToggle")

                Text("Opens a native macOS sidebar and streaming chat on launch while silently pre-warming the full web view in the background for instant handoff. Home lists, transcripts, queues, and drafts remain strictly in memory and wipe immediately on App Lock, logout, server switch, or deletion. Defaults to Off.")
                    .font(.caption)
                    .foregroundStyle(.secondary)

                Toggle(
                    "Native PTY Terminal (120 Hz CoreText)",
                    isOn: Binding(
                        get: { appState.fastPathRouter.isNativeTerminalEnabled },
                        set: { appState.setNativeTerminalEnabled($0) }
                    )
                )
                .disabled(appState.isLocked || !appState.fastPathRouter.isFastPathEnabled)
                .accessibilityIdentifier("preferences.nativeTerminalToggle")

                Text("Defaults to On when Native Fast-Path is enabled. Renders interactive shells directly with CoreText instead of xterm.js, with a 1-click Web fallback in the terminal toolbar. Terminal buffers stay strictly memory-only and wipe on dismiss, lock, logout, server switch, or deletion.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }

            Section("Terminal") {
                Toggle(
                    "Use Option (⌥) as Meta Key",
                    isOn: Binding(
                        get: { appState.terminalOptionAsMeta },
                        set: { appState.setTerminalOptionAsMeta($0) }
                    )
                )
                .disabled(appState.isLocked)
                .accessibilityIdentifier("preferences.terminalOptionAsMetaToggle")

                Text("When enabled, Option+key sends ESC-prefixed Meta sequences (e.g. ⌥B, ⌥F, ⌥D) instead of macOS accented characters. Also toggleable directly from the terminal toolbar and context menu.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }

            Section("Startup & Power") {
                Toggle(
                    "Launch PocketAgent at Login",
                    isOn: Binding(
                        get: { loginItem.isEnabled },
                        set: { loginItem.setEnabled($0) }
                    )
                )
                if loginItem.requiresApproval {
                    Text("Approval required in System Settings → General → Login Items.")
                        .font(.caption)
                        .foregroundStyle(.orange)
                }
                if let err = loginItem.lastError {
                    Text(err)
                        .font(.caption)
                        .foregroundStyle(.red)
                }

                Toggle(
                    "Keep Display Awake",
                    isOn: Binding(
                        get: { keepAwake.isUserToggleEnabled },
                        set: { keepAwake.setUserToggle($0) }
                    )
                )
                .disabled(!keepAwake.canEnable)
                Text(
                    keepAwake.isAssertionActive
                        ? "Active (\(keepAwake.activeLeaseCount) lease\(keepAwake.activeLeaseCount == 1 ? "" : "s")). Released automatically on lock, logout, or offline."
                        : "Inactive. Released automatically on lock, logout, or offline."
                )
                .font(.caption)
                .foregroundStyle(.secondary)
            }

            Section("Prompt Autocomplete") {
                Toggle(
                    "English Word Completion",
                    isOn: Binding(
                        get: { wordCompletionEnabled },
                        set: { newValue in
                            wordCompletionEnabled = newValue
                            NativeWordCompletionPreference.setEnabled(newValue)
                        }
                    )
                )
                .disabled(appState.isLocked)
                .accessibilityIdentifier("preferences.wordCompletionToggle")
                Text("Finishes plain English words locally from the bundled dictionary when no prompt history, project vocabulary, or n-gram match applies.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }

            Section("Voice & Headphones") {
                Toggle(
                    "Announce Status on Headphones",
                    isOn: Binding(
                        get: { spokenCues.isEnabled },
                        set: { spokenCues.setEnabled($0) }
                    )
                )
                .disabled(appState.isLocked)
                .accessibilityIdentifier("preferences.spokenCuesToggle")

                if spokenCues.isEnabled {
                    Toggle(
                        "Allow Announcements While App Locked",
                        isOn: Binding(
                            get: { spokenCues.allowWhileLocked },
                            set: { spokenCues.setAllowWhileLocked($0) }
                        )
                    )
                    .disabled(appState.isLocked)
                    .accessibilityIdentifier("preferences.spokenCuesLockedToggle")
                }

                HStack(spacing: 8) {
                    Image(systemName: audioCoordinator.hasHeadphoneOutput ? "headphones" : "speaker.wave.2")
                        .foregroundStyle(audioCoordinator.hasHeadphoneOutput ? .green : .secondary)
                    Text(audioCoordinator.outputRouteSummary)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    Spacer()
                    if spokenCues.isEnabled {
                        Button("Test Cue") {
                            _ = spokenCues.speakTestCue(isLocked: appState.isLocked)
                        }
                        .controlSize(.small)
                        .disabled(
                            appState.isLocked
                                || !audioCoordinator.hasHeadphoneOutput
                                || audioCoordinator.isAudioActive
                        )
                        .accessibilityIdentifier("preferences.spokenCuesTestButton")
                    }
                }

                Text("Off by default. Speaks strictly generic status cues (\"Agent finished\", \"Approval needed\", \"Build failed\", \"Build passed\") with an optional sanitized host label only when wired or Bluetooth headphones are connected and no voice or recording lease is active. Never reads prompts, commands, diffs, file paths, secrets, or note text.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }

            Section("Offline Notes & Knowledge Studio") {
                Toggle(
                    "Cache Recent Notes Offline",
                    isOn: Binding(
                        get: { offlineNotes.isEnabled },
                        set: { enabled in
                            appState.setOfflineNotesEnabled(enabled)
                            cacheNotice = enabled
                                ? "Offline note caching enabled for recently opened Markdown notes."
                                : "Offline note caching disabled — all cached notes and queued mastery edits wiped from disk."
                        }
                    )
                )
                .disabled(appState.isLocked)
                .accessibilityIdentifier("preferences.offlineNotesToggle")

                Text("Stores up to 50 recently opened Markdown notes (10 MiB LRU per server) in app-private storage with 0600 POSIX permissions and Time Machine / iCloud backup exclusion. Never stores terminal logs, chat transcripts, or secrets. Wiped immediately when turned off, logged out, or server deleted. Defaults to Off.")
                    .font(.caption)
                    .foregroundStyle(.secondary)

                if offlineNotes.isEnabled && !appState.isLocked {
                    HStack(spacing: 8) {
                        Text(MacOfflineCachePolicy.formatUsageSummary(stats: offlineNotes.stats))
                            .font(.caption.monospacedDigit())
                            .foregroundStyle(.secondary)
                        Spacer()
                        Button("Open Offline Reader…") {
                            appState.openOfflineReaderInWindow()
                        }
                        .controlSize(.small)
                        .disabled(appState.serverStore.activeProfile == nil)
                        .accessibilityIdentifier("preferences.openOfflineReaderButton")

                        Button("Clear Cached Notes", role: .destructive) {
                            offlineNotes.clearCachedNotes(for: appState.serverStore.activeProfile)
                            cacheNotice = "Cleared cached offline notes for the active server."
                        }
                        .controlSize(.small)
                        .disabled(offlineNotes.stats.noteCount == 0)
                        .accessibilityIdentifier("preferences.clearOfflineNotesButton")
                    }

                    if offlineNotes.pendingMasteryCount > 0 || offlineNotes.conflictMasteryCount > 0 {
                        HStack(spacing: 8) {
                            Text(
                                offlineNotes.conflictMasteryCount > 0
                                    ? "\(offlineNotes.conflictMasteryCount) mastery conflict(s) pending review"
                                    : "\(offlineNotes.pendingMasteryCount) queued mastery update(s)"
                            )
                            .font(.caption)
                            .foregroundStyle(offlineNotes.conflictMasteryCount > 0 ? .orange : .secondary)
                            Spacer()
                            if offlineNotes.pendingMasteryCount > 0 {
                                Button("Sync Mastery Queue") {
                                    Task { @MainActor in
                                        await offlineNotes.flushStudySyncQueue(
                                            for: appState.serverStore.activeProfile,
                                            isLocked: appState.isLocked
                                        )
                                    }
                                }
                                .controlSize(.small)
                                .disabled(offlineNotes.isFlushingStudySync)
                            }
                        }
                    }
                }
            }

            Section("Cache, Offline Queue & Diagnostics") {
                HStack {
                    Button("Clear Web Cache") {
                        Task { @MainActor in
                            await appState.clearWebCachePreservingCookies()
                            cacheNotice = "Cleared cached web assets (login cookies preserved)."
                        }
                    }
                    if appState.pendingCaptureCount > 0 {
                        Button("Sync \(appState.pendingCaptureCount) Queued Captures") {
                            Task { @MainActor in
                                await appState.flushOfflineCaptures()
                            }
                        }
                    }
                    Button("Diagnostics…") {
                        showDiagnostics = true
                    }
                    .disabled(appState.isLocked)
                }
                if let cacheNotice {
                    Text(cacheNotice)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }

            Section("Companion Info") {
                LabeledContent("Version") {
                    Text("v\(AppMetadata.displayVersion)")
                        .font(.caption.monospaced())
                        .foregroundStyle(.secondary)
                        .textSelection(.enabled)
                }
                Text("PocketAgentMac is a standalone native companion app and does not overlap with helpers/macos-desktop (the headless MCP stdio desktop-control helper).")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
        }
        .formStyle(.grouped)
        .onAppear {
            loginItem.refreshStatus()
            appLock.refreshAvailability()
            offlineNotes.refresh(for: appState.serverStore.activeProfile)
        }
        .sheet(isPresented: $showDiagnostics) {
            MacDiagnosticsView(appState: appState) {
                showDiagnostics = false
            }
        }
        .onChange(of: appState.isLocked) { _, locked in
            if locked { showDiagnostics = false }
        }
    }
}

private struct MacShortcutsPreferencesTab: View {
    @ObservedObject var appState: MacAppState
    @State private var quickCaptureInput = ""
    @State private var commandPaletteInput = ""
    @State private var statusMessage: String?

    var body: some View {
        Form {
            Section {
                Toggle(
                    "Enable Global Shortcuts",
                    isOn: Binding(
                        get: { appState.hotkeyConfiguration.isEnabled },
                        set: { enabled in
                            _ = appState.updateHotkeyEnabled(enabled)
                            statusMessage = enabled ? "Global shortcuts registered." : "Global shortcuts disabled."
                        }
                    )
                )
                Text("Registered via Carbon RegisterEventHotKey — requires zero Accessibility permissions.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }

            Section("Bindings") {
                HStack {
                    Text("Quick Capture")
                        .frame(width: 130, alignment: .leading)
                    TextField("⌥Space", text: $quickCaptureInput)
                        .textFieldStyle(.roundedBorder)
                    Button("Apply") {
                        if appState.updateHotkeyShortcut(rawInput: quickCaptureInput, for: .quickCapture) {
                            quickCaptureInput = appState.hotkeyConfiguration.quickCapture.displayString
                            statusMessage = "Updated Quick Capture shortcut to \(quickCaptureInput)."
                        }
                    }
                }

                HStack {
                    Text("Command Palette")
                        .frame(width: 130, alignment: .leading)
                    TextField("⌥⌘K", text: $commandPaletteInput)
                        .textFieldStyle(.roundedBorder)
                    Button("Apply") {
                        if appState.updateHotkeyShortcut(rawInput: commandPaletteInput, for: .commandPalette) {
                            commandPaletteInput = appState.hotkeyConfiguration.commandPalette.displayString
                            statusMessage = "Updated Command Palette shortcut to \(commandPaletteInput)."
                        }
                    }
                }

                HStack {
                    Text("Examples: ⌥Space, ⌥⌘K, Ctrl+Shift+P. Reserved macOS system shortcuts (⌘Space, ⌘Tab, ⌘Q) are blocked.")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    Spacer()
                    Button("Reset Defaults") {
                        appState.resetHotkeysToDefaults()
                        syncInputs()
                        statusMessage = "Restored default shortcuts (⌥Space, ⌥⌘K)."
                    }
                }
            }

            if let err = appState.hotkeyErrorMessage {
                Text(err)
                    .font(.caption)
                    .foregroundStyle(.red)
            } else if let statusMessage {
                Text(statusMessage)
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
        }
        .formStyle(.grouped)
        .onAppear {
            syncInputs()
        }
    }

    private func syncInputs() {
        quickCaptureInput = appState.hotkeyConfiguration.quickCapture.displayString
        commandPaletteInput = appState.hotkeyConfiguration.commandPalette.displayString
    }
}

private struct MacServersPreferencesTab: View {
    @ObservedObject var appState: MacAppState
    @State private var newURL = ""
    @State private var newName = ""
    @State private var errorMessage: String?
    @State private var editingProfile: ServerProfile?

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            List {
                ForEach(appState.serverStore.profiles) { profile in
                    HStack {
                        VStack(alignment: .leading, spacing: 2) {
                            HStack(spacing: 6) {
                                Text(profile.name)
                                    .font(.body.weight(.medium))
                                if let tag = profile.colorTag {
                                    MacHostColorBadgePill(tag: tag, label: tag.displayName, compact: true)
                                }
                                if ClientIdentityStore.shared.metadata(forProfileID: profile.id) != nil {
                                    Label("mTLS", systemImage: "key.fill")
                                        .font(.caption2)
                                        .foregroundStyle(.green)
                                }
                            }
                            Text("\(profile.urlString) · \(profile.kind.displayName)")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                        Spacer()
                        Button("Edit…") {
                            editingProfile = profile
                        }
                        .controlSize(.small)
                        if profile.id == appState.serverStore.activeProfileID {
                            Text("Active")
                                .font(.caption)
                                .foregroundStyle(Color.accentColor)
                        } else {
                            Button("Use") {
                                appState.selectServer(id: profile.id)
                            }
                            .controlSize(.small)
                        }
                        Button(role: .destructive) {
                            appState.deleteServer(id: profile.id)
                        } label: {
                            Image(systemName: "trash")
                        }
                        .buttonStyle(.borderless)
                    }
                }
            }

            HStack(spacing: 8) {
                TextField("https://hub.example.com", text: $newURL)
                    .textFieldStyle(.roundedBorder)
                TextField("Display name", text: $newName)
                    .textFieldStyle(.roundedBorder)
                    .frame(width: 130)
                Button("Add") {
                    errorMessage = nil
                    do {
                        _ = try appState.serverStore.add(name: newName, urlString: newURL, select: true)
                        newURL = ""
                        newName = ""
                        Task { @MainActor in
                            await appState.refreshAll()
                        }
                    } catch {
                        errorMessage = error.localizedDescription
                    }
                }
                .disabled(newURL.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }

            if let errorMessage {
                Text(errorMessage)
                    .font(.caption)
                    .foregroundStyle(.red)
            }
        }
        .padding(8)
        .sheet(item: $editingProfile) { profile in
            MacServerEditSheet(appState: appState, profile: profile) {
                editingProfile = nil
            }
        }
        .onChange(of: appState.isLocked) { _, locked in
            if locked { editingProfile = nil }
        }
    }
}

private struct MacIntegrationsPreferencesTab: View {
    @ObservedObject var appState: MacAppState
    @ObservedObject private var spotlight: MacSpotlightIndexManager
    @ObservedObject private var handoff: HandoffManager
    @ObservedObject private var floatingMonitor: MacFloatingMiniMonitorController
    @ObservedObject private var summaryManager: MacOnDeviceSummaryManager
    @ObservedObject private var iCloudSync: MacICloudProfileSyncManager
    @ObservedObject private var remotePush: MacRemotePushManager
    @State private var statusNotice: String?
    @State private var isRefreshingEntities = false

    init(appState: MacAppState) {
        self.appState = appState
        self._spotlight = ObservedObject(wrappedValue: appState.spotlightManager)
        self._handoff = ObservedObject(wrappedValue: appState.handoffManager)
        self._floatingMonitor = ObservedObject(wrappedValue: appState.floatingMonitor)
        self._summaryManager = ObservedObject(wrappedValue: appState.summaryManager)
        self._iCloudSync = ObservedObject(wrappedValue: appState.iCloudSyncManager)
        self._remotePush = ObservedObject(wrappedValue: appState.remotePushManager)
    }

    private var entityCountsText: String {
        guard let activeID = appState.serverStore.activeProfileID,
              let snapshot = appState.entityCacheStore.load(forProfileID: activeID) else {
            return "No cached Shortcuts pickers yet"
        }
        return "\(snapshot.hosts.count) host\(snapshot.hosts.count == 1 ? "" : "s") · \(snapshot.bots.count) agent\(snapshot.bots.count == 1 ? "" : "s") · \(snapshot.vaults.count) vault\(snapshot.vaults.count == 1 ? "" : "s")"
    }

    var body: some View {
        Form {
            #if PAID_RELEASE
            Section("iCloud Sync (PaidRelease)") {
                Toggle(
                    "Sync Server List & Macros via iCloud",
                    isOn: Binding(
                        get: { iCloudSync.isEnabled },
                        set: { enabled in
                            appState.setICloudSyncEnabled(enabled)
                            statusNotice = enabled
                                ? "iCloud KVS sync enabled for non-secret server profiles and terminal macros."
                                : "iCloud KVS sync disabled."
                        }
                    )
                )
                .disabled(appState.isLocked)
                .accessibilityIdentifier("preferences.iCloudSyncToggle")

                if iCloudSync.isEnabled {
                    HStack(spacing: 8) {
                        if iCloudSync.isSyncing {
                            ProgressView().controlSize(.small)
                            Text("Syncing…")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        } else if let syncedAt = iCloudSync.lastSyncedAt {
                            Text("Last synced ")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                            + Text(syncedAt, style: .relative)
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        } else {
                            Text("Ready to sync")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                        Spacer()
                        Button("Sync Now") {
                            iCloudSync.syncNow(isLocked: appState.isLocked)
                        }
                        .controlSize(.small)
                        .disabled(appState.isLocked || iCloudSync.isSyncing)
                        .accessibilityIdentifier("preferences.iCloudSyncNowButton")
                    }

                    if let err = iCloudSync.lastErrorMessage, !err.isEmpty {
                        Text(err)
                            .font(.caption)
                            .foregroundStyle(.red)
                    }
                    if let warning = iCloudSync.lastWarningMessage, !warning.isEmpty {
                        Text(warning)
                            .font(.caption)
                            .foregroundStyle(.orange)
                    }
                }

                Text("Off by default. Syncs strictly non-secret saved server URLs, display labels, host colors, and custom terminal command macros via iCloud Key-Value Storage (com.shifamily.pocketagent) with last-writer-wins and 30-day tombstone pruning. Cookies, session IDs, tokens, APNs tokens, mTLS client certificates, Spotlight indexes, notes, transcripts, and offline captures NEVER leave this Mac.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }

            Section("Native Push Notifications (APNs · PaidRelease)") {
                HStack(spacing: 8) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(remotePush.diagnosticsAPNsState.displayLabel)
                            .font(.subheadline.weight(.medium))
                        if let prefix = remotePush.redactedTokenPrefix {
                            Text("Device token prefix: \(prefix)")
                                .font(.caption.monospaced())
                                .foregroundStyle(.secondary)
                        }
                    }
                    Spacer()
                    Button("Sync Registration") {
                        guard !appState.isLocked, appState.isAuthenticated else { return }
                        remotePush.requestAuthorizationAndRegister()
                        remotePush.syncRegistration(for: appState.serverStore.activeProfile, force: true)
                        statusNotice = "Requested macOS APNs push registration refresh."
                    }
                    .controlSize(.small)
                    .disabled(appState.isLocked || !appState.isAuthenticated || appState.serverStore.activeProfile == nil)
                    .accessibilityIdentifier("preferences.apnsSyncButton")
                }

                Text("Registers this Mac with your active PocketAgent server/Hub over POST /api/push/native/register. Alerts carry only fixed generic titles/bodies and opaque routing metadata — never commands, diffs, prompts, or file paths. Approval Allow/Deny actions require an explicit click while unlocked (failing closed under App Lock and never auto-approving) and automatically unregister on logout, server switch, or server delete.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            #endif

            Section("On-Device CoreSpotlight Search") {
                Toggle(
                    "Index Titles in On-Device Spotlight",
                    isOn: Binding(
                        get: { spotlight.isEnabled },
                        set: { enabled in
                            appState.setSpotlightEnabled(enabled)
                            statusNotice = enabled
                                ? "CoreSpotlight enabled for non-sensitive titles only."
                                : "CoreSpotlight disabled — all indexed domains wiped."
                        }
                    )
                )
                .disabled(appState.isLocked || !MacSpotlightIndexManager.isSupportedOnCurrentDevice)
                .accessibilityIdentifier("preferences.spotlightToggle")

                HStack {
                    Text(
                        spotlight.isEnabled
                            ? "Active (\(spotlight.indexedDomainCount) server domain\(spotlight.indexedDomainCount == 1 ? "" : "s"))"
                            : "Off"
                    )
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    Spacer()
                    Button("Wipe Spotlight Index", role: .destructive) {
                        appState.wipeSpotlightIndex()
                        statusNotice = "Wiped all PocketAgent entries from Spotlight."
                    }
                    .controlSize(.small)
                    .disabled(appState.isLocked)
                    .accessibilityIdentifier("preferences.spotlightWipeButton")
                }

                Text("Off by default. Indexes strictly non-sensitive titles and opaque SHA-256 hash routes under com.shifamily.pocketagent.server.<serverId> — never note bodies, transcripts, prompts, terminal output, or secrets. Defers while App Lock is active and wipes immediately on logout, server deletion, or turning off.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }

            Section("Handoff (Continuity)") {
                Toggle(
                    "Enable Handoff Between iPhone, iPad & Mac",
                    isOn: Binding(
                        get: { handoff.isEnabled },
                        set: { enabled in
                            appState.setHandoffEnabled(enabled)
                            statusNotice = enabled
                                ? "Handoff Continuity enabled."
                                : "Handoff disabled and current activity invalidated."
                        }
                    )
                )
                .disabled(appState.isLocked)
                .accessibilityIdentifier("preferences.handoffToggle")

                Text(
                    handoff.isEnabled
                        ? (handoff.publishedPayload != nil ? "Advertising generic view route via Continuity." : "Enabled — idle until viewing a connected server route.")
                        : "Off"
                )
                .font(.caption)
                .foregroundStyle(.secondary)

                Text("Off by default. Advertises generic titles and same-origin SPA routes (com.shifamily.pocketagent.view-route) validated via OriginGuard against saved servers. Invalidated immediately on App Lock, logout, disconnect, or server switch.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }

            Section("Floating Mini-Monitor (PiP Status Pill)") {
                Toggle(
                    "Enable Floating Mini-Monitor",
                    isOn: Binding(
                        get: { floatingMonitor.isFeatureEnabled },
                        set: { enabled in
                            appState.setFloatingMonitorEnabled(enabled)
                            statusNotice = enabled
                                ? "Floating Mini-Monitor enabled (shows only while agents, approvals, or CI are active)."
                                : "Floating Mini-Monitor disabled and torn down."
                        }
                    )
                )
                .disabled(appState.isLocked)
                .accessibilityIdentifier("preferences.floatingMonitorToggle")

                if floatingMonitor.isFeatureEnabled {
                    HStack {
                        Text(
                            floatingMonitor.isPanelVisible
                                ? "Showing generic status counts above full-screen apps."
                                : (floatingMonitor.canShowPanel ? "Ready — click Show to float status pill." : "Idle — pill stays hidden until agents, approvals, or CI are active.")
                        )
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        Spacer()
                        Button(floatingMonitor.isPanelVisible ? "Hide" : "Show") {
                            floatingMonitor.togglePanel()
                        }
                        .controlSize(.small)
                        .disabled(appState.isLocked || (!floatingMonitor.canShowPanel && !floatingMonitor.isPanelVisible))
                        .accessibilityIdentifier("preferences.floatingMonitorShowHideButton")
                    }
                }

                Text("Off by default. Always-on-top compact status pill showing strictly generic counts and elapsed durations — never commands, prompts, diffs, or titles. Torn down automatically when idle, locked, or logged out.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }

            Section("On-Device AI Summaries (macOS 26)") {
                if summaryManager.shouldShowSettingsToggle {
                    Toggle(
                        "Enable On-Device Summaries (Apple Intelligence)",
                        isOn: Binding(
                            get: { summaryManager.isEnabled },
                            set: { enabled in
                                appState.setOnDeviceSummaryEnabled(enabled)
                                statusNotice = enabled
                                    ? "On-device Apple Intelligence summaries enabled."
                                    : "On-device summaries disabled and memory cleared."
                            }
                        )
                    )
                    .disabled(appState.isLocked)
                    .accessibilityIdentifier("preferences.onDeviceSummaryToggle")
                } else {
                    LabeledContent("Availability") {
                        Text(summaryManager.availabilitySummaryText)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }

                Text("Off by default. Summarizes terminal logs, Git diffs, and notes strictly on-device on macOS 26+ with Apple Intelligence. Held in memory only, gated by App Lock, and read-only — never sends prompts or executes actions.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }

            Section("Shortcuts, Services & Dock Menu") {
                HStack {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("In-App Shortcuts & Siri Pickers")
                            .font(.subheadline.weight(.medium))
                        Text(entityCountsText)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                    Spacer()
                    Button {
                        guard let profile = appState.serverStore.activeProfile, !appState.isLocked else { return }
                        isRefreshingEntities = true
                        Task { @MainActor in
                            await appState.refreshEntityCache(for: profile)
                            isRefreshingEntities = false
                            statusNotice = "Refreshed non-sensitive Host, Pocket Agent, and Vault pickers."
                        }
                    } label: {
                        if isRefreshingEntities {
                            ProgressView().controlSize(.small)
                        } else {
                            Text("Refresh Pickers")
                        }
                    }
                    .controlSize(.small)
                    .disabled(appState.isLocked || appState.serverStore.activeProfile == nil || isRefreshingEntities)
                    .accessibilityIdentifier("preferences.refreshEntityPickersButton")
                }

                Text("In-app AppIntents (Capture to PocketAgent, Check Status, Ask PocketAgent) work in free ad-hoc builds with zero paid entitlements, refuse cross-origin redirects and locked/signed-out states, and never auto-approve. Select text in any app and choose Services → Send to PocketAgent (Quick Capture), or right-click the Dock icon for Quick Capture, Attention Inbox, New Window, and Voice Mode.")
                    .font(.caption)
                    .foregroundStyle(.secondary)

                if let statusNotice {
                    Text(statusNotice)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }
        }
        .formStyle(.grouped)
        .onAppear {
            summaryManager.refreshAvailability()
        }
    }
}
#endif
