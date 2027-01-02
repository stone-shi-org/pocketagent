#if canImport(UIKit)
import PocketAgentCore
import SwiftUI
import UIKit

/// Top-level universal iOS/iPadOS shell coordinating onboarding, the persistent
/// `WKWebView`, connection error recovery, the Server Switcher, App Lock,
/// deep links, `AppIntents`, and iPadOS multi-window scenes.
public struct RootShellView: View {
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    @Environment(\.openWindow) private var openWindow
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    @ObservedObject private var store: ServerStore
    @ObservedObject private var appLock: AppLockManager
    @ObservedObject private var intentRouter = PendingIntentRouter.shared
    @ObservedObject private var commandPaletteStore = CommandPaletteStore.shared
    @ObservedObject private var offlineNotesStore = OfflineNotesStore.shared
    @ObservedObject private var pipMonitor = PiPStatusMonitor.shared
    @ObservedObject private var meetingRecorder = LongFormAudioRecorder.shared
    @StateObject private var shellState = WebShellState()
    @StateObject private var chromeStore = NativeChromeStore()
    @StateObject private var toastPresenter = ToastPresenter()
    @StateObject private var attentionInboxStore = AttentionInboxStore(
        service: AttentionInboxClient(cookieProvider: ZeroLoadSessionCookieProvider())
    )
    @ObservedObject private var terminalMacroStore = TerminalMacroStore.shared
    @StateObject private var diffViewerStore = NativeDiffViewerStore(
        service: SessionDiffAPIClient(cookieProvider: ZeroLoadSessionCookieProvider())
    )
    @StateObject private var fastPathRouter: FastPathRouter
    @StateObject private var nativeHomeStore: NativeHomeStore
    /// Per-window session tab coordinator shared with macOS (PA-445, PA-449).
    /// Owns bounded LRU pools for chats, PTY terminals, Notes vaults, annotations,
    /// and document workspaces, plus idle fallback stores used on iPhone.
    /// `IOSSharedChatHostView` (`MacNativeChatView`) enables shared chat opt-ins when
    /// mounted, scoping `preservesStagedAttachmentsInMemory` strictly to `isManagedByTabPool`
    /// so single-store iPhone chat switching never leaks staged attachments.
    @StateObject private var sessionTabStore = MacSessionTabStore(
        cookieProvider: ZeroLoadSessionCookieProvider(),
        offlineNotesCache: OfflineNotesStore.shared.cache,
        isLocked: false,
        protectsActiveTurnDraftAndQueueFromEviction: UIDevice.current.userInterfaceIdiom == .pad,
        enablesMacNativeChatOptIns: false,
        transcriptCache: .shared,
        networkOnlineProvider: { NetworkPathObserver.shared.isOnline }
    )
    @StateObject private var studyDeckStore = NativeStudyDeckStore(
        service: NativeStudyDeckClient(cookieProvider: ZeroLoadSessionCookieProvider()),
        offlineCache: OfflineNotesStore.shared.cache,
        studyQueue: OfflineNotesStore.shared.studyQueue
    )
    @StateObject private var fileBrowserStore = NativeFileBrowserStore(
        service: NativeFileBrowserClient(cookieProvider: ZeroLoadSessionCookieProvider())
    )
    @StateObject private var ciLogStore = NativeCiLogStore(
        service: NativeOpsClient(cookieProvider: ZeroLoadSessionCookieProvider())
    )
    @StateObject private var opsConsoleStore = NativeOpsConsoleStore(
        service: NativeOpsClient(cookieProvider: ZeroLoadSessionCookieProvider())
    )
    @StateObject private var sessionLauncherStore = NativeSessionLauncherStore(
        service: NativeSessionLauncherClient(cookieProvider: ZeroLoadSessionCookieProvider())
    )
    @StateObject private var missionControlStore = NativeMissionControlStore(
        service: NativeMissionControlClient(cookieProvider: ZeroLoadSessionCookieProvider())
    )
    @StateObject private var usageStore = NativeUsageStore(
        service: NativeUsageClient(cookieProvider: ZeroLoadSessionCookieProvider())
    )
    @StateObject private var deviceApprovalStore = NativeDeviceApprovalStore(
        service: NativeDeviceApprovalClient(cookieProvider: ZeroLoadSessionCookieProvider())
    )
    @StateObject private var fleetAdminStore = NativeFleetAdminStore(
        service: NativeFleetAdminClient(cookieProvider: ZeroLoadSessionCookieProvider())
    )
    @StateObject private var noteEditorStore = NativeNoteEditorStore(
        service: NativeNoteEditorClient(cookieProvider: ZeroLoadSessionCookieProvider())
    )
    @StateObject private var importTriageStore = NativeImportTriageStore(
        service: NativeImportTriageClient(cookieProvider: ZeroLoadSessionCookieProvider())
    )
    @StateObject private var workspaceInspectorStore = WorkspaceInspectorStore()
    @StateObject private var inspectorDiffStore = NativeDiffViewerStore(
        service: SessionDiffAPIClient(cookieProvider: ZeroLoadSessionCookieProvider())
    )
    @StateObject private var inspectorFileBrowserStore = NativeFileBrowserStore(
        service: NativeFileBrowserClient(cookieProvider: ZeroLoadSessionCookieProvider())
    )
    @StateObject private var pairedTerminalStore = NativeTerminalStore(
        service: NativeTerminalClient(cookieProvider: ZeroLoadSessionCookieProvider())
    )
    @StateObject private var worktreeManagerStore = NativeWorktreeManagerStore(
        service: NativeWorktreeClient(cookieProvider: ZeroLoadSessionCookieProvider()),
        launcherService: NativeSessionLauncherClient(cookieProvider: ZeroLoadSessionCookieProvider())
    )
    @StateObject private var browserStore = NativeBrowserStore(
        service: NativeBrowserClient(cookieProvider: ZeroLoadSessionCookieProvider())
    )
    @StateObject private var globalSearchStore = NativeGlobalSearchStore(
        service: NativeGlobalSearchClient(cookieProvider: ZeroLoadSessionCookieProvider())
    )
    @StateObject private var chatScrollMemory = NativeChatScrollMemory()
    private let workspaceLauncherService = NativeSessionLauncherClient(
        cookieProvider: ZeroLoadSessionCookieProvider()
    )

    private let launchRequest: WindowLaunchRequest?
    private let lastRouteStore = LastRouteStore()

    @State private var pinnedProfileID: UUID?
    @State private var lastHandledServerContext: ActiveServerContextKey
    @State private var initialURL: URL?
    @State private var navigationCommand: WebNavigationCommand?
    @State private var hardwareKeyCommand: WebHardwareKeyCommand?
    @State private var chromeActionCommand: WebChromeActionCommand?
    @State private var inboxEventCommand: WebAttentionInboxEventCommand?
    @State private var macroKeyCommand: WebNativeKeyDispatchCommand?
    @State private var diffAskAgentCommand: WebDiffAskAgentCommand?
    @State private var trackpadSyncToken = 0
    @State private var summarizeTerminalToken = 0
    @State private var reloadToken = 0
    @State private var flushCookiesToken = 0

    private struct RouteHandoffQRRequest: Identifiable, Equatable {
        let id = UUID()
        let payload: RouteHandoffQRPayload
        let serverName: String
        let colorBadge: HostColorBadgeInfo?
    }

    private struct FlashcardStudyRequest: Identifiable, Equatable {
        let id = UUID()
        let vaultID: String?
        let vaultName: String
        let hostID: String?
        let focusPath: String?
    }

    private struct OpsConsoleRequest: Identifiable, Equatable {
        let id = UUID()
        let tab: NativeOpsConsoleTab
        let hostID: String?
    }

    private struct NewSessionSheetRequest: Identifiable, Equatable {
        let id = UUID()
        let kind: NativeSessionLaunchKind
        let hostID: String?
        let prefillCwd: String?
    }

    private struct FleetAdminRequest: Identifiable, Equatable {
        let id = UUID()
        let tab: NativeFleetAdminTab
        let hostID: String?
    }

    private struct ImportTriageRequest: Identifiable, Equatable {
        let id = UUID()
        let vaultID: String
        let vaultName: String
        let hostID: String?
    }

    private struct WorktreeManagerRequest: Identifiable, Equatable {
        let id = UUID()
        let hostID: String?
        let focusedProjectCwd: String?
    }

    private enum PendingNativeSheet: Equatable {
        case switcher
        case offlineReader
        case diagnostics
        case onboarding(ServerOnboardingMode)
        case quickCapture(hostID: String?, autoScan: Bool)
        case attentionInbox(section: AttentionInboxSection?)
        case meetingRecorder(hostID: String?)
        case macroEditor
        case diffViewer(DiffViewerOpenRequest)
        case fileBrowser(FileBrowserOpenRequest)
        case ciLogViewer(CiLogViewerRequest)
        case opsConsole(OpsConsoleRequest)
        case routeHandoffQR(RouteHandoffQRRequest)
        case onDeviceSummary
        case flashcardStudy(FlashcardStudyRequest)
        case newSession(NewSessionSheetRequest)
        case usageDetail
        case deviceApproval
        case fleetAdmin(FleetAdminRequest)
        case importTriage(ImportTriageRequest)
        case worktreeManager(WorktreeManagerRequest)
        case browserViewer(NativeBrowserOpenRequest)
        case globalSearch(initialQuery: String?)
        case globalSearchTarget(FastPathTargetSelection)
    }

    @State private var showingSwitcher = false
    @State private var showingCommandPalette = false
    @State private var showingOfflineReader = false
    @State private var showingDiagnostics = false
    @State private var showingNativeQuickCapture = false
    @State private var nativeQuickCaptureHostID: String?
    @State private var nativeQuickCaptureAutoScan = false
    @State private var showingAttentionInbox = false
    @State private var attentionInboxSection: AttentionInboxSection?
    @State private var showingMeetingRecorder = false
    @State private var meetingRecorderHostID: String?
    @State private var showingMacroEditor = false
    @State private var activeDiffViewerRequest: DiffViewerOpenRequest?
    @State private var activeFileBrowserRequest: FileBrowserOpenRequest?
    @State private var activeCiLogRequest: CiLogViewerRequest?
    @State private var activeOpsConsoleRequest: OpsConsoleRequest?
    @State private var activeRouteHandoffQR: RouteHandoffQRRequest?
    @State private var showingOnDeviceSummary = false
    @State private var activeFlashcardStudyRequest: FlashcardStudyRequest?
    @State private var activeNewSessionRequest: NewSessionSheetRequest?
    @State private var showingUsageDetail = false
    @State private var showingDeviceApproval = false
    @State private var activeFleetAdminRequest: FleetAdminRequest?
    @State private var activeImportTriageRequest: ImportTriageRequest?
    @State private var activeWorktreeManagerRequest: WorktreeManagerRequest?
    @State private var activeBrowserRequest: NativeBrowserOpenRequest?
    @State private var showingGlobalSearch = false
    @State private var activeGlobalSearchTarget: FastPathTargetSelection?
    @State private var onboardingSheetMode: ServerOnboardingMode?
    @State private var pendingNextSheet: PendingNativeSheet?
    @State private var didAttemptAutoUnlock = false
    @State private var hasLockWindow = false
    @State private var deferredUnlock = DeferredUnlockBuffer()
    @State private var shellBounds: CGSize = .zero
    @State private var webContainerBounds: CGSize = .zero
    @State private var wideIPadDockedLeadingInset: CGFloat = 0
    @State private var wideIPadDockedTrailingInset: CGFloat = 0
    @State private var wideIPadKeyCommand: IPadWideShellKeyCommand?

    /// Only iPad uses the multi-tab `MacSessionTabStore` pool; iPhone keeps the
    /// single non-pooled `fallback*Store` instances so iPhone behavior stays unchanged.
    private var usesSessionTabPool: Bool {
        UIDevice.current.userInterfaceIdiom == .pad
    }

    // Resolve per-target pooled stores BEFORE the first render on iPad (wide & compact)
    // and always return the non-pooled fallback stores on iPhone (PA-446).
    private var nativeChatStore: NativeChatStore {
        sessionTabStore.resolveChatStore(
            for: fastPathRouter.selectedTarget,
            useTabPool: usesSessionTabPool
        )
    }
    private var nativeNotesStore: NativeNotesBrowserStore {
        sessionTabStore.resolveNotesStore(
            for: fastPathRouter.selectedTarget,
            useTabPool: usesSessionTabPool
        )
    }
    private var nativeTerminalStore: NativeTerminalStore {
        sessionTabStore.resolveTerminalStore(
            for: fastPathRouter.selectedTarget,
            useTabPool: usesSessionTabPool
        )
    }
    private var annotationsStore: NativeAnnotationsStore {
        sessionTabStore.resolveAnnotationsStore(
            for: fastPathRouter.selectedTarget,
            useTabPool: usesSessionTabPool
        )
    }
    private var docWorkspacesStore: NativeDocWorkspacesStore {
        sessionTabStore.resolveDocWorkspacesStore(
            for: fastPathRouter.selectedTarget,
            useTabPool: usesSessionTabPool
        )
    }

    public init(
        store: ServerStore,
        appLock: AppLockManager,
        launchRequest: WindowLaunchRequest? = nil
    ) {
        self.store = store
        self.appLock = appLock
        self.launchRequest = launchRequest
        _fastPathRouter = StateObject(
            wrappedValue: FastPathRouter(
                startInWebView: launchRequest != nil,
                defaultEnabled: FastPathRouter.defaultFastPathEnabled(
                    isPad: UIDevice.current.userInterfaceIdiom == .pad
                )
            )
        )
        let storeRef = store
        let home = NativeHomeStore(
            service: NativeFleetClient(
                cookieProvider: ZeroLoadSessionCookieProvider(),
                onDetectedServerKind: { [weak storeRef] profileID, kind in
                    Task { @MainActor in
                        guard let storeRef else { return }
                        storeRef.updateProbeMetadata(id: profileID, kind: kind)
                        SharedContainerCoordinator.shared.syncServers(
                            profiles: storeRef.profiles,
                            activeProfileID: storeRef.activeProfileID
                        )
                    }
                }
            ),
            lastUsedHostStore: UserDefaultsLastUsedHostStore.shared
        )
        home.setLocked(appLock.isLocked)
        _nativeHomeStore = StateObject(wrappedValue: home)
        let initialResolved = ActiveServerContextTransition.resolveEffectiveContext(
            pinnedProfileID: launchRequest?.profileID,
            globalActiveProfileID: store.activeProfileID,
            availableProfiles: store.profiles.map {
                ActiveServerProfileSummary(id: $0.id, urlString: $0.urlString)
            }
        )
        _pinnedProfileID = State(initialValue: initialResolved.reconciledPinnedProfileID)
        _lastHandledServerContext = State(initialValue: initialResolved.context)
        _initialURL = State(initialValue: launchRequest?.url)
    }

    private var activeProfile: ServerProfile? {
        if let pinnedProfileID, let pinned = store.profile(id: pinnedProfileID) {
            return pinned
        }
        return store.activeProfile
    }

    private var activeServerContextKey: ActiveServerContextKey {
        ActiveServerContextKey(
            profileID: activeProfile?.id,
            urlString: activeProfile?.urlString
        )
    }

    private var isMultiWindowSupported: Bool {
        UIDevice.current.userInterfaceIdiom == .pad && UIApplication.shared.supportsMultipleScenes
    }

    private var isShowingNativeFastPath: Bool {
        activeProfile != nil
            && !appLock.isLocked
            && fastPathRouter.shouldShowNativeSurface
    }

    private var isWideIPadFrameActive: Bool {
        IPadWideLayoutPolicy.usesWideIPadLayout(
            isPad: UIDevice.current.userInterfaceIdiom == .pad,
            isRegularHorizontalSizeClass: horizontalSizeClass == .regular,
            isFastPathEnabled: fastPathRouter.isFastPathEnabled,
            hasActiveProfile: activeProfile != nil,
            isLocked: appLock.isLocked,
            activeSurface: fastPathRouter.activeSurface
        )
    }

    private var resolvedPreferredColorScheme: ColorScheme? {
        if chromeStore.isVoiceModePresented {
            return .dark
        }
        if isWideIPadFrameActive {
            return nil
        }
        return isDarkSurfaceActive ? .dark : .light
    }

    private var resolvedWindowInterfaceStyle: UIUserInterfaceStyle {
        if chromeStore.isVoiceModePresented {
            return .dark
        }
        if isWideIPadFrameActive {
            return .unspecified
        }
        return isDarkSurfaceActive ? .dark : .light
    }

    private var isNativeTerminalFullScreenCompact: Bool {
        isShowingNativeFastPath
            && fastPathRouter.selectedTarget?.isTerminalSession == true
            && UIDevice.current.userInterfaceIdiom == .phone
    }

    private var isDarkSurfaceActive: Bool {
        if chromeStore.isVoiceModePresented {
            return true
        }
        if isNativeTerminalFullScreenCompact {
            return true
        }
        if isShowingNativeFastPath {
            return false
        }
        return activeProfile != nil
            && !appLock.isLocked
            && shellState.loadError == nil
            && shellState.themeSurface.prefersLightStatusBarContent
    }

    private var activeSurfaceColor: Color {
        if isWideIPadFrameActive {
            return Color(.systemBackground)
        }
        guard activeProfile != nil, !appLock.isLocked, shellState.loadError == nil else {
            return PocketTheme.background
        }
        if isNativeTerminalFullScreenCompact {
            return NativeTerminalTheme.background
        }
        if isShowingNativeFastPath {
            return PocketTheme.background
        }
        return Color(themeSurface: shellState.themeSurface)
    }

    private var switcherPresentedBinding: Binding<Bool> {
        Binding(
            get: { showingSwitcher && !appLock.isLocked },
            set: { showingSwitcher = appLock.isLocked ? false : $0 }
        )
    }

    private var onboardingSheetBinding: Binding<ServerOnboardingMode?> {
        Binding(
            get: { appLock.isLocked ? nil : onboardingSheetMode },
            set: { onboardingSheetMode = appLock.isLocked ? nil : $0 }
        )
    }

    private var nativeQuickCaptureBinding: Binding<Bool> {
        Binding(
            get: { showingNativeQuickCapture && !appLock.isLocked },
            set: { showingNativeQuickCapture = appLock.isLocked ? false : $0 }
        )
    }

    private var offlineReaderBinding: Binding<Bool> {
        Binding(
            get: { showingOfflineReader && !appLock.isLocked },
            set: { showingOfflineReader = appLock.isLocked ? false : $0 }
        )
    }

    private var diagnosticsBinding: Binding<Bool> {
        Binding(
            get: {
                showingDiagnostics && AppLockPolicy.allowsDiagnosticsPresentation(isLocked: appLock.isLocked)
            },
            set: {
                showingDiagnostics = AppLockPolicy.allowsDiagnosticsPresentation(isLocked: appLock.isLocked) ? $0 : false
            }
        )
    }

    private var attentionInboxBinding: Binding<Bool> {
        Binding(
            get: { showingAttentionInbox && !appLock.isLocked },
            set: { newValue in
                showingAttentionInbox = appLock.isLocked ? false : newValue
                if !showingAttentionInbox {
                    attentionInboxSection = nil
                }
            }
        )
    }

    private var meetingRecorderBinding: Binding<Bool> {
        Binding(
            get: {
                showingMeetingRecorder
                    && AppLockPolicy.allowsMeetingRecorderPresentation(isLocked: appLock.isLocked)
            },
            set: { newValue in
                let allowed = AppLockPolicy.allowsMeetingRecorderPresentation(isLocked: appLock.isLocked)
                showingMeetingRecorder = allowed ? newValue : false
                if !showingMeetingRecorder {
                    meetingRecorderHostID = nil
                }
            }
        )
    }

    private var macroEditorBinding: Binding<Bool> {
        Binding(
            get: { showingMacroEditor && AppLockPolicy.allows(.modalPresentation, isLocked: appLock.isLocked) },
            set: { showingMacroEditor = appLock.isLocked ? false : $0 }
        )
    }

    private var diffViewerBinding: Binding<DiffViewerOpenRequest?> {
        Binding(
            get: {
                AppLockPolicy.allowsDiffViewerPresentation(isLocked: appLock.isLocked)
                    ? activeDiffViewerRequest
                    : nil
            },
            set: { newValue in
                if !AppLockPolicy.allowsDiffViewerPresentation(isLocked: appLock.isLocked) || newValue == nil {
                    activeDiffViewerRequest = nil
                    diffViewerStore.clearAll()
                } else {
                    activeDiffViewerRequest = newValue
                }
            }
        )
    }

    private var fileBrowserBinding: Binding<FileBrowserOpenRequest?> {
        Binding(
            get: {
                AppLockPolicy.allowsFileBrowserPresentation(isLocked: appLock.isLocked)
                    ? activeFileBrowserRequest
                    : nil
            },
            set: { newValue in
                if !AppLockPolicy.allowsFileBrowserPresentation(isLocked: appLock.isLocked) || newValue == nil {
                    activeFileBrowserRequest = nil
                    fileBrowserStore.clearAll()
                } else {
                    activeFileBrowserRequest = newValue
                }
            }
        )
    }

    private var ciLogViewerBinding: Binding<CiLogViewerRequest?> {
        Binding(
            get: {
                AppLockPolicy.allowsCiLogViewerPresentation(isLocked: appLock.isLocked)
                    ? activeCiLogRequest
                    : nil
            },
            set: { newValue in
                if !AppLockPolicy.allowsCiLogViewerPresentation(isLocked: appLock.isLocked) || newValue == nil {
                    activeCiLogRequest = nil
                    ciLogStore.clearAll()
                } else {
                    activeCiLogRequest = newValue
                }
            }
        )
    }

    private var opsConsoleBinding: Binding<OpsConsoleRequest?> {
        Binding(
            get: {
                AppLockPolicy.allowsOpsConsolePresentation(isLocked: appLock.isLocked)
                    ? activeOpsConsoleRequest
                    : nil
            },
            set: { newValue in
                if !AppLockPolicy.allowsOpsConsolePresentation(isLocked: appLock.isLocked) || newValue == nil {
                    activeOpsConsoleRequest = nil
                    opsConsoleStore.clearAll()
                } else {
                    activeOpsConsoleRequest = newValue
                }
            }
        )
    }

    private var routeHandoffQRBinding: Binding<RouteHandoffQRRequest?> {
        Binding(
            get: {
                AppLockPolicy.allowsRouteHandoffQR(isLocked: appLock.isLocked)
                    ? activeRouteHandoffQR
                    : nil
            },
            set: { newValue in
                activeRouteHandoffQR = AppLockPolicy.allowsRouteHandoffQR(isLocked: appLock.isLocked) ? newValue : nil
            }
        )
    }

    private var onDeviceSummaryBinding: Binding<Bool> {
        Binding(
            get: {
                showingOnDeviceSummary && AppLockPolicy.allowsOnDeviceSummary(isLocked: appLock.isLocked)
            },
            set: { newValue in
                if !AppLockPolicy.allowsOnDeviceSummary(isLocked: appLock.isLocked) || !newValue {
                    showingOnDeviceSummary = false
                    OnDeviceSummaryManager.shared.clearAll()
                } else {
                    showingOnDeviceSummary = true
                }
            }
        )
    }

