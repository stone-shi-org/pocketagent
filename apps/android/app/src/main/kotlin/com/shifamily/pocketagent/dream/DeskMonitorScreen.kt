package com.shifamily.pocketagent.dream

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.systemBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.AutoMode
import androidx.compose.material.icons.rounded.Bolt
import androidx.compose.material.icons.rounded.Cancel
import androidx.compose.material.icons.rounded.CheckCircle
import androidx.compose.material.icons.rounded.DarkMode
import androidx.compose.material.icons.rounded.Dns
import androidx.compose.material.icons.rounded.Inbox
import androidx.compose.material.icons.rounded.LightMode
import androidx.compose.material.icons.rounded.Lock
import androidx.compose.material.icons.rounded.PersonOutline
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material.icons.rounded.SmartToy
import androidx.compose.material.icons.rounded.Verified
import androidx.compose.material.icons.rounded.WarningAmber
import androidx.compose.material.icons.rounded.WifiOff
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.shifamily.pocketagent.core.DeskMonitorBurnInOffset
import com.shifamily.pocketagent.core.DeskMonitorCIBadgeState
import com.shifamily.pocketagent.core.DeskMonitorColorTone
import com.shifamily.pocketagent.core.DeskMonitorDisplayMode
import com.shifamily.pocketagent.core.DeskMonitorIcon
import com.shifamily.pocketagent.core.DeskMonitorThemePreference
import com.shifamily.pocketagent.core.DeskMonitorWidgetModel
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter

private data class DeskPalette(
    val background: Color,
    val cardBackground: Color,
    val cardBorder: Color,
    val chipBackground: Color,
    val primaryText: Color,
    val secondaryText: Color,
    val amber: Color,
    val red: Color,
    val blue: Color,
    val green: Color,
    val neutral: Color,
) {
    fun colorFor(tone: DeskMonitorColorTone): Color = when (tone) {
        DeskMonitorColorTone.AMBER -> amber
        DeskMonitorColorTone.RED -> red
        DeskMonitorColorTone.BLUE -> blue
        DeskMonitorColorTone.GREEN -> green
        DeskMonitorColorTone.NEUTRAL -> neutral
    }
}

private val LightDeskPalette = DeskPalette(
    background = Color(0xFFF4F4F6),
    cardBackground = Color(0xFFFFFFFF),
    cardBorder = Color(0xFFE2E4EA),
    chipBackground = Color(0xFFEAECEF),
    primaryText = Color(0xFF0B0B0D),
    secondaryText = Color(0xFF5F6673),
    amber = Color(0xFFB26A00),
    red = Color(0xFFD92D20),
    blue = Color(0xFF0A66FF),
    green = Color(0xFF16A34A),
    neutral = Color(0xFF52525B),
)

private val DarkDeskPalette = DeskPalette(
    background = Color(0xFF0B0E13),
    cardBackground = Color(0xFF141923),
    cardBorder = Color(0xFF262F3F),
    chipBackground = Color(0xFF1D2432),
    primaryText = Color(0xFFF3F6FA),
    secondaryText = Color(0xFF9BA5B5),
    amber = Color(0xFFF5B73B),
    red = Color(0xFFFF5A52),
    blue = Color(0xFF4C9BFF),
    green = Color(0xFF34D374),
    neutral = Color(0xFF9EA6B2),
)

/**
 * Low-glare OLED true-black Night Dim palette designed for dark bedrooms & charging stands.
 * Suppresses solid white slabs, dims contrast cleanly, and pairs every tone with an icon + label.
 */
private val DimNightDeskPalette = DeskPalette(
    background = Color(0xFF000000),
    cardBackground = Color(0xFF08090C),
    cardBorder = Color(0xFF261D1C),
    chipBackground = Color(0xFF121012),
    primaryText = Color(0xFFC48E82),
    secondaryText = Color(0xFF7D5C56),
    amber = Color(0xFFC98B3E),
    red = Color(0xFFC95A52),
    blue = Color(0xFF6B8FB8),
    green = Color(0xFF5E9672),
    neutral = Color(0xFF8C736F),
)

