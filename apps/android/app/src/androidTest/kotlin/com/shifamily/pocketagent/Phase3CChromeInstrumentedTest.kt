package com.shifamily.pocketagent

import android.os.SystemClock
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.shifamily.pocketagent.audio.AudioFocusManager
import com.shifamily.pocketagent.core.ApprovalBannerPayload
import com.shifamily.pocketagent.core.NavStateSyncPayload
import com.shifamily.pocketagent.core.NativeApprovalAgentKind
import com.shifamily.pocketagent.core.NativeDockLayoutMode
import com.shifamily.pocketagent.core.NativeDockStateMachine
import com.shifamily.pocketagent.core.NativeDockTab
import com.shifamily.pocketagent.core.NativeLiveStatusPillStateMachine
import com.shifamily.pocketagent.core.NativeNavRouteKind
import com.shifamily.pocketagent.core.NativeVoiceMode
import com.shifamily.pocketagent.core.VoiceNowPlayingSnapshot
import com.shifamily.pocketagent.core.VoiceStateSyncPayload
import com.shifamily.pocketagent.ui.chrome.ApprovalBanner
import com.shifamily.pocketagent.ui.chrome.LiveStatusPill
import com.shifamily.pocketagent.ui.chrome.NativeBottomDock
import com.shifamily.pocketagent.ui.chrome.NativeNavigationRail
import com.shifamily.pocketagent.ui.chrome.VoiceHUD
import com.shifamily.pocketagent.ui.theme.PocketAgentTheme
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class Phase3CChromeInstrumentedTest {

    @get:Rule
    val composeRule = createComposeRule()

    @Test
    fun audioFocusManagerWiresMediaSessionStrictlyWhileVoiceLeaseHeld() {
        val context = ApplicationProvider.getApplicationContext<PocketAgentApplication>()
        val manager = AudioFocusManager(context)

        assertFalse("MediaSession must be inactive while idle", manager.isMediaSessionActive)

        manager.setWebVoiceActive("qa-window", true)
        manager.updateNowPlaying(
            "qa-window",
            VoiceNowPlayingSnapshot(
                title = "Gemini Live",
                subtitle = "PocketAgent · Live",
                playbackRate = 1.0,
                isLiveStream = true,
            ),
        )
        waitUntil { manager.isMediaSessionActive }
        assertTrue("MediaSession must be active while voice lease is held", manager.isMediaSessionActive)

        // Release lease -> MediaSession immediately deactivated and released.
        manager.setWebVoiceActive("qa-window", false)
        waitUntil { !manager.isMediaSessionActive }
        assertFalse("MediaSession must clear immediately on lease release", manager.isMediaSessionActive)

        // Re-acquire and verify releaseAll() (App Lock) tears down immediately.
        manager.setWebVoiceActive("qa-window", true)
        waitUntil { manager.isMediaSessionActive }
        assertTrue(manager.isMediaSessionActive)
        manager.releaseAll()
        waitUntil { !manager.isMediaSessionActive }
        assertFalse(manager.isMediaSessionActive)
    }

    @Test
    fun approvalBannerDisplaysFixedGenericCopyAndRequiresExplicitTap() {
        var decision = ""
        val banner = ApprovalBannerPayload(
            approvalId = "ap-ui-1",
            sessionId = "sess-ui-1",
            agentKind = NativeApprovalAgentKind.CODING,
            url = "#/s/sess-ui-1",
        )
        composeRule.setContent {
            PocketAgentTheme {
                ApprovalBanner(
                    banner = banner,
                    additionalQueuedCount = 2,
                    isLocked = false,
                    isDarkSurface = false,
                    onOpen = { decision = "open" },
                    onAllow = { decision = "allow" },
                    onDeny = { decision = "deny" },
                    onHideLocally = { decision = "hide" },
                    onHaptic = {},
                )
            }
        }

        composeRule.onNodeWithText("Coding Agent — Approval needed").assertIsDisplayed()
        composeRule.onNodeWithText("+2 more waiting").assertIsDisplayed()
        assertEquals("", decision)

        composeRule.onNodeWithTag("approvalBanner.allowButton").performClick()
        assertEquals("allow", decision)

        composeRule.onNodeWithTag("approvalBanner.denyButton").performClick()
        assertEquals("deny", decision)

        composeRule.onNodeWithTag("approvalBanner.openButton").performClick()
        assertEquals("open", decision)
    }

    @Test
    fun adaptiveDockRailVoiceHudAndLiveStatusPillRenderAndDispatchActions() {
        var selectedTab: NativeDockTab? = null
        var voiceStopped = false
        var voiceMuted = false
        var voiceExpandedToggled = false
        var pillOpened = false

        val dockState = NativeDockStateMachine(
            nav = NavStateSyncPayload(
                routeKind = NativeNavRouteKind.HOME,
                isHub = true,
                activeTab = NativeDockTab.HOME,
                pendingApprovals = 3,
                runningAgents = 2,
                showDock = true,
            ),
            isAuthenticated = true,
            layoutMode = NativeDockLayoutMode.BOTTOM_DOCK,
        )
        val pillState = NativeLiveStatusPillStateMachine(
            nav = NavStateSyncPayload(
                routeKind = NativeNavRouteKind.INK_BREAKOUT,
                isHub = false,
                activeTab = NativeDockTab.NOTES,
                pendingApprovals = 1,
                runningAgents = 2,
                showDock = false,
            ),
            isLargeScreen = true,
            isAuthenticated = true,
        )

        composeRule.setContent {
            PocketAgentTheme {
                androidx.compose.foundation.layout.Column {
                    NativeBottomDock(
                        state = dockState,
                        isDarkSurface = false,
                        isVoiceActive = false,
                        onSelectTab = { selectedTab = it },
                        onOpenInbox = {},
                        onTriggerVoice = {},
                        onOpenServerSwitcher = {},
                        onQuickCapture = {},
                        onHaptic = {},
                    )
                    VoiceHUD(
                        voice = VoiceStateSyncPayload(
                            active = true,
                            mode = NativeVoiceMode.GEMINI_LIVE,
                            muted = false,
                            level = 0.45,
                        ),
                        isExpanded = false,
                        isLocked = false,
                        isDarkSurface = false,
                        reducedMotion = true,
                        audioOutputRouteLabel = "Bluetooth",
                        onToggleMute = { voiceMuted = true },
                        onStop = { voiceStopped = true },
                        onToggleExpanded = { voiceExpandedToggled = true },
                        onHaptic = {},
                    )
                    LiveStatusPill(
                        state = pillState,
                        isDarkSurface = false,
                        onOpenAgents = { pillOpened = true },
                        onToggleCollapsed = {},
                        onHaptic = {},
                    )
                }
            }
        }

        composeRule.onNodeWithTag("dock.container").assertIsDisplayed()
        composeRule.onNodeWithTag("dock.agentsBadge", useUnmergedTree = true).assertIsDisplayed()
        composeRule.onNodeWithTag("dock.tab.hub").performClick()
        assertEquals(NativeDockTab.HUB, selectedTab)

        composeRule.onNodeWithTag("voiceHUD.container").assertIsDisplayed()
        composeRule.onNodeWithTag("voiceHUD.expandButton").performClick()
        assertTrue(voiceExpandedToggled)
        composeRule.onNodeWithTag("voiceHUD.muteButton").performClick()
        assertTrue(voiceMuted)
        composeRule.onNodeWithTag("voiceHUD.stopButton").performClick()
        assertTrue(voiceStopped)

        composeRule.onNodeWithTag("liveStatusPill.openAgentsButton").performClick()
        assertTrue(pillOpened)
    }

    @Test
    fun navigationRailRendersAllHubDestinationsAndQuickCapture() {
        var captured = false
        val railState = NativeDockStateMachine(
            nav = NavStateSyncPayload(
                routeKind = NativeNavRouteKind.NOTES,
                isHub = true,
                activeTab = NativeDockTab.NOTES,
                pendingApprovals = 1,
                runningAgents = 0,
                showDock = true,
            ),
            isAuthenticated = true,
            layoutMode = NativeDockLayoutMode.NAVIGATION_RAIL,
        )
        composeRule.setContent {
            PocketAgentTheme {
                NativeNavigationRail(
                    state = railState,
                    isDarkSurface = false,
                    isVoiceActive = false,
                    onSelectTab = {},
                    onOpenInbox = {},
                    onTriggerVoice = {},
                    onOpenServerSwitcher = {},
                    onQuickCapture = { captured = true },
                    onHaptic = {},
                )
            }
        }
        composeRule.onNodeWithTag("rail.container").assertIsDisplayed()
        composeRule.onNodeWithTag("rail.tab.hub").assertIsDisplayed()
        composeRule.onNodeWithTag("rail.quickCaptureButton").performClick()
        assertTrue(captured)
    }

    private fun waitUntil(timeoutMs: Long = 3_000L, predicate: () -> Boolean) {
        val deadline = SystemClock.uptimeMillis() + timeoutMs
        while (SystemClock.uptimeMillis() < deadline) {
            if (predicate()) return
            SystemClock.sleep(25L)
        }
    }
}
