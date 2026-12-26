package com.shifamily.pocketagent.core

import java.net.URI

/**
 * Outcome for Android's `OnBackPressedDispatcher` (Android 14+ Predictive Back)
 * across the main shell, Breakout windows, and in-app WebView sheets (PA-374).
 */
enum class PredictiveBackDecision {
    /**
     * App Lock is active: absorb system Back so the lock screen can never be
     * bypassed and no navigation event ever dispatches behind it.
     */
    ABSORB_LOCKED,

    /**
     * Safe detail route on the allowed main-frame origin (Chat, structured Agent
     * session, Settings, Agents, Planner, Cron, Webhooks, Search, etc.):
     * intercept Predictive Back with live edge progress feedback and dispatch
     * `pocketagent:navigate` `{ action: "back" }` on commit.
     */
    DISPATCH_WEB_BACK,

    /**
     * Protected interactive workspace route (Notes vault, Notes/Ink breakout,
     * xterm.js PTY terminal, or `/code/`) where accidental edge-swipe back must
     * never pop the route, break Ink drawing / Notes editing, or exit/close the
     * workspace unexpectedly.
     */
    ABSORB_PROTECTED_WORKSPACE,

    /**
     * Top-level home (`#/`, `#/hub`, `#/h/<id>`), unauthenticated login, load error,
     * native modal active, or non-protected sheet: leave the WebView back callback
     * disabled so Android 14+ Predictive Back runs native back-to-home (or lets
     * the higher-priority native modal handle Back).
     */
    ALLOW_SYSTEM_BACK,
}

/**
 * Pure-JVM Android 14 Predictive Back routing & edge-gesture safety policy (PA-374).
 *
 * Mirrors `apps/web/src/agent/ios-navigation.ts` (`getRouteSwipeBackPolicy` /
 * `resolveEffectiveSwipeBackEnabled`) while adding Android-side defense-in-depth
 * so Notes, Ink notebooks/breakouts, xterm terminals, `/code/`, and App Lock
 * can never be broken by edge-swipe Back gestures.
 */
object PredictiveBackPolicy {
    /**
     * Threshold in normalized `BackEventCompat.progress` (`0f..1f`) at which the
     * Predictive Back edge indicator triggers a subtle tactile selection haptic.
     */
    const val THRESHOLD_HAPTIC_PROGRESS: Float = 0.35f

    /**
     * Evaluates how `OnBackPressedDispatcher` should respond for the current WebView
     * state.
     */
    fun evaluate(
        isLocked: Boolean,
        hasActiveServer: Boolean,
        hasLoadError: Boolean,
        hasNativeModal: Boolean,
        swipeBackEnabledFromWeb: Boolean,
        currentUrl: String?,
        originGuard: OriginGuard?,
    ): PredictiveBackDecision {
        if (isLocked) return PredictiveBackDecision.ABSORB_LOCKED
        if (hasNativeModal || !hasActiveServer || hasLoadError) {
            return PredictiveBackDecision.ALLOW_SYSTEM_BACK
        }
        if (originGuard == null || currentUrl.isNullOrBlank()) {
            return PredictiveBackDecision.ALLOW_SYSTEM_BACK
        }
        if (!originGuard.isAllowed(currentUrl, isMainFrame = true)) {
            return PredictiveBackDecision.ALLOW_SYSTEM_BACK
        }
        // Defense-in-depth: `/code/` and Notes/Ink routes are always protected even
        // if a stale `swipeBackEnabled = true` message arrived during a fast transition.
        if (isCodePath(currentUrl) || isProtectedNotesOrInkUrl(currentUrl)) {
            return PredictiveBackDecision.ABSORB_PROTECTED_WORKSPACE
        }
        // Session routes (`#/s/<id>`) depend on resolved transport reported by
        // `SessionRoute.tsx`: structured chat sets `swipeBackEnabled = true`,
        // while loading and xterm.js PTY terminals keep `swipeBackEnabled = false`.
        if (isSessionUrl(currentUrl)) {
            return if (swipeBackEnabledFromWeb) {
                PredictiveBackDecision.DISPATCH_WEB_BACK
            } else {
                PredictiveBackDecision.ABSORB_PROTECTED_WORKSPACE
            }
        }
        return if (swipeBackEnabledFromWeb) {
            PredictiveBackDecision.DISPATCH_WEB_BACK
        } else {
            PredictiveBackDecision.ALLOW_SYSTEM_BACK
        }
    }

