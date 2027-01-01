package com.shifamily.pocketagent.ui.tablet

import android.content.ClipData
import android.content.ClipboardManager
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Check
import androidx.compose.material.icons.rounded.CheckCircle
import androidx.compose.material.icons.rounded.ChevronRight
import androidx.compose.material.icons.rounded.Computer
import androidx.compose.material.icons.rounded.ContentCopy
import androidx.compose.material.icons.rounded.Description
import androidx.compose.material.icons.rounded.Difference
import androidx.compose.material.icons.rounded.FolderOff
import androidx.compose.material.icons.rounded.Hub
import androidx.compose.material.icons.rounded.Info
import androidx.compose.material.icons.rounded.Language
import androidx.compose.material.icons.rounded.Lock
import androidx.compose.material.icons.rounded.Schedule
import androidx.compose.material.icons.rounded.Search
import androidx.compose.material.icons.rounded.Shield
import androidx.compose.material.icons.rounded.UnfoldMore
import androidx.compose.material.icons.rounded.Warning
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.shifamily.pocketagent.core.FastPathTargetSelection
import com.shifamily.pocketagent.core.NativeAgentModeInfo
import com.shifamily.pocketagent.core.NativeChatBackgroundTaskItem
import com.shifamily.pocketagent.core.NativeChatHeaderFormatter
import com.shifamily.pocketagent.core.NativeChatSharedBrowserScope
import com.shifamily.pocketagent.core.NativeDisclosureBuilder
import com.shifamily.pocketagent.core.NativeDisclosureIcon
import com.shifamily.pocketagent.core.NativeDisclosureItem
import com.shifamily.pocketagent.core.NativeDisclosureVariant
import com.shifamily.pocketagent.core.NativeHapticStyle
import com.shifamily.pocketagent.core.NativeRateLimitInfo
import com.shifamily.pocketagent.core.NativeToastKind
import com.shifamily.pocketagent.core.NativeToastPayload
import com.shifamily.pocketagent.core.TabletWideLayoutPolicy
import com.shifamily.pocketagent.core.WorkspaceInspectorChangedFile
import com.shifamily.pocketagent.core.WorkspaceInspectorDetailRow
import com.shifamily.pocketagent.core.WorkspaceInspectorInfoKind
import com.shifamily.pocketagent.core.WorkspaceInspectorInfoSnapshot
import com.shifamily.pocketagent.core.WorkspaceInspectorMeterRow
import com.shifamily.pocketagent.core.WorkspaceInspectorMeterTone
import com.shifamily.pocketagent.core.WorkspaceInspectorValueTone
import com.shifamily.pocketagent.ui.chrome.DesktopTooltipBox
import com.shifamily.pocketagent.ui.chrome.pocketSecondaryClick
import com.shifamily.pocketagent.ui.theme.LocalPocketColors
import com.shifamily.pocketagent.ui.theme.pocketHoverAndFocusRing
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.distinctUntilChanged

/** Immutable callback bundle for [TabletWorkspaceInspectorInfoView] (keeps Compose bytecode lean). */
@Immutable
data class TabletWorkspaceInspectorInfoCallbacks(
    val onPickAgentMode: ((String) -> Unit)? = null,
    val onScheduleContinueAfterLimit: (() -> Unit)? = null,
    val onInterruptBackgroundTasks: (() -> Unit)? = null,
    val onCancelWakeTimer: (() -> Unit)? = null,
    val onSelectTarget: ((FastPathTargetSelection) -> Unit)? = null,
    val onOpenParentChat: ((String) -> Unit)? = null,
    val onOpenFileInDiff: (String) -> Unit,
    val onOpenFileInCodeReader: (String) -> Unit,
    val onOpenArtifactsTab: () -> Unit,
    val onOpenDocWorkspace: ((String, String) -> Unit)? = null,
    val onAttachDocWorkspace: ((String?) -> Unit)? = null,
    val onOpenVoiceMode: (() -> Unit)? = null,
    val onOpenSharedBrowser: ((NativeChatSharedBrowserScope) -> Unit)? = null,
    val onToast: (NativeToastPayload) -> Unit,
    val onHaptic: (NativeHapticStyle) -> Unit = {},
)

/**
 * Quiet Material 3 Workspace Inspector **Info** tab for the wide Android tablet shell (`PA-453`,
 * mirroring iOS `IPadWorkspaceInspectorInfoView`):
 *
 * - Plain label-and-value rows under small section headings (`Session`, `Notices`, `Usage`,
 *   `Document Workspace`, `Artifacts`, `Gemini Live`, `Background Tasks`, `Changed Files`).
 * - Standing notices stay visible on every visit (never hidden or auto-dismissed).
 * - Thin horizontal meters: neutral below 80%, orange (`colors.Warn`) at or above 80%.
 * - All interactive targets `>= 48 dp`, zero hover-only controls, strictly memory-only.
 * - Preserves vertical scroll position in RAM across portrait <-> landscape rotations via
 *   [initialScrollPx] and [onScrollPxChanged].
 */
