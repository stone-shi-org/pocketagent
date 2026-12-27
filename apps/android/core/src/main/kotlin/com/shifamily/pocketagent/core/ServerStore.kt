package com.shifamily.pocketagent.core

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import java.util.UUID

/** Errors returned by [ServerStore] CRUD operations. */
sealed class ServerStoreError(val userMessage: String) : Exception(userMessage) {
    data class InvalidUrl(val validationError: ServerURLValidationError) :
        ServerStoreError(validationError.userMessage)

    data class DuplicateUrl(val normalizedUrl: String) :
        ServerStoreError("A server with URL $normalizedUrl is already saved.")

    data object NotFound : ServerStoreError("The selected server could not be found.")
}

/**
 * Abstraction for persisting serialized [ServerStore] state.
 *
 * In `:app`, this is implemented using Android Keystore + Tink AEAD encrypted storage
 * excluded from Android Auto Backup. In `:core:test`, [InMemoryServerStorePersistence] is used.
 */
interface ServerStorePersistence {
    fun load(): ByteArray?
    fun save(data: ByteArray)
}

class InMemoryServerStorePersistence(initialData: ByteArray? = null) : ServerStorePersistence {
    private val lock = Any()
    private var storage: ByteArray? = initialData?.copyOf()

    override fun load(): ByteArray? = synchronized(lock) { storage?.copyOf() }

    override fun save(data: ByteArray) {
        synchronized(lock) {
            storage = data.copyOf()
        }
    }
}

enum class ServerProfileMutationKind {
    SAME_ORIGIN_METADATA_OR_PATH_EDIT,
    ORIGIN_CHANGED,
    DELETED,
}

data class ServerCleanupPlan(
    val mutation: ServerProfileMutationKind,
    val clearWebCaches: Boolean,
    val clearSessionState: Boolean,
)

object ServerLifecycleCleanupPolicy {
    fun classifyEdit(previous: ServerProfile, updated: ServerProfile): ServerProfileMutationKind =
        if (previous.origin == updated.origin) {
            ServerProfileMutationKind.SAME_ORIGIN_METADATA_OR_PATH_EDIT
        } else {
            ServerProfileMutationKind.ORIGIN_CHANGED
        }

    fun plan(mutation: ServerProfileMutationKind): ServerCleanupPlan = when (mutation) {
        ServerProfileMutationKind.SAME_ORIGIN_METADATA_OR_PATH_EDIT -> ServerCleanupPlan(
            mutation = mutation,
            clearWebCaches = false,
            clearSessionState = false,
        )

        ServerProfileMutationKind.ORIGIN_CHANGED,
        ServerProfileMutationKind.DELETED,
        -> ServerCleanupPlan(
            mutation = mutation,
            clearWebCaches = true,
            clearSessionState = true,
        )
    }

    fun detachedServerReason(
        previousProfile: ServerProfile,
        mutation: ServerProfileMutationKind,
    ): String {
        val originLabel = previousProfile.origin?.serialized ?: previousProfile.urlString
        return when (mutation) {
            ServerProfileMutationKind.DELETED ->
                "Belongs to \"${previousProfile.name}\" ($originLabel), which was removed. Discard explicitly when no longer needed."

            ServerProfileMutationKind.ORIGIN_CHANGED ->
                "Belongs to \"${previousProfile.name}\" ($originLabel) — server URL changed. Discard explicitly when no longer needed."

            ServerProfileMutationKind.SAME_ORIGIN_METADATA_OR_PATH_EDIT ->
                "Server \"${previousProfile.name}\" was updated."
        }
    }
}

@Serializable
private data class PersistedServerState(
    val profiles: List<ServerProfile> = emptyList(),
    val activeProfileId: String? = null,
)

data class ServerStoreSnapshot(
    val profiles: List<ServerProfile> = emptyList(),
    val activeProfileId: String? = null,
) {
    val activeProfile: ServerProfile?
        get() = activeProfileId?.let { id -> profiles.firstOrNull { it.id == id } }
}

/**
 * Manages the ordered list of saved PocketAgent servers and the active selection.
 *
 * Never stores credentials, passwords, or auth tokens.
 */
