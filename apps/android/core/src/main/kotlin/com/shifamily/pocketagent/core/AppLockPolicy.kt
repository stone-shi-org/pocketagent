package com.shifamily.pocketagent.core

/** Interactive entry points gated by App Lock while `isLocked` is true. */
enum class AppLockGatedEvent {
    DEEP_LINK,
    KEY_COMMAND,
    BRIDGE_ACTION,
    MODAL_PRESENTATION,
    EXTERNAL_NAVIGATION,
    MEDIA_CAPTURE,
    WINDOW_CREATION,
    DOWNLOAD,
    BACKGROUND_APPROVAL_ACTION,
    SHARE_CAPTURE,
}

/** Disposition for an incoming event evaluated against App Lock state. */
enum class AppLockAction {
    ALLOW,
    DENY,
    DEFER_UNTIL_UNLOCKED,
}

/** Whether toggling App Lock requires fresh device-owner authentication. */
enum class AppLockAuthRequirement {
    NO_CHANGE,
    REQUIRE_AUTHENTICATION,
}

/** Resulting App Lock state after an enable/disable toggle attempt resolves. */
data class AppLockState(
    val isEnabled: Boolean,
    val isLocked: Boolean,
)

/**
 * Closed allowlist of app-initiated `startActivityForResult` system flows that temporarily
 * send the app to the background while waiting for a direct in-flow result.
 *
 * External/other-app handoffs (Chrome Custom Tabs, Share/Open-With, arbitrary intents)
 * are intentionally excluded so they always lock normally.
 */
enum class ExpectedExternalActivityKind {
    WEB_FILE_CHOOSER,
    WEB_PERMISSION_PROMPT,
    DOCUMENT_SCANNER,
    SAF_SAVE_AS,
    SAF_OPEN_DOCUMENT,
    QUICK_CAPTURE_CAMERA,
    QUICK_CAPTURE_PHOTO_PICKER,
    PERMISSION_PROMPT,
}

/**
 * Single-use, time-limited lease for a specific app-initiated system activity launch.
 *
 * Strictly scoped to suppressing ONE `ON_STOP` background lock while awaiting the direct
 * `ActivityResult` callback for [token]. Never bypasses App Lock once locked, expired,
 * interrupted by an external intent, or resumed without delivering the result.
 */
data class ExpectedExternalActivityLease(
    val token: String,
    val kind: ExpectedExternalActivityKind,
    val issuedAtMs: Long,
    val expiresAtMs: Long,
    val consumedOnBackground: Boolean = false,
) {
    fun isExpiredAt(nowMs: Long): Boolean = nowMs >= expiresAtMs || nowMs < issuedAtMs
}

/** Immutable holder for at most one active [ExpectedExternalActivityLease]. */
data class ExpectedExternalActivityState(
    val activeLease: ExpectedExternalActivityLease? = null,
) {
    companion object {
        val NONE = ExpectedExternalActivityState(null)
    }
}

/** Outcome of evaluating App Lock at a lifecycle boundary with an expected external activity. */
data class ExpectedActivityLockDecision(
    val shouldLock: Boolean,
    val nextState: ExpectedExternalActivityState,
)

/** A launch/navigation event received while App Lock was active, held until unlock. */
sealed class DeferredUnlockEvent {
    data class DeepLink(val link: PocketAgentDeepLink) : DeferredUnlockEvent()
    data class NotificationTap(
        val hashRoute: String,
        val expectedOriginSerialized: String?,
        val notificationTag: String? = null,
        val kind: NativeNotificationKind = NativeNotificationKind.INFO,
        val serverId: String? = null,
        val actionOverride: DeepLinkAction? = null,
    ) : DeferredUnlockEvent()
}

/**
 * Bounded (capacity 1, latest-wins) holder for [DeferredUnlockEvent]s.
 *
 * Denied events (such as `pocketagent://switch`) do not overwrite a valid previously
 * deferred event.
 */
class DeferredUnlockBuffer(initialPending: DeferredUnlockEvent? = null) {
    var pending: DeferredUnlockEvent? = initialPending
        private set

    fun enqueue(event: DeferredUnlockEvent, isLocked: Boolean): AppLockAction {
        val action = when (event) {
            is DeferredUnlockEvent.DeepLink -> AppLockPolicy.evaluate(event.link, isLocked)
            is DeferredUnlockEvent.NotificationTap -> AppLockPolicy.evaluate(AppLockGatedEvent.DEEP_LINK, isLocked)
        }
        if (action == AppLockAction.DEFER_UNTIL_UNLOCKED) {
            pending = event
        }
        return action
    }

    fun takeIfUnlocked(isLocked: Boolean): DeferredUnlockEvent? {
        if (isLocked) return null
        val value = pending ?: return null
        pending = null
        return value
    }

    fun clear() {
        pending = null
    }

    companion object {
        const val CAPACITY: Int = 1
    }
}

/**
 * Pure JVM App Lock gating rules shared across `:app` and unit-tested directly in `:core:test`.
 */
object AppLockPolicy {
    fun allows(event: AppLockGatedEvent, isLocked: Boolean): Boolean =
        evaluate(event, isLocked) == AppLockAction.ALLOW

    fun evaluate(event: AppLockGatedEvent, isLocked: Boolean): AppLockAction {
        if (!isLocked) return AppLockAction.ALLOW
        return when (event) {
            AppLockGatedEvent.DEEP_LINK -> AppLockAction.DEFER_UNTIL_UNLOCKED
            AppLockGatedEvent.KEY_COMMAND,
            AppLockGatedEvent.BRIDGE_ACTION,
            AppLockGatedEvent.MODAL_PRESENTATION,
            AppLockGatedEvent.EXTERNAL_NAVIGATION,
            AppLockGatedEvent.MEDIA_CAPTURE,
            AppLockGatedEvent.WINDOW_CREATION,
            AppLockGatedEvent.DOWNLOAD,
            AppLockGatedEvent.BACKGROUND_APPROVAL_ACTION,
            AppLockGatedEvent.SHARE_CAPTURE,
            -> AppLockAction.DENY
        }
    }

    fun evaluate(deepLink: PocketAgentDeepLink, isLocked: Boolean): AppLockAction {
        if (!isLocked) return AppLockAction.ALLOW
        return when (deepLink) {
            is PocketAgentDeepLink.OpenRoute,
            is PocketAgentDeepLink.OpenSpotlightTarget,
            is PocketAgentDeepLink.RunQuickAction,
            is PocketAgentDeepLink.PrefillServer,
            is PocketAgentDeepLink.PairServer,
            is PocketAgentDeepLink.HandoffRoute,
            is PocketAgentDeepLink.OpenDiffViewer,
            is PocketAgentDeepLink.OpenPdfAnnotator,
            -> AppLockAction.DEFER_UNTIL_UNLOCKED

            PocketAgentDeepLink.OpenSwitcher -> AppLockAction.DENY
        }
    }

