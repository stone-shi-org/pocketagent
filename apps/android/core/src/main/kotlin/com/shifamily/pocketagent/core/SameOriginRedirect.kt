package com.shifamily.pocketagent.core

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URI
import java.net.URL

/** Minimal HTTP request model shared by `:core` network clients and tests. */
data class HttpRequest(
    val url: String,
    val method: String = "GET",
    val headers: Map<String, String> = emptyMap(),
    val body: ByteArray? = null,
) {
    override fun equals(other: Any?): Boolean {
        if (this === other) return true
        if (other !is HttpRequest) return false
        return url == other.url &&
            method == other.method &&
            headers == other.headers &&
            body.contentEquals(other.body)
    }

    override fun hashCode(): Int {
        var result = url.hashCode()
        result = 31 * result + method.hashCode()
        result = 31 * result + headers.hashCode()
        result = 31 * result + (body?.contentHashCode() ?: 0)
        return result
    }
}

/** Minimal HTTP response model shared by `:core` network clients and tests. */
data class HttpResponse(
    val statusCode: Int,
    val body: ByteArray,
    val headers: Map<String, String> = emptyMap(),
    val multiHeaders: Map<String, List<String>> = emptyMap(),
) {
    fun headerIgnoreCase(name: String): String? =
        headers.entries.firstOrNull { it.key.equals(name, ignoreCase = true) }?.value
            ?: multiHeaders.entries.firstOrNull { it.key.equals(name, ignoreCase = true) }?.value?.firstOrNull()

    fun headersIgnoreCase(name: String): List<String> {
        val multi = multiHeaders.entries
            .filter { it.key.equals(name, ignoreCase = true) }
            .flatMap { it.value }
        if (multi.isNotEmpty()) return multi
        val single = headers.entries
            .filter { it.key.equals(name, ignoreCase = true) }
            .map { it.value }
        return single
    }
}

/** Injectable HTTP transport seam for pure JVM unit testing. */
interface HttpTransport {
    suspend fun execute(request: HttpRequest): HttpResponse
}

/** Result of evaluating a redirect `Location` against an [OriginGuard]. */
sealed class RedirectDecision {
    data class AllowSameOrigin(val resolvedUrl: String) : RedirectDecision()
    data class RefuseCrossOrigin(val resolvedUrl: String) : RedirectDecision()
    data object InvalidLocation : RedirectDecision()
}

/** Thrown when an HTTP endpoint redirects across origin boundaries. */
class SameOriginRedirectException(
    val targetUrl: String,
    message: String = "Refused cross-origin redirect to $targetUrl",
) : IOException(message)

/**
 * Pure redirect policy enforcing exact `(scheme, host, port)` origin containment.
 *
 * Prevents native HTTP probes and authenticated requests from leaking credentials or
 * following unexpected redirects to third-party origins.
 */
object SameOriginRedirectPolicy {
    private val redirectStatuses = setOf(301, 302, 303, 307, 308)

    fun isRedirectStatus(statusCode: Int): Boolean = statusCode in redirectStatuses

    fun evaluateRedirect(
        currentUrl: String,
        locationHeader: String?,
        originGuard: OriginGuard,
    ): RedirectDecision {
        val rawLocation = locationHeader?.trim()
        if (rawLocation.isNullOrEmpty() || rawLocation.any { it.code < 0x20 || it.code == 0x7f }) {
            return RedirectDecision.InvalidLocation
        }
        val resolved = try {
            URI(currentUrl).resolve(rawLocation).toString()
        } catch (_: Exception) {
            return RedirectDecision.InvalidLocation
        }
        val resolvedOrigin = Origin.fromUrlString(resolved) ?: return RedirectDecision.InvalidLocation
        return if (originGuard.isAllowed(resolvedOrigin, isMainFrame = true)) {
            RedirectDecision.AllowSameOrigin(resolved)
        } else {
            RedirectDecision.RefuseCrossOrigin(resolved)
        }
    }
}

/**
 * `HttpURLConnection`-backed [HttpTransport] enforcing [SameOriginRedirectPolicy]
 * with bounded redirects, no caching, and no automatic cookie persistence.
 */
class UrlConnectionHttpTransport(
    private val connectTimeoutMs: Int = 8_000,
    private val readTimeoutMs: Int = 8_000,
    private val maxRedirects: Int = 5,
) : HttpTransport {

    override suspend fun execute(request: HttpRequest): HttpResponse = withContext(Dispatchers.IO) {
        val originGuard = OriginGuard.fromUrlString(request.url)
            ?: throw IOException("Invalid request URL origin")
        var currentUrl = request.url
        var currentMethod = request.method
        var currentBody = request.body
        var redirectCount = 0

        while (true) {
            val connection = (URL(currentUrl).openConnection() as HttpURLConnection).apply {
                requestMethod = currentMethod
                connectTimeout = connectTimeoutMs
                readTimeout = readTimeoutMs
                instanceFollowRedirects = false
                useCaches = false
                for ((k, v) in request.headers) {
                    setRequestProperty(k, v)
                }
                if (currentBody != null && currentMethod != "GET" && currentMethod != "HEAD") {
                    doOutput = true
                    setFixedLengthStreamingMode(currentBody.size)
                }
            }

            try {
                if (currentBody != null && currentMethod != "GET" && currentMethod != "HEAD") {
                    connection.outputStream.use { out ->
                        out.write(currentBody)
                        out.flush()
                    }
                }
                val statusCode = connection.responseCode
                val responseHeaders = buildMap {
                    for ((k, values) in connection.headerFields) {
                        if (k != null && !values.isNullOrEmpty()) {
                            put(k, values.first())
                        }
                    }
                }
                val responseMultiHeaders = buildMap<String, List<String>> {
                    for ((k, values) in connection.headerFields) {
                        if (k != null && !values.isNullOrEmpty()) {
                            put(k, values.toList())
                        }
                    }
                }
                if (SameOriginRedirectPolicy.isRedirectStatus(statusCode)) {
                    val location = connection.getHeaderField("Location")
                    if (redirectCount >= maxRedirects) {
                        throw IOException("Too many redirects ($maxRedirects)")
                    }
                    when (val decision = SameOriginRedirectPolicy.evaluateRedirect(currentUrl, location, originGuard)) {
                        is RedirectDecision.AllowSameOrigin -> {
                            currentUrl = decision.resolvedUrl
                            if (statusCode == 303) {
                                currentMethod = "GET"
                                currentBody = null
                            }
                            redirectCount += 1
                            continue
                        }

                        is RedirectDecision.RefuseCrossOrigin -> {
                            throw SameOriginRedirectException(decision.resolvedUrl)
                        }

                        RedirectDecision.InvalidLocation -> {
                            throw IOException("Server returned an invalid redirect Location header")
                        }
                    }
                }

                val stream = if (statusCode in 200..399) {
                    connection.inputStream
                } else {
                    connection.errorStream
                }
                val body = stream?.use { it.readBytes() } ?: ByteArray(0)
                return@withContext HttpResponse(
                    statusCode = statusCode,
                    body = body,
                    headers = responseHeaders,
                    multiHeaders = responseMultiHeaders,
                )
            } finally {
                connection.disconnect()
            }
        }
        @Suppress("UNREACHABLE_CODE")
        error("Unreachable")
    }
}