@Composable
fun TabletWorkspaceInspectorInfoView(
    snapshot: WorkspaceInspectorInfoSnapshot,
    isLoading: Boolean,
    isLocked: Boolean,
    availableModes: List<NativeAgentModeInfo> = emptyList(),
    currentModeId: String? = null,
    currentModeLabel: String? = null,
    canChangeMode: Boolean = false,
    skipPermissionsEnabled: Boolean = false,
    isSchedulingRateLimitContinue: Boolean = false,
    rateLimitScheduledSuccess: Boolean = false,
    isCancellingWakeTimer: Boolean = false,
    isUpdatingDocWorkspace: Boolean = false,
    initialScrollPx: Int = 0,
    onScrollPxChanged: ((Int) -> Unit)? = null,
    callbacks: TabletWorkspaceInspectorInfoCallbacks,
    modifier: Modifier = Modifier,
) {
    val colors = LocalPocketColors.current
    val context = LocalContext.current

    fun copyToClipboard(label: String, text: String) {
        if (isLocked) return
        val cm = context.getSystemService(ClipboardManager::class.java)
        cm?.setPrimaryClip(ClipData.newPlainText(label, text))
        callbacks.onHaptic(NativeHapticStyle.LIGHT)
        callbacks.onToast(NativeToastPayload(NativeToastKind.CLIPBOARD, "Copied $label"))
    }

    Box(
        modifier = modifier
            .fillMaxSize()
            .background(colors.Background),
    ) {
        when {
            isLocked -> InspectorInfoPlaceholder(
                icon = Icons.Rounded.Lock,
                title = "Locked",
                detail = "Unlock PocketAgent to inspect session details.",
            )

            snapshot.kind == WorkspaceInspectorInfoKind.EMPTY -> if (isLoading) {
                Column(
                    modifier = Modifier
                        .fillMaxSize()
                        .padding(24.dp),
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.Center,
                ) {
                    CircularProgressIndicator(
                        color = colors.Accent,
                        strokeWidth = 2.5.dp,
                        modifier = Modifier.size(28.dp),
                    )
                    Spacer(Modifier.height(10.dp))
                    Text(
                        text = "Loading session details…",
                        style = MaterialTheme.typography.bodyMedium,
                        color = colors.TextDim,
                    )
                }
            } else {
                InspectorInfoPlaceholder(
                    icon = Icons.Rounded.Info,
                    title = "No Session Selected",
                    detail = "Open a coding session or Pocket Agent chat to inspect its details, usage, and files.",
                )
            }

            else -> {
                val scrollState = rememberScrollState(initial = initialScrollPx.coerceAtLeast(0))
                LaunchedEffect(scrollState, onScrollPxChanged) {
                    if (onScrollPxChanged == null) return@LaunchedEffect
                    snapshotFlow { scrollState.value }
                        .distinctUntilChanged()
                        .collect { px -> onScrollPxChanged(px) }
                }

                Column(
                    modifier = Modifier
                        .fillMaxSize()
                        .verticalScroll(scrollState)
                        .padding(horizontal = 16.dp, vertical = 14.dp)
                        .testTag("tabletInspector.infoTab"),
                    verticalArrangement = Arrangement.spacedBy(20.dp),
                ) {
                    InspectorSessionSection(
                        snapshot = snapshot,
                        isLocked = isLocked,
                        availableModes = availableModes,
                        currentModeId = currentModeId,
                        currentModeLabel = currentModeLabel,
                        canChangeMode = canChangeMode,
                        skipPermissionsEnabled = skipPermissionsEnabled,
                        callbacks = callbacks,
                        onCopy = ::copyToClipboard,
                    )

                    if (snapshot.standingNotices.isNotEmpty()) {
                        InspectorNoticesSection(notices = snapshot.standingNotices)
                    }

                    if (snapshot.hasUsageSection) {
                        InspectorUsageSection(
                            snapshot = snapshot,
                            isLocked = isLocked,
                            isSchedulingRateLimitContinue = isSchedulingRateLimitContinue,
                            rateLimitScheduledSuccess = rateLimitScheduledSuccess,
                            callbacks = callbacks,
                            onCopy = ::copyToClipboard,
                        )
                    }

                    if (snapshot.kind == WorkspaceInspectorInfoKind.PLANNER_CHAT) {
                        InspectorDocWorkspaceSection(
                            snapshot = snapshot,
                            isLocked = isLocked,
                            isUpdatingDocWorkspace = isUpdatingDocWorkspace,
                            callbacks = callbacks,
                        )
                        InspectorGeminiLiveSection(
                            snapshot = snapshot,
                            isLocked = isLocked,
                            callbacks = callbacks,
                        )
                    }

                    if (snapshot.kind == WorkspaceInspectorInfoKind.PLANNER_CHAT ||
                        snapshot.artifactsSupported ||
                        snapshot.safeArtifactsCount > 0
                    ) {
                        InspectorArtifactsSection(
                            artifactsCount = snapshot.safeArtifactsCount,
                            isLocked = isLocked,
                            onOpenArtifacts = {
                                callbacks.onHaptic(NativeHapticStyle.SELECTION)
                                callbacks.onOpenArtifactsTab()
                            },
                        )
                    }

                    if (snapshot.backgroundTasks.isNotEmpty()) {
                        InspectorBackgroundTasksSection(
                            tasks = snapshot.backgroundTasks,
                            hasActiveTasks = snapshot.hasActiveBackgroundTasks,
                            isLocked = isLocked,
                            isCancellingWakeTimer = isCancellingWakeTimer,
                            callbacks = callbacks,
                            onCopyCommand = { cmd -> copyToClipboard("command", cmd) },
                        )
                    }

                    if (snapshot.changedFiles.isNotEmpty()) {
                        InspectorChangedFilesSection(
                            files = snapshot.changedFiles,
                            isLocked = isLocked,
                            callbacks = callbacks,
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun InspectorInfoPlaceholder(
    icon: ImageVector,
    title: String,
    detail: String,
) {
    val colors = LocalPocketColors.current
    Column(
        modifier = Modifier
            .fillMaxSize()
            .padding(24.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.Center,
    ) {
        Icon(
            imageVector = icon,
            contentDescription = null,
            tint = colors.TextDim,
            modifier = Modifier.size(32.dp),
        )
        Spacer(Modifier.height(10.dp))
        Text(
            text = title,
            style = MaterialTheme.typography.titleSmall,
            fontWeight = FontWeight.SemiBold,
            color = colors.Text,
            textAlign = TextAlign.Center,
        )
        Spacer(Modifier.height(4.dp))
        Text(
            text = detail,
            style = MaterialTheme.typography.bodySmall,
            color = colors.TextDim,
            textAlign = TextAlign.Center,
        )
    }
}

@Composable
private fun InspectorSectionHeading(title: String) {
    val colors = LocalPocketColors.current
    Text(
        text = title,
        style = MaterialTheme.typography.labelMedium,
        fontWeight = FontWeight.SemiBold,
        color = colors.TextDim,
        modifier = Modifier.semantics { heading() },
    )
}

@Composable
private fun InspectorSessionSection(
    snapshot: WorkspaceInspectorInfoSnapshot,
    isLocked: Boolean,
    availableModes: List<NativeAgentModeInfo>,
    currentModeId: String?,
    currentModeLabel: String?,
    canChangeMode: Boolean,
    skipPermissionsEnabled: Boolean,
    callbacks: TabletWorkspaceInspectorInfoCallbacks,
    onCopy: (String, String) -> Unit,
) {
    val colors = LocalPocketColors.current
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .testTag("tabletInspector.info.sessionSection"),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        InspectorSectionHeading("Session")

        snapshot.sessionRows.forEach { row ->
            InspectorDetailRow(
                row = row,
                isLocked = isLocked,
                onCopy = { onCopy(row.label, row.value) },
            )
        }

        if (snapshot.kind == WorkspaceInspectorInfoKind.CODING_SESSION) {
            InspectorAgentModeRow(
                availableModes = availableModes,
                currentModeId = currentModeId,
                currentModeLabel = currentModeLabel,
                canChangeMode = canChangeMode,
                skipPermissionsEnabled = skipPermissionsEnabled,
                isLocked = isLocked,
                onPickAgentMode = callbacks.onPickAgentMode,
                onHaptic = callbacks.onHaptic,
                onCopy = onCopy,
            )
        }

        if (snapshot.extraFolders.isNotEmpty()) {
            InspectorExtraFoldersRow(folders = snapshot.extraFolders)
        }

        val parentChatId = snapshot.parentChatId
        if (snapshot.kind == WorkspaceInspectorInfoKind.PLANNER_CHAT && !parentChatId.isNullOrBlank()) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(min = TabletWideLayoutPolicy.MIN_TAP_TARGET_DP.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Text(
                    text = "Parent chat",
                    style = MaterialTheme.typography.bodyMedium,
                    color = colors.TextDim,
                )
                TextButton(
                    onClick = {
                        callbacks.onHaptic(NativeHapticStyle.SELECTION)
                        callbacks.onOpenParentChat?.invoke(parentChatId)
                    },
                    enabled = !isLocked && callbacks.onOpenParentChat != null,
                    modifier = Modifier
                        .heightIn(min = TabletWideLayoutPolicy.MIN_TAP_TARGET_DP.dp)
                        .pocketHoverAndFocusRing(
                            shape = RoundedCornerShape(8.dp),
                            isDarkSurface = colors.isDark,
                            enabled = !isLocked && callbacks.onOpenParentChat != null,
                        )
                        .testTag("tabletInspector.info.parentChatLink"),
                ) {
                    Text("Open parent chat", color = colors.Accent)
                }
            }
        }

        val browser = snapshot.sharedBrowser
        if (browser != null) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(min = TabletWideLayoutPolicy.MIN_TAP_TARGET_DP.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Text(
                    text = "Browser",
                    style = MaterialTheme.typography.bodyMedium,
                    color = colors.TextDim,
                )
                TextButton(
                    onClick = {
                        callbacks.onHaptic(NativeHapticStyle.SELECTION)
                        callbacks.onOpenSharedBrowser?.invoke(browser)
                    },
                    enabled = !isLocked && callbacks.onOpenSharedBrowser != null,
                    modifier = Modifier
                        .heightIn(min = TabletWideLayoutPolicy.MIN_TAP_TARGET_DP.dp)
                        .pocketHoverAndFocusRing(
                            shape = RoundedCornerShape(8.dp),
                            isDarkSurface = colors.isDark,
                            enabled = !isLocked && callbacks.onOpenSharedBrowser != null,
                        )
                        .testTag("tabletInspector.info.sharedBrowserLink"),
                ) {
                    if (browser.isRunning) {
                        Box(
                            modifier = Modifier
                                .size(7.dp)
                                .background(colors.Accent, CircleShape),
                        )
                        Spacer(Modifier.width(6.dp))
                    }
                    Text(
                        text = if (browser.isRunning) "Running" else "Open",
                        color = colors.Accent,
                    )
                }
            }
        }
    }
}

@Composable
private fun InspectorAgentModeRow(
    availableModes: List<NativeAgentModeInfo>,
    currentModeId: String?,
    currentModeLabel: String?,
    canChangeMode: Boolean,
    skipPermissionsEnabled: Boolean,
    isLocked: Boolean,
    onPickAgentMode: ((String) -> Unit)?,
    onHaptic: (NativeHapticStyle) -> Unit,
    onCopy: (String, String) -> Unit,
) {
    val colors = LocalPocketColors.current
    val modeText = currentModeLabel?.takeIf { it.isNotBlank() } ?: currentModeId?.takeIf { it.isNotBlank() }

    if (availableModes.isNotEmpty() && onPickAgentMode != null) {
        var menuExpanded by remember { mutableStateOf(false) }
        val autoApproves = NativeDisclosureBuilder.isAutoApprovingAgentMode(currentModeId)
        val isPlan = currentModeId?.trim()?.equals("plan", ignoreCase = true) == true
        val valueTint = when {
            autoApproves -> colors.Warn
            isPlan -> colors.Accent
            else -> colors.Text
        }
        val enabled = canChangeMode && !isLocked

        Row(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(min = TabletWideLayoutPolicy.MIN_TAP_TARGET_DP.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Text(
                text = "Mode",
                style = MaterialTheme.typography.bodyMedium,
                color = colors.TextDim,
            )
            Box {
                DesktopTooltipBox(tooltipText = "Change Agent Mode") {
                    Row(
                        modifier = Modifier
                            .heightIn(min = TabletWideLayoutPolicy.MIN_TAP_TARGET_DP.dp)
                            .clip(RoundedCornerShape(8.dp))
                            .pocketHoverAndFocusRing(
                                shape = RoundedCornerShape(8.dp),
                                isDarkSurface = colors.isDark,
                                enabled = enabled,
                            )
                            .clickable(enabled = enabled, role = Role.DropdownList) {
                                menuExpanded = true
                            }
                            .padding(horizontal = 8.dp)
                            .alpha(if (enabled) 1f else 0.55f)
                            .testTag("tabletInspector.info.modePicker")
                            .semantics(mergeDescendants = true) {
                                contentDescription = "Agent mode: ${modeText ?: "Default"}"
                            },
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        Text(
                            text = modeText ?: "Default",
                            style = MaterialTheme.typography.bodyMedium,
                            color = valueTint,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        Icon(
                            imageVector = Icons.Rounded.UnfoldMore,
                            contentDescription = null,
                            tint = colors.TextDim,
                            modifier = Modifier.size(16.dp),
                        )
                    }
                }

                DropdownMenu(
                    expanded = menuExpanded && enabled,
                    onDismissRequest = { menuExpanded = false },
                ) {
                    if (skipPermissionsEnabled) {
                        DropdownMenuItem(
                            text = {
                                Text(
                                    text = "Approvals are bypassed for this session",
                                    style = MaterialTheme.typography.labelSmall,
                                    color = colors.Warn,
                                )
                            },
                            enabled = false,
                            onClick = {},
                        )
                        HorizontalDivider()
                    }
                    availableModes.forEach { mode ->
                        val selected = mode.id == currentModeId
                        DropdownMenuItem(
                            text = { Text(mode.name) },
                            trailingIcon = if (selected) {
                                {
                                    Icon(
                                        imageVector = Icons.Rounded.Check,
                                        contentDescription = null,
                                        tint = colors.Accent,
                                        modifier = Modifier.size(16.dp),
                                    )
                                }
                            } else {
                                null
                            },
                            onClick = {
                                menuExpanded = false
                                onHaptic(NativeHapticStyle.SELECTION)
                                onPickAgentMode(mode.id)
                            },
                        )
                    }
                }
            }
        }
    } else if (!modeText.isNullOrBlank()) {
        val autoApproves = NativeDisclosureBuilder.isAutoApprovingAgentMode(currentModeId)
        val row = WorkspaceInspectorDetailRow(
            id = "mode",
            label = "Mode",
            value = modeText,
            tone = if (autoApproves) WorkspaceInspectorValueTone.WARNING else WorkspaceInspectorValueTone.PRIMARY,
        )
        InspectorDetailRow(row = row, isLocked = isLocked, onCopy = { onCopy("Mode", modeText) })
    }
}

@Composable
private fun InspectorExtraFoldersRow(folders: List<String>) {
    val colors = LocalPocketColors.current
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .testTag("tabletInspector.info.extraFolders"),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Text(
                text = "Extra folders",
                style = MaterialTheme.typography.bodyMedium,
                color = colors.TextDim,
            )
            if (folders.size == 1) {
                val single = folders.first().trimEnd('/')
                val leaf = single.substringAfterLast('/').ifEmpty { folders.first() }
                Text(
                    text = leaf,
                    style = MaterialTheme.typography.bodyMedium,
                    color = colors.Text,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            } else {
                Text(
                    text = folders.size.toString(),
                    style = MaterialTheme.typography.bodyMedium,
                    fontFamily = FontFamily.Monospace,
                    color = colors.Text,
                )
            }
        }
        if (folders.size > 1) {
            SelectionContainer {
                Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    folders.forEach { dir ->
                        Text(
                            text = dir,
                            style = MaterialTheme.typography.labelSmall,
                            fontFamily = FontFamily.Monospace,
                            color = colors.TextDim,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun InspectorNoticesSection(notices: List<NativeDisclosureItem>) {
    val colors = LocalPocketColors.current
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .testTag("tabletInspector.info.noticesSection"),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        InspectorSectionHeading("Notices")

        notices.forEach { item ->
            val accent = when (item.variant) {
                NativeDisclosureVariant.DANGER,
                NativeDisclosureVariant.WARN,
                -> colors.Warn
                NativeDisclosureVariant.INFO -> colors.TextDim
            }
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .testTag("tabletInspector.info.notice.${item.id}")
                    .semantics(mergeDescendants = true) {},
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Box(
                    modifier = Modifier
                        .width(2.dp)
                        .heightIn(min = 36.dp)
                        .background(accent, RoundedCornerShape(1.dp)),
                )
                Column(
                    modifier = Modifier.weight(1f),
                    verticalArrangement = Arrangement.spacedBy(2.dp),
                ) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(5.dp),
                    ) {
                        Icon(
                            imageVector = item.icon.toVector(),
                            contentDescription = null,
                            tint = accent,
                            modifier = Modifier.size(14.dp),
                        )
                        Text(
                            text = item.label,
                            style = MaterialTheme.typography.bodyMedium,
                            fontWeight = FontWeight.Medium,
                            color = if (item.variant == NativeDisclosureVariant.INFO) colors.Text else accent,
                        )
                    }
                    SelectionContainer {
                        Text(
                            text = item.detail,
                            style = MaterialTheme.typography.bodySmall,
                            color = colors.TextDim,
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun InspectorUsageSection(
    snapshot: WorkspaceInspectorInfoSnapshot,
    isLocked: Boolean,
    isSchedulingRateLimitContinue: Boolean,
    rateLimitScheduledSuccess: Boolean,
    callbacks: TabletWorkspaceInspectorInfoCallbacks,
    onCopy: (String, String) -> Unit,
) {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .testTag("tabletInspector.info.usageSection"),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        InspectorSectionHeading("Usage")

        snapshot.contextMeter?.let { meter ->
            InspectorMeterRow(meter = meter)
        }

        snapshot.providerLimitMeters.forEach { meter ->
            InspectorMeterRow(meter = meter)
        }

        snapshot.rateLimit?.let { limit ->
            InspectorRateLimitRow(
                limit = limit,
                isLocked = isLocked,
                isScheduling = isSchedulingRateLimitContinue,
                scheduledSuccess = rateLimitScheduledSuccess,
                onScheduleContinue = callbacks.onScheduleContinueAfterLimit,
                onHaptic = callbacks.onHaptic,
            )
        }

        snapshot.costRow?.let { row ->
            InspectorDetailRow(
                row = row,
                isLocked = isLocked,
                onCopy = { onCopy(row.label, row.value) },
            )
        }
    }
}

@Composable
private fun InspectorMeterRow(meter: WorkspaceInspectorMeterRow) {
    val colors = LocalPocketColors.current
    val isWarn = meter.tone == WorkspaceInspectorMeterTone.WARN
    val barColor = if (isWarn) colors.Warn else colors.TextDim.copy(alpha = 0.7f)
    val trackColor = colors.Text.copy(alpha = 0.14f)
    val valueColor = if (isWarn) colors.Warn else colors.Text

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .testTag("tabletInspector.info.meter.${meter.id}")
            .semantics(mergeDescendants = true) {
                val detailSuffix = meter.detail?.takeIf { it.isNotBlank() }?.let { ", $it" }.orEmpty()
                contentDescription = "${meter.label}: ${meter.valueText}$detailSuffix"
            },
        verticalArrangement = Arrangement.spacedBy(5.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Text(
                text = meter.label,
                style = MaterialTheme.typography.bodyMedium,
                color = colors.TextDim,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
            Spacer(Modifier.width(8.dp))
            Text(
                text = meter.valueText,
                style = MaterialTheme.typography.bodyMedium,
                fontFamily = FontFamily.Monospace,
                color = valueColor,
            )
        }

        Box(
            modifier = Modifier
                .fillMaxWidth()
                .height(4.dp)
                .clip(RoundedCornerShape(999.dp))
                .background(trackColor),
        ) {
            if (meter.clampedFraction > 0f) {
                Box(
                    modifier = Modifier
                        .fillMaxWidth(meter.clampedFraction.coerceIn(0.02f, 1f))
                        .fillMaxHeight()
                        .background(barColor, RoundedCornerShape(999.dp)),
                )
            }
        }

        val detail = meter.detail
        if (!detail.isNullOrBlank()) {
            Text(
                text = detail,
                style = MaterialTheme.typography.labelSmall,
                color = colors.TextDim,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

@Composable
private fun InspectorRateLimitRow(
    limit: NativeRateLimitInfo,
    isLocked: Boolean,
    isScheduling: Boolean,
    scheduledSuccess: Boolean,
    onScheduleContinue: (() -> Unit)?,
    onHaptic: (NativeHapticStyle) -> Unit,
) {
    val colors = LocalPocketColors.current
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .testTag("tabletInspector.info.rateLimitRow"),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Row(
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            verticalAlignment = Alignment.Top,
        ) {
            Icon(
                imageVector = Icons.Rounded.Schedule,
                contentDescription = null,
                tint = colors.Warn,
                modifier = Modifier
                    .padding(top = 2.dp)
                    .size(16.dp),
            )
            Text(
                text = limit.detailText(),
                style = MaterialTheme.typography.bodySmall,
                color = colors.Warn,
            )
        }

        if (scheduledSuccess) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Icon(
                    imageVector = Icons.Rounded.CheckCircle,
                    contentDescription = null,
                    tint = colors.TextDim,
                    modifier = Modifier.size(16.dp),
                )
                Text(
                    text = "Continuation scheduled",
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.TextDim,
                )
            }
        } else if (onScheduleContinue != null) {
            OutlinedButton(
                onClick = {
                    onHaptic(NativeHapticStyle.SELECTION)
                    onScheduleContinue()
                },
                enabled = !isLocked && !isScheduling,
                modifier = Modifier
                    .heightIn(min = TabletWideLayoutPolicy.MIN_TAP_TARGET_DP.dp)
                    .pocketHoverAndFocusRing(
                        shape = RoundedCornerShape(999.dp),
                        isDarkSurface = colors.isDark,
                        enabled = !isLocked && !isScheduling,
                    )
                    .testTag("tabletInspector.info.scheduleContinueButton"),
            ) {
                Text(if (isScheduling) "Scheduling…" else "Continue after limit reset")
            }
        }
    }
}

@Composable
private fun InspectorDocWorkspaceSection(
    snapshot: WorkspaceInspectorInfoSnapshot,
    isLocked: Boolean,
    isUpdatingDocWorkspace: Boolean,
    callbacks: TabletWorkspaceInspectorInfoCallbacks,
) {
    val colors = LocalPocketColors.current
    var menuExpanded by remember { mutableStateOf(false) }

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .testTag("tabletInspector.info.docWorkspaceSection"),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        InspectorSectionHeading("Document Workspace")

        Row(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(min = TabletWideLayoutPolicy.MIN_TAP_TARGET_DP.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Text(
                text = "Workspace",
                style = MaterialTheme.typography.bodyMedium,
                color = colors.TextDim,
            )
            val attached = snapshot.attachedDocWorkspace
            if (attached != null) {
                TextButton(
                    onClick = {
                        callbacks.onHaptic(NativeHapticStyle.SELECTION)
                        callbacks.onOpenDocWorkspace?.invoke(attached.id, attached.name)
                    },
                    enabled = !isLocked && callbacks.onOpenDocWorkspace != null,
                    modifier = Modifier
                        .heightIn(min = TabletWideLayoutPolicy.MIN_TAP_TARGET_DP.dp)
                        .pocketHoverAndFocusRing(
                            shape = RoundedCornerShape(8.dp),
                            isDarkSurface = colors.isDark,
                            enabled = !isLocked && callbacks.onOpenDocWorkspace != null,
                        )
                        .testTag("tabletInspector.info.attachedDocWorkspaceLink"),
                ) {
                    Text(
                        text = if (snapshot.safeAttachedDocWorkspaceFileCount > 0) {
                            "${attached.name} (${snapshot.safeAttachedDocWorkspaceFileCount})"
                        } else {
                            attached.name
                        },
                        color = colors.Accent,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            } else {
                Text(
                    text = "None",
                    style = MaterialTheme.typography.bodyMedium,
                    color = colors.TextDim,
                )
            }
        }

        val attachedPath = snapshot.attachedDocWorkspace?.path
        if (!attachedPath.isNullOrBlank()) {
            Text(
                text = attachedPath,
                style = MaterialTheme.typography.labelSmall,
                fontFamily = FontFamily.Monospace,
                color = colors.TextDim,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }

        if (callbacks.onAttachDocWorkspace != null) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Box {
                    TextButton(
                        onClick = { menuExpanded = true },
                        enabled = !isLocked && !isUpdatingDocWorkspace,
                        modifier = Modifier
                            .heightIn(min = TabletWideLayoutPolicy.MIN_TAP_TARGET_DP.dp)
                            .pocketHoverAndFocusRing(
                                shape = RoundedCornerShape(8.dp),
                                isDarkSurface = colors.isDark,
                                enabled = !isLocked && !isUpdatingDocWorkspace,
                            )
                            .testTag("tabletInspector.info.docWorkspaceMenu"),
                    ) {
                        Text(
                            text = if (snapshot.attachedDocWorkspace != null) {
                                "Switch or Detach…"
                            } else {
                                "Attach Workspace…"
                            },
                            color = colors.Accent,
                        )
                    }

                    DropdownMenu(
                        expanded = menuExpanded && !isLocked && !isUpdatingDocWorkspace,
                        onDismissRequest = { menuExpanded = false },
                    ) {
                        if (snapshot.docWorkspaces.isEmpty()) {
                            DropdownMenuItem(
                                text = { Text("No document workspaces yet", color = colors.TextDim) },
                                enabled = false,
                                onClick = {},
                            )
                        } else {
                            snapshot.docWorkspaces.forEach { ws ->
                                val isCurrent = ws.id == snapshot.attachedDocWorkspace?.id
                                DropdownMenuItem(
                                    text = {
                                        Text(
                                            text = if (ws.path.isBlank()) ws.name else "${ws.name} — ${ws.path}",
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                    },
                                    trailingIcon = if (isCurrent) {
                                        {
                                            Icon(
                                                imageVector = Icons.Rounded.Check,
                                                contentDescription = null,
                                                tint = colors.Accent,
                                                modifier = Modifier.size(16.dp),
                                            )
                                        }
                                    } else {
                                        null
                                    },
                                    onClick = {
                                        menuExpanded = false
                                        callbacks.onHaptic(NativeHapticStyle.SELECTION)
                                        callbacks.onAttachDocWorkspace.invoke(ws.id)
                                    },
                                )
                            }
                        }

                        if (snapshot.attachedDocWorkspace != null) {
                            HorizontalDivider()
                            DropdownMenuItem(
                                text = { Text("Detach Workspace", color = colors.Danger) },
                                leadingIcon = {
                                    Icon(
                                        imageVector = Icons.Rounded.FolderOff,
                                        contentDescription = null,
                                        tint = colors.Danger,
                                        modifier = Modifier.size(18.dp),
                                    )
                                },
                                onClick = {
                                    menuExpanded = false
                                    callbacks.onHaptic(NativeHapticStyle.LIGHT)
                                    callbacks.onAttachDocWorkspace.invoke(null)
                                },
                            )
                        }
                    }
                }

                if (isUpdatingDocWorkspace) {
                    CircularProgressIndicator(
                        color = colors.Accent,
                        strokeWidth = 2.dp,
                        modifier = Modifier.size(16.dp),
                    )
                }
            }
        }
    }
}

@Composable
private fun InspectorArtifactsSection(
    artifactsCount: Int,
    isLocked: Boolean,
    onOpenArtifacts: () -> Unit,
) {
    val colors = LocalPocketColors.current
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .testTag("tabletInspector.info.artifactsSection"),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        InspectorSectionHeading("Artifacts")

        Row(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(min = TabletWideLayoutPolicy.MIN_TAP_TARGET_DP.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Text(
                text = "Generated files",
                style = MaterialTheme.typography.bodyMedium,
                color = colors.TextDim,
            )
            TextButton(
                onClick = onOpenArtifacts,
                enabled = !isLocked,
                modifier = Modifier
                    .heightIn(min = TabletWideLayoutPolicy.MIN_TAP_TARGET_DP.dp)
                    .pocketHoverAndFocusRing(
                        shape = RoundedCornerShape(8.dp),
                        isDarkSurface = colors.isDark,
                        enabled = !isLocked,
                    )
                    .testTag("tabletInspector.info.artifactsLink"),
            ) {
                Text(
                    text = if (artifactsCount > 0) "$artifactsCount · View" else "View",
                    color = colors.Accent,
                )
            }
        }
    }
}

@Composable
private fun InspectorGeminiLiveSection(
    snapshot: WorkspaceInspectorInfoSnapshot,
    isLocked: Boolean,
    callbacks: TabletWorkspaceInspectorInfoCallbacks,
) {
    val colors = LocalPocketColors.current
    val gemini = snapshot.geminiLiveStatus

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .testTag("tabletInspector.info.geminiLiveSection"),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        InspectorSectionHeading("Gemini Live")

        Row(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(min = TabletWideLayoutPolicy.MIN_TAP_TARGET_DP.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Text(
                text = "Live mode",
                style = MaterialTheme.typography.bodyMedium,
                color = colors.TextDim,
            )
            when {
                gemini.isConfigured -> TextButton(
                    onClick = {
                        callbacks.onHaptic(NativeHapticStyle.SELECTION)
                        callbacks.onOpenVoiceMode?.invoke()
                    },
                    enabled = !isLocked && callbacks.onOpenVoiceMode != null,
                    modifier = Modifier
                        .heightIn(min = TabletWideLayoutPolicy.MIN_TAP_TARGET_DP.dp)
                        .pocketHoverAndFocusRing(
                            shape = RoundedCornerShape(8.dp),
                            isDarkSurface = colors.isDark,
                            enabled = !isLocked && callbacks.onOpenVoiceMode != null,
                        )
                        .testTag("tabletInspector.info.geminiLiveStartButton"),
                ) {
                    Text("Start Live", color = colors.Accent)
                }

                gemini.selectedForAgent && !gemini.serverAvailable -> Text(
                    text = "Unavailable",
                    style = MaterialTheme.typography.bodyMedium,
                    color = colors.Warn,
                )

                else -> Text(
                    text = "Off",
                    style = MaterialTheme.typography.bodyMedium,
                    color = colors.TextDim,
                )
            }
        }

        if (gemini.selectedForAgent) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .testTag("tabletInspector.info.geminiLiveNotice"),
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalAlignment = Alignment.Top,
            ) {
                Icon(
                    imageVector = if (gemini.serverAvailable) Icons.Rounded.Info else Icons.Rounded.Warning,
                    contentDescription = null,
                    tint = if (gemini.serverAvailable) colors.TextDim else colors.Warn,
                    modifier = Modifier
                        .padding(top = 2.dp)
                        .size(14.dp),
                )
                SelectionContainer {
                    Text(
                        text = gemini.disclosureText,
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.TextDim,
                    )
                }
            }
        }
    }
}

@Composable
private fun InspectorBackgroundTasksSection(
    tasks: List<NativeChatBackgroundTaskItem>,
    hasActiveTasks: Boolean,
    isLocked: Boolean,
    isCancellingWakeTimer: Boolean,
    callbacks: TabletWorkspaceInspectorInfoCallbacks,
    onCopyCommand: (String) -> Unit,
) {
    val colors = LocalPocketColors.current
    val hasWakeTimer = tasks.any { it.isWakeTimer }
    var nowMs by remember { mutableLongStateOf(System.currentTimeMillis()) }

    LaunchedEffect(hasWakeTimer, isLocked) {
        if (!hasWakeTimer || isLocked) return@LaunchedEffect
        while (true) {
            nowMs = System.currentTimeMillis()
            delay(1_000L)
        }
    }

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .testTag("tabletInspector.info.backgroundTasksSection"),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            InspectorSectionHeading("Background Tasks")
            if (hasActiveTasks && callbacks.onInterruptBackgroundTasks != null) {
                TextButton(
                    onClick = {
                        callbacks.onHaptic(NativeHapticStyle.WARNING)
                        callbacks.onInterruptBackgroundTasks.invoke()
                    },
                    enabled = !isLocked,
                    modifier = Modifier
                        .heightIn(min = TabletWideLayoutPolicy.MIN_TAP_TARGET_DP.dp)
                        .pocketHoverAndFocusRing(
                            shape = RoundedCornerShape(8.dp),
                            isDarkSurface = colors.isDark,
                            enabled = !isLocked,
                        )
                        .testTag("tabletInspector.info.interruptTasksButton"),
                ) {
                    Text(
                        text = "Interrupt",
                        style = MaterialTheme.typography.labelLarge,
                        fontWeight = FontWeight.SemiBold,
                        color = colors.Danger,
                    )
                }
            }
        }

        tasks.forEach { item ->
            when (item) {
                is NativeChatBackgroundTaskItem.Command -> Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(min = TabletWideLayoutPolicy.MIN_TAP_TARGET_DP.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Box(
                        modifier = Modifier
                            .size(6.dp)
                            .background(colors.Accent, CircleShape),
                    )
                    SelectionContainer(modifier = Modifier.weight(1f)) {
                        Text(
                            text = item.command,
                            style = MaterialTheme.typography.bodySmall,
                            fontFamily = FontFamily.Monospace,
                            color = colors.Text,
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                    DesktopTooltipBox(tooltipText = "Copy Command") {
                        IconButton(
                            onClick = { onCopyCommand(item.command) },
                            enabled = !isLocked,
                            modifier = Modifier
                                .size(TabletWideLayoutPolicy.MIN_TAP_TARGET_DP.dp)
                                .pocketHoverAndFocusRing(
                                    shape = CircleShape,
                                    isDarkSurface = colors.isDark,
                                    enabled = !isLocked,
                                )
                                .semantics { contentDescription = "Copy background command" },
                        ) {
                            Icon(
                                imageVector = Icons.Rounded.ContentCopy,
                                contentDescription = null,
                                tint = colors.TextDim,
                                modifier = Modifier.size(18.dp),
                            )
                        }
                    }
                }

                is NativeChatBackgroundTaskItem.WakeTimer -> {
                    val remaining = item.dueAtMs - nowMs
                    val countdown = NativeChatHeaderFormatter.formatWakeCountdown(remaining)
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .heightIn(min = TabletWideLayoutPolicy.MIN_TAP_TARGET_DP.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Column(modifier = Modifier.weight(1f)) {
                            Text(
                                text = if (remaining <= 0L) "Waking soon…" else "Wakes in $countdown",
                                style = MaterialTheme.typography.bodyMedium,
                                color = colors.Text,
                            )
                            Text(
                                text = "${item.delaySeconds}s check-back timer",
                                style = MaterialTheme.typography.labelSmall,
                                color = colors.TextDim,
                            )
                        }
                        if (callbacks.onCancelWakeTimer != null) {
                            TextButton(
                                onClick = {
                                    callbacks.onHaptic(NativeHapticStyle.LIGHT)
                                    callbacks.onCancelWakeTimer.invoke()
                                },
                                enabled = !isLocked && !isCancellingWakeTimer,
                                modifier = Modifier
                                    .heightIn(min = TabletWideLayoutPolicy.MIN_TAP_TARGET_DP.dp)
                                    .pocketHoverAndFocusRing(
                                        shape = RoundedCornerShape(8.dp),
                                        isDarkSurface = colors.isDark,
                                        enabled = !isLocked && !isCancellingWakeTimer,
                                    )
                                    .testTag("tabletInspector.info.cancelWakeTimerButton"),
                            ) {
                                Text(
                                    text = if (isCancellingWakeTimer) "Cancelling…" else "Cancel",
                                    color = colors.Accent,
                                )
                            }
                        }
                    }
                }

                is NativeChatBackgroundTaskItem.SubagentSession,
                is NativeChatBackgroundTaskItem.SubagentChat,
                -> {
                    val title = if (item is NativeChatBackgroundTaskItem.SubagentSession) item.title else (item as NativeChatBackgroundTaskItem.SubagentChat).title
                    val subtitle = if (item is NativeChatBackgroundTaskItem.SubagentSession) item.subtitle else (item as NativeChatBackgroundTaskItem.SubagentChat).subtitle
                    val target = item.nativeTarget
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .heightIn(min = TabletWideLayoutPolicy.MIN_TAP_TARGET_DP.dp)
                            .clip(RoundedCornerShape(8.dp))
                            .pocketHoverAndFocusRing(
                                shape = RoundedCornerShape(8.dp),
                                isDarkSurface = colors.isDark,
                                enabled = !isLocked && target != null && callbacks.onSelectTarget != null,
                            )
                            .clickable(
                                enabled = !isLocked && target != null && callbacks.onSelectTarget != null,
                                role = Role.Button,
                            ) {
                                if (target != null) {
                                    callbacks.onHaptic(NativeHapticStyle.SELECTION)
                                    callbacks.onSelectTarget?.invoke(target)
                                }
                            }
                            .padding(horizontal = 4.dp, vertical = 6.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Box(
                            modifier = Modifier
                                .size(7.dp)
                                .background(
                                    if (item.isRunning) colors.Accent else colors.TextDim.copy(alpha = 0.45f),
                                    CircleShape,
                                ),
                        )
                        Column(modifier = Modifier.weight(1f)) {
                            Text(
                                text = title,
                                style = MaterialTheme.typography.bodyMedium,
                                color = colors.Text,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                            if (subtitle.isNotBlank()) {
                                Text(
                                    text = subtitle,
                                    style = MaterialTheme.typography.labelSmall,
                                    color = colors.TextDim,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                        }
                        Icon(
                            imageVector = Icons.Rounded.ChevronRight,
                            contentDescription = null,
                            tint = colors.TextDim,
                            modifier = Modifier.size(16.dp),
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun InspectorChangedFilesSection(
    files: List<WorkspaceInspectorChangedFile>,
    isLocked: Boolean,
    callbacks: TabletWorkspaceInspectorInfoCallbacks,
) {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .testTag("tabletInspector.info.changedFilesSection"),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        InspectorSectionHeading("Changed Files")

        files.forEach { file ->
            InspectorChangedFileRow(
                file = file,
                isLocked = isLocked,
                callbacks = callbacks,
            )
        }
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun InspectorChangedFileRow(
    file: WorkspaceInspectorChangedFile,
    isLocked: Boolean,
    callbacks: TabletWorkspaceInspectorInfoCallbacks,
) {
    val colors = LocalPocketColors.current
    var menuExpanded by remember { mutableStateOf(false) }

    Box(
        modifier = Modifier
            .fillMaxWidth()
            .testTag("tabletInspector.info.changedFile.${file.displayName}"),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(min = TabletWideLayoutPolicy.MIN_TAP_TARGET_DP.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            Row(
                modifier = Modifier
                    .weight(1f)
                    .heightIn(min = TabletWideLayoutPolicy.MIN_TAP_TARGET_DP.dp)
                    .clip(RoundedCornerShape(8.dp))
                    .pocketHoverAndFocusRing(
                        shape = RoundedCornerShape(8.dp),
                        isDarkSurface = colors.isDark,
                        enabled = !isLocked,
                    )
                    .pocketSecondaryClick(enabled = !isLocked) { menuExpanded = true }
                    .combinedClickable(
                        enabled = !isLocked,
                        role = Role.Button,
                        onClick = {
                            callbacks.onHaptic(NativeHapticStyle.SELECTION)
                            if (file.hasGitDiff) {
                                callbacks.onOpenFileInDiff(file.relativePath)
                            } else {
                                callbacks.onOpenFileInCodeReader(file.relativePath)
                            }
                        },
                        onLongClick = { menuExpanded = true },
                    )
                    .padding(horizontal = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Text(
                    text = file.displayName,
                    style = MaterialTheme.typography.bodyMedium,
                    color = colors.Text,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                if (file.hasGitDiff && (file.safeAdditions > 0 || file.safeDeletions > 0)) {
                    Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                        if (file.safeAdditions > 0) {
                            Text(
                                text = "+${file.safeAdditions}",
                                style = MaterialTheme.typography.labelSmall,
                                fontFamily = FontFamily.Monospace,
                                color = colors.Ok,
                            )
                        }
                        if (file.safeDeletions > 0) {
                            Text(
                                text = "-${file.safeDeletions}",
                                style = MaterialTheme.typography.labelSmall,
                                fontFamily = FontFamily.Monospace,
                                color = colors.Danger,
                            )
                        }
                    }
                }
            }

            DesktopTooltipBox(tooltipText = "Open in Files") {
                IconButton(
                    onClick = {
                        callbacks.onHaptic(NativeHapticStyle.SELECTION)
                        callbacks.onOpenFileInCodeReader(file.relativePath)
                    },
                    enabled = !isLocked,
                    modifier = Modifier
                        .size(TabletWideLayoutPolicy.MIN_TAP_TARGET_DP.dp)
                        .pocketHoverAndFocusRing(
                            shape = CircleShape,
                            isDarkSurface = colors.isDark,
                            enabled = !isLocked,
                        )
                        .semantics { contentDescription = "Open ${file.displayName} in Files" },
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Description,
                        contentDescription = null,
                        tint = colors.TextDim,
                        modifier = Modifier.size(18.dp),
                    )
                }
            }
        }

        DropdownMenu(
            expanded = menuExpanded && !isLocked,
            onDismissRequest = { menuExpanded = false },
        ) {
            if (file.hasGitDiff) {
                DropdownMenuItem(
                    text = { Text("Open in Changes") },
                    leadingIcon = {
                        Icon(Icons.Rounded.Difference, contentDescription = null, modifier = Modifier.size(18.dp))
                    },
                    onClick = {
                        menuExpanded = false
                        callbacks.onOpenFileInDiff(file.relativePath)
                    },
                )
            }
            DropdownMenuItem(
                text = { Text("Open in Files") },
                leadingIcon = {
                    Icon(Icons.Rounded.Description, contentDescription = null, modifier = Modifier.size(18.dp))
                },
                onClick = {
                    menuExpanded = false
                    callbacks.onOpenFileInCodeReader(file.relativePath)
                },
            )
        }
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun InspectorDetailRow(
    row: WorkspaceInspectorDetailRow,
    isLocked: Boolean,
    onCopy: () -> Unit,
) {
    val colors = LocalPocketColors.current
    var menuExpanded by remember { mutableStateOf(false) }
    val valueTint = when (row.tone) {
        WorkspaceInspectorValueTone.PRIMARY -> colors.Text
        WorkspaceInspectorValueTone.SECONDARY -> colors.TextDim
        WorkspaceInspectorValueTone.ACCENT -> colors.Accent
        WorkspaceInspectorValueTone.WARNING -> colors.Warn
        WorkspaceInspectorValueTone.DANGER -> colors.Danger
    }

    Box(
        modifier = Modifier
            .fillMaxWidth()
            .testTag("tabletInspector.info.row.${row.id}"),
    ) {
        DesktopTooltipBox(tooltipText = "Right-click or long-press to copy ${row.label}") {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(min = TabletWideLayoutPolicy.MIN_TAP_TARGET_DP.dp)
                    .clip(RoundedCornerShape(6.dp))
                    .pocketHoverAndFocusRing(
                        shape = RoundedCornerShape(6.dp),
                        isDarkSurface = colors.isDark,
                        enabled = !isLocked,
                    )
                    .pocketSecondaryClick(enabled = !isLocked) { menuExpanded = true }
                    .combinedClickable(
                        enabled = !isLocked,
                        onClick = {},
                        onLongClick = { menuExpanded = true },
                    )
                    .padding(horizontal = 4.dp, vertical = 4.dp)
                    .semantics(mergeDescendants = true) {
                        val detailSuffix = row.detail?.takeIf { it.isNotBlank() }?.let { ", $it" }.orEmpty()
                        contentDescription = "${row.label}: ${row.value}$detailSuffix"
                    },
                verticalArrangement = Arrangement.spacedBy(2.dp, Alignment.CenterVertically),
            ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Text(
                    text = row.label,
                    style = MaterialTheme.typography.bodyMedium,
                    color = colors.TextDim,
                    maxLines = 1,
                )
                Spacer(Modifier.width(12.dp))
                Text(
                    text = row.value,
                    style = MaterialTheme.typography.bodyMedium,
                    fontFamily = if (row.monospacedValue) FontFamily.Monospace else FontFamily.Default,
                    color = valueTint,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    textAlign = TextAlign.End,
                    modifier = Modifier.weight(1f, fill = false),
                )
            }
            val detail = row.detail
            if (!detail.isNullOrBlank()) {
                Text(
                    text = detail,
                    style = MaterialTheme.typography.labelSmall,
                    color = colors.TextDim,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    textAlign = TextAlign.End,
                    modifier = Modifier.fillMaxWidth(),
                )
            }
            }
        }

        DropdownMenu(
            expanded = menuExpanded && !isLocked,
            onDismissRequest = { menuExpanded = false },
        ) {
            DropdownMenuItem(
                text = { Text("Copy ${row.label}") },
                leadingIcon = {
                    Icon(Icons.Rounded.ContentCopy, contentDescription = null, modifier = Modifier.size(18.dp))
                },
                onClick = {
                    menuExpanded = false
                    onCopy()
                },
            )
        }
    }
}

private fun NativeDisclosureIcon.toVector(): ImageVector = when (this) {
    NativeDisclosureIcon.SHIELD -> Icons.Rounded.Shield
    NativeDisclosureIcon.INFO -> Icons.Rounded.Info
    NativeDisclosureIcon.HUB -> Icons.Rounded.Hub
    NativeDisclosureIcon.SEARCH -> Icons.Rounded.Search
    NativeDisclosureIcon.GLOBE -> Icons.Rounded.Language
    NativeDisclosureIcon.LAPTOP -> Icons.Rounded.Computer
}
