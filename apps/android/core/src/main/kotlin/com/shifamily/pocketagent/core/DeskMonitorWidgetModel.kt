package com.shifamily.pocketagent.core

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

// ---- Docked / Hub-Mode / Lock-Screen Desk Monitor Model (PA-386, Pure-JVM) ----

/**
 * Primary operational alert state rendered by `PocketAgentDeskMonitorWidget` (Glance)
 * and `PocketAgentDeskMonitorDreamService` (Android Dock / Charging-Stand Screen Saver).
 *
 * Priority order when unlocked & reachable:
 * 1. [APPROVAL_NEEDED] (`pendingApprovals > 0`) — highest-urgency human gate
 * 2. [CI_FAILED] (`ciStatusKnown && ciFailedCount > 0`) — failed CI build needs triage
 * 3. [RUNNING] (`activeAgents > 0 || (ciStatusKnown && ciRunningCount > 0)`) — fleet working
 * 4. [IDLE] — online and quiet
 */
@Serializable
enum class DeskMonitorState(
    val wireValue: String,
    val badgeTitle: String,
    val icon: DeskMonitorIcon,
    val semanticTone: DeskMonitorColorTone,
    val isRestricted: Boolean,
) {
    @SerialName("approval-needed")
    APPROVAL_NEEDED(
        wireValue = "approval-needed",
        badgeTitle = "APPROVAL",
        icon = DeskMonitorIcon.APPROVAL_ALERT,
        semanticTone = DeskMonitorColorTone.AMBER,
        isRestricted = false,
    ),

    @SerialName("ci-failed")
    CI_FAILED(
        wireValue = "ci-failed",
        badgeTitle = "CI FAILED",
        icon = DeskMonitorIcon.CI_FAIL,
        semanticTone = DeskMonitorColorTone.RED,
        isRestricted = false,
    ),

    @SerialName("running")
    RUNNING(
        wireValue = "running",
        badgeTitle = "RUNNING",
        icon = DeskMonitorIcon.RUNNING,
        semanticTone = DeskMonitorColorTone.BLUE,
        isRestricted = false,
    ),

    @SerialName("idle")
    IDLE(
        wireValue = "idle",
        badgeTitle = "IDLE",
        icon = DeskMonitorIcon.IDLE,
        semanticTone = DeskMonitorColorTone.GREEN,
        isRestricted = false,
    ),

    @SerialName("offline")
    OFFLINE(
        wireValue = "offline",
        badgeTitle = "OFFLINE",
        icon = DeskMonitorIcon.OFFLINE,
        semanticTone = DeskMonitorColorTone.RED,
        isRestricted = false,
    ),

    @SerialName("locked")
    LOCKED(
        wireValue = "locked",
        badgeTitle = "LOCKED",
        icon = DeskMonitorIcon.LOCKED,
        semanticTone = DeskMonitorColorTone.NEUTRAL,
        isRestricted = true,
    ),

    @SerialName("unauthenticated")
    UNAUTHENTICATED(
        wireValue = "unauthenticated",
        badgeTitle = "SIGN IN",
        icon = DeskMonitorIcon.SIGN_IN,
        semanticTone = DeskMonitorColorTone.NEUTRAL,
        isRestricted = true,
    ),

    @SerialName("unconfigured")
    UNCONFIGURED(
        wireValue = "unconfigured",
        badgeTitle = "SETUP",
        icon = DeskMonitorIcon.SETUP,
        semanticTone = DeskMonitorColorTone.NEUTRAL,
        isRestricted = true,
    ),
}

/** Distinct icon identity per desk-monitor state so dim/night rendering never relies on color alone. */
@Serializable
enum class DeskMonitorIcon {
    APPROVAL_ALERT,
    CI_FAIL,
    CI_RUNNING,
    CI_PASS,
    CI_IDLE,
    RUNNING,
    IDLE,
    OFFLINE,
    LOCKED,
    SIGN_IN,
    SETUP,
}

@Serializable
enum class DeskMonitorColorTone {
    AMBER,
    RED,
    BLUE,
    GREEN,
    NEUTRAL,
}

/** CI build pass/fail/running badge derived strictly from counts-only [WidgetSummarySnapshot]. */
sealed class DeskMonitorCIBadgeState {
    data object Hidden : DeskMonitorCIBadgeState()
    data class Failed(val count: Int) : DeskMonitorCIBadgeState()
    data class Running(val count: Int) : DeskMonitorCIBadgeState()
    data class Passed(val count: Int) : DeskMonitorCIBadgeState()
    data object Idle : DeskMonitorCIBadgeState()

    val isVisible: Boolean
        get() = this != Hidden

