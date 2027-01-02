package com.shifamily.pocketagent.core

import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json

/**
 * Validation & storage constants for per-device last-used Hub host persistence (`PA-465`).
 *
 * Security & privacy invariants:
 * - Persists ONLY the opaque `selectedHostId` keyed by `serverProfile.id` in strictly
 *   app-private, device-local storage (`pocketagent_fast_path_prefs` via `MODE_PRIVATE`,
 *   excluded from Android Auto Backup & device transfer via `backup_rules.xml` and
 *   `data_extraction_rules.xml`; never cloud backup, never AppSearch).
 * - Never persists host lists, sessions, chats, approvals, or credentials.
 * - Survives cold launches and App Lock lock -> unlock cycles (callers refuse reads/writes
 *   while locked via [AppLockPolicy], while keeping the opaque host ID preference intact).
 * - Cleared immediately for a profile on logout (`setAuthenticated(false)`), server delete
 *   (`handleServerDeleted()`), and server URL/origin changes.
 */
object LastUsedHostValidator {
    /** Bounded cap on stored server entries so preferences cannot grow unbounded. */
    const val MAX_ENTRIES: Int = 64

    /** Key inside backup-excluded `pocketagent_fast_path_prefs` SharedPreferences. */
    const val PREF_KEY_LAST_USED_HUB_HOST_MAP_V1: String = "last_used_hub_host_by_server_v1"

    /**
     * Normalizes a server profile ID to a canonical lowercase lookup key, rejecting empty,
     * overlong, or control-character strings.
     */
    fun normalizeServerId(raw: String): String? {
        val trimmed = raw.trim().lowercase()
        if (trimmed.isEmpty() ||
            trimmed.toByteArray(Charsets.UTF_8).size > 128 ||
            trimmed.any { it.code < 0x20 || it.code == 0x7F || Character.isISOControl(it) }
        ) {
            return null
        }
        return trimmed
    }

    /**
     * Validates an opaque Hub host ID using the same safe path-segment rules as
     * [FastPathRouteBuilder.sanitizeSegment] (rejecting empty, `.`, `..`, path/query/fragment
     * delimiters, control characters, and values over 128 UTF-8 bytes).
     */
    fun sanitizeHostId(raw: String?): String? {
        val trimmed = raw?.trim() ?: return null
        if (trimmed.isEmpty() ||
            trimmed.toByteArray(Charsets.UTF_8).size > 128 ||
            trimmed == "." ||
            trimmed == ".." ||
            trimmed.contains('/') ||
            trimmed.contains('\\') ||
            trimmed.contains('?') ||
            trimmed.contains('#') ||
            trimmed.any { it.code < 0x20 || it.code == 0x7F || Character.isISOControl(it) }
        ) {
            return null
        }
        return trimmed
    }
}

/** Persistence seam for per-device last-used Hub host IDs keyed by server profile ID (`PA-465`). */
interface LastUsedHostStore {
    fun loadHostId(serverId: String): String?
    fun saveHostId(hostId: String, serverId: String)
    fun clearHostId(serverId: String)
    fun clearAll()
}

/**
 * Pure-JVM JSON codec for persisting a bounded, sanitized `serverId -> hostId` map inside
 * app-private, backup-excluded `SharedPreferences`.
 */
object LastUsedHostJsonCodec {
    private val json = Json { ignoreUnknownKeys = true }

    fun decode(
        rawJson: String?,
        maxEntries: Int = LastUsedHostValidator.MAX_ENTRIES,
    ): MutableMap<String, String> {
        if (rawJson.isNullOrBlank()) return LinkedHashMap()
        val parsed = try {
            json.decodeFromString<Map<String, String>>(rawJson)
        } catch (_: Exception) {
            return LinkedHashMap()
        }
        val cap = maxEntries.coerceAtLeast(1)
        val result = LinkedHashMap<String, String>(minOf(parsed.size, cap))
        for ((rawKey, rawValue) in parsed) {
            val key = LastUsedHostValidator.normalizeServerId(rawKey) ?: continue
            val host = LastUsedHostValidator.sanitizeHostId(rawValue) ?: continue
            result[key] = host
        }
        prune(result, maxEntries = cap, preservingKey = null)
        return result
    }

    fun encode(
        entries: Map<String, String>,
        maxEntries: Int = LastUsedHostValidator.MAX_ENTRIES,
        preservingKey: String? = null,
    ): String? {
        val cap = maxEntries.coerceAtLeast(1)
        val sanitized = LinkedHashMap<String, String>(minOf(entries.size, cap))
        for ((rawKey, rawValue) in entries) {
            val key = LastUsedHostValidator.normalizeServerId(rawKey) ?: continue
            val host = LastUsedHostValidator.sanitizeHostId(rawValue) ?: continue
            sanitized[key] = host
        }
        prune(sanitized, maxEntries = cap, preservingKey = preservingKey)
        if (sanitized.isEmpty()) return null
        return json.encodeToString(sanitized)
    }

    internal fun prune(
        entries: MutableMap<String, String>,
        maxEntries: Int,
        preservingKey: String?,
    ) {
        if (entries.size <= maxEntries) return
        val sortedKeys = entries.keys.sorted()
        var overflow = entries.size - maxEntries
        for (key in sortedKeys) {
            if (overflow <= 0) break
            if (key == preservingKey) continue
            entries.remove(key)
            overflow -= 1
        }
    }
}

/**
 * Thread-safe in-memory implementation for isolated unit tests and default [NativeHomeStore]
 * construction in pure-JVM `:core`.
 */
class InMemoryLastUsedHostStore(
    initialEntries: Map<String, String> = emptyMap(),
    maxEntries: Int = LastUsedHostValidator.MAX_ENTRIES,
) : LastUsedHostStore {
    private val lock = Any()
    private val maxEntries: Int = maxEntries.coerceAtLeast(1)
    private val entries = LinkedHashMap<String, String>()

    init {
        for ((rawServer, rawHost) in initialEntries) {
            val key = LastUsedHostValidator.normalizeServerId(rawServer) ?: continue
            val host = LastUsedHostValidator.sanitizeHostId(rawHost) ?: continue
            entries[key] = host
        }
        LastUsedHostJsonCodec.prune(entries, maxEntries = this.maxEntries, preservingKey = null)
    }

    override fun loadHostId(serverId: String): String? {
        val key = LastUsedHostValidator.normalizeServerId(serverId) ?: return null
        return synchronized(lock) {
            LastUsedHostValidator.sanitizeHostId(entries[key])
        }
    }

    override fun saveHostId(hostId: String, serverId: String) {
        val key = LastUsedHostValidator.normalizeServerId(serverId) ?: return
        val cleanHost = LastUsedHostValidator.sanitizeHostId(hostId) ?: return
        synchronized(lock) {
            entries[key] = cleanHost
            LastUsedHostJsonCodec.prune(entries, maxEntries = maxEntries, preservingKey = key)
        }
    }

    override fun clearHostId(serverId: String) {
        val key = LastUsedHostValidator.normalizeServerId(serverId) ?: return
        synchronized(lock) {
            entries.remove(key)
        }
    }

    override fun clearAll() {
        synchronized(lock) {
            entries.clear()
        }
    }
}
