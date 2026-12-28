package com.shifamily.pocketagent.core

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put
import java.text.Normalizer

/**
 * Hard privacy and memory bounds for the native Compose `Ctrl+K` Command Palette (`PA-379`).
 *
 * The command palette index lives strictly in memory (never written to disk,
 * SharedPreferences, or backups) and carries only non-sensitive titles,
 * closed-enum kinds, optional short labels, and opaque `#/...` hash routes.
 */
object CommandPaletteLimits {
    const val MAX_SERVER_ID_LENGTH: Int = 128
    const val MAX_ITEM_ID_LENGTH: Int = 128
    const val MAX_TITLE_LENGTH: Int = 120
    const val MAX_SUBTITLE_LENGTH: Int = 80
    const val MAX_ROUTE_LENGTH: Int = 512
    const val MAX_ITEMS_PER_SYNC: Int = 150
    const val MAX_PAYLOAD_BYTES: Int = 64 * 1024
    const val MAX_BUFFERED_SERVERS: Int = 16
    const val MAX_DISPLAYED_RESULTS: Int = 40
    const val MAX_QUERY_LENGTH: Int = 120
}

/**
 * Closed set of entity kinds supported by `syncCommandPaletteIndex` and
 * the native Compose `Ctrl+K` Command Palette.
 */
@Serializable
enum class CommandPaletteItemKind(
    val wireValue: String,
    val displayLabel: String,
    /** Base tie-break priority when fuzzy match scores are equal (lower = earlier). */
    val defaultPriority: Int,
) {
    @SerialName("server")
    SERVER("server", "Server", 1),

    @SerialName("host")
    HOST("host", "Host", 2),

    @SerialName("session")
    SESSION("session", "Session", 3),

    @SerialName("note")
    NOTE("note", "Note", 4),

    @SerialName("agent")
    AGENT("agent", "Pocket Agent", 5),

    @SerialName("action")
    ACTION("action", "Action", 0);

    companion object {
        fun fromWire(value: String?): CommandPaletteItemKind? =
            entries.firstOrNull { it.wireValue == value }
    }
}

/** Native quick actions built directly into the Compose `Ctrl+K` Command Palette. */
@Serializable
enum class CommandPaletteBuiltInAction(
    val wireValue: String,
    val title: String,
    val subtitle: String,
    val supportsOpenInNewWindow: Boolean,
) {
    @SerialName("global-search")
    GLOBAL_SEARCH(
        wireValue = "global-search",
        title = "Search all transcripts & notes…",
        subtitle = "Full-text search Fleet chat transcripts & Notes vaults (Ctrl+Shift+F)",
        supportsOpenInNewWindow = false,
    ),

    @SerialName("quick-capture")
    QUICK_CAPTURE(
        wireValue = "quick-capture",
        title = "Quick Capture",
        subtitle = "Capture a note, clip, or voice memo",
        supportsOpenInNewWindow = false,
    ),

    @SerialName("switch-server")
    SWITCH_SERVER(
        wireValue = "switch-server",
        title = "Switch Server",
        subtitle = "Switch PocketAgent server or settings",
        supportsOpenInNewWindow = false,
    ),

    @SerialName("new-window")
    NEW_WINDOW(
        wireValue = "new-window",
        title = "New Adjacent Window",
        subtitle = "Open another PocketAgent window side by side",
        supportsOpenInNewWindow = false,
    ),

    @SerialName("open-approvals")
    OPEN_APPROVALS(
        wireValue = "open-approvals",
        title = "Open Approvals",
        subtitle = "Review running agents and pending approvals",
        supportsOpenInNewWindow = true,
    ),

    @SerialName("open-offline-reader")
    OPEN_OFFLINE_READER(
        wireValue = "open-offline-reader",
        title = "Open Offline Reader",
        subtitle = "Read cached notes and study lessons offline",
        supportsOpenInNewWindow = false,
    );

    val itemId: String
        get() = "builtin:$wireValue"
}

/** Single validated, strictly non-sensitive command palette entry (title + opaque route only). */
@Serializable
data class CommandPaletteItem(
    val id: String,
    val kind: CommandPaletteItemKind,
    val title: String,
    val subtitle: String? = null,
    val route: String,
    /** Present only on natively synthesized built-in quick actions (never accepted over JS bridge). */
    val builtInAction: CommandPaletteBuiltInAction? = null,
    /** Present only on natively synthesized saved-server rows (never accepted over JS bridge). */
    val serverProfileId: String? = null,
) {
    val supportsOpenInNewWindow: Boolean
        get() = builtInAction?.supportsOpenInNewWindow ?: true
}

