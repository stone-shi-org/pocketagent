package com.shifamily.pocketagent.scanner

import android.app.Activity
import android.content.ContentResolver
import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Rect
import android.graphics.pdf.PdfDocument
import android.net.Uri
import android.util.Base64
import android.widget.Toast
import androidx.activity.result.IntentSenderRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.fragment.app.FragmentActivity
import com.google.android.gms.common.ConnectionResult
import com.google.android.gms.common.GoogleApiAvailability
import com.google.mlkit.vision.documentscanner.GmsDocumentScannerOptions
import com.google.mlkit.vision.documentscanner.GmsDocumentScanning
import com.google.mlkit.vision.documentscanner.GmsDocumentScanningResult
import com.shifamily.pocketagent.core.DocumentScanCancelReason
import com.shifamily.pocketagent.core.DocumentScanJPEGPage
import com.shifamily.pocketagent.core.DocumentScanLimits
import com.shifamily.pocketagent.core.DocumentScanOutputFormat
import com.shifamily.pocketagent.core.DocumentScanRequest
import com.shifamily.pocketagent.core.DocumentScanResultPayload
import com.shifamily.pocketagent.core.DocumentScannerPolicy
import com.shifamily.pocketagent.core.ExpectedExternalActivityKind
import com.shifamily.pocketagent.security.rememberAppLockAwareLauncherForActivityResult
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.ByteArrayOutputStream
import java.io.File
import kotlin.math.max
import kotlin.math.roundToInt

/**
 * Turnkey on-device ML Kit Document Scanner launcher (`GmsDocumentScanning`) with clean
 * Play Services fallback, strictly in-memory PDF/JPEG payload conversion (max 20 pages,
 * 12 MiB raw cap), immediate deletion of temporary scanner cache files, and fail-closed
 * App Lock enforcement.
 */
