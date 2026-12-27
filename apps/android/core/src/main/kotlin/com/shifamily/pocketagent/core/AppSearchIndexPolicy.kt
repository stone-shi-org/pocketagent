package com.shifamily.pocketagent.core

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put
import java.net.URI
import java.net.URLDecoder
import java.net.URLEncoder
import java.security.MessageDigest

/**
 * Constants shared between opt-in local Android AppSearch indexing (`:app`) and
 * pure-JVM policy / deep-link parsing / unit tests (`:core`).
 */
object AppSearchConstants {
    const val PREFS_NAME: String = "pocketagent_appsearch_prefs"
    const val ENABLED_PREF_KEY: String = "com.shifamily.pocketagent.appsearch.enabled.v1"
    const val TRACKED_DOMAINS_PREF_KEY: String = "com.shifamily.pocketagent.appsearch.domains.v1"
    const val DOMAIN_PREFIX: String = "com.shifamily.pocketagent.server."
    const val DATABASE_NAME: String = "pocketagent_local_titles"
    const val SCHEMA_TYPE_TITLE_ITEM: String = "PocketAgentTitleItem"
    const val PROP_KIND: String = "kind"
    const val PROP_TITLE: String = "title"
    const val PROP_ROUTE: String = "route"
    const val DEEP_LINK_HOST: String = "spotlight"
}

/** Hard caps and privacy bounds for opt-in local-only Android AppSearch indexing. */
object AppSearchLimits {
    const val MAX_SERVER_ID_LENGTH: Int = 128
    const val MAX_ITEM_ID_LENGTH: Int = 128
    const val MAX_TITLE_LENGTH: Int = 120
    const val MAX_ROUTE_LENGTH: Int = 512
    const val MAX_ITEMS_PER_SYNC: Int = 100
    const val MAX_PAYLOAD_BYTES: Int = 64 * 1024
    const val MAX_BUFFERED_SERVERS: Int = 16
}

/**
 * Closed set of non-sensitive entity kinds allowed in app-private local-only title search.
 *
 * Only saved Server/Hub display names, recent Note titles, and Project/Workspace
 * names are indexed — never note bodies, transcripts, prompts, secrets, or terminal output.
 */
@Serializable
enum class AppSearchItemKind(val wireValue: String, val categoryDescription: String) {
    @SerialName("server")
    SERVER("server", "PocketAgent Server"),

    @SerialName("note")
    NOTE("note", "PocketAgent Note"),

    @SerialName("project")
    PROJECT("project", "PocketAgent Project"),

    @SerialName("workspace")
    WORKSPACE("workspace", "PocketAgent Workspace");

    companion object {
        fun fromWire(value: String): AppSearchItemKind? =
            entries.firstOrNull { it.wireValue == value }
    }
}

/**
 * Single validated, strictly non-sensitive AppSearch entry storing ONLY `{ id, kind, title, route }`.
 * Zero body, snippet, secret, transcript, prompt, or terminal fields exist on this model.
 */
@Serializable
data class AppSearchIndexItem(
    val id: String,
    val kind: AppSearchItemKind,
    val title: String,
    val route: String,
)

/** Validated `syncSpotlightItems` bridge payload. */
@Serializable
data class AppSearchSyncRequest(
    val serverId: String,
    val items: List<AppSearchIndexItem>,
)

/** Parsed navigation target extracted from an AppSearch deep-link URI. */
@Serializable
data class AppSearchLaunchTarget(
    val serverId: String,
    val route: String,
    val kind: AppSearchItemKind? = null,
    val itemId: String? = null,
)

/** Reason attached to `pocketagent:native-spotlight-resync` events dispatched to the web app. */
@Serializable
enum class AppSearchResyncReason(val wireValue: String) {
    @SerialName("enabled")
    ENABLED("enabled"),

    @SerialName("unlocked")
    UNLOCKED("unlocked");

    companion object {
        fun fromWire(value: String): AppSearchResyncReason? =
            entries.firstOrNull { it.wireValue == value }
    }
}

/** Payload dispatched on `window` as `CustomEvent('pocketagent:native-spotlight-resync')`. */
@Serializable
data class AppSearchResyncEventPayload(
    val reason: AppSearchResyncReason,
) {
    fun toSafeJavaScriptJson(): String {
        val raw = Json.encodeToString(this)
        return raw
            .replace("<", "\\u003c")
            .replace(">", "\\u003e")
            .replace("&", "\\u0026")
            .replace("\u2028", "\\u2028")
            .replace("\u2029", "\\u2029")
    }
}

