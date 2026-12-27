package com.shifamily.pocketagent.offline

import androidx.activity.compose.BackHandler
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
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
import androidx.compose.material.icons.rounded.AutoAwesome
import androidx.compose.material.icons.rounded.Book
import androidx.compose.material.icons.rounded.CheckBox
import androidx.compose.material.icons.rounded.CheckBoxOutlineBlank
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.EditNote
import androidx.compose.material.icons.rounded.Info
import androidx.compose.material.icons.rounded.Map
import androidx.compose.material.icons.rounded.School
import androidx.compose.material.icons.rounded.Search
import androidx.compose.material.icons.rounded.Style
import androidx.compose.material.icons.rounded.Sync
import androidx.compose.material.icons.rounded.WarningAmber
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.VerticalDivider
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.shifamily.pocketagent.capture.CaptureQueueCoordinator
import com.shifamily.pocketagent.core.AttentionInboxRequestBuilder
import com.shifamily.pocketagent.core.CaptureDestination
import com.shifamily.pocketagent.core.CaptureDraft
import com.shifamily.pocketagent.core.EnqueueCaptureResult
import com.shifamily.pocketagent.core.NativeHapticStyle
import com.shifamily.pocketagent.core.OfflineCachedNote
import com.shifamily.pocketagent.core.OfflineMarkdownBlock
import com.shifamily.pocketagent.core.OfflineMarkdownParser
import com.shifamily.pocketagent.core.OfflineStudySyncStatus
import com.shifamily.pocketagent.core.OnDeviceSummaryConfig
import com.shifamily.pocketagent.core.QueuedMasteryUpdate
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.ui.theme.PocketColors
import kotlinx.coroutines.launch
import java.time.LocalDate
import java.time.format.DateTimeFormatter

private enum class OfflineReaderFilterTab(val label: String) {
    ALL("All Notes"),
    LESSONS("Study Lessons"),
}

/**
 * Native Compose Material 3 Offline Notes & Knowledge Studio Reader (`PA-379`).
 *
 * - Reads strictly from the opt-in Tink AEAD-encrypted [OfflineNotesCoordinator] cache.
 * - Adapts automatically between a two-pane list + reader on tablets/unfolded foldables
 *   (`>= 600dp`) and single-pane list ↔ reader on phones/closed foldables.
 * - Supports Knowledge Studio mastery (`0..4`) & next-review updates queued via WorkManager
 *   (`PATCH [/h/<hostId>]/api/notes/vaults/:id/learning/mastery`), explicit user confirmation
 *   on `409 version_conflict`, interactive Markdown checklists, and offline quick note appends
 *   queued via [CaptureQueueCoordinator] (`OfflineCaptureQueueStore`).
 * - Immediately dismissed and renders zero note text whenever [isLocked] is `true`.
 */
