package com.shifamily.pocketagent.ui.screens

import android.view.KeyEvent
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.Keyboard
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.shifamily.pocketagent.core.ExternalDisplayLayout
import com.shifamily.pocketagent.core.HardwareKeyCatalog
import com.shifamily.pocketagent.core.HardwareKeyHudEntry
import com.shifamily.pocketagent.core.HardwareKeyHudSection
import com.shifamily.pocketagent.ui.chrome.DesktopTooltipBox
import com.shifamily.pocketagent.ui.theme.LocalPocketColors
import com.shifamily.pocketagent.ui.theme.pocketHoverAndFocusRing

/**
 * In-app Tablet / Foldable / DeX Keyboard Shortcut Discoverability HUD overlay.
 *
 * Triggered via `Ctrl+/` or `Meta+/` (and paired with Android's system `onProvideKeyboardShortcuts`
 * helper on tablets & DeX). Displays all active [HardwareKeyCatalog] groups
 * (`PocketAgent`, `Navigation`, `Session`, and `Window` on multi-window devices), and is
 * strictly blocked and dismissed whenever App Lock is active.
 */
@Composable
fun KeyboardShortcutHudOverlay(
    supportsMultiWindow: Boolean,
    isAppLockEnabled: Boolean,
    isLocked: Boolean,
    windowWidthDp: Int = 800,
    onDismiss: () -> Unit,
    modifier: Modifier = Modifier,
) {
    if (isLocked) return

    val colors = LocalPocketColors.current
    val sections = remember(supportsMultiWindow, isAppLockEnabled, isLocked) {
        HardwareKeyCatalog.hudSections(
            supportsMultiWindow = supportsMultiWindow,
            isAppLockEnabled = isAppLockEnabled,
            isLocked = isLocked,
        )
    }
    if (sections.isEmpty()) return

    val focusRequester = remember { FocusRequester() }
    LaunchedEffect(Unit) {
        try {
            focusRequester.requestFocus()
        } catch (_: Exception) {
        }
    }

    BackHandler(enabled = true) {
        onDismiss()
    }

    Box(
        modifier = modifier
            .fillMaxSize()
            .focusRequester(focusRequester)
            .onPreviewKeyEvent { composeEvent ->
                val native = composeEvent.nativeKeyEvent
                if (native.action == KeyEvent.ACTION_DOWN) {
                    val isDismissKey = native.keyCode == KeyEvent.KEYCODE_ESCAPE ||
                        (native.keyCode == KeyEvent.KEYCODE_SLASH && (native.isCtrlPressed || native.isMetaPressed))
                    if (isDismissKey) {
                        onDismiss()
                        return@onPreviewKeyEvent true
                    }
                }
                false
            }
            .testTag("shortcutHud.container"),
        contentAlignment = Alignment.Center,
    ) {
        // Sibling backdrop scrim so tapping outside dismisses without merging dialog child semantics.
        Box(
            modifier = Modifier
                .fillMaxSize()
                .background(Color.Black.copy(alpha = 0.48f))
                .pointerInput(Unit) { detectTapGestures { onDismiss() } }
                .testTag("shortcutHud.scrim"),
        )

        val dialogMaxWidth = remember(windowWidthDp) {
            ExternalDisplayLayout.shortcutHudMaxWidthDp(windowWidthDp).dp
        }
        Surface(
            shape = RoundedCornerShape(22.dp),
            color = colors.Background,
            tonalElevation = 6.dp,
            shadowElevation = 18.dp,
            border = BorderStroke(1.dp, colors.Border),
            modifier = Modifier
                .windowInsetsPadding(WindowInsets.safeDrawing)
                .padding(horizontal = 20.dp, vertical = 24.dp)
                .widthIn(max = dialogMaxWidth)
                .fillMaxWidth()
                .heightIn(max = 640.dp)
                .pointerInput(Unit) { detectTapGestures {} }
                .testTag("shortcutHud.dialog"),
        ) {
            Column(modifier = Modifier.fillMaxWidth()) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(start = 20.dp, end = 10.dp, top = 16.dp, bottom = 12.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                        modifier = Modifier.weight(1f),
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.Keyboard,
                            contentDescription = null,
                            tint = colors.Accent,
                            modifier = Modifier.size(22.dp),
                        )
                        Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                            Text(
                                text = "Keyboard Shortcuts",
                                style = MaterialTheme.typography.titleMedium,
                                fontWeight = FontWeight.SemiBold,
                                color = colors.Text,
                                modifier = Modifier.testTag("shortcutHud.title"),
                            )
                            Text(
                                text = "Ctrl+/ or Meta+/ to toggle · Esc to close · Meta also works on external keyboards",
                                style = MaterialTheme.typography.labelSmall,
                                color = colors.TextDim,
                                maxLines = 2,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                    }
                    DesktopTooltipBox(tooltipText = "Close Keyboard Shortcuts", shortcutHint = "Esc") {
                        IconButton(
                            onClick = onDismiss,
                            modifier = Modifier
                                .pocketHoverAndFocusRing(shape = CircleShape, isDarkSurface = colors.isDark)
                                .testTag("shortcutHud.closeButton")
                                .semantics { contentDescription = "Close Keyboard Shortcuts" },
                        ) {
                            Icon(
                                imageVector = Icons.Rounded.Close,
                                contentDescription = "Close",
                                tint = colors.TextDim,
                            )
                        }
                    }
                }

                HorizontalDivider(color = colors.Border)

                BoxWithConstraints(
                    modifier = Modifier
                        .fillMaxWidth()
                        .verticalScroll(rememberScrollState())
                        .padding(20.dp),
                ) {
                    val useTwoColumns = maxWidth >= 560.dp
                    if (useTwoColumns) {
                        val leftSections = sections.filterIndexed { idx, _ -> idx % 2 == 0 }
                        val rightSections = sections.filterIndexed { idx, _ -> idx % 2 == 1 }
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.spacedBy(16.dp),
                            verticalAlignment = Alignment.Top,
                        ) {
                            Column(
                                modifier = Modifier.weight(1f),
                                verticalArrangement = Arrangement.spacedBy(14.dp),
                            ) {
                                leftSections.forEach { section ->
                                    ShortcutGroupCard(section = section)
                                }
                            }
                            Column(
                                modifier = Modifier.weight(1f),
                                verticalArrangement = Arrangement.spacedBy(14.dp),
                            ) {
                                rightSections.forEach { section ->
                                    ShortcutGroupCard(section = section)
                                }
                            }
                        }
                    } else {
                        Column(
                            modifier = Modifier.fillMaxWidth(),
                            verticalArrangement = Arrangement.spacedBy(14.dp),
                        ) {
                            sections.forEach { section ->
                                ShortcutGroupCard(section = section)
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun ShortcutGroupCard(section: HardwareKeyHudSection) {
    val colors = LocalPocketColors.current
    Surface(
        shape = RoundedCornerShape(14.dp),
        color = colors.Elevated,
        border = BorderStroke(1.dp, colors.Border),
        modifier = Modifier
            .fillMaxWidth()
            .testTag("shortcutHud.group.${section.group.name}"),
    ) {
        Column(modifier = Modifier.fillMaxWidth()) {
            Text(
                text = section.group.title.uppercase(),
                style = MaterialTheme.typography.labelMedium,
                fontWeight = FontWeight.SemiBold,
                color = colors.Accent,
                modifier = Modifier
                    .padding(horizontal = 14.dp, vertical = 10.dp)
                    .testTag("shortcutHud.groupTitle.${section.group.name}"),
            )
            HorizontalDivider(color = colors.Border)
            section.entries.forEachIndexed { idx, entry ->
                if (idx > 0) {
                    HorizontalDivider(
                        color = colors.Border.copy(alpha = 0.65f),
                        modifier = Modifier.padding(horizontal = 14.dp),
                    )
                }
                ShortcutRow(entry = entry)
            }
        }
    }
}

@Composable
private fun ShortcutRow(entry: HardwareKeyHudEntry) {
    val colors = LocalPocketColors.current
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 14.dp, vertical = 10.dp)
            .testTag("shortcutHud.item.${entry.id}"),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.SpaceBetween,
    ) {
        Column(
            modifier = Modifier
                .weight(1f)
                .padding(end = 12.dp),
            verticalArrangement = Arrangement.spacedBy(1.dp),
        ) {
            Text(
                text = entry.title,
                style = MaterialTheme.typography.bodyMedium,
                fontWeight = FontWeight.Medium,
                color = colors.Text,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            val contextNote = entry.contextNote
            if (!contextNote.isNullOrBlank()) {
                Text(
                    text = contextNote,
                    style = MaterialTheme.typography.labelSmall,
                    color = colors.TextDim,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
        Row(
            horizontalArrangement = Arrangement.spacedBy(4.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            entry.keycaps.forEach { cap ->
                Surface(
                    shape = RoundedCornerShape(7.dp),
                    color = colors.Background,
                    border = BorderStroke(1.dp, colors.BorderStrong),
                ) {
                    Text(
                        text = cap,
                        style = MaterialTheme.typography.labelSmall,
                        fontFamily = FontFamily.Monospace,
                        fontWeight = FontWeight.SemiBold,
                        color = colors.Text,
                        modifier = Modifier.padding(horizontal = 7.dp, vertical = 4.dp),
                    )
                }
            }
        }
    }
}
