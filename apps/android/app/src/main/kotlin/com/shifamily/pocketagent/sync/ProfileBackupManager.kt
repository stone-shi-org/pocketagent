package com.shifamily.pocketagent.sync

import android.content.Context
import android.net.Uri
import com.google.android.gms.auth.blockstore.Blockstore
import com.google.android.gms.auth.blockstore.RetrieveBytesRequest
import com.google.android.gms.auth.blockstore.StoreBytesData
import com.google.crypto.tink.Aead
import com.google.crypto.tink.KeyTemplates
import com.google.crypto.tink.RegistryConfiguration
import com.google.crypto.tink.aead.AeadConfig
import com.google.crypto.tink.integration.android.AndroidKeysetManager
import com.shifamily.pocketagent.core.AppLockPolicy
import com.shifamily.pocketagent.core.MTLSPassphraseZeroizer
import com.shifamily.pocketagent.core.ProfileSyncBackend
import com.shifamily.pocketagent.core.ProfileSyncConfig
import com.shifamily.pocketagent.core.ProfileSyncEngine
import com.shifamily.pocketagent.core.ProfileSyncError
import com.shifamily.pocketagent.core.ProfileSyncStatePersistence
import com.shifamily.pocketagent.core.ProfileSyncStateRecord
import com.shifamily.pocketagent.core.ServerStore
import com.shifamily.pocketagent.core.ServerStoreMergeDiff
import com.shifamily.pocketagent.core.TerminalMacroCatalogSnapshot
import com.shifamily.pocketagent.core.TerminalMacroLimits
import com.shifamily.pocketagent.core.TerminalMacroPersistence
import com.shifamily.pocketagent.core.TerminalMacroStore
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.tasks.await
import kotlinx.coroutines.withContext
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileOutputStream

data class ProfileBackupUiState(
    val isEnabled: Boolean = false,
    val isBusy: Boolean = false,
    val blockStoreAvailable: Boolean = false,
    val blockStoreE2eeAvailable: Boolean = false,
    val lastSyncedAtEpochMs: Long? = null,
    val lastStatusMessage: String? = null,
    val lastErrorMessage: String? = null,
    val lastWarningMessage: String? = null,
)

/**
 * Tink AEAD encrypted persistence for [TerminalMacroStore] stored in backup-excluded
 * `noBackupFilesDir/terminal_macros.enc`.
 */
class EncryptedTerminalMacroPersistence(
    context: Context,
) : TerminalMacroPersistence {
    private val appContext = context.applicationContext
    private val lock = Any()
    private val storageFile: File by lazy { File(appContext.noBackupFilesDir, FILE_NAME) }
    private val aead: Aead by lazy {
        AeadConfig.register()
        AndroidKeysetManager.Builder()
            .withSharedPref(appContext, KEYSET_NAME, KEYSET_PREF_FILE)
            .withKeyTemplate(KeyTemplates.get("AES256_GCM"))
            .withMasterKeyUri(MASTER_KEY_URI)
            .build()
            .keysetHandle
            .getPrimitive(RegistryConfiguration.get(), Aead::class.java)
    }

    override fun load(): ByteArray? = synchronized(lock) {
        if (!storageFile.exists()) return@synchronized null
        try {
            val ct = storageFile.readBytes()
            if (ct.isEmpty()) return@synchronized null
            aead.decrypt(ct, ASSOCIATED_DATA)
        } catch (_: Exception) {
            null
        }
    }

    override fun save(data: ByteArray) = synchronized(lock) {
        val ct = aead.encrypt(data, ASSOCIATED_DATA)
        storageFile.parentFile?.mkdirs()
        val tmp = File(storageFile.parentFile, "$FILE_NAME.tmp")
        FileOutputStream(tmp).use { fos ->
            fos.write(ct)
            fos.fd.sync()
        }
        if (!tmp.renameTo(storageFile)) {
            storageFile.writeBytes(ct)
            tmp.delete()
        }
    }

    companion object {
        private const val KEYSET_NAME = "pocketagent_terminal_macros_keyset"
        const val KEYSET_PREF_FILE = "pocketagent_terminal_macros_tink_keyset_prefs"
        private const val MASTER_KEY_URI = "android-keystore://pocketagent_terminal_macros_master_key"
        private const val FILE_NAME = "terminal_macros.enc"
        private val ASSOCIATED_DATA = "com.shifamily.pocketagent.terminal_macros.v1".toByteArray(Charsets.UTF_8)
    }
}

