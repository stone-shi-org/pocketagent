package com.shifamily.pocketagent.core

import kotlinx.coroutines.test.runTest
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class DeskMonitorWidgetModelTest {

    private val sampleEpochMs = 1_766_700_000_000L
    private val json = Json {
        ignoreUnknownKeys = true
        encodeDefaults = true
    }

    private val standaloneProfile = ServerProfile.create(
        id = "srv-standalone",
        name = "HomeSrv",
        urlString = "https://pa.example.com",
        kind = ServerKind.STANDALONE,
    )

    private val hubProfile = ServerProfile.create(
        id = "srv-hub",
        name = "Fleet Hub",
        urlString = "https://hub.example.com",
        kind = ServerKind.HUB,
    )

    // ---- 1. State Mapping & Priority Ordering + Fail-Closed Lock Redaction ----

    @Test
    fun mapsAllOperationalAndRestrictedStatesWithPriorityOrderingAndLockRedaction() {
        // 1. Idle (online, 0 approvals, 0 CI failures, 0 active agents)
        val idleSnap = WidgetSummarySnapshot(
            serverName = "Secret Internal Server",
            serverKind = ServerKind.STANDALONE,
            reachability = WidgetReachability.ONLINE,
            pendingApprovals = 0,
            activeAgents = 0,
            ciRunningCount = 0,
            ciPassedCount = 3,
            ciFailedCount = 0,
            fetchedAtEpochMs = sampleEpochMs,
        )
        val idleModel = DeskMonitorWidgetModel.from(idleSnap)
        assertEquals(DeskMonitorState.IDLE, idleModel.state)
        assertEquals(DeskMonitorColorTone.GREEN, idleModel.tone)
        assertEquals(0, idleModel.heroCount)
        assertFalse(idleModel.hasBlockingApprovalAlert)
        assertEquals(DeskMonitorCIBadgeState.Passed(3), idleModel.ciBadge)
        assertEquals("pocketagent://agents", idleModel.primaryDeepLinkUri)
        assertEquals(sampleEpochMs, idleModel.lastUpdatedAtEpochMs)

        // 2. Running (active agents > 0)
        val runningSnap = WidgetSummarySnapshot(
            serverName = "Hub",
            serverKind = ServerKind.HUB,
            reachability = WidgetReachability.ONLINE,
            pendingApprovals = 0,
            activeAgents = 4,
            onlineHosts = 3,
            totalHosts = 3,
            ciRunningCount = 1,
            ciPassedCount = 2,
            ciFailedCount = 0,
            fetchedAtEpochMs = sampleEpochMs,
        )
        val runningModel = DeskMonitorWidgetModel.from(runningSnap)
        assertEquals(DeskMonitorState.RUNNING, runningModel.state)
        assertEquals(DeskMonitorColorTone.BLUE, runningModel.tone)
        assertEquals(4, runningModel.heroCount)
        assertEquals(DeskMonitorCIBadgeState.Running(1), runningModel.ciBadge)
        assertEquals("3/3 HOSTS", runningModel.hostsCountBadge)
        assertEquals("pocketagent://agents", runningModel.primaryDeepLinkUri)

        // 3. Approval-needed (highest priority over CI failure and running)
        val approvalSnap = WidgetSummarySnapshot(
            serverName = "Hub",
            serverKind = ServerKind.HUB,
            reachability = WidgetReachability.DEGRADED,
            pendingApprovals = 2,
            activeAgents = 5,
            onlineHosts = 2,
            totalHosts = 3,
            ciRunningCount = 0,
            ciPassedCount = 1,
            ciFailedCount = 1,
            fetchedAtEpochMs = sampleEpochMs,
        )
        val approvalModel = DeskMonitorWidgetModel.from(approvalSnap)
        assertEquals(DeskMonitorState.APPROVAL_NEEDED, approvalModel.state)
        assertEquals(DeskMonitorColorTone.AMBER, approvalModel.tone)
        assertEquals(2, approvalModel.heroCount)
        assertTrue(approvalModel.hasBlockingApprovalAlert)
        assertEquals(DeskMonitorCIBadgeState.Failed(1), approvalModel.ciBadge)
        assertEquals("pocketagent://inbox", approvalModel.primaryDeepLinkUri)
        assertEquals("pocketagent://inbox", approvalModel.inboxDeepLinkUri)
        assertEquals("pocketagent://agents", approvalModel.agentsDeepLinkUri)

        // 4. CI-failed (priority over running/idle when approvals == 0)
        val ciFailSnap = WidgetSummarySnapshot(
            serverName = "HomeSrv",
            serverKind = ServerKind.STANDALONE,
            reachability = WidgetReachability.ONLINE,
            pendingApprovals = 0,
            activeAgents = 3,
            ciRunningCount = 1,
            ciPassedCount = 4,
            ciFailedCount = 2,
            fetchedAtEpochMs = sampleEpochMs,
        )
        val ciFailModel = DeskMonitorWidgetModel.from(ciFailSnap)
        assertEquals(DeskMonitorState.CI_FAILED, ciFailModel.state)
        assertEquals(DeskMonitorColorTone.RED, ciFailModel.tone)
        assertEquals(2, ciFailModel.heroCount)
        assertEquals(DeskMonitorCIBadgeState.Failed(2), ciFailModel.ciBadge)
        assertEquals("CI 2 FAIL", ciFailModel.ciBadge.shortLabel)
        assertEquals("pocketagent://inbox", ciFailModel.primaryDeepLinkUri)

        // 5. Fail-closed App Lock redaction even when passed a populated ONLINE snapshot!
        val lockedOverride = DeskMonitorWidgetModel.from(
            snapshot = approvalSnap,
            isAppLockEnabled = true,
            isAppLocked = true,
        )
        assertEquals(DeskMonitorState.LOCKED, lockedOverride.state)
        assertTrue(lockedOverride.isRestricted)
        assertNull(lockedOverride.heroCount)
        assertEquals(0, lockedOverride.activeAgentsCount)
        assertEquals(0, lockedOverride.pendingApprovalsCount)
        assertFalse(lockedOverride.hasBlockingApprovalAlert)
        assertEquals(DeskMonitorCIBadgeState.Hidden, lockedOverride.ciBadge)
        assertNull(lockedOverride.hostsCountBadge)
        assertNull(lockedOverride.lastUpdatedAtEpochMs)
        assertNull(lockedOverride.ciUpdatedAtEpochMs)
        val lockedRendered = lockedOverride.allRenderedStrings.joinToString(" ")
        assertFalse(lockedRendered.contains("2"))
        assertFalse(lockedRendered.contains("5"))
        assertFalse(lockedRendered.contains("Hub"))
        assertFalse(lockedRendered.contains("CI"))
        assertTrue(lockedRendered.contains("LOCKED"))
        assertTrue(lockedRendered.contains("UNLOCK APP"))

        // 6. All restricted reachabilities hide counts, CI, hosts, and timestamps.
        for ((reachability, expected) in listOf(
            WidgetReachability.LOCKED to DeskMonitorState.LOCKED,
            WidgetReachability.UNAUTHENTICATED to DeskMonitorState.UNAUTHENTICATED,
            WidgetReachability.UNCONFIGURED to DeskMonitorState.UNCONFIGURED,
        )) {
            val restrictedSnap = WidgetSummarySnapshot(
                serverName = "Secret Server Name",
                serverKind = ServerKind.HUB,
                reachability = reachability,
                pendingApprovals = 9,
                activeAgents = 7,
                onlineHosts = 2,
                totalHosts = 2,
                ciRunningCount = 2,
                ciPassedCount = 4,
                ciFailedCount = 3,
                fetchedAtEpochMs = sampleEpochMs,
            )
            val model = DeskMonitorWidgetModel.from(restrictedSnap)
            assertEquals(expected, model.state)
            assertTrue(model.isRestricted)
            assertNull(model.heroCount)
            assertEquals(0, model.activeAgentsCount)
            assertEquals(0, model.pendingApprovalsCount)
            assertEquals(DeskMonitorCIBadgeState.Hidden, model.ciBadge)
            assertNull(model.hostsCountBadge)
            assertNull(model.lastUpdatedAtEpochMs)
            val rendered = model.allRenderedStrings.joinToString(" ")
            assertFalse(rendered.contains("9"))
            assertFalse(rendered.contains("7"))
            assertFalse(rendered.contains("Secret"))
        }
    }

    // ---- 2. Automatic Low-Light Dim / Night Styling, Hysteresis & Non-Color-Only Icons ----

    @Test
    fun automaticLowLightDimNightPolicyAndRenderInvariants() {
        // Low ambient lux (<= 10 lux) triggers DIM_NIGHT even during daytime & light system theme.
        assertEquals(
            DeskMonitorDisplayMode.DIM_NIGHT,
            DeskMonitorLightingPolicy.resolveDisplayMode(
                ambientLux = 4f,
                localHour24 = 14,
                isSystemDarkTheme = false,
            ),
        )

        // Hysteresis keeps DIM_NIGHT between 10 and 25 lux when previously dim.
        assertEquals(
            DeskMonitorDisplayMode.DIM_NIGHT,
            DeskMonitorLightingPolicy.resolveDisplayMode(
                ambientLux = 18f,
                localHour24 = 14,
                isSystemDarkTheme = false,
                previousMode = DeskMonitorDisplayMode.DIM_NIGHT,
            ),
        )

        // Bright ambient light (>= 25 lux) exits DIM_NIGHT cleanly into LIGHT.
        assertEquals(
            DeskMonitorDisplayMode.LIGHT,
            DeskMonitorLightingPolicy.resolveDisplayMode(
                ambientLux = 120f,
                localHour24 = 14,
                isSystemDarkTheme = false,
                previousMode = DeskMonitorDisplayMode.DIM_NIGHT,
            ),
        )

        // Without ambient sensor, night hours (22..05) automatically dim; daytime uses LIGHT.
        assertEquals(
            DeskMonitorDisplayMode.DIM_NIGHT,
            DeskMonitorLightingPolicy.resolveDisplayMode(
                ambientLux = null,
                localHour24 = 23,
                isSystemDarkTheme = false,
            ),
        )
        assertEquals(
            DeskMonitorDisplayMode.LIGHT,
            DeskMonitorLightingPolicy.resolveDisplayMode(
                ambientLux = null,
                localHour24 = 11,
                isSystemDarkTheme = false,
            ),
        )
        assertEquals(
            DeskMonitorDisplayMode.DIM_NIGHT,
            DeskMonitorLightingPolicy.resolveDisplayMode(
                ambientLux = null,
                localHour24 = 11,
                isSystemDarkTheme = true,
            ),
        )

        // Explicit user overrides always win over ambient/time sensors.
        assertEquals(
            DeskMonitorDisplayMode.LIGHT,
            DeskMonitorLightingPolicy.resolveDisplayMode(
                ambientLux = 0f,
                localHour24 = 2,
                isSystemDarkTheme = true,
                preference = DeskMonitorThemePreference.FORCE_LIGHT,
            ),
        )
        assertEquals(
            DeskMonitorDisplayMode.DIM_NIGHT,
            DeskMonitorLightingPolicy.resolveDisplayMode(
                ambientLux = 500f,
                localHour24 = 12,
                isSystemDarkTheme = false,
                preference = DeskMonitorThemePreference.FORCE_DIM_NIGHT,
            ),
        )

        val dimPolicy = DeskMonitorRenderPolicy.resolve(DeskMonitorDisplayMode.DIM_NIGHT, isDockedFullBleed = true)
        assertTrue(dimPolicy.isDimNightMode)
        assertTrue(dimPolicy.usesTrueBlackBackground)
        assertFalse(dimPolicy.keepScreenBright)
        assertEquals(0.0f, dimPolicy.cardFillOpacity, 0.0001f)
        assertTrue(dimPolicy.contentAlpha < 0.85f)

        val lightPolicy = DeskMonitorRenderPolicy.resolve(DeskMonitorDisplayMode.LIGHT, isDockedFullBleed = false)
        assertTrue(lightPolicy.isLightMode)
        assertFalse(lightPolicy.usesTrueBlackBackground)
        assertTrue(lightPolicy.keepScreenBright)
        assertEquals(1.0f, lightPolicy.contentAlpha, 0.0001f)

        // Non-color-only invariant: every operational state has a UNIQUE icon AND non-empty badge label.
        val operational = listOf(
            DeskMonitorState.APPROVAL_NEEDED,
            DeskMonitorState.CI_FAILED,
            DeskMonitorState.RUNNING,
            DeskMonitorState.IDLE,
            DeskMonitorState.OFFLINE,
            DeskMonitorState.LOCKED,
        )
        assertEquals(operational.size, operational.map { it.icon }.toSet().size)
        assertEquals(operational.size, operational.map { it.badgeTitle }.toSet().size)

        // Burn-in drift stays within ±12 dp across all minutes.
        for (min in 0L..24L) {
            val offset = DeskMonitorBurnInOffset.forMinuteBucket(min)
            assertTrue(offset.xDp in -DeskMonitorBurnInOffset.MAX_DRIFT_DP..DeskMonitorBurnInOffset.MAX_DRIFT_DP)
            assertTrue(offset.yDp in -DeskMonitorBurnInOffset.MAX_DRIFT_DP..DeskMonitorBurnInOffset.MAX_DRIFT_DP)
        }
    }

    // ---- 3. Zero Private Strings & Deep-Link App Lock Deferral ----

    @Test
    fun zeroPrivateStringsLeakIntoDeskMonitorAndDeepLinksDeferWhileLocked() {
        val sensitiveSnap = WidgetSummarySnapshot(
            serverName = "Private-Prod-Box pah_1234567890abcdef",
            serverKind = ServerKind.HUB,
            reachability = WidgetReachability.ONLINE,
            pendingApprovals = 1,
            activeAgents = 2,
            onlineHosts = 1,
            totalHosts = 2,
            ciRunningCount = 0,
            ciPassedCount = 1,
            ciFailedCount = 1,
            fetchedAtEpochMs = sampleEpochMs,
            lastErrorMessage = "Internal host error detail",
        )
        val model = DeskMonitorWidgetModel.from(sensitiveSnap)
        val combined = model.allRenderedStrings.joinToString(" | ")

        assertFalse(combined.contains("Private-Prod-Box"))
        assertFalse(combined.contains("pah_"))
        assertFalse(combined.contains("Internal host"))
        assertFalse(DiagnosticsSanitizer.containsSensitivePattern(combined))

        val inboxLink = PocketAgentDeepLink.parse(WidgetDeepLinks.inboxUri())
        assertNotNull(inboxLink)
        assertEquals(PocketAgentDeepLink.RunQuickAction(QuickAction.OPEN_INBOX, null), inboxLink)
        assertEquals(AppLockAction.DEFER_UNTIL_UNLOCKED, AppLockPolicy.evaluate(inboxLink!!, isLocked = true))

        val agentsLink = PocketAgentDeepLink.parse(WidgetDeepLinks.agentsUri())
        assertNotNull(agentsLink)
        assertEquals(PocketAgentDeepLink.RunQuickAction(QuickAction.OPEN_AGENTS, null), agentsLink)
        assertEquals(AppLockAction.DEFER_UNTIL_UNLOCKED, AppLockPolicy.evaluate(agentsLink!!, isLocked = true))
    }

    // ---- 4. Counts-Only Standalone & Hub CI Fetching (Never Conflates Unreachable With CI OK) ----

    @Test
    fun widgetSummaryClientFetchesCountsOnlyCIRetainsPriorOnFailureAndInspectsHubHostStatuses() = runTest {
        val summaryJson = """
            {
              "needYou": 0,
              "running": 2,
              "unread": 0,
              "idle": 1,
              "queued": 0,
              "byKind": {
                "coding": { "needYou": 0, "running": 2, "unread": 0, "idle": 1 },
                "pocket": { "needYou": 0, "running": 0, "unread": 0 }
              },
              "computedAt": 1766700000000
            }
        """.trimIndent()
        val ciJson = """
            {
              "items": [
                { "id": "w1", "repoName": "secret-repo-alpha", "branch": "feat/private-auth", "chatTitle": "Secret Chat", "state": "failed", "unseen": true },
                { "id": "w2", "repoName": "secret-repo-beta", "branch": "main", "chatTitle": "Deploy", "state": "passed", "unseen": false },
                { "id": "w3", "repoName": "secret-repo-gamma", "branch": "dev", "chatTitle": "Build", "state": "running", "unseen": false }
              ],
              "unseenFailedCount": 1,
              "unseenCount": 1
            }
        """.trimIndent()

        val t0 = sampleEpochMs
        val t1 = t0 + 180_000L

        val client = WidgetSummaryClient(
            transport = object : HttpTransport {
                override suspend fun execute(request: HttpRequest): HttpResponse = when {
                    request.url.endsWith("/api/agents/summary") -> HttpResponse(200, summaryJson.toByteArray())
                    request.url.endsWith("/api/ci/agent-builds") -> HttpResponse(200, ciJson.toByteArray())
                    else -> HttpResponse(404, ByteArray(0))
                }
            },
            cookieHeaderProvider = { "pocketagent_sid=ok" },
        )

        val snap = client.fetchSummary(
            profile = standaloneProfile,
            includeCIStatus = true,
            nowEpochMs = t0,
        )
        assertEquals(WidgetReachability.ONLINE, snap.reachability)
        assertTrue(snap.ciStatusKnown)
        assertEquals(t0, snap.ciFetchedAtEpochMs)
        assertEquals(1, snap.ciFailedCount)
        assertEquals(1, snap.ciPassedCount)
        assertEquals(1, snap.ciRunningCount)

        // Zero private CI strings survive into serialized snapshot JSON.
        val serialized = json.encodeToString(snap)
        assertFalse(serialized.contains("secret-repo"))
        assertFalse(serialized.contains("private-auth"))
        assertFalse(serialized.contains("Secret Chat"))

        // Subsequent CI endpoint failure MUST retain previous failed count & original age — never "CI OK"!
        val timeoutClient = WidgetSummaryClient(
            transport = object : HttpTransport {
                override suspend fun execute(request: HttpRequest): HttpResponse = when {
                    request.url.endsWith("/api/agents/summary") -> HttpResponse(200, summaryJson.toByteArray())
                    else -> HttpResponse(503, ByteArray(0))
                }
            },
            cookieHeaderProvider = { "pocketagent_sid=ok" },
        )
        val retained = timeoutClient.fetchSummary(
            profile = standaloneProfile,
            previous = snap,
            includeCIStatus = true,
            nowEpochMs = t1,
        )
        assertTrue(retained.ciStatusKnown)
        assertEquals(1, retained.ciFailedCount)
        assertEquals(t0, retained.ciFetchedAtEpochMs)
        assertEquals(DeskMonitorCIBadgeState.Failed(1), DeskMonitorWidgetModel.from(retained).ciBadge)

        // Hub partly-unreachable CI response (HTTP 200, host1 unreachable, host2 ok, 0 items)
        // MUST return unknown (never "CI OK") and retain prior failure when previous exists!
        val hubSummaryJson = """
            {
              "totals": {
                "needYou": 0, "running": 1, "unread": 0, "idle": 0, "queued": 0,
                "byKind": {
                  "coding": { "needYou": 0, "running": 1, "unread": 0, "idle": 0 },
                  "pocket": { "needYou": 0, "running": 0, "unread": 0 }
                }
              },
              "hosts": [
                { "hostId": "dev01", "label": "Dev", "online": false, "status": "unreachable" },
                { "hostId": "mac01", "label": "Mac", "online": true, "status": "ok" }
              ],
              "computedAt": 1766700000000
            }
        """.trimIndent()
        val hubPartlyUnreachableCiJson = """
            {
              "items": [],
              "unseenFailedCount": 0,
              "hosts": [
                { "hostId": "dev01", "status": "unreachable" },
                { "hostId": "mac01", "status": "ok" }
              ]
            }
        """.trimIndent()
        val hubClient = WidgetSummaryClient(
            transport = object : HttpTransport {
                override suspend fun execute(request: HttpRequest): HttpResponse = when {
                    request.url.endsWith("/api/hub/agents/summary") -> HttpResponse(200, hubSummaryJson.toByteArray())
                    request.url.endsWith("/api/hub/ci/agent-builds") -> HttpResponse(200, hubPartlyUnreachableCiJson.toByteArray())
                    else -> HttpResponse(404, ByteArray(0))
                }
            },
            cookieHeaderProvider = { "pocketagent_hub_sid=ok" },
        )

        val freshPartial = hubClient.fetchSummary(profile = hubProfile, previous = null, includeCIStatus = true, nowEpochMs = t1)
        assertFalse(freshPartial.ciStatusKnown)
        assertNull(freshPartial.ciFetchedAtEpochMs)
        assertEquals(DeskMonitorCIBadgeState.Hidden, DeskMonitorWidgetModel.from(freshPartial).ciBadge)
        assertFalse(DeskMonitorWidgetModel.from(freshPartial).allRenderedStrings.contains("CI OK"))

        val priorHubFail = WidgetSummarySnapshot(
            profileId = hubProfile.id,
            serverName = hubProfile.name,
            serverKind = ServerKind.HUB,
            reachability = WidgetReachability.ONLINE,
            ciFailedCount = 1,
            ciStatusKnown = true,
            ciFetchedAtEpochMs = t0,
            fetchedAtEpochMs = t0,
        )
        val retainedPartial = hubClient.fetchSummary(
            profile = hubProfile,
            previous = priorHubFail,
            includeCIStatus = true,
            nowEpochMs = t1,
        )
        assertTrue(retainedPartial.ciStatusKnown)
        assertEquals(1, retainedPartial.ciFailedCount)
        assertEquals(t0, retainedPartial.ciFetchedAtEpochMs)
        assertEquals(DeskMonitorCIBadgeState.Failed(1), DeskMonitorWidgetModel.from(retainedPartial).ciBadge)

        // Legacy JSON without ciStatusKnown decodes all-zero as unknown (never fabricates "CI OK").
        val legacyJson = """
            {
              "serverName": "Legacy",
              "serverKind": "standalone",
              "reachability": "online",
              "pendingApprovals": 0,
              "activeAgents": 1,
              "fetchedAtEpochMs": 1766700000000
            }
        """.trimIndent()
        val decodedLegacy = json.decodeFromString<WidgetSummarySnapshot>(legacyJson)
        assertFalse(decodedLegacy.ciStatusKnown)
        assertEquals(DeskMonitorCIBadgeState.Hidden, DeskMonitorWidgetModel.from(decodedLegacy).ciBadge)
    }
}
