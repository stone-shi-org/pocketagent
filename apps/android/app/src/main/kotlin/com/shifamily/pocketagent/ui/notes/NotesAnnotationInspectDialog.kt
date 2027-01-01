package com.shifamily.pocketagent.ui.notes

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.MenuBook
import androidx.compose.material.icons.automirrored.rounded.Note
import androidx.compose.material.icons.rounded.AutoAwesome
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.DeleteOutline
import androidx.compose.material.icons.rounded.Edit
import androidx.compose.material.icons.rounded.Lightbulb
import androidx.compose.material.icons.rounded.Lock
import androidx.compose.material.icons.rounded.Translate
import androidx.compose.material.icons.rounded.WarningAmber
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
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
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import com.shifamily.pocketagent.core.NativeAnnotationDraft
import com.shifamily.pocketagent.core.NativeAnnotationsAskAIFormatter
import com.shifamily.pocketagent.core.NativeAnnotationsUiState
import com.shifamily.pocketagent.core.NativeNoteAnnotation
import com.shifamily.pocketagent.core.NativeNoteAnnotationCalloutStyle
import com.shifamily.pocketagent.core.NativeNoteAnnotationColor
import com.shifamily.pocketagent.core.NativeNoteAnnotationKind
import com.shifamily.pocketagent.core.NativeNoteDocument
import com.shifamily.pocketagent.ui.theme.LocalPocketColors

internal fun annotationSwatchColor(color: NativeNoteAnnotationColor): Color = when (color) {
    NativeNoteAnnotationColor.YELLOW -> Color(0xFFD4A00A)
    NativeNoteAnnotationColor.GREEN -> Color(0xFF289C5C)
    NativeNoteAnnotationColor.BLUE -> Color(0xFF297AE0)
    NativeNoteAnnotationColor.PINK -> Color(0xFFDB4085)
    NativeNoteAnnotationColor.PURPLE -> Color(0xFF8C4CD6)
}

internal fun annotationCalloutIcon(style: NativeNoteAnnotationCalloutStyle?): ImageVector = when (style) {
    NativeNoteAnnotationCalloutStyle.DEFINITION -> Icons.AutoMirrored.Rounded.MenuBook
    NativeNoteAnnotationCalloutStyle.TIP -> Icons.Rounded.Lightbulb
    NativeNoteAnnotationCalloutStyle.WARNING -> Icons.Rounded.WarningAmber
    NativeNoteAnnotationCalloutStyle.QUESTION -> Icons.AutoMirrored.Rounded.Note
    NativeNoteAnnotationCalloutStyle.NOTE, null -> Icons.AutoMirrored.Rounded.Note
}

/**
 * Inline personal `CALLOUT` card rendered below matching prose (`displayMode == INLINE`)
 * with 48dp+ tap target opening [NotesAnnotationInspectDialog].
 */
@Composable
internal fun NotesInlineCalloutAnnotationCard(
    annotation: NativeNoteAnnotation,
    onTap: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = LocalPocketColors.current
    val swatch = annotationSwatchColor(annotation.color)
    Surface(
        shape = RoundedCornerShape(10.dp),
        color = swatch.copy(alpha = 0.08f),
        border = BorderStroke(1.dp, swatch.copy(alpha = 0.35f)),
        modifier = modifier
            .fillMaxWidth()
            .heightIn(min = 48.dp)
            .clickable(onClick = onTap)
            .testTag("notesReader.inlineCallout.${annotation.id}"),
    ) {
        Column(
            modifier = Modifier.padding(horizontal = 12.dp, vertical = 10.dp),
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Icon(
                    imageVector = annotationCalloutIcon(annotation.calloutStyle),
                    contentDescription = null,
                    tint = swatch,
                    modifier = Modifier.size(16.dp),
                )
                Text(
                    text = annotation.title?.takeIf { it.isNotBlank() }
                        ?: annotation.calloutStyle?.displayName
                        ?: "Callout",
                    style = MaterialTheme.typography.labelMedium,
                    fontWeight = FontWeight.SemiBold,
                    color = colors.Text,
                    modifier = Modifier.weight(1f),
                )
                Text(
                    text = "Inspect",
                    style = MaterialTheme.typography.labelSmall,
                    color = colors.Accent,
                )
            }
            if (annotation.body.isNotBlank()) {
                Text(
                    text = annotation.body,
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.Text,
                )
            }
        }
    }
}

