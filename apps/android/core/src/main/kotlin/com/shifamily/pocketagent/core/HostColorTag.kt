package com.shifamily.pocketagent.core

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

/**
 * Optional per-server and per-Hub-host safety color badge (PA-410, mirrors iOS PA-397).
 *
 * Purely non-secret visual metadata stored in [ServerProfile] and eligible for
 * opt-in encrypted profile backup / sync ([ProfileSyncSchemaGuard]) so operators
 * can visually distinguish production, staging, and development hosts at a glance
 * across top bars, approval banners/cards, Floating Bubbles, and terminals.
 */
@Serializable
enum class HostColorTag(
    val wireValue: String,
    val displayName: String,
    val hexRgb: String,
    val lightArgb: Long,
    val darkSurfaceArgb: Long,
) {
    @SerialName("blue")
    BLUE(
        wireValue = "blue",
        displayName = "Blue",
        hexRgb = "#0A66FF",
        lightArgb = 0xFF0A66FFL,
        darkSurfaceArgb = 0xFF60A5FAL,
    ),

    @SerialName("green")
    GREEN(
        wireValue = "green",
        displayName = "Green",
        hexRgb = "#1FA855",
        lightArgb = 0xFF1FA855L,
        darkSurfaceArgb = 0xFF4ADE80L,
    ),

    @SerialName("amber")
    AMBER(
        wireValue = "amber",
        displayName = "Amber",
        hexRgb = "#D97706",
        lightArgb = 0xFFD97706L,
        darkSurfaceArgb = 0xFFFBBF24L,
    ),

    @SerialName("red")
    RED(
        wireValue = "red",
        displayName = "Red",
        hexRgb = "#E02D23",
        lightArgb = 0xFFE02D23L,
        darkSurfaceArgb = 0xFFF87171L,
    ),

    @SerialName("purple")
    PURPLE(
        wireValue = "purple",
        displayName = "Purple",
        hexRgb = "#7C3AED",
        lightArgb = 0xFF7C3AEDL,
        darkSurfaceArgb = 0xFFC084FCL,
    ),

    @SerialName("slate")
    SLATE(
        wireValue = "slate",
        displayName = "Slate",
        hexRgb = "#64748B",
        lightArgb = 0xFF64748BL,
        darkSurfaceArgb = 0xFFCBD5E1L,
    );

    val accessibilityLabel: String
        get() = "$displayName host badge"

    companion object {
        fun fromWire(raw: String?): HostColorTag? {
            val normalized = raw?.trim()?.lowercase() ?: return null
            return entries.firstOrNull { it.wireValue == normalized }
        }
    }
}

/**
 * Validation helpers ensuring per-Hub-host color tag maps carry strictly opaque host IDs
 * and closed-enum [HostColorTag] values (zero secrets).
 */
object HostColorTagValidator {
    const val MAX_HOST_TAGS_PER_PROFILE: Int = 64

    fun parse(raw: String?): HostColorTag? = HostColorTag.fromWire(raw)

    fun isValidHostId(raw: String): Boolean {
        val trimmed = raw.trim()
        if (trimmed != raw) return false
        if (!NativeChromeValidator.isValidOpaqueId(trimmed)) return false
        if (ProfileSyncSchemaGuard.containsSecretPattern(trimmed)) return false
        if (trimmed.lowercase() in ProfileSyncSchemaGuard.FORBIDDEN_SECRET_KEYS) return false
        return true
    }

    /**
     * Validates and normalizes a `[hostId -> HostColorTag]` map, dropping invalid keys and
     * enforcing [MAX_HOST_TAGS_PER_PROFILE] deterministically sorted by host ID.
     */
    fun sanitizeHostColorTags(raw: Map<String, HostColorTag>): Map<String, HostColorTag> {
        if (raw.isEmpty()) return emptyMap()
        val result = LinkedHashMap<String, HostColorTag>()
        for (key in raw.keys.sorted()) {
            if (result.size >= MAX_HOST_TAGS_PER_PROFILE) break
            val tag = raw[key] ?: continue
            if (!isValidHostId(key)) continue
            result[key] = tag
        }
        return result
    }