    /**
     * Returns `true` when `SetSwipeBackEnabled(true)` from `BridgeScript.js` is
     * permitted to arm swipe-back on `currentUrl` (locked, off-origin, `/code/`,
     * and Notes/Ink routes are always refused).
     */
    fun canArmSwipeBack(
        isLocked: Boolean,
        currentUrl: String?,
        originGuard: OriginGuard?,
    ): Boolean {
        if (isLocked) return false
        if (!AppLockPolicy.allows(BridgeMessage.SetSwipeBackEnabled(true), isLocked = false)) {
            return false
        }
        if (originGuard == null || currentUrl.isNullOrBlank()) return false
        if (!originGuard.isAllowed(currentUrl, isMainFrame = true)) return false
        if (isCodePath(currentUrl) || isProtectedNotesOrInkUrl(currentUrl)) return false
        return true
    }

    /**
     * Returns `true` when Android `View.setSystemGestureExclusionRects` should
     * protect a centered vertical edge band on the WebView so finger strokes in
     * Ink canvases, Notes sidebar swipes, xterm terminals, and `/code/` are not
     * hijacked by OS edge-back gestures.
     */
    fun shouldExcludeEdgeSystemGestures(
        isLocked: Boolean,
        hasActiveServer: Boolean,
        hasLoadError: Boolean,
        hasNativeModal: Boolean,
        swipeBackEnabledFromWeb: Boolean,
        currentUrl: String?,
        originGuard: OriginGuard?,
    ): Boolean = evaluate(
        isLocked = isLocked,
        hasActiveServer = hasActiveServer,
        hasLoadError = hasLoadError,
        hasNativeModal = hasNativeModal,
        swipeBackEnabledFromWeb = swipeBackEnabledFromWeb,
        currentUrl = currentUrl,
        originGuard = originGuard,
    ) == PredictiveBackDecision.ABSORB_PROTECTED_WORKSPACE

    /** Returns `true` for `/code` or `/code/...` (code-server proxy). */
    fun isCodePath(urlString: String?): Boolean {
        if (urlString.isNullOrBlank()) return false
        val path = try {
            URI(urlString).rawPath.orEmpty()
        } catch (_: Exception) {
            return false
        }
        return path == "/code" || path.startsWith("/code/")
    }

    /**
     * Returns `true` for Notes vaults (`#/notes/<vaultId>...`), Notes breakouts
     * (`#/breakout/notes/...`, `#/notes-breakout/...`), and Ink breakouts
     * (`#/breakout/ink/...`, `#/ink-breakout/...`), with or without a `#/h/<hostId>`
     * Hub prefix.
     *
     * Intentionally returns `false` for Hub global Notes search (`#/hub/notes`),
     * which is a safe detail list route whose swipe-back policy is `enabled`.
     */
    fun isProtectedNotesOrInkUrl(urlString: String?): Boolean {
        val routePath = extractStrippedHashPath(urlString) ?: return false
        return routePath == "#/notes" ||
            routePath.startsWith("#/notes/") ||
            routePath.startsWith("#/breakout/notes/") ||
            routePath.startsWith("#/breakout/ink/") ||
            routePath.startsWith("#/notes-breakout/") ||
            routePath.startsWith("#/ink-breakout/")
    }

    /** Returns `true` for live session routes (`#/s/<id>` or `#/h/<hostId>/s/<id>`). */
    fun isSessionUrl(urlString: String?): Boolean {
        val routePath = extractStrippedHashPath(urlString) ?: return false
        return routePath.startsWith("#/s/") && routePath.length > 4
    }

    /** Returns `true` for top-level home routes (`#/`, `#/hub`, `#/h/<hostId>`, or no hash). */
    fun isTopLevelHomeUrl(urlString: String?): Boolean {
        if (urlString.isNullOrBlank()) return true
        val uri = try {
            URI(urlString)
        } catch (_: Exception) {
            return false
        }
        val path = uri.rawPath.orEmpty()
        if (path.isNotEmpty() && path != "/") return false
        val rawFragment = uri.rawFragment
        if (rawFragment.isNullOrEmpty()) return true
        val routePath = extractStrippedHashPath(urlString) ?: return false
        return routePath == "#/" || routePath == "#/hub" || routePath == "#/hub/"
    }

    fun shouldTriggerThresholdHaptic(
        progress: Float,
        alreadyTriggered: Boolean,
        isLocked: Boolean,
    ): Boolean = !isLocked && !alreadyTriggered && progress >= THRESHOLD_HAPTIC_PROGRESS

    private fun extractStrippedHashPath(urlString: String?): String? {
        if (urlString.isNullOrBlank()) return null
        val fragment = try {
            URI(urlString).rawFragment
        } catch (_: Exception) {
            return null
        } ?: return null
        if (fragment.isEmpty()) return "#/"
        val normalized = DeepLinkRouter.normalizeHashRoute("#$fragment") ?: return null
        val stripped = stripHostPrefix(normalized)
        return stripped.substringBefore('?')
    }

    private fun stripHostPrefix(hash: String): String {
        if (!hash.startsWith("#/h/")) return hash
        val after = hash.drop(4)
        val slash = after.indexOf('/')
        return if (slash >= 0) "#${after.substring(slash)}" else "#/"
    }
}