    fun allows(deepLink: PocketAgentDeepLink, isLocked: Boolean): Boolean =
        evaluate(deepLink, isLocked) == AppLockAction.ALLOW

    /**
     * Per-message gating rule for origin-authorized JS <-> Kotlin bridge messages.
     *
     * Exhaustive over [BridgeMessage] (no `else` branch) so adding a new message
     * forces an explicit lock classification.
     */
    fun evaluate(bridgeMessage: BridgeMessage, isLocked: Boolean): AppLockAction {
        if (!isLocked) return AppLockAction.ALLOW
        return when (bridgeMessage) {
            is BridgeMessage.SetAudioActive ->
                if (bridgeMessage.active) AppLockAction.DENY else AppLockAction.ALLOW

            is BridgeMessage.SetTerminalFocused ->
                if (bridgeMessage.focused) AppLockAction.DENY else AppLockAction.ALLOW

            is BridgeMessage.SetSwipeBackEnabled ->
                if (bridgeMessage.enabled) AppLockAction.DENY else AppLockAction.ALLOW

            is BridgeMessage.SetKeepAwake ->
                if (bridgeMessage.active) AppLockAction.DEFER_UNTIL_UNLOCKED else AppLockAction.ALLOW

            is BridgeMessage.SetPiPMonitor ->
                if (bridgeMessage.active) AppLockAction.DENY else AppLockAction.ALLOW

            is BridgeMessage.SetTerminalTrackpadMode ->
                if (bridgeMessage.request.enabled) AppLockAction.DENY else AppLockAction.ALLOW

            is BridgeMessage.Notify,
            is BridgeMessage.SetAuthenticated,
            is BridgeMessage.SetThemeSurface,
            is BridgeMessage.SetWindowTitle,
            is BridgeMessage.EndLiveActivity,
            is BridgeMessage.SyncNavState,
            is BridgeMessage.DismissApprovalBanner,
            is BridgeMessage.SyncVoiceState,
            is BridgeMessage.AnnounceStatusCue,
            is BridgeMessage.SyncPiPStatus,
            -> AppLockAction.ALLOW

            is BridgeMessage.ShowApprovalBanner,
            is BridgeMessage.SyncSpotlightItems,
            is BridgeMessage.SyncCommandPaletteIndex,
            -> AppLockAction.DEFER_UNTIL_UNLOCKED

            is BridgeMessage.OpenWindow,
            BridgeMessage.OpenServerSwitcher,
            is BridgeMessage.OpenNativeInkSheet,
            is BridgeMessage.OpenDocumentScanner,
            is BridgeMessage.OpenQuickLook,
            is BridgeMessage.OpenVoiceMode,
            is BridgeMessage.OpenAttentionInbox,
            is BridgeMessage.OpenLiveTextScanner,
            is BridgeMessage.OpenDiffViewer,
            is BridgeMessage.OpenPdfAnnotator,
            is BridgeMessage.SyncOfflineNote,
            is BridgeMessage.SyncLiveActivity,
            is BridgeMessage.Haptic,
            is BridgeMessage.ShowToast,
            -> AppLockAction.DENY
        }
    }

    fun allows(bridgeMessage: BridgeMessage, isLocked: Boolean): Boolean =
        evaluate(bridgeMessage, isLocked) == AppLockAction.ALLOW

    /**
     * Gating rule for interactive native chrome UI actions (dock/rail taps, approval
     * banner Open/Allow/Deny, Voice HUD buttons, Live Status Pill tap).
     *
     * Every interactive chrome action — especially approval Allow/Deny — is strictly
     * denied while App Lock is active (never deferred, never auto-executed).
     */
    fun evaluate(chromeAction: NativeChromeActionKind, isLocked: Boolean): AppLockAction {
        if (!isLocked) return AppLockAction.ALLOW
        return when (chromeAction) {
            NativeChromeActionKind.DOCK_TAB,
            NativeChromeActionKind.QUICK_CAPTURE,
            NativeChromeActionKind.APPROVAL_OPEN,
            NativeChromeActionKind.APPROVAL_ALLOW,
            NativeChromeActionKind.APPROVAL_DENY,
            NativeChromeActionKind.VOICE_TOGGLE_MUTE,
            NativeChromeActionKind.VOICE_MUTE,
            NativeChromeActionKind.VOICE_UNMUTE,
            NativeChromeActionKind.VOICE_STOP,
            NativeChromeActionKind.VOICE_INTERRUPT,
            NativeChromeActionKind.VOICE_PTT_TOGGLE,
            NativeChromeActionKind.VOICE_START,
            NativeChromeActionKind.VOICE_MODE_CLOSE,
            NativeChromeActionKind.STATUS_PILL_OPEN_AGENTS,
            -> AppLockAction.DENY
        }
    }

    fun allows(chromeAction: NativeChromeActionKind, isLocked: Boolean): Boolean =
        evaluate(chromeAction, isLocked) == AppLockAction.ALLOW

    /**
     * Resolves hardware Bluetooth earbud / Lock Screen `MediaSession` controls strictly
     * while an active voice lease is held.
     *
     * - Without an active lease, every command is refused (`null`).
     * - When App Lock is OFF (`isLocked == false`), all 4 commands work hands-free.
     * - While App Lock IS active (`isLocked == true`), only silencing/stopping (`STOP`,
     *   `PAUSE`, or `TOGGLE_PLAY_PAUSE` when currently unmuted) is allowed; unmuting
     *   (`PLAY` or `TOGGLE_PLAY_PAUSE` while muted) is strictly denied.
     */
    fun resolveRemoteVoiceCommand(
        command: NativeRemoteMediaCommand,
        isLocked: Boolean,
        isMuted: Boolean,
        hasActiveAudioLease: Boolean,
    ): NativeChromeActionKind? {
        if (!hasActiveAudioLease) return null
        return when (command) {
            NativeRemoteMediaCommand.STOP -> NativeChromeActionKind.VOICE_STOP
            NativeRemoteMediaCommand.PAUSE -> NativeChromeActionKind.VOICE_MUTE
            NativeRemoteMediaCommand.PLAY -> if (isLocked) null else NativeChromeActionKind.VOICE_UNMUTE
            NativeRemoteMediaCommand.TOGGLE_PLAY_PAUSE -> when {
                !isLocked -> NativeChromeActionKind.VOICE_TOGGLE_MUTE
                isMuted -> null
                else -> NativeChromeActionKind.VOICE_MUTE
            }
        }
    }

    /** Both enabling and disabling App Lock require fresh device-owner authentication. */
    fun authenticationRequirement(
        currentEnabled: Boolean,
        requestedEnabled: Boolean,
    ): AppLockAuthRequirement =
        if (currentEnabled == requestedEnabled) {
            AppLockAuthRequirement.NO_CHANGE
        } else {
            AppLockAuthRequirement.REQUIRE_AUTHENTICATION
        }