/** Validated `syncCommandPaletteIndex` bridge payload. */
@Serializable
data class CommandPaletteSyncRequest(
    val serverId: String,
    val items: List<CommandPaletteItem>,
)

/** Reason attached to `pocketagent:native-command-palette-resync`. */
@Serializable
enum class CommandPaletteResyncReason(val wireValue: String) {
    @SerialName("unlocked")
    UNLOCKED("unlocked"),

    @SerialName("opened")
    OPENED("opened");

    companion object {
        fun fromWire(value: String?): CommandPaletteResyncReason? =
            entries.firstOrNull { it.wireValue == value }
    }
}

/** Payload dispatched on `window` as `CustomEvent('pocketagent:native-command-palette-resync')`. */
@Serializable
data class CommandPaletteResyncEventPayload(
    val reason: CommandPaletteResyncReason,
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

/**
 * Strictly validates `syncCommandPaletteIndex` payloads.
 *
 * - Rejects envelope/structural violations: unexpected extra keys on the envelope or any item
 *   (preventing note bodies, transcripts, prompts, secrets, or terminal logs from crossing
 *   the bridge), invalid `serverId`, non-array `items`, `items.size > MAX_ITEMS_PER_SYNC`,
 *   or non-object item elements.
 * - Skips individual items whose values fail validation (invalid ID, unknown kind,
 *   empty/multi-line/control-char/unpaired-surrogate/oversized/secret-like title or subtitle,
 *   unsafe/oversized/sensitive-query route) per-entry rather than rejecting valid siblings.
 * - Enforces surrogate-safe Unicode truncation and the 64 KB UTF-8 JSON payload cap.
 */
object CommandPaletteRequestValidator {
    val ALLOWED_TOP_LEVEL_KEYS: Set<String> = setOf(
        "type",
        "serverId",
        "items",
    )

    val ALLOWED_ITEM_KEYS: Set<String> = setOf(
        "id",
        "kind",
        "title",
        "subtitle",
        "route",
    )

    fun isValidServerId(value: String): Boolean =
        AppSearchRequestValidator.isValidServerId(value)

    fun isValidItemId(value: String): Boolean {
        if (value.isEmpty() ||
            AppSearchRequestValidator.utf8ByteLength(value) > CommandPaletteLimits.MAX_ITEM_ID_LENGTH ||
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

    fun normalizeSingleLineText(raw: String, maxCodePoints: Int): String? {
        if (AppSearchRequestValidator.hasUnpairedSurrogate(raw)) return null
        if (raw.any { it == '\n' || it == '\r' || Character.isISOControl(it) }) return null
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return null
        if (trimmed.codePointCount(0, trimmed.length) > maxCodePoints) return null
        if (AppSearchRequestValidator.looksLikeSecret(trimmed)) return null
        return trimmed
    }

    /**
     * Collapses control chars, trims surrogate-safely to [maxCodePoints], and drops
     * empty or secret-like text. Used when constructing or budgeting palette items.
     */
    fun sanitizeSingleLineForBudget(raw: String, maxCodePoints: Int): String? {
        val collapsed = raw.replace(Regex("[\\r\\n\\t\\u0000-\\u001F\\u007F-\\u009F]+"), " ").trim()
        if (collapsed.isEmpty() || AppSearchRequestValidator.looksLikeSecret(collapsed)) return null
        val truncated = AppSearchRequestValidator.truncateSafeUnicode(collapsed, maxCodePoints).trim()
        if (truncated.isEmpty() || AppSearchRequestValidator.looksLikeSecret(truncated)) return null
        return truncated
    }

    fun normalizeRoute(raw: String): String? {
        val trimmed = raw.trim()
        if (trimmed.isEmpty() ||
            AppSearchRequestValidator.hasUnpairedSurrogate(trimmed) ||
            trimmed.length > CommandPaletteLimits.MAX_ROUTE_LENGTH ||
            AppSearchRequestValidator.utf8ByteLength(trimmed) > CommandPaletteLimits.MAX_ROUTE_LENGTH
        ) {
            return null
        }
        val normalized = DeepLinkRouter.normalizeHashRoute(trimmed) ?: return null
        if (normalized.length > CommandPaletteLimits.MAX_ROUTE_LENGTH ||
            AppSearchRequestValidator.utf8ByteLength(normalized) > CommandPaletteLimits.MAX_ROUTE_LENGTH ||
            AppSearchRequestValidator.containsSensitiveQueryParameter(normalized)
        ) {
            return null
        }
        return normalized
    }

    /**
     * Sanitizes and trims [items] surrogate-safely so the serialized `syncCommandPaletteIndex`
     * wire JSON stays strictly within [maxPayloadBytes] (default 64 KB UTF-8) and
     * [CommandPaletteLimits.MAX_ITEMS_PER_SYNC].
     */
    fun trimItemsToPayloadBudget(
        serverId: String,
        items: List<CommandPaletteItem>,
        maxPayloadBytes: Int = CommandPaletteLimits.MAX_PAYLOAD_BYTES,
    ): List<CommandPaletteItem> {
        val cleanServerId = serverId.trim()
        if (!isValidServerId(cleanServerId)) return emptyList()

        val basePayload = buildJsonObject {
            put("type", BridgeMessageKind.SYNC_COMMAND_PALETTE_INDEX.wireType)
            put("serverId", cleanServerId)
            put("items", buildJsonArray {})
        }.toString()
        var usedBytes = AppSearchRequestValidator.utf8ByteLength(basePayload)
        if (usedBytes > maxPayloadBytes) return emptyList()

        val kept = ArrayList<CommandPaletteItem>(minOf(items.size, CommandPaletteLimits.MAX_ITEMS_PER_SYNC))
        val seenIds = HashSet<String>(items.size)
        for (rawItem in items) {
            if (kept.size >= CommandPaletteLimits.MAX_ITEMS_PER_SYNC) break
            val itemId = rawItem.id.trim()
            if (!isValidItemId(itemId) || itemId in seenIds) continue
            val cleanTitle = sanitizeSingleLineForBudget(rawItem.title, CommandPaletteLimits.MAX_TITLE_LENGTH)
                ?: continue
            val cleanSubtitle = rawItem.subtitle?.let { sub ->
                val trimmed = sub.trim()
                if (trimmed.isEmpty()) {
                    null
                } else {
                    sanitizeSingleLineForBudget(trimmed, CommandPaletteLimits.MAX_SUBTITLE_LENGTH)
                        ?: return@let INVALID_SUBTITLE_SENTINEL
                }
            }
            if (cleanSubtitle === INVALID_SUBTITLE_SENTINEL) continue
            val cleanRoute = normalizeRoute(rawItem.route) ?: continue

            val itemJson = buildJsonObject {
                put("id", itemId)
                put("kind", rawItem.kind.wireValue)
                put("title", cleanTitle)
                if (cleanSubtitle != null) {
                    put("subtitle", cleanSubtitle)
                }
                put("route", cleanRoute)
            }.toString()
            val entryBytes = AppSearchRequestValidator.utf8ByteLength(itemJson) + if (kept.isNotEmpty()) 1 else 0
            if (usedBytes + entryBytes > maxPayloadBytes) break

            seenIds.add(itemId)
            kept.add(
                CommandPaletteItem(
                    id = itemId,
                    kind = rawItem.kind,
                    title = cleanTitle,
                    subtitle = cleanSubtitle,
                    route = cleanRoute,
                ),
            )
            usedBytes += entryBytes
        }
        return kept
    }

    fun decodeRequest(obj: JsonObject): CommandPaletteSyncRequest {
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
        if (rawItems.size > CommandPaletteLimits.MAX_ITEMS_PER_SYNC) {
            throw BridgeMessageError.InvalidField("items")
        }

        val validated = ArrayList<CommandPaletteItem>(rawItems.size)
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
            val kind = CommandPaletteItemKind.fromWire(rawKind) ?: continue

            val rawTitle = itemObj.stringField("title") ?: continue
            val title = normalizeSingleLineText(rawTitle, CommandPaletteLimits.MAX_TITLE_LENGTH) ?: continue

            val subtitle: String? = if ("subtitle" in itemObj && itemObj["subtitle"] !is JsonNull) {
                val subStr = itemObj.stringField("subtitle") ?: continue
                val trimmedSub = subStr.trim()
                if (trimmedSub.isEmpty()) {
                    null
                } else {
                    normalizeSingleLineText(trimmedSub, CommandPaletteLimits.MAX_SUBTITLE_LENGTH) ?: continue
                }
            } else {
                null
            }

            val rawRoute = itemObj.stringField("route") ?: continue
            val route = normalizeRoute(rawRoute) ?: continue

            if (seenIds.add(itemId)) {
                validated.add(
                    CommandPaletteItem(
                        id = itemId,
                        kind = kind,
                        title = title,
                        subtitle = subtitle,
                        route = route,
                    ),
                )
            }
        }

        val budgeted = trimItemsToPayloadBudget(serverId = serverId, items = validated)
        return CommandPaletteSyncRequest(serverId = serverId, items = budgeted)
    }

    private const val INVALID_SUBTITLE_SENTINEL = "\u0000__invalid_subtitle__"

    private fun JsonObject.stringField(key: String): String? {
        val el = this[key] as? JsonPrimitive ?: return null
        if (!el.isString) return null
        return el.contentOrNull
    }
}

/** Ranked fuzzy search match for a [CommandPaletteItem]. */
data class CommandPaletteScoredItem(
    val item: CommandPaletteItem,
    val score: Int,
)

/**
 * Deterministic, case- and diacritic-insensitive fuzzy matcher and ranker for
 * the native Compose `Ctrl+K` Command Palette.
 */
object CommandPaletteFuzzyMatcher {
    private val combiningMarksRegex = Regex("\\p{M}+")

    /**
     * Ranks [items] against [rawQuery], returning at most [limit] results.
     *
     * - Empty queries return items in their input order capped at [limit].
     * - Non-empty queries support multi-token queries (every whitespace-separated token must
     *   match either title, subtitle, or kind label) and prefer exact title > title prefix >
     *   word-boundary/acronym > contiguous substring > ordered fuzzy subsequence > subtitle/kind.
     */
    fun rank(
        items: List<CommandPaletteItem>,
        rawQuery: String,
        limit: Int = CommandPaletteLimits.MAX_DISPLAYED_RESULTS,
    ): List<CommandPaletteScoredItem> {
        if (limit <= 0 || items.isEmpty()) return emptyList()

        val boundedQuery = AppSearchRequestValidator.truncateSafeUnicode(
            rawQuery,
            CommandPaletteLimits.MAX_QUERY_LENGTH,
        )
        val normalizedQuery = fold(boundedQuery).trim()
        if (normalizedQuery.isEmpty()) {
            return items.take(limit).mapIndexed { idx, item ->
                CommandPaletteScoredItem(item = item, score = maxOf(1, 10_000 - idx))
            }
        }

        val tokens = normalizedQuery.split(Regex("\\s+")).filter { it.isNotEmpty() }
        if (tokens.isEmpty()) {
            return items.take(limit).mapIndexed { idx, item ->
                CommandPaletteScoredItem(item = item, score = maxOf(1, 10_000 - idx))
            }
        }

        val scored = ArrayList<ScoredWithIndex>(minOf(items.size, limit))
        items.forEachIndexed { index, item ->
            val totalScore = scoreItem(item, fullQuery = normalizedQuery, tokens = tokens)
            if (totalScore != null) {
                scored.add(ScoredWithIndex(CommandPaletteScoredItem(item, totalScore), index))
            }
        }

        scored.sortWith(
            Comparator { lhs, rhs ->
                if (lhs.entry.score != rhs.entry.score) {
                    return@Comparator rhs.entry.score.compareTo(lhs.entry.score)
                }
                if (lhs.entry.item.kind.defaultPriority != rhs.entry.item.kind.defaultPriority) {
                    return@Comparator lhs.entry.item.kind.defaultPriority.compareTo(rhs.entry.item.kind.defaultPriority)
                }
                if (lhs.entry.item.title.length != rhs.entry.item.title.length) {
                    return@Comparator lhs.entry.item.title.length.compareTo(rhs.entry.item.title.length)
                }
                if (lhs.originalIndex != rhs.originalIndex) {
                    return@Comparator lhs.originalIndex.compareTo(rhs.originalIndex)
                }
                lhs.entry.item.title.compareTo(rhs.entry.item.title, ignoreCase = true)
            },
        )

        return scored.take(limit).map { it.entry }
    }

    private data class ScoredWithIndex(
        val entry: CommandPaletteScoredItem,
        val originalIndex: Int,
    )

    private fun scoreItem(
        item: CommandPaletteItem,
        fullQuery: String,
        tokens: List<String>,
    ): Int? {
        val titleFolded = fold(item.title)
        val subtitleFolded = item.subtitle?.let { fold(it) }.orEmpty()
        val kindFolded = fold(item.kind.displayLabel)

        var total = 0
        for (token in tokens) {
            val titleScore = scoreField(token = token, field = titleFolded, weightMultiplier = 3)
            val subtitleScore = if (subtitleFolded.isEmpty()) {
                null
            } else {
                scoreField(token = token, field = subtitleFolded, weightMultiplier = 1)
            }
            val kindScore = scoreField(token = token, field = kindFolded, weightMultiplier = 1)
            val bestTokenScore = listOfNotNull(titleScore, subtitleScore, kindScore).maxOrNull()
                ?: return null
            total += bestTokenScore
        }

        // Whole-query bonuses on title for crisp top-1 ranking.
        when {
            titleFolded == fullQuery -> total += 5_000
            titleFolded.startsWith(fullQuery) -> total += 2_500
            tokens.size > 1 && titleFolded.contains(fullQuery) -> total += 1_200
        }

        return total
    }

    private fun scoreField(
        token: String,
        field: String,
        weightMultiplier: Int,
    ): Int? {
        if (token.isEmpty() || field.isEmpty()) return null

        if (field == token) {
            return 1_000 * weightMultiplier
        }
        if (field.startsWith(token)) {
            val tightness = maxOf(0, 120 - (field.length - token.length))
            return (720 + tightness) * weightMultiplier
        }
        val matchIdx = field.indexOf(token)
        if (matchIdx >= 0) {
            val isWordBoundary = matchIdx == 0 || isSeparator(field[matchIdx - 1])
            val base = if (isWordBoundary) 560 else 400
            val positionBonus = maxOf(0, 80 - minOf(matchIdx, 80))
            return (base + positionBonus) * weightMultiplier
        }

        // Acronym / ordered fuzzy subsequence matching.
        var tIdx = 0
        var runLength = 0
        var boundaryHits = 0
        var consecutiveBonus = 0
        var firstMatchPos = -1
        var lastMatchPos = -1

        for (fIdx in field.indices) {
            if (tIdx >= token.length) break
            if (field[fIdx] == token[tIdx]) {
                if (firstMatchPos == -1) firstMatchPos = fIdx
                val atBoundary = fIdx == 0 || isSeparator(field[fIdx - 1])
                if (atBoundary) {
                    boundaryHits += 1
                }
                if (lastMatchPos == fIdx - 1) {
                    runLength += 1
                    consecutiveBonus += 25 * runLength
                } else {
                    runLength = 1
                }
                lastMatchPos = fIdx
                tIdx += 1
            }
        }

        if (tIdx != token.length) return null

        val span = maxOf(1, lastMatchPos - firstMatchPos + 1)
        val densityPenalty = maxOf(0, (span - token.length) * 4)
        val earlyBonus = maxOf(0, 40 - minOf(firstMatchPos, 40))
        val rawScore = maxOf(
            10,
            180 + (boundaryHits * 45) + consecutiveBonus + earlyBonus - densityPenalty,
        )
        return rawScore * weightMultiplier
    }

    private fun isSeparator(ch: Char): Boolean =
        ch.isWhitespace() || ch == '-' || ch == '_' || ch == '/' || ch == '.' || ch == ':' || ch == '(' || ch == '['

    private fun fold(text: String): String {
        val decomposed = Normalizer.normalize(text, Normalizer.Form.NFD)
        return combiningMarksRegex.replace(decomposed, "").lowercase()
    }
}

/**
 * Strictly in-memory state machine governing per-server command palette items,
 * App Lock deferral (never exposed while locked), and immediate wipe on logout,
 * server switch, or server deletion.
 */
class CommandPaletteIndexState(
    initialLocked: Boolean = false,
) {
    var isLocked: Boolean = initialLocked
        private set

    private val loggedOutServers = LinkedHashSet<String>()
    private val activeItemsByServer = LinkedHashMap<String, List<CommandPaletteItem>>()
    private val pendingByServer = LinkedHashMap<String, CommandPaletteSyncRequest>()

    val loggedOutServerIds: Set<String>
        get() = loggedOutServers.toSet()

    val pendingServerCount: Int
        get() = pendingByServer.size

    fun pendingRequest(serverId: String): CommandPaletteSyncRequest? =
        pendingByServer[serverId.trim().lowercase()]

    /** Returns active web-synced items for [serverId], or `emptyList()` whenever locked or logged out. */
    fun visibleItems(serverId: String?): List<CommandPaletteItem> {
        if (isLocked || serverId.isNullOrBlank()) return emptyList()
        val key = serverId.trim().lowercase()
        if (key in loggedOutServers) return emptyList()
        return activeItemsByServer[key].orEmpty()
    }

    /**
     * Applies an incoming validated `syncCommandPaletteIndex` payload.
     *
     * - When unlocked and authenticated: stores immediately in memory.
     * - When locked: buffers latest-wins strictly in memory (never visible while locked).
     * - When logged out: drops without buffering.
     */
    fun receiveSync(request: CommandPaletteSyncRequest, serverId: String): Boolean {
        val key = serverId.trim().lowercase()
        if (key in loggedOutServers) return false

        val boundedItems = request.items.take(CommandPaletteLimits.MAX_ITEMS_PER_SYNC)
        val boundedReq = CommandPaletteSyncRequest(serverId = key, items = boundedItems)

        if (isLocked) {
            storePending(boundedReq, key)
            return false
        }
        pendingByServer.remove(key)
        storeActive(boundedItems, key)
        return true
    }

    /** Explicitly buffers a request deferred by [AppLockPolicy] while locked. */
    fun deferSync(request: CommandPaletteSyncRequest, serverId: String) {
        val key = serverId.trim().lowercase()
        if (key in loggedOutServers) return
        val boundedItems = request.items.take(CommandPaletteLimits.MAX_ITEMS_PER_SYNC)
        storePending(CommandPaletteSyncRequest(serverId = key, items = boundedItems), key)
    }

    /**
     * Updates lock state. Never exposes items while locked; on unlock, drains buffered
     * latest-wins syncs into memory and returns whether the web app should be asked to resync.
     */
    fun setLocked(locked: Boolean): Boolean {
        val wasLocked = isLocked
        isLocked = locked
        if (locked) return false
        val hadPending = pendingByServer.isNotEmpty()
        drainPending()
        return wasLocked || hadPending
    }

    fun handleLogin(serverId: String) {
        loggedOutServers.remove(serverId.trim().lowercase())
    }

    /** Immediately clears both active items and deferred pending buffers for a logged-out server. */
    fun handleLogout(serverId: String) {
        val key = serverId.trim().lowercase()
        loggedOutServers.add(key)
        activeItemsByServer.remove(key)
        pendingByServer.remove(key)
    }

    /** Immediately clears active items and pending buffers for a server being switched away from. */
    fun handleServerSwitched(fromServerId: String) {
        val key = fromServerId.trim().lowercase()
        activeItemsByServer.remove(key)
        pendingByServer.remove(key)
    }

    /** Immediately clears active items, pending buffers, and logout bookkeeping for a deleted server. */
    fun handleServerDeleted(serverId: String) {
        val key = serverId.trim().lowercase()
        loggedOutServers.remove(key)
        activeItemsByServer.remove(key)
        pendingByServer.remove(key)
    }

    fun clearAll() {
        activeItemsByServer.clear()
        pendingByServer.clear()
    }

    private fun storeActive(items: List<CommandPaletteItem>, normalizedKey: String) {
        activeItemsByServer.remove(normalizedKey)
        activeItemsByServer[normalizedKey] = items
        while (activeItemsByServer.size > CommandPaletteLimits.MAX_BUFFERED_SERVERS) {
            val oldest = activeItemsByServer.keys.first()
            activeItemsByServer.remove(oldest)
        }
    }

    private fun storePending(request: CommandPaletteSyncRequest, normalizedKey: String) {
        pendingByServer.remove(normalizedKey)
        pendingByServer[normalizedKey] = request
        while (pendingByServer.size > CommandPaletteLimits.MAX_BUFFERED_SERVERS) {
            val oldest = pendingByServer.keys.first()
            pendingByServer.remove(oldest)
        }
    }

    private fun drainPending() {
        for ((key, req) in pendingByServer) {
            if (key in loggedOutServers) continue
            storeActive(req.items, key)
        }
        pendingByServer.clear()
    }
}