/** Builds and parses per-server AppSearch namespaces, opaque SHA-256 IDs, and deep links. */
object AppSearchDomain {
    fun namespaceForServer(serverId: String): String =
        "${AppSearchConstants.DOMAIN_PREFIX}${serverId.trim().lowercase()}"

    /**
     * Parses a per-server AppSearch namespace (`com.shifamily.pocketagent.server.<serverId>`)
     * back to its validated lowercase `serverId`, or `null` if malformed.
     */
    fun serverIdFromNamespace(namespace: String): String? {
        if (!namespace.startsWith(AppSearchConstants.DOMAIN_PREFIX)) return null
        val candidate = namespace.removePrefix(AppSearchConstants.DOMAIN_PREFIX).trim().lowercase()
        return candidate.takeIf { AppSearchRequestValidator.isValidServerId(it) }
    }

    /**
     * Returns the first 128 bits (32 lowercase hex characters) of SHA-256 over the UTF-8
     * encoding of [input], matching `sha256Hex128` in `apps/web/src/agent/spotlight.ts`.
     */
    fun sha256Hex128(input: String): String {
        val digest = MessageDigest.getInstance("SHA-256").digest(input.toByteArray(Charsets.UTF_8))
        val sb = StringBuilder(32)
        for (i in 0 until 16) {
            val b = digest[i].toInt() and 0xFF
            sb.append(HEX_DIGITS[b ushr 4])
            sb.append(HEX_DIGITS[b and 0x0F])
        }
        return sb.toString()
    }

    /**
     * Derives a stable, collision-free, opaque SHA-256 AppSearch document ID from
     * length-prefixed `(serverId, kind, item.id)` parts so raw file paths or titles
     * never appear in AppSearch document identifiers.
     */
    fun opaqueDocumentId(serverId: String, item: AppSearchIndexItem): String {
        val normServer = serverId.trim().lowercase()
        val canonical = buildString {
            append("v1|")
            append(normServer.length).append(':').append(normServer).append('|')
            append(item.kind.wireValue.length).append(':').append(item.kind.wireValue).append('|')
            append(item.id.length).append(':').append(item.id)
        }
        return "${item.kind.wireValue}:${sha256Hex128(canonical)}"
    }

    /** Derives a stable, opaque SHA-256 item ID for a saved server profile entry. */
    fun opaqueServerItemId(serverId: String): String {
        val normServer = serverId.trim().lowercase()
        return "server:${sha256Hex128("server|${normServer.length}:$normServer")}"
    }

    fun buildDeepLinkUri(serverId: String, item: AppSearchIndexItem): String {
        val normServer = serverId.trim().lowercase()
        return buildString {
            append("pocketagent://").append(AppSearchConstants.DEEP_LINK_HOST)
            append("?server=").append(encodeParam(normServer))
            append("&kind=").append(encodeParam(item.kind.wireValue))
            append("&item=").append(encodeParam(item.id))
            append("&route=").append(encodeParam(item.route))
        }
    }

    fun parseDeepLinkUri(rawUri: String?): AppSearchLaunchTarget? {
        if (rawUri.isNullOrBlank()) return null
        val uri = try {
            URI(rawUri.trim())
        } catch (_: Exception) {
            return null
        }
        if (!uri.scheme.equals("pocketagent", ignoreCase = true)) return null
        if (!uri.host.equals(AppSearchConstants.DEEP_LINK_HOST, ignoreCase = true)) return null

        val params = parseQueryParams(uri.rawQuery)
        val serverId = params["server"]?.takeIf { AppSearchRequestValidator.isValidServerId(it) }
            ?: return null
        val rawRoute = params["route"] ?: return null
        val normalizedRoute = AppSearchRequestValidator.normalizeSafeRoute(rawRoute) ?: return null
        val kind = params["kind"]?.let { AppSearchItemKind.fromWire(it) }
        val itemId = params["item"]?.takeIf { AppSearchRequestValidator.isValidItemId(it) }

        return AppSearchLaunchTarget(
            serverId = serverId,
            route = normalizedRoute,
            kind = kind,
            itemId = itemId,
        )
    }

    private val HEX_DIGITS = charArrayOf(
        '0', '1', '2', '3', '4', '5', '6', '7', '8', '9', 'a', 'b', 'c', 'd', 'e', 'f',
    )

