package com.shifamily.pocketagent.core

import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull

/** High-level source displayed inside the Android Picture-in-Picture mini-monitor (`PA-385`). */
enum class PiPStatusSourceKind(val wireValue: String) {
    IDLE("idle"),
    AGENT("agent"),
    CI("ci");

    companion object {
        fun fromWire(value: String?): PiPStatusSourceKind? =
            entries.firstOrNull { it.wireValue == value }
    }
}

/** Closed lifecycle phase for the Android PiP status mini-monitor. */
enum class PiPStatusPhase(val wireValue: String) {
    IDLE("idle"),
    RUNNING("running"),
    WAITING_APPROVAL("waiting_approval"),
    PASSED("passed"),
    FAILED("failed");

    companion object {
        fun fromWire(value: String?): PiPStatusPhase? =
            entries.firstOrNull { it.wireValue == value }
    }
}

/** Visual accent tone used when rendering the compact Compose PiP status card. */
enum class PiPStatusTone {
    RUNNING,
    APPROVAL,
    PASSED,
    FAILED,
    NEUTRAL,
}

/** Render mode enforcing strict neutral redaction whenever locked, logged out, or idle. */
enum class PiPStatusRenderMode {
    ACTIVE,
    REDACTED_LOCKED,
    REDACTED_LOGGED_OUT,
    REDACTED_IDLE,
}

/**
 * Strictly closed enum of Android PiP `RemoteAction` buttons (`PA-385`).
 *
 * Security invariant: PiP RemoteActions may **ONLY** open Agents or toggle Voice —
 * **NEVER** Allow or Deny approvals (zero unattended/background approval bypasses).
 */
enum class PiPRemoteActionKind(val wireValue: String) {
    OPEN_AGENTS("open_agents"),
    TOGGLE_VOICE("toggle_voice"),
}

/** Pure-JVM descriptor for an Android PiP `RemoteAction` button. */
data class PiPRemoteActionSpec(
    val kind: PiPRemoteActionKind,
    val label: String,
    val contentDescription: String,
    val isVoiceActive: Boolean = false,
    val isVoiceMuted: Boolean = false,
)

/** Resolved effect of invoking a PiP `RemoteAction`, enforcing App Lock and auth checks. */
sealed class PiPRemoteActionEffect {
    data object Deny : PiPRemoteActionEffect()
    data class OpenAgentsRoute(val hashRoute: String) : PiPRemoteActionEffect()
    data object OpenVoiceMode : PiPRemoteActionEffect()
    data class DispatchChromeAction(val payload: NativeChromeActionPayload) : PiPRemoteActionEffect()
}

/** Hard bounds and strict key allowlists for PiP bridge messages (`PA-385`). */
object PiPStatusLimits {
    const val MAX_COUNT: Int = 999
    const val ASPECT_RATIO_NUMERATOR: Int = 16
    const val ASPECT_RATIO_DENOMINATOR: Int = 9

    val ALLOWED_TOGGLE_KEYS: Set<String> = setOf(
        "type",
        "active",
    )

    val ALLOWED_SYNC_KEYS: Set<String> = setOf(
        "type",
        "activeKind",
        "agentKind",
        "phase",
        "pendingApprovals",
        "runningAgents",
        "ciPhase",
        "startedAtEpochSec",
    )
}

/**
 * Strictly privacy-minimal bridge payload for `syncPiPStatus`.
 *
 * Carries **only** closed enums, bounded counts (`0..999`), and Unix epoch start seconds —
 * never prompts, shell commands, session titles, repo/branch names, diffs, or transcripts.
 */