    fun shouldAllowToggleAttempt(
        state: AppLockState,
        requestedEnabled: Boolean,
        isAuthenticating: Boolean,
    ): Boolean {
        if (state.isLocked || isAuthenticating) return false
        return state.isEnabled != requestedEnabled
    }

    fun resolveToggle(
        stateAfterAuth: AppLockState,
        requestedEnabled: Boolean,
        authenticationSucceeded: Boolean,
    ): AppLockState {
        if (!authenticationSucceeded || stateAfterAuth.isLocked) {
            return stateAfterAuth
        }
        return AppLockState(isEnabled = requestedEnabled, isLocked = false)
    }

    fun shouldLockOnBackground(isEnabled: Boolean): Boolean = isEnabled

    const val DEFAULT_EXPECTED_ACTIVITY_TTL_MS: Long = 120_000L
    const val MIN_EXPECTED_ACTIVITY_TTL_MS: Long = 1_000L
    const val MAX_EXPECTED_ACTIVITY_TTL_MS: Long = 300_000L

    /**
     * Issues a single-use, time-limited [ExpectedExternalActivityLease] strictly when the app
     * is currently unlocked and App Lock is enabled.
     *
     * Returns [ExpectedExternalActivityState.NONE] if already locked, disabled, or [token] is
     * blank. If [currentExpectedActivity] already holds a background-consumed lease, refuses to
     * replace or extend it so an external trigger can never re-arm a backgrounded lease.
     */
    fun beginExpectedExternalActivity(
        isEnabled: Boolean,
        isLocked: Boolean,
        kind: ExpectedExternalActivityKind,
        token: String,
        nowMs: Long,
        ttlMs: Long = DEFAULT_EXPECTED_ACTIVITY_TTL_MS,
        currentExpectedActivity: ExpectedExternalActivityState = ExpectedExternalActivityState.NONE,
    ): ExpectedExternalActivityState {
        if (!isEnabled || isLocked || token.isBlank()) {
            return ExpectedExternalActivityState.NONE
        }
        if (currentExpectedActivity.activeLease?.consumedOnBackground == true) {
            return currentExpectedActivity
        }
        val boundedTtl = ttlMs.coerceIn(MIN_EXPECTED_ACTIVITY_TTL_MS, MAX_EXPECTED_ACTIVITY_TTL_MS)
        return ExpectedExternalActivityState(
            activeLease = ExpectedExternalActivityLease(
                token = token,
                kind = kind,
                issuedAtMs = nowMs,
                expiresAtMs = nowMs + boundedTtl,
                consumedOnBackground = false,
            ),
        )
    }

    /**
     * Single authoritative lock predicate accounting for both explicit App Lock state and any
     * in-flight [ExpectedExternalActivityState] lease.
     *
     * Returns `true` whenever:
     * 1. Explicit App Lock is engaged (`isLocked == true`), OR
     * 2. App Lock is enabled AND a lease has already been consumed on background (`ON_STOP`),
     *    so every background/headless surface (notification Allow/Deny, Wear OS watch decisions,
     *    headless automation, widgets, SSE, Live Updates, Quick Settings tiles, Desk Monitor,
     *    offline sync) fails closed immediately upon leaving the app.
     *
     * Only the foreground `ActivityResultCallback` consuming the matching, unexpired single-use
     * token clears the background-consumed lease and restores unlocked access.
     */
    fun isEffectivelyLocked(
        isEnabled: Boolean,
        isLocked: Boolean,
        expectedActivity: ExpectedExternalActivityState,
        nowMs: Long,
    ): Boolean {
        if (isLocked) return true
        if (!isEnabled) return false
        val lease = expectedActivity.activeLease ?: return false
        return lease.consumedOnBackground
    }

    /**
     * Returns the remaining milliseconds until a background-consumed lease expires at [nowMs],
     * or `null` when no background-consumed lease is active. Returns `0L` if already expired.
     */
    fun remainingBackgroundLeaseMs(
        expectedActivity: ExpectedExternalActivityState,
        nowMs: Long,
    ): Long? {
        val lease = expectedActivity.activeLease ?: return null
        if (!lease.consumedOnBackground) return null
        return (lease.expiresAtMs - nowMs).coerceAtLeast(0L)
    }

    /**
     * Evaluates whether an active [ExpectedExternalActivityLease] has reached its deadline at
     * [nowMs]. Invoked both by the armed background deadline timer and synchronously on lock-state
     * reads so the app permanently locks at expiry even if it remains backgrounded indefinitely.
     *
     * - If App Lock is enabled and a background-consumed lease has expired (`nowMs >= expiresAtMs`),
     *   transitions permanently to `shouldLock = true` and clears the lease (`NONE`).
     * - If an unconsumed (still-foreground) lease has expired, prunes it (`NONE`) without locking
     *   so a stale lease can never suppress a future `ON_STOP`.
     */
    fun evaluateLeaseDeadline(
        isEnabled: Boolean,
        isLocked: Boolean,
        expectedActivity: ExpectedExternalActivityState,
        nowMs: Long,
    ): ExpectedActivityLockDecision {
        if (!isEnabled) {
            return ExpectedActivityLockDecision(shouldLock = false, nextState = ExpectedExternalActivityState.NONE)
        }
        if (isLocked) {
            return ExpectedActivityLockDecision(shouldLock = true, nextState = ExpectedExternalActivityState.NONE)
        }
        val lease = expectedActivity.activeLease
            ?: return ExpectedActivityLockDecision(shouldLock = false, nextState = ExpectedExternalActivityState.NONE)

        if (lease.isExpiredAt(nowMs)) {
            return ExpectedActivityLockDecision(
                shouldLock = lease.consumedOnBackground,
                nextState = ExpectedExternalActivityState.NONE,
            )
        }
        return ExpectedActivityLockDecision(shouldLock = false, nextState = expectedActivity)
    }

    /**
     * Evaluates `ProcessLifecycleOwner.ON_STOP` against an optional single-use expected activity lease.
     *
     * Suppresses background lock ONLY once for an unexpired, unconsumed lease issued while unlocked.
     * Any second background transition, expired lease, or missing lease locks immediately.
     */
    fun evaluateBackgroundLock(
        isEnabled: Boolean,
        isLocked: Boolean,
        expectedActivity: ExpectedExternalActivityState,
        nowMs: Long,
    ): ExpectedActivityLockDecision {
        if (!isEnabled) {
            return ExpectedActivityLockDecision(shouldLock = false, nextState = ExpectedExternalActivityState.NONE)
        }
        if (isLocked) {
            return ExpectedActivityLockDecision(shouldLock = true, nextState = ExpectedExternalActivityState.NONE)
        }
        val lease = expectedActivity.activeLease
            ?: return ExpectedActivityLockDecision(shouldLock = true, nextState = ExpectedExternalActivityState.NONE)

        if (lease.consumedOnBackground || lease.isExpiredAt(nowMs)) {
            return ExpectedActivityLockDecision(shouldLock = true, nextState = ExpectedExternalActivityState.NONE)
        }
        return ExpectedActivityLockDecision(
            shouldLock = false,
            nextState = ExpectedExternalActivityState(lease.copy(consumedOnBackground = true)),
        )
    }

