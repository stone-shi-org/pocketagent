package com.shifamily.pocketagent.ui.fastpath

import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.spring
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.BarChart
import androidx.compose.material.icons.rounded.ChevronRight
import androidx.compose.material.icons.rounded.Info
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material.icons.rounded.Schedule
import androidx.compose.material.icons.rounded.Speed
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.testTagsAsResourceId
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.shifamily.pocketagent.core.AppLockPolicy
import com.shifamily.pocketagent.core.FleetHostItem
import com.shifamily.pocketagent.core.HostColorTagResolver
import com.shifamily.pocketagent.core.NativeHapticStyle
import com.shifamily.pocketagent.core.NativeUsageGaugeLayout
import com.shifamily.pocketagent.core.NativeUsageProviderSnapshot
import com.shifamily.pocketagent.core.NativeUsageSeverity
import com.shifamily.pocketagent.core.NativeUsageSpendBreakdown
import com.shifamily.pocketagent.core.NativeUsageStore
import com.shifamily.pocketagent.core.NativeUsageWindow
import com.shifamily.pocketagent.core.ServerKind
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.ui.chrome.HostColorBadgePill
import com.shifamily.pocketagent.ui.theme.PocketColors
import com.shifamily.pocketagent.ui.theme.LocalPocketColors
import com.shifamily.pocketagent.ui.theme.PocketColorPalette
import com.shifamily.pocketagent.ui.theme.PocketLightColorPalette
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import java.util.Locale
import kotlin.math.roundToInt

// ---- 120 Hz Circular Quota Ring Gauge (Matching Web `UsageBar.tsx`) ----

/**
 * Crisp, hardware-accelerated Compose Canvas concentric circular quota ring matching web Home
 * screen rings (`UsageBar.tsx`: 2-ring 5h/weekly for Claude & Codex, 4-ring model tier gauge
 * for Antigravity CLI) and iOS `NativeUsageRingGauge` (`PA-406`).
 */
@Composable
fun NativeUsageRingGauge(
    snapshot: NativeUsageProviderSnapshot,
    diameter: Dp = 44.dp,
    modifier: Modifier = Modifier,
) {
    val specs = snapshot.ringSpecs
    val animatedFractions = specs.map { spec ->
        val animated by animateFloatAsState(
            targetValue = spec.fractionUsed,
            animationSpec = spring(
                dampingRatio = Spring.DampingRatioNoBouncy,
                stiffness = Spring.StiffnessMediumLow,
            ),
            label = "usageRing_${spec.id}",
        )
        animated
    }

    val accessibilitySummary = remember(snapshot) {
        val windowsText = snapshot.ringSpecs.joinToString(", ") { spec ->
            val name = spec.window.label.ifEmpty { "Quota" }
            "$name ${spec.window.roundedPercentUsed}% used"
        }
        val hostPrefix = snapshot.hostLabel?.takeIf { it.isNotBlank() }?.let { "$it, " }.orEmpty()
        "$hostPrefix${snapshot.resolvedDisplayName}: $windowsText"
    }

    val colors = LocalPocketColors.current
    Box(
        contentAlignment = Alignment.Center,
        modifier = modifier
            .size(diameter)
            .testTag("usage.ring.${snapshot.provider.wireValue}")
            .clearAndSetSemantics { contentDescription = accessibilitySummary },
    ) {
        Canvas(modifier = Modifier.size(diameter)) {
            val scale = size.minDimension / 44f
            val center = Offset(size.width / 2f, size.height / 2f)

            specs.forEachIndexed { idx, spec ->
                val radiusPx = (spec.radius44.toFloat() * scale)
                val strokePx = maxOf(1.5f * density, spec.strokeWidth44.toFloat() * scale)
                val topLeft = Offset(center.x - radiusPx, center.y - radiusPx)
                val arcSize = Size(radiusPx * 2f, radiusPx * 2f)

                drawArc(
                    color = colors.Border,
                    startAngle = -90f,
                    sweepAngle = 360f,
                    useCenter = false,
                    topLeft = topLeft,
                    size = arcSize,
                    style = Stroke(width = strokePx, cap = StrokeCap.Round),
                )

                val fraction = animatedFractions[idx]
                if (fraction > 0f) {
                    drawArc(
                        color = usageStrokeColor(spec.severity, colors),
                        startAngle = -90f,
                        sweepAngle = 360f * fraction.coerceIn(0f, 1f),
                        useCenter = false,
                        topLeft = topLeft,
                        size = arcSize,
                        style = Stroke(width = strokePx, cap = StrokeCap.Round),
                    )
                }
            }
        }

        val labelScale = diameter.value / 44f
        Text(
            text = snapshot.abbreviation,
            fontSize = ((if (snapshot.isDenseFourRing) 9.5f else 11f) * labelScale).sp,
            fontWeight = FontWeight.Bold,
            color = usageLabelColor(snapshot.worstSeverity, colors),
            maxLines = 1,
        )
    }
}

