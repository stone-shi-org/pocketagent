package com.shifamily.pocketagent.network

import com.shifamily.pocketagent.core.HttpRequest
import com.shifamily.pocketagent.core.HttpResponse
import com.shifamily.pocketagent.core.HttpTransport
import com.shifamily.pocketagent.core.OriginGuard
import com.shifamily.pocketagent.core.RedirectDecision
import com.shifamily.pocketagent.core.SameOriginRedirectException
import com.shifamily.pocketagent.core.SameOriginRedirectPolicy
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.InputStream
import java.util.concurrent.TimeUnit

/**
 * Shared `OkHttpClient`-backed [HttpTransport] enforcing [SameOriginRedirectPolicy]
 * (never forwarding session cookies across origins) and returning immediately on 2xx
 * SSE endpoints (`POST /api/planner/chats/:id/messages`, planner approvals).
 */
class OkHttpSameOriginTransport(
    private val client: OkHttpClient = defaultClient(),
    private val maxRedirects: Int = 5,
    private val maxResponseBytes: Int = DEFAULT_MAX_RESPONSE_BYTES,
) : HttpTransport {

    override suspend fun execute(request: HttpRequest): HttpResponse = withContext(Dispatchers.IO) {
        val originGuard = OriginGuard.fromUrlString(request.url)
            ?: throw IOException("Invalid request URL origin")
        val expectsStream = request.headers["Accept"]?.contains("text/event-stream") == true
        var currentUrl = request.url
        var currentMethod = request.method
        var currentBody = request.body
        var redirects = 0

        while (true) {
            if (!originGuard.isSameOriginNavigation(currentUrl)) {
                throw SameOriginRedirectException(currentUrl)
            }
            val builder = Request.Builder().url(currentUrl)
            for ((k, v) in request.headers) {
                builder.header(k, v)
            }
            val contentType = (request.headers["Content-Type"] ?: "application/json; charset=utf-8").toMediaType()
            val reqBody = if (currentBody != null && currentMethod != "GET" && currentMethod != "HEAD") {
                currentBody.toRequestBody(contentType)
            } else if (currentMethod == "POST" || currentMethod == "PUT" || currentMethod == "PATCH") {
                ByteArray(0).toRequestBody(contentType)
            } else {
                null
            }
            builder.method(currentMethod, reqBody)

            client.newCall(builder.build()).execute().use { response ->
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

                        is RedirectDecision.RefuseCrossOrigin -> throw SameOriginRedirectException(decision.resolvedUrl)
                        RedirectDecision.InvalidLocation -> throw IOException("Invalid redirect Location")
                    }
                }

                // Planner message/approval endpoints stream SSE; once HTTP 2xx headers arrive,
                // the action is accepted and we must not block waiting for the entire LLM turn.
                val respContentType = response.header("Content-Type").orEmpty()
                val bodyBytes = if (status in 200..299 && (expectsStream || respContentType.contains("text/event-stream"))) {
                    ByteArray(0)
                } else {
                    val stream = response.body?.byteStream()
                    if (stream != null) readBoundedBytes(stream, maxResponseBytes) else ByteArray(0)
                }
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

        fun defaultClient(readTimeoutSeconds: Long = 30): OkHttpClient =
            MTLSClientRegistry.applyMtls(
                OkHttpClient.Builder()
                    .followRedirects(false)
                    .followSslRedirects(false)
                    .connectTimeout(15, TimeUnit.SECONDS)
                    .readTimeout(readTimeoutSeconds, TimeUnit.SECONDS)
                    .writeTimeout(60, TimeUnit.SECONDS),
            ).build()
    }
}
