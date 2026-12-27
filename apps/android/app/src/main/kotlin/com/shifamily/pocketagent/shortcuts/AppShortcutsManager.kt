package com.shifamily.pocketagent.shortcuts

import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.core.content.pm.ShortcutInfoCompat
import androidx.core.content.pm.ShortcutManagerCompat
import androidx.core.graphics.drawable.IconCompat
import com.shifamily.pocketagent.MainActivity
import com.shifamily.pocketagent.R
import com.shifamily.pocketagent.core.DynamicEntityShortcutActionKind
import com.shifamily.pocketagent.core.DynamicEntityShortcutPlanner
import com.shifamily.pocketagent.core.DynamicEntityShortcutSpec
import com.shifamily.pocketagent.core.HomeQuickAction
import com.shifamily.pocketagent.core.PocketAgentEntitySnapshot

/**
 * Coordinates Android App Icon Shortcuts & dynamic entity shortcuts via [ShortcutManagerCompat]
 * (`PA-384` + `PA-389`).
 *
 * Ensures all 4 canonical launcher shortcuts remain intact without colliding with static
 * manifest shortcuts (`res/xml/shortcuts.xml`) or Floating Bubble shortcuts (`pa_bubble_*`),
 * while dynamically publishing bounded non-sensitive Hosts / Pocket Agents / Notes Vaults
 * shortcuts when unlocked and immediately removing them on App Lock, logout, server switch,
 * or server deletion.
 */
object AppShortcutsManager {

    /**
     * Synchronizes dynamic shortcuts via [ShortcutManagerCompat] for any of the 4 canonical
     * [HomeQuickAction] entries not already published as static manifest shortcuts, while
     * preserving active bubble shortcuts.
     */
    fun syncShortcuts(context: Context) {
        val appContext = context.applicationContext
        try {
            val manifestIds = ShortcutManagerCompat.getShortcuts(
                appContext,
                ShortcutManagerCompat.FLAG_MATCH_MANIFEST,
            ).mapTo(LinkedHashSet()) { it.id }

            val maxCount = ShortcutManagerCompat.getMaxShortcutCountPerActivity(appContext)
                .coerceAtLeast(HomeQuickAction.entries.size)
            val remainingSlots = (maxCount - manifestIds.size).coerceAtLeast(0)

            val missingActions = HomeQuickAction.entries.filter { it.shortcutId !in manifestIds }
            if (missingActions.isEmpty() || remainingSlots == 0) {
                return
            }

            val dynamicInfos = missingActions
                .take(remainingSlots)
                .map { action -> buildShortcutInfo(appContext, action) }
            ShortcutManagerCompat.setDynamicShortcuts(appContext, dynamicInfos)
        } catch (_: Exception) {
            // Never crash startup on OEM launchers that restrict ShortcutManager queries.
        }
    }

    /**
     * Publishes or immediately wipes dynamic entity shortcuts (`pa_entity_*`) for Hosts,
     * Pocket Agents, and Notes Vaults via [ShortcutManagerCompat] (`PA-389`).
     *
     * Whenever [isLocked] is `true` or [snapshot] is `null`/empty, removes every previously
     * published `pa_entity_*` dynamic shortcut immediately while leaving static shortcuts
     * and non-entity (e.g. Bubble) shortcuts untouched.
     */
    fun syncEntityShortcuts(
        context: Context,
        snapshot: PocketAgentEntitySnapshot?,
        isLocked: Boolean,
    ) {
        val appContext = context.applicationContext
        try {
            val existingDynamic = ShortcutManagerCompat.getShortcuts(
                appContext,
                ShortcutManagerCompat.FLAG_MATCH_DYNAMIC,
            )
            val existingEntityIds = existingDynamic
                .map { it.id }
                .filter { DynamicEntityShortcutPlanner.isEntityShortcutId(it) }

            val planned = DynamicEntityShortcutPlanner.plan(
                snapshot = snapshot,
                isLocked = isLocked,
            )
            if (planned.isEmpty()) {
                if (existingEntityIds.isNotEmpty()) {
                    ShortcutManagerCompat.removeDynamicShortcuts(appContext, existingEntityIds)
                }
                return
            }

            val plannedIds = planned.mapTo(HashSet()) { it.shortcutId }
            val obsoleteIds = existingEntityIds.filter { it !in plannedIds }
            if (obsoleteIds.isNotEmpty()) {
                ShortcutManagerCompat.removeDynamicShortcuts(appContext, obsoleteIds)
            }

            for (spec in planned) {
                ShortcutManagerCompat.pushDynamicShortcut(appContext, buildEntityShortcutInfo(appContext, spec))
            }
        } catch (_: Exception) {
            // Never crash on OEM launchers that restrict dynamic shortcut updates.
        }
    }

