package com.shifamily.pocketagent.ui.notes

import android.Manifest
import androidx.activity.compose.BackHandler
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
import androidx.compose.material.icons.automirrored.rounded.FormatListBulleted
import androidx.compose.material.icons.rounded.Add
import androidx.compose.material.icons.rounded.AutoAwesome
import androidx.compose.material.icons.rounded.BorderColor
import androidx.compose.material.icons.rounded.Check
import androidx.compose.material.icons.rounded.CheckBox
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.Code
import androidx.compose.material.icons.rounded.DeleteOutline
import androidx.compose.material.icons.rounded.Edit
import androidx.compose.material.icons.rounded.EditNote
import androidx.compose.material.icons.rounded.ErrorOutline
import androidx.compose.material.icons.rounded.FormatBold
import androidx.compose.material.icons.rounded.FormatItalic
import androidx.compose.material.icons.rounded.FormatQuote
import androidx.compose.material.icons.rounded.History
import androidx.compose.material.icons.rounded.Info
import androidx.compose.material.icons.rounded.Link
import androidx.compose.material.icons.rounded.Mic
import androidx.compose.material.icons.rounded.MicOff
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material.icons.rounded.Save
import androidx.compose.material.icons.rounded.Search
import androidx.compose.material.icons.rounded.Translate
import androidx.compose.material.icons.rounded.ViewColumn
import androidx.compose.material.icons.rounded.ViewStream
import androidx.compose.material.icons.rounded.WarningAmber
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.VerticalDivider
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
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
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.shifamily.pocketagent.audio.AudioFocusManager
import com.shifamily.pocketagent.audio.OnDeviceSpeechRecognizer
import com.shifamily.pocketagent.core.ExpectedExternalActivityKind
import com.shifamily.pocketagent.core.NativeAnnotationDraft
import com.shifamily.pocketagent.core.NativeAnnotationsAskAIFormatter
import com.shifamily.pocketagent.core.NativeAnnotationsUiState
import com.shifamily.pocketagent.core.NativeHapticStyle
import com.shifamily.pocketagent.core.NativeMarkdownEditorFormatter
import com.shifamily.pocketagent.core.NativeMarkdownIMESyncPolicy
import com.shifamily.pocketagent.core.NativeMarkdownToolbarAction
import com.shifamily.pocketagent.core.NativeNoteAnnotation
import com.shifamily.pocketagent.core.NativeNoteAnnotationCalloutStyle
import com.shifamily.pocketagent.core.NativeNoteAnnotationColor
import com.shifamily.pocketagent.core.NativeNoteAnnotationDisplayMode
import com.shifamily.pocketagent.core.NativeNoteAnnotationKind
import com.shifamily.pocketagent.core.NativeNoteDocument
import com.shifamily.pocketagent.core.NativeNoteEditorConflict
import com.shifamily.pocketagent.core.NativeNoteEditorUiState
import com.shifamily.pocketagent.core.NativeNoteFindEngine
import com.shifamily.pocketagent.core.NativeNoteRichDocumentParser
import com.shifamily.pocketagent.core.NativeNoteTranslateContext
import com.shifamily.pocketagent.core.NativeNoteTranslateParser
import com.shifamily.pocketagent.core.NativeNotesPathPolicy
import com.shifamily.pocketagent.core.NativeRemoteNoteUpdateNotice
import com.shifamily.pocketagent.core.NativeVaultTreeEntry
import com.shifamily.pocketagent.core.NativeWikilinkSuggestion
import com.shifamily.pocketagent.security.rememberAppLockAwareLauncherForActivityResult
import com.shifamily.pocketagent.ui.theme.PocketColors
import com.shifamily.pocketagent.ui.theme.LocalPocketColors
import kotlinx.coroutines.launch

/**
 * Clean CJK/IME-safe native Markdown Quick-Editor rendered directly inside `NativeNoteReaderScreen`
 * when toggling Read -> Quick Edit (`PA-414`, mirroring iOS PA-402).
 *
 * - Guards external `TextFieldValue` updates through [NativeMarkdownIMESyncPolicy] so active
 *   IME composition (`composition != null`) is never clobbered while typing CJK text.
 * - Exposes a compact formatting toolbar (Headings, `- [ ]` task, bullet, bold, italic,
 *   inline code, code fence, `[[wikilink]]` autocomplete, and on-device voice dictation).
 * - Saves safely with `baseVersion` optimistic concurrency and parks HTTP `409` conflicts
 *   for explicit **Reload Server Copy** or confirmed **Keep Mine & Overwrite**.
 */
