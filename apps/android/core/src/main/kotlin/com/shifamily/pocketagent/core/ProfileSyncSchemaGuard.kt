package com.shifamily.pocketagent.core

import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import java.security.SecureRandom
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.SecretKeyFactory
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.PBEKeySpec
import javax.crypto.spec.SecretKeySpec

/**
 * Configuration constants and bounds for opt-in encrypted non-secret profile & macro
 * backup / sync (PA-391, mirrors iOS PA-365 `ICloudSyncConfig`).
 */
object ProfileSyncConfig {
    const val SCHEMA_VERSION: Int = 1
    const val ENCRYPTED_BUNDLE_FORMAT: String = "pocketagent-profile-backup-v1"
    const val BLOCK_STORE_KEY: String = "com.shifamily.pocketagent.profile_sync.payload.v1"

    /** Tombstones older than 30 days are pruned deterministically during merge. */
    const val TOMBSTONE_RETENTION_MS: Long = 30L * 24 * 60 * 60 * 1000
    const val MAX_PROFILES: Int = 64
    const val MAX_MACROS: Int = TerminalMacroLimits.MAX_MACROS
    const val MAX_TOMBSTONES: Int = 128
    const val MAX_PAYLOAD_BYTES: Int = 64 * 1024
    const val MAX_ENCRYPTED_BUNDLE_BYTES: Int = 128 * 1024
    const val MAX_PROFILE_NAME_LENGTH: Int = 80
    const val MIN_BACKUP_PASSPHRASE_LENGTH: Int = 8
    const val PBKDF2_ITERATIONS: Int = 210_000
    const val MIN_PBKDF2_ITERATIONS: Int = 100_000
    const val MAX_PBKDF2_ITERATIONS: Int = 1_000_000
    const val SALT_BYTES: Int = 16
    const val GCM_IV_BYTES: Int = 12
    const val GCM_TAG_BITS: Int = 128
    val BACKUP_AAD: ByteArray = "com.shifamily.pocketagent.profile_backup.v1".toByteArray(Charsets.UTF_8)
}

sealed class ProfileSyncError(val userMessage: String) : Exception(userMessage) {
    data object SyncDisabled : ProfileSyncError("Server list & macro backup/sync is turned off.")
    data object AppLocked : ProfileSyncError("Unlock PocketAgent to back up or sync server profiles and macros.")
    data class UnsupportedSchemaVersion(val version: Int) :
        ProfileSyncError("Unsupported profile sync schema version $version.")

    data class DisallowedKey(val key: String) :
        ProfileSyncError("Refused unexpected profile sync field \"$key\".")

    data class ForbiddenSecretDetected(val detail: String) :
        ProfileSyncError("Refused to export or import secret-like content ($detail).")

    data class InvalidProfileUrl(val url: String) :
        ProfileSyncError("Refused invalid server URL in profile sync.")

    data class PayloadTooLarge(val bytes: Int) :
        ProfileSyncError("Profile sync payload ($bytes bytes) exceeds the ${ProfileSyncConfig.MAX_PAYLOAD_BYTES}-byte cap.")

    data object MalformedPayload : ProfileSyncError("Profile sync payload could not be decoded.")
    data object PassphraseTooShort :
        ProfileSyncError("Backup passphrase must be at least ${ProfileSyncConfig.MIN_BACKUP_PASSPHRASE_LENGTH} characters.")

    data object DecryptionFailed :
        ProfileSyncError("Could not decrypt backup — verify the passphrase and file integrity.")

    data object TransportUnavailable :
        ProfileSyncError("Cloud sync backend is unavailable on this device.")
}

/**
 * Strictly non-secret server profile record eligible for encrypted backup & sync.
 *
 * Zero-secret invariant: carries ONLY `id`, display `name`, normalized base `urlString`
 * (never containing credentials, queries, or fragments), `kind`, and `updatedAtEpochMs`.
 * Cookies, session IDs, auth tokens, FCM/UnifiedPush tokens, automation keys, and mTLS
 * `.p12`/Keystore identities are NEVER represented in this schema.
 */
@Serializable
data class SyncedServerProfileRecord(
    val id: String,
    val name: String,
    val urlString: String,
    val kind: ServerKind = ServerKind.UNKNOWN,
    val updatedAtEpochMs: Long,
    val colorTag: HostColorTag? = null,
    val hostColorTags: Map<String, HostColorTag> = emptyMap(),
) {
    fun toServerProfile(): ServerProfile = ServerProfile.create(
        id = id,
        name = name,
        urlString = urlString,
        kind = kind,
        lastVersion = null,
        lastConnectedAtEpochMs = null,
        createdAtEpochMs = updatedAtEpochMs.coerceAtLeast(0L),
        updatedAtEpochMs = updatedAtEpochMs.coerceAtLeast(0L),
        colorTag = colorTag,
        hostColorTags = hostColorTags,
    )

    companion object {
        @Throws(ProfileSyncError::class)
        fun createValidated(
            id: String,
            name: String,
            urlString: String,
            kind: ServerKind = ServerKind.UNKNOWN,
            updatedAtEpochMs: Long,
            colorTag: HostColorTag? = null,
            hostColorTags: Map<String, HostColorTag> = emptyMap(),
        ): SyncedServerProfileRecord {
            val cleanId = id.trim()
            if (cleanId.isEmpty() || cleanId.length > 128 || ProfileSyncSchemaGuard.containsSecretPattern(cleanId)) {
                throw ProfileSyncError.MalformedPayload
            }
            val normalizedUrl = try {
                ServerURLNormalizer.normalize(urlString)
            } catch (_: ServerURLValidationError) {
                throw ProfileSyncError.InvalidProfileUrl(urlString)
            }
            val cleanName = sanitizeName(name, fallbackUrl = normalizedUrl)
            if (ProfileSyncSchemaGuard.containsSecretPattern(cleanName)) {
                throw ProfileSyncError.ForbiddenSecretDetected("profile.name")
            }
            val validatedHostTags = HostColorTagValidator.validateStrictMap(hostColorTags)
            return SyncedServerProfileRecord(
                id = cleanId,
                name = cleanName,
                urlString = normalizedUrl,
                kind = kind,
                updatedAtEpochMs = updatedAtEpochMs.coerceAtLeast(0L),
                colorTag = colorTag,
                hostColorTags = validatedHostTags,
            )
        }

        @Throws(ProfileSyncError::class)
        fun fromProfile(profile: ServerProfile, canonicalId: String = profile.id): SyncedServerProfileRecord =
            createValidated(
                id = canonicalId,
                name = profile.name,
                urlString = profile.urlString,
                kind = profile.kind,
                updatedAtEpochMs = profile.updatedAtEpochMs,
                colorTag = profile.colorTag,
                hostColorTags = profile.hostColorTags,
            )

        private fun sanitizeName(raw: String, fallbackUrl: String): String {
            val sb = StringBuilder()
            var lastWasSpace = true
            var count = 0
            var i = 0
            while (i < raw.length && count < ProfileSyncConfig.MAX_PROFILE_NAME_LENGTH) {
                val cp = raw.codePointAt(i)
                i += Character.charCount(cp)
                if (cp == 0 || Character.isISOControl(cp) || cp in 0xD800..0xDFFF) continue
                if (Character.isWhitespace(cp)) {
                    if (!lastWasSpace) {
                        sb.append(' ')
                        lastWasSpace = true
                        count += 1
                    }
                    continue
                }
                sb.appendCodePoint(cp)
                lastWasSpace = false
                count += 1
            }
            val trimmed = sb.toString().trim()
            return trimmed.ifEmpty { ServerURLNormalizer.defaultDisplayName(fallbackUrl) }
        }
    }
}

