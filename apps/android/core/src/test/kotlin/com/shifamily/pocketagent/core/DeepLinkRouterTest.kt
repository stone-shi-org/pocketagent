package com.shifamily.pocketagent.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class DeepLinkRouterTest {

    private val standaloneCtx = DeepLinkContext(
        serverKind = ServerKind.STANDALONE,
        defaultVaultId = "vault-main",
        lastInkBreakoutHash = "#/breakout/ink/vault-main/Notebook.md",
        lastNotesHash = "#/notes/vault-main/Welcome.md",
    )

    private val hubCtx = DeepLinkContext(
        serverKind = ServerKind.HUB,
        defaultHostId = "dev01",
    )

    @Test
    fun routesAllCoreDeepLinkActionsSafely() {
        assertEquals(
            ResolvedRoute("#/agents"),
            DeepLinkRouter.resolveUri("pocketagent://agents", standaloneCtx),
        )
        assertEquals(
            ResolvedRoute("#/hub/agents"),
            DeepLinkRouter.resolveUri("pocketagent://agents", hubCtx),
        )
        assertEquals(
            ResolvedRoute("#/h/dev02/agents"),
            DeepLinkRouter.resolveUri("pocketagent://agents?host=dev02", hubCtx),
        )

        assertEquals(
            ResolvedRoute("#/notes/vault-main"),
            DeepLinkRouter.resolveUri("pocketagent://notes", standaloneCtx),
        )
        assertEquals(
            ResolvedRoute("#/hub/notes"),
            DeepLinkRouter.resolveUri("pocketagent://notes", hubCtx),
        )
        assertEquals(
            ResolvedRoute("#/h/dev02/notes"),
            DeepLinkRouter.resolveUri("pocketagent://notes?host=dev02", hubCtx),
        )
        assertEquals(
            ResolvedRoute("#/notes/work/Daily.md"),
            DeepLinkRouter.resolveUri("pocketagent://notes/work/Daily.md", standaloneCtx),
        )

        assertEquals(
            ResolvedRoute("#/notes/vault-main?date=today", action = DeepLinkAction.OPEN_DAILY_NOTE),
            DeepLinkRouter.resolveUri("pocketagent://daily-note", standaloneCtx),
        )
        assertEquals(
            ResolvedRoute("#/", action = DeepLinkAction.OPEN_DAILY_NOTE),
            DeepLinkRouter.resolveUri("pocketagent://daily-note", hubCtx),
        )

        assertEquals(
            ResolvedRoute(
                hashRoute = "#/breakout/ink/vault-main/Notebook.md",
                prefersAdjacentWindowOnLargeScreen = true,
            ),
            DeepLinkRouter.resolveUri("pocketagent://ink", standaloneCtx),
        )
        assertEquals(
            ResolvedRoute("#/", prefersAdjacentWindowOnLargeScreen = false),
            DeepLinkRouter.resolveUri("pocketagent://ink", hubCtx),
        )

        assertEquals(
            ResolvedRoute("#/", action = DeepLinkAction.NATIVE_CAPTURE),
            DeepLinkRouter.resolveUri("pocketagent://native-capture", standaloneCtx),
        )
        assertEquals(
            ResolvedRoute("#/h/dev02", action = DeepLinkAction.VOICE_ASSIST),
            DeepLinkRouter.resolveUri("pocketagent://voice?host=dev02", hubCtx),
        )
        assertEquals(
            ResolvedRoute("#/agents", action = DeepLinkAction.OPEN_INBOX),
            DeepLinkRouter.resolveUri("pocketagent://inbox", standaloneCtx),
        )
        assertEquals(
            ResolvedRoute("#/hub/agents", action = DeepLinkAction.OPEN_INBOX),
            DeepLinkRouter.resolveUri("pocketagent://inbox", hubCtx),
        )
    }

    @Test
    fun normalizesCanonicalAndLegacyBreakoutRoutesAndRejectsUnsafeInputs() {
        assertEquals("#/breakout/notes/v1/Note.md", DeepLinkRouter.normalizeHashRoute("#/notes-breakout/v1/Note.md"))
        assertEquals("#/breakout/ink/v1", DeepLinkRouter.normalizeHashRoute("/#/ink-breakout/v1"))
        assertEquals("#/h/dev01/breakout/ink/v1", DeepLinkRouter.normalizeHashRoute("/h/dev01/ink-breakout/v1"))
        assertEquals("#/s/sess-1?turn=4", DeepLinkRouter.normalizeHashRoute("s/sess-1?turn=4"))

        val breakoutResolved = DeepLinkRouter.resolveUri("pocketagent://open?route=%2Fnotes-breakout%2Fv1", standaloneCtx)
        assertEquals(
            ResolvedRoute("#/breakout/notes/v1", prefersAdjacentWindowOnLargeScreen = true),
            breakoutResolved,
        )

        // Unsafe routes must be rejected
        assertNull(DeepLinkRouter.normalizeHashRoute(""))
        assertNull(DeepLinkRouter.normalizeHashRoute("javascript:alert(1)"))
        assertNull(DeepLinkRouter.normalizeHashRoute("https://evil.example/pwn"))
        assertNull(DeepLinkRouter.normalizeHashRoute("//evil.example/pwn"))
        assertNull(DeepLinkRouter.normalizeHashRoute("#//evil.example/pwn"))
        assertNull(DeepLinkRouter.normalizeHashRoute("#/notes/../../etc/passwd"))
        assertNull(DeepLinkRouter.normalizeHashRoute("#/notes\\secret"))
        assertNull(DeepLinkRouter.normalizeHashRoute("#/notes\nfoo"))
        assertNull(DeepLinkRouter.normalizeHashRoute("#/" + "a".repeat(600)))
    }

    @Test
    fun buildsSameOriginUrlsAndExtractsHashRoutesSafely() {
        val origin = Origin.fromUrlString("https://hub.example.com")!!
        assertEquals(
            "https://hub.example.com/#/breakout/ink/v1",
            DeepLinkRouter.buildUrl("https://hub.example.com/", "#/ink-breakout/v1"),
        )
        assertEquals(
            "https://hub.example.com/code/?folder=/work",
            DeepLinkRouter.buildUrl("https://hub.example.com", "/code/?folder=/work"),
        )
        assertNull(DeepLinkRouter.buildUrl("https://hub.example.com", "//evil.example/phish"))
        assertNull(DeepLinkRouter.buildUrl("https://hub.example.com", "/code/../secret"))

        assertEquals(
            "#/s/sess-42",
            DeepLinkRouter.extractHashRoute("https://hub.example.com/#/s/sess-42", allowedOrigin = origin),
        )
        assertEquals(
            "#/h/dev01/s/sess-42",
            DeepLinkRouter.extractHashRoute("/#/h/dev01/s/sess-42", allowedOrigin = origin),
        )
        assertNull(
            DeepLinkRouter.extractHashRoute("https://evil.example/#/s/sess-42", allowedOrigin = origin),
        )
    }

    @Test
    fun lastRouteStoreRecordsInkNotesVaultAndHostAndClearsOnDelete() {
        val store = LastRouteStore()
        val profile = ServerProfile.create(name = "Hub", urlString = "https://hub.example.com", kind = ServerKind.HUB)

        store.recordUrl("https://hub.example.com/#/h/dev01/notes/work/Welcome.md", profile.id)
        store.recordUrl("https://hub.example.com/#/h/dev01/breakout/ink/work/Sketch.md", profile.id)

        val ctx = store.contextFor(profile)
        assertEquals("dev01", ctx.defaultHostId)
        assertEquals("work", ctx.defaultVaultId)
        assertEquals("#/h/dev01/notes/work/Welcome.md", ctx.lastNotesHash)
        assertEquals("#/h/dev01/breakout/ink/work/Sketch.md", ctx.lastInkBreakoutHash)

        assertTrue(DeepLinkRouter.isBreakoutHash(ctx.lastInkBreakoutHash!!))
        assertTrue(DeepLinkRouter.isInkBreakoutHash(ctx.lastInkBreakoutHash))
        assertFalse(DeepLinkRouter.isInkBreakoutHash(ctx.lastNotesHash!!))

        store.clear(profile.id)
        val cleared = store.contextFor(profile)
        assertNull(cleared.defaultHostId)
        assertNull(cleared.defaultVaultId)
        assertNull(cleared.lastInkBreakoutHash)
    }
}
