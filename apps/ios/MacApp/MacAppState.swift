#if os(macOS)
import AppKit
import Combine
import Foundation
import PocketAgentCore
import ServiceManagement
import SwiftUI
import UserNotifications
import WebKit
#if PAID_RELEASE && canImport(WidgetKit)
import WidgetKit
#endif

/// Reads strictly matching PocketAgent session cookies (`pocketagent_sid` / `pocketagent_hub_sid`)
/// from macOS Keychain first (app-private on `FreeDev`/`FreeRelease`, shared Keychain access group
/// on `PaidRelease`, zero WebKit boot) and falls back to `WKWebsiteDataStore.default().httpCookieStore`.
public struct MacSessionCookieProvider: SessionCookieProvider, Sendable {
    private let keychain: MacSharedSessionKeychain

    public init(keychain: MacSharedSessionKeychain = .shared) {
        self.keychain = keychain
    }

    public func cookieHeader(for url: URL) async -> String? {
        if let fromKeychain = await keychain.cookieHeader(for: url), !fromKeychain.isEmpty {
            return fromKeychain
        }
        return await fetchFromWebKit(for: url)
    }

    @MainActor
    private func fetchFromWebKit(for url: URL) async -> String? {
        let cookies = await WKWebsiteDataStore.default().httpCookieStore.allCookies()
        return NativePushCookieFilter.cookieHeader(from: cookies, for: url)
    }
}

/// Manages the optional "Launch at Login" preference using macOS 13+ `SMAppService.mainApp`
/// (zero helper bundle or paid entitlements required).
@MainActor
public final class MacLoginItemManager: ObservableObject {
    @Published public private(set) var isEnabled: Bool = false
    @Published public private(set) var requiresApproval: Bool = false
    @Published public private(set) var lastError: String?

    public init() {
        refreshStatus()
    }

    public func refreshStatus() {
        let status = SMAppService.mainApp.status
        isEnabled = (status == .enabled)
        requiresApproval = (status == .requiresApproval)
    }

    public func setEnabled(_ enabled: Bool) {
        lastError = nil
        do {
            if enabled {
                try SMAppService.mainApp.register()
            } else {
                try SMAppService.mainApp.unregister()
            }
        } catch {
            lastError = error.localizedDescription
        }
        refreshStatus()
    }
}

/// App-wide notification names coordinating active macOS windows and menu commands.
extension Notification.Name {
    static let pocketAgentMacReloadActiveWindow = Notification.Name("com.shifamily.pocketagent.macos.reload")
    static let pocketAgentMacGoBackActiveWindow = Notification.Name("com.shifamily.pocketagent.macos.goBack")
    static let pocketAgentMacGoForwardActiveWindow = Notification.Name("com.shifamily.pocketagent.macos.goForward")
    static let pocketAgentMacAttentionAction = Notification.Name("com.shifamily.pocketagent.macos.attentionAction")
    static let pocketAgentMacToggleInspectorActiveWindow = Notification.Name("com.shifamily.pocketagent.macos.toggleInspector")
    static let pocketAgentMacOpenWorktreesActiveWindow = Notification.Name("com.shifamily.pocketagent.macos.openWorktrees")
    static let pocketAgentMacOpenGlobalSearchActiveWindow = Notification.Name("com.shifamily.pocketagent.macos.openGlobalSearch")
    static let pocketAgentMacOpenDiagnosticsActiveWindow = Notification.Name("com.shifamily.pocketagent.macos.openDiagnostics")
    static let pocketAgentMacShareRouteQRActiveWindow = Notification.Name("com.shifamily.pocketagent.macos.shareRouteQR")
    static let pocketAgentMacCommandPaletteResync = Notification.Name("com.shifamily.pocketagent.macos.commandPaletteResync")
    static let pocketAgentMacReturnToNativeHomeActiveWindow = Notification.Name("com.shifamily.pocketagent.macos.returnToNativeHome")
    static let pocketAgentMacOpenFullWebActiveWindow = Notification.Name("com.shifamily.pocketagent.macos.openFullWeb")
    static let pocketAgentMacOpenDiffActiveWindow = Notification.Name("com.shifamily.pocketagent.macos.openDiff")
    static let pocketAgentMacOpenFilesActiveWindow = Notification.Name("com.shifamily.pocketagent.macos.openFiles")
    static let pocketAgentMacOpenArtifactsActiveWindow = Notification.Name("com.shifamily.pocketagent.macos.openArtifacts")
    static let pocketAgentMacStopSessionActiveWindow = Notification.Name("com.shifamily.pocketagent.macos.stopSession")
    static let pocketAgentMacOpenOpsConsoleActiveWindow = Notification.Name("com.shifamily.pocketagent.macos.openOpsConsole")
    static let pocketAgentMacOpenNotesActiveWindow = Notification.Name("com.shifamily.pocketagent.macos.openNotes")
    static let pocketAgentMacQuickCaptureCommitted = Notification.Name("com.shifamily.pocketagent.macos.quickCaptureCommitted")
    static let pocketAgentMacOfflineNotesResync = Notification.Name("com.shifamily.pocketagent.macos.offlineNotesResync")
    static let pocketAgentMacOpenImportTriageActiveWindow = Notification.Name("com.shifamily.pocketagent.macos.openImportTriage")
    static let pocketAgentMacOpenBrowserActiveWindow = Notification.Name("com.shifamily.pocketagent.macos.openBrowser")
    static let pocketAgentMacOpenVoiceModeActiveWindow = Notification.Name("com.shifamily.pocketagent.macos.openVoiceMode")
    static let pocketAgentMacOpenMeetingRecorderActiveWindow = Notification.Name("com.shifamily.pocketagent.macos.openMeetingRecorder")
    static let pocketAgentMacNewTabActiveWindow = Notification.Name("com.shifamily.pocketagent.macos.newTab")
    static let pocketAgentMacCloseTabActiveWindow = Notification.Name("com.shifamily.pocketagent.macos.closeTab")
    static let pocketAgentMacCloseOtherTabsActiveWindow = Notification.Name("com.shifamily.pocketagent.macos.closeOtherTabs")
    static let pocketAgentMacNextTabActiveWindow = Notification.Name("com.shifamily.pocketagent.macos.nextTab")
    static let pocketAgentMacPreviousTabActiveWindow = Notification.Name("com.shifamily.pocketagent.macos.previousTab")
    static let pocketAgentMacMoveTabToNewWindowActiveWindow = Notification.Name("com.shifamily.pocketagent.macos.moveTabToNewWindow")
    static let pocketAgentMacPinActivePreviewTabActiveWindow = Notification.Name("com.shifamily.pocketagent.macos.pinActivePreviewTab")
    static let pocketAgentMacToolbarMenuActionActiveWindow = Notification.Name("com.shifamily.pocketagent.macos.toolbarMenuAction")
}

/// Strictly in-memory handoff payload staged when **Move to New Window** pops a
/// session tab into a brand-new native `MacShellWindowView` (PA-437).
/// Never persisted to disk; wiped immediately on App Lock, logout, server switch, or deletion.
public struct MacMovedTabWindowPayload: Sendable {
    public let profileID: UUID
    public let target: FastPathTargetSelection
    public let draftText: String?
    public let stagedAttachments: [NativeChatComposerAttachment]
    public let pendingUploadedAttachmentIDs: [String]
    public let scrollState: MacTabScrollState?

    public init(
        profileID: UUID,
        target: FastPathTargetSelection,
        draftText: String? = nil,
        stagedAttachments: [NativeChatComposerAttachment] = [],
        pendingUploadedAttachmentIDs: [String] = [],
        scrollState: MacTabScrollState? = nil
    ) {
        self.profileID = profileID
        self.target = target
        self.draftText = draftText
        self.stagedAttachments = stagedAttachments
        self.pendingUploadedAttachmentIDs = pendingUploadedAttachmentIDs
        self.scrollState = scrollState
    }
}

/// Profile/vault-scoped notification payload posted when Quick Capture delivers a note
/// directly to the server so an open matching Notes browser refreshes (PA-422).
struct MacQuickCaptureCommittedEvent: Sendable {
    let profileID: UUID
    let hostID: String?
    let vaultID: String?
    let destination: CaptureDestination
}

/// Deferred sheet or native surface presentation queued when a menu-bar, shortcut,
/// or deep-link command opens a brand-new `MacShellWindowView` window (PA-419 / PA-421).
/// Cleared immediately on App Lock, logout, server switch, or server deletion.
enum MacPendingShellPresentation: Equatable, Sendable {
    case attentionInbox(AttentionInboxSection?)
    case missionControl
    case newSession(NativeSessionLaunchKind)
    case diffViewer(DiffViewerOpenRequest)
    case fileBrowser(FileBrowserOpenRequest)
    case ciLogViewer(CiLogViewerRequest)
    case opsConsole(MacOpsConsoleRequest)
    case notes(MacNotesOpenRequest)
    case flashcardStudy(MacFlashcardStudyRequest)
    case offlineReader
    case importTriage(MacImportTriageRequest)
    case docWorkspaces(MacDocWorkspaceOpenRequest?)
    case sharedBrowser(NativeBrowserOpenRequest?, hostID: String?)
    case voiceMode(MacVoiceModeOpenPayload)
    case meetingRecorder(MacMeetingRecorderOpenRequest)
}

/// Profile-scoped attention-inbox mutation event so Server A's window never
/// receives refresh events triggered from Server B.
struct MacScopedAttentionAction: Sendable {
    let profileID: UUID
    let payload: AttentionInboxWebEventPayload
}

/// Central `@MainActor` coordinator shared by `MenuBarExtra`, floating `NSPanel`s,
/// `Settings`, and every native `MacShellWindowView` window.
///
/// Privacy & safety invariants:
/// - Never auto-approves: every approval resolution requires explicit human click (`explicitUserAction == true`).
/// - Never persists terminal output, raw chat transcripts, or secrets to disk/iCloud/Spotlight/logs.
/// - Free/ad-hoc (`FreeDev`/`FreeRelease`): uses local Application Support fallback + app-private Keychain.
/// - Paid distribution (`PaidRelease`, PA-427): uses App Group `group.com.shifamily.pocketagent`
///   (with safe fallback) + shared Keychain access group `$(AppIdentifierPrefix)com.shifamily.pocketagent.shared`.
@MainActor
public final class MacAppState: ObservableObject {
    public let serverStore: ServerStore
    public let container: ResolvedAppGroupContainer
    public let serverSnapshotStore: SharedServerSnapshotStore
    public let widgetSnapshotStore: WidgetSummarySnapshotStore
    public let widgetThrottleStore: WidgetRefreshThrottleStore
    public let appLockStateStore: SharedAppLockStateStore
    public let pendingLaunchStore: SharedPendingLaunchStore
    public let lastRouteStore: LastRouteStore
    public let queueStore: OfflineCaptureQueueStore
    public let hintsStore: SharedCaptureHintsStore
    public let entityCacheStore: PocketAgentEntityCacheStore
    public let voiceMemoStagingStore: VoiceMemoStagingStore
    public let audioCoordinator: MacAudioCoordinator
    public let spokenCues: MacSpokenCueService
    public let meetingRecorder: MacLongFormAudioRecorder
    /// Opt-in on-device CoreSpotlight index manager (default OFF, opaque SHA-256 IDs, PA-426).
    public let spotlightManager: MacSpotlightIndexManager
    /// Opt-in Apple Handoff Continuity manager (default OFF, generic titles, `OriginGuard`, PA-426).
    public let handoffManager: HandoffManager
    /// Opt-in floating compact `NSPanel` status pill (default OFF, generic counts only, PA-426).
    public let floatingMonitor: MacFloatingMiniMonitorController
    /// Opt-in macOS 26+ Apple Intelligence on-device summarizer (default OFF, memory-only, PA-426).
    public let summaryManager: MacOnDeviceSummaryManager
    /// Opt-in `PaidRelease` iCloud KVS non-secret server profile & macro sync manager (default OFF, PA-429).
    public let iCloudSyncManager: MacICloudProfileSyncManager
    /// Native macOS `PaidRelease` APNs push registration & lock-gated notification action manager (PA-429).
    public let remotePushManager: MacRemotePushManager
    /// Opt-in per-server Offline Notes LRU cache (strictly OFF by default, `0600`/`0700`
    /// POSIX permissions + `isExcludedFromBackup = true`, PA-423).
    public let offlineNotesCache: OfflineNotesCache
    /// Opt-in Knowledge Studio mastery sync queue paired with `offlineNotesCache` (PA-423).
    public let offlineStudySyncQueue: OfflineStudySyncQueue
    /// Coordinator exposing published offline cache notes/stats, toggle, sync & wipes (PA-423).
    public let offlineNotesStore: MacOfflineNotesStore
    public let keychain: MacSharedSessionKeychain
    public let cookieProvider: MacSessionCookieProvider
    public let attentionInboxStore: AttentionInboxStore
    public let loginItemManager: MacLoginItemManager
    public let hotkeyConfigStore: MacHotkeyConfigurationStore
    public let hotkeyManager: MacGlobalHotkeyManager
    public let appLock: MacAppLockManager
    public let webCacheManager: MacWebCacheManager
    public let networkObserver: MacNetworkPathObserver
    public let keepAwakeManager: MacKeepAwakeManager
    public let diagnosticsHealthTracker: MacDiagnosticsHealthTracker
    /// Shared opt-in Native Fast-Path preference & router coordinator (default OFF, PA-418).
    /// Individual `MacShellWindowView` scenes mirror `isFastPathEnabled` while keeping
    /// independent per-window `activeSurface`, `selectedTarget`, and `warmupState`.
    public let fastPathRouter: FastPathRouter
    public let terminalPreferencesStore: MacTerminalPreferencesStore
    /// Persisted per-vault Native Notes tree expansion, last-opened note, and sidebar
    /// visibility store (strictly app-private `UserDefaults`, PA-455).
    public let notesTreePreferences: NativeNotesTreePreferences = .shared
    /// Persisted per-device last-used Hub host ID keyed by server profile ID
    /// (strictly app-private `UserDefaults`, PA-465).
    public let lastUsedHostStore: UserDefaultsLastUsedHostStore = .shared

