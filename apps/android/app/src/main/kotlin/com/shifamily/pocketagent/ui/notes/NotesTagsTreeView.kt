package com.shifamily.pocketagent.ui.notes

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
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
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.ChevronRight
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.Description
import androidx.compose.material.icons.rounded.ExpandMore
import androidx.compose.material.icons.rounded.Search
import androidx.compose.material.icons.rounded.Tag
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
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
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.shifamily.pocketagent.core.NativeNotesPathPolicy
import com.shifamily.pocketagent.core.NativeNotesSidebarMode
import com.shifamily.pocketagent.core.NativeTagSortMode
import com.shifamily.pocketagent.core.NativeTagTreeNode
import com.shifamily.pocketagent.ui.theme.LocalPocketColors

private data class FlattenedTagRow(
    val node: NativeTagTreeNode,
    val depth: Int,
    val isCollapsed: Boolean,
)

/** Segmented `Files | Tags` sidebar switcher (`PA-458`) with >= 48dp touch targets. */
@Composable
fun NotesSidebarModeToggle(
    selectedMode: NativeNotesSidebarMode,
    tagCount: Int,
    onSelectMode: (NativeNotesSidebarMode) -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = LocalPocketColors.current
    Surface(
        shape = RoundedCornerShape(12.dp),
        color = colors.Elevated,
        border = BorderStroke(1.dp, colors.Border),
        modifier = modifier,
    ) {
        Row(
            modifier = Modifier.padding(3.dp),
            horizontalArrangement = Arrangement.spacedBy(3.dp),
        ) {
            for (mode in NativeNotesSidebarMode.entries) {
                val active = mode == selectedMode
                val label = if (mode == NativeNotesSidebarMode.TAGS && tagCount > 0) {
                    "Tags ($tagCount)"
                } else {
                    mode.label
                }
                Surface(
                    shape = RoundedCornerShape(9.dp),
                    color = if (active) colors.Accent else Color.Transparent,
                    modifier = Modifier
                        .weight(1f)
                        .heightIn(min = 48.dp)
                        .clip(RoundedCornerShape(9.dp))
                        .clickable { onSelectMode(mode) }
                        .testTag("notesBrowser.sidebarMode.${mode.name.lowercase()}"),
                ) {
                    Box(contentAlignment = Alignment.Center, modifier = Modifier.padding(horizontal = 8.dp)) {
                        Text(
                            text = label,
                            style = MaterialTheme.typography.labelMedium,
                            fontWeight = if (active) FontWeight.SemiBold else FontWeight.Medium,
                            color = if (active) Color.White else colors.Text,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
            }
        }
    }
}

/**
 * Hierarchical nested `#area/subtopic` Tags tree view (`PA-458`) with count/A-Z sort,
 * tag filter input, and matching notes list when a tag is active.
 */
@Composable
fun NotesTagsTreeView(
    nodes: List<NativeTagTreeNode>,
    totalTagCount: Int,
    filterQuery: String,
    sortMode: NativeTagSortMode,
    selectedTag: String?,
    matchingPaths: List<String>,
    activeDocumentPath: String?,
    isLoadingTags: Boolean,
    isLoadingMatches: Boolean,
    errorMessage: String?,
    onFilterQueryChange: (String) -> Unit,
    onToggleSortMode: () -> Unit,
    onSelectTag: (String) -> Unit,
    onClearTag: () -> Unit,
    onOpenNotePath: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = LocalPocketColors.current
    var collapsedTags by remember { mutableStateOf(emptySet<String>()) }

    val flattened = remember(nodes, collapsedTags, filterQuery) {
        val out = ArrayList<FlattenedTagRow>()
        val isFiltering = filterQuery.trim().isNotEmpty()
        fun walk(list: List<NativeTagTreeNode>, depth: Int) {
            for (node in list) {
                val collapsed = !isFiltering && node.fullTag in collapsedTags
                out.add(FlattenedTagRow(node, depth, collapsed))
                if (node.children.isNotEmpty() && !collapsed) {
                    walk(node.children, depth + 1)
                }
            }
        }
        walk(nodes, 0)
        out
    }

    Column(
        modifier = modifier
            .fillMaxSize()
            .testTag("notesTags.container"),
    ) {
        // Filter + Sort controls
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 10.dp, vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            OutlinedTextField(
                value = filterQuery,
                onValueChange = onFilterQueryChange,
                placeholder = { Text("Filter tags…", style = MaterialTheme.typography.bodySmall) },
                leadingIcon = {
                    Icon(Icons.Rounded.Search, contentDescription = null, tint = colors.TextDim, modifier = Modifier.size(18.dp))
                },
                trailingIcon = {
                    if (filterQuery.isNotEmpty()) {
                        IconButton(onClick = { onFilterQueryChange("") }) {
                            Icon(Icons.Rounded.Close, contentDescription = "Clear filter", tint = colors.TextDim)
                        }
                    }
                },
                singleLine = true,
                textStyle = MaterialTheme.typography.bodySmall.copy(color = colors.Text),
                colors = OutlinedTextFieldDefaults.colors(
                    focusedBorderColor = colors.Accent,
                    unfocusedBorderColor = colors.Border,
                    focusedContainerColor = colors.Background,
                    unfocusedContainerColor = colors.Background,
                ),
                shape = RoundedCornerShape(10.dp),
                modifier = Modifier.weight(1f).testTag("notesTags.filterField"),
            )

            OutlinedButton(
                onClick = onToggleSortMode,
                shape = RoundedCornerShape(10.dp),
                border = BorderStroke(1.dp, colors.Border),
                contentPadding = PaddingValues(horizontal = 10.dp, vertical = 4.dp),
                modifier = Modifier.heightIn(min = 48.dp).testTag("notesTags.sortButton"),
            ) {
                Text(
                    text = sortMode.label,
                    style = MaterialTheme.typography.labelMedium,
                    fontWeight = FontWeight.SemiBold,
                    color = colors.Accent,
                )
            }
        }

        if (selectedTag != null) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(colors.Accent.copy(alpha = 0.10f))
                    .padding(horizontal = 12.dp, vertical = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Icon(Icons.Rounded.Tag, contentDescription = null, tint = colors.Accent, modifier = Modifier.size(16.dp))
                Text(
                    text = "#$selectedTag (${matchingPaths.size})",
                    style = MaterialTheme.typography.labelMedium,
                    fontWeight = FontWeight.SemiBold,
                    color = colors.Text,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                if (isLoadingMatches) {
                    CircularProgressIndicator(modifier = Modifier.size(14.dp), strokeWidth = 2.dp, color = colors.Accent)
                }
                TextButton(
                    onClick = onClearTag,
                    modifier = Modifier.heightIn(min = 48.dp).testTag("notesTags.clearTagButton"),
                ) {
                    Text("Clear", style = MaterialTheme.typography.labelMedium, color = colors.Accent)
                }
            }
        }

        if (!errorMessage.isNullOrBlank()) {
            Text(
                text = errorMessage,
                style = MaterialTheme.typography.bodySmall,
                color = colors.Danger,
                modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp),
            )
        }

        HorizontalDivider(color = colors.Border)

        LazyColumn(
            contentPadding = PaddingValues(horizontal = 8.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(4.dp),
            modifier = Modifier.weight(1f).fillMaxWidth(),
        ) {
            if (selectedTag != null) {
                item(key = "tag-matches-header") {
                    Text(
                        text = "Notes tagged #$selectedTag",
                        style = MaterialTheme.typography.labelSmall,
                        fontWeight = FontWeight.SemiBold,
                        color = colors.TextDim,
                        modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
                    )
                }
                if (matchingPaths.isEmpty() && !isLoadingMatches) {
                    item(key = "tag-matches-empty") {
                        Text(
                            text = "No notes match #$selectedTag.",
                            style = MaterialTheme.typography.bodySmall,
                            color = colors.TextDim,
                            modifier = Modifier.padding(horizontal = 8.dp, vertical = 6.dp),
                        )
                    }
                } else {
                    items(matchingPaths, key = { "match:$it" }) { path ->
                        val isSelected = activeDocumentPath == path
                        val folder = remember(path) { NativeNotesPathPolicy.parentDir(path) }
                        Surface(
                            shape = RoundedCornerShape(10.dp),
                            color = if (isSelected) colors.Accent else colors.Background,
                            border = if (isSelected) null else BorderStroke(1.dp, colors.Border),
                            modifier = Modifier
                                .fillMaxWidth()
                                .heightIn(min = 48.dp)
                                .clip(RoundedCornerShape(10.dp))
                                .clickable { onOpenNotePath(path) }
                                .testTag("notesTags.match.$path"),
                        ) {
                            Row(
                                modifier = Modifier.padding(horizontal = 10.dp, vertical = 8.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                Icon(
                                    imageVector = Icons.Rounded.Description,
                                    contentDescription = null,
                                    tint = if (isSelected) Color.White else colors.Accent,
                                    modifier = Modifier.size(16.dp),
                                )
                                Column(modifier = Modifier.weight(1f)) {
                                    Text(
                                        text = NativeNotesPathPolicy.displayTitle(path),
                                        style = MaterialTheme.typography.bodySmall,
                                        fontWeight = if (isSelected) FontWeight.SemiBold else FontWeight.Medium,
                                        color = if (isSelected) Color.White else colors.Text,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                    if (folder.isNotEmpty()) {
                                        Text(
                                            text = folder,
                                            style = MaterialTheme.typography.labelSmall,
                                            fontFamily = FontFamily.Monospace,
                                            color = if (isSelected) Color.White.copy(alpha = 0.85f) else colors.TextDim,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                    }
                                }
                            }
                        }
                    }
                }
                item(key = "tag-matches-divider") {
                    HorizontalDivider(color = colors.Border, modifier = Modifier.padding(vertical = 6.dp))
                }
            }

            if (isLoadingTags && totalTagCount == 0) {
                item(key = "tags-loading") {
                    Row(
                        modifier = Modifier.fillMaxWidth().padding(20.dp),
                        horizontalArrangement = Arrangement.Center,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        CircularProgressIndicator(modifier = Modifier.size(18.dp), strokeWidth = 2.dp, color = colors.Accent)
                        Spacer(Modifier.width(8.dp))
                        Text("Loading tags…", style = MaterialTheme.typography.bodySmall, color = colors.TextDim)
                    }
                }
            } else if (flattened.isEmpty()) {
                item(key = "tags-empty") {
                    Text(
                        text = if (totalTagCount == 0) "No tags in this vault yet." else "No matching tags.",
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.TextDim,
                        modifier = Modifier.padding(16.dp),
                    )
                }
            } else {
                items(flattened, key = { "tag:${it.node.fullTag}" }) { row ->
                    val node = row.node
                    val isActive = selectedTag == node.fullTag
                    val hasChildren = node.children.isNotEmpty()
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(start = (row.depth * 14).dp)
                            .heightIn(min = 48.dp)
                            .clip(RoundedCornerShape(10.dp))
                            .background(if (isActive) colors.Accent else Color.Transparent)
                            .testTag("notesTags.row.${node.fullTag}"),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        if (hasChildren) {
                            IconButton(
                                onClick = {
                                    collapsedTags = if (node.fullTag in collapsedTags) {
                                        collapsedTags - node.fullTag
                                    } else {
                                        collapsedTags + node.fullTag
                                    }
                                },
                                modifier = Modifier.size(48.dp),
                            ) {
                                Icon(
                                    imageVector = if (row.isCollapsed) Icons.Rounded.ChevronRight else Icons.Rounded.ExpandMore,
                                    contentDescription = if (row.isCollapsed) "Expand" else "Collapse",
                                    tint = if (isActive) Color.White else colors.TextDim,
                                    modifier = Modifier.size(18.dp),
                                )
                            }
                        } else {
                            Spacer(Modifier.width(12.dp))
                        }

                        Row(
                            modifier = Modifier
                                .weight(1f)
                                .heightIn(min = 48.dp)
                                .clickable {
                                    if (isActive) onClearTag() else onSelectTag(node.fullTag)
                                }
                                .padding(end = 10.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            Text(
                                text = "#${if (row.depth == 0) node.fullTag else node.segment}",
                                style = MaterialTheme.typography.bodyMedium,
                                fontWeight = if (isActive) FontWeight.SemiBold else FontWeight.Normal,
                                color = if (isActive) Color.White else colors.Text,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                                modifier = Modifier.weight(1f),
                            )
                            Surface(
                                shape = CircleShape,
                                color = if (isActive) Color.White.copy(alpha = 0.22f) else colors.Elevated,
                            ) {
                                Text(
                                    text = node.count.toString(),
                                    style = MaterialTheme.typography.labelSmall,
                                    color = if (isActive) Color.White else colors.TextDim,
                                    modifier = Modifier.padding(horizontal = 7.dp, vertical = 2.dp),
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}
