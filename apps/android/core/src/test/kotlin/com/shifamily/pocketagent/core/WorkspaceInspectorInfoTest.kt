package com.shifamily.pocketagent.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.ZoneOffset

/** Pure-JVM unit tests for [WorkspaceInspectorInfoBuilder] (`PA-453`). */
class WorkspaceInspectorInfoTest {

    private val standaloneProfile = ServerProfile(
        id = "srv-1",
        name = "Studio Mac",
        urlString = "https://studio.local",
        kind = ServerKind.STANDALONE,
        createdAtEpochMs = 1_700_000_000_000L,
    )

    private val hubProfile = ServerProfile(
        id = "hub-1",
        name = "Home Hub",
        urlString = "https://hub.local",
        kind = ServerKind.HUB,
        createdAtEpochMs = 1_700_000_000_000L,
    )

    @Test
    fun metersSwitchFromNeutralToWarnAtEightyPercent() {
        assertEquals(WorkspaceInspectorMeterTone.NEUTRAL, WorkspaceInspectorInfoBuilder.meterTone(0.0))
        assertEquals(WorkspaceInspectorMeterTone.NEUTRAL, WorkspaceInspectorInfoBuilder.meterTone(79.9))
        assertEquals(WorkspaceInspectorMeterTone.WARN, WorkspaceInspectorInfoBuilder.meterTone(80.0))
        assertEquals(WorkspaceInspectorMeterTone.WARN, WorkspaceInspectorInfoBuilder.meterTone(99.0))
        assertEquals(WorkspaceInspectorMeterTone.NEUTRAL, WorkspaceInspectorInfoBuilder.meterTone(Double.NaN))

        val lowContext = WorkspaceInspectorInfoBuilder.buildContextMeterRow(
            NativeContextUsage(usedTokens = 40_000, contextWindow = 200_000),
        )
        assertEquals("20%", lowContext.valueText)
        assertEquals(WorkspaceInspectorMeterTone.NEUTRAL, lowContext.tone)

        val highContext = WorkspaceInspectorInfoBuilder.buildContextMeterRow(
            NativeContextUsage(usedTokens = 165_000, contextWindow = 200_000),
        )
        assertEquals("83%", highContext.valueText)
        assertEquals(WorkspaceInspectorMeterTone.WARN, highContext.tone)

        val tinyContext = WorkspaceInspectorInfoBuilder.buildContextMeterRow(
            NativeContextUsage(usedTokens = 100, contextWindow = 200_000),
        )
        assertEquals("<1%", tinyContext.valueText)
    }

    @Test
    fun providerLimitsFilterByHostPrioritizeActiveAgentAndFormatLabels() {
        val providers = listOf(
            NativeUsageProviderSnapshot(
                provider = NativeUsageProviderKind.CODEX,
                displayName = "Codex",
                available = true,
                hostId = "h1",
                windows = listOf(NativeUsageWindow(label = "5h", percentUsed = 42.0, resetsAtLabel = "3:00 PM")),
            ),
            NativeUsageProviderSnapshot(
                provider = NativeUsageProviderKind.CLAUDE,
                displayName = "Claude",
                available = true,
                hostId = "h1",
                windows = listOf(
                    NativeUsageWindow(label = "5h", percentUsed = 84.0, resetsAtLabel = "4:00 PM"),
                    NativeUsageWindow(label = "weekly", percentUsed = 25.0),
                ),
            ),
            NativeUsageProviderSnapshot(
                provider = NativeUsageProviderKind.CLAUDE,
                displayName = "Claude",
                available = true,
                hostId = "h2",
                windows = listOf(NativeUsageWindow(label = "5h", percentUsed = 12.0)),
            ),
        )

        val rows = WorkspaceInspectorInfoBuilder.buildProviderLimitRows(
            providers = providers,
            isHub = true,
            selectedHostId = "h1",
            activeAgentId = "claude",
            nowMs = 1_700_000_000_000L,
            defaultZone = ZoneOffset.UTC,
        )
        assertEquals(3, rows.size)
        // Active provider Claude comes first
        assertTrue(rows[0].label.contains("Claude"))
        assertTrue(rows[0].label.contains("5-hour limit"))
        assertEquals(WorkspaceInspectorMeterTone.WARN, rows[0].tone)
        assertEquals("84%", rows[0].valueText)
        assertTrue(rows[1].label.contains("Weekly limit"))
        assertEquals(WorkspaceInspectorMeterTone.NEUTRAL, rows[1].tone)
        assertTrue(rows[2].label.contains("Codex"))
    }

