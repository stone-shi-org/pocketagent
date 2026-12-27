package com.shifamily.pocketagent.drop

import android.app.Activity
import android.content.ClipData
import android.content.ClipDescription
import android.content.ContentResolver
import android.content.Context
import android.net.Uri
import android.provider.OpenableColumns
import android.view.DragEvent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.EnterTransition
import androidx.compose.animation.ExitTransition
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.draganddrop.dragAndDropTarget
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.FileDownload
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draganddrop.DragAndDropEvent
import androidx.compose.ui.draganddrop.DragAndDropTarget
import androidx.compose.ui.draganddrop.toAndroidDragEvent
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import com.shifamily.pocketagent.core.DropPayloadItemKind
import com.shifamily.pocketagent.core.DropPayloadLimits
import com.shifamily.pocketagent.core.DropPayloadValidator
import com.shifamily.pocketagent.core.RawDropCandidate
import com.shifamily.pocketagent.core.ValidatedDropBatch
import com.shifamily.pocketagent.ui.theme.PocketColors
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.ByteArrayOutputStream

@Stable
class NativeDropOverlayState {
    var isHovering: Boolean by mutableStateOf(false)
        internal set
    var hoveringItemCount: Int by mutableIntStateOf(1)
        internal set

    fun clear() {
        isHovering = false
        hoveringItemCount = 1
    }
}

/**
 * Attaches Jetpack Compose [Modifier.dragAndDropTarget] to accept raster images (excluding SVG),
 * PDFs, plain text, and HTTP(S) URLs dragged in Split-Screen from Chrome, Files, Photos, or Gmail
 * (`PA-379`).
 *
 * Strictly denies drops and hides the translucent overlay whenever [isEligibleProvider] is `false`
 * (App Lock active, off-origin, `/code/`, load error, or native modal open). Reads dropped
 * `content://` payloads strictly in memory within the 5-item / 20 MiB cap, immediately releasing
 * `DragAndDropPermissions`.
 */
@OptIn(ExperimentalFoundationApi::class)
@Composable
fun Modifier.pocketAgentDropTarget(
    activity: Activity,
    coroutineScope: CoroutineScope,
    overlayState: NativeDropOverlayState,
    isEligibleProvider: () -> Boolean,
    onDropValidated: (ValidatedDropBatch) -> Unit,
): Modifier {
    val activeDropJob = remember { mutableStateOf<Job?>(null) }

    val target = remember(activity, coroutineScope, overlayState) {
        object : DragAndDropTarget {
            override fun onStarted(event: DragAndDropEvent) {
                if (!isEligibleProvider()) {
                    overlayState.clear()
                }
            }

            override fun onEntered(event: DragAndDropEvent) {
                if (!isEligibleProvider()) {
                    overlayState.clear()
                    return
                }
                val desc = event.toAndroidDragEvent().clipDescription
                val mimes = clipMimeTypes(desc)
                if (!DropPayloadValidator.supportsAnyClipMimeType(mimes)) {
                    overlayState.clear()
                    return
                }
                overlayState.hoveringItemCount = 1
                overlayState.isHovering = true
            }

            override fun onExited(event: DragAndDropEvent) {
                overlayState.clear()
            }

            override fun onEnded(event: DragAndDropEvent) {
                overlayState.clear()
            }

            override fun onDrop(event: DragAndDropEvent): Boolean {
                overlayState.clear()
                if (!isEligibleProvider()) return false

                val androidEvent = event.toAndroidDragEvent()
                val clipData = androidEvent.clipData ?: return false
                if (clipData.itemCount <= 0) return false

                // Request temporary cross-app content:// read permissions synchronously on Main
                // before switching to Dispatchers.IO, and release them in `finally`.
                val permissions = try {
                    activity.requestDragAndDropPermissions(androidEvent)
                } catch (_: Exception) {
                    null
                }

                activeDropJob.value?.cancel()
                activeDropJob.value = coroutineScope.launch {
                    val batch = try {
                        withContext(Dispatchers.IO) {
                            NativeDropExtractor.extractAndValidate(
                                context = activity.applicationContext,
                                clipData = clipData,
                                clipDescription = androidEvent.clipDescription,
                            )
                        }
                    } finally {
                        try {
                            permissions?.release()
                        } catch (_: Exception) {
                        }
                    }
                    if (isEligibleProvider()) {
                        onDropValidated(batch)
                    }
                }
                return true
            }
        }
    }

    return this.dragAndDropTarget(
        shouldStartDragAndDrop = { event ->
            if (!isEligibleProvider()) return@dragAndDropTarget false
            val mimes = clipMimeTypes(event.toAndroidDragEvent().clipDescription)
            DropPayloadValidator.supportsAnyClipMimeType(mimes)
        },
        target = target,
    )
}

