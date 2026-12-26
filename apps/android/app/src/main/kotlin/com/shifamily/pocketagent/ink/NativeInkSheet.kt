package com.shifamily.pocketagent.ink

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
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
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.Redo
import androidx.compose.material.icons.automirrored.rounded.Undo
import androidx.compose.material.icons.rounded.AutoFixHigh
import androidx.compose.material.icons.rounded.BorderColor
import androidx.compose.material.icons.rounded.CropSquare
import androidx.compose.material.icons.rounded.DeleteOutline
import androidx.compose.material.icons.rounded.Draw
import androidx.compose.material.icons.rounded.Edit
import androidx.compose.material.icons.rounded.Grid4x4
import androidx.compose.material.icons.rounded.Reorder
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import com.shifamily.pocketagent.core.NativeInkCancelReason
import com.shifamily.pocketagent.core.NativeInkDrawingPolicy
import com.shifamily.pocketagent.core.NativeInkRequest
import com.shifamily.pocketagent.core.NativeInkResultPayload
import com.shifamily.pocketagent.ui.theme.PocketColors

private val InkSwatchColors: List<Pair<String, Int>> = listOf(
    "Ink Black" to 0xFF0B0B0D.toInt(),
    "Pocket Blue" to 0xFF0A66FF.toInt(),
    "Crimson" to 0xFFE02D23.toInt(),
    "Emerald" to 0xFF1FA855.toInt(),
    "Amber" to 0xFFD97706.toInt(),
    "Highlight Yellow" to 0xFFFACC15.toInt(),
)

/**
 * Full-screen, light-themed Jetpack Ink (`androidx.ink`) low-latency stylus benchmark sheet
 * for Android tablets and foldables (PA-370, mirroring iOS PA-336 `NativeInkSheetView`).
 *
 * - Front-buffered rendering via `InProgressStrokesView` + `MotionEventPredictor`.
 * - Stylus palm rejection + Stylus-only toggle + pen/highlighter/eraser tools + undo/redo.
 * - Raw drawings stay strictly in RAM and are wiped immediately on Cancel, Done, or disposal.
 */