@Composable
fun NativeNoteEditorScreen(
    document: NativeNoteDocument,
    editorState: NativeNoteEditorUiState,
    vaultEntries: List<NativeVaultTreeEntry>,
    aliasesByPath: Map<String, List<String>>,
    isLocked: Boolean,
    audioFocusManager: AudioFocusManager?,
    onDraftChange: (String) -> Unit,
    onSave: () -> Unit,
    onReloadConflict: () -> Unit,
    onKeepMineConflict: () -> Unit,
    onExitWithoutSaving: () -> Unit,
    onOpenFullEditor: (hashRoute: String) -> Unit,
    onDismissMessages: () -> Unit,
    remoteUpdateNotice: NativeRemoteNoteUpdateNotice? = null,
    isLoadingRemoteCompare: Boolean = false,
    isUploadingAttachment: Boolean = false,
    onReloadRemoteUpdate: (() -> Unit)? = null,
    onCompareRemoteUpdate: (() -> Unit)? = null,
    onOverwriteRemoteUpdate: ((serverVersion: String) -> Unit)? = null,
    onDismissRemoteUpdate: (() -> Unit)? = null,
    onUploadAttachment: (suspend (NotesPickedAttachment) -> String?)? = null,
    toggleFindToken: Int = 0,
    richContext: NotesRichRenderContext? = null,
    onToggleAutosave: ((Boolean) -> Unit)? = null,
    onRequestTranslate: ((text: String, ctx: NativeNoteTranslateContext?) -> Unit)? = null,
    onRequestVersionHistory: (() -> Unit)? = null,
    onHaptic: (NativeHapticStyle) -> Unit = {},
    modifier: Modifier = Modifier,
) {
    if (isLocked) return

    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val colors = LocalPocketColors.current
    var textFieldValue by remember(document.id) {
        mutableStateOf(
            TextFieldValue(
                text = editorState.draftText,
                selection = TextRange(editorState.draftText.length),
            ),
        )
    }
    var showDiscardDialog by remember { mutableStateOf(false) }
    var showKeepMineConfirmDialog by remember { mutableStateOf(false) }
    var showConflictDiff by remember { mutableStateOf(false) }
    var showRemoteCompareDialog by remember { mutableStateOf(false) }
    var pendingRemoteOverwriteVersion by remember { mutableStateOf<String?>(null) }
    var attachmentLocalError by remember { mutableStateOf<String?>(null) }
    var isEditingInternally by remember { mutableStateOf(false) }
    var showFindBar by remember(document.id, isLocked) { mutableStateOf(false) }
    var findQuery by remember(document.id, isLocked) { mutableStateOf("") }
    var findFocusToken by remember(document.id, isLocked) { mutableIntStateOf(0) }
    var activeFindMatchIndex by remember(document.id, isLocked) { mutableIntStateOf(0) }
    var showSplitPreview by remember(document.id, isLocked) { mutableStateOf(false) }
    val scrollState = rememberScrollState()
    val previewScrollState = rememberScrollState()

    val editFindMatches = remember(textFieldValue.text, findQuery, showFindBar) {
        if (showFindBar) {
            NativeNoteFindEngine.findMatches(textFieldValue.text, findQuery)
        } else {
            emptyList()
        }
    }
    val clampedFindIndex = if (editFindMatches.isEmpty()) 0 else activeFindMatchIndex.coerceIn(0, editFindMatches.lastIndex)

    LaunchedEffect(toggleFindToken) {
        if (toggleFindToken > 0 && !isLocked) {
            showFindBar = true
            findFocusToken += 1
        }
    }

    LaunchedEffect(findQuery) {
        activeFindMatchIndex = 0
    }

    fun navigateToFindMatch(nextIndex: Int) {
        val match = editFindMatches.getOrNull(nextIndex) ?: return
        activeFindMatchIndex = nextIndex
        if (textFieldValue.composition == null) {
            val start = match.start.coerceIn(0, textFieldValue.text.length)
            val end = match.end.coerceIn(start, textFieldValue.text.length)
            textFieldValue = textFieldValue.copy(selection = TextRange(start, end))
        }
        val totalLines = (textFieldValue.text.count { it == '\n' } + 1).coerceAtLeast(1)
        val fraction = ((match.lineNumber - 1).toFloat() / totalLines.toFloat()).coerceIn(0f, 1f)
        val targetScroll = (scrollState.maxValue * fraction).toInt()
        scope.launch {
            scrollState.animateScrollTo(targetScroll)
        }
    }

    fun handlePickedAttachment(picked: NotesPickedAttachment) {
        val upload = onUploadAttachment ?: return
        attachmentLocalError = null
        scope.launch {
            val embed = upload(picked)
            if (!embed.isNullOrBlank()) {
                val sel = textFieldValue.selection
                val start = minOf(sel.start, sel.end)
                val len = kotlin.math.abs(sel.end - sel.start)
                val res = NativeMarkdownEditorFormatter.insertAttachmentEmbed(
                    embedText = embed,
                    text = textFieldValue.text,
                    selectionLocationUtf16 = start,
                    selectionLengthUtf16 = len,
                )
                textFieldValue = TextFieldValue(
                    text = res.text,
                    selection = TextRange(res.selectionLocationUtf16),
                    composition = null,
                )
                onDraftChange(res.text)
                onHaptic(NativeHapticStyle.SUCCESS)
            }
        }
    }

    // Synchronize external store changes (e.g. reload server copy) ONLY when no IME composition is active.
    LaunchedEffect(editorState.draftText) {
        val hasComposing = textFieldValue.composition != null
        if (NativeMarkdownIMESyncPolicy.shouldApplyExternalTextUpdate(
                hasComposingText = hasComposing,
                editorText = textFieldValue.text,
                storeText = editorState.draftText,
            )
        ) {
            val clampedEnd = textFieldValue.selection.end.coerceIn(0, editorState.draftText.length)
            val nextSelection = if (NativeMarkdownIMESyncPolicy.shouldApplyExternalSelection(
                    hasComposingText = hasComposing,
                    isEditingInternally = isEditingInternally,
                )
            ) {
                TextRange(clampedEnd)
            } else {
                textFieldValue.selection
            }
            textFieldValue = TextFieldValue(
                text = editorState.draftText,
                selection = nextSelection,
                composition = null,
            )
        }
    }

    // On-device offline voice dictation (reuses PA-383 OnDeviceSpeechRecognizer + single-mic lease).
    val speechRecognizer = remember(context, audioFocusManager) {
        audioFocusManager?.let { OnDeviceSpeechRecognizer(context, it) }
    }
    var dictationBaseValue by remember { mutableStateOf<TextFieldValue?>(null) }
    var pendingMicStart by remember { mutableStateOf(false) }

    LaunchedEffect(speechRecognizer) {
        speechRecognizer?.onTranscriptChanged = { transcript, isFinal ->
            val base = dictationBaseValue ?: textFieldValue
            val start = minOf(base.selection.start, base.selection.end)
            val len = kotlin.math.abs(base.selection.end - base.selection.start)
            val res = NativeMarkdownEditorFormatter.insertDictatedText(
                dictated = transcript,
                text = base.text,
                selectionLocationUtf16 = start,
                selectionLengthUtf16 = len,
            )
            textFieldValue = TextFieldValue(
                text = res.text,
                selection = TextRange(res.selectionLocationUtf16),
                composition = null,
            )
            onDraftChange(res.text)
            if (isFinal) {
                dictationBaseValue = null
                onHaptic(NativeHapticStyle.SUCCESS)
            }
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
        val shouldStart = pendingMicStart
        pendingMicStart = false
        val rec = speechRecognizer ?: return@rememberAppLockAwareLauncherForActivityResult
        if (granted && shouldStart && !isLocked) {
            dictationBaseValue = textFieldValue
            rec.start(isLocked = false, allowCloudFallback = false)
        } else if (!granted) {
            rec.setPermissionDeniedError()
        }
    }

    fun requestExit() {
        speechRecognizer?.stop()
        if (editorState.hasUnsavedChanges) {
            showDiscardDialog = true
        } else {
            onExitWithoutSaving()
        }
    }

    BackHandler(enabled = true) {
        requestExit()
    }

    fun applyToolbarAction(action: NativeMarkdownToolbarAction) {
        onHaptic(NativeHapticStyle.SELECTION)
        val sel = textFieldValue.selection
        val start = minOf(sel.start, sel.end)
        val len = kotlin.math.abs(sel.end - sel.start)
        val res = NativeMarkdownEditorFormatter.apply(
            action = action,
            text = textFieldValue.text,
            selectionLocationUtf16 = start,
            selectionLengthUtf16 = len,
        )
        textFieldValue = TextFieldValue(
            text = res.text,
            selection = TextRange(
                res.selectionLocationUtf16,
                res.selectionLocationUtf16 + res.selectionLengthUtf16,
            ),
            composition = null,
        )
        onDraftChange(res.text)
    }

    val hasComposing = textFieldValue.composition != null
    val activeWikilinkToken = remember(textFieldValue.text, textFieldValue.selection, hasComposing) {
        if (!NativeMarkdownIMESyncPolicy.shouldPublishSelectionChange(hasComposing, isEditingInternally = false)) {
            null
        } else if (textFieldValue.selection.collapsed) {
            NativeMarkdownEditorFormatter.activeWikilinkToken(
                text = textFieldValue.text,
                cursorUtf16 = textFieldValue.selection.end,
            )
        } else {
            null
        }
    }
    val wikilinkSuggestions = remember(activeWikilinkToken?.query, vaultEntries, aliasesByPath, document.path) {
        val tok = activeWikilinkToken ?: return@remember emptyList()
        NativeMarkdownEditorFormatter.wikilinkSuggestions(
            query = tok.query,
            entries = vaultEntries,
            aliasesByPath = aliasesByPath,
            currentNotePath = document.path,
            limit = 8,
        )
    }

    BoxWithConstraints(
        modifier = modifier
            .fillMaxSize()
            .background(LocalPocketColors.current.Background)
            .imePadding()
            .testTag("noteEditor.container"),
    ) {
        val isWideForSplit = maxWidth >= 720.dp
        val effectiveSplitPreview = isWideForSplit && showSplitPreview
        val parsedSplitPreview = remember(textFieldValue.text, effectiveSplitPreview) {
            if (effectiveSplitPreview) NativeNoteRichDocumentParser.parse(textFieldValue.text) else null
        }

    Column(modifier = Modifier.fillMaxSize()) {
        // ---- Editor Top Bar ----
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .height(52.dp)
                .background(LocalPocketColors.current.Background)
                .padding(horizontal = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            IconButton(
                onClick = ::requestExit,
                modifier = Modifier.testTag("noteEditor.closeButton"),
            ) {
                Icon(
                    imageVector = Icons.AutoMirrored.Rounded.ArrowBack,
                    contentDescription = "Exit Quick Edit",
                    tint = LocalPocketColors.current.Text,
                )
            }

            Column(modifier = Modifier.weight(1f)) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Text(
                        text = document.title,
                        style = MaterialTheme.typography.titleSmall,
                        fontWeight = FontWeight.SemiBold,
                        color = LocalPocketColors.current.Text,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f, fill = false),
                    )
                    if (editorState.isDirty) {
                        Box(
                            modifier = Modifier
                                .size(7.dp)
                                .clip(CircleShape)
                                .background(LocalPocketColors.current.Warn)
                                .testTag("noteEditor.dirtyDot"),
                        )
                    }
                }
                val editorSubtitle = when {
                    editorState.isAutosavePending -> "Quick Edit · Autosaving…"
                    editorState.isDirty -> "Quick Edit · Unsaved"
                    editorState.isAutosaveEnabled -> "Quick Edit · Auto ON"
                    else -> "Quick Edit · Saved"
                }
                Text(
                    text = editorSubtitle,
                    style = MaterialTheme.typography.labelSmall,
                    color = if (editorState.isDirty) LocalPocketColors.current.Warn else LocalPocketColors.current.TextDim,
                    maxLines = 1,
                )
            }

            if (onToggleAutosave != null) {
                FilterChip(
                    selected = editorState.isAutosaveEnabled,
                    onClick = {
                        onHaptic(NativeHapticStyle.SELECTION)
                        onToggleAutosave(!editorState.isAutosaveEnabled)
                    },
                    label = {
                        Text(
                            text = if (editorState.isAutosaveEnabled) "Auto ON" else "Auto",
                            style = MaterialTheme.typography.labelSmall,
                        )
                    },
                    modifier = Modifier
                        .heightIn(min = 48.dp)
                        .testTag("noteEditor.autosaveToggle"),
                )
            }

            if (isWideForSplit) {
                IconButton(
                    onClick = {
                        onHaptic(NativeHapticStyle.LIGHT)
                        showSplitPreview = !showSplitPreview
                    },
                    modifier = Modifier
                        .size(48.dp)
                        .testTag("noteEditor.splitPreviewButton"),
                ) {
                    Icon(
                        imageVector = if (showSplitPreview) Icons.Rounded.ViewStream else Icons.Rounded.ViewColumn,
                        contentDescription = if (showSplitPreview) "Hide split preview" else "Show split preview",
                        tint = if (showSplitPreview) LocalPocketColors.current.Accent else LocalPocketColors.current.TextDim,
                    )
                }
            }

            if (onRequestVersionHistory != null) {
                IconButton(
                    onClick = {
                        onHaptic(NativeHapticStyle.LIGHT)
                        onRequestVersionHistory()
                    },
                    modifier = Modifier
                        .size(48.dp)
                        .testTag("noteEditor.historyButton"),
                ) {
                    Icon(
                        imageVector = Icons.Rounded.History,
                        contentDescription = "Version history",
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
                    .testTag("noteEditor.findButton"),
            ) {
                Icon(
                    imageVector = Icons.Rounded.Search,
                    contentDescription = "Find in note (Ctrl+F)",
                    tint = if (showFindBar) LocalPocketColors.current.Accent else LocalPocketColors.current.TextDim,
                )
            }

            IconButton(
                onClick = {
                    onHaptic(NativeHapticStyle.LIGHT)
                    onOpenFullEditor(document.fullWebHashRoute)
                },
                modifier = Modifier.testTag("noteEditor.fullEditorButton"),
            ) {
                Icon(
                    imageVector = Icons.Rounded.EditNote,
                    contentDescription = "Open Full Editor / Ink",
                    tint = LocalPocketColors.current.TextDim,
                )
            }

            Button(
                onClick = {
                    onHaptic(NativeHapticStyle.LIGHT)
                    speechRecognizer?.stop()
                    onSave()
                },
                enabled = editorState.canSave,
                shape = RoundedCornerShape(10.dp),
                colors = ButtonDefaults.buttonColors(
                    containerColor = LocalPocketColors.current.Accent,
                    contentColor = Color.White,
                ),
                contentPadding = PaddingValues(horizontal = 12.dp, vertical = 6.dp),
                modifier = Modifier
                    .height(34.dp)
                    .testTag("noteEditor.saveButton"),
            ) {
                if (editorState.isSaving) {
                    CircularProgressIndicator(
                        modifier = Modifier.size(14.dp),
                        strokeWidth = 2.dp,
                        color = Color.White,
                    )
                } else {
                    Icon(Icons.Rounded.Save, contentDescription = null, modifier = Modifier.size(16.dp))
                    Spacer(Modifier.width(4.dp))
                    Text(
                        text = "Save",
                        style = MaterialTheme.typography.labelMedium,
                        fontWeight = FontWeight.SemiBold,
                    )
                }
            }
        }
        HorizontalDivider(color = LocalPocketColors.current.Border)

        // ---- In-Note Find Bar (Edit Mode, PA-457) ----
        if (showFindBar && !isLocked) {
            NotesFindBar(
                query = findQuery,
                activeMatchIndex = clampedFindIndex,
                matchCount = editFindMatches.size,
                focusToken = findFocusToken,
                onQueryChange = { findQuery = it },
                onPrevious = {
                    if (editFindMatches.isNotEmpty()) {
                        onHaptic(NativeHapticStyle.SELECTION)
                        val next = NativeNoteFindEngine.stepIndex(
                            current = clampedFindIndex,
                            matchCount = editFindMatches.size,
                            delta = -1,
                        )
                        navigateToFindMatch(next)
                    }
                },
                onNext = {
                    if (editFindMatches.isNotEmpty()) {
                        onHaptic(NativeHapticStyle.SELECTION)
                        val next = NativeNoteFindEngine.stepIndex(
                            current = clampedFindIndex,
                            matchCount = editFindMatches.size,
                            delta = 1,
                        )
                        navigateToFindMatch(next)
                    }
                },
                onClose = {
                    showFindBar = false
                    findQuery = ""
                },
            )
            HorizontalDivider(color = LocalPocketColors.current.Border)
        }

        // ---- Status / Error / Conflict / Remote SSE Banners ----
        val conflict = editorState.parkedConflict
        val editorError = attachmentLocalError ?: editorState.errorMessage
        val editorStatus = editorState.statusMessage
        if (conflict != null) {
            NoteEditorConflictCard(
                conflict = conflict,
                isReloading = editorState.isReloadingConflict,
                isSaving = editorState.isSaving,
                showDiff = showConflictDiff,
                onToggleDiff = { showConflictDiff = !showConflictDiff },
                onReloadServer = {
                    onHaptic(NativeHapticStyle.LIGHT)
                    onReloadConflict()
                },
                onKeepMine = { showKeepMineConfirmDialog = true },
            )
            HorizontalDivider(color = LocalPocketColors.current.Border)
        } else {
            if (remoteUpdateNotice != null && onReloadRemoteUpdate != null && onCompareRemoteUpdate != null) {
                NotesRemoteUpdateBanner(
                    notice = remoteUpdateNotice,
                    isLoadingCompare = isLoadingRemoteCompare,
                    onReload = {
                        onHaptic(NativeHapticStyle.LIGHT)
                        onReloadRemoteUpdate()
                    },
                    onCompare = {
                        onHaptic(NativeHapticStyle.LIGHT)
                        showRemoteCompareDialog = true
                        onCompareRemoteUpdate()
                    },
                    onDismiss = { onDismissRemoteUpdate?.invoke() },
                )
                HorizontalDivider(color = LocalPocketColors.current.Border)
            }
            if (editorError != null) {
                NotesStatusBanner(
                    icon = Icons.Rounded.ErrorOutline,
                    tint = LocalPocketColors.current.Danger,
                    background = LocalPocketColors.current.Danger.copy(alpha = 0.10f),
                    text = editorError,
                    onDismiss = {
                        attachmentLocalError = null
                        onDismissMessages()
                    },
                    tag = "noteEditor.errorBanner",
                )
            } else if (editorStatus != null) {
                NotesStatusBanner(
                    icon = Icons.Rounded.Check,
                    tint = LocalPocketColors.current.Ok,
                    background = LocalPocketColors.current.Ok.copy(alpha = 0.10f),
                    text = editorStatus,
                    onDismiss = onDismissMessages,
                    tag = "noteEditor.statusBanner",
                )
            }
        }

        val speechDisclosure = speechRecognizer?.activeDisclosureBanner
        val speechError = speechRecognizer?.errorMessage
        if (!speechDisclosure.isNullOrBlank()) {
            NotesStatusBanner(
                icon = Icons.Rounded.Info,
                tint = LocalPocketColors.current.Accent,
                background = LocalPocketColors.current.Accent.copy(alpha = 0.08f),
                text = speechDisclosure,
            )
        } else if (!speechError.isNullOrBlank()) {
            NotesStatusBanner(
                icon = Icons.Rounded.MicOff,
                tint = LocalPocketColors.current.Danger,
                background = LocalPocketColors.current.Danger.copy(alpha = 0.10f),
                text = speechError,
            )
        }

        // ---- CJK/IME-Safe Markdown Text Field (+ Optional Wide Tablet Split Preview, PA-459) ----
        val findVisualTransformation = remember(showFindBar, editFindMatches, clampedFindIndex, colors.isDark) {
            if (showFindBar && editFindMatches.isNotEmpty()) {
                NotesFindHighlightVisualTransformation(
                    matches = editFindMatches,
                    activeMatchIndex = clampedFindIndex,
                    isDark = colors.isDark,
                )
            } else {
                VisualTransformation.None
            }
        }
        Row(
            modifier = Modifier
                .weight(1f)
                .fillMaxWidth()
                .background(LocalPocketColors.current.Background),
        ) {
            Box(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxHeight()
                    .background(LocalPocketColors.current.Background)
                    .notesEditorAttachmentDropTarget(
                        enabled = onUploadAttachment != null && !isUploadingAttachment,
                        isLocked = isLocked,
                        onPicked = ::handlePickedAttachment,
                        onError = { attachmentLocalError = it },
                    )
                    .verticalScroll(scrollState)
                    .padding(horizontal = 16.dp, vertical = 14.dp),
            ) {
                BasicTextField(
                    value = textFieldValue,
                    onValueChange = { next ->
                        isEditingInternally = true
                        textFieldValue = next
                        if (next.text != editorState.draftText) {
                            onDraftChange(next.text)
                        }
                        isEditingInternally = false
                    },
                    enabled = !isLocked && !editorState.isReloadingConflict,
                    visualTransformation = findVisualTransformation,
                    textStyle = TextStyle(
                        fontFamily = FontFamily.Monospace,
                        fontSize = 14.sp,
                        lineHeight = 22.sp,
                        color = LocalPocketColors.current.Text,
                    ),
                    cursorBrush = SolidColor(LocalPocketColors.current.Accent),
                    decorationBox = { innerTextField ->
                        if (textFieldValue.text.isEmpty()) {
                            Text(
                                text = "Write Markdown… (supports [[wikilinks]], - [ ] tasks, headings)",
                                style = TextStyle(
                                    fontFamily = FontFamily.Monospace,
                                    fontSize = 14.sp,
                                    lineHeight = 22.sp,
                                    color = LocalPocketColors.current.TextDim,
                                ),
                            )
                        }
                        innerTextField()
                    },
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(min = 320.dp)
                        .testTag("noteEditor.textField"),
                )
            }

            if (effectiveSplitPreview && parsedSplitPreview != null) {
                VerticalDivider(color = colors.Border)
                Column(
                    modifier = Modifier
                        .weight(1f)
                        .fillMaxHeight()
                        .background(colors.Background)
                        .verticalScroll(previewScrollState)
                        .padding(horizontal = 16.dp, vertical = 14.dp)
                        .testTag("noteEditor.splitPreviewPane"),
                ) {
                    Text(
                        text = "LIVE PREVIEW",
                        style = MaterialTheme.typography.labelSmall,
                        fontWeight = FontWeight.SemiBold,
                        color = colors.TextDim,
                        modifier = Modifier.padding(bottom = 8.dp),
                    )
                    NotesRichMarkdownBlocksColumn(
                        blocks = parsedSplitPreview.blocks,
                        richContext = richContext,
                        inFlightCheckboxLines = emptySet(),
                        interactiveCheckboxes = false,
                        annotations = emptyList(),
                        findQuery = "",
                        onToggleCheckbox = {},
                        onWikilinkTap = {},
                        onTagTap = null,
                        onCopySource = { _, _ -> },
                    )
                }
            }
        }

        // ---- Live [[wikilink]] Autocomplete Strip ----
        if (activeWikilinkToken != null && wikilinkSuggestions.isNotEmpty()) {
            HorizontalDivider(color = LocalPocketColors.current.Border)
            WikilinkAutocompleteStrip(
                suggestions = wikilinkSuggestions,
                onSelect = { suggestion ->
                    onHaptic(NativeHapticStyle.SELECTION)
                    val res = NativeMarkdownEditorFormatter.completeWikilink(
                        suggestion = suggestion,
                        token = activeWikilinkToken,
                        text = textFieldValue.text,
                    )
                    textFieldValue = TextFieldValue(
                        text = res.text,
                        selection = TextRange(res.selectionLocationUtf16),
                        composition = null,
                    )
                    onDraftChange(res.text)
                },
            )
        }

        // ---- Markdown Formatting & Dictation Toolbar ----
        HorizontalDivider(color = LocalPocketColors.current.Border)
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .background(LocalPocketColors.current.Elevated)
                .horizontalScroll(rememberScrollState())
                .padding(horizontal = 8.dp, vertical = 6.dp)
                .testTag("noteEditor.toolbar"),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            if (onRequestTranslate != null && !textFieldValue.selection.collapsed) {
                ToolbarChipButton(
                    label = "Translate",
                    icon = Icons.Rounded.Translate,
                    highlighted = true,
                    highlightColor = LocalPocketColors.current.Accent,
                    tag = "noteEditor.tool.translate",
                    onClick = {
                        val sel = textFieldValue.selection
                        val start = minOf(sel.start, sel.end).coerceIn(0, textFieldValue.text.length)
                        val end = maxOf(sel.start, sel.end).coerceIn(start, textFieldValue.text.length)
                        val chosen = textFieldValue.text.substring(start, end).trim()
                        if (chosen.isNotEmpty()) {
                            onHaptic(NativeHapticStyle.LIGHT)
                            val ctx = NativeNoteTranslateParser.extractMarkdownSurroundingContext(
                                markdown = textFieldValue.text,
                                selectedText = chosen,
                                articleTitle = document.title,
                            )
                            onRequestTranslate(chosen, ctx)
                        }
                    },
                )
            }
            if (speechRecognizer != null) {
                val listening = speechRecognizer.isListening
                ToolbarChipButton(
                    label = if (listening) "Stop" else "Dictate",
                    icon = if (listening) Icons.Rounded.MicOff else Icons.Rounded.Mic,
                    highlighted = listening,
                    highlightColor = LocalPocketColors.current.Danger,
                    tag = "noteEditor.tool.dictate",
                    onClick = {
                        if (isLocked) return@ToolbarChipButton
                        onHaptic(NativeHapticStyle.LIGHT)
                        if (listening) {
                            speechRecognizer.stop()
                            dictationBaseValue = null
                        } else if (speechRecognizer.hasRecordAudioPermission()) {
                            dictationBaseValue = textFieldValue
                            speechRecognizer.start(isLocked = false, allowCloudFallback = false)
                        } else {
                            pendingMicStart = true
                            micPermissionLauncher.launch(Manifest.permission.RECORD_AUDIO)
                        }
                    },
                )
            }
            if (onUploadAttachment != null) {
                NotesEditorAttachMenuButton(
                    isLocked = isLocked,
                    isUploading = isUploadingAttachment,
                    enabled = !editorState.isReloadingConflict,
                    onPicked = ::handlePickedAttachment,
                    onError = { attachmentLocalError = it },
                    onHaptic = onHaptic,
                )
            }
            ToolbarTextButton("H1", "noteEditor.tool.h1") {
                applyToolbarAction(NativeMarkdownToolbarAction.Heading(1))
            }
            ToolbarTextButton("H2", "noteEditor.tool.h2") {
                applyToolbarAction(NativeMarkdownToolbarAction.Heading(2))
            }
            ToolbarTextButton("H3", "noteEditor.tool.h3") {
                applyToolbarAction(NativeMarkdownToolbarAction.Heading(3))
            }
            ToolbarIconButton(Icons.Rounded.CheckBox, "Task checkbox", "noteEditor.tool.task") {
                applyToolbarAction(NativeMarkdownToolbarAction.TaskCheckbox)
            }
            ToolbarIconButton(Icons.AutoMirrored.Rounded.FormatListBulleted, "Bullet list", "noteEditor.tool.bullet") {
                applyToolbarAction(NativeMarkdownToolbarAction.BulletList)
            }
            ToolbarIconButton(Icons.Rounded.Link, "Insert wikilink", "noteEditor.tool.wikilink") {
                applyToolbarAction(NativeMarkdownToolbarAction.WikilinkTrigger)
            }
            ToolbarIconButton(Icons.Rounded.FormatBold, "Bold", "noteEditor.tool.bold") {
                applyToolbarAction(NativeMarkdownToolbarAction.Bold)
            }
            ToolbarIconButton(Icons.Rounded.FormatItalic, "Italic", "noteEditor.tool.italic") {
                applyToolbarAction(NativeMarkdownToolbarAction.Italic)
            }
            ToolbarTextButton("`code`", "noteEditor.tool.inlineCode") {
                applyToolbarAction(NativeMarkdownToolbarAction.InlineCode)
            }
            ToolbarIconButton(Icons.Rounded.Code, "Code fence", "noteEditor.tool.codeFence") {
                applyToolbarAction(NativeMarkdownToolbarAction.CodeFence())
            }
        }
    }
    }

    if (showDiscardDialog) {
        AlertDialog(
            onDismissRequest = { showDiscardDialog = false },
            title = { Text("Discard unsaved edits?") },
            text = {
                Text(
                    "Your unsaved changes to \"${editorState.unsavedDraftSummary ?: document.title}\" are only stored in memory and will be lost.",
                )
            },
            confirmButton = {
                TextButton(
                    onClick = {
                        showDiscardDialog = false
                        onExitWithoutSaving()
                    },
                    modifier = Modifier.testTag("noteEditor.confirmDiscardButton"),
                ) {
                    Text("Discard", color = LocalPocketColors.current.Danger, fontWeight = FontWeight.SemiBold)
                }
            },
            dismissButton = {
                TextButton(onClick = { showDiscardDialog = false }) {
                    Text("Keep Editing")
                }
            },
        )
    }

    val activeConflict = editorState.parkedConflict
    if (showKeepMineConfirmDialog && activeConflict != null) {
        AlertDialog(
            onDismissRequest = { showKeepMineConfirmDialog = false },
            title = { Text("Overwrite server version?") },
            text = {
                val actor = activeConflict.actorLabel?.takeIf { it.isNotBlank() } ?: "another client"
                Text(
                    "This note was updated by $actor. Saving your draft will replace the server copy using its latest baseVersion. This cannot be undone here.",
                )
            },
            confirmButton = {
                TextButton(
                    onClick = {
                        showKeepMineConfirmDialog = false
                        onKeepMineConflict()
                    },
                    modifier = Modifier.testTag("noteEditor.confirmKeepMineButton"),
                ) {
                    Text("Overwrite", color = LocalPocketColors.current.Danger, fontWeight = FontWeight.SemiBold)
                }
            },
            dismissButton = {
                TextButton(onClick = { showKeepMineConfirmDialog = false }) {
                    Text("Cancel")
                }
            },
        )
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
                        dictationBaseValue = textFieldValue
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

    if (showRemoteCompareDialog && remoteUpdateNotice != null && onReloadRemoteUpdate != null) {
        NotesRemoteCompareDialog(
            notice = remoteUpdateNotice,
            localDraft = editorState.draftText,
            isBusy = isLoadingRemoteCompare || editorState.isSaving,
            onDismiss = { showRemoteCompareDialog = false },
            onReloadServer = {
                showRemoteCompareDialog = false
                onReloadRemoteUpdate()
            },
            onOverwriteWithMine = { serverVersion ->
                showRemoteCompareDialog = false
                pendingRemoteOverwriteVersion = serverVersion
            },
        )
    }

    pendingRemoteOverwriteVersion?.let { version ->
        AlertDialog(
            onDismissRequest = { pendingRemoteOverwriteVersion = null },
            title = { Text("Overwrite remote update?") },
            text = {
                Text("Your local draft will overwrite the remote version on the server. This cannot be undone here.")
            },
            confirmButton = {
                TextButton(
                    onClick = {
                        pendingRemoteOverwriteVersion = null
                        onOverwriteRemoteUpdate?.invoke(version)
                    },
                    modifier = Modifier.heightIn(min = 48.dp),
                ) {
                    Text("Overwrite", color = LocalPocketColors.current.Danger, fontWeight = FontWeight.SemiBold)
                }
            },
            dismissButton = {
                TextButton(
                    onClick = { pendingRemoteOverwriteVersion = null },
                    modifier = Modifier.heightIn(min = 48.dp),
                ) {
                    Text("Cancel")
                }
            },
        )
    }
}

