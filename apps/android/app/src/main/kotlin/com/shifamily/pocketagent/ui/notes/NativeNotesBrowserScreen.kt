package com.shifamily.pocketagent.ui.notes

import android.view.KeyEvent as AndroidKeyEvent
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
import androidx.compose.material.icons.automirrored.rounded.MenuBook
import androidx.compose.material.icons.automirrored.rounded.MenuOpen
import androidx.compose.material.icons.rounded.Brush
import androidx.compose.material.icons.rounded.ChevronRight
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.CloudOff
import androidx.compose.material.icons.rounded.Description
import androidx.compose.material.icons.rounded.EditNote
import androidx.compose.material.icons.rounded.ErrorOutline
import androidx.compose.material.icons.rounded.ExpandMore
import androidx.compose.material.icons.rounded.Folder
import androidx.compose.material.icons.rounded.FolderOpen
import androidx.compose.material.icons.rounded.Image
import androidx.compose.material.icons.rounded.Inbox
import androidx.compose.material.icons.rounded.Info
import androidx.compose.material.icons.rounded.Menu
import androidx.compose.material.icons.rounded.PushPin
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material.icons.rounded.Search
import androidx.compose.material.icons.rounded.Star
import androidx.compose.material.icons.rounded.Style
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.VerticalDivider
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import com.shifamily.pocketagent.audio.AudioFocusManager
import com.shifamily.pocketagent.capture.CaptureQueueCoordinator
import com.shifamily.pocketagent.core.FastPathRouteBuilder
import com.shifamily.pocketagent.core.InkNotebookManifestParser
import com.shifamily.pocketagent.core.NativeAnnotationsStore
import com.shifamily.pocketagent.core.NativeChatClient
import com.shifamily.pocketagent.core.NativeChatStore
import com.shifamily.pocketagent.core.NativeHapticStyle
import com.shifamily.pocketagent.core.NativeInkDrawingPolicy
import com.shifamily.pocketagent.core.NativeMasteryUpdateOutcome
import com.shifamily.pocketagent.core.NativeNoteDocument
import com.shifamily.pocketagent.core.NativeNoteEditorStore
import com.shifamily.pocketagent.core.NativeNoteEditorUiState
import com.shifamily.pocketagent.core.NativeNoteSaveOutcome
import com.shifamily.pocketagent.core.NativeNoteSearchResult
import com.shifamily.pocketagent.core.NativeNoteSelectionContext
import com.shifamily.pocketagent.core.NativeNoteTranslateContext
import com.shifamily.pocketagent.core.NativeNoteTranslateStore
import com.shifamily.pocketagent.core.NativeNotesBrowserStore
import com.shifamily.pocketagent.core.NativeNotesInitialNoteResolution
import com.shifamily.pocketagent.core.NativeNotesInitialNoteResolver
import com.shifamily.pocketagent.core.NativeNotesPathPolicy
import com.shifamily.pocketagent.core.NativeNotesSidebarMode
import com.shifamily.pocketagent.core.NativeNotesTier2Client
import com.shifamily.pocketagent.core.NativeNotesTier2Store
import com.shifamily.pocketagent.core.NativeNotesTreePathHelper
import com.shifamily.pocketagent.core.NativeNotesTreePreferences
import com.shifamily.pocketagent.core.NativeNotesUiState
import com.shifamily.pocketagent.core.NativeNotesVaultTreeState
import com.shifamily.pocketagent.core.NativeTagSortMode
import com.shifamily.pocketagent.core.NativeVaultTreeFilter
import com.shifamily.pocketagent.core.NativeVaultTreeNode
import com.shifamily.pocketagent.core.NativeWikilinkResolver
import com.shifamily.pocketagent.core.Origin
import com.shifamily.pocketagent.core.PdfAnnotatorOpenRequest
import com.shifamily.pocketagent.core.PdfAnnotatorRequestValidator
import com.shifamily.pocketagent.core.QuickLookTempStaging
import com.shifamily.pocketagent.core.ResolvedNativeWikilink
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.fastpath.FastPathNetworkFactory
import com.shifamily.pocketagent.network.OkHttpSameOriginTransport
import com.shifamily.pocketagent.ui.theme.PocketColors
import com.shifamily.pocketagent.ui.theme.LocalPocketColors
import kotlinx.coroutines.launch
import java.util.UUID

private data class FlattenedTreeRow(
    val node: NativeVaultTreeNode,
    val depth: Int,
    val isExpanded: Boolean,
)

/**
 * First-class online + offline Native Notes Browser & Reader (`PA-409`, mirroring iOS PA-396).
 *
 * - Adapts seamlessly between a dual-pane folder tree + Markdown reader (`>= 680dp`, tablet /
 *   unfolded fold) and single-pane tree ↔ reader push stack (phone / closed fold).
 * - Uses existing `GET [/h/<hostId>]/api/notes/vaults/:id/{tree,index/notes,note}` and
 *   `POST .../search`, `POST .../tasks/toggle`, and `POST .../capture` endpoints, falling back
 *   to PA-379's opt-in encrypted `OfflineNotesCache` when offline.
 * - Strictly memory-only when the opt-in offline cache toggle is OFF, and hides immediately
 *   when [isLocked] is `true`.
 */
