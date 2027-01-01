package com.shifamily.pocketagent.ui.diff

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.Chat
import androidx.compose.material.icons.automirrored.rounded.InsertDriveFile
import androidx.compose.material.icons.automirrored.rounded.NoteAdd
import androidx.compose.material.icons.rounded.AutoAwesome
import androidx.compose.material.icons.rounded.CheckCircle
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.ContentCopy
import androidx.compose.material.icons.rounded.ContentCut
import androidx.compose.material.icons.rounded.Description
import androidx.compose.material.icons.rounded.FolderOpen
import androidx.compose.material.icons.rounded.FolderZip
import androidx.compose.material.icons.rounded.KeyboardArrowDown
import androidx.compose.material.icons.rounded.KeyboardArrowUp
import androidx.compose.material.icons.rounded.Lock
import androidx.compose.material.icons.rounded.QrCode2
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material.icons.rounded.ViewColumn
import androidx.compose.material.icons.rounded.ViewStream
import androidx.compose.material.icons.rounded.WarningAmber
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.SegmentedButton
import androidx.compose.material3.SegmentedButtonDefaults
import androidx.compose.material3.SingleChoiceSegmentedButtonRow
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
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
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.shifamily.pocketagent.core.AppLockPolicy
import com.shifamily.pocketagent.core.DiffViewerArtifactItem
import com.shifamily.pocketagent.core.DiffViewerAskAgentDeliveryOutcome
import com.shifamily.pocketagent.core.DiffViewerAskAgentPayload
import com.shifamily.pocketagent.core.DiffViewerOpenRequest
import com.shifamily.pocketagent.core.DiffViewerStore
import com.shifamily.pocketagent.core.DiffViewerTab
import com.shifamily.pocketagent.core.DiffViewerTargetKind
import com.shifamily.pocketagent.core.FileBrowserOpenRequest
import com.shifamily.pocketagent.core.GitDiffDocument
import com.shifamily.pocketagent.core.GitDiffFile
import com.shifamily.pocketagent.core.GitDiffFileChangeKind
import com.shifamily.pocketagent.core.GitDiffHunk
import com.shifamily.pocketagent.core.GitDiffLine
import com.shifamily.pocketagent.core.GitDiffLineKind
import com.shifamily.pocketagent.core.GitDiffPromptFormatter
import com.shifamily.pocketagent.core.HostColorBadgeInfo
import com.shifamily.pocketagent.core.NativeHapticStyle
import com.shifamily.pocketagent.core.Origin
import com.shifamily.pocketagent.core.OriginGuard
import com.shifamily.pocketagent.core.QuickLookMimeAllowlist
import com.shifamily.pocketagent.core.QuickLookRequest
import com.shifamily.pocketagent.core.QuickLookTempStaging
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.ui.chrome.HostColorBadgePill
import com.shifamily.pocketagent.ui.code.FileBrowserToolbarButton
import com.shifamily.pocketagent.ui.theme.PocketColors
import com.shifamily.pocketagent.ui.theme.LocalPocketColors
import com.shifamily.pocketagent.viewer.NativeArtifactViewerScreen
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.launch
import java.util.Locale
import java.util.UUID

private sealed class DiffAskFeedback {
    data class Info(val message: String) : DiffAskFeedback()
    data class Warning(val message: String) : DiffAskFeedback()
}

/**
 * 120 Hz Jetpack Compose Material 3 Git Diff & Artifact Reviewer (PA-388, mirroring iOS PA-362).
 *
 * - Phones: unified diff with colored gutter line numbers, file jumper, and prev/next hunk nav.
 * - Tablets & unfolded Foldables: toggleable side-by-side split diff alongside unified mode.
 * - Line-level **Ask Agent**: pre-fills `PromptBox` via `pocketagent:native-diff-ask-agent`
 *   (or inserts safe bracketed paste into `TerminalPage`) — **NEVER auto-sends**.
 * - **Artifacts** tab: lists session/planner artifacts and opens supported files directly in
 *   [NativeArtifactViewerScreen] (`QuickLookTempStaging` wiped immediately on close/lock).
 * - Strictly memory-only diff cache wiped immediately on dismiss, App Lock, logout, or server switch.
 */
