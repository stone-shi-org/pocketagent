package com.shifamily.pocketagent.viewer

import com.shifamily.pocketagent.core.Origin
import com.shifamily.pocketagent.core.OriginGuard
import com.shifamily.pocketagent.core.PushCookieFilter
import com.shifamily.pocketagent.core.QuickLookCancelReason
import com.shifamily.pocketagent.core.QuickLookLimits
import com.shifamily.pocketagent.core.QuickLookRequest
import com.shifamily.pocketagent.core.QuickLookStagingError
import com.shifamily.pocketagent.core.QuickLookTempStaging
import com.shifamily.pocketagent.core.RedirectDecision
import com.shifamily.pocketagent.core.SameOriginRedirectPolicy
import com.shifamily.pocketagent.core.StagedQuickLookFile
import com.shifamily.pocketagent.network.MTLSClientRegistry
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import okhttp3.Call
import okhttp3.CookieJar
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

sealed class ArtifactFetchOutcome {
    data class Success(val staged: StagedQuickLookFile, val byteLength: Int) : ArtifactFetchOutcome()
    data class Failure(val reason: QuickLookCancelReason) : ArtifactFetchOutcome()
}

/**
 * Authenticated same-origin artifact downloader for `NativeArtifactViewerScreen` (PA-378).
 *
 * Security & cleanup invariants:
 * - Verifies `originGuard.isSameOriginNavigation` on the initial URL and every redirect hop
 *   before attaching session cookies (`followRedirects = false`, `CookieJar.NO_COOKIES`).
 * - Enforces [QuickLookLimits.MAX_DOWNLOAD_BYTES] (20 MiB) on both `Content-Length` and
 *   streamed bytes, aborting immediately with [QuickLookCancelReason.TOO_LARGE].
 * - Writes strictly into an isolated per-preview temp directory via [QuickLookTempStaging]
 *   and aborts cleanly on App Lock or cancellation without leaving partial files on disk.
 */
