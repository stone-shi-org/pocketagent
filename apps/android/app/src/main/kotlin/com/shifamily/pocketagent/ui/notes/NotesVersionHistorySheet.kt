package com.shifamily.pocketagent.ui.notes

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.CompareArrows
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.History
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material.icons.rounded.Restore
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import com.shifamily.pocketagent.core.DiffViewerAskAgentDeliveryOutcome
import com.shifamily.pocketagent.core.DiffViewerOpenRequest
import com.shifamily.pocketagent.core.DiffViewerStore
import com.shifamily.pocketagent.core.DiffViewerTab
import com.shifamily.pocketagent.core.DiffViewerTargetKind
import com.shifamily.pocketagent.core.NativeDocFileVersion
import com.shifamily.pocketagent.core.NativeDocVersionCompareSnapshot
import com.shifamily.pocketagent.core.NativeNotesTier2Store
import com.shifamily.pocketagent.core.NativePreloadedVersionDiffService
import com.shifamily.pocketagent.core.Origin
import com.shifamily.pocketagent.core.QuickLookTempStaging
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.ui.diff.NativeDiffViewerScreen
import com.shifamily.pocketagent.ui.theme.LocalPocketColors
import kotlinx.coroutines.launch
import java.text.DateFormat
import java.util.Date

/**
 * File Version History dialog (`GET .../files/versions`, `versions/compare`, `versions/:id/restore`).
 * Reuses [NativeDiffViewerScreen] via [NativePreloadedVersionDiffService] for unified and
 * tablet side-by-side diffs, and requires explicit confirmation before restoring any version.
 */
