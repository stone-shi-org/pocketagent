package com.shifamily.pocketagent.ui.notes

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
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
import androidx.compose.material.icons.automirrored.rounded.MenuBook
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
import androidx.compose.material.icons.rounded.Info
import androidx.compose.material.icons.rounded.PushPin
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material.icons.rounded.Search
import androidx.compose.material.icons.rounded.Star
import androidx.compose.material.icons.rounded.Style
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
import androidx.compose.material3.VerticalDivider
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.shifamily.pocketagent.audio.AudioFocusManager
import com.shifamily.pocketagent.capture.CaptureQueueCoordinator
import com.shifamily.pocketagent.core.FastPathRouteBuilder
import com.shifamily.pocketagent.core.NativeHapticStyle
import com.shifamily.pocketagent.core.NativeNoteSearchResult
import com.shifamily.pocketagent.core.NativeNotesBrowserStore
import com.shifamily.pocketagent.core.NativeNotesPathPolicy
import com.shifamily.pocketagent.core.NativeNotesUiState
import com.shifamily.pocketagent.core.NativeVaultTreeNode
import com.shifamily.pocketagent.core.ResolvedNativeWikilink
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.ui.theme.PocketColors
import kotlinx.coroutines.launch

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
    showBackButton: Boolean = false,
    audioFocusManager: AudioFocusManager? = null,
    onBack: (() -> Unit)? = null,
    onOpenFullWebView: (hashRoute: String) -> Unit,
    onStartFlashcardStudy: (vaultId: String, vaultName: String, hostId: String?, focusPath: String?) -> Unit,
    onShareRouteQr: ((hashRoute: String) -> Unit)? = null,
    showSummarizeAction: Boolean = false,
    onSummarizeNote: ((text: String, sourceTitle: String) -> Unit)? = null,
    onHaptic: (NativeHapticStyle) -> Unit = {},
    modifier: Modifier = Modifier,
) {
    if (isLocked) return

    val uiState by notesStore.state.collectAsState()
    val scope = rememberCoroutineScope()
    var expandedDirs by remember(vaultId, hostId) { mutableStateOf<Set<String>>(emptySet()) }

    LaunchedEffect(profile.id, vaultId, hostId, initialNotePath, isLocked) {
        if (!isLocked) {
            notesStore.openVault(
                profile = profile,
                vaultId = vaultId,
                vaultName = vaultName,
                hostId = hostId,
                initialNotePath = initialNotePath,
                isOnline = isOnline,
            )
            if (!initialNotePath.isNullOrBlank()) {
                expandedDirs = expandedDirs + ancestorDirs(initialNotePath)
            }
        }
    }

    // Auto-expand top-level folders when a vault has at most 2 folders so files are immediately visible.
    LaunchedEffect(uiState.treeNodes) {
        if (expandedDirs.isEmpty()) {
            val topDirs = uiState.treeNodes.filter { it.isDir }
            if (topDirs.size in 1..2) {
                expandedDirs = topDirs.map { it.path }.toSet()
            }
        }
    }

    fun openEntry(path: String) {
        onHaptic(NativeHapticStyle.LIGHT)
        if (NativeNotesPathPolicy.prefersFullWebEditor(path)) {
            onOpenFullWebView(
                FastPathRouteBuilder.notesDocumentHash(vaultId = vaultId, notePath = path, hostId = hostId),
            )
        } else {
            scope.launch {
                notesStore.openNote(profile = profile, path = path, pushHistory = false, isOnline = isOnline)
            }
        }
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

    BoxWithConstraints(
        modifier = modifier
            .fillMaxSize()
            .background(PocketColors.Background)
            .testTag("notesBrowser.container"),
    ) {
        val isDualPane = maxWidth >= 680.dp
        val activeDoc = uiState.activeDocument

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
                onHaptic = onHaptic,
            )
            return@BoxWithConstraints
        }

        Row(modifier = Modifier.fillMaxSize()) {
            NotesTreeSidebarPane(
                vaultName = activeVaultName,
                uiState = uiState,
                expandedDirs = expandedDirs,
                selectedPath = activeDoc?.path,
                showBackButton = showBackButton,
                isLocked = isLocked,
                showBottomQuickAppend = !isDualPane || activeDoc == null,
                audioFocusManager = audioFocusManager,
                onBack = onBack,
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
                onSearchChange = { q ->
                    notesStore.updateSearchQuery(q)
                    notesStore.scheduleOnlineSearch(profile = profile, isOnline = isOnline, coroutineScope = scope)
                },
                onToggleDir = { dirPath ->
                    expandedDirs = if (dirPath in expandedDirs) expandedDirs - dirPath else expandedDirs + dirPath
                },
                onSelectPath = ::openEntry,
                onQuickAppendDraftChange = { notesStore.updateQuickAppendDraft(it) },
                onSubmitQuickAppend = ::submitQuickAppend,
                onDismissBanners = { notesStore.dismissBanners() },
                onHaptic = onHaptic,
                modifier = if (isDualPane) {
                    Modifier.width(300.dp).fillMaxHeight()
                } else {
                    Modifier.fillMaxSize()
                },
            )

            if (isDualPane) {
                VerticalDivider(color = PocketColors.Border)
                Box(modifier = Modifier.weight(1f).fillMaxHeight()) {
                    if (activeDoc != null) {
                        NativeNoteReaderScreen(
                            document = activeDoc,
                            uiState = uiState,
                            showBackButton = false,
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
                            onHaptic = onHaptic,
                        )
                    } else {
                        EmptyNoteReaderPlaceholder(
                            vaultName = activeVaultName,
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
        }
    }
}

@Composable
private fun NotesTreeSidebarPane(
    vaultName: String,
    uiState: NativeNotesUiState,
    expandedDirs: Set<String>,
    selectedPath: String?,
    showBackButton: Boolean,
    isLocked: Boolean,
    showBottomQuickAppend: Boolean,
    audioFocusManager: AudioFocusManager?,
    onBack: (() -> Unit)?,
    onRefresh: () -> Unit,
    onOpenFullWeb: () -> Unit,
    onStartFlashcardStudy: () -> Unit,
    onSearchChange: (String) -> Unit,
    onToggleDir: (String) -> Unit,
    onSelectPath: (String) -> Unit,
    onQuickAppendDraftChange: (String) -> Unit,
    onSubmitQuickAppend: () -> Unit,
    onDismissBanners: () -> Unit,
    onHaptic: (NativeHapticStyle) -> Unit,
    modifier: Modifier = Modifier,
) {
    val flattened = remember(uiState.treeNodes, expandedDirs) {
        flattenTree(uiState.treeNodes, expandedDirs, depth = 0)
    }

    Column(
        modifier = modifier
            .background(PocketColors.Elevated)
            .testTag("notesBrowser.treePane"),
    ) {
        // ---- Header ----
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .height(52.dp)
                .background(PocketColors.Background)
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
                        tint = PocketColors.Text,
                    )
                }
            }
            Icon(
                imageVector = Icons.AutoMirrored.Rounded.MenuBook,
                contentDescription = null,
                tint = PocketColors.Accent,
                modifier = Modifier.padding(start = 4.dp).size(18.dp),
            )
            Spacer(Modifier.width(6.dp))
            Text(
                text = vaultName,
                style = MaterialTheme.typography.titleSmall,
                fontWeight = FontWeight.SemiBold,
                color = PocketColors.Text,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
            IconButton(
                onClick = onStartFlashcardStudy,
                modifier = Modifier.testTag("notesBrowser.studyButton"),
            ) {
                Icon(
                    imageVector = Icons.Rounded.Style,
                    contentDescription = "Flashcard Study Mode",
                    tint = PocketColors.Accent,
                )
            }
            IconButton(
                onClick = onOpenFullWeb,
                modifier = Modifier.testTag("notesBrowser.openFullWebButton"),
            ) {
                Icon(
                    imageVector = Icons.Rounded.EditNote,
                    contentDescription = "Open Full Editor / Ink",
                    tint = PocketColors.Text,
                )
            }
            IconButton(
                onClick = onRefresh,
                modifier = Modifier.testTag("notesBrowser.refreshButton"),
            ) {
                Icon(
                    imageVector = Icons.Rounded.Refresh,
                    contentDescription = "Refresh vault",
                    tint = PocketColors.TextDim,
                )
            }
        }
        HorizontalDivider(color = PocketColors.Border)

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
            textStyle = MaterialTheme.typography.bodySmall.copy(color = PocketColors.Text),
            colors = OutlinedTextFieldDefaults.colors(
                focusedContainerColor = PocketColors.Background,
                unfocusedContainerColor = PocketColors.Background,
                focusedBorderColor = PocketColors.Accent,
                unfocusedBorderColor = PocketColors.Border,
            ),
            shape = RoundedCornerShape(10.dp),
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 10.dp, vertical = 8.dp)
                .testTag("notesBrowser.searchField"),
        )

        val treeError = uiState.errorMessage
        val treeStatus = uiState.statusBannerMessage
        if (treeError != null && uiState.activeDocument == null) {
            NotesStatusBanner(
                icon = Icons.Rounded.ErrorOutline,
                tint = PocketColors.Danger,
                background = PocketColors.Danger.copy(alpha = 0.10f),
                text = treeError,
                onDismiss = onDismissBanners,
            )
        } else if (treeStatus != null && uiState.activeDocument == null) {
            NotesStatusBanner(
                icon = if (uiState.isOfflineMode) Icons.Rounded.CloudOff else Icons.Rounded.Info,
                tint = if (uiState.isOfflineMode) PocketColors.Warn else PocketColors.Accent,
                background = if (uiState.isOfflineMode) {
                    PocketColors.Warn.copy(alpha = 0.10f)
                } else {
                    PocketColors.Accent.copy(alpha = 0.08f)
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
                        CircularProgressIndicator(modifier = Modifier.size(28.dp), color = PocketColors.Accent)
                        Spacer(Modifier.height(10.dp))
                        Text("Loading vault…", style = MaterialTheme.typography.bodySmall, color = PocketColors.TextDim)
                    }
                }

                uiState.searchQuery.isNotBlank() -> {
                    val results = uiState.mergedSearchResults
                    if (results.isEmpty() && !uiState.isSearchingOnline) {
                        Box(modifier = Modifier.fillMaxSize().padding(24.dp), contentAlignment = Alignment.Center) {
                            Text(
                                text = "No matching notes.",
                                style = MaterialTheme.typography.bodySmall,
                                color = PocketColors.TextDim,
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
                    EmptyVaultTreeColumn(
                        isOffline = uiState.isOfflineMode,
                        onOpenFullWeb = onOpenFullWeb,
                    )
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
                                onClick = {
                                    if (row.node.isDir) {
                                        onToggleDir(row.node.path)
                                    } else {
                                        onSelectPath(row.node.path)
                                    }
                                },
                            )
                        }
                    }
                }
            }
        }

        if (showBottomQuickAppend) {
            HorizontalDivider(color = PocketColors.Border)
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
            tint = PocketColors.TextDim,
            modifier = Modifier.size(34.dp),
        )
        Spacer(Modifier.height(8.dp))
        Text(
            text = if (isOffline) "No cached notes available" else "No notes in this vault yet",
            style = MaterialTheme.typography.titleSmall,
            color = PocketColors.Text,
        )
        if (!isOffline) {
            Spacer(Modifier.height(10.dp))
            OutlinedButton(onClick = onOpenFullWeb, shape = RoundedCornerShape(10.dp)) {
                Text("Open Full Editor / Ink", color = PocketColors.Accent)
            }
        }
    }
}

