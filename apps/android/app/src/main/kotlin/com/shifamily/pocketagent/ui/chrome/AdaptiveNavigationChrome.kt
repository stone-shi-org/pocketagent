package com.shifamily.pocketagent.ui.chrome

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Description
import androidx.compose.material.icons.outlined.Dns
import androidx.compose.material.icons.outlined.Home
import androidx.compose.material.icons.outlined.Inbox
import androidx.compose.material.icons.outlined.Memory
import androidx.compose.material.icons.rounded.Add
import androidx.compose.material.icons.rounded.Description
import androidx.compose.material.icons.rounded.Dns
import androidx.compose.material.icons.rounded.GraphicEq
import androidx.compose.material.icons.rounded.Home
import androidx.compose.material.icons.rounded.Inbox
import androidx.compose.material.icons.rounded.Memory
import androidx.compose.material.icons.rounded.MoreHoriz
import androidx.compose.material.icons.rounded.Search
import androidx.compose.material3.Badge
import androidx.compose.material3.BadgedBox
import androidx.compose.material3.FloatingActionButton
import androidx.compose.material3.FloatingActionButtonDefaults
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.NavigationRail
import androidx.compose.material3.NavigationRailItem
import androidx.compose.material3.NavigationRailItemDefaults
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.VerticalDivider
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.shifamily.pocketagent.core.NativeDockStateMachine
import com.shifamily.pocketagent.core.NativeDockTab
import com.shifamily.pocketagent.core.NativeHapticStyle
import com.shifamily.pocketagent.ui.theme.PocketColors
import com.shifamily.pocketagent.ui.theme.pocketHoverAndFocusRing

/**
 * Floating Material 3 pill Bottom Dock (PA-375) rendered on compact screens (`pixel`,
 * closed `fold`, narrow split-screen) over authenticated top-level views.
 *
 * Includes **Home**, **Agents** (with pending-approval badge / running indicator),
 * **Notes**, **Hub** (when connected to a Hub), **Inbox**, **Voice**, **`...` Server Switcher**,
 * and adjacent circular **Quick `+`** FAB. Automatically collapses on Chat, Terminal,
 * Notes/Ink Breakout, IME open, load error, or App Lock.
 */
