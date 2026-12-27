package com.shifamily.pocketagent.core

import java.nio.ByteBuffer
import java.nio.charset.CharacterCodingException
import java.nio.charset.CodingErrorAction
import java.nio.charset.StandardCharsets

/**
 * Constants shared between Android `NsdManager` mDNS discovery (`NsdBrowser`) and
 * `ServerOnboardingScreen` (PA-377, mirrors iOS PA-350 & `packages/protocol/src/hub-discovery.ts`).
 */
object NsdDiscoveryConstants {
    const val SERVICE_TYPE: String = "_pocketagent._tcp"
    const val NSD_SERVICE_TYPE: String = "_pocketagent._tcp."
    const val DEFAULT_DOMAIN: String = "local."
    const val MAX_DISPLAY_LABEL_LENGTH: Int = 80
    const val MAX_VERSION_LENGTH: Int = 64
    const val MAX_PROTOCOL_LENGTH: Int = 32
    const val MAX_DISCOVERED_SERVERS: Int = 32

    /** Mirrors `MDNS_TXT_KEYS` in `packages/protocol/src/hub-discovery.ts`. */
    const val TXT_KEY_VERSION_FORMAT: String = "txtvers"
    const val TXT_KEY_ROLE: String = "role"
    const val TXT_KEY_VERSION: String = "version"
    const val TXT_KEY_PROTOCOL: String = "proto"
    const val TXT_KEY_SCHEME: String = "scheme"
    const val TXT_KEY_LABEL: String = "label"
    const val TXT_KEY_PORT: String = "port"
}

/**
 * Validation errors thrown while parsing untrusted LAN mDNS/DNS-SD advertisements.
 *
 * mDNS broadcasts on a LAN are unauthenticated by nature, so every scheme, hostname,
 * port, and TXT field must be strictly validated before pre-filling the onboarding form
 * (and never auto-connected without explicit user confirmation).
 */
sealed class NsdDiscoveryError(message: String) : IllegalArgumentException(message) {
    data class UnsafeScheme(val scheme: String) : NsdDiscoveryError("Unsafe mDNS scheme: $scheme")
    data class InvalidPort(val port: Int) : NsdDiscoveryError("Invalid mDNS port: $port")
    data class InvalidPortValue(val raw: String) : NsdDiscoveryError("Invalid mDNS TXT port: $raw")
    data class InvalidHost(val host: String) : NsdDiscoveryError("Invalid mDNS host: $host")
    data object InvalidUrl : NsdDiscoveryError("Resolved mDNS server URL is invalid")
}

/** Parsed, sanitized TXT record metadata for a `_pocketagent._tcp` service. */
data class NsdTxtRecord(
    val txtVersion: String? = null,
    val role: ServerKind = ServerKind.UNKNOWN,
    val label: String? = null,
    val version: String? = null,
    val protocolRange: String? = null,
    val scheme: String = "http",
    val txtPort: Int? = null,
)

/** A validated nearby PocketAgent standalone server or Hub discovered via Android NSD. */
data class NsdDiscoveredServer(
    val id: String,
    val serviceName: String,
    val displayName: String,
    val host: String,
    val port: Int,
    val scheme: String,
    val urlString: String,
    val role: ServerKind,
    val version: String? = null,
    val protocolRange: String? = null,
)

/** Parses and validates `_pocketagent._tcp` TXT dictionaries (string or raw DNS-SD byte arrays). */
object NsdTxtRecordParser {
    fun parseBytes(attributes: Map<String, ByteArray?>): NsdTxtRecord {
        val stringMap = LinkedHashMap<String, String>(attributes.size)
        for ((key, rawBytes) in attributes) {
            if (rawBytes == null) continue
            val decoded = decodeStrictUtf8(rawBytes) ?: continue
            stringMap[key] = decoded
        }
        return parseStrings(stringMap)
    }

