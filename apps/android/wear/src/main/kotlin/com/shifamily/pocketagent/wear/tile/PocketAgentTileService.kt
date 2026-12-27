package com.shifamily.pocketagent.wear.tile

import androidx.wear.protolayout.ActionBuilders
import androidx.wear.protolayout.ColorBuilders
import androidx.wear.protolayout.DimensionBuilders
import androidx.wear.protolayout.LayoutElementBuilders
import androidx.wear.protolayout.ModifiersBuilders
import androidx.wear.protolayout.ResourceBuilders
import androidx.wear.protolayout.TimelineBuilders
import androidx.wear.protolayout.material.ChipColors
import androidx.wear.protolayout.material.CompactChip
import androidx.wear.protolayout.material.Text
import androidx.wear.protolayout.material.Typography
import androidx.wear.protolayout.material.layouts.PrimaryLayout
import androidx.wear.tiles.RequestBuilders
import androidx.wear.tiles.TileBuilders
import androidx.wear.tiles.TileService
import com.google.common.util.concurrent.ListenableFuture
import com.shifamily.pocketagent.core.WatchComplicationSnapshot
import com.shifamily.pocketagent.core.WatchComplicationSnapshotStore
import com.shifamily.pocketagent.core.WatchReachability
import com.shifamily.pocketagent.wear.ui.WatchMainActivity
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.guava.future

/**
 * Counts-only Wear OS Tile showing PocketAgent server reachability and pending/running counts.
 *
 * Security & approval invariants:
 * - Reads ONLY counts-only [WatchComplicationSnapshotStore] (zero commands, prompts, or secrets).
 * - Renders neutral Locked / Sign in / Open on phone state whenever phone App Lock is active
 *   or signed out (zero counts).
 * - NEVER exposes Allow or Deny buttons on the Tile; tapping opens [WatchMainActivity] to review.
 */
class PocketAgentTileService : TileService() {

    private val serviceScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    private val snapshotStore: WatchComplicationSnapshotStore by lazy {
        WatchComplicationSnapshotStore(noBackupFilesDir)
    }

    override fun onTileRequest(requestParams: RequestBuilders.TileRequest): ListenableFuture<TileBuilders.Tile> =
        serviceScope.future {
            val snapshot = snapshotStore.load()
            val deviceParameters = requestParams.deviceConfiguration
            val layout = buildTileLayout(snapshot, deviceParameters)
            TileBuilders.Tile.Builder()
                .setResourcesVersion(RESOURCES_VERSION)
                .setFreshnessIntervalMillis(FRESHNESS_INTERVAL_MS)
                .setTileTimeline(
                    TimelineBuilders.Timeline.Builder()
                        .addTimelineEntry(
                            TimelineBuilders.TimelineEntry.Builder()
                                .setLayout(
                                    LayoutElementBuilders.Layout.Builder()
                                        .setRoot(layout)
                                        .build(),
                                )
                                .build(),
                        )
                        .build(),
                )
                .build()
        }

    override fun onTileResourcesRequest(
        requestParams: RequestBuilders.ResourcesRequest,
    ): ListenableFuture<ResourceBuilders.Resources> = serviceScope.future {
        ResourceBuilders.Resources.Builder()
            .setVersion(RESOURCES_VERSION)
            .build()
    }

    override fun onDestroy() {
        serviceScope.cancel()
        super.onDestroy()
    }

    private fun buildTileLayout(
        snapshot: WatchComplicationSnapshot,
        deviceParameters: androidx.wear.protolayout.DeviceParametersBuilders.DeviceParameters,
    ): LayoutElementBuilders.LayoutElement {
        val openAppAction = ActionBuilders.LaunchAction.Builder()
            .setAndroidActivity(
                ActionBuilders.AndroidActivity.Builder()
                    .setPackageName(packageName)
                    .setClassName(WatchMainActivity::class.java.name)
                    .build(),
            )
            .build()

        val openAppClickable = ModifiersBuilders.Clickable.Builder()
            .setId("open_pocketagent")
            .setOnClick(openAppAction)
            .build()

        val headlineColor = when {
            snapshot.hasAttention -> COLOR_ACCENT_AMBER
            snapshot.reachability == WatchReachability.ONLINE -> COLOR_PRIMARY_WHITE
            snapshot.reachability == WatchReachability.DEGRADED -> COLOR_ACCENT_AMBER
            snapshot.reachability == WatchReachability.OFFLINE -> COLOR_ACCENT_RED
            else -> COLOR_MUTED_TEXT
        }

        val headerTitle = if (snapshot.reachability == WatchReachability.LOCKED ||
            snapshot.reachability == WatchReachability.UNCONFIGURED
        ) {
            "PocketAgent"
        } else {
            snapshot.serverLabel
        }

        val primaryLabel = Text.Builder(this, headerTitle)
            .setTypography(Typography.TYPOGRAPHY_CAPTION1)
            .setColor(ColorBuilders.argb(COLOR_MUTED_TEXT))
            .setMaxLines(1)
            .build()

        val contentColumn = LayoutElementBuilders.Column.Builder()
            .setWidth(DimensionBuilders.expand())
            .setHorizontalAlignment(LayoutElementBuilders.HORIZONTAL_ALIGN_CENTER)
            .addContent(
                Text.Builder(this, snapshot.tileHeadline)
                    .setTypography(Typography.TYPOGRAPHY_TITLE3)
                    .setColor(ColorBuilders.argb(headlineColor))
                    .setMaxLines(2)
                    .build(),
            )
            .addContent(
                LayoutElementBuilders.Spacer.Builder()
                    .setHeight(DimensionBuilders.dp(4f))
                    .build(),
            )
            .addContent(
                Text.Builder(this, snapshot.tileDetail)
                    .setTypography(Typography.TYPOGRAPHY_CAPTION2)
                    .setColor(ColorBuilders.argb(COLOR_MUTED_TEXT))
                    .setMaxLines(2)
                    .build(),
            )
            .build()

        val chipLabel = if (snapshot.hasAttention) "Review" else "Open"
        val chipBg = if (snapshot.hasAttention) COLOR_ACCENT_AMBER else COLOR_CHIP_BG
        val chipText = if (snapshot.hasAttention) COLOR_ON_AMBER else COLOR_PRIMARY_WHITE

        val actionChip = CompactChip.Builder(this, chipLabel, openAppClickable, deviceParameters)
            .setChipColors(
                ChipColors(
                    ColorBuilders.argb(chipBg),
                    ColorBuilders.argb(chipText),
                ),
            )
            .build()

        return PrimaryLayout.Builder(deviceParameters)
            .setPrimaryLabelTextContent(primaryLabel)
            .setContent(contentColumn)
            .setPrimaryChipContent(actionChip)
            .build()
    }

    companion object {
        private const val RESOURCES_VERSION = "1"
        private const val FRESHNESS_INTERVAL_MS = 15L * 60L * 1000L

        private const val COLOR_PRIMARY_WHITE = 0xFFFFFFFF.toInt()
        private const val COLOR_MUTED_TEXT = 0xFFA1A1AA.toInt()
        private const val COLOR_ACCENT_AMBER = 0xFFF59E0B.toInt()
        private const val COLOR_ON_AMBER = 0xFF0B0E13.toInt()
        private const val COLOR_ACCENT_RED = 0xFFEF4444.toInt()
        private const val COLOR_CHIP_BG = 0xFF27272A.toInt()
    }
}
