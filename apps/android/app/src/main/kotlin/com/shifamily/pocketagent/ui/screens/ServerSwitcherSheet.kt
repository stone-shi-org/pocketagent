package com.shifamily.pocketagent.ui.screens

import android.content.ClipData
import android.content.ClipDescription
import android.content.ClipboardManager
import android.content.Context
import android.os.PersistableBundle
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.OpenInNew
import androidx.compose.material.icons.rounded.AddCircleOutline
import androidx.compose.material.icons.rounded.Backup
import androidx.compose.material.icons.rounded.Book
import androidx.compose.material.icons.rounded.Check
import androidx.compose.material.icons.rounded.CloudSync
import androidx.compose.material.icons.rounded.ContentCopy
import androidx.compose.material.icons.rounded.DeleteOutline
import androidx.compose.material.icons.rounded.DeleteSweep
import androidx.compose.material.icons.rounded.Dns
import androidx.compose.material.icons.rounded.Download
import androidx.compose.material.icons.rounded.Edit
import androidx.compose.material.icons.rounded.Key
import androidx.compose.material.icons.rounded.Keyboard
import androidx.compose.material.icons.rounded.Lock
import androidx.compose.material.icons.rounded.Mic
import androidx.compose.material.icons.rounded.MonitorHeart
import androidx.compose.material.icons.rounded.QrCode2
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material.icons.rounded.Schedule
import androidx.compose.material.icons.rounded.Search
import androidx.compose.material.icons.rounded.Upload
import androidx.compose.material.icons.rounded.VpnKey
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.SwitchDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.semantics.testTagsAsResourceId
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import android.os.Build
import com.shifamily.pocketagent.BuildConfig
import com.shifamily.pocketagent.ai.OnDeviceSummaryUiState
import com.shifamily.pocketagent.audio.SpokenCueUiState
import com.shifamily.pocketagent.core.AppBuildVersionFormatter
import com.shifamily.pocketagent.core.AppLockPolicy
import com.shifamily.pocketagent.core.HostColorBadgeInfo
import com.shifamily.pocketagent.core.LiveConnectionStatus
import com.shifamily.pocketagent.core.LiveConnectionUiState
import com.shifamily.pocketagent.core.OnDeviceSummaryAvailability
import com.shifamily.pocketagent.core.RemotePushUiState
import com.shifamily.pocketagent.core.ScopedCaptureQueueCounts
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.display.KeepAwakeUiState
import com.shifamily.pocketagent.offline.OfflineNotesUiState
import com.shifamily.pocketagent.security.AppLockUiState
import com.shifamily.pocketagent.security.ExternalAutomationUiState
import com.shifamily.pocketagent.sync.ProfileBackupUiState
import com.shifamily.pocketagent.ui.chrome.HostColorBadgePill
import com.shifamily.pocketagent.fastpath.SharedPreferencesWordCompletionPreferenceStore
import com.shifamily.pocketagent.ui.theme.LocalPocketColors
import com.shifamily.pocketagent.ui.theme.pocketHoverAndFocusRing
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/**
 * Native bottom sheet for switching/managing servers, reloading/clearing cache,
 * and configuring opt-in BiometricPrompt App Lock.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ServerSwitcherSheet(
    profiles: List<ServerProfile>,
    activeProfileId: String?,
    currentUrl: String?,
    appLockState: AppLockUiState,
    liveConnectionState: LiveConnectionUiState = LiveConnectionUiState(),
    remotePushState: RemotePushUiState = RemotePushUiState(),
    captureQueueCounts: ScopedCaptureQueueCounts = ScopedCaptureQueueCounts.ZERO,
    canPostPromotedLiveUpdates: Boolean = false,
    supportsMultiWindow: Boolean = false,
    layoutPostureLabel: String? = null,
    appSearchEnabled: Boolean = false,
    keepAwakeState: KeepAwakeUiState = KeepAwakeUiState(),
    spokenCueState: SpokenCueUiState = SpokenCueUiState(),
    offlineNotesState: OfflineNotesUiState = OfflineNotesUiState(),
    externalAutomationState: ExternalAutomationUiState = ExternalAutomationUiState(),
    profileBackupState: ProfileBackupUiState = ProfileBackupUiState(),
    mtlsProfileIds: Set<String> = emptySet(),
    floatingBubblesEnabled: Boolean = false,
    osBubblesAllowed: Boolean = true,
    onToggleFloatingBubbles: (Boolean) -> Unit = {},
    fastPathEnabled: Boolean = false,
    onToggleFastPath: (Boolean) -> Unit = {},
    nativeTerminalEnabled: Boolean = true,
    onToggleNativeTerminal: (Boolean) -> Unit = {},
    onShareRouteQr: (() -> Unit)? = null,
    onDeviceSummaryState: OnDeviceSummaryUiState = OnDeviceSummaryUiState(),
    onToggleOnDeviceSummaries: (Boolean) -> Unit = {},
    onOpenFloatingBubbleNow: (() -> Unit)? = null,
    onOpenBubbleSettings: (() -> Unit)? = null,
    onOpenNewWindow: (() -> Unit)? = null,
    onOpenCommandPalette: (() -> Unit)? = null,
    onOpenMeetingRecorder: (() -> Unit)? = null,
    meetingRecorderActive: Boolean = false,
    meetingRecorderPendingCount: Int = 0,
    onOpenOpsConsole: (() -> Unit)? = null,
    onOpenFleetAdmin: (() -> Unit)? = null,
    onOpenDeviceApproval: (() -> Unit)? = null,
    onOpenKeyboardShortcuts: (() -> Unit)? = null,
    onOpenDiagnostics: (() -> Unit)? = null,
    onToggleAppSearch: (Boolean) -> Unit = {},
    onToggleKeepAwake: (Boolean) -> Unit = {},
    onToggleSpokenCues: (Boolean) -> Unit = {},
    onToggleSpokenCuesWhileLocked: (Boolean) -> Unit = {},
    onToggleOfflineNotes: (Boolean) -> Unit = {},
    onOpenOfflineReader: (() -> Unit)? = null,
    onClearOfflineNotes: () -> Unit = {},
    onDiscardDetachedStudyUpdates: () -> Unit = {},
    onToggleExternalAutomation: (Boolean) -> Unit = {},
    onCopyExternalAutomationKey: () -> String? = { null },
    onRotateExternalAutomationKey: () -> Unit = {},
    onToggleProfileBackupSync: (Boolean) -> Unit = {},
    onExportEncryptedBackup: () -> Unit = {},
    onImportEncryptedBackup: () -> Unit = {},
    onSyncProfilesNow: () -> Unit = {},
    onSelectServer: (ServerProfile) -> Unit,
    onAddServer: () -> Unit,
    onEditServer: (ServerProfile) -> Unit,
    onDeleteServer: (ServerProfile) -> Unit,
    onReload: () -> Unit,
    onClearWebCache: suspend () -> Unit,
    onRetryCapturesNow: () -> Unit = {},
    onDiscardDetachedCaptures: () -> Unit = {},
    onOpenLiveUpdateSettings: () -> Unit = {},
    onToggleLiveConnection: (Boolean) -> Unit = {},
    onToggleUnifiedPush: (Boolean) -> Unit = {},
    onToggleFcm: (Boolean) -> Unit = {},
    onToggleAppLock: (Boolean) -> Unit,
    onLockNow: () -> Unit,
    onDismiss: () -> Unit,
) {
    val context = LocalContext.current
    val coroutineScope = rememberCoroutineScope()
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    var copiedUrl by remember { mutableStateOf(false) }
    var copiedAutomationKey by remember { mutableStateOf(false) }
    var isClearingCache by remember { mutableStateOf(false) }
    var cacheCleared by remember { mutableStateOf(false) }
    var confirmingDiscardDetachedStudy by remember { mutableStateOf(false) }
    val activeProfile = profiles.firstOrNull { it.id == activeProfileId }
    val urlToCopy = currentUrl ?: activeProfile?.urlString

    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = sheetState,
        containerColor = LocalPocketColors.current.Background,
        contentColor = LocalPocketColors.current.Text,
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .semantics { testTagsAsResourceId = true }
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 20.dp)
                .padding(bottom = 24.dp)
                .navigationBarsPadding(),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(
                    text = "Servers & Security",
                    style = MaterialTheme.typography.titleLarge,
                    fontWeight = FontWeight.SemiBold,
                    color = LocalPocketColors.current.Text,
                )
                if (!layoutPostureLabel.isNullOrBlank()) {
                    Text(
                        text = layoutPostureLabel,
                        style = MaterialTheme.typography.labelSmall,
                        color = LocalPocketColors.current.TextDim,
                        modifier = Modifier.testTag("switcher.layoutPostureLabel"),
                    )
                }
            }

            if (activeProfile != null) {
                SectionHeader("Current Page")
                Surface(
                    shape = RoundedCornerShape(14.dp),
                    color = LocalPocketColors.current.Elevated,
                    border = BorderStroke(1.dp, LocalPocketColors.current.Border),
                ) {
                    Column(modifier = Modifier.fillMaxWidth()) {
                        if (supportsMultiWindow && onOpenNewWindow != null) {
                            SwitcherActionRow(
                                icon = Icons.AutoMirrored.Rounded.OpenInNew,
                                label = "Open in Adjacent Window",
                                testTag = "switcher.openNewWindowButton",
                                onClick = {
                                    onOpenNewWindow()
                                    onDismiss()
                                },
                            )
                            HorizontalDivider(color = LocalPocketColors.current.Border)
                        }
                        if (onOpenMeetingRecorder != null) {
                            val meetingLabel = when {
                                meetingRecorderActive -> "Meeting Recorder · Recording"
                                meetingRecorderPendingCount > 0 ->
                                    "Meeting Recorder ($meetingRecorderPendingCount pending)"
                                else -> "Meeting Recorder"
                            }
                            SwitcherActionRow(
                                icon = Icons.Rounded.Mic,
                                label = meetingLabel,
                                tint = if (meetingRecorderActive) LocalPocketColors.current.Danger else LocalPocketColors.current.Text,
                                enabled = AppLockPolicy.allowsMeetingRecorderPresentation(isLocked = appLockState.isLocked),
                                testTag = "switcher.meetingRecorderButton",
                                onClick = {
                                    if (AppLockPolicy.allowsMeetingRecorderPresentation(isLocked = appLockState.isLocked)) {
                                        onDismiss()
                                        onOpenMeetingRecorder()
                                    }
                                },
                            )
                            HorizontalDivider(color = LocalPocketColors.current.Border)
                        }
                        if (onOpenOpsConsole != null) {
                            SwitcherActionRow(
                                icon = Icons.Rounded.Schedule,
                                label = "Cron, Webhooks & CI",
                                enabled = AppLockPolicy.allowsOpsConsolePresentation(isLocked = appLockState.isLocked),
                                testTag = "switcher.opsConsoleButton",
                                onClick = {
                                    if (AppLockPolicy.allowsOpsConsolePresentation(isLocked = appLockState.isLocked)) {
                                        onDismiss()
                                        onOpenOpsConsole()
                                    }
                                },
                            )
                            HorizontalDivider(color = LocalPocketColors.current.Border)
                        }
                        if (onOpenFleetAdmin != null) {
                            SwitcherActionRow(
                                icon = Icons.Rounded.Dns,
                                label = "Fleet Admin Console",
                                enabled = AppLockPolicy.allowsFleetAdminPresentation(isLocked = appLockState.isLocked),
                                testTag = "switcher.fleetAdminButton",
                                onClick = {
                                    if (AppLockPolicy.allowsFleetAdminPresentation(isLocked = appLockState.isLocked)) {
                                        onDismiss()
                                        onOpenFleetAdmin()
                                    }
                                },
                            )
                            HorizontalDivider(color = LocalPocketColors.current.Border)
                        }
                        if (onOpenDeviceApproval != null) {
                            SwitcherActionRow(
                                icon = Icons.Rounded.VpnKey,
                                label = "Approve Device (PA-224)",
                                enabled = AppLockPolicy.allowsDeviceApprovalPresentation(isLocked = appLockState.isLocked),
                                testTag = "switcher.approveDeviceButton",
                                onClick = {
                                    if (AppLockPolicy.allowsDeviceApprovalPresentation(isLocked = appLockState.isLocked)) {
                                        onDismiss()
                                        onOpenDeviceApproval()
                                    }
                                },
                            )
                            HorizontalDivider(color = LocalPocketColors.current.Border)
                        }
                        if (onOpenCommandPalette != null) {
                            SwitcherActionRow(
                                icon = Icons.Rounded.Search,
                                label = "Command Palette (Ctrl+K)",
                                enabled = !appLockState.isLocked,
                                testTag = "switcher.commandPaletteButton",
                                onClick = {
                                    onDismiss()
                                    onOpenCommandPalette()
                                },
                            )
                            HorizontalDivider(color = LocalPocketColors.current.Border)
                        }
                        if (onOpenKeyboardShortcuts != null) {
                            SwitcherActionRow(
                                icon = Icons.Rounded.Keyboard,
                                label = "Keyboard Shortcuts",
                                enabled = !appLockState.isLocked,
                                testTag = "switcher.keyboardShortcutsButton",
                                onClick = {
                                    onDismiss()
                                    onOpenKeyboardShortcuts()
                                },
                            )
                            HorizontalDivider(color = LocalPocketColors.current.Border)
                        }
                        SwitcherActionRow(
                            icon = Icons.Rounded.Refresh,
                            label = "Reload",
                            testTag = "switcher.reloadButton",
                            onClick = {
                                onReload()
                                onDismiss()
                            },
                        )
                        HorizontalDivider(color = LocalPocketColors.current.Border)
                        SwitcherActionRow(
                            icon = if (copiedUrl) Icons.Rounded.Check else Icons.Rounded.ContentCopy,
                            label = if (copiedUrl) "URL Copied" else "Copy Current URL",
                            tint = if (copiedUrl) LocalPocketColors.current.Ok else LocalPocketColors.current.Text,
                            enabled = urlToCopy != null,
                            testTag = "switcher.copyUrlButton",
                            onClick = {
                                if (urlToCopy != null) {
                                    val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
                                    cm?.setPrimaryClip(ClipData.newPlainText("PocketAgent URL", urlToCopy))
                                    copiedUrl = true
                                }
                            },
                        )
                        if (onShareRouteQr != null) {
                            HorizontalDivider(color = LocalPocketColors.current.Border)
                            SwitcherActionRow(
                                icon = Icons.Rounded.QrCode2,
                                label = "Share View as QR",
                                enabled = AppLockPolicy.allowsRouteHandoffQR(isLocked = appLockState.isLocked),
                                testTag = "switcher.shareRouteQrButton",
                                onClick = {
                                    if (AppLockPolicy.allowsRouteHandoffQR(isLocked = appLockState.isLocked)) {
                                        onDismiss()
                                        onShareRouteQr()
                                    }
                                },
                            )
                        }
                        HorizontalDivider(color = LocalPocketColors.current.Border)
                        SwitcherActionRow(
                            icon = if (cacheCleared) Icons.Rounded.Check else Icons.Rounded.DeleteSweep,
                            label = if (cacheCleared) "Web Cache Cleared" else "Clear Web Cache",
                            tint = if (cacheCleared) LocalPocketColors.current.Ok else LocalPocketColors.current.Text,
                            enabled = !appLockState.isLocked && !isClearingCache,
                            trailingBusy = isClearingCache,
                            testTag = "switcher.clearCacheButton",
                            onClick = {
                                if (!appLockState.isLocked && !isClearingCache) {
                                    isClearingCache = true
                                    cacheCleared = false
                                    coroutineScope.launch {
                                        try {
                                            onClearWebCache()
                                            cacheCleared = true
                                        } finally {
                                            isClearingCache = false
                                        }
                                        delay(1_800L)
                                        cacheCleared = false
                                    }
                                }
                            },
                        )
                        if (onOpenDiagnostics != null) {
                            HorizontalDivider(color = LocalPocketColors.current.Border)
                            SwitcherActionRow(
                                icon = Icons.Rounded.MonitorHeart,
                                label = "Diagnostics",
                                enabled = AppLockPolicy.allowsDiagnosticsPresentation(isLocked = appLockState.isLocked),
                                testTag = "switcher.diagnosticsButton",
                                onClick = {
                                    if (AppLockPolicy.allowsDiagnosticsPresentation(isLocked = appLockState.isLocked)) {
                                        onDismiss()
                                        onOpenDiagnostics()
                                    }
                                },
                            )
                        }
                        if (urlToCopy != null) {
                            HorizontalDivider(color = LocalPocketColors.current.Border)
                            Text(
                                text = urlToCopy,
                                style = MaterialTheme.typography.bodySmall,
                                fontFamily = FontFamily.Monospace,
                                color = LocalPocketColors.current.TextDim,
                                maxLines = 2,
                                overflow = TextOverflow.Ellipsis,
                                modifier = Modifier.padding(horizontal = 14.dp, vertical = 10.dp),
                            )
                        }
                    }
                }
            }

            if (activeProfile == null && onOpenDiagnostics != null) {
                SectionHeader("Troubleshooting")
                Surface(
                    shape = RoundedCornerShape(14.dp),
                    color = LocalPocketColors.current.Elevated,
                    border = BorderStroke(1.dp, LocalPocketColors.current.Border),
                ) {
                    SwitcherActionRow(
                        icon = Icons.Rounded.MonitorHeart,
                        label = "Diagnostics",
                        enabled = AppLockPolicy.allowsDiagnosticsPresentation(isLocked = appLockState.isLocked),
                        testTag = "switcher.diagnosticsButton",
                        onClick = {
                            if (AppLockPolicy.allowsDiagnosticsPresentation(isLocked = appLockState.isLocked)) {
                                onDismiss()
                                onOpenDiagnostics()
                            }
                        },
                    )
                }
            }

            SectionHeader("Saved Servers")
            Surface(
                shape = RoundedCornerShape(14.dp),
                color = LocalPocketColors.current.Elevated,
                border = BorderStroke(1.dp, LocalPocketColors.current.Border),
            ) {
                Column(modifier = Modifier.fillMaxWidth()) {
                    profiles.forEachIndexed { idx, profile ->
                        if (idx > 0) HorizontalDivider(color = LocalPocketColors.current.Border)
                        val isActive = profile.id == activeProfileId
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clickable {
                                    onSelectServer(profile)
                                    onDismiss()
                                }
                                .padding(start = 14.dp, end = 6.dp, top = 12.dp, bottom = 12.dp)
                                .testTag("switcher.serverRow.${profile.id}"),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Column(
                                modifier = Modifier.weight(1f),
                                verticalArrangement = Arrangement.spacedBy(2.dp),
                            ) {
                                Row(
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                                ) {
                                    if (isActive) {
                                        Icon(
                                            imageVector = Icons.Rounded.Check,
                                            contentDescription = "Active",
                                            tint = LocalPocketColors.current.Accent,
                                            modifier = Modifier.size(16.dp),
                                        )
                                    }
                                    Text(
                                        text = profile.name,
                                        style = MaterialTheme.typography.bodyLarge,
                                        fontWeight = if (isActive) FontWeight.SemiBold else FontWeight.Medium,
                                        color = LocalPocketColors.current.Text,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                        modifier = Modifier.weight(1f, fill = false),
                                    )
                                    val tag = profile.colorTag
                                    if (tag != null) {
                                        HostColorBadgePill(
                                            badge = HostColorBadgeInfo(
                                                tag = tag,
                                                label = tag.displayName,
                                            ),
                                            isDarkSurface = false,
                                            compact = true,
                                        )
                                    }
                                }
                                Text(
                                    text = profile.urlString,
                                    style = MaterialTheme.typography.bodySmall,
                                    fontFamily = FontFamily.Monospace,
                                    color = LocalPocketColors.current.TextDim,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                                val metaParts = buildList {
                                    add(profile.kind.displayName)
                                    profile.lastVersion?.let { add("v$it") }
                                    if (profile.id in mtlsProfileIds) add("mTLS")
                                }
                                Text(
                                    text = metaParts.joinToString(" · "),
                                    style = MaterialTheme.typography.labelSmall,
                                    color = LocalPocketColors.current.TextDim,
                                )
                            }
                            IconButton(
                                onClick = { onEditServer(profile) },
                                modifier = Modifier
                                    .testTag("switcher.editServer.${profile.id}")
                                    .semantics { contentDescription = "Edit ${profile.name}" },
                            ) {
                                Icon(
                                    imageVector = Icons.Rounded.Edit,
                                    contentDescription = "Edit",
                                    tint = LocalPocketColors.current.TextDim,
                                    modifier = Modifier.size(20.dp),
                                )
                            }
                            IconButton(
                                onClick = { onDeleteServer(profile) },
                                modifier = Modifier
                                    .testTag("switcher.deleteServer.${profile.id}")
                                    .semantics { contentDescription = "Delete ${profile.name}" },
                            ) {
                                Icon(
                                    imageVector = Icons.Rounded.DeleteOutline,
                                    contentDescription = "Delete",
                                    tint = LocalPocketColors.current.Danger,
                                    modifier = Modifier.size(20.dp),
                                )
                            }
                        }
                    }

                    if (profiles.isNotEmpty()) {
                        HorizontalDivider(color = LocalPocketColors.current.Border)
                    }

                    SwitcherActionRow(
                        icon = Icons.Rounded.AddCircleOutline,
                        label = "Add Server",
                        tint = LocalPocketColors.current.Accent,
                        testTag = "switcher.addServerButton",
                        onClick = onAddServer,
                    )
                }
            }

            SectionHeader("Notifications")
            Surface(
                shape = RoundedCornerShape(14.dp),
                color = LocalPocketColors.current.Elevated,
                border = BorderStroke(1.dp, LocalPocketColors.current.Border),
            ) {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(14.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Column(
                            modifier = Modifier
                                .weight(1f)
                                .padding(end = 12.dp),
                            verticalArrangement = Arrangement.spacedBy(2.dp),
                        ) {
                            Text(
                                text = "Background Live Connection",
                                style = MaterialTheme.typography.bodyLarge,
                                fontWeight = FontWeight.Medium,
                                color = LocalPocketColors.current.Text,
                            )
                            Text(
                                text = "Keep a low-priority LAN/Tailscale stream to /api/push/events for instant generic approval alerts without Firebase.",
                                style = MaterialTheme.typography.bodySmall,
                                color = LocalPocketColors.current.TextDim,
                            )
                        }
                        Switch(
                            checked = liveConnectionState.enabled,
                            onCheckedChange = { requested -> onToggleLiveConnection(requested) },
                            colors = SwitchDefaults.colors(
                                checkedThumbColor = LocalPocketColors.current.OnAccent,
                                checkedTrackColor = LocalPocketColors.current.Accent,
                            ),
                            modifier = Modifier
                                .testTag("switcher.liveConnectionToggle")
                                .semantics { contentDescription = "Background Live Connection" },
                        )
                    }
                    Text(
                        text = "Status: ${liveConnectionState.statusBadgeLabel()}",
                        style = MaterialTheme.typography.labelSmall,
                        color = when (liveConnectionState.status) {
                            LiveConnectionStatus.CONNECTED -> LocalPocketColors.current.Ok
                            LiveConnectionStatus.AUTH_REQUIRED -> LocalPocketColors.current.Danger
                            else -> LocalPocketColors.current.TextDim
                        },
                        modifier = Modifier.testTag("switcher.liveConnectionStatus"),
                    )
                    HorizontalDivider(color = LocalPocketColors.current.Border)
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Column(
                            modifier = Modifier
                                .weight(1f)
                                .padding(end = 12.dp),
                            verticalArrangement = Arrangement.spacedBy(2.dp),
                        ) {
                            Text(
                                text = "UnifiedPush",
                                style = MaterialTheme.typography.bodyLarge,
                                fontWeight = FontWeight.Medium,
                                color = LocalPocketColors.current.Text,
                            )
                            Text(
                                text = if (remotePushState.availableDistributors.isEmpty()) {
                                    "Install a UnifiedPush distributor (e.g. ntfy or NextPush) for wake-from-doze push without Google."
                                } else {
                                    val names = remotePushState.availableDistributors.joinToString(", ") { it.second }
                                    "Receive generic wake-up alerts via UnifiedPush ($names)."
                                },
                                style = MaterialTheme.typography.bodySmall,
                                color = LocalPocketColors.current.TextDim,
                            )
                        }
                        Switch(
                            checked = remotePushState.unifiedPushEnabled,
                            enabled = remotePushState.unifiedPushEnabled || remotePushState.availableDistributors.isNotEmpty(),
                            onCheckedChange = { requested -> onToggleUnifiedPush(requested) },
                            colors = SwitchDefaults.colors(
                                checkedThumbColor = LocalPocketColors.current.OnAccent,
                                checkedTrackColor = LocalPocketColors.current.Accent,
                            ),
                            modifier = Modifier
                                .testTag("switcher.unifiedPushToggle")
                                .semantics { contentDescription = "UnifiedPush" },
                        )
                    }
                    HorizontalDivider(color = LocalPocketColors.current.Border)
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Column(
                            modifier = Modifier
                                .weight(1f)
                                .padding(end = 12.dp),
                            verticalArrangement = Arrangement.spacedBy(2.dp),
                        ) {
                            Text(
                                text = "Firebase Cloud Messaging (FCM)",
                                style = MaterialTheme.typography.bodyLarge,
                                fontWeight = FontWeight.Medium,
                                color = LocalPocketColors.current.Text,
                            )
                            Text(
                                text = if (remotePushState.fcmBuildConfigured) {
                                    "Deliver generic wake-up alerts through your configured Firebase project."
                                } else {
                                    "Disabled in credential-free builds (no google-services.json bundled). Use Background Live Connection or UnifiedPush, or build with your own POCKETAGENT_FCM_* config."
                                },
                                style = MaterialTheme.typography.bodySmall,
                                color = LocalPocketColors.current.TextDim,
                            )
                        }
                        Switch(
                            checked = remotePushState.fcmEnabled && remotePushState.fcmBuildConfigured,
                            enabled = remotePushState.fcmBuildConfigured,
                            onCheckedChange = { requested -> onToggleFcm(requested) },
                            colors = SwitchDefaults.colors(
                                checkedThumbColor = LocalPocketColors.current.OnAccent,
                                checkedTrackColor = LocalPocketColors.current.Accent,
                            ),
                            modifier = Modifier
                                .testTag("switcher.fcmToggle")
                                .semantics { contentDescription = "Firebase Cloud Messaging" },
                        )
                    }
                    if (remotePushState.unifiedPushEnabled || remotePushState.fcmEnabled || remotePushState.lastError != null) {
                        Text(
                            text = "Remote push: ${remotePushState.statusSummary()}",
                            style = MaterialTheme.typography.labelSmall,
                            color = if (remotePushState.isRegisteredOnActiveServer) {
                                LocalPocketColors.current.Ok
                            } else if (remotePushState.lastError != null) {
                                LocalPocketColors.current.Danger
                            } else {
                                LocalPocketColors.current.TextDim
                            },
                            modifier = Modifier.testTag("switcher.remotePushStatus"),
                        )
                    }
                    if (Build.VERSION.SDK_INT >= 36) {
                        HorizontalDivider(color = LocalPocketColors.current.Border)
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.SpaceBetween,
                        ) {
                            Column(
                                modifier = Modifier
                                    .weight(1f)
                                    .padding(end = 12.dp),
                                verticalArrangement = Arrangement.spacedBy(2.dp),
                            ) {
                                Text(
                                    text = "Live Updates (Android 16+)",
                                    style = MaterialTheme.typography.bodyMedium,
                                    fontWeight = FontWeight.Medium,
                                    color = LocalPocketColors.current.Text,
                                )
                                Text(
                                    text = if (canPostPromotedLiveUpdates) {
                                        "Promoted progress notifications are enabled."
                                    } else {
                                        "Enable promoted Live Updates in Android Settings for lock-screen & status chip progress."
                                    },
                                    style = MaterialTheme.typography.bodySmall,
                                    color = LocalPocketColors.current.TextDim,
                                )
                            }
                            if (!canPostPromotedLiveUpdates) {
                                OutlinedButton(
                                    onClick = onOpenLiveUpdateSettings,
                                    shape = RoundedCornerShape(10.dp),
                                    border = BorderStroke(1.dp, LocalPocketColors.current.BorderStrong),
                                    modifier = Modifier.testTag("switcher.liveUpdateSettingsButton"),
                                ) {
                                    Text("Settings", color = LocalPocketColors.current.Text)
                                }
                            }
                        }
                    }
                    HorizontalDivider(color = LocalPocketColors.current.Border)
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Column(
                            modifier = Modifier
                                .weight(1f)
                                .padding(end = 12.dp),
                            verticalArrangement = Arrangement.spacedBy(2.dp),
                        ) {
                            Text(
                                text = "Floating Approval & Chat Bubbles",
                                style = MaterialTheme.typography.bodyLarge,
                                fontWeight = FontWeight.Medium,
                                color = LocalPocketColors.current.Text,
                            )
                            Text(
                                text = "Off by default. Pop urgent approvals or a pinned Pocket Agent chat into an Android Bubble over other apps. Strictly gated by App Lock, explicit Allow/Deny only (never auto-approves), zero secrets in metadata, and dismisses instantly on logout or server switch.",
                                style = MaterialTheme.typography.bodySmall,
                                color = LocalPocketColors.current.TextDim,
                            )
                        }
                        Switch(
                            checked = floatingBubblesEnabled,
                            enabled = !appLockState.isLocked,
                            onCheckedChange = { requested -> onToggleFloatingBubbles(requested) },
                            colors = SwitchDefaults.colors(
                                checkedThumbColor = LocalPocketColors.current.OnAccent,
                                checkedTrackColor = LocalPocketColors.current.Accent,
                            ),
                            modifier = Modifier
                                .testTag("switcher.floatingBubblesToggle")
                                .semantics { contentDescription = "Floating Approval & Chat Bubbles" },
                        )
                    }
                    if (floatingBubblesEnabled && !appLockState.isLocked) {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            if (activeProfile != null && onOpenFloatingBubbleNow != null) {
                                OutlinedButton(
                                    onClick = {
                                        onOpenFloatingBubbleNow()
                                        onDismiss()
                                    },
                                    shape = RoundedCornerShape(10.dp),
                                    border = BorderStroke(1.dp, LocalPocketColors.current.Accent),
                                    modifier = Modifier
                                        .weight(1f)
                                        .testTag("switcher.openFloatingBubbleButton"),
                                ) {
                                    Text("Open Bubble", color = LocalPocketColors.current.Accent)
                                }
                            }
                            if (!osBubblesAllowed && onOpenBubbleSettings != null) {
                                OutlinedButton(
                                    onClick = onOpenBubbleSettings,
                                    shape = RoundedCornerShape(10.dp),
                                    border = BorderStroke(1.dp, LocalPocketColors.current.BorderStrong),
                                    modifier = Modifier
                                        .weight(1f)
                                        .testTag("switcher.bubbleSettingsButton"),
                                ) {
                                    Text("Bubble Settings", color = LocalPocketColors.current.Text)
                                }
                            }
                        }
                    }
                }
            }

            if (captureQueueCounts.allServersTotal > 0) {
                SectionHeader("Offline Capture Queue")
                Surface(
                    shape = RoundedCornerShape(14.dp),
                    color = LocalPocketColors.current.Elevated,
                    border = BorderStroke(1.dp, LocalPocketColors.current.Border),
                    modifier = Modifier.testTag("switcher.captureQueueCard"),
                ) {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(14.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Text(
                            text = buildString {
                                append("${captureQueueCounts.activePending} pending")
                                if (captureQueueCounts.activeFailed > 0) {
                                    append(" · ${captureQueueCounts.activeFailed} failed")
                                }
                                if (captureQueueCounts.detachedCount > 0) {
                                    append(" · ${captureQueueCounts.detachedCount} detached")
                                }
                            },
                            style = MaterialTheme.typography.bodyMedium,
                            fontWeight = FontWeight.Medium,
                            color = LocalPocketColors.current.Text,
                        )
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            if (captureQueueCounts.activeTotal > 0) {
                                OutlinedButton(
                                    onClick = onRetryCapturesNow,
                                    shape = RoundedCornerShape(10.dp),
                                    border = BorderStroke(1.dp, LocalPocketColors.current.BorderStrong),
                                    modifier = Modifier
                                        .weight(1f)
                                        .testTag("switcher.retryCapturesButton"),
                                ) {
                                    Text("Retry Now", color = LocalPocketColors.current.Text)
                                }
                            }
                            if (captureQueueCounts.detachedCount > 0) {
                                OutlinedButton(
                                    onClick = onDiscardDetachedCaptures,
                                    shape = RoundedCornerShape(10.dp),
                                    border = BorderStroke(1.dp, LocalPocketColors.current.Danger),
                                    modifier = Modifier
                                        .weight(1f)
                                        .testTag("switcher.discardDetachedButton"),
                                ) {
                                    Text("Discard Detached", color = LocalPocketColors.current.Danger)
                                }
                            }
                        }
                    }
                }
            }

            SectionHeader("Voice & Headphones")
            Surface(
                shape = RoundedCornerShape(14.dp),
                color = LocalPocketColors.current.Elevated,
                border = BorderStroke(1.dp, LocalPocketColors.current.Border),
            ) {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(14.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Column(
                            modifier = Modifier
                                .weight(1f)
                                .padding(end = 12.dp),
                            verticalArrangement = Arrangement.spacedBy(2.dp),
                        ) {
                            Text(
                                text = "Announce Status on Headphones",
                                style = MaterialTheme.typography.bodyLarge,
                                fontWeight = FontWeight.Medium,
                                color = LocalPocketColors.current.Text,
                            )
                            Text(
                                text = "Off by default. Speaks strictly generic cues (\"Agent finished\", \"Approval needed\", \"Build failed\", \"Build passed\") with optional host label only on connected wired or Bluetooth headphones when no voice session is active. Never reads prompts, commands, diffs, file paths, or secrets.",
                                style = MaterialTheme.typography.bodySmall,
                                color = LocalPocketColors.current.TextDim,
                            )
                        }
                        Switch(
                            checked = spokenCueState.isEnabled,
                            onCheckedChange = { requested -> onToggleSpokenCues(requested) },
                            enabled = !appLockState.isLocked,
                            colors = SwitchDefaults.colors(
                                checkedThumbColor = LocalPocketColors.current.OnAccent,
                                checkedTrackColor = LocalPocketColors.current.Accent,
                            ),
                            modifier = Modifier
                                .testTag("switcher.spokenCuesToggle")
                                .semantics { contentDescription = "Announce Status on Headphones" },
                        )
                    }

                    if (spokenCueState.isEnabled) {
                        HorizontalDivider(color = LocalPocketColors.current.Border)
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.SpaceBetween,
                        ) {
                            Column(
                                modifier = Modifier
                                    .weight(1f)
                                    .padding(end = 12.dp),
                                verticalArrangement = Arrangement.spacedBy(2.dp),
                            ) {
                                Text(
                                    text = "Allow Cues While App Locked",
                                    style = MaterialTheme.typography.bodyMedium,
                                    fontWeight = FontWeight.Medium,
                                    color = LocalPocketColors.current.Text,
                                )
                                Text(
                                    text = "Off by default. When enabled, generic headphone cues still play while PocketAgent App Lock is engaged.",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = LocalPocketColors.current.TextDim,
                                )
                            }
                            Switch(
                                checked = spokenCueState.allowWhileLocked,
                                onCheckedChange = { requested -> onToggleSpokenCuesWhileLocked(requested) },
                                enabled = !appLockState.isLocked,
                                colors = SwitchDefaults.colors(
                                    checkedThumbColor = LocalPocketColors.current.OnAccent,
                                    checkedTrackColor = LocalPocketColors.current.Accent,
                                ),
                                modifier = Modifier
                                    .testTag("switcher.spokenCuesLockedToggle")
                                    .semantics { contentDescription = "Allow Cues While App Locked" },
                            )
                        }
                        Text(
                            text = if (spokenCueState.hasHeadphoneRoute) {
                                "Headphones connected · Ready to duck & announce"
                            } else {
                                "Waiting for wired or Bluetooth headphones (never speaks over built-in speaker)"
                            },
                            style = MaterialTheme.typography.labelSmall,
                            color = if (spokenCueState.hasHeadphoneRoute) LocalPocketColors.current.Ok else LocalPocketColors.current.TextDim,
                            modifier = Modifier.testTag("switcher.spokenCuesRouteStatus"),
                        )
                    }
                }
            }

            SectionHeader("Display")
            Surface(
                shape = RoundedCornerShape(14.dp),
                color = LocalPocketColors.current.Elevated,
                border = BorderStroke(1.dp, LocalPocketColors.current.Border),
            ) {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(14.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Column(
                            modifier = Modifier
                                .weight(1f)
                                .padding(end = 12.dp),
                            verticalArrangement = Arrangement.spacedBy(2.dp),
                        ) {
                            Text(
                                text = "Native Fast-Path Home & Chat",
                                style = MaterialTheme.typography.bodyLarge,
                                fontWeight = FontWeight.Medium,
                                color = LocalPocketColors.current.Text,
                            )
                            Text(
                                text = "On by default on Android tablets; opt-in on phones and foldables. Launch straight into a 120 Hz native Compose workspace and streaming Chat while silently pre-warming WebView off-screen for 1-tap handoff to Full Web View, terminals, and Notes/Ink. Strictly memory-only (only this toggle is saved) and wiped immediately on App Lock or logout.",
                                style = MaterialTheme.typography.bodySmall,
                                color = LocalPocketColors.current.TextDim,
                            )
                        }
                        Switch(
                            checked = fastPathEnabled,
                            onCheckedChange = { requested -> onToggleFastPath(requested) },
                            enabled = !appLockState.isLocked,
                            colors = SwitchDefaults.colors(
                                checkedThumbColor = LocalPocketColors.current.OnAccent,
                                checkedTrackColor = LocalPocketColors.current.Accent,
                            ),
                            modifier = Modifier
                                .testTag("switcher.fastPathToggle")
                                .semantics {
                                    contentDescription =
                                        "Native Fast-Path Home & Chat (${if (fastPathEnabled) "On" else "Off"})"
                                    stateDescription = if (fastPathEnabled) "On" else "Off"
                                },
                        )
                    }
                    HorizontalDivider(color = LocalPocketColors.current.Border)
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Column(
                            modifier = Modifier
                                .weight(1f)
                                .padding(end = 12.dp),
                            verticalArrangement = Arrangement.spacedBy(2.dp),
                        ) {
                            Text(
                                text = "Native PTY Terminal",
                                style = MaterialTheme.typography.bodyLarge,
                                fontWeight = FontWeight.Medium,
                                color = LocalPocketColors.current.Text,
                            )
                            Text(
                                text = "Uses the 120 Hz native Compose/Canvas PTY renderer with native touch selection, pinch-to-zoom, macro/trackpad bar, and foldable tabletop deck inside Native Fast-Path (1-tap Web xterm.js fallback always available). Defaults ON when Fast-Path is enabled; strictly memory-only and wiped on dismiss, App Lock, logout, or server switch.",
                                style = MaterialTheme.typography.bodySmall,
                                color = LocalPocketColors.current.TextDim,
                            )
                        }
                        Switch(
                            checked = nativeTerminalEnabled,
                            onCheckedChange = { requested -> onToggleNativeTerminal(requested) },
                            enabled = !appLockState.isLocked,
                            colors = SwitchDefaults.colors(
                                checkedThumbColor = LocalPocketColors.current.OnAccent,
                                checkedTrackColor = LocalPocketColors.current.Accent,
                            ),
                            modifier = Modifier
                                .testTag("switcher.nativeTerminalToggle")
                                .semantics {
                                    contentDescription =
                                        "Native PTY Terminal (${if (nativeTerminalEnabled) "On" else "Off"})"
                                    stateDescription = if (nativeTerminalEnabled) "On" else "Off"
                                },
                        )
                    }
                    HorizontalDivider(color = LocalPocketColors.current.Border)
                    val wordCompletionPrefs = remember(context) {
                        SharedPreferencesWordCompletionPreferenceStore(context)
                    }
                    var wordCompletionEnabled by remember(wordCompletionPrefs) {
                        mutableStateOf(wordCompletionPrefs.loadEnabled())
                    }
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Column(
                            modifier = Modifier
                                .weight(1f)
                                .padding(end = 12.dp),
                            verticalArrangement = Arrangement.spacedBy(2.dp),
                        ) {
                            Text(
                                text = "English Word Completion",
                                style = MaterialTheme.typography.bodyLarge,
                                fontWeight = FontWeight.Medium,
                                color = LocalPocketColors.current.Text,
                            )
                            Text(
                                text = "Finishes plain English words locally from the bundled dictionary when no prompt history, project vocabulary, or n-gram match applies.",
                                style = MaterialTheme.typography.bodySmall,
                                color = LocalPocketColors.current.TextDim,
                            )
                        }
                        Switch(
                            checked = wordCompletionEnabled,
                            onCheckedChange = { requested ->
                                wordCompletionEnabled = requested
                                wordCompletionPrefs.saveEnabled(requested)
                            },
                            enabled = !appLockState.isLocked,
                            colors = SwitchDefaults.colors(
                                checkedThumbColor = LocalPocketColors.current.OnAccent,
                                checkedTrackColor = LocalPocketColors.current.Accent,
                            ),
                            modifier = Modifier
                                .testTag("switcher.wordCompletionToggle")
                                .semantics {
                                    contentDescription =
                                        "English Word Completion (${if (wordCompletionEnabled) "On" else "Off"})"
                                    stateDescription = if (wordCompletionEnabled) "On" else "Off"
                                },
                        )
                    }
                    HorizontalDivider(color = LocalPocketColors.current.Border)
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Column(
                            modifier = Modifier
                                .weight(1f)
                                .padding(end = 12.dp),
                            verticalArrangement = Arrangement.spacedBy(2.dp),
                        ) {
                            Text(
                                text = "Keep Screen Awake",
                                style = MaterialTheme.typography.bodyLarge,
                                fontWeight = FontWeight.Medium,
                                color = LocalPocketColors.current.Text,
                            )
                            Text(
                                text = "Prevents screen timeout while monitoring a live session. Releases automatically when locked, backgrounded, or offline.",
                                style = MaterialTheme.typography.bodySmall,
                                color = LocalPocketColors.current.TextDim,
                            )
                        }
                        Switch(
                            checked = keepAwakeState.isUserToggleEnabled,
                            onCheckedChange = { requested -> onToggleKeepAwake(requested) },
                            enabled = !appLockState.isLocked && keepAwakeState.canEnable,
                            colors = SwitchDefaults.colors(
                                checkedThumbColor = LocalPocketColors.current.OnAccent,
                                checkedTrackColor = LocalPocketColors.current.Accent,
                            ),
                            modifier = Modifier
                                .testTag("switcher.keepAwakeToggle")
                                .semantics { contentDescription = "Keep Screen Awake" },
                        )
                    }
                    if (!keepAwakeState.isUserToggleEnabled &&
                        keepAwakeState.shouldKeepScreenOn &&
                        keepAwakeState.activeLeaseCount > 0
                    ) {
                        Text(
                            text = "Kept awake by active live session (${keepAwakeState.activeLeaseCount})",
                            style = MaterialTheme.typography.labelSmall,
                            color = LocalPocketColors.current.Ok,
                            modifier = Modifier.testTag("switcher.keepAwakeLeaseNote"),
                        )
                    }
                }
            }

            if (onDeviceSummaryState.shouldShowSettingsToggle) {
                SectionHeader("On-Device AI Summaries")
                Surface(
                    shape = RoundedCornerShape(14.dp),
                    color = LocalPocketColors.current.Elevated,
                    border = BorderStroke(1.dp, LocalPocketColors.current.Border),
                ) {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(14.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.SpaceBetween,
                        ) {
                            Column(
                                modifier = Modifier
                                    .weight(1f)
                                    .padding(end = 12.dp),
                                verticalArrangement = Arrangement.spacedBy(2.dp),
                            ) {
                                Text(
                                    text = "On-Device Summaries",
                                    style = MaterialTheme.typography.bodyLarge,
                                    fontWeight = FontWeight.Medium,
                                    color = LocalPocketColors.current.Text,
                                )
                                Text(
                                    text = "Off by default. Adds 1-tap strictly on-device (Android AICore / ML Kit GenAI, zero cloud fallback) summarization for long terminal logs, multi-file Git diffs, and offline voice notes. Strictly memory-only, denied while App Locked, and never auto-sends or executes actions.",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = LocalPocketColors.current.TextDim,
                                )
                            }
                            Switch(
                                checked = onDeviceSummaryState.isEnabled,
                                onCheckedChange = { requested -> onToggleOnDeviceSummaries(requested) },
                                enabled = !appLockState.isLocked &&
                                    onDeviceSummaryState.availability == OnDeviceSummaryAvailability.Available,
                                colors = SwitchDefaults.colors(
                                    checkedThumbColor = LocalPocketColors.current.OnAccent,
                                    checkedTrackColor = LocalPocketColors.current.Accent,
                                ),
                                modifier = Modifier
                                    .testTag("switcher.onDeviceSummaryToggle")
                                    .semantics { contentDescription = "On-Device Summaries" },
                            )
                        }
                        val availabilityNote = when (val avail = onDeviceSummaryState.availability) {
                            OnDeviceSummaryAvailability.Available ->
                                "Ready on device · Zero cloud fallback"
                            OnDeviceSummaryAvailability.Downloadable ->
                                "On-device GenAI model is not downloaded on this device yet."
                            OnDeviceSummaryAvailability.Downloading ->
                                "On-device GenAI model is downloading via Android AICore."
                            is OnDeviceSummaryAvailability.ModelUnavailable -> avail.reason
                            OnDeviceSummaryAvailability.UnsupportedDevice,
                            OnDeviceSummaryAvailability.FrameworkUnavailable,
                            -> null
                        }
                        if (!availabilityNote.isNullOrBlank()) {
                            Text(
                                text = availabilityNote,
                                style = MaterialTheme.typography.labelSmall,
                                color = if (onDeviceSummaryState.availability == OnDeviceSummaryAvailability.Available) {
                                    LocalPocketColors.current.Ok
                                } else {
                                    LocalPocketColors.current.Warn
                                },
                                modifier = Modifier.testTag("switcher.onDeviceSummaryStatus"),
                            )
                        }
                    }
                }
            }

            SectionHeader("Local Title Search")
            Surface(
                shape = RoundedCornerShape(14.dp),
                color = LocalPocketColors.current.Elevated,
                border = BorderStroke(1.dp, LocalPocketColors.current.Border),
            ) {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(14.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Column(
                            modifier = Modifier
                                .weight(1f)
                                .padding(end = 12.dp),
                            verticalArrangement = Arrangement.spacedBy(2.dp),
                        ) {
                            Text(
                                text = "Index Titles for Quick Search",
                                style = MaterialTheme.typography.bodyLarge,
                                fontWeight = FontWeight.Medium,
                                color = LocalPocketColors.current.Text,
                            )
                            Text(
                                text = "Off by default. Stores only saved server names, recent note titles, and project/workspace names in an app-private, local-only Android AppSearch index (zero cloud sync, not exposed to system-wide search; never bodies, transcripts, prompts, terminal output, or secrets) to power in-app Quick Search (Ctrl+K). Wipes immediately on logout, server deletion, or toggle off.",
                                style = MaterialTheme.typography.bodySmall,
                                color = LocalPocketColors.current.TextDim,
                            )
                        }
                        Switch(
                            checked = appSearchEnabled,
                            onCheckedChange = { requested -> onToggleAppSearch(requested) },
                            enabled = !appLockState.isLocked,
                            colors = SwitchDefaults.colors(
                                checkedThumbColor = LocalPocketColors.current.OnAccent,
                                checkedTrackColor = LocalPocketColors.current.Accent,
                            ),
                            modifier = Modifier
                                .testTag("switcher.appSearchToggle")
                                .semantics { contentDescription = "Index Titles for Quick Search" },
                        )
                    }

                    if (appSearchEnabled && !appLockState.isLocked && onOpenCommandPalette != null) {
                        OutlinedButton(
                            onClick = {
                                onDismiss()
                                onOpenCommandPalette()
                            },
                            shape = RoundedCornerShape(10.dp),
                            modifier = Modifier
                                .fillMaxWidth()
                                .testTag("switcher.searchIndexedTitlesButton"),
                        ) {
                            Icon(
                                imageVector = Icons.Rounded.Search,
                                contentDescription = null,
                                modifier = Modifier.size(16.dp),
                            )
                            Spacer(modifier = Modifier.width(6.dp))
                            Text("Search Indexed Titles")
                        }
                    }
                }
            }

            SectionHeader("Offline Notes")
            Surface(
                shape = RoundedCornerShape(14.dp),
                color = LocalPocketColors.current.Elevated,
                border = BorderStroke(1.dp, LocalPocketColors.current.Border),
            ) {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(14.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Column(
                            modifier = Modifier
                                .weight(1f)
                                .padding(end = 12.dp),
                            verticalArrangement = Arrangement.spacedBy(2.dp),
                        ) {
                            Text(
                                text = "Cache Recent Notes Offline",
                                style = MaterialTheme.typography.bodyLarge,
                                fontWeight = FontWeight.Medium,
                                color = LocalPocketColors.current.Text,
                            )
                            Text(
                                text = "Off by default. Stores up to 50 recent Markdown notes (10 MiB LRU per server) and Knowledge Studio metadata encrypted with Android Keystore + Tink AEAD in backup-excluded private storage — never terminal logs, transcripts, or secrets. Wipes immediately on logout, server deletion, or toggle off.",
                                style = MaterialTheme.typography.bodySmall,
                                color = LocalPocketColors.current.TextDim,
                            )
                        }
                        Switch(
                            checked = offlineNotesState.isEnabled,
                            onCheckedChange = { requested -> onToggleOfflineNotes(requested) },
                            enabled = !appLockState.isLocked,
                            colors = SwitchDefaults.colors(
                                checkedThumbColor = LocalPocketColors.current.OnAccent,
                                checkedTrackColor = LocalPocketColors.current.Accent,
                            ),
                            modifier = Modifier
                                .testTag("switcher.offlineNotesToggle")
                                .semantics { contentDescription = "Cache Recent Notes Offline" },
                        )
                    }

                    if (offlineNotesState.isEnabled && !appLockState.isLocked) {
                        val stats = offlineNotesState.stats
                        val kb = (stats.totalBytes + 1023) / 1024
                        Text(
                            text = "${stats.noteCount} cached note${if (stats.noteCount == 1) "" else "s"} · ${stats.lessonCount} study lesson${if (stats.lessonCount == 1) "" else "s"} · $kb KB" +
                                if (offlineNotesState.pendingMasteryCount > 0) " · ${offlineNotesState.pendingMasteryCount} study sync pending" else "",
                            style = MaterialTheme.typography.labelSmall,
                            color = LocalPocketColors.current.TextDim,
                            modifier = Modifier.testTag("switcher.offlineNotesStats"),
                        )
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            if (onOpenOfflineReader != null) {
                                OutlinedButton(
                                    onClick = {
                                        onDismiss()
                                        onOpenOfflineReader()
                                    },
                                    shape = RoundedCornerShape(10.dp),
                                    border = BorderStroke(1.dp, LocalPocketColors.current.Accent.copy(alpha = 0.55f)),
                                    modifier = Modifier
                                        .weight(1f)
                                        .testTag("switcher.openOfflineReaderButton"),
                                ) {
                                    Icon(
                                        imageVector = Icons.Rounded.Book,
                                        contentDescription = null,
                                        tint = LocalPocketColors.current.Accent,
                                        modifier = Modifier.size(16.dp),
                                    )
                                    Spacer(modifier = Modifier.width(6.dp))
                                    Text("Open Reader", color = LocalPocketColors.current.Accent, maxLines = 1)
                                }
                            }
                            if (stats.noteCount > 0) {
                                OutlinedButton(
                                    onClick = onClearOfflineNotes,
                                    shape = RoundedCornerShape(10.dp),
                                    border = BorderStroke(1.dp, LocalPocketColors.current.BorderStrong),
                                    modifier = Modifier.testTag("switcher.clearOfflineNotesButton"),
                                ) {
                                    Text("Clear", color = LocalPocketColors.current.Text)
                                }
                            }
                        }
                    }

                    if (offlineNotesState.detachedStudyUpdates.isNotEmpty() && !appLockState.isLocked) {
                        HorizontalDivider(color = LocalPocketColors.current.Border)
                        Text(
                            text = "${offlineNotesState.detachedStudyUpdates.size} unsent study edit(s) belong to a removed or URL-changed server and will not sync automatically.",
                            style = MaterialTheme.typography.bodySmall,
                            color = LocalPocketColors.current.Warn,
                        )
                        OutlinedButton(
                            onClick = { confirmingDiscardDetachedStudy = true },
                            shape = RoundedCornerShape(10.dp),
                            border = BorderStroke(1.dp, LocalPocketColors.current.Danger),
                            modifier = Modifier
                                .fillMaxWidth()
                                .testTag("switcher.discardDetachedStudyButton"),
                        ) {
                            Text("Discard Detached Study Edits", color = LocalPocketColors.current.Danger)
                        }
                    }
                }
            }

            if (confirmingDiscardDetachedStudy) {
                AlertDialog(
                    onDismissRequest = { confirmingDiscardDetachedStudy = false },
                    title = { Text("Discard Detached Study Edits?") },
                    text = {
                        Text(
                            "Permanently remove ${offlineNotesState.detachedStudyUpdates.size} unsent offline mastery update(s) from removed or URL-changed servers?",
                        )
                    },
                    confirmButton = {
                        TextButton(
                            onClick = {
                                confirmingDiscardDetachedStudy = false
                                onDiscardDetachedStudyUpdates()
                            },
                        ) {
                            Text("Discard", color = LocalPocketColors.current.Danger)
                        }
                    },
                    dismissButton = {
                        TextButton(onClick = { confirmingDiscardDetachedStudy = false }) {
                            Text("Cancel")
                        }
                    },
                )
            }

            SectionHeader("External Automation")
            Surface(
                shape = RoundedCornerShape(14.dp),
                color = LocalPocketColors.current.Elevated,
                border = BorderStroke(1.dp, LocalPocketColors.current.Border),
            ) {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(14.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Column(
                            modifier = Modifier
                                .weight(1f)
                                .padding(end = 12.dp),
                            verticalArrangement = Arrangement.spacedBy(2.dp),
                        ) {
                            Text(
                                text = "Tasker & Intent Automation",
                                style = MaterialTheme.typography.bodyLarge,
                                fontWeight = FontWeight.Medium,
                                color = LocalPocketColors.current.Text,
                            )
                            Text(
                                text = "Off by default. Requires this install's secret automation_key extra to run headless Capture, Status Check, or Ask Pocket Agent. Never runs shell commands or auto-approves tool calls. Wipes automatically on disable, logout, or server removal.",
                                style = MaterialTheme.typography.bodySmall,
                                color = LocalPocketColors.current.TextDim,
                            )
                        }
                        Switch(
                            checked = externalAutomationState.isEnabled,
                            onCheckedChange = { requested ->
                                copiedAutomationKey = false
                                onToggleExternalAutomation(requested)
                            },
                            enabled = !appLockState.isLocked,
                            colors = SwitchDefaults.colors(
                                checkedThumbColor = LocalPocketColors.current.OnAccent,
                                checkedTrackColor = LocalPocketColors.current.Accent,
                            ),
                            modifier = Modifier
                                .testTag("switcher.externalAutomationToggle")
                                .semantics { contentDescription = "Tasker & Intent Automation" },
                        )
                    }

                    if (externalAutomationState.isEnabled && !appLockState.isLocked) {
                        externalAutomationState.maskedSecretPreview?.let { preview ->
                            Text(
                                text = "Key: $preview",
                                style = MaterialTheme.typography.bodySmall,
                                fontFamily = FontFamily.Monospace,
                                color = LocalPocketColors.current.TextDim,
                                modifier = Modifier.testTag("switcher.externalAutomationKeyPreview"),
                            )
                        }
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            OutlinedButton(
                                onClick = {
                                    val secret = onCopyExternalAutomationKey()
                                    if (!secret.isNullOrBlank()) {
                                        val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
                                        val clip = ClipData.newPlainText("PocketAgent Automation Key", secret).apply {
                                            description.extras = PersistableBundle().apply {
                                                putBoolean(
                                                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                                                        ClipDescription.EXTRA_IS_SENSITIVE
                                                    } else {
                                                        "android.content.extra.IS_SENSITIVE"
                                                    },
                                                    true,
                                                )
                                            }
                                        }
                                        cm?.setPrimaryClip(clip)
                                        copiedAutomationKey = true
                                    }
                                },
                                shape = RoundedCornerShape(10.dp),
                                border = BorderStroke(1.dp, LocalPocketColors.current.Accent.copy(alpha = 0.55f)),
                                modifier = Modifier
                                    .weight(1f)
                                    .testTag("switcher.copyAutomationKeyButton"),
                            ) {
                                Icon(
                                    imageVector = if (copiedAutomationKey) Icons.Rounded.Check else Icons.Rounded.ContentCopy,
                                    contentDescription = null,
                                    tint = if (copiedAutomationKey) LocalPocketColors.current.Ok else LocalPocketColors.current.Accent,
                                    modifier = Modifier.size(16.dp),
                                )
                                Spacer(modifier = Modifier.width(6.dp))
                                Text(
                                    text = if (copiedAutomationKey) "Key Copied" else "Copy Key",
                                    color = if (copiedAutomationKey) LocalPocketColors.current.Ok else LocalPocketColors.current.Accent,
                                    maxLines = 1,
                                )
                            }
                            OutlinedButton(
                                onClick = {
                                    copiedAutomationKey = false
                                    onRotateExternalAutomationKey()
                                },
                                shape = RoundedCornerShape(10.dp),
                                border = BorderStroke(1.dp, LocalPocketColors.current.BorderStrong),
                                modifier = Modifier.testTag("switcher.rotateAutomationKeyButton"),
                            ) {
                                Text("Rotate", color = LocalPocketColors.current.Text)
                            }
                        }
                    }
                }
            }

            SectionHeader("Backup & Sync")
            Surface(
                shape = RoundedCornerShape(14.dp),
                color = LocalPocketColors.current.Elevated,
                border = BorderStroke(1.dp, LocalPocketColors.current.Border),
            ) {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(14.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Column(
                            modifier = Modifier
                                .weight(1f)
                                .padding(end = 12.dp),
                            verticalArrangement = Arrangement.spacedBy(2.dp),
                        ) {
                            Text(
                                text = "Sync / Backup Server List & Macros",
                                style = MaterialTheme.typography.bodyLarge,
                                fontWeight = FontWeight.Medium,
                                color = LocalPocketColors.current.Text,
                            )
                            Text(
                                text = "Off by default. Exports or syncs ONLY normalized server URLs, labels, and non-secret terminal command macros — never cookies, auth tokens, .p12 client certificates, notes, or transcripts. Paused while App Lock is active.",
                                style = MaterialTheme.typography.bodySmall,
                                color = LocalPocketColors.current.TextDim,
                            )
                        }
                        Switch(
                            checked = profileBackupState.isEnabled,
                            onCheckedChange = { requested -> onToggleProfileBackupSync(requested) },
                            enabled = AppLockPolicy.allowsProfileBackupAndSync(isLocked = appLockState.isLocked) &&
                                !profileBackupState.isBusy,
                            colors = SwitchDefaults.colors(
                                checkedThumbColor = LocalPocketColors.current.OnAccent,
                                checkedTrackColor = LocalPocketColors.current.Accent,
                            ),
                            modifier = Modifier
                                .testTag("switcher.profileSyncToggle")
                                .semantics { contentDescription = "Sync / Backup Server List & Macros" },
                        )
                    }

                    if (profileBackupState.isEnabled && !appLockState.isLocked) {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            OutlinedButton(
                                onClick = onExportEncryptedBackup,
                                enabled = !profileBackupState.isBusy,
                                shape = RoundedCornerShape(10.dp),
                                border = BorderStroke(1.dp, LocalPocketColors.current.Accent.copy(alpha = 0.55f)),
                                modifier = Modifier
                                    .weight(1f)
                                    .testTag("switcher.exportBackupButton"),
                            ) {
                                Icon(
                                    imageVector = Icons.Rounded.Upload,
                                    contentDescription = null,
                                    tint = LocalPocketColors.current.Accent,
                                    modifier = Modifier.size(16.dp),
                                )
                                Spacer(modifier = Modifier.width(6.dp))
                                Text("Export", color = LocalPocketColors.current.Accent, maxLines = 1)
                            }
                            OutlinedButton(
                                onClick = onImportEncryptedBackup,
                                enabled = !profileBackupState.isBusy,
                                shape = RoundedCornerShape(10.dp),
                                border = BorderStroke(1.dp, LocalPocketColors.current.BorderStrong),
                                modifier = Modifier
                                    .weight(1f)
                                    .testTag("switcher.importBackupButton"),
                            ) {
                                Icon(
                                    imageVector = Icons.Rounded.Download,
                                    contentDescription = null,
                                    tint = LocalPocketColors.current.Text,
                                    modifier = Modifier.size(16.dp),
                                )
                                Spacer(modifier = Modifier.width(6.dp))
                                Text("Import", color = LocalPocketColors.current.Text, maxLines = 1)
                            }
                        }

                        if (profileBackupState.blockStoreAvailable) {
                            OutlinedButton(
                                onClick = onSyncProfilesNow,
                                enabled = !profileBackupState.isBusy,
                                shape = RoundedCornerShape(10.dp),
                                border = BorderStroke(1.dp, LocalPocketColors.current.BorderStrong),
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .testTag("switcher.syncNowButton"),
                            ) {
                                if (profileBackupState.isBusy) {
                                    CircularProgressIndicator(
                                        modifier = Modifier.size(15.dp),
                                        strokeWidth = 2.dp,
                                        color = LocalPocketColors.current.Accent,
                                    )
                                } else {
                                    Icon(
                                        imageVector = Icons.Rounded.CloudSync,
                                        contentDescription = null,
                                        tint = LocalPocketColors.current.Text,
                                        modifier = Modifier.size(16.dp),
                                    )
                                }
                                Spacer(modifier = Modifier.width(6.dp))
                                Text(
                                    text = if (profileBackupState.blockStoreE2eeAvailable) {
                                        "Sync via Block Store (E2EE)"
                                    } else {
                                        "Sync via Block Store (Local Device)"
                                    },
                                    color = LocalPocketColors.current.Text,
                                    maxLines = 1,
                                )
                            }
                        } else {
                            Text(
                                text = "Encrypted file Export / Import works offline on all devices. Android Block Store cloud sync is unavailable on this device.",
                                style = MaterialTheme.typography.labelSmall,
                                color = LocalPocketColors.current.TextDim,
                            )
                        }

                        profileBackupState.lastStatusMessage?.let { status ->
                            Text(
                                text = status,
                                style = MaterialTheme.typography.labelSmall,
                                color = LocalPocketColors.current.Ok,
                                modifier = Modifier.testTag("switcher.profileSyncStatus"),
                            )
                        }
                        profileBackupState.lastWarningMessage?.let { warn ->
                            Text(
                                text = warn,
                                style = MaterialTheme.typography.labelSmall,
                                color = LocalPocketColors.current.Warn,
                                modifier = Modifier.testTag("switcher.profileSyncWarning"),
                            )
                        }
                        profileBackupState.lastErrorMessage?.let { err ->
                            Text(
                                text = err,
                                style = MaterialTheme.typography.labelSmall,
                                color = LocalPocketColors.current.Danger,
                                modifier = Modifier.testTag("switcher.profileSyncError"),
                            )
                        }
                    }
                }
            }

            SectionHeader("Security")
            Surface(
                shape = RoundedCornerShape(14.dp),
                color = LocalPocketColors.current.Elevated,
                border = BorderStroke(1.dp, LocalPocketColors.current.Border),
            ) {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(14.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Column(
                            modifier = Modifier
                                .weight(1f)
                                .padding(end = 12.dp),
                            verticalArrangement = Arrangement.spacedBy(2.dp),
                        ) {
                            Text(
                                text = "App Lock",
                                style = MaterialTheme.typography.bodyLarge,
                                fontWeight = FontWeight.Medium,
                                color = LocalPocketColors.current.Text,
                            )
                            Text(
                                text = "Require ${appLockState.authDisplayName} when opening PocketAgent and hide Recents previews when locked.",
                                style = MaterialTheme.typography.bodySmall,
                                color = LocalPocketColors.current.TextDim,
                            )
                        }
                        Switch(
                            checked = appLockState.isEnabled,
                            onCheckedChange = { requested -> onToggleAppLock(requested) },
                            enabled = !appLockState.isAuthenticating,
                            colors = SwitchDefaults.colors(
                                checkedThumbColor = LocalPocketColors.current.OnAccent,
                                checkedTrackColor = LocalPocketColors.current.Accent,
                            ),
                            modifier = Modifier
                                .testTag("switcher.appLockToggle")
                                .semantics { contentDescription = "App Lock" },
                        )
                    }

                    if (!appLockState.lastErrorMessage.isNullOrBlank()) {
                        Text(
                            text = appLockState.lastErrorMessage,
                            style = MaterialTheme.typography.bodySmall,
                            color = LocalPocketColors.current.Danger,
                            modifier = Modifier.testTag("switcher.appLockError"),
                        )
                    }

                    if (appLockState.isEnabled) {
                        OutlinedButton(
                            onClick = {
                                onDismiss()
                                onLockNow()
                            },
                            shape = RoundedCornerShape(10.dp),
                            border = BorderStroke(1.dp, LocalPocketColors.current.BorderStrong),
                            modifier = Modifier
                                .fillMaxWidth()
                                .height(42.dp)
                                .testTag("switcher.lockNowButton"),
                        ) {
                            Icon(
                                imageVector = Icons.Rounded.Lock,
                                contentDescription = null,
                                tint = LocalPocketColors.current.Text,
                                modifier = Modifier.size(16.dp),
                            )
                            Spacer(modifier = Modifier.width(6.dp))
                            Text(
                                text = "Lock Now",
                                color = LocalPocketColors.current.Text,
                                fontWeight = FontWeight.Medium,
                            )
                        }
                    }
                }
            }

            val displayVersion = AppBuildVersionFormatter.formatDisplayVersion(
                shortVersion = BuildConfig.VERSION_NAME,
                gitSha = BuildConfig.GIT_SHA,
                buildTime = BuildConfig.BUILD_TIME,
            )
            Text(
                text = "PocketAgent Android v$displayVersion",
                style = MaterialTheme.typography.labelSmall,
                color = LocalPocketColors.current.TextDim,
                textAlign = TextAlign.Center,
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(top = 4.dp, bottom = 8.dp)
                    .testTag("switcher.appVersionFooter"),
            )
        }
    }
}

@Composable
private fun SectionHeader(title: String) {
    Text(
        text = title.uppercase(),
        style = MaterialTheme.typography.labelMedium,
        fontWeight = FontWeight.SemiBold,
        color = LocalPocketColors.current.TextDim,
    )
}

@Composable
private fun SwitcherActionRow(
    icon: androidx.compose.ui.graphics.vector.ImageVector,
    label: String,
    tint: androidx.compose.ui.graphics.Color = LocalPocketColors.current.Text,
    enabled: Boolean = true,
    trailingBusy: Boolean = false,
    testTag: String,
    onClick: () -> Unit,
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .pocketHoverAndFocusRing(
                shape = RoundedCornerShape(10.dp),
                enabled = enabled,
            )
            .clickable(enabled = enabled, onClick = onClick)
            .padding(horizontal = 14.dp, vertical = 14.dp)
            .testTag(testTag),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Icon(
            imageVector = icon,
            contentDescription = null,
            tint = if (enabled) tint else LocalPocketColors.current.TextDim,
            modifier = Modifier.size(20.dp),
        )
        Text(
            text = label,
            style = MaterialTheme.typography.bodyLarge,
            fontWeight = FontWeight.Medium,
            color = if (enabled) tint else LocalPocketColors.current.TextDim,
            modifier = Modifier.weight(1f),
        )
        if (trailingBusy) {
            CircularProgressIndicator(
                modifier = Modifier.size(16.dp),
                strokeWidth = 2.dp,
                color = LocalPocketColors.current.Accent,
            )
        }
    }
}