    private fun encodeParam(value: String): String =
        URLEncoder.encode(value, Charsets.UTF_8.name()).replace("+", "%20")

    private fun parseQueryParams(rawQuery: String?): Map<String, String> {
        if (rawQuery.isNullOrBlank()) return emptyMap()
        val result = LinkedHashMap<String, String>()
        for (pair in rawQuery.split('&')) {
            if (pair.isEmpty()) continue
            val eq = pair.indexOf('=')
            val rawKey = if (eq >= 0) pair.substring(0, eq) else pair
            val rawVal = if (eq >= 0) pair.substring(eq + 1) else ""
            val key = decodeParam(rawKey).trim()
            val value = decodeParam(rawVal).trim()
            if (key.isNotEmpty() && value.isNotEmpty() && key !in result) {
                result[key] = value
            }
        }
        return result
    }

    private fun decodeParam(value: String): String = try {
        URLDecoder.decode(value, Charsets.UTF_8.name())
    } catch (_: Exception) {
        value
    }
}

/**
 * Strictly validates `syncSpotlightItems` payloads for local Android AppSearch indexing:
 *
 * - Rejects envelope/structural violations: disallowed extra keys at either envelope or item
 *   level (such as `body`, `content`, `transcript`, `prompt`, `secret`, `token`, `terminal`,
 *   `terminalOutput`), invalid `serverId`, non-array `items`, `items.size > 100`, or non-object
 *   item entries.
 * - Skips individual items whose values fail validation (invalid ID, unknown kind, multi-line
 *   or control-char title, unpaired UTF-16 surrogates, secret-like text, oversized `> 512`-char/byte
 *   routes, or unsafe/sensitive-query routes) per-entry so one bad item never discards valid
 *   sibling items in the same batch.
 * - Enforces surrogate-safe Unicode truncation and the 64 KB UTF-8 JSON payload cap.
 */
object AppSearchRequestValidator {
    val ALLOWED_TOP_LEVEL_KEYS: Set<String> = setOf(
        "type",
        "serverId",
        "items",
    )

    val ALLOWED_ITEM_KEYS: Set<String> = setOf(
        "id",
        "kind",
        "title",
        "route",
    )

    private val SENSITIVE_CREDENTIAL_PREFIXES = listOf(
        "pah_",
        "pam_",
        "pan_",
        "phm_",
        "pax_",
        "pab_",
        "pad_",
    )

    private val SENSITIVE_QUERY_PARAM_NAMES = setOf(
        "token",
        "secret",
        "password",
        "passwd",
        "apikey",
        "api_key",
        "auth",
        "authorization",
        "cookie",
        "session",
        "sid",
    )

    fun isValidServerId(value: String): Boolean {
        if (value.isEmpty() ||
            utf8ByteLength(value) > AppSearchLimits.MAX_SERVER_ID_LENGTH ||
            value.contains("..")
        ) {
            return false
        }
        return value.all { ch ->
            (ch in 'A'..'Z') ||
                (ch in 'a'..'z') ||
                (ch in '0'..'9') ||
                ch == '_' || ch == '.' || ch == '-'
        }
    }

    fun isValidItemId(value: String): Boolean {
        if (value.isEmpty() ||
            utf8ByteLength(value) > AppSearchLimits.MAX_ITEM_ID_LENGTH ||
            value.contains("..")
        ) {
            return false
        }
        return value.all { ch ->
            (ch in 'A'..'Z') ||
                (ch in 'a'..'z') ||
                (ch in '0'..'9') ||
                ch == '_' || ch == '.' || ch == ':' || ch == '-' || ch == '/'
        }
    }

    fun utf8ByteLength(value: String): Int = value.toByteArray(Charsets.UTF_8).size

    /** Returns true iff [input] contains any unpaired UTF-16 high or low surrogate code unit. */
    fun hasUnpairedSurrogate(input: String): Boolean {
        var i = 0
        while (i < input.length) {
            val ch = input[i]
            if (Character.isHighSurrogate(ch)) {
                if (i + 1 < input.length && Character.isLowSurrogate(input[i + 1])) {
                    i += 2
                    continue
                }
                return true
            } else if (Character.isLowSurrogate(ch)) {
                return true
            }
            i += 1
        }
        return false
    }

