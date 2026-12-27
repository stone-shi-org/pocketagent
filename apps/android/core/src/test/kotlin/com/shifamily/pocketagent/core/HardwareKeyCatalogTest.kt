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

    @Test
    fun buildsAllFourHudGroupsMatchesShortcutHudTriggerAndBlocksWhenLocked() {
        // Ctrl+/, Meta+/, Ctrl+?, Meta+? all toggle the Shortcut HUD
        for (ev in listOf(
            HardwareKeyEventInput(HardwareKeyInput.Character("/"), ctrlPressed = true),
            HardwareKeyEventInput(HardwareKeyInput.Character("/"), metaPressed = true),
            HardwareKeyEventInput(HardwareKeyInput.Character("/"), ctrlPressed = true, shiftPressed = true),
            HardwareKeyEventInput(HardwareKeyInput.Character("/"), metaPressed = true, shiftPressed = true),
        )) {
            assertEquals(
                HardwareKeyAction.ToggleShortcutHud,
                HardwareKeyCatalog.match(ev, supportsMultiWindow = true)?.action,
            )
            assertNull(
                HardwareKeyCatalog.match(ev, supportsMultiWindow = true, isLocked = true),
            )
        }

        // Ctrl+Shift+L locks PocketAgent only when App Lock is enabled
        val lockEvent = HardwareKeyEventInput(
            HardwareKeyInput.Character("l"),
            ctrlPressed = true,
            shiftPressed = true,
        )
        assertNull(HardwareKeyCatalog.match(lockEvent, supportsMultiWindow = true, isAppLockEnabled = false))
        assertEquals(
            HardwareKeyAction.LockApp,
            HardwareKeyCatalog.match(lockEvent, supportsMultiWindow = true, isAppLockEnabled = true)?.action,
        )

        // Tablet / foldable / DeX HUD renders all 4 groups in order
        val tabletSections = HardwareKeyCatalog.hudSections(
            supportsMultiWindow = true,
            isAppLockEnabled = true,
            isLocked = false,
        )
        assertEquals(
            listOf(
                HardwareKeyMenuGroup.POCKET_AGENT,
                HardwareKeyMenuGroup.NAVIGATION,
                HardwareKeyMenuGroup.SESSION,
                HardwareKeyMenuGroup.WINDOW,
            ),
            tabletSections.map { it.group },
        )
        assertTrue(tabletSections.all { it.entries.isNotEmpty() })

        // Compact phone omits Window group
        val phoneSections = HardwareKeyCatalog.hudSections(
            supportsMultiWindow = false,
            isAppLockEnabled = false,
            isLocked = false,
        )
        assertEquals(
            listOf(
                HardwareKeyMenuGroup.POCKET_AGENT,
                HardwareKeyMenuGroup.NAVIGATION,
                HardwareKeyMenuGroup.SESSION,
            ),
            phoneSections.map { it.group },
        )

        // Locked HUD returns empty sections
        assertTrue(
            HardwareKeyCatalog.hudSections(
                supportsMultiWindow = true,
                isAppLockEnabled = true,
                isLocked = true,
            ).isEmpty(),
        )
    }

    @Test
    fun ctrlCDZLAreNotConsumedOutsideTerminalAndAreMatchedOnlyWhenTerminalFocused() {
        val terminalChords = listOf(
            Triple("c", "\u0003", "KeyC"),
            Triple("d", "\u0004", "KeyD"),
            Triple("z", "\u001a", "KeyZ"),
            Triple("l", "\u000c", "KeyL"),
        )

        for ((ch, seq, code) in terminalChords) {
            val ctrlEvent = HardwareKeyEventInput(HardwareKeyInput.Character(ch), ctrlPressed = true)
            val metaEvent = HardwareKeyEventInput(HardwareKeyInput.Character(ch), metaPressed = true)

            // Unfocused (transcript / prompt input / notes): MUST NOT be consumed so browser copy/undo/defaults work.
            assertNull(
                "Ctrl+${ch.uppercase()} must NOT be consumed when terminal is unfocused",
                HardwareKeyCatalog.match(
                    ctrlEvent,
                    supportsMultiWindow = true,
                    isTerminalFocused = false,
                    isLocked = false,
                    isAppLockEnabled = true,
                ),
            )
            assertNull(
                "Meta+${ch.uppercase()} must never be consumed",
                HardwareKeyCatalog.match(
                    metaEvent,
                    supportsMultiWindow = true,
                    isTerminalFocused = false,
                ),
            )
            assertNull(
                "Meta+${ch.uppercase()} must never be consumed even in terminal",
                HardwareKeyCatalog.match(
                    metaEvent,
                    supportsMultiWindow = true,
                    isTerminalFocused = true,
                ),
            )

            // Focused (xterm terminal): MUST match and forward control byte.
            val matched = HardwareKeyCatalog.match(
                ctrlEvent,
                supportsMultiWindow = false,
                isTerminalFocused = true,
                isLocked = false,
                isAppLockEnabled = true,
            )
            assertNotNull("Ctrl+${ch.uppercase()} must match when terminal is focused", matched)
            assertTrue(matched!!.terminalFocusedOnly)
            assertEquals(
                HardwareKeyAction.ForwardToWeb(
                    NativeKeyEventPayload(key = ch, code = code, ctrlKey = true, sequence = seq),
                ),
                matched.action,
            )

            // App Lock still blocks even when terminal is focused.
            assertNull(
                "Ctrl+${ch.uppercase()} must be blocked while locked",
                HardwareKeyCatalog.match(
                    ctrlEvent,
                    supportsMultiWindow = true,
                    isTerminalFocused = true,
                    isLocked = true,
                    isAppLockEnabled = true,
                ),
            )
        }

        // Non-terminal chords continue matching unchanged when terminal is unfocused.
        assertEquals(
            HardwareKeyAction.ForwardToWeb(NativeKeyEventPayload(key = "Escape", code = "Escape", sequence = "\u001b")),
            HardwareKeyCatalog.match(HardwareKeyEventInput(HardwareKeyInput.Escape), supportsMultiWindow = false, isTerminalFocused = false)?.action,
        )
        assertEquals(
            HardwareKeyAction.OpenCommandPalette,
            HardwareKeyCatalog.match(HardwareKeyEventInput(HardwareKeyInput.Character("k"), ctrlPressed = true), supportsMultiWindow = false, isTerminalFocused = false)?.action,
        )
        assertEquals(
            HardwareKeyAction.Reload,
            HardwareKeyCatalog.match(HardwareKeyEventInput(HardwareKeyInput.Character("r"), ctrlPressed = true), supportsMultiWindow = false, isTerminalFocused = false)?.action,
        )
        assertEquals(
            HardwareKeyAction.OpenServerSwitcher,
            HardwareKeyCatalog.match(HardwareKeyEventInput(HardwareKeyInput.Character("s"), ctrlPressed = true, shiftPressed = true), supportsMultiWindow = false, isTerminalFocused = false)?.action,
        )
        assertEquals(
            HardwareKeyAction.NavigateBack,
            HardwareKeyCatalog.match(HardwareKeyEventInput(HardwareKeyInput.Character("["), ctrlPressed = true), supportsMultiWindow = false, isTerminalFocused = false)?.action,
        )
        assertEquals(
            HardwareKeyAction.NewWindow,
            HardwareKeyCatalog.match(HardwareKeyEventInput(HardwareKeyInput.Character("n"), ctrlPressed = true), supportsMultiWindow = true, isTerminalFocused = false)?.action,
        )
        assertEquals(
            HardwareKeyAction.ToggleShortcutHud,
            HardwareKeyCatalog.match(HardwareKeyEventInput(HardwareKeyInput.Character("/"), ctrlPressed = true), supportsMultiWindow = true, isTerminalFocused = false)?.action,
        )
        assertEquals(
            HardwareKeyAction.LockApp,
            HardwareKeyCatalog.match(
                HardwareKeyEventInput(HardwareKeyInput.Character("l"), ctrlPressed = true, shiftPressed = true),
                supportsMultiWindow = true,
                isTerminalFocused = false,
                isAppLockEnabled = true,
            )?.action,
        )
    }
}