    fun parseStrings(attributes: Map<String, String>): NsdTxtRecord {
        val lower = LinkedHashMap<String, String>(attributes.size)
        for ((key, value) in attributes) {
            lower[key.trim().lowercase()] = value
        }

        val scheme = when (val rawScheme = lower[NsdDiscoveryConstants.TXT_KEY_SCHEME]?.trim()?.lowercase()) {
            null, "" -> "http"
            "http", "https" -> rawScheme
            else -> throw NsdDiscoveryError.UnsafeScheme(rawScheme)
        }

        val rawPort = lower[NsdDiscoveryConstants.TXT_KEY_PORT]?.trim()
        val txtPort = if (!rawPort.isNullOrEmpty()) {
            if (!rawPort.all { it in '0'..'9' }) {
                throw NsdDiscoveryError.InvalidPortValue(rawPort)
            }
            val parsed = rawPort.toIntOrNull()
            if (parsed == null || parsed !in 1..65535) {
                throw NsdDiscoveryError.InvalidPortValue(rawPort)
            }
            parsed
        } else {
            null
        }

        val role = when (lower[NsdDiscoveryConstants.TXT_KEY_ROLE]?.trim()?.lowercase()) {
            "hub" -> ServerKind.HUB
            "server", "standalone" -> ServerKind.STANDALONE
            else -> ServerKind.UNKNOWN
        }

        val label = sanitizeText(lower[NsdDiscoveryConstants.TXT_KEY_LABEL], NsdDiscoveryConstants.MAX_DISPLAY_LABEL_LENGTH)
        val version = sanitizeText(lower[NsdDiscoveryConstants.TXT_KEY_VERSION], NsdDiscoveryConstants.MAX_VERSION_LENGTH)
        val proto = sanitizeText(lower[NsdDiscoveryConstants.TXT_KEY_PROTOCOL], NsdDiscoveryConstants.MAX_PROTOCOL_LENGTH)
        val txtVersion = sanitizeText(lower[NsdDiscoveryConstants.TXT_KEY_VERSION_FORMAT], 16)

        return NsdTxtRecord(
            txtVersion = txtVersion,
            role = role,
            label = label,
            version = version,
            protocolRange = proto,
            scheme = scheme,
            txtPort = txtPort,
        )
    }

    fun sanitizeText(raw: String?, maxCodePoints: Int): String? {
        if (raw == null || maxCodePoints <= 0) return null
        val sb = StringBuilder(minOf(raw.length, maxCodePoints))
        var count = 0
        var lastWasSpace = false
        var i = 0
        while (i < raw.length && count < maxCodePoints) {
            val cp = raw.codePointAt(i)
            val charCount = Character.charCount(cp)
            i += charCount
            if (!Character.isValidCodePoint(cp) || cp in 0xD800..0xDFFF) continue

            val isControlOrSpace = Character.isISOControl(cp) ||
                Character.getType(cp) == Character.CONTROL.toInt() ||
                Character.isWhitespace(cp) ||
                cp == '\n'.code ||
                cp == '\r'.code

            if (isControlOrSpace) {
                if (sb.isNotEmpty() && !lastWasSpace) {
                    sb.append(' ')
                    count += 1
                    lastWasSpace = true
                }
            } else {
                sb.appendCodePoint(cp)
                count += 1
                lastWasSpace = false
            }
        }
        return sb.toString().trim().ifEmpty { null }
    }

    private fun decodeStrictUtf8(bytes: ByteArray): String? = try {
        StandardCharsets.UTF_8
            .newDecoder()
            .onMalformedInput(CodingErrorAction.REPORT)
            .onUnmappableCharacter(CodingErrorAction.REPORT)
            .decode(ByteBuffer.wrap(bytes))
            .toString()
    } catch (_: CharacterCodingException) {
        null
    }
}

/** Builds and strictly normalizes server URLs from resolved NSD endpoints. */
object NsdUrlNormalizer {
    fun buildServerUrl(
        scheme: String,
        host: String,
        port: Int,
    ): String {
        val lowerScheme = scheme.trim().lowercase()
        if (lowerScheme != "http" && lowerScheme != "https") {
            throw NsdDiscoveryError.UnsafeScheme(lowerScheme)
        }
        if (port !in 1..65535) {
            throw NsdDiscoveryError.InvalidPort(port)
        }

        var normalizedHost = host.trim()
        if (normalizedHost.startsWith("[") && normalizedHost.endsWith("]") && normalizedHost.length > 2) {
            normalizedHost = normalizedHost.substring(1, normalizedHost.length - 1)
        }
        if (normalizedHost.endsWith(".")) {
            normalizedHost = normalizedHost.dropLast(1)
        }

        if (normalizedHost.isEmpty() ||
            normalizedHost.any { it.isWhitespace() || Character.isISOControl(it.code) } ||
            normalizedHost.contains('/') ||
            normalizedHost.contains('\\') ||
            normalizedHost.contains('@') ||
            normalizedHost.contains('?') ||
            normalizedHost.contains('#') ||
            normalizedHost.contains('%') ||
            normalizedHost.contains("..") ||
            isLinkLocalIpv6(normalizedHost)
        ) {
            throw NsdDiscoveryError.InvalidHost(host)
        }

        val formattedHost = if (normalizedHost.contains(':')) "[$normalizedHost]" else normalizedHost
        val rawUrl = "$lowerScheme://$formattedHost:$port"
        return try {
            ServerURLNormalizer.normalize(rawUrl)
        } catch (_: ServerURLValidationError) {
            throw NsdDiscoveryError.InvalidUrl
        }
    }

