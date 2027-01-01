package com.shifamily.pocketagent.ui.tablet

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
import androidx.compose.material.icons.automirrored.rounded.OpenInNew
import androidx.compose.material.icons.automirrored.rounded.ViewSidebar
import androidx.compose.material.icons.rounded.AccountTree
import androidx.compose.material.icons.rounded.AutoAwesome
import androidx.compose.material.icons.rounded.Check
import androidx.compose.material.icons.rounded.Computer
import androidx.compose.material.icons.rounded.ContentCopy
import androidx.compose.material.icons.rounded.Description
import androidx.compose.material.icons.rounded.Difference
import androidx.compose.material.icons.rounded.Dns
import androidx.compose.material.icons.rounded.Download
import androidx.compose.material.icons.rounded.Draw
import androidx.compose.material.icons.rounded.EditNote
import androidx.compose.material.icons.rounded.FiberManualRecord
import androidx.compose.material.icons.rounded.Folder
import androidx.compose.material.icons.rounded.GraphicEq
import androidx.compose.material.icons.rounded.Inbox
import androidx.compose.material.icons.rounded.Info
import androidx.compose.material.icons.rounded.Language
import androidx.compose.material.icons.rounded.Menu
import androidx.compose.material.icons.rounded.Mic
import androidx.compose.material.icons.rounded.MoreHoriz
import androidx.compose.material.icons.rounded.PauseCircle
import androidx.compose.material.icons.rounded.QrCode2
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material.icons.rounded.Schedule
import androidx.compose.material.icons.rounded.Search
import androidx.compose.material.icons.rounded.SelectAll
import androidx.compose.material.icons.rounded.Shield
import androidx.compose.material.icons.rounded.StopCircle
import androidx.compose.material.icons.rounded.Style
import androidx.compose.material.icons.rounded.Terminal
import androidx.compose.material.icons.rounded.TouchApp
import androidx.compose.material.icons.rounded.Tune
import androidx.compose.material.icons.rounded.WbSunny
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.VerticalDivider
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.shifamily.pocketagent.core.HostColorBadgeInfo
import com.shifamily.pocketagent.core.NativeAgentModeInfo
import com.shifamily.pocketagent.core.NativeChatSharedBrowserScope
import com.shifamily.pocketagent.core.NativeHapticStyle
import com.shifamily.pocketagent.core.TabletToolbarAttentionItem
import com.shifamily.pocketagent.core.TabletToolbarAttentionKind
import com.shifamily.pocketagent.core.TabletToolbarAttentionTone
import com.shifamily.pocketagent.core.TabletToolbarCapabilities
import com.shifamily.pocketagent.core.TabletToolbarSurfaceKind
import com.shifamily.pocketagent.core.TabletToolbarTitlePresentation
import com.shifamily.pocketagent.core.TabletWideLayoutPolicy
import com.shifamily.pocketagent.ui.chrome.DesktopTooltipBox
import com.shifamily.pocketagent.ui.chrome.HostColorBadgePill
import com.shifamily.pocketagent.ui.theme.LocalPocketColors
import com.shifamily.pocketagent.ui.theme.pocketHoverAndFocusRing

/** Immutable callback bundle keeping [TabletWideToolbar] parameters compact (DEX hygiene). */
@Immutable
data class TabletWideToolbarCallbacks(
    val onToggleSidebar: () -> Unit,
    val onNewCodingSession: () -> Unit,
    val onNewPocketAgentChat: () -> Unit,
    val onOpenQuickCapture: () -> Unit,
    val onOpenVoiceMode: () -> Unit,
    val onOpenMeetingRecorder: () -> Unit,
    val onOpenDiff: () -> Unit,
    val onBrowseFiles: () -> Unit,
    val onViewArtifacts: () -> Unit,
    val onOpenSharedBrowser: (NativeChatSharedBrowserScope) -> Unit,
    val onOpenParentChat: (String) -> Unit,
    val onSelectAgentMode: (String) -> Unit,
    val onCopyConversationMarkdown: () -> Unit,
    val onExportConversationMarkdown: () -> Unit,
    val onToggleTerminalSelect: () -> Unit,
    val onToggleTerminalTrackpad: () -> Unit,
    val onOpenTerminalMacros: () -> Unit,
    val onSummarizeTerminalLog: () -> Unit,
    val onToggleNotesTree: () -> Unit,
    val onStartFlashcardStudy: () -> Unit,
    val onOpenImportTriage: () -> Unit,
    val onOpenInkBreakout: () -> Unit,
    val onRefreshDocuments: () -> Unit,
    val onRefreshMissionControl: () -> Unit,
    val onReloadWebPage: () -> Unit,
    val onOpenFullWeb: () -> Unit,
    val onReturnToNativeHome: () -> Unit,
    val onOpenInNewWindow: () -> Unit,
    val onShareRouteQr: () -> Unit,
    val onToggleKeepAwake: () -> Unit,
    val onOpenWorktreeManager: () -> Unit,
    val onOpenCommandPalette: () -> Unit,
    val onOpenGlobalSearch: () -> Unit,
    val onOpenOpsConsole: () -> Unit,
    val onOpenServerSwitcher: () -> Unit,
    val onRequestStopSession: () -> Unit,
    val onToggleInspector: () -> Unit,
    val onHaptic: (NativeHapticStyle) -> Unit,
)

