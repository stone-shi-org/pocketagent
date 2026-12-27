package com.shifamily.pocketagent.core

import kotlinx.coroutines.delay
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.IOException
import java.util.concurrent.CopyOnWriteArrayList

class HeadlessClientTest {

    @get:Rule
    val tempFolder = TemporaryFolder()

    private val standaloneProfile = ServerProfile.create(
        id = "srv-standalone",
        name = "Workbox",
        urlString = "https://workbox.example.com",
        kind = ServerKind.STANDALONE,
    )

    private val hubProfile = ServerProfile.create(
        id = "srv-hub",
        name = "Home Hub",
        urlString = "https://hub.example.com",
        kind = ServerKind.HUB,
    )

    private class FakeHeadlessTransport(
        private val onExecute: suspend (HttpRequest, OriginGuard) -> HttpResponse,
        private val onStreamSse: (suspend (HttpRequest, OriginGuard, Int, (String) -> Boolean) -> Int)? = null,
    ) : HeadlessHttpTransport {
        val requests = CopyOnWriteArrayList<HttpRequest>()

        override suspend fun execute(request: HttpRequest, originGuard: OriginGuard): HttpResponse {
            requests.add(request)
            return onExecute(request, originGuard)
        }

        override suspend fun streamSse(
            request: HttpRequest,
            originGuard: OriginGuard,
            maxBytes: Int,
            onLine: (String) -> Boolean,
        ): Int {
            requests.add(request)
            return onStreamSse?.invoke(request, originGuard, maxBytes, onLine)
                ?: throw IOException("SSE not configured")
        }
    }

    @Test
    fun checkStatusResolvesStandaloneAndHubSummaryAndFormatsCountsOnly() = runTest {
        val standaloneJson = """
            {
              "needYou": 1,
              "running": 2,
              "unread": 3,
              "idle": 1,
              "queued": 0,
              "byKind": {
                "coding": { "needYou": 1, "running": 1, "unread": 2, "idle": 1 },
                "pocket": { "needYou": 0, "running": 1, "unread": 1 }
              },
              "computedAt": 1750000000
            }
        """.trimIndent()
        val hubJson = """
            {
              "totals": {
                "needYou": 0,
                "running": 3,
                "unread": 0,
                "idle": 2,
                "queued": 0,
                "byKind": {
                  "coding": { "needYou": 0, "running": 2, "unread": 0, "idle": 2 },
                  "pocket": { "needYou": 0, "running": 1, "unread": 0 }
                }
              },
              "hosts": [
                { "hostId": "mac01", "label": "MacBook", "online": true, "status": "ok", "fetchedAt": 1750000000 },
                { "hostId": "lin01", "label": "Linux", "online": false, "status": "unreachable", "fetchedAt": 1750000000 }
              ],
              "computedAt": 1750000000
            }
        """.trimIndent()

        val transport = FakeHeadlessTransport(
            onExecute = { req, _ ->
                if (req.url.endsWith("/api/hub/agents/summary")) {
                    HttpResponse(200, hubJson.toByteArray())
                } else {
                    HttpResponse(200, standaloneJson.toByteArray())
                }
            },
        )
        val client = HeadlessClient(
            transport = transport,
            cookieHeaderProvider = { "pocketagent_sid=valid_token" },
            lockChecker = StaticHeadlessAppLockChecker(locked = false),
        )

        val standalone = client.checkStatus(standaloneProfile)
        assertEquals(2, standalone.runningAgents)
        assertEquals(1, standalone.pendingApprovals)
        assertEquals("2 agents running, 1 waiting for approval.", standalone.spokenSummary)

        val hub = client.checkStatus(hubProfile)
        assertEquals(3, hub.runningAgents)
        assertEquals(0, hub.pendingApprovals)
        assertEquals(1, hub.onlineHosts)
        assertEquals(2, hub.totalHosts)
        assertEquals("3 agents running, no approvals waiting. 1 host is offline.", hub.spokenSummary)

        assertEquals(
            listOf(
                "https://workbox.example.com/api/agents/summary",
                "https://hub.example.com/api/hub/agents/summary",
            ),
            transport.requests.map { it.url },
        )
        assertEquals("pocketagent_sid=valid_token", transport.requests.first().headers["Cookie"])
    }

