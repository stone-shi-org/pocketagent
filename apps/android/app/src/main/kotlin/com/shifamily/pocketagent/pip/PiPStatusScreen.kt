package com.shifamily.pocketagent.pip

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Lock
import androidx.compose.material.icons.rounded.Mic
import androidx.compose.material.icons.rounded.MicOff
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.shifamily.pocketagent.core.PiPStatusRenderMode
import com.shifamily.pocketagent.core.PiPStatusStateMachine
import com.shifamily.pocketagent.core.PiPStatusTone
import com.shifamily.pocketagent.ui.theme.PocketColors
import kotlinx.coroutines.delay

/**
 * Compact Jetpack Compose status card rendered inside `MainActivity` whenever the Activity
 * is in Android Picture-in-Picture mode (`PA-385`).
 *
 * Security & privacy invariants:
 * - Displays **ONLY** counts-only running agents + pending approvals + generic phase +
 *   optional generic voice badge (`"Voice live"` / `"Voice muted"`).
 * - **Never** displays prompts, shell commands, session titles, repo/branch names, diffs,
 *   or transcripts.
 * - Immediately renders a neutral redacted placeholder (`"PocketAgent"` / `"Locked"` / `"Idle"`)
 *   with zero counts whenever App Lock engages, the user logs out, or activity finishes.
 */