    @Published public private(set) var summarySnapshot: WidgetSummarySnapshot?
    @Published public private(set) var hubHosts: [MacMenuBarHostRow] = []
    @Published public private(set) var pendingCaptureCount: Int = 0
    @Published public private(set) var failedCaptureCount: Int = 0
    @Published public private(set) var isRefreshing = false
    @Published public private(set) var isFlushingCaptures = false
    @Published public private(set) var lastFlushMessage: String?
    @Published public private(set) var hotkeyConfiguration: MacHotkeyConfiguration
    @Published public private(set) var hotkeyErrorMessage: String?
    /// Non-secret preference: when true, macOS Option (⌥) sends ESC-prefixed Meta
    /// sequences in the native CoreText PTY terminal instead of composed accents (PA-420).
    @Published public private(set) var terminalOptionAsMeta: Bool
    /// Tracks whether the macOS application is currently foreground active (PA-462).
    @Published public private(set) var isAppActive: Bool
    /// Monotonic counter incremented when `refreshAll()` completes online while unlocked,
    /// allowing active native sidebar stores to stay aligned with menu-bar polling (PA-462).
    @Published public private(set) var fleetSyncTick: UInt64 = 0
    /// Tracks current Touch ID / password App Lock state (`true` = locked, fail-closed).
    @Published public private(set) var isLocked: Bool
    /// Monotonic counter incremented on every App Lock, logout, server switch,
    /// origin change, or server deletion so view-owned memory-only stores wipe immediately.
    @Published public private(set) var memoryWipeSequence: UInt64 = 0
    /// Tracks current session authentication state so view-owned admin stores
    /// (`MacFleetAdminView`) wipe immediately on logout and refuse stale reads.
    @Published public private(set) var isAuthenticated: Bool = true
    /// Monotonic counter incremented on every logout or destructive server removal
    /// so view-owned stores wipe strictly in memory without waiting for view dismissal.
    @Published public private(set) var authLogoutSequence: UInt64 = 0
    /// Monotonic counter incremented after a successful login + Keychain cookie sync
    /// so open windows in `.webView(.authRequired)` return automatically to Native Home.
    @Published public private(set) var authLoginSequence: UInt64 = 0
    /// Profile ID associated with the most recent `authLoginSequence` increment so
    /// signing into Server A never dismisses Server B's login screen.
    @Published public private(set) var lastAuthenticatedProfileID: UUID?

    /// Strictly in-memory Command Palette index (wiped immediately on lock, logout, server switch, or delete).
    @Published public private(set) var commandPaletteState: CommandPaletteIndexState
    /// Key-window tab menu capabilities driving `Close Tab (⌘W)` and Window tab commands (PA-437).
    @Published public private(set) var keyWindowTabCapabilities: MacWindowTabMenuCapabilities = .empty
    /// Key-window surface menu capabilities driving surface-specific menu bar commands (PA-433).
    @Published public private(set) var keyWindowToolbarMenuCapabilities: MacWindowToolbarMenuCapabilities = .empty

    /// Latest-wins deferred deep-link / activity buffer populated while App Lock is active.
    public var deferredUnlockBuffer = DeferredUnlockBuffer()

    /// Injected from SwiftUI scenes to open new `WindowGroup` windows from `MenuBarExtra` or floating panels.
    public var openWindowAction: ((WindowLaunchRequest?) -> Void)?
    /// Injected from `PocketAgentMacApp` to present the floating Quick Capture `NSPanel`.
    public var openQuickCaptureAction: (() -> Void)?
    /// Injected from `PocketAgentMacApp` to present Quick Capture pre-targeted to a vault/host (PA-422).
    public var openQuickCaptureForVaultAction: ((String?, String?, CaptureDestination?) -> Void)?
    /// Injected from `PocketAgentMacApp` to present Quick Capture pre-filled from macOS Services (PA-426).
    public var openQuickCaptureWithSelectionAction: ((MacServicesCapturePayload) -> Void)?
    /// Injected from `PocketAgentMacApp` to present the floating Command Palette `NSPanel`.
    public var openCommandPaletteAction: (() -> Void)?
    /// Injected from `PocketAgentMacApp` to immediately dismiss and wipe floating panels on lock.
    public var onDidLockDismissPanels: (() -> Void)?
    /// Injected from `PocketAgentMacApp` to replay a deferred deep link right after unlock.
    public var onReplayDeferredUnlock: ((DeferredUnlockEvent) -> Void)?
    /// Injected from `PocketAgentMacApp` to route a fresh `SharedPendingLaunchStore` deep link
    /// (written by a macOS 14 widget button fallback) through `DeferredUnlockBuffer` / `AppLockPolicy`.
    public var onConsumePendingLaunch: ((URL) -> Void)?

    private struct RegisteredShellWindow {
        let id: UUID
        weak var window: NSWindow?
        var profileID: UUID?
        var isBreakout: Bool
        var focusSequence: UInt64
        var tabCapabilities: MacWindowTabMenuCapabilities
        var toolbarMenuCapabilities: MacWindowToolbarMenuCapabilities
        var onNavigate: (@MainActor (NativeNavigateEventPayload, URL?, UUID) -> Void)?
        var onShowServerSwitcher: (@MainActor () -> Void)?
        var onPresentShell: (@MainActor (MacPendingShellPresentation) -> Void)?
    }

    private var stagedMovedTabPayloads: [UUID: MacMovedTabWindowPayload] = [:]

    private let summaryClient: WidgetSummaryClient
    private let transport: HeadlessHTTPTransport
    private let session: URLSession
    private var spokenCueEventDetector = MacSpokenCueEventDetector()
    private var lastEntityCacheRefreshAt: Date?
    private var lastEntityCacheProfileID: UUID?
    private weak var lastHandledUserActivity: NSUserActivity?
    private var lastHandledUserActivityAt: Date?
    nonisolated(unsafe) private var pollTask: Task<Void, Never>?
    private var cancellables: Set<AnyCancellable> = []
    private var refreshGeneration: UInt64 = 0
    private var registeredShellWindows: [UUID: RegisteredShellWindow] = [:]
    private var shellWindowOrder: [UUID] = []
    private var focusClock: UInt64 = 0
    private var pendingServerSwitcherPresentation = false
    private var pendingShellPresentation: MacPendingShellPresentation?

    public init() {
        // FreeDev / FreeRelease (`AppGroupConfig.isPaidRelease == false`): always resolves to the
        // local Application Support fallback & app-private Keychain (zero paid entitlements).
        // PaidRelease (`PocketAgentMacPaid`, PA-427): resolves App Group `group.com.shifamily.pocketagent`
        // (with safe fallback) & shared Keychain access group via macOS Data Protection Keychain.
        let resolvedContainer = AppGroupContainerResolver.resolve()
        let sessionKeychain = MacSharedSessionKeychain.shared
        let provider = MacSessionCookieProvider(keychain: sessionKeychain)
        let httpTransport = URLSessionHeadlessTransport()
        let inboxClient = AttentionInboxClient(transport: httpTransport, cookieProvider: provider)
        let lockManager = MacAppLockManager()
        let cacheManager = MacWebCacheManager.shared
        let netObserver = MacNetworkPathObserver.shared
        let wakeManager = MacKeepAwakeManager.shared
        let healthTracker = MacDiagnosticsHealthTracker()
        let router = FastPathRouter()
        router.setLocked(lockManager.isLocked)
        let inboxStore = AttentionInboxStore(service: inboxClient)
        inboxStore.setLocked(lockManager.isLocked)
        wakeManager.setLocked(lockManager.isLocked)
        wakeManager.setNetworkConnected(netObserver.isOnline)

        self.serverStore = ServerStore()
        self.container = resolvedContainer
        self.serverSnapshotStore = SharedServerSnapshotStore(paths: resolvedContainer.paths)
        self.widgetSnapshotStore = WidgetSummarySnapshotStore(paths: resolvedContainer.paths)
        self.widgetThrottleStore = WidgetRefreshThrottleStore(paths: resolvedContainer.paths)
        self.appLockStateStore = SharedAppLockStateStore(paths: resolvedContainer.paths)
        self.pendingLaunchStore = SharedPendingLaunchStore(paths: resolvedContainer.paths)
        self.lastRouteStore = LastRouteStore()
        self.queueStore = OfflineCaptureQueueStore(paths: resolvedContainer.paths)
        self.hintsStore = SharedCaptureHintsStore(paths: resolvedContainer.paths)
        self.entityCacheStore = PocketAgentEntityCacheStore(paths: resolvedContainer.paths)
        self.voiceMemoStagingStore = VoiceMemoStagingStore(paths: resolvedContainer.paths)
        let audioCoord = MacAudioCoordinator.shared
        let cues = MacSpokenCueService.shared
        cues.setLocked(lockManager.isLocked)
        cues.setAuthenticated(true)
        let recorder = MacLongFormAudioRecorder.shared
        let spotlight = MacSpotlightIndexManager.shared
        let handoff = HandoffManager.shared
        let monitor = MacFloatingMiniMonitorController.shared
        monitor.setLocked(lockManager.isLocked)
        let summary = MacOnDeviceSummaryManager.shared
        let iCloudSync = MacICloudProfileSyncManager.shared
        let remotePush = MacRemotePushManager.shared
        self.audioCoordinator = audioCoord
        self.spokenCues = cues
        self.meetingRecorder = recorder
        self.spotlightManager = spotlight
        self.handoffManager = handoff
        self.floatingMonitor = monitor
        self.summaryManager = summary
        self.iCloudSyncManager = iCloudSync
        self.remotePushManager = remotePush
        let notesCache = OfflineNotesCache()
        let studyQueue = OfflineStudySyncQueue()
        let macOfflineStore = MacOfflineNotesStore(
            cache: notesCache,
            studyQueue: studyQueue,
            cookieProvider: provider
        )
        self.offlineNotesCache = notesCache
        self.offlineStudySyncQueue = studyQueue
        self.offlineNotesStore = macOfflineStore
        self.keychain = sessionKeychain
        self.cookieProvider = provider
        self.attentionInboxStore = inboxStore
        self.loginItemManager = MacLoginItemManager()
        self.hotkeyConfigStore = MacHotkeyConfigurationStore()
        self.hotkeyManager = MacGlobalHotkeyManager.shared
        self.appLock = lockManager
        self.webCacheManager = cacheManager
        self.networkObserver = netObserver
        self.keepAwakeManager = wakeManager
        self.diagnosticsHealthTracker = healthTracker
        self.fastPathRouter = router
        let termPrefs = MacTerminalPreferencesStore()
        self.terminalPreferencesStore = termPrefs
        self.terminalOptionAsMeta = termPrefs.loadOptionAsMeta()
        self.isAppActive = NSApp?.isActive ?? true
        self.isLocked = lockManager.isLocked
        self.commandPaletteState = CommandPaletteIndexState(isLocked: lockManager.isLocked)
        self.transport = httpTransport
        self.session = .shared
        self.summaryClient = WidgetSummaryClient(transport: httpTransport, cookieProvider: provider)

        let storedHotkeys = hotkeyConfigStore.load()
        self.hotkeyConfiguration = storedHotkeys
        syncSharedAppLockState(isEnabled: lockManager.isEnabled, isLocked: lockManager.isLocked)
        syncSharedServerSnapshot()
        if lockManager.isLocked {
            let lockedSnap = WidgetSummaryMapper.locked(profile: nil)
            self.summarySnapshot = lockedSnap
            try? widgetSnapshotStore.save(lockedSnap)
            reloadWidgets()
        } else if self.serverStore.activeProfile == nil {
            try? widgetSnapshotStore.save(WidgetSummaryMapper.unconfigured())
            reloadWidgets()
        }

        // Clean up any stale interrupted uploads or orphaned transient voice/Quick Look files on launch.
        _ = queueStore.recoverInterruptedUploads(staleAfterSeconds: 180)
        _ = queueStore.pruneOrphanedAttachmentFiles()
        _ = voiceMemoStagingStore.pruneStaleFiles()
        MacQuickLookPresenter.shared.pruneStalePreviews()

        cacheManager.configureSharedCache()
        refreshCaptureCounts()
        macOfflineStore.handleLockStateChanged(lockManager.isLocked, activeProfile: self.serverStore.activeProfile)
        spotlight.setLocked(lockManager.isLocked, profiles: self.serverStore.profiles)
        spotlight.syncServerProfiles(self.serverStore.profiles)
        handoff.setLocked(lockManager.isLocked)
        handoff.setConnected(netObserver.isOnline)
        handoff.setAuthenticated(self.serverStore.activeProfile != nil)
        monitor.setLocked(lockManager.isLocked)
        monitor.setAuthenticated(self.serverStore.activeProfile != nil)
        summary.setLocked(lockManager.isLocked)
        remotePush.setLocked(lockManager.isLocked, activeProfile: self.serverStore.activeProfile)
        iCloudSync.bind(
            serverStore: self.serverStore,
            macroStore: TerminalMacroStore.shared,
            cleanupHandler: self,
            isLockedProvider: { [weak self] in self?.isLocked ?? true }
        )

        // Mirror sub-store changes so menu-bar, menu commands, and settings views stay live.
        serverStore.objectWillChange
            .sink { [weak self] _ in self?.objectWillChange.send() }
            .store(in: &cancellables)
        MacSharedServerSnapshotSync.observe(serverStore: serverStore) { [weak self] profiles, activeProfileID in
            self?.syncSharedServerSnapshot(
                profiles: profiles,
                activeProfileID: .some(activeProfileID)
            )
            self?.reloadWidgets()
        }
        .store(in: &cancellables)
        attentionInboxStore.objectWillChange
            .sink { [weak self] _ in self?.objectWillChange.send() }
            .store(in: &cancellables)
        appLock.objectWillChange
            .sink { [weak self] _ in self?.objectWillChange.send() }
            .store(in: &cancellables)
        keepAwakeManager.objectWillChange
            .sink { [weak self] _ in self?.objectWillChange.send() }
            .store(in: &cancellables)
        fastPathRouter.objectWillChange
            .sink { [weak self] _ in self?.objectWillChange.send() }
            .store(in: &cancellables)
        macOfflineStore.objectWillChange
            .sink { [weak self] _ in self?.objectWillChange.send() }
            .store(in: &cancellables)
        audioCoord.objectWillChange
            .sink { [weak self] _ in self?.objectWillChange.send() }
            .store(in: &cancellables)
        cues.objectWillChange
            .sink { [weak self] _ in self?.objectWillChange.send() }
            .store(in: &cancellables)
        recorder.objectWillChange
            .sink { [weak self] _ in self?.objectWillChange.send() }
            .store(in: &cancellables)
        spotlight.objectWillChange
            .sink { [weak self] _ in self?.objectWillChange.send() }
            .store(in: &cancellables)
        handoff.objectWillChange
            .sink { [weak self] _ in self?.objectWillChange.send() }
            .store(in: &cancellables)
        monitor.objectWillChange
            .sink { [weak self] _ in self?.objectWillChange.send() }
            .store(in: &cancellables)
        summary.objectWillChange
            .sink { [weak self] _ in self?.objectWillChange.send() }
            .store(in: &cancellables)
        iCloudSync.objectWillChange
            .sink { [weak self] _ in self?.objectWillChange.send() }
            .store(in: &cancellables)
        remotePush.objectWillChange
            .sink { [weak self] _ in self?.objectWillChange.send() }
            .store(in: &cancellables)

        NotificationCenter.default.publisher(for: MacPendingIntentRouter.headlessCaptureCompletedNotification)
            .sink { [weak self] _ in
                self?.refreshCaptureCounts()
            }
            .store(in: &cancellables)

        monitor.onActivateTone = { [weak self] tone in
            guard let self, !self.isLocked else { return }
            switch tone {
            case .approval:
                self.openAttentionInboxInWindow(section: .approvals)
            case .failed:
                self.openAttentionInboxInWindow(section: .ci)
            case .running, .passed:
                if self.fastPathRouter.isFastPathEnabled {
                    self.openMissionControlInWindow()
                } else {
                    let route = self.serverStore.activeProfile?.kind == .hub ? "#/hub/agents" : "#/agents"
                    self.openRouteInWindow(route, preferNewWindow: false)
                }
            }
        }

        recorder.configure(
            cookieProvider: provider,
            hintsStore: self.hintsStore,
            activeProfileProvider: { [weak self] in self?.serverStore.activeProfile }
        )

        appLock.onLockConfigurationChanged = { [weak self] enabled, locked in
            self?.syncSharedAppLockState(isEnabled: enabled, isLocked: locked)
            if !locked {
                self?.reloadWidgets()
            }
        }
        appLock.onLockStateChanged = { [weak self] locked in
            self?.handleLockStateChanged(locked)
        }

        NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)
            .sink { [weak self] _ in
                guard let self else { return }
                self.isAppActive = true
                self.consumePendingWidgetLaunchIfAny()
                self.refreshCaptureCounts()
                if !self.isLocked {
                    if self.appLock.isEnabled {
                        self.syncSharedAppLockState(isEnabled: true, isLocked: false)
                    }
                    self.iCloudSyncManager.syncNow(isLocked: false)
                    if self.isAuthenticated {
                        self.remotePushManager.syncRegistration(for: self.serverStore.activeProfile)
                    }
                    if self.pendingCaptureCount > 0 {
                        Task { @MainActor [weak self] in
                            await self?.flushOfflineCaptures()
                        }
                    }
                }
            }
            .store(in: &cancellables)

