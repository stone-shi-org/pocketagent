package com.shifamily.pocketagent.ui.notes

import android.Manifest
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.IntrinsicSize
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
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
import androidx.compose.material.icons.automirrored.rounded.HelpOutline
import androidx.compose.material.icons.automirrored.rounded.Send
import androidx.compose.material.icons.rounded.AutoAwesome
import androidx.compose.material.icons.rounded.BorderColor
import androidx.compose.material.icons.rounded.BugReport
import androidx.compose.material.icons.rounded.Check
import androidx.compose.material.icons.rounded.CheckBox
import androidx.compose.material.icons.rounded.CheckBoxOutlineBlank
import androidx.compose.material.icons.rounded.CheckCircleOutline
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.CloudOff
import androidx.compose.material.icons.rounded.ContentCopy
import androidx.compose.material.icons.rounded.Description
import androidx.compose.material.icons.rounded.Edit
import androidx.compose.material.icons.rounded.EditNote
import androidx.compose.material.icons.rounded.ErrorOutline
import androidx.compose.material.icons.rounded.ExpandLess
import androidx.compose.material.icons.rounded.ExpandMore
import androidx.compose.material.icons.rounded.FormatQuote
import androidx.compose.material.icons.rounded.History
import androidx.compose.material.icons.rounded.Info
import androidx.compose.material.icons.rounded.Lightbulb
import androidx.compose.material.icons.rounded.Menu
import androidx.compose.material.icons.rounded.Mic
import androidx.compose.material.icons.rounded.MicOff
import androidx.compose.material.icons.rounded.QrCode2
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material.icons.rounded.School
import androidx.compose.material.icons.rounded.Search
import androidx.compose.material.icons.rounded.Style
import androidx.compose.material.icons.rounded.Translate
import androidx.compose.material.icons.rounded.WarningAmber
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Badge
import androidx.compose.material3.BadgedBox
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
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withLink
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.shifamily.pocketagent.audio.AudioFocusManager
import com.shifamily.pocketagent.audio.OnDeviceSpeechRecognizer
import com.shifamily.pocketagent.core.ExpectedExternalActivityKind
import com.shifamily.pocketagent.core.NativeAnnotationDraft
import com.shifamily.pocketagent.core.NativeAnnotationsAskAIFormatter
import com.shifamily.pocketagent.core.NativeAnnotationsUiState
import com.shifamily.pocketagent.core.NativeCodeHighlighter
import com.shifamily.pocketagent.core.NativeCodeTokenKind
import com.shifamily.pocketagent.core.NativeHapticStyle
import com.shifamily.pocketagent.core.NativeLearningNoteContext
import com.shifamily.pocketagent.core.NativeMarkdownInlineSegment
import com.shifamily.pocketagent.core.NativeMarkdownTableAlignment
import com.shifamily.pocketagent.core.NativeNoteAnnotation
import com.shifamily.pocketagent.core.NativeNoteDocument
import com.shifamily.pocketagent.core.NativeNoteEditorUiState
import com.shifamily.pocketagent.core.NativeNoteFindEngine
import com.shifamily.pocketagent.core.NativeNoteMarkdownBlock
import com.shifamily.pocketagent.core.NativeNoteMarkdownParser
import com.shifamily.pocketagent.core.NativeNoteOutlineExtractor
import com.shifamily.pocketagent.core.NativeNoteOutlineHeading
import com.shifamily.pocketagent.core.NativeNoteReaderListIndexMapper
import com.shifamily.pocketagent.core.NativeNoteRichDocumentParser
import com.shifamily.pocketagent.core.NativeNoteSelectionContext
import com.shifamily.pocketagent.core.NativeNoteTranslateContext
import com.shifamily.pocketagent.core.NativeNoteTranslateParser
import com.shifamily.pocketagent.core.NativeNotesPathPolicy
import com.shifamily.pocketagent.core.NativeNotesUiState
import com.shifamily.pocketagent.core.NativeRemoteNoteUpdateNotice
import com.shifamily.pocketagent.core.NativeVaultTreeEntry
import com.shifamily.pocketagent.core.OfflineCachedNote
import com.shifamily.pocketagent.core.OnDeviceSummaryConfig
import com.shifamily.pocketagent.core.Origin
import com.shifamily.pocketagent.core.OriginGuard
import com.shifamily.pocketagent.core.QuickLookTempStaging
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.security.rememberAppLockAwareLauncherForActivityResult
import com.shifamily.pocketagent.ui.fastpath.ChatImagePreviewTarget
import com.shifamily.pocketagent.ui.theme.PocketColors
import com.shifamily.pocketagent.ui.theme.LocalPocketColors
import com.shifamily.pocketagent.ui.theme.PocketColorPalette
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/**
 * Clean light-mode Compose Markdown reader for `NativeNoteDocument` (`PA-409`, mirroring iOS PA-396).
 *
 * Supports YAML frontmatter metadata, headings with anchor scrolling, GFM pipe tables,
 * dark syntax-tinted code cards with 1-tap Copy, foldable Obsidian callouts, tappable
 * `[[wikilinks]]`, live `- [ ]` checkboxes with `baseVersion` 409 conflict reload,
 * an idempotent bottom Quick Append Bullet / Voice Note bar, and a persistent
 * **Full Editor / Ink** handoff button opening that exact note in pre-warmed WebView.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun NativeNoteReaderScreen(
    document: NativeNoteDocument,
    uiState: NativeNotesUiState,
    showBackButton: Boolean,
    showSidebarToggle: Boolean = false,
    onToggleSidebar: (() -> Unit)? = null,
    isLocked: Boolean,
    audioFocusManager: AudioFocusManager?,
    onBack: () -> Unit,
    onReloadNote: () -> Unit,
    onToggleCheckbox: (line: Int) -> Unit,
    onWikilinkTap: (rawInner: String) -> Unit,
    onOpenFullEditor: (hashRoute: String) -> Unit,
    onStartFlashcardStudy: (() -> Unit)? = null,
    onShareRouteQr: ((hashRoute: String) -> Unit)? = null,
    showSummarizeAction: Boolean = false,
    onSummarizeNote: ((text: String, sourceTitle: String) -> Unit)? = null,
    onQuickAppendDraftChange: (String) -> Unit,
    onSubmitQuickAppend: () -> Unit,
    onDismissBanners: () -> Unit,
    editorState: NativeNoteEditorUiState? = null,
    annotationsState: NativeAnnotationsUiState? = null,
    vaultEntries: List<NativeVaultTreeEntry> = emptyList(),
    aliasesByPath: Map<String, List<String>> = emptyMap(),
    onStartQuickEdit: (() -> Unit)? = null,
    onEditorDraftChange: ((String) -> Unit)? = null,
    onEditorSave: (() -> Unit)? = null,
    onEditorReloadConflict: (() -> Unit)? = null,
    onEditorKeepMineConflict: (() -> Unit)? = null,
    onEditorExit: (() -> Unit)? = null,
    onEditorDismissMessages: (() -> Unit)? = null,
    onResumeUnsavedDraft: (() -> Unit)? = null,
    onDiscardUnsavedDraft: (() -> Unit)? = null,
    onCreateAnnotation: ((NativeAnnotationDraft) -> Unit)? = null,
    onUpdateAnnotation: ((String, NativeAnnotationDraft) -> Unit)? = null,
    onDeleteAnnotation: ((String) -> Unit)? = null,
    onRefreshAnnotations: (() -> Unit)? = null,
    onAskVaultAI: ((promptText: String) -> Unit)? = null,
    remoteUpdateNotice: NativeRemoteNoteUpdateNotice? = null,
    isLoadingRemoteCompare: Boolean = false,
    isUploadingAttachment: Boolean = false,
    onReloadRemoteUpdate: (() -> Unit)? = null,
    onCompareRemoteUpdate: (() -> Unit)? = null,
    onOverwriteRemoteUpdate: ((serverVersion: String) -> Unit)? = null,
    onDismissRemoteUpdate: (() -> Unit)? = null,
    onUploadAttachment: (suspend (NotesPickedAttachment) -> String?)? = null,
    onTagTap: ((String) -> Unit)? = null,
    onSelectBacklinkMention: ((sourcePath: String, line: Int?) -> Unit)? = null,
    onRefreshBacklinks: (() -> Unit)? = null,
    toggleBacklinksToken: Int = 0,
    profile: ServerProfile? = null,
    cookieHeaderProvider: ((Origin) -> String?)? = null,
    quickLookTempStaging: QuickLookTempStaging? = null,
    isOnline: Boolean = true,
    onForward: (() -> Unit)? = null,
    onSelectBreadcrumbFolder: ((String) -> Unit)? = null,
    onNavigateEmbeddedNote: ((path: String, heading: String?) -> Unit)? = null,
    toggleFindToken: Int = 0,
    toggleOutlineToken: Int = 0,
    lessonContext: NativeLearningNoteContext? = null,
    isUpdatingMastery: Boolean = false,
    masteryConflictMessage: String? = null,
    masteryErrorMessage: String? = null,
    onSelectMastery: ((Int) -> Unit)? = null,
    onNavigateLessonNote: ((String) -> Unit)? = null,
    onRequestTranslate: ((text: String, ctx: NativeNoteTranslateContext?) -> Unit)? = null,
    onRequestVersionHistory: (() -> Unit)? = null,
    onAskVaultAIWithContext: ((promptText: String?, selection: NativeNoteSelectionContext?) -> Unit)? = null,
    onToggleAutosave: ((Boolean) -> Unit)? = null,
    onOpenVaultChat: (() -> Unit)? = null,
    onHaptic: (NativeHapticStyle) -> Unit = {},
    modifier: Modifier = Modifier,
) {
    if (isLocked) return

    val originGuard = remember(profile?.urlString) {
        profile?.urlString?.let { OriginGuard.fromUrlString(it) }
    }
    var activeImagePreview by remember(document.id, isLocked) { mutableStateOf<ChatImagePreviewTarget?>(null) }
    val richContext = remember(
        profile?.urlString,
        originGuard,
        cookieHeaderProvider,
        document.vaultId,
        document.hostId,
        document.path,
        vaultEntries,
        aliasesByPath,
        uiState.embeddedNoteContents,
        uiState.failedEmbeddedNotePaths,
        uiState.isTreeTruncated,
        isOnline,
        isLocked,
        onNavigateEmbeddedNote,
    ) {
        NotesRichRenderContext(
            baseUrlString = profile?.urlString,
            originGuard = originGuard,
            cookieHeaderProvider = cookieHeaderProvider,
            vaultId = document.vaultId,
            hostId = document.hostId,
            sourcePath = document.path,
            entries = vaultEntries,
            aliasesByPath = aliasesByPath,
            embeddedNoteContents = uiState.embeddedNoteContents,
            failedEmbeddedNotePaths = uiState.failedEmbeddedNotePaths,
            isTreeTruncated = uiState.isTreeTruncated,
            isOnline = isOnline,
            isLocked = isLocked,
            embedDepth = 0,
            visitedPaths = setOf(document.path.lowercase(java.util.Locale.US)),
            onNavigateEmbeddedNote = { path, heading ->
                onHaptic(NativeHapticStyle.LIGHT)
                onNavigateEmbeddedNote?.invoke(path, heading)
                    ?: onWikilinkTap(if (heading.isNullOrBlank()) path else "$path#$heading")
            },
            onOpenImagePreview = { target ->
                if (!isLocked) {
                    onHaptic(NativeHapticStyle.LIGHT)
                    activeImagePreview = target
                }
            },
        )
    }

    if (editorState != null &&
        editorState.matches(document) &&
        onEditorDraftChange != null &&
        onEditorSave != null &&
        onEditorExit != null
    ) {
        NativeNoteEditorScreen(
            document = document,
            editorState = editorState,
            vaultEntries = vaultEntries,
            aliasesByPath = aliasesByPath,
            isLocked = isLocked,
            audioFocusManager = audioFocusManager,
            onDraftChange = onEditorDraftChange,
            onSave = onEditorSave,
            onReloadConflict = onEditorReloadConflict ?: {},
            onKeepMineConflict = onEditorKeepMineConflict ?: {},
            onExitWithoutSaving = onEditorExit,
            onOpenFullEditor = onOpenFullEditor,
            onDismissMessages = onEditorDismissMessages ?: {},
            remoteUpdateNotice = remoteUpdateNotice,
            isLoadingRemoteCompare = isLoadingRemoteCompare,
            isUploadingAttachment = isUploadingAttachment,
            onReloadRemoteUpdate = onReloadRemoteUpdate,
            onCompareRemoteUpdate = onCompareRemoteUpdate,
            onOverwriteRemoteUpdate = onOverwriteRemoteUpdate,
            onDismissRemoteUpdate = onDismissRemoteUpdate,
            onUploadAttachment = onUploadAttachment,
            toggleFindToken = toggleFindToken,
            richContext = richContext,
            onToggleAutosave = onToggleAutosave,
            onRequestTranslate = onRequestTranslate,
            onRequestVersionHistory = onRequestVersionHistory,
            onHaptic = onHaptic,
            modifier = modifier,
        )
        return
    }

    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var showAnnotationsSheet by remember(document.id) { mutableStateOf(false) }
    var inspectingAnnotation by remember(document.id, isLocked) { mutableStateOf<NativeNoteAnnotation?>(null) }
    var showBacklinks by remember(document.id, isLocked) { mutableStateOf(false) }
    var showOutline by remember(document.id, isLocked) { mutableStateOf(false) }
    var showFindBar by remember(document.id, isLocked) { mutableStateOf(false) }
    var findQuery by remember(document.id, isLocked) { mutableStateOf("") }
    var findFocusToken by remember(document.id, isLocked) { mutableIntStateOf(0) }
    var activeFindMatchIndex by remember(document.id, isLocked) { mutableIntStateOf(0) }
    var highlightedBlockIndex by remember(document.id) { mutableStateOf<Int?>(null) }
    val supportsBacklinks = !document.isOfflineFallback &&
        !uiState.isOfflineMode &&
        NativeNotesPathPolicy.isMarkdownPath(document.path) &&
        onSelectBacklinkMention != null
    val activeAnnotations = remember(annotationsState, document.id) {
        if (annotationsState != null &&
            annotationsState.matches(document.vaultId, document.hostId, document.path)
        ) {
            annotationsState.annotations
        } else {
            emptyList()
        }
    }
    val parsed = remember(document.id, document.content) {
        NativeNoteRichDocumentParser.parse(document.content)
    }
    val outlineHeadings = remember(document.id, document.content, parsed) {
        NativeNoteOutlineExtractor.extract(document.content, parsed)
    }
    val readFindMatches = remember(parsed, findQuery, showFindBar) {
        if (showFindBar) {
            NativeNoteFindEngine.findReadModeMatches(parsed, findQuery)
        } else {
            emptyList()
        }
    }
    val clampedFindIndex = if (readFindMatches.isEmpty()) 0 else activeFindMatchIndex.coerceIn(0, readFindMatches.lastIndex)
    val activeReadFindMatch = readFindMatches.getOrNull(clampedFindIndex)

    val lessonStripHandler = onSelectMastery
    val activeLessonContext = if (lessonContext?.shouldShowLessonHeaderStrip == true && lessonStripHandler != null) {
        lessonContext
    } else {
        null
    }
    val showsLessonHeaderStrip = activeLessonContext != null

    val listState = rememberLazyListState()
    val activeOutlineHeadingId by remember(outlineHeadings, showsLessonHeaderStrip) {
        derivedStateOf {
            val firstBlockIdx = NativeNoteReaderListIndexMapper.firstVisibleBlockIndex(
                firstVisibleListItemIndex = listState.firstVisibleItemIndex,
                showsLessonHeaderStrip = showsLessonHeaderStrip,
            )
            outlineHeadings.lastOrNull { (it.blockIndex ?: Int.MAX_VALUE) <= firstBlockIdx }?.id
                ?: outlineHeadings.firstOrNull()?.id
        }
    }

    LaunchedEffect(toggleBacklinksToken) {
        if (toggleBacklinksToken > 0 && supportsBacklinks && !isLocked) {
            val next = !showBacklinks
            showBacklinks = next
            if (next) showOutline = false
        }
    }

    LaunchedEffect(toggleOutlineToken) {
        if (toggleOutlineToken > 0 && !isLocked && NativeNotesPathPolicy.isMarkdownPath(document.path)) {
            val next = !showOutline
            showOutline = next
            if (next) showBacklinks = false
        }
    }

    LaunchedEffect(toggleFindToken) {
        if (toggleFindToken > 0 && !isLocked) {
            showFindBar = true
            findFocusToken += 1
        }
    }

    LaunchedEffect(findQuery) {
        activeFindMatchIndex = 0
    }

    LaunchedEffect(showFindBar, activeReadFindMatch?.blockIndex, activeReadFindMatch?.index, showsLessonHeaderStrip) {
        val match = activeReadFindMatch
        if (showFindBar && match != null) {
            listState.animateScrollToItem(
                NativeNoteReaderListIndexMapper.listItemIndexForBlock(match.blockIndex, showsLessonHeaderStrip),
            )
        }
    }

    // Scroll to heading anchor when navigating via `[[Note#Heading]]` or `[[#Heading]]`.
    LaunchedEffect(document.id, uiState.activeHeadingAnchor, showsLessonHeaderStrip) {
        val anchor = uiState.activeHeadingAnchor ?: return@LaunchedEffect
        val blockIdx = parsed.blockIndexForAnchorSlug(anchor) ?: return@LaunchedEffect
        highlightedBlockIndex = blockIdx
        listState.animateScrollToItem(
            NativeNoteReaderListIndexMapper.listItemIndexForBlock(blockIdx, showsLessonHeaderStrip),
        )
        delay(2_000L)
        if (highlightedBlockIndex == blockIdx) {
            highlightedBlockIndex = null
        }
    }

    // Scroll to line match when navigating from a Backlinks mention (`PA-458`).
    LaunchedEffect(document.id, uiState.activeScrollTargetLine, uiState.scrollTargetNonce, showsLessonHeaderStrip) {
        val targetLine = uiState.activeScrollTargetLine ?: return@LaunchedEffect
        val blockIdx = parsed.blockIndexForLine(targetLine) ?: return@LaunchedEffect
        highlightedBlockIndex = blockIdx
        listState.animateScrollToItem(
            NativeNoteReaderListIndexMapper.listItemIndexForBlock(blockIdx, showsLessonHeaderStrip),
        )
        delay(2_400L)
        if (highlightedBlockIndex == blockIdx) {
            highlightedBlockIndex = null
        }
    }

    fun jumpToOutlineHeading(heading: NativeNoteOutlineHeading) {
        onHaptic(NativeHapticStyle.SELECTION)
        val blockIdx = heading.blockIndex
            ?: parsed.blockIndexForHeadingId(heading.id)
            ?: parsed.blockIndexForLine(heading.lineNumber)
            ?: return
        scope.launch {
            highlightedBlockIndex = blockIdx
            listState.animateScrollToItem(
                NativeNoteReaderListIndexMapper.listItemIndexForBlock(blockIdx, showsLessonHeaderStrip),
            )
            delay(1_800L)
            if (highlightedBlockIndex == blockIdx) {
                highlightedBlockIndex = null
            }
        }
    }

    Box(modifier = modifier.fillMaxSize()) {
    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(LocalPocketColors.current.Background)
            .testTag("notesReader.container"),
    ) {
        // ---- Persistent Reader Top Bar ----
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .height(52.dp)
                .background(LocalPocketColors.current.Background)
                .padding(horizontal = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            if (showSidebarToggle && onToggleSidebar != null) {
                IconButton(
                    onClick = onToggleSidebar,
                    modifier = Modifier.testTag("notesReader.showSidebarButton"),
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Menu,
                        contentDescription = "Show folder tree",
                        tint = LocalPocketColors.current.Text,
                    )
                }
            }
            if (showBackButton || uiState.canNavigateBack) {
                IconButton(
                    onClick = onBack,
                    modifier = Modifier.testTag("notesReader.backButton"),
                ) {
                    Icon(
                        imageVector = Icons.AutoMirrored.Rounded.ArrowBack,
                        contentDescription = if (uiState.canNavigateBack) "Previous note" else "Back to files",
                        tint = LocalPocketColors.current.Text,
                    )
                }
            }

            Column(modifier = Modifier.weight(1f)) {
                Text(
                    text = document.title,
                    style = MaterialTheme.typography.titleSmall,
                    fontWeight = FontWeight.SemiBold,
                    color = LocalPocketColors.current.Text,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Text(
                    text = document.path,
                    style = MaterialTheme.typography.labelSmall,
                    fontFamily = FontFamily.Monospace,
                    color = LocalPocketColors.current.TextDim,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }

            if (uiState.isLoadingNote) {
                CircularProgressIndicator(
                    modifier = Modifier.size(18.dp).padding(end = 2.dp),
                    strokeWidth = 2.dp,
                    color = LocalPocketColors.current.Accent,
                )
            }

            if (onStartFlashcardStudy != null && document.isStudyLesson) {
                IconButton(
                    onClick = {
                        onHaptic(NativeHapticStyle.LIGHT)
                        onStartFlashcardStudy()
                    },
                    modifier = Modifier.testTag("notesReader.studyButton"),
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Style,
                        contentDescription = "Study Flashcards",
                        tint = LocalPocketColors.current.Accent,
                    )
                }
            }

            if (onShareRouteQr != null) {
                IconButton(
                    onClick = {
                        onHaptic(NativeHapticStyle.LIGHT)
                        onShareRouteQr(document.fullWebHashRoute)
                    },
                    modifier = Modifier.testTag("notesReader.shareQrButton"),
                ) {
                    Icon(
                        imageVector = Icons.Rounded.QrCode2,
                        contentDescription = "Share route QR",
                        tint = LocalPocketColors.current.TextDim,
                    )
                }
            }

            IconButton(
                onClick = {
                    onHaptic(NativeHapticStyle.LIGHT)
                    if (showFindBar) {
                        showFindBar = false
                        findQuery = ""
                    } else {
                        showFindBar = true
                        findFocusToken += 1
                    }
                },
                modifier = Modifier
                    .size(48.dp)
                    .testTag("notesReader.findButton"),
            ) {
                Icon(
                    imageVector = Icons.Rounded.Search,
                    contentDescription = "Find in note (Ctrl+F)",
                    tint = if (showFindBar) LocalPocketColors.current.Accent else LocalPocketColors.current.TextDim,
                )
            }

            if (NativeNotesPathPolicy.isMarkdownPath(document.path) && outlineHeadings.isNotEmpty()) {
                NotesOutlineTriggerButton(
                    headingCount = outlineHeadings.size,
                    isActive = showOutline,
                    onClick = {
                        onHaptic(NativeHapticStyle.LIGHT)
                        val next = !showOutline
                        showOutline = next
                        if (next) showBacklinks = false
                    },
                )
            }

            if (supportsBacklinks) {
                NotesBacklinksTriggerButton(
                    linkedCount = uiState.backlinksSnapshot?.linkedCount ?: 0,
                    unlinkedCount = uiState.backlinksSnapshot?.unlinkedCount ?: 0,
                    outgoingCount = uiState.localLinksSnapshot?.outgoingCount ?: 0,
                    isLoading = uiState.isLoadingBacklinks,
                    isActive = showBacklinks,
                    onClick = {
                        onHaptic(NativeHapticStyle.LIGHT)
                        val next = !showBacklinks
                        showBacklinks = next
                        if (next) showOutline = false
                    },
                )
            }

            if (onRequestTranslate != null && !document.isOfflineFallback && isOnline) {
                IconButton(
                    onClick = {
                        onHaptic(NativeHapticStyle.LIGHT)
                        val seed = activeAnnotations.firstOrNull { it.quote.exact.isNotBlank() }?.quote?.exact
                            ?: document.content
                                .lineSequence()
                                .map { it.trim() }
                                .firstOrNull { it.isNotEmpty() && !it.startsWith("---") && !it.startsWith("#") }
                            ?: document.title
                        val ctx = NativeNoteTranslateParser.extractMarkdownSurroundingContext(
                            markdown = document.content,
                            selectedText = seed,
                            articleTitle = document.title,
                        )
                        onRequestTranslate(seed, ctx)
                    },
                    modifier = Modifier
                        .size(48.dp)
                        .testTag("notesReader.translateButton"),
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Translate,
                        contentDescription = "Translate passage",
                        tint = LocalPocketColors.current.TextDim,
                    )
                }
            }

            if (onRequestVersionHistory != null && !document.isOfflineFallback && isOnline) {
                IconButton(
                    onClick = {
                        onHaptic(NativeHapticStyle.LIGHT)
                        onRequestVersionHistory()
                    },
                    modifier = Modifier
                        .size(48.dp)
                        .testTag("notesReader.historyButton"),
                ) {
                    Icon(
                        imageVector = Icons.Rounded.History,
                        contentDescription = "Version history",
                        tint = LocalPocketColors.current.TextDim,
                    )
                }
            }

            if (onOpenVaultChat != null && isOnline) {
                IconButton(
                    onClick = {
                        onHaptic(NativeHapticStyle.LIGHT)
                        onOpenVaultChat()
                    },
                    modifier = Modifier
                        .size(48.dp)
                        .testTag("notesReader.vaultChatButton"),
                ) {
                    Icon(
                        imageVector = Icons.Rounded.AutoAwesome,
                        contentDescription = "Vault AI Chat",
                        tint = LocalPocketColors.current.Accent,
                    )
                }
            }

            if (annotationsState != null && !document.isOfflineFallback && NativeNotesPathPolicy.isMarkdownPath(document.path)) {
                IconButton(
                    onClick = {
                        onHaptic(NativeHapticStyle.LIGHT)
                        showAnnotationsSheet = true
                    },
                    modifier = Modifier.testTag("notesReader.annotationsButton"),
                ) {
                    if (activeAnnotations.isNotEmpty()) {
                        BadgedBox(
                            badge = {
                                Badge(containerColor = LocalPocketColors.current.Accent, contentColor = Color.White) {
                                    Text(activeAnnotations.size.coerceAtMost(99).toString())
                                }
                            },
                        ) {
                            Icon(
                                imageVector = Icons.Rounded.BorderColor,
                                contentDescription = "Personal Annotations",
                                tint = LocalPocketColors.current.Accent,
                            )
                        }
                    } else {
                        Icon(
                            imageVector = Icons.Rounded.BorderColor,
                            contentDescription = "Personal Annotations",
                            tint = LocalPocketColors.current.TextDim,
                        )
                    }
                }
            }

            if (onStartQuickEdit != null &&
                !document.isOfflineFallback &&
                !NativeNotesPathPolicy.prefersFullWebEditor(document.path)
            ) {
                OutlinedButton(
                    onClick = {
                        onHaptic(NativeHapticStyle.LIGHT)
                        onStartQuickEdit()
                    },
                    shape = RoundedCornerShape(10.dp),
                    border = BorderStroke(1.dp, LocalPocketColors.current.Accent.copy(alpha = 0.55f)),
                    contentPadding = PaddingValues(horizontal = 8.dp, vertical = 4.dp),
                    modifier = Modifier
                        .height(34.dp)
                        .testTag("notesReader.quickEditButton"),
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Edit,
                        contentDescription = "Quick Edit",
                        tint = LocalPocketColors.current.Accent,
                        modifier = Modifier.size(15.dp),
                    )
                    Spacer(Modifier.width(3.dp))
                    Text(
                        text = "Edit",
                        style = MaterialTheme.typography.labelSmall,
                        fontWeight = FontWeight.SemiBold,
                        color = LocalPocketColors.current.Accent,
                        maxLines = 1,
                    )
                }
            }

            Button(
                onClick = {
                    onHaptic(NativeHapticStyle.LIGHT)
                    onOpenFullEditor(document.fullWebHashRoute)
                },
                shape = RoundedCornerShape(10.dp),
                colors = ButtonDefaults.buttonColors(
                    containerColor = LocalPocketColors.current.Accent,
                    contentColor = Color.White,
                ),
                contentPadding = PaddingValues(horizontal = 8.dp, vertical = 6.dp),
                modifier = Modifier
                    .height(34.dp)
                    .testTag("notesReader.openFullEditorButton"),
            ) {
                Icon(
                    imageVector = Icons.Rounded.EditNote,
                    contentDescription = "Full Editor / Ink",
                    modifier = Modifier.size(16.dp),
                )
                Spacer(Modifier.width(4.dp))
                Text(
                    text = "Ink",
                    style = MaterialTheme.typography.labelSmall,
                    fontWeight = FontWeight.SemiBold,
                    maxLines = 1,
                )
            }
        }
        HorizontalDivider(color = LocalPocketColors.current.Border)

        // ---- Back / Forward History & Clickable Breadcrumbs (PA-457) ----
        NotesBreadcrumbBar(
            vaultName = document.vaultName ?: uiState.activeVault?.name,
            notePath = document.path,
            canNavigateBack = uiState.canNavigateBack,
            canNavigateForward = uiState.canNavigateForward,
            onNavigateBack = {
                if (uiState.canNavigateBack) {
                    onHaptic(NativeHapticStyle.LIGHT)
                    onBack()
                }
            },
            onNavigateForward = {
                if (uiState.canNavigateForward) {
                    onHaptic(NativeHapticStyle.LIGHT)
                    onForward?.invoke()
                }
            },
            onSelectFolderBreadcrumb = { folderPath ->
                onHaptic(NativeHapticStyle.LIGHT)
                onSelectBreadcrumbFolder?.invoke(folderPath)
            },
        )
        HorizontalDivider(color = LocalPocketColors.current.Border)

        // ---- In-Note Find Bar (Read Mode, PA-457) ----
        if (showFindBar && !isLocked) {
            NotesFindBar(
                query = findQuery,
                activeMatchIndex = clampedFindIndex,
                matchCount = readFindMatches.size,
                focusToken = findFocusToken,
                onQueryChange = { findQuery = it },
                onPrevious = {
                    if (readFindMatches.isNotEmpty()) {
                        onHaptic(NativeHapticStyle.SELECTION)
                        activeFindMatchIndex = NativeNoteFindEngine.stepIndex(
                            current = clampedFindIndex,
                            matchCount = readFindMatches.size,
                            delta = -1,
                        )
                    }
                },
                onNext = {
                    if (readFindMatches.isNotEmpty()) {
                        onHaptic(NativeHapticStyle.SELECTION)
                        activeFindMatchIndex = NativeNoteFindEngine.stepIndex(
                            current = clampedFindIndex,
                            matchCount = readFindMatches.size,
                            delta = 1,
                        )
                    }
                },
                onClose = {
                    showFindBar = false
                    findQuery = ""
                },
            )
            HorizontalDivider(color = LocalPocketColors.current.Border)
        }

        if (editorState != null &&
            editorState.hasUnsavedDraftOutside(document) &&
            onResumeUnsavedDraft != null &&
            onDiscardUnsavedDraft != null
        ) {
            NativeUnsavedDraftBanner(
                editorState = editorState,
                onResume = onResumeUnsavedDraft,
                onDiscardConfirmed = onDiscardUnsavedDraft,
                modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp),
            )
        }

        if (annotationsState != null &&
            annotationsState.matches(document.vaultId, document.hostId, document.path) &&
            annotationsState.isSidecarReadOnly
        ) {
            NotesStatusBanner(
                icon = Icons.Rounded.WarningAmber,
                tint = LocalPocketColors.current.Warn,
                background = LocalPocketColors.current.Warn.copy(alpha = 0.10f),
                text = annotationsState.sidecarError ?: "Annotations sidecar is read-only (invalid format).",
                tag = "notesReader.annotationsReadOnlyBanner",
            )
        }

        // ---- Status / Conflict / Offline Banners ----
        val conflictBanner = uiState.conflictBannerMessage
        val errorBanner = uiState.errorMessage
        val statusBanner = uiState.statusBannerMessage
        if (conflictBanner != null) {
            NotesStatusBanner(
                icon = Icons.Rounded.WarningAmber,
                tint = LocalPocketColors.current.Warn,
                background = LocalPocketColors.current.Warn.copy(alpha = 0.12f),
                text = conflictBanner,
                actionLabel = "Reload",
                onAction = onReloadNote,
                onDismiss = onDismissBanners,
                tag = "notesReader.conflictBanner",
            )
        } else if (errorBanner != null) {
            NotesStatusBanner(
                icon = Icons.Rounded.ErrorOutline,
                tint = LocalPocketColors.current.Danger,
                background = LocalPocketColors.current.Danger.copy(alpha = 0.10f),
                text = errorBanner,
                onDismiss = onDismissBanners,
                tag = "notesReader.errorBanner",
            )
        } else if (statusBanner != null) {
            NotesStatusBanner(
                icon = if (uiState.isOfflineMode) Icons.Rounded.CloudOff else Icons.Rounded.Info,
                tint = if (uiState.isOfflineMode) LocalPocketColors.current.Warn else LocalPocketColors.current.Accent,
                background = if (uiState.isOfflineMode) {
                    LocalPocketColors.current.Warn.copy(alpha = 0.10f)
                } else {
                    LocalPocketColors.current.Accent.copy(alpha = 0.08f)
                },
                text = statusBanner,
                onDismiss = onDismissBanners,
                tag = "notesReader.statusBanner",
            )
        } else if (document.isOfflineFallback) {
            NotesStatusBanner(
                icon = Icons.Rounded.CloudOff,
                tint = LocalPocketColors.current.Warn,
                background = LocalPocketColors.current.Warn.copy(alpha = 0.10f),
                text = "Viewing cached offline copy — reconnect to edit tasks.",
                actionLabel = "Refresh",
                onAction = onReloadNote,
                tag = "notesReader.offlineBanner",
            )
        }

        // ---- Scrollable Markdown Body + Adaptive Outline / Backlinks Side-Panel Host (PA-457 / PA-458) ----
        NotesReaderSidePanelsHost(
            showOutline = showOutline,
            showBacklinks = showBacklinks && supportsBacklinks,
            headings = outlineHeadings,
            activeHeadingId = activeOutlineHeadingId,
            uiState = uiState,
            isLocked = isLocked,
            onSelectOutlineHeading = ::jumpToOutlineHeading,
            onCloseOutline = { showOutline = false },
            onSelectBacklinkMention = onSelectBacklinkMention,
            onRefreshBacklinks = onRefreshBacklinks,
            onCloseBacklinks = { showBacklinks = false },
            modifier = Modifier.weight(1f),
        ) { bodyModifier ->
            LazyColumn(
                state = listState,
                contentPadding = PaddingValues(horizontal = 18.dp, vertical = 16.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
                modifier = bodyModifier
                    .fillMaxWidth()
                    .testTag("notesReader.body"),
            ) {
                item(key = "header:${document.id}") {
                    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        Text(
                            text = document.title,
                            style = MaterialTheme.typography.headlineSmall,
                            fontWeight = FontWeight.Bold,
                            color = LocalPocketColors.current.Text,
                        )

                        FlowRow(
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                            verticalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            document.vaultName?.takeIf { it.isNotBlank() }?.let { vName ->
                                ReaderMetaPill(text = vName, color = LocalPocketColors.current.Accent)
                            }
                            if (document.isStudyLesson) {
                                val mastery = document.mastery ?: 0
                                ReaderMetaPill(
                                    text = "L$mastery ${OfflineCachedNote.masteryDisplayName(mastery)}",
                                    color = if (mastery >= 3) LocalPocketColors.current.Ok else LocalPocketColors.current.Accent,
                                    icon = Icons.Rounded.School,
                                )
                                (document.trackTitle ?: document.track)?.takeIf { it.isNotBlank() }?.let { track ->
                                    ReaderMetaPill(text = track, color = LocalPocketColors.current.TextDim)
                                }
                                document.nextReview?.let { nr ->
                                    ReaderMetaPill(text = "Review $nr", color = LocalPocketColors.current.TextDim)
                                }
                            }
                            for (tag in parsed.frontmatter.tags.take(8)) {
                                ReaderMetaPill(
                                    text = "#$tag",
                                    color = if (onTagTap != null) LocalPocketColors.current.Accent else LocalPocketColors.current.TextDim,
                                    onClick = onTagTap?.let { tap ->
                                        {
                                            onHaptic(NativeHapticStyle.LIGHT)
                                            tap(tag)
                                        }
                                    },
                                )
                            }
                        }

                        if (parsed.frontmatter.properties.isNotEmpty()) {
                            Surface(
                                shape = RoundedCornerShape(10.dp),
                                color = LocalPocketColors.current.Elevated,
                                border = BorderStroke(1.dp, LocalPocketColors.current.Border),
                                modifier = Modifier.fillMaxWidth(),
                            ) {
                                Column(
                                    modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
                                    verticalArrangement = Arrangement.spacedBy(4.dp),
                                ) {
                                    for (prop in parsed.frontmatter.properties.take(6)) {
                                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                            Text(
                                                text = "${prop.key}:",
                                                style = MaterialTheme.typography.labelSmall,
                                                fontWeight = FontWeight.SemiBold,
                                                color = LocalPocketColors.current.TextDim,
                                            )
                                            Text(
                                                text = prop.value,
                                                style = MaterialTheme.typography.labelSmall,
                                                color = LocalPocketColors.current.Text,
                                                maxLines = 2,
                                                overflow = TextOverflow.Ellipsis,
                                            )
                                        }
                                    }
                                }
                            }
                        }

                        if (showSummarizeAction &&
                            onSummarizeNote != null &&
                            document.content.trim().length >= OnDeviceSummaryConfig.MIN_INPUT_CHARS
                        ) {
                            OutlinedButton(
                                onClick = {
                                    onHaptic(NativeHapticStyle.LIGHT)
                                    onSummarizeNote(document.content, document.title)
                                },
                                shape = RoundedCornerShape(10.dp),
                                border = BorderStroke(1.dp, LocalPocketColors.current.Accent.copy(alpha = 0.5f)),
                                contentPadding = PaddingValues(horizontal = 12.dp, vertical = 6.dp),
                                modifier = Modifier.testTag("notesReader.summarizeButton"),
                            ) {
                                Icon(
                                    imageVector = Icons.Rounded.AutoAwesome,
                                    contentDescription = null,
                                    tint = LocalPocketColors.current.Accent,
                                    modifier = Modifier.size(16.dp),
                                )
                                Spacer(Modifier.width(6.dp))
                                Text(
                                    text = "Summarize on Device",
                                    style = MaterialTheme.typography.labelMedium,
                                    color = LocalPocketColors.current.Accent,
                                )
                            }
                        }

                        if (document.truncated) {
                            NotesStatusBanner(
                                icon = Icons.Rounded.Info,
                                tint = LocalPocketColors.current.Warn,
                                background = LocalPocketColors.current.Warn.copy(alpha = 0.10f),
                                text = "Long note truncated for offline cache. Reconnect or tap Full Editor / Ink to view all.",
                            )
                        }

                        HorizontalDivider(color = LocalPocketColors.current.Border)
                    }
                }

                if (activeLessonContext != null && lessonStripHandler != null) {
                    item(key = "lesson-strip:${document.id}") {
                        NotesLessonHeaderStrip(
                            context = activeLessonContext,
                            isUpdatingMastery = isUpdatingMastery,
                            conflictMessage = masteryConflictMessage,
                            errorMessage = masteryErrorMessage,
                            isLocked = isLocked,
                            isOnline = isOnline && !document.isOfflineFallback,
                            onSelectMastery = { level ->
                                onHaptic(NativeHapticStyle.SELECTION)
                                lessonStripHandler(level)
                            },
                            onNavigateNote = { targetPath ->
                                onHaptic(NativeHapticStyle.LIGHT)
                                onNavigateLessonNote?.invoke(targetPath) ?: onWikilinkTap(targetPath)
                            },
                            onStartStudy = if (document.isStudyLesson) onStartFlashcardStudy else null,
                        )
                    }
                }

                if (parsed.blocks.isEmpty()) {
                    item(key = "empty:${document.id}") {
                        Text(
                            text = "This note is empty. Tap Full Editor / Ink to start writing.",
                            style = MaterialTheme.typography.bodyMedium,
                            color = LocalPocketColors.current.TextDim,
                            modifier = Modifier.padding(vertical = 24.dp),
                        )
                    }
                } else {
                    itemsIndexed(
                        items = parsed.blocks,
                        key = { idx, block -> "${document.id}:${block.id}:$idx:${block.segment::class.simpleName}" },
                    ) { idx, block ->
                        val isHighlighted = highlightedBlockIndex == idx
                        val activeMatchForBlock = if (showFindBar && activeReadFindMatch?.blockIndex == idx) {
                            activeReadFindMatch.startInBlock
                        } else {
                            null
                        }
                        Box(
                            modifier = Modifier
                                .fillMaxWidth()
                                .then(
                                    if (isHighlighted) {
                                        Modifier
                                            .background(
                                                LocalPocketColors.current.Accent.copy(alpha = 0.12f),
                                                RoundedCornerShape(8.dp),
                                            )
                                            .padding(horizontal = 6.dp, vertical = 4.dp)
                                    } else {
                                        Modifier
                                    },
                                ),
                        ) {
                            NotesRichMarkdownBlockView(
                                block = block,
                                richContext = richContext,
                                inFlightCheckboxLines = uiState.inFlightCheckboxLines,
                                interactiveCheckboxes = true,
                                annotations = activeAnnotations,
                                findQuery = if (showFindBar) findQuery else "",
                                activeFindStartInBlock = activeMatchForBlock,
                                onToggleCheckbox = { line ->
                                    onHaptic(NativeHapticStyle.SELECTION)
                                    onToggleCheckbox(line)
                                },
                                onWikilinkTap = { inner ->
                                    onHaptic(NativeHapticStyle.LIGHT)
                                    onWikilinkTap(inner)
                                },
                                onTagTap = onTagTap?.let { tap ->
                                    { tag ->
                                        onHaptic(NativeHapticStyle.LIGHT)
                                        tap(tag)
                                    }
                                },
                                onCopySource = { _, source ->
                                    copyTextToClipboard(context, source)
                                    onHaptic(NativeHapticStyle.SUCCESS)
                                },
                                onAnnotationTap = { ann ->
                                    onHaptic(NativeHapticStyle.LIGHT)
                                    inspectingAnnotation = ann
                                },
                            )
                        }
                    }
                }

                if (activeAnnotations.isNotEmpty() && annotationsState != null) {
                    item(key = "annotations-header:${document.id}") {
                        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                            HorizontalDivider(color = LocalPocketColors.current.Border, modifier = Modifier.padding(top = 8.dp))
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                Icon(Icons.Rounded.BorderColor, contentDescription = null, tint = LocalPocketColors.current.Accent, modifier = Modifier.size(16.dp))
                                Text(
                                    text = "Highlights & Remarks (${activeAnnotations.size})",
                                    style = MaterialTheme.typography.titleSmall,
                                    fontWeight = FontWeight.SemiBold,
                                    color = LocalPocketColors.current.Text,
                                    modifier = Modifier.weight(1f),
                                )
                                TextButton(
                                    onClick = { showAnnotationsSheet = true },
                                    contentPadding = PaddingValues(horizontal = 8.dp, vertical = 2.dp),
                                ) {
                                    Text("Manage", style = MaterialTheme.typography.labelSmall, color = LocalPocketColors.current.Accent)
                                }
                            }
                        }
                    }
                    itemsIndexed(
                        items = activeAnnotations,
                        key = { _, ann -> "ann:${document.id}:${ann.id}" },
                    ) { _, ann ->
                        AnnotationItemCard(
                            annotation = ann,
                            canMutate = annotationsState.canMutateAnnotations,
                            onEdit = { inspectingAnnotation = ann },
                            onDelete = { onDeleteAnnotation?.invoke(ann.id) },
                            onAskVaultAI = if (onAskVaultAIWithContext != null || onAskVaultAI != null) {
                                {
                                    val prompt = NativeAnnotationsAskAIFormatter.formatQuotedPrompt(
                                        noteTitle = document.title,
                                        notePath = document.path,
                                        annotation = ann,
                                    )
                                    if (onAskVaultAIWithContext != null) {
                                        onAskVaultAIWithContext(
                                            prompt,
                                            NativeNoteSelectionContext(
                                                notePath = document.path,
                                                text = ann.quote.exact,
                                            ).takeIf { ann.quote.exact.isNotBlank() },
                                        )
                                    } else {
                                        onAskVaultAI?.invoke(prompt)
                                    }
                                }
                            } else {
                                null
                            },
                        )
                    }
                }

                item(key = "footer-spacer") {
                    Spacer(Modifier.height(12.dp))
                }
            }
        }

        // ---- Bottom Quick Append Bullet / Voice Note Bar ----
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

    NotesImagePreviewOverlay(
        preview = activeImagePreview,
        baseUrlString = profile?.urlString,
        originGuard = originGuard,
        quickLookTempStaging = quickLookTempStaging,
        cookieHeaderProvider = cookieHeaderProvider,
        isLocked = isLocked,
        onDismiss = { activeImagePreview = null },
    )
    }

    if (showAnnotationsSheet && annotationsState != null) {
        NativeAnnotationsBottomSheet(
            document = document,
            annotationsState = annotationsState,
            onCreate = { draft -> onCreateAnnotation?.invoke(draft) },
            onUpdate = { id, draft -> onUpdateAnnotation?.invoke(id, draft) },
            onDelete = { id -> onDeleteAnnotation?.invoke(id) },
            onAskVaultAI = onAskVaultAI,
            onRefresh = { onRefreshAnnotations?.invoke() },
            onDismiss = { showAnnotationsSheet = false },
        )
    }

    val activeInspect = inspectingAnnotation
    if (activeInspect != null && annotationsState != null && !isLocked) {
        NotesAnnotationInspectDialog(
            annotation = activeInspect,
            document = document,
            annotationsState = annotationsState,
            isLocked = isLocked,
            onUpdate = { id, draft -> onUpdateAnnotation?.invoke(id, draft) },
            onDelete = { id ->
                inspectingAnnotation = null
                onDeleteAnnotation?.invoke(id)
            },
            onAskVaultAI = if (onAskVaultAIWithContext != null || onAskVaultAI != null) {
                { prompt, quote ->
                    inspectingAnnotation = null
                    if (onAskVaultAIWithContext != null) {
                        onAskVaultAIWithContext(
                            prompt,
                            NativeNoteSelectionContext(
                                notePath = document.path,
                                text = quote,
                            ).takeIf { quote.isNotBlank() },
                        )
                    } else {
                        onAskVaultAI?.invoke(prompt)
                    }
                }
            } else {
                null
            },
            onTranslateQuote = onRequestTranslate?.let { cb ->
                { quote ->
                    inspectingAnnotation = null
                    val ctx = NativeNoteTranslateParser.extractMarkdownSurroundingContext(
                        markdown = document.content,
                        selectedText = quote,
                        articleTitle = document.title,
                    )
                    cb(quote, ctx)
                }
            },
            onDismiss = { inspectingAnnotation = null },
        )
    }
}

/** Shared non-lazy Markdown block column reused by `NativeFlashcardStudyScreen` card backs. */
@Composable
internal fun NativeMarkdownBlocksColumn(
    markdown: String,
    modifier: Modifier = Modifier,
    onWikilinkTap: (String) -> Unit = {},
    onHaptic: (NativeHapticStyle) -> Unit = {},
) {
    val context = LocalContext.current
    val parsed = remember(markdown) { NativeNoteMarkdownParser.parse(markdown) }
    Column(
        modifier = modifier,
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        for (block in parsed.blocks) {
            NativeMarkdownBlockView(
                block = block,
                inFlightCheckboxLines = emptySet(),
                onToggleCheckbox = {},
                onWikilinkTap = onWikilinkTap,
                onCopyCode = { code ->
                    copyTextToClipboard(context, code)
                    onHaptic(NativeHapticStyle.SUCCESS)
                },
                interactiveCheckboxes = false,
            )
        }
    }
}

