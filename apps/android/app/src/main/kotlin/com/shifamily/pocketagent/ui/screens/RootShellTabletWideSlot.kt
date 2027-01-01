package com.shifamily.pocketagent.ui.screens

import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.fragment.app.FragmentActivity
import com.shifamily.pocketagent.ai.OnDeviceSummaryUiState
import com.shifamily.pocketagent.core.AppLockPolicy
import com.shifamily.pocketagent.core.AttentionInboxSection
import com.shifamily.pocketagent.core.DeepLinkRouter
import com.shifamily.pocketagent.core.DeviceLayoutProfile
import com.shifamily.pocketagent.core.DiffViewerOpenRequest
import com.shifamily.pocketagent.core.FastPathRouterState
import com.shifamily.pocketagent.core.FastPathTargetSelection
import com.shifamily.pocketagent.core.FileBrowserOpenRequest
import com.shifamily.pocketagent.core.HostColorTag
import com.shifamily.pocketagent.core.ImportTriageOpenRequest
import com.shifamily.pocketagent.core.LiveTextScanRequest
import com.shifamily.pocketagent.core.NativeFleetAdminTab
import com.shifamily.pocketagent.core.NativeHapticStyle
import com.shifamily.pocketagent.core.NativeOpsConsoleTab
import com.shifamily.pocketagent.core.OnDeviceSummaryKind
import com.shifamily.pocketagent.core.OriginGuard
import com.shifamily.pocketagent.core.RouteHandoffQRResult
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.core.WebViewHandoffReason
import com.shifamily.pocketagent.core.WindowLaunchRequest
import com.shifamily.pocketagent.core.WindowTitlePayload
import com.shifamily.pocketagent.core.WorktreeManagerOpenRequest
import com.shifamily.pocketagent.meeting.MeetingRecorderUiState
import com.shifamily.pocketagent.multiwindow.MultiWindowLauncher
import com.shifamily.pocketagent.offline.OfflineNotesUiState
import com.shifamily.pocketagent.scanner.LiveTextScannerCapabilityHelper
import com.shifamily.pocketagent.ui.tablet.TabletWideShellCallbacks
import com.shifamily.pocketagent.ui.tablet.TabletWideShellScreen
import com.shifamily.pocketagent.ui.tablet.TabletWideShellStores
import com.shifamily.pocketagent.webview.PocketWebViewController
import java.util.UUID

/**
 * Isolated slot hosting [TabletWideShellScreen] inside `RootShellMainWorkspaceStage` (`PA-452`).
 * Extracted into its own file so `RootShellViewport` and `RootShellCodeOpsOverlays` stay compact
 * and ART release DEX bytecode verification stays cleanly under method/register thresholds.
 */
