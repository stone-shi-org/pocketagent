package com.shifamily.pocketagent.ui.chrome

import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.currentStateAsState
import com.shifamily.pocketagent.core.NativeChatStatusDotState
import com.shifamily.pocketagent.ui.screens.isAnimatorReducedMotion
import com.shifamily.pocketagent.ui.theme.LocalPocketColors
import com.shifamily.pocketagent.ui.theme.rememberHighContrastEnabled

/**
 * Reusable 4-state status indicator dot shared across Android Phone (`NativeHomeScreen`)
 * and Android Tablet / Foldable / DeX (`TabletWideSidebar`, `TabletWideSidebarRows`,
 * `TabletSessionTabBar`) (`PA-463` / `PA-165`).
 *
 * Matches Web `ChatStatusDot.tsx` / `styles.css`:
 * - [NativeChatStatusDotState.APPROVAL] — orange (`Warn`), pulsing (`0.9s` cycle)
 * - [NativeChatStatusDotState.RUNNING] — blue (`Accent`), pulsing (`1.2s` cycle)
 * - [NativeChatStatusDotState.UNREAD] — green (`Ok`), pulsing (`1.6s` cycle)
 * - [NativeChatStatusDotState.IDLE] — yellow (`Idle`, `#D9A300`), steady
 * - [NativeChatStatusDotState.NONE] — renders nothing
 *
 * Allocates [rememberInfiniteTransition] strictly for pulsing states while the host
 * lifecycle is at least [Lifecycle.State.STARTED] and system animator duration scale
 * is non-zero (`Settings.Global.ANIMATOR_DURATION_SCALE != 0f`).
 */
@Composable
fun NativeChatStatusDot(
    state: NativeChatStatusDotState,
    modifier: Modifier = Modifier,
    size: Dp = 8.dp,
    includeSemantics: Boolean = true,
) {
    if (!state.isVisible) return

    val colors = LocalPocketColors.current
    val highContrast = rememberHighContrastEnabled()
    val context = LocalContext.current
    val lifecycleState by LocalLifecycleOwner.current.lifecycle.currentStateAsState()
    val isLifecycleStarted = lifecycleState.isAtLeast(Lifecycle.State.STARTED)
    // Re-check reduced motion whenever lifecycle returns to STARTED/RESUMED so toggling
    // "Remove animations" in Android Settings takes effect immediately on resume.
    val reducedMotion = remember(context, isLifecycleStarted) {
        isAnimatorReducedMotion(context)
    }

    val dotColor = when (state) {
        NativeChatStatusDotState.APPROVAL -> colors.Warn
        NativeChatStatusDotState.RUNNING -> colors.Accent
        NativeChatStatusDotState.UNREAD -> colors.Ok
        NativeChatStatusDotState.IDLE -> colors.Idle
        NativeChatStatusDotState.NONE -> return
    }
    val borderColor = if (highContrast) colors.Text.copy(alpha = 0.38f) else null
    val label = if (includeSemantics) state.accessibilityLabel else null
    val cycleMillis = state.pulseDurationMillis
    val shouldPulse = state.isPulsing && isLifecycleStarted && !reducedMotion

    val baseModifier = modifier
        .testTag("statusDot.${state.wireValue}")
        .let { m ->
            if (label != null) {
                m.semantics {
                    role = Role.Image
                    contentDescription = label
                }
            } else {
                m
            }
        }

    if (shouldPulse && cycleMillis != null) {
        key(state) {
            PulsingStatusDotCircle(
                color = dotColor,
                borderColor = borderColor,
                size = size,
                cycleDurationMillis = cycleMillis,
                modifier = baseModifier,
            )
        }
    } else {
        StaticStatusDotCircle(
            color = dotColor,
            borderColor = borderColor,
            size = size,
            modifier = baseModifier,
        )
    }
}

@Composable
private fun StaticStatusDotCircle(
    color: Color,
    borderColor: Color?,
    size: Dp,
    modifier: Modifier = Modifier,
) {
    val circleMod = modifier
        .size(size)
        .background(color, CircleShape)
        .let { m ->
            if (borderColor != null) m.border(0.75.dp, borderColor, CircleShape) else m
        }
    Box(modifier = circleMod)
}

@Composable
private fun PulsingStatusDotCircle(
    color: Color,
    borderColor: Color?,
    size: Dp,
    cycleDurationMillis: Int,
    modifier: Modifier = Modifier,
) {
    val halfCycleMillis = (cycleDurationMillis / 2).coerceAtLeast(150)
    val transition = rememberInfiniteTransition(label = "NativeChatStatusDot")
    val pulseAlpha by transition.animateFloat(
        initialValue = 1f,
        targetValue = 0.32f,
        animationSpec = infiniteRepeatable(
            animation = tween(durationMillis = halfCycleMillis, easing = FastOutSlowInEasing),
            repeatMode = RepeatMode.Reverse,
        ),
        label = "dotAlpha",
    )
    val pulseScale by transition.animateFloat(
        initialValue = 1f,
        targetValue = 0.88f,
        animationSpec = infiniteRepeatable(
            animation = tween(durationMillis = halfCycleMillis, easing = FastOutSlowInEasing),
            repeatMode = RepeatMode.Reverse,
        ),
        label = "dotScale",
    )

    val circleMod = modifier
        .size(size)
        .graphicsLayer {
            alpha = pulseAlpha
            scaleX = pulseScale
            scaleY = pulseScale
        }
        .background(color, CircleShape)
        .let { m ->
            if (borderColor != null) m.border(0.75.dp, borderColor, CircleShape) else m
        }
    Box(modifier = circleMod)
}
