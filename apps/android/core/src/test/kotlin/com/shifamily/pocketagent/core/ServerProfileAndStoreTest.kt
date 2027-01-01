package com.shifamily.pocketagent.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

class ServerProfileAndStoreTest {

    @Test
    fun normalizesValidUrls() {
        assertEquals("https://hub.example.com", ServerURLNormalizer.normalize("  HTTPS://Hub.Example.COM:443///  "))
        assertEquals("http://192.168.1.20:8787", ServerURLNormalizer.normalize("http://192.168.1.20:8787/"))
        assertEquals("http://homesrv.local", ServerURLNormalizer.normalize("http://homesrv.local:80/"))
        assertEquals("https://hub.example.com/pa", ServerURLNormalizer.normalize("https://hub.example.com/pa///"))
        assertEquals("http://[fd7a:115c:a1e0::1]:8788", ServerURLNormalizer.normalize("http://[FD7A:115C:A1E0::1]:8788/"))
    }

    @Test
    fun rejectsInvalidUrlsWithSpecificErrors() {
        assertValidationError<ServerURLValidationError.Empty>("   ")
        assertValidationError<ServerURLValidationError.MissingScheme>("192.168.1.10:8787")
        assertValidationError<ServerURLValidationError.MissingScheme>("hub.example.com")
        assertValidationError<ServerURLValidationError.UnsupportedScheme>("ftp://hub.example.com")
        assertValidationError<ServerURLValidationError.UnsupportedScheme>("javascript:alert(1)")
        assertValidationError<ServerURLValidationError.CredentialsNotAllowed>("https://user:pass@hub.example.com")
        assertValidationError<ServerURLValidationError.InvalidPort>("http://hub.local:0")
        assertValidationError<ServerURLValidationError.InvalidPort>("http://hub.local:70000")
        assertValidationError<ServerURLValidationError.InvalidPort>("http://hub.local:")
        assertValidationError<ServerURLValidationError.QueryOrFragmentNotAllowed>("https://hub.example.com?token=abc")
        assertValidationError<ServerURLValidationError.QueryOrFragmentNotAllowed>("https://hub.example.com/#/agents")
        assertValidationError<ServerURLValidationError.InvalidURL>("https://hub.example.com/with space")
    }

    @Test
    fun classifiesLocalAndRemoteHosts() {
        assertTrue(LocalNetworkClassifier.isLoopback("localhost"))
        assertTrue(LocalNetworkClassifier.isLoopback("127.0.0.1"))
        assertTrue(LocalNetworkClassifier.isLoopback("::1"))
        assertTrue(LocalNetworkClassifier.isLocalNetwork("10.0.2.2"))
        assertTrue(LocalNetworkClassifier.isLocalNetwork("192.168.1.15"))
        assertTrue(LocalNetworkClassifier.isLocalNetwork("100.100.1.2"))
        assertTrue(LocalNetworkClassifier.isLocalNetwork("fd7a:115c:a1e0::1"))
        assertTrue(LocalNetworkClassifier.isLocalNetwork("homesrv"))
        assertTrue(LocalNetworkClassifier.isLocalNetwork("homesrv.local"))
        assertFalse(LocalNetworkClassifier.isLocalNetwork("hub.example.com"))
        assertFalse(LocalNetworkClassifier.isLocalNetwork("box.tail1234.ts.net"))
        assertTrue(LocalNetworkClassifier.isTailscaleDomain("box.tail1234.ts.net"))
        assertTrue(LocalNetworkClassifier.isPrivateDomain("dev.internal"))
    }

    @Test
    fun storeCrudPersistenceAndLifecycleCleanupPolicy() {
        val persistence = InMemoryServerStorePersistence()
        val store = ServerStore(persistence = persistence, clockMs = { 1_700_000_000_000L })

        val p1 = store.add(name = "", urlString = "http://192.168.1.50:8787/", kind = ServerKind.STANDALONE)
        assertEquals("192.168.1.50:8787", p1.name)
        assertEquals("http://192.168.1.50:8787", p1.urlString)
        assertEquals(p1.id, store.activeProfileId)

        // Duplicate normalized URL is rejected
        try {
            store.add(name = "Dup", urlString = "HTTP://192.168.1.50:8787///")
            fail("Expected DuplicateUrl")
        } catch (_: ServerStoreError.DuplicateUrl) {
            // expected
        }

        val p2 = store.add(name = "Home Hub", urlString = "https://hub.example.com:443", kind = ServerKind.HUB, select = false)
        assertEquals(p1.id, store.activeProfileId)
        assertEquals(2, store.profiles.size)

        // Reload from persistence restores exact profiles and active selection
        val reloaded = ServerStore(persistence = persistence)
        assertEquals(2, reloaded.profiles.size)
        assertEquals(p1.id, reloaded.activeProfileId)
        assertEquals(p2.id, reloaded.profileMatchingUrl("https://HUB.example.com/")?.id)

        // Edit same-origin vs changed-origin cleanup classification
        val renamed = reloaded.update(id = p1.id, name = "Workstation", urlString = "http://192.168.1.50:8787/pa")
        assertEquals(
            ServerProfileMutationKind.SAME_ORIGIN_METADATA_OR_PATH_EDIT,
            ServerLifecycleCleanupPolicy.classifyEdit(p1, renamed),
        )
        assertFalse(ServerLifecycleCleanupPolicy.plan(ServerProfileMutationKind.SAME_ORIGIN_METADATA_OR_PATH_EDIT).clearSessionState)

        val originChanged = reloaded.update(id = p1.id, name = "Workstation", urlString = "https://192.168.1.50:8443")
        assertEquals(
            ServerProfileMutationKind.ORIGIN_CHANGED,
            ServerLifecycleCleanupPolicy.classifyEdit(renamed, originChanged),
        )
        assertTrue(ServerLifecycleCleanupPolicy.plan(ServerProfileMutationKind.ORIGIN_CHANGED).clearSessionState)

        // Select, move, delete fallback
        assertTrue(reloaded.select(p2.id))
        assertEquals(p2.id, reloaded.activeProfileId)
        reloaded.move(fromIndex = 1, toIndex = 0)
        assertEquals(p2.id, reloaded.profiles.first().id)

        assertNotNull(reloaded.delete(p2.id))
        assertEquals(p1.id, reloaded.activeProfileId)
        assertNotNull(reloaded.delete(p1.id))
        assertNull(reloaded.activeProfileId)
        assertTrue(reloaded.profiles.isEmpty())
    }