class ServerStore(
    private val persistence: ServerStorePersistence = InMemoryServerStorePersistence(),
    private val clockMs: () -> Long = { System.currentTimeMillis() },
) {
    private val lock = Any()
    private val json = Json {
        ignoreUnknownKeys = true
        encodeDefaults = true
    }

    private val _state: MutableStateFlow<ServerStoreSnapshot>
    val state: StateFlow<ServerStoreSnapshot>

    init {
        val loaded = loadPersisted()
        _state = MutableStateFlow(loaded)
        state = _state.asStateFlow()
    }

    val profiles: List<ServerProfile>
        get() = _state.value.profiles

    val activeProfileId: String?
        get() = _state.value.activeProfileId

    val activeProfile: ServerProfile?
        get() = _state.value.activeProfile

    fun profile(id: String): ServerProfile? = _state.value.profiles.firstOrNull { it.id == id }

    fun profileMatchingUrl(rawUrl: String): ServerProfile? {
        val normalized = try {
            ServerURLNormalizer.normalize(rawUrl)
        } catch (_: ServerURLValidationError) {
            return null
        }
        return _state.value.profiles.firstOrNull { it.urlString == normalized }
    }

    @Throws(ServerStoreError::class)
    fun add(
        name: String,
        urlString: String,
        id: String = UUID.randomUUID().toString(),
        kind: ServerKind = ServerKind.UNKNOWN,
        lastVersion: String? = null,
        select: Boolean = true,
    ): ServerProfile = synchronized(lock) {
        val now = clockMs()
        val profile = try {
            ServerProfile.create(
                id = id,
                name = name,
                urlString = urlString,
                kind = kind,
                lastVersion = lastVersion,
                createdAtEpochMs = now,
                updatedAtEpochMs = now,
            )
        } catch (e: ServerURLValidationError) {
            throw ServerStoreError.InvalidUrl(e)
        }

        val current = _state.value
        if (current.profiles.any { it.urlString == profile.urlString }) {
            throw ServerStoreError.DuplicateUrl(profile.urlString)
        }

        val nextProfiles = current.profiles + profile
        val nextActiveId = if (select || current.activeProfileId == null) profile.id else current.activeProfileId
        commitLocked(ServerStoreSnapshot(nextProfiles, nextActiveId))
        profile
    }

    @Throws(ServerStoreError::class)
    fun update(
        id: String,
        name: String,
        urlString: String,
        kind: ServerKind? = null,
        lastVersion: String? = null,
    ): ServerProfile = synchronized(lock) {
        val current = _state.value
        val index = current.profiles.indexOfFirst { it.id == id }
        if (index < 0) throw ServerStoreError.NotFound

        val normalized = try {
            ServerURLNormalizer.normalize(urlString)
        } catch (e: ServerURLValidationError) {
            throw ServerStoreError.InvalidUrl(e)
        }

        if (current.profiles.any { it.id != id && it.urlString == normalized }) {
            throw ServerStoreError.DuplicateUrl(normalized)
        }

        val existing = current.profiles[index]
        val trimmedName = name.trim()
        val resolvedName = trimmedName.ifEmpty { ServerURLNormalizer.defaultDisplayName(normalized) }
        val updated = existing.copy(
            name = resolvedName,
            urlString = normalized,
            kind = kind ?: existing.kind,
            lastVersion = lastVersion ?: existing.lastVersion,
            updatedAtEpochMs = clockMs(),
        )
        val nextProfiles = current.profiles.toMutableList().apply { this[index] = updated }
        commitLocked(current.copy(profiles = nextProfiles))
        updated
    }

    fun updateProbeMetadata(
        id: String,
        kind: ServerKind? = null,
        version: String? = null,
        connectedAtEpochMs: Long? = null,
    ) = synchronized(lock) {
        val current = _state.value
        val index = current.profiles.indexOfFirst { it.id == id }
        if (index < 0) return@synchronized
        val existing = current.profiles[index]
        val updated = existing.copy(
            kind = if (kind != null && kind != ServerKind.UNKNOWN) kind else existing.kind,
            lastVersion = version ?: existing.lastVersion,
            lastConnectedAtEpochMs = connectedAtEpochMs ?: existing.lastConnectedAtEpochMs,
        )
        if (updated == existing) return@synchronized
        val nextProfiles = current.profiles.toMutableList().apply { this[index] = updated }
        commitLocked(current.copy(profiles = nextProfiles))
    }

    fun select(id: String?): Boolean = synchronized(lock) {
        val current = _state.value
        if (id == null) {
            commitLocked(current.copy(activeProfileId = null))
            return@synchronized true
        }
        if (current.profiles.none { it.id == id }) return@synchronized false
        commitLocked(current.copy(activeProfileId = id))
        true
    }

    fun delete(id: String): ServerProfile? = synchronized(lock) {
        val current = _state.value
        val index = current.profiles.indexOfFirst { it.id == id }
        if (index < 0) return@synchronized null

        val removed = current.profiles[index]
        val nextProfiles = current.profiles.toMutableList().apply { removeAt(index) }
        val nextActiveId = when {
            current.activeProfileId != id -> current.activeProfileId
            nextProfiles.isEmpty() -> null
            else -> nextProfiles[minOf(index, nextProfiles.lastIndex)].id
        }
        commitLocked(ServerStoreSnapshot(nextProfiles, nextActiveId))
        removed
    }

    fun move(fromIndex: Int, toIndex: Int) = synchronized(lock) {
        val current = _state.value
        if (fromIndex !in current.profiles.indices || toIndex !in current.profiles.indices || fromIndex == toIndex) {
            return@synchronized
        }
        val nextProfiles = current.profiles.toMutableList()
        val item = nextProfiles.removeAt(fromIndex)
        nextProfiles.add(toIndex, item)
        commitLocked(current.copy(profiles = nextProfiles))
    }

    private fun commitLocked(next: ServerStoreSnapshot) {
        _state.value = next
        val persisted = PersistedServerState(next.profiles, next.activeProfileId)
        persistence.save(json.encodeToString(persisted).toByteArray(Charsets.UTF_8))
    }

    private fun loadPersisted(): ServerStoreSnapshot {
        val raw = persistence.load() ?: return ServerStoreSnapshot()
        return try {
            val decoded = json.decodeFromString<PersistedServerState>(raw.toString(Charsets.UTF_8))
            val sanitized = decoded.profiles.filter { Origin.fromUrlString(it.urlString) != null }
            val active = decoded.activeProfileId?.takeIf { id -> sanitized.any { it.id == id } }
                ?: sanitized.firstOrNull()?.id
            ServerStoreSnapshot(profiles = sanitized, activeProfileId = active)
        } catch (_: Exception) {
            ServerStoreSnapshot()
        }
    }
}
