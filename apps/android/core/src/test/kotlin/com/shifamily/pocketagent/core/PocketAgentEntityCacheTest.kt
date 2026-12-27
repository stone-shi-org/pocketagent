package com.shifamily.pocketagent.core

import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

class PocketAgentEntityCacheTest {

    private fun testProfile(
        id: String = "prof-1",
        url: String = "https://hub.example.com",
        kind: ServerKind = ServerKind.HUB,
    ): ServerProfile = ServerProfile.create(
        id = id,
        name = "Test Hub",
        urlString = url,
        kind = kind,
    )

    private class FakeTransport(
        private val responder: (HttpRequest) -> HttpResponse,
    ) : HeadlessHttpTransport {
        val requests = mutableListOf<HttpRequest>()
        override suspend fun execute(request: HttpRequest, originGuard: OriginGuard): HttpResponse {
            requests.add(request)
            return responder(request)
        }

        override suspend fun streamSse(
            request: HttpRequest,
            originGuard: OriginGuard,
            maxBytes: Int,
            onLine: (String) -> Boolean,
        ): Int = 200
    }

    @Test
    fun sanitizerRejectsSecretsAndPathTraversalWhileKeepingValidEntities() {
        assertNull(PocketAgentEntitySanitizer.sanitizeId("../etc"))
        assertNull(PocketAgentEntitySanitizer.sanitizeId("vault/sub"))
        assertNull(PocketAgentEntitySanitizer.sanitizeId("id?token=1"))
        assertNull(PocketAgentEntitySanitizer.sanitizeDisplayName("Bearer eyJhbGciOiJIUzI1NiJ9.abc.def"))
        assertNull(PocketAgentEntitySanitizer.sanitizeDisplayName("ghp_123456789012345678901234567890123456"))

        val host = CachedHostEntityRecord.create("host-mac", "Mac Studio", isDefault = true)
        assertNotNull(host)
        assertEquals(PocketAgentEntityKind.HOST, host!!.kind)

        val bot = CachedBotEntityRecord.create(
            workspaceId = "ws-eng",
            displayName = "Engineering Bot",
            hostId = "host-mac",
            hostLabel = "Mac Studio",
            isDefault = true,
        )
        assertNotNull(bot)
        assertEquals("host-mac::ws-eng", bot!!.id)
        assertEquals("host-mac" to "ws-eng", PocketAgentEntityIdCodec.decode(bot.id))

        val vault = CachedVaultEntityRecord.create(
            vaultId = "vault-notes",
            displayName = "Work Notes",
            hostId = "host-mac",
            hostLabel = "Mac Studio",
        )
        assertNotNull(vault)
        assertEquals(PocketAgentEntityKind.NOTES_VAULT, vault!!.kind)
    }

    @Test
    fun entityCacheWipesImmediatelyOnAppLockLogoutServerSwitchAndDelete() {
        val cache = PocketAgentEntityCache(initialLocked = false)
        var locked = false
        var activeProfileId: String? = "prof-1"
        val query = PocketAgentEntityQueryEngine(
            cache = cache,
            lockChecker = HeadlessAppLockChecker { locked },
            activeProfileIdProvider = { activeProfileId },
        )

        val snapshot = PocketAgentEntitySnapshot(
            profileId = "prof-1",
            hosts = listOfNotNull(CachedHostEntityRecord.create("h1", "Alpha", isDefault = true)),
            bots = listOfNotNull(CachedBotEntityRecord.create("b1", "Research Agent", isDefault = true)),
            vaults = listOfNotNull(CachedVaultEntityRecord.create("v1", "Personal Vault")),
        )
        assertTrue(cache.update(snapshot))
        assertEquals(1, query.suggestedHosts().size)
        assertEquals(1, query.suggestedBots().size)
        assertEquals(1, query.suggestedVaults().size)

        // Switching active profile hides previous profile's entities immediately
        activeProfileId = "prof-2"
        assertTrue(query.suggestedVaults().isEmpty())
        activeProfileId = "prof-1"
        assertEquals(1, query.suggestedVaults().size)

        // Engaging App Lock wipes snapshot in RAM AND refuses queries + updates
        locked = true
        cache.setLocked(true)
        assertNull(cache.snapshot.value)
        assertFalse(cache.update(snapshot))
        try {
            query.suggestedVaults()
            fail("Expected HeadlessClientError.AppLocked")
        } catch (_: HeadlessClientError.AppLocked) {
        }

        // Unlocking does NOT resurrect wiped data until a fresh foreground refresh occurs
        locked = false
        cache.setLocked(false)
        assertNull(cache.snapshot.value)
        assertTrue(query.suggestedVaults().isEmpty())

        // Logout / server delete clearAll / clearForProfile
        assertTrue(cache.update(snapshot))
        cache.clearForProfile("prof-1")
        assertNull(cache.snapshot.value)
    }

