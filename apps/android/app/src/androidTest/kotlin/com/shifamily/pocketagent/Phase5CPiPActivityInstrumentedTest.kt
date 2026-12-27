package com.shifamily.pocketagent

import android.content.Intent
import android.net.Uri
import android.provider.Settings
import android.view.WindowManager
import androidx.test.core.app.ActivityScenario
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.shifamily.pocketagent.core.ExpectedExternalActivityKind
import com.shifamily.pocketagent.core.PiPStatusRenderMode
import com.shifamily.pocketagent.core.PiPStatusSyncPayload
import com.shifamily.pocketagent.core.ServerKind
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.io.BufferedReader
import java.io.InputStreamReader
import java.net.InetAddress
import java.net.ServerSocket
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import kotlin.concurrent.thread

/**
 * End-to-end `MainActivity` instrumented test (isolated from `createComposeRule`'s host Activity)
 * verifying WebView `BridgeScript.js` -> `syncPiPStatus` -> real Android Picture-in-Picture entry
 * and immediate redaction/exit on App Lock and idle (`PA-385`).
 */
@RunWith(AndroidJUnit4::class)
class Phase5CPiPActivityInstrumentedTest {

    @Test
    fun mainActivityEntersRealPiPDisplaysLiveCountsAndExitsOnIdleAndAppLock() {
        val app = ApplicationProvider.getApplicationContext<PocketAgentApplication>()
        val originalProfiles = app.serverStore.profiles
        val originalActiveId = app.serverStore.activeProfileId

        val html = """
            <!doctype html>
            <html><body>
            <h1>PA-385 Harness</h1>
            <script>
              function pushStatus() {
                if (window.__pocketAgentNative) {
                  window.__pocketAgentNative.setAuthenticated(true);
                  window.__pocketAgentNative.syncPiPStatus({
                    activeKind: 'agent',
                    agentKind: 'coding',
                    phase: 'waiting_approval',
                    pendingApprovals: 1,
                    runningAgents: 2,
                    startedAtEpochSec: Math.floor(Date.now() / 1000) - 25
                  });
                }
              }
              pushStatus();
              window.addEventListener('load', pushStatus);
              setTimeout(pushStatus, 400);
            </script>
            </body></html>
        """.trimIndent()

        val server = SinglePageHttpServer(html)
        val testProfileId = "pa385-pip-test"

        try {
            app.serverStore.delete(testProfileId)
            app.serverStore.add(
                name = "PA-385 Harness",
                urlString = server.baseUrl,
                id = testProfileId,
                kind = ServerKind.STANDALONE,
                select = true,
            )
            app.pipStatusCoordinator.setAppLockState(isEnabled = false, isLocked = false)

            ActivityScenario.launch(MainActivity::class.java).use { scenario ->
                // 1. Wait for bridge syncPiPStatus from the real WebView
                val deadline = System.currentTimeMillis() + 12_000L
                while (System.currentTimeMillis() < deadline && !app.pipStatusCoordinator.state.value.canEnterPiP) {
                    Thread.sleep(150L)
                }
                val stateAfterLoad = app.pipStatusCoordinator.state.value
                assertTrue(
                    "Expected WebView BridgeScript syncPiPStatus to activate PiP monitor; " +
                        "hits=${server.requestCount.get()}, appLock=${app.appLockManager.uiState.value}, pipState=$stateAfterLoad",
                    stateAfterLoad.canEnterPiP,
                )
                assertEquals(2, stateAfterLoad.status.runningAgents)
                assertEquals(1, stateAfterLoad.status.pendingApprovals)

                // 2. Trigger real Android Picture-in-Picture mode
                val enteredPiP = AtomicBoolean(false)
                scenario.onActivity {
                    app.pipStatusCoordinator.requestExplicitPiP(true)
                }
                val pipDeadline = System.currentTimeMillis() + 8_000L
                while (System.currentTimeMillis() < pipDeadline) {
                    scenario.onActivity { activity ->
                        if (activity.isInPictureInPictureMode &&
                            app.pipStatusCoordinator.state.value.isActivelyPresentingCounts
                        ) {
                            enteredPiP.set(true)
                        }
                    }
                    if (enteredPiP.get()) break
                    Thread.sleep(150L)
                }
                assertTrue(
                    "Expected MainActivity to enter real Android PiP mode and present live counts; pipState=${app.pipStatusCoordinator.state.value}",
                    enteredPiP.get(),
                )
                assertTrue(app.pipStatusCoordinator.state.value.isActivelyPresentingCounts)

                // 3. Engaging App Lock while in PiP immediately redacts, clears RemoteActions, and signals exit
                app.pipStatusCoordinator.setAppLockState(isEnabled = true, isLocked = true)
                val lockedSnap = app.pipStatusCoordinator.state.value.displaySnapshot(System.currentTimeMillis() / 1_000L)
                assertEquals(PiPStatusRenderMode.REDACTED_LOCKED, lockedSnap.renderMode)
                assertEquals(0, lockedSnap.runningAgents)
                assertEquals(0, lockedSnap.pendingApprovals)
                assertTrue(app.pipStatusCoordinator.state.value.remoteActions().isEmpty())

                // Verify FLAG_SECURE is set AND MainActivity exits PiP immediately when App Lock engages
                val flagSecureObserved = AtomicBoolean(false)
                val exitedPiPObserved = AtomicBoolean(false)
                val lockDeadline = System.currentTimeMillis() + 6_000L
                while (System.currentTimeMillis() < lockDeadline) {
                    scenario.onActivity { activity ->
                        if ((activity.window.attributes.flags and WindowManager.LayoutParams.FLAG_SECURE) != 0) {
                            flagSecureObserved.set(true)
                        }
                        if (!activity.isInPictureInPictureMode) {
                            exitedPiPObserved.set(true)
                        }
                    }
                    if (flagSecureObserved.get() && exitedPiPObserved.get()) break
                    Thread.sleep(150L)
                }
                assertTrue("Expected FLAG_SECURE when App Lock redacts PiP", flagSecureObserved.get())
                assertTrue("Expected MainActivity to exit PiP immediately on App Lock", exitedPiPObserved.get())

                // 4. Transition to idle also enforces REDACTED_IDLE + empty RemoteActions
                app.pipStatusCoordinator.setAppLockState(isEnabled = false, isLocked = false)
                app.pipStatusCoordinator.applyStatus(PiPStatusSyncPayload.IDLE)
                assertEquals(PiPStatusRenderMode.REDACTED_IDLE, app.pipStatusCoordinator.state.value.renderMode)
                assertTrue(app.pipStatusCoordinator.state.value.remoteActions().isEmpty())
            }
        } finally {
            app.pipStatusCoordinator.setAppLockState(
                isEnabled = app.appLockManager.isEnabled,
                isLocked = app.appLockManager.isLocked,
            )
            app.pipStatusCoordinator.resetOnServerSwitchOrDelete()
            app.serverStore.delete(testProfileId)
            if (originalActiveId != null && originalProfiles.any { it.id == originalActiveId }) {
                app.serverStore.select(originalActiveId)
            }
            server.close()
        }
    }

