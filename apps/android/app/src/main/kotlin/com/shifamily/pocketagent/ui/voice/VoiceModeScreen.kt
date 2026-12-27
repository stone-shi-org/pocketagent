package com.shifamily.pocketagent.ui.voice

import androidx.activity.compose.BackHandler
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.ChevronRight
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.FrontHand
import androidx.compose.material.icons.rounded.GraphicEq
import androidx.compose.material.icons.rounded.KeyboardArrowDown
import androidx.compose.material.icons.rounded.Mic
import androidx.compose.material.icons.rounded.MicOff
import androidx.compose.material.icons.rounded.VerifiedUser
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.State
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.shifamily.pocketagent.core.ExternalDisplayLayout
import com.shifamily.pocketagent.core.NativeHapticStyle
import com.shifamily.pocketagent.core.NativeVoiceCaptionRole
import com.shifamily.pocketagent.core.NativeVoiceMode
import com.shifamily.pocketagent.core.NativeVoicePhase
import com.shifamily.pocketagent.core.VoiceModeState
import com.shifamily.pocketagent.ui.theme.PocketColors
import com.shifamily.pocketagent.ui.theme.pocketHoverAndFocusRing
import kotlin.math.PI
import kotlin.math.cos
import kotlin.math.min
import kotlin.math.pow
import kotlin.math.sin

/**
 * Full-screen native Compose Voice Mode overlay (PA-383, mirrors iOS PA-356 `VoiceModeView`).
 *
 * Features:
 * - **120 Hz reactive Compose `Canvas` orb + 36 harmonic waveform spokes** ticking directly on
 *   `withFrameNanos` (zero recomposition overhead; honors reduced motion).
 * - **Giant eyes-free Push-to-Talk / Interrupt tap surface** filling the center viewport.
 * - **Strictly in-memory active-turn caption feed** (never persisted or logged; wiped
 *   immediately on Minimize, End, App Lock, logout, server switch, or session end).
 * - **Large eyes-free Mute / Talk-Interrupt / End / Minimize controls**, pending-approval
 *   jump pill (never auto-approving), turn-boundary haptics, and automatic `KeepAwake` lease.
 */