    private var flashcardStudyBinding: Binding<FlashcardStudyRequest?> {
        Binding(
            get: {
                AppLockPolicy.allowsFlashcardStudyPresentation(isLocked: appLock.isLocked)
                    ? activeFlashcardStudyRequest
                    : nil
            },
            set: { newValue in
                if !AppLockPolicy.allowsFlashcardStudyPresentation(isLocked: appLock.isLocked) || newValue == nil {
                    activeFlashcardStudyRequest = nil
                    studyDeckStore.clearAll()
                } else {
                    activeFlashcardStudyRequest = newValue
                }
            }
        )
    }

    private var newSessionSheetBinding: Binding<NewSessionSheetRequest?> {
        Binding(
            get: {
                AppLockPolicy.allowsSessionLauncherPresentation(isLocked: appLock.isLocked)
                    ? activeNewSessionRequest
                    : nil
            },
            set: { newValue in
                if !AppLockPolicy.allowsSessionLauncherPresentation(isLocked: appLock.isLocked) || newValue == nil {
                    activeNewSessionRequest = nil
                    sessionLauncherStore.clearAll()
                } else {
                    activeNewSessionRequest = newValue
                }
            }
        )
    }

    private var usageDetailBinding: Binding<Bool> {
        Binding(
            get: {
                showingUsageDetail && AppLockPolicy.allowsUsagePresentation(isLocked: appLock.isLocked)
            },
            set: { newValue in
                if !AppLockPolicy.allowsUsagePresentation(isLocked: appLock.isLocked) || !newValue {
                    showingUsageDetail = false
                } else {
                    showingUsageDetail = true
                }
            }
        )
    }

    private var deviceApprovalBinding: Binding<Bool> {
        Binding(
            get: {
                showingDeviceApproval && AppLockPolicy.allowsDeviceApprovalPresentation(isLocked: appLock.isLocked)
            },
            set: { newValue in
                if !AppLockPolicy.allowsDeviceApprovalPresentation(isLocked: appLock.isLocked) || !newValue {
                    showingDeviceApproval = false
                    deviceApprovalStore.clearAll()
                } else {
                    showingDeviceApproval = true
                }
            }
        )
    }

    private var fleetAdminBinding: Binding<FleetAdminRequest?> {
        Binding(
            get: {
                AppLockPolicy.allowsFleetAdminPresentation(isLocked: appLock.isLocked)
                    ? activeFleetAdminRequest
                    : nil
            },
            set: { newValue in
                if !AppLockPolicy.allowsFleetAdminPresentation(isLocked: appLock.isLocked) || newValue == nil {
                    activeFleetAdminRequest = nil
                    fleetAdminStore.clearAll()
                } else {
                    activeFleetAdminRequest = newValue
                }
            }
        )
    }

    private var importTriageBinding: Binding<ImportTriageRequest?> {
        Binding(
            get: {
                AppLockPolicy.allowsImportTriagePresentation(isLocked: appLock.isLocked)
                    ? activeImportTriageRequest
                    : nil
            },
            set: { newValue in
                if !AppLockPolicy.allowsImportTriagePresentation(isLocked: appLock.isLocked) || newValue == nil {
                    activeImportTriageRequest = nil
                    importTriageStore.clearAll()
                } else {
                    activeImportTriageRequest = newValue
                }
            }
        )
    }

    private var worktreeManagerBinding: Binding<WorktreeManagerRequest?> {
        Binding(
            get: {
                AppLockPolicy.allowsWorktreeManagerPresentation(isLocked: appLock.isLocked)
                    ? activeWorktreeManagerRequest
                    : nil
            },
            set: { newValue in
                if !AppLockPolicy.allowsWorktreeManagerPresentation(isLocked: appLock.isLocked) || newValue == nil {
                    activeWorktreeManagerRequest = nil
                    worktreeManagerStore.clearAll()
                } else {
                    activeWorktreeManagerRequest = newValue
                }
            }
        )
    }

    private var browserViewerBinding: Binding<NativeBrowserOpenRequest?> {
        Binding(
            get: {
                AppLockPolicy.allowsNativeBrowserPresentation(isLocked: appLock.isLocked)
                    ? activeBrowserRequest
                    : nil
            },
            set: { newValue in
                if !AppLockPolicy.allowsNativeBrowserPresentation(isLocked: appLock.isLocked) || newValue == nil {
                    activeBrowserRequest = nil
                    browserStore.disconnectAndWipe()
                } else {
                    activeBrowserRequest = newValue
                }
            }
        )
    }

    private var globalSearchBinding: Binding<Bool> {
        Binding(
            get: {
                showingGlobalSearch
                    && AppLockPolicy.allowsGlobalSearchPresentation(isLocked: appLock.isLocked)
            },
            set: { newValue in
                if !AppLockPolicy.allowsGlobalSearchPresentation(isLocked: appLock.isLocked) || !newValue {
                    showingGlobalSearch = false
                    globalSearchStore.clearAll()
                } else {
                    showingGlobalSearch = true
                }
            }
        )
    }

    private var globalSearchTargetBinding: Binding<FastPathTargetSelection?> {
        Binding(
            get: {
                AppLockPolicy.allowsGlobalSearchPresentation(isLocked: appLock.isLocked)
                    ? activeGlobalSearchTarget
                    : nil
            },
            set: { newValue in
                if !AppLockPolicy.allowsGlobalSearchPresentation(isLocked: appLock.isLocked) || newValue == nil {
                    activeGlobalSearchTarget = nil
                } else {
                    activeGlobalSearchTarget = newValue
                }
            }
        )
    }

    private var showReturnToNativeHomeBar: Bool {
        !isWideIPadFrameActive
            && !isShowingNativeFastPath
            && !appLock.isLocked
            && shellState.loadError == nil
            && fastPathRouter.canReturnToNativeHome
    }

    private func resolvedWebHostColorBadge(
        for profile: ServerProfile,
        hostIDOverride: String? = nil
    ) -> HostColorBadgeInfo? {
        let inferredHostID = hostIDOverride ?? lastRouteStore.lastHostID(for: profile.id)
        return HostColorTagResolver.resolveBadge(for: profile, hostID: inferredHostID)
    }