@Composable
fun NativeNotesBrowserScreen(
    notesStore: NativeNotesBrowserStore,
    captureQueueCoordinator: CaptureQueueCoordinator,
    profile: ServerProfile,
    vaultId: String,
    vaultName: String,
    hostId: String? = null,
    initialNotePath: String? = null,
    isOnline: Boolean,
    isLocked: Boolean,
    treePreferences: NativeNotesTreePreferences? = null,
    showBackButton: Boolean = false,
    audioFocusManager: AudioFocusManager? = null,
    onBack: (() -> Unit)? = null,
    onOpenFullWebView: (hashRoute: String) -> Unit,
    onStartFlashcardStudy: (vaultId: String, vaultName: String, hostId: String?, focusPath: String?) -> Unit,
    onShareRouteQr: ((hashRoute: String) -> Unit)? = null,
    showSummarizeAction: Boolean = false,
    onSummarizeNote: ((text: String, sourceTitle: String) -> Unit)? = null,
    editorStore: NativeNoteEditorStore? = null,
    annotationsStore: NativeAnnotationsStore? = null,
    onOpenImportTriage: ((vaultId: String, vaultName: String, hostId: String?) -> Unit)? = null,
    onOpenPdfAnnotator: ((PdfAnnotatorOpenRequest) -> Unit)? = null,
    onAskVaultAI: ((vaultId: String, promptText: String, hostId: String?) -> Unit)? = null,
    onResumeDraftTarget: ((vaultId: String, vaultName: String, hostId: String?, notePath: String) -> Unit)? = null,
    embeddedInWideShell: Boolean = false,
    isManagedByTabPool: Boolean = false,
    initialShowsSidebar: Boolean? = null,
    onActiveNotePathChanged: ((String?) -> Unit)? = null,
    onShowsSidebarChanged: ((Boolean) -> Unit)? = null,
    toggleTreeSidebarToken: Int = 0,
    refreshToken: Int = 0,
    quickLookTempStaging: QuickLookTempStaging? = null,
    cookieHeaderProvider: ((Origin) -> String?)? = null,
    onHaptic: (NativeHapticStyle) -> Unit = {},
    modifier: Modifier = Modifier,
) {
    if (isLocked) return

    val uiState by notesStore.state.collectAsState()
    val editorStateState = editorStore?.state?.collectAsState()
    val editorState = editorStateState?.value
    val annotationsStateState = annotationsStore?.state?.collectAsState()
    val annotationsState = annotationsStateState?.value
    val scope = rememberCoroutineScope()
    val context = LocalContext.current
    val effectiveCookieProvider: (Origin) -> String? = remember(cookieHeaderProvider) {
        cookieHeaderProvider ?: { null }
    }
    val effectiveQuickLookStaging = quickLookTempStaging ?: remember(context) {
        QuickLookTempStaging(context.cacheDir)
    }
    val tier2Client = remember(profile.id, profile.urlString, effectiveCookieProvider) {
        NativeNotesTier2Client(
            transport = OkHttpSameOriginTransport(maxResponseBytes = 4 * 1024 * 1024),
            sseTransport = FastPathNetworkFactory.createStreamingHttpTransport(),
            cookieHeaderProvider = effectiveCookieProvider,
        )
    }
    val tier2Store = remember(tier2Client) {
        NativeNotesTier2Store(service = tier2Client, initialLocked = isLocked)
    }
    val translateStore = remember(tier2Client) {
        NativeNoteTranslateStore(service = tier2Client, initialLocked = isLocked)
    }
    val vaultChatStore = remember(profile.id, profile.urlString, effectiveCookieProvider) {
        NativeChatStore(
            service = NativeChatClient(
                transport = FastPathNetworkFactory.createStreamingHttpTransport(),
                webSocketFactory = FastPathNetworkFactory.createStructuredWebSocketFactory(),
                cookieHeaderProvider = effectiveCookieProvider,
            ),
            initialLocked = isLocked,
            scope = scope,
        )
    }
    val tier2State by tier2Store.state.collectAsState()

    var translateRequest by remember(profile.id, profile.urlString, vaultId, hostId, isLocked) {
        mutableStateOf<Pair<String, NativeNoteTranslateContext?>?>(null)
    }
    var showVaultHealth by remember(profile.id, profile.urlString, vaultId, hostId, isLocked) {
        mutableStateOf(false)
    }
    var versionHistoryPath by remember(profile.id, profile.urlString, vaultId, hostId, isLocked) {
        mutableStateOf<String?>(null)
    }
    var showVaultSettings by remember(profile.id, profile.urlString, vaultId, hostId, isLocked) {
        mutableStateOf(false)
    }
    var showVaultChatDrawer by remember(profile.id, profile.urlString, vaultId, hostId, isLocked) {
        mutableStateOf(false)
    }
    var vaultChatIncludeNoteChip by remember(profile.id, profile.urlString, vaultId, hostId, isLocked) {
        mutableStateOf(true)
    }
    var vaultChatSelection by remember(profile.id, profile.urlString, vaultId, hostId, isLocked) {
        mutableStateOf<NativeNoteSelectionContext?>(null)
    }
    var vaultChatPrefillPrompt by remember(profile.id, profile.urlString, vaultId, hostId, isLocked) {
        mutableStateOf<String?>(null)
    }
    var vaultChatPrefillNonce by remember(profile.id, profile.urlString, vaultId, hostId, isLocked) {
        mutableLongStateOf(0L)
    }

    fun wipeTier2SecurityState() {
        translateRequest = null
        showVaultHealth = false
        versionHistoryPath = null
        showVaultSettings = false
        showVaultChatDrawer = false
        vaultChatSelection = null
        vaultChatPrefillPrompt = null
        tier2Store.clearAll()
        translateStore.clearAll()
        vaultChatStore.clearAll()
    }

    DisposableEffect(tier2Store, translateStore, vaultChatStore) {
        tier2Store.onUnauthorized = { wipeTier2SecurityState() }
        translateStore.onUnauthorized = { wipeTier2SecurityState() }
        vaultChatStore.onUnauthorized = { wipeTier2SecurityState() }
        onDispose {
            tier2Store.onUnauthorized = null
            translateStore.onUnauthorized = null
            vaultChatStore.onUnauthorized = null
            tier2Store.clearAll()
            translateStore.clearAll()
            vaultChatStore.clearAll()
        }
    }

    LaunchedEffect(isLocked) {
        tier2Store.setLocked(isLocked)
        translateStore.setLocked(isLocked)
        vaultChatStore.setLocked(isLocked)
        if (isLocked) {
            wipeTier2SecurityState()
        }
    }

    LaunchedEffect(uiState.isAuthenticated) {
        if (!uiState.isAuthenticated) {
            wipeTier2SecurityState()
        }
    }

    var expandedDirs by remember(profile.id, vaultId, hostId, isLocked) {
        mutableStateOf(
            treePreferences?.load(
                serverId = profile.id,
                hostId = hostId,
                vaultId = vaultId,
                isLocked = isLocked,
            )?.expandedFolderPaths ?: emptySet(),
        )
    }
    var showsTreeSidebar by remember(profile.id, vaultId, hostId, isLocked) {
        mutableStateOf(
            initialShowsSidebar
                ?: treePreferences?.load(
                    serverId = profile.id,
                    hostId = hostId,
                    vaultId = vaultId,
                    isLocked = isLocked,
                )?.showsTreeSidebar
                ?: true,
        )
    }
    var lastObservedActiveDocPath by remember(profile.id, vaultId, hostId, isLocked) {
        mutableStateOf<String?>(null)
    }
    var pendingDiscardAction by remember { mutableStateOf<(() -> Unit)?>(null) }
    var createDialogState by remember(profile.id, profile.urlString, vaultId, hostId, isLocked) {
        mutableStateOf<NotesCreateEntryDialogState?>(null)
    }
    var renameTarget by remember(profile.id, profile.urlString, vaultId, hostId, isLocked) {
        mutableStateOf<NativeVaultTreeNode?>(null)
    }
    var deleteTarget by remember(profile.id, profile.urlString, vaultId, hostId, isLocked) {
        mutableStateOf<NativeVaultTreeNode?>(null)
    }
    var showTrashSheet by remember(profile.id, profile.urlString, vaultId, hostId, isLocked) {
        mutableStateOf(false)
    }
    var pendingUndoConflictCount by remember(profile.id, profile.urlString, vaultId, hostId, isLocked) {
        mutableStateOf<Int?>(null)
    }
    var showQuickSwitcher by remember(profile.id, profile.urlString, vaultId, hostId, isLocked) {
        mutableStateOf(false)
    }
    var showGitSyncDialog by remember(profile.id, profile.urlString, vaultId, hostId, isLocked) {
        mutableStateOf(false)
    }
    var toggleBacklinksToken by remember(profile.id, profile.urlString, vaultId, hostId, isLocked) {
        mutableIntStateOf(0)
    }
    var toggleFindToken by remember(profile.id, profile.urlString, vaultId, hostId, isLocked) {
        mutableIntStateOf(0)
    }
    var toggleOutlineToken by remember(profile.id, profile.urlString, vaultId, hostId, isLocked) {
        mutableIntStateOf(0)
    }
    val lifecycleOwner = LocalLifecycleOwner.current
    var isForegrounded by remember {
        mutableStateOf(lifecycleOwner.lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED))
    }

    DisposableEffect(lifecycleOwner) {
        val observer = LifecycleEventObserver { _, event ->
            when (event) {
                Lifecycle.Event.ON_START -> isForegrounded = true
                Lifecycle.Event.ON_STOP -> {
                    isForegrounded = false
                    notesStore.stopVaultEvents()
                }
                else -> Unit
            }
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose {
            lifecycleOwner.lifecycle.removeObserver(observer)
            notesStore.stopVaultEvents()
        }
    }

    DisposableEffect(notesStore, editorStore, annotationsStore, treePreferences, profile.id, vaultId, hostId, isLocked) {
        notesStore.isActiveNoteDirtyProvider = { vId, hId, path ->
            val ed = editorStore?.currentState
            ed != null && ed.matches(vId, hId, path) && ed.hasUnsavedChanges
        }
        notesStore.onCleanActiveNoteReloaded = { doc ->
            editorStore?.syncCleanExternalUpdate(doc)
        }
        notesStore.onRemotePathRenamed = { vId, hId, fromPath, toPath ->
            if (vId == vaultId && hId == hostId) {
                expandedDirs = NativeNotesTreePathHelper.remapFolderPathsOnRename(expandedDirs, fromPath, toPath)
                treePreferences?.remapPathsForRename(
                    fromPath = fromPath,
                    toPath = toPath,
                    serverId = profile.id,
                    hostId = hostId,
                    vaultId = vaultId,
                    isLocked = isLocked,
                )
                editorStore?.remapOpenPathAfterRename(fromPath, toPath, vId, hId)
            }
        }
        notesStore.onRemotePathDeleted = { vId, hId, deletedPath ->
            if (vId == vaultId && hId == hostId) {
                expandedDirs = NativeNotesTreePathHelper.removeFolderPathsUnder(expandedDirs, deletedPath)
                treePreferences?.removePathsUnderDeleted(
                    deletedPath = deletedPath,
                    serverId = profile.id,
                    hostId = hostId,
                    vaultId = vaultId,
                    isLocked = isLocked,
                )
            }
        }
        notesStore.onRemoteAnnotationsChanged = { vId, hId, path ->
            if (!isLocked && isOnline && vId == vaultId && hId == hostId) {
                scope.launch {
                    annotationsStore?.load(profile = profile, vaultId = vId, path = path, hostId = hId)
                }
            }
        }
        onDispose {
            notesStore.isActiveNoteDirtyProvider = null
            notesStore.onCleanActiveNoteReloaded = null
            notesStore.onRemotePathRenamed = null
            notesStore.onRemotePathDeleted = null
            notesStore.onRemoteAnnotationsChanged = null
        }
    }

    LaunchedEffect(
        profile.id,
        profile.urlString,
        uiState.activeVault?.vaultId,
        uiState.activeVault?.hostId,
        uiState.activeVault?.isOfflineFallback,
        isOnline,
        isLocked,
        isForegrounded,
    ) {
        val activeVault = uiState.activeVault
        if (!isLocked &&
            isOnline &&
            isForegrounded &&
            activeVault != null &&
            !activeVault.isOfflineFallback &&
            activeVault.vaultId == vaultId &&
            activeVault.hostId == hostId
        ) {
            notesStore.startVaultEvents(profile = profile, isOnline = true, coroutineScope = scope)
        } else {
            notesStore.stopVaultEvents()
        }
    }

    fun expandAncestorsAndPersist(path: String) {
        val ancestors = NativeNotesTreePathHelper.ancestorFolders(path)
        if (ancestors.isEmpty()) return
        val next = expandedDirs + ancestors
        if (next != expandedDirs) {
            expandedDirs = next
            treePreferences?.setExpandedFolderPaths(
                paths = next,
                serverId = profile.id,
                hostId = hostId,
                vaultId = vaultId,
                isLocked = isLocked,
            )
        }
    }

    fun toggleTreeSidebar() {
        onHaptic(NativeHapticStyle.LIGHT)
        val next = !showsTreeSidebar
        showsTreeSidebar = next
        onShowsSidebarChanged?.invoke(next)
        treePreferences?.setShowsTreeSidebar(
            shows = next,
            serverId = profile.id,
            hostId = hostId,
            vaultId = vaultId,
            isLocked = isLocked,
        )
    }

    LaunchedEffect(notesStore, profile.id, vaultId, hostId, initialNotePath, isLocked, uiState.openNoteRequestNonce, isManagedByTabPool) {
        if (!isLocked) {
            val savedPrefs = treePreferences?.load(
                serverId = profile.id,
                hostId = hostId,
                vaultId = vaultId,
                isLocked = isLocked,
            ) ?: NativeNotesVaultTreeState.EMPTY
            expandedDirs = savedPrefs.expandedFolderPaths
            showsTreeSidebar = initialShowsSidebar ?: savedPrefs.showsTreeSidebar ?: true
            editorStore?.handleVaultScopeChanged(vaultId = vaultId, hostId = hostId)
            val openDailyOnAppear = notesStore.consumePendingDailyNote(vaultId = vaultId, hostId = hostId)
            val currentNotesState = notesStore.currentState
            val alreadyWarmInPool = isManagedByTabPool &&
                !openDailyOnAppear &&
                initialNotePath == null &&
                uiState.openNoteRequestNonce == 0L &&
                currentNotesState.activeVault?.vaultId == vaultId &&
                currentNotesState.activeVault?.hostId == hostId &&
                currentNotesState.entries.isNotEmpty()
            if (alreadyWarmInPool) {
                currentNotesState.activeDocument?.path?.let { activePath ->
                    expandAncestorsAndPersist(activePath)
                    lastObservedActiveDocPath = activePath
                    onActiveNotePathChanged?.invoke(activePath)
                }
                return@LaunchedEffect
            }
            notesStore.openVault(
                profile = profile,
                vaultId = vaultId,
                vaultName = vaultName,
                hostId = hostId,
                initialNotePath = if (openDailyOnAppear) null else initialNotePath,
                isOnline = isOnline,
            )
            if (isLocked) return@LaunchedEffect
            if (isOnline && notesStore.currentState.activeVault?.isGitRepo == true) {
                notesStore.refreshSyncStatus(profile = profile, isOnline = true)
            }
            if (openDailyOnAppear) {
                val daily = notesStore.openTodayDailyNote(
                    profile = profile,
                    isOnline = isOnline,
                    treePreferences = treePreferences,
                )
                daily?.path?.let { path ->
                    expandAncestorsAndPersist(path)
                    lastObservedActiveDocPath = path
                    onActiveNotePathChanged?.invoke(path)
                }
                return@LaunchedEffect
            }
            val latest = notesStore.currentState
            when (
                val resolution = NativeNotesInitialNoteResolver.resolve(
                    explicitInitialNotePath = initialNotePath,
                    persistedLastOpenedNotePath = savedPrefs.lastOpenedNotePath,
                    entries = latest.entries,
                    isOfflineMode = latest.isOfflineMode,
                    isTreeTruncated = latest.isTreeTruncated,
                    hasTreeError = latest.errorMessage != null,
                )
            ) {
                is NativeNotesInitialNoteResolution.OpenExplicit -> {
                    expandAncestorsAndPersist(resolution.path)
                    lastObservedActiveDocPath = resolution.path
                    val activeDoc = latest.activeDocument
                    if (activeDoc != null && activeDoc.vaultId == vaultId && activeDoc.hostId == hostId) {
                        treePreferences?.setLastOpenedNotePath(
                            notePath = activeDoc.path,
                            serverId = profile.id,
                            hostId = hostId,
                            vaultId = vaultId,
                            isLocked = isLocked,
                        )
                    }
                }
                is NativeNotesInitialNoteResolution.ReopenRemembered -> {
                    expandAncestorsAndPersist(resolution.path)
                    lastObservedActiveDocPath = resolution.path
                    if (latest.activeDocument?.path != resolution.path) {
                        notesStore.openNote(
                            profile = profile,
                            path = resolution.path,
                            pushHistory = false,
                            isOnline = isOnline,
                        )
                    }
                    val reopenedDoc = notesStore.currentState.activeDocument
                    if (!isLocked && reopenedDoc != null && reopenedDoc.vaultId == vaultId && reopenedDoc.hostId == hostId) {
                        treePreferences?.setLastOpenedNotePath(
                            notePath = reopenedDoc.path,
                            serverId = profile.id,
                            hostId = hostId,
                            vaultId = vaultId,
                            isLocked = isLocked,
                        )
                    }
                }
                is NativeNotesInitialNoteResolution.None -> {
                    if (resolution.clearStaleLastNote) {
                        treePreferences?.clearLastOpenedNotePath(
                            serverId = profile.id,
                            hostId = hostId,
                            vaultId = vaultId,
                            isLocked = isLocked,
                        )
                    }
                }
            }
        }
    }

    // Persist last-opened note and expand ancestors whenever a genuinely new note opens
    // (user tap, search hit, wikilink, or resumed draft) without re-expanding on refresh.
    val activeDocForPrefs = uiState.activeDocument
    LaunchedEffect(profile.id, vaultId, hostId, activeDocForPrefs?.path, isLocked) {
        if (isLocked || activeDocForPrefs == null) return@LaunchedEffect
        if (activeDocForPrefs.vaultId != vaultId || activeDocForPrefs.hostId != hostId) return@LaunchedEffect
        onActiveNotePathChanged?.invoke(activeDocForPrefs.path)
        treePreferences?.setLastOpenedNotePath(
            notePath = activeDocForPrefs.path,
            serverId = profile.id,
            hostId = hostId,
            vaultId = vaultId,
            isLocked = isLocked,
        )
        if (activeDocForPrefs.path != lastObservedActiveDocPath) {
            lastObservedActiveDocPath = activeDocForPrefs.path
            expandAncestorsAndPersist(activeDocForPrefs.path)
        }
    }

    // Load personal annotations sidecar whenever the active online Markdown note changes.
    val activeDocForAnnotations = uiState.activeDocument
    LaunchedEffect(profile.id, activeDocForAnnotations?.id, isOnline, isLocked) {
        val annStore = annotationsStore ?: return@LaunchedEffect
        val doc = activeDocForAnnotations
        if (isLocked || doc == null || doc.isOfflineFallback || !isOnline || !NativeNotesPathPolicy.isMarkdownPath(doc.path)) {
            annStore.clearAll()
        } else {
            annStore.load(profile = profile, vaultId = doc.vaultId, path = doc.path, hostId = doc.hostId)
        }
    }

    // Load Backlinks + local links whenever the active online Markdown note or its version changes (`PA-458`).
    LaunchedEffect(profile.id, activeDocForAnnotations?.id, activeDocForAnnotations?.version, isOnline, isLocked) {
        val doc = activeDocForAnnotations
        if (!isLocked && doc != null && !doc.isOfflineFallback && isOnline && NativeNotesPathPolicy.isMarkdownPath(doc.path)) {
            notesStore.loadBacklinksAndLinks(profile = profile, notePath = doc.path, isOnline = true)
        }
    }

    // Prefetch nested Markdown embeds (`![[Other Note]]`, depth <= 3, cycle-safe, memory-only) (`PA-457`).
    LaunchedEffect(profile.id, activeDocForAnnotations?.id, activeDocForAnnotations?.version, isOnline, isLocked) {
        val doc = activeDocForAnnotations
        if (!isLocked && doc != null && NativeNotesPathPolicy.isMarkdownPath(doc.path)) {
            notesStore.loadEmbeddedNotes(document = doc, profile = profile, isOnline = isOnline)
        }
    }

    // Load Knowledge Studio Lesson Header Strip context whenever active online Markdown note changes (`PA-459`).
    LaunchedEffect(profile.id, activeDocForAnnotations?.id, activeDocForAnnotations?.version, isOnline, isLocked) {
        val doc = activeDocForAnnotations
        if (!isLocked && doc != null && !doc.isOfflineFallback && isOnline && NativeNotesPathPolicy.isMarkdownPath(doc.path)) {
            tier2Store.loadLessonContext(
                profile = profile,
                vaultId = doc.vaultId,
                hostId = doc.hostId,
                notePath = doc.path,
            )
        } else {
            tier2Store.loadLessonContext(
                profile = null,
                vaultId = vaultId,
                hostId = hostId,
                notePath = "",
            )
        }
    }

    fun openVaultChatWithContext(promptText: String?, selection: NativeNoteSelectionContext?) {
        if (isLocked) return
        vaultChatIncludeNoteChip = true
        vaultChatSelection = selection
        if (!promptText.isNullOrBlank()) {
            vaultChatPrefillPrompt = promptText
            vaultChatPrefillNonce += 1L
        }
        showVaultChatDrawer = true
    }

    fun handleEditorDraftChange(txt: String) {
        val store = editorStore ?: return
        store.updateDraftText(txt)
        store.scheduleAutosaveIfEnabled(scope, profile) { snap ->
            notesStore.applyQuickEditorSave(
                vaultId = snap.vaultId,
                hostId = snap.hostId,
                path = snap.path,
                content = snap.content,
                version = snap.version,
                size = snap.size,
                mtimeMs = snap.mtimeMs,
                profile = profile,
            )
        }
    }

    fun handleToggleAutosave(enabled: Boolean) {
        val store = editorStore ?: return
        store.setAutosaveEnabled(enabled)
        if (enabled) {
            store.scheduleAutosaveIfEnabled(scope, profile) { snap ->
                notesStore.applyQuickEditorSave(
                    vaultId = snap.vaultId,
                    hostId = snap.hostId,
                    path = snap.path,
                    content = snap.content,
                    version = snap.version,
                    size = snap.size,
                    mtimeMs = snap.mtimeMs,
                    profile = profile,
                )
            }
        }
    }

    fun handleSelectMastery(doc: NativeNoteDocument, level: Int) {
        scope.launch {
            val outcome = tier2Store.updateMastery(
                profile = profile,
                vaultId = doc.vaultId,
                hostId = doc.hostId,
                notePath = doc.path,
                mastery = level,
                baseVersion = doc.version,
            )
            if (outcome is NativeMasteryUpdateOutcome.Updated) {
                notesStore.applyMasteryUpdate(
                    vaultId = doc.vaultId,
                    hostId = doc.hostId,
                    path = doc.path,
                    version = outcome.result.version,
                    mastery = outcome.result.mastery,
                    lastReviewed = outcome.result.lastReviewed,
                    nextReview = outcome.result.nextReview,
                    profile = profile,
                )
                onHaptic(NativeHapticStyle.SUCCESS)
            } else if (outcome is NativeMasteryUpdateOutcome.VersionConflict) {
                onHaptic(NativeHapticStyle.WARNING)
            }
        }
    }

    fun guardUnsavedDraft(targetPath: String?, action: () -> Unit) {
        val ed = editorState
        if (ed != null && ed.hasUnsavedChanges) {
            val sameNote = targetPath != null && ed.matches(vaultId, hostId, targetPath)
            if (!sameNote) {
                pendingDiscardAction = {
                    editorStore.clearAll()
                    action()
                }
                return
            }
        }
        action()
    }

    fun startQuickEdit(doc: NativeNoteDocument) {
        val store = editorStore ?: return
        val started = store.beginEditing(doc, discardExistingDirtyDraft = false)
        if (!started && store.currentState.hasUnsavedChanges && !store.currentState.matches(doc)) {
            pendingDiscardAction = {
                store.beginEditing(doc, discardExistingDirtyDraft = true)
            }
        }
    }

    fun saveQuickEdit() {
        val store = editorStore ?: return
        scope.launch {
            when (val outcome = store.save(profile)) {
                is NativeNoteSaveOutcome.Saved -> {
                    val snap = outcome.snapshot
                    notesStore.applyQuickEditorSave(
                        vaultId = snap.vaultId,
                        hostId = snap.hostId,
                        path = snap.path,
                        content = snap.content,
                        version = snap.version,
                        size = snap.size,
                        mtimeMs = snap.mtimeMs,
                        profile = profile,
                    )
                    onHaptic(NativeHapticStyle.SUCCESS)
                }
                is NativeNoteSaveOutcome.VersionConflict -> onHaptic(NativeHapticStyle.WARNING)
                else -> Unit
            }
        }
    }

    fun reloadConflict() {
        val store = editorStore ?: return
        scope.launch {
            val latest = store.resolveConflictReloadServer(profile)
            if (latest != null) {
                notesStore.applyQuickEditorSave(
                    vaultId = latest.vaultId,
                    hostId = latest.hostId,
                    path = latest.path,
                    content = latest.content,
                    version = latest.version,
                    size = latest.size,
                    mtimeMs = latest.mtimeMs,
                    profile = profile,
                )
            }
        }
    }

    fun keepMineConflict() {
        val store = editorStore ?: return
        scope.launch {
            val outcome = store.resolveConflictKeepMine(profile, explicitConfirmation = true)
            if (outcome is NativeNoteSaveOutcome.Saved) {
                val snap = outcome.snapshot
                notesStore.applyQuickEditorSave(
                    vaultId = snap.vaultId,
                    hostId = snap.hostId,
                    path = snap.path,
                    content = snap.content,
                    version = snap.version,
                    size = snap.size,
                    mtimeMs = snap.mtimeMs,
                    profile = profile,
                )
                onHaptic(NativeHapticStyle.SUCCESS)
            }
        }
    }

    fun resumeUnsavedDraft() {
        val ed = editorState ?: return
        val dVault = ed.vaultId ?: return
        val dPath = ed.notePath ?: return
        val dName = ed.vaultName?.ifBlank { dVault } ?: dVault
        if (dVault == vaultId && ed.hostId == hostId) {
            scope.launch {
                notesStore.openNote(profile = profile, path = dPath, pushHistory = false, isOnline = isOnline)
            }
        } else {
            onResumeDraftTarget?.invoke(dVault, dName, ed.hostId, dPath)
        }
    }

    fun openQuickSwitcherNow() {
        if (isLocked) return
        showQuickSwitcher = true
        scope.launch {
            notesStore.loadVaultIndexNotes(profile = profile, isOnline = isOnline)
        }
    }

    fun openTodayDailyNoteNow() {
        if (isLocked) return
        guardUnsavedDraft(targetPath = null) {
            if (editorState != null && editorState.isEditing && !editorState.hasUnsavedChanges) {
                editorStore.exitEditMode()
            }
            scope.launch {
                val res = notesStore.openTodayDailyNote(
                    profile = profile,
                    isOnline = isOnline,
                    treePreferences = treePreferences,
                )
                if (res != null) {
                    expandAncestorsAndPersist(res.path)
                    onHaptic(NativeHapticStyle.SUCCESS)
                }
            }
        }
    }

    fun openBacklinkMention(path: String, line: Int?) {
        if (isLocked) return
        guardUnsavedDraft(targetPath = path) {
            if (editorState != null && editorState.isEditing && !editorState.hasUnsavedChanges && !editorState.matches(vaultId, hostId, path)) {
                editorStore.exitEditMode()
            }
            scope.launch {
                notesStore.openNoteAtLine(
                    profile = profile,
                    path = path,
                    line = line,
                    pushHistory = true,
                    isOnline = isOnline,
                )
                expandAncestorsAndPersist(path)
            }
        }
    }

    fun handleInlineTagTap(tag: String, isDualPaneLayout: Boolean) {
        if (isLocked) return
        scope.launch {
            notesStore.jumpToTagFilter(tag, profile = profile, isOnline = isOnline)
        }
        if (isDualPaneLayout) {
            if (!showsTreeSidebar) {
                showsTreeSidebar = true
                treePreferences?.setShowsTreeSidebar(
                    shows = true,
                    serverId = profile.id,
                    hostId = hostId,
                    vaultId = vaultId,
                    isLocked = isLocked,
                )
            }
        } else {
            notesStore.closeActiveDocument()
        }
    }

    fun navigateHistoryBack() {
        if (isLocked || !uiState.canNavigateBack) return
        guardUnsavedDraft(targetPath = null) {
            if (editorState != null && editorState.isEditing && !editorState.hasUnsavedChanges) {
                editorStore.exitEditMode()
            }
            scope.launch { notesStore.navigateBack(profile = profile, isOnline = isOnline) }
        }
    }

    fun navigateHistoryForward() {
        if (isLocked || !uiState.canNavigateForward) return
        guardUnsavedDraft(targetPath = null) {
            if (editorState != null && editorState.isEditing && !editorState.hasUnsavedChanges) {
                editorStore.exitEditMode()
            }
            scope.launch { notesStore.navigateForward(profile = profile, isOnline = isOnline) }
        }
    }

    fun handleSelectBreadcrumbFolder(folderPath: String, isDualPaneLayout: Boolean) {
        if (isLocked) return
        notesStore.setSidebarMode(NativeNotesSidebarMode.FILES)
        notesStore.clearTagFilter()
        if (folderPath.isNotEmpty()) {
            val nextExpanded = expandedDirs + NativeNotesTreePathHelper.ancestorFolders(folderPath) + folderPath
            if (nextExpanded != expandedDirs) {
                expandedDirs = nextExpanded
                treePreferences?.setExpandedFolderPaths(
                    paths = nextExpanded,
                    serverId = profile.id,
                    hostId = hostId,
                    vaultId = vaultId,
                    isLocked = isLocked,
                )
            }
        }
        if (isDualPaneLayout) {
            if (!showsTreeSidebar) {
                showsTreeSidebar = true
                onShowsSidebarChanged?.invoke(true)
                treePreferences?.setShowsTreeSidebar(
                    shows = true,
                    serverId = profile.id,
                    hostId = hostId,
                    vaultId = vaultId,
                    isLocked = isLocked,
                )
            }
        } else {
            guardUnsavedDraft(targetPath = null) {
                if (editorState != null && editorState.isEditing && !editorState.hasUnsavedChanges) {
                    editorStore.exitEditMode()
                }
                notesStore.closeActiveDocument()
            }
        }
    }

    fun navigateEmbeddedNote(path: String, heading: String?) {
        if (isLocked) return
        guardUnsavedDraft(targetPath = path) {
            if (editorState != null && editorState.isEditing && !editorState.hasUnsavedChanges && !editorState.matches(vaultId, hostId, path)) {
                editorStore.exitEditMode()
            }
            val anchorSlug = heading?.takeIf { it.isNotBlank() }?.let {
                NativeWikilinkResolver.headingSlug(it)
            }
            scope.launch {
                notesStore.openNote(
                    profile = profile,
                    path = path,
                    headingAnchor = anchorSlug,
                    pushHistory = true,
                    isOnline = isOnline,
                )
                expandAncestorsAndPersist(path)
            }
        }
    }

    fun openEntry(path: String) {
        onHaptic(NativeHapticStyle.LIGHT)
        if (onOpenPdfAnnotator != null && isOnline && PdfAnnotatorRequestValidator.isValidPdfPath(path)) {
            onOpenPdfAnnotator(
                PdfAnnotatorOpenRequest(
                    requestId = "notes_pdf_${UUID.randomUUID()}",
                    vaultId = vaultId,
                    pdfPath = path,
                    hostId = hostId,
                    title = NativeNotesPathPolicy.baseName(path),
                    drawingPolicy = NativeInkDrawingPolicy.PENCIL_ONLY,
                ),
            )
            return
        }
        if (onOpenPdfAnnotator != null && isOnline && PdfAnnotatorRequestValidator.isValidInkNotebookPath(path)) {
            guardUnsavedDraft(targetPath = path) {
                scope.launch {
                    notesStore.openNote(profile = profile, path = path, pushHistory = false, isOnline = true)
                    val doc = notesStore.currentState.activeDocument
                    val manifest = if (doc != null && doc.path == path) {
                        InkNotebookManifestParser.parsePdfManifest(doc.content, path)
                    } else {
                        null
                    }
                    if (doc?.path == path) {
                        notesStore.closeActiveDocument()
                    }
                    if (manifest != null) {
                        onOpenPdfAnnotator(
                            PdfAnnotatorOpenRequest(
                                requestId = "notes_ink_${UUID.randomUUID()}",
                                vaultId = vaultId,
                                pdfPath = manifest.pdfRelPath,
                                notebookPath = path,
                                hostId = hostId,
                                title = NativeNotesPathPolicy.displayTitle(path),
                                drawingPolicy = NativeInkDrawingPolicy.PENCIL_ONLY,
                            ),
                        )
                    } else {
                        onOpenFullWebView(
                            FastPathRouteBuilder.notesDocumentHash(vaultId = vaultId, notePath = path, hostId = hostId),
                        )
                    }
                }
            }
            return
        }
        if (NativeNotesPathPolicy.prefersFullWebEditor(path)) {
            onOpenFullWebView(
                FastPathRouteBuilder.notesDocumentHash(vaultId = vaultId, notePath = path, hostId = hostId),
            )
        } else {
            guardUnsavedDraft(targetPath = path) {
                if (editorState != null && editorState.isEditing && !editorState.hasUnsavedChanges && !editorState.matches(vaultId, hostId, path)) {
                    editorStore.exitEditMode()
                }
                scope.launch {
                    notesStore.openNote(profile = profile, path = path, pushHistory = true, isOnline = isOnline)
                }
            }
        }
    }

    fun reloadRemoteUpdate() {
        scope.launch {
            val latest = notesStore.reloadActiveNoteFromRemoteNotice(profile)
            if (latest != null) {
                editorStore?.applyRemoteReload(latest)
                onHaptic(NativeHapticStyle.SUCCESS)
            }
        }
    }

    fun overwriteRemoteUpdate(serverVersion: String) {
        val store = editorStore ?: return
        scope.launch {
            val outcome = store.overwriteRemoteUpdateWithMine(
                profile = profile,
                serverVersion = serverVersion,
                explicitConfirmation = true,
            )
            if (outcome is NativeNoteSaveOutcome.Saved) {
                val snap = outcome.snapshot
                notesStore.dismissRemoteUpdateNotice()
                notesStore.applyQuickEditorSave(
                    vaultId = snap.vaultId,
                    hostId = snap.hostId,
                    path = snap.path,
                    content = snap.content,
                    version = snap.version,
                    size = snap.size,
                    mtimeMs = snap.mtimeMs,
                    profile = profile,
                )
                onHaptic(NativeHapticStyle.SUCCESS)
            }
        }
    }

    suspend fun uploadNoteAttachment(picked: NotesPickedAttachment, notePath: String): String? {
        val res = notesStore.uploadAttachment(
            profile = profile,
            fileName = picked.fileName,
            mimeType = picked.mimeType,
            bytes = picked.bytes,
            notePath = notePath,
        )
        return res?.embedText
    }

    fun submitQuickAppend() {
        val text = uiState.quickAppendDraft
        scope.launch {
            notesStore.appendQuickNote(
                text = text,
                profile = profile,
                captureQueue = captureQueueCoordinator.store,
                isOnline = isOnline,
                onEnqueuedToDisk = {
                    captureQueueCoordinator.refreshCounts()
                    captureQueueCoordinator.scheduleBackgroundUpload(replaceExisting = true)
                },
            )
        }
    }

    val activeVaultName = uiState.activeVault?.name?.ifBlank { vaultName } ?: vaultName
    val vaultWebRoute = remember(vaultId, hostId) {
        FastPathRouteBuilder.notesVaultHash(vaultId = vaultId, hostId = hostId)
    }

    LaunchedEffect(toggleTreeSidebarToken) {
        if (toggleTreeSidebarToken > 0 && !isLocked) {
            toggleTreeSidebar()
        }
    }

    LaunchedEffect(refreshToken) {
        if (refreshToken > 0 && !isLocked) {
            notesStore.openVault(
                profile = profile,
                vaultId = vaultId,
                vaultName = vaultName,
                hostId = hostId,
                isOnline = isOnline,
            )
        }
    }

    BoxWithConstraints(
        modifier = modifier
            .fillMaxSize()
            .background(LocalPocketColors.current.Background)
            .onPreviewKeyEvent { keyEvent ->
                val native = keyEvent.nativeKeyEvent
                if (native.action != AndroidKeyEvent.ACTION_DOWN || isLocked) return@onPreviewKeyEvent false
                val hasPrimaryMod = native.isCtrlPressed || native.isMetaPressed
                // Alt+Left / Alt+Right for Back/Forward note history (PA-457)
                if (native.isAltPressed && !hasPrimaryMod && !native.isShiftPressed) {
                    return@onPreviewKeyEvent when (native.keyCode) {
                        AndroidKeyEvent.KEYCODE_DPAD_LEFT -> {
                            if (uiState.canNavigateBack) {
                                navigateHistoryBack()
                                true
                            } else {
                                false
                            }
                        }
                        AndroidKeyEvent.KEYCODE_DPAD_RIGHT -> {
                            if (uiState.canNavigateForward) {
                                navigateHistoryForward()
                                true
                            } else {
                                false
                            }
                        }
                        else -> false
                    }
                }
                if (!hasPrimaryMod || native.isAltPressed) return@onPreviewKeyEvent false
                when {
                    native.keyCode == AndroidKeyEvent.KEYCODE_F && !native.isShiftPressed -> {
                        if (uiState.activeDocument != null) {
                            toggleFindToken += 1
                            true
                        } else {
                            false
                        }
                    }
                    native.keyCode == AndroidKeyEvent.KEYCODE_O && native.isShiftPressed -> {
                        val doc = uiState.activeDocument
                        if (doc != null && NativeNotesPathPolicy.isMarkdownPath(doc.path)) {
                            toggleOutlineToken += 1
                            true
                        } else {
                            false
                        }
                    }
                    native.keyCode == AndroidKeyEvent.KEYCODE_LEFT_BRACKET && !native.isShiftPressed -> {
                        if (uiState.canNavigateBack) {
                            navigateHistoryBack()
                            true
                        } else {
                            false
                        }
                    }
                    native.keyCode == AndroidKeyEvent.KEYCODE_RIGHT_BRACKET && !native.isShiftPressed -> {
                        if (uiState.canNavigateForward) {
                            navigateHistoryForward()
                            true
                        } else {
                            false
                        }
                    }
                    native.keyCode == AndroidKeyEvent.KEYCODE_O && !native.isShiftPressed -> {
                        openQuickSwitcherNow()
                        true
                    }
                    native.keyCode == AndroidKeyEvent.KEYCODE_J && !native.isShiftPressed -> {
                        openTodayDailyNoteNow()
                        true
                    }
                    native.keyCode == AndroidKeyEvent.KEYCODE_B && native.isShiftPressed -> {
                        val doc = uiState.activeDocument
                        if (doc != null && !doc.isOfflineFallback && NativeNotesPathPolicy.isMarkdownPath(doc.path)) {
                            toggleBacklinksToken += 1
                            true
                        } else {
                            false
                        }
                    }
                    else -> false
                }
            }
            .testTag("notesBrowser.container"),
    ) {
        val isDualPane = maxWidth >= 680.dp
        val isDockedVaultChat = maxWidth >= 900.dp && showVaultChatDrawer
        val activeDoc = uiState.activeDocument
        val activeLessonContext = activeDoc?.let { doc ->
            tier2State.lessonContext?.takeIf { tier2State.matchesLessonContext(doc.vaultId, doc.path) }
        }

        BackHandler(enabled = !isDualPane && (activeDoc != null || onBack != null)) {
            when {
                activeDoc != null && uiState.canNavigateBack -> {
                    scope.launch { notesStore.navigateBack(profile = profile, isOnline = isOnline) }
                }
                activeDoc != null -> notesStore.closeActiveDocument()
                onBack != null -> onBack()
            }
        }

        if (!isDualPane && activeDoc != null) {
            NativeNoteReaderScreen(
                document = activeDoc,
                uiState = uiState,
                showBackButton = true,
                isLocked = isLocked,
                audioFocusManager = audioFocusManager,
                onBack = {
                    if (uiState.canNavigateBack) {
                        scope.launch { notesStore.navigateBack(profile = profile, isOnline = isOnline) }
                    } else {
                        notesStore.closeActiveDocument()
                    }
                },
                onReloadNote = {
                    scope.launch {
                        notesStore.openNote(profile = profile, path = activeDoc.path, pushHistory = false, isOnline = isOnline)
                    }
                },
                onToggleCheckbox = { line ->
                    scope.launch { notesStore.toggleCheckbox(line = line, profile = profile) }
                },
                onWikilinkTap = { inner ->
                    scope.launch {
                        val res = notesStore.handleWikilinkTap(inner, profile = profile, isOnline = isOnline)
                        if (res is ResolvedNativeWikilink.Resolved &&
                            (!res.isMarkdown || NativeNotesPathPolicy.prefersFullWebEditor(res.path))
                        ) {
                            onOpenFullWebView(
                                FastPathRouteBuilder.notesDocumentHash(vaultId, res.path, hostId),
                            )
                        }
                    }
                },
                onOpenFullEditor = onOpenFullWebView,
                onStartFlashcardStudy = {
                    onStartFlashcardStudy(vaultId, activeVaultName, hostId, activeDoc.path)
                },
                onShareRouteQr = onShareRouteQr,
                showSummarizeAction = showSummarizeAction,
                onSummarizeNote = onSummarizeNote,
                onQuickAppendDraftChange = { notesStore.updateQuickAppendDraft(it) },
                onSubmitQuickAppend = ::submitQuickAppend,
                onDismissBanners = { notesStore.dismissBanners() },
                editorState = editorState,
                annotationsState = annotationsState,
                vaultEntries = uiState.entries,
                aliasesByPath = uiState.aliasesByPath,
                onStartQuickEdit = editorStore?.let { { startQuickEdit(activeDoc) } },
                onEditorDraftChange = editorStore?.let { ::handleEditorDraftChange },
                onEditorSave = editorStore?.let { ::saveQuickEdit },
                onEditorReloadConflict = editorStore?.let { ::reloadConflict },
                onEditorKeepMineConflict = editorStore?.let { ::keepMineConflict },
                onEditorExit = editorStore?.let { s -> { s.exitEditMode() } },
                onEditorDismissMessages = editorStore?.let { s -> { s.dismissMessages() } },
                onResumeUnsavedDraft = ::resumeUnsavedDraft,
                onDiscardUnsavedDraft = editorStore?.let { s -> { s.clearAll() } },
                onCreateAnnotation = annotationsStore?.let { s -> { d -> scope.launch { s.createAnnotation(d, profile) } } },
                onUpdateAnnotation = annotationsStore?.let { s -> { id, d -> scope.launch { s.updateAnnotation(id, d, profile) } } },
                onDeleteAnnotation = annotationsStore?.let { s -> { id -> scope.launch { s.deleteAnnotation(id, profile) } } },
                onRefreshAnnotations = annotationsStore?.let { s -> { scope.launch { s.load(profile, activeDoc.vaultId, activeDoc.path, activeDoc.hostId) } } },
                onAskVaultAI = { prompt -> openVaultChatWithContext(prompt, null) },
                remoteUpdateNotice = uiState.remoteUpdateNotice?.takeIf {
                    it.vaultId == activeDoc.vaultId && it.hostId == activeDoc.hostId && it.path == activeDoc.path
                },
                isLoadingRemoteCompare = uiState.isLoadingRemoteCompare,
                isUploadingAttachment = uiState.isUploadingAttachment,
                onReloadRemoteUpdate = ::reloadRemoteUpdate,
                onCompareRemoteUpdate = { scope.launch { notesStore.fetchServerContentForRemoteCompare(profile) } },
                onOverwriteRemoteUpdate = ::overwriteRemoteUpdate,
                onDismissRemoteUpdate = { notesStore.dismissRemoteUpdateNotice() },
                onUploadAttachment = if (!activeDoc.isOfflineFallback && isOnline) {
                    { picked -> uploadNoteAttachment(picked, activeDoc.path) }
                } else {
                    null
                },
                onTagTap = { tag -> handleInlineTagTap(tag, isDualPaneLayout = false) },
                onSelectBacklinkMention = ::openBacklinkMention,
                onRefreshBacklinks = {
                    scope.launch { notesStore.loadBacklinksAndLinks(profile, activeDoc.path, isOnline) }
                },
                toggleBacklinksToken = toggleBacklinksToken,
                profile = profile,
                cookieHeaderProvider = effectiveCookieProvider,
                quickLookTempStaging = effectiveQuickLookStaging,
                isOnline = isOnline,
                onForward = ::navigateHistoryForward,
                onSelectBreadcrumbFolder = { folder -> handleSelectBreadcrumbFolder(folder, isDualPaneLayout = false) },
                onNavigateEmbeddedNote = ::navigateEmbeddedNote,
                toggleFindToken = toggleFindToken,
                toggleOutlineToken = toggleOutlineToken,
                lessonContext = activeLessonContext,
                isUpdatingMastery = tier2State.isUpdatingMastery,
                masteryConflictMessage = tier2State.masteryConflictMessage,
                masteryErrorMessage = tier2State.masteryErrorMessage,
                onSelectMastery = { level -> handleSelectMastery(activeDoc, level) },
                onNavigateLessonNote = ::openEntry,
                onRequestTranslate = { text, ctx -> translateRequest = text to ctx },
                onRequestVersionHistory = { versionHistoryPath = activeDoc.path },
                onAskVaultAIWithContext = ::openVaultChatWithContext,
                onToggleAutosave = editorStore?.let { ::handleToggleAutosave },
                onOpenVaultChat = { openVaultChatWithContext(null, null) },
                onHaptic = onHaptic,
            )
            NotesBrowserPkmDialogsHost(
                vaultName = activeVaultName,
                uiState = uiState,
                isOnline = isOnline,
                isLocked = isLocked,
                showQuickSwitcher = showQuickSwitcher,
                showGitSyncDialog = showGitSyncDialog,
                onDismissQuickSwitcher = { showQuickSwitcher = false },
                onSelectQuickSwitcherPath = ::openEntry,
                onDismissGitSyncDialog = { showGitSyncDialog = false },
                onSyncNow = { scope.launch { notesStore.triggerSyncNow(profile, isOnline) } },
                onToggleSyncPause = { scope.launch { notesStore.toggleSyncPaused(profile, isOnline) } },
                onRefreshSyncStatus = { scope.launch { notesStore.refreshSyncStatus(profile, isOnline) } },
                onOpenFullWebConflicts = {
                    showGitSyncDialog = false
                    onOpenFullWebView(vaultWebRoute)
                },
            )
            NotesBrowserTier2DialogsHost(
                tier2Store = tier2Store,
                translateStore = translateStore,
                vaultChatStore = vaultChatStore,
                notesStore = notesStore,
                annotationsStore = annotationsStore,
                profile = profile,
                vaultId = vaultId,
                vaultName = activeVaultName,
                hostId = hostId,
                activeDoc = activeDoc,
                isLocked = isLocked,
                isOnline = isOnline,
                audioFocusManager = audioFocusManager,
                hasUnsavedDraftForVersionHistory = editorState != null &&
                    versionHistoryPath != null &&
                    editorState.matches(vaultId, hostId, versionHistoryPath!!) &&
                    editorState.hasUnsavedChanges,
                quickLookTempStaging = effectiveQuickLookStaging,
                cookieHeaderProvider = effectiveCookieProvider,
                translateRequest = translateRequest,
                showVaultHealth = showVaultHealth,
                versionHistoryPath = versionHistoryPath,
                showVaultSettings = showVaultSettings,
                showModalVaultChat = showVaultChatDrawer,
                vaultChatIncludeNoteChip = vaultChatIncludeNoteChip,
                vaultChatSelection = vaultChatSelection,
                vaultChatPrefillPrompt = vaultChatPrefillPrompt,
                vaultChatPrefillNonce = vaultChatPrefillNonce,
                onDismissTranslate = {
                    translateRequest = null
                    translateStore.clearAll()
                },
                onDismissVaultHealth = { showVaultHealth = false },
                onOpenNoteFromHealth = { targetPath ->
                    showVaultHealth = false
                    openEntry(targetPath)
                },
                onDismissVersionHistory = { versionHistoryPath = null },
                onVersionRestored = { confirmedDiscardDraft ->
                    versionHistoryPath = null
                    scope.launch {
                        notesStore.openNote(profile = profile, path = activeDoc.path, pushHistory = false, isOnline = isOnline)
                        val refreshed = notesStore.currentState.activeDocument
                        val edStore = editorStore
                        if (refreshed != null && edStore != null && edStore.currentState.matches(refreshed)) {
                            if (!edStore.currentState.hasUnsavedChanges || confirmedDiscardDraft) {
                                edStore.applyRemoteReload(refreshed)
                            }
                        }
                    }
                    onHaptic(NativeHapticStyle.SUCCESS)
                },
                onDismissVaultSettings = { showVaultSettings = false },
                onToggleVaultChatIncludeNoteChip = { vaultChatIncludeNoteChip = it },
                onClearVaultChatSelectionChip = { vaultChatSelection = null },
                onOpenFullWebView = onOpenFullWebView,
                onOpenChangedNoteFromChat = ::openEntry,
                onDismissModalVaultChat = {
                    showVaultChatDrawer = false
                    vaultChatSelection = null
                },
            )
            return@BoxWithConstraints
        }

        Row(modifier = Modifier.fillMaxSize()) {
            if (!isDualPane || showsTreeSidebar) {
                NotesTreeSidebarPane(
                    vaultName = activeVaultName,
                    uiState = uiState,
                    expandedDirs = expandedDirs,
                    selectedPath = activeDoc?.path,
                    showBackButton = showBackButton,
                    showCollapseSidebarButton = isDualPane,
                    embeddedInWideShell = embeddedInWideShell,
                    isOnline = isOnline,
                    isLocked = isLocked,
                    showBottomQuickAppend = !isDualPane || activeDoc == null,
                    audioFocusManager = audioFocusManager,
                    onBack = onBack,
                    onToggleSidebar = if (isDualPane) ::toggleTreeSidebar else null,
                    onOpenTodayDailyNote = ::openTodayDailyNoteNow,
                    onOpenQuickSwitcher = ::openQuickSwitcherNow,
                    onSelectSidebarMode = { mode ->
                        notesStore.setSidebarMode(mode)
                        if (mode == NativeNotesSidebarMode.TAGS && uiState.vaultTags.isEmpty() && isOnline) {
                            scope.launch { notesStore.loadVaultTags(profile, isOnline = true) }
                        }
                    },
                    onTagFilterQueryChange = { notesStore.updateTagFilterQuery(it) },
                    onToggleTagSortMode = {
                        val next = if (uiState.tagSortMode == NativeTagSortMode.COUNT) {
                            NativeTagSortMode.NAME
                        } else {
                            NativeTagSortMode.COUNT
                        }
                        notesStore.setTagSortMode(next)
                    },
                    onSelectTag = { tag ->
                        scope.launch { notesStore.selectTagFilter(tag, profile, isOnline) }
                    },
                    onClearTag = { notesStore.clearTagFilter() },
                    onTapGitSyncPill = {
                        showGitSyncDialog = true
                        scope.launch { notesStore.refreshSyncStatus(profile, isOnline) }
                    },
                    onSyncNow = {
                        scope.launch {
                            val res = notesStore.triggerSyncNow(profile, isOnline)
                            if (res != null && !res.hasConflicts && res.lastError == null) {
                                onHaptic(NativeHapticStyle.SUCCESS)
                            }
                        }
                    },
                    onRefresh = {
                        onHaptic(NativeHapticStyle.LIGHT)
                        scope.launch {
                            notesStore.openVault(
                                profile = profile,
                                vaultId = vaultId,
                                vaultName = vaultName,
                                hostId = hostId,
                                isOnline = isOnline,
                            )
                        }
                    },
                    onOpenFullWeb = {
                        onHaptic(NativeHapticStyle.LIGHT)
                        onOpenFullWebView(vaultWebRoute)
                    },
                    onStartFlashcardStudy = {
                        onHaptic(NativeHapticStyle.LIGHT)
                        onStartFlashcardStudy(vaultId, activeVaultName, hostId, activeDoc?.path)
                    },
                    onOpenImportTriage = onOpenImportTriage?.let { cb ->
                        {
                            onHaptic(NativeHapticStyle.LIGHT)
                            cb(vaultId, activeVaultName, hostId)
                        }
                    },
                    outsideDraftEditorState = editorState?.takeIf { it.hasUnsavedDraftOutside(vaultId, hostId) },
                    onResumeOutsideDraft = ::resumeUnsavedDraft,
                    onDiscardOutsideDraft = { editorStore?.clearAll() },
                    onSearchChange = { q ->
                        notesStore.updateSearchQuery(q)
                        notesStore.scheduleOnlineSearch(profile = profile, isOnline = isOnline, coroutineScope = scope)
                    },
                    onToggleDir = { dirPath ->
                        val next = if (dirPath in expandedDirs) expandedDirs - dirPath else expandedDirs + dirPath
                        expandedDirs = next
                        treePreferences?.setExpandedFolderPaths(
                            paths = next,
                            serverId = profile.id,
                            hostId = hostId,
                            vaultId = vaultId,
                            isLocked = isLocked,
                        )
                    },
                    onSelectPath = ::openEntry,
                    onSelectFilter = { notesStore.setTreeFilter(it) },
                    onNewNote = { parent -> createDialogState = NotesCreateEntryDialogState(NotesCreateEntryKind.NOTE, parent) },
                    onNewFolder = { parent -> createDialogState = NotesCreateEntryDialogState(NotesCreateEntryKind.FOLDER, parent) },
                    onOpenTrash = { showTrashSheet = true },
                    onTogglePin = { path -> scope.launch { notesStore.togglePin(profile, path) } },
                    onToggleStar = { path -> scope.launch { notesStore.toggleStar(profile, path) } },
                    onRenameNode = { node -> renameTarget = node },
                    onDeleteNode = { node -> deleteTarget = node },
                    onOpenEntryFullWeb = { path ->
                        onOpenFullWebView(FastPathRouteBuilder.notesDocumentHash(vaultId, path, hostId))
                    },
                    onUndoLastChange = {
                        scope.launch {
                            val res = notesStore.undoLastChange(profile, confirmConflicts = false, treePreferences = treePreferences)
                            if (res != null && !res.ok && res.skippedConflicts.isNotEmpty()) {
                                pendingUndoConflictCount = res.skippedConflicts.size
                            } else if (res?.ok == true) {
                                onHaptic(NativeHapticStyle.SUCCESS)
                            }
                        }
                    },
                    onDismissUndoToast = { notesStore.dismissUndoToast() },
                    onQuickAppendDraftChange = { notesStore.updateQuickAppendDraft(it) },
                    onSubmitQuickAppend = ::submitQuickAppend,
                    onDismissBanners = { notesStore.dismissBanners() },
                    isVaultChatOpen = showVaultChatDrawer,
                    onToggleVaultChat = {
                        if (showVaultChatDrawer) {
                            showVaultChatDrawer = false
                            vaultChatSelection = null
                        } else {
                            openVaultChatWithContext(null, null)
                        }
                    },
                    onOpenVaultHealth = { showVaultHealth = true },
                    onOpenVaultSettings = { showVaultSettings = true },
                    onHaptic = onHaptic,
                    modifier = if (isDualPane) {
                        Modifier.width(300.dp).fillMaxHeight()
                    } else {
                        Modifier.fillMaxSize()
                    },
                )
            }

            if (isDualPane) {
                if (showsTreeSidebar) {
                    VerticalDivider(color = LocalPocketColors.current.Border)
                }
                Box(modifier = Modifier.weight(1f).fillMaxHeight()) {
                    if (activeDoc != null) {
                        NativeNoteReaderScreen(
                            document = activeDoc,
                            uiState = uiState,
                            showBackButton = false,
                            showSidebarToggle = !showsTreeSidebar,
                            onToggleSidebar = ::toggleTreeSidebar,
                            isLocked = isLocked,
                            audioFocusManager = audioFocusManager,
                            onBack = {
                                scope.launch { notesStore.navigateBack(profile = profile, isOnline = isOnline) }
                            },
                            onReloadNote = {
                                scope.launch {
                                    notesStore.openNote(
                                        profile = profile,
                                        path = activeDoc.path,
                                        pushHistory = false,
                                        isOnline = isOnline,
                                    )
                                }
                            },
                            onToggleCheckbox = { line ->
                                scope.launch { notesStore.toggleCheckbox(line = line, profile = profile) }
                            },
                            onWikilinkTap = { inner ->
                                scope.launch {
                                    val res = notesStore.handleWikilinkTap(inner, profile = profile, isOnline = isOnline)
                                    if (res is ResolvedNativeWikilink.Resolved &&
                                        (!res.isMarkdown || NativeNotesPathPolicy.prefersFullWebEditor(res.path))
                                    ) {
                                        onOpenFullWebView(
                                            FastPathRouteBuilder.notesDocumentHash(vaultId, res.path, hostId),
                                        )
                                    }
                                }
                            },
                            onOpenFullEditor = onOpenFullWebView,
                            onStartFlashcardStudy = {
                                onStartFlashcardStudy(vaultId, activeVaultName, hostId, activeDoc.path)
                            },
                            onShareRouteQr = onShareRouteQr,
                            showSummarizeAction = showSummarizeAction,
                            onSummarizeNote = onSummarizeNote,
                            onQuickAppendDraftChange = { notesStore.updateQuickAppendDraft(it) },
                            onSubmitQuickAppend = ::submitQuickAppend,
                            onDismissBanners = { notesStore.dismissBanners() },
                            editorState = editorState,
                            annotationsState = annotationsState,
                            vaultEntries = uiState.entries,
                            aliasesByPath = uiState.aliasesByPath,
                            onStartQuickEdit = editorStore?.let { { startQuickEdit(activeDoc) } },
                            onEditorDraftChange = editorStore?.let { ::handleEditorDraftChange },
                            onEditorSave = editorStore?.let { ::saveQuickEdit },
                            onEditorReloadConflict = editorStore?.let { ::reloadConflict },
                            onEditorKeepMineConflict = editorStore?.let { ::keepMineConflict },
                            onEditorExit = editorStore?.let { s -> { s.exitEditMode() } },
                            onEditorDismissMessages = editorStore?.let { s -> { s.dismissMessages() } },
                            onResumeUnsavedDraft = ::resumeUnsavedDraft,
                            onDiscardUnsavedDraft = editorStore?.let { s -> { s.clearAll() } },
                            onCreateAnnotation = annotationsStore?.let { s -> { d -> scope.launch { s.createAnnotation(d, profile) } } },
                            onUpdateAnnotation = annotationsStore?.let { s -> { id, d -> scope.launch { s.updateAnnotation(id, d, profile) } } },
                            onDeleteAnnotation = annotationsStore?.let { s -> { id -> scope.launch { s.deleteAnnotation(id, profile) } } },
                            onRefreshAnnotations = annotationsStore?.let { s -> { scope.launch { s.load(profile, activeDoc.vaultId, activeDoc.path, activeDoc.hostId) } } },
                            onAskVaultAI = { prompt -> openVaultChatWithContext(prompt, null) },
                            remoteUpdateNotice = uiState.remoteUpdateNotice?.takeIf {
                                it.vaultId == activeDoc.vaultId && it.hostId == activeDoc.hostId && it.path == activeDoc.path
                            },
                            isLoadingRemoteCompare = uiState.isLoadingRemoteCompare,
                            isUploadingAttachment = uiState.isUploadingAttachment,
                            onReloadRemoteUpdate = ::reloadRemoteUpdate,
                            onCompareRemoteUpdate = { scope.launch { notesStore.fetchServerContentForRemoteCompare(profile) } },
                            onOverwriteRemoteUpdate = ::overwriteRemoteUpdate,
                            onDismissRemoteUpdate = { notesStore.dismissRemoteUpdateNotice() },
                            onUploadAttachment = if (!activeDoc.isOfflineFallback && isOnline) {
                                { picked -> uploadNoteAttachment(picked, activeDoc.path) }
                            } else {
                                null
                            },
                            onTagTap = { tag -> handleInlineTagTap(tag, isDualPaneLayout = true) },
                            onSelectBacklinkMention = ::openBacklinkMention,
                            onRefreshBacklinks = {
                                scope.launch { notesStore.loadBacklinksAndLinks(profile, activeDoc.path, isOnline) }
                            },
                            toggleBacklinksToken = toggleBacklinksToken,
                            profile = profile,
                            cookieHeaderProvider = effectiveCookieProvider,
                            quickLookTempStaging = effectiveQuickLookStaging,
                            isOnline = isOnline,
                            onForward = ::navigateHistoryForward,
                            onSelectBreadcrumbFolder = { folder -> handleSelectBreadcrumbFolder(folder, isDualPaneLayout = true) },
                            onNavigateEmbeddedNote = ::navigateEmbeddedNote,
                            toggleFindToken = toggleFindToken,
                            toggleOutlineToken = toggleOutlineToken,
                            lessonContext = activeLessonContext,
                            isUpdatingMastery = tier2State.isUpdatingMastery,
                            masteryConflictMessage = tier2State.masteryConflictMessage,
                            masteryErrorMessage = tier2State.masteryErrorMessage,
                            onSelectMastery = { level -> handleSelectMastery(activeDoc, level) },
                            onNavigateLessonNote = ::openEntry,
                            onRequestTranslate = { text, ctx -> translateRequest = text to ctx },
                            onRequestVersionHistory = { versionHistoryPath = activeDoc.path },
                            onAskVaultAIWithContext = ::openVaultChatWithContext,
                            onToggleAutosave = editorStore?.let { ::handleToggleAutosave },
                            onOpenVaultChat = { openVaultChatWithContext(null, null) },
                            onHaptic = onHaptic,
                        )
                    } else {
                        EmptyNoteReaderPlaceholder(
                            vaultName = activeVaultName,
                            showSidebarToggle = !showsTreeSidebar,
                            onToggleSidebar = ::toggleTreeSidebar,
                            onStartFlashcardStudy = {
                                onHaptic(NativeHapticStyle.LIGHT)
                                onStartFlashcardStudy(vaultId, activeVaultName, hostId, null)
                            },
                            onOpenFullWeb = {
                                onHaptic(NativeHapticStyle.LIGHT)
                                onOpenFullWebView(vaultWebRoute)
                            },
                        )
                    }
                }
            }

            if (isDockedVaultChat) {
                VerticalDivider(color = LocalPocketColors.current.Border)
                NotesVaultChatDrawer(
                    tier2Store = tier2Store,
                    vaultChatStore = vaultChatStore,
                    profile = profile,
                    vaultId = vaultId,
                    vaultName = activeVaultName,
                    hostId = hostId,
                    activeNotePath = activeDoc?.path,
                    includeNoteChip = vaultChatIncludeNoteChip,
                    attachedSelection = vaultChatSelection,
                    prefillPrompt = vaultChatPrefillPrompt,
                    prefillNonce = vaultChatPrefillNonce,
                    isLocked = isLocked,
                    cookieHeaderProvider = effectiveCookieProvider,
                    audioFocusManager = audioFocusManager,
                    onToggleIncludeNoteChip = { vaultChatIncludeNoteChip = it },
                    onClearSelectionChip = { vaultChatSelection = null },
                    onOpenFullWebView = onOpenFullWebView,
                    onOpenChangedNote = ::openEntry,
                    onClose = {
                        showVaultChatDrawer = false
                        vaultChatSelection = null
                    },
                    modifier = Modifier
                        .width(360.dp)
                        .fillMaxHeight(),
                )
            }
        }
        NotesBrowserTier2DialogsHost(
            tier2Store = tier2Store,
            translateStore = translateStore,
            vaultChatStore = vaultChatStore,
            notesStore = notesStore,
            annotationsStore = annotationsStore,
            profile = profile,
            vaultId = vaultId,
            vaultName = activeVaultName,
            hostId = hostId,
            activeDoc = activeDoc,
            isLocked = isLocked,
            isOnline = isOnline,
            audioFocusManager = audioFocusManager,
            hasUnsavedDraftForVersionHistory = editorState != null &&
                versionHistoryPath != null &&
                editorState.matches(vaultId, hostId, versionHistoryPath!!) &&
                editorState.hasUnsavedChanges,
            quickLookTempStaging = effectiveQuickLookStaging,
            cookieHeaderProvider = effectiveCookieProvider,
            translateRequest = translateRequest,
            showVaultHealth = showVaultHealth,
            versionHistoryPath = versionHistoryPath,
            showVaultSettings = showVaultSettings,
            showModalVaultChat = !isDockedVaultChat && showVaultChatDrawer,
            vaultChatIncludeNoteChip = vaultChatIncludeNoteChip,
            vaultChatSelection = vaultChatSelection,
            vaultChatPrefillPrompt = vaultChatPrefillPrompt,
            vaultChatPrefillNonce = vaultChatPrefillNonce,
            onDismissTranslate = {
                translateRequest = null
                translateStore.clearAll()
            },
            onDismissVaultHealth = { showVaultHealth = false },
            onOpenNoteFromHealth = { targetPath ->
                showVaultHealth = false
                openEntry(targetPath)
            },
            onDismissVersionHistory = { versionHistoryPath = null },
            onVersionRestored = { confirmedDiscardDraft ->
                val targetPath = versionHistoryPath ?: activeDoc?.path
                versionHistoryPath = null
                if (targetPath != null) {
                    scope.launch {
                        notesStore.openNote(profile = profile, path = targetPath, pushHistory = false, isOnline = isOnline)
                        val refreshed = notesStore.currentState.activeDocument
                        val edStore = editorStore
                        if (refreshed != null && edStore != null && edStore.currentState.matches(refreshed)) {
                            if (!edStore.currentState.hasUnsavedChanges || confirmedDiscardDraft) {
                                edStore.applyRemoteReload(refreshed)
                            }
                        }
                    }
                }
                onHaptic(NativeHapticStyle.SUCCESS)
            },
            onDismissVaultSettings = { showVaultSettings = false },
            onToggleVaultChatIncludeNoteChip = { vaultChatIncludeNoteChip = it },
            onClearVaultChatSelectionChip = { vaultChatSelection = null },
            onOpenFullWebView = onOpenFullWebView,
            onOpenChangedNoteFromChat = ::openEntry,
            onDismissModalVaultChat = {
                showVaultChatDrawer = false
                vaultChatSelection = null
            },
        )
    }

    pendingDiscardAction?.let { proceed ->
        val summary = editorState?.unsavedDraftSummary ?: "your current draft"
        AlertDialog(
            onDismissRequest = { pendingDiscardAction = null },
            title = { Text("Discard unsaved edits?") },
            text = { Text("You have unsaved edits in \"$summary\". Discard them to open this note?") },
            confirmButton = {
                TextButton(
                    onClick = {
                        pendingDiscardAction = null
                        proceed()
                    },
                ) {
                    Text("Discard", color = LocalPocketColors.current.Danger, fontWeight = FontWeight.SemiBold)
                }
            },
            dismissButton = {
                TextButton(onClick = { pendingDiscardAction = null }) { Text("Cancel") }
            },
        )
    }

    NotesBrowserCrudDialogsHost(
        isLocked = isLocked,
        createDialogState = createDialogState,
        renameTarget = renameTarget,
        deleteTarget = deleteTarget,
        showTrashSheet = showTrashSheet,
        pendingUndoConflictCount = pendingUndoConflictCount,
        trashEntries = uiState.trashEntries,
        isLoadingTrash = uiState.isLoadingTrash,
        isMutatingVault = uiState.isMutatingVault,
        trashErrorMessage = uiState.trashErrorMessage,
        onDismissCreate = { createDialogState = null },
        onCreateEntry = { kind, rawName, parentFolder ->
            if (kind == NotesCreateEntryKind.NOTE) {
                val created = notesStore.createNote(
                    profile = profile,
                    rawPath = rawName,
                    parentFolder = parentFolder,
                    treePreferences = treePreferences,
                    openAfterCreate = true,
                )
                if (created != null) {
                    expandAncestorsAndPersist(created.path)
                    onHaptic(NativeHapticStyle.SUCCESS)
                }
                created != null
            } else {
                val created = notesStore.createFolder(
                    profile = profile,
                    rawPath = rawName,
                    parentFolder = parentFolder,
                    treePreferences = treePreferences,
                )
                if (created != null) {
                    val nextExpanded = expandedDirs + NativeNotesTreePathHelper.ancestorFolders(created) + created
                    expandedDirs = nextExpanded
                    onHaptic(NativeHapticStyle.SUCCESS)
                }
                created != null
            }
        },
        onDismissRename = { renameTarget = null },
        onPreviewRename = { fromPath, toPath -> notesStore.previewRename(profile, fromPath, toPath) },
        onConfirmRename = { fromPath, toPath, updateLinks ->
            val res = notesStore.executeRename(
                profile = profile,
                fromPath = fromPath,
                toPath = toPath,
                updateLinks = updateLinks,
                treePreferences = treePreferences,
            )
            if (res != null) onHaptic(NativeHapticStyle.SUCCESS)
            res != null
        },
        onDismissDelete = { deleteTarget = null },
        onConfirmDelete = { node ->
            val currentDoc = uiState.activeDocument
            scope.launch {
                val ok = notesStore.deleteEntry(
                    profile = profile,
                    path = node.path,
                    baseVersion = if (!node.isDir && currentDoc?.path == node.path) currentDoc.version else null,
                    treePreferences = treePreferences,
                )
                if (ok) onHaptic(NativeHapticStyle.SUCCESS)
            }
        },
        onDismissTrash = { showTrashSheet = false },
        onLoadTrash = { scope.launch { notesStore.loadTrash(profile) } },
        onRestoreTrash = { entry, overwrite -> notesStore.restoreTrashEntry(profile, entry, overwrite) },
        onPurgeTrashItem = { versionId -> scope.launch { notesStore.purgeTrashEntry(profile, versionId) } },
        onEmptyTrash = { scope.launch { notesStore.emptyTrash(profile) } },
        onDismissUndoConflict = { pendingUndoConflictCount = null },
        onForceUndo = {
            scope.launch {
                val res = notesStore.undoLastChange(profile, confirmConflicts = true, treePreferences = treePreferences)
                if (res?.ok == true) onHaptic(NativeHapticStyle.SUCCESS)
            }
        },
    )

    NotesBrowserPkmDialogsHost(
        vaultName = activeVaultName,
        uiState = uiState,
        isOnline = isOnline,
        isLocked = isLocked,
        showQuickSwitcher = showQuickSwitcher,
        showGitSyncDialog = showGitSyncDialog,
        onDismissQuickSwitcher = { showQuickSwitcher = false },
        onSelectQuickSwitcherPath = ::openEntry,
        onDismissGitSyncDialog = { showGitSyncDialog = false },
        onSyncNow = { scope.launch { notesStore.triggerSyncNow(profile, isOnline) } },
        onToggleSyncPause = { scope.launch { notesStore.toggleSyncPaused(profile, isOnline) } },
        onRefreshSyncStatus = { scope.launch { notesStore.refreshSyncStatus(profile, isOnline) } },
        onOpenFullWebConflicts = {
            showGitSyncDialog = false
            onOpenFullWebView(vaultWebRoute)
        },
    )
}