    @Test
    fun costRowAndChangedFilesFormatAndDisambiguateBasenames() {
        val cost = WorkspaceInspectorInfoBuilder.buildCostRow(
            NativeUsageSpendBreakdown(spendUsd = 1.42, inputTokens = 8_000, outputTokens = 4_500),
        )
        assertNotNull(cost)
        assertEquals("$1.42", cost!!.value)
        assertEquals("12.5k tokens", cost.detail)

        val microCost = WorkspaceInspectorInfoBuilder.buildCostRow(
            NativeUsageSpendBreakdown(spendUsd = 0.0042),
        )
        assertEquals("$0.0042", microCost!!.value)
        assertNull(WorkspaceInspectorInfoBuilder.buildCostRow(null))

        val diffFiles = listOf(
            GitDiffFile(
                id = "src/a/index.ts",
                oldPath = "src/a/index.ts",
                newPath = "src/a/index.ts",
                kind = GitDiffFileChangeKind.MODIFIED,
                additions = 10,
                deletions = 2,
                hunks = emptyList(),
            ),
            GitDiffFile(
                id = "src/b/index.ts",
                oldPath = "src/b/index.ts",
                newPath = "src/b/index.ts",
                kind = GitDiffFileChangeKind.ADDED,
                additions = 5,
                deletions = 0,
                hunks = emptyList(),
            ),
        )
        val merged = WorkspaceInspectorInfoBuilder.buildChangedFiles(
            diffFiles = diffFiles,
            touchedFiles = listOf("/repo/src/a/index.ts", "/repo/README.md"),
            sessionCwd = "/repo",
        )
        assertEquals(3, merged.size)
        // Duplicate basenames disambiguated with immediate parent
        assertEquals("a/index.ts", merged[0].displayName)
        assertEquals("b/index.ts", merged[1].displayName)
        assertEquals("README.md", merged[2].displayName)
        assertTrue(merged[0].hasGitDiff)
        assertEquals(false, merged[2].hasGitDiff)
    }

    @Test
    fun buildCodingAndPlannerSnapshotsIncludeExpectedSections() {
        val session = NativeChatSessionMetadata(
            id = "s1",
            title = "Refactor parser",
            agent = "claude",
            agentDisplayName = "Claude",
            cwd = "/repo",
            workspaceLabel = "repo",
            status = "running",
            holderMode = "held",
            skipPermissionsEnabled = true,
            additionalDirectories = listOf("/extra", "/extra", "/docs"),
            gitBranch = "feat/pa-453",
        )
        val codingSnapshot = WorkspaceInspectorInfoBuilder.buildCodingSessionSnapshot(
            profile = standaloneProfile,
            hostLabel = "Studio Mac",
            selectedHostId = null,
            session = session,
            fallbackSessionItem = null,
            projects = emptyList(),
            availableModels = emptyList(),
            activeModelId = "claude-sonnet-4-6",
            currentModeId = "default",
            currentModeLabel = "Default",
            contextUsage = NativeContextUsage(160_000, 200_000),
            usageProviders = emptyList(),
            rateLimit = NativeRateLimitInfo(provider = "claude", resetsAtLabel = "5:00 PM"),
            observedSpend = NativeUsageSpendBreakdown(spendUsd = 0.25),
            backgroundTasks = listOf(NativeChatBackgroundTaskItem.Command("c1", "pnpm test")),
            diffFiles = emptyList(),
            touchedFiles = listOf("/repo/App.kt"),
            artifactsCount = 2,
            primaryArtifactsCount = 1,
            artifactsSupported = true,
            sharedBrowser = null,
            sessionStatusLabel = "Running",
        )
        assertEquals(WorkspaceInspectorInfoKind.CODING_SESSION, codingSnapshot.kind)
        assertEquals(listOf("/extra", "/docs"), codingSnapshot.extraFolders)
        assertTrue(codingSnapshot.hasUsageSection)
        assertTrue(codingSnapshot.hasActiveBackgroundTasks)
        assertTrue(codingSnapshot.standingNotices.any { it.id == "auto-approve" })
        assertEquals("pa-holder", codingSnapshot.sessionRows.first { it.id == "kept-alive" }.value)

        val plannerMeta = NativeChatPlannerMetadata(
            id = "p1",
            workspaceName = "Chief of Staff",
            parentChatId = "p0",
            docWorkspaceId = "dw1",
            docWorkspaceName = "Specs",
            docWorkspaceAutoApproveEdits = true,
        )
        val docWs = NativeChatAttachedDocWorkspace(
            id = "dw1",
            name = "Specs",
            path = "/specs",
            autoApproveEdits = true,
            versionStoreAvailable = true,
        )
        val plannerSnapshot = WorkspaceInspectorInfoBuilder.buildPlannerChatSnapshot(
            profile = hubProfile,
            hostLabel = "Build Box",
            selectedHostId = "h1",
            planner = plannerMeta,
            fallbackPlannerItem = null,
            availableModels = emptyList(),
            activeModelId = "gpt-5",
            attachedDocWorkspace = docWs,
            attachedDocWorkspaceFileCount = 4,
            docWorkspaces = listOf(docWs),
            artifactsCount = 3,
            geminiLiveStatus = NativeChatGeminiLiveStatus(selectedForAgent = true, serverAvailable = true),
            contextUsage = null,
            usageProviders = emptyList(),
            observedSpend = null,
            backgroundTasks = emptyList(),
            sharedBrowser = NativeChatSharedBrowserScope("br1", "Browser", "running", 0),
            sessionStatusLabel = "Idle",
        )
        assertEquals(WorkspaceInspectorInfoKind.PLANNER_CHAT, plannerSnapshot.kind)
        assertEquals("p0", plannerSnapshot.parentChatId)
        assertEquals(4, plannerSnapshot.attachedDocWorkspaceFileCount)
        assertEquals("Edits auto-approved", plannerSnapshot.sessionRows.first { it.id == "approvals" }.value)
        assertTrue(plannerSnapshot.geminiLiveStatus.isConfigured)
    }
}
