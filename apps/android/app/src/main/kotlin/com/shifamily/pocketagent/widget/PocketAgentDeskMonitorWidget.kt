package com.shifamily.pocketagent.widget

import android.appwidget.AppWidgetManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.widget.RemoteViews
import androidx.annotation.DrawableRes
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.stringPreferencesKey
import androidx.glance.ColorFilter
import androidx.glance.GlanceId
import androidx.glance.GlanceModifier
import androidx.glance.GlanceTheme
import androidx.glance.Image
import androidx.glance.ImageProvider
import androidx.glance.LocalSize
import androidx.glance.action.clickable
import androidx.glance.appwidget.GlanceAppWidget
import androidx.glance.appwidget.GlanceAppWidgetReceiver
import androidx.glance.appwidget.SizeMode
import androidx.glance.appwidget.action.actionRunCallback
import androidx.glance.appwidget.action.actionStartActivity
import androidx.glance.appwidget.cornerRadius
import androidx.glance.appwidget.provideContent
import androidx.glance.background
import androidx.glance.color.ColorProvider
import androidx.glance.currentState
import androidx.glance.layout.Alignment
import androidx.glance.layout.Box
import androidx.glance.layout.Column
import androidx.glance.layout.Row
import androidx.glance.layout.Spacer
import androidx.glance.layout.fillMaxHeight
import androidx.glance.layout.fillMaxSize
import androidx.glance.layout.fillMaxWidth
import androidx.glance.layout.height
import androidx.glance.layout.padding
import androidx.glance.layout.size
import androidx.glance.layout.width
import androidx.glance.state.GlanceStateDefinition
import androidx.glance.state.PreferencesGlanceStateDefinition
import androidx.glance.text.FontWeight
import androidx.glance.text.Text
import androidx.glance.text.TextStyle
import androidx.glance.unit.ColorProvider as GlanceColorProvider
import com.shifamily.pocketagent.MainActivity
import com.shifamily.pocketagent.PocketAgentApplication
import com.shifamily.pocketagent.R
import com.shifamily.pocketagent.core.DeskMonitorCIBadgeState
import com.shifamily.pocketagent.core.DeskMonitorColorTone
import com.shifamily.pocketagent.core.DeskMonitorDisplayMode
import com.shifamily.pocketagent.core.DeskMonitorIcon
import com.shifamily.pocketagent.core.DeskMonitorWidgetModel
import com.shifamily.pocketagent.core.WidgetSummaryMapper
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter

internal val DESK_MONITOR_MODE_KEY = stringPreferencesKey("desk_monitor_mode")

// ---- Automatic Day (Light) / Night (Low-Glare OLED Dim) Color Palette ----

private val DeskBg = ColorProvider(day = Color(0xFFFFFFFF), night = Color(0xFF000000))
private val DeskTileBg = ColorProvider(day = Color(0xFFF4F4F6), night = Color(0xFF0E1015))
private val DeskTileAlertBg = ColorProvider(day = Color(0xFFFEF3C7), night = Color(0xFF1F1608))
private val DeskTileDangerBg = ColorProvider(day = Color(0xFFFEE2E2), night = Color(0xFF210C0C))
private val DeskTileActiveBg = ColorProvider(day = Color(0xFFE0ECFF), night = Color(0xFF0B1726))
private val DeskChipBg = ColorProvider(day = Color(0xFFEDEEF2), night = Color(0xFF14171F))

private val DeskTextPrimary = ColorProvider(day = Color(0xFF0B0B0D), night = Color(0xFFC2C6CF))
private val DeskTextSecondary = ColorProvider(day = Color(0xFF6B7280), night = Color(0xFF7B808A))

private val DeskToneAmber = ColorProvider(day = Color(0xFFB26A00), night = Color(0xFFC98A3A))
private val DeskToneRed = ColorProvider(day = Color(0xFFDC2626), night = Color(0xFFC75B56))
private val DeskToneBlue = ColorProvider(day = Color(0xFF0A66FF), night = Color(0xFF6394D9))
private val DeskToneGreen = ColorProvider(day = Color(0xFF16A34A), night = Color(0xFF5FA678))
private val DeskToneNeutral = ColorProvider(day = Color(0xFF52525B), night = Color(0xFF8C909A))

