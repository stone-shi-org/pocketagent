package com.shifamily.pocketagent.pdf

import android.graphics.Bitmap
import android.graphics.Color as AndroidColor
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.NavigateBefore
import androidx.compose.material.icons.automirrored.rounded.NavigateNext
import androidx.compose.material.icons.automirrored.rounded.OpenInNew
import androidx.compose.material.icons.automirrored.rounded.Redo
import androidx.compose.material.icons.automirrored.rounded.Undo
import androidx.compose.material.icons.rounded.AutoFixHigh
import androidx.compose.material.icons.rounded.BorderColor
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.CloudDone
import androidx.compose.material.icons.rounded.DeleteOutline
import androidx.compose.material.icons.rounded.Draw
import androidx.compose.material.icons.rounded.Edit
import androidx.compose.material.icons.rounded.ErrorOutline
import androidx.compose.material.icons.rounded.PanTool
import androidx.compose.material.icons.rounded.Save
import androidx.compose.material.icons.rounded.Tune
import androidx.compose.material.icons.rounded.WarningAmber
import androidx.compose.material.icons.rounded.ZoomIn
import androidx.compose.material.icons.rounded.ZoomOut
import androidx.compose.material3.AlertDialog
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
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.ExperimentalComposeUiApi
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.drawscope.Stroke as ComposeStroke
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.input.pointer.PointerEventType
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import com.shifamily.pocketagent.core.FastPathRouteBuilder
import com.shifamily.pocketagent.core.NativeHapticStyle
import com.shifamily.pocketagent.core.NativeInkDrawingPolicy
import com.shifamily.pocketagent.core.NativeNotesError
import com.shifamily.pocketagent.core.PdfAnnotationPersistenceTarget
import com.shifamily.pocketagent.core.PdfAnnotationSaveOutcome
import com.shifamily.pocketagent.core.PdfAnnotationService
import com.shifamily.pocketagent.core.PdfAnnotationStore
import com.shifamily.pocketagent.core.PdfAnnotationTool
import com.shifamily.pocketagent.core.PdfAnnotatorCancelReason
import com.shifamily.pocketagent.core.PdfAnnotatorOpenRequest
import com.shifamily.pocketagent.core.PdfAnnotatorResultPayload
import com.shifamily.pocketagent.core.PdfPageAnnotationData
import com.shifamily.pocketagent.core.PdfPageCoordinateTransform
import com.shifamily.pocketagent.core.PdfPageMetrics
import com.shifamily.pocketagent.core.PdfVectorStroke
import com.shifamily.pocketagent.core.PdfViewportGeometry
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.core.StylusBarrelAction
import com.shifamily.pocketagent.core.StylusBarrelButtonMode
import com.shifamily.pocketagent.core.StylusHoverState
import com.shifamily.pocketagent.core.StylusQuickPaletteState
import com.shifamily.pocketagent.ink.NativeInkSizePreset
import com.shifamily.pocketagent.ui.theme.PocketColors
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlin.math.max
import kotlin.math.roundToInt

private val PdfInkSwatchColors: List<Pair<String, Int>> = listOf(
    "Ink Black" to 0xFF0B0B0D.toInt(),
    "Pocket Blue" to 0xFF0A66FF.toInt(),
    "Crimson" to 0xFFE02D23.toInt(),
    "Emerald" to 0xFF1FA855.toInt(),
    "Amber" to 0xFFD97706.toInt(),
    "Highlight Yellow" to 0xFFFACC15.toInt(),
)

private sealed class PdfDocLoadState {
    data object Loading : PdfDocLoadState()
    data class Ready(val document: InMemoryPdfDocument) : PdfDocLoadState()
    data class Error(val message: String, val cancelReason: PdfAnnotatorCancelReason) : PdfDocLoadState()
}

/**
 * Native multi-page `PdfRenderer` + low-latency Jetpack Ink (`androidx.ink`) PDF annotation layer
 * for Android tablets and foldables (`PA-382`, mirroring iOS Phase 4F `PA-355`).
 *
 * - Renders multi-page vault PDFs strictly in RAM via [InMemoryPdfDocument] (`StorageManager`
 *   proxy FD — zero unencrypted temp files on disk, bytes zeroed on close or App Lock).
 * - Pairs smooth vertical multi-page scrolling (`LazyColumn`) with per-page dry-ink vector
 *   rendering and a front-buffered [PdfInkPageOverlayView] (`InProgressStrokesView` +
 *   `MotionEventPredictor`) on the active page.
 * - Supports S Pen / USI hover cursor preview (`ACTION_HOVER_MOVE`), barrel-button gestures
 *   (`BUTTON_STYLUS_PRIMARY`: hold-to-erase + hover-tap floating quick palette, configurable),
 *   and palm rejection / stylus-only finger scroll passthrough.
 * - Persists vector strokes cleanly via existing PocketAgent Notes sidecar endpoints
 *   (`/api/notes/vaults/:id/notebooks/page` or `/api/notes/vaults/:id/annotations`) with
 *   `baseVersion` `409 version_conflict` merge / reload / explicit overwrite handling.
 * - Immediately closes, zeros RAM PDF bytes, wipes strokes, and hides whenever [isLocked] is true.
 */
