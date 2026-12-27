package com.shifamily.pocketagent.ui.chrome

import androidx.compose.animation.core.animateDpAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.CloseFullscreen
import androidx.compose.material.icons.rounded.Headphones
import androidx.compose.material.icons.rounded.Mic
import androidx.compose.material.icons.rounded.MicOff
import androidx.compose.material.icons.rounded.OpenInFull
import androidx.compose.material.icons.rounded.Stop
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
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
import com.shifamily.pocketagent.core.NativeHapticStyle
import com.shifamily.pocketagent.core.NativeVoiceHUDStateMachine
import com.shifamily.pocketagent.core.NativeVoiceMode
import com.shifamily.pocketagent.core.VoiceStateSyncPayload
import com.shifamily.pocketagent.ui.theme.PocketColors
import com.shifamily.pocketagent.ui.theme.pocketHoverAndFocusRing

/**
 * Floating Material 3 Voice HUD (PA-375) rendered while Gemini Live, Live Listen,
 * Note Dictation, or Push-to-Talk capture is active and unlocked.
 *
 * Displays strictly fixed generic mode labels (never transcripts, prompts, or secrets),
 * reactive audio-level bars, **Mute/Unmute** (for continuous voice modes), **Stop**,
 * and **Expand** (toggling an expanded Material 3 voice control card with audio route info).
 */