    /**
     * Truncates [input] to at most [maxCodePoints] valid Unicode scalar values without ever
     * splitting a UTF-16 surrogate pair and dropping any lone unpaired surrogates.
     */
    fun truncateSafeUnicode(input: String, maxCodePoints: Int): String {
        if (maxCodePoints <= 0 || input.isEmpty()) return ""
        val sb = StringBuilder(minOf(input.length, maxCodePoints * 2))
        var count = 0
        var i = 0
        while (i < input.length && count < maxCodePoints) {
            val ch = input[i]
            if (Character.isHighSurrogate(ch)) {
                if (i + 1 < input.length && Character.isLowSurrogate(input[i + 1])) {
                    sb.append(ch).append(input[i + 1])
                    i += 2
                    count += 1
                } else {
                    // Drop lone unpaired high surrogate.
                    i += 1
                }
            } else if (Character.isLowSurrogate(ch)) {
                // Drop lone unpaired low surrogate.
                i += 1
            } else {
                sb.append(ch)
                i += 1
                count += 1
            }
        }
        return sb.toString()
    }

    /**
     * Strictly validates an incoming item title: rejects control characters, newlines
     * (multi-line note bodies), unpaired surrogates, empty strings, `> 120` code points,
     * and recognizable PocketAgent / PEM / Bearer / API secrets.
     */
    fun normalizeTitle(raw: String): String {
        if (hasUnpairedSurrogate(raw)) {
            throw BridgeMessageError.InvalidField("title")
        }
        if (raw.any { it == '\n' || it == '\r' || Character.isISOControl(it) }) {
            throw BridgeMessageError.InvalidField("title")
        }
        val trimmed = raw.trim()
        if (trimmed.isEmpty() || trimmed.codePointCount(0, trimmed.length) > AppSearchLimits.MAX_TITLE_LENGTH) {
            throw BridgeMessageError.InvalidField("title")
        }
        if (looksLikeSecret(trimmed)) {
            throw BridgeMessageError.InvalidField("title")
        }
        return trimmed
    }

    /**
     * Sanitizes a display title (such as a saved Server/Hub profile name) into a single-line,
     * surrogate-safe, secret-free title capped at [maxCodePoints] Unicode code points.
     * Returns `null` if empty or secret-like.
     */
    fun sanitizeTitleForIndex(
        raw: String,
        maxCodePoints: Int = AppSearchLimits.MAX_TITLE_LENGTH,
    ): String? {
        val collapsed = raw.replace(Regex("[\\r\\n\\t\\u0000-\\u001F\\u007F-\\u009F]+"), " ").trim()
        if (collapsed.isEmpty() || looksLikeSecret(collapsed)) return null
        val truncated = truncateSafeUnicode(collapsed, maxCodePoints).trim()
        if (truncated.isEmpty() || looksLikeSecret(truncated)) return null
        return truncated
    }

    fun looksLikeSecret(text: String): Boolean {
        val lower = text.lowercase()
        if (lower.contains("-----begin ") || lower.contains("bearer ")) {
            return true
        }
        val tokens = text.split(Regex("[\\s=:\"'()]+"))
        for (token in tokens) {
            if (token.isEmpty()) continue
            val tLower = token.lowercase()
            for (prefix in SENSITIVE_CREDENTIAL_PREFIXES) {
                if (tLower.startsWith(prefix) && token.length >= 12) {
                    return true
                }
            }
            if ((tLower.startsWith("sk-") || tLower.startsWith("ghp_") || tLower.startsWith("xoxb-")) &&
                token.length >= 20
            ) {
                return true
            }
        }
        return false
    }

    fun containsSensitiveQueryParameter(route: String): Boolean {
        val qIdx = route.indexOf('?')
        if (qIdx < 0) return false
        val query = route.substring(qIdx + 1)
        for (pair in query.split('&')) {
            val name = pair.substringBefore('=').lowercase()
            if (name in SENSITIVE_QUERY_PARAM_NAMES) {
                return true
            }
        }
        return false
    }

    fun normalizeSafeRoute(raw: String): String? {
        val trimmed = raw.trim()
        if (trimmed.isEmpty() ||
            hasUnpairedSurrogate(trimmed) ||
            trimmed.length > AppSearchLimits.MAX_ROUTE_LENGTH ||
            utf8ByteLength(trimmed) > AppSearchLimits.MAX_ROUTE_LENGTH
        ) {
            return null
        }
        val normalized = DeepLinkRouter.normalizeHashRoute(trimmed) ?: return null
        if (normalized.length > AppSearchLimits.MAX_ROUTE_LENGTH ||
            utf8ByteLength(normalized) > AppSearchLimits.MAX_ROUTE_LENGTH ||
            containsSensitiveQueryParameter(normalized)
        ) {
            return null
        }
        return normalized
    }