/** Strictly non-secret terminal command macro record eligible for backup & sync. */
@Serializable
data class SyncedTerminalMacroRecord(
    val id: String,
    val label: String,
    val sequence: String,
    val sendEnter: Boolean = false,
    val updatedAtEpochMs: Long = 0L,
    val sortOrder: Int = 0,
    val orderUpdatedAtEpochMs: Long = 0L,
) {
    fun toTerminalMacro(): TerminalMacro = TerminalMacro(
        id = id,
        label = label,
        sequence = sequence,
        sendEnter = sendEnter,
        updatedAtEpochMs = updatedAtEpochMs,
        sortOrder = sortOrder,
        orderUpdatedAtEpochMs = orderUpdatedAtEpochMs,
    )

    companion object {
        @Throws(ProfileSyncError::class)
        fun createValidated(
            id: String,
            label: String,
            sequence: String,
            sendEnter: Boolean = false,
            updatedAtEpochMs: Long = 0L,
            sortOrder: Int = 0,
            orderUpdatedAtEpochMs: Long = 0L,
        ): SyncedTerminalMacroRecord {
            if (!TerminalMacroValidator.isValidId(id)) {
                throw ProfileSyncError.MalformedPayload
            }
            val cleanLabel: String
            val cleanSequence: String
            try {
                cleanLabel = TerminalMacroValidator.validateLabel(label)
                cleanSequence = TerminalMacroValidator.validateSequence(sequence)
            } catch (_: TerminalMacroValidationError.SecretLikeContent) {
                throw ProfileSyncError.ForbiddenSecretDetected("macro")
            } catch (_: TerminalMacroValidationError) {
                throw ProfileSyncError.MalformedPayload
            }
            if (ProfileSyncSchemaGuard.containsSecretPattern(cleanLabel) ||
                ProfileSyncSchemaGuard.containsSecretPattern(cleanSequence)
            ) {
                throw ProfileSyncError.ForbiddenSecretDetected("macro")
            }
            return SyncedTerminalMacroRecord(
                id = id,
                label = cleanLabel,
                sequence = cleanSequence,
                sendEnter = sendEnter,
                updatedAtEpochMs = updatedAtEpochMs.coerceAtLeast(0L),
                sortOrder = sortOrder.coerceAtLeast(0),
                orderUpdatedAtEpochMs = orderUpdatedAtEpochMs.coerceAtLeast(0L),
            )
        }

        @Throws(ProfileSyncError::class)
        fun fromMacro(macro: TerminalMacro): SyncedTerminalMacroRecord = createValidated(
            id = macro.id,
            label = macro.label,
            sequence = macro.sequence,
            sendEnter = macro.sendEnter,
            updatedAtEpochMs = macro.updatedAtEpochMs,
            sortOrder = macro.sortOrder,
            orderUpdatedAtEpochMs = macro.orderUpdatedAtEpochMs,
        )
    }
}

/** Deterministic deletion marker pruned after [ProfileSyncConfig.TOMBSTONE_RETENTION_MS] (30 days). */
@Serializable
data class SyncTombstone(
    val id: String,
    val deletedAtEpochMs: Long,
)

/** Versioned non-secret sync/backup payload carrying ONLY server URLs/labels, macros, and tombstones. */
@Serializable
data class ProfileSyncPayload(
    val schemaVersion: Int = ProfileSyncConfig.SCHEMA_VERSION,
    val updatedAtEpochMs: Long = 0L,
    val profiles: List<SyncedServerProfileRecord> = emptyList(),
    val profileTombstones: List<SyncTombstone> = emptyList(),
    val macros: List<SyncedTerminalMacroRecord> = emptyList(),
    val macroTombstones: List<SyncTombstone> = emptyList(),
)

// ============================================================================
// Strict Zero-Secret Schema Guard
// ============================================================================

/**
 * Defense-in-depth schema & content validator run on every outbound write and
 * inbound read of encrypted backups, Block Store payloads, and Hub sync payloads.
 *
 * Guarantees that cookies, session IDs, tokens, push tokens, `.p12`/`.pfx` certs,
 * private keys, AppSearch indexes, notes, transcripts, diffs, approvals, and prompts
 * can NEVER enter or leave the backup/sync channel.
 */
object ProfileSyncSchemaGuard {
    private val json = Json {
        encodeDefaults = true
        ignoreUnknownKeys = false
    }

    val ALLOWED_ROOT_KEYS: Set<String> = setOf(
        "schemaVersion",
        "updatedAtEpochMs",
        "profiles",
        "profileTombstones",
        "macros",
        "macroTombstones",
    )

    val ALLOWED_PROFILE_KEYS: Set<String> = setOf(
        "id",
        "name",
        "urlString",
        "kind",
        "updatedAtEpochMs",
        "colorTag",
        "hostColorTags",
    )

    val ALLOWED_MACRO_KEYS: Set<String> = setOf(
        "id",
        "label",
        "sequence",
        "sendEnter",
        "updatedAtEpochMs",
        "sortOrder",
        "orderUpdatedAtEpochMs",
    )

    val ALLOWED_TOMBSTONE_KEYS: Set<String> = setOf(
        "id",
        "deletedAtEpochMs",
    )

    val FORBIDDEN_SECRET_KEYS: Set<String> = setOf(
        "cookie",
        "cookies",
        "cookieheader",
        "sessionid",
        "session_id",
        "sid",
        "pocketagent_sid",
        "pocketagent_hub_sid",
        "token",
        "authtoken",
        "auth_token",
        "fcmtoken",
        "fcm_token",
        "apnstoken",
        "apns_token",
        "devicetoken",
        "device_token",
        "pushtoken",
        "push_token",
        "relayurl",
        "relay_url",
        "identity",
        "mtls",
        "mtlsidentity",
        "privatekey",
        "private_key",
        "p12",
        "pfx",
        "pkcs12",
        "cert",
        "certificate",
        "keystore",
        "keystorealias",
        "persistentref",
        "passphrase",
        "password",
        "secret",
        "automationkey",
        "automation_key",
        "authorization",
        "bearer",
        "spotlight",
        "spotlightitems",
        "appsearch",
        "notes",
        "notebody",
        "markdown",
        "transcript",
        "transcripts",
        "terminaloutput",
        "terminal_output",
        "offlinecaptures",
        "captures",
        "attachments",
        "prompt",
        "prompts",
        "diff",
        "diffs",
        "approval",
        "approvals",
    )

    private val hex64TokenRegex = Regex("\\b[0-9a-fA-F]{64}\\b")
    private val pkcs12Base64MarkerRegex = Regex("\\bMII[A-Za-z0-9+/=]{24,}\\b")

    /**
     * Checks both [TerminalMacroValidator.looksLikeSecret] and additional certificate/token
     * indicators (PEM, ASN.1 DER base64 `MII...`, 64-hex push tokens).
     */
    fun containsSecretPattern(text: String): Boolean {
        if (TerminalMacroValidator.looksLikeSecret(text)) return true
        val lower = text.lowercase()
        if (lower.contains("pkcs12") || lower.contains("-----end ")) return true
        if (hex64TokenRegex.containsMatchIn(text)) return true
        if (pkcs12Base64MarkerRegex.containsMatchIn(text)) return true
        return false
    }

