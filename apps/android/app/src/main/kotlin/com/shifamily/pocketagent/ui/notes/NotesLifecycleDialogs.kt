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
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.NoteAdd
import androidx.compose.material.icons.automirrored.rounded.Undo
import androidx.compose.material.icons.rounded.Add
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.CreateNewFolder
import androidx.compose.material.icons.rounded.DeleteForever
import androidx.compose.material.icons.rounded.DeleteOutline
import androidx.compose.material.icons.rounded.Description
import androidx.compose.material.icons.rounded.DriveFileRenameOutline
import androidx.compose.material.icons.rounded.EditNote
import androidx.compose.material.icons.rounded.Folder
import androidx.compose.material.icons.rounded.Link
import androidx.compose.material.icons.rounded.MoreVert
import androidx.compose.material.icons.rounded.PushPin
import androidx.compose.material.icons.rounded.RestoreFromTrash
import androidx.compose.material.icons.rounded.Star
import androidx.compose.material.icons.rounded.StarOutline
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Checkbox
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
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
import com.shifamily.pocketagent.core.NativeHapticStyle
import com.shifamily.pocketagent.core.NativeNotesError
import com.shifamily.pocketagent.core.NativeNotesPathPolicy
import com.shifamily.pocketagent.core.NativeRenamePreview
import com.shifamily.pocketagent.core.NativeTrashEntry
import com.shifamily.pocketagent.core.NativeVaultSSEState
import com.shifamily.pocketagent.core.NativeVaultTreeFilter
import com.shifamily.pocketagent.core.NativeVaultTreeNode
import com.shifamily.pocketagent.core.NativeVaultUndoToast
import com.shifamily.pocketagent.core.normalizeNewFolderPath
import com.shifamily.pocketagent.core.normalizeNewNotePath
import com.shifamily.pocketagent.core.normalizeRenameTargetPath
import com.shifamily.pocketagent.ui.theme.PocketColors
import com.shifamily.pocketagent.ui.theme.LocalPocketColors
import kotlinx.coroutines.launch

/**
 * Decomposed Material 3 filter bar (`All` / `Starred` / `Pinned`), quick CRUD actions
 * (`New Note`, `New Folder`, `Trash`), and live SSE connection badge (`PA-456`).
 * All interactive touch targets enforce >= 48dp height/width.
 */
@Composable
fun NotesBrowserActionBar(
    selectedFilter: NativeVaultTreeFilter,
    starredCount: Int,
    pinnedCount: Int,
    sseState: NativeVaultSSEState,
    isOffline: Boolean,
    isMutating: Boolean,
    onSelectFilter: (NativeVaultTreeFilter) -> Unit,
    onNewNote: () -> Unit,
    onNewFolder: () -> Unit,
    onOpenTrash: () -> Unit,
    onHaptic: (NativeHapticStyle) -> Unit = {},
    modifier: Modifier = Modifier,
) {
    Column(
        modifier = modifier
            .fillMaxWidth()
            .padding(horizontal = 10.dp, vertical = 4.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        // Virtual All / Starred / Pinned filter strip (>= 48dp touch height)
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            NotesFilterPill(
                label = "All",
                selected = selectedFilter == NativeVaultTreeFilter.ALL,
                tag = "notesBrowser.filter.all",
                onClick = {
                    onHaptic(NativeHapticStyle.SELECTION)
                    onSelectFilter(NativeVaultTreeFilter.ALL)
                },
                modifier = Modifier.weight(1f),
            )
            NotesFilterPill(
                label = if (starredCount > 0) "Starred $starredCount" else "Starred",
                selected = selectedFilter == NativeVaultTreeFilter.STARRED,
                tag = "notesBrowser.filter.starred",
                onClick = {
                    onHaptic(NativeHapticStyle.SELECTION)
                    onSelectFilter(NativeVaultTreeFilter.STARRED)
                },
                modifier = Modifier.weight(1f),
            )
            NotesFilterPill(
                label = if (pinnedCount > 0) "Pinned $pinnedCount" else "Pinned",
                selected = selectedFilter == NativeVaultTreeFilter.PINNED,
                tag = "notesBrowser.filter.pinned",
                onClick = {
                    onHaptic(NativeHapticStyle.SELECTION)
                    onSelectFilter(NativeVaultTreeFilter.PINNED)
                },
                modifier = Modifier.weight(1f),
            )
        }

        // CRUD actions (+ Note, + Folder, Trash) + compact live SSE indicator
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            OutlinedButton(
                onClick = {
                    onHaptic(NativeHapticStyle.LIGHT)
                    onNewNote()
                },
                enabled = !isOffline && !isMutating,
                shape = RoundedCornerShape(10.dp),
                contentPadding = PaddingValues(horizontal = 10.dp, vertical = 0.dp),
                modifier = Modifier
                    .heightIn(min = 48.dp)
                    .testTag("notesBrowser.newNoteButton"),
            ) {
                Icon(Icons.AutoMirrored.Rounded.NoteAdd, contentDescription = null, modifier = Modifier.size(16.dp), tint = LocalPocketColors.current.Accent)
                Spacer(Modifier.width(4.dp))
                Text("Note", style = MaterialTheme.typography.labelMedium, color = LocalPocketColors.current.Accent)
            }

            OutlinedButton(
                onClick = {
                    onHaptic(NativeHapticStyle.LIGHT)
                    onNewFolder()
                },
                enabled = !isOffline && !isMutating,
                shape = RoundedCornerShape(10.dp),
                contentPadding = PaddingValues(horizontal = 10.dp, vertical = 0.dp),
                modifier = Modifier
                    .heightIn(min = 48.dp)
                    .testTag("notesBrowser.newFolderButton"),
            ) {
                Icon(Icons.Rounded.CreateNewFolder, contentDescription = null, modifier = Modifier.size(16.dp), tint = LocalPocketColors.current.Text)
                Spacer(Modifier.width(4.dp))
                Text("Folder", style = MaterialTheme.typography.labelMedium, color = LocalPocketColors.current.Text)
            }

            IconButton(
                onClick = {
                    onHaptic(NativeHapticStyle.LIGHT)
                    onOpenTrash()
                },
                enabled = !isOffline,
                modifier = Modifier
                    .size(48.dp)
                    .testTag("notesBrowser.trashButton"),
            ) {
                Icon(Icons.Rounded.DeleteOutline, contentDescription = "Open Vault Trash", tint = LocalPocketColors.current.TextDim)
            }

            Spacer(Modifier.weight(1f))

            NotesSseIndicator(sseState = sseState)
        }
    }
}