@Composable
private fun NoteEditorConflictCard(
    conflict: NativeNoteEditorConflict,
    isReloading: Boolean,
    isSaving: Boolean,
    showDiff: Boolean,
    onToggleDiff: () -> Unit,
    onReloadServer: () -> Unit,
    onKeepMine: () -> Unit,
) {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .background(LocalPocketColors.current.Warn.copy(alpha = 0.12f))
            .padding(12.dp)
            .testTag("noteEditor.conflictCard"),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Icon(Icons.Rounded.WarningAmber, contentDescription = null, tint = LocalPocketColors.current.Warn, modifier = Modifier.size(20.dp))
            Column(modifier = Modifier.weight(1f)) {
                Text(
                    text = "Version Conflict (HTTP 409)",
                    style = MaterialTheme.typography.labelLarge,
                    fontWeight = FontWeight.Bold,
                    color = LocalPocketColors.current.Text,
                )
                Text(
                    text = conflict.message,
                    style = MaterialTheme.typography.bodySmall,
                    color = LocalPocketColors.current.Text,
                )
            }
        }
        val serverContent = conflict.serverContent
        if (serverContent != null && showDiff) {
            Surface(
                shape = RoundedCornerShape(8.dp),
                color = LocalPocketColors.current.Background,
                border = BorderStroke(1.dp, LocalPocketColors.current.Border),
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(max = 160.dp),
            ) {
                Column(
                    modifier = Modifier
                        .verticalScroll(rememberScrollState())
                        .padding(10.dp),
                ) {
                    Text(
                        text = "Latest server copy (${conflict.resolvedServerVersion?.take(8) ?: "?"}):",
                        style = MaterialTheme.typography.labelSmall,
                        fontWeight = FontWeight.SemiBold,
                        color = LocalPocketColors.current.TextDim,
                    )
                    Spacer(Modifier.height(4.dp))
                    SelectionContainer {
                        Text(
                            text = serverContent,
                            style = MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace),
                            color = LocalPocketColors.current.Text,
                        )
                    }
                }
            }
        }
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            OutlinedButton(
                onClick = onReloadServer,
                enabled = !isReloading && !isSaving,
                shape = RoundedCornerShape(8.dp),
                contentPadding = PaddingValues(horizontal = 10.dp, vertical = 4.dp),
                modifier = Modifier.testTag("noteEditor.reloadServerButton"),
            ) {
                if (isReloading) {
                    CircularProgressIndicator(modifier = Modifier.size(14.dp), strokeWidth = 2.dp)
                } else {
                    Icon(Icons.Rounded.Refresh, contentDescription = null, modifier = Modifier.size(15.dp))
                }
                Spacer(Modifier.width(4.dp))
                Text("Reload Server", style = MaterialTheme.typography.labelSmall)
            }
            Button(
                onClick = onKeepMine,
                enabled = !isReloading && !isSaving,
                shape = RoundedCornerShape(8.dp),
                colors = ButtonDefaults.buttonColors(containerColor = LocalPocketColors.current.Danger, contentColor = Color.White),
                contentPadding = PaddingValues(horizontal = 10.dp, vertical = 4.dp),
                modifier = Modifier.testTag("noteEditor.keepMineButton"),
            ) {
                Text("Keep Mine", style = MaterialTheme.typography.labelSmall, fontWeight = FontWeight.SemiBold)
            }
            if (conflict.serverContent != null) {
                TextButton(
                    onClick = onToggleDiff,
                    contentPadding = PaddingValues(horizontal = 6.dp, vertical = 2.dp),
                ) {
                    Text(
                        text = if (showDiff) "Hide Server" else "Compare",
                        style = MaterialTheme.typography.labelSmall,
                        color = LocalPocketColors.current.Accent,
                    )
                }
            }
        }
    }
}

