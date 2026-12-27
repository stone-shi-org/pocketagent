package com.shifamily.pocketagent.core

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import java.net.URLEncoder
import java.util.Locale

// ---- Non-Sensitive In-Memory Entity Cache for Dynamic Android Shortcuts & App Actions (PA-389) ----

/** Closed set of PocketAgent object kinds exposed via dynamic App Shortcuts & App Actions pickers. */
@Serializable
enum class PocketAgentEntityKind(
    val wireValue: String,
    val displayName: String,
) {
    @SerialName("host")
    HOST("host", "Host"),

    @SerialName("pocket-agent")
    POCKET_AGENT("pocket-agent", "Pocket Agent"),

    @SerialName("notes-vault")
    NOTES_VAULT("notes-vault", "Notes Vault");
}

/** Hard caps for cached non-sensitive entity metadata (strictly IDs, display names, and kinds). */
object PocketAgentEntityLimits {
    const val MAX_ID_UTF8_BYTES: Int = 128
    const val MAX_DISPLAY_NAME_CODE_POINTS: Int = 120
    const val MAX_HOSTS: Int = 64
    const val MAX_BOTS: Int = 128
    const val MAX_VAULTS: Int = 128
    const val MAX_HUB_HOSTS_TO_PROBE: Int = 16
    const val MAX_DYNAMIC_SHORTCUTS: Int = 4
}

/**
 * Encodes and decodes globally unique composite entity IDs so multi-host Hubs never
 * collide when two hosts share a default workspace or vault ID.
 */
object PocketAgentEntityIdCodec {
    const val SEPARATOR: String = "::"

    fun encode(hostId: String?, itemId: String): String =
        if (hostId.isNullOrEmpty()) itemId else "$hostId$SEPARATOR$itemId"

    fun decode(compositeId: String): Pair<String?, String> {
        val idx = compositeId.indexOf(SEPARATOR)
        if (idx <= 0 || idx + SEPARATOR.length >= compositeId.length) {
            return null to compositeId
        }
        return compositeId.substring(0, idx) to compositeId.substring(idx + SEPARATOR.length)
    }
}

/**
 * Strict sanitizer guaranteeing cached entity metadata holds ONLY valid IDs,
 * single-line non-secret display names, and closed kinds — never prompts,
 * transcripts, note bodies, or credentials.
 */
object PocketAgentEntitySanitizer {
    fun sanitizeId(raw: String?): String? {
        if (raw == null) return null
        val trimmed = raw.trim()
        if (trimmed.isEmpty() ||
            trimmed.toByteArray(Charsets.UTF_8).size > PocketAgentEntityLimits.MAX_ID_UTF8_BYTES ||
            trimmed == "." ||
            trimmed == ".." ||
            trimmed.contains("..") ||
            trimmed.contains('/') ||
            trimmed.contains('\\') ||
            trimmed.contains('?') ||
            trimmed.contains('#') ||
            trimmed.any { Character.isISOControl(it.code) || it == '\n' || it == '\r' }
        ) {
            return null
        }
        return trimmed
    }

    fun sanitizeDisplayName(raw: String?): String? {
        if (raw == null) return null
        val singleLine = raw.replace('\r', ' ').replace('\n', ' ')
        val sb = StringBuilder(singleLine.length)
        var i = 0
        while (i < singleLine.length) {
            val cp = singleLine.codePointAt(i)
            val step = Character.charCount(cp)
            if (!Character.isISOControl(cp) && cp !in 0xD800..0xDFFF) {
                sb.appendCodePoint(cp)
            }
            i += step
        }
        val cleaned = sb.toString().trim()
        if (cleaned.isEmpty() || AppSearchRequestValidator.looksLikeSecret(cleaned)) {
            return null
        }
        return AppSearchRequestValidator.truncateSafeUnicode(
            cleaned,
            PocketAgentEntityLimits.MAX_DISPLAY_NAME_CODE_POINTS,
        ).trim().ifEmpty { null }
    }
}

