package com.shifamily.pocketagent.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.security.SecureRandom

class HeadlessAutomationPolicyTest {

    @Test
    fun defaultConfigIsDisabledWithNoSecret() {
        val config = HeadlessAutomationPolicy.defaultConfig()
        assertFalse(config.isEnabled)
        assertNull(config.secretToken)
        assertFalse(config.hasValidSecret)
        assertNull(config.maskedSecretPreview)
    }

    @Test
    fun enableGeneratesHighEntropySecretAndMasksPreviewAndToStringRedacts() {
        val enabled = HeadlessAutomationPolicy.enable(HeadlessAutomationPolicy.defaultConfig())
        assertTrue(enabled.isEnabled)
        assertTrue(enabled.hasValidSecret)
        val secret = enabled.secretToken
        assertNotNull(secret)
        assertTrue(secret!!.startsWith(HeadlessAutomationConstants.SECRET_PREFIX))
        assertTrue(secret.length >= 48)
        assertTrue(HeadlessAutomationPolicy.isWellFormedSecret(secret))

        val preview = enabled.maskedSecretPreview
        assertNotNull(preview)
        assertTrue(preview!!.startsWith(HeadlessAutomationConstants.SECRET_PREFIX))
        assertTrue(preview.endsWith(secret.takeLast(4)))
        assertFalse(preview.contains(secret.substring(8, 24)))
        assertFalse(enabled.toString().contains(secret))

        // Enabling when already enabled preserves the valid secret
        val reEnabled = HeadlessAutomationPolicy.enable(enabled)
        assertEquals(secret, reEnabled.secretToken)
    }

    @Test
    fun rotateDisableLogoutAndNoServersWipeOrReplaceSecret() {
        val enabled = HeadlessAutomationPolicy.enable(HeadlessAutomationPolicy.defaultConfig(), SecureRandom())
        val rotated = HeadlessAutomationPolicy.rotateSecret(enabled, SecureRandom())
        assertTrue(rotated.isEnabled)
        assertNotNull(rotated.secretToken)
        assertNotEquals(enabled.secretToken, rotated.secretToken)
        assertFalse(HeadlessAutomationPolicy.constantTimeMatches(rotated.secretToken, enabled.secretToken))

        val disabled = HeadlessAutomationPolicy.disable()
        assertFalse(disabled.isEnabled)
        assertNull(disabled.secretToken)

        // Rotating while disabled stays disabled with null secret
        val rotatedWhileOff = HeadlessAutomationPolicy.rotateSecret(disabled)
        assertFalse(rotatedWhileOff.isEnabled)
        assertNull(rotatedWhileOff.secretToken)

        assertEquals(HeadlessAutomationPolicy.defaultConfig(), HeadlessAutomationPolicy.resetForLogout())
        assertEquals(HeadlessAutomationPolicy.defaultConfig(), HeadlessAutomationPolicy.resetForNoServers())
    }

    @Test
    fun constantTimeMatchesValidatesStrictExactMatch() {
        val secret = HeadlessAutomationPolicy.generateSecret()
        assertTrue(HeadlessAutomationPolicy.constantTimeMatches(secret, secret))
        assertFalse(HeadlessAutomationPolicy.constantTimeMatches(secret, null))
        assertFalse(HeadlessAutomationPolicy.constantTimeMatches(secret, ""))
        assertFalse(HeadlessAutomationPolicy.constantTimeMatches(secret, " $secret "))
        assertFalse(HeadlessAutomationPolicy.constantTimeMatches(secret, secret.dropLast(1)))
        assertFalse(HeadlessAutomationPolicy.constantTimeMatches(secret, "${secret}x"))
        val flippedLast = secret.dropLast(1) + if (secret.last() == 'a') 'b' else 'a'
        assertFalse(HeadlessAutomationPolicy.constantTimeMatches(secret, flippedLast))
        // Malformed stored secret must fail closed even if caller passes the same string
        assertFalse(HeadlessAutomationPolicy.constantTimeMatches("short", "short"))
        assertFalse(HeadlessAutomationPolicy.constantTimeMatches("wrong_prefix_123456789012345678901234", "wrong_prefix_123456789012345678901234"))
    }

