package com.shifamily.pocketagent.core

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

class HostColorTagTest {

    @Test
    fun allSixColorTagsRoundTripWireValuesAndHaveValidArgb() {
        assertEquals(6, HostColorTag.entries.size)
        val expectedWire = setOf("blue", "green", "amber", "red", "purple", "slate")
        assertEquals(expectedWire, HostColorTag.entries.map { it.wireValue }.toSet())

        for (tag in HostColorTag.entries) {
            assertEquals(tag, HostColorTag.fromWire(tag.wireValue))
            assertEquals(tag, HostColorTag.fromWire("  ${tag.wireValue.uppercase()}  "))
            assertTrue(tag.hexRgb.startsWith("#"))
            assertEquals(7, tag.hexRgb.length)
            assertTrue(tag.lightArgb ushr 24 == 0xFFL)
            assertTrue(tag.darkSurfaceArgb ushr 24 == 0xFFL)
            assertTrue(tag.accessibilityLabel.contains(tag.displayName))
        }
        assertNull(HostColorTag.fromWire(null))
        assertNull(HostColorTag.fromWire(""))
        assertNull(HostColorTag.fromWire("neon-pink"))
    }

    @Test
    fun validatorSanitizesHostColorTagsAndRejectsSecrets() {
        assertTrue(HostColorTagValidator.isValidHostId("prod-us-east-1"))
        assertTrue(HostColorTagValidator.isValidHostId("host_alpha.01"))
        assertFalse(HostColorTagValidator.isValidHostId(""))
        assertFalse(HostColorTagValidator.isValidHostId("  prod  "))
        assertFalse(HostColorTagValidator.isValidHostId("token"))
        assertFalse(HostColorTagValidator.isValidHostId("cookie"))
        assertFalse(HostColorTagValidator.isValidHostId("pah_1234567890abcdef123456"))
        assertFalse(HostColorTagValidator.isValidHostId("../etc/passwd"))

        val sanitized = HostColorTagValidator.sanitizeHostColorTags(
            mapOf(
                "prod-1" to HostColorTag.RED,
                "staging-1" to HostColorTag.GREEN,
                "token" to HostColorTag.BLUE,
                "../bad" to HostColorTag.AMBER,
            ),
        )
        assertEquals(
            mapOf("prod-1" to HostColorTag.RED, "staging-1" to HostColorTag.GREEN),
            sanitized,
        )

        // Cap at MAX_HOST_TAGS_PER_PROFILE (64)
        val oversized = (1..80).associate { idx ->
            "host-${idx.toString().padStart(3, '0')}" to HostColorTag.BLUE
        }
        val capped = HostColorTagValidator.sanitizeHostColorTags(oversized)
        assertEquals(HostColorTagValidator.MAX_HOST_TAGS_PER_PROFILE, capped.size)
    }

    @Test
    fun strictJsonValidatorRejectsSecretsInvalidColorsAndOversizedMaps() {
        val valid = buildJsonObject {
            put("prod-1", "red")
            put("dev-2", "blue")
        }
        assertEquals(
            mapOf("dev-2" to HostColorTag.BLUE, "prod-1" to HostColorTag.RED),
            HostColorTagValidator.validateStrictJsonObject(valid),
        )

        val secretKey = buildJsonObject { put("cookie", "red") }
        try {
            HostColorTagValidator.validateStrictJsonObject(secretKey)
            fail("Expected ForbiddenSecretDetected")
        } catch (_: ProfileSyncError.ForbiddenSecretDetected) {
            // expected
        }

        val secretValue = buildJsonObject { put("prod-1", "pah_abcdef0123456789abcdef01") }
        try {
            HostColorTagValidator.validateStrictJsonObject(secretValue)
            fail("Expected ForbiddenSecretDetected")
        } catch (_: ProfileSyncError.ForbiddenSecretDetected) {
            // expected
        }

        val unknownColor = buildJsonObject { put("prod-1", "magenta") }
        try {
            HostColorTagValidator.validateStrictJsonObject(unknownColor)
            fail("Expected MalformedPayload")
        } catch (_: ProfileSyncError.MalformedPayload) {
            // expected
        }

        val tooMany = JsonObject((1..65).associate { "host-$it" to JsonPrimitive("blue") })
        try {
            HostColorTagValidator.validateStrictJsonObject(tooMany)
            fail("Expected PayloadTooLarge")
        } catch (_: ProfileSyncError.PayloadTooLarge) {
            // expected
        }
    }

