package com.shifamily.pocketagent.ui.notes

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.AutoAwesome
import androidx.compose.material.icons.rounded.HealthAndSafety
import androidx.compose.material.icons.rounded.Settings
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import com.shifamily.pocketagent.audio.AudioFocusManager
import com.shifamily.pocketagent.core.NativeAnnotationsStore
import com.shifamily.pocketagent.core.NativeChatStore
import com.shifamily.pocketagent.core.NativeHapticStyle
import com.shifamily.pocketagent.core.NativeNoteDocument
import com.shifamily.pocketagent.core.NativeNoteSelectionContext
import com.shifamily.pocketagent.core.NativeNoteTranslateContext
import com.shifamily.pocketagent.core.NativeNoteTranslateStore
import com.shifamily.pocketagent.core.NativeNotesBrowserStore
import com.shifamily.pocketagent.core.NativeNotesTier2Store
import com.shifamily.pocketagent.core.Origin
import com.shifamily.pocketagent.core.QuickLookTempStaging
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.ui.theme.LocalPocketColors

/**
 * Compact Tier 2 actions row inside `NotesTreeSidebarPane` (`PA-459`):
 * - Vault AI Chat drawer toggle
 * - Vault Health diagnostics (`GET .../health`)
 * - Vault Settings (`GET/PATCH .../vaults/:id` + `.../config`)
 *
 * Always visible (including `embeddedInWideShell = true`) with >= 48dp touch targets.
 */
