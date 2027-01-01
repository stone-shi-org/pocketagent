package com.shifamily.pocketagent.ui.notes

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import androidx.compose.foundation.BorderStroke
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
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.BookmarkAdd
import androidx.compose.material.icons.rounded.Check
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.ContentCopy
import androidx.compose.material.icons.rounded.KeyboardArrowDown
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material.icons.rounded.Translate
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import com.shifamily.pocketagent.core.NativeAnnotationsStore
import com.shifamily.pocketagent.core.NativeNoteDocument
import com.shifamily.pocketagent.core.NativeNoteTranslateContext
import com.shifamily.pocketagent.core.NativeNoteTranslateStore
import com.shifamily.pocketagent.core.NativeTranslateCatalog
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.ui.theme.LocalPocketColors
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/**
 * Quiet streaming Fast AI Translate dialog (`POST .../translate` SSE) supporting all 14 server
 * target languages, live streaming output, Copy, Retry, and **Save as Remark** via
 * [NativeAnnotationsStore] (`baseVersion` + `.invalid` read-only safe).
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun NotesTranslateDialog(
    translateStore: NativeNoteTranslateStore,
    annotationsStore: NativeAnnotationsStore?,
    profile: ServerProfile,
    vaultId: String,
    hostId: String?,
    document: NativeNoteDocument?,
    initialText: String,
    initialContext: NativeNoteTranslateContext?,
    isLocked: Boolean,
    isOnline: Boolean,
    onDismiss: () -> Unit,
) {
    if (isLocked) return

    val colors = LocalPocketColors.current
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val uiState by translateStore.state.collectAsState()
    val annState = annotationsStore?.state?.collectAsState()?.value

    var editableSource by remember(initialText) { mutableStateOf(initialText.trim()) }
    var langMenuExpanded by remember { mutableStateOf(false) }
    var copied by remember { mutableStateOf(false) }

    LaunchedEffect(initialText, isLocked) {
        if (isLocked) {
            translateStore.clearAll()
            return@LaunchedEffect
        }
        val clean = initialText.trim()
        if (clean.isNotEmpty() && isOnline) {
            translateStore.startTranslation(
                scope = scope,
                profile = profile,
                vaultId = document?.vaultId ?: vaultId,
                hostId = document?.hostId ?: hostId,
                notePath = document?.path,
                text = clean,
                context = initialContext,
            )
        }
    }

    Dialog(
        onDismissRequest = {
            translateStore.clearAll()
            onDismiss()
        },
        properties = DialogProperties(usePlatformDefaultWidth = false),
    ) {
        Surface(
            shape = RoundedCornerShape(16.dp),
            color = colors.Background,
            border = BorderStroke(1.dp, colors.Border),
            modifier = Modifier
                .fillMaxWidth(0.94f)
                .padding(vertical = 16.dp)
                .testTag("notesTranslate.dialog"),
        ) {
            Column(
                modifier = Modifier
                    .verticalScroll(rememberScrollState())
                    .padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                // Header
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Icon(Icons.Rounded.Translate, contentDescription = null, tint = colors.Accent)
                    Text(
                        text = "Fast AI Translate",
                        style = MaterialTheme.typography.titleMedium,
                        fontWeight = FontWeight.SemiBold,
                        color = colors.Text,
                        modifier = Modifier.weight(1f),
                    )
                    IconButton(
                        onClick = {
                            translateStore.clearAll()
                            onDismiss()
                        },
                        modifier = Modifier.size(48.dp),
                    ) {
                        Icon(Icons.Rounded.Close, contentDescription = "Close", tint = colors.TextDim)
                    }
                }

                // From -> To 14-language selector
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Column(modifier = Modifier.weight(1f)) {
                        Text("From", style = MaterialTheme.typography.labelSmall, color = colors.TextDim)
                        Text(
                            text = uiState.detectedLanguage?.let { "$it (auto)" } ?: "Auto-detect",
                            style = MaterialTheme.typography.bodySmall,
                            fontWeight = FontWeight.Medium,
                            color = colors.Text,
                        )
                    }
                    Box {
                        OutlinedButton(
                            onClick = { langMenuExpanded = true },
                            modifier = Modifier
                                .heightIn(min = 48.dp)
                                .testTag("notesTranslate.languagePicker"),
                        ) {
                            Text(
                                text = NativeTranslateCatalog.resolveLabel(uiState.targetLanguageCode),
                                style = MaterialTheme.typography.labelMedium,
                                maxLines = 1,
                            )
                            Spacer(Modifier.width(4.dp))
                            Icon(Icons.Rounded.KeyboardArrowDown, contentDescription = "Choose language", modifier = Modifier.size(18.dp))
                        }
                        DropdownMenu(
                            expanded = langMenuExpanded,
                            onDismissRequest = { langMenuExpanded = false },
                        ) {
                            NativeTranslateCatalog.languages.forEach { lang ->
                                DropdownMenuItem(
                                    text = { Text("${lang.nativeLabel} · ${lang.label}") },
                                    onClick = {
                                        langMenuExpanded = false
                                        translateStore.changeTargetLanguage(scope, lang.code, profile)
                                    },
                                )
                            }
                        }
                    }
                }

                // Source passage input
                OutlinedTextField(
                    value = editableSource,
                    onValueChange = { editableSource = it },
                    label = { Text("Source text") },
                    minLines = 2,
                    maxLines = 4,
                    modifier = Modifier.fillMaxWidth(),
                )

                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.End,
                ) {
                    Button(
                        onClick = {
                            translateStore.startTranslation(
                                scope = scope,
                                profile = profile,
                                vaultId = document?.vaultId ?: vaultId,
                                hostId = document?.hostId ?: hostId,
                                notePath = document?.path,
                                text = editableSource,
                                context = initialContext,
                            )
                        },
                        enabled = !isLocked && isOnline && editableSource.trim().isNotEmpty(),
                        colors = ButtonDefaults.buttonColors(containerColor = colors.Accent),
                        modifier = Modifier
                            .heightIn(min = 48.dp)
                            .testTag("notesTranslate.runButton"),
                    ) {
                        Icon(Icons.Rounded.Translate, contentDescription = null, modifier = Modifier.size(16.dp))
                        Spacer(Modifier.width(6.dp))
                        Text("Translate")
                    }
                }

                HorizontalDivider(color = colors.Border)

                // Streaming output surface
                Surface(
                    shape = RoundedCornerShape(12.dp),
                    color = colors.Elevated,
                    border = BorderStroke(1.dp, colors.Border),
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(min = 88.dp),
                ) {
                    Column(
                        modifier = Modifier.padding(12.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        if (uiState.isStreaming && uiState.translatedText.isEmpty()) {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                CircularProgressIndicator(modifier = Modifier.size(16.dp), strokeWidth = 2.dp, color = colors.Accent)
                                Text("Translating…", style = MaterialTheme.typography.bodySmall, color = colors.TextDim)
                            }
                        } else if (uiState.translatedText.isNotEmpty()) {
                            SelectionContainer {
                                Text(
                                    text = uiState.translatedText,
                                    style = MaterialTheme.typography.bodyMedium,
                                    color = colors.Text,
                                    modifier = Modifier.testTag("notesTranslate.outputText"),
                                )
                            }
                            if (uiState.isStreaming) {
                                Row(
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                                ) {
                                    CircularProgressIndicator(modifier = Modifier.size(12.dp), strokeWidth = 2.dp, color = colors.Accent)
                                    Text("Streaming…", style = MaterialTheme.typography.labelSmall, color = colors.TextDim)
                                }
                            }
                        } else if (!isOnline) {
                            Text("Offline — reconnect to translate.", style = MaterialTheme.typography.bodySmall, color = colors.Warn)
                        } else {
                            Text("Translation will stream here.", style = MaterialTheme.typography.bodySmall, color = colors.TextDim)
                        }

                        uiState.modelName?.let { model ->
                            Text(
                                text = uiState.modelSlot?.let { "$model ($it)" } ?: model,
                                style = MaterialTheme.typography.labelSmall,
                                color = colors.TextDim,
                            )
                        }
                    }
                }

                uiState.errorMessage?.let { err ->
                    Text(err, style = MaterialTheme.typography.bodySmall, color = colors.Danger)
                }
                uiState.savedRemarkMessage?.let { msg ->
                    Text(msg, style = MaterialTheme.typography.bodySmall, color = colors.Ok)
                }

                // Actions: Copy, Retry, Save as Remark
                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    OutlinedButton(
                        onClick = {
                            val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
                            cm?.setPrimaryClip(ClipData.newPlainText("Translation", uiState.translatedText))
                            copied = true
                            scope.launch {
                                delay(1500)
                                copied = false
                            }
                        },
                        enabled = uiState.translatedText.isNotEmpty() && !isLocked,
                        modifier = Modifier
                            .heightIn(min = 48.dp)
                            .testTag("notesTranslate.copyButton"),
                    ) {
                        Icon(if (copied) Icons.Rounded.Check else Icons.Rounded.ContentCopy, contentDescription = null, modifier = Modifier.size(16.dp))
                        Spacer(Modifier.width(6.dp))
                        Text(if (copied) "Copied" else "Copy")
                    }

                    OutlinedButton(
                        onClick = { translateStore.retry(scope, profile) },
                        enabled = !isLocked && isOnline && uiState.sourceText.isNotEmpty(),
                        modifier = Modifier.heightIn(min = 48.dp),
                    ) {
                        Icon(Icons.Rounded.Refresh, contentDescription = null, modifier = Modifier.size(16.dp))
                        Spacer(Modifier.width(6.dp))
                        Text("Retry")
                    }

                    if (document != null && annotationsStore != null && !document.isOfflineFallback) {
                        val readOnly = annState?.isSidecarReadOnly == true
                        Button(
                            onClick = {
                                scope.launch {
                                    translateStore.saveAsRemark(profile, document, annotationsStore)
                                }
                            },
                            enabled = uiState.canSaveAsRemark && !readOnly,
                            colors = ButtonDefaults.buttonColors(containerColor = colors.Accent),
                            modifier = Modifier
                                .heightIn(min = 48.dp)
                                .testTag("notesTranslate.saveRemarkButton"),
                        ) {
                            Icon(Icons.Rounded.BookmarkAdd, contentDescription = null, modifier = Modifier.size(16.dp))
                            Spacer(Modifier.width(6.dp))
                            Text(if (readOnly) "Sidecar Read-Only" else "Save as Remark")
                        }
                    }
                }
            }
        }
    }
}
