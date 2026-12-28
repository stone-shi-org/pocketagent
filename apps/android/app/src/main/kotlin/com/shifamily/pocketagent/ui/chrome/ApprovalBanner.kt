package com.shifamily.pocketagent.ui.chrome

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.PanTool
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.shifamily.pocketagent.core.ApprovalBannerPayload
import com.shifamily.pocketagent.core.ExternalDisplayLayout
import com.shifamily.pocketagent.core.HostColorBadgeInfo
import com.shifamily.pocketagent.core.NativeHapticStyle
import com.shifamily.pocketagent.ui.theme.PocketColors
import com.shifamily.pocketagent.ui.theme.pocketHoverAndFocusRing

/**
 * Top Material 3 elevated Approval Banner (PA-375) surfaced when a tool approval
 * arrives while viewing Notes, Ink, Home, or another session.
 *
 * Security & privacy invariants:
 * - Displays **only** fixed generic copy (`"Coding Agent — Approval needed"` or
 *   `"Pocket Agent — Approval needed"`) — never commands, diffs, prompts, transcripts,
 *   or file paths.
 * - Never auto-approves: requires an explicit human tap on **Open**, **Deny**, or **Allow**,
 *   has zero timers, and stays strictly hidden & denied while App Lock is active.
 */
@Composable
fun ApprovalBanner(
    banner: ApprovalBannerPayload,
    additionalQueuedCount: Int,
    isLocked: Boolean,
    isDarkSurface: Boolean,
    onOpen: () -> Unit,
    onAllow: () -> Unit,
    onDeny: () -> Unit,
    onHideLocally: () -> Unit,
    onHaptic: (NativeHapticStyle) -> Unit,
    windowWidthDp: Int = 412,
    colorBadge: HostColorBadgeInfo? = null,
    modifier: Modifier = Modifier,
) {
    val containerColor = if (isDarkSurface) Color(0xF2171B22) else Color(0xF7FFFFFF)
    val borderColor = if (isDarkSurface) Color.White.copy(alpha = 0.16f) else PocketColors.BorderStrong
    val primaryText = if (isDarkSurface) Color.White else PocketColors.Text
    val secondaryText = if (isDarkSurface) Color.White.copy(alpha = 0.72f) else PocketColors.TextDim
    val subtleFill = if (isDarkSurface) Color.White.copy(alpha = 0.10f) else Color.Black.copy(alpha = 0.06f)
    val maxBannerWidth = ExternalDisplayLayout.approvalBannerMaxWidthDp(windowWidthDp).dp

    Surface(
        shape = RoundedCornerShape(22.dp),
        color = containerColor,
        border = BorderStroke(1.dp, borderColor),
        tonalElevation = 6.dp,
        shadowElevation = 10.dp,
        modifier = modifier
            .padding(horizontal = 14.dp)
            .widthIn(max = maxBannerWidth)
            .fillMaxWidth()
            .testTag("approvalBanner.container"),
    ) {
        Column(
            modifier = Modifier.padding(horizontal = 14.dp, vertical = 12.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
                modifier = Modifier.fillMaxWidth(),
            ) {
                Box(
                    modifier = Modifier
                        .size(28.dp)
                        .background(PocketColors.Warn, CircleShape),
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(
                        imageVector = Icons.Rounded.PanTool,
                        contentDescription = null,
                        tint = Color.White,
                        modifier = Modifier.size(15.dp),
                    )
                }

                Column(
                    modifier = Modifier.weight(1f),
                    verticalArrangement = Arrangement.spacedBy(2.dp),
                ) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Text(
                            text = banner.agentKind.bannerTitle,
                            style = MaterialTheme.typography.titleSmall,
                            fontWeight = FontWeight.SemiBold,
                            color = primaryText,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier
                                .weight(1f, fill = false)
                                .testTag("approvalBanner.title"),
                        )
                        if (colorBadge != null) {
                            HostColorBadgePill(
                                badge = colorBadge,
                                isDarkSurface = isDarkSurface,
                                compact = true,
                            )
                        }
                    }
                    if (additionalQueuedCount > 0) {
                        Text(
                            text = "+$additionalQueuedCount more waiting",
                            style = MaterialTheme.typography.labelSmall,
                            color = secondaryText,
                            maxLines = 1,
                        )
                    }
                }

                Box(
                    modifier = Modifier
                        .size(28.dp)
                        .clip(CircleShape)
                        .background(subtleFill)
                        .pocketHoverAndFocusRing(
                            shape = CircleShape,
                            isDarkSurface = isDarkSurface,
                            enabled = !isLocked,
                        )
                        .clickable(enabled = !isLocked, role = Role.Button) {
                            if (!isLocked) {
                                onHaptic(NativeHapticStyle.LIGHT)
                                onHideLocally()
                            }
                        }
                        .testTag("approvalBanner.dismissButton")
                        .semantics { contentDescription = "Dismiss banner without deciding" },
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Close,
                        contentDescription = null,
                        tint = secondaryText,
                        modifier = Modifier.size(14.dp),
                    )
                }
            }

            Row(
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                modifier = Modifier.fillMaxWidth(),
            ) {
                BannerActionPill(
                    label = "Open",
                    backgroundColor = subtleFill,
                    contentColor = primaryText,
                    enabled = !isLocked,
                    testTag = "approvalBanner.openButton",
                    modifier = Modifier.weight(1f),
                    onClick = {
                        if (!isLocked) {
                            onHaptic(NativeHapticStyle.LIGHT)
                            onOpen()
                        }
                    },
                )
                BannerActionPill(
                    label = "Deny",
                    backgroundColor = PocketColors.Danger.copy(alpha = if (isDarkSurface) 0.24f else 0.12f),
                    contentColor = PocketColors.Danger,
                    enabled = !isLocked,
                    testTag = "approvalBanner.denyButton",
                    modifier = Modifier.weight(1f),
                    onClick = {
                        if (!isLocked) {
                            onHaptic(NativeHapticStyle.MEDIUM)
                            onDeny()
                        }
                    },
                )
                BannerActionPill(
                    label = "Allow",
                    backgroundColor = PocketColors.Accent,
                    contentColor = PocketColors.OnAccent,
                    enabled = !isLocked,
                    testTag = "approvalBanner.allowButton",
                    modifier = Modifier.weight(1f),
                    onClick = {
                        if (!isLocked) {
                            onHaptic(NativeHapticStyle.MEDIUM)
                            onAllow()
                        }
                    },
                )
            }
        }
    }
}

@Composable
private fun BannerActionPill(
    label: String,
    backgroundColor: Color,
    contentColor: Color,
    enabled: Boolean,
    testTag: String,
    modifier: Modifier = Modifier,
    onClick: () -> Unit,
) {
    Box(
        modifier = modifier
            .heightIn(min = 38.dp)
            .clip(CircleShape)
            .background(backgroundColor)
            .pocketHoverAndFocusRing(
                shape = CircleShape,
                isDarkSurface = contentColor == Color.White,
                enabled = enabled,
            )
            .clickable(enabled = enabled, role = Role.Button, onClick = onClick)
            .testTag(testTag)
            .semantics { contentDescription = label },
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text = label,
            style = MaterialTheme.typography.labelLarge,
            fontWeight = FontWeight.SemiBold,
            color = contentColor,
            maxLines = 1,
        )
    }
}