data class PiPStatusSyncPayload(
    val activeKind: PiPStatusSourceKind = PiPStatusSourceKind.IDLE,
    val agentKind: NativeApprovalAgentKind = NativeApprovalAgentKind.CODING,
    val phase: PiPStatusPhase = PiPStatusPhase.IDLE,
    val pendingApprovals: Int = 0,
    val runningAgents: Int = 0,
    val ciPhase: PiPStatusPhase? = null,
    val startedAtEpochSec: Long? = null,
) {
    val boundedPendingApprovals: Int
        get() = pendingApprovals.coerceIn(0, PiPStatusLimits.MAX_COUNT)

    val boundedRunningAgents: Int
        get() = runningAgents.coerceIn(0, PiPStatusLimits.MAX_COUNT)

    val sanitizedStartedAtEpochSec: Long?
        get() = startedAtEpochSec?.takeIf { it >= 0L }

    /** True when there is active work, pending approvals, or reportable CI status to monitor. */
    val hasMonitorableActivity: Boolean
        get() {
            if (boundedPendingApprovals > 0 || boundedRunningAgents > 0) return true
            if (activeKind == PiPStatusSourceKind.CI &&
                (phase == PiPStatusPhase.RUNNING || phase == PiPStatusPhase.FAILED || phase == PiPStatusPhase.PASSED)
            ) {
                return true
            }
            val ci = ciPhase
            if (ci == PiPStatusPhase.RUNNING || ci == PiPStatusPhase.FAILED || ci == PiPStatusPhase.PASSED) {
                return true
            }
            return false
        }

    companion object {
        val IDLE = PiPStatusSyncPayload()
    }
}

/** Strict allowlist validator rejecting any free-text or sensitive field on PiP bridge messages. */
object PiPStatusValidator {
    fun decodeToggle(obj: JsonObject): Boolean {
        for (key in obj.keys) {
            if (key !in PiPStatusLimits.ALLOWED_TOGGLE_KEYS) {
                throw BridgeMessageError.DisallowedField(key)
            }
        }
        val activePrim = obj["active"] as? JsonPrimitive
            ?: throw BridgeMessageError.InvalidField("active")
        if (activePrim.isString) throw BridgeMessageError.InvalidField("active")
        return activePrim.booleanOrNull ?: throw BridgeMessageError.InvalidField("active")
    }

    fun decodeSync(obj: JsonObject): PiPStatusSyncPayload {
        for (key in obj.keys) {
            if (key !in PiPStatusLimits.ALLOWED_SYNC_KEYS) {
                throw BridgeMessageError.DisallowedField(key)
            }
        }

        val activeKind = PiPStatusSourceKind.fromWire(obj.requireString("activeKind"))
            ?: throw BridgeMessageError.InvalidField("activeKind")

        val agentKind = when (val rawAgent = obj["agentKind"]) {
            null, is JsonNull -> NativeApprovalAgentKind.CODING
            is JsonPrimitive -> {
                if (!rawAgent.isString) throw BridgeMessageError.InvalidField("agentKind")
                NativeApprovalAgentKind.fromWire(rawAgent.contentOrNull.orEmpty())
                    ?: throw BridgeMessageError.InvalidField("agentKind")
            }

            else -> throw BridgeMessageError.InvalidField("agentKind")
        }

        val phase = PiPStatusPhase.fromWire(obj.requireString("phase"))
            ?: throw BridgeMessageError.InvalidField("phase")

        val pendingApprovals = obj.requireBoundedInt(
            field = "pendingApprovals",
            min = 0,
            max = PiPStatusLimits.MAX_COUNT,
        )
        val runningAgents = obj.requireBoundedInt(
            field = "runningAgents",
            min = 0,
            max = PiPStatusLimits.MAX_COUNT,
        )

        val ciPhase = when (val rawCi = obj["ciPhase"]) {
            null, is JsonNull -> null
            is JsonPrimitive -> {
                if (!rawCi.isString) throw BridgeMessageError.InvalidField("ciPhase")
                val parsed = PiPStatusPhase.fromWire(rawCi.contentOrNull)
                    ?: throw BridgeMessageError.InvalidField("ciPhase")
                when (parsed) {
                    PiPStatusPhase.RUNNING,
                    PiPStatusPhase.FAILED,
                    PiPStatusPhase.PASSED,
                    -> parsed

                    PiPStatusPhase.IDLE -> null
                    PiPStatusPhase.WAITING_APPROVAL -> throw BridgeMessageError.InvalidField("ciPhase")
                }
            }

            else -> throw BridgeMessageError.InvalidField("ciPhase")
        }

        val startedAtEpochSec = when (val rawStarted = obj["startedAtEpochSec"]) {
            null, is JsonNull -> null
            is JsonPrimitive -> {
                if (rawStarted.isString) throw BridgeMessageError.InvalidField("startedAtEpochSec")
                val d = rawStarted.doubleOrNull
                    ?: throw BridgeMessageError.InvalidField("startedAtEpochSec")
                if (!d.isFinite() || d < 0.0 || d != d.toLong().toDouble()) {
                    throw BridgeMessageError.InvalidField("startedAtEpochSec")
                }
                d.toLong()
            }

            else -> throw BridgeMessageError.InvalidField("startedAtEpochSec")
        }

        return PiPStatusSyncPayload(
            activeKind = activeKind,
            agentKind = agentKind,
            phase = phase,
            pendingApprovals = pendingApprovals,
            runningAgents = runningAgents,
            ciPhase = ciPhase,
            startedAtEpochSec = startedAtEpochSec,
        )
    }

