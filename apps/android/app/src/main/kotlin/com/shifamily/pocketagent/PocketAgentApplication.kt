package com.shifamily.pocketagent

import android.app.Application
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.ProcessLifecycleOwner
import com.shifamily.pocketagent.actions.OkHttpHeadlessTransport
import com.shifamily.pocketagent.ai.OnDeviceSummaryManager
import com.shifamily.pocketagent.audio.AudioFocusManager
import com.shifamily.pocketagent.audio.SpokenCueService
import com.shifamily.pocketagent.bubble.BubbleNotificationManager
import com.shifamily.pocketagent.cache.WebCacheManager
import com.shifamily.pocketagent.capture.CaptureQueueCoordinator
import com.shifamily.pocketagent.core.AttentionApprovalItem
import com.shifamily.pocketagent.core.AttentionInboxClient
import com.shifamily.pocketagent.core.AttentionInboxStore
import com.shifamily.pocketagent.core.BubbleApprovalPolicy
import com.shifamily.pocketagent.core.ClientIdentityStore
import com.shifamily.pocketagent.core.DesktopWindowRegistry
import com.shifamily.pocketagent.core.DiffViewerStoreRegistry
import com.shifamily.pocketagent.core.FastPathRouter
import com.shifamily.pocketagent.core.KeepAwakeState
import com.shifamily.pocketagent.core.LastRouteStore
import com.shifamily.pocketagent.core.NativeAnnotationsClient
import com.shifamily.pocketagent.core.LastUsedHostStore
import com.shifamily.pocketagent.core.NativeAnnotationsStore
import com.shifamily.pocketagent.core.NativeBrowserClient
import com.shifamily.pocketagent.core.NativeBrowserStore
import com.shifamily.pocketagent.core.NativeApprovalAgentKind
import com.shifamily.pocketagent.core.NativeChatClient
import com.shifamily.pocketagent.core.NativeChatStore
import com.shifamily.pocketagent.core.NativeCiLogStore
import com.shifamily.pocketagent.core.NativeDeviceApprovalClient
import com.shifamily.pocketagent.core.NativeDeviceApprovalStore
import com.shifamily.pocketagent.core.NativeDocWorkspacesClient
import com.shifamily.pocketagent.core.NativeDocWorkspacesStore
import com.shifamily.pocketagent.core.NativeFileBrowserClient
import com.shifamily.pocketagent.core.NativeFileBrowserStore
import com.shifamily.pocketagent.core.NativeFleetAdminClient
import com.shifamily.pocketagent.core.NativeFleetAdminStore
import com.shifamily.pocketagent.core.NativeFleetClient
import com.shifamily.pocketagent.core.NativeGlobalSearchClient
import com.shifamily.pocketagent.core.NativeGlobalSearchStore
import com.shifamily.pocketagent.core.NativeHomeStore
import com.shifamily.pocketagent.core.NativeImportTriageClient
import com.shifamily.pocketagent.core.NativeImportTriageStore
import com.shifamily.pocketagent.core.NativeMissionControlClient
import com.shifamily.pocketagent.core.NativeMissionControlStore
import com.shifamily.pocketagent.core.NativeNoteEditorClient
import com.shifamily.pocketagent.core.NativeNoteEditorStore
import com.shifamily.pocketagent.core.NativeNotesBrowserStore
import com.shifamily.pocketagent.core.NativeNotesClient
import com.shifamily.pocketagent.core.NativeNotesTreePreferences
import com.shifamily.pocketagent.core.NativeOpsClient
import com.shifamily.pocketagent.core.NativeOpsConsoleStore
import com.shifamily.pocketagent.core.NativePromptAutocompleteSharedCache
import com.shifamily.pocketagent.core.NativeTranscriptMemoryCache
import com.shifamily.pocketagent.core.NativeSessionLauncherClient
import com.shifamily.pocketagent.core.NativeSessionLauncherService
import com.shifamily.pocketagent.core.NativeSessionLauncherStore
import com.shifamily.pocketagent.core.NativeStudyDeckClient
import com.shifamily.pocketagent.core.NativeStudyDeckStore
import com.shifamily.pocketagent.core.NativeTerminalClient
import com.shifamily.pocketagent.core.NativeTerminalStore
import com.shifamily.pocketagent.core.NativeUsageClient
import com.shifamily.pocketagent.core.NativeUsageStore
import com.shifamily.pocketagent.core.NativeWorktreeClient
import com.shifamily.pocketagent.core.NativeWorktreeManagerStore
import com.shifamily.pocketagent.core.PdfAnnotationClient
import com.shifamily.pocketagent.core.PdfAnnotationLimits
import com.shifamily.pocketagent.core.PdfAnnotationService
import com.shifamily.pocketagent.core.PdfAnnotationStoreRegistry
import com.shifamily.pocketagent.core.QuickLookLimits
import com.shifamily.pocketagent.core.QuickLookTempStaging
import com.shifamily.pocketagent.core.ServerStore
import com.shifamily.pocketagent.core.SessionDiffApiClient
import com.shifamily.pocketagent.core.SessionTabSecurityBoundaryReason
import com.shifamily.pocketagent.core.SessionTabStoreRegistry
import com.shifamily.pocketagent.core.TerminalMacroStore
import com.shifamily.pocketagent.core.VoiceMemoLimits
import com.shifamily.pocketagent.core.VoiceMemoStagingStore
import com.shifamily.pocketagent.core.WorkspaceInspectorStoreRegistry
import com.shifamily.pocketagent.diagnostics.DiagnosticsHealthTracker
import com.shifamily.pocketagent.display.KeepAwakeManager
import com.shifamily.pocketagent.fastpath.FastPathNetworkFactory
import com.shifamily.pocketagent.fastpath.SharedPreferencesFastPathPreferenceStore
import com.shifamily.pocketagent.fastpath.SharedPreferencesLastUsedHostStore
import com.shifamily.pocketagent.fastpath.SharedPreferencesNativeNotesTreePreferenceStore
import com.shifamily.pocketagent.fastpath.SharedPreferencesWorkspaceSplitPreferenceStore
import com.shifamily.pocketagent.haptics.HapticsManager
import com.shifamily.pocketagent.meeting.MeetingRecorderCoordinator
import com.shifamily.pocketagent.network.ConnectivityObserver
import com.shifamily.pocketagent.network.MTLSClientRegistry
import com.shifamily.pocketagent.network.OkHttpSameOriginTransport
import com.shifamily.pocketagent.notifications.FcmPushManager
import com.shifamily.pocketagent.notifications.LiveUpdateNotificationManager
import com.shifamily.pocketagent.notifications.LocalNotificationManager
import com.shifamily.pocketagent.notifications.NativePushCoordinator
import com.shifamily.pocketagent.offline.OfflineNotesCoordinator
import com.shifamily.pocketagent.palette.CommandPaletteStore
import com.shifamily.pocketagent.pip.PiPStatusCoordinator
import com.shifamily.pocketagent.search.AppSearchIndexManager
import com.shifamily.pocketagent.security.AndroidClientIdentityBackend
import com.shifamily.pocketagent.security.AppLockManager
import com.shifamily.pocketagent.security.EncryptedPushStatePersistence
import com.shifamily.pocketagent.core.TabletChatScrollMemory
import com.shifamily.pocketagent.security.EncryptedServerStorePersistence
import com.shifamily.pocketagent.security.EncryptedSessionCookieMirror
import com.shifamily.pocketagent.security.ExternalAutomationManager
import com.shifamily.pocketagent.shortcuts.AppShortcutsManager
import com.shifamily.pocketagent.shortcuts.PocketAgentEntityCoordinator
import com.shifamily.pocketagent.sync.EncryptedTerminalMacroPersistence
import com.shifamily.pocketagent.sync.ProfileBackupManager
import com.shifamily.pocketagent.ui.fastpath.ChatImageCache
import com.shifamily.pocketagent.ui.fastpath.ChatSandboxedRichRenderer
import com.shifamily.pocketagent.ui.layout.detectDeviceFormFactor
import com.shifamily.pocketagent.watch.WatchDataLayerBridge
import com.shifamily.pocketagent.widget.PocketAgentWidgetCoordinator
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.launch
import okhttp3.CookieJar
import okhttp3.OkHttpClient
import java.io.File
import java.util.concurrent.TimeUnit