@Composable
internal fun NativeMarkdownBlockView(
    block: NativeNoteMarkdownBlock,
    inFlightCheckboxLines: Set<Int>,
    onToggleCheckbox: (Int) -> Unit,
    onWikilinkTap: (String) -> Unit,
    onCopyCode: (String) -> Unit,
    interactiveCheckboxes: Boolean = true,
    annotations: List<NativeNoteAnnotation> = emptyList(),
    onTagTap: ((String) -> Unit)? = null,
) {
    when (block) {
        is NativeNoteMarkdownBlock.Heading -> {
            val style = when (block.level) {
                1 -> MaterialTheme.typography.headlineSmall.copy(fontWeight = FontWeight.Bold)
                2 -> MaterialTheme.typography.titleLarge.copy(fontWeight = FontWeight.Bold)
                3 -> MaterialTheme.typography.titleMedium.copy(fontWeight = FontWeight.SemiBold)
                else -> MaterialTheme.typography.titleSmall.copy(fontWeight = FontWeight.SemiBold)
            }
            SelectionContainer {
                Text(
                    text = block.text,
                    style = style,
                    color = LocalPocketColors.current.Text,
                    modifier = Modifier.padding(top = if (block.level <= 2) 6.dp else 2.dp),
                )
            }
        }

        is NativeNoteMarkdownBlock.Paragraph -> {
            SelectionContainer {
                RichInlineSegmentsText(
                    segments = block.segments,
                    style = MaterialTheme.typography.bodyMedium.copy(lineHeight = 22.sp),
                    color = LocalPocketColors.current.Text,
                    annotations = annotations,
                    onWikilinkTap = onWikilinkTap,
                    onTagTap = onTagTap,
                )
            }
        }

        is NativeNoteMarkdownBlock.CodeBlock -> {
            MarkdownCodeCard(
                language = block.language,
                code = block.code,
                onCopy = { onCopyCode(block.code) },
            )
        }

        is NativeNoteMarkdownBlock.Table -> {
            MarkdownTableCard(
                headers = block.headers,
                alignments = block.alignments,
                rows = block.rows,
                onWikilinkTap = onWikilinkTap,
                onTagTap = onTagTap,
            )
        }

        is NativeNoteMarkdownBlock.Callout -> {
            MarkdownCalloutCard(
                callout = block,
                onWikilinkTap = onWikilinkTap,
                onTagTap = onTagTap,
            )
        }

        is NativeNoteMarkdownBlock.Blockquote -> {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .height(IntrinsicSize.Min),
            ) {
                Box(
                    modifier = Modifier
                        .width(3.dp)
                        .fillMaxHeight()
                        .background(LocalPocketColors.current.BorderStrong, RoundedCornerShape(2.dp)),
                )
                Spacer(Modifier.width(12.dp))
                SelectionContainer {
                    RichInlineSegmentsText(
                        segments = block.segments,
                        style = MaterialTheme.typography.bodyMedium.copy(
                            fontStyle = FontStyle.Italic,
                            lineHeight = 21.sp,
                        ),
                        color = LocalPocketColors.current.TextDim,
                        annotations = annotations,
                        onWikilinkTap = onWikilinkTap,
                        onTagTap = onTagTap,
                        modifier = Modifier.padding(vertical = 2.dp),
                    )
                }
            }
        }

        is NativeNoteMarkdownBlock.ChecklistItem -> {
            val isBusy = block.line in inFlightCheckboxLines
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(start = (block.indentLevel * 18).dp)
                    .clip(RoundedCornerShape(8.dp))
                    .clickable(enabled = interactiveCheckboxes && !isBusy) {
                        onToggleCheckbox(block.line)
                    }
                    .padding(vertical = 3.dp, horizontal = 2.dp)
                    .testTag("notesReader.checkbox.${block.line}"),
                verticalAlignment = Alignment.Top,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                if (isBusy) {
                    CircularProgressIndicator(
                        modifier = Modifier.padding(top = 2.dp).size(18.dp),
                        strokeWidth = 2.dp,
                        color = LocalPocketColors.current.Accent,
                    )
                } else {
                    Icon(
                        imageVector = if (block.checked) {
                            Icons.Rounded.CheckBox
                        } else {
                            Icons.Rounded.CheckBoxOutlineBlank
                        },
                        contentDescription = if (block.checked) "Completed task" else "Incomplete task",
                        tint = if (block.checked) LocalPocketColors.current.Ok else LocalPocketColors.current.Accent,
                        modifier = Modifier.padding(top = 1.dp).size(20.dp),
                    )
                }
                RichInlineSegmentsText(
                    segments = block.segments,
                    style = MaterialTheme.typography.bodyMedium.copy(
                        lineHeight = 21.sp,
                        textDecoration = if (block.checked) TextDecoration.LineThrough else TextDecoration.None,
                    ),
                    color = if (block.checked) LocalPocketColors.current.TextDim else LocalPocketColors.current.Text,
                    annotations = annotations,
                    onWikilinkTap = onWikilinkTap,
                    onTagTap = onTagTap,
                    modifier = Modifier.weight(1f),
                )
            }
        }

        is NativeNoteMarkdownBlock.BulletItem -> {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(start = (block.indentLevel * 18).dp),
                verticalAlignment = Alignment.Top,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Text(
                    text = "•",
                    style = MaterialTheme.typography.bodyMedium,
                    fontWeight = FontWeight.Bold,
                    color = LocalPocketColors.current.TextDim,
                    modifier = Modifier.padding(top = 0.dp),
                )
                SelectionContainer {
                    RichInlineSegmentsText(
                        segments = block.segments,
                        style = MaterialTheme.typography.bodyMedium.copy(lineHeight = 21.sp),
                        color = LocalPocketColors.current.Text,
                        annotations = annotations,
                        onWikilinkTap = onWikilinkTap,
                        onTagTap = onTagTap,
                        modifier = Modifier.weight(1f),
                    )
                }
            }
        }

        is NativeNoteMarkdownBlock.NumberedItem -> {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(start = (block.indentLevel * 18).dp),
                verticalAlignment = Alignment.Top,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Text(
                    text = "${block.number}.",
                    style = MaterialTheme.typography.bodyMedium,
                    fontWeight = FontWeight.Medium,
                    color = LocalPocketColors.current.TextDim,
                )
                SelectionContainer {
                    RichInlineSegmentsText(
                        segments = block.segments,
                        style = MaterialTheme.typography.bodyMedium.copy(lineHeight = 21.sp),
                        color = LocalPocketColors.current.Text,
                        annotations = annotations,
                        onWikilinkTap = onWikilinkTap,
                        onTagTap = onTagTap,
                        modifier = Modifier.weight(1f),
                    )
                }
            }
        }

        NativeNoteMarkdownBlock.Divider -> {
            HorizontalDivider(
                color = LocalPocketColors.current.Border,
                modifier = Modifier.padding(vertical = 4.dp),
            )
        }
    }
}