/** Translucent native drop-zone highlight overlay shown while dragging over PocketAgent. */
@Composable
fun DropZoneOverlay(
    visible: Boolean,
    itemCount: Int,
    reducedMotion: Boolean,
    modifier: Modifier = Modifier,
) {
    AnimatedVisibility(
        visible = visible,
        enter = if (reducedMotion) EnterTransition.None else fadeIn(),
        exit = if (reducedMotion) ExitTransition.None else fadeOut(),
        modifier = modifier,
    ) {
        Box(
            modifier = Modifier
                .fillMaxSize()
                .background(Color.White.copy(alpha = 0.80f))
                .testTag("drop.overlay"),
            contentAlignment = Alignment.Center,
        ) {
            Canvas(modifier = Modifier.fillMaxSize().padding(16.dp)) {
                drawRoundRect(
                    color = PocketColors.Accent.copy(alpha = 0.80f),
                    topLeft = Offset.Zero,
                    size = Size(size.width, size.height),
                    cornerRadius = CornerRadius(20.dp.toPx(), 20.dp.toPx()),
                    style = Stroke(
                        width = 2.5.dp.toPx(),
                        pathEffect = PathEffect.dashPathEffect(floatArrayOf(20f, 14f), 0f),
                    ),
                )
            }

            Surface(
                shape = RoundedCornerShape(22.dp),
                color = PocketColors.Accent,
                contentColor = PocketColors.OnAccent,
                shadowElevation = 10.dp,
            ) {
                Row(
                    modifier = Modifier.padding(horizontal = 20.dp, vertical = 12.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Icon(
                        imageVector = Icons.Rounded.FileDownload,
                        contentDescription = null,
                        tint = PocketColors.OnAccent,
                        modifier = Modifier.size(20.dp),
                    )
                    Text(
                        text = if (itemCount > 1) {
                            "Drop $itemCount items to attach or clip"
                        } else {
                            "Drop to attach or clip"
                        },
                        style = MaterialTheme.typography.titleSmall,
                        fontWeight = FontWeight.SemiBold,
                        color = PocketColors.OnAccent,
                    )
                }
            }
        }
    }
}

/**
 * Pure Android `ClipData` extractor reading dropped images, PDFs, plain text, and HTTP(S) URLs
 * strictly in memory within [DropPayloadLimits] and validating via [DropPayloadValidator].
 */
object NativeDropExtractor {
    fun extractAndValidate(
        context: Context,
        clipData: ClipData,
        clipDescription: ClipDescription?,
    ): ValidatedDropBatch {
        val resolver = context.contentResolver
        val advertisedMimes = clipMimeTypes(clipDescription)
        val candidates = ArrayList<RawDropCandidate>()
        // Inspect at most `MAX_ITEMS + 1` clip items so DropPayloadValidator emits a bounded cap
        // warning without loading huge multi-selection drags into RAM.
        val count = minOf(clipData.itemCount, DropPayloadLimits.MAX_ITEMS + 1)

        for (i in 0 until count) {
            val item = clipData.getItemAt(i) ?: continue
            val candidate = extractItem(resolver, item, advertisedMimes)
            if (candidate != null) {
                candidates.add(candidate)
            }
        }
        return DropPayloadValidator.validate(candidates)
    }

    private fun extractItem(
        resolver: ContentResolver,
        item: ClipData.Item,
        advertisedMimes: List<String>,
    ): RawDropCandidate? {
        val uri = item.uri
        if (uri != null) {
            val scheme = uri.scheme?.lowercase().orEmpty()
            return when (scheme) {
                "http", "https" -> RawDropCandidate(
                    kind = DropPayloadItemKind.URL,
                    mimeType = DropPayloadValidator.ALLOWED_URL_MIME_TYPE,
                    urlString = uri.toString(),
                )

                "content" -> extractContentUri(resolver, uri, advertisedMimes)

                // Explicitly refuse `file://` and non-HTTP(S) schemes.
                else -> RawDropCandidate(
                    kind = DropPayloadItemKind.URL,
                    mimeType = DropPayloadValidator.ALLOWED_URL_MIME_TYPE,
                    urlString = uri.toString(),
                )
            }
        }

        val rawText = item.text?.toString()
        if (!rawText.isNullOrBlank()) {
            val bytes = rawText.toByteArray(Charsets.UTF_8)
            val decoded = DropPayloadValidator.decodeAndTruncateUtf8Text(bytes) ?: return null
            return RawDropCandidate(
                kind = DropPayloadItemKind.TEXT,
                mimeType = DropPayloadValidator.ALLOWED_TEXT_MIME_TYPE,
                text = decoded.text,
                textWasTruncated = decoded.wasTruncated,
            )
        }

        return null
    }

    private fun extractContentUri(
        resolver: ContentResolver,
        uri: Uri,
        advertisedMimes: List<String>,
    ): RawDropCandidate? {
        val resolvedMime = try {
            resolver.getType(uri)
        } catch (_: Exception) {
            null
        }
        val (displayName, reportedSize) = queryOpenableMetadata(resolver, uri)
        val fileExt = displayName?.substringAfterLast('.', "")?.takeIf { it != displayName && it.isNotBlank() }
        val mimeCandidates = buildList {
            if (!resolvedMime.isNullOrBlank()) add(resolvedMime)
            addAll(advertisedMimes)
        }.map { DropPayloadValidator.normalizeBaseMime(it) }.filter { it.isNotEmpty() }.distinct()

        val primaryMime = mimeCandidates.firstOrNull().orEmpty()

        // 1. PDF
        if (primaryMime == DropPayloadValidator.ALLOWED_PDF_MIME_TYPE ||
            fileExt.equals("pdf", ignoreCase = true)
        ) {
            val payload = readBoundedUriBytes(resolver, uri, reportedSize, DropPayloadLimits.MAX_FILE_BYTES)
            return RawDropCandidate(
                kind = DropPayloadItemKind.PDF,
                filename = displayName,
                mimeType = resolvedMime ?: DropPayloadValidator.ALLOWED_PDF_MIME_TYPE,
                fileExtension = fileExt,
                data = payload.bytes,
                reportedByteCount = payload.reportedByteCount,
            )
        }

        // 2. Images (including explicitly disallowed image/svg+xml so validator records rejection)
        if (mimeCandidates.any { it.startsWith("image/") } ||
            DropPayloadValidator.mimeTypeForImageExtension(fileExt) != null ||
            fileExt.equals("svg", ignoreCase = true)
        ) {
            val payload = readBoundedUriBytes(resolver, uri, reportedSize, DropPayloadLimits.MAX_FILE_BYTES)
            return RawDropCandidate(
                kind = DropPayloadItemKind.IMAGE,
                filename = displayName,
                mimeType = resolvedMime ?: mimeCandidates.firstOrNull { it.startsWith("image/") },
                reportedMimeTypes = mimeCandidates,
                fileExtension = fileExt,
                data = payload.bytes,
                reportedByteCount = payload.reportedByteCount,
            )
        }

        // 3. Plain text files dragged from Files/Docs
        if (primaryMime == DropPayloadValidator.ALLOWED_TEXT_MIME_TYPE ||
            fileExt.equals("txt", ignoreCase = true)
        ) {
            val textCapBytes = DropPayloadLimits.MAX_TEXT_CODE_POINTS * 4
            val payload = readBoundedUriBytes(resolver, uri, reportedSize, textCapBytes)
            val bytes = payload.bytes ?: return null
            val decoded = DropPayloadValidator.decodeAndTruncateUtf8Text(
                bytes,
                maxBytes = textCapBytes,
                maxCodePoints = DropPayloadLimits.MAX_TEXT_CODE_POINTS,
            ) ?: return null
            val truncated = decoded.wasTruncated || (payload.reportedByteCount ?: 0L) > textCapBytes.toLong()
            return RawDropCandidate(
                kind = DropPayloadItemKind.TEXT,
                mimeType = DropPayloadValidator.ALLOWED_TEXT_MIME_TYPE,
                text = decoded.text,
                textWasTruncated = truncated,
            )
        }

        // Unsupported file MIME -> pass to validator so a clean per-item rejection/warning is surfaced.
        return RawDropCandidate(
            kind = DropPayloadItemKind.IMAGE,
            filename = displayName,
            mimeType = primaryMime.ifEmpty { "application/octet-stream" },
            reportedMimeTypes = mimeCandidates.ifEmpty { listOf("application/octet-stream") },
            fileExtension = fileExt,
            data = null,
        )
    }

    private data class BoundedReadResult(
        val bytes: ByteArray?,
        val reportedByteCount: Long?,
    )

    private fun readBoundedUriBytes(
        resolver: ContentResolver,
        uri: Uri,
        knownSize: Long?,
        maxBytes: Int,
    ): BoundedReadResult {
        if (knownSize != null && knownSize > maxBytes.toLong()) {
            // Sample only the first 64 header bytes (never allocating > maxBytes in RAM).
            val header = try {
                resolver.openInputStream(uri)?.use { input ->
                    val buf = ByteArray(64)
                    val n = input.read(buf)
                    if (n > 0) buf.copyOf(n) else null
                }
            } catch (_: Exception) {
                null
            }
            return BoundedReadResult(bytes = header, reportedByteCount = knownSize)
        }

        return try {
            resolver.openInputStream(uri)?.use { input ->
                val out = ByteArrayOutputStream()
                val buf = ByteArray(8192)
                var total = 0L
                val readCap = maxBytes + 1
                while (total < readCap) {
                    val toRead = minOf(buf.size.toLong(), readCap - total).toInt()
                    val n = input.read(buf, 0, toRead)
                    if (n <= 0) break
                    out.write(buf, 0, n)
                    total += n
                }
                val bytes = out.toByteArray()
                if (bytes.size > maxBytes) {
                    BoundedReadResult(
                        bytes = bytes.copyOf(minOf(64, bytes.size)),
                        reportedByteCount = bytes.size.toLong(),
                    )
                } else {
                    BoundedReadResult(bytes = bytes, reportedByteCount = bytes.size.toLong())
                }
            } ?: BoundedReadResult(null, null)
        } catch (_: Exception) {
            BoundedReadResult(null, null)
        }
    }

    private fun queryOpenableMetadata(resolver: ContentResolver, uri: Uri): Pair<String?, Long?> {
        return try {
            resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)
                ?.use { cursor ->
                    if (!cursor.moveToFirst()) return@use null to null
                    val nameIdx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                    val sizeIdx = cursor.getColumnIndex(OpenableColumns.SIZE)
                    val name = if (nameIdx >= 0 && !cursor.isNull(nameIdx)) cursor.getString(nameIdx) else null
                    val size = if (sizeIdx >= 0 && !cursor.isNull(sizeIdx)) cursor.getLong(sizeIdx) else null
                    name to size
                } ?: (null to null)
        } catch (_: Exception) {
            null to null
        }
    }
}

private fun clipMimeTypes(desc: ClipDescription?): List<String> {
    if (desc == null) return emptyList()
    return (0 until desc.mimeTypeCount).mapNotNull { desc.getMimeType(it) }
}