    val isFailure: Boolean
        get() = this is Failed

    val isPass: Boolean
        get() = this is Passed

    val icon: DeskMonitorIcon?
        get() = when (this) {
            Hidden -> null
            is Failed -> DeskMonitorIcon.CI_FAIL
            is Running -> DeskMonitorIcon.CI_RUNNING
            is Passed -> DeskMonitorIcon.CI_PASS
            Idle -> DeskMonitorIcon.CI_IDLE
        }

    val shortLabel: String
        get() = when (this) {
            Hidden -> ""
            is Failed -> if (count == 1) "CI FAIL" else "CI $count FAIL"
            is Running -> if (count == 1) "CI RUN" else "CI $count RUN"
            is Passed -> if (count == 1) "CI PASS" else "CI $count PASS"
            Idle -> "CI OK"
        }

    val tone: DeskMonitorColorTone
        get() = when (this) {
            is Failed -> DeskMonitorColorTone.RED
            is Running -> DeskMonitorColorTone.BLUE
            is Passed -> DeskMonitorColorTone.GREEN
            Idle, Hidden -> DeskMonitorColorTone.NEUTRAL
        }
}

/** Visual theme mode for the docked / Hub-Mode / lock-screen desk monitor. */
@Serializable
enum class DeskMonitorDisplayMode(val wireValue: String, val label: String) {
    @SerialName("light")
    LIGHT("light", "Light"),

    @SerialName("dark")
    DARK("dark", "Dark"),

    @SerialName("dim-night")
    DIM_NIGHT("dim-night", "Night Dim"),
}

/** User or automatic display mode preference for the DreamService / Desk Monitor. */
@Serializable
enum class DeskMonitorThemePreference(val wireValue: String, val label: String) {
    @SerialName("auto")
    AUTO("auto", "Auto"),

    @SerialName("light")
    FORCE_LIGHT("light", "Light"),

    @SerialName("dim-night")
    FORCE_DIM_NIGHT("dim-night", "Dim");

    fun nextCycle(): DeskMonitorThemePreference = when (this) {
        AUTO -> FORCE_DIM_NIGHT
        FORCE_DIM_NIGHT -> FORCE_LIGHT
        FORCE_LIGHT -> AUTO
    }

    companion object {
        fun fromWire(raw: String?): DeskMonitorThemePreference = when (raw?.trim()?.lowercase()) {
            "light" -> FORCE_LIGHT
            "dim-night", "dim", "night" -> FORCE_DIM_NIGHT
            else -> AUTO
        }
    }
}

/**
 * Automatic low-light / night styling resolver for Android charging stands, Pixel Tablet
 * Hub Mode, and Android 16 Lock Screen Widgets.
 */
object DeskMonitorLightingPolicy {
    /** Ambient light lux threshold at or below which automatic Dim / Night mode engages. */
    const val ENTER_DIM_LUX_THRESHOLD: Float = 10f

    /** Hysteresis exit lux threshold preventing rapid strobing around the dim boundary. */
    const val EXIT_DIM_LUX_THRESHOLD: Float = 25f

    /** Local clock hours (`[22, 24)` and `[0, 6)`) treated as night when no bright ambient light overrides. */
    const val NIGHT_START_HOUR: Int = 22
    const val NIGHT_END_HOUR: Int = 6

    fun isNightHour(localHour24: Int): Boolean {
        val h = localHour24.coerceIn(0, 23)
        return h >= NIGHT_START_HOUR || h < NIGHT_END_HOUR
    }

    /**
     * Resolves the effective [DeskMonitorDisplayMode] with optional ambient-light sensor
     * hysteresis so low-light bedside/desk stands automatically dim cleanly to OLED black.
     */
    fun resolveDisplayMode(
        ambientLux: Float?,
        localHour24: Int,
        isSystemDarkTheme: Boolean,
        previousMode: DeskMonitorDisplayMode? = null,
        preference: DeskMonitorThemePreference = DeskMonitorThemePreference.AUTO,
    ): DeskMonitorDisplayMode {
        when (preference) {
            DeskMonitorThemePreference.FORCE_LIGHT -> return DeskMonitorDisplayMode.LIGHT
            DeskMonitorThemePreference.FORCE_DIM_NIGHT -> return DeskMonitorDisplayMode.DIM_NIGHT
            DeskMonitorThemePreference.AUTO -> Unit
        }

        if (ambientLux != null && ambientLux.isFinite() && ambientLux >= 0f) {
            if (ambientLux <= ENTER_DIM_LUX_THRESHOLD) {
                return DeskMonitorDisplayMode.DIM_NIGHT
            }
            if (previousMode == DeskMonitorDisplayMode.DIM_NIGHT && ambientLux < EXIT_DIM_LUX_THRESHOLD) {
                return DeskMonitorDisplayMode.DIM_NIGHT
            }
            if (ambientLux >= EXIT_DIM_LUX_THRESHOLD) {
                return if (isSystemDarkTheme) DeskMonitorDisplayMode.DARK else DeskMonitorDisplayMode.LIGHT
            }
        }

        if (isNightHour(localHour24)) {
            return DeskMonitorDisplayMode.DIM_NIGHT
        }
        return if (isSystemDarkTheme) DeskMonitorDisplayMode.DIM_NIGHT else DeskMonitorDisplayMode.LIGHT
    }
}

