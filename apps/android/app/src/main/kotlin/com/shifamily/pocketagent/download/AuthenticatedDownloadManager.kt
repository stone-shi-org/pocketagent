package com.shifamily.pocketagent.download

import android.app.Activity
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Environment
import android.provider.MediaStore
import android.webkit.CookieManager
import androidx.activity.result.contract.ActivityResultContract
import com.shifamily.pocketagent.core.DownloadRequestValidator
import com.shifamily.pocketagent.core.DownloadValidationResult
import com.shifamily.pocketagent.core.FilenameSanitizer
import com.shifamily.pocketagent.core.OriginGuard
import com.shifamily.pocketagent.core.RedirectDecision
import com.shifamily.pocketagent.core.SameOriginRedirectException
import com.shifamily.pocketagent.core.SameOriginRedirectPolicy
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.Call
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.IOException
import java.util.Collections
import java.util.concurrent.TimeUnit

sealed class DownloadBannerState {
    data class InProgress(val filename: String) : DownloadBannerState()
    data class Completed(
        val filename: String,
        val mimeType: String,
        val savedUri: Uri,
        val byteCount: Long,
        val savedViaSaf: Boolean = false,
    ) : DownloadBannerState()

    data class Failed(val message: String) : DownloadBannerState()
}

/** Dynamic-MIME Android SAF `ACTION_CREATE_DOCUMENT` contract taking `(filename, mimeType)`. */
class CreateDocumentWithMimeContract : ActivityResultContract<Pair<String, String>, Uri?>() {
    override fun createIntent(context: Context, input: Pair<String, String>): Intent =
        Intent(Intent.ACTION_CREATE_DOCUMENT)
            .addCategory(Intent.CATEGORY_OPENABLE)
            .setType(input.second.ifBlank { "application/octet-stream" })
            .putExtra(Intent.EXTRA_TITLE, input.first)

    override fun parseResult(resultCode: Int, intent: Intent?): Uri? =
        if (resultCode == Activity.RESULT_OK) intent?.data else null
}

/**
 * Authenticated same-origin file downloader backed by `OkHttp` + `SameOriginRedirectPolicy` +
 * `FilenameSanitizer`, writing atomically into scoped `MediaStore.Downloads` with optional
 * Android SAF (`CreateDocument`) "Save As..." export.
 *
 * Security invariants:
 * - Never attaches Chromium session cookies to cross-origin requests or cross-origin redirects.
 * - Rejects and cancels active downloads immediately when App Lock engages.
 * - Never logs cookies, URL query strings, or downloaded file contents.
 */