    private fun JsonObject.requireString(field: String): String {
        val prim = this[field] as? JsonPrimitive ?: throw BridgeMessageError.InvalidField(field)
        if (!prim.isString) throw BridgeMessageError.InvalidField(field)
        return prim.contentOrNull ?: throw BridgeMessageError.InvalidField(field)
    }

    private fun JsonObject.requireBoundedInt(field: String, min: Int, max: Int): Int {
        val prim = this[field] as? JsonPrimitive ?: throw BridgeMessageError.InvalidField(field)
        if (prim.isString) throw BridgeMessageError.InvalidField(field)
        val d = prim.doubleOrNull ?: throw BridgeMessageError.InvalidField(field)
        if (!d.isFinite() || d != d.toInt().toDouble()) throw BridgeMessageError.InvalidField(field)
        val value = d.toInt()
        if (value < min || value > max) throw BridgeMessageError.InvalidField(field)
        return value
    }
}

/**
 * Strictly fixed-template render snapshot for `PiPStatusScreen`.
 * Contains only generic labels and integer counts — zero commands, prompts, or transcripts.
 */
data class PiPStatusDisplaySnapshot(
    val renderMode: PiPStatusRenderMode,
    val headline: String,
    val subtitle: String,
    val tone: PiPStatusTone,
    val runningAgents: Int,
    val pendingApprovals: Int,
    val badgeCount: Int,
    val ciBadgeLabel: String? = null,
    val voiceStatusLabel: String? = null,
) {
    val isRedacted: Boolean
        get() = renderMode != PiPStatusRenderMode.ACTIVE
}

/** Formats strictly fixed generic labels for the Android PiP compact status card. */
object PiPStatusFormatter {
    fun formatElapsed(seconds: Long): String {
        val clamped = seconds.coerceAtLeast(0L)
        if (clamped < 60L) {
            return "${clamped}s"
        }
        val hours = clamped / 3600L
        val minutes = (clamped % 3600L) / 60L
        val remSeconds = clamped % 60L
        return if (hours > 0L) {
            val minPadded = minutes.toString().padStart(2, '0')
            "${hours}h ${minPadded}m"
        } else {
            "${minutes}m ${remSeconds}s"
        }
    }

    fun ciLabel(phase: PiPStatusPhase): String? = when (phase) {
        PiPStatusPhase.RUNNING -> "CI Build · Running"
        PiPStatusPhase.FAILED -> "CI Build · Failed"
        PiPStatusPhase.PASSED -> "CI Build · Passed"
        PiPStatusPhase.IDLE,
        PiPStatusPhase.WAITING_APPROVAL,
        -> null
    }

    fun redactedSnapshot(mode: PiPStatusRenderMode): PiPStatusDisplaySnapshot {
        val subtitle = when (mode) {
            PiPStatusRenderMode.REDACTED_LOCKED -> "Locked"
            PiPStatusRenderMode.REDACTED_LOGGED_OUT -> "Signed out"
            PiPStatusRenderMode.REDACTED_IDLE,
            PiPStatusRenderMode.ACTIVE,
            -> "Idle"
        }
        return PiPStatusDisplaySnapshot(
            renderMode = if (mode == PiPStatusRenderMode.ACTIVE) PiPStatusRenderMode.REDACTED_IDLE else mode,
            headline = "PocketAgent",
            subtitle = subtitle,
            tone = PiPStatusTone.NEUTRAL,
            runningAgents = 0,
            pendingApprovals = 0,
            badgeCount = 0,
            ciBadgeLabel = null,
            voiceStatusLabel = null,
        )
    }

