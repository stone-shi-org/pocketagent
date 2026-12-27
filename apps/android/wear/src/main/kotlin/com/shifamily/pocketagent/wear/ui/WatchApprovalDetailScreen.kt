package com.shifamily.pocketagent.wear.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.AutoAwesome
import androidx.compose.material.icons.rounded.CheckCircle
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.Terminal
import androidx.compose.material.icons.rounded.Warning
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.wear.compose.foundation.lazy.ScalingLazyColumn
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
import com.shifamily.pocketagent.core.WatchApprovalDecision
import com.shifamily.pocketagent.core.WatchApprovalDecisionResponse
import com.shifamily.pocketagent.core.WatchApprovalResultStatus
import com.shifamily.pocketagent.core.WatchCompanionState
import com.shifamily.pocketagent.core.WatchPendingApprovalCard
import kotlinx.coroutines.launch

/**
 * Explicit wrist confirmation screen for a single pending approval.
 *
 * Safety invariants:
 * - Displays ONLY generic fixed agent labels (`Coding Agent` / `Pocket Agent`),
 *   sanitized `hostLabel`, and short opaque ID tag — never shell commands, prompts, or paths.
 * - Requires explicit human tap on **Allow** or **Deny** — NEVER auto-approves and
 *   NEVER times out into Allow.
 * - Immediately disables interactive buttons whenever phone App Lock / restricted state engages.
 */
@Composable
fun WatchApprovalDetailScreen(
    approvalId: String,
    card: WatchPendingApprovalCard?,
    state: WatchCompanionState,
    onSubmitDecision: suspend (String, WatchApprovalDecision) -> WatchApprovalDecisionResponse,
) {
    val listState = rememberScalingLazyListState()
    val scope = rememberCoroutineScope()
    val haptics = LocalHapticFeedback.current

    var isSubmitting by remember { mutableStateOf(false) }
    var response by remember(approvalId) {
        mutableStateOf(state.approvalResponsesById[approvalId])
    }

    LaunchedEffect(state.approvalResponsesById[approvalId]) {
        state.approvalResponsesById[approvalId]?.let { response = it }
    }

    val isResolvedOrTerminal = response?.let {
        it.status.clearsPendingCardLocally || it.status == WatchApprovalResultStatus.DUPLICATE
    } ?: false

    val isRestricted = state.summary.reachability.isRestricted
    val canInteract = !isSubmitting && !isResolvedOrTerminal && !isRestricted && card != null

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
                    Text(
                        text = "Approval",
                        style = MaterialTheme.typography.title3,
                    )
                }
            }

            if (card == null && response == null) {
                item {
                    Text(
                        text = if (isRestricted) {
                            "Unlock PocketAgent on phone to review."
                        } else {
                            "This approval is no longer pending."
                        },
                        style = MaterialTheme.typography.caption2,
                        color = MaterialTheme.colors.onSurfaceVariant,
                        modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp),
                    )
                }
            } else {
                if (card != null) {
                    item {
                        val icon = when (card.agentKind) {
                            WatchAgentKind.CODING -> Icons.Rounded.Terminal
                            WatchAgentKind.POCKET -> Icons.Rounded.AutoAwesome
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
                                        tint = Color(0xFFF59E0B),
                                        modifier = Modifier.size(16.dp),
                                    )
                                    Spacer(modifier = Modifier.width(6.dp))
                                    Text(
                                        text = card.agentKind.displayLabel,
                                        style = MaterialTheme.typography.title3,
                                        maxLines = 2,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                }
                                Text(
                                    text = card.hostLabel,
                                    style = MaterialTheme.typography.caption1,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                                Text(
                                    text = "Approval ${card.shortOpaqueTag}",
                                    style = MaterialTheme.typography.caption3,
                                    fontFamily = FontFamily.Monospace,
                                    color = MaterialTheme.colors.onSurfaceVariant,
                                )
                            }
                        }
                    }

                    item {
                        Text(
                            text = "Review details on phone if unsure. Decisions are never auto-approved.",
                            style = MaterialTheme.typography.caption3,
                            color = MaterialTheme.colors.onSurfaceVariant,
                            modifier = Modifier.padding(horizontal = 8.dp),
                        )
                    }
                }

                val currentResponse = response
                if (currentResponse != null) {
                    item {
                        Card(
                            onClick = {},
                            enabled = false,
                            modifier = Modifier.fillMaxWidth(),
                        ) {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                Icon(
                                    imageVector = if (currentResponse.status.isSuccess) {
                                        Icons.Rounded.CheckCircle
                                    } else {
                                        Icons.Rounded.Warning
                                    },
                                    contentDescription = null,
                                    tint = if (currentResponse.status.isSuccess) {
                                        Color(0xFF22C55E)
                                    } else {
                                        Color(0xFFF59E0B)
                                    },
                                    modifier = Modifier.size(16.dp),
                                )
                                Text(
                                    text = currentResponse.message,
                                    style = MaterialTheme.typography.caption2,
                                )
                            }
                        }
                    }
                }

                if (isSubmitting) {
                    item {
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(vertical = 8.dp),
                            horizontalArrangement = Arrangement.Center,
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            CircularProgressIndicator(
                                modifier = Modifier.size(20.dp),
                                strokeWidth = 2.dp,
                            )
                            Spacer(modifier = Modifier.width(8.dp))
                            Text(
                                text = "Sending…",
                                style = MaterialTheme.typography.caption2,
                            )
                        }
                    }
                } else if (!isResolvedOrTerminal && card != null) {
                    item {
                        Chip(
                            modifier = Modifier.fillMaxWidth(),
                            enabled = canInteract,
                            onClick = {
                                if (!canInteract) return@Chip
                                isSubmitting = true
                                scope.launch {
                                    val result = onSubmitDecision(card.approvalId, WatchApprovalDecision.ALLOW)
                                    isSubmitting = false
                                    response = result
                                    haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                                }
                            },
                            label = { Text("Allow", maxLines = 1) },
                            icon = {
                                Icon(
                                    imageVector = Icons.Rounded.CheckCircle,
                                    contentDescription = null,
                                    modifier = Modifier.size(20.dp),
                                )
                            },
                            colors = ChipDefaults.chipColors(
                                backgroundColor = Color(0xFF16A34A),
                                contentColor = Color(0xFFFFFFFF),
                            ),
                        )
                    }

                    item {
                        Chip(
                            modifier = Modifier.fillMaxWidth(),
                            enabled = canInteract,
                            onClick = {
                                if (!canInteract) return@Chip
                                isSubmitting = true
                                scope.launch {
                                    val result = onSubmitDecision(card.approvalId, WatchApprovalDecision.DENY)
                                    isSubmitting = false
                                    response = result
                                    haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                                }
                            },
                            label = { Text("Deny", maxLines = 1) },
                            icon = {
                                Icon(
                                    imageVector = Icons.Rounded.Close,
                                    contentDescription = null,
                                    modifier = Modifier.size(20.dp),
                                )
                            },
                            colors = ChipDefaults.chipColors(
                                backgroundColor = Color(0xFFDC2626),
                                contentColor = Color(0xFFFFFFFF),
                            ),
                        )
                    }
                }
            }
        }
    }
}