@Composable
private fun NotesFilterPill(
    label: String,
    selected: Boolean,
    tag: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    Surface(
        shape = RoundedCornerShape(10.dp),
        color = if (selected) LocalPocketColors.current.Accent else LocalPocketColors.current.Background,
        border = if (selected) null else BorderStroke(1.dp, LocalPocketColors.current.Border),
        modifier = modifier
            .heightIn(min = 48.dp)
            .clip(RoundedCornerShape(10.dp))
            .clickable(onClick = onClick)
            .testTag(tag),
    ) {
        Box(contentAlignment = Alignment.Center, modifier = Modifier.padding(horizontal = 6.dp)) {
            Text(
                text = label,
                style = MaterialTheme.typography.labelSmall,
                fontWeight = FontWeight.SemiBold,
                color = if (selected) Color.White else LocalPocketColors.current.Text,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

@Composable
private fun NotesSseIndicator(sseState: NativeVaultSSEState) {
    val (dotColor, label) = when (sseState) {
        NativeVaultSSEState.Connected -> LocalPocketColors.current.Ok to "Live"
        NativeVaultSSEState.Connecting,
        is NativeVaultSSEState.Reconnecting,
        -> LocalPocketColors.current.Warn to "Sync…"
        NativeVaultSSEState.Disconnected -> return
    }
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(4.dp),
        modifier = Modifier.testTag("notesBrowser.sseStatus"),
    ) {
        Box(
            modifier = Modifier
                .size(7.dp)
                .clip(CircleShape)
                .background(dotColor),
        )
        Text(
            text = label,
            style = MaterialTheme.typography.labelSmall,
            color = LocalPocketColors.current.TextDim,
        )
    }
}

/** 1-tap Undo banner shown after renaming or moving a file/folder. */
@Composable
fun NotesUndoToastBanner(
    toast: NativeVaultUndoToast,
    isBusy: Boolean,
    onUndo: () -> Unit,
    onDismiss: () -> Unit,
    modifier: Modifier = Modifier,
) {
    Row(
        modifier = modifier
            .fillMaxWidth()
            .background(LocalPocketColors.current.Accent.copy(alpha = 0.10f))
            .padding(horizontal = 10.dp, vertical = 6.dp)
            .testTag("notesBrowser.undoToast"),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Icon(
            imageVector = Icons.AutoMirrored.Rounded.Undo,
            contentDescription = null,
            tint = LocalPocketColors.current.Accent,
            modifier = Modifier.size(18.dp),
        )
        Text(
            text = toast.summary,
            style = MaterialTheme.typography.bodySmall,
            color = LocalPocketColors.current.Text,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f),
        )
        TextButton(
            onClick = onUndo,
            enabled = !isBusy,
            modifier = Modifier
                .heightIn(min = 48.dp)
                .testTag("notesBrowser.undoButton"),
        ) {
            if (isBusy) {
                CircularProgressIndicator(modifier = Modifier.size(14.dp), strokeWidth = 2.dp)
            } else {
                Text("Undo", color = LocalPocketColors.current.Accent, fontWeight = FontWeight.Bold)
            }
        }
        IconButton(onClick = onDismiss, modifier = Modifier.size(48.dp)) {
            Icon(Icons.Rounded.Close, contentDescription = "Dismiss undo", tint = LocalPocketColors.current.TextDim, modifier = Modifier.size(18.dp))
        }
    }
}

/** Overflow menu trigger (`⋮`, 48dp touch target) for tree folder & file rows. */
@Composable
fun NotesTreeRowOverflowMenu(
    node: NativeVaultTreeNode,
    isOffline: Boolean,
    onNewNoteInFolder: (String) -> Unit,
    onNewSubfolder: (String) -> Unit,
    onTogglePin: (String) -> Unit,
    onToggleStar: (String) -> Unit,
    onRename: (NativeVaultTreeNode) -> Unit,
    onDelete: (NativeVaultTreeNode) -> Unit,
    onOpenFullWeb: (String) -> Unit,
) {
    var expanded by remember(node.id) { mutableStateOf(false) }
    Box {
        IconButton(
            onClick = { expanded = true },
            modifier = Modifier
                .size(48.dp)
                .testTag("notesBrowser.rowMenu.${node.path}"),
        ) {
            Icon(
                imageVector = Icons.Rounded.MoreVert,
                contentDescription = "Actions for ${node.name}",
                tint = LocalPocketColors.current.TextDim,
                modifier = Modifier.size(18.dp),
            )
        }
        DropdownMenu(
            expanded = expanded,
            onDismissRequest = { expanded = false },
        ) {
            if (node.isDir) {
                if (!isOffline) {
                    DropdownMenuItem(
                        text = { Text("New Note Here") },
                        leadingIcon = { Icon(Icons.AutoMirrored.Rounded.NoteAdd, contentDescription = null) },
                        onClick = {
                            expanded = false
                            onNewNoteInFolder(node.path)
                        },
                    )
                    DropdownMenuItem(
                        text = { Text("New Subfolder") },
                        leadingIcon = { Icon(Icons.Rounded.CreateNewFolder, contentDescription = null) },
                        onClick = {
                            expanded = false
                            onNewSubfolder(node.path)
                        },
                    )
                    HorizontalDivider()
                    DropdownMenuItem(
                        text = { Text("Rename / Move…") },
                        leadingIcon = { Icon(Icons.Rounded.DriveFileRenameOutline, contentDescription = null) },
                        onClick = {
                            expanded = false
                            onRename(node)
                        },
                    )
                    DropdownMenuItem(
                        text = { Text("Move to Trash", color = LocalPocketColors.current.Danger) },
                        leadingIcon = { Icon(Icons.Rounded.DeleteOutline, contentDescription = null, tint = LocalPocketColors.current.Danger) },
                        onClick = {
                            expanded = false
                            onDelete(node)
                        },
                    )
                }
            } else {
                val isPinned = node.entry?.pinned == true
                val isStarred = node.entry?.starred == true
                if (!isOffline) {
                    DropdownMenuItem(
                        text = { Text(if (isPinned) "Unpin Note" else "Pin Note") },
                        leadingIcon = { Icon(Icons.Rounded.PushPin, contentDescription = null) },
                        onClick = {
                            expanded = false
                            onTogglePin(node.path)
                        },
                    )
                    DropdownMenuItem(
                        text = { Text(if (isStarred) "Unstar Note" else "Star Note") },
                        leadingIcon = {
                            Icon(
                                if (isStarred) Icons.Rounded.Star else Icons.Rounded.StarOutline,
                                contentDescription = null,
                            )
                        },
                        onClick = {
                            expanded = false
                            onToggleStar(node.path)
                        },
                    )
                    HorizontalDivider()
                    DropdownMenuItem(
                        text = { Text("Rename / Move…") },
                        leadingIcon = { Icon(Icons.Rounded.DriveFileRenameOutline, contentDescription = null) },
                        onClick = {
                            expanded = false
                            onRename(node)
                        },
                    )
                    DropdownMenuItem(
                        text = { Text("Move to Trash", color = LocalPocketColors.current.Danger) },
                        leadingIcon = { Icon(Icons.Rounded.DeleteOutline, contentDescription = null, tint = LocalPocketColors.current.Danger) },
                        onClick = {
                            expanded = false
                            onDelete(node)
                        },
                    )
                    HorizontalDivider()
                }
                DropdownMenuItem(
                    text = { Text("Open in Full Web") },
                    leadingIcon = { Icon(Icons.Rounded.EditNote, contentDescription = null) },
                    onClick = {
                        expanded = false
                        onOpenFullWeb(node.path)
                    },
                )
            }
        }
    }
}

enum class NotesCreateEntryKind { NOTE, FOLDER }

data class NotesCreateEntryDialogState(
    val kind: NotesCreateEntryKind,
    val parentFolder: String? = null,
)

@Composable
fun NotesCreateEntryDialog(
    state: NotesCreateEntryDialogState,
    onDismiss: () -> Unit,
    onCreate: suspend (rawName: String, parentFolder: String?) -> Boolean,
) {
    val scope = rememberCoroutineScope()
    var input by remember(state) { mutableStateOf("") }
    var isSubmitting by remember { mutableStateOf(false) }
    var submitError by remember { mutableStateOf<String?>(null) }

    val normalized = remember(input, state) {
        val trimmed = input.trim()
        if (trimmed.isEmpty()) {
            null
        } else if (state.kind == NotesCreateEntryKind.NOTE) {
            NativeNotesPathPolicy.normalizeNewNotePath(trimmed, state.parentFolder)
        } else {
            NativeNotesPathPolicy.normalizeNewFolderPath(trimmed, state.parentFolder)
        }
    }
    val validationError = if (input.isNotBlank() && normalized == null) {
        "Protected or invalid path. Cannot use '..', '.obsidian', '.git', '.annotations', or '.pocketagent-notes'."
    } else {
        null
    }

    AlertDialog(
        onDismissRequest = { if (!isSubmitting) onDismiss() },
        title = { Text(if (state.kind == NotesCreateEntryKind.NOTE) "New Note" else "New Folder") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                if (!state.parentFolder.isNullOrBlank()) {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                        Icon(Icons.Rounded.Folder, contentDescription = null, tint = LocalPocketColors.current.Warn, modifier = Modifier.size(16.dp))
                        Text(
                            text = "Inside ${state.parentFolder}/",
                            style = MaterialTheme.typography.labelSmall,
                            fontFamily = FontFamily.Monospace,
                            color = LocalPocketColors.current.TextDim,
                        )
                    }
                }
                OutlinedTextField(
                    value = input,
                    onValueChange = {
                        input = it
                        submitError = null
                    },
                    label = {
                        Text(if (state.kind == NotesCreateEntryKind.NOTE) "Note name or path" else "Folder name or path")
                    },
                    placeholder = {
                        Text(if (state.kind == NotesCreateEntryKind.NOTE) "Meeting Notes.md" else "Projects/2027")
                    },
                    singleLine = true,
                    isError = validationError != null,
                    modifier = Modifier
                        .fillMaxWidth()
                        .testTag("notesCreate.input"),
                )
                if (normalized != null) {
                    Text(
                        text = normalized,
                        style = MaterialTheme.typography.labelSmall,
                        fontFamily = FontFamily.Monospace,
                        color = LocalPocketColors.current.Ok,
                    )
                }
                (validationError ?: submitError)?.let { err ->
                    Text(text = err, style = MaterialTheme.typography.labelSmall, color = LocalPocketColors.current.Danger)
                }
            }
        },
        confirmButton = {
            Button(
                onClick = {
                    if (isSubmitting || normalized == null) return@Button
                    isSubmitting = true
                    submitError = null
                    scope.launch {
                        val ok = onCreate(input, state.parentFolder)
                        isSubmitting = false
                        if (ok) onDismiss() else submitError = "Could not create item."
                    }
                },
                enabled = !isSubmitting && normalized != null,
                colors = ButtonDefaults.buttonColors(containerColor = LocalPocketColors.current.Accent),
                modifier = Modifier
                    .heightIn(min = 48.dp)
                    .testTag("notesCreate.confirm"),
            ) {
                if (isSubmitting) {
                    CircularProgressIndicator(modifier = Modifier.size(16.dp), strokeWidth = 2.dp, color = Color.White)
                } else {
                    Text("Create", color = Color.White)
                }
            }
        },
        dismissButton = {
            TextButton(onClick = onDismiss, enabled = !isSubmitting, modifier = Modifier.heightIn(min = 48.dp)) {
                Text("Cancel")
            }
        },
    )
}

