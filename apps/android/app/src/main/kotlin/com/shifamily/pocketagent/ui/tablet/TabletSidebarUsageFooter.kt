package com.shifamily.pocketagent.ui.tablet

import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Info
import androidx.compose.material.icons.rounded.Lock
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material.icons.rounded.WarningAmber
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.shifamily.pocketagent.core.AppLockPolicy
import com.shifamily.pocketagent.core.FleetHostItem
import com.shifamily.pocketagent.core.HostColorTagResolver
import com.shifamily.pocketagent.core.NativeHapticStyle
import com.shifamily.pocketagent.core.NativeUsageProviderSnapshot
import com.shifamily.pocketagent.core.NativeUsageSpendBreakdown
import com.shifamily.pocketagent.core.NativeUsageStore
import com.shifamily.pocketagent.core.NativeUsageWindow
import com.shifamily.pocketagent.core.ServerKind
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.core.SidebarUsageLine
import com.shifamily.pocketagent.core.SidebarUsageLineBuilder
import com.shifamily.pocketagent.core.SidebarUsageMeterTone
import com.shifamily.pocketagent.core.TabletWideLayoutPolicy
import com.shifamily.pocketagent.ui.chrome.DesktopTooltipBox
import com.shifamily.pocketagent.ui.chrome.HostColorBadgePill
import com.shifamily.pocketagent.ui.theme.LocalPocketColors
import com.shifamily.pocketagent.ui.theme.pocketHoverAndFocusRing
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/**
 * Quiet pinned bottom usage footer inside [TabletWideSidebar] (`PA-452`, mirroring
 * iOS `IPadSidebarUsageFooterView`).
 *
 * - Below 80%: provider name, percentage, and thin 4 dp neutral bar.
 * - At or above 80%: turns warning orange and surfaces the compact reset countdown.
 * - Tapping opens [TabletUsageDetailSheet] with every provider, all windows, and Today's Cost.
 * - Completely hidden while App Lock is active or when no provider reports usage.
 */
@Composable
fun TabletSidebarUsageFooter(
    usageStore: NativeUsageStore,
    profile: ServerProfile,
    isLocked: Boolean,
    selectedHostId: String?,
    openChatHostId: String?,
    openChatAgentId: String?,
    openChatModelId: String?,
    knownHosts: List<FleetHostItem>,
    observedSessionSpend: NativeUsageSpendBreakdown?,
    reducedMotion: Boolean = false,
    onHaptic: (NativeHapticStyle) -> Unit = {},
    modifier: Modifier = Modifier,
) {
    val usageState by usageStore.state.collectAsState()
    var showDetailSheet by remember { mutableStateOf(false) }
    var nowMs by remember { mutableLongStateOf(System.currentTimeMillis()) }

    LaunchedEffect(isLocked, profile.id) {
        if (isLocked) {
            showDetailSheet = false
        }
    }
    LaunchedEffect(profile.id) {
        showDetailSheet = false
    }

    val hasRenderable = !isLocked && usageState.renderableProviders.isNotEmpty()
    LaunchedEffect(hasRenderable) {
        if (!hasRenderable) return@LaunchedEffect
        while (true) {
            nowMs = System.currentTimeMillis()
            delay(30_000L)
        }
    }

    val line = remember(
        isLocked,
        usageState.providers,
        profile.kind,
        selectedHostId,
        openChatHostId,
        openChatAgentId,
        openChatModelId,
        nowMs,
    ) {
        SidebarUsageLineBuilder.build(
            isLocked = isLocked,
            providers = usageState.providers,
            isHub = profile.kind == ServerKind.HUB,
            selectedHostId = selectedHostId,
            openChatHostId = openChatHostId,
            openChatAgentId = openChatAgentId,
            openChatModelId = openChatModelId,
            nowMs = nowMs,
        )
    }

    if (line != null && !isLocked) {
        TabletSidebarUsageLineRow(
            line = line,
            reducedMotion = reducedMotion,
            onClick = {
                if (AppLockPolicy.allowsUsagePresentation(isLocked = isLocked)) {
                    onHaptic(NativeHapticStyle.LIGHT)
                    showDetailSheet = true
                }
            },
            modifier = modifier,
        )
    }

    if (showDetailSheet && !isLocked) {
        TabletUsageDetailSheet(
            usageStore = usageStore,
            profile = profile,
            isLocked = isLocked,
            knownHosts = knownHosts,
            observedSessionSpend = observedSessionSpend,
            nowMs = nowMs,
            reducedMotion = reducedMotion,
            onHaptic = onHaptic,
            onDismiss = { showDetailSheet = false },
        )
    }
}