@Composable
private fun NotesTreeSidebarPane(
    vaultName: String,
    uiState: NativeNotesUiState,
    expandedDirs: Set<String>,
    selectedPath: String?,
    showBackButton: Boolean,
    showCollapseSidebarButton: Boolean = false,
    embeddedInWideShell: Boolean = false,
    isOnline: Boolean = true,
    isLocked: Boolean,
    showBottomQuickAppend: Boolean,
    audioFocusManager: AudioFocusManager?,
    onBack: (() -> Unit)?,
    onToggleSidebar: (() -> Unit)? = null,
    onOpenTodayDailyNote: () -> Unit,
    onOpenQuickSwitcher: () -> Unit,
    onSelectSidebarMode: (NativeNotesSidebarMode) -> Unit,
    onTagFilterQueryChange: (String) -> Unit,
    onToggleTagSortMode: () -> Unit,
    onSelectTag: (String) -> Unit,
    onClearTag: () -> Unit,
    onTapGitSyncPill: () -> Unit,
    onSyncNow: () -> Unit,
    onRefresh: () -> Unit,
    onOpenFullWeb: () -> Unit,
    onStartFlashcardStudy: () -> Unit,
    onOpenImportTriage: (() -> Unit)? = null,
    outsideDraftEditorState: NativeNoteEditorUiState? = null,
    onResumeOutsideDraft: (() -> Unit)? = null,
    onDiscardOutsideDraft: (() -> Unit)? = null,
    onSearchChange: (String) -> Unit,
    onToggleDir: (String) -> Unit,
    onSelectPath: (String) -> Unit,
    onSelectFilter: (NativeVaultTreeFilter) -> Unit,
    onNewNote: (parentFolder: String?) -> Unit,
    onNewFolder: (parentFolder: String?) -> Unit,
    onOpenTrash: () -> Unit,
    onTogglePin: (String) -> Unit,
    onToggleStar: (String) -> Unit,
    onRenameNode: (NativeVaultTreeNode) -> Unit,
    onDeleteNode: (NativeVaultTreeNode) -> Unit,
    onOpenEntryFullWeb: (String) -> Unit,
    onUndoLastChange: () -> Unit,
    onDismissUndoToast: () -> Unit,
    onQuickAppendDraftChange: (String) -> Unit,
    onSubmitQuickAppend: () -> Unit,
    onDismissBanners: () -> Unit,
    isVaultChatOpen: Boolean = false,
    onToggleVaultChat: () -> Unit = {},
    onOpenVaultHealth: () -> Unit = {},
    onOpenVaultSettings: () -> Unit = {},
    onHaptic: (NativeHapticStyle) -> Unit,
    modifier: Modifier = Modifier,
) {
    val visibleTreeNodes = uiState.filteredTreeNodes
    val flattened = remember(visibleTreeNodes, expandedDirs) {
        flattenTree(visibleTreeNodes, expandedDirs, depth = 0)
    }

    Column(
        modifier = modifier
            .background(LocalPocketColors.current.Elevated)
            .testTag("notesBrowser.treePane"),
    ) {
        // ---- Header (hidden inside wide tablet shell unified toolbar) ----
        if (!embeddedInWideShell) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .height(52.dp)
                    .background(LocalPocketColors.current.Background)
                    .padding(horizontal = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(2.dp),
            ) {
                if (showBackButton && onBack != null) {
                    IconButton(
                        onClick = onBack,
                        modifier = Modifier.testTag("notesBrowser.backButton"),
                    ) {
                        Icon(
                            imageVector = Icons.AutoMirrored.Rounded.ArrowBack,
                            contentDescription = "Back to Home",
                            tint = LocalPocketColors.current.Text,
                        )
                    }
                }
                if (showCollapseSidebarButton && onToggleSidebar != null) {
                    IconButton(
                        onClick = onToggleSidebar,
                        modifier = Modifier.testTag("notesBrowser.toggleSidebarButton"),
                    ) {
                        Icon(
                            imageVector = Icons.AutoMirrored.Rounded.MenuOpen,
                            contentDescription = "Hide folder tree",
                            tint = LocalPocketColors.current.Text,
                        )
                    }
                }
                Icon(
                    imageVector = Icons.AutoMirrored.Rounded.MenuBook,
                    contentDescription = null,
                    tint = LocalPocketColors.current.Accent,
                    modifier = Modifier.padding(start = 4.dp).size(18.dp),
                )
                Spacer(Modifier.width(6.dp))
                Text(
                    text = vaultName,
                    style = MaterialTheme.typography.titleSmall,
                    fontWeight = FontWeight.SemiBold,
                    color = LocalPocketColors.current.Text,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                if (onOpenImportTriage != null) {
                    IconButton(
                        onClick = onOpenImportTriage,
                        modifier = Modifier.testTag("notesBrowser.importTriageButton"),
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.Inbox,
                            contentDescription = "Import Triage Queue",
                            tint = LocalPocketColors.current.Text,
                        )
                    }
                }
                IconButton(
                    onClick = onStartFlashcardStudy,
                    modifier = Modifier.testTag("notesBrowser.studyButton"),
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Style,
                        contentDescription = "Flashcard Study Mode",
                        tint = LocalPocketColors.current.Accent,
                    )
                }
                IconButton(
                    onClick = onOpenFullWeb,
                    modifier = Modifier.testTag("notesBrowser.openFullWebButton"),
                ) {
                    Icon(
                        imageVector = Icons.Rounded.EditNote,
                        contentDescription = "Open Full Editor / Ink",
                        tint = LocalPocketColors.current.Text,
                    )
                }
                IconButton(
                    onClick = onRefresh,
                    modifier = Modifier.testTag("notesBrowser.refreshButton"),
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Refresh,
                        contentDescription = "Refresh vault",
                        tint = LocalPocketColors.current.TextDim,
                    )
                }
            }
            HorizontalDivider(color = LocalPocketColors.current.Border)
        }

        if (outsideDraftEditorState != null && onResumeOutsideDraft != null && onDiscardOutsideDraft != null) {
            NativeUnsavedDraftBanner(
                editorState = outsideDraftEditorState,
                onResume = onResumeOutsideDraft,
                onDiscardConfirmed = onDiscardOutsideDraft,
                modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp),
            )
        }

        // ---- PA-458: Today, Quick Switcher, Files|Tags Switcher & Git Sync Pill ----
        NotesPkmQuickActionsStrip(
            uiState = uiState,
            isOnline = isOnline,
            isLocked = isLocked,
            onOpenTodayDailyNote = onOpenTodayDailyNote,
            onOpenQuickSwitcher = onOpenQuickSwitcher,
            onSelectSidebarMode = onSelectSidebarMode,
            onTapGitSyncPill = onTapGitSyncPill,
            onSyncNow = onSyncNow,
            onHaptic = onHaptic,
        )

        // ---- PA-459: Embedded Vault AI Chat, Vault Health & Vault Settings ----
        NotesTier2ActionsRow(
            isOnline = isOnline,
            isOfflineMode = uiState.isOfflineMode,
            isVaultChatOpen = isVaultChatOpen,
            onToggleVaultChat = onToggleVaultChat,
            onOpenVaultHealth = onOpenVaultHealth,
            onOpenVaultSettings = onOpenVaultSettings,
            onHaptic = onHaptic,
        )

        if (uiState.sidebarMode == NativeNotesSidebarMode.TAGS) {
            NotesTagsTreeView(
                nodes = uiState.filteredTagTree,
                totalTagCount = uiState.vaultTags.size,
                filterQuery = uiState.tagFilterQuery,
                sortMode = uiState.tagSortMode,
                selectedTag = uiState.selectedTagFilter,
                matchingPaths = uiState.selectedTagMatchingPaths,
                activeDocumentPath = selectedPath,
                isLoadingTags = uiState.isLoadingTags,
                isLoadingMatches = uiState.isLoadingTagMatches,
                errorMessage = uiState.tagsErrorMessage,
                onFilterQueryChange = onTagFilterQueryChange,
                onToggleSortMode = onToggleTagSortMode,
                onSelectTag = onSelectTag,
                onClearTag = onClearTag,
                onOpenNotePath = onSelectPath,
                modifier = Modifier.weight(1f).fillMaxWidth(),
            )
        } else {
        // ---- Search Bar ----
        OutlinedTextField(
            value = uiState.searchQuery,
            onValueChange = onSearchChange,
            placeholder = { Text("Search notes…", style = MaterialTheme.typography.bodySmall) },
            leadingIcon = {
                Icon(Icons.Rounded.Search, contentDescription = null, modifier = Modifier.size(18.dp))
            },
            trailingIcon = {
                if (uiState.isSearchingOnline) {
                    CircularProgressIndicator(modifier = Modifier.size(16.dp), strokeWidth = 2.dp)
                } else if (uiState.searchQuery.isNotEmpty()) {
                    IconButton(onClick = { onSearchChange("") }, modifier = Modifier.size(28.dp)) {
                        Icon(Icons.Rounded.Close, contentDescription = "Clear search", modifier = Modifier.size(16.dp))
                    }
                }
            },
            singleLine = true,
            textStyle = MaterialTheme.typography.bodySmall.copy(color = LocalPocketColors.current.Text),
            colors = OutlinedTextFieldDefaults.colors(
                focusedContainerColor = LocalPocketColors.current.Background,
                unfocusedContainerColor = LocalPocketColors.current.Background,
                focusedBorderColor = LocalPocketColors.current.Accent,
                unfocusedBorderColor = LocalPocketColors.current.Border,
            ),
            shape = RoundedCornerShape(10.dp),
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 10.dp, vertical = 8.dp)
                .testTag("notesBrowser.searchField"),
        )

        NotesBrowserActionBar(
            selectedFilter = uiState.treeFilter,
            starredCount = uiState.starredCount,
            pinnedCount = uiState.pinnedCount,
            sseState = uiState.sseState,
            isOffline = uiState.isOfflineMode,
            isMutating = uiState.isMutatingVault,
            onSelectFilter = onSelectFilter,
            onNewNote = { onNewNote(null) },
            onNewFolder = { onNewFolder(null) },
            onOpenTrash = onOpenTrash,
            onHaptic = onHaptic,
        )

        uiState.undoToast?.let { toast ->
            NotesUndoToastBanner(
                toast = toast,
                isBusy = uiState.isMutatingVault,
                onUndo = onUndoLastChange,
                onDismiss = onDismissUndoToast,
            )
        }

        val treeError = uiState.errorMessage
        val treeStatus = uiState.statusBannerMessage
        if (treeError != null && uiState.activeDocument == null) {
            NotesStatusBanner(
                icon = Icons.Rounded.ErrorOutline,
                tint = LocalPocketColors.current.Danger,
                background = LocalPocketColors.current.Danger.copy(alpha = 0.10f),
                text = treeError,
                onDismiss = onDismissBanners,
            )
        } else if (treeStatus != null && uiState.activeDocument == null) {
            NotesStatusBanner(
                icon = if (uiState.isOfflineMode) Icons.Rounded.CloudOff else Icons.Rounded.Info,
                tint = if (uiState.isOfflineMode) LocalPocketColors.current.Warn else LocalPocketColors.current.Accent,
                background = if (uiState.isOfflineMode) {
                    LocalPocketColors.current.Warn.copy(alpha = 0.10f)
                } else {
                    LocalPocketColors.current.Accent.copy(alpha = 0.08f)
                },
                text = treeStatus,
                onDismiss = onDismissBanners,
            )
        }

        // ---- Tree or Search Results ----
        Box(modifier = Modifier.weight(1f).fillMaxWidth()) {
            when {
                uiState.isLoadingTree && uiState.treeNodes.isEmpty() -> {
                    Column(
                        modifier = Modifier.fillMaxSize(),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.Center,
                    ) {
                        CircularProgressIndicator(modifier = Modifier.size(28.dp), color = LocalPocketColors.current.Accent)
                        Spacer(Modifier.height(10.dp))
                        Text("Loading vault…", style = MaterialTheme.typography.bodySmall, color = LocalPocketColors.current.TextDim)
                    }
                }

                uiState.searchQuery.isNotBlank() -> {
                    val results = uiState.mergedSearchResults
                    if (results.isEmpty() && !uiState.isSearchingOnline) {
                        Box(modifier = Modifier.fillMaxSize().padding(24.dp), contentAlignment = Alignment.Center) {
                            Text(
                                text = "No matching notes.",
                                style = MaterialTheme.typography.bodySmall,
                                color = LocalPocketColors.current.TextDim,
                            )
                        }
                    } else {
                        LazyColumn(
                            contentPadding = PaddingValues(horizontal = 8.dp, vertical = 4.dp),
                            verticalArrangement = Arrangement.spacedBy(4.dp),
                            modifier = Modifier.fillMaxSize(),
                        ) {
                            items(results, key = { it.id }) { hit ->
                                SearchResultRow(hit = hit, onClick = { onSelectPath(hit.path) })
                            }
                        }
                    }
                }

                flattened.isEmpty() -> {
                    if (uiState.treeFilter != NativeVaultTreeFilter.ALL) {
                        Column(
                            modifier = Modifier.fillMaxSize().padding(24.dp),
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.Center,
                        ) {
                            Text(
                                text = if (uiState.treeFilter == NativeVaultTreeFilter.STARRED) {
                                    "No starred notes yet"
                                } else {
                                    "No pinned notes yet"
                                },
                                style = MaterialTheme.typography.titleSmall,
                                color = LocalPocketColors.current.Text,
                            )
                            Spacer(Modifier.height(10.dp))
                            OutlinedButton(
                                onClick = { onSelectFilter(NativeVaultTreeFilter.ALL) },
                                shape = RoundedCornerShape(10.dp),
                                modifier = Modifier.heightIn(min = 48.dp),
                            ) {
                                Text("Show All Notes", color = LocalPocketColors.current.Accent)
                            }
                        }
                    } else {
                        EmptyVaultTreeColumn(
                            isOffline = uiState.isOfflineMode,
                            onOpenFullWeb = onOpenFullWeb,
                        )
                    }
                }

                else -> {
                    LazyColumn(
                        contentPadding = PaddingValues(horizontal = 8.dp, vertical = 4.dp),
                        verticalArrangement = Arrangement.spacedBy(2.dp),
                        modifier = Modifier.fillMaxSize(),
                    ) {
                        items(flattened, key = { it.node.id }) { row ->
                            TreeNodeRow(
                                row = row,
                                isSelected = !row.node.isDir && row.node.path == selectedPath,
                                isOffline = uiState.isOfflineMode,
                                onClick = {
                                    if (row.node.isDir) {
                                        onToggleDir(row.node.path)
                                    } else {
                                        onSelectPath(row.node.path)
                                    }
                                },
                                onNewNoteInFolder = { onNewNote(it) },
                                onNewSubfolder = { onNewFolder(it) },
                                onTogglePin = onTogglePin,
                                onToggleStar = onToggleStar,
                                onRename = onRenameNode,
                                onDelete = onDeleteNode,
                                onOpenFullWeb = onOpenEntryFullWeb,
                            )
                        }
                    }
                }
            }
        }

        }

        if (showBottomQuickAppend) {
            HorizontalDivider(color = LocalPocketColors.current.Border)
            QuickAppendBulletBar(
                draft = uiState.quickAppendDraft,
                isSubmitting = uiState.isAppendingQuickNote,
                isOffline = uiState.isOfflineMode,
                isLocked = isLocked,
                audioFocusManager = audioFocusManager,
                onDraftChange = onQuickAppendDraftChange,
                onSubmit = onSubmitQuickAppend,
                onHaptic = onHaptic,
            )
        }
    }
}

