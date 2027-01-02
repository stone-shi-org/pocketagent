package com.shifamily.pocketagent

import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProviderInfo
import android.content.ClipboardManager
import android.content.ComponentName
import android.content.Context
import android.os.Build
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollToNode
import androidx.compose.ui.test.hasTestTag
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.shifamily.pocketagent.core.AppBuildVersionFormatter
import com.shifamily.pocketagent.core.DeskMonitorDisplayMode
import com.shifamily.pocketagent.core.DeskMonitorThemePreference
import com.shifamily.pocketagent.core.DeskMonitorWidgetModel
import com.shifamily.pocketagent.core.DeviceLayoutClassifier
import com.shifamily.pocketagent.core.DiagnosticsSanitizer
import com.shifamily.pocketagent.core.ExternalDisplayBoundsInput
import com.shifamily.pocketagent.core.ExternalDisplayLayout
import com.shifamily.pocketagent.core.HealthProbeClient
import com.shifamily.pocketagent.core.HttpRequest
import com.shifamily.pocketagent.core.HttpResponse
import com.shifamily.pocketagent.core.HttpTransport
import com.shifamily.pocketagent.core.InMemoryServerStorePersistence
import com.shifamily.pocketagent.core.ServerKind
import com.shifamily.pocketagent.core.ServerStore
import com.shifamily.pocketagent.core.WidgetReachability
import com.shifamily.pocketagent.core.WidgetSummarySnapshot
import com.shifamily.pocketagent.diagnostics.DiagnosticsHealthTracker
import com.shifamily.pocketagent.diagnostics.DiagnosticsScreen
import com.shifamily.pocketagent.dream.DeskMonitorScreen
import com.shifamily.pocketagent.security.AppLockUiState
import com.shifamily.pocketagent.ui.screens.ServerSwitcherSheet
import com.shifamily.pocketagent.ui.theme.PocketAgentTheme
import com.shifamily.pocketagent.widget.PocketAgentDeskMonitorWidgetReceiver
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

@RunWith(AndroidJUnit4::class)
class Phase5DDiagnosticsAndDeskMonitorInstrumentedTest {

    @get:Rule
    val composeRule = createComposeRule()

    @Test
    fun diagnosticsScreenRendersLiveMetricsCopiesScrubbedSummaryAndDeniesWhenLocked() {
        val app = ApplicationProvider.getApplicationContext<PocketAgentApplication>()
        val testStore = ServerStore(persistence = InMemoryServerStorePersistence())
        testStore.add(
            name = "Lab Hub",
            urlString = "https://hub.example.com:8788",
            kind = ServerKind.HUB,
            lastVersion = "0.6.1",
        )
        val healthTracker = DiagnosticsHealthTracker()
        val fakeProbe = HealthProbeClient(
            transport = object : HttpTransport {
                override suspend fun execute(request: HttpRequest): HttpResponse = when {
                    request.url.endsWith("/health") -> HttpResponse(
                        200,
                        """{"status":"ok","version":"0.6.1","protocol":{"min":1,"max":3},"uptimeSeconds":42}""".toByteArray(),
                    )
                    request.url.endsWith("/api/auth/hub-bind") -> HttpResponse(
                        401,
                        """{"error":{"code":"unauthorized"}}""".toByteArray(),
                    )
                    else -> HttpResponse(404, "{}".toByteArray())
                }
            },
        )
        val layout = DeviceLayoutClassifier.classify(windowWidthDp = 412, windowHeightDp = 915)
        val dismissed = AtomicBoolean(false)
        var locked by mutableStateOf(false)

        composeRule.setContent {
            PocketAgentTheme {
                DiagnosticsScreen(
                    serverStore = testStore,
                    connectivityObserver = app.connectivityObserver,
                    webCacheManager = app.webCacheManager,
                    captureQueueCoordinator = app.captureQueueCoordinator,
                    offlineNotesCoordinator = app.offlineNotesCoordinator,
                    localNotificationManager = app.localNotificationManager,
                    liveUpdateNotificationManager = app.liveUpdateNotificationManager,
                    nativePushCoordinator = app.nativePushCoordinator,
                    healthTracker = healthTracker,
                    layoutProfile = layout,
                    externalDisplayMetrics = ExternalDisplayLayout.computeScalingMetrics(
                        ExternalDisplayBoundsInput(windowWidthDp = 412, windowHeightDp = 915),
                    ),
                    supportsNativeInk = false,
                    isLocked = locked,
                    onDismiss = { dismissed.set(true) },
                    healthProbeClient = fakeProbe,
                )
            }
        }

        val expectedDisplayVersion = AppBuildVersionFormatter.formatDisplayVersion(
            shortVersion = BuildConfig.VERSION_NAME,
            gitSha = BuildConfig.GIT_SHA,
            buildTime = BuildConfig.BUILD_TIME,
        )
        composeRule.onNodeWithTag("diagnostics.screen").assertIsDisplayed()
        composeRule.onNodeWithTag("diagnostics.serverOrigin").assertTextContains("https://hub.example.com:8788")
        composeRule.onNodeWithTag("diagnostics.serverMode").assertTextContains("PocketAgent Hub")
        composeRule.onNodeWithTag("diagnostics.appVersion").assertTextContains(expectedDisplayVersion, substring = true)
        composeRule.onNodeWithTag("diagnostics.networkState").assertIsDisplayed()
        composeRule.onNodeWithTag("diagnostics.reconnectCount").assertIsDisplayed()

        // Scroll to Device & WebView section and verify live Chromium WebView version & API level.
        composeRule.onNodeWithTag("diagnostics.list")
            .performScrollToNode(hasTestTag("diagnostics.webViewVersion"))
        composeRule.onNodeWithTag("diagnostics.webViewVersion").assertIsDisplayed()
        composeRule.onNodeWithTag("diagnostics.androidVersion").assertTextContains("API ${Build.VERSION.SDK_INT}", substring = true)
        composeRule.onNodeWithTag("diagnostics.posture").assertTextContains("Phone", substring = true)

        // Scroll to Cache section
        composeRule.onNodeWithTag("diagnostics.list")
            .performScrollToNode(hasTestTag("diagnostics.okHttpCache"))
        composeRule.onNodeWithTag("diagnostics.okHttpCache").assertIsDisplayed()

        // Scroll to Copy Redacted Summary button and verify real Android ClipboardManager output.
        composeRule.onNodeWithTag("diagnostics.list")
            .performScrollToNode(hasTestTag("diagnostics.copySummaryButton"))
        composeRule.onNodeWithTag("diagnostics.copySummaryButton").performClick()
        composeRule.waitForIdle()

        val clipboard = app.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
        val copied = clipboard.primaryClip?.getItemAt(0)?.text?.toString()
        assertNotNull("Expected clipboard to contain redacted diagnostics report", copied)
        assertTrue(copied!!.contains("PocketAgent Diagnostics (Redacted)"))
        assertTrue(copied.contains("Server Origin: https://hub.example.com:8788"))
        assertTrue(copied.contains("App Version: $expectedDisplayVersion"))
        assertTrue(copied.contains("Android Version: API ${Build.VERSION.SDK_INT}"))
        assertTrue(copied.contains("Chromium WebView:"))
        assertFalse(DiagnosticsSanitizer.containsSensitivePattern(copied))
        assertFalse(DiagnosticsSanitizer.containsDisallowedPathOrUrl(copied))

        // Engaging App Lock must immediately dismiss Diagnostics.
        composeRule.runOnUiThread { locked = true }
        composeRule.waitUntil(timeoutMillis = 5_000L) { dismissed.get() }
        assertTrue(dismissed.get())
    }

