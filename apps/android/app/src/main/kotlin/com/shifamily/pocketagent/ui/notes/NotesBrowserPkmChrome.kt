package com.shifamily.pocketagent.ui.notes

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Arrangement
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
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ManageSearch
import androidx.compose.material.icons.rounded.Today
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.VerticalDivider
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.shifamily.pocketagent.core.NativeHapticStyle
import com.shifamily.pocketagent.core.NativeNotesSidebarMode
import com.shifamily.pocketagent.core.NativeNotesUiState
import com.shifamily.pocketagent.ui.theme.LocalPocketColors

/**
 * Compact PKM & Sync chrome strip rendered inside `NotesTreeSidebarPane` (`PA-458`):
 * - 1-Tap Daily Note ("Today") button (`Ctrl+J` / `Meta+J`)
 * - Vault Quick Switcher ("Switch") button (`Ctrl+O` / `Meta+O`)
 * - Segmented `Files | Tags` sidebar toggle
 * - Compact Git Sync status pill + 1-tap Sync Now when the vault is a Git repo
 *
 * Extracted into its own file so `NativeNotesBrowserScreen` stays decomposed and safe
 * under D8 release compilation. All interactive controls maintain >= 48dp touch targets.
 */
@Composable
internal fun NotesPkmQuickActionsStrip(
    uiState: NativeNotesUiState,
    isOnline: Boolean,
    isLocked: Boolean,
    onOpenTodayDailyNote: () -> Unit,
    onOpenQuickSwitcher: () -> Unit,
    onSelectSidebarMode: (NativeNotesSidebarMode) -> Unit,
    onTapGitSyncPill: () -> Unit,
    onSyncNow: () -> Unit,
    onHaptic: (NativeHapticStyle) -> Unit,
    modifier: Modifier = Modifier,
) {
    if (isLocked) return
    val colors = LocalPocketColors.current

    Column(
        modifier = modifier
            .fillMaxWidth()
            .padding(horizontal = 10.dp, vertical = 6.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        // Persistent Today (Daily Note) + Quick Switcher actions (always visible, even embeddedInWideShell)
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            OutlinedButton(
                onClick = {
                    onHaptic(NativeHapticStyle.LIGHT)
                    onOpenTodayDailyNote()
                },
                enabled = isOnline && !uiState.isOfflineMode && !uiState.isOpeningDailyNote,
                shape = RoundedCornerShape(10.dp),
                border = BorderStroke(1.dp, colors.Accent.copy(alpha = 0.45f)),
                contentPadding = PaddingValues(horizontal = 10.dp, vertical = 0.dp),
                modifier = Modifier
                    .weight(1f)
                    .heightIn(min = 48.dp)
                    .testTag("notesBrowser.todayButton"),
            ) {
                if (uiState.isOpeningDailyNote) {
                    CircularProgressIndicator(
                        modifier = Modifier.size(16.dp),
                        strokeWidth = 2.dp,
                        color = colors.Accent,
                    )
                } else {
                    Icon(
                        imageVector = Icons.Rounded.Today,
                        contentDescription = null,
                        tint = colors.Accent,
                        modifier = Modifier.size(17.dp),
                    )
                }
                Spacer(Modifier.width(5.dp))
                Text(
                    text = "Today",
                    style = MaterialTheme.typography.labelMedium,
                    fontWeight = FontWeight.SemiBold,
                    color = colors.Accent,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }

            OutlinedButton(
                onClick = {
                    onHaptic(NativeHapticStyle.LIGHT)
                    onOpenQuickSwitcher()
                },
                shape = RoundedCornerShape(10.dp),
                border = BorderStroke(1.dp, colors.Border),
                contentPadding = PaddingValues(horizontal = 10.dp, vertical = 0.dp),
                modifier = Modifier
                    .weight(1f)
                    .heightIn(min = 48.dp)
                    .testTag("notesBrowser.quickSwitcherButton"),
            ) {
                Icon(
                    imageVector = Icons.AutoMirrored.Rounded.ManageSearch,
                    contentDescription = null,
                    tint = colors.Text,
                    modifier = Modifier.size(18.dp),
                )
                Spacer(Modifier.width(5.dp))
                Text(
                    text = "Switch",
                    style = MaterialTheme.typography.labelMedium,
                    fontWeight = FontWeight.Medium,
                    color = colors.Text,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }

        // Segmented Files | Tags switcher
        NotesSidebarModeToggle(
            selectedMode = uiState.sidebarMode,
            tagCount = uiState.vaultTags.size,
            onSelectMode = { mode ->
                onHaptic(NativeHapticStyle.SELECTION)
                onSelectSidebarMode(mode)
            },
            modifier = Modifier.fillMaxWidth(),
        )

        // Compact Git Sync pill when active vault is a git repository
        if (uiState.activeVault?.isGitRepo == true) {
            NotesGitSyncPill(
                vault = uiState.activeVault,
                syncStatus = uiState.syncStatus,
                isSyncing = uiState.isSyncingVault,
                isOnline = isOnline && !uiState.isOfflineMode,
                isLocked = isLocked,
                onTapPill = {
                    onHaptic(NativeHapticStyle.LIGHT)
                    onTapGitSyncPill()
                },
                onSyncNow = {
                    onHaptic(NativeHapticStyle.LIGHT)
                    onSyncNow()
                },
            )
        }
    }
}

/**
 * Isolated dialog host for PA-458 Quick Switcher and Git Sync detail modal so
 * `NativeNotesBrowserScreen` remains compact under D8 release compilation.
 */
@Composable
internal fun NotesBrowserPkmDialogsHost(
    vaultName: String,
    uiState: NativeNotesUiState,
    isOnline: Boolean,
    isLocked: Boolean,
    showQuickSwitcher: Boolean,
    showGitSyncDialog: Boolean,
    onDismissQuickSwitcher: () -> Unit,
    onSelectQuickSwitcherPath: (String) -> Unit,
    onDismissGitSyncDialog: () -> Unit,
    onSyncNow: () -> Unit,
    onToggleSyncPause: () -> Unit,
    onRefreshSyncStatus: () -> Unit,
    onOpenFullWebConflicts: () -> Unit,
) {
    if (isLocked) return

    if (showQuickSwitcher) {
        NotesQuickSwitcherDialog(
            vaultName = vaultName,
            notes = uiState.effectiveQuickSwitcherNotes,
            recentPaths = uiState.recentNotePaths,
            isLoading = uiState.isLoadingIndexNotes,
            isLocked = isLocked,
            onSelectNote = onSelectQuickSwitcherPath,
            onDismiss = onDismissQuickSwitcher,
        )
    }

    if (showGitSyncDialog && uiState.activeVault?.isGitRepo == true) {
        NotesGitSyncDetailDialog(
            vault = uiState.activeVault,
            syncStatus = uiState.syncStatus,
            conflicts = uiState.syncConflicts,
            isSyncing = uiState.isSyncingVault,
            isUpdatingPause = uiState.isUpdatingSyncPause,
            isLoadingStatus = uiState.isLoadingSyncStatus,
            actionError = uiState.syncActionError,
            isOnline = isOnline && !uiState.isOfflineMode,
            isLocked = isLocked,
            onSyncNow = onSyncNow,
            onTogglePause = onToggleSyncPause,
            onRefreshStatus = onRefreshSyncStatus,
            onOpenFullWebConflicts = onOpenFullWebConflicts,
            onDismiss = onDismissGitSyncDialog,
        )
    }
}

/**
 * Adaptive Backlinks host for `NativeNoteReaderScreen` (`PA-458`):
 * - Docks a collapsible 288dp right-hand panel when the reader pane is wide (`>= 720dp`).
 * - Presents `NotesBacklinksDialog` on phones and narrow windows.
 */
@Composable
internal fun NotesReaderBacklinksHost(
    showBacklinks: Boolean,
    uiState: NativeNotesUiState,
    isLocked: Boolean,
    onSelectBacklinkMention: ((String, Int?) -> Unit)?,
    onRefreshBacklinks: (() -> Unit)?,
    onCloseBacklinks: () -> Unit,
    modifier: Modifier = Modifier,
    content: @Composable (Modifier) -> Unit,
) {
    BoxWithConstraints(modifier = modifier.fillMaxWidth()) {
        val dockPanel = showBacklinks && !isLocked && maxWidth >= 720.dp && onSelectBacklinkMention != null
        Row(modifier = Modifier.fillMaxSize()) {
            content(Modifier.weight(1f).fillMaxHeight())
            if (dockPanel) {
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
                    modifier = Modifier.width(288.dp).fillMaxHeight(),
                )
            }
        }

        if (showBacklinks && !isLocked && !dockPanel && onSelectBacklinkMention != null) {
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