@OptIn(ExperimentalComposeUiApi::class)
@Composable
fun NativePdfAnnotatorScreen(
    request: PdfAnnotatorOpenRequest,
    profile: ServerProfile,
    service: PdfAnnotationService,
    store: PdfAnnotationStore,
    isLocked: Boolean,
    onClose: (PdfAnnotatorResultPayload) -> Unit,
    onOpenFullWeb: ((hashRoute: String) -> Unit)? = null,
    onHaptic: (NativeHapticStyle) -> Unit = {},
    modifier: Modifier = Modifier,
) {
    if (isLocked) return

    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val density = LocalDensity.current
    val uiState by store.state.collectAsState()

    var docLoadState by remember(request.requestId) { mutableStateOf<PdfDocLoadState>(PdfDocLoadState.Loading) }
    var pdfDocRef by remember(request.requestId) { mutableStateOf<InMemoryPdfDocument?>(null) }
    var didFinish by remember(request.requestId) { mutableStateOf(false) }

    // Stylus tool & UX state
    var activeTool by remember(request.requestId) { mutableStateOf(PdfAnnotationTool.PEN) }
    var penColorArgb by remember(request.requestId) { mutableIntStateOf(0xFF0B0B0D.toInt()) }
    var highlighterColorArgb by remember(request.requestId) { mutableIntStateOf(0x66FACC15) }
    var sizePreset by remember(request.requestId) { mutableStateOf(NativeInkSizePreset.MEDIUM) }
    var drawingPolicy by remember(request.requestId) { mutableStateOf(request.drawingPolicy) }
    var barrelMode by remember(request.requestId) { mutableStateOf(StylusBarrelButtonMode.HOLD_ERASER_TAP_PALETTE) }
    var zoomScale by remember(request.requestId) { mutableFloatStateOf(1f) }
    var quickPalette by remember(request.requestId) { mutableStateOf(StylusQuickPaletteState.CLOSED) }
    var isHoldingBarrelEraser by remember(request.requestId) { mutableStateOf(false) }
    var currentHoverState by remember(request.requestId) { mutableStateOf(StylusHoverState.HIDDEN) }
    var pendingOverwriteConflictPage by remember(request.requestId) { mutableStateOf<Int?>(null) }

    val listState = rememberLazyListState()

    fun releaseInMemoryPdf() {
        val doc = pdfDocRef
        pdfDocRef = null
        doc?.close()
    }

    fun finishOnce(payload: PdfAnnotatorResultPayload) {
        if (didFinish) return
        didFinish = true
        quickPalette = StylusQuickPaletteState.CLOSED
        releaseInMemoryPdf()
        store.closeSession()
        onClose(payload)
    }

    fun closeWithFlush() {
        if (didFinish) return
        val dirty = store.currentState.dirtyPages
        val currentTarget = store.currentState.target
        if (dirty.isNotEmpty() && !isLocked && store.currentState.conflict == null && store.currentState.sidecarReadOnlyError == null) {
            scope.launch {
                store.saveAllDirtyPages(profile)
                val finalState = store.currentState
                val saved = finalState.savedPages.toList().sorted()
                finishOnce(
                    if (saved.isNotEmpty()) {
                        PdfAnnotatorResultPayload.done(
                            requestId = request.requestId,
                            savedPages = saved,
                            totalStrokes = finalState.totalStrokeCount,
                            notebookPath = (currentTarget as? PdfAnnotationPersistenceTarget.InkNotebook)?.notebookPath,
                            notePath = (currentTarget as? PdfAnnotationPersistenceTarget.NoteSidecar)?.notePath,
                        )
                    } else {
                        PdfAnnotatorResultPayload.cancelled(request.requestId, PdfAnnotatorCancelReason.USER)
                    },
                )
            }
        } else {
            val saved = store.currentState.savedPages.toList().sorted()
            finishOnce(
                if (saved.isNotEmpty()) {
                    PdfAnnotatorResultPayload.done(
                        requestId = request.requestId,
                        savedPages = saved,
                        totalStrokes = store.currentState.totalStrokeCount,
                        notebookPath = (currentTarget as? PdfAnnotationPersistenceTarget.InkNotebook)?.notebookPath,
                        notePath = (currentTarget as? PdfAnnotationPersistenceTarget.NoteSidecar)?.notePath,
                    )
                } else {
                    PdfAnnotatorResultPayload.cancelled(request.requestId, PdfAnnotatorCancelReason.USER)
                },
            )
        }
    }

    // Immediate App Lock cleanup & dismissal
    LaunchedEffect(isLocked) {
        if (isLocked) {
            finishOnce(PdfAnnotatorResultPayload.cancelled(request.requestId, PdfAnnotatorCancelReason.LOCKED))
        }
    }

    DisposableEffect(request.requestId) {
        onDispose {
            releaseInMemoryPdf()
            store.closeSession()
        }
    }

    BackHandler(enabled = !uiState.isSaving) {
        closeWithFlush()
    }

    // 1. Download PDF strictly into RAM -> open InMemoryPdfDocument -> hydrate sidecar strokes
    LaunchedEffect(request.requestId, profile.id) {
        if (isLocked) return@LaunchedEffect
        docLoadState = PdfDocLoadState.Loading
        try {
            val bytes = service.downloadPdfBytes(
                profile = profile,
                vaultId = request.vaultId,
                pdfPath = request.pdfPath,
                hostId = request.hostId,
            )
            if (isLocked) {
                bytes.fill(0)
                return@LaunchedEffect
            }
            val openedDoc = withContext(Dispatchers.IO) {
                InMemoryPdfDocument.open(context, bytes)
            }
            // Zero the transient download copy immediately; InMemoryPdfDocument owns its own copy.
            bytes.fill(0)
            if (isLocked) {
                openedDoc.close()
                return@LaunchedEffect
            }
            pdfDocRef = openedDoc
            val sessionOk = store.openSession(
                profile = profile,
                request = request,
                pageMetrics = openedDoc.pageMetrics,
            )
            if (!sessionOk && isLocked) {
                openedDoc.close()
                pdfDocRef = null
                return@LaunchedEffect
            }
            docLoadState = PdfDocLoadState.Ready(openedDoc)
            val targetIdx = (request.initialPage - 1).coerceIn(0, max(0, openedDoc.pageCount - 1))
            if (targetIdx > 0) {
                listState.scrollToItem(targetIdx)
            }
        } catch (err: CancellationException) {
            throw err
        } catch (_: NativeNotesError.Unauthorized) {
            docLoadState = PdfDocLoadState.Error(
                message = "Sign in required to view this PDF.",
                cancelReason = PdfAnnotatorCancelReason.UNAUTHORIZED,
            )
        } catch (err: NativeNotesError.ServerError) {
            val reason = if (err.statusCode == 413) {
                PdfAnnotatorCancelReason.TOO_LARGE
            } else {
                PdfAnnotatorCancelReason.FETCH_FAILED
            }
            docLoadState = PdfDocLoadState.Error(err.userMessage, reason)
        } catch (err: Exception) {
            docLoadState = PdfDocLoadState.Error(
                message = err.message ?: "Could not load PDF document.",
                cancelReason = PdfAnnotatorCancelReason.FETCH_FAILED,
            )
        }
    }

    // 2. Debounced auto-save whenever pages become dirty (paused on conflict or read-only sidecar)
    val dirtySnapshot = uiState.dirtyPages
    LaunchedEffect(dirtySnapshot, uiState.conflict, uiState.sidecarReadOnlyError, isLocked) {
        if (isLocked || dirtySnapshot.isEmpty() || uiState.conflict != null || uiState.sidecarReadOnlyError != null) {
            return@LaunchedEffect
        }
        delay(650L)
        if (!isLocked && store.currentState.conflict == null) {
            store.saveAllDirtyPages(profile)
        }
    }

    // Sync active page indicator when scrolling
    LaunchedEffect(listState.firstVisibleItemIndex, docLoadState) {
        val ready = docLoadState as? PdfDocLoadState.Ready ?: return@LaunchedEffect
        val pageNum = (listState.firstVisibleItemIndex + 1).coerceIn(1, ready.document.pageCount)
        if (pageNum != store.currentState.activePageNumber) {
            store.setActivePage(pageNum)
        }
    }

    fun selectColor(opaqueArgb: Int) {
        if (activeTool == PdfAnnotationTool.HIGHLIGHTER) {
            highlighterColorArgb = (opaqueArgb and 0x00FFFFFF) or 0x66000000
        } else {
            penColorArgb = (opaqueArgb and 0x00FFFFFF) or 0xFF000000.toInt()
        }
    }

    val overlayCallbacks = remember(request.requestId) {
        object : PdfInkPageOverlayCallbacks {
            override fun onStrokeAdded(pageNumber: Int, stroke: PdfVectorStroke) {
                store.addStroke(pageNumber, stroke)
            }

            override fun onStrokesErased(pageNumber: Int, erasedIds: Set<String>) {
                store.eraseStrokes(pageNumber, erasedIds)
            }

            override fun onBarrelAction(
                action: StylusBarrelAction,
                paletteState: StylusQuickPaletteState,
                effectiveTool: PdfAnnotationTool,
            ) {
                when (action) {
                    StylusBarrelAction.BEGIN_HOLD_ERASER -> {
                        isHoldingBarrelEraser = true
                        onHaptic(NativeHapticStyle.SELECTION)
                    }

                    StylusBarrelAction.END_HOLD_ERASER -> {
                        isHoldingBarrelEraser = false
                    }

                    StylusBarrelAction.TOGGLE_QUICK_PALETTE -> {
                        quickPalette = paletteState
                        onHaptic(NativeHapticStyle.LIGHT)
                    }

                    StylusBarrelAction.TOGGLE_ERASER_TOOL -> {
                        activeTool = effectiveTool
                        onHaptic(NativeHapticStyle.SELECTION)
                    }

                    StylusBarrelAction.UNDO_STROKE -> {
                        if (store.undo()) {
                            onHaptic(NativeHapticStyle.LIGHT)
                        }
                    }

                    StylusBarrelAction.NONE -> Unit
                }
            }

            override fun onHoverStateChanged(hoverState: StylusHoverState) {
                currentHoverState = hoverState
            }
        }
    }

    val modeLabel = when (uiState.target) {
        is PdfAnnotationPersistenceTarget.NoteSidecar -> "Note Sidecar"
        is PdfAnnotationPersistenceTarget.InkNotebook -> "Ink Notebook"
        null -> "PDF Ink"
    }

    Surface(
        modifier = modifier
            .fillMaxSize()
            .background(PocketColors.Background)
            .statusBarsPadding()
            .navigationBarsPadding()
            .testTag("pdfAnnotator.screen"),
        color = PocketColors.Background,
    ) {
        Column(modifier = Modifier.fillMaxSize()) {
            // ---- Top Bar ----
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(PocketColors.Elevated)
                    .padding(horizontal = 8.dp, vertical = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                IconButton(
                    onClick = { closeWithFlush() },
                    enabled = !uiState.isSaving,
                    modifier = Modifier.testTag("pdfAnnotator.closeButton"),
                ) {
                    Icon(Icons.Rounded.Close, contentDescription = "Close PDF annotator", tint = PocketColors.Text)
                }

                Column(modifier = Modifier.weight(1f)) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Text(
                            text = uiState.title.ifBlank { request.title ?: request.pdfPath.substringAfterLast('/') },
                            style = MaterialTheme.typography.titleSmall,
                            fontWeight = FontWeight.SemiBold,
                            color = PocketColors.Text,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.testTag("pdfAnnotator.title"),
                        )
                        Text(
                            text = modeLabel,
                            style = MaterialTheme.typography.labelSmall,
                            fontWeight = FontWeight.SemiBold,
                            color = PocketColors.Accent,
                            modifier = Modifier
                                .clip(CircleShape)
                                .background(PocketColors.Accent.copy(alpha = 0.12f))
                                .padding(horizontal = 7.dp, vertical = 2.dp)
                                .testTag("pdfAnnotator.modeBadge"),
                        )
                    }
                    val subtitle = buildString {
                        if (uiState.pageCount > 0) {
                            append("Page ${uiState.activePageNumber} / ${uiState.pageCount}")
                            append(" · ")
                        }
                        append("${uiState.totalStrokeCount} strokes")
                        when {
                            uiState.sidecarReadOnlyError != null -> append(" · Read-only")
                            uiState.conflict != null -> append(" · Version conflict")
                            uiState.isSaving -> append(" · Saving…")
                            uiState.dirtyPages.isNotEmpty() -> append(" · Unsaved")
                            uiState.savedPages.isNotEmpty() -> append(" · Saved")
                        }
                        if (isHoldingBarrelEraser) {
                            append(" · Barrel Eraser")
                        } else if (currentHoverState.isHovering) {
                            append(" · Stylus Hover")
                        }
                    }
                    Text(
                        text = subtitle,
                        style = MaterialTheme.typography.labelSmall,
                        color = if (uiState.conflict != null || uiState.sidecarReadOnlyError != null) {
                            PocketColors.Danger
                        } else {
                            PocketColors.TextDim
                        },
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.testTag("pdfAnnotator.statusLabel"),
                    )
                }

                IconButton(
                    onClick = {
                        if (store.undo()) onHaptic(NativeHapticStyle.LIGHT)
                    },
                    enabled = uiState.canUndoActivePage && !uiState.isSaving,
                    modifier = Modifier.testTag("pdfAnnotator.undoButton"),
                ) {
                    Icon(
                        Icons.AutoMirrored.Rounded.Undo,
                        contentDescription = "Undo",
                        tint = if (uiState.canUndoActivePage) PocketColors.Text else PocketColors.TextDim.copy(alpha = 0.4f),
                    )
                }
                IconButton(
                    onClick = {
                        if (store.redo()) onHaptic(NativeHapticStyle.LIGHT)
                    },
                    enabled = uiState.canRedoActivePage && !uiState.isSaving,
                    modifier = Modifier.testTag("pdfAnnotator.redoButton"),
                ) {
                    Icon(
                        Icons.AutoMirrored.Rounded.Redo,
                        contentDescription = "Redo",
                        tint = if (uiState.canRedoActivePage) PocketColors.Text else PocketColors.TextDim.copy(alpha = 0.4f),
                    )
                }

                if (uiState.pageCount > 1) {
                    IconButton(
                        onClick = {
                            val prev = (uiState.activePageNumber - 1).coerceAtLeast(1)
                            store.setActivePage(prev)
                            scope.launch { listState.animateScrollToItem(prev - 1) }
                        },
                        enabled = uiState.activePageNumber > 1,
                        modifier = Modifier.testTag("pdfAnnotator.prevPageButton"),
                    ) {
                        Icon(
                            Icons.AutoMirrored.Rounded.NavigateBefore,
                            contentDescription = "Previous page",
                            tint = if (uiState.activePageNumber > 1) PocketColors.Text else PocketColors.TextDim.copy(alpha = 0.4f),
                        )
                    }
                    IconButton(
                        onClick = {
                            val next = (uiState.activePageNumber + 1).coerceAtMost(uiState.pageCount)
                            store.setActivePage(next)
                            scope.launch { listState.animateScrollToItem(next - 1) }
                        },
                        enabled = uiState.activePageNumber < uiState.pageCount,
                        modifier = Modifier.testTag("pdfAnnotator.nextPageButton"),
                    ) {
                        Icon(
                            Icons.AutoMirrored.Rounded.NavigateNext,
                            contentDescription = "Next page",
                            tint = if (uiState.activePageNumber < uiState.pageCount) PocketColors.Text else PocketColors.TextDim.copy(alpha = 0.4f),
                        )
                    }
                }

                // Explicit Save button
                IconButton(
                    onClick = {
                        scope.launch {
                            val ok = store.saveAllDirtyPages(profile)
                            onHaptic(if (ok) NativeHapticStyle.SUCCESS else NativeHapticStyle.WARNING)
                        }
                    },
                    enabled = uiState.dirtyPages.isNotEmpty() && !uiState.isSaving && uiState.sidecarReadOnlyError == null,
                    modifier = Modifier.testTag("pdfAnnotator.saveButton"),
                ) {
                    if (uiState.isSaving) {
                        CircularProgressIndicator(modifier = Modifier.size(18.dp), strokeWidth = 2.dp, color = PocketColors.Accent)
                    } else {
                        Icon(
                            imageVector = if (uiState.dirtyPages.isNotEmpty()) Icons.Rounded.Save else Icons.Rounded.CloudDone,
                            contentDescription = "Save annotations",
                            tint = if (uiState.dirtyPages.isNotEmpty()) PocketColors.Accent else PocketColors.TextDim,
                        )
                    }
                }

                if (onOpenFullWeb != null) {
                    val webTargetPath = (uiState.target as? PdfAnnotationPersistenceTarget.InkNotebook)?.notebookPath
                        ?: (uiState.target as? PdfAnnotationPersistenceTarget.NoteSidecar)?.notePath
                        ?: request.pdfPath
                    IconButton(
                        onClick = {
                            val hash = FastPathRouteBuilder.notesDocumentHash(
                                vaultId = request.vaultId,
                                notePath = webTargetPath,
                                hostId = request.hostId,
                            )
                            closeWithFlush()
                            onOpenFullWeb(hash)
                        },
                        modifier = Modifier.testTag("pdfAnnotator.fullWebButton"),
                    ) {
                        Icon(
                            Icons.AutoMirrored.Rounded.OpenInNew,
                            contentDescription = "Open in Full WebView",
                            tint = PocketColors.Text,
                        )
                    }
                }
            }

            HorizontalDivider(color = PocketColors.Border)

            // ---- Tool, Color, Stylus Policy & Barrel-Button Strip ----
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(PocketColors.Background)
                    .horizontalScroll(rememberScrollState())
                    .padding(horizontal = 10.dp, vertical = 6.dp)
                    .testTag("pdfAnnotator.toolbar"),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                PdfToolChip(
                    label = "Pen",
                    icon = Icons.Rounded.Edit,
                    selected = activeTool == PdfAnnotationTool.PEN && !isHoldingBarrelEraser,
                    tag = "pdfAnnotator.tool.pen",
                    onClick = { activeTool = PdfAnnotationTool.PEN },
                )
                PdfToolChip(
                    label = "Highlighter",
                    icon = Icons.Rounded.BorderColor,
                    selected = activeTool == PdfAnnotationTool.HIGHLIGHTER && !isHoldingBarrelEraser,
                    tag = "pdfAnnotator.tool.highlighter",
                    onClick = { activeTool = PdfAnnotationTool.HIGHLIGHTER },
                )
                PdfToolChip(
                    label = "Eraser",
                    icon = Icons.Rounded.AutoFixHigh,
                    selected = activeTool == PdfAnnotationTool.ERASER || isHoldingBarrelEraser,
                    tag = "pdfAnnotator.tool.eraser",
                    onClick = { activeTool = PdfAnnotationTool.ERASER },
                )
                PdfToolChip(
                    label = "Scroll",
                    icon = Icons.Rounded.PanTool,
                    selected = activeTool == PdfAnnotationTool.SCROLL,
                    tag = "pdfAnnotator.tool.scroll",
                    onClick = { activeTool = PdfAnnotationTool.SCROLL },
                )

                Spacer(Modifier.width(4.dp))

                // Color swatches
                if (activeTool == PdfAnnotationTool.PEN || activeTool == PdfAnnotationTool.HIGHLIGHTER) {
                    val activeRgb = (if (activeTool == PdfAnnotationTool.HIGHLIGHTER) highlighterColorArgb else penColorArgb) and 0x00FFFFFF
                    for ((name, swatchArgb) in PdfInkSwatchColors) {
                        val selected = (swatchArgb and 0x00FFFFFF) == activeRgb
                        Box(
                            modifier = Modifier
                                .size(24.dp)
                                .clip(CircleShape)
                                .background(Color(swatchArgb))
                                .border(
                                    width = if (selected) 2.5.dp else 1.dp,
                                    color = if (selected) PocketColors.Accent else PocketColors.BorderStrong,
                                    shape = CircleShape,
                                )
                                .clickable { selectColor(swatchArgb) }
                                .semantics { contentDescription = "Ink color $name" },
                        )
                    }

                    Spacer(Modifier.width(4.dp))

                    for (preset in NativeInkSizePreset.entries) {
                        val selected = sizePreset == preset
                        Surface(
                            shape = RoundedCornerShape(6.dp),
                            color = if (selected) PocketColors.Accent.copy(alpha = 0.14f) else PocketColors.Elevated,
                            modifier = Modifier
                                .clip(RoundedCornerShape(6.dp))
                                .clickable { sizePreset = preset }
                                .testTag("pdfAnnotator.size.${preset.name.lowercase()}"),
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

                Spacer(Modifier.width(4.dp))

                // Stylus-only vs Any-input toggle
                val isStylusOnly = drawingPolicy == NativeInkDrawingPolicy.PENCIL_ONLY
                Surface(
                    shape = CircleShape,
                    color = if (isStylusOnly) PocketColors.Accent.copy(alpha = 0.14f) else PocketColors.Elevated,
                    border = BorderStroke(
                        1.dp,
                        if (isStylusOnly) PocketColors.Accent.copy(alpha = 0.45f) else PocketColors.Border,
                    ),
                    modifier = Modifier
                        .clip(CircleShape)
                        .clickable {
                            drawingPolicy = if (isStylusOnly) {
                                NativeInkDrawingPolicy.ANY_INPUT
                            } else {
                                NativeInkDrawingPolicy.PENCIL_ONLY
                            }
                        }
                        .testTag("pdfAnnotator.stylusPolicyToggle"),
                ) {
                    Row(
                        modifier = Modifier.padding(horizontal = 9.dp, vertical = 5.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        Icon(
                            Icons.Rounded.Draw,
                            contentDescription = null,
                            tint = if (isStylusOnly) PocketColors.Accent else PocketColors.Text,
                            modifier = Modifier.size(14.dp),
                        )
                        Text(
                            text = if (isStylusOnly) "Stylus only" else "Touch + Stylus",
                            style = MaterialTheme.typography.labelSmall,
                            fontWeight = FontWeight.Medium,
                            color = if (isStylusOnly) PocketColors.Accent else PocketColors.Text,
                        )
                    }
                }

                // Barrel button gesture mode cycle chip
                Surface(
                    shape = CircleShape,
                    color = PocketColors.Elevated,
                    border = BorderStroke(1.dp, PocketColors.Border),
                    modifier = Modifier
                        .clip(CircleShape)
                        .clickable {
                            barrelMode = barrelMode.next()
                            onHaptic(NativeHapticStyle.SELECTION)
                        }
                        .testTag("pdfAnnotator.barrelModeChip"),
                ) {
                    Row(
                        modifier = Modifier.padding(horizontal = 9.dp, vertical = 5.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        Icon(
                            Icons.Rounded.Tune,
                            contentDescription = "Cycle stylus barrel button mode",
                            tint = PocketColors.TextDim,
                            modifier = Modifier.size(14.dp),
                        )
                        Text(
                            text = barrelMode.label,
                            style = MaterialTheme.typography.labelSmall,
                            color = PocketColors.Text,
                        )
                    }
                }

                // Zoom controls
                IconButton(
                    onClick = { zoomScale = (zoomScale - 0.25f).coerceIn(0.75f, 2.5f) },
                    enabled = zoomScale > 0.76f,
                    modifier = Modifier.size(30.dp).testTag("pdfAnnotator.zoomOut"),
                ) {
                    Icon(Icons.Rounded.ZoomOut, contentDescription = "Zoom out", tint = PocketColors.Text, modifier = Modifier.size(18.dp))
                }
                Text(
                    text = "${(zoomScale * 100).roundToInt()}%",
                    style = MaterialTheme.typography.labelSmall,
                    color = PocketColors.TextDim,
                    modifier = Modifier.testTag("pdfAnnotator.zoomLabel"),
                )
                IconButton(
                    onClick = { zoomScale = (zoomScale + 0.25f).coerceIn(0.75f, 2.5f) },
                    enabled = zoomScale < 2.49f,
                    modifier = Modifier.size(30.dp).testTag("pdfAnnotator.zoomIn"),
                ) {
                    Icon(Icons.Rounded.ZoomIn, contentDescription = "Zoom in", tint = PocketColors.Text, modifier = Modifier.size(18.dp))
                }

                // Clear active page strokes
                val activePageHasStrokes = uiState.pages[uiState.activePageNumber]?.strokes?.isNotEmpty() == true
                IconButton(
                    onClick = {
                        if (store.clearPage(uiState.activePageNumber)) {
                            onHaptic(NativeHapticStyle.WARNING)
                        }
                    },
                    enabled = activePageHasStrokes && uiState.sidecarReadOnlyError == null,
                    modifier = Modifier.size(30.dp).testTag("pdfAnnotator.clearPageButton"),
                ) {
                    Icon(
                        Icons.Rounded.DeleteOutline,
                        contentDescription = "Clear page annotations",
                        tint = if (activePageHasStrokes) PocketColors.Danger else PocketColors.TextDim.copy(alpha = 0.4f),
                        modifier = Modifier.size(18.dp),
                    )
                }
            }

            HorizontalDivider(color = PocketColors.Border)

            // ---- Read-only sidecar banner ----
            val roErr = uiState.sidecarReadOnlyError
            if (roErr != null) {
                Surface(
                    color = Color(0xFFFFF4E5),
                    modifier = Modifier
                        .fillMaxWidth()
                        .testTag("pdfAnnotator.readOnlyBanner"),
                ) {
                    Row(
                        modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Icon(Icons.Rounded.WarningAmber, contentDescription = null, tint = Color(0xFFB45309), modifier = Modifier.size(18.dp))
                        Text(
                            text = roErr,
                            style = MaterialTheme.typography.bodySmall,
                            color = Color(0xFF78350F),
                            modifier = Modifier.weight(1f),
                        )
                    }
                }
                HorizontalDivider(color = PocketColors.Border)
            }

            // ---- 409 Version Conflict Resolution Banner ----
            val conflict = uiState.conflict
            if (conflict != null) {
                Surface(
                    color = Color(0xFFFEF2F2),
                    modifier = Modifier
                        .fillMaxWidth()
                        .testTag("pdfAnnotator.conflictBanner"),
                ) {
                    Column(
                        modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
                        verticalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Icon(Icons.Rounded.WarningAmber, contentDescription = null, tint = PocketColors.Danger, modifier = Modifier.size(18.dp))
                            Text(
                                text = "Page ${conflict.pageNumber} changed on the server (${conflict.message})",
                                style = MaterialTheme.typography.bodySmall,
                                fontWeight = FontWeight.Medium,
                                color = Color(0xFF991B1B),
                            )
                        }
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            Button(
                                onClick = {
                                    scope.launch {
                                        val res = store.resolveConflictMergeAndSave(profile, conflict.pageNumber)
                                        onHaptic(if (res is PdfAnnotationSaveOutcome.Saved) NativeHapticStyle.SUCCESS else NativeHapticStyle.ERROR)
                                    }
                                },
                                contentPadding = PaddingValues(horizontal = 10.dp, vertical = 4.dp),
                                colors = ButtonDefaults.buttonColors(containerColor = PocketColors.Accent),
                                modifier = Modifier.height(32.dp).testTag("pdfAnnotator.conflictMergeButton"),
                            ) {
                                Text("Merge & Save", style = MaterialTheme.typography.labelSmall)
                            }
                            OutlinedButton(
                                onClick = {
                                    scope.launch {
                                        store.resolveConflictReloadServer(profile, conflict.pageNumber)
                                        onHaptic(NativeHapticStyle.LIGHT)
                                    }
                                },
                                contentPadding = PaddingValues(horizontal = 10.dp, vertical = 4.dp),
                                modifier = Modifier.height(32.dp).testTag("pdfAnnotator.conflictReloadButton"),
                            ) {
                                Text("Reload Server", style = MaterialTheme.typography.labelSmall)
                            }
                            TextButton(
                                onClick = { pendingOverwriteConflictPage = conflict.pageNumber },
                                contentPadding = PaddingValues(horizontal = 8.dp, vertical = 4.dp),
                                modifier = Modifier.height(32.dp).testTag("pdfAnnotator.conflictOverwriteButton"),
                            ) {
                                Text("Keep Mine…", style = MaterialTheme.typography.labelSmall, color = PocketColors.Danger)
                            }
                        }
                    }
                }
                HorizontalDivider(color = PocketColors.Border)
            }

            // ---- Transient error banner ----
            val errMsg = uiState.errorMessage
            if (errMsg != null && docLoadState is PdfDocLoadState.Ready) {
                Surface(
                    color = Color(0xFFFEF2F2),
                    modifier = Modifier.fillMaxWidth().testTag("pdfAnnotator.errorBanner"),
                ) {
                    Row(
                        modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Icon(Icons.Rounded.ErrorOutline, contentDescription = null, tint = PocketColors.Danger, modifier = Modifier.size(16.dp))
                        Text(errMsg, style = MaterialTheme.typography.bodySmall, color = PocketColors.Danger)
                    }
                }
            }

            // ---- Main Multi-Page PDF + Jetpack Ink Viewport ----
            BoxWithConstraints(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth()
                    .background(Color(0xFFE9EDF2)),
            ) {
                val viewportWidthDp = maxWidth
                val viewportWidthPx = with(density) { maxWidth.toPx() }
                val viewportHeightPx = with(density) { maxHeight.toPx() }

                when (val state = docLoadState) {
                    PdfDocLoadState.Loading -> {
                        Column(
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.spacedBy(10.dp),
                            modifier = Modifier
                                .align(Alignment.Center)
                                .testTag("pdfAnnotator.loading"),
                        ) {
                            CircularProgressIndicator(color = PocketColors.Accent)
                            Text(
                                text = "Opening PDF in memory…",
                                style = MaterialTheme.typography.bodyMedium,
                                color = PocketColors.TextDim,
                            )
                        }
                    }

                    is PdfDocLoadState.Error -> {
                        Column(
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.spacedBy(10.dp),
                            modifier = Modifier
                                .align(Alignment.Center)
                                .padding(24.dp)
                                .testTag("pdfAnnotator.loadError"),
                        ) {
                            Icon(Icons.Rounded.ErrorOutline, contentDescription = null, tint = PocketColors.Danger, modifier = Modifier.size(36.dp))
                            Text(state.message, style = MaterialTheme.typography.bodyMedium, color = PocketColors.Text)
                            Button(
                                onClick = {
                                    finishOnce(PdfAnnotatorResultPayload.cancelled(request.requestId, state.cancelReason))
                                },
                                colors = ButtonDefaults.buttonColors(containerColor = PocketColors.Accent),
                            ) {
                                Text("Close")
                            }
                        }
                    }

                    is PdfDocLoadState.Ready -> {
                        val doc = state.document
                        val horizontalPadding = 16.dp
                        val fitWidthDp = (viewportWidthDp - horizontalPadding * 2).coerceAtLeast(240.dp)
                        val comfortableBaseWidthDp = if (viewportWidthDp > maxHeight * 1.15f) {
                            minOf(fitWidthDp, 780.dp)
                        } else {
                            fitWidthDp
                        }
                        val basePageWidthDp = comfortableBaseWidthDp * zoomScale
                        val targetRenderWidthPx = with(density) {
                            (basePageWidthDp.toPx() * 1.25f).roundToInt().coerceIn(480, 2048)
                        }

                        LazyColumn(
                            state = listState,
                            contentPadding = PaddingValues(vertical = 16.dp, horizontal = horizontalPadding),
                            verticalArrangement = Arrangement.spacedBy(16.dp),
                            horizontalAlignment = Alignment.CenterHorizontally,
                            modifier = Modifier
                                .fillMaxSize()
                                .testTag("pdfAnnotator.pageList"),
                        ) {
                            itemsIndexed(
                                items = doc.pageMetrics,
                                key = { _, pm -> pm.pageNumber },
                            ) { index, pm ->
                                val pageNumber = pm.pageNumber
                                val pageData = uiState.pages[pageNumber]
                                val isActivePage = pageNumber == uiState.activePageNumber
                                val aspect = (pm.widthPt / max(1.0, pm.heightPt)).toFloat().coerceIn(0.3f, 3.0f)

                                PdfAnnotatedPageCard(
                                    document = doc,
                                    pageIndex = index,
                                    pageMetrics = pm,
                                    pageData = pageData,
                                    isActivePage = isActivePage,
                                    targetWidthDp = basePageWidthDp,
                                    targetRenderWidthPx = targetRenderWidthPx,
                                    aspectRatio = aspect,
                                    activeTool = activeTool,
                                    penColorArgb = penColorArgb,
                                    highlighterColorArgb = highlighterColorArgb,
                                    sizePreset = sizePreset,
                                    drawingPolicy = drawingPolicy,
                                    barrelMode = barrelMode,
                                    isLocked = isLocked,
                                    isReadOnly = uiState.sidecarReadOnlyError != null || pageData?.isReadOnly == true,
                                    callbacks = overlayCallbacks,
                                    onActivatePage = { store.setActivePage(pageNumber) },
                                )
                            }
                        }

                        // Floating Stylus Quick Palette (toggled via barrel-button hover click)
                        if (quickPalette.isOpen) {
                            StylusQuickPaletteOverlay(
                                palette = quickPalette,
                                viewportWidthPx = viewportWidthPx,
                                viewportHeightPx = viewportHeightPx,
                                activeTool = activeTool,
                                activeColorArgb = if (activeTool == PdfAnnotationTool.HIGHLIGHTER) highlighterColorArgb else penColorArgb,
                                isStylusOnly = drawingPolicy == NativeInkDrawingPolicy.PENCIL_ONLY,
                                canUndo = uiState.canUndoActivePage,
                                onSelectTool = { tool ->
                                    activeTool = tool
                                    quickPalette = StylusQuickPaletteState.CLOSED
                                },
                                onSelectColor = { argb ->
                                    selectColor(argb)
                                    quickPalette = StylusQuickPaletteState.CLOSED
                                },
                                onUndo = {
                                    store.undo()
                                    quickPalette = StylusQuickPaletteState.CLOSED
                                },
                                onToggleStylusOnly = {
                                    drawingPolicy = if (drawingPolicy == NativeInkDrawingPolicy.PENCIL_ONLY) {
                                        NativeInkDrawingPolicy.ANY_INPUT
                                    } else {
                                        NativeInkDrawingPolicy.PENCIL_ONLY
                                    }
                                    quickPalette = StylusQuickPaletteState.CLOSED
                                },
                                onDismiss = { quickPalette = StylusQuickPaletteState.CLOSED },
                            )
                        }
                    }
                }
            }
        }
    }

    // Explicit overwrite confirmation dialog for 409 version_conflict
    val overwritePage = pendingOverwriteConflictPage
    if (overwritePage != null) {
        AlertDialog(
            onDismissRequest = { pendingOverwriteConflictPage = null },
            title = { Text("Overwrite server annotations?") },
            text = {
                Text(
                    "Page $overwritePage has newer annotations on the server. Overwriting replaces remote strokes on this page with your local strokes (existing stickers and text boxes are preserved).",
                )
            },
            confirmButton = {
                TextButton(
                    onClick = {
                        pendingOverwriteConflictPage = null
                        scope.launch {
                            store.resolveConflictKeepMine(profile, overwritePage, explicitConfirmation = true)
                        }
                    },
                    modifier = Modifier.testTag("pdfAnnotator.confirmOverwriteButton"),
                ) {
                    Text("Overwrite", color = PocketColors.Danger, fontWeight = FontWeight.SemiBold)
                }
            },
            dismissButton = {
                TextButton(onClick = { pendingOverwriteConflictPage = null }) {
                    Text("Cancel")
                }
            },
        )
    }
}

