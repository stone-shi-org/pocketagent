package com.shifamily.pocketagent.actions

import com.shifamily.pocketagent.core.HeadlessClientError
import com.shifamily.pocketagent.core.HeadlessHttpTransport
import com.shifamily.pocketagent.core.HttpRequest
import com.shifamily.pocketagent.core.HttpResponse
import com.shifamily.pocketagent.core.OriginGuard
import com.shifamily.pocketagent.core.RedirectDecision
import com.shifamily.pocketagent.core.SameOriginRedirectPolicy
import com.shifamily.pocketagent.network.MTLSClientRegistry
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import okhttp3.Call
import okhttp3.CookieJar
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.InputStream
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

/**
 * Production `OkHttpClient`-backed [HeadlessHttpTransport] for Android App Actions & Tasker intents.
 *
 * Security invariants:
 * - Disables automatic redirects (`followRedirects(false)`, `followSslRedirects(false)`) and
 *   cookie jars (`CookieJar.NO_COOKIES`) so session cookies never leak across origins.
 * - Verifies `originGuard.isSameOriginNavigation` on the initial URL and every redirect hop,
 *   throwing [HeadlessClientError.CrossOriginRedirectRefused] on any cross-origin redirect.
 * - Bounds non-streaming responses (`512 KiB`) and streaming SSE responses (`maxBytes`) and
 *   cancels the underlying OkHttp `Call` immediately on coroutine cancellation or timeout.
 */
class OkHttpHeadlessTransport(
    private val client: OkHttpClient = defaultClient(),
    private val maxRedirects: Int = 5,
    private val maxResponseBytes: Int = DEFAULT_MAX_RESPONSE_BYTES,
) : HeadlessHttpTransport {

    override suspend fun execute(
        request: HttpRequest,
        originGuard: OriginGuard,
    ): HttpResponse = withContext(Dispatchers.IO) {
        var currentUrl = request.url
        var currentMethod = request.method
        var currentBody = request.body
        var redirects = 0

        while (true) {
            ensureActive()
            if (!originGuard.isSameOriginNavigation(currentUrl)) {
                throw HeadlessClientError.CrossOriginRedirectRefused
            }
            val okRequest = buildOkHttpRequest(
                url = currentUrl,
                method = currentMethod,
                headers = request.headers,
                body = currentBody,
            )
            val call = client.newCall(okRequest)
            executeCancellable(call).use { response ->
                val status = response.code
                val responseHeaders = buildMap {
                    for (name in response.headers.names()) {
                        response.header(name)?.let { put(name, it) }
                    }
                }
                val responseMultiHeaders = response.headers.toMultimap()
                if (SameOriginRedirectPolicy.isRedirectStatus(status)) {
                    if (redirects >= maxRedirects) {
                        throw IOException("Too many redirects")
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
                            if (status == 303) {
                                currentMethod = "GET"
                                currentBody = null
                            }
                            redirects += 1
                            continue
                        }

                        is RedirectDecision.RefuseCrossOrigin ->
                            throw HeadlessClientError.CrossOriginRedirectRefused

                        RedirectDecision.InvalidLocation ->
                            throw IOException("Invalid redirect location")
                    }
                }
                val stream = response.body?.byteStream()
                val bodyBytes = if (stream != null) readBoundedBytes(stream, maxResponseBytes) else ByteArray(0)
                return@withContext HttpResponse(
                    statusCode = status,
                    body = bodyBytes,
                    headers = responseHeaders,
                    multiHeaders = responseMultiHeaders,
                )
            }
        }
        @Suppress("UNREACHABLE_CODE")
        error("Unreachable")
    }

    override suspend fun streamSse(
        request: HttpRequest,
        originGuard: OriginGuard,
        maxBytes: Int,
        onLine: (String) -> Boolean,
    ): Int = withContext(Dispatchers.IO) {
        var currentUrl = request.url
        var currentMethod = request.method
        var currentBody = request.body
        var redirects = 0

        while (true) {
            ensureActive()
            if (!originGuard.isSameOriginNavigation(currentUrl)) {
                throw HeadlessClientError.CrossOriginRedirectRefused
            }
            val okRequest = buildOkHttpRequest(
                url = currentUrl,
                method = currentMethod,
                headers = request.headers,
                body = currentBody,
            )
            val call = client.newCall(okRequest)
            try {
                executeCancellable(call).use { response ->
                    val status = response.code
                    if (SameOriginRedirectPolicy.isRedirectStatus(status)) {
                        if (redirects >= maxRedirects) {
                            throw IOException("Too many redirects")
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
                                if (status == 303) {
                                    currentMethod = "GET"
                                    currentBody = null
                                }
                                redirects += 1
                                continue
                            }

                            is RedirectDecision.RefuseCrossOrigin ->
                                throw HeadlessClientError.CrossOriginRedirectRefused

                            RedirectDecision.InvalidLocation ->
                                throw IOException("Invalid redirect location")
                        }
                    }

                    if (status !in 200..299) {
                        return@withContext status
                    }

                    val source = response.body?.source() ?: return@withContext status
                    var totalBytes = 0
                    while (true) {
                        ensureActive()
                        val line = source.readUtf8Line() ?: break
                        totalBytes += line.toByteArray(Charsets.UTF_8).size + 1
                        if (totalBytes > maxBytes) {
                            call.cancel()
                            break
                        }
                        if (!onLine(line)) {
                            call.cancel()
                            break
                        }
                    }
                    return@withContext status
                }
            } catch (err: Throwable) {
                call.cancel()
                throw err
            }
        }
        @Suppress("UNREACHABLE_CODE")
        error("Unreachable")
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

    private fun buildOkHttpRequest(
        url: String,
        method: String,
        headers: Map<String, String>,
        body: ByteArray?,
    ): Request {
        val builder = Request.Builder().url(url)
        for ((k, v) in headers) {
            builder.header(k, v)
        }
        val contentType = (headers["Content-Type"] ?: "application/json; charset=utf-8").toMediaType()
        val reqBody = if (body != null && method != "GET" && method != "HEAD") {
            body.toRequestBody(contentType)
        } else if (method == "POST" || method == "PUT" || method == "PATCH") {
            ByteArray(0).toRequestBody(contentType)
        } else {
            null
        }
        builder.method(method, reqBody)
        return builder.build()
    }

    private fun readBoundedBytes(stream: InputStream, maxBytes: Int): ByteArray {
        val out = ByteArrayOutputStream()
        val buf = ByteArray(4096)
        var total = 0
        while (total < maxBytes) {
            val read = stream.read(buf, 0, minOf(buf.size, maxBytes - total))
            if (read <= 0) break
            out.write(buf, 0, read)
            total += read
        }
        return out.toByteArray()
    }

    companion object {
        const val DEFAULT_MAX_RESPONSE_BYTES: Int = 512 * 1024

        fun defaultClient(): OkHttpClient =
            MTLSClientRegistry.applyMtls(
                OkHttpClient.Builder()
                    .cookieJar(CookieJar.NO_COOKIES)
                    .followRedirects(false)
                    .followSslRedirects(false)
                    .connectTimeout(15, TimeUnit.SECONDS)
                    .readTimeout(22, TimeUnit.SECONDS)
                    .writeTimeout(30, TimeUnit.SECONDS),
            ).build()
    }
}
