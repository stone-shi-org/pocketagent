package com.shifamily.pocketagent.ui.code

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
import androidx.compose.foundation.layout.fillMaxHeight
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
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
import androidx.compose.material.icons.automirrored.rounded.Chat
import androidx.compose.material.icons.automirrored.rounded.InsertDriveFile
import androidx.compose.material.icons.automirrored.rounded.WrapText
import androidx.compose.material.icons.rounded.ChevronRight
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.Code
import androidx.compose.material.icons.rounded.ContentCopy
import androidx.compose.material.icons.rounded.Folder
import androidx.compose.material.icons.rounded.FolderOpen
import androidx.compose.material.icons.rounded.Lock
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material.icons.rounded.Search
import androidx.compose.material.icons.rounded.UnfoldMore
import androidx.compose.material.icons.rounded.WarningAmber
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
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.shifamily.pocketagent.core.AppLockPolicy
import com.shifamily.pocketagent.core.CodeReaderAskAgentFormatter
import com.shifamily.pocketagent.core.CodeReaderSyntaxHighlighter
import com.shifamily.pocketagent.core.DiffViewerAskAgentDeliveryOutcome
import com.shifamily.pocketagent.core.DiffViewerAskAgentPayload
import com.shifamily.pocketagent.core.FileBrowserBreadcrumb
import com.shifamily.pocketagent.core.FileBrowserOpenRequest
import com.shifamily.pocketagent.core.HostColorBadgeInfo
import com.shifamily.pocketagent.core.NativeCodeTokenKind
import com.shifamily.pocketagent.core.NativeFileBrowserStore
import com.shifamily.pocketagent.core.NativeFileBrowserUiState
import com.shifamily.pocketagent.core.NativeHapticStyle
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.core.WorkspaceFileEntryDto
import com.shifamily.pocketagent.core.WorkspaceFileEntryKind
import com.shifamily.pocketagent.core.WorkspaceFilePreviewResponseDto
import com.shifamily.pocketagent.ui.chrome.HostColorBadgePill
import com.shifamily.pocketagent.ui.theme.PocketColors
import com.shifamily.pocketagent.ui.theme.LocalPocketColors
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.launch

private val CodeKeywordColor = Color(0xFFFF7B72)
private val CodeStringColor = Color(0xFFA5D6FF)
private val CodeCommentColor = Color(0xFF8B949E)
private val CodeNumberColor = Color(0xFF79C0FF)
private val CodeTypeColor = Color(0xFFD2A8FF)
private val CodeGutterBackground = Color(0xFF10151D)
private val CodeSelectedLineBackground = Color(0xFF1E3A5F)

private sealed class CodeReaderFeedback {
    data class Info(val message: String) : CodeReaderFeedback()
    data class Warning(val message: String) : CodeReaderFeedback()
}

/**
 * Reusable dark pill entry point for `TerminalMacroBar` and PA-407's `NativeTerminalScreen`
 * to launch the native Workspace File Browser & Code Reader (PA-408).
 */
@Composable
fun TerminalFilesEntryChip(
    isLocked: Boolean,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    label: String = "Files",
    testTagValue: String = "terminalMacroBar.filesButton",
) {
    Surface(
        shape = CircleShape,
        color = Color.White.copy(alpha = 0.12f),
        border = BorderStroke(0.5.dp, Color.White.copy(alpha = 0.20f)),
        modifier = modifier
            .clip(CircleShape)
            .clickable(enabled = !isLocked) {
                if (AppLockPolicy.allowsFileBrowserPresentation(isLocked = isLocked)) {
                    onClick()
                }
            }
            .testTag(testTagValue)
            .semantics { contentDescription = "Browse workspace files" },
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 9.dp, vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            Icon(
                imageVector = Icons.Rounded.FolderOpen,
                contentDescription = null,
                tint = Color.White.copy(alpha = 0.92f),
                modifier = Modifier.size(12.dp),
            )
            Text(
                text = label,
                fontSize = 11.sp,
                fontWeight = FontWeight.SemiBold,
                color = Color.White.copy(alpha = 0.92f),
                maxLines = 1,
            )
        }
    }
}

/**
 * Reusable light/dark toolbar icon button for opening the native Workspace File Browser
 * (reusable by `NativeChatScreen`, `NativeDiffViewerScreen`, and PA-407 `NativeTerminalScreen`).
 */
@Composable
fun FileBrowserToolbarButton(
    isLocked: Boolean,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    tint: Color = LocalPocketColors.current.Text,
    contentDescriptionText: String = "Browse workspace files",
) {
    IconButton(
        onClick = {
            if (AppLockPolicy.allowsFileBrowserPresentation(isLocked = isLocked)) {
                onClick()
            }
        },
        enabled = !isLocked,
        modifier = modifier.semantics { contentDescription = contentDescriptionText },
    ) {
        Icon(
            imageVector = Icons.Rounded.FolderOpen,
            contentDescription = contentDescriptionText,
            tint = if (isLocked) tint.copy(alpha = 0.38f) else tint,
        )
    }
}

/**
 * 120 Hz Jetpack Compose Material 3 Workspace File Browser & Syntax-Highlighted Code Reader
 * (PA-408, mirroring iOS PA-395).
 *
 * - Phones / closed foldables: single-pane switch between folder tree & code reader.
 * - Tablets / unfolded foldables (`supportsDualPane`): persistent side-by-side tree + reader.
 * - Fast folder navigation with breadcrumbs + fuzzy filename search (lazy recursive index).
 * - Syntax-tinted read-only code viewer with line numbers, wrap toggle, copy snippet/file,
 *   and tap-any-line **Ask Agent** strictly pre-filling the composer (NEVER auto-sending).
 * - Strictly memory-only cache wiped immediately on dismiss, App Lock, logout, or server switch.
 */
