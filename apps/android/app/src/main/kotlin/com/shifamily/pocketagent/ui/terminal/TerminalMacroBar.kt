package com.shifamily.pocketagent.ui.terminal

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.KeyboardReturn
import androidx.compose.material.icons.rounded.Add
import androidx.compose.material.icons.rounded.ArrowDownward
import androidx.compose.material.icons.rounded.ArrowUpward
import androidx.compose.material.icons.rounded.AutoAwesome
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.DeleteOutline
import androidx.compose.material.icons.rounded.Edit
import androidx.compose.material.icons.rounded.OpenWith
import androidx.compose.material.icons.rounded.QrCode2
import androidx.compose.material.icons.rounded.RestartAlt
import androidx.compose.material.icons.rounded.SwipeVertical
import androidx.compose.material.icons.rounded.TouchApp
import androidx.compose.material.icons.rounded.Tune
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.input.pointer.positionChange
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.shifamily.pocketagent.core.AppLockPolicy
import com.shifamily.pocketagent.core.HostColorBadgeInfo
import com.shifamily.pocketagent.core.NativeHapticStyle
import com.shifamily.pocketagent.core.NativeKeyEventPayload
import com.shifamily.pocketagent.core.TerminalMacro
import com.shifamily.pocketagent.core.TerminalMacroLimits
import com.shifamily.pocketagent.core.TerminalMacroStore
import com.shifamily.pocketagent.core.TerminalMacroValidationError
import com.shifamily.pocketagent.core.TerminalMacroValidator
import com.shifamily.pocketagent.core.TerminalQuickKeyCatalog
import com.shifamily.pocketagent.core.TerminalQuickKeySpec
import com.shifamily.pocketagent.core.TerminalTrackpadQuantizer
import com.shifamily.pocketagent.core.TerminalTrackpadScrollMode
import com.shifamily.pocketagent.core.TerminalTrackpadStep
import com.shifamily.pocketagent.ui.chrome.HostColorBadgePill
import com.shifamily.pocketagent.ui.code.TerminalFilesEntryChip
import com.shifamily.pocketagent.ui.theme.PocketColors

private val TerminalBarBackground = Color(0xFF0B0E13)
private val TerminalSurfaceElevated = Color(0xFF151B24)

/**
 * Compact horizontally scrollable native command macro & Touch Trackpad strip
 * displayed strictly on active PTY terminal routes (PA-388, mirroring iOS PA-362).
 *
 * Dispatches non-secret macro bytes strictly via origin-scoped `pocketagent:native-key`
 * and obeys [AppLockPolicy]. Never displayed on Notes, Ink, Chat, or while App Locked.
 */