    internal fun isLinkLocalIpv6(host: String): Boolean {
        val lower = host.lowercase()
        if (!lower.contains(':')) return false
        val firstSegment = lower.substringBefore(':')
        if (firstSegment.length != 4) return false
        val value = firstSegment.toIntOrNull(16) ?: return false
        // fe80::/10 (fe80..febf)
        return (value and 0xFFC0) == 0xFE80
    }
}

/** Combines NSD service metadata, TXT record, and resolved host/port into a validated [NsdDiscoveredServer]. */
object NsdDiscoveryParser {
    fun matchesServiceType(rawServiceType: String?): Boolean {
        val cleaned = rawServiceType?.trim()?.trimEnd('.')?.lowercase() ?: return false
        return cleaned == NsdDiscoveryConstants.SERVICE_TYPE
    }

    fun makeServer(
        serviceName: String,
        domain: String = NsdDiscoveryConstants.DEFAULT_DOMAIN,
        host: String,
        srvPort: Int?,
        txt: Map<String, String> = emptyMap(),
    ): NsdDiscoveredServer {
        val parsedTxt = NsdTxtRecordParser.parseStrings(txt)
        return buildValidatedServer(
            serviceName = serviceName,
            domain = domain,
            host = host,
            srvPort = srvPort,
            parsedTxt = parsedTxt,
        )
    }

    fun makeServerFromBytes(
        serviceName: String,
        domain: String = NsdDiscoveryConstants.DEFAULT_DOMAIN,
        host: String,
        srvPort: Int?,
        txtBytes: Map<String, ByteArray?>,
    ): NsdDiscoveredServer {
        val parsedTxt = NsdTxtRecordParser.parseBytes(txtBytes)
        return buildValidatedServer(
            serviceName = serviceName,
            domain = domain,
            host = host,
            srvPort = srvPort,
            parsedTxt = parsedTxt,
        )
    }

    /**
     * Selects the best dialable host address from Android `NsdServiceInfo.hostAddresses`,
     * skipping loopback and scoped link-local IPv6 (`fe80::/10`), and preferring IPv4 over IPv6.
     */
    fun selectPreferredHostAddress(candidates: List<String>): String? {
        val usable = candidates.mapNotNull { raw ->
            val trimmed = raw.trim().substringBefore('%').trimEnd('.')
            if (trimmed.isEmpty()) return@mapNotNull null
            if (LocalNetworkClassifier.isLoopback(trimmed)) return@mapNotNull null
            if (NsdUrlNormalizer.isLinkLocalIpv6(trimmed)) return@mapNotNull null
            trimmed
        }
        if (usable.isEmpty()) return null
        return usable.firstOrNull { !it.contains(':') } ?: usable.first()
    }

    /** Deduplicates discovered servers by normalized `urlString` and sorts stably for onboarding UI. */
    fun dedupeAndSort(servers: Collection<NsdDiscoveredServer>): List<NsdDiscoveredServer> {
        val deduped = LinkedHashMap<String, NsdDiscoveredServer>()
        for (server in servers) {
            deduped[server.urlString] = server
        }
        return deduped.values
            .sortedWith(
                compareBy<NsdDiscoveredServer> { it.displayName.lowercase() }
                    .thenBy { it.urlString },
            )
            .take(NsdDiscoveryConstants.MAX_DISCOVERED_SERVERS)
    }

    private fun buildValidatedServer(
        serviceName: String,
        domain: String,
        host: String,
        srvPort: Int?,
        parsedTxt: NsdTxtRecord,
    ): NsdDiscoveredServer {
        val effectivePort = when {
            srvPort != null -> {
                if (srvPort !in 1..65535) throw NsdDiscoveryError.InvalidPort(srvPort)
                srvPort
            }

            parsedTxt.txtPort != null -> parsedTxt.txtPort
            else -> throw NsdDiscoveryError.InvalidPort(0)
        }

        val urlString = NsdUrlNormalizer.buildServerUrl(
            scheme = parsedTxt.scheme,
            host = host,
            port = effectivePort,
        )
        val sanitizedServiceName = NsdTxtRecordParser.sanitizeText(
            serviceName,
            NsdDiscoveryConstants.MAX_DISPLAY_LABEL_LENGTH,
        ) ?: ServerURLNormalizer.defaultDisplayName(urlString)
        val displayName = parsedTxt.label ?: sanitizedServiceName
        val cleanDomain = domain.trim().lowercase()
        val cleanHost = host.trim().trimEnd('.')
        val id = "${sanitizedServiceName.lowercase()}|$cleanDomain|$urlString"

        return NsdDiscoveredServer(
            id = id,
            serviceName = sanitizedServiceName,
            displayName = displayName,
            host = cleanHost,
            port = effectivePort,
            scheme = parsedTxt.scheme,
            urlString = urlString,
            role = parsedTxt.role,
            version = parsedTxt.version,
            protocolRange = parsedTxt.protocolRange,
        )
    }
}
