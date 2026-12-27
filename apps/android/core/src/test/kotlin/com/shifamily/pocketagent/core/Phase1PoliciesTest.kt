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

    @Test
    fun validatesSameOriginBlobAndDataDownloadsWithOriginAndAppLockGating() {
        val guard = OriginGuard.fromUrlString("https://hub.example.com")!!
        val allowedPage = "https://hub.example.com/#/s/sess-1"
        val evilPage = "https://evil.example/phish"
        val sameOriginBlob = "blob:https://hub.example.com/550e8400-e29b-41d4-a716-446655440000"
        val crossOriginBlob = "blob:https://evil.example/550e8400-e29b-41d4-a716-446655440000"
        val opaqueBlob = "blob:null/550e8400-e29b-41d4-a716-446655440000"
        val jsonDataUrl = "data:application/json;base64,eyJvayI6dHJ1ZX0="

        // Same-origin blob on allowed page -> AllowedSameOriginBlob
        val allowedBlob = DownloadRequestValidator.validate(sameOriginBlob, guard, isLocked = false, pageUrl = allowedPage)
        assertTrue(allowedBlob is DownloadValidationResult.AllowedSameOriginBlob)
        assertEquals(sameOriginBlob, (allowedBlob as DownloadValidationResult.AllowedSameOriginBlob).blobUrl)

        // Same-origin blob on off-origin page or unknown pageUrl -> OffOriginPageDenied
        assertEquals(
            DownloadValidationResult.OffOriginPageDenied,
            DownloadRequestValidator.validate(sameOriginBlob, guard, isLocked = false, pageUrl = evilPage),
        )
        assertEquals(
            DownloadValidationResult.OffOriginPageDenied,
            DownloadRequestValidator.validate(sameOriginBlob, guard, isLocked = false, pageUrl = null),
        )

        // Cross-origin blob or opaque blob:null -> denied (never routed to Custom Tabs)
        assertEquals(
            DownloadValidationResult.OffOriginPageDenied,
            DownloadRequestValidator.validate(crossOriginBlob, guard, isLocked = false, pageUrl = allowedPage),
        )
        assertEquals(
            DownloadValidationResult.InvalidUrl,
            DownloadRequestValidator.validate(opaqueBlob, guard, isLocked = false, pageUrl = allowedPage),
        )

        // App Lock active -> LockedDenied for both blob: and data:
        assertEquals(
            DownloadValidationResult.LockedDenied,
            DownloadRequestValidator.validate(sameOriginBlob, guard, isLocked = true, pageUrl = allowedPage),
        )
        assertEquals(
            DownloadValidationResult.LockedDenied,
            DownloadRequestValidator.validate(jsonDataUrl, guard, isLocked = true, pageUrl = allowedPage),
        )

        // data: URL on allowed page -> AllowedDataUrl; on off-origin/null page -> OffOriginPageDenied; malformed -> InvalidUrl
        val allowedData = DownloadRequestValidator.validate(jsonDataUrl, guard, isLocked = false, pageUrl = allowedPage)
        assertEquals(DownloadValidationResult.AllowedDataUrl(jsonDataUrl), allowedData)
        assertEquals(
            DownloadValidationResult.OffOriginPageDenied,
            DownloadRequestValidator.validate(jsonDataUrl, guard, isLocked = false, pageUrl = evilPage),
        )
        assertEquals(
            DownloadValidationResult.OffOriginPageDenied,
            DownloadRequestValidator.validate(jsonDataUrl, guard, isLocked = false, pageUrl = null),
        )
        assertEquals(
            DownloadValidationResult.InvalidUrl,
            DownloadRequestValidator.validate("data:text/plain;no-comma", guard, isLocked = false, pageUrl = allowedPage),
        )
    }

    @Test
    fun decodesBoundedDataUrlsAndRejectsOversizedOrMalformedPayloads() {
        // Base64 JSON export
        val jsonRes = DataUrlDecoder.decode("data:application/json;charset=utf-8;base64,eyJhIjoxfQ==")
        assertTrue(jsonRes is DataUrlDecodeResult.Success)
        val jsonSuccess = jsonRes as DataUrlDecodeResult.Success
        assertEquals("application/json", jsonSuccess.mimeType)
        assertEquals("""{"a":1}""", jsonSuccess.bytes.toString(Charsets.UTF_8))

        // Percent-encoded Markdown export (preserving literal '+')
        val mdRes = DataUrlDecoder.decode("data:text/markdown;charset=utf-8,%23%20Title%0Aa+b%20%E2%9C%93")
        assertTrue(mdRes is DataUrlDecodeResult.Success)
        val mdSuccess = mdRes as DataUrlDecodeResult.Success
        assertEquals("text/markdown", mdSuccess.mimeType)
        assertEquals("# Title\na+b ✓", mdSuccess.bytes.toString(Charsets.UTF_8))

        // Default MIME type per RFC 2397 is text/plain
        val plainRes = DataUrlDecoder.decode("data:,hello")
        assertTrue(plainRes is DataUrlDecodeResult.Success)
        assertEquals("text/plain", (plainRes as DataUrlDecodeResult.Success).mimeType)
        assertEquals("hello", plainRes.bytes.toString(Charsets.UTF_8))

        // Empty base64 payload succeeds cleanly
        val emptyRes = DataUrlDecoder.decode("data:image/png;base64,")
        assertTrue(emptyRes is DataUrlDecodeResult.Success)
        assertEquals(0, (emptyRes as DataUrlDecodeResult.Success).bytes.size)

        // Size cap enforced for BOTH base64 and percent-encoded payloads
        val tooBigB64 = DataUrlDecoder.decode("data:application/octet-stream;base64,QUFBQUFBQUFBQQ==", maxBytes = 5)
        assertEquals(DataUrlDecodeResult.TooLarge(5), tooBigB64)
        val tooBigPct = DataUrlDecoder.decode("data:text/plain,1234567890", maxBytes = 5)
        assertEquals(DataUrlDecodeResult.TooLarge(5), tooBigPct)

        // Malformed inputs rejected cleanly
        assertEquals(DataUrlDecodeResult.Malformed, DataUrlDecoder.decode("data:text/plain;base64,!!!not-base64!!!"))
        assertEquals(DataUrlDecodeResult.Malformed, DataUrlDecoder.decode("data:text/plain,%ZZ"))
        assertEquals(DataUrlDecodeResult.Malformed, DataUrlDecoder.decode("https://hub.example.com/not-data"))
    }

    @Test
    fun blobTransferAssemblerEnforcesNonceSizeCapOrderAndFilenameSanitization() {
        val assembler = BlobTransferAssembler(
            expectedRequestId = "req-1",
            maxBytes = 16,
            fallbackMimeType = "application/octet-stream",
        )

        // Unsolicited / wrong requestId is silently ignored
        assertEquals(
            BlobTransferStep.Ignored,
            assembler.acceptMessage("""{"requestId":"other","type":"start","totalBytes":5}"""),
        )

        // Valid start with unsafe filename path traversal -> sanitized
        val started = assembler.acceptMessage(
            """{"requestId":"req-1","type":"start","totalBytes":11,"mimeType":"application/json; charset=utf-8","filename":"../../transcript.json"}""",
        )
        assertEquals(
            BlobTransferStep.Started(filename = "transcript.json", mimeType = "application/json", totalBytes = 11),
            started,
        )

        // Two sequential base64 chunks ("hello " + "world")
        assertEquals(
            BlobTransferStep.Continue,
            assembler.acceptMessage("""{"requestId":"req-1","type":"chunk","index":0,"dataBase64":"aGVsbG8g"}"""),
        )
        assertEquals(
            BlobTransferStep.Continue,
            assembler.acceptMessage("""{"requestId":"req-1","type":"chunk","index":1,"dataBase64":"d29ybGQ="}"""),
        )

        val completed = assembler.acceptMessage("""{"requestId":"req-1","type":"end"}""")
        assertTrue(completed is BlobTransferStep.Completed)
        val done = completed as BlobTransferStep.Completed
        assertEquals("hello world", done.bytes.toString(Charsets.UTF_8))
        assertEquals("transcript.json", done.filename)
        assertEquals("application/json", done.mimeType)

        // Declared size above cap -> immediate TOO_LARGE
        val oversized = BlobTransferAssembler(expectedRequestId = "req-big", maxBytes = 8)
        assertEquals(
            BlobTransferStep.Failed(InPageDownloadFailureReason.TOO_LARGE),
            oversized.acceptMessage("""{"requestId":"req-big","type":"start","totalBytes":100}"""),
        )

        // Actual decoded bytes exceeding cap even if start lied -> TOO_LARGE
        val lyingStart = BlobTransferAssembler(expectedRequestId = "req-lie", maxBytes = 4)
        assertTrue(lyingStart.acceptMessage("""{"requestId":"req-lie","type":"start","totalBytes":4}""") is BlobTransferStep.Started)
        assertEquals(
            BlobTransferStep.Failed(InPageDownloadFailureReason.TOO_LARGE),
            lyingStart.acceptMessage("""{"requestId":"req-lie","type":"chunk","index":0,"dataBase64":"MTIzNDU2Nzg="}"""),
        )

        // Truncated end (declared 10 bytes, only 5 received) -> MALFORMED
        val truncated = BlobTransferAssembler(expectedRequestId = "req-trunc", maxBytes = 32)
        assertTrue(truncated.acceptMessage("""{"requestId":"req-trunc","type":"start","totalBytes":10}""") is BlobTransferStep.Started)
        assertEquals(
            BlobTransferStep.Continue,
            truncated.acceptMessage("""{"requestId":"req-trunc","type":"chunk","index":0,"dataBase64":"aGVsbG8="}"""),
        )
        assertEquals(
            BlobTransferStep.Failed(InPageDownloadFailureReason.MALFORMED),
            truncated.acceptMessage("""{"requestId":"req-trunc","type":"end"}"""),
        )

        // Out-of-order chunk index -> MALFORMED
        val outOfOrder = BlobTransferAssembler(expectedRequestId = "req-ooo", maxBytes = 32)
        assertTrue(outOfOrder.acceptMessage("""{"requestId":"req-ooo","type":"start","totalBytes":5}""") is BlobTransferStep.Started)
        assertEquals(
            BlobTransferStep.Failed(InPageDownloadFailureReason.MALFORMED),
            outOfOrder.acceptMessage("""{"requestId":"req-ooo","type":"chunk","index":1,"dataBase64":"aGVsbG8="}"""),
        )

        // Error envelope from page maps cleanly
        val errAsm = BlobTransferAssembler(expectedRequestId = "req-err", maxBytes = 32)
        assertEquals(
            BlobTransferStep.Failed(InPageDownloadFailureReason.TOO_LARGE),
            errAsm.acceptMessage("""{"requestId":"req-err","type":"error","reason":"too_large"}"""),
        )

        // Fallback filename inference for in-page downloads
        assertEquals(
            "download.md",
            FilenameSanitizer.inferFilenameForInPageDownload(suggestedFilename = null, mimeType = "text/markdown"),
        )
        assertEquals(
            "ink-page.pdf",
            FilenameSanitizer.inferFilenameForInPageDownload(suggestedFilename = "../ink-page.pdf", mimeType = "application/pdf"),
        )

        // Failure messages never contain sensitive info and are non-blank
        for (reason in InPageDownloadFailureReason.entries) {
            assertTrue(DownloadFailureMessages.messageFor(reason).isNotBlank())
        }
    }

    @Test
    fun notificationTapTargetResolverHandlesNonActiveServerSwitchAndFailsClosedOnMismatch() {
        val serverA = ServerProfile.create(id = "srv-a", name = "Alpha", urlString = "https://alpha.example.com")
        val serverB = ServerProfile.create(id = "srv-b", name = "Beta", urlString = "https://beta.example.com")
        val profiles = listOf(serverA, serverB)

        // Tapping notification for non-active server B (matched by origin) switches and navigates
        val crossServerByOrigin = NotificationTapTargetResolver.resolve(
            tap = DeferredUnlockEvent.NotificationTap(
                hashRoute = "#/s/sess-42",
                expectedOriginSerialized = "https://beta.example.com",
                notificationTag = "approval-42",
                kind = NativeNotificationKind.APPROVAL,
            ),
            profiles = profiles,
            currentActiveProfileId = serverA.id,
        )
        assertEquals(
            NotificationTapResolution.Navigate(
                targetProfile = serverB,
                hashRoute = "#/s/sess-42",
                action = DeepLinkAction.APPROVAL_OPEN,
                prefersAdjacentWindow = false,
                notificationTag = "approval-42",
                requiresServerSwitch = true,
            ),
            crossServerByOrigin,
        )

        // Tapping notification for non-active server B matched by serverId alone
        val crossServerById = NotificationTapTargetResolver.resolve(
            tap = DeferredUnlockEvent.NotificationTap(
                hashRoute = "#/breakout/notes/v1",
                expectedOriginSerialized = null,
                serverId = serverB.id,
                kind = NativeNotificationKind.TURN_COMPLETE,
            ),
            profiles = profiles,
            currentActiveProfileId = serverA.id,
        )
        assertEquals(
            NotificationTapResolution.Navigate(
                targetProfile = serverB,
                hashRoute = "#/breakout/notes/v1",
                action = null,
                prefersAdjacentWindow = true,
                notificationTag = null,
                requiresServerSwitch = true,
            ),
            crossServerById,
        )

        // Active server tap does not require server switch
        val sameServer = NotificationTapTargetResolver.resolve(
            tap = DeferredUnlockEvent.NotificationTap(
                hashRoute = "#/agents",
                expectedOriginSerialized = "https://alpha.example.com",
                kind = NativeNotificationKind.INFO,
            ),
            profiles = profiles,
            currentActiveProfileId = serverA.id,
        )
        assertTrue(sameServer is NotificationTapResolution.Navigate)
        assertFalse((sameServer as NotificationTapResolution.Navigate).requiresServerSwitch)
        assertEquals(serverA, sameServer.targetProfile)

        // Deleted / unknown origin fails closed without navigating active server
        assertEquals(
            NotificationTapResolution.NoMatchingServer,
            NotificationTapTargetResolver.resolve(
                tap = DeferredUnlockEvent.NotificationTap(
                    hashRoute = "#/s/sess-99",
                    expectedOriginSerialized = "https://deleted.example.com",
                ),
                profiles = profiles,
                currentActiveProfileId = serverA.id,
            ),
        )

        // Disagreement between serverId and expectedOriginSerialized fails closed
        assertEquals(
            NotificationTapResolution.NoMatchingServer,
            NotificationTapTargetResolver.resolve(
                tap = DeferredUnlockEvent.NotificationTap(
                    hashRoute = "#/s/sess-99",
                    expectedOriginSerialized = "https://beta.example.com",
                    serverId = serverA.id,
                ),
                profiles = profiles,
                currentActiveProfileId = serverA.id,
            ),
        )

        // Unsafe hash route rejected cleanly
        assertEquals(
            NotificationTapResolution.InvalidRoute,
            NotificationTapTargetResolver.resolve(
                tap = DeferredUnlockEvent.NotificationTap(
                    hashRoute = "javascript:alert(1)",
                    expectedOriginSerialized = "https://beta.example.com",
                ),
                profiles = profiles,
                currentActiveProfileId = serverA.id,
            ),
        )

        // Inbox route for non-active server resolves OPEN_INBOX + requiresServerSwitch = true
        val inboxOtherServer = NotificationTapTargetResolver.resolve(
            tap = DeferredUnlockEvent.NotificationTap(
                hashRoute = "#/inbox",
                expectedOriginSerialized = "https://beta.example.com",
            ),
            profiles = profiles,
            currentActiveProfileId = serverA.id,
        )
        assertTrue(inboxOtherServer is NotificationTapResolution.Navigate)
        val inboxNav = inboxOtherServer as NotificationTapResolution.Navigate
        assertEquals(DeepLinkAction.OPEN_INBOX, inboxNav.action)
        assertTrue(inboxNav.requiresServerSwitch)
        assertEquals(serverB, inboxNav.targetProfile)
    }
}
