package com.shifamily.pocketagent.ui.notes

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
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
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.Label
import androidx.compose.material.icons.automirrored.rounded.List
import androidx.compose.material.icons.rounded.AutoAwesome
import androidx.compose.material.icons.rounded.Check
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.CloudSync
import androidx.compose.material.icons.rounded.DownloadDone
import androidx.compose.material.icons.rounded.ErrorOutline
import androidx.compose.material.icons.rounded.Info
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material.icons.rounded.Restore
import androidx.compose.material.icons.rounded.Search
import androidx.compose.material.icons.rounded.SkipNext
import androidx.compose.material.icons.rounded.Style
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Surface
import androidx.compose.material3.SwipeToDismissBox
import androidx.compose.material3.SwipeToDismissBoxValue
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberSwipeToDismissBoxState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.shifamily.pocketagent.core.ImportTriageOpenRequest
import com.shifamily.pocketagent.core.NativeHapticStyle
import com.shifamily.pocketagent.core.NativeImportSwipeDirection
import com.shifamily.pocketagent.core.NativeImportSwipeOutcome
import com.shifamily.pocketagent.core.NativeImportTriageStore
import com.shifamily.pocketagent.core.NativeVaultImportItem
import com.shifamily.pocketagent.core.NativeVaultImportItemStatus
import com.shifamily.pocketagent.core.NativeVaultImportJobStatus
import com.shifamily.pocketagent.core.NativeVaultImportStatusFilter
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.ui.theme.PocketColors
import kotlinx.coroutines.launch

/**
 * Full-screen Material 3 Knowledge Studio Import Triage Queue (`PA-414`, mirroring iOS PA-402).
 *
 * Provides both a swipeable **Deck** view (swipe-right Approve, swipe-left Skip, plus explicit
 * Re-target / Restore controls) and a **List** view over `/api/notes/vaults/:id/imports*`,
 * alongside status filter chips, source sync, AI classification, and materialization job progress.
 */