/**
 * Tink AEAD encrypted persistence for opt-in profile/macro backup & sync state
 * (toggle, 30-day deletion tombstones, and same-URL canonical ID aliases).
 */
class EncryptedProfileSyncStatePersistence(
    context: Context,
) : ProfileSyncStatePersistence {
    private val appContext = context.applicationContext
    private val lock = Any()
    private val json = Json {
        ignoreUnknownKeys = true
        encodeDefaults = true
    }
    private val storageFile: File by lazy { File(appContext.noBackupFilesDir, FILE_NAME) }
    private val aead: Aead by lazy {
        AeadConfig.register()
        AndroidKeysetManager.Builder()
            .withSharedPref(appContext, KEYSET_NAME, KEYSET_PREF_FILE)
            .withKeyTemplate(KeyTemplates.get("AES256_GCM"))
            .withMasterKeyUri(MASTER_KEY_URI)
            .build()
            .keysetHandle
            .getPrimitive(RegistryConfiguration.get(), Aead::class.java)
    }

    override fun load(): ProfileSyncStateRecord = synchronized(lock) {
        if (!storageFile.exists()) return@synchronized ProfileSyncStateRecord()
        try {
            val ct = storageFile.readBytes()
            if (ct.isEmpty()) return@synchronized ProfileSyncStateRecord()
            val plaintext = aead.decrypt(ct, ASSOCIATED_DATA)
            json.decodeFromString<ProfileSyncStateRecord>(plaintext.toString(Charsets.UTF_8))
        } catch (_: Exception) {
            ProfileSyncStateRecord()
        }
    }

    override fun save(state: ProfileSyncStateRecord) = synchronized(lock) {
        val raw = json.encodeToString(state).toByteArray(Charsets.UTF_8)
        val ct = aead.encrypt(raw, ASSOCIATED_DATA)
        storageFile.parentFile?.mkdirs()
        val tmp = File(storageFile.parentFile, "$FILE_NAME.tmp")
        FileOutputStream(tmp).use { fos ->
            fos.write(ct)
            fos.fd.sync()
        }
        if (!tmp.renameTo(storageFile)) {
            storageFile.writeBytes(ct)
            tmp.delete()
        }
    }

    companion object {
        private const val KEYSET_NAME = "pocketagent_profile_sync_keyset"
        const val KEYSET_PREF_FILE = "pocketagent_profile_sync_tink_keyset_prefs"
        private const val MASTER_KEY_URI = "android-keystore://pocketagent_profile_sync_master_key"
        private const val FILE_NAME = "profile_sync_state.enc"
        private val ASSOCIATED_DATA = "com.shifamily.pocketagent.profile_sync.v1".toByteArray(Charsets.UTF_8)
    }
}

/**
 * Optional Android Block Store (`play-services-auth-blockstore`) backend for opt-in
 * end-to-end encrypted cloud sync of strictly non-secret server profiles & terminal macros.
 *
 * Degrades cleanly (returns `isAvailable() == false`) on de-Googled / FOSS devices or
 * whenever Google Play Services Block Store is unavailable.
 */