@Composable
fun NativeBottomDock(
    state: NativeDockStateMachine,
    isDarkSurface: Boolean,
    isVoiceActive: Boolean,
    onSelectTab: (NativeDockTab) -> Unit,
    onOpenInbox: () -> Unit,
    onTriggerVoice: () -> Unit,
    onOpenServerSwitcher: () -> Unit,
    onQuickCapture: () -> Unit,
    onHaptic: (NativeHapticStyle) -> Unit,
    modifier: Modifier = Modifier,
) {
    val containerColor = if (isDarkSurface) {
        Color(0xF0171B22)
    } else {
        Color(0xF2FFFFFF)
    }
    val borderColor = if (isDarkSurface) {
        Color.White.copy(alpha = 0.14f)
    } else {
        PocketColors.BorderStrong.copy(alpha = 0.85f)
    }
    val inactiveFg = if (isDarkSurface) {
        Color.White.copy(alpha = 0.74f)
    } else {
        PocketColors.Text.copy(alpha = 0.72f)
    }
    val dividerColor = if (isDarkSurface) {
        Color.White.copy(alpha = 0.16f)
    } else {
        PocketColors.BorderStrong
    }

    Row(
        modifier = modifier
            .padding(horizontal = 10.dp, vertical = 8.dp)
            .testTag("dock.container"),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Surface(
            shape = CircleShape,
            color = containerColor,
            border = BorderStroke(1.dp, borderColor),
            tonalElevation = 6.dp,
            shadowElevation = 10.dp,
            modifier = Modifier.weight(1f, fill = false),
        ) {
            Row(
                modifier = Modifier.padding(horizontal = 6.dp, vertical = 5.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(2.dp),
            ) {
                for (tab in state.visibleTabs) {
                    val isActive = state.nav.activeTab == tab
                    val badgeText = if (tab == NativeDockTab.AGENTS) state.pendingApprovalsBadgeText else null
                    val showRunningDot = tab == NativeDockTab.AGENTS && badgeText == null && state.nav.runningAgents > 0
                    DockTabItem(
                        tab = tab,
                        isActive = isActive,
                        isHub = state.nav.isHub,
                        badgeText = badgeText,
                        showRunningDot = showRunningDot,
                        isDarkSurface = isDarkSurface,
                        inactiveFg = inactiveFg,
                        enabled = !state.isLocked,
                        onClick = {
                            if (!state.isLocked) {
                                onHaptic(NativeHapticStyle.SELECTION)
                                onSelectTab(tab)
                            }
                        },
                    )
                }

                Box(
                    modifier = Modifier
                        .padding(horizontal = 2.dp)
                        .width(1.dp)
                        .height(22.dp)
                        .background(dividerColor),
                )

                // Inbox button (with red dot when approvals are pending)
                DockIconAction(
                    icon = if (state.nav.pendingApprovals > 0) Icons.Rounded.Inbox else Icons.Outlined.Inbox,
                    tint = if (state.nav.pendingApprovals > 0) PocketColors.Danger else inactiveFg,
                    contentDesc = if (state.nav.pendingApprovals > 0) {
                        "Attention Inbox, ${state.nav.pendingApprovals} pending approvals"
                    } else {
                        "Attention Inbox"
                    },
                    showAlertDot = state.nav.pendingApprovals > 0,
                    enabled = !state.isLocked,
                    testTag = "dock.inboxButton",
                    onClick = {
                        if (!state.isLocked) {
                            onHaptic(NativeHapticStyle.LIGHT)
                            onOpenInbox()
                        }
                    },
                )

                // Voice button
                DockIconAction(
                    icon = Icons.Rounded.GraphicEq,
                    tint = if (isVoiceActive) PocketColors.Danger else PocketColors.Accent,
                    contentDesc = if (isVoiceActive) "Voice session active" else "Start Voice Assist",
                    showAlertDot = false,
                    enabled = !state.isLocked,
                    testTag = "dock.voiceButton",
                    onClick = {
                        if (!state.isLocked) {
                            onHaptic(NativeHapticStyle.LIGHT)
                            onTriggerVoice()
                        }
                    },
                )

                // `...` Server Switcher button
                DockIconAction(
                    icon = Icons.Rounded.MoreHoriz,
                    tint = inactiveFg,
                    contentDesc = "Server switcher",
                    showAlertDot = false,
                    enabled = !state.isLocked,
                    testTag = "dock.serverSwitcherButton",
                    onClick = {
                        if (!state.isLocked) {
                            onHaptic(NativeHapticStyle.LIGHT)
                            onOpenServerSwitcher()
                        }
                    },
                )
            }
        }

        // Quick `+` FAB
        Surface(
            shape = CircleShape,
            color = PocketColors.Accent,
            contentColor = PocketColors.OnAccent,
            border = BorderStroke(0.75.dp, Color.White.copy(alpha = 0.28f)),
            shadowElevation = 8.dp,
            modifier = Modifier
                .size(48.dp)
                .clip(CircleShape)
                .pocketHoverAndFocusRing(
                    shape = CircleShape,
                    isDarkSurface = true,
                    enabled = !state.isLocked,
                )
                .clickable(enabled = !state.isLocked, role = Role.Button) {
                    if (!state.isLocked) {
                        onHaptic(NativeHapticStyle.LIGHT)
                        onQuickCapture()
                    }
                }
                .testTag("dock.quickCaptureButton")
                .semantics { contentDescription = "Quick capture to Notes" },
        ) {
            Box(contentAlignment = Alignment.Center) {
                Icon(
                    imageVector = Icons.Rounded.Add,
                    contentDescription = null,
                    tint = PocketColors.OnAccent,
                    modifier = Modifier.size(22.dp),
                )
            }
        }
    }
}

@Composable
private fun DockTabItem(
    tab: NativeDockTab,
    isActive: Boolean,
    isHub: Boolean,
    badgeText: String?,
    showRunningDot: Boolean,
    isDarkSurface: Boolean,
    inactiveFg: Color,
    enabled: Boolean,
    onClick: () -> Unit,
) {
    val activeBg = if (isDarkSurface) {
        PocketColors.Accent.copy(alpha = 0.22f)
    } else {
        PocketColors.Accent.copy(alpha = 0.12f)
    }
    val fg = if (isActive) PocketColors.Accent else inactiveFg
    val minTabWidth = if (isHub) 42.dp else 48.dp
    val a11yLabel = when {
        tab == NativeDockTab.AGENTS && badgeText != null -> "${tab.title}, $badgeText pending approvals"
        tab == NativeDockTab.AGENTS && showRunningDot -> "${tab.title}, agents running"
        else -> tab.title
    }

    Column(
        modifier = Modifier
            .widthIn(min = minTabWidth)
            .heightIn(min = 42.dp)
            .clip(CircleShape)
            .background(if (isActive) activeBg else Color.Transparent)
            .pocketHoverAndFocusRing(
                shape = CircleShape,
                isDarkSurface = isDarkSurface,
                enabled = enabled,
            )
            .clickable(
                enabled = enabled,
                role = Role.Tab,
                interactionSource = remember { MutableInteractionSource() },
                indication = null,
                onClick = onClick,
            )
            .padding(horizontal = if (isHub) 4.dp else 7.dp, vertical = 4.dp)
            .testTag("dock.tab.${tab.wireValue}")
            .semantics {
                contentDescription = a11yLabel
                selected = isActive
            },
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.Center,
    ) {
        Box(contentAlignment = Alignment.TopEnd) {
            Icon(
                imageVector = dockTabIcon(tab, active = isActive),
                contentDescription = null,
                tint = fg,
                modifier = Modifier.size(18.dp),
            )
            if (badgeText != null) {
                Box(
                    modifier = Modifier
                        .offset(x = 9.dp, y = (-5).dp)
                        .background(PocketColors.Danger, CircleShape)
                        .padding(horizontal = 4.dp, vertical = 1.dp)
                        .testTag("dock.agentsBadge"),
                ) {
                    Text(
                        text = badgeText,
                        color = Color.White,
                        fontSize = 9.sp,
                        lineHeight = 10.sp,
                        fontWeight = FontWeight.Bold,
                        maxLines = 1,
                    )
                }
            } else if (showRunningDot) {
                Box(
                    modifier = Modifier
                        .offset(x = 3.dp, y = (-1).dp)
                        .size(7.dp)
                        .background(PocketColors.Ok, CircleShape),
                )
            }
        }
        Spacer(modifier = Modifier.height(1.dp))
        Text(
            text = tab.title,
            color = fg,
            fontSize = 10.sp,
            lineHeight = 11.sp,
            fontWeight = if (isActive) FontWeight.SemiBold else FontWeight.Medium,
            maxLines = 1,
            softWrap = false,
            overflow = TextOverflow.Clip,
            modifier = Modifier.testTag("dock.tab.${tab.wireValue}.label"),
        )
    }
}

@Composable
private fun DockIconAction(
    icon: ImageVector,
    tint: Color,
    contentDesc: String,
    showAlertDot: Boolean,
    enabled: Boolean,
    testTag: String,
    onClick: () -> Unit,
) {
    Box(
        modifier = Modifier
            .size(width = 32.dp, height = 40.dp)
            .clip(CircleShape)
            .pocketHoverAndFocusRing(
                shape = CircleShape,
                isDarkSurface = false,
                enabled = enabled,
            )
            .clickable(enabled = enabled, role = Role.Button, onClick = onClick)
            .testTag(testTag)
            .semantics { contentDescription = contentDesc },
        contentAlignment = Alignment.Center,
    ) {
        Icon(
            imageVector = icon,
            contentDescription = null,
            tint = tint,
            modifier = Modifier.size(18.dp),
        )
        if (showAlertDot) {
            Box(
                modifier = Modifier
                    .align(Alignment.TopEnd)
                    .padding(top = 6.dp, end = 4.dp)
                    .size(7.dp)
                    .background(PocketColors.Danger, CircleShape),
            )
        }
    }
}

/**
 * Persistent Material 3 [NavigationRail] (PA-375) rendered on expanded screens (`tablet`,
 * unfolded `fold` with `windowWidthDp >= 600dp`) beside the WebView in a horizontal `Row`
 * so top-level content has unobstructed vertical height without bottom overlap.
 */
@Composable
fun NativeNavigationRail(
    state: NativeDockStateMachine,
    isDarkSurface: Boolean,
    isVoiceActive: Boolean,
    onSelectTab: (NativeDockTab) -> Unit,
    onOpenInbox: () -> Unit,
    onTriggerVoice: () -> Unit,
    onOpenCommandPalette: () -> Unit = {},
    onOpenServerSwitcher: () -> Unit,
    onQuickCapture: () -> Unit,
    onHaptic: (NativeHapticStyle) -> Unit,
    modifier: Modifier = Modifier,
) {
    val containerColor = if (isDarkSurface) Color(0xFF12161D) else Color(0xFFF7F8FA)
    val borderColor = if (isDarkSurface) Color.White.copy(alpha = 0.12f) else PocketColors.Border
    val inactiveFg = if (isDarkSurface) Color.White.copy(alpha = 0.72f) else PocketColors.TextDim
    val indicatorColor = if (isDarkSurface) {
        PocketColors.Accent.copy(alpha = 0.24f)
    } else {
        PocketColors.Accent.copy(alpha = 0.12f)
    }

    val itemColors = NavigationRailItemDefaults.colors(
        selectedIconColor = PocketColors.Accent,
        selectedTextColor = PocketColors.Accent,
        indicatorColor = indicatorColor,
        unselectedIconColor = inactiveFg,
        unselectedTextColor = inactiveFg,
    )

    Row(modifier = modifier.fillMaxHeight().testTag("rail.container")) {
        NavigationRail(
            containerColor = containerColor,
            contentColor = if (isDarkSurface) Color.White else PocketColors.Text,
            header = {
                FloatingActionButton(
                    onClick = {
                        if (!state.isLocked) {
                            onHaptic(NativeHapticStyle.LIGHT)
                            onQuickCapture()
                        }
                    },
                    containerColor = PocketColors.Accent,
                    contentColor = PocketColors.OnAccent,
                    shape = RoundedCornerShape(16.dp),
                    elevation = FloatingActionButtonDefaults.elevation(defaultElevation = 3.dp),
                    modifier = Modifier
                        .padding(top = 8.dp, bottom = 4.dp)
                        .size(48.dp)
                        .pocketHoverAndFocusRing(
                            shape = RoundedCornerShape(16.dp),
                            isDarkSurface = true,
                            enabled = !state.isLocked,
                        )
                        .testTag("rail.quickCaptureButton")
                        .semantics { contentDescription = "Quick capture to Notes" },
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Add,
                        contentDescription = null,
                        modifier = Modifier.size(22.dp),
                    )
                }
            },
        ) {
            Column(
                modifier = Modifier
                    .weight(1f)
                    .verticalScroll(rememberScrollState()),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(2.dp),
            ) {
                for (tab in state.visibleTabs) {
                    val isActive = state.nav.activeTab == tab
                    val badgeText = if (tab == NativeDockTab.AGENTS) state.pendingApprovalsBadgeText else null
                    val showRunningDot = tab == NativeDockTab.AGENTS && badgeText == null && state.nav.runningAgents > 0
                    NavigationRailItem(
                        selected = isActive,
                        onClick = {
                            if (!state.isLocked) {
                                onHaptic(NativeHapticStyle.SELECTION)
                                onSelectTab(tab)
                            }
                        },
                        enabled = !state.isLocked,
                        colors = itemColors,
                        modifier = Modifier
                            .pocketHoverAndFocusRing(
                                shape = RoundedCornerShape(14.dp),
                                isDarkSurface = isDarkSurface,
                                enabled = !state.isLocked,
                            )
                            .testTag("rail.tab.${tab.wireValue}"),
                        icon = {
                            BadgedBox(
                                badge = {
                                    when {
                                        badgeText != null -> Badge(
                                            containerColor = PocketColors.Danger,
                                            contentColor = Color.White,
                                            modifier = Modifier.testTag("rail.agentsBadge"),
                                        ) {
                                            Text(text = badgeText, fontSize = 9.sp, fontWeight = FontWeight.Bold)
                                        }

                                        showRunningDot -> Badge(containerColor = PocketColors.Ok)
                                    }
                                },
                            ) {
                                Icon(
                                    imageVector = dockTabIcon(tab, active = isActive),
                                    contentDescription = tab.title,
                                    modifier = Modifier.size(20.dp),
                                )
                            }
                        },
                        label = {
                            Text(
                                text = tab.title,
                                fontSize = 11.sp,
                                fontWeight = if (isActive) FontWeight.SemiBold else FontWeight.Medium,
                                maxLines = 1,
                                modifier = Modifier.testTag("rail.tab.${tab.wireValue}.label"),
                            )
                        },
                    )
                }

                HorizontalDivider(
                    color = borderColor,
                    modifier = Modifier
                        .width(36.dp)
                        .padding(vertical = 6.dp),
                )

                NavigationRailItem(
                    selected = false,
                    onClick = {
                        if (!state.isLocked) {
                            onHaptic(NativeHapticStyle.LIGHT)
                            onOpenInbox()
                        }
                    },
                    enabled = !state.isLocked,
                    colors = itemColors,
                    modifier = Modifier
                        .pocketHoverAndFocusRing(
                            shape = RoundedCornerShape(14.dp),
                            isDarkSurface = isDarkSurface,
                            enabled = !state.isLocked,
                        )
                        .testTag("rail.inboxButton"),
                    icon = {
                        BadgedBox(
                            badge = {
                                if (state.nav.pendingApprovals > 0) {
                                    Badge(containerColor = PocketColors.Danger)
                                }
                            },
                        ) {
                            Icon(
                                imageVector = if (state.nav.pendingApprovals > 0) {
                                    Icons.Rounded.Inbox
                                } else {
                                    Icons.Outlined.Inbox
                                },
                                contentDescription = "Attention Inbox",
                                tint = if (state.nav.pendingApprovals > 0) PocketColors.Danger else inactiveFg,
                                modifier = Modifier.size(20.dp),
                            )
                        }
                    },
                    label = {
                        Text(text = "Inbox", fontSize = 11.sp, maxLines = 1)
                    },
                )

                NavigationRailItem(
                    selected = isVoiceActive,
                    onClick = {
                        if (!state.isLocked) {
                            onHaptic(NativeHapticStyle.LIGHT)
                            onTriggerVoice()
                        }
                    },
                    enabled = !state.isLocked,
                    colors = itemColors,
                    modifier = Modifier
                        .pocketHoverAndFocusRing(
                            shape = RoundedCornerShape(14.dp),
                            isDarkSurface = isDarkSurface,
                            enabled = !state.isLocked,
                        )
                        .testTag("rail.voiceButton"),
                    icon = {
                        Icon(
                            imageVector = Icons.Rounded.GraphicEq,
                            contentDescription = "Voice Assist",
                            tint = if (isVoiceActive) PocketColors.Danger else PocketColors.Accent,
                            modifier = Modifier.size(20.dp),
                        )
                    },
                    label = {
                        Text(text = "Voice", fontSize = 11.sp, maxLines = 1)
                    },
                )

                NavigationRailItem(
                    selected = false,
                    onClick = {
                        if (!state.isLocked) {
                            onHaptic(NativeHapticStyle.LIGHT)
                            onOpenCommandPalette()
                        }
                    },
                    enabled = !state.isLocked,
                    colors = itemColors,
                    modifier = Modifier
                        .pocketHoverAndFocusRing(
                            shape = RoundedCornerShape(14.dp),
                            isDarkSurface = isDarkSurface,
                            enabled = !state.isLocked,
                        )
                        .testTag("rail.searchButton")
                        .semantics { contentDescription = "Command Palette (Ctrl+K)" },
                    icon = {
                        Icon(
                            imageVector = Icons.Rounded.Search,
                            contentDescription = "Search",
                            tint = inactiveFg,
                            modifier = Modifier.size(20.dp),
                        )
                    },
                    label = {
                        Text(text = "Search", fontSize = 11.sp, maxLines = 1)
                    },
                )
            }

            HorizontalDivider(
                color = borderColor,
                modifier = Modifier
                    .width(36.dp)
                    .padding(vertical = 4.dp),
            )

            IconButton(
                onClick = {
                    if (!state.isLocked) {
                        onHaptic(NativeHapticStyle.LIGHT)
                        onOpenServerSwitcher()
                    }
                },
                enabled = !state.isLocked,
                modifier = Modifier
                    .padding(bottom = 8.dp)
                    .pocketHoverAndFocusRing(
                        shape = CircleShape,
                        isDarkSurface = isDarkSurface,
                        enabled = !state.isLocked,
                    )
                    .testTag("rail.serverSwitcherButton")
                    .semantics { contentDescription = "Server switcher" },
            ) {
                Icon(
                    imageVector = Icons.Rounded.MoreHoriz,
                    contentDescription = null,
                    tint = inactiveFg,
                    modifier = Modifier.size(22.dp),
                )
            }
        }
        VerticalDivider(color = borderColor)
    }
}

private fun dockTabIcon(tab: NativeDockTab, active: Boolean): ImageVector = when (tab) {
    NativeDockTab.HOME -> if (active) Icons.Rounded.Home else Icons.Outlined.Home
    NativeDockTab.AGENTS -> if (active) Icons.Rounded.Memory else Icons.Outlined.Memory
    NativeDockTab.NOTES -> if (active) Icons.Rounded.Description else Icons.Outlined.Description
    NativeDockTab.HUB -> if (active) Icons.Rounded.Dns else Icons.Outlined.Dns
}