@Composable
fun NativeInkSheet(
    request: NativeInkRequest,
    onDone: (NativeInkResultPayload) -> Unit,
    onCancel: (NativeInkCancelReason) -> Unit,
    modifier: Modifier = Modifier,
) {
    val controller = remember(request.requestId) {
        NativeInkCanvasController(initialDrawingPolicy = request.drawingPolicy)
    }
    var isExporting by remember(request.requestId) { mutableStateOf(false) }
    var didFinish by remember(request.requestId) { mutableStateOf(false) }

    fun handleCancel(reason: NativeInkCancelReason) {
        if (didFinish) return
        didFinish = true
        controller.discardDrawing()
        onCancel(reason)
    }

    fun handleDone() {
        if (didFinish || isExporting || controller.isEmpty) return
        isExporting = true
        val payload = controller.export(request)
        didFinish = true
        controller.discardDrawing()
        onDone(payload)
    }

    DisposableEffect(controller) {
        onDispose {
            controller.discardDrawing()
        }
    }

    BackHandler(enabled = !isExporting) {
        handleCancel(NativeInkCancelReason.USER)
    }

    Surface(
        modifier = modifier
            .fillMaxSize()
            .background(PocketColors.Background)
            .statusBarsPadding()
            .navigationBarsPadding()
            .testTag("nativeInk.sheet"),
        color = PocketColors.Background,
    ) {
        Column(modifier = Modifier.fillMaxSize()) {
            // Top bar: Cancel | Title + Jetpack Ink badge + live metrics | Undo/Redo/Clear/Guide/StylusOnly | Done
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(PocketColors.Elevated)
                    .padding(horizontal = 12.dp, vertical = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                TextButton(
                    onClick = { handleCancel(NativeInkCancelReason.USER) },
                    enabled = !isExporting,
                    modifier = Modifier.testTag("nativeInk.cancelButton"),
                ) {
                    Text(
                        text = "Cancel",
                        color = PocketColors.Text,
                        style = MaterialTheme.typography.bodyMedium,
                    )
                }

                Column(
                    modifier = Modifier.weight(1f),
                    verticalArrangement = Arrangement.spacedBy(2.dp),
                ) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Text(
                            text = request.title ?: "Native Ink",
                            style = MaterialTheme.typography.titleSmall,
                            fontWeight = FontWeight.SemiBold,
                            color = PocketColors.Text,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        Text(
                            text = "Jetpack Ink",
                            style = MaterialTheme.typography.labelSmall,
                            fontWeight = FontWeight.SemiBold,
                            color = PocketColors.Accent,
                            modifier = Modifier
                                .clip(CircleShape)
                                .background(PocketColors.Accent.copy(alpha = 0.12f))
                                .padding(horizontal = 7.dp, vertical = 2.dp),
                        )
                    }
                    val subtitle = if (controller.isEmpty) {
                        "Experimental benchmark · 0 strokes"
                    } else {
                        val sWord = if (controller.strokeCount == 1) "stroke" else "strokes"
                        val pWord = if (controller.pointCount == 1) "pt" else "pts"
                        "${controller.strokeCount} $sWord · ${controller.pointCount} $pWord"
                    }
                    Text(
                        text = subtitle,
                        style = MaterialTheme.typography.labelSmall,
                        color = PocketColors.TextDim,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.testTag("nativeInk.metricsLabel"),
                    )
                }

                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(2.dp),
                ) {
                    ToolbarIconAction(
                        icon = Icons.AutoMirrored.Rounded.Undo,
                        label = "Undo",
                        tag = "nativeInk.undoButton",
                        enabled = controller.canUndo && !isExporting,
                        active = false,
                        onClick = { controller.undo() },
                    )
                    ToolbarIconAction(
                        icon = Icons.AutoMirrored.Rounded.Redo,
                        label = "Redo",
                        tag = "nativeInk.redoButton",
                        enabled = controller.canRedo && !isExporting,
                        active = false,
                        onClick = { controller.redo() },
                    )
                    ToolbarIconAction(
                        icon = Icons.Rounded.DeleteOutline,
                        label = "Clear canvas",
                        tag = "nativeInk.clearButton",
                        enabled = !controller.isEmpty && !isExporting,
                        active = false,
                        onClick = { controller.clearCanvas() },
                    )
                    ToolbarIconAction(
                        icon = when (controller.guideStyle) {
                            NativeInkGuideStyle.BLANK -> Icons.Rounded.CropSquare
                            NativeInkGuideStyle.RULED -> Icons.Rounded.Reorder
                            NativeInkGuideStyle.GRID -> Icons.Rounded.Grid4x4
                        },
                        label = controller.guideStyle.label,
                        tag = "nativeInk.guideButton",
                        enabled = !isExporting,
                        active = controller.guideStyle != NativeInkGuideStyle.BLANK,
                        onClick = { controller.guideStyle = controller.guideStyle.next() },
                    )
                }

                val isStylusOnly = controller.drawingPolicy == NativeInkDrawingPolicy.PENCIL_ONLY
                Surface(
                    shape = CircleShape,
                    color = if (isStylusOnly) PocketColors.Accent.copy(alpha = 0.14f) else PocketColors.Background,
                    border = BorderStroke(
                        1.dp,
                        if (isStylusOnly) PocketColors.Accent.copy(alpha = 0.4f) else PocketColors.Border,
                    ),
                    modifier = Modifier
                        .clip(CircleShape)
                        .clickable(enabled = !isExporting) {
                            controller.drawingPolicy = if (isStylusOnly) {
                                NativeInkDrawingPolicy.ANY_INPUT
                            } else {
                                NativeInkDrawingPolicy.PENCIL_ONLY
                            }
                        }
                        .testTag("nativeInk.stylusOnlyToggle")
                        .semantics {
                            contentDescription = if (isStylusOnly) {
                                "Stylus only input enabled"
                            } else {
                                "Stylus and finger input enabled"
                            }
                        },
                ) {
                    Row(
                        modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.Draw,
                            contentDescription = null,
                            tint = if (isStylusOnly) PocketColors.Accent else PocketColors.Text,
                            modifier = Modifier.size(15.dp),
                        )
                        Text(
                            text = if (isStylusOnly) "Stylus only" else "Any input",
                            style = MaterialTheme.typography.labelMedium,
                            fontWeight = FontWeight.Medium,
                            color = if (isStylusOnly) PocketColors.Accent else PocketColors.Text,
                        )
                    }
                }

                Button(
                    onClick = { handleDone() },
                    enabled = !controller.isEmpty && !isExporting,
                    colors = ButtonDefaults.buttonColors(
                        containerColor = PocketColors.Accent,
                        contentColor = PocketColors.OnAccent,
                        disabledContainerColor = PocketColors.Accent.copy(alpha = 0.35f),
                        disabledContentColor = PocketColors.OnAccent.copy(alpha = 0.85f),
                    ),
                    shape = RoundedCornerShape(8.dp),
                    contentPadding = PaddingValues(horizontal = 14.dp, vertical = 6.dp),
                    modifier = Modifier
                        .height(36.dp)
                        .testTag("nativeInk.doneButton"),
                ) {
                    if (isExporting) {
                        CircularProgressIndicator(
                            color = Color.White,
                            strokeWidth = 2.dp,
                            modifier = Modifier.size(16.dp),
                        )
                    } else {
                        Text(
                            text = "Done",
                            style = MaterialTheme.typography.labelLarge,
                            fontWeight = FontWeight.SemiBold,
                        )
                    }
                }
            }

            HorizontalDivider(color = PocketColors.Border)

            // Tool strip: Pen / Highlighter / Eraser | Color swatches | Stroke widths
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(PocketColors.Background)
                    .horizontalScroll(rememberScrollState())
                    .padding(horizontal = 12.dp, vertical = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                ToolChip(
                    label = "Pen",
                    icon = Icons.Rounded.Edit,
                    selected = controller.activeTool == NativeInkTool.PEN,
                    tag = "nativeInk.tool.pen",
                    enabled = !isExporting,
                    onClick = { controller.activeTool = NativeInkTool.PEN },
                )
                ToolChip(
                    label = "Highlighter",
                    icon = Icons.Rounded.BorderColor,
                    selected = controller.activeTool == NativeInkTool.HIGHLIGHTER,
                    tag = "nativeInk.tool.highlighter",
                    enabled = !isExporting,
                    onClick = { controller.activeTool = NativeInkTool.HIGHLIGHTER },
                )
                ToolChip(
                    label = "Eraser",
                    icon = Icons.Rounded.AutoFixHigh,
                    selected = controller.activeTool == NativeInkTool.ERASER,
                    tag = "nativeInk.tool.eraser",
                    enabled = !isExporting,
                    onClick = { controller.activeTool = NativeInkTool.ERASER },
                )

                Spacer(modifier = Modifier.width(6.dp))

                if (controller.activeTool != NativeInkTool.ERASER) {
                    val activeRgb = controller.currentColorArgb and 0x00FFFFFF
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        for ((name, swatchArgb) in InkSwatchColors) {
                            val selected = (swatchArgb and 0x00FFFFFF) == activeRgb
                            Box(
                                modifier = Modifier
                                    .size(26.dp)
                                    .clip(CircleShape)
                                    .background(Color(swatchArgb))
                                    .border(
                                        width = if (selected) 2.5.dp else 1.dp,
                                        color = if (selected) PocketColors.Accent else PocketColors.BorderStrong,
                                        shape = CircleShape,
                                    )
                                    .clickable(enabled = !isExporting) {
                                        controller.selectColor(swatchArgb)
                                    }
                                    .semantics { contentDescription = "Color $name" },
                            )
                        }
                    }

                    Spacer(modifier = Modifier.width(6.dp))

                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        for (preset in NativeInkSizePreset.entries) {
                            val selected = controller.sizePreset == preset
                            Surface(
                                shape = RoundedCornerShape(6.dp),
                                color = if (selected) PocketColors.Accent.copy(alpha = 0.14f) else PocketColors.Elevated,
                                modifier = Modifier
                                    .clip(RoundedCornerShape(6.dp))
                                    .clickable(enabled = !isExporting) {
                                        controller.sizePreset = preset
                                    }
                                    .testTag("nativeInk.size.${preset.name.lowercase()}"),
                            ) {
                                Text(
                                    text = preset.label,
                                    style = MaterialTheme.typography.labelSmall,
                                    fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
                                    color = if (selected) PocketColors.Accent else PocketColors.Text,
                                    modifier = Modifier.padding(horizontal = 8.dp, vertical = 5.dp),
                                )
                            }
                        }
                    }
                }
            }

            HorizontalDivider(color = PocketColors.Border)

            // Front-buffered Jetpack Ink canvas
            Box(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth()
                    .background(PocketColors.Background),
            ) {
                AndroidView(
                    factory = { ctx -> NativeInkCanvasView(ctx, controller) },
                    update = { view ->
                        view.updateGuideStyle(controller.guideStyle)
                    },
                    modifier = Modifier
                        .fillMaxSize()
                        .testTag("nativeInk.canvas"),
                )

                if (controller.isEmpty) {
                    Column(
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(6.dp),
                        modifier = Modifier
                            .align(Alignment.Center)
                            .padding(horizontal = 24.dp)
                            .testTag("nativeInk.emptyHint"),
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.Draw,
                            contentDescription = null,
                            tint = PocketColors.TextDim.copy(alpha = 0.55f),
                            modifier = Modifier.size(32.dp),
                        )
                        Text(
                            text = if (controller.drawingPolicy == NativeInkDrawingPolicy.PENCIL_ONLY) {
                                "Draw with stylus (finger input disabled)"
                            } else {
                                "Draw with stylus or finger"
                            },
                            style = MaterialTheme.typography.bodyMedium,
                            fontWeight = FontWeight.Medium,
                            color = PocketColors.TextDim,
                            textAlign = TextAlign.Center,
                        )
                        Text(
                            text = "Native Jetpack Ink sheet · drawings stay in memory until you tap Done",
                            style = MaterialTheme.typography.labelSmall,
                            color = PocketColors.TextDim.copy(alpha = 0.85f),
                            textAlign = TextAlign.Center,
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun ToolbarIconAction(
    icon: ImageVector,
    label: String,
    tag: String,
    enabled: Boolean,
    active: Boolean,
    onClick: () -> Unit,
) {
    IconButton(
        onClick = onClick,
        enabled = enabled,
        modifier = Modifier
            .size(34.dp)
            .clip(RoundedCornerShape(7.dp))
            .background(if (active) PocketColors.Accent.copy(alpha = 0.12f) else Color.Transparent)
            .testTag(tag),
    ) {
        Icon(
            imageVector = icon,
            contentDescription = label,
            tint = when {
                !enabled -> PocketColors.TextDim.copy(alpha = 0.4f)
                active -> PocketColors.Accent
                else -> PocketColors.Text
            },
            modifier = Modifier.size(19.dp),
        )
    }
}

@Composable
private fun ToolChip(
    label: String,
    icon: ImageVector,
    selected: Boolean,
    tag: String,
    enabled: Boolean,
    onClick: () -> Unit,
) {
    Surface(
        shape = CircleShape,
        color = if (selected) PocketColors.Accent.copy(alpha = 0.14f) else PocketColors.Elevated,
        border = BorderStroke(
            1.dp,
            if (selected) PocketColors.Accent.copy(alpha = 0.45f) else PocketColors.Border,
        ),
        modifier = Modifier
            .clip(CircleShape)
            .clickable(enabled = enabled, onClick = onClick)
            .testTag(tag),
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(5.dp),
        ) {
            Icon(
                imageVector = icon,
                contentDescription = null,
                tint = if (selected) PocketColors.Accent else PocketColors.Text,
                modifier = Modifier.size(15.dp),
            )
            Text(
                text = label,
                style = MaterialTheme.typography.labelMedium,
                fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
                color = if (selected) PocketColors.Accent else PocketColors.Text,
            )
        }
    }
}