    /** Validates [payload] against the strict zero-secret schema and serializes to UTF-8 JSON. */
    @Throws(ProfileSyncError::class)
    fun encodeAndValidate(payload: ProfileSyncPayload): ByteArray {
        if (payload.schemaVersion != ProfileSyncConfig.SCHEMA_VERSION) {
            throw ProfileSyncError.UnsupportedSchemaVersion(payload.schemaVersion)
        }
        if (payload.profiles.size > ProfileSyncConfig.MAX_PROFILES ||
            payload.macros.size > ProfileSyncConfig.MAX_MACROS ||
            payload.profileTombstones.size > ProfileSyncConfig.MAX_TOMBSTONES ||
            payload.macroTombstones.size > ProfileSyncConfig.MAX_TOMBSTONES
        ) {
            throw ProfileSyncError.PayloadTooLarge(ProfileSyncConfig.MAX_PAYLOAD_BYTES + 1)
        }

        val validatedProfiles = payload.profiles.map {
            SyncedServerProfileRecord.createValidated(
                id = it.id,
                name = it.name,
                urlString = it.urlString,
                kind = it.kind,
                updatedAtEpochMs = it.updatedAtEpochMs,
                colorTag = it.colorTag,
                hostColorTags = it.hostColorTags,
            )
        }
        val validatedMacros = payload.macros.map {
            SyncedTerminalMacroRecord.createValidated(
                id = it.id,
                label = it.label,
                sequence = it.sequence,
                sendEnter = it.sendEnter,
                updatedAtEpochMs = it.updatedAtEpochMs,
                sortOrder = it.sortOrder,
                orderUpdatedAtEpochMs = it.orderUpdatedAtEpochMs,
            )
        }
        val validated = payload.copy(
            profiles = validatedProfiles,
            macros = validatedMacros,
        )
        val encoded = json.encodeToString(validated).toByteArray(Charsets.UTF_8)
        if (encoded.size > ProfileSyncConfig.MAX_PAYLOAD_BYTES) {
            throw ProfileSyncError.PayloadTooLarge(encoded.size)
        }
        inspectSerializedJson(encoded)
        return encoded
    }

    /** Validates raw UTF-8 JSON bytes against key allowlists, secret scanning, and schema version. */
    @Throws(ProfileSyncError::class)
    fun decodeAndValidate(data: ByteArray): ProfileSyncPayload {
        if (data.isEmpty()) throw ProfileSyncError.MalformedPayload
        if (data.size > ProfileSyncConfig.MAX_PAYLOAD_BYTES) {
            throw ProfileSyncError.PayloadTooLarge(data.size)
        }
        inspectSerializedJson(data)

        val decoded = try {
            json.decodeFromString<ProfileSyncPayload>(data.toString(Charsets.UTF_8))
        } catch (_: Exception) {
            throw ProfileSyncError.MalformedPayload
        }

        if (decoded.schemaVersion != ProfileSyncConfig.SCHEMA_VERSION) {
            throw ProfileSyncError.UnsupportedSchemaVersion(decoded.schemaVersion)
        }

        val cleanProfiles = decoded.profiles
            .take(ProfileSyncConfig.MAX_PROFILES)
            .map {
                SyncedServerProfileRecord.createValidated(
                    id = it.id,
                    name = it.name,
                    urlString = it.urlString,
                    kind = it.kind,
                    updatedAtEpochMs = it.updatedAtEpochMs,
                    colorTag = it.colorTag,
                    hostColorTags = it.hostColorTags,
                )
            }

        val cleanMacros = decoded.macros
            .take(ProfileSyncConfig.MAX_MACROS)
            .map {
                SyncedTerminalMacroRecord.createValidated(
                    id = it.id,
                    label = it.label,
                    sequence = it.sequence,
                    sendEnter = it.sendEnter,
                    updatedAtEpochMs = it.updatedAtEpochMs,
                    sortOrder = it.sortOrder,
                    orderUpdatedAtEpochMs = it.orderUpdatedAtEpochMs,
                )
            }

        val cleanProfileTombstones = decoded.profileTombstones
            .take(ProfileSyncConfig.MAX_TOMBSTONES)
            .map { SyncTombstone(it.id.trim(), it.deletedAtEpochMs.coerceAtLeast(0L)) }
            .filter { it.id.isNotEmpty() }

        val cleanMacroTombstones = decoded.macroTombstones
            .take(ProfileSyncConfig.MAX_TOMBSTONES)
            .map { SyncTombstone(it.id.trim(), it.deletedAtEpochMs.coerceAtLeast(0L)) }
            .filter { it.id.isNotEmpty() }

        return ProfileSyncPayload(
            schemaVersion = decoded.schemaVersion,
            updatedAtEpochMs = decoded.updatedAtEpochMs.coerceAtLeast(0L),
            profiles = cleanProfiles,
            profileTombstones = cleanProfileTombstones,
            macros = cleanMacros,
            macroTombstones = cleanMacroTombstones,
        )
    }

    /** Inspects raw JSON structure before typed deserialization so disallowed/secret keys never slip through. */
    @Throws(ProfileSyncError::class)
    fun inspectSerializedJson(data: ByteArray) {
        val root = try {
            json.parseToJsonElement(data.toString(Charsets.UTF_8)) as? JsonObject
        } catch (_: Exception) {
            null
        } ?: throw ProfileSyncError.MalformedPayload

        validateObjectKeys(root, ALLOWED_ROOT_KEYS)
        validateArrayEntries(root["profiles"], ALLOWED_PROFILE_KEYS, isProfileArray = true)
        validateArrayEntries(root["macros"], ALLOWED_MACRO_KEYS, isProfileArray = false)
        validateArrayEntries(root["profileTombstones"], ALLOWED_TOMBSTONE_KEYS, isProfileArray = false)
        validateArrayEntries(root["macroTombstones"], ALLOWED_TOMBSTONE_KEYS, isProfileArray = false)
    }

    private fun validateArrayEntries(
        element: JsonElement?,
        allowedKeys: Set<String>,
        isProfileArray: Boolean,
    ) {
        if (element == null) return
        val array = element as? JsonArray ?: throw ProfileSyncError.MalformedPayload
        for (item in array) {
            val obj = item as? JsonObject ?: throw ProfileSyncError.MalformedPayload
            validateObjectKeys(obj, allowedKeys)
            scanObjectValuesForSecrets(obj)
            if (isProfileArray) {
                validateProfileColorTagFields(obj)
            }
        }
    }

    private fun validateProfileColorTagFields(obj: JsonObject) {
        val rawColorTag = obj["colorTag"]
        if (rawColorTag != null && rawColorTag !is kotlinx.serialization.json.JsonNull) {
            val prim = rawColorTag as? JsonPrimitive
            if (prim == null || !prim.isString) {
                throw ProfileSyncError.MalformedPayload
            }
            val str = prim.content
            if (containsSecretPattern(str)) {
                throw ProfileSyncError.ForbiddenSecretDetected("colorTag")
            }
            if (HostColorTag.entries.none { it.wireValue == str }) {
                throw ProfileSyncError.MalformedPayload
            }
        }
        val rawHostTags = obj["hostColorTags"]
        if (rawHostTags != null && rawHostTags !is kotlinx.serialization.json.JsonNull) {
            val mapObj = rawHostTags as? JsonObject ?: throw ProfileSyncError.MalformedPayload
            HostColorTagValidator.validateStrictJsonObject(mapObj)
        }
    }

    private fun validateObjectKeys(obj: JsonObject, allowed: Set<String>) {
        for (key in obj.keys.sorted()) {
            val lower = key.lowercase()
            if (lower in FORBIDDEN_SECRET_KEYS) {
                throw ProfileSyncError.ForbiddenSecretDetected(key)
            }
            if (key !in allowed) {
                throw ProfileSyncError.DisallowedKey(key)
            }
        }
    }

    private fun scanObjectValuesForSecrets(obj: JsonObject) {
        for ((key, value) in obj) {
            val prim = value as? JsonPrimitive ?: continue
            if (prim.isString && containsSecretPattern(prim.content)) {
                throw ProfileSyncError.ForbiddenSecretDetected(key)
            }
        }
    }
}

// ============================================================================
// Deterministic LWW Merger + 30-Day Tombstone Pruning
// ============================================================================

/**
 * Commutative, associative, idempotent last-write-wins merge engine for non-secret
 * server profiles and terminal macros with bounded 30-day tombstone pruning.
 */