@Composable
fun TerminalMacroBar(
    macroStore: TerminalMacroStore,
    isTrackpadEnabled: Boolean,
    trackpadMode: TerminalTrackpadScrollMode,
    isLocked: Boolean,
    showTrackpadToggle: Boolean = true,
    colorBadge: HostColorBadgeInfo? = null,
    onOpenFileBrowser: (() -> Unit)? = null,
    onShareRouteQr: (() -> Unit)? = null,
    showSummarizeAction: Boolean = false,
    onSummarizeTerminalLog: (() -> Unit)? = null,
    onToggleTrackpad: () -> Unit,
    onToggleTrackpadMode: () -> Unit,
    onTriggerMacro: (TerminalMacro) -> Unit,
    onOpenEditor: () -> Unit,
    onHaptic: (NativeHapticStyle) -> Unit,
    modifier: Modifier = Modifier,
) {
    val macros by macroStore.state.collectAsState()

    Column(
        modifier = modifier
            .fillMaxWidth()
            .background(TerminalBarBackground)
            .testTag("terminalMacroBar.strip"),
    ) {
        HorizontalDivider(color = Color.White.copy(alpha = 0.12f))
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .horizontalScroll(rememberScrollState())
                .padding(horizontal = 10.dp, vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            if (colorBadge != null) {
                HostColorBadgePill(
                    badge = colorBadge,
                    isDarkSurface = true,
                    compact = true,
                )
            }
            if (showTrackpadToggle) {
                Surface(
                    shape = CircleShape,
                    color = if (isTrackpadEnabled) PocketColors.Accent else Color.White.copy(alpha = 0.14f),
                    modifier = Modifier
                        .clip(CircleShape)
                        .clickable(enabled = !isLocked) {
                            if (AppLockPolicy.allowsTerminalTrackpad(isLocked = isLocked)) {
                                onHaptic(NativeHapticStyle.SELECTION)
                                onToggleTrackpad()
                            }
                        }
                        .testTag("terminalMacroBar.trackpadToggle")
                        .semantics {
                            contentDescription = if (isTrackpadEnabled) {
                                "Disable touch trackpad mode"
                            } else {
                                "Enable touch trackpad mode"
                            }
                        },
                ) {
                    Row(
                        modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(5.dp),
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.TouchApp,
                            contentDescription = null,
                            tint = Color.White,
                            modifier = Modifier.size(13.dp),
                        )
                        Text(
                            text = if (isTrackpadEnabled) "Trackpad ON" else "Trackpad",
                            fontSize = 12.sp,
                            fontWeight = FontWeight.SemiBold,
                            color = Color.White,
                            maxLines = 1,
                        )
                    }
                }

                if (isTrackpadEnabled) {
                    Surface(
                        shape = CircleShape,
                        color = PocketColors.Accent.copy(alpha = 0.30f),
                        border = BorderStroke(0.75.dp, PocketColors.Accent.copy(alpha = 0.85f)),
                        modifier = Modifier
                            .clip(CircleShape)
                            .clickable(enabled = !isLocked) {
                                if (AppLockPolicy.allowsTerminalTrackpad(isLocked = isLocked)) {
                                    onHaptic(NativeHapticStyle.SELECTION)
                                    onToggleTrackpadMode()
                                }
                            }
                            .testTag("terminalMacroBar.trackpadModeToggle")
                            .semantics {
                                contentDescription = "Trackpad mode: ${trackpadMode.shortLabel}. Tap to switch."
                            },
                    ) {
                        Row(
                            modifier = Modifier.padding(horizontal = 9.dp, vertical = 6.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(4.dp),
                        ) {
                            Icon(
                                imageVector = if (trackpadMode == TerminalTrackpadScrollMode.ARROWS) {
                                    Icons.Rounded.OpenWith
                                } else {
                                    Icons.Rounded.SwipeVertical
                                },
                                contentDescription = null,
                                tint = Color.White,
                                modifier = Modifier.size(12.dp),
                            )
                            Text(
                                text = trackpadMode.shortLabel,
                                fontSize = 11.sp,
                                fontWeight = FontWeight.SemiBold,
                                color = Color.White,
                                maxLines = 1,
                            )
                        }
                    }
                }

                Box(
                    modifier = Modifier
                        .padding(horizontal = 2.dp)
                        .width(1.dp)
                        .height(18.dp)
                        .background(Color.White.copy(alpha = 0.20f)),
                )
            }

            for (macro in macros) {
                Surface(
                    shape = CircleShape,
                    color = Color.White.copy(alpha = 0.11f),
                    border = BorderStroke(0.5.dp, Color.White.copy(alpha = 0.18f)),
                    modifier = Modifier
                        .clip(CircleShape)
                        .clickable(enabled = !isLocked) {
                            if (AppLockPolicy.allowsTerminalMacroDispatch(isLocked = isLocked)) {
                                onHaptic(NativeHapticStyle.LIGHT)
                                onTriggerMacro(macro)
                            }
                        }
                        .testTag("terminalMacroBar.macro.${macro.id}")
                        .semantics { contentDescription = "Run macro ${macro.label}" },
                ) {
                    Row(
                        modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        Text(
                            text = macro.label,
                            fontSize = 12.sp,
                            fontFamily = FontFamily.Monospace,
                            fontWeight = FontWeight.Medium,
                            color = Color.White.copy(alpha = 0.95f),
                            maxLines = 1,
                        )
                        if (macro.sendEnter) {
                            Icon(
                                imageVector = Icons.AutoMirrored.Rounded.KeyboardReturn,
                                contentDescription = null,
                                tint = Color.White.copy(alpha = 0.65f),
                                modifier = Modifier.size(11.dp),
                            )
                        }
                    }
                }
            }

            if (onOpenFileBrowser != null) {
                TerminalFilesEntryChip(
                    isLocked = isLocked,
                    onClick = {
                        onHaptic(NativeHapticStyle.LIGHT)
                        onOpenFileBrowser()
                    },
                )
            }

            if (showSummarizeAction && onSummarizeTerminalLog != null && !isLocked) {
                Surface(
                    shape = CircleShape,
                    color = PocketColors.Accent.copy(alpha = 0.24f),
                    border = BorderStroke(0.5.dp, PocketColors.Accent.copy(alpha = 0.65f)),
                    modifier = Modifier
                        .clip(CircleShape)
                        .clickable {
                            onHaptic(NativeHapticStyle.LIGHT)
                            onSummarizeTerminalLog()
                        }
                        .testTag("terminalMacroBar.summarizeLogButton")
                        .semantics { contentDescription = "Summarize terminal output on device" },
                ) {
                    Row(
                        modifier = Modifier.padding(horizontal = 9.dp, vertical = 6.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.AutoAwesome,
                            contentDescription = null,
                            tint = Color.White,
                            modifier = Modifier.size(12.dp),
                        )
                        Text(
                            text = "Summarize",
                            fontSize = 11.sp,
                            fontWeight = FontWeight.SemiBold,
                            color = Color.White,
                            maxLines = 1,
                        )
                    }
                }
            }

            if (onShareRouteQr != null && !isLocked) {
                Surface(
                    shape = CircleShape,
                    color = Color.White.copy(alpha = 0.11f),
                    border = BorderStroke(0.5.dp, Color.White.copy(alpha = 0.18f)),
                    modifier = Modifier
                        .clip(CircleShape)
                        .clickable {
                            onHaptic(NativeHapticStyle.LIGHT)
                            onShareRouteQr()
                        }
                        .testTag("terminalMacroBar.shareQrButton")
                        .semantics { contentDescription = "Share terminal view as QR" },
                ) {
                    Row(
                        modifier = Modifier.padding(horizontal = 9.dp, vertical = 6.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.QrCode2,
                            contentDescription = null,
                            tint = Color.White.copy(alpha = 0.90f),
                            modifier = Modifier.size(12.dp),
                        )
                        Text(
                            text = "QR",
                            fontSize = 11.sp,
                            fontWeight = FontWeight.SemiBold,
                            color = Color.White.copy(alpha = 0.90f),
                            maxLines = 1,
                        )
                    }
                }
            }

            Surface(
                shape = CircleShape,
                color = Color.White.copy(alpha = 0.08f),
                modifier = Modifier
                    .clip(CircleShape)
                    .clickable(enabled = !isLocked) {
                        if (!isLocked) {
                            onHaptic(NativeHapticStyle.LIGHT)
                            onOpenEditor()
                        }
                    }
                    .testTag("terminalMacroBar.editButton")
                    .semantics { contentDescription = "Edit terminal macros" },
            ) {
                Row(
                    modifier = Modifier.padding(horizontal = 9.dp, vertical = 6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Tune,
                        contentDescription = null,
                        tint = Color.White.copy(alpha = 0.85f),
                        modifier = Modifier.size(12.dp),
                    )
                    Text(
                        text = "Edit",
                        fontSize = 11.sp,
                        fontWeight = FontWeight.SemiBold,
                        color = Color.White.copy(alpha = 0.85f),
                        maxLines = 1,
                    )
                }
            }
        }
    }
}