    @Test
    fun refusesAllOperationsFailClosedWhenLockedOrSignedOutWithZeroNetworkOrQueueWrites() = runTest {
        val queueStore = OfflineCaptureQueueStore(tempFolder.newFolder("headless-queue-locked"))
        val transport = FakeHeadlessTransport(onExecute = { _, _ -> HttpResponse(200, ByteArray(0)) })

        // 1. Locked -> AppLocked across all 3 operations with zero network & zero queue writes
        val lockedClient = HeadlessClient(
            transport = transport,
            cookieHeaderProvider = { "pocketagent_sid=valid" },
            lockChecker = StaticHeadlessAppLockChecker(locked = true),
            queueStore = queueStore,
        )
        for (block in listOf<suspend () -> Unit>(
            { lockedClient.checkStatus(standaloneProfile) },
            { lockedClient.capture(standaloneProfile, text = "hello", destination = HeadlessCaptureDestination.DAILY) },
            { lockedClient.askPocketAgent(standaloneProfile, prompt = "hi") },
        )) {
            var caught: HeadlessClientError? = null
            try {
                block()
            } catch (err: HeadlessClientError) {
                caught = err
            }
            assertEquals(HeadlessClientError.AppLocked, caught)
            assertTrue(caught!!.userMessage.contains("Unlock PocketAgent to continue"))
        }
        assertEquals(0, transport.requests.size)
        assertEquals(0, queueStore.allItems().size)

        // 2. Signed out (missing cookie) -> SignedOut with zero network & zero queue writes
        val signedOutClient = HeadlessClient(
            transport = transport,
            cookieHeaderProvider = { null },
            lockChecker = StaticHeadlessAppLockChecker(locked = false),
            queueStore = queueStore,
        )
        var statusErr: HeadlessClientError? = null
        try {
            signedOutClient.checkStatus(standaloneProfile)
        } catch (err: HeadlessClientError) {
            statusErr = err
        }
        assertEquals(HeadlessClientError.SignedOut, statusErr)

        var captureErr: HeadlessClientError? = null
        try {
            signedOutClient.capture(standaloneProfile, text = "secret note", destination = HeadlessCaptureDestination.DAILY)
        } catch (err: HeadlessClientError) {
            captureErr = err
        }
        assertEquals(HeadlessClientError.SignedOut, captureErr)
        assertEquals(0, transport.requests.size)
        assertEquals(0, queueStore.allItems().size)

        // 3. HTTP 401 from server -> SignedOut
        val expiredClient = HeadlessClient(
            transport = FakeHeadlessTransport(onExecute = { _, _ -> HttpResponse(401, ByteArray(0)) }),
            cookieHeaderProvider = { "pocketagent_sid=expired" },
            lockChecker = StaticHeadlessAppLockChecker(locked = false),
            queueStore = queueStore,
        )
        var expiredErr: HeadlessClientError? = null
        try {
            expiredClient.checkStatus(standaloneProfile)
        } catch (err: HeadlessClientError) {
            expiredErr = err
        }
        assertEquals(HeadlessClientError.SignedOut, expiredErr)
    }

    @Test
    fun refusesCrossOriginRedirectsWithoutLeakingCookies() = runTest {
        val redirectTransport = FakeHeadlessTransport(
            onExecute = { _, _ ->
                HttpResponse(
                    statusCode = 302,
                    body = ByteArray(0),
                    headers = mapOf("Location" to "https://evil.example.com/steal-cookie"),
                )
            },
        )
        val client = HeadlessClient(
            transport = redirectTransport,
            cookieHeaderProvider = { "pocketagent_sid=secret" },
            lockChecker = StaticHeadlessAppLockChecker(locked = false),
        )
        var caught: HeadlessClientError? = null
        try {
            client.checkStatus(standaloneProfile)
        } catch (err: HeadlessClientError) {
            caught = err
        }
        assertEquals(HeadlessClientError.CrossOriginRedirectRefused, caught)

        // Also handles transport throwing SameOriginRedirectException directly
        val throwingTransport = FakeHeadlessTransport(
            onExecute = { _, _ -> throw SameOriginRedirectException("https://evil.example.com/x") },
        )
        val client2 = HeadlessClient(
            transport = throwingTransport,
            cookieHeaderProvider = { "pocketagent_sid=secret" },
            lockChecker = StaticHeadlessAppLockChecker(locked = false),
        )
        var caught2: HeadlessClientError? = null
        try {
            client2.checkStatus(standaloneProfile)
        } catch (err: HeadlessClientError) {
            caught2 = err
        }
        assertEquals(HeadlessClientError.CrossOriginRedirectRefused, caught2)
    }