/** State snapshot for [TabletWideToolbar]'s surface-specific controls. */
@Immutable
data class TabletWideToolbarContextState(
    val isSidebarOpen: Boolean,
    val isInspectorOpen: Boolean,
    val isInspectorSupported: Boolean,
    val showsInspectorToggleButton: Boolean = true,
    val isLocked: Boolean,
    val isMultiWindowSupported: Boolean,
    val isKeepAwakeActive: Boolean,
    val canEnableKeepAwake: Boolean,
    val isMeetingRecording: Boolean,
    val meetingElapsedText: String,
    val isStoppingSession: Boolean,
    val availableAgentModes: List<NativeAgentModeInfo>,
    val currentAgentModeId: String?,
    val isChatConnected: Boolean,
    val canShowTerminalSummarize: Boolean,
    val isTerminalTrackpadEnabled: Boolean,
    val isTerminalSelectionModeActive: Boolean,
    val hasActiveNotesVault: Boolean,
    val canShareRouteQr: Boolean,
    val canOpenInNewWindow: Boolean,
)

/**
 * Unified 56 dp one-row toolbar across Chat, Terminal, Notes, Docs, Activity, and Full Web
 * (`PA-452`, mirroring iOS `IPadWideToolbarView`).
 *
 * - All interactive buttons enforce Material 3's >= 48x48 dp touch target floor.
 * - Standing notices (`Desktop control`, `Provider notice`, terminal `Auto-approve`, live mic,
 *   meeting recording) stay visible on every visit without pushing trailing controls off-screen.
 */
