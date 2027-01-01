package com.shifamily.pocketagent.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.ZoneOffset

class SidebarUsageLineBuilderTest {

    private val nowMs: Long = 1_800_000_000_000L

    @Test
    fun selectsOpenChatProviderAndFullestWindowStayingNeutralBelow80() {
        val claude = NativeUsageProviderSnapshot(
            provider = NativeUsageProviderKind.CLAUDE,
            displayName = "Claude",
            available = true,
            windows = listOf(
                NativeUsageWindow(label = "5h window", percentUsed = 34.0, resetsAtLabel = "3:00 PM"),
                NativeUsageWindow(label = "Weekly", percentUsed = 68.0, resetsAtLabel = "Mon 9:00 AM"),
            ),
        )
        val codex = NativeUsageProviderSnapshot(
            provider = NativeUsageProviderKind.CODEX,
            displayName = "Codex",
            available = true,
            windows = listOf(
                NativeUsageWindow(label = "5h window", percentUsed = 91.0, resetsAtLabel = "2:00 PM"),
            ),
        )

        val line = SidebarUsageLineBuilder.build(
            isLocked = false,
            providers = listOf(claude, codex),
            isHub = false,
            selectedHostId = null,
            openChatAgentId = "claude",
            nowMs = nowMs,
            defaultZone = ZoneOffset.UTC,
        )
        assertNotNull(line)
        assertEquals(NativeUsageProviderKind.CLAUDE, line!!.provider)
        assertEquals("Claude", line.providerDisplayName)
        assertEquals("weekly limit", line.windowLabel)
        assertEquals(68, line.roundedPercent)
        assertEquals(SidebarUsageMeterTone.NEUTRAL, line.tone)
        assertFalse(line.isWarning)
        assertNull(line.resetText)

        // Resolves via display name and via model ID
        val byModel = SidebarUsageLineBuilder.build(
            isLocked = false,
            providers = listOf(claude, codex),
            isHub = false,
            selectedHostId = null,
            openChatModelId = "claude-sonnet-4-5",
            nowMs = nowMs,
            defaultZone = ZoneOffset.UTC,
        )
        assertEquals(NativeUsageProviderKind.CLAUDE, byModel?.provider)
    }

    @Test
    fun turnsOrangeWithResetCountdownAtOrAbove80PercentAndScopingOnHub() {
        val resetEpochSec = (nowMs / 1000.0) + 5_400.0 // 1h 30m ahead
        val hostA = NativeUsageProviderSnapshot(
            provider = NativeUsageProviderKind.CLAUDE,
            displayName = "Claude",
            available = true,
            hostId = "host-a",
            hostLabel = "Host A",
            windows = listOf(
                NativeUsageWindow(
                    label = "5h",
                    percentUsed = 84.0,
                    resetsAtEpochSec = resetEpochSec,
                    resetsAtLabel = "4:30 PM",
                ),
            ),
        )
        val hostB = NativeUsageProviderSnapshot(
            provider = NativeUsageProviderKind.CODEX,
            displayName = "Codex",
            available = true,
            hostId = "host-b",
            hostLabel = "Host B",
            windows = listOf(
                NativeUsageWindow(label = "5h", percentUsed = 25.0),
            ),
        )

        val warnLine = SidebarUsageLineBuilder.build(
            isLocked = false,
            providers = listOf(hostA, hostB),
            isHub = true,
            selectedHostId = "host-a",
            nowMs = nowMs,
            defaultZone = ZoneOffset.UTC,
        )
        assertNotNull(warnLine)
        assertTrue(warnLine!!.isWarning)
        assertEquals(SidebarUsageMeterTone.WARN, warnLine.tone)
        assertEquals(84, warnLine.roundedPercent)
        assertEquals("Resets in 1h 30m", warnLine.resetText)
        assertEquals("Resets in 1h 30m (4:30 PM)", warnLine.fullResetDetail)

        val hostBLine = SidebarUsageLineBuilder.build(
            isLocked = false,
            providers = listOf(hostA, hostB),
            isHub = true,
            selectedHostId = "host-b",
            nowMs = nowMs,
            defaultZone = ZoneOffset.UTC,
        )
        assertEquals(NativeUsageProviderKind.CODEX, hostBLine?.provider)
        assertFalse(hostBLine!!.isWarning)
        assertNull(hostBLine.resetText)

        // Hidden completely while App Lock is active
        assertNull(
            SidebarUsageLineBuilder.build(
                isLocked = true,
                providers = listOf(hostA, hostB),
                isHub = true,
                selectedHostId = "host-a",
                nowMs = nowMs,
                defaultZone = ZoneOffset.UTC,
            ),
        )
    }

    @Test
    fun aggregatesTodaysCostAcrossProvidersAndObservedSessionSpend() {
        val p1 = NativeUsageProviderSnapshot(
            provider = NativeUsageProviderKind.CLAUDE,
            available = true,
            spend = NativeUsageSpendBreakdown(spendUsd = 1.25, inputTokens = 12_000, outputTokens = 3_500),
        )
        val p2 = NativeUsageProviderSnapshot(
            provider = NativeUsageProviderKind.CODEX,
            available = true,
            spend = NativeUsageSpendBreakdown(spendUsd = 0.50, budgetUsd = 20.0, totalTokens = 45_000),
        )
        val sessionSpend = NativeUsageSpendBreakdown(spendUsd = 0.0042, inputTokens = 800, outputTokens = 200)

        val summary = SidebarUsageLineBuilder.buildCostSummary(
            providers = listOf(p1, p2),
            observedSessionSpend = sessionSpend,
        )
        assertTrue(summary.hasAnyData)
        assertEquals("$1.75", summary.totalCostText)
        assertEquals("45.0k tokens", summary.totalTokenText)
        assertEquals("$0.0042", SidebarUsageLineBuilder.formatUsd(0.0042))
        assertEquals("$0.00", SidebarUsageLineBuilder.formatUsd(0.0))
        assertNull(SidebarUsageLineBuilder.formatUsd(-1.0))

        val sessionOnly = SidebarUsageLineBuilder.buildCostSummary(
            providers = emptyList(),
            observedSessionSpend = sessionSpend,
        )
        assertTrue(sessionOnly.hasAnyData)
        assertEquals("$0.0042", sessionOnly.totalCostText)
        assertEquals("800 in · 200 out", sessionOnly.totalTokenText)

        val empty = SidebarUsageLineBuilder.buildCostSummary(emptyList(), null)
        assertFalse(empty.hasAnyData)
        assertNull(empty.totalCostText)
    }
}