    /**
     * Evaluates `ProcessLifecycleOwner.ON_START` when returning to the foreground.
     *
     * If a background-consumed lease expired while the app was away, locks immediately BEFORE
     * any `ActivityResultCallback` executes so stale results are discarded under lock.
     */
    fun evaluateForegroundReturn(
        isEnabled: Boolean,
        isLocked: Boolean,
        expectedActivity: ExpectedExternalActivityState,
        nowMs: Long,
    ): ExpectedActivityLockDecision = evaluateLeaseDeadline(
        isEnabled = isEnabled,
        isLocked = isLocked,
        expectedActivity = expectedActivity,
        nowMs = nowMs,
    )

    /**
     * Consumes a single-use lease when its matching `ActivityResultCallback` runs (or launch fails).
     * Non-matching tokens leave the state unchanged.
     */
    fun consumeExpectedExternalActivity(
        expectedActivity: ExpectedExternalActivityState,
        token: String?,
    ): ExpectedExternalActivityState {
        val lease = expectedActivity.activeLease ?: return ExpectedExternalActivityState.NONE
        if (token == null || lease.token != token) return expectedActivity
        return ExpectedExternalActivityState.NONE
    }

    /**
     * Evaluates consuming a single-use lease with deadline enforcement at [nowMs].
     *
     * - If a background-consumed lease has already expired at [nowMs], locks permanently
     *   (`shouldLock = true`, `nextState = NONE`) even if [token] matches.
     * - If [token] matches an unexpired lease, clears it (`shouldLock = false`, `nextState = NONE`)
     *   so the in-app callback proceeds unlocked and the lease cannot be reused.
     * - Non-matching tokens leave an unexpired lease untouched (while still locking if expired).
     */
    fun evaluateConsumeExpectedExternalActivity(
        isEnabled: Boolean,
        isLocked: Boolean,
        expectedActivity: ExpectedExternalActivityState,
        token: String?,
        nowMs: Long,
    ): ExpectedActivityLockDecision {
        val deadline = evaluateLeaseDeadline(
            isEnabled = isEnabled,
            isLocked = isLocked,
            expectedActivity = expectedActivity,
            nowMs = nowMs,
        )
        if (deadline.shouldLock || deadline.nextState.activeLease == null) {
            return deadline
        }
        return ExpectedActivityLockDecision(
            shouldLock = false,
            nextState = consumeExpectedExternalActivity(deadline.nextState, token),
        )
    }

    /**
     * Clears any in-flight expected-external-activity lease on security-boundary transitions
     * (logout, server switch, server origin edit, or server deletion).
     *
     * If a background-consumed lease was already pending while App Lock is enabled, fails closed
     * by locking permanently (`shouldLock = true`).
     */
    fun clearExpectedExternalActivityLease(
        isEnabled: Boolean,
        isLocked: Boolean,
        expectedActivity: ExpectedExternalActivityState,
    ): ExpectedActivityLockDecision {
        if (!isEnabled) {
            return ExpectedActivityLockDecision(shouldLock = false, nextState = ExpectedExternalActivityState.NONE)
        }
        if (isLocked) {
            return ExpectedActivityLockDecision(shouldLock = true, nextState = ExpectedExternalActivityState.NONE)
        }
        val mustLock = expectedActivity.activeLease?.consumedOnBackground == true
        return ExpectedActivityLockDecision(
            shouldLock = mustLock,
            nextState = ExpectedExternalActivityState.NONE,
        )
    }

    /**
     * Evaluates `Activity.onResume()` after Android's synchronous `deliverResults` phase.
     *
     * If a lease was consumed on background (`ON_STOP`) and STILL remains unconsumed at `onResume()`,
     * the user returned to PocketAgent without completing the expected ActivityResult — lock immediately.
     */
    fun evaluateResumeWithoutExpectedResult(
        isEnabled: Boolean,
        isLocked: Boolean,
        expectedActivity: ExpectedExternalActivityState,
        nowMs: Long,
    ): ExpectedActivityLockDecision {
        if (!isEnabled) {
            return ExpectedActivityLockDecision(shouldLock = false, nextState = ExpectedExternalActivityState.NONE)
        }
        if (isLocked) {
            return ExpectedActivityLockDecision(shouldLock = true, nextState = ExpectedExternalActivityState.NONE)
        }
        val lease = expectedActivity.activeLease
            ?: return ExpectedActivityLockDecision(shouldLock = false, nextState = ExpectedExternalActivityState.NONE)

        if (lease.consumedOnBackground) {
            return ExpectedActivityLockDecision(shouldLock = true, nextState = ExpectedExternalActivityState.NONE)
        }
        if (lease.isExpiredAt(nowMs)) {
            return ExpectedActivityLockDecision(shouldLock = false, nextState = ExpectedExternalActivityState.NONE)
        }
        return ExpectedActivityLockDecision(shouldLock = false, nextState = expectedActivity)
    }

    /**
     * Evaluates an unexpected external intent (`onNewIntent` from launcher, notification tap,
     * deep link, or app shortcut). Never allows an external trigger to ride on an in-flight
     * expected-activity lease.
     */
    fun evaluateUnexpectedExternalIntent(
        isEnabled: Boolean,
        isLocked: Boolean,
        expectedActivity: ExpectedExternalActivityState,
    ): ExpectedActivityLockDecision {
        if (!isEnabled) {
            return ExpectedActivityLockDecision(shouldLock = false, nextState = ExpectedExternalActivityState.NONE)
        }
        if (isLocked) {
            return ExpectedActivityLockDecision(shouldLock = true, nextState = ExpectedExternalActivityState.NONE)
        }
        val lease = expectedActivity.activeLease
        val mustLock = lease != null && lease.consumedOnBackground
        return ExpectedActivityLockDecision(
            shouldLock = mustLock,
            nextState = ExpectedExternalActivityState.NONE,
        )
    }

    /**
     * Ensures `WindowManager.LayoutParams.FLAG_SECURE` is active whenever App Lock is locked
     * so screenshots and Recents thumbnails never leak session content.
     */
    fun shouldSetFlagSecure(isLocked: Boolean): Boolean = isLocked

    fun effectiveWindowTitle(requested: WindowTitlePayload, isLocked: Boolean): WindowTitlePayload =
        if (isLocked) WindowTitlePayload.DEFAULT else requested