private val ClockTimeFormat: DateTimeFormatter = DateTimeFormatter.ofPattern("HH:mm")
private val ClockDateFormat: DateTimeFormatter = DateTimeFormatter.ofPattern("EEE, MMM d")

/**
 * Glanceable large-format Compose Desk Monitor surface rendered inside
 * [PocketAgentDeskMonitorDreamService] (and directly verifiable in Compose tests across
 * Phone `pixel` and Tablet `tablet` in both Light and Night Dim states).
 *
 * Security & approval invariants (PA-386):
 * - Displays strictly counts-only [DeskMonitorWidgetModel] + CI build badge + wall clock.
 * - ZERO private strings (no server name, URL, host labels, repo names, prompts, or notes).
 * - Strictly neutral `LOCKED` / `UNLOCK APP` card whenever App Lock is active.
 * - Offers ONLY Refresh, Inbox (`pocketagent://inbox`), Agents (`pocketagent://agents`),
 *   and Display Mode toggle (`Auto` / `Dim` / `Light`) — NEVER Allow or Deny.
 */
@Composable
fun DeskMonitorScreen(
    model: DeskMonitorWidgetModel,
    nowEpochMs: Long,
    themePreference: DeskMonitorThemePreference = DeskMonitorThemePreference.AUTO,
    isRefreshing: Boolean = false,
    burnInOffset: DeskMonitorBurnInOffset = DeskMonitorBurnInOffset(0f, 0f),
    onRefresh: () -> Unit = {},
    onOpenInbox: () -> Unit = {},
    onOpenAgents: () -> Unit = {},
    onCycleThemePreference: () -> Unit = {},
    modifier: Modifier = Modifier,
) {
    val palette = when (model.renderPolicy.displayMode) {
        DeskMonitorDisplayMode.LIGHT -> LightDeskPalette
        DeskMonitorDisplayMode.DARK -> DarkDeskPalette
        DeskMonitorDisplayMode.DIM_NIGHT -> DimNightDeskPalette
    }
    val heroToneColor = palette.colorFor(model.tone)
    val zonedNow = Instant.ofEpochMilli(nowEpochMs).atZone(ZoneId.systemDefault())
    val timeText = ClockTimeFormat.format(zonedNow)
    val dateText = ClockDateFormat.format(zonedNow)

    BoxWithConstraints(
        modifier = modifier
            .fillMaxSize()
            .background(palette.background)
            .systemBarsPadding()
            .testTag("deskMonitor.screen"),
    ) {
        val isWide = maxWidth >= 600.dp

        Column(
            modifier = Modifier
                .fillMaxSize()
                .offset(x = burnInOffset.xDp.dp, y = burnInOffset.yDp.dp)
                .alpha(model.renderPolicy.contentAlpha)
                .padding(horizontal = if (isWide) 36.dp else 20.dp, vertical = if (isWide) 28.dp else 20.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.SpaceBetween,
        ) {
            // Top bar: Status badge + Hub host ratio + Display Mode chip + Refresh button
            Row(
                modifier = Modifier
                    .widthIn(max = 960.dp)
                    .fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    modifier = Modifier.testTag("deskMonitor.statusBadge"),
                ) {
                    Icon(
                        imageVector = iconFor(model.statusIcon),
                        contentDescription = model.statusBadgeText,
                        tint = heroToneColor,
                        modifier = Modifier.size(22.dp),
                    )
                    Text(
                        text = model.statusBadgeText,
                        style = MaterialTheme.typography.titleSmall,
                        fontWeight = FontWeight.ExtraBold,
                        color = heroToneColor,
                    )
                    if (model.hostsCountBadge != null) {
                        Text(
                            text = "· ${model.hostsCountBadge}",
                            style = MaterialTheme.typography.labelMedium,
                            fontFamily = FontFamily.Monospace,
                            color = palette.secondaryText,
                        )
                    }
                }

                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    // Display Mode pill (Auto / Dim / Light)
                    Surface(
                        shape = RoundedCornerShape(999.dp),
                        color = palette.chipBackground,
                        border = BorderStroke(1.dp, palette.cardBorder),
                        modifier = Modifier
                            .clip(RoundedCornerShape(999.dp))
                            .clickable(role = Role.Button, onClick = onCycleThemePreference)
                            .testTag("deskMonitor.modeToggle")
                            .semantics {
                                contentDescription = "Desk monitor lighting mode: ${model.renderPolicy.displayMode.label}"
                            },
                    ) {
                        Row(
                            modifier = Modifier.padding(horizontal = 12.dp, vertical = 7.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            val modeIcon = when (themePreference) {
                                DeskMonitorThemePreference.AUTO -> Icons.Rounded.AutoMode
                                DeskMonitorThemePreference.FORCE_DIM_NIGHT -> Icons.Rounded.DarkMode
                                DeskMonitorThemePreference.FORCE_LIGHT -> Icons.Rounded.LightMode
                            }
                            Icon(
                                imageVector = modeIcon,
                                contentDescription = null,
                                tint = palette.secondaryText,
                                modifier = Modifier.size(16.dp),
                            )
                            Text(
                                text = model.renderPolicy.displayMode.label,
                                style = MaterialTheme.typography.labelMedium,
                                fontWeight = FontWeight.SemiBold,
                                color = palette.secondaryText,
                            )
                        }
                    }

                    // Interactive Refresh button (15 s throttled in coordinator)
                    Surface(
                        shape = CircleShape,
                        color = palette.chipBackground,
                        border = BorderStroke(1.dp, palette.cardBorder),
                        modifier = Modifier
                            .size(38.dp)
                            .clip(CircleShape)
                            .clickable(enabled = !isRefreshing, role = Role.Button, onClick = onRefresh)
                            .testTag("deskMonitor.refreshButton")
                            .semantics { contentDescription = "Refresh desk monitor" },
                    ) {
                        Box(contentAlignment = Alignment.Center) {
                            if (isRefreshing) {
                                CircularProgressIndicator(
                                    modifier = Modifier.size(16.dp),
                                    strokeWidth = 2.dp,
                                    color = palette.primaryText,
                                )
                            } else {
                                Icon(
                                    imageVector = Icons.Rounded.Refresh,
                                    contentDescription = "Refresh",
                                    tint = palette.primaryText,
                                    modifier = Modifier.size(18.dp),
                                )
                            }
                        }
                    }
                }
            }

            // Center hero body: Clock + Counts-Only Fleet Deck (or strictly neutral Restricted Card)
            Box(
                modifier = Modifier
                    .widthIn(max = 960.dp)
                    .fillMaxWidth()
                    .weight(1f),
                contentAlignment = Alignment.Center,
            ) {
                if (isWide) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(24.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        ClockHeroColumn(
                            timeText = timeText,
                            dateText = dateText,
                            palette = palette,
                            isWide = true,
                            modifier = Modifier.weight(0.95f),
                        )
                        DeskStatusDeck(
                            model = model,
                            palette = palette,
                            isWide = true,
                            onOpenInbox = onOpenInbox,
                            onOpenAgents = onOpenAgents,
                            modifier = Modifier.weight(1.35f),
                        )
                    }
                } else {
                    Column(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(20.dp),
                    ) {
                        ClockHeroColumn(
                            timeText = timeText,
                            dateText = dateText,
                            palette = palette,
                            isWide = false,
                        )
                        DeskStatusDeck(
                            model = model,
                            palette = palette,
                            isWide = false,
                            onOpenInbox = onOpenInbox,
                            onOpenAgents = onOpenAgents,
                            modifier = Modifier.fillMaxWidth(),
                        )
                    }
                }
            }

            // Footer: Deep links (Inbox & Agents ONLY — strictly zero Allow/Deny) + updated time
            Row(
                modifier = Modifier
                    .widthIn(max = 960.dp)
                    .fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                if (model.isRestricted) {
                    Text(
                        text = "POCKETAGENT DESK MONITOR",
                        style = MaterialTheme.typography.labelMedium,
                        fontWeight = FontWeight.SemiBold,
                        color = palette.secondaryText,
                        modifier = Modifier.testTag("deskMonitor.restrictedFooter"),
                    )
                    DeskActionChip(
                        label = "Open PocketAgent",
                        icon = Icons.Rounded.Lock,
                        palette = palette,
                        testTag = "deskMonitor.openAgentsButton",
                        onClick = onOpenAgents,
                    )
                } else {
                    Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                        DeskActionChip(
                            label = "Inbox",
                            icon = Icons.Rounded.Inbox,
                            palette = palette,
                            highlightedColor = if (model.hasBlockingApprovalAlert || model.ciBadge.isFailure) {
                                heroToneColor
                            } else {
                                null
                            },
                            testTag = "deskMonitor.openInboxButton",
                            onClick = onOpenInbox,
                        )
                        DeskActionChip(
                            label = "Agents",
                            icon = Icons.Rounded.SmartToy,
                            palette = palette,
                            testTag = "deskMonitor.openAgentsButton",
                            onClick = onOpenAgents,
                        )
                    }
                    model.lastUpdatedAtEpochMs?.let { updatedMs ->
                        val updatedText = ClockTimeFormat.format(
                            Instant.ofEpochMilli(updatedMs).atZone(ZoneId.systemDefault()),
                        )
                        Text(
                            text = "Updated $updatedText",
                            style = MaterialTheme.typography.labelSmall,
                            fontFamily = FontFamily.Monospace,
                            color = palette.secondaryText,
                            modifier = Modifier.testTag("deskMonitor.updatedAt"),
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun ClockHeroColumn(
    timeText: String,
    dateText: String,
    palette: DeskPalette,
    isWide: Boolean,
    modifier: Modifier = Modifier,
) {
    Column(
        modifier = modifier.testTag("deskMonitor.clock"),
        horizontalAlignment = if (isWide) Alignment.Start else Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Text(
            text = timeText,
            fontSize = if (isWide) 84.sp else 64.sp,
            lineHeight = if (isWide) 88.sp else 68.sp,
            fontWeight = FontWeight.Black,
            fontFamily = FontFamily.SansSerif,
            color = palette.primaryText,
            maxLines = 1,
        )
        Text(
            text = dateText.uppercase(),
            style = MaterialTheme.typography.titleMedium,
            fontWeight = FontWeight.Bold,
            color = palette.secondaryText,
            maxLines = 1,
        )
    }
}

@Composable
private fun DeskStatusDeck(
    model: DeskMonitorWidgetModel,
    palette: DeskPalette,
    isWide: Boolean,
    onOpenInbox: () -> Unit,
    onOpenAgents: () -> Unit,
    modifier: Modifier = Modifier,
) {
    if (model.isRestricted) {
        Surface(
            shape = RoundedCornerShape(24.dp),
            color = palette.cardBackground,
            border = BorderStroke(1.25.dp, palette.cardBorder),
            modifier = modifier
                .fillMaxWidth()
                .clickable(role = Role.Button, onClick = onOpenAgents)
                .testTag("deskMonitor.restrictedCard"),
        ) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 24.dp, vertical = 28.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(18.dp),
            ) {
                Icon(
                    imageVector = iconFor(model.statusIcon),
                    contentDescription = null,
                    tint = palette.primaryText,
                    modifier = Modifier.size(44.dp),
                )
                Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    Text(
                        text = model.restrictedHeadline ?: model.statusBadgeText,
                        style = MaterialTheme.typography.headlineSmall,
                        fontWeight = FontWeight.ExtraBold,
                        color = palette.primaryText,
                        modifier = Modifier.testTag("deskMonitor.restrictedHeadline"),
                    )
                    Text(
                        text = "POCKETAGENT",
                        style = MaterialTheme.typography.labelLarge,
                        fontWeight = FontWeight.Bold,
                        color = palette.secondaryText,
                    )
                }
            }
        }
        return
    }

    val heroSp = if (isWide) model.renderPolicy.heroNumberSpExpanded.sp else model.renderPolicy.heroNumberSpCompact.sp

    Row(
        modifier = modifier
            .fillMaxWidth()
            .height(IntrinsicSize.Min),
        horizontalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        // Left tile: Active Agents -> pocketagent://agents
        Surface(
            shape = RoundedCornerShape(22.dp),
            color = palette.cardBackground,
            border = BorderStroke(
                1.25.dp,
                if (model.activeAgentsCount > 0) palette.blue.copy(alpha = 0.5f) else palette.cardBorder,
            ),
            modifier = Modifier
                .weight(1f)
                .fillMaxHeight()
                .clip(RoundedCornerShape(22.dp))
                .clickable(role = Role.Button, onClick = onOpenAgents)
                .testTag("deskMonitor.agentsCard"),
        ) {
            Column(
                modifier = Modifier
                    .fillMaxHeight()
                    .padding(18.dp),
                verticalArrangement = Arrangement.SpaceBetween,
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Bolt,
                        contentDescription = null,
                        tint = if (model.activeAgentsCount > 0) palette.blue else palette.secondaryText,
                        modifier = Modifier.size(18.dp),
                    )
                    Text(
                        text = "ACTIVE",
                        style = MaterialTheme.typography.labelLarge,
                        fontWeight = FontWeight.ExtraBold,
                        color = palette.secondaryText,
                    )
                }
                Text(
                    text = model.activeAgentsCount.toString(),
                    fontSize = heroSp,
                    lineHeight = heroSp,
                    fontWeight = FontWeight.Black,
                    color = palette.primaryText,
                    maxLines = 1,
                    modifier = Modifier.testTag("deskMonitor.activeAgentsCount"),
                )
                Text(
                    text = if (model.activeAgentsCount == 1) "AGENT" else "AGENTS",
                    style = MaterialTheme.typography.labelMedium,
                    fontWeight = FontWeight.Bold,
                    color = palette.secondaryText,
                )
            }
        }

        // Right tile: Pending Approvals + CI Status -> pocketagent://inbox
        val rightBorder = when {
            model.hasBlockingApprovalAlert -> palette.amber.copy(alpha = 0.65f)
            model.ciBadge.isFailure -> palette.red.copy(alpha = 0.65f)
            else -> palette.cardBorder
        }
        Surface(
            shape = RoundedCornerShape(22.dp),
            color = palette.cardBackground,
            border = BorderStroke(1.25.dp, rightBorder),
            modifier = Modifier
                .weight(1f)
                .fillMaxHeight()
                .clip(RoundedCornerShape(22.dp))
                .clickable(role = Role.Button, onClick = onOpenInbox)
                .testTag("deskMonitor.approvalsCard"),
        ) {
            Column(
                modifier = Modifier
                    .fillMaxHeight()
                    .padding(18.dp),
                verticalArrangement = Arrangement.SpaceBetween,
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Icon(
                        imageVector = if (model.hasBlockingApprovalAlert) {
                            Icons.Rounded.WarningAmber
                        } else {
                            Icons.Rounded.Verified
                        },
                        contentDescription = null,
                        tint = if (model.hasBlockingApprovalAlert) palette.amber else palette.secondaryText,
                        modifier = Modifier.size(18.dp),
                    )
                    Text(
                        text = "APPROVALS",
                        style = MaterialTheme.typography.labelLarge,
                        fontWeight = FontWeight.ExtraBold,
                        color = if (model.hasBlockingApprovalAlert) palette.amber else palette.secondaryText,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                Text(
                    text = model.pendingApprovalsCount.toString(),
                    fontSize = heroSp,
                    lineHeight = heroSp,
                    fontWeight = FontWeight.Black,
                    color = if (model.hasBlockingApprovalAlert) palette.amber else palette.primaryText,
                    maxLines = 1,
                    modifier = Modifier.testTag("deskMonitor.pendingApprovalsCount"),
                )
                if (model.ciBadge.isVisible) {
                    DeskCIBadgePill(badge = model.ciBadge, palette = palette)
                } else {
                    Text(
                        text = "INBOX",
                        style = MaterialTheme.typography.labelMedium,
                        fontWeight = FontWeight.Bold,
                        color = palette.secondaryText,
                    )
                }
            }
        }
    }
}

@Composable
private fun DeskCIBadgePill(
    badge: DeskMonitorCIBadgeState,
    palette: DeskPalette,
) {
    val tint = palette.colorFor(badge.tone)
    val icon = badge.icon ?: DeskMonitorIcon.CI_IDLE
    Surface(
        shape = RoundedCornerShape(999.dp),
        color = palette.chipBackground,
        border = BorderStroke(1.dp, tint.copy(alpha = 0.5f)),
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 9.dp, vertical = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(5.dp),
        ) {
            Icon(
                imageVector = iconFor(icon),
                contentDescription = null,
                tint = tint,
                modifier = Modifier.size(14.dp),
            )
            Text(
                text = badge.shortLabel,
                style = MaterialTheme.typography.labelSmall,
                fontWeight = FontWeight.ExtraBold,
                color = tint,
                maxLines = 1,
                modifier = Modifier.testTag("deskMonitor.ciBadge"),
            )
        }
    }
}

