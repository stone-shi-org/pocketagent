package com.shifamily.pocketagent.wear.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.AutoAwesome
import androidx.compose.material.icons.rounded.Lock
import androidx.compose.material.icons.rounded.Mic
import androidx.compose.material.icons.rounded.PhoneAndroid
import androidx.compose.material.icons.rounded.PhonelinkErase
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material.icons.rounded.Terminal
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.wear.compose.foundation.lazy.ScalingLazyColumn
import androidx.wear.compose.foundation.lazy.items
import androidx.wear.compose.foundation.lazy.rememberScalingLazyListState
import androidx.wear.compose.material.Card
import androidx.wear.compose.material.Chip
import androidx.wear.compose.material.ChipDefaults
import androidx.wear.compose.material.CircularProgressIndicator
import androidx.wear.compose.material.Icon
import androidx.wear.compose.material.ListHeader
import androidx.wear.compose.material.MaterialTheme
import androidx.wear.compose.material.PositionIndicator
import androidx.wear.compose.material.Scaffold
import androidx.wear.compose.material.Text
import androidx.wear.compose.material.TimeText
import androidx.wear.compose.material.Vignette
import androidx.wear.compose.material.VignettePosition
import com.shifamily.pocketagent.core.WatchAgentKind
import com.shifamily.pocketagent.core.WatchCompanionState
import com.shifamily.pocketagent.core.WatchPendingApprovalCard
import com.shifamily.pocketagent.core.WatchReachability

/**
 * Main Wear OS status screen showing server reachability, counts-only agent status,
 * minimal pending-approval cards (generic agent + host labels only), and wrist voice
 * capture entry.
 *
 * Approval invariant: NEVER places Allow or Deny buttons directly on list cards;
 * tapping a card navigates to [WatchApprovalDetailScreen] for explicit confirmation.
 */