    public var body: some View {
        ZStack {
            activeSurfaceColor
                .ignoresSafeArea()
                .animation(reduceMotion ? nil : .easeInOut(duration: 0.16), value: shellState.themeSurface)

            if let activeProfile {
                ZStack(alignment: .top) {
                    // PA-397: Place the `< Native Home` return trigger inside a dedicated
                    // non-overlapping top header bar above `WebShellView` so `WKWebView`'s
                    // frame starts strictly below the pill — guaranteeing 0 px collision with
                    // web topbars, iPad tab strips, detached sidebars, and Notes selection bars.
                    VStack(spacing: 0) {
                        if showReturnToNativeHomeBar {
                            nativeReturnHeaderBar(for: activeProfile)
                        }

                        ZStack(alignment: .top) {
                            if fastPathRouter.shouldMountWebView {
                                WebShellView(
                                    profile: activeProfile,
                                    initialURL: initialURL,
                                    shellState: shellState,
                                    chromeStore: chromeStore,
                                    toastPresenter: toastPresenter,
                                    reloadToken: reloadToken,
                                    flushCookiesToken: flushCookiesToken,
                                    navigationCommand: navigationCommand,
                                    hardwareKeyCommand: hardwareKeyCommand,
                                    chromeActionCommand: chromeActionCommand,
                                    inboxEventCommand: inboxEventCommand,
                                    macroKeyCommand: macroKeyCommand,
                                    diffAskAgentCommand: diffAskAgentCommand,
                                    trackpadSyncToken: trackpadSyncToken,
                                    summarizeTerminalToken: summarizeTerminalToken,
                                    isLocked: appLock.isLocked,
                                    isLockedProvider: { [weak appLock] in appLock?.isLocked ?? false },
                                    onDidFinishLoad: { profileID, date in
                                        fastPathRouter.markWebViewReady()
                                        store.updateProbeMetadata(id: profileID, connectedAt: date)
                                        if let loaded = store.profile(id: profileID), loaded.id == activeProfile.id {
                                            RemotePushManager.shared.syncRegistration(for: loaded)
                                            Task { @MainActor in
                                                await SharedContainerCoordinator.shared.syncSessionCookie(for: loaded)
                                                await SharedContainerCoordinator.shared.flushCaptureQueue(for: loaded)
                                                await SharedContainerCoordinator.shared.refreshCaptureHints(for: loaded)
                                                await SharedContainerCoordinator.shared.refreshEntityCache(for: loaded)
                                                await SharedContainerCoordinator.shared.refreshWidgetSummary(
                                                    for: loaded,
                                                    isLocked: appLock.isLocked
                                                )
                                                await offlineNotesStore.flushStudySyncQueue(for: loaded, isLocked: appLock.isLocked)
                                                await meetingRecorder.uploadAllPending(for: loaded, isLocked: appLock.isLocked)
                                            }
                                        }
                                    },
                                    onOpenServerSwitcher: {
                                        openServerSwitcherIfUnlocked()
                                    },
                                    onOpenCommandPalette: {
                                        toggleCommandPaletteIfUnlocked()
                                    },
                                    onOpenGlobalSearch: {
                                        openGlobalSearchIfUnlocked(initialQuery: nil)
                                    },
                                    onOpenAttentionInbox: { section in
                                        openAttentionInboxIfUnlocked(section: section)
                                    },
                                    onOpenDiffViewer: { request in
                                        openDiffViewerIfUnlocked(request)
                                    },
                                    onTerminalTextCaptured: { text in
                                        guard OnDeviceSummaryManager.shared.summarize(
                                            rawText: text,
                                            kind: .terminalErrorLog,
                                            sourceTitle: "\(activeProfile.name) terminal",
                                            isLocked: appLock.isLocked
                                        ) else {
                                            if let err = OnDeviceSummaryManager.shared.errorMessage {
                                                toastPresenter.show(
                                                    NativeToastPayload(kind: .info, message: err),
                                                    isLocked: appLock.isLocked
                                                )
                                            }
                                            return
                                        }
                                        presentNativeSheet(.onDeviceSummary)
                                    },
                                    onAuthenticatedChanged: { authenticated in
                                        attentionInboxStore.setAuthenticated(authenticated)
                                        nativeHomeStore.setAuthenticated(authenticated, serverID: activeProfile.id)
                                        sessionTabStore.setAuthenticated(authenticated)
                                        studyDeckStore.setAuthenticated(authenticated)
                                        fileBrowserStore.setAuthenticated(authenticated)
                                        ciLogStore.setAuthenticated(authenticated)
                                        opsConsoleStore.setAuthenticated(authenticated)
                                        sessionLauncherStore.setAuthenticated(authenticated)
                                        missionControlStore.setAuthenticated(authenticated)
                                        usageStore.setAuthenticated(authenticated)
                                        deviceApprovalStore.setAuthenticated(authenticated)
                                        fleetAdminStore.setAuthenticated(authenticated)
                                        noteEditorStore.setAuthenticated(authenticated)
                                        importTriageStore.setAuthenticated(authenticated)
                                        worktreeManagerStore.setAuthenticated(authenticated)
                                        browserStore.setAuthenticated(authenticated)
                                        globalSearchStore.setAuthenticated(authenticated)
                                        fastPathRouter.handleAuthenticatedChanged(authenticated)
                                        if !authenticated {
                                            NativeNotesTreePreferences.shared.wipeServer(serverID: activeProfile.id)
                                            OnDeviceSummaryManager.shared.clearAll()
                                            showingAttentionInbox = false
                                            showingMeetingRecorder = false
                                            showingMacroEditor = false
                                            activeDiffViewerRequest = nil
                                            activeFileBrowserRequest = nil
                                            activeCiLogRequest = nil
                                            activeOpsConsoleRequest = nil
                                            activeRouteHandoffQR = nil
                                            showingOnDeviceSummary = false
                                            activeFlashcardStudyRequest = nil
                                            activeNewSessionRequest = nil
                                            showingUsageDetail = false
                                            showingDeviceApproval = false
                                            activeFleetAdminRequest = nil
                                            activeImportTriageRequest = nil
                                            activeWorktreeManagerRequest = nil
                                            activeBrowserRequest = nil
                                            showingGlobalSearch = false
                                            activeGlobalSearchTarget = nil
                                            browserStore.disconnectAndWipe()
                                            globalSearchStore.clearAll()
                                            chatScrollMemory.clearAll()
                                            wipeSharedChatCaches(reason: .dismissed)
                                            shellState.windowTitle = nil
                                            wideIPadDockedTrailingInset = 0
                                            diffViewerStore.clearAll()
                                            inspectorDiffStore.clearAll()
                                            fileBrowserStore.clearAll()
                                            inspectorFileBrowserStore.clearAll()
                                            pairedTerminalStore.disconnectAndWipe()
                                            workspaceInspectorStore.clearTransientState()
                                            worktreeManagerStore.clearAll()
                                            ciLogStore.clearAll()
                                            opsConsoleStore.clearAll()
                                            sessionLauncherStore.clearAll()
                                            missionControlStore.clearAll()
                                            usageStore.clearAll()
                                            deviceApprovalStore.clearAll()
                                            fleetAdminStore.clearAll()
                                            noteEditorStore.clearAll()
                                            importTriageStore.clearAll()
                                        } else if fastPathRouter.shouldShowNativeSurface {
                                            Task { @MainActor in
                                                await SharedContainerCoordinator.shared.syncSessionCookie(for: activeProfile)
                                                await nativeHomeStore.refresh(for: activeProfile)
                                                let latestProfile = store.profile(id: activeProfile.id) ?? activeProfile
                                                await usageStore.refresh(for: latestProfile, knownHosts: nativeHomeStore.hosts, silent: true)
                                                await docWorkspacesStore.refreshWorkspaces(
                                                    profile: latestProfile,
                                                    hostID: latestProfile.kind == .hub ? nativeHomeStore.selectedHostID : nil,
                                                    hostLabel: nativeHomeStore.selectedHostLabel
                                                )
                                            }
                                        }
                                    },
                                    onNavStateSynced: { profileID, sourceOrigin, payload, isAuthenticated in
                                        handleWebNavStateSynced(
                                            profileID: profileID,
                                            sourceOrigin: sourceOrigin,
                                            payload: payload,
                                            isAuthenticated: isAuthenticated,
                                            currentActiveProfileID: activeProfile.id
                                        )
                                    },
                                    onOpenWindow: { request in
                                        guard AppLockPolicy.allows(.windowCreation, isLocked: appLock.isLocked) else { return }
                                        openWindow(id: WindowLaunchRequest.sceneID, value: request)
                                    },
                                    onRequestNewWindow: {
                                        guard AppLockPolicy.allows(.windowCreation, isLocked: appLock.isLocked) else { return }
                                        openNewWindow(for: activeProfile)
                                    },
                                    onShellHardwareKeyAction: { action in
                                        handleMenuHardwareKeyAction(action)
                                    }
                                )
                                .opacity(isShowingNativeFastPath ? 0 : 1)
                                .allowsHitTesting(!isShowingNativeFastPath)
                                .accessibilityHidden(isShowingNativeFastPath)
                            }

                            if !isShowingNativeFastPath {
                                LoadingProgressBar(
                                    progress: shellState.estimatedProgress,
                                    isLoading: shellState.isLoading
                                )

                                if let loadError = shellState.loadError {
                                    ConnectionBannerView(
                                        failure: loadError,
                                        serverName: activeProfile.name,
                                        serverURL: shellState.hasLoadedOnce
                                            ? (shellState.currentURL?.absoluteString ?? activeProfile.urlString)
                                            : activeProfile.urlString,
                                        onRetry: {
                                            guard !appLock.isLocked else { return }
                                            reloadToken &+= 1
                                        },
                                        onSwitchServer: {
                                            openServerSwitcherIfUnlocked()
                                        },
                                        onQuickCapture: {
                                            openNativeQuickCaptureIfUnlocked(hostID: nil)
                                        },
                                        offlineNotesCount: offlineNotesStore.stats.noteCount,
                                        onOpenOfflineReader: offlineNotesStore.isEnabled
                                            ? { openOfflineReaderIfUnlocked() }
                                            : nil
                                    )
                                    .transition(.opacity)
                                    .preferredColorScheme(.light)
                                } else if !appLock.isLocked {
                                    nativeChromeOverlays(for: activeProfile)

                                    if chromeStore.isTerminalMacroBarVisible
                                        && !showingCommandPalette
                                        && !chromeStore.isVoiceModePresented
                                        && !hasPresentedModalSheet {
                                        VStack(spacing: 0) {
                                            Spacer(minLength: 0)
                                            TerminalMacroBarView(
                                                macroStore: terminalMacroStore,
                                                colorBadge: resolvedWebHostColorBadge(for: activeProfile),
                                                isTrackpadEnabled: chromeStore.terminalTrackpadEnabled,
                                                trackpadMode: chromeStore.terminalTrackpadMode,
                                                isLocked: appLock.isLocked,
                                                onToggleTrackpad: {
                                                    chromeStore.setTerminalTrackpad(enabled: !chromeStore.terminalTrackpadEnabled)
                                                    trackpadSyncToken &+= 1
                                                },
                                                onToggleTrackpadMode: {
                                                    let next: TerminalTrackpadScrollMode =
                                                        chromeStore.terminalTrackpadMode == .arrows ? .tmuxScroll : .arrows
                                                    chromeStore.setTerminalTrackpad(enabled: chromeStore.terminalTrackpadEnabled, mode: next)
                                                    trackpadSyncToken &+= 1
                                                },
                                                onTriggerMacro: { macro in
                                                    guard AppLockPolicy.allowsTerminalMacroDispatch(isLocked: appLock.isLocked) else { return }
                                                    macroKeyCommand = WebNativeKeyDispatchCommand(payload: macro.nativeKeyPayload)
                                                },
                                                onOpenEditor: {
                                                    openMacroEditorIfUnlocked()
                                                },
                                                onOpenFileBrowser: {
                                                    if let parsed = FileBrowserRouteParser.parseSession(from: shellState.currentURL) {
                                                        openFileBrowserIfUnlocked(FileBrowserOpenRequest(
                                                            source: .session(
                                                                sessionID: parsed.sessionID,
                                                                hostID: parsed.hostID,
                                                                title: "Terminal Files",
                                                                cwd: nil,
                                                                transport: .terminal
                                                            )
                                                        ))
                                                    } else {
                                                        toastPresenter.show(
                                                            NativeToastPayload(kind: .info, message: "Open a session terminal to browse files"),
                                                            isLocked: appLock.isLocked
                                                        )
                                                    }
                                                },
                                                onSummarizeTerminalLog: {
                                                    summarizeTerminalToken &+= 1
                                                }
                                            )
                                            .padding(.bottom, isWideIPadFrameActive ? 0 : 57)
                                        }
                                        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottom)
                                        .transition(.opacity)
                                    }
                                }
                            }
                        }
                        .background(
                            GeometryReader { proxy in
                                Color.clear
                                    .onAppear { webContainerBounds = proxy.size }
                                    .onChange(of: proxy.size) { _, newSize in webContainerBounds = newSize }
                            }
                            .ignoresSafeArea(.keyboard)
                        )
                    }
                    .padding(.top, (isWideIPadFrameActive && !isShowingNativeFastPath) ? IPadWideLayoutPolicy.toolbarHeight : 0)
                    .padding(.leading, (isWideIPadFrameActive && !isShowingNativeFastPath) ? wideIPadDockedLeadingInset : 0)
                    .padding(.trailing, (isWideIPadFrameActive && !isShowingNativeFastPath) ? wideIPadDockedTrailingInset : 0)

                    if isWideIPadFrameActive {
                        IPadWideShellView(
                            profileStore: store,
                            appLock: appLock,
                            router: fastPathRouter,
                            homeStore: nativeHomeStore,
                            tabStore: sessionTabStore,
                            noteEditorStore: noteEditorStore,
                            pairedTerminalStore: pairedTerminalStore,
                            inspectorStore: workspaceInspectorStore,
                            inspectorDiffStore: inspectorDiffStore,
                            inspectorFileBrowserStore: inspectorFileBrowserStore,
                            missionControlStore: missionControlStore,
                            usageStore: usageStore,
                            attentionInboxStore: attentionInboxStore,
                            macroStore: terminalMacroStore,
                            webShellState: shellState,
                            chatScrollMemory: chatScrollMemory,
                            profile: activeProfile,
                            launcherService: workspaceLauncherService,
                            isMultiWindowSupported: isMultiWindowSupported,
                            hasModalOverlay: hasPresentedModalSheet || showingCommandPalette || chromeStore.isVoiceModePresented,
                            isShowingFullWeb: !isShowingNativeFastPath,
                            externalKeyCommand: wideIPadKeyCommand,
                            onDockedLeadingInsetChanged: { inset in
                                if wideIPadDockedLeadingInset != inset {
                                    wideIPadDockedLeadingInset = inset
                                }
                            },
                            onDockedTrailingInsetChanged: { inset in
                                if wideIPadDockedTrailingInset != inset {
                                    wideIPadDockedTrailingInset = inset
                                }
                            },
                            onReloadWebView: {
                                reloadToken &+= 1
                            },
                            onOpenWebRoute: { hashRoute, reason in
                                handoffFromFastPathToWebView(
                                    hashRoute: hashRoute,
                                    reason: reason,
                                    profile: activeProfile
                                )
                            },
                            onOpenInNewWindow: { hashRoute in
                                openHashRouteInNewWindow(hashRoute, profile: activeProfile)
                            },
                            onOpenDiffViewer: { request in
                                openDiffViewerIfUnlocked(request)
                            },
                            onOpenFileBrowser: { request in
                                openFileBrowserIfUnlocked(request)
                            },
                            onOpenBrowser: { request in
                                openNativeBrowserIfUnlocked(request)
                            },
                            onAskAgentFromInspector: { payload in
                                handleDiffAskAgent(payload)
                            },
                            onOpenWorktreeManager: { hostID, cwd in
                                openWorktreeManagerIfUnlocked(hostID: hostID, focusedProjectCwd: cwd)
                            },
                            onOpenOpsConsole: { tab, hostID in
                                openOpsConsoleIfUnlocked(tab: tab, hostID: hostID)
                            },
                            onOpenNewSession: { kind, hostID, prefillCwd in
                                openNewSessionLauncherIfUnlocked(
                                    kind: kind,
                                    hostID: hostID,
                                    prefillCwd: prefillCwd
                                )
                            },
                            onOpenMacroEditor: {
                                openMacroEditorIfUnlocked()
                            },
                            onSummarizeTerminalLog: { text in
                                guard OnDeviceSummaryManager.shared.summarize(
                                    rawText: text,
                                    kind: .terminalErrorLog,
                                    sourceTitle: "\(activeProfile.name) terminal",
                                    isLocked: appLock.isLocked
                                ) else {
                                    if let err = OnDeviceSummaryManager.shared.errorMessage {
                                        toastPresenter.show(
                                            NativeToastPayload(kind: .info, message: err),
                                            isLocked: appLock.isLocked
                                        )
                                    }
                                    return
                                }
                                presentNativeSheet(.onDeviceSummary)
                            },
                            onShowToast: { toast in
                                toastPresenter.show(toast, isLocked: appLock.isLocked)
                            },
                            onOpenServerSwitcher: {
                                openServerSwitcherIfUnlocked()
                            },
                            onOpenQuickCapture: { hostID in
                                openNativeQuickCaptureIfUnlocked(hostID: hostID)
                            },
                            onOpenAttentionInbox: { section in
                                openAttentionInboxIfUnlocked(section: section)
                            },
                            onOpenCommandPalette: {
                                toggleCommandPaletteIfUnlocked()
                            },
                            onOpenGlobalSearch: { initialQuery in
                                openGlobalSearchIfUnlocked(initialQuery: initialQuery)
                            },
                            onOpenOfflineReader: {
                                openOfflineReaderIfUnlocked()
                            },
                            onOpenFleetAdmin: { hostID in
                                openFleetAdminIfUnlocked(tab: .hosts, hostID: hostID)
                            },
                            onOpenVoiceMode: {
                                openVoiceModeOverlay(for: activeProfile, triggerWebStart: !chromeStore.voice.voice.active)
                            },
                            onOpenMeetingRecorder: { hostID in
                                openMeetingRecorderIfUnlocked(hostID: hostID)
                            },
                            onStartFlashcardStudy: { vaultID, vaultName, hostID, focusPath in
                                openFlashcardStudyIfUnlocked(
                                    vaultID: vaultID,
                                    vaultName: vaultName,
                                    hostID: hostID,
                                    focusPath: focusPath
                                )
                            },
                            onOpenImportTriage: { vaultID, vaultName, hostID in
                                openImportTriageIfUnlocked(
                                    vaultID: vaultID,
                                    vaultName: vaultName,
                                    hostID: hostID
                                )
                            },
                            onAskVaultAI: { vaultID, promptText, hostID in
                                handleAskVaultAI(
                                    vaultID: vaultID,
                                    promptText: promptText,
                                    hostID: hostID,
                                    profile: activeProfile
                                )
                            },
                            onShareRouteQR: { payload, serverName, badge in
                                openRouteHandoffQRIfUnlocked(
                                    payload: payload,
                                    serverName: serverName,
                                    colorBadge: badge
                                )
                            }
                        )
                        .transition(.opacity)
                        .zIndex(10)
                        .task(id: "\(activeProfile.id.uuidString):\(fastPathRouter.warmupState.rawValue)") {
                            guard fastPathRouter.shouldShowNativeSurface,
                                  fastPathRouter.warmupState == .idle,
                                  !appLock.isLocked else { return }
                            try? await Task.sleep(nanoseconds: 120_000_000)
                            guard !Task.isCancelled,
                                  !appLock.isLocked,
                                  fastPathRouter.shouldShowNativeSurface else { return }
                            fastPathRouter.beginDeferredWebViewPrewarm(hasActiveProfile: true)
                        }

                        if isShowingNativeFastPath, let toast = toastPresenter.currentToast {
                            ToastOverlayView(
                                toast: toast,
                                isDarkSurface: fastPathRouter.selectedTarget?.isTerminalSession == true
                            )
                            .padding(.top, 8)
                            .transition(.move(edge: .top).combined(with: .opacity))
                            .zIndex(30)
                        }
                    } else if isShowingNativeFastPath {
                        NativeHomeView(
                            profileStore: store,
                            appLock: appLock,
                            router: fastPathRouter,
                            homeStore: nativeHomeStore,
                            chatStore: nativeChatStore,
                            notesStore: nativeNotesStore,
                            noteEditorStore: noteEditorStore,
                            annotationsStore: annotationsStore,
                            pendingPdfInkStore: sessionTabStore.pendingPdfInkStore,
                            docWorkspacesStore: docWorkspacesStore,
                            terminalStore: nativeTerminalStore,
                            pairedTerminalStore: pairedTerminalStore,
                            inspectorStore: workspaceInspectorStore,
                            inspectorDiffStore: inspectorDiffStore,
                            inspectorFileBrowserStore: inspectorFileBrowserStore,
                            missionControlStore: missionControlStore,
                            usageStore: usageStore,
                            macroStore: terminalMacroStore,
                            profile: activeProfile,
                            launcherService: workspaceLauncherService,
                            isMultiWindowSupported: isMultiWindowSupported,
                            isManagedByTabPool: usesSessionTabPool,
                            scrollMemory: chatScrollMemory,
                            shouldKeepChatStreamOnDisappear: { targetID in
                                let stillSelected = fastPathRouter.selectedTarget?.id == targetID
                                let stillConnectedTab = usesSessionTabPool && sessionTabStore.state.isConnected(targetID)
                                return (stillSelected || stillConnectedTab)
                                    && !appLock.isLocked
                                    && fastPathRouter.shouldShowNativeSurface
                            },
                            shouldKeepTerminalConnectionOnDisappear: { targetID in
                                let stillSelected = fastPathRouter.selectedTarget?.id == targetID
                                let stillConnectedTab = usesSessionTabPool && sessionTabStore.state.isConnected(targetID)
                                return (stillSelected || stillConnectedTab)
                                    && !appLock.isLocked
                                    && fastPathRouter.shouldShowNativeSurface
                            },
                            onDraftDidBecomeNonEmpty: usesSessionTabPool ? { tabID in
                                _ = sessionTabStore.pinPreviewTab(id: tabID)
                            } : nil,
                            onSessionResumed: usesSessionTabPool ? { oldTargetID, newTarget, prompt, attachmentIDs in
                                guard !appLock.isLocked else { return }
                                chatScrollMemory.clear(targetID: oldTargetID)
                                _ = sessionTabStore.replaceTabWithResumedSession(
                                    oldTabID: oldTargetID,
                                    newTarget: newTarget,
                                    initialPrompt: prompt,
                                    initialAttachmentIDs: attachmentIDs,
                                    profileID: activeProfile.id,
                                    profile: activeProfile
                                )
                                if let activeTarget = sessionTabStore.activeTarget {
                                    fastPathRouter.selectNativeTarget(activeTarget)
                                }
                                Task { @MainActor in
                                    await nativeHomeStore.refresh(for: activeProfile)
                                }
                            } : nil,
                            onOpenWebRoute: { hashRoute, reason in
                                handoffFromFastPathToWebView(
                                    hashRoute: hashRoute,
                                    reason: reason,
                                    profile: activeProfile
                                )
                            },
                            onOpenInNewWindow: { hashRoute in
                                openHashRouteInNewWindow(hashRoute, profile: activeProfile)
                            },
                            onOpenDiffViewer: { request in
                                openDiffViewerIfUnlocked(request)
                            },
                            onOpenFileBrowser: { request in
                                openFileBrowserIfUnlocked(request)
                            },
                            onOpenBrowser: { request in
                                openNativeBrowserIfUnlocked(request)
                            },
                            onAskAgentFromInspector: { payload in
                                handleDiffAskAgent(payload)
                            },
                            onOpenWorktreeManager: { hostID, cwd in
                                openWorktreeManagerIfUnlocked(hostID: hostID, focusedProjectCwd: cwd)
                            },
                            onOpenOpsConsole: { tab, hostID in
                                openOpsConsoleIfUnlocked(tab: tab, hostID: hostID)
                            },
                            onOpenNewSession: { kind, hostID, prefillCwd in
                                openNewSessionLauncherIfUnlocked(
                                    kind: kind,
                                    hostID: hostID,
                                    prefillCwd: prefillCwd
                                )
                            },
                            onOpenUsageDetail: {
                                openUsageDetailIfUnlocked()
                            },
                            onOpenMacroEditor: {
                                openMacroEditorIfUnlocked()
                            },
                            onSummarizeTerminalLog: { text in
                                guard OnDeviceSummaryManager.shared.summarize(
                                    rawText: text,
                                    kind: .terminalErrorLog,
                                    sourceTitle: "\(activeProfile.name) terminal",
                                    isLocked: appLock.isLocked
                                ) else {
                                    if let err = OnDeviceSummaryManager.shared.errorMessage {
                                        toastPresenter.show(
                                            NativeToastPayload(kind: .info, message: err),
                                            isLocked: appLock.isLocked
                                        )
                                    }
                                    return
                                }
                                presentNativeSheet(.onDeviceSummary)
                            },
                            onShowToast: { toast in
                                toastPresenter.show(toast, isLocked: appLock.isLocked)
                            },
                            onOpenServerSwitcher: {
                                openServerSwitcherIfUnlocked()
                            },
                            onOpenQuickCapture: { hostID in
                                openNativeQuickCaptureIfUnlocked(hostID: hostID)
                            },
                            onOpenAttentionInbox: {
                                openAttentionInboxIfUnlocked(section: nil)
                            },
                            onOpenCommandPalette: {
                                toggleCommandPaletteIfUnlocked()
                            },
                            onOpenGlobalSearch: { initialQuery in
                                openGlobalSearchIfUnlocked(initialQuery: initialQuery)
                            },
                            onOpenVoiceMode: {
                                openVoiceModeOverlay(for: activeProfile, triggerWebStart: !chromeStore.voice.voice.active)
                            },
                            onOpenMeetingRecorder: { hostID in
                                openMeetingRecorderIfUnlocked(hostID: hostID)
                            },
                            onStartFlashcardStudy: { vaultID, vaultName, hostID, focusPath in
                                openFlashcardStudyIfUnlocked(
                                    vaultID: vaultID,
                                    vaultName: vaultName,
                                    hostID: hostID,
                                    focusPath: focusPath
                                )
                            },
                            onOpenImportTriage: { vaultID, vaultName, hostID in
                                openImportTriageIfUnlocked(
                                    vaultID: vaultID,
                                    vaultName: vaultName,
                                    hostID: hostID
                                )
                            },
                            onAskVaultAI: { vaultID, promptText, hostID in
                                handleAskVaultAI(
                                    vaultID: vaultID,
                                    promptText: promptText,
                                    hostID: hostID,
                                    profile: activeProfile
                                )
                            },
                            onShareRouteQR: { payload, serverName, badge in
                                openRouteHandoffQRIfUnlocked(
                                    payload: payload,
                                    serverName: serverName,
                                    colorBadge: badge
                                )
                            }
                        )
                        .transition(.opacity)
                        .zIndex(10)
                        .task(id: "\(activeProfile.id.uuidString):\(fastPathRouter.warmupState.rawValue)") {
                            // Pre-warm `PocketWebViewController` off-screen strictly AFTER
                            // the first SwiftUI fast-path frame has rendered (PA-361).
                            guard fastPathRouter.shouldShowNativeSurface,
                                  fastPathRouter.warmupState == .idle,
                                  !appLock.isLocked else { return }
                            try? await Task.sleep(nanoseconds: 120_000_000)
                            guard !Task.isCancelled,
                                  !appLock.isLocked,
                                  fastPathRouter.shouldShowNativeSurface else { return }
                            fastPathRouter.beginDeferredWebViewPrewarm(hasActiveProfile: true)
                        }

                        if let toast = toastPresenter.currentToast {
                            ToastOverlayView(
                                toast: toast,
                                isDarkSurface: fastPathRouter.selectedTarget?.isTerminalSession == true
                            )
                            .padding(.top, 8)
                            .transition(.move(edge: .top).combined(with: .opacity))
                            .zIndex(30)
                        }
                    }

                    if showingCommandPalette && !appLock.isLocked {
                        CommandPaletteView(
                            paletteStore: commandPaletteStore,
                            activeProfile: activeProfile,
                            allProfiles: store.profiles,
                            isMultiWindowSupported: isMultiWindowSupported,
                            hasOfflineNotes: offlineNotesStore.hasCachedNotes(for: activeProfile),
                            isLocked: appLock.isLocked,
                            isDarkSurface: isDarkSurfaceActive,
                            containerSize: shellBounds,
                            onSelectItem: { item, openInNewWindow in
                                handleCommandPaletteSelection(
                                    item,
                                    openInNewWindow: openInNewWindow,
                                    activeProfile: activeProfile
                                )
                            },
                            onDismiss: {
                                showingCommandPalette = false
                            }
                        )
                        .transition(.opacity.combined(with: .scale(scale: 0.96, anchor: .top)))
                        .zIndex(50)
                    }

                    if chromeStore.isVoiceModePresented {
                        VoiceModeView(
                            state: chromeStore.voiceMode,
                            containerSize: shellBounds,
                            onPrimaryTap: {
                                guard let action = chromeStore.voiceMode.actionForPrimaryTap(
                                    isLocked: appLock.isLocked
                                ) else { return }
                                chromeActionCommand = WebChromeActionCommand(payload: action)
                            },
                            onToggleMute: {
                                guard let action = chromeStore.voiceMode.actionForToggleMute(
                                    isLocked: appLock.isLocked
                                ) else { return }
                                chromeActionCommand = WebChromeActionCommand(payload: action)
                            },
                            onEnd: {
                                if let stopAction = chromeStore.endVoiceModeSession() {
                                    chromeActionCommand = WebChromeActionCommand(payload: stopAction)
                                }
                            },
                            onMinimize: {
                                chromeStore.dismissVoiceMode()
                            },
                            onOpenApprovals: {
                                chromeStore.dismissVoiceMode()
                                let context = deepLinkContext(for: activeProfile)
                                let resolved = DeepLinkRouter.resolve(action: .openAgents, context: context, hostID: nil)
                                dispatchResolvedRoute(
                                    resolved,
                                    profile: activeProfile,
                                    actionOverride: nil,
                                    notificationTag: nil
                                )
                            }
                        )
                        .transition(.opacity.combined(with: .move(edge: .bottom)))
                        .zIndex(60)
                    }
                }
                .animation(
                    reduceMotion ? nil : .spring(response: 0.28, dampingFraction: 0.86),
                    value: showingCommandPalette
                )
                .animation(
                    reduceMotion ? nil : .spring(response: 0.34, dampingFraction: 0.86),
                    value: chromeStore.isVoiceModePresented
                )
                .background(
                    ZStack {
                        GeometryReader { proxy in
                            Color.clear
                                .onAppear { shellBounds = proxy.size }
                                .onChange(of: proxy.size) { _, newSize in shellBounds = newSize }
                        }
                        .ignoresSafeArea(.keyboard)

                        // Anchors `AVSampleBufferDisplayLayer` inside the window hierarchy
                        // for opt-in `FreeDev` PiP mini-monitor (`PA-358`).
                        PiPStatusHostView()
                            .frame(width: 1, height: 1)
                            .allowsHitTesting(false)
                            .accessibilityHidden(true)
                    }
                )
            } else {
                ServerOnboardingView(
                    mode: .initial,
                    store: store,
                    onComplete: { _ in
                        pinnedProfileID = nil
                        initialURL = nil
                        shellState.loadError = nil
                        reloadToken &+= 1
                        flushCookiesToken &+= 1
                        reconcileActiveServerContextIfNeeded()
                    }
                )
                .preferredColorScheme(.light)
            }

            // Synchronous fallback while `SceneLockWindowHost` waits for its
            // `UIWindowScene` on the very first frame; once attached, the
            // dedicated `.alert + 1` UIWindow covers all sheets and modals.
            if appLock.isLocked && !hasLockWindow {
                LockScreenView(appLock: appLock)
                    .transition(.opacity)
                    .preferredColorScheme(.light)
            }
        }
        .background(
            SceneLockWindowHost(
                appLock: appLock,
                isLocked: appLock.isLocked,
                onWindowOverlayChanged: { hasLockWindow = $0 }
            )
        )
        .background(
            SceneAppearanceWindowHost(
                interfaceStyle: resolvedWindowInterfaceStyle
            )
            .frame(width: 0, height: 0)
            .allowsHitTesting(false)
        )
        .preferredColorScheme(resolvedPreferredColorScheme)
        .onAppear {
            chromeStore.setDockSuppressedForWideLayout(isWideIPadFrameActive)
        }
        .onChange(of: isWideIPadFrameActive) { _, isWide in
            chromeStore.setDockSuppressedForWideLayout(isWide)
        }
        .sheet(isPresented: switcherPresentedBinding, onDismiss: {
            promotePendingNextSheetIfAllowed()
        }) {
            ServerSwitcherView(
                store: store,
                appLock: appLock,
                windowProfile: activeProfile,
                currentURL: shellState.currentURL,
                onReload: {
                    reloadToken &+= 1
                },
                onAddServer: {
                    presentNativeSheet(.onboarding(.add()))
                },
                onEditServer: { profile in
                    presentNativeSheet(.onboarding(.edit(profile)))
                },
                onDismiss: {
                    // When switching servers inside a pinned breakout window,
                    // follow the newly selected active server and wipe prior server state.
                    if pinnedProfileID != nil && store.activeProfileID != pinnedProfileID {
                        pinnedProfileID = nil
                        initialURL = nil
                        reconcileActiveServerContextIfNeeded()
                    }
                    showingSwitcher = false
                },
                onOpenCommandPalette: {
                    openCommandPaletteIfUnlocked()
                },
                onOpenOfflineReader: {
                    openOfflineReaderIfUnlocked()
                },
                onOpenDiagnostics: {
                    openDiagnosticsIfUnlocked()
                },
                onOpenMeetingRecorder: {
                    openMeetingRecorderIfUnlocked(hostID: nil)
                },
                onOpenOpsConsole: {
                    let hostID = activeProfile.flatMap { lastRouteStore.lastHostID(for: $0.id) }
                        ?? nativeHomeStore.selectedHostID
                    openOpsConsoleIfUnlocked(tab: .cron, hostID: hostID)
                },
                onOpenFleetAdmin: {
                    let hostID = activeProfile.flatMap { lastRouteStore.lastHostID(for: $0.id) }
                        ?? nativeHomeStore.selectedHostID
                    openFleetAdminIfUnlocked(tab: .hosts, hostID: hostID)
                },
                onOpenDeviceApproval: {
                    openDeviceApprovalIfUnlocked()
                },
                onShareRouteQR: { payload, serverName, badge in
                    openRouteHandoffQRIfUnlocked(
                        payload: payload,
                        serverName: serverName,
                        colorBadge: badge
                    )
                },
                fastPathRouter: fastPathRouter
            )
            .presentationDetents([.medium, .large])
            .presentationDragIndicator(.visible)
            .presentationBackground(PocketTheme.elevated)
            .preferredColorScheme(.light)
            .onAppear {
                appLock.refreshAvailability()
                OnDeviceSummaryManager.shared.refreshAvailability()
                offlineNotesStore.refresh(for: activeProfile)
                SharedContainerCoordinator.shared.refreshPendingCounts(forActiveProfileID: activeProfile?.id)
            }
        }
        .sheet(isPresented: offlineReaderBinding, onDismiss: {
            promotePendingNextSheetIfAllowed()
        }) {
            OfflineReaderView(
                notesStore: offlineNotesStore,
                appLock: appLock,
                profile: activeProfile,
                onOpenInWebView: { hashRoute in
                    guard let profile = activeProfile else { return }
                    let context = deepLinkContext(for: profile)
                    if let resolved = DeepLinkRouter.resolve(rawRoute: hashRoute, context: context) {
                        dispatchResolvedRoute(
                            resolved,
                            profile: profile,
                            actionOverride: nil,
                            notificationTag: nil
                        )
                    }
                },
                onStartFlashcardStudy: { vaultID, vaultName, hostID, focusPath in
                    openFlashcardStudyIfUnlocked(
                        vaultID: vaultID,
                        vaultName: vaultName,
                        hostID: hostID,
                        focusPath: focusPath
                    )
                },
                onDismiss: {
                    showingOfflineReader = false
                }
            )
        }
        .sheet(isPresented: diagnosticsBinding, onDismiss: {
            promotePendingNextSheetIfAllowed()
        }) {
            DiagnosticsView(
                store: store,
                appLock: appLock,
                onDismiss: {
                    showingDiagnostics = false
                }
            )
            .presentationDetents([.large])
            .presentationDragIndicator(.visible)
            .presentationBackground(PocketTheme.elevated)
            .preferredColorScheme(.light)
        }
        .sheet(item: onboardingSheetBinding, onDismiss: {
            promotePendingNextSheetIfAllowed()
        }) { mode in
            ServerOnboardingView(
                mode: mode,
                store: store,
                onComplete: { _ in
                    pinnedProfileID = nil
                    initialURL = nil
                    onboardingSheetMode = nil
                    shellState.loadError = nil
                    if !mode.isEditing {
                        reloadToken &+= 1
                        flushCookiesToken &+= 1
                    }
                    reconcileActiveServerContextIfNeeded()
                },
                onCancel: {
                    onboardingSheetMode = nil
                }
            )
            .preferredColorScheme(.light)
        }
        .sheet(isPresented: nativeQuickCaptureBinding, onDismiss: {
            nativeQuickCaptureAutoScan = false
            promotePendingNextSheetIfAllowed()
        }) {
            NativeQuickCaptureView(
                profile: activeProfile,
                initialHostID: nativeQuickCaptureHostID,
                appLock: appLock,
                autoLaunchDocumentScanner: nativeQuickCaptureAutoScan,
                onCancel: {
                    showingNativeQuickCapture = false
                    nativeQuickCaptureAutoScan = false
                },
                onCompleted: { confirmationMessage in
                    showingNativeQuickCapture = false
                    nativeQuickCaptureAutoScan = false
                    toastPresenter.show(
                        NativeToastPayload(kind: .success, message: confirmationMessage),
                        isLocked: appLock.isLocked
                    )
                },
                onOpenMeetingRecorder: {
                    openMeetingRecorderIfUnlocked(hostID: nativeQuickCaptureHostID)
                }
            )
        }
        .sheet(isPresented: meetingRecorderBinding, onDismiss: {
            promotePendingNextSheetIfAllowed()
        }) {
            MeetingRecorderView(
                recorder: meetingRecorder,
                appLock: appLock,
                profile: activeProfile,
                initialHostID: meetingRecorderHostID,
                onDismiss: {
                    showingMeetingRecorder = false
                }
            )
            .presentationDetents([.large])
            .presentationDragIndicator(.visible)
            .presentationBackground(PocketTheme.elevated)
            .preferredColorScheme(.light)
        }
        .sheet(isPresented: attentionInboxBinding, onDismiss: {
            promotePendingNextSheetIfAllowed()
        }) {
            AttentionInboxView(
                inboxStore: attentionInboxStore,
                appLock: appLock,
                profile: activeProfile,
                activeHostID: activeProfile.flatMap { lastRouteStore.lastHostID(for: $0.id) },
                initialSection: attentionInboxSection,
                onOpenRoute: { rawRoute in
                    guard let profile = activeProfile else { return }
                    let context = deepLinkContext(for: profile)
                    if let resolved = DeepLinkRouter.resolve(rawRoute: rawRoute, context: context) {
                        dispatchResolvedRoute(
                            resolved,
                            profile: profile,
                            actionOverride: nil,
                            notificationTag: nil
                        )
                    }
                },
                onOpenDiffViewer: { diffReq in
                    openDiffViewerIfUnlocked(diffReq)
                },
                onOpenCiLogViewer: { logReq in
                    openCiLogViewerIfUnlocked(logReq)
                },
                onOpenOpsConsole: { tab, hostID in
                    openOpsConsoleIfUnlocked(tab: tab, hostID: hostID)
                },
                onOpenDeviceApproval: {
                    openDeviceApprovalIfUnlocked()
                },
                onOpenBrowser: { browserReq in
                    openNativeBrowserIfUnlocked(browserReq)
                },
                onStartFlashcardStudy: { vaultID, vaultName, hostID, focusPath in
                    openFlashcardStudyIfUnlocked(
                        vaultID: vaultID,
                        vaultName: vaultName,
                        hostID: hostID,
                        focusPath: focusPath
                    )
                },
                onOpenImportTriage: { vaultID, vaultName, hostID in
                    openImportTriageIfUnlocked(
                        vaultID: vaultID,
                        vaultName: vaultName,
                        hostID: hostID
                    )
                },
                defaultImportVault: nativeHomeStore.vaults.first.map { ($0.vaultID, $0.name, $0.hostID) },
                onInboxWebEvent: { payload in
                    inboxEventCommand = WebAttentionInboxEventCommand(payload: payload)
                    if let approvalID = payload.approvalId, payload.kind == .approvalResolved {
                        chromeStore.applyDismissApprovalBanner(
                            DismissApprovalBannerPayload(approvalId: approvalID)
                        )
                    }
                },
                onDismiss: {
                    showingAttentionInbox = false
                }
            )
            .presentationDetents([.large])
            .presentationDragIndicator(.visible)
        }
        .sheet(isPresented: macroEditorBinding, onDismiss: {
            promotePendingNextSheetIfAllowed()
        }) {
            TerminalMacroEditorSheet(
                macroStore: terminalMacroStore,
                appLock: appLock,
                onDismiss: {
                    showingMacroEditor = false
                }
            )
            .presentationDetents([.medium, .large])
            .presentationDragIndicator(.visible)
        }
        .sheet(item: diffViewerBinding, onDismiss: {
            diffViewerStore.clearAll()
            promotePendingNextSheetIfAllowed()
        }) { diffRequest in
            NativeDiffViewerView(
                diffStore: diffViewerStore,
                appLock: appLock,
                profile: activeProfile,
                request: diffRequest,
                onAskAgent: { payload in
                    handleDiffAskAgent(payload)
                },
                onOpenFileBrowser: { fileRequest in
                    openFileBrowserIfUnlocked(fileRequest)
                },
                onShareRouteQR: { payload, serverName, badge in
                    openRouteHandoffQRIfUnlocked(
                        payload: payload,
                        serverName: serverName,
                        colorBadge: badge
                    )
                },
                onDismiss: {
                    activeDiffViewerRequest = nil
                    diffViewerStore.clearAll()
                }
            )
            .modifier(DiffViewerSheetSizingModifier())
            .presentationDragIndicator(.visible)
        }
        .sheet(item: fileBrowserBinding, onDismiss: {
            fileBrowserStore.clearAll()
            promotePendingNextSheetIfAllowed()
        }) { fileRequest in
            NativeFileBrowserView(
                browserStore: fileBrowserStore,
                appLock: appLock,
                profile: activeProfile,
                request: fileRequest,
                onAskAgent: { payload in
                    handleDiffAskAgent(payload)
                },
                onDismiss: {
                    activeFileBrowserRequest = nil
                    fileBrowserStore.clearAll()
                }
            )
            .modifier(DiffViewerSheetSizingModifier())
            .presentationDragIndicator(.visible)
        }
        .sheet(item: ciLogViewerBinding, onDismiss: {
            ciLogStore.clearAll()
            promotePendingNextSheetIfAllowed()
        }) { logRequest in
            NativeCiLogView(
                logStore: ciLogStore,
                appLock: appLock,
                profile: activeProfile,
                request: logRequest,
                onOpenRoute: { rawRoute in
                    guard let profile = activeProfile else { return }
                    let context = deepLinkContext(for: profile)
                    if let resolved = DeepLinkRouter.resolve(rawRoute: rawRoute, context: context) {
                        dispatchResolvedRoute(
                            resolved,
                            profile: profile,
                            actionOverride: nil,
                            notificationTag: nil
                        )
                    }
                },
                onFailureSent: { watchID, hostID in
                    inboxEventCommand = WebAttentionInboxEventCommand(
                        payload: AttentionInboxWebEventPayload(
                            kind: .ciFailureSent,
                            watchId: watchID,
                            hostId: hostID
                        )
                    )
                },
                onDismiss: {
                    activeCiLogRequest = nil
                    ciLogStore.clearAll()
                }
            )
            .modifier(DiffViewerSheetSizingModifier())
            .presentationDragIndicator(.visible)
        }
        .sheet(item: opsConsoleBinding, onDismiss: {
            opsConsoleStore.clearAll()
            promotePendingNextSheetIfAllowed()
        }) { opsRequest in
            NativeCronWebhooksView(
                opsStore: opsConsoleStore,
                appLock: appLock,
                profile: activeProfile,
                availableHosts: nativeHomeStore.hosts,
                initialHostID: opsRequest.hostID,
                initialTab: opsRequest.tab,
                onOpenCiLogViewer: { logReq in
                    openCiLogViewerIfUnlocked(logReq)
                },
                onOpenRoute: { rawRoute in
                    guard let profile = activeProfile else { return }
                    let context = deepLinkContext(for: profile)
                    if let resolved = DeepLinkRouter.resolve(rawRoute: rawRoute, context: context) {
                        dispatchResolvedRoute(
                            resolved,
                            profile: profile,
                            actionOverride: nil,
                            notificationTag: nil
                        )
                    }
                },
                onDismiss: {
                    activeOpsConsoleRequest = nil
                    opsConsoleStore.clearAll()
                }
            )
            .modifier(DiffViewerSheetSizingModifier())
            .presentationDragIndicator(.visible)
        }
        .sheet(item: routeHandoffQRBinding, onDismiss: {
            promotePendingNextSheetIfAllowed()
        }) { qrRequest in
            RouteHandoffQRView(
                appLock: appLock,
                payload: qrRequest.payload,
                serverName: qrRequest.serverName,
                colorBadge: qrRequest.colorBadge,
                onDismiss: {
                    activeRouteHandoffQR = nil
                }
            )
            .presentationDetents([.medium, .large])
            .presentationDragIndicator(.visible)
        }
        .sheet(isPresented: onDeviceSummaryBinding, onDismiss: {
            OnDeviceSummaryManager.shared.clearAll()
            promotePendingNextSheetIfAllowed()
        }) {
            OnDeviceSummarySheet(
                manager: OnDeviceSummaryManager.shared,
                appLock: appLock,
                onDismiss: {
                    showingOnDeviceSummary = false
                }
            )
            .presentationDetents([.medium, .large])
            .presentationDragIndicator(.visible)
        }
        .sheet(item: flashcardStudyBinding, onDismiss: {
            studyDeckStore.clearAll()
            offlineNotesStore.refresh(for: activeProfile)
            promotePendingNextSheetIfAllowed()
        }) { studyReq in
            NativeFlashcardStudyView(
                deckStore: studyDeckStore,
                appLock: appLock,
                profile: activeProfile,
                vaultID: studyReq.vaultID,
                vaultName: studyReq.vaultName,
                hostID: studyReq.hostID,
                focusPath: studyReq.focusPath,
                onOpenNoteInReader: { vaultID, vaultName, hostID, path in
                    guard fastPathRouter.isFastPathEnabled else { return }
                    fastPathRouter.selectNativeTarget(.notesVault(
                        vaultID: vaultID,
                        hostID: hostID,
                        name: vaultName,
                        initialNotePath: path
                    ))
                },
                onOpenInWebView: { hashRoute in
                    guard let profile = activeProfile else { return }
                    let context = deepLinkContext(for: profile)
                    if let resolved = DeepLinkRouter.resolve(rawRoute: hashRoute, context: context) {
                        dispatchResolvedRoute(
                            resolved,
                            profile: profile,
                            actionOverride: nil,
                            notificationTag: nil
                        )
                    }
                },
                onDismiss: {
                    activeFlashcardStudyRequest = nil
                    studyDeckStore.clearAll()
                }
            )
            .presentationDetents([.large])
            .presentationDragIndicator(.visible)
        }
        .sheet(item: newSessionSheetBinding, onDismiss: {
            sessionLauncherStore.clearAll()
            promotePendingNextSheetIfAllowed()
        }) { launchReq in
            if let profile = activeProfile {
                NativeNewSessionSheet(
                    store: sessionLauncherStore,
                    appLock: appLock,
                    profile: profile,
                    initialKind: launchReq.kind,
                    initialHostID: launchReq.hostID,
                    prefillCwd: launchReq.prefillCwd,
                    knownHosts: nativeHomeStore.hosts,
                    onCreated: { result in
                        handleSessionLaunchCreated(result, profile: profile)
                    },
                    onOpenWebCompose: { composeRoute in
                        handoffFromFastPathToWebView(
                            hashRoute: composeRoute,
                            reason: .compose,
                            profile: profile
                        )
                    },
                    onOpenWorktreeManager: { hostID, cwd in
                        openWorktreeManagerIfUnlocked(hostID: hostID, focusedProjectCwd: cwd)
                    },
                    onDismiss: {
                        activeNewSessionRequest = nil
                        sessionLauncherStore.clearAll()
                    }
                )
                .presentationDetents([.large])
                .presentationDragIndicator(.visible)
            }
        }
        .sheet(isPresented: usageDetailBinding, onDismiss: {
            promotePendingNextSheetIfAllowed()
        }) {
            if let profile = activeProfile {
                NativeUsageDetailSheet(
                    usageStore: usageStore,
                    appLock: appLock,
                    profile: profile,
                    knownHosts: nativeHomeStore.hosts,
                    observedSessionSpend: nativeChatStore.observedSpendSummary,
                    onDismiss: {
                        showingUsageDetail = false
                    }
                )
                .presentationDetents([.medium, .large])
                .presentationDragIndicator(.visible)
            }
        }
        .sheet(isPresented: deviceApprovalBinding, onDismiss: {
            deviceApprovalStore.clearAll()
            promotePendingNextSheetIfAllowed()
        }) {
            NativeDeviceApprovalView(
                approvalStore: deviceApprovalStore,
                appLock: appLock,
                profile: activeProfile,
                onDismiss: {
                    showingDeviceApproval = false
                    deviceApprovalStore.clearAll()
                }
            )
            .modifier(DiffViewerSheetSizingModifier())
            .presentationDragIndicator(.visible)
        }
        .sheet(item: fleetAdminBinding, onDismiss: {
            fleetAdminStore.clearAll()
            promotePendingNextSheetIfAllowed()
        }) { adminRequest in
            NativeFleetAdminView(
                adminStore: fleetAdminStore,
                appLock: appLock,
                profile: activeProfile,
                initialHostID: adminRequest.hostID,
                initialTab: adminRequest.tab,
                onOpenDeviceApproval: {
                    openDeviceApprovalIfUnlocked()
                },
                onDismiss: {
                    activeFleetAdminRequest = nil
                    fleetAdminStore.clearAll()
                }
            )
            .modifier(DiffViewerSheetSizingModifier())
            .presentationDragIndicator(.visible)
        }
        .sheet(item: importTriageBinding, onDismiss: {
            importTriageStore.clearAll()
            promotePendingNextSheetIfAllowed()
        }) { triageReq in
            NativeImportTriageView(
                triageStore: importTriageStore,
                appLock: appLock,
                profile: activeProfile,
                vaultID: triageReq.vaultID,
                vaultName: triageReq.vaultName,
                hostID: triageReq.hostID,
                onOpenLandedNote: { landedPath in
                    if fastPathRouter.isFastPathEnabled {
                        fastPathRouter.selectNativeTarget(.notesVault(
                            vaultID: triageReq.vaultID,
                            hostID: triageReq.hostID,
                            name: triageReq.vaultName,
                            initialNotePath: landedPath
                        ))
                    } else if let profile = activeProfile {
                        let route = AttentionInboxRequestBuilder.buildNoteHashRoute(
                            vaultID: triageReq.vaultID,
                            notePath: landedPath,
                            hostID: triageReq.hostID
                        )
                        handoffFromFastPathToWebView(hashRoute: route, reason: .notes, profile: profile)
                    }
                },
                onDismiss: {
                    activeImportTriageRequest = nil
                    importTriageStore.clearAll()
                }
            )
            .modifier(DiffViewerSheetSizingModifier())
            .presentationDragIndicator(.visible)
        }
        .onOpenURL { url in
            handleDeepLink(url)
        }
        .onContinueUserActivity(WindowLaunchRequest.activityType) { activity in
            guard let request = WindowLaunchRequest.from(userActivity: activity) else { return }
            switch deferredUnlock.enqueue(.userActivity(request), isLocked: appLock.isLocked) {
            case .allow:
                applyLaunchRequest(request)
            case .deferUntilUnlocked, .deny:
                break
            }
        }
        .onContinueUserActivity(SpotlightConstants.searchableItemActionType) { activity in
            handleSpotlightActivity(activity)
        }
        .onContinueUserActivity(HandoffConstants.activityType) { activity in
            handleHandoffActivity(activity)
        }
        .focusedSceneValue(
            \.pocketAgentSceneActions,
            appLock.isLocked || activeProfile == nil
                ? nil
                : currentSceneActions
        )
        .onChange(of: fastPathRouter.selectedTarget) { _, newTarget in
            // Keep `sessionTabStore` aligned when navigating in compact/narrow iPad
            // Split View or Slide Over so moving between wide and narrow while a turn is
            // running preserves the tab pool. iPhone never uses the tab pool (PA-446).
            guard usesSessionTabPool,
                  !appLock.isLocked,
                  !isWideIPadFrameActive,
                  let newTarget,
                  sessionTabStore.activeTarget != newTarget else {
                return
            }
            _ = sessionTabStore.openPreview(newTarget)
        }
        .onChange(of: nativeHomeStore.requiresWebLogin) { _, requiresLogin in
            if requiresLogin {
                fastPathRouter.handleUnauthorizedHandoff()
            }
        }
        .sheet(item: worktreeManagerBinding, onDismiss: {
            worktreeManagerStore.clearAll()
            promotePendingNextSheetIfAllowed()
        }) { wtReq in
            if let profile = activeProfile {
                NativeWorktreeManagerView(
                    store: worktreeManagerStore,
                    appLock: appLock,
                    profile: profile,
                    hostID: wtReq.hostID,
                    focusedProjectCwd: wtReq.focusedProjectCwd,
                    availableAgents: sessionLauncherStore.agents,
                    onOpenSession: { target in
                        activeWorktreeManagerRequest = nil
                        fastPathRouter.selectNativeTarget(target)
                    },
                    onCreatedAndLaunched: { result in
                        activeWorktreeManagerRequest = nil
                        handleSessionLaunchCreated(result, profile: profile)
                    },
                    onLaunchNewSessionInWorktree: { cwd, hostID in
                        openNewSessionLauncherIfUnlocked(
                            kind: .codingSession,
                            hostID: hostID,
                            prefillCwd: cwd
                        )
                    },
                    onDismiss: {
                        activeWorktreeManagerRequest = nil
                        worktreeManagerStore.clearAll()
                    }
                )
                .modifier(DiffViewerSheetSizingModifier())
                .presentationDragIndicator(.visible)
            }
        }
        .sheet(isPresented: globalSearchBinding, onDismiss: {
            globalSearchStore.clearAll()
            promotePendingNextSheetIfAllowed()
        }) {
            if let profile = activeProfile {
                NativeGlobalSearchView(
                    searchStore: globalSearchStore,
                    appLock: appLock,
                    profile: profile,
                    knownHosts: nativeHomeStore.hosts,
                    knownVaultNames: nativeHomeStore.vaults.map(\.name),
                    onSelectTranscriptHit: { hit in
                        openGlobalSearchTranscriptHit(hit, profile: profile)
                    },
                    onSelectNoteHit: { hit in
                        openGlobalSearchNoteHit(hit, profile: profile)
                    },
                    onOpenFullWebView: { hashRoute, reason in
                        showingGlobalSearch = false
                        globalSearchStore.clearAll()
                        handoffFromFastPathToWebView(
                            hashRoute: hashRoute,
                            reason: reason,
                            profile: profile
                        )
                    },
                    onDismiss: {
                        showingGlobalSearch = false
                        globalSearchStore.clearAll()
                    }
                )
                .modifier(DiffViewerSheetSizingModifier())
                .presentationDragIndicator(.visible)
            }
        }
        .sheet(item: globalSearchTargetBinding, onDismiss: {
            promotePendingNextSheetIfAllowed()
        }) { target in
            if let profile = activeProfile {
                NavigationStack {
                    switch target {
                    case .plannerChat, .codingSession, .conversation:
                        IOSSharedChatHostView(
                            chatStore: sessionTabStore.fallbackChatStore,
                            usageStore: usageStore,
                            appLock: appLock,
                            scrollMemory: chatScrollMemory,
                            profile: profile,
                            target: target,
                            projects: nativeHomeStore.projects,
                            isManagedByTabPool: false,
                            isTabBarVisible: false,
                            showsCompactNavigationChrome: true,
                            shouldKeepStreamOnDisappear: { false },
                            onOpenFullWebView: { hashRoute in
                                activeGlobalSearchTarget = nil
                                handoffFromFastPathToWebView(
                                    hashRoute: hashRoute,
                                    reason: .fullWebView,
                                    profile: profile
                                )
                            },
                            onOpenDiffViewer: { diffReq in
                                openDiffViewerIfUnlocked(diffReq)
                            },
                            onOpenFileBrowser: { fileReq in
                                openFileBrowserIfUnlocked(fileReq)
                            },
                            onOpenBrowser: { browserReq in
                                openNativeBrowserIfUnlocked(browserReq)
                            },
                            onOpenParentChat: { parentChatID in
                                activeGlobalSearchTarget = .plannerChat(
                                    chatID: parentChatID,
                                    hostID: target.hostID,
                                    title: "Parent Chat",
                                    workspaceName: sessionTabStore.fallbackChatStore.plannerMetadata?.workspaceName
                                )
                            },
                            onSessionStopped: {
                                Task { @MainActor in
                                    await nativeHomeStore.refresh(for: profile)
                                }
                            },
                            onRequestNewSession: { hostID, cwd in
                                activeGlobalSearchTarget = nil
                                openNewSessionLauncherIfUnlocked(
                                    kind: .codingSession,
                                    hostID: hostID ?? nativeHomeStore.selectedHostID,
                                    prefillCwd: cwd
                                )
                            },
                            onSessionResumed: { oldTargetID, newTarget, prompt, attachmentIDs in
                                guard !appLock.isLocked else { return }
                                chatScrollMemory.clear(targetID: oldTargetID)
                                sessionTabStore.fallbackChatStore.queueInitialPromptForLaunch(
                                    prompt,
                                    profileID: profile.id,
                                    targetID: newTarget.id,
                                    attachmentIDs: attachmentIDs
                                )
                                activeGlobalSearchTarget = newTarget
                                Task { @MainActor in
                                    await nativeHomeStore.refresh(for: profile)
                                }
                            },
                            onOpenVoiceMode: {
                                activeGlobalSearchTarget = nil
                                openVoiceModeOverlay(for: profile, triggerWebStart: !chromeStore.voice.voice.active)
                            },
                            onOpenMeetingRecorder: { hostID in
                                activeGlobalSearchTarget = nil
                                openMeetingRecorderIfUnlocked(hostID: hostID)
                            },
                            onShareRouteQR: { payload, serverName, badge in
                                activeGlobalSearchTarget = nil
                                openRouteHandoffQRIfUnlocked(
                                    payload: payload,
                                    serverName: serverName,
                                    colorBadge: badge
                                )
                            },
                            onToast: { toast in
                                toastPresenter.show(toast, isLocked: appLock.isLocked)
                            },
                            onApprovalResolved: { _ in
                                Task { @MainActor in
                                    await nativeHomeStore.refresh(for: profile)
                                }
                            }
                        )
                        .id(target.id)
                        .toolbar {
                            ToolbarItem(placement: .cancellationAction) {
                                Button("Done") {
                                    activeGlobalSearchTarget = nil
                                }
                            }
                        }
                    case .notesVault(let vaultID, let hostID, let name, let initialNotePath):
                        NativeNotesBrowserView(
                            notesStore: sessionTabStore.fallbackNotesStore,
                            editorStore: noteEditorStore,
                            annotationsStore: sessionTabStore.fallbackAnnotationsStore,
                            pendingPdfInkStore: sessionTabStore.pendingPdfInkStore,
                            appLock: appLock,
                            profile: profile,
                            vaultID: vaultID,
                            vaultName: name,
                            hostID: hostID,
                            initialNotePath: initialNotePath,
                            onOpenFullWebView: { hashRoute in
                                activeGlobalSearchTarget = nil
                                handoffFromFastPathToWebView(
                                    hashRoute: hashRoute,
                                    reason: .notes,
                                    profile: profile
                                )
                            },
                            onStartFlashcardStudy: { vid, vname, hid, focusPath in
                                openFlashcardStudyIfUnlocked(
                                    vaultID: vid,
                                    vaultName: vname,
                                    hostID: hid,
                                    focusPath: focusPath
                                )
                            },
                            onOpenImportTriage: { vid, vname, hid in
                                openImportTriageIfUnlocked(vaultID: vid, vaultName: vname, hostID: hid)
                            },
                            onResumeUnsavedDraft: { draftVaultID, draftHostID, draftVaultName, draftNotePath in
                                nativeNotesStore.bumpOpenNoteRequestNonce()
                                activeGlobalSearchTarget = .notesVault(
                                    vaultID: draftVaultID,
                                    hostID: draftHostID,
                                    name: draftVaultName,
                                    initialNotePath: draftNotePath
                                )
                            }
                        )
                        .toolbar {
                            ToolbarItem(placement: .cancellationAction) {
                                Button("Done") {
                                    activeGlobalSearchTarget = nil
                                }
                            }
                        }
                    case .terminalSession, .docWorkspace:
                        EmptyView()
                    }
                }
                .modifier(DiffViewerSheetSizingModifier())
                .presentationDragIndicator(.visible)
            }
        }
        .fullScreenCover(item: browserViewerBinding, onDismiss: {
            browserStore.disconnectAndWipe()
            promotePendingNextSheetIfAllowed()
        }) { browserReq in
            if let profile = activeProfile {
                NativeBrowserView(
                    browserStore: browserStore,
                    appLock: appLock,
                    profile: profile,
                    request: browserReq,
                    onOpenFullWebView: { hashRoute in
                        activeBrowserRequest = nil
                        browserStore.disconnectAndWipe()
                        handoffFromFastPathToWebView(
                            hashRoute: hashRoute,
                            reason: .fullWebView,
                            profile: profile
                        )
                    },
                    onHelpResolved: { helpID, outcome in
                        sessionTabStore.markBrowserHelpResolvedLocally(helpID: helpID, outcome: outcome)
                        attentionInboxStore.removeBrowserHelp(helpID: helpID, browserID: browserReq.browserID)
                        Task { @MainActor in
                            await nativeHomeStore.refresh(for: profile)
                            if fastPathRouter.isShowingMissionControl {
                                await missionControlStore.refresh(
                                    for: profile,
                                    knownHosts: nativeHomeStore.hosts,
                                    silent: true
                                )
                            }
                        }
                    },
                    onDismiss: {
                        activeBrowserRequest = nil
                        browserStore.disconnectAndWipe()
                    }
                )
            }
        }
        .onChange(of: appLock.isLocked) { _, newLocked in
            chromeStore.setLocked(newLocked)
            attentionInboxStore.setLocked(newLocked)
            fastPathRouter.setLocked(newLocked)
            nativeHomeStore.setLocked(newLocked)
            sessionTabStore.setLocked(newLocked)
            studyDeckStore.setLocked(newLocked)
            fileBrowserStore.setLocked(newLocked)
            ciLogStore.setLocked(newLocked)
            opsConsoleStore.setLocked(newLocked)
            sessionLauncherStore.setLocked(newLocked)
            missionControlStore.setLocked(newLocked)
            usageStore.setLocked(newLocked)
            deviceApprovalStore.setLocked(newLocked)
            fleetAdminStore.setLocked(newLocked)
            noteEditorStore.setLocked(newLocked)
            importTriageStore.setLocked(newLocked)
            workspaceInspectorStore.setLocked(newLocked)
            worktreeManagerStore.setLocked(newLocked)
            browserStore.setLocked(newLocked)
            globalSearchStore.setLocked(newLocked)
            pairedTerminalStore.setLocked(newLocked)
            inspectorFileBrowserStore.setLocked(newLocked)
            OnDeviceSummaryManager.shared.setLocked(newLocked)
            KeepAwakeManager.shared.setLocked(newLocked)
            SpokenCueService.shared.setLocked(newLocked)
            SpotlightIndexManager.shared.setLocked(newLocked, profiles: store.profiles)
            commandPaletteStore.setLocked(newLocked)
            HandoffManager.shared.setLocked(newLocked)
            pipMonitor.setLocked(newLocked)
            WatchConnectivityBridge.shared.handleAppLockChanged(
                isLocked: newLocked,
                activeProfile: activeProfile
            )
            if newLocked {
                toastPresenter.dismiss()
                chatScrollMemory.clearAll()
                wipeSharedChatCaches(reason: .locked)
                shellState.windowTitle = nil
                wideIPadDockedLeadingInset = 0
                wideIPadDockedTrailingInset = 0
                diffViewerStore.clearAll()
                inspectorDiffStore.clearAll()
                inspectorFileBrowserStore.clearAll()
                pairedTerminalStore.disconnectAndWipe()
                workspaceInspectorStore.clearTransientState()
                worktreeManagerStore.clearAll()
                dismissPresentedSwiftUISheets()
                deferredUnlock.clear()
                SharedContainerCoordinator.shared.markWidgetLocked(for: activeProfile)
            } else {
                didAttemptAutoUnlock = false
                offlineNotesStore.handleUnlock(for: activeProfile)
                let droppedStudyRatings = studyDeckStore.unsyncedMemoryDiscardCountOnLastLock
                if droppedStudyRatings > 0 {
                    studyDeckStore.acknowledgeUnsyncedMemoryDiscardNotice()
                    toastPresenter.show(
                        NativeToastPayload(
                            kind: .info,
                            message: "Cleared \(droppedStudyRatings) unsynced study rating\(droppedStudyRatings == 1 ? "" : "s") when locked (Offline Cache is off)."
                        ),
                        isLocked: false
                    )
                }
                if scenePhase == .active {
                    consumePendingIntentIfReady()
                    consumeDeferredUnlockEventIfReady()
                    if let profile = activeProfile {
                        Task { @MainActor in
                            await SharedContainerCoordinator.shared.refreshEntityCache(for: profile)
                            await SharedContainerCoordinator.shared.refreshWidgetSummary(
                                for: profile,
                                isLocked: false
                            )
                            await offlineNotesStore.flushStudySyncQueue(for: profile, isLocked: appLock.isLocked)
                            await meetingRecorder.uploadAllPending(for: profile, isLocked: appLock.isLocked)
                            if fastPathRouter.shouldShowNativeSurface {
                                await nativeHomeStore.refresh(for: profile)
                                await usageStore.refresh(for: profile, knownHosts: nativeHomeStore.hosts, silent: true)
                                await docWorkspacesStore.refreshWorkspaces(
                                    profile: profile,
                                    hostID: profile.kind == .hub ? nativeHomeStore.selectedHostID : nil,
                                    hostLabel: nativeHomeStore.selectedHostLabel
                                )
                            }
                        }
                    }
                }
            }
        }
        .onChange(of: appLock.isEnabled) { _, newEnabled in
            if !newEnabled {
                deferredUnlock.clear()
            }
        }
        .onChange(of: shellState.loadError != nil) { _, hasError in
            chromeStore.setHasLoadError(hasError)
        }
        .onChange(of: fastPathRouter.isFastPathEnabled) { _, enabled in
            if !enabled {
                nativeHomeStore.clearAll()
                sessionTabStore.clearAll()
                wipeSharedChatCaches(reason: .dismissed)
                noteEditorStore.clearAll()
                importTriageStore.clearAll()
                inspectorDiffStore.clearAll()
                inspectorFileBrowserStore.clearAll()
                pairedTerminalStore.disconnectAndWipe()
                workspaceInspectorStore.clearTransientState()
                worktreeManagerStore.clearAll()
                sessionLauncherStore.clearAll()
                missionControlStore.clearAll()
                usageStore.clearAll()
                wideIPadDockedLeadingInset = 0
                wideIPadDockedTrailingInset = 0
            } else if let profile = activeProfile, !appLock.isLocked {
                Task { @MainActor in
                    await nativeHomeStore.refresh(for: profile)
                    await usageStore.refresh(for: profile, knownHosts: nativeHomeStore.hosts, silent: true)
                    await docWorkspacesStore.refreshWorkspaces(
                        profile: profile,
                        hostID: profile.kind == .hub ? nativeHomeStore.selectedHostID : nil,
                        hostLabel: nativeHomeStore.selectedHostLabel
                    )
                }
            }
        }
        .onChange(of: fastPathRouter.isNativeTerminalEnabled) { _, enabled in
            if !enabled {
                _ = sessionTabStore.closeTerminalTabs()
                nativeTerminalStore.disconnectAndWipe()
            }
        }
        .onChange(of: intentRouter.pending) { _, newRequest in
            guard newRequest != nil, scenePhase == .active else { return }
            consumePendingIntentIfReady()
        }
        .onChange(of: store.activeProfileID) { _, _ in
            if launchRequest == nil {
                pinnedProfileID = nil
                initialURL = nil
            }
            let action = reconcileActiveServerContextIfNeeded()
            SharedContainerCoordinator.shared.syncServers(
                profiles: store.profiles,
                activeProfileID: store.activeProfileID
            )
            // Avoid duplicating per-window refresh/push/Watch sync when `.wipeAndReset`
            // just executed it above.
            if case .wipeAndReset = action {
                return
            }
            offlineNotesStore.refresh(for: activeProfile)
            RemotePushManager.shared.syncRegistration(for: activeProfile, force: true)
            WatchConnectivityBridge.shared.handleServerSwitched(
                to: activeProfile,
                isLocked: appLock.isLocked
            )
        }
        .onChange(of: activeServerContextKey) { _, _ in
            reconcileActiveServerContextIfNeeded()
        }
        .onChange(of: store.profiles) { _, newProfiles in
            SharedContainerCoordinator.shared.syncServers(
                profiles: newProfiles,
                activeProfileID: store.activeProfileID
            )
            SpotlightIndexManager.shared.syncServerProfiles(newProfiles)
            ICloudProfileSyncManager.shared.pushLocalChangesIfEligible()
            reconcileActiveServerContextIfNeeded()
            if newProfiles.isEmpty && fastPathRouter.activeSurface != .webView(.fastPathDisabled) {
                fastPathRouter.handleServerDeleted(remainingEmpty: true)
            }
        }
        .onChange(of: terminalMacroStore.lastUpdatedAtEpochMs) { _, _ in
            ICloudProfileSyncManager.shared.pushLocalChangesIfEligible()
        }
        .onAppear {
            reconcileActiveServerContextIfNeeded()
            let lockRef = appLock
            ICloudProfileSyncManager.shared.bind(
                serverStore: store,
                macroStore: terminalMacroStore,
                isLockedProvider: { [weak lockRef] in lockRef?.isLocked ?? false }
            )
        }
        .onChange(of: scenePhase) { _, newPhase in
            switch newPhase {
            case .background:
                flushCookiesToken &+= 1
                deferredUnlock.clear()
                toastPresenter.dismiss()
                nativeHomeStore.stopPolling()
                sessionTabStore.handleSceneDidEnterBackground()
                appLock.lockIfEnabled()
                if appLock.isLocked {
                    dismissPresentedSwiftUISheets()
                }
                didAttemptAutoUnlock = false
                if let profile = activeProfile {
                    Task { @MainActor in
                        await SharedContainerCoordinator.shared.syncSessionCookie(for: profile)
                        await SharedContainerCoordinator.shared.refreshWidgetSummary(
                            for: profile,
                            isLocked: appLock.isLocked
                        )
                    }
                }
            case .inactive:
                flushCookiesToken &+= 1
                nativeHomeStore.stopPolling()
            case .active:
                KeepAwakeManager.shared.setLocked(appLock.isLocked)
                appLock.refreshAvailability()
                ICloudProfileSyncManager.shared.syncNow(isLocked: appLock.isLocked)
                if let pendingLaunchURL = SharedContainerCoordinator.shared.pendingLaunchStore.consumeIfFresh() {
                    handleDeepLink(pendingLaunchURL)
                }
                if appLock.isLocked && !didAttemptAutoUnlock {
                    didAttemptAutoUnlock = true
                    Task { await appLock.unlock() }
                }
                consumePendingIntentIfReady()
                consumeDeferredUnlockEventIfReady()
                RemotePushManager.shared.syncRegistration(for: activeProfile)
                SharedContainerCoordinator.shared.refreshPendingCounts(forActiveProfileID: activeProfile?.id)
                if let profile = activeProfile {
                    offlineNotesStore.refresh(for: profile)
                    if fastPathRouter.shouldShowNativeSurface && !appLock.isLocked {
                        sessionTabStore.handleSceneDidBecomeActive(profile: profile)
                        if nativeTerminalStore.activeSessionID != nil {
                            sessionTabStore.handleNetworkPathChanged(
                                isOnline: NetworkPathObserver.shared.isOnline,
                                profile: profile
                            )
                        }
                    }
                    Task { @MainActor in
                        await SharedContainerCoordinator.shared.syncSessionCookie(for: profile)
                        await SharedContainerCoordinator.shared.flushCaptureQueue(for: profile)
                        await SharedContainerCoordinator.shared.refreshEntityCache(for: profile)
                        await SharedContainerCoordinator.shared.refreshWidgetSummary(
                            for: profile,
                            isLocked: appLock.isLocked
                        )
                        await offlineNotesStore.flushStudySyncQueue(for: profile, isLocked: appLock.isLocked)
                        await meetingRecorder.uploadAllPending(for: profile, isLocked: appLock.isLocked)
                    }
                }
            @unknown default:
                break
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.didReceiveMemoryWarningNotification)) { _ in
            sessionTabStore.handleMemoryWarning()
            NativeTranscriptMemoryCache.shared.removeAll()
        }
        .onReceive(NotificationCenter.default.publisher(for: NetworkPathObserver.networkDidChangeNotification)) { notification in
            let payload = notification.userInfo?[NetworkPathObserver.payloadUserInfoKey] as? NetworkChangeEventPayload
            let isOnline = payload?.online ?? NetworkPathObserver.shared.isOnline
            if !isOnline {
                nativeHomeStore.stopPolling()
            }
            guard !appLock.isLocked, fastPathRouter.shouldShowNativeSurface else {
                // Record true OS reachability without treating App Lock or WebView
                // handoff as offline, and strictly perform zero network activity.
                sessionTabStore.recordNetworkReachability(isOnline: isOnline)
                return
            }
            sessionTabStore.handleNetworkPathChanged(isOnline: isOnline, profile: activeProfile)
            if isOnline, let profile = activeProfile {
                handleNetworkPathRecovered(for: profile)
            }
        }
        .task {
            await handleRootInitialTask()
        }
        .task(id: unknownKindProbeTaskID) {
            await reconcileUnknownServerKindIfNeeded()
        }
    }

    private func handleWebNavStateSynced(
        profileID: UUID,
        sourceOrigin: Origin?,
        payload: NavStateSyncPayload,
        isAuthenticated: Bool,
        currentActiveProfileID: UUID
    ) {
        guard let updatedKind = store.reconcileKindFromNavState(
            id: profileID,
            payload: payload,
            isAuthenticated: isAuthenticated,
            sourceOrigin: sourceOrigin
        ) else {
            return
        }
        SharedContainerCoordinator.shared.syncServers(
            profiles: store.profiles,
            activeProfileID: store.activeProfileID
        )
        if updatedKind == .hub,
           !appLock.isLocked,
           let refreshedProfile = store.profile(id: profileID),
           refreshedProfile.id == currentActiveProfileID,
           nativeHomeStore.hosts.isEmpty,
           !nativeHomeStore.isLoading {
            Task { @MainActor in
                await nativeHomeStore.refresh(for: refreshedProfile)
                await usageStore.refresh(
                    for: refreshedProfile,
                    knownHosts: nativeHomeStore.hosts,
                    silent: true
                )
            }
        }
    }

    private func handleNetworkPathRecovered(for profile: ServerProfile) {
        browserStore.handleNetworkPathRecovered()
        Task { @MainActor in
            if profile.kind == .unknown {
                await reconcileUnknownServerKindIfNeeded()
            }
            guard !appLock.isLocked,
                  AppLockPolicy.allowsFastPathNetworkActivity(isLocked: appLock.isLocked) else {
                return
            }
            let currentProfile = store.profile(id: profile.id) ?? profile
            await nativeHomeStore.refresh(for: currentProfile, silent: true)
        }
    }

    private var unknownKindProbeTaskID: String {
        "\(activeProfile?.id.uuidString ?? "none")|\(activeProfile?.urlString ?? "")|\(activeProfile?.kind.rawValue ?? "none")|\(appLock.isLocked)"
    }

    /// PA-448: Lightweight background `HealthProbe` reconciliation whenever the active
    /// profile has `ServerKind.unknown` (e.g. saved without pressing "Test Connection"
    /// or migrated from an older install). Never blocks onboarding offline and skips all
    /// network activity while App Lock is active.
    private func reconcileUnknownServerKindIfNeeded() async {
        guard !appLock.isLocked,
              let profile = activeProfile,
              profile.kind == .unknown else {
            return
        }
        let probeClient = HealthProbeClient()
        let result = await probeClient.probe(rawURLString: profile.urlString)
        guard !Task.isCancelled, !appLock.isLocked else { return }
        if case .success(let info) = result, info.kind != .unknown {
            guard let current = store.profile(id: profile.id),
                  current.urlString == profile.urlString else {
                return
            }
            store.updateProbeMetadata(id: profile.id, kind: info.kind, version: info.version)
            SharedContainerCoordinator.shared.syncServers(
                profiles: store.profiles,
                activeProfileID: store.activeProfileID
            )
        }
    }

    private func wipeSharedChatCaches(reason: QuickLookCancelReason) {
        MacChatImageCache.shared.wipeAll()
        MacSandboxedRichRenderer.shared.wipeAll()
        NativePromptAutocompleteSharedCache.shared.clearAll()
        NativeTranscriptMemoryCache.shared.removeAll()
        sessionTabStore.handleMemoryWarning()
        ChatPlatformQuickLook.cancelAndDismissAll(reason: reason)
        ChatPlatformFilePanels.wipeAllTemporaryFiles()
        NativePdfInkPresenter.removeAllStagedFiles()
        NotificationCenter.default.post(name: .pocketAgentNativeNotesSecurityWipe, object: nil)
    }

    private func handleRootInitialTask() async {
        let storeRef = store
        meetingRecorder.configureActiveProfileProvider { [weak storeRef] in
            storeRef?.activeProfile
        }
        studyDeckStore.configureNetworkOnlineProvider {
            NetworkPathObserver.shared.isOnline
        }
        chromeStore.setLocked(appLock.isLocked)
        attentionInboxStore.setLocked(appLock.isLocked)
        fastPathRouter.setLocked(appLock.isLocked)
        nativeHomeStore.setLocked(appLock.isLocked)
        sessionTabStore.setLocked(appLock.isLocked)
        studyDeckStore.setLocked(appLock.isLocked)
        sessionLauncherStore.setLocked(appLock.isLocked)
        missionControlStore.setLocked(appLock.isLocked)
        usageStore.setLocked(appLock.isLocked)
        deviceApprovalStore.setLocked(appLock.isLocked)
        fleetAdminStore.setLocked(appLock.isLocked)
        noteEditorStore.setLocked(appLock.isLocked)
        importTriageStore.setLocked(appLock.isLocked)
        workspaceInspectorStore.setLocked(appLock.isLocked)
        worktreeManagerStore.setLocked(appLock.isLocked)
        browserStore.setLocked(appLock.isLocked)
        globalSearchStore.setLocked(appLock.isLocked)
        pairedTerminalStore.setLocked(appLock.isLocked)
        inspectorFileBrowserStore.setLocked(appLock.isLocked)
        noteEditorStore.onUnauthorized = {
            fastPathRouter.handleUnauthorizedHandoff()
        }
        importTriageStore.onUnauthorized = {
            activeImportTriageRequest = nil
            fastPathRouter.handleUnauthorizedHandoff()
        }
        nativeHomeStore.onUnauthorized = {
            fastPathRouter.handleUnauthorizedHandoff()
        }
        sessionTabStore.configureUnauthorizedHandler {
            fastPathRouter.handleUnauthorizedHandoff()
        }
        sessionLauncherStore.onUnauthorized = {
            activeNewSessionRequest = nil
            fastPathRouter.handleUnauthorizedHandoff()
        }
        missionControlStore.onUnauthorized = {
            fastPathRouter.handleUnauthorizedHandoff()
        }
        browserStore.onUnauthorized = {
            activeBrowserRequest = nil
            fastPathRouter.handleUnauthorizedHandoff()
        }
        globalSearchStore.onUnauthorized = {
            showingGlobalSearch = false
            activeGlobalSearchTarget = nil
            fastPathRouter.handleUnauthorizedHandoff()
        }
        usageStore.onUnauthorized = {
            showingUsageDetail = false
            fastPathRouter.handleUnauthorizedHandoff()
        }
        studyDeckStore.onUnauthorized = {
            activeFlashcardStudyRequest = nil
            fastPathRouter.handleUnauthorizedHandoff()
        }
        KeepAwakeManager.shared.setLocked(appLock.isLocked)
        SpokenCueService.shared.setLocked(appLock.isLocked)
        commandPaletteStore.setLocked(appLock.isLocked)
        offlineNotesStore.refresh(for: activeProfile)
        SharedContainerCoordinator.shared.syncServers(
            profiles: store.profiles,
            activeProfileID: store.activeProfileID
        )
        SpotlightIndexManager.shared.setLocked(appLock.isLocked, profiles: store.profiles)
        SpotlightIndexManager.shared.syncServerProfiles(store.profiles)
        WatchConnectivityBridge.shared.syncInitialState(
            activeProfile: activeProfile,
            isLocked: appLock.isLocked
        )
        if appLock.isLocked && !didAttemptAutoUnlock {
            didAttemptAutoUnlock = true
            await appLock.unlock()
        }
        if scenePhase == .active {
            consumePendingIntentIfReady()
            consumeDeferredUnlockEventIfReady()
        }
    }

    @ViewBuilder
    private func nativeReturnHeaderBar(for profile: ServerProfile) -> some View {
        let badge = resolvedWebHostColorBadge(for: profile)
        HStack(spacing: 8) {
            Button {
                HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                fastPathRouter.returnToNativeHome()
            } label: {
                Label("Native Home", systemImage: "chevron.left")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(isDarkSurfaceActive ? .white : PocketTheme.accent)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 5)
                    .background(
                        isDarkSurfaceActive
                            ? Color.white.opacity(0.12)
                            : PocketTheme.accent.opacity(0.10),
                        in: Capsule()
                    )
            }
            .buttonStyle(.plain)
            .pocketPointerEffect(.highlight, in: Capsule())
            .accessibilityIdentifier("shell.returnToNativeHomePill")

            if let badge {
                HostColorBadgePill(
                    badge: badge,
                    isDarkSurface: isDarkSurfaceActive,
                    compact: true
                )
                .accessibilityIdentifier("shell.returnBarColorBadge")
            }

            Spacer(minLength: 4)

            if case .success(let qrPayload) = RouteHandoffQRBuilder.build(
                fromCurrentURL: shellState.currentURL,
                profile: profile
            ) {
                Button {
                    openRouteHandoffQRIfUnlocked(
                        payload: qrPayload,
                        serverName: profile.name,
                        colorBadge: badge
                    )
                } label: {
                    Image(systemName: "qrcode")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(isDarkSurfaceActive ? Color.white.opacity(0.85) : PocketTheme.textDim)
                        .frame(width: 32, height: 30)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .pocketPointerEffect(.highlight, in: Circle())
                .accessibilityLabel("Share View as QR")
                .accessibilityIdentifier("shell.returnBarShareQRButton")
            }
        }
        .padding(.horizontal, 12)
        .frame(height: 38)
        .background(activeSurfaceColor)
        .overlay(alignment: .bottom) {
            Rectangle()
                .fill(isDarkSurfaceActive ? Color.white.opacity(0.12) : PocketTheme.border)
                .frame(height: 0.5)
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("shell.returnToNativeHomeBar")
    }

    @ViewBuilder
    private func nativeChromeOverlays(for profile: ServerProfile) -> some View {
        let springAnim: Animation? = reduceMotion
            ? nil
            : .spring(response: 0.34, dampingFraction: 0.84)
        let overlayBounds = webContainerBounds.width > 0 ? webContainerBounds : shellBounds

        ZStack {
            // Top overlays: Approval Banner and Voice HUD pill.
            VStack(spacing: 8) {
                if let banner = chromeStore.currentApprovalBanner {
                    ApprovalBannerView(
                        banner: banner,
                        additionalQueuedCount: chromeStore.additionalApprovalCount,
                        colorBadge: resolvedWebHostColorBadge(for: profile, hostIDOverride: banner.hostId),
                        isLocked: appLock.isLocked,
                        isDarkSurface: isDarkSurfaceActive,
                        containerSize: overlayBounds,
                        onOpen: { dispatchApprovalDecision(.open) },
                        onAllow: { dispatchApprovalDecision(.allow) },
                        onDeny: { dispatchApprovalDecision(.deny) },
                        onHideLocally: { chromeStore.dismissCurrentApprovalLocally() }
                    )
                    .transition(.move(edge: .top).combined(with: .opacity))
                }

                if chromeStore.isVoiceHUDVisible {
                    VoiceHUDView(
                        voice: chromeStore.voice.voice,
                        isLocked: appLock.isLocked,
                        isDarkSurface: isDarkSurfaceActive,
                        onToggleMute: {
                            guard let action = chromeStore.voice.actionForHUDToggleMute(
                                isLocked: appLock.isLocked
                            ) else { return }
                            chromeActionCommand = WebChromeActionCommand(payload: action)
                        },
                        onStop: {
                            guard let action = chromeStore.voice.actionForHUDStop(
                                isLocked: appLock.isLocked
                            ) else { return }
                            chromeActionCommand = WebChromeActionCommand(payload: action)
                        },
                        onExpand: {
                            openVoiceModeOverlay(for: profile, triggerWebStart: false)
                        }
                    )
                    .transition(.move(edge: .top).combined(with: .opacity))
                }

                if (meetingRecorder.isRecording || meetingRecorder.isPaused) && !showingMeetingRecorder {
                    Button {
                        openMeetingRecorderIfUnlocked(hostID: nil)
                    } label: {
                        HStack(spacing: 8) {
                            Circle()
                                .fill(meetingRecorder.isRecording ? PocketTheme.danger : PocketTheme.warn)
                                .frame(width: 8, height: 8)
                            Text(meetingRecorder.isRecording ? "Meeting" : "Paused")
                                .font(.caption.weight(.semibold))
                            Text(meetingRecorder.formattedElapsedTotal)
                                .font(.caption.monospacedDigit())
                        }
                        .foregroundStyle(isDarkSurfaceActive ? .white : PocketTheme.text)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 7)
                        .pocketGlassSurface(in: Capsule(), interactive: true, isDarkSurface: isDarkSurfaceActive)
                    }
                    .buttonStyle(.plain)
                    .transition(.move(edge: .top).combined(with: .opacity))
                    .accessibilityIdentifier("shell.activeMeetingPill")
                }

                if let toast = toastPresenter.currentToast {
                    ToastOverlayView(
                        toast: toast,
                        isDarkSurface: isDarkSurfaceActive
                    )
                    .transition(.move(edge: .top).combined(with: .opacity))
                }

                Spacer(minLength: 0)
            }
            .padding(.top, 8)
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
            .animation(springAnim, value: chromeStore.currentApprovalBanner)
            .animation(springAnim, value: chromeStore.isVoiceHUDVisible)
            .animation(springAnim, value: toastPresenter.currentToast)

            // Bottom overlay: floating glass capsule dock (collapses on Chat/Terminal/Breakout/Keyboard,
            // and strictly hidden in the wide iPad layout where the sidebar and toolbar replace it).
            VStack(spacing: 0) {
                Spacer(minLength: 0)
                if chromeStore.isEffectiveDockVisible {
                    NativeBottomDockView(
                        state: chromeStore.dock,
                        isDarkSurface: isDarkSurfaceActive,
                        onSelectTab: { tab in
                            if tab == .agents,
                               fastPathRouter.isFastPathEnabled,
                               AppLockPolicy.allowsMissionControlPresentation(isLocked: appLock.isLocked) {
                                fastPathRouter.openMissionControl()
                                return
                            }
                            if tab == .notes,
                               fastPathRouter.isFastPathEnabled,
                               AppLockPolicy.allowsNativeNotesPresentation(isLocked: appLock.isLocked),
                               let firstVault = nativeHomeStore.vaults.first {
                                fastPathRouter.selectNativeTarget(.notesVault(
                                    vaultID: firstVault.vaultID,
                                    hostID: firstVault.hostID,
                                    name: firstVault.name
                                ))
                                return
                            }
                            guard let action = chromeStore.dock.actionForTabTap(tab) else { return }
                            chromeActionCommand = WebChromeActionCommand(payload: action)
                        },
                        onQuickCapture: {
                            openNativeQuickCaptureIfUnlocked(hostID: nil)
                        },
                        onOpenServerSwitcher: {
                            openServerSwitcherIfUnlocked()
                        },
                        onOpenCommandPalette: {
                            toggleCommandPaletteIfUnlocked()
                        },
                        onOpenVoiceMode: {
                            openVoiceModeOverlay(for: profile, triggerWebStart: !chromeStore.voice.voice.active)
                        },
                        onOpenAttentionInbox: {
                            openAttentionInboxIfUnlocked(section: nil)
                        }
                    )
                    .transition(.move(edge: .bottom).combined(with: .opacity))
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottom)
            .animation(springAnim, value: chromeStore.isEffectiveDockVisible)

            // iPad Breakout Live Status Pill (draggable, collapsible corner capsule).
            if chromeStore.livePill.isVisible {
                LiveStatusPillView(
                    state: chromeStore.livePill,
                    containerSize: overlayBounds,
                    isDarkSurface: isDarkSurfaceActive,
                    isPiPSupported: PiPStatusMonitor.isSupportedOnCurrentDevice,
                    isPiPActive: pipMonitor.isActive,
                    onOpenAgents: {
                        openAgentsFromLiveStatusPill(for: profile)
                    },
                    onToggleCollapsed: {
                        withAnimation(springAnim) {
                            chromeStore.setLivePillCollapsed(!chromeStore.livePill.isCollapsed)
                        }
                    },
                    onTogglePiP: {
                        guard !appLock.isLocked else { return }
                        pipMonitor.setLocked(appLock.isLocked)
                        pipMonitor.setAuthenticated(true)
                        pipMonitor.applyNavCounts(
                            runningAgents: chromeStore.livePill.nav.runningAgents,
                            pendingApprovals: chromeStore.livePill.nav.pendingApprovals
                        )
                        pipMonitor.toggle()
                    }
                )
                .transition(.scale(scale: 0.92).combined(with: .opacity))
            }

            // Fallback edge `...` Server Switcher shown only while the bottom dock is collapsed
            // and never in the wide iPad layout (sidebar & toolbar replace it).
            if !isWideIPadFrameActive && chromeStore.dock.shouldShowFloatingEdgeSwitcher {
                FloatingShellMenuButton(
                    containerSize: overlayBounds,
                    isDarkSurface: isDarkSurfaceActive
                ) {
                    openServerSwitcherIfUnlocked()
                }
            }
        }
        .animation(springAnim, value: chromeStore.livePill.isVisible)
        .ignoresSafeArea(.keyboard)
    }

    private func dispatchApprovalDecision(_ decision: NativeApprovalBannerDecision) {
        guard !appLock.isLocked,
              let action = chromeStore.triggerApprovalDecision(decision) else {
            return
        }
        chromeActionCommand = WebChromeActionCommand(payload: action)
    }

    private func openAgentsFromLiveStatusPill(for profile: ServerProfile) {
        guard !appLock.isLocked,
              let action = chromeStore.livePill.actionForTapOpenAgents() else {
            return
        }
        if isMultiWindowSupported,
           AppLockPolicy.allows(.windowCreation, isLocked: appLock.isLocked),
           let targetURL = DeepLinkRouter.buildURL(
               baseURLString: profile.urlString,
               hashOrPath: chromeStore.livePill.agentsTargetHashRoute
           ) {
            let request = WindowLaunchRequest(
                profileID: profile.id,
                urlString: targetURL.absoluteString,
                isBreakout: false
            )
            openWindow(id: WindowLaunchRequest.sceneID, value: request)
            return
        }
        chromeActionCommand = WebChromeActionCommand(payload: action)
    }

    private func openNewWindow(for profile: ServerProfile) {
        guard isMultiWindowSupported else { return }
        let request = WindowLaunchRequest(
            profileID: profile.id,
            urlString: profile.urlString,
            isBreakout: false
        )
        openWindow(id: WindowLaunchRequest.sceneID, value: request)
    }

    private func applyLaunchRequest(_ request: WindowLaunchRequest) {
        dismissAllNativeSheets(dismissVoiceMode: true)
        if let profileID = request.profileID, store.profile(id: profileID) != nil {
            pinnedProfileID = profileID
            reconcileActiveServerContextIfNeeded()
        }
        if let url = request.url {
            initialURL = url
            if let profile = activeProfile,
               let guardObj = OriginGuard(allowedURLString: profile.urlString),
               guardObj.isSameOriginNavigation(url: url),
               let fragment = url.fragment, !fragment.isEmpty,
               let hash = DeepLinkRouter.normalizeHashRoute("#\(fragment)") {
                navigationCommand = WebNavigationCommand(resolved: ResolvedRoute(hashRoute: hash))
            }
        }
    }

    private var hasPresentedModalSheet: Bool {
        showingSwitcher
            || showingOfflineReader
            || showingDiagnostics
            || onboardingSheetMode != nil
            || showingNativeQuickCapture
            || showingAttentionInbox
            || showingMeetingRecorder
            || showingMacroEditor
            || activeDiffViewerRequest != nil
            || activeFileBrowserRequest != nil
            || activeCiLogRequest != nil
            || activeOpsConsoleRequest != nil
            || activeRouteHandoffQR != nil
            || showingOnDeviceSummary
            || activeFlashcardStudyRequest != nil
            || activeNewSessionRequest != nil
            || showingUsageDetail
            || showingDeviceApproval
            || activeFleetAdminRequest != nil
            || activeImportTriageRequest != nil
            || activeWorktreeManagerRequest != nil
            || activeBrowserRequest != nil
            || showingGlobalSearch
            || activeGlobalSearchTarget != nil
    }

    /// Evaluates this window's effective server context via `ActiveServerContextTransition`,
    /// clears stale `pinnedProfileID` references when their profile was deleted, updates
    /// `lastHandledServerContext` (preventing double wipes across `onChange` triggers and
    /// synchronous handoff wipes), and executes either first-server activation or a full
    /// fail-closed memory wipe.
    @discardableResult
    private func reconcileActiveServerContextIfNeeded() -> ActiveServerContextTransitionAction {
        let availableProfiles = store.profiles.map {
            ActiveServerProfileSummary(id: $0.id, urlString: $0.urlString)
        }
        let decision = ActiveServerContextTransition.evaluate(
            previousHandledContext: lastHandledServerContext,
            pinnedProfileID: pinnedProfileID,
            globalActiveProfileID: store.activeProfileID,
            availableProfiles: availableProfiles
        )
        if pinnedProfileID != decision.reconciledPinnedProfileID {
            pinnedProfileID = decision.reconciledPinnedProfileID
            if decision.reconciledPinnedProfileID == nil {
                initialURL = nil
            }
        }
        lastHandledServerContext = decision.nextHandledContext
        switch decision.action {
        case .none:
            break
        case .activateFirstServer:
            // Adding the first server (including after deleting the last server)
            // restores `.native` when Fast-Path is enabled, without dismissing sheets.
            fastPathRouter.handleServerSwitched()
        case .wipeAndReset(let previous, let remainingEmpty):
            handleActiveServerContextWipe(
                previousProfileID: previous.profileID,
                previousServerURL: previous.urlString,
                remainingEmpty: remainingEmpty
            )
        }
        return decision.action
    }

    /// Selects `targetProfile`, clears any window pin, and synchronously reconciles/wipes
    /// the previous server context BEFORE callers dispatch a route (handoff, Spotlight,
    /// notification, deep link, or command palette). Subsequent `onChange` triggers see the
    /// already-recorded `lastHandledServerContext` and become no-ops so the dispatched route
    /// is never discarded.
    private func switchWindowToProfileAndWipeIfNeeded(_ targetProfile: ServerProfile) {
        store.select(id: targetProfile.id)
        pinnedProfileID = nil
        initialURL = nil
        reconcileActiveServerContextIfNeeded()
    }

    /// Shared fail-closed memory wipe run whenever the effective server shown by this window
    /// changes (server switch, unpin, URL edit, or server deletion) (PA-445).
    private func handleActiveServerContextWipe(
        previousProfileID: UUID?,
        previousServerURL: String?,
        remainingEmpty: Bool
    ) {
        if remainingEmpty {
            NativeNotesTreePreferences.shared.wipeAll()
            UserDefaultsLastUsedHostStore.shared.clearAll()
            dismissAllNativeSheets(clearInboxStore: true)
            attentionInboxStore.handleServerDeleted()
            fastPathRouter.handleServerDeleted(remainingEmpty: true)
            nativeHomeStore.handleServerDeleted(serverID: previousProfileID)
            sessionTabStore.handleServerDeleted()
            studyDeckStore.handleServerDeleted()
            fileBrowserStore.handleServerDeleted()
            ciLogStore.handleServerDeleted()
            opsConsoleStore.handleServerDeleted()
            sessionLauncherStore.handleServerDeleted()
            missionControlStore.handleServerDeleted()
            usageStore.handleServerDeleted()
            deviceApprovalStore.handleServerDeleted()
            fleetAdminStore.handleServerDeleted()
            noteEditorStore.handleServerDeleted()
            importTriageStore.handleServerDeleted()
            inspectorDiffStore.clearAll()
            inspectorFileBrowserStore.clearAll()
            pairedTerminalStore.handleServerDeleted()
            workspaceInspectorStore.clearTransientState()
            worktreeManagerStore.clearAll()
            browserStore.handleServerDeleted()
            globalSearchStore.handleServerDeleted()
        } else {
            fastPathRouter.handleServerSwitched()
            nativeHomeStore.handleServerSwitched()
            sessionTabStore.handleServerSwitched()
            studyDeckStore.handleServerSwitched()
            fileBrowserStore.handleServerSwitched()
            ciLogStore.handleServerSwitched()
            opsConsoleStore.handleServerSwitched()
            sessionLauncherStore.handleServerSwitched()
            missionControlStore.handleServerSwitched()
            usageStore.handleServerSwitched()
            deviceApprovalStore.handleServerSwitched()
            fleetAdminStore.handleServerSwitched()
            noteEditorStore.handleServerSwitched()
            importTriageStore.handleServerSwitched()
            inspectorDiffStore.clearAll()
            inspectorFileBrowserStore.clearAll()
            pairedTerminalStore.handleServerSwitched()
            workspaceInspectorStore.clearTransientState()
            worktreeManagerStore.clearAll()
            browserStore.disconnectAndWipe()
            globalSearchStore.handleServerSwitched()
            dismissAllNativeSheets()
            attentionInboxStore.handleServerSwitched()
        }
        chatScrollMemory.clearAll()
        wipeSharedChatCaches(reason: .dismissed)
        shellState.windowTitle = nil
        wideIPadDockedTrailingInset = 0
        OnDeviceSummaryManager.shared.clearAll()

        if let previousServerURL, !previousServerURL.isEmpty {
            LiveActivityManager.shared.endAll(forServerURL: previousServerURL)
        }
        if let previousProfileID {
            if previousProfileID == activeProfile?.id,
               previousServerURL != activeProfile?.urlString {
                NativeNotesTreePreferences.shared.wipeServer(serverID: previousProfileID)
                UserDefaultsLastUsedHostStore.shared.clearHostID(forServerID: previousProfileID)
            }
            SpotlightIndexManager.shared.handleServerSwitched(from: previousProfileID)
            commandPaletteStore.handleServerSwitched(from: previousProfileID)
            KeepAwakeManager.shared.handleServerSwitched(from: previousProfileID)
        }
        diffViewerStore.clearAll()
        chromeStore.resetStateOnLogoutOrServerSwitch()
        SpokenCueService.shared.handleServerSwitched()
        HandoffManager.shared.handleServerSwitched()
        pipMonitor.resetOnServerSwitchOrDelete()
        toastPresenter.dismiss()
        SharedContainerCoordinator.shared.clearEntityCache()

        let effectiveProfile = remainingEmpty ? nil : activeProfile
        offlineNotesStore.refresh(for: effectiveProfile)
        RemotePushManager.shared.syncRegistration(for: effectiveProfile, force: true)
        WatchConnectivityBridge.shared.handleServerSwitched(
            to: effectiveProfile,
            isLocked: appLock.isLocked
        )
    }

    /// Single shared dismissal helper for every native SwiftUI sheet/overlay so no
    /// open sheet (including Diagnostics) can block another native sheet or route.
    private func dismissAllNativeSheets(
        preservePendingNextSheet: Bool = false,
        clearInboxStore: Bool = false,
        dismissVoiceMode: Bool = false
    ) {
        showingSwitcher = false
        showingCommandPalette = false
        showingOfflineReader = false
        showingDiagnostics = false
        showingNativeQuickCapture = false
        nativeQuickCaptureHostID = nil
        nativeQuickCaptureAutoScan = false
        showingAttentionInbox = false
        attentionInboxSection = nil
        showingMeetingRecorder = false
        meetingRecorderHostID = nil
        showingMacroEditor = false
        activeDiffViewerRequest = nil
        activeFileBrowserRequest = nil
        activeCiLogRequest = nil
        activeOpsConsoleRequest = nil
        activeRouteHandoffQR = nil
        showingOnDeviceSummary = false
        activeFlashcardStudyRequest = nil
        activeNewSessionRequest = nil
        showingUsageDetail = false
        showingDeviceApproval = false
        activeFleetAdminRequest = nil
        activeImportTriageRequest = nil
        activeWorktreeManagerRequest = nil
        activeBrowserRequest = nil
        showingGlobalSearch = false
        activeGlobalSearchTarget = nil
        diffViewerStore.clearAll()
        inspectorDiffStore.clearAll()
        fileBrowserStore.clearAll()
        inspectorFileBrowserStore.clearAll()
        ciLogStore.clearAll()
        opsConsoleStore.clearAll()
        studyDeckStore.clearAll()
        sessionLauncherStore.clearAll()
        deviceApprovalStore.clearAll()
        fleetAdminStore.clearAll()
        importTriageStore.clearAll()
        worktreeManagerStore.clearAll()
        browserStore.disconnectAndWipe()
        globalSearchStore.clearAll()
        onboardingSheetMode = nil
        if !preservePendingNextSheet {
            pendingNextSheet = nil
        }
        if clearInboxStore {
            attentionInboxStore.clearAll()
        }
        if dismissVoiceMode {
            chromeStore.dismissVoiceMode()
        }
    }

    /// Presents `target` cleanly. If another modal `.sheet` (e.g., Diagnostics or
    /// Server Switcher) is currently open, dismisses it first and promotes `target`
    /// inside its `onDismiss` callback so UIKit never drops the presentation.
    private func presentNativeSheet(_ target: PendingNativeSheet) {
        guard AppLockPolicy.allows(.modalPresentation, isLocked: appLock.isLocked) else { return }
        switch target {
        case .switcher where showingSwitcher:
            return
        case .offlineReader where showingOfflineReader:
            offlineNotesStore.refresh(for: activeProfile)
            return
        case .diagnostics where showingDiagnostics:
            return
        case .onboarding(let mode) where onboardingSheetMode == mode:
            return
        case .attentionInbox(let section) where showingAttentionInbox:
            attentionInboxSection = section
            return
        case .quickCapture(let hostID, let autoScan) where showingNativeQuickCapture:
            nativeQuickCaptureHostID = hostID
            nativeQuickCaptureAutoScan = autoScan
            return
        case .meetingRecorder(let hostID) where showingMeetingRecorder:
            meetingRecorderHostID = hostID
            return
        case .macroEditor where showingMacroEditor:
            return
        case .diffViewer(let request) where activeDiffViewerRequest == request:
            return
        case .fileBrowser(let request) where activeFileBrowserRequest == request:
            return
        case .ciLogViewer(let request) where activeCiLogRequest == request:
            return
        case .opsConsole(let req) where activeOpsConsoleRequest?.tab == req.tab && activeOpsConsoleRequest?.hostID == req.hostID:
            return
        case .routeHandoffQR(let req) where activeRouteHandoffQR?.payload == req.payload:
            return
        case .onDeviceSummary where showingOnDeviceSummary:
            return
        case .flashcardStudy(let req) where activeFlashcardStudyRequest?.vaultID == req.vaultID && activeFlashcardStudyRequest?.focusPath == req.focusPath:
            return
        case .newSession(let req) where activeNewSessionRequest?.kind == req.kind && activeNewSessionRequest?.prefillCwd == req.prefillCwd:
            return
        case .usageDetail where showingUsageDetail:
            return
        case .deviceApproval where showingDeviceApproval:
            return
        case .fleetAdmin(let req) where activeFleetAdminRequest?.tab == req.tab && activeFleetAdminRequest?.hostID == req.hostID:
            return
        case .importTriage(let req) where activeImportTriageRequest?.vaultID == req.vaultID && activeImportTriageRequest?.hostID == req.hostID:
            return
        case .worktreeManager(let req) where activeWorktreeManagerRequest?.hostID == req.hostID && activeWorktreeManagerRequest?.focusedProjectCwd == req.focusedProjectCwd:
            return
        case .browserViewer(let req) where activeBrowserRequest?.browserID == req.browserID && activeBrowserRequest?.hostID == req.hostID:
            return
        case .globalSearch where showingGlobalSearch:
            return
        case .globalSearchTarget(let target) where activeGlobalSearchTarget == target:
            return
        default:
            break
        }

        if hasPresentedModalSheet {
            pendingNextSheet = target
            dismissAllNativeSheets(preservePendingNextSheet: true, dismissVoiceMode: true)
        } else {
            dismissAllNativeSheets(preservePendingNextSheet: false, dismissVoiceMode: true)
            applySheetPresentation(target)
        }
    }

    private func promotePendingNextSheetIfAllowed() {
        guard AppLockPolicy.shouldPromotePendingSheet(
            isLocked: appLock.isLocked,
            hasPendingSheet: pendingNextSheet != nil
        ) else {
            if appLock.isLocked {
                pendingNextSheet = nil
            }
            return
        }
        guard !hasPresentedModalSheet, let next = pendingNextSheet else { return }
        pendingNextSheet = nil
        applySheetPresentation(next)
    }

    private func applySheetPresentation(_ target: PendingNativeSheet) {
        switch target {
        case .switcher:
            guard activeProfile != nil else { return }
            showingSwitcher = true
        case .offlineReader:
            guard activeProfile != nil else { return }
            offlineNotesStore.refresh(for: activeProfile)
            showingOfflineReader = true
        case .diagnostics:
            guard AppLockPolicy.allowsDiagnosticsPresentation(isLocked: appLock.isLocked) else { return }
            showingDiagnostics = true
        case .onboarding(let mode):
            onboardingSheetMode = mode
        case .quickCapture(let hostID, let autoScan):
            guard activeProfile != nil else { return }
            nativeQuickCaptureHostID = hostID
            nativeQuickCaptureAutoScan = autoScan
            showingNativeQuickCapture = true
        case .attentionInbox(let section):
            guard AppLockPolicy.allowsAttentionInboxPresentation(isLocked: appLock.isLocked),
                  activeProfile != nil else { return }
            attentionInboxSection = section
            showingAttentionInbox = true
        case .meetingRecorder(let hostID):
            guard AppLockPolicy.allowsMeetingRecorderPresentation(isLocked: appLock.isLocked),
                  activeProfile != nil else { return }
            meetingRecorderHostID = hostID
            showingMeetingRecorder = true
        case .macroEditor:
            guard AppLockPolicy.allows(.modalPresentation, isLocked: appLock.isLocked),
                  activeProfile != nil else { return }
            showingMacroEditor = true
        case .diffViewer(let request):
            guard AppLockPolicy.allowsDiffViewerPresentation(isLocked: appLock.isLocked),
                  activeProfile != nil else { return }
            activeDiffViewerRequest = request
        case .fileBrowser(let request):
            guard AppLockPolicy.allowsFileBrowserPresentation(isLocked: appLock.isLocked),
                  activeProfile != nil else { return }
            activeFileBrowserRequest = request
        case .ciLogViewer(let request):
            guard AppLockPolicy.allowsCiLogViewerPresentation(isLocked: appLock.isLocked),
                  activeProfile != nil else { return }
            activeCiLogRequest = request
        case .opsConsole(let req):
            guard AppLockPolicy.allowsOpsConsolePresentation(isLocked: appLock.isLocked),
                  activeProfile != nil else { return }
            activeOpsConsoleRequest = req
        case .routeHandoffQR(let req):
            guard AppLockPolicy.allowsRouteHandoffQR(isLocked: appLock.isLocked),
                  activeProfile != nil else { return }
            activeRouteHandoffQR = req
        case .onDeviceSummary:
            guard AppLockPolicy.allowsOnDeviceSummary(isLocked: appLock.isLocked) else { return }
            showingOnDeviceSummary = true
        case .flashcardStudy(let req):
            guard AppLockPolicy.allowsFlashcardStudyPresentation(isLocked: appLock.isLocked),
                  activeProfile != nil else { return }
            activeFlashcardStudyRequest = req
        case .newSession(let req):
            guard AppLockPolicy.allowsSessionLauncherPresentation(isLocked: appLock.isLocked),
                  activeProfile != nil else { return }
            activeNewSessionRequest = req
        case .usageDetail:
            guard AppLockPolicy.allowsUsagePresentation(isLocked: appLock.isLocked),
                  activeProfile != nil else { return }
            showingUsageDetail = true
        case .deviceApproval:
            guard AppLockPolicy.allowsDeviceApprovalPresentation(isLocked: appLock.isLocked),
                  activeProfile != nil else { return }
            showingDeviceApproval = true
        case .fleetAdmin(let req):
            guard AppLockPolicy.allowsFleetAdminPresentation(isLocked: appLock.isLocked),
                  activeProfile != nil else { return }
            activeFleetAdminRequest = req
        case .importTriage(let req):
            guard AppLockPolicy.allowsImportTriagePresentation(isLocked: appLock.isLocked),
                  activeProfile != nil else { return }
            activeImportTriageRequest = req
        case .worktreeManager(let req):
            guard AppLockPolicy.allowsWorktreeManagerPresentation(isLocked: appLock.isLocked),
                  activeProfile != nil else { return }
            activeWorktreeManagerRequest = req
        case .browserViewer(let req):
            guard AppLockPolicy.allowsNativeBrowserPresentation(isLocked: appLock.isLocked),
                  activeProfile != nil else { return }
            activeBrowserRequest = req
        case .globalSearch(let initialQuery):
            guard AppLockPolicy.allowsGlobalSearchPresentation(isLocked: appLock.isLocked),
                  activeProfile != nil else { return }
            if let initialQuery {
                let trimmed = initialQuery.trimmingCharacters(in: .whitespacesAndNewlines)
                if !trimmed.isEmpty {
                    globalSearchStore.query = trimmed
                }
            }
            showingGlobalSearch = true
        case .globalSearchTarget(let target):
            guard AppLockPolicy.allowsGlobalSearchPresentation(isLocked: appLock.isLocked),
                  activeProfile != nil else { return }
            activeGlobalSearchTarget = target
        }
    }

    private func openGlobalSearchIfUnlocked(initialQuery: String? = nil) {
        guard AppLockPolicy.allowsGlobalSearchPresentation(isLocked: appLock.isLocked),
              activeProfile != nil else { return }
        presentNativeSheet(.globalSearch(initialQuery: initialQuery))
    }

    private func openGlobalSearchTranscriptHit(
        _ hit: NativeGlobalSearchTranscriptHit,
        profile: ServerProfile
    ) {
        guard AppLockPolicy.allowsGlobalSearchPresentation(isLocked: appLock.isLocked) else {
            showingGlobalSearch = false
            globalSearchStore.clearAll()
            return
        }
        guard let target = hit.resolveNativeTarget() else {
            showingGlobalSearch = false
            globalSearchStore.clearAll()
            handoffFromFastPathToWebView(
                hashRoute: hit.fullWebHashRoute(),
                reason: .fullWebView,
                profile: profile
            )
            return
        }
        sessionTabStore.requestJumpToTurn(
            profileID: profile.id,
            targetID: target.id,
            turnIndex: hit.turnIndex,
            eventID: hit.eventID,
            useTabPool: usesSessionTabPool && fastPathRouter.isFastPathEnabled
        )
        if fastPathRouter.isFastPathEnabled {
            showingGlobalSearch = false
            globalSearchStore.clearAll()
            fastPathRouter.returnToNativeHome()
            fastPathRouter.selectNativeTarget(target)
        } else {
            presentNativeSheet(.globalSearchTarget(target))
        }
    }

    private func openGlobalSearchNoteHit(
        _ hit: NativeGlobalSearchNoteHit,
        profile: ServerProfile
    ) {
        guard AppLockPolicy.allowsGlobalSearchPresentation(isLocked: appLock.isLocked) else {
            showingGlobalSearch = false
            globalSearchStore.clearAll()
            return
        }
        guard let target = hit.resolveNativeTarget() else {
            showingGlobalSearch = false
            globalSearchStore.clearAll()
            handoffFromFastPathToWebView(
                hashRoute: hit.fullWebHashRoute(),
                reason: .notes,
                profile: profile
            )
            return
        }
        nativeNotesStore.bumpOpenNoteRequestNonce()
        if fastPathRouter.isFastPathEnabled {
            showingGlobalSearch = false
            globalSearchStore.clearAll()
            fastPathRouter.returnToNativeHome()
            fastPathRouter.selectNativeTarget(target)
        } else {
            presentNativeSheet(.globalSearchTarget(target))
        }
    }

    private func openNativeBrowserIfUnlocked(_ request: NativeBrowserOpenRequest) {
        guard AppLockPolicy.allowsNativeBrowserPresentation(isLocked: appLock.isLocked),
              activeProfile != nil else { return }
        presentNativeSheet(.browserViewer(request))
    }

    private func openImportTriageIfUnlocked(vaultID: String, vaultName: String, hostID: String?) {
        guard AppLockPolicy.allowsImportTriagePresentation(isLocked: appLock.isLocked),
              activeProfile != nil else { return }
        presentNativeSheet(.importTriage(ImportTriageRequest(
            vaultID: vaultID,
            vaultName: vaultName,
            hostID: hostID
        )))
    }

    /// Pre-fills a Vault AI / Pocket Agent chat composer with a quoted annotation anchor
    /// (strictly memory-only, NEVER auto-sending).
    private func handleAskVaultAI(
        vaultID: String,
        promptText: String,
        hostID: String?,
        profile: ServerProfile
    ) {
        guard AppLockPolicy.allowsAnnotationsPresentation(isLocked: appLock.isLocked),
              AppLockPolicy.allowsFastPathPresentation(isLocked: appLock.isLocked) else {
            return
        }
        let matchingPlanner = nativeHomeStore.plannerChats.first(where: {
            $0.hostID == hostID && $0.workspaceID == vaultID
        }) ?? nativeHomeStore.plannerChats.first(where: { $0.hostID == hostID })
            ?? nativeHomeStore.plannerChats.first

        if let planner = matchingPlanner {
            let target = planner.nativeChatTarget
            sessionTabStore.prefillDraftInMemory(
                promptText,
                profileID: profile.id,
                targetID: target.id,
                useTabPool: usesSessionTabPool
            )
            fastPathRouter.selectNativeTarget(target)
            toastPresenter.show(
                NativeToastPayload(kind: .success, message: "Pre-filled Vault AI composer (not sent)"),
                isLocked: appLock.isLocked
            )
        } else {
            UIPasteboard.general.string = promptText
            openNewSessionLauncherIfUnlocked(kind: .pocketAgent, hostID: hostID, prefillCwd: nil)
            toastPresenter.show(
                NativeToastPayload(kind: .info, message: "Copied quoted anchor — start a Pocket Agent chat"),
                isLocked: appLock.isLocked
            )
        }
    }

    private func openDeviceApprovalIfUnlocked() {
        guard AppLockPolicy.allowsDeviceApprovalPresentation(isLocked: appLock.isLocked),
              activeProfile != nil else { return }
        presentNativeSheet(.deviceApproval)
    }

    private func openFleetAdminIfUnlocked(tab: NativeFleetAdminTab = .hosts, hostID: String? = nil) {
        guard AppLockPolicy.allowsFleetAdminPresentation(isLocked: appLock.isLocked),
              activeProfile != nil else { return }
        presentNativeSheet(.fleetAdmin(FleetAdminRequest(tab: tab, hostID: hostID)))
    }

    private func openNewSessionLauncherIfUnlocked(
        kind: NativeSessionLaunchKind,
        hostID: String?,
        prefillCwd: String?
    ) {
        guard AppLockPolicy.allowsSessionLauncherPresentation(isLocked: appLock.isLocked),
              activeProfile != nil else { return }
        presentNativeSheet(.newSession(NewSessionSheetRequest(
            kind: kind,
            hostID: hostID,
            prefillCwd: prefillCwd
        )))
    }

    private func openWorktreeManagerIfUnlocked(
        hostID: String?,
        focusedProjectCwd: String?
    ) {
        guard AppLockPolicy.allowsWorktreeManagerPresentation(isLocked: appLock.isLocked),
              activeProfile != nil else { return }
        presentNativeSheet(.worktreeManager(WorktreeManagerRequest(
            hostID: hostID,
            focusedProjectCwd: focusedProjectCwd
        )))
    }

    private func openUsageDetailIfUnlocked() {
        guard AppLockPolicy.allowsUsagePresentation(isLocked: appLock.isLocked),
              activeProfile != nil else { return }
        presentNativeSheet(.usageDetail)
    }

    private func handleSessionLaunchCreated(
        _ result: NativeSessionLaunchResult,
        profile: ServerProfile
    ) {
        activeNewSessionRequest = nil
        sessionLauncherStore.clearAll()

        let dest = result.destination(useNativeTerminal: fastPathRouter.shouldUseNativeTerminal)
        switch dest {
        case .nativeChat(let target, let initialPrompt):
            if let initialPrompt, !initialPrompt.isEmpty {
                sessionTabStore.queueInitialPromptForLaunch(
                    initialPrompt,
                    profileID: profile.id,
                    targetID: target.id,
                    useTabPool: usesSessionTabPool
                )
            }
            fastPathRouter.selectNativeTarget(target)
        case .nativeTerminal(let target):
            fastPathRouter.selectNativeTarget(target)
        case .webView(let hashRoute, let reason):
            handoffFromFastPathToWebView(
                hashRoute: hashRoute,
                reason: reason,
                profile: profile
            )
        }

        Task { @MainActor in
            await nativeHomeStore.refresh(for: profile)
            if fastPathRouter.isShowingMissionControl {
                await missionControlStore.refresh(for: profile, knownHosts: nativeHomeStore.hosts, silent: true)
            }
        }
    }

    private func openFlashcardStudyIfUnlocked(
        vaultID: String?,
        vaultName: String,
        hostID: String?,
        focusPath: String?
    ) {
        guard AppLockPolicy.allowsFlashcardStudyPresentation(isLocked: appLock.isLocked),
              activeProfile != nil else { return }
        presentNativeSheet(.flashcardStudy(FlashcardStudyRequest(
            vaultID: vaultID,
            vaultName: vaultName,
            hostID: hostID,
            focusPath: focusPath
        )))
    }

    private func openRouteHandoffQRIfUnlocked(
        payload: RouteHandoffQRPayload,
        serverName: String,
        colorBadge: HostColorBadgeInfo?
    ) {
        guard AppLockPolicy.allowsRouteHandoffQR(isLocked: appLock.isLocked),
              activeProfile != nil else { return }
        presentNativeSheet(.routeHandoffQR(RouteHandoffQRRequest(
            payload: payload,
            serverName: serverName,
            colorBadge: colorBadge
        )))
    }

    private func openServerSwitcherIfUnlocked() {
        guard activeProfile != nil else { return }
        presentNativeSheet(.switcher)
    }

    private func openCommandPaletteIfUnlocked() {
        guard AppLockPolicy.allows(.modalPresentation, isLocked: appLock.isLocked),
              activeProfile != nil else { return }
        dismissAllNativeSheets(dismissVoiceMode: true)
        showingCommandPalette = true
    }

    private func toggleCommandPaletteIfUnlocked() {
        guard AppLockPolicy.allows(.modalPresentation, isLocked: appLock.isLocked),
              activeProfile != nil else { return }
        if showingCommandPalette {
            showingCommandPalette = false
        } else {
            dismissAllNativeSheets(dismissVoiceMode: true)
            showingCommandPalette = true
        }
    }

    private func openOfflineReaderIfUnlocked() {
        guard activeProfile != nil else { return }
        presentNativeSheet(.offlineReader)
    }

    private func openDiagnosticsIfUnlocked() {
        guard AppLockPolicy.allowsDiagnosticsPresentation(isLocked: appLock.isLocked) else { return }
        presentNativeSheet(.diagnostics)
    }

    private func handleCommandPaletteSelection(
        _ item: CommandPaletteItem,
        openInNewWindow: Bool,
        activeProfile: ServerProfile
    ) {
        guard !appLock.isLocked else {
            showingCommandPalette = false
            return
        }
        showingCommandPalette = false

        if let builtIn = item.builtInAction {
            switch builtIn {
            case .globalSearch:
                openGlobalSearchIfUnlocked(initialQuery: nil)
            case .quickCapture:
                openNativeQuickCaptureIfUnlocked(hostID: nil)
            case .switchServer:
                openServerSwitcherIfUnlocked()
            case .newWindow:
                guard AppLockPolicy.allows(.windowCreation, isLocked: appLock.isLocked) else { return }
                openNewWindow(for: activeProfile)
            case .openApprovals:
                let context = deepLinkContext(for: activeProfile)
                let resolved = DeepLinkRouter.resolve(action: .openAgents, context: context, hostID: nil)
                if openInNewWindow && isMultiWindowSupported,
                   AppLockPolicy.allows(.windowCreation, isLocked: appLock.isLocked),
                   let targetURL = DeepLinkRouter.buildURL(
                       baseURLString: activeProfile.urlString,
                       hashOrPath: resolved.hashRoute
                   ) {
                    openWindow(
                        id: WindowLaunchRequest.sceneID,
                        value: WindowLaunchRequest(
                            profileID: activeProfile.id,
                            urlString: targetURL.absoluteString,
                            isBreakout: false
                        )
                    )
                } else {
                    dispatchResolvedRoute(
                        resolved,
                        profile: activeProfile,
                        actionOverride: nil,
                        notificationTag: nil
                    )
                }
            case .openOfflineReader:
                openOfflineReaderIfUnlocked()
            }
            return
        }

        if let serverID = item.serverProfileID, let targetProfile = store.profile(id: serverID) {
            if openInNewWindow && isMultiWindowSupported,
               AppLockPolicy.allows(.windowCreation, isLocked: appLock.isLocked) {
                openWindow(
                    id: WindowLaunchRequest.sceneID,
                    value: WindowLaunchRequest(
                        profileID: targetProfile.id,
                        urlString: targetProfile.urlString,
                        isBreakout: false
                    )
                )
            } else if targetProfile.id != activeProfile.id {
                switchWindowToProfileAndWipeIfNeeded(targetProfile)
            }
            return
        }

        let context = deepLinkContext(for: activeProfile)
        guard let resolved = DeepLinkRouter.resolve(rawRoute: item.route, context: context) else {
            return
        }
        if openInNewWindow && isMultiWindowSupported,
           AppLockPolicy.allows(.windowCreation, isLocked: appLock.isLocked),
           let targetURL = DeepLinkRouter.buildURL(
               baseURLString: activeProfile.urlString,
               hashOrPath: resolved.hashRoute
           ) {
            openWindow(
                id: WindowLaunchRequest.sceneID,
                value: WindowLaunchRequest(
                    profileID: activeProfile.id,
                    urlString: targetURL.absoluteString,
                    isBreakout: DeepLinkRouter.isBreakoutHash(resolved.hashRoute)
                )
            )
            return
        }
        dispatchResolvedRoute(
            resolved,
            profile: activeProfile,
            actionOverride: nil,
            notificationTag: nil
        )
    }

    private func openVoiceModeOverlay(
        for profile: ServerProfile,
        hostID: String? = nil,
        triggerWebStart: Bool
    ) {
        guard AppLockPolicy.allowsVoiceModePresentation(isLocked: appLock.isLocked) else {
            return
        }
        dismissAllNativeSheets()
        let opened = chromeStore.openVoiceMode(
            mode: chromeStore.voice.voice.mode,
            hostLabel: SpokenCuePolicy.validateHostLabel(profile.name)
        )
        guard opened, triggerWebStart else { return }
        let context = deepLinkContext(for: profile)
        let resolved = DeepLinkRouter.resolve(action: .voiceMode, context: context, hostID: hostID)
        dispatchResolvedRoute(
            resolved,
            profile: profile,
            actionOverride: .voiceMode,
            notificationTag: nil
        )
    }

    private func openNativeQuickCaptureIfUnlocked(
        hostID: String?,
        autoLaunchDocumentScanner: Bool = false
    ) {
        guard activeProfile != nil else { return }
        presentNativeSheet(.quickCapture(hostID: hostID, autoScan: autoLaunchDocumentScanner))
    }

    private func openAttentionInboxIfUnlocked(section: AttentionInboxSection?) {
        guard AppLockPolicy.allowsAttentionInboxPresentation(isLocked: appLock.isLocked),
              activeProfile != nil else { return }
        presentNativeSheet(.attentionInbox(section: section))
    }

    private func openMeetingRecorderIfUnlocked(hostID: String?) {
        guard AppLockPolicy.allowsMeetingRecorderPresentation(isLocked: appLock.isLocked),
              activeProfile != nil else { return }
        presentNativeSheet(.meetingRecorder(hostID: hostID))
    }

    private func openMacroEditorIfUnlocked() {
        guard AppLockPolicy.allows(.modalPresentation, isLocked: appLock.isLocked),
              activeProfile != nil else { return }
        presentNativeSheet(.macroEditor)
    }

    public func openDiffViewerIfUnlocked(_ request: DiffViewerOpenRequest) {
        guard AppLockPolicy.allowsDiffViewerPresentation(isLocked: appLock.isLocked),
              activeProfile != nil else { return }
        presentNativeSheet(.diffViewer(request))
    }

    public func openFileBrowserIfUnlocked(_ request: FileBrowserOpenRequest) {
        guard AppLockPolicy.allowsFileBrowserPresentation(isLocked: appLock.isLocked),
              activeProfile != nil else { return }
        presentNativeSheet(.fileBrowser(request))
    }

    public func openCiLogViewerIfUnlocked(_ request: CiLogViewerRequest) {
        guard AppLockPolicy.allowsCiLogViewerPresentation(isLocked: appLock.isLocked),
              activeProfile != nil else { return }
        presentNativeSheet(.ciLogViewer(request))
    }

    public func openOpsConsoleIfUnlocked(tab: NativeOpsConsoleTab, hostID: String?) {
        guard AppLockPolicy.allowsOpsConsolePresentation(isLocked: appLock.isLocked),
              activeProfile != nil else { return }
        presentNativeSheet(.opsConsole(OpsConsoleRequest(tab: tab, hostID: hostID)))
    }

    private func handleDiffAskAgent(_ payload: DiffViewerAskAgentPayload) -> DiffViewerAskAgentDeliveryOutcome {
        guard AppLockPolicy.allowsDiffViewerPresentation(isLocked: appLock.isLocked) else {
            return .unavailable("Unlock PocketAgent before sending a diff reference.")
        }
        guard let profile = activeProfile else {
            return .unavailable("No active server connection. Use Copy instead.")
        }
        if isShowingNativeFastPath, let activeTarget = fastPathRouter.selectedTarget {
            let matchesTarget: Bool
            switch activeTarget {
            case .codingSession(let sid, let hid, _, _, _, _, _):
                matchesTarget = payload.kind == .session && sid == payload.sessionId && hid == payload.hostId
            case .terminalSession(let sid, let hid, _, _, _, _, _, _):
                if payload.kind == .session && sid == payload.sessionId && hid == payload.hostId {
                    if nativeTerminalStore.insertSanitizedPromptReference(payload.promptText) {
                        toastPresenter.show(
                            NativeToastPayload(kind: .success, message: "Inserted reference (not submitted)"),
                            isLocked: appLock.isLocked
                        )
                        return .deliveredToNativeComposer
                    } else {
                        return .unavailable("Terminal is not connected — reference was not inserted. Use Copy instead.")
                    }
                }
                matchesTarget = false
            case .plannerChat(let cid, let hid, _, _, _):
                matchesTarget = payload.kind == .plannerChat && cid == payload.sessionId && hid == payload.hostId
            case .conversation, .notesVault, .docWorkspace:
                matchesTarget = false
            }
            if matchesTarget {
                // Strictly pre-fills the native chat composer — NEVER auto-sends.
                nativeChatStore.appendCapturedText(payload.promptText)
                toastPresenter.show(
                    NativeToastPayload(kind: .success, message: "Pre-filled composer (not sent)"),
                    isLocked: appLock.isLocked
                )
                return .deliveredToNativeComposer
            }
        }
        if isShowingNativeFastPath, payload.kind == .session,
           let matchedSession = nativeHomeStore.sessions.first(where: {
               $0.sessionID == payload.sessionId && $0.hostID == payload.hostId && !$0.isTerminal
           }),
           let nativeTarget = matchedSession.nativeChatTarget {
            sessionTabStore.prefillDraftInMemory(
                payload.promptText,
                profileID: profile.id,
                targetID: nativeTarget.id,
                useTabPool: usesSessionTabPool
            )
            fastPathRouter.selectNativeTarget(nativeTarget)
            toastPresenter.show(
                NativeToastPayload(kind: .success, message: "Pre-filled composer (not sent)"),
                isLocked: appLock.isLocked
            )
            return .deliveredToNativeComposer
        }
        guard OriginGuard(allowedURLString: profile.urlString) != nil else {
            return .unavailable("Server origin is invalid. Use Copy instead.")
        }
        if !isShowingNativeFastPath && shellState.loadError != nil {
            return .unavailable("Session view is offline — diff reference was not delivered. Use Copy instead.")
        }
        let targetHash = AttentionInboxRequestBuilder.buildSessionHashRoute(
            agentKind: payload.kind == .plannerChat ? .pocket : .coding,
            sessionID: payload.sessionId,
            hostID: payload.hostId
        )
        if isShowingNativeFastPath {
            fastPathRouter.handoffToWebView(reason: .fullWebView)
        }
        let currentHash = shellState.currentURL?.fragment.map { "#\($0)" }
        if currentHash != targetHash {
            let context = deepLinkContext(for: profile)
            if let resolved = DeepLinkRouter.resolve(rawRoute: targetHash, context: context) {
                dispatchResolvedRoute(
                    resolved,
                    profile: profile,
                    actionOverride: nil,
                    notificationTag: nil
                )
            }
        }
        diffAskAgentCommand = WebDiffAskAgentCommand(payload: payload)
        return .dispatchedToWebView
    }

    private func handoffFromFastPathToWebView(
        hashRoute: String,
        reason: WebViewHandoffReason,
        profile: ServerProfile
    ) {
        guard AppLockPolicy.allowsFastPathPresentation(isLocked: appLock.isLocked) else { return }
        fastPathRouter.handoffToWebView(reason: reason)
        let context = deepLinkContext(for: profile)
        if let resolved = DeepLinkRouter.resolve(rawRoute: hashRoute, context: context) {
            dispatchResolvedRoute(
                resolved,
                profile: profile,
                actionOverride: nil,
                notificationTag: nil
            )
        }
    }

    private func openHashRouteInNewWindow(_ hashRoute: String, profile: ServerProfile) {
        guard isMultiWindowSupported,
              AppLockPolicy.allows(.windowCreation, isLocked: appLock.isLocked),
              let targetURL = DeepLinkRouter.buildURL(baseURLString: profile.urlString, hashOrPath: hashRoute) else {
            return
        }
        openWindow(
            id: WindowLaunchRequest.sceneID,
            value: WindowLaunchRequest(
                profileID: profile.id,
                urlString: targetURL.absoluteString,
                isBreakout: DeepLinkRouter.isBreakoutHash(hashRoute)
            )
        )
    }

    private func dismissPresentedSwiftUISheets() {
        dismissAllNativeSheets(clearInboxStore: true)
    }

    private func consumePendingIntentIfReady() {
        guard AppLockPolicy.allows(.pendingIntent, isLocked: appLock.isLocked) else { return }
        guard let request = intentRouter.consume() else { return }
        guard AppLockPolicy.shouldConsumePendingIntent(
            deepLink: request.deepLink,
            isLocked: appLock.isLocked
        ) else { return }
        if let expectedOrigin = request.expectedOrigin {
            if let matching = store.profiles.first(where: { $0.origin == expectedOrigin }) {
                if matching.id != activeProfile?.id {
                    switchWindowToProfileAndWipeIfNeeded(matching)
                }
            } else {
                // Drop notifications whose originating server was deleted.
                return
            }
        }
        handleParsedDeepLink(
            request.deepLink,
            actionOverride: request.actionOverride,
            notificationTag: request.notificationTag
        )
    }

    private func consumeDeferredUnlockEventIfReady() {
        guard scenePhase == .active,
              let event = deferredUnlock.takeIfUnlocked(isLocked: appLock.isLocked) else {
            return
        }
        switch event {
        case .deepLink(let link):
            handleParsedDeepLink(link, actionOverride: nil, notificationTag: nil)
        case .userActivity(let request):
            applyLaunchRequest(request)
        case .spotlightActivity(let target):
            applySpotlightActivity(target)
        case .handoffActivity(let target):
            applyHandoffActivity(target)
        }
    }

    private func handleHandoffActivity(_ activity: NSUserActivity) {
        // Validate strictly against saved `ServerStore` profiles via `OriginGuard`;
        // never auto-connect to unknown URLs.
        guard case .success(let target) = DeepLinkRouter.parseHandoffActivity(
            activity,
            savedProfiles: store.profiles
        ) else {
            return
        }
        switch deferredUnlock.enqueue(.handoffActivity(target), isLocked: appLock.isLocked) {
        case .allow:
            applyHandoffActivity(target)
        case .deferUntilUnlocked, .deny:
            break
        }
    }

    private func applyHandoffActivity(_ target: HandoffActivityTarget) {
        // Re-verify saved ServerStore profile & OriginGuard after unlock in case the
        // server was deleted or edited while App Lock was active.
        guard let matching = store.profiles.first(where: { profile in
            profile.id == target.serverProfileID
                && OriginGuard(allowedURLString: profile.urlString)?
                    .isSameOriginNavigation(url: target.webpageURL) == true
        }) else {
            return
        }
        if matching.id != activeProfile?.id {
            switchWindowToProfileAndWipeIfNeeded(matching)
        }
        let context = deepLinkContext(for: matching)
        guard let resolved = DeepLinkRouter.resolve(handoffTarget: target, context: context) else {
            return
        }
        dispatchResolvedRoute(
            resolved.resolvedRoute,
            profile: matching,
            actionOverride: nil,
            notificationTag: nil
        )
    }

    private func handleSpotlightActivity(_ activity: NSUserActivity) {
        guard let target = DeepLinkRouter.parseSpotlightActivity(activity) else { return }
        switch deferredUnlock.enqueue(.spotlightActivity(target), isLocked: appLock.isLocked) {
        case .allow:
            applySpotlightActivity(target)
        case .deferUntilUnlocked, .deny:
            break
        }
    }

    private func applySpotlightActivity(_ target: SpotlightActivityTarget) {
        guard let matching = store.profiles.first(where: {
            $0.id.uuidString.lowercased() == target.serverID.lowercased()
        }) else {
            return
        }
        if matching.id != activeProfile?.id {
            switchWindowToProfileAndWipeIfNeeded(matching)
        }
        let context = deepLinkContext(for: matching)
        guard let resolved = DeepLinkRouter.resolve(spotlightTarget: target, context: context) else {
            return
        }
        dispatchResolvedRoute(
            resolved.resolvedRoute,
            profile: matching,
            actionOverride: nil,
            notificationTag: nil
        )
    }

    private var activeWideIPadToolbarSurface: MacToolbarSurfaceKind {
        MacToolbarModel.resolveSurface(
            hasActiveProfile: activeProfile != nil,
            isShowingNativeFastPath: isShowingNativeFastPath,
            isShowingMissionControl: fastPathRouter.isShowingMissionControl,
            selectedTarget: fastPathRouter.selectedTarget
        )
    }

    private var activeWideIPadToolbarCapabilities: MacToolbarCapabilities {
        MacToolbarModel.resolveCapabilities(
            isLocked: appLock.isLocked,
            hasActiveProfile: activeProfile != nil,
            isFastPathEnabled: fastPathRouter.isFastPathEnabled,
            isShowingNativeFastPath: isShowingNativeFastPath,
            canReturnToNativeHome: fastPathRouter.canReturnToNativeHome,
            isShowingMissionControl: fastPathRouter.isShowingMissionControl,
            selectedTarget: fastPathRouter.selectedTarget,
            effectiveInspectorURL: shellState.currentURL,
            sessionMetadata: nativeChatStore.sessionMetadata,
            sessionIsLive: nativeChatStore.sessionIsLive,
            plannerMetadata: nativeChatStore.plannerMetadata,
            sharedBrowser: nativeChatStore.sharedBrowser,
            artifactsSupported: nativeChatStore.artifactsSupported,
            artifactsTotalCount: nativeChatStore.artifactsTotalCount,
            primaryArtifactCount: nativeChatStore.primaryArtifactCount,
            terminalSessionID: nativeTerminalStore.activeSessionID,
            terminalIsAlive: nativeTerminalStore.isSessionAlive,
            terminalAdopted: nativeTerminalStore.adopted
        )
    }

    private var currentSceneActions: PocketAgentSceneActions {
        let caps = activeWideIPadToolbarCapabilities
        let inspectorSupported: Bool = {
            if isWideIPadFrameActive {
                return IPadWideLayoutPolicy.supportsInspector(for: caps.surface)
            }
            return isShowingNativeFastPath && fastPathRouter.selectedTarget != nil
        }()
        let tabState = sessionTabStore.state
        let canUseTabs = isWideIPadFrameActive && isShowingNativeFastPath && !fastPathRouter.isShowingMissionControl
        return PocketAgentSceneActions(
            canOpenNewWindow: isMultiWindowSupported,
            isWideIPadActive: isWideIPadFrameActive,
            canToggleInspector: inspectorSupported,
            canOpenDiff: caps.canShowDiff,
            canOpenFiles: caps.canBrowseFiles,
            canCloseTab: canUseTabs && tabState.activeTabID != nil,
            canCycleTabs: canUseTabs && tabState.tabs.count >= 2,
            canPinActivePreviewTab: canUseTabs && (tabState.activeTab?.isPreview == true),
            canCloseOtherTabs: canUseTabs && tabState.tabs.count >= 2,
            canToggleFullWeb: fastPathRouter.isFastPathEnabled && (caps.canOpenFullWeb || caps.canReturnToNativeHome),
            isShowingFullWeb: !isShowingNativeFastPath,
            canStopSession: caps.canStopSession,
            stopSessionLabel: caps.stopSessionLabel,
            performAction: { action in
                handleMenuHardwareKeyAction(action)
            }
        )
    }

    private func handleMenuHardwareKeyAction(_ action: HardwareKeyAction) {
        guard AppLockPolicy.allows(.keyCommand, isLocked: appLock.isLocked) else { return }
        let hostID = fastPathRouter.selectedTarget?.hostID ?? nativeHomeStore.selectedHostID
        switch action {
        case .openCommandPalette:
            toggleCommandPaletteIfUnlocked()
        case .openGlobalSearch:
            openGlobalSearchIfUnlocked(initialQuery: nil)
        case .reload:
            if isShowingNativeFastPath, let profile = activeProfile {
                Task {
                    await nativeHomeStore.refresh(for: profile)
                    await usageStore.refresh(for: profile, knownHosts: nativeHomeStore.hosts, silent: true)
                    await attentionInboxStore.refresh(for: profile, activeHostID: nativeHomeStore.selectedHostID)
                }
            } else {
                reloadToken &+= 1
            }
        case .openServerSwitcher:
            openServerSwitcherIfUnlocked()
        case .newWindow:
            guard AppLockPolicy.allows(.windowCreation, isLocked: appLock.isLocked),
                  let profile = activeProfile else { return }
            openNewWindow(for: profile)
        case .toggleWorkspaceInspector:
            guard AppLockPolicy.allowsWorkspaceInspectorPresentation(isLocked: appLock.isLocked) else { return }
            if isWideIPadFrameActive {
                guard IPadWideLayoutPolicy.supportsInspector(for: activeWideIPadToolbarSurface) else { return }
                workspaceInspectorStore.toggleInspector(isLocked: appLock.isLocked)
            } else if isShowingNativeFastPath, fastPathRouter.selectedTarget != nil {
                workspaceInspectorStore.toggleInspector(isLocked: appLock.isLocked)
            }
        case .toggleSidebar,
             .closeTab,
             .previousTab,
             .nextTab,
             .pinActivePreviewTab,
             .closeOtherTabs,
             .stopActiveSession:
            guard isWideIPadFrameActive else { return }
            wideIPadKeyCommand = IPadWideShellKeyCommand(action: action)
        case .newTab, .newCodingSession:
            openNewSessionLauncherIfUnlocked(kind: .codingSession, hostID: hostID, prefillCwd: nil)
        case .newPocketAgentChat:
            openNewSessionLauncherIfUnlocked(kind: .pocketAgent, hostID: hostID, prefillCwd: nil)
        case .openQuickCapture:
            openNativeQuickCaptureIfUnlocked(hostID: hostID)
        case .openVoiceMode:
            if let profile = activeProfile {
                openVoiceModeOverlay(for: profile, triggerWebStart: !chromeStore.voice.voice.active)
            }
        case .openMeetingRecorder:
            openMeetingRecorderIfUnlocked(hostID: hostID)
        case .openDiff:
            if isWideIPadFrameActive {
                wideIPadKeyCommand = IPadWideShellKeyCommand(action: .openDiff)
            } else if let diffReq = activeWideIPadToolbarCapabilities.diffRequest {
                openDiffViewerIfUnlocked(diffReq)
            }
        case .openFiles:
            if isWideIPadFrameActive {
                wideIPadKeyCommand = IPadWideShellKeyCommand(action: .openFiles)
            } else if let fileReq = activeWideIPadToolbarCapabilities.fileBrowserRequest {
                openFileBrowserIfUnlocked(fileReq)
            }
        case .openAttentionInbox:
            openAttentionInboxIfUnlocked(section: nil)
        case .openActivity:
            if fastPathRouter.isFastPathEnabled {
                fastPathRouter.openMissionControl()
            } else if let profile = activeProfile {
                let route = FastPathRouteBuilder.agentsHash(serverKind: profile.kind, hostID: hostID)
                handoffFromFastPathToWebView(hashRoute: route, reason: .route, profile: profile)
            }
        case .openOpsConsole:
            openOpsConsoleIfUnlocked(tab: .cron, hostID: hostID)
        case .openWorktreeManager:
            openWorktreeManagerIfUnlocked(hostID: hostID, focusedProjectCwd: nil)
        case .toggleFullWeb:
            guard fastPathRouter.isFastPathEnabled else { return }
            if isWideIPadFrameActive {
                wideIPadKeyCommand = IPadWideShellKeyCommand(action: .toggleFullWeb)
            } else if isShowingNativeFastPath, let profile = activeProfile {
                let route = fastPathRouter.selectedTarget?.fullWebHashRoute
                    ?? FastPathRouteBuilder.homeHash(hostID: hostID)
                handoffFromFastPathToWebView(hashRoute: route, reason: .fullWebView, profile: profile)
            } else if fastPathRouter.canReturnToNativeHome {
                fastPathRouter.returnToNativeHome()
            }
        case .lockApp:
            appLock.lockIfEnabled()
        case .forwardToWeb(let payload):
            if isShowingNativeFastPath,
               fastPathRouter.selectedTarget?.isTerminalSession == true,
               let seq = payload.sequence,
               !seq.isEmpty {
                _ = nativeTerminalStore.sendInput(seq)
            } else {
                hardwareKeyCommand = WebHardwareKeyCommand(action: action)
            }
        case .navigateBack:
            if isShowingNativeFastPath, fastPathRouter.selectedTarget != nil {
                fastPathRouter.selectNativeTarget(nil)
            } else {
                hardwareKeyCommand = WebHardwareKeyCommand(action: action)
            }
        }
    }

    private func handleDeepLink(_ url: URL) {
        guard let link = PocketAgentDeepLink.parse(url) else { return }
        switch deferredUnlock.enqueue(.deepLink(link), isLocked: appLock.isLocked) {
        case .allow:
            handleParsedDeepLink(link, actionOverride: nil, notificationTag: nil)
        case .deferUntilUnlocked, .deny:
            break
        }
    }

    private func handleParsedDeepLink(
        _ link: PocketAgentDeepLink,
        actionOverride: DeepLinkAction?,
        notificationTag: String?
    ) {
        switch link {
        case .openSwitcher:
            openServerSwitcherIfUnlocked()

        case .prefillServer(let urlString, let name):
            if let existing = store.profile(matchingURL: urlString) {
                if existing.id != activeProfile?.id {
                    switchWindowToProfileAndWipeIfNeeded(existing)
                } else {
                    store.select(id: existing.id)
                    pinnedProfileID = nil
                    initialURL = nil
                    reconcileActiveServerContextIfNeeded()
                }
                dismissAllNativeSheets(dismissVoiceMode: true)
            } else {
                presentNativeSheet(.onboarding(.add(prefillURL: urlString, prefillName: name)))
            }

        case .pairServer(let payload):
            // Never auto-connect to a QR URL: open onboarding with `/health` probe
            // and require explicit user confirmation before saving & starting PA-224 auth.
            presentNativeSheet(.onboarding(.pair(payload)))

        case .handoffRoute(let payload):
            // Cross-device zero-secret route handoff QR (PA-397):
            // If the server origin is already saved, switch to it and open the opaque route.
            // Never auto-connect to unknown servers — prefill onboarding for explicit confirmation.
            if let existing = store.profiles.first(where: { $0.origin == payload.origin }) {
                if existing.id != activeProfile?.id {
                    switchWindowToProfileAndWipeIfNeeded(existing)
                }
                let context = deepLinkContext(for: existing)
                if let resolved = DeepLinkRouter.resolve(rawRoute: payload.hashRoute, context: context) {
                    dispatchResolvedRoute(
                        resolved,
                        profile: existing,
                        actionOverride: nil,
                        notificationTag: nil
                    )
                }
            } else {
                presentNativeSheet(.onboarding(.add(prefillURL: payload.normalizedOriginString, prefillName: nil)))
            }

        case .openDiffViewer(let request):
            openDiffViewerIfUnlocked(request)

        case .openRoute(let rawRoute, let hostID):
            guard let profile = activeProfile else { return }
            let context = deepLinkContext(for: profile)
            guard let resolved = DeepLinkRouter.resolve(rawRoute: rawRoute, context: context, hostID: hostID) else {
                return
            }
            if fastPathRouter.isFastPathEnabled,
               let parsedNote = MacNotesPolicy.parseNotesHashRoute(resolved.hashRoute),
               parsedNote.isDailyNoteQuery,
               tryOpenNativeDailyNoteInFastPath(
                   profile: profile,
                   requestedVaultID: parsedNote.vaultID,
                   requestedHostID: parsedNote.hostID ?? hostID
               ) {
                return
            }
            dispatchResolvedRoute(
                resolved,
                profile: profile,
                actionOverride: actionOverride,
                notificationTag: notificationTag
            )

        case .quickAction(let action, let hostID):
            if action == .nativeCapture {
                openNativeQuickCaptureIfUnlocked(hostID: hostID)
                return
            }
            if action == .scanDocument {
                openNativeQuickCaptureIfUnlocked(hostID: hostID, autoLaunchDocumentScanner: true)
                return
            }
            if action == .openInbox {
                openAttentionInboxIfUnlocked(section: nil)
                return
            }
            if action == .meetingRecorder {
                openMeetingRecorderIfUnlocked(hostID: hostID)
                return
            }
            guard let profile = activeProfile else { return }
            if action == .voiceMode {
                openVoiceModeOverlay(for: profile, hostID: hostID, triggerWebStart: true)
                return
            }
            if action == .openDailyNote,
               tryOpenNativeDailyNoteInFastPath(
                   profile: profile,
                   requestedVaultID: nil,
                   requestedHostID: hostID
               ) {
                return
            }
            if action == .openAgents,
               fastPathRouter.isFastPathEnabled,
               AppLockPolicy.allowsMissionControlPresentation(isLocked: appLock.isLocked) {
                fastPathRouter.openMissionControl()
                return
            }
            let context = deepLinkContext(for: profile)
            let resolved = DeepLinkRouter.resolve(action: action, context: context, hostID: hostID)
            dispatchResolvedRoute(
                resolved,
                profile: profile,
                actionOverride: actionOverride,
                notificationTag: notificationTag
            )
        }
    }

    /// PA-458: Routes `pocketagent://daily-note` (and `#/notes/<id>?date=today`) directly
    /// into Native Notes when Fast-Path is enabled and a vault is known, instead of forcing WebView.
    private func tryOpenNativeDailyNoteInFastPath(
        profile: ServerProfile,
        requestedVaultID: String?,
        requestedHostID: String?
    ) -> Bool {
        let hints = SharedContainerCoordinator.shared.hintsStore.load(forProfileID: profile.id)
        guard NativeDailyNoteRoutingPolicy.dispatchNativeDailyNote(
            isFastPathEnabled: fastPathRouter.isFastPathEnabled,
            isLocked: appLock.isLocked,
            requestedVaultID: requestedVaultID,
            requestedHostID: requestedHostID,
            useSessionTabPool: usesSessionTabPool,
            sessionTabStore: sessionTabStore,
            fastPathRouter: fastPathRouter,
            availableVaults: nativeHomeStore.vaults,
            hints: hints,
            isHub: profile.kind == .hub
        ) != nil else {
            return false
        }
        dismissAllNativeSheets(dismissVoiceMode: true)
        return true
    }

    private func deepLinkContext(for profile: ServerProfile) -> DeepLinkContext {
        let hostID = lastRouteStore.lastHostID(for: profile.id)
        let hints = SharedContainerCoordinator.shared.hintsStore.load(forProfileID: profile.id)
        let vaultsForHost = hints?.vaults(forHostID: profile.kind == .hub ? hostID : nil) ?? []
        let defaultVaultID: String?
        if let lastVault = hints?.lastVaultID,
           vaultsForHost.isEmpty || vaultsForHost.contains(where: { $0.id == lastVault }) {
            defaultVaultID = lastVault
        } else {
            defaultVaultID = vaultsForHost.first?.id
        }
        return DeepLinkContext(
            serverKind: profile.kind,
            defaultHostID: hostID,
            lastInkBreakoutHash: lastRouteStore.lastInkBreakoutHash(for: profile.id),
            defaultVaultID: defaultVaultID
        )
    }

    private func dispatchResolvedRoute(
        _ resolved: ResolvedRoute,
        profile: ServerProfile,
        actionOverride: DeepLinkAction?,
        notificationTag: String?
    ) {
        dismissAllNativeSheets(dismissVoiceMode: actionOverride != .voiceMode)

        if resolved.prefersNewWindowOnIPad,
           isMultiWindowSupported,
           launchRequest?.isBreakout != true,
           let targetURL = DeepLinkRouter.buildURL(baseURLString: profile.urlString, hashOrPath: resolved.hashRoute) {
            let request = WindowLaunchRequest(
                profileID: profile.id,
                urlString: targetURL.absoluteString,
                isBreakout: true
            )
            openWindow(id: WindowLaunchRequest.sceneID, value: request)
            return
        }

        if fastPathRouter.isFastPathEnabled && fastPathRouter.activeSurface.isNative {
            let reason = FastPathRouteBuilder.classifyWebHandoffReason(for: resolved.hashRoute)
            fastPathRouter.handoffToWebView(reason: reason)
        }

        navigationCommand = WebNavigationCommand(
            resolved: resolved,
            actionOverride: actionOverride,
            notificationTag: notificationTag
        )
    }
}