        NotificationCenter.default.publisher(for: NSApplication.didResignActiveNotification)
            .sink { [weak self] _ in
                self?.isAppActive = false
            }
            .store(in: &cancellables)

        netObserver.onConnectivityChanged = { [weak wakeManager, weak handoff] online in
            wakeManager?.setNetworkConnected(online)
            handoff?.setConnected(online)
        }
        NotificationCenter.default.publisher(for: MacNetworkPathObserver.networkDidChangeNotification)
            .sink { [weak self] _ in
                guard let self, !self.isLocked else { return }
                Task { @MainActor [weak self] in
                    await self?.refreshAll()
                }
            }
            .store(in: &cancellables)
        netObserver.start()

        MacLocalNotificationManager.shared.appState = self
        MacLocalNotificationManager.shared.configure()
        MacLocalNotificationManager.shared.onOpenRoute = { [weak self] route in
            guard let self else { return }
            if self.isLocked {
                _ = self.deferredUnlockBuffer.enqueue(.deepLink(.openRoute(rawRoute: route, hostID: nil)), isLocked: true)
                self.openMainWindow()
                return
            }
            self.openRouteInWindow(route, preferNewWindow: false)
        }

        hotkeyManager.onAction = { [weak self] action in
            guard let self, !self.isLocked else { return }
            switch action {
            case .quickCapture:
                self.openQuickCaptureAction?()
            case .commandPalette:
                self.openCommandPaletteAction?()
            }
        }
        applyHotkeyConfiguration(storedHotkeys, persist: false)
        startPolling()
    }

    deinit {
        pollTask?.cancel()
    }

    // MARK: - App Lock Lifecycle

    /// Toggles the opt-in Native Fast-Path Home & Chat mode (default OFF, persisted
    /// strictly as a single boolean via `FastPathRouter.enabledPreferenceKey`).
    public func setFastPathEnabled(_ enabled: Bool) {
        guard !isLocked else { return }
        fastPathRouter.setFastPathEnabled(enabled)
    }

    /// Toggles the opt-in Native 120 Hz CoreText PTY Terminal renderer (defaults ON when
    /// Native Fast-Path is enabled; persisted strictly as a single boolean, PA-420).
    public func setNativeTerminalEnabled(_ enabled: Bool) {
        guard !isLocked else { return }
        fastPathRouter.setNativeTerminalEnabled(enabled)
    }

    /// Toggles Option-as-Meta in the native macOS PTY terminal (non-secret boolean only).
    public func setTerminalOptionAsMeta(_ enabled: Bool) {
        guard !isLocked, terminalOptionAsMeta != enabled else { return }
        terminalOptionAsMeta = enabled
        terminalPreferencesStore.saveOptionAsMeta(enabled)
    }

    /// Toggles the opt-in "Cache Recent Notes Offline" preference (default OFF, PA-423).
    /// Disabling immediately wipes all cached notes and queued mastery updates from disk.
    public func setOfflineNotesEnabled(_ enabled: Bool) {
        guard !isLocked else { return }
        offlineNotesStore.setEnabled(
            enabled,
            activeProfile: serverStore.activeProfile,
            isLocked: isLocked
        )
    }

    /// Receives a validated `syncOfflineNote` bridge message from `WKWebView` (strictly
    /// ignored when opt-in cache is OFF, locked, or logged out).
    public func receiveOfflineNote(_ request: OfflineNoteSyncRequest, for profile: ServerProfile?) {
        offlineNotesStore.receiveOfflineNote(request, for: profile, isLocked: isLocked)
    }

    /// Toggles opt-in `PaidRelease` iCloud KVS non-secret profile & macro sync (default OFF, PA-429).
    public func setICloudSyncEnabled(_ enabled: Bool) {
        guard !isLocked else { return }
        iCloudSyncManager.setEnabled(enabled, isLocked: isLocked)
    }

    private func handleLockStateChanged(_ locked: Bool) {
        if locked {
            refreshGeneration &+= 1
            memoryWipeSequence &+= 1
            pendingShellPresentation = nil
            stagedMovedTabPayloads.removeAll()
            clearAllRegisteredWindowCapabilities()
            keyWindowTabCapabilities = .empty
            keyWindowToolbarMenuCapabilities = .empty
            isLocked = true
            isRefreshing = false
            fastPathRouter.setLocked(true)
            webCacheManager.cancelAllPrefetches()
            keepAwakeManager.setLocked(true)
            spokenCues.setLocked(true)
            spotlightManager.setLocked(true, profiles: serverStore.profiles)
            handoffManager.setLocked(true)
            floatingMonitor.setLocked(true)
            summaryManager.setLocked(true)
            remotePushManager.setLocked(true, activeProfile: serverStore.activeProfile)
            attentionInboxStore.setLocked(true)
            attentionInboxStore.clearAll()
            commandPaletteState.clearAll()
            _ = commandPaletteState.setLocked(true)
            offlineNotesStore.handleLockStateChanged(true, activeProfile: serverStore.activeProfile)
            diagnosticsHealthTracker.clearAll()
            hubHosts = []
            let lockedSnap = WidgetSummaryMapper.locked(profile: nil)
            summarySnapshot = lockedSnap
            syncSharedAppLockState(isEnabled: appLock.isEnabled, isLocked: true)
            try? widgetSnapshotStore.save(lockedSnap)
            reloadWidgets()
            redactAllWindowTitles()
            MacChatImageCache.shared.wipeAll()
            MacSandboxedRichRenderer.shared.wipeAll()
            NativePromptAutocompleteSharedCache.shared.clearAll()
            MacQuickLookPresenter.shared.cancelAndDismissAll(reason: .locked)
            onDidLockDismissPanels?()
        } else {
            isLocked = false
            syncSharedAppLockState(isEnabled: appLock.isEnabled, isLocked: false)
            recomputeKeyWindowCapabilities()
            fastPathRouter.setLocked(false)
            attentionInboxStore.setLocked(false)
            let needsResync = commandPaletteState.setLocked(false)
            offlineNotesStore.handleLockStateChanged(false, activeProfile: serverStore.activeProfile)
            keepAwakeManager.setLocked(false)
            spokenCues.setLocked(false)
            spotlightManager.setLocked(false, profiles: serverStore.profiles)
            handoffManager.setLocked(false)
            floatingMonitor.setLocked(false)
            summaryManager.setLocked(false)
            summaryManager.refreshAvailability()
            remotePushManager.setLocked(false, activeProfile: serverStore.activeProfile)
            iCloudSyncManager.syncNow(isLocked: false)
            if needsResync {
                NotificationCenter.default.post(name: .pocketAgentMacCommandPaletteResync, object: nil)
            }
            if let deferred = deferredUnlockBuffer.takeIfUnlocked(isLocked: false) {
                onReplayDeferredUnlock?(deferred)
            }
            consumePendingWidgetLaunchIfAny()
            reloadWidgets()
            Task { @MainActor [weak self] in
                await self?.refreshAll()
            }
        }
    }

    private func redactAllWindowTitles() {
        pruneClosedShellWindows()
        for entry in registeredShellWindows.values {
            entry.window?.title = WindowTitleConstants.defaultTitle
            entry.window?.subtitle = ""
        }
    }

    // MARK: - Computed Menu-Bar Presentation Model

    public var menuBarStatus: MacMenuBarStatusModel {
        if isLocked {
            return MacMenuBarStatusFormatter.format(snapshot: WidgetSummaryMapper.locked())
        }
        let liveApprovals: Int?
        let liveCIFailed: Int?
        if attentionInboxStore.lastRefreshedAt != nil && attentionInboxStore.isAuthenticated {
            liveApprovals = attentionInboxStore.approvals.count
            liveCIFailed = attentionInboxStore.ciFailures.count
        } else {
            liveApprovals = nil
            liveCIFailed = nil
        }
        return MacMenuBarStatusFormatter.format(
            snapshot: summarySnapshot,
            livePendingApprovals: liveApprovals,
            liveFailedCICount: liveCIFailed
        )
    }

    // MARK: - Polling & Refresh

    public func startPolling() {
        pollTask?.cancel()
        pollTask = Task { @MainActor [weak self] in
            while !Task.isCancelled {
                await self?.refreshAll()
                try? await Task.sleep(for: .seconds(20))
            }
        }
    }

    public func refreshAll() async {
        guard !isLocked else {
            let lockedSnap = WidgetSummaryMapper.locked(profile: nil)
            summarySnapshot = lockedSnap
            try? widgetSnapshotStore.save(lockedSnap)
            reloadWidgets()
            hubHosts = []
            attentionInboxStore.clearAll()
            return
        }
        if appLock.isEnabled {
            // Refresh the unlocked heartbeat every poll cycle (~20 s) so extensions
            // can detect a crash/force-quit that skipped applicationWillTerminate.
            syncSharedAppLockState(isEnabled: true, isLocked: false)
        }
        guard let initialProfile = serverStore.activeProfile else {
            let unconfiguredSnap = WidgetSummaryMapper.unconfigured()
            summarySnapshot = unconfiguredSnap
            try? widgetSnapshotStore.save(unconfiguredSnap)
            reloadWidgets()
            hubHosts = []
            attentionInboxStore.clearAll()
            refreshCaptureCounts()
            return
        }

        let startGen = refreshGeneration
        isRefreshing = true
        defer {
            if refreshGeneration == startGen {
                isRefreshing = false
            }
        }

        // PA-448: Lightweight background HealthProbe self-healing for ServerKind.unknown profiles.
        let profile: ServerProfile
        if initialProfile.kind == .unknown {
            let probeResult = await HealthProbeClient().probe(rawURLString: initialProfile.urlString)
            guard refreshGeneration == startGen,
                  serverStore.activeProfileID == initialProfile.id,
                  !isLocked else {
                return
            }
            if case .success(let info) = probeResult,
               info.kind != .unknown,
               let current = serverStore.profile(id: initialProfile.id),
               current.urlString == initialProfile.urlString {
                serverStore.updateProbeMetadata(id: initialProfile.id, kind: info.kind, version: info.version)
                syncSharedServerSnapshot()
                profile = serverStore.profile(id: initialProfile.id) ?? initialProfile
            } else {
                profile = initialProfile
            }
        } else {
            profile = initialProfile
        }

        await syncSessionCookie(for: profile)

        let outcome = await summaryClient.fetchSummaryOutcome(
            for: profile,
            previous: summarySnapshot,
            includeCIStatus: true
        )
        guard refreshGeneration == startGen, serverStore.activeProfileID == profile.id, !isLocked else {
            if isLocked {
                let lockedSnap = WidgetSummaryMapper.locked(profile: nil)
                summarySnapshot = lockedSnap
                try? widgetSnapshotStore.save(lockedSnap)
                reloadWidgets()
            }
            return
        }
        summarySnapshot = outcome.snapshot

        if outcome.snapshot.reachability == .online || outcome.snapshot.reachability == .degraded {
            persistSharedWidgetSnapshot(outcome.snapshot, for: profile, isAuthenticated: true)
            if !isAuthenticated {
                isAuthenticated = true
                fastPathRouter.handleAuthenticatedChanged(true)
                lastAuthenticatedProfileID = profile.id
                authLoginSequence &+= 1
            }
            handoffManager.setConnected(true)
            handoffManager.setAuthenticated(true)
            floatingMonitor.setAuthenticated(true)
            remotePushManager.setAuthenticated(true, for: profile)
            async let hostsTask: [MacMenuBarHostRow] = fetchHubHostRows(for: profile)
            async let inboxTask: Void = attentionInboxStore.refresh(for: profile)
            let fetchedHosts = await hostsTask
            _ = await inboxTask
            guard refreshGeneration == startGen, serverStore.activeProfileID == profile.id else {
                return
            }
            hubHosts = fetchedHosts
            fleetSyncTick &+= 1
            floatingMonitor.applySummary(
                snapshot: outcome.snapshot,
                livePendingApprovals: attentionInboxStore.approvals.count,
                liveFailedCI: attentionInboxStore.ciFailures.count
            )
            announceBackgroundSpokenCueTransitions()
            await refreshEntityCacheIfStale(for: profile)
            await flushOfflineCaptures(for: profile)
            await offlineNotesStore.flushStudySyncQueue(for: profile, isLocked: isLocked)
            await meetingRecorder.uploadAllPending(for: profile, isLocked: isLocked)
        } else if outcome.snapshot.reachability == .offline {
            persistSharedWidgetSnapshot(outcome.snapshot, for: profile, isAuthenticated: isAuthenticated)
            handoffManager.setConnected(false)
            floatingMonitor.applySummary(snapshot: outcome.snapshot)
        } else if outcome.snapshot.reachability == .unauthenticated {
            let fallbackCookie = profile.origin.flatMap { keychain.load(for: $0)?.cookieHeader }
            remotePushManager.setAuthenticated(false, for: profile, fallbackCookieHeader: fallbackCookie)
            if let origin = profile.origin {
                keychain.delete(for: origin)
            }
            widgetThrottleStore.clear()
            persistSharedWidgetSnapshot(outcome.snapshot, for: profile, isAuthenticated: false)
            if isAuthenticated {
                isAuthenticated = false
                authLogoutSequence &+= 1
                memoryWipeSequence &+= 1
            }
            pendingShellPresentation = nil
            stagedMovedTabPayloads.removeAll()
            MacChatImageCache.shared.wipeAll()
            MacSandboxedRichRenderer.shared.wipeAll()
            NativePromptAutocompleteSharedCache.shared.clearAll()
            MacQuickLookPresenter.shared.cancelAndDismissAll(reason: .dismissed)
            spokenCues.setAuthenticated(false)
            spokenCueEventDetector.reset()
            entityCacheStore.clear(forProfileID: profile.id)
            spotlightManager.handleLogout(for: profile)
            handoffManager.setAuthenticated(false)
            floatingMonitor.setAuthenticated(false)
            summaryManager.clearAll()
            lastEntityCacheRefreshAt = nil
            hubHosts = []
            attentionInboxStore.setAuthenticated(false)
            notesTreePreferences.wipeServer(serverID: profile.id)
            lastUsedHostStore.clearHostID(forServerID: profile.id)
        }
        refreshCaptureCounts()
    }

    private func fetchHubHostRows(for profile: ServerProfile) async -> [MacMenuBarHostRow] {
        guard profile.kind == .hub,
              let baseURL = profile.url,
              let originGuard = OriginGuard(allowedURLString: profile.urlString),
              let cookieHeader = await cookieProvider.cookieHeader(for: baseURL),
              !cookieHeader.isEmpty,
              let req = WidgetSummaryClient.makeRequest(for: profile, cookieHeader: cookieHeader) else {
            return []
        }
        do {
            let (data, http) = try await transport.data(for: req, originGuard: originGuard)
            guard (200...299).contains(http.statusCode) else { return [] }
            return MacHubHostSummaryDecoder.decodeHosts(from: data)
        } catch {
            return []
        }
    }

    // MARK: - Explicit Approval Resolution (NEVER Auto-Approves)

    /// Submits an Allow or Deny decision strictly on explicit user click in `MacMenuBarView`.
    @discardableResult
    public func resolveApproval(
        itemID: String,
        decision: AttentionApprovalDecision,
        explicitUserAction: Bool
    ) async -> AttentionApprovalActionOutcome {
        guard !isLocked, AppLockPolicy.allows(chromeAction: decision == .allow ? .approvalAllow : .approvalDeny, isLocked: isLocked) else {
            return .deniedWhileLocked
        }
        guard explicitUserAction else {
            return .requiresExplicitUserAction
        }
        let targetProfile = serverStore.activeProfile
        let outcome = await attentionInboxStore.resolveApproval(
            itemID: itemID,
            decision: decision,
            explicitUserAction: true,
            profile: targetProfile
        )
        switch outcome {
        case .resolved(let approvalID, _), .alreadyResolved(let approvalID):
            if let targetProfile {
                NotificationCenter.default.post(
                    name: .pocketAgentMacAttentionAction,
                    object: MacScopedAttentionAction(
                        profileID: targetProfile.id,
                        payload: AttentionInboxWebEventPayload(kind: .approvalResolved, approvalId: approvalID)
                    )
                )
            }
            await refreshAll()
        case .requiresInApp(let route):
            openRouteInWindow(route, preferNewWindow: false, forProfile: targetProfile)
        case .needsReauth:
            openMainWindow()
        case .deniedWhileLocked, .requiresExplicitUserAction, .notPending, .staleGeneration, .failed:
            break
        }
        return outcome
    }

    @discardableResult
    public func sendCIFailureToAgent(itemID: String) async -> AttentionCISendOutcome {
        guard !isLocked else { return .deniedWhileLocked }
        let targetProfile = serverStore.activeProfile
        let outcome = await attentionInboxStore.sendCIFailure(
            itemID: itemID,
            profile: targetProfile
        )
        if case .sent(let watchID, _, let route) = outcome {
            if let targetProfile {
                NotificationCenter.default.post(
                    name: .pocketAgentMacAttentionAction,
                    object: MacScopedAttentionAction(
                        profileID: targetProfile.id,
                        payload: AttentionInboxWebEventPayload(kind: .ciFailureSent, watchId: watchID)
                    )
                )
            }
            openRouteInWindow(route, preferNewWindow: false, forProfile: targetProfile)
        }
        return outcome
    }

    // MARK: - Session Cookies & Lifecycle Wipes

    public func syncSessionCookie(for profile: ServerProfile) async {
        guard let url = profile.url, let origin = profile.origin else { return }
        let allCookies = await WKWebsiteDataStore.default().httpCookieStore.allCookies()
        let matched = NativePushCookieFilter.matchingSessionCookies(from: allCookies, for: url)
        guard !matched.isEmpty,
              let header = HTTPCookie.requestHeaderFields(with: matched)["Cookie"] else {
            return
        }
        let earliestExpiry = matched.compactMap(\.expiresDate).min()
        keychain.save(cookieHeader: header, for: origin, expiresAt: earliestExpiry)
    }

    public func handleAuthenticationChanged(_ authenticated: Bool, for profile: ServerProfile?) {
        let affectsActiveProfile = (profile == nil) || (profile?.id == serverStore.activeProfileID)
        if !authenticated {
            if affectsActiveProfile {
                isAuthenticated = false
            }
            authLogoutSequence &+= 1
            memoryWipeSequence &+= 1
            pendingShellPresentation = nil
            stagedMovedTabPayloads.removeAll()
            clearAllRegisteredWindowCapabilities()
            keyWindowTabCapabilities = .empty
            keyWindowToolbarMenuCapabilities = .empty
            MacChatImageCache.shared.wipeAll()
            MacSandboxedRichRenderer.shared.wipeAll()
            NativePromptAutocompleteSharedCache.shared.clearAll()
            MacQuickLookPresenter.shared.cancelAndDismissAll(reason: .dismissed)
            if let profile {
                notesTreePreferences.wipeServer(serverID: profile.id)
                lastUsedHostStore.clearHostID(forServerID: profile.id)
            } else {
                notesTreePreferences.wipeAll()
                lastUsedHostStore.clearAll()
            }
        }
        guard let profile else { return }
        if authenticated {
            if affectsActiveProfile {
                isAuthenticated = true
            }
            let expectedProfileID = profile.id
            spokenCues.setAuthenticated(true)
            spotlightManager.handleLogin(for: profile, isLocked: isLocked)
            handoffManager.setAuthenticated(true)
            floatingMonitor.setAuthenticated(true)
            commandPaletteState.handleLogin(serverID: profile.id.uuidString)
            offlineNotesStore.handleLogin(for: profile)
            Task { @MainActor [weak self] in
                guard let self else { return }
                await self.syncSessionCookie(for: profile)
                guard !self.isLocked else { return }
                if self.serverStore.activeProfileID == expectedProfileID {
                    guard self.isAuthenticated else { return }
                    self.fastPathRouter.handleAuthenticatedChanged(true)
                }
                self.lastAuthenticatedProfileID = expectedProfileID
                self.authLoginSequence &+= 1
                self.remotePushManager.setAuthenticated(true, for: profile)
                await self.refreshCaptureHints(for: profile)
                await self.refreshEntityCache(for: profile)
                await self.offlineNotesStore.flushStudySyncQueue(for: profile, isLocked: self.isLocked)
                await self.meetingRecorder.uploadAllPending(for: profile, isLocked: self.isLocked)
                await self.refreshAll()
            }
        } else {
            refreshGeneration &+= 1
            if affectsActiveProfile {
                fastPathRouter.handleAuthenticatedChanged(false)
            }
            let fallbackCookie = profile.origin.flatMap { keychain.load(for: $0)?.cookieHeader }
            remotePushManager.setAuthenticated(false, for: profile, fallbackCookieHeader: fallbackCookie)
            if let origin = profile.origin {
                keychain.delete(for: origin)
            }
            spokenCues.setAuthenticated(false)
            spokenCueEventDetector.reset()
            entityCacheStore.clear(forProfileID: profile.id)
            spotlightManager.handleLogout(for: profile)
            handoffManager.setAuthenticated(false)
            floatingMonitor.setAuthenticated(false)
            summaryManager.clearAll()
            lastEntityCacheRefreshAt = nil
            keepAwakeManager.handleLogout(profileID: profile.id)
            diagnosticsHealthTracker.remove(for: profile.id)
            attentionInboxStore.setAuthenticated(false)
            commandPaletteState.handleLogout(serverID: profile.id.uuidString)
            offlineNotesStore.handleLogout(for: profile)
            hubHosts = []
            let nextSnap = MacSharedWidgetSyncPlanner.snapshotToPersist(
                candidate: nil,
                activeProfile: profile,
                isLocked: isLocked,
                isAuthenticated: false
            )
            summarySnapshot = nextSnap
            if affectsActiveProfile {
                widgetThrottleStore.clear()
                try? widgetSnapshotStore.save(nextSnap)
                reloadWidgets()
            }
        }
    }

    public func selectServer(id: UUID) {
        guard !isLocked else { return }
        let previousID = serverStore.activeProfileID
        let previousProfile = previousID.flatMap { serverStore.profile(id: $0) }
        let previousCookie = previousProfile?.origin.flatMap { keychain.load(for: $0)?.cookieHeader }
        guard serverStore.select(id: id) else { return }
        if let previousID, previousID != id {
            refreshGeneration &+= 1
            memoryWipeSequence &+= 1
            pendingShellPresentation = nil
            stagedMovedTabPayloads.removeAll()
            clearAllRegisteredWindowCapabilities()
            keyWindowTabCapabilities = .empty
            keyWindowToolbarMenuCapabilities = .empty
            MacChatImageCache.shared.wipeAll()
            MacSandboxedRichRenderer.shared.wipeAll()
            NativePromptAutocompleteSharedCache.shared.clearAll()
            MacQuickLookPresenter.shared.cancelAndDismissAll(reason: .dismissed)
            isAuthenticated = true
            spokenCues.handleServerSwitched()
            spokenCueEventDetector.reset()
            entityCacheStore.clear(forProfileID: previousID)
            spotlightManager.handleServerSwitched(from: previousID)
            handoffManager.handleServerSwitched()
            floatingMonitor.resetOnServerSwitchOrDelete()
            summaryManager.clearAll()
            lastEntityCacheRefreshAt = nil
            keepAwakeManager.handleServerSwitched(from: previousID)
            diagnosticsHealthTracker.clearAll()
            commandPaletteState.handleServerSwitched(fromServerID: previousID.uuidString)
            attentionInboxStore.handleServerSwitched()
            fastPathRouter.handleServerSwitched()
            hubHosts = []
            summarySnapshot = nil
            widgetSnapshotStore.clear()
            widgetThrottleStore.clear()
        }
        remotePushManager.syncRegistration(
            for: serverStore.activeProfile,
            force: previousID != id,
            previousServerFallbackCookie: previousCookie
        )
        syncSharedServerSnapshot()
        reloadWidgets()
        offlineNotesStore.refresh(for: serverStore.activeProfile)
        refreshCaptureCounts()
        Task { @MainActor [weak self] in
            await self?.refreshAll()
        }
    }

    /// Updates a saved server profile, enforcing `ServerLifecycleCleanupPolicy` on
    /// real origin edits (revoking old-origin mTLS certs and mirrored cookies,
    /// detaching unsent captures rather than silently deleting them).
    @discardableResult
    public func updateServer(
        id: UUID,
        name: String,
        urlString: String,
        kind: ServerKind? = nil,
        lastVersion: String? = nil,
        colorTag: HostColorTag?? = nil
    ) throws -> ServerProfile {
        guard let previous = serverStore.profile(id: id) else {
            throw ServerStoreError.notFound
        }
        let updated = try serverStore.update(
            id: id,
            name: name,
            urlString: urlString,
            kind: kind,
            lastVersion: lastVersion,
            colorTag: colorTag
        )
        let plan = ServerLifecycleCleanupPolicy.planForEdit(previous: previous, updated: updated)
        if plan.hasAnyAction {
            refreshGeneration &+= 1
            memoryWipeSequence &+= 1
            authLogoutSequence &+= 1
            pendingShellPresentation = nil
            stagedMovedTabPayloads.removeAll()
            clearAllRegisteredWindowCapabilities()
            keyWindowTabCapabilities = .empty
            keyWindowToolbarMenuCapabilities = .empty
            MacChatImageCache.shared.wipeAll()
            MacSandboxedRichRenderer.shared.wipeAll()
            NativePromptAutocompleteSharedCache.shared.clearAll()
            MacQuickLookPresenter.shared.cancelAndDismissAll(reason: .dismissed)
            let remaining = serverStore.profiles
            if plan.revokeMTLSIdentity {
                ClientIdentityStore.shared.handleServerOriginChanged(
                    profileID: id,
                    oldOrigin: previous.origin,
                    newOrigin: updated.origin
                )
            }
            if plan.unregisterPushAndLiveActivities {
                let fallbackCookie = previous.origin.flatMap { keychain.load(for: $0)?.cookieHeader }
                remotePushManager.unregister(from: previous, fallbackCookieHeader: fallbackCookie)
            }
            if plan.clearMirroredCookies, let oldOrigin = previous.origin {
                let stillUsed = remaining.contains { $0.origin == oldOrigin }
                if !stillUsed {
                    keychain.delete(for: oldOrigin)
                }
            }
            if plan.detachUnsentDataToPreviousOrigin {
                let detachReason = ServerLifecycleCleanupPolicy.detachedServerReason(
                    previousProfile: previous,
                    mutation: .originChanged
                )
                _ = queueStore.detachItemsFromServer(
                    forProfileID: id,
                    previousProfileName: previous.name,
                    previousOrigin: previous.origin,
                    reason: detachReason
                )
                meetingRecorder.handleServerOriginChanged(previous: previous, updated: updated)
            }
            if plan.clearReadOnlyCaches {
                hintsStore.remove(forProfileID: id)
                entityCacheStore.clear(forProfileID: id)
                spotlightManager.handleServerOriginChanged(previous: previous)
                handoffManager.handleServerSwitched()
                floatingMonitor.resetOnServerSwitchOrDelete()
                summaryManager.clearAll()
                lastEntityCacheRefreshAt = nil
                spokenCues.handleServerSwitched()
                spokenCueEventDetector.reset()
                offlineNotesStore.handleServerOriginChanged(previous: previous, updated: updated)
                notesTreePreferences.wipeServer(serverID: id)
                lastUsedHostStore.clearHostID(forServerID: id)
                commandPaletteState.handleServerSwitched(fromServerID: id.uuidString)
                attentionInboxStore.handleServerSwitched()
                diagnosticsHealthTracker.remove(for: id)
                keepAwakeManager.handleServerSwitched(from: id)
                if let oldOrigin = previous.origin {
                    Task { @MainActor [weak self] in
                        await self?.webCacheManager.evictCache(forOrigin: oldOrigin, remainingProfiles: remaining)
                    }
                }
            }
            if serverStore.activeProfileID == id {
                fastPathRouter.handleServerSwitched()
                hubHosts = []
                summarySnapshot = nil
            }
            if widgetSnapshotStore.load()?.profileID == id {
                widgetSnapshotStore.clear()
                widgetThrottleStore.clear()
            }
            syncSharedServerSnapshot()
            reloadWidgets()
            refreshCaptureCounts()
            Task { @MainActor [weak self] in
                await self?.refreshAll()
            }
        } else {
            if previous.urlString != updated.urlString {
                notesTreePreferences.wipeServer(serverID: id)
                lastUsedHostStore.clearHostID(forServerID: id)
            }
            syncSharedServerSnapshot()
            reloadWidgets()
            spotlightManager.syncServerProfiles(serverStore.profiles)
        }
        return updated
    }

    public func deleteServer(id: UUID) {
        guard !isLocked else { return }
        guard let profile = serverStore.profile(id: id) else { return }
        let wasActive = (serverStore.activeProfileID == id)
        let oldOrigin = profile.origin
        refreshGeneration &+= 1
        authLogoutSequence &+= 1
        memoryWipeSequence &+= 1
        pendingShellPresentation = nil
        stagedMovedTabPayloads.removeAll()
        clearAllRegisteredWindowCapabilities()
        keyWindowTabCapabilities = .empty
        keyWindowToolbarMenuCapabilities = .empty
        MacChatImageCache.shared.wipeAll()
        MacSandboxedRichRenderer.shared.wipeAll()
        NativePromptAutocompleteSharedCache.shared.clearAll()
        MacQuickLookPresenter.shared.cancelAndDismissAll(reason: .dismissed)
        let fallbackCookie = oldOrigin.flatMap { keychain.load(for: $0)?.cookieHeader }
        remotePushManager.unregister(from: profile, fallbackCookieHeader: fallbackCookie)
        if let oldOrigin {
            let stillUsed = serverStore.profiles.contains { $0.id != id && $0.origin == oldOrigin }
            if !stillUsed {
                keychain.delete(for: oldOrigin)
            }
        }
        ClientIdentityStore.shared.handleServerDeleted(profile)
        // Follow ServerLifecycleCleanupPolicy: keep unsent captures detached to the
        // removed server's origin rather than silently deleting them on server delete.
        let detachReason = ServerLifecycleCleanupPolicy.detachedServerReason(
            previousProfile: profile,
            mutation: .deleted
        )
        _ = queueStore.detachItemsFromServer(
            forProfileID: id,
            previousProfileName: profile.name,
            previousOrigin: profile.origin,
            reason: detachReason
        )
        meetingRecorder.handleServerDeleted(profile)
        hintsStore.remove(forProfileID: id)
        entityCacheStore.clear(forProfileID: id)
        spotlightManager.handleServerDeleted(profile)
        handoffManager.handleServerDeleted(profile)
        floatingMonitor.resetOnServerSwitchOrDelete()
        summaryManager.clearAll()
        lastEntityCacheRefreshAt = nil
        spokenCues.handleServerDeleted()
        spokenCueEventDetector.reset()
        offlineNotesStore.handleServerDeleted(profile)
        notesTreePreferences.wipeServer(serverID: id)
        lastUsedHostStore.clearHostID(forServerID: id)
        diagnosticsHealthTracker.remove(for: id)
        commandPaletteState.handleServerDeleted(serverID: id.uuidString)
        attentionInboxStore.handleServerDeleted()
        // Record iCloud deletion tombstone before removing from `serverStore` so the
        // `$profiles` Combine push publishes the tombstone atomically without the profile.
        iCloudSyncManager.recordProfileDeleted(id: id, pushImmediately: false)
        serverStore.delete(id: id)
        let remaining = serverStore.profiles
        remotePushManager.syncRegistration(for: serverStore.activeProfile)
        keepAwakeManager.handleServerDeleted(
            profileID: id,
            wasActiveProfile: wasActive,
            remainingProfilesEmpty: remaining.isEmpty
        )
        if wasActive {
            fastPathRouter.handleServerDeleted(remainingEmpty: remaining.isEmpty)
            hubHosts = []
            summarySnapshot = nil
        }
        if remaining.isEmpty {
            notesTreePreferences.wipeAll()
            lastUsedHostStore.clearAll()
        }
        if widgetSnapshotStore.load()?.profileID == id || remaining.isEmpty {
            widgetSnapshotStore.clear()
            widgetThrottleStore.clear()
        }
        syncSharedServerSnapshot()
        reloadWidgets()
        offlineNotesStore.refresh(for: serverStore.activeProfile)
        refreshCaptureCounts()
        Task { @MainActor [weak self] in
            await self?.webCacheManager.evictCache(forOrigin: oldOrigin, remainingProfiles: remaining)
            await self?.refreshAll()
        }
    }

    // MARK: - Command Palette In-Memory Index

    public func syncCommandPaletteItems(_ request: CommandPaletteSyncRequest, for profile: ServerProfile) {
        commandPaletteState.receiveSync(request, forServerID: profile.id.uuidString)
    }

    public func searchCommandPalette(query: String) -> [CommandPaletteItem] {
        guard !isLocked else { return [] }
        var candidates: [CommandPaletteItem] = []

        // Built-in macOS quick actions
        candidates.append(CommandPaletteItem(
            id: CommandPaletteBuiltInAction.globalSearch.itemID,
            kind: .action,
            title: CommandPaletteBuiltInAction.globalSearch.title,
            subtitle: CommandPaletteBuiltInAction.globalSearch.subtitle,
            route: "#/",
            builtInAction: .globalSearch
        ))
        candidates.append(CommandPaletteItem(
            id: CommandPaletteBuiltInAction.quickCapture.itemID,
            kind: .action,
            title: "Quick Capture",
            subtitle: "Note, clipboard clip, or voice memo (\(hotkeyConfiguration.quickCapture.displayString))",
            route: "#/",
            builtInAction: .quickCapture
        ))
        candidates.append(CommandPaletteItem(
            id: CommandPaletteBuiltInAction.openApprovals.itemID,
            kind: .action,
            title: "Open Agents & Approvals",
            subtitle: "Review running agents and pending approvals",
            route: serverStore.activeProfile?.kind == .hub ? "#/hub/agents" : "#/agents",
            builtInAction: .openApprovals
        ))
        candidates.append(CommandPaletteItem(
            id: CommandPaletteBuiltInAction.newWindow.itemID,
            kind: .action,
            title: "New PocketAgent Window",
            subtitle: "Open another PocketAgent window (⌘N)",
            route: "#/",
            builtInAction: .newWindow
        ))
        candidates.append(CommandPaletteItem(
            id: CommandPaletteBuiltInAction.switchServer.itemID,
            kind: .action,
            title: "Switch Server",
            subtitle: "Switch or add a PocketAgent server (⌘⇧S)",
            route: "#/",
            builtInAction: .switchServer
        ))
        if offlineNotesStore.isEnabled {
            candidates.append(CommandPaletteItem(
                id: CommandPaletteBuiltInAction.openOfflineReader.itemID,
                kind: .action,
                title: CommandPaletteBuiltInAction.openOfflineReader.title,
                subtitle: CommandPaletteBuiltInAction.openOfflineReader.subtitle,
                route: "#/",
                builtInAction: .openOfflineReader
            ))
        }

        // Saved servers
        for profile in serverStore.profiles {
            let isCurrent = profile.id == serverStore.activeProfileID
            candidates.append(CommandPaletteItem(
                id: "server:\(profile.id.uuidString.lowercased())",
                kind: .server,
                title: profile.name,
                subtitle: isCurrent ? "\(profile.kind.displayName) · Active" : profile.kind.displayName,
                route: "#/",
                serverProfileID: profile.id
            ))
        }

        // Active Hub hosts from live menu-bar summary
        for host in hubHosts {
            candidates.append(CommandPaletteItem(
                id: "host:\(host.id)",
                kind: .host,
                title: host.label,
                subtitle: host.isHealthy ? "\(host.runningAgents) running" : "Offline",
                route: host.route
            ))
        }

        // Strictly in-memory web-synced items (sessions, notes, agents)
        if let activeID = serverStore.activeProfileID {
            let webItems = commandPaletteState.visibleItems(forServerID: activeID.uuidString)
            let existingIDs = Set(candidates.map(\.id))
            for item in webItems where !existingIDs.contains(item.id) {
                candidates.append(item)
            }
        }

        return CommandPaletteFuzzyMatcher.rank(items: candidates, query: query).map(\.item)
    }

    // MARK: - Offline Capture Queue & Hints

    public func refreshCaptureCounts() {
        let counts = queueStore.scopedCounts(forActiveProfileID: serverStore.activeProfileID)
        pendingCaptureCount = counts.activePending
        failedCaptureCount = counts.activeFailed
    }

    public func flushOfflineCaptures(for profile: ServerProfile? = nil) async {
        guard !isLocked else { return }
        guard let targetProfile = profile ?? serverStore.activeProfile, !isFlushingCaptures else {
            return
        }
        guard queueStore.pendingCount(forProfileID: targetProfile.id) > 0 else {
            refreshCaptureCounts()
            return
        }
        isFlushingCaptures = true
        defer {
            isFlushingCaptures = false
            refreshCaptureCounts()
        }
        let captureTransport = URLSessionCaptureTransport(session: session, cookieProvider: cookieProvider)
        let flusher = CaptureQueueFlusher(store: queueStore, transport: captureTransport)
        let report = await flusher.flush(for: targetProfile)
        if report.succeeded > 0 || report.deduplicated > 0 {
            let synced = report.succeeded + report.deduplicated
            lastFlushMessage = "Synced \(synced) queued \(synced == 1 ? "capture" : "captures")."
        } else if report.pausedForAuth {
            lastFlushMessage = "Sign in to sync pending captures."
        } else if report.pausedForOffline {
            lastFlushMessage = "Offline — pending captures will retry automatically."
        }
    }

    public func refreshCaptureHints(for profile: ServerProfile) async {
        guard !isLocked else { return }
        guard let baseURL = profile.url,
              let originGuard = OriginGuard(allowedURLString: profile.urlString),
              let cookieHeader = await cookieProvider.cookieHeader(for: baseURL),
              !cookieHeader.isEmpty else {
            return
        }

        var hints = hintsStore.load(forProfileID: profile.id) ?? SharedCaptureHints(profileID: profile.id)
        let redirectGuard = SameOriginRedirectDelegate(originGuard: originGuard)

        if profile.kind == .hub,
           let hostReq = CaptureRequestBuilder.listHubHostsRequest(
               baseURLString: profile.urlString,
               cookieHeader: cookieHeader
           ),
           let (data, resp) = try? await session.data(for: hostReq, delegate: redirectGuard),
           !redirectGuard.didBlockCrossOriginRedirect,
           let http = resp as? HTTPURLResponse,
           (200...299).contains(http.statusCode) {
            struct HostsEnv: Decodable { let hosts: [SharedHostHint] }
            if let parsed = try? JSONDecoder().decode(HostsEnv.self, from: data) {
                hints.hosts = parsed.hosts.filter(\.enabled)
            }
        }

        let hostIDs: [String?] = profile.kind == .hub
            ? (hints.hosts.isEmpty ? [nil] : hints.hosts.map { Optional($0.id) })
            : [nil]

        for hostID in hostIDs.prefix(8) {
            guard let vaultReq = CaptureRequestBuilder.listVaultsRequest(
                baseURLString: profile.urlString,
                hostID: hostID,
                cookieHeader: cookieHeader
            ),
            let (data, resp) = try? await session.data(for: vaultReq, delegate: redirectGuard),
            !redirectGuard.didBlockCrossOriginRedirect,
            let http = resp as? HTTPURLResponse,
            (200...299).contains(http.statusCode) else {
                continue
            }
            struct VaultsEnv: Decodable { let vaults: [SharedVaultHint] }
            if let parsed = try? JSONDecoder().decode(VaultsEnv.self, from: data) {
                let key = hostID ?? SharedCaptureHints.defaultHostKey
                hints.vaultsByHost[key] = parsed.vaults
            }
        }

        hints.updatedAt = Date()
        try? hintsStore.save(hints)
    }

    public func refreshEntityCache(for profile: ServerProfile) async {
        guard !isLocked else { return }
        let targetID = profile.id
        let refresher = PocketAgentEntityRefresher(
            store: entityCacheStore,
            transport: transport,
            cookieProvider: cookieProvider,
            lockChecker: MacAppLockRuntimeTracker.shared
        )
        let snapshot = await refresher.refresh(
            for: profile,
            isStillActive: { !MacAppLockRuntimeTracker.shared.isLockedForHeadlessExecution() }
        )
        if serverStore.activeProfileID != targetID {
            entityCacheStore.clear(forProfileID: targetID)
        } else if snapshot != nil {
            lastEntityCacheRefreshAt = Date()
            lastEntityCacheProfileID = targetID
        }
    }

    public func refreshEntityCacheIfStale(for profile: ServerProfile, maxAgeSeconds: TimeInterval = 120) async {
        guard !isLocked else { return }
        if lastEntityCacheProfileID == profile.id,
           let last = lastEntityCacheRefreshAt,
           Date().timeIntervalSince(last) < maxAgeSeconds {
            return
        }
        await refreshEntityCache(for: profile)
    }

    // MARK: - Opt-In System Integrations (CoreSpotlight, Handoff, Floating Mini-Monitor, On-Device Summaries)

    public func setSpotlightEnabled(_ enabled: Bool) {
        guard !isLocked || !enabled else { return }
        spotlightManager.setEnabled(enabled, profiles: serverStore.profiles, isLocked: isLocked)
    }

    public func wipeSpotlightIndex() {
        spotlightManager.wipeAll(extraProfiles: serverStore.profiles)
    }

    public func setHandoffEnabled(_ enabled: Bool) {
        guard !isLocked || !enabled else { return }
        handoffManager.setEnabled(enabled)
    }

    public func setFloatingMonitorEnabled(_ enabled: Bool) {
        guard !isLocked || !enabled else { return }
        floatingMonitor.setFeatureEnabled(enabled, isLocked: isLocked)
    }

    public func setOnDeviceSummaryEnabled(_ enabled: Bool) {
        guard !isLocked || !enabled else { return }
        summaryManager.setEnabled(enabled, isLocked: isLocked)
    }

    public func updateHandoffRoute(profile: ServerProfile?, currentURL: URL?) {
        guard !isLocked, isAuthenticated, networkObserver.isOnline else {
            handoffManager.invalidate()
            return
        }
        if let profile, let currentURL {
            lastRouteStore.record(url: currentURL, for: profile.id)
        }
        handoffManager.updateRoute(profile: profile, currentURL: currentURL)
    }

    // MARK: - Shared App Group & WidgetKit Mirroring (PA-428)

    /// Mirrors non-secret `ServerProfile` metadata & mTLS profile flags into
    /// `shared-servers.json` for `PocketAgentMacWidgetsExtension` and
    /// `PocketAgentMacShareExtension` (never cookies, tokens, logs, or transcripts).
    ///
    /// Pass explicit `profiles` and `activeProfileID` when invoked from Combine
    /// `@Published` `willSet` sinks so post-change values are always persisted.
    public func syncSharedServerSnapshot(
        profiles explicitProfiles: [ServerProfile]? = nil,
        activeProfileID explicitActiveProfileID: UUID?? = nil
    ) {
        let profiles = explicitProfiles ?? serverStore.profiles
        let activeID = explicitActiveProfileID ?? serverStore.activeProfileID
        let mtlsProfileIDs = Set(
            profiles
                .filter { ClientIdentityStore.shared.metadata(forProfileID: $0.id) != nil }
                .map(\.id)
        )
        _ = MacSharedServerSnapshotSync.persist(
            profiles: profiles,
            activeProfileID: activeID,
            mtlsProfileIDs: mtlsProfileIDs,
            store: serverSnapshotStore
        )
        if profiles.isEmpty {
            keychain.deleteAll()
            widgetThrottleStore.clear()
            let emptySnap = isLocked
                ? WidgetSummaryMapper.locked(profile: nil)
                : WidgetSummaryMapper.unconfigured()
            try? widgetSnapshotStore.save(emptySnap)
        }
    }

    /// Mirrors non-secret App Lock status into `app-lock-state.json` so extensions
    /// fail closed immediately whenever App Lock is active (or file is corrupt).
    public func syncSharedAppLockState(isEnabled: Bool, isLocked: Bool) {
        try? appLockStateStore.save(
            SharedAppLockState(isEnabled: isEnabled, isLocked: isLocked)
        )
    }

    /// Persists fail-closed locked state & counts-hidden widget snapshot when the app
    /// quits with App Lock enabled, then reloads PaidRelease widget timelines (PA-428).
    public func handleApplicationWillTerminate() {
        if MacSharedAppLockLifecycle.persistLockedOnTermination(
            isAppLockEnabled: appLock.isEnabled,
            paths: container.paths
        ) {
            reloadWidgets()
        }
    }

    private func persistSharedWidgetSnapshot(
        _ candidate: WidgetSummarySnapshot,
        for profile: ServerProfile,
        isAuthenticated: Bool
    ) {
        let safeSnap = MacSharedWidgetSyncPlanner.snapshotToPersist(
            candidate: candidate,
            activeProfile: profile,
            isLocked: isLocked,
            isAuthenticated: isAuthenticated
        )
        try? widgetSnapshotStore.save(safeSnap)
        reloadWidgets()
    }

    /// Consumes a fresh allowlisted deep link written by a macOS 14 widget button
    /// fallback (`SharedPendingLaunchStore`) and forwards it to `PocketAgentMacApp`
    /// where `DeferredUnlockBuffer` enforces App Lock.
    public func consumePendingWidgetLaunchIfAny() {
        guard let url = pendingLaunchStore.consumeIfFresh() else { return }
        onConsumePendingLaunch?(url)
    }

    /// Reloads Desktop & Notification Center WidgetKit timelines strictly on
    /// `PaidRelease` builds (`PocketAgentMacPaid`). Strict no-op on free `PocketAgentMac`.
    public func reloadWidgets() {
        #if PAID_RELEASE && canImport(WidgetKit)
        WidgetCenter.shared.reloadTimelines(ofKind: MacPaidExtensionIdentifiers.statusWidgetKind)
        WidgetCenter.shared.reloadAllTimelines()
        #endif
    }

    /// Central entry point for incoming CoreSpotlight, Handoff, and window-launch
    /// `NSUserActivity` handoffs (invoked from `NSApplicationDelegate` and SwiftUI
    /// `.onContinueUserActivity`, with short-window deduplication).
    @discardableResult
    public func handleContinueUserActivity(_ activity: NSUserActivity) -> Bool {
        let now = Date()
        if lastHandledUserActivity === activity,
           let prev = lastHandledUserActivityAt,
           now.timeIntervalSince(prev) < 1.5 {
            return true
        }
        lastHandledUserActivity = activity
        lastHandledUserActivityAt = now

        if activity.activityType == HandoffConstants.activityType {
            guard case .success(let target) = DeepLinkRouter.parseHandoffActivity(
                activity,
                savedProfiles: serverStore.profiles
            ) else {
                return false
            }
            switch deferredUnlockBuffer.enqueue(.handoffActivity(target), isLocked: isLocked) {
            case .allow:
                applyHandoffTarget(target)
            case .deferUntilUnlocked:
                openMainWindow()
            case .deny:
                break
            }
            return true
        }

        if activity.activityType == SpotlightConstants.searchableItemActionType {
            guard let target = DeepLinkRouter.parseSpotlightActivity(activity) else {
                return false
            }
            switch deferredUnlockBuffer.enqueue(.spotlightActivity(target), isLocked: isLocked) {
            case .allow:
                applySpotlightTarget(target)
            case .deferUntilUnlocked:
                openMainWindow()
            case .deny:
                break
            }
            return true
        }

        if activity.activityType == WindowLaunchRequest.activityType,
           let req = WindowLaunchRequest.from(userActivity: activity) {
            switch deferredUnlockBuffer.enqueue(.userActivity(req), isLocked: isLocked) {
            case .allow:
                openMainWindow(request: req)
            case .deferUntilUnlocked:
                openMainWindow()
            case .deny:
                break
            }
            return true
        }

        return false
    }

    /// Re-validates a Handoff target against saved `ServerStore` profiles via `OriginGuard`
    /// (protection against edits/deletions while locked) and opens its route cleanly.
    public func applyHandoffTarget(_ target: HandoffActivityTarget) {
        guard !isLocked else { return }
        guard let matching = serverStore.profiles.first(where: { profile in
            profile.id == target.serverProfileID
                && OriginGuard(allowedURLString: profile.urlString)?
                    .isSameOriginNavigation(url: target.webpageURL) == true
        }) else {
            return
        }
        if matching.id != serverStore.activeProfileID {
            selectServer(id: matching.id)
        }
        let ctx = DeepLinkContext(serverKind: matching.kind)
        guard let resolved = DeepLinkRouter.resolve(handoffTarget: target, context: ctx) else {
            openMainWindow()
            return
        }
        applyResolvedHashRoute(
            resolved.resolvedRoute.hashRoute,
            preferNewWindow: resolved.resolvedRoute.prefersNewWindowOnIPad,
            for: matching
        )
    }

    /// Re-validates a CoreSpotlight target against saved `ServerStore` profiles and opens its route.
    public func applySpotlightTarget(_ target: SpotlightActivityTarget) {
        guard !isLocked else { return }
        guard let matching = serverStore.profiles.first(where: {
            $0.id.uuidString.lowercased() == target.serverID.lowercased()
        }) else {
            return
        }
        if matching.id != serverStore.activeProfileID {
            selectServer(id: matching.id)
        }
        let ctx = DeepLinkContext(serverKind: matching.kind)
        guard let resolved = DeepLinkRouter.resolve(spotlightTarget: target, context: ctx) else {
            openMainWindow()
            return
        }
        applyResolvedHashRoute(
            resolved.resolvedRoute.hashRoute,
            preferNewWindow: resolved.resolvedRoute.prefersNewWindowOnIPad,
            for: matching
        )
    }

    private func applyResolvedHashRoute(
        _ hashRoute: String,
        preferNewWindow: Bool,
        for profile: ServerProfile
    ) {
        guard !isLocked else { return }
        if hashRoute.isEmpty || hashRoute == "#/" {
            openMainWindow()
            return
        }
        if fastPathRouter.isFastPathEnabled,
           let parsedNote = MacNotesPolicy.parseNotesHashRoute(hashRoute),
           parsedNote.canOpenNatively {
            openNotesInWindow(MacNotesOpenRequest(
                vaultID: parsedNote.vaultID,
                hostID: parsedNote.hostID,
                notePath: parsedNote.notePath,
                openTodayDailyNote: parsedNote.isDailyNoteQuery
            ))
            return
        }
        if fastPathRouter.isFastPathEnabled,
           let parsedBrowser = MacBrowserPolicy.parseBrowserHashRoute(hashRoute) {
            openSharedBrowserInWindow(parsedBrowser.openRequest, hostID: parsedBrowser.hostID)
            return
        }
        openRouteInWindow(hashRoute, preferNewWindow: preferNewWindow, forProfile: profile)
    }

    private func announceBackgroundSpokenCueTransitions() {
        let approvals = attentionInboxStore.approvals.map { item in
            (id: item.id, hostLabel: item.hostLabel)
        }
        let failedCIIDs = Set(attentionInboxStore.ciFailures.map(\.id))
        let cues = spokenCueEventDetector.ingest(
            approvals: approvals,
            failedCIWatchIDs: failedCIIDs,
            isAuthenticated: isAuthenticated
        )
        for request in cues {
            spokenCues.announce(
                request,
                isLocked: isLocked,
                isAuthenticated: isAuthenticated
            )
        }
    }

    // MARK: - Global Hotkey Configuration

    @discardableResult
    public func updateHotkeyEnabled(_ enabled: Bool) -> Bool {
        var next = hotkeyConfiguration
        next.isEnabled = enabled
        return applyHotkeyConfiguration(next, persist: true)
    }

    @discardableResult
    public func updateHotkeyShortcut(rawInput: String, for action: MacHotkeyAction) -> Bool {
        switch MacHotkeyShortcut.parse(rawInput) {
        case .failure(let error):
            hotkeyErrorMessage = error.localizedDescription
            return false
        case .success(let shortcut):
            var next = hotkeyConfiguration
            if let conflict = next.setShortcut(shortcut, for: action) {
                hotkeyErrorMessage = conflict.localizedDescription
                return false
            }
            return applyHotkeyConfiguration(next, persist: true)
        }
    }

    public func resetHotkeysToDefaults() {
        var defaults = MacHotkeyConfiguration.default
        defaults.isEnabled = hotkeyConfiguration.isEnabled
        _ = applyHotkeyConfiguration(defaults, persist: true)
    }

    @discardableResult
    private func applyHotkeyConfiguration(_ config: MacHotkeyConfiguration, persist: Bool) -> Bool {
        if let validationError = MacHotkeyValidator.validateAssignments(config.assignments) {
            hotkeyErrorMessage = validationError.localizedDescription
            return false
        }
        hotkeyConfiguration = config
        if persist {
            hotkeyConfigStore.save(config)
        }
        hotkeyErrorMessage = hotkeyManager.apply(configuration: config)
        return hotkeyErrorMessage == nil
    }

    // MARK: - Explicit Shell Window Registry & Profile-Aware Navigation

    func registerShellWindow(
        id: UUID,
        window: NSWindow,
        profileID: UUID?,
        isBreakout: Bool,
        onNavigate: @escaping @MainActor (NativeNavigateEventPayload, URL?, UUID) -> Void,
        onShowServerSwitcher: @escaping @MainActor () -> Void,
        onPresentShell: @escaping @MainActor (MacPendingShellPresentation) -> Void
    ) {
        pruneClosedShellWindows()
        let existingSeq = registeredShellWindows[id]?.focusSequence ?? 0
        let seq: UInt64
        if existingSeq > 0 {
            seq = existingSeq
        } else {
            focusClock &+= 1
            seq = focusClock
        }
        if isLocked {
            window.title = WindowTitleConstants.defaultTitle
            window.subtitle = ""
        }
        let existingCaps = registeredShellWindows[id]?.tabCapabilities ?? .empty
        let existingToolbarCaps = registeredShellWindows[id]?.toolbarMenuCapabilities ?? .empty
        registeredShellWindows[id] = RegisteredShellWindow(
            id: id,
            window: window,
            profileID: profileID,
            isBreakout: isBreakout,
            focusSequence: seq,
            tabCapabilities: existingCaps,
            toolbarMenuCapabilities: existingToolbarCaps,
            onNavigate: onNavigate,
            onShowServerSwitcher: onShowServerSwitcher,
            onPresentShell: onPresentShell
        )
        if !shellWindowOrder.contains(id) {
            shellWindowOrder.append(id)
        }
        recomputeKeyWindowCapabilities()
    }

    func updateShellWindow(id: UUID, profileID: UUID?, isBreakout: Bool) {
        pruneClosedShellWindows()
        guard var entry = registeredShellWindows[id] else { return }
        entry.profileID = profileID
        entry.isBreakout = isBreakout
        registeredShellWindows[id] = entry
    }

    func updateShellWindowTabCapabilities(id: UUID, capabilities: MacWindowTabMenuCapabilities) {
        pruneClosedShellWindows()
        guard var entry = registeredShellWindows[id] else { return }
        entry.tabCapabilities = capabilities
        registeredShellWindows[id] = entry
        recomputeKeyWindowCapabilities()
    }

    func updateShellWindowToolbarMenuCapabilities(
        id: UUID,
        capabilities: MacWindowToolbarMenuCapabilities
    ) {
        pruneClosedShellWindows()
        guard var entry = registeredShellWindows[id] else { return }
        entry.toolbarMenuCapabilities = capabilities
        registeredShellWindows[id] = entry
        recomputeKeyWindowCapabilities()
    }

    func markShellWindowFocused(id: UUID) {
        pruneClosedShellWindows()
        guard var entry = registeredShellWindows[id] else { return }
        focusClock &+= 1
        entry.focusSequence = focusClock
        registeredShellWindows[id] = entry
        recomputeKeyWindowCapabilities()
    }

    func markShellWindowFocusChanged() {
        recomputeKeyWindowCapabilities()
    }

    func unregisterShellWindow(id: UUID) {
        registeredShellWindows.removeValue(forKey: id)
        shellWindowOrder.removeAll { $0 == id }
        if registeredShellWindows.isEmpty {
            handoffManager.invalidate()
            MacChatImageCache.shared.wipeAll()
            MacSandboxedRichRenderer.shared.wipeAll()
            NativePromptAutocompleteSharedCache.shared.clearAll()
            MacQuickLookPresenter.shared.cancelAndDismissAll(reason: .dismissed)
        }
        recomputeKeyWindowCapabilities()
    }

    public func stageMovedTabForNewWindow(
        requestID: UUID,
        payload: MacMovedTabWindowPayload
    ) {
        guard !isLocked else { return }
        stagedMovedTabPayloads[requestID] = payload
    }

    public func consumeMovedTabForNewWindow(
        requestID: UUID,
        expectedProfileID: UUID
    ) -> MacMovedTabWindowPayload? {
        guard !isLocked,
              let payload = stagedMovedTabPayloads.removeValue(forKey: requestID),
              payload.profileID == expectedProfileID else {
            return nil
        }
        return payload
    }

    private func clearAllRegisteredWindowCapabilities() {
        for id in registeredShellWindows.keys {
            registeredShellWindows[id]?.tabCapabilities = .empty
            registeredShellWindows[id]?.toolbarMenuCapabilities = .empty
        }
    }

    private func recomputeKeyWindowCapabilities() {
        guard !isLocked else {
            if keyWindowTabCapabilities != .empty {
                keyWindowTabCapabilities = .empty
            }
            if keyWindowToolbarMenuCapabilities != .empty {
                keyWindowToolbarMenuCapabilities = .empty
            }
            return
        }
        pruneClosedShellWindows()
        guard let keyWin = NSApp.keyWindow,
              keyWin.attachedSheet == nil,
              let entry = registeredShellWindows.values.first(where: { $0.window === keyWin }) else {
            if keyWindowTabCapabilities != .empty {
                keyWindowTabCapabilities = .empty
            }
            if keyWindowToolbarMenuCapabilities != .empty {
                keyWindowToolbarMenuCapabilities = .empty
            }
            return
        }
        if keyWindowTabCapabilities != entry.tabCapabilities {
            keyWindowTabCapabilities = entry.tabCapabilities
        }
        if keyWindowToolbarMenuCapabilities != entry.toolbarMenuCapabilities {
            keyWindowToolbarMenuCapabilities = entry.toolbarMenuCapabilities
        }
    }

    func consumePendingServerSwitcherPresentation() -> Bool {
        guard pendingServerSwitcherPresentation else { return false }
        pendingServerSwitcherPresentation = false
        return true
    }

    func consumePendingShellPresentation() -> MacPendingShellPresentation? {
        guard !isLocked else {
            pendingShellPresentation = nil
            return nil
        }
        guard let next = pendingShellPresentation else { return nil }
        pendingShellPresentation = nil
        return next
    }

    private func pruneClosedShellWindows() {
        let deadIDs = registeredShellWindows.compactMap { id, entry in
            entry.window == nil ? id : nil
        }
        for id in deadIDs {
            registeredShellWindows.removeValue(forKey: id)
            shellWindowOrder.removeAll { $0 == id }
        }
    }

    private static func isExcludedSystemOrMenuBarWindow(_ window: NSWindow) -> Bool {
        if window.level != .normal {
            return true
        }
        if window.identifier?.rawValue == "com_apple_SwiftUI_Settings_window" {
            return true
        }
        let className = String(describing: type(of: window))
        if className.contains("StatusBar") || className.contains("MenuBarExtra") {
            return true
        }
        return false
    }

    private func shellWindowCandidates() -> [MacShellWindowCandidate] {
        pruneClosedShellWindows()
        return shellWindowOrder.compactMap { id -> MacShellWindowCandidate? in
            guard let entry = registeredShellWindows[id],
                  let window = entry.window else {
                return nil
            }
            return MacShellWindowCandidate(
                windowID: id,
                profileID: entry.profileID,
                isBreakout: entry.isBreakout,
                isVisible: window.isVisible && !window.isMiniaturized,
                canBecomeMain: window.canBecomeMain,
                isPanel: window is NSPanel,
                isSystemOrMenuBarWindow: Self.isExcludedSystemOrMenuBarWindow(window),
                isKeyOrMain: window.isKeyWindow || window.isMainWindow,
                focusSequence: entry.focusSequence
            )
        }
    }

    public func openMainWindow(request: WindowLaunchRequest? = nil) {
        NSApp.activate(ignoringOtherApps: true)
        if let request, !isLocked {
            openWindowAction?(request)
            return
        }

        let activeProfile = serverStore.activeProfile
        let decision = MacWindowRoutingPolicy.selectWindowForMainFocus(
            candidates: shellWindowCandidates(),
            activeProfileID: activeProfile?.id
        )
        switch decision {
        case .reuseWindow(let windowID):
            if let window = registeredShellWindows[windowID]?.window {
                window.makeKeyAndOrderFront(nil)
                markShellWindowFocused(id: windowID)
                return
            }
        case .openNewWindow:
            break
        }

        if isLocked {
            openWindowAction?(nil)
        } else if let activeProfile {
            openNewWindow(url: activeProfile.url, isBreakout: false, profileID: activeProfile.id)
        } else {
            openWindowAction?(nil)
        }
    }

    public func openServerSwitcherInWindow() {
        guard !isLocked, AppLockPolicy.allows(.modalPresentation, isLocked: isLocked) else { return }
        NSApp.activate(ignoringOtherApps: true)
        let activeProfile = serverStore.activeProfile
        let decision = MacWindowRoutingPolicy.selectWindowForMainFocus(
            candidates: shellWindowCandidates(),
            activeProfileID: activeProfile?.id
        )
        if case .reuseWindow(let windowID) = decision,
           let entry = registeredShellWindows[windowID],
           let window = entry.window {
            window.makeKeyAndOrderFront(nil)
            markShellWindowFocused(id: windowID)
            entry.onShowServerSwitcher?()
            return
        }

        pendingServerSwitcherPresentation = true
        if let activeProfile {
            openNewWindow(url: activeProfile.url, isBreakout: false, profileID: activeProfile.id)
        } else {
            openWindowAction?(nil)
        }
    }

    public func openDiagnosticsInWindow() {
        guard AppLockPolicy.allowsDiagnosticsPresentation(isLocked: isLocked) else { return }
        openMainWindow()
        NotificationCenter.default.post(name: .pocketAgentMacOpenDiagnosticsActiveWindow, object: nil)
    }

    public func openAttentionInboxInWindow(section: AttentionInboxSection? = nil) {
        guard !isLocked,
              AppLockPolicy.allowsAttentionInboxPresentation(isLocked: isLocked) else { return }
        presentInMainShellWindow(.attentionInbox(section))
    }

    public func openMissionControlInWindow() {
        guard !isLocked,
              AppLockPolicy.allowsMissionControlPresentation(isLocked: isLocked) else { return }
        presentInMainShellWindow(.missionControl)
    }

    public func openNewSessionInWindow(kind: NativeSessionLaunchKind = .codingSession) {
        guard !isLocked,
              AppLockPolicy.allowsSessionLauncherPresentation(isLocked: isLocked) else { return }
        presentInMainShellWindow(.newSession(kind))
    }

    public func openDiffViewerInWindow(_ request: DiffViewerOpenRequest) {
        guard !isLocked,
              AppLockPolicy.allowsDiffViewerPresentation(isLocked: isLocked) else { return }
        presentInMainShellWindow(.diffViewer(request))
    }

    public func openFileBrowserInWindow(_ request: FileBrowserOpenRequest) {
        guard !isLocked,
              AppLockPolicy.allowsFileBrowserPresentation(isLocked: isLocked) else { return }
        presentInMainShellWindow(.fileBrowser(request))
    }

    public func openCiLogViewerInWindow(_ request: CiLogViewerRequest) {
        guard !isLocked,
              AppLockPolicy.allowsCiLogViewerPresentation(isLocked: isLocked) else { return }
        presentInMainShellWindow(.ciLogViewer(request))
    }

    public func openOpsConsoleInWindow(tab: MacOpsConsoleTab = .cron, hostID: String? = nil) {
        guard !isLocked,
              AppLockPolicy.allowsOpsConsolePresentation(isLocked: isLocked) else { return }
        presentInMainShellWindow(.opsConsole(MacOpsConsoleRequest(tab: tab, hostID: hostID)))
    }

    public func openNotesInWindow(_ request: MacNotesOpenRequest = MacNotesOpenRequest()) {
        guard !isLocked,
              AppLockPolicy.allowsNativeNotesPresentation(isLocked: isLocked) else { return }
        presentInMainShellWindow(.notes(request))
    }

    public func openFlashcardStudyInWindow(_ request: MacFlashcardStudyRequest = MacFlashcardStudyRequest()) {
        guard !isLocked,
              AppLockPolicy.allowsFlashcardStudyPresentation(isLocked: isLocked) else { return }
        presentInMainShellWindow(.flashcardStudy(request))
    }

    public func openOfflineReaderInWindow() {
        guard !isLocked,
              AppLockPolicy.allowsNativeNotesPresentation(isLocked: isLocked) else { return }
        presentInMainShellWindow(.offlineReader)
    }

    public func openImportTriageInWindow(_ request: MacImportTriageRequest) {
        guard !isLocked,
              AppLockPolicy.allowsImportTriagePresentation(isLocked: isLocked) else { return }
        presentInMainShellWindow(.importTriage(request))
    }

    public func openDocWorkspacesInWindow(_ request: MacDocWorkspaceOpenRequest? = nil) {
        guard !isLocked,
              AppLockPolicy.allowsDocWorkspacesPresentation(isLocked: isLocked) else { return }
        presentInMainShellWindow(.docWorkspaces(request))
    }

    public func openSharedBrowserInWindow(
        _ request: NativeBrowserOpenRequest? = nil,
        hostID: String? = nil
    ) {
        guard !isLocked,
              AppLockPolicy.allowsNativeBrowserPresentation(isLocked: isLocked) else { return }
        presentInMainShellWindow(.sharedBrowser(request, hostID: hostID ?? request?.hostID))
    }

    public func openVoiceModeInWindow(
        _ payload: MacVoiceModeOpenPayload = MacVoiceModeOpenPayload(triggerWebStart: true)
    ) {
        guard !isLocked,
              AppLockPolicy.allowsVoiceModePresentation(isLocked: isLocked) else { return }
        presentInMainShellWindow(.voiceMode(payload))
    }

    public func openMeetingRecorderInWindow(
        _ request: MacMeetingRecorderOpenRequest = MacMeetingRecorderOpenRequest()
    ) {
        guard !isLocked,
              AppLockPolicy.allowsMeetingRecorderPresentation(isLocked: isLocked) else { return }
        presentInMainShellWindow(.meetingRecorder(request))
    }

    private func presentInMainShellWindow(_ presentation: MacPendingShellPresentation) {
        guard !isLocked else { return }
        guard let activeProfile = serverStore.activeProfile else {
            openMainWindow()
            return
        }
        NSApp.activate(ignoringOtherApps: true)
        let decision = MacWindowRoutingPolicy.selectWindowForMainFocus(
            candidates: shellWindowCandidates(),
            activeProfileID: activeProfile.id
        )
        if case .reuseWindow(let windowID) = decision,
           let entry = registeredShellWindows[windowID],
           let window = entry.window {
            window.makeKeyAndOrderFront(nil)
            markShellWindowFocused(id: windowID)
            entry.onPresentShell?(presentation)
            return
        }
        pendingShellPresentation = presentation
        openNewWindow(url: activeProfile.url, isBreakout: false, profileID: activeProfile.id)
    }

    public func openNewWindow(url: URL? = nil, isBreakout: Bool = false, profileID: UUID? = nil) {
        guard !isLocked, AppLockPolicy.allows(.windowCreation, isLocked: isLocked) else { return }
        NSApp.activate(ignoringOtherApps: true)
        let resolvedProfileID = profileID ?? serverStore.activeProfileID
        if let url {
            let req = WindowLaunchRequest(
                profileID: resolvedProfileID,
                urlString: url.absoluteString,
                isBreakout: isBreakout
            )
            openWindowAction?(req)
        } else if let targetProfile = resolvedProfileID.flatMap({ serverStore.profile(id: $0) }) ?? serverStore.activeProfile {
            let req = WindowLaunchRequest(
                profileID: targetProfile.id,
                urlString: targetProfile.urlString,
                isBreakout: isBreakout
            )
            openWindowAction?(req)
        } else {
            openWindowAction?(nil)
        }
    }

    public func openRouteInWindow(
        _ hashOrPath: String,
        preferNewWindow: Bool,
        forProfile explicitProfile: ServerProfile? = nil
    ) {
        guard !isLocked else { return }
        guard let profile = explicitProfile ?? serverStore.activeProfile else {
            openMainWindow()
            return
        }
        let targetURL = DeepLinkRouter.buildURL(baseURLString: profile.urlString, hashOrPath: hashOrPath)
            ?? profile.url
        let isBreakoutRoute = targetURL.map(URLRoutingPolicy.isBreakoutOrMultiWindowURL) ?? false

        let decision = MacWindowRoutingPolicy.selectWindowForRoute(
            candidates: shellWindowCandidates(),
            targetProfileID: profile.id,
            preferNewWindow: preferNewWindow || isBreakoutRoute
        )

        if case .reuseWindow(let windowID) = decision,
           let entry = registeredShellWindows[windowID],
           let window = entry.window,
           entry.profileID == profile.id {
            NSApp.activate(ignoringOtherApps: true)
            window.makeKeyAndOrderFront(nil)
            markShellWindowFocused(id: windowID)
            if let normalized = DeepLinkRouter.normalizeHashRoute(hashOrPath) {
                entry.onNavigate?(NativeNavigateEventPayload(route: normalized), targetURL, profile.id)
            }
            return
        }

        if let targetURL {
            openNewWindow(
                url: targetURL,
                isBreakout: isBreakoutRoute,
                profileID: profile.id
            )
        } else {
            openMainWindow()
        }
    }

    /// Clears `URLCache.shared` and WebKit's disk/memory/fetch caches while
    /// preserving `HttpOnly` login cookies in `WKWebsiteDataStore.default()`.
    public func clearWebCachePreservingCookies() async {
        await webCacheManager.clearAllWebCache()
    }
}

