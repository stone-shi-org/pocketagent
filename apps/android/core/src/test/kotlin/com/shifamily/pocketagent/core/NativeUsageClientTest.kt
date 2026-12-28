package com.shifamily.pocketagent.core

import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.Instant
import java.time.ZoneOffset

@OptIn(ExperimentalCoroutinesApi::class)
class NativeUsageClientTest {

    private val hubProfile = ServerProfile(
        id = "hub-1",
        name = "Hub",
        urlString = "https://hub.example.com",
        kind = ServerKind.HUB,
        createdAtEpochMs = 1_700_000_000_000L,
    )

    @Test
    fun parserIgnoresUnknownProvidersAndMalformedEntriesCleanly() {
        val raw = """
            {
              "usage": [
                {
                  "agent": "claude",
                  "agentDisplayName": "Claude Code",
                  "available": true,
                  "windows": [
                    {"label": "5-hour", "percentUsed": 42, "resetsAtLabel": "in-label", "timezone": "UTC", "extraField": 123},
                    {"label": "Weekly", "percentUsed": 81.4, "resetsAtLabel": "Aug 13, 4:30pm"},
                    {"bad": "window"}
                  ],
                  "spendUsd": 1.25,
                  "totalTokens": 12000
                },
                {
                  "agent": "future-unknown-ai",
                  "agentDisplayName": "Future",
                  "available": true,
                  "percentUsed": 50
                },
                "not-an-object",
                {"agent": "codex", "available": "not-a-bool"},
                {
                  "agent": "codex",
                  "agentDisplayName": "Codex",
                  "available": true,
                  "percentUsed": 97,
                  "windowLabel": "7-day"
                }
              ]
            }
        """.trimIndent()

        val decoded = NativeUsageParser.decodeUsageResponse(raw, hostId = "h1", hostLabel = "Box 1")
        assertEquals(2, decoded.providers.size)
        assertEquals(1, decoded.ignoredProviderCount)
        assertEquals(2, decoded.malformedEntryCount)

        val claude = decoded.providers[0]
        assertEquals(NativeUsageProviderKind.CLAUDE, claude.provider)
        assertEquals("CC", claude.abbreviation)
        assertEquals(2, claude.effectiveWindows.size)
        assertEquals(NativeUsageSeverity.WARN, claude.worstSeverity)
        assertEquals(1.25, claude.spend?.spendUsd)
        assertEquals(12000L, claude.spend?.totalTokens)

        val codex = decoded.providers[1]
        assertEquals(NativeUsageProviderKind.CODEX, codex.provider)
        assertEquals(1, codex.effectiveWindows.size)
        assertEquals("7-day", codex.effectiveWindows.first().label)
        assertEquals(NativeUsageSeverity.DANGER, codex.worstSeverity)
    }

    @Test
    fun gaugeRingsMatchTwoRingAndFourRingAgyLayouts() {
        val claudeWindows = listOf(
            NativeUsageWindow(label = "5-hour", percentUsed = 30.0),
            NativeUsageWindow(label = "Weekly", percentUsed = 65.0),
        )
        val claudeRings = NativeUsageGaugeLayout.gaugeRings(NativeUsageProviderKind.CLAUDE, claudeWindows)
        assertEquals(2, claudeRings.size)
        assertEquals(19.0, claudeRings[0].radius44, 0.001)
        assertEquals(13.5, claudeRings[1].radius44, 0.001)

        val agyWindows = listOf(
            NativeUsageWindow(label = "Pro", percentUsed = 10.0),
            NativeUsageWindow(label = "Flash", percentUsed = 20.0),
            NativeUsageWindow(label = "Ultra", percentUsed = 30.0),
            NativeUsageWindow(label = "Lite", percentUsed = 40.0),
            NativeUsageWindow(label = "Overflow", percentUsed = 50.0),
        )
        val agyRings = NativeUsageGaugeLayout.gaugeRings(NativeUsageProviderKind.AGY, agyWindows)
        assertEquals(4, agyRings.size)
        assertEquals(NativeUsageGaugeLayout.FOUR_RING_RADII_44, agyRings.map { it.radius44 })
        assertEquals(1.8, agyRings[0].strokeWidth44, 0.001)
    }

