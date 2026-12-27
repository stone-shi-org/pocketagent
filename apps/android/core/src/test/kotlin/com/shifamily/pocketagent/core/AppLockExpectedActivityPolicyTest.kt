package com.shifamily.pocketagent.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AppLockExpectedActivityPolicyTest {

    @Test
    fun refusesToIssueLeaseWhenLockedDisabledOrBlankToken() {
        val lockedState = AppLockPolicy.beginExpectedExternalActivity(
            isEnabled = true,
            isLocked = true,
            kind = ExpectedExternalActivityKind.DOCUMENT_SCANNER,
            token = "tok-1",
            nowMs = 1_000L,
        )
        assertNull(lockedState.activeLease)

        val disabledState = AppLockPolicy.beginExpectedExternalActivity(
            isEnabled = false,
            isLocked = false,
            kind = ExpectedExternalActivityKind.WEB_FILE_CHOOSER,
            token = "tok-2",
            nowMs = 1_000L,
        )
        assertNull(disabledState.activeLease)

        val blankState = AppLockPolicy.beginExpectedExternalActivity(
            isEnabled = true,
            isLocked = false,
            kind = ExpectedExternalActivityKind.SAF_SAVE_AS,
            token = "   ",
            nowMs = 1_000L,
        )
        assertNull(blankState.activeLease)
    }

    @Test
    fun singleUseLeaseSurvivesOneBackgroundRoundTripAndLocksOnSecondBackground() {
        val started = AppLockPolicy.beginExpectedExternalActivity(
            isEnabled = true,
            isLocked = false,
            kind = ExpectedExternalActivityKind.QUICK_CAPTURE_CAMERA,
            token = "cam-1",
            nowMs = 10_000L,
            ttlMs = 60_000L,
        )
        assertNotNull(started.activeLease)
        assertFalse(started.activeLease!!.consumedOnBackground)

        // First ON_STOP within TTL suppresses lock once and marks lease consumedOnBackground
        val bg1 = AppLockPolicy.evaluateBackgroundLock(
            isEnabled = true,
            isLocked = false,
            expectedActivity = started,
            nowMs = 10_500L,
        )
        assertFalse(bg1.shouldLock)
        assertNotNull(bg1.nextState.activeLease)
        assertTrue(bg1.nextState.activeLease!!.consumedOnBackground)

        // A second ON_STOP without a fresh launch MUST lock immediately (single-use!)
        val bg2 = AppLockPolicy.evaluateBackgroundLock(
            isEnabled = true,
            isLocked = false,
            expectedActivity = bg1.nextState,
            nowMs = 11_000L,
        )
        assertTrue(bg2.shouldLock)
        assertNull(bg2.nextState.activeLease)

        // Returning within TTL via ON_START stays unlocked until ActivityResult consumes exact token
        val fg = AppLockPolicy.evaluateForegroundReturn(
            isEnabled = true,
            isLocked = false,
            expectedActivity = bg1.nextState,
            nowMs = 20_000L,
        )
        assertFalse(fg.shouldLock)
        assertNotNull(fg.nextState.activeLease)

        // Wrong token does NOT consume the lease
        val wrongConsume = AppLockPolicy.consumeExpectedExternalActivity(fg.nextState, "other-token")
        assertNotNull(wrongConsume.activeLease)

        // Matching token consumes the lease cleanly
        val consumed = AppLockPolicy.consumeExpectedExternalActivity(fg.nextState, "cam-1")
        assertNull(consumed.activeLease)

        // Subsequent onResume sees no dangling lease -> stays unlocked
        val resumed = AppLockPolicy.evaluateResumeWithoutExpectedResult(
            isEnabled = true,
            isLocked = false,
            expectedActivity = consumed,
            nowMs = 20_050L,
        )
        assertFalse(resumed.shouldLock)

        // Next normal background (no lease) locks immediately
        val nextBg = AppLockPolicy.evaluateBackgroundLock(
            isEnabled = true,
            isLocked = false,
            expectedActivity = resumed.nextState,
            nowMs = 25_000L,
        )
        assertTrue(nextBg.shouldLock)
    }

    @Test
    fun expiredLeaseLocksOnBackgroundOrForegroundReturn() {
        val started = AppLockPolicy.beginExpectedExternalActivity(
            isEnabled = true,
            isLocked = false,
            kind = ExpectedExternalActivityKind.DOCUMENT_SCANNER,
            token = "scan-1",
            nowMs = 1_000L,
            ttlMs = 30_000L,
        )

        // Backgrounding after TTL already elapsed locks immediately
        val lateBg = AppLockPolicy.evaluateBackgroundLock(
            isEnabled = true,
            isLocked = false,
            expectedActivity = started,
            nowMs = 31_000L,
        )
        assertTrue(lateBg.shouldLock)
        assertNull(lateBg.nextState.activeLease)

        // Backgrounding within TTL then returning AFTER TTL elapsed locks on ON_START before result delivery
        val timelyBg = AppLockPolicy.evaluateBackgroundLock(
            isEnabled = true,
            isLocked = false,
            expectedActivity = started,
            nowMs = 2_000L,
        )
        assertFalse(timelyBg.shouldLock)

        val lateFg = AppLockPolicy.evaluateForegroundReturn(
            isEnabled = true,
            isLocked = false,
            expectedActivity = timelyBg.nextState,
            nowMs = 35_000L,
        )
        assertTrue(lateFg.shouldLock)
        assertNull(lateFg.nextState.activeLease)
    }

    @Test
    fun returningWithoutExpectedResultOrViaExternalIntentLocksImmediately() {
        val started = AppLockPolicy.beginExpectedExternalActivity(
            isEnabled = true,
            isLocked = false,
            kind = ExpectedExternalActivityKind.SAF_SAVE_AS,
            token = "saf-1",
            nowMs = 5_000L,
            ttlMs = 60_000L,
        )
        val afterBg = AppLockPolicy.evaluateBackgroundLock(
            isEnabled = true,
            isLocked = false,
            expectedActivity = started,
            nowMs = 5_500L,
        )
        assertFalse(afterBg.shouldLock)

        // If user resumes PocketAgent directly without delivering the expected ActivityResult -> lock!
        val resumedWithoutResult = AppLockPolicy.evaluateResumeWithoutExpectedResult(
            isEnabled = true,
            isLocked = false,
            expectedActivity = afterBg.nextState,
            nowMs = 10_000L,
        )
        assertTrue(resumedWithoutResult.shouldLock)
        assertNull(resumedWithoutResult.nextState.activeLease)

        // If an external deep link / notification / shortcut arrives while backgrounded -> lock!
        val interrupted = AppLockPolicy.evaluateUnexpectedExternalIntent(
            isEnabled = true,
            isLocked = false,
            expectedActivity = afterBg.nextState,
        )
        assertTrue(interrupted.shouldLock)
        assertNull(interrupted.nextState.activeLease)

        // If an external intent arrives before ON_STOP fired, lease is cleared without weakening lock
        val clearedBeforeBg = AppLockPolicy.evaluateUnexpectedExternalIntent(
            isEnabled = true,
            isLocked = false,
            expectedActivity = started,
        )
        assertFalse(clearedBeforeBg.shouldLock)
        assertNull(clearedBeforeBg.nextState.activeLease)
    }

    @Test
    fun ttlIsStrictlyClampedAndNeverBypassesLockedGates() {
        val clampedHigh = AppLockPolicy.beginExpectedExternalActivity(
            isEnabled = true,
            isLocked = false,
            kind = ExpectedExternalActivityKind.WEB_FILE_CHOOSER,
            token = "file-1",
            nowMs = 1_000L,
            ttlMs = 999_999_999L,
        )
        assertEquals(
            1_000L + AppLockPolicy.MAX_EXPECTED_ACTIVITY_TTL_MS,
            clampedHigh.activeLease!!.expiresAtMs,
        )

        val clampedLow = AppLockPolicy.beginExpectedExternalActivity(
            isEnabled = true,
            isLocked = false,
            kind = ExpectedExternalActivityKind.WEB_FILE_CHOOSER,
            token = "file-2",
            nowMs = 1_000L,
            ttlMs = 5L,
        )
        assertEquals(
            1_000L + AppLockPolicy.MIN_EXPECTED_ACTIVITY_TTL_MS,
            clampedLow.activeLease!!.expiresAtMs,
        )

        // Already locked state is NEVER unlocked by any expected-activity evaluation
        assertTrue(
            AppLockPolicy.evaluateBackgroundLock(true, true, clampedHigh, 1_500L).shouldLock,
        )
        assertTrue(
            AppLockPolicy.evaluateForegroundReturn(true, true, clampedHigh, 1_500L).shouldLock,
        )
        assertFalse(AppLockPolicy.allowsHeadlessExecution(isAppLockEnabled = true, isAppLocked = true))
        assertFalse(AppLockPolicy.allowsWatchCompanionExecution(isAppLockEnabled = true, isAppLocked = true))
        assertEquals(
            AppLockAction.DENY,
            AppLockPolicy.evaluate(AppLockGatedEvent.EXTERNAL_NAVIGATION, isLocked = true),
        )
    }
}
