package com.shifamily.pocketagent.ui.screens

import android.content.Context
import android.provider.Settings
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.EnterTransition
import androidx.compose.animation.core.EaseInOut
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeOut
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.unit.dp
import com.shifamily.pocketagent.ui.theme.PocketAgentBrandMark
import com.shifamily.pocketagent.ui.theme.PocketColors

/**
 * Crossfading container for [LaunchSkeleton] shown while the initial `WebView` document
 * commits and paints, then smoothly faded out over 220 ms (or immediately under reduced motion).
 *
 * Callers must omit this overlay completely while App Lock or a connection error banner is
 * active so neither is ever obscured or competes with the skeleton.
 */
@Composable
fun LaunchSkeletonOverlay(
    visible: Boolean,
    isSplitLayout: Boolean,
    modifier: Modifier = Modifier,
) {
    val reducedMotion = rememberReducedMotionEnabled()
    AnimatedVisibility(
        visible = visible,
        enter = EnterTransition.None,
        exit = fadeOut(
            animationSpec = tween(durationMillis = if (reducedMotion) 0 else 220),
        ),
        modifier = modifier,
    ) {
        LaunchSkeleton(
            isSplitLayout = isSplitLayout,
            reducedMotion = reducedMotion,
            modifier = Modifier.fillMaxSize(),
        )
    }
}

/**
 * Lightweight native launch skeleton matching PocketAgent's light palette while
 * the initial Chromium `WebView` document commits and paints (PA-373, mirroring iOS PA-346).
 *
 * Strictly displays generic placeholder geometry and the brand mark — NEVER renders
 * stale server names, session titles, chat messages, or terminal text.
 */
@Composable
fun LaunchSkeleton(
    isSplitLayout: Boolean,
    reducedMotion: Boolean = rememberReducedMotionEnabled(),
    modifier: Modifier = Modifier,
) {
    val pulseAlpha = if (reducedMotion) {
        1f
    } else {
        val transition = rememberInfiniteTransition(label = "launchSkeletonPulse")
        val animated by transition.animateFloat(
            initialValue = 0.95f,
            targetValue = 0.55f,
            animationSpec = infiniteRepeatable(
                animation = tween(durationMillis = 1050, easing = EaseInOut),
                repeatMode = RepeatMode.Reverse,
            ),
            label = "launchSkeletonAlpha",
        )
        animated
    }

    BoxWithConstraints(
        modifier = modifier
            .fillMaxSize()
            .background(PocketColors.Background)
            .testTag("shell.launchSkeleton")
            .clearAndSetSemantics {
                contentDescription = "Loading PocketAgent"
            },
    ) {
        val useSplit = isSplitLayout && maxWidth >= 760.dp
        if (useSplit) {
            SplitLayoutSkeleton(pulseAlpha = pulseAlpha)
        } else {
            CompactLayoutSkeleton(pulseAlpha = pulseAlpha)
        }
    }
}

@Composable
private fun CompactLayoutSkeleton(pulseAlpha: Float) {
    Column(
        modifier = Modifier
            .fillMaxSize()
            .padding(horizontal = 16.dp, vertical = 14.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            PocketAgentBrandMark(size = 32.dp)
            Box(
                modifier = Modifier
                    .width(132.dp)
                    .height(18.dp)
                    .clip(RoundedCornerShape(6.dp))
                    .background(PocketColors.Elevated),
            )
            Spacer(modifier = Modifier.weight(1f))
            Box(
                modifier = Modifier
                    .size(30.dp)
                    .clip(CircleShape)
                    .background(PocketColors.Elevated),
            )
        }

        Box(
            modifier = Modifier
                .fillMaxWidth()
                .height(38.dp)
                .clip(RoundedCornerShape(12.dp))
                .background(PocketColors.Elevated),
        )

        Column(
            modifier = Modifier
                .fillMaxWidth()
                .alpha(pulseAlpha),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            listOf(0.78f, 0.62f, 0.78f, 0.72f).forEach { fraction ->
                SkeletonCard(widthFraction = fraction)
            }
        }
    }
}

@Composable
private fun SplitLayoutSkeleton(pulseAlpha: Float) {
    Row(modifier = Modifier.fillMaxSize()) {
        Column(
            modifier = Modifier
                .width(280.dp)
                .fillMaxHeight()
                .background(PocketColors.Elevated)
                .padding(horizontal = 14.dp, vertical = 14.dp),
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                PocketAgentBrandMark(size = 28.dp)
                Box(
                    modifier = Modifier
                        .width(112.dp)
                        .height(15.dp)
                        .clip(RoundedCornerShape(6.dp))
                        .background(PocketColors.Border),
                )
            }

            Surface(
                shape = RoundedCornerShape(10.dp),
                color = PocketColors.Background,
                border = BorderStroke(1.dp, PocketColors.Border),
                modifier = Modifier
                    .fillMaxWidth()
                    .height(34.dp),
            ) {}

            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .alpha(pulseAlpha),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                repeat(5) { idx ->
                    Box(
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(if (idx == 0) 48.dp else 40.dp)
                            .clip(RoundedCornerShape(10.dp))
                            .background(PocketColors.Background),
                    )
                }
            }
        }

        Box(
            modifier = Modifier
                .width(1.dp)
                .fillMaxHeight()
                .background(PocketColors.Border),
        )

        Box(
            modifier = Modifier
                .weight(1f)
                .fillMaxHeight()
                .background(PocketColors.Background),
            contentAlignment = Alignment.Center,
        ) {
            Column(
                modifier = Modifier.alpha(pulseAlpha),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(14.dp),
            ) {
                PocketAgentBrandMark(size = 48.dp)
                Box(
                    modifier = Modifier
                        .width(148.dp)
                        .height(12.dp)
                        .clip(RoundedCornerShape(4.dp))
                        .background(PocketColors.Elevated),
                )
            }
        }
    }
}

@Composable
private fun SkeletonCard(widthFraction: Float) {
    Surface(
        shape = RoundedCornerShape(14.dp),
        color = PocketColors.Elevated,
        border = BorderStroke(0.75.dp, PocketColors.Border),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(14.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Box(
                modifier = Modifier
                    .fillMaxWidth(widthFraction)
                    .height(14.dp)
                    .clip(RoundedCornerShape(5.dp))
                    .background(PocketColors.Border),
            )
            Box(
                modifier = Modifier
                    .width(140.dp)
                    .height(11.dp)
                    .clip(RoundedCornerShape(4.dp))
                    .background(PocketColors.Border.copy(alpha = 0.65f)),
            )
        }
    }
}

@Composable
internal fun rememberReducedMotionEnabled(): Boolean {
    val context = LocalContext.current
    return remember(context) { isAnimatorReducedMotion(context) }
}

internal fun isAnimatorReducedMotion(context: Context): Boolean = try {
    Settings.Global.getFloat(
        context.contentResolver,
        Settings.Global.ANIMATOR_DURATION_SCALE,
        1f,
    ) == 0f
} catch (_: Exception) {
    false
}
