package com.shifamily.pocketagent.core

import java.time.ZoneId
import java.util.Locale

// ---- Pinned Bottom Sidebar Usage Line & Today's Cost Summary (PA-452, mirrors MacSidebarUsageLineBuilder) ----

/** Meter color tone shared by the sidebar usage line and usage popover (>= 80% -> WARN). */
enum class SidebarUsageMeterTone(val wireValue: String) {
    NEUTRAL("neutral"),
    WARN("warn"),
}

/** Aggregated "Today's Cost" summary displayed inside the usage sheet/popover. */
data class UsageCostSummary(
    val providerSpend: NativeUsageSpendBreakdown? = null,
    val sessionSpend: NativeUsageSpendBreakdown? = null,
    val totalCostText: String? = null,
    val totalTokenText: String? = null,
) {
    val hasAnyData: Boolean
        get() = providerSpend?.hasAnyMetric == true || sessionSpend?.hasAnyMetric == true
}

/**
 * Resolved presentation model for the pinned bottom-of-sidebar usage line (`PA-452`):
 * - Below 80%: provider name, percent, and a calm neutral 4 dp bar (no reset countdown).
 * - From 80%: turns warning orange and surfaces the compact reset countdown.
 * - Hidden (`null`) while App Lock is active or when no provider reports usage.
 */
data class SidebarUsageLine(
    val provider: NativeUsageProviderKind,
    val providerDisplayName: String,
    val windowLabel: String,
    val percentUsed: Double,
    val roundedPercent: Int,
    val fraction: Float,
    val tone: SidebarUsageMeterTone,
    /** Populated strictly when [isWarning] is true (`>= 80%`). */
    val resetText: String?,
    /** Full reset string used in tooltips, popover rows, and accessibility regardless of threshold. */
    val fullResetDetail: String?,
    val tooltip: String,
    val accessibilityLabel: String,
) {
    val isWarning: Boolean
        get() = tone == SidebarUsageMeterTone.WARN
}

/** Pure-JVM selection & formatting logic for the sidebar bottom usage line and Today's Cost. */
object SidebarUsageLineBuilder {
    const val WARNING_THRESHOLD_PERCENT: Double = NativeUsageSeverity.WARN_THRESHOLD

    fun meterTone(percentUsed: Double): SidebarUsageMeterTone =
        if (percentUsed.isFinite() && percentUsed >= WARNING_THRESHOLD_PERCENT) {
            SidebarUsageMeterTone.WARN
        } else {
            SidebarUsageMeterTone.NEUTRAL
        }

    /** Maps an agent ID, display name, or optional model ID to a [NativeUsageProviderKind]. */
    fun resolveProviderKind(
        agentId: String?,
        modelId: String? = null,
    ): NativeUsageProviderKind? {
        val rawAgent = nonEmpty(agentId)
        if (rawAgent != null) {
            NativeUsageProviderKind.fromRawAgentId(rawAgent)?.let { return it }
            val lower = rawAgent.lowercase(Locale.US)
            if (lower.contains("claude")) return NativeUsageProviderKind.CLAUDE
            if (lower.contains("codex")) return NativeUsageProviderKind.CODEX
            if (lower.contains("antigravity") || lower == "agy") return NativeUsageProviderKind.AGY
            if (lower.contains("gemini")) return NativeUsageProviderKind.GEMINI
        }
        val rawModel = nonEmpty(modelId)
        if (rawModel != null) {
            val lower = rawModel.lowercase(Locale.US)
            if (lower.contains("claude")) return NativeUsageProviderKind.CLAUDE
            if (lower.contains("codex")) return NativeUsageProviderKind.CODEX
            if (lower.contains("antigravity") || lower.startsWith("agy")) return NativeUsageProviderKind.AGY
            if (lower.contains("gemini")) return NativeUsageProviderKind.GEMINI
        }
        return null
    }

    /**
     * Picks the fullest limit window of [provider] (deterministic tie-break: prefers 5h
     * window, then earliest window order).
     */
    fun fullestWindow(provider: NativeUsageProviderSnapshot): NativeUsageWindow? {
        val windows = provider.effectiveWindows
        var best = windows.firstOrNull() ?: return null
        for (i in 1 until windows.size) {
            val candidate = windows[i]
            if (candidate.clampedPercentUsed > best.clampedPercentUsed) {
                best = candidate
            } else if (candidate.clampedPercentUsed == best.clampedPercentUsed &&
                NativeUsageGaugeLayout.isFiveHourLabel(candidate.label) &&
                !NativeUsageGaugeLayout.isFiveHourLabel(best.label)
            ) {
                best = candidate
            }
        }
        return best
    }

