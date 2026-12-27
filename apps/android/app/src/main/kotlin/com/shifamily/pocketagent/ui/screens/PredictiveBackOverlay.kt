package com.shifamily.pocketagent.ui.screens

import androidx.activity.BackEventCompat
import androidx.activity.compose.BackHandler
import androidx.activity.compose.PredictiveBackHandler
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
import androidx.compose.material3.Icon
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.unit.dp
import com.shifamily.pocketagent.core.NativeHapticStyle
import com.shifamily.pocketagent.core.PredictiveBackDecision
import com.shifamily.pocketagent.core.PredictiveBackPolicy
import com.shifamily.pocketagent.haptics.HapticsManager
import com.shifamily.pocketagent.ui.theme.PocketColors
import com.shifamily.pocketagent.webview.PocketWebViewController
import kotlinx.coroutines.CancellationException

/** Live normalized state reported by Android 14+ Predictive Back `BackEventCompat`. */
data class PredictiveBackProgressState(
    val progress: Float,
    val swipeEdge: Int,
    val touchY: Float,
)

/**
 * Wires Android `OnBackPressedDispatcher` (Predictive Back) to [PredictiveBackPolicy],
 * [PocketWebViewController], and [HapticsManager] (PA-374):
 *
 * - On `DISPATCH_WEB_BACK` (safe detail routes like Chat, Settings, Agents, structured
 *   sessions): intercepts Predictive Back with smooth edge progress feedback, triggers a
 *   threshold `selection` haptic, and dispatches `pocketagent:navigate` `{ action: "back" }`
 *   on commit.
 * - On `ABSORB_PROTECTED_WORKSPACE` (Notes, Ink notebooks/breakouts, xterm terminals,
 *   `/code/`): installs OS edge-gesture exclusion rects on the WebView and absorbs
 *   accidental Back gestures so Ink drawing / Notes editing / terminals are never disrupted.
 * - On `ALLOW_SYSTEM_BACK` (top-level home `#/` / `#/hub`, login, error): leaves both
 *   handlers disabled so Android 14+ native Predictive Back-to-Home runs smoothly.
 */
@Composable
fun WebViewPredictiveBackEffect(
    decision: PredictiveBackDecision,
    excludeEdgeGestures: Boolean,
    controller: PocketWebViewController,
    hapticsManager: HapticsManager,
    isLockedProvider: () -> Boolean,
    onProgressChange: (PredictiveBackProgressState?) -> Unit,
    fallbackDismissHandler: (() -> Unit)? = null,
) {
    LaunchedEffect(controller, excludeEdgeGestures) {
        controller.setExcludeEdgeSystemGestures(excludeEdgeGestures)
    }

    LaunchedEffect(decision) {
        if (decision != PredictiveBackDecision.DISPATCH_WEB_BACK) {
            onProgressChange(null)
        }
    }

    // 1) Safe detail routes: Android 14+ Predictive Back -> `pocketagent:navigate` `action: "back"`
    PredictiveBackHandler(enabled = decision == PredictiveBackDecision.DISPATCH_WEB_BACK) { progressFlow ->
        var didTriggerThresholdHaptic = false
        try {
            progressFlow.collect { backEvent ->
                val clamped = backEvent.progress.coerceIn(0f, 1f)
                onProgressChange(
                    PredictiveBackProgressState(
                        progress = clamped,
                        swipeEdge = backEvent.swipeEdge,
                        touchY = backEvent.touchY,
                    ),
                )
                if (PredictiveBackPolicy.shouldTriggerThresholdHaptic(
                        progress = clamped,
                        alreadyTriggered = didTriggerThresholdHaptic,
                        isLocked = isLockedProvider(),
                    )
                ) {
                    didTriggerThresholdHaptic = true
                    hapticsManager.trigger(
                        style = NativeHapticStyle.SELECTION,
                        isLocked = isLockedProvider(),
                        view = controller.webView,
                    )
                }
            }
            onProgressChange(null)
            val dispatched = controller.dispatchSwipeBackIfAllowed()
            if (dispatched && !didTriggerThresholdHaptic) {
                hapticsManager.trigger(
                    style = NativeHapticStyle.LIGHT,
                    isLocked = isLockedProvider(),
                    view = controller.webView,
                )
            }
        } catch (cancelled: CancellationException) {
            onProgressChange(null)
            throw cancelled
        }
    }

    // 2) Protected interactive workspaces (Notes, Ink, xterm, /code/): absorb accidental Back
    BackHandler(enabled = decision == PredictiveBackDecision.ABSORB_PROTECTED_WORKSPACE) {
        // Intentionally absorbed so edge-back never breaks Notes editing, Ink drawing,
        // xterm terminals, or /code/ IDE sessions. Users exit via explicit topbar controls.
    }

    // 3) Optional sheet fallback when a modal WebView sheet displays a non-protected page
    //    (e.g. a raw artifact preview).
    if (fallbackDismissHandler != null) {
        BackHandler(enabled = decision == PredictiveBackDecision.ALLOW_SYSTEM_BACK) {
            fallbackDismissHandler()
        }
    }
}

/**
 * Material 3 Predictive Back edge affordance displayed subtly along the active swipe edge
 * while the user pulls to pop a safe detail route. Honors reduced-motion preferences.
 */
@Composable
fun PredictiveBackEdgeIndicator(
    state: PredictiveBackProgressState?,
    reducedMotion: Boolean,
    modifier: Modifier = Modifier,
) {
    if (state == null || state.progress <= 0.01f) return
    val density = LocalDensity.current
    val isRightEdge = state.swipeEdge == BackEventCompat.EDGE_RIGHT
    val p = state.progress.coerceIn(0f, 1f)
    val pastThreshold = p >= PredictiveBackPolicy.THRESHOLD_HAPTIC_PROGRESS

    val slidePx = with(density) {
        if (reducedMotion) {
            0f
        } else {
            val offsetDp = (10f + 22f * p).dp
            if (isRightEdge) -offsetDp.toPx() else offsetDp.toPx()
        }
    }
    val scale = if (reducedMotion) 1f else (0.82f + 0.18f * p)
    val alpha = (p * 1.8f).coerceIn(0f, 1f)

    Box(
        modifier = modifier
            .fillMaxSize()
            .testTag("predictiveBack.indicator"),
        contentAlignment = if (isRightEdge) Alignment.CenterEnd else Alignment.CenterStart,
    ) {
        Surface(
            shape = CircleShape,
            color = if (pastThreshold) PocketColors.Accent else PocketColors.Background,
            shadowElevation = if (pastThreshold) 8.dp else 4.dp,
            tonalElevation = 4.dp,
            modifier = Modifier
                .padding(horizontal = 8.dp)
                .size(44.dp)
                .graphicsLayer {
                    translationX = slidePx
                    scaleX = scale
                    scaleY = scale
                    this.alpha = alpha
                },
        ) {
            Box(contentAlignment = Alignment.Center) {
                Icon(
                    imageVector = Icons.AutoMirrored.Rounded.ArrowBack,
                    contentDescription = "Navigate back",
                    tint = if (pastThreshold) PocketColors.OnAccent else PocketColors.Text,
                    modifier = Modifier.size(20.dp),
                )
            }
        }
    }
}