@Composable
fun NotesRenameMoveDialog(
    node: NativeVaultTreeNode,
    onDismiss: () -> Unit,
    onPreview: suspend (fromPath: String, toPath: String) -> NativeRenamePreview?,
    onConfirm: suspend (fromPath: String, toPath: String, updateLinks: Boolean) -> Boolean,
) {
    val scope = rememberCoroutineScope()
    var targetInput by remember(node.path) { mutableStateOf(node.path) }
    var updateLinks by remember(node.path) { mutableStateOf(true) }
    var preview by remember(node.path) { mutableStateOf<NativeRenamePreview?>(null) }
    var isBusy by remember { mutableStateOf(false) }
    var localError by remember { mutableStateOf<String?>(null) }

    val validatedTarget = remember(targetInput, node) {
        NativeNotesPathPolicy.normalizeRenameTargetPath(node.path, targetInput, node.isDir)
    }
    val validationError = if (targetInput.isNotBlank() && targetInput.trim() != node.path && validatedTarget == null) {
        "Invalid or protected target path (cannot use '..', '.obsidian', '.git', '.annotations', '.pocketagent-notes', or move a folder into itself)."
    } else {
        null
    }

    AlertDialog(
        onDismissRequest = { if (!isBusy) onDismiss() },
        title = { Text(if (node.isDir) "Rename / Move Folder" else "Rename / Move Note") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(
                    text = "From: ${node.path}",
                    style = MaterialTheme.typography.labelSmall,
                    fontFamily = FontFamily.Monospace,
                    color = LocalPocketColors.current.TextDim,
                )
                OutlinedTextField(
                    value = targetInput,
                    onValueChange = {
                        targetInput = it
                        preview = null
                        localError = null
                    },
                    label = { Text("New path") },
                    singleLine = true,
                    isError = validationError != null,
                    modifier = Modifier
                        .fillMaxWidth()
                        .testTag("notesRename.input"),
                )
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(min = 48.dp)
                        .clickable { updateLinks = !updateLinks },
                ) {
                    Checkbox(checked = updateLinks, onCheckedChange = { updateLinks = it })
                    Text("Update inbound wikilinks & links", style = MaterialTheme.typography.bodySmall)
                }
                (validationError ?: localError)?.let { err ->
                    Text(text = err, style = MaterialTheme.typography.labelSmall, color = LocalPocketColors.current.Danger)
                }
                preview?.let { p ->
                    Surface(
                        shape = RoundedCornerShape(10.dp),
                        color = LocalPocketColors.current.Elevated,
                        border = BorderStroke(1.dp, LocalPocketColors.current.Border),
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Column(modifier = Modifier.padding(10.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                Icon(Icons.Rounded.Link, contentDescription = null, tint = LocalPocketColors.current.Accent, modifier = Modifier.size(16.dp))
                                Text(
                                    text = if (p.affectedNoteCount == 0) {
                                        "No other notes link to this item."
                                    } else {
                                        "${p.affectedNoteCount} note(s) affected (${p.totalLinkUpdates} link rewrite(s))."
                                    },
                                    style = MaterialTheme.typography.labelMedium,
                                    fontWeight = FontWeight.SemiBold,
                                    color = LocalPocketColors.current.Text,
                                )
                            }
                            p.affectedNotes.take(5).forEach { affected ->
                                Text(
                                    text = "• ${affected.path} (${affected.linkCount})",
                                    style = MaterialTheme.typography.labelSmall,
                                    fontFamily = FontFamily.Monospace,
                                    color = LocalPocketColors.current.TextDim,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                        }
                    }
                }
            }
        },
        confirmButton = {
            if (preview == null) {
                Button(
                    onClick = {
                        val toPath = validatedTarget ?: return@Button
                        isBusy = true
                        localError = null
                        scope.launch {
                            val res = onPreview(node.path, toPath)
                            isBusy = false
                            if (res != null) preview = res else localError = "Could not preview rename."
                        }
                    },
                    enabled = !isBusy && validatedTarget != null,
                    colors = ButtonDefaults.buttonColors(containerColor = LocalPocketColors.current.Accent),
                    modifier = Modifier
                        .heightIn(min = 48.dp)
                        .testTag("notesRename.previewButton"),
                ) {
                    if (isBusy) {
                        CircularProgressIndicator(modifier = Modifier.size(16.dp), strokeWidth = 2.dp, color = Color.White)
                    } else {
                        Text("Preview Links", color = Color.White)
                    }
                }
            } else {
                Button(
                    onClick = {
                        val toPath = validatedTarget ?: return@Button
                        isBusy = true
                        localError = null
                        scope.launch {
                            val ok = onConfirm(node.path, toPath, updateLinks)
                            isBusy = false
                            if (ok) onDismiss() else localError = "Rename failed."
                        }
                    },
                    enabled = !isBusy && validatedTarget != null,
                    colors = ButtonDefaults.buttonColors(containerColor = LocalPocketColors.current.Accent),
                    modifier = Modifier
                        .heightIn(min = 48.dp)
                        .testTag("notesRename.confirmButton"),
                ) {
                    if (isBusy) {
                        CircularProgressIndicator(modifier = Modifier.size(16.dp), strokeWidth = 2.dp, color = Color.White)
                    } else {
                        Text("Rename / Move", color = Color.White)
                    }
                }
            }
        },
        dismissButton = {
            TextButton(onClick = onDismiss, enabled = !isBusy, modifier = Modifier.heightIn(min = 48.dp)) {
                Text("Cancel")
            }
        },
    )
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun NotesTrashBottomSheet(
    entries: List<NativeTrashEntry>,
    isLoading: Boolean,
    isMutating: Boolean,
    errorMessage: String?,
    onLoad: () -> Unit,
    onRestore: suspend (entry: NativeTrashEntry, overwrite: Boolean) -> Result<*>,
    onPurge: (versionId: String) -> Unit,
    onEmptyTrash: () -> Unit,
    onDismiss: () -> Unit,
) {
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    val scope = rememberCoroutineScope()
    var pendingOverwrite by remember { mutableStateOf<NativeTrashEntry?>(null) }
    var pendingPurge by remember { mutableStateOf<NativeTrashEntry?>(null) }
    var confirmEmpty by remember { mutableStateOf(false) }

    LaunchedEffect(Unit) {
        onLoad()
    }

    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = sheetState,
        containerColor = LocalPocketColors.current.Background,
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 16.dp)
                .padding(bottom = 24.dp)
                .testTag("notesTrash.sheet"),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    text = "Vault Trash",
                    style = MaterialTheme.typography.titleMedium,
                    fontWeight = FontWeight.SemiBold,
                    color = LocalPocketColors.current.Text,
                    modifier = Modifier.weight(1f),
                )
                if (entries.isNotEmpty()) {
                    TextButton(
                        onClick = { confirmEmpty = true },
                        enabled = !isMutating,
                        modifier = Modifier
                            .heightIn(min = 48.dp)
                            .testTag("notesTrash.emptyButton"),
                    ) {
                        Text("Empty Trash", color = LocalPocketColors.current.Danger, fontWeight = FontWeight.SemiBold)
                    }
                }
            }

            if (!errorMessage.isNullOrBlank()) {
                Text(text = errorMessage, style = MaterialTheme.typography.bodySmall, color = LocalPocketColors.current.Danger)
            }

            when {
                isLoading && entries.isEmpty() -> {
                    Box(modifier = Modifier.fillMaxWidth().height(140.dp), contentAlignment = Alignment.Center) {
                        CircularProgressIndicator(color = LocalPocketColors.current.Accent)
                    }
                }
                entries.isEmpty() -> {
                    Column(
                        modifier = Modifier.fillMaxWidth().padding(vertical = 28.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                    ) {
                        Icon(Icons.Rounded.DeleteOutline, contentDescription = null, tint = LocalPocketColors.current.TextDim, modifier = Modifier.size(32.dp))
                        Spacer(Modifier.height(6.dp))
                        Text("Trash is empty", style = MaterialTheme.typography.bodyMedium, color = LocalPocketColors.current.TextDim)
                    }
                }
                else -> {
                    LazyColumn(
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                        modifier = Modifier.fillMaxWidth().heightIn(max = 360.dp),
                    ) {
                        items(entries, key = { it.versionId }) { entry ->
                            Surface(
                                shape = RoundedCornerShape(10.dp),
                                color = LocalPocketColors.current.Elevated,
                                border = BorderStroke(1.dp, LocalPocketColors.current.Border),
                                modifier = Modifier.fillMaxWidth(),
                            ) {
                                Row(
                                    modifier = Modifier.padding(10.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                ) {
                                    Icon(Icons.Rounded.Description, contentDescription = null, tint = LocalPocketColors.current.TextDim, modifier = Modifier.size(18.dp))
                                    Column(modifier = Modifier.weight(1f)) {
                                        Text(
                                            text = entry.name,
                                            style = MaterialTheme.typography.bodySmall,
                                            fontWeight = FontWeight.SemiBold,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                        Text(
                                            text = entry.relPath,
                                            style = MaterialTheme.typography.labelSmall,
                                            fontFamily = FontFamily.Monospace,
                                            color = LocalPocketColors.current.TextDim,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                        Text(
                                            text = "${entry.size} B · deleted by ${entry.actor}",
                                            style = MaterialTheme.typography.labelSmall,
                                            color = LocalPocketColors.current.TextDim,
                                        )
                                    }
                                    IconButton(
                                        onClick = {
                                            scope.launch {
                                                val res = onRestore(entry, false)
                                                val err = res.exceptionOrNull()
                                                if (err is NativeNotesError.VersionConflict ||
                                                    (err is NativeNotesError.ServerError && err.statusCode == 409)
                                                ) {
                                                    pendingOverwrite = entry
                                                }
                                            }
                                        },
                                        enabled = !isMutating,
                                        modifier = Modifier
                                            .size(48.dp)
                                            .testTag("notesTrash.restore.${entry.versionId}"),
                                    ) {
                                        Icon(Icons.Rounded.RestoreFromTrash, contentDescription = "Restore ${entry.name}", tint = LocalPocketColors.current.Accent)
                                    }
                                    IconButton(
                                        onClick = { pendingPurge = entry },
                                        enabled = !isMutating,
                                        modifier = Modifier
                                            .size(48.dp)
                                            .testTag("notesTrash.purge.${entry.versionId}"),
                                    ) {
                                        Icon(Icons.Rounded.DeleteForever, contentDescription = "Purge ${entry.name}", tint = LocalPocketColors.current.Danger)
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    pendingOverwrite?.let { entry ->
        AlertDialog(
            onDismissRequest = { pendingOverwrite = null },
            title = { Text("Overwrite existing file?") },
            text = { Text("A file already exists at \"${entry.relPath}\". Replace it with the trashed copy?") },
            confirmButton = {
                TextButton(
                    onClick = {
                        pendingOverwrite = null
                        scope.launch { onRestore(entry, true) }
                    },
                    modifier = Modifier.heightIn(min = 48.dp),
                ) {
                    Text("Overwrite", color = LocalPocketColors.current.Danger, fontWeight = FontWeight.SemiBold)
                }
            },
            dismissButton = {
                TextButton(onClick = { pendingOverwrite = null }, modifier = Modifier.heightIn(min = 48.dp)) { Text("Cancel") }
            },
        )
    }

    pendingPurge?.let { entry ->
        AlertDialog(
            onDismissRequest = { pendingPurge = null },
            title = { Text("Permanently purge item?") },
            text = { Text("Permanently purge \"${entry.relPath}\"? This cannot be undone.") },
            confirmButton = {
                TextButton(
                    onClick = {
                        pendingPurge = null
                        onPurge(entry.versionId)
                    },
                    modifier = Modifier.heightIn(min = 48.dp),
                ) {
                    Text("Purge", color = LocalPocketColors.current.Danger, fontWeight = FontWeight.SemiBold)
                }
            },
            dismissButton = {
                TextButton(onClick = { pendingPurge = null }, modifier = Modifier.heightIn(min = 48.dp)) { Text("Cancel") }
            },
        )
    }

    if (confirmEmpty) {
        AlertDialog(
            onDismissRequest = { confirmEmpty = false },
            title = { Text("Empty Vault Trash?") },
            text = { Text("Permanently purge all ${entries.size} item(s) in Trash? This cannot be undone.") },
            confirmButton = {
                TextButton(
                    onClick = {
                        confirmEmpty = false
                        onEmptyTrash()
                    },
                    modifier = Modifier.heightIn(min = 48.dp),
                ) {
                    Text("Empty Trash", color = LocalPocketColors.current.Danger, fontWeight = FontWeight.SemiBold)
                }
            },
            dismissButton = {
                TextButton(onClick = { confirmEmpty = false }, modifier = Modifier.heightIn(min = 48.dp)) { Text("Cancel") }
            },
        )
    }
}

/**
 * Decomposed host for all PA-456 vault CRUD dialogs & bottom sheets so
 * `NativeNotesBrowserScreen` remains small and safe under D8 release compilation.
 */
@Composable
fun NotesBrowserCrudDialogsHost(
    isLocked: Boolean,
    createDialogState: NotesCreateEntryDialogState?,
    renameTarget: NativeVaultTreeNode?,
    deleteTarget: NativeVaultTreeNode?,
    showTrashSheet: Boolean,
    pendingUndoConflictCount: Int?,
    trashEntries: List<NativeTrashEntry>,
    isLoadingTrash: Boolean,
    isMutatingVault: Boolean,
    trashErrorMessage: String?,
    onDismissCreate: () -> Unit,
    onCreateEntry: suspend (kind: NotesCreateEntryKind, rawName: String, parentFolder: String?) -> Boolean,
    onDismissRename: () -> Unit,
    onPreviewRename: suspend (fromPath: String, toPath: String) -> NativeRenamePreview?,
    onConfirmRename: suspend (fromPath: String, toPath: String, updateLinks: Boolean) -> Boolean,
    onDismissDelete: () -> Unit,
    onConfirmDelete: (NativeVaultTreeNode) -> Unit,
    onDismissTrash: () -> Unit,
    onLoadTrash: () -> Unit,
    onRestoreTrash: suspend (entry: NativeTrashEntry, overwrite: Boolean) -> Result<*>,
    onPurgeTrashItem: (versionId: String) -> Unit,
    onEmptyTrash: () -> Unit,
    onDismissUndoConflict: () -> Unit,
    onForceUndo: () -> Unit,
) {
    if (isLocked) return

    createDialogState?.let { dialog ->
        NotesCreateEntryDialog(
            state = dialog,
            onDismiss = onDismissCreate,
            onCreate = { rawName, parent -> onCreateEntry(dialog.kind, rawName, parent) },
        )
    }

    renameTarget?.let { node ->
        NotesRenameMoveDialog(
            node = node,
            onDismiss = onDismissRename,
            onPreview = onPreviewRename,
            onConfirm = onConfirmRename,
        )
    }

    deleteTarget?.let { node ->
        AlertDialog(
            onDismissRequest = onDismissDelete,
            title = { Text(if (node.isDir) "Move folder to Trash?" else "Move note to Trash?") },
            text = {
                Text(
                    "\"${node.path}\" will be moved to Vault Trash where you can restore or permanently purge it later.",
                )
            },
            confirmButton = {
                TextButton(
                    onClick = {
                        onDismissDelete()
                        onConfirmDelete(node)
                    },
                    modifier = Modifier
                        .heightIn(min = 48.dp)
                        .testTag("notesDelete.confirmButton"),
                ) {
                    Text("Move to Trash", color = LocalPocketColors.current.Danger, fontWeight = FontWeight.SemiBold)
                }
            },
            dismissButton = {
                TextButton(onClick = onDismissDelete, modifier = Modifier.heightIn(min = 48.dp)) {
                    Text("Cancel")
                }
            },
        )
    }

    if (showTrashSheet) {
        NotesTrashBottomSheet(
            entries = trashEntries,
            isLoading = isLoadingTrash,
            isMutating = isMutatingVault,
            errorMessage = trashErrorMessage,
            onLoad = onLoadTrash,
            onRestore = onRestoreTrash,
            onPurge = onPurgeTrashItem,
            onEmptyTrash = onEmptyTrash,
            onDismiss = onDismissTrash,
        )
    }

    pendingUndoConflictCount?.let { count ->
        AlertDialog(
            onDismissRequest = onDismissUndoConflict,
            title = { Text("Force undo over newer edits?") },
            text = {
                Text(
                    "$count file(s) changed since the rename. Force undo to overwrite them and restore the previous paths?",
                )
            },
            confirmButton = {
                TextButton(
                    onClick = {
                        onDismissUndoConflict()
                        onForceUndo()
                    },
                    modifier = Modifier.heightIn(min = 48.dp),
                ) {
                    Text("Force Undo", color = LocalPocketColors.current.Danger, fontWeight = FontWeight.SemiBold)
                }
            },
            dismissButton = {
                TextButton(onClick = onDismissUndoConflict, modifier = Modifier.heightIn(min = 48.dp)) {
                    Text("Cancel")
                }
            },
        )
    }
}