@Composable
fun TabletWideToolbar(
    titlePresentation: TabletToolbarTitlePresentation,
    capabilities: TabletToolbarCapabilities,
    attentionItems: List<TabletToolbarAttentionItem>,
    hostColorBadge: HostColorBadgeInfo?,
    state: TabletWideToolbarContextState,
    callbacks: TabletWideToolbarCallbacks,
    modifier: Modifier = Modifier,
) {
    val colors = LocalPocketColors.current
    var inspectedNotice by remember { mutableStateOf<TabletToolbarAttentionItem?>(null) }

    LaunchedEffect(state.isLocked) {
        if (state.isLocked) inspectedNotice = null
    }

    Column(
        modifier = modifier
            .fillMaxWidth()
            .background(colors.Background)
            .testTag("tabletWide.toolbar"),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(min = TabletWideLayoutPolicy.TOOLBAR_HEIGHT_DP.dp)
                .padding(horizontal = 10.dp, vertical = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            if (!state.isSidebarOpen) {
                ToolbarCircleIconButton(
                    icon = Icons.Rounded.Menu,
                    contentDescription = "Show Sidebar",
                    shortcutHint = "Ctrl+Alt+S",
                    enabled = !state.isLocked,
                    testTag = "tabletWide.toolbar.sidebarButton",
                    onClick = {
                        callbacks.onHaptic(NativeHapticStyle.LIGHT)
                        callbacks.onToggleSidebar()
                    },
                )
            }

            if (capabilities.canReturnToNativeHome && !state.isLocked) {
                ToolbarCircleIconButton(
                    icon = Icons.AutoMirrored.Rounded.ArrowBack,
                    contentDescription = "Return to Native Home",
                    shortcutHint = "Ctrl+Alt+W",
                    enabled = true,
                    testTag = "tabletWide.toolbar.returnNativeButton",
                    onClick = {
                        callbacks.onHaptic(NativeHapticStyle.LIGHT)
                        callbacks.onReturnToNativeHome()
                    },
                )
            }

            // Title & subtitle + optional host safety color badge
            val titleTooltip = titlePresentation.tooltip?.takeIf { it.isNotBlank() && !state.isLocked }
            val titleContent: @Composable () -> Unit = {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .widthIn(min = 72.dp),
                    verticalArrangement = Arrangement.spacedBy(1.dp),
                ) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Text(
                            text = titlePresentation.title,
                            style = MaterialTheme.typography.titleMedium,
                            fontWeight = FontWeight.SemiBold,
                            color = colors.Text,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier
                                .weight(1f, fill = false)
                                .semantics { heading() }
                                .testTag("tabletWide.toolbar.title"),
                        )
                        if (hostColorBadge != null && !state.isLocked) {
                            HostColorBadgePill(
                                badge = hostColorBadge,
                                isDarkSurface = colors.isDark,
                                compact = true,
                                modifier = Modifier.testTag("tabletWide.toolbar.hostColorBadge"),
                            )
                        }
                    }
                    val subtitleText = titlePresentation.subtitle
                    if (!subtitleText.isNullOrBlank() && !state.isLocked) {
                        Text(
                            text = subtitleText,
                            style = MaterialTheme.typography.labelSmall,
                            color = colors.TextDim,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.testTag("tabletWide.toolbar.subtitle"),
                        )
                    }
                }
            }
            Box(
                modifier = Modifier
                    .weight(1f)
                    .widthIn(min = 72.dp),
            ) {
                if (titleTooltip != null) {
                    DesktopTooltipBox(tooltipText = titleTooltip) {
                        titleContent()
                    }
                } else {
                    titleContent()
                }
            }

            // Always-visible standing notices & live mic / recording badges (scrollable if many compete)
            if (attentionItems.isNotEmpty() && !state.isLocked) {
                Row(
                    modifier = Modifier
                        .widthIn(max = 360.dp)
                        .horizontalScroll(rememberScrollState()),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    for (item in attentionItems) {
                        ToolbarAttentionPill(
                            item = item,
                            onClick = {
                                callbacks.onHaptic(NativeHapticStyle.LIGHT)
                                when (item.kind) {
                                    TabletToolbarAttentionKind.MEETING_RECORDING,
                                    TabletToolbarAttentionKind.MEETING_RECORDING_PAUSED,
                                    -> callbacks.onOpenMeetingRecorder()

                                    TabletToolbarAttentionKind.LIVE_VOICE_MIC ->
                                        callbacks.onOpenVoiceMode()

                                    TabletToolbarAttentionKind.AUTO_APPROVE,
                                    TabletToolbarAttentionKind.EDITS_AUTO_APPROVED,
                                    TabletToolbarAttentionKind.DESKTOP_CONTROL,
                                    TabletToolbarAttentionKind.PROVIDER_NOTICE,
                                    -> inspectedNotice = item
                                }
                            },
                        )
                    }
                }
            }

            // Trailing controls: New menu, Diff + More pill, Inspector toggle (>= 48x48 dp targets)
            if (!state.isLocked) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    ToolbarNewMenuButton(
                        isMeetingRecording = state.isMeetingRecording,
                        meetingElapsedText = state.meetingElapsedText,
                        callbacks = callbacks,
                    )

                    ToolbarDiffAndMoreCapsule(
                        capabilities = capabilities,
                        state = state,
                        callbacks = callbacks,
                    )

                    if (state.showsInspectorToggleButton && state.isInspectorSupported) {
                        ToolbarCircleIconButton(
                            icon = Icons.AutoMirrored.Rounded.ViewSidebar,
                            contentDescription = if (state.isInspectorOpen) "Hide Inspector" else "Show Inspector",
                            shortcutHint = "Ctrl+Alt+I",
                            stateDescriptionText = if (state.isInspectorOpen) "Open" else "Closed",
                            enabled = true,
                            isActive = state.isInspectorOpen,
                            testTag = "tabletWide.toolbar.inspectorButton",
                            onClick = {
                                callbacks.onHaptic(NativeHapticStyle.SELECTION)
                                callbacks.onToggleInspector()
                            },
                        )
                    }
                }
            }
        }
        HorizontalDivider(color = colors.Border)
    }

    val activeNotice = inspectedNotice
    if (activeNotice != null && !state.isLocked) {
        val tint = if (activeNotice.tone == TabletToolbarAttentionTone.RED) colors.Danger else colors.Warn
        AlertDialog(
            onDismissRequest = { inspectedNotice = null },
            icon = {
                Icon(
                    imageVector = attentionIconFor(activeNotice.kind),
                    contentDescription = null,
                    tint = tint,
                )
            },
            title = {
                Text(
                    text = activeNotice.label,
                    color = colors.Text,
                    fontWeight = FontWeight.SemiBold,
                )
            },
            text = {
                Text(
                    text = activeNotice.detail,
                    style = MaterialTheme.typography.bodyMedium,
                    color = colors.Text,
                )
            },
            confirmButton = {
                TextButton(onClick = { inspectedNotice = null }) {
                    Text("Close", color = colors.Accent)
                }
            },
        )
    }
}