    @Test
    fun serverSwitcherExposesDiagnosticsWhenUnlockedAndDisablesWhenLocked() {
        val testStore = ServerStore(persistence = InMemoryServerStorePersistence())
        val profile = testStore.add(name = "Home", urlString = "https://pa.example.com", kind = ServerKind.STANDALONE)
        val diagOpened = AtomicInteger(0)
        var locked by mutableStateOf(false)

        composeRule.setContent {
            PocketAgentTheme {
                ServerSwitcherSheet(
                    profiles = listOf(profile),
                    activeProfileId = profile.id,
                    currentUrl = profile.urlString,
                    appLockState = AppLockUiState(isEnabled = true, isLocked = locked),
                    onOpenDiagnostics = { diagOpened.incrementAndGet() },
                    onSelectServer = {},
                    onAddServer = {},
                    onEditServer = {},
                    onDeleteServer = {},
                    onReload = {},
                    onClearWebCache = {},
                    onToggleAppLock = {},
                    onLockNow = {},
                    onDismiss = {},
                )
            }
        }

        composeRule.onNodeWithTag("switcher.diagnosticsButton").assertIsDisplayed()
        composeRule.onNodeWithTag("switcher.diagnosticsButton").performClick()
        composeRule.waitForIdle()
        assertEquals(1, diagOpened.get())

        composeRule.runOnUiThread { locked = true }
        composeRule.waitForIdle()
        composeRule.onNodeWithTag("switcher.diagnosticsButton").assertIsNotEnabled()
    }