    @Test
    fun mainActivityKeepsWebViewAliveInPiPAndExitsImmediatelyOnIdle() {
        val app = ApplicationProvider.getApplicationContext<PocketAgentApplication>()
        val originalProfiles = app.serverStore.profiles
        val originalActiveId = app.serverStore.activeProfileId

        val idleFlag = AtomicBoolean(false)
        val html = """
            <!doctype html>
            <html><body>
            <h1>PA-385 Idle In PiP Harness</h1>
            <script>
              let lastIdle = null;
              async function poll() {
                const n = window.__pocketAgentNative;
                if (!n) return;
                try {
                  const res = await fetch('/state');
                  const data = await res.json();
                  if (data.idle !== lastIdle) {
                    lastIdle = data.idle;
                    n.setAuthenticated(true);
                    if (!data.idle) {
                      n.syncPiPStatus({
                        activeKind: 'agent',
                        agentKind: 'coding',
                        phase: 'running',
                        pendingApprovals: 0,
                        runningAgents: 1,
                        startedAtEpochSec: Math.floor(Date.now() / 1000) - 10
                      });
                    } else {
                      n.syncPiPStatus({
                        activeKind: 'idle',
                        phase: 'idle',
                        pendingApprovals: 0,
                        runningAgents: 0
                      });
                    }
                  }
                } catch (_) {}
              }
              poll();
              setInterval(poll, 250);
            </script>
            </body></html>
        """.trimIndent()

        val server = SinglePageHttpServer(html, idleProvider = { idleFlag.get() })
        val testProfileId = "pa385-pip-idle-test"

        try {
            app.serverStore.delete(testProfileId)
            app.serverStore.add(
                name = "PA-385 Idle Harness",
                urlString = server.baseUrl,
                id = testProfileId,
                kind = ServerKind.STANDALONE,
                select = true,
            )
            app.pipStatusCoordinator.setAppLockState(isEnabled = false, isLocked = false)

            ActivityScenario.launch(MainActivity::class.java).use { scenario ->
                val activeDeadline = System.currentTimeMillis() + 12_000L
                while (System.currentTimeMillis() < activeDeadline && !app.pipStatusCoordinator.state.value.canEnterPiP) {
                    Thread.sleep(150L)
                }
                assertTrue("Expected active PiP status from WebView", app.pipStatusCoordinator.state.value.canEnterPiP)

                scenario.onActivity { app.pipStatusCoordinator.requestExplicitPiP(true) }
                val entered = AtomicBoolean(false)
                val pipDeadline = System.currentTimeMillis() + 8_000L
                while (System.currentTimeMillis() < pipDeadline) {
                    scenario.onActivity { activity ->
                        if (activity.isInPictureInPictureMode &&
                            app.pipStatusCoordinator.state.value.isActivelyPresentingCounts
                        ) {
                            entered.set(true)
                        }
                    }
                    if (entered.get()) break
                    Thread.sleep(150L)
                }
                assertTrue("Expected MainActivity to enter real Android PiP", entered.get())

                // Flip server to idle WHILE IN PiP: WebView must stay alive, emit syncPiPStatus(IDLE),
                // and MainActivity must exit PiP automatically.
                idleFlag.set(true)
                val exited = AtomicBoolean(false)
                val idleDeadline = System.currentTimeMillis() + 8_000L
                while (System.currentTimeMillis() < idleDeadline) {
                    scenario.onActivity { activity ->
                        if (!activity.isInPictureInPictureMode &&
                            app.pipStatusCoordinator.state.value.renderMode == PiPStatusRenderMode.REDACTED_IDLE
                        ) {
                            exited.set(true)
                        }
                    }
                    if (exited.get()) break
                    Thread.sleep(150L)
                }
                assertTrue(
                    "Expected WebView in PiP to deliver idle transition and exit PiP; state=${app.pipStatusCoordinator.state.value}",
                    exited.get(),
                )
            }
        } finally {
            app.pipStatusCoordinator.setAppLockState(
                isEnabled = app.appLockManager.isEnabled,
                isLocked = app.appLockManager.isLocked,
            )
            app.pipStatusCoordinator.resetOnServerSwitchOrDelete()
            app.serverStore.delete(testProfileId)
            if (originalActiveId != null && originalProfiles.any { it.id == originalActiveId }) {
                app.serverStore.select(originalActiveId)
            }
            server.close()
        }
    }

