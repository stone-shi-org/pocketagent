package com.shifamily.pocketagent.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class RouteHandoffQRTest {

    private val profile = ServerProfile(
        id = "srv-1",
        name = "Home Hub",
        urlString = "https://hub.example.com",
        kind = ServerKind.HUB,
        createdAtEpochMs = 1_700_000_000_000L,
    )

    @Test
    fun buildsAndParsesCanonicalCrossPlatformHandoffUris() {
        val routes = listOf(
            "#/",
            "#/agents",
            "#/s/sess-42",
            "#/h/host-alpha/s/sess-42",
            "#/h/host-alpha/s/sess-42?tab=diff",
            "#/h/host-alpha/planner/chat-9?tab=artifacts",
            "#/notes/vault-1/daily/2026-04-12.md?date=today",
        )
        for (route in routes) {
            val built = RouteHandoffQRBuilder.build(profile, route)
            assertTrue("Expected build success for $route, got $built", built is RouteHandoffQRResult.Success)
            val payload = (built as RouteHandoffQRResult.Success).payload
            assertEquals("https://hub.example.com", payload.normalizedOriginString)
            assertEquals(route, payload.hashRoute)
            assertTrue(payload.uriString.startsWith("pocketagent://handoff?"))

            // Round-trip through parser & PocketAgentDeepLink
            val parsed = RouteHandoffQRParser.parse(payload.uriString)
            assertEquals(RouteHandoffQRResult.Success(payload), parsed)

            val deepLink = PocketAgentDeepLink.parse(payload.uriString)
            assertEquals(PocketAgentDeepLink.HandoffRoute(payload), deepLink)
        }
    }

    @Test
    fun buildsFromCurrentWebViewUrlStrippingOuterQueryAndVerifyingOrigin() {
        // Outer HTTP query string is stripped; only origin + safe hash route remain
        val res = RouteHandoffQRBuilder.buildFromCurrentUrl(
            currentUrl = "https://hub.example.com/?ignored=1#/h/prod-1/s/sess-7",
            profile = profile,
        )
        assertTrue(res is RouteHandoffQRResult.Success)
        val payload = (res as RouteHandoffQRResult.Success).payload
        assertEquals("https://hub.example.com", payload.normalizedOriginString)
        assertEquals("#/h/prod-1/s/sess-7", payload.hashRoute)

        // Mismatched origin rejected
        val offOrigin = RouteHandoffQRBuilder.buildFromCurrentUrl(
            currentUrl = "https://evil.example.com/#/s/sess-7",
            profile = profile,
        )
        assertEquals(RouteHandoffQRResult.Failure(RouteHandoffQRError.OriginMismatch), offOrigin)

        // `/code/` path rejected
        val codePath = RouteHandoffQRBuilder.buildFromCurrentUrl(
            currentUrl = "https://hub.example.com/code/index.html",
            profile = profile,
        )
        assertEquals(RouteHandoffQRResult.Failure(RouteHandoffQRError.InvalidRoute), codePath)
    }

    @Test
    fun buildsForDiffViewerSessionsAndPlannerChats() {
        val diffRes = RouteHandoffQRBuilder.buildForDiff(
            profile = profile,
            request = DiffViewerOpenRequest(
                sessionId = "sess-99",
                hostId = "prod-east",
                kind = DiffViewerTargetKind.SESSION,
                initialTab = DiffViewerTab.DIFF,
            ),
        )
        assertTrue(diffRes is RouteHandoffQRResult.Success)
        assertEquals("#/h/prod-east/s/sess-99?tab=diff", diffRes.getOrNull()!!.hashRoute)

        val artRes = RouteHandoffQRBuilder.buildForDiff(
            profile = profile,
            request = DiffViewerOpenRequest(
                sessionId = "chat-55",
                hostId = null,
                kind = DiffViewerTargetKind.PLANNER_CHAT,
                initialTab = DiffViewerTab.ARTIFACTS,
            ),
        )
        assertTrue(artRes is RouteHandoffQRResult.Success)
        assertEquals("#/planner/chat-55?tab=artifacts", artRes.getOrNull()!!.hashRoute)
    }

    @Test
    fun strictlyRejectsSecretsCookiesTokensPromptsAndDisallowedParams() {
        val rejectedUris = listOf(
            // Extra query keys / secrets
            "pocketagent://handoff?url=https%3A%2F%2Fhub.example.com&route=%23%2F&token=secret123",
            "pocketagent://handoff?url=https%3A%2F%2Fhub.example.com&route=%23%2F&cookie=pocketagent_sid%3Dabc",
            "pocketagent://handoff?url=https%3A%2F%2Fhub.example.com&route=%23%2F&auth=bearer",
            "pocketagent://handoff?url=https%3A%2F%2Fhub.example.com&route=%23%2F&prompt=hello",
            "pocketagent://handoff?url=https%3A%2F%2Fhub.example.com&route=%23%2F&foo=bar",
            // Duplicate parameters
            "pocketagent://handoff?url=https%3A%2F%2Fhub.example.com&url=https%3A%2F%2Fevil.com&route=%23%2F",
            // Scoped PocketAgent tokens & JWTs inside route
            "pocketagent://handoff?url=https%3A%2F%2Fhub.example.com&route=%23%2Fs%2Fpah_0123456789abcdef0123",
            "pocketagent://handoff?url=https%3A%2F%2Fhub.example.com&route=%23%2Fs%2FeyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig",
            "pocketagent://handoff?url=https%3A%2F%2Fhub.example.com&route=%23%2Fs%2Fpocketagent_sid%3Dabc",
            // Disallowed inner route query params
            "pocketagent://handoff?url=https%3A%2F%2Fhub.example.com&route=%23%2Fs%2Fsess-1%3Ftoken%3Dabc",
            "pocketagent://handoff?url=https%3A%2F%2Fhub.example.com&route=%23%2Fs%2Fsess-1%3Ftab%3Dsecret",
            "pocketagent://handoff?url=https%3A%2F%2Fhub.example.com&route=%23%2Fs%2Fsess-1%3Fprompt%3Drm",
            // Embedded credentials, non-origin URL path, outer fragment, traversal, /code/
            "pocketagent://handoff?url=https%3A%2F%2Fuser%3Apass%40hub.example.com&route=%23%2F",
            "pocketagent://handoff?url=https%3A%2F%2Fhub.example.com%2Fapi%2Fsecret&route=%23%2F",
            "pocketagent://handoff?url=https%3A%2F%2Fhub.example.com&route=%23%2F#outer-frag",
            "pocketagent://handoff?url=https%3A%2F%2Fhub.example.com&route=%23%2Fnotes%2F..%2Fsecret",
            "pocketagent://handoff?url=https%3A%2F%2Fhub.example.com&route=%23%2Fcode%2F",
            // Wrong scheme / host / empty
            "",
            "https://hub.example.com/#/s/sess-1",
            "pocketagent://pair?url=https%3A%2F%2Fhub.example.com&route=%23%2F",
        )

        for (uri in rejectedUris) {
            val parsed = RouteHandoffQRParser.parse(uri)
            assertTrue("Expected rejection for $uri, got $parsed", parsed is RouteHandoffQRResult.Failure)
            if (uri.startsWith("pocketagent://handoff")) {
                assertNull("DeepLink parser must reject tainted handoff URI: $uri", PocketAgentDeepLink.parse(uri))
            }
        }
    }

    @Test
    fun appLockPolicyDefersHandoffDeepLinkAndBlocksQrDisplayWhileLocked() {
        val payload = RouteHandoffQRBuilder.build(profile, "#/s/sess-1").getOrNull()!!
        val link = PocketAgentDeepLink.HandoffRoute(payload)

        val buffer = DeferredUnlockBuffer()
        assertEquals(
            AppLockAction.DEFER_UNTIL_UNLOCKED,
            buffer.enqueue(DeferredUnlockEvent.DeepLink(link), isLocked = true),
        )
        assertEquals(
            DeferredUnlockEvent.DeepLink(link),
            buffer.takeIfUnlocked(isLocked = false),
        )
        assertEquals(
            AppLockAction.ALLOW,
            buffer.enqueue(DeferredUnlockEvent.DeepLink(link), isLocked = false),
        )
        assertFalse(AppLockPolicy.allowsRouteHandoffQR(isLocked = true))
        assertTrue(AppLockPolicy.allowsRouteHandoffQR(isLocked = false))
    }

    @Test
    fun pureKotlinQrCodeMatrixEncodesHandoffUrisWithValidFinderPatterns() {
        val payload = RouteHandoffQRBuilder.build(profile, "#/h/prod-1/s/sess-42?tab=diff").getOrNull()!!
        val matrix = QRCodeMatrix.encode(payload.uriString)
        assertNotNull(matrix)
        matrix!!
        assertTrue(matrix.version in 1..20)
        assertEquals(matrix.version * 4 + 17, matrix.size)

        // Top-left 7x7 finder pattern outer ring is dark, inner 5x5 border is light, center 3x3 is dark
        assertTrue(matrix.isDark(0, 0))
        assertTrue(matrix.isDark(6, 0))
        assertTrue(matrix.isDark(0, 6))
        assertFalse(matrix.isDark(1, 1))
        assertTrue(matrix.isDark(3, 3))
        // Dark module invariant at (8, size - 8)
        assertTrue(matrix.isDark(8, matrix.size - 8))

        // Rejects empty and oversized payloads safely
        assertNull(QRCodeMatrix.encode(""))
        assertNull(QRCodeMatrix.encode("a".repeat(2000)))
    }
}
