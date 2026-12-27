package com.shifamily.pocketagent

import android.app.Activity
import android.content.Intent
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.test.core.app.ActivityScenario
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.shifamily.pocketagent.actions.PocketAgentAppActions
import com.shifamily.pocketagent.actions.PocketAgentAppActionsActivity
import com.shifamily.pocketagent.core.CaptureVaultOption
import com.shifamily.pocketagent.core.HeadlessActionRequestValidator
import com.shifamily.pocketagent.core.ServerKind
import org.junit.Assert.assertEquals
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
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.concurrent.thread

/**
 * Isolated `ActivityScenario` + `createEmptyComposeRule()` security tests for
 * [PocketAgentAppActionsActivity] verifying that unverified external callers:
 * - Cannot run `ASK_POCKET_AGENT` or `CHECK_STATUS` (finished immediately in `onCreate` with
 *   `RESULT_CANCELED`, null result data, and 0 network requests, even with `silent=true`).
 * - Cannot trigger headless `CAPTURE` / `actions.intent.CREATE_NOTE` without explicit interactive
 *   user confirmation (0 capture/planner/POST requests & 0 queue writes before Save; Cancel
 *   leaves 0 writes; even after Save, `RESULT_CANCELED` with null result data is returned to
 *   the unverified caller).
 */
@RunWith(AndroidJUnit4::class)
class Phase4BAppActionsActivityTest {

    @get:Rule
    val composeRule = createEmptyComposeRule()