    /** Produces a strictly generic, counts-only snapshot, or `null` when idle. */
    fun activeSnapshot(
        payload: PiPStatusSyncPayload,
        nowEpochSec: Long,
        isVoiceActive: Boolean = false,
        isVoiceMuted: Boolean = false,
    ): PiPStatusDisplaySnapshot? {
        val running = payload.boundedRunningAgents
        val approvals = payload.boundedPendingApprovals
        val voiceLabel = when {
            !isVoiceActive -> null
            isVoiceMuted -> "Voice muted"
            else -> "Voice live"
        }
        val ciShort = payload.ciPhase?.let { ciLabel(it) }

        // Priority 1: Pending approval always surfaces immediately.
        if (approvals > 0 || payload.phase == PiPStatusPhase.WAITING_APPROVAL) {
            val count = maxOf(1, approvals)
            val subtitle = if (count == 1) "1 approval waiting" else "$count approvals waiting"
            return PiPStatusDisplaySnapshot(
                renderMode = PiPStatusRenderMode.ACTIVE,
                headline = "Approval Needed",
                subtitle = subtitle,
                tone = PiPStatusTone.APPROVAL,
                runningAgents = running,
                pendingApprovals = count,
                badgeCount = count,
                ciBadgeLabel = ciShort,
                voiceStatusLabel = voiceLabel,
            )
        }

        // Priority 2: Active running agent(s) with optional elapsed duration.
        if (running > 0 || (payload.activeKind == PiPStatusSourceKind.AGENT && payload.phase == PiPStatusPhase.RUNNING)) {
            val agentPrefix = payload.agentKind.shortLabel
            val started = payload.sanitizedStartedAtEpochSec
            val headline = if (started != null && nowEpochSec >= started) {
                "$agentPrefix · Running ${formatElapsed(nowEpochSec - started)}"
            } else {
                "$agentPrefix · Running"
            }
            val effectiveRunning = maxOf(1, running)
            val subtitle = when {
                ciShort != null -> ciShort
                effectiveRunning > 1 -> "$effectiveRunning agents running"
                else -> "PocketAgent · Active"
            }
            return PiPStatusDisplaySnapshot(
                renderMode = PiPStatusRenderMode.ACTIVE,
                headline = headline,
                subtitle = subtitle,
                tone = PiPStatusTone.RUNNING,
                runningAgents = effectiveRunning,
                pendingApprovals = 0,
                badgeCount = effectiveRunning,
                ciBadgeLabel = ciShort,
                voiceStatusLabel = voiceLabel,
            )
        }

        // Priority 3: CI build status (Running / Failed / Passed).
        val effectiveCi = payload.ciPhase
            ?: if (payload.activeKind == PiPStatusSourceKind.CI) payload.phase else null
        if (effectiveCi != null) {
            val ciHeadline = ciLabel(effectiveCi)
            if (ciHeadline != null) {
                val tone = when (effectiveCi) {
                    PiPStatusPhase.FAILED -> PiPStatusTone.FAILED
                    PiPStatusPhase.PASSED -> PiPStatusTone.PASSED
                    else -> PiPStatusTone.RUNNING
                }
                return PiPStatusDisplaySnapshot(
                    renderMode = PiPStatusRenderMode.ACTIVE,
                    headline = ciHeadline,
                    subtitle = "PocketAgent · CI Watch",
                    tone = tone,
                    runningAgents = 0,
                    pendingApprovals = 0,
                    badgeCount = if (effectiveCi == PiPStatusPhase.FAILED) 1 else 0,
                    ciBadgeLabel = ciHeadline,
                    voiceStatusLabel = voiceLabel,
                )
            }
        }

        return null
    }
}

/**
 * Pure-JVM state machine governing Android Picture-in-Picture entry, exit, RemoteActions,
 * and immediate fail-closed redaction on idle, App Lock, logout, or server switch (`PA-385`).
 */