    @Test
    fun queryEngineRanksExactPrefixSubstringAndHostLabel() {
        val cache = PocketAgentEntityCache(initialLocked = false)
        val query = PocketAgentEntityQueryEngine(
            cache = cache,
            lockChecker = StaticHeadlessAppLockChecker(false),
            activeProfileIdProvider = { "p1" },
        )
        cache.update(
            PocketAgentEntitySnapshot(
                profileId = "p1",
                vaults = listOfNotNull(
                    CachedVaultEntityRecord.create("v1", "Daily Work", hostId = "h1", hostLabel = "Studio"),
                    CachedVaultEntityRecord.create("v2", "Work", hostId = "h1", hostLabel = "Studio"),
                    CachedVaultEntityRecord.create("v3", "Workshop Notes", hostId = "h1", hostLabel = "Studio"),
                    CachedVaultEntityRecord.create("v4", "Recipes", hostId = "h2", hostLabel = "Workstation"),
                ),
            ),
        )

        val matches = query.matchingVaults("work")
        assertEquals(listOf("v2", "v3", "v1", "v4"), matches.map { it.vaultId })
    }

    @Test
    fun refresherPopulatesHubEntitiesAndClearsOn401OrRefusesWhenLocked() = runTest {
        val cache = PocketAgentEntityCache(initialLocked = false)
        var locked = false
        var authExpired = false
        val profile = testProfile()

        val transport = FakeTransport { req ->
            if (authExpired) return@FakeTransport HttpResponse(401, ByteArray(0))
            when {
                req.url.endsWith("/api/hub/hosts") -> HttpResponse(
                    200,
                    """{"hosts":[{"id":"h1","label":"MacBook","isDefault":true,"enabled":true},{"id":"h2","label":"Disabled","enabled":false}]}""".toByteArray(),
                )

                req.url.endsWith("/h/h1/api/planner/workspaces") -> HttpResponse(
                    200,
                    """{"workspaces":[{"id":"ws1","name":"Architect","isDefault":true}]}""".toByteArray(),
                )

                req.url.endsWith("/h/h1/api/notes/vaults") -> HttpResponse(
                    200,
                    """{"vaults":[{"id":"v1","name":"Engineering"}]}""".toByteArray(),
                )

                else -> HttpResponse(404, ByteArray(0))
            }
        }

        val refresher = PocketAgentEntityRefresher(
            cache = cache,
            transport = transport,
            cookieHeaderProvider = { "pocketagent_hub_sid=valid" },
            lockChecker = HeadlessAppLockChecker { locked },
        )

        val snap = refresher.refresh(profile)
        assertNotNull(snap)
        assertEquals(1, snap!!.sanitizedHosts.size)
        assertEquals("MacBook", snap.sanitizedHosts.first().displayName)
        assertEquals(1, snap.sanitizedBots.size)
        assertEquals("h1::ws1", snap.sanitizedBots.first().id)
        assertEquals(1, snap.sanitizedVaults.size)
        assertEquals("h1::v1", snap.sanitizedVaults.first().id)

        // HTTP 401 wipes cache immediately
        authExpired = true
        assertNull(refresher.refresh(profile))
        assertNull(cache.snapshot.value)

        // Locked state skips network calls completely
        authExpired = false
        val countBeforeLocked = transport.requests.size
        locked = true
        cache.setLocked(true)
        assertNull(refresher.refresh(profile))
        assertEquals(countBeforeLocked, transport.requests.size)
    }

    @Test
    fun dynamicEntityShortcutPlannerBuildsBoundedShortcutsAndClearsWhenLocked() {
        val snap = PocketAgentEntitySnapshot(
            profileId = "p1",
            hosts = listOfNotNull(CachedHostEntityRecord.create("h1", "HomeSrv", isDefault = true)),
            bots = listOfNotNull(CachedBotEntityRecord.create("ws1", "Architect", hostId = "h1", hostLabel = "HomeSrv", isDefault = true)),
            vaults = listOfNotNull(
                CachedVaultEntityRecord.create("v1", "Notes", hostId = "h1", hostLabel = "HomeSrv"),
                CachedVaultEntityRecord.create("v2", "Research", hostId = "h1", hostLabel = "HomeSrv"),
            ),
        )

        val unlockedSpecs = DynamicEntityShortcutPlanner.plan(snap, isLocked = false)
        assertEquals(4, unlockedSpecs.size)
        assertEquals(DynamicEntityShortcutActionKind.TARGETED_CAPTURE, unlockedSpecs[0].actionKind)
        assertTrue(unlockedSpecs[0].deepLinkUri.startsWith("pocketagent://native-capture?vault=v1&host=h1"))
        assertEquals(DynamicEntityShortcutActionKind.VOICE_AGENT_QUERY, unlockedSpecs[1].actionKind)
        assertEquals(DynamicEntityShortcutActionKind.HOST_STATUS_CHECK, unlockedSpecs[2].actionKind)
        assertTrue(unlockedSpecs.all { DynamicEntityShortcutPlanner.isEntityShortcutId(it.shortcutId) })

        // Locked or null snapshot yields zero dynamic shortcuts
        assertTrue(DynamicEntityShortcutPlanner.plan(snap, isLocked = true).isEmpty())
        assertTrue(DynamicEntityShortcutPlanner.plan(null, isLocked = false).isEmpty())
    }
}