@Composable
private fun ToolbarCircleIconButton(
    icon: androidx.compose.ui.graphics.vector.ImageVector,
    contentDescription: String,
    enabled: Boolean,
    shortcutHint: String? = null,
    stateDescriptionText: String? = null,
    isActive: Boolean = false,
    testTag: String,
    onClick: () -> Unit,
) {
    val colors = LocalPocketColors.current
    val fill = if (isActive) colors.Accent.copy(alpha = if (colors.isDark) 0.24f else 0.14f) else colors.Elevated
    val stroke = if (isActive) colors.Accent.copy(alpha = 0.45f) else colors.Border
    val iconTint = when {
        !enabled -> colors.TextDim.copy(alpha = 0.45f)
        isActive -> colors.Accent
        else -> colors.Text
    }

    DesktopTooltipBox(
        tooltipText = contentDescription,
        shortcutHint = shortcutHint,
    ) {
        Surface(
            shape = CircleShape,
            color = fill,
            border = BorderStroke(1.dp, stroke),
            modifier = Modifier
                .size(TabletWideLayoutPolicy.MIN_TAP_TARGET_DP.dp)
                .clip(CircleShape)
                .pocketHoverAndFocusRing(shape = CircleShape, isDarkSurface = colors.isDark, enabled = enabled)
                .clickable(enabled = enabled, role = Role.Button, onClick = onClick)
                .testTag(testTag)
                .semantics {
                    this.contentDescription = contentDescription
                    if (!stateDescriptionText.isNullOrBlank()) {
                        this.stateDescription = stateDescriptionText
                    }
                },
        ) {
            Box(contentAlignment = Alignment.Center) {
                Icon(
                    imageVector = icon,
                    contentDescription = null,
                    tint = iconTint,
                    modifier = Modifier.size(20.dp),
                )
            }
        }
    }
}

