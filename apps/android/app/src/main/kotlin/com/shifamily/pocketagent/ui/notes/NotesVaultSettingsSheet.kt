package com.shifamily.pocketagent.ui.notes

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.Lock
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material.icons.rounded.Settings
import androidx.compose.material.icons.rounded.Sync
import androidx.compose.material.icons.rounded.WarningAmber
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.SwitchDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import com.shifamily.pocketagent.core.NativeNotesBrowserStore
import com.shifamily.pocketagent.core.NativeNotesTier2Store
import com.shifamily.pocketagent.core.NativeVaultIndexMode
import com.shifamily.pocketagent.core.NativeVaultKnowledgeConfigPatch
import com.shifamily.pocketagent.core.NativeVaultKnowledgeFolderValidator
import com.shifamily.pocketagent.core.NativeVaultKnowledgeFolders
import com.shifamily.pocketagent.core.NativeVaultSettingsPatch
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.ui.theme.LocalPocketColors
import kotlinx.coroutines.launch

private val SYNC_INTERVAL_OPTIONS: List<Pair<Int, String>> = listOf(
    0 to "Manual",
    60 to "1 min",
    300 to "5 min",
    900 to "15 min",
    3600 to "1 hr",
)

private val ORANGE_BADGE_COLOR = Color(0xFFD97706)