fun usageStrokeColor(
    severity: NativeUsageSeverity,
    colors: PocketColorPalette = PocketLightColorPalette,
): Color = when (severity) {
    NativeUsageSeverity.OK -> colors.Accent
    NativeUsageSeverity.WARN -> colors.Warn
    NativeUsageSeverity.DANGER -> colors.Danger
}

fun usageLabelColor(
    severity: NativeUsageSeverity,
    colors: PocketColorPalette = PocketLightColorPalette,
): Color = when (severity) {
    NativeUsageSeverity.OK -> colors.Text
    NativeUsageSeverity.WARN -> colors.Warn
    NativeUsageSeverity.DANGER -> colors.Danger
}

// ---- Compact Summary Card Embedded in `NativeHomeScreen` Header ----

@Composable
fun NativeUsageSummaryCard(
    providers: List<NativeUsageProviderSnapshot>,
    hostLabel: String? = null,
    isLoading: Boolean = false,
    onTapExpand: () -> Unit,
    modifier: Modifier = Modifier,
) {
    Surface(
        onClick = onTapExpand,
        shape = RoundedCornerShape(12.dp),
        color = LocalPocketColors.current.Background,
        border = BorderStroke(1.dp, LocalPocketColors.current.Border),
        modifier = modifier
            .fillMaxWidth()
            .testTag("nativeHome.usageSummaryCard")
            .semantics(mergeDescendants = true) {
                contentDescription = "Usage and Quotas summary. Tap to inspect per-provider windows and resets."
            },
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 12.dp, vertical = 10.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Icon(
                    imageVector = Icons.Rounded.Speed,
                    contentDescription = null,
                    tint = LocalPocketColors.current.Accent,
                    modifier = Modifier.size(16.dp),
                )
                Text(
                    text = "Usage & Quotas",
                    style = MaterialTheme.typography.labelMedium,
                    fontWeight = FontWeight.SemiBold,
                    color = LocalPocketColors.current.Text,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Spacer(Modifier.weight(1f))
                val peak = providers.maxOfOrNull { it.worstPercentUsed }
                if (!hostLabel.isNullOrBlank()) {
                    Text(
                        text = hostLabel,
                        style = MaterialTheme.typography.labelSmall,
                        color = LocalPocketColors.current.TextDim,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                } else if (peak != null) {
                    Text(
                        text = "Peak ${peak.roundToInt()}%",
                        style = MaterialTheme.typography.labelSmall,
                        fontWeight = FontWeight.Medium,
                        fontFamily = FontFamily.Monospace,
                        color = LocalPocketColors.current.TextDim,
                        maxLines = 1,
                    )
                }
                Icon(
                    imageVector = Icons.Rounded.ChevronRight,
                    contentDescription = null,
                    tint = LocalPocketColors.current.TextDim,
                    modifier = Modifier.size(16.dp),
                )
            }

            if (providers.isEmpty() && isLoading) {
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(vertical = 6.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    CircularProgressIndicator(
                        modifier = Modifier.size(18.dp),
                        strokeWidth = 2.dp,
                        color = LocalPocketColors.current.Accent,
                    )
                }
            } else {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    providers.take(4).forEach { snapshot ->
                        Column(
                            modifier = Modifier.weight(1f),
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.spacedBy(4.dp),
                        ) {
                            NativeUsageRingGauge(snapshot = snapshot, diameter = 42.dp)
                            Text(
                                text = "${snapshot.worstPercentUsed.roundToInt()}%",
                                fontSize = 11.sp,
                                fontWeight = FontWeight.SemiBold,
                                fontFamily = FontFamily.Monospace,
                                color = usageLabelColor(snapshot.worstSeverity, LocalPocketColors.current),
                                maxLines = 1,
                            )
                        }
                    }
                }
            }
        }
    }
}