    @Test
    fun resolverPrioritizesPerHubHostOverrideOverServerTag() {
        val hubProfile = ServerProfile(
            id = "hub-1",
            name = "Fleet Hub",
            urlString = "https://hub.example.com",
            kind = ServerKind.HUB,
            createdAtEpochMs = 1_700_000_000_000L,
            colorTag = HostColorTag.BLUE,
            hostColorTags = mapOf(
                "prod-1" to HostColorTag.RED,
                "stage-1" to HostColorTag.GREEN,
            ),
        )

        // Per-host override wins
        val prodBadge = HostColorTagResolver.resolveBadge(hubProfile, hostId = "prod-1", hostLabel = "Prod US")
        assertNotNull(prodBadge)
        assertEquals(HostColorTag.RED, prodBadge!!.tag)
        assertEquals("Prod US", prodBadge.label)

        // Unknown host falls back to server-level tag
        val otherBadge = HostColorTagResolver.resolveBadge(hubProfile, hostId = "dev-9", hostLabel = "Dev Box")
        assertNotNull(otherBadge)
        assertEquals(HostColorTag.BLUE, otherBadge!!.tag)
        assertEquals("Dev Box", otherBadge.label)

        // No host falls back to server name + server color
        val serverBadge = HostColorTagResolver.resolveBadge(hubProfile)
        assertNotNull(serverBadge)
        assertEquals(HostColorTag.BLUE, serverBadge!!.tag)
        assertEquals("Fleet Hub", serverBadge.label)

        // Untagged server & host resolves to null (zero visual clutter)
        val untagged = hubProfile.copy(colorTag = null, hostColorTags = emptyMap())
        assertNull(HostColorTagResolver.resolveBadge(untagged, hostId = "dev-9"))
        assertNull(HostColorTagResolver.resolveBadge(null))
    }

    @Test
    fun serverStorePersistsAndUpdatesServerAndPerHostColorTags() {
        val persistence = InMemoryServerStorePersistence()
        val store = ServerStore(persistence = persistence)

        val added = store.add(
            name = "Prod Hub",
            urlString = "https://hub.example.com",
            kind = ServerKind.HUB,
            colorTag = HostColorTag.AMBER,
            hostColorTags = mapOf("prod-a" to HostColorTag.RED),
        )
        assertEquals(HostColorTag.AMBER, added.colorTag)
        assertEquals(mapOf("prod-a" to HostColorTag.RED), added.hostColorTags)

        val updatedHost = store.setHostColorTag(added.id, "stage-b", HostColorTag.GREEN)
        assertNotNull(updatedHost)
        assertEquals(
            mapOf("prod-a" to HostColorTag.RED, "stage-b" to HostColorTag.GREEN),
            updatedHost!!.hostColorTags,
        )

        val clearedHost = store.setHostColorTag(added.id, "prod-a", null)
        assertEquals(mapOf("stage-b" to HostColorTag.GREEN), clearedHost!!.hostColorTags)

        val updatedServer = store.setServerColorTag(added.id, HostColorTag.PURPLE)
        assertEquals(HostColorTag.PURPLE, updatedServer!!.colorTag)

        // Reload from persistence
        val reloaded = ServerStore(persistence = persistence)
        val loadedProfile = reloaded.profile(added.id)
        assertNotNull(loadedProfile)
        assertEquals(HostColorTag.PURPLE, loadedProfile!!.colorTag)
        assertEquals(mapOf("stage-b" to HostColorTag.GREEN), loadedProfile.hostColorTags)
    }

    @Test
    fun profileSyncSchemaGuardPreservesColorTagsAndRejectsTamperedSyncJson() {
        val record = SyncedServerProfileRecord.createValidated(
            id = "srv-1",
            name = "Prod Hub",
            urlString = "https://hub.example.com",
            kind = ServerKind.HUB,
            colorTag = HostColorTag.RED,
            hostColorTags = mapOf("prod-east" to HostColorTag.AMBER),
            updatedAtEpochMs = 10_000L,
        )
        val payload = ProfileSyncPayload(
            updatedAtEpochMs = 10_000L,
            profiles = listOf(record),
            macros = emptyList(),
        )
        val encodedBytes = ProfileSyncSchemaGuard.encodeAndValidate(payload)
        val decoded = ProfileSyncSchemaGuard.decodeAndValidate(encodedBytes)
        assertEquals(1, decoded.profiles.size)
        assertEquals(HostColorTag.RED, decoded.profiles.first().colorTag)
        assertEquals(mapOf("prod-east" to HostColorTag.AMBER), decoded.profiles.first().hostColorTags)

        // Encrypted backup round-trip also preserves colorTag & hostColorTags
        val pass = "strong-passphrase".toCharArray()
        val encrypted = ProfileBackupCrypto.encrypt(payload, pass)
        val decrypted = ProfileBackupCrypto.decryptAndValidate(encrypted, "strong-passphrase".toCharArray())
        assertEquals(HostColorTag.RED, decrypted.profiles.first().colorTag)
        assertEquals(mapOf("prod-east" to HostColorTag.AMBER), decrypted.profiles.first().hostColorTags)

        // Reject tampered sync JSON carrying secret inside hostColorTags
        val poisonedJson = """
            {
              "schemaVersion": 1,
              "updatedAtEpochMs": 10000,
              "profiles": [
                {
                  "id": "srv-1",
                  "name": "Prod Hub",
                  "urlString": "https://hub.example.com",
                  "kind": "hub",
                  "colorTag": "red",
                  "hostColorTags": { "pocketagent_sid": "red" },
                  "updatedAtEpochMs": 10000
                }
              ],
              "profileTombstones": [],
              "macros": [],
              "macroTombstones": []
            }
        """.trimIndent()
        try {
            ProfileSyncSchemaGuard.decodeAndValidate(poisonedJson.toByteArray(Charsets.UTF_8))
            fail("Expected ForbiddenSecretDetected")
        } catch (_: ProfileSyncError.ForbiddenSecretDetected) {
            // expected
        }
        assertNotNull(Json.parseToJsonElement(encodedBytes.decodeToString()))
    }
}