@Composable
private fun ToolbarAttentionPill(
    item: TabletToolbarAttentionItem,
    onClick: () -> Unit,
) {
    val colors = LocalPocketColors.current
    val tint = if (item.tone == TabletToolbarAttentionTone.RED) colors.Danger else colors.Warn

    DesktopTooltipBox(tooltipText = item.tooltip) {
        Box(
            contentAlignment = Alignment.Center,
            modifier = Modifier
                .heightIn(min = TabletWideLayoutPolicy.MIN_TAP_TARGET_DP.dp)
                .clip(CircleShape)
                .pocketHoverAndFocusRing(shape = CircleShape, isDarkSurface = colors.isDark)
                .clickable(role = Role.Button, onClick = onClick)
                .testTag("tabletWide.toolbar.attention.${item.id}")
                .semantics {
                    contentDescription = "${item.label}: ${item.detail}"
                    if (item.kind.isLiveAudio) {
                        liveRegion = LiveRegionMode.Polite
                    }
                },
        ) {
            Surface(
                shape = CircleShape,
                color = tint.copy(alpha = if (colors.isDark) 0.20f else 0.14f),
                border = BorderStroke(0.75.dp, tint.copy(alpha = 0.40f)),
            ) {
                Row(
                    modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(5.dp),
                ) {
                    Icon(
                        imageVector = attentionIconFor(item.kind),
                        contentDescription = null,
                        tint = tint,
                        modifier = Modifier.size(14.dp),
                    )
                    Text(
                        text = item.label,
                        fontSize = 12.sp,
                        fontWeight = FontWeight.SemiBold,
                        color = tint,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
        }
    }
}

@Composable
private fun ToolbarNewMenuButton(
    isMeetingRecording: Boolean,
    meetingElapsedText: String,
    callbacks: TabletWideToolbarCallbacks,
) {
    val colors = LocalPocketColors.current
    var expanded by remember { mutableStateOf(false) }

    Box {
        ToolbarCircleIconButton(
            icon = Icons.Rounded.EditNote,
            contentDescription = "New Session, Chat, Quick Capture, or Voice",
            shortcutHint = "Ctrl+Shift+N",
            enabled = true,
            testTag = "tabletWide.toolbar.newMenu",
            onClick = {
                callbacks.onHaptic(NativeHapticStyle.LIGHT)
                expanded = true
            },
        )
        DropdownMenu(
            expanded = expanded,
            onDismissRequest = { expanded = false },
            containerColor = colors.Background,
            modifier = Modifier.testTag("tabletWide.toolbar.newDropdown"),
        ) {
            DropdownMenuItem(
                leadingIcon = { Icon(Icons.Rounded.Terminal, contentDescription = null, tint = colors.Text) },
                text = { Text("New Coding Session…", color = colors.Text) },
                onClick = {
                    expanded = false
                    callbacks.onHaptic(NativeHapticStyle.LIGHT)
                    callbacks.onNewCodingSession()
                },
            )
            DropdownMenuItem(
                leadingIcon = { Icon(Icons.Rounded.AutoAwesome, contentDescription = null, tint = colors.Text) },
                text = { Text("New Pocket Agent Chat…", color = colors.Text) },
                onClick = {
                    expanded = false
                    callbacks.onHaptic(NativeHapticStyle.LIGHT)
                    callbacks.onNewPocketAgentChat()
                },
            )
            HorizontalDivider(color = colors.Border)
            DropdownMenuItem(
                leadingIcon = { Icon(Icons.Rounded.EditNote, contentDescription = null, tint = colors.Text) },
                text = { Text("Quick Capture…", color = colors.Text) },
                onClick = {
                    expanded = false
                    callbacks.onHaptic(NativeHapticStyle.LIGHT)
                    callbacks.onOpenQuickCapture()
                },
            )
            DropdownMenuItem(
                leadingIcon = { Icon(Icons.Rounded.GraphicEq, contentDescription = null, tint = colors.Text) },
                text = { Text("Voice Mode…", color = colors.Text) },
                onClick = {
                    expanded = false
                    callbacks.onHaptic(NativeHapticStyle.LIGHT)
                    callbacks.onOpenVoiceMode()
                },
            )
            DropdownMenuItem(
                leadingIcon = {
                    Icon(
                        imageVector = if (isMeetingRecording) Icons.Rounded.FiberManualRecord else Icons.Rounded.Mic,
                        contentDescription = null,
                        tint = if (isMeetingRecording) colors.Danger else colors.Text,
                    )
                },
                text = {
                    Text(
                        text = if (isMeetingRecording) "Meeting Recorder ($meetingElapsedText)…" else "Meeting Recorder…",
                        color = colors.Text,
                    )
                },
                onClick = {
                    expanded = false
                    callbacks.onHaptic(NativeHapticStyle.LIGHT)
                    callbacks.onOpenMeetingRecorder()
                },
            )
        }
    }
}

@Composable
private fun ToolbarDiffAndMoreCapsule(
    capabilities: TabletToolbarCapabilities,
    state: TabletWideToolbarContextState,
    callbacks: TabletWideToolbarCallbacks,
) {
    val colors = LocalPocketColors.current
    var showMoreMenu by remember { mutableStateOf(false) }
    var showModeSubmenu by remember { mutableStateOf(false) }

    Surface(
        shape = CircleShape,
        color = colors.Elevated,
        border = BorderStroke(1.dp, colors.Border),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            DesktopTooltipBox(
                tooltipText = if (capabilities.canShowDiff) "View Git Diff" else "Diff unavailable",
                shortcutHint = if (capabilities.canShowDiff) "Ctrl+Shift+D" else null,
            ) {
                Box(
                    contentAlignment = Alignment.Center,
                    modifier = Modifier
                        .size(TabletWideLayoutPolicy.MIN_TAP_TARGET_DP.dp)
                        .clip(CircleShape)
                        .pocketHoverAndFocusRing(
                            shape = CircleShape,
                            isDarkSurface = colors.isDark,
                            enabled = capabilities.canShowDiff,
                        )
                        .clickable(enabled = capabilities.canShowDiff, role = Role.Button) {
                            callbacks.onHaptic(NativeHapticStyle.LIGHT)
                            callbacks.onOpenDiff()
                        }
                        .testTag("tabletWide.toolbar.diffButton")
                        .semantics {
                            contentDescription = if (capabilities.canShowDiff) "View Git Diff" else "Diff unavailable"
                        },
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Difference,
                        contentDescription = null,
                        tint = if (capabilities.canShowDiff) colors.Text else colors.TextDim.copy(alpha = 0.45f),
                        modifier = Modifier.size(20.dp),
                    )
                }
            }

            VerticalDivider(
                modifier = Modifier.height(22.dp),
                color = colors.BorderStrong,
            )

            Box {
                DesktopTooltipBox(tooltipText = "More actions") {
                    Box(
                        contentAlignment = Alignment.Center,
                        modifier = Modifier
                            .size(TabletWideLayoutPolicy.MIN_TAP_TARGET_DP.dp)
                            .clip(CircleShape)
                            .pocketHoverAndFocusRing(shape = CircleShape, isDarkSurface = colors.isDark)
                            .clickable(role = Role.Button) {
                                callbacks.onHaptic(NativeHapticStyle.LIGHT)
                                showMoreMenu = true
                            }
                            .testTag("tabletWide.toolbar.moreButton")
                            .semantics { contentDescription = "More actions" },
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.MoreHoriz,
                            contentDescription = null,
                            tint = colors.Text,
                            modifier = Modifier.size(20.dp),
                        )
                    }
                }

                ToolbarMoreDropdownMenu(
                    expanded = showMoreMenu,
                    capabilities = capabilities,
                    state = state,
                    callbacks = callbacks,
                    onOpenModePicker = {
                        showMoreMenu = false
                        showModeSubmenu = true
                    },
                    onDismiss = { showMoreMenu = false },
                )

                DropdownMenu(
                    expanded = showModeSubmenu && state.availableAgentModes.isNotEmpty(),
                    onDismissRequest = { showModeSubmenu = false },
                    containerColor = colors.Background,
                ) {
                    for (mode in state.availableAgentModes) {
                        val isCurrent = mode.id == state.currentAgentModeId
                        DropdownMenuItem(
                            leadingIcon = if (isCurrent) {
                                { Icon(Icons.Rounded.Check, contentDescription = null, tint = colors.Accent) }
                            } else {
                                null
                            },
                            text = { Text(mode.name, color = colors.Text) },
                            enabled = state.isChatConnected,
                            onClick = {
                                showModeSubmenu = false
                                callbacks.onSelectAgentMode(mode.id)
                            },
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun ToolbarMoreDropdownMenu(
    expanded: Boolean,
    capabilities: TabletToolbarCapabilities,
    state: TabletWideToolbarContextState,
    callbacks: TabletWideToolbarCallbacks,
    onOpenModePicker: () -> Unit,
    onDismiss: () -> Unit,
) {
    val colors = LocalPocketColors.current
    val surface = capabilities.surface
    val isChatSurface = surface == TabletToolbarSurfaceKind.CODING_SESSION ||
        surface == TabletToolbarSurfaceKind.PLANNER_CHAT ||
        surface == TabletToolbarSurfaceKind.CONVERSATION
    val hasModeSubmenu = surface == TabletToolbarSurfaceKind.CODING_SESSION && state.availableAgentModes.isNotEmpty()
    val hasViewSpecificItems = capabilities.canBrowseFiles ||
        capabilities.canShowArtifacts ||
        capabilities.sharedBrowser != null ||
        capabilities.parentChatId != null ||
        hasModeSubmenu ||
        isChatSurface ||
        surface == TabletToolbarSurfaceKind.TERMINAL ||
        (surface == TabletToolbarSurfaceKind.NOTES && state.hasActiveNotesVault) ||
        surface == TabletToolbarSurfaceKind.DOC_WORKSPACE ||
        surface == TabletToolbarSurfaceKind.MISSION_CONTROL ||
        surface == TabletToolbarSurfaceKind.FULL_WEB

    DropdownMenu(
        expanded = expanded,
        onDismissRequest = onDismiss,
        containerColor = colors.Background,
        modifier = Modifier.testTag("tabletWide.toolbar.moreDropdown"),
    ) {
        if (capabilities.canBrowseFiles) {
            DropdownMenuItem(
                leadingIcon = { Icon(Icons.Rounded.Folder, contentDescription = null, tint = colors.Text) },
                text = { Text("Browse Files…", color = colors.Text) },
                onClick = { onDismiss(); callbacks.onBrowseFiles() },
            )
        }
        if (capabilities.canShowArtifacts) {
            val label = if (capabilities.safeArtifactsCount > 0) {
                "View Artifacts (${capabilities.safeArtifactsCount})…"
            } else {
                "View Artifacts…"
            }
            DropdownMenuItem(
                leadingIcon = { Icon(Icons.Rounded.Description, contentDescription = null, tint = colors.Text) },
                text = { Text(label, color = colors.Text) },
                onClick = { onDismiss(); callbacks.onViewArtifacts() },
            )
        }
        capabilities.sharedBrowser?.let { browser ->
            DropdownMenuItem(
                leadingIcon = { Icon(Icons.Rounded.Language, contentDescription = null, tint = colors.Text) },
                text = {
                    Text(
                        if (browser.isRunning) "Open Shared Browser (Running)" else "Open Shared Browser",
                        color = colors.Text,
                    )
                },
                onClick = { onDismiss(); callbacks.onOpenSharedBrowser(browser) },
            )
        }
        capabilities.parentChatId?.let { parentId ->
            DropdownMenuItem(
                leadingIcon = { Icon(Icons.AutoMirrored.Rounded.ArrowBack, contentDescription = null, tint = colors.Text) },
                text = { Text("Open Parent Chat", color = colors.Text) },
                onClick = { onDismiss(); callbacks.onOpenParentChat(parentId) },
            )
        }
        if (hasModeSubmenu) {
            DropdownMenuItem(
                leadingIcon = { Icon(Icons.Rounded.Tune, contentDescription = null, tint = colors.Text) },
                text = { Text("Agent Mode…", color = colors.Text) },
                onClick = onOpenModePicker,
            )
        }
        if (isChatSurface) {
            DropdownMenuItem(
                leadingIcon = { Icon(Icons.Rounded.ContentCopy, contentDescription = null, tint = colors.Text) },
                text = { Text("Copy Conversation as Markdown", color = colors.Text) },
                onClick = { onDismiss(); callbacks.onCopyConversationMarkdown() },
            )
            DropdownMenuItem(
                leadingIcon = { Icon(Icons.Rounded.Download, contentDescription = null, tint = colors.Text) },
                text = { Text("Export Conversation as Markdown…", color = colors.Text) },
                onClick = { onDismiss(); callbacks.onExportConversationMarkdown() },
            )
        }
        when (surface) {
            TabletToolbarSurfaceKind.TERMINAL -> {
                DropdownMenuItem(
                    leadingIcon = { Icon(Icons.Rounded.SelectAll, contentDescription = null, tint = colors.Text) },
                    text = {
                        Text(
                            if (state.isTerminalSelectionModeActive) "Done Selecting Text" else "Select Terminal Text",
                            color = colors.Text,
                        )
                    },
                    onClick = { onDismiss(); callbacks.onToggleTerminalSelect() },
                )
                DropdownMenuItem(
                    leadingIcon = { Icon(Icons.Rounded.TouchApp, contentDescription = null, tint = colors.Text) },
                    text = {
                        Text(
                            if (state.isTerminalTrackpadEnabled) "Touch Trackpad (On)" else "Touch Trackpad",
                            color = colors.Text,
                        )
                    },
                    onClick = { onDismiss(); callbacks.onToggleTerminalTrackpad() },
                )
                DropdownMenuItem(
                    leadingIcon = { Icon(Icons.Rounded.Tune, contentDescription = null, tint = colors.Text) },
                    text = { Text("Edit Command Macros…", color = colors.Text) },
                    onClick = { onDismiss(); callbacks.onOpenTerminalMacros() },
                )
                if (state.canShowTerminalSummarize) {
                    DropdownMenuItem(
                        leadingIcon = { Icon(Icons.Rounded.AutoAwesome, contentDescription = null, tint = colors.Text) },
                        text = { Text("Summarize Terminal Log…", color = colors.Text) },
                        onClick = { onDismiss(); callbacks.onSummarizeTerminalLog() },
                    )
                }
            }

            TabletToolbarSurfaceKind.NOTES -> if (state.hasActiveNotesVault) {
                DropdownMenuItem(
                    leadingIcon = { Icon(Icons.AutoMirrored.Rounded.ViewSidebar, contentDescription = null, tint = colors.Text) },
                    text = { Text("Toggle Vault Sidebar", color = colors.Text) },
                    onClick = { onDismiss(); callbacks.onToggleNotesTree() },
                )
                DropdownMenuItem(
                    leadingIcon = { Icon(Icons.Rounded.Style, contentDescription = null, tint = colors.Text) },
                    text = { Text("Flashcard Study…", color = colors.Text) },
                    onClick = { onDismiss(); callbacks.onStartFlashcardStudy() },
                )
                DropdownMenuItem(
                    leadingIcon = { Icon(Icons.Rounded.Inbox, contentDescription = null, tint = colors.Text) },
                    text = { Text("Import Triage…", color = colors.Text) },
                    onClick = { onDismiss(); callbacks.onOpenImportTriage() },
                )
                DropdownMenuItem(
                    leadingIcon = { Icon(Icons.Rounded.Draw, contentDescription = null, tint = colors.Text) },
                    text = { Text("Open Ink Breakout", color = colors.Text) },
                    onClick = { onDismiss(); callbacks.onOpenInkBreakout() },
                )
            }

            TabletToolbarSurfaceKind.DOC_WORKSPACE -> {
                DropdownMenuItem(
                    leadingIcon = { Icon(Icons.Rounded.Refresh, contentDescription = null, tint = colors.Text) },
                    text = { Text("Refresh Documents", color = colors.Text) },
                    onClick = { onDismiss(); callbacks.onRefreshDocuments() },
                )
            }

            TabletToolbarSurfaceKind.MISSION_CONTROL -> {
                DropdownMenuItem(
                    leadingIcon = { Icon(Icons.Rounded.Refresh, contentDescription = null, tint = colors.Text) },
                    text = { Text("Refresh Activity", color = colors.Text) },
                    onClick = { onDismiss(); callbacks.onRefreshMissionControl() },
                )
            }

            TabletToolbarSurfaceKind.FULL_WEB -> {
                DropdownMenuItem(
                    leadingIcon = { Icon(Icons.Rounded.Refresh, contentDescription = null, tint = colors.Text) },
                    text = { Text("Reload Page", color = colors.Text) },
                    onClick = { onDismiss(); callbacks.onReloadWebPage() },
                )
            }

            else -> Unit
        }

        if (hasViewSpecificItems) {
            HorizontalDivider(color = colors.Border)
        }

        if (capabilities.canOpenFullWeb) {
            DropdownMenuItem(
                leadingIcon = { Icon(Icons.Rounded.Language, contentDescription = null, tint = colors.Text) },
                text = {
                    Text(
                        if (surface == TabletToolbarSurfaceKind.TERMINAL) "Open in Web Terminal" else "Open in Full Web",
                        color = colors.Text,
                    )
                },
                onClick = { onDismiss(); callbacks.onOpenFullWeb() },
            )
        } else if (capabilities.canReturnToNativeHome) {
            DropdownMenuItem(
                leadingIcon = { Icon(Icons.AutoMirrored.Rounded.ArrowBack, contentDescription = null, tint = colors.Text) },
                text = { Text("Return to Native Home", color = colors.Text) },
                onClick = { onDismiss(); callbacks.onReturnToNativeHome() },
            )
        }

        if (state.isMultiWindowSupported && state.canOpenInNewWindow) {
            DropdownMenuItem(
                leadingIcon = { Icon(Icons.AutoMirrored.Rounded.OpenInNew, contentDescription = null, tint = colors.Text) },
                text = { Text("Open in New Window", color = colors.Text) },
                onClick = { onDismiss(); callbacks.onOpenInNewWindow() },
            )
        }

        if (state.canShareRouteQr) {
            DropdownMenuItem(
                leadingIcon = { Icon(Icons.Rounded.QrCode2, contentDescription = null, tint = colors.Text) },
                text = { Text("Share View as QR…", color = colors.Text) },
                onClick = { onDismiss(); callbacks.onShareRouteQr() },
            )
        }

        DropdownMenuItem(
            leadingIcon = {
                Icon(
                    imageVector = if (state.isKeepAwakeActive) Icons.Rounded.Check else Icons.Rounded.WbSunny,
                    contentDescription = null,
                    tint = if (state.isKeepAwakeActive) colors.Accent else colors.Text,
                )
            },
            text = {
                Text(
                    if (state.isKeepAwakeActive) "Keep Screen Awake (On)" else "Keep Screen Awake",
                    color = colors.Text,
                )
            },
            enabled = state.canEnableKeepAwake,
            onClick = { onDismiss(); callbacks.onToggleKeepAwake() },
        )

        DropdownMenuItem(
            leadingIcon = { Icon(Icons.Rounded.AccountTree, contentDescription = null, tint = colors.Text) },
            text = { Text("Git Worktrees…", color = colors.Text) },
            onClick = { onDismiss(); callbacks.onOpenWorktreeManager() },
        )

        HorizontalDivider(color = colors.Border)

        DropdownMenuItem(
            leadingIcon = { Icon(Icons.Rounded.Search, contentDescription = null, tint = colors.Text) },
            text = { Text("Command Palette…", color = colors.Text) },
            onClick = { onDismiss(); callbacks.onOpenCommandPalette() },
        )
        DropdownMenuItem(
            leadingIcon = { Icon(Icons.Rounded.Search, contentDescription = null, tint = colors.Text) },
            text = { Text("Global Search…", color = colors.Text) },
            onClick = { onDismiss(); callbacks.onOpenGlobalSearch() },
        )
        DropdownMenuItem(
            leadingIcon = { Icon(Icons.Rounded.Schedule, contentDescription = null, tint = colors.Text) },
            text = { Text("Ops Console…", color = colors.Text) },
            onClick = { onDismiss(); callbacks.onOpenOpsConsole() },
        )
        DropdownMenuItem(
            leadingIcon = { Icon(Icons.Rounded.Dns, contentDescription = null, tint = colors.Text) },
            text = { Text("Servers & Settings…", color = colors.Text) },
            onClick = { onDismiss(); callbacks.onOpenServerSwitcher() },
        )

        if (capabilities.canStopSession) {
            HorizontalDivider(color = colors.Border)
            DropdownMenuItem(
                leadingIcon = { Icon(Icons.Rounded.StopCircle, contentDescription = null, tint = colors.Danger) },
                text = { Text(capabilities.stopSessionLabel, color = colors.Danger, fontWeight = FontWeight.Medium) },
                enabled = !state.isStoppingSession,
                onClick = { onDismiss(); callbacks.onRequestStopSession() },
            )
        }
    }
}

private fun attentionIconFor(kind: TabletToolbarAttentionKind) = when (kind) {
    TabletToolbarAttentionKind.AUTO_APPROVE,
    TabletToolbarAttentionKind.EDITS_AUTO_APPROVED,
    -> Icons.Rounded.Shield

    TabletToolbarAttentionKind.DESKTOP_CONTROL -> Icons.Rounded.Computer
    TabletToolbarAttentionKind.PROVIDER_NOTICE -> Icons.Rounded.Info
    TabletToolbarAttentionKind.LIVE_VOICE_MIC -> Icons.Rounded.Mic
    TabletToolbarAttentionKind.MEETING_RECORDING -> Icons.Rounded.FiberManualRecord
    TabletToolbarAttentionKind.MEETING_RECORDING_PAUSED -> Icons.Rounded.PauseCircle
}