@Composable
fun WatchStatusScreen(
    state: WatchCompanionState,
    isRefreshing: Boolean,
    onOpenVoiceCapture: () -> Unit,
    onOpenApproval: (String) -> Unit,
    onRefresh: () -> Unit,
) {
    val listState = rememberScalingLazyListState()
    val summary = state.summary

    val statusColor = when (summary.reachability) {
        WatchReachability.ONLINE -> Color(0xFF22C55E)
        WatchReachability.DEGRADED -> Color(0xFFF59E0B)
        WatchReachability.OFFLINE -> Color(0xFFEF4444)
        WatchReachability.LOCKED,
        WatchReachability.UNAUTHENTICATED,
        WatchReachability.UNCONFIGURED,
        -> Color(0xFFA1A1AA)
    }

    Scaffold(
        timeText = { TimeText() },
        vignette = { Vignette(vignettePosition = VignettePosition.TopAndBottom) },
        positionIndicator = { PositionIndicator(scalingLazyListState = listState) },
    ) {
        ScalingLazyColumn(
            modifier = Modifier.fillMaxSize(),
            state = listState,
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            item {
                ListHeader {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.Center,
                    ) {
                        Box(
                            modifier = Modifier
                                .size(8.dp)
                                .clip(CircleShape)
                                .background(statusColor),
                        )
                        Spacer(modifier = Modifier.width(6.dp))
                        Text(
                            text = summary.serverLabel,
                            style = MaterialTheme.typography.title3,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
            }

            item {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.Center,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        text = summary.reachability.shortLabel,
                        style = MaterialTheme.typography.caption2,
                        color = statusColor,
                    )
                    if (!state.isPhoneReachable) {
                        Spacer(modifier = Modifier.width(6.dp))
                        Icon(
                            imageVector = Icons.Rounded.PhonelinkErase,
                            contentDescription = "Phone not reachable",
                            tint = MaterialTheme.colors.onSurfaceVariant,
                            modifier = Modifier.size(14.dp),
                        )
                    }
                }
            }

            if (summary.reachability.isRestricted) {
                item {
                    RestrictedStateCard(reachability = summary.reachability)
                }
            } else {
                item {
                    CountsSummaryCard(
                        pendingApprovals = summary.pendingApprovalsCount,
                        runningAgents = summary.runningAgentsCount,
                        onlineHosts = summary.onlineHosts,
                        totalHosts = summary.totalHosts,
                    )
                }

                item {
                    Chip(
                        modifier = Modifier.fillMaxWidth(),
                        onClick = onOpenVoiceCapture,
                        label = { Text("Voice Capture", maxLines = 1, overflow = TextOverflow.Ellipsis) },
                        icon = {
                            Icon(
                                imageVector = Icons.Rounded.Mic,
                                contentDescription = null,
                                modifier = Modifier.size(20.dp),
                            )
                        },
                        colors = ChipDefaults.primaryChipColors(),
                    )
                }

                item {
                    ListHeader {
                        Text(
                            text = "Pending Approvals",
                            style = MaterialTheme.typography.caption1,
                            color = MaterialTheme.colors.onSurfaceVariant,
                        )
                    }
                }

                if (summary.pendingApprovals.isEmpty()) {
                    item {
                        Text(
                            text = if (summary.pendingApprovalsCount > 0) {
                                "Open PocketAgent on phone to review."
                            } else {
                                "No pending approvals."
                            },
                            style = MaterialTheme.typography.caption2,
                            color = MaterialTheme.colors.onSurfaceVariant,
                            modifier = Modifier.padding(horizontal = 12.dp, vertical = 4.dp),
                        )
                    }
                } else {
                    items(
                        items = summary.pendingApprovals,
                        key = { it.approvalId },
                    ) { card ->
                        ApprovalListCard(
                            card = card,
                            onClick = { onOpenApproval(card.approvalId) },
                        )
                    }
                }
            }

            item {
                Chip(
                    modifier = Modifier.fillMaxWidth(),
                    enabled = !isRefreshing,
                    onClick = onRefresh,
                    label = {
                        Text(
                            text = if (isRefreshing) "Refreshing…" else "Refresh",
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    },
                    icon = {
                        if (isRefreshing) {
                            CircularProgressIndicator(
                                modifier = Modifier.size(18.dp),
                                strokeWidth = 2.dp,
                            )
                        } else {
                            Icon(
                                imageVector = Icons.Rounded.Refresh,
                                contentDescription = null,
                                modifier = Modifier.size(20.dp),
                            )
                        }
                    },
                    colors = ChipDefaults.secondaryChipColors(),
                )
            }
        }
    }
}

@Composable
private fun RestrictedStateCard(reachability: WatchReachability) {
    val (title, detail, icon) = when (reachability) {
        WatchReachability.LOCKED -> Triple(
            "PocketAgent Locked",
            "Unlock PocketAgent on your phone to view status, approve actions, or capture notes.",
            Icons.Rounded.Lock,
        )

        WatchReachability.UNAUTHENTICATED -> Triple(
            "Sign In Required",
            "Open PocketAgent on your phone and sign in to sync status.",
            Icons.Rounded.PhoneAndroid,
        )

        else -> Triple(
            "Set Up on Phone",
            "Connect a PocketAgent server on your phone first.",
            Icons.Rounded.PhoneAndroid,
        )
    }

    Card(
        onClick = {},
        enabled = false,
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Icon(
                    imageVector = icon,
                    contentDescription = null,
                    modifier = Modifier.size(16.dp),
                    tint = MaterialTheme.colors.secondary,
                )
                Spacer(modifier = Modifier.width(6.dp))
                Text(
                    text = title,
                    style = MaterialTheme.typography.title3,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            Text(
                text = detail,
                style = MaterialTheme.typography.caption2,
                color = MaterialTheme.colors.onSurfaceVariant,
            )
        }
    }
}

@Composable
private fun CountsSummaryCard(
    pendingApprovals: Int,
    runningAgents: Int,
    onlineHosts: Int,
    totalHosts: Int,
) {
    Card(
        onClick = {},
        enabled = false,
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(modifier = Modifier.fillMaxWidth()) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Column(horizontalAlignment = Alignment.Start) {
                    Text(
                        text = pendingApprovals.toString(),
                        style = MaterialTheme.typography.title2,
                        fontWeight = FontWeight.Bold,
                        color = if (pendingApprovals > 0) Color(0xFFF59E0B) else MaterialTheme.colors.onSurface,
                    )
                    Text(
                        text = "Approvals",
                        style = MaterialTheme.typography.caption3,
                        color = MaterialTheme.colors.onSurfaceVariant,
                    )
                }
                Column(horizontalAlignment = Alignment.End) {
                    Text(
                        text = runningAgents.toString(),
                        style = MaterialTheme.typography.title2,
                        fontWeight = FontWeight.Bold,
                        color = if (runningAgents > 0) Color(0xFF60A5FA) else MaterialTheme.colors.onSurface,
                    )
                    Text(
                        text = "Running",
                        style = MaterialTheme.typography.caption3,
                        color = MaterialTheme.colors.onSurfaceVariant,
                    )
                }
            }
            if (totalHosts > 1) {
                Spacer(modifier = Modifier.height(6.dp))
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Text(
                        text = "Hosts online",
                        style = MaterialTheme.typography.caption3,
                        color = MaterialTheme.colors.onSurfaceVariant,
                    )
                    Text(
                        text = "$onlineHosts/$totalHosts",
                        style = MaterialTheme.typography.caption3,
                    )
                }
            }
        }
    }
}

@Composable
private fun ApprovalListCard(
    card: WatchPendingApprovalCard,
    onClick: () -> Unit,
) {
    val icon = when (card.agentKind) {
        WatchAgentKind.CODING -> Icons.Rounded.Terminal
        WatchAgentKind.POCKET -> Icons.Rounded.AutoAwesome
    }

    Chip(
        modifier = Modifier.fillMaxWidth(),
        onClick = onClick,
        label = {
            Text(
                text = card.agentKind.displayLabel,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        },
        secondaryLabel = {
            Text(
                text = card.hostLabel,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        },
        icon = {
            Icon(
                imageVector = icon,
                contentDescription = null,
                tint = Color(0xFFF59E0B),
                modifier = Modifier.size(20.dp),
            )
        },
        colors = ChipDefaults.secondaryChipColors(),
    )
}