/**
 * Vault Settings dialog (`GET/PATCH .../vaults/:id`, `GET/PATCH .../config`) covering:
 * - **General**: name, inbox folder, and orange-badged `Auto-approve edits` toggle
 *   (NEVER silently enabled — explicit confirmation dialog + permanent standing warning).
 * - **Embeddings**: Off / Keyword (FTS) / Semantic Embeddings (explicit confirmation) + Retry/Rescan.
 * - **Sync**: Git sync status, interval picker, Pause/Resume, Sync Now.
 * - **Knowledge Studio**: `vault.json` toggle, staleDays, validated folders (read-only aware).
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun NotesVaultSettingsDialog(
    tier2Store: NativeNotesTier2Store,
    notesStore: NativeNotesBrowserStore,
    profile: ServerProfile,
    vaultId: String,
    vaultName: String,
    hostId: String?,
    isLocked: Boolean,
    isOnline: Boolean,
    onDismiss: () -> Unit,
) {
    if (isLocked) return

    val colors = LocalPocketColors.current
    val scope = rememberCoroutineScope()
    val state by tier2Store.state.collectAsState()

    var nameDraft by remember { mutableStateOf("") }
    var inboxDraft by remember { mutableStateOf("") }
    var staleDaysDraft by remember { mutableStateOf("90") }
    var rawFolderDraft by remember { mutableStateOf("raw") }
    var wikiFolderDraft by remember { mutableStateOf("wiki") }
    var learnFolderDraft by remember { mutableStateOf("learn") }
    var outputsFolderDraft by remember { mutableStateOf("outputs") }
    var hydrated by remember(vaultId) { mutableStateOf(false) }

    var confirmingEnableAutoApprove by remember { mutableStateOf(false) }
    var confirmingEnableEmbeddings by remember { mutableStateOf(false) }
    var folderValidationError by remember { mutableStateOf<String?>(null) }

    LaunchedEffect(profile.id, vaultId, hostId, isLocked) {
        if (!isLocked) {
            hydrated = false
            tier2Store.loadVaultSettings(profile, vaultId, hostId)
        }
    }

    LaunchedEffect(state.vaultDetail, state.vaultConfig) {
        val d = state.vaultDetail
        val c = state.vaultConfig
        if (!hydrated && d != null) {
            nameDraft = d.name
            inboxDraft = d.inboxDir
            if (c != null) {
                staleDaysDraft = c.knowledge.staleDays.toString()
                rawFolderDraft = c.knowledge.folders.raw
                wikiFolderDraft = c.knowledge.folders.wiki
                learnFolderDraft = c.knowledge.folders.learn
                outputsFolderDraft = c.knowledge.folders.outputs
            }
            hydrated = true
        }
    }

    DisposableEffect(Unit) {
        onDispose { tier2Store.clearSettingsCache() }
    }

    val detail = state.vaultDetail
    val config = state.vaultConfig

    Dialog(
        onDismissRequest = {
            tier2Store.clearSettingsCache()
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
                .fillMaxHeight(0.88f)
                .testTag("notesVaultSettings.dialog"),
        ) {
            Column(modifier = Modifier.padding(16.dp)) {
                // Header
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Icon(Icons.Rounded.Settings, contentDescription = null, tint = colors.Accent)
                    Column(modifier = Modifier.weight(1f)) {
                        Text(
                            text = "Vault Settings",
                            style = MaterialTheme.typography.titleMedium,
                            fontWeight = FontWeight.SemiBold,
                            color = colors.Text,
                        )
                        Text(
                            text = detail?.name ?: vaultName,
                            style = MaterialTheme.typography.labelSmall,
                            color = colors.TextDim,
                        )
                    }
                    IconButton(
                        onClick = {
                            tier2Store.clearSettingsCache()
                            onDismiss()
                        },
                        modifier = Modifier.size(48.dp),
                    ) {
                        Icon(Icons.Rounded.Close, contentDescription = "Close", tint = colors.TextDim)
                    }
                }

                state.settingsErrorMessage?.let { err ->
                    Text(err, style = MaterialTheme.typography.bodySmall, color = colors.Danger, modifier = Modifier.padding(vertical = 4.dp))
                }
                state.settingsStatusMessage?.let { msg ->
                    Text(msg, style = MaterialTheme.typography.bodySmall, color = colors.Ok, modifier = Modifier.padding(vertical = 4.dp))
                }

                HorizontalDivider(color = colors.Border, modifier = Modifier.padding(vertical = 6.dp))

                if (state.isLoadingSettings && detail == null) {
                    Column(
                        modifier = Modifier.fillMaxWidth().padding(32.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                    ) {
                        CircularProgressIndicator(color = colors.Accent)
                    }
                } else if (detail != null) {
                    Column(
                        modifier = Modifier
                            .weight(1f)
                            .verticalScroll(rememberScrollState()),
                        verticalArrangement = Arrangement.spacedBy(16.dp),
                    ) {
                        // ---- 1. General ----
                        SettingsSectionTitle("General")
                        OutlinedTextField(
                            value = nameDraft,
                            onValueChange = { nameDraft = it },
                            label = { Text("Vault Name") },
                            singleLine = true,
                            modifier = Modifier.fillMaxWidth(),
                        )
                        OutlinedTextField(
                            value = inboxDraft,
                            onValueChange = { inboxDraft = it },
                            label = { Text("Inbox Folder") },
                            singleLine = true,
                            modifier = Modifier.fillMaxWidth(),
                        )
                        Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                            Button(
                                onClick = {
                                    scope.launch {
                                        tier2Store.patchVaultSettings(
                                            profile = profile,
                                            vaultId = vaultId,
                                            hostId = hostId,
                                            patch = NativeVaultSettingsPatch(
                                                name = nameDraft.trim(),
                                                inboxDir = inboxDraft.trim(),
                                            ),
                                        )
                                    }
                                },
                                enabled = !state.isSavingSettings && nameDraft.trim().isNotEmpty(),
                                colors = ButtonDefaults.buttonColors(containerColor = colors.Accent),
                                modifier = Modifier.heightIn(min = 48.dp),
                            ) {
                                Text("Save General")
                            }
                        }

                        // Orange-badged Auto-approve Edits toggle (standing notice + explicit confirm)
                        Surface(
                            shape = RoundedCornerShape(12.dp),
                            color = ORANGE_BADGE_COLOR.copy(alpha = 0.10f),
                            border = BorderStroke(1.dp, ORANGE_BADGE_COLOR.copy(alpha = 0.45f)),
                            modifier = Modifier
                                .fillMaxWidth()
                                .testTag("notesVaultSettings.autoApproveCard"),
                        ) {
                            Column(
                                modifier = Modifier.padding(12.dp),
                                verticalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                Row(
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                ) {
                                    Icon(Icons.Rounded.WarningAmber, contentDescription = null, tint = ORANGE_BADGE_COLOR, modifier = Modifier.size(18.dp))
                                    Text(
                                        text = "Auto-approve agent edits",
                                        style = MaterialTheme.typography.bodyMedium,
                                        fontWeight = FontWeight.SemiBold,
                                        color = colors.Text,
                                        modifier = Modifier.weight(1f),
                                    )
                                    Surface(
                                        shape = RoundedCornerShape(999.dp),
                                        color = ORANGE_BADGE_COLOR,
                                    ) {
                                        Text(
                                            text = if (detail.autoApproveEdits) "AUTO-APPROVE ON" else "CAUTION",
                                            style = MaterialTheme.typography.labelSmall,
                                            fontWeight = FontWeight.Bold,
                                            color = Color.White,
                                            modifier = Modifier.padding(horizontal = 8.dp, vertical = 2.dp),
                                        )
                                    }
                                    Switch(
                                        checked = detail.autoApproveEdits,
                                        onCheckedChange = { next ->
                                            if (next) {
                                                confirmingEnableAutoApprove = true
                                            } else {
                                                scope.launch {
                                                    tier2Store.patchVaultSettings(
                                                        profile = profile,
                                                        vaultId = vaultId,
                                                        hostId = hostId,
                                                        patch = NativeVaultSettingsPatch(autoApproveEdits = false),
                                                        successMessage = "Auto-approve edits disabled.",
                                                    )
                                                }
                                            }
                                        },
                                        enabled = !state.isSavingSettings,
                                        colors = SwitchDefaults.colors(
                                            checkedThumbColor = Color.White,
                                            checkedTrackColor = ORANGE_BADGE_COLOR,
                                        ),
                                        modifier = Modifier.testTag("notesVaultSettings.autoApproveSwitch"),
                                    )
                                }
                                Text(
                                    text = "When enabled, Vault AI agents can edit Markdown files inside this vault without per-edit approval. Protected system directories (.obsidian, .git) remain read-only.",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = colors.TextDim,
                                )
                            }
                        }

                        HorizontalDivider(color = colors.Border)

                        // ---- 2. Search & Embeddings ----
                        SettingsSectionTitle("Search & Embeddings")
                        FlowRow(
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                            verticalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            NativeVaultIndexMode.entries.forEach { mode ->
                                FilterChip(
                                    selected = detail.indexMode == mode,
                                    onClick = {
                                        if (mode == NativeVaultIndexMode.EMBEDDINGS && detail.indexMode != NativeVaultIndexMode.EMBEDDINGS) {
                                            confirmingEnableEmbeddings = true
                                        } else {
                                            scope.launch {
                                                tier2Store.patchVaultSettings(
                                                    profile = profile,
                                                    vaultId = vaultId,
                                                    hostId = hostId,
                                                    patch = NativeVaultSettingsPatch(indexMode = mode),
                                                    successMessage = "Search index mode set to ${mode.label}.",
                                                )
                                            }
                                        }
                                    },
                                    enabled = !state.isSavingSettings,
                                    label = { Text(mode.label) },
                                    modifier = Modifier.heightIn(min = 48.dp),
                                )
                            }
                        }
                        detail.indexStatus?.let { idx ->
                            Text(
                                text = "Status: ${idx.state} · ${idx.indexedFiles}/${idx.totalFiles} files · ${idx.totalChunks} chunks",
                                style = MaterialTheme.typography.labelSmall,
                                color = colors.TextDim,
                            )
                            idx.lastError?.takeIf { it.isNotBlank() }?.let { err ->
                                Text(err, style = MaterialTheme.typography.bodySmall, color = colors.Danger)
                            }
                        }
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            OutlinedButton(
                                onClick = { scope.launch { tier2Store.retryIndexing(profile, vaultId, hostId) } },
                                enabled = !state.isSavingSettings,
                                modifier = Modifier.heightIn(min = 48.dp),
                            ) {
                                Icon(Icons.Rounded.Refresh, contentDescription = null, modifier = Modifier.size(16.dp))
                                Spacer(Modifier.width(4.dp))
                                Text("Retry Index")
                            }
                            OutlinedButton(
                                onClick = { scope.launch { tier2Store.rescanVault(profile, vaultId, hostId) } },
                                enabled = !state.isSavingSettings,
                                modifier = Modifier.heightIn(min = 48.dp),
                            ) {
                                Text("Rescan Vault")
                            }
                        }

                        // ---- 3. Git Sync ----
                        if (detail.isGitRepo) {
                            HorizontalDivider(color = colors.Border)
                            SettingsSectionTitle("Git Sync")
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.SpaceBetween,
                            ) {
                                Text("Pause background sync", style = MaterialTheme.typography.bodyMedium, color = colors.Text)
                                Switch(
                                    checked = detail.syncPaused,
                                    onCheckedChange = { paused ->
                                        scope.launch {
                                            tier2Store.patchVaultSettings(
                                                profile = profile,
                                                vaultId = vaultId,
                                                hostId = hostId,
                                                patch = NativeVaultSettingsPatch(syncPaused = paused),
                                            )
                                        }
                                    },
                                    enabled = !state.isSavingSettings,
                                )
                            }
                            FlowRow(
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                                verticalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                SYNC_INTERVAL_OPTIONS.forEach { (secs, label) ->
                                    FilterChip(
                                        selected = detail.syncIntervalSeconds == secs,
                                        onClick = {
                                            scope.launch {
                                                tier2Store.patchVaultSettings(
                                                    profile = profile,
                                                    vaultId = vaultId,
                                                    hostId = hostId,
                                                    patch = NativeVaultSettingsPatch(syncIntervalSeconds = secs),
                                                )
                                            }
                                        },
                                        enabled = !state.isSavingSettings,
                                        label = { Text(label) },
                                        modifier = Modifier.heightIn(min = 48.dp),
                                    )
                                }
                            }
                            OutlinedButton(
                                onClick = {
                                    scope.launch {
                                        notesStore.triggerSyncNow(profile, isOnline)
                                        tier2Store.loadVaultSettings(profile, vaultId, hostId)
                                    }
                                },
                                enabled = !state.isSavingSettings && isOnline,
                                modifier = Modifier.heightIn(min = 48.dp),
                            ) {
                                Icon(Icons.Rounded.Sync, contentDescription = null, modifier = Modifier.size(16.dp))
                                Spacer(Modifier.width(6.dp))
                                Text("Sync Now")
                            }
                        }

                        // ---- 4. Knowledge Studio (`vault.json`) ----
                        if (config != null) {
                            HorizontalDivider(color = colors.Border)
                            SettingsSectionTitle("Knowledge Studio")
                            if (config.readOnly) {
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
                                            text = config.error ?: ".pocketagent-notes/vault.json is read-only.",
                                            style = MaterialTheme.typography.bodySmall,
                                            color = colors.Text,
                                        )
                                    }
                                }
                            } else {
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.SpaceBetween,
                                ) {
                                    Text("Enable Knowledge Studio", style = MaterialTheme.typography.bodyMedium, color = colors.Text)
                                    Switch(
                                        checked = config.knowledge.enabled,
                                        onCheckedChange = { enabled ->
                                            scope.launch {
                                                tier2Store.patchKnowledgeConfig(
                                                    profile = profile,
                                                    vaultId = vaultId,
                                                    hostId = hostId,
                                                    patch = NativeVaultKnowledgeConfigPatch(enabled = enabled),
                                                )
                                            }
                                        },
                                        enabled = !state.isSavingSettings,
                                    )
                                }
                                OutlinedTextField(
                                    value = staleDaysDraft,
                                    onValueChange = { staleDaysDraft = it.filter(Char::isDigit) },
                                    label = { Text("Stale threshold (days)") },
                                    singleLine = true,
                                    modifier = Modifier.fillMaxWidth(),
                                )
                                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                    OutlinedTextField(
                                        value = rawFolderDraft,
                                        onValueChange = { rawFolderDraft = it },
                                        label = { Text("Raw") },
                                        singleLine = true,
                                        modifier = Modifier.weight(1f),
                                    )
                                    OutlinedTextField(
                                        value = wikiFolderDraft,
                                        onValueChange = { wikiFolderDraft = it },
                                        label = { Text("Wiki") },
                                        singleLine = true,
                                        modifier = Modifier.weight(1f),
                                    )
                                }
                                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                    OutlinedTextField(
                                        value = learnFolderDraft,
                                        onValueChange = { learnFolderDraft = it },
                                        label = { Text("Learn") },
                                        singleLine = true,
                                        modifier = Modifier.weight(1f),
                                    )
                                    OutlinedTextField(
                                        value = outputsFolderDraft,
                                        onValueChange = { outputsFolderDraft = it },
                                        label = { Text("Outputs") },
                                        singleLine = true,
                                        modifier = Modifier.weight(1f),
                                    )
                                }
                                folderValidationError?.let { err ->
                                    Text(err, style = MaterialTheme.typography.bodySmall, color = colors.Danger)
                                }
                                Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                                    Button(
                                        onClick = {
                                            val folders = NativeVaultKnowledgeFolders(
                                                raw = rawFolderDraft.trim(),
                                                wiki = wikiFolderDraft.trim(),
                                                learn = learnFolderDraft.trim(),
                                                outputs = outputsFolderDraft.trim(),
                                            )
                                            val err = NativeVaultKnowledgeFolderValidator.validateAll(folders)
                                            if (err != null) {
                                                folderValidationError = err
                                                return@Button
                                            }
                                            folderValidationError = null
                                            val staleDays = staleDaysDraft.toIntOrNull()?.coerceIn(1, 3650) ?: 90
                                            scope.launch {
                                                tier2Store.patchKnowledgeConfig(
                                                    profile = profile,
                                                    vaultId = vaultId,
                                                    hostId = hostId,
                                                    patch = NativeVaultKnowledgeConfigPatch(
                                                        staleDays = staleDays,
                                                        folders = folders,
                                                    ),
                                                )
                                            }
                                        },
                                        enabled = !state.isSavingSettings,
                                        colors = ButtonDefaults.buttonColors(containerColor = colors.Accent),
                                        modifier = Modifier.heightIn(min = 48.dp),
                                    ) {
                                        Text("Save Knowledge Config")
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    if (confirmingEnableAutoApprove) {
        AlertDialog(
            onDismissRequest = { confirmingEnableAutoApprove = false },
            title = { Text("Enable Auto-Approve Edits?") },
            text = {
                Text(
                    "Agents working in this vault will be able to modify Markdown notes without asking for per-edit approval. Protected directories (.obsidian, .git) remain read-only.",
                )
            },
            confirmButton = {
                TextButton(
                    onClick = {
                        confirmingEnableAutoApprove = false
                        scope.launch {
                            tier2Store.patchVaultSettings(
                                profile = profile,
                                vaultId = vaultId,
                                hostId = hostId,
                                patch = NativeVaultSettingsPatch(autoApproveEdits = true),
                                explicitAutoApproveConfirmation = true,
                                successMessage = "Auto-approve edits enabled.",
                            )
                        }
                    },
                    modifier = Modifier.heightIn(min = 48.dp),
                ) {
                    Text("Enable Auto-Approve", color = ORANGE_BADGE_COLOR, fontWeight = FontWeight.Bold)
                }
            },
            dismissButton = {
                TextButton(
                    onClick = { confirmingEnableAutoApprove = false },
                    modifier = Modifier.heightIn(min = 48.dp),
                ) {
                    Text("Cancel")
                }
            },
        )
    }

    if (confirmingEnableEmbeddings) {
        AlertDialog(
            onDismissRequest = { confirmingEnableEmbeddings = false },
            title = { Text("Enable Semantic Embeddings?") },
            text = {
                Text(
                    "Note text chunks in this vault will be sent to the server's configured embedding provider to build semantic search vectors.",
                )
            },
            confirmButton = {
                TextButton(
                    onClick = {
                        confirmingEnableEmbeddings = false
                        scope.launch {
                            tier2Store.patchVaultSettings(
                                profile = profile,
                                vaultId = vaultId,
                                hostId = hostId,
                                patch = NativeVaultSettingsPatch(indexMode = NativeVaultIndexMode.EMBEDDINGS),
                                successMessage = "Semantic Embeddings enabled.",
                            )
                        }
                    },
                    modifier = Modifier.heightIn(min = 48.dp),
                ) {
                    Text("Enable Embeddings", color = colors.Accent, fontWeight = FontWeight.SemiBold)
                }
            },
            dismissButton = {
                TextButton(
                    onClick = { confirmingEnableEmbeddings = false },
                    modifier = Modifier.heightIn(min = 48.dp),
                ) {
                    Text("Cancel")
                }
            },
        )
    }
}

@Composable
private fun SettingsSectionTitle(title: String) {
    Text(
        text = title,
        style = MaterialTheme.typography.titleSmall,
        fontWeight = FontWeight.Bold,
        color = LocalPocketColors.current.Text,
    )
}