@Composable
private fun TreeNodeRow(
    row: FlattenedTreeRow,
    isSelected: Boolean,
    onClick: () -> Unit,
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
        isSelected -> PocketColors.Accent
        node.isDir -> PocketColors.Warn
        else -> PocketColors.TextDim
    }

    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(8.dp))
            .background(if (isSelected) PocketColors.Accent.copy(alpha = 0.12f) else Color.Transparent)
            .clickable(onClick = onClick)
            .padding(
                start = (8 + row.depth * 16).dp,
                end = 8.dp,
                top = 7.dp,
                bottom = 7.dp,
            )
            .testTag("notesBrowser.entry.${node.path}"),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        if (node.isDir) {
            Icon(
                imageVector = if (row.isExpanded) Icons.Rounded.ExpandMore else Icons.Rounded.ChevronRight,
                contentDescription = null,
                tint = PocketColors.TextDim,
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
            color = if (isSelected) PocketColors.Accent else PocketColors.Text,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f),
        )
        if (entry?.pinned == true) {
            Icon(Icons.Rounded.PushPin, contentDescription = "Pinned", tint = PocketColors.Accent, modifier = Modifier.size(13.dp))
        }
        if (entry?.starred == true) {
            Icon(Icons.Rounded.Star, contentDescription = "Starred", tint = PocketColors.Warn, modifier = Modifier.size(13.dp))
        }
    }
}