    @Test
    fun defaultOffDeniesAllBroadcastActionsAndNonCaptureActivityActions() {
        val off = HeadlessAutomationPolicy.defaultConfig()
        val fakeKey = HeadlessAutomationPolicy.generateSecret()

        for (kind in listOf(
            HeadlessActionKind.CAPTURE,
            HeadlessActionKind.CHECK_STATUS,
            HeadlessActionKind.ASK_POCKET_AGENT,
        )) {
            val rxDecision = HeadlessAutomationPolicy.evaluate(
                surface = HeadlessInvocationSurface.BROADCAST_RECEIVER,
                kind = kind,
                config = off,
                providedSecret = fakeKey,
                isAppLockEnabled = false,
                isAppLocked = false,
            )
            assertTrue("Expected DenyDisabled on receiver for $kind", rxDecision is HeadlessCallerDecision.DenyDisabled)
            assertFalse(HeadlessAutomationPolicy.mayReturnResultToCaller(rxDecision, kind))
        }

        // Activity ASK_POCKET_AGENT and CHECK_STATUS are ALWAYS denied when off
        for (kind in listOf(HeadlessActionKind.CHECK_STATUS, HeadlessActionKind.ASK_POCKET_AGENT)) {
            val actDecision = HeadlessAutomationPolicy.evaluate(
                surface = HeadlessInvocationSurface.ACTIVITY,
                kind = kind,
                config = off,
                providedSecret = null,
                isAppLockEnabled = false,
                isAppLocked = false,
            )
            assertTrue("Expected DenyDisabled on activity for $kind", actDecision is HeadlessCallerDecision.DenyDisabled)
            assertFalse(HeadlessAutomationPolicy.mayReturnResultToCaller(actDecision, kind))
        }

        // Activity CAPTURE (Google App Actions CREATE_NOTE) requires explicit interactive confirmation
        // and NEVER returns results to the caller
        val createNoteDecision = HeadlessAutomationPolicy.evaluate(
            surface = HeadlessInvocationSurface.ACTIVITY,
            kind = HeadlessActionKind.CAPTURE,
            config = off,
            providedSecret = null,
            isAppLockEnabled = false,
            isAppLocked = false,
        )
        assertEquals(HeadlessCallerDecision.RequireUserConfirmation, createNoteDecision)
        assertFalse(HeadlessAutomationPolicy.mayReturnResultToCaller(createNoteDecision, HeadlessActionKind.CAPTURE))
    }

    @Test
    fun optedInRequiresExactPerInstallSecretAndNeverReturnsAskResultToUnverifiedCaller() {
        val on = HeadlessAutomationPolicy.enable(HeadlessAutomationPolicy.defaultConfig())
        val validKey = on.secretToken!!
        val wrongKey = HeadlessAutomationPolicy.generateSecret()

        for (surface in HeadlessInvocationSurface.entries) {
            for (kind in listOf(
                HeadlessActionKind.CAPTURE,
                HeadlessActionKind.CHECK_STATUS,
                HeadlessActionKind.ASK_POCKET_AGENT,
            )) {
                // Valid secret -> AllowHeadless
                val allowed = HeadlessAutomationPolicy.evaluate(
                    surface = surface,
                    kind = kind,
                    config = on,
                    providedSecret = validKey,
                    isAppLockEnabled = false,
                    isAppLocked = false,
                )
                assertEquals(HeadlessCallerDecision.AllowHeadless, allowed)
                assertTrue(HeadlessAutomationPolicy.mayReturnResultToCaller(allowed, kind))

                // Missing or wrong secret -> NEVER AllowHeadless and NEVER return results
                for (badKey in listOf(null, "", wrongKey)) {
                    val unverified = HeadlessAutomationPolicy.evaluate(
                        surface = surface,
                        kind = kind,
                        config = on,
                        providedSecret = badKey,
                        isAppLockEnabled = false,
                        isAppLocked = false,
                    )
                    assertNotEquals(HeadlessCallerDecision.AllowHeadless, unverified)
                    assertFalse(
                        "Unverified caller must never receive results for $kind on $surface",
                        HeadlessAutomationPolicy.mayReturnResultToCaller(unverified, kind),
                    )
                    if (surface == HeadlessInvocationSurface.ACTIVITY && kind == HeadlessActionKind.CAPTURE) {
                        assertEquals(HeadlessCallerDecision.RequireUserConfirmation, unverified)
                    } else {
                        assertTrue(
                            "Expected DenyUnauthorized for $kind on $surface, got $unverified",
                            unverified is HeadlessCallerDecision.DenyUnauthorized,
                        )
                    }
                }
            }
        }
    }

    @Test
    fun appLockAlwaysWinsFailClosedEvenWithValidSecretOrActivityCapture() {
        val on = HeadlessAutomationPolicy.enable(HeadlessAutomationPolicy.defaultConfig())
        val validKey = on.secretToken!!

        for (surface in HeadlessInvocationSurface.entries) {
            for (kind in HeadlessActionKind.entries) {
                val lockedWithSecret = HeadlessAutomationPolicy.evaluate(
                    surface = surface,
                    kind = kind,
                    config = on,
                    providedSecret = validKey,
                    isAppLockEnabled = true,
                    isAppLocked = true,
                )
                assertTrue(
                    "App Lock must deny $kind on $surface even with valid secret",
                    lockedWithSecret is HeadlessCallerDecision.DenyLocked,
                )
                assertFalse(HeadlessAutomationPolicy.mayReturnResultToCaller(lockedWithSecret, kind))

                val lockedWithoutSecret = HeadlessAutomationPolicy.evaluate(
                    surface = surface,
                    kind = kind,
                    config = on,
                    providedSecret = null,
                    isAppLockEnabled = true,
                    isAppLocked = true,
                )
                assertTrue(lockedWithoutSecret is HeadlessCallerDecision.DenyLocked)
                assertFalse(HeadlessAutomationPolicy.mayReturnResultToCaller(lockedWithoutSecret, kind))
            }
        }
    }
}