@Composable
private fun WikilinkAutocompleteStrip(
    suggestions: List<NativeWikilinkSuggestion>,
    onSelect: (NativeWikilinkSuggestion) -> Unit,
) {
    LazyRow(
        contentPadding = PaddingValues(horizontal = 10.dp, vertical = 6.dp),
        horizontalArrangement = Arrangement.spacedBy(6.dp),
        modifier = Modifier
            .fillMaxWidth()
            .background(LocalPocketColors.current.Background)
            .testTag("noteEditor.wikilinkStrip"),
    ) {
        items(suggestions, key = { it.id }) { item ->
            Surface(
                shape = RoundedCornerShape(8.dp),
                color = LocalPocketColors.current.Accent.copy(alpha = 0.10f),
                border = BorderStroke(1.dp, LocalPocketColors.current.Accent.copy(alpha = 0.30f)),
                modifier = Modifier
                    .clip(RoundedCornerShape(8.dp))
                    .clickable { onSelect(item) }
                    .testTag("noteEditor.wikilink.${item.path}"),
            ) {
                Column(modifier = Modifier.padding(horizontal = 10.dp, vertical = 5.dp)) {
                    Text(
                        text = "[[${item.insertTarget}]]",
                        style = MaterialTheme.typography.labelSmall,
                        fontWeight = FontWeight.SemiBold,
                        color = LocalPocketColors.current.Accent,
                        maxLines = 1,
                    )
                    val hint = item.matchedAlias ?: item.folderHint.takeIf { it.isNotBlank() }
                    if (hint != null) {
                        Text(
                            text = hint,
                            style = MaterialTheme.typography.labelSmall.copy(fontSize = 10.sp),
                            color = LocalPocketColors.current.TextDim,
                            maxLines = 1,
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun ToolbarTextButton(label: String, tag: String, onClick: () -> Unit) {
    Surface(
        shape = RoundedCornerShape(8.dp),
        color = LocalPocketColors.current.Background,
        border = BorderStroke(1.dp, LocalPocketColors.current.Border),
        modifier = Modifier
            .clip(RoundedCornerShape(8.dp))
            .clickable(onClick = onClick)
            .testTag(tag),
    ) {
        Text(
            text = label,
            style = MaterialTheme.typography.labelSmall.copy(
                fontFamily = if (label.startsWith("`")) FontFamily.Monospace else FontFamily.Default,
                fontWeight = FontWeight.SemiBold,
            ),
            color = LocalPocketColors.current.Text,
            modifier = Modifier.padding(horizontal = 9.dp, vertical = 7.dp),
        )
    }
}

@Composable
private fun ToolbarIconButton(
    icon: ImageVector,
    contentDescription: String,
    tag: String,
    onClick: () -> Unit,
) {
    Surface(
        shape = RoundedCornerShape(8.dp),
        color = LocalPocketColors.current.Background,
        border = BorderStroke(1.dp, LocalPocketColors.current.Border),
        modifier = Modifier
            .clip(RoundedCornerShape(8.dp))
            .clickable(onClick = onClick)
            .testTag(tag),
    ) {
        Box(modifier = Modifier.padding(7.dp)) {
            Icon(icon, contentDescription = contentDescription, tint = LocalPocketColors.current.Text, modifier = Modifier.size(16.dp))
        }
    }
}

@Composable
private fun ToolbarChipButton(
    label: String,
    icon: ImageVector,
    highlighted: Boolean,
    highlightColor: Color,
    tag: String,
    onClick: () -> Unit,
) {
    Surface(
        shape = RoundedCornerShape(8.dp),
        color = if (highlighted) highlightColor.copy(alpha = 0.14f) else LocalPocketColors.current.Background,
        border = BorderStroke(1.dp, if (highlighted) highlightColor else LocalPocketColors.current.Border),
        modifier = Modifier
            .clip(RoundedCornerShape(8.dp))
            .clickable(onClick = onClick)
            .testTag(tag),
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 9.dp, vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            Icon(
                icon,
                contentDescription = label,
                tint = if (highlighted) highlightColor else LocalPocketColors.current.Accent,
                modifier = Modifier.size(15.dp),
            )
            Text(
                text = label,
                style = MaterialTheme.typography.labelSmall,
                fontWeight = FontWeight.SemiBold,
                color = if (highlighted) highlightColor else LocalPocketColors.current.Accent,
            )
        }
    }
}

// ---- Shared Resume / Discard Banner for Vault/Host-Isolated Dirty Drafts ----

@Composable
fun NativeUnsavedDraftBanner(
    editorState: NativeNoteEditorUiState,
    onResume: () -> Unit,
    onDiscardConfirmed: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val summary = editorState.unsavedDraftSummary ?: return
    var confirmingDiscard by remember { mutableStateOf(false) }

    Surface(
        color = LocalPocketColors.current.Warn.copy(alpha = 0.13f),
        border = BorderStroke(1.dp, LocalPocketColors.current.Warn.copy(alpha = 0.35f)),
        shape = RoundedCornerShape(10.dp),
        modifier = modifier
            .fillMaxWidth()
            .testTag("noteEditor.unsavedDraftBanner"),
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 10.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Icon(
                imageVector = if (editorState.parkedConflict != null) Icons.Rounded.WarningAmber else Icons.Rounded.Edit,
                contentDescription = null,
                tint = LocalPocketColors.current.Warn,
                modifier = Modifier.size(18.dp),
            )
            Column(modifier = Modifier.weight(1f)) {
                Text(
                    text = if (editorState.parkedConflict != null) "Unresolved conflict draft" else "Unsaved draft in memory",
                    style = MaterialTheme.typography.labelSmall,
                    fontWeight = FontWeight.Bold,
                    color = LocalPocketColors.current.Text,
                )
                Text(
                    text = summary,
                    style = MaterialTheme.typography.labelSmall,
                    color = LocalPocketColors.current.TextDim,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            TextButton(
                onClick = onResume,
                contentPadding = PaddingValues(horizontal = 8.dp, vertical = 2.dp),
                modifier = Modifier.testTag("noteEditor.resumeDraftButton"),
            ) {
                Text("Resume", style = MaterialTheme.typography.labelSmall, fontWeight = FontWeight.SemiBold, color = LocalPocketColors.current.Accent)
            }
            TextButton(
                onClick = { confirmingDiscard = true },
                contentPadding = PaddingValues(horizontal = 6.dp, vertical = 2.dp),
                modifier = Modifier.testTag("noteEditor.discardDraftButton"),
            ) {
                Text("Discard", style = MaterialTheme.typography.labelSmall, color = LocalPocketColors.current.Danger)
            }
        }
    }

    if (confirmingDiscard) {
        AlertDialog(
            onDismissRequest = { confirmingDiscard = false },
            title = { Text("Discard unsaved draft?") },
            text = { Text("Discard your in-memory edits to \"$summary\"?") },
            confirmButton = {
                TextButton(
                    onClick = {
                        confirmingDiscard = false
                        onDiscardConfirmed()
                    },
                ) {
                    Text("Discard", color = LocalPocketColors.current.Danger, fontWeight = FontWeight.SemiBold)
                }
            },
            dismissButton = {
                TextButton(onClick = { confirmingDiscard = false }) {
                    Text("Cancel")
                }
            },
        )
    }
}

// ---- Personal Note Annotations Colors & Bottom Sheet / Editor Dialog ----

internal fun annotationHighlightBackground(
    color: NativeNoteAnnotationColor,
    isDark: Boolean = false,
): Color = if (isDark) {
    when (color) {
        NativeNoteAnnotationColor.YELLOW -> Color(0xFF5C4B16)
        NativeNoteAnnotationColor.GREEN -> Color(0xFF1F472B)
        NativeNoteAnnotationColor.BLUE -> Color(0xFF1B3B5C)
        NativeNoteAnnotationColor.PINK -> Color(0xFF59203A)
        NativeNoteAnnotationColor.PURPLE -> Color(0xFF39235C)
    }
} else {
    when (color) {
        NativeNoteAnnotationColor.YELLOW -> Color(0xFFFFF3B0)
        NativeNoteAnnotationColor.GREEN -> Color(0xFFD3F9D8)
        NativeNoteAnnotationColor.BLUE -> Color(0xFFD0EBFF)
        NativeNoteAnnotationColor.PINK -> Color(0xFFFFDEEB)
        NativeNoteAnnotationColor.PURPLE -> Color(0xFFE5DBFF)
    }
}

internal fun annotationAccentColor(color: NativeNoteAnnotationColor): Color = when (color) {
    NativeNoteAnnotationColor.YELLOW -> Color(0xFFB26A00)
    NativeNoteAnnotationColor.GREEN -> Color(0xFF1FA855)
    NativeNoteAnnotationColor.BLUE -> Color(0xFF0A66FF)
    NativeNoteAnnotationColor.PINK -> Color(0xFFC2255C)
    NativeNoteAnnotationColor.PURPLE -> Color(0xFF6741D9)
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun NativeAnnotationsBottomSheet(
    document: NativeNoteDocument,
    annotationsState: NativeAnnotationsUiState,
    onCreate: (NativeAnnotationDraft) -> Unit,
    onUpdate: (String, NativeAnnotationDraft) -> Unit,
    onDelete: (String) -> Unit,
    onAskVaultAI: ((promptText: String) -> Unit)?,
    onRefresh: () -> Unit,
    onDismiss: () -> Unit,
) {
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    var editingTarget by remember { mutableStateOf<NativeNoteAnnotation?>(null) }
    var showingCreateDialog by remember { mutableStateOf(false) }
    var confirmingDelete by remember { mutableStateOf<NativeNoteAnnotation?>(null) }

    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = sheetState,
        containerColor = LocalPocketColors.current.Background,
        modifier = Modifier.testTag("annotations.sheet"),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(max = 580.dp)
                .padding(horizontal = 16.dp, vertical = 4.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Icon(Icons.Rounded.BorderColor, contentDescription = null, tint = LocalPocketColors.current.Accent, modifier = Modifier.size(20.dp))
                Text(
                    text = "Annotations (${annotationsState.annotations.size})",
                    style = MaterialTheme.typography.titleMedium,
                    fontWeight = FontWeight.Bold,
                    color = LocalPocketColors.current.Text,
                    modifier = Modifier.weight(1f),
                )
                IconButton(onClick = onRefresh, enabled = !annotationsState.isLoading) {
                    Icon(Icons.Rounded.Refresh, contentDescription = "Reload annotations", tint = LocalPocketColors.current.TextDim)
                }
                Button(
                    onClick = { showingCreateDialog = true },
                    enabled = annotationsState.canMutateAnnotations,
                    shape = RoundedCornerShape(10.dp),
                    colors = ButtonDefaults.buttonColors(containerColor = LocalPocketColors.current.Accent, contentColor = Color.White),
                    contentPadding = PaddingValues(horizontal = 10.dp, vertical = 6.dp),
                    modifier = Modifier.testTag("annotations.addButton"),
                ) {
                    Icon(Icons.Rounded.Add, contentDescription = null, modifier = Modifier.size(16.dp))
                    Spacer(Modifier.width(4.dp))
                    Text("Add", style = MaterialTheme.typography.labelMedium)
                }
            }

            val annError = annotationsState.errorMessage
            if (annotationsState.isSidecarReadOnly) {
                NotesStatusBanner(
                    icon = Icons.Rounded.WarningAmber,
                    tint = LocalPocketColors.current.Warn,
                    background = LocalPocketColors.current.Warn.copy(alpha = 0.12f),
                    text = annotationsState.sidecarError
                        ?: "Annotation sidecar is invalid or from a newer version — read-only mode.",
                    tag = "annotations.readOnlyBanner",
                )
            } else if (annError != null) {
                NotesStatusBanner(
                    icon = Icons.Rounded.ErrorOutline,
                    tint = LocalPocketColors.current.Danger,
                    background = LocalPocketColors.current.Danger.copy(alpha = 0.10f),
                    text = annError,
                )
            }

            when {
                annotationsState.isLoading && annotationsState.annotations.isEmpty() -> {
                    Box(modifier = Modifier.fillMaxWidth().padding(32.dp), contentAlignment = Alignment.Center) {
                        CircularProgressIndicator(modifier = Modifier.size(24.dp), color = LocalPocketColors.current.Accent)
                    }
                }

                annotationsState.annotations.isEmpty() -> {
                    Box(modifier = Modifier.fillMaxWidth().padding(32.dp), contentAlignment = Alignment.Center) {
                        Text(
                            text = if (annotationsState.isSidecarReadOnly) {
                                "No readable annotations."
                            } else {
                                "No highlights or remarks yet. Tap Add to anchor a quote from this note."
                            },
                            style = MaterialTheme.typography.bodySmall,
                            color = LocalPocketColors.current.TextDim,
                        )
                    }
                }

                else -> {
                    LazyColumn(
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                        contentPadding = PaddingValues(bottom = 24.dp),
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        items(annotationsState.annotations, key = { it.id }) { ann ->
                            AnnotationItemCard(
                                annotation = ann,
                                canMutate = annotationsState.canMutateAnnotations,
                                onEdit = { editingTarget = ann },
                                onDelete = { confirmingDelete = ann },
                                onAskVaultAI = onAskVaultAI?.let { cb ->
                                    {
                                        val prompt = NativeAnnotationsAskAIFormatter.formatQuotedPrompt(
                                            noteTitle = document.title,
                                            notePath = document.path,
                                            annotation = ann,
                                        )
                                        onDismiss()
                                        cb(prompt)
                                    }
                                },
                            )
                        }
                    }
                }
            }
        }
    }

    if (showingCreateDialog) {
        NativeAnnotationEditorDialog(
            title = "Add Highlight / Remark",
            initialDraft = NativeAnnotationDraft(),
            noteMarkdown = document.content,
            isEditing = false,
            onConfirm = { draft ->
                showingCreateDialog = false
                onCreate(draft)
            },
            onDismiss = { showingCreateDialog = false },
        )
    }

    editingTarget?.let { target ->
        NativeAnnotationEditorDialog(
            title = "Edit ${target.kind.displayName}",
            initialDraft = NativeAnnotationDraft.fromExisting(target),
            noteMarkdown = document.content,
            isEditing = true,
            onConfirm = { draft ->
                editingTarget = null
                onUpdate(target.id, draft)
            },
            onDismiss = { editingTarget = null },
        )
    }

    confirmingDelete?.let { target ->
        AlertDialog(
            onDismissRequest = { confirmingDelete = null },
            title = { Text("Delete annotation?") },
            text = { Text("Remove this ${target.kind.displayName.lowercase()} from ${NativeNotesPathPolicy.baseName(document.path)}?") },
            confirmButton = {
                TextButton(
                    onClick = {
                        confirmingDelete = null
                        onDelete(target.id)
                    },
                ) {
                    Text("Delete", color = LocalPocketColors.current.Danger, fontWeight = FontWeight.SemiBold)
                }
            },
            dismissButton = {
                TextButton(onClick = { confirmingDelete = null }) {
                    Text("Cancel")
                }
            },
        )
    }
}

@Composable
internal fun AnnotationItemCard(
    annotation: NativeNoteAnnotation,
    canMutate: Boolean,
    onEdit: () -> Unit,
    onDelete: () -> Unit,
    onAskVaultAI: (() -> Unit)?,
    modifier: Modifier = Modifier,
) {
    val accent = annotationAccentColor(annotation.color)
    val bg = annotationHighlightBackground(annotation.color, LocalPocketColors.current.isDark).copy(alpha = 0.45f)
    Surface(
        shape = RoundedCornerShape(10.dp),
        color = LocalPocketColors.current.Background,
        border = BorderStroke(1.dp, accent.copy(alpha = 0.38f)),
        modifier = modifier
            .fillMaxWidth()
            .testTag("annotations.item.${annotation.id}"),
    ) {
        Column(
            modifier = Modifier.padding(10.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Box(modifier = Modifier.size(10.dp).clip(CircleShape).background(accent))
                Text(
                    text = annotation.title?.takeIf { it.isNotBlank() } ?: annotation.kind.displayName,
                    style = MaterialTheme.typography.labelMedium,
                    fontWeight = FontWeight.SemiBold,
                    color = accent,
                    modifier = Modifier.weight(1f),
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                if (annotation.isEditableNatively && canMutate) {
                    IconButton(onClick = onEdit, modifier = Modifier.size(28.dp)) {
                        Icon(Icons.Rounded.Edit, contentDescription = "Edit annotation", tint = LocalPocketColors.current.TextDim, modifier = Modifier.size(16.dp))
                    }
                    IconButton(onClick = onDelete, modifier = Modifier.size(28.dp)) {
                        Icon(Icons.Rounded.DeleteOutline, contentDescription = "Delete annotation", tint = LocalPocketColors.current.Danger, modifier = Modifier.size(16.dp))
                    }
                }
            }
            if (annotation.quote.exact.isNotBlank()) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(6.dp))
                        .background(bg)
                        .padding(horizontal = 8.dp, vertical = 5.dp),
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Icon(Icons.Rounded.FormatQuote, contentDescription = null, tint = accent, modifier = Modifier.size(14.dp))
                    Text(
                        text = annotation.quote.exact,
                        style = MaterialTheme.typography.bodySmall.copy(fontStyle = FontStyle.Italic),
                        color = LocalPocketColors.current.Text,
                        maxLines = 4,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
            if (annotation.body.isNotBlank()) {
                Text(
                    text = annotation.body,
                    style = MaterialTheme.typography.bodySmall,
                    color = LocalPocketColors.current.Text,
                )
            }
            if (onAskVaultAI != null && annotation.quote.exact.isNotBlank()) {
                Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                    TextButton(
                        onClick = onAskVaultAI,
                        contentPadding = PaddingValues(horizontal = 8.dp, vertical = 2.dp),
                        modifier = Modifier.height(28.dp).testTag("annotations.askAi.${annotation.id}"),
                    ) {
                        Icon(Icons.Rounded.AutoAwesome, contentDescription = null, tint = LocalPocketColors.current.Accent, modifier = Modifier.size(14.dp))
                        Spacer(Modifier.width(4.dp))
                        Text("Ask Vault AI", style = MaterialTheme.typography.labelSmall, color = LocalPocketColors.current.Accent, fontWeight = FontWeight.SemiBold)
                    }
                }
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun NativeAnnotationEditorDialog(
    title: String,
    initialDraft: NativeAnnotationDraft,
    noteMarkdown: String,
    isEditing: Boolean,
    onConfirm: (NativeAnnotationDraft) -> Unit,
    onDismiss: () -> Unit,
) {
    var kind by remember { mutableStateOf(initialDraft.kind.takeIf { it != NativeNoteAnnotationKind.INK } ?: NativeNoteAnnotationKind.HIGHLIGHT) }
    var color by remember { mutableStateOf(initialDraft.color) }
    var calloutStyle by remember { mutableStateOf(initialDraft.calloutStyle ?: NativeNoteAnnotationCalloutStyle.NOTE) }
    var displayMode by remember { mutableStateOf(initialDraft.displayMode) }
    var headingTitle by remember { mutableStateOf(initialDraft.title) }
    var quote by remember { mutableStateOf(initialDraft.quoteExact) }
    var body by remember { mutableStateOf(initialDraft.body) }

    val draft = remember(kind, color, calloutStyle, displayMode, headingTitle, quote, body, noteMarkdown, isEditing) {
        val ctx = if (!isEditing) NativeAnnotationsAskAIFormatter.anchorContext(quote, noteMarkdown) else null
        NativeAnnotationDraft(
            kind = kind,
            color = color,
            calloutStyle = if (kind == NativeNoteAnnotationKind.CALLOUT) calloutStyle else null,
            displayMode = if (kind == NativeNoteAnnotationKind.CALLOUT) displayMode else NativeNoteAnnotationDisplayMode.POPOVER,
            title = headingTitle,
            body = body,
            quoteExact = quote,
            quotePrefix = ctx?.prefix ?: initialDraft.quotePrefix,
            quoteSuffix = ctx?.suffix ?: initialDraft.quoteSuffix,
            startOffset = ctx?.startOffset ?: initialDraft.startOffset,
            endOffset = ctx?.endOffset ?: initialDraft.endOffset,
            headingAnchor = initialDraft.headingAnchor,
        )
    }

    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(title) },
        text = {
            Column(
                modifier = Modifier.verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    listOf(
                        NativeNoteAnnotationKind.HIGHLIGHT,
                        NativeNoteAnnotationKind.REMARK,
                        NativeNoteAnnotationKind.CALLOUT,
                    ).forEach { k ->
                        FilterChip(
                            selected = kind == k,
                            onClick = { kind = k },
                            label = { Text(k.displayName, style = MaterialTheme.typography.labelSmall) },
                            modifier = Modifier.testTag("annotations.kind.${k.wireValue}"),
                        )
                    }
                }

                Row(horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically) {
                    NativeNoteAnnotationColor.entries.forEach { c ->
                        val selected = color == c
                        Box(
                            modifier = Modifier
                                .size(28.dp)
                                .clip(CircleShape)
                                .background(annotationHighlightBackground(c, LocalPocketColors.current.isDark))
                                .border(
                                    width = if (selected) 2.5.dp else 1.dp,
                                    color = if (selected) annotationAccentColor(c) else LocalPocketColors.current.BorderStrong,
                                    shape = CircleShape,
                                )
                                .clickable { color = c }
                                .testTag("annotations.color.${c.wireValue}"),
                            contentAlignment = Alignment.Center,
                        ) {
                            if (selected) {
                                Icon(Icons.Rounded.Check, contentDescription = c.displayName, tint = annotationAccentColor(c), modifier = Modifier.size(16.dp))
                            }
                        }
                    }
                }

                if (kind == NativeNoteAnnotationKind.CALLOUT) {
                    FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        NativeNoteAnnotationCalloutStyle.entries.forEach { st ->
                            FilterChip(
                                selected = calloutStyle == st,
                                onClick = { calloutStyle = st },
                                label = { Text(st.displayName, style = MaterialTheme.typography.labelSmall) },
                            )
                        }
                    }
                    Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        NativeNoteAnnotationDisplayMode.entries.forEach { dm ->
                            FilterChip(
                                selected = displayMode == dm,
                                onClick = { displayMode = dm },
                                label = { Text(dm.displayName, style = MaterialTheme.typography.labelSmall) },
                            )
                        }
                    }
                }

                OutlinedTextField(
                    value = quote,
                    onValueChange = { if (!isEditing) quote = it },
                    enabled = !isEditing,
                    label = { Text("Quoted anchor text") },
                    placeholder = { Text("Exact phrase from the note…") },
                    minLines = 2,
                    maxLines = 4,
                    textStyle = MaterialTheme.typography.bodySmall,
                    colors = OutlinedTextFieldDefaults.colors(
                        focusedBorderColor = LocalPocketColors.current.Accent,
                        unfocusedBorderColor = LocalPocketColors.current.Border,
                    ),
                    modifier = Modifier.fillMaxWidth().testTag("annotations.quoteField"),
                )

                if (kind != NativeNoteAnnotationKind.HIGHLIGHT) {
                    OutlinedTextField(
                        value = headingTitle,
                        onValueChange = { headingTitle = it },
                        label = { Text("Title (optional)") },
                        singleLine = true,
                        textStyle = MaterialTheme.typography.bodySmall,
                        modifier = Modifier.fillMaxWidth(),
                    )
                    OutlinedTextField(
                        value = body,
                        onValueChange = { body = it },
                        label = { Text("Remark / Note") },
                        minLines = 2,
                        maxLines = 5,
                        textStyle = MaterialTheme.typography.bodySmall,
                        modifier = Modifier.fillMaxWidth().testTag("annotations.bodyField"),
                    )
                }

                draft.validationError?.let { err ->
                    Text(err, style = MaterialTheme.typography.labelSmall, color = LocalPocketColors.current.TextDim)
                }
            }
        },
        confirmButton = {
            TextButton(
                onClick = { onConfirm(draft) },
                enabled = draft.validationError == null,
                modifier = Modifier.testTag("annotations.saveButton"),
            ) {
                Text("Save", color = LocalPocketColors.current.Accent, fontWeight = FontWeight.SemiBold)
            }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) {
                Text("Cancel")
            }
        },
    )
}