object ProfileSyncMerger {
    fun merge(
        local: ProfileSyncPayload,
        remote: ProfileSyncPayload,
        nowEpochMs: Long,
        tombstoneRetentionMs: Long = ProfileSyncConfig.TOMBSTONE_RETENTION_MS,
    ): ProfileSyncPayload {
        val mergedProfileTombstones = mergeAndPruneTombstones(
            local = local.profileTombstones,
            remote = remote.profileTombstones,
            nowEpochMs = nowEpochMs,
            retentionMs = tombstoneRetentionMs,
            caseInsensitiveId = true,
        )
        val mergedMacroTombstones = mergeAndPruneTombstones(
            local = local.macroTombstones,
            remote = remote.macroTombstones,
            nowEpochMs = nowEpochMs,
            retentionMs = tombstoneRetentionMs,
            caseInsensitiveId = false,
        )

        val profileTombstoneMap = mergedProfileTombstones.associate { it.id.lowercase() to it.deletedAtEpochMs }
        val macroTombstoneMap = mergedMacroTombstones.associate { it.id to it.deletedAtEpochMs }

        val mergedProfiles = mergeProfiles(
            local = local.profiles,
            remote = remote.profiles,
            tombstones = profileTombstoneMap,
        )
        val mergedMacros = mergeMacros(
            local = local.macros,
            remote = remote.macros,
            tombstones = macroTombstoneMap,
        )

        val maxTs = listOfNotNull(
            local.updatedAtEpochMs,
            remote.updatedAtEpochMs,
            mergedProfiles.maxOfOrNull { it.updatedAtEpochMs },
            mergedMacros.maxOfOrNull { it.updatedAtEpochMs },
            mergedMacros.maxOfOrNull { it.orderUpdatedAtEpochMs },
            mergedProfileTombstones.maxOfOrNull { it.deletedAtEpochMs },
            mergedMacroTombstones.maxOfOrNull { it.deletedAtEpochMs },
        ).maxOrNull() ?: 0L

        return ProfileSyncPayload(
            schemaVersion = ProfileSyncConfig.SCHEMA_VERSION,
            updatedAtEpochMs = maxTs,
            profiles = mergedProfiles,
            profileTombstones = mergedProfileTombstones,
            macros = mergedMacros,
            macroTombstones = mergedMacroTombstones,
        )
    }

    fun mergeAndPruneTombstones(
        local: List<SyncTombstone>,
        remote: List<SyncTombstone>,
        nowEpochMs: Long,
        retentionMs: Long = ProfileSyncConfig.TOMBSTONE_RETENTION_MS,
        caseInsensitiveId: Boolean,
    ): List<SyncTombstone> {
        val cutoff = nowEpochMs - retentionMs.coerceAtLeast(0L)
        val latestById = LinkedHashMap<String, SyncTombstone>()

        for (entry in local + remote) {
            val trimmed = entry.id.trim()
            if (trimmed.isEmpty()) continue
            val canonicalId = if (caseInsensitiveId) trimmed.lowercase() else trimmed
            if (entry.deletedAtEpochMs < cutoff) continue
            val existing = latestById[canonicalId]
            if (existing == null || entry.deletedAtEpochMs > existing.deletedAtEpochMs) {
                latestById[canonicalId] = SyncTombstone(canonicalId, entry.deletedAtEpochMs)
            }
        }

        return latestById.values
            .sortedWith(compareByDescending<SyncTombstone> { it.deletedAtEpochMs }.thenBy { it.id })
            .take(ProfileSyncConfig.MAX_TOMBSTONES)
            .sortedBy { it.id }
    }

    private fun mergeProfiles(
        local: List<SyncedServerProfileRecord>,
        remote: List<SyncedServerProfileRecord>,
        tombstones: Map<String, Long>,
    ): List<SyncedServerProfileRecord> {
        val byId = LinkedHashMap<String, SyncedServerProfileRecord>()
        for (candidate in local + remote) {
            val sanitized = try {
                SyncedServerProfileRecord.createValidated(
                    id = candidate.id,
                    name = candidate.name,
                    urlString = candidate.urlString,
                    kind = candidate.kind,
                    updatedAtEpochMs = candidate.updatedAtEpochMs,
                    colorTag = candidate.colorTag,
                    hostColorTags = candidate.hostColorTags,
                )
            } catch (_: ProfileSyncError) {
                continue
            }
            val key = sanitized.id.lowercase()
            val existing = byId[key]
            byId[key] = if (existing == null) sanitized else pickWinningProfile(existing, sanitized)
        }

        val surviving = byId.values.filter { record ->
            val deletedAt = tombstones[record.id.lowercase()]
            deletedAt == null || deletedAt < record.updatedAtEpochMs
        }

        val byUrl = LinkedHashMap<String, SyncedServerProfileRecord>()
        for (record in surviving) {
            val existing = byUrl[record.urlString]
            byUrl[record.urlString] = if (existing == null) record else pickWinningProfile(existing, record)
        }

        return byUrl.values
            .sortedWith(compareBy<SyncedServerProfileRecord> { it.urlString }.thenBy { it.id.lowercase() })
            .take(ProfileSyncConfig.MAX_PROFILES)
    }

    private fun pickWinningProfile(
        a: SyncedServerProfileRecord,
        b: SyncedServerProfileRecord,
    ): SyncedServerProfileRecord {
        if (a.updatedAtEpochMs != b.updatedAtEpochMs) {
            return if (a.updatedAtEpochMs > b.updatedAtEpochMs) a else b
        }
        if (a.urlString != b.urlString) return if (a.urlString < b.urlString) a else b
        if (a.name != b.name) return if (a.name < b.name) a else b
        if (a.kind != b.kind) {
            if (a.kind == ServerKind.UNKNOWN) return b
            if (b.kind == ServerKind.UNKNOWN) return a
            return if (a.kind.name < b.kind.name) a else b
        }
        return if (a.id.lowercase() <= b.id.lowercase()) a else b
    }

    private fun mergeMacros(
        local: List<SyncedTerminalMacroRecord>,
        remote: List<SyncedTerminalMacroRecord>,
        tombstones: Map<String, Long>,
    ): List<SyncedTerminalMacroRecord> {
        val byId = LinkedHashMap<String, SyncedTerminalMacroRecord>()
        for (candidate in local + remote) {
            val sanitized = try {
                SyncedTerminalMacroRecord.createValidated(
                    id = candidate.id,
                    label = candidate.label,
                    sequence = candidate.sequence,
                    sendEnter = candidate.sendEnter,
                    updatedAtEpochMs = candidate.updatedAtEpochMs,
                    sortOrder = candidate.sortOrder,
                    orderUpdatedAtEpochMs = candidate.orderUpdatedAtEpochMs,
                )
            } catch (_: ProfileSyncError) {
                continue
            }
            val existing = byId[sanitized.id]
            byId[sanitized.id] = if (existing == null) sanitized else mergeSingleMacro(existing, sanitized)
        }

        // Compare tombstones strictly against content `updatedAtEpochMs` so reordering
        // another macro never resurrects a deleted macro.
        val surviving = byId.values.filter { record ->
            val deletedAt = tombstones[record.id]
            deletedAt == null || deletedAt < record.updatedAtEpochMs
        }

        return surviving
            .sortedWith(
                compareBy<SyncedTerminalMacroRecord> { it.sortOrder }
                    .thenBy { it.orderUpdatedAtEpochMs }
                    .thenBy { it.id },
            )
            .take(ProfileSyncConfig.MAX_MACROS)
    }

    private fun mergeSingleMacro(
        a: SyncedTerminalMacroRecord,
        b: SyncedTerminalMacroRecord,
    ): SyncedTerminalMacroRecord {
        val contentWinner = pickWinningMacroContent(a, b)
        val orderWinner = pickWinningMacroOrder(a, b)
        return contentWinner.copy(
            sortOrder = orderWinner.sortOrder,
            orderUpdatedAtEpochMs = orderWinner.orderUpdatedAtEpochMs,
        )
    }