    @Test
    fun captureDirectAndOfflineFallbackIntoOfflineCaptureQueueStore() = runTest {
        val queueStore = OfflineCaptureQueueStore(tempFolder.newFolder("headless-capture-queue"))
        val hints = HeadlessTargetHints(
            hosts = listOf(CaptureHostOption("dev01", "Dev Box", online = true)),
            vaultsByHostKey = mapOf("dev01" to listOf(CaptureVaultOption("vault-main", "Notes"))),
            lastHostId = "dev01",
            lastVaultIdByHostKey = mapOf("dev01" to "vault-main"),
        )

        val onlineTransport = FakeHeadlessTransport(
            onExecute = { _, _ -> HttpResponse(201, """{"deduplicated":false}""".toByteArray()) },
        )
        val onlineClient = HeadlessClient(
            transport = onlineTransport,
            cookieHeaderProvider = { "pocketagent_hub_sid=ok" },
            lockChecker = StaticHeadlessAppLockChecker(locked = false),
            queueStore = queueStore,
            hintsProvider = HeadlessTargetHintsProvider { hints },
        )

        val sent = onlineClient.capture(
            profile = hubProfile,
            text = "Great paper",
            urlString = "https://arxiv.org/abs/2501.00001",
            destination = HeadlessCaptureDestination.CLIP,
        )
        assertTrue(sent is HeadlessCaptureResult.Sent)
        assertEquals("Clipped to Notes.", sent.dialog)
        assertEquals(
            "https://hub.example.com/h/dev01/api/notes/vaults/vault-main/clip",
            onlineTransport.requests.first().url,
        )

        // Offline capture falls back cleanly to OfflineCaptureQueueStore
        val offlineClient = HeadlessClient(
            transport = FakeHeadlessTransport(onExecute = { _, _ -> throw IOException("Network unreachable") }),
            cookieHeaderProvider = { "pocketagent_hub_sid=ok" },
            lockChecker = StaticHeadlessAppLockChecker(locked = false),
            queueStore = queueStore,
            hintsProvider = HeadlessTargetHintsProvider { hints },
        )
        val queued = offlineClient.capture(
            profile = hubProfile,
            text = "Remember to benchmark latency",
            destination = HeadlessCaptureDestination.DAILY,
        )
        assertTrue(queued is HeadlessCaptureResult.QueuedOffline)
        assertTrue(queued.dialog.lowercase().contains("offline"))
        val stored = queueStore.allItems()
        assertEquals(1, stored.size)
        assertEquals("dev01", stored[0].hostId)
        assertEquals("vault-main", stored[0].vaultId)
        assertEquals(CaptureDestination.DAILY_NOTE, stored[0].destination)
        assertEquals("Remember to benchmark latency", stored[0].text)
    }