// MARK: - Remote iCloud Merge Lifecycle Cleanup (PA-429)

extension MacAppState: ServerProfileCleanupHandling {
    public func handleServerDeleted(
        _ profile: ServerProfile,
        remainingProfiles: [ServerProfile],
        wasActive: Bool
    ) {
        let oldOrigin = profile.origin
        let fallbackCookie = oldOrigin.flatMap { keychain.load(for: $0)?.cookieHeader }
        remotePushManager.unregister(from: profile, fallbackCookieHeader: fallbackCookie)
        if let oldOrigin {
            let stillUsed = remainingProfiles.contains { $0.origin == oldOrigin }
            if !stillUsed {
                keychain.delete(for: oldOrigin)
            }
        }
        ClientIdentityStore.shared.handleServerDeleted(profile)
        let detachReason = ServerLifecycleCleanupPolicy.detachedServerReason(
            previousProfile: profile,
            mutation: .deleted
        )
        _ = queueStore.detachItemsFromServer(
            forProfileID: profile.id,
            previousProfileName: profile.name,
            previousOrigin: profile.origin,
            reason: detachReason
        )
        meetingRecorder.handleServerDeleted(profile)
        hintsStore.remove(forProfileID: profile.id)
        entityCacheStore.clear(forProfileID: profile.id)
        spotlightManager.handleServerDeleted(profile)
        handoffManager.handleServerDeleted(profile)
        floatingMonitor.resetOnServerSwitchOrDelete()
        summaryManager.clearAll()
        lastEntityCacheRefreshAt = nil
        spokenCues.handleServerDeleted()
        spokenCueEventDetector.reset()
        offlineNotesStore.handleServerDeleted(profile)
        notesTreePreferences.wipeServer(serverID: profile.id)
        lastUsedHostStore.clearHostID(forServerID: profile.id)
        if remainingProfiles.isEmpty {
            notesTreePreferences.wipeAll()
            lastUsedHostStore.clearAll()
        }
        diagnosticsHealthTracker.remove(for: profile.id)
        commandPaletteState.handleServerDeleted(serverID: profile.id.uuidString)
        attentionInboxStore.handleServerDeleted()
        keepAwakeManager.handleServerDeleted(
            profileID: profile.id,
            wasActiveProfile: wasActive,
            remainingProfilesEmpty: remainingProfiles.isEmpty
        )
        if wasActive {
            refreshGeneration &+= 1
            memoryWipeSequence &+= 1
            authLogoutSequence &+= 1
            pendingShellPresentation = nil
            stagedMovedTabPayloads.removeAll()
            clearAllRegisteredWindowCapabilities()
            keyWindowTabCapabilities = .empty
            keyWindowToolbarMenuCapabilities = .empty
            MacChatImageCache.shared.wipeAll()
            MacSandboxedRichRenderer.shared.wipeAll()
            NativePromptAutocompleteSharedCache.shared.clearAll()
            MacQuickLookPresenter.shared.cancelAndDismissAll(reason: .dismissed)
            fastPathRouter.handleServerDeleted(remainingEmpty: remainingProfiles.isEmpty)
            hubHosts = []
            summarySnapshot = nil
        }
        if widgetSnapshotStore.load()?.profileID == profile.id || remainingProfiles.isEmpty {
            widgetSnapshotStore.clear()
            widgetThrottleStore.clear()
        }
        syncSharedServerSnapshot()
        reloadWidgets()
        offlineNotesStore.refresh(for: serverStore.activeProfile)
        refreshCaptureCounts()
        remotePushManager.syncRegistration(for: serverStore.activeProfile)
        Task { @MainActor [weak self] in
            await self?.webCacheManager.evictCache(forOrigin: oldOrigin, remainingProfiles: remainingProfiles)
            await self?.refreshAll()
        }
    }

