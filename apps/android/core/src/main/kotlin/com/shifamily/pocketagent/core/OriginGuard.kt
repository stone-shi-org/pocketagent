package com.shifamily.pocketagent.core

import java.net.URI

/**
 * Canonical web security origin `(scheme, host, effectivePort)`.
 *
 * Enforces `http` / `https` schemes, normalized lowercase host (without IPv6 brackets),
 * and explicit effective port (`80` for http, `443` for https when omitted).
 */
@ConsistentCopyVisibility
data class Origin private constructor(
    val scheme: String,
    val host: String,
    val port: Int,
) {
    /** Canonical serialized origin (`https://host` or `http://host:8787`, brackets for IPv6). */
    val serialized: String
        get() {
            val formattedHost = if (host.contains(':')) "[$host]" else host
            return if (ServerURLNormalizer.defaultPort(scheme) == port) {
                "$scheme://$formattedHost"
            } else {
                "$scheme://$formattedHost:$port"
            }
        }

    override fun toString(): String = serialized

    companion object {
        fun create(scheme: String, host: String, port: Int?): Origin? {
            val lowerScheme = scheme.trim().lowercase()
            val defaultPort = ServerURLNormalizer.defaultPort(lowerScheme) ?: return null

            var lowerHost = host.trim().lowercase()
            if (lowerHost.startsWith("[") && lowerHost.endsWith("]")) {
                lowerHost = lowerHost.substring(1, lowerHost.length - 1)
            }
            if (lowerHost.isEmpty() ||
                lowerHost.any { it.isWhitespace() || it.code < 0x20 || it.code == 0x7f } ||
                lowerHost.contains('/') ||
                lowerHost.contains('\\') ||
                lowerHost.contains('@')
            ) {
                return null
            }

            val effectivePort = if (port != null) {
                if (port !in 1..65535) return null
                port
            } else {
                defaultPort
            }
            return Origin(lowerScheme, lowerHost, effectivePort)
        }

        fun fromUri(uri: URI): Origin? {
            val scheme = uri.scheme ?: return null
            val host = uri.host ?: return null
            val port = if (uri.port == -1) null else uri.port
            return create(scheme = scheme, host = host, port = port)
        }

        fun fromUrlString(urlString: String): Origin? {
            val trimmed = urlString.trim()
            if (trimmed.isEmpty()) return null
            return try {
                fromUri(URI(trimmed))
            } catch (_: Exception) {
                null
            }
        }
    }
}

/**
 * Exact `(scheme, host, port)` origin boundary for a configured PocketAgent server.
 *
 * Enforces exact origin equality and main-frame provenance for JS <-> native bridge messages,
 * `WebViewCompat` origin rules, and same-origin navigation / redirect checks. Always rejects
 * mismatched schemes, subdomain spoofing, mismatched ports, opaque origins (`null`), and subframes.
 */
data class OriginGuard(val allowedOrigin: Origin) {

    fun isAllowed(origin: Origin, isMainFrame: Boolean): Boolean {
        if (!isMainFrame) return false
        return origin == allowedOrigin
    }

    fun isAllowed(scheme: String, host: String, port: Int?, isMainFrame: Boolean): Boolean {
        if (!isMainFrame) return false
        val candidate = Origin.create(scheme = scheme, host = host, port = port) ?: return false
        return candidate == allowedOrigin
    }

    fun isAllowed(urlString: String?, isMainFrame: Boolean): Boolean {
        if (!isMainFrame || urlString.isNullOrBlank()) return false
        val candidate = Origin.fromUrlString(urlString) ?: return false
        return candidate == allowedOrigin
    }

    /**
     * Validates a `WebViewCompat` `sourceOrigin` string (e.g. from `WebMessageListener`)
     * plus an optional `frameUrl` for defense-in-depth against opaque / `about:blank` frames.
     */
    fun isAllowedOriginString(
        originString: String?,
        isMainFrame: Boolean,
        frameUrl: String? = null,
    ): Boolean {
        if (!isMainFrame || originString.isNullOrBlank() || originString == "null") return false
        val securityOrigin = Origin.fromUrlString(originString) ?: return false
        if (securityOrigin != allowedOrigin) return false
        if (frameUrl != null) {
            val parsedFrameOrigin = Origin.fromUrlString(frameUrl) ?: return false
            if (parsedFrameOrigin != allowedOrigin) return false
        }
        return true
    }

    /**
     * Checks whether a navigation or redirect target shares the allowed origin regardless of frame.
     */
    fun isSameOriginNavigation(urlString: String?): Boolean {
        if (urlString.isNullOrBlank()) return false
        val candidate = Origin.fromUrlString(urlString) ?: return false
        return candidate == allowedOrigin
    }

    /**
     * Returns the exact origin-rule set suitable for `WebViewCompat.addDocumentStartJavaScript`
     * and `WebViewCompat.addWebMessageListener`.
     */
    fun allowedOriginRules(): Set<String> = setOf(allowedOrigin.serialized)

    companion object {
        fun fromUrlString(allowedUrlString: String): OriginGuard? {
            val origin = Origin.fromUrlString(allowedUrlString) ?: return null
            return OriginGuard(origin)
        }
    }
}
