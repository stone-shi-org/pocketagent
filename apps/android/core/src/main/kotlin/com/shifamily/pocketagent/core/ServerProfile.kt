package com.shifamily.pocketagent.core

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import java.net.URI
import java.util.UUID

/** Identifies the PocketAgent deployment type behind a configured URL. */
@Serializable
enum class ServerKind(val displayName: String) {
    @SerialName("unknown")
    UNKNOWN("PocketAgent Server"),

    @SerialName("standalone")
    STANDALONE("Standalone Server"),

    @SerialName("hub")
    HUB("PocketAgent Hub"),
}

/** Errors thrown while parsing or normalizing a user-entered PocketAgent server URL. */
sealed class ServerURLValidationError(val userMessage: String) : IllegalArgumentException(userMessage) {
    data object Empty : ServerURLValidationError("Enter a PocketAgent server URL.")
    data object MissingScheme :
        ServerURLValidationError("Include https:// or http:// at the start of the URL.")

    data class UnsupportedScheme(val scheme: String) :
        ServerURLValidationError("Unsupported scheme \"$scheme:\". Only https:// and http:// are allowed.")

    data object MissingHost : ServerURLValidationError("Enter a valid hostname or IP address.")
    data object CredentialsNotAllowed :
        ServerURLValidationError("Do not include a username or password in the server URL.")

    data object InvalidPort : ServerURLValidationError("Port must be between 1 and 65535.")
    data object QueryOrFragmentNotAllowed :
        ServerURLValidationError("Enter the base server URL without query parameters or # fragments.")

    data object InvalidURL :
        ServerURLValidationError("Enter a valid http:// or https:// server URL.")
}

/**
 * Validates and normalizes user-entered PocketAgent base URLs.
 *
 * Enforces `http:` / `https:` only, lowercases scheme and host, rejects embedded credentials,
 * queries, and fragments, strips redundant default ports (`:80` / `:443`) while preserving
 * custom ports, and strips trailing slashes from the path.
 */
object ServerURLNormalizer {
    fun defaultPort(scheme: String): Int? = when (scheme.lowercase()) {
        "http" -> 80
        "https" -> 443
        else -> null
    }

    @Throws(ServerURLValidationError::class)
    fun normalize(raw: String): String {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) throw ServerURLValidationError.Empty
        if (trimmed.any { it.isWhitespace() || it.code < 0x20 || it.code == 0x7f }) {
            throw ServerURLValidationError.InvalidURL
        }

        val schemeSepIndex = trimmed.indexOf("://")
        if (schemeSepIndex >= 0) {
            val rawScheme = trimmed.substring(0, schemeSepIndex).lowercase()
            if (rawScheme != "http" && rawScheme != "https") {
                throw ServerURLValidationError.UnsupportedScheme(rawScheme)
            }
        } else {
            val colonIndex = trimmed.indexOf(':')
            if (colonIndex >= 0) {
                val prefix = trimmed.substring(0, colonIndex).lowercase()
                val remainder = trimmed.substring(colonIndex + 1)
                val portCandidate = remainder.takeWhile { it != '/' && it != '?' && it != '#' }
                val isLikelyScheme = prefix.isNotEmpty() &&
                    prefix.all { it.isLetterOrDigit() || it == '+' || it == '-' || it == '.' } &&
                    !prefix.contains('.') &&
                    !prefix.all { it.isDigit() } &&
                    (portCandidate.isEmpty() || !portCandidate.all { it.isDigit() })
                if (isLikelyScheme) {
                    throw ServerURLValidationError.UnsupportedScheme(prefix)
                }
                throw ServerURLValidationError.MissingScheme
            } else {
                throw ServerURLValidationError.MissingScheme
            }
        }

        // Validate authority/port explicitly before URI parsing drops or mishandles bad ports.
        val afterScheme = trimmed.substring(schemeSepIndex + 3)
        val authority = afterScheme.takeWhile { it != '/' && it != '?' && it != '#' }
        if (authority.isEmpty()) throw ServerURLValidationError.MissingHost
        if (authority.contains('@')) throw ServerURLValidationError.CredentialsNotAllowed
        if (authority.contains('\\')) throw ServerURLValidationError.InvalidURL

