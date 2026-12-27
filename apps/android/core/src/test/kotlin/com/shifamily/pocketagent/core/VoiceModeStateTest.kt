package com.shifamily.pocketagent.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class VoiceModeStateTest {
    private val guard = OriginGuard.fromUrlString("https://hub.example.com")!!
    private val mainFrame = BridgeFrameContext(
        sourceOrigin = "https://hub.example.com",
        isMainFrame = true,
        frameUrl = "https://hub.example.com/#/agents",
    )

    @Test
    fun phase5ACapabilitiesEnableVoiceModeAndSpokenCues() {
        val caps = BridgeCapabilities.forAndroidPhase5A(supportsMultiWindow = true)
        assertTrue(caps.voiceMode)
        assertTrue(caps.spokenCues)
        assertTrue(caps.nativeChrome)
        assertTrue(caps.audioSession)
        assertTrue(caps.haptics)
        assertTrue(caps.commandPalette)
        assertTrue(caps.offlineNotes)
        assertTrue(caps.quickLook)
        assertTrue(caps.documentScanner)
        assertTrue(caps.spotlight)
    }

    @Test
    fun decodesValidOpenVoiceModeAndRejectsDisallowedFieldsOrSecrets() {
        val ok = BridgeMessageDecoder.decode(
            rawMessage = """{"type":"openVoiceMode","mode":"gemini-live","hostLabel":"dev01"}""",
            frameContext = mainFrame,
            originGuard = guard,
        )
        assertTrue(ok is BridgeDecodeResult.Success)
        val msg = (ok as BridgeDecodeResult.Success).message as BridgeMessage.OpenVoiceMode
        assertEquals(NativeVoiceMode.GEMINI_LIVE, msg.request.mode)
        assertEquals("dev01", msg.request.hostLabel)

        // Empty payload defaults cleanly
        val minimal = BridgeMessageDecoder.decode(
            rawMessage = """{"type":"openVoiceMode"}""",
            frameContext = mainFrame,
            originGuard = guard,
        )
        assertTrue(minimal is BridgeDecodeResult.Success)
        val minimalMsg = (minimal as BridgeDecodeResult.Success).message as BridgeMessage.OpenVoiceMode
        assertNull(minimalMsg.request.mode)
        assertNull(minimalMsg.request.hostLabel)

        // Disallowed extra fields must fail closed
        for (badKey in listOf("command", "prompt", "body", "transcript", "secret")) {
            val bad = BridgeMessageDecoder.decode(
                rawMessage = """{"type":"openVoiceMode","$badKey":"rm -rf /"}""",
                frameContext = mainFrame,
                originGuard = guard,
            )
            assertTrue("Expected failure for key $badKey", bad is BridgeDecodeResult.Failure)
            assertEquals(
                BridgeMessageError.DisallowedField(badKey),
                (bad as BridgeDecodeResult.Failure).error,
            )
        }

        // Secret / command host labels rejected
        val secretHost = BridgeMessageDecoder.decode(
            rawMessage = """{"type":"openVoiceMode","hostLabel":"Bearer sk-123456789012345678901234"}""",
            frameContext = mainFrame,
            originGuard = guard,
        )
        assertTrue(secretHost is BridgeDecodeResult.Failure)
        assertEquals(BridgeMessageError.InvalidField("hostLabel"), (secretHost as BridgeDecodeResult.Failure).error)

        val badMode = BridgeMessageDecoder.decode(
            rawMessage = """{"type":"openVoiceMode","mode":"invalid-mode"}""",
            frameContext = mainFrame,
            originGuard = guard,
        )
        assertTrue(badMode is BridgeDecodeResult.Failure)
        assertEquals(BridgeMessageError.InvalidField("mode"), (badMode as BridgeDecodeResult.Failure).error)
    }

    @Test
    fun openVoiceModeBridgeAndPresentationDeniedWhileLocked() {
        val openMsg = BridgeMessage.OpenVoiceMode(VoiceModeOpenRequest(mode = NativeVoiceMode.GEMINI_LIVE))
        assertEquals(AppLockAction.DENY, AppLockPolicy.evaluate(openMsg, isLocked = true))
        assertEquals(AppLockAction.ALLOW, AppLockPolicy.evaluate(openMsg, isLocked = false))
        assertFalse(AppLockPolicy.allowsVoiceModePresentation(isLocked = true))
        assertTrue(AppLockPolicy.allowsVoiceModePresentation(isLocked = false))

        val (lockedState, openedWhileLocked) = VoiceModeState().open(
            mode = NativeVoiceMode.LIVE_LISTEN,
            hostLabel = "homesrv",
            isLocked = true,
        )
        assertFalse(openedWhileLocked)
        assertFalse(lockedState.isPresented)
        assertFalse(lockedState.shouldHoldKeepAwakeLease)
        assertTrue(lockedState.captions.isEmpty())
    }

    @Test
    fun captionsRemainStrictlyInMemoryAndClearOnDismissLockLogoutSwitchDeleteAndSessionEnd() {
        val (opened, ok) = VoiceModeState().open(
            mode = NativeVoiceMode.GEMINI_LIVE,
            hostLabel = "homesrv",
            isLocked = false,
        )
        assertTrue(ok)
        assertTrue(opened.isPresented)
        assertTrue(opened.shouldHoldKeepAwakeLease)

        val activePayload = VoiceStateSyncPayload(
            active = true,
            mode = NativeVoiceMode.GEMINI_LIVE,
            muted = false,
            level = 0.4,
            playbackLevel = 0.1,
            phase = NativeVoicePhase.LISTENING,
            caption = VoiceCaptionUpdate(
                role = NativeVoiceCaptionRole.USER,
                text = "Run the build tests",
                isFinal = false,
                turnId = "turn-1",
            ),
            turnEvent = NativeVoiceTurnEvent.SPEECH_START,
        )
        val (withCaption, haptic1) = opened.applyVoiceState(activePayload, isLocked = false)
        assertEquals(VoiceModeHapticEvent.SPEECH_START, haptic1)
        assertEquals(NativeHapticStyle.LIGHT, haptic1?.hapticStyle)
        assertEquals(1, withCaption.captions.size)
        assertEquals("Run the build tests", withCaption.captions.first().text)

        // 1. Dismiss wipes captions & releases KeepAwake lease immediately
        val dismissed = withCaption.dismiss()
        assertFalse(dismissed.isPresented)
        assertFalse(dismissed.shouldHoldKeepAwakeLease)
        assertTrue(dismissed.captions.isEmpty())
        assertNull(dismissed.activeTurnId)

        // 2. App Lock dismisses, wipes captions, resets approval badge, releases KeepAwake
        val (withApproval, warnHaptic) = withCaption.notePendingApprovalArrived(isLocked = false)
        assertEquals(VoiceModeHapticEvent.PENDING_APPROVAL, warnHaptic)
        assertEquals(NativeHapticStyle.WARNING, warnHaptic?.hapticStyle)
        assertEquals(1, withApproval.pendingApprovalsCount)
        val locked = withApproval.withLocked(true)
        assertFalse(locked.isPresented)
        assertFalse(locked.shouldHoldKeepAwakeLease)
        assertTrue(locked.captions.isEmpty())
        assertEquals(0, locked.pendingApprovalsCount)

        // 3. Logout wipes everything
        val loggedOut = withCaption.onLogout()
        assertFalse(loggedOut.isPresented)
        assertTrue(loggedOut.captions.isEmpty())
        assertNull(loggedOut.hostLabel)
        assertFalse(loggedOut.voice.active)

        // 4. Server switch & delete wipe everything
        val switched = withCaption.onServerSwitched()
        assertFalse(switched.isPresented)
        assertTrue(switched.captions.isEmpty())
        val deleted = withCaption.onServerDeleted()
        assertFalse(deleted.isPresented)
        assertTrue(deleted.captions.isEmpty())

        // 5. Session end (`active = false`) wipes captions even while overlay remains visible
        val (ended, endedHaptic) = withCaption.applyVoiceState(
            VoiceStateSyncPayload.INACTIVE,
            isLocked = false,
        )
        assertNull(endedHaptic)
        assertTrue(ended.isPresented)
        assertTrue(ended.captions.isEmpty())
        assertNull(ended.activeTurnId)

        // 6. Never accumulates captions while closed (`isPresented == false`)
        val (closedSync, closedHaptic) = VoiceModeState().applyVoiceState(activePayload, isLocked = false)
        assertNull(closedHaptic)
        assertFalse(closedSync.isPresented)
        assertTrue(closedSync.captions.isEmpty())
    }

    @Test
    fun captionStreamingReplacementBoundsAndTurnReset() {
        var state = VoiceModeState().open(mode = NativeVoiceMode.GEMINI_LIVE, isLocked = false).first

        // Partial updates replace in-flight line for same role + turn
        state = state.applyVoiceState(
            VoiceStateSyncPayload(
                active = true,
                mode = NativeVoiceMode.GEMINI_LIVE,
                muted = false,
                level = 0.3,
                caption = VoiceCaptionUpdate(NativeVoiceCaptionRole.USER, "Hello", isFinal = false, turnId = "t1"),
            ),
            isLocked = false,
        ).first
        state = state.applyVoiceState(
            VoiceStateSyncPayload(
                active = true,
                mode = NativeVoiceMode.GEMINI_LIVE,
                muted = false,
                level = 0.3,
                caption = VoiceCaptionUpdate(NativeVoiceCaptionRole.USER, "Hello world", isFinal = true, turnId = "t1"),
            ),
            isLocked = false,
        ).first
        assertEquals(1, state.captions.size)
        assertEquals("Hello world", state.captions.first().text)
        assertTrue(state.captions.first().isFinal)

        // Turn complete triggers SUCCESS haptic
        val (afterComplete, completeHaptic) = state.applyVoiceState(
            VoiceStateSyncPayload(
                active = true,
                mode = NativeVoiceMode.GEMINI_LIVE,
                muted = false,
                level = 0.0,
                playbackLevel = 0.5,
                phase = NativeVoicePhase.SPEAKING,
                caption = VoiceCaptionUpdate(NativeVoiceCaptionRole.ASSISTANT, "All green.", isFinal = true, turnId = "t1"),
                turnEvent = NativeVoiceTurnEvent.TURN_COMPLETE,
            ),
            isLocked = false,
        )
        assertEquals(VoiceModeHapticEvent.TURN_COMPLETE, completeHaptic)
        assertEquals(NativeHapticStyle.SUCCESS, completeHaptic?.hapticStyle)
        assertEquals(2, afterComplete.captions.size)

        // New turn ID clears prior turn lines
        val (nextTurn, _) = afterComplete.applyVoiceState(
            VoiceStateSyncPayload(
                active = true,
                mode = NativeVoiceMode.GEMINI_LIVE,
                muted = false,
                level = 0.2,
                caption = VoiceCaptionUpdate(NativeVoiceCaptionRole.USER, "Next question", isFinal = true, turnId = "t2"),
            ),
            isLocked = false,
        )
        assertEquals(1, nextTurn.captions.size)
        assertEquals("t2", nextTurn.activeTurnId)
        assertEquals("Next question", nextTurn.captions.first().text)

        // Hard cap: max 6 lines and max 1,200 total code points
        var bounded = nextTurn
        for (idx in 0 until 12) {
            val role = if (idx % 2 == 0) NativeVoiceCaptionRole.USER else NativeVoiceCaptionRole.ASSISTANT
            bounded = bounded.applyVoiceState(
                VoiceStateSyncPayload(
                    active = true,
                    mode = NativeVoiceMode.GEMINI_LIVE,
                    muted = false,
                    level = 0.2,
                    caption = VoiceCaptionUpdate(role, "Line $idx " + "a".repeat(250), isFinal = true, turnId = "t2"),
                ),
                isLocked = false,
            ).first
        }
        assertTrue(bounded.captions.size <= VoiceModeLimits.MAX_CAPTION_LINES)
        val totalCps = bounded.captions.sumOf { it.text.codePointCount(0, it.text.length) }
        assertTrue("Expected <= 1200 code points, got $totalCps", totalCps <= VoiceModeLimits.MAX_TOTAL_CAPTION_CODE_POINTS)

        // CLEAR_CAPTIONS event wipes captions cleanly
        val (cleared, _) = bounded.applyVoiceState(
            VoiceStateSyncPayload(
                active = true,
                mode = NativeVoiceMode.GEMINI_LIVE,
                muted = false,
                level = 0.0,
                turnEvent = NativeVoiceTurnEvent.CLEAR_CAPTIONS,
            ),
            isLocked = false,
        )
        assertTrue(cleared.captions.isEmpty())
    }

    @Test
    fun primaryTapMuteAndEndActionsRespectPhaseModeAndLock() {
        var state = VoiceModeState().open(mode = NativeVoiceMode.GEMINI_LIVE, isLocked = false).first

        // Idle -> VOICE_START
        val startAction = state.actionForPrimaryTap(isLocked = false)
        assertEquals(NativeChromeActionKind.VOICE_START, startAction?.action)
        assertEquals(NativeChromeActionSource.VOICE_MODE, startAction?.source)
        assertNull(state.actionForToggleMute(isLocked = false))

        // Listening -> VOICE_PTT_TOGGLE + Mute allowed
        state = state.applyVoiceState(
            VoiceStateSyncPayload(
                active = true,
                mode = NativeVoiceMode.GEMINI_LIVE,
                muted = false,
                level = 0.5,
                phase = NativeVoicePhase.LISTENING,
            ),
            isLocked = false,
        ).first
        assertEquals(NativeChromeActionKind.VOICE_PTT_TOGGLE, state.actionForPrimaryTap(isLocked = false)?.action)
        assertEquals(NativeChromeActionKind.VOICE_TOGGLE_MUTE, state.actionForToggleMute(isLocked = false)?.action)

        // Speaking -> VOICE_INTERRUPT
        state = state.applyVoiceState(
            VoiceStateSyncPayload(
                active = true,
                mode = NativeVoiceMode.GEMINI_LIVE,
                muted = false,
                level = 0.0,
                playbackLevel = 0.7,
                phase = NativeVoicePhase.SPEAKING,
            ),
            isLocked = false,
        ).first
        assertTrue(state.isInterruptActionPrimary)
        assertEquals(NativeChromeActionKind.VOICE_INTERRUPT, state.actionForPrimaryTap(isLocked = false)?.action)

        // Locked -> all interactive actions refused
        assertNull(state.actionForPrimaryTap(isLocked = true))
        assertNull(state.actionForToggleMute(isLocked = true))
        val (_, lockedEndAction) = state.actionForEndSession(isLocked = true)
        assertNull(lockedEndAction)

        // End session dismisses, wipes captions, and returns VOICE_STOP
        val (endedState, endAction) = state.actionForEndSession(isLocked = false)
        assertFalse(endedState.isPresented)
        assertTrue(endedState.captions.isEmpty())
        assertEquals(NativeChromeActionKind.VOICE_STOP, endAction?.action)
        assertEquals(NativeChromeActionSource.VOICE_MODE, endAction?.source)

        // PTT mode does not support Mute
        val pttState = VoiceModeState()
            .open(mode = NativeVoiceMode.PTT, isLocked = false).first
            .applyVoiceState(
                VoiceStateSyncPayload(active = true, mode = NativeVoiceMode.PTT, muted = false, level = 0.2),
                isLocked = false,
            ).first
        assertNull(pttState.actionForToggleMute(isLocked = false))
    }

    @Test
    fun voiceModeDeepLinkPreservesRouteAndWidgetUriMatches() {
        assertEquals("pocketagent://voice-mode", WidgetDeepLinks.voiceModeUri())
        assertEquals("pocketagent://voice-mode?host=dev01", WidgetDeepLinks.voiceModeUri(hostId = "dev01"))

        val parsed = PocketAgentDeepLink.parse("pocketagent://voice-mode")
        assertEquals(PocketAgentDeepLink.RunQuickAction(QuickAction.VOICE_MODE, null), parsed)
        assertNotNull(parsed)

        // Deferred while locked
        assertEquals(AppLockAction.DEFER_UNTIL_UNLOCKED, AppLockPolicy.evaluate(parsed!!, isLocked = true))

        val resolved = DeepLinkRouter.resolve(
            action = QuickAction.VOICE_MODE,
            context = DeepLinkContext(serverKind = ServerKind.HUB),
            hostId = "dev01",
        )
        assertEquals("", resolved.hashRoute)
        assertEquals(DeepLinkAction.VOICE_MODE, resolved.action)
    }
}