class ArtifactFetcher(
    private val staging: QuickLookTempStaging,
    private val cookieHeaderProvider: (Origin) -> String?,
    private val isLockedProvider: () -> Boolean,
    private val client: OkHttpClient = defaultClient(),
    private val maxRedirects: Int = 5,
) {
    suspend fun fetch(
        request: QuickLookRequest,
        originGuard: OriginGuard,
    ): ArtifactFetchOutcome = withContext(Dispatchers.IO) {
        if (isLockedProvider()) {
            return@withContext ArtifactFetchOutcome.Failure(QuickLookCancelReason.LOCKED)
        }
        if (!originGuard.isSameOriginNavigation(request.url)) {
            return@withContext ArtifactFetchOutcome.Failure(QuickLookCancelReason.UNAUTHORIZED_ORIGIN)
        }

        staging.pruneStaleDirectories()

        var currentUrl = request.url
        var redirects = 0

        try {
            while (true) {
                ensureActive()
                if (isLockedProvider()) {
                    return@withContext ArtifactFetchOutcome.Failure(QuickLookCancelReason.LOCKED)
                }
                if (!originGuard.isSameOriginNavigation(currentUrl)) {
                    return@withContext ArtifactFetchOutcome.Failure(QuickLookCancelReason.UNAUTHORIZED_ORIGIN)
                }

                val cookieHeader = PushCookieFilter.extractSessionCookieHeader(
                    cookieHeaderProvider(originGuard.allowedOrigin),
                )
                val reqBuilder = Request.Builder()
                    .url(currentUrl)
                    .get()
                if (!cookieHeader.isNullOrBlank()) {
                    reqBuilder.header("Cookie", cookieHeader)
                }

                val call = client.newCall(reqBuilder.build())
                executeCancellable(call).use { response ->
                    val status = response.code
                    if (SameOriginRedirectPolicy.isRedirectStatus(status)) {
                        if (redirects >= maxRedirects) {
                            return@withContext ArtifactFetchOutcome.Failure(QuickLookCancelReason.FETCH_FAILED)
                        }
                        when (
                            val decision = SameOriginRedirectPolicy.evaluateRedirect(
                                currentUrl,
                                response.header("Location"),
                                originGuard,
                            )
                        ) {
                            is RedirectDecision.AllowSameOrigin -> {
                                currentUrl = decision.resolvedUrl
                                redirects += 1
                                continue
                            }

                            is RedirectDecision.RefuseCrossOrigin -> {
                                return@withContext ArtifactFetchOutcome.Failure(
                                    QuickLookCancelReason.UNAUTHORIZED_ORIGIN,
                                )
                            }

                            RedirectDecision.InvalidLocation -> {
                                return@withContext ArtifactFetchOutcome.Failure(
                                    QuickLookCancelReason.FETCH_FAILED,
                                )
                            }
                        }
                    }

                    if (status !in 200..299) {
                        return@withContext ArtifactFetchOutcome.Failure(QuickLookCancelReason.FETCH_FAILED)
                    }

                    val body = response.body
                        ?: return@withContext ArtifactFetchOutcome.Failure(QuickLookCancelReason.FETCH_FAILED)
                    val declaredLength = body.contentLength()
                    if (declaredLength > QuickLookLimits.MAX_DOWNLOAD_BYTES.toLong()) {
                        return@withContext ArtifactFetchOutcome.Failure(QuickLookCancelReason.TOO_LARGE)
                    }

                    val out = ByteArrayOutputStream(
                        if (declaredLength in 1L..QuickLookLimits.MAX_DOWNLOAD_BYTES.toLong()) {
                            declaredLength.toInt()
                        } else {
                            16 * 1024
                        },
                    )
                    val buf = ByteArray(16 * 1024)
                    var total = 0
                    body.byteStream().use { stream ->
                        while (true) {
                            ensureActive()
                            if (isLockedProvider()) {
                                call.cancel()
                                return@withContext ArtifactFetchOutcome.Failure(QuickLookCancelReason.LOCKED)
                            }
                            val read = stream.read(buf)
                            if (read <= 0) break
                            total += read
                            if (total > QuickLookLimits.MAX_DOWNLOAD_BYTES) {
                                call.cancel()
                                return@withContext ArtifactFetchOutcome.Failure(QuickLookCancelReason.TOO_LARGE)
                            }
                            out.write(buf, 0, read)
                        }
                    }

                    val bytes = out.toByteArray()
                    if (bytes.isEmpty()) {
                        return@withContext ArtifactFetchOutcome.Failure(QuickLookCancelReason.FETCH_FAILED)
                    }
                    if (isLockedProvider()) {
                        return@withContext ArtifactFetchOutcome.Failure(QuickLookCancelReason.LOCKED)
                    }

                    val staged = try {
                        staging.stage(
                            bytes = bytes,
                            filename = request.filename,
                            mimeType = request.mimeType,
                        )
                    } catch (_: QuickLookStagingError.TooLarge) {
                        return@withContext ArtifactFetchOutcome.Failure(QuickLookCancelReason.TOO_LARGE)
                    } catch (_: Exception) {
                        return@withContext ArtifactFetchOutcome.Failure(QuickLookCancelReason.FAILED)
                    }

                    if (isLockedProvider()) {
                        staging.cleanup(staged.previewDir)
                        return@withContext ArtifactFetchOutcome.Failure(QuickLookCancelReason.LOCKED)
                    }
                    return@withContext ArtifactFetchOutcome.Success(staged = staged, byteLength = bytes.size)
                }
            }
        } catch (err: CancellationException) {
            throw err
        } catch (_: IOException) {
            return@withContext ArtifactFetchOutcome.Failure(QuickLookCancelReason.FETCH_FAILED)
        } catch (_: Exception) {
            return@withContext ArtifactFetchOutcome.Failure(QuickLookCancelReason.FAILED)
        }
        @Suppress("UNREACHABLE_CODE")
        return@withContext ArtifactFetchOutcome.Failure(QuickLookCancelReason.FAILED)
    }

    private suspend fun executeCancellable(call: Call): okhttp3.Response =
        suspendCancellableCoroutine { cont ->
            cont.invokeOnCancellation {
                try {
                    call.cancel()
                } catch (_: Exception) {
                }
            }
            try {
                val response = call.execute()
                if (cont.isActive) {
                    cont.resume(response)
                } else {
                    response.close()
                }
            } catch (err: Throwable) {
                if (cont.isActive) {
                    cont.resumeWithException(err)
                }
            }
        }

    companion object {
        fun defaultClient(): OkHttpClient =
            MTLSClientRegistry.applyMtls(
                OkHttpClient.Builder()
                    .cookieJar(CookieJar.NO_COOKIES)
                    .followRedirects(false)
                    .followSslRedirects(false)
                    .connectTimeout(15, TimeUnit.SECONDS)
                    .readTimeout(30, TimeUnit.SECONDS),
            ).build()
    }
}