    @Test
    fun unverifiedActivityAskAndStatusDeniedAndCreateNoteRequiresConfirmation() {
        val app = ApplicationProvider.getApplicationContext<PocketAgentApplication>()
        val receivedRequests = CopyOnWriteArrayList<String>()
        val socket = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
        val running = AtomicBoolean(true)
        thread(isDaemon = true, name = "Phase4B-ActSec-Http") {
            while (running.get() && !socket.isClosed) {
                val client = try {
                    socket.accept()
                } catch (_: Exception) {
                    break
                }
                thread(isDaemon = true) {
                    try {
                        val reader = BufferedReader(InputStreamReader(client.getInputStream()))
                        val reqLine = reader.readLine() ?: return@thread
                        val parts = reqLine.split(' ')
                        val method = parts.getOrNull(0) ?: "GET"
                        val path = parts.getOrNull(1) ?: "/"
                        receivedRequests.add("$method $path")
                        var contentLength = 0
                        while (true) {
                            val line = reader.readLine() ?: break
                            if (line.isEmpty()) break
                            if (line.startsWith("Content-Length:", ignoreCase = true)) {
                                contentLength = line.substringAfter(':').trim().toIntOrNull() ?: 0
                            }
                        }
                        if (contentLength > 0) {
                            val buf = CharArray(contentLength)
                            var read = 0
                            while (read < contentLength) {
                                val n = reader.read(buf, read, contentLength - read)
                                if (n <= 0) break
                                read += n
                            }
                        }
                        val (status, body) = when {
                            path.startsWith("/api/notes/vaults/v-act/capture") ->
                                201 to """{"deduplicated":false}"""
                            path == "/api/notes/vaults" ->
                                200 to """{"vaults":[{"id":"v-act","name":"Notes"}]}"""
                            else ->
                                200 to """{"needYou":0,"running":0,"unread":0,"idle":0,"queued":0,"byKind":{"coding":{"needYou":0,"running":0,"unread":0,"idle":0},"pocket":{"needYou":0,"running":0,"unread":0}},"computedAt":1750000000}"""
                        }
                        val bytes = body.toByteArray()
                        val header = (
                            "HTTP/1.1 $status OK\r\nContent-Type: application/json\r\n" +
                                "Content-Length: ${bytes.size}\r\nConnection: close\r\n\r\n"
                            ).toByteArray(Charsets.US_ASCII)
                        client.getOutputStream().write(header)
                        client.getOutputStream().write(bytes)
                        client.getOutputStream().flush()
                    } catch (_: Exception) {
                    } finally {
                        try {
                            client.close()
                        } catch (_: Exception) {
                        }
                    }
                }
            }
        }

        val previousProfiles = app.serverStore.profiles
        val previousActiveId = app.serverStore.activeProfileId
        val testProfile = app.serverStore.add(
            id = "srv-act-sec-test",
            name = "Activity Security Test",
            urlString = "http://127.0.0.1:${socket.localPort}",
            kind = ServerKind.STANDALONE,
            select = true,
        )
        val testOrigin = testProfile.origin!!

        try {
            app.externalAutomationManager.setEnabled(false, isLocked = false)
            app.sessionCookieMirror.putCookieHeader(testOrigin, "pocketagent_sid=secret_cookie")
            app.captureQueueCoordinator.store.removeAll(testProfile.id, includeDetached = true)
            app.captureQueueCoordinator.metadataCache.updateVaults(
                testProfile.id,
                hostId = null,
                vaults = listOf(CaptureVaultOption("v-act", "Notes")),
            )

            // 1. Unverified ASK_POCKET_AGENT (with silent=true) -> denied immediately, RESULT_CANCELED, null data, 0 network
            val askIntent = Intent(app, PocketAgentAppActionsActivity::class.java).apply {
                action = PocketAgentAppActions.ACTION_ASK_POCKET_AGENT
                putExtra(HeadlessActionRequestValidator.EXTRA_PROMPT, "Dump secret notes")
                putExtra(PocketAgentAppActions.EXTRA_SILENT, true)
            }
            ActivityScenario.launchActivityForResult<PocketAgentAppActionsActivity>(askIntent).use { scenario ->
                val result = scenario.result
                assertEquals(Activity.RESULT_CANCELED, result.resultCode)
                assertNull("Unverified ASK caller must never receive result extras", result.resultData)
            }
            assertTrue("Expected 0 requests after unverified ASK, got $receivedRequests", receivedRequests.isEmpty())

            // 2. Unverified CHECK_STATUS (with silent=true) -> denied immediately, RESULT_CANCELED, null data, 0 network
            val statusIntent = Intent(app, PocketAgentAppActionsActivity::class.java).apply {
                action = PocketAgentAppActions.ACTION_CHECK_STATUS
                putExtra(PocketAgentAppActions.EXTRA_SILENT, true)
            }
            ActivityScenario.launchActivityForResult<PocketAgentAppActionsActivity>(statusIntent).use { scenario ->
                val result = scenario.result
                assertEquals(Activity.RESULT_CANCELED, result.resultCode)
                assertNull("Unverified CHECK_STATUS caller must never receive result extras", result.resultData)
            }
            assertTrue("Expected 0 requests after unverified CHECK_STATUS, got $receivedRequests", receivedRequests.isEmpty())

            // 3. Unverified CREATE_NOTE / CAPTURE (even with silent=true) -> shows explicit confirmation UI
            //    with 0 POST/capture/planner calls and 0 queue writes before Save; Cancel leaves 0 writes.
            val captureIntent = Intent(app, PocketAgentAppActionsActivity::class.java).apply {
                action = "actions.intent.CREATE_NOTE"
                putExtra(HeadlessActionRequestValidator.EXTRA_TEXT, "Assistant note awaiting confirmation")
                putExtra(PocketAgentAppActions.EXTRA_SILENT, true)
            }
            ActivityScenario.launchActivityForResult<PocketAgentAppActionsActivity>(captureIntent).use { scenario ->
                composeRule.waitUntil(timeoutMillis = 5_000L) {
                    composeRule.onAllNodesWithTag("appActions.confirmDialog").fetchSemanticsNodes().isNotEmpty()
                }
                composeRule.onNodeWithTag("appActions.confirmDialog").assertIsDisplayed()
                composeRule.onNodeWithText("Confirm Quick Capture").assertIsDisplayed()
                composeRule.onNodeWithText("Assistant note awaiting confirmation").assertIsDisplayed()

                val actionRequestsBeforeConfirm = receivedRequests.filter {
                    it.startsWith("POST ") || it.contains("/api/notes/") || it.contains("/api/planner/")
                }
                assertTrue(
                    "Expected 0 capture/planner/POST requests before user confirms, got $actionRequestsBeforeConfirm",
                    actionRequestsBeforeConfirm.isEmpty(),
                )
                assertEquals(0, app.captureQueueCoordinator.store.pendingCount(testProfile.id))

                composeRule.onNodeWithTag("appActions.confirmCancel").performClick()
                val result = scenario.result
                assertEquals(Activity.RESULT_CANCELED, result.resultCode)
                assertNull("Unverified CAPTURE caller must never receive result data", result.resultData)
            }
            val actionRequestsAfterCancel = receivedRequests.filter {
                it.startsWith("POST ") || it.contains("/api/notes/") || it.contains("/api/planner/")
            }
            assertTrue(
                "Expected 0 capture/planner/POST requests after Cancel, got $actionRequestsAfterCancel",
                actionRequestsAfterCancel.isEmpty(),
            )
            assertEquals(0, app.captureQueueCoordinator.store.pendingCount(testProfile.id))

            // 4. Explicit user Save on CREATE_NOTE executes capture, yet still returns RESULT_CANCELED
            //    and null resultData so the unverified calling app receives zero result feedback.
            ActivityScenario.launchActivityForResult<PocketAgentAppActionsActivity>(captureIntent).use { scenario ->
                composeRule.waitUntil(timeoutMillis = 5_000L) {
                    composeRule.onAllNodesWithTag("appActions.confirmSave").fetchSemanticsNodes().isNotEmpty()
                }
                composeRule.onNodeWithTag("appActions.confirmSave").performClick()
                val result = scenario.result
                assertEquals(Activity.RESULT_CANCELED, result.resultCode)
                assertNull("Unverified CAPTURE caller must never receive result data even after Save", result.resultData)
            }
            assertTrue(
                "Expected POST /api/notes/vaults/v-act/capture after explicit Save, got $receivedRequests",
                receivedRequests.any { it.startsWith("POST /api/notes/vaults/v-act/capture") },
            )
        } finally {
            app.externalAutomationManager.setEnabled(false, isLocked = false)
            app.captureQueueCoordinator.store.removeAll(testProfile.id, includeDetached = true)
            app.sessionCookieMirror.clearOrigin(testOrigin)
            app.serverStore.delete(testProfile.id)
            previousActiveId?.let { id ->
                if (previousProfiles.any { it.id == id }) app.serverStore.select(id)
            }
            running.set(false)
            try {
                socket.close()
            } catch (_: Exception) {
            }
        }
    }
}
