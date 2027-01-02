package com.shifamily.pocketagent.ui.fastpath

import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import com.shifamily.pocketagent.core.AppLockPolicy
import com.shifamily.pocketagent.core.NativeHomeAutoRefreshPolicy
import com.shifamily.pocketagent.core.NativeHomeStore
import com.shifamily.pocketagent.core.NativeUsageStore
import com.shifamily.pocketagent.core.ServerProfile
import kotlinx.coroutines.launch

/**
 * Lifecycle-aware foreground resume, periodic silent polling, and connectivity recovery
 * controller shared by [NativeHomeScreen] and `TabletWideShellScreen` (`PA-462`).
 *
 * Security & privacy invariants:
 * - Never polls or issues a foreground refresh while App Lock is active.
 * - Pauses immediately when the app leaves `Lifecycle.State.STARTED`, goes offline, or locks.
 * - Cancels active polling immediately on disposal or eligibility drop.
 */
@Composable
internal fun NativeHomeAutoRefreshEffect(
    homeStore: NativeHomeStore,
    usageStore: NativeUsageStore?,
    profile: ServerProfile,
    isLocked: Boolean,
    isOnline: Boolean,
    isHomeListVisible: Boolean,
    requiresWebLogin: Boolean,
    isDesktopOrFreeform: Boolean,
) {
    val lifecycleOwner = LocalLifecycleOwner.current
    val scope = rememberCoroutineScope()

    val latestProfile by rememberUpdatedState(profile)
    val latestIsLocked by rememberUpdatedState(isLocked)
    val latestIsOnline by rememberUpdatedState(isOnline)
    val latestIsVisible by rememberUpdatedState(isHomeListVisible)
    val latestRequiresWebLogin by rememberUpdatedState(requiresWebLogin)

    val canPollHome = !isLocked &&
        AppLockPolicy.allowsFastPathNetworkActivity(isLocked = isLocked) &&
        isOnline &&
        isHomeListVisible &&
        !requiresWebLogin

    val pollIntervalMs = if (isDesktopOrFreeform) {
        NativeHomeAutoRefreshPolicy.DESKTOP_POLL_INTERVAL_MS
    } else {
        NativeHomeAutoRefreshPolicy.MOBILE_POLL_INTERVAL_MS
    }
    val usageRefreshEveryNPolls = if (isDesktopOrFreeform) {
        NativeHomeAutoRefreshPolicy.DESKTOP_USAGE_REFRESH_EVERY_N_POLLS
    } else {
        NativeHomeAutoRefreshPolicy.MOBILE_USAGE_REFRESH_EVERY_N_POLLS
    }

    // Immediate silent refresh on foreground resume (ON_START / ON_RESUME) with short
    // cooldown to prevent double-fetching on launch, plus immediate pause on ON_STOP.
    DisposableEffect(lifecycleOwner, homeStore) {
        val observer = LifecycleEventObserver { _, event ->
            when (event) {
                Lifecycle.Event.ON_START,
                Lifecycle.Event.ON_RESUME,
                -> {
                    if (!latestIsLocked &&
                        AppLockPolicy.allowsFastPathNetworkActivity(isLocked = latestIsLocked) &&
                        latestIsOnline &&
                        latestIsVisible &&
                        !latestRequiresWebLogin
                    ) {
                        scope.launch {
                            homeStore.refreshIfStale(
                                profile = latestProfile,
                                minAgeMs = NativeHomeAutoRefreshPolicy.FOREGROUND_RESUME_COOLDOWN_MS,
                            )
                        }
                    }
                }

                Lifecycle.Event.ON_STOP -> {
                    homeStore.stopPolling()
                }

                else -> Unit
            }
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose {
            lifecycleOwner.lifecycle.removeObserver(observer)
            homeStore.stopPolling()
        }
    }

    // Periodic foreground polling strictly while Lifecycle.State >= STARTED, unlocked,
    // online, and visible. Automatically cancels on background / offline / App Lock.
    LaunchedEffect(lifecycleOwner, homeStore, profile.id, profile.urlString, canPollHome, pollIntervalMs) {
        if (!canPollHome) {
            homeStore.stopPolling()
            return@LaunchedEffect
        }
        lifecycleOwner.repeatOnLifecycle(Lifecycle.State.STARTED) {
            homeStore.runPolling(
                intervalMs = pollIntervalMs,
                profileProvider = { latestProfile },
                isOnlineProvider = { latestIsOnline },
                onPollCycleCompleted = { cycle ->
                    if (cycle % usageRefreshEveryNPolls == 0 &&
                        !latestIsLocked &&
                        AppLockPolicy.allowsUsageNetworkActivity(isLocked = latestIsLocked)
                    ) {
                        usageStore?.refresh(
                            profile = latestProfile,
                            knownHosts = homeStore.currentState.hosts,
                            silent = true,
                        )
                    }
                },
            )
        }
    }

    // Immediate silent refresh when connectivity transitions from offline -> online.
    var previousOnline by remember { mutableStateOf(isOnline) }
    LaunchedEffect(isOnline, profile.id, isLocked, isHomeListVisible, requiresWebLogin) {
        val recovered = !previousOnline && isOnline
        previousOnline = isOnline
        if (!isOnline) {
            homeStore.stopPolling()
            return@LaunchedEffect
        }
        if (recovered &&
            !isLocked &&
            AppLockPolicy.allowsFastPathNetworkActivity(isLocked = isLocked) &&
            isHomeListVisible &&
            !requiresWebLogin &&
            lifecycleOwner.lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)
        ) {
            homeStore.refresh(profile = profile, silent = true)
        }
    }
}
