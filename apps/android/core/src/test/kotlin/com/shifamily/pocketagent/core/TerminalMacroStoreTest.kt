package com.shifamily.pocketagent.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class TerminalMacroStoreTest {

    @Test
    fun `loads defaults, persists CRUD and reorder, and emits nativeKeyPayload with sendEnter`() {
        var now = 1000L
        val persistence = InMemoryTerminalMacroPersistence()
        val store = TerminalMacroStore(persistence = persistence, clockMs = { now })

        assertEquals(5, store.macros.size)
        assertEquals("git status\r", store.macros[0].effectiveSequence)
        assertEquals("macro", store.macros[0].nativeKeyPayload.source)
        assertEquals("\u0003", store.macros[4].effectiveSequence)

        now = 2000L
        val added = store.add(label = "  pytest  ", sequence = "pytest -q", sendEnter = true, id = "custom.pytest")
        assertEquals("pytest", added.label)
        assertEquals("pytest -q\r", added.effectiveSequence)
        assertEquals(6, store.macros.size)

        now = 3000L
        val updated = store.update(id = "custom.pytest", label = "pytest verbose", sequence = "pytest -vv", sendEnter = false)
        assertEquals("pytest verbose", updated.label)
        assertEquals("pytest -vv", updated.effectiveSequence)

        now = 4000L
        store.move(fromIndex = 5, toIndex = 0)
        assertEquals("custom.pytest", store.macros[0].id)
        assertEquals(0, store.macros[0].sortOrder)

        // Reload from persistence
        val reloaded = TerminalMacroStore(persistence = persistence, clockMs = { now })
        assertEquals(6, reloaded.macros.size)
        assertEquals("custom.pytest", reloaded.macros[0].id)

        // Delete fires callback
        val deletedIds = mutableListOf<String>()
        reloaded.onMacrosDeleted = { ids, _ -> deletedIds.addAll(ids) }
        assertTrue(reloaded.delete("custom.pytest"))
        assertEquals(listOf("custom.pytest"), deletedIds)

        // Reset restores 5 defaults
        reloaded.add(label = "temp", sequence = "ls", id = "custom.temp")
        deletedIds.clear()
        reloaded.resetToDefaults()
        assertEquals(5, reloaded.macros.size)
        assertEquals(listOf("custom.temp"), deletedIds)
    }

    @Test
    fun `rejects secrets, empty fields, oversized sequences, and cap overflow`() {
        val store = TerminalMacroStore(persistence = InMemoryTerminalMacroPersistence())

        assertThrows(TerminalMacroValidationError.EmptyLabel::class.java) {
            store.add(label = "   ", sequence = "ls")
        }
        assertThrows(TerminalMacroValidationError.LabelTooLong::class.java) {
            store.add(label = "a".repeat(TerminalMacroLimits.MAX_LABEL_LENGTH + 1), sequence = "ls")
        }
        assertThrows(TerminalMacroValidationError.EmptySequence::class.java) {
            store.add(label = "bad", sequence = "")
        }
        assertThrows(TerminalMacroValidationError.SequenceTooLong::class.java) {
            store.add(label = "big", sequence = "x".repeat(TerminalMacroLimits.MAX_SEQUENCE_BYTES + 1))
        }
        assertThrows(TerminalMacroValidationError.SecretLikeContent::class.java) {
            store.add(label = "leak", sequence = "export ANTHROPIC_API_KEY=sk-ant-1234567890abcdef")
        }
        assertThrows(TerminalMacroValidationError.SecretLikeContent::class.java) {
            store.add(label = "leak2", sequence = "curl -H 'Authorization: Bearer secret123'")
        }
        assertThrows(TerminalMacroValidationError.SecretLikeContent::class.java) {
            store.add(label = "leak3", sequence = "echo pah_1234567890abcdef")
        }
        assertThrows(TerminalMacroValidationError.InvalidId::class.java) {
            store.add(label = "bad id", sequence = "ls", id = "../escape")
        }

        // Fill up to MAX_MACROS
        while (store.macros.size < TerminalMacroLimits.MAX_MACROS) {
            store.add(label = "m${store.macros.size}", sequence = "echo ${store.macros.size}")
        }
        assertThrows(TerminalMacroValidationError.MaxMacrosReached::class.java) {
            store.add(label = "overflow", sequence = "echo overflow")
        }
    }

    @Test
    fun `escape notation codec round-trips control bytes cleanly`() {
        val decoded = TerminalMacroValidator.decodeEscapeNotation("\\x02[\\x1b\\t\\r\\n\\\\")
        assertEquals("\u0002[\u001b\t\r\n\\", decoded)

        val formatted = TerminalMacroValidator.formatEscapeNotation(decoded)
        assertEquals("\\x02[\\x1b\\t\\r\\n\\\\", formatted)
    }

    @Test
    fun `trackpad quantizer emits discrete arrow and tmux-scroll steps with residual tracking`() {
        val q = TerminalTrackpadQuantizer(arrowStepDp = 20.0, scrollStepDp = 30.0, maxStepsPerUpdate = 4)
        q.begin(TerminalTrackpadScrollMode.ARROWS)

        assertTrue(q.update(10.0, 0.0).isEmpty())
        assertEquals(listOf(TerminalTrackpadStep.RIGHT), q.update(12.0, 0.0))
        assertEquals(listOf(TerminalTrackpadStep.UP, TerminalTrackpadStep.UP), q.update(0.0, -40.0))
        assertEquals("\u001b[A", TerminalTrackpadStep.UP.sequence)
        assertEquals("trackpad", TerminalTrackpadStep.UP.nativeKeyPayload.source)

        // Reject NaN/Infinity safely
        assertTrue(q.update(Double.NaN, 100.0).isEmpty())
        assertTrue(q.update(Double.POSITIVE_INFINITY, 0.0).isEmpty())

        // Cap per-update emission
        assertEquals(4, q.update(500.0, 0.0).size)

        // Switch to tmux scroll mode
        q.setMode(TerminalTrackpadScrollMode.TMUX_SCROLL)
        assertEquals(listOf(TerminalTrackpadStep.SCROLL_UP), q.update(0.0, 35.0))
        assertEquals(listOf(TerminalTrackpadStep.SCROLL_DOWN), q.update(0.0, -40.0))
        assertEquals("\u001b[5~", TerminalTrackpadStep.SCROLL_UP.sequence)
        assertEquals("\u001b[6~", TerminalTrackpadStep.SCROLL_DOWN.sequence)

        q.end()
        assertFalse(q.isActive)
        assertTrue(q.update(100.0, 100.0).isEmpty())
    }

    @Test
    fun `trackpad eligibility policy disables on Notes, Ink, Chat, code, off-origin, and App Lock`() {
        val guard = OriginGuard.fromUrlString("https://pa.example.com")!!

        // Allowed on PTY terminal route
        assertTrue(
            TerminalTrackpadEligibilityPolicy.shouldEnableTerminalControls(
                isLocked = false,
                hasActiveServer = true,
                hasLoadError = false,
                hasNativeModal = false,
                isTerminalFocused = false,
                navRouteKind = NativeNavRouteKind.TERMINAL,
                currentUrl = "https://pa.example.com/#/s/term-1",
                originGuard = guard,
            ),
        )

        // Strictly disabled on Notes, Ink, Chat, /code/, and App Lock
        for (blockedKind in listOf(
            NativeNavRouteKind.NOTES,
            NativeNavRouteKind.NOTES_BREAKOUT,
            NativeNavRouteKind.INK_BREAKOUT,
            NativeNavRouteKind.CHAT,
        )) {
            assertFalse(
                "Expected disabled on $blockedKind",
                TerminalTrackpadEligibilityPolicy.shouldEnableTerminalControls(
                    isLocked = false,
                    hasActiveServer = true,
                    hasLoadError = false,
                    hasNativeModal = false,
                    isTerminalFocused = true,
                    navRouteKind = blockedKind,
                    currentUrl = "https://pa.example.com/#/s/term-1",
                    originGuard = guard,
                ),
            )
        }

        assertFalse(
            TerminalTrackpadEligibilityPolicy.shouldEnableTerminalControls(
                isLocked = true,
                hasActiveServer = true,
                hasLoadError = false,
                hasNativeModal = false,
                isTerminalFocused = true,
                navRouteKind = NativeNavRouteKind.TERMINAL,
                currentUrl = "https://pa.example.com/#/s/term-1",
                originGuard = guard,
            ),
        )

        assertFalse(
            TerminalTrackpadEligibilityPolicy.shouldEnableTerminalControls(
                isLocked = false,
                hasActiveServer = true,
                hasLoadError = false,
                hasNativeModal = false,
                isTerminalFocused = true,
                navRouteKind = NativeNavRouteKind.TERMINAL,
                currentUrl = "https://pa.example.com/code/",
                originGuard = guard,
            ),
        )
    }

    @Test
    fun `decodes setTerminalTrackpadMode bridge message and enforces AppLockPolicy`() {
        val guard = OriginGuard.fromUrlString("https://pa.example.com")!!
        val ctx = BridgeFrameContext(sourceOrigin = "https://pa.example.com", isMainFrame = true)

        val enableRes = BridgeMessageDecoder.decode(
            rawMessage = """{"type":"setTerminalTrackpadMode","enabled":true,"mode":"tmux-scroll"}""",
            frameContext = ctx,
            originGuard = guard,
        )
        assertTrue(enableRes is BridgeDecodeResult.Success)
        val enableMsg = (enableRes as BridgeDecodeResult.Success).message as BridgeMessage.SetTerminalTrackpadMode
        assertTrue(enableMsg.request.enabled)
        assertEquals(TerminalTrackpadScrollMode.TMUX_SCROLL, enableMsg.request.mode)

        // Enabling trackpad is denied while locked; disabling is allowed while locked
        assertEquals(AppLockAction.DENY, AppLockPolicy.evaluate(enableMsg, isLocked = true))
        val disableMsg = BridgeMessage.SetTerminalTrackpadMode(
            TerminalTrackpadModeRequest(enabled = false),
        )
        assertEquals(AppLockAction.ALLOW, AppLockPolicy.evaluate(disableMsg, isLocked = true))

        // OpenDiffViewer denied while locked; deep link deferred until unlocked
        val diffMsg = BridgeMessage.OpenDiffViewer(DiffViewerOpenRequest(sessionId = "s1"))
        assertEquals(AppLockAction.DENY, AppLockPolicy.evaluate(diffMsg, isLocked = true))
        val diffLink = PocketAgentDeepLink.OpenDiffViewer(DiffViewerOpenRequest(sessionId = "s1"))
        assertEquals(AppLockAction.DEFER_UNTIL_UNLOCKED, AppLockPolicy.evaluate(diffLink, isLocked = true))
        assertNotNull(TerminalQuickKeyCatalog.defaultKeys.firstOrNull { it.id == "ctrl-c" })
    }
}
