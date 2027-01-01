package com.shifamily.pocketagent.ui.notes

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.HealthAndSafety
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.SecondaryScrollableTabRow
import androidx.compose.material3.Surface
import androidx.compose.material3.Tab
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import com.shifamily.pocketagent.core.NativeNotesTier2Store
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.ui.theme.LocalPocketColors
import kotlinx.coroutines.launch

/**
 * Vault Health diagnostic dialog (`GET .../health`) surfacing broken wikilinks, orphan notes,
 * stale notes, and uningested `raw/` sources with 1-tap navigation to each file.
 */
@Composable
fun NotesVaultHealthDialog(
    tier2Store: NativeNotesTier2Store,
    profile: ServerProfile,
    vaultId: String,
    vaultName: String,
    hostId: String?,
    isLocked: Boolean,
    onOpenNote: (String) -> Unit,
    onDismiss: () -> Unit,
) {
    if (isLocked) return

    val colors = LocalPocketColors.current
    val scope = rememberCoroutineScope()
    val state by tier2Store.state.collectAsState()
    var selectedTab by remember { mutableIntStateOf(0) }

    LaunchedEffect(profile.id, vaultId, hostId, isLocked) {
        if (!isLocked) {
            tier2Store.loadVaultHealth(profile, vaultId, hostId)
        }
    }

    val health = state.vaultHealth
    val tabs = listOf(
        "Broken (${health?.stats?.unresolvedLinkCount ?: 0})",
        "Orphans (${health?.stats?.orphanCount ?: 0})",
        "Stale (${health?.stats?.staleCount ?: 0})",
        "Raw (${health?.stats?.uningestedRawCount ?: 0})",
    )

    Dialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(usePlatformDefaultWidth = false),
    ) {
        Surface(
            shape = RoundedCornerShape(16.dp),
            color = colors.Background,
            border = BorderStroke(1.dp, colors.Border),
            modifier = Modifier
                .fillMaxWidth(0.94f)
                .fillMaxHeight(0.84f)
                .testTag("notesVaultHealth.dialog"),
        ) {
            Column(modifier = Modifier.padding(16.dp)) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Icon(Icons.Rounded.HealthAndSafety, contentDescription = null, tint = colors.Accent)
                    Column(modifier = Modifier.weight(1f)) {
                        Text(
                            text = "Vault Health",
                            style = MaterialTheme.typography.titleMedium,
                            fontWeight = FontWeight.SemiBold,
                            color = colors.Text,
                        )
                        Text(
                            text = health?.let { "$vaultName · ${it.stats.totalNotes} notes" } ?: vaultName,
                            style = MaterialTheme.typography.labelSmall,
                            color = colors.TextDim,
                        )
                    }
                    IconButton(
                        onClick = { scope.launch { tier2Store.loadVaultHealth(profile, vaultId, hostId) } },
                        enabled = !state.isLoadingVaultHealth,
                        modifier = Modifier.size(48.dp),
                    ) {
                        if (state.isLoadingVaultHealth) {
                            CircularProgressIndicator(modifier = Modifier.size(18.dp), strokeWidth = 2.dp, color = colors.Accent)
                        } else {
                            Icon(Icons.Rounded.Refresh, contentDescription = "Refresh health", tint = colors.TextDim)
                        }
                    }
                    IconButton(onClick = onDismiss, modifier = Modifier.size(48.dp)) {
                        Icon(Icons.Rounded.Close, contentDescription = "Close", tint = colors.TextDim)
                    }
                }

                state.vaultHealthError?.let { err ->
                    Text(
                        text = err,
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.Danger,
                        modifier = Modifier.padding(vertical = 6.dp),
                    )
                }

                SecondaryScrollableTabRow(
                    selectedTabIndex = selectedTab,
                    containerColor = colors.Background,
                    contentColor = colors.Accent,
                    edgePadding = 0.dp,
                ) {
                    tabs.forEachIndexed { idx, label ->
                        Tab(
                            selected = selectedTab == idx,
                            onClick = { selectedTab = idx },
                            text = { Text(label, maxLines = 1) },
                            modifier = Modifier.heightIn(min = 48.dp),
                        )
                    }
                }
                HorizontalDivider(color = colors.Border)

                if (state.isLoadingVaultHealth && health == null) {
                    Column(
                        modifier = Modifier.fillMaxWidth().padding(32.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                    ) {
                        CircularProgressIndicator(color = colors.Accent)
                    }
                } else if (health != null) {
                    LazyColumn(
                        modifier = Modifier.weight(1f).padding(top = 8.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        when (selectedTab) {
                            0 -> {
                                if (health.unresolvedLinks.isEmpty()) {
                                    item { HealthEmptyRow("No broken wikilinks found.") }
                                } else {
                                    items(health.unresolvedLinks, key = { it.id }) { item ->
                                        HealthNavRow(
                                            title = "[[${item.target}]]",
                                            subtitle = "${item.sourcePath} · line ${item.line}",
                                            onClick = {
                                                onOpenNote(item.sourcePath)
                                                onDismiss()
                                            },
                                        )
                                    }
                                }
                            }
                            1 -> {
                                if (health.orphans.isEmpty()) {
                                    item { HealthEmptyRow("No orphan notes found.") }
                                } else {
                                    items(health.orphans, key = { it.path }) { item ->
                                        HealthNavRow(
                                            title = item.title,
                                            subtitle = item.path,
                                            onClick = {
                                                onOpenNote(item.path)
                                                onDismiss()
                                            },
                                        )
                                    }
                                }
                            }
                            2 -> {
                                if (health.staleNotes.isEmpty()) {
                                    item { HealthEmptyRow("No stale notes (threshold: ${health.staleDays}d).") }
                                } else {
                                    items(health.staleNotes, key = { it.path }) { item ->
                                        val ageSuffix = item.ageDays?.let { " · ${it}d old" } ?: ""
                                        HealthNavRow(
                                            title = item.title,
                                            subtitle = "${item.path}$ageSuffix",
                                            onClick = {
                                                onOpenNote(item.path)
                                                onDismiss()
                                            },
                                        )
                                    }
                                }
                            }
                            3 -> {
                                if (health.uningestedRaw.isEmpty()) {
                                    item { HealthEmptyRow("All raw/ sources have been ingested.") }
                                } else {
                                    items(health.uningestedRaw, key = { it.path }) { item ->
                                        HealthNavRow(
                                            title = item.name,
                                            subtitle = item.path,
                                            onClick = {
                                                onOpenNote(item.path)
                                                onDismiss()
                                            },
                                        )
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun HealthNavRow(
    title: String,
    subtitle: String,
    onClick: () -> Unit,
) {
    val colors = LocalPocketColors.current
    Surface(
        shape = RoundedCornerShape(10.dp),
        color = colors.Elevated,
        border = BorderStroke(1.dp, colors.Border),
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = 52.dp)
            .clickable(onClick = onClick),
    ) {
        Column(
            modifier = Modifier.padding(horizontal = 12.dp, vertical = 10.dp),
            verticalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            Text(
                text = title,
                style = MaterialTheme.typography.bodyMedium,
                fontWeight = FontWeight.Medium,
                color = colors.Text,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Text(
                text = subtitle,
                style = MaterialTheme.typography.labelSmall,
                fontFamily = FontFamily.Monospace,
                color = colors.TextDim,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

@Composable
private fun HealthEmptyRow(text: String) {
    Text(
        text = text,
        style = MaterialTheme.typography.bodyMedium,
        color = LocalPocketColors.current.TextDim,
        modifier = Modifier.padding(vertical = 20.dp),
    )
}
