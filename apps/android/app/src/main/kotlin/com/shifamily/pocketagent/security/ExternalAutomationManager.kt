package com.shifamily.pocketagent.security

import android.content.ComponentName
import android.content.Context
import android.content.pm.PackageManager
import com.google.crypto.tink.Aead
import com.google.crypto.tink.KeyTemplates
import com.google.crypto.tink.RegistryConfiguration
import com.google.crypto.tink.aead.AeadConfig
import com.google.crypto.tink.integration.android.AndroidKeysetManager
import com.shifamily.pocketagent.actions.PocketAgentAppActionsReceiver
import com.shifamily.pocketagent.core.HeadlessActionKind
import com.shifamily.pocketagent.core.HeadlessAutomationConfig
import com.shifamily.pocketagent.core.HeadlessAutomationPolicy
import com.shifamily.pocketagent.core.HeadlessCallerDecision
import com.shifamily.pocketagent.core.HeadlessInvocationSurface
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import java.io.File
import java.io.FileOutputStream
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.util.UUID

/** Non-secret UI state exposed to `ServerSwitcherSheet` (never exposes full secret in StateFlow). */
data class ExternalAutomationUiState(
    val isEnabled: Boolean = false,
    val maskedSecretPreview: String? = null,
)

@Serializable
private data class PersistedAutomationEnvelope(
    val version: Int = 1,
    val enabled: Boolean = false,
    val secretToken: String? = null,
)

/**
 * Android Keystore + Google Tink AEAD (`AES256_GCM`) encrypted per-install opt-in store
 * for external headless automation (`PocketAgentAppActionsReceiver` / `PocketAgentAppActionsActivity`).
 *
 * Security invariants:
 * - Strictly **OFF by default** (`isEnabled = false`, `secretToken = null`), with
 *   `PocketAgentAppActionsReceiver` disabled at the Android `PackageManager` component level
 *   while disabled so untrusted apps cannot even wake the broadcast surface.
 * - Generates a 256-bit cryptographically random per-install secret only when the user
 *   explicitly opts in; stored encrypted in `noBackupFilesDir/external_automation.enc` with
 *   wrapped keyset in `pocketagent_automation_tink_keyset_prefs` (excluded from cloud backup
 *   and device transfer).
 * - Immediately wipes the secret from RAM and disk and disables the receiver component when
 *   toggled OFF, on logout, or when the last saved server is deleted.
 * - Never logs the secret key.
 */