// ---- Tap-to-Expand Usage & Quota Detail Sheet ----

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun NativeUsageDetailSheet(
    usageStore: NativeUsageStore,
    profile: ServerProfile,
    knownHosts: List<FleetHostItem> = emptyList(),
    observedSessionSpend: NativeUsageSpendBreakdown? = null,
    isLocked: Boolean,
    onHaptic: (NativeHapticStyle) -> Unit = {},
    onDismiss: () -> Unit,
) {
    val state by usageStore.state.collectAsState()
    val scope = rememberCoroutineScope()
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)

    var nowMs by remember { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(Unit) {
        while (true) {
            delay(30_000L)
            nowMs = System.currentTimeMillis()
        }
    }

    LaunchedEffect(profile.id, isLocked) {
        if (isLocked || !AppLockPolicy.allowsUsagePresentation(isLocked = isLocked)) {
            usageStore.clearAll()
            onDismiss()
        } else if (!state.hasLoadedOnce) {
            usageStore.refresh(profile = profile, knownHosts = knownHosts)
        }
    }

    if (isLocked || !AppLockPolicy.allowsUsagePresentation(isLocked = isLocked)) {
        return
    }

    val groupedByHost = remember(state.providers, profile.kind) {
        val all = state.providers
        if (profile.kind != ServerKind.HUB) {
            if (all.isEmpty()) emptyList() else listOf(HostUsageGroup("local", null, null, all))
        } else {
            val map = LinkedHashMap<String, MutableList<NativeUsageProviderSnapshot>>()
            val meta = HashMap<String, Pair<String?, String?>>()
            for (item in all) {
                val key = item.hostId ?: "local"
                map.getOrPut(key) { mutableListOf() }.add(item)
                meta.putIfAbsent(key, (item.hostLabel ?: item.hostId) to item.hostId)
            }
            map.entries.map { (key, items) ->
                val (label, hostId) = meta[key] ?: (null to null)
                HostUsageGroup(key, label, hostId, items)
            }
        }
    }

    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = sheetState,
        containerColor = LocalPocketColors.current.Elevated,
        dragHandle = null,
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .navigationBarsPadding()
                .semantics { testTagsAsResourceId = true }
                .testTag("usageDetail.sheet"),
        ) {
            // Sheet header bar
            Surface(color = LocalPocketColors.current.Background) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 8.dp, vertical = 6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    IconButton(
                        onClick = {
                            onHaptic(NativeHapticStyle.LIGHT)
                            scope.launch { usageStore.refresh(profile = profile, knownHosts = knownHosts) }
                        },
                        enabled = !state.isLoading,
                        modifier = Modifier.testTag("usageDetail.refreshButton"),
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.Refresh,
                            contentDescription = "Refresh Usage",
                            tint = LocalPocketColors.current.Text,
                        )
                    }
                    Text(
                        text = "Usage & Quotas",
                        style = MaterialTheme.typography.titleMedium,
                        fontWeight = FontWeight.SemiBold,
                        color = LocalPocketColors.current.Text,
                        textAlign = TextAlign.Center,
                        modifier = Modifier.weight(1f),
                    )
                    TextButton(
                        onClick = onDismiss,
                        modifier = Modifier.testTag("usageDetail.doneButton"),
                    ) {
                        Text("Done", fontWeight = FontWeight.SemiBold, color = LocalPocketColors.current.Accent)
                    }
                }
            }
            HorizontalDivider(color = LocalPocketColors.current.Border)

            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .verticalScroll(rememberScrollState())
                    .padding(14.dp),
                verticalArrangement = Arrangement.spacedBy(14.dp),
            ) {
                if (state.isLoading && state.providers.isEmpty()) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(vertical = 40.dp),
                        horizontalArrangement = Arrangement.Center,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        CircularProgressIndicator(
                            modifier = Modifier.size(20.dp),
                            strokeWidth = 2.dp,
                            color = LocalPocketColors.current.Accent,
                        )
                        Spacer(Modifier.width(10.dp))
                        Text(
                            text = "Fetching provider quotas…",
                            style = MaterialTheme.typography.bodyMedium,
                            color = LocalPocketColors.current.TextDim,
                        )
                    }
                } else if (state.providers.isEmpty()) {
                    EmptyUsageCard()
                } else {
                    groupedByHost.forEach { group ->
                        Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                            if (!group.hostLabel.isNullOrBlank()) {
                                Row(
                                    modifier = Modifier.padding(horizontal = 4.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                ) {
                                    val badge = HostColorTagResolver.resolveBadge(
                                        profile = profile,
                                        hostId = group.hostId,
                                        hostLabel = group.hostLabel,
                                    )
                                    if (badge != null) {
                                        HostColorBadgePill(badge = badge, compact = true)
                                    } else {
                                        Text(
                                            text = group.hostLabel,
                                            style = MaterialTheme.typography.labelSmall,
                                            fontWeight = FontWeight.Bold,
                                            color = LocalPocketColors.current.TextDim,
                                        )
                                    }
                                }
                            }
                            group.providers.forEach { provider ->
                                ProviderDetailCard(provider = provider, nowMs = nowMs)
                            }
                        }
                    }
                }

                SpendBreakdownSection(
                    providers = state.providers,
                    observedSessionSpend = observedSessionSpend,
                )

                if (state.partialWarnings.isNotEmpty()) {
                    Column(
                        modifier = Modifier.padding(horizontal = 4.dp),
                        verticalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        state.partialWarnings.forEach { warning ->
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                Icon(
                                    imageVector = Icons.Rounded.Info,
                                    contentDescription = null,
                                    tint = LocalPocketColors.current.TextDim,
                                    modifier = Modifier.size(14.dp),
                                )
                                Text(
                                    text = warning,
                                    style = MaterialTheme.typography.labelSmall,
                                    color = LocalPocketColors.current.TextDim,
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}

private data class HostUsageGroup(
    val hostKey: String,
    val hostLabel: String?,
    val hostId: String?,
    val providers: List<NativeUsageProviderSnapshot>,
)

@Composable
private fun ProviderDetailCard(
    provider: NativeUsageProviderSnapshot,
    nowMs: Long,
) {
    Surface(
        shape = RoundedCornerShape(14.dp),
        color = LocalPocketColors.current.Background,
        border = BorderStroke(1.dp, LocalPocketColors.current.Border),
        modifier = Modifier
            .fillMaxWidth()
            .testTag("usageDetail.provider.${provider.provider.wireValue}"),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(14.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                if (provider.isRenderable) {
                    NativeUsageRingGauge(snapshot = provider, diameter = 54.dp)
                } else {
                    Surface(
                        shape = CircleShape,
                        color = Color.Transparent,
                        border = BorderStroke(3.dp, LocalPocketColors.current.Border),
                        modifier = Modifier.size(48.dp),
                    ) {
                        Box(contentAlignment = Alignment.Center) {
                            Text(
                                text = provider.abbreviation,
                                style = MaterialTheme.typography.labelMedium,
                                fontWeight = FontWeight.Bold,
                                color = LocalPocketColors.current.TextDim,
                            )
                        }
                    }
                }

                Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Text(
                            text = provider.resolvedDisplayName,
                            style = MaterialTheme.typography.titleSmall,
                            fontWeight = FontWeight.SemiBold,
                            color = LocalPocketColors.current.Text,
                        )
                        if (provider.isRenderable) {
                            val sevColor = usageStrokeColor(provider.worstSeverity, LocalPocketColors.current)
                            Surface(
                                shape = CircleShape,
                                color = sevColor.copy(alpha = 0.12f),
                            ) {
                                Text(
                                    text = "${provider.worstPercentUsed.roundToInt()}% peak",
                                    fontSize = 10.sp,
                                    fontWeight = FontWeight.SemiBold,
                                    fontFamily = FontFamily.Monospace,
                                    color = usageLabelColor(provider.worstSeverity, LocalPocketColors.current),
                                    modifier = Modifier.padding(horizontal = 7.dp, vertical = 2.dp),
                                )
                            }
                        } else {
                            Surface(shape = CircleShape, color = LocalPocketColors.current.Elevated) {
                                Text(
                                    text = "Unavailable",
                                    fontSize = 10.sp,
                                    fontWeight = FontWeight.SemiBold,
                                    color = LocalPocketColors.current.TextDim,
                                    modifier = Modifier.padding(horizontal = 7.dp, vertical = 2.dp),
                                )
                            }
                        }
                    }

                    val hostLbl = provider.hostLabel
                    val errMsg = provider.error
                    if (!hostLbl.isNullOrBlank()) {
                        Text(
                            text = "Host: $hostLbl",
                            style = MaterialTheme.typography.labelSmall,
                            color = LocalPocketColors.current.TextDim,
                        )
                    } else if (!provider.available && !errMsg.isNullOrBlank()) {
                        Text(
                            text = errMsg,
                            style = MaterialTheme.typography.labelSmall,
                            color = LocalPocketColors.current.TextDim,
                            maxLines = 3,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
            }

            if (provider.isRenderable) {
                Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    provider.effectiveWindows.forEach { window ->
                        UsageWindowRow(window = window, nowMs = nowMs)
                    }
                }

                val spend = provider.spend
                if (spend != null && spend.hasAnyMetric) {
                    HorizontalDivider(color = LocalPocketColors.current.Border)
                    SpendMetricsRow(title = "Provider Billing & Tokens", breakdown = spend)
                }
            }
        }
    }
}

@Composable
private fun UsageWindowRow(
    window: NativeUsageWindow,
    nowMs: Long,
) {
    val color = usageStrokeColor(window.severity, LocalPocketColors.current)
    val countdown = remember(window, nowMs) {
        NativeUsageGaugeLayout.formatResetCountdown(window = window, nowMs = nowMs)
    }

    Column(verticalArrangement = Arrangement.spacedBy(5.dp)) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                text = window.label.ifEmpty { "Quota Window" },
                style = MaterialTheme.typography.bodySmall,
                fontWeight = FontWeight.SemiBold,
                color = LocalPocketColors.current.Text,
                modifier = Modifier.weight(1f),
            )
            Text(
                text = "${window.roundedPercentUsed}% used",
                style = MaterialTheme.typography.labelSmall,
                fontWeight = FontWeight.Bold,
                fontFamily = FontFamily.Monospace,
                color = color,
            )
            Spacer(Modifier.width(4.dp))
            Text(
                text = "(${window.percentRemaining.roundToInt()}% left)",
                style = MaterialTheme.typography.labelSmall,
                fontFamily = FontFamily.Monospace,
                color = LocalPocketColors.current.TextDim,
            )
        }

        Box(
            modifier = Modifier
                .fillMaxWidth()
                .height(7.dp)
                .clip(CircleShape)
                .background(LocalPocketColors.current.Border),
        ) {
            val fraction = (window.clampedPercentUsed / 100.0).toFloat().coerceIn(0f, 1f)
            if (fraction > 0f) {
                Box(
                    modifier = Modifier
                        .fillMaxWidth(fraction)
                        .height(7.dp)
                        .clip(CircleShape)
                        .background(color),
                )
            }
        }

        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(5.dp),
        ) {
            if (countdown != null) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(3.dp),
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Schedule,
                        contentDescription = null,
                        tint = LocalPocketColors.current.Accent,
                        modifier = Modifier.size(12.dp),
                    )
                    Text(
                        text = "Resets $countdown",
                        style = MaterialTheme.typography.labelSmall,
                        fontWeight = FontWeight.Medium,
                        color = LocalPocketColors.current.Accent,
                        maxLines = 1,
                    )
                }
            }
            val resetLbl = window.resetsAtLabel?.trim()
            if (!resetLbl.isNullOrEmpty() &&
                (countdown == null || !resetLbl.equals(countdown, ignoreCase = true))
            ) {
                Text(
                    text = if (countdown != null) "($resetLbl)" else "Resets $resetLbl",
                    style = MaterialTheme.typography.labelSmall,
                    color = LocalPocketColors.current.TextDim,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f, fill = false),
                )
            }
            Spacer(Modifier.weight(1f))
            val tz = window.timezone
            if (!tz.isNullOrBlank()) {
                Text(
                    text = tz,
                    style = MaterialTheme.typography.labelSmall,
                    color = LocalPocketColors.current.TextDim,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }

        val spend = window.spend
        if (spend != null && spend.hasAnyMetric) {
            SpendMetricsRow(title = null, breakdown = spend)
        }
    }
}

