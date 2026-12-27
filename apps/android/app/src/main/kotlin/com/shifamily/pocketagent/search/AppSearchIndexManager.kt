package com.shifamily.pocketagent.search

import android.content.Context
import androidx.appsearch.app.AppSearchSchema
import androidx.appsearch.app.AppSearchSchema.StringPropertyConfig
import androidx.appsearch.app.AppSearchSession
import androidx.appsearch.app.GenericDocument
import androidx.appsearch.app.PutDocumentsRequest
import androidx.appsearch.app.SearchSpec
import androidx.appsearch.app.SetSchemaRequest
import androidx.appsearch.localstorage.LocalStorage
import com.google.common.util.concurrent.ListenableFuture
import com.shifamily.pocketagent.core.AppSearchConstants
import com.shifamily.pocketagent.core.AppSearchDomain
import com.shifamily.pocketagent.core.AppSearchIndexItem
import com.shifamily.pocketagent.core.AppSearchItemKind
import com.shifamily.pocketagent.core.AppSearchLimits
import com.shifamily.pocketagent.core.AppSearchPendingFlush
import com.shifamily.pocketagent.core.AppSearchRequestValidator
import com.shifamily.pocketagent.core.AppSearchResyncReason
import com.shifamily.pocketagent.core.AppSearchSearchHit
import com.shifamily.pocketagent.core.AppSearchSyncRequest
import com.shifamily.pocketagent.core.AppSearchSyncState
import com.shifamily.pocketagent.core.ServerProfile
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import java.util.concurrent.Executor
import java.util.concurrent.atomic.AtomicLong
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

data class AppSearchUiState(
    val isEnabled: Boolean = false,
)

/**
 * Opt-in, strictly app-private, local-only Android AppSearch (`LocalStorage`) title index manager.
 *
 * - Default **OFF** (`Index Titles for Quick Search` toggle in `ServerSwitcherSheet`).
 * - Uses `androidx.appsearch.localstorage.LocalStorage` ONLY (zero cloud sync, zero
 *   Play Services sync, not exposed to system-wide OS search, excluded from Android backups).
 * - Powers in-app Quick Search (`Ctrl+K` `CommandPaletteDialog`) via [searchTitleHits] / [searchTitles].
 * - Schema strictly stores ONLY `{ id (opaque SHA-256), kind, title, route }` under
 *   per-server namespace `com.shifamily.pocketagent.server.<serverId>` — zero note bodies,
 *   secrets, transcripts, prompts, or terminal output.
 * - Buffers incoming `syncSpotlightItems` strictly in RAM while locked or disabled and
 *   emits `resyncEvents` (`pocketagent:native-spotlight-resync`) on enable/unlock.
 * - Wipes immediately on logout, server deletion, origin edit, or toggle off.
 */
