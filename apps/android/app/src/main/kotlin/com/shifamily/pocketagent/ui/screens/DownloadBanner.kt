package com.shifamily.pocketagent.ui.screens

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.CheckCircle
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.ErrorOutline
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.shifamily.pocketagent.download.DownloadBannerState
import com.shifamily.pocketagent.ui.theme.PocketColors

/**
 * Non-blocking status banner for authenticated OkHttp downloads saved via scoped
 * `MediaStore.Downloads` with a 1-tap "Save As..." Android SAF (`CreateDocument`) action.
 */
@Composable
fun DownloadBanner(
    state: DownloadBannerState,
    onSaveAsSaf: (DownloadBannerState.Completed) -> Unit,
    onDismiss: () -> Unit,
    modifier: Modifier = Modifier,
) {
    Surface(
        modifier = modifier
            .fillMaxWidth()
            .padding(horizontal = 12.dp, vertical = 10.dp)
            .testTag("download.banner"),
        shape = RoundedCornerShape(14.dp),
        color = PocketColors.Elevated,
        shadowElevation = 6.dp,
        border = BorderStroke(1.dp, PocketColors.Border),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(start = 14.dp, end = 6.dp, top = 8.dp, bottom = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            when (state) {
                is DownloadBannerState.InProgress -> {
                    CircularProgressIndicator(
                        modifier = Modifier.size(18.dp),
                        strokeWidth = 2.dp,
                        color = PocketColors.Accent,
                    )
                    Text(
                        text = "Downloading ${state.filename}…",
                        style = MaterialTheme.typography.bodyMedium,
                        color = PocketColors.Text,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f),
                    )
                }

                is DownloadBannerState.Completed -> {
                    Icon(
                        imageVector = Icons.Rounded.CheckCircle,
                        contentDescription = null,
                        tint = PocketColors.Ok,
                        modifier = Modifier.size(20.dp),
                    )
                    Text(
                        text = if (state.savedViaSaf) {
                            "Saved ${state.filename}"
                        } else {
                            "Saved ${state.filename} to Downloads"
                        },
                        style = MaterialTheme.typography.bodyMedium,
                        fontWeight = FontWeight.Medium,
                        color = PocketColors.Text,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f),
                    )
                    if (!state.savedViaSaf) {
                        TextButton(
                            onClick = { onSaveAsSaf(state) },
                            modifier = Modifier.testTag("download.saveAsButton"),
                        ) {
                            Text("Save As…", color = PocketColors.Accent)
                        }
                    }
                    IconButton(
                        onClick = onDismiss,
                        modifier = Modifier.testTag("download.dismissButton"),
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.Close,
                            contentDescription = "Dismiss",
                            tint = PocketColors.TextDim,
                            modifier = Modifier.size(18.dp),
                        )
                    }
                }

                is DownloadBannerState.Failed -> {
                    Icon(
                        imageVector = Icons.Rounded.ErrorOutline,
                        contentDescription = null,
                        tint = PocketColors.Danger,
                        modifier = Modifier.size(20.dp),
                    )
                    Text(
                        text = state.message,
                        style = MaterialTheme.typography.bodyMedium,
                        color = PocketColors.Text,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f),
                    )
                    IconButton(
                        onClick = onDismiss,
                        modifier = Modifier.testTag("download.dismissButton"),
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.Close,
                            contentDescription = "Dismiss",
                            tint = PocketColors.TextDim,
                            modifier = Modifier.size(18.dp),
                        )
                    }
                }
            }
        }
    }
}
