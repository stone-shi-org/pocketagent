package com.shifamily.pocketagent.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class HardwareKeyCatalogTest {

    @Test
    fun everyCatalogSpecHasNonEmptyTitleAndUniqueId() {
        val ids = HardwareKeyCatalog.allSpecs.map { it.id }
        assertEquals(ids.size, ids.toSet().size)
        for (spec in HardwareKeyCatalog.allSpecs) {
            assertTrue("Spec ${spec.id} must have discoverabilityTitle", spec.discoverabilityTitle.isNotBlank())
        }
    }

    @Test
    fun matchesAllTerminalAndNavigationShortcutsInClosedCatalog() {
        // Esc -> Escape (\x1b)
        val esc = HardwareKeyCatalog.match(
            HardwareKeyEventInput(HardwareKeyInput.Escape),
            supportsMultiWindow = false,
            isTerminalFocused = true,
        )
        assertEquals(
            HardwareKeyAction.ForwardToWeb(
                NativeKeyEventPayload(key = "Escape", code = "Escape", sequence = "\u001b"),
            ),
            esc?.action,
        )

        // Ctrl+C/D/Z/L -> exact control bytes
        val expectedCtrl = listOf(
            "c" to ("\u0003" to "KeyC"),
            "d" to ("\u0004" to "KeyD"),
            "z" to ("\u001a" to "KeyZ"),
            "l" to ("\u000c" to "KeyL"),
        )
        for ((ch, pair) in expectedCtrl) {
            val (seq, code) = pair
            val matched = HardwareKeyCatalog.match(
                HardwareKeyEventInput(HardwareKeyInput.Character(ch), ctrlPressed = true),
                supportsMultiWindow = false,
                isTerminalFocused = true,
            )
            assertEquals(
                HardwareKeyAction.ForwardToWeb(
                    NativeKeyEventPayload(key = ch, code = code, ctrlKey = true, sequence = seq),
                ),
                matched?.action,
            )
        }

        // Ctrl+R: History Search in terminal, Reload outside terminal; Meta+R always Reload
        val ctrlRTerminal = HardwareKeyCatalog.match(
            HardwareKeyEventInput(HardwareKeyInput.Character("r"), ctrlPressed = true),
            supportsMultiWindow = false,
            isTerminalFocused = true,
        )
        assertEquals(
            HardwareKeyAction.ForwardToWeb(
                NativeKeyEventPayload(key = "r", code = "KeyR", ctrlKey = true, sequence = "\u0012"),
            ),
            ctrlRTerminal?.action,
        )
        val ctrlRChat = HardwareKeyCatalog.match(
            HardwareKeyEventInput(HardwareKeyInput.Character("r"), ctrlPressed = true),
            supportsMultiWindow = false,
            isTerminalFocused = false,
        )
        assertEquals(HardwareKeyAction.Reload, ctrlRChat?.action)
        val metaRTerminal = HardwareKeyCatalog.match(
            HardwareKeyEventInput(HardwareKeyInput.Character("r"), metaPressed = true),
            supportsMultiWindow = false,
            isTerminalFocused = true,
        )
        assertEquals(HardwareKeyAction.Reload, metaRTerminal?.action)

        // Ctrl+K / Meta+K -> OpenCommandPalette (with context-aware web fallback)
        assertEquals(
            HardwareKeyAction.OpenCommandPalette,
            HardwareKeyCatalog.match(
                HardwareKeyEventInput(HardwareKeyInput.Character("k"), ctrlPressed = true),
                supportsMultiWindow = false,
            )?.action,
        )
        assertTrue(HardwareKeyCatalog.commandPaletteFallbackWebPayload(isTerminalFocused = true).metaKey)
        assertTrue(HardwareKeyCatalog.commandPaletteFallbackWebPayload(isTerminalFocused = false).ctrlKey)

        // Ctrl+Shift+S -> Server Switcher
        assertEquals(
            HardwareKeyAction.OpenServerSwitcher,
            HardwareKeyCatalog.match(
                HardwareKeyEventInput(HardwareKeyInput.Character("s"), ctrlPressed = true, shiftPressed = true),
                supportsMultiWindow = false,
            )?.action,
        )

        // Ctrl+[ -> Navigate Back
        assertEquals(
            HardwareKeyAction.NavigateBack,
            HardwareKeyCatalog.match(
                HardwareKeyEventInput(HardwareKeyInput.Character("["), ctrlPressed = true),
                supportsMultiWindow = false,
            )?.action,
        )

        // Ctrl+N -> New Window strictly when supportsMultiWindow is true
        assertNull(
            HardwareKeyCatalog.match(
                HardwareKeyEventInput(HardwareKeyInput.Character("n"), ctrlPressed = true),
                supportsMultiWindow = false,
            ),
        )
        assertEquals(
            HardwareKeyAction.NewWindow,
            HardwareKeyCatalog.match(
                HardwareKeyEventInput(HardwareKeyInput.Character("n"), ctrlPressed = true),
                supportsMultiWindow = true,
            )?.action,
        )
        assertFalse(HardwareKeyCatalog.specs(supportsMultiWindow = false).any { it.id == "ctrl-n" })
        assertTrue(HardwareKeyCatalog.specs(supportsMultiWindow = true).any { it.id == "ctrl-n" })
    }

    @Test
    fun blocksAllShortcutsWhileAppLockIsActiveAndRejectsRepeatsOrUnknownKeys() {
        assertTrue(HardwareKeyCatalog.specs(supportsMultiWindow = true, isLocked = true).isEmpty())
        assertNull(HardwareKeyCatalog.spec("esc", isLocked = true))
        assertNotNull(HardwareKeyCatalog.spec("esc", isLocked = false))

        val events = listOf(
            HardwareKeyEventInput(HardwareKeyInput.Escape),
            HardwareKeyEventInput(HardwareKeyInput.Character("c"), ctrlPressed = true),
            HardwareKeyEventInput(HardwareKeyInput.Character("k"), ctrlPressed = true),
            HardwareKeyEventInput(HardwareKeyInput.Character("r"), ctrlPressed = true),
            HardwareKeyEventInput(HardwareKeyInput.Character("s"), ctrlPressed = true, shiftPressed = true),
            HardwareKeyEventInput(HardwareKeyInput.Character("["), ctrlPressed = true),
            HardwareKeyEventInput(HardwareKeyInput.Character("n"), ctrlPressed = true),
        )
        for (ev in events) {
            assertNull(
                "Locked app must block $ev",
                HardwareKeyCatalog.match(ev, supportsMultiWindow = true, isTerminalFocused = true, isLocked = true),
            )
        }

        // Repeats, Alt combos, and uncatalogued keys rejected
        assertNull(
            HardwareKeyCatalog.match(
                HardwareKeyEventInput(HardwareKeyInput.Character("n"), ctrlPressed = true, repeatCount = 1),
                supportsMultiWindow = true,
            ),
        )
        assertNull(
            HardwareKeyCatalog.match(
                HardwareKeyEventInput(HardwareKeyInput.Character("c"), ctrlPressed = true, altPressed = true),
                supportsMultiWindow = true,
            ),
        )
        assertNull(
            HardwareKeyCatalog.match(
                HardwareKeyEventInput(HardwareKeyInput.Character("q"), ctrlPressed = true),
                supportsMultiWindow = true,
            ),
        )
    }
}