data class PiPStatusStateMachine(
    val status: PiPStatusSyncPayload = PiPStatusSyncPayload.IDLE,
    val isSupported: Boolean = true,
    val isAuthenticated: Boolean = false,
    val isLocked: Boolean = false,
    val isAppLockEnabled: Boolean = false,
    val hasExternalActivityLease: Boolean = false,
    val isInPictureInPictureMode: Boolean = false,
    val isExplicitlyOptedIn: Boolean = false,
    val isVoiceActive: Boolean = false,
    val isVoiceMuted: Boolean = false,
    val voiceModeSupportsMute: Boolean = true,
    val isHub: Boolean = false,
) {
    /** True when PiP may be entered explicitly (unlocked, authenticated, supported, active work). */
    val canEnterPiP: Boolean
        get() = isSupported &&
            isAuthenticated &&
            AppLockPolicy.allowsPiPMonitor(isLocked = isLocked) &&
            status.hasMonitorableActivity

    /**
     * True when Android may auto-enter PiP on genuine user-initiated leave gestures
     * (`PictureInPictureParams.Builder.setAutoEnterEnabled(true)` on API 31+).
     *
     * CRITICAL invariants:
     * - Disabled whenever App Lock is enabled (or locked) so leaving the app always engages
     *   `FLAG_SECURE` + Recents redaction + App Lock instead of keeping the Activity started
     *   in PiP and bypassing background locking.
     * - Disabled whenever an app-initiated external activity lease (`ExpectedExternalActivity`)
     *   is in flight (Document Scanner, SAF Save As, WebView file chooser, Custom Tabs,
     *   permission prompts, camera/photo picker) so opening our own screens never drops the
     *   app into PiP.
     */
    val canAutoEnterOnUserLeave: Boolean
        get() = canEnterPiP && !isAppLockEnabled && !hasExternalActivityLease

    /**
     * True when the Activity is currently in PiP mode and MUST immediately exit PiP
     * (because work became idle, App Lock engaged, user logged out, or PiP became unsupported).
     */
    val shouldExitPiP: Boolean
        get() = isInPictureInPictureMode && !canEnterPiP

    /** Current render mode for `PiPStatusScreen` (fail-closed redaction while locked/logged out/idle). */
    val renderMode: PiPStatusRenderMode
        get() = when {
            isLocked -> PiPStatusRenderMode.REDACTED_LOCKED
            !isAuthenticated -> PiPStatusRenderMode.REDACTED_LOGGED_OUT
            !status.hasMonitorableActivity -> PiPStatusRenderMode.REDACTED_IDLE
            else -> PiPStatusRenderMode.ACTIVE
        }

    /** Whether PiP is actively displaying unredacted live counts. */
    val isActivelyPresentingCounts: Boolean
        get() = isInPictureInPictureMode && renderMode == PiPStatusRenderMode.ACTIVE

    /** Strictly generic `PictureInPictureParams.title` / `subtitle` (never leaks user data). */
    val systemPiPTitle: String
        get() = "PocketAgent"

    fun systemPiPSubtitle(nowEpochSec: Long): String =
        displaySnapshot(nowEpochSec).let { snap ->
            if (snap.isRedacted) snap.subtitle else snap.headline
        }

    /** Produces the live or redacted snapshot guaranteed safe for PiP rendering at [nowEpochSec]. */
    fun displaySnapshot(nowEpochSec: Long): PiPStatusDisplaySnapshot {
        val mode = renderMode
        if (mode != PiPStatusRenderMode.ACTIVE) {
            return PiPStatusFormatter.redactedSnapshot(mode)
        }
        return PiPStatusFormatter.activeSnapshot(
            payload = status,
            nowEpochSec = nowEpochSec,
            isVoiceActive = isVoiceActive,
            isVoiceMuted = isVoiceMuted,
        ) ?: PiPStatusFormatter.redactedSnapshot(PiPStatusRenderMode.REDACTED_IDLE)
    }

    /**
     * Builds the strictly non-approving PiP `RemoteAction` list.
     * Returns an empty list whenever locked, logged out, or idle; otherwise exposes ONLY
     * `Open Agents` and `Toggle Voice` — NEVER `Allow` or `Deny`.
     */
    fun remoteActions(): List<PiPRemoteActionSpec> {
        if (renderMode != PiPStatusRenderMode.ACTIVE) return emptyList()
        val voiceLabel = when {
            !isVoiceActive -> "Start Voice"
            !voiceModeSupportsMute -> "Stop Voice"
            isVoiceMuted -> "Unmute Voice"
            else -> "Mute Voice"
        }
        return listOf(
            PiPRemoteActionSpec(
                kind = PiPRemoteActionKind.OPEN_AGENTS,
                label = "Open Agents",
                contentDescription = "Open PocketAgent Agents view",
            ),
            PiPRemoteActionSpec(
                kind = PiPRemoteActionKind.TOGGLE_VOICE,
                label = voiceLabel,
                contentDescription = voiceLabel,
                isVoiceActive = isVoiceActive,
                isVoiceMuted = isVoiceMuted,
            ),
        )
    }

    /** Resolves an incoming PiP `RemoteAction` click with strict App Lock and auth gating. */
    fun resolveRemoteAction(kind: PiPRemoteActionKind): PiPRemoteActionEffect {
        if (isLocked || !isAuthenticated || !AppLockPolicy.allowsPiPMonitor(isLocked = isLocked)) {
            return PiPRemoteActionEffect.Deny
        }
        return when (kind) {
            PiPRemoteActionKind.OPEN_AGENTS -> PiPRemoteActionEffect.OpenAgentsRoute(
                hashRoute = if (isHub) "#/hub/agents" else "#/agents",
            )

            PiPRemoteActionKind.TOGGLE_VOICE -> when {
                isVoiceActive && voiceModeSupportsMute -> PiPRemoteActionEffect.DispatchChromeAction(
                    NativeChromeActionPayload(
                        action = NativeChromeActionKind.VOICE_TOGGLE_MUTE,
                        source = NativeChromeActionSource.VOICE_HUD,
                    ),
                )

                isVoiceActive && !voiceModeSupportsMute -> PiPRemoteActionEffect.DispatchChromeAction(
                    NativeChromeActionPayload(
                        action = NativeChromeActionKind.VOICE_STOP,
                        source = NativeChromeActionSource.VOICE_HUD,
                    ),
                )

                else -> PiPRemoteActionEffect.OpenVoiceMode
            }
        }
    }

    fun withSupported(supported: Boolean): PiPStatusStateMachine =
        copy(
            isSupported = supported,
            isExplicitlyOptedIn = if (supported) isExplicitlyOptedIn else false,
        )

    /** Locking immediately clears opt-in and redacts PiP so counts vanish and PiP exits. */
    fun withLocked(locked: Boolean): PiPStatusStateMachine =
        if (locked) {
            copy(
                isLocked = true,
                isExplicitlyOptedIn = false,
                isVoiceActive = false,
                isVoiceMuted = false,
            )
        } else {
            copy(isLocked = false)
        }

    fun withAppLockEnabled(enabled: Boolean): PiPStatusStateMachine =
        copy(isAppLockEnabled = enabled)

    /**
     * Tracks whether an app-initiated external activity lease (`ExpectedExternalActivity`) is
     * currently in flight, suppressing `setAutoEnterEnabled` until the activity finishes.
     */
    fun withExternalActivityLease(active: Boolean): PiPStatusStateMachine =
        copy(hasExternalActivityLease = active)

    /** Logging out clears all active status counts, voice indicators, and exits PiP. */
    fun withAuthenticated(authenticated: Boolean): PiPStatusStateMachine =
        if (authenticated) {
            copy(isAuthenticated = true)
        } else {
            copy(
                isAuthenticated = false,
                status = PiPStatusSyncPayload.IDLE,
                isExplicitlyOptedIn = false,
                isVoiceActive = false,
                isVoiceMuted = false,
            )
        }

    fun withInPictureInPictureMode(inPiP: Boolean): PiPStatusStateMachine =
        copy(
            isInPictureInPictureMode = inPiP,
            isExplicitlyOptedIn = if (inPiP) isExplicitlyOptedIn else false,
        )

    /**
     * Handles an explicit opt-in or opt-out request (`setPiPMonitor(active)` or LiveStatusPill).
     * Returns `(nextState, shouldEnterPiPNow)`.
     */
    fun withExplicitOptIn(active: Boolean): Pair<PiPStatusStateMachine, Boolean> {
        if (!active) {
            return copy(isExplicitlyOptedIn = false) to false
        }
        if (!canEnterPiP) {
            return copy(isExplicitlyOptedIn = false) to false
        }
        return copy(isExplicitlyOptedIn = true) to true
    }

    fun applyStatus(payload: PiPStatusSyncPayload): PiPStatusStateMachine =
        copy(
            status = payload,
            isExplicitlyOptedIn = if (payload.hasMonitorableActivity) isExplicitlyOptedIn else false,
        )

    /** Merges aggregate counts from `syncNavState` so PiP stays accurate across every web route. */
    fun applyNavCounts(
        runningAgents: Int,
        pendingApprovals: Int,
        isHub: Boolean,
        nowEpochSec: Long,
    ): PiPStatusStateMachine {
        val clampedRunning = runningAgents.coerceIn(0, PiPStatusLimits.MAX_COUNT)
        val clampedApprovals = pendingApprovals.coerceIn(0, PiPStatusLimits.MAX_COUNT)
        val nextKind: PiPStatusSourceKind
        val nextPhase: PiPStatusPhase
        val nextStarted: Long?

        when {
            clampedApprovals > 0 -> {
                nextKind = PiPStatusSourceKind.AGENT
                nextPhase = PiPStatusPhase.WAITING_APPROVAL
                nextStarted = status.sanitizedStartedAtEpochSec
            }

            clampedRunning > 0 -> {
                nextKind = PiPStatusSourceKind.AGENT
                nextPhase = PiPStatusPhase.RUNNING
                nextStarted = status.sanitizedStartedAtEpochSec ?: nowEpochSec.coerceAtLeast(0L)
            }

            status.ciPhase != null -> {
                nextKind = PiPStatusSourceKind.CI
                nextPhase = status.ciPhase
                nextStarted = null
            }

            else -> {
                nextKind = PiPStatusSourceKind.IDLE
                nextPhase = PiPStatusPhase.IDLE
                nextStarted = null
            }
        }

        val merged = PiPStatusSyncPayload(
            activeKind = nextKind,
            agentKind = status.agentKind,
            phase = nextPhase,
            pendingApprovals = clampedApprovals,
            runningAgents = clampedRunning,
            ciPhase = status.ciPhase,
            startedAtEpochSec = nextStarted,
        )
        return copy(isHub = isHub).applyStatus(merged)
    }

    /**
     * Merges a counts-only [WidgetSummarySnapshot] (e.g., from background/SSE refresh)
     * while honoring fail-closed lock and sign-out redaction.
     */
    fun applyWidgetSummarySnapshot(
        snapshot: WidgetSummarySnapshot,
        nowEpochSec: Long,
    ): PiPStatusStateMachine {
        return when (snapshot.reachability) {
            WidgetReachability.LOCKED -> withLocked(true)
            WidgetReachability.UNAUTHENTICATED,
            WidgetReachability.UNCONFIGURED,
            -> withAuthenticated(false)

            WidgetReachability.OFFLINE -> {
                // Preserve existing live state on transient offline poll failures without inventing counts.
                this
            }

            WidgetReachability.ONLINE,
            WidgetReachability.DEGRADED,
            -> {
                val inferredAgentKind = when {
                    snapshot.activePocketAgents > 0 && snapshot.activeCodingAgents == 0 ->
                        NativeApprovalAgentKind.POCKET

                    snapshot.activeCodingAgents > 0 ->
                        NativeApprovalAgentKind.CODING

                    else -> status.agentKind
                }
                copy(
                    status = status.copy(agentKind = inferredAgentKind),
                    isAuthenticated = true,
                ).applyNavCounts(
                    runningAgents = snapshot.activeAgents,
                    pendingApprovals = snapshot.pendingApprovals,
                    isHub = snapshot.serverKind == ServerKind.HUB,
                    nowEpochSec = nowEpochSec,
                )
            }
        }
    }

    fun applyVoiceState(
        active: Boolean,
        muted: Boolean,
        supportsMute: Boolean,
    ): PiPStatusStateMachine = copy(
        isVoiceActive = active && !isLocked && isAuthenticated,
        isVoiceMuted = active && muted && !isLocked && isAuthenticated,
        voiceModeSupportsMute = supportsMute,
    )

    fun resetOnServerSwitchOrDelete(): PiPStatusStateMachine = copy(
        status = PiPStatusSyncPayload.IDLE,
        isAuthenticated = false,
        isExplicitlyOptedIn = false,
        isVoiceActive = false,
        isVoiceMuted = false,
    )
}
