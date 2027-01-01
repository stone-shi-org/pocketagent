package com.shifamily.pocketagent.ui.notes

import android.view.KeyEvent as AndroidKeyEvent
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.Description
import androidx.compose.material.icons.rounded.Search
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import com.shifamily.pocketagent.core.NativeNotesFuzzyMatcher
import com.shifamily.pocketagent.core.NativeNotesPathPolicy
import com.shifamily.pocketagent.core.NativeQuickSwitcherMatch
import com.shifamily.pocketagent.core.NativeQuickSwitcherMatchedField
import com.shifamily.pocketagent.core.NativeVaultIndexNote
import com.shifamily.pocketagent.ui.theme.LocalPocketColors

/**
 * Fast in-memory Vault Quick Switcher (`Ctrl+O` / `Meta+O`, `PA-458`) matching
 * `apps/web/src/notes/fuzzy-match.ts` with keyboard navigation (`Up`/`Down`/`Enter`/`Esc`).
 */
@Composable
fun NotesQuickSwitcherDialog(
    vaultName: String,
    notes: List<NativeVaultIndexNote>,
    recentPaths: List<String>,
    isLoading: Boolean,
    isLocked: Boolean,
    onSelectNote: (String) -> Unit,
    onDismiss: () -> Unit,
) {
    if (isLocked) return
    val colors = LocalPocketColors.current
    var query by remember { mutableStateOf("") }
    var selectedIndex by remember { mutableIntStateOf(0) }
    val focusRequester = remember { FocusRequester() }
    val listState = rememberLazyListState()

    val matches = remember(notes, query, recentPaths) {
        NativeNotesFuzzyMatcher.rankNotes(
            notes = notes,
            queryRaw = query,
            recentPaths = recentPaths,
            limit = 60,
        )
    }
    val recentSet = remember(recentPaths) { recentPaths.toSet() }

    LaunchedEffect(Unit) {
        try {
            focusRequester.requestFocus()
        } catch (_: Exception) {
        }
    }
    LaunchedEffect(query) {
        selectedIndex = 0
    }
    LaunchedEffect(selectedIndex, matches.size) {
        if (matches.isNotEmpty() && selectedIndex in matches.indices) {
            listState.animateScrollToItem(selectedIndex)
        }
    }

    fun activateSelected() {
        if (matches.isEmpty()) return
        val idx = selectedIndex.coerceIn(0, matches.lastIndex)
        onSelectNote(matches[idx].note.path)
        onDismiss()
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
                .heightIn(min = 320.dp, max = 560.dp)
                .onPreviewKeyEvent { keyEvent ->
                    val native = keyEvent.nativeKeyEvent
                    if (native.action != AndroidKeyEvent.ACTION_DOWN) return@onPreviewKeyEvent false
                    when {
                        native.keyCode == AndroidKeyEvent.KEYCODE_ESCAPE -> {
                            onDismiss()
                            true
                        }
                        native.keyCode == AndroidKeyEvent.KEYCODE_DPAD_DOWN ||
                            (native.isCtrlPressed && native.keyCode == AndroidKeyEvent.KEYCODE_N) -> {
                            if (matches.isNotEmpty()) {
                                selectedIndex = (selectedIndex + 1) % matches.size
                            }
                            true
                        }
                        native.keyCode == AndroidKeyEvent.KEYCODE_DPAD_UP ||
                            (native.isCtrlPressed && native.keyCode == AndroidKeyEvent.KEYCODE_P) -> {
                            if (matches.isNotEmpty()) {
                                selectedIndex = (selectedIndex - 1 + matches.size) % matches.size
                            }
                            true
                        }
                        native.keyCode == AndroidKeyEvent.KEYCODE_ENTER ||
                            native.keyCode == AndroidKeyEvent.KEYCODE_NUMPAD_ENTER -> {
                            activateSelected()
                            true
                        }
                        else -> false
                    }
                }
                .testTag("notesQuickSwitcher.dialog"),
        ) {
            Column(modifier = Modifier.fillMaxWidth()) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .background(colors.Background)
                        .padding(horizontal = 12.dp, vertical = 10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    OutlinedTextField(
                        value = query,
                        onValueChange = { query = it },
                        placeholder = {
                            Text(
                                "Jump to note in $vaultName (title, alias, or path)…",
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        },
                        leadingIcon = {
                            Icon(Icons.Rounded.Search, contentDescription = null, tint = colors.Accent)
                        },
                        trailingIcon = {
                            if (isLoading) {
                                CircularProgressIndicator(
                                    modifier = Modifier.size(16.dp),
                                    strokeWidth = 2.dp,
                                    color = colors.Accent,
                                )
                            } else if (query.isNotEmpty()) {
                                IconButton(onClick = { query = "" }) {
                                    Icon(Icons.Rounded.Close, contentDescription = "Clear query", tint = colors.TextDim)
                                }
                            }
                        },
                        singleLine = true,
                        textStyle = MaterialTheme.typography.bodyMedium.copy(color = colors.Text),
                        colors = OutlinedTextFieldDefaults.colors(
                            focusedBorderColor = colors.Accent,
                            unfocusedBorderColor = colors.Border,
                            focusedContainerColor = colors.Elevated,
                            unfocusedContainerColor = colors.Elevated,
                        ),
                        shape = RoundedCornerShape(12.dp),
                        modifier = Modifier
                            .weight(1f)
                            .focusRequester(focusRequester)
                            .testTag("notesQuickSwitcher.input"),
                    )
                    IconButton(
                        onClick = onDismiss,
                        modifier = Modifier.size(48.dp).testTag("notesQuickSwitcher.closeButton"),
                    ) {
                        Icon(Icons.Rounded.Close, contentDescription = "Close Quick Switcher", tint = colors.TextDim)
                    }
                }
                HorizontalDivider(color = colors.Border)

                if (isLoading && notes.isEmpty()) {
                    Row(
                        modifier = Modifier.fillMaxWidth().padding(24.dp),
                        horizontalArrangement = Arrangement.Center,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        CircularProgressIndicator(modifier = Modifier.size(20.dp), strokeWidth = 2.dp, color = colors.Accent)
                        Spacer(Modifier.width(10.dp))
                        Text("Indexing vault notes…", style = MaterialTheme.typography.bodySmall, color = colors.TextDim)
                    }
                } else if (matches.isEmpty()) {
                    Text(
                        text = if (query.isBlank()) "No notes in this vault yet." else "No matching notes in $vaultName.",
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.TextDim,
                        modifier = Modifier.padding(24.dp),
                    )
                } else {
                    LazyColumn(
                        state = listState,
                        contentPadding = PaddingValues(10.dp),
                        verticalArrangement = Arrangement.spacedBy(4.dp),
                        modifier = Modifier.weight(1f, fill = false).fillMaxWidth(),
                    ) {
                        itemsIndexed(matches, key = { _, hit -> hit.note.path }) { idx, hit ->
                            QuickSwitcherResultRow(
                                hit = hit,
                                isSelected = idx == selectedIndex,
                                isRecent = hit.matchedField == NativeQuickSwitcherMatchedField.RECENT &&
                                    hit.note.path in recentSet,
                                onClick = {
                                    onSelectNote(hit.note.path)
                                    onDismiss()
                                },
                            )
                        }
                    }
                }

                HorizontalDivider(color = colors.Border)
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .background(colors.Background)
                        .padding(horizontal = 14.dp, vertical = 8.dp),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        text = "↑↓ Navigate · ↵ Open · Esc Close",
                        style = MaterialTheme.typography.labelSmall,
                        color = colors.TextDim,
                    )
                    Text(
                        text = "${matches.size} ${if (matches.size == 1) "note" else "notes"}",
                        style = MaterialTheme.typography.labelSmall,
                        color = colors.TextDim,
                    )
                }
            }
        }
    }
}