    /**
     * Fail-closed App Lock gate for background notification Allow/Deny actions:
     * when PocketAgent's own App Lock is enabled and locked, background actions must
     * never submit decisions without unlocking PocketAgent first.
     */
    fun evaluateBackgroundApprovalAction(
        isAppLockEnabled: Boolean,
        isAppLocked: Boolean,
    ): AppLockAction =
        if (isAppLockEnabled && isAppLocked) AppLockAction.DENY else AppLockAction.ALLOW

    /**
     * Pauses and redacts the zero-cloud Background Live Connection SSE stream whenever
     * App Lock is active so live session/approval indicators never leak while locked.
     */
    fun shouldPauseLiveConnection(
        isAppLockEnabled: Boolean,
        isAppLocked: Boolean,
    ): Boolean = isAppLockEnabled && isAppLocked

    /**
     * Fail-closed App Lock gate for Jetpack Glance Home Screen widgets:
     * whenever App Lock is active (or locked), widgets must display a neutral locked
     * placeholder with zero counts and make zero network requests.
     */
    fun shouldRedactWidgetSummary(
        isAppLockEnabled: Boolean,
        isAppLocked: Boolean,
    ): Boolean = isAppLockEnabled && isAppLocked

    /**
     * Suspends and clears ongoing Android 16/17 Live Updates while App Lock is active so
     * live agent/CI progress never leaks onto the lock screen or status chip.
     */
    fun shouldSuspendLiveUpdates(
        isAppLockEnabled: Boolean,
        isAppLocked: Boolean,
    ): Boolean = isAppLockEnabled && isAppLocked

    /**
     * Fail-closed App Lock gate for headless Android App Actions / Tasker intents:
     * refuses all headless execution whenever App Lock is enabled and locked.
     */
    fun allowsHeadlessExecution(
        isAppLockEnabled: Boolean,
        isAppLocked: Boolean,
    ): Boolean = !(isAppLockEnabled && isAppLocked)

    /**
     * Fail-closed App Lock gate for Wear OS companion sync, wrist Approve/Deny, and
     * wrist voice capture: refuses all watch actions and forces an immediate wipe
     * summary whenever App Lock is enabled and locked.
     */
    fun allowsWatchCompanionExecution(
        isAppLockEnabled: Boolean,
        isAppLocked: Boolean,
    ): Boolean = allowsHeadlessExecution(isAppLockEnabled, isAppLocked)

    /**
     * Full-screen native Voice Mode requires both modal presentation and media capture
     * permissions and is strictly denied whenever App Lock is active (PA-383).
     */
    fun allowsVoiceModePresentation(isLocked: Boolean): Boolean =
        allows(AppLockGatedEvent.MODAL_PRESENTATION, isLocked = isLocked) &&
            allows(AppLockGatedEvent.MEDIA_CAPTURE, isLocked = isLocked)

    /**
     * Opt-in Bluetooth / wired headphone spoken status cues are silenced while App Lock
     * is active unless the user explicitly enables [allowWhileLocked] (default OFF) (PA-383).
     */
    fun allowsSpokenCue(isLocked: Boolean, allowWhileLocked: Boolean): Boolean =
        !isLocked || allowWhileLocked

    /**
     * Native 120 Hz Attention & Triage Inbox (PA-384) requires modal presentation and is
     * strictly denied (and cleared immediately from RAM) whenever App Lock is active.
     */
    fun allowsAttentionInboxPresentation(isLocked: Boolean): Boolean =
        allows(AppLockGatedEvent.MODAL_PRESENTATION, isLocked = isLocked)

    /**
     * ML Kit Live Text camera OCR (PA-385) requires both modal presentation and camera
     * media capture permissions and is strictly denied whenever App Lock is active.
     */
    fun allowsLiveTextScanner(isLocked: Boolean): Boolean =
        allows(AppLockGatedEvent.MODAL_PRESENTATION, isLocked = isLocked) &&
            allows(AppLockGatedEvent.MEDIA_CAPTURE, isLocked = isLocked)

    /**
     * Android Picture-in-Picture mini-monitor (PA-385) is strictly denied (and redacted/exited
     * immediately) whenever App Lock is active.
     */
    fun allowsPiPMonitor(isLocked: Boolean): Boolean = !isLocked

    /**
     * On-device Diagnostics & Network Inspector sheet (PA-386) requires modal presentation
     * and is strictly denied (and dismissed immediately) whenever App Lock is active.
     */
    fun allowsDiagnosticsPresentation(isLocked: Boolean): Boolean =
        allows(AppLockGatedEvent.MODAL_PRESENTATION, isLocked = isLocked)

    /**
     * Fail-closed App Lock gate for Docked / Hub-Mode (`DreamService`) & Lock-Screen desk
     * monitor widgets (PA-386): strictly hides counts, CI badges, and timestamps whenever
     * App Lock is enabled and locked.
     */
    fun shouldRedactDeskMonitor(
        isAppLockEnabled: Boolean,
        isAppLocked: Boolean,
    ): Boolean = shouldRedactWidgetSummary(
        isAppLockEnabled = isAppLockEnabled,
        isAppLocked = isAppLocked,
    )

    /**
     * Opt-in encrypted non-secret profile & macro backup/sync (PA-391) is strictly denied
     * while App Lock is active (toggling, SAF export/import, and Block Store/Hub sync).
     */
    fun allowsProfileBackupAndSync(isLocked: Boolean): Boolean = !isLocked

    /**
     * Importing or revoking per-profile mTLS `.p12`/`.pfx` client identities (PA-391)
     * is strictly denied while App Lock is active.
     */
    fun allowsMtlsCertificateManagement(isLocked: Boolean): Boolean = !isLocked

    /**
     * Fail-closed App Lock gate for Floating Notification Bubbles (`PA-390`):
     * whenever App Lock is active (or effectively locked), bubbles must redact content,
     * disable approval buttons, and require biometric/device unlock before showing approvals or chat.
     */
    fun allowsFloatingBubble(
        isAppLockEnabled: Boolean,
        isAppLocked: Boolean,
    ): Boolean = !(isAppLockEnabled && isAppLocked) && !isAppLocked

    /**
     * Fail-closed App Lock gate for submitting Allow / Deny approval decisions from a
     * Floating Notification Bubble (`PA-390`). Strictly denied whenever locked.
     */
    fun allowsFloatingBubbleApprovalDecision(
        isAppLockEnabled: Boolean,
        isAppLocked: Boolean,
    ): Boolean = allowsFloatingBubble(
        isAppLockEnabled = isAppLockEnabled,
        isAppLocked = isAppLocked,
    )

    /**
     * Multi-instance Desktop Mode / DeX / ChromeOS window creation (`PA-390`) is strictly
     * gated by [AppLockGatedEvent.WINDOW_CREATION] and denied while App Lock is active.
     */
    fun allowsDesktopWindowCreation(isLocked: Boolean): Boolean =
        allows(AppLockGatedEvent.WINDOW_CREATION, isLocked = isLocked)