@OptIn(ExperimentalMaterial3Api::class, ExperimentalLayoutApi::class)
@Composable
fun NativeImportTriageScreen(
    store: NativeImportTriageStore,
    request: ImportTriageOpenRequest,
    profile: ServerProfile,
    isLocked: Boolean,
    onHaptic: (NativeHapticStyle) -> Unit = {},
    onDismiss: () -> Unit,
    modifier: Modifier = Modifier,
) {
    if (isLocked) return

    val uiState by store.state.collectAsState()
    val scope = rememberCoroutineScope()
    var isDeckMode by remember { mutableStateOf(true) }
    var retargetingItem by remember { mutableStateOf<NativeVaultImportItem?>(null) }
    var showSyncMenu by remember { mutableStateOf(false) }

    BackHandler(enabled = true) { onDismiss() }

    LaunchedEffect(profile.id, request.vaultId, request.hostId, isLocked) {
        if (!isLocked) {
            store.load(
                profile = profile,
                vaultId = request.vaultId,
                vaultName = request.vaultName,
                hostId = request.hostId,
                pollScope = scope,
            )
        }
    }

    LaunchedEffect(isLocked) {
        if (isLocked) onDismiss()
    }

    Surface(
        color = PocketColors.Background,
        modifier = modifier
            .fillMaxSize()
            .statusBarsPadding()
            .navigationBarsPadding()
            .testTag("importTriage.screen"),
    ) {
        Column(modifier = Modifier.fillMaxSize()) {
            // ---- Top Bar ----
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .height(54.dp)
                    .background(PocketColors.Background)
                    .padding(horizontal = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                IconButton(onClick = onDismiss, modifier = Modifier.testTag("importTriage.closeButton")) {
                    Icon(Icons.Rounded.Close, contentDescription = "Close import triage", tint = PocketColors.Text)
                }
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        text = "Import Triage",
                        style = MaterialTheme.typography.titleMedium,
                        fontWeight = FontWeight.Bold,
                        color = PocketColors.Text,
                        maxLines = 1,
                    )
                    Text(
                        text = request.vaultName,
                        style = MaterialTheme.typography.labelSmall,
                        color = PocketColors.TextDim,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                IconButton(
                    onClick = {
                        onHaptic(NativeHapticStyle.SELECTION)
                        isDeckMode = !isDeckMode
                    },
                    modifier = Modifier.testTag("importTriage.toggleModeButton"),
                ) {
                    Icon(
                        imageVector = if (isDeckMode) Icons.AutoMirrored.Rounded.List else Icons.Rounded.Style,
                        contentDescription = if (isDeckMode) "Switch to list view" else "Switch to deck view",
                        tint = PocketColors.Accent,
                    )
                }
                IconButton(
                    onClick = {
                        onHaptic(NativeHapticStyle.LIGHT)
                        scope.launch { store.refresh(profile, pollScope = scope) }
                    },
                    enabled = !uiState.isLoading,
                ) {
                    Icon(Icons.Rounded.Refresh, contentDescription = "Refresh imports", tint = PocketColors.TextDim)
                }
            }
            HorizontalDivider(color = PocketColors.Border)

            // ---- Action Strip: Sync / AI Classify / Materialize ----
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(PocketColors.Elevated)
                    .horizontalScroll(rememberScrollState())
                    .padding(horizontal = 12.dp, vertical = 8.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                if (uiState.cursors.isNotEmpty()) {
                    Box {
                        OutlinedButton(
                            onClick = {
                                if (uiState.cursors.size == 1) {
                                    onHaptic(NativeHapticStyle.LIGHT)
                                    scope.launch {
                                        store.syncSource(uiState.cursors.first().sourceId, profile = profile)
                                    }
                                } else {
                                    showSyncMenu = true
                                }
                            },
                            enabled = !uiState.isSyncing,
                            shape = RoundedCornerShape(10.dp),
                            contentPadding = PaddingValues(horizontal = 10.dp, vertical = 6.dp),
                            modifier = Modifier.testTag("importTriage.syncButton"),
                        ) {
                            if (uiState.isSyncing) {
                                CircularProgressIndicator(modifier = Modifier.size(14.dp), strokeWidth = 2.dp)
                            } else {
                                Icon(Icons.Rounded.CloudSync, contentDescription = null, modifier = Modifier.size(16.dp))
                            }
                            Spacer(Modifier.width(4.dp))
                            Text("Sync", style = MaterialTheme.typography.labelSmall)
                        }
                        DropdownMenu(expanded = showSyncMenu, onDismissRequest = { showSyncMenu = false }) {
                            uiState.cursors.forEach { cursor ->
                                DropdownMenuItem(
                                    text = { Text(cursor.sourceId) },
                                    onClick = {
                                        showSyncMenu = false
                                        scope.launch { store.syncSource(cursor.sourceId, profile = profile) }
                                    },
                                )
                            }
                        }
                    }
                }

                OutlinedButton(
                    onClick = {
                        onHaptic(NativeHapticStyle.LIGHT)
                        scope.launch { store.classifyPending(profile) }
                    },
                    enabled = !uiState.isClassifying && uiState.statusCounts.pending > 0,
                    shape = RoundedCornerShape(10.dp),
                    contentPadding = PaddingValues(horizontal = 10.dp, vertical = 6.dp),
                    modifier = Modifier.testTag("importTriage.classifyButton"),
                ) {
                    if (uiState.isClassifying) {
                        CircularProgressIndicator(modifier = Modifier.size(14.dp), strokeWidth = 2.dp)
                    } else {
                        Icon(Icons.Rounded.AutoAwesome, contentDescription = null, modifier = Modifier.size(16.dp), tint = PocketColors.Accent)
                    }
                    Spacer(Modifier.width(4.dp))
                    Text("AI Classify", style = MaterialTheme.typography.labelSmall, color = PocketColors.Accent)
                }

                Button(
                    onClick = {
                        onHaptic(NativeHapticStyle.LIGHT)
                        scope.launch { store.startMaterialize(profile = profile, pollScope = scope) }
                    },
                    enabled = uiState.canStartMaterialize,
                    shape = RoundedCornerShape(10.dp),
                    colors = ButtonDefaults.buttonColors(containerColor = PocketColors.Accent, contentColor = Color.White),
                    contentPadding = PaddingValues(horizontal = 12.dp, vertical = 6.dp),
                    modifier = Modifier.testTag("importTriage.materializeButton"),
                ) {
                    Icon(Icons.Rounded.DownloadDone, contentDescription = null, modifier = Modifier.size(16.dp))
                    Spacer(Modifier.width(4.dp))
                    Text("Materialize (${uiState.statusCounts.approved})", style = MaterialTheme.typography.labelSmall)
                }
            }

            // ---- Status Filter Chips ----
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .horizontalScroll(rememberScrollState())
                    .padding(horizontal = 12.dp, vertical = 4.dp),
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                NativeVaultImportStatusFilter.entries.forEach { filter ->
                    val count = uiState.statusCounts.countFor(filter)
                    FilterChip(
                        selected = uiState.statusFilter == filter,
                        onClick = {
                            onHaptic(NativeHapticStyle.SELECTION)
                            store.setStatusFilter(filter)
                            scope.launch { store.refresh(profile, pollScope = scope) }
                        },
                        label = {
                            Text("${filter.displayName} ($count)", style = MaterialTheme.typography.labelSmall)
                        },
                        modifier = Modifier.testTag("importTriage.filter.${filter.wireValue}"),
                    )
                }
            }

            // ---- Search Bar ----
            OutlinedTextField(
                value = uiState.searchQuery,
                onValueChange = { q ->
                    store.setSearchQuery(q)
                    store.scheduleSearch(profile, coroutineScope = scope)
                },
                placeholder = { Text("Search queued clips, PDFs, transcripts…", style = MaterialTheme.typography.bodySmall) },
                leadingIcon = { Icon(Icons.Rounded.Search, contentDescription = null, modifier = Modifier.size(18.dp)) },
                trailingIcon = {
                    if (uiState.searchQuery.isNotEmpty()) {
                        IconButton(onClick = {
                            store.setSearchQuery("")
                            store.scheduleSearch(profile, coroutineScope = scope, debounceMs = 0L)
                        }) {
                            Icon(Icons.Rounded.Close, contentDescription = "Clear search", modifier = Modifier.size(16.dp))
                        }
                    }
                },
                singleLine = true,
                textStyle = MaterialTheme.typography.bodySmall,
                shape = RoundedCornerShape(10.dp),
                colors = OutlinedTextFieldDefaults.colors(
                    focusedBorderColor = PocketColors.Accent,
                    unfocusedBorderColor = PocketColors.Border,
                ),
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 12.dp, vertical = 4.dp)
                    .testTag("importTriage.searchField"),
            )

            // ---- Active Materialization Job Progress ----
            uiState.activeJob?.let { job ->
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .background(PocketColors.Accent.copy(alpha = 0.08f))
                        .padding(horizontal = 12.dp, vertical = 8.dp)
                        .testTag("importTriage.jobProgress"),
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Text(
                            text = when (job.status) {
                                NativeVaultImportJobStatus.RUNNING -> if (uiState.isPollingJob) {
                                    "Materializing ${job.processed}/${job.total}…"
                                } else {
                                    "Materialization status paused (${job.processed}/${job.total})"
                                }
                                NativeVaultImportJobStatus.COMPLETED -> "Completed: ${job.succeeded} succeeded, ${job.failed} failed"
                                NativeVaultImportJobStatus.FAILED -> "Failed: ${job.errors.firstOrNull()?.message ?: "Unknown error"}"
                            },
                            style = MaterialTheme.typography.labelSmall,
                            fontWeight = FontWeight.SemiBold,
                            color = PocketColors.Text,
                            modifier = Modifier.weight(1f),
                        )
                        if (job.status == NativeVaultImportJobStatus.RUNNING && !uiState.isPollingJob) {
                            Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                                TextButton(
                                    onClick = {
                                        onHaptic(NativeHapticStyle.LIGHT)
                                        store.resumeJobPolling(profile, pollScope = scope)
                                    },
                                    contentPadding = PaddingValues(horizontal = 8.dp, vertical = 2.dp),
                                    modifier = Modifier.testTag("importTriage.resumePollButton"),
                                ) {
                                    Text("Check Status", style = MaterialTheme.typography.labelSmall)
                                }
                                TextButton(
                                    onClick = { store.clearActiveJob() },
                                    contentPadding = PaddingValues(horizontal = 8.dp, vertical = 2.dp),
                                    modifier = Modifier.testTag("importTriage.dismissJobButton"),
                                ) {
                                    Text("Dismiss", style = MaterialTheme.typography.labelSmall, color = PocketColors.TextDim)
                                }
                            }
                        }
                    }
                    if (job.status == NativeVaultImportJobStatus.RUNNING && uiState.isPollingJob) {
                        LinearProgressIndicator(
                            progress = { job.fractionComplete },
                            modifier = Modifier.fillMaxWidth(),
                            color = PocketColors.Accent,
                        )
                    }
                }
            }

            // ---- Error / Status Banners ----
            if (uiState.errorMessage != null) {
                NotesStatusBanner(
                    icon = Icons.Rounded.ErrorOutline,
                    tint = PocketColors.Danger,
                    background = PocketColors.Danger.copy(alpha = 0.10f),
                    text = uiState.errorMessage!!,
                    onDismiss = { store.dismissMessages() },
                )
            } else if (uiState.statusMessage != null) {
                NotesStatusBanner(
                    icon = Icons.Rounded.Info,
                    tint = PocketColors.Ok,
                    background = PocketColors.Ok.copy(alpha = 0.10f),
                    text = uiState.statusMessage!!,
                    onDismiss = { store.dismissMessages() },
                )
            }

            // ---- Body: Deck or List ----
            Box(modifier = Modifier.weight(1f).fillMaxWidth()) {
                when {
                    uiState.isLoading && uiState.items.isEmpty() -> {
                        Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                            CircularProgressIndicator(color = PocketColors.Accent)
                        }
                    }

                    isDeckMode && uiState.statusFilter != NativeVaultImportStatusFilter.IMPORTED -> {
                        val deck = uiState.deckItems
                        if (deck.isEmpty()) {
                            EmptyImportQueueBox(uiState.statusFilter)
                        } else {
                            val top = deck.first()
                            Column(
                                modifier = Modifier
                                    .fillMaxSize()
                                    .padding(16.dp),
                                verticalArrangement = Arrangement.spacedBy(12.dp),
                            ) {
                                Text(
                                    text = "${deck.size} remaining · Swipe right to approve, left to skip",
                                    style = MaterialTheme.typography.labelSmall,
                                    color = PocketColors.TextDim,
                                )
                                key(top.id) {
                                    val latestTop by rememberUpdatedState(top)
                                    val latestProfile by rememberUpdatedState(profile)
                                    val dismissState = rememberSwipeToDismissBoxState()
                                    SwipeToDismissBox(
                                        state = dismissState,
                                        enableDismissFromStartToEnd = true,
                                        enableDismissFromEndToStart = true,
                                        gesturesEnabled = !uiState.isMutating,
                                        onDismiss = { dismissedValue ->
                                            val direction = when (dismissedValue) {
                                                SwipeToDismissBoxValue.StartToEnd -> NativeImportSwipeDirection.APPROVE
                                                SwipeToDismissBoxValue.EndToStart -> NativeImportSwipeDirection.SKIP
                                                SwipeToDismissBoxValue.Settled -> null
                                            }
                                            if (direction != null) {
                                                onHaptic(
                                                    if (direction == NativeImportSwipeDirection.APPROVE) {
                                                        NativeHapticStyle.SUCCESS
                                                    } else {
                                                        NativeHapticStyle.WARNING
                                                    },
                                                )
                                                scope.launch {
                                                    val outcome = store.handleDeckSwipe(
                                                        item = latestTop,
                                                        direction = direction,
                                                        profile = latestProfile,
                                                    )
                                                    if (outcome == NativeImportSwipeOutcome.REVERT_TO_SETTLED) {
                                                        dismissState.reset()
                                                    }
                                                }
                                            }
                                        },
                                        backgroundContent = {
                                            val isApprove = dismissState.targetValue == SwipeToDismissBoxValue.StartToEnd
                                            val isSkip = dismissState.targetValue == SwipeToDismissBoxValue.EndToStart
                                            Box(
                                                modifier = Modifier
                                                    .fillMaxSize()
                                                    .clip(RoundedCornerShape(16.dp))
                                                    .background(
                                                        when {
                                                            isApprove -> PocketColors.Ok.copy(alpha = 0.22f)
                                                            isSkip -> PocketColors.Danger.copy(alpha = 0.20f)
                                                            else -> PocketColors.Elevated
                                                        },
                                                    )
                                                    .padding(horizontal = 24.dp),
                                                contentAlignment = if (isApprove) Alignment.CenterStart else Alignment.CenterEnd,
                                            ) {
                                                if (isApprove || isSkip) {
                                                    Text(
                                                        text = if (isApprove) "APPROVE" else "SKIP",
                                                        style = MaterialTheme.typography.titleMedium,
                                                        fontWeight = FontWeight.Bold,
                                                        color = if (isApprove) PocketColors.Ok else PocketColors.Danger,
                                                    )
                                                }
                                            }
                                        },
                                        modifier = Modifier.weight(1f),
                                    ) {
                                        ImportTriageCard(
                                            item = top,
                                            expanded = true,
                                            isMutating = uiState.isMutating,
                                            onAccept = {
                                                onHaptic(NativeHapticStyle.SUCCESS)
                                                scope.launch { store.acceptItem(top, profile = profile) }
                                            },
                                            onSkip = {
                                                onHaptic(NativeHapticStyle.WARNING)
                                                scope.launch { store.skipItem(top, profile = profile) }
                                            },
                                            onRetarget = { retargetingItem = top },
                                            onRestore = {
                                                onHaptic(NativeHapticStyle.LIGHT)
                                                scope.launch { store.restoreItem(top, profile = profile) }
                                            },
                                            modifier = Modifier.fillMaxSize(),
                                        )
                                    }
                                }
                            }
                        }
                    }

                    else -> {
                        if (uiState.items.isEmpty()) {
                            EmptyImportQueueBox(uiState.statusFilter)
                        } else {
                            LazyColumn(
                                contentPadding = PaddingValues(12.dp),
                                verticalArrangement = Arrangement.spacedBy(8.dp),
                                modifier = Modifier.fillMaxSize(),
                            ) {
                                items(uiState.items, key = { it.id }) { item ->
                                    ImportTriageCard(
                                        item = item,
                                        expanded = false,
                                        isMutating = uiState.isMutating,
                                        onAccept = {
                                            onHaptic(NativeHapticStyle.SUCCESS)
                                            scope.launch { store.acceptItem(item, profile = profile) }
                                        },
                                        onSkip = {
                                            onHaptic(NativeHapticStyle.WARNING)
                                            scope.launch { store.skipItem(item, profile = profile) }
                                        },
                                        onRetarget = { retargetingItem = item },
                                        onRestore = {
                                            onHaptic(NativeHapticStyle.LIGHT)
                                            scope.launch { store.restoreItem(item, profile = profile) }
                                        },
                                    )
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    retargetingItem?.let { item ->
        RetargetCategoryDialog(
            item = item,
            knownCategories = uiState.knownCategories,
            onConfirm = { newCategory ->
                retargetingItem = null
                scope.launch { store.retargetItem(item, newCategory, profile) }
            },
            onDismiss = { retargetingItem = null },
        )
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun ImportTriageCard(
    item: NativeVaultImportItem,
    expanded: Boolean,
    isMutating: Boolean,
    onAccept: () -> Unit,
    onSkip: () -> Unit,
    onRetarget: () -> Unit,
    onRestore: () -> Unit,
    modifier: Modifier = Modifier,
) {
    Surface(
        shape = RoundedCornerShape(14.dp),
        color = PocketColors.Background,
        border = BorderStroke(1.dp, PocketColors.BorderStrong),
        shadowElevation = if (expanded) 2.dp else 0.dp,
        modifier = modifier
            .fillMaxWidth()
            .testTag("importTriage.item.${item.id}"),
    ) {
        Column(
            modifier = Modifier.padding(14.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                ReaderMetaPill(text = item.itemType.uppercase(), color = PocketColors.Accent)
                ReaderMetaPill(
                    text = item.status.displayName,
                    color = when (item.status) {
                        NativeVaultImportItemStatus.APPROVED -> PocketColors.Ok
                        NativeVaultImportItemStatus.SKIPPED -> PocketColors.TextDim
                        NativeVaultImportItemStatus.DELETED_UPSTREAM -> PocketColors.Danger
                        else -> PocketColors.Warn
                    },
                )
                if (item.sourceId.isNotBlank()) {
                    ReaderMetaPill(text = item.sourceId, color = PocketColors.TextDim)
                }
                item.effectiveCategory?.let { cat ->
                    ReaderMetaPill(text = cat, color = PocketColors.Accent, icon = Icons.AutoMirrored.Rounded.Label)
                }
                item.confidence?.let { conf ->
                    ReaderMetaPill(text = "${(conf * 100).toInt()}%", color = PocketColors.TextDim)
                }
            }

            Text(
                text = item.title,
                style = if (expanded) MaterialTheme.typography.titleMedium else MaterialTheme.typography.titleSmall,
                fontWeight = FontWeight.SemiBold,
                color = PocketColors.Text,
                maxLines = if (expanded) 4 else 2,
                overflow = TextOverflow.Ellipsis,
            )

            if (item.author.isNotBlank() || item.collectionName.isNotBlank()) {
                Text(
                    text = listOf(item.author, item.collectionName).filter { it.isNotBlank() }.joinToString(" · "),
                    style = MaterialTheme.typography.labelSmall,
                    color = PocketColors.TextDim,
                )
            }

            if (item.excerpt.isNotBlank()) {
                Text(
                    text = item.excerpt,
                    style = MaterialTheme.typography.bodySmall,
                    color = PocketColors.Text.copy(alpha = 0.85f),
                    maxLines = if (expanded) 12 else 3,
                    overflow = TextOverflow.Ellipsis,
                )
            }

            item.reason?.takeIf { it.isNotBlank() }?.let { reason ->
                Text(
                    text = "AI note: $reason",
                    style = MaterialTheme.typography.labelSmall,
                    color = PocketColors.Accent,
                    maxLines = if (expanded) 3 else 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }

            if (expanded) Spacer(Modifier.weight(1f, fill = true))

            if (item.isMutable) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    if (item.canRestorePurged) {
                        OutlinedButton(
                            onClick = onRestore,
                            enabled = !isMutating,
                            shape = RoundedCornerShape(8.dp),
                        ) {
                            Icon(Icons.Rounded.Restore, contentDescription = null, modifier = Modifier.size(16.dp))
                            Spacer(Modifier.width(4.dp))
                            Text("Restore", style = MaterialTheme.typography.labelSmall)
                        }
                    } else {
                        OutlinedButton(
                            onClick = onSkip,
                            enabled = !isMutating && item.status != NativeVaultImportItemStatus.SKIPPED,
                            shape = RoundedCornerShape(8.dp),
                            contentPadding = PaddingValues(horizontal = 10.dp, vertical = 6.dp),
                            modifier = Modifier.testTag("importTriage.skip.${item.id}"),
                        ) {
                            Icon(Icons.Rounded.SkipNext, contentDescription = null, modifier = Modifier.size(16.dp))
                            Spacer(Modifier.width(3.dp))
                            Text("Skip", style = MaterialTheme.typography.labelSmall)
                        }
                        OutlinedButton(
                            onClick = onRetarget,
                            enabled = !isMutating,
                            shape = RoundedCornerShape(8.dp),
                            contentPadding = PaddingValues(horizontal = 10.dp, vertical = 6.dp),
                            modifier = Modifier.testTag("importTriage.retarget.${item.id}"),
                        ) {
                            Icon(Icons.AutoMirrored.Rounded.Label, contentDescription = null, modifier = Modifier.size(15.dp))
                            Spacer(Modifier.width(3.dp))
                            Text("Target", style = MaterialTheme.typography.labelSmall)
                        }
                        Spacer(Modifier.weight(1f))
                        Button(
                            onClick = onAccept,
                            enabled = !isMutating && item.status != NativeVaultImportItemStatus.APPROVED,
                            shape = RoundedCornerShape(8.dp),
                            colors = ButtonDefaults.buttonColors(containerColor = PocketColors.Ok, contentColor = Color.White),
                            contentPadding = PaddingValues(horizontal = 12.dp, vertical = 6.dp),
                            modifier = Modifier.testTag("importTriage.accept.${item.id}"),
                        ) {
                            Icon(Icons.Rounded.Check, contentDescription = null, modifier = Modifier.size(16.dp))
                            Spacer(Modifier.width(3.dp))
                            Text("Approve", style = MaterialTheme.typography.labelSmall, fontWeight = FontWeight.SemiBold)
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun EmptyImportQueueBox(filter: NativeVaultImportStatusFilter) {
    Box(modifier = Modifier.fillMaxSize().padding(32.dp), contentAlignment = Alignment.Center) {
        Text(
            text = "No ${filter.displayName.lowercase()} import items.",
            style = MaterialTheme.typography.bodyMedium,
            color = PocketColors.TextDim,
        )
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun RetargetCategoryDialog(
    item: NativeVaultImportItem,
    knownCategories: List<String>,
    onConfirm: (String?) -> Unit,
    onDismiss: () -> Unit,
) {
    var category by remember(item.id) { mutableStateOf(item.chosenCategory.orEmpty()) }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("Re-target Category") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(item.title, style = MaterialTheme.typography.labelMedium, maxLines = 2, overflow = TextOverflow.Ellipsis)
                OutlinedTextField(
                    value = category,
                    onValueChange = { category = it },
                    label = { Text("Category") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth().testTag("importTriage.retargetField"),
                )
                if (knownCategories.isNotEmpty()) {
                    FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        knownCategories.take(12).forEach { cat ->
                            Surface(
                                shape = RoundedCornerShape(8.dp),
                                color = PocketColors.Elevated,
                                border = BorderStroke(1.dp, PocketColors.Border),
                                modifier = Modifier.clip(RoundedCornerShape(8.dp)).clickable { category = cat },
                            ) {
                                Text(cat, style = MaterialTheme.typography.labelSmall, modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp))
                            }
                        }
                    }
                }
            }
        },
        confirmButton = {
            TextButton(onClick = { onConfirm(category.trim().takeIf { it.isNotEmpty() }) }) {
                Text("Save", color = PocketColors.Accent, fontWeight = FontWeight.SemiBold)
            }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) { Text("Cancel") }
        },
    )
}