    /**
     * Trims a list of validated items so the serialized `syncSpotlightItems` wire JSON
     * stays strictly within [maxPayloadBytes] (default 64 KB UTF-8) and [AppSearchLimits.MAX_ITEMS_PER_SYNC].
     */
    fun trimItemsToPayloadBudget(
        serverId: String,
        items: List<AppSearchIndexItem>,
        maxPayloadBytes: Int = AppSearchLimits.MAX_PAYLOAD_BYTES,
    ): List<AppSearchIndexItem> {
        val basePayload = buildJsonObject {
            put("type", BridgeMessageKind.SYNC_SPOTLIGHT_ITEMS.wireType)
            put("serverId", serverId)
            put("items", buildJsonArray {})
        }.toString()
        var usedBytes = utf8ByteLength(basePayload)
        if (usedBytes > maxPayloadBytes) return emptyList()

        val kept = ArrayList<AppSearchIndexItem>(minOf(items.size, AppSearchLimits.MAX_ITEMS_PER_SYNC))
        for (item in items) {
            if (kept.size >= AppSearchLimits.MAX_ITEMS_PER_SYNC) break
            val itemJson = buildJsonObject {
                put("id", item.id)
                put("kind", item.kind.wireValue)
                put("title", item.title)
                put("route", item.route)
            }.toString()
            val entryBytes = utf8ByteLength(itemJson) + if (kept.isNotEmpty()) 1 else 0
            if (usedBytes + entryBytes > maxPayloadBytes) break
            kept.add(item)
            usedBytes += entryBytes
        }
        return kept
    }

    fun decodeRequest(obj: JsonObject): AppSearchSyncRequest {
        for (key in obj.keys.sorted()) {
            if (key !in ALLOWED_TOP_LEVEL_KEYS) {
                throw BridgeMessageError.DisallowedField(key)
            }
        }

        val rawServerId = obj.stringField("serverId")
            ?: throw BridgeMessageError.InvalidField("serverId")
        val serverId = rawServerId.trim()
        if (!isValidServerId(serverId)) {
            throw BridgeMessageError.InvalidField("serverId")
        }

        val rawItems = obj["items"] as? JsonArray
            ?: throw BridgeMessageError.InvalidField("items")
        if (rawItems.size > AppSearchLimits.MAX_ITEMS_PER_SYNC) {
            throw BridgeMessageError.InvalidField("items")
        }

        val validated = ArrayList<AppSearchIndexItem>(rawItems.size)
        val seenIds = HashSet<String>(rawItems.size)

        for (entry in rawItems) {
            val itemObj = entry as? JsonObject
                ?: throw BridgeMessageError.InvalidField("items")

            for (key in itemObj.keys.sorted()) {
                if (key !in ALLOWED_ITEM_KEYS) {
                    throw BridgeMessageError.DisallowedField(key)
                }
            }

            // Per-entry validation: skip invalid individual items rather than discarding valid siblings.
            val rawId = itemObj.stringField("id") ?: continue
            val itemId = rawId.trim()
            if (!isValidItemId(itemId)) continue

            val rawKind = itemObj.stringField("kind") ?: continue
            val kind = AppSearchItemKind.fromWire(rawKind) ?: continue

            val rawTitle = itemObj.stringField("title") ?: continue
            val title = try {
                normalizeTitle(rawTitle)
            } catch (_: BridgeMessageError) {
                continue
            }

            val rawRoute = itemObj.stringField("route") ?: continue
            val normalizedRoute = normalizeSafeRoute(rawRoute) ?: continue

            if (seenIds.add(itemId)) {
                validated.add(
                    AppSearchIndexItem(
                        id = itemId,
                        kind = kind,
                        title = title,
                        route = normalizedRoute,
                    ),
                )
            }
        }

        val budgeted = trimItemsToPayloadBudget(serverId = serverId, items = validated)
        return AppSearchSyncRequest(serverId = serverId, items = budgeted)
    }

    private fun JsonObject.stringField(key: String): String? {
        val el = this[key] as? JsonPrimitive ?: return null
        if (!el.isString) return null
        return el.contentOrNull
    }