@Composable
private fun DeskActionChip(
    label: String,
    icon: ImageVector,
    palette: DeskPalette,
    highlightedColor: Color? = null,
    testTag: String,
    onClick: () -> Unit,
) {
    val fg = highlightedColor ?: palette.primaryText
    Surface(
        shape = RoundedCornerShape(999.dp),
        color = palette.chipBackground,
        border = BorderStroke(1.dp, highlightedColor?.copy(alpha = 0.55f) ?: palette.cardBorder),
        modifier = Modifier
            .clip(RoundedCornerShape(999.dp))
            .clickable(role = Role.Button, onClick = onClick)
            .testTag(testTag),
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 14.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Icon(
                imageVector = icon,
                contentDescription = null,
                tint = fg,
                modifier = Modifier.size(16.dp),
            )
            Text(
                text = label,
                style = MaterialTheme.typography.labelMedium,
                fontWeight = FontWeight.SemiBold,
                color = fg,
            )
        }
    }
}

private fun iconFor(icon: DeskMonitorIcon): ImageVector = when (icon) {
    DeskMonitorIcon.APPROVAL_ALERT -> Icons.Rounded.WarningAmber
    DeskMonitorIcon.CI_FAIL -> Icons.Rounded.Cancel
    DeskMonitorIcon.CI_RUNNING, DeskMonitorIcon.RUNNING -> Icons.Rounded.Bolt
    DeskMonitorIcon.CI_PASS -> Icons.Rounded.Verified
    DeskMonitorIcon.IDLE, DeskMonitorIcon.CI_IDLE -> Icons.Rounded.CheckCircle
    DeskMonitorIcon.OFFLINE -> Icons.Rounded.WifiOff
    DeskMonitorIcon.LOCKED -> Icons.Rounded.Lock
    DeskMonitorIcon.SIGN_IN -> Icons.Rounded.PersonOutline
    DeskMonitorIcon.SETUP -> Icons.Rounded.Dns
}
