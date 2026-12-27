package com.shifamily.pocketagent.viewer

import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color as AndroidColor
import android.graphics.pdf.PdfRenderer
import android.os.ParcelFileDescriptor
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectTransformGestures
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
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
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.NavigateBefore
import androidx.compose.material.icons.automirrored.rounded.NavigateNext
import androidx.compose.material.icons.automirrored.rounded.OpenInNew
import androidx.compose.material.icons.automirrored.rounded.Redo
import androidx.compose.material.icons.automirrored.rounded.Undo
import androidx.compose.material.icons.rounded.AutoFixHigh
import androidx.compose.material.icons.rounded.BorderColor
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.DeleteOutline
import androidx.compose.material.icons.rounded.Description
import androidx.compose.material.icons.rounded.Draw
import androidx.compose.material.icons.rounded.Edit
import androidx.compose.material.icons.rounded.Share
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.content.FileProvider
import com.shifamily.pocketagent.BuildConfig
import com.shifamily.pocketagent.core.NativeInkDrawingPolicy
import com.shifamily.pocketagent.core.Origin
import com.shifamily.pocketagent.core.OriginGuard
import com.shifamily.pocketagent.core.QuickLookCancelReason
import com.shifamily.pocketagent.core.QuickLookMimeAllowlist
import com.shifamily.pocketagent.core.QuickLookRequest
import com.shifamily.pocketagent.core.QuickLookResultPayload
import com.shifamily.pocketagent.core.QuickLookTempStaging
import com.shifamily.pocketagent.core.StagedQuickLookFile
import com.shifamily.pocketagent.ink.CapturedInkStroke
import com.shifamily.pocketagent.ink.NativeInkCanvasController
import com.shifamily.pocketagent.ink.NativeInkCanvasView
import com.shifamily.pocketagent.ink.NativeInkSizePreset
import com.shifamily.pocketagent.ink.NativeInkTool
import com.shifamily.pocketagent.ui.theme.PocketColors
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File
import java.util.Locale
import kotlin.math.max
import kotlin.math.roundToInt

private val MarkupSwatchColors: List<Pair<String, Int>> = listOf(
    "Crimson" to 0xFFE02D23.toInt(),
    "Pocket Blue" to 0xFF0A66FF.toInt(),
    "Ink Black" to 0xFF0B0B0D.toInt(),
    "Emerald" to 0xFF1FA855.toInt(),
    "Amber" to 0xFFD97706.toInt(),
    "Highlight Yellow" to 0xFFFACC15.toInt(),
)

private sealed class ViewerLoadState {
    data object Loading : ViewerLoadState()
    data class Ready(val staged: StagedQuickLookFile, val byteLength: Int) : ViewerLoadState()
    data class Failed(val reason: QuickLookCancelReason) : ViewerLoadState()
}

/**
 * In-app PDF/Image/Document Viewer with optional Jetpack Ink Markup and system
 * Share / Open-With via `FileProvider` (PA-378, mirroring iOS `QuickLookPresenter.swift`).
 *
 * Security & cleanup invariants:
 * - Downloads same-origin authenticated artifacts capped at 20 MiB into an isolated per-preview
 *   temp directory via [ArtifactFetcher] + [QuickLookTempStaging] (or accepts a pre-staged file
 *   for offline/instrumented preview testing).
 * - Renders PDFs (`PdfRenderer`), images (bounded `BitmapFactory` with pinch-to-zoom/pan),
 *   and text/Markdown/JSON/CSV files natively.
 * - Optional Jetpack Ink markup overlays [NativeInkCanvasView] directly over images or any PDF
 *   page, exporting marked-up output strictly in memory (`<= 12 MiB` cap) over
 *   `pocketagent:native-quicklook-result`.
 * - Wipes the isolated per-preview temp directory and discards all RAM strokes/bitmaps
 *   immediately on dismiss, Done, Cancel, or App Lock.
 */