@Composable
fun NotesVersionHistoryDialog(
    tier2Store: NativeNotesTier2Store,
    profile: ServerProfile,
    vaultId: String,
    vaultName: String,
    hostId: String?,
    notePath: String,
    isLocked: Boolean,
    hasUnsavedLocalDraft: Boolean = false,
    quickLookTempStaging: QuickLookTempStaging,
    cookieHeaderProvider: (Origin) -> String?,
    onVersionRestored: (confirmedDiscardDraft: Boolean) -> Unit,
    onDismiss: () -> Unit,
) {
    if (isLocked) return

    val colors = LocalPocketColors.current
    val scope = rememberCoroutineScope()
    val state by tier2Store.state.collectAsState()
    var pendingRestore by remember { mutableStateOf<NativeDocFileVersion?>(null) }
    var activeCompare by remember { mutableStateOf<NativeDocVersionCompareSnapshot?>(null) }

    LaunchedEffect(profile.id, vaultId, hostId, notePath, isLocked) {
        if (!isLocked) {
            tier2Store.loadFileVersions(profile, vaultId, hostId, notePath)
        }
    }

    DisposableEffect(Unit) {
        onDispose {
            tier2Store.clearVersionHistoryState()
        }
    }

    Dialog(
        onDismissRequest = {
            tier2Store.clearVersionHistoryState()
            onDismiss()
        },
        properties = DialogProperties(usePlatformDefaultWidth = false),
    ) {
        Surface(
            shape = RoundedCornerShape(16.dp),
            color = colors.Background,
            border = BorderStroke(1.dp, colors.Border),
            modifier = Modifier
                .fillMaxWidth(0.94f)
                .fillMaxHeight(0.84f)
                .testTag("notesVersionHistory.dialog"),
        ) {
            Column(modifier = Modifier.padding(16.dp)) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Icon(Icons.Rounded.History, contentDescription = null, tint = colors.Accent)
                    Column(modifier = Modifier.weight(1f)) {
                        Text(
                            text = "Version History",
                            style = MaterialTheme.typography.titleMedium,
                            fontWeight = FontWeight.SemiBold,
                            color = colors.Text,
                        )
                        Text(
                            text = notePath,
                            style = MaterialTheme.typography.labelSmall,
                            fontFamily = FontFamily.Monospace,
                            color = colors.TextDim,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                    IconButton(
                        onClick = { scope.launch { tier2Store.loadFileVersions(profile, vaultId, hostId, notePath) } },
                        enabled = !state.isLoadingVersions,
                        modifier = Modifier.size(48.dp),
                    ) {
                        if (state.isLoadingVersions) {
                            CircularProgressIndicator(modifier = Modifier.size(18.dp), strokeWidth = 2.dp, color = colors.Accent)
                        } else {
                            Icon(Icons.Rounded.Refresh, contentDescription = "Refresh versions", tint = colors.TextDim)
                        }
                    }
                    IconButton(
                        onClick = {
                            tier2Store.clearVersionHistoryState()
                            onDismiss()
                        },
                        modifier = Modifier.size(48.dp),
                    ) {
                        Icon(Icons.Rounded.Close, contentDescription = "Close", tint = colors.TextDim)
                    }
                }

                if (hasUnsavedLocalDraft) {
                    Surface(
                        shape = RoundedCornerShape(10.dp),
                        color = colors.Warn.copy(alpha = 0.12f),
                        border = BorderStroke(1.dp, colors.Warn.copy(alpha = 0.35f)),
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(vertical = 6.dp)
                            .testTag("notesVersionHistory.unsavedDraftWarning"),
                    ) {
                        Text(
                            text = "Quick Edit has unsaved changes. Restoring a version will discard your unsaved draft.",
                            style = MaterialTheme.typography.bodySmall,
                            color = colors.Warn,
                            fontWeight = FontWeight.Medium,
                            modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
                        )
                    }
                }

                state.versionsError?.let { err ->
                    Text(err, style = MaterialTheme.typography.bodySmall, color = colors.Danger, modifier = Modifier.padding(vertical = 4.dp))
                }
                state.versionStatusMessage?.let { msg ->
                    Text(msg, style = MaterialTheme.typography.bodySmall, color = colors.Ok, modifier = Modifier.padding(vertical = 4.dp))
                }

                HorizontalDivider(color = colors.Border, modifier = Modifier.padding(vertical = 6.dp))

                val versions = state.fileVersions?.versions.orEmpty()
                if (state.isLoadingVersions && versions.isEmpty()) {
                    Column(
                        modifier = Modifier.fillMaxWidth().padding(32.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                    ) {
                        CircularProgressIndicator(color = colors.Accent)
                    }
                } else if (versions.isEmpty()) {
                    Text(
                        text = "No saved version snapshots for this note yet.",
                        style = MaterialTheme.typography.bodyMedium,
                        color = colors.TextDim,
                        modifier = Modifier.padding(vertical = 24.dp),
                    )
                } else {
                    LazyColumn(
                        modifier = Modifier.weight(1f),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        itemsIndexed(versions, key = { _, v -> v.id }) { idx, version ->
                            val older = versions.getOrNull(idx + 1)
                            VersionRowCard(
                                version = version,
                                isBusy = state.isLoadingCompare || state.isRestoringVersion,
                                onCompare = {
                                    scope.launch {
                                        val cmp = tier2Store.compareVersion(
                                            profile = profile,
                                            vaultId = vaultId,
                                            hostId = hostId,
                                            beforeVersionId = older?.id,
                                            afterVersionId = version.id,
                                        )
                                        if (cmp != null) {
                                            activeCompare = cmp
                                        }
                                    }
                                },
                                onRequestRestore = { pendingRestore = version },
                            )
                        }
                    }
                }
            }
        }
    }

    pendingRestore?.let { target ->
        val confirmDiscard = hasUnsavedLocalDraft
        AlertDialog(
            onDismissRequest = { pendingRestore = null },
            title = { Text(if (confirmDiscard) "Discard unsaved draft & restore?" else "Restore this version?") },
            text = {
                Text(
                    if (confirmDiscard) {
                        "You have unsaved Quick Edit edits to this note. Restoring the ${target.displayAction.lowercase()} snapshot from ${target.displayActor} will discard your unsaved draft. A new snapshot will be recorded so history is preserved."
                    } else {
                        "Replace the current note content with the ${target.displayAction.lowercase()} snapshot from ${target.displayActor}? A new snapshot will be recorded so nothing is lost."
                    },
                )
            },
            confirmButton = {
                TextButton(
                    onClick = {
                        pendingRestore = null
                        scope.launch {
                            val res = tier2Store.restoreVersion(
                                profile = profile,
                                vaultId = vaultId,
                                hostId = hostId,
                                versionId = target.id,
                                explicitConfirmation = true,
                            )
                            if (res != null) {
                                onVersionRestored(confirmDiscard)
                                tier2Store.loadFileVersions(profile, vaultId, hostId, notePath)
                            }
                        }
                    },
                    modifier = Modifier
                        .heightIn(min = 48.dp)
                        .testTag("notesVersionHistory.confirmRestoreButton"),
                ) {
                    Text(
                        text = if (confirmDiscard) "Discard Draft & Restore" else "Restore",
                        color = if (confirmDiscard) colors.Danger else colors.Warn,
                        fontWeight = FontWeight.SemiBold,
                    )
                }
            },
            dismissButton = {
                TextButton(
                    onClick = { pendingRestore = null },
                    modifier = Modifier.heightIn(min = 48.dp),
                ) {
                    Text("Cancel")
                }
            },
        )
    }

    activeCompare?.let { cmp ->
        VersionDiffViewerHostDialog(
            compare = cmp,
            vaultId = vaultId,
            vaultName = vaultName,
            hostId = hostId,
            profile = profile,
            isLocked = isLocked,
            quickLookTempStaging = quickLookTempStaging,
            cookieHeaderProvider = cookieHeaderProvider,
            onDismiss = {
                activeCompare = null
                tier2Store.dismissActiveVersionCompare()
            },
        )
    }
}

@Composable
private fun VersionRowCard(
    version: NativeDocFileVersion,
    isBusy: Boolean,
    onCompare: () -> Unit,
    onRequestRestore: () -> Unit,
) {
    val colors = LocalPocketColors.current
    val formattedDate = remember(version.createdAt) {
        if (version.createdAt > 0L) {
            DateFormat.getDateTimeInstance(DateFormat.SHORT, DateFormat.SHORT).format(Date(version.createdAt))
        } else {
            ""
        }
    }

    Surface(
        shape = RoundedCornerShape(10.dp),
        color = colors.Elevated,
        border = BorderStroke(1.dp, if (version.isCurrent) colors.Accent.copy(alpha = 0.45f) else colors.Border),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(
            modifier = Modifier.padding(12.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Text(
                    text = "${version.displayAction} · ${version.displayActor}",
                    style = MaterialTheme.typography.bodyMedium,
                    fontWeight = FontWeight.SemiBold,
                    color = colors.Text,
                    modifier = Modifier.weight(1f),
                )
                if (version.isCurrent) {
                    Surface(
                        shape = RoundedCornerShape(999.dp),
                        color = colors.Accent.copy(alpha = 0.14f),
                    ) {
                        Text(
                            text = "Current",
                            style = MaterialTheme.typography.labelSmall,
                            fontWeight = FontWeight.SemiBold,
                            color = colors.Accent,
                            modifier = Modifier.padding(horizontal = 8.dp, vertical = 2.dp),
                        )
                    }
                }
            }
            if (formattedDate.isNotEmpty()) {
                Text(formattedDate, style = MaterialTheme.typography.labelSmall, color = colors.TextDim)
            }
            version.summary?.takeIf { it.isNotBlank() }?.let { summary ->
                Text(summary, style = MaterialTheme.typography.bodySmall, color = colors.TextDim)
            }
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                OutlinedButton(
                    onClick = onCompare,
                    enabled = !isBusy,
                    modifier = Modifier.heightIn(min = 48.dp),
                ) {
                    Icon(Icons.AutoMirrored.Rounded.CompareArrows, contentDescription = null, modifier = Modifier.size(16.dp))
                    Spacer(Modifier.width(4.dp))
                    Text("Compare")
                }
                if (!version.isCurrent) {
                    OutlinedButton(
                        onClick = onRequestRestore,
                        enabled = !isBusy,
                        colors = ButtonDefaults.outlinedButtonColors(contentColor = colors.Warn),
                        border = BorderStroke(1.dp, colors.Warn.copy(alpha = 0.5f)),
                        modifier = Modifier.heightIn(min = 48.dp),
                    ) {
                        Icon(Icons.Rounded.Restore, contentDescription = null, modifier = Modifier.size(16.dp))
                        Spacer(Modifier.width(4.dp))
                        Text("Restore")
                    }
                }
            }
        }
    }
}