private val DeskTimeFormatter: DateTimeFormatter = DateTimeFormatter.ofPattern("HH:mm")

/**
 * Glanceable large-format Android Docked / Pixel Tablet Hub-Mode & Android 16 Lock-Screen
 * Desk Monitor Glance AppWidget (`PA-386`, mirrors iOS `PA-359` `PocketAgentStandByWidget`).
 *
 * Security & privacy invariants:
 * - Strictly counts-only `WidgetSummarySnapshot` + CI build counts (`ciStatusKnown`-gated so
 *   unreachable hosts or failed CI fetches never fabricate "CI OK").
 * - ZERO private strings: never renders server names, URLs, host labels, repo names, branches,
 *   prompts, commands, or note content.
 * - Strictly neutral/hidden (`LOCKED` / `UNLOCK APP`) whenever App Lock is active.
 * - Offers ONLY interactive Refresh (`RefreshWidgetAction`, 15 s throttled) and deep links to
 *   `pocketagent://inbox` & `pocketagent://agents` — NEVER Approve or Deny.
 * - Automatic Light (daytime) / Dim-Night (OLED true-black low-glare) styling via Glance
 *   day/night `ColorProvider`.
 */
class PocketAgentDeskMonitorWidget : GlanceAppWidget() {
    override val stateDefinition: GlanceStateDefinition<*> = PreferencesGlanceStateDefinition
    override val sizeMode: SizeMode = SizeMode.Exact

