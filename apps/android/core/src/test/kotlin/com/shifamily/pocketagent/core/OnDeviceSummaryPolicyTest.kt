package com.shifamily.pocketagent.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class OnDeviceSummaryPolicyTest {

    @Test
    fun preferenceStoreDefaultsOffAndBlocksWritesWhileLocked() {
        val backend = InMemoryOnDeviceSummaryPreferenceBackend()
        val store = OnDeviceSummaryPreferenceStore(backend = backend)

        assertFalse(store.isEnabled)
        assertFalse(store.setEnabled(true, isLocked = true))
        assertFalse(store.isEnabled)

        assertTrue(store.setEnabled(true, isLocked = false))
        assertTrue(store.isEnabled)

        assertFalse(store.setEnabled(false, isLocked = true))
        assertTrue(store.isEnabled)

        assertTrue(store.setEnabled(false, isLocked = false))
        assertFalse(store.isEnabled)
    }

    @Test
    fun settingsToggleAndActionHideGracefullyWhenUnavailableOrLocked() {
        // Hidden on unsupported/unavailable devices (zero silent cloud fallback)
        assertFalse(OnDeviceSummaryPolicy.shouldShowSettingsToggle(OnDeviceSummaryAvailability.UnsupportedDevice))
        assertFalse(OnDeviceSummaryPolicy.shouldShowSettingsToggle(OnDeviceSummaryAvailability.FrameworkUnavailable))
        assertFalse(OnDeviceSummaryPolicy.shouldShowSettingsToggle(OnDeviceSummaryAvailability.Downloadable))
        assertFalse(OnDeviceSummaryPolicy.shouldShowSettingsToggle(OnDeviceSummaryAvailability.Downloading))
        assertFalse(
            OnDeviceSummaryPolicy.shouldShowSettingsToggle(
                OnDeviceSummaryAvailability.ModelUnavailable("offline"),
            ),
        )
        assertTrue(OnDeviceSummaryPolicy.shouldShowSettingsToggle(OnDeviceSummaryAvailability.Available))

        // 1-tap action requires unlocked + opted in + Available
        assertTrue(
            OnDeviceSummaryPolicy.shouldShowSummarizeAction(
                isEnabled = true,
                isLocked = false,
                availability = OnDeviceSummaryAvailability.Available,
            ),
        )
        assertFalse(
            OnDeviceSummaryPolicy.shouldShowSummarizeAction(
                isEnabled = true,
                isLocked = true,
                availability = OnDeviceSummaryAvailability.Available,
            ),
        )
        assertFalse(
            OnDeviceSummaryPolicy.shouldShowSummarizeAction(
                isEnabled = false,
                isLocked = false,
                availability = OnDeviceSummaryAvailability.Available,
            ),
        )
        assertFalse(
            OnDeviceSummaryPolicy.shouldShowSummarizeAction(
                isEnabled = true,
                isLocked = false,
                availability = OnDeviceSummaryAvailability.UnsupportedDevice,
            ),
        )
    }

    @Test
    fun evaluateEnforcesAppLockFirstThenToggleThenAvailabilityThenInputLength() {
        val validInput = "java.lang.IllegalStateException: Build failed on task :core:test"

        // App Lock always wins even if toggle is OFF and model is unavailable
        assertEquals(
            OnDeviceSummaryGateOutcome.DENIED_APP_LOCKED,
            OnDeviceSummaryPolicy.evaluate(
                isEnabled = false,
                isLocked = true,
                availability = OnDeviceSummaryAvailability.UnsupportedDevice,
                inputText = "",
            ),
        )

        // Toggle OFF checked next
        assertEquals(
            OnDeviceSummaryGateOutcome.DENIED_TOGGLE_OFF,
            OnDeviceSummaryPolicy.evaluate(
                isEnabled = false,
                isLocked = false,
                availability = OnDeviceSummaryAvailability.UnsupportedDevice,
                inputText = validInput,
            ),
        )

        // Model unavailable checked next (zero cloud fallback)
        assertEquals(
            OnDeviceSummaryGateOutcome.DENIED_MODEL_UNAVAILABLE,
            OnDeviceSummaryPolicy.evaluate(
                isEnabled = true,
                isLocked = false,
                availability = OnDeviceSummaryAvailability.UnsupportedDevice,
                inputText = validInput,
            ),
        )

        // Empty / too-short input rejected (including ANSI-only text)
        assertEquals(
            OnDeviceSummaryGateOutcome.DENIED_EMPTY_INPUT,
            OnDeviceSummaryPolicy.evaluate(
                isEnabled = true,
                isLocked = false,
                availability = OnDeviceSummaryAvailability.Available,
                inputText = "\u001B[31mhi\u001B[0m",
            ),
        )

        // Allowed when unlocked, opted in, available, and sufficient content
        assertEquals(
            OnDeviceSummaryGateOutcome.ALLOWED,
            OnDeviceSummaryPolicy.evaluate(
                isEnabled = true,
                isLocked = false,
                availability = OnDeviceSummaryAvailability.Available,
                inputText = validInput,
            ),
        )
    }

    @Test
    fun stripAnsiAndPrepareInputBiasTerminalTailAndDiffHead() {
        val rawAnsi = "\u001B[31mERROR:\u001B[0m \u001B]0;title\u0007Build failed\u0000!"
        assertEquals("ERROR: Build failed!", OnDeviceSummaryPolicy.stripAnsiEscapes(rawAnsi))

        // Long terminal log preserves the tail (final stack trace / failure message)
        val longLog = "START_MARKER\n" + "info line\n".repeat(400) + "FINAL_ROOT_CAUSE_STACKTRACE"
        val preparedLog = OnDeviceSummaryPolicy.prepareInput(
            raw = longLog,
            kind = OnDeviceSummaryKind.TERMINAL_ERROR_LOG,
            maxChars = 300,
        )
        assertTrue(preparedLog.wasTruncated)
        assertTrue(preparedLog.sanitizedText.contains("FINAL_ROOT_CAUSE_STACKTRACE"))
        assertTrue(preparedLog.sanitizedText.contains("middle omitted"))
        assertTrue(preparedLog.sanitizedText.length <= 300)

        // Long Git diff preserves head file summary + tail
        val longDiff = "Files changed: 3 (+10 -2)\n" + "+added line\n".repeat(400) + "-final removed line"
        val preparedDiff = OnDeviceSummaryPolicy.prepareInput(
            raw = longDiff,
            kind = OnDeviceSummaryKind.GIT_DIFF,
            maxChars = 300,
        )
        assertTrue(preparedDiff.wasTruncated)
        assertTrue(preparedDiff.sanitizedText.startsWith("Files changed: 3"))
        assertTrue(preparedDiff.sanitizedText.contains("-final removed line"))
        assertTrue(preparedDiff.formattedTextForSummarizer.startsWith(OnDeviceSummaryKind.GIT_DIFF.inputHeader))
    }

    @Test
    fun formatGitDiffAndSanitizeSummaryOutputClampSafely() {
        val rawPatch = """
            diff --git a/src/Main.kt b/src/Main.kt
            index 1111111..2222222 100644
            --- a/src/Main.kt
            +++ b/src/Main.kt
            @@ -1,2 +1,3 @@
             fun main() {
            +    println("hello")
             }
        """.trimIndent()
        val parsed = GitDiffParser.parse(rawPatch)
        val formatted = OnDeviceSummaryPolicy.formatGitDiffForSummary(parsed)
        assertTrue(formatted.contains("Files changed: 1 (+1 -0)"))
        assertTrue(formatted.contains("src/Main.kt"))
        assertTrue(formatted.contains("+    println(\"hello\")"))

        val hugeOutput = "x".repeat(OnDeviceSummaryConfig.MAX_OUTPUT_CHARS + 500)
        val clamped = OnDeviceSummaryPolicy.sanitizeSummaryOutput(hugeOutput)
        assertEquals(OnDeviceSummaryConfig.MAX_OUTPUT_CHARS + 1, clamped.length)
        assertTrue(clamped.endsWith("…"))
    }
}