@Composable
internal fun RootShellTabletWideSlot(
    activity: FragmentActivity,
    windowInstanceId: String,
    services: RootShellOverlayServices,
    activeProfile: ServerProfile,
    fastPathState: FastPathRouterState,
    layoutProfile: DeviceLayoutProfile,
    isDesktopOrFreeform: Boolean,
    controller: PocketWebViewController,
    offlineNotesState: OfflineNotesUiState,
    meetingRecorderState: MeetingRecorderUiState,
    onDeviceSummaryState: OnDeviceSummaryUiState,
    webWindowTitle: WindowTitlePayload,
    currentWebUrl: String?,
    isKeepAwakeActive: Boolean,
    canEnableKeepAwake: Boolean,
    isOnline: Boolean,
    isLocked: Boolean,
    hasModalOverlay: Boolean,
    isLockedLiveProvider: () -> Boolean,
    originGuardProvider: () -> OriginGuard?,
    onDockedLeadingInsetChanged: (Int) -> Unit,
    onDockedTrailingInsetChanged: (Int) -> Unit,
    onReloadWebView: () -> Unit,
    onOpenServerSwitcher: () -> Unit,
    onOpenInbox: (AttentionInboxSection?) -> Unit,
    onOpenCommandPalette: () -> Unit,
    onOpenQuickCapture: (String?) -> Unit,
    onOpenOfflineReader: () -> Unit,
    onOpenFleetAdmin: (NativeFleetAdminTab, String?) -> Unit,
    onOpenWebRoute: (hashRoute: String, profile: ServerProfile) -> Unit,
    onOpenDiffViewer: (DiffViewerOpenRequest) -> Unit,
    onOpenFileBrowser: (FileBrowserOpenRequest) -> Unit,
    onOpenOpsConsole: (NativeOpsConsoleTab, String?) -> Unit,
    onOpenVoiceMode: () -> Unit,
    onOpenMeetingRecorder: (String?) -> Unit,
    onStartLiveTextForComposer: (LiveTextScanRequest) -> Unit,
    onStartFlashcardStudy: (String?, String, String?, String?) -> Unit,
    onShareRouteQrResult: (RouteHandoffQRResult) -> Unit,
    onShowOnDeviceSummary: () -> Unit,
    onOpenMacroEditor: () -> Unit,
    onToggleKeepAwake: () -> Unit,
    onHaptic: (NativeHapticStyle) -> Unit,
) {
    val tabStore = remember(services.sessionTabStoreRegistry, windowInstanceId) {
        services.sessionTabStoreRegistry.acquireStore(windowInstanceId)
    }
    val inspectorHandle = remember(services.workspaceInspectorRegistry, windowInstanceId) {
        services.workspaceInspectorRegistry.acquireHandle(windowInstanceId)
    }
    val inspectorDiffOwnerId = remember(windowInstanceId) { "wide-inspector-diff-$windowInstanceId" }
    val inspectorDiffStore = remember(services.diffViewerStoreRegistry, inspectorDiffOwnerId) {
        services.diffViewerStoreRegistry.acquireStore(inspectorDiffOwnerId)
    }
    DisposableEffect(
        services.sessionTabStoreRegistry,
        services.workspaceInspectorRegistry,
        windowInstanceId,
        services.diffViewerStoreRegistry,
        inspectorDiffOwnerId,
    ) {
        onDispose {
            services.sessionTabStoreRegistry.releaseStore(windowInstanceId)
            services.workspaceInspectorRegistry.releaseHandle(windowInstanceId)
            services.diffViewerStoreRegistry.releaseStore(inspectorDiffOwnerId)
        }
    }

    val stores = remember(services, tabStore, inspectorHandle, inspectorDiffStore) {
        TabletWideShellStores(
            homeStore = services.nativeHomeStore,
            tabStore = tabStore,
            chatStore = services.nativeChatStore,
            terminalStore = services.nativeTerminalStore,
            notesStore = services.nativeNotesStore,
            notesTreePreferences = services.nativeNotesTreePreferences,
            noteEditorStore = services.nativeNoteEditorStore,
            annotationsStore = services.nativeAnnotationsStore,
            docWorkspacesStore = services.nativeDocWorkspacesStore,
            missionControlStore = services.nativeMissionControlStore,
            usageStore = services.nativeUsageStore,
            attentionInboxStore = services.attentionInboxStore,
            macroStore = services.terminalMacroStore,
            keepAwakeManager = services.keepAwakeManager,
            audioFocusManager = services.audioFocusManager,
            captureQueueCoordinator = services.captureQueueCoordinator,
            quickLookTempStaging = services.quickLookTempStaging,
            sessionLauncherService = services.nativeSessionLauncherService,
            workspaceInspectorHandle = inspectorHandle,
            inspectorDiffStore = inspectorDiffStore,
            chatScrollMemory = services.chatScrollMemory,
            cookieHeaderProvider = { origin ->
                services.sessionCookieMirror.resolveCookieHeaderFor(origin, allowCookieManagerFallback = true)
            },
        )
    }

    val callbacks = TabletWideShellCallbacks(
        onDockedLeadingInsetChanged = onDockedLeadingInsetChanged,
        onDockedTrailingInsetChanged = onDockedTrailingInsetChanged,
        onSelectTarget = { target: FastPathTargetSelection? ->
            if (target == null || !target.isTerminalSession) {
                services.codeOpsState.primaryNativeTerminalFocused = false
            }
            services.fastPathRouter.selectNativeTarget(target)
        },
        onOpenMissionControl = {
            if (!isLockedLiveProvider() &&
                AppLockPolicy.allowsMissionControlPresentation(isLocked = false)
            ) {
                services.fastPathRouter.openMissionControl()
            }
        },
        onCloseMissionControl = { services.fastPathRouter.closeMissionControl() },
        onReturnToNativeHome = { services.fastPathRouter.returnToNativeHome() },
        onReloadWebView = onReloadWebView,
        onOpenWebRoute = { hashRoute, reason ->
            services.fastPathRouter.handoffToWebView(reason)
            onOpenWebRoute(hashRoute, activeProfile)
        },
        onOpenInNewWindow = { hashRoute ->
            val fullUrl = DeepLinkRouter.buildUrl(activeProfile.urlString, hashRoute)
            val guard = originGuardProvider() ?: OriginGuard.fromUrlString(activeProfile.urlString)
            if (fullUrl != null) {
                val launched = MultiWindowLauncher.launchAdjacentWindow(
                    activity = activity,
                    request = WindowLaunchRequest(
                        profileId = activeProfile.id,
                        urlString = fullUrl,
                        isBreakout = true,
                    ),
                    originGuard = guard,
                    isLocked = isLockedLiveProvider(),
                )
                if (!launched) {
                    services.fastPathRouter.handoffToWebView(WebViewHandoffReason.FULL_WEB_VIEW)
                    onOpenWebRoute(hashRoute, activeProfile)
                }
            }
        },
        onOpenDiffViewer = { diffReq ->
            if (AppLockPolicy.allowsDiffViewerPresentation(isLocked = isLockedLiveProvider())) {
                onOpenDiffViewer(diffReq)
            }
        },
        onOpenFileBrowser = onOpenFileBrowser,
        onOpenBrowser = { req ->
            if (!isLockedLiveProvider() &&
                AppLockPolicy.allowsNativeBrowserPresentation(isLocked = false)
            ) {
                services.codeOpsState.activeBrowserRequest = req
            }
        },
        onAskAgent = { payload ->
            deliverAskAgentPayload(
                isLocked = isLockedLiveProvider(),
                activeProfile = activeProfile,
                fastPathRouter = services.fastPathRouter,
                nativeChatStore = tabStore.activeChatStore,
                nativeHomeStore = services.nativeHomeStore,
                controller = controller,
                payload = payload,
                unavailableMessage = "Open the matching coding session or terminal to pre-fill Ask Agent.",
                nativeTerminalStore = tabStore.activeTerminalStore,
            )
        },
        onOpenWorktreeManager = { hId, focusedCwd ->
            if (!isLockedLiveProvider() &&
                AppLockPolicy.allowsWorktreeManagerPresentation(isLocked = false)
            ) {
                services.codeOpsState.activeWorktreeManagerRequest = WorktreeManagerOpenRequest(
                    hostId = hId,
                    focusedProjectCwd = focusedCwd,
                )
            }
        },
        onOpenOpsConsole = onOpenOpsConsole,
        onOpenNewSession = { kind, hostId, prefillCwd ->
            if (!isLockedLiveProvider() &&
                AppLockPolicy.allowsSessionLauncherPresentation(isLocked = false)
            ) {
                services.codeOpsState.activeNewSessionRequest = NewSessionSheetRequest(
                    kind = kind,
                    hostId = hostId,
                    prefillCwd = prefillCwd,
                )
            }
        },
        onOpenServerSwitcher = onOpenServerSwitcher,
        onOpenQuickCapture = onOpenQuickCapture,
        onOpenAttentionInbox = onOpenInbox,
        onOpenCommandPalette = onOpenCommandPalette,
        onOpenGlobalSearch = { initialQuery ->
            if (!isLockedLiveProvider() &&
                AppLockPolicy.allowsGlobalSearchPresentation(isLocked = false)
            ) {
                val trimmed = initialQuery?.trim().orEmpty()
                if (trimmed.isNotEmpty()) {
                    services.nativeGlobalSearchStore.setQuery(trimmed)
                }
                services.codeOpsState.showingGlobalSearch = true
            }
        },
        onOpenOfflineReader = onOpenOfflineReader,
        onOpenFleetAdmin = { hostId -> onOpenFleetAdmin(NativeFleetAdminTab.HOSTS, hostId) },
        onOpenVoiceMode = onOpenVoiceMode,
        onOpenMeetingRecorder = onOpenMeetingRecorder,
        onStartFlashcardStudy = { vId, vName, hId, fPath ->
            onStartFlashcardStudy(vId, vName, hId, fPath)
        },
        onOpenImportTriage = { vId, vName, hId ->
            if (AppLockPolicy.allowsImportTriagePresentation(isLocked = isLockedLiveProvider())) {
                services.codeOpsState.activeImportTriageRequest = ImportTriageOpenRequest(
                    vaultId = vId,
                    vaultName = vName,
                    hostId = hId,
                )
            }
        },
        onOpenPdfAnnotator = if (services.supportsNativeInk) {
            { req ->
                if (AppLockPolicy.allowsPdfAnnotatorPresentation(isLocked = isLockedLiveProvider())) {
                    services.codeOpsState.activePdfAnnotatorFromBridge = false
                    services.codeOpsState.activePdfAnnotatorRequest = req
                }
            }
        } else {
            null
        },
        onAskVaultAI = { vId, promptText, hId ->
            handleAskVaultAIFromNotes(
                activity = activity,
                services = services,
                activeProfile = activeProfile,
                vaultId = vId,
                promptText = promptText,
                hostId = hId,
                isLockedLiveProvider = isLockedLiveProvider,
                windowInstanceId = windowInstanceId,
            )
        },
        onRequestLiveTextOcrForComposer = {
            if (AppLockPolicy.allowsLiveTextScanner(isLocked = isLockedLiveProvider()) &&
                LiveTextScannerCapabilityHelper.hasCameraHardware(activity)
            ) {
                onStartLiveTextForComposer(LiveTextScanRequest(requestId = "fastpath-ocr-${UUID.randomUUID()}"))
            }
        },
        onOpenMacroEditor = onOpenMacroEditor,
        onSummarizeTerminalLog = { text ->
            val lockedNow = isLockedLiveProvider()
            val mgr = services.onDeviceSummaryManager
            if (mgr != null && mgr.current.shouldShowAction(lockedNow)) {
                onShowOnDeviceSummary()
                mgr.summarize(
                    rawText = text,
                    kind = OnDeviceSummaryKind.TERMINAL_ERROR_LOG,
                    sourceTitle = "Terminal Output",
                    isLocked = lockedNow,
                )
            }
        },
        onSummarizeNote = { text, sourceTitle ->
            val lockedNow = isLockedLiveProvider()
            val mgr = services.onDeviceSummaryManager
            if (mgr != null && mgr.current.shouldShowAction(lockedNow)) {
                onShowOnDeviceSummary()
                mgr.summarize(
                    rawText = text,
                    kind = OnDeviceSummaryKind.VOICE_NOTE,
                    sourceTitle = sourceTitle,
                    isLocked = lockedNow,
                )
            }
        },
        onShareRouteQrResult = onShareRouteQrResult,
        onToggleKeepAwake = onToggleKeepAwake,
        onSetHostColorTag = { hostId: String, tag: HostColorTag? ->
            services.store.setHostColorTag(activeProfile.id, hostId, tag)
        },
        onShowToast = { toast ->
            services.toastPresenter.show(toast, isLocked = isLockedLiveProvider())
        },
        onPrimaryTerminalFocusChanged = { focused ->
            services.codeOpsState.primaryNativeTerminalFocused = focused
        },
        onHaptic = onHaptic,
    )

    TabletWideShellScreen(
        activity = activity,
        profile = activeProfile,
        stores = stores,
        fastPathState = fastPathState,
        layoutProfile = layoutProfile,
        offlineNotesState = offlineNotesState,
        meetingRecorderState = meetingRecorderState,
        webWindowTitle = webWindowTitle,
        currentWebUrl = currentWebUrl,
        isKeepAwakeActive = isKeepAwakeActive,
        canEnableKeepAwake = canEnableKeepAwake,
        isDesktopOrFreeform = isDesktopOrFreeform,
        isOnline = isOnline,
        isLocked = isLocked,
        hasModalOverlay = hasModalOverlay,
        showSummarizeAction = services.onDeviceSummaryManager != null &&
            onDeviceSummaryState.shouldShowAction(isLocked),
        reducedMotion = services.reducedMotion,
        callbacks = callbacks,
        modifier = Modifier.fillMaxSize(),
    )
}
