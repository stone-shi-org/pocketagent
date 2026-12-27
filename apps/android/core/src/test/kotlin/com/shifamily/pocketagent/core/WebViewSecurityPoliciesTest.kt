package com.shifamily.pocketagent.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class WebViewSecurityPoliciesTest {

    @Test
    fun resolvesFileChooserAcceptTypesWithSafeFallback() {
        assertEquals(
            ResolvedFileChooserMimeSpec("*/*", emptyList()),
            WebFileChooserMimePolicy.resolve(emptyList()),
        )
        assertEquals(
            ResolvedFileChooserMimeSpec("image/*", emptyList()),
            WebFileChooserMimePolicy.resolve(listOf("image/*")),
        )
        assertEquals(
            ResolvedFileChooserMimeSpec(
                "*/*",
                listOf("image/*", "application/pdf", "text/markdown"),
            ),
            WebFileChooserMimePolicy.resolve(listOf("image/*, .pdf", ".md")),
        )
        // Unknown extension falls back to */* so code/text uploads are never blocked
        assertEquals(
            ResolvedFileChooserMimeSpec("*/*", emptyList()),
            WebFileChooserMimePolicy.resolve(listOf(".png", ".unknownext")),
        )
        // Custom resolver handles platform MimeTypeMap extensions
        assertEquals(
            ResolvedFileChooserMimeSpec("text/x-kotlin", emptyList()),
            WebFileChooserMimePolicy.resolve(listOf(".kt")) { ext -> if (ext == "kt") "text/x-kotlin" else null },
        )
    }

    @Test
    fun gatesWebMediaPermissionsBehindOriginAppLockAndAndroidRuntimeGrants() {
        // Locked or off-origin -> always Deny
        assertEquals(
            WebMediaPermissionDecision.Deny,
            WebMediaPermissionPolicy.evaluateInitial(
                requestedResources = setOf(WebMediaResource.AUDIO),
                isLocked = true,
                isOriginAllowed = true,
                hasRecordAudioPermission = true,
                hasCameraPermission = true,
            ),
        )
        assertEquals(
            WebMediaPermissionDecision.Deny,
            WebMediaPermissionPolicy.evaluateInitial(
                requestedResources = setOf(WebMediaResource.AUDIO),
                isLocked = false,
                isOriginAllowed = false,
                hasRecordAudioPermission = true,
                hasCameraPermission = true,
            ),
        )

        // Fresh install (no runtime perms) -> requests missing Android runtime permissions first
        val fresh = WebMediaPermissionPolicy.evaluateInitial(
            requestedResources = setOf(WebMediaResource.AUDIO, WebMediaResource.VIDEO),
            isLocked = false,
            isOriginAllowed = true,
            hasRecordAudioPermission = false,
            hasCameraPermission = false,
        )
        assertEquals(
            WebMediaPermissionDecision.RequestRuntimePermissions(
                missingResources = setOf(WebMediaResource.AUDIO, WebMediaResource.VIDEO),
                requestedAllowedResources = setOf(WebMediaResource.AUDIO, WebMediaResource.VIDEO),
            ),
            fresh,
        )

        // Already granted -> grants immediately
        val ready = WebMediaPermissionPolicy.evaluateInitial(
            requestedResources = setOf(WebMediaResource.AUDIO),
            isLocked = false,
            isOriginAllowed = true,
            hasRecordAudioPermission = true,
            hasCameraPermission = false,
        )
        assertEquals(WebMediaPermissionDecision.GrantNow(setOf(WebMediaResource.AUDIO)), ready)

        // Partial grant after runtime dialog (mic allowed, camera denied) -> grants ONLY audio
        val partial = WebMediaPermissionPolicy.resolveAfterRuntimePrompt(
            requestedResources = setOf(WebMediaResource.AUDIO, WebMediaResource.VIDEO),
            isLocked = false,
            isOriginAllowed = true,
            hasRecordAudioPermission = true,
            hasCameraPermission = false,
        )
        assertEquals(setOf(WebMediaResource.AUDIO), partial)

        // If locked or navigated off-origin while dialog was open -> grants nothing
        assertTrue(
            WebMediaPermissionPolicy.resolveAfterRuntimePrompt(
                requestedResources = setOf(WebMediaResource.AUDIO),
                isLocked = true,
                isOriginAllowed = true,
                hasRecordAudioPermission = true,
                hasCameraPermission = true,
            ).isEmpty(),
        )
        assertTrue(
            WebMediaPermissionPolicy.resolveAfterRuntimePrompt(
                requestedResources = setOf(WebMediaResource.AUDIO),
                isLocked = false,
                isOriginAllowed = false,
                hasRecordAudioPermission = true,
                hasCameraPermission = true,
            ).isEmpty(),
        )
    }

    @Test
    fun buildsScopedOriginCookieExpiryWithoutAffectingOtherServers() {
        val serverA = ServerProfile.create(name = "A", urlString = "https://hub-a.example.com")
        val serverB = ServerProfile.create(name = "B", urlString = "https://hub-b.example.com")
        val serverASubpath = ServerProfile.create(name = "A2", urlString = "https://hub-a.example.com/pa")

        // Deleting A while only B remains -> expire A's origin cookies
        assertTrue(OriginCookieExpiryPlanner.shouldExpireOriginCookies(serverA.origin!!, listOf(serverB)))
        // Deleting A while A2 on the same origin still remains -> preserve shared origin cookies
        assertFalse(OriginCookieExpiryPlanner.shouldExpireOriginCookies(serverA.origin!!, listOf(serverB, serverASubpath)))

        val plan = OriginCookieExpiryPlanner.buildExpiryPlan(
            origin = serverA.origin!!,
            rawCookieHeader = "pocketagent_sid=secret123; custom_pref=1; invalid name=bad",
            profileUrlString = "https://hub-a.example.com/pa",
        )
        assertEquals("https://hub-a.example.com", plan.targetUrl)
        assertTrue(plan.setCookieHeaders.any { it.startsWith("pocketagent_sid=; Max-Age=0;") && it.contains("; Secure") })
        assertTrue(plan.setCookieHeaders.any { it.startsWith("pocketagent_hub_sid=; Max-Age=0;") })
        assertTrue(plan.setCookieHeaders.any { it.startsWith("custom_pref=; Max-Age=0;") && it.contains("Path=/pa") })
        assertFalse(plan.setCookieHeaders.any { it.contains("secret123") })
        assertFalse(plan.setCookieHeaders.any { it.contains("invalid name") })
    }
}