@Composable
private fun PdfAnnotatedPageCard(
    document: InMemoryPdfDocument,
    pageIndex: Int,
    pageMetrics: PdfPageMetrics,
    pageData: PdfPageAnnotationData?,
    isActivePage: Boolean,
    targetWidthDp: androidx.compose.ui.unit.Dp,
    targetRenderWidthPx: Int,
    aspectRatio: Float,
    activeTool: PdfAnnotationTool,
    penColorArgb: Int,
    highlighterColorArgb: Int,
    sizePreset: NativeInkSizePreset,
    drawingPolicy: NativeInkDrawingPolicy,
    barrelMode: StylusBarrelButtonMode,
    isLocked: Boolean,
    isReadOnly: Boolean,
    callbacks: PdfInkPageOverlayCallbacks,
    onActivatePage: () -> Unit,
) {
    var pageBitmap by remember(document, pageIndex, targetRenderWidthPx) { mutableStateOf<Bitmap?>(null) }

    LaunchedEffect(document, pageIndex, targetRenderWidthPx) {
        pageBitmap = document.renderPage(pageIndex, targetRenderWidthPx)
    }

    val strokes = pageData?.strokes.orEmpty()

    Column(
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(4.dp),
        modifier = Modifier.testTag("pdfAnnotator.page.${pageMetrics.pageNumber}"),
    ) {
        Surface(
            shape = RoundedCornerShape(4.dp),
            color = Color.White,
            shadowElevation = if (isActivePage) 4.dp else 2.dp,
            border = BorderStroke(
                width = if (isActivePage) 1.5.dp else 0.75.dp,
                color = if (isActivePage) PocketColors.Accent.copy(alpha = 0.55f) else PocketColors.Border,
            ),
            modifier = Modifier
                .width(targetWidthDp)
                .aspectRatio(aspectRatio)
                .pointerInput(pageMetrics.pageNumber, isActivePage) {
                    if (!isActivePage) {
                        awaitPointerEventScope {
                            while (true) {
                                val event = awaitPointerEvent()
                                if (event.type == PointerEventType.Enter ||
                                    event.type == PointerEventType.Move ||
                                    event.type == PointerEventType.Press
                                ) {
                                    onActivatePage()
                                }
                            }
                        }
                    }
                },
        ) {
            Box(modifier = Modifier.fillMaxSize()) {
                val bmp = pageBitmap
                if (bmp != null && !bmp.isRecycled) {
                    Image(
                        bitmap = bmp.asImageBitmap(),
                        contentDescription = "PDF page ${pageMetrics.pageNumber}",
                        contentScale = ContentScale.FillBounds,
                        modifier = Modifier.fillMaxSize(),
                    )
                } else {
                    Box(
                        modifier = Modifier.fillMaxSize().background(Color.White),
                        contentAlignment = Alignment.Center,
                    ) {
                        CircularProgressIndicator(
                            modifier = Modifier.size(22.dp),
                            strokeWidth = 2.dp,
                            color = PocketColors.Accent,
                        )
                    }
                }

                if (isActivePage && !isLocked) {
                    // Single front-buffered Jetpack Ink overlay on the active page (zero SurfaceView scroll jank)
                    AndroidView(
                        factory = { ctx ->
                            PdfInkPageOverlayView(ctx, callbacks).apply {
                                bindState(
                                    metrics = pageMetrics,
                                    strokes = strokes,
                                    activeTool = activeTool,
                                    penColorArgb = penColorArgb,
                                    highlighterColorArgb = highlighterColorArgb,
                                    sizePreset = sizePreset,
                                    drawingPolicy = drawingPolicy,
                                    barrelButtonMode = barrelMode,
                                    isLocked = isLocked,
                                    readOnly = isReadOnly,
                                )
                            }
                        },
                        update = { view ->
                            view.bindState(
                                metrics = pageMetrics,
                                strokes = strokes,
                                activeTool = activeTool,
                                penColorArgb = penColorArgb,
                                highlighterColorArgb = highlighterColorArgb,
                                sizePreset = sizePreset,
                                drawingPolicy = drawingPolicy,
                                barrelButtonMode = barrelMode,
                                isLocked = isLocked,
                                readOnly = isReadOnly,
                            )
                        },
                        modifier = Modifier
                            .fillMaxSize()
                            .testTag("pdfAnnotator.inkOverlay.${pageMetrics.pageNumber}"),
                    )
                } else if (strokes.isNotEmpty()) {
                    // Lightweight dry-ink vector rendering on non-active pages so all strokes stay visible while scrolling
                    DryVectorInkPreviewCanvas(
                        strokes = strokes,
                        pageMetrics = pageMetrics,
                        modifier = Modifier
                            .fillMaxSize()
                            .testTag("pdfAnnotator.dryPreview.${pageMetrics.pageNumber}"),
                    )
                }
            }
        }

        Text(
            text = buildString {
                append("Page ${pageMetrics.pageNumber}")
                if (strokes.isNotEmpty()) {
                    append(" · ${strokes.size} ${if (strokes.size == 1) "stroke" else "strokes"}")
                }
            },
            style = MaterialTheme.typography.labelSmall,
            color = if (isActivePage) PocketColors.Accent else PocketColors.TextDim,
        )
    }
}

