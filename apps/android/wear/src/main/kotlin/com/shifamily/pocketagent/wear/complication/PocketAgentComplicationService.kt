package com.shifamily.pocketagent.wear.complication

import android.app.PendingIntent
import android.content.Intent
import android.graphics.drawable.Icon
import androidx.wear.watchface.complications.data.ComplicationData
import androidx.wear.watchface.complications.data.ComplicationType
import androidx.wear.watchface.complications.data.LongTextComplicationData
import androidx.wear.watchface.complications.data.MonochromaticImage
import androidx.wear.watchface.complications.data.PlainComplicationText
import androidx.wear.watchface.complications.data.RangedValueComplicationData
import androidx.wear.watchface.complications.data.ShortTextComplicationData
import androidx.wear.watchface.complications.datasource.ComplicationRequest
import androidx.wear.watchface.complications.datasource.SuspendingComplicationDataSourceService
import com.shifamily.pocketagent.core.WatchComplicationMapper
import com.shifamily.pocketagent.core.WatchComplicationSnapshot
import com.shifamily.pocketagent.core.WatchComplicationSnapshotStore
import com.shifamily.pocketagent.core.WatchReachability
import com.shifamily.pocketagent.wear.R
import com.shifamily.pocketagent.wear.ui.WatchMainActivity

/**
 * Counts-only Wear OS Watch Face Complication data source supporting:
 * - [ComplicationType.SHORT_TEXT]
 * - [ComplicationType.RANGED_VALUE]
 * - [ComplicationType.LONG_TEXT]
 *
 * Security & privacy invariants:
 * - Reads strictly from the counts-only [WatchComplicationSnapshotStore] (zero approval IDs,
 *   zero shell commands, zero prompts, zero credentials).
 * - Displays a neutral locked/unconfigured state whenever phone App Lock is active or signed out.
 * - Tapping opens [WatchMainActivity] only — NEVER exposes Allow/Deny directly on a complication.
 */
class PocketAgentComplicationService : SuspendingComplicationDataSourceService() {

    private val snapshotStore: WatchComplicationSnapshotStore by lazy {
        WatchComplicationSnapshotStore(noBackupFilesDir)
    }

    override fun getPreviewData(type: ComplicationType): ComplicationData? =
        buildComplicationData(
            type = type,
            snapshot = WatchComplicationMapper.placeholder(),
            tapAction = null,
        )

    override suspend fun onComplicationRequest(request: ComplicationRequest): ComplicationData? {
        val snapshot = snapshotStore.load()
        val tapIntent = Intent(this, WatchMainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val pendingIntent = PendingIntent.getActivity(
            this,
            request.complicationInstanceId,
            tapIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        return buildComplicationData(
            type = request.complicationType,
            snapshot = snapshot,
            tapAction = pendingIntent,
        )
    }

    private fun buildComplicationData(
        type: ComplicationType,
        snapshot: WatchComplicationSnapshot,
        tapAction: PendingIntent?,
    ): ComplicationData? {
        val iconRes = if (snapshot.reachability == WatchReachability.LOCKED) {
            R.drawable.ic_complication_lock
        } else {
            R.drawable.ic_complication_status
        }
        val monoImage = MonochromaticImage.Builder(Icon.createWithResource(this, iconRes)).build()
        val description = PlainComplicationText.Builder(snapshot.contentDescription).build()

        return when (type) {
            ComplicationType.SHORT_TEXT -> {
                val primaryText = snapshot.shortText.ifEmpty { snapshot.shortTitle }
                val builder = ShortTextComplicationData.Builder(
                    text = PlainComplicationText.Builder(primaryText).build(),
                    contentDescription = description,
                )
                    .setMonochromaticImage(monoImage)
                    .setTapAction(tapAction)
                if (snapshot.shortText.isNotEmpty()) {
                    builder.setTitle(PlainComplicationText.Builder(snapshot.shortTitle).build())
                }
                builder.build()
            }

            ComplicationType.RANGED_VALUE -> {
                val primaryText = snapshot.shortText.ifEmpty { snapshot.shortTitle }
                RangedValueComplicationData.Builder(
                    value = snapshot.rangedValue,
                    min = snapshot.rangedMin,
                    max = snapshot.rangedMax,
                    contentDescription = description,
                )
                    .setText(PlainComplicationText.Builder(primaryText).build())
                    .setTitle(PlainComplicationText.Builder(snapshot.shortTitle).build())
                    .setMonochromaticImage(monoImage)
                    .setTapAction(tapAction)
                    .build()
            }

            ComplicationType.LONG_TEXT -> {
                LongTextComplicationData.Builder(
                    text = PlainComplicationText.Builder(snapshot.longText).build(),
                    contentDescription = description,
                )
                    .setTitle(PlainComplicationText.Builder(snapshot.longTitle).build())
                    .setMonochromaticImage(monoImage)
                    .setTapAction(tapAction)
                    .build()
            }

            else -> null
        }
    }
}