/// Compact, draggable edge handle for opening the Server Switcher without
/// introducing a Safari URL bar or placing a full-screen touch overlay above
/// `WKWebView` (container bounds are measured from the background instead).
private struct FloatingShellMenuButton: View {
    let containerSize: CGSize
    let isDarkSurface: Bool
    let action: () -> Void

    @State private var normalizedY: CGFloat = 0.72
    @State private var onTrailingEdge = true
    @GestureState private var dragTranslation: CGSize = .zero

    private let buttonSize: CGFloat = 34
    private let edgeInset: CGFloat = 6

    var body: some View {
        let width = containerSize.width
        let height = containerSize.height
        let minY = max(buttonSize / 2 + 52, 56)
        let maxY = max(minY + 1, height - buttonSize / 2 - 56)
        let baseY = minY + (maxY - minY) * normalizedY
        let baseX = onTrailingEdge
            ? max(width - buttonSize / 2 - edgeInset, buttonSize / 2 + edgeInset)
            : buttonSize / 2 + edgeInset

        let currentX = width > 0
            ? min(max(baseX + dragTranslation.width, buttonSize / 2 + edgeInset),
                  max(width - buttonSize / 2 - edgeInset, buttonSize / 2 + edgeInset))
            : baseX
        let currentY = height > 0
            ? min(max(baseY + dragTranslation.height, minY), maxY)
            : baseY

        Button(action: action) {
            Image(systemName: "ellipsis")
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(isDarkSurface ? Color.white.opacity(0.86) : PocketTheme.text.opacity(0.72))
                .frame(width: buttonSize, height: buttonSize)
                .background(.ultraThinMaterial, in: Circle())
                .overlay(
                    Circle()
                        .stroke(
                            isDarkSurface
                                ? Color.white.opacity(0.24)
                                : PocketTheme.borderStrong.opacity(0.85),
                            lineWidth: 0.75
                        )
                )
                .shadow(color: .black.opacity(0.08), radius: 6, x: 0, y: 2)
        }
        .buttonStyle(.plain)
        .pocketPointerEffect(.lift, in: Circle())
        .simultaneousGesture(
            DragGesture(minimumDistance: 12)
                .updating($dragTranslation) { value, state, _ in
                    state = value.translation
                }
                .onEnded { value in
                    guard width > 0, height > 0 else { return }
                    let endX = baseX + value.translation.width
                    let endY = baseY + value.translation.height
                    let clampedY = min(max(endY, minY), maxY)
                    withAnimation(.spring(response: 0.28, dampingFraction: 0.8)) {
                        onTrailingEdge = endX >= width / 2
                        normalizedY = (clampedY - minY) / max(maxY - minY, 1)
                    }
                }
        )
        .accessibilityLabel("Server menu")
        .accessibilityHint("Opens reload, copy URL, server switcher, and app lock.")
        .accessibilityIdentifier("shell.menuButton")
        .offset(x: currentX - buttonSize / 2, y: currentY - buttonSize / 2)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .opacity(width > 0 && height > 0 ? 1 : 0)
        .ignoresSafeArea(.keyboard)
    }
}