    /**
     * Meeting & Lecture Recorder UI (`PA-389`) is strictly hidden and denied (including export
     * and session management) while App Lock is active.
     */
    fun allowsMeetingRecorderPresentation(isLocked: Boolean): Boolean =
        allows(AppLockGatedEvent.MODAL_PRESENTATION, isLocked = isLocked)

    /**
     * Starting or resuming a Meeting & Lecture recording (`PA-389`) requires both modal
     * presentation and media capture permissions and is strictly denied while App Lock is active.
     */
    fun allowsMeetingRecordingStart(isLocked: Boolean): Boolean =
        allows(AppLockGatedEvent.MODAL_PRESENTATION, isLocked = isLocked) &&
            allows(AppLockGatedEvent.MEDIA_CAPTURE, isLocked = isLocked)

    /**
     * An ALREADY-RUNNING ForegroundService meeting recording may continue writing bounded
     * chunks safely in the background while App Lock is active without exposing UI or
     * transcripts (`PA-389`).
     */
    fun allowsMeetingRecordingContinuationWhileLocked(hasActiveSession: Boolean): Boolean =
        hasActiveSession

    /**
     * Native Compose Git Diff & Artifact Reviewer (`PA-388`) requires modal presentation
     * and is strictly denied (and cleared immediately from RAM) while App Lock is active.
     */
    fun allowsDiffViewerPresentation(isLocked: Boolean): Boolean =
        allows(AppLockGatedEvent.MODAL_PRESENTATION, isLocked = isLocked)

    /**
     * Opt-in 1-finger PTY touch trackpad (`PA-388`) is strictly denied while App Lock is active.
     */
    fun allowsTerminalTrackpad(isLocked: Boolean): Boolean =
        allows(AppLockGatedEvent.KEY_COMMAND, isLocked = isLocked)

    /**
     * Custom terminal macro dispatch (`PA-388`) is strictly denied while App Lock is active.
     */
    fun allowsTerminalMacroDispatch(isLocked: Boolean): Boolean =
        allows(AppLockGatedEvent.KEY_COMMAND, isLocked = isLocked)

    /**
     * Transcoding, uploading, Notes ingest, and follow-up agent triggers for pending meeting
     * recordings (`PA-389`) are strictly refused while App Lock is active.
     */
    fun allowsMeetingRecordingUpload(isLocked: Boolean): Boolean = !isLocked

    /**
     * Dynamic entity lookups (Hosts, Pocket Agents, Notes Vaults) for App Shortcuts & App
     * Actions (`PA-389`) are strictly refused while App Lock is active.
     */
    fun allowsEntityQuery(isLocked: Boolean): Boolean = !isLocked

    /**
     * Native Compose Fast-Path Home/Fleet browser & streaming Chat (`PA-387`) are strictly
     * hidden and wiped from RAM whenever App Lock is active.
     */
    fun allowsFastPathPresentation(isLocked: Boolean): Boolean = !isLocked

    /**
     * Fast-Path HTTP, SSE, and WebSocket network activity (`PA-387`) is strictly refused
     * whenever App Lock is active.
     */
    fun allowsFastPathNetworkActivity(isLocked: Boolean): Boolean = !isLocked

    /**
     * Native prompt-box autocomplete network calls (prompt history sync, vocabulary,
     * model continuation, focus warmup, and batched metrics, `PA-460`) are strictly
     * refused whenever App Lock is active.
     */
    fun allowsPromptAutocompleteNetworkActivity(isLocked: Boolean): Boolean = !isLocked

    /**
     * Native recent-prompts picker sheet/dialog presentation (`PA-460`) is strictly
     * denied while App Lock is active.
     */
    fun allowsPromptHistoryPickerPresentation(isLocked: Boolean): Boolean =
        allows(AppLockGatedEvent.MODAL_PRESENTATION, isLocked = isLocked)

    /**
     * Inline Allow / Deny approval decisions from Fast-Path Home or Chat (`PA-387`) are
     * strictly refused whenever App Lock is active (never auto-approved, zero timers).
     */
    fun allowsFastPathApprovalDecision(isLocked: Boolean): Boolean = !isLocked

    /**
     * Native prompt queue edits, reorders, cancellations, and strictly in-memory draft saves
     * (`PA-410`) are strictly denied while App Lock is active.
     */
    fun allowsPromptQueueMutation(isLocked: Boolean): Boolean = !isLocked

    /**
     * Cross-device zero-secret route QR handoff presentation (`PA-410`) requires modal
     * presentation and is strictly denied while App Lock is active.
     */
    fun allowsRouteHandoffQR(isLocked: Boolean): Boolean =
        allows(AppLockGatedEvent.MODAL_PRESENTATION, isLocked = isLocked)

    /**
     * Opt-in on-device AI summarization via Android AICore / ML Kit GenAI (`PA-410`)
     * is strictly denied while App Lock is active.
     */
    fun allowsOnDeviceSummary(isLocked: Boolean): Boolean = !isLocked

    /**
     * Native online + offline Notes Browser & Reader (`PA-409`, mirroring iOS PA-396)
     * must stay hidden and strictly wiped from memory while App Lock is active.
     */
    fun allowsNativeNotesPresentation(isLocked: Boolean): Boolean =
        allows(AppLockGatedEvent.MODAL_PRESENTATION, isLocked = isLocked)

    /**
     * Native Notes API calls (tree, read, task toggle, quick capture, search) are
     * strictly refused while App Lock is active (`PA-409`).
     */
    fun allowsNativeNotesNetworkActivity(isLocked: Boolean): Boolean = !isLocked

    /** Fast AI Selection Translate (`PA-459`) is denied while App Lock is active. */
    fun allowsNativeNotesTranslate(isLocked: Boolean): Boolean = !isLocked

    /** File Version History & Compare/Restore (`PA-459`) is denied while App Lock is active. */
    fun allowsNativeNotesVersionHistory(isLocked: Boolean): Boolean = !isLocked

    /** Vault Settings & Knowledge config (`PA-459`) is denied while App Lock is active. */
    fun allowsNativeNotesVaultSettings(isLocked: Boolean): Boolean = !isLocked

    /** Embedded Native Vault AI Chat drawer (`PA-459`) is denied while App Lock is active. */
    fun allowsNativeNotesVaultChat(isLocked: Boolean): Boolean = !isLocked

    /**
     * 120 Hz Knowledge Studio Flashcard Study Mode (`PA-409`, mirroring iOS PA-396)
     * must stay hidden and strictly wiped from memory while App Lock is active.
     */
    fun allowsFlashcardStudyPresentation(isLocked: Boolean): Boolean =
        allows(AppLockGatedEvent.MODAL_PRESENTATION, isLocked = isLocked)