@Composable
private fun TabletSidebarUsageLineRow(
    line: SidebarUsageLine,
    reducedMotion: Boolean,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = LocalPocketColors.current
    val isWarn = line.isWarning
    val textColor = if (isWarn) colors.Warn else colors.TextDim
    val barColor = if (isWarn) colors.Warn else colors.TextDim.copy(alpha = 0.65f)
    val trackColor = colors.Text.copy(alpha = if (colors.isDark) 0.14f else 0.10f)
    val animatedFraction by animateFloatAsState(
        targetValue = line.fraction,
        animationSpec = tween(durationMillis = if (reducedMotion) 0 else 200),
        label = "tabletUsageFooterFraction",
    )

    Column(
        modifier = modifier
            .fillMaxWidth()
            .background(colors.SidebarSurface),
    ) {
        HorizontalDivider(color = colors.Border)
        DesktopTooltipBox(tooltipText = "View Usage & Today's Cost") {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(min = TabletWideLayoutPolicy.MIN_TAP_TARGET_DP.dp)
                    .pocketHoverAndFocusRing(
                        shape = RoundedCornerShape(0.dp),
                        isDarkSurface = colors.isDark,
                    )
                    .clickable(role = Role.Button, onClick = onClick)
                    .padding(horizontal = 14.dp, vertical = 10.dp)
                    .testTag("tabletWide.sidebar.usageLine")
                    .semantics(mergeDescendants = true) {
                        contentDescription = line.accessibilityLabel
                    },
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Text(
                        text = line.providerDisplayName,
                        style = MaterialTheme.typography.labelMedium,
                        color = textColor,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f, fill = false),
                    )
                    Spacer(Modifier.size(6.dp))
                    Text(
                        text = "${line.roundedPercent}%",
                        style = MaterialTheme.typography.labelMedium.copy(fontFamily = FontFamily.Monospace),
                        color = textColor,
                        maxLines = 1,
                    )
                }

                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(4.dp)
                        .clip(CircleShape)
                        .background(trackColor),
                ) {
                    if (animatedFraction > 0f) {
                        Box(
                            modifier = Modifier
                                .fillMaxWidth(fraction = animatedFraction.coerceIn(0.02f, 1f))
                                .height(4.dp)
                                .clip(CircleShape)
                                .background(barColor),
                        )
                    }
                }

                val resetText = line.resetText
                if (isWarn && !resetText.isNullOrBlank()) {
                    Text(
                        text = resetText,
                        style = MaterialTheme.typography.labelSmall,
                        color = colors.Warn,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun TabletUsageDetailSheet(
    usageStore: NativeUsageStore,
    profile: ServerProfile,
    isLocked: Boolean,
    knownHosts: List<FleetHostItem>,
    observedSessionSpend: NativeUsageSpendBreakdown?,
    nowMs: Long,
    reducedMotion: Boolean,
    onHaptic: (NativeHapticStyle) -> Unit,
    onDismiss: () -> Unit,
) {
    val colors = LocalPocketColors.current
    val usageState by usageStore.state.collectAsState()
    val scope = rememberCoroutineScope()
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)

    LaunchedEffect(profile.id, isLocked) {
        if (isLocked || !AppLockPolicy.allowsUsagePresentation(isLocked = isLocked)) {
            usageStore.clearAll()
            onDismiss()
        } else if (!usageState.hasLoadedOnce) {
            usageStore.refresh(profile = profile, knownHosts = knownHosts)
        }
    }

    val groupedByHost = remember(usageState.providers, profile.kind) {
        val all = usageState.providers
        if (profile.kind != ServerKind.HUB) {
            if (all.isEmpty()) emptyList() else listOf(UsageHostGroup("local", null, null, all))
        } else {
            val map = LinkedHashMap<String, MutableList<NativeUsageProviderSnapshot>>()
            val labels = HashMap<String, Pair<String?, String?>>()
            for (item in all) {
                val key = item.hostId ?: "local"
                map.getOrPut(key) { mutableListOf() }.add(item)
                if (key !in labels) labels[key] = item.hostId to (item.hostLabel ?: item.hostId)
            }
            map.entries.map { (key, list) ->
                val (hId, hLabel) = labels[key] ?: (null to null)
                UsageHostGroup(key = key, hostId = hId, hostLabel = hLabel, providers = list)
            }
        }
    }

    val costSummary = remember(usageState.providers, observedSessionSpend) {
        SidebarUsageLineBuilder.buildCostSummary(
            providers = usageState.providers,
            observedSessionSpend = observedSessionSpend,
        )
    }

    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = sheetState,
        containerColor = colors.Background,
        contentColor = colors.Text,
        modifier = Modifier.testTag("tabletWide.usageSheet"),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .widthIn(max = 520.dp)
                .padding(bottom = 24.dp),
        ) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 16.dp, vertical = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Text(
                    text = "Usage",
                    style = MaterialTheme.typography.titleMedium,
                    fontWeight = FontWeight.SemiBold,
                    color = colors.Text,
                )
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    DesktopTooltipBox(tooltipText = "Refresh Usage") {
                        IconButton(
                            onClick = {
                                if (!isLocked) {
                                    onHaptic(NativeHapticStyle.LIGHT)
                                    scope.launch {
                                        usageStore.refresh(profile = profile, knownHosts = knownHosts)
                                    }
                                }
                            },
                            enabled = !isLocked && !usageState.isLoading,
                            modifier = Modifier
                                .size(TabletWideLayoutPolicy.MIN_TAP_TARGET_DP.dp)
                                .pocketHoverAndFocusRing(
                                    shape = CircleShape,
                                    isDarkSurface = colors.isDark,
                                    enabled = !isLocked && !usageState.isLoading,
                                )
                                .testTag("tabletWide.usageSheet.refreshButton"),
                        ) {
                            if (usageState.isLoading) {
                                CircularProgressIndicator(
                                    strokeWidth = 2.dp,
                                    color = colors.Accent,
                                    modifier = Modifier.size(18.dp),
                                )
                            } else {
                                Icon(
                                    imageVector = Icons.Rounded.Refresh,
                                    contentDescription = "Refresh Usage",
                                    tint = colors.Text,
                                )
                            }
                        }
                    }
                    TextButton(
                        onClick = onDismiss,
                        modifier = Modifier
                            .heightIn(min = TabletWideLayoutPolicy.MIN_TAP_TARGET_DP.dp)
                            .pocketHoverAndFocusRing(
                                shape = RoundedCornerShape(10.dp),
                                isDarkSurface = colors.isDark,
                            )
                            .testTag("tabletWide.usageSheet.doneButton"),
                    ) {
                        Text("Done", fontWeight = FontWeight.SemiBold, color = colors.Accent)
                    }
                }
            }

            HorizontalDivider(color = colors.Border)

            if (isLocked) {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(32.dp),
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Icon(Icons.Rounded.Lock, contentDescription = null, tint = colors.TextDim)
                    Text(
                        text = "Unlock PocketAgent to view usage.",
                        style = MaterialTheme.typography.bodyMedium,
                        color = colors.TextDim,
                    )
                }
            } else {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .verticalScroll(rememberScrollState())
                        .padding(16.dp),
                    verticalArrangement = Arrangement.spacedBy(16.dp),
                ) {
                    when {
                        usageState.isLoading && usageState.providers.isEmpty() -> {
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(vertical = 24.dp),
                                horizontalArrangement = Arrangement.Center,
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                CircularProgressIndicator(
                                    strokeWidth = 2.dp,
                                    color = colors.Accent,
                                    modifier = Modifier.size(18.dp),
                                )
                                Spacer(Modifier.size(10.dp))
                                Text(
                                    text = "Fetching provider usage…",
                                    style = MaterialTheme.typography.bodyMedium,
                                    color = colors.TextDim,
                                )
                            }
                        }

                        usageState.providers.isEmpty() -> {
                            Column(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(vertical = 16.dp),
                                horizontalAlignment = Alignment.CenterHorizontally,
                                verticalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                Text(
                                    text = "No provider usage reported.",
                                    style = MaterialTheme.typography.titleSmall,
                                    fontWeight = FontWeight.SemiBold,
                                    color = colors.Text,
                                )
                                Text(
                                    text = "Claude, Codex, Gemini, and Antigravity CLI report limits once authenticated on the host.",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = colors.TextDim,
                                )
                            }
                        }

                        else -> {
                            for (group in groupedByHost) {
                                Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                                    if (!group.hostLabel.isNullOrBlank()) {
                                        val badge = HostColorTagResolver.resolveBadge(
                                            profile = profile,
                                            hostId = group.hostId,
                                            hostLabel = group.hostLabel,
                                        )
                                        if (badge != null) {
                                            HostColorBadgePill(
                                                badge = badge,
                                                isDarkSurface = colors.isDark,
                                                compact = true,
                                            )
                                        } else {
                                            Text(
                                                text = group.hostLabel,
                                                style = MaterialTheme.typography.labelMedium,
                                                fontWeight = FontWeight.SemiBold,
                                                color = colors.TextDim,
                                            )
                                        }
                                    }
                                    for (provider in group.providers) {
                                        UsageProviderDetailSection(
                                            provider = provider,
                                            nowMs = nowMs,
                                            reducedMotion = reducedMotion,
                                        )
                                    }
                                }
                            }
                        }
                    }

                    HorizontalDivider(color = colors.Border)

                    Column(
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                        modifier = Modifier.testTag("tabletWide.usageSheet.spendSection"),
                    ) {
                        Text(
                            text = "Today's Cost",
                            style = MaterialTheme.typography.labelMedium,
                            fontWeight = FontWeight.SemiBold,
                            color = colors.TextDim,
                        )
                        costSummary.providerSpend?.let { spend ->
                            UsageSpendRow(title = "Providers", breakdown = spend)
                        }
                        costSummary.sessionSpend?.let { spend ->
                            UsageSpendRow(title = "Open chat", breakdown = spend)
                        }
                        if (!costSummary.hasAnyData) {
                            Text(
                                text = "No cost reported yet. Connected CLI providers report rate-limit windows; active chat costs appear here as turns complete.",
                                style = MaterialTheme.typography.bodySmall,
                                color = colors.TextDim,
                            )
                        }
                    }

                    if (!usageState.errorMessage.isNullOrBlank() && usageState.providers.isEmpty()) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            Icon(
                                imageVector = Icons.Rounded.WarningAmber,
                                contentDescription = null,
                                tint = colors.Warn,
                                modifier = Modifier.size(16.dp),
                            )
                            Text(
                                text = usageState.errorMessage.orEmpty(),
                                style = MaterialTheme.typography.bodySmall,
                                color = colors.Warn,
                            )
                        }
                    }

                    if (usageState.partialWarnings.isNotEmpty()) {
                        Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                            for (warn in usageState.partialWarnings) {
                                Row(
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                                ) {
                                    Icon(
                                        imageVector = Icons.Rounded.Info,
                                        contentDescription = null,
                                        tint = colors.TextDim,
                                        modifier = Modifier.size(14.dp),
                                    )
                                    Text(
                                        text = warn,
                                        style = MaterialTheme.typography.labelSmall,
                                        color = colors.TextDim,
                                    )
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun UsageProviderDetailSection(
    provider: NativeUsageProviderSnapshot,
    nowMs: Long,
    reducedMotion: Boolean,
) {
    val colors = LocalPocketColors.current
    Column(
        verticalArrangement = Arrangement.spacedBy(8.dp),
        modifier = Modifier.testTag("tabletWide.usageSheet.provider.${provider.provider.wireValue}"),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Text(
                text = provider.resolvedDisplayName,
                style = MaterialTheme.typography.titleSmall,
                fontWeight = FontWeight.SemiBold,
                color = colors.Text,
            )
            if (!provider.isRenderable) {
                Text(
                    text = "Unavailable",
                    style = MaterialTheme.typography.labelSmall,
                    color = colors.TextDim,
                )
            }
        }

        if (provider.isRenderable) {
            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                for (window in provider.effectiveWindows) {
                    UsageWindowMeterRow(window = window, nowMs = nowMs, reducedMotion = reducedMotion)
                }
            }
            provider.spend?.takeIf { it.hasAnyMetric }?.let { spend ->
                UsageSpendRow(title = "Billing", breakdown = spend)
            }
        } else {
            val providerError = provider.error
            if (!providerError.isNullOrBlank()) {
                Text(
                    text = providerError,
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.TextDim,
                )
            }
        }
    }
}

@Composable
private fun UsageWindowMeterRow(
    window: NativeUsageWindow,
    nowMs: Long,
    reducedMotion: Boolean,
) {
    val colors = LocalPocketColors.current
    val isWarn = SidebarUsageLineBuilder.meterTone(window.clampedPercentUsed) == SidebarUsageMeterTone.WARN
    val barColor = if (isWarn) colors.Warn else colors.TextDim.copy(alpha = 0.65f)
    val trackColor = colors.Text.copy(alpha = if (colors.isDark) 0.14f else 0.10f)
    val valueColor = if (isWarn) colors.Warn else colors.Text
    val resetDetail = remember(window, nowMs) { SidebarUsageLineBuilder.formatResetDetail(window, nowMs) }
    val title = window.label.trim().ifEmpty { "Limit" }
    val fraction by animateFloatAsState(
        targetValue = (window.clampedPercentUsed / 100.0).coerceIn(0.0, 1.0).toFloat(),
        animationSpec = tween(durationMillis = if (reducedMotion) 0 else 200),
        label = "tabletUsageWindowFraction",
    )

    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Text(
                text = title,
                style = MaterialTheme.typography.bodySmall,
                color = colors.TextDim,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f, fill = false),
            )
            Spacer(Modifier.size(8.dp))
            Text(
                text = "${window.roundedPercentUsed}%",
                style = MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace),
                color = valueColor,
            )
        }

        Box(
            modifier = Modifier
                .fillMaxWidth()
                .height(4.dp)
                .clip(CircleShape)
                .background(trackColor),
        ) {
            if (fraction > 0f) {
                Box(
                    modifier = Modifier
                        .fillMaxWidth(fraction = fraction.coerceIn(0.02f, 1f))
                        .height(4.dp)
                        .clip(CircleShape)
                        .background(barColor),
                )
            }
        }

        if (!resetDetail.isNullOrBlank()) {
            Text(
                text = resetDetail,
                fontSize = 11.sp,
                color = if (isWarn) colors.Warn else colors.TextDim,
                maxLines = 2,
            )
        }

        window.spend?.takeIf { it.hasAnyMetric }?.let { spend ->
            UsageSpendRow(title = null, breakdown = spend)
        }
    }
}