/** Cached non-sensitive Hub host metadata (`id`, `displayName`, `kind`, `isDefault`). */
@ConsistentCopyVisibility
data class CachedHostEntityRecord private constructor(
    val id: String,
    val displayName: String,
    val kind: PocketAgentEntityKind,
    val isDefault: Boolean,
) {
    companion object {
        fun create(
            id: String,
            displayName: String,
            isDefault: Boolean = false,
        ): CachedHostEntityRecord? {
            val cleanId = PocketAgentEntitySanitizer.sanitizeId(id) ?: return null
            val cleanName = PocketAgentEntitySanitizer.sanitizeDisplayName(displayName) ?: return null
            return CachedHostEntityRecord(
                id = cleanId,
                displayName = cleanName,
                kind = PocketAgentEntityKind.HOST,
                isDefault = isDefault,
            )
        }
    }
}

/** Cached non-sensitive Pocket Agent metadata (`id`, `workspaceId`, `displayName`, `kind`, optional host). */
@ConsistentCopyVisibility
data class CachedBotEntityRecord private constructor(
    val id: String,
    val workspaceId: String,
    val displayName: String,
    val kind: PocketAgentEntityKind,
    val hostId: String?,
    val hostLabel: String?,
    val isDefault: Boolean,
) {
    companion object {
        fun create(
            workspaceId: String,
            displayName: String,
            hostId: String? = null,
            hostLabel: String? = null,
            isDefault: Boolean = false,
        ): CachedBotEntityRecord? {
            val cleanWs = PocketAgentEntitySanitizer.sanitizeId(workspaceId) ?: return null
            val cleanName = PocketAgentEntitySanitizer.sanitizeDisplayName(displayName) ?: return null
            val cleanHostId = PocketAgentEntitySanitizer.sanitizeId(hostId)
            val cleanHostLabel = if (cleanHostId != null) {
                PocketAgentEntitySanitizer.sanitizeDisplayName(hostLabel)
            } else {
                null
            }
            return CachedBotEntityRecord(
                id = PocketAgentEntityIdCodec.encode(cleanHostId, cleanWs),
                workspaceId = cleanWs,
                displayName = cleanName,
                kind = PocketAgentEntityKind.POCKET_AGENT,
                hostId = cleanHostId,
                hostLabel = cleanHostLabel,
                isDefault = isDefault,
            )
        }
    }
}

/** Cached non-sensitive Notes vault metadata (`id`, `vaultId`, `displayName`, `kind`, optional host). */
@ConsistentCopyVisibility
data class CachedVaultEntityRecord private constructor(
    val id: String,
    val vaultId: String,
    val displayName: String,
    val kind: PocketAgentEntityKind,
    val hostId: String?,
    val hostLabel: String?,
) {
    companion object {
        fun create(
            vaultId: String,
            displayName: String,
            hostId: String? = null,
            hostLabel: String? = null,
        ): CachedVaultEntityRecord? {
            val cleanVault = PocketAgentEntitySanitizer.sanitizeId(vaultId) ?: return null
            val cleanName = PocketAgentEntitySanitizer.sanitizeDisplayName(displayName) ?: return null
            val cleanHostId = PocketAgentEntitySanitizer.sanitizeId(hostId)
            val cleanHostLabel = if (cleanHostId != null) {
                PocketAgentEntitySanitizer.sanitizeDisplayName(hostLabel)
            } else {
                null
            }
            return CachedVaultEntityRecord(
                id = PocketAgentEntityIdCodec.encode(cleanHostId, cleanVault),
                vaultId = cleanVault,
                displayName = cleanName,
                kind = PocketAgentEntityKind.NOTES_VAULT,
                hostId = cleanHostId,
                hostLabel = cleanHostLabel,
            )
        }
    }
}

/**
 * Strictly in-memory, non-sensitive entity snapshot cached for the active server/Hub.
 * Never persisted to disk; wiped immediately on App Lock, logout, server switch, or deletion.
 */
