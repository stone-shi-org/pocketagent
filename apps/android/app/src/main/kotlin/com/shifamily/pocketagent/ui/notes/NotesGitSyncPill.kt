package com.shifamily.pocketagent.ui.notes

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.AccountTree
import androidx.compose.material.icons.rounded.CheckCircleOutline
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.ErrorOutline
import androidx.compose.material.icons.rounded.OpenInBrowser
import androidx.compose.material.icons.rounded.Pause
import androidx.compose.material.icons.rounded.PlayArrow
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material.icons.rounded.Sync
import androidx.compose.material.icons.rounded.WarningAmber
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import com.shifamily.pocketagent.core.NativeNoteVault
import com.shifamily.pocketagent.core.NativeVaultSyncBadgeTone
import com.shifamily.pocketagent.core.NativeVaultSyncConflictFileSummary
import com.shifamily.pocketagent.core.NativeVaultSyncConflictsSnapshot
import com.shifamily.pocketagent.core.NativeVaultSyncFormatter
import com.shifamily.pocketagent.core.NativeVaultSyncState
import com.shifamily.pocketagent.core.NativeVaultSyncStatus
import com.shifamily.pocketagent.ui.theme.LocalPocketColors
import com.shifamily.pocketagent.ui.theme.PocketColorPalette

/**
 * Compact Git Sync status pill + 1-tap Sync Now button for the Notes browser header (`PA-458`).
 * All interactive elements maintain >= 48dp touch targets.
 */