/**
 * Rendering invariants governing large-format desk typography and low-light OLED dim legibility.
 */
data class DeskMonitorRenderPolicy(
    val displayMode: DeskMonitorDisplayMode,
    val isDimNightMode: Boolean,
    val isLightMode: Boolean,
    val usesTrueBlackBackground: Boolean,
    val keepScreenBright: Boolean,
    val contentAlpha: Float,
    val cardFillOpacity: Float,
    val borderStrokeOpacity: Float,
    val requiresIconAndTextDistinction: Boolean,
    val heroNumberSpCompact: Float,
    val heroNumberSpExpanded: Float,
) {
    companion object {
        fun resolve(
            displayMode: DeskMonitorDisplayMode,
            isDockedFullBleed: Boolean = false,
        ): DeskMonitorRenderPolicy {
            val dim = displayMode == DeskMonitorDisplayMode.DIM_NIGHT
            val light = displayMode == DeskMonitorDisplayMode.LIGHT
            return DeskMonitorRenderPolicy(
                displayMode = displayMode,
                isDimNightMode = dim,
                isLightMode = light,
                usesTrueBlackBackground = dim,
                keepScreenBright = !dim,
                contentAlpha = if (dim) 0.72f else 1.0f,
                cardFillOpacity = when {
                    dim -> 0.0f
                    isDockedFullBleed -> 0.08f
                    light -> 1.0f
                    else -> 0.14f
                },
                borderStrokeOpacity = when {
                    dim -> 0.36f
                    light -> 1.0f
                    else -> 0.24f
                },
                requiresIconAndTextDistinction = true,
                heroNumberSpCompact = if (isDockedFullBleed) 64f else 44f,
                heroNumberSpExpanded = if (isDockedFullBleed) 80f else 52f,
            )
        }
    }
}

/**
 * Deterministic periodic pixel-drift offset (`±12 dp`) used by `PocketAgentDeskMonitorDreamService`
 * to prevent OLED burn-in on always-on charging stands.
 */
data class DeskMonitorBurnInOffset(
    val xDp: Float,
    val yDp: Float,
) {
    companion object {
        const val MAX_DRIFT_DP: Float = 12f
        private val pattern: List<Pair<Float, Float>> = listOf(
            0f to 0f,
            6f to -4f,
            10f to 4f,
            4f to 10f,
            -6f to 8f,
            -10f to 0f,
            -6f to -8f,
            2f to -10f,
        )

        fun forMinuteBucket(epochMinutes: Long): DeskMonitorBurnInOffset {
            val idx = ((epochMinutes % pattern.size) + pattern.size).toInt() % pattern.size
            val (x, y) = pattern[idx]
            return DeskMonitorBurnInOffset(
                xDp = x.coerceIn(-MAX_DRIFT_DP, MAX_DRIFT_DP),
                yDp = y.coerceIn(-MAX_DRIFT_DP, MAX_DRIFT_DP),
            )
        }
    }
}

/**
 * Pure, JVM-only view model for Android's Docked / Hub-Mode (`DreamService`) and Lock-Screen
 * Desk Monitor Glance Widget (PA-386, mirrors iOS PA-359 `StandByWidgetModel`).
 *
 * Privacy & safety invariants:
 * - Derived strictly from counts-only [WidgetSummarySnapshot].
 * - Emits ZERO private strings: never server URLs, server names, host labels, repo names,
 *   branch names, build keys, prompts, commands, transcripts, or note titles.
 * - While App Lock is active ([DeskMonitorState.LOCKED]), zeroes all visible counts and hides
 *   CI status, host ratios, and timestamps.
 * - Deep-links strictly to `pocketagent://inbox` (when approvals or CI failures need triage)
 *   or `pocketagent://agents` — NEVER offers Allow/Deny or auto-approves anything.
 */
