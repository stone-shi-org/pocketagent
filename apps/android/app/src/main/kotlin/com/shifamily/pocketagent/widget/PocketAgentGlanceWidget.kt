package com.shifamily.pocketagent.widget

import android.appwidget.AppWidgetManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.widget.RemoteViews
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.longPreferencesKey
import androidx.glance.GlanceId
import androidx.glance.GlanceModifier
import androidx.glance.GlanceTheme
import androidx.glance.action.ActionParameters
import androidx.glance.action.clickable
import androidx.glance.appwidget.GlanceAppWidget
import androidx.glance.appwidget.GlanceAppWidgetReceiver
import androidx.glance.appwidget.SizeMode
import androidx.glance.appwidget.action.ActionCallback
import androidx.glance.appwidget.action.actionRunCallback
import androidx.glance.appwidget.action.actionStartActivity
import androidx.glance.appwidget.cornerRadius
import androidx.glance.appwidget.provideContent
import androidx.glance.background
import androidx.glance.currentState
import androidx.glance.layout.Alignment
import androidx.glance.layout.Box
import androidx.glance.layout.Column
import androidx.glance.layout.Row
import androidx.glance.layout.Spacer
import androidx.glance.layout.fillMaxSize
import androidx.glance.layout.fillMaxWidth
import androidx.glance.layout.height
import androidx.glance.layout.padding
import androidx.glance.layout.width
import androidx.glance.state.GlanceStateDefinition
import androidx.glance.state.PreferencesGlanceStateDefinition
import androidx.glance.text.FontWeight
import androidx.glance.text.Text
import androidx.glance.text.TextStyle
import androidx.glance.unit.ColorProvider
import com.shifamily.pocketagent.MainActivity
import com.shifamily.pocketagent.PocketAgentApplication
import com.shifamily.pocketagent.core.ServerKind
import com.shifamily.pocketagent.core.WidgetReachability
import com.shifamily.pocketagent.core.WidgetSummaryMapper
import com.shifamily.pocketagent.core.WidgetSummarySnapshot

internal val WIDGET_REVISION_KEY = longPreferencesKey("widget_revision")

private val WidgetBg = ColorProvider(Color(0xFFFFFFFF))
private val WidgetSurface = ColorProvider(Color(0xFFF3F4F6))
private val WidgetAccentSoft = ColorProvider(Color(0xFFE0ECFF))
private val WidgetDangerSoft = ColorProvider(Color(0xFFFEE2E2))
private val WidgetOkSoft = ColorProvider(Color(0xFFDCFCE7))
private val WidgetText = ColorProvider(Color(0xFF111827))
private val WidgetTextDim = ColorProvider(Color(0xFF6B7280))
private val WidgetAccent = ColorProvider(Color(0xFF2563EB))
private val WidgetDanger = ColorProvider(Color(0xFFDC2626))
private val WidgetOk = ColorProvider(Color(0xFF16A34A))

/** Small (2x2) Jetpack Glance Home Screen status widget. */
class PocketAgentSmallWidget : GlanceAppWidget() {
    override val stateDefinition: GlanceStateDefinition<*> = PreferencesGlanceStateDefinition
    override val sizeMode: SizeMode = SizeMode.Exact

    override suspend fun provideGlance(context: Context, id: GlanceId) {
        val coordinator = (context.applicationContext as? PocketAgentApplication)?.widgetCoordinator
        provideContent {
            // Observe both Glance Preferences revision and live coordinator StateFlow so warm
            // sessions immediately recompose on App Lock, logout, server switch, or refresh.
            @Suppress("UNUSED_VARIABLE")
            val revision = currentState<Preferences>()[WIDGET_REVISION_KEY] ?: 0L
            val snapshot = if (coordinator != null) {
                val flowSnapshot by coordinator.effectiveSnapshotState.collectAsState()
                flowSnapshot
            } else {
                WidgetSummaryMapper.locked()
            }
            GlanceTheme {
                SmallWidgetBody(context = context, snapshot = snapshot)
            }
        }
    }

    override fun onCompositionError(
        context: Context,
        glanceId: GlanceId,
        appWidgetId: Int,
        throwable: Throwable,
    ) {
        val fallback = RemoteViews(context.packageName, android.R.layout.simple_list_item_1).apply {
            setTextViewText(android.R.id.text1, "PocketAgent")
        }
        AppWidgetManager.getInstance(context).updateAppWidget(appWidgetId, fallback)
    }
}