    /**
     * Sanitizes user-typed query input for AndroidX AppSearch `LocalStorage` prefix search:
     * removes unpaired UTF-16 surrogates, control chars, and AppSearch query syntax operators
     * so arbitrary user input never throws query parse errors, collapsing whitespace and
     * applying surrogate-safe truncation to [AppSearchLimits.MAX_TITLE_LENGTH] code points.
     */
    fun sanitizeSearchQuery(rawQuery: String): String {
        if (rawQuery.isBlank()) return ""
        val cleaned = StringBuilder(rawQuery.length)
        var i = 0
        var prevSpace = true
        while (i < rawQuery.length) {
            val ch = rawQuery[i]
            val cp: Int
            val step: Int
            if (Character.isHighSurrogate(ch)) {
                if (i + 1 < rawQuery.length && Character.isLowSurrogate(rawQuery[i + 1])) {
                    cp = Character.toCodePoint(ch, rawQuery[i + 1])
                    step = 2
                } else {
                    i += 1
                    continue
                }
            } else if (Character.isLowSurrogate(ch)) {
                i += 1
                continue
            } else {
                cp = ch.code
                step = 1
            }

            val isSeparator = Character.isWhitespace(cp) ||
                Character.isISOControl(cp) ||
                (cp < 128 && isQuerySyntaxOperator(cp.toChar()))
            if (isSeparator) {
                if (!prevSpace) {
                    cleaned.append(' ')
                    prevSpace = true
                }
            } else {
                cleaned.appendCodePoint(cp)
                prevSpace = false
            }
            i += step
        }
        return truncateSafeUnicode(cleaned.toString().trim(), AppSearchLimits.MAX_TITLE_LENGTH)
    }

    private fun isQuerySyntaxOperator(c: Char): Boolean = when (c) {
        '"', '\'', '(', ')', ':', '-', '*', '\\', '/', '^', '[', ']', '{', '}', '~', '!', '&', '|' -> true
        else -> false
    }
}

/** A single sanitized local-only AppSearch result paired with its validated owning server ID. */
data class AppSearchSearchHit(
    val serverId: String,
    val item: AppSearchIndexItem,
)

/**
 * Pure-JVM mapper converting sanitized local-only AppSearch hits (`{ id, kind, title, route }`
 * + owning `serverId`) into [CommandPaletteItem] entries for in-app Quick Search (`Ctrl+K`).
 *
 * Security invariants:
 * - Fail-closed: returns empty immediately whenever `!isEnabled || isLocked`.
 * - Drops any hit whose owning `serverId` is no longer in saved [profiles].
 * - Re-validates `title` (rejecting secrets/control chars/oversized values) and `route`
 *   (strict `#/...` safe routes without sensitive query params).
 * - Deduplicates against live in-memory [existingItems] and never surfaces bodies or secrets.
 */