    @Test
    fun deskMonitorRendersLightDimAndLockedRedactedStatesWithOnlyRefreshAndDeepLinks() {
        val populated = WidgetSummarySnapshot(
            profileId = "srv-1",
            serverName = "Secret Internal Host pah_leak1234567890",
            serverKind = ServerKind.HUB,
            reachability = WidgetReachability.ONLINE,
            pendingApprovals = 2,
            activeAgents = 3,
            onlineHosts = 2,
            totalHosts = 2,
            ciRunningCount = 0,
            ciPassedCount = 1,
            ciFailedCount = 1,
            ciStatusKnown = true,
            ciFetchedAtEpochMs = 1_766_700_000_000L,
            fetchedAtEpochMs = 1_766_700_000_000L,
        )

        var mode by mutableStateOf(DeskMonitorDisplayMode.LIGHT)
        var locked by mutableStateOf(false)
        val refreshClicks = AtomicInteger(0)
        val inboxClicks = AtomicInteger(0)
        val agentsClicks = AtomicInteger(0)

        composeRule.setContent {
            PocketAgentTheme {
                val model = DeskMonitorWidgetModel.from(
                    snapshot = populated,
                    displayMode = mode,
                    isDockedFullBleed = true,
                    isAppLockEnabled = locked,
                    isAppLocked = locked,
                )
                DeskMonitorScreen(
                    model = model,
                    nowEpochMs = 1_766_700_060_000L,
                    themePreference = if (mode == DeskMonitorDisplayMode.DIM_NIGHT) {
                        DeskMonitorThemePreference.FORCE_DIM_NIGHT
                    } else {
                        DeskMonitorThemePreference.FORCE_LIGHT
                    },
                    onRefresh = { refreshClicks.incrementAndGet() },
                    onOpenInbox = { inboxClicks.incrementAndGet() },
                    onOpenAgents = { agentsClicks.incrementAndGet() },
                    onCycleThemePreference = {
                        mode = if (mode == DeskMonitorDisplayMode.LIGHT) {
                            DeskMonitorDisplayMode.DIM_NIGHT
                        } else {
                            DeskMonitorDisplayMode.LIGHT
                        }
                    },
                )
            }
        }

        // 1. Light state renders counts, CI fail badge, deep links & refresh — zero server name, zero Allow/Deny.
        composeRule.onNodeWithTag("deskMonitor.screen").assertIsDisplayed()
        composeRule.onNodeWithTag("deskMonitor.modeToggle").assertTextContains("Light")
        composeRule.onNodeWithTag("deskMonitor.activeAgentsCount", useUnmergedTree = true).assertTextContains("3")
        composeRule.onNodeWithTag("deskMonitor.pendingApprovalsCount", useUnmergedTree = true).assertTextContains("2")
        composeRule.onNodeWithTag("deskMonitor.ciBadge", useUnmergedTree = true).assertTextContains("CI FAIL")
        composeRule.onNodeWithTag("deskMonitor.refreshButton").performClick()
        composeRule.onNodeWithTag("deskMonitor.openInboxButton").performClick()
        composeRule.onNodeWithTag("deskMonitor.openAgentsButton").performClick()
        composeRule.waitForIdle()
        assertEquals(1, refreshClicks.get())
        assertEquals(1, inboxClicks.get())
        assertEquals(1, agentsClicks.get())
        assertTrue(composeRule.onAllNodesWithTag("deskMonitor.restrictedCard").fetchSemanticsNodes().isEmpty())

        // 2. Toggle to Dim / Night mode
        composeRule.onNodeWithTag("deskMonitor.modeToggle").performClick()
        composeRule.waitForIdle()
        composeRule.onNodeWithTag("deskMonitor.modeToggle").assertTextContains("Night Dim")
        composeRule.onNodeWithTag("deskMonitor.activeAgentsCount", useUnmergedTree = true).assertTextContains("3")
        composeRule.onNodeWithTag("deskMonitor.ciBadge", useUnmergedTree = true).assertTextContains("CI FAIL")

        // 3. Engage App Lock -> strictly neutral LOCKED placeholder with zero counts & hidden CI badge.
        composeRule.runOnUiThread { locked = true }
        composeRule.waitForIdle()
        composeRule.onNodeWithTag("deskMonitor.restrictedCard").assertIsDisplayed()
        composeRule.onNodeWithTag("deskMonitor.restrictedHeadline", useUnmergedTree = true).assertTextContains("UNLOCK APP")
        composeRule.onNodeWithText("LOCKED").assertIsDisplayed()
        assertTrue(composeRule.onAllNodesWithTag("deskMonitor.activeAgentsCount", useUnmergedTree = true).fetchSemanticsNodes().isEmpty())
        assertTrue(composeRule.onAllNodesWithTag("deskMonitor.pendingApprovalsCount", useUnmergedTree = true).fetchSemanticsNodes().isEmpty())
        assertTrue(composeRule.onAllNodesWithTag("deskMonitor.ciBadge", useUnmergedTree = true).fetchSemanticsNodes().isEmpty())
    }

    @Test
    fun deskMonitorGlanceWidgetProviderRegistersHomeScreenAndKeyguardCategories() {
        val context = ApplicationProvider.getApplicationContext<Context>()
        val mgr = AppWidgetManager.getInstance(context)
        val expectedComponent = ComponentName(context, PocketAgentDeskMonitorWidgetReceiver::class.java)
        val provider = mgr.installedProviders.firstOrNull { it.provider == expectedComponent }
        assertNotNull("Expected PocketAgentDeskMonitorWidgetReceiver to be registered", provider)
        assertTrue(
            "Desk monitor widget must support home_screen category",
            (provider!!.widgetCategory and AppWidgetProviderInfo.WIDGET_CATEGORY_HOME_SCREEN) != 0,
        )
        assertTrue(
            "Desk monitor widget must support keyguard (Lock Screen / Hub Mode) category",
            (provider.widgetCategory and AppWidgetProviderInfo.WIDGET_CATEGORY_KEYGUARD) != 0,
        )
    }
}