    /**
     * Native Workspace File Browser & syntax-highlighted Code Reader (`PA-408`, mirroring iOS PA-395)
     * must stay hidden and strictly wiped from memory while App Lock is active.
     */
    fun allowsFileBrowserPresentation(isLocked: Boolean): Boolean =
        allows(AppLockGatedEvent.MODAL_PRESENTATION, isLocked = isLocked)

    /**
     * Native Workspace File Browser directory/preview fetches are strictly refused
     * while App Lock is active (`PA-408`).
     */
    fun allowsFileBrowserNetworkActivity(isLocked: Boolean): Boolean = !isLocked

    /**
     * Native CI Build Log Viewer (`PA-408`, mirroring iOS PA-395) must stay hidden
     * and strictly wiped from memory while App Lock is active.
     */
    fun allowsCiLogViewerPresentation(isLocked: Boolean): Boolean =
        allows(AppLockGatedEvent.MODAL_PRESENTATION, isLocked = isLocked)

    /**
     * Native Cron & Webhook Ops Console (`PA-408`, mirroring iOS PA-395) must stay hidden
     * and strictly wiped from memory while App Lock is active.
     */
    fun allowsOpsConsolePresentation(isLocked: Boolean): Boolean =
        allows(AppLockGatedEvent.MODAL_PRESENTATION, isLocked = isLocked)

    /**
     * Native Ops Console mutations (cron pause/resume, manual run trigger, send CI failure)
     * are strictly refused while App Lock is active (`PA-408`).
     */
    fun allowsOpsMutation(isLocked: Boolean): Boolean = !isLocked

    /**
     * Native 120 Hz Compose/Canvas PTY Terminal (`PA-407`, mirroring iOS PA-394) must stay
     * hidden and strictly wiped from memory while App Lock is active.
     */
    fun allowsNativeTerminalPresentation(isLocked: Boolean): Boolean =
        allows(AppLockGatedEvent.MODAL_PRESENTATION, isLocked = isLocked)

    /**
     * Native PTY WebSocket connections, reconnects, and stop calls are strictly
     * refused while App Lock is active (`PA-407`).
     */
    fun allowsNativeTerminalNetworkActivity(isLocked: Boolean): Boolean = !isLocked

    /**
     * Native PTY keyboard, macro, trackpad, paste, and signal dispatch are strictly
     * refused while App Lock is active (`PA-407`).
     */
    fun allowsNativeTerminalInput(isLocked: Boolean): Boolean =
        allows(AppLockGatedEvent.BRIDGE_ACTION, isLocked = isLocked)

    /**
     * OSC 52 clipboard writes from a remote PTY are strictly refused while App Lock
     * is active (`PA-407`).
     */
    fun allowsNativeTerminalClipboardWrite(isLocked: Boolean): Boolean = !isLocked

    /**
     * Native New Session / New Chat launcher (`PA-406`, mirroring iOS PA-393) must stay
     * hidden and strictly wiped from memory while App Lock is active.
     */
    fun allowsSessionLauncherPresentation(isLocked: Boolean): Boolean =
        allows(AppLockGatedEvent.MODAL_PRESENTATION, isLocked = isLocked)

    /**
     * Native Session Launcher metadata fetches and creation POSTs are strictly refused
     * while App Lock is active (`PA-406`).
     */
    fun allowsSessionLauncherNetworkActivity(isLocked: Boolean): Boolean = !isLocked

    /**
     * Native 120 Hz Agents Mission Control / Kanban (`PA-406`, mirroring iOS PA-393) must
     * stay hidden and strictly wiped from memory while App Lock is active.
     */
    fun allowsMissionControlPresentation(isLocked: Boolean): Boolean =
        allows(AppLockGatedEvent.MODAL_PRESENTATION, isLocked = isLocked)

    /**
     * Native Mission Control polling, stop/interrupt, and approval fetches are strictly
     * refused while App Lock is active (`PA-406`).
     */
    fun allowsMissionControlNetworkActivity(isLocked: Boolean): Boolean = !isLocked

    /**
     * Native Mission Control inline Allow / Deny decisions require explicit human action
     * and are strictly refused while App Lock is active (`PA-406`).
     */
    fun allowsMissionControlApprovalDecision(isLocked: Boolean): Boolean =
        allows(NativeChromeActionKind.APPROVAL_ALLOW, isLocked = isLocked)

    /**
     * Native 120 Hz Usage & Quota rings and detail sheet (`PA-406`, mirroring iOS PA-393)
     * must stay hidden and wiped from memory while App Lock is active.
     */
    fun allowsUsagePresentation(isLocked: Boolean): Boolean =
        allows(AppLockGatedEvent.MODAL_PRESENTATION, isLocked = isLocked)

    /**
     * Native Usage & Quota API fetches are strictly refused while App Lock is active (`PA-406`).
     */
    fun allowsUsageNetworkActivity(isLocked: Boolean): Boolean = !isLocked

    /**
     * Native PA-224 Pending Device Approval screen (`PA-415`, mirroring iOS PA-403) must stay
     * hidden and strictly wiped from memory while App Lock is active.
     */
    fun allowsDeviceApprovalPresentation(isLocked: Boolean): Boolean =
        allows(AppLockGatedEvent.MODAL_PRESENTATION, isLocked = isLocked)

    /**
     * PA-224 device lookup, approval, denial, and session revocation are strictly refused
     * while App Lock is active (`PA-415`).
     */
    fun allowsDeviceApprovalAction(isLocked: Boolean): Boolean = !isLocked

    /**
     * Native Fleet Admin Console (`PA-415`, mirroring iOS PA-403) must stay hidden and
     * strictly wiped from memory while App Lock is active.
     */
    fun allowsFleetAdminPresentation(isLocked: Boolean): Boolean =
        allows(AppLockGatedEvent.MODAL_PRESENTATION, isLocked = isLocked)

    /**
     * Native Fleet Admin host health, drain state, CLI catalog, and provider/MCP fetches are
     * strictly refused while App Lock is active (`PA-415`).
     */
    fun allowsFleetAdminNetworkActivity(isLocked: Boolean): Boolean = !isLocked

    /**
     * Native Fleet Admin destructive/state-changing actions (drain/restart, CLI install/update)
     * are strictly refused while App Lock is active (`PA-415`).
     */
    fun allowsFleetAdminMutation(isLocked: Boolean): Boolean = !isLocked

    /**
     * Zero-Secret Providers, Models & MCP Health Inspector (`PA-415`, mirroring iOS PA-403)
     * must stay hidden and strictly wiped from memory while App Lock is active.
     */
    fun allowsProvidersHealthPresentation(isLocked: Boolean): Boolean =
        allows(AppLockGatedEvent.MODAL_PRESENTATION, isLocked = isLocked)

    /**
     * Native Markdown Quick-Editor (`PA-414`, mirroring iOS PA-402) must stay hidden and
     * strictly clear unsaved drafts & conflict buffers from memory while App Lock is active.
     */
    fun allowsNoteEditorPresentation(isLocked: Boolean): Boolean =
        allows(AppLockGatedEvent.MODAL_PRESENTATION, isLocked = isLocked)