/**
 * Compact dark quick-key strip (`Esc`, `Tab`, `^C`, `^D`, `^Z`, `^B`, arrows, `⏎`)
 * used inside Foldable Half-Open Tabletop Terminal mode (PA-388).
 */
@Composable
fun TerminalQuickKeyBar(
    isLocked: Boolean,
    keys: List<TerminalQuickKeySpec> = TerminalQuickKeyCatalog.defaultKeys,
    onSendKey: (NativeKeyEventPayload) -> Unit,
    onHaptic: (NativeHapticStyle) -> Unit,
    modifier: Modifier = Modifier,
) {
    Row(
        modifier = modifier
            .fillMaxWidth()
            .horizontalScroll(rememberScrollState())
            .padding(horizontal = 10.dp, vertical = 4.dp)
            .testTag("terminalQuickKeyBar.strip"),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        for (spec in keys) {
            Surface(
                shape = RoundedCornerShape(8.dp),
                color = TerminalSurfaceElevated,
                border = BorderStroke(1.dp, Color.White.copy(alpha = 0.14f)),
                modifier = Modifier
                    .clip(RoundedCornerShape(8.dp))
                    .clickable(enabled = !isLocked) {
                        if (AppLockPolicy.allowsTerminalMacroDispatch(isLocked = isLocked)) {
                            onHaptic(NativeHapticStyle.LIGHT)
                            onSendKey(spec.payload)
                        }
                    }
                    .testTag("terminalQuickKeyBar.key.${spec.id}")
                    .semantics { contentDescription = spec.accessibilityLabel },
            ) {
                Text(
                    text = spec.label,
                    fontSize = 12.sp,
                    fontFamily = FontFamily.Monospace,
                    fontWeight = FontWeight.SemiBold,
                    color = PocketColors.ConsoleText,
                    modifier = Modifier.padding(horizontal = 11.dp, vertical = 7.dp),
                    maxLines = 1,
                )
            }
        }
    }
}

/**
 * Opt-in 1-finger Compose `pointerInput` PTY Touch Trackpad overlay shown strictly over
 * an active PTY terminal WebView while Trackpad mode is toggled ON (PA-388).
 *
 * Emits discrete VT100 arrow or tmux scroll sequences via [TerminalTrackpadQuantizer]
 * paired with [NativeHapticStyle.SELECTION] haptics. Never mounted on Notes, Ink, Chat,
 * `/code/`, modals, or while App Locked.
 */