class AndroidBlockStoreSyncBackend(
    context: Context,
) : ProfileSyncBackend {
    private val appContext = context.applicationContext
    override val displayName: String = "Android Block Store"

    private fun clientOrNull() = try {
        Blockstore.getClient(appContext)
    } catch (_: Throwable) {
        null
    }

    suspend fun isEndToEndEncryptionAvailable(): Boolean = withContext(Dispatchers.IO) {
        val client = clientOrNull() ?: return@withContext false
        try {
            client.isEndToEndEncryptionAvailable().await()
        } catch (_: Throwable) {
            false
        }
    }

    override suspend fun isAvailable(): Boolean = withContext(Dispatchers.IO) {
        val client = clientOrNull() ?: return@withContext false
        try {
            // Probe Block Store availability cleanly without writing anything.
            client.isEndToEndEncryptionAvailable().await()
            true
        } catch (_: Throwable) {
            false
        }
    }

    override suspend fun readPayload(): ByteArray? = withContext(Dispatchers.IO) {
        val client = clientOrNull() ?: return@withContext null
        try {
            val request = RetrieveBytesRequest.Builder()
                .setKeys(listOf(ProfileSyncConfig.BLOCK_STORE_KEY))
                .build()
            val response = client.retrieveBytes(request).await()
            response.blockstoreDataMap[ProfileSyncConfig.BLOCK_STORE_KEY]?.bytes
        } catch (_: Throwable) {
            null
        }
    }

    override suspend fun writePayload(data: ByteArray): Boolean = withContext(Dispatchers.IO) {
        if (data.size > ProfileSyncConfig.MAX_PAYLOAD_BYTES) return@withContext false
        val client = clientOrNull() ?: return@withContext false
        try {
            val canE2ee = runCatching { client.isEndToEndEncryptionAvailable().await() }.getOrDefault(false)
            val request = StoreBytesData.Builder()
                .setKey(ProfileSyncConfig.BLOCK_STORE_KEY)
                .setBytes(data)
                // Only request cloud backup when Android Block Store confirms device E2EE is available.
                .setShouldBackupToCloud(canE2ee)
                .build()
            client.storeBytes(request).await() > 0
        } catch (_: Throwable) {
            false
        }
    }
}

/**
 * Coordinates opt-in encrypted non-secret profile & terminal macro backup and optional
 * Android Block Store / Hub-assisted sync (PA-391).
 *
 * Security & privacy invariants:
 * - Strictly OFF by default (`uiState.value.isEnabled == false`).
 * - Refuses toggling, SAF encrypted export/import, and Block Store sync while App Lock is active.
 * - Carries ONLY normalized server URLs/labels and non-secret `TerminalMacroStore` snippets
 *   enforced by `ProfileSyncSchemaGuard` (zero cookies, tokens, `.p12` certs, transcripts,
 *   notes, or secrets).
 * - Reconciles same-URL cross-device profile IDs non-destructively and invokes [onMergeCleanup]
 *   only for truly removed or origin-changed profiles.
 */