    @Test
    fun appInitiatedExternalActivityDoesNotEnterPiPWhileGenuineHomePressDoes() {
        val app = ApplicationProvider.getApplicationContext<PocketAgentApplication>()
        val originalProfiles = app.serverStore.profiles
        val originalActiveId = app.serverStore.activeProfileId

        val html = """
            <!doctype html>
            <html><body>
            <h1>PA-385 External Activity vs Home PiP Harness</h1>
            <script>
              function pushStatus() {
                if (window.__pocketAgentNative) {
                  window.__pocketAgentNative.setAuthenticated(true);
                  window.__pocketAgentNative.syncPiPStatus({
                    activeKind: 'agent',
                    agentKind: 'coding',
                    phase: 'running',
                    pendingApprovals: 1,
                    runningAgents: 2,
                    startedAtEpochSec: Math.floor(Date.now() / 1000) - 15
                  });
                }
              }
              pushStatus();
              window.addEventListener('load', pushStatus);
              setTimeout(pushStatus, 350);
            </script>
            </body></html>
        """.trimIndent()

        val server = SinglePageHttpServer(html)
        val testProfileId = "pa385-pip-external-vs-home"
        var leaseToken: String? = null

        try {
            app.serverStore.delete(testProfileId)
            app.serverStore.add(
                name = "PA-385 External Harness",
                urlString = server.baseUrl,
                id = testProfileId,
                kind = ServerKind.STANDALONE,
                select = true,
            )
            app.pipStatusCoordinator.setAppLockState(isEnabled = false, isLocked = false)

            ActivityScenario.launch(MainActivity::class.java).use { scenario ->
                val activeDeadline = System.currentTimeMillis() + 12_000L
                while (System.currentTimeMillis() < activeDeadline && !app.pipStatusCoordinator.state.value.canAutoEnterOnUserLeave) {
                    Thread.sleep(150L)
                }
                assertTrue(
                    "Expected active run with App Lock off to enable auto-PiP; state=${app.pipStatusCoordinator.state.value}",
                    app.pipStatusCoordinator.state.value.canAutoEnterOnUserLeave,
                )

                // 1. App-initiated external activity (e.g., SAF / Document Scanner / Settings / Custom Tabs):
                //    acquiring ExpectedExternalActivity lease MUST disable autoEnterEnabled synchronously
                //    and launching an external Activity MUST NOT drop MainActivity into PiP.
                scenario.onActivity { activity ->
                    leaseToken = app.appLockManager.beginExpectedExternalActivity(
                        ExpectedExternalActivityKind.SAF_SAVE_AS,
                    )
                    assertNotNull("Unlocked AppLockManager must issue a suppression token", leaseToken)
                    assertFalse(
                        "Expected auto-PiP to be suppressed synchronously while external-activity lease is active",
                        app.pipStatusCoordinator.state.value.canAutoEnterOnUserLeave,
                    )
                    val settingsIntent = Intent(
                        Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                        Uri.fromParts("package", activity.packageName, null),
                    )
                    activity.startActivity(settingsIntent)
                }

                // Wait while external Settings activity is in foreground; MainActivity must NEVER enter PiP.
                val externalWatchEnd = System.currentTimeMillis() + 2_200L
                while (System.currentTimeMillis() < externalWatchEnd) {
                    assertFalse(
                        "App-initiated external activity must NOT drop MainActivity into PiP; state=${app.pipStatusCoordinator.state.value}",
                        app.pipStatusCoordinator.state.value.isInPictureInPictureMode,
                    )
                    Thread.sleep(150L)
                }

                // 2. Return from external activity and consume the lease -> auto-PiP must re-enable.
                app.appLockManager.consumeExpectedExternalActivity(leaseToken)
                leaseToken = null
                runShellCommand("input keyevent KEYCODE_BACK")

                val resumeDeadline = System.currentTimeMillis() + 8_000L
                var resumedAndReady = false
                while (System.currentTimeMillis() < resumeDeadline) {
                    if (app.pipStatusCoordinator.state.value.canAutoEnterOnUserLeave &&
                        !app.pipStatusCoordinator.state.value.isInPictureInPictureMode
                    ) {
                        var isResumed = false
                        scenario.onActivity { activity ->
                            isResumed = activity.lifecycle.currentState.isAtLeast(
                                androidx.lifecycle.Lifecycle.State.RESUMED,
                            ) && !activity.isInPictureInPictureMode
                        }
                        if (isResumed) {
                            resumedAndReady = true
                            break
                        }
                    }
                    Thread.sleep(150L)
                }
                assertTrue(
                    "Expected MainActivity to resume cleanly with auto-PiP re-enabled; state=${app.pipStatusCoordinator.state.value}",
                    resumedAndReady,
                )

                // 3. Genuine user Home press with an active run and NO external-activity lease MUST
                //    enter real Android PiP via API 31+ PictureInPictureParams.setAutoEnterEnabled(true).
                runShellCommand("input keyevent KEYCODE_HOME")
                val pipDeadline = System.currentTimeMillis() + 8_000L
                var enteredPiP = false
                while (System.currentTimeMillis() < pipDeadline) {
                    if (app.pipStatusCoordinator.state.value.isActivelyPresentingCounts) {
                        enteredPiP = true
                        break
                    }
                    Thread.sleep(150L)
                }
                assertTrue(
                    "Expected genuine Home press with active run to enter Android PiP via setAutoEnterEnabled(true); state=${app.pipStatusCoordinator.state.value}",
                    enteredPiP,
                )

                // Cleanly exit PiP on idle before tearing down.
                app.pipStatusCoordinator.applyStatus(PiPStatusSyncPayload.IDLE)
                val exitDeadline = System.currentTimeMillis() + 6_000L
                while (System.currentTimeMillis() < exitDeadline &&
                    app.pipStatusCoordinator.state.value.isInPictureInPictureMode
                ) {
                    Thread.sleep(150L)
                }
                assertFalse(
                    "Expected PiP to exit cleanly on idle teardown",
                    app.pipStatusCoordinator.state.value.isInPictureInPictureMode,
                )
            }
        } finally {
            app.appLockManager.consumeExpectedExternalActivity(leaseToken)
            app.pipStatusCoordinator.setAppLockState(
                isEnabled = app.appLockManager.isEnabled,
                isLocked = app.appLockManager.isLocked,
            )
            app.pipStatusCoordinator.resetOnServerSwitchOrDelete()
            app.serverStore.delete(testProfileId)
            if (originalActiveId != null && originalProfiles.any { it.id == originalActiveId }) {
                app.serverStore.select(originalActiveId)
            }
            server.close()
        }
    }