        val hostPort = authority
        val portSlice: String? = if (hostPort.startsWith("[")) {
            val closeIdx = hostPort.indexOf(']')
            if (closeIdx < 0) throw ServerURLValidationError.InvalidURL
            val tail = hostPort.substring(closeIdx + 1)
            when {
                tail.isEmpty() -> null
                tail.startsWith(":") -> tail.substring(1)
                else -> throw ServerURLValidationError.InvalidURL
            }
        } else {
            val colonIdx = hostPort.lastIndexOf(':')
            if (colonIdx >= 0) hostPort.substring(colonIdx + 1) else null
        }

        if (portSlice != null) {
            if (portSlice.isEmpty() || !portSlice.all { it in '0'..'9' }) {
                throw ServerURLValidationError.InvalidPort
            }
            val parsedPort = portSlice.toIntOrNull() ?: throw ServerURLValidationError.InvalidPort
            if (parsedPort !in 1..65535) throw ServerURLValidationError.InvalidPort
        }

        val uri = try {
            URI(trimmed)
        } catch (_: Exception) {
            throw ServerURLValidationError.InvalidURL
        }

        val scheme = uri.scheme?.lowercase() ?: throw ServerURLValidationError.MissingScheme
        if (scheme != "http" && scheme != "https") {
            throw ServerURLValidationError.UnsupportedScheme(scheme)
        }
        if (uri.rawUserInfo != null) throw ServerURLValidationError.CredentialsNotAllowed
        if (uri.rawQuery != null || uri.rawFragment != null || trimmed.contains('?') || trimmed.contains('#')) {
            throw ServerURLValidationError.QueryOrFragmentNotAllowed
        }

        val rawHost = uri.host ?: throw ServerURLValidationError.MissingHost
        if (rawHost.isEmpty()) throw ServerURLValidationError.MissingHost
        if (rawHost.contains('\\') || rawHost.contains('@') || rawHost.any { it.isWhitespace() }) {
            throw ServerURLValidationError.InvalidURL
        }

        val lowerHost = rawHost.lowercase()
        val effectivePort = if (uri.port == -1) null else uri.port
        if (effectivePort != null && effectivePort !in 1..65535) {
            throw ServerURLValidationError.InvalidPort
        }
        val normalizedPort = if (effectivePort == defaultPort(scheme)) null else effectivePort

        var normalizedPath = uri.rawPath.orEmpty()
        while (normalizedPath.endsWith("/")) {
            normalizedPath = normalizedPath.dropLast(1)
        }

        val portPart = if (normalizedPort != null) ":$normalizedPort" else ""
        val normalized = "$scheme://$lowerHost$portPart$normalizedPath"

        // Sanity re-parse to guarantee canonical URI validity.
        if (Origin.fromUrlString(normalized) == null) {
            throw ServerURLValidationError.InvalidURL
        }
        return normalized
    }

    /** Produces a readable default label from a normalized server URL. */
    fun defaultDisplayName(normalizedUrlString: String): String {
        val origin = Origin.fromUrlString(normalizedUrlString) ?: return normalizedUrlString
        val formattedHost = if (origin.host.contains(':')) "[${origin.host}]" else origin.host
        return if (defaultPort(origin.scheme) == origin.port) {
            formattedHost
        } else {
            "$formattedHost:${origin.port}"
        }
    }
}

/**
 * Classifies hostnames for plain-HTTP / local-network / `POCKETAGENT_COOKIE_SECURE` guidance.
 */
object LocalNetworkClassifier {
    private val privateSuffixes = listOf(
        ".ts.net",
        ".lan",
        ".home",
        ".home.arpa",
        ".internal",
    )

    fun isLoopback(host: String): Boolean {
        val lower = stripBrackets(host).lowercase()
        if (lower == "localhost" || lower == "::1" || lower == "0:0:0:0:0:0:0:1") {
            return true
        }
        val octets = parseIpv4(lower)
        return octets != null && octets[0] == 127
    }

    fun isAndroidEmulatorHostAlias(host: String): Boolean = stripBrackets(host) == "10.0.2.2"

