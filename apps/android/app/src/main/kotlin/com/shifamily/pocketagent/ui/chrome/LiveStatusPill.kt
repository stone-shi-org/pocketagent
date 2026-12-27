package com.shifamily.pocketagent.ui.chrome

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectDragGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.OpenInNew
import androidx.compose.material.icons.rounded.ChevronRight
import androidx.compose.material.icons.rounded.PictureInPictureAlt
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import com.shifamily.pocketagent.core.LiveStatusPillCorner
import com.shifamily.pocketagent.core.NativeHapticStyle
import com.shifamily.pocketagent.core.NativeLiveStatusPillStateMachine
import com.shifamily.pocketagent.ui.theme.PocketColors
import com.shifamily.pocketagent.ui.theme.pocketHoverAndFocusRing
import kotlin.math.roundToInt

/**
 * Draggable, collapsible Material 3 corner status capsule (PA-375) rendered on
 * Tablet / unfolded Foldable Notes & Ink Breakout windows whenever background agents
 * are running or waiting on an approval.
 *
 * Snaps cleanly across all four corners so it never obstructs stylus strokes, and
 * tapping launches Agents/Approvals in an adjacent multi-window (or in-place fallback).
 */
@Composable
fun LiveStatusPill(
    state: NativeLiveStatusPillStateMachine,
    isDarkSurface: Boolean,
    onOpenAgents: () -> Unit,
    onToggleCollapsed: () -> Unit,
    onHaptic: (NativeHapticStyle) -> Unit,
    canStartPiP: Boolean = false,
    onPopOutPiP: (() -> Unit)? = null,
    modifier: Modifier = Modifier,
) {
    val density = LocalDensity.current
    var corner by remember { mutableStateOf(LiveStatusPillCorner.BOTTOM_END) }
    var dragOffsetX by remember { mutableFloatStateOf(0f) }
    var dragOffsetY by remember { mutableFloatStateOf(0f) }

    val containerColor = if (isDarkSurface) Color(0xF0171B22) else Color(0xF5FFFFFF)
    val borderColor = if (isDarkSurface) Color.White.copy(alpha = 0.16f) else PocketColors.BorderStrong
    val primaryText = if (isDarkSurface) Color.White else PocketColors.Text
    val secondaryText = if (isDarkSurface) Color.White.copy(alpha = 0.72f) else PocketColors.TextDim
    val subtleFill = if (isDarkSurface) Color.White.copy(alpha = 0.10f) else Color.Black.copy(alpha = 0.06f)
    val dotColor = if (state.hasPendingApprovals) PocketColors.Danger else PocketColors.Ok

    val alignment = when (corner) {
        LiveStatusPillCorner.TOP_START -> Alignment.TopStart
        LiveStatusPillCorner.TOP_END -> Alignment.TopEnd
        LiveStatusPillCorner.BOTTOM_START -> Alignment.BottomStart
        LiveStatusPillCorner.BOTTOM_END -> Alignment.BottomEnd
    }

    BoxWithConstraints(modifier = modifier.fillMaxSize()) {
        val widthPx = with(density) { maxWidth.toPx() }
        val heightPx = with(density) { maxHeight.toPx() }
        val maxDragX = (widthPx - with(density) { 120.dp.toPx() }).coerceAtLeast(40f)
        val maxDragY = (heightPx - with(density) { 140.dp.toPx() }).coerceAtLeast(40f)

        Box(
            modifier = Modifier
                .align(alignment)
                .padding(start = 14.dp, end = 14.dp, top = 56.dp, bottom = 22.dp)
                .offset {
                    IntOffset(
                        x = dragOffsetX.coerceIn(-maxDragX, maxDragX).roundToInt(),
                        y = dragOffsetY.coerceIn(-maxDragY, maxDragY).roundToInt(),
                    )
                }
                .pointerInput(corner, widthPx, heightPx) {
                    detectDragGestures(
                        onDragEnd = {
                            corner = NativeLiveStatusPillStateMachine.snapToCorner(
                                currentCorner = corner,
                                dragDeltaX = dragOffsetX,
                                dragDeltaY = dragOffsetY,
                                containerWidthPx = widthPx,
                                containerHeightPx = heightPx,
                            )
                            dragOffsetX = 0f
                            dragOffsetY = 0f
                        },
                        onDragCancel = {
                            dragOffsetX = 0f
                            dragOffsetY = 0f
                        },
                        onDrag = { change, dragAmount ->
                            change.consume()
                            dragOffsetX += dragAmount.x
                            dragOffsetY += dragAmount.y
                        },
                    )
                }
                .testTag("liveStatusPill.container"),
        ) {
            Surface(
                shape = CircleShape,
                color = containerColor,
                border = BorderStroke(1.dp, borderColor),
                tonalElevation = 6.dp,
                shadowElevation = 10.dp,
            ) {
                if (state.isCollapsed) {
                    Row(
                        modifier = Modifier
                            .clip(CircleShape)
                            .pocketHoverAndFocusRing(
                                shape = CircleShape,
                                isDarkSurface = isDarkSurface,
                                enabled = !state.isLocked,
                            )
                            .clickable(enabled = !state.isLocked, role = Role.Button) {
                                if (!state.isLocked) {
                                    onHaptic(NativeHapticStyle.SELECTION)
                                    onToggleCollapsed()
                                }
                            }
                            .padding(horizontal = 12.dp, vertical = 9.dp)
                            .testTag("liveStatusPill.collapseToggleButton")
                            .semantics {
                                contentDescription = state.statusLabel ?: "Expand live status pill"
                            },
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Box(
                            modifier = Modifier
                                .size(8.dp)
                                .background(dotColor, CircleShape),
                        )
                        Text(
                            text = state.collapsedBadgeCount.toString(),
                            style = MaterialTheme.typography.labelMedium,
                            fontWeight = FontWeight.Bold,
                            color = primaryText,
                            maxLines = 1,
                        )
                    }
                } else {
                    Row(
                        modifier = Modifier.padding(end = 6.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        Row(
                            modifier = Modifier
                                .clip(CircleShape)
                                .pocketHoverAndFocusRing(
                                    shape = CircleShape,
                                    isDarkSurface = isDarkSurface,
                                    enabled = !state.isLocked,
                                )
                                .clickable(enabled = !state.isLocked, role = Role.Button) {
                                    if (!state.isLocked) {
                                        onHaptic(NativeHapticStyle.LIGHT)
                                        onOpenAgents()
                                    }
                                }
                                .padding(start = 12.dp, end = 6.dp, top = 9.dp, bottom = 9.dp)
                                .testTag("liveStatusPill.openAgentsButton")
                                .semantics {
                                    contentDescription = state.statusLabel ?: "Open Agents and Approvals"
                                },
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(7.dp),
                        ) {
                            Box(
                                modifier = Modifier
                                    .size(8.dp)
                                    .background(dotColor, CircleShape),
                            )
                            Text(
                                text = state.statusLabel ?: "Agents active",
                                style = MaterialTheme.typography.labelMedium,
                                fontWeight = FontWeight.SemiBold,
                                color = primaryText,
                                maxLines = 1,
                            )
                            Icon(
                                imageVector = Icons.AutoMirrored.Rounded.OpenInNew,
                                contentDescription = null,
                                tint = PocketColors.Accent,
                                modifier = Modifier.size(13.dp),
                            )
                        }

                        if (canStartPiP && onPopOutPiP != null) {
                            Box(
                                modifier = Modifier
                                    .size(26.dp)
                                    .clip(CircleShape)
                                    .background(subtleFill)
                                    .pocketHoverAndFocusRing(
                                        shape = CircleShape,
                                        isDarkSurface = isDarkSurface,
                                        enabled = !state.isLocked,
                                    )
                                    .clickable(enabled = !state.isLocked, role = Role.Button) {
                                        if (!state.isLocked) {
                                            onHaptic(NativeHapticStyle.LIGHT)
                                            onPopOutPiP()
                                        }
                                    }
                                    .testTag("liveStatusPill.pipButton")
                                    .semantics { contentDescription = "Pop out Picture-in-Picture status monitor" },
                                contentAlignment = Alignment.Center,
                            ) {
                                Icon(
                                    imageVector = Icons.Rounded.PictureInPictureAlt,
                                    contentDescription = null,
                                    tint = PocketColors.Accent,
                                    modifier = Modifier.size(14.dp),
                                )
                            }
                        }

                        Box(
                            modifier = Modifier
                                .size(26.dp)
                                .clip(CircleShape)
                                .background(subtleFill)
                                .pocketHoverAndFocusRing(
                                    shape = CircleShape,
                                    isDarkSurface = isDarkSurface,
                                    enabled = !state.isLocked,
                                )
                                .clickable(enabled = !state.isLocked, role = Role.Button) {
                                    if (!state.isLocked) {
                                        onHaptic(NativeHapticStyle.SELECTION)
                                        onToggleCollapsed()
                                    }
                                }
                                .testTag("liveStatusPill.collapseToggleButton")
                                .semantics { contentDescription = "Collapse status pill" },
                            contentAlignment = Alignment.Center,
                        ) {
                            Icon(
                                imageVector = Icons.Rounded.ChevronRight,
                                contentDescription = null,
                                tint = secondaryText,
                                modifier = Modifier.size(15.dp),
                            )
                        }
                    }
                }
            }
        }
    }
}