object AppSearchPaletteMapper {
    fun toCommandPaletteItems(
        hits: List<AppSearchSearchHit>,
        isEnabled: Boolean,
        isLocked: Boolean,
        activeServerId: String?,
        profiles: List<ServerProfile>,
        existingItems: List<CommandPaletteItem>,
        maxResults: Int = 25,
    ): List<CommandPaletteItem> {
        if (!isEnabled || isLocked || hits.isEmpty() || maxResults <= 0) return emptyList()

        val profilesByLowerId = LinkedHashMap<String, ServerProfile>(profiles.size)
        for (profile in profiles) {
            profilesByLowerId[profile.id.lowercase()] = profile
        }
        val normalizedActiveId = activeServerId?.trim()?.lowercase()

        val existingServerIds = HashSet<String>()
        val existingRouteKeys = HashSet<String>()
        for (existing in existingItems) {
            val serverKey = (existing.serverProfileId ?: normalizedActiveId)?.trim()?.lowercase()
            if (existing.kind == CommandPaletteItemKind.SERVER && !serverKey.isNullOrEmpty()) {
                existingServerIds.add(serverKey)
            }
            if (!serverKey.isNullOrEmpty() && existing.route.isNotBlank()) {
                existingRouteKeys.add("$serverKey|${existing.route}")
            }
        }

        val mapped = ArrayList<CommandPaletteItem>(minOf(hits.size, maxResults))
        val seenRouteKeys = HashSet<String>(hits.size)
        val showServerSuffix = profiles.size > 1

        for (hit in hits) {
            if (mapped.size >= maxResults) break
            val serverKey = hit.serverId.trim().lowercase()
            if (!AppSearchRequestValidator.isValidServerId(serverKey)) continue
            val ownerProfile = profilesByLowerId[serverKey] ?: continue

            val safeTitle = try {
                AppSearchRequestValidator.normalizeTitle(hit.item.title)
            } catch (_: BridgeMessageError) {
                continue
            }
            val safeRoute = AppSearchRequestValidator.normalizeSafeRoute(hit.item.route) ?: continue

            if (hit.item.kind == AppSearchItemKind.SERVER) {
                if (serverKey in existingServerIds || serverKey == normalizedActiveId) continue
            }

            val routeKey = "$serverKey|$safeRoute"
            if (routeKey in existingRouteKeys || !seenRouteKeys.add(routeKey)) continue

            val isCrossServer = normalizedActiveId == null || serverKey != normalizedActiveId
            val safeOwnerName = AppSearchRequestValidator.sanitizeTitleForIndex(ownerProfile.name)
            val kindLabel = when (hit.item.kind) {
                AppSearchItemKind.SERVER -> "Indexed Server"
                AppSearchItemKind.NOTE -> "Indexed Note"
                AppSearchItemKind.PROJECT -> "Indexed Project"
                AppSearchItemKind.WORKSPACE -> "Indexed Workspace"
            }
            val subtitle = if (
                (isCrossServer || showServerSuffix) &&
                safeOwnerName != null &&
                hit.item.kind != AppSearchItemKind.SERVER
            ) {
                "$kindLabel · $safeOwnerName"
            } else {
                kindLabel
            }
            val paletteKind = when (hit.item.kind) {
                AppSearchItemKind.SERVER -> CommandPaletteItemKind.SERVER
                AppSearchItemKind.NOTE -> CommandPaletteItemKind.NOTE
                AppSearchItemKind.PROJECT -> CommandPaletteItemKind.HOST
                AppSearchItemKind.WORKSPACE -> CommandPaletteItemKind.HOST
            }

            mapped.add(
                CommandPaletteItem(
                    id = "appsearch:$serverKey:${hit.item.id}",
                    kind = paletteKind,
                    title = safeTitle,
                    subtitle = subtitle,
                    route = safeRoute,
                    serverProfileId = if (isCrossServer || hit.item.kind == AppSearchItemKind.SERVER) {
                        ownerProfile.id
                    } else {
                        null
                    },
                ),
            )
        }

        return mapped
    }
}

/** Single buffered per-server [AppSearchSyncRequest] drained when AppSearch becomes ready. */
data class AppSearchPendingFlush(
    val serverId: String,
    val request: AppSearchSyncRequest,
)

/** Result of toggling opt-in local AppSearch indexing in [AppSearchSyncState]. */
data class AppSearchToggleTransition(
    val shouldWipeAll: Boolean,
    val flushed: List<AppSearchPendingFlush>,
    val shouldRequestWebResync: Boolean,
)

/** Result of an App Lock state transition in [AppSearchSyncState]. */
data class AppSearchLockTransition(
    val shouldSyncServerProfiles: Boolean,
    val flushed: List<AppSearchPendingFlush>,
    val shouldRequestWebResync: Boolean,
)

/**
 * Pure-JVM, strictly in-memory state machine governing opt-in local Android AppSearch
 * indexing (OFF by default), App Lock deferral, bounded latest-wins pending sync
 * buffering (never persisted), and logout / toggle-off / server-switch / deletion wipes.
 */