class ExternalAutomationManager(
    context: Context,
) {
    private val appContext = context.applicationContext
    private val lock = Any()
    private val json = Json {
        ignoreUnknownKeys = true
        encodeDefaults = true
    }
    private val storageFile: File by lazy {
        File(appContext.noBackupFilesDir, STORAGE_FILE_NAME)
    }
    private val aead: Aead by lazy {
        AeadConfig.register()
        val keysetHandle = AndroidKeysetManager.Builder()
            .withSharedPref(appContext, KEYSET_NAME, KEYSET_PREF_FILE)
            .withKeyTemplate(KeyTemplates.get("AES256_GCM"))
            .withMasterKeyUri(MASTER_KEY_URI)
            .build()
            .keysetHandle
        keysetHandle.getPrimitive(RegistryConfiguration.get(), Aead::class.java)
    }

    private var config: HeadlessAutomationConfig = loadInitialConfig()
    private val _uiState = MutableStateFlow(config.toUiState())
    val uiState: StateFlow<ExternalAutomationUiState> = _uiState.asStateFlow()

    val isEnabled: Boolean
        get() = synchronized(lock) { config.isEnabled }

    init {
        // Reconcile manifest receiver component state with persisted opt-in state on cold start.
        syncReceiverComponentState(config.isEnabled)
    }

    /** Enables or disables external automation; enabling requires unlocked state. */
    fun setEnabled(enabled: Boolean, isLocked: Boolean): Boolean = synchronized(lock) {
        if (enabled && isLocked) return@synchronized false
        val next = if (enabled) {
            HeadlessAutomationPolicy.enable(config)
        } else {
            HeadlessAutomationPolicy.disable()
        }
        applyConfigLocked(next)
        true
    }

    /** Rotates the per-install secret while opted in and unlocked, invalidating any prior key immediately. */
    fun rotateSecret(isLocked: Boolean): Boolean = synchronized(lock) {
        if (isLocked || !config.isEnabled) return@synchronized false
        val next = HeadlessAutomationPolicy.rotateSecret(config)
        applyConfigLocked(next)
        true
    }

    /**
     * Returns the full per-install secret ONLY when opted in and unlocked so the user can
     * copy it into Tasker / automation tools via sensitive clipboard (`EXTRA_IS_SENSITIVE`).
     */
    fun secretForCopy(isLocked: Boolean): String? = synchronized(lock) {
        if (isLocked || !config.isEnabled) return@synchronized null
        config.secretToken?.takeIf { HeadlessAutomationPolicy.isWellFormedSecret(it) }
    }

    /** Disables external automation and wipes the per-install secret on logout. */
    fun handleLogout() = synchronized(lock) {
        if (config.isEnabled || config.secretToken != null || storageFile.exists()) {
            applyConfigLocked(HeadlessAutomationPolicy.resetForLogout())
        }
    }

    /** Disables external automation and wipes the per-install secret when no servers remain. */
    fun handleAllServersDeleted() = synchronized(lock) {
        if (config.isEnabled || config.secretToken != null || storageFile.exists()) {
            applyConfigLocked(HeadlessAutomationPolicy.resetForNoServers())
        }
    }

    /** Evaluates caller authorization via pure-JVM [HeadlessAutomationPolicy]. */
    fun evaluateCaller(
        surface: HeadlessInvocationSurface,
        kind: HeadlessActionKind,
        providedSecret: String?,
        isAppLockEnabled: Boolean,
        isAppLocked: Boolean,
    ): HeadlessCallerDecision {
        val snapshot = synchronized(lock) { config }
        return HeadlessAutomationPolicy.evaluate(
            surface = surface,
            kind = kind,
            config = snapshot,
            providedSecret = providedSecret,
            isAppLockEnabled = isAppLockEnabled,
            isAppLocked = isAppLocked,
        )
    }

    private fun applyConfigLocked(next: HeadlessAutomationConfig) {
        if (next.isEnabled && next.hasValidSecret) {
            saveConfigLocked(next)
            config = next
        } else {
            deleteStorageLocked()
            config = HeadlessAutomationPolicy.defaultConfig()
        }
        _uiState.value = config.toUiState()
        syncReceiverComponentState(config.isEnabled)
    }

    private fun loadInitialConfig(): HeadlessAutomationConfig {
        val file = storageFile
        if (!file.exists()) {
            return HeadlessAutomationPolicy.defaultConfig()
        }
        return try {
            val ciphertext = file.readBytes()
            if (ciphertext.isEmpty()) {
                HeadlessAutomationPolicy.defaultConfig()
            } else {
                val plain = aead.decrypt(ciphertext, ASSOCIATED_DATA).toString(Charsets.UTF_8)
                val envelope = json.decodeFromString<PersistedAutomationEnvelope>(plain)
                if (envelope.enabled && HeadlessAutomationPolicy.isWellFormedSecret(envelope.secretToken)) {
                    HeadlessAutomationConfig(
                        isEnabled = true,
                        secretToken = envelope.secretToken,
                    )
                } else {
                    HeadlessAutomationPolicy.defaultConfig()
                }
            }
        } catch (_: Exception) {
            // Fail closed if Keystore state changed or ciphertext was corrupted.
            HeadlessAutomationPolicy.defaultConfig()
        }
    }

    private fun saveConfigLocked(value: HeadlessAutomationConfig) {
        val payload = json.encodeToString(
            PersistedAutomationEnvelope(
                enabled = value.isEnabled,
                secretToken = value.secretToken,
            ),
        ).toByteArray(Charsets.UTF_8)
        val ciphertext = aead.encrypt(payload, ASSOCIATED_DATA)
        val parent = storageFile.parentFile
        if (parent != null && !parent.exists()) {
            parent.mkdirs()
        }
        val tmpFile = File(parent, ".$STORAGE_FILE_NAME.${UUID.randomUUID().toString().take(8)}.tmp")
        try {
            FileOutputStream(tmpFile).use { fos ->
                fos.write(ciphertext)
                fos.fd.sync()
            }
            try {
                Files.move(
                    tmpFile.toPath(),
                    storageFile.toPath(),
                    StandardCopyOption.ATOMIC_MOVE,
                    StandardCopyOption.REPLACE_EXISTING,
                )
            } catch (_: Exception) {
                Files.move(
                    tmpFile.toPath(),
                    storageFile.toPath(),
                    StandardCopyOption.REPLACE_EXISTING,
                )
            }
        } catch (_: Exception) {
            tmpFile.delete()
        }
    }

    private fun deleteStorageLocked() {
        try {
            if (storageFile.exists()) {
                storageFile.delete()
            }
        } catch (_: Exception) {
        }
    }

    private fun syncReceiverComponentState(enabled: Boolean) {
        try {
            val component = ComponentName(appContext, PocketAgentAppActionsReceiver::class.java)
            val desired = if (enabled) {
                PackageManager.COMPONENT_ENABLED_STATE_ENABLED
            } else {
                PackageManager.COMPONENT_ENABLED_STATE_DISABLED
            }
            val current = appContext.packageManager.getComponentEnabledSetting(component)
            if (current != desired) {
                appContext.packageManager.setComponentEnabledSetting(
                    component,
                    desired,
                    PackageManager.DONT_KILL_APP,
                )
            }
        } catch (_: Exception) {
        }
    }

    private fun HeadlessAutomationConfig.toUiState(): ExternalAutomationUiState =
        ExternalAutomationUiState(
            isEnabled = isEnabled && hasValidSecret,
            maskedSecretPreview = maskedSecretPreview,
        )

    companion object {
        private const val KEYSET_NAME = "pocketagent_external_automation_keyset"
        const val KEYSET_PREF_FILE = "pocketagent_automation_tink_keyset_prefs"
        private const val MASTER_KEY_URI = "android-keystore://pocketagent_external_automation_master_key"
        private const val STORAGE_FILE_NAME = "external_automation.enc"
        private val ASSOCIATED_DATA = "com.shifamily.pocketagent.external_automation.v1".toByteArray(Charsets.UTF_8)
    }
}