    private fun pickWinningMacroContent(
        a: SyncedTerminalMacroRecord,
        b: SyncedTerminalMacroRecord,
    ): SyncedTerminalMacroRecord {
        if (a.updatedAtEpochMs != b.updatedAtEpochMs) {
            return if (a.updatedAtEpochMs > b.updatedAtEpochMs) a else b
        }
        if (a.label != b.label) return if (a.label < b.label) a else b
        if (a.sequence != b.sequence) return if (a.sequence < b.sequence) a else b
        if (a.sendEnter != b.sendEnter) return if (a.sendEnter) a else b
        return a
    }

    private fun pickWinningMacroOrder(
        a: SyncedTerminalMacroRecord,
        b: SyncedTerminalMacroRecord,
    ): SyncedTerminalMacroRecord {
        val aOrderTs = if (a.orderUpdatedAtEpochMs > 0L) a.orderUpdatedAtEpochMs else a.updatedAtEpochMs
        val bOrderTs = if (b.orderUpdatedAtEpochMs > 0L) b.orderUpdatedAtEpochMs else b.updatedAtEpochMs
        if (aOrderTs != bOrderTs) return if (aOrderTs > bOrderTs) a else b
        if (a.sortOrder != b.sortOrder) return if (a.sortOrder < b.sortOrder) a else b
        if (a.orderUpdatedAtEpochMs != b.orderUpdatedAtEpochMs) {
            return if (a.orderUpdatedAtEpochMs > b.orderUpdatedAtEpochMs) a else b
        }
        return a
    }
}

// ============================================================================
// Portable Passphrase-Encrypted Non-Secret Backup Envelope (AES-256-GCM)
// ============================================================================

@Serializable
data class EncryptedProfileBackupBundle(
    val format: String = ProfileSyncConfig.ENCRYPTED_BUNDLE_FORMAT,
    val schemaVersion: Int = ProfileSyncConfig.SCHEMA_VERSION,
    val kdf: String = "PBKDF2WithHmacSHA256",
    val iterations: Int = ProfileSyncConfig.PBKDF2_ITERATIONS,
    val saltBase64: String,
    val ivBase64: String,
    val ciphertextBase64: String,
)

/**
 * Encrypts and decrypts strictly schema-validated non-secret [ProfileSyncPayload]s
 * using PBKDF2-HMAC-SHA256 + AES-256-GCM with AAD, zeroing passphrase and derived key
 * material immediately in `finally`.
 */
object ProfileBackupCrypto {
    private val json = Json {
        encodeDefaults = true
        ignoreUnknownKeys = false
    }
    private val secureRandom = SecureRandom()

    @Throws(ProfileSyncError::class)
    fun encrypt(
        payload: ProfileSyncPayload,
        passphrase: CharArray,
        iterations: Int = ProfileSyncConfig.PBKDF2_ITERATIONS,
    ): ByteArray = MTLSPassphraseZeroizer.withZeroizedChars(passphrase) { pass ->
        if (pass.size < ProfileSyncConfig.MIN_BACKUP_PASSPHRASE_LENGTH) {
            throw ProfileSyncError.PassphraseTooShort
        }
        val plaintext = ProfileSyncSchemaGuard.encodeAndValidate(payload)
        val salt = ByteArray(ProfileSyncConfig.SALT_BYTES).also { secureRandom.nextBytes(it) }
        val iv = ByteArray(ProfileSyncConfig.GCM_IV_BYTES).also { secureRandom.nextBytes(it) }
        val boundedIterations = iterations.coerceIn(
            ProfileSyncConfig.MIN_PBKDF2_ITERATIONS,
            ProfileSyncConfig.MAX_PBKDF2_ITERATIONS,
        )
        val keyBytes = deriveAesKey(pass, salt, boundedIterations)
        try {
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(
                Cipher.ENCRYPT_MODE,
                SecretKeySpec(keyBytes, "AES"),
                GCMParameterSpec(ProfileSyncConfig.GCM_TAG_BITS, iv),
            )
            cipher.updateAAD(ProfileSyncConfig.BACKUP_AAD)
            val ciphertext = cipher.doFinal(plaintext)
            val bundle = EncryptedProfileBackupBundle(
                format = ProfileSyncConfig.ENCRYPTED_BUNDLE_FORMAT,
                schemaVersion = ProfileSyncConfig.SCHEMA_VERSION,
                kdf = "PBKDF2WithHmacSHA256",
                iterations = boundedIterations,
                saltBase64 = Base64.getEncoder().encodeToString(salt),
                ivBase64 = Base64.getEncoder().encodeToString(iv),
                ciphertextBase64 = Base64.getEncoder().encodeToString(ciphertext),
            )
            val encoded = json.encodeToString(bundle).toByteArray(Charsets.UTF_8)
            if (encoded.size > ProfileSyncConfig.MAX_ENCRYPTED_BUNDLE_BYTES) {
                throw ProfileSyncError.PayloadTooLarge(encoded.size)
            }
            encoded
        } finally {
            MTLSPassphraseZeroizer.zeroize(keyBytes)
        }
    }

    @Throws(ProfileSyncError::class)
    fun decryptAndValidate(
        bundleBytes: ByteArray,
        passphrase: CharArray,
    ): ProfileSyncPayload = MTLSPassphraseZeroizer.withZeroizedChars(passphrase) { pass ->
        if (bundleBytes.isEmpty()) throw ProfileSyncError.MalformedPayload
        if (bundleBytes.size > ProfileSyncConfig.MAX_ENCRYPTED_BUNDLE_BYTES) {
            throw ProfileSyncError.PayloadTooLarge(bundleBytes.size)
        }
        if (pass.isEmpty()) throw ProfileSyncError.DecryptionFailed

        val bundle = try {
            json.decodeFromString<EncryptedProfileBackupBundle>(bundleBytes.toString(Charsets.UTF_8))
        } catch (_: Exception) {
            throw ProfileSyncError.MalformedPayload
        }
        if (bundle.format != ProfileSyncConfig.ENCRYPTED_BUNDLE_FORMAT ||
            bundle.kdf != "PBKDF2WithHmacSHA256" ||
            bundle.iterations !in ProfileSyncConfig.MIN_PBKDF2_ITERATIONS..ProfileSyncConfig.MAX_PBKDF2_ITERATIONS
        ) {
            throw ProfileSyncError.MalformedPayload
        }
        if (bundle.schemaVersion != ProfileSyncConfig.SCHEMA_VERSION) {
            throw ProfileSyncError.UnsupportedSchemaVersion(bundle.schemaVersion)
        }

        val salt = try {
            Base64.getDecoder().decode(bundle.saltBase64)
        } catch (_: Exception) {
            throw ProfileSyncError.MalformedPayload
        }
        val iv = try {
            Base64.getDecoder().decode(bundle.ivBase64)
        } catch (_: Exception) {
            throw ProfileSyncError.MalformedPayload
        }
        val ciphertext = try {
            Base64.getDecoder().decode(bundle.ciphertextBase64)
        } catch (_: Exception) {
            throw ProfileSyncError.MalformedPayload
        }
        if (salt.size != ProfileSyncConfig.SALT_BYTES || iv.size != ProfileSyncConfig.GCM_IV_BYTES || ciphertext.isEmpty()) {
            throw ProfileSyncError.MalformedPayload
        }

        val keyBytes = deriveAesKey(pass, salt, bundle.iterations)
        try {
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(
                Cipher.DECRYPT_MODE,
                SecretKeySpec(keyBytes, "AES"),
                GCMParameterSpec(ProfileSyncConfig.GCM_TAG_BITS, iv),
            )
            cipher.updateAAD(ProfileSyncConfig.BACKUP_AAD)
            val plaintext = try {
                cipher.doFinal(ciphertext)
            } catch (_: Exception) {
                throw ProfileSyncError.DecryptionFailed
            }
            ProfileSyncSchemaGuard.decodeAndValidate(plaintext)
        } finally {
            MTLSPassphraseZeroizer.zeroize(keyBytes)
        }
    }