class ProfileBackupManager(
    context: Context,
    private val serverStore: ServerStore,
    private val macroStore: TerminalMacroStore,
    private val isLockedProvider: () -> Boolean,
    private val backend: ProfileSyncBackend = AndroidBlockStoreSyncBackend(context),
    statePersistence: ProfileSyncStatePersistence = EncryptedProfileSyncStatePersistence(context),
) {
    private val appContext = context.applicationContext
    private val engine = ProfileSyncEngine(
        statePersistence = statePersistence,
        backend = backend,
    )

    private val _uiState = MutableStateFlow(
        ProfileBackupUiState(
            isEnabled = engine.isEnabled,
            lastSyncedAtEpochMs = engine.lastSyncedAtEpochMs,
        ),
    )
    val uiState: StateFlow<ProfileBackupUiState> = _uiState.asStateFlow()

    init {
        macroStore.onMacrosDeleted = { ids, deletedAtMs ->
            engine.recordMacrosDeleted(ids = ids, atEpochMs = deletedAtMs)
        }
    }

    val isEnabled: Boolean
        get() = engine.isEnabled

    suspend fun refreshBackendAvailability() {
        val available = runCatching { backend.isAvailable() }.getOrDefault(false)
        val blockStore = backend as? AndroidBlockStoreSyncBackend
        val e2ee = if (blockStore != null) {
            runCatching { blockStore.isEndToEndEncryptionAvailable() }.getOrDefault(false)
        } else {
            available
        }
        _uiState.value = _uiState.value.copy(
            blockStoreAvailable = available,
            blockStoreE2eeAvailable = e2ee,
        )
    }

    fun setEnabled(enabled: Boolean): Boolean {
        val locked = isLockedProvider()
        if (!AppLockPolicy.allowsProfileBackupAndSync(isLocked = locked)) {
            return false
        }
        val ok = engine.setEnabled(enabled, isLocked = locked)
        if (ok) {
            _uiState.value = _uiState.value.copy(
                isEnabled = engine.isEnabled,
                lastErrorMessage = null,
                lastWarningMessage = null,
                lastStatusMessage = if (enabled) "Backup & sync enabled (non-secret URLs & macros only)." else null,
            )
        }
        return ok
    }

    fun recordProfileDeleted(profileId: String, atEpochMs: Long = System.currentTimeMillis()) {
        engine.recordProfileDeleted(profileId, atEpochMs = atEpochMs)
    }

    fun recordMacrosDeleted(ids: List<String>, atEpochMs: Long = System.currentTimeMillis()) {
        engine.recordMacrosDeleted(ids, atEpochMs = atEpochMs)
    }

    /**
     * Exports a passphrase-encrypted (PBKDF2-HMAC-SHA256 + AES-256-GCM) strictly non-secret
     * server list & macro backup bundle to an Android SAF document [destinationUri].
     * Always zeroes [passphrase] before returning.
     */
    suspend fun exportEncryptedBackupToUri(
        destinationUri: Uri,
        passphrase: CharArray,
    ): Boolean = MTLSPassphraseZeroizer.withZeroizedChars(passphrase) { pass ->
        val locked = isLockedProvider()
        if (!AppLockPolicy.allowsProfileBackupAndSync(isLocked = locked)) {
            _uiState.value = _uiState.value.copy(lastErrorMessage = ProfileSyncError.AppLocked.userMessage)
            return@withZeroizedChars false
        }
        _uiState.value = _uiState.value.copy(isBusy = true, lastErrorMessage = null, lastStatusMessage = null)
        try {
            val (encryptedBytes, warnings) = withContext(Dispatchers.Default) {
                engine.exportEncryptedBackup(
                    localProfiles = serverStore.profiles,
                    localMacros = macroStore.macros,
                    passphrase = pass.copyOf(),
                    isLocked = isLockedProvider(),
                )
            }
            withContext(Dispatchers.IO) {
                appContext.contentResolver.openOutputStream(destinationUri, "w")?.use { out ->
                    out.write(encryptedBytes)
                    out.flush()
                } ?: throw IllegalStateException("Could not open destination file for export.")
            }
            _uiState.value = _uiState.value.copy(
                isBusy = false,
                lastStatusMessage = "Encrypted backup exported (${encryptedBytes.size} bytes).",
                lastWarningMessage = warnings.takeIf { it.isNotEmpty() }?.joinToString(" "),
            )
            true
        } catch (e: ProfileSyncError) {
            _uiState.value = _uiState.value.copy(isBusy = false, lastErrorMessage = e.userMessage)
            false
        } catch (_: Exception) {
            _uiState.value = _uiState.value.copy(
                isBusy = false,
                lastErrorMessage = "Could not write encrypted backup file.",
            )
            false
        }
    }

    /**
     * Reads, decrypts, schema-validates, and LWW-merges an encrypted backup bundle from
     * Android SAF [sourceUri]. Always zeroes [passphrase] before returning.
     */
    suspend fun importEncryptedBackupFromUri(
        sourceUri: Uri,
        passphrase: CharArray,
        onMergeCleanup: (ServerStoreMergeDiff) -> Unit = {},
    ): Boolean = MTLSPassphraseZeroizer.withZeroizedChars(passphrase) { pass ->
        val locked = isLockedProvider()
        if (!AppLockPolicy.allowsProfileBackupAndSync(isLocked = locked)) {
            _uiState.value = _uiState.value.copy(lastErrorMessage = ProfileSyncError.AppLocked.userMessage)
            return@withZeroizedChars false
        }
        _uiState.value = _uiState.value.copy(isBusy = true, lastErrorMessage = null, lastStatusMessage = null)
        try {
            val rawBytes = withContext(Dispatchers.IO) {
                appContext.contentResolver.openInputStream(sourceUri)?.use { stream ->
                    val maxAllowed = ProfileSyncConfig.MAX_ENCRYPTED_BUNDLE_BYTES + 1
                    val buf = ByteArray(8192)
                    val out = ByteArrayOutputStream()
                    var total = 0
                    while (true) {
                        val read = stream.read(buf)
                        if (read <= 0) break
                        total += read
                        if (total > maxAllowed) {
                            throw ProfileSyncError.PayloadTooLarge(total)
                        }
                        out.write(buf, 0, read)
                    }
                    out.toByteArray()
                } ?: throw ProfileSyncError.MalformedPayload
            }

            val result = withContext(Dispatchers.Default) {
                engine.importEncryptedBackup(
                    bundleBytes = rawBytes,
                    passphrase = pass.copyOf(),
                    localProfiles = serverStore.profiles,
                    localMacros = macroStore.macros,
                    isLocked = isLockedProvider(),
                )
            }
            val applyWarning = applyMergeResult(result, onMergeCleanup)
            val allWarnings = buildList {
                addAll(result.warnings)
                if (applyWarning != null) add(applyWarning)
            }
            _uiState.value = _uiState.value.copy(
                isBusy = false,
                lastSyncedAtEpochMs = result.syncedAtEpochMs,
                lastStatusMessage = "Imported ${result.mergedProfiles.size} server(s) & ${result.mergedMacros.size} macro(s).",
                lastWarningMessage = allWarnings.takeIf { it.isNotEmpty() }?.joinToString(" "),
            )
            true
        } catch (e: ProfileSyncError) {
            _uiState.value = _uiState.value.copy(isBusy = false, lastErrorMessage = e.userMessage)
            false
        } catch (_: Exception) {
            _uiState.value = _uiState.value.copy(
                isBusy = false,
                lastErrorMessage = "Could not read encrypted backup file.",
            )
            false
        }
    }

    /** Runs a two-way LWW sync with Android Block Store (or configured [ProfileSyncBackend]). */
    suspend fun syncWithBackendNow(
        onMergeCleanup: (ServerStoreMergeDiff) -> Unit = {},
    ): Boolean {
        val locked = isLockedProvider()
        if (!AppLockPolicy.allowsProfileBackupAndSync(isLocked = locked)) {
            _uiState.value = _uiState.value.copy(lastErrorMessage = ProfileSyncError.AppLocked.userMessage)
            return false
        }
        if (!engine.isEnabled) {
            _uiState.value = _uiState.value.copy(lastErrorMessage = ProfileSyncError.SyncDisabled.userMessage)
            return false
        }
        _uiState.value = _uiState.value.copy(isBusy = true, lastErrorMessage = null, lastStatusMessage = null)
        return try {
            val result = engine.syncWithBackend(
                localProfiles = serverStore.profiles,
                localMacros = macroStore.macros,
                isLocked = isLockedProvider(),
            )
            val applyWarning = applyMergeResult(result, onMergeCleanup)
            val allWarnings = buildList {
                addAll(result.warnings)
                if (applyWarning != null) add(applyWarning)
            }
            _uiState.value = _uiState.value.copy(
                isBusy = false,
                lastSyncedAtEpochMs = result.syncedAtEpochMs,
                lastStatusMessage = "Synced via ${backend.displayName} (${result.mergedProfiles.size} server(s), ${result.mergedMacros.size} macro(s)).",
                lastWarningMessage = allWarnings.takeIf { it.isNotEmpty() }?.joinToString(" "),
            )
            true
        } catch (e: ProfileSyncError) {
            _uiState.value = _uiState.value.copy(isBusy = false, lastErrorMessage = e.userMessage)
            false
        } catch (_: Exception) {
            _uiState.value = _uiState.value.copy(
                isBusy = false,
                lastErrorMessage = "Sync failed unexpectedly.",
            )
            false
        }
    }

    private fun applyMergeResult(
        result: com.shifamily.pocketagent.core.ProfileSyncResult,
        onMergeCleanup: (ServerStoreMergeDiff) -> Unit,
    ): String? {
        // `result.mergedProfiles` and `result.mergedMacros` preserve local-only profiles/macros
        // skipped by the zero-secret outbound sync filter (and their order & active selection)
        // unless genuinely removed by a tombstone or superseded by a newer clean remote edit.
        val diff = serverStore.applyMergedProfiles(result.mergedProfiles)
        if (diff.hasLifecycleChanges) {
            onMergeCleanup(diff)
        }
        if (macroStore.macros != result.mergedMacros) {
            val importErr = runCatching {
                macroStore.importSnapshot(
                    TerminalMacroCatalogSnapshot(
                        schemaVersion = TerminalMacroLimits.SCHEMA_VERSION,
                        updatedAtEpochMs = result.syncedAtEpochMs,
                        macros = result.mergedMacros,
                    ),
                )
            }.exceptionOrNull()
            if (importErr != null) {
                return "Could not apply merged macros: ${importErr.message ?: "validation error"}"
            }
        }
        return null
    }
}