@Composable
fun NotesGitSyncPill(
    vault: NativeNoteVault?,
    syncStatus: NativeVaultSyncStatus?,
    isSyncing: Boolean,
    isOnline: Boolean,
    isLocked: Boolean,
    onTapPill: () -> Unit,
    onSyncNow: () -> Unit,
    modifier: Modifier = Modifier,
) {
    if (isLocked || vault == null || !vault.isGitRepo) return
    val colors = LocalPocketColors.current
    val badge = NativeVaultSyncFormatter.describeBadge(syncStatus, isSyncingLocally = isSyncing)
    val branch = NativeVaultSyncFormatter.branchDisplayLabel(vault, syncStatus)
    val tint = syncToneColor(badge?.tone ?: NativeVaultSyncBadgeTone.MUTED, colors)
    val canSyncNow = NativeVaultSyncFormatter.canTriggerSyncNow(
        status = syncStatus,
        isSyncingLocally = isSyncing,
        isOnline = isOnline,
        isLocked = isLocked,
    )

    Row(
        modifier = modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Surface(
            shape = CircleShape,
            color = tint.copy(alpha = 0.11f),
            border = BorderStroke(1.dp, tint.copy(alpha = 0.30f)),
            modifier = Modifier
                .weight(1f, fill = false)
                .heightIn(min = 48.dp)
                .clip(CircleShape)
                .clickable(onClick = onTapPill)
                .testTag("notesGitSync.pill"),
        ) {
            Row(
                modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(5.dp),
            ) {
                if (isSyncing || syncStatus?.state == NativeVaultSyncState.SYNCING) {
                    CircularProgressIndicator(modifier = Modifier.size(14.dp), strokeWidth = 2.dp, color = tint)
                } else {
                    Icon(
                        imageVector = when (syncStatus?.state) {
                            NativeVaultSyncState.CONFLICT -> Icons.Rounded.WarningAmber
                            NativeVaultSyncState.ERROR -> Icons.Rounded.ErrorOutline
                            NativeVaultSyncState.PAUSED -> Icons.Rounded.Pause
                            NativeVaultSyncState.IDLE -> if (syncStatus.paused) {
                                Icons.Rounded.Pause
                            } else {
                                Icons.Rounded.CheckCircleOutline
                            }
                            else -> Icons.Rounded.AccountTree
                        },
                        contentDescription = null,
                        tint = tint,
                        modifier = Modifier.size(15.dp),
                    )
                }
                if (!branch.isNullOrEmpty()) {
                    Text(
                        text = branch,
                        style = MaterialTheme.typography.labelSmall,
                        fontFamily = FontFamily.Monospace,
                        fontWeight = FontWeight.SemiBold,
                        color = colors.Text,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                Text(
                    text = badge?.label ?: "Git Sync",
                    style = MaterialTheme.typography.labelSmall,
                    fontWeight = FontWeight.SemiBold,
                    color = tint,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                badge?.aheadBehind?.let { ab ->
                    Text(
                        text = ab,
                        style = MaterialTheme.typography.labelSmall,
                        fontWeight = FontWeight.Bold,
                        color = colors.Accent,
                        maxLines = 1,
                    )
                }
            }
        }

        if (syncStatus?.state != NativeVaultSyncState.NO_REMOTE && syncStatus?.hasRemote != false) {
            IconButton(
                onClick = onSyncNow,
                enabled = canSyncNow,
                modifier = Modifier.size(48.dp).testTag("notesGitSync.quickSyncNowButton"),
            ) {
                Icon(
                    imageVector = Icons.Rounded.Sync,
                    contentDescription = "Sync Now",
                    tint = if (canSyncNow) colors.Accent else colors.TextDim,
                )
            }
        }
    }
}

/** Git Sync status & control dialog (`PA-458`). */
@Composable
fun NotesGitSyncDetailDialog(
    vault: NativeNoteVault?,
    syncStatus: NativeVaultSyncStatus?,
    conflicts: NativeVaultSyncConflictsSnapshot?,
    isSyncing: Boolean,
    isUpdatingPause: Boolean,
    isLoadingStatus: Boolean,
    actionError: String?,
    isOnline: Boolean,
    isLocked: Boolean,
    onSyncNow: () -> Unit,
    onTogglePause: () -> Unit,
    onRefreshStatus: () -> Unit,
    onOpenFullWebConflicts: () -> Unit,
    onDismiss: () -> Unit,
) {
    if (isLocked) return
    val colors = LocalPocketColors.current
    val badge = NativeVaultSyncFormatter.describeBadge(syncStatus, isSyncingLocally = isSyncing)
    val branch = NativeVaultSyncFormatter.branchDisplayLabel(vault, syncStatus)
    val canSync = NativeVaultSyncFormatter.canTriggerSyncNow(
        status = syncStatus,
        isSyncingLocally = isSyncing,
        isOnline = isOnline,
        isLocked = isLocked,
    )
    val conflictFiles: List<NativeVaultSyncConflictFileSummary> =
        if (conflicts != null && conflicts.files.isNotEmpty()) {
            conflicts.files.map {
                NativeVaultSyncConflictFileSummary(
                    path = it.path,
                    localStatus = it.localStatus,
                    remoteStatus = it.remoteStatus,
                    isBinary = it.isBinary,
                )
            }
        } else {
            syncStatus?.conflict?.files.orEmpty()
        }

    Dialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(usePlatformDefaultWidth = false),
    ) {
        Surface(
            shape = RoundedCornerShape(18.dp),
            color = colors.Elevated,
            border = BorderStroke(1.dp, colors.Border),
            modifier = Modifier
                .fillMaxWidth(0.92f)
                .testTag("notesGitSync.detailDialog"),
        ) {
            Column(
                modifier = Modifier.padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                // Header
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Icon(Icons.Rounded.AccountTree, contentDescription = null, tint = colors.Accent)
                    Text(
                        text = "Git Sync",
                        style = MaterialTheme.typography.titleMedium,
                        fontWeight = FontWeight.SemiBold,
                        color = colors.Text,
                    )
                    if (badge != null) {
                        val tint = syncToneColor(badge.tone, colors)
                        Surface(shape = CircleShape, color = tint.copy(alpha = 0.14f)) {
                            Text(
                                text = badge.label,
                                style = MaterialTheme.typography.labelSmall,
                                fontWeight = FontWeight.SemiBold,
                                color = tint,
                                modifier = Modifier.padding(horizontal = 8.dp, vertical = 3.dp),
                            )
                        }
                    }
                    Spacer(Modifier.weight(1f))
                    IconButton(
                        onClick = onRefreshStatus,
                        enabled = !isLoadingStatus && isOnline,
                        modifier = Modifier.size(48.dp),
                    ) {
                        if (isLoadingStatus) {
                            CircularProgressIndicator(modifier = Modifier.size(16.dp), strokeWidth = 2.dp, color = colors.Accent)
                        } else {
                            Icon(Icons.Rounded.Refresh, contentDescription = "Refresh status", tint = colors.TextDim)
                        }
                    }
                    IconButton(onClick = onDismiss, modifier = Modifier.size(48.dp)) {
                        Icon(Icons.Rounded.Close, contentDescription = "Close", tint = colors.TextDim)
                    }
                }

                HorizontalDivider(color = colors.Border)

                // Metadata card
                Surface(
                    shape = RoundedCornerShape(12.dp),
                    color = colors.Background,
                    border = BorderStroke(1.dp, colors.Border),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Column(
                        modifier = Modifier.padding(12.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        if (!branch.isNullOrEmpty()) {
                            GitSyncMetaRow("Branch", branch, monospaced = true)
                        }
                        syncStatus?.upstreamRef?.takeIf { it.isNotEmpty() }?.let {
                            GitSyncMetaRow("Upstream", it, monospaced = true)
                        }
                        GitSyncMetaRow(
                            "Last sync",
                            NativeVaultSyncFormatter.formatRelativeSyncTime(syncStatus?.lastSyncAt),
                        )
                        GitSyncMetaRow(
                            "Ahead / behind",
                            NativeVaultSyncFormatter.formatAheadBehind(
                                syncStatus?.ahead ?: 0,
                                syncStatus?.behind ?: 0,
                            ) ?: "Clean (in sync)",
                        )
                        val dirty = syncStatus?.dirtyCount ?: 0
                        if (dirty > 0) {
                            GitSyncMetaRow("Local changes", "$dirty uncommitted")
                        }
                    }
                }

                val err = actionError ?: syncStatus?.lastError
                if (!err.isNullOrBlank()) {
                    Surface(
                        shape = RoundedCornerShape(10.dp),
                        color = colors.Danger.copy(alpha = 0.10f),
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Text(
                            text = err,
                            style = MaterialTheme.typography.bodySmall,
                            color = colors.Danger,
                            modifier = Modifier.padding(10.dp),
                        )
                    }
                }

                if (syncStatus?.hasConflicts == true) {
                    Surface(
                        shape = RoundedCornerShape(12.dp),
                        color = colors.Danger.copy(alpha = 0.08f),
                        border = BorderStroke(1.dp, colors.Danger.copy(alpha = 0.30f)),
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Column(
                            modifier = Modifier.padding(12.dp),
                            verticalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                Icon(Icons.Rounded.WarningAmber, contentDescription = null, tint = colors.Danger, modifier = Modifier.size(18.dp))
                                Text(
                                    text = "Merge conflict paused sync",
                                    style = MaterialTheme.typography.titleSmall,
                                    fontWeight = FontWeight.SemiBold,
                                    color = colors.Danger,
                                )
                            }
                            for (file in conflictFiles.take(8)) {
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    horizontalArrangement = Arrangement.SpaceBetween,
                                ) {
                                    Text(
                                        text = file.path,
                                        style = MaterialTheme.typography.labelSmall,
                                        fontFamily = FontFamily.Monospace,
                                        color = colors.Text,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                        modifier = Modifier.weight(1f),
                                    )
                                    Spacer(Modifier.width(8.dp))
                                    Text(
                                        text = "${file.localStatus.wire}/${file.remoteStatus.wire}",
                                        style = MaterialTheme.typography.labelSmall,
                                        color = colors.TextDim,
                                    )
                                }
                            }
                            Button(
                                onClick = {
                                    onDismiss()
                                    onOpenFullWebConflicts()
                                },
                                colors = ButtonDefaults.buttonColors(
                                    containerColor = colors.Danger,
                                    contentColor = Color.White,
                                ),
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .heightIn(min = 48.dp)
                                    .testTag("notesGitSync.resolveConflictsFullWebButton"),
                            ) {
                                Icon(Icons.Rounded.OpenInBrowser, contentDescription = null, modifier = Modifier.size(18.dp))
                                Spacer(Modifier.width(8.dp))
                                Text("Resolve Conflicts in Full Web")
                            }
                        }
                    }
                }

                // Controls
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Button(
                        onClick = onSyncNow,
                        enabled = canSync,
                        colors = ButtonDefaults.buttonColors(
                            containerColor = colors.Accent,
                            contentColor = Color.White,
                        ),
                        modifier = Modifier
                            .weight(1f)
                            .heightIn(min = 48.dp)
                            .testTag("notesGitSync.syncNowButton"),
                    ) {
                        if (isSyncing || syncStatus?.state == NativeVaultSyncState.SYNCING) {
                            CircularProgressIndicator(modifier = Modifier.size(16.dp), strokeWidth = 2.dp, color = Color.White)
                            Spacer(Modifier.width(6.dp))
                            Text("Syncing…")
                        } else {
                            Icon(Icons.Rounded.Sync, contentDescription = null, modifier = Modifier.size(18.dp))
                            Spacer(Modifier.width(6.dp))
                            Text("Sync Now")
                        }
                    }

                    if (syncStatus?.state != NativeVaultSyncState.NO_REMOTE && syncStatus?.hasRemote != false) {
                        val isPaused = syncStatus?.isEffectivelyPaused == true
                        OutlinedButton(
                            onClick = onTogglePause,
                            enabled = !isUpdatingPause && isOnline && !isLocked,
                            modifier = Modifier
                                .weight(1f)
                                .heightIn(min = 48.dp)
                                .testTag("notesGitSync.pauseToggleButton"),
                        ) {
                            if (isUpdatingPause) {
                                CircularProgressIndicator(modifier = Modifier.size(16.dp), strokeWidth = 2.dp, color = colors.Accent)
                            } else {
                                Icon(
                                    imageVector = if (isPaused) Icons.Rounded.PlayArrow else Icons.Rounded.Pause,
                                    contentDescription = null,
                                    modifier = Modifier.size(18.dp),
                                )
                                Spacer(Modifier.width(6.dp))
                                Text(if (isPaused) "Resume" else "Pause")
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun GitSyncMetaRow(label: String, value: String, monospaced: Boolean = false) {
    val colors = LocalPocketColors.current
    Row(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.SpaceBetween,
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(text = label, style = MaterialTheme.typography.bodySmall, color = colors.TextDim)
        Spacer(Modifier.width(8.dp))
        Text(
            text = value,
            style = MaterialTheme.typography.bodySmall,
            fontFamily = if (monospaced) FontFamily.Monospace else FontFamily.Default,
            fontWeight = FontWeight.Medium,
            color = colors.Text,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

private fun syncToneColor(tone: NativeVaultSyncBadgeTone, colors: PocketColorPalette): Color = when (tone) {
    NativeVaultSyncBadgeTone.OK -> colors.Ok
    NativeVaultSyncBadgeTone.INFO -> colors.Accent
    NativeVaultSyncBadgeTone.WARN -> colors.Warn
    NativeVaultSyncBadgeTone.DANGER -> colors.Danger
    NativeVaultSyncBadgeTone.MUTED -> colors.TextDim
}