/// Applies per-window `UIUserInterfaceStyle` so iPhone and compact iPad windows
/// stay explicitly light (except dark Voice Mode / terminal surfaces) even when
/// iOS system Dark Mode is enabled, while wide iPad windows follow the system
/// appearance (`.unspecified`).
private struct SceneAppearanceWindowHost: UIViewRepresentable {
    let interfaceStyle: UIUserInterfaceStyle

    func makeUIView(context: Context) -> AppearanceObserverView {
        let view = AppearanceObserverView()
        view.desiredInterfaceStyle = interfaceStyle
        return view
    }

    func updateUIView(_ uiView: AppearanceObserverView, context: Context) {
        uiView.desiredInterfaceStyle = interfaceStyle
        uiView.applyToWindowIfNeeded()
    }

    final class AppearanceObserverView: UIView {
        var desiredInterfaceStyle: UIUserInterfaceStyle = .light

        override func didMoveToWindow() {
            super.didMoveToWindow()
            applyToWindowIfNeeded()
        }

        func applyToWindowIfNeeded() {
            guard let window else { return }
            if window.overrideUserInterfaceStyle != desiredInterfaceStyle {
                window.overrideUserInterfaceStyle = desiredInterfaceStyle
            }
            let desiredBackground: UIColor = switch desiredInterfaceStyle {
            case .light: .white
            case .dark: .black
            default: .systemBackground
            }
            if window.backgroundColor != desiredBackground {
                window.backgroundColor = desiredBackground
            }
        }
    }
}
#endif