@Composable
private fun MarkdownCodeCard(
    language: String?,
    code: String,
    onCopy: () -> Unit,
) {
    val scope = rememberCoroutineScope()
    var copied by remember { mutableStateOf(false) }
    val highlighted = remember(code) { buildHighlightedNoteCode(code) }

    Surface(
        shape = RoundedCornerShape(12.dp),
        color = PocketColors.Console,
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(Color.White.copy(alpha = 0.06f))
                    .padding(horizontal = 12.dp, vertical = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Text(
                    text = language?.lowercase()?.ifBlank { "text" } ?: "text",
                    style = MaterialTheme.typography.labelSmall,
                    fontFamily = FontFamily.Monospace,
                    color = PocketColors.ConsoleText.copy(alpha = 0.7f),
                )
                Row(
                    modifier = Modifier
                        .clip(RoundedCornerShape(6.dp))
                        .clickable {
                            onCopy()
                            copied = true
                            scope.launch {
                                delay(1_500L)
                                copied = false
                            }
                        }
                        .padding(horizontal = 6.dp, vertical = 2.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Icon(
                        imageVector = if (copied) Icons.Rounded.Check else Icons.Rounded.ContentCopy,
                        contentDescription = "Copy code",
                        tint = if (copied) Color(0xFF3FB950) else PocketColors.ConsoleText.copy(alpha = 0.8f),
                        modifier = Modifier.size(14.dp),
                    )
                    Text(
                        text = if (copied) "Copied" else "Copy",
                        style = MaterialTheme.typography.labelSmall,
                        color = if (copied) Color(0xFF3FB950) else PocketColors.ConsoleText.copy(alpha = 0.85f),
                    )
                }
            }
            SelectionContainer {
                Text(
                    text = highlighted,
                    style = MaterialTheme.typography.bodySmall.copy(
                        fontFamily = FontFamily.Monospace,
                        lineHeight = 18.sp,
                        fontSize = 12.sp,
                    ),
                    modifier = Modifier
                        .fillMaxWidth()
                        .horizontalScroll(rememberScrollState())
                        .padding(12.dp),
                )
            }
        }
    }
}