@Composable
fun NativeCodeReaderScreen(
    fileBrowserStore: NativeFileBrowserStore,
    profile: ServerProfile?,
    request: FileBrowserOpenRequest,
    isLocked: Boolean,
    supportsDualPane: Boolean,
    colorBadge: HostColorBadgeInfo? = null,
    onAskAgent: (DiffViewerAskAgentPayload) -> DiffViewerAskAgentDeliveryOutcome,
    onAskAgentDelivered: () -> Unit = {},
    onRequestSignIn: (() -> Unit)? = null,
    onHaptic: (NativeHapticStyle) -> Unit = {},
    isEmbeddedInInspector: Boolean = false,
    externalSelectedFilePath: String? = null,
    externalSelectionToken: Long = 0L,
    initialScrollIndex: Int = 0,
    initialScrollOffset: Int = 0,
    onScrollPositionChanged: ((Int, Int) -> Unit)? = null,
    onSearchFocusChanged: ((Boolean) -> Unit)? = null,
    onDismiss: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val uiState by fileBrowserStore.state.collectAsState()

    var wrapLines by remember { mutableStateOf(false) }
    var selectedLine by remember(request.id, uiState.activeFilePath) { mutableStateOf<Int?>(null) }
    var expandContextRange by remember(request.id, uiState.activeFilePath) { mutableStateOf(false) }
    var feedback by remember(request.id) { mutableStateOf<CodeReaderFeedback?>(null) }
    var didScrollToInitialLine by remember(request.id) { mutableStateOf(false) }

    val codeListState = rememberLazyListState(
        initialFirstVisibleItemIndex = initialScrollIndex.coerceAtLeast(0),
        initialFirstVisibleItemScrollOffset = initialScrollOffset.coerceAtLeast(0),
    )

    LaunchedEffect(codeListState, onScrollPositionChanged) {
        if (onScrollPositionChanged == null) return@LaunchedEffect
        snapshotFlow { codeListState.firstVisibleItemIndex to codeListState.firstVisibleItemScrollOffset }
            .distinctUntilChanged()
            .collect { (idx, off) -> onScrollPositionChanged(idx, off) }
    }
    val isShowingCodePaneOnCompact = !supportsDualPane && uiState.activeFilePath != null

    fun cleanupAndDismiss() {
        fileBrowserStore.clearAll()
        onDismiss()
    }

    BackHandler(
        enabled = !isEmbeddedInInspector ||
            isShowingCodePaneOnCompact ||
            uiState.searchQuery.isNotBlank() ||
            uiState.currentDirPath.isNotEmpty(),
    ) {
        when {
            isShowingCodePaneOnCompact -> {
                fileBrowserStore.clearActiveFile()
                feedback = null
            }

            uiState.searchQuery.isNotBlank() -> {
                fileBrowserStore.updateSearchQuery("")
            }

            uiState.currentDirPath.isNotEmpty() -> {
                val parent = uiState.currentDirPath.substringBeforeLast('/', missingDelimiterValue = "")
                scope.launch {
                    fileBrowserStore.loadDirectory(profile = profile, source = request.source, dirPath = parent)
                }
            }

            else -> cleanupAndDismiss()
        }
    }

    LaunchedEffect(isLocked) {
        if (isLocked) {
            onSearchFocusChanged?.invoke(false)
            fileBrowserStore.setLocked(true)
            if (isEmbeddedInInspector) {
                fileBrowserStore.clearAll()
            } else {
                cleanupAndDismiss()
            }
        }
    }

    LaunchedEffect(request.id, profile?.id) {
        if (!AppLockPolicy.allowsFileBrowserPresentation(isLocked = isLocked)) {
            cleanupAndDismiss()
            return@LaunchedEffect
        }
        val currentState = fileBrowserStore.currentState
        val alreadyWarm = isEmbeddedInInspector &&
            (currentState.entries.isNotEmpty() || currentState.activeFilePath != null)
        if (!alreadyWarm) {
            val initialPath = request.initialPath?.trim()?.ifEmpty { null }
            val initialDir = initialPath?.substringBeforeLast('/', missingDelimiterValue = "") ?: ""
            fileBrowserStore.loadDirectory(
                profile = profile,
                source = request.source,
                dirPath = initialDir,
                forceRefresh = true,
            )
            if (initialPath != null) {
                fileBrowserStore.openFile(
                    profile = profile,
                    source = request.source,
                    filePath = initialPath,
                    forceRefresh = true,
                )
            }
        }
    }

    // Open externally requested file (e.g. clicking a Changed File in Inspector Info tab).
    LaunchedEffect(externalSelectedFilePath, externalSelectionToken, request.id, profile?.id, isLocked) {
        val targetPath = externalSelectedFilePath?.trim()?.removePrefix("./")
        if (externalSelectionToken > 0L &&
            !targetPath.isNullOrEmpty() &&
            !isLocked &&
            AppLockPolicy.allowsFileBrowserPresentation(isLocked = isLocked)
        ) {
            val dir = targetPath.substringBeforeLast('/', missingDelimiterValue = "")
            fileBrowserStore.loadDirectory(
                profile = profile,
                source = request.source,
                dirPath = dir,
                forceRefresh = false,
            )
            fileBrowserStore.openFile(
                profile = profile,
                source = request.source,
                filePath = targetPath,
                forceRefresh = false,
            )
        }
    }

    // Lazily warm the recursive filename search index as soon as the user types a query.
    LaunchedEffect(uiState.searchQuery, request.id, profile?.id, isLocked) {
        if (!isLocked && uiState.searchQuery.isNotBlank() && !uiState.hasLoadedRecursiveIndex) {
            fileBrowserStore.loadSearchIndexIfNeeded(profile = profile, source = request.source)
        }
    }

    // Scroll to optional initialLine once the target preview is loaded.
    LaunchedEffect(uiState.activePreview?.path, request.initialLine) {
        val targetLine = request.initialLine
        val preview = uiState.activePreview
        if (!didScrollToInitialLine && targetLine != null && preview != null) {
            val idx = (targetLine - 1).coerceIn(0, maxOf(0, preview.lines.lastIndex))
            selectedLine = targetLine.coerceAtLeast(1)
            didScrollToInitialLine = true
            codeListState.scrollToItem(idx)
        }
    }

    DisposableEffect(request.id, isEmbeddedInInspector) {
        onDispose {
            onSearchFocusChanged?.invoke(false)
            if (!isEmbeddedInInspector) {
                fileBrowserStore.clearAll()
            }
        }
    }

    fun copyToClipboard(label: String, text: String, toast: String) {
        try {
            val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
            cm?.setPrimaryClip(ClipData.newPlainText(label, text))
            onHaptic(NativeHapticStyle.LIGHT)
            feedback = CodeReaderFeedback.Info(toast)
        } catch (_: Exception) {
        }
    }

    fun selectedRangeAndSnippet(preview: WorkspaceFilePreviewResponseDto): Triple<Int, Int, String>? {
        val anchor = selectedLine ?: return null
        val allLines = preview.lines
        if (allLines.isEmpty()) return null
        val start = if (expandContextRange) maxOf(1, anchor - 3) else anchor.coerceIn(1, allLines.size)
        val end = if (expandContextRange) minOf(allLines.size, anchor + 3) else anchor.coerceIn(1, allLines.size)
        val snippet = allLines.subList(start - 1, end).joinToString("\n")
        return Triple(start, end, snippet)
    }

    fun triggerAskAgent(preview: WorkspaceFilePreviewResponseDto) {
        if (!AppLockPolicy.allowsFileBrowserPresentation(isLocked = isLocked)) return
        val (start, end, snippet) = selectedRangeAndSnippet(preview) ?: return
        val payload = CodeReaderAskAgentFormatter.buildAskAgentPayload(
            request = request,
            filePath = preview.path,
            lineNumber = start,
            endLineNumber = if (end > start) end else null,
            snippet = snippet,
            language = preview.language,
        )
        if (payload == null) {
            onHaptic(NativeHapticStyle.WARNING)
            feedback = CodeReaderFeedback.Warning("No active agent session linked to this workspace — copy the snippet instead.")
            return
        }
        when (val outcome = onAskAgent(payload)) {
            DiffViewerAskAgentDeliveryOutcome.DeliveredToNativeComposer,
            DiffViewerAskAgentDeliveryOutcome.DispatchedToWebView,
            -> {
                onHaptic(NativeHapticStyle.SUCCESS)
                onAskAgentDelivered()
                if (isEmbeddedInInspector) {
                    selectedLine = null
                    feedback = CodeReaderFeedback.Info("Pre-filled prompt composer (not sent).")
                } else {
                    fileBrowserStore.clearAll()
                    onDismiss()
                }
            }

            is DiffViewerAskAgentDeliveryOutcome.Unavailable -> {
                onHaptic(NativeHapticStyle.WARNING)
                feedback = CodeReaderFeedback.Warning(outcome.reason)
            }
        }
    }

    fun openEntry(entry: WorkspaceFileEntryDto) {
        if (isLocked) return
        onHaptic(NativeHapticStyle.LIGHT)
        feedback = null
        if (entry.kind == WorkspaceFileEntryKind.DIR) {
            fileBrowserStore.updateSearchQuery("")
            scope.launch {
                fileBrowserStore.loadDirectory(profile = profile, source = request.source, dirPath = entry.path)
            }
        } else {
            scope.launch {
                fileBrowserStore.openFile(profile = profile, source = request.source, filePath = entry.path)
            }
        }
    }

    Surface(
        color = LocalPocketColors.current.Elevated,
        modifier = modifier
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
            .testTag(if (isEmbeddedInInspector) "codeReader.embedded" else "codeReader.sheet"),
    ) {
        if (isLocked) {
            LockedPlaceholder("Unlock PocketAgent to browse workspace files.")
        } else {
            Column(modifier = Modifier.fillMaxSize()) {
                // Top bar
                Surface(color = LocalPocketColors.current.Background) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 8.dp, vertical = 6.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            modifier = Modifier.weight(1f),
                        ) {
                            if (isShowingCodePaneOnCompact) {
                                IconButton(
                                    onClick = {
                                        onHaptic(NativeHapticStyle.LIGHT)
                                        fileBrowserStore.clearActiveFile()
                                        feedback = null
                                    },
                                    modifier = Modifier.testTag("codeReader.backToTreeButton"),
                                ) {
                                    Icon(
                                        imageVector = Icons.AutoMirrored.Rounded.ArrowBack,
                                        contentDescription = "Back to file tree",
                                        tint = LocalPocketColors.current.Text,
                                    )
                                }
                            } else {
                                IconButton(
                                    onClick = {
                                        if (!isLocked && !uiState.isLoadingDirectory) {
                                            onHaptic(NativeHapticStyle.LIGHT)
                                            scope.launch {
                                                fileBrowserStore.loadDirectory(
                                                    profile = profile,
                                                    source = request.source,
                                                    dirPath = uiState.currentDirPath,
                                                    forceRefresh = true,
                                                )
                                                uiState.activeFilePath?.let { path ->
                                                    fileBrowserStore.openFile(
                                                        profile = profile,
                                                        source = request.source,
                                                        filePath = path,
                                                        forceRefresh = true,
                                                    )
                                                }
                                            }
                                        }
                                    },
                                    enabled = !isLocked && !uiState.isLoadingDirectory,
                                    modifier = Modifier.testTag("codeReader.refreshButton"),
                                ) {
                                    if (uiState.isLoadingDirectory) {
                                        CircularProgressIndicator(
                                            modifier = Modifier.size(18.dp),
                                            strokeWidth = 2.dp,
                                            color = LocalPocketColors.current.Accent,
                                        )
                                    } else {
                                        Icon(
                                            imageVector = Icons.Rounded.Refresh,
                                            contentDescription = "Refresh files",
                                            tint = LocalPocketColors.current.Text,
                                        )
                                    }
                                }
                            }

                            Column(modifier = Modifier.weight(1f)) {
                                Row(
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                                ) {
                                    Text(
                                        text = if (isShowingCodePaneOnCompact) {
                                            uiState.activePreview?.name
                                                ?: uiState.activeFilePath?.substringAfterLast('/')
                                                ?: "File"
                                        } else {
                                            request.source.displayTitle
                                        },
                                        style = MaterialTheme.typography.titleMedium,
                                        fontWeight = FontWeight.SemiBold,
                                        color = LocalPocketColors.current.Text,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                        modifier = Modifier.weight(1f, fill = false),
                                    )
                                    if (colorBadge != null) {
                                        HostColorBadgePill(
                                            badge = colorBadge,
                                            isDarkSurface = false,
                                            compact = true,
                                        )
                                    }
                                }
                                val subtitle = if (isShowingCodePaneOnCompact) {
                                    uiState.activeFilePath.orEmpty()
                                } else {
                                    uiState.resolvedCwd.ifEmpty {
                                        (request.source as? com.shifamily.pocketagent.core.FileBrowserSource.Workspace)?.cwd
                                            .orEmpty()
                                    }
                                }
                                if (subtitle.isNotEmpty()) {
                                    Text(
                                        text = subtitle,
                                        style = MaterialTheme.typography.labelSmall,
                                        fontFamily = FontFamily.Monospace,
                                        color = LocalPocketColors.current.TextDim,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                }
                            }
                        }

                        Row(verticalAlignment = Alignment.CenterVertically) {
                            val loadedPreview = uiState.activePreview
                            if (loadedPreview != null) {
                                IconButton(
                                    onClick = {
                                        wrapLines = !wrapLines
                                        onHaptic(NativeHapticStyle.SELECTION)
                                    },
                                    modifier = Modifier.testTag("codeReader.wrapToggle"),
                                ) {
                                    Icon(
                                        imageVector = Icons.AutoMirrored.Rounded.WrapText,
                                        contentDescription = if (wrapLines) "Disable line wrap" else "Enable line wrap",
                                        tint = if (wrapLines) LocalPocketColors.current.Accent else LocalPocketColors.current.TextDim,
                                    )
                                }
                                IconButton(
                                    onClick = {
                                        copyToClipboard(
                                            label = loadedPreview.name,
                                            text = loadedPreview.content,
                                            toast = "Copied ${loadedPreview.name} to clipboard.",
                                        )
                                    },
                                    modifier = Modifier.testTag("codeReader.copyFileButton"),
                                ) {
                                    Icon(
                                        imageVector = Icons.Rounded.ContentCopy,
                                        contentDescription = "Copy file contents",
                                        tint = LocalPocketColors.current.Text,
                                    )
                                }
                            }
                            if (!isEmbeddedInInspector) {
                                TextButton(
                                    onClick = { cleanupAndDismiss() },
                                    modifier = Modifier.testTag("codeReader.doneButton"),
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
                }
                HorizontalDivider(color = LocalPocketColors.current.Border)

                // Feedback banner
                val activeFeedback = feedback
                if (activeFeedback != null) {
                    val isWarn = activeFeedback is CodeReaderFeedback.Warning
                    val msg = when (activeFeedback) {
                        is CodeReaderFeedback.Info -> activeFeedback.message
                        is CodeReaderFeedback.Warning -> activeFeedback.message
                    }
                    Surface(
                        color = if (isWarn) LocalPocketColors.current.Warn.copy(alpha = 0.14f) else LocalPocketColors.current.Accent.copy(alpha = 0.12f),
                        modifier = Modifier
                            .fillMaxWidth()
                            .testTag("codeReader.feedbackBanner"),
                    ) {
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 12.dp, vertical = 8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Text(
                                text = msg,
                                style = MaterialTheme.typography.labelMedium,
                                color = if (isWarn) LocalPocketColors.current.Warn else LocalPocketColors.current.Accent,
                                modifier = Modifier.weight(1f),
                            )
                            IconButton(
                                onClick = { feedback = null },
                                modifier = Modifier.size(24.dp),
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

                // Body
                if (supportsDualPane) {
                    Row(modifier = Modifier.weight(1f).fillMaxWidth()) {
                        FileTreePane(
                            uiState = uiState,
                            onQueryChanged = { fileBrowserStore.updateSearchQuery(it) },
                            onSelectBreadcrumb = { crumb ->
                                scope.launch {
                                    fileBrowserStore.loadDirectory(
                                        profile = profile,
                                        source = request.source,
                                        dirPath = crumb.path,
                                    )
                                }
                            },
                            onSelectEntry = ::openEntry,
                            onRetry = {
                                scope.launch {
                                    fileBrowserStore.loadDirectory(
                                        profile = profile,
                                        source = request.source,
                                        dirPath = uiState.currentDirPath,
                                        forceRefresh = true,
                                    )
                                }
                            },
                            onRequestSignIn = onRequestSignIn,
                            onSearchFocusChanged = onSearchFocusChanged,
                            modifier = Modifier
                                .widthIn(min = 260.dp, max = 340.dp)
                                .fillMaxHeight()
                                .background(LocalPocketColors.current.Background),
                        )
                        VerticalDivider(color = LocalPocketColors.current.Border)
                        CodeViewerPane(
                            uiState = uiState,
                            canAskAgent = request.source.askAgentSessionId != null,
                            wrapLines = wrapLines,
                            selectedLine = selectedLine,
                            expandContextRange = expandContextRange,
                            listState = codeListState,
                            onSelectLine = { lineNum ->
                                onHaptic(NativeHapticStyle.SELECTION)
                                if (selectedLine == lineNum) {
                                    selectedLine = null
                                    expandContextRange = false
                                } else {
                                    selectedLine = lineNum
                                }
                            },
                            onToggleExpandRange = {
                                expandContextRange = !expandContextRange
                                onHaptic(NativeHapticStyle.SELECTION)
                            },
                            onClearSelection = {
                                selectedLine = null
                                expandContextRange = false
                            },
                            onCopySnippet = { preview ->
                                val (start, end, snippet) = selectedRangeAndSnippet(preview) ?: return@CodeViewerPane
                                val label = if (end > start) "lines $start-$end" else "line $start"
                                copyToClipboard(label, snippet, "Copied $label to clipboard.")
                            },
                            onAskAgent = ::triggerAskAgent,
                            onRetry = {
                                uiState.activeFilePath?.let { path ->
                                    scope.launch {
                                        fileBrowserStore.openFile(
                                            profile = profile,
                                            source = request.source,
                                            filePath = path,
                                            forceRefresh = true,
                                        )
                                    }
                                }
                            },
                            onRequestSignIn = onRequestSignIn,
                            modifier = Modifier
                                .weight(1f)
                                .fillMaxHeight(),
                        )
                    }
                } else if (isShowingCodePaneOnCompact) {
                    CodeViewerPane(
                        uiState = uiState,
                        canAskAgent = request.source.askAgentSessionId != null,
                        wrapLines = wrapLines,
                        selectedLine = selectedLine,
                        expandContextRange = expandContextRange,
                        listState = codeListState,
                        onSelectLine = { lineNum ->
                            onHaptic(NativeHapticStyle.SELECTION)
                            if (selectedLine == lineNum) {
                                selectedLine = null
                                expandContextRange = false
                            } else {
                                selectedLine = lineNum
                            }
                        },
                        onToggleExpandRange = {
                            expandContextRange = !expandContextRange
                            onHaptic(NativeHapticStyle.SELECTION)
                        },
                        onClearSelection = {
                            selectedLine = null
                            expandContextRange = false
                        },
                        onCopySnippet = { preview ->
                            val (start, end, snippet) = selectedRangeAndSnippet(preview) ?: return@CodeViewerPane
                            val label = if (end > start) "lines $start-$end" else "line $start"
                            copyToClipboard(label, snippet, "Copied $label to clipboard.")
                        },
                        onAskAgent = ::triggerAskAgent,
                        onRetry = {
                            uiState.activeFilePath?.let { path ->
                                scope.launch {
                                    fileBrowserStore.openFile(
                                        profile = profile,
                                        source = request.source,
                                        filePath = path,
                                        forceRefresh = true,
                                    )
                                }
                            }
                        },
                        onRequestSignIn = onRequestSignIn,
                        modifier = Modifier
                            .weight(1f)
                            .fillMaxWidth(),
                    )
                } else {
                    FileTreePane(
                        uiState = uiState,
                        onQueryChanged = { fileBrowserStore.updateSearchQuery(it) },
                        onSelectBreadcrumb = { crumb ->
                            scope.launch {
                                fileBrowserStore.loadDirectory(
                                    profile = profile,
                                    source = request.source,
                                    dirPath = crumb.path,
                                )
                            }
                        },
                        onSelectEntry = ::openEntry,
                        onRetry = {
                            scope.launch {
                                fileBrowserStore.loadDirectory(
                                    profile = profile,
                                    source = request.source,
                                    dirPath = uiState.currentDirPath,
                                    forceRefresh = true,
                                )
                            }
                        },
                        onRequestSignIn = onRequestSignIn,
                        onSearchFocusChanged = onSearchFocusChanged,
                        modifier = Modifier
                            .weight(1f)
                            .fillMaxWidth()
                            .background(LocalPocketColors.current.Background),
                    )
                }
            }
        }
    }
}

@Composable
private fun FileTreePane(
    uiState: NativeFileBrowserUiState,
    onQueryChanged: (String) -> Unit,
    onSelectBreadcrumb: (FileBrowserBreadcrumb) -> Unit,
    onSelectEntry: (WorkspaceFileEntryDto) -> Unit,
    onRetry: () -> Unit,
    onRequestSignIn: (() -> Unit)?,
    onSearchFocusChanged: ((Boolean) -> Unit)? = null,
    modifier: Modifier = Modifier,
) {
    val latestOnSearchFocusChanged by rememberUpdatedState(onSearchFocusChanged)
    DisposableEffect(Unit) {
        onDispose {
            latestOnSearchFocusChanged?.invoke(false)
        }
    }
    Column(modifier = modifier.testTag("codeReader.treePane")) {
        OutlinedTextField(
            value = uiState.searchQuery,
            onValueChange = onQueryChanged,
            singleLine = true,
            placeholder = {
                Text(
                    text = "Search files by name…",
                    style = MaterialTheme.typography.bodySmall,
                    color = LocalPocketColors.current.TextDim,
                )
            },
            leadingIcon = {
                Icon(
                    imageVector = Icons.Rounded.Search,
                    contentDescription = null,
                    tint = LocalPocketColors.current.TextDim,
                    modifier = Modifier.size(18.dp),
                )
            },
            trailingIcon = {
                if (uiState.isLoadingSearchIndex) {
                    CircularProgressIndicator(
                        modifier = Modifier.size(16.dp),
                        strokeWidth = 2.dp,
                        color = LocalPocketColors.current.Accent,
                    )
                } else if (uiState.searchQuery.isNotEmpty()) {
                    IconButton(onClick = { onQueryChanged("") }) {
                        Icon(
                            imageVector = Icons.Rounded.Close,
                            contentDescription = "Clear search",
                            tint = LocalPocketColors.current.TextDim,
                            modifier = Modifier.size(18.dp),
                        )
                    }
                }
            },
            shape = RoundedCornerShape(12.dp),
            colors = OutlinedTextFieldDefaults.colors(
                focusedContainerColor = LocalPocketColors.current.Elevated,
                unfocusedContainerColor = LocalPocketColors.current.Elevated,
                focusedBorderColor = LocalPocketColors.current.Accent,
                unfocusedBorderColor = LocalPocketColors.current.Border,
            ),
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 12.dp, vertical = 8.dp)
                .onFocusChanged { latestOnSearchFocusChanged?.invoke(it.isFocused) }
                .testTag("codeReader.searchField"),
        )

        val isSearching = uiState.searchQuery.isNotBlank()
        if (!isSearching) {
            // Breadcrumbs
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .horizontalScroll(rememberScrollState())
                    .padding(horizontal = 12.dp, vertical = 4.dp)
                    .testTag("codeReader.breadcrumbs"),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(2.dp),
            ) {
                val crumbs = uiState.breadcrumbSegments
                crumbs.forEachIndexed { idx, crumb ->
                    val isLast = idx == crumbs.lastIndex
                    Text(
                        text = crumb.label,
                        style = MaterialTheme.typography.labelMedium,
                        fontWeight = if (isLast) FontWeight.SemiBold else FontWeight.Normal,
                        color = if (isLast) LocalPocketColors.current.Text else LocalPocketColors.current.Accent,
                        modifier = Modifier
                            .clip(RoundedCornerShape(6.dp))
                            .clickable(enabled = !isLast) { onSelectBreadcrumb(crumb) }
                            .padding(horizontal = 6.dp, vertical = 4.dp),
                    )
                    if (!isLast) {
                        Icon(
                            imageVector = Icons.Rounded.ChevronRight,
                            contentDescription = null,
                            tint = LocalPocketColors.current.TextDim,
                            modifier = Modifier.size(14.dp),
                        )
                    }
                }
                if (uiState.isCurrentDirTruncated) {
                    Spacer(Modifier.width(6.dp))
                    Text(
                        text = "Truncated",
                        style = MaterialTheme.typography.labelSmall,
                        color = LocalPocketColors.current.Warn,
                        modifier = Modifier
                            .background(LocalPocketColors.current.Warn.copy(alpha = 0.14f), RoundedCornerShape(6.dp))
                            .padding(horizontal = 6.dp, vertical = 2.dp),
                    )
                }
            }
            HorizontalDivider(color = LocalPocketColors.current.Border)
        } else if (uiState.isRecursiveIndexTruncated) {
            Text(
                text = "Search index capped at server limit; some deep files may be omitted.",
                style = MaterialTheme.typography.labelSmall,
                color = LocalPocketColors.current.Warn,
                modifier = Modifier.padding(horizontal = 14.dp, vertical = 4.dp),
            )
        }

        val err = uiState.directoryError
        when {
            err != null && !isSearching -> {
                ErrorPane(
                    message = err,
                    requiresSignIn = uiState.requiresWebLogin,
                    onRetry = onRetry,
                    onRequestSignIn = onRequestSignIn,
                    dark = false,
                )
            }

            uiState.isLoadingDirectory && uiState.entries.isEmpty() && !isSearching -> {
                Box(modifier = Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                    CircularProgressIndicator(color = LocalPocketColors.current.Accent)
                }
            }

            isSearching -> {
                val matches = remember(uiState.searchQuery, uiState.hasLoadedRecursiveIndex, uiState.recursiveIndex, uiState.entries) {
                    uiState.fuzzySearchMatches
                }
                if (matches.isEmpty()) {
                    Box(
                        modifier = Modifier.fillMaxSize().padding(24.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        Text(
                            text = if (uiState.isLoadingSearchIndex) {
                                "Indexing repository…"
                            } else {
                                "No files match \"${uiState.searchQuery.trim()}\"."
                            },
                            style = MaterialTheme.typography.bodyMedium,
                            color = LocalPocketColors.current.TextDim,
                        )
                    }
                } else {
                    LazyColumn(
                        modifier = Modifier.fillMaxSize().testTag("codeReader.searchResults"),
                        contentPadding = PaddingValues(vertical = 4.dp),
                    ) {
                        items(matches, key = { "match:${it.id}" }) { match ->
                            FileEntryRow(
                                entry = match.entry,
                                isSelected = uiState.activeFilePath == match.entry.path,
                                showRelativeParent = true,
                                onClick = { onSelectEntry(match.entry) },
                            )
                        }
                    }
                }
            }

            uiState.entries.isEmpty() -> {
                Box(
                    modifier = Modifier.fillMaxSize().padding(24.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    Text(
                        text = "This directory is empty.",
                        style = MaterialTheme.typography.bodyMedium,
                        color = LocalPocketColors.current.TextDim,
                    )
                }
            }

            else -> {
                LazyColumn(
                    modifier = Modifier.fillMaxSize().testTag("codeReader.fileList"),
                    contentPadding = PaddingValues(vertical = 4.dp),
                ) {
                    items(uiState.entries, key = { "entry:${it.id}" }) { entry ->
                        FileEntryRow(
                            entry = entry,
                            isSelected = uiState.activeFilePath == entry.path,
                            showRelativeParent = false,
                            onClick = { onSelectEntry(entry) },
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun FileEntryRow(
    entry: WorkspaceFileEntryDto,
    isSelected: Boolean,
    showRelativeParent: Boolean,
    onClick: () -> Unit,
) {
    val isDir = entry.kind == WorkspaceFileEntryKind.DIR
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .background(if (isSelected) LocalPocketColors.current.Accent.copy(alpha = 0.10f) else Color.Transparent)
            .clickable(onClick = onClick)
            .padding(horizontal = 14.dp, vertical = 10.dp)
            .testTag("codeReader.entry.${entry.path}"),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Icon(
            imageVector = if (isDir) Icons.Rounded.Folder else Icons.AutoMirrored.Rounded.InsertDriveFile,
            contentDescription = null,
            tint = if (isDir) LocalPocketColors.current.Accent else LocalPocketColors.current.TextDim,
            modifier = Modifier.size(19.dp),
        )
        Column(modifier = Modifier.weight(1f)) {
            Text(
                text = entry.name,
                style = MaterialTheme.typography.bodyMedium,
                fontWeight = if (isDir || isSelected) FontWeight.Medium else FontWeight.Normal,
                color = if (isSelected) LocalPocketColors.current.Accent else LocalPocketColors.current.Text,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            if (showRelativeParent && entry.parentDirectory.isNotEmpty()) {
                Text(
                    text = entry.parentDirectory,
                    style = MaterialTheme.typography.labelSmall,
                    fontFamily = FontFamily.Monospace,
                    color = LocalPocketColors.current.TextDim,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
        entry.formattedSize?.let { sizeText ->
            Text(
                text = sizeText,
                style = MaterialTheme.typography.labelSmall,
                fontFamily = FontFamily.Monospace,
                color = LocalPocketColors.current.TextDim,
            )
        }
        if (isDir) {
            Icon(
                imageVector = Icons.Rounded.ChevronRight,
                contentDescription = null,
                tint = LocalPocketColors.current.TextDim,
                modifier = Modifier.size(16.dp),
            )
        }
    }
}

@Composable
private fun CodeViewerPane(
    uiState: NativeFileBrowserUiState,
    canAskAgent: Boolean,
    wrapLines: Boolean,
    selectedLine: Int?,
    expandContextRange: Boolean,
    listState: androidx.compose.foundation.lazy.LazyListState,
    onSelectLine: (Int) -> Unit,
    onToggleExpandRange: () -> Unit,
    onClearSelection: () -> Unit,
    onCopySnippet: (WorkspaceFilePreviewResponseDto) -> Unit,
    onAskAgent: (WorkspaceFilePreviewResponseDto) -> Unit,
    onRetry: () -> Unit,
    onRequestSignIn: (() -> Unit)?,
    modifier: Modifier = Modifier,
) {
    Column(
        modifier = modifier
            .background(PocketColors.Console)
            .testTag("codeReader.codePane"),
    ) {
        val preview = uiState.activePreview
        val err = uiState.fileError
        when {
            uiState.activeFilePath == null -> {
                Box(
                    modifier = Modifier.fillMaxSize().padding(32.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    Column(
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.Code,
                            contentDescription = null,
                            tint = CodeCommentColor,
                            modifier = Modifier.size(36.dp),
                        )
                        Text(
                            text = "Select a file to read",
                            style = MaterialTheme.typography.titleSmall,
                            color = PocketColors.ConsoleText,
                        )
                        Text(
                            text = "Tap any line to copy a snippet or pre-fill Ask Agent.",
                            style = MaterialTheme.typography.bodySmall,
                            color = CodeCommentColor,
                            textAlign = TextAlign.Center,
                        )
                    }
                }
            }

            err != null -> {
                ErrorPane(
                    message = err,
                    requiresSignIn = uiState.requiresWebLogin,
                    onRetry = onRetry,
                    onRequestSignIn = onRequestSignIn,
                    dark = true,
                )
            }

            uiState.isLoadingFile && preview == null -> {
                Box(modifier = Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                    CircularProgressIndicator(color = LocalPocketColors.current.Accent)
                }
            }

            preview != null -> {
                // Metadata bar
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .background(CodeGutterBackground)
                        .padding(horizontal = 12.dp, vertical = 6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Text(
                        text = preview.path,
                        fontSize = 11.sp,
                        fontFamily = FontFamily.Monospace,
                        color = PocketColors.ConsoleText.copy(alpha = 0.85f),
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f),
                    )
                    preview.language?.takeIf { it.isNotBlank() }?.let { lang ->
                        Text(
                            text = lang,
                            fontSize = 10.sp,
                            fontFamily = FontFamily.Monospace,
                            fontWeight = FontWeight.SemiBold,
                            color = CodeTypeColor,
                        )
                    }
                    val totalLines = maxOf(preview.lineCount, preview.lines.size)
                    Text(
                        text = "$totalLines lines",
                        fontSize = 10.sp,
                        fontFamily = FontFamily.Monospace,
                        color = CodeCommentColor,
                    )
                    if (preview.truncated) {
                        Text(
                            text = "Truncated",
                            fontSize = 10.sp,
                            fontWeight = FontWeight.SemiBold,
                            color = Color(0xFFFFD166),
                            modifier = Modifier
                                .background(Color(0xFFFFD166).copy(alpha = 0.16f), RoundedCornerShape(4.dp))
                                .padding(horizontal = 5.dp, vertical = 1.dp),
                        )
                    }
                }
                HorizontalDivider(color = Color.White.copy(alpha = 0.08f))

                val lines = remember(preview.path, preview.content) { preview.lines }
                val gutterDigits = remember(lines.size) { maxOf(3, lines.size.toString().length) }
                val gutterWidthDp = remember(gutterDigits) { (gutterDigits * 9 + 14).dp }
                val horizontalScroll = rememberScrollState()

                val selectedStart by remember(selectedLine, expandContextRange, lines.size) {
                    val s = selectedLine?.let { if (expandContextRange) maxOf(1, it - 3) else it } ?: -1
                    mutableIntStateOf(s)
                }
                val selectedEnd by remember(selectedLine, expandContextRange, lines.size) {
                    val e = selectedLine?.let { if (expandContextRange) minOf(lines.size, it + 3) else it } ?: -1
                    mutableIntStateOf(e)
                }

                Box(
                    modifier = Modifier
                        .weight(1f)
                        .fillMaxWidth(),
                ) {
                    if (lines.isEmpty()) {
                        Box(modifier = Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                            Text(
                                text = "(Empty file)",
                                fontFamily = FontFamily.Monospace,
                                fontSize = 13.sp,
                                color = CodeCommentColor,
                            )
                        }
                    } else {
                        LazyColumn(
                            state = listState,
                            modifier = Modifier
                                .fillMaxSize()
                                .then(if (!wrapLines) Modifier.horizontalScroll(horizontalScroll) else Modifier)
                                .testTag("codeReader.codeLines"),
                            contentPadding = PaddingValues(vertical = 8.dp),
                        ) {
                            itemsIndexed(
                                items = lines,
                                key = { idx, _ -> idx },
                            ) { idx, rawLine ->
                                val lineNumber = idx + 1
                                val isLineSelected = selectedStart in 1..selectedEnd &&
                                    lineNumber in selectedStart..selectedEnd
                                val highlighted = remember(rawLine, preview.language) {
                                    buildHighlightedLine(rawLine, preview.language)
                                }
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .background(if (isLineSelected) CodeSelectedLineBackground else Color.Transparent)
                                        .clickable { onSelectLine(lineNumber) }
                                        .padding(end = 16.dp)
                                        .testTag("codeReader.line.$lineNumber"),
                                    verticalAlignment = Alignment.Top,
                                ) {
                                    Text(
                                        text = lineNumber.toString(),
                                        fontSize = 12.sp,
                                        lineHeight = 19.sp,
                                        fontFamily = FontFamily.Monospace,
                                        color = if (isLineSelected) PocketColors.ConsoleText else CodeCommentColor.copy(alpha = 0.72f),
                                        textAlign = TextAlign.End,
                                        modifier = Modifier
                                            .width(gutterWidthDp)
                                            .background(if (isLineSelected) CodeSelectedLineBackground else CodeGutterBackground)
                                            .padding(horizontal = 8.dp, vertical = 1.dp),
                                    )
                                    Text(
                                        text = if (highlighted.isEmpty()) AnnotatedString(" ") else highlighted,
                                        fontSize = 12.5.sp,
                                        lineHeight = 19.sp,
                                        fontFamily = FontFamily.Monospace,
                                        softWrap = wrapLines,
                                        maxLines = if (wrapLines) Int.MAX_VALUE else 1,
                                        modifier = Modifier.padding(start = 10.dp, top = 1.dp, bottom = 1.dp),
                                    )
                                }
                            }
                        }
                    }
                }

                // Tap-any-line selection bar (strictly pre-fills Ask Agent, never auto-sends).
                if (selectedLine != null && lines.isNotEmpty()) {
                    HorizontalDivider(color = Color.White.copy(alpha = 0.14f))
                    Surface(
                        color = CodeGutterBackground,
                        modifier = Modifier
                            .fillMaxWidth()
                            .testTag("codeReader.lineActionBar"),
                    ) {
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .horizontalScroll(rememberScrollState())
                                .padding(horizontal = 12.dp, vertical = 8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Text(
                                text = if (selectedEnd > selectedStart) {
                                    "L$selectedStart–$selectedEnd"
                                } else {
                                    "Line $selectedLine"
                                },
                                fontSize = 12.sp,
                                fontFamily = FontFamily.Monospace,
                                fontWeight = FontWeight.SemiBold,
                                color = PocketColors.ConsoleText,
                            )

                            if (canAskAgent) {
                                Button(
                                    onClick = { onAskAgent(preview) },
                                    shape = RoundedCornerShape(10.dp),
                                    colors = ButtonDefaults.buttonColors(containerColor = LocalPocketColors.current.Accent),
                                    contentPadding = PaddingValues(horizontal = 12.dp, vertical = 6.dp),
                                    modifier = Modifier
                                        .height(34.dp)
                                        .testTag("codeReader.askAgentButton"),
                                ) {
                                    Icon(
                                        imageVector = Icons.AutoMirrored.Rounded.Chat,
                                        contentDescription = null,
                                        tint = Color.White,
                                        modifier = Modifier.size(14.dp),
                                    )
                                    Spacer(Modifier.width(5.dp))
                                    Text(
                                        text = "Ask Agent",
                                        fontSize = 12.sp,
                                        fontWeight = FontWeight.SemiBold,
                                        color = Color.White,
                                    )
                                }
                            }

                            OutlinedButton(
                                onClick = { onCopySnippet(preview) },
                                shape = RoundedCornerShape(10.dp),
                                border = BorderStroke(1.dp, Color.White.copy(alpha = 0.28f)),
                                contentPadding = PaddingValues(horizontal = 10.dp, vertical = 6.dp),
                                modifier = Modifier
                                    .height(34.dp)
                                    .testTag("codeReader.copySnippetButton"),
                            ) {
                                Icon(
                                    imageVector = Icons.Rounded.ContentCopy,
                                    contentDescription = null,
                                    tint = PocketColors.ConsoleText,
                                    modifier = Modifier.size(13.dp),
                                )
                                Spacer(Modifier.width(4.dp))
                                Text(
                                    text = "Copy",
                                    fontSize = 12.sp,
                                    color = PocketColors.ConsoleText,
                                )
                            }

                            OutlinedButton(
                                onClick = onToggleExpandRange,
                                shape = RoundedCornerShape(10.dp),
                                border = BorderStroke(
                                    1.dp,
                                    if (expandContextRange) LocalPocketColors.current.Accent else Color.White.copy(alpha = 0.22f),
                                ),
                                contentPadding = PaddingValues(horizontal = 10.dp, vertical = 6.dp),
                                modifier = Modifier
                                    .height(34.dp)
                                    .testTag("codeReader.expandRangeButton"),
                            ) {
                                Icon(
                                    imageVector = Icons.Rounded.UnfoldMore,
                                    contentDescription = null,
                                    tint = if (expandContextRange) CodeNumberColor else PocketColors.ConsoleText,
                                    modifier = Modifier.size(13.dp),
                                )
                                Spacer(Modifier.width(4.dp))
                                Text(
                                    text = if (expandContextRange) "±3 ON" else "±3 lines",
                                    fontSize = 11.sp,
                                    color = if (expandContextRange) CodeNumberColor else PocketColors.ConsoleText,
                                )
                            }

                            IconButton(
                                onClick = onClearSelection,
                                modifier = Modifier.size(32.dp),
                            ) {
                                Icon(
                                    imageVector = Icons.Rounded.Close,
                                    contentDescription = "Clear line selection",
                                    tint = CodeCommentColor,
                                    modifier = Modifier.size(16.dp),
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}

private fun buildHighlightedLine(line: String, language: String?): AnnotatedString {
    val tokens = CodeReaderSyntaxHighlighter.tokenizeLine(line, language)
    if (tokens.isEmpty()) return AnnotatedString("")
    return buildAnnotatedString {
        for (token in tokens) {
            val color = when (token.kind) {
                NativeCodeTokenKind.PLAIN -> PocketColors.ConsoleText
                NativeCodeTokenKind.KEYWORD -> CodeKeywordColor
                NativeCodeTokenKind.STRING -> CodeStringColor
                NativeCodeTokenKind.COMMENT -> CodeCommentColor
                NativeCodeTokenKind.NUMBER -> CodeNumberColor
                NativeCodeTokenKind.TYPE_NAME -> CodeTypeColor
            }
            withStyle(SpanStyle(color = color)) {
                append(token.text)
            }
        }
    }
}

@Composable
private fun ErrorPane(
    message: String,
    requiresSignIn: Boolean,
    onRetry: () -> Unit,
    onRequestSignIn: (() -> Unit)?,
    dark: Boolean,
) {
    Box(
        modifier = Modifier
            .fillMaxSize()
            .padding(24.dp),
        contentAlignment = Alignment.Center,
    ) {
        Column(
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Icon(
                imageVector = Icons.Rounded.WarningAmber,
                contentDescription = null,
                tint = if (dark) Color(0xFFFFD166) else LocalPocketColors.current.Warn,
                modifier = Modifier.size(28.dp),
            )
            Text(
                text = message,
                style = MaterialTheme.typography.bodyMedium,
                color = if (dark) PocketColors.ConsoleText else LocalPocketColors.current.Text,
                textAlign = TextAlign.Center,
            )
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                if (requiresSignIn && onRequestSignIn != null) {
                    Button(onClick = onRequestSignIn) {
                        Text("Sign In")
                    }
                }
                OutlinedButton(onClick = onRetry) {
                    Text(
                        text = "Retry",
                        color = if (dark) PocketColors.ConsoleText else LocalPocketColors.current.Text,
                    )
                }
            }
        }
    }
}

@Composable
private fun LockedPlaceholder(message: String) {
    Box(modifier = Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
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
                text = message,
                style = MaterialTheme.typography.bodyMedium,
                color = LocalPocketColors.current.TextDim,
            )
        }
    }
}