/** Medium (4x2) Jetpack Glance Home Screen status widget with counts & quick links. */
class PocketAgentMediumWidget : GlanceAppWidget() {
    override val stateDefinition: GlanceStateDefinition<*> = PreferencesGlanceStateDefinition
    override val sizeMode: SizeMode = SizeMode.Exact

    override suspend fun provideGlance(context: Context, id: GlanceId) {
        val coordinator = (context.applicationContext as? PocketAgentApplication)?.widgetCoordinator
        provideContent {
            @Suppress("UNUSED_VARIABLE")
            val revision = currentState<Preferences>()[WIDGET_REVISION_KEY] ?: 0L
            val snapshot = if (coordinator != null) {
                val flowSnapshot by coordinator.effectiveSnapshotState.collectAsState()
                flowSnapshot
            } else {
                WidgetSummaryMapper.locked()
            }
            GlanceTheme {
                MediumWidgetBody(context = context, snapshot = snapshot)
            }
        }
    }

    override fun onCompositionError(
        context: Context,
        glanceId: GlanceId,
        appWidgetId: Int,
        throwable: Throwable,
    ) {
        val fallback = RemoteViews(context.packageName, android.R.layout.simple_list_item_1).apply {
            setTextViewText(android.R.id.text1, "PocketAgent")
        }
        AppWidgetManager.getInstance(context).updateAppWidget(appWidgetId, fallback)
    }
}

class PocketAgentSmallWidgetReceiver : GlanceAppWidgetReceiver() {
    override val glanceAppWidget: GlanceAppWidget = PocketAgentSmallWidget()

    override fun onEnabled(context: Context) {
        super.onEnabled(context)
        (context.applicationContext as? PocketAgentApplication)?.widgetCoordinator?.let {
            it.schedulePeriodicRefresh()
            it.enqueueOneTimeRefresh()
        }
    }

    override fun onDisabled(context: Context) {
        super.onDisabled(context)
        (context.applicationContext as? PocketAgentApplication)?.widgetCoordinator?.cancelPeriodicRefreshIfNoWidgets()
    }
}

class PocketAgentMediumWidgetReceiver : GlanceAppWidgetReceiver() {
    override val glanceAppWidget: GlanceAppWidget = PocketAgentMediumWidget()

    override fun onEnabled(context: Context) {
        super.onEnabled(context)
        (context.applicationContext as? PocketAgentApplication)?.widgetCoordinator?.let {
            it.schedulePeriodicRefresh()
            it.enqueueOneTimeRefresh()
        }
    }

    override fun onDisabled(context: Context) {
        super.onDisabled(context)
        (context.applicationContext as? PocketAgentApplication)?.widgetCoordinator?.cancelPeriodicRefreshIfNoWidgets()
    }
}

class RefreshWidgetAction : ActionCallback {
    override suspend fun onAction(
        context: Context,
        glanceId: GlanceId,
        parameters: ActionParameters,
    ) {
        val app = context.applicationContext as? PocketAgentApplication ?: return
        app.widgetCoordinator.refreshNow(force = true)
    }
}

private fun openAppIntent(context: Context, deepLinkUri: String? = null): Intent =
    Intent(context, MainActivity::class.java).apply {
        action = Intent.ACTION_VIEW
        if (deepLinkUri != null) {
            data = Uri.parse(deepLinkUri)
        }
        flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
    }

@Composable
private fun SmallWidgetBody(
    context: Context,
    snapshot: WidgetSummarySnapshot,
) {
    val tapIntent = if (snapshot.showsCounts) {
        openAppIntent(context, "pocketagent://agents")
    } else {
        openAppIntent(context)
    }

    Column(
        modifier = GlanceModifier
            .fillMaxSize()
            .background(WidgetBg)
            .cornerRadius(20.dp)
            .clickable(actionStartActivity(tapIntent))
            .padding(12.dp),
        verticalAlignment = Alignment.Top,
    ) {
        Row(
            modifier = GlanceModifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                text = if (snapshot.showsCounts) snapshot.serverName else "PocketAgent",
                maxLines = 1,
                style = TextStyle(
                    color = WidgetText,
                    fontSize = 13.sp,
                    fontWeight = FontWeight.Bold,
                ),
                modifier = GlanceModifier.defaultWeight(),
            )
            StatusBadge(snapshot.reachability)
        }

        Spacer(modifier = GlanceModifier.height(10.dp))

        if (!snapshot.showsCounts) {
            RestrictedPlaceholder(
                reachability = snapshot.reachability,
                compact = true,
                modifier = GlanceModifier.defaultWeight(),
            )
        } else {
            Row(
                modifier = GlanceModifier.fillMaxWidth().defaultWeight(),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                CountTile(
                    label = "Need You",
                    count = snapshot.pendingApprovals,
                    highlighted = snapshot.pendingApprovals > 0,
                    modifier = GlanceModifier.defaultWeight(),
                )
                Spacer(modifier = GlanceModifier.width(8.dp))
                CountTile(
                    label = "Running",
                    count = snapshot.activeAgents,
                    highlighted = false,
                    accentWhenPositive = true,
                    modifier = GlanceModifier.defaultWeight(),
                )
            }
        }
    }
}

