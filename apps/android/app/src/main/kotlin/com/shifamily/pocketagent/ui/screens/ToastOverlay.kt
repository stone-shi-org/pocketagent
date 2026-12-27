package com.shifamily.pocketagent.ui.screens

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.EnterTransition
import androidx.compose.animation.ExitTransition
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.CheckCircle
import androidx.compose.material.icons.rounded.ContentCopy
import androidx.compose.material.icons.rounded.Info
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.shifamily.pocketagent.core.AppLockPolicy
import com.shifamily.pocketagent.core.BridgeMessage
import com.shifamily.pocketagent.core.NativeToastKind
import com.shifamily.pocketagent.core.NativeToastPayload
import com.shifamily.pocketagent.core.NativeToastValidator
import com.shifamily.pocketagent.ui.theme.PocketColors
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import java.util.UUID

data class NativeToastItem(
    val id: String = UUID.randomUUID().toString(),
    val payload: NativeToastPayload,
)

/**
 * Window-scoped presenter for transient native floating pill toasts (PA-377, mirrors iOS
 * `ToastPresenter`), such as `"Copied from terminal"` after an OSC52 clipboard write.
 *
 * Strictly denied and cleared while App Lock is active; never logs or persists toast text
 * or clipboard contents.
 */
@Stable
class ToastPresenter(
    private val scope: CoroutineScope,
) {
    var currentToast: NativeToastItem? by mutableStateOf(null)
        private set

    private var dismissJob: Job? = null

    fun show(
        payload: NativeToastPayload,
        isLocked: Boolean,
        durationMs: Long = NativeToastValidator.DEFAULT_DURATION_MS,
    ) {
        if (!AppLockPolicy.allows(BridgeMessage.ShowToast(payload), isLocked = isLocked)) {
            dismiss()
            return
        }
        dismissJob?.cancel()
        val item = NativeToastItem(payload = payload)
        currentToast = item
        dismissJob = scope.launch {
            delay(durationMs.coerceAtLeast(0L))
            if (currentToast?.id == item.id) {
                currentToast = null
            }
            dismissJob = null
        }
    }

    fun dismiss() {
        dismissJob?.cancel()
        dismissJob = null
        currentToast = null
    }
}

/**
 * Transient floating pill toast rendered near the top of the shell.
 *
 * Strictly non-interactive (no clickable/pointer-consuming modifiers) so it never
 * intercepts terminal scrolling, selection, or pinch-to-zoom gestures.
 */
@Composable
fun ToastOverlay(
    toast: NativeToastItem?,
    isDarkSurface: Boolean,
    reducedMotion: Boolean = false,
    modifier: Modifier = Modifier,
) {
    AnimatedVisibility(
        visible = toast != null,
        enter = if (reducedMotion) EnterTransition.None else slideInVertically { -it / 2 } + fadeIn(),
        exit = if (reducedMotion) ExitTransition.None else slideOutVertically { -it / 2 } + fadeOut(),
        modifier = modifier,
    ) {
        val activeToast = toast ?: return@AnimatedVisibility
        val containerColor = if (isDarkSurface) Color(0xF01C222C) else Color(0xF5FFFFFF)
        val borderColor = if (isDarkSurface) Color.White.copy(alpha = 0.16f) else PocketColors.BorderStrong
        val textColor = if (isDarkSurface) PocketColors.ConsoleText else PocketColors.Text
        val (icon, iconTint) = when (activeToast.payload.kind) {
            NativeToastKind.CLIPBOARD -> Icons.Rounded.ContentCopy to PocketColors.Accent
            NativeToastKind.SUCCESS -> Icons.Rounded.CheckCircle to PocketColors.Ok
            NativeToastKind.INFO -> Icons.Rounded.Info to PocketColors.Accent
        }

        Surface(
            shape = CircleShape,
            color = containerColor,
            border = BorderStroke(1.dp, borderColor),
            shadowElevation = 6.dp,
            tonalElevation = 2.dp,
            modifier = Modifier
                .padding(horizontal = 16.dp)
                .widthIn(max = 360.dp)
                .semantics { liveRegion = LiveRegionMode.Polite }
                .testTag("toast.container"),
        ) {
            Row(
                modifier = Modifier.padding(horizontal = 14.dp, vertical = 9.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Icon(
                    imageVector = icon,
                    contentDescription = null,
                    tint = iconTint,
                    modifier = Modifier.size(16.dp),
                )
                Text(
                    text = activeToast.payload.message,
                    style = MaterialTheme.typography.labelLarge,
                    fontWeight = FontWeight.SemiBold,
                    color = textColor,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.testTag("toast.message"),
                )
            }
        }
    }
}