@Stable
class DocumentScannerLauncher(
    private val activity: FragmentActivity,
    private val scope: CoroutineScope,
    private val isLockedProvider: () -> Boolean,
    private val launchIntentSender: (IntentSenderRequest) -> Boolean,
    private val onResult: (DocumentScanResultPayload) -> Unit,
) {
    private val appContext = activity.applicationContext
    private var activeRequest: DocumentScanRequest? = null
    private var isProcessingResult: Boolean = false

    val isActive: Boolean
        get() = activeRequest != null || isProcessingResult

    /**
     * Starts an ML Kit Document Scanner session for [request], or resolves immediately with
     * a clean cancellation payload when locked, busy, or when Google Play Services is unavailable.
     */
    fun launch(request: DocumentScanRequest) {
        val gateFailure = DocumentScannerPolicy.evaluateLaunchGate(
            isLocked = isLockedProvider(),
            isBusy = isActive,
            isPlayServicesAvailable = isPlayServicesAvailable(appContext),
        )
        if (gateFailure != null) {
            if (gateFailure == DocumentScanCancelReason.UNAVAILABLE && !isLockedProvider()) {
                Toast.makeText(
                    appContext,
                    "Document scanner requires Google Play Services.",
                    Toast.LENGTH_SHORT,
                ).show()
            }
            onResult(DocumentScanResultPayload.cancelled(request.requestId, gateFailure))
            return
        }

        activeRequest = request

        val optionsBuilder = GmsDocumentScannerOptions.Builder()
            .setGalleryImportAllowed(true)
            .setPageLimit(request.maxPages.coerceIn(DocumentScanLimits.MIN_PAGES, DocumentScanLimits.MAX_PAGES))
            .setScannerMode(GmsDocumentScannerOptions.SCANNER_MODE_FULL)

        when (request.outputFormat) {
            DocumentScanOutputFormat.PDF -> {
                // Request both PDF and JPEG so if ML Kit's direct PDF exceeds 12 MiB we can
                // downscale/re-encode pages strictly in memory without failing needlessly.
                optionsBuilder.setResultFormats(
                    GmsDocumentScannerOptions.RESULT_FORMAT_PDF,
                    GmsDocumentScannerOptions.RESULT_FORMAT_JPEG,
                )
            }

            DocumentScanOutputFormat.JPEG -> {
                optionsBuilder.setResultFormats(GmsDocumentScannerOptions.RESULT_FORMAT_JPEG)
            }
        }

        try {
            val client = GmsDocumentScanning.getClient(optionsBuilder.build())
            client.getStartScanIntent(activity)
                .addOnSuccessListener { intentSender ->
                    if (activeRequest?.requestId != request.requestId) {
                        return@addOnSuccessListener
                    }
                    if (isLockedProvider()) {
                        activeRequest = null
                        onResult(
                            DocumentScanResultPayload.cancelled(
                                request.requestId,
                                DocumentScanCancelReason.LOCKED,
                            ),
                        )
                        return@addOnSuccessListener
                    }
                    try {
                        val started = launchIntentSender(IntentSenderRequest.Builder(intentSender).build())
                        if (!started) {
                            activeRequest = null
                            val reason = if (isLockedProvider()) {
                                DocumentScanCancelReason.LOCKED
                            } else {
                                DocumentScanCancelReason.UNAVAILABLE
                            }
                            onResult(DocumentScanResultPayload.cancelled(request.requestId, reason))
                        }
                    } catch (_: Throwable) {
                        activeRequest = null
                        onResult(
                            DocumentScanResultPayload.cancelled(
                                request.requestId,
                                DocumentScanCancelReason.UNAVAILABLE,
                            ),
                        )
                    }
                }
                .addOnFailureListener {
                    if (activeRequest?.requestId != request.requestId) return@addOnFailureListener
                    activeRequest = null
                    if (!isLockedProvider()) {
                        Toast.makeText(
                            appContext,
                            "Document scanner is unavailable on this device.",
                            Toast.LENGTH_SHORT,
                        ).show()
                    }
                    onResult(
                        DocumentScanResultPayload.cancelled(
                            request.requestId,
                            DocumentScanCancelReason.UNAVAILABLE,
                        ),
                    )
                }
        } catch (_: Throwable) {
            activeRequest = null
            if (!isLockedProvider()) {
                Toast.makeText(
                    appContext,
                    "Document scanner is unavailable on this device.",
                    Toast.LENGTH_SHORT,
                ).show()
            }
            onResult(
                DocumentScanResultPayload.cancelled(
                    request.requestId,
                    DocumentScanCancelReason.UNAVAILABLE,
                ),
            )
        }
    }

    /** Called by the ActivityResultCallback once the ML Kit scanner Activity finishes. */
    fun handleActivityResult(resultCode: Int, data: android.content.Intent?) {
        val request = activeRequest ?: return
        activeRequest = null

        val scanResult = try {
            GmsDocumentScanningResult.fromActivityResultIntent(data)
        } catch (_: Throwable) {
            null
        }
        val pdfUri = scanResult?.pdf?.uri
        val pdfPageCount = scanResult?.pdf?.pageCount ?: 0
        val pageUris = scanResult?.pages?.mapNotNull { it.imageUri }.orEmpty()
        val allTempUris = buildList {
            if (pdfUri != null) add(pdfUri)
            addAll(pageUris)
        }

        if (isLockedProvider()) {
            scope.launch(Dispatchers.IO) {
                cleanupScannerTempFiles(appContext, allTempUris)
            }
            onResult(
                DocumentScanResultPayload.cancelled(
                    request.requestId,
                    DocumentScanCancelReason.LOCKED,
                ),
            )
            return
        }

        if (resultCode != Activity.RESULT_OK || scanResult == null) {
            scope.launch(Dispatchers.IO) {
                cleanupScannerTempFiles(appContext, allTempUris)
            }
            val reason = if (resultCode == Activity.RESULT_CANCELED) {
                DocumentScanCancelReason.USER
            } else {
                DocumentScanCancelReason.FAILED
            }
            onResult(DocumentScanResultPayload.cancelled(request.requestId, reason))
            return
        }

        isProcessingResult = true
        scope.launch {
            val payload = withContext(Dispatchers.IO) {
                try {
                    convertInMemory(
                        contentResolver = appContext.contentResolver,
                        request = request,
                        pdfUri = pdfUri,
                        pdfPageCount = pdfPageCount,
                        pageUris = pageUris,
                    )
                } catch (_: Throwable) {
                    DocumentScanResultPayload.cancelled(
                        request.requestId,
                        DocumentScanCancelReason.FAILED,
                    )
                } finally {
                    cleanupScannerTempFiles(appContext, allTempUris)
                }
            }
            isProcessingResult = false
            if (isLockedProvider()) {
                onResult(
                    DocumentScanResultPayload.cancelled(
                        request.requestId,
                        DocumentScanCancelReason.LOCKED,
                    ),
                )
            } else {
                onResult(payload)
            }
        }
    }

    /** Cancels any active scan request when App Lock engages or the hosting view disposes. */
    fun cancelActive(reason: DocumentScanCancelReason) {
        val pending = activeRequest
        activeRequest = null
        if (pending != null) {
            onResult(DocumentScanResultPayload.cancelled(pending.requestId, reason))
        }
        scope.launch(Dispatchers.IO) {
            sweepScannerCacheDirs(appContext)
        }
    }

    companion object {
        private const val PDF_MAX_EDGE_PT = 792f

        fun isPlayServicesAvailable(context: Context): Boolean = try {
            GoogleApiAvailability.getInstance().isGooglePlayServicesAvailable(context) ==
                ConnectionResult.SUCCESS
        } catch (_: Throwable) {
            false
        }

        /**
         * Converts ML Kit scanner result URIs strictly in RAM to a bounded PDF or JPEG
         * payload (`<= 20` pages, `<= 12 MiB` raw cap). Never writes output to disk.
         */
        internal fun convertInMemory(
            contentResolver: ContentResolver,
            request: DocumentScanRequest,
            pdfUri: Uri?,
            pdfPageCount: Int,
            pageUris: List<Uri>,
            nowEpochMs: Long = System.currentTimeMillis(),
        ): DocumentScanResultPayload {
            val scannedPageCount = max(pdfPageCount, pageUris.size)
            if (scannedPageCount <= 0 && pdfUri == null) {
                return DocumentScanResultPayload.cancelled(
                    request.requestId,
                    DocumentScanCancelReason.EMPTY,
                )
            }
            val effectiveScanned = max(1, scannedPageCount)
            val budget = DocumentScannerPolicy.computePageBudget(effectiveScanned, request.maxPages)
            if (budget.exportedPages <= 0) {
                return DocumentScanResultPayload.cancelled(
                    request.requestId,
                    DocumentScanCancelReason.EMPTY,
                )
            }
            val createdAt = DocumentScannerPolicy.formatIso8601(nowEpochMs)

            return when (request.outputFormat) {
                DocumentScanOutputFormat.PDF -> {
                    // Fast path: use ML Kit's PDF directly when un-truncated and <= 12 MiB.
                    if (pdfUri != null && !budget.truncated && effectiveScanned <= request.maxPages) {
                        val directPdf = readBoundedUriBytes(
                            contentResolver = contentResolver,
                            uri = pdfUri,
                            maxBytes = DocumentScanLimits.MAX_TOTAL_BYTES,
                        )
                        if (directPdf != null && DocumentScannerPolicy.isValidPdfPayload(directPdf)) {
                            return DocumentScanResultPayload.donePdf(
                                requestId = request.requestId,
                                pdfBase64 = Base64.encodeToString(directPdf, Base64.NO_WRAP),
                                byteLength = directPdf.size,
                                pageCount = budget.exportedPages,
                                scannedPageCount = effectiveScanned,
                                truncated = false,
                                createdAt = createdAt,
                            )
                        }
                    }

                    // Fallback / truncation / downscale path from page bitmaps strictly in RAM.
                    if (pageUris.isEmpty()) {
                        return DocumentScanResultPayload.cancelled(
                            request.requestId,
                            if (pdfUri != null) DocumentScanCancelReason.TOO_LARGE else DocumentScanCancelReason.EMPTY,
                        )
                    }
                    convertBitmapsToPdf(
                        contentResolver = contentResolver,
                        request = request,
                        pageUris = pageUris.take(budget.exportedPages),
                        scannedPageCount = effectiveScanned,
                        truncated = budget.truncated,
                        createdAt = createdAt,
                    )
                }

                DocumentScanOutputFormat.JPEG -> {
                    if (pageUris.isEmpty()) {
                        return DocumentScanResultPayload.cancelled(
                            request.requestId,
                            DocumentScanCancelReason.EMPTY,
                        )
                    }
                    convertBitmapsToJpegs(
                        contentResolver = contentResolver,
                        request = request,
                        pageUris = pageUris.take(budget.exportedPages),
                        scannedPageCount = effectiveScanned,
                        truncated = budget.truncated,
                        createdAt = createdAt,
                    )
                }
            }
        }

        private fun convertBitmapsToPdf(
            contentResolver: ContentResolver,
            request: DocumentScanRequest,
            pageUris: List<Uri>,
            scannedPageCount: Int,
            truncated: Boolean,
            createdAt: String,
        ): DocumentScanResultPayload {
            val normalizedBitmaps = decodeAndNormalizeBitmaps(contentResolver, pageUris)
            if (normalizedBitmaps.isEmpty()) {
                return DocumentScanResultPayload.cancelled(
                    request.requestId,
                    DocumentScanCancelReason.FAILED,
                )
            }

            try {
                for (quality in DocumentScanLimits.QUALITY_LADDER) {
                    val compressedPages = ArrayList<Bitmap>(normalizedBitmaps.size)
                    var failed = false
                    try {
                        for (bitmap in normalizedBitmaps) {
                            val jpegBytes = compressJpegInMemory(bitmap, quality)
                            if (jpegBytes == null || !DocumentScannerPolicy.isValidJpegPayload(jpegBytes)) {
                                failed = true
                                break
                            }
                            val decoded = BitmapFactory.decodeByteArray(jpegBytes, 0, jpegBytes.size)
                            if (decoded == null) {
                                failed = true
                                break
                            }
                            compressedPages.add(decoded)
                        }
                        if (failed || compressedPages.size != normalizedBitmaps.size) {
                            return DocumentScanResultPayload.cancelled(
                                request.requestId,
                                DocumentScanCancelReason.FAILED,
                            )
                        }

                        val pdfBytes = renderMultiPagePdfInMemory(compressedPages)
                        if (pdfBytes != null && DocumentScannerPolicy.isValidPdfPayload(pdfBytes)) {
                            return DocumentScanResultPayload.donePdf(
                                requestId = request.requestId,
                                pdfBase64 = Base64.encodeToString(pdfBytes, Base64.NO_WRAP),
                                byteLength = pdfBytes.size,
                                pageCount = compressedPages.size,
                                scannedPageCount = scannedPageCount,
                                truncated = truncated,
                                createdAt = createdAt,
                            )
                        }
                    } finally {
                        compressedPages.forEach { if (!it.isRecycled) it.recycle() }
                    }
                }
                return DocumentScanResultPayload.cancelled(
                    request.requestId,
                    DocumentScanCancelReason.TOO_LARGE,
                )
            } finally {
                normalizedBitmaps.forEach { if (!it.isRecycled) it.recycle() }
            }
        }

        private fun convertBitmapsToJpegs(
            contentResolver: ContentResolver,
            request: DocumentScanRequest,
            pageUris: List<Uri>,
            scannedPageCount: Int,
            truncated: Boolean,
            createdAt: String,
        ): DocumentScanResultPayload {
            val normalizedBitmaps = decodeAndNormalizeBitmaps(contentResolver, pageUris)
            if (normalizedBitmaps.isEmpty()) {
                return DocumentScanResultPayload.cancelled(
                    request.requestId,
                    DocumentScanCancelReason.FAILED,
                )
            }

            try {
                for (quality in DocumentScanLimits.QUALITY_LADDER) {
                    val pages = ArrayList<DocumentScanJPEGPage>(normalizedBitmaps.size)
                    var totalBytes = 0L
                    var failed = false
                    var exceededCap = false

                    for ((index, bitmap) in normalizedBitmaps.withIndex()) {
                        val jpegBytes = compressJpegInMemory(bitmap, quality)
                        if (jpegBytes == null || !DocumentScannerPolicy.hasJpegMagicBytes(jpegBytes)) {
                            failed = true
                            break
                        }
                        totalBytes += jpegBytes.size.toLong()
                        if (!DocumentScannerPolicy.isWithinRawByteCap(totalBytes)) {
                            exceededCap = true
                            break
                        }
                        pages.add(
                            DocumentScanJPEGPage(
                                index = index,
                                mimeType = DocumentScanLimits.JPEG_MIME_TYPE,
                                jpegBase64 = Base64.encodeToString(jpegBytes, Base64.NO_WRAP),
                                widthPx = bitmap.width,
                                heightPx = bitmap.height,
                                byteLength = jpegBytes.size,
                            ),
                        )
                    }

                    if (failed) {
                        return DocumentScanResultPayload.cancelled(
                            request.requestId,
                            DocumentScanCancelReason.FAILED,
                        )
                    }
                    if (!exceededCap && pages.size == normalizedBitmaps.size &&
                        DocumentScannerPolicy.isWithinRawByteCap(totalBytes)
                    ) {
                        return DocumentScanResultPayload.doneJpeg(
                            requestId = request.requestId,
                            pages = pages,
                            byteLength = totalBytes.toInt(),
                            scannedPageCount = scannedPageCount,
                            truncated = truncated,
                            createdAt = createdAt,
                        )
                    }
                }
                return DocumentScanResultPayload.cancelled(
                    request.requestId,
                    DocumentScanCancelReason.TOO_LARGE,
                )
            } finally {
                normalizedBitmaps.forEach { if (!it.isRecycled) it.recycle() }
            }
        }

        private fun decodeAndNormalizeBitmaps(
            contentResolver: ContentResolver,
            uris: List<Uri>,
        ): List<Bitmap> {
            val out = ArrayList<Bitmap>(uris.size)
            for (uri in uris) {
                val bitmap = decodeBoundedBitmap(contentResolver, uri)
                if (bitmap != null) {
                    out.add(bitmap)
                }
            }
            return out
        }

        private fun decodeBoundedBitmap(contentResolver: ContentResolver, uri: Uri): Bitmap? {
            val boundsOpts = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            val boundsStream = contentResolver.openInputStream(uri) ?: return null
            boundsStream.use { stream ->
                BitmapFactory.decodeStream(stream, null, boundsOpts)
            }

            val rawW = boundsOpts.outWidth
            val rawH = boundsOpts.outHeight
            if (rawW <= 0 || rawH <= 0) return null

            val target = DocumentScannerPolicy.boundedPixelSize(
                widthPx = rawW.toDouble(),
                heightPx = rawH.toDouble(),
                maxDimension = DocumentScanLimits.MAX_PAGE_PIXEL_DIMENSION,
            ) ?: return null

            var sampleSize = 1
            while ((rawW / (sampleSize * 2)) >= target.widthPx &&
                (rawH / (sampleSize * 2)) >= target.heightPx
            ) {
                sampleSize *= 2
            }

            val decodeOpts = BitmapFactory.Options().apply {
                inSampleSize = sampleSize
                inPreferredConfig = Bitmap.Config.ARGB_8888
            }
            val decoded = contentResolver.openInputStream(uri)?.use { stream ->
                BitmapFactory.decodeStream(stream, null, decodeOpts)
            } ?: return null

            // Flatten onto an opaque white ARGB_8888 bitmap at exact bounded pixel size.
            val normalized = Bitmap.createBitmap(target.widthPx, target.heightPx, Bitmap.Config.ARGB_8888)
            val canvas = Canvas(normalized)
            canvas.drawColor(Color.WHITE)
            canvas.drawBitmap(
                decoded,
                null,
                Rect(0, 0, target.widthPx, target.heightPx),
                null,
            )
            if (decoded !== normalized && !decoded.isRecycled) {
                decoded.recycle()
            }
            return normalized
        }

        private fun compressJpegInMemory(bitmap: Bitmap, quality: Int): ByteArray? {
            val baos = ByteArrayOutputStream()
            val ok = bitmap.compress(Bitmap.CompressFormat.JPEG, quality.coerceIn(1, 100), baos)
            return if (ok) baos.toByteArray() else null
        }

        private fun renderMultiPagePdfInMemory(pages: List<Bitmap>): ByteArray? {
            val document = PdfDocument()
            try {
                for ((index, page) in pages.withIndex()) {
                    val width = max(1, page.width)
                    val height = max(1, page.height)
                    val longest = max(width, height).toFloat()
                    val scale = if (longest > PDF_MAX_EDGE_PT) PDF_MAX_EDGE_PT / longest else 1f
                    val pageWidthPt = max(1, (width * scale).roundToInt())
                    val pageHeightPt = max(1, (height * scale).roundToInt())

                    val pageInfo = PdfDocument.PageInfo.Builder(pageWidthPt, pageHeightPt, index + 1).create()
                    val pdfPage = document.startPage(pageInfo)
                    pdfPage.canvas.drawColor(Color.WHITE)
                    pdfPage.canvas.drawBitmap(
                        page,
                        null,
                        Rect(0, 0, pageWidthPt, pageHeightPt),
                        null,
                    )
                    document.finishPage(pdfPage)
                }
                val baos = ByteArrayOutputStream()
                document.writeTo(baos)
                return baos.toByteArray()
            } catch (_: Throwable) {
                return null
            } finally {
                document.close()
            }
        }

        private fun readBoundedUriBytes(
            contentResolver: ContentResolver,
            uri: Uri,
            maxBytes: Int,
        ): ByteArray? {
            val input = contentResolver.openInputStream(uri) ?: return null
            input.use { stream ->
                val baos = ByteArrayOutputStream()
                val buf = ByteArray(16 * 1024)
                var total = 0
                while (true) {
                    val n = stream.read(buf)
                    if (n < 0) break
                    total += n
                    if (total > maxBytes) return null
                    baos.write(buf, 0, n)
                }
                return if (total == 0) null else baos.toByteArray()
            }
        }

        /**
         * Immediately deletes temporary scanner URIs and sweeps ML Kit temporary cache folders
         * strictly inside `context.cacheDir` so zero scanned images/PDFs remain on disk.
         */
        internal fun cleanupScannerTempFiles(context: Context, uris: List<Uri>) {
            val cacheDir = context.cacheDir
            for (uri in uris) {
                try {
                    when (uri.scheme?.lowercase()) {
                        "content" -> {
                            try {
                                context.contentResolver.delete(uri, null, null)
                            } catch (_: Throwable) {
                            }
                        }

                        "file" -> {
                            val file = uri.path?.let { File(it) }
                            if (file != null && DocumentScannerPolicy.isContainedInCacheDir(file, cacheDir)) {
                                file.delete()
                            }
                        }
                    }
                } catch (_: Throwable) {
                }
            }
            sweepScannerCacheDirs(context)
        }

        private fun sweepScannerCacheDirs(context: Context) {
            val cacheDir = context.cacheDir ?: return
            val children = try {
                cacheDir.listFiles()
            } catch (_: Throwable) {
                null
            } ?: return

            for (entry in children) {
                val lower = entry.name.lowercase()
                if (lower.startsWith("mlkit_docscan") || lower.startsWith("document_scanner")) {
                    if (DocumentScannerPolicy.isContainedInCacheDir(entry, cacheDir)) {
                        try {
                            entry.deleteRecursively()
                        } catch (_: Throwable) {
                        }
                    }
                }
            }
        }
    }
}