@Composable
private fun UsageSpendRow(
    title: String?,
    breakdown: NativeUsageSpendBreakdown,
) {
    val colors = LocalPocketColors.current
    val costText = breakdown.spendUsd?.let { SidebarUsageLineBuilder.formatUsd(it) }
    val budgetText = breakdown.budgetUsd?.let { SidebarUsageLineBuilder.formatUsd(it) }
    val tokenText = SidebarUsageLineBuilder.formatTokens(breakdown)
    val primaryValue = when {
        costText != null && budgetText != null -> "$costText / $budgetText"
        costText != null -> costText
        budgetText != null -> "Budget $budgetText"
        else -> tokenText ?: "—"
    }

    Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            if (title != null) {
                Text(
                    text = title,
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.TextDim,
                )
            } else {
                Spacer(Modifier.size(1.dp))
            }
            Text(
                text = primaryValue,
                style = MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace),
                color = colors.Text,
            )
        }
        if (costText != null && tokenText != null) {
            Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                Text(
                    text = tokenText,
                    fontSize = 11.sp,
                    fontFamily = FontFamily.Monospace,
                    color = colors.TextDim,
                )
            }
        }
    }
}

private data class UsageHostGroup(
    val key: String,
    val hostId: String?,
    val hostLabel: String?,
    val providers: List<NativeUsageProviderSnapshot>,
)