@Composable
private fun MediumWidgetBody(
    context: Context,
    snapshot: WidgetSummarySnapshot,
) {
    val tapIntent = if (snapshot.showsCounts) {
        openAppIntent(context, "pocketagent://agents")
    } else {
        openAppIntent(context)
    }

    Column(
        modifier = GlanceModifier
            .fillMaxSize()
            .background(WidgetBg)
            .cornerRadius(20.dp)
            .clickable(actionStartActivity(tapIntent))
            .padding(14.dp),
        verticalAlignment = Alignment.Top,
    ) {
        Row(
            modifier = GlanceModifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Column(modifier = GlanceModifier.defaultWeight()) {
                Text(
                    text = if (snapshot.showsCounts) snapshot.serverName else "PocketAgent",
                    maxLines = 1,
                    style = TextStyle(
                        color = WidgetText,
                        fontSize = 14.sp,
                        fontWeight = FontWeight.Bold,
                    ),
                )
                if (snapshot.showsCounts && snapshot.serverKind == ServerKind.HUB && snapshot.totalHosts > 0) {
                    Text(
                        text = "${snapshot.onlineHosts}/${snapshot.totalHosts} hosts online",
                        maxLines = 1,
                        style = TextStyle(color = WidgetTextDim, fontSize = 11.sp),
                    )
                }
            }
            StatusBadge(snapshot.reachability)
            if (snapshot.showsCounts) {
                Spacer(modifier = GlanceModifier.width(6.dp))
                Box(
                    modifier = GlanceModifier
                        .background(WidgetSurface)
                        .cornerRadius(8.dp)
                        .clickable(actionRunCallback<RefreshWidgetAction>())
                        .padding(horizontal = 8.dp, vertical = 4.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    Text(
                        text = "Refresh",
                        style = TextStyle(
                            color = WidgetAccent,
                            fontSize = 11.sp,
                            fontWeight = FontWeight.Medium,
                        ),
                    )
                }
            }
        }

        Spacer(modifier = GlanceModifier.height(10.dp))

        if (!snapshot.showsCounts) {
            RestrictedPlaceholder(
                reachability = snapshot.reachability,
                compact = false,
                modifier = GlanceModifier.defaultWeight(),
            )
        } else {
            Row(
                modifier = GlanceModifier.fillMaxWidth().defaultWeight(),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                CountTile(
                    label = "Need You",
                    count = snapshot.pendingApprovals,
                    highlighted = snapshot.pendingApprovals > 0,
                    modifier = GlanceModifier.defaultWeight(),
                )
                Spacer(modifier = GlanceModifier.width(6.dp))
                CountTile(
                    label = "Running",
                    count = snapshot.activeAgents,
                    highlighted = false,
                    accentWhenPositive = true,
                    modifier = GlanceModifier.defaultWeight(),
                )
                Spacer(modifier = GlanceModifier.width(6.dp))
                CountTile(
                    label = "Unread",
                    count = snapshot.unreadCount,
                    highlighted = false,
                    modifier = GlanceModifier.defaultWeight(),
                )
                Spacer(modifier = GlanceModifier.width(6.dp))
                CountTile(
                    label = "Queued",
                    count = snapshot.queuedCount,
                    highlighted = false,
                    modifier = GlanceModifier.defaultWeight(),
                )
            }

            Spacer(modifier = GlanceModifier.height(8.dp))

            Row(
                modifier = GlanceModifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                QuickLinkPill(
                    label = "Agents",
                    intent = openAppIntent(context, "pocketagent://agents"),
                    modifier = GlanceModifier.defaultWeight(),
                )
                Spacer(modifier = GlanceModifier.width(8.dp))
                QuickLinkPill(
                    label = "Quick Capture",
                    intent = openAppIntent(context, "pocketagent://native-capture"),
                    modifier = GlanceModifier.defaultWeight(),
                )
            }
        }
    }
}

@Composable
private fun StatusBadge(reachability: WidgetReachability) {
    val (bg, fg) = when (reachability) {
        WidgetReachability.ONLINE -> WidgetOkSoft to WidgetOk
        WidgetReachability.DEGRADED -> WidgetAccentSoft to WidgetAccent
        WidgetReachability.OFFLINE -> WidgetDangerSoft to WidgetDanger
        WidgetReachability.LOCKED,
        WidgetReachability.UNAUTHENTICATED,
        WidgetReachability.UNCONFIGURED,
        -> WidgetSurface to WidgetTextDim
    }
    Box(
        modifier = GlanceModifier
            .background(bg)
            .cornerRadius(8.dp)
            .padding(horizontal = 7.dp, vertical = 3.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text = reachability.shortLabel,
            style = TextStyle(
                color = fg,
                fontSize = 10.sp,
                fontWeight = FontWeight.Medium,
            ),
        )
    }
}

@Composable
private fun CountTile(
    label: String,
    count: Int,
    highlighted: Boolean,
    accentWhenPositive: Boolean = false,
    modifier: GlanceModifier = GlanceModifier,
) {
    val bg = when {
        highlighted -> WidgetDangerSoft
        accentWhenPositive && count > 0 -> WidgetAccentSoft
        else -> WidgetSurface
    }
    val valueColor = when {
        highlighted -> WidgetDanger
        accentWhenPositive && count > 0 -> WidgetAccent
        else -> WidgetText
    }

    Column(
        modifier = modifier
            .background(bg)
            .cornerRadius(12.dp)
            .padding(horizontal = 8.dp, vertical = 8.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(
            text = count.toString(),
            style = TextStyle(
                color = valueColor,
                fontSize = 20.sp,
                fontWeight = FontWeight.Bold,
            ),
        )
        Text(
            text = label,
            maxLines = 1,
            style = TextStyle(
                color = WidgetTextDim,
                fontSize = 10.sp,
                fontWeight = FontWeight.Medium,
            ),
        )
    }
}

@Composable
private fun QuickLinkPill(
    label: String,
    intent: Intent,
    modifier: GlanceModifier = GlanceModifier,
) {
    Box(
        modifier = modifier
            .background(WidgetSurface)
            .cornerRadius(10.dp)
            .clickable(actionStartActivity(intent))
            .padding(horizontal = 10.dp, vertical = 6.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text = label,
            maxLines = 1,
            style = TextStyle(
                color = WidgetText,
                fontSize = 11.sp,
                fontWeight = FontWeight.Medium,
            ),
        )
    }
}

@Composable
private fun RestrictedPlaceholder(
    reachability: WidgetReachability,
    compact: Boolean,
    modifier: GlanceModifier = GlanceModifier,
) {
    val headline = when (reachability) {
        WidgetReachability.LOCKED -> "Locked"
        WidgetReachability.UNAUTHENTICATED -> "Signed Out"
        WidgetReachability.UNCONFIGURED -> "Not Connected"
        else -> "PocketAgent"
    }
    val detail = when (reachability) {
        WidgetReachability.LOCKED -> "Unlock PocketAgent to view status"
        WidgetReachability.UNAUTHENTICATED -> "Open PocketAgent to sign in"
        WidgetReachability.UNCONFIGURED -> "Open PocketAgent to add a server"
        else -> "Open PocketAgent"
    }
    Box(
        modifier = modifier
            .fillMaxWidth()
            .background(WidgetSurface)
            .cornerRadius(12.dp)
            .padding(horizontal = 10.dp, vertical = if (compact) 12.dp else 16.dp),
        contentAlignment = Alignment.Center,
    ) {
        Column(horizontalAlignment = Alignment.CenterHorizontally) {
            Text(
                text = headline,
                style = TextStyle(
                    color = WidgetText,
                    fontSize = 13.sp,
                    fontWeight = FontWeight.Bold,
                ),
            )
            Spacer(modifier = GlanceModifier.height(3.dp))
            Text(
                text = detail,
                maxLines = 2,
                style = TextStyle(
                    color = WidgetTextDim,
                    fontSize = 11.sp,
                ),
            )
        }
    }
}