data class DeskMonitorWidgetModel(
    val state: DeskMonitorState,
    val tone: DeskMonitorColorTone,
    val statusIcon: DeskMonitorIcon,
    val statusBadgeText: String,
    /** Primary oversized figure rendered in desk hero typography (`null` when restricted). */
    val heroCount: Int?,
    val heroCaption: String,
    val activeAgentsCount: Int,
    val pendingApprovalsCount: Int,
    val hasBlockingApprovalAlert: Boolean,
    val ciBadge: DeskMonitorCIBadgeState,
    /** Epoch ms of the last successful CI build-watch fetch, or `null` when unknown/restricted. */
    val ciUpdatedAtEpochMs: Long?,
    /** Counts-only Hub host availability badge (e.g. `"2/2 HOSTS"`), or `null`. */
    val hostsCountBadge: String?,
    /** Last-updated epoch ms, or `null` when restricted. */
    val lastUpdatedAtEpochMs: Long?,
    val primaryDeepLinkUri: String,
    val inboxDeepLinkUri: String,
    val agentsDeepLinkUri: String,
    val renderPolicy: DeskMonitorRenderPolicy,
) {
    val isRestricted: Boolean
        get() = state.isRestricted

    /** Fixed fallback guidance shown when restricted (`LOCKED` / `UNAUTHENTICATED` / `UNCONFIGURED`). */
    val restrictedHeadline: String?
        get() = when (state) {
            DeskMonitorState.LOCKED -> "UNLOCK APP"
            DeskMonitorState.UNAUTHENTICATED -> "SIGN IN"
            DeskMonitorState.UNCONFIGURED -> "SET UP"
            else -> null
        }

    /**
     * Every string rendered on screen by the desk monitor widget / DreamService (used by
     * `:core` unit tests to prove zero private strings and zero leaked counts while locked).
     */
    val allRenderedStrings: List<String>
        get() = buildList {
            add(statusBadgeText)
            add(heroCaption)
            heroCount?.let { add(it.toString()) }
            restrictedHeadline?.let { add(it) }
            if (ciBadge.isVisible) {
                add(ciBadge.shortLabel)
            }
            hostsCountBadge?.let { add(it) }
            if (!isRestricted) {
                add(activeAgentsCount.toString())
                add(pendingApprovalsCount.toString())
            }
        }

    companion object {
        fun from(
            snapshot: WidgetSummarySnapshot,
            displayMode: DeskMonitorDisplayMode = DeskMonitorDisplayMode.LIGHT,
            isDockedFullBleed: Boolean = false,
            isAppLockEnabled: Boolean = false,
            isAppLocked: Boolean = false,
        ): DeskMonitorWidgetModel {
            val effectiveSnapshot = if (AppLockPolicy.shouldRedactDeskMonitor(isAppLockEnabled, isAppLocked)) {
                WidgetSummaryMapper.locked(snapshot.fetchedAtEpochMs)
            } else {
                WidgetSummaryMapper.sanitizeSnapshot(snapshot)
            }
            val policy = DeskMonitorRenderPolicy.resolve(
                displayMode = displayMode,
                isDockedFullBleed = isDockedFullBleed,
            )
            val inboxUri = WidgetDeepLinks.inboxUri()
            val agentsUri = WidgetDeepLinks.agentsUri()

            val state = mapState(effectiveSnapshot)
            if (state.isRestricted) {
                return DeskMonitorWidgetModel(
                    state = state,
                    tone = state.semanticTone,
                    statusIcon = state.icon,
                    statusBadgeText = state.badgeTitle,
                    heroCount = null,
                    heroCaption = "POCKETAGENT",
                    activeAgentsCount = 0,
                    pendingApprovalsCount = 0,
                    hasBlockingApprovalAlert = false,
                    ciBadge = DeskMonitorCIBadgeState.Hidden,
                    ciUpdatedAtEpochMs = null,
                    hostsCountBadge = null,
                    lastUpdatedAtEpochMs = null,
                    primaryDeepLinkUri = agentsUri,
                    inboxDeepLinkUri = inboxUri,
                    agentsDeepLinkUri = agentsUri,
                    renderPolicy = policy,
                )
            }

            val ciBadge = mapCIBadge(effectiveSnapshot)
            val hasBlockingApproval = effectiveSnapshot.pendingApprovals > 0
            val hostsBadge = if (effectiveSnapshot.serverKind == ServerKind.HUB && effectiveSnapshot.totalHosts > 0) {
                "${effectiveSnapshot.onlineHosts}/${effectiveSnapshot.totalHosts} HOSTS"
            } else {
                null
            }

            val (heroCount, heroCaption) = when (state) {
                DeskMonitorState.APPROVAL_NEEDED -> effectiveSnapshot.pendingApprovals to
                    if (effectiveSnapshot.pendingApprovals == 1) "APPROVAL" else "APPROVALS"
                DeskMonitorState.CI_FAILED -> effectiveSnapshot.ciFailedCount to
                    if (effectiveSnapshot.ciFailedCount == 1) "CI FAILED" else "CI FAILURES"
                DeskMonitorState.RUNNING -> effectiveSnapshot.activeAgents to
                    if (effectiveSnapshot.activeAgents == 1) "ACTIVE AGENT" else "ACTIVE AGENTS"
                DeskMonitorState.IDLE -> effectiveSnapshot.activeAgents to "FLEET IDLE"
                DeskMonitorState.OFFLINE -> effectiveSnapshot.activeAgents to "LAST ACTIVE"
                DeskMonitorState.LOCKED,
                DeskMonitorState.UNAUTHENTICATED,
                DeskMonitorState.UNCONFIGURED,
                -> 0 to "POCKETAGENT"
            }

            val primaryUri = if (state == DeskMonitorState.APPROVAL_NEEDED || state == DeskMonitorState.CI_FAILED) {
                inboxUri
            } else {
                agentsUri
            }

            return DeskMonitorWidgetModel(
                state = state,
                tone = state.semanticTone,
                statusIcon = state.icon,
                statusBadgeText = state.badgeTitle,
                heroCount = heroCount,
                heroCaption = heroCaption,
                activeAgentsCount = effectiveSnapshot.activeAgents,
                pendingApprovalsCount = effectiveSnapshot.pendingApprovals,
                hasBlockingApprovalAlert = hasBlockingApproval,
                ciBadge = ciBadge,
                ciUpdatedAtEpochMs = if (effectiveSnapshot.ciStatusKnown) {
                    effectiveSnapshot.ciFetchedAtEpochMs ?: effectiveSnapshot.fetchedAtEpochMs.takeIf { it > 0L }
                } else {
                    null
                },
                hostsCountBadge = hostsBadge,
                lastUpdatedAtEpochMs = effectiveSnapshot.fetchedAtEpochMs.takeIf { it > 0L },
                primaryDeepLinkUri = primaryUri,
                inboxDeepLinkUri = inboxUri,
                agentsDeepLinkUri = agentsUri,
                renderPolicy = policy,
            )
        }

        fun mapState(snapshot: WidgetSummarySnapshot): DeskMonitorState = when (snapshot.reachability) {
            WidgetReachability.LOCKED -> DeskMonitorState.LOCKED
            WidgetReachability.UNCONFIGURED -> DeskMonitorState.UNCONFIGURED
            WidgetReachability.UNAUTHENTICATED -> DeskMonitorState.UNAUTHENTICATED
            WidgetReachability.OFFLINE -> DeskMonitorState.OFFLINE
            WidgetReachability.ONLINE,
            WidgetReachability.DEGRADED,
            -> when {
                snapshot.pendingApprovals > 0 -> DeskMonitorState.APPROVAL_NEEDED
                snapshot.ciStatusKnown && snapshot.ciFailedCount > 0 -> DeskMonitorState.CI_FAILED
                snapshot.activeAgents > 0 || (snapshot.ciStatusKnown && snapshot.ciRunningCount > 0) ->
                    DeskMonitorState.RUNNING
                else -> DeskMonitorState.IDLE
            }
        }

        fun mapCIBadge(snapshot: WidgetSummarySnapshot): DeskMonitorCIBadgeState = when (snapshot.reachability) {
            WidgetReachability.LOCKED,
            WidgetReachability.UNCONFIGURED,
            WidgetReachability.UNAUTHENTICATED,
            -> DeskMonitorCIBadgeState.Hidden

            WidgetReachability.ONLINE,
            WidgetReachability.DEGRADED,
            WidgetReachability.OFFLINE,
            -> {
                // Never claim "CI OK" when CI build status has not been fetched or failed to load.
                if (!snapshot.ciStatusKnown) {
                    DeskMonitorCIBadgeState.Hidden
                } else if (snapshot.ciFailedCount > 0) {
                    DeskMonitorCIBadgeState.Failed(snapshot.ciFailedCount)
                } else if (snapshot.ciRunningCount > 0) {
                    DeskMonitorCIBadgeState.Running(snapshot.ciRunningCount)
                } else if (snapshot.ciPassedCount > 0) {
                    DeskMonitorCIBadgeState.Passed(snapshot.ciPassedCount)
                } else {
                    DeskMonitorCIBadgeState.Idle
                }
            }
        }
    }
}
