package com.shifamily.pocketagent.shortcuts

import android.content.Context
import com.shifamily.pocketagent.actions.OkHttpHeadlessTransport
import com.shifamily.pocketagent.core.HeadlessAppLockChecker
import com.shifamily.pocketagent.core.PocketAgentEntityCache
import com.shifamily.pocketagent.core.PocketAgentEntityQueryEngine
import com.shifamily.pocketagent.core.PocketAgentEntityRefresher
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.core.ServerStore
import com.shifamily.pocketagent.security.AppLockManager
import com.shifamily.pocketagent.security.EncryptedSessionCookieMirror
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch

/**
 * Process-scoped coordinator managing the strictly **in-memory** [PocketAgentEntityCache]
 * (Hosts, Pocket Agents, Notes Vaults), foreground refresh, and dynamic Android App Shortcuts
 * synchronization (`PA-389`).
 *
 * Security invariants:
 * - Zero disk persistence of entity metadata.
 * - Immediately wipes RAM and removes all dynamic entity shortcuts on App Lock, logout,
 *   server switch, or server deletion.
 * - Refuses all refreshes and queries while locked.
 */
class PocketAgentEntityCoordinator(
    context: Context,
    private val serverStore: ServerStore,
    private val appLockManager: AppLockManager,
    private val cookieMirror: EncryptedSessionCookieMirror,
) {
    private val appContext = context.applicationContext
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private var refreshJob: Job? = null

    val cache: PocketAgentEntityCache = PocketAgentEntityCache(initialLocked = appLockManager.isLocked)

    private val lockChecker = HeadlessAppLockChecker { appLockManager.isLocked }

    val queryEngine: PocketAgentEntityQueryEngine = PocketAgentEntityQueryEngine(
        cache = cache,
        lockChecker = lockChecker,
        activeProfileIdProvider = { serverStore.activeProfileId },
    )

    private val refresher = PocketAgentEntityRefresher(
        cache = cache,
        transport = OkHttpHeadlessTransport(),
        cookieHeaderProvider = { origin ->
            cookieMirror.resolveCookieHeaderFor(origin, allowCookieManagerFallback = true)
        },
        lockChecker = lockChecker,
    )

    fun refreshForActiveProfile() {
        if (appLockManager.isLocked) {
            cache.setLocked(true)
            AppShortcutsManager.syncEntityShortcuts(appContext, snapshot = null, isLocked = true)
            return
        }
        val active = serverStore.activeProfile ?: run {
            cache.clearAll()
            AppShortcutsManager.syncEntityShortcuts(appContext, snapshot = null, isLocked = false)
            return
        }
        refreshJob?.cancel()
        refreshJob = scope.launch {
            val snapshot = refresher.refresh(
                profile = active,
                isStillActive = { serverStore.activeProfileId == active.id && !appLockManager.isLocked },
            )
            AppShortcutsManager.syncEntityShortcuts(
                context = appContext,
                snapshot = snapshot ?: cache.snapshotFor(active.id),
                isLocked = appLockManager.isLocked,
            )
        }
    }

    fun onAppLockChanged(isLocked: Boolean) {
        if (isLocked) {
            refreshJob?.cancel()
            cache.setLocked(true)
            AppShortcutsManager.syncEntityShortcuts(appContext, snapshot = null, isLocked = true)
        } else {
            cache.setLocked(false)
            refreshForActiveProfile()
        }
    }

    fun onAuthenticatedChanged(authenticated: Boolean, profile: ServerProfile?) {
        if (!authenticated) {
            refreshJob?.cancel()
            cache.clearAll()
            AppShortcutsManager.syncEntityShortcuts(appContext, snapshot = null, isLocked = appLockManager.isLocked)
        } else if (profile != null && !appLockManager.isLocked) {
            refreshForActiveProfile()
        }
    }

    fun onServerSwitched() {
        refreshJob?.cancel()
        cache.clearAll()
        AppShortcutsManager.syncEntityShortcuts(appContext, snapshot = null, isLocked = appLockManager.isLocked)
        if (!appLockManager.isLocked && serverStore.activeProfile != null) {
            refreshForActiveProfile()
        }
    }

    fun onServerDeletedOrOriginChanged(profileId: String) {
        refreshJob?.cancel()
        cache.clearForProfile(profileId)
        AppShortcutsManager.syncEntityShortcuts(
            context = appContext,
            snapshot = serverStore.activeProfileId?.let { cache.snapshotFor(it) },
            isLocked = appLockManager.isLocked,
        )
    }
}
