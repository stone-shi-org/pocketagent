package com.shifamily.pocketagent.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class Phase1PoliciesTest {

    @Test
    fun classifiesPixelFoldAndTabletLayoutsAndMultiWindowCapability() {
        val pixel = DeviceLayoutClassifier.classify(windowWidthDp = 412, windowHeightDp = 915)
        assertEquals(DeviceLayoutKind.PHONE, pixel.layoutKind)
        assertEquals(BridgePlatform.ANDROID, pixel.bridgePlatform)
        assertFalse(pixel.supportsMultiWindow)
        assertFalse(pixel.isTabletopPosture)

        val foldOpen = DeviceLayoutClassifier.classify(
            windowWidthDp = 790,
            windowHeightDp = 820,
            foldingFeature = FoldingFeatureSnapshot(FoldingFeatureState.FLAT, FoldingFeatureOrientation.VERTICAL, isSeparating = false),
            hasObservedFoldingFeature = true,
        )
        assertEquals(DeviceLayoutKind.FOLD_OPEN, foldOpen.layoutKind)
        assertEquals(BridgePlatform.ANDROID_TABLET, foldOpen.bridgePlatform)
        assertTrue(foldOpen.supportsMultiWindow)

        val foldTabletop = DeviceLayoutClassifier.classify(
            windowWidthDp = 820,
            windowHeightDp = 790,
            foldingFeature = FoldingFeatureSnapshot(FoldingFeatureState.HALF_OPENED, FoldingFeatureOrientation.HORIZONTAL, isSeparating = true),
            hasObservedFoldingFeature = true,
        )
        assertEquals(DeviceLayoutKind.FOLD_HALF_OPENED_TABLETOP, foldTabletop.layoutKind)
        assertTrue(foldTabletop.isTabletopPosture)
        assertTrue(foldTabletop.supportsMultiWindow)
        assertEquals(BridgePlatform.ANDROID_TABLET, foldTabletop.bridgePlatform)

        val foldClosed = DeviceLayoutClassifier.classify(
            windowWidthDp = 412,
            windowHeightDp = 900,
            foldingFeature = null,
            hasObservedFoldingFeature = true,
        )
        assertEquals(DeviceLayoutKind.FOLD_CLOSED, foldClosed.layoutKind)
        assertEquals(BridgePlatform.ANDROID, foldClosed.bridgePlatform)
        assertFalse(foldClosed.supportsMultiWindow)

        val tablet = DeviceLayoutClassifier.classify(windowWidthDp = 1280, windowHeightDp = 800)
        assertEquals(DeviceLayoutKind.TABLET, tablet.layoutKind)
        assertEquals(BridgePlatform.ANDROID_TABLET, tablet.bridgePlatform)
        assertTrue(tablet.supportsMultiWindow)

        // Tablet split-screen half (windowWidthDp < 600 but maxDisplayWidthDp >= 600) keeps multiWindow enabled
        val tabletSplitHalf = DeviceLayoutClassifier.classify(
            windowWidthDp = 400,
            windowHeightDp = 800,
            maxDisplayWidthDp = 1280,
            maxDisplayHeightDp = 800,
            isInMultiWindowMode = true,
        )
        assertEquals(DeviceLayoutKind.TABLET, tabletSplitHalf.layoutKind)
        assertTrue(tabletSplitHalf.supportsMultiWindow)
        assertEquals(BridgePlatform.ANDROID_TABLET, tabletSplitHalf.bridgePlatform)
    }

    @Test
    fun urlRoutingPolicyClassifiesBreakoutsSplitScreenSheetsAndExternalLinks() {
        val guard = OriginGuard.fromUrlString("https://hub.example.com")!!
        val profile = ServerProfile.create(name = "Hub", urlString = "https://hub.example.com")

        // Tablet / unfolded fold -> adjacent split-screen window
        assertEquals(
            NewWindowRoutingDecision.OpenAdjacentWindow("https://hub.example.com/#/breakout/ink/v1", isBreakout = true),
            URLRoutingPolicy.classifyNewWindow("https://hub.example.com/#/breakout/ink/v1", guard, supportsMultiWindow = true),
        )
        assertEquals(
            NewWindowRoutingDecision.OpenAdjacentWindow("https://hub.example.com/#/s/sess-1", isBreakout = false),
            URLRoutingPolicy.classifyNewWindow("https://hub.example.com/#/s/sess-1", guard, supportsMultiWindow = true),
        )

        // Phone / closed fold -> breakout or raw artifact opens in-app modal sheet; standard SPA hash navigates in place
        assertEquals(
            NewWindowRoutingDecision.PresentInAppSheet("https://hub.example.com/#/breakout/notes/v1"),
            URLRoutingPolicy.classifyNewWindow("https://hub.example.com/#/breakout/notes/v1", guard, supportsMultiWindow = false),
        )
        assertEquals(
            NewWindowRoutingDecision.PresentInAppSheet("https://hub.example.com/api/sessions/s1/artifacts/report.pdf"),
            URLRoutingPolicy.classifyNewWindow("https://hub.example.com/api/sessions/s1/artifacts/report.pdf", guard, supportsMultiWindow = false),
        )
        assertEquals(
            NewWindowRoutingDecision.NavigateInPlace("https://hub.example.com/#/agents"),
            URLRoutingPolicy.classifyNewWindow("https://hub.example.com/#/agents", guard, supportsMultiWindow = false),
        )

        // External / system / unsafe schemes
        assertEquals(
            NewWindowRoutingDecision.OpenCustomTab("https://docs.example.org/guide"),
            URLRoutingPolicy.classifyNewWindow("https://docs.example.org/guide", guard, supportsMultiWindow = true),
        )
        assertEquals(
            NewWindowRoutingDecision.OpenSystemUrl("mailto:team@example.com"),
            URLRoutingPolicy.classifyNewWindow("mailto:team@example.com", guard, supportsMultiWindow = true),
        )
        assertEquals(
            NewWindowRoutingDecision.Ignore,
            URLRoutingPolicy.classifyNewWindow("javascript:alert(1)", guard, supportsMultiWindow = true),
        )

        // Bridge openWindow resolution rejects cross-origin
        assertEquals(
            "https://hub.example.com/#/breakout/notes/v1",
            URLRoutingPolicy.resolveBridgeWindowUrl("#/notes-breakout/v1", profile, guard),
        )
        assertNull(URLRoutingPolicy.resolveBridgeWindowUrl("https://evil.example/phish", profile, guard))
    }

    @Test
    fun audioFocusLeaseTrackerHandlesRefCountingMultiWindowAndLockReset() {
        val tracker = AudioFocusLeaseTracker()
        assertFalse(tracker.isActive)

        // Window 1 activates (idempotent duplicate stays NO_CHANGE)
        assertEquals(AudioFocusTransition.ACTIVATE, tracker.setWebVoiceActive("win-1", true))
        assertEquals(AudioFocusTransition.NO_CHANGE, tracker.setWebVoiceActive("win-1", true))
        assertEquals(1, tracker.activeLeaseCount)

        // Window 2 also activates -> still active
        assertEquals(AudioFocusTransition.NO_CHANGE, tracker.setWebVoiceActive("win-2", true))
        assertEquals(2, tracker.activeLeaseCount)

        // Closing window 1 keeps window 2 active
        assertEquals(AudioFocusTransition.NO_CHANGE, tracker.releaseInstance("win-1"))
        assertTrue(tracker.isActive)
        assertEquals(setOf("win-2"), tracker.activeWebVoiceInstances)

        // Ref-counted lease on top of window 2
        assertEquals(AudioFocusTransition.NO_CHANGE, tracker.acquireLease("voice"))
        assertEquals(AudioFocusTransition.NO_CHANGE, tracker.acquireLease("voice"))
        assertEquals(AudioFocusTransition.NO_CHANGE, tracker.setWebVoiceActive("win-2", false))
        assertTrue(tracker.isActive)
        assertEquals(AudioFocusTransition.NO_CHANGE, tracker.releaseLease("voice"))
        assertTrue(tracker.isActive)
        assertEquals(AudioFocusTransition.DEACTIVATE, tracker.releaseLease("voice"))
        assertFalse(tracker.isActive)

        // App Lock releaseAll deactivates everything cleanly
        assertEquals(AudioFocusTransition.ACTIVATE, tracker.setWebVoiceActive("win-1", true))
        assertEquals(AudioFocusTransition.DEACTIVATE, tracker.releaseAll())
        assertEquals(AudioFocusTransition.NO_CHANGE, tracker.releaseAll())
        assertFalse(tracker.isActive)
    }

    @Test
    fun filenameSanitizerAndDownloadValidatorPreventTraversalAndCrossOriginCookieLeaks() {
        assertEquals("passwd", FilenameSanitizer.sanitize("../../etc/passwd"))
        assertEquals("secret.txt", FilenameSanitizer.sanitize("""C:\Users\alice\secret.txt"""))
        assertEquals("download", FilenameSanitizer.sanitize(".."))
        assertEquals("download", FilenameSanitizer.sanitize("\u0000\r\n"))
        assertEquals("report.pdf", FilenameSanitizer.extractFromContentDisposition("""attachment; filename="report.pdf""""))
        assertEquals(
            "quarterly notes.pdf",
            FilenameSanitizer.extractFromContentDisposition("""attachment; filename*=UTF-8''quarterly%20notes.pdf"""),
        )
        val longName = "a".repeat(250) + ".jsonl"
        val sanitizedLong = FilenameSanitizer.sanitize(longName)
        assertTrue(sanitizedLong.length <= FilenameSanitizer.MAX_FILENAME_LENGTH)
        assertTrue(sanitizedLong.endsWith(".jsonl"))

        assertEquals(
            "export.json",
            FilenameSanitizer.inferFilename("https://hub.example.com/api/export.json?token=ignored", null, "application/json"),
        )

        val guard = OriginGuard.fromUrlString("https://hub.example.com")!!
        val allowed = DownloadRequestValidator.validate("https://hub.example.com/api/sessions/s1/artifacts/a.pdf", guard, isLocked = false)
        assertTrue(allowed is DownloadValidationResult.AllowedSameOrigin)

        val crossOrigin = DownloadRequestValidator.validate("https://attacker.example/steal.pdf", guard, isLocked = false)
        assertTrue(crossOrigin is DownloadValidationResult.CrossOriginBlocked)

        val locked = DownloadRequestValidator.validate("https://hub.example.com/api/sessions/s1/artifacts/a.pdf", guard, isLocked = true)
        assertEquals(DownloadValidationResult.LockedDenied, locked)

        val badScheme = DownloadRequestValidator.validate("javascript:alert(1)", guard, isLocked = false)
        assertEquals(DownloadValidationResult.InvalidUrl, badScheme)
    }

    @Test
    fun notificationPolicyEnforcesGenericTextOnlyAndSameOriginRoutes() {
        val origin = Origin.fromUrlString("https://hub.example.com")!!
        val secretBearingPayload = NativeNotificationPayload(
            title = "Approve rm -rf /secret/path",
            body = "Bearer pah_1234567890abcdef command output",
            url = "/#/h/dev01/s/sess-9",
            tag = "approval-sess-9",
            kind = NativeNotificationKind.APPROVAL,
        )

        val alert = NotificationPolicy.buildGenericAlert(secretBearingPayload, allowedOrigin = origin)
        assertNotNull(alert)
        alert!!
        assertEquals(NotificationChannelSpec.APPROVALS, alert.channel)
        assertEquals("#/h/dev01/s/sess-9", alert.hashRoute)
        assertFalse(alert.title.contains("rm -rf"))
        assertFalse(alert.body.contains("pah_"))
        assertFalse(alert.body.contains("/secret"))

        // Cross-origin notification URL rejected
        val badUrlPayload = secretBearingPayload.copy(url = "https://evil.example/#/s/1")
        assertNull(NotificationPolicy.buildGenericAlert(badUrlPayload, allowedOrigin = origin))

        // API 33+ runtime permission boundary
        assertFalse(NotificationPolicy.requiresRuntimeNotificationPermission(32))
        assertTrue(NotificationPolicy.requiresRuntimeNotificationPermission(33))
        assertTrue(NotificationPolicy.requiresRuntimeNotificationPermission(37))
    }
}
