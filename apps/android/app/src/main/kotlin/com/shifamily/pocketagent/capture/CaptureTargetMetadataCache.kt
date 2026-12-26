package com.shifamily.pocketagent.capture

import com.shifamily.pocketagent.core.CaptureHostOption
import com.shifamily.pocketagent.core.CaptureVaultOption
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import java.io.File
import java.io.FileOutputStream
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.util.UUID

@Serializable
data class CachedProfileCaptureTargets(
    val hosts: List<CaptureHostOption> = emptyList(),
    val vaultsByHostKey: Map<String, List<CaptureVaultOption>> = emptyMap(),
    val lastHostId: String? = null,
    val lastVaultIdByHostKey: Map<String, String> = emptyMap(),
)

@Serializable
private data class CaptureTargetsEnvelope(
    val version: Int = 1,
    val byProfileId: Map<String, CachedProfileCaptureTargets> = emptyMap(),
)

/**
 * Backup-excluded cache of non-secret capture target metadata (Notes vault IDs/names and
 * Hub host IDs/labels) in `noBackupFilesDir`, enabling offline Share Sheet selection.
 *
 * Cleared immediately on logout, server URL change, or server deletion.
 */
class CaptureTargetMetadataCache(
    private val cacheFile: File,
) {
    private val lock = Any()
    private val json = Json {
        ignoreUnknownKeys = true
        encodeDefaults = true
    }

    fun get(profileId: String): CachedProfileCaptureTargets = synchronized(lock) {
        loadEnvelopeLocked().byProfileId[profileId] ?: CachedProfileCaptureTargets()
    }

    fun updateHosts(profileId: String, hosts: List<CaptureHostOption>) = synchronized(lock) {
        val env = loadEnvelopeLocked()
        val cur = env.byProfileId[profileId] ?: CachedProfileCaptureTargets()
        val next = cur.copy(hosts = hosts)
        saveEnvelopeLocked(env.copy(byProfileId = env.byProfileId + (profileId to next)))
    }

    fun updateVaults(profileId: String, hostId: String?, vaults: List<CaptureVaultOption>) = synchronized(lock) {
        val env = loadEnvelopeLocked()
        val cur = env.byProfileId[profileId] ?: CachedProfileCaptureTargets()
        val hostKey = hostId.orEmpty()
        val next = cur.copy(vaultsByHostKey = cur.vaultsByHostKey + (hostKey to vaults))
        saveEnvelopeLocked(env.copy(byProfileId = env.byProfileId + (profileId to next)))
    }

    fun rememberSelection(profileId: String, hostId: String?, vaultId: String?) = synchronized(lock) {
        val env = loadEnvelopeLocked()
        val cur = env.byProfileId[profileId] ?: CachedProfileCaptureTargets()
        val hostKey = hostId.orEmpty()
        val nextVaultMap = if (vaultId != null) {
            cur.lastVaultIdByHostKey + (hostKey to vaultId)
        } else {
            cur.lastVaultIdByHostKey
        }
        val next = cur.copy(
            lastHostId = hostId ?: cur.lastHostId,
            lastVaultIdByHostKey = nextVaultMap,
        )
        saveEnvelopeLocked(env.copy(byProfileId = env.byProfileId + (profileId to next)))
    }

    fun clearProfile(profileId: String) = synchronized(lock) {
        val env = loadEnvelopeLocked()
        if (profileId !in env.byProfileId) return@synchronized
        saveEnvelopeLocked(env.copy(byProfileId = env.byProfileId - profileId))
    }

    fun clearAll() = synchronized(lock) {
        cacheFile.delete()
    }

    private fun loadEnvelopeLocked(): CaptureTargetsEnvelope {
        if (!cacheFile.exists()) return CaptureTargetsEnvelope()
        return try {
            json.decodeFromString<CaptureTargetsEnvelope>(cacheFile.readText(Charsets.UTF_8))
        } catch (_: Exception) {
            CaptureTargetsEnvelope()
        }
    }

    private fun saveEnvelopeLocked(envelope: CaptureTargetsEnvelope) {
        val parent = cacheFile.parentFile
        if (parent != null && !parent.exists()) parent.mkdirs()
        val bytes = json.encodeToString(envelope).toByteArray(Charsets.UTF_8)
        val tmp = File(parent, ".${cacheFile.name}.${UUID.randomUUID().toString().take(8)}.tmp")
        try {
            FileOutputStream(tmp).use { fos ->
                fos.write(bytes)
                fos.fd.sync()
            }
            try {
                Files.move(tmp.toPath(), cacheFile.toPath(), StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING)
            } catch (_: Exception) {
                Files.move(tmp.toPath(), cacheFile.toPath(), StandardCopyOption.REPLACE_EXISTING)
            }
        } catch (_: Exception) {
            tmp.delete()
        }
    }
}