    private fun deriveAesKey(passphrase: CharArray, salt: ByteArray, iterations: Int): ByteArray {
        val spec = PBEKeySpec(passphrase, salt, iterations, 256)
        return try {
            SecretKeyFactory.getInstance("PBKDF2WithHmacSHA256")
                .generateSecret(spec)
                .encoded
        } finally {
            spec.clearPassword()
        }
    }
}

// ============================================================================
// Sync Backend Seam & Pure-JVM Engine
// ============================================================================

/** Optional remote encrypted sync backend (e.g. Android Block Store or Hub-assisted sync). */
interface ProfileSyncBackend {
    val displayName: String
    suspend fun isAvailable(): Boolean
    suspend fun readPayload(): ByteArray?
    suspend fun writePayload(data: ByteArray): Boolean
}

class InMemoryProfileSyncBackend(
    override val displayName: String = "In-Memory Test Sync",
    private val available: Boolean = true,
    initialData: ByteArray? = null,
) : ProfileSyncBackend {
    private val lock = Any()
    private var payload: ByteArray? = initialData?.copyOf()
    var readCount: Int = 0
        private set
    var writeCount: Int = 0
        private set

    override suspend fun isAvailable(): Boolean = available

    override suspend fun readPayload(): ByteArray? = synchronized(lock) {
        readCount += 1
        payload?.copyOf()
    }

    override suspend fun writePayload(data: ByteArray): Boolean = synchronized(lock) {
        writeCount += 1
        payload = data.copyOf()
        true
    }

    fun peekRawPayload(): ByteArray? = synchronized(lock) { payload?.copyOf() }
}

/** Persisted non-secret toggle, deletion tombstone ledger, and canonical profile-ID alias map. */
@Serializable
data class ProfileSyncStateRecord(
    val isEnabled: Boolean = false,
    val profileTombstones: List<SyncTombstone> = emptyList(),
    val macroTombstones: List<SyncTombstone> = emptyList(),
    val localToCanonicalProfileIds: Map<String, String> = emptyMap(),
    val lastSyncedAtEpochMs: Long? = null,
)

interface ProfileSyncStatePersistence {
    fun load(): ProfileSyncStateRecord
    fun save(state: ProfileSyncStateRecord)
}

class InMemoryProfileSyncStatePersistence(
    initial: ProfileSyncStateRecord = ProfileSyncStateRecord(),
) : ProfileSyncStatePersistence {
    private val lock = Any()
    private var state: ProfileSyncStateRecord = initial

    override fun load(): ProfileSyncStateRecord = synchronized(lock) { state }

    override fun save(state: ProfileSyncStateRecord) {
        synchronized(lock) { this.state = state }
    }
}

data class ProfileSyncResult(
    val mergedProfiles: List<ServerProfile>,
    val mergedMacros: List<TerminalMacro>,
    val payload: ProfileSyncPayload,
    val serializedByteCount: Int,
    val syncedAtEpochMs: Long,
    val excludedLocalProfileIds: List<String> = emptyList(),
    val excludedLocalMacroIds: List<String> = emptyList(),
    val warnings: List<String> = emptyList(),
)

/**
 * Pure-JVM opt-in non-secret profile & macro backup/sync engine.
 *
 * Invariants:
 * - Strictly OFF by default (`isEnabled == false`).
 * - Refuses toggling, exporting, importing, or syncing while App Lock is active.
 * - Every outbound write and inbound read passes [ProfileSyncSchemaGuard].
 * - Reconciles same-URL cross-device profile IDs non-destructively via canonical ID aliases
 *   so enabling sync never revokes local mTLS certificates or detaches unsent user data.
 */