class AppSearchIndexManager(
    context: Context,
    private val databaseName: String = AppSearchConstants.DATABASE_NAME,
) {
    private val appContext = context.applicationContext
    private val prefs = appContext.getSharedPreferences(AppSearchConstants.PREFS_NAME, Context.MODE_PRIVATE)
    private val ioScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val stateLock = Any()
    private val storageMutex = Mutex()
    private val wipeGeneration = AtomicLong(0L)

    @Volatile
    private var session: AppSearchSession? = null

    private val syncState: AppSearchSyncState

    private val _uiState: MutableStateFlow<AppSearchUiState>
    val uiState: StateFlow<AppSearchUiState>

    private val _revision = MutableStateFlow(0)
    val revision: StateFlow<Int> = _revision.asStateFlow()

    private val _resyncEvents = MutableSharedFlow<AppSearchResyncReason>(extraBufferCapacity = 8)
    val resyncEvents: SharedFlow<AppSearchResyncReason> = _resyncEvents.asSharedFlow()

    init {
        // Opt-in strictly OFF by default until the user enables it in ServerSwitcherSheet.
        val enabled = prefs.getBoolean(AppSearchConstants.ENABLED_PREF_KEY, false)
        syncState = AppSearchSyncState(initialEnabled = enabled, initialLocked = false)
        _uiState = MutableStateFlow(AppSearchUiState(isEnabled = enabled))
        uiState = _uiState.asStateFlow()
    }

    val isEnabled: Boolean
        get() = _uiState.value.isEnabled

    /**
     * Toggles local-only AppSearch title indexing.
     *
     * - Disabling clears every in-memory pending buffer and immediately wipes ALL documents.
     * - Enabling while locked keeps pending items buffered until unlock (zero writes).
     * - Enabling while unlocked indexes eligible server names, flushes buffered requests,
     *   and emits [AppSearchResyncReason.ENABLED] for mounted WebViews.
     */
    fun setEnabled(
        enabled: Boolean,
        profiles: List<ServerProfile> = emptyList(),
        isLocked: Boolean? = null,
    ) {
        prefs.edit().putBoolean(AppSearchConstants.ENABLED_PREF_KEY, enabled).apply()
        _uiState.value = AppSearchUiState(isEnabled = enabled)

        val transition = synchronized(stateLock) {
            syncState.setEnabled(enabled = enabled, isLockedOverride = isLocked)
        }
        bumpRevision()
        if (transition.shouldWipeAll) {
            wipeAll(extraProfiles = profiles)
            return
        }
        if (synchronized(stateLock) { syncState.isLocked }) {
            return
        }
        syncServerProfiles(profiles)
        applyFlushedRequests(transition.flushed, profiles)
        if (transition.shouldRequestWebResync) {
            _resyncEvents.tryEmit(AppSearchResyncReason.ENABLED)
        }
    }

    /** Synchronizes App Lock state so nothing is indexed while locked and deferred syncs apply on unlock. */
    fun setLocked(locked: Boolean, profiles: List<ServerProfile> = emptyList()) {
        val transition = synchronized(stateLock) {
            syncState.setLocked(locked)
        }
        bumpRevision()
        if (locked) return
        if (transition.shouldSyncServerProfiles) {
            syncServerProfiles(profiles)
        }
        applyFlushedRequests(transition.flushed, profiles)
        if (transition.shouldRequestWebResync) {
            _resyncEvents.tryEmit(AppSearchResyncReason.UNLOCKED)
        }
    }

    /** Keeps saved Server/Hub display names indexed when enabled & unlocked and prunes deleted servers. */
    fun syncServerProfiles(profiles: List<ServerProfile>) {
        val currentNamespaces = profiles.map { AppSearchDomain.namespaceForServer(it.id) }.toSet()
        val staleNamespaces = trackedNamespaces().subtract(currentNamespaces).toList()
        if (staleNamespaces.isNotEmpty()) {
            deleteNamespaces(staleNamespaces)
        }
        val canIndexAny = synchronized(stateLock) { syncState.isEnabled && !syncState.isLocked }
        if (!canIndexAny) return

        for (profile in profiles) {
            syncServerProfile(profile)
        }
    }

    fun syncServerProfile(profile: ServerProfile) {
        val serverId = profile.id.lowercase()
        val canIndex = synchronized(stateLock) { syncState.canIndexServerProfile(serverId) }
        if (!canIndex) return
        val safeTitle = AppSearchRequestValidator.sanitizeTitleForIndex(profile.name) ?: return
        val item = AppSearchIndexItem(
            id = AppSearchDomain.opaqueServerItemId(serverId),
            kind = AppSearchItemKind.SERVER,
            title = safeTitle,
            route = "#/",
        )
        enqueueIndex(
            items = listOf(item),
            serverId = serverId,
            replaceNamespace = false,
        )
    }

    /**
     * Indexes validated `{ id, kind, title, route }` items from `syncSpotlightItems`, scoped
     * strictly to `profile`'s authoritative namespace. Buffers in RAM while disabled or locked.
     */
    fun syncWebItems(
        request: AppSearchSyncRequest,
        profile: ServerProfile?,
        isLocked: Boolean? = null,
    ) {
        if (profile == null) return
        if (isLocked == true) {
            deferWebItems(request, profile)
            return
        }
        val serverId = profile.id.lowercase()
        val readyRequest = synchronized(stateLock) {
            syncState.receiveWebSync(request, serverId)
        } ?: return
        indexWebRequest(readyRequest, serverId = serverId, serverName = profile.name)
    }

    /** Buffers a `syncSpotlightItems` request deferred by App Lock strictly in memory (zero writes). */
    fun deferWebItems(request: AppSearchSyncRequest, profile: ServerProfile?) {
        if (profile == null) return
        synchronized(stateLock) {
            syncState.deferWebSync(request, profile.id.lowercase())
        }
    }

    fun handleLogin(profile: ServerProfile?, isLocked: Boolean? = null) {
        if (profile == null) return
        val canIndex = synchronized(stateLock) {
            syncState.handleLogin(profile.id.lowercase())
        }
        if (canIndex && isLocked != true) {
            syncServerProfile(profile)
        }
    }

    /** Immediately wipes a server's AppSearch namespace and pending buffer on logout. */
    fun handleLogout(profile: ServerProfile?) {
        if (profile == null) return
        synchronized(stateLock) {
            syncState.handleLogout(profile.id.lowercase())
        }
        wipeServer(profile.id)
    }

    /** Clears any buffered in-memory sync when switching away from [fromServerId]. */
    fun handleServerSwitched(fromServerId: String?) {
        if (fromServerId.isNullOrBlank()) return
        synchronized(stateLock) {
            syncState.handleServerSwitched(fromServerId.lowercase())
        }
    }

    /** Immediately wipes a server's AppSearch namespace and pending buffer on deletion or origin edit. */
    fun handleServerDeleted(profile: ServerProfile) {
        synchronized(stateLock) {
            syncState.handleServerDeleted(profile.id.lowercase())
        }
        wipeServer(profile.id)
    }

    fun wipeServer(serverId: String) {
        val namespace = AppSearchDomain.namespaceForServer(serverId)
        deleteNamespaces(listOf(namespace))
    }

    /** Immediately wipes EVERY document across ALL namespaces in the local AppSearch store. */
    fun wipeAll(extraProfiles: List<ServerProfile> = emptyList()) {
        val targetGen = wipeGeneration.incrementAndGet()
        val namespaces = LinkedHashSet(trackedNamespaces())
        for (profile in extraProfiles) {
            namespaces.add(AppSearchDomain.namespaceForServer(profile.id))
        }
        prefs.edit().remove(AppSearchConstants.TRACKED_DOMAINS_PREF_KEY).apply()

        ioScope.launch {
            storageMutex.withLock {
                try {
                    val activeSession = getOrCreateSessionLocked() ?: return@withLock
                    activeSession.removeAsync("", SearchSpec.Builder().build()).awaitFuture()
                    // Re-verify no tracked namespaces persisted if no newer enable occurred.
                    if (wipeGeneration.get() == targetGen) {
                        prefs.edit().remove(AppSearchConstants.TRACKED_DOMAINS_PREF_KEY).apply()
                    }
                } catch (_: Throwable) {
                } finally {
                    bumpRevision()
                }
            }
        }
    }

    /**
     * Searches locally indexed titles (only while enabled and unlocked) and pairs each
     * sanitized `{ id, kind, title, route }` result with its validated owning `serverId`.
     *
     * Used by the in-app Quick Search (`Ctrl+K` `CommandPaletteDialog`).
     */
    suspend fun searchTitleHits(
        query: String,
        serverId: String? = null,
        isLocked: Boolean = false,
        limit: Int = 25,
    ): List<AppSearchSearchHit> {
        val allowed = synchronized(stateLock) { syncState.isEnabled && !syncState.isLocked && !isLocked }
        if (!allowed) return emptyList()
        val rawTrimmed = query.trim()
        val searchQuery = if (rawTrimmed.isEmpty()) {
            ""
        } else {
            val sanitized = AppSearchRequestValidator.sanitizeSearchQuery(rawTrimmed)
            if (sanitized.isEmpty()) return emptyList()
            sanitized
        }
        return storageMutex.withLock {
            val stillAllowed = synchronized(stateLock) { syncState.isEnabled && !syncState.isLocked && !isLocked }
            if (!stillAllowed) return@withLock emptyList()
            val activeSession = getOrCreateSessionLocked() ?: return@withLock emptyList()
            val specBuilder = SearchSpec.Builder()
                .addFilterSchemas(AppSearchConstants.SCHEMA_TYPE_TITLE_ITEM)
                .setResultCountPerPage(limit.coerceIn(1, AppSearchLimits.MAX_ITEMS_PER_SYNC))
            if (!serverId.isNullOrBlank()) {
                specBuilder.addFilterNamespaces(AppSearchDomain.namespaceForServer(serverId))
            }
            val searchResults = try {
                activeSession.search(searchQuery, specBuilder.build())
            } catch (_: Throwable) {
                return@withLock emptyList()
            }
            try {
                val page = searchResults.nextPageAsync.awaitFuture()
                page.mapNotNull { result ->
                    documentToHit(result.genericDocument)
                }
            } catch (_: Throwable) {
                emptyList()
            } finally {
                searchResults.close()
            }
        }
    }

    /**
     * Searches locally indexed titles (only while enabled and unlocked).
     * Returns strictly `{ id, kind, title, route }` entries.
     */
    suspend fun searchTitles(
        query: String,
        serverId: String? = null,
        isLocked: Boolean = false,
        limit: Int = 25,
    ): List<AppSearchIndexItem> =
        searchTitleHits(query = query, serverId = serverId, isLocked = isLocked, limit = limit)
            .map { it.item }

    /**
     * Returns the total number of documents currently persisted in local AppSearch storage
     * after draining any queued writes/wipes.
     */
    suspend fun indexedDocumentCount(): Int = storageMutex.withLock {
        val activeSession = getOrCreateSessionLocked() ?: return@withLock 0
        val spec = SearchSpec.Builder()
            .addFilterSchemas(AppSearchConstants.SCHEMA_TYPE_TITLE_ITEM)
            .setResultCountPerPage(AppSearchLimits.MAX_ITEMS_PER_SYNC)
            .build()
        val searchResults = activeSession.search("", spec)
        try {
            var total = 0
            while (true) {
                val page = searchResults.nextPageAsync.awaitFuture()
                if (page.isEmpty()) break
                total += page.size
            }
            total
        } finally {
            searchResults.close()
        }
    }

    /** Suspends until all previously queued writes/wipes have finished executing. */
    suspend fun awaitIdle() {
        val job = ioScope.launch {
            storageMutex.withLock { }
        }
        job.join()
    }

    private fun applyFlushedRequests(
        flushed: List<AppSearchPendingFlush>,
        profiles: List<ServerProfile>,
    ) {
        val canIndex = synchronized(stateLock) { syncState.isEnabled && !syncState.isLocked }
        if (!canIndex) return
        val namesById = profiles.associate { it.id.lowercase() to it.name }
        for (entry in flushed) {
            if (profiles.isNotEmpty() && entry.serverId !in namesById) continue
            indexWebRequest(
                request = entry.request,
                serverId = entry.serverId,
                serverName = namesById[entry.serverId],
            )
        }
    }

    private fun indexWebRequest(
        request: AppSearchSyncRequest,
        serverId: String,
        serverName: String?,
    ) {
        val canIndex = synchronized(stateLock) { syncState.canIndexServerProfile(serverId) }
        if (!canIndex) return

        val items = request.items.take(AppSearchLimits.MAX_ITEMS_PER_SYNC).toMutableList()
        if (items.none { it.kind == AppSearchItemKind.SERVER } && !serverName.isNullOrBlank()) {
            val safeName = AppSearchRequestValidator.sanitizeTitleForIndex(serverName)
            if (safeName != null) {
                items.add(
                    0,
                    AppSearchIndexItem(
                        id = AppSearchDomain.opaqueServerItemId(serverId),
                        kind = AppSearchItemKind.SERVER,
                        title = safeName,
                        route = "#/",
                    ),
                )
            }
        }
        enqueueIndex(
            items = items.take(AppSearchLimits.MAX_ITEMS_PER_SYNC),
            serverId = serverId,
            replaceNamespace = true,
        )
    }

    private fun enqueueIndex(
        items: List<AppSearchIndexItem>,
        serverId: String,
        replaceNamespace: Boolean,
    ) {
        val capturedGen = wipeGeneration.get()
        val namespace = AppSearchDomain.namespaceForServer(serverId)

        ioScope.launch {
            storageMutex.withLock {
                // Re-check generation, opt-in toggle, lock state, and logout before touching disk.
                val stillAllowed = wipeGeneration.get() == capturedGen && synchronized(stateLock) {
                    syncState.canIndexServerProfile(serverId)
                }
                if (!stillAllowed) return@withLock

                try {
                    val activeSession = getOrCreateSessionLocked() ?: return@withLock
                    if (replaceNamespace) {
                        val removeSpec = SearchSpec.Builder()
                            .addFilterNamespaces(namespace)
                            .build()
                        activeSession.removeAsync("", removeSpec).awaitFuture()
                    }
                    if (items.isEmpty()) {
                        bumpRevision()
                        return@withLock
                    }

                    // Re-check once more before putAsync so a concurrent toggle-off never leaves docs behind.
                    val stillAllowedBeforePut = wipeGeneration.get() == capturedGen && synchronized(stateLock) {
                        syncState.canIndexServerProfile(serverId)
                    }
                    if (!stillAllowedBeforePut) return@withLock

                    recordTrackedNamespace(namespace)
                    val documents = items.map { item ->
                        val docId = AppSearchDomain.opaqueDocumentId(serverId, item)
                        // Store STRICTLY { id, kind, title, route } — zero bodies, prompts, transcripts, or secrets.
                        GenericDocument.Builder<GenericDocument.Builder<*>>(
                            namespace,
                            docId,
                            AppSearchConstants.SCHEMA_TYPE_TITLE_ITEM,
                        )
                            .setPropertyString(AppSearchConstants.PROP_KIND, item.kind.wireValue)
                            .setPropertyString(AppSearchConstants.PROP_TITLE, item.title)
                            .setPropertyString(AppSearchConstants.PROP_ROUTE, item.route)
                            .build()
                    }
                    val putRequest = PutDocumentsRequest.Builder()
                        .addGenericDocuments(documents)
                        .build()
                    activeSession.putAsync(putRequest).awaitFuture()
                    bumpRevision()
                } catch (_: Throwable) {
                }
            }
        }
    }

    private fun deleteNamespaces(namespaces: List<String>) {
        if (namespaces.isEmpty()) return
        val remaining = LinkedHashSet(trackedNamespaces())
        remaining.removeAll(namespaces.toSet())
        saveTrackedNamespaces(remaining)

        ioScope.launch {
            storageMutex.withLock {
                try {
                    val activeSession = getOrCreateSessionLocked() ?: return@withLock
                    val spec = SearchSpec.Builder()
                        .addFilterNamespaces(namespaces)
                        .build()
                    activeSession.removeAsync("", spec).awaitFuture()
                } catch (_: Throwable) {
                } finally {
                    bumpRevision()
                }
            }
        }
    }

    private suspend fun getOrCreateSessionLocked(): AppSearchSession? {
        session?.let { return it }
        return try {
            val searchContext = LocalStorage.SearchContext.Builder(appContext, databaseName).build()
            val created = LocalStorage.createSearchSessionAsync(searchContext).awaitFuture()
            val schema = AppSearchSchema.Builder(AppSearchConstants.SCHEMA_TYPE_TITLE_ITEM)
                .addProperty(
                    StringPropertyConfig.Builder(AppSearchConstants.PROP_KIND)
                        .setCardinality(AppSearchSchema.PropertyConfig.CARDINALITY_REQUIRED)
                        .setIndexingType(StringPropertyConfig.INDEXING_TYPE_EXACT_TERMS)
                        .setTokenizerType(StringPropertyConfig.TOKENIZER_TYPE_VERBATIM)
                        .build(),
                )
                .addProperty(
                    StringPropertyConfig.Builder(AppSearchConstants.PROP_TITLE)
                        .setCardinality(AppSearchSchema.PropertyConfig.CARDINALITY_REQUIRED)
                        .setIndexingType(StringPropertyConfig.INDEXING_TYPE_PREFIXES)
                        .setTokenizerType(StringPropertyConfig.TOKENIZER_TYPE_PLAIN)
                        .build(),
                )
                .addProperty(
                    StringPropertyConfig.Builder(AppSearchConstants.PROP_ROUTE)
                        .setCardinality(AppSearchSchema.PropertyConfig.CARDINALITY_REQUIRED)
                        .setIndexingType(StringPropertyConfig.INDEXING_TYPE_NONE)
                        .setTokenizerType(StringPropertyConfig.TOKENIZER_TYPE_NONE)
                        .build(),
                )
                .build()
            val schemaRequest = SetSchemaRequest.Builder()
                .addSchemas(schema)
                .setForceOverride(true)
                .build()
            created.setSchemaAsync(schemaRequest).awaitFuture()
            session = created
            created
        } catch (_: Throwable) {
            null
        }
    }

    private fun documentToHit(doc: GenericDocument): AppSearchSearchHit? {
        val serverId = AppSearchDomain.serverIdFromNamespace(doc.namespace) ?: return null
        val item = documentToItem(doc) ?: return null
        return AppSearchSearchHit(serverId = serverId, item = item)
    }

    private fun documentToItem(doc: GenericDocument): AppSearchIndexItem? {
        val kind = doc.getPropertyString(AppSearchConstants.PROP_KIND)
            ?.let { AppSearchItemKind.fromWire(it) }
            ?: return null
        val title = doc.getPropertyString(AppSearchConstants.PROP_TITLE)?.takeIf { it.isNotBlank() }
            ?: return null
        val rawRoute = doc.getPropertyString(AppSearchConstants.PROP_ROUTE)?.takeIf { it.isNotBlank() }
            ?: return null
        val route = AppSearchRequestValidator.normalizeSafeRoute(rawRoute) ?: return null
        return AppSearchIndexItem(
            id = doc.id,
            kind = kind,
            title = title,
            route = route,
        )
    }

    private fun bumpRevision() {
        _revision.update { it + 1 }
    }

    private fun trackedNamespaces(): Set<String> =
        prefs.getStringSet(AppSearchConstants.TRACKED_DOMAINS_PREF_KEY, emptySet()).orEmpty().toSet()

    private fun recordTrackedNamespace(namespace: String) {
        val current = LinkedHashSet(trackedNamespaces())
        if (current.add(namespace)) {
            saveTrackedNamespaces(current)
        }
    }

    private fun saveTrackedNamespaces(namespaces: Set<String>) {
        val editor = prefs.edit()
        if (namespaces.isEmpty()) {
            editor.remove(AppSearchConstants.TRACKED_DOMAINS_PREF_KEY)
        } else {
            editor.putStringSet(AppSearchConstants.TRACKED_DOMAINS_PREF_KEY, namespaces)
        }
        editor.apply()
    }

    private companion object {
        val DIRECT_EXECUTOR: Executor = Executor { runnable -> runnable.run() }

        suspend fun <T> ListenableFuture<T>.awaitFuture(): T =
            suspendCancellableCoroutine { cont ->
                addListener(
                    {
                        try {
                            cont.resume(get())
                        } catch (t: Throwable) {
                            cont.resumeWithException(t)
                        }
                    },
                    DIRECT_EXECUTOR,
                )
                cont.invokeOnCancellation { cancel(false) }
            }
    }
}