@Composable
fun NativeArtifactViewerScreen(
    request: QuickLookRequest,
    originGuard: OriginGuard,
    staging: QuickLookTempStaging,
    cookieHeaderProvider: (Origin) -> String?,
    isLocked: Boolean,
    preStagedFileOverride: StagedQuickLookFile? = null,
    onResult: (QuickLookResultPayload) -> Unit,
    modifier: Modifier = Modifier,
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()

    var loadState by remember(request.requestId) {
        mutableStateOf<ViewerLoadState>(
            if (preStagedFileOverride != null) {
                ViewerLoadState.Ready(preStagedFileOverride, preStagedFileOverride.file.length().toInt())
            } else {
                ViewerLoadState.Loading
            },
        )
    }
    var stagedRef by remember(request.requestId) { mutableStateOf(preStagedFileOverride) }
    var didFinish by remember(request.requestId) { mutableStateOf(false) }

    // PDF rendering state
    var pdfPageCount by remember(request.requestId) { mutableIntStateOf(0) }
    var currentPageIndex by remember(request.requestId) { mutableIntStateOf(0) }
    var renderedBitmap by remember(request.requestId) { mutableStateOf<Bitmap?>(null) }
    var textPreviewContent by remember(request.requestId) { mutableStateOf<String?>(null) }
    var isRenderingPage by remember(request.requestId) { mutableStateOf(false) }

    // Zoom & pan (active while NOT in ink markup mode)
    var zoomScale by remember(request.requestId) { mutableFloatStateOf(1f) }
    var panOffset by remember(request.requestId) { mutableStateOf(Offset.Zero) }

    // Optional Jetpack Ink Markup state (strictly in memory)
    var markupMode by remember(request.requestId) { mutableStateOf(false) }
    var isExporting by remember(request.requestId) { mutableStateOf(false) }
    val inkController = remember(request.requestId) {
        NativeInkCanvasController(initialDrawingPolicy = NativeInkDrawingPolicy.ANY_INPUT).apply {
            selectColor(0xFFE02D23.toInt()) // Default crisp red markup pen
        }
    }
    val strokesByPage = remember(request.requestId) { mutableStateMapOf<Int, List<CapturedInkStroke>>() }
    val canvasSizeByPage = remember(request.requestId) { mutableStateMapOf<Int, MarkupCanvasSizePx>() }

    fun snapshotCurrentPageStrokes() {
        val current = inkController.snapshotStrokes()
        if (current.isEmpty()) {
            strokesByPage.remove(currentPageIndex)
        } else {
            strokesByPage[currentPageIndex] = current
        }
    }

    val hasAnyMarkup = !inkController.isEmpty || strokesByPage.any { (idx, list) ->
        idx != currentPageIndex && list.isNotEmpty()
    }

    fun cleanupLocalResources() {
        inkController.discardDrawing()
        strokesByPage.clear()
        canvasSizeByPage.clear()
        // Never call Bitmap.recycle() on a bitmap previously passed to Compose Image / RenderThread;
        // clearing the reference lets the current frame finish safely before ART frees native pixels.
        renderedBitmap = null
        val staged = stagedRef
        stagedRef = null
        if (staged != null) {
            staging.cleanup(staged.previewDir)
        }
    }

    fun finishOnce(payload: QuickLookResultPayload) {
        if (didFinish) return
        didFinish = true
        cleanupLocalResources()
        onResult(payload)
    }

    // Immediate App Lock cleanup & dismissal
    LaunchedEffect(isLocked) {
        if (isLocked) {
            finishOnce(QuickLookResultPayload.cancelled(request.requestId, QuickLookCancelReason.LOCKED))
        }
    }

    DisposableEffect(request.requestId) {
        onDispose {
            cleanupLocalResources()
        }
    }

    BackHandler(enabled = !isExporting) {
        finishOnce(
            QuickLookResultPayload.cancelled(
                requestId = request.requestId,
                reason = if (hasAnyMarkup) QuickLookCancelReason.USER else QuickLookCancelReason.UNMODIFIED,
            ),
        )
    }

    // 1. Fetch authenticated artifact into isolated per-preview temp dir (unless pre-staged)
    LaunchedEffect(request.requestId, preStagedFileOverride) {
        if (preStagedFileOverride != null) return@LaunchedEffect
        val fetcher = ArtifactFetcher(
            staging = staging,
            cookieHeaderProvider = cookieHeaderProvider,
            isLockedProvider = { isLocked },
        )
        when (val outcome = fetcher.fetch(request, originGuard)) {
            is ArtifactFetchOutcome.Success -> {
                stagedRef = outcome.staged
                loadState = ViewerLoadState.Ready(outcome.staged, outcome.byteLength)
            }

            is ArtifactFetchOutcome.Failure -> {
                loadState = ViewerLoadState.Failed(outcome.reason)
                finishOnce(QuickLookResultPayload.cancelled(request.requestId, outcome.reason))
            }
        }
    }

    // 2. Render staged file (PDF page / image / text) on IO dispatcher
    LaunchedEffect(loadState, currentPageIndex) {
        val ready = loadState as? ViewerLoadState.Ready ?: return@LaunchedEffect
        val file = ready.staged.file
        isRenderingPage = true
        when {
            QuickLookMimeAllowlist.isPdf(request.mimeType) -> {
                val (count, bmp) = withContext(Dispatchers.IO) {
                    renderPdfPageBitmap(file, currentPageIndex)
                }
                pdfPageCount = count
                renderedBitmap = bmp
                if (count == 0 || bmp == null) {
                    finishOnce(QuickLookResultPayload.cancelled(request.requestId, QuickLookCancelReason.FAILED))
                }
            }

            QuickLookMimeAllowlist.isImage(request.mimeType) -> {
                val bmp = withContext(Dispatchers.IO) {
                    ArtifactMarkupExporter.decodeBoundedImageFile(file, MAX_PREVIEW_EDGE_PX)
                }
                renderedBitmap = bmp
                if (bmp == null) {
                    finishOnce(QuickLookResultPayload.cancelled(request.requestId, QuickLookCancelReason.FAILED))
                }
            }

            QuickLookMimeAllowlist.isText(request.mimeType) -> {
                textPreviewContent = withContext(Dispatchers.IO) {
                    readBoundedTextPreview(file)
                }
            }
        }
        isRenderingPage = false
    }

    fun switchPdfPage(nextPage: Int) {
        if (nextPage !in 0 until pdfPageCount || nextPage == currentPageIndex) return
        snapshotCurrentPageStrokes()
        currentPageIndex = nextPage
        zoomScale = 1f
        panOffset = Offset.Zero
        val nextStrokes = strokesByPage[nextPage].orEmpty()
        inkController.replaceStrokes(nextStrokes)
    }

    fun exportAndFinish() {
        if (isExporting || didFinish) return
        val staged = stagedRef ?: return
        snapshotCurrentPageStrokes()
        val allPages = strokesByPage.toMap()
        val allSizes = canvasSizeByPage.toMap()
        if (allPages.values.all { it.isEmpty() }) {
            finishOnce(QuickLookResultPayload.cancelled(request.requestId, QuickLookCancelReason.UNMODIFIED))
            return
        }
        isExporting = true
        scope.launch(Dispatchers.Main.immediate) {
            val result = withContext(Dispatchers.IO) {
                ArtifactMarkupExporter.export(
                    request = request,
                    stagedFile = staged.file,
                    strokesByPage = allPages,
                    canvasSizeByPage = allSizes,
                )
            }
            isExporting = false
            finishOnce(result)
        }
    }

    Surface(
        modifier = modifier
            .fillMaxSize()
            .background(PocketColors.Background)
            .statusBarsPadding()
            .navigationBarsPadding()
            .testTag("artifactViewer.screen"),
        color = PocketColors.Background,
    ) {
        Column(modifier = Modifier.fillMaxSize()) {
            // Top bar
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(PocketColors.Elevated)
                    .padding(horizontal = 8.dp, vertical = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                IconButton(
                    onClick = {
                        finishOnce(
                            QuickLookResultPayload.cancelled(
                                requestId = request.requestId,
                                reason = if (hasAnyMarkup) QuickLookCancelReason.USER else QuickLookCancelReason.UNMODIFIED,
                            ),
                        )
                    },
                    enabled = !isExporting,
                    modifier = Modifier.testTag("artifactViewer.closeButton"),
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Close,
                        contentDescription = "Close viewer",
                        tint = PocketColors.Text,
                    )
                }

                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        text = request.filename,
                        style = MaterialTheme.typography.titleSmall,
                        fontWeight = FontWeight.SemiBold,
                        color = PocketColors.Text,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.testTag("artifactViewer.title"),
                    )
                    val readyState = loadState as? ViewerLoadState.Ready
                    val sub = buildString {
                        if (pdfPageCount > 1) {
                            append("Page ${currentPageIndex + 1} / $pdfPageCount · ")
                        }
                        if (readyState != null) {
                            append(formatViewerBytes(readyState.byteLength))
                        } else {
                            append("Loading…")
                        }
                    }
                    Text(
                        text = sub,
                        style = MaterialTheme.typography.labelSmall,
                        color = PocketColors.TextDim,
                        maxLines = 1,
                    )
                }

                val ready = loadState as? ViewerLoadState.Ready
                if (ready != null) {
                    if (request.effectiveAllowMarkup) {
                        Surface(
                            shape = CircleShape,
                            color = if (markupMode) PocketColors.Accent.copy(alpha = 0.16f) else PocketColors.Background,
                            border = BorderStroke(
                                1.dp,
                                if (markupMode) PocketColors.Accent else PocketColors.BorderStrong,
                            ),
                            modifier = Modifier
                                .clip(CircleShape)
                                .clickable(enabled = !isExporting) {
                                    if (markupMode) {
                                        snapshotCurrentPageStrokes()
                                        markupMode = false
                                    } else {
                                        zoomScale = 1f
                                        panOffset = Offset.Zero
                                        markupMode = true
                                    }
                                }
                                .testTag("artifactViewer.markupToggle"),
                        ) {
                            Row(
                                modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(4.dp),
                            ) {
                                Icon(
                                    imageVector = Icons.Rounded.Draw,
                                    contentDescription = "Toggle Ink Markup",
                                    tint = if (markupMode) PocketColors.Accent else PocketColors.Text,
                                    modifier = Modifier.size(16.dp),
                                )
                                Text(
                                    text = if (markupMode) "Markup On" else "Markup",
                                    style = MaterialTheme.typography.labelMedium,
                                    fontWeight = FontWeight.Medium,
                                    color = if (markupMode) PocketColors.Accent else PocketColors.Text,
                                )
                            }
                        }
                    }

                    IconButton(
                        onClick = { shareStagedArtifact(context, ready.staged.file, request.mimeType) },
                        enabled = !isExporting && !isLocked,
                        modifier = Modifier.testTag("artifactViewer.shareButton"),
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.Share,
                            contentDescription = "Share artifact",
                            tint = PocketColors.Text,
                            modifier = Modifier.size(20.dp),
                        )
                    }

                    IconButton(
                        onClick = { openStagedArtifactWith(context, ready.staged.file, request.mimeType) },
                        enabled = !isExporting && !isLocked,
                        modifier = Modifier.testTag("artifactViewer.openWithButton"),
                    ) {
                        Icon(
                            imageVector = Icons.AutoMirrored.Rounded.OpenInNew,
                            contentDescription = "Open with external app",
                            tint = PocketColors.Text,
                            modifier = Modifier.size(20.dp),
                        )
                    }

                    if (request.effectiveAllowMarkup && hasAnyMarkup) {
                        Button(
                            onClick = { exportAndFinish() },
                            enabled = !isExporting,
                            shape = RoundedCornerShape(8.dp),
                            contentPadding = PaddingValues(horizontal = 12.dp, vertical = 6.dp),
                            colors = ButtonDefaults.buttonColors(
                                containerColor = PocketColors.Accent,
                                contentColor = PocketColors.OnAccent,
                            ),
                            modifier = Modifier
                                .height(34.dp)
                                .testTag("artifactViewer.doneButton"),
                        ) {
                            if (isExporting) {
                                CircularProgressIndicator(
                                    modifier = Modifier.size(14.dp),
                                    strokeWidth = 2.dp,
                                    color = Color.White,
                                )
                            } else {
                                Text(
                                    text = "Done",
                                    style = MaterialTheme.typography.labelMedium,
                                    fontWeight = FontWeight.SemiBold,
                                )
                            }
                        }
                    }
                }
            }

            HorizontalDivider(color = PocketColors.Border)

            // Markup tool strip (strictly when Markup mode is toggled ON)
            if (markupMode && request.effectiveAllowMarkup) {
                MarkupToolBar(
                    controller = inkController,
                    enabled = !isExporting,
                )
                HorizontalDivider(color = PocketColors.Border)
            }

            // Main content viewport
            Box(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth()
                    .background(Color(0xFFF1F3F6)),
                contentAlignment = Alignment.Center,
            ) {
                when (val state = loadState) {
                    ViewerLoadState.Loading -> {
                        Column(
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.spacedBy(10.dp),
                            modifier = Modifier.testTag("artifactViewer.loading"),
                        ) {
                            CircularProgressIndicator(color = PocketColors.Accent)
                            Text(
                                text = "Loading preview…",
                                style = MaterialTheme.typography.bodyMedium,
                                color = PocketColors.TextDim,
                            )
                        }
                    }

                    is ViewerLoadState.Failed -> {
                        Text(
                            text = "Could not load artifact preview.",
                            style = MaterialTheme.typography.bodyMedium,
                            color = PocketColors.Danger,
                        )
                    }

                    is ViewerLoadState.Ready -> {
                        when {
                            QuickLookMimeAllowlist.isPdf(request.mimeType) ||
                                QuickLookMimeAllowlist.isImage(request.mimeType) -> {
                                val bmp = renderedBitmap
                                if (bmp != null && !bmp.isRecycled) {
                                    val aspectRatio = (bmp.width.toFloat() / max(1, bmp.height).toFloat())
                                        .coerceIn(0.25f, 4f)
                                    val zoomModifier = if (!markupMode) {
                                        Modifier
                                            .pointerInput(request.requestId, currentPageIndex) {
                                                detectTransformGestures { _, pan, zoom, _ ->
                                                    val nextScale = (zoomScale * zoom).coerceIn(1f, 5f)
                                                    zoomScale = nextScale
                                                    panOffset = if (nextScale <= 1.01f) {
                                                        Offset.Zero
                                                    } else {
                                                        panOffset + pan
                                                    }
                                                }
                                            }
                                            .graphicsLayer(
                                                scaleX = zoomScale,
                                                scaleY = zoomScale,
                                                translationX = panOffset.x,
                                                translationY = panOffset.y,
                                            )
                                    } else {
                                        Modifier
                                    }

                                    Box(
                                        modifier = Modifier
                                            .padding(12.dp)
                                            .then(zoomModifier),
                                        contentAlignment = Alignment.Center,
                                    ) {
                                        Box(
                                            modifier = Modifier
                                                .aspectRatio(aspectRatio)
                                                .background(Color.White, RoundedCornerShape(4.dp))
                                                .onSizeChanged { sz ->
                                                    if (sz.width > 0 && sz.height > 0) {
                                                        canvasSizeByPage[currentPageIndex] =
                                                            MarkupCanvasSizePx(sz.width, sz.height)
                                                    }
                                                }
                                                .testTag("artifactViewer.mediaSurface"),
                                        ) {
                                            Image(
                                                bitmap = bmp.asImageBitmap(),
                                                contentDescription = request.filename,
                                                contentScale = ContentScale.Fit,
                                                modifier = Modifier.fillMaxSize(),
                                            )

                                            // Keep Jetpack Ink canvas mounted whenever markup mode is active
                                            // OR the page already has strokes so annotations remain visible!
                                            if (request.effectiveAllowMarkup && (markupMode || !inkController.isEmpty)) {
                                                AndroidView(
                                                    factory = { ctx ->
                                                        NativeInkCanvasView(
                                                            context = ctx,
                                                            controller = inkController,
                                                            transparentBackground = true,
                                                        ).apply {
                                                            inputEnabled = markupMode
                                                        }
                                                    },
                                                    update = { view ->
                                                        view.inputEnabled = markupMode
                                                    },
                                                    modifier = Modifier
                                                        .fillMaxSize()
                                                        .testTag("artifactViewer.inkOverlay"),
                                                )
                                            }
                                        }
                                    }
                                } else if (isRenderingPage) {
                                    CircularProgressIndicator(color = PocketColors.Accent)
                                }
                            }

                            QuickLookMimeAllowlist.isText(request.mimeType) -> {
                                SelectionContainer {
                                    Text(
                                        text = textPreviewContent.orEmpty(),
                                        style = MaterialTheme.typography.bodySmall,
                                        fontFamily = FontFamily.Monospace,
                                        color = PocketColors.Text,
                                        modifier = Modifier
                                            .fillMaxSize()
                                            .background(PocketColors.Background)
                                            .verticalScroll(rememberScrollState())
                                            .padding(16.dp)
                                            .testTag("artifactViewer.textContent"),
                                    )
                                }
                            }

                            else -> {
                                Surface(
                                    shape = RoundedCornerShape(16.dp),
                                    color = PocketColors.Background,
                                    border = BorderStroke(1.dp, PocketColors.Border),
                                    modifier = Modifier.padding(24.dp),
                                ) {
                                    Column(
                                        modifier = Modifier.padding(24.dp),
                                        horizontalAlignment = Alignment.CenterHorizontally,
                                        verticalArrangement = Arrangement.spacedBy(12.dp),
                                    ) {
                                        Icon(
                                            imageVector = Icons.Rounded.Description,
                                            contentDescription = null,
                                            tint = PocketColors.Accent,
                                            modifier = Modifier.size(44.dp),
                                        )
                                        Text(
                                            text = request.filename,
                                            style = MaterialTheme.typography.titleMedium,
                                            fontWeight = FontWeight.SemiBold,
                                            color = PocketColors.Text,
                                        )
                                        Text(
                                            text = "${request.mimeType} · ${formatViewerBytes(state.byteLength)}",
                                            style = MaterialTheme.typography.bodySmall,
                                            color = PocketColors.TextDim,
                                        )
                                        Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                                            Button(
                                                onClick = { openStagedArtifactWith(context, state.staged.file, request.mimeType) },
                                                colors = ButtonDefaults.buttonColors(
                                                    containerColor = PocketColors.Accent,
                                                    contentColor = PocketColors.OnAccent,
                                                ),
                                            ) {
                                                Icon(Icons.AutoMirrored.Rounded.OpenInNew, null, Modifier.size(16.dp))
                                                Spacer(Modifier.width(6.dp))
                                                Text("Open With…")
                                            }
                                            OutlinedButton(
                                                onClick = { shareStagedArtifact(context, state.staged.file, request.mimeType) },
                                            ) {
                                                Icon(Icons.Rounded.Share, null, Modifier.size(16.dp))
                                                Spacer(Modifier.width(6.dp))
                                                Text("Share")
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }

            // Multi-page PDF pager footer
            if (QuickLookMimeAllowlist.isPdf(request.mimeType) && pdfPageCount > 1) {
                HorizontalDivider(color = PocketColors.Border)
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .background(PocketColors.Elevated)
                        .padding(horizontal = 12.dp, vertical = 6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    IconButton(
                        onClick = { switchPdfPage(currentPageIndex - 1) },
                        enabled = currentPageIndex > 0 && !isExporting,
                        modifier = Modifier.testTag("artifactViewer.prevPageButton"),
                    ) {
                        Icon(
                            imageVector = Icons.AutoMirrored.Rounded.NavigateBefore,
                            contentDescription = "Previous page",
                            tint = if (currentPageIndex > 0) PocketColors.Text else PocketColors.TextDim.copy(alpha = 0.4f),
                        )
                    }
                    Text(
                        text = "Page ${currentPageIndex + 1} of $pdfPageCount",
                        style = MaterialTheme.typography.labelLarge,
                        color = PocketColors.Text,
                        modifier = Modifier.testTag("artifactViewer.pageIndicator"),
                    )
                    IconButton(
                        onClick = { switchPdfPage(currentPageIndex + 1) },
                        enabled = currentPageIndex < pdfPageCount - 1 && !isExporting,
                        modifier = Modifier.testTag("artifactViewer.nextPageButton"),
                    ) {
                        Icon(
                            imageVector = Icons.AutoMirrored.Rounded.NavigateNext,
                            contentDescription = "Next page",
                            tint = if (currentPageIndex < pdfPageCount - 1) PocketColors.Text else PocketColors.TextDim.copy(alpha = 0.4f),
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun MarkupToolBar(
    controller: NativeInkCanvasController,
    enabled: Boolean,
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .background(PocketColors.Background)
            .horizontalScroll(rememberScrollState())
            .padding(horizontal = 10.dp, vertical = 6.dp)
            .testTag("artifactViewer.markupToolbar"),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        IconButton(
            onClick = { controller.undo() },
            enabled = controller.canUndo && enabled,
            modifier = Modifier
                .size(32.dp)
                .testTag("artifactViewer.undoButton"),
        ) {
            Icon(
                imageVector = Icons.AutoMirrored.Rounded.Undo,
                contentDescription = "Undo",
                tint = if (controller.canUndo) PocketColors.Text else PocketColors.TextDim.copy(alpha = 0.4f),
                modifier = Modifier.size(18.dp),
            )
        }
        IconButton(
            onClick = { controller.redo() },
            enabled = controller.canRedo && enabled,
            modifier = Modifier
                .size(32.dp)
                .testTag("artifactViewer.redoButton"),
        ) {
            Icon(
                imageVector = Icons.AutoMirrored.Rounded.Redo,
                contentDescription = "Redo",
                tint = if (controller.canRedo) PocketColors.Text else PocketColors.TextDim.copy(alpha = 0.4f),
                modifier = Modifier.size(18.dp),
            )
        }
        IconButton(
            onClick = { controller.clearCanvas() },
            enabled = !controller.isEmpty && enabled,
            modifier = Modifier
                .size(32.dp)
                .testTag("artifactViewer.clearButton"),
        ) {
            Icon(
                imageVector = Icons.Rounded.DeleteOutline,
                contentDescription = "Clear markup",
                tint = if (!controller.isEmpty) PocketColors.Text else PocketColors.TextDim.copy(alpha = 0.4f),
                modifier = Modifier.size(18.dp),
            )
        }

        for ((tool, icon, label) in listOf(
            Triple(NativeInkTool.PEN, Icons.Rounded.Edit, "Pen"),
            Triple(NativeInkTool.HIGHLIGHTER, Icons.Rounded.BorderColor, "Highlighter"),
            Triple(NativeInkTool.ERASER, Icons.Rounded.AutoFixHigh, "Eraser"),
        )) {
            val selected = controller.activeTool == tool
            Surface(
                shape = CircleShape,
                color = if (selected) PocketColors.Accent.copy(alpha = 0.14f) else PocketColors.Elevated,
                border = BorderStroke(1.dp, if (selected) PocketColors.Accent else PocketColors.Border),
                modifier = Modifier
                    .clip(CircleShape)
                    .clickable(enabled = enabled) { controller.activeTool = tool }
                    .testTag("artifactViewer.tool.${tool.name.lowercase(Locale.US)}"),
            ) {
                Row(
                    modifier = Modifier.padding(horizontal = 9.dp, vertical = 5.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Icon(
                        imageVector = icon,
                        contentDescription = label,
                        tint = if (selected) PocketColors.Accent else PocketColors.Text,
                        modifier = Modifier.size(14.dp),
                    )
                    Text(
                        text = label,
                        style = MaterialTheme.typography.labelSmall,
                        color = if (selected) PocketColors.Accent else PocketColors.Text,
                    )
                }
            }
        }

        if (controller.activeTool != NativeInkTool.ERASER) {
            val activeRgb = controller.currentColorArgb and 0x00FFFFFF
            for ((name, swatchArgb) in MarkupSwatchColors) {
                val selected = (swatchArgb and 0x00FFFFFF) == activeRgb
                Box(
                    modifier = Modifier
                        .size(24.dp)
                        .clip(CircleShape)
                        .background(Color(swatchArgb))
                        .border(
                            width = if (selected) 2.dp else 1.dp,
                            color = if (selected) PocketColors.Accent else PocketColors.BorderStrong,
                            shape = CircleShape,
                        )
                        .clickable(enabled = enabled) { controller.selectColor(swatchArgb) }
                        .semantics { contentDescription = "Markup color $name" },
                )
            }
            for (preset in NativeInkSizePreset.entries) {
                val selected = controller.sizePreset == preset
                Surface(
                    shape = RoundedCornerShape(6.dp),
                    color = if (selected) PocketColors.Accent.copy(alpha = 0.14f) else PocketColors.Elevated,
                    modifier = Modifier
                        .clip(RoundedCornerShape(6.dp))
                        .clickable(enabled = enabled) { controller.sizePreset = preset },
                ) {
                    Text(
                        text = preset.label,
                        style = MaterialTheme.typography.labelSmall,
                        color = if (selected) PocketColors.Accent else PocketColors.Text,
                        modifier = Modifier.padding(horizontal = 7.dp, vertical = 4.dp),
                    )
                }
            }
        }
    }
}

private fun renderPdfPageBitmap(file: File, pageIndex: Int): Pair<Int, Bitmap?> {
    val pfd = try {
        ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY)
    } catch (_: Exception) {
        return 0 to null
    }
    return try {
        PdfRenderer(pfd).use { renderer ->
            val count = renderer.pageCount
            if (count <= 0 || pageIndex !in 0 until count) {
                return count to null
            }
            renderer.openPage(pageIndex).use { page ->
                val longest = max(1, max(page.width, page.height)).toFloat()
                val scale = (MAX_PREVIEW_EDGE_PX / longest).coerceIn(1f, 2.5f)
                val w = max(1, (page.width * scale).roundToInt())
                val h = max(1, (page.height * scale).roundToInt())
                val bmp = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888)
                Canvas(bmp).drawColor(AndroidColor.WHITE)
                page.render(bmp, null, null, PdfRenderer.Page.RENDER_MODE_FOR_DISPLAY)
                count to bmp
            }
        }
    } catch (_: Throwable) {
        0 to null
    } finally {
        try {
            pfd.close()
        } catch (_: Exception) {
        }
    }
}

private fun readBoundedTextPreview(file: File): String = try {
    val maxBytes = 512 * 1024
    val len = file.length()
    val bytes = file.inputStream().use { input ->
        val limit = minOf(len, maxBytes.toLong()).toInt().coerceAtLeast(0)
        val buf = ByteArray(limit)
        var offset = 0
        while (offset < limit) {
            val n = input.read(buf, offset, limit - offset)
            if (n <= 0) break
            offset += n
        }
        buf.copyOf(offset)
    }
    val text = bytes.toString(Charsets.UTF_8)
    if (len > maxBytes) "$text\n\n… (preview truncated at 512 KB; use Share or Open With to view full file)" else text
} catch (_: Exception) {
    "Could not read text preview."
}

private fun shareStagedArtifact(context: Context, file: File, mimeType: String) {
    try {
        (context.applicationContext as? com.shifamily.pocketagent.PocketAgentApplication)
            ?.appLockManager
            ?.markOneShotExternalActivityLaunched()
        val uri = FileProvider.getUriForFile(context, "${BuildConfig.APPLICATION_ID}.fileprovider", file)
        val shareIntent = Intent(Intent.ACTION_SEND).apply {
            type = mimeType
            putExtra(Intent.EXTRA_STREAM, uri)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        val chooser = Intent.createChooser(shareIntent, file.name).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        context.startActivity(chooser)
    } catch (_: Exception) {
    }
}

private fun openStagedArtifactWith(context: Context, file: File, mimeType: String) {
    try {
        (context.applicationContext as? com.shifamily.pocketagent.PocketAgentApplication)
            ?.appLockManager
            ?.markOneShotExternalActivityLaunched()
        val uri = FileProvider.getUriForFile(context, "${BuildConfig.APPLICATION_ID}.fileprovider", file)
        val viewIntent = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(uri, mimeType)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        context.startActivity(Intent.createChooser(viewIntent, "Open with").apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        })
    } catch (_: Exception) {
    }
}

private fun formatViewerBytes(bytes: Int): String = when {
    bytes >= 1024 * 1024 -> String.format(Locale.US, "%.1f MB", bytes / (1024.0 * 1024.0))
    bytes >= 1024 -> "${bytes / 1024} KB"
    else -> "$bytes B"
}

private const val MAX_PREVIEW_EDGE_PX = 2048
