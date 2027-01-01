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
    val revokeMtlsIdentity: Boolean = clearSessionState,
    val detachUnsentUserData: Boolean = clearSessionState,
)

/** Record of a non-destructive same-URL profile ID reconciliation during profile sync/import. */
data class ServerProfileIdRebinding(
    val localId: String,
    val remoteId: String,
    val urlString: String,
)

/** Lifecycle changes produced by [ServerStore.applyMergedProfiles] so callers run exact cleanup. */
data class ServerStoreMergeDiff(
    val removedProfiles: List<ServerProfile> = emptyList(),
    val originChangedProfiles: List<Pair<ServerProfile, ServerProfile>> = emptyList(),
    val reboundProfiles: List<ServerProfileIdRebinding> = emptyList(),
    val activeProfileWasRemoved: Boolean = false,
) {
    val hasLifecycleChanges: Boolean
        get() = removedProfiles.isNotEmpty() || originChangedProfiles.isNotEmpty()
}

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
            revokeMtlsIdentity = false,
            detachUnsentUserData = false,
        )

        ServerProfileMutationKind.ORIGIN_CHANGED,
        ServerProfileMutationKind.DELETED,
        -> ServerCleanupPlan(
            mutation = mutation,
            clearWebCaches = true,
            clearSessionState = true,
            revokeMtlsIdentity = true,
            detachUnsentUserData = true,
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

/**
 * Pure policy determining whether an authenticated, origin-validated `syncNavState`
 * bridge message should update a saved profile's [ServerKind] (PA-448).
 *
 * Rules:
 * - Requires `isAuthenticated == true` and `sourceOrigin == profileOrigin` (non-null).
 * - `payload.isHub == true` promotes any non-HUB profile (`UNKNOWN` or `STANDALONE`) to [ServerKind.HUB].
 * - `payload.isHub == false` promotes to [ServerKind.STANDALONE] ONLY when `currentKind == UNKNOWN`
 *   and `payload != NavStateSyncPayload.EMPTY` (ignoring the empty reset `apps/web` emits on logout
 *   immediately before `setAuthenticated(false)`). Never downgrades a known `HUB` to `STANDALONE`.
 */
object ServerKindReconciliationPolicy {
    fun resolveFromNavState(
        currentKind: ServerKind,
        payload: NavStateSyncPayload,
        isAuthenticated: Boolean,
        sourceOrigin: Origin?,
        profileOrigin: Origin?,
    ): ServerKind? {
        if (!isAuthenticated) return null
        if (sourceOrigin == null || profileOrigin == null || sourceOrigin != profileOrigin) return null
        if (payload.isHub) {
            return if (currentKind != ServerKind.HUB) ServerKind.HUB else null
        }
        if (currentKind != ServerKind.UNKNOWN) return null
        if (payload == NavStateSyncPayload.EMPTY) return null
        return ServerKind.STANDALONE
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
        colorTag: HostColorTag? = null,
        hostColorTags: Map<String, HostColorTag> = emptyMap(),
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
                colorTag = colorTag,
                hostColorTags = hostColorTags,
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
        updateColorTag: Boolean = false,
        colorTag: HostColorTag? = null,
        hostColorTags: Map<String, HostColorTag>? = null,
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
            colorTag = if (updateColorTag) colorTag else existing.colorTag,
            hostColorTags = hostColorTags?.let { HostColorTagValidator.sanitizeHostColorTags(it) }
                ?: existing.hostColorTags,
            updatedAtEpochMs = clockMs(),
        )
        val nextProfiles = current.profiles.toMutableList().apply { this[index] = updated }
        commitLocked(current.copy(profiles = nextProfiles))
        updated
    }

    /** Sets or clears a server-level optional safety [HostColorTag] without altering origin/auth. */
    fun setServerColorTag(id: String, colorTag: HostColorTag?): ServerProfile? = synchronized(lock) {
        val current = _state.value
        val index = current.profiles.indexOfFirst { it.id == id }
        if (index < 0) return@synchronized null
        val existing = current.profiles[index]
        if (existing.colorTag == colorTag) return@synchronized existing
        val updated = existing.copy(colorTag = colorTag, updatedAtEpochMs = clockMs())
        val nextProfiles = current.profiles.toMutableList().apply { this[index] = updated }
        commitLocked(current.copy(profiles = nextProfiles))
        updated
    }

    /** Sets or clears an optional per-Hub-host safety [HostColorTag] on a saved server profile. */
    fun setHostColorTag(
        profileId: String,
        hostId: String,
        colorTag: HostColorTag?,
    ): ServerProfile? = synchronized(lock) {
        val trimmedHostId = hostId.trim()
        if (!HostColorTagValidator.isValidHostId(trimmedHostId)) return@synchronized null
        val current = _state.value
        val index = current.profiles.indexOfFirst { it.id == profileId }
        if (index < 0) return@synchronized null
        val existing = current.profiles[index]
        val nextTags = existing.hostColorTags.toMutableMap()
        if (colorTag == null) {
            nextTags.remove(trimmedHostId)
        } else {
            nextTags[trimmedHostId] = colorTag
        }
        val sanitized = HostColorTagValidator.sanitizeHostColorTags(nextTags)
        if (sanitized == existing.hostColorTags) return@synchronized existing
        val updated = existing.copy(hostColorTags = sanitized, updatedAtEpochMs = clockMs())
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

    /**
     * Reconciles a saved profile's [ServerKind] from an authenticated, origin-validated
     * `syncNavState` bridge message (PA-448). Returns the newly persisted kind if changed,
     * or `null` when unchanged or rejected by [ServerKindReconciliationPolicy].
     */
    fun reconcileKindFromNavState(
        id: String,
        payload: NavStateSyncPayload,
        isAuthenticated: Boolean,
        sourceOrigin: Origin?,
    ): ServerKind? {
        val existing = profile(id) ?: return null
        val nextKind = ServerKindReconciliationPolicy.resolveFromNavState(
            currentKind = existing.kind,
            payload = payload,
            isAuthenticated = isAuthenticated,
            sourceOrigin = sourceOrigin,
            profileOrigin = existing.origin,
        ) ?: return null
        updateProbeMetadata(id = id, kind = nextKind)
        return nextKind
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

    /**
     * Applies a merged non-secret profile list (from encrypted backup import or Block Store /
     * Hub sync), preserving device-local metadata (`lastVersion`, `lastConnectedAtEpochMs`)
     * on same-origin profiles, reconciling same-URL cross-device ID collisions as non-destructive
     * renames, and returning exact [ServerStoreMergeDiff] records for truly removed or
     * origin-changed profiles so callers run targeted cleanup (mTLS, cookies, caches).
     */
    fun applyMergedProfiles(incomingProfiles: List<ServerProfile>): ServerStoreMergeDiff = synchronized(lock) {
        val current = _state.value
        val existingById = current.profiles.associateBy { it.id }
        val existingByUrl = current.profiles.associateBy { it.urlString }
        val incomingIds = incomingProfiles.map { it.id }.toSet()

        val nextProfiles = ArrayList<ServerProfile>(incomingProfiles.size)
        val retainedLocalIds = HashSet<String>()
        val originChanged = ArrayList<Pair<ServerProfile, ServerProfile>>()
        val rebindings = ArrayList<ServerProfileIdRebinding>()
        val seenUrls = HashSet<String>()

        for (incoming in incomingProfiles) {
            if (Origin.fromUrlString(incoming.urlString) == null) continue
            if (!seenUrls.add(incoming.urlString)) continue

            val sameIdExisting = existingById[incoming.id]
            val sameUrlExisting = if (sameIdExisting == null) existingByUrl[incoming.urlString] else null

            when {
                sameIdExisting != null -> {
                    retainedLocalIds.add(sameIdExisting.id)
                    val sameOrigin = sameIdExisting.origin == incoming.origin
                    val merged = incoming.copy(
                        lastVersion = if (sameOrigin) (sameIdExisting.lastVersion ?: incoming.lastVersion) else null,
                        lastConnectedAtEpochMs = if (sameOrigin) {
                            sameIdExisting.lastConnectedAtEpochMs ?: incoming.lastConnectedAtEpochMs
                        } else {
                            null
                        },
                        createdAtEpochMs = minOf(sameIdExisting.createdAtEpochMs, incoming.createdAtEpochMs),
                    )
                    if (!sameOrigin) {
                        originChanged.add(sameIdExisting to merged)
                    }
                    nextProfiles.add(merged)
                }

                sameUrlExisting != null &&
                    sameUrlExisting.id !in incomingIds &&
                    sameUrlExisting.id !in retainedLocalIds &&
                    sameUrlExisting.origin == incoming.origin -> {
                    retainedLocalIds.add(sameUrlExisting.id)
                    rebindings.add(
                        ServerProfileIdRebinding(
                            localId = sameUrlExisting.id,
                            remoteId = incoming.id,
                            urlString = incoming.urlString,
                        ),
                    )
                    val rebound = incoming.copy(
                        id = sameUrlExisting.id,
                        lastVersion = sameUrlExisting.lastVersion ?: incoming.lastVersion,
                        lastConnectedAtEpochMs = sameUrlExisting.lastConnectedAtEpochMs ?: incoming.lastConnectedAtEpochMs,
                        createdAtEpochMs = sameUrlExisting.createdAtEpochMs,
                    )
                    nextProfiles.add(rebound)
                }

                else -> {
                    nextProfiles.add(incoming)
                }
            }
        }

        val removed = current.profiles.filter { it.id !in retainedLocalIds }
        val prevActiveId = current.activeProfileId
        val activeStillPresent = prevActiveId != null && nextProfiles.any { it.id == prevActiveId }
        val nextActiveId = if (activeStillPresent) prevActiveId else nextProfiles.firstOrNull()?.id
        val activeRemoved = prevActiveId != null && !activeStillPresent

        commitLocked(ServerStoreSnapshot(profiles = nextProfiles, activeProfileId = nextActiveId))
        ServerStoreMergeDiff(
            removedProfiles = removed,
            originChangedProfiles = originChanged,
            reboundProfiles = rebindings,
            activeProfileWasRemoved = activeRemoved,
        )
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