@Composable
private fun MarkdownTableCard(
    headers: List<List<NativeMarkdownInlineSegment>>,
    alignments: List<NativeMarkdownTableAlignment>,
    rows: List<List<List<NativeMarkdownInlineSegment>>>,
    onWikilinkTap: (String) -> Unit,
    onTagTap: ((String) -> Unit)? = null,
) {
    val colWidths = remember(headers, rows) {
        fun plainLen(segs: List<NativeMarkdownInlineSegment>): Int = segs.sumOf {
            when (it) {
                is NativeMarkdownInlineSegment.Text -> it.value.length
                is NativeMarkdownInlineSegment.Wikilink -> it.displayText.length
                is NativeMarkdownInlineSegment.Tag -> it.value.length + 1
            }
        }
        headers.indices.map { col ->
            val maxChars = maxOf(
                plainLen(headers[col]),
                rows.maxOfOrNull { row -> row.getOrNull(col)?.let(::plainLen) ?: 0 } ?: 0,
            )
            (maxChars * 8 + 32).coerceIn(104, 260).dp
        }
    }
    Surface(
        shape = RoundedCornerShape(10.dp),
        color = LocalPocketColors.current.Background,
        border = BorderStroke(1.dp, LocalPocketColors.current.Border),
        modifier = Modifier.fillMaxWidth(),
    ) {
        BoxWithConstraints(modifier = Modifier.fillMaxWidth()) {
            val containerMinWidth = maxWidth
            val contentWidth = colWidths.fold(0.dp) { acc, w -> acc + w }.coerceAtLeast(containerMinWidth)
            val useWeighted = contentWidth <= containerMinWidth && headers.isNotEmpty()
            Column(
                modifier = Modifier
                    .horizontalScroll(rememberScrollState())
                    .width(contentWidth),
            ) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .background(LocalPocketColors.current.Elevated)
                        .padding(vertical = 8.dp),
                ) {
                    headers.forEachIndexed { col, cellSegments ->
                        val align = alignments.getOrNull(col).toTextAlign()
                        val colMod = if (useWeighted) Modifier.weight(colWidths[col].value) else Modifier.width(colWidths[col])
                        RichInlineSegmentsText(
                            segments = cellSegments,
                            style = MaterialTheme.typography.labelMedium.copy(
                                fontWeight = FontWeight.SemiBold,
                                textAlign = align,
                            ),
                            color = LocalPocketColors.current.Text,
                            onWikilinkTap = onWikilinkTap,
                            onTagTap = onTagTap,
                            modifier = colMod.padding(horizontal = 12.dp),
                        )
                    }
                }
                HorizontalDivider(color = LocalPocketColors.current.Border, modifier = Modifier.fillMaxWidth())
                rows.forEachIndexed { rowIdx, row ->
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .background(
                                if (rowIdx % 2 == 1) LocalPocketColors.current.Elevated.copy(alpha = 0.45f) else LocalPocketColors.current.Background,
                            )
                            .padding(vertical = 7.dp),
                    ) {
                        headers.indices.forEach { col ->
                            val cellSegments = row.getOrNull(col).orEmpty()
                            val align = alignments.getOrNull(col).toTextAlign()
                            val colMod = if (useWeighted) Modifier.weight(colWidths[col].value) else Modifier.width(colWidths[col])
                            RichInlineSegmentsText(
                                segments = cellSegments,
                                style = MaterialTheme.typography.bodySmall.copy(
                                    lineHeight = 18.sp,
                                    textAlign = align,
                                ),
                                color = LocalPocketColors.current.Text,
                                onWikilinkTap = onWikilinkTap,
                                onTagTap = onTagTap,
                                modifier = colMod.padding(horizontal = 12.dp),
                            )
                        }
                    }
                    if (rowIdx < rows.lastIndex) {
                        HorizontalDivider(color = LocalPocketColors.current.Border.copy(alpha = 0.6f), modifier = Modifier.fillMaxWidth())
                    }
                }
            }
        }
    }
}