@Composable
fun VoiceModeScreen(
    state: VoiceModeState,
    windowWidthDp: Int,
    reducedMotion: Boolean,
    onPrimaryTap: () -> Unit,
    onToggleMute: () -> Unit,
    onEnd: () -> Unit,
    onMinimize: () -> Unit,
    onOpenApprovals: (() -> Unit)? = null,
    onHaptic: (NativeHapticStyle) -> Unit = {},
    modifier: Modifier = Modifier,
) {
    if (state.isLocked || !state.isPresented) return

    BackHandler(onBack = onMinimize)

    val phase = state.effectivePhase
    val phaseColor = remember(state.voice.muted, phase) {
        when {
            state.voice.muted -> PocketColors.Warn
            phase == NativeVoicePhase.SPEAKING -> PocketColors.Ok
            phase == NativeVoicePhase.LISTENING -> PocketColors.Accent
            phase == NativeVoicePhase.THINKING ||
                phase == NativeVoicePhase.CONNECTING ||
                phase == NativeVoicePhase.RECONNECTING -> Color(0xFF6B8FFF)
            else -> Color.White.copy(alpha = 0.65f)
        }
    }

    val primaryActionTitle = remember(
        state.isInterruptActionPrimary,
        state.voice.active,
        state.voice.muted,
        state.displayMode,
    ) {
        when {
            state.isInterruptActionPrimary -> "Tap anywhere to interrupt"
            !state.voice.active -> "Tap anywhere to start voice"
            state.voice.muted -> "Muted · Tap to speak"
            state.displayMode == NativeVoiceMode.PTT -> "Tap anywhere to stop"
            else -> "Listening · Tap to talk / toggle"
        }
    }

    val maxCaptionWidth = remember(windowWidthDp) {
        ExternalDisplayLayout.voiceModeCaptionMaxWidthDp(windowWidthDp).dp
    }

    val backdropBrush = remember(phaseColor, state.visualEnergy, reducedMotion) {
        if (reducedMotion) {
            Brush.verticalGradient(
                colors = listOf(Color(0xFF0D1017), Color(0xFF0D1017)),
            )
        } else {
            Brush.verticalGradient(
                colors = listOf(
                    Color(0xFF0A0F1C),
                    Color(0xFF121726),
                    Color(0xFF080A12),
                ),
            )
        }
    }

    Box(
        modifier = modifier
            .fillMaxSize()
            .background(backdropBrush)
            .testTag("voiceMode.container"),
    ) {
        // Subtle center ambient glow matching current phase & audio energy
        if (!reducedMotion) {
            Canvas(modifier = Modifier.fillMaxSize()) {
                val glowAlpha = (0.22f + state.visualEnergy.toFloat() * 0.18f).coerceIn(0.12f, 0.45f)
                val radius = min(size.width, size.height) * 0.62f
                drawCircle(
                    brush = Brush.radialGradient(
                        colors = listOf(
                            phaseColor.copy(alpha = glowAlpha),
                            Color.Transparent,
                        ),
                        center = center,
                        radius = radius,
                    ),
                    radius = radius,
                    center = center,
                )
            }
        }

        Column(
            modifier = Modifier
                .fillMaxSize()
                .statusBarsPadding()
                .navigationBarsPadding(),
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            // Top header bar
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 20.dp, vertical = 12.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Column(
                    modifier = Modifier.weight(1f),
                    verticalArrangement = Arrangement.spacedBy(2.dp),
                ) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Box(
                            modifier = Modifier
                                .size(8.dp)
                                .background(
                                    color = when {
                                        !state.voice.active -> Color.White.copy(alpha = 0.40f)
                                        state.voice.muted -> PocketColors.Warn
                                        else -> PocketColors.Ok
                                    },
                                    shape = CircleShape,
                                ),
                        )
                        Text(
                            text = state.displayMode.displayTitle,
                            style = MaterialTheme.typography.titleMedium,
                            fontWeight = FontWeight.SemiBold,
                            color = Color.White,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.testTag("voiceMode.modeTitle"),
                        )
                    }
                    val hostLabel = state.hostLabel
                    if (!hostLabel.isNullOrBlank()) {
                        Text(
                            text = hostLabel,
                            style = MaterialTheme.typography.labelMedium,
                            color = Color.White.copy(alpha = 0.68f),
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.testTag("voiceMode.hostLabel"),
                        )
                    }
                }

                Box(
                    modifier = Modifier
                        .size(42.dp)
                        .clip(CircleShape)
                        .background(Color.White.copy(alpha = 0.14f))
                        .pocketHoverAndFocusRing(
                            shape = CircleShape,
                            isDarkSurface = true,
                        )
                        .clickable(role = Role.Button) {
                            onHaptic(NativeHapticStyle.LIGHT)
                            onMinimize()
                        }
                        .testTag("voiceMode.minimizeButton")
                        .semantics { contentDescription = "Minimize Voice Mode" },
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(
                        imageVector = Icons.Rounded.KeyboardArrowDown,
                        contentDescription = null,
                        tint = Color.White,
                        modifier = Modifier.size(22.dp),
                    )
                }
            }

            // Pending approvals pill (read-only jump to review — never auto-approves)
            if (state.pendingApprovalsCount > 0) {
                Surface(
                    shape = CircleShape,
                    color = PocketColors.Warn.copy(alpha = 0.22f),
                    border = BorderStroke(1.dp, PocketColors.Warn.copy(alpha = 0.55f)),
                    modifier = Modifier
                        .padding(horizontal = 20.dp, vertical = 4.dp)
                        .widthIn(max = maxCaptionWidth)
                        .fillMaxWidth()
                        .clip(CircleShape)
                        .clickable(enabled = onOpenApprovals != null, role = Role.Button) {
                            onHaptic(NativeHapticStyle.WARNING)
                            onOpenApprovals?.invoke()
                        }
                        .testTag("voiceMode.approvalPill"),
                ) {
                    Row(
                        modifier = Modifier.padding(horizontal = 14.dp, vertical = 10.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.VerifiedUser,
                            contentDescription = null,
                            tint = PocketColors.Warn,
                            modifier = Modifier.size(18.dp),
                        )
                        Text(
                            text = if (state.pendingApprovalsCount == 1) {
                                "1 approval waiting · Open to review"
                            } else {
                                "${state.pendingApprovalsCount} approvals waiting · Open to review"
                            },
                            style = MaterialTheme.typography.labelMedium,
                            fontWeight = FontWeight.SemiBold,
                            color = Color.White,
                            modifier = Modifier.weight(1f),
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        Icon(
                            imageVector = Icons.Rounded.ChevronRight,
                            contentDescription = null,
                            tint = Color.White.copy(alpha = 0.72f),
                            modifier = Modifier.size(18.dp),
                        )
                    }
                }
            }

            // Giant eyes-free tap-anywhere Push-to-Talk / Interrupt area
            Box(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth()
                    .clickable(
                        interactionSource = remember { MutableInteractionSource() },
                        indication = null,
                        role = Role.Button,
                    ) {
                        if (!state.isLocked) {
                            onHaptic(NativeHapticStyle.LIGHT)
                            onPrimaryTap()
                        }
                    }
                    .testTag("voiceMode.primaryActionArea")
                    .semantics { contentDescription = primaryActionTitle },
                contentAlignment = Alignment.Center,
            ) {
                Column(
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(18.dp),
                    modifier = Modifier.padding(horizontal = 24.dp),
                ) {
                    VoiceModeReactiveOrbCanvas(
                        micLevel = if (state.voice.muted) 0.0 else state.voice.level,
                        playbackLevel = state.voice.playbackLevel,
                        isMuted = state.voice.muted,
                        isActive = state.voice.active,
                        accentColor = phaseColor,
                        reducedMotion = reducedMotion,
                        modifier = Modifier
                            .size(236.dp)
                            .testTag("voiceMode.reactiveOrb"),
                    )

                    Column(
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Text(
                            text = if (state.voice.muted) "Muted" else phase.displayLabel,
                            style = MaterialTheme.typography.headlineSmall,
                            fontWeight = FontWeight.SemiBold,
                            color = Color.White,
                            modifier = Modifier.testTag("voiceMode.phaseLabel"),
                        )
                        Text(
                            text = primaryActionTitle,
                            style = MaterialTheme.typography.bodyMedium,
                            fontWeight = FontWeight.Medium,
                            color = Color.White.copy(alpha = 0.72f),
                            textAlign = TextAlign.Center,
                        )
                    }
                }
            }

            // Strictly in-memory active-turn caption feed
            val captions = state.effectiveCaptions
            val captionScrollState = rememberScrollState()
            LaunchedEffect(captions.lastOrNull()?.id, captions.lastOrNull()?.text) {
                if (captions.isNotEmpty()) {
                    captionScrollState.animateScrollTo(captionScrollState.maxValue)
                }
            }

            Surface(
                shape = RoundedCornerShape(18.dp),
                color = Color.White.copy(alpha = 0.08f),
                border = BorderStroke(1.dp, Color.White.copy(alpha = 0.14f)),
                modifier = Modifier
                    .padding(horizontal = 20.dp)
                    .padding(bottom = 18.dp)
                    .widthIn(max = maxCaptionWidth)
                    .fillMaxWidth()
                    .testTag("voiceMode.captionFeed"),
            ) {
                if (captions.isEmpty()) {
                    Text(
                        text = if (state.voice.active) {
                            "Live turn captions appear here while open and clear automatically when closed."
                        } else {
                            "Ready for hands-free conversation."
                        },
                        style = MaterialTheme.typography.bodySmall,
                        color = Color.White.copy(alpha = 0.56f),
                        textAlign = TextAlign.Center,
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 16.dp, vertical = 14.dp)
                            .testTag("voiceMode.captionEmptyHint"),
                    )
                } else {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .heightIn(max = 136.dp)
                            .verticalScroll(captionScrollState)
                            .padding(horizontal = 14.dp, vertical = 10.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        captions.forEach { line ->
                            Column(
                                modifier = Modifier.fillMaxWidth(),
                                verticalArrangement = Arrangement.spacedBy(2.dp),
                            ) {
                                Text(
                                    text = line.role.displayLabel,
                                    style = MaterialTheme.typography.labelSmall,
                                    fontWeight = FontWeight.SemiBold,
                                    color = if (line.role == NativeVoiceCaptionRole.USER) {
                                        Color(0xFF85C2FF)
                                    } else {
                                        Color(0xFF7AE6A6)
                                    },
                                )
                                Text(
                                    text = line.text,
                                    style = MaterialTheme.typography.bodyMedium,
                                    color = Color.White.copy(alpha = if (line.isFinal) 0.94f else 0.80f),
                                )
                            }
                        }
                    }
                }
            }

            // Giant eyes-free bottom control bar: Mute | Talk/Interrupt/Start | End
            Row(
                modifier = Modifier
                    .padding(horizontal = 28.dp)
                    .padding(bottom = 26.dp),
                horizontalArrangement = Arrangement.spacedBy(26.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                if (state.displayMode.supportsMute) {
                    val muteEnabled = state.voice.active && !state.isLocked
                    Column(
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Box(
                            modifier = Modifier
                                .size(68.dp)
                                .clip(CircleShape)
                                .background(
                                    when {
                                        !muteEnabled -> Color.White.copy(alpha = 0.08f)
                                        state.voice.muted -> PocketColors.Warn
                                        else -> Color.White.copy(alpha = 0.16f)
                                    },
                                )
                                .pocketHoverAndFocusRing(
                                    shape = CircleShape,
                                    isDarkSurface = true,
                                    enabled = muteEnabled,
                                )
                                .clickable(enabled = muteEnabled, role = Role.Button) {
                                    onHaptic(NativeHapticStyle.SELECTION)
                                    onToggleMute()
                                }
                                .testTag("voiceMode.muteButton")
                                .semantics {
                                    contentDescription = if (state.voice.muted) "Unmute microphone" else "Mute microphone"
                                },
                            contentAlignment = Alignment.Center,
                        ) {
                            Icon(
                                imageVector = if (state.voice.muted) Icons.Rounded.MicOff else Icons.Rounded.Mic,
                                contentDescription = null,
                                tint = Color.White.copy(alpha = if (muteEnabled) 1f else 0.42f),
                                modifier = Modifier.size(26.dp),
                            )
                        }
                        Text(
                            text = if (state.voice.muted) "Unmute" else "Mute",
                            style = MaterialTheme.typography.labelMedium,
                            color = Color.White.copy(alpha = if (muteEnabled) 0.84f else 0.42f),
                        )
                    }
                }

                // Giant primary PTT / Interrupt button
                Column(
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Box(
                        modifier = Modifier
                            .size(84.dp)
                            .shadow(elevation = 14.dp, shape = CircleShape, ambientColor = phaseColor, spotColor = phaseColor)
                            .clip(CircleShape)
                            .background(phaseColor)
                            .pocketHoverAndFocusRing(
                                shape = CircleShape,
                                isDarkSurface = true,
                                enabled = !state.isLocked,
                            )
                            .clickable(enabled = !state.isLocked, role = Role.Button) {
                                onHaptic(NativeHapticStyle.LIGHT)
                                onPrimaryTap()
                            }
                            .testTag("voiceMode.pttInterruptButton")
                            .semantics {
                                contentDescription = if (state.isInterruptActionPrimary) {
                                    "Interrupt assistant"
                                } else {
                                    "Push to talk"
                                }
                            },
                        contentAlignment = Alignment.Center,
                    ) {
                        Icon(
                            imageVector = when {
                                state.isInterruptActionPrimary -> Icons.Rounded.FrontHand
                                state.voice.active -> Icons.Rounded.GraphicEq
                                else -> Icons.Rounded.Mic
                            },
                            contentDescription = null,
                            tint = Color.White,
                            modifier = Modifier.size(32.dp),
                        )
                    }
                    Text(
                        text = when {
                            state.isInterruptActionPrimary -> "Interrupt"
                            state.voice.active -> "Talk"
                            else -> "Start"
                        },
                        style = MaterialTheme.typography.labelMedium,
                        fontWeight = FontWeight.SemiBold,
                        color = Color.White,
                    )
                }

                // Giant red End button
                Column(
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Box(
                        modifier = Modifier
                            .size(68.dp)
                            .clip(CircleShape)
                            .background(PocketColors.Danger)
                            .pocketHoverAndFocusRing(
                                shape = CircleShape,
                                isDarkSurface = true,
                                enabled = !state.isLocked,
                            )
                            .clickable(enabled = !state.isLocked, role = Role.Button) {
                                onHaptic(NativeHapticStyle.MEDIUM)
                                onEnd()
                            }
                            .testTag("voiceMode.endButton")
                            .semantics { contentDescription = "End Voice Mode" },
                        contentAlignment = Alignment.Center,
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.Close,
                            contentDescription = null,
                            tint = Color.White,
                            modifier = Modifier.size(28.dp),
                        )
                    }
                    Text(
                        text = "End",
                        style = MaterialTheme.typography.labelMedium,
                        color = Color.White.copy(alpha = 0.84f),
                    )
                }
            }
        }
    }
}

