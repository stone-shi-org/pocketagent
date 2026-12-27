package com.shifamily.pocketagent

import android.Manifest
import android.app.Activity
import android.content.ClipData
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.SystemClock
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.widget.FrameLayout
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Text
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.hideFromAccessibility
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.content.ContextCompat
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.shifamily.pocketagent.core.AppLockAction
import com.shifamily.pocketagent.core.AppLockPolicy
import com.shifamily.pocketagent.core.DeviceLayoutClassifier
import com.shifamily.pocketagent.core.ExpectedExternalActivityKind
import com.shifamily.pocketagent.core.Origin
import com.shifamily.pocketagent.core.ServerKind
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.security.AppLockAwareActivityLauncher
import com.shifamily.pocketagent.security.AppLockManager
import com.shifamily.pocketagent.security.AppLockUiState
import com.shifamily.pocketagent.security.LeaseDeadlineScheduler
import com.shifamily.pocketagent.security.LeaseTimerHandle
import com.shifamily.pocketagent.security.parseFileChooserActivityResult
import com.shifamily.pocketagent.ui.screens.LockScreenOverlay
import com.shifamily.pocketagent.ui.theme.PocketAgentTheme
import com.shifamily.pocketagent.webview.PocketWebViewController
import com.shifamily.pocketagent.webview.WebShellState
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.io.BufferedReader
import java.io.InputStreamReader
import java.net.InetAddress
import java.net.ServerSocket
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference
import kotlin.concurrent.thread

@RunWith(AndroidJUnit4::class)
class Phase0ReviewFixesInstrumentedTest {

    @get:Rule
    val composeRule = createComposeRule()

    private val context: Context
        get() = ApplicationProvider.getApplicationContext()