private fun NativeMarkdownTableAlignment?.toTextAlign(): TextAlign = when (this) {
    NativeMarkdownTableAlignment.CENTER -> TextAlign.Center
    NativeMarkdownTableAlignment.TRAILING -> TextAlign.End
    else -> TextAlign.Start
}

@Composable
private fun MarkdownCalloutCard(
    callout: NativeNoteMarkdownBlock.Callout,
    onWikilinkTap: (String) -> Unit,
    onTagTap: ((String) -> Unit)? = null,
) {
    var collapsed by remember(callout.kind, callout.title, callout.initiallyCollapsed) {
        mutableStateOf(callout.initiallyCollapsed)
    }
    val colors = LocalPocketColors.current
    val (accent, icon) = remember(callout.kind, colors) { calloutStyle(callout.kind, colors) }

    Surface(
        shape = RoundedCornerShape(12.dp),
        color = accent.copy(alpha = 0.08f),
        border = BorderStroke(1.dp, accent.copy(alpha = 0.25f)),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(modifier = Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .then(
                        if (callout.foldable) {
                            Modifier.clickable { collapsed = !collapsed }
                        } else {
                            Modifier
                        },
                    ),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Icon(imageVector = icon, contentDescription = null, tint = accent, modifier = Modifier.size(18.dp))
                Text(
                    text = callout.title,
                    style = MaterialTheme.typography.titleSmall,
                    fontWeight = FontWeight.SemiBold,
                    color = accent,
                    modifier = Modifier.weight(1f),
                )
                if (callout.foldable) {
                    Icon(
                        imageVector = if (collapsed) Icons.Rounded.ExpandMore else Icons.Rounded.ExpandLess,
                        contentDescription = if (collapsed) "Expand callout" else "Collapse callout",
                        tint = accent,
                        modifier = Modifier.size(18.dp),
                    )
                }
            }
            if (!collapsed && callout.bodyLines.isNotEmpty()) {
                val joined = remember(callout.bodyLines) { callout.bodyLines.joinToString("\n").trim() }
                if (joined.isNotEmpty()) {
                    val bodySegments = remember(joined) { NativeNoteMarkdownParser.parseInlineSegments(joined) }
                    SelectionContainer {
                        RichInlineSegmentsText(
                            segments = bodySegments,
                            style = MaterialTheme.typography.bodySmall.copy(lineHeight = 19.sp),
                            color = LocalPocketColors.current.Text,
                            onWikilinkTap = onWikilinkTap,
                            onTagTap = onTagTap,
                        )
                    }
                }
            }
        }
    }
}