/**
 * Hardware-composited 120 Hz reactive orb and 36 harmonic radial waveform spokes drawn via
 * Compose `drawBehind` driven by [rememberInfiniteTransition] (native display vsync up to 120 Hz,
 * paused cleanly under reduced motion). Reads animation phase exclusively inside the draw scope
 * so zero recompositions occur per frame.
 */
@Composable
private fun VoiceModeReactiveOrbCanvas(
    micLevel: Double,
    playbackLevel: Double,
    isMuted: Boolean,
    isActive: Boolean,
    accentColor: Color,
    reducedMotion: Boolean,
    modifier: Modifier = Modifier,
) {
    val phaseState: State<Float> = if (reducedMotion) {
        remember { mutableFloatStateOf(0f) }
    } else {
        val infiniteTransition = rememberInfiniteTransition(label = "voiceModeOrb")
        // Continuous 60 s linear phase cycle (`0..60s`) so dual harmonic waves never jump at loop boundaries.
        infiniteTransition.animateFloat(
            initialValue = 0f,
            targetValue = 60f,
            animationSpec = infiniteRepeatable(
                animation = tween(durationMillis = 60_000, easing = LinearEasing),
                repeatMode = RepeatMode.Restart,
            ),
            label = "voiceModeOrbPhase",
        )
    }

    Spacer(
        modifier = modifier.drawBehind {
            val t = if (reducedMotion) 0.0 else phaseState.value.toDouble()
            val rawEnergy = if (isMuted) 0.0 else maxOf(micLevel, playbackLevel).coerceIn(0.0, 1.0)
            val shapedEnergy = rawEnergy.pow(0.55).coerceIn(0.0, 1.0)

            val minDim = min(size.width, size.height)
            val baseRadius = minDim * 0.27f
            val breathe = if (reducedMotion) 0f else (sin(t * 2.2) * (if (isActive) 4.5 else 2.0)).toFloat() * density
            val orbRadius = baseRadius + (shapedEnergy * 22.0).toFloat() * density + breathe

            // 3 outer reactive halo rings
            for (ringIndex in 0 until 3) {
                val ringProgress = (ringIndex + 1).toDouble()
                val ringRadius = orbRadius +
                    (ringProgress * 15.0).toFloat() * density +
                    (shapedEnergy * ringProgress * 9.0).toFloat() * density
                val ringAlpha = ((0.28 - ringProgress * 0.07) * (0.55 + shapedEnergy * 0.7))
                    .coerceIn(0.06, 0.55)
                    .toFloat()
                drawCircle(
                    color = accentColor.copy(alpha = ringAlpha),
                    radius = ringRadius,
                    center = center,
                    style = Stroke(width = (if (ringIndex == 0) 2.0f else 1.25f) * density),
                )
            }

            // 36 radial harmonic waveform spokes around the orb perimeter
            val barCount = 36
            val spokeStrokeWidth = 2.5f * density
            val spokeAlpha = (0.32 + shapedEnergy * 0.58).coerceIn(0.25, 0.92).toFloat()
            for (idx in 0 until barCount) {
                val angle = (idx.toDouble() / barCount.toDouble()) * (PI * 2.0)
                val waveA = sin(angle * 3.0 + t * 4.2)
                val waveB = cos(angle * 5.0 - t * 3.1)
                val harmonic = (waveA * 0.6 + waveB * 0.4 + 1.0) * 0.5
                val barLen = (4.0 + shapedEnergy * (22.0 * harmonic + 8.0)).toFloat() * density
                val innerR = orbRadius + 4f * density
                val outerR = innerR + barLen
                val cosA = cos(angle).toFloat()
                val sinA = sin(angle).toFloat()
                drawLine(
                    color = accentColor.copy(alpha = spokeAlpha),
                    start = Offset(center.x + cosA * innerR, center.y + sinA * innerR),
                    end = Offset(center.x + cosA * outerR, center.y + sinA * outerR),
                    strokeWidth = spokeStrokeWidth,
                    cap = StrokeCap.Round,
                )
            }

            // Core glowing radial-gradient orb
            val highlightCenter = Offset(
                x = center.x - orbRadius * 0.22f,
                y = center.y - orbRadius * 0.22f,
            )
            drawCircle(
                brush = Brush.radialGradient(
                    colors = listOf(
                        Color.White.copy(alpha = 0.88f),
                        accentColor.copy(alpha = 0.95f),
                        accentColor.copy(alpha = 0.45f),
                    ),
                    center = highlightCenter,
                    radius = (orbRadius * 1.15f).coerceAtLeast(1f),
                ),
                radius = orbRadius.coerceAtLeast(1f),
                center = center,
            )
        },
    )
}