    /**
     * Strict validator used by [ProfileSyncSchemaGuard]: rejects any invalid host ID,
     * secret-like key or value, oversized map, or unknown color wire value.
     */
    @Throws(ProfileSyncError::class)
    fun validateStrictJsonObject(raw: JsonObject): Map<String, HostColorTag> {
        if (raw.size > MAX_HOST_TAGS_PER_PROFILE) {
            throw ProfileSyncError.PayloadTooLarge(ProfileSyncConfig.MAX_PAYLOAD_BYTES + 1)
        }
        val out = LinkedHashMap<String, HostColorTag>()
        for (key in raw.keys.sorted()) {
            val lowerKey = key.lowercase()
            if (lowerKey in ProfileSyncSchemaGuard.FORBIDDEN_SECRET_KEYS ||
                ProfileSyncSchemaGuard.containsSecretPattern(key)
            ) {
                throw ProfileSyncError.ForbiddenSecretDetected("hostColorTags.$key")
            }
            if (!isValidHostId(key)) {
                throw ProfileSyncError.MalformedPayload
            }
            val valueElement: JsonElement? = raw[key]
            val prim = valueElement as? JsonPrimitive
            if (prim == null || !prim.isString) {
                throw ProfileSyncError.MalformedPayload
            }
            val rawColor = prim.contentOrNull.orEmpty()
            if (ProfileSyncSchemaGuard.containsSecretPattern(rawColor)) {
                throw ProfileSyncError.ForbiddenSecretDetected("hostColorTags.$key")
            }
            val tag = HostColorTag.entries.firstOrNull { it.wireValue == rawColor }
                ?: throw ProfileSyncError.MalformedPayload
            out[key] = tag
        }
        return out
    }

    /**
     * Strict validator for already-deserialized Kotlin maps during outbound sync encoding.
     */
    @Throws(ProfileSyncError::class)
    fun validateStrictMap(raw: Map<String, HostColorTag>): Map<String, HostColorTag> {
        if (raw.size > MAX_HOST_TAGS_PER_PROFILE) {
            throw ProfileSyncError.PayloadTooLarge(ProfileSyncConfig.MAX_PAYLOAD_BYTES + 1)
        }
        val out = LinkedHashMap<String, HostColorTag>()
        for (key in raw.keys.sorted()) {
            val lowerKey = key.lowercase()
            if (lowerKey in ProfileSyncSchemaGuard.FORBIDDEN_SECRET_KEYS ||
                ProfileSyncSchemaGuard.containsSecretPattern(key)
            ) {
                throw ProfileSyncError.ForbiddenSecretDetected("hostColorTags.$key")
            }
            if (!isValidHostId(key)) {
                throw ProfileSyncError.MalformedPayload
            }
            val tag = raw[key] ?: throw ProfileSyncError.MalformedPayload
            out[key] = tag
        }
        return out
    }
}

/** Resolved color badge ready to render on top bars, approval banners/cards, Bubbles, and terminals. */
data class HostColorBadgeInfo(
    val tag: HostColorTag,
    val label: String,
)

/**
 * Resolves the effective safety color badge for a [ServerProfile] + optional Hub host ID.
 *
 * Precedence:
 * 1. Explicit per-Hub-host color tag (`profile.hostColorTags[hostId]`) when `hostId` is non-empty.
 * 2. Server-level color tag (`profile.colorTag`).
 * 3. `null` when neither is set (zero visual clutter when operator has not tagged the host).
 */
object HostColorTagResolver {
    fun resolveTag(
        profile: ServerProfile?,
        hostId: String? = null,
    ): HostColorTag? {
        if (profile == null) return null
        val trimmedHostId = hostId?.trim().orEmpty()
        if (trimmedHostId.isNotEmpty()) {
            profile.hostColorTags[trimmedHostId]?.let { return it }
        }
        return profile.colorTag
    }

    fun resolveBadge(
        profile: ServerProfile?,
        hostId: String? = null,
        hostLabel: String? = null,
    ): HostColorBadgeInfo? {
        if (profile == null) return null
        val tag = resolveTag(profile = profile, hostId = hostId) ?: return null
        val cleanedHostLabel = hostLabel?.trim().orEmpty()
        val cleanedHostId = hostId?.trim().orEmpty()
        val fallbackServerName = profile.name.trim()

        val label = when {
            cleanedHostLabel.isNotEmpty() -> cleanedHostLabel
            cleanedHostId.isNotEmpty() && profile.hostColorTags[cleanedHostId] != null -> cleanedHostId
            fallbackServerName.isNotEmpty() -> fallbackServerName
            else -> tag.displayName
        }
        return HostColorBadgeInfo(tag = tag, label = label)
    }
}
