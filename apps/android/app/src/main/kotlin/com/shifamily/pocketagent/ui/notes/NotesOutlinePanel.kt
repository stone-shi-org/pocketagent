package com.shifamily.pocketagent.ui.notes

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.FormatListBulleted
import androidx.compose.material.icons.rounded.ChevronRight
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.ExpandMore
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.VerticalDivider
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import com.shifamily.pocketagent.core.NativeNoteOutlineExtractor
import com.shifamily.pocketagent.core.NativeNoteOutlineHeading
import com.shifamily.pocketagent.core.NativeNotesUiState
import com.shifamily.pocketagent.ui.theme.LocalPocketColors

/**
 * Compact Outline / TOC toggle button rendered in the note reader header (`PA-457`).
 * Enforces >= 48dp touch target.
 */
@Composable
fun NotesOutlineTriggerButton(
    headingCount: Int,
    isActive: Boolean,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = LocalPocketColors.current
    val container = if (isActive) colors.Accent else colors.Accent.copy(alpha = 0.10f)
    val content = if (isActive) Color.White else colors.Accent

    Surface(
        shape = RoundedCornerShape(10.dp),
        color = container,
        modifier = modifier
            .heightIn(min = 48.dp)
            .widthIn(min = 48.dp)
            .clip(RoundedCornerShape(10.dp))
            .clickable(role = Role.Button, onClick = onClick)
            .testTag("notesReader.outlineButton"),
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            Icon(
                imageVector = Icons.AutoMirrored.Rounded.FormatListBulleted,
                contentDescription = "Outline",
                tint = content,
                modifier = Modifier.size(16.dp),
            )
            if (headingCount > 0) {
                Text(
                    text = headingCount.toString(),
                    style = MaterialTheme.typography.labelSmall,
                    fontWeight = FontWeight.Bold,
                    color = content,
                )
            }
        }
    }
}

/** Modal dialog presenting [NotesOutlinePanel] on phones and narrow windows. */
@Composable
fun NotesOutlineDialog(
    headings: List<NativeNoteOutlineHeading>,
    activeHeadingId: String?,
    isLocked: Boolean,
    onSelectHeading: (NativeNoteOutlineHeading) -> Unit,
    onDismiss: () -> Unit,
) {
    if (isLocked) return
    Dialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(usePlatformDefaultWidth = false),
    ) {
        Surface(
            shape = RoundedCornerShape(18.dp),
            color = LocalPocketColors.current.Elevated,
            border = BorderStroke(1.dp, LocalPocketColors.current.Border),
            modifier = Modifier
                .fillMaxWidth(0.92f)
                .heightIn(min = 280.dp, max = 600.dp),
        ) {
            NotesOutlinePanel(
                headings = headings,
                activeHeadingId = activeHeadingId,
                isLocked = isLocked,
                onSelectHeading = { heading ->
                    onDismiss()
                    onSelectHeading(heading)
                },
                onClose = onDismiss,
            )
        }
    }
}

/**
 * Collapsible Outline / Table of Contents panel (`PA-457`).
 * Displays H1–H6 headings with depth indentation, collapse-to-level pills, per-heading
 * collapse toggles, and active-section highlight.
 */