private fun calloutStyle(kind: String, colors: PocketColorPalette): Pair<Color, ImageVector> = when (kind.lowercase()) {
    "tip", "hint", "important" -> Color(0xFF0E8A6A) to Icons.Rounded.Lightbulb
    "warning", "caution", "attention" -> colors.Warn to Icons.Rounded.WarningAmber
    "danger", "error", "failure", "fail", "missing" -> colors.Danger to Icons.Rounded.ErrorOutline
    "bug" -> Color(0xFFC92A6A) to Icons.Rounded.BugReport
    "success", "check", "done" -> colors.Ok to Icons.Rounded.CheckCircleOutline
    "question", "help", "faq" -> Color(0xFF7B4DFF) to Icons.AutoMirrored.Rounded.HelpOutline
    "quote", "cite" -> colors.TextDim to Icons.Rounded.FormatQuote
    "example", "abstract", "summary", "tldr" -> Color(0xFF007EA7) to Icons.Rounded.Description
    else -> colors.Accent to Icons.Rounded.Info
}

@Composable
internal fun RichInlineSegmentsText(
    segments: List<NativeMarkdownInlineSegment>,
    style: TextStyle,
    color: Color,
    onWikilinkTap: (String) -> Unit,
    modifier: Modifier = Modifier,
    annotations: List<NativeNoteAnnotation> = emptyList(),
    onTagTap: ((String) -> Unit)? = null,
) {
    val colors = LocalPocketColors.current
    val currentOnWikilinkTap by rememberUpdatedState(onWikilinkTap)
    val currentOnTagTap by rememberUpdatedState(onTagTap)
    val tagsClickable = onTagTap != null
    val annotated = remember(segments, color, annotations, colors, tagsClickable) {
        buildAnnotatedString {
            for (seg in segments) {
                when (seg) {
                    is NativeMarkdownInlineSegment.Text -> appendStyledMarkdownInline(seg.value, colors)
                    is NativeMarkdownInlineSegment.Wikilink -> {
                        val linkStyles = TextLinkStyles(
                            style = SpanStyle(
                                color = colors.Accent,
                                fontWeight = FontWeight.Medium,
                                textDecoration = TextDecoration.Underline,
                                background = colors.Accent.copy(alpha = 0.08f),
                            ),
                        )
                        val link = LinkAnnotation.Clickable(
                            tag = "wikilink",
                            styles = linkStyles,
                            linkInteractionListener = { currentOnWikilinkTap(seg.rawInner) },
                        )
                        withLink(link) {
                            append(if (seg.isEmbed) "↗ ${seg.displayText}" else seg.displayText)
                        }
                    }
                    is NativeMarkdownInlineSegment.Tag -> {
                        val tagSpanStyle = SpanStyle(
                            color = colors.Accent,
                            background = colors.Accent.copy(alpha = 0.10f),
                            fontWeight = FontWeight.Medium,
                            fontSize = 12.sp,
                        )
                        if (tagsClickable) {
                            val tagLink = LinkAnnotation.Clickable(
                                tag = "tag",
                                styles = TextLinkStyles(style = tagSpanStyle),
                                linkInteractionListener = { currentOnTagTap?.invoke(seg.value) },
                            )
                            withLink(tagLink) {
                                append(" #${seg.value} ")
                            }
                        } else {
                            withStyle(tagSpanStyle) {
                                append(" #${seg.value} ")
                            }
                        }
                    }
                }
            }
            if (annotations.isNotEmpty()) {
                val plain = toAnnotatedString().text
                for (ann in annotations) {
                    val needle = ann.quote.exact.trim()
                    if (needle.length < 2) continue
                    var searchFrom = 0
                    while (searchFrom < plain.length) {
                        val idx = plain.indexOf(needle, startIndex = searchFrom)
                        if (idx < 0) break
                        addStyle(
                            style = SpanStyle(background = annotationHighlightBackground(ann.color, colors.isDark)),
                            start = idx,
                            end = idx + needle.length,
                        )
                        if (!ann.matchAll) break
                        searchFrom = idx + needle.length
                    }
                }
            }
        }
    }
    Text(
        text = annotated,
        style = style.copy(color = color),
        modifier = modifier,
    )
}