@Composable
private fun EmptyVaultTreeColumn(
    isOffline: Boolean,
    onOpenFullWeb: () -> Unit,
) {
    Column(
        modifier = Modifier.fillMaxSize().padding(24.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.Center,
    ) {
        Icon(
            imageVector = if (isOffline) Icons.Rounded.CloudOff else Icons.AutoMirrored.Rounded.MenuBook,
            contentDescription = null,
            tint = LocalPocketColors.current.TextDim,
            modifier = Modifier.size(34.dp),
        )
        Spacer(Modifier.height(8.dp))
        Text(
            text = if (isOffline) "No cached notes available" else "No notes in this vault yet",
            style = MaterialTheme.typography.titleSmall,
            color = LocalPocketColors.current.Text,
        )
        if (!isOffline) {
            Spacer(Modifier.height(10.dp))
            OutlinedButton(onClick = onOpenFullWeb, shape = RoundedCornerShape(10.dp)) {
                Text("Open Full Editor / Ink", color = LocalPocketColors.current.Accent)
            }
        }
    }
}

@Composable
private fun TreeNodeRow(
    row: FlattenedTreeRow,
    isSelected: Boolean,
    isOffline: Boolean,
    onClick: () -> Unit,
    onNewNoteInFolder: (String) -> Unit,
    onNewSubfolder: (String) -> Unit,
    onTogglePin: (String) -> Unit,
    onToggleStar: (String) -> Unit,
    onRename: (NativeVaultTreeNode) -> Unit,
    onDelete: (NativeVaultTreeNode) -> Unit,
    onOpenFullWeb: (String) -> Unit,
) {
    val node = row.node
    val entry = node.entry
    val icon = when {
        node.isDir -> if (row.isExpanded) Icons.Rounded.FolderOpen else Icons.Rounded.Folder
        NativeNotesPathPolicy.prefersFullWebEditor(node.path) && !NativeNotesPathPolicy.isImagePath(node.path) ->
            Icons.Rounded.Brush
        NativeNotesPathPolicy.isImagePath(node.path) -> Icons.Rounded.Image
        else -> Icons.Rounded.Description
    }
    val iconTint = when {
        isSelected -> LocalPocketColors.current.Accent
        node.isDir -> LocalPocketColors.current.Warn
        else -> LocalPocketColors.current.TextDim
    }

    Row(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = 48.dp)
            .clip(RoundedCornerShape(8.dp))
            .background(if (isSelected) LocalPocketColors.current.Accent.copy(alpha = 0.12f) else Color.Transparent)
            .clickable(onClick = onClick)
            .padding(
                start = (8 + row.depth * 16).dp,
                end = 0.dp,
                top = 4.dp,
                bottom = 4.dp,
            )
            .testTag("notesBrowser.entry.${node.path}"),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        if (node.isDir) {
            Icon(
                imageVector = if (row.isExpanded) Icons.Rounded.ExpandMore else Icons.Rounded.ChevronRight,
                contentDescription = null,
                tint = LocalPocketColors.current.TextDim,
                modifier = Modifier.size(16.dp),
            )
        } else {
            Spacer(Modifier.width(16.dp))
        }
        Icon(imageVector = icon, contentDescription = null, tint = iconTint, modifier = Modifier.size(17.dp))
        Text(
            text = entry?.displayTitle ?: node.name,
            style = MaterialTheme.typography.bodySmall,
            fontWeight = if (isSelected || node.isDir) FontWeight.SemiBold else FontWeight.Normal,
            color = if (isSelected) LocalPocketColors.current.Accent else LocalPocketColors.current.Text,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f),
        )
        if (entry?.pinned == true) {
            Icon(Icons.Rounded.PushPin, contentDescription = "Pinned", tint = LocalPocketColors.current.Accent, modifier = Modifier.size(13.dp))
        }
        if (entry?.starred == true) {
            Icon(Icons.Rounded.Star, contentDescription = "Starred", tint = LocalPocketColors.current.Warn, modifier = Modifier.size(13.dp))
        }
        NotesTreeRowOverflowMenu(
            node = node,
            isOffline = isOffline,
            onNewNoteInFolder = onNewNoteInFolder,
            onNewSubfolder = onNewSubfolder,
            onTogglePin = onTogglePin,
            onToggleStar = onToggleStar,
            onRename = onRename,
            onDelete = onDelete,
            onOpenFullWeb = onOpenFullWeb,
        )
    }
}