@Composable
fun PiPStatusScreen(
    state: PiPStatusStateMachine,
    modifier: Modifier = Modifier,
) {
    var nowEpochSec by remember { mutableLongStateOf(System.currentTimeMillis() / 1_000L) }

    val needsLiveTimer = state.renderMode == PiPStatusRenderMode.ACTIVE &&
        state.status.sanitizedStartedAtEpochSec != null &&
        state.status.boundedRunningAgents > 0
    LaunchedEffect(needsLiveTimer) {
        while (needsLiveTimer) {
            nowEpochSec = System.currentTimeMillis() / 1_000L
            delay(1_000L)
        }
    }

    val snapshot = state.displaySnapshot(nowEpochSec = nowEpochSec)

    val accentColor = when (snapshot.tone) {
        PiPStatusTone.APPROVAL,
        PiPStatusTone.FAILED,
        -> PocketColors.Danger

        PiPStatusTone.RUNNING -> PocketColors.Accent
        PiPStatusTone.PASSED -> PocketColors.Ok
        PiPStatusTone.NEUTRAL -> Color.White.copy(alpha = 0.45f)
    }

    Box(
        modifier = modifier
            .fillMaxSize()
            .background(PocketColors.Console)
            .testTag("pipStatus.card"),
    ) {
        if (snapshot.isRedacted) {
            // Strictly neutral placeholder when locked, logged out, or idle (zero counts).
            Column(
                modifier = Modifier
                    .fillMaxSize()
                    .padding(14.dp)
                    .testTag("pipStatus.redactedPlaceholder"),
                verticalArrangement = Arrangement.Center,
                horizontalAlignment = Alignment.CenterHorizontally,
            ) {
                if (snapshot.renderMode == PiPStatusRenderMode.REDACTED_LOCKED) {
                    Icon(
                        imageVector = Icons.Rounded.Lock,
                        contentDescription = "Locked",
                        tint = Color.White.copy(alpha = 0.72f),
                        modifier = Modifier.size(20.dp),
                    )
                    Spacer(modifier = Modifier.size(6.dp))
                }
                Text(
                    text = snapshot.headline,
                    color = Color.White,
                    fontSize = 14.sp,
                    fontWeight = FontWeight.Bold,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.testTag("pipStatus.headline"),
                )
                Text(
                    text = snapshot.subtitle,
                    color = Color.White.copy(alpha = 0.68f),
                    fontSize = 11.sp,
                    fontWeight = FontWeight.Medium,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.testTag("pipStatus.subtitle"),
                )
            }
        } else {
            Row(
                modifier = Modifier
                    .fillMaxSize()
                    .padding(horizontal = 10.dp, vertical = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                // Left tone stripe
                Box(
                    modifier = Modifier
                        .width(4.dp)
                        .fillMaxHeight(0.84f)
                        .background(accentColor, RoundedCornerShape(2.dp)),
                )

                Spacer(modifier = Modifier.width(10.dp))

                Column(
                    modifier = Modifier
                        .weight(1f)
                        .fillMaxHeight(),
                    verticalArrangement = Arrangement.SpaceBetween,
                ) {
                    // Header row: status dot + brand + optional voice badge + count pill
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(5.dp),
                            modifier = Modifier.weight(1f),
                        ) {
                            Box(
                                modifier = Modifier
                                    .size(7.dp)
                                    .background(accentColor, CircleShape),
                            )
                            Text(
                                text = "POCKETAGENT",
                                color = Color.White.copy(alpha = 0.68f),
                                fontSize = 9.sp,
                                fontWeight = FontWeight.SemiBold,
                                letterSpacing = 0.6.sp,
                                maxLines = 1,
                            )
                            if (snapshot.voiceStatusLabel != null) {
                                Icon(
                                    imageVector = if (state.isVoiceMuted) Icons.Rounded.MicOff else Icons.Rounded.Mic,
                                    contentDescription = snapshot.voiceStatusLabel,
                                    tint = if (state.isVoiceMuted) PocketColors.Warn else PocketColors.Ok,
                                    modifier = Modifier
                                        .size(11.dp)
                                        .testTag("pipStatus.voiceBadge"),
                                )
                            }
                        }

                        if (snapshot.badgeCount > 0) {
                            val badgeText = if (snapshot.badgeCount > 99) "99+" else snapshot.badgeCount.toString()
                            Surface(
                                shape = CircleShape,
                                color = accentColor,
                                modifier = Modifier.testTag("pipStatus.badge"),
                            ) {
                                Text(
                                    text = badgeText,
                                    color = Color.White,
                                    fontSize = 10.sp,
                                    fontWeight = FontWeight.Bold,
                                    maxLines = 1,
                                    modifier = Modifier.padding(horizontal = 6.dp, vertical = 1.dp),
                                )
                            }
                        }
                    }

                    // Middle: generic phase headline + generic subtitle
                    Column(verticalArrangement = Arrangement.spacedBy(1.dp)) {
                        Text(
                            text = snapshot.headline,
                            style = MaterialTheme.typography.labelLarge,
                            color = Color.White,
                            fontSize = 13.sp,
                            lineHeight = 16.sp,
                            fontWeight = FontWeight.Bold,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.testTag("pipStatus.headline"),
                        )
                        Text(
                            text = snapshot.subtitle,
                            color = Color.White.copy(alpha = 0.74f),
                            fontSize = 10.sp,
                            lineHeight = 13.sp,
                            fontWeight = FontWeight.Medium,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.testTag("pipStatus.subtitle"),
                        )
                    }

                    // Bottom counts-only chips (strictly integer counts, never commands or titles)
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        if (snapshot.runningAgents > 0) {
                            PiPCountChip(
                                text = "${snapshot.runningAgents} running",
                                bg = PocketColors.Accent.copy(alpha = 0.24f),
                                fg = Color(0xFF9EC5FF),
                                testTag = "pipStatus.runningCount",
                            )
                        }
                        if (snapshot.pendingApprovals > 0) {
                            PiPCountChip(
                                text = if (snapshot.pendingApprovals == 1) {
                                    "1 approval"
                                } else {
                                    "${snapshot.pendingApprovals} approvals"
                                },
                                bg = PocketColors.Danger.copy(alpha = 0.28f),
                                fg = Color(0xFFFFB4AE),
                                testTag = "pipStatus.approvalCount",
                            )
                        }
                        val ciBadge = snapshot.ciBadgeLabel
                        if (snapshot.runningAgents == 0 && snapshot.pendingApprovals == 0 && ciBadge != null) {
                            PiPCountChip(
                                text = ciBadge,
                                bg = accentColor.copy(alpha = 0.22f),
                                fg = Color.White.copy(alpha = 0.90f),
                                testTag = "pipStatus.ciChip",
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun PiPCountChip(
    text: String,
    bg: Color,
    fg: Color,
    testTag: String,
) {
    Surface(
        shape = RoundedCornerShape(6.dp),
        color = bg,
        modifier = Modifier
            .semantics(mergeDescendants = true) {}
            .testTag(testTag),
    ) {
        Text(
            text = text,
            color = fg,
            fontSize = 10.sp,
            fontWeight = FontWeight.SemiBold,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp),
        )
    }
}
