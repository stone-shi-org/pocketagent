package com.shifamily.pocketagent.ui.notes

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.OpenInNew
import androidx.compose.material.icons.rounded.ChevronRight
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.ErrorOutline
import androidx.compose.material.icons.rounded.ExpandMore
import androidx.compose.material.icons.rounded.Link
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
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
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import com.shifamily.pocketagent.core.NativeNoteBacklinkFileGroup
import com.shifamily.pocketagent.core.NativeNoteBacklinksSnapshot
import com.shifamily.pocketagent.core.NativeNoteLocalLinkNode
import com.shifamily.pocketagent.core.NativeNoteLocalLinksSnapshot
import com.shifamily.pocketagent.core.NativeNoteUnlinkedMentionFileGroup
import com.shifamily.pocketagent.core.NativeNotesPathPolicy
import com.shifamily.pocketagent.ui.theme.LocalPocketColors

/**
 * Compact Backlinks toggle button rendered in the note reader header (`PA-458`).
 * Touch target is >= 48dp to satisfy Android accessibility invariants.
 */
@Composable
fun NotesBacklinksTriggerButton(
    linkedCount: Int,
    unlinkedCount: Int,
    outgoingCount: Int,
    isLoading: Boolean,
    isActive: Boolean,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = LocalPocketColors.current
    val total = linkedCount + unlinkedCount
    val container = if (isActive) colors.Accent else colors.Accent.copy(alpha = 0.10f)
    val content = if (isActive) Color.White else colors.Accent

    Surface(
        shape = RoundedCornerShape(10.dp),
        color = container,
        modifier = modifier
            .heightIn(min = 48.dp)
            .widthIn(min = 48.dp)
            .clip(RoundedCornerShape(10.dp))
            .clickable(onClick = onClick)
            .testTag("notesReader.backlinksButton"),
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            if (isLoading) {
                CircularProgressIndicator(
                    modifier = Modifier.size(14.dp),
                    strokeWidth = 2.dp,
                    color = content,
                )
            } else {
                Icon(
                    imageVector = Icons.Rounded.Link,
                    contentDescription = "Backlinks",
                    tint = content,
                    modifier = Modifier.size(16.dp),
                )
            }
            if (total > 0 || outgoingCount > 0) {
                Text(
                    text = if (outgoingCount > 0) "$total·$outgoingCount" else "$total",
                    style = MaterialTheme.typography.labelSmall,
                    fontWeight = FontWeight.Bold,
                    color = content,
                )
            }
        }
    }
}

/** Modal dialog wrapper presenting [NotesBacklinksPanel] on phones and narrow windows. */
@Composable
fun NotesBacklinksDialog(
    backlinks: NativeNoteBacklinksSnapshot?,
    localLinks: NativeNoteLocalLinksSnapshot?,
    isLoading: Boolean,
    errorMessage: String?,
    isLocked: Boolean,
    onSelectMention: (sourcePath: String, line: Int?) -> Unit,
    onRefresh: () -> Unit,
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
                .fillMaxWidth(0.94f)
                .heightIn(min = 320.dp, max = 640.dp),
        ) {
            NotesBacklinksPanel(
                backlinks = backlinks,
                localLinks = localLinks,
                isLoading = isLoading,
                errorMessage = errorMessage,
                isLocked = isLocked,
                onSelectMention = { path, line ->
                    onDismiss()
                    onSelectMention(path, line)
                },
                onRefresh = onRefresh,
                onClose = onDismiss,
            )
        }
    }
}

/**
 * Collapsible Backlinks side-panel displaying Linked mentions (with highlighted context),
 * Unlinked mentions, and Outgoing links (`PA-458`).
 */