    override suspend fun provideGlance(context: Context, id: GlanceId) {
        val app = context.applicationContext as? PocketAgentApplication
        val coordinator = app?.widgetCoordinator
        val appLockManager = app?.appLockManager
        provideContent {
            val prefs = currentState<Preferences>()
            @Suppress("UNUSED_VARIABLE")
            val revision = prefs[WIDGET_REVISION_KEY] ?: 0L
            val snapshot = if (coordinator != null) {
                val flowSnapshot by coordinator.effectiveSnapshotState.collectAsState()
                flowSnapshot
            } else {
                WidgetSummaryMapper.locked()
            }
            val model = DeskMonitorWidgetModel.from(
                snapshot = snapshot,
                displayMode = DeskMonitorDisplayMode.LIGHT,
                isDockedFullBleed = false,
                isAppLockEnabled = appLockManager?.isEnabled ?: true,
                isAppLocked = appLockManager?.isLocked ?: true,
            )
            val size = LocalSize.current
            GlanceTheme {
                DeskMonitorGlanceBody(
                    context = context,
                    model = model,
                    isCompact = size.width < 230.dp,
                )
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

class PocketAgentDeskMonitorWidgetReceiver : GlanceAppWidgetReceiver() {
    override val glanceAppWidget: GlanceAppWidget = PocketAgentDeskMonitorWidget()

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

@Composable
private fun DeskMonitorGlanceBody(
    context: Context,
    model: DeskMonitorWidgetModel,
    isCompact: Boolean,
) {
    val primaryIntent = openDeskDeepLinkIntent(context, model.primaryDeepLinkUri)
    val toneColor = deskColorForTone(model.tone)

    Column(
        modifier = GlanceModifier
            .fillMaxSize()
            .background(DeskBg)
            .cornerRadius(22.dp)
            .clickable(actionStartActivity(primaryIntent))
            .padding(if (isCompact) 12.dp else 16.dp),
        verticalAlignment = Alignment.Top,
    ) {
        // Header: Status icon + fixed uppercase badge + optional Hub host ratio + Refresh button
        Row(
            modifier = GlanceModifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Image(
                provider = ImageProvider(deskIconRes(model.statusIcon)),
                contentDescription = model.statusBadgeText,
                colorFilter = ColorFilter.tint(toneColor),
                modifier = GlanceModifier.size(16.dp),
            )
            Spacer(modifier = GlanceModifier.width(6.dp))
            Text(
                text = model.statusBadgeText,
                maxLines = 1,
                style = TextStyle(
                    color = toneColor,
                    fontSize = 12.sp,
                    fontWeight = FontWeight.Bold,
                ),
            )
            if (!isCompact && model.hostsCountBadge != null) {
                Spacer(modifier = GlanceModifier.width(6.dp))
                Text(
                    text = "· ${model.hostsCountBadge}",
                    maxLines = 1,
                    style = TextStyle(
                        color = DeskTextSecondary,
                        fontSize = 11.sp,
                        fontWeight = FontWeight.Medium,
                    ),
                )
            }
            Spacer(modifier = GlanceModifier.defaultWeight())
            val updatedAt = model.lastUpdatedAtEpochMs
            if (!isCompact && updatedAt != null) {
                Text(
                    text = formatClockTime(updatedAt),
                    maxLines = 1,
                    style = TextStyle(
                        color = DeskTextSecondary,
                        fontSize = 11.sp,
                        fontWeight = FontWeight.Medium,
                    ),
                )
                Spacer(modifier = GlanceModifier.width(6.dp))
            }
            Box(
                modifier = GlanceModifier
                    .size(28.dp)
                    .background(DeskChipBg)
                    .cornerRadius(14.dp)
                    .clickable(actionRunCallback<RefreshWidgetAction>()),
                contentAlignment = Alignment.Center,
            ) {
                Image(
                    provider = ImageProvider(R.drawable.ic_widget_refresh),
                    contentDescription = "Refresh desk monitor",
                    colorFilter = ColorFilter.tint(DeskTextPrimary),
                    modifier = GlanceModifier.size(15.dp),
                )
            }
        }

        Spacer(modifier = GlanceModifier.height(10.dp))

        if (model.isRestricted) {
            Box(
                modifier = GlanceModifier
                    .fillMaxWidth()
                    .defaultWeight()
                    .background(DeskTileBg)
                    .cornerRadius(16.dp)
                    .padding(14.dp),
                contentAlignment = Alignment.Center,
            ) {
                Column(horizontalAlignment = Alignment.CenterHorizontally) {
                    Image(
                        provider = ImageProvider(deskIconRes(model.statusIcon)),
                        contentDescription = null,
                        colorFilter = ColorFilter.tint(DeskTextPrimary),
                        modifier = GlanceModifier.size(28.dp),
                    )
                    Spacer(modifier = GlanceModifier.height(6.dp))
                    Text(
                        text = model.restrictedHeadline ?: model.statusBadgeText,
                        maxLines = 1,
                        style = TextStyle(
                            color = DeskTextPrimary,
                            fontSize = 18.sp,
                            fontWeight = FontWeight.Bold,
                        ),
                    )
                    Spacer(modifier = GlanceModifier.height(2.dp))
                    Text(
                        text = "POCKETAGENT",
                        maxLines = 1,
                        style = TextStyle(
                            color = DeskTextSecondary,
                            fontSize = 11.sp,
                            fontWeight = FontWeight.Medium,
                        ),
                    )
                }
            }
        } else if (isCompact) {
            // Compact Lock-Screen / 2x2 hero layout
            Column(
                modifier = GlanceModifier
                    .fillMaxWidth()
                    .defaultWeight(),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    text = (model.heroCount ?: 0).toString(),
                    maxLines = 1,
                    style = TextStyle(
                        color = if (model.hasBlockingApprovalAlert || model.ciBadge.isFailure) {
                            toneColor
                        } else {
                            DeskTextPrimary
                        },
                        fontSize = 44.sp,
                        fontWeight = FontWeight.Bold,
                    ),
                )
                Text(
                    text = model.heroCaption,
                    maxLines = 1,
                    style = TextStyle(
                        color = DeskTextSecondary,
                        fontSize = 11.sp,
                        fontWeight = FontWeight.Bold,
                    ),
                )
                if (model.ciBadge.isVisible) {
                    Spacer(modifier = GlanceModifier.height(6.dp))
                    DeskCIBadgeRow(model.ciBadge)
                }
            }
        } else {
            // Expanded large-format dual-deck layout: Active Agents + Approvals & CI Status
            Row(
                modifier = GlanceModifier
                    .fillMaxWidth()
                    .defaultWeight(),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                // Left deck: Fleet Active Agents -> pocketagent://agents
                Column(
                    modifier = GlanceModifier
                        .defaultWeight()
                        .fillMaxHeight()
                        .background(if (model.activeAgentsCount > 0) DeskTileActiveBg else DeskTileBg)
                        .cornerRadius(16.dp)
                        .clickable(actionStartActivity(openDeskDeepLinkIntent(context, model.agentsDeepLinkUri)))
                        .padding(12.dp),
                    verticalAlignment = Alignment.Top,
                ) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Image(
                            provider = ImageProvider(R.drawable.ic_desk_running),
                            contentDescription = null,
                            colorFilter = ColorFilter.tint(
                                if (model.activeAgentsCount > 0) DeskToneBlue else DeskTextSecondary,
                            ),
                            modifier = GlanceModifier.size(13.dp),
                        )
                        Spacer(modifier = GlanceModifier.width(4.dp))
                        Text(
                            text = "ACTIVE",
                            maxLines = 1,
                            style = TextStyle(
                                color = DeskTextSecondary,
                                fontSize = 11.sp,
                                fontWeight = FontWeight.Bold,
                            ),
                        )
                    }
                    Spacer(modifier = GlanceModifier.defaultWeight())
                    Text(
                        text = model.activeAgentsCount.toString(),
                        maxLines = 1,
                        style = TextStyle(
                            color = DeskTextPrimary,
                            fontSize = 40.sp,
                            fontWeight = FontWeight.Bold,
                        ),
                    )
                    Text(
                        text = if (model.activeAgentsCount == 1) "AGENT" else "AGENTS",
                        maxLines = 1,
                        style = TextStyle(
                            color = DeskTextSecondary,
                            fontSize = 11.sp,
                            fontWeight = FontWeight.Bold,
                        ),
                    )
                }

                Spacer(modifier = GlanceModifier.width(10.dp))

                // Right deck: Blocking Approvals + CI Build Status -> pocketagent://inbox
                val rightTileBg = when {
                    model.hasBlockingApprovalAlert -> DeskTileAlertBg
                    model.ciBadge.isFailure -> DeskTileDangerBg
                    else -> DeskTileBg
                }
                Column(
                    modifier = GlanceModifier
                        .defaultWeight()
                        .fillMaxHeight()
                        .background(rightTileBg)
                        .cornerRadius(16.dp)
                        .clickable(actionStartActivity(openDeskDeepLinkIntent(context, model.inboxDeepLinkUri)))
                        .padding(12.dp),
                    verticalAlignment = Alignment.Top,
                ) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Image(
                            provider = ImageProvider(
                                if (model.hasBlockingApprovalAlert) {
                                    R.drawable.ic_desk_approval
                                } else {
                                    R.drawable.ic_desk_ci_pass
                                },
                            ),
                            contentDescription = null,
                            colorFilter = ColorFilter.tint(
                                if (model.hasBlockingApprovalAlert) DeskToneAmber else DeskTextSecondary,
                            ),
                            modifier = GlanceModifier.size(13.dp),
                        )
                        Spacer(modifier = GlanceModifier.width(4.dp))
                        Text(
                            text = "APPROVALS",
                            maxLines = 1,
                            style = TextStyle(
                                color = if (model.hasBlockingApprovalAlert) DeskToneAmber else DeskTextSecondary,
                                fontSize = 11.sp,
                                fontWeight = FontWeight.Bold,
                            ),
                        )
                    }
                    Spacer(modifier = GlanceModifier.defaultWeight())
                    Text(
                        text = model.pendingApprovalsCount.toString(),
                        maxLines = 1,
                        style = TextStyle(
                            color = if (model.hasBlockingApprovalAlert) DeskToneAmber else DeskTextPrimary,
                            fontSize = 40.sp,
                            fontWeight = FontWeight.Bold,
                        ),
                    )
                    if (model.ciBadge.isVisible) {
                        Spacer(modifier = GlanceModifier.height(4.dp))
                        DeskCIBadgeRow(model.ciBadge)
                    } else {
                        Text(
                            text = "INBOX",
                            maxLines = 1,
                            style = TextStyle(
                                color = DeskTextSecondary,
                                fontSize = 11.sp,
                                fontWeight = FontWeight.Bold,
                            ),
                        )
                    }
                }
            }
        }

        // Bottom deep-link bar (Inbox + Agents only — strictly NEVER Allow/Deny)
        if (!isCompact && !model.isRestricted) {
            Spacer(modifier = GlanceModifier.height(8.dp))
            Row(
                modifier = GlanceModifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                DeskDeepLinkChip(
                    label = "Inbox",
                    iconRes = R.drawable.ic_desk_inbox,
                    intent = openDeskDeepLinkIntent(context, model.inboxDeepLinkUri),
                    modifier = GlanceModifier.defaultWeight(),
                )
                Spacer(modifier = GlanceModifier.width(8.dp))
                DeskDeepLinkChip(
                    label = "Agents",
                    iconRes = R.drawable.ic_widget_approvals,
                    intent = openDeskDeepLinkIntent(context, model.agentsDeepLinkUri),
                    modifier = GlanceModifier.defaultWeight(),
                )
            }
        }
    }
}