@Composable
private fun SpendBreakdownSection(
    providers: List<NativeUsageProviderSnapshot>,
    observedSessionSpend: NativeUsageSpendBreakdown?,
) {
    val providerSpend = remember(providers) {
        var totalSpend = 0.0
        var hasSpend = false
        var totalBudget = 0.0
        var hasBudget = false
        var totalTokens = 0L
        var hasTokens = false
        var totalIn = 0L
        var hasIn = false
        var totalOut = 0L
        var hasOut = false
        for (p in providers) {
            val s = p.spend ?: continue
            s.spendUsd?.let { totalSpend += it; hasSpend = true }
            s.budgetUsd?.let { totalBudget += it; hasBudget = true }
            s.totalTokens?.let { totalTokens += it; hasTokens = true }
            s.inputTokens?.let { totalIn += it; hasIn = true }
            s.outputTokens?.let { totalOut += it; hasOut = true }
        }
        if (!hasSpend && !hasBudget && !hasTokens && !hasIn && !hasOut) {
            null
        } else {
            NativeUsageSpendBreakdown(
                spendUsd = if (hasSpend) totalSpend else null,
                budgetUsd = if (hasBudget) totalBudget else null,
                totalTokens = if (hasTokens) totalTokens else null,
                inputTokens = if (hasIn) totalIn else null,
                outputTokens = if (hasOut) totalOut else null,
            )
        }
    }

    Surface(
        shape = RoundedCornerShape(14.dp),
        color = LocalPocketColors.current.Background,
        border = BorderStroke(1.dp, LocalPocketColors.current.Border),
        modifier = Modifier
            .fillMaxWidth()
            .testTag("usageDetail.spendSection"),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(14.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Icon(
                    imageVector = Icons.Rounded.BarChart,
                    contentDescription = null,
                    tint = LocalPocketColors.current.Accent,
                    modifier = Modifier.size(18.dp),
                )
                Text(
                    text = "Spend & Token Breakdown",
                    style = MaterialTheme.typography.titleSmall,
                    fontWeight = FontWeight.SemiBold,
                    color = LocalPocketColors.current.Text,
                )
            }

            if (providerSpend != null) {
                SpendMetricsRow(title = "Reported by Providers", breakdown = providerSpend)
            }

            if (observedSessionSpend != null && observedSessionSpend.hasAnyMetric) {
                SpendMetricsRow(title = "Active Native Chat Session (In-Memory)", breakdown = observedSessionSpend)
            }

            if (providerSpend == null && (observedSessionSpend == null || !observedSessionSpend.hasAnyMetric)) {
                Text(
                    text = "Connected CLI providers report percentage rate-limit windows rather than live USD/token billing totals. Active Native Chat turn costs and token counts appear here automatically during a session.",
                    style = MaterialTheme.typography.bodySmall,
                    color = LocalPocketColors.current.TextDim,
                )
            }
        }
    }
}