@Composable
private fun SearchResultRow(
    hit: NativeNoteSearchResult,
    onClick: () -> Unit,
) {
    Surface(
        shape = RoundedCornerShape(10.dp),
        color = PocketColors.Background,
        border = BorderStroke(1.dp, PocketColors.Border),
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
                    color = PocketColors.Text,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                hit.location?.takeIf { it.isNotBlank() }?.let { loc ->
                    Text(
                        text = loc,
                        style = MaterialTheme.typography.labelSmall,
                        color = PocketColors.Accent,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
            Text(
                text = hit.path,
                style = MaterialTheme.typography.labelSmall,
                fontFamily = FontFamily.Monospace,
                color = PocketColors.TextDim,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            if (hit.snippet.isNotBlank()) {
                Text(
                    text = hit.snippet,
                    style = MaterialTheme.typography.labelSmall,
                    color = PocketColors.Text.copy(alpha = 0.8f),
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
    onStartFlashcardStudy: () -> Unit,
    onOpenFullWeb: () -> Unit,
) {
    Column(
        modifier = Modifier.fillMaxSize().padding(32.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.Center,
    ) {
        Icon(
            imageVector = Icons.AutoMirrored.Rounded.MenuBook,
            contentDescription = null,
            tint = PocketColors.Accent,
            modifier = Modifier.size(44.dp),
        )
        Spacer(Modifier.height(12.dp))
        Text(
            text = vaultName,
            style = MaterialTheme.typography.titleMedium,
            fontWeight = FontWeight.SemiBold,
            color = PocketColors.Text,
        )
        Spacer(Modifier.height(6.dp))
        Text(
            text = "Pick a note on the left for instant light-mode reading, live checkboxes, and wikilinks — or launch Flashcard Study Mode.",
            style = MaterialTheme.typography.bodySmall,
            color = PocketColors.TextDim,
        )
        Spacer(Modifier.height(16.dp))
        Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            Button(
                onClick = onStartFlashcardStudy,
                shape = RoundedCornerShape(10.dp),
                colors = ButtonDefaults.buttonColors(containerColor = PocketColors.Accent),
            ) {
                Icon(Icons.Rounded.Style, contentDescription = null, modifier = Modifier.size(16.dp))
                Spacer(Modifier.width(6.dp))
                Text("Study Flashcards", color = Color.White)
            }
            OutlinedButton(onClick = onOpenFullWeb, shape = RoundedCornerShape(10.dp)) {
                Icon(Icons.Rounded.EditNote, contentDescription = null, tint = PocketColors.Accent, modifier = Modifier.size(16.dp))
                Spacer(Modifier.width(6.dp))
                Text("Full Editor / Ink", color = PocketColors.Accent)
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

private fun ancestorDirs(path: String): Set<String> {
    val parts = path.split('/')
    if (parts.size <= 1) return emptySet()
    val dirs = LinkedHashSet<String>()
    var prefix = ""
    for (i in 0 until parts.lastIndex) {
        prefix = if (prefix.isEmpty()) parts[i] else "$prefix/${parts[i]}"
        dirs.add(prefix)
    }
    return dirs
}