data class PocketAgentEntitySnapshot(
    val profileId: String,
    val hosts: List<CachedHostEntityRecord> = emptyList(),
    val bots: List<CachedBotEntityRecord> = emptyList(),
    val vaults: List<CachedVaultEntityRecord> = emptyList(),
    val updatedAtEpochMs: Long = System.currentTimeMillis(),
) {
    val sanitizedHosts: List<CachedHostEntityRecord> =
        dedupById(hosts) { it.id }.take(PocketAgentEntityLimits.MAX_HOSTS)
    val sanitizedBots: List<CachedBotEntityRecord> =
        dedupById(bots) { it.id }.take(PocketAgentEntityLimits.MAX_BOTS)
    val sanitizedVaults: List<CachedVaultEntityRecord> =
        dedupById(vaults) { it.id }.take(PocketAgentEntityLimits.MAX_VAULTS)

    val isEmpty: Boolean
        get() = sanitizedHosts.isEmpty() && sanitizedBots.isEmpty() && sanitizedVaults.isEmpty()

    companion object {
        private fun <T> dedupById(items: List<T>, keyOf: (T) -> String): List<T> {
            val seen = HashSet<String>()
            val out = ArrayList<T>(items.size)
            for (item in items) {
                if (seen.add(keyOf(item))) {
                    out.add(item)
                }
            }
            return out
        }
    }
}

/**
 * Thread-safe strictly **in-memory** cache for non-sensitive Hosts, Pocket Agents, and Notes
 * Vaults metadata (`PA-389`).
 *
 * Security invariants:
 * - Zero disk/SharedPreferences/Auto-Backup persistence.
 * - Immediately wiped when App Lock engages (`setLocked(true)`), on logout, on server switch,
 *   or on server deletion.
 * - Refuses both reads and updates while locked (`!AppLockPolicy.allowsEntityQuery(isLocked)`).
 */
class PocketAgentEntityCache(initialLocked: Boolean = false) {
    private val lock = Any()
    private var locked: Boolean = initialLocked
    private val _snapshot = MutableStateFlow<PocketAgentEntitySnapshot?>(null)
    val snapshot: StateFlow<PocketAgentEntitySnapshot?> = _snapshot.asStateFlow()

    val isLocked: Boolean
        get() = synchronized(lock) { locked }

    /**
     * Updates App Lock state. Engaging lock (`isLocked == true`) wipes the in-memory
     * entity snapshot immediately so zero server/host/vault/agent names remain in RAM while locked.
     */
    fun setLocked(isLocked: Boolean) {
        synchronized(lock) {
            locked = isLocked
            if (isLocked) {
                _snapshot.value = null
            }
        }
    }

    /** Stores [snapshot] strictly when unlocked; refused silently while locked. */
    fun update(snapshot: PocketAgentEntitySnapshot): Boolean = synchronized(lock) {
        if (!AppLockPolicy.allowsEntityQuery(isLocked = locked)) {
            _snapshot.value = null
            return@synchronized false
        }
        val normalized = PocketAgentEntitySnapshot(
            profileId = snapshot.profileId,
            hosts = snapshot.sanitizedHosts,
            bots = snapshot.sanitizedBots,
            vaults = snapshot.sanitizedVaults,
            updatedAtEpochMs = snapshot.updatedAtEpochMs,
        )
        _snapshot.value = normalized
        true
    }

    /** Loads the active snapshot ONLY when unlocked and matching [activeProfileId]. */
    fun snapshotFor(activeProfileId: String): PocketAgentEntitySnapshot? = synchronized(lock) {
        if (!AppLockPolicy.allowsEntityQuery(isLocked = locked)) return@synchronized null
        val cur = _snapshot.value ?: return@synchronized null
        if (cur.profileId == activeProfileId) cur else null
    }

    /** Clears all cached entities immediately (logout, server switch, or all servers deleted). */
    fun clearAll() = synchronized(lock) {
        _snapshot.value = null
    }

    /** Clears cached entities belonging to [profileId] (server deleted or origin edited). */
    fun clearForProfile(profileId: String) = synchronized(lock) {
        if (_snapshot.value?.profileId == profileId) {
            _snapshot.value = null
        }
    }
}

// ---- Query & Matching Engine ----

/**
 * Pure-JVM lookup and ranking engine for Hosts, Pocket Agents, and Notes Vaults.
 * Enforces [AppLockPolicy.allowsEntityQuery], throwing [HeadlessClientError.AppLocked]
 * whenever App Lock is active, and scopes every lookup strictly to the active server profile.
 */