@Composable
private fun DeskCIBadgeRow(badge: DeskMonitorCIBadgeState) {
    val tint = deskColorForTone(badge.tone)
    val icon = badge.icon ?: DeskMonitorIcon.CI_IDLE
    Row(
        modifier = GlanceModifier
            .background(DeskChipBg)
            .cornerRadius(8.dp)
            .padding(horizontal = 6.dp, vertical = 3.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Image(
            provider = ImageProvider(deskIconRes(icon)),
            contentDescription = null,
            colorFilter = ColorFilter.tint(tint),
            modifier = GlanceModifier.size(11.dp),
        )
        Spacer(modifier = GlanceModifier.width(4.dp))
        Text(
            text = badge.shortLabel,
            maxLines = 1,
            style = TextStyle(
                color = tint,
                fontSize = 10.sp,
                fontWeight = FontWeight.Bold,
            ),
        )
    }
}

@Composable
private fun DeskDeepLinkChip(
    label: String,
    @DrawableRes iconRes: Int,
    intent: Intent,
    modifier: GlanceModifier = GlanceModifier,
) {
    Row(
        modifier = modifier
            .background(DeskChipBg)
            .cornerRadius(10.dp)
            .clickable(actionStartActivity(intent))
            .padding(horizontal = 10.dp, vertical = 6.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Image(
            provider = ImageProvider(iconRes),
            contentDescription = null,
            colorFilter = ColorFilter.tint(DeskTextPrimary),
            modifier = GlanceModifier.size(13.dp),
        )
        Spacer(modifier = GlanceModifier.width(5.dp))
        Text(
            text = label,
            maxLines = 1,
            style = TextStyle(
                color = DeskTextPrimary,
                fontSize = 11.sp,
                fontWeight = FontWeight.Medium,
            ),
        )
    }
}

private fun openDeskDeepLinkIntent(context: Context, uri: String): Intent =
    Intent(context, MainActivity::class.java).apply {
        action = Intent.ACTION_VIEW
        data = Uri.parse(uri)
        flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
    }

private fun deskColorForTone(tone: DeskMonitorColorTone): GlanceColorProvider = when (tone) {
    DeskMonitorColorTone.AMBER -> DeskToneAmber
    DeskMonitorColorTone.RED -> DeskToneRed
    DeskMonitorColorTone.BLUE -> DeskToneBlue
    DeskMonitorColorTone.GREEN -> DeskToneGreen
    DeskMonitorColorTone.NEUTRAL -> DeskToneNeutral
}

@DrawableRes
private fun deskIconRes(icon: DeskMonitorIcon): Int = when (icon) {
    DeskMonitorIcon.APPROVAL_ALERT -> R.drawable.ic_desk_approval
    DeskMonitorIcon.CI_FAIL -> R.drawable.ic_desk_ci_fail
    DeskMonitorIcon.CI_RUNNING, DeskMonitorIcon.RUNNING -> R.drawable.ic_desk_running
    DeskMonitorIcon.CI_PASS, DeskMonitorIcon.IDLE, DeskMonitorIcon.CI_IDLE -> R.drawable.ic_desk_ci_pass
    DeskMonitorIcon.OFFLINE -> R.drawable.ic_desk_offline
    DeskMonitorIcon.LOCKED, DeskMonitorIcon.SIGN_IN, DeskMonitorIcon.SETUP -> R.drawable.ic_widget_lock
}

private fun formatClockTime(epochMs: Long): String = try {
    DeskTimeFormatter.format(Instant.ofEpochMilli(epochMs).atZone(ZoneId.systemDefault()))
} catch (_: Exception) {
    ""
}