@Composable
fun NativeDiffViewerScreen(
    diffStore: DiffViewerStore,
    profile: ServerProfile?,
    request: DiffViewerOpenRequest,
    isLocked: Boolean,
    supportsSplitDiff: Boolean,
    quickLookTempStaging: QuickLookTempStaging,
    cookieHeaderProvider: (Origin) -> String?,
    colorBadge: HostColorBadgeInfo? = null,
    onOpenFileBrowser: ((FileBrowserOpenRequest) -> Unit)? = null,
    onShareRouteQr: (() -> Unit)? = null,
    showSummarizeAction: Boolean = false,
    onSummarizeDiff: ((GitDiffDocument) -> Unit)? = null,
    onAskAgent: (DiffViewerAskAgentPayload) -> DiffViewerAskAgentDeliveryOutcome,
    onHaptic: (NativeHapticStyle) -> Unit = {},
    isEmbeddedInInspector: Boolean = false,
    lockedTab: DiffViewerTab? = null,
    externalRefreshToken: Int = 0,
    externalSelectedFilePath: String? = null,
    externalSelectionToken: Long = 0L,
    initialScrollIndex: Int = 0,
    initialScrollOffset: Int = 0,
    onScrollPositionChanged: ((Int, Int) -> Unit)? = null,
    onDismiss: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val uiState by diffStore.state.collectAsState()
    val listState = rememberLazyListState(
        initialFirstVisibleItemIndex = initialScrollIndex.coerceAtLeast(0),
        initialFirstVisibleItemScrollOffset = initialScrollOffset.coerceAtLeast(0),
    )

    LaunchedEffect(listState, onScrollPositionChanged) {
        if (onScrollPositionChanged == null) return@LaunchedEffect
        snapshotFlow { listState.firstVisibleItemIndex to listState.firstVisibleItemScrollOffset }
            .distinctUntilChanged()
            .collect { (idx, off) -> onScrollPositionChanged(idx, off) }
    }

    var activeTab by remember(request.id, lockedTab) { mutableStateOf(lockedTab ?: request.initialTab) }
    var useSideBySide by remember(request.id, supportsSplitDiff) { mutableStateOf(false) }
    var selectedLineId by remember(request.id) { mutableStateOf<String?>(null) }
    var currentHunkIndex by remember(request.id) { mutableIntStateOf(0) }
    var showFileJumper by remember { mutableStateOf(false) }
    var askFeedback by remember(request.id) { mutableStateOf<DiffAskFeedback?>(null) }
    var artifactViewerError by remember(request.id) { mutableStateOf<String?>(null) }
    var activeArtifactPreview by remember(request.id) { mutableStateOf<QuickLookRequest?>(null) }

    val effectiveSideBySide = supportsSplitDiff && useSideBySide
    val matchesCurrentRequest = uiState.matchesRequest(profile?.id, request)
    val displayedDocument = if (matchesCurrentRequest) uiState.document else GitDiffDocument.EMPTY
    val displayedArtifacts = if (matchesCurrentRequest) uiState.artifacts else emptyList()
    val displayedCwd = if (matchesCurrentRequest) uiState.cwd else ""
    val displayedArtifactsSupported = matchesCurrentRequest && uiState.artifactsSupported
    val displayedDiffError = if (matchesCurrentRequest || uiState.loadedRequest == request) uiState.diffError else null
    val displayedArtifactsError = if (matchesCurrentRequest || uiState.loadedRequest == request) uiState.artifactsError else null
    val hunkAnchors = remember(displayedDocument) { displayedDocument.hunkAnchors }

    // Map file IDs & hunk IDs to flat LazyColumn item indices for instant jump navigation.
    val indexByKey = remember(displayedDocument, displayedDiffError, uiState.isLoadingDiff) {
        val map = LinkedHashMap<String, Int>()
        var idx = 0
        if (displayedDiffError == null && displayedDocument.files.isNotEmpty()) {
            idx += 1 // summary bar
            if (displayedDocument.isTruncated && displayedDocument.truncationReason != null) {
                idx += 1 // truncation banner
            }
            for (file in displayedDocument.files) {
                map[file.id] = idx
                idx += 1 // file header card
                if (file.hunks.isEmpty()) {
                    idx += 1 // placeholder row
                } else {
                    for (hunk in file.hunks) {
                        map[hunk.id] = idx
                        idx += 1 // hunk section
                    }
                }
                if (file.truncatedLines) {
                    idx += 1
                }
            }
        }
        map
    }

    fun cleanupAndDismiss() {
        activeArtifactPreview = null
        diffStore.clearAll()
        onDismiss()
    }

    BackHandler(enabled = !isEmbeddedInInspector || activeArtifactPreview != null) {
        if (activeArtifactPreview != null) {
            activeArtifactPreview = null
        } else {
            cleanupAndDismiss()
        }
    }

    LaunchedEffect(lockedTab) {
        if (lockedTab != null) {
            activeTab = lockedTab
        }
    }

    LaunchedEffect(isLocked) {
        if (isLocked) {
            diffStore.setLocked(true)
            activeArtifactPreview = null
            if (!isEmbeddedInInspector) {
                cleanupAndDismiss()
            } else {
                diffStore.clearAll()
            }
        }
    }

    LaunchedEffect(uiState.wipedBySecurityBoundary) {
        if (uiState.wipedBySecurityBoundary) {
            activeArtifactPreview = null
            if (!isEmbeddedInInspector) {
                onDismiss()
            }
        }
    }

    LaunchedEffect(externalRefreshToken, request.id, profile?.id) {
        if (externalRefreshToken > 0 &&
            !isLocked &&
            AppLockPolicy.allowsDiffViewerPresentation(isLocked = isLocked)
        ) {
            diffStore.load(
                profile = profile,
                request = request,
                isLockedOverride = isLocked,
                forceRefresh = true,
            )
        }
    }

    LaunchedEffect(request.id, profile?.id) {
        if (!AppLockPolicy.allowsDiffViewerPresentation(isLocked = isLocked)) {
            cleanupAndDismiss()
            return@LaunchedEffect
        }
        val alreadyWarm = isEmbeddedInInspector && diffStore.state.value.matchesRequest(profile?.id, request)
        diffStore.load(
            profile = profile,
            request = request,
            isLockedOverride = isLocked,
            forceRefresh = !alreadyWarm,
        )
    }

    // Jump to initialPath or externalSelectedFilePath (from Inspector Info Changed Files) when provided.
    LaunchedEffect(request.initialPath, externalSelectedFilePath, externalSelectionToken, displayedDocument.files, activeTab) {
        val wanted = if (externalSelectionToken > 0L && !externalSelectedFilePath.isNullOrBlank()) {
            externalSelectedFilePath.trim()
        } else {
            request.initialPath?.trim()
        }
        if (!wanted.isNullOrEmpty() && activeTab == DiffViewerTab.DIFF) {
            val normalizedWanted = wanted.removePrefix("./")
            val match = displayedDocument.files.firstOrNull {
                it.newPath == normalizedWanted ||
                    it.oldPath == normalizedWanted ||
                    it.newPath.endsWith("/$normalizedWanted") ||
                    it.oldPath?.endsWith("/$normalizedWanted") == true
            }
            val targetIdx = match?.let { indexByKey[it.id] }
            if (targetIdx != null) {
                listState.animateScrollToItem(targetIdx)
            }
        }
    }

    DisposableEffect(request.id, isEmbeddedInInspector) {
        onDispose {
            activeArtifactPreview = null
            if (!isEmbeddedInInspector) {
                diffStore.clearAll()
            }
        }
    }

    fun stepHunk(delta: Int) {
        if (hunkAnchors.isEmpty()) return
        val next = (currentHunkIndex + delta + hunkAnchors.size) % hunkAnchors.size
        currentHunkIndex = next
        val targetHunkId = hunkAnchors[next].hunkId
        val targetIdx = indexByKey[targetHunkId]
        onHaptic(NativeHapticStyle.SELECTION)
        if (targetIdx != null) {
            scope.launch {
                listState.animateScrollToItem(targetIdx)
            }
        }
    }

    fun triggerAskAgentForLine(file: GitDiffFile, line: GitDiffLine) {
        if (!AppLockPolicy.allowsDiffViewerPresentation(isLocked = isLocked)) return
        val payload = diffStore.buildAskAgentPayload(
            file = file,
            line = line,
            expectedRequest = request,
            expectedProfileId = profile?.id,
        ) ?: return
        when (val outcome = onAskAgent(payload)) {
            DiffViewerAskAgentDeliveryOutcome.DeliveredToNativeComposer,
            DiffViewerAskAgentDeliveryOutcome.DispatchedToWebView,
            -> {
                onHaptic(NativeHapticStyle.SUCCESS)
                if (isEmbeddedInInspector) {
                    selectedLineId = null
                    askFeedback = DiffAskFeedback.Info("Pre-filled prompt composer (not sent).")
                } else {
                    cleanupAndDismiss()
                }
            }

            is DiffViewerAskAgentDeliveryOutcome.Unavailable -> {
                onHaptic(NativeHapticStyle.WARNING)
                askFeedback = DiffAskFeedback.Warning(outcome.reason)
            }
        }
    }

    fun copyLineToClipboard(line: GitDiffLine) {
        try {
            val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
            cm?.setPrimaryClip(ClipData.newPlainText("Diff line", line.text))
            onHaptic(NativeHapticStyle.LIGHT)
            askFeedback = DiffAskFeedback.Info("Copied line to clipboard.")
        } catch (_: Exception) {
        }
    }

    fun openArtifactInViewer(item: DiffViewerArtifactItem) {
        if (isLocked) return
        val originGuard = profile?.urlString?.let { OriginGuard.fromUrlString(it) }
        if (originGuard == null) {
            artifactViewerError = "No active server origin available for artifact preview."
            return
        }
        val mime = QuickLookMimeAllowlist.normalize(item.mimeType)
        if (mime == null) {
            artifactViewerError = "Preview is not supported for ${item.displayName}."
            return
        }
        if (!originGuard.isAllowed(item.fileUrlString, isMainFrame = true)) {
            artifactViewerError = "Refused off-origin artifact URL."
            return
        }
        artifactViewerError = null
        onHaptic(NativeHapticStyle.LIGHT)
        activeArtifactPreview = QuickLookRequest(
            requestId = "diff_art_${UUID.randomUUID().toString().take(8)}",
            url = item.fileUrlString,
            filename = item.displayName,
            mimeType = mime,
            allowMarkup = false,
        )
    }

    Box(modifier = modifier.fillMaxSize()) {
        Surface(
            color = LocalPocketColors.current.Elevated,
            modifier = Modifier
                .fillMaxSize()
                .then(
                    if (isEmbeddedInInspector) {
                        Modifier
                    } else {
                        Modifier
                            .statusBarsPadding()
                            .navigationBarsPadding()
                    },
                )
                .testTag(if (isEmbeddedInInspector) "diffViewer.embedded" else "diffViewer.sheet"),
        ) {
            if (isLocked) {
                Box(
                    modifier = Modifier.fillMaxSize(),
                    contentAlignment = Alignment.Center,
                ) {
                    Column(
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.Lock,
                            contentDescription = null,
                            tint = LocalPocketColors.current.TextDim,
                            modifier = Modifier.size(32.dp),
                        )
                        Text(
                            text = "Unlock PocketAgent to review diffs.",
                            style = MaterialTheme.typography.bodyMedium,
                            color = LocalPocketColors.current.TextDim,
                        )
                    }
                }
            } else {
                Column(modifier = Modifier.fillMaxSize()) {
                    // Top bar
                    Surface(color = LocalPocketColors.current.Background) {
                        Column {
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(horizontal = 8.dp, vertical = 6.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.SpaceBetween,
                            ) {
                                Row(
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                                ) {
                                    IconButton(
                                        onClick = {
                                            if (!isLocked && !uiState.isLoadingDiff && !uiState.isLoadingArtifacts) {
                                                onHaptic(NativeHapticStyle.LIGHT)
                                                scope.launch {
                                                    diffStore.load(
                                                        profile = profile,
                                                        request = request,
                                                        isLockedOverride = isLocked,
                                                        forceRefresh = true,
                                                    )
                                                }
                                            }
                                        },
                                        enabled = !isLocked && !uiState.isLoadingDiff && !uiState.isLoadingArtifacts,
                                        modifier = Modifier.testTag("diffViewer.refreshButton"),
                                    ) {
                                        if (uiState.isLoadingDiff || uiState.isLoadingArtifacts) {
                                            CircularProgressIndicator(
                                                modifier = Modifier.size(18.dp),
                                                strokeWidth = 2.dp,
                                                color = LocalPocketColors.current.Accent,
                                            )
                                        } else {
                                            Icon(
                                                imageVector = Icons.Rounded.Refresh,
                                                contentDescription = "Refresh diff and artifacts",
                                                tint = LocalPocketColors.current.Text,
                                            )
                                        }
                                    }

                                    Column {
                                        Row(
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                                        ) {
                                            Text(
                                                text = if (activeTab == DiffViewerTab.DIFF) "Git Diff" else "Artifacts",
                                                style = MaterialTheme.typography.titleMedium,
                                                fontWeight = FontWeight.SemiBold,
                                                color = LocalPocketColors.current.Text,
                                            )
                                            if (colorBadge != null) {
                                                HostColorBadgePill(
                                                    badge = colorBadge,
                                                    isDarkSurface = false,
                                                    compact = true,
                                                )
                                            }
                                        }
                                        if (displayedCwd.isNotEmpty()) {
                                            Text(
                                                text = displayedCwd,
                                                style = MaterialTheme.typography.labelSmall,
                                                fontFamily = FontFamily.Monospace,
                                                color = LocalPocketColors.current.TextDim,
                                                maxLines = 1,
                                                overflow = TextOverflow.Ellipsis,
                                                modifier = Modifier.widthIn(max = 220.dp),
                                            )
                                        }
                                    }
                                }

                                Row(
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(2.dp),
                                ) {
                                    if (onOpenFileBrowser != null &&
                                        request.kind == DiffViewerTargetKind.SESSION &&
                                        !isLocked
                                    ) {
                                        FileBrowserToolbarButton(
                                            isLocked = isLocked,
                                            onClick = {
                                                onHaptic(NativeHapticStyle.LIGHT)
                                                onOpenFileBrowser(
                                                    FileBrowserOpenRequest.forSession(
                                                        sessionId = request.sessionId,
                                                        hostId = request.hostId,
                                                        title = "Workspace Files",
                                                        cwd = displayedCwd.ifEmpty { null },
                                                        transport = request.transport,
                                                    ),
                                                )
                                            },
                                            modifier = Modifier.testTag("diffViewer.filesButton"),
                                        )
                                    }
                                    if (showSummarizeAction &&
                                        onSummarizeDiff != null &&
                                        activeTab == DiffViewerTab.DIFF &&
                                        displayedDocument.files.isNotEmpty() &&
                                        !isLocked
                                    ) {
                                        IconButton(
                                            onClick = {
                                                onHaptic(NativeHapticStyle.LIGHT)
                                                onSummarizeDiff(displayedDocument)
                                            },
                                            modifier = Modifier
                                                .testTag("diffViewer.summarizeButton")
                                                .semantics { contentDescription = "Summarize Git diff on device" },
                                        ) {
                                            Icon(
                                                imageVector = Icons.Rounded.AutoAwesome,
                                                contentDescription = "Summarize Diff",
                                                tint = LocalPocketColors.current.Accent,
                                            )
                                        }
                                    }
                                    if (onShareRouteQr != null && !isLocked) {
                                        IconButton(
                                            onClick = {
                                                onHaptic(NativeHapticStyle.LIGHT)
                                                onShareRouteQr()
                                            },
                                            modifier = Modifier
                                                .testTag("diffViewer.shareQrButton")
                                                .semantics { contentDescription = "Share diff view as QR" },
                                        ) {
                                            Icon(
                                                imageVector = Icons.Rounded.QrCode2,
                                                contentDescription = "Share View as QR",
                                                tint = LocalPocketColors.current.Text,
                                            )
                                        }
                                    }
                                    if (!isEmbeddedInInspector) {
                                        TextButton(
                                            onClick = { cleanupAndDismiss() },
                                            modifier = Modifier.testTag("diffViewer.doneButton"),
                                        ) {
                                            Text(
                                                text = "Done",
                                                fontWeight = FontWeight.SemiBold,
                                                color = LocalPocketColors.current.Accent,
                                            )
                                        }
                                    }
                                }
                            }

                            // Segmented tab switcher (for coding sessions)
                            if (request.kind == DiffViewerTargetKind.SESSION && lockedTab == null) {
                                SingleChoiceSegmentedButtonRow(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .padding(horizontal = 12.dp, vertical = 6.dp)
                                        .testTag("diffViewer.tabPicker"),
                                ) {
                                    SegmentedButton(
                                        selected = activeTab == DiffViewerTab.DIFF,
                                        onClick = {
                                            onHaptic(NativeHapticStyle.SELECTION)
                                            activeTab = DiffViewerTab.DIFF
                                        },
                                        shape = SegmentedButtonDefaults.itemShape(index = 0, count = 2),
                                        modifier = Modifier.testTag("diffViewer.tab.diff"),
                                    ) {
                                        Text("Diff (${displayedDocument.files.size})")
                                    }
                                    SegmentedButton(
                                        selected = activeTab == DiffViewerTab.ARTIFACTS,
                                        onClick = {
                                            onHaptic(NativeHapticStyle.SELECTION)
                                            activeTab = DiffViewerTab.ARTIFACTS
                                        },
                                        shape = SegmentedButtonDefaults.itemShape(index = 1, count = 2),
                                        modifier = Modifier.testTag("diffViewer.tab.artifacts"),
                                    ) {
                                        Text("Artifacts (${displayedArtifacts.size})")
                                    }
                                }
                            }
                            HorizontalDivider(color = LocalPocketColors.current.Border)
                        }
                    }

                    when (activeTab) {
                        DiffViewerTab.DIFF -> {
                            if (displayedDocument.files.isNotEmpty()) {
                                DiffNavigationToolbar(
                                    files = displayedDocument.files,
                                    hunkCount = hunkAnchors.size,
                                    currentHunkIndex = currentHunkIndex,
                                    showFileJumper = showFileJumper,
                                    onToggleFileJumper = { showFileJumper = it },
                                    onSelectFile = { file ->
                                        showFileJumper = false
                                        onHaptic(NativeHapticStyle.SELECTION)
                                        indexByKey[file.id]?.let { idx ->
                                            scope.launch { listState.animateScrollToItem(idx) }
                                        }
                                    },
                                    onPrevHunk = { stepHunk(-1) },
                                    onNextHunk = { stepHunk(1) },
                                    canUseSideBySide = supportsSplitDiff,
                                    useSideBySide = useSideBySide,
                                    onToggleSideBySide = {
                                        onHaptic(NativeHapticStyle.SELECTION)
                                        useSideBySide = !useSideBySide
                                    },
                                )
                            }

                            askFeedback?.let { fb ->
                                val (tint, msg) = when (fb) {
                                    is DiffAskFeedback.Info -> LocalPocketColors.current.Ok to fb.message
                                    is DiffAskFeedback.Warning -> LocalPocketColors.current.Warn to fb.message
                                }
                                Surface(
                                    color = tint.copy(alpha = 0.12f),
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .testTag("diffViewer.askFeedbackBanner"),
                                ) {
                                    Row(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .padding(horizontal = 12.dp, vertical = 8.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.SpaceBetween,
                                    ) {
                                        Text(
                                            text = msg,
                                            style = MaterialTheme.typography.labelMedium,
                                            color = LocalPocketColors.current.Text,
                                            modifier = Modifier.weight(1f),
                                        )
                                        IconButton(
                                            onClick = { askFeedback = null },
                                            modifier = Modifier.size(28.dp),
                                        ) {
                                            Icon(
                                                imageVector = Icons.Rounded.Close,
                                                contentDescription = "Dismiss message",
                                                tint = LocalPocketColors.current.TextDim,
                                                modifier = Modifier.size(16.dp),
                                            )
                                        }
                                    }
                                }
                            }

                            LazyColumn(
                                state = listState,
                                modifier = Modifier
                                    .weight(1f)
                                    .fillMaxWidth()
                                    .testTag("diffViewer.diffList"),
                                contentPadding = PaddingValues(12.dp),
                                verticalArrangement = Arrangement.spacedBy(10.dp),
                            ) {
                                val diffError = displayedDiffError
                                if (diffError != null) {
                                    item(key = "error") {
                                        DiffBannerCard(
                                            icon = Icons.Rounded.WarningAmber,
                                            tint = LocalPocketColors.current.Danger,
                                            message = diffError,
                                            testTag = "diffViewer.errorBanner",
                                        )
                                    }
                                } else if (uiState.isLoadingDiff && displayedDocument.files.isEmpty()) {
                                    item(key = "loading") {
                                        Row(
                                            modifier = Modifier
                                                .fillMaxWidth()
                                                .padding(vertical = 40.dp),
                                            horizontalArrangement = Arrangement.Center,
                                            verticalAlignment = Alignment.CenterVertically,
                                        ) {
                                            CircularProgressIndicator(
                                                modifier = Modifier.size(20.dp),
                                                strokeWidth = 2.dp,
                                                color = LocalPocketColors.current.Accent,
                                            )
                                            Spacer(modifier = Modifier.width(10.dp))
                                            Text(
                                                text = "Loading working-tree diff…",
                                                style = MaterialTheme.typography.bodyMedium,
                                                color = LocalPocketColors.current.TextDim,
                                            )
                                        }
                                    }
                                } else if (displayedDocument.files.isEmpty()) {
                                    item(key = "empty") {
                                        Surface(
                                            shape = RoundedCornerShape(14.dp),
                                            color = LocalPocketColors.current.Background,
                                            border = BorderStroke(1.dp, LocalPocketColors.current.Border),
                                            modifier = Modifier
                                                .fillMaxWidth()
                                                .testTag("diffViewer.emptyState"),
                                        ) {
                                            Column(
                                                modifier = Modifier
                                                    .fillMaxWidth()
                                                    .padding(24.dp),
                                                horizontalAlignment = Alignment.CenterHorizontally,
                                                verticalArrangement = Arrangement.spacedBy(6.dp),
                                            ) {
                                                Icon(
                                                    imageVector = Icons.Rounded.CheckCircle,
                                                    contentDescription = null,
                                                    tint = LocalPocketColors.current.Ok,
                                                    modifier = Modifier.size(30.dp),
                                                )
                                                Text(
                                                    text = "Working tree is clean",
                                                    style = MaterialTheme.typography.titleSmall,
                                                    fontWeight = FontWeight.SemiBold,
                                                    color = LocalPocketColors.current.Text,
                                                )
                                                Text(
                                                    text = "No uncommitted changes in this session's repository.",
                                                    style = MaterialTheme.typography.bodySmall,
                                                    color = LocalPocketColors.current.TextDim,
                                                )
                                            }
                                        }
                                    }
                                } else {
                                    item(key = "summary") {
                                        Row(
                                            modifier = Modifier
                                                .fillMaxWidth()
                                                .padding(horizontal = 4.dp)
                                                .testTag("diffViewer.summaryBar"),
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.SpaceBetween,
                                        ) {
                                            Row(
                                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                                                verticalAlignment = Alignment.CenterVertically,
                                            ) {
                                                Text(
                                                    text = "${displayedDocument.files.size} file${if (displayedDocument.files.size == 1) "" else "s"}",
                                                    style = MaterialTheme.typography.labelMedium,
                                                    fontWeight = FontWeight.SemiBold,
                                                    color = LocalPocketColors.current.Text,
                                                )
                                                Text(
                                                    text = "+${displayedDocument.totalAdditions}",
                                                    style = MaterialTheme.typography.labelMedium,
                                                    fontFamily = FontFamily.Monospace,
                                                    fontWeight = FontWeight.Bold,
                                                    color = LocalPocketColors.current.Ok,
                                                )
                                                Text(
                                                    text = "-${displayedDocument.totalDeletions}",
                                                    style = MaterialTheme.typography.labelMedium,
                                                    fontFamily = FontFamily.Monospace,
                                                    fontWeight = FontWeight.Bold,
                                                    color = LocalPocketColors.current.Danger,
                                                )
                                            }
                                            Text(
                                                text = "Tap any line to ask agent",
                                                style = MaterialTheme.typography.labelSmall,
                                                color = LocalPocketColors.current.TextDim,
                                            )
                                        }
                                    }

                                    val truncationReason = displayedDocument.truncationReason
                                    if (displayedDocument.isTruncated && truncationReason != null) {
                                        item(key = "truncation") {
                                            DiffBannerCard(
                                                icon = Icons.Rounded.ContentCut,
                                                tint = LocalPocketColors.current.Warn,
                                                message = truncationReason,
                                                testTag = "diffViewer.truncationBanner",
                                            )
                                        }
                                    }

                                    for (file in displayedDocument.files) {
                                        item(key = file.id) {
                                            val canOpenInReader = onOpenFileBrowser != null &&
                                                request.kind == DiffViewerTargetKind.SESSION &&
                                                !file.isBinary &&
                                                file.kind != GitDiffFileChangeKind.DELETED &&
                                                file.newPath.isNotBlank() &&
                                                !isLocked
                                            DiffFileHeaderCard(
                                                file = file,
                                                onOpenFile = if (canOpenInReader) {
                                                    {
                                                        onHaptic(NativeHapticStyle.LIGHT)
                                                        onOpenFileBrowser(
                                                            FileBrowserOpenRequest.forSession(
                                                                sessionId = request.sessionId,
                                                                hostId = request.hostId,
                                                                title = "Workspace Files",
                                                                cwd = displayedCwd.ifEmpty { null },
                                                                transport = request.transport,
                                                                initialPath = file.newPath,
                                                            ),
                                                        )
                                                    }
                                                } else {
                                                    null
                                                },
                                            )
                                        }
                                        if (file.hunks.isEmpty()) {
                                            item(key = "${file.id}:empty") {
                                                DiffFileEmptyBodyCard(file = file)
                                            }
                                        } else {
                                            for (hunk in file.hunks) {
                                                item(key = hunk.id) {
                                                    DiffHunkCard(
                                                        file = file,
                                                        hunk = hunk,
                                                        sideBySide = effectiveSideBySide,
                                                        selectedLineId = selectedLineId,
                                                        onSelectLine = { line ->
                                                            onHaptic(NativeHapticStyle.SELECTION)
                                                            selectedLineId = if (selectedLineId == line.id) null else line.id
                                                        },
                                                        onAskAgent = { line -> triggerAskAgentForLine(file, line) },
                                                        onCopyLine = { line -> copyLineToClipboard(line) },
                                                    )
                                                }
                                            }
                                        }
                                        if (file.truncatedLines) {
                                            item(key = "${file.id}:trunc") {
                                                Text(
                                                    text = "Remaining lines in ${file.newPath} were truncated for display performance.",
                                                    style = MaterialTheme.typography.labelSmall,
                                                    color = LocalPocketColors.current.Warn,
                                                    modifier = Modifier.padding(horizontal = 8.dp),
                                                )
                                            }
                                        }
                                    }
                                }
                            }
                        }

                        DiffViewerTab.ARTIFACTS -> {
                            ArtifactsTabContent(
                                artifacts = displayedArtifacts,
                                artifactsSupported = displayedArtifactsSupported,
                                isLoading = uiState.isLoadingArtifacts,
                                errorMessage = artifactViewerError ?: displayedArtifactsError,
                                onOpenArtifact = { item -> openArtifactInViewer(item) },
                                listState = if (lockedTab == DiffViewerTab.ARTIFACTS) listState else rememberLazyListState(),
                                modifier = Modifier
                                    .weight(1f)
                                    .fillMaxWidth(),
                            )
                        }
                    }
                }
            }
        }

        // Native Artifact Viewer overlay when the user taps an artifact in the Artifacts tab.
        val previewReq = activeArtifactPreview
        val previewGuard = profile?.urlString?.let { OriginGuard.fromUrlString(it) }
        if (previewReq != null && previewGuard != null && !isLocked) {
            NativeArtifactViewerScreen(
                request = previewReq,
                originGuard = previewGuard,
                staging = quickLookTempStaging,
                cookieHeaderProvider = cookieHeaderProvider,
                isLocked = isLocked,
                onResult = { activeArtifactPreview = null },
                modifier = Modifier.fillMaxSize(),
            )
        }
    }
}

