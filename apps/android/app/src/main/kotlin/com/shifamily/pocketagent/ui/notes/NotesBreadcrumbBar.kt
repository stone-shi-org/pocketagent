package com.shifamily.pocketagent.ui.notes

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.KeyboardArrowLeft
import androidx.compose.material.icons.automirrored.rounded.KeyboardArrowRight
import androidx.compose.material.icons.rounded.ChevronRight
import androidx.compose.material.icons.rounded.Description
import androidx.compose.material.icons.rounded.Folder
import androidx.compose.material.icons.rounded.Inventory2
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.shifamily.pocketagent.core.NativeNotePathBreadcrumb
import com.shifamily.pocketagent.core.NativeNotePathBreadcrumbBuilder
import com.shifamily.pocketagent.core.NativeNotePathBreadcrumbKind
import com.shifamily.pocketagent.ui.theme.LocalPocketColors

/**
 * Compact Back / Forward history + clickable folder/note breadcrumbs strip (`PA-457`).
 * All interactive controls enforce >= 48dp touch targets for Android accessibility.
 */
@Composable
fun NotesBreadcrumbBar(
    vaultName: String?,
    notePath: String,
    canNavigateBack: Boolean,
    canNavigateForward: Boolean,
    onNavigateBack: () -> Unit,
    onNavigateForward: () -> Unit,
    onSelectFolderBreadcrumb: (folderPath: String) -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = LocalPocketColors.current
    val breadcrumbs = remember(vaultName, notePath) {
        NativeNotePathBreadcrumbBuilder.build(vaultName = vaultName, notePath = notePath)
    }

    Row(
        modifier = modifier
            .fillMaxWidth()
            .background(colors.Elevated.copy(alpha = 0.55f))
            .padding(horizontal = 4.dp, vertical = 2.dp)
            .testTag("notesReader.breadcrumbBar"),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        IconButton(
            onClick = onNavigateBack,
            enabled = canNavigateBack,
            modifier = Modifier
                .size(48.dp)
                .testTag("notesReader.historyBackButton"),
        ) {
            Icon(
                imageVector = Icons.AutoMirrored.Rounded.KeyboardArrowLeft,
                contentDescription = "Back in note history (Alt+Left)",
                tint = if (canNavigateBack) colors.Text else colors.TextDim.copy(alpha = 0.35f),
            )
        }

        IconButton(
            onClick = onNavigateForward,
            enabled = canNavigateForward,
            modifier = Modifier
                .size(48.dp)
                .testTag("notesReader.historyForwardButton"),
        ) {
            Icon(
                imageVector = Icons.AutoMirrored.Rounded.KeyboardArrowRight,
                contentDescription = "Forward in note history (Alt+Right)",
                tint = if (canNavigateForward) colors.Text else colors.TextDim.copy(alpha = 0.35f),
            )
        }

        Row(
            modifier = Modifier
                .weight(1f)
                .horizontalScroll(rememberScrollState())
                .padding(end = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            breadcrumbs.forEachIndexed { idx, crumb ->
                if (idx > 0) {
                    Icon(
                        imageVector = Icons.Rounded.ChevronRight,
                        contentDescription = null,
                        tint = colors.TextDim.copy(alpha = 0.6f),
                        modifier = Modifier.size(16.dp),
                    )
                }
                NotesBreadcrumbChip(
                    crumb = crumb,
                    onClick = if (!crumb.isCurrent) {
                        { onSelectFolderBreadcrumb(crumb.folderPath) }
                    } else {
                        null
                    },
                )
            }
        }
    }
}

@Composable
private fun NotesBreadcrumbChip(
    crumb: NativeNotePathBreadcrumb,
    onClick: (() -> Unit)?,
) {
    val colors = LocalPocketColors.current
    val icon = when (crumb.kind) {
        NativeNotePathBreadcrumbKind.VAULT -> Icons.Rounded.Inventory2
        NativeNotePathBreadcrumbKind.FOLDER -> Icons.Rounded.Folder
        NativeNotePathBreadcrumbKind.NOTE -> Icons.Rounded.Description
    }
    val tint = when {
        crumb.isCurrent -> colors.Text
        crumb.kind == NativeNotePathBreadcrumbKind.VAULT -> colors.Accent
        else -> colors.TextDim
    }
    val baseMod = Modifier
        .heightIn(min = 48.dp)
        .clip(RoundedCornerShape(8.dp))
        .then(
            if (onClick != null) {
                Modifier.clickable(role = Role.Button, onClick = onClick)
            } else {
                Modifier
            },
        )
        .padding(horizontal = 6.dp)
        .testTag("notesReader.breadcrumb.${crumb.id}")

    Row(
        modifier = baseMod,
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Icon(
            imageVector = icon,
            contentDescription = null,
            tint = tint,
            modifier = Modifier.size(14.dp),
        )
        Text(
            text = crumb.label,
            style = MaterialTheme.typography.labelMedium,
            fontWeight = if (crumb.isCurrent) FontWeight.SemiBold else FontWeight.Medium,
            color = tint,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}
