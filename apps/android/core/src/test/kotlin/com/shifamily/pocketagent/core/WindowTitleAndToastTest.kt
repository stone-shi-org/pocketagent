package com.shifamily.pocketagent.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class WindowTitleAndToastTest {

    private val guard = OriginGuard.fromUrlString("https://hub.example.com")!!
    private val allowedFrame = BridgeFrameContext(
        sourceOrigin = "https://hub.example.com",
        isMainFrame = true,
        frameUrl = "https://hub.example.com/#/notes/v1",
    )

    @Test
    fun windowTitleStripsControlCharsCapsAt80CodePointsAndRejectsInvalidFields() {
        val decoded = BridgeMessageDecoder.decode(
            """{"type":"setWindowTitle","title":"  Notes\n·\tML Wiki\u0007  ","subtitle":"  homesrv\r\n  "}""",
            allowedFrame,
            guard,
        )
        assertEquals(
            BridgeDecodeResult.Success(
                BridgeMessage.SetWindowTitle(
                    WindowTitlePayload(title = "Notes · ML Wiki", subtitle = "homesrv"),
                ),
            ),
            decoded,
        )

        // Surrogate-safe 80 code point cap (emoji = 2 UTF-16 code units, 1 code point)
        val longEmojiTitle = "🚀".repeat(120)
        val capped = BridgeMessageDecoder.decode(
            """{"type":"setWindowTitle","title":"$longEmojiTitle"}""",
            allowedFrame,
            guard,
        )
        assertTrue(capped is BridgeDecodeResult.Success)
        val payload = ((capped as BridgeDecodeResult.Success).message as BridgeMessage.SetWindowTitle).payload
        assertEquals(80, payload.title.codePointCount(0, payload.title.length))

        // Blank subtitle normalizes to null; non-string subtitle and extra fields rejected
        val blankSub = BridgeMessageDecoder.decode(
            """{"type":"setWindowTitle","title":"PocketAgent","subtitle":"  \t\n "}""",
            allowedFrame,
            guard,
        )
        assertEquals(
            BridgeDecodeResult.Success(BridgeMessage.SetWindowTitle(WindowTitlePayload("PocketAgent", null))),
            blankSub,
        )
        assertEquals(
            BridgeDecodeResult.Failure(BridgeMessageError.InvalidField("subtitle")),
            BridgeMessageDecoder.decode(
                """{"type":"setWindowTitle","title":"PocketAgent","subtitle":42}""",
                allowedFrame,
                guard,
            ),
        )
        assertEquals(
            BridgeDecodeResult.Failure(BridgeMessageError.DisallowedField("secret")),
            BridgeMessageDecoder.decode(
                """{"type":"setWindowTitle","title":"PocketAgent","secret":"nope"}""",
                allowedFrame,
                guard,
            ),
        )
    }

    @Test
    fun windowTitleStateMachineStrictlyRedactsWhileLockedOrLoggedOut() {
        var machine = WindowTitleStateMachine()
        assertEquals(WindowTitlePayload.DEFAULT, machine.effective)
        assertEquals("PocketAgent", machine.effective.formatTaskLabel())

        val sensitive = WindowTitlePayload(title = "homesrv · secret-session", subtitle = "prod-cluster")
        machine = machine.apply(sensitive)
        assertEquals(sensitive, machine.effective)
        assertEquals("homesrv · secret-session — prod-cluster", machine.effective.formatTaskLabel())

        // Locking immediately redacts to "PocketAgent" with no subtitle
        machine = machine.withLocked(true)
        assertEquals(WindowTitlePayload.DEFAULT, machine.effective)
        assertEquals("PocketAgent", machine.effective.formatTaskLabel())
        assertEquals(WindowTitlePayload.DEFAULT, AppLockPolicy.effectiveWindowTitle(sensitive, isLocked = true))

        // Unlocking restores the authenticated window title
        machine = machine.withLocked(false)
        assertEquals(sensitive, machine.effective)

        // Logout permanently clears the title and ignores subsequent titles until re-authenticated
        machine = machine.withAuthenticated(false)
        assertEquals(WindowTitlePayload.DEFAULT, machine.effective)
        machine = machine.apply(WindowTitlePayload(title = "Leaked Title"))
        assertEquals(WindowTitlePayload.DEFAULT, machine.effective)

        // Re-authenticating starts clean at "PocketAgent" until web reports a new title
        machine = machine.withAuthenticated(true)
        assertEquals(WindowTitlePayload.DEFAULT, machine.effective)
        machine = machine.apply(WindowTitlePayload(title = "Notes · Daily"))
        assertEquals("Notes · Daily", machine.effective.title)

        // Server switch resets back to "PocketAgent"
        machine = machine.resetForServerSwitch()
        assertEquals(WindowTitlePayload.DEFAULT, machine.effective)
    }

    @Test
    fun toastValidatorEnforces120CodePointsClosedKindsAndControlCharRejection() {
        val valid = BridgeMessageDecoder.decode(
            """{"type":"showToast","kind":"clipboard","message":"Copied from terminal"}""",
            allowedFrame,
            guard,
        )
        assertEquals(
            BridgeDecodeResult.Success(
                BridgeMessage.ShowToast(NativeToastPayload(NativeToastKind.CLIPBOARD, "Copied from terminal")),
            ),
            valid,
        )

        // Exactly 120 emoji code points succeeds
        val maxEmoji = "📋".repeat(120)
        assertTrue(
            BridgeMessageDecoder.decode(
                """{"type":"showToast","kind":"info","message":"$maxEmoji"}""",
                allowedFrame,
                guard,
            ) is BridgeDecodeResult.Success,
        )

        // 121 code points rejected
        val overCap = "a".repeat(121)
        assertEquals(
            BridgeDecodeResult.Failure(BridgeMessageError.InvalidField("message")),
            BridgeMessageDecoder.decode(
                """{"type":"showToast","kind":"info","message":"$overCap"}""",
                allowedFrame,
                guard,
            ),
        )

        // Raw newline/control chars rejected
        assertEquals(
            BridgeDecodeResult.Failure(BridgeMessageError.InvalidField("message")),
            BridgeMessageDecoder.decode(
                """{"type":"showToast","kind":"clipboard","message":"Copied\nsecret"}""",
                allowedFrame,
                guard,
            ),
        )

        // Unknown kind and extra field (e.g. clipboardText) rejected
        assertEquals(
            BridgeDecodeResult.Failure(BridgeMessageError.InvalidField("kind")),
            BridgeMessageDecoder.decode(
                """{"type":"showToast","kind":"error","message":"Oops"}""",
                allowedFrame,
                guard,
            ),
        )
        assertEquals(
            BridgeDecodeResult.Failure(BridgeMessageError.DisallowedField("clipboardText")),
            BridgeMessageDecoder.decode(
                """{"type":"showToast","kind":"clipboard","message":"Copied from terminal","clipboardText":"sk-secret"}""",
                allowedFrame,
                guard,
            ),
        )

        // App Lock policy: showToast denied while locked; setKeepAwake(true) deferred while locked; setKeepAwake(false) allowed
        assertEquals(
            AppLockAction.DENY,
            AppLockPolicy.evaluate(
                BridgeMessage.ShowToast(NativeToastPayload(NativeToastKind.CLIPBOARD, "Copied from terminal")),
                isLocked = true,
            ),
        )
        assertEquals(
            AppLockAction.DEFER_UNTIL_UNLOCKED,
            AppLockPolicy.evaluate(BridgeMessage.SetKeepAwake(true), isLocked = true),
        )
        assertEquals(
            AppLockAction.ALLOW,
            AppLockPolicy.evaluate(BridgeMessage.SetKeepAwake(false), isLocked = true),
        )
        assertEquals(
            AppLockAction.ALLOW,
            AppLockPolicy.evaluate(BridgeMessage.SetWindowTitle(WindowTitlePayload("Notes")), isLocked = true),
        )
    }
}