class AuthenticatedDownloadManager(
    context: Context,
    private val isLockedProvider: () -> Boolean,
) {
    private val appContext = context.applicationContext
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val activeCalls = Collections.synchronizedSet(LinkedHashSet<Call>())
    private var activeJob: Job? = null

    private val client: OkHttpClient = OkHttpClient.Builder()
        .followRedirects(false)
        .followSslRedirects(false)
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(60, TimeUnit.SECONDS)
        .build()

    private val _bannerState = MutableStateFlow<DownloadBannerState?>(null)
    val bannerState: StateFlow<DownloadBannerState?> = _bannerState.asStateFlow()

    /**
     * Starts an authenticated download if `urlString` belongs to `originGuard`.
     *
     * Returns `DownloadValidationResult` so the caller can hand off cross-origin URLs
     * to Chrome Custom Tabs (strictly without PocketAgent session cookies).
     */
    fun startDownload(
        urlString: String?,
        userAgent: String?,
        contentDisposition: String?,
        mimeType: String?,
        originGuard: OriginGuard?,
    ): DownloadValidationResult {
        val validation = DownloadRequestValidator.validate(
            urlString = urlString,
            originGuard = originGuard,
            isLocked = isLockedProvider(),
        )
        if (validation !is DownloadValidationResult.AllowedSameOrigin || originGuard == null) {
            return validation
        }

        val initialFilename = FilenameSanitizer.inferFilename(
            urlString = validation.urlString,
            contentDisposition = contentDisposition,
            mimeType = mimeType,
        )
        val initialMime = FilenameSanitizer.normalizeMimeType(mimeType)
        _bannerState.value = DownloadBannerState.InProgress(initialFilename)

        val job = scope.launch {
            try {
                val completed = executeAuthenticatedDownload(
                    initialUrl = validation.urlString,
                    originGuard = originGuard,
                    userAgent = userAgent,
                    initialContentDisposition = contentDisposition,
                    initialMimeType = initialMime,
                )
                if (!isLockedProvider()) {
                    _bannerState.value = completed
                } else {
                    _bannerState.value = null
                }
            } catch (_: CancellationException) {
                _bannerState.value = null
            } catch (e: SameOriginRedirectException) {
                if (!isLockedProvider()) {
                    _bannerState.value = DownloadBannerState.Failed("Blocked cross-origin redirect during download.")
                }
            } catch (e: IOException) {
                if (!isLockedProvider()) {
                    _bannerState.value = DownloadBannerState.Failed(e.message ?: "Download failed.")
                }
            } catch (_: Exception) {
                if (!isLockedProvider()) {
                    _bannerState.value = DownloadBannerState.Failed("Download failed.")
                }
            }
        }
        activeJob = job
        return validation
    }

    /** Copies a completed scoped-Downloads file into a user-chosen Android SAF `CreateDocument` URI. */
    fun copyToSafUri(sourceUri: Uri, destinationUri: Uri, filename: String, mimeType: String) {
        if (isLockedProvider()) return
        scope.launch {
            try {
                var totalBytes = 0L
                val resolver = appContext.contentResolver
                resolver.openInputStream(sourceUri)?.use { input ->
                    resolver.openOutputStream(destinationUri, "w")?.use { output ->
                        val buffer = ByteArray(16 * 1024)
                        while (true) {
                            if (isLockedProvider()) throw CancellationException("Locked")
                            val read = input.read(buffer)
                            if (read <= 0) break
                            output.write(buffer, 0, read)
                            totalBytes += read
                        }
                        output.flush()
                    } ?: throw IOException("Unable to open destination document")
                } ?: throw IOException("Downloaded file is no longer available")

                if (!isLockedProvider()) {
                    _bannerState.value = DownloadBannerState.Completed(
                        filename = filename,
                        mimeType = mimeType,
                        savedUri = destinationUri,
                        byteCount = totalBytes,
                        savedViaSaf = true,
                    )
                }
            } catch (_: CancellationException) {
                _bannerState.value = null
            } catch (_: Exception) {
                if (!isLockedProvider()) {
                    _bannerState.value = DownloadBannerState.Failed("Could not save copy to selected location.")
                }
            }
        }
    }

    fun dismissBanner() {
        _bannerState.value = null
    }

    /** Cancels in-flight network calls and clears banner state immediately on App Lock or teardown. */
    fun cancelAllAndClear() {
        activeJob?.cancel()
        activeJob = null
        val snapshot = synchronized(activeCalls) { activeCalls.toList() }
        for (call in snapshot) {
            try {
                call.cancel()
            } catch (_: Exception) {
            }
        }
        activeCalls.clear()
        _bannerState.value = null
    }

    private suspend fun executeAuthenticatedDownload(
        initialUrl: String,
        originGuard: OriginGuard,
        userAgent: String?,
        initialContentDisposition: String?,
        initialMimeType: String,
    ): DownloadBannerState.Completed = withContext(Dispatchers.IO) {
        var currentUrl = initialUrl
        var redirects = 0

        while (true) {
            if (isLockedProvider()) throw CancellationException("App locked")
            // Re-verify exact origin containment before attaching session cookies on every hop.
            if (!originGuard.isSameOriginNavigation(currentUrl)) {
                throw SameOriginRedirectException(currentUrl)
            }

            val cookieHeader = try {
                CookieManager.getInstance().getCookie(originGuard.allowedOrigin.serialized)
            } catch (_: Exception) {
                null
            }

            val requestBuilder = Request.Builder()
                .url(currentUrl)
                .get()
            if (!cookieHeader.isNullOrBlank()) {
                requestBuilder.header("Cookie", cookieHeader)
            }
            if (!userAgent.isNullOrBlank()) {
                requestBuilder.header("User-Agent", userAgent)
            }

            val call = client.newCall(requestBuilder.build())
            activeCalls.add(call)
            try {
                call.execute().use { response ->
                    val status = response.code
                    if (SameOriginRedirectPolicy.isRedirectStatus(status)) {
                        if (redirects >= DownloadRequestValidator.MAX_REDIRECTS) {
                            throw IOException("Too many redirects during download.")
                        }
                        val location = response.header("Location")
                        when (val decision = SameOriginRedirectPolicy.evaluateRedirect(currentUrl, location, originGuard)) {
                            is RedirectDecision.AllowSameOrigin -> {
                                currentUrl = decision.resolvedUrl
                                redirects += 1
                            }

                            is RedirectDecision.RefuseCrossOrigin -> {
                                throw SameOriginRedirectException(decision.resolvedUrl)
                            }

                            RedirectDecision.InvalidLocation -> {
                                throw IOException("Invalid download redirect header.")
                            }
                        }
                    } else {
                        if (!response.isSuccessful) {
                            throw IOException("Server returned HTTP $status.")
                        }
                        val body = response.body ?: throw IOException("Empty download response.")
                        val responseDisp = response.header("Content-Disposition") ?: initialContentDisposition
                        val resolvedMime = response.header("Content-Type")
                            ?.let { FilenameSanitizer.normalizeMimeType(it) }
                            ?: initialMimeType
                        val safeFilename = FilenameSanitizer.inferFilename(
                            urlString = currentUrl,
                            contentDisposition = responseDisp,
                            mimeType = resolvedMime,
                        )
                        _bannerState.value = DownloadBannerState.InProgress(safeFilename)

                        val (savedUri, byteCount) = writeToScopedDownloads(
                            filename = safeFilename,
                            mimeType = resolvedMime,
                            source = body.byteStream(),
                        )
                        return@withContext DownloadBannerState.Completed(
                            filename = safeFilename,
                            mimeType = resolvedMime,
                            savedUri = savedUri,
                            byteCount = byteCount,
                        )
                    }
                }
            } finally {
                activeCalls.remove(call)
            }
        }
        @Suppress("UNREACHABLE_CODE")
        error("Unreachable")
    }

    private fun writeToScopedDownloads(
        filename: String,
        mimeType: String,
        source: java.io.InputStream,
    ): Pair<Uri, Long> {
        val resolver = appContext.contentResolver
        val values = ContentValues().apply {
            put(MediaStore.Downloads.DISPLAY_NAME, filename)
            put(MediaStore.Downloads.MIME_TYPE, mimeType)
            put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS)
            put(MediaStore.Downloads.IS_PENDING, 1)
        }
        val itemUri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
            ?: throw IOException("Could not create file in Downloads.")

        var written = 0L
        try {
            resolver.openOutputStream(itemUri, "w")?.use { output ->
                val buffer = ByteArray(16 * 1024)
                while (true) {
                    if (isLockedProvider()) throw CancellationException("App locked")
                    val read = source.read(buffer)
                    if (read <= 0) break
                    written += read
                    if (written > DownloadRequestValidator.MAX_DOWNLOAD_BYTES) {
                        throw IOException("Download exceeds maximum allowed file size.")
                    }
                    output.write(buffer, 0, read)
                }
                output.flush()
            } ?: throw IOException("Could not open Downloads output stream.")

            val publishValues = ContentValues().apply {
                put(MediaStore.Downloads.IS_PENDING, 0)
            }
            resolver.update(itemUri, publishValues, null, null)
            return itemUri to written
        } catch (e: Throwable) {
            try {
                resolver.delete(itemUri, null, null)
            } catch (_: Exception) {
            }
            throw e
        }
    }
}