@Composable
private fun DiffNavigationToolbar(
    files: List<GitDiffFile>,
    hunkCount: Int,
    currentHunkIndex: Int,
    showFileJumper: Boolean,
    onToggleFileJumper: (Boolean) -> Unit,
    onSelectFile: (GitDiffFile) -> Unit,
    onPrevHunk: () -> Unit,
    onNextHunk: () -> Unit,
    canUseSideBySide: Boolean,
    useSideBySide: Boolean,
    onToggleSideBySide: () -> Unit,
) {
    Surface(color = LocalPocketColors.current.Background) {
        Column {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 12.dp, vertical = 7.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Box {
                    Surface(
                        shape = CircleShape,
                        color = LocalPocketColors.current.Elevated,
                        border = BorderStroke(0.75.dp, LocalPocketColors.current.Border),
                        modifier = Modifier
                            .clip(CircleShape)
                            .clickable { onToggleFileJumper(true) }
                            .testTag("diffViewer.fileJumperMenu"),
                    ) {
                        Row(
                            modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(4.dp),
                        ) {
                            Icon(
                                imageVector = Icons.Rounded.Description,
                                contentDescription = null,
                                tint = LocalPocketColors.current.Text,
                                modifier = Modifier.size(14.dp),
                            )
                            Text(
                                text = "Files (${files.size})",
                                style = MaterialTheme.typography.labelSmall,
                                fontWeight = FontWeight.SemiBold,
                                color = LocalPocketColors.current.Text,
                            )
                            Icon(
                                imageVector = Icons.Rounded.KeyboardArrowDown,
                                contentDescription = null,
                                tint = LocalPocketColors.current.TextDim,
                                modifier = Modifier.size(15.dp),
                            )
                        }
                    }

                    DropdownMenu(
                        expanded = showFileJumper,
                        onDismissRequest = { onToggleFileJumper(false) },
                        modifier = Modifier.widthIn(min = 240.dp, max = 380.dp),
                    ) {
                        for (file in files) {
                            DropdownMenuItem(
                                text = {
                                    Text(
                                        text = "[${file.kind.badgeText}] ${file.displayPath} (+${file.additions} -${file.deletions})",
                                        style = MaterialTheme.typography.bodySmall,
                                        fontFamily = FontFamily.Monospace,
                                        maxLines = 2,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                },
                                onClick = { onSelectFile(file) },
                            )
                        }
                    }
                }

                if (hunkCount > 0) {
                    Surface(
                        shape = CircleShape,
                        color = LocalPocketColors.current.Elevated,
                        border = BorderStroke(0.75.dp, LocalPocketColors.current.Border),
                    ) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            modifier = Modifier.padding(horizontal = 4.dp),
                        ) {
                            IconButton(
                                onClick = onPrevHunk,
                                modifier = Modifier
                                    .size(28.dp)
                                    .testTag("diffViewer.prevHunkButton"),
                            ) {
                                Icon(
                                    imageVector = Icons.Rounded.KeyboardArrowUp,
                                    contentDescription = "Previous hunk",
                                    tint = LocalPocketColors.current.Text,
                                    modifier = Modifier.size(16.dp),
                                )
                            }
                            Text(
                                text = "${minOf(currentHunkIndex + 1, hunkCount)}/$hunkCount",
                                style = MaterialTheme.typography.labelSmall,
                                fontFamily = FontFamily.Monospace,
                                fontWeight = FontWeight.SemiBold,
                                color = LocalPocketColors.current.TextDim,
                                modifier = Modifier.padding(horizontal = 4.dp),
                            )
                            IconButton(
                                onClick = onNextHunk,
                                modifier = Modifier
                                    .size(28.dp)
                                    .testTag("diffViewer.nextHunkButton"),
                            ) {
                                Icon(
                                    imageVector = Icons.Rounded.KeyboardArrowDown,
                                    contentDescription = "Next hunk",
                                    tint = LocalPocketColors.current.Text,
                                    modifier = Modifier.size(16.dp),
                                )
                            }
                        }
                    }
                }

                Spacer(modifier = Modifier.weight(1f))

                if (canUseSideBySide) {
                    Surface(
                        shape = CircleShape,
                        color = if (useSideBySide) LocalPocketColors.current.Accent else LocalPocketColors.current.Elevated,
                        border = BorderStroke(
                            0.75.dp,
                            if (useSideBySide) LocalPocketColors.current.Accent else LocalPocketColors.current.Border,
                        ),
                        modifier = Modifier
                            .clip(CircleShape)
                            .clickable(onClick = onToggleSideBySide)
                            .testTag("diffViewer.layoutModeToggle")
                            .semantics {
                                contentDescription = if (useSideBySide) {
                                    "Switch to unified diff"
                                } else {
                                    "Switch to side-by-side split diff"
                                }
                            },
                    ) {
                        Row(
                            modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(4.dp),
                        ) {
                            Icon(
                                imageVector = if (useSideBySide) Icons.Rounded.ViewColumn else Icons.Rounded.ViewStream,
                                contentDescription = null,
                                tint = if (useSideBySide) Color.White else LocalPocketColors.current.Text,
                                modifier = Modifier.size(14.dp),
                            )
                            Text(
                                text = if (useSideBySide) "Split" else "Unified",
                                style = MaterialTheme.typography.labelSmall,
                                fontWeight = FontWeight.SemiBold,
                                color = if (useSideBySide) Color.White else LocalPocketColors.current.Text,
                            )
                        }
                    }
                }
            }
            HorizontalDivider(color = LocalPocketColors.current.Border)
        }
    }
}