class PocketAgentEntityQueryEngine(
    private val cache: PocketAgentEntityCache,
    private val lockChecker: HeadlessAppLockChecker,
    private val activeProfileIdProvider: () -> String?,
) {
    // ---- Hosts ----

    @Throws(HeadlessClientError::class)
    fun hosts(identifiers: List<String>): List<CachedHostEntityRecord> {
        val snap = requireUnlockedSnapshot() ?: return emptyList()
        val byId = snap.sanitizedHosts.associateBy { it.id }
        return identifiers.mapNotNull { byId[it] }
    }

    @Throws(HeadlessClientError::class)
    fun matchingHosts(query: String): List<CachedHostEntityRecord> {
        val snap = requireUnlockedSnapshot() ?: return emptyList()
        return filterAndRank(
            items = snap.sanitizedHosts,
            query = query,
            name = { it.displayName },
            secondary = { null },
            isDefault = { it.isDefault },
        )
    }

    @Throws(HeadlessClientError::class)
    fun suggestedHosts(): List<CachedHostEntityRecord> {
        val snap = requireUnlockedSnapshot() ?: return emptyList()
        return sortDefaultFirst(snap.sanitizedHosts, name = { it.displayName }, isDefault = { it.isDefault })
    }

    // ---- Pocket Agents (Bots) ----

    @Throws(HeadlessClientError::class)
    fun bots(identifiers: List<String>): List<CachedBotEntityRecord> {
        val snap = requireUnlockedSnapshot() ?: return emptyList()
        val byId = snap.sanitizedBots.associateBy { it.id }
        return identifiers.mapNotNull { id ->
            byId[id] ?: snap.sanitizedBots.firstOrNull { it.workspaceId == id }
        }
    }

    @Throws(HeadlessClientError::class)
    fun matchingBots(query: String): List<CachedBotEntityRecord> {
        val snap = requireUnlockedSnapshot() ?: return emptyList()
        return filterAndRank(
            items = snap.sanitizedBots,
            query = query,
            name = { it.displayName },
            secondary = { it.hostLabel },
            isDefault = { it.isDefault },
        )
    }

    @Throws(HeadlessClientError::class)
    fun suggestedBots(): List<CachedBotEntityRecord> {
        val snap = requireUnlockedSnapshot() ?: return emptyList()
        return sortDefaultFirst(snap.sanitizedBots, name = { it.displayName }, isDefault = { it.isDefault })
    }

    // ---- Notes Vaults ----

    @Throws(HeadlessClientError::class)
    fun vaults(identifiers: List<String>): List<CachedVaultEntityRecord> {
        val snap = requireUnlockedSnapshot() ?: return emptyList()
        val byId = snap.sanitizedVaults.associateBy { it.id }
        return identifiers.mapNotNull { id ->
            byId[id] ?: snap.sanitizedVaults.firstOrNull { it.vaultId == id }
        }
    }

    @Throws(HeadlessClientError::class)
    fun matchingVaults(query: String): List<CachedVaultEntityRecord> {
        val snap = requireUnlockedSnapshot() ?: return emptyList()
        return filterAndRank(
            items = snap.sanitizedVaults,
            query = query,
            name = { it.displayName },
            secondary = { it.hostLabel },
            isDefault = { false },
        )
    }

    @Throws(HeadlessClientError::class)
    fun suggestedVaults(): List<CachedVaultEntityRecord> {
        val snap = requireUnlockedSnapshot() ?: return emptyList()
        return sortDefaultFirst(snap.sanitizedVaults, name = { it.displayName }, isDefault = { false })
    }

    private fun requireUnlockedSnapshot(): PocketAgentEntitySnapshot? {
        if (!AppLockPolicy.allowsEntityQuery(isLocked = lockChecker.isLockedForHeadlessExecution()) ||
            cache.isLocked
        ) {
            throw HeadlessClientError.AppLocked
        }
        val activeId = activeProfileIdProvider() ?: return null
        return cache.snapshotFor(activeId)
    }

    private fun <T> sortDefaultFirst(
        items: List<T>,
        name: (T) -> String,
        isDefault: (T) -> Boolean,
    ): List<T> = items.sortedWith(
        compareByDescending<T> { isDefault(it) }
            .thenBy { name(it).lowercase(Locale.US) },
    )

    private fun <T> filterAndRank(
        items: List<T>,
        query: String,
        name: (T) -> String,
        secondary: (T) -> String?,
        isDefault: (T) -> Boolean,
    ): List<T> {
        val needle = query.trim().lowercase(Locale.US)
        if (needle.isEmpty()) return sortDefaultFirst(items, name, isDefault)
        val scored = items.mapNotNull { item ->
            val primary = name(item).lowercase(Locale.US)
            val sec = secondary(item)?.lowercase(Locale.US).orEmpty()
            val rank = when {
                primary == needle -> 0
                primary.startsWith(needle) -> 1
                primary.contains(needle) -> 2
                sec.isNotEmpty() && sec.contains(needle) -> 3
                else -> return@mapNotNull null
            }
            item to rank
        }
        return scored.sortedWith(
            compareBy<Pair<T, Int>> { it.second }
                .thenByDescending { isDefault(it.first) }
                .thenBy { name(it.first).lowercase(Locale.US) },
        ).map { it.first }
    }
}