@Composable
fun VoiceHUD(
    voice: VoiceStateSyncPayload,
    isExpanded: Boolean,
    isLocked: Boolean,
    isDarkSurface: Boolean,
    reducedMotion: Boolean,
    audioOutputRouteLabel: String,
    onToggleMute: () -> Unit,
    onStop: () -> Unit,
    onToggleExpanded: () -> Unit,
    onHaptic: (NativeHapticStyle) -> Unit,
    modifier: Modifier = Modifier,
) {
    val mode = voice.mode ?: NativeVoiceMode.LIVE_LISTEN
    val containerColor = if (isDarkSurface) Color(0xF2171B22) else Color(0xF7FFFFFF)
    val borderColor = if (isDarkSurface) Color.White.copy(alpha = 0.16f) else PocketColors.BorderStrong
    val primaryText = if (isDarkSurface) Color.White else PocketColors.Text
    val secondaryText = if (isDarkSurface) Color.White.copy(alpha = 0.72f) else PocketColors.TextDim
    val subtleFill = if (isDarkSurface) Color.White.copy(alpha = 0.10f) else Color.Black.copy(alpha = 0.06f)
    val dotColor = if (voice.muted) PocketColors.Warn else PocketColors.Danger

    if (isExpanded) {
        val expandedBars = NativeVoiceHUDStateMachine.barLevels(
            level = voice.level,
            muted = voice.muted,
            barCount = 9,
        )
        Surface(
            shape = RoundedCornerShape(24.dp),
            color = containerColor,
            border = BorderStroke(1.dp, borderColor),
            tonalElevation = 8.dp,
            shadowElevation = 12.dp,
            modifier = modifier
                .padding(horizontal = 14.dp)
                .widthIn(max = 420.dp)
                .fillMaxWidth()
                .testTag("voiceHUD.expandedCard"),
        ) {
            Column(
                modifier = Modifier.padding(horizontal = 16.dp, vertical = 14.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Box(
                        modifier = Modifier
                            .size(10.dp)
                            .background(dotColor, CircleShape),
                    )
                    Column(modifier = Modifier.weight(1f)) {
                        Text(
                            text = mode.displayTitle,
                            style = MaterialTheme.typography.titleSmall,
                            fontWeight = FontWeight.SemiBold,
                            color = primaryText,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            Text(
                                text = if (voice.muted) "Muted" else "Live",
                                style = MaterialTheme.typography.labelSmall,
                                color = if (voice.muted) PocketColors.Warn else secondaryText,
                            )
                            Text(
                                text = "·",
                                style = MaterialTheme.typography.labelSmall,
                                color = secondaryText,
                            )
                            Icon(
                                imageVector = Icons.Rounded.Headphones,
                                contentDescription = null,
                                tint = secondaryText,
                                modifier = Modifier.size(12.dp),
                            )
                            Text(
                                text = audioOutputRouteLabel,
                                style = MaterialTheme.typography.labelSmall,
                                color = secondaryText,
                                maxLines = 1,
                            )
                        }
                    }

                    Box(
                        modifier = Modifier
                            .size(34.dp)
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
                                    onToggleExpanded()
                                }
                            }
                            .testTag("voiceHUD.collapseButton")
                            .semantics { contentDescription = "Collapse Voice HUD" },
                        contentAlignment = Alignment.Center,
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.CloseFullscreen,
                            contentDescription = null,
                            tint = primaryText,
                            modifier = Modifier.size(16.dp),
                        )
                    }
                }

                // Expanded reactive audio-level bars
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(32.dp),
                    horizontalArrangement = Arrangement.spacedBy(6.dp, Alignment.CenterHorizontally),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    expandedBars.forEach { level ->
                        val targetHeight = (level * 30.0).coerceIn(5.0, 30.0).dp
                        val animatedHeight by animateDpAsState(
                            targetValue = targetHeight,
                            animationSpec = tween(durationMillis = if (reducedMotion) 0 else 80),
                            label = "voiceBarExpanded",
                        )
                        Box(
                            modifier = Modifier
                                .width(5.dp)
                                .height(animatedHeight)
                                .clip(CircleShape)
                                .background(
                                    if (voice.muted) secondaryText.copy(alpha = 0.42f) else PocketColors.Accent,
                                ),
                        )
                    }
                }

                Row(
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    if (mode.supportsMute) {
                        Box(
                            modifier = Modifier
                                .weight(1f)
                                .height(40.dp)
                                .clip(CircleShape)
                                .background(if (voice.muted) PocketColors.Warn else subtleFill)
                                .pocketHoverAndFocusRing(
                                    shape = CircleShape,
                                    isDarkSurface = isDarkSurface || voice.muted,
                                    enabled = !isLocked,
                                )
                                .clickable(enabled = !isLocked, role = Role.Button) {
                                    if (!isLocked) {
                                        onHaptic(NativeHapticStyle.SELECTION)
                                        onToggleMute()
                                    }
                                }
                                .testTag("voiceHUD.muteButton")
                                .semantics {
                                    contentDescription = if (voice.muted) "Unmute microphone" else "Mute microphone"
                                },
                            contentAlignment = Alignment.Center,
                        ) {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                Icon(
                                    imageVector = if (voice.muted) Icons.Rounded.MicOff else Icons.Rounded.Mic,
                                    contentDescription = null,
                                    tint = if (voice.muted) Color.White else primaryText,
                                    modifier = Modifier.size(16.dp),
                                )
                                Text(
                                    text = if (voice.muted) "Unmute" else "Mute",
                                    style = MaterialTheme.typography.labelLarge,
                                    fontWeight = FontWeight.SemiBold,
                                    color = if (voice.muted) Color.White else primaryText,
                                )
                            }
                        }
                    }

                    Box(
                        modifier = Modifier
                            .weight(1f)
                            .height(40.dp)
                            .clip(CircleShape)
                            .background(PocketColors.Danger)
                            .pocketHoverAndFocusRing(
                                shape = CircleShape,
                                isDarkSurface = true,
                                enabled = !isLocked,
                            )
                            .clickable(enabled = !isLocked, role = Role.Button) {
                                if (!isLocked) {
                                    onHaptic(NativeHapticStyle.MEDIUM)
                                    onStop()
                                }
                            }
                            .testTag("voiceHUD.stopButton")
                            .semantics { contentDescription = "Stop ${mode.displayTitle}" },
                        contentAlignment = Alignment.Center,
                    ) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            Icon(
                                imageVector = Icons.Rounded.Stop,
                                contentDescription = null,
                                tint = Color.White,
                                modifier = Modifier.size(16.dp),
                            )
                            Text(
                                text = "Stop",
                                style = MaterialTheme.typography.labelLarge,
                                fontWeight = FontWeight.SemiBold,
                                color = Color.White,
                            )
                        }
                    }
                }
            }
        }
        return
    }

    // Compact floating Voice HUD capsule pill
    val compactBars = NativeVoiceHUDStateMachine.barLevels(
        level = voice.level,
        muted = voice.muted,
        barCount = 5,
    )
    Surface(
        shape = CircleShape,
        color = containerColor,
        border = BorderStroke(1.dp, borderColor),
        tonalElevation = 6.dp,
        shadowElevation = 10.dp,
        modifier = modifier.testTag("voiceHUD.container"),
    ) {
        Row(
            modifier = Modifier.padding(start = 14.dp, end = 8.dp, top = 7.dp, bottom = 7.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(9.dp),
        ) {
            Box(
                modifier = Modifier
                    .size(8.dp)
                    .background(dotColor, CircleShape),
            )

            Row(
                modifier = Modifier.height(18.dp),
                horizontalArrangement = Arrangement.spacedBy(3.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                compactBars.forEach { level ->
                    val targetHeight = (level * 18.0).coerceIn(4.0, 18.0).dp
                    val animatedHeight by animateDpAsState(
                        targetValue = targetHeight,
                        animationSpec = tween(durationMillis = if (reducedMotion) 0 else 80),
                        label = "voiceBarCompact",
                    )
                    Box(
                        modifier = Modifier
                            .width(3.dp)
                            .height(animatedHeight)
                            .clip(CircleShape)
                            .background(
                                if (voice.muted) secondaryText.copy(alpha = 0.45f) else PocketColors.Accent,
                            ),
                    )
                }
            }

            Column(verticalArrangement = Arrangement.spacedBy(1.dp)) {
                Text(
                    text = mode.compactTitle,
                    style = MaterialTheme.typography.labelMedium,
                    fontWeight = FontWeight.SemiBold,
                    color = primaryText,
                    maxLines = 1,
                )
                Text(
                    text = if (voice.muted) "Muted" else "Live",
                    style = MaterialTheme.typography.labelSmall,
                    color = if (voice.muted) PocketColors.Warn else secondaryText,
                    maxLines = 1,
                )
            }

            // Expand button
            Box(
                modifier = Modifier
                    .size(32.dp)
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
                            onToggleExpanded()
                        }
                    }
                    .testTag("voiceHUD.expandButton")
                    .semantics { contentDescription = "Expand Voice HUD" },
                contentAlignment = Alignment.Center,
            ) {
                Icon(
                    imageVector = Icons.Rounded.OpenInFull,
                    contentDescription = null,
                    tint = primaryText,
                    modifier = Modifier.size(14.dp),
                )
            }

            // Mute / Unmute button
            if (mode.supportsMute) {
                Box(
                    modifier = Modifier
                        .size(32.dp)
                        .clip(CircleShape)
                        .background(if (voice.muted) PocketColors.Warn else subtleFill)
                        .pocketHoverAndFocusRing(
                            shape = CircleShape,
                            isDarkSurface = isDarkSurface || voice.muted,
                            enabled = !isLocked,
                        )
                        .clickable(enabled = !isLocked, role = Role.Button) {
                            if (!isLocked) {
                                onHaptic(NativeHapticStyle.SELECTION)
                                onToggleMute()
                            }
                        }
                        .testTag("voiceHUD.muteButton")
                        .semantics {
                            contentDescription = if (voice.muted) "Unmute microphone" else "Mute microphone"
                        },
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(
                        imageVector = if (voice.muted) Icons.Rounded.MicOff else Icons.Rounded.Mic,
                        contentDescription = null,
                        tint = if (voice.muted) Color.White else primaryText,
                        modifier = Modifier.size(15.dp),
                    )
                }
            }

            // Stop button
            Box(
                modifier = Modifier
                    .size(32.dp)
                    .clip(CircleShape)
                    .background(PocketColors.Danger)
                    .pocketHoverAndFocusRing(
                        shape = CircleShape,
                        isDarkSurface = true,
                        enabled = !isLocked,
                    )
                    .clickable(enabled = !isLocked, role = Role.Button) {
                        if (!isLocked) {
                            onHaptic(NativeHapticStyle.MEDIUM)
                            onStop()
                        }
                    }
                    .testTag("voiceHUD.stopButton")
                    .semantics { contentDescription = "Stop ${mode.displayTitle}" },
                contentAlignment = Alignment.Center,
            ) {
                Icon(
                    imageVector = Icons.Rounded.Stop,
                    contentDescription = null,
                    tint = Color.White,
                    modifier = Modifier.size(15.dp),
                )
            }
        }
    }
}