    @Test
    fun resetCountdownHandlesEpochIsoAndLabelAndYearRollover() {
        val now = Instant.parse("2026-12-30T20:00:00Z")
        val nowMs = now.toEpochMilli()

        val epochWin = NativeUsageWindow(
            label = "5h",
            percentUsed = 50.0,
            resetsAtEpochSec = now.plusSeconds(2 * 3600 + 14 * 60).epochSecond.toDouble(),
        )
        assertEquals("in 2h 14m", NativeUsageGaugeLayout.formatResetCountdown(epochWin, nowMs, ZoneOffset.UTC))

        val pastWin = NativeUsageWindow(
            label = "5h",
            percentUsed = 100.0,
            resetsAtEpochSec = now.minusSeconds(10).epochSecond.toDouble(),
        )
        assertEquals("resetting soon", NativeUsageGaugeLayout.formatResetCountdown(pastWin, nowMs, ZoneOffset.UTC))

        val isoWin = NativeUsageWindow(
            label = "5h",
            percentUsed = 10.0,
            resetsAtLabel = "2026-12-30T20:45:00Z",
        )
        assertEquals("in 45m", NativeUsageGaugeLayout.formatResetCountdown(isoWin, nowMs, ZoneOffset.UTC))

        val rolloverWin = NativeUsageWindow(
            label = "Weekly",
            percentUsed = 70.0,
            resetsAtLabel = "Jan 3, 8:00pm",
            timezone = "UTC",
        )
        assertEquals("in 4d", NativeUsageGaugeLayout.formatResetCountdown(rolloverWin, nowMs, ZoneOffset.UTC))

        val unparseable = NativeUsageWindow(label = "Weekly", percentUsed = 10.0, resetsAtLabel = "sometime next moon")
        assertNull(NativeUsageGaugeLayout.formatResetCountdown(unparseable, nowMs, ZoneOffset.UTC))
    }

    @Test
    fun hubAggregationHandlesPartialFailureAndStoreWipesOnLockLogoutAndSwitch() = runTest {
        val transport = object : HeadlessHttpTransport {
            override suspend fun execute(request: HttpRequest, originGuard: OriginGuard): HttpResponse = when {
                request.url.endsWith("/h/h1/api/usage") -> HttpResponse(
                    200,
                    """{"usage":[{"agent":"claude","available":true,"percentUsed":55,"windowLabel":"5h"}]}""".toByteArray(),
                )
                request.url.endsWith("/h/h2/api/usage") -> HttpResponse(502, "bad gateway".toByteArray())
                else -> HttpResponse(404, ByteArray(0))
            }

            override suspend fun streamSse(
                request: HttpRequest,
                originGuard: OriginGuard,
                maxBytes: Int,
                onLine: (String) -> Boolean,
            ): Int = 200
        }

        val hosts = listOf(
            FleetHostItem(id = "h1", label = "Alpha", online = true),
            FleetHostItem(id = "h2", label = "Beta", online = true),
            FleetHostItem(id = "h3", label = "Offline", online = false),
        )
        val client = NativeUsageClient(transport = transport, cookieHeaderProvider = { "pa_session=tok" })
        val store = NativeUsageStore(service = client)
        store.refresh(hubProfile, knownHosts = hosts)

        assertEquals(1, store.currentState.renderableProviders.size)
        assertEquals(1, store.currentState.partialWarnings.size)
        assertTrue(store.currentState.partialWarnings.first().contains("Beta"))

        // Lock wipes immediately
        store.setLocked(true)
        assertTrue(store.currentState.providers.isEmpty())
        assertTrue(store.currentState.renderableProviders.isEmpty())
        assertFalse(store.currentState.hasLoadedOnce)

        // Unlock & refresh again, then verify logout & server switch wipes
        store.setLocked(false)
        store.refresh(hubProfile, knownHosts = hosts)
        assertEquals(1, store.currentState.renderableProviders.size)
        store.setAuthenticated(false)
        assertTrue(store.currentState.providers.isEmpty())

        store.refresh(hubProfile, knownHosts = hosts)
        store.handleServerSwitched()
        assertTrue(store.currentState.providers.isEmpty())

        store.refresh(hubProfile, knownHosts = hosts)
        store.handleServerDeleted()
        assertTrue(store.currentState.providers.isEmpty())
    }
}