@Composable
private fun SearchResultRow(
    hit: NativeNoteSearchResult,
    onClick: () -> Unit,
) {
    Surface(
        shape = RoundedCornerShape(10.dp),
        color = LocalPocketColors.current.Background,
        border = BorderStroke(1.dp, LocalPocketColors.current.Border),
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(10.dp))
            .clickable(onClick = onClick)
            .testTag("notesBrowser.searchHit.${hit.path}"),
    ) {
        Column(
            modifier = Modifier.padding(horizontal = 10.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(
                    text = hit.title,
                    style = MaterialTheme.typography.bodySmall,
                    fontWeight = FontWeight.SemiBold,
                    color = LocalPocketColors.current.Text,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                hit.location?.takeIf { it.isNotBlank() }?.let { loc ->
                    Text(
                        text = loc,
                        style = MaterialTheme.typography.labelSmall,
                        color = LocalPocketColors.current.Accent,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
            Text(
                text = hit.path,
                style = MaterialTheme.typography.labelSmall,
                fontFamily = FontFamily.Monospace,
                color = LocalPocketColors.current.TextDim,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            if (hit.snippet.isNotBlank()) {
                Text(
                    text = hit.snippet,
                    style = MaterialTheme.typography.labelSmall,
                    color = LocalPocketColors.current.Text.copy(alpha = 0.8f),
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
    }
}

@Composable
private fun EmptyNoteReaderPlaceholder(
    vaultName: String,
    showSidebarToggle: Boolean = false,
    onToggleSidebar: (() -> Unit)? = null,
    onStartFlashcardStudy: () -> Unit,
    onOpenImportTriage: (() -> Unit)? = null,
    outsideDraftEditorState: NativeNoteEditorUiState? = null,
    onResumeOutsideDraft: (() -> Unit)? = null,
    onDiscardOutsideDraft: (() -> Unit)? = null,
    onOpenFullWeb: () -> Unit,
) {
    Box(modifier = Modifier.fillMaxSize()) {
        if (showSidebarToggle && onToggleSidebar != null) {
            IconButton(
                onClick = onToggleSidebar,
                modifier = Modifier
                    .align(Alignment.TopStart)
                    .padding(6.dp)
                    .testTag("notesBrowser.showSidebarButton"),
            ) {
                Icon(
                    imageVector = Icons.Rounded.Menu,
                    contentDescription = "Show folder tree",
                    tint = LocalPocketColors.current.Text,
                )
            }
        }
        Column(
            modifier = Modifier.fillMaxSize().padding(32.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.Center,
        ) {
            Icon(
                imageVector = Icons.AutoMirrored.Rounded.MenuBook,
                contentDescription = null,
                tint = LocalPocketColors.current.Accent,
                modifier = Modifier.size(44.dp),
            )
            Spacer(Modifier.height(12.dp))
            Text(
                text = vaultName,
                style = MaterialTheme.typography.titleMedium,
                fontWeight = FontWeight.SemiBold,
                color = LocalPocketColors.current.Text,
            )
            Spacer(Modifier.height(6.dp))
            Text(
                text = "Pick a note on the left for instant light-mode reading, live checkboxes, and wikilinks — or launch Flashcard Study Mode.",
                style = MaterialTheme.typography.bodySmall,
                color = LocalPocketColors.current.TextDim,
            )
            Spacer(Modifier.height(16.dp))
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                Button(
                    onClick = onStartFlashcardStudy,
                    shape = RoundedCornerShape(10.dp),
                    colors = ButtonDefaults.buttonColors(containerColor = LocalPocketColors.current.Accent),
                ) {
                    Icon(Icons.Rounded.Style, contentDescription = null, modifier = Modifier.size(16.dp))
                    Spacer(Modifier.width(6.dp))
                    Text("Study Flashcards", color = Color.White)
                }
                OutlinedButton(onClick = onOpenFullWeb, shape = RoundedCornerShape(10.dp)) {
                    Icon(Icons.Rounded.EditNote, contentDescription = null, tint = LocalPocketColors.current.Accent, modifier = Modifier.size(16.dp))
                    Spacer(Modifier.width(6.dp))
                    Text("Full Editor / Ink", color = LocalPocketColors.current.Accent)
                }
            }
        }
    }
}

private fun flattenTree(
    nodes: List<NativeVaultTreeNode>,
    expandedDirs: Set<String>,
    depth: Int,
): List<FlattenedTreeRow> {
    val out = ArrayList<FlattenedTreeRow>()
    for (node in nodes) {
        val expanded = node.isDir && node.path in expandedDirs
        out.add(FlattenedTreeRow(node = node, depth = depth, isExpanded = expanded))
        if (expanded && node.children.isNotEmpty()) {
            out.addAll(flattenTree(node.children, expandedDirs, depth + 1))
        }
    }
    return out
}
