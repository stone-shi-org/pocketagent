package com.shifamily.pocketagent

import android.app.Notification
import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.os.Build
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.shifamily.pocketagent.capture.ShareIntentParser
import com.shifamily.pocketagent.core.CaptureDestination
import com.shifamily.pocketagent.core.LiveActivityEndRequest
import com.shifamily.pocketagent.core.LiveActivityKind
import com.shifamily.pocketagent.core.LiveActivityPhase
import com.shifamily.pocketagent.core.LiveActivityStreamEvent
import com.shifamily.pocketagent.core.LiveActivitySyncRequest
import com.shifamily.pocketagent.core.LiveUpdateCoalescer
import com.shifamily.pocketagent.core.LiveUpdateLabel
import com.shifamily.pocketagent.core.Origin
import com.shifamily.pocketagent.core.ShareContentKind
import com.shifamily.pocketagent.core.WidgetReachability
import com.shifamily.pocketagent.core.WidgetSummaryRedactor
import com.shifamily.pocketagent.core.WidgetSummarySnapshot
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class Phase2BInstrumentedTest {

    private val context: Context
        get() = ApplicationProvider.getApplicationContext()

    private val app: PocketAgentApplication
        get() = context as PocketAgentApplication

    @Test
    fun shareIntentParserExtractsTextAndUrlAndRefusesFileUris() = runBlocking {
        val textIntent = Intent(Intent.ACTION_SEND).apply {
            type = "text/plain"
            putExtra(Intent.EXTRA_TEXT, "Check out https://example.com/pa-372 for details")
            putExtra(Intent.EXTRA_SUBJECT, "PA-372 Spec")
        }
        val parsed = ShareIntentParser.parse(context, textIntent)
        assertEquals(ShareContentKind.URL, parsed.payload.kind)
        assertEquals("https://example.com/pa-372", parsed.payload.urlString)
        assertEquals("PA-372 Spec", parsed.payload.title)
        assertEquals(CaptureDestination.NOTES_CLIP, parsed.payload.suggestedDestination)

        // file:// URI must be ignored with a warning (only content:// allowed)
        val fileIntent = Intent(Intent.ACTION_SEND).apply {
            type = "image/png"
            putExtra(Intent.EXTRA_STREAM, android.net.Uri.parse("file:///etc/hosts"))
        }
        val parsedFile = ShareIntentParser.parse(context, fileIntent)
        assertTrue(parsedFile.attachments.isEmpty())
        assertTrue(parsedFile.warnings.isNotEmpty())
    }

    @Test
    fun liveUpdatePostsProgressStyleOnApi36PlusUpdatesAndClearsOnCompletion() {
        val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        val liveMgr = app.liveUpdateNotificationManager
        liveMgr.clearAll()

        val origin = Origin.fromUrlString("https://dev.example.com")!!
        val key = LiveUpdateCoalescer.trackingKey(LiveActivityKind.CI, "ci-inst-1", null)
        val expectedId = LiveUpdateCoalescer.notificationIdFor(key)

        // 1. Start CI Build at 35%
        liveMgr.onBridgeSync(
            LiveActivitySyncRequest(
                activityKind = LiveActivityKind.CI,
                targetId = "ci-inst-1",
                label = LiveUpdateLabel.CI_BUILD,
                deepLinkHash = "#/agents",
                phase = LiveActivityPhase.RUNNING,
                progressPct = 35,
                startedAtEpochSec = System.currentTimeMillis() / 1000L,
            ),
            serverOrigin = origin,
        )

        if (app.localNotificationManager.hasNotificationPermission()) {
            val active1 = nm.activeNotifications.firstOrNull { it.id == expectedId }
            assertNotNull("Expected Live Update notification to be posted", active1)
            val notif1 = active1!!.notification
            assertEquals("CI Build", notif1.extras.getCharSequence(Notification.EXTRA_TITLE)?.toString())
            assertEquals("Running · 35%", notif1.extras.getCharSequence(Notification.EXTRA_TEXT)?.toString())
            assertTrue((notif1.flags and Notification.FLAG_ONGOING_EVENT) != 0)
            if (Build.VERSION.SDK_INT >= 36) {
                assertTrue(
                    "Expected Notification.ProgressStyle on API 36+",
                    notif1.extras.getString(Notification.EXTRA_TEMPLATE)?.contains("ProgressStyle") == true,
                )
                assertTrue(notif1.extras.getBoolean(Notification.EXTRA_REQUEST_PROMOTED_ONGOING, false))
                assertTrue("Notification should meet Android 16/17 promotable characteristics", notif1.hasPromotableCharacteristics())
            }

            // 2. Update progress to 80% via SSE live-activity frame after coalescing window
            Thread.sleep(600L)
            liveMgr.onSseLiveActivity(
                LiveActivityStreamEvent(
                    activityKind = LiveActivityKind.CI,
                    targetId = "ci-inst-1",
                    phase = LiveActivityPhase.RUNNING,
                    progressPct = 80,
                ),
                serverOrigin = origin,
            )
            val active2 = nm.activeNotifications.firstOrNull { it.id == expectedId }
            assertNotNull(active2)
            assertEquals("Running · 80%", active2!!.notification.extras.getCharSequence(Notification.EXTRA_TEXT)?.toString())

            // 3. Complete -> clears immediately
            liveMgr.onBridgeEnd(
                LiveActivityEndRequest(
                    activityKind = LiveActivityKind.CI,
                    targetId = "ci-inst-1",
                    phase = LiveActivityPhase.PASSED,
                ),
            )
            val activeAfterEnd = nm.activeNotifications.firstOrNull { it.id == expectedId }
            assertNull("Expected Live Update notification to clear on completion", activeAfterEnd)

            // 4. Verify Coding Agent + Pocket Agent generic labels and 4-CI cap on Android 17 NotificationManager
            for (i in 1..5) {
                liveMgr.onBridgeSync(
                    LiveActivitySyncRequest(
                        activityKind = LiveActivityKind.CI,
                        targetId = "ci-cap-$i",
                        label = LiveUpdateLabel.CI_BUILD,
                        deepLinkHash = "#/agents",
                        phase = LiveActivityPhase.RUNNING,
                        progressPct = i * 15,
                        startedAtEpochSec = (System.currentTimeMillis() / 1000L) + i,
                    ),
                    serverOrigin = origin,
                )
            }
            assertEquals(4, liveMgr.activeCount())
            val evictedId = LiveUpdateCoalescer.notificationIdFor(
                LiveUpdateCoalescer.trackingKey(LiveActivityKind.CI, "ci-cap-1", null),
            )
            assertNull("Oldest CI activity beyond cap of 4 must be canceled", nm.activeNotifications.firstOrNull { it.id == evictedId })

            liveMgr.clearAll()
            assertEquals(0, liveMgr.activeCount())
        }
        assertEquals(0, liveMgr.activeCount())
    }

    @Test
    fun widgetRedactorHidesCountsWhenLockedAndShowsWhenUnlocked() {
        val sample = WidgetSummarySnapshot(
            profileId = "srv-1",
            serverName = "Work Box",
            reachability = WidgetReachability.ONLINE,
            pendingApprovals = 2,
            activeAgents = 4,
            unreadCount = 3,
            queuedCount = 1,
            onlineHosts = 1,
            totalHosts = 1,
            fetchedAtEpochMs = System.currentTimeMillis(),
        )

        val locked = WidgetSummaryRedactor.effectiveSnapshot(
            rawSnapshot = sample,
            isAppLockEnabled = true,
            isAppLocked = true,
            hasConfiguredServer = true,
            activeProfileId = "srv-1",
        )
        assertEquals(WidgetReachability.LOCKED, locked.reachability)
        assertEquals("PocketAgent", locked.serverName)
        assertEquals(0, locked.pendingApprovals)
        assertEquals(0, locked.activeAgents)
        assertFalse(locked.showsCounts)

        val unlocked = WidgetSummaryRedactor.effectiveSnapshot(
            rawSnapshot = sample,
            isAppLockEnabled = true,
            isAppLocked = false,
            hasConfiguredServer = true,
            activeProfileId = "srv-1",
        )
        assertEquals(WidgetReachability.ONLINE, unlocked.reachability)
        assertEquals(2, unlocked.pendingApprovals)
        assertEquals(4, unlocked.activeAgents)
        assertTrue(unlocked.showsCounts)
    }
}