@Composable
private fun DiffFileHeaderCard(
    file: GitDiffFile,
    onOpenFile: (() -> Unit)? = null,
) {
    val badgeColor = badgeColorFor(file.kind)
    Surface(
        shape = RoundedCornerShape(topStart = 12.dp, topEnd = 12.dp),
        color = LocalPocketColors.current.Background,
        border = BorderStroke(1.dp, LocalPocketColors.current.Border),
        modifier = Modifier
            .fillMaxWidth()
            .testTag("diffViewer.file.${file.newPath}"),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .background(LocalPocketColors.current.Elevated)
                .padding(horizontal = 10.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Text(
                text = file.kind.badgeText,
                fontSize = 10.sp,
                fontFamily = FontFamily.Monospace,
                fontWeight = FontWeight.Bold,
                color = badgeColor,
                modifier = Modifier
                    .background(badgeColor.copy(alpha = 0.16f), RoundedCornerShape(5.dp))
                    .padding(horizontal = 6.dp, vertical = 2.dp),
            )
            Text(
                text = file.displayPath,
                style = MaterialTheme.typography.labelMedium,
                fontFamily = FontFamily.Monospace,
                fontWeight = FontWeight.SemiBold,
                color = LocalPocketColors.current.Text,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
            if (!file.isBinary && file.kind != GitDiffFileChangeKind.UNTRACKED) {
                Row(horizontalArrangement = Arrangement.spacedBy(5.dp)) {
                    if (file.additions > 0) {
                        Text(
                            text = "+${file.additions}",
                            fontSize = 11.sp,
                            fontFamily = FontFamily.Monospace,
                            fontWeight = FontWeight.Bold,
                            color = LocalPocketColors.current.Ok,
                        )
                    }
                    if (file.deletions > 0) {
                        Text(
                            text = "-${file.deletions}",
                            fontSize = 11.sp,
                            fontFamily = FontFamily.Monospace,
                            fontWeight = FontWeight.Bold,
                            color = LocalPocketColors.current.Danger,
                        )
                    }
                }
            }
            if (onOpenFile != null) {
                IconButton(
                    onClick = onOpenFile,
                    modifier = Modifier
                        .size(28.dp)
                        .testTag("diffViewer.openFile.${file.newPath}")
                        .semantics { contentDescription = "Open ${file.newPath} in code reader" },
                ) {
                    Icon(
                        imageVector = Icons.Rounded.FolderOpen,
                        contentDescription = "Open full file",
                        tint = LocalPocketColors.current.Accent,
                        modifier = Modifier.size(16.dp),
                    )
                }
            }
        }
    }
}

@Composable
private fun DiffFileEmptyBodyCard(file: GitDiffFile) {
    Surface(
        shape = RoundedCornerShape(bottomStart = 12.dp, bottomEnd = 12.dp),
        color = LocalPocketColors.current.Background,
        border = BorderStroke(1.dp, LocalPocketColors.current.Border),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Row(
            modifier = Modifier.padding(12.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            val (icon, msg) = when {
                file.isBinary -> Icons.Rounded.FolderZip to "Binary file changed — text preview unavailable."
                file.kind == GitDiffFileChangeKind.UNTRACKED -> Icons.AutoMirrored.Rounded.NoteAdd to "Untracked file (not staged or committed in HEAD)."
                else -> Icons.AutoMirrored.Rounded.InsertDriveFile to "Mode or metadata change only."
            }
            Icon(
                imageVector = icon,
                contentDescription = null,
                tint = LocalPocketColors.current.TextDim,
                modifier = Modifier.size(16.dp),
            )
            Text(
                text = msg,
                style = MaterialTheme.typography.bodySmall,
                color = LocalPocketColors.current.TextDim,
            )
        }
    }
}

@Composable
private fun DiffHunkCard(
    file: GitDiffFile,
    hunk: GitDiffHunk,
    sideBySide: Boolean,
    selectedLineId: String?,
    onSelectLine: (GitDiffLine) -> Unit,
    onAskAgent: (GitDiffLine) -> Unit,
    onCopyLine: (GitDiffLine) -> Unit,
) {
    Surface(
        shape = RoundedCornerShape(10.dp),
        color = LocalPocketColors.current.Background,
        border = BorderStroke(1.dp, LocalPocketColors.current.Border),
        modifier = Modifier
            .fillMaxWidth()
            .testTag("diffViewer.hunk.${hunk.id}"),
    ) {
        Column(modifier = Modifier.fillMaxWidth()) {
            Text(
                text = hunk.header,
                fontSize = 11.sp,
                fontFamily = FontFamily.Monospace,
                fontWeight = FontWeight.SemiBold,
                color = LocalPocketColors.current.Accent,
                modifier = Modifier
                    .fillMaxWidth()
                    .background(LocalPocketColors.current.Accent.copy(alpha = 0.08f))
                    .padding(horizontal = 10.dp, vertical = 5.dp),
            )

            if (sideBySide) {
                val rows = remember(hunk.id, hunk.lines) { hunk.buildSideBySideRows() }
                Column(modifier = Modifier.fillMaxWidth()) {
                    for (row in rows) {
                        val leftLine = row.left
                        val rightLine = row.right
                        val selectedSide = when {
                            rightLine != null && rightLine.id == selectedLineId -> rightLine
                            leftLine != null && leftLine.id == selectedLineId -> leftLine
                            else -> null
                        }
                        Row(modifier = Modifier.fillMaxWidth()) {
                            SideBySideCell(
                                line = leftLine,
                                isSelected = leftLine?.id == selectedLineId,
                                onSelect = { leftLine?.let(onSelectLine) },
                                modifier = Modifier.weight(1f),
                            )
                            Box(
                                modifier = Modifier
                                    .width(1.dp)
                                    .height(22.dp)
                                    .background(LocalPocketColors.current.Border),
                            )
                            SideBySideCell(
                                line = rightLine,
                                isSelected = rightLine?.id == selectedLineId,
                                onSelect = { rightLine?.let(onSelectLine) },
                                modifier = Modifier.weight(1f),
                            )
                        }
                        if (selectedSide != null) {
                            AskAgentLineActionBar(
                                filePath = file.newPath,
                                line = selectedSide,
                                onAskAgent = { onAskAgent(selectedSide) },
                                onCopyLine = { onCopyLine(selectedSide) },
                            )
                        }
                    }
                }
            } else {
                val hScroll = rememberScrollState()
                Column(modifier = Modifier.fillMaxWidth()) {
                    for (line in hunk.lines) {
                        val isSelected = line.id == selectedLineId
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .background(
                                    if (isSelected) LocalPocketColors.current.Accent.copy(alpha = 0.14f) else lineBgColorFor(line.kind),
                                )
                                .clickable { onSelectLine(line) }
                                .horizontalScroll(hScroll)
                                .padding(vertical = 2.dp, horizontal = 4.dp)
                                .testTag("diffViewer.line.${line.id}"),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Text(
                                text = line.oldLineNumber?.toString().orEmpty().padStart(4, ' '),
                                fontSize = 10.sp,
                                fontFamily = FontFamily.Monospace,
                                color = gutterColorFor(line.kind),
                                modifier = Modifier.width(34.dp),
                            )
                            Text(
                                text = line.newLineNumber?.toString().orEmpty().padStart(4, ' '),
                                fontSize = 10.sp,
                                fontFamily = FontFamily.Monospace,
                                color = gutterColorFor(line.kind),
                                modifier = Modifier.width(34.dp),
                            )
                            Text(
                                text = line.prefixSymbol,
                                fontSize = 12.sp,
                                fontFamily = FontFamily.Monospace,
                                fontWeight = FontWeight.Bold,
                                color = gutterColorFor(line.kind),
                                modifier = Modifier.width(14.dp),
                            )
                            Text(
                                text = line.text.ifEmpty { " " },
                                fontSize = 12.sp,
                                fontFamily = FontFamily.Monospace,
                                color = LocalPocketColors.current.Text,
                                softWrap = false,
                            )
                        }
                        if (isSelected) {
                            AskAgentLineActionBar(
                                filePath = file.newPath,
                                line = line,
                                onAskAgent = { onAskAgent(line) },
                                onCopyLine = { onCopyLine(line) },
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun SideBySideCell(
    line: GitDiffLine?,
    isSelected: Boolean,
    onSelect: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val bg = when {
        line == null -> LocalPocketColors.current.Elevated.copy(alpha = 0.65f)
        isSelected -> LocalPocketColors.current.Accent.copy(alpha = 0.14f)
        else -> lineBgColorFor(line.kind)
    }
    Row(
        modifier = modifier
            .background(bg)
            .clickable(enabled = line != null, onClick = onSelect)
            .padding(horizontal = 4.dp, vertical = 2.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(
            text = (line?.anchorLineNumber?.toString().orEmpty()).padStart(4, ' '),
            fontSize = 10.sp,
            fontFamily = FontFamily.Monospace,
            color = line?.let { gutterColorFor(it.kind) } ?: LocalPocketColors.current.TextDim,
            modifier = Modifier.width(32.dp),
        )
        Text(
            text = line?.prefixSymbol ?: " ",
            fontSize = 11.sp,
            fontFamily = FontFamily.Monospace,
            fontWeight = FontWeight.Bold,
            color = line?.let { gutterColorFor(it.kind) } ?: LocalPocketColors.current.TextDim,
            modifier = Modifier.width(12.dp),
        )
        Text(
            text = line?.text.orEmpty(),
            fontSize = 11.5.sp,
            fontFamily = FontFamily.Monospace,
            color = LocalPocketColors.current.Text,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

@Composable
private fun AskAgentLineActionBar(
    filePath: String,
    line: GitDiffLine,
    onAskAgent: () -> Unit,
    onCopyLine: () -> Unit,
) {
    val location = line.anchorLineNumber?.let { "$filePath:$it" } ?: filePath
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .background(LocalPocketColors.current.Accent.copy(alpha = 0.08f))
            .padding(horizontal = 10.dp, vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Button(
            onClick = onAskAgent,
            contentPadding = PaddingValues(horizontal = 12.dp, vertical = 6.dp),
            colors = ButtonDefaults.buttonColors(containerColor = LocalPocketColors.current.Accent),
            modifier = Modifier.testTag("diffViewer.askAgentButton"),
        ) {
            Icon(
                imageVector = Icons.AutoMirrored.Rounded.Chat,
                contentDescription = null,
                modifier = Modifier.size(14.dp),
            )
            Spacer(modifier = Modifier.width(5.dp))
            Text(
                text = "Ask Agent ($location)",
                style = MaterialTheme.typography.labelSmall,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }

        OutlinedButton(
            onClick = onCopyLine,
            contentPadding = PaddingValues(horizontal = 10.dp, vertical = 6.dp),
            border = BorderStroke(1.dp, LocalPocketColors.current.Border),
            modifier = Modifier.testTag("diffViewer.copyLineButton"),
        ) {
            Icon(
                imageVector = Icons.Rounded.ContentCopy,
                contentDescription = null,
                modifier = Modifier.size(13.dp),
            )
            Spacer(modifier = Modifier.width(4.dp))
            Text("Copy", style = MaterialTheme.typography.labelSmall)
        }
    }
}

@Composable
private fun ArtifactsTabContent(
    artifacts: List<DiffViewerArtifactItem>,
    artifactsSupported: Boolean,
    isLoading: Boolean,
    errorMessage: String?,
    onOpenArtifact: (DiffViewerArtifactItem) -> Unit,
    listState: androidx.compose.foundation.lazy.LazyListState = rememberLazyListState(),
    modifier: Modifier = Modifier,
) {
    LazyColumn(
        state = listState,
        modifier = modifier.testTag("diffViewer.artifactsList"),
        contentPadding = PaddingValues(12.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        if (errorMessage != null) {
            item(key = "art_err") {
                DiffBannerCard(
                    icon = Icons.Rounded.WarningAmber,
                    tint = LocalPocketColors.current.Danger,
                    message = errorMessage,
                    testTag = "diffViewer.artifactsErrorBanner",
                )
            }
        }
        if (isLoading && artifacts.isEmpty()) {
            item(key = "art_loading") {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(vertical = 36.dp),
                    horizontalArrangement = Arrangement.Center,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    CircularProgressIndicator(
                        modifier = Modifier.size(20.dp),
                        strokeWidth = 2.dp,
                        color = LocalPocketColors.current.Accent,
                    )
                    Spacer(modifier = Modifier.width(10.dp))
                    Text("Loading artifacts…", style = MaterialTheme.typography.bodyMedium, color = LocalPocketColors.current.TextDim)
                }
            }
        } else if (artifacts.isEmpty()) {
            item(key = "art_empty") {
                Surface(
                    shape = RoundedCornerShape(14.dp),
                    color = LocalPocketColors.current.Background,
                    border = BorderStroke(1.dp, LocalPocketColors.current.Border),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(24.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Icon(
                            imageVector = Icons.AutoMirrored.Rounded.InsertDriveFile,
                            contentDescription = null,
                            tint = LocalPocketColors.current.TextDim,
                            modifier = Modifier.size(28.dp),
                        )
                        Text(
                            text = if (artifactsSupported) "No artifacts yet" else "Artifacts unavailable for this session",
                            style = MaterialTheme.typography.titleSmall,
                            fontWeight = FontWeight.SemiBold,
                            color = LocalPocketColors.current.Text,
                        )
                    }
                }
            }
        } else {
            items(artifacts, key = { it.id }) { item ->
                Surface(
                    shape = RoundedCornerShape(12.dp),
                    color = LocalPocketColors.current.Background,
                    border = BorderStroke(1.dp, LocalPocketColors.current.Border),
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(12.dp))
                        .clickable { onOpenArtifact(item) }
                        .testTag("diffViewer.artifact.${item.name}"),
                ) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 12.dp, vertical = 10.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.Description,
                            contentDescription = null,
                            tint = LocalPocketColors.current.Accent,
                            modifier = Modifier.size(22.dp),
                        )
                        Column(modifier = Modifier.weight(1f)) {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                Text(
                                    text = item.displayName,
                                    style = MaterialTheme.typography.bodyMedium,
                                    fontWeight = FontWeight.SemiBold,
                                    color = LocalPocketColors.current.Text,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                                if (item.scratch) {
                                    Text(
                                        text = "scratch",
                                        fontSize = 10.sp,
                                        color = LocalPocketColors.current.TextDim,
                                        modifier = Modifier
                                            .background(LocalPocketColors.current.Elevated, CircleShape)
                                            .padding(horizontal = 6.dp, vertical = 1.dp),
                                    )
                                }
                            }
                            Text(
                                text = "${item.kind} · ${formatArtifactSize(item.safeSize)}",
                                style = MaterialTheme.typography.labelSmall,
                                color = LocalPocketColors.current.TextDim,
                            )
                            item.summary?.takeIf { it.isNotBlank() }?.let { summary ->
                                Text(
                                    text = summary,
                                    style = MaterialTheme.typography.bodySmall,
                                    color = LocalPocketColors.current.TextDim,
                                    maxLines = 2,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                        }
                        Text(
                            text = "Open",
                            style = MaterialTheme.typography.labelMedium,
                            fontWeight = FontWeight.SemiBold,
                            color = LocalPocketColors.current.Accent,
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun DiffBannerCard(
    icon: androidx.compose.ui.graphics.vector.ImageVector,
    tint: Color,
    message: String,
    testTag: String,
) {
    Surface(
        shape = RoundedCornerShape(12.dp),
        color = tint.copy(alpha = 0.10f),
        border = BorderStroke(1.dp, tint.copy(alpha = 0.30f)),
        modifier = Modifier
            .fillMaxWidth()
            .testTag(testTag),
    ) {
        Row(
            modifier = Modifier.padding(12.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Icon(
                imageVector = icon,
                contentDescription = null,
                tint = tint,
                modifier = Modifier.size(18.dp),
            )
            Text(
                text = message,
                style = MaterialTheme.typography.bodySmall,
                color = LocalPocketColors.current.Text,
            )
        }
    }
}

@Composable
private fun badgeColorFor(kind: GitDiffFileChangeKind): Color {
    val colors = LocalPocketColors.current
    return when (kind) {
        GitDiffFileChangeKind.ADDED -> colors.Ok
        GitDiffFileChangeKind.DELETED -> colors.Danger
        GitDiffFileChangeKind.RENAMED, GitDiffFileChangeKind.COPIED -> colors.Accent
        GitDiffFileChangeKind.BINARY, GitDiffFileChangeKind.UNTRACKED -> colors.Warn
        GitDiffFileChangeKind.MODIFIED -> colors.Accent
    }
}

@Composable
private fun lineBgColorFor(kind: GitDiffLineKind): Color {
    val colors = LocalPocketColors.current
    return when (kind) {
        GitDiffLineKind.ADDITION -> colors.Ok.copy(alpha = if (colors.isDark) 0.18f else 0.12f)
        GitDiffLineKind.DELETION -> colors.Danger.copy(alpha = if (colors.isDark) 0.18f else 0.12f)
        GitDiffLineKind.CONTEXT, GitDiffLineKind.NO_NEWLINE -> Color.Transparent
    }
}

@Composable
private fun gutterColorFor(kind: GitDiffLineKind): Color {
    val colors = LocalPocketColors.current
    return when (kind) {
        GitDiffLineKind.ADDITION -> colors.Ok
        GitDiffLineKind.DELETION -> colors.Danger
        GitDiffLineKind.CONTEXT, GitDiffLineKind.NO_NEWLINE -> colors.TextDim
    }
}

private fun formatArtifactSize(bytes: Int): String = when {
    bytes >= 1_048_576 -> String.format(Locale.US, "%.1f MB", bytes / 1_048_576.0)
    bytes >= 1024 -> String.format(Locale.US, "%.1f KB", bytes / 1024.0)
    else -> "$bytes B"
}