    public func handleServerOriginChanged(
        previous: ServerProfile,
        updated: ServerProfile,
        remainingProfiles: [ServerProfile],
        wasActive: Bool
    ) {
        let plan = ServerLifecycleCleanupPolicy.planForEdit(previous: previous, updated: updated)
        guard plan.hasAnyAction else { return }

        if plan.revokeMTLSIdentity {
            ClientIdentityStore.shared.handleServerOriginChanged(
                profileID: previous.id,
                oldOrigin: previous.origin,
                newOrigin: updated.origin
            )
        }
        if plan.unregisterPushAndLiveActivities {
            let fallbackCookie = previous.origin.flatMap { keychain.load(for: $0)?.cookieHeader }
            remotePushManager.unregister(from: previous, fallbackCookieHeader: fallbackCookie)
        }
        if plan.clearMirroredCookies, let oldOrigin = previous.origin {
            let stillUsed = remainingProfiles.contains { $0.origin == oldOrigin }
            if !stillUsed {
                keychain.delete(for: oldOrigin)
            }
        }
        if plan.detachUnsentDataToPreviousOrigin {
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
            meetingRecorder.handleServerOriginChanged(previous: previous, updated: updated)
        }
        if plan.clearReadOnlyCaches {
            hintsStore.remove(forProfileID: previous.id)
            entityCacheStore.clear(forProfileID: previous.id)
            spotlightManager.handleServerOriginChanged(previous: previous)
            handoffManager.handleServerSwitched()
            floatingMonitor.resetOnServerSwitchOrDelete()
            summaryManager.clearAll()
            lastEntityCacheRefreshAt = nil
            spokenCues.handleServerSwitched()
            spokenCueEventDetector.reset()
            offlineNotesStore.handleServerOriginChanged(previous: previous, updated: updated)
            notesTreePreferences.wipeServer(serverID: previous.id)
            lastUsedHostStore.clearHostID(forServerID: previous.id)
            commandPaletteState.handleServerSwitched(fromServerID: previous.id.uuidString)
            attentionInboxStore.handleServerSwitched()
            diagnosticsHealthTracker.remove(for: previous.id)
            keepAwakeManager.handleServerSwitched(from: previous.id)
            if let oldOrigin = previous.origin {
                Task { @MainActor [weak self] in
                    await self?.webCacheManager.evictCache(forOrigin: oldOrigin, remainingProfiles: remainingProfiles)
                }
            }
        }
        if wasActive {
            refreshGeneration &+= 1
            memoryWipeSequence &+= 1
            authLogoutSequence &+= 1
            pendingShellPresentation = nil
            stagedMovedTabPayloads.removeAll()
            clearAllRegisteredWindowCapabilities()
            keyWindowTabCapabilities = .empty
            keyWindowToolbarMenuCapabilities = .empty
            MacChatImageCache.shared.wipeAll()
            MacSandboxedRichRenderer.shared.wipeAll()
            NativePromptAutocompleteSharedCache.shared.clearAll()
            MacQuickLookPresenter.shared.cancelAndDismissAll(reason: .dismissed)
            fastPathRouter.handleServerSwitched()
            hubHosts = []
            summarySnapshot = nil
        }
        if widgetSnapshotStore.load()?.profileID == previous.id {
            widgetSnapshotStore.clear()
            widgetThrottleStore.clear()
        }
        syncSharedServerSnapshot()
        reloadWidgets()
        refreshCaptureCounts()
        remotePushManager.syncRegistration(for: serverStore.activeProfile, force: wasActive)
        Task { @MainActor [weak self] in
            await self?.refreshAll()
        }
    }
}
#endif