class ProfileSyncEngine(
    private val statePersistence: ProfileSyncStatePersistence = InMemoryProfileSyncStatePersistence(),
    private val backend: ProfileSyncBackend? = null,
    private val clockMs: () -> Long = { System.currentTimeMillis() },
) {
    private val lock = Any()

    val isEnabled: Boolean
        get() = synchronized(lock) { statePersistence.load().isEnabled }

    val lastSyncedAtEpochMs: Long?
        get() = synchronized(lock) { statePersistence.load().lastSyncedAtEpochMs }

    fun setEnabled(enabled: Boolean, isLocked: Boolean): Boolean {
        if (!AppLockPolicy.allowsProfileBackupAndSync(isLocked = isLocked)) {
            return false
        }
        synchronized(lock) {
            val cur = statePersistence.load()
            statePersistence.save(cur.copy(isEnabled = enabled))
        }
        return true
    }

    fun recordProfileDeleted(
        id: String,
        atEpochMs: Long = clockMs(),
    ) = synchronized(lock) {
        val normalizedId = id.trim()
        if (normalizedId.isEmpty()) return@synchronized
        val cur = statePersistence.load()
        val aliases = cur.localToCanonicalProfileIds.toMutableMap()
        val tombstonesToAdd = ArrayList<SyncTombstone>(2)
        tombstonesToAdd.add(SyncTombstone(normalizedId.lowercase(), atEpochMs))
        val canonicalId = aliases.remove(normalizedId)
        if (canonicalId != null) {
            tombstonesToAdd.add(SyncTombstone(canonicalId.lowercase(), atEpochMs))
        }
        val mergedTombstones = ProfileSyncMerger.mergeAndPruneTombstones(
            local = cur.profileTombstones,
            remote = tombstonesToAdd,
            nowEpochMs = atEpochMs,
            caseInsensitiveId = true,
        )
        statePersistence.save(
            cur.copy(
                profileTombstones = mergedTombstones,
                localToCanonicalProfileIds = aliases,
            ),
        )
    }

    fun recordMacrosDeleted(
        ids: List<String>,
        atEpochMs: Long = clockMs(),
    ) = synchronized(lock) {
        val validIds = ids.filter { TerminalMacroValidator.isValidId(it) }
        if (validIds.isEmpty()) return@synchronized
        val cur = statePersistence.load()
        val newTombstones = validIds.map { SyncTombstone(it, atEpochMs) }
        val mergedTombstones = ProfileSyncMerger.mergeAndPruneTombstones(
            local = cur.macroTombstones,
            remote = newTombstones,
            nowEpochMs = atEpochMs,
            caseInsensitiveId = false,
        )
        statePersistence.save(cur.copy(macroTombstones = mergedTombstones))
    }

    /**
     * Builds and encrypts a portable non-secret backup bundle using [passphrase]
     * (zeroed immediately in `finally`). Requires the opt-in toggle ON and app unlocked.
     */
    @Throws(ProfileSyncError::class)
    fun exportEncryptedBackup(
        localProfiles: List<ServerProfile>,
        localMacros: List<TerminalMacro>,
        passphrase: CharArray,
        isLocked: Boolean,
        nowEpochMs: Long = clockMs(),
    ): Pair<ByteArray, List<String>> = MTLSPassphraseZeroizer.withZeroizedChars(passphrase) { pass ->
        if (!AppLockPolicy.allowsProfileBackupAndSync(isLocked = isLocked)) {
            throw ProfileSyncError.AppLocked
        }
        if (!isEnabled) {
            throw ProfileSyncError.SyncDisabled
        }
        val built = buildLocalPayload(localProfiles, localMacros, nowEpochMs)
        val encrypted = ProfileBackupCrypto.encrypt(built.payload, pass)
        encrypted to built.warnings
    }

    /**
     * Decrypts, validates, and LWW-merges an encrypted backup bundle into local profiles & macros.
     * Requires the opt-in toggle ON and app unlocked. Zeroes [passphrase] immediately.
     */
    @Throws(ProfileSyncError::class)
    fun importEncryptedBackup(
        bundleBytes: ByteArray,
        passphrase: CharArray,
        localProfiles: List<ServerProfile>,
        localMacros: List<TerminalMacro>,
        isLocked: Boolean,
        nowEpochMs: Long = clockMs(),
    ): ProfileSyncResult {
        val remotePayload = MTLSPassphraseZeroizer.withZeroizedChars(passphrase) { pass ->
            if (!AppLockPolicy.allowsProfileBackupAndSync(isLocked = isLocked)) {
                throw ProfileSyncError.AppLocked
            }
            if (!isEnabled) {
                throw ProfileSyncError.SyncDisabled
            }
            ProfileBackupCrypto.decryptAndValidate(bundleBytes, pass)
        }
        return mergeWithRemotePayload(
            localProfiles = localProfiles,
            localMacros = localMacros,
            remotePayload = remotePayload,
            nowEpochMs = nowEpochMs,
        )
    }

    /** Runs a two-way LWW merge against the configured [ProfileSyncBackend] (Block Store / Hub). */
    @Throws(ProfileSyncError::class)
    suspend fun syncWithBackend(
        localProfiles: List<ServerProfile>,
        localMacros: List<TerminalMacro>,
        isLocked: Boolean,
        nowEpochMs: Long = clockMs(),
    ): ProfileSyncResult {
        if (!AppLockPolicy.allowsProfileBackupAndSync(isLocked = isLocked)) {
            throw ProfileSyncError.AppLocked
        }
        if (!isEnabled) {
            throw ProfileSyncError.SyncDisabled
        }
        val syncBackend = backend ?: throw ProfileSyncError.TransportUnavailable
        if (!syncBackend.isAvailable()) {
            throw ProfileSyncError.TransportUnavailable
        }

        val remotePayload = syncBackend.readPayload()?.let { raw ->
            try {
                ProfileSyncSchemaGuard.decodeAndValidate(raw)
            } catch (_: ProfileSyncError) {
                // Corrupt or secret-tainted remote blob is discarded safely rather than
                // injecting unsafe fields into local stores.
                ProfileSyncPayload()
            }
        } ?: ProfileSyncPayload()

        val result = mergeWithRemotePayload(
            localProfiles = localProfiles,
            localMacros = localMacros,
            remotePayload = remotePayload,
            nowEpochMs = nowEpochMs,
        )
        val encoded = ProfileSyncSchemaGuard.encodeAndValidate(result.payload)
        syncBackend.writePayload(encoded)
        return result.copy(serializedByteCount = encoded.size)
    }

    private data class LocalPayloadBuildResult(
        val payload: ProfileSyncPayload,
        val excludedLocalProfiles: List<ServerProfile>,
        val excludedLocalMacros: List<TerminalMacro>,
        val warnings: List<String>,
    )

    private fun buildLocalPayload(
        localProfiles: List<ServerProfile>,
        localMacros: List<TerminalMacro>,
        nowEpochMs: Long,
    ): LocalPayloadBuildResult {
        val state = synchronized(lock) { statePersistence.load() }
        val aliases = state.localToCanonicalProfileIds
        val warnings = ArrayList<String>()

        val syncedProfiles = ArrayList<SyncedServerProfileRecord>()
        val excludedProfiles = ArrayList<ServerProfile>()
        for (profile in localProfiles) {
            val canonicalId = aliases[profile.id] ?: profile.id
            try {
                syncedProfiles.add(SyncedServerProfileRecord.fromProfile(profile, canonicalId = canonicalId))
            } catch (e: ProfileSyncError) {
                excludedProfiles.add(profile)
                warnings.add("Skipped syncing server \"${profile.urlString}\" (kept locally): ${e.userMessage}")
            }
        }

        val syncedMacros = ArrayList<SyncedTerminalMacroRecord>()
        val excludedMacros = ArrayList<TerminalMacro>()
        for (macro in localMacros) {
            try {
                syncedMacros.add(SyncedTerminalMacroRecord.fromMacro(macro))
            } catch (e: ProfileSyncError) {
                excludedMacros.add(macro)
                val safeLabel = if (ProfileSyncSchemaGuard.containsSecretPattern(macro.label)) macro.id else macro.label
                warnings.add("Skipped syncing macro \"$safeLabel\" (kept locally): ${e.userMessage}")
            }
        }

        val payload = ProfileSyncPayload(
            schemaVersion = ProfileSyncConfig.SCHEMA_VERSION,
            updatedAtEpochMs = nowEpochMs,
            profiles = syncedProfiles,
            profileTombstones = state.profileTombstones,
            macros = syncedMacros,
            macroTombstones = state.macroTombstones,
        )
        return LocalPayloadBuildResult(
            payload = payload,
            excludedLocalProfiles = excludedProfiles,
            excludedLocalMacros = excludedMacros,
            warnings = warnings,
        )
    }

    private fun mergeWithRemotePayload(
        localProfiles: List<ServerProfile>,
        localMacros: List<TerminalMacro>,
        remotePayload: ProfileSyncPayload,
        nowEpochMs: Long,
    ): ProfileSyncResult {
        val state = synchronized(lock) { statePersistence.load() }
        val aliases = state.localToCanonicalProfileIds
        val built = buildLocalPayload(localProfiles, localMacros, nowEpochMs)

        val merged = ProfileSyncMerger.merge(
            local = built.payload,
            remote = remotePayload,
            nowEpochMs = nowEpochMs,
        )
        val encoded = ProfileSyncSchemaGuard.encodeAndValidate(merged)

        // Reconcile canonical IDs back to local IDs so same-URL deduplication acts as a
        // non-destructive rename preserving mTLS identities, cookies, captures, and offline notes.
        // Also retain local profiles excluded by the zero-secret sync filter unless removed by a
        // newer/equal tombstone or superseded by a newer clean remote edit (real LWW merge loss).
        val localById = localProfiles.associateBy { it.id }
        val localByUrl = localProfiles.associateBy { it.urlString }
        val excludedProfileById = built.excludedLocalProfiles.associateBy { it.id }
        val mergedCanonicalIds = merged.profiles.map { it.id }.toSet()
        val profileTombstoneMap = merged.profileTombstones.associate { it.id.lowercase() to it.deletedAtEpochMs }

        val localIdByCanonical = HashMap<String, String>()
        for ((localId, canonicalId) in aliases) {
            if (localById.containsKey(localId)) {
                localIdByCanonical[canonicalId] = localId
            }
        }

        val nextAliases = LinkedHashMap<String, String>()
        val reconciledLocalProfiles = LinkedHashMap<String, ServerProfile>()
        val newRemoteProfiles = ArrayList<ServerProfile>()
        val usedLocalIds = HashSet<String>()

        for (record in merged.profiles) {
            var profile = try {
                record.toServerProfile()
            } catch (_: Exception) {
                continue
            }
            val mappedLocalId = localIdByCanonical[record.id]
            val sameUrlLocal = localByUrl[record.urlString]
            if (mappedLocalId != null && usedLocalIds.add(mappedLocalId)) {
                val localExisting = localById[mappedLocalId]
                val isExcludedLocal = excludedProfileById.containsKey(mappedLocalId)
                if (isExcludedLocal && localExisting != null && localExisting.updatedAtEpochMs > record.updatedAtEpochMs) {
                    reconciledLocalProfiles[mappedLocalId] = localExisting
                } else {
                    profile = profile.copy(
                        id = mappedLocalId,
                        createdAtEpochMs = minOf(
                            localExisting?.createdAtEpochMs ?: profile.createdAtEpochMs,
                            profile.createdAtEpochMs,
                        ),
                    )
                    reconciledLocalProfiles[mappedLocalId] = profile
                }
                if (mappedLocalId != record.id) {
                    nextAliases[mappedLocalId] = record.id
                }
            } else if (localById.containsKey(record.id) && usedLocalIds.add(record.id)) {
                val localExisting = localById[record.id]
                val isExcludedLocal = excludedProfileById.containsKey(record.id)
                if (isExcludedLocal && localExisting != null && localExisting.updatedAtEpochMs > record.updatedAtEpochMs) {
                    reconciledLocalProfiles[record.id] = localExisting
                } else {
                    profile = profile.copy(
                        createdAtEpochMs = minOf(
                            localExisting?.createdAtEpochMs ?: profile.createdAtEpochMs,
                            profile.createdAtEpochMs,
                        ),
                    )
                    reconciledLocalProfiles[record.id] = profile
                }
            } else if (!localById.containsKey(record.id) &&
                sameUrlLocal != null &&
                sameUrlLocal.id !in mergedCanonicalIds &&
                sameUrlLocal.origin == profile.origin &&
                sameUrlLocal.urlString == profile.urlString &&
                usedLocalIds.add(sameUrlLocal.id)
            ) {
                val isExcludedLocal = excludedProfileById.containsKey(sameUrlLocal.id)
                if (isExcludedLocal && sameUrlLocal.updatedAtEpochMs > record.updatedAtEpochMs) {
                    reconciledLocalProfiles[sameUrlLocal.id] = sameUrlLocal
                } else {
                    profile = profile.copy(
                        id = sameUrlLocal.id,
                        createdAtEpochMs = minOf(sameUrlLocal.createdAtEpochMs, profile.createdAtEpochMs),
                    )
                    reconciledLocalProfiles[sameUrlLocal.id] = profile
                }
                nextAliases[sameUrlLocal.id] = record.id
            } else {
                usedLocalIds.add(profile.id)
                newRemoteProfiles.add(profile)
            }
        }

        // Keep local profiles skipped from sync/backup unless tombstoned or superseded by a newer remote record.
        for (excluded in built.excludedLocalProfiles) {
            if (excluded.id in usedLocalIds) continue
            val canonicalId = aliases[excluded.id] ?: excluded.id
            val deletedAt = listOfNotNull(
                profileTombstoneMap[excluded.id.lowercase()],
                profileTombstoneMap[canonicalId.lowercase()],
            ).maxOrNull()
            if (deletedAt != null && deletedAt >= excluded.updatedAtEpochMs) {
                continue
            }
            val conflictingRemoteIdx = newRemoteProfiles.indexOfFirst { it.urlString == excluded.urlString }
            if (conflictingRemoteIdx >= 0) {
                val remoteProfile = newRemoteProfiles.removeAt(conflictingRemoteIdx)
                if (remoteProfile.updatedAtEpochMs >= excluded.updatedAtEpochMs) {
                    reconciledLocalProfiles[excluded.id] = remoteProfile.copy(
                        id = excluded.id,
                        createdAtEpochMs = minOf(excluded.createdAtEpochMs, remoteProfile.createdAtEpochMs),
                    )
                } else {
                    reconciledLocalProfiles[excluded.id] = excluded
                }
                usedLocalIds.add(excluded.id)
                if (remoteProfile.id != excluded.id) {
                    nextAliases[excluded.id] = remoteProfile.id
                }
                continue
            }
            usedLocalIds.add(excluded.id)
            reconciledLocalProfiles[excluded.id] = excluded
            if (canonicalId != excluded.id) {
                nextAliases[excluded.id] = canonicalId
            }
        }

        // Preserve existing local order for all surviving local profiles (including excluded local-only
        // profiles), then append newly discovered remote profiles in deterministic merged order.
        val profilesOut = ArrayList<ServerProfile>(reconciledLocalProfiles.size + newRemoteProfiles.size)
        for (local in localProfiles) {
            val surviving = reconciledLocalProfiles.remove(local.id)
            if (surviving != null) {
                profilesOut.add(surviving)
            }
        }
        profilesOut.addAll(newRemoteProfiles)

        // Retain local macros skipped from sync/backup unless removed by a newer/equal content
        // tombstone or superseded by a newer clean remote edit (real LWW merge loss).
        val macroTombstoneMap = merged.macroTombstones.associate { it.id to it.deletedAtEpochMs }
        val mergedMacrosById = LinkedHashMap<String, TerminalMacro>(merged.macros.size + built.excludedLocalMacros.size)
        for (record in merged.macros) {
            mergedMacrosById[record.id] = record.toTerminalMacro()
        }
        val localMacroIndexById = localMacros.withIndex().associate { (idx, macro) -> macro.id to idx }
        val survivingExcludedMacroIds = HashSet<String>()

        for (excluded in built.excludedLocalMacros) {
            val deletedAt = macroTombstoneMap[excluded.id]
            // Compare tombstones strictly against content `updatedAtEpochMs` so reordering
            // never resurrects a deleted macro.
            if (deletedAt != null && deletedAt >= excluded.updatedAtEpochMs) {
                continue
            }
            val remoteMacro = mergedMacrosById[excluded.id]
            if (remoteMacro != null) {
                val exOrderTs = if (excluded.orderUpdatedAtEpochMs > 0L) excluded.orderUpdatedAtEpochMs else excluded.updatedAtEpochMs
                val remOrderTs = if (remoteMacro.orderUpdatedAtEpochMs > 0L) remoteMacro.orderUpdatedAtEpochMs else remoteMacro.updatedAtEpochMs
                val orderWinner = when {
                    remOrderTs > exOrderTs -> remoteMacro
                    exOrderTs > remOrderTs -> excluded
                    remoteMacro.sortOrder < excluded.sortOrder -> remoteMacro
                    else -> excluded
                }
                if (remoteMacro.updatedAtEpochMs > excluded.updatedAtEpochMs) {
                    mergedMacrosById[excluded.id] = remoteMacro.copy(
                        sortOrder = orderWinner.sortOrder,
                        orderUpdatedAtEpochMs = orderWinner.orderUpdatedAtEpochMs,
                    )
                } else {
                    mergedMacrosById[excluded.id] = excluded.copy(
                        sortOrder = orderWinner.sortOrder,
                        orderUpdatedAtEpochMs = orderWinner.orderUpdatedAtEpochMs,
                    )
                    survivingExcludedMacroIds.add(excluded.id)
                }
            } else {
                mergedMacrosById[excluded.id] = excluded
                survivingExcludedMacroIds.add(excluded.id)
            }
        }

        val macroOrderComparator = compareBy<TerminalMacro> { it.sortOrder }
            .thenBy { it.orderUpdatedAtEpochMs }
            .thenBy { localMacroIndexById[it.id] ?: Int.MAX_VALUE }
            .thenBy { it.id }
        val allSortedMacros = mergedMacrosById.values.sortedWith(macroOrderComparator)
        val macrosOut = if (allSortedMacros.size <= TerminalMacroLimits.MAX_MACROS) {
            allSortedMacros
        } else {
            val excludedKept = allSortedMacros
                .filter { it.id in survivingExcludedMacroIds }
                .take(TerminalMacroLimits.MAX_MACROS)
            val remainingSlots = (TerminalMacroLimits.MAX_MACROS - excludedKept.size).coerceAtLeast(0)
            val syncedKept = allSortedMacros
                .filter { it.id !in survivingExcludedMacroIds }
                .take(remainingSlots)
            (excludedKept + syncedKept).sortedWith(macroOrderComparator)
        }

        synchronized(lock) {
            val latest = statePersistence.load()
            statePersistence.save(
                latest.copy(
                    profileTombstones = merged.profileTombstones,
                    macroTombstones = merged.macroTombstones,
                    localToCanonicalProfileIds = nextAliases,
                    lastSyncedAtEpochMs = nowEpochMs,
                ),
            )
        }

        return ProfileSyncResult(
            mergedProfiles = profilesOut,
            mergedMacros = macrosOut,
            payload = merged,
            serializedByteCount = encoded.size,
            syncedAtEpochMs = nowEpochMs,
            excludedLocalProfileIds = built.excludedLocalProfiles.map { it.id },
            excludedLocalMacroIds = built.excludedLocalMacros.map { it.id },
            warnings = built.warnings,
        )
    }
}