// ---- Foreground Entity Refresher ----

/**
 * Refreshes strictly non-sensitive Hosts, Pocket Agents, and Notes Vaults metadata from
 * existing server/Hub endpoints (`/api/hub/hosts`, `/api/planner/workspaces`, `/api/notes/vaults`).
 *
 * Clears the in-memory cache immediately on HTTP 401/403 (logged out) and refuses refresh while locked.
 */
class PocketAgentEntityRefresher(
    private val cache: PocketAgentEntityCache,
    private val transport: HeadlessHttpTransport,
    private val cookieHeaderProvider: (Origin) -> String?,
    private val lockChecker: HeadlessAppLockChecker,
) {
    private val json = Json { ignoreUnknownKeys = true }

    suspend fun refresh(
        profile: ServerProfile,
        isStillActive: () -> Boolean = { true },
        nowEpochMs: Long = System.currentTimeMillis(),
    ): PocketAgentEntitySnapshot? {
        if (!AppLockPolicy.allowsEntityQuery(isLocked = lockChecker.isLockedForHeadlessExecution()) ||
            cache.isLocked
        ) {
            return null
        }
        val originGuard = OriginGuard.fromUrlString(profile.urlString) ?: return null
        val cookieHeader = PushCookieFilter.extractSessionCookieHeader(cookieHeaderProvider(originGuard.allowedOrigin))
        if (cookieHeader == null) {
            cache.clearForProfile(profile.id)
            return null
        }

        val hosts = ArrayList<CachedHostEntityRecord>()
        val bots = ArrayList<CachedBotEntityRecord>()
        val vaults = ArrayList<CachedVaultEntityRecord>()
        var didReceiveAnySuccess = false

        if (profile.kind == ServerKind.HUB) {
            val hostsReq = CaptureRequestBuilder.listHubHostsRequest(profile.urlString, cookieHeader)
            if (hostsReq != null) {
                val resp = try {
                    transport.execute(hostsReq, originGuard)
                } catch (_: Exception) {
                    null
                }
                if (resp != null) {
                    if (resp.statusCode == 401 || resp.statusCode == 403) {
                        cache.clearAll()
                        return null
                    }
                    if (resp.statusCode in 200..299) {
                        didReceiveAnySuccess = true
                        hosts.addAll(parseHubHosts(resp.body))
                    }
                }
            }

            val orderedHosts = hosts.sortedWith(
                compareByDescending<CachedHostEntityRecord> { it.isDefault }
                    .thenBy { it.displayName.lowercase(Locale.US) },
            ).take(PocketAgentEntityLimits.MAX_HUB_HOSTS_TO_PROBE)

            for (host in orderedHosts) {
                if (!isStillActive() || lockChecker.isLockedForHeadlessExecution() || cache.isLocked) {
                    return null
                }
                val res = fetchHostEntities(
                    baseUrlString = profile.urlString,
                    hostId = host.id,
                    hostLabel = host.displayName,
                    originGuard = originGuard,
                    cookieHeader = cookieHeader,
                )
                if (res.authExpired) {
                    cache.clearAll()
                    return null
                }
                if (res.anySuccess) didReceiveAnySuccess = true
                bots.addAll(res.bots)
                vaults.addAll(res.vaults)
            }
        } else {
            val res = fetchHostEntities(
                baseUrlString = profile.urlString,
                hostId = null,
                hostLabel = null,
                originGuard = originGuard,
                cookieHeader = cookieHeader,
            )
            if (res.authExpired) {
                cache.clearAll()
                return null
            }
            if (res.anySuccess) didReceiveAnySuccess = true
            bots.addAll(res.bots)
            vaults.addAll(res.vaults)
        }

        if (!didReceiveAnySuccess ||
            !isStillActive() ||
            !AppLockPolicy.allowsEntityQuery(isLocked = lockChecker.isLockedForHeadlessExecution()) ||
            cache.isLocked
        ) {
            return null
        }

        val snapshot = PocketAgentEntitySnapshot(
            profileId = profile.id,
            hosts = hosts,
            bots = bots,
            vaults = vaults,
            updatedAtEpochMs = nowEpochMs,
        )
        return if (cache.update(snapshot)) snapshot else null
    }

    private data class HostFetchResult(
        val bots: List<CachedBotEntityRecord>,
        val vaults: List<CachedVaultEntityRecord>,
        val authExpired: Boolean,
        val anySuccess: Boolean,
    )

    private suspend fun fetchHostEntities(
        baseUrlString: String,
        hostId: String?,
        hostLabel: String?,
        originGuard: OriginGuard,
        cookieHeader: String,
    ): HostFetchResult {
        val bots = ArrayList<CachedBotEntityRecord>()
        val vaults = ArrayList<CachedVaultEntityRecord>()
        var anySuccess = false

        val wsReq = HeadlessRequestBuilder.listPlannerWorkspacesRequest(baseUrlString, hostId, cookieHeader)
        if (wsReq != null) {
            val resp = try {
                transport.execute(wsReq, originGuard)
            } catch (_: Exception) {
                null
            }
            if (resp != null) {
                if (resp.statusCode == 401 || resp.statusCode == 403) {
                    return HostFetchResult(emptyList(), emptyList(), authExpired = true, anySuccess = false)
                }
                if (resp.statusCode in 200..299) {
                    anySuccess = true
                    bots.addAll(parsePlannerWorkspaces(resp.body, hostId, hostLabel))
                }
            }
        }

        val vaultsReq = CaptureRequestBuilder.listVaultsRequest(baseUrlString, hostId, cookieHeader)
        if (vaultsReq != null) {
            val resp = try {
                transport.execute(vaultsReq, originGuard)
            } catch (_: Exception) {
                null
            }
            if (resp != null) {
                if (resp.statusCode == 401 || resp.statusCode == 403) {
                    return HostFetchResult(emptyList(), emptyList(), authExpired = true, anySuccess = false)
                }
                if (resp.statusCode in 200..299) {
                    anySuccess = true
                    val parsed = CaptureTargetMetadataParser.parseVaults(resp.body.toString(Charsets.UTF_8))
                    for (v in parsed) {
                        CachedVaultEntityRecord.create(
                            vaultId = v.id,
                            displayName = v.name,
                            hostId = hostId,
                            hostLabel = hostLabel,
                        )?.let { vaults.add(it) }
                    }
                }
            }
        }

        return HostFetchResult(bots = bots, vaults = vaults, authExpired = false, anySuccess = anySuccess)
    }

    private fun parseHubHosts(bytes: ByteArray): List<CachedHostEntityRecord> = try {
        val root = json.parseToJsonElement(bytes.toString(Charsets.UTF_8))
        val arr = when (root) {
            is JsonArray -> root
            is JsonObject -> (root["hosts"] as? JsonArray) ?: emptyList()
            else -> emptyList()
        }
        arr.mapNotNull { el ->
            val obj = el as? JsonObject ?: return@mapNotNull null
            val enabled = (obj["enabled"] as? JsonPrimitive)?.booleanOrNull ?: true
            if (!enabled) return@mapNotNull null
            val id = (obj["id"] as? JsonPrimitive)?.contentOrNull ?: return@mapNotNull null
            val label = (obj["label"] as? JsonPrimitive)?.contentOrNull
                ?: (obj["name"] as? JsonPrimitive)?.contentOrNull
                ?: id
            val isDefault = (obj["isDefault"] as? JsonPrimitive)?.booleanOrNull == true
            CachedHostEntityRecord.create(id = id, displayName = label, isDefault = isDefault)
        }
    } catch (_: Exception) {
        emptyList()
    }

    private fun parsePlannerWorkspaces(
        bytes: ByteArray,
        hostId: String?,
        hostLabel: String?,
    ): List<CachedBotEntityRecord> = try {
        val root = json.parseToJsonElement(bytes.toString(Charsets.UTF_8))
        val arr = when (root) {
            is JsonArray -> root
            is JsonObject -> (root["workspaces"] as? JsonArray) ?: emptyList()
            else -> emptyList()
        }
        arr.mapNotNull { el ->
            val obj = el as? JsonObject ?: return@mapNotNull null
            val id = (obj["id"] as? JsonPrimitive)?.contentOrNull ?: return@mapNotNull null
            val name = (obj["name"] as? JsonPrimitive)?.contentOrNull ?: id
            val isDefault = (obj["isDefault"] as? JsonPrimitive)?.booleanOrNull == true
            CachedBotEntityRecord.create(
                workspaceId = id,
                displayName = name,
                hostId = hostId,
                hostLabel = hostLabel,
                isDefault = isDefault,
            )
        }
    } catch (_: Exception) {
        emptyList()
    }
}