@Composable
fun NotesOutlinePanel(
    headings: List<NativeNoteOutlineHeading>,
    activeHeadingId: String?,
    isLocked: Boolean,
    onSelectHeading: (NativeNoteOutlineHeading) -> Unit,
    onClose: () -> Unit,
    modifier: Modifier = Modifier,
) {
    if (isLocked) return
    val colors = LocalPocketColors.current
    var collapsedIds by remember(headings) { mutableStateOf(emptySet<String>()) }
    val minLevel = remember(headings) { headings.minOfOrNull { it.level } ?: 1 }

    Column(
        modifier = modifier
            .fillMaxSize()
            .background(colors.Elevated)
            .testTag("notesOutline.panel"),
    ) {
        // Header
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .background(colors.Background)
                .padding(horizontal = 12.dp, vertical = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Icon(
                imageVector = Icons.AutoMirrored.Rounded.FormatListBulleted,
                contentDescription = null,
                tint = colors.Accent,
                modifier = Modifier.size(18.dp),
            )
            Text(
                text = "Outline",
                style = MaterialTheme.typography.titleSmall,
                fontWeight = FontWeight.SemiBold,
                color = colors.Text,
                modifier = Modifier.weight(1f),
            )
            if (headings.isNotEmpty()) {
                Text(
                    text = "${headings.size}",
                    style = MaterialTheme.typography.labelSmall,
                    fontFamily = FontFamily.Monospace,
                    color = colors.TextDim,
                )
            }
            IconButton(
                onClick = onClose,
                modifier = Modifier
                    .size(48.dp)
                    .testTag("notesOutline.closeButton"),
            ) {
                Icon(
                    imageVector = Icons.Rounded.Close,
                    contentDescription = "Close outline",
                    tint = colors.TextDim,
                )
            }
        }
        HorizontalDivider(color = colors.Border)

        // Collapse-to-level pills
        if (headings.any { it.hasChildren }) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .horizontalScroll(rememberScrollState())
                    .padding(horizontal = 10.dp, vertical = 6.dp),
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                OutlineLevelChip(
                    label = "All",
                    selected = collapsedIds.isEmpty(),
                    onClick = { collapsedIds = emptySet() },
                )
                for (lvl in 1..3) {
                    val targetCollapsed = remember(headings, lvl) {
                        NativeNoteOutlineExtractor.collapseToLevel(headings, lvl)
                    }
                    OutlineLevelChip(
                        label = "H$lvl",
                        selected = collapsedIds == targetCollapsed && collapsedIds.isNotEmpty(),
                        onClick = { collapsedIds = targetCollapsed },
                    )
                }
            }
            HorizontalDivider(color = colors.Border)
        }

        if (headings.isEmpty()) {
            Box(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth()
                    .padding(20.dp),
                contentAlignment = Alignment.Center,
            ) {
                Text(
                    text = "No headings in this note yet.",
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.TextDim,
                )
            }
        } else {
            LazyColumn(
                contentPadding = PaddingValues(vertical = 8.dp, horizontal = 8.dp),
                verticalArrangement = Arrangement.spacedBy(2.dp),
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth(),
            ) {
                itemsIndexed(
                    items = headings,
                    key = { idx, h -> "$idx:${h.id}" },
                ) { idx, heading ->
                    val visible = NativeNoteOutlineExtractor.isHeadingVisible(
                        headings = headings,
                        index = idx,
                        collapsedIds = collapsedIds,
                    )
                    if (visible) {
                        val isCollapsed = heading.id in collapsedIds
                        val isActive = activeHeadingId == heading.id
                        val indentDp = ((heading.level - minLevel).coerceIn(0, 5) * 14).dp

                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .heightIn(min = 48.dp)
                                .clip(RoundedCornerShape(10.dp))
                                .background(
                                    if (isActive) colors.Accent.copy(alpha = 0.14f) else Color.Transparent,
                                )
                                .clickable(role = Role.Button) { onSelectHeading(heading) }
                                .padding(start = 4.dp + indentDp, end = 8.dp)
                                .testTag("notesOutline.item.${heading.id}"),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            if (heading.hasChildren) {
                                IconButton(
                                    onClick = {
                                        collapsedIds = if (isCollapsed) {
                                            collapsedIds - heading.id
                                        } else {
                                            collapsedIds + heading.id
                                        }
                                    },
                                    modifier = Modifier.size(40.dp),
                                ) {
                                    Icon(
                                        imageVector = if (isCollapsed) {
                                            Icons.Rounded.ChevronRight
                                        } else {
                                            Icons.Rounded.ExpandMore
                                        },
                                        contentDescription = if (isCollapsed) "Expand section" else "Collapse section",
                                        tint = colors.TextDim,
                                        modifier = Modifier.size(18.dp),
                                    )
                                }
                            } else {
                                Spacer(Modifier.width(12.dp))
                            }

                            Text(
                                text = heading.text,
                                style = if (heading.level <= 2) {
                                    MaterialTheme.typography.bodyMedium
                                } else {
                                    MaterialTheme.typography.bodySmall
                                },
                                fontWeight = when {
                                    isActive -> FontWeight.SemiBold
                                    heading.level == 1 -> FontWeight.SemiBold
                                    heading.level == 2 -> FontWeight.Medium
                                    else -> FontWeight.Normal
                                },
                                color = if (isActive) colors.Accent else colors.Text,
                                maxLines = 2,
                                overflow = TextOverflow.Ellipsis,
                                modifier = Modifier.weight(1f),
                            )

                            Spacer(Modifier.width(6.dp))
                            Text(
                                text = "H${heading.level}",
                                style = MaterialTheme.typography.labelSmall,
                                fontFamily = FontFamily.Monospace,
                                color = if (isActive) colors.Accent else colors.TextDim.copy(alpha = 0.7f),
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun OutlineLevelChip(
    label: String,
    selected: Boolean,
    onClick: () -> Unit,
) {
    val colors = LocalPocketColors.current
    Surface(
        shape = CircleShape,
        color = if (selected) colors.Accent else colors.Background,
        border = BorderStroke(1.dp, if (selected) colors.Accent else colors.Border),
        modifier = Modifier
            .heightIn(min = 36.dp)
            .clip(CircleShape)
            .clickable(role = Role.Button, onClick = onClick),
    ) {
        Box(
            modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp),
            contentAlignment = Alignment.Center,
        ) {
            Text(
                text = label,
                style = MaterialTheme.typography.labelSmall,
                fontWeight = FontWeight.SemiBold,
                color = if (selected) Color.White else colors.TextDim,
            )
        }
    }
}

/**
 * Adaptive side-panel host uniting Outline (PA-457) and Backlinks (PA-458) for
 * `NativeNoteReaderScreen`. Docks a 288dp right-hand panel on wide panes (`>= 720dp`)
 * and presents a modal dialog on phones/narrow panes.
 */
@Composable
internal fun NotesReaderSidePanelsHost(
    showOutline: Boolean,
    showBacklinks: Boolean,
    headings: List<NativeNoteOutlineHeading>,
    activeHeadingId: String?,
    uiState: NativeNotesUiState,
    isLocked: Boolean,
    onSelectOutlineHeading: (NativeNoteOutlineHeading) -> Unit,
    onCloseOutline: () -> Unit,
    onSelectBacklinkMention: ((String, Int?) -> Unit)?,
    onRefreshBacklinks: (() -> Unit)?,
    onCloseBacklinks: () -> Unit,
    modifier: Modifier = Modifier,
    content: @Composable (Modifier) -> Unit,
) {
    BoxWithConstraints(modifier = modifier.fillMaxWidth()) {
        val isWide = maxWidth >= 720.dp
        val dockOutline = showOutline && !isLocked && isWide
        val dockBacklinks = !dockOutline && showBacklinks && !isLocked && isWide && onSelectBacklinkMention != null

        Row(modifier = Modifier.fillMaxSize()) {
            content(Modifier.weight(1f).fillMaxHeight())
            if (dockOutline) {
                VerticalDivider(color = LocalPocketColors.current.Border)
                NotesOutlinePanel(
                    headings = headings,
                    activeHeadingId = activeHeadingId,
                    isLocked = isLocked,
                    onSelectHeading = onSelectOutlineHeading,
                    onClose = onCloseOutline,
                    modifier = Modifier
                        .width(288.dp)
                        .fillMaxHeight(),
                )
            } else if (dockBacklinks) {
                VerticalDivider(color = LocalPocketColors.current.Border)
                NotesBacklinksPanel(
                    backlinks = uiState.backlinksSnapshot,
                    localLinks = uiState.localLinksSnapshot,
                    isLoading = uiState.isLoadingBacklinks,
                    errorMessage = uiState.backlinksErrorMessage,
                    isLocked = isLocked,
                    onSelectMention = { path, line -> onSelectBacklinkMention.invoke(path, line) },
                    onRefresh = { onRefreshBacklinks?.invoke() },
                    onClose = onCloseBacklinks,
                    modifier = Modifier
                        .width(288.dp)
                        .fillMaxHeight(),
                )
            }
        }

        if (showOutline && !isLocked && !dockOutline) {
            NotesOutlineDialog(
                headings = headings,
                activeHeadingId = activeHeadingId,
                isLocked = isLocked,
                onSelectHeading = onSelectOutlineHeading,
                onDismiss = onCloseOutline,
            )
        } else if (showBacklinks && !isLocked && !dockBacklinks && onSelectBacklinkMention != null) {
            NotesBacklinksDialog(
                backlinks = uiState.backlinksSnapshot,
                localLinks = uiState.localLinksSnapshot,
                isLoading = uiState.isLoadingBacklinks,
                errorMessage = uiState.backlinksErrorMessage,
                isLocked = isLocked,
                onSelectMention = { path, line -> onSelectBacklinkMention.invoke(path, line) },
                onRefresh = { onRefreshBacklinks?.invoke() },
                onDismiss = onCloseBacklinks,
            )
        }
    }
}