    private fun runShellCommand(command: String) {
        val pfd = InstrumentationRegistry.getInstrumentation().uiAutomation.executeShellCommand(command)
        pfd.use { descriptor ->
            BufferedReader(InputStreamReader(android.os.ParcelFileDescriptor.AutoCloseInputStream(descriptor))).use { reader ->
                while (reader.readLine() != null) {
                    // Drain command output cleanly.
                }
            }
        }
    }

    private class SinglePageHttpServer(
        private val html: String,
        private val idleProvider: () -> Boolean = { false },
    ) : AutoCloseable {
        private val socket = ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"))
        private val running = AtomicBoolean(true)
        val requestCount = AtomicInteger(0)
        val baseUrl: String = "http://127.0.0.1:${socket.localPort}"

        private val worker = thread(isDaemon = true, name = "pa-5c-pip-test-http") {
            while (running.get()) {
                val client = try {
                    socket.accept()
                } catch (_: Exception) {
                    break
                }
                thread(isDaemon = true) {
                    client.use { conn ->
                        try {
                            val reader = BufferedReader(InputStreamReader(conn.getInputStream(), Charsets.UTF_8))
                            val reqLine = reader.readLine() ?: return@use
                            requestCount.incrementAndGet()
                            while (true) {
                                val line = reader.readLine() ?: break
                                if (line.isEmpty()) break
                            }
                            val isState = reqLine.contains(" /state ")
                            val isSummary = reqLine.contains("/api/agents/summary")
                            val contentType = if (isSummary || isState) "application/json" else "text/html; charset=utf-8"
                            val body = when {
                                isState -> """{"idle":${idleProvider()}}"""
                                isSummary -> """{"needYou":1,"running":2,"unread":0,"idle":0,"queued":0,"byKind":{"coding":{"needYou":1,"running":2,"unread":0,"idle":0},"pocket":{"needYou":0,"running":0,"unread":0}}}"""
                                else -> html
                            }
                            val bodyBytes = body.toByteArray(Charsets.UTF_8)
                            val resp = buildString {
                                append("HTTP/1.1 200 OK\r\n")
                                append("Content-Type: $contentType\r\n")
                                append("Content-Length: ${bodyBytes.size}\r\n")
                                append("Connection: close\r\n\r\n")
                            }
                            val out = conn.getOutputStream()
                            out.write(resp.toByteArray(Charsets.UTF_8))
                            out.write(bodyBytes)
                            out.flush()
                        } catch (_: Exception) {
                        }
                    }
                }
            }
        }

        override fun close() {
            running.set(false)
            try {
                socket.close()
            } catch (_: Exception) {
            }
            worker.join(1_000L)
        }
    }
}