    @Test
    fun finding1_fileChooserIntentAndCallbackCompletionAcrossCancelAndLock() {
        val server = LocalHttpServer { _ ->
            val html = """
                <!doctype html>
                <html>
                <body style="margin:0;padding:0;">
                  <input id="picker" type="file" accept="image/*,.pdf" multiple
                         style="position:fixed;inset:0;width:100vw;height:100vh;opacity:0.01;" />
                </body>
                </html>
            """.trimIndent()
            HttpReply(200, "text/html; charset=utf-8", html.toByteArray())
        }
        server.start()

        val pageLoaded = CountDownLatch(1)
        val firstLaunchLatch = CountDownLatch(1)
        val secondLaunchLatch = CountDownLatch(1)
        val capturedIntents = CopyOnWriteArrayList<Intent>()
        val launchCount = AtomicInteger(0)
        val locked = AtomicBoolean(false)
        val controllerRef = AtomicReference<PocketWebViewController?>()

        try {
            val baseUrl = "http://127.0.0.1:${server.port}"
            val profile = ServerProfile.create(
                id = "srv-file-chooser",
                name = "File Chooser Test",
                urlString = baseUrl,
                kind = ServerKind.STANDALONE,
            )

            composeRule.runOnUiThread {
                val controller = PocketWebViewController(
                    context = context,
                    shellState = WebShellState(),
                    isLockedProvider = { locked.get() },
                    onDidFinishLoad = { _, _ -> pageLoaded.countDown() },
                    onBridgeMessage = {},
                    onDeepLink = {},
                    onLaunchFileChooser = { intent, callback ->
                        capturedIntents.add(intent)
                        val n = launchCount.incrementAndGet()
                        // Simulate user canceling the chooser on first launch and returning null cleanly
                        callback(null)
                        if (n == 1) firstLaunchLatch.countDown()
                        if (n == 2) secondLaunchLatch.countDown()
                        true
                    },
                )
                controllerRef.set(controller)
            }
            val controller = controllerRef.get()!!
            composeRule.setContent {
                AndroidView(
                    factory = { controller.webView },
                    modifier = Modifier.fillMaxSize(),
                )
            }
            composeRule.waitForIdle()
            composeRule.runOnUiThread {
                controller.bindServer(profile, DeviceLayoutClassifier.classify(412, 915))
            }

            assertTrue("Test page did not load", pageLoaded.await(15, TimeUnit.SECONDS))
            composeRule.waitForIdle()

            // Trigger 1st file chooser via genuine touch gesture on attached WebView <input type="file">
            composeRule.runOnUiThread {
                dispatchTap(controller.webView, controller.webView.width / 2f, controller.webView.height / 2f)
            }
            assertTrue("1st onShowFileChooser was not triggered", firstLaunchLatch.await(10, TimeUnit.SECONDS))

            val firstIntent = capturedIntents.first()
            assertEquals(Intent.ACTION_GET_CONTENT, firstIntent.action)
            assertTrue(firstIntent.categories?.contains(Intent.CATEGORY_OPENABLE) == true)
            assertTrue(firstIntent.getBooleanExtra(Intent.EXTRA_ALLOW_MULTIPLE, false))
            val extraMimes = firstIntent.getStringArrayExtra(Intent.EXTRA_MIME_TYPES)?.toSet().orEmpty()
            assertTrue("Expected image/* in EXTRA_MIME_TYPES, got $extraMimes", extraMimes.contains("image/*"))
            assertTrue("Expected application/pdf in EXTRA_MIME_TYPES, got $extraMimes", extraMimes.contains("application/pdf"))

            // Trigger 2nd file chooser — proves 1st callback completed cleanly and Chromium is not wedged
            composeRule.runOnUiThread {
                dispatchTap(controller.webView, controller.webView.width / 2f, controller.webView.height / 2f)
            }
            assertTrue("2nd onShowFileChooser was not triggered after cancel", secondLaunchLatch.await(10, TimeUnit.SECONDS))
            assertEquals(2, launchCount.get())

            // While locked, onShowFileChooser must immediately complete its ValueCallback with null
            // without invoking the launcher.
            locked.set(true)
            val lockedCallbackDone = AtomicBoolean(false)
            val lockedCallbackValue = AtomicReference<Array<Uri>?>(arrayOf(Uri.parse("content://sentinel")))
            composeRule.runOnUiThread {
                val handled = controller.webView.webChromeClient!!.onShowFileChooser(
                    controller.webView,
                    ValueCallback { result ->
                        lockedCallbackValue.set(result)
                        lockedCallbackDone.set(true)
                    },
                    fakeFileChooserParams(),
                )
                assertTrue(handled)
            }
            assertTrue("Locked onShowFileChooser must complete callback", lockedCallbackDone.get())
            assertNull("Locked onShowFileChooser must pass null", lockedCallbackValue.get())
            assertEquals("Launcher must not be invoked while locked", 2, launchCount.get())
        } finally {
            composeRule.runOnUiThread { controllerRef.get()?.destroy() }
            server.stop()
        }

        // Also verify single-select, multi-select ClipData, and cancel result parsing.
        assertNull(parseFileChooserActivityResult(Activity.RESULT_CANCELED, Intent()))

        val singleUri = Uri.parse("content://com.example.provider/doc/1")
        val singleParsed = parseFileChooserActivityResult(Activity.RESULT_OK, Intent().apply { data = singleUri })
        assertEquals(listOf(singleUri), singleParsed?.toList())

        val uriA = Uri.parse("content://com.example.provider/doc/a")
        val uriB = Uri.parse("content://com.example.provider/doc/b")
        val clip = ClipData.newRawUri("files", uriA).apply { addItem(ClipData.Item(uriB)) }
        val multiParsed = parseFileChooserActivityResult(Activity.RESULT_OK, Intent().apply { clipData = clip })
        assertEquals(listOf(uriA, uriB), multiParsed?.toList())
    }

    @Test
    fun finding2_webMediaPermissionRequestsRuntimePermissionBeforeGranting() {
        val hasAudioAlready = ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) ==
            PackageManager.PERMISSION_GRANTED