@Composable
private fun SpendMetricsRow(
    title: String?,
    breakdown: NativeUsageSpendBreakdown,
) {
    Column(verticalArrangement = Arrangement.spacedBy(5.dp)) {
        if (!title.isNullOrBlank()) {
            Text(
                text = title,
                style = MaterialTheme.typography.labelSmall,
                fontWeight = FontWeight.SemiBold,
                color = LocalPocketColors.current.TextDim,
            )
        }
        Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            breakdown.spendUsd?.let {
                MetricChip(label = "Spend", value = String.format(Locale.US, "$%.4f", it))
            }
            breakdown.budgetUsd?.let {
                MetricChip(label = "Budget", value = String.format(Locale.US, "$%.2f", it))
            }
            val totalTok = breakdown.totalTokens
            if (totalTok != null) {
                MetricChip(label = "Tokens", value = formatTokenCount(totalTok))
            } else {
                breakdown.inputTokens?.let { MetricChip(label = "In", value = formatTokenCount(it)) }
                breakdown.outputTokens?.let { MetricChip(label = "Out", value = formatTokenCount(it)) }
            }
        }
    }
}

@Composable
private fun MetricChip(label: String, value: String) {
    Surface(
        shape = RoundedCornerShape(8.dp),
        color = LocalPocketColors.current.Elevated,
    ) {
        Column(
            modifier = Modifier.padding(PaddingValues(horizontal = 10.dp, vertical = 6.dp)),
            verticalArrangement = Arrangement.spacedBy(1.dp),
        ) {
            Text(text = label, fontSize = 10.sp, color = LocalPocketColors.current.TextDim)
            Text(
                text = value,
                style = MaterialTheme.typography.labelMedium,
                fontWeight = FontWeight.Bold,
                fontFamily = FontFamily.Monospace,
                color = LocalPocketColors.current.Text,
            )
        }
    }
}