@Composable
private fun VersionDiffViewerHostDialog(
    compare: NativeDocVersionCompareSnapshot,
    vaultId: String,
    vaultName: String,
    hostId: String?,
    profile: ServerProfile,
    isLocked: Boolean,
    quickLookTempStaging: QuickLookTempStaging,
    cookieHeaderProvider: (Origin) -> String?,
    onDismiss: () -> Unit,
) {
    if (isLocked) return
    val supportsSplit = LocalConfiguration.current.screenWidthDp >= 720
    val diffStore = remember(compare) {
        DiffViewerStore(
            service = NativePreloadedVersionDiffService(compare, vaultName),
            initialLocked = isLocked,
        )
    }
    val request = remember(compare, vaultId, hostId) {
        DiffViewerOpenRequest(
            sessionId = vaultId,
            hostId = hostId,
            initialPath = compare.relPath,
            kind = DiffViewerTargetKind.SESSION,
            initialTab = DiffViewerTab.DIFF,
        )
    }

    DisposableEffect(diffStore) {
        onDispose { diffStore.clearAll() }
    }

    Dialog(
        onDismissRequest = {
            diffStore.clearAll()
            onDismiss()
        },
        properties = DialogProperties(usePlatformDefaultWidth = false),
    ) {
        Surface(modifier = Modifier.fillMaxSize()) {
            NativeDiffViewerScreen(
                diffStore = diffStore,
                profile = profile,
                request = request,
                isLocked = isLocked,
                supportsSplitDiff = supportsSplit,
                quickLookTempStaging = quickLookTempStaging,
                cookieHeaderProvider = cookieHeaderProvider,
                lockedTab = DiffViewerTab.DIFF,
                onAskAgent = { DiffViewerAskAgentDeliveryOutcome.Unavailable("Use Vault AI Chat to discuss this version.") },
                onDismiss = {
                    diffStore.clearAll()
                    onDismiss()
                },
            )
        }
    }
}
