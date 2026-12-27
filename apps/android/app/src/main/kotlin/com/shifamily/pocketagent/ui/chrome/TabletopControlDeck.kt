package com.shifamily.pocketagent.ui.chrome

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.OpenInNew
import androidx.compose.material.icons.rounded.Add
import androidx.compose.material.icons.rounded.Description
import androidx.compose.material.icons.rounded.Dns
import androidx.compose.material.icons.rounded.Fullscreen
import androidx.compose.material.icons.rounded.GraphicEq
import androidx.compose.material.icons.rounded.Home
import androidx.compose.material.icons.rounded.Inbox
import androidx.compose.material.icons.rounded.Memory
import androidx.compose.material.icons.rounded.MoreHoriz
import androidx.compose.material.icons.rounded.Search
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.shifamily.pocketagent.core.NativeDockStateMachine
import com.shifamily.pocketagent.core.NativeDockTab
import com.shifamily.pocketagent.core.NativeHapticStyle
import com.shifamily.pocketagent.ui.theme.PocketColors

/**
 * Adaptive Material 3 Half-Fold Tabletop Split lower-pane control deck (PA-391).
 *
 * Rendered strictly below the horizontal fold hinge when Jetpack WindowManager reports
 * `DeviceLayoutKind.FOLD_HALF_OPENED_TABLETOP`, keeping the top pane unobstructed for
 * live chat / terminal / notes content while placing ergonomic navigation and quick
 * actions on the flat tabletop base. Hidden immediately under App Lock.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun TabletopControlDeck(
    serverName: String,
    dockState: NativeDockStateMachine,
    isDarkSurface: Boolean,
    isVoiceActive: Boolean,
    onSelectTab: (NativeDockTab) -> Unit,
    onOpenInbox: () -> Unit,
    onTriggerVoice: () -> Unit,
    onOpenCommandPalette: () -> Unit,
    onOpenServerSwitcher: () -> Unit,
    onQuickCapture: () -> Unit,
    onOpenAdjacentWindow: () -> Unit,
    onExpandFullScreen: () -> Unit,
    onHaptic: (NativeHapticStyle) -> Unit,
    modifier: Modifier = Modifier,
) {
    val surfaceBg = if (isDarkSurface) Color(0xFF12161D) else Color(0xFFF7F8FA)
    val cardBg = if (isDarkSurface) Color(0xFF181D26) else PocketColors.Background
    val fg = if (isDarkSurface) PocketColors.ConsoleText else PocketColors.Text
    val subFg = if (isDarkSurface) PocketColors.ConsoleText.copy(alpha = 0.70f) else PocketColors.TextDim
    val borderColor = if (isDarkSurface) Color.White.copy(alpha = 0.14f) else PocketColors.Border

    Column(
        modifier = modifier
            .fillMaxWidth()
            .background(surfaceBg)
            .testTag("shell.tabletopSplitDeck"),
    ) {
        HorizontalDivider(color = borderColor)
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 16.dp, vertical = 12.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    modifier = Modifier.weight(1f),
                ) {
                    Text(
                        text = "Tabletop Split",
                        style = MaterialTheme.typography.labelMedium,
                        fontWeight = FontWeight.SemiBold,
                        color = PocketColors.Accent,
                        modifier = Modifier
                            .background(PocketColors.Accent.copy(alpha = 0.14f), CircleShape)
                            .padding(horizontal = 10.dp, vertical = 4.dp)
                            .testTag("tabletop.postureBadge"),
                    )
                    Text(
                        text = serverName,
                        style = MaterialTheme.typography.bodyMedium,
                        fontWeight = FontWeight.SemiBold,
                        color = fg,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }

                OutlinedButton(
                    onClick = {
                        onHaptic(NativeHapticStyle.LIGHT)
                        onExpandFullScreen()
                    },
                    shape = RoundedCornerShape(10.dp),
                    border = BorderStroke(1.dp, borderColor),
                    modifier = Modifier
                        .height(34.dp)
                        .testTag("tabletop.expandFullScreenButton"),
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Fullscreen,
                        contentDescription = null,
                        tint = subFg,
                        modifier = Modifier.size(16.dp),
                    )
                    Spacer(modifier = Modifier.width(4.dp))
                    Text("Full View", style = MaterialTheme.typography.labelMedium, color = fg)
                }
            }

            // Primary navigation strip across the flat tabletop half
            FlowRow(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                for (tab in dockState.visibleTabs) {
                    val active = dockState.nav.activeTab == tab
                    val badge = if (tab == NativeDockTab.AGENTS) dockState.pendingApprovalsBadgeText else null
                    TabletopChip(
                        icon = tabletopTabIcon(tab),
                        label = if (badge != null) "${tab.title} ($badge)" else tab.title,
                        selected = active,
                        cardBg = cardBg,
                        borderColor = borderColor,
                        fg = fg,
                        testTag = "tabletop.tab.${tab.wireValue}",
                        onClick = {
                            onHaptic(NativeHapticStyle.SELECTION)
                            onSelectTab(tab)
                        },
                    )
                }
            }

            // Secondary quick-action deck (Quick Capture, Inbox, Voice, Search, Split Window, Servers)
            FlowRow(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                TabletopChip(
                    icon = Icons.Rounded.Add,
                    label = "Quick Capture",
                    selected = false,
                    accentTint = PocketColors.Accent,
                    cardBg = cardBg,
                    borderColor = borderColor,
                    fg = fg,
                    testTag = "tabletop.quickCaptureButton",
                    onClick = {
                        onHaptic(NativeHapticStyle.LIGHT)
                        onQuickCapture()
                    },
                )
                TabletopChip(
                    icon = Icons.Rounded.Inbox,
                    label = if (dockState.nav.pendingApprovals > 0) {
                        "Inbox (${dockState.nav.pendingApprovals})"
                    } else {
                        "Inbox"
                    },
                    selected = false,
                    accentTint = if (dockState.nav.pendingApprovals > 0) PocketColors.Danger else subFg,
                    cardBg = cardBg,
                    borderColor = borderColor,
                    fg = fg,
                    testTag = "tabletop.inboxButton",
                    onClick = {
                        onHaptic(NativeHapticStyle.LIGHT)
                        onOpenInbox()
                    },
                )
                TabletopChip(
                    icon = Icons.Rounded.GraphicEq,
                    label = if (isVoiceActive) "Voice Live" else "Voice",
                    selected = isVoiceActive,
                    accentTint = if (isVoiceActive) PocketColors.Danger else PocketColors.Accent,
                    cardBg = cardBg,
                    borderColor = borderColor,
                    fg = fg,
                    testTag = "tabletop.voiceButton",
                    onClick = {
                        onHaptic(NativeHapticStyle.LIGHT)
                        onTriggerVoice()
                    },
                )
                TabletopChip(
                    icon = Icons.Rounded.Search,
                    label = "Search",
                    selected = false,
                    accentTint = subFg,
                    cardBg = cardBg,
                    borderColor = borderColor,
                    fg = fg,
                    testTag = "tabletop.searchButton",
                    onClick = {
                        onHaptic(NativeHapticStyle.LIGHT)
                        onOpenCommandPalette()
                    },
                )
                TabletopChip(
                    icon = Icons.AutoMirrored.Rounded.OpenInNew,
                    label = "Adjacent Window",
                    selected = false,
                    accentTint = subFg,
                    cardBg = cardBg,
                    borderColor = borderColor,
                    fg = fg,
                    testTag = "tabletop.adjacentWindowButton",
                    onClick = {
                        onHaptic(NativeHapticStyle.LIGHT)
                        onOpenAdjacentWindow()
                    },
                )
                TabletopChip(
                    icon = Icons.Rounded.MoreHoriz,
                    label = "Servers",
                    selected = false,
                    accentTint = subFg,
                    cardBg = cardBg,
                    borderColor = borderColor,
                    fg = fg,
                    testTag = "tabletop.serverSwitcherButton",
                    onClick = {
                        onHaptic(NativeHapticStyle.LIGHT)
                        onOpenServerSwitcher()
                    },
                )
            }
        }
    }
}

@Composable
private fun TabletopChip(
    icon: ImageVector,
    label: String,
    selected: Boolean,
    cardBg: Color,
    borderColor: Color,
    fg: Color,
    testTag: String,
    accentTint: Color = if (selected) PocketColors.Accent else fg,
    onClick: () -> Unit,
) {
    val bg = if (selected) PocketColors.Accent.copy(alpha = 0.16f) else cardBg
    val stroke = if (selected) PocketColors.Accent.copy(alpha = 0.50f) else borderColor
    Surface(
        shape = RoundedCornerShape(12.dp),
        color = bg,
        border = BorderStroke(1.dp, stroke),
        modifier = Modifier
            .clip(RoundedCornerShape(12.dp))
            .clickable(onClick = onClick)
            .testTag(testTag)
            .semantics { contentDescription = label },
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 12.dp, vertical = 9.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Icon(
                imageVector = icon,
                contentDescription = null,
                tint = accentTint,
                modifier = Modifier.size(16.dp),
            )
            Text(
                text = label,
                fontSize = 13.sp,
                fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
                color = if (selected) PocketColors.Accent else fg,
                maxLines = 1,
            )
        }
    }
}

private fun tabletopTabIcon(tab: NativeDockTab): ImageVector = when (tab) {
    NativeDockTab.HOME -> Icons.Rounded.Home
    NativeDockTab.AGENTS -> Icons.Rounded.Memory
    NativeDockTab.NOTES -> Icons.Rounded.Description
    NativeDockTab.HUB -> Icons.Rounded.Dns
}