// ---- Dynamic Android App Shortcuts Planner ----

enum class DynamicEntityShortcutActionKind {
    TARGETED_CAPTURE,
    HOST_STATUS_CHECK,
    VOICE_AGENT_QUERY,
}

/**
 * Pure-JVM descriptor for one dynamic Android App Shortcut / App Actions entity shortcut.
 * Carries strictly non-sensitive opaque IDs, sanitized labels, and `pocketagent://` deep links.
 */
data class DynamicEntityShortcutSpec(
    val shortcutId: String,
    val entityKind: PocketAgentEntityKind,
    val actionKind: DynamicEntityShortcutActionKind,
    val shortLabel: String,
    val longLabel: String,
    val deepLinkUri: String,
    val rank: Int,
    val hostId: String? = null,
    val vaultId: String? = null,
    val workspaceId: String? = null,
)

/**
 * Plans bounded dynamic Android App Shortcuts from the in-memory [PocketAgentEntitySnapshot]
 * so users get quick targeted capture (Notes Vaults), status checks (Hosts), and voice
 * queries (Pocket Agents) — and returns `emptyList()` whenever locked, logged out, or empty.
 */
object DynamicEntityShortcutPlanner {
    const val SHORTCUT_ID_PREFIX: String = "pa_entity_"

    fun isEntityShortcutId(shortcutId: String): Boolean =
        shortcutId.startsWith(SHORTCUT_ID_PREFIX)