@Composable
fun NotesBacklinksPanel(
    backlinks: NativeNoteBacklinksSnapshot?,
    localLinks: NativeNoteLocalLinksSnapshot?,
    isLoading: Boolean,
    errorMessage: String?,
    isLocked: Boolean,
    onSelectMention: (sourcePath: String, line: Int?) -> Unit,
    onRefresh: () -> Unit,
    onClose: () -> Unit,
    modifier: Modifier = Modifier,
) {
    if (isLocked) return
    val colors = LocalPocketColors.current
    var linkedExpanded by remember { mutableStateOf(true) }
    var unlinkedExpanded by remember { mutableStateOf(false) }
    var outgoingExpanded by remember { mutableStateOf(false) }
    var collapsedGroups by remember(backlinks?.targetPath) { mutableStateOf(emptySet<String>()) }

    LaunchedEffect(backlinks?.targetPath, backlinks?.linkedCount, backlinks?.unlinkedCount) {
        if (backlinks != null && backlinks.linkedCount == 0 && backlinks.unlinkedCount > 0) {
            unlinkedExpanded = true
        }
    }

    Column(
        modifier = modifier
            .fillMaxSize()
            .background(colors.Elevated)
            .testTag("notesBacklinks.panel"),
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
                imageVector = Icons.Rounded.Link,
                contentDescription = null,
                tint = colors.Accent,
                modifier = Modifier.size(18.dp),
            )
            Text(
                text = "Backlinks",
                style = MaterialTheme.typography.titleSmall,
                fontWeight = FontWeight.SemiBold,
                color = colors.Text,
                modifier = Modifier.weight(1f),
            )
            if (isLoading) {
                CircularProgressIndicator(
                    modifier = Modifier.size(16.dp),
                    strokeWidth = 2.dp,
                    color = colors.Accent,
                )
            }
            IconButton(
                onClick = onRefresh,
                enabled = !isLoading,
                modifier = Modifier.size(48.dp).testTag("notesBacklinks.refreshButton"),
            ) {
                Icon(Icons.Rounded.Refresh, contentDescription = "Refresh backlinks", tint = colors.TextDim)
            }
            IconButton(
                onClick = onClose,
                modifier = Modifier.size(48.dp).testTag("notesBacklinks.closeButton"),
            ) {
                Icon(Icons.Rounded.Close, contentDescription = "Close backlinks", tint = colors.TextDim)
            }
        }
        HorizontalDivider(color = colors.Border)

        // Summary chips
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .horizontalScroll(rememberScrollState())
                .padding(horizontal = 12.dp, vertical = 8.dp),
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            BacklinksCountChip("${backlinks?.linkedCount ?: 0} linked", colors.Accent)
            BacklinksCountChip("${backlinks?.unlinkedCount ?: 0} unlinked", colors.TextDim)
            BacklinksCountChip("${localLinks?.outgoingCount ?: 0} outgoing", colors.Ok)
        }
        HorizontalDivider(color = colors.Border)

        if (!errorMessage.isNullOrBlank()) {
            Row(
                modifier = Modifier.fillMaxWidth().padding(16.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Icon(Icons.Rounded.ErrorOutline, contentDescription = null, tint = colors.Danger)
                Text(errorMessage, style = MaterialTheme.typography.bodySmall, color = colors.TextDim)
            }
        } else {
            val linkedGroups = backlinks?.linked.orEmpty()
            val unlinkedGroups = backlinks?.unlinked.orEmpty()
            val outgoingNodes = localLinks?.outgoing.orEmpty()
            val targetTitleLower = backlinks?.targetTitle?.lowercase().orEmpty()

            LazyColumn(
                contentPadding = PaddingValues(12.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
                modifier = Modifier.weight(1f).fillMaxWidth(),
            ) {
                // Linked mentions header
                item(key = "sec:linked") {
                    BacklinksSectionToggle(
                        title = "Linked mentions",
                        count = backlinks?.linkedCount ?: 0,
                        expanded = linkedExpanded,
                        tag = "notesBacklinks.linkedToggle",
                        onToggle = { linkedExpanded = !linkedExpanded },
                    )
                }
                if (linkedExpanded) {
                    if (linkedGroups.isEmpty()) {
                        item(key = "empty:linked") {
                            Text(
                                text = "No linked mentions point to this note yet.",
                                style = MaterialTheme.typography.bodySmall,
                                color = colors.TextDim,
                                modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
                            )
                        }
                    } else {
                        items(linkedGroups, key = { "linked:${it.sourcePath}" }) { group ->
                            val key = "linked:${group.sourcePath}"
                            LinkedBacklinkGroupCard(
                                group = group,
                                collapsed = key in collapsedGroups,
                                onToggleCollapse = {
                                    collapsedGroups = if (key in collapsedGroups) {
                                        collapsedGroups - key
                                    } else {
                                        collapsedGroups + key
                                    }
                                },
                                onSelectMention = onSelectMention,
                            )
                        }
                    }
                }

                // Unlinked mentions header
                item(key = "sec:unlinked") {
                    HorizontalDivider(color = colors.Border, modifier = Modifier.padding(vertical = 4.dp))
                    BacklinksSectionToggle(
                        title = "Unlinked mentions",
                        count = backlinks?.unlinkedCount ?: 0,
                        expanded = unlinkedExpanded,
                        tag = "notesBacklinks.unlinkedToggle",
                        onToggle = { unlinkedExpanded = !unlinkedExpanded },
                    )
                }
                if (unlinkedExpanded) {
                    if (unlinkedGroups.isEmpty()) {
                        item(key = "empty:unlinked") {
                            Text(
                                text = "No unlinked mentions found in this vault.",
                                style = MaterialTheme.typography.bodySmall,
                                color = colors.TextDim,
                                modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
                            )
                        }
                    } else {
                        items(unlinkedGroups, key = { "unlinked:${it.sourcePath}" }) { group ->
                            val key = "unlinked:${group.sourcePath}"
                            UnlinkedBacklinkGroupCard(
                                group = group,
                                targetTitleLower = targetTitleLower,
                                collapsed = key in collapsedGroups,
                                onToggleCollapse = {
                                    collapsedGroups = if (key in collapsedGroups) {
                                        collapsedGroups - key
                                    } else {
                                        collapsedGroups + key
                                    }
                                },
                                onSelectMention = onSelectMention,
                            )
                        }
                    }
                }

                // Outgoing links header
                item(key = "sec:outgoing") {
                    HorizontalDivider(color = colors.Border, modifier = Modifier.padding(vertical = 4.dp))
                    BacklinksSectionToggle(
                        title = "Outgoing links",
                        count = outgoingNodes.size,
                        expanded = outgoingExpanded,
                        tag = "notesBacklinks.outgoingToggle",
                        onToggle = { outgoingExpanded = !outgoingExpanded },
                    )
                }
                if (outgoingExpanded) {
                    if (outgoingNodes.isEmpty()) {
                        item(key = "empty:outgoing") {
                            Text(
                                text = "This note does not link to other vault notes yet.",
                                style = MaterialTheme.typography.bodySmall,
                                color = colors.TextDim,
                                modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
                            )
                        }
                    } else {
                        items(outgoingNodes, key = { "out:${it.path}" }) { node ->
                            OutgoingLinkCard(node = node, onClick = { onSelectMention(node.path, null) })
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun BacklinksCountChip(label: String, tint: Color) {
    Surface(shape = CircleShape, color = tint.copy(alpha = 0.12f)) {
        Text(
            text = label,
            style = MaterialTheme.typography.labelSmall,
            fontWeight = FontWeight.SemiBold,
            color = tint,
            modifier = Modifier.padding(horizontal = 9.dp, vertical = 4.dp),
        )
    }
}

@Composable
private fun BacklinksSectionToggle(
    title: String,
    count: Int,
    expanded: Boolean,
    tag: String,
    onToggle: () -> Unit,
) {
    val colors = LocalPocketColors.current
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = 48.dp)
            .clip(RoundedCornerShape(8.dp))
            .clickable(onClick = onToggle)
            .padding(horizontal = 6.dp)
            .testTag(tag),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Icon(
            imageVector = if (expanded) Icons.Rounded.ExpandMore else Icons.Rounded.ChevronRight,
            contentDescription = null,
            tint = colors.TextDim,
            modifier = Modifier.size(18.dp),
        )
        Text(
            text = title,
            style = MaterialTheme.typography.labelLarge,
            fontWeight = FontWeight.SemiBold,
            color = colors.Text,
            modifier = Modifier.weight(1f),
        )
        Surface(shape = CircleShape, color = colors.Background) {
            Text(
                text = count.toString(),
                style = MaterialTheme.typography.labelSmall,
                color = colors.TextDim,
                modifier = Modifier.padding(horizontal = 8.dp, vertical = 2.dp),
            )
        }
    }
}

@Composable
private fun LinkedBacklinkGroupCard(
    group: NativeNoteBacklinkFileGroup,
    collapsed: Boolean,
    onToggleCollapse: () -> Unit,
    onSelectMention: (String, Int?) -> Unit,
) {
    val colors = LocalPocketColors.current
    val folder = remember(group.sourcePath) { NativeNotesPathPolicy.parentDir(group.sourcePath) }

    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            IconButton(onClick = onToggleCollapse, modifier = Modifier.size(48.dp)) {
                Icon(
                    imageVector = if (collapsed) Icons.Rounded.ChevronRight else Icons.Rounded.ExpandMore,
                    contentDescription = if (collapsed) "Expand" else "Collapse",
                    tint = colors.TextDim,
                )
            }
            Column(
                modifier = Modifier
                    .weight(1f)
                    .heightIn(min = 48.dp)
                    .clip(RoundedCornerShape(8.dp))
                    .clickable { onSelectMention(group.sourcePath, group.matches.firstOrNull()?.line) }
                    .padding(horizontal = 4.dp, vertical = 6.dp),
                verticalArrangement = Arrangement.Center,
            ) {
                Text(
                    text = group.sourceTitle,
                    style = MaterialTheme.typography.labelLarge,
                    fontWeight = FontWeight.SemiBold,
                    color = colors.Text,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                if (folder.isNotEmpty()) {
                    Text(
                        text = folder,
                        style = MaterialTheme.typography.labelSmall,
                        fontFamily = FontFamily.Monospace,
                        color = colors.TextDim,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
            Text(
                text = group.matches.size.toString(),
                style = MaterialTheme.typography.labelSmall,
                color = colors.TextDim,
                modifier = Modifier.padding(horizontal = 8.dp),
            )
        }

        if (!collapsed) {
            Column(
                modifier = Modifier.padding(start = 16.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                for (match in group.matches) {
                    val snippet = remember(match.context, match.matchStart, match.matchEnd, colors) {
                        buildHighlightedBacklinkSnippet(
                            context = match.context,
                            start = match.matchStart,
                            end = match.matchEnd,
                            highlightColor = colors.Accent,
                        )
                    }
                    Surface(
                        shape = RoundedCornerShape(10.dp),
                        color = colors.Background,
                        border = BorderStroke(1.dp, colors.Border),
                        modifier = Modifier
                            .fillMaxWidth()
                            .heightIn(min = 48.dp)
                            .clip(RoundedCornerShape(10.dp))
                            .clickable { onSelectMention(group.sourcePath, match.line) }
                            .testTag("notesBacklinks.match.${group.sourcePath}.${match.line}"),
                    ) {
                        Column(
                            modifier = Modifier.padding(horizontal = 10.dp, vertical = 8.dp),
                            verticalArrangement = Arrangement.spacedBy(4.dp),
                        ) {
                            Row(
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                Text(
                                    text = "L${match.line}",
                                    style = MaterialTheme.typography.labelSmall,
                                    fontFamily = FontFamily.Monospace,
                                    fontWeight = FontWeight.SemiBold,
                                    color = colors.Accent,
                                )
                                if (match.isEmbed) BacklinkBadge("embed")
                                match.heading?.takeIf { it.isNotEmpty() }?.let { BacklinkBadge("#$it") }
                                match.blockRef?.takeIf { it.isNotEmpty() }?.let { BacklinkBadge("#^$it") }
                            }
                            Text(
                                text = snippet,
                                style = MaterialTheme.typography.bodySmall,
                                color = colors.Text,
                                maxLines = 3,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun UnlinkedBacklinkGroupCard(
    group: NativeNoteUnlinkedMentionFileGroup,
    targetTitleLower: String,
    collapsed: Boolean,
    onToggleCollapse: () -> Unit,
    onSelectMention: (String, Int?) -> Unit,
) {
    val colors = LocalPocketColors.current
    val folder = remember(group.sourcePath) { NativeNotesPathPolicy.parentDir(group.sourcePath) }

    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            IconButton(onClick = onToggleCollapse, modifier = Modifier.size(48.dp)) {
                Icon(
                    imageVector = if (collapsed) Icons.Rounded.ChevronRight else Icons.Rounded.ExpandMore,
                    contentDescription = if (collapsed) "Expand" else "Collapse",
                    tint = colors.TextDim,
                )
            }
            Column(
                modifier = Modifier
                    .weight(1f)
                    .heightIn(min = 48.dp)
                    .clip(RoundedCornerShape(8.dp))
                    .clickable { onSelectMention(group.sourcePath, group.matches.firstOrNull()?.line) }
                    .padding(horizontal = 4.dp, vertical = 6.dp),
                verticalArrangement = Arrangement.Center,
            ) {
                Text(
                    text = group.sourceTitle,
                    style = MaterialTheme.typography.labelLarge,
                    fontWeight = FontWeight.SemiBold,
                    color = colors.Text,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                if (folder.isNotEmpty()) {
                    Text(
                        text = folder,
                        style = MaterialTheme.typography.labelSmall,
                        fontFamily = FontFamily.Monospace,
                        color = colors.TextDim,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
            Text(
                text = group.matches.size.toString(),
                style = MaterialTheme.typography.labelSmall,
                color = colors.TextDim,
                modifier = Modifier.padding(horizontal = 8.dp),
            )
        }

        if (!collapsed) {
            Column(
                modifier = Modifier.padding(start = 16.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                for (match in group.matches) {
                    val snippet = remember(match.context, match.matchStart, match.matchEnd, colors) {
                        buildHighlightedBacklinkSnippet(
                            context = match.context,
                            start = match.matchStart,
                            end = match.matchEnd,
                            highlightColor = colors.Warn,
                        )
                    }
                    Surface(
                        shape = RoundedCornerShape(10.dp),
                        color = colors.Background,
                        border = BorderStroke(1.dp, colors.Border),
                        modifier = Modifier
                            .fillMaxWidth()
                            .heightIn(min = 48.dp)
                            .clip(RoundedCornerShape(10.dp))
                            .clickable { onSelectMention(group.sourcePath, match.line) }
                            .testTag("notesBacklinks.unlinked.${group.sourcePath}.${match.line}"),
                    ) {
                        Column(
                            modifier = Modifier.padding(horizontal = 10.dp, vertical = 8.dp),
                            verticalArrangement = Arrangement.spacedBy(4.dp),
                        ) {
                            Row(
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                Text(
                                    text = "L${match.line}",
                                    style = MaterialTheme.typography.labelSmall,
                                    fontFamily = FontFamily.Monospace,
                                    fontWeight = FontWeight.SemiBold,
                                    color = colors.Warn,
                                )
                                if (match.matchedTerm.isNotEmpty() &&
                                    match.matchedTerm.lowercase() != targetTitleLower
                                ) {
                                    BacklinkBadge("alias: ${match.matchedTerm}")
                                }
                            }
                            Text(
                                text = snippet,
                                style = MaterialTheme.typography.bodySmall,
                                color = colors.Text,
                                maxLines = 3,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun OutgoingLinkCard(
    node: NativeNoteLocalLinkNode,
    onClick: () -> Unit,
) {
    val colors = LocalPocketColors.current
    val folder = remember(node.path) { NativeNotesPathPolicy.parentDir(node.path) }
    Surface(
        shape = RoundedCornerShape(10.dp),
        color = colors.Background,
        border = BorderStroke(1.dp, colors.Border),
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = 48.dp)
            .clip(RoundedCornerShape(10.dp))
            .clickable(onClick = onClick),
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 10.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Icon(
                imageVector = Icons.AutoMirrored.Rounded.OpenInNew,
                contentDescription = null,
                tint = colors.Accent,
                modifier = Modifier.size(16.dp),
            )
            Column(modifier = Modifier.weight(1f)) {
                Text(
                    text = node.title,
                    style = MaterialTheme.typography.bodySmall,
                    fontWeight = FontWeight.Medium,
                    color = colors.Text,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                if (folder.isNotEmpty()) {
                    Text(
                        text = folder,
                        style = MaterialTheme.typography.labelSmall,
                        fontFamily = FontFamily.Monospace,
                        color = colors.TextDim,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
            if (node.count > 1) {
                Text(
                    text = "×${node.count}",
                    style = MaterialTheme.typography.labelSmall,
                    color = colors.TextDim,
                )
            }
        }
    }
}

@Composable
private fun BacklinkBadge(text: String) {
    val colors = LocalPocketColors.current
    Surface(shape = CircleShape, color = colors.Elevated) {
        Text(
            text = text,
            style = MaterialTheme.typography.labelSmall,
            color = colors.TextDim,
            modifier = Modifier.padding(horizontal = 6.dp, vertical = 1.dp),
        )
    }
}

private fun buildHighlightedBacklinkSnippet(
    context: String,
    start: Int,
    end: Int,
    highlightColor: Color,
): AnnotatedString = buildAnnotatedString {
    val safeStart = start.coerceIn(0, context.length)
    val safeEnd = end.coerceIn(safeStart, context.length)
    if (safeEnd <= safeStart) {
        append(context)
        return@buildAnnotatedString
    }
    if (safeStart > 0) append(context.substring(0, safeStart))
    withStyle(
        SpanStyle(
            color = highlightColor,
            background = highlightColor.copy(alpha = 0.20f),
            fontWeight = FontWeight.SemiBold,
        ),
    ) {
        append(context.substring(safeStart, safeEnd))
    }
    if (safeEnd < context.length) append(context.substring(safeEnd))
}