/**
 * Tap-to-inspect dialog for an inline personal annotation (`Highlight` / `Remark` / `Callout`).
 * Strictly disables Edit and Delete when `annotationsState.isSidecarReadOnly` (`.invalid` sidecar)
 * while preserving View, Translate, and Ask Vault AI.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun NotesAnnotationInspectDialog(
    annotation: NativeNoteAnnotation,
    document: NativeNoteDocument,
    annotationsState: NativeAnnotationsUiState,
    isLocked: Boolean,
    onUpdate: (id: String, draft: NativeAnnotationDraft) -> Unit,
    onDelete: (id: String) -> Unit,
    onAskVaultAI: ((promptText: String, quote: String) -> Unit)?,
    onTranslateQuote: ((quote: String) -> Unit)?,
    onDismiss: () -> Unit,
) {
    if (isLocked) return
    val colors = LocalPocketColors.current
    val live = annotationsState.annotations.firstOrNull { it.id == annotation.id } ?: annotation
    val canMutate = !isLocked &&
        !annotationsState.isSidecarReadOnly &&
        live.isEditableNatively &&
        !annotationsState.isMutating

    var isEditing by remember(live.id) { mutableStateOf(false) }
    var draftKind by remember(live.id) {
        mutableStateOf(if (live.kind == NativeNoteAnnotationKind.INK) NativeNoteAnnotationKind.REMARK else live.kind)
    }
    var draftColor by remember(live.id) { mutableStateOf(live.color) }
    var draftCalloutStyle by remember(live.id) {
        mutableStateOf(live.calloutStyle ?: NativeNoteAnnotationCalloutStyle.NOTE)
    }
    var draftTitle by remember(live.id) { mutableStateOf(live.title.orEmpty()) }
    var draftBody by remember(live.id) { mutableStateOf(live.body) }
    var confirmDelete by remember(live.id) { mutableStateOf(false) }
    var validationError by remember(live.id) { mutableStateOf<String?>(null) }

    Dialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(usePlatformDefaultWidth = false),
    ) {
        Surface(
            shape = RoundedCornerShape(16.dp),
            color = colors.Background,
            border = BorderStroke(1.dp, colors.Border),
            modifier = Modifier
                .fillMaxWidth(0.92f)
                .padding(vertical = 16.dp)
                .testTag("notesAnnotationInspect.dialog"),
        ) {
            Column(
                modifier = Modifier
                    .verticalScroll(rememberScrollState())
                    .padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Box(
                        modifier = Modifier
                            .size(12.dp)
                            .clip(CircleShape)
                            .background(annotationSwatchColor(live.color)),
                    )
                    Text(
                        text = live.kind.displayName,
                        style = MaterialTheme.typography.titleMedium,
                        fontWeight = FontWeight.SemiBold,
                        color = colors.Text,
                        modifier = Modifier.weight(1f),
                    )
                    IconButton(
                        onClick = onDismiss,
                        modifier = Modifier.size(48.dp),
                    ) {
                        Icon(Icons.Rounded.Close, contentDescription = "Close", tint = colors.TextDim)
                    }
                }

                if (annotationsState.isSidecarReadOnly) {
                    Surface(
                        shape = RoundedCornerShape(10.dp),
                        color = colors.Warn.copy(alpha = 0.12f),
                        border = BorderStroke(1.dp, colors.Warn.copy(alpha = 0.35f)),
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Row(
                            modifier = Modifier.padding(10.dp),
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Icon(Icons.Rounded.Lock, contentDescription = null, tint = colors.Warn, modifier = Modifier.size(18.dp))
                            Text(
                                text = annotationsState.sidecarError
                                    ?: "Annotations sidecar is read-only (.invalid). View only — editing and deleting are disabled.",
                                style = MaterialTheme.typography.bodySmall,
                                color = colors.Text,
                            )
                        }
                    }
                }

                if (live.quote.exact.isNotBlank()) {
                    val swatch = annotationSwatchColor(live.color)
                    Surface(
                        shape = RoundedCornerShape(10.dp),
                        color = swatch.copy(alpha = 0.14f),
                        border = BorderStroke(1.dp, swatch.copy(alpha = 0.30f)),
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Text(
                            text = "“${live.quote.exact}”",
                            style = MaterialTheme.typography.bodyMedium,
                            color = colors.Text,
                            modifier = Modifier.padding(10.dp),
                        )
                    }
                }

                if (isEditing && canMutate) {
                    FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        listOf(
                            NativeNoteAnnotationKind.HIGHLIGHT,
                            NativeNoteAnnotationKind.REMARK,
                            NativeNoteAnnotationKind.CALLOUT,
                        ).forEach { kind ->
                            FilterChip(
                                selected = draftKind == kind,
                                onClick = { draftKind = kind },
                                label = { Text(kind.displayName) },
                                modifier = Modifier.heightIn(min = 48.dp),
                            )
                        }
                    }

                    Row(horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically) {
                        NativeNoteAnnotationColor.entries.forEach { col ->
                            val swatch = annotationSwatchColor(col)
                            Box(
                                modifier = Modifier
                                    .size(48.dp)
                                    .clickable { draftColor = col },
                                contentAlignment = Alignment.Center,
                            ) {
                                Box(
                                    modifier = Modifier
                                        .size(28.dp)
                                        .clip(CircleShape)
                                        .background(swatch)
                                        .border(
                                            width = if (draftColor == col) 2.5.dp else 1.dp,
                                            color = if (draftColor == col) colors.Text else Color.Transparent,
                                            shape = CircleShape,
                                        ),
                                )
                            }
                        }
                    }

                    if (draftKind == NativeNoteAnnotationKind.CALLOUT) {
                        FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                            NativeNoteAnnotationCalloutStyle.entries.forEach { style ->
                                FilterChip(
                                    selected = draftCalloutStyle == style,
                                    onClick = { draftCalloutStyle = style },
                                    label = { Text(style.displayName) },
                                    modifier = Modifier.heightIn(min = 48.dp),
                                )
                            }
                        }
                    }

                    if (draftKind != NativeNoteAnnotationKind.HIGHLIGHT) {
                        OutlinedTextField(
                            value = draftTitle,
                            onValueChange = { draftTitle = it },
                            label = { Text("Title (optional)") },
                            singleLine = true,
                            modifier = Modifier.fillMaxWidth(),
                        )
                        OutlinedTextField(
                            value = draftBody,
                            onValueChange = { draftBody = it },
                            label = { Text(if (draftKind == NativeNoteAnnotationKind.CALLOUT) "Callout body" else "Remark") },
                            minLines = 3,
                            maxLines = 6,
                            modifier = Modifier.fillMaxWidth(),
                        )
                    }

                    validationError?.let { err ->
                        Text(err, style = MaterialTheme.typography.bodySmall, color = colors.Danger)
                    }

                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.End,
                    ) {
                        TextButton(
                            onClick = { isEditing = false; validationError = null },
                            modifier = Modifier.heightIn(min = 48.dp),
                        ) {
                            Text("Cancel")
                        }
                        Spacer(Modifier.width(8.dp))
                        Button(
                            onClick = {
                                val draft = NativeAnnotationDraft(
                                    kind = draftKind,
                                    color = draftColor,
                                    calloutStyle = if (draftKind == NativeNoteAnnotationKind.CALLOUT) draftCalloutStyle else null,
                                    displayMode = live.displayMode,
                                    title = draftTitle.trim(),
                                    body = draftBody.trim(),
                                    quoteExact = live.quote.exact,
                                    quotePrefix = live.quote.prefix,
                                    quoteSuffix = live.quote.suffix,
                                    startOffset = live.startOffset,
                                    endOffset = live.endOffset,
                                    headingAnchor = live.headingAnchor,
                                )
                                val err = draft.validationError
                                if (err != null) {
                                    validationError = err
                                } else {
                                    onUpdate(live.id, draft)
                                    isEditing = false
                                    onDismiss()
                                }
                            },
                            colors = ButtonDefaults.buttonColors(containerColor = colors.Accent),
                            modifier = Modifier.heightIn(min = 48.dp),
                        ) {
                            Text("Save")
                        }
                    }
                } else {
                    val liveTitle = live.title
                    if (!liveTitle.isNullOrBlank()) {
                        Text(
                            text = liveTitle,
                            style = MaterialTheme.typography.titleSmall,
                            fontWeight = FontWeight.SemiBold,
                            color = colors.Text,
                        )
                    }
                    if (live.body.isNotBlank()) {
                        Text(
                            text = live.body,
                            style = MaterialTheme.typography.bodyMedium,
                            color = colors.Text,
                        )
                    }

                    HorizontalDivider(color = colors.Border)

                    FlowRow(
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        if (onAskVaultAI != null) {
                            OutlinedButton(
                                onClick = {
                                    val prompt = NativeAnnotationsAskAIFormatter.formatQuotedPrompt(
                                        noteTitle = document.title,
                                        notePath = document.path,
                                        annotation = live,
                                    )
                                    onAskVaultAI(prompt, live.quote.exact)
                                    onDismiss()
                                },
                                modifier = Modifier
                                    .heightIn(min = 48.dp)
                                    .testTag("notesAnnotationInspect.askAiButton"),
                            ) {
                                Icon(Icons.Rounded.AutoAwesome, contentDescription = null, modifier = Modifier.size(16.dp))
                                Spacer(Modifier.width(6.dp))
                                Text("Ask Vault AI")
                            }
                        }

                        if (onTranslateQuote != null && live.quote.exact.isNotBlank()) {
                            OutlinedButton(
                                onClick = {
                                    onTranslateQuote(live.quote.exact)
                                    onDismiss()
                                },
                                modifier = Modifier
                                    .heightIn(min = 48.dp)
                                    .testTag("notesAnnotationInspect.translateButton"),
                            ) {
                                Icon(Icons.Rounded.Translate, contentDescription = null, modifier = Modifier.size(16.dp))
                                Spacer(Modifier.width(6.dp))
                                Text("Translate")
                            }
                        }

                        if (canMutate) {
                            OutlinedButton(
                                onClick = { isEditing = true },
                                modifier = Modifier
                                    .heightIn(min = 48.dp)
                                    .testTag("notesAnnotationInspect.editButton"),
                            ) {
                                Icon(Icons.Rounded.Edit, contentDescription = null, modifier = Modifier.size(16.dp))
                                Spacer(Modifier.width(6.dp))
                                Text("Edit")
                            }

                            OutlinedButton(
                                onClick = { confirmDelete = true },
                                colors = ButtonDefaults.outlinedButtonColors(contentColor = colors.Danger),
                                border = BorderStroke(1.dp, colors.Danger.copy(alpha = 0.5f)),
                                modifier = Modifier
                                    .heightIn(min = 48.dp)
                                    .testTag("notesAnnotationInspect.deleteButton"),
                            ) {
                                Icon(Icons.Rounded.DeleteOutline, contentDescription = null, modifier = Modifier.size(16.dp))
                                Spacer(Modifier.width(6.dp))
                                Text("Delete")
                            }
                        }
                    }
                }
            }
        }
    }

    if (confirmDelete && canMutate) {
        AlertDialog(
            onDismissRequest = { confirmDelete = false },
            title = { Text("Delete annotation?") },
            text = { Text("Remove this ${live.kind.displayName.lowercase()} from the note's sidecar?") },
            confirmButton = {
                TextButton(
                    onClick = {
                        confirmDelete = false
                        onDelete(live.id)
                        onDismiss()
                    },
                    modifier = Modifier.heightIn(min = 48.dp),
                ) {
                    Text("Delete", color = colors.Danger, fontWeight = FontWeight.SemiBold)
                }
            },
            dismissButton = {
                TextButton(
                    onClick = { confirmDelete = false },
                    modifier = Modifier.heightIn(min = 48.dp),
                ) {
                    Text("Cancel")
                }
            },
        )
    }
}