@Composable
internal fun NotesTier2ActionsRow(
    isOnline: Boolean,
    isOfflineMode: Boolean,
    isVaultChatOpen: Boolean,
    onToggleVaultChat: () -> Unit,
    onOpenVaultHealth: () -> Unit,
    onOpenVaultSettings: () -> Unit,
    onHaptic: (NativeHapticStyle) -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = LocalPocketColors.current
    val onlineEnabled = isOnline && !isOfflineMode

    Row(
        modifier = modifier
            .fillMaxWidth()
            .padding(horizontal = 10.dp, vertical = 2.dp),
        horizontalArrangement = Arrangement.spacedBy(6.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        OutlinedButton(
            onClick = {
                onHaptic(NativeHapticStyle.LIGHT)
                onToggleVaultChat()
            },
            enabled = onlineEnabled,
            shape = RoundedCornerShape(10.dp),
            border = BorderStroke(
                1.dp,
                if (isVaultChatOpen) colors.Accent else colors.Border,
            ),
            contentPadding = PaddingValues(horizontal = 10.dp, vertical = 0.dp),
            modifier = Modifier
                .weight(1f)
                .heightIn(min = 48.dp)
                .testTag("notesBrowser.vaultChatButton"),
        ) {
            Icon(
                imageVector = Icons.Rounded.AutoAwesome,
                contentDescription = null,
                tint = if (isVaultChatOpen) colors.Accent else colors.Text,
                modifier = Modifier.size(16.dp),
            )
            Spacer(Modifier.width(5.dp))
            Text(
                text = "Vault AI",
                style = MaterialTheme.typography.labelMedium,
                fontWeight = if (isVaultChatOpen) FontWeight.SemiBold else FontWeight.Medium,
                color = if (isVaultChatOpen) colors.Accent else colors.Text,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }

        IconButton(
            onClick = {
                onHaptic(NativeHapticStyle.LIGHT)
                onOpenVaultHealth()
            },
            enabled = onlineEnabled,
            modifier = Modifier
                .size(48.dp)
                .testTag("notesBrowser.vaultHealthButton"),
        ) {
            Icon(
                imageVector = Icons.Rounded.HealthAndSafety,
                contentDescription = "Vault Health",
                tint = if (onlineEnabled) colors.Text else colors.TextDim,
            )
        }

        IconButton(
            onClick = {
                onHaptic(NativeHapticStyle.LIGHT)
                onOpenVaultSettings()
            },
            enabled = onlineEnabled,
            modifier = Modifier
                .size(48.dp)
                .testTag("notesBrowser.vaultSettingsButton"),
        ) {
            Icon(
                imageVector = Icons.Rounded.Settings,
                contentDescription = "Vault Settings",
                tint = if (onlineEnabled) colors.Text else colors.TextDim,
            )
        }
    }
}

/**
 * Extracted Tier 2 modal host so `NativeNotesBrowserScreen` stays decomposed and safe
 * under Android D8/dex2oat release compilation (`PA-459`).
 */
@Composable
internal fun NotesBrowserTier2DialogsHost(
    tier2Store: NativeNotesTier2Store,
    translateStore: NativeNoteTranslateStore,
    vaultChatStore: NativeChatStore,
    notesStore: NativeNotesBrowserStore,
    annotationsStore: NativeAnnotationsStore?,
    profile: ServerProfile,
    vaultId: String,
    vaultName: String,
    hostId: String?,
    activeDoc: NativeNoteDocument?,
    isLocked: Boolean,
    isOnline: Boolean,
    audioFocusManager: AudioFocusManager? = null,
    hasUnsavedDraftForVersionHistory: Boolean = false,
    quickLookTempStaging: QuickLookTempStaging,
    cookieHeaderProvider: (Origin) -> String?,
    translateRequest: Pair<String, NativeNoteTranslateContext?>?,
    showVaultHealth: Boolean,
    versionHistoryPath: String?,
    showVaultSettings: Boolean,
    showModalVaultChat: Boolean,
    vaultChatIncludeNoteChip: Boolean,
    vaultChatSelection: NativeNoteSelectionContext?,
    vaultChatPrefillPrompt: String?,
    vaultChatPrefillNonce: Long,
    onDismissTranslate: () -> Unit,
    onDismissVaultHealth: () -> Unit,
    onOpenNoteFromHealth: (String) -> Unit,
    onDismissVersionHistory: () -> Unit,
    onVersionRestored: (confirmedDiscardDraft: Boolean) -> Unit,
    onDismissVaultSettings: () -> Unit,
    onToggleVaultChatIncludeNoteChip: (Boolean) -> Unit,
    onClearVaultChatSelectionChip: () -> Unit,
    onOpenFullWebView: (String) -> Unit,
    onOpenChangedNoteFromChat: (String) -> Unit,
    onDismissModalVaultChat: () -> Unit,
) {
    if (isLocked) return
    val colors = LocalPocketColors.current

    if (translateRequest != null) {
        NotesTranslateDialog(
            translateStore = translateStore,
            annotationsStore = annotationsStore,
            profile = profile,
            vaultId = vaultId,
            hostId = hostId,
            document = activeDoc,
            initialText = translateRequest.first,
            initialContext = translateRequest.second,
            isLocked = isLocked,
            isOnline = isOnline,
            onDismiss = onDismissTranslate,
        )
    }

    if (showVaultHealth) {
        NotesVaultHealthDialog(
            tier2Store = tier2Store,
            profile = profile,
            vaultId = vaultId,
            vaultName = vaultName,
            hostId = hostId,
            isLocked = isLocked,
            onOpenNote = onOpenNoteFromHealth,
            onDismiss = onDismissVaultHealth,
        )
    }

    if (versionHistoryPath != null) {
        NotesVersionHistoryDialog(
            tier2Store = tier2Store,
            profile = profile,
            vaultId = vaultId,
            vaultName = vaultName,
            hostId = hostId,
            notePath = versionHistoryPath,
            isLocked = isLocked,
            hasUnsavedLocalDraft = hasUnsavedDraftForVersionHistory,
            quickLookTempStaging = quickLookTempStaging,
            cookieHeaderProvider = cookieHeaderProvider,
            onVersionRestored = onVersionRestored,
            onDismiss = onDismissVersionHistory,
        )
    }

    if (showVaultSettings) {
        NotesVaultSettingsDialog(
            tier2Store = tier2Store,
            notesStore = notesStore,
            profile = profile,
            vaultId = vaultId,
            vaultName = vaultName,
            hostId = hostId,
            isLocked = isLocked,
            isOnline = isOnline,
            onDismiss = onDismissVaultSettings,
        )
    }

    if (showModalVaultChat) {
        Dialog(
            onDismissRequest = onDismissModalVaultChat,
            properties = DialogProperties(usePlatformDefaultWidth = false),
        ) {
            Surface(
                shape = RoundedCornerShape(16.dp),
                color = colors.Background,
                border = BorderStroke(1.dp, colors.Border),
                modifier = Modifier
                    .fillMaxWidth(0.95f)
                    .fillMaxHeight(0.88f)
                    .testTag("notesVaultChat.modalDialog"),
            ) {
                NotesVaultChatDrawer(
                    tier2Store = tier2Store,
                    vaultChatStore = vaultChatStore,
                    profile = profile,
                    vaultId = vaultId,
                    vaultName = vaultName,
                    hostId = hostId,
                    activeNotePath = activeDoc?.path,
                    includeNoteChip = vaultChatIncludeNoteChip,
                    attachedSelection = vaultChatSelection,
                    prefillPrompt = vaultChatPrefillPrompt,
                    prefillNonce = vaultChatPrefillNonce,
                    isLocked = isLocked,
                    cookieHeaderProvider = cookieHeaderProvider,
                    audioFocusManager = audioFocusManager,
                    onToggleIncludeNoteChip = onToggleVaultChatIncludeNoteChip,
                    onClearSelectionChip = onClearVaultChatSelectionChip,
                    onOpenFullWebView = onOpenFullWebView,
                    onOpenChangedNote = { path ->
                        onDismissModalVaultChat()
                        onOpenChangedNoteFromChat(path)
                    },
                    onClose = onDismissModalVaultChat,
                )
            }
        }
    }
}
