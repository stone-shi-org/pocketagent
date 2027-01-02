package com.shifamily.pocketagent.ui.tablet

import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.Chat
import androidx.compose.material.icons.automirrored.rounded.MenuBook
import androidx.compose.material.icons.automirrored.rounded.OpenInNew
import androidx.compose.material.icons.rounded.AccountTree
import androidx.compose.material.icons.rounded.Add
import androidx.compose.material.icons.rounded.ChevronRight
import androidx.compose.material.icons.rounded.Description
import androidx.compose.material.icons.rounded.Difference
import androidx.compose.material.icons.rounded.Draw
import androidx.compose.material.icons.rounded.ExpandMore
import androidx.compose.material.icons.rounded.Folder
import androidx.compose.material.icons.rounded.FolderOpen
import androidx.compose.material.icons.rounded.Inbox
import androidx.compose.material.icons.rounded.Language
import androidx.compose.material.icons.rounded.PushPin
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material.icons.rounded.Shield
import androidx.compose.material.icons.rounded.SmartToy
import androidx.compose.material.icons.rounded.StopCircle
import androidx.compose.material.icons.rounded.Style
import androidx.compose.material.icons.rounded.Tab
import androidx.compose.material.icons.rounded.Terminal
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.SwipeToDismissBox
import androidx.compose.material3.SwipeToDismissBoxValue
import androidx.compose.material3.Text
import androidx.compose.material3.rememberSwipeToDismissBoxState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.shifamily.pocketagent.core.DiffViewerSessionTransport
import com.shifamily.pocketagent.core.FastPathTargetSelection
import com.shifamily.pocketagent.core.FileBrowserOpenRequest
import com.shifamily.pocketagent.core.FleetPlannerChatItem
import com.shifamily.pocketagent.core.FleetProjectChatRef
import com.shifamily.pocketagent.core.FleetProjectItem
import com.shifamily.pocketagent.core.FleetSessionItem
import com.shifamily.pocketagent.core.FleetVaultItem
import com.shifamily.pocketagent.core.NativeDocWorkspace
import com.shifamily.pocketagent.core.NativeHapticStyle
import com.shifamily.pocketagent.core.NativeSessionLaunchKind
import com.shifamily.pocketagent.core.TabletSidebarRowFormatter
import com.shifamily.pocketagent.core.TabletSidebarTrailingDot
import com.shifamily.pocketagent.core.TabletWideLayoutPolicy
import com.shifamily.pocketagent.core.WebViewHandoffReason
import com.shifamily.pocketagent.ui.chrome.NativeChatStatusDot
import com.shifamily.pocketagent.ui.chrome.pocketSecondaryClick
import com.shifamily.pocketagent.ui.theme.LocalPocketColors
import com.shifamily.pocketagent.ui.theme.pocketHoverAndFocusRing

/**
 * Quiet one-line sidebar row primitive (`>= 48 dp` touch target, rounded highlight when
 * selected, mouse hover/focus ring, long-press + right-click context menu trigger).
 */
@OptIn(ExperimentalFoundationApi::class)
@Composable
internal fun TabletSidebarRowSurface(
    isSelected: Boolean,
    accessibilityLabel: String,
    testTag: String,
    enabled: Boolean = true,
    indent: Dp = 0.dp,
    onClick: () -> Unit,
    onDoubleClick: (() -> Unit)? = null,
    onContextMenu: (() -> Unit)? = null,
    content: @Composable RowScope.() -> Unit,
) {
    val colors = LocalPocketColors.current
    val shape = RoundedCornerShape(10.dp)
    val bg = if (isSelected) colors.SelectedRow else Color.Transparent

    Box(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 8.dp, vertical = 1.dp),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(min = TabletWideLayoutPolicy.MIN_TAP_TARGET_DP.dp)
                .clip(shape)
                .background(bg, shape)
                .pocketHoverAndFocusRing(
                    shape = shape,
                    isDarkSurface = colors.isDark,
                    enabled = enabled,
                )
                .then(
                    if (onContextMenu != null || onDoubleClick != null) {
                        Modifier
                            .then(
                                if (onContextMenu != null) {
                                    Modifier.pocketSecondaryClick(enabled = enabled, onSecondaryClick = onContextMenu)
                                } else {
                                    Modifier
                                },
                            )
                            .combinedClickable(
                                enabled = enabled,
                                role = Role.Button,
                                onClick = onClick,
                                onDoubleClick = onDoubleClick,
                                onLongClick = onContextMenu,
                            )
                    } else {
                        Modifier.clickable(enabled = enabled, role = Role.Button, onClick = onClick)
                    },
                )
                .padding(start = 10.dp + indent, end = 10.dp, top = 6.dp, bottom = 6.dp)
                .testTag(testTag)
                .semantics(mergeDescendants = true) {
                    contentDescription = accessibilityLabel
                    selected = isSelected
                },
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
            content = content,
        )
    }
}

/**
 * At most ONE trailing indicator dot per row, unified with Web's 4-state pulsing scheme (`PA-463`):
 * orange pulsing (`APPROVAL`) > blue pulsing (`RUNNING`) > green pulsing (`UNREAD`) > yellow steady (`IDLE`).
 * Semantics are merged onto the enclosing row via `dot.accessibilityLabel`.
 */
@Composable
internal fun TabletSidebarTrailingDotView(dot: TabletSidebarTrailingDot) {
    NativeChatStatusDot(
        state = dot,
        size = 8.dp,
        includeSemantics = false,
    )
}

@Composable
internal fun TabletSidebarQuietPinIcon() {
    Icon(
        imageVector = Icons.Rounded.PushPin,
        contentDescription = null,
        tint = LocalPocketColors.current.TextDim,
        modifier = Modifier.size(13.dp),
    )
}