private fun AnnotatedString.Builder.appendStyledMarkdownInline(raw: String, colors: PocketColorPalette) {
    val text = raw.replace("\\|", "|")
    var i = 0
    val len = text.length
    while (i < len) {
        // Inline code: `...`
        if (text[i] == '`') {
            val end = text.indexOf('`', i + 1)
            if (end > i + 1) {
                withStyle(
                    SpanStyle(
                        fontFamily = FontFamily.Monospace,
                        background = colors.Elevated,
                        fontSize = 12.sp,
                    ),
                ) {
                    append(text.substring(i + 1, end))
                }
                i = end + 1
                continue
            }
        }
        // Bold: **...**
        if (i + 1 < len && text[i] == '*' && text[i + 1] == '*') {
            val end = text.indexOf("**", i + 2)
            if (end > i + 2) {
                withStyle(SpanStyle(fontWeight = FontWeight.Bold)) {
                    append(text.substring(i + 2, end))
                }
                i = end + 2
                continue
            }
        }
        // Strikethrough: ~~...~~
        if (i + 1 < len && text[i] == '~' && text[i + 1] == '~') {
            val end = text.indexOf("~~", i + 2)
            if (end > i + 2) {
                withStyle(SpanStyle(textDecoration = TextDecoration.LineThrough, color = colors.TextDim)) {
                    append(text.substring(i + 2, end))
                }
                i = end + 2
                continue
            }
        }
        // Highlight: ==...==
        if (i + 1 < len && text[i] == '=' && text[i + 1] == '=') {
            val end = text.indexOf("==", i + 2)
            if (end > i + 2) {
                withStyle(SpanStyle(background = colors.HighlightBackground)) {
                    append(text.substring(i + 2, end))
                }
                i = end + 2
                continue
            }
        }
        // Italic: *...*
        if (text[i] == '*' && (i + 1 >= len || text[i + 1] != ' ')) {
            val end = text.indexOf('*', i + 1)
            if (end > i + 1) {
                withStyle(SpanStyle(fontStyle = FontStyle.Italic)) {
                    append(text.substring(i + 1, end))
                }
                i = end + 1
                continue
            }
        }
        // Markdown link: [label](url) -> render readable label with accent style
        if (text[i] == '[') {
            val closeBracket = text.indexOf(']', i + 1)
            if (closeBracket > i + 1 && closeBracket + 1 < len && text[closeBracket + 1] == '(') {
                val closeParen = text.indexOf(')', closeBracket + 2)
                if (closeParen > closeBracket + 2) {
                    val label = text.substring(i + 1, closeBracket)
                    withStyle(SpanStyle(color = colors.Accent, textDecoration = TextDecoration.Underline)) {
                        append(label)
                    }
                    i = closeParen + 1
                    continue
                }
            }
        }
        append(text[i])
        i += 1
    }
}

private fun buildHighlightedNoteCode(code: String): AnnotatedString = buildAnnotatedString {
    val lines = code.split('\n')
    lines.forEachIndexed { idx, line ->
        if (idx > 0) append('\n')
        for (tok in NativeCodeHighlighter.tokenizeLine(line)) {
            val c = when (tok.kind) {
                NativeCodeTokenKind.PLAIN -> PocketColors.ConsoleText
                NativeCodeTokenKind.KEYWORD -> Color(0xFFFF7B72)
                NativeCodeTokenKind.STRING -> Color(0xFFA5D6FF)
                NativeCodeTokenKind.COMMENT -> Color(0xFF8B949E)
                NativeCodeTokenKind.NUMBER -> Color(0xFF79C0FF)
                NativeCodeTokenKind.TYPE_NAME -> Color(0xFFD2A8FF)
            }
            withStyle(SpanStyle(color = c)) { append(tok.text) }
        }
    }
}