    /** Returns all currently registered static + dynamic shortcuts via [ShortcutManagerCompat]. */
    fun allRegisteredShortcuts(context: Context): List<ShortcutInfoCompat> = try {
        ShortcutManagerCompat.getShortcuts(
            context.applicationContext,
            ShortcutManagerCompat.FLAG_MATCH_MANIFEST or ShortcutManagerCompat.FLAG_MATCH_DYNAMIC,
        )
    } catch (_: Exception) {
        emptyList()
    }

    /** Reports invocation of a canonical shortcut to improve Android launcher ranking. */
    fun reportShortcutUsed(context: Context, action: HomeQuickAction) {
        try {
            ShortcutManagerCompat.reportShortcutUsed(context.applicationContext, action.shortcutId)
        } catch (_: Exception) {
        }
    }

    internal fun buildShortcutInfo(context: Context, action: HomeQuickAction): ShortcutInfoCompat {
        val intent = Intent(Intent.ACTION_VIEW, Uri.parse(action.deepLinkUri), context, MainActivity::class.java)
            .putExtra(HomeQuickAction.EXTRA_SHORTCUT_ID, action.shortcutId)
        return ShortcutInfoCompat.Builder(context, action.shortcutId)
            .setShortLabel(action.shortLabel)
            .setLongLabel(action.longLabel)
            .setIcon(IconCompat.createWithResource(context, iconResFor(action)))
            .setIntent(intent)
            .setRank(action.rank)
            .build()
    }

    internal fun buildEntityShortcutInfo(context: Context, spec: DynamicEntityShortcutSpec): ShortcutInfoCompat {
        val intent = Intent(Intent.ACTION_VIEW, Uri.parse(spec.deepLinkUri), context, MainActivity::class.java)
        val iconRes = when (spec.actionKind) {
            DynamicEntityShortcutActionKind.TARGETED_CAPTURE -> R.drawable.ic_shortcut_quick_capture
            DynamicEntityShortcutActionKind.VOICE_AGENT_QUERY -> R.drawable.ic_shortcut_voice_mode
            DynamicEntityShortcutActionKind.HOST_STATUS_CHECK -> R.drawable.ic_shortcut_attention_inbox
        }
        return ShortcutInfoCompat.Builder(context, spec.shortcutId)
            .setShortLabel(spec.shortLabel)
            .setLongLabel(spec.longLabel)
            .setIcon(IconCompat.createWithResource(context, iconRes))
            .setIntent(intent)
            .setRank(HomeQuickAction.entries.size + spec.rank)
            .build()
    }

    private fun iconResFor(action: HomeQuickAction): Int = when (action) {
        HomeQuickAction.QUICK_CAPTURE -> R.drawable.ic_shortcut_quick_capture
        HomeQuickAction.VOICE_MODE -> R.drawable.ic_shortcut_voice_mode
        HomeQuickAction.ATTENTION_INBOX -> R.drawable.ic_shortcut_attention_inbox
        HomeQuickAction.SCAN_DOCUMENT -> R.drawable.ic_shortcut_scan_document
    }
}