/** Lightweight Compose Canvas rendering finalized [PdfVectorStroke]s on scrolled non-active PDF pages. */
@Composable
private fun DryVectorInkPreviewCanvas(
    strokes: List<PdfVectorStroke>,
    pageMetrics: PdfPageMetrics,
    modifier: Modifier = Modifier,
) {
    Canvas(modifier = modifier) {
        if (size.width <= 0f || size.height <= 0f) return@Canvas
        val viewport = PdfViewportGeometry(viewportWidthPx = size.width, viewportHeightPx = size.height)
        for (stroke in strokes) {
            if (stroke.points.isEmpty()) continue
            val parsedColor = try {
                Color(AndroidColor.parseColor(stroke.colorHex)).copy(
                    alpha = stroke.opacity.coerceIn(0.05, 1.0).toFloat(),
                )
            } catch (_: Exception) {
                Color.Black
            }
            val widthPx = PdfPageCoordinateTransform.widthPdfPtToPx(stroke.widthPt, viewport, pageMetrics)
            if (stroke.points.size == 1) {
                val p0 = PdfPageCoordinateTransform.normalizedToViewPx(
                    stroke.points[0].normX,
                    stroke.points[0].normY,
                    viewport,
                    pageMetrics.rotationDegrees,
                ) ?: continue
                drawCircle(
                    color = parsedColor,
                    radius = max(1.5f, widthPx / 2f),
                    center = Offset(p0.xPx, p0.yPx),
                )
                continue
            }
            val path = Path()
            var started = false
            for (pt in stroke.points) {
                val vp = PdfPageCoordinateTransform.normalizedToViewPx(
                    pt.normX,
                    pt.normY,
                    viewport,
                    pageMetrics.rotationDegrees,
                ) ?: continue
                if (!started) {
                    path.moveTo(vp.xPx, vp.yPx)
                    started = true
                } else {
                    path.lineTo(vp.xPx, vp.yPx)
                }
            }
            if (started) {
                drawPath(
                    path = path,
                    color = parsedColor,
                    style = ComposeStroke(
                        width = widthPx,
                        cap = StrokeCap.Round,
                        join = StrokeJoin.Round,
                    ),
                )
            }
        }
    }
}