    /**
     * Picks the provider and its fullest limit window for the sidebar usage footer:
     * - Scopes to `openChatHostId ?: selectedHostId` on Hub when non-empty.
     * - Prefers the open chat's provider when that provider reports usage on that host.
     * - Otherwise (when [fallbackToFullestWhenPreferredUnavailable] is true), picks the
     *   fullest reporting provider with deterministic tie-breaking by canonical provider order.
     */
    fun selectProviderAndWindow(
        providers: List<NativeUsageProviderSnapshot>,
        isHub: Boolean,
        selectedHostId: String?,
        openChatHostId: String? = null,
        openChatAgentId: String? = null,
        openChatModelId: String? = null,
        fallbackToFullestWhenPreferredUnavailable: Boolean = true,
    ): Pair<NativeUsageProviderSnapshot, NativeUsageWindow>? {
        val effectiveHostId = nonEmpty(openChatHostId) ?: nonEmpty(selectedHostId)
        val scoped = if (isHub && effectiveHostId != null) {
            providers.filter { it.isRenderable && it.hostId == effectiveHostId }
        } else {
            providers.filter { it.isRenderable }
        }
        if (scoped.isEmpty()) return null

        val preferredKind = resolveProviderKind(agentId = openChatAgentId, modelId = openChatModelId)
        val candidates = if (preferredKind != null) {
            val matching = scoped.filter { it.provider == preferredKind }
            when {
                matching.isNotEmpty() -> matching
                fallbackToFullestWhenPreferredUnavailable -> scoped
                else -> return null
            }
        } else {
            scoped
        }

        var best: Pair<NativeUsageProviderSnapshot, NativeUsageWindow>? = null
        for (provider in candidates) {
            val window = fullestWindow(provider) ?: continue
            val current = best
            if (current == null) {
                best = provider to window
            } else if (window.clampedPercentUsed > current.second.clampedPercentUsed) {
                best = provider to window
            } else if (window.clampedPercentUsed == current.second.clampedPercentUsed) {
                val lhsRank = provider.provider.ordinal
                val rhsRank = current.first.provider.ordinal
                if (lhsRank < rhsRank ||
                    (lhsRank == rhsRank &&
                        provider.resolvedDisplayName.compareTo(current.first.resolvedDisplayName, ignoreCase = true) < 0)
                ) {
                    best = provider to window
                }
            }
        }
        return best
    }

    fun compactWindowName(rawLabel: String?): String {
        val label = nonEmpty(rawLabel) ?: return "limit"
        if (NativeUsageGaugeLayout.isFiveHourLabel(label)) return "5h limit"
        if (NativeUsageGaugeLayout.isWeeklyLabel(label)) return "weekly limit"
        return label
    }

    fun compactResetText(
        window: NativeUsageWindow,
        nowMs: Long = System.currentTimeMillis(),
        defaultZone: ZoneId = ZoneId.systemDefault(),
    ): String? {
        val countdown = NativeUsageGaugeLayout.formatResetCountdown(window, nowMs, defaultZone)
        if (countdown != null) return "Resets $countdown"
        val rawLabel = nonEmpty(window.resetsAtLabel)
        if (rawLabel != null) return "Resets $rawLabel"
        return null
    }

    fun formatResetDetail(
        window: NativeUsageWindow,
        nowMs: Long = System.currentTimeMillis(),
        defaultZone: ZoneId = ZoneId.systemDefault(),
    ): String? {
        val countdown = NativeUsageGaugeLayout.formatResetCountdown(window, nowMs, defaultZone)
        val rawLabel = nonEmpty(window.resetsAtLabel)
        return when {
            countdown != null && rawLabel != null -> "Resets $countdown ($rawLabel)"
            countdown != null -> "Resets $countdown"
            rawLabel != null -> "Resets $rawLabel"
            else -> null
        }
    }

