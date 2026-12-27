package com.shifamily.pocketagent

import android.Manifest
import android.app.Notification
import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.SystemClock
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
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
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class Phase2BInstrumentedTest {

    private val context: Context
        get() = ApplicationProvider.getApplicationContext()

    private val app: PocketAgentApplication
        get() = context as PocketAgentApplication

    private val notificationManager: NotificationManager
        get() = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager

    @Before
    fun setUp() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            InstrumentationRegistry.getInstrumentation().uiAutomation.grantRuntimePermission(
                context.packageName,
                Manifest.permission.POST_NOTIFICATIONS,
            )
        }
        app.liveUpdateNotificationManager.clearAll()
        notificationManager.cancelAll()
    }

    @After
    fun tearDown() {
        app.liveUpdateNotificationManager.clearAll()
        notificationManager.cancelAll()
    }

    @Test
    fun shareIntentParserExtractsTextAndUrlAndRefusesUnsafeUris() = runBlocking {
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
            putExtra(Intent.EXTRA_STREAM, Uri.parse("file:///etc/hosts"))
        }
        val parsedFile = ShareIntentParser.parse(context, fileIntent)
        assertTrue(parsedFile.attachments.isEmpty())
        assertTrue(parsedFile.warnings.isNotEmpty())

        // Own FileProvider URI (direct and multi-user prefixed) must be rejected
        val ownAuthority = "${context.packageName}.fileprovider"
        for (rawUri in listOf(
            "content://$ownAuthority/cache/internal-secret.pdf",
            "content://0@$ownAuthority/cache/internal-secret.pdf",
        )) {
            val ownProviderIntent = Intent(Intent.ACTION_SEND).apply {
                type = "application/pdf"
                putExtra(Intent.EXTRA_STREAM, Uri.parse(rawUri))
            }
            val parsedOwn = ShareIntentParser.parse(context, ownProviderIntent)
            assertTrue("Own FileProvider URI must not yield attachments: $rawUri", parsedOwn.attachments.isEmpty())
            assertTrue("Own FileProvider URI must emit a warning: $rawUri", parsedOwn.warnings.isNotEmpty())
        }
    }

    @Test
    fun liveUpdatePostsProgressStyleOnApi36PlusUpdatesAndClearsOnCompletion() {
        // Never silently skip: POST_NOTIFICATIONS must be granted for this test.
        awaitUntil(
            timeoutMs = 5_000L,
            failureMessage = "POST_NOTIFICATIONS permission was not granted to ${context.packageName}",
        ) {
            app.localNotificationManager.hasNotificationPermission()
        }

        val nm = notificationManager
        val liveMgr = app.liveUpdateNotificationManager
        val origin = Origin.fromUrlString("https://dev.example.com")!!
        val key = LiveUpdateCoalescer.trackingKey(LiveActivityKind.CI, "ci-inst-1", null)
        val expectedId = LiveUpdateCoalescer.notificationIdFor(key)
        val capIds = (1..5).map { i ->
            LiveUpdateCoalescer.notificationIdFor(
                LiveUpdateCoalescer.trackingKey(LiveActivityKind.CI, "ci-cap-$i", null),
            )
        }
        val allTestIds = (capIds + expectedId).toSet()

        // Ensure no lingering async cancel from setUp/previous runs before starting.
        awaitUntil(
            failureMessage = "Pre-existing test notifications did not clear before test start",
        ) {
            nm.activeNotifications.none { it.id in allTestIds }
        }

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

        val active1 = awaitUntilNotNull(
            failureMessage = "Expected Live Update notification (id=$expectedId, 35%) to be posted",
        ) {
            nm.activeNotifications.firstOrNull { sbn ->
                sbn.id == expectedId &&
                    sbn.notification.extras.getCharSequence(Notification.EXTRA_TEXT)?.toString() == "Running · 35%"
            }
        }
        val notif1 = active1.notification
        assertEquals("CI Build", notif1.extras.getCharSequence(Notification.EXTRA_TITLE)?.toString())
        assertEquals("Running · 35%", notif1.extras.getCharSequence(Notification.EXTRA_TEXT)?.toString())
        assertTrue((notif1.flags and Notification.FLAG_ONGOING_EVENT) != 0)
        if (Build.VERSION.SDK_INT >= 36) {
            assertTrue(
                "Expected Notification.ProgressStyle on API 36+",
                notif1.extras.getString(Notification.EXTRA_TEMPLATE)?.contains("ProgressStyle") == true,
            )
            assertTrue(notif1.extras.getBoolean(Notification.EXTRA_REQUEST_PROMOTED_ONGOING, false))
            assertTrue(
                "Notification should meet Android 16/17 promotable characteristics",
                notif1.hasPromotableCharacteristics(),
            )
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
        val active2 = awaitUntilNotNull(
            failureMessage = "Expected Live Update notification (id=$expectedId) to update to Running · 80%",
        ) {
            nm.activeNotifications.firstOrNull { sbn ->
                sbn.id == expectedId &&
                    sbn.notification.extras.getCharSequence(Notification.EXTRA_TEXT)?.toString() == "Running · 80%"
            }
        }
        assertEquals("CI Build", active2.notification.extras.getCharSequence(Notification.EXTRA_TITLE)?.toString())
        assertTrue((active2.notification.flags and Notification.FLAG_ONGOING_EVENT) != 0)

        // 3. Complete -> clears immediately
        liveMgr.onBridgeEnd(
            LiveActivityEndRequest(
                activityKind = LiveActivityKind.CI,
                targetId = "ci-inst-1",
                phase = LiveActivityPhase.PASSED,
            ),
        )
        awaitUntil(
            failureMessage = "Expected Live Update notification (id=$expectedId) to clear on completion",
        ) {
            nm.activeNotifications.none { it.id == expectedId }
        }
        assertEquals(0, liveMgr.activeCount())

        // 4. Verify 4-CI cap on NotificationManager: posting 5 keeps ci-cap-2..5 and evicts ci-cap-1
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
        val evictedId = capIds.first()
        val keptIds = capIds.drop(1).toSet()
        awaitUntil(
            failureMessage = "Expected ci-cap-2..5 to be active and oldest ci-cap-1 (id=$evictedId) to be evicted",
        ) {
            val activeIds = nm.activeNotifications.mapTo(HashSet()) { it.id }
            evictedId !in activeIds && keptIds.all { it in activeIds }
        }

        // 5. clearAll cancels every remaining Live Update notification
        liveMgr.clearAll()
        assertEquals(0, liveMgr.activeCount())
        awaitUntil(
            failureMessage = "Expected all Live Update notifications to clear after clearAll()",
        ) {
            nm.activeNotifications.none { it.id in allTestIds }
        }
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

    private fun <T> awaitUntilNotNull(
        timeoutMs: Long = 8_000L,
        pollIntervalMs: Long = 50L,
        failureMessage: String,
        supplier: () -> T?,
    ): T {
        val deadline = SystemClock.elapsedRealtime() + timeoutMs
        while (true) {
            val value = supplier()
            if (value != null) return value
            if (SystemClock.elapsedRealtime() >= deadline) {
                throw AssertionError(failureMessage)
            }
            Thread.sleep(pollIntervalMs)
        }
    }

    private fun awaitUntil(
        timeoutMs: Long = 8_000L,
        pollIntervalMs: Long = 50L,
        failureMessage: String,
        condition: () -> Boolean,
    ) {
        val deadline = SystemClock.elapsedRealtime() + timeoutMs
        while (true) {
            if (condition()) return
            if (SystemClock.elapsedRealtime() >= deadline) {
                throw AssertionError(failureMessage)
            }
            Thread.sleep(pollIntervalMs)
        }
    }
}