/**
 * Remembers an Activity-scoped [DocumentScannerLauncher] wired to
 * `ActivityResultContracts.StartIntentSenderForResult()`.
 */
@Composable
fun rememberDocumentScannerLauncher(
    activity: FragmentActivity,
    isLockedProvider: () -> Boolean,
    onResult: (DocumentScanResultPayload) -> Unit,
): DocumentScannerLauncher {
    val scope = rememberCoroutineScope()
    val latestIsLocked by rememberUpdatedState(isLockedProvider)
    val latestOnResult by rememberUpdatedState(onResult)

    var launcherRef: DocumentScannerLauncher? = remember { null }
    val activityResultLauncher = rememberAppLockAwareLauncherForActivityResult(
        kind = ExpectedExternalActivityKind.DOCUMENT_SCANNER,
        contract = ActivityResultContracts.StartIntentSenderForResult(),
    ) { activityResult ->
        launcherRef?.handleActivityResult(activityResult.resultCode, activityResult.data)
    }

    val scannerLauncher = remember(activity, activityResultLauncher) {
        DocumentScannerLauncher(
            activity = activity,
            scope = scope,
            isLockedProvider = { latestIsLocked() },
            launchIntentSender = { request -> activityResultLauncher.launch(request) },
            onResult = { payload -> latestOnResult(payload) },
        )
    }
    launcherRef = scannerLauncher

    DisposableEffect(scannerLauncher) {
        onDispose {
            scannerLauncher.cancelActive(DocumentScanCancelReason.DISMISSED)
        }
    }

    return scannerLauncher
}