class AppSearchSyncState(
    initialEnabled: Boolean = false,
    initialLocked: Boolean = false,
) {
    var isEnabled: Boolean = initialEnabled
        private set

    var isLocked: Boolean = initialLocked
        private set

    private val loggedOutServers = LinkedHashSet<String>()
    private val pendingByServer = LinkedHashMap<String, AppSearchSyncRequest>()

    val loggedOutServerIds: Set<String>
        get() = loggedOutServers.toSet()

    val pendingServerCount: Int
        get() = pendingByServer.size

    fun pendingRequest(serverId: String): AppSearchSyncRequest? =
        pendingByServer[serverId.trim().lowercase()]

    /**
     * True iff saved server display names or items may be indexed for [serverId] right now.
     * Enforces opt-in toggle, App Lock, and per-server logout state.
     */
    fun canIndexServerProfile(serverId: String): Boolean {
        val key = serverId.trim().lowercase()
        return isEnabled && !isLocked && key !in loggedOutServers
    }

    /**
     * Handles an incoming validated `syncSpotlightItems` message from the web app.
     *
     * - Returns the request to index immediately when enabled, unlocked, and not logged out.
     * - Buffers strictly in memory and returns `null` when disabled or locked.
     * - Drops without buffering when the server is logged out.
     */
    fun receiveWebSync(
        request: AppSearchSyncRequest,
        serverId: String,
    ): AppSearchSyncRequest? {
        val key = serverId.trim().lowercase()
        if (key in loggedOutServers) return null
        if (isEnabled && !isLocked) {
            pendingByServer.remove(key)
            return request
        }
        storePending(request, key)
        return null
    }

    /**
     * Buffers a `syncSpotlightItems` request deferred by [AppLockPolicy] while locked.
     * Never indexes immediately, and drops the request if the server is logged out.
     */
    fun deferWebSync(
        request: AppSearchSyncRequest,
        serverId: String,
    ) {
        val key = serverId.trim().lowercase()
        if (key in loggedOutServers) return
        storePending(request, key)
    }

    /**
     * Applies an opt-in toggle change.
     *
     * - Disabling clears every buffered pending request and signals an immediate full wipe.
     * - Enabling while locked keeps pending requests buffered until unlock (zero indexing).
     * - Enabling while unlocked drains buffered requests and signals a web resync event.
     */
    fun setEnabled(
        enabled: Boolean,
        isLockedOverride: Boolean? = null,
    ): AppSearchToggleTransition {
        if (isLockedOverride != null) {
            isLocked = isLockedOverride
        }
        isEnabled = enabled
        if (!enabled) {
            pendingByServer.clear()
            return AppSearchToggleTransition(
                shouldWipeAll = true,
                flushed = emptyList(),
                shouldRequestWebResync = false,
            )
        }
        if (isLocked) {
            return AppSearchToggleTransition(
                shouldWipeAll = false,
                flushed = emptyList(),
                shouldRequestWebResync = false,
            )
        }
        val flushed = drainPending()
        return AppSearchToggleTransition(
            shouldWipeAll = false,
            flushed = flushed,
            shouldRequestWebResync = true,
        )
    }

    /**
     * Applies an App Lock state transition.
     *
     * Never indexes while locked; on unlock when enabled, drains buffered requests
     * and signals server-profile sync + web resync.
     */
    fun setLocked(locked: Boolean): AppSearchLockTransition {
        val wasLocked = isLocked
        isLocked = locked
        if (locked || !isEnabled) {
            return AppSearchLockTransition(
                shouldSyncServerProfiles = false,
                flushed = emptyList(),
                shouldRequestWebResync = false,
            )
        }
        val flushed = drainPending()
        val shouldResync = wasLocked || flushed.isNotEmpty()
        return AppSearchLockTransition(
            shouldSyncServerProfiles = true,
            flushed = flushed,
            shouldRequestWebResync = shouldResync,
        )
    }

    /** Marks a server authenticated again and returns whether its profile may be indexed now. */
    fun handleLogin(serverId: String): Boolean {
        val key = serverId.trim().lowercase()
        loggedOutServers.remove(key)
        return canIndexServerProfile(key)
    }

    /** Marks a server logged out and clears any buffered pending sync for it. */
    fun handleLogout(serverId: String) {
        val key = serverId.trim().lowercase()
        loggedOutServers.add(key)
        pendingByServer.remove(key)
    }

    /** Clears any buffered pending sync belonging to a server being switched away from. */
    fun handleServerSwitched(fromServerId: String) {
        pendingByServer.remove(fromServerId.trim().lowercase())
    }

    /** Clears buffered pending sync and logout bookkeeping for a deleted server. */
    fun handleServerDeleted(serverId: String) {
        val key = serverId.trim().lowercase()
        loggedOutServers.remove(key)
        pendingByServer.remove(key)
    }

    private fun storePending(request: AppSearchSyncRequest, normalizedKey: String) {
        // Re-insert so insertion order reflects recency (latest-wins LRU eviction).
        pendingByServer.remove(normalizedKey)
        pendingByServer[normalizedKey] = request
        while (pendingByServer.size > AppSearchLimits.MAX_BUFFERED_SERVERS) {
            val oldestKey = pendingByServer.keys.first()
            pendingByServer.remove(oldestKey)
        }
    }

    private fun drainPending(): List<AppSearchPendingFlush> {
        val result = ArrayList<AppSearchPendingFlush>(pendingByServer.size)
        for ((key, request) in pendingByServer) {
            if (key !in loggedOutServers) {
                result.add(AppSearchPendingFlush(serverId = key, request = request))
            }
        }
        pendingByServer.clear()
        return result
    }
}
