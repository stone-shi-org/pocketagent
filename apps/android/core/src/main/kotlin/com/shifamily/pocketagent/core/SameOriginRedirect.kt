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
)

/** Minimal HTTP response model shared by `:core` network clients and tests. */
data class HttpResponse(
    val statusCode: Int,
    val body: ByteArray,
    val headers: Map<String, String> = emptyMap(),
) {
    fun headerIgnoreCase(name: String): String? =
        headers.entries.firstOrNull { it.key.equals(name, ignoreCase = true) }?.value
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
            }

            try {
                val statusCode = connection.responseCode
                val responseHeaders = buildMap {
                    for ((k, values) in connection.headerFields) {
                        if (k != null && !values.isNullOrEmpty()) {
                            put(k, values.first())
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
                )
            } finally {
                connection.disconnect()
            }
        }
        @Suppress("UNREACHABLE_CODE")
        error("Unreachable")
    }
}