@Composable
private fun QuickSwitcherResultRow(
    hit: NativeQuickSwitcherMatch,
    isSelected: Boolean,
    isRecent: Boolean,
    onClick: () -> Unit,
) {
    val colors = LocalPocketColors.current
    val folder = remember(hit.note.path) { NativeNotesPathPolicy.parentDir(hit.note.path) }
    val titleText = remember(hit.note.title, hit.titleIndices, isSelected, colors) {
        buildFuzzyHighlightText(hit.note.title, hit.titleIndices, isSelected, colors.Accent)
    }

    Surface(
        shape = RoundedCornerShape(10.dp),
        color = if (isSelected) colors.Accent else colors.Background,
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = 48.dp)
            .clip(RoundedCornerShape(10.dp))
            .clickable(onClick = onClick)
            .testTag("notesQuickSwitcher.item.${hit.note.path}"),
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Icon(
                imageVector = Icons.Rounded.Description,
                contentDescription = null,
                tint = if (isSelected) Color.White else colors.Accent,
                modifier = Modifier.size(18.dp),
            )
            Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Text(
                        text = titleText,
                        style = MaterialTheme.typography.bodyMedium,
                        fontWeight = FontWeight.SemiBold,
                        color = if (isSelected) Color.White else colors.Text,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f, fill = false),
                    )
                    if (!hit.matchedAlias.isNullOrEmpty()) {
                        Surface(
                            shape = CircleShape,
                            color = if (isSelected) Color.White.copy(alpha = 0.22f) else colors.Accent.copy(alpha = 0.12f),
                        ) {
                            Text(
                                text = "alias: ${hit.matchedAlias}",
                                style = MaterialTheme.typography.labelSmall,
                                color = if (isSelected) Color.White else colors.Accent,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                                modifier = Modifier.padding(horizontal = 6.dp, vertical = 1.dp),
                            )
                        }
                    }
                    if (isRecent) {
                        Surface(
                            shape = CircleShape,
                            color = if (isSelected) Color.White.copy(alpha = 0.20f) else colors.Accent.copy(alpha = 0.10f),
                        ) {
                            Text(
                                text = "Recent",
                                style = MaterialTheme.typography.labelSmall,
                                color = if (isSelected) Color.White else colors.Accent,
                                modifier = Modifier.padding(horizontal = 6.dp, vertical = 1.dp),
                            )
                        }
                    }
                }
                if (hit.pathIndices.isNotEmpty()) {
                    val pathText = remember(hit.note.path, hit.pathIndices, isSelected, colors) {
                        buildFuzzyHighlightText(hit.note.path, hit.pathIndices, isSelected, colors.Accent)
                    }
                    Text(
                        text = pathText,
                        style = MaterialTheme.typography.labelSmall,
                        fontFamily = FontFamily.Monospace,
                        color = if (isSelected) Color.White.copy(alpha = 0.86f) else colors.TextDim,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                } else if (folder.isNotEmpty()) {
                    Text(
                        text = folder,
                        style = MaterialTheme.typography.labelSmall,
                        fontFamily = FontFamily.Monospace,
                        color = if (isSelected) Color.White.copy(alpha = 0.86f) else colors.TextDim,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
        }
    }
}

private fun buildFuzzyHighlightText(
    text: String,
    indices: List<Int>,
    isSelected: Boolean,
    accent: Color,
): AnnotatedString {
    if (indices.isEmpty()) return AnnotatedString(text)
    val idxSet = indices.toHashSet()
    return buildAnnotatedString {
        var i = 0
        while (i < text.length) {
            val matched = i in idxSet
            var j = i + 1
            while (j < text.length && (j in idxSet) == matched) j += 1
            val slice = text.substring(i, j)
            if (matched) {
                withStyle(
                    SpanStyle(
                        color = if (isSelected) Color.White else accent,
                        background = if (isSelected) Color.White.copy(alpha = 0.25f) else accent.copy(alpha = 0.18f),
                        textDecoration = TextDecoration.Underline,
                        fontWeight = FontWeight.Bold,
                    ),
                ) {
                    append(slice)
                }
            } else {
                append(slice)
            }
            i = j
        }
    }
}