        val server = LocalHttpServer { _ ->
            val html = """
                <!doctype html>
                <html>
                <body style="margin:0;padding:0;">
                  <script>
                    window.requestMic = function() {
                      window.__gumOutcome = 'pending';
                      navigator.mediaDevices.getUserMedia({ audio: true })
                        .then(function(s) {
                          s.getTracks().forEach(function(t) { t.stop(); });
                          window.__gumOutcome = 'granted';
                        })
                        .catch(function(e) {
                          window.__gumOutcome = 'denied:' + (e && e.name ? e.name : String(e));
                        });
                    };
                  </script>
                </body>
                </html>
            """.trimIndent()
            HttpReply(200, "text/html; charset=utf-8", html.toByteArray())
        }
        server.start()

        val pageLoaded = CountDownLatch(1)
        val permPromptLatch = CountDownLatch(1)
        val requestedAndroidPerms = CopyOnWriteArrayList<String>()
        val locked = AtomicBoolean(false)
        val controllerRef = AtomicReference<PocketWebViewController?>()

        try {
            val baseUrl = "http://127.0.0.1:${server.port}"
            val profile = ServerProfile.create(
                id = "srv-media-perm",
                name = "Media Perm Test",
                urlString = baseUrl,
                kind = ServerKind.STANDALONE,
            )

            composeRule.runOnUiThread {
                val controller = PocketWebViewController(
                    context = context,
                    shellState = WebShellState(),
                    isLockedProvider = { locked.get() },
                    onDidFinishLoad = { _, _ -> pageLoaded.countDown() },
                    onBridgeMessage = {},
                    onDeepLink = {},
                    onRequestMediaPermissions = { perms, callback ->
                        requestedAndroidPerms.addAll(perms.toList())
                        permPromptLatch.countDown()
                        // Simulate user denying Android runtime permission
                        callback(perms.associateWith { false })
                        true
                    },
                )
                controllerRef.set(controller)
            }
            val controller = controllerRef.get()!!
            composeRule.setContent {
                AndroidView(
                    factory = { controller.webView },
                    modifier = Modifier.fillMaxSize(),
                )
            }
            composeRule.waitForIdle()
            composeRule.runOnUiThread {
                controller.bindServer(profile, DeviceLayoutClassifier.classify(412, 915))
            }

            assertTrue("Test page did not load", pageLoaded.await(15, TimeUnit.SECONDS))
            composeRule.waitForIdle()

            evalJsSync(controller, "window.requestMic()")

            if (!hasAudioAlready) {
                val prompted = permPromptLatch.await(10, TimeUnit.SECONDS)
                val outcome = evalJsSync(controller, "String(window.__gumOutcome || '')")
                assertTrue(
                    "Expected Android RECORD_AUDIO runtime permission request before WebView grant (outcome=$outcome)",
                    prompted,
                )
                assertTrue(
                    "Expected RECORD_AUDIO in requested perms, got $requestedAndroidPerms",
                    requestedAndroidPerms.contains(Manifest.permission.RECORD_AUDIO),
                )
                composeRule.waitUntil(timeoutMillis = 10_000L) {
                    evalJsSync(controller, "String(window.__gumOutcome || '')").startsWith("denied:")
                }
            }

            // While locked, getUserMedia must always be denied without prompting runtime permissions.
            val promptsBeforeLock = requestedAndroidPerms.size
            locked.set(true)
            evalJsSync(controller, "window.__gumOutcome = ''; window.requestMic()")
            composeRule.waitUntil(timeoutMillis = 10_000L) {
                evalJsSync(controller, "String(window.__gumOutcome || '')").startsWith("denied:")
            }
            assertEquals("Must not request runtime perms while locked", promptsBeforeLock, requestedAndroidPerms.size)
        } finally {
            composeRule.runOnUiThread { controllerRef.get()?.destroy() }
            server.stop()
        }
    }

    @Test
    fun finding3_expireCookiesForOriginLeavesOtherServersSignedIn() {
        val originA = Origin.create("https", "server-a-review.example.test", null)!!
        val originB = Origin.create("https", "server-b-review.example.test", null)!!
        val subPathUrlA = "https://server-a-review.example.test/pa"
        val cm = CookieManager.getInstance()

        composeRule.runOnUiThread {
            cm.setAcceptCookie(true)
            cm.setCookie(originA.serialized, "pocketagent_sid=session_a_root; Path=/; Secure; HttpOnly")
            cm.setCookie(originA.serialized, "custom_csrf=csrf_a; Path=/; Secure")
            cm.setCookie(subPathUrlA, "sub_session=sub_a; Path=/pa; Secure")
            cm.setCookie(originB.serialized, "pocketagent_sid=session_b_keep; Path=/; Secure; HttpOnly")
            cm.flush()
        }

        try {
            val beforeA = cm.getCookie(originA.serialized).orEmpty()
            val beforeB = cm.getCookie(originB.serialized).orEmpty()
            assertTrue("Expected server A cookie seeded", beforeA.contains("pocketagent_sid=session_a_root"))
            assertTrue("Expected server B cookie seeded", beforeB.contains("pocketagent_sid=session_b_keep"))

            composeRule.runOnUiThread {
                PocketWebViewController.expireCookiesForOrigin(originA, subPathUrlA)
            }

            val afterARoot = cm.getCookie(originA.serialized).orEmpty()
            val afterASub = cm.getCookie(subPathUrlA).orEmpty()
            val afterB = cm.getCookie(originB.serialized).orEmpty()

            assertFalse("Server A session cookie must be expired: $afterARoot", afterARoot.contains("pocketagent_sid="))
            assertFalse("Server A custom cookie must be expired: $afterARoot", afterARoot.contains("custom_csrf="))
            assertFalse("Server A subpath cookie must be expired: $afterASub", afterASub.contains("sub_session="))
            assertTrue("Server B session cookie must remain intact: $afterB", afterB.contains("pocketagent_sid=session_b_keep"))
        } finally {
            composeRule.runOnUiThread {
                PocketWebViewController.expireCookiesForOrigin(originA, subPathUrlA)
                PocketWebViewController.expireCookiesForOrigin(originB)
            }
        }
    }

    @Test
    fun finding4_appLockAwareLauncherFailsClosedWhenLockedOrOnLaunchError() {
        val prefs = context.getSharedPreferences(AppLockManager.PREFS_NAME, Context.MODE_PRIVATE)
        val originalEnabled = prefs.getBoolean("app_lock_enabled", false)
        try {
            prefs.edit().putBoolean("app_lock_enabled", true).commit()
            var fakeNowMs = 10_000L
            val lockedManager = AppLockManager(context, elapsedRealtimeClockMs = { fakeNowMs })
            assertTrue("AppLockManager initialized with enabled pref must start locked", lockedManager.isLocked)

            // Locked AppLockManager refuses to issue any expected-external-activity lease.
            assertNull(lockedManager.beginExpectedExternalActivity(ExpectedExternalActivityKind.DOCUMENT_SCANNER))

            // AppLockAwareActivityLauncher refuses to launch while locked without invoking the underlying launcher.
            var invoked = false
            var lastToken: String? = "unset"
            val lockedLauncher = AppLockAwareActivityLauncher<String>(
                kind = ExpectedExternalActivityKind.SAF_SAVE_AS,
                appLockManager = lockedManager,
                setPendingToken = { lastToken = it },
                invokeLaunch = { invoked = true },
            )
            assertFalse(lockedLauncher.launch("report.pdf"))
            assertFalse("Underlying launcher must not run when locked", invoked)
            assertEquals("unset", lastToken)

            // When unlocked (disabled) and invokeLaunch throws, launcher cleans up cleanly and returns false.
            prefs.edit().putBoolean("app_lock_enabled", false).commit()
            val unlockedManager = AppLockManager(context, elapsedRealtimeClockMs = { fakeNowMs })
            assertFalse(unlockedManager.isLocked)
            var clearedToken: String? = "sentinel"
            val throwingLauncher = AppLockAwareActivityLauncher<String>(
                kind = ExpectedExternalActivityKind.QUICK_CAPTURE_CAMERA,
                appLockManager = unlockedManager,
                setPendingToken = { clearedToken = it },
                invokeLaunch = { throw IllegalStateException("No camera activity") },
            )
            assertFalse(throwingLauncher.launch("uri"))
            assertNull(clearedToken)
        } finally {
            prefs.edit().putBoolean("app_lock_enabled", originalEnabled).commit()
        }
    }

    @Test
    fun finding5_lockedWebViewAndShellAreHiddenFromAccessibilityAndRestoredOnUnlock() {
        val locked = AtomicBoolean(true)
        val controllerRef = AtomicReference<PocketWebViewController?>()

        try {
            composeRule.runOnUiThread {
                val controller = PocketWebViewController(
                    context = context,
                    shellState = WebShellState(),
                    isLockedProvider = { locked.get() },
                    onDidFinishLoad = { _, _ -> },
                    onBridgeMessage = {},
                    onDeepLink = {},
                )
                controllerRef.set(controller)
            }
            val controller = controllerRef.get()!!

            // Initial creation while locked must already hide the WebView from rendering and accessibility.
            composeRule.runOnUiThread {
                assertEquals(View.INVISIBLE, controller.webView.visibility)
                assertEquals(
                    View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS,
                    controller.webView.importantForAccessibility,
                )
                assertFalse(controller.webView.isFocusable)

                // Unlocking restores visibility, accessibility, and focusability.
                locked.set(false)
                controller.setLockedMode(false)
                assertEquals(View.VISIBLE, controller.webView.visibility)
                assertEquals(
                    View.IMPORTANT_FOR_ACCESSIBILITY_AUTO,
                    controller.webView.importantForAccessibility,
                )
                assertTrue(controller.webView.isFocusable)

                // Locking again hides WebView and descendants from TalkBack again.
                locked.set(true)
                controller.setLockedMode(true)
                assertEquals(View.INVISIBLE, controller.webView.visibility)
                assertEquals(
                    View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS,
                    controller.webView.importantForAccessibility,
                )
                assertFalse(controller.webView.isFocusable)
            }
        } finally {
            composeRule.runOnUiThread { controllerRef.get()?.destroy() }
        }

        // Compose shell layer: underlying content wrapped with alpha(0f) + clearAndSetSemantics { hideFromAccessibility() }
        // must not expose secret text to accessibility while LockScreenOverlay remains visible & accessible.
        composeRule.setContent {
            PocketAgentTheme {
                Box(modifier = Modifier.fillMaxSize()) {
                    Column(
                        modifier = Modifier
                            .fillMaxSize()
                            .alpha(0f)
                            .clearAndSetSemantics { hideFromAccessibility() },
                    ) {
                        Text("Secret agent transcript")
                        Text("Allow tool execution")
                    }
                    LockScreenOverlay(
                        appLockState = AppLockUiState(
                            isEnabled = true,
                            isLocked = true,
                            canAuthenticate = true,
                            authDisplayName = "Biometrics or Device PIN",
                        ),
                        onUnlockClick = {},
                    )
                }
            }
        }

        composeRule.onNodeWithTag("lock.screen").assertIsDisplayed()
        composeRule.onNodeWithTag("lock.unlockButton").assertIsDisplayed()
        composeRule.onNodeWithText("Secret agent transcript").assertDoesNotExist()
        composeRule.onNodeWithText("Allow tool execution").assertDoesNotExist()
        composeRule.onNode(
            SemanticsMatcher.keyIsDefined(SemanticsProperties.HideFromAccessibility),
        ).assertExists()
    }

    @Test
    fun round2_backgroundConsumedLeaseImmediatelyLocksBackgroundSurfacesAndAllowsTimelyInAppReturn() {
        var fakeNowMs = 50_000L
        var armedDelayMs: Long? = null
        var timerCancelled = false
        val scheduler = LeaseDeadlineScheduler { delayMs, _ ->
            armedDelayMs = delayMs
            timerCancelled = false
            LeaseTimerHandle { timerCancelled = true }
        }
        val manager = AppLockManager.createForTesting(
            context = context,
            isEnabled = true,
            isLocked = false,
            elapsedRealtimeClockMs = { fakeNowMs },
            leaseDeadlineScheduler = scheduler,
        )

        // Foreground before launch: unlocked everywhere
        assertFalse(manager.isLocked)
        assertFalse(manager.uiState.value.isLocked)
        assertFalse(manager.uiState.value.isBackgroundSurfaceLocked)

        // Launch file chooser -> lease acquired, still in foreground (unlocked)
        val token = manager.beginExpectedExternalActivity(
            kind = ExpectedExternalActivityKind.WEB_FILE_CHOOSER,
            ttlMs = 60_000L,
        )
        assertNotNull(token)
        assertFalse(manager.isLocked)

        // ON_STOP: lease consumed on background -> ALL background surfaces MUST fail closed immediately,
        // deadline timer MUST be armed, while uiState.isLocked remains false for in-app return.
        fakeNowMs += 500L
        manager.onAppBackgrounded()
        assertEquals(59_500L, armedDelayMs)
        assertFalse("In-app UI lock stays false during timely round-trip", manager.uiState.value.isLocked)
        assertTrue("Background surface flag must flip true immediately on ON_STOP", manager.uiState.value.isBackgroundSurfaceLocked)
        assertTrue("FLAG_SECURE must engage while backgrounded under lease", manager.uiState.value.shouldSetFlagSecure)
        assertTrue("Authoritative isLocked must return true immediately while backgrounded", manager.isLocked)

        // Verify notification Allow/Deny, Watch decisions, and headless automation ALL fail closed
        assertEquals(
            AppLockAction.DENY,
            AppLockPolicy.evaluateBackgroundApprovalAction(manager.isEnabled, manager.isLocked),
        )
        assertFalse(AppLockPolicy.allowsWatchCompanionExecution(manager.isEnabled, manager.isLocked))
        assertFalse(AppLockPolicy.allowsHeadlessExecution(manager.isEnabled, manager.isLocked))
        assertTrue(AppLockPolicy.shouldPauseLiveConnection(manager.isEnabled, manager.isLocked))
        assertTrue(AppLockPolicy.shouldRedactWidgetSummary(manager.isEnabled, manager.isLocked))
        assertTrue(AppLockPolicy.shouldSuspendLiveUpdates(manager.isEnabled, manager.isLocked))
        assertTrue(AppLockPolicy.shouldRedactDeskMonitor(manager.isEnabled, manager.isLocked))

        // Cannot re-arm or extend while background-consumed
        assertNull(manager.beginExpectedExternalActivity(ExpectedExternalActivityKind.DOCUMENT_SCANNER))

        // Wrong token cannot consume the lease
        manager.consumeExpectedExternalActivity("wrong-token")
        assertTrue(manager.isLocked)

        // Timely in-app return within window: ON_START -> ActivityResult consumes matching token -> onResume
        fakeNowMs += 10_000L
        manager.onAppForegrounded()
        assertFalse(manager.uiState.value.isLocked)

        manager.consumeExpectedExternalActivity(token)
        assertTrue("Deadline timer must cancel once expected result consumes lease", timerCancelled)
        assertFalse("Authoritative isLocked must return false immediately after matching result consumes lease", manager.isLocked)
        assertFalse(manager.uiState.value.isLocked)
        assertFalse(manager.uiState.value.isBackgroundSurfaceLocked)

        manager.onActivityResumed()
        assertFalse(manager.isLocked)
        assertFalse(manager.uiState.value.isLocked)

        // Single-use: next ON_STOP with no fresh lease locks permanently
        fakeNowMs += 1_000L
        manager.onAppBackgrounded()
        assertTrue(manager.isLocked)
        assertTrue(manager.uiState.value.isLocked)
    }

    @Test
    fun round2_backgroundConsumedLeaseExpiresViaRealTimerAndViaDeepSleepReadAndClearsOnBoundaries() {
        // 1. Real background timer fires automatically at TTL expiry even without returning to foreground
        val timedManager = AppLockManager.createForTesting(
            context = context,
            isEnabled = true,
            isLocked = false,
        )
        val timedToken = timedManager.beginExpectedExternalActivity(
            kind = ExpectedExternalActivityKind.QUICK_CAPTURE_CAMERA,
            ttlMs = AppLockPolicy.MIN_EXPECTED_ACTIVITY_TTL_MS, // 1_000ms
        )
        assertNotNull(timedToken)
        timedManager.onAppBackgrounded()
        assertFalse(timedManager.uiState.value.isLocked)
        assertTrue(timedManager.isLocked)

        // Stay backgrounded (no onAppForegrounded / onActivityResumed) — timer must lock uiState permanently
        val deadline = SystemClock.elapsedRealtime() + 4_000L
        while (!timedManager.uiState.value.isLocked && SystemClock.elapsedRealtime() < deadline) {
            Thread.sleep(50L)
        }
        assertTrue("Expected real deadline timer to lock app while still backgrounded", timedManager.uiState.value.isLocked)
        assertTrue(timedManager.isLocked)

        // Late consumption of the old token can never unlock
        timedManager.consumeExpectedExternalActivity(timedToken)
        assertTrue(timedManager.uiState.value.isLocked)
        assertTrue(timedManager.isLocked)

        // 2. Deep-sleep / Doze resilience: even if timer never fired, first isLocked read after TTL locks permanently
        var fakeNowMs = 100_000L
        val noopScheduler = LeaseDeadlineScheduler { _, _ -> LeaseTimerHandle {} }
        val dozeManager = AppLockManager.createForTesting(
            context = context,
            isEnabled = true,
            isLocked = false,
            elapsedRealtimeClockMs = { fakeNowMs },
            leaseDeadlineScheduler = noopScheduler,
        )
        val dozeToken = dozeManager.beginExpectedExternalActivity(
            kind = ExpectedExternalActivityKind.SAF_SAVE_AS,
            ttlMs = 30_000L,
        )
        assertNotNull(dozeToken)
        dozeManager.onAppBackgrounded()
        assertFalse(dozeManager.uiState.value.isLocked)

        // Advance monotonic clock by 3 days while staying backgrounded
        fakeNowMs += 3L * 86_400_000L
        assertTrue("isLocked read after expiry must return true", dozeManager.isLocked)
        assertTrue("isLocked read after expiry must permanently engage uiState.isLocked", dozeManager.uiState.value.isLocked)

        // 3. Security boundary invalidations: logout / server switch / delete / unexpected external intent
        val fgBoundaryManager = AppLockManager.createForTesting(
            context = context,
            isEnabled = true,
            isLocked = false,
            elapsedRealtimeClockMs = { fakeNowMs },
            leaseDeadlineScheduler = noopScheduler,
        )
        assertNotNull(fgBoundaryManager.beginExpectedExternalActivity(ExpectedExternalActivityKind.WEB_FILE_CHOOSER))
        fgBoundaryManager.clearExpectedExternalActivityLease()
        assertFalse(fgBoundaryManager.uiState.value.isLocked)
        fgBoundaryManager.onAppBackgrounded()
        assertTrue("Cleared foreground lease must not suppress subsequent ON_STOP", fgBoundaryManager.uiState.value.isLocked)

        val bgBoundaryManager = AppLockManager.createForTesting(
            context = context,
            isEnabled = true,
            isLocked = false,
            elapsedRealtimeClockMs = { fakeNowMs },
            leaseDeadlineScheduler = noopScheduler,
        )
        assertNotNull(bgBoundaryManager.beginExpectedExternalActivity(ExpectedExternalActivityKind.DOCUMENT_SCANNER))
        bgBoundaryManager.onAppBackgrounded()
        assertFalse(bgBoundaryManager.uiState.value.isLocked)
        bgBoundaryManager.clearExpectedExternalActivityLease()
        assertTrue("Clearing a background-consumed lease must fail closed and lock immediately", bgBoundaryManager.uiState.value.isLocked)

        val externalIntentManager = AppLockManager.createForTesting(
            context = context,
            isEnabled = true,
            isLocked = false,
            elapsedRealtimeClockMs = { fakeNowMs },
            leaseDeadlineScheduler = noopScheduler,
        )
        assertNotNull(externalIntentManager.beginExpectedExternalActivity(ExpectedExternalActivityKind.SAF_SAVE_AS))
        externalIntentManager.onAppBackgrounded()
        externalIntentManager.onUnexpectedExternalIntent()
        assertTrue("Unexpected external intent during background lease must lock immediately", externalIntentManager.uiState.value.isLocked)
    }

    private fun dispatchTap(view: View, x: Float, y: Float) {
        val now = SystemClock.uptimeMillis()
        val down = MotionEvent.obtain(now, now, MotionEvent.ACTION_DOWN, x, y, 0)
        val up = MotionEvent.obtain(now, now + 40L, MotionEvent.ACTION_UP, x, y, 0)
        view.dispatchTouchEvent(down)
        view.dispatchTouchEvent(up)
        down.recycle()
        up.recycle()
    }

    private fun evalJsSync(controller: PocketWebViewController, expression: String): String {
        val latch = CountDownLatch(1)
        val out = AtomicReference("")
        composeRule.runOnUiThread {
            controller.webView.evaluateJavascript(expression) { raw ->
                out.set(raw?.trim('"') ?: "")
                latch.countDown()
            }
        }
        assertTrue("JS eval timed out: $expression", latch.await(5, TimeUnit.SECONDS))
        return out.get()
    }

    private fun fakeFileChooserParams(): WebChromeClient.FileChooserParams =
        object : WebChromeClient.FileChooserParams() {
            override fun getMode(): Int = MODE_OPEN
            override fun getAcceptTypes(): Array<String> = arrayOf("image/*")
            override fun isCaptureEnabled(): Boolean = false
            override fun getTitle(): CharSequence = "Choose file"
            override fun getFilenameHint(): String? = null
            override fun createIntent(): Intent = Intent(Intent.ACTION_GET_CONTENT)
        }

    private data class HttpReply(
        val statusCode: Int,
        val contentType: String,
        val body: ByteArray,
    )

    private class LocalHttpServer(
        private val handler: (String) -> HttpReply,
    ) {
        private var socket: ServerSocket? = null
        @Volatile
        private var running = false

        val port: Int
            get() = socket?.localPort ?: error("Server not started")

        fun start() {
            val ss = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
            socket = ss
            running = true
            thread(isDaemon = true, name = "phase0-review-http") {
                while (running) {
                    val client = try {
                        ss.accept()
                    } catch (_: Exception) {
                        break
                    }
                    thread(isDaemon = true) {
                        client.use { s ->
                            try {
                                val reader = BufferedReader(InputStreamReader(s.getInputStream()))
                                val requestLine = reader.readLine() ?: return@use
                                val path = requestLine.split(" ").getOrNull(1) ?: "/"
                                while (true) {
                                    val line = reader.readLine() ?: break
                                    if (line.isEmpty()) break
                                }
                                val reply = handler(path)
                                val headers = buildString {
                                    append("HTTP/1.1 ${reply.statusCode} OK\r\n")
                                    append("Content-Type: ${reply.contentType}\r\n")
                                    append("Content-Length: ${reply.body.size}\r\n")
                                    append("Connection: close\r\n\r\n")
                                }
                                val out = s.getOutputStream()
                                out.write(headers.toByteArray())
                                out.write(reply.body)
                                out.flush()
                            } catch (_: Exception) {
                            }
                        }
                    }
                }
            }
        }

        fun stop() {
            running = false
            try {
                socket?.close()
            } catch (_: Exception) {
            }
        }
    }
}