@Composable
fun OfflineReaderScreen(
    offlineNotesCoordinator: OfflineNotesCoordinator,
    captureQueueCoordinator: CaptureQueueCoordinator,
    profile: ServerProfile?,
    isLocked: Boolean,
    showSummarizeAction: Boolean = false,
    onSummarizeNote: ((text: String, sourceTitle: String) -> Unit)? = null,
    onOpenInWebView: ((hashRoute: String) -> Unit)? = null,
    onStartFlashcardStudy: ((vaultId: String?, vaultName: String, hostId: String?, focusPath: String?) -> Unit)? = null,
    onHaptic: (NativeHapticStyle) -> Unit = {},
    onDismiss: () -> Unit,
) {
    if (isLocked) {
        LaunchedEffect(Unit) { onDismiss() }
        return
    }

    val coroutineScope = rememberCoroutineScope()
    val offlineState by offlineNotesCoordinator.uiState.collectAsState()
    val captureCounts by captureQueueCoordinator.queueCounts.collectAsState()

    var filterTab by remember { mutableStateOf(OfflineReaderFilterTab.ALL) }
    var searchQuery by remember { mutableStateOf("") }
    var selectedNoteId by remember { mutableStateOf<String?>(null) }
    var showingDetailOnCompact by remember { mutableStateOf(false) }
    var quickNoteDraft by remember { mutableStateOf("") }
    var quickNoteStatus by remember { mutableStateOf<String?>(null) }
    val checklistToggles = remember { mutableStateMapOf<String, Set<Int>>() }

    LaunchedEffect(profile?.id, isLocked) {
        offlineNotesCoordinator.refreshForProfile(profile, isLocked = isLocked)
        captureQueueCoordinator.refreshCounts()
    }

    val filteredNotes = remember(offlineState.cachedNotes, filterTab, searchQuery) {
        val base = if (filterTab == OfflineReaderFilterTab.LESSONS) {
            offlineState.cachedNotes.filter { it.isStudyLesson }
        } else {
            offlineState.cachedNotes
        }
        val q = searchQuery.trim()
        if (q.isEmpty()) {
            base
        } else {
            base.filter { note ->
                note.title.contains(q, ignoreCase = true) ||
                    note.path.contains(q, ignoreCase = true) ||
                    (note.trackTitle?.contains(q, ignoreCase = true) == true) ||
                    (note.vaultName?.contains(q, ignoreCase = true) == true)
            }
        }
    }

    val selectedNote = remember(selectedNoteId, offlineState.cachedNotes, filteredNotes) {
        selectedNoteId?.let { id -> offlineState.cachedNotes.firstOrNull { it.id == id } }
            ?: filteredNotes.firstOrNull()
    }

    LaunchedEffect(selectedNote?.id) {
        quickNoteStatus = null
    }

    Surface(
        modifier = Modifier
            .fillMaxSize()
            .background(PocketColors.Elevated)
            .statusBarsPadding()
            .navigationBarsPadding()
            .imePadding()
            .testTag("offlineReader.container"),
        color = PocketColors.Elevated,
    ) {
        BoxWithConstraints(modifier = Modifier.fillMaxSize()) {
            val isTwoPane = maxWidth >= 600.dp

            BackHandler {
                if (!isTwoPane && showingDetailOnCompact) {
                    showingDetailOnCompact = false
                } else {
                    onDismiss()
                }
            }

            Column(modifier = Modifier.fillMaxSize()) {
                // Top bar
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(52.dp)
                        .background(PocketColors.Background)
                        .padding(horizontal = 8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                        modifier = Modifier.weight(1f),
                    ) {
                        if (!isTwoPane && showingDetailOnCompact) {
                            IconButton(
                                onClick = { showingDetailOnCompact = false },
                                modifier = Modifier.testTag("offlineReader.backToListButton"),
                            ) {
                                Icon(
                                    imageVector = Icons.AutoMirrored.Rounded.ArrowBack,
                                    contentDescription = "Back to list",
                                    tint = PocketColors.Text,
                                )
                            }
                        } else {
                            IconButton(
                                onClick = onDismiss,
                                modifier = Modifier.testTag("offlineReader.closeIconButton"),
                            ) {
                                Icon(
                                    imageVector = Icons.Rounded.Close,
                                    contentDescription = "Close",
                                    tint = PocketColors.Text,
                                )
                            }
                        }
                        Text(
                            text = if (!isTwoPane && showingDetailOnCompact && selectedNote != null) {
                                selectedNote.title
                            } else {
                                "Offline Reader"
                            },
                            style = MaterialTheme.typography.titleMedium,
                            fontWeight = FontWeight.SemiBold,
                            color = PocketColors.Text,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        if (onStartFlashcardStudy != null && offlineState.cachedNotes.isNotEmpty()) {
                            IconButton(
                                onClick = {
                                    onHaptic(NativeHapticStyle.LIGHT)
                                    val active = selectedNote
                                    onStartFlashcardStudy(
                                        active?.vaultId,
                                        active?.vaultName ?: "Offline Study",
                                        active?.hostId,
                                        active?.path,
                                    )
                                },
                                modifier = Modifier.testTag("offlineReader.studyFlashcardsButton"),
                            ) {
                                Icon(
                                    imageVector = Icons.Rounded.Style,
                                    contentDescription = "Flashcard Study Mode",
                                    tint = PocketColors.Accent,
                                )
                            }
                        }
                        TextButton(
                            onClick = onDismiss,
                            modifier = Modifier.testTag("offlineReader.doneButton"),
                        ) {
                            Text("Done", fontWeight = FontWeight.SemiBold, color = PocketColors.Accent)
                        }
                    }
                }
                HorizontalDivider(color = PocketColors.Border)

                if (isTwoPane) {
                    Row(modifier = Modifier.weight(1f).fillMaxWidth()) {
                        SidebarListPane(
                            offlineState = offlineState,
                            pendingCaptureCount = captureCounts.activePending,
                            filterTab = filterTab,
                            searchQuery = searchQuery,
                            filteredNotes = filteredNotes,
                            selectedNoteId = selectedNote?.id,
                            onFilterChange = { filterTab = it },
                            onSearchChange = { searchQuery = it },
                            onSelectNote = { note ->
                                selectedNoteId = note.id
                                offlineNotesCoordinator.markNoteRead(note, profile, isLocked = isLocked)
                            },
                            onSyncNow = {
                                if (profile != null) {
                                    coroutineScope.launch {
                                        offlineNotesCoordinator.flushActiveProfileNow(profile, isLocked = isLocked)
                                        captureQueueCoordinator.flushProfileNow(profile)
                                    }
                                }
                            },
                            modifier = Modifier
                                .width(320.dp)
                                .fillMaxHeight(),
                        )
                        VerticalDivider(color = PocketColors.Border)
                        Box(modifier = Modifier.weight(1f).fillMaxHeight()) {
                            if (selectedNote != null && profile != null) {
                                NoteDetailPane(
                                    note = selectedNote,
                                    profile = profile,
                                    pendingUpdate = pendingUpdateFor(offlineState.pendingStudyUpdates, selectedNote),
                                    checkedLines = checklistToggles[selectedNote.id].orEmpty(),
                                    quickNoteDraft = quickNoteDraft,
                                    quickNoteStatus = quickNoteStatus,
                                    showSummarizeAction = showSummarizeAction && !isLocked,
                                    onSummarizeNote = onSummarizeNote?.let { cb ->
                                        {
                                            onHaptic(NativeHapticStyle.LIGHT)
                                            cb(selectedNote.markdown, selectedNote.title)
                                        }
                                    },
                                    onOpenInWebView = onOpenInWebView?.let { cb ->
                                        {
                                            onHaptic(NativeHapticStyle.LIGHT)
                                            cb(
                                                AttentionInboxRequestBuilder.buildNoteHashRoute(
                                                    vaultId = selectedNote.vaultId,
                                                    notePath = selectedNote.path,
                                                    hostId = selectedNote.hostId,
                                                ),
                                            )
                                            onDismiss()
                                        }
                                    },
                                    onStartFlashcardStudy = onStartFlashcardStudy?.let { cb ->
                                        {
                                            onHaptic(NativeHapticStyle.LIGHT)
                                            cb(
                                                selectedNote.vaultId,
                                                selectedNote.vaultName ?: "Knowledge Studio",
                                                selectedNote.hostId,
                                                selectedNote.path,
                                            )
                                        }
                                    },
                                    onToggleChecklistLine = { blockIdx ->
                                        onHaptic(NativeHapticStyle.SELECTION)
                                        val current = checklistToggles[selectedNote.id].orEmpty()
                                        checklistToggles[selectedNote.id] =
                                            if (blockIdx in current) current - blockIdx else current + blockIdx
                                    },
                                    onSelectMastery = { level, nextReview ->
                                        onHaptic(NativeHapticStyle.SELECTION)
                                        offlineNotesCoordinator.queueMasteryUpdate(
                                            note = selectedNote,
                                            profile = profile,
                                            mastery = level,
                                            lastReviewed = todayIsoDate(),
                                            nextReview = nextReview,
                                            isLocked = isLocked,
                                        )
                                    },
                                    onApplyMineConflict = { updateId ->
                                        onHaptic(NativeHapticStyle.LIGHT)
                                        offlineNotesCoordinator.resolveConflictApplyMine(
                                            id = updateId,
                                            profile = profile,
                                            isLocked = isLocked,
                                        )
                                    },
                                    onDiscardConflict = { updateId ->
                                        onHaptic(NativeHapticStyle.LIGHT)
                                        offlineNotesCoordinator.discardStudyUpdate(updateId, profile)
                                    },
                                    onQuickNoteDraftChange = { quickNoteDraft = it },
                                    onQueueQuickNote = {
                                        val trimmed = quickNoteDraft.trim()
                                        if (trimmed.isNotEmpty()) {
                                            coroutineScope.launch {
                                                val draft = CaptureDraft(
                                                    profileId = profile.id,
                                                    hostId = selectedNote.hostId,
                                                    vaultId = selectedNote.vaultId,
                                                    destination = CaptureDestination.DAILY_NOTE,
                                                    text = "**[${selectedNote.title}]** $trimmed",
                                                    originSerialized = profile.origin?.serialized,
                                                    serverLabel = profile.name,
                                                )
                                                when (val res = captureQueueCoordinator.enqueueAndSchedule(draft)) {
                                                    is EnqueueCaptureResult.Enqueued,
                                                    is EnqueueCaptureResult.Deduplicated,
                                                    -> {
                                                        onHaptic(NativeHapticStyle.SUCCESS)
                                                        quickNoteDraft = ""
                                                        quickNoteStatus = "Queued — will sync on reconnect."
                                                    }

                                                    is EnqueueCaptureResult.Rejected -> {
                                                        quickNoteStatus = res.reason.userMessage
                                                    }
                                                }
                                            }
                                        }
                                    },
                                )
                            } else {
                                EmptyReaderDetailPane()
                            }
                        }
                    }
                } else {
                    if (showingDetailOnCompact && selectedNote != null && profile != null) {
                        NoteDetailPane(
                            note = selectedNote,
                            profile = profile,
                            pendingUpdate = pendingUpdateFor(offlineState.pendingStudyUpdates, selectedNote),
                            checkedLines = checklistToggles[selectedNote.id].orEmpty(),
                            quickNoteDraft = quickNoteDraft,
                            quickNoteStatus = quickNoteStatus,
                            showSummarizeAction = showSummarizeAction && !isLocked,
                            onSummarizeNote = onSummarizeNote?.let { cb ->
                                {
                                    onHaptic(NativeHapticStyle.LIGHT)
                                    cb(selectedNote.markdown, selectedNote.title)
                                }
                            },
                            onOpenInWebView = onOpenInWebView?.let { cb ->
                                {
                                    onHaptic(NativeHapticStyle.LIGHT)
                                    cb(
                                        AttentionInboxRequestBuilder.buildNoteHashRoute(
                                            vaultId = selectedNote.vaultId,
                                            notePath = selectedNote.path,
                                            hostId = selectedNote.hostId,
                                        ),
                                    )
                                    onDismiss()
                                }
                            },
                            onStartFlashcardStudy = onStartFlashcardStudy?.let { cb ->
                                {
                                    onHaptic(NativeHapticStyle.LIGHT)
                                    cb(
                                        selectedNote.vaultId,
                                        selectedNote.vaultName ?: "Knowledge Studio",
                                        selectedNote.hostId,
                                        selectedNote.path,
                                    )
                                }
                            },
                            onToggleChecklistLine = { blockIdx ->
                                onHaptic(NativeHapticStyle.SELECTION)
                                val current = checklistToggles[selectedNote.id].orEmpty()
                                checklistToggles[selectedNote.id] =
                                    if (blockIdx in current) current - blockIdx else current + blockIdx
                            },
                            onSelectMastery = { level, nextReview ->
                                onHaptic(NativeHapticStyle.SELECTION)
                                offlineNotesCoordinator.queueMasteryUpdate(
                                    note = selectedNote,
                                    profile = profile,
                                    mastery = level,
                                    lastReviewed = todayIsoDate(),
                                    nextReview = nextReview,
                                    isLocked = isLocked,
                                )
                            },
                            onApplyMineConflict = { updateId ->
                                onHaptic(NativeHapticStyle.LIGHT)
                                offlineNotesCoordinator.resolveConflictApplyMine(
                                    id = updateId,
                                    profile = profile,
                                    isLocked = isLocked,
                                )
                            },
                            onDiscardConflict = { updateId ->
                                onHaptic(NativeHapticStyle.LIGHT)
                                offlineNotesCoordinator.discardStudyUpdate(updateId, profile)
                            },
                            onQuickNoteDraftChange = { quickNoteDraft = it },
                            onQueueQuickNote = {
                                val trimmed = quickNoteDraft.trim()
                                if (trimmed.isNotEmpty()) {
                                    coroutineScope.launch {
                                        val draft = CaptureDraft(
                                            profileId = profile.id,
                                            hostId = selectedNote.hostId,
                                            vaultId = selectedNote.vaultId,
                                            destination = CaptureDestination.DAILY_NOTE,
                                            text = "**[${selectedNote.title}]** $trimmed",
                                            originSerialized = profile.origin?.serialized,
                                            serverLabel = profile.name,
                                        )
                                        when (val res = captureQueueCoordinator.enqueueAndSchedule(draft)) {
                                            is EnqueueCaptureResult.Enqueued,
                                            is EnqueueCaptureResult.Deduplicated,
                                            -> {
                                                onHaptic(NativeHapticStyle.SUCCESS)
                                                quickNoteDraft = ""
                                                quickNoteStatus = "Queued — will sync on reconnect."
                                            }

                                            is EnqueueCaptureResult.Rejected -> {
                                                quickNoteStatus = res.reason.userMessage
                                            }
                                        }
                                    }
                                }
                            },
                            modifier = Modifier.weight(1f).fillMaxWidth(),
                        )
                    } else {
                        SidebarListPane(
                            offlineState = offlineState,
                            pendingCaptureCount = captureCounts.activePending,
                            filterTab = filterTab,
                            searchQuery = searchQuery,
                            filteredNotes = filteredNotes,
                            selectedNoteId = selectedNote?.id,
                            onFilterChange = { filterTab = it },
                            onSearchChange = { searchQuery = it },
                            onSelectNote = { note ->
                                selectedNoteId = note.id
                                showingDetailOnCompact = true
                                offlineNotesCoordinator.markNoteRead(note, profile, isLocked = isLocked)
                            },
                            onSyncNow = {
                                if (profile != null) {
                                    coroutineScope.launch {
                                        offlineNotesCoordinator.flushActiveProfileNow(profile, isLocked = isLocked)
                                        captureQueueCoordinator.flushProfileNow(profile)
                                    }
                                }
                            },
                            modifier = Modifier.weight(1f).fillMaxWidth(),
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun SidebarListPane(
    offlineState: OfflineNotesUiState,
    pendingCaptureCount: Int,
    filterTab: OfflineReaderFilterTab,
    searchQuery: String,
    filteredNotes: List<OfflineCachedNote>,
    selectedNoteId: String?,
    onFilterChange: (OfflineReaderFilterTab) -> Unit,
    onSearchChange: (String) -> Unit,
    onSelectNote: (OfflineCachedNote) -> Unit,
    onSyncNow: () -> Unit,
    modifier: Modifier = Modifier,
) {
    Column(
        modifier = modifier.background(PocketColors.Elevated),
    ) {
        // Filter chips + search box
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 12.dp, vertical = 8.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            for (tab in OfflineReaderFilterTab.entries) {
                FilterChip(
                    selected = filterTab == tab,
                    onClick = { onFilterChange(tab) },
                    label = { Text(tab.label, style = MaterialTheme.typography.labelMedium) },
                    modifier = Modifier.testTag("offlineReader.filter.${tab.name.lowercase()}"),
                )
            }
        }

        OutlinedTextField(
            value = searchQuery,
            onValueChange = onSearchChange,
            placeholder = { Text("Filter cached notes", style = MaterialTheme.typography.bodySmall) },
            leadingIcon = {
                Icon(Icons.Rounded.Search, contentDescription = null, modifier = Modifier.size(18.dp))
            },
            singleLine = true,
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 12.dp)
                .padding(bottom = 8.dp)
                .testTag("offlineReader.searchField"),
        )

        if (offlineState.pendingMasteryCount > 0 || offlineState.conflictMasteryCount > 0 || pendingCaptureCount > 0) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(PocketColors.Background)
                    .padding(horizontal = 12.dp, vertical = 8.dp)
                    .testTag("offlineReader.syncBanner"),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Icon(
                    imageVector = if (offlineState.conflictMasteryCount > 0) {
                        Icons.Rounded.WarningAmber
                    } else {
                        Icons.Rounded.Sync
                    },
                    contentDescription = null,
                    tint = if (offlineState.conflictMasteryCount > 0) PocketColors.Warn else PocketColors.Accent,
                    modifier = Modifier.size(18.dp),
                )
                Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    Text(
                        text = if (offlineState.conflictMasteryCount > 0) {
                            "${offlineState.conflictMasteryCount} mastery conflict${if (offlineState.conflictMasteryCount == 1) "" else "s"} need review"
                        } else {
                            val total = offlineState.pendingMasteryCount + pendingCaptureCount
                            "$total offline update${if (total == 1) "" else "s"} queued"
                        },
                        style = MaterialTheme.typography.labelMedium,
                        fontWeight = FontWeight.SemiBold,
                        color = PocketColors.Text,
                    )
                    offlineState.lastStudySyncMessage?.let { msg ->
                        Text(
                            text = msg,
                            style = MaterialTheme.typography.labelSmall,
                            color = PocketColors.TextDim,
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
                if (offlineState.isFlushingStudySync) {
                    CircularProgressIndicator(modifier = Modifier.size(18.dp), strokeWidth = 2.dp)
                } else {
                    OutlinedButton(
                        onClick = onSyncNow,
                        contentPadding = PaddingValues(horizontal = 12.dp, vertical = 4.dp),
                        modifier = Modifier.testTag("offlineReader.syncNowButton"),
                    ) {
                        Text("Sync", style = MaterialTheme.typography.labelMedium, color = PocketColors.Accent)
                    }
                }
            }
            HorizontalDivider(color = PocketColors.Border)
        }

        if (filteredNotes.isEmpty()) {
            Column(
                modifier = Modifier
                    .fillMaxSize()
                    .padding(24.dp)
                    .testTag("offlineReader.emptyList"),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.Center,
            ) {
                Icon(
                    imageVector = if (filterTab == OfflineReaderFilterTab.LESSONS) Icons.Rounded.School else Icons.Rounded.Book,
                    contentDescription = null,
                    tint = PocketColors.TextDim,
                    modifier = Modifier.size(36.dp),
                )
                Spacer(modifier = Modifier.height(10.dp))
                Text(
                    text = if (filterTab == OfflineReaderFilterTab.LESSONS) "No cached lessons yet" else "No cached notes yet",
                    style = MaterialTheme.typography.titleSmall,
                    fontWeight = FontWeight.SemiBold,
                    color = PocketColors.Text,
                )
                Spacer(modifier = Modifier.height(6.dp))
                Text(
                    text = "Open Markdown notes or Knowledge Studio lessons while online with \"Cache Recent Notes Offline\" enabled to read and study them offline.",
                    style = MaterialTheme.typography.bodySmall,
                    color = PocketColors.TextDim,
                )
            }
        } else {
            LazyColumn(
                contentPadding = PaddingValues(horizontal = 10.dp, vertical = 8.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
                modifier = Modifier.fillMaxSize(),
            ) {
                items(filteredNotes, key = { it.id }) { note ->
                    val isSelected = note.id == selectedNoteId
                    val pending = pendingUpdateFor(offlineState.pendingStudyUpdates, note)
                    Surface(
                        shape = RoundedCornerShape(12.dp),
                        color = if (isSelected) PocketColors.Accent.copy(alpha = 0.10f) else PocketColors.Background,
                        border = BorderStroke(
                            1.dp,
                            if (isSelected) PocketColors.Accent.copy(alpha = 0.45f) else PocketColors.Border,
                        ),
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(12.dp))
                            .clickable { onSelectNote(note) }
                            .testTag("offlineReader.noteRow.${note.id}"),
                    ) {
                        Column(
                            modifier = Modifier.padding(12.dp),
                            verticalArrangement = Arrangement.spacedBy(4.dp),
                        ) {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                Text(
                                    text = note.title,
                                    style = MaterialTheme.typography.titleSmall,
                                    fontWeight = FontWeight.SemiBold,
                                    color = PocketColors.Text,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                    modifier = Modifier.weight(1f),
                                )
                                if (pending != null) {
                                    Surface(
                                        shape = CircleShape,
                                        color = if (pending.status == OfflineStudySyncStatus.CONFLICT) {
                                            PocketColors.Warn
                                        } else {
                                            PocketColors.Accent
                                        },
                                    ) {
                                        Text(
                                            text = if (pending.status == OfflineStudySyncStatus.CONFLICT) "Conflict" else "Queued",
                                            style = MaterialTheme.typography.labelSmall,
                                            color = Color.White,
                                            modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp),
                                        )
                                    }
                                }
                            }
                            Text(
                                text = buildString {
                                    if (!note.vaultName.isNullOrBlank()) {
                                        append(note.vaultName)
                                        append(" · ")
                                    }
                                    append(note.path)
                                },
                                style = MaterialTheme.typography.labelSmall,
                                fontFamily = FontFamily.Monospace,
                                color = PocketColors.TextDim,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                            val mastery = pending?.mastery ?: note.mastery
                            val nextReview = pending?.nextReview ?: note.nextReview
                            if (mastery != null) {
                                Row(
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                ) {
                                    Text(
                                        text = "L$mastery ${OfflineCachedNote.masteryDisplayName(mastery)}",
                                        style = MaterialTheme.typography.labelSmall,
                                        fontWeight = FontWeight.SemiBold,
                                        color = if (mastery >= 3) PocketColors.Ok else PocketColors.Accent,
                                    )
                                    if (!nextReview.isNullOrBlank()) {
                                        Text(
                                            text = "Review $nextReview",
                                            style = MaterialTheme.typography.labelSmall,
                                            color = PocketColors.TextDim,
                                        )
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun NoteDetailPane(
    note: OfflineCachedNote,
    profile: ServerProfile,
    pendingUpdate: QueuedMasteryUpdate?,
    checkedLines: Set<Int>,
    quickNoteDraft: String,
    quickNoteStatus: String?,
    showSummarizeAction: Boolean = false,
    onSummarizeNote: (() -> Unit)? = null,
    onOpenInWebView: (() -> Unit)? = null,
    onStartFlashcardStudy: (() -> Unit)? = null,
    onToggleChecklistLine: (Int) -> Unit,
    onSelectMastery: (level: Int, nextReview: String) -> Unit,
    onApplyMineConflict: (String) -> Unit,
    onDiscardConflict: (String) -> Unit,
    onQuickNoteDraftChange: (String) -> Unit,
    onQueueQuickNote: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val blocks = remember(note.id, note.markdown) { OfflineMarkdownParser.parse(note.markdown) }
    val displayedMastery = pendingUpdate?.mastery ?: note.mastery
    val displayedNextReview = pendingUpdate?.nextReview ?: note.nextReview
    val currentMastery = displayedMastery ?: 0

    Column(
        modifier = modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(16.dp)
            .testTag("offlineReader.detailPane"),
        verticalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        // Header metadata
        Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Text(
                text = note.title,
                style = MaterialTheme.typography.headlineSmall,
                fontWeight = FontWeight.Bold,
                color = PocketColors.Text,
            )
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                val vaultName = note.vaultName
                if (!vaultName.isNullOrBlank()) {
                    Text(
                        text = vaultName,
                        style = MaterialTheme.typography.labelMedium,
                        fontWeight = FontWeight.SemiBold,
                        color = PocketColors.Accent,
                    )
                }
                Text(
                    text = note.path,
                    style = MaterialTheme.typography.labelSmall,
                    fontFamily = FontFamily.Monospace,
                    color = PocketColors.TextDim,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            val trackLabel = note.trackTitle ?: note.track
            if (!trackLabel.isNullOrBlank()) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Icon(Icons.Rounded.Map, contentDescription = null, tint = PocketColors.TextDim, modifier = Modifier.size(14.dp))
                    Text(text = trackLabel, style = MaterialTheme.typography.labelSmall, color = PocketColors.TextDim)
                }
            }
            val canSummarize = showSummarizeAction &&
                onSummarizeNote != null &&
                note.markdown.trim().length >= OnDeviceSummaryConfig.MIN_INPUT_CHARS
            if (onOpenInWebView != null || onStartFlashcardStudy != null || canSummarize) {
                Spacer(modifier = Modifier.height(6.dp))
                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    if (onOpenInWebView != null) {
                        Button(
                            onClick = onOpenInWebView,
                            shape = RoundedCornerShape(10.dp),
                            colors = ButtonDefaults.buttonColors(containerColor = PocketColors.Accent),
                            contentPadding = PaddingValues(horizontal = 12.dp, vertical = 6.dp),
                            modifier = Modifier.testTag("offlineReader.openFullEditorButton"),
                        ) {
                            Icon(
                                imageVector = Icons.Rounded.EditNote,
                                contentDescription = null,
                                tint = Color.White,
                                modifier = Modifier.size(16.dp),
                            )
                            Spacer(modifier = Modifier.width(6.dp))
                            Text(
                                text = "Full Editor / Ink",
                                style = MaterialTheme.typography.labelMedium,
                                color = Color.White,
                                fontWeight = FontWeight.SemiBold,
                            )
                        }
                    }
                    if (onStartFlashcardStudy != null) {
                        OutlinedButton(
                            onClick = onStartFlashcardStudy,
                            shape = RoundedCornerShape(10.dp),
                            border = BorderStroke(1.dp, PocketColors.Accent.copy(alpha = 0.55f)),
                            contentPadding = PaddingValues(horizontal = 12.dp, vertical = 6.dp),
                            modifier = Modifier.testTag("offlineReader.detailStudyButton"),
                        ) {
                            Icon(
                                imageVector = Icons.Rounded.Style,
                                contentDescription = null,
                                tint = PocketColors.Accent,
                                modifier = Modifier.size(16.dp),
                            )
                            Spacer(modifier = Modifier.width(6.dp))
                            Text(
                                text = "Study Flashcards",
                                style = MaterialTheme.typography.labelMedium,
                                color = PocketColors.Accent,
                            )
                        }
                    }
                    if (canSummarize) {
                        OutlinedButton(
                            onClick = onSummarizeNote,
                            shape = RoundedCornerShape(10.dp),
                            border = BorderStroke(1.dp, PocketColors.Accent.copy(alpha = 0.55f)),
                            contentPadding = PaddingValues(horizontal = 12.dp, vertical = 6.dp),
                            modifier = Modifier.testTag("offlineReader.summarizeButton"),
                        ) {
                            Icon(
                                imageVector = Icons.Rounded.AutoAwesome,
                                contentDescription = null,
                                tint = PocketColors.Accent,
                                modifier = Modifier.size(16.dp),
                            )
                            Spacer(modifier = Modifier.width(6.dp))
                            Text(
                                text = "Summarize on Device",
                                style = MaterialTheme.typography.labelMedium,
                                color = PocketColors.Accent,
                            )
                        }
                    }
                }
            }
        }

        if (note.truncated) {
            Surface(
                shape = RoundedCornerShape(10.dp),
                color = PocketColors.Warn.copy(alpha = 0.10f),
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth().padding(10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Icon(Icons.Rounded.Info, contentDescription = null, tint = PocketColors.Warn, modifier = Modifier.size(18.dp))
                    Text(
                        text = "Long note truncated to fit offline cache limits. Reconnect to view the full file.",
                        style = MaterialTheme.typography.bodySmall,
                        color = PocketColors.Text,
                    )
                }
            }
        }

        // Knowledge Studio mastery & review card
        Surface(
            shape = RoundedCornerShape(14.dp),
            color = PocketColors.Background,
            border = BorderStroke(1.dp, PocketColors.Border),
            modifier = Modifier.fillMaxWidth(),
        ) {
            Column(
                modifier = Modifier.padding(14.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Icon(Icons.Rounded.School, contentDescription = null, tint = PocketColors.Accent, modifier = Modifier.size(18.dp))
                        Text(
                            text = "Study Mastery & Review",
                            style = MaterialTheme.typography.titleSmall,
                            fontWeight = FontWeight.SemiBold,
                            color = PocketColors.Text,
                        )
                    }
                    if (pendingUpdate != null) {
                        Surface(
                            shape = CircleShape,
                            color = if (pendingUpdate.status == OfflineStudySyncStatus.CONFLICT) {
                                PocketColors.Warn
                            } else {
                                PocketColors.Accent
                            },
                        ) {
                            Text(
                                text = if (pendingUpdate.status == OfflineStudySyncStatus.CONFLICT) {
                                    "Version Conflict"
                                } else {
                                    "Pending Sync"
                                },
                                style = MaterialTheme.typography.labelSmall,
                                color = Color.White,
                                modifier = Modifier.padding(horizontal = 8.dp, vertical = 3.dp),
                            )
                        }
                    }
                }

                if (pendingUpdate != null && pendingUpdate.status == OfflineStudySyncStatus.CONFLICT) {
                    Surface(
                        shape = RoundedCornerShape(10.dp),
                        color = PocketColors.Warn.copy(alpha = 0.12f),
                        modifier = Modifier.fillMaxWidth().testTag("offlineReader.conflictBanner"),
                    ) {
                        Column(
                            modifier = Modifier.padding(10.dp),
                            verticalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Text(
                                text = pendingUpdate.lastError
                                    ?: "This note changed on the server before your offline mastery update synced.",
                                style = MaterialTheme.typography.bodySmall,
                                color = PocketColors.Text,
                            )
                            Text(
                                text = "Pending local edit: L${pendingUpdate.mastery} ${OfflineCachedNote.masteryDisplayName(pendingUpdate.mastery)}" +
                                    (pendingUpdate.nextReview?.let { " · Review $it" } ?: ""),
                                style = MaterialTheme.typography.labelSmall,
                                fontWeight = FontWeight.SemiBold,
                                color = PocketColors.TextDim,
                            )
                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                Button(
                                    onClick = { onApplyMineConflict(pendingUpdate.id) },
                                    colors = ButtonDefaults.buttonColors(containerColor = PocketColors.Accent),
                                    contentPadding = PaddingValues(horizontal = 12.dp, vertical = 6.dp),
                                    modifier = Modifier.testTag("offlineReader.applyMineConflictButton"),
                                ) {
                                    Text("Apply Mine", style = MaterialTheme.typography.labelMedium)
                                }
                                OutlinedButton(
                                    onClick = { onDiscardConflict(pendingUpdate.id) },
                                    border = BorderStroke(1.dp, PocketColors.Danger),
                                    contentPadding = PaddingValues(horizontal = 12.dp, vertical = 6.dp),
                                    modifier = Modifier.testTag("offlineReader.discardConflictButton"),
                                ) {
                                    Text("Discard Mine", style = MaterialTheme.typography.labelMedium, color = PocketColors.Danger)
                                }
                            }
                        }
                    }
                }

                Row(
                    modifier = Modifier.horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    for (level in 0..4) {
                        val isSelected = displayedMastery == level
                        Surface(
                            shape = RoundedCornerShape(10.dp),
                            color = if (isSelected) PocketColors.Accent else PocketColors.Elevated,
                            modifier = Modifier
                                .clip(RoundedCornerShape(10.dp))
                                .clickable {
                                    val nextDate = displayedNextReview
                                        ?: addDaysIsoDate(suggestedReviewIntervalDays(level))
                                    onSelectMastery(level, nextDate)
                                }
                                .testTag("offlineReader.masteryButton.$level"),
                        ) {
                            Column(
                                modifier = Modifier.padding(horizontal = 10.dp, vertical = 7.dp),
                                horizontalAlignment = Alignment.CenterHorizontally,
                            ) {
                                Text(
                                    text = "$level",
                                    style = MaterialTheme.typography.labelMedium,
                                    fontWeight = FontWeight.Bold,
                                    color = if (isSelected) Color.White else PocketColors.Text,
                                )
                                Text(
                                    text = OfflineCachedNote.masteryDisplayName(level),
                                    style = MaterialTheme.typography.labelSmall,
                                    color = if (isSelected) Color.White else PocketColors.TextDim,
                                    maxLines = 1,
                                )
                            }
                        }
                    }
                }

                Row(
                    modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Text(
                        text = "Next review: ${displayedNextReview ?: "Not scheduled"}",
                        style = MaterialTheme.typography.labelSmall,
                        color = PocketColors.TextDim,
                    )
                    Spacer(modifier = Modifier.width(6.dp))
                    for (days in listOf(3, 7, 14, 30)) {
                        OutlinedButton(
                            onClick = { onSelectMastery(currentMastery, addDaysIsoDate(days)) },
                            contentPadding = PaddingValues(horizontal = 8.dp, vertical = 2.dp),
                            modifier = Modifier.height(28.dp).testTag("offlineReader.reviewDays.$days"),
                        ) {
                            Text("+${days}d", style = MaterialTheme.typography.labelSmall, color = PocketColors.Accent)
                        }
                    }
                }
            }
        }

        // Rendered Markdown body
        Surface(
            shape = RoundedCornerShape(14.dp),
            color = PocketColors.Background,
            border = BorderStroke(1.dp, PocketColors.Border),
            modifier = Modifier.fillMaxWidth().testTag("offlineReader.markdownCard"),
        ) {
            Column(
                modifier = Modifier.padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                blocks.forEachIndexed { idx, block ->
                    RenderMarkdownBlock(
                        block = block,
                        isToggled = idx in checkedLines,
                        onToggleChecklist = { onToggleChecklistLine(idx) },
                    )
                }
            }
        }

        // Offline quick study note append -> OfflineCaptureQueueStore
        Surface(
            shape = RoundedCornerShape(14.dp),
            color = PocketColors.Background,
            border = BorderStroke(1.dp, PocketColors.Border),
            modifier = Modifier.fillMaxWidth(),
        ) {
            Column(
                modifier = Modifier.padding(14.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Icon(Icons.Rounded.EditNote, contentDescription = null, tint = PocketColors.Accent, modifier = Modifier.size(18.dp))
                    Text(
                        text = "Append Quick Study Note (Offline Queue)",
                        style = MaterialTheme.typography.titleSmall,
                        fontWeight = FontWeight.SemiBold,
                        color = PocketColors.Text,
                    )
                }
                OutlinedTextField(
                    value = quickNoteDraft,
                    onValueChange = onQuickNoteDraftChange,
                    placeholder = { Text("Jot a takeaway for ${profile.name} Daily Note…") },
                    minLines = 2,
                    maxLines = 5,
                    modifier = Modifier
                        .fillMaxWidth()
                        .testTag("offlineReader.quickNoteEditor"),
                )
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Text(
                        text = quickNoteStatus.orEmpty(),
                        style = MaterialTheme.typography.labelSmall,
                        color = PocketColors.Ok,
                        modifier = Modifier.weight(1f),
                    )
                    Button(
                        onClick = onQueueQuickNote,
                        enabled = quickNoteDraft.isNotBlank(),
                        colors = ButtonDefaults.buttonColors(containerColor = PocketColors.Accent),
                        modifier = Modifier.testTag("offlineReader.queueNoteButton"),
                    ) {
                        Text("Queue to Daily Note")
                    }
                }
            }
        }
    }
}

@Composable
private fun RenderMarkdownBlock(
    block: OfflineMarkdownBlock,
    isToggled: Boolean,
    onToggleChecklist: () -> Unit,
) {
    when (block) {
        is OfflineMarkdownBlock.Heading -> {
            val style = when (block.level) {
                1 -> MaterialTheme.typography.titleLarge.copy(fontWeight = FontWeight.Bold)
                2 -> MaterialTheme.typography.titleMedium.copy(fontWeight = FontWeight.Bold)
                3 -> MaterialTheme.typography.titleSmall.copy(fontWeight = FontWeight.SemiBold)
                else -> MaterialTheme.typography.bodyLarge.copy(fontWeight = FontWeight.SemiBold)
            }
            Text(
                text = formatInlineMarkdown(block.text),
                style = style,
                color = PocketColors.Text,
                modifier = Modifier.padding(top = if (block.level <= 2) 4.dp else 0.dp),
            )
        }

        is OfflineMarkdownBlock.Paragraph -> {
            Text(
                text = formatInlineMarkdown(block.text),
                style = MaterialTheme.typography.bodyMedium,
                color = PocketColors.Text,
            )
        }

        is OfflineMarkdownBlock.CodeBlock -> {
            Surface(
                shape = RoundedCornerShape(10.dp),
                color = PocketColors.Console,
                modifier = Modifier.fillMaxWidth(),
            ) {
                Column(
                    modifier = Modifier.padding(12.dp),
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    val codeLang = block.language
                    if (!codeLang.isNullOrBlank()) {
                        Text(
                            text = codeLang,
                            style = MaterialTheme.typography.labelSmall,
                            fontFamily = FontFamily.Monospace,
                            color = PocketColors.ConsoleText.copy(alpha = 0.65f),
                        )
                    }
                    Text(
                        text = block.code,
                        fontFamily = FontFamily.Monospace,
                        fontSize = 13.sp,
                        lineHeight = 18.sp,
                        color = PocketColors.ConsoleText,
                        modifier = Modifier.horizontalScroll(rememberScrollState()),
                    )
                }
            }
        }

        is OfflineMarkdownBlock.ChecklistItem -> {
            val checked = block.initiallyChecked != isToggled
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(8.dp))
                    .clickable(onClick = onToggleChecklist)
                    .padding(vertical = 2.dp),
                verticalAlignment = Alignment.Top,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Icon(
                    imageVector = if (checked) Icons.Rounded.CheckBox else Icons.Rounded.CheckBoxOutlineBlank,
                    contentDescription = if (checked) "Checked" else "Unchecked",
                    tint = if (checked) PocketColors.Ok else PocketColors.TextDim,
                    modifier = Modifier.size(20.dp).padding(top = 1.dp),
                )
                Text(
                    text = formatInlineMarkdown(block.text),
                    style = MaterialTheme.typography.bodyMedium.copy(
                        textDecoration = if (checked) TextDecoration.LineThrough else TextDecoration.None,
                    ),
                    color = if (checked) PocketColors.TextDim else PocketColors.Text,
                )
            }
        }

        is OfflineMarkdownBlock.BulletItem -> {
            Row(
                verticalAlignment = Alignment.Top,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Text("•", style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.Bold, color = PocketColors.Accent)
                Text(
                    text = formatInlineMarkdown(block.text),
                    style = MaterialTheme.typography.bodyMedium,
                    color = PocketColors.Text,
                )
            }
        }

        is OfflineMarkdownBlock.Blockquote -> {
            Row(
                verticalAlignment = Alignment.Top,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
                modifier = Modifier.padding(vertical = 2.dp),
            ) {
                Box(
                    modifier = Modifier
                        .width(3.dp)
                        .height(20.dp)
                        .background(PocketColors.Accent.copy(alpha = 0.6f), RoundedCornerShape(2.dp)),
                )
                Text(
                    text = formatInlineMarkdown(block.text),
                    style = MaterialTheme.typography.bodyMedium,
                    fontStyle = FontStyle.Italic,
                    color = PocketColors.TextDim,
                )
            }
        }

        OfflineMarkdownBlock.Divider -> {
            HorizontalDivider(color = PocketColors.Border, modifier = Modifier.padding(vertical = 4.dp))
        }
    }
}

@Composable
private fun EmptyReaderDetailPane() {
    Column(
        modifier = Modifier.fillMaxSize().padding(24.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.Center,
    ) {
        Icon(Icons.Rounded.Book, contentDescription = null, tint = PocketColors.TextDim, modifier = Modifier.size(40.dp))
        Spacer(modifier = Modifier.height(10.dp))
        Text(
            text = "Select a cached note to read offline",
            style = MaterialTheme.typography.titleSmall,
            color = PocketColors.Text,
        )
    }
}

private fun formatInlineMarkdown(raw: String): AnnotatedString = buildAnnotatedString {
    var i = 0
    while (i < raw.length) {
        when {
            raw.startsWith("**", i) -> {
                val end = raw.indexOf("**", i + 2)
                if (end > i + 2) {
                    pushStyle(SpanStyle(fontWeight = FontWeight.Bold))
                    append(raw.substring(i + 2, end))
                    pop()
                    i = end + 2
                } else {
                    append(raw[i])
                    i += 1
                }
            }

            raw[i] == '`' -> {
                val end = raw.indexOf('`', i + 1)
                if (end > i + 1) {
                    pushStyle(
                        SpanStyle(
                            fontFamily = FontFamily.Monospace,
                            background = PocketColors.Elevated,
                        ),
                    )
                    append(raw.substring(i + 1, end))
                    pop()
                    i = end + 1
                } else {
                    append(raw[i])
                    i += 1
                }
            }

            else -> {
                append(raw[i])
                i += 1
            }
        }
    }
}

private fun pendingUpdateFor(
    updates: List<QueuedMasteryUpdate>,
    note: OfflineCachedNote,
): QueuedMasteryUpdate? = updates.firstOrNull {
    it.vaultId == note.vaultId && it.path == note.path && it.hostId == note.hostId
}

private fun suggestedReviewIntervalDays(mastery: Int): Int = when (mastery) {
    0, 1 -> 1
    2 -> 3
    3 -> 7
    else -> 14
}

private fun todayIsoDate(): String = LocalDate.now().format(DateTimeFormatter.ISO_LOCAL_DATE)

private fun addDaysIsoDate(days: Int): String =
    LocalDate.now().plusDays(days.toLong()).format(DateTimeFormatter.ISO_LOCAL_DATE)
