package com.shifamily.pocketagent.tiles

import android.service.quicksettings.Tile
import android.service.quicksettings.TileService
import com.shifamily.pocketagent.PocketAgentApplication
import com.shifamily.pocketagent.core.AgentsStatusTilePresentation
import com.shifamily.pocketagent.core.WidgetDeepLinks
import com.shifamily.pocketagent.core.WidgetSummaryMapper
import com.shifamily.pocketagent.core.WidgetSummarySnapshot
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch

/**
 * Android Quick Settings Tile displaying live counts-only agent status when unlocked
 * (neutral `"Locked"` when App Lock is active, `"Open"` when signed out or unconfigured)
 * and opening `pocketagent://agents` on tap (PA-380).
 *
 * Security & privacy invariants:
 * - Displays ONLY counts-only neutral subtitles (never server names, prompts, commands, or note text).
 * - Respects App Lock fail-closed (immediately redacts to `"Locked"` when locked).
 * - Tapping ONLY opens `pocketagent://agents` in-app (deferred while locked) — NEVER approves/denies.
 * - Background refresh on shade open uses `WidgetSummaryRefreshCoordinator` (15 s throttling).
 */
class AgentsStatusTileService : TileService() {

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private var refreshJob: Job? = null

    override fun onStartListening() {
        super.onStartListening()
        val app = applicationContext as? PocketAgentApplication
        if (app == null || QuickSettingsTileHelper.isAppLockedFailClosed(applicationContext)) {
            applySnapshotToTile(WidgetSummaryMapper.locked())
            return
        }

        val currentSnapshot = app.widgetCoordinator.currentEffectiveSnapshot()
        applySnapshotToTile(currentSnapshot)

        if (app.serverStore.activeProfile != null && !QuickSettingsTileHelper.isAppLockedFailClosed(applicationContext)) {
            refreshJob?.cancel()
            refreshJob = scope.launch {
                val outcome = app.widgetCoordinator.refreshManual()
                val effective = if (QuickSettingsTileHelper.isAppLockedFailClosed(applicationContext)) {
                    WidgetSummaryMapper.locked()
                } else {
                    app.widgetCoordinator.currentEffectiveSnapshot()
                }
                if (effective != currentSnapshot || outcome.shouldUpdateWidgets) {
                    applySnapshotToTile(effective)
                }
            }
        }
    }

    override fun onStopListening() {
        refreshJob?.cancel()
        refreshJob = null
        super.onStopListening()
    }

    override fun onDestroy() {
        scope.cancel()
        super.onDestroy()
    }

    override fun onClick() {
        super.onClick()
        QuickSettingsTileHelper.launchDeepLinkAndCollapse(
            service = this,
            deepLinkUri = WidgetDeepLinks.agentsUri(),
            requestCode = REQUEST_CODE_TILE_AGENTS_STATUS,
        )
    }

    internal fun applySnapshotToTile(snapshot: WidgetSummarySnapshot) {
        val presentation = AgentsStatusTilePresentation.from(snapshot)
        qsTile?.apply {
            label = "PocketAgent"
            subtitle = presentation.subtitle
            contentDescription = "PocketAgent status: ${presentation.subtitle}"
            state = if (presentation.isActive) Tile.STATE_ACTIVE else Tile.STATE_INACTIVE
            updateTile()
        }
    }

    companion object {
        private const val REQUEST_CODE_TILE_AGENTS_STATUS = 4081
    }
}