@Composable
internal fun TabletSidebarQuietAutoApproveShield(contentDescription: String = "Auto-approve enabled") {
    Icon(
        imageVector = Icons.Rounded.Shield,
        contentDescription = contentDescription,
        tint = LocalPocketColors.current.Warn,
        modifier = Modifier.size(14.dp),
    )
}

@Composable
internal fun TabletSidebarSectionHeader(
    title: String,
    expanded: Boolean,
    showAutoApproveShield: Boolean = false,
    testTag: String,
    onToggle: () -> Unit,
) {
    val colors = LocalPocketColors.current
    val shape = RoundedCornerShape(8.dp)
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(start = 8.dp, end = 8.dp, top = 10.dp, bottom = 2.dp)
            .heightIn(min = TabletWideLayoutPolicy.MIN_TAP_TARGET_DP.dp)
            .clip(shape)
            .pocketHoverAndFocusRing(shape = shape, isDarkSurface = colors.isDark)
            .clickable(role = Role.Button, onClick = onToggle)
            .padding(horizontal = 10.dp, vertical = 6.dp)
            .testTag(testTag)
            .semantics(mergeDescendants = true) {
                heading()
                contentDescription = "$title, ${if (expanded) "Expanded" else "Collapsed"}"
            },
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Text(
            text = title,
            style = MaterialTheme.typography.labelMedium,
            fontWeight = FontWeight.Medium,
            color = colors.TextDim,
            maxLines = 1,
            modifier = Modifier.weight(1f),
        )
        if (showAutoApproveShield) {
            TabletSidebarQuietAutoApproveShield("Auto-approve enabled for $title")
        }
        if (!expanded) {
            Icon(
                imageVector = Icons.Rounded.ChevronRight,
                contentDescription = null,
                tint = colors.TextDim,
                modifier = Modifier.size(16.dp),
            )
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun TabletSidebarSwipeableRow(
    enabled: Boolean,
    startLabel: String? = null,
    startTint: Color = LocalPocketColors.current.Accent,
    onSwipeStartToEnd: (() -> Unit)? = null,
    endLabel: String? = null,
    endTint: Color = LocalPocketColors.current.Danger,
    onSwipeEndToStart: (() -> Unit)? = null,
    content: @Composable () -> Unit,
) {
    if (!enabled || (onSwipeStartToEnd == null && onSwipeEndToStart == null)) {
        content()
        return
    }
    val swipeState = rememberSwipeToDismissBoxState(
        confirmValueChange = { value ->
            when (value) {
                SwipeToDismissBoxValue.StartToEnd -> onSwipeStartToEnd?.invoke()
                SwipeToDismissBoxValue.EndToStart -> onSwipeEndToStart?.invoke()
                SwipeToDismissBoxValue.Settled -> Unit
            }
            false // Action-only swipe; snap back immediately without dismissing the row.
        },
    )
    SwipeToDismissBox(
        state = swipeState,
        enableDismissFromStartToEnd = onSwipeStartToEnd != null,
        enableDismissFromEndToStart = onSwipeEndToStart != null,
        backgroundContent = {
            val dir = swipeState.dismissDirection
            if (dir == SwipeToDismissBoxValue.Settled) {
                Box(modifier = Modifier.fillMaxSize())
                return@SwipeToDismissBox
            }
            val bg = when (dir) {
                SwipeToDismissBoxValue.StartToEnd -> startTint.copy(alpha = 0.16f)
                SwipeToDismissBoxValue.EndToStart -> endTint.copy(alpha = 0.16f)
                SwipeToDismissBoxValue.Settled -> Color.Transparent
            }
            val align = if (dir == SwipeToDismissBoxValue.StartToEnd) Alignment.CenterStart else Alignment.CenterEnd
            val label = if (dir == SwipeToDismissBoxValue.StartToEnd) startLabel else endLabel
            val fg = if (dir == SwipeToDismissBoxValue.StartToEnd) startTint else endTint
            Box(
                contentAlignment = align,
                modifier = Modifier
                    .fillMaxSize()
                    .padding(horizontal = 8.dp, vertical = 1.dp)
                    .clip(RoundedCornerShape(10.dp))
                    .background(bg)
                    .padding(horizontal = 16.dp),
            ) {
                if (!label.isNullOrBlank()) {
                    Text(
                        text = label,
                        style = MaterialTheme.typography.labelMedium,
                        fontWeight = FontWeight.SemiBold,
                        color = fg,
                    )
                }
            }
        },
        content = { content() },
    )
}

@Composable
internal fun TabletSidebarPlannerChatRow(
    chat: FleetPlannerChatItem,
    isSelected: Boolean,
    showAutoApproveShield: Boolean,
    hasPendingApprovalOverride: Boolean,
    isLocked: Boolean,
    isMultiWindowSupported: Boolean,
    indent: Dp = 0.dp,
    callbacks: TabletWideSidebarCallbacks,
) {
    val colors = LocalPocketColors.current
    val target = chat.nativeChatTarget
    val dot = TabletSidebarTrailingDot.forPlannerChat(chat, hasPendingApprovalOverride)
    var showMenu by remember { mutableStateOf(false) }

    val a11y = listOfNotNull(
        chat.displayTitle,
        "Pocket Agent",
        if (chat.pinned) "Pinned" else null,
        if (showAutoApproveShield) "Auto-approve enabled" else null,
        dot.accessibilityLabel,
    ).joinToString(", ")

    Box {
        TabletSidebarSwipeableRow(
            enabled = !isLocked,
            startLabel = if (chat.pinned) "Unpin" else "Pin",
            startTint = colors.Accent,
            onSwipeStartToEnd = {
                callbacks.onHaptic(NativeHapticStyle.SELECTION)
                callbacks.onTogglePinPlannerChat(chat)
            },
            endLabel = "Full View",
            endTint = colors.Accent,
            onSwipeEndToStart = {
                callbacks.onHaptic(NativeHapticStyle.LIGHT)
                callbacks.onOpenWebRoute(chat.hashRoute, WebViewHandoffReason.FULL_WEB_VIEW)
            },
        ) {
            TabletSidebarRowSurface(
                isSelected = isSelected,
                accessibilityLabel = a11y,
                testTag = "tabletWide.sidebar.planner.${chat.chatId}",
                enabled = !isLocked,
                indent = indent,
                onClick = {
                    callbacks.onHaptic(NativeHapticStyle.SELECTION)
                    callbacks.onSelectTarget(target)
                },
                onDoubleClick = {
                    callbacks.onHaptic(NativeHapticStyle.SELECTION)
                    callbacks.onOpenTargetInNewTab(target)
                },
                onContextMenu = {
                    callbacks.onHaptic(NativeHapticStyle.LIGHT)
                    showMenu = true
                },
            ) {
                Icon(
                    imageVector = Icons.Rounded.SmartToy,
                    contentDescription = null,
                    tint = colors.Accent,
                    modifier = Modifier.size(18.dp),
                )
                Text(
                    text = chat.displayTitle,
                    style = MaterialTheme.typography.bodyMedium,
                    color = colors.Text,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                if (chat.pinned) TabletSidebarQuietPinIcon()
                if (showAutoApproveShield) TabletSidebarQuietAutoApproveShield()
                TabletSidebarTrailingDotView(dot)
            }
        }

        DropdownMenu(
            expanded = showMenu && !isLocked,
            onDismissRequest = { showMenu = false },
            containerColor = colors.Background,
        ) {
            DropdownMenuItem(
                leadingIcon = { Icon(Icons.AutoMirrored.Rounded.Chat, contentDescription = null, tint = colors.Text) },
                text = { Text("Open Native Chat", color = colors.Text) },
                onClick = { showMenu = false; callbacks.onSelectTarget(target) },
            )
            DropdownMenuItem(
                leadingIcon = { Icon(Icons.Rounded.Tab, contentDescription = null, tint = colors.Text) },
                text = { Text("Open in New Tab", color = colors.Text) },
                onClick = { showMenu = false; callbacks.onOpenTargetInNewTab(target) },
            )
            DropdownMenuItem(
                leadingIcon = { Icon(Icons.Rounded.Language, contentDescription = null, tint = colors.Text) },
                text = { Text("Open Full Web View", color = colors.Text) },
                onClick = { showMenu = false; callbacks.onOpenWebRoute(chat.hashRoute, WebViewHandoffReason.FULL_WEB_VIEW) },
            )
            if (isMultiWindowSupported) {
                DropdownMenuItem(
                    leadingIcon = { Icon(Icons.AutoMirrored.Rounded.OpenInNew, contentDescription = null, tint = colors.Text) },
                    text = { Text("Open in New Window", color = colors.Text) },
                    onClick = { showMenu = false; callbacks.onOpenInNewWindow(chat.hashRoute) },
                )
            }
            chat.diffViewerRequest?.let { diffReq ->
                DropdownMenuItem(
                    leadingIcon = { Icon(Icons.Rounded.Description, contentDescription = null, tint = colors.Text) },
                    text = { Text("View Artifacts", color = colors.Text) },
                    onClick = { showMenu = false; callbacks.onOpenDiffViewer(diffReq) },
                )
            }
            HorizontalDivider(color = colors.Border)
            DropdownMenuItem(
                leadingIcon = { Icon(Icons.Rounded.PushPin, contentDescription = null, tint = colors.Text) },
                text = { Text(if (chat.pinned) "Unpin" else "Pin", color = colors.Text) },
                onClick = { showMenu = false; callbacks.onTogglePinPlannerChat(chat) },
            )
        }
    }
}

@Composable
internal fun TabletSidebarDocWorkspaceRow(
    workspace: NativeDocWorkspace,
    isSelected: Boolean,
    isLocked: Boolean,
    callbacks: TabletWideSidebarCallbacks,
) {
    val colors = LocalPocketColors.current
    val target = FastPathTargetSelection.DocWorkspace(
        workspaceId = workspace.workspaceId,
        hostId = workspace.hostId,
        name = workspace.name,
    )
    var showMenu by remember { mutableStateOf(false) }

    Box {
        TabletSidebarRowSurface(
            isSelected = isSelected,
            accessibilityLabel = if (workspace.autoApproveEdits) {
                "${workspace.name}, Document Workspace, edits auto-approved"
            } else {
                "${workspace.name}, Document Workspace"
            },
            testTag = "tabletWide.sidebar.docWorkspace.${workspace.workspaceId}",
            enabled = !isLocked,
            indent = 16.dp,
            onClick = {
                callbacks.onHaptic(NativeHapticStyle.SELECTION)
                callbacks.onSelectTarget(target)
            },
            onDoubleClick = {
                callbacks.onHaptic(NativeHapticStyle.SELECTION)
                callbacks.onOpenTargetInNewTab(target)
            },
            onContextMenu = {
                callbacks.onHaptic(NativeHapticStyle.LIGHT)
                showMenu = true
            },
        ) {
            Icon(
                imageVector = Icons.Rounded.Description,
                contentDescription = null,
                tint = colors.Accent,
                modifier = Modifier.size(18.dp),
            )
            Text(
                text = workspace.name,
                style = MaterialTheme.typography.bodyMedium,
                color = colors.Text,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
            if (workspace.autoApproveEdits) {
                TabletSidebarQuietAutoApproveShield("Edits auto-approved")
            }
        }

        DropdownMenu(
            expanded = showMenu && !isLocked,
            onDismissRequest = { showMenu = false },
            containerColor = colors.Background,
        ) {
            DropdownMenuItem(
                leadingIcon = { Icon(Icons.Rounded.Description, contentDescription = null, tint = colors.Text) },
                text = { Text("Browse Documents", color = colors.Text) },
                onClick = { showMenu = false; callbacks.onSelectTarget(target) },
            )
            DropdownMenuItem(
                leadingIcon = { Icon(Icons.Rounded.Tab, contentDescription = null, tint = colors.Text) },
                text = { Text("Open in New Tab", color = colors.Text) },
                onClick = { showMenu = false; callbacks.onOpenTargetInNewTab(target) },
            )
            DropdownMenuItem(
                leadingIcon = { Icon(Icons.Rounded.Language, contentDescription = null, tint = colors.Text) },
                text = { Text("Open Full Web View", color = colors.Text) },
                onClick = { showMenu = false; callbacks.onOpenWebRoute(target.fullWebHashRoute, WebViewHandoffReason.FULL_WEB_VIEW) },
            )
        }
    }
}

@Composable
internal fun TabletSidebarTerminalRow(
    shell: FleetSessionItem,
    isSelected: Boolean,
    useNativeTerminal: Boolean,
    showAutoApproveShield: Boolean,
    isLocked: Boolean,
    isMultiWindowSupported: Boolean,
    indent: Dp = 0.dp,
    callbacks: TabletWideSidebarCallbacks,
) {
    val colors = LocalPocketColors.current
    val nativeTarget = shell.nativeTerminalTarget
    val dot = TabletSidebarTrailingDot.forSession(shell)
    var showMenu by remember { mutableStateOf(false) }

    val a11y = listOfNotNull(
        shell.displayTitle,
        "Terminal",
        if (shell.pinned) "Pinned" else null,
        if (showAutoApproveShield) "Auto-approve enabled" else null,
        dot.accessibilityLabel,
    ).joinToString(", ")

    Box {
        TabletSidebarSwipeableRow(
            enabled = !isLocked,
            startLabel = if (shell.pinned) "Unpin" else "Pin",
            startTint = colors.Accent,
            onSwipeStartToEnd = {
                callbacks.onHaptic(NativeHapticStyle.SELECTION)
                callbacks.onTogglePinSession(shell)
            },
            endLabel = if (shell.isLive) {
                if (shell.adopted) "Detach" else "Stop"
            } else if (!shell.adoptTargetId.isNullOrBlank() && callbacks.onRequestReattachSession != null) {
                "Re-attach"
            } else {
                "Web"
            },
            endTint = if (shell.isLive) colors.Danger else colors.Accent,
            onSwipeEndToStart = {
                if (shell.isLive) {
                    callbacks.onHaptic(NativeHapticStyle.WARNING)
                    callbacks.onRequestStopSession(shell)
                } else if (!shell.adoptTargetId.isNullOrBlank() && callbacks.onRequestReattachSession != null) {
                    callbacks.onHaptic(NativeHapticStyle.SELECTION)
                    callbacks.onRequestReattachSession.invoke(shell)
                } else {
                    callbacks.onHaptic(NativeHapticStyle.LIGHT)
                    callbacks.onOpenWebRoute(shell.hashRoute, WebViewHandoffReason.TERMINAL)
                }
            },
        ) {
            TabletSidebarRowSurface(
                isSelected = isSelected,
                accessibilityLabel = a11y,
                testTag = "tabletWide.sidebar.terminal.${shell.sessionId}",
                enabled = !isLocked,
                indent = indent,
                onClick = {
                    callbacks.onHaptic(NativeHapticStyle.SELECTION)
                    if (useNativeTerminal && nativeTarget != null) {
                        callbacks.onSelectTarget(nativeTarget)
                    } else {
                        callbacks.onOpenWebRoute(shell.hashRoute, WebViewHandoffReason.TERMINAL)
                    }
                },
                onDoubleClick = if (useNativeTerminal && nativeTarget != null) {
                    {
                        callbacks.onHaptic(NativeHapticStyle.SELECTION)
                        callbacks.onOpenTargetInNewTab(nativeTarget)
                    }
                } else {
                    null
                },
                onContextMenu = {
                    callbacks.onHaptic(NativeHapticStyle.LIGHT)
                    showMenu = true
                },
            ) {
                Icon(
                    imageVector = Icons.Rounded.Terminal,
                    contentDescription = null,
                    tint = colors.Accent,
                    modifier = Modifier.size(18.dp),
                )
                Text(
                    text = shell.displayTitle,
                    style = MaterialTheme.typography.bodyMedium,
                    color = colors.Text,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                if (shell.pinned) TabletSidebarQuietPinIcon()
                if (showAutoApproveShield) TabletSidebarQuietAutoApproveShield()
                TabletSidebarTrailingDotView(dot)
            }
        }

        DropdownMenu(
            expanded = showMenu && !isLocked,
            onDismissRequest = { showMenu = false },
            containerColor = colors.Background,
        ) {
            if (nativeTarget != null) {
                DropdownMenuItem(
                    leadingIcon = { Icon(Icons.Rounded.Terminal, contentDescription = null, tint = colors.Text) },
                    text = { Text("Open Native Terminal", color = colors.Text) },
                    onClick = { showMenu = false; callbacks.onSelectTarget(nativeTarget) },
                )
                DropdownMenuItem(
                    leadingIcon = { Icon(Icons.Rounded.Tab, contentDescription = null, tint = colors.Text) },
                    text = { Text("Open in New Tab", color = colors.Text) },
                    onClick = { showMenu = false; callbacks.onOpenTargetInNewTab(nativeTarget) },
                )
            }
            DropdownMenuItem(
                leadingIcon = { Icon(Icons.Rounded.Language, contentDescription = null, tint = colors.Text) },
                text = { Text("Open Web Terminal (xterm.js)", color = colors.Text) },
                onClick = { showMenu = false; callbacks.onOpenWebRoute(shell.hashRoute, WebViewHandoffReason.TERMINAL) },
            )
            if (isMultiWindowSupported) {
                DropdownMenuItem(
                    leadingIcon = { Icon(Icons.AutoMirrored.Rounded.OpenInNew, contentDescription = null, tint = colors.Text) },
                    text = { Text("Open in New Window", color = colors.Text) },
                    onClick = { showMenu = false; callbacks.onOpenInNewWindow(shell.hashRoute) },
                )
            }
            shell.diffViewerRequest?.let { diffReq ->
                DropdownMenuItem(
                    leadingIcon = { Icon(Icons.Rounded.Difference, contentDescription = null, tint = colors.Text) },
                    text = { Text("View Diff", color = colors.Text) },
                    onClick = { showMenu = false; callbacks.onOpenDiffViewer(diffReq) },
                )
            }
            DropdownMenuItem(
                leadingIcon = { Icon(Icons.Rounded.Folder, contentDescription = null, tint = colors.Text) },
                text = { Text("Browse Files", color = colors.Text) },
                onClick = {
                    showMenu = false
                    callbacks.onOpenFileBrowser(
                        FileBrowserOpenRequest.forSession(
                            sessionId = shell.sessionId,
                            hostId = shell.hostId,
                            title = shell.displayTitle,
                            cwd = shell.cwd.ifBlank { null },
                            transport = DiffViewerSessionTransport.TERMINAL,
                        ),
                    )
                },
            )
            HorizontalDivider(color = colors.Border)
            DropdownMenuItem(
                leadingIcon = { Icon(Icons.Rounded.PushPin, contentDescription = null, tint = colors.Text) },
                text = { Text(if (shell.pinned) "Unpin" else "Pin", color = colors.Text) },
                onClick = { showMenu = false; callbacks.onTogglePinSession(shell) },
            )
            if (shell.isLive) {
                DropdownMenuItem(
                    leadingIcon = { Icon(Icons.Rounded.StopCircle, contentDescription = null, tint = colors.Danger) },
                    text = { Text(if (shell.adopted) "Detach…" else "Stop Session…", color = colors.Danger) },
                    onClick = { showMenu = false; callbacks.onRequestStopSession(shell) },
                )
            } else if (!shell.adoptTargetId.isNullOrBlank() && callbacks.onRequestReattachSession != null) {
                DropdownMenuItem(
                    leadingIcon = { Icon(Icons.Rounded.Refresh, contentDescription = null, tint = colors.Accent) },
                    text = { Text("Re-attach", color = colors.Accent) },
                    onClick = { showMenu = false; callbacks.onRequestReattachSession.invoke(shell) },
                )
            }
        }
    }
}

@Composable
internal fun TabletSidebarVaultRow(
    vault: FleetVaultItem,
    isSelected: Boolean,
    isLocked: Boolean,
    isMultiWindowSupported: Boolean,
    callbacks: TabletWideSidebarCallbacks,
) {
    val colors = LocalPocketColors.current
    val target = FastPathTargetSelection.NotesVault(
        vaultId = vault.vaultId,
        hostId = vault.hostId,
        name = vault.name,
    )
    var showMenu by remember { mutableStateOf(false) }

    Box {
        TabletSidebarRowSurface(
            isSelected = isSelected,
            accessibilityLabel = "${vault.name}, Notes vault",
            testTag = "tabletWide.sidebar.vault.${vault.vaultId}",
            enabled = !isLocked,
            onClick = {
                callbacks.onHaptic(NativeHapticStyle.SELECTION)
                callbacks.onSelectTarget(target)
            },
            onDoubleClick = {
                callbacks.onHaptic(NativeHapticStyle.SELECTION)
                callbacks.onOpenTargetInNewTab(target)
            },
            onContextMenu = {
                callbacks.onHaptic(NativeHapticStyle.LIGHT)
                showMenu = true
            },
        ) {
            Icon(
                imageVector = Icons.AutoMirrored.Rounded.MenuBook,
                contentDescription = null,
                tint = colors.Accent,
                modifier = Modifier.size(18.dp),
            )
            Text(
                text = vault.name,
                style = MaterialTheme.typography.bodyMedium,
                color = colors.Text,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
        }

        DropdownMenu(
            expanded = showMenu && !isLocked,
            onDismissRequest = { showMenu = false },
            containerColor = colors.Background,
        ) {
            DropdownMenuItem(
                leadingIcon = { Icon(Icons.AutoMirrored.Rounded.MenuBook, contentDescription = null, tint = colors.Text) },
                text = { Text("Open Native Notes Reader", color = colors.Text) },
                onClick = { showMenu = false; callbacks.onSelectTarget(target) },
            )
            DropdownMenuItem(
                leadingIcon = { Icon(Icons.Rounded.Tab, contentDescription = null, tint = colors.Text) },
                text = { Text("Open in New Tab", color = colors.Text) },
                onClick = { showMenu = false; callbacks.onOpenTargetInNewTab(target) },
            )
            DropdownMenuItem(
                leadingIcon = { Icon(Icons.Rounded.Style, contentDescription = null, tint = colors.Text) },
                text = { Text("Flashcard Study Mode", color = colors.Text) },
                onClick = { showMenu = false; callbacks.onStartFlashcardStudy(vault.vaultId, vault.name, vault.hostId, null) },
            )
            DropdownMenuItem(
                leadingIcon = { Icon(Icons.Rounded.Inbox, contentDescription = null, tint = colors.Text) },
                text = { Text("Knowledge Import Triage", color = colors.Text) },
                onClick = { showMenu = false; callbacks.onOpenImportTriage(vault.vaultId, vault.name, vault.hostId) },
            )
            HorizontalDivider(color = colors.Border)
            DropdownMenuItem(
                leadingIcon = { Icon(Icons.Rounded.Draw, contentDescription = null, tint = colors.Text) },
                text = { Text("Open Ink Breakout", color = colors.Text) },
                onClick = { showMenu = false; callbacks.onOpenWebRoute(vault.hashRoute, WebViewHandoffReason.NOTES) },
            )
            DropdownMenuItem(
                leadingIcon = { Icon(Icons.Rounded.Language, contentDescription = null, tint = colors.Text) },
                text = { Text("Open Full Editor / Ink", color = colors.Text) },
                onClick = { showMenu = false; callbacks.onOpenWebRoute(vault.hashRoute, WebViewHandoffReason.NOTES) },
            )
            if (isMultiWindowSupported) {
                DropdownMenuItem(
                    leadingIcon = { Icon(Icons.AutoMirrored.Rounded.OpenInNew, contentDescription = null, tint = colors.Text) },
                    text = { Text("Open in New Window", color = colors.Text) },
                    onClick = { showMenu = false; callbacks.onOpenInNewWindow(vault.hashRoute) },
                )
            }
        }
    }
}

@Composable
internal fun TabletSidebarProjectFolderRow(
    project: FleetProjectItem,
    sessions: List<FleetSessionItem>,
    depth: Int,
    isExpanded: Boolean,
    chatCount: Int,
    awaitingApproval: Boolean,
    isLocked: Boolean,
    callbacks: TabletWideSidebarCallbacks,
    onToggleExpanded: () -> Unit,
) {
    val colors = LocalPocketColors.current
    val collapsedDot = TabletSidebarTrailingDot.forCollapsedProject(
        project = project,
        sessions = sessions,
        isExpanded = isExpanded,
        awaitingApproval = awaitingApproval,
    )
    var showMenu by remember { mutableStateOf(false) }

    val a11y = listOfNotNull(
        project.name,
        if (depth > 0) "Worktree" else "Project",
        if (isExpanded) "Expanded" else "Collapsed",
        if (!isExpanded && chatCount > 0) "$chatCount chats" else null,
        collapsedDot.accessibilityLabel,
    ).joinToString(", ")

    Box {
        TabletSidebarRowSurface(
            isSelected = false,
            accessibilityLabel = a11y,
            testTag = "tabletWide.sidebar.project.${project.id}",
            enabled = !isLocked,
            indent = (depth * 14).dp,
            onClick = {
                callbacks.onHaptic(NativeHapticStyle.SELECTION)
                onToggleExpanded()
            },
            onContextMenu = {
                callbacks.onHaptic(NativeHapticStyle.LIGHT)
                showMenu = true
            },
        ) {
            Icon(
                imageVector = if (depth > 0) {
                    Icons.Rounded.AccountTree
                } else if (isExpanded) {
                    Icons.Rounded.FolderOpen
                } else {
                    Icons.Rounded.Folder
                },
                contentDescription = null,
                tint = colors.Accent,
                modifier = Modifier.size(18.dp),
            )
            Text(
                text = project.name,
                style = MaterialTheme.typography.bodyMedium,
                fontWeight = FontWeight.Medium,
                color = colors.Text,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
            if (!isExpanded && chatCount > 0) {
                Text(
                    text = chatCount.toString(),
                    style = MaterialTheme.typography.labelSmall.copy(fontFamily = FontFamily.Monospace),
                    color = colors.TextDim,
                )
            }
            TabletSidebarTrailingDotView(collapsedDot)
            Icon(
                imageVector = if (isExpanded) Icons.Rounded.ExpandMore else Icons.Rounded.ChevronRight,
                contentDescription = null,
                tint = colors.TextDim,
                modifier = Modifier.size(16.dp),
            )
        }

        DropdownMenu(
            expanded = showMenu && !isLocked,
            onDismissRequest = { showMenu = false },
            containerColor = colors.Background,
        ) {
            DropdownMenuItem(
                leadingIcon = { Icon(Icons.Rounded.Add, contentDescription = null, tint = colors.Text) },
                text = { Text("New Session in ${project.name}…", color = colors.Text) },
                onClick = {
                    showMenu = false
                    callbacks.onOpenNewSession(NativeSessionLaunchKind.CODING_SESSION, project.hostId, project.cwd)
                },
            )
            if (project.isGitRepo) {
                DropdownMenuItem(
                    leadingIcon = { Icon(Icons.Rounded.AccountTree, contentDescription = null, tint = colors.Text) },
                    text = { Text("Manage Git Worktrees…", color = colors.Text) },
                    onClick = { showMenu = false; callbacks.onOpenWorktreeManager(project.hostId, project.cwd) },
                )
            }
            DropdownMenuItem(
                leadingIcon = { Icon(Icons.Rounded.Folder, contentDescription = null, tint = colors.Text) },
                text = { Text("Browse Project Files", color = colors.Text) },
                onClick = {
                    showMenu = false
                    callbacks.onOpenFileBrowser(
                        FileBrowserOpenRequest.forWorkspace(
                            cwd = project.cwd,
                            hostId = project.hostId,
                            name = project.name,
                        ),
                    )
                },
            )
            DropdownMenuItem(
                leadingIcon = { Icon(Icons.Rounded.Language, contentDescription = null, tint = colors.Text) },
                text = { Text("New Session in Full Web", color = colors.Text) },
                onClick = { showMenu = false; callbacks.onOpenWebRoute(project.composeHashRoute, WebViewHandoffReason.COMPOSE) },
            )
        }
    }
}

@Composable
internal fun TabletSidebarCodingSessionRow(
    session: FleetSessionItem,
    isSelected: Boolean,
    useNativeTerminal: Boolean,
    showAutoApproveShield: Boolean,
    depth: Int,
    isLocked: Boolean,
    isMultiWindowSupported: Boolean,
    callbacks: TabletWideSidebarCallbacks,
) {
    if (session.isTerminal) {
        TabletSidebarTerminalRow(
            shell = session,
            isSelected = isSelected,
            useNativeTerminal = useNativeTerminal,
            showAutoApproveShield = showAutoApproveShield,
            isLocked = isLocked,
            isMultiWindowSupported = isMultiWindowSupported,
            indent = (depth * 14).dp,
            callbacks = callbacks,
        )
        return
    }

    val colors = LocalPocketColors.current
    val target = session.nativeChatTarget
    val dot = TabletSidebarTrailingDot.forSession(session)
    var showMenu by remember { mutableStateOf(false) }

    val a11y = TabletSidebarRowFormatter.codingSessionAccessibilityLabel(
        session = session,
        showAutoApproveShield = showAutoApproveShield,
        dot = dot,
    )

    Box {
        TabletSidebarSwipeableRow(
            enabled = !isLocked,
            startLabel = if (session.pinned) "Unpin" else "Pin",
            startTint = colors.Accent,
            onSwipeStartToEnd = {
                callbacks.onHaptic(NativeHapticStyle.SELECTION)
                callbacks.onTogglePinSession(session)
            },
            endLabel = if (session.isLive) "Stop" else "Full View",
            endTint = if (session.isLive) colors.Danger else colors.Accent,
            onSwipeEndToStart = {
                if (session.isLive) {
                    callbacks.onHaptic(NativeHapticStyle.WARNING)
                    callbacks.onRequestStopSession(session)
                } else {
                    callbacks.onHaptic(NativeHapticStyle.LIGHT)
                    callbacks.onOpenWebRoute(session.hashRoute, WebViewHandoffReason.FULL_WEB_VIEW)
                }
            },
        ) {
            TabletSidebarRowSurface(
                isSelected = isSelected,
                accessibilityLabel = a11y,
                testTag = "tabletWide.sidebar.session.${session.sessionId}",
                enabled = !isLocked,
                indent = (depth * 14).dp,
                onClick = {
                    callbacks.onHaptic(NativeHapticStyle.SELECTION)
                    if (target != null) {
                        callbacks.onSelectTarget(target)
                    } else {
                        callbacks.onOpenWebRoute(session.hashRoute, WebViewHandoffReason.FULL_WEB_VIEW)
                    }
                },
                onDoubleClick = if (target != null) {
                    {
                        callbacks.onHaptic(NativeHapticStyle.SELECTION)
                        callbacks.onOpenTargetInNewTab(target)
                    }
                } else {
                    null
                },
                onContextMenu = {
                    callbacks.onHaptic(NativeHapticStyle.LIGHT)
                    showMenu = true
                },
            ) {
                Text(
                    text = session.displayTitle,
                    style = MaterialTheme.typography.bodyMedium,
                    color = colors.Text,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                if (session.pinned) TabletSidebarQuietPinIcon()
                if (showAutoApproveShield) TabletSidebarQuietAutoApproveShield()
                TabletSidebarTrailingDotView(dot)
            }
        }

        DropdownMenu(
            expanded = showMenu && !isLocked,
            onDismissRequest = { showMenu = false },
            containerColor = colors.Background,
        ) {
            if (target != null) {
                DropdownMenuItem(
                    leadingIcon = { Icon(Icons.AutoMirrored.Rounded.Chat, contentDescription = null, tint = colors.Text) },
                    text = { Text("Open Native Chat", color = colors.Text) },
                    onClick = { showMenu = false; callbacks.onSelectTarget(target) },
                )
                DropdownMenuItem(
                    leadingIcon = { Icon(Icons.Rounded.Tab, contentDescription = null, tint = colors.Text) },
                    text = { Text("Open in New Tab", color = colors.Text) },
                    onClick = { showMenu = false; callbacks.onOpenTargetInNewTab(target) },
                )
            }
            DropdownMenuItem(
                leadingIcon = { Icon(Icons.Rounded.Language, contentDescription = null, tint = colors.Text) },
                text = { Text("Open Full Web View", color = colors.Text) },
                onClick = { showMenu = false; callbacks.onOpenWebRoute(session.hashRoute, WebViewHandoffReason.FULL_WEB_VIEW) },
            )
            if (isMultiWindowSupported) {
                DropdownMenuItem(
                    leadingIcon = { Icon(Icons.AutoMirrored.Rounded.OpenInNew, contentDescription = null, tint = colors.Text) },
                    text = { Text("Open in New Window", color = colors.Text) },
                    onClick = { showMenu = false; callbacks.onOpenInNewWindow(session.hashRoute) },
                )
            }
            session.diffViewerRequest?.let { diffReq ->
                DropdownMenuItem(
                    leadingIcon = { Icon(Icons.Rounded.Difference, contentDescription = null, tint = colors.Text) },
                    text = { Text("View Diff", color = colors.Text) },
                    onClick = { showMenu = false; callbacks.onOpenDiffViewer(diffReq) },
                )
            }
            DropdownMenuItem(
                leadingIcon = { Icon(Icons.Rounded.Folder, contentDescription = null, tint = colors.Text) },
                text = { Text("Browse Files", color = colors.Text) },
                onClick = {
                    showMenu = false
                    callbacks.onOpenFileBrowser(
                        FileBrowserOpenRequest.forSession(
                            sessionId = session.sessionId,
                            hostId = session.hostId,
                            title = session.displayTitle,
                            cwd = session.cwd.ifBlank { null },
                            transport = DiffViewerSessionTransport.STRUCTURED,
                        ),
                    )
                },
            )
            HorizontalDivider(color = colors.Border)
            DropdownMenuItem(
                leadingIcon = { Icon(Icons.Rounded.PushPin, contentDescription = null, tint = colors.Text) },
                text = { Text(if (session.pinned) "Unpin" else "Pin", color = colors.Text) },
                onClick = { showMenu = false; callbacks.onTogglePinSession(session) },
            )
            if (session.isLive) {
                DropdownMenuItem(
                    leadingIcon = { Icon(Icons.Rounded.StopCircle, contentDescription = null, tint = colors.Danger) },
                    text = { Text("Stop Session…", color = colors.Danger) },
                    onClick = { showMenu = false; callbacks.onRequestStopSession(session) },
                )
            }
        }
    }
}

@Composable
internal fun TabletSidebarProjectChatRefRow(
    ref: FleetProjectChatRef,
    isSelected: Boolean,
    useNativeTerminal: Boolean,
    depth: Int,
    isLocked: Boolean,
    isMultiWindowSupported: Boolean,
    callbacks: TabletWideSidebarCallbacks,
) {
    val colors = LocalPocketColors.current
    val target = if (ref.isTerminal && useNativeTerminal) {
        ref.nativeTerminalTarget
    } else {
        ref.nativeChatTarget
    }
    val dot = TabletSidebarTrailingDot.forProjectChat(ref)
    var showMenu by remember { mutableStateOf(false) }

    val a11y = TabletSidebarRowFormatter.projectChatAccessibilityLabel(ref = ref, dot = dot)

    Box {
        TabletSidebarRowSurface(
            isSelected = isSelected,
            accessibilityLabel = a11y,
            testTag = "tabletWide.sidebar.ref.${ref.id}",
            enabled = !isLocked,
            indent = (depth * 14).dp,
            onClick = {
                callbacks.onHaptic(NativeHapticStyle.SELECTION)
                if (target != null) {
                    callbacks.onSelectTarget(target)
                } else {
                    callbacks.onOpenWebRoute(
                        ref.hashRoute,
                        if (ref.isTerminal) WebViewHandoffReason.TERMINAL else WebViewHandoffReason.FULL_WEB_VIEW,
                    )
                }
            },
            onDoubleClick = if (target != null) {
                {
                    callbacks.onHaptic(NativeHapticStyle.SELECTION)
                    callbacks.onOpenTargetInNewTab(target)
                }
            } else {
                null
            },
            onContextMenu = {
                callbacks.onHaptic(NativeHapticStyle.LIGHT)
                showMenu = true
            },
        ) {
            if (ref.isTerminal) {
                Icon(
                    imageVector = Icons.Rounded.Terminal,
                    contentDescription = null,
                    tint = colors.Accent,
                    modifier = Modifier.size(16.dp),
                )
            }
            Text(
                text = ref.title,
                style = MaterialTheme.typography.bodyMedium,
                color = colors.Text,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
            if (ref.pinned) TabletSidebarQuietPinIcon()
            TabletSidebarTrailingDotView(dot)
        }

        DropdownMenu(
            expanded = showMenu && !isLocked,
            onDismissRequest = { showMenu = false },
            containerColor = colors.Background,
        ) {
            if (target != null) {
                DropdownMenuItem(
                    leadingIcon = {
                        Icon(
                            if (ref.isTerminal) Icons.Rounded.Terminal else Icons.AutoMirrored.Rounded.Chat,
                            contentDescription = null,
                            tint = colors.Text,
                        )
                    },
                    text = { Text(if (ref.isTerminal) "Open Native Terminal" else "Open Native Chat", color = colors.Text) },
                    onClick = { showMenu = false; callbacks.onSelectTarget(target) },
                )
                DropdownMenuItem(
                    leadingIcon = { Icon(Icons.Rounded.Tab, contentDescription = null, tint = colors.Text) },
                    text = { Text("Open in New Tab", color = colors.Text) },
                    onClick = { showMenu = false; callbacks.onOpenTargetInNewTab(target) },
                )
            }
            DropdownMenuItem(
                leadingIcon = { Icon(Icons.Rounded.Language, contentDescription = null, tint = colors.Text) },
                text = { Text("Open Full Web View", color = colors.Text) },
                onClick = {
                    showMenu = false
                    callbacks.onOpenWebRoute(
                        ref.hashRoute,
                        if (ref.isTerminal) WebViewHandoffReason.TERMINAL else WebViewHandoffReason.FULL_WEB_VIEW,
                    )
                },
            )
            if (isMultiWindowSupported) {
                DropdownMenuItem(
                    leadingIcon = { Icon(Icons.AutoMirrored.Rounded.OpenInNew, contentDescription = null, tint = colors.Text) },
                    text = { Text("Open in New Window", color = colors.Text) },
                    onClick = { showMenu = false; callbacks.onOpenInNewWindow(ref.hashRoute) },
                )
            }
            ref.diffViewerRequest?.let { diffReq ->
                DropdownMenuItem(
                    leadingIcon = { Icon(Icons.Rounded.Difference, contentDescription = null, tint = colors.Text) },
                    text = { Text("View Diff", color = colors.Text) },
                    onClick = { showMenu = false; callbacks.onOpenDiffViewer(diffReq) },
                )
            }
        }
    }
}