@Composable
private fun EmptyUsageCard() {
    Surface(
        shape = RoundedCornerShape(14.dp),
        color = LocalPocketColors.current.Background,
        border = BorderStroke(1.dp, LocalPocketColors.current.Border),
        modifier = Modifier
            .fillMaxWidth()
            .testTag("usageDetail.emptyState"),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 16.dp, vertical = 32.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Icon(
                imageVector = Icons.Rounded.Speed,
                contentDescription = null,
                tint = LocalPocketColors.current.TextDim,
                modifier = Modifier.size(28.dp),
            )
            Text(
                text = "No provider quota readings available yet.",
                style = MaterialTheme.typography.titleSmall,
                fontWeight = FontWeight.SemiBold,
                color = LocalPocketColors.current.Text,
                textAlign = TextAlign.Center,
            )
            Text(
                text = "Claude, Codex, and Antigravity CLI report rate-limit rings once authenticated on the host.",
                style = MaterialTheme.typography.bodySmall,
                color = LocalPocketColors.current.TextDim,
                textAlign = TextAlign.Center,
            )
        }
    }
}

private fun formatTokenCount(count: Long): String = when {
    count >= 1_000_000L -> String.format(Locale.US, "%.1fM", count / 1_000_000.0)
    count >= 1_000L -> String.format(Locale.US, "%.1fk", count / 1_000.0)
    else -> count.toString()
}