    fun isLocalNetwork(host: String): Boolean {
        val lower = stripBrackets(host).lowercase()
        if (lower.isEmpty()) return false
        if (isLoopback(lower)) return true

        val octets = parseIpv4(lower)
        if (octets != null) {
            if (octets[0] == 10) return true // RFC 1918 10.0.0.0/8 (includes 10.0.2.2)
            if (octets[0] == 172 && octets[1] in 16..31) return true // RFC 1918 172.16.0.0/12
            if (octets[0] == 192 && octets[1] == 168) return true // RFC 1918 192.168.0.0/16
            if (octets[0] == 100 && octets[1] in 64..127) return true // CGNAT / Tailscale 100.64.0.0/10
            if (octets[0] == 169 && octets[1] == 254) return true // Link-local 169.254.0.0/16
            return false
        }

        if (lower.contains(':')) {
            val firstGroup = lower.substringBefore(':')
            val value = firstGroup.toIntOrNull(16) ?: return false
            if ((value and 0xfe00) == 0xfc00) return true // ULA fc00::/7 (includes Tailscale fd7a::)
            if ((value and 0xffc0) == 0xfe80) return true // Link-local fe80::/10
            return false
        }

        if (!lower.contains('.')) return true
        return lower.endsWith(".local") && lower.length > ".local".length
    }

    fun isTailscaleDomain(host: String): Boolean {
        val lower = stripBrackets(host).lowercase()
        return lower.endsWith(".ts.net") && lower.length > ".ts.net".length
    }

    fun isPrivateDomain(host: String): Boolean {
        val lower = stripBrackets(host).lowercase()
        return privateSuffixes.any { lower.endsWith(it) && lower.length > it.length }
    }

    private fun stripBrackets(host: String): String =
        if (host.startsWith("[") && host.endsWith("]")) host.substring(1, host.length - 1) else host

    private fun parseIpv4(host: String): IntArray? {
        val parts = host.split('.')
        if (parts.size != 4) return null
        val octets = IntArray(4)
        for (i in 0 until 4) {
            val part = parts[i]
            if (part.isEmpty() || !part.all { it in '0'..'9' }) return null
            val v = part.toIntOrNull() ?: return null
            if (v !in 0..255) return null
            octets[i] = v
        }
        return octets
    }
}

/**
 * A saved PocketAgent Hub or standalone server entry.
 *
 * Stores connection metadata only — never auth tokens, passwords, or session cookies
 * (cookies live strictly in Chromium `CookieManager`).
 */
@Serializable
data class ServerProfile(
    val id: String,
    val name: String,
    val urlString: String,
    val kind: ServerKind = ServerKind.UNKNOWN,
    val lastVersion: String? = null,
    val lastConnectedAtEpochMs: Long? = null,
    val createdAtEpochMs: Long,
    val updatedAtEpochMs: Long = createdAtEpochMs,
    val colorTag: HostColorTag? = null,
    val hostColorTags: Map<String, HostColorTag> = emptyMap(),
) {
    val origin: Origin?
        get() = Origin.fromUrlString(urlString)

    val isPlainHttp: Boolean
        get() = origin?.scheme == "http"

    val isLocalNetworkHost: Boolean
        get() = origin?.host?.let { LocalNetworkClassifier.isLocalNetwork(it) } ?: false

    companion object {
        @Throws(ServerURLValidationError::class)
        fun create(
            name: String,
            urlString: String,
            id: String = UUID.randomUUID().toString(),
            kind: ServerKind = ServerKind.UNKNOWN,
            lastVersion: String? = null,
            lastConnectedAtEpochMs: Long? = null,
            createdAtEpochMs: Long = System.currentTimeMillis(),
            updatedAtEpochMs: Long = createdAtEpochMs,
            colorTag: HostColorTag? = null,
            hostColorTags: Map<String, HostColorTag> = emptyMap(),
        ): ServerProfile {
            val normalized = ServerURLNormalizer.normalize(urlString)
            val trimmedName = name.trim()
            val resolvedName =
                trimmedName.ifEmpty { ServerURLNormalizer.defaultDisplayName(normalized) }
            return ServerProfile(
                id = id,
                name = resolvedName,
                urlString = normalized,
                kind = kind,
                lastVersion = lastVersion,
                lastConnectedAtEpochMs = lastConnectedAtEpochMs,
                createdAtEpochMs = createdAtEpochMs,
                updatedAtEpochMs = updatedAtEpochMs,
                colorTag = colorTag,
                hostColorTags = HostColorTagValidator.sanitizeHostColorTags(hostColorTags),
            )
        }
    }
}
