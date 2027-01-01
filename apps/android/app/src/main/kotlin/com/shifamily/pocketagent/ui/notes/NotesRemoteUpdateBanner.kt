package com.shifamily.pocketagent.ui.notes

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.Sync
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import com.shifamily.pocketagent.core.NativeRemoteNoteUpdateNotice
import com.shifamily.pocketagent.ui.theme.PocketColors
import com.shifamily.pocketagent.ui.theme.LocalPocketColors

/**
 * Non-destructive Quick Editor banner displayed when Vault SSE detects a remote edit
 * while the local draft has unsaved changes ("Updated remotely — Reload / Compare", `PA-456`).
 */
@Composable
fun NotesRemoteUpdateBanner(
    notice: NativeRemoteNoteUpdateNotice,
    isLoadingCompare: Boolean,
    onReload: () -> Unit,
    onCompare: () -> Unit,
    onDismiss: () -> Unit,
    modifier: Modifier = Modifier,
) {
    Column(
        modifier = modifier
            .fillMaxWidth()
            .background(LocalPocketColors.current.Warn.copy(alpha = 0.14f))
            .padding(horizontal = 12.dp, vertical = 8.dp)
            .testTag("noteEditor.remoteUpdateBanner"),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Icon(
                imageVector = Icons.Rounded.Sync,
                contentDescription = null,
                tint = LocalPocketColors.current.Warn,
                modifier = Modifier.size(18.dp),
            )
            Text(
                text = "Updated remotely by ${notice.actorLabel} — Reload or Compare",
                style = MaterialTheme.typography.bodySmall,
                fontWeight = FontWeight.SemiBold,
                color = LocalPocketColors.current.Text,
                modifier = Modifier.weight(1f),
            )
            IconButton(onClick = onDismiss, modifier = Modifier.size(48.dp)) {
                Icon(Icons.Rounded.Close, contentDescription = "Dismiss remote notice", tint = LocalPocketColors.current.TextDim, modifier = Modifier.size(18.dp))
            }
        }
        Row(
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            OutlinedButton(
                onClick = onReload,
                enabled = !isLoadingCompare,
                shape = RoundedCornerShape(8.dp),
                modifier = Modifier
                    .heightIn(min = 48.dp)
                    .testTag("noteEditor.remoteReloadButton"),
            ) {
                Text("Reload")
            }
            Button(
                onClick = onCompare,
                enabled = !isLoadingCompare,
                shape = RoundedCornerShape(8.dp),
                colors = ButtonDefaults.buttonColors(containerColor = LocalPocketColors.current.Warn, contentColor = Color.White),
                modifier = Modifier
                    .heightIn(min = 48.dp)
                    .testTag("noteEditor.remoteCompareButton"),
            ) {
                if (isLoadingCompare) {
                    CircularProgressIndicator(modifier = Modifier.size(14.dp), strokeWidth = 2.dp, color = Color.White)
                } else {
                    Text("Compare")
                }
            }
        }
    }
}

/** Stacked local-vs-server comparison dialog for remote SSE updates on dirty drafts. */
@Composable
fun NotesRemoteCompareDialog(
    notice: NativeRemoteNoteUpdateNotice,
    localDraft: String,
    isBusy: Boolean,
    onDismiss: () -> Unit,
    onReloadServer: () -> Unit,
    onOverwriteWithMine: (serverVersion: String) -> Unit,
) {
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("Updated Remotely") },
        text = {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Text(
                    text = "Edited remotely by ${notice.actorLabel}. Reload the server copy or explicitly overwrite it with your draft.",
                    style = MaterialTheme.typography.bodySmall,
                    color = LocalPocketColors.current.TextDim,
                )
                Text("Your Local Draft", style = MaterialTheme.typography.labelMedium, fontWeight = FontWeight.Bold, color = LocalPocketColors.current.Accent)
                Surface(
                    shape = RoundedCornerShape(8.dp),
                    color = LocalPocketColors.current.Elevated,
                    border = BorderStroke(1.dp, LocalPocketColors.current.Border),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    SelectionContainer {
                        Text(
                            text = localDraft,
                            style = MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace),
                            modifier = Modifier.padding(10.dp),
                        )
                    }
                }
                Text("Latest Server Version (${notice.actorLabel})", style = MaterialTheme.typography.labelMedium, fontWeight = FontWeight.Bold, color = LocalPocketColors.current.Warn)
                Surface(
                    shape = RoundedCornerShape(8.dp),
                    color = LocalPocketColors.current.Elevated,
                    border = BorderStroke(1.dp, LocalPocketColors.current.Border),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    SelectionContainer {
                        Text(
                            text = notice.serverContent ?: "(Tap Reload to load the server copy.)",
                            style = MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace),
                            modifier = Modifier.padding(10.dp),
                        )
                    }
                }
            }
        },
        confirmButton = {
            Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                OutlinedButton(
                    onClick = onReloadServer,
                    enabled = !isBusy,
                    modifier = Modifier.heightIn(min = 48.dp),
                ) {
                    Text("Reload")
                }
                if (notice.version.length >= 8) {
                    Button(
                        onClick = { onOverwriteWithMine(notice.version) },
                        enabled = !isBusy,
                        colors = ButtonDefaults.buttonColors(containerColor = LocalPocketColors.current.Danger),
                        modifier = Modifier.heightIn(min = 48.dp),
                    ) {
                        Text("Keep Mine", color = Color.White)
                    }
                }
            }
        },
        dismissButton = {
            TextButton(onClick = onDismiss, modifier = Modifier.heightIn(min = 48.dp)) {
                Text("Close")
            }
        },
    )
}