@Composable
fun TerminalTouchTrackpadOverlay(
    mode: TerminalTrackpadScrollMode,
    isLocked: Boolean,
    onEmitStep: (TerminalTrackpadStep) -> Unit,
    onToggleMode: () -> Unit,
    onDisable: () -> Unit,
    onHaptic: (NativeHapticStyle) -> Unit,
    modifier: Modifier = Modifier,
) {
    val density = LocalDensity.current
    val latestMode by rememberUpdatedState(mode)
    val latestIsLocked by rememberUpdatedState(isLocked)
    val latestOnEmitStep by rememberUpdatedState(onEmitStep)
    val latestOnHaptic by rememberUpdatedState(onHaptic)
    var lastStepLabel by remember { mutableStateOf<String?>(null) }

    Box(
        modifier = modifier
            .fillMaxSize()
            .background(PocketColors.Accent.copy(alpha = 0.05f))
            .pointerInput(Unit) {
                val quantizer = TerminalTrackpadQuantizer()
                awaitEachGesture {
                    awaitFirstDown(requireUnconsumed = false)
                    if (latestIsLocked) return@awaitEachGesture
                    quantizer.begin(latestMode)
                    try {
                        while (true) {
                            val event = awaitPointerEvent()
                            if (latestIsLocked) break
                            val pressed = event.changes.filter { it.pressed }
                            if (pressed.isEmpty()) break
                            if (pressed.size == 1) {
                                val change = pressed[0]
                                val deltaPx = change.positionChange()
                                if (deltaPx != Offset.Zero) {
                                    change.consume()
                                    quantizer.setMode(latestMode)
                                    val dxDp = with(density) { deltaPx.x.toDp().value.toDouble() }
                                    val dyDp = with(density) { deltaPx.y.toDp().value.toDouble() }
                                    val steps = quantizer.update(deltaX = dxDp, deltaY = dyDp)
                                    for (step in steps) {
                                        lastStepLabel = stepDisplaySymbol(step)
                                        latestOnHaptic(NativeHapticStyle.SELECTION)
                                        latestOnEmitStep(step)
                                    }
                                }
                            } else {
                                // Ignore multi-touch inside 1-finger trackpad overlay.
                                quantizer.end()
                                break
                            }
                        }
                    } finally {
                        quantizer.end()
                    }
                }
            }
            .testTag("terminalTrackpad.overlay"),
    ) {
        // Subtle floating status pill at top-center so the user always knows trackpad mode is active.
        Surface(
            shape = CircleShape,
            color = TerminalBarBackground.copy(alpha = 0.88f),
            border = BorderStroke(1.dp, PocketColors.Accent.copy(alpha = 0.60f)),
            modifier = Modifier
                .align(Alignment.TopCenter)
                .padding(top = 10.dp),
        ) {
            Row(
                modifier = Modifier.padding(horizontal = 10.dp, vertical = 5.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Icon(
                    imageVector = Icons.Rounded.TouchApp,
                    contentDescription = null,
                    tint = PocketColors.Accent,
                    modifier = Modifier.size(14.dp),
                )
                Text(
                    text = buildString {
                        append("Trackpad · ")
                        append(mode.shortLabel)
                        lastStepLabel?.let { append(" ($it)") }
                    },
                    fontSize = 11.sp,
                    fontWeight = FontWeight.SemiBold,
                    color = PocketColors.ConsoleText,
                )
                Text(
                    text = "Switch",
                    fontSize = 11.sp,
                    fontWeight = FontWeight.Bold,
                    color = PocketColors.Accent,
                    modifier = Modifier
                        .clip(CircleShape)
                        .clickable {
                            onHaptic(NativeHapticStyle.SELECTION)
                            onToggleMode()
                        }
                        .padding(horizontal = 6.dp, vertical = 2.dp)
                        .testTag("terminalTrackpad.overlayModeSwitch"),
                )
                Text(
                    text = "Done",
                    fontSize = 11.sp,
                    fontWeight = FontWeight.SemiBold,
                    color = Color.White.copy(alpha = 0.80f),
                    modifier = Modifier
                        .clip(CircleShape)
                        .clickable {
                            onHaptic(NativeHapticStyle.LIGHT)
                            onDisable()
                        }
                        .padding(horizontal = 6.dp, vertical = 2.dp)
                        .testTag("terminalTrackpad.overlayExit"),
                )
            }
        }
    }
}

/**
 * Dedicated ergonomic 1-finger Compose `pointerInput` Touch Trackpad surface embedded in
 * the bottom hinge pane during Foldable Half-Open Tabletop Terminal mode (PA-388).
 */
@Composable
fun TerminalTouchTrackpadSurface(
    mode: TerminalTrackpadScrollMode,
    isLocked: Boolean,
    onEmitStep: (TerminalTrackpadStep) -> Unit,
    onToggleMode: () -> Unit,
    onHaptic: (NativeHapticStyle) -> Unit,
    modifier: Modifier = Modifier,
) {
    val density = LocalDensity.current
    val latestMode by rememberUpdatedState(mode)
    val latestIsLocked by rememberUpdatedState(isLocked)
    val latestOnEmitStep by rememberUpdatedState(onEmitStep)
    val latestOnHaptic by rememberUpdatedState(onHaptic)
    var lastStepLabel by remember { mutableStateOf<String?>(null) }
    var isTouching by remember { mutableStateOf(false) }

    Surface(
        shape = RoundedCornerShape(16.dp),
        color = TerminalSurfaceElevated,
        border = BorderStroke(
            width = if (isTouching) 1.5.dp else 1.dp,
            color = if (isTouching) PocketColors.Accent else Color.White.copy(alpha = 0.14f),
        ),
        modifier = modifier
            .fillMaxWidth()
            .testTag("tabletop.terminalTrackpadSurface"),
    ) {
        Box(
            modifier = Modifier
                .fillMaxSize()
                .pointerInput(Unit) {
                    val quantizer = TerminalTrackpadQuantizer()
                    awaitEachGesture {
                        awaitFirstDown(requireUnconsumed = false)
                        if (latestIsLocked) return@awaitEachGesture
                        isTouching = true
                        quantizer.begin(latestMode)
                        try {
                            while (true) {
                                val event = awaitPointerEvent()
                                if (latestIsLocked) break
                                val pressed = event.changes.filter { it.pressed }
                                if (pressed.isEmpty()) break
                                if (pressed.size == 1) {
                                    val change = pressed[0]
                                    val deltaPx = change.positionChange()
                                    if (deltaPx != Offset.Zero) {
                                        change.consume()
                                        quantizer.setMode(latestMode)
                                        val dxDp = with(density) { deltaPx.x.toDp().value.toDouble() }
                                        val dyDp = with(density) { deltaPx.y.toDp().value.toDouble() }
                                        val steps = quantizer.update(deltaX = dxDp, deltaY = dyDp)
                                        for (step in steps) {
                                            lastStepLabel = stepDisplaySymbol(step)
                                            latestOnHaptic(NativeHapticStyle.SELECTION)
                                            latestOnEmitStep(step)
                                        }
                                    }
                                }
                            }
                        } finally {
                            isTouching = false
                            quantizer.end()
                        }
                    }
                },
        ) {
            // Subtle tactile dot-grid texture
            Canvas(modifier = Modifier.fillMaxSize()) {
                val spacing = 22.dp.toPx()
                val radius = 1.1.dp.toPx()
                val dotColor = Color.White.copy(alpha = 0.08f)
                var y = spacing
                while (y < size.height - spacing / 2f) {
                    var x = spacing
                    while (x < size.width - spacing / 2f) {
                        drawCircle(color = dotColor, radius = radius, center = Offset(x, y))
                        x += spacing
                    }
                    y += spacing
                }
            }

            Row(
                modifier = Modifier
                    .align(Alignment.TopStart)
                    .fillMaxWidth()
                    .padding(horizontal = 12.dp, vertical = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Icon(
                        imageVector = Icons.Rounded.TouchApp,
                        contentDescription = null,
                        tint = PocketColors.Accent,
                        modifier = Modifier.size(15.dp),
                    )
                    Text(
                        text = if (mode == TerminalTrackpadScrollMode.ARROWS) {
                            "1-Finger Trackpad · Cursor Arrows"
                        } else {
                            "1-Finger Trackpad · tmux Scroll"
                        },
                        style = MaterialTheme.typography.labelSmall,
                        fontWeight = FontWeight.SemiBold,
                        color = PocketColors.ConsoleText.copy(alpha = 0.85f),
                    )
                }

                Surface(
                    shape = CircleShape,
                    color = PocketColors.Accent.copy(alpha = 0.22f),
                    border = BorderStroke(0.75.dp, PocketColors.Accent.copy(alpha = 0.70f)),
                    modifier = Modifier
                        .clip(CircleShape)
                        .clickable(enabled = !isLocked) {
                            if (AppLockPolicy.allowsTerminalTrackpad(isLocked = isLocked)) {
                                onHaptic(NativeHapticStyle.SELECTION)
                                onToggleMode()
                            }
                        }
                        .testTag("tabletop.trackpadModeToggle"),
                ) {
                    Text(
                        text = if (mode == TerminalTrackpadScrollMode.ARROWS) "Mode: Arrows" else "Mode: Scroll",
                        fontSize = 11.sp,
                        fontWeight = FontWeight.SemiBold,
                        color = Color.White,
                        modifier = Modifier.padding(horizontal = 10.dp, vertical = 4.dp),
                    )
                }
            }

            Column(
                modifier = Modifier.align(Alignment.Center),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                Text(
                    text = lastStepLabel ?: if (mode == TerminalTrackpadScrollMode.ARROWS) "← ↑ ↓ →" else "PgUp / PgDn",
                    fontSize = 20.sp,
                    fontFamily = FontFamily.Monospace,
                    fontWeight = FontWeight.Bold,
                    color = if (isTouching) PocketColors.Accent else Color.White.copy(alpha = 0.28f),
                )
                Text(
                    text = "Slide finger to steer terminal",
                    style = MaterialTheme.typography.labelSmall,
                    color = Color.White.copy(alpha = 0.42f),
                )
            }
        }
    }
}

private fun stepDisplaySymbol(step: TerminalTrackpadStep): String = when (step) {
    TerminalTrackpadStep.UP -> "↑"
    TerminalTrackpadStep.DOWN -> "↓"
    TerminalTrackpadStep.LEFT -> "←"
    TerminalTrackpadStep.RIGHT -> "→"
    TerminalTrackpadStep.SCROLL_UP -> "PgUp"
    TerminalTrackpadStep.SCROLL_DOWN -> "PgDn"
}

private sealed class MacroFormTarget {
    data object Add : MacroFormTarget()
    data class Edit(val macro: TerminalMacro) : MacroFormTarget()
}

/**
 * Material 3 modal sheet for adding, editing, reordering, deleting, and resetting
 * local non-secret terminal command macros (PA-388).
 */
@Composable
fun TerminalMacroEditorSheet(
    macroStore: TerminalMacroStore,
    isLocked: Boolean,
    onHaptic: (NativeHapticStyle) -> Unit,
    onDismiss: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val macros by macroStore.state.collectAsState()
    var activeForm by remember { mutableStateOf<MacroFormTarget?>(null) }
    var confirmingReset by remember { mutableStateOf(false) }

    LaunchedEffect(isLocked) {
        if (isLocked) {
            activeForm = null
            confirmingReset = false
            onDismiss()
        }
    }

    BackHandler(enabled = true) {
        if (activeForm != null) {
            activeForm = null
        } else {
            onDismiss()
        }
    }

    Surface(
        color = PocketColors.Elevated,
        modifier = modifier
            .fillMaxSize()
            .statusBarsPadding()
            .navigationBarsPadding()
            .testTag("terminalMacroEditor.sheet"),
    ) {
        Column(modifier = Modifier.fillMaxSize()) {
            // Header
            Surface(color = PocketColors.Background) {
                Column {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 12.dp, vertical = 10.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            IconButton(
                                onClick = onDismiss,
                                modifier = Modifier.testTag("terminalMacroEditor.doneButton"),
                            ) {
                                Icon(
                                    imageVector = Icons.Rounded.Close,
                                    contentDescription = "Close Edit Macros",
                                    tint = PocketColors.Text,
                                )
                            }
                            Column {
                                Text(
                                    text = "Edit Macros",
                                    style = MaterialTheme.typography.titleMedium,
                                    fontWeight = FontWeight.SemiBold,
                                    color = PocketColors.Text,
                                )
                                Text(
                                    text = "${macros.size} / ${TerminalMacroLimits.MAX_MACROS} non-secret snippets",
                                    style = MaterialTheme.typography.labelSmall,
                                    color = PocketColors.TextDim,
                                )
                            }
                        }

                        Button(
                            onClick = {
                                onHaptic(NativeHapticStyle.LIGHT)
                                activeForm = MacroFormTarget.Add
                            },
                            enabled = !isLocked && macros.size < TerminalMacroLimits.MAX_MACROS,
                            contentPadding = PaddingValues(horizontal = 12.dp, vertical = 6.dp),
                            modifier = Modifier.testTag("terminalMacroEditor.addButton"),
                        ) {
                            Icon(
                                imageVector = Icons.Rounded.Add,
                                contentDescription = null,
                                modifier = Modifier.size(16.dp),
                            )
                            Spacer(modifier = Modifier.width(4.dp))
                            Text("Add", style = MaterialTheme.typography.labelMedium)
                        }
                    }
                    HorizontalDivider(color = PocketColors.Border)
                }
            }

            Box(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth(),
                contentAlignment = Alignment.TopCenter,
            ) {
                LazyColumn(
                    modifier = Modifier
                        .widthIn(max = 720.dp)
                        .fillMaxSize(),
                    contentPadding = PaddingValues(14.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    if (macros.isEmpty()) {
                        item(key = "empty") {
                            Surface(
                                shape = RoundedCornerShape(14.dp),
                                color = PocketColors.Background,
                                border = BorderStroke(1.dp, PocketColors.Border),
                                modifier = Modifier.fillMaxWidth(),
                            ) {
                                Text(
                                    text = "No macros configured. Tap Add to create a command snippet or reset to defaults.",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = PocketColors.TextDim,
                                    modifier = Modifier.padding(16.dp),
                                )
                            }
                        }
                    } else {
                        itemsIndexed(macros, key = { _, m -> m.id }) { index, macro ->
                            Surface(
                                shape = RoundedCornerShape(14.dp),
                                color = PocketColors.Background,
                                border = BorderStroke(1.dp, PocketColors.Border),
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .testTag("terminalMacroEditor.row.${macro.id}"),
                            ) {
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .clickable { activeForm = MacroFormTarget.Edit(macro) }
                                        .padding(horizontal = 12.dp, vertical = 10.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                ) {
                                    Column(modifier = Modifier.weight(1f)) {
                                        Row(
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                                        ) {
                                            Text(
                                                text = macro.label,
                                                style = MaterialTheme.typography.bodyMedium,
                                                fontWeight = FontWeight.SemiBold,
                                                color = PocketColors.Text,
                                                maxLines = 1,
                                                overflow = TextOverflow.Ellipsis,
                                            )
                                            if (macro.sendEnter) {
                                                Text(
                                                    text = "⏎",
                                                    fontSize = 11.sp,
                                                    fontWeight = FontWeight.SemiBold,
                                                    color = PocketColors.TextDim,
                                                    modifier = Modifier
                                                        .background(PocketColors.Elevated, CircleShape)
                                                        .padding(horizontal = 6.dp, vertical = 1.dp),
                                                )
                                            }
                                        }
                                        Text(
                                            text = TerminalMacroValidator.formatEscapeNotation(macro.sequence),
                                            style = MaterialTheme.typography.bodySmall,
                                            fontFamily = FontFamily.Monospace,
                                            color = PocketColors.TextDim,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                    }

                                    IconButton(
                                        onClick = {
                                            onHaptic(NativeHapticStyle.SELECTION)
                                            macroStore.move(index, index - 1)
                                        },
                                        enabled = index > 0,
                                        modifier = Modifier.size(34.dp),
                                    ) {
                                        Icon(
                                            imageVector = Icons.Rounded.ArrowUpward,
                                            contentDescription = "Move up",
                                            tint = if (index > 0) PocketColors.Text else PocketColors.Border,
                                            modifier = Modifier.size(18.dp),
                                        )
                                    }

                                    IconButton(
                                        onClick = {
                                            onHaptic(NativeHapticStyle.SELECTION)
                                            macroStore.move(index, index + 1)
                                        },
                                        enabled = index < macros.lastIndex,
                                        modifier = Modifier.size(34.dp),
                                    ) {
                                        Icon(
                                            imageVector = Icons.Rounded.ArrowDownward,
                                            contentDescription = "Move down",
                                            tint = if (index < macros.lastIndex) PocketColors.Text else PocketColors.Border,
                                            modifier = Modifier.size(18.dp),
                                        )
                                    }

                                    IconButton(
                                        onClick = { activeForm = MacroFormTarget.Edit(macro) },
                                        modifier = Modifier.size(34.dp),
                                    ) {
                                        Icon(
                                            imageVector = Icons.Rounded.Edit,
                                            contentDescription = "Edit macro",
                                            tint = PocketColors.Accent,
                                            modifier = Modifier.size(18.dp),
                                        )
                                    }

                                    IconButton(
                                        onClick = {
                                            onHaptic(NativeHapticStyle.WARNING)
                                            macroStore.delete(macro.id)
                                        },
                                        modifier = Modifier.size(34.dp),
                                    ) {
                                        Icon(
                                            imageVector = Icons.Rounded.DeleteOutline,
                                            contentDescription = "Delete macro",
                                            tint = PocketColors.Danger,
                                            modifier = Modifier.size(18.dp),
                                        )
                                    }
                                }
                            }
                        }
                    }

                    item(key = "disclaimer") {
                        Text(
                            text = "Stored locally on this device (encrypted). Save non-secret commands and escape sequences only — never store tokens, cookies, API keys, or passwords.",
                            style = MaterialTheme.typography.labelSmall,
                            color = PocketColors.TextDim,
                            modifier = Modifier.padding(horizontal = 4.dp),
                        )
                    }

                    item(key = "reset") {
                        OutlinedButton(
                            onClick = { confirmingReset = true },
                            colors = ButtonDefaults.outlinedButtonColors(contentColor = PocketColors.Danger),
                            border = BorderStroke(1.dp, PocketColors.Danger.copy(alpha = 0.4f)),
                            modifier = Modifier
                                .fillMaxWidth()
                                .testTag("terminalMacroEditor.resetButton"),
                        ) {
                            Icon(
                                imageVector = Icons.Rounded.RestartAlt,
                                contentDescription = null,
                                modifier = Modifier.size(16.dp),
                            )
                            Spacer(modifier = Modifier.width(6.dp))
                            Text("Reset to Default Macros")
                        }
                    }
                }
            }
        }
    }

    val form = activeForm
    if (form != null && !isLocked) {
        TerminalMacroFormDialog(
            existing = (form as? MacroFormTarget.Edit)?.macro,
            onSave = { label, decodedSeq, sendEnter ->
                when (form) {
                    MacroFormTarget.Add -> macroStore.add(label = label, sequence = decodedSeq, sendEnter = sendEnter)
                    is MacroFormTarget.Edit -> macroStore.update(
                        id = form.macro.id,
                        label = label,
                        sequence = decodedSeq,
                        sendEnter = sendEnter,
                    )
                }
                onHaptic(NativeHapticStyle.SUCCESS)
                activeForm = null
            },
            onCancel = { activeForm = null },
        )
    }

    if (confirmingReset && !isLocked) {
        AlertDialog(
            onDismissRequest = { confirmingReset = false },
            title = { Text("Reset macros to defaults?") },
            text = {
                Text("Replaces your custom macros with git status, git diff, tmux ls, Ctrl+B [, and Ctrl+C.")
            },
            confirmButton = {
                TextButton(
                    onClick = {
                        confirmingReset = false
                        macroStore.resetToDefaults()
                        onHaptic(NativeHapticStyle.WARNING)
                    },
                ) {
                    Text("Reset Defaults", color = PocketColors.Danger, fontWeight = FontWeight.SemiBold)
                }
            },
            dismissButton = {
                TextButton(onClick = { confirmingReset = false }) {
                    Text("Cancel")
                }
            },
        )
    }
}

@Composable
private fun TerminalMacroFormDialog(
    existing: TerminalMacro?,
    onSave: (label: String, decodedSequence: String, sendEnter: Boolean) -> Unit,
    onCancel: () -> Unit,
) {
    var label by remember(existing?.id) { mutableStateOf(existing?.label.orEmpty()) }
    var sequenceNotation by remember(existing?.id) {
        mutableStateOf(existing?.let { TerminalMacroValidator.formatEscapeNotation(it.sequence) }.orEmpty())
    }
    var sendEnter by remember(existing?.id) { mutableStateOf(existing?.sendEnter ?: true) }
    var validationError by remember(existing?.id) { mutableStateOf<String?>(null) }

    AlertDialog(
        onDismissRequest = onCancel,
        title = { Text(if (existing == null) "New Macro" else "Edit Macro") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                OutlinedTextField(
                    value = label,
                    onValueChange = {
                        label = it
                        validationError = null
                    },
                    label = { Text("Label (e.g. git status)") },
                    singleLine = true,
                    modifier = Modifier
                        .fillMaxWidth()
                        .testTag("terminalMacroEditor.labelField"),
                )
                OutlinedTextField(
                    value = sequenceNotation,
                    onValueChange = {
                        sequenceNotation = it
                        validationError = null
                    },
                    label = { Text("Command or escape sequence") },
                    singleLine = true,
                    textStyle = MaterialTheme.typography.bodyMedium.copy(fontFamily = FontFamily.Monospace),
                    modifier = Modifier
                        .fillMaxWidth()
                        .testTag("terminalMacroEditor.sequenceField"),
                )
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Text("Send Enter (⏎)", style = MaterialTheme.typography.bodyMedium)
                    Switch(
                        checked = sendEnter,
                        onCheckedChange = { sendEnter = it },
                        modifier = Modifier.testTag("terminalMacroEditor.sendEnterToggle"),
                    )
                }
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    listOf(
                        "Ctrl+B" to "\\x02",
                        "Ctrl+C" to "\\x03",
                        "Ctrl+D" to "\\x04",
                        "Esc" to "\\x1b",
                        "Tab" to "\\t",
                    ).forEach { (chipLabel, token) ->
                        Surface(
                            shape = RoundedCornerShape(8.dp),
                            color = PocketColors.Elevated,
                            border = BorderStroke(1.dp, PocketColors.Border),
                            modifier = Modifier
                                .clip(RoundedCornerShape(8.dp))
                                .clickable { sequenceNotation += token },
                        ) {
                            Text(
                                text = chipLabel,
                                fontSize = 11.sp,
                                fontFamily = FontFamily.Monospace,
                                fontWeight = FontWeight.Medium,
                                color = PocketColors.Text,
                                modifier = Modifier.padding(horizontal = 8.dp, vertical = 5.dp),
                            )
                        }
                    }
                }
                Text(
                    text = "Supports escape notation like \\x02[ (Ctrl+B [), \\x03, \\x1b, \\t, \\r. Non-secret commands only.",
                    style = MaterialTheme.typography.labelSmall,
                    color = PocketColors.TextDim,
                )
                validationError?.let { err ->
                    Text(
                        text = err,
                        style = MaterialTheme.typography.labelSmall,
                        color = PocketColors.Danger,
                        modifier = Modifier.testTag("terminalMacroEditor.validationError"),
                    )
                }
            }
        },
        confirmButton = {
            TextButton(
                onClick = {
                    val decoded = TerminalMacroValidator.decodeEscapeNotation(sequenceNotation)
                    try {
                        onSave(label, decoded, sendEnter)
                    } catch (err: TerminalMacroValidationError) {
                        validationError = err.userMessage
                    }
                },
                modifier = Modifier.testTag("terminalMacroEditor.saveButton"),
            ) {
                Text("Save", fontWeight = FontWeight.SemiBold)
            }
        },
        dismissButton = {
            TextButton(onClick = onCancel) {
                Text("Cancel")
            }
        },
    )
}