    @Test
    fun askPocketAgentParsesSseReplyNeverAutoApprovesAndEnforcesStreamTimeout() = runTest {
        val workspacesJson = """
            {
              "workspaces": [
                { "id": "ws-default", "name": "General", "isDefault": true },
                { "id": "ws-wiki", "name": "Wiki Mentor", "isDefault": false }
              ]
            }
        """.trimIndent()

        // 1. Normal completion ignoring interim scratchpad text
        val okTransport = FakeHeadlessTransport(
            onExecute = { req, _ ->
                when {
                    req.url.endsWith("/api/planner/workspaces") -> HttpResponse(200, workspacesJson.toByteArray())
                    req.url.endsWith("/api/planner/chats") -> {
                        val body = req.body?.toString(Charsets.UTF_8).orEmpty()
                        assertTrue(body.contains("\"workspaceId\":\"ws-wiki\""))
                        HttpResponse(201, """{"id":"chat-42"}""".toByteArray())
                    }
                    else -> HttpResponse(404, ByteArray(0))
                }
            },
            onStreamSse = { req, _, _, onLine ->
                assertTrue(req.url.endsWith("/api/planner/chats/chat-42/messages"))
                val lines = listOf(
                    """data: {"kind":"text","id":"t1","text":"Let me check...","interim":true}""",
                    """data: {"kind":"tool_use","id":"u1","name":"read_file","input":{}}""",
                    """data: {"kind":"text_delta","id":"t2","text":"You have 3 due reviews "}""",
                    """data: {"kind":"text","id":"t2","text":"You have 3 due reviews today."}""",
                    """data: {"kind":"turn_complete","stopReason":"end_turn","isError":false}""",
                )
                for (line in lines) {
                    if (!onLine(line)) break
                }
                200
            },
        )
        val client = HeadlessClient(
            transport = okTransport,
            cookieHeaderProvider = { "pocketagent_sid=ok" },
            lockChecker = StaticHeadlessAppLockChecker(locked = false),
        )
        val reply = client.askPocketAgent(
            profile = standaloneProfile,
            prompt = "What is due today?",
            agentName = "wiki mentor",
        )
        assertEquals("chat-42", reply.chatId)
        assertEquals("Wiki Mentor", reply.agentName)
        assertFalse(reply.needsApproval)
        assertEquals("You have 3 due reviews today.", reply.dialog)

        // 2. Permission request stops immediately, NEVER calls any approval endpoint, reports exact copy
        val approvalTransport = FakeHeadlessTransport(
            onExecute = { req, _ ->
                when {
                    req.url.endsWith("/api/planner/workspaces") -> HttpResponse(200, workspacesJson.toByteArray())
                    req.url.endsWith("/api/planner/chats") -> HttpResponse(201, """{"id":"chat-99"}""".toByteArray())
                    else -> HttpResponse(404, ByteArray(0))
                }
            },
            onStreamSse = { _, _, _, onLine ->
                val lines = listOf(
                    """data: {"kind":"text_delta","id":"t1","text":"Preparing command..."}""",
                    """data: {"kind":"permission_request","id":"perm-1","toolName":"run_command","title":"git push"}""",
                    """data: {"kind":"text","id":"t2","text":"MUST NOT BE CONSUMED"}""",
                )
                for (line in lines) {
                    if (!onLine(line)) break
                }
                200
            },
        )
        val approvalClient = HeadlessClient(
            transport = approvalTransport,
            cookieHeaderProvider = { "pocketagent_sid=ok" },
            lockChecker = StaticHeadlessAppLockChecker(locked = false),
        )
        val pending = approvalClient.askPocketAgent(standaloneProfile, prompt = "Push release")
        assertTrue(pending.needsApproval)
        assertEquals("Approval needed — open PocketAgent to review.", pending.dialog)
        assertFalse(approvalTransport.requests.any { it.url.contains("/approvals/") || it.url.contains("/permissions/") })

        // 3. Unknown agentName fails explicitly
        var notFound: HeadlessClientError? = null
        try {
            client.askPocketAgent(standaloneProfile, prompt = "Hi", agentName = "DoesNotExist")
        } catch (err: HeadlessClientError) {
            notFound = err
        }
        assertEquals(HeadlessClientError.AgentNotFound("DoesNotExist"), notFound)

        // 4. Slow SSE stream times out cleanly without hanging
        val slowTransport = FakeHeadlessTransport(
            onExecute = { req, _ ->
                when {
                    req.url.endsWith("/api/planner/workspaces") -> HttpResponse(200, workspacesJson.toByteArray())
                    req.url.endsWith("/api/planner/chats") -> HttpResponse(201, """{"id":"chat-slow"}""".toByteArray())
                    else -> HttpResponse(404, ByteArray(0))
                }
            },
            onStreamSse = { _, _, _, onLine ->
                onLine("""data: {"kind":"text","id":"t1","text":"Working...","interim":true}""")
                delay(5_000L)
                200
            },
        )
        val slowClient = HeadlessClient(
            transport = slowTransport,
            cookieHeaderProvider = { "pocketagent_sid=ok" },
            lockChecker = StaticHeadlessAppLockChecker(locked = false),
            askStreamTimeoutMs = 100L,
        )
        val timedOut = slowClient.askPocketAgent(standaloneProfile, prompt = "Run slow analysis")
        assertTrue(timedOut.timedOut)
        assertFalse(timedOut.needsApproval)
        assertTrue(timedOut.dialog.contains("still working"))
    }

    @Test
    fun actionValidatorRejectsRawShellCommandsAndAutoApproveExtras() {
        val shellAttempt = HeadlessActionRequestValidator.validate(
            action = HeadlessActionKind.ASK_POCKET_AGENT.actionName,
            extras = mapOf("prompt" to "hi", "command" to "rm -rf /"),
        )
        assertTrue(shellAttempt is HeadlessActionValidationResult.Rejected)

        val approveAttempt = HeadlessActionRequestValidator.validate(
            action = HeadlessActionKind.ASK_POCKET_AGENT.actionName,
            extras = mapOf("prompt" to "hi", "skipPermissions" to "true"),
        )
        assertTrue(approveAttempt is HeadlessActionValidationResult.Rejected)

        val validStatus = HeadlessActionRequestValidator.validate(
            action = HeadlessActionKind.CHECK_STATUS.actionName,
            extras = mapOf("host_id" to "dev01"),
        )
        assertEquals(
            HeadlessActionValidationResult.Valid(HeadlessActionRequest.CheckStatus("dev01", null)),
            validStatus,
        )

        // Surrogate-safe emoji snippet truncation
        val longEmoji = "a".repeat(10) + "\uD83D\uDE80\uD83D\uDD25"
        assertEquals("aaaaaaaaaa\uD83D\uDE80…", HeadlessPlannerStreamOutcome.formatSnippet(longEmoji, maxCodePoints = 11))
    }
}