@Composable
internal fun ReaderMetaPill(
    text: String,
    color: Color,
    icon: ImageVector? = null,
    onClick: (() -> Unit)? = null,
) {
    val content: @Composable () -> Unit = {
        Row(
            modifier = Modifier.padding(horizontal = 8.dp, vertical = 3.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            if (icon != null) {
                Icon(imageVector = icon, contentDescription = null, tint = color, modifier = Modifier.size(12.dp))
            }
            Text(
                text = text,
                style = MaterialTheme.typography.labelSmall,
                fontWeight = FontWeight.Medium,
                color = color,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
    if (onClick != null) {
        Surface(
            onClick = onClick,
            shape = CircleShape,
            color = color.copy(alpha = 0.11f),
            content = content,
        )
    } else {
        Surface(
            shape = CircleShape,
            color = color.copy(alpha = 0.11f),
            content = content,
        )
    }
}

@Composable
internal fun NotesStatusBanner(
    icon: ImageVector,
    tint: Color,
    background: Color,
    text: String,
    actionLabel: String? = null,
    onAction: (() -> Unit)? = null,
    onDismiss: (() -> Unit)? = null,
    tag: String? = null,
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .background(background)
            .padding(horizontal = 12.dp, vertical = 8.dp)
            .then(if (tag != null) Modifier.testTag(tag) else Modifier),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Icon(imageVector = icon, contentDescription = null, tint = tint, modifier = Modifier.size(18.dp))
        Text(
            text = text,
            style = MaterialTheme.typography.labelSmall,
            color = LocalPocketColors.current.Text,
            modifier = Modifier.weight(1f),
        )
        if (actionLabel != null && onAction != null) {
            TextButton(
                onClick = onAction,
                contentPadding = PaddingValues(horizontal = 8.dp, vertical = 2.dp),
                modifier = Modifier.height(28.dp),
            ) {
                Icon(Icons.Rounded.Refresh, contentDescription = null, tint = tint, modifier = Modifier.size(14.dp))
                Spacer(Modifier.width(3.dp))
                Text(actionLabel, style = MaterialTheme.typography.labelSmall, fontWeight = FontWeight.SemiBold, color = tint)
            }
        }
        if (onDismiss != null) {
            IconButton(onClick = onDismiss, modifier = Modifier.size(24.dp)) {
                Icon(Icons.Rounded.Close, contentDescription = "Dismiss", tint = LocalPocketColors.current.TextDim, modifier = Modifier.size(15.dp))
            }
        }
    }
    HorizontalDivider(color = LocalPocketColors.current.Border)
}

/**
 * Shared bottom bar for idempotent quick-append bullets and on-device voice dictation
 * into today's Daily Note (`POST .../capture` online or `OfflineCaptureQueueStore` offline).
 */
@Composable
internal fun QuickAppendBulletBar(
    draft: String,
    isSubmitting: Boolean,
    isOffline: Boolean,
    isLocked: Boolean,
    audioFocusManager: AudioFocusManager?,
    onDraftChange: (String) -> Unit,
    onSubmit: () -> Unit,
    onHaptic: (NativeHapticStyle) -> Unit = {},
    modifier: Modifier = Modifier,
) {
    val context = LocalContext.current
    val speechRecognizer = remember(context, audioFocusManager) {
        audioFocusManager?.let { OnDeviceSpeechRecognizer(context, it) }
    }
    var baseDraftBeforeDictation by remember { mutableStateOf("") }
    var pendingStartAfterPermission by remember { mutableStateOf(false) }

    LaunchedEffect(speechRecognizer) {
        speechRecognizer?.onTranscriptChanged = { transcript, isFinal ->
            val clean = transcript.trim()
            val merged = when {
                baseDraftBeforeDictation.isBlank() -> clean
                clean.isEmpty() -> baseDraftBeforeDictation
                else -> "${baseDraftBeforeDictation.trimEnd()} $clean"
            }
            onDraftChange(merged)
            if (isFinal) onHaptic(NativeHapticStyle.SUCCESS)
        }
    }

    LaunchedEffect(isLocked) {
        if (isLocked) {
            speechRecognizer?.handleAppLock()
        }
    }

    DisposableEffect(speechRecognizer) {
        onDispose {
            speechRecognizer?.dispose()
        }
    }

    val micPermissionLauncher = rememberAppLockAwareLauncherForActivityResult(
        kind = ExpectedExternalActivityKind.PERMISSION_PROMPT,
        contract = ActivityResultContracts.RequestPermission(),
    ) { granted ->
        val shouldStart = pendingStartAfterPermission
        pendingStartAfterPermission = false
        val rec = speechRecognizer ?: return@rememberAppLockAwareLauncherForActivityResult
        if (granted && shouldStart && !isLocked) {
            baseDraftBeforeDictation = draft
            rec.start(isLocked = false, allowCloudFallback = false)
        } else if (!granted) {
            rec.setPermissionDeniedError()
        }
    }

    Column(
        modifier = modifier
            .fillMaxWidth()
            .background(LocalPocketColors.current.Elevated)
            .padding(horizontal = 10.dp, vertical = 8.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        val disclosureBanner = speechRecognizer?.activeDisclosureBanner
        val speechError = speechRecognizer?.errorMessage
        if (!disclosureBanner.isNullOrBlank()) {
            Text(
                text = disclosureBanner,
                style = MaterialTheme.typography.labelSmall,
                color = LocalPocketColors.current.TextDim,
                modifier = Modifier.padding(horizontal = 4.dp),
            )
        }
        if (!speechError.isNullOrBlank()) {
            Text(
                text = speechError,
                style = MaterialTheme.typography.labelSmall,
                color = LocalPocketColors.current.Danger,
                modifier = Modifier.padding(horizontal = 4.dp),
            )
        }

        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            if (speechRecognizer != null) {
                val listening = speechRecognizer.isListening
                IconButton(
                    onClick = {
                        if (isLocked) return@IconButton
                        onHaptic(NativeHapticStyle.LIGHT)
                        if (listening) {
                            speechRecognizer.stop()
                        } else if (speechRecognizer.hasRecordAudioPermission()) {
                            baseDraftBeforeDictation = draft
                            speechRecognizer.start(isLocked = false, allowCloudFallback = false)
                        } else {
                            pendingStartAfterPermission = true
                            micPermissionLauncher.launch(Manifest.permission.RECORD_AUDIO)
                        }
                    },
                    modifier = Modifier
                        .size(38.dp)
                        .clip(CircleShape)
                        .background(if (listening) LocalPocketColors.current.Danger.copy(alpha = 0.14f) else Color.Transparent)
                        .testTag("notes.quickAppendVoiceButton"),
                ) {
                    Icon(
                        imageVector = if (listening) Icons.Rounded.MicOff else Icons.Rounded.Mic,
                        contentDescription = if (listening) "Stop dictation" else "Dictate voice note",
                        tint = if (listening) LocalPocketColors.current.Danger else LocalPocketColors.current.Accent,
                    )
                }
            }

            OutlinedTextField(
                value = draft,
                onValueChange = onDraftChange,
                placeholder = {
                    Text(
                        text = if (isOffline) "Queue bullet (offline)…" else "Append bullet to Daily Note…",
                        style = MaterialTheme.typography.bodySmall,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                },
                singleLine = true,
                enabled = !isSubmitting && !isLocked,
                textStyle = MaterialTheme.typography.bodySmall.copy(color = LocalPocketColors.current.Text),
                colors = OutlinedTextFieldDefaults.colors(
                    focusedContainerColor = LocalPocketColors.current.Background,
                    unfocusedContainerColor = LocalPocketColors.current.Background,
                    focusedBorderColor = LocalPocketColors.current.Accent,
                    unfocusedBorderColor = LocalPocketColors.current.Border,
                ),
                shape = RoundedCornerShape(12.dp),
                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Send),
                keyboardActions = KeyboardActions(
                    onSend = {
                        if (draft.isNotBlank() && !isSubmitting && !isLocked) {
                            onSubmit()
                        }
                    },
                ),
                modifier = Modifier
                    .weight(1f)
                    .testTag("notes.quickAppendField"),
            )

            IconButton(
                onClick = {
                    if (draft.isNotBlank() && !isSubmitting && !isLocked) {
                        onHaptic(NativeHapticStyle.LIGHT)
                        speechRecognizer?.stop()
                        onSubmit()
                    }
                },
                enabled = draft.isNotBlank() && !isSubmitting && !isLocked,
                modifier = Modifier
                    .size(40.dp)
                    .clip(CircleShape)
                    .background(
                        if (draft.isNotBlank() && !isSubmitting) LocalPocketColors.current.Accent else LocalPocketColors.current.Border,
                    )
                    .testTag("notes.quickAppendSendButton"),
            ) {
                if (isSubmitting) {
                    CircularProgressIndicator(
                        modifier = Modifier.size(18.dp),
                        strokeWidth = 2.dp,
                        color = Color.White,
                    )
                } else {
                    Icon(
                        imageVector = Icons.AutoMirrored.Rounded.Send,
                        contentDescription = "Append bullet",
                        tint = if (draft.isNotBlank()) Color.White else LocalPocketColors.current.TextDim,
                        modifier = Modifier.size(18.dp),
                    )
                }
            }
        }
    }

    val cloudDisclosure = speechRecognizer?.cloudDisclosureMessage
    if (!cloudDisclosure.isNullOrBlank()) {
        AlertDialog(
            onDismissRequest = { speechRecognizer.dismissCloudDisclosure() },
            title = { Text("Cloud Speech Recognition") },
            text = { Text(cloudDisclosure) },
            confirmButton = {
                TextButton(
                    onClick = {
                        baseDraftBeforeDictation = draft
                        speechRecognizer.dismissCloudDisclosure()
                        speechRecognizer.start(isLocked = isLocked, allowCloudFallback = true)
                    },
                ) {
                    Text("Continue", color = LocalPocketColors.current.Accent, fontWeight = FontWeight.SemiBold)
                }
            },
            dismissButton = {
                TextButton(onClick = { speechRecognizer.dismissCloudDisclosure() }) {
                    Text("Cancel")
                }
            },
        )
    }
}

private fun copyTextToClipboard(context: Context, text: String) {
    try {
        val cm = context.getSystemService(ClipboardManager::class.java)
        cm?.setPrimaryClip(ClipData.newPlainText("Code snippet", text))
    } catch (_: Exception) {
    }
}
