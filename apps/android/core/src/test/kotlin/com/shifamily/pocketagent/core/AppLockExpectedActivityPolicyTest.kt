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

    @Test
    fun backgroundConsumedLeaseIsImmediatelyLockedForAllBackgroundSurfaces() {
        val started = AppLockPolicy.beginExpectedExternalActivity(
            isEnabled = true,
            isLocked = false,
            kind = ExpectedExternalActivityKind.WEB_FILE_CHOOSER,
            token = "file-bg-1",
            nowMs = 10_000L,
            ttlMs = 120_000L,
        )
        // Still in foreground before ON_STOP -> effectively unlocked
        assertFalse(
            AppLockPolicy.isEffectivelyLocked(
                isEnabled = true,
                isLocked = false,
                expectedActivity = started,
                nowMs = 10_100L,
            ),
        )
        assertNull(AppLockPolicy.remainingBackgroundLeaseMs(started, nowMs = 10_100L))

        // ON_STOP marks lease consumedOnBackground -> ALL background/headless surfaces MUST see LOCKED immediately
        val bg = AppLockPolicy.evaluateBackgroundLock(
            isEnabled = true,
            isLocked = false,
            expectedActivity = started,
            nowMs = 10_200L,
        )
        assertFalse(bg.shouldLock)
        assertEquals(119_800L, AppLockPolicy.remainingBackgroundLeaseMs(bg.nextState, nowMs = 10_200L))

        val effectiveLocked = AppLockPolicy.isEffectivelyLocked(
            isEnabled = true,
            isLocked = false,
            expectedActivity = bg.nextState,
            nowMs = 10_201L,
        )
        assertTrue("Background-consumed lease must immediately report effectively locked", effectiveLocked)
        assertEquals(
            AppLockAction.DENY,
            AppLockPolicy.evaluateBackgroundApprovalAction(isAppLockEnabled = true, isAppLocked = effectiveLocked),
        )
        assertFalse(
            AppLockPolicy.allowsWatchCompanionExecution(isAppLockEnabled = true, isAppLocked = effectiveLocked),
        )
        assertFalse(
            AppLockPolicy.allowsHeadlessExecution(isAppLockEnabled = true, isAppLocked = effectiveLocked),
        )
        assertTrue(
            AppLockPolicy.shouldPauseLiveConnection(isAppLockEnabled = true, isAppLocked = effectiveLocked),
        )
        assertTrue(
            AppLockPolicy.shouldRedactWidgetSummary(isAppLockEnabled = true, isAppLocked = effectiveLocked),
        )
        assertTrue(
            AppLockPolicy.shouldSuspendLiveUpdates(isAppLockEnabled = true, isAppLocked = effectiveLocked),
        )
        assertTrue(
            AppLockPolicy.shouldRedactDeskMonitor(isAppLockEnabled = true, isAppLocked = effectiveLocked),
        )
    }

    @Test
    fun expiryWhileBackgroundedLocksPermanentlyWithoutForegroundReturn() {
        val started = AppLockPolicy.beginExpectedExternalActivity(
            isEnabled = true,
            isLocked = false,
            kind = ExpectedExternalActivityKind.QUICK_CAPTURE_CAMERA,
            token = "cam-expire-1",
            nowMs = 5_000L,
            ttlMs = 30_000L,
        )
        val bg = AppLockPolicy.evaluateBackgroundLock(
            isEnabled = true,
            isLocked = false,
            expectedActivity = started,
            nowMs = 5_500L,
        )
        assertFalse(bg.shouldLock)

        // Just before expiry: deadline not yet reached, but background surfaces remain locked
        val beforeDeadline = AppLockPolicy.evaluateLeaseDeadline(
            isEnabled = true,
            isLocked = false,
            expectedActivity = bg.nextState,
            nowMs = 34_999L,
        )
        assertFalse(beforeDeadline.shouldLock)
        assertEquals(1L, AppLockPolicy.remainingBackgroundLeaseMs(beforeDeadline.nextState, nowMs = 34_999L))
        assertTrue(
            AppLockPolicy.isEffectivelyLocked(true, false, beforeDeadline.nextState, nowMs = 34_999L),
        )

        // At deadline (still backgrounded, never returned to foreground): permanently locks & clears lease
        val atDeadline = AppLockPolicy.evaluateLeaseDeadline(
            isEnabled = true,
            isLocked = false,
            expectedActivity = bg.nextState,
            nowMs = 35_000L,
        )
        assertTrue(atDeadline.shouldLock)
        assertNull(atDeadline.nextState.activeLease)

        // Days later while still backgrounded: still locks permanently
        val daysLater = AppLockPolicy.evaluateLeaseDeadline(
            isEnabled = true,
            isLocked = false,
            expectedActivity = bg.nextState,
            nowMs = 35_000L + 3L * 86_400_000L,
        )
        assertTrue(daysLater.shouldLock)
        assertNull(daysLater.nextState.activeLease)

        // Late ActivityResultCallback arriving after deadline with matching token MUST still lock
        val lateConsume = AppLockPolicy.evaluateConsumeExpectedExternalActivity(
            isEnabled = true,
            isLocked = false,
            expectedActivity = bg.nextState,
            token = "cam-expire-1",
            nowMs = 35_000L,
        )
        assertTrue(lateConsume.shouldLock)
        assertNull(lateConsume.nextState.activeLease)

        // Unconsumed foreground lease that expires without ever backgrounding is pruned cleanly without locking
        val unusedExpired = AppLockPolicy.evaluateLeaseDeadline(
            isEnabled = true,
            isLocked = false,
            expectedActivity = started,
            nowMs = 36_000L,
        )
        assertFalse(unusedExpired.shouldLock)
        assertNull(unusedExpired.nextState.activeLease)
    }

    @Test
    fun inAppReturnWithinWindowRestoresUnlockedAndLeaseCannotBeRearmedOrSurviveBoundaryClear() {
        val started = AppLockPolicy.beginExpectedExternalActivity(
            isEnabled = true,
            isLocked = false,
            kind = ExpectedExternalActivityKind.SAF_SAVE_AS,
            token = "saf-rt-1",
            nowMs = 1_000L,
            ttlMs = 60_000L,
        )
        val bg = AppLockPolicy.evaluateBackgroundLock(
            isEnabled = true,
            isLocked = false,
            expectedActivity = started,
            nowMs = 1_200L,
        )
        assertFalse(bg.shouldLock)

        // Attempting to re-arm / extend a background-consumed lease MUST NOT replace or extend it
        val rearmAttempt = AppLockPolicy.beginExpectedExternalActivity(
            isEnabled = true,
            isLocked = false,
            kind = ExpectedExternalActivityKind.DOCUMENT_SCANNER,
            token = "attacker-rearm",
            nowMs = 50_000L,
            ttlMs = 120_000L,
            currentExpectedActivity = bg.nextState,
        )
        assertEquals("saf-rt-1", rearmAttempt.activeLease!!.token)
        assertEquals(61_000L, rearmAttempt.activeLease.expiresAtMs)
        assertTrue(rearmAttempt.activeLease.consumedOnBackground)

        // In-app return within window: ON_START -> matching ActivityResult consumes lease -> unlocked!
        val fg = AppLockPolicy.evaluateForegroundReturn(
            isEnabled = true,
            isLocked = false,
            expectedActivity = bg.nextState,
            nowMs = 20_000L,
        )
        assertFalse(fg.shouldLock)

        val consumed = AppLockPolicy.evaluateConsumeExpectedExternalActivity(
            isEnabled = true,
            isLocked = false,
            expectedActivity = fg.nextState,
            token = "saf-rt-1",
            nowMs = 20_050L,
        )
        assertFalse(consumed.shouldLock)
        assertNull(consumed.nextState.activeLease)
        assertFalse(
            AppLockPolicy.isEffectivelyLocked(true, false, consumed.nextState, nowMs = 20_050L),
        )

        // Single-use: next ON_STOP locks immediately
        val nextBg = AppLockPolicy.evaluateBackgroundLock(
            isEnabled = true,
            isLocked = false,
            expectedActivity = consumed.nextState,
            nowMs = 21_000L,
        )
        assertTrue(nextBg.shouldLock)

        // Boundary clear (logout/server switch/delete) wipes foreground lease so subsequent ON_STOP locks
        val clearedFg = AppLockPolicy.clearExpectedExternalActivityLease(
            isEnabled = true,
            isLocked = false,
            expectedActivity = started,
        )
        assertFalse(clearedFg.shouldLock)
        assertNull(clearedFg.nextState.activeLease)
        assertTrue(
            AppLockPolicy.evaluateBackgroundLock(true, false, clearedFg.nextState, nowMs = 1_500L).shouldLock,
        )

        // Boundary clear while a background-consumed lease is pending fails closed and locks immediately
        val clearedBg = AppLockPolicy.clearExpectedExternalActivityLease(
            isEnabled = true,
            isLocked = false,
            expectedActivity = bg.nextState,
        )
        assertTrue(clearedBg.shouldLock)
        assertNull(clearedBg.nextState.activeLease)
    }

    @Test
    fun round3_effectiveLockTransitionSequenceForTimelyReturnVsExpiry() {
        // Track the observable effective-lock signal across a complete timely round-trip:
        // unlocked foreground -> lease begin -> ON_STOP -> ON_START -> matching ActivityResult consume -> onResume
        var state = ExpectedExternalActivityState.NONE
        var uiLocked = false

        fun effectiveLockedAt(nowMs: Long): Boolean =
            AppLockPolicy.isEffectivelyLocked(
                isEnabled = true,
                isLocked = uiLocked,
                expectedActivity = state,
                nowMs = nowMs,
            )

        assertFalse(effectiveLockedAt(1_000L))
        assertFalse(AppLockPolicy.shouldPauseLiveConnection(true, effectiveLockedAt(1_000L)))
        assertFalse(AppLockPolicy.shouldRedactWidgetSummary(true, effectiveLockedAt(1_000L)))

        // 1. Begin lease in foreground -> still effectively unlocked
        state = AppLockPolicy.beginExpectedExternalActivity(
            isEnabled = true,
            isLocked = uiLocked,
            kind = ExpectedExternalActivityKind.WEB_FILE_CHOOSER,
            token = "r3-file-1",
            nowMs = 1_000L,
            ttlMs = 30_000L,
            currentExpectedActivity = state,
        )
        assertFalse(effectiveLockedAt(1_050L))

        // 2. ON_STOP -> effective lock flips FALSE -> TRUE while uiLocked stays FALSE
        val bg = AppLockPolicy.evaluateBackgroundLock(true, uiLocked, state, nowMs = 1_200L)
        state = bg.nextState
        if (bg.shouldLock) uiLocked = true
        assertFalse(uiLocked)
        assertTrue(effectiveLockedAt(1_200L))
        assertTrue(AppLockPolicy.shouldPauseLiveConnection(true, effectiveLockedAt(1_200L)))
        assertTrue(AppLockPolicy.shouldRedactWidgetSummary(true, effectiveLockedAt(1_200L)))
        assertEquals(AppLockAction.DENY, AppLockPolicy.evaluateBackgroundApprovalAction(true, effectiveLockedAt(1_200L)))

        // 3. ON_START (runs BEFORE ActivityResultCallback) -> effective lock STILL TRUE
        val fg = AppLockPolicy.evaluateForegroundReturn(true, uiLocked, state, nowMs = 5_000L)
        state = fg.nextState
        if (fg.shouldLock) uiLocked = true
        assertFalse(uiLocked)
        assertTrue(effectiveLockedAt(5_000L))

        // 4. ActivityResultCallback consumes matching token within window -> effective lock flips TRUE -> FALSE
        val consumed = AppLockPolicy.evaluateConsumeExpectedExternalActivity(
            isEnabled = true,
            isLocked = uiLocked,
            expectedActivity = state,
            token = "r3-file-1",
            nowMs = 5_010L,
        )
        state = consumed.nextState
        if (consumed.shouldLock) uiLocked = true
        assertFalse(uiLocked)
        assertFalse(effectiveLockedAt(5_010L))
        assertFalse(AppLockPolicy.shouldPauseLiveConnection(true, effectiveLockedAt(5_010L)))
        assertFalse(AppLockPolicy.shouldRedactWidgetSummary(true, effectiveLockedAt(5_010L)))
        assertTrue(AppLockPolicy.allowsHeadlessExecution(true, effectiveLockedAt(5_010L)))
        assertTrue(AppLockPolicy.allowsWatchCompanionExecution(true, effectiveLockedAt(5_010L)))
        assertEquals(AppLockAction.ALLOW, AppLockPolicy.evaluateBackgroundApprovalAction(true, effectiveLockedAt(5_010L)))

        // 5. Expiry path: second lease backgrounded until TTL expires -> effective lock stays TRUE and uiLocked flips TRUE
        state = AppLockPolicy.beginExpectedExternalActivity(
            isEnabled = true,
            isLocked = uiLocked,
            kind = ExpectedExternalActivityKind.SAF_SAVE_AS,
            token = "r3-saf-2",
            nowMs = 10_000L,
            ttlMs = 30_000L,
            currentExpectedActivity = state,
        )
        val bg2 = AppLockPolicy.evaluateBackgroundLock(true, uiLocked, state, nowMs = 10_100L)
        state = bg2.nextState
        assertTrue(effectiveLockedAt(10_100L))

        val expired = AppLockPolicy.evaluateLeaseDeadline(true, uiLocked, state, nowMs = 40_000L)
        state = expired.nextState
        if (expired.shouldLock) uiLocked = true
        assertTrue(uiLocked)
        assertTrue(effectiveLockedAt(40_000L))
        assertTrue(AppLockPolicy.shouldPauseLiveConnection(true, effectiveLockedAt(40_000L)))
        assertTrue(AppLockPolicy.shouldRedactWidgetSummary(true, effectiveLockedAt(40_000L)))
    }
}