    /**
     * Builds the bottom-of-sidebar usage line, or returns `null` (hidden) while locked
     * or when no provider reports usage.
     */
    fun build(
        isLocked: Boolean,
        providers: List<NativeUsageProviderSnapshot>,
        isHub: Boolean,
        selectedHostId: String?,
        openChatHostId: String? = null,
        openChatAgentId: String? = null,
        openChatModelId: String? = null,
        nowMs: Long = System.currentTimeMillis(),
        defaultZone: ZoneId = ZoneId.systemDefault(),
    ): SidebarUsageLine? {
        if (isLocked || !AppLockPolicy.allowsUsagePresentation(isLocked = isLocked)) return null
        val (provider, window) = selectProviderAndWindow(
            providers = providers,
            isHub = isHub,
            selectedHostId = selectedHostId,
            openChatHostId = openChatHostId,
            openChatAgentId = openChatAgentId,
            openChatModelId = openChatModelId,
            fallbackToFullestWhenPreferredUnavailable = true,
        ) ?: return null

        val tone = meterTone(window.clampedPercentUsed)
        val isWarning = tone == SidebarUsageMeterTone.WARN
        val percent = window.roundedPercentUsed
        val windowName = compactWindowName(window.label)
        val fullReset = formatResetDetail(window, nowMs, defaultZone)
        val compactReset = if (isWarning) compactResetText(window, nowMs, defaultZone) else null

        val tooltipParts = listOfNotNull(
            "${provider.resolvedDisplayName} · $windowName: $percent% used",
            fullReset,
            "Tap for all providers and today's cost",
        )

        val a11yParts = mutableListOf(
            if (isWarning) "${provider.resolvedDisplayName} usage warning" else "${provider.resolvedDisplayName} usage",
            "$windowName $percent percent used",
        )
        if (isWarning) {
            (compactReset ?: fullReset)?.let { a11yParts.add(it) }
        }

        return SidebarUsageLine(
            provider = provider.provider,
            providerDisplayName = provider.resolvedDisplayName,
            windowLabel = windowName,
            percentUsed = window.clampedPercentUsed,
            roundedPercent = percent,
            fraction = (window.clampedPercentUsed / 100.0).coerceIn(0.0, 1.0).toFloat(),
            tone = tone,
            resetText = compactReset,
            fullResetDetail = fullReset,
            tooltip = tooltipParts.joinToString(" · "),
            accessibilityLabel = a11yParts.joinToString(", "),
        )
    }

    /** Aggregates Today's Cost from provider-reported spend and any in-memory session spend. */
    fun buildCostSummary(
        providers: List<NativeUsageProviderSnapshot>,
        observedSessionSpend: NativeUsageSpendBreakdown?,
    ): UsageCostSummary {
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

        for (provider in providers) {
            val s = provider.spend ?: continue
            s.spendUsd?.takeIf { it.isFinite() }?.let { totalSpend += it; hasSpend = true }
            s.budgetUsd?.takeIf { it.isFinite() }?.let { totalBudget += it; hasBudget = true }
            s.totalTokens?.let { totalTokens += it; hasTokens = true }
            s.inputTokens?.let { totalIn += it; hasIn = true }
            s.outputTokens?.let { totalOut += it; hasOut = true }
        }

        val providerSpend = if (hasSpend || hasBudget || hasTokens || hasIn || hasOut) {
            NativeUsageSpendBreakdown(
                spendUsd = if (hasSpend) totalSpend else null,
                budgetUsd = if (hasBudget) totalBudget else null,
                totalTokens = if (hasTokens) totalTokens else null,
                inputTokens = if (hasIn) totalIn else null,
                outputTokens = if (hasOut) totalOut else null,
            )
        } else {
            null
        }

        val sessionSpend = observedSessionSpend?.takeIf { it.hasAnyMetric }
        val headlineSpend = providerSpend?.spendUsd ?: sessionSpend?.spendUsd
        val totalCostText = headlineSpend?.let { formatUsd(it) }
        val primaryTokens = providerSpend ?: sessionSpend
        val totalTokenText = primaryTokens?.let { formatTokens(it) }

        return UsageCostSummary(
            providerSpend = providerSpend,
            sessionSpend = sessionSpend,
            totalCostText = totalCostText,
            totalTokenText = totalTokenText,
        )
    }

    fun formatUsd(usd: Double): String? {
        if (!usd.isFinite() || usd < 0.0) return null
        if (usd == 0.0) return "$0.00"
        return if (usd >= 0.01) {
            String.format(Locale.US, "$%.2f", usd)
        } else {
            String.format(Locale.US, "$%.4f", usd)
        }
    }

    fun formatTokens(breakdown: NativeUsageSpendBreakdown): String? {
        val total = breakdown.totalTokens
        if (total != null && total > 0L) {
            return "${formatCount(total)} tokens"
        }
        val parts = mutableListOf<String>()
        breakdown.inputTokens?.takeIf { it > 0L }?.let { parts.add("${formatCount(it)} in") }
        breakdown.outputTokens?.takeIf { it > 0L }?.let { parts.add("${formatCount(it)} out") }
        return if (parts.isEmpty()) null else parts.joinToString(" · ")
    }

    private fun formatCount(count: Long): String = when {
        count >= 1_000_000L -> String.format(Locale.US, "%.1fM", count / 1_000_000.0)
        count >= 1_000L -> String.format(Locale.US, "%.1fk", count / 1_000.0)
        else -> count.toString()
    }

    private fun nonEmpty(raw: String?): String? = raw?.trim()?.takeIf { it.isNotEmpty() }
}