    /**
     * Native Markdown Quick-Editor saves (`PUT .../note`) are strictly refused while
     * App Lock is active (`PA-414`).
     */
    fun allowsNoteEditorMutation(isLocked: Boolean): Boolean = !isLocked

    /**
     * Personal Note Annotations (`PA-414`, mirroring iOS PA-402) must stay hidden and
     * strictly wiped from memory while App Lock is active.
     */
    fun allowsAnnotationsPresentation(isLocked: Boolean): Boolean =
        allows(AppLockGatedEvent.MODAL_PRESENTATION, isLocked = isLocked)

    /**
     * Personal Note Annotation mutations (`POST`/`PATCH`/`DELETE .../annotations`) are
     * strictly refused while App Lock is active (`PA-414`).
     */
    fun allowsAnnotationsMutation(isLocked: Boolean): Boolean = !isLocked

    /**
     * Knowledge Studio Import Triage Queue (`PA-414`, mirroring iOS PA-402) must stay
     * hidden and wiped from memory while App Lock is active.
     */
    fun allowsImportTriagePresentation(isLocked: Boolean): Boolean =
        allows(AppLockGatedEvent.MODAL_PRESENTATION, isLocked = isLocked)

    /**
     * Import Triage sync, batch updates, AI classify, and materialization calls are
     * strictly refused while App Lock is active (`PA-414`).
     */
    fun allowsImportTriageMutation(isLocked: Boolean): Boolean = !isLocked

    /**
     * Native Document Workspaces Browser & Artifact Viewer preview (`PA-414`, mirroring
     * iOS PA-402) must stay hidden, dismiss any active preview temp dir, and wipe memory on lock.
     */
    fun allowsDocWorkspacesPresentation(isLocked: Boolean): Boolean =
        allows(AppLockGatedEvent.MODAL_PRESENTATION, isLocked = isLocked)

    /**
     * Document Workspaces listing, search, preview, and download requests are strictly
     * refused while App Lock is active (`PA-414`).
     */
    fun allowsDocWorkspacesNetworkActivity(isLocked: Boolean): Boolean = !isLocked

    /**
     * Docked / modal Side-by-Side Workspace Inspector Split Pane (`PA-413`, mirroring iOS PA-401)
     * must stay hidden and wipe all session-scoped state (paired terminal, diffs, file previews)
     * while App Lock is active.
     */
    fun allowsWorkspaceInspectorPresentation(isLocked: Boolean): Boolean =
        allows(AppLockGatedEvent.MODAL_PRESENTATION, isLocked = isLocked)

    /**
     * Native Git Worktree Manager (`PA-413`, mirroring iOS PA-401) must stay hidden and wipe
     * repository lists, pending confirmations, and remote-branch offers while App Lock is active.
     */
    fun allowsWorktreeManagerPresentation(isLocked: Boolean): Boolean =
        allows(AppLockGatedEvent.MODAL_PRESENTATION, isLocked = isLocked)

    /**
     * Native Git Worktree Manager inventory fetches (`GET /api/workspaces`, `/api/projects`)
     * are strictly refused while App Lock is active (`PA-413`).
     */
    fun allowsWorktreeNetworkActivity(isLocked: Boolean): Boolean = !isLocked

    /**
     * Native Git Worktree create, local delete, and remote-branch delete mutations are strictly
     * refused while App Lock is active (`PA-413`).
     */
    fun allowsWorktreeMutation(isLocked: Boolean): Boolean = !isLocked

    /**
     * Native 60 fps Shared Browser Live Viewer (`PA-412`, mirroring iOS PA-400) must stay
     * hidden and immediately zero/wipe its strictly in-memory frame buffer while App Lock is active.
     */
    fun allowsNativeBrowserPresentation(isLocked: Boolean): Boolean =
        allows(AppLockGatedEvent.MODAL_PRESENTATION, isLocked = isLocked)

    /**
     * Native Shared Browser REST & WebSocket network activity (list, start/stop, screencast WS,
     * reconnect) is strictly refused while App Lock is active (`PA-412`).
     */
    fun allowsNativeBrowserNetworkActivity(isLocked: Boolean): Boolean = !isLocked

    /**
     * Explicit manual user input forwarding (taps, drags, scrolling, typing, navigation)
     * to the shared browser is strictly refused while App Lock is active (`PA-412`).
     */
    fun allowsNativeBrowserInput(isLocked: Boolean): Boolean =
        allows(AppLockGatedEvent.BRIDGE_ACTION, isLocked = isLocked)

    /**
     * Resolving a `browser_help_request` ("Done — Hand Back to Agent" / Cancel) requires explicit
     * human confirmation and is strictly refused while App Lock is active (`PA-412`).
     */
    fun allowsNativeBrowserHelpResolution(isLocked: Boolean): Boolean =
        allows(AppLockGatedEvent.BRIDGE_ACTION, isLocked = isLocked)

    /**
     * Unified 120 Hz Native Global Search (`PA-411`, mirroring iOS `PA-399`) must stay hidden and
     * immediately wipe all queries and result snippets from memory while App Lock is active.
     */
    fun allowsGlobalSearchPresentation(isLocked: Boolean): Boolean =
        allows(AppLockGatedEvent.MODAL_PRESENTATION, isLocked = isLocked)

    /**
     * Global Search network requests (`/api/transcripts/search*`, `/api/notes/search`,
     * `/api/hub/{transcripts,notes}/search`) are strictly refused while App Lock is active (`PA-411`).
     */
    fun allowsGlobalSearchNetworkActivity(isLocked: Boolean): Boolean = !isLocked

    /**
     * Native multi-page PDF + Jetpack Ink annotator (`PA-382`, mirroring iOS `PA-355`) must stay
     * hidden, close its in-memory `PdfRenderer` document (zeroing PDF bytes), cancel wet strokes,
     * and wipe all stroke state from memory whenever App Lock is active.
     */
    fun allowsPdfAnnotatorPresentation(isLocked: Boolean): Boolean =
        allows(AppLockGatedEvent.MODAL_PRESENTATION, isLocked = isLocked)

    /**
     * Native PDF download and Notes annotation sidecar / ink notebook page reads are strictly
     * refused while App Lock is active (`PA-382`).
     */
    fun allowsPdfAnnotatorNetworkActivity(isLocked: Boolean): Boolean = !isLocked

    /**
     * Native PDF ink drawing, erasing, undo/redo, and sidecar persistence (`PUT .../notebooks/page`,
     * `POST/PATCH/DELETE .../annotations`) are strictly refused while App Lock is active (`PA-382`).
     */
    fun allowsPdfAnnotatorMutation(isLocked: Boolean): Boolean = !isLocked
}