/** Floating quick-action palette toggled by S Pen / USI barrel button (`BUTTON_STYLUS_PRIMARY`). */
@Composable
private fun StylusQuickPaletteOverlay(
    palette: StylusQuickPaletteState,
    viewportWidthPx: Float,
    viewportHeightPx: Float,
    activeTool: PdfAnnotationTool,
    activeColorArgb: Int,
    isStylusOnly: Boolean,
    canUndo: Boolean,
    onSelectTool: (PdfAnnotationTool) -> Unit,
    onSelectColor: (Int) -> Unit,
    onUndo: () -> Unit,
    onToggleStylusOnly: () -> Unit,
    onDismiss: () -> Unit,
) {
    val density = LocalDensity.current
    val paletteWidthPx = with(density) { 260.dp.toPx() }
    val paletteHeightPx = with(density) { 128.dp.toPx() }
    val xPx = (palette.anchorXPx - paletteWidthPx / 2f)
        .coerceIn(12f, max(12f, viewportWidthPx - paletteWidthPx - 12f))
    val yPx = (palette.anchorYPx - paletteHeightPx - 16f)
        .let { if (it < 12f) palette.anchorYPx + 16f else it }
        .coerceIn(12f, max(12f, viewportHeightPx - paletteHeightPx - 12f))

    Surface(
        shape = RoundedCornerShape(14.dp),
        color = PocketColors.Background,
        border = BorderStroke(1.dp, PocketColors.BorderStrong),
        shadowElevation = 8.dp,
        modifier = Modifier
            .offset { IntOffset(xPx.roundToInt(), yPx.roundToInt()) }
            .widthIn(max = 276.dp)
            .shadow(6.dp, RoundedCornerShape(14.dp))
            .testTag("pdfAnnotator.stylusQuickPalette"),
    ) {
        Column(
            modifier = Modifier.padding(10.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Text(
                    text = "Stylus Palette",
                    style = MaterialTheme.typography.labelMedium,
                    fontWeight = FontWeight.SemiBold,
                    color = PocketColors.Text,
                    modifier = Modifier.weight(1f),
                )
                IconButton(
                    onClick = onDismiss,
                    modifier = Modifier.size(24.dp),
                ) {
                    Icon(Icons.Rounded.Close, contentDescription = "Close stylus palette", tint = PocketColors.TextDim, modifier = Modifier.size(16.dp))
                }
            }
            Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                PdfToolChip("Pen", Icons.Rounded.Edit, activeTool == PdfAnnotationTool.PEN, "pdfAnnotator.palette.pen") {
                    onSelectTool(PdfAnnotationTool.PEN)
                }
                PdfToolChip("Hi", Icons.Rounded.BorderColor, activeTool == PdfAnnotationTool.HIGHLIGHTER, "pdfAnnotator.palette.highlighter") {
                    onSelectTool(PdfAnnotationTool.HIGHLIGHTER)
                }
                PdfToolChip("Erase", Icons.Rounded.AutoFixHigh, activeTool == PdfAnnotationTool.ERASER, "pdfAnnotator.palette.eraser") {
                    onSelectTool(PdfAnnotationTool.ERASER)
                }
            }
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                val activeRgb = activeColorArgb and 0x00FFFFFF
                for ((name, swatchArgb) in PdfInkSwatchColors) {
                    val selected = (swatchArgb and 0x00FFFFFF) == activeRgb
                    Box(
                        modifier = Modifier
                            .size(22.dp)
                            .clip(CircleShape)
                            .background(Color(swatchArgb))
                            .border(
                                width = if (selected) 2.dp else 1.dp,
                                color = if (selected) PocketColors.Accent else PocketColors.BorderStrong,
                                shape = CircleShape,
                            )
                            .clickable { onSelectColor(swatchArgb) }
                            .semantics { contentDescription = "Quick color $name" },
                    )
                }
                Spacer(Modifier.weight(1f))
                if (canUndo) {
                    IconButton(onClick = onUndo, modifier = Modifier.size(26.dp)) {
                        Icon(Icons.AutoMirrored.Rounded.Undo, contentDescription = "Undo", tint = PocketColors.Text, modifier = Modifier.size(16.dp))
                    }
                }
                IconButton(onClick = onToggleStylusOnly, modifier = Modifier.size(26.dp)) {
                    Icon(
                        Icons.Rounded.Draw,
                        contentDescription = if (isStylusOnly) "Switch to Touch + Stylus" else "Switch to Stylus only",
                        tint = if (isStylusOnly) PocketColors.Accent else PocketColors.TextDim,
                        modifier = Modifier.size(16.dp),
                    )
                }
            }
        }
    }
}

@Composable
private fun PdfToolChip(
    label: String,
    icon: ImageVector,
    selected: Boolean,
    tag: String,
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
            .clickable(onClick = onClick)
            .testTag(tag),
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 9.dp, vertical = 5.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            Icon(
                imageVector = icon,
                contentDescription = null,
                tint = if (selected) PocketColors.Accent else PocketColors.Text,
                modifier = Modifier.size(14.dp),
            )
            Text(
                text = label,
                style = MaterialTheme.typography.labelSmall,
                fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
                color = if (selected) PocketColors.Accent else PocketColors.Text,
            )
        }
    }
}