/**
 * Application container owning the encrypted [ServerStore], process-scoped [AppLockManager],
 * ref-counted [AudioFocusManager], [LocalNotificationManager], [LiveUpdateNotificationManager],
 * [NativePushCoordinator], [CaptureQueueCoordinator], [PocketAgentWidgetCoordinator],
 * and [LastRouteStore].
 *
 * Uses [ProcessLifecycleOwner] so App Lock engages when the whole app backgrounds,
 * without falsely locking on configuration changes, fold/unfold transitions, Split-Screen
 * breakout launches, or BiometricPrompt overlays.
 */
class PocketAgentApplication : Application() {

    private val appScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)

    lateinit var serverStore: ServerStore
        private set

    lateinit var appLockManager: AppLockManager
        private set

    lateinit var audioFocusManager: AudioFocusManager
        private set

    lateinit var spokenCueService: SpokenCueService
        private set

    lateinit var localNotificationManager: LocalNotificationManager
        private set

    lateinit var liveUpdateNotificationManager: LiveUpdateNotificationManager
        private set

    lateinit var nativePushCoordinator: NativePushCoordinator
        private set

    lateinit var captureQueueCoordinator: CaptureQueueCoordinator
        private set

    lateinit var widgetCoordinator: PocketAgentWidgetCoordinator
        private set

    lateinit var lastRouteStore: LastRouteStore
        private set

    lateinit var webCacheManager: WebCacheManager
        private set

    lateinit var hapticsManager: HapticsManager
        private set

    lateinit var appSearchIndexManager: AppSearchIndexManager
        private set

    lateinit var keepAwakeManager: KeepAwakeManager
        private set

    lateinit var connectivityObserver: ConnectivityObserver
        private set

    lateinit var sessionCookieMirror: EncryptedSessionCookieMirror
        private set

    lateinit var externalAutomationManager: ExternalAutomationManager
        private set

    lateinit var quickLookTempStaging: QuickLookTempStaging
        private set

    lateinit var commandPaletteStore: CommandPaletteStore
        private set

    lateinit var offlineNotesCoordinator: OfflineNotesCoordinator
        private set

    lateinit var watchDataLayerBridge: WatchDataLayerBridge
        private set

    lateinit var attentionInboxStore: AttentionInboxStore
        private set

    lateinit var pipStatusCoordinator: PiPStatusCoordinator
        private set

    lateinit var diagnosticsHealthTracker: DiagnosticsHealthTracker
        private set

    lateinit var clientIdentityStore: ClientIdentityStore
        private set

    lateinit var terminalMacroStore: TerminalMacroStore
        private set

    lateinit var diffViewerStoreRegistry: DiffViewerStoreRegistry
        private set

    lateinit var fastPathRouter: FastPathRouter
        private set

    lateinit var lastUsedHostStore: LastUsedHostStore
        private set

    lateinit var nativeHomeStore: NativeHomeStore
        private set

    lateinit var nativeChatStore: NativeChatStore
        private set

    lateinit var nativeTerminalStore: NativeTerminalStore
        private set

    lateinit var nativeBrowserStore: NativeBrowserStore
        private set

    lateinit var nativeGlobalSearchStore: NativeGlobalSearchStore
        private set

    lateinit var nativeNotesStore: NativeNotesBrowserStore
        private set

    lateinit var nativeNotesTreePreferences: NativeNotesTreePreferences
        private set

    lateinit var nativeStudyDeckStore: NativeStudyDeckStore
        private set

    lateinit var nativeNoteEditorStore: NativeNoteEditorStore
        private set

    lateinit var nativeAnnotationsStore: NativeAnnotationsStore
        private set

    lateinit var pdfAnnotationService: PdfAnnotationService
        private set

    lateinit var pdfAnnotationStoreRegistry: PdfAnnotationStoreRegistry
        private set

    lateinit var nativeImportTriageStore: NativeImportTriageStore
        private set

    lateinit var nativeDocWorkspacesStore: NativeDocWorkspacesStore
        private set

    lateinit var nativeFileBrowserStore: NativeFileBrowserStore
        private set

    lateinit var nativeCiLogStore: NativeCiLogStore
        private set

    lateinit var nativeOpsConsoleStore: NativeOpsConsoleStore
        private set

    lateinit var nativeDeviceApprovalStore: NativeDeviceApprovalStore
        private set

    lateinit var nativeFleetAdminStore: NativeFleetAdminStore
        private set

    lateinit var nativeSessionLauncherService: NativeSessionLauncherService
        private set

    lateinit var nativeSessionLauncherStore: NativeSessionLauncherStore
        private set

    lateinit var workspaceInspectorRegistry: WorkspaceInspectorStoreRegistry
        private set

    lateinit var sessionTabStoreRegistry: SessionTabStoreRegistry
        private set

    lateinit var nativeWorktreeManagerStore: NativeWorktreeManagerStore
        private set

    lateinit var nativeMissionControlStore: NativeMissionControlStore
        private set

    lateinit var nativeUsageStore: NativeUsageStore
        private set

    val tabletChatScrollMemory: TabletChatScrollMemory = TabletChatScrollMemory()

    lateinit var profileBackupManager: ProfileBackupManager
        private set

    lateinit var bubbleNotificationManager: BubbleNotificationManager
        private set

    lateinit var desktopWindowRegistry: DesktopWindowRegistry
        private set

    lateinit var meetingRecorderCoordinator: MeetingRecorderCoordinator
        private set

    lateinit var entityCoordinator: PocketAgentEntityCoordinator
        private set

    lateinit var onDeviceSummaryManager: OnDeviceSummaryManager
        private set

    override fun onCreate() {
        super.onCreate()
        ChatSandboxedRichRenderer.bindApplication(this)
        // Initialize optional Firebase Cloud Messaging ONLY when build-time Firebase
        // client config was provided; strict no-op in default credential-free builds.
        FcmPushManager.initializeIfConfigured(this)
        webCacheManager = WebCacheManager(this)
        diagnosticsHealthTracker = DiagnosticsHealthTracker()
        hapticsManager = HapticsManager(this)
        val encryptedPersistence = EncryptedServerStorePersistence(this)
        serverStore = ServerStore(persistence = encryptedPersistence)
        appLockManager = AppLockManager(this)
        clientIdentityStore = ClientIdentityStore(
            backend = AndroidClientIdentityBackend(this),
            onIdentitiesChanged = { MTLSClientRegistry.notifyIdentitiesChanged() },
        )
        MTLSClientRegistry.install(
            store = clientIdentityStore,
            isLockedProvider = { appLockManager.isLocked },
        )
        terminalMacroStore = TerminalMacroStore(
            persistence = EncryptedTerminalMacroPersistence(this),
        )
        profileBackupManager = ProfileBackupManager(
            context = this,
            serverStore = serverStore,
            macroStore = terminalMacroStore,
            isLockedProvider = { appLockManager.isLocked },
        )
        sessionCookieMirror = EncryptedSessionCookieMirror(this)
        externalAutomationManager = ExternalAutomationManager(this)
        quickLookTempStaging = QuickLookTempStaging(
            baseDirectory = File(cacheDir, QuickLookLimits.TEMP_DIRECTORY_NAME),
        )
        pipStatusCoordinator = PiPStatusCoordinator(
            context = this,
            initialLocked = appLockManager.isLocked,
            initialAppLockEnabled = appLockManager.isEnabled,
        ).also { coordinator ->
            coordinator.setExternalActivityLeaseActive(appLockManager.hasExternalActivityLease.value)
            appLockManager.onExternalActivityLeaseChanged = { active ->
                coordinator.setExternalActivityLeaseActive(active)
            }
        }
        keepAwakeManager = KeepAwakeManager(
            initialState = KeepAwakeState(isLocked = appLockManager.isLocked),
        )
        connectivityObserver = ConnectivityObserver(
            context = this,
            scope = appScope,
            onOnlineStateChanged = { isOnline ->
                keepAwakeManager.setNetworkConnected(isOnline)
                if (::nativeTerminalStore.isInitialized) {
                    nativeTerminalStore.recordNetworkReachability(isOnline)
                }
                if (::nativeBrowserStore.isInitialized && isOnline && !appLockManager.isLocked) {
                    nativeBrowserStore.handleNetworkPathRecovered()
                }
                if (::workspaceInspectorRegistry.isInitialized) {
                    workspaceInspectorRegistry.recordNetworkReachability(isOnline)
                }
                if (::sessionTabStoreRegistry.isInitialized) {
                    sessionTabStoreRegistry.recordNetworkReachability(
                        isOnline = isOnline,
                        profile = serverStore.activeProfile,
                    )
                }
                if (isOnline && !appLockManager.isLocked) {
                    appScope.launch(Dispatchers.IO) {
                        val active = serverStore.activeProfile
                        if (active != null && ::captureQueueCoordinator.isInitialized && captureQueueCoordinator.store.pendingCount(active.id) > 0) {
                            captureQueueCoordinator.flushProfileNow(active)
                        }
                        if (active != null && ::offlineNotesCoordinator.isInitialized && offlineNotesCoordinator.studyQueue.pendingCount(active.id) > 0) {
                            offlineNotesCoordinator.flushActiveProfileNow(active, isLocked = appLockManager.isLocked)
                        }
                        if (::nativeStudyDeckStore.isInitialized) {
                            nativeStudyDeckStore.handleNetworkAvailabilityChanged(
                                isOnline = true,
                                profile = active,
                            )
                        }
                        if (::meetingRecorderCoordinator.isInitialized) {
                            meetingRecorderCoordinator.onNetworkReconnected()
                        }
                    }
                } else if (!isOnline && ::nativeStudyDeckStore.isInitialized) {
                    appScope.launch(Dispatchers.IO) {
                        nativeStudyDeckStore.handleNetworkAvailabilityChanged(
                            isOnline = false,
                            profile = null,
                        )
                    }
                }
            },
        ).also { it.start() }
        commandPaletteStore = CommandPaletteStore(initialLocked = appLockManager.isLocked)
        offlineNotesCoordinator = OfflineNotesCoordinator(
            context = this,
            serverStore = serverStore,
            cookieMirror = sessionCookieMirror,
        ).also { it.setLocked(appLockManager.isLocked, serverStore.activeProfile) }
        appSearchIndexManager = AppSearchIndexManager(this)
        audioFocusManager = AudioFocusManager(this)
        spokenCueService = SpokenCueService(
            context = this,
            audioFocusManager = audioFocusManager,
        )
        localNotificationManager = LocalNotificationManager(this).apply { ensureChannels() }
        desktopWindowRegistry = DesktopWindowRegistry()
        bubbleNotificationManager = BubbleNotificationManager(
            context = this,
            serverStore = serverStore,
            appLockManager = appLockManager,
            localNotificationManager = localNotificationManager,
        )
        liveUpdateNotificationManager = LiveUpdateNotificationManager(
            context = this,
            appLockManager = appLockManager,
            localNotificationManager = localNotificationManager,
        )
        widgetCoordinator = PocketAgentWidgetCoordinator(
            context = this,
            serverStore = serverStore,
            appLockManager = appLockManager,
            cookieMirror = sessionCookieMirror,
        )
        captureQueueCoordinator = CaptureQueueCoordinator(
            context = this,
            serverStore = serverStore,
            cookieMirror = sessionCookieMirror,
        )
        meetingRecorderCoordinator = MeetingRecorderCoordinator(
            context = this,
            serverStore = serverStore,
            appLockManager = appLockManager,
            cookieMirror = sessionCookieMirror,
            captureQueueCoordinator = captureQueueCoordinator,
        )
        entityCoordinator = PocketAgentEntityCoordinator(
            context = this,
            serverStore = serverStore,
            appLockManager = appLockManager,
            cookieMirror = sessionCookieMirror,
        )
        nativePushCoordinator = NativePushCoordinator(
            context = this,
            serverStore = serverStore,
            appLockManager = appLockManager,
            localNotificationManager = localNotificationManager,
            liveUpdateNotificationManager = liveUpdateNotificationManager,
            persistence = EncryptedPushStatePersistence(this),
            onLiveActivitySignal = { widgetCoordinator.onLiveActivitySignal() },
            onSpokenCue = { request -> spokenCueService.announce(request) },
            onUrgentApprovalBubble = { sanitized, matchedProfile ->
                val activeProfile = serverStore.activeProfile
                val activeOrigin = activeProfile?.origin?.serialized
                val matchesActive = matchedProfile != null &&
                    BubbleApprovalPolicy.isForActiveServer(
                        targetServerId = matchedProfile.id,
                        targetOriginSerialized = matchedProfile.origin?.serialized,
                        activeServerId = activeProfile?.id,
                        activeOriginSerialized = activeOrigin,
                    ) &&
                    sanitized.originSerialized == activeOrigin
                if (matchesActive) {
                    val approvalItem = AttentionApprovalItem(
                        approvalId = sanitized.routing.approvalId,
                        sessionId = sanitized.routing.sessionId ?: "session",
                        hostId = sanitized.routing.hostId,
                        hostLabel = matchedProfile.name,
                        agentKind = if (sanitized.routing.sessionId?.startsWith("planner") == true) {
                            NativeApprovalAgentKind.POCKET
                        } else {
                            NativeApprovalAgentKind.CODING
                        },
                        title = "Approval needed",
                        route = sanitized.hashRoute,
                    )
                    bubbleNotificationManager.postApprovalBubble(
                        item = approvalItem,
                        profile = matchedProfile,
                        autoExpand = false,
                    )
                }
            },
        )
        watchDataLayerBridge = WatchDataLayerBridge(
            context = this,
            serverStore = serverStore,
            appLockManager = appLockManager,
            sessionCookieMirror = sessionCookieMirror,
            nativePushCoordinator = nativePushCoordinator,
            captureQueueCoordinator = captureQueueCoordinator,
            widgetCoordinator = widgetCoordinator,
        ).also {
            it.syncInitialState(
                activeProfile = serverStore.activeProfile,
                isLocked = appLockManager.isLocked,
            )
        }
        lastRouteStore = LastRouteStore()
        attentionInboxStore = AttentionInboxStore(
            service = AttentionInboxClient(
                transport = OkHttpSameOriginTransport(),
                cookieHeaderProvider = { origin ->
                    sessionCookieMirror.resolveCookieHeaderFor(origin, allowCookieManagerFallback = true)
                },
            ),
            initialLocked = appLockManager.isLocked,
        )
        diffViewerStoreRegistry = DiffViewerStoreRegistry(
            service = SessionDiffApiClient(
                transport = OkHttpSameOriginTransport(),
                cookieHeaderProvider = { origin ->
                    sessionCookieMirror.resolveCookieHeaderFor(origin, allowCookieManagerFallback = true)
                },
            ),
            initialLocked = appLockManager.isLocked,
        )
        fastPathRouter = FastPathRouter(
            preferenceStore = SharedPreferencesFastPathPreferenceStore(this),
            initialLocked = appLockManager.isLocked,
            defaultEnabled = FastPathRouter.defaultFastPathEnabled(detectDeviceFormFactor(this)),
        )
        val fastPathTransport = FastPathNetworkFactory.createStreamingHttpTransport()
        val fastPathCookieProvider: (com.shifamily.pocketagent.core.Origin) -> String? = { origin ->
            sessionCookieMirror.resolveCookieHeaderFor(origin, allowCookieManagerFallback = true)
        }
        lastUsedHostStore = SharedPreferencesLastUsedHostStore(this)
        nativeHomeStore = NativeHomeStore(
            service = NativeFleetClient(
                transport = fastPathTransport,
                cookieHeaderProvider = fastPathCookieProvider,
                onDetectedServerKind = { profileId, kind ->
                    serverStore.updateProbeMetadata(id = profileId, kind = kind)
                },
            ),
            initialLocked = appLockManager.isLocked,
            lastUsedHostStore = lastUsedHostStore,
        ).also { store ->
            store.onUnauthorized = { fastPathRouter.handleUnauthorizedHandoff() }
        }
        nativeChatStore = NativeChatStore(
            service = NativeChatClient(
                transport = fastPathTransport,
                webSocketFactory = FastPathNetworkFactory.createStructuredWebSocketFactory(),
                cookieHeaderProvider = fastPathCookieProvider,
            ),
            initialLocked = appLockManager.isLocked,
            scope = appScope,
            transcriptCache = NativeTranscriptMemoryCache.shared,
        ).also { store ->
            store.onUnauthorized = { fastPathRouter.handleUnauthorizedHandoff() }
        }
        nativeTerminalStore = NativeTerminalStore(
            service = NativeTerminalClient(
                transport = fastPathTransport,
                webSocketFactory = FastPathNetworkFactory.createTerminalWebSocketFactory(),
                cookieHeaderProvider = fastPathCookieProvider,
            ),
            initialLocked = appLockManager.isLocked,
            scope = appScope,
        ).also { store ->
            store.onUnauthorized = { fastPathRouter.handleUnauthorizedHandoff() }
            store.networkOnlineProvider = { connectivityObserver.uiState.value.isOnline }
        }
        nativeBrowserStore = NativeBrowserStore(
            service = NativeBrowserClient(
                transport = fastPathTransport,
                webSocketFactory = FastPathNetworkFactory.createBrowserWebSocketFactory(),
                cookieHeaderProvider = fastPathCookieProvider,
            ),
            initialLocked = appLockManager.isLocked,
            scope = appScope,
        ).also { store ->
            store.onUnauthorized = { fastPathRouter.handleUnauthorizedHandoff() }
        }
        nativeGlobalSearchStore = NativeGlobalSearchStore(
            service = NativeGlobalSearchClient(
                transport = OkHttpHeadlessTransport(maxResponseBytes = 2 * 1024 * 1024),
                cookieHeaderProvider = fastPathCookieProvider,
            ),
            scope = appScope,
            initialLocked = appLockManager.isLocked,
        ).also { store ->
            store.onUnauthorized = { fastPathRouter.handleUnauthorizedHandoff() }
        }
        nativeNotesTreePreferences = NativeNotesTreePreferences(
            store = SharedPreferencesNativeNotesTreePreferenceStore(this),
        )
        val notesHttpTransport = OkHttpSameOriginTransport(
            client = OkHttpSameOriginTransport.defaultClient(readTimeoutSeconds = 60),
        )
        nativeNotesStore = NativeNotesBrowserStore(
            service = NativeNotesClient(
                transport = notesHttpTransport,
                cookieHeaderProvider = fastPathCookieProvider,
                sseTransport = fastPathTransport,
            ),
            offlineCache = offlineNotesCoordinator.cache,
            initialLocked = appLockManager.isLocked,
            scope = appScope,
        ).also { store ->
            store.onUnauthorized = { fastPathRouter.handleUnauthorizedHandoff() }
        }
        nativeStudyDeckStore = NativeStudyDeckStore(
            service = NativeStudyDeckClient(
                transport = notesHttpTransport,
                cookieHeaderProvider = fastPathCookieProvider,
            ),
            offlineCache = offlineNotesCoordinator.cache,
            studyQueue = offlineNotesCoordinator.studyQueue,
            initialLocked = appLockManager.isLocked,
        ).also { store ->
            store.onUnauthorized = { fastPathRouter.handleUnauthorizedHandoff() }
            store.networkOnlineProvider = { connectivityObserver.uiState.value.isOnline }
            store.onScheduleDiskSync = {
                offlineNotesCoordinator.scheduleBackgroundStudySync(replaceExisting = true)
            }
        }
        val notesBatch8DTransport = OkHttpSameOriginTransport(
            client = OkHttpSameOriginTransport.defaultClient(readTimeoutSeconds = 60),
            maxResponseBytes = 5 * 1024 * 1024,
        )
        nativeNoteEditorStore = NativeNoteEditorStore(
            service = NativeNoteEditorClient(
                transport = notesBatch8DTransport,
                cookieHeaderProvider = fastPathCookieProvider,
            ),
            initialLocked = appLockManager.isLocked,
        ).also { store ->
            store.onUnauthorized = { fastPathRouter.handleUnauthorizedHandoff() }
        }
        nativeAnnotationsStore = NativeAnnotationsStore(
            service = NativeAnnotationsClient(
                transport = notesBatch8DTransport,
                cookieHeaderProvider = fastPathCookieProvider,
            ),
            initialLocked = appLockManager.isLocked,
        ).also { store ->
            store.onUnauthorized = { fastPathRouter.handleUnauthorizedHandoff() }
        }
        val pdfHttpTransport = OkHttpSameOriginTransport(
            client = OkHttpSameOriginTransport.defaultClient(readTimeoutSeconds = 60),
            maxResponseBytes = PdfAnnotationLimits.MAX_PDF_BYTES,
        )
        pdfAnnotationService = PdfAnnotationClient(
            transport = pdfHttpTransport,
            cookieHeaderProvider = fastPathCookieProvider,
        )
        pdfAnnotationStoreRegistry = PdfAnnotationStoreRegistry(
            service = pdfAnnotationService,
            initialLocked = appLockManager.isLocked,
            defaultOnUnauthorized = { fastPathRouter.handleUnauthorizedHandoff() },
        )
        nativeImportTriageStore = NativeImportTriageStore(
            service = NativeImportTriageClient(
                transport = notesBatch8DTransport,
                cookieHeaderProvider = fastPathCookieProvider,
            ),
            initialLocked = appLockManager.isLocked,
            scope = appScope,
        ).also { store ->
            store.onUnauthorized = { fastPathRouter.handleUnauthorizedHandoff() }
        }
        nativeDocWorkspacesStore = NativeDocWorkspacesStore(
            service = NativeDocWorkspacesClient(
                transport = notesBatch8DTransport,
                cookieHeaderProvider = fastPathCookieProvider,
            ),
            initialLocked = appLockManager.isLocked,
            scope = appScope,
        ).also { store ->
            store.onUnauthorized = { fastPathRouter.handleUnauthorizedHandoff() }
        }
        val codeOpsHttpTransport = OkHttpSameOriginTransport(maxResponseBytes = 2 * 1024 * 1024)
        nativeFileBrowserStore = NativeFileBrowserStore(
            service = NativeFileBrowserClient(
                transport = codeOpsHttpTransport,
                cookieHeaderProvider = fastPathCookieProvider,
            ),
            initialLocked = appLockManager.isLocked,
        )
        val opsService = NativeOpsClient(
            transport = codeOpsHttpTransport,
            cookieHeaderProvider = fastPathCookieProvider,
        )
        nativeCiLogStore = NativeCiLogStore(
            service = opsService,
            initialLocked = appLockManager.isLocked,
        )
        nativeOpsConsoleStore = NativeOpsConsoleStore(
            service = opsService,
            initialLocked = appLockManager.isLocked,
        )
        nativeDeviceApprovalStore = NativeDeviceApprovalStore(
            service = NativeDeviceApprovalClient(
                transport = fastPathTransport,
                cookieHeaderProvider = fastPathCookieProvider,
            ),
            initialLocked = appLockManager.isLocked,
        )
        val fleetAdminSseTransport = OkHttpHeadlessTransport(
            client = MTLSClientRegistry.applyMtls(
                OkHttpClient.Builder()
                    .cookieJar(CookieJar.NO_COOKIES)
                    .followRedirects(false)
                    .followSslRedirects(false)
                    .connectTimeout(15, TimeUnit.SECONDS)
                    .readTimeout(0, TimeUnit.MILLISECONDS)
                    .writeTimeout(60, TimeUnit.SECONDS)
                    .callTimeout(10, TimeUnit.MINUTES),
            ).build(),
            maxResponseBytes = NativeFleetAdminClient.MAX_INSTALL_SSE_BYTES,
        )
        nativeFleetAdminStore = NativeFleetAdminStore(
            service = NativeFleetAdminClient(
                transport = fastPathTransport,
                sseTransport = fleetAdminSseTransport,
                cookieHeaderProvider = fastPathCookieProvider,
            ),
            initialLocked = appLockManager.isLocked,
            scope = appScope,
        )
        val launcherClient = NativeSessionLauncherClient(
            transport = fastPathTransport,
            cookieHeaderProvider = fastPathCookieProvider,
        )
        nativeSessionLauncherService = launcherClient
        nativeSessionLauncherStore = NativeSessionLauncherStore(
            service = launcherClient,
            initialLocked = appLockManager.isLocked,
        ).also { store ->
            store.onUnauthorized = { fastPathRouter.handleUnauthorizedHandoff() }
        }
        workspaceInspectorRegistry = WorkspaceInspectorStoreRegistry(
            preferences = SharedPreferencesWorkspaceSplitPreferenceStore(this),
            fileBrowserStoreFactory = { initialLocked ->
                NativeFileBrowserStore(
                    service = NativeFileBrowserClient(
                        transport = codeOpsHttpTransport,
                        cookieHeaderProvider = fastPathCookieProvider,
                    ),
                    initialLocked = initialLocked,
                )
            },
            pairedTerminalStoreFactory = { initialLocked ->
                NativeTerminalStore(
                    service = NativeTerminalClient(
                        transport = fastPathTransport,
                        webSocketFactory = FastPathNetworkFactory.createTerminalWebSocketFactory(),
                        cookieHeaderProvider = fastPathCookieProvider,
                    ),
                    initialLocked = initialLocked,
                    scope = appScope,
                ).also { store ->
                    store.onUnauthorized = { fastPathRouter.handleUnauthorizedHandoff() }
                    store.networkOnlineProvider = { connectivityObserver.uiState.value.isOnline }
                }
            },
            initialLocked = appLockManager.isLocked,
        )
        sessionTabStoreRegistry = SessionTabStoreRegistry(
            chatStoreFactory = { initialLocked, sharedQueueStore ->
                NativeChatStore(
                    service = NativeChatClient(
                        transport = fastPathTransport,
                        webSocketFactory = FastPathNetworkFactory.createStructuredWebSocketFactory(),
                        cookieHeaderProvider = fastPathCookieProvider,
                    ),
                    initialLocked = initialLocked,
                    promptQueueStore = sharedQueueStore,
                    scope = appScope,
                    transcriptCache = NativeTranscriptMemoryCache.shared,
                ).also { store ->
                    store.onUnauthorized = { fastPathRouter.handleUnauthorizedHandoff() }
                }
            },
            terminalStoreFactory = { initialLocked ->
                NativeTerminalStore(
                    service = NativeTerminalClient(
                        transport = fastPathTransport,
                        webSocketFactory = FastPathNetworkFactory.createTerminalWebSocketFactory(),
                        cookieHeaderProvider = fastPathCookieProvider,
                    ),
                    initialLocked = initialLocked,
                    scope = appScope,
                ).also { store ->
                    store.onUnauthorized = { fastPathRouter.handleUnauthorizedHandoff() }
                    store.networkOnlineProvider = { connectivityObserver.uiState.value.isOnline }
                }
            },
            notesStoreFactory = { initialLocked ->
                NativeNotesBrowserStore(
                    service = NativeNotesClient(
                        transport = notesHttpTransport,
                        cookieHeaderProvider = fastPathCookieProvider,
                        sseTransport = fastPathTransport,
                    ),
                    offlineCache = offlineNotesCoordinator.cache,
                    initialLocked = initialLocked,
                    scope = appScope,
                ).also { store ->
                    store.onUnauthorized = { fastPathRouter.handleUnauthorizedHandoff() }
                }
            },
            annotationsStoreFactory = { initialLocked ->
                NativeAnnotationsStore(
                    service = NativeAnnotationsClient(
                        transport = notesBatch8DTransport,
                        cookieHeaderProvider = fastPathCookieProvider,
                    ),
                    initialLocked = initialLocked,
                ).also { store ->
                    store.onUnauthorized = { fastPathRouter.handleUnauthorizedHandoff() }
                }
            },
            docWorkspacesStoreFactory = { initialLocked ->
                NativeDocWorkspacesStore(
                    service = NativeDocWorkspacesClient(
                        transport = notesBatch8DTransport,
                        cookieHeaderProvider = fastPathCookieProvider,
                    ),
                    initialLocked = initialLocked,
                    scope = appScope,
                ).also { store ->
                    store.onUnauthorized = { fastPathRouter.handleUnauthorizedHandoff() }
                }
            },
            initialLocked = appLockManager.isLocked,
            scope = appScope,
        )
        nativeWorktreeManagerStore = NativeWorktreeManagerStore(
            service = NativeWorktreeClient(
                transport = fastPathTransport,
                cookieHeaderProvider = fastPathCookieProvider,
            ),
            launcherService = launcherClient,
            initialLocked = appLockManager.isLocked,
        ).also { store ->
            store.onUnauthorized = { fastPathRouter.handleUnauthorizedHandoff() }
        }
        nativeMissionControlStore = NativeMissionControlStore(
            service = NativeMissionControlClient(
                transport = fastPathTransport,
                cookieHeaderProvider = fastPathCookieProvider,
            ),
            initialLocked = appLockManager.isLocked,
        ).also { store ->
            store.onUnauthorized = { fastPathRouter.handleUnauthorizedHandoff() }
        }
        nativeUsageStore = NativeUsageStore(
            service = NativeUsageClient(
                transport = fastPathTransport,
                cookieHeaderProvider = fastPathCookieProvider,
            ),
            initialLocked = appLockManager.isLocked,
        ).also { store ->
            store.onUnauthorized = { fastPathRouter.handleUnauthorizedHandoff() }
        }
        onDeviceSummaryManager = OnDeviceSummaryManager(
            context = this,
            initialLocked = appLockManager.isLocked,
            scope = appScope,
        )
        AppShortcutsManager.syncShortcuts(this)

        // Sweep stale orphaned voice memo staging files, camera temp files, and Quick Look
        // preview dirs left behind if the process was killed unexpectedly.
        appScope.launch(Dispatchers.IO) {
            VoiceMemoStagingStore(
                stagingDirectory = File(noBackupFilesDir, "capture-queue/${VoiceMemoLimits.STAGING_SUBDIRECTORY_NAME}"),
            ).pruneStaleFiles()
            quickLookTempStaging.pruneStaleDirectories()
            File(cacheDir, "quick-capture-camera").deleteRecursively()
            File(cacheDir, "fastpath-camera").deleteRecursively()
        }

        // Collector A (full UI lock): abandon AudioFocus, wipe transient Quick Look / Quick Capture
        // camera temp files, release FLAG_KEEP_SCREEN_ON, and gate in-app UI/search state ONLY on
        // full lock (so timely in-app camera/scanner/SAF/file-chooser round-trips keep their staging
        // intact, while lease expiry fires full lock and runs every wipe cleanly).
        appScope.launch {
            appLockManager.uiState
                .distinctUntilChanged { a, b -> a.isEnabled == b.isEnabled && a.isLocked == b.isLocked }
                .collect { state ->
                    if (state.isLocked) {
                        audioFocusManager.releaseAll(
                            preserveMeetingRecorder = meetingRecorderCoordinator.hasActiveRecording,
                        )
                        liveUpdateNotificationManager.clearAll()
                        desktopWindowRegistry.redactAllForAppLock()
                        appScope.launch(Dispatchers.IO) {
                            quickLookTempStaging.cleanupAll()
                            File(cacheDir, "quick-capture-camera").deleteRecursively()
                        }
                    }
                    meetingRecorderCoordinator.onAppLockChanged(state.isLocked)
                    entityCoordinator.onAppLockChanged(state.isLocked)
                    bubbleNotificationManager.onAppLockChanged(
                        isAppLockEnabled = state.isEnabled,
                        isLocked = state.isLocked,
                    )
                    keepAwakeManager.setLocked(state.isLocked)
                    pipStatusCoordinator.setAppLockState(
                        isEnabled = state.isEnabled,
                        isLocked = state.isLocked,
                    )
                    appSearchIndexManager.setLocked(state.isLocked, serverStore.profiles)
                    commandPaletteStore.setLocked(state.isLocked)
                    attentionInboxStore.setLocked(state.isLocked)
                    diffViewerStoreRegistry.setLocked(state.isLocked)
                    fastPathRouter.setLocked(state.isLocked)
                    nativeHomeStore.setLocked(state.isLocked)
                    nativeChatStore.setLocked(state.isLocked)
                    nativeTerminalStore.setLocked(state.isLocked)
                    nativeBrowserStore.setLocked(state.isLocked)
                    nativeGlobalSearchStore.setLocked(state.isLocked)
                    nativeNotesStore.setLocked(state.isLocked)
                    nativeStudyDeckStore.setLocked(state.isLocked)
                    pdfAnnotationStoreRegistry.setLocked(state.isLocked)
                    nativeFileBrowserStore.setLocked(state.isLocked)
                    nativeCiLogStore.setLocked(state.isLocked)
                    nativeOpsConsoleStore.setLocked(state.isLocked)
                    nativeDeviceApprovalStore.setLocked(state.isLocked)
                    nativeFleetAdminStore.setLocked(state.isLocked)
                    nativeSessionLauncherStore.setLocked(state.isLocked)
                    nativeMissionControlStore.setLocked(state.isLocked)
                    nativeUsageStore.setLocked(state.isLocked)
                    workspaceInspectorRegistry.setLocked(state.isLocked)
                    sessionTabStoreRegistry.setLocked(state.isLocked)
                    nativeWorktreeManagerStore.setLocked(state.isLocked)
                    if (state.isLocked) {
                        ChatSandboxedRichRenderer.wipeAll()
                        tabletChatScrollMemory.clearAll()
                    }
                    onDeviceSummaryManager.setLocked(state.isLocked)
                    if (state.isLocked) {
                        appScope.launch(Dispatchers.IO) {
                            File(cacheDir, "fastpath-camera").deleteRecursively()
                        }
                    }
                }
        }

        // Collector B (effective lock): reacts immediately to both explicit lock/unlock AND
        // expected-external-activity lease background-consume / timely return consume / expiry
        // so SSE live connection, OfflineNotesCoordinator, Glance widgets/tiles, Watch bridge,
        // spoken cues, and Live Updates fail closed while backgrounded AND restore cleanly on return.
        bindEffectiveLockObservers(
            scope = appScope,
            lockManager = appLockManager,
            activeProfileProvider = { serverStore.activeProfile },
            liveUpdateManager = liveUpdateNotificationManager,
            spokenCues = spokenCueService,
            pushCoordinator = nativePushCoordinator,
            widgets = widgetCoordinator,
            offlineNotes = offlineNotesCoordinator,
            watchBridge = watchDataLayerBridge,
            bubbleManager = bubbleNotificationManager,
            entityCoordinator = entityCoordinator,
            diffViewerStoreRegistry = diffViewerStoreRegistry,
            fastPathRouter = fastPathRouter,
            nativeHomeStore = nativeHomeStore,
            nativeChatStore = nativeChatStore,
            nativeTerminalStore = nativeTerminalStore,
            nativeBrowserStore = nativeBrowserStore,
            nativeGlobalSearchStore = nativeGlobalSearchStore,
            nativeNotesStore = nativeNotesStore,
            nativeStudyDeckStore = nativeStudyDeckStore,
            nativeNoteEditorStore = nativeNoteEditorStore,
            nativeAnnotationsStore = nativeAnnotationsStore,
            pdfAnnotationStoreRegistry = pdfAnnotationStoreRegistry,
            nativeImportTriageStore = nativeImportTriageStore,
            nativeDocWorkspacesStore = nativeDocWorkspacesStore,
            nativeFileBrowserStore = nativeFileBrowserStore,
            nativeCiLogStore = nativeCiLogStore,
            nativeOpsConsoleStore = nativeOpsConsoleStore,
            nativeDeviceApprovalStore = nativeDeviceApprovalStore,
            nativeFleetAdminStore = nativeFleetAdminStore,
            nativeSessionLauncherStore = nativeSessionLauncherStore,
            nativeMissionControlStore = nativeMissionControlStore,
            nativeUsageStore = nativeUsageStore,
            workspaceInspectorRegistry = workspaceInspectorRegistry,
            sessionTabStoreRegistry = sessionTabStoreRegistry,
            nativeWorktreeManagerStore = nativeWorktreeManagerStore,
            tabletChatScrollMemory = tabletChatScrollMemory,
            onDeviceSummaryManager = onDeviceSummaryManager,
        )

        appScope.launch {
            var seenInitialWidgetSnapshot = false
            widgetCoordinator.effectiveSnapshotState.collect { snapshot ->
                pipStatusCoordinator.applyWidgetSummarySnapshot(snapshot)
                // Skip the unhydrated cold-start fallback emission (when widget-summary.json
                // has never been written) so it cannot clobber Watch cold-start refresh with
                // a phantom UNAUTHENTICATED wipe; WatchDataLayerBridge.syncInitialState handles startup.
                if (seenInitialWidgetSnapshot) {
                    watchDataLayerBridge.handleSummarySnapshotUpdated(
                        snapshot = snapshot,
                        profile = serverStore.activeProfile,
                        isLocked = appLockManager.isLocked,
                    )
                } else {
                    seenInitialWidgetSnapshot = true
                }
            }
        }

        appScope.launch {
            var previousActiveId = serverStore.activeProfileId
            var previousActiveUrl = serverStore.activeProfile?.urlString
            var previousProfileIds = serverStore.profiles.map { it.id }.toSet()
            serverStore.state.collect { snapshot ->
                val currentProfileIds = snapshot.profiles.map { it.id }.toSet()
                val currentActiveUrl = snapshot.profiles.firstOrNull { it.id == snapshot.activeProfileId }?.urlString
                val switched = snapshot.activeProfileId != previousActiveId
                val deletedIds = previousProfileIds.filter { it !in currentProfileIds }
                val deleted = deletedIds.isNotEmpty()
                val activeUrlChanged = !switched &&
                    snapshot.activeProfileId != null &&
                    previousActiveUrl != null &&
                    currentActiveUrl != previousActiveUrl
                if (switched || deleted || activeUrlChanged) {
                    ChatImageCache.wipeAll()
                    ChatSandboxedRichRenderer.wipeAll()
                    NativePromptAutocompleteSharedCache.shared.clearAll()
                    NativeTranscriptMemoryCache.shared.removeAll()
                    appLockManager.clearExpectedExternalActivityLease()
                    val activeProfileIdAfterChange = snapshot.activeProfileId
                    if (activeUrlChanged && activeProfileIdAfterChange != null) {
                        lastUsedHostStore.clearHostId(activeProfileIdAfterChange)
                    }
                    if (switched || activeUrlChanged) {
                        entityCoordinator.onServerSwitched()
                        diffViewerStoreRegistry.handleServerSwitched()
                        fastPathRouter.handleServerSwitched()
                        nativeHomeStore.handleServerSwitched()
                        nativeChatStore.handleServerSwitched()
                        nativeTerminalStore.handleServerSwitched()
                        nativeBrowserStore.handleServerSwitched()
                        nativeGlobalSearchStore.handleServerSwitched()
                        nativeNotesStore.handleServerSwitched()
                        nativeStudyDeckStore.handleServerSwitched()
                        nativeNoteEditorStore.handleServerSwitched()
                        nativeAnnotationsStore.handleServerSwitched()
                        pdfAnnotationStoreRegistry.handleServerSwitched()
                        nativeImportTriageStore.handleServerSwitched()
                        nativeDocWorkspacesStore.handleServerSwitched()
                        appScope.launch(Dispatchers.IO) { quickLookTempStaging.cleanupAll() }
                        nativeFileBrowserStore.handleServerSwitched()
                        nativeCiLogStore.handleServerSwitched()
                        nativeOpsConsoleStore.handleServerSwitched()
                        nativeDeviceApprovalStore.handleServerSwitched()
                        nativeFleetAdminStore.handleServerSwitched()
                        nativeSessionLauncherStore.handleServerSwitched()
                        nativeMissionControlStore.handleServerSwitched()
                        nativeUsageStore.handleServerSwitched()
                        workspaceInspectorRegistry.handleServerSwitched()
                        sessionTabStoreRegistry.wipeAllForSecurityBoundary(
                            if (activeUrlChanged) {
                                SessionTabSecurityBoundaryReason.ACTIVE_SERVER_URL_EDIT
                            } else {
                                SessionTabSecurityBoundaryReason.SERVER_SWITCH
                            },
                        )
                        nativeWorktreeManagerStore.handleServerSwitched()
                        tabletChatScrollMemory.clearAll()
                        onDeviceSummaryManager.clearAll()
                    }
                    if (deleted) {
                        for (deletedId in deletedIds) {
                            lastUsedHostStore.clearHostId(deletedId)
                        }
                        if (snapshot.profiles.isEmpty()) {
                            lastUsedHostStore.clearAll()
                        }
                        diffViewerStoreRegistry.handleServerDeleted()
                        fastPathRouter.handleServerDeleted(remainingEmpty = snapshot.profiles.isEmpty())
                        nativeHomeStore.handleServerDeleted(
                            serverId = deletedIds.firstOrNull { it == previousActiveId } ?: deletedIds.first(),
                        )
                        nativeChatStore.handleServerDeleted()
                        nativeTerminalStore.handleServerDeleted()
                        nativeBrowserStore.handleServerDeleted()
                        nativeGlobalSearchStore.handleServerDeleted()
                        nativeNotesStore.handleServerDeleted()
                        nativeStudyDeckStore.handleServerDeleted()
                        nativeNoteEditorStore.handleServerDeleted()
                        nativeAnnotationsStore.handleServerDeleted()
                        pdfAnnotationStoreRegistry.handleServerDeleted()
                        nativeImportTriageStore.handleServerDeleted()
                        nativeDocWorkspacesStore.handleServerDeleted()
                        appScope.launch(Dispatchers.IO) { quickLookTempStaging.cleanupAll() }
                        nativeFileBrowserStore.handleServerDeleted()
                        nativeCiLogStore.handleServerDeleted()
                        nativeOpsConsoleStore.handleServerDeleted()
                        nativeDeviceApprovalStore.handleServerDeleted()
                        nativeFleetAdminStore.handleServerDeleted()
                        nativeSessionLauncherStore.handleServerDeleted()
                        nativeMissionControlStore.handleServerDeleted()
                        nativeUsageStore.handleServerDeleted()
                        workspaceInspectorRegistry.handleServerDeleted()
                        sessionTabStoreRegistry.wipeAllForSecurityBoundary(
                            SessionTabSecurityBoundaryReason.SERVER_DELETE,
                        )
                        nativeWorktreeManagerStore.handleServerDeleted()
                        tabletChatScrollMemory.clearAll()
                        onDeviceSummaryManager.clearAll()
                    }
                }
                previousActiveId = snapshot.activeProfileId
                previousActiveUrl = currentActiveUrl
                previousProfileIds = currentProfileIds
                appSearchIndexManager.syncServerProfiles(snapshot.profiles)
            }
        }

        ProcessLifecycleOwner.get().lifecycle.addObserver(
            object : DefaultLifecycleObserver {
                override fun onStop(owner: LifecycleOwner) {
                    keepAwakeManager.setBackgrounded(true)
                    nativeNotesStore.stopVaultEvents()
                    sessionTabStoreRegistry.stopAllVaultEvents()
                    appLockManager.onAppBackgrounded()
                }

                override fun onStart(owner: LifecycleOwner) {
                    keepAwakeManager.setBackgrounded(false)
                    appLockManager.onAppForegrounded()
                    captureQueueCoordinator.onAppForeground()
                    offlineNotesCoordinator.onAppForeground(isLocked = appLockManager.isLocked)
                    entityCoordinator.refreshForActiveProfile()
                    if (!appLockManager.isLocked) {
                        appScope.launch {
                            widgetCoordinator.refreshNow(force = false)
                        }
                    }
                }
            },
        )
    }

    override fun onTrimMemory(level: Int) {
        super.onTrimMemory(level)
        ChatImageCache.wipeAll()
        ChatSandboxedRichRenderer.wipeAll()
        NativePromptAutocompleteSharedCache.shared.clearAll()
        NativeTranscriptMemoryCache.shared.removeAll()
        nativeChatStore.handleMemoryWarning()
        sessionTabStoreRegistry.handleMemoryWarning()
        tabletChatScrollMemory.clearAll()
    }

    /**
     * Immediately wipes every process-scoped native store, on-device summary buffer, and
     * Fast-Path router auth state on logout. Shared across [BreakoutActivity], `InAppWebSheet`,
     * and (via [Companion.wipeAllNativeStoresOnLogout]) `RootShellScreen` so no window can
     * leave prompt drafts, queues, summaries, or native caches behind.
     */
    fun wipeAllNativeStoresOnLogout(loggedOutServerId: String? = null) {
        Companion.wipeAllNativeStoresOnLogout(
            attentionInboxStore = attentionInboxStore,
            diffViewerStoreRegistry = diffViewerStoreRegistry,
            fastPathRouter = fastPathRouter,
            nativeHomeStore = nativeHomeStore,
            nativeChatStore = nativeChatStore,
            nativeTerminalStore = nativeTerminalStore,
            nativeBrowserStore = nativeBrowserStore,
            nativeGlobalSearchStore = nativeGlobalSearchStore,
            nativeNotesStore = nativeNotesStore,
            nativeNotesTreePreferences = nativeNotesTreePreferences,
            loggedOutServerId = loggedOutServerId,
            nativeStudyDeckStore = nativeStudyDeckStore,
            nativeNoteEditorStore = nativeNoteEditorStore,
            nativeAnnotationsStore = nativeAnnotationsStore,
            pdfAnnotationStoreRegistry = pdfAnnotationStoreRegistry,
            nativeImportTriageStore = nativeImportTriageStore,
            nativeDocWorkspacesStore = nativeDocWorkspacesStore,
            nativeFileBrowserStore = nativeFileBrowserStore,
            nativeCiLogStore = nativeCiLogStore,
            nativeOpsConsoleStore = nativeOpsConsoleStore,
            nativeDeviceApprovalStore = nativeDeviceApprovalStore,
            nativeFleetAdminStore = nativeFleetAdminStore,
            nativeSessionLauncherStore = nativeSessionLauncherStore,
            nativeMissionControlStore = nativeMissionControlStore,
            nativeUsageStore = nativeUsageStore,
            workspaceInspectorRegistry = workspaceInspectorRegistry,
            sessionTabStoreRegistry = sessionTabStoreRegistry,
            nativeWorktreeManagerStore = nativeWorktreeManagerStore,
            tabletChatScrollMemory = tabletChatScrollMemory,
            onDeviceSummaryManager = onDeviceSummaryManager,
        )
        appScope.launch(Dispatchers.IO) { quickLookTempStaging.cleanupAll() }
    }

    companion object {
        /**
         * Single shared logout-wipe helper invoked by both the main window (`RootShellScreen`)
         * and secondary/breakout windows (via [PocketAgentApplication.wipeAllNativeStoresOnLogout]).
         *
         * All parameters are required so adding a new native store fails compilation until both
         * call sites wire it.
         */
        internal fun wipeAllNativeStoresOnLogout(
            attentionInboxStore: AttentionInboxStore,
            diffViewerStoreRegistry: DiffViewerStoreRegistry,
            fastPathRouter: FastPathRouter,
            nativeHomeStore: NativeHomeStore,
            nativeChatStore: NativeChatStore,
            nativeTerminalStore: NativeTerminalStore,
            nativeBrowserStore: NativeBrowserStore,
            nativeGlobalSearchStore: NativeGlobalSearchStore,
            nativeNotesStore: NativeNotesBrowserStore,
            nativeNotesTreePreferences: NativeNotesTreePreferences,
            loggedOutServerId: String? = null,
            nativeStudyDeckStore: NativeStudyDeckStore,
            nativeNoteEditorStore: NativeNoteEditorStore,
            nativeAnnotationsStore: NativeAnnotationsStore,
            pdfAnnotationStoreRegistry: PdfAnnotationStoreRegistry,
            nativeImportTriageStore: NativeImportTriageStore,
            nativeDocWorkspacesStore: NativeDocWorkspacesStore,
            nativeFileBrowserStore: NativeFileBrowserStore,
            nativeCiLogStore: NativeCiLogStore,
            nativeOpsConsoleStore: NativeOpsConsoleStore,
            nativeDeviceApprovalStore: NativeDeviceApprovalStore,
            nativeFleetAdminStore: NativeFleetAdminStore,
            nativeSessionLauncherStore: NativeSessionLauncherStore,
            nativeMissionControlStore: NativeMissionControlStore,
            nativeUsageStore: NativeUsageStore,
            workspaceInspectorRegistry: WorkspaceInspectorStoreRegistry,
            sessionTabStoreRegistry: SessionTabStoreRegistry? = null,
            nativeWorktreeManagerStore: NativeWorktreeManagerStore,
            tabletChatScrollMemory: TabletChatScrollMemory? = null,
            onDeviceSummaryManager: OnDeviceSummaryManager?,
        ) {
            attentionInboxStore.setAuthenticated(false)
            ChatImageCache.wipeAll()
            ChatSandboxedRichRenderer.wipeAll()
            NativePromptAutocompleteSharedCache.shared.clearAll()
            NativeTranscriptMemoryCache.shared.removeAll()
            tabletChatScrollMemory?.clearAll()
            diffViewerStoreRegistry.handleLogout()
            fastPathRouter.handleAuthenticatedChanged(false)
            nativeHomeStore.setAuthenticated(false, serverId = loggedOutServerId)
            if (loggedOutServerId.isNullOrBlank()) {
                nativeHomeStore.clearAllPersistedHosts()
            }
            nativeChatStore.setAuthenticated(false)
            nativeTerminalStore.setAuthenticated(false)
            nativeBrowserStore.setAuthenticated(false)
            nativeGlobalSearchStore.setAuthenticated(false)
            nativeNotesStore.setAuthenticated(false)
            if (loggedOutServerId.isNullOrBlank()) {
                nativeNotesTreePreferences.wipeAll()
            } else {
                nativeNotesTreePreferences.wipeServer(loggedOutServerId)
            }
            nativeStudyDeckStore.setAuthenticated(false)
            nativeNoteEditorStore.setAuthenticated(false)
            nativeAnnotationsStore.setAuthenticated(false)
            pdfAnnotationStoreRegistry.setAuthenticated(false)
            nativeImportTriageStore.setAuthenticated(false)
            nativeDocWorkspacesStore.setAuthenticated(false)
            nativeFileBrowserStore.setAuthenticated(false)
            nativeCiLogStore.setAuthenticated(false)
            nativeOpsConsoleStore.setAuthenticated(false)
            nativeDeviceApprovalStore.setAuthenticated(false)
            nativeFleetAdminStore.setAuthenticated(false)
            nativeSessionLauncherStore.setAuthenticated(false)
            nativeMissionControlStore.setAuthenticated(false)
            nativeUsageStore.setAuthenticated(false)
            workspaceInspectorRegistry.handleLogout()
            sessionTabStoreRegistry?.wipeAllForSecurityBoundary(SessionTabSecurityBoundaryReason.LOGOUT)
            nativeWorktreeManagerStore.setAuthenticated(false)
            onDeviceSummaryManager?.clearAll()
        }

        /**
         * Connects [AppLockManager.effectiveLockState] to every component that caches lock state
         * or owns background/external surfaces. Invoked from [PocketAgentApplication.onCreate]
         * and reused directly by instrumented tests.
         */
        internal fun bindEffectiveLockObservers(
            scope: CoroutineScope,
            lockManager: AppLockManager,
            activeProfileProvider: () -> com.shifamily.pocketagent.core.ServerProfile?,
            liveUpdateManager: LiveUpdateNotificationManager? = null,
            spokenCues: SpokenCueService? = null,
            pushCoordinator: NativePushCoordinator? = null,
            widgets: PocketAgentWidgetCoordinator? = null,
            offlineNotes: OfflineNotesCoordinator? = null,
            watchBridge: WatchDataLayerBridge? = null,
            bubbleManager: BubbleNotificationManager? = null,
            entityCoordinator: PocketAgentEntityCoordinator? = null,
            diffViewerStoreRegistry: DiffViewerStoreRegistry? = null,
            fastPathRouter: FastPathRouter? = null,
            nativeHomeStore: NativeHomeStore? = null,
            nativeChatStore: NativeChatStore? = null,
            nativeTerminalStore: NativeTerminalStore? = null,
            nativeBrowserStore: NativeBrowserStore? = null,
            nativeGlobalSearchStore: NativeGlobalSearchStore? = null,
            nativeNotesStore: NativeNotesBrowserStore? = null,
            nativeStudyDeckStore: NativeStudyDeckStore? = null,
            nativeNoteEditorStore: NativeNoteEditorStore? = null,
            nativeAnnotationsStore: NativeAnnotationsStore? = null,
            pdfAnnotationStoreRegistry: PdfAnnotationStoreRegistry? = null,
            nativeImportTriageStore: NativeImportTriageStore? = null,
            nativeDocWorkspacesStore: NativeDocWorkspacesStore? = null,
            nativeFileBrowserStore: NativeFileBrowserStore? = null,
            nativeCiLogStore: NativeCiLogStore? = null,
            nativeOpsConsoleStore: NativeOpsConsoleStore? = null,
            nativeDeviceApprovalStore: NativeDeviceApprovalStore? = null,
            nativeFleetAdminStore: NativeFleetAdminStore? = null,
            nativeSessionLauncherStore: NativeSessionLauncherStore? = null,
            nativeMissionControlStore: NativeMissionControlStore? = null,
            nativeUsageStore: NativeUsageStore? = null,
            workspaceInspectorRegistry: WorkspaceInspectorStoreRegistry? = null,
            sessionTabStoreRegistry: SessionTabStoreRegistry? = null,
            nativeWorktreeManagerStore: NativeWorktreeManagerStore? = null,
            tabletChatScrollMemory: TabletChatScrollMemory? = null,
            onDeviceSummaryManager: OnDeviceSummaryManager? = null,
        ): Job = scope.launch {
            lockManager.effectiveLockState.collect { effectivelyLocked ->
                if (effectivelyLocked) {
                    ChatImageCache.wipeAll()
                    ChatSandboxedRichRenderer.wipeAll()
                    NativePromptAutocompleteSharedCache.shared.clearAll()
                    NativeTranscriptMemoryCache.shared.removeAll()
                    tabletChatScrollMemory?.clearAll()
                    liveUpdateManager?.clearAll()
                    diffViewerStoreRegistry?.setLocked(true)
                    fastPathRouter?.setLocked(true)
                    nativeHomeStore?.setLocked(true)
                    nativeChatStore?.setLocked(true)
                    nativeTerminalStore?.setLocked(true)
                    nativeBrowserStore?.setLocked(true)
                    nativeGlobalSearchStore?.setLocked(true)
                    nativeNotesStore?.setLocked(true)
                    nativeStudyDeckStore?.setLocked(true)
                    nativeNoteEditorStore?.setLocked(true)
                    nativeAnnotationsStore?.setLocked(true)
                    pdfAnnotationStoreRegistry?.setLocked(true)
                    nativeImportTriageStore?.setLocked(true)
                    nativeDocWorkspacesStore?.setLocked(true)
                    nativeFileBrowserStore?.setLocked(true)
                    nativeCiLogStore?.setLocked(true)
                    nativeOpsConsoleStore?.setLocked(true)
                    nativeDeviceApprovalStore?.setLocked(true)
                    nativeFleetAdminStore?.setLocked(true)
                    nativeSessionLauncherStore?.setLocked(true)
                    nativeMissionControlStore?.setLocked(true)
                    nativeUsageStore?.setLocked(true)
                    workspaceInspectorRegistry?.setLocked(true)
                    sessionTabStoreRegistry?.wipeAllForSecurityBoundary(SessionTabSecurityBoundaryReason.APP_LOCK)
                    nativeWorktreeManagerStore?.setLocked(true)
                    onDeviceSummaryManager?.setLocked(true)
                } else {
                    diffViewerStoreRegistry?.setLocked(false)
                    fastPathRouter?.setLocked(false)
                    nativeHomeStore?.setLocked(false)
                    nativeChatStore?.setLocked(false)
                    nativeTerminalStore?.setLocked(false)
                    nativeBrowserStore?.setLocked(false)
                    nativeGlobalSearchStore?.setLocked(false)
                    nativeNotesStore?.setLocked(false)
                    nativeStudyDeckStore?.setLocked(false)
                    nativeNoteEditorStore?.setLocked(false)
                    nativeAnnotationsStore?.setLocked(false)
                    pdfAnnotationStoreRegistry?.setLocked(false)
                    nativeImportTriageStore?.setLocked(false)
                    nativeDocWorkspacesStore?.setLocked(false)
                    nativeFileBrowserStore?.setLocked(false)
                    nativeCiLogStore?.setLocked(false)
                    nativeOpsConsoleStore?.setLocked(false)
                    nativeDeviceApprovalStore?.setLocked(false)
                    nativeFleetAdminStore?.setLocked(false)
                    nativeSessionLauncherStore?.setLocked(false)
                    nativeMissionControlStore?.setLocked(false)
                    nativeUsageStore?.setLocked(false)
                    workspaceInspectorRegistry?.setLocked(false)
                    sessionTabStoreRegistry?.setLocked(false)
                    nativeWorktreeManagerStore?.setLocked(false)
                    onDeviceSummaryManager?.setLocked(false)
                }
                entityCoordinator?.onAppLockChanged(effectivelyLocked)
                bubbleManager?.onAppLockChanged(
                    isAppLockEnabled = lockManager.isEnabled,
                    isLocked = effectivelyLocked,
                )
                spokenCues?.setLocked(effectivelyLocked)
                pushCoordinator?.onAppLockChanged(effectivelyLocked)
                widgets?.onAppLockChanged(effectivelyLocked)
                val activeProfile = activeProfileProvider()
                offlineNotes?.setLocked(effectivelyLocked, activeProfile)
                watchBridge?.handleAppLockChanged(effectivelyLocked, activeProfile)
            }
        }
    }
}