    fun plan(
        snapshot: PocketAgentEntitySnapshot?,
        isLocked: Boolean,
        maxShortcuts: Int = PocketAgentEntityLimits.MAX_DYNAMIC_SHORTCUTS,
    ): List<DynamicEntityShortcutSpec> {
        if (isLocked || snapshot == null || maxShortcuts <= 0) return emptyList()
        if (!AppLockPolicy.allowsEntityQuery(isLocked = isLocked)) return emptyList()

        val result = ArrayList<DynamicEntityShortcutSpec>()
        val usedIds = HashSet<String>()

        fun addIfRoom(spec: DynamicEntityShortcutSpec) {
            if (result.size < maxShortcuts && usedIds.add(spec.shortcutId)) {
                result.add(spec.copy(rank = result.size))
            }
        }

        // 1. Top Notes Vault -> Quick targeted capture
        snapshot.sanitizedVaults.firstOrNull()?.let { vault ->
            val hostParam = vault.hostId?.let { "&host=${encodeParam(it)}" }.orEmpty()
            val uri = "pocketagent://native-capture?vault=${encodeParam(vault.vaultId)}$hostParam"
            val shortLabel = truncateLabel("Capture: ${vault.displayName}", 25)
            val longLabel = truncateLabel(
                if (vault.hostLabel != null) "Capture to ${vault.displayName} (${vault.hostLabel})"
                else "Capture to ${vault.displayName}",
                60,
            )
            addIfRoom(
                DynamicEntityShortcutSpec(
                    shortcutId = stableShortcutId("vault", vault.id),
                    entityKind = PocketAgentEntityKind.NOTES_VAULT,
                    actionKind = DynamicEntityShortcutActionKind.TARGETED_CAPTURE,
                    shortLabel = shortLabel,
                    longLabel = longLabel,
                    deepLinkUri = uri,
                    rank = result.size,
                    hostId = vault.hostId,
                    vaultId = vault.vaultId,
                ),
            )
        }

        // 2. Top Pocket Agent -> Targeted voice / agent query
        val topBot = snapshot.sanitizedBots.sortedWith(
            compareByDescending<CachedBotEntityRecord> { it.isDefault }
                .thenBy { it.displayName.lowercase(Locale.US) },
        ).firstOrNull()
        if (topBot != null) {
            val hostParam = topBot.hostId?.let { "?host=${encodeParam(it)}" }.orEmpty()
            val uri = "pocketagent://voice-mode$hostParam"
            val shortLabel = truncateLabel("Ask ${topBot.displayName}", 25)
            val longLabel = truncateLabel(
                if (topBot.hostLabel != null) "Ask ${topBot.displayName} (${topBot.hostLabel})"
                else "Ask ${topBot.displayName}",
                60,
            )
            addIfRoom(
                DynamicEntityShortcutSpec(
                    shortcutId = stableShortcutId("bot", topBot.id),
                    entityKind = PocketAgentEntityKind.POCKET_AGENT,
                    actionKind = DynamicEntityShortcutActionKind.VOICE_AGENT_QUERY,
                    shortLabel = shortLabel,
                    longLabel = longLabel,
                    deepLinkUri = uri,
                    rank = result.size,
                    hostId = topBot.hostId,
                    workspaceId = topBot.workspaceId,
                ),
            )
        }

        // 3. Top Hub Host -> Quick status check
        val topHost = snapshot.sanitizedHosts.sortedWith(
            compareByDescending<CachedHostEntityRecord> { it.isDefault }
                .thenBy { it.displayName.lowercase(Locale.US) },
        ).firstOrNull()
        if (topHost != null) {
            val uri = "pocketagent://agents?host=${encodeParam(topHost.id)}"
            val shortLabel = truncateLabel("Status: ${topHost.displayName}", 25)
            val longLabel = truncateLabel("Check status on ${topHost.displayName}", 60)
            addIfRoom(
                DynamicEntityShortcutSpec(
                    shortcutId = stableShortcutId("host", topHost.id),
                    entityKind = PocketAgentEntityKind.HOST,
                    actionKind = DynamicEntityShortcutActionKind.HOST_STATUS_CHECK,
                    shortLabel = shortLabel,
                    longLabel = longLabel,
                    deepLinkUri = uri,
                    rank = result.size,
                    hostId = topHost.id,
                ),
            )
        }

        // 4. Fill remaining slot with second vault or host if available
        for (vault in snapshot.sanitizedVaults.drop(1)) {
            if (result.size >= maxShortcuts) break
            val hostParam = vault.hostId?.let { "&host=${encodeParam(it)}" }.orEmpty()
            val uri = "pocketagent://native-capture?vault=${encodeParam(vault.vaultId)}$hostParam"
            addIfRoom(
                DynamicEntityShortcutSpec(
                    shortcutId = stableShortcutId("vault", vault.id),
                    entityKind = PocketAgentEntityKind.NOTES_VAULT,
                    actionKind = DynamicEntityShortcutActionKind.TARGETED_CAPTURE,
                    shortLabel = truncateLabel("Capture: ${vault.displayName}", 25),
                    longLabel = truncateLabel("Capture to ${vault.displayName}", 60),
                    deepLinkUri = uri,
                    rank = result.size,
                    hostId = vault.hostId,
                    vaultId = vault.vaultId,
                ),
            )
        }

        return result
    }

    private fun stableShortcutId(prefix: String, rawId: String): String =
        "$SHORTCUT_ID_PREFIX${prefix}_${AppSearchDomain.sha256Hex128("$prefix|$rawId")}"

    private fun truncateLabel(raw: String, maxCodePoints: Int): String =
        AppSearchRequestValidator.truncateSafeUnicode(raw, maxCodePoints).trim()

    private fun encodeParam(value: String): String =
        URLEncoder.encode(value, Charsets.UTF_8.name()).replace("+", "%20")
}