    @Test
    fun reconcileKindFromNavStateUpdatesAndPersistsSafely() {
        val persistence = InMemoryServerStorePersistence()
        val store = ServerStore(persistence = persistence)
        val hubProfile = store.add(name = "Home Hub", urlString = "https://hub.example.com", kind = ServerKind.UNKNOWN)
        val standaloneProfile = store.add(name = "Dev Box", urlString = "https://dev.example.com", kind = ServerKind.UNKNOWN, select = false)

        val hubOrigin = Origin.fromUrlString("https://hub.example.com")!!
        val devOrigin = Origin.fromUrlString("https://dev.example.com")!!
        val evilOrigin = Origin.fromUrlString("https://evil.example.com")!!

        val hubNav = NavStateSyncPayload(
            routeKind = NativeNavRouteKind.HOME,
            isHub = true,
            activeTab = NativeDockTab.HOME,
            pendingApprovals = 0,
            runningAgents = 1,
            showDock = true,
        )
        val standaloneNav = NavStateSyncPayload(
            routeKind = NativeNavRouteKind.HOME,
            isHub = false,
            activeTab = NativeDockTab.HOME,
            pendingApprovals = 0,
            runningAgents = 0,
            showDock = true,
        )

        // Unauthenticated syncNavState is ignored.
        assertNull(store.reconcileKindFromNavState(hubProfile.id, hubNav, isAuthenticated = false, sourceOrigin = hubOrigin))
        assertEquals(ServerKind.UNKNOWN, store.profile(hubProfile.id)?.kind)

        // Mismatched origin is ignored.
        assertNull(store.reconcileKindFromNavState(hubProfile.id, hubNav, isAuthenticated = true, sourceOrigin = evilOrigin))
        assertEquals(ServerKind.UNKNOWN, store.profile(hubProfile.id)?.kind)

        // Empty logout reset payload (sent before setAuthenticated(false)) must not stamp UNKNOWN as STANDALONE.
        assertNull(store.reconcileKindFromNavState(hubProfile.id, NavStateSyncPayload.EMPTY, isAuthenticated = true, sourceOrigin = hubOrigin))
        assertEquals(ServerKind.UNKNOWN, store.profile(hubProfile.id)?.kind)

        // Authenticated matching-origin syncNavState(isHub = true) promotes UNKNOWN -> HUB and persists.
        assertEquals(
            ServerKind.HUB,
            store.reconcileKindFromNavState(hubProfile.id, hubNav, isAuthenticated = true, sourceOrigin = hubOrigin),
        )
        assertEquals(ServerKind.HUB, store.profile(hubProfile.id)?.kind)

        // Known HUB is never downgraded to STANDALONE when isHub = false.
        assertNull(store.reconcileKindFromNavState(hubProfile.id, standaloneNav, isAuthenticated = true, sourceOrigin = hubOrigin))
        assertEquals(ServerKind.HUB, store.profile(hubProfile.id)?.kind)

        // Authenticated matching-origin syncNavState(isHub = false) promotes UNKNOWN -> STANDALONE.
        assertEquals(
            ServerKind.STANDALONE,
            store.reconcileKindFromNavState(standaloneProfile.id, standaloneNav, isAuthenticated = true, sourceOrigin = devOrigin),
        )
        assertEquals(ServerKind.STANDALONE, store.profile(standaloneProfile.id)?.kind)

        // Re-evaluating STANDALONE with isHub = true upgrades it to HUB.
        assertEquals(
            ServerKind.HUB,
            store.reconcileKindFromNavState(standaloneProfile.id, hubNav, isAuthenticated = true, sourceOrigin = devOrigin),
        )
        assertEquals(ServerKind.HUB, store.profile(standaloneProfile.id)?.kind)

        // Persisted across reload.
        val reloaded = ServerStore(persistence = persistence)
        assertEquals(ServerKind.HUB, reloaded.profile(hubProfile.id)?.kind)
        assertEquals(ServerKind.HUB, reloaded.profile(standaloneProfile.id)?.kind)
    }

    private inline fun <reified T : ServerURLValidationError> assertValidationError(raw: String) {
        try {
            ServerURLNormalizer.normalize(raw)
            fail("Expected ${T::class.simpleName} for input: $raw")
        } catch (e: ServerURLValidationError) {
            assertTrue("Expected ${T::class.simpleName} but got ${e::class.simpleName}", e is T)
        }
    }
}
