package com.shifamily.pocketagent.core

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicInteger

@OptIn(ExperimentalCoroutinesApi::class)
class NativeGlobalSearchTest {

    private val standaloneProfile = ServerProfile(
        id = "srv-standalone-1",
        name = "Dev Server",
        urlString = "https://dev.example.com",
        kind = ServerKind.STANDALONE,
        createdAtEpochMs = 1_750_000_000_000L,
    )

    private val hubProfile = ServerProfile(
        id = "srv-hub-1",
        name = "Home Hub",
        urlString = "https://hub.example.com",
        kind = ServerKind.HUB,
        createdAtEpochMs = 1_750_000_000_000L,
    )

    private class MockHeadlessTransport(
        private val handler: suspend (HttpRequest, OriginGuard) -> HttpResponse,
    ) : HeadlessHttpTransport {
        val requests = CopyOnWriteArrayList<HttpRequest>()

        override suspend fun execute(request: HttpRequest, originGuard: OriginGuard): HttpResponse {
            requests.add(request)
            return handler(request, originGuard)
        }

        override suspend fun streamSse(
            request: HttpRequest,
            originGuard: OriginGuard,
            maxBytes: Int,
            onLine: (String) -> Boolean,
        ): Int = throw HeadlessClientError.NetworkUnavailable("Unused")
    }

    private class MockGlobalSearchService : NativeGlobalSearchService {
        val transcriptCallCount = AtomicInteger(0)
        val notesCallCount = AtomicInteger(0)
        val statusCallCount = AtomicInteger(0)
        val recordedQueries = CopyOnWriteArrayList<String>()

        @Volatile
        var onSearchTranscripts: (suspend (ServerProfile, String, NativeGlobalSearchQueryOptions) -> NativeGlobalSearchTranscriptResponse)? = null

        @Volatile
        var onFetchStatus: (suspend (ServerProfile, String?) -> NativeTranscriptSearchStatus)? = null

        @Volatile
        var onSearchNotes: (suspend (ServerProfile, String, NativeGlobalSearchQueryOptions) -> NativeGlobalSearchNotesResponse)? = null

        override suspend fun searchTranscripts(
            profile: ServerProfile,
            query: String,
            options: NativeGlobalSearchQueryOptions,
        ): NativeGlobalSearchTranscriptResponse {
            transcriptCallCount.incrementAndGet()
            recordedQueries.add("tx:$query")
            return onSearchTranscripts?.invoke(profile, query, options)
                ?: NativeGlobalSearchTranscriptResponse(query = query)
        }

        override suspend fun fetchTranscriptStatus(
            profile: ServerProfile,
            hostId: String?,
        ): NativeTranscriptSearchStatus {
            statusCallCount.incrementAndGet()
            return onFetchStatus?.invoke(profile, hostId)
                ?: NativeTranscriptSearchStatus(
                    mode = NativeTranscriptSearchIndexMode.KEYWORD,
                    state = NativeTranscriptSearchState.IDLE,
                    sourceCount = 4,
                    chunkCount = 42,
                )
        }

        override suspend fun searchNotes(
            profile: ServerProfile,
            query: String,
            options: NativeGlobalSearchQueryOptions,
        ): NativeGlobalSearchNotesResponse {
            notesCallCount.incrementAndGet()
            recordedQueries.add("notes:$query")
            return onSearchNotes?.invoke(profile, query, options)
                ?: NativeGlobalSearchNotesResponse(query = query)
        }
    }

    private fun parseBody(req: HttpRequest): JsonObject =
        Json.parseToJsonElement(requireNotNull(req.body).toString(Charsets.UTF_8)).jsonObject

    private fun jsonResponse(status: Int, body: String): HttpResponse = HttpResponse(
        statusCode = status,
        body = body.toByteArray(Charsets.UTF_8),
        headers = mapOf("Content-Type" to "application/json"),
        multiHeaders = emptyMap(),
    )

    // ---- 1. Standalone & Hub Request Builders ----

    @Test
    fun standaloneRequestBuildersEncodeFiltersDateWindowAndHeadersWithoutCache() {
        val nowMs = 1_750_000_000_000L
        val options = NativeGlobalSearchQueryOptions(
            scope = NativeGlobalSearchScope.ALL,
            hostId = "ignored-in-standalone",
            agentFilter = NativeGlobalSearchAgentFilter.CLAUDE,
            vaultFilter = "Demo Vault",
            dateWindow = NativeGlobalSearchDateWindow.DAYS_7,
            sort = NativeGlobalSearchSort.RECENT,
            includeHidden = false,
            limit = 25,
        )

        val txReq = requireNotNull(
            NativeGlobalSearchRequestBuilder.transcriptSearchRequest(
                baseUrlString = "https://dev.example.com",
                serverKind = ServerKind.STANDALONE,
                query = "  auth middleware  ",
                options = options,
                nowMs = nowMs,
                cookieHeader = "pa_session=secret",
            ),
        )
        assertEquals("POST", txReq.method)
        assertEquals("https://dev.example.com/api/transcripts/search", txReq.url)
        assertEquals("no-store", txReq.headers["Cache-Control"])
        assertEquals("pa_session=secret", txReq.headers["Cookie"])
        assertEquals("https://dev.example.com", txReq.headers["Origin"])

        val txBody = parseBody(txReq)
        assertEquals("auth middleware", txBody["query"]!!.jsonPrimitive.content)
        assertFalse("hosts must be omitted in standalone mode", "hosts" in txBody)
        assertEquals("coding", txBody["kind"]!!.jsonPrimitive.content)
        assertEquals(listOf("claude"), txBody["agents"]!!.jsonArray.map { it.jsonPrimitive.content })
        assertEquals(nowMs - 7L * 86_400_000L, txBody["dateFrom"]!!.jsonPrimitive.long)
        assertEquals("recent", txBody["sort"]!!.jsonPrimitive.content)
        assertTrue(txBody["groupByChat"]!!.jsonPrimitive.boolean)
        assertEquals(25, txBody["limit"]!!.jsonPrimitive.int)

        // Planner chip sets kind = "planner" and omits `agents` (never emitting `null`).
        val plannerReq = requireNotNull(
            NativeGlobalSearchRequestBuilder.transcriptSearchRequest(
                baseUrlString = "https://dev.example.com",
                serverKind = ServerKind.STANDALONE,
                query = "roadmap",
                options = NativeGlobalSearchQueryOptions(agentFilter = NativeGlobalSearchAgentFilter.PLANNER),
                nowMs = nowMs,
                cookieHeader = "pa_session=secret",
            ),
        )
        val plannerBody = parseBody(plannerReq)
        assertEquals("planner", plannerBody["kind"]!!.jsonPrimitive.content)
        assertFalse("agents" in plannerBody)

        // Gemini chip queries both agy and gemini agent IDs.
        val geminiReq = requireNotNull(
            NativeGlobalSearchRequestBuilder.transcriptSearchRequest(
                baseUrlString = "https://dev.example.com",
                serverKind = ServerKind.STANDALONE,
                query = "diff",
                options = NativeGlobalSearchQueryOptions(agentFilter = NativeGlobalSearchAgentFilter.GEMINI),
                nowMs = nowMs,
                cookieHeader = "pa_session=secret",
            ),
        )
        assertEquals(
            listOf("agy", "gemini"),
            parseBody(geminiReq)["agents"]!!.jsonArray.map { it.jsonPrimitive.content },
        )

        // Standalone status endpoint.
        val statusReq = requireNotNull(
            NativeGlobalSearchRequestBuilder.transcriptSearchStatusRequest(
                baseUrlString = "https://dev.example.com",
                hostId = null,
                cookieHeader = "pa_session=secret",
            ),
        )
        assertEquals("GET", statusReq.method)
        assertEquals("https://dev.example.com/api/transcripts/search/status", statusReq.url)
        assertEquals("no-store", statusReq.headers["Cache-Control"])

        // Standalone notes search endpoint.
        val notesReq = requireNotNull(
            NativeGlobalSearchRequestBuilder.notesSearchRequest(
                baseUrlString = "https://dev.example.com",
                serverKind = ServerKind.STANDALONE,
                query = "nebula",
                options = options,
                cookieHeader = "pa_session=secret",
            ),
        )
        assertEquals("POST", notesReq.method)
        assertEquals("https://dev.example.com/api/notes/search", notesReq.url)
        val notesBody = parseBody(notesReq)
        assertEquals("nebula", notesBody["query"]!!.jsonPrimitive.content)
        assertEquals(listOf("Demo Vault"), notesBody["vaults"]!!.jsonArray.map { it.jsonPrimitive.content })
        assertFalse("hosts" in notesBody)

        // Blank query rejected.
        assertNull(
            NativeGlobalSearchRequestBuilder.transcriptSearchRequest(
                baseUrlString = "https://dev.example.com",
                serverKind = ServerKind.STANDALONE,
                query = "   \n ",
                cookieHeader = "pa_session=secret",
            ),
        )
        assertNull(
            NativeGlobalSearchRequestBuilder.notesSearchRequest(
                baseUrlString = "https://dev.example.com",
                serverKind = ServerKind.STANDALONE,
                query = "",
                cookieHeader = "pa_session=secret",
            ),
        )
    }

    @Test
    fun hubRequestBuildersTargetHubEndpointsAndSanitizeHostFilter() {
        val options = NativeGlobalSearchQueryOptions(
            scope = NativeGlobalSearchScope.ALL,
            hostId = "dev01",
            agentFilter = NativeGlobalSearchAgentFilter.CODEX,
            vaultFilter = "Engineering",
            dateWindow = NativeGlobalSearchDateWindow.DAYS_30,
            sort = NativeGlobalSearchSort.RELEVANCE,
            limit = 40,
        )

        val txReq = requireNotNull(
            NativeGlobalSearchRequestBuilder.transcriptSearchRequest(
                baseUrlString = "https://hub.example.com",
                serverKind = ServerKind.HUB,
                query = "rollback",
                options = options,
                cookieHeader = "pa_hub=tok",
            ),
        )
        assertEquals("https://hub.example.com/api/hub/transcripts/search", txReq.url)
        val txBody = parseBody(txReq)
        assertEquals(listOf("dev01"), txBody["hosts"]!!.jsonArray.map { it.jsonPrimitive.content })
        assertEquals(listOf("codex"), txBody["agents"]!!.jsonArray.map { it.jsonPrimitive.content })

        val notesReq = requireNotNull(
            NativeGlobalSearchRequestBuilder.notesSearchRequest(
                baseUrlString = "https://hub.example.com",
                serverKind = ServerKind.HUB,
                query = "architecture",
                options = options,
                cookieHeader = "pa_hub=tok",
            ),
        )
        assertEquals("https://hub.example.com/api/hub/notes/search", notesReq.url)
        val notesBody = parseBody(notesReq)
        assertEquals(listOf("dev01"), notesBody["hosts"]!!.jsonArray.map { it.jsonPrimitive.content })
        assertEquals(listOf("Engineering"), notesBody["vaults"]!!.jsonArray.map { it.jsonPrimitive.content })

        val statusReq = requireNotNull(
            NativeGlobalSearchRequestBuilder.transcriptSearchStatusRequest(
                baseUrlString = "https://hub.example.com",
                hostId = "dev01",
                cookieHeader = "pa_hub=tok",
            ),
        )
        assertEquals("https://hub.example.com/h/dev01/api/transcripts/search/status", statusReq.url)

        // Path-traversal host ID is stripped cleanly.
        val safeReq = requireNotNull(
            NativeGlobalSearchRequestBuilder.transcriptSearchRequest(
                baseUrlString = "https://hub.example.com",
                serverKind = ServerKind.HUB,
                query = "safe",
                options = NativeGlobalSearchQueryOptions(hostId = "../evil"),
                cookieHeader = "pa_hub=tok",
            ),
        )
        assertFalse("hosts" in parseBody(safeReq))
    }

    // ---- 2. Standalone & Hub Response Decoding ----

    @Test
    fun standaloneTranscriptAndNotesDecodingAndTargetResolution() {
        val txJson = """
        {
          "query": "sqlite fts5",
          "mode": "hybrid",
          "degradedReason": null,
          "status": {
            "mode": "embeddings",
            "state": "idle",
            "sourceCount": 14,
            "chunkCount": 210,
            "embeddedCount": 210,
            "pendingEmbeddings": 0,
            "backfill": {
              "pending": 0,
              "completed": 14,
              "failed": 0,
              "running": false,
              "lastError": null
            },
            "embeddingConfigured": true,
            "embeddingProviderLabel": "OpenAI",
            "embeddingBaseUrl": "https://api.openai.com/v1",
            "embeddingModelId": "text-embedding-3-small",
            "embeddingMaxAgeDays": 90,
            "degradedError": null,
            "futureUnknownField": { "nested": true }
          },
          "hits": [
            {
              "sourceKey": "claude:sess-1",
              "kind": "coding",
              "agent": "claude",
              "agentDisplayName": "Claude Code",
              "title": "Build FTS5 Index",
              "sessionId": "sess-1",
              "conversationId": "conv-1",
              "plannerChatId": null,
              "plannerWorkspaceId": null,
              "plannerWorkspaceName": null,
              "cwd": "/srv/repo",
              "workspaceLabel": "pocketagent",
              "gitBranch": "feat/search",
              "live": true,
              "turnIndex": 3,
              "eventId": "evt-42",
              "turnAt": 1750000000000,
              "updatedAt": 1750000005000,
              "snippet": "Added <mark>SQLite FTS5</mark> chunker with BM25 ranking",
              "toolSummary": "Edit chunker.ts",
              "score": 0.94,
              "matchType": "hybrid",
              "additionalMatches": 2
            },
            {
              "sourceKey": "planner:chat-9",
              "kind": "planner",
              "agent": "planner",
              "agentDisplayName": "Pocket Agent",
              "title": "Release Plan",
              "sessionId": null,
              "conversationId": null,
              "plannerChatId": "chat-9",
              "plannerWorkspaceId": "ws-1",
              "plannerWorkspaceName": "Engineering",
              "cwd": null,
              "workspaceLabel": null,
              "gitBranch": null,
              "live": false,
              "turnIndex": 1,
              "eventId": "msg-7",
              "turnAt": 1749999000000,
              "updatedAt": 1749999000000,
              "snippet": "Verify <mark>SQLite</mark> migrations",
              "toolSummary": null,
              "score": 0.81,
              "matchType": "keyword",
              "additionalMatches": 0
            }
          ]
        }
        """.trimIndent()

        val txDecoded = NativeGlobalSearchDecoder.decodeTranscriptSearch(
            data = txJson.toByteArray(Charsets.UTF_8),
            isHub = false,
        )
        assertEquals("sqlite fts5", txDecoded.query)
        assertEquals(NativeTranscriptSearchExecutionMode.HYBRID, txDecoded.mode)
        assertEquals(14, txDecoded.status?.sourceCount)
        assertEquals(210, txDecoded.status?.chunkCount)
        assertNull(txDecoded.status?.compactStatusNotice)
        assertEquals(2, txDecoded.hits.size)

        val firstHit = txDecoded.hits[0]
        assertEquals(3, firstHit.turnIndex)
        assertEquals("evt-42", firstHit.eventId)
        assertEquals(2, firstHit.additionalMatches)
        assertEquals(NativeTranscriptSearchMatchType.HYBRID, firstHit.matchType)
        val firstTarget = firstHit.resolveNativeTarget() as FastPathTargetSelection.CodingSession
        assertEquals("sess-1", firstTarget.sessionId)
        assertNull(firstTarget.hostId)
        assertTrue(firstTarget.isLive)
        assertEquals("#/s/sess-1?turn=3&event=evt-42", firstHit.fullWebHashRoute())

        val secondHit = txDecoded.hits[1]
        val secondTarget = secondHit.resolveNativeTarget() as FastPathTargetSelection.PlannerChat
        assertEquals("chat-9", secondTarget.chatId)
        assertEquals("Engineering", secondTarget.workspaceName)
        assertEquals("#/planner/chat-9?turn=1&event=msg-7", secondHit.fullWebHashRoute())

        val notesJson = """
        {
          "query": "nebula",
          "mode": "keyword",
          "degradedReason": null,
          "vaultsSearched": [
            { "id": "v1", "name": "Demo Vault", "indexMode": "keyword", "searchMode": "keyword", "degradedReason": null }
          ],
          "results": [
            {
              "vaultId": "v1",
              "vault": "Demo Vault",
              "path": "projects/nebula.md",
              "kind": "markdown",
              "version": "sha-123",
              "ordinal": 0,
              "location": "§Architecture",
              "snippet": "Project Nebula uses a zero-WebView native shell.",
              "score": 0.91,
              "matchType": "keyword"
            },
            {
              "vaultId": "v1",
              "vault": "Demo Vault",
              "path": ".obsidian/app.json",
              "kind": "markdown",
              "version": "sha-bad",
              "ordinal": 1,
              "location": "",
              "snippet": "protected",
              "score": 0.5,
              "matchType": "keyword"
            }
          ]
        }
        """.trimIndent()

        val notesDecoded = NativeGlobalSearchDecoder.decodeNotesSearch(
            data = notesJson.toByteArray(Charsets.UTF_8),
            isHub = false,
        )
        assertEquals(listOf("Demo Vault"), notesDecoded.vaultNamesSearched)
        assertEquals(1, notesDecoded.hits.size)
        val noteHit = notesDecoded.hits[0]
        assertEquals("nebula", noteHit.displayTitle)
        assertEquals("§Architecture", noteHit.location)
        val noteTarget = noteHit.resolveNativeTarget() as FastPathTargetSelection.NotesVault
        assertEquals("v1", noteTarget.vaultId)
        assertNull(noteTarget.hostId)
        assertEquals("Demo Vault", noteTarget.name)
        assertEquals("projects/nebula.md", noteTarget.initialNotePath)
    }

    @Test
    fun hubResponsesDecodeHealthyHitsAlongsideErrorsAndUnsupportedHosts() {
        val hubTxJson = """
        {
          "query": "deploy",
          "hits": [
            {
              "host": "prod01",
              "hostLabel": "Prod 01",
              "deepLink": "/#/h/prod01/chat/conv-99?turn=2&event=ev-9",
              "sourceKey": "claude:conv-99",
              "kind": "coding",
              "agent": "claude",
              "agentDisplayName": "Claude Code",
              "title": "Blue/Green Deploy",
              "sessionId": null,
              "conversationId": "conv-99",
              "cwd": "/srv/app",
              "workspaceLabel": "app",
              "gitBranch": "main",
              "live": false,
              "turnIndex": 2,
              "eventId": "ev-9",
              "turnAt": 1750000100000,
              "updatedAt": 1750000100000,
              "snippet": "Completed <mark>deploy</mark> rollout cleanly",
              "score": 0.95,
              "matchType": "keyword",
              "additionalMatches": 1
            }
          ],
          "unsupported": [
            { "host": "legacy01", "label": "Legacy Box", "reason": "Upgrade host to support transcript search." }
          ],
          "errors": [
            { "host": "offline02", "label": "Offline Mac", "error": "Connection timed out." }
          ],
          "hostsSearched": [
            { "host": "prod01", "label": "Prod 01", "status": "ok", "hitCount": 1, "searchMode": "keyword" },
            { "host": "legacy01", "label": "Legacy Box", "status": "unsupported", "hitCount": 0, "reason": "Upgrade host" },
            { "host": "offline02", "label": "Offline Mac", "status": "error", "hitCount": 0, "reason": "Timeout" }
          ]
        }
        """.trimIndent()

        val decodedTx = NativeGlobalSearchDecoder.decodeTranscriptSearch(
            data = hubTxJson.toByteArray(Charsets.UTF_8),
            isHub = true,
        )
        assertEquals(1, decodedTx.hits.size)
        assertEquals("prod01", decodedTx.hits[0].hostId)
        assertEquals("Prod 01", decodedTx.hits[0].hostLabel)
        assertEquals("#/h/prod01/chat/conv-99?turn=2&event=ev-9", decodedTx.hits[0].fullWebHashRoute())
        val convTarget = decodedTx.hits[0].resolveNativeTarget() as FastPathTargetSelection.Conversation
        assertEquals("conv-99", convTarget.conversationId)
        assertEquals("prod01", convTarget.hostId)
        assertEquals(2, decodedTx.hostIssues.size)
        assertTrue(decodedTx.hostIssues.any { it.kind == NativeGlobalSearchHostIssue.Kind.ERROR && it.hostId == "offline02" })
        assertTrue(decodedTx.hostIssues.any { it.kind == NativeGlobalSearchHostIssue.Kind.UNSUPPORTED && it.hostId == "legacy01" })

        val hubNotesJson = """
        {
          "query": "deploy",
          "results": [
            {
              "host": "prod01",
              "hostLabel": "Prod 01",
              "vaultId": "v-ops",
              "vault": "Ops Runbooks",
              "path": "runbooks/deploy.md",
              "kind": "markdown",
              "version": "v1",
              "ordinal": 0,
              "location": "§Checklist",
              "snippet": "Verify canary metrics before deploy promotion.",
              "score": 0.88,
              "matchType": "keyword",
              "deepLink": "/#/h/prod01/notes/v-ops/runbooks/deploy.md"
            }
          ],
          "unsupported": [],
          "errors": [
            { "host": "offline02", "label": "Offline Mac", "error": "Host unreachable." }
          ],
          "hostsSearched": [
            {
              "host": "prod01",
              "label": "Prod 01",
              "status": "ok",
              "hitCount": 1,
              "vaultsSearched": [{ "id": "v-ops", "name": "Ops Runbooks" }]
            }
          ]
        }
        """.trimIndent()

        val decodedNotes = NativeGlobalSearchDecoder.decodeNotesSearch(
            data = hubNotesJson.toByteArray(Charsets.UTF_8),
            isHub = true,
        )
        assertEquals(1, decodedNotes.hits.size)
        assertEquals("prod01", decodedNotes.hits[0].hostId)
        assertEquals("#/h/prod01/notes/v-ops/runbooks/deploy.md", decodedNotes.hits[0].fullWebHashRoute())
        assertEquals(listOf("Ops Runbooks"), decodedNotes.vaultNamesSearched)
        assertEquals(1, decodedNotes.hostIssues.size)
        assertEquals("offline02", decodedNotes.hostIssues[0].hostId)
    }

    // ---- 3. Safe Highlighted Snippet Parsing ----

    @Test
    fun snippetParserSplitsMarksAndHighlightsPlainNotesSafelyWithoutHtml() {
        val marked = GlobalSearchSnippetParser.parse(
            "Fixed <mark>OAuth</mark> refresh and <script>alert(1)</script> <MARK>cookie</MARK> path",
        )
        assertEquals(
            listOf(
                GlobalSearchSnippetSegment("Fixed ", false),
                GlobalSearchSnippetSegment("OAuth", true),
                GlobalSearchSnippetSegment(" refresh and <script>alert(1)</script> ", false),
                GlobalSearchSnippetSegment("cookie", true),
                GlobalSearchSnippetSegment(" path", false),
            ),
            marked,
        )

        val unclosed = GlobalSearchSnippetParser.parse("Hello <mark>unclosed")
        assertEquals(listOf(GlobalSearchSnippetSegment("Hello <mark>unclosed", false)), unclosed)

        val notesSegments = GlobalSearchSnippetParser.parse(
            snippet = "Project Nebula uses Compose Café search.",
            fallbackHighlightQuery = "nebula cafe",
        )
        assertEquals(listOf("Nebula", "Café"), notesSegments.filter { it.isHighlighted }.map { it.text })
        assertEquals(
            "Project Nebula uses Compose Café search.",
            notesSegments.joinToString("") { it.text },
        )
    }

    // ---- 4. OriginGuard, Redirect Refusal & Auth Checks ----

    @Test
    fun clientRefusesCrossOriginRedirectsAndMissingCookies() = runBlocking {
        val spyTransport = MockHeadlessTransport { _, _ ->
            fail("Transport must not be called when cookie is missing")
            jsonResponse(200, "{}")
        }
        val noCookieClient = NativeGlobalSearchClient(
            transport = spyTransport,
            cookieHeaderProvider = { null },
        )
        try {
            noCookieClient.searchTranscripts(standaloneProfile, "hello")
            fail("Expected Unauthorized")
        } catch (err: NativeGlobalSearchError) {
            assertEquals(NativeGlobalSearchError.Unauthorized, err)
        }
        assertTrue(spyTransport.requests.isEmpty())

        val redirectClient = NativeGlobalSearchClient(
            transport = MockHeadlessTransport { _, _ -> throw HeadlessClientError.CrossOriginRedirectRefused },
            cookieHeaderProvider = { "pa_session=ok" },
        )
        try {
            redirectClient.searchNotes(standaloneProfile, "hello")
            fail("Expected CrossOriginRedirectRefused")
        } catch (err: NativeGlobalSearchError) {
            assertEquals(NativeGlobalSearchError.CrossOriginRedirectRefused, err)
        }

        val notFoundClient = NativeGlobalSearchClient(
            transport = MockHeadlessTransport { _, _ -> jsonResponse(404, """{"error":{"message":"Not found"}}""") },
            cookieHeaderProvider = { "pa_session=ok" },
        )
        try {
            notFoundClient.searchTranscripts(standaloneProfile, "hello")
            fail("Expected Unsupported")
        } catch (err: NativeGlobalSearchError) {
            assertTrue("Unexpected error: $err", err is NativeGlobalSearchError.Unsupported)
        }
    }

    // ---- 5. Partial-Host & Partial-Source Failure Resilience ----

    @Test
    fun storePreservesHealthyResultsDuringPartialHostAndPartialSourceFailures() = runTest {
        val service = MockGlobalSearchService()
        service.onSearchTranscripts = { _, query, _ ->
            NativeGlobalSearchTranscriptResponse(
                query = query,
                hits = listOf(
                    NativeGlobalSearchTranscriptHit(
                        sourceKey = "claude:s1",
                        kind = "coding",
                        agent = "claude",
                        agentDisplayName = "Claude Code",
                        title = "Healthy Host Chat",
                        sessionId = "s1",
                        isLive = true,
                        turnIndex = 1,
                        snippet = "Matched <mark>phoenix</mark> pipeline",
                        hostId = "host-a",
                        hostLabel = "Host A",
                    ),
                ),
                hostIssues = listOf(
                    NativeGlobalSearchHostIssue(
                        kind = NativeGlobalSearchHostIssue.Kind.ERROR,
                        source = NativeGlobalSearchHostIssue.Source.TRANSCRIPTS,
                        hostId = "host-b",
                        hostLabel = "Host B",
                        message = "Host offline",
                    ),
                ),
            )
        }
        service.onSearchNotes = { _, _, _ ->
            throw NativeGlobalSearchError.NetworkError("Notes gateway timed out")
        }

        val store = NativeGlobalSearchStore(service = service, scope = backgroundScope, debounceMs = 0L)
        store.setQuery("phoenix")
        store.searchImmediately(hubProfile)

        val st = store.currentState
        assertFalse(st.isSearching)
        assertTrue(st.hasExecutedSearch)
        assertNull(st.errorMessage)
        assertEquals(1, st.transcriptHits.size)
        assertEquals("host-a", st.transcriptHits.first().hostId)
        assertTrue(st.noteHits.isEmpty())
        assertEquals(1, st.hostErrorIssues.size)
        assertEquals("host-b", st.hostErrorIssues.first().hostId)
        assertEquals(1, st.sourceWarnings.size)
        assertTrue(st.sourceWarnings[0].contains("Notes search unavailable"))

        // Scope `CHATS` only calls transcripts endpoint.
        store.setScope(NativeGlobalSearchScope.CHATS)
        store.searchImmediately(hubProfile)
        assertEquals(2, service.transcriptCallCount.get())
        assertEquals(1, service.notesCallCount.get())
    }

    // ---- 6. Debounce & Query Cancellation ----

    @Test
    fun storeDebouncesRapidTypingAndCancelsStaleSearch() = runTest {
        val service = MockGlobalSearchService()
        val store = NativeGlobalSearchStore(
            service = service,
            scope = backgroundScope,
            debounceMs = NativeGlobalSearchStore.DEFAULT_DEBOUNCE_MS,
        )

        store.updateQuery("a", standaloneProfile)
        advanceTimeBy(80L)
        store.updateQuery("al", standaloneProfile)
        advanceTimeBy(80L)
        store.updateQuery("alpha", standaloneProfile)
        advanceTimeBy(150L)
        assertEquals(0, service.transcriptCallCount.get())

        advanceTimeBy(100L)
        advanceUntilIdle()
        assertEquals(1, service.transcriptCallCount.get())
        assertEquals(1, service.notesCallCount.get())
        assertTrue("tx:alpha" in service.recordedQueries)
    }

    @Test
    fun storePreventsSlowStaleResponseFromOverwritingNewerQuery() = runBlocking {
        val testScope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        try {
            val service = MockGlobalSearchService()
            val slowStarted = CompletableDeferred<Unit>()
            val slowRelease = CompletableDeferred<Unit>()

            service.onSearchTranscripts = { _, query, _ ->
                if (query == "alpha") {
                    slowStarted.complete(Unit)
                    // Simulate a non-cancellable slow response completing after a newer query.
                    try {
                        slowRelease.await()
                    } catch (_: kotlinx.coroutines.CancellationException) {
                        throw kotlinx.coroutines.CancellationException("cancelled")
                    }
                    NativeGlobalSearchTranscriptResponse(
                        query = query,
                        hits = listOf(
                            NativeGlobalSearchTranscriptHit(
                                sourceKey = "stale",
                                kind = "coding",
                                agent = "claude",
                                agentDisplayName = "Claude",
                                title = "Stale Alpha Hit",
                                sessionId = "s-stale",
                                snippet = "stale",
                            ),
                        ),
                    )
                } else {
                    NativeGlobalSearchTranscriptResponse(
                        query = query,
                        hits = listOf(
                            NativeGlobalSearchTranscriptHit(
                                sourceKey = "fresh",
                                kind = "coding",
                                agent = "claude",
                                agentDisplayName = "Claude",
                                title = "Fresh Beta Hit",
                                sessionId = "s-fresh",
                                snippet = "fresh <mark>beta</mark>",
                            ),
                        ),
                    )
                }
            }

            val store = NativeGlobalSearchStore(service = service, scope = testScope, debounceMs = 10L)
            store.updateQuery("alpha", standaloneProfile)
            slowStarted.await()

            store.setQuery("beta")
            store.searchImmediately(standaloneProfile)

            slowRelease.complete(Unit)
            delay(40L)

            assertEquals(listOf("fresh"), store.currentState.transcriptHits.map { it.sourceKey })
            assertEquals("Fresh Beta Hit", store.currentState.transcriptHits.first().title)
        } finally {
            testScope.cancel()
        }
    }

    // ---- 7. App Lock, Logout, Server Switch & Delete Memory Wipes ----

    @Test
    fun appLockLogoutServerSwitchDeleteAnd401ImmediatelyWipeAllSearchMemory() = runTest {
        assertTrue(AppLockPolicy.allowsGlobalSearchPresentation(isLocked = false))
        assertTrue(AppLockPolicy.allowsGlobalSearchNetworkActivity(isLocked = false))
        assertFalse(AppLockPolicy.allowsGlobalSearchPresentation(isLocked = true))
        assertFalse(AppLockPolicy.allowsGlobalSearchNetworkActivity(isLocked = true))

        val service = MockGlobalSearchService()
        service.onSearchTranscripts = { _, query, _ ->
            NativeGlobalSearchTranscriptResponse(
                query = query,
                mode = NativeTranscriptSearchExecutionMode.KEYWORD,
                status = NativeTranscriptSearchStatus(
                    mode = NativeTranscriptSearchIndexMode.KEYWORD,
                    state = NativeTranscriptSearchState.IDLE,
                    sourceCount = 3,
                    chunkCount = 9,
                ),
                hits = listOf(
                    NativeGlobalSearchTranscriptHit(
                        sourceKey = "claude:1",
                        kind = "coding",
                        agent = "claude",
                        agentDisplayName = "Claude",
                        title = "Secret Production Chat",
                        sessionId = "s1",
                        snippet = "Sensitive <mark>token</mark> snippet",
                    ),
                ),
            )
        }
        service.onSearchNotes = { _, query, _ ->
            NativeGlobalSearchNotesResponse(
                query = query,
                vaultNamesSearched = listOf("Private Vault"),
                hits = listOf(
                    NativeGlobalSearchNoteHit(
                        vaultId = "v1",
                        vaultName = "Private Vault",
                        path = "secret.md",
                        snippet = "Private note excerpt",
                    ),
                ),
            )
        }

        val store = NativeGlobalSearchStore(service = service, scope = backgroundScope, debounceMs = 0L)
        store.seedKnownVaultNames(listOf("Private Vault"))
        store.setQuery("token")
        store.setAgentFilter(NativeGlobalSearchAgentFilter.CLAUDE)
        store.setDateWindow(NativeGlobalSearchDateWindow.DAYS_7)
        store.searchImmediately(standaloneProfile)

        assertEquals(1, store.currentState.transcriptHits.size)
        assertEquals(1, store.currentState.noteHits.size)
        assertNotNull(store.currentState.transcriptStatus)
        assertEquals(listOf("Private Vault"), store.currentState.discoveredVaultNames)

        // 1) App Lock immediately wipes everything and blocks network calls.
        val callsBeforeLock = service.transcriptCallCount.get() + service.notesCallCount.get()
        store.setLocked(true)
        assertEquals("", store.currentState.query)
        assertTrue(store.currentState.transcriptHits.isEmpty())
        assertTrue(store.currentState.noteHits.isEmpty())
        assertNull(store.currentState.transcriptStatus)
        assertTrue(store.currentState.discoveredVaultNames.isEmpty())
        assertEquals(NativeGlobalSearchAgentFilter.ALL, store.currentState.agentFilter)
        assertEquals(NativeGlobalSearchDateWindow.ANY, store.currentState.dateWindow)
        assertFalse(store.currentState.hasExecutedSearch)

        store.updateQuery("should-not-run", standaloneProfile)
        store.searchImmediately(standaloneProfile)
        store.refreshTranscriptStatus(standaloneProfile)
        assertEquals(callsBeforeLock, service.transcriptCallCount.get() + service.notesCallCount.get())
        assertEquals(0, service.statusCallCount.get())
        assertEquals("", store.currentState.query)

        // 2) Logout wipes everything.
        store.setLocked(false)
        store.setQuery("token")
        store.searchImmediately(standaloneProfile)
        assertEquals(1, store.currentState.transcriptHits.size)

        store.setAuthenticated(false)
        assertEquals("", store.currentState.query)
        assertTrue(store.currentState.transcriptHits.isEmpty())
        assertTrue(store.currentState.noteHits.isEmpty())
        assertTrue(store.currentState.requiresWebLogin)

        // 3) Server switch wipes everything.
        store.setAuthenticated(true)
        store.setQuery("token")
        store.searchImmediately(standaloneProfile)
        assertEquals(1, store.currentState.noteHits.size)
        store.handleServerSwitched()
        assertEquals("", store.currentState.query)
        assertTrue(store.currentState.transcriptHits.isEmpty())
        assertTrue(store.currentState.noteHits.isEmpty())

        // 4) Server delete wipes everything.
        store.setQuery("token")
        store.searchImmediately(standaloneProfile)
        assertEquals(1, store.currentState.transcriptHits.size)
        store.handleServerDeleted()
        assertEquals("", store.currentState.query)
        assertTrue(store.currentState.transcriptHits.isEmpty())
        assertTrue(store.currentState.noteHits.isEmpty())

        // 5) 401 unauthorized wipes + invokes `onUnauthorized`.
        var unauthorizedCalled = false
        store.onUnauthorized = { unauthorizedCalled = true }
        service.onSearchTranscripts = { _, _, _ -> throw NativeGlobalSearchError.Unauthorized }
        store.setQuery("token")
        store.searchImmediately(standaloneProfile)
        assertTrue(unauthorizedCalled)
        assertTrue(store.currentState.requiresWebLogin)
        assertEquals("", store.currentState.query)
        assertTrue(store.currentState.transcriptHits.isEmpty())
        assertTrue(store.currentState.noteHits.isEmpty())
    }

    // ---- 8. Hardware Shortcut & Command Palette Registration ----

    @Test
    fun hardwareKeyCatalogRegistersCtrlAndMetaShiftFBlockedWhileLocked() {
        val ctrlShiftF = HardwareKeyCatalog.match(
            HardwareKeyEventInput(HardwareKeyInput.Character("f"), ctrlPressed = true, shiftPressed = true),
            supportsMultiWindow = false,
            isLocked = false,
        )
        assertEquals("ctrl-shift-f", ctrlShiftF?.id)
        assertEquals(HardwareKeyAction.OpenGlobalSearch, ctrlShiftF?.action)
        assertEquals(HardwareKeyMenuGroup.NAVIGATION, ctrlShiftF?.menuGroup)

        val metaShiftF = HardwareKeyCatalog.match(
            HardwareKeyEventInput(HardwareKeyInput.Character("f"), metaPressed = true, shiftPressed = true),
            supportsMultiWindow = false,
            isLocked = false,
        )
        assertEquals(HardwareKeyAction.OpenGlobalSearch, metaShiftF?.action)

        // Plain Ctrl+F is NOT hijacked.
        assertNull(
            HardwareKeyCatalog.match(
                HardwareKeyEventInput(HardwareKeyInput.Character("f"), ctrlPressed = true),
                supportsMultiWindow = false,
                isLocked = false,
            ),
        )

        // Blocked while App Lock is active.
        assertNull(
            HardwareKeyCatalog.match(
                HardwareKeyEventInput(HardwareKeyInput.Character("f"), ctrlPressed = true, shiftPressed = true),
                supportsMultiWindow = true,
                isLocked = true,
            ),
        )

        assertEquals("global-search", CommandPaletteBuiltInAction.GLOBAL_SEARCH.wireValue)
        assertFalse(CommandPaletteBuiltInAction.GLOBAL_SEARCH.supportsOpenInNewWindow)
    }

    // ---- 9. Transcript Status Probe (Standalone & Hub Per-Host) ----

    @Test
    fun refreshTranscriptStatusQueriesStandaloneAndHubPerHostStatus() = runTest {
        val service = MockGlobalSearchService()
        service.onFetchStatus = { _, hostId ->
            if (hostId == "dev01") {
                NativeTranscriptSearchStatus(
                    mode = NativeTranscriptSearchIndexMode.KEYWORD,
                    state = NativeTranscriptSearchState.BACKFILLING,
                    sourceCount = 5,
                    chunkCount = 80,
                    backfill = NativeTranscriptSearchBackfillStatus(
                        pending = 3,
                        completed = 2,
                        failed = 0,
                        running = true,
                    ),
                )
            } else {
                NativeTranscriptSearchStatus(
                    mode = NativeTranscriptSearchIndexMode.EMBEDDINGS,
                    state = NativeTranscriptSearchState.IDLE,
                    sourceCount = 12,
                    chunkCount = 150,
                )
            }
        }

        val store = NativeGlobalSearchStore(service = service, scope = backgroundScope, debounceMs = 0L)
        store.refreshTranscriptStatus(standaloneProfile)
        assertEquals(12, store.currentState.transcriptStatus?.sourceCount)
        assertNull(store.currentState.transcriptStatus?.compactStatusNotice)

        // Hub without selected host clears status and skips network fetch.
        store.refreshTranscriptStatus(hubProfile, hostId = null)
        assertNull(store.currentState.transcriptStatus)
        assertEquals(1, service.statusCallCount.get())

        // Hub with selected host queries `/h/dev01/api/transcripts/search/status`.
        store.refreshTranscriptStatus(hubProfile, hostId = "dev01")
        assertEquals(2, service.statusCallCount.get())
        assertEquals(NativeTranscriptSearchState.BACKFILLING, store.currentState.transcriptStatus?.state)
        assertTrue(store.currentState.transcriptStatus?.compactStatusNotice?.contains("3 pending") == true)
    }

    // ---- 10. Chat Jump-to-Turn Resolution & Reopen Retention ----

    @Test
    fun chatJumpTargetResolverMatchesEventIdFirstThenTurnIndex() {
        val timeline = listOf(
            NativeChatTimelineItem.Message("u_1", NativeChatEntryRole.USER, "First question"),
            NativeChatTimelineItem.Message("t_1", NativeChatEntryRole.ASSISTANT, "First answer"),
            NativeChatTimelineItem.Message("u_2", NativeChatEntryRole.USER, "Second question"),
            NativeChatTimelineItem.ToolCall(NativeChatToolCallItem("tool-9", "Bash", "Run tests")),
            NativeChatTimelineItem.Message("t_2", NativeChatEntryRole.ASSISTANT, "Second answer"),
        )

        assertEquals(
            "msg:u_2",
            NativeChatStore.resolveJumpTargetTimelineItemId(
                timeline,
                NativeChatJumpTarget(standaloneProfile.id, "s1", turnIndex = 0, eventId = "2"),
            ),
        )
        assertEquals(
            "msg:t_2",
            NativeChatStore.resolveJumpTargetTimelineItemId(
                timeline,
                NativeChatJumpTarget(standaloneProfile.id, "s1", turnIndex = 0, eventId = "t_2"),
            ),
        )
        assertEquals(
            "tool:tool-9",
            NativeChatStore.resolveJumpTargetTimelineItemId(
                timeline,
                NativeChatJumpTarget(standaloneProfile.id, "s1", turnIndex = 0, eventId = "tool-9"),
            ),
        )
        assertEquals(
            "msg:u_2",
            NativeChatStore.resolveJumpTargetTimelineItemId(
                timeline,
                NativeChatJumpTarget(standaloneProfile.id, "s1", turnIndex = 1, eventId = "missing-id"),
            ),
        )
    }

    private open class StubChatService(
        private val history: List<NativeChatEvent>,
    ) : NativeChatService {
        override suspend fun fetchHistory(
            profile: ServerProfile,
            target: FastPathTargetSelection,
        ): List<NativeChatEvent> = history

        override suspend fun subscribePlannerEvents(
            profile: ServerProfile,
            chatId: String,
            hostId: String?,
            onEvent: (NativeChatEvent) -> Unit,
        ) {}

        override suspend fun sendPlannerMessage(
            profile: ServerProfile,
            chatId: String,
            hostId: String?,
            content: String,
            attachmentIds: List<String>,
            onEvent: (NativeChatEvent) -> Unit,
        ) {}

        override suspend fun queuePlannerMessage(
            profile: ServerProfile,
            chatId: String,
            hostId: String?,
            content: String,
            attachmentIds: List<String>,
        ): Int = 0

        override suspend fun resolvePlannerApproval(
            profile: ServerProfile,
            chatId: String,
            hostId: String?,
            approvalId: String,
            choice: NativeChatApprovalChoice,
            onEvent: (NativeChatEvent) -> Unit,
        ) {}

        override suspend fun interruptPlannerChat(profile: ServerProfile, chatId: String, hostId: String?) {}

        override suspend fun resolveSessionPermission(
            profile: ServerProfile,
            sessionId: String,
            hostId: String?,
            requestId: String,
            choice: NativeChatApprovalChoice,
        ) {}

        override suspend fun connectStructuredSession(
            profile: ServerProfile,
            sessionId: String,
            hostId: String?,
            afterSeq: Int?,
            epoch: String?,
            onFrame: (NativeStructuredWSFrame) -> Unit,
            onClosed: (NativeChatError?) -> Unit,
        ): NativeStructuredSessionSocket = throw NativeChatError.NetworkError("Unused")

        override suspend fun uploadAttachment(
            profile: ServerProfile,
            hostId: String?,
            fileName: String,
            mimeType: String,
            bytes: ByteArray,
        ): String = "att-1"

        override suspend fun markRead(profile: ServerProfile, target: FastPathTargetSelection) {}
    }

    @Test
    fun jumpToTurnPersistsAcrossDisconnectAndHighlightsOnReopen() = runTest {
        val history = listOf(
            NativeChatEvent.UserPrompt(id = "u_1", text = "First prompt"),
            NativeChatEvent.Text(id = "t_1", text = "First reply"),
            NativeChatEvent.UserPrompt(id = "u_2", text = "Second prompt"),
            NativeChatEvent.Text(id = "t_2", text = "Second reply matching search"),
        )
        val chatTarget = FastPathTargetSelection.Conversation(
            conversationId = "conv-reopen-1",
            hostId = null,
            title = "Reopen Test Chat",
            agentDisplayName = "Claude",
            cwd = "/srv/repo",
        )
        val chatStore = NativeChatStore(
            service = StubChatService(history),
            scope = backgroundScope,
        )

        // 1. Open chat once so timeline is populated.
        chatStore.open(target = chatTarget, profile = standaloneProfile)
        assertEquals(4, chatStore.currentState.timeline.size)
        assertNull(chatStore.currentState.highlightedTimelineItemId)

        // 2. Disconnect / leave chat screen — view is detached.
        chatStore.disconnectStreamsForDisappear(chatTarget.id)
        assertNull(chatStore.currentState.highlightedTimelineItemId)

        // 3. Request jump while detached — MUST remain pending until reopen.
        val tickBeforeJump = chatStore.currentState.jumpScrollTick
        chatStore.requestJumpToTurn(
            profileId = standaloneProfile.id,
            targetId = chatTarget.id,
            turnIndex = 1,
            eventId = "t_2",
        )
        assertNull(chatStore.currentState.highlightedTimelineItemId)
        assertEquals(tickBeforeJump, chatStore.currentState.jumpScrollTick)

        // 4. Reopen same chat — pending jump resolves and highlights `msg:t_2`.
        chatStore.open(target = chatTarget, profile = standaloneProfile)
        assertEquals("msg:t_2", chatStore.currentState.highlightedTimelineItemId)
        assertTrue(chatStore.currentState.jumpScrollTick > tickBeforeJump)

        // 5. While view is attached, another jump resolves immediately.
        val tickWhileLive = chatStore.currentState.jumpScrollTick
        chatStore.requestJumpToTurn(
            profileId = standaloneProfile.id,
            targetId = chatTarget.id,
            turnIndex = 0,
            eventId = "u_1",
        )
        assertEquals("msg:u_1", chatStore.currentState.highlightedTimelineItemId)
        assertEquals(tickWhileLive + 1L, chatStore.currentState.jumpScrollTick)

        // 6. Pending jump for a DIFFERENT target survives disconnecting the old chat.
        val otherTarget = FastPathTargetSelection.Conversation(
            conversationId = "conv-other-2",
            hostId = null,
            title = "Other Chat",
            agentDisplayName = "Claude",
            cwd = "/srv/repo",
        )
        chatStore.requestJumpToTurn(
            profileId = standaloneProfile.id,
            targetId = otherTarget.id,
            turnIndex = 1,
            eventId = "t_2",
        )
        chatStore.disconnectStreamsForDisappear(chatTarget.id)
        chatStore.open(target = otherTarget, profile = standaloneProfile)
        assertEquals("msg:t_2", chatStore.currentState.highlightedTimelineItemId)

        // 7. App Lock clears jump highlight and pending jumps.
        chatStore.setLocked(true)
        assertNull(chatStore.currentState.highlightedTimelineItemId)
    }

    @Test
    fun jumpToTurnSurvivesEmptyHttpHistoryAndHighlightsOnLiveSessionAttachedReplay() = runTest {
        var emittedOnFrame: ((NativeStructuredWSFrame) -> Unit)? = null
        val liveService = object : StubChatService(emptyList()) {
            override suspend fun connectStructuredSession(
                profile: ServerProfile,
                sessionId: String,
                hostId: String?,
                afterSeq: Int?,
                epoch: String?,
                onFrame: (NativeStructuredWSFrame) -> Unit,
                onClosed: (NativeChatError?) -> Unit,
            ): NativeStructuredSessionSocket {
                emittedOnFrame = onFrame
                return object : NativeStructuredSessionSocket {
                    override suspend fun sendPrompt(text: String, attachmentIds: List<String>) {}
                    override suspend fun sendInterrupt() {}
                    override fun close() {}
                }
            }
        }
        val liveTarget = FastPathTargetSelection.CodingSession(
            sessionId = "sess-live-1",
            hostId = null,
            title = "Live Claude Session",
            agentDisplayName = "Claude Code",
            cwd = "/srv/repo",
            isLive = true,
        )
        val chatStore = NativeChatStore(service = liveService, scope = backgroundScope)
        chatStore.requestJumpToTurn(
            profileId = standaloneProfile.id,
            targetId = liveTarget.id,
            turnIndex = 1,
            eventId = "ev-turn-2",
        )
        chatStore.open(target = liveTarget, profile = standaloneProfile)
        assertTrue(chatStore.currentState.timeline.isEmpty())
        assertNull(chatStore.currentState.highlightedTimelineItemId)

        // WS Attached frame delivers the live session's replay turns.
        requireNotNull(emittedOnFrame).invoke(
            NativeStructuredWSFrame.Attached(
                status = "running",
                busy = false,
                epoch = "ep-1",
                replayEvents = listOf(
                    SequencedNativeChatEvent(1, NativeChatEvent.UserPrompt(id = "u_1", text = "Turn 1")),
                    SequencedNativeChatEvent(2, NativeChatEvent.Text(id = "t_1", text = "Reply 1")),
                    SequencedNativeChatEvent(3, NativeChatEvent.UserPrompt(id = "u_ev-turn-2", text = "Turn 2")),
                    SequencedNativeChatEvent(4, NativeChatEvent.Text(id = "t_ev-turn-2", text = "Reply 2")),
                ),
                pendingPermissions = emptyList(),
            ),
        )
        assertEquals("msg:u_ev-turn-2", chatStore.currentState.highlightedTimelineItemId)
        assertTrue(chatStore.currentState.jumpScrollTick >= 1L)
    }

    @Test
    fun noteOpenRequestNonceIncrementsForRepeatedTapsAndObeysAppLock() {
        val stubNotes = object : NativeNotesService {
            override suspend fun fetchVaults(profile: ServerProfile, hostId: String?): List<NativeNoteVault> = emptyList()
            override suspend fun fetchVaultTree(profile: ServerProfile, vaultId: String, hostId: String?): NativeVaultTreeSnapshot =
                throw NativeNotesError.NotConfigured
            override suspend fun readNote(profile: ServerProfile, vaultId: String, vaultName: String?, path: String, hostId: String?): NativeNoteDocument =
                throw NativeNotesError.NotConfigured
            override suspend fun toggleTask(profile: ServerProfile, vaultId: String, path: String, line: Int, baseVersion: String, hostId: String?): NativeTaskToggleOutcome =
                NativeTaskToggleOutcome.Failed("unused")
            override suspend fun captureQuickBullet(profile: ServerProfile, vaultId: String, text: String, captureId: String, attachmentIds: List<String>, hostId: String?): NativeQuickAppendOutcome =
                NativeQuickAppendOutcome.Failed("unused")
            override suspend fun searchNotes(profile: ServerProfile, vaultId: String, query: String, hostId: String?): List<NativeNoteSearchResult> = emptyList()
        }
        val notesStore = NativeNotesBrowserStore(service = stubNotes)
        assertEquals(0L, notesStore.currentState.openNoteRequestNonce)

        notesStore.bumpOpenNoteRequestNonce()
        assertEquals(1L, notesStore.currentState.openNoteRequestNonce)

        notesStore.bumpOpenNoteRequestNonce()
        assertEquals(2L, notesStore.currentState.openNoteRequestNonce)

        notesStore.setLocked(true)
        assertEquals(0L, notesStore.currentState.openNoteRequestNonce)
        notesStore.bumpOpenNoteRequestNonce()
        assertEquals(0L, notesStore.currentState.openNoteRequestNonce)
    }

    // ---- 11. Rework: History Windowing, TurnFooter Reset, Highlight Auto-Clear, Skip-Approvals ----

    @Test
    fun chatHistoryWindowRequestEncodesAroundEventIdAndTurnIndex() {
        val window = NativeChatHistoryWindow(aroundEventId = "ev/old 1+2", aroundTurnIndex = 12)

        val standaloneSession = NativeChatRequestBuilder.sessionHistoryRequest(
            baseUrlString = standaloneProfile.urlString,
            hostId = null,
            sessionId = "sess-1",
            cookieHeader = "pa_session=tok",
            historyWindow = window,
        )
        assertNotNull(standaloneSession)
        assertEquals(
            "https://dev.example.com/api/sessions/sess-1/history?aroundEventId=ev%2Fold%201%2B2&aroundTurnIndex=12",
            standaloneSession!!.url,
        )

        val hubConversation = NativeChatRequestBuilder.conversationHistoryRequest(
            baseUrlString = hubProfile.urlString,
            hostId = "dev01",
            conversationId = "conv-9",
            cookieHeader = "pa_session=tok",
            historyWindow = window,
        )
        assertNotNull(hubConversation)
        assertEquals(
            "https://hub.example.com/h/dev01/api/conversations/conv-9/history?aroundEventId=ev%2Fold%201%2B2&aroundTurnIndex=12",
            hubConversation!!.url,
        )

        // Control chars and negative turn index are safely dropped.
        val invalidWindow = NativeChatHistoryWindow(aroundEventId = "bad\nid", aroundTurnIndex = -3)
        assertFalse(invalidWindow.hasParams)
        val plain = NativeChatRequestBuilder.sessionHistoryRequest(
            baseUrlString = standaloneProfile.urlString,
            hostId = null,
            sessionId = "sess-1",
            cookieHeader = "pa_session=tok",
            historyWindow = invalidWindow,
        )
        assertEquals("https://dev.example.com/api/sessions/sess-1/history", plain!!.url)
    }

    @Test
    fun chatTargetMetadataRequestsAndClientDecodeSkipApprovalsFlags() = runTest {
        val seenUrls = mutableListOf<String>()
        val transport = MockHeadlessTransport { request, _ ->
            seenUrls.add(request.url)
            when {
                request.url.endsWith("/api/sessions/sess-skip") -> HttpResponse(
                    200,
                    """{"id":"sess-skip","skipPermissionsEnabled":true}""".toByteArray(),
                )
                request.url.endsWith("/h/dev01/api/planner/chats/chat-skip") -> HttpResponse(
                    200,
                    """{"id":"chat-skip","skipToolApprovalsEnabled":true}""".toByteArray(),
                )
                request.url.endsWith("/api/sessions/sess-missing") -> HttpResponse(
                    404,
                    """{"error":{"message":"missing"}}""".toByteArray(),
                )
                else -> HttpResponse(401, ByteArray(0))
            }
        }
        val client = NativeChatClient(
            transport = transport,
            webSocketFactory = { _, _, _, _, _, _, _, _ ->
                throw NativeChatError.NetworkError("Unused")
            },
            cookieHeaderProvider = { "pa_session=tok" },
        )

        val sessionMeta = client.fetchTargetMetadata(
            profile = standaloneProfile,
            target = FastPathTargetSelection.CodingSession(
                sessionId = "sess-skip",
                hostId = null,
                title = "Skip Session",
                agentDisplayName = "Claude",
                cwd = "/srv/repo",
                isLive = true,
            ),
        )
        assertEquals(NativeChatTargetMetadata(skipApprovalsEnabled = true), sessionMeta)

        val plannerMeta = client.fetchTargetMetadata(
            profile = hubProfile,
            target = FastPathTargetSelection.PlannerChat(
                chatId = "chat-skip",
                hostId = "dev01",
                title = "Skip Planner",
                workspaceName = "Ops",
            ),
        )
        assertEquals(NativeChatTargetMetadata(skipApprovalsEnabled = true), plannerMeta)

        val missingMeta = client.fetchTargetMetadata(
            profile = standaloneProfile,
            target = FastPathTargetSelection.CodingSession(
                sessionId = "sess-missing",
                hostId = null,
                title = "Missing",
                agentDisplayName = "Claude",
                cwd = null,
                isLive = false,
            ),
        )
        assertNull(missingMeta)

        assertTrue(seenUrls.contains("https://dev.example.com/api/sessions/sess-skip"))
        assertTrue(seenUrls.contains("https://hub.example.com/h/dev01/api/planner/chats/chat-skip"))

        // WS Attached frame parses session.skipPermissionsEnabled.
        val attached = NativeStructuredWSFrame.parse(
            """{"type":"attached","session":{"status":"running","busy":false,"epoch":"ep1","skipPermissionsEnabled":true}}""",
        ) as NativeStructuredWSFrame.Attached
        assertEquals(true, attached.skipPermissionsEnabled)
    }

    @Test
    fun chatOpenSendsWindowParamsAndHighlightsOldHitOutsideDefaultWindow() = runTest {
        val capturedWindows = mutableListOf<NativeChatHistoryWindow?>()
        val tailWindow = (101..300).flatMap { i ->
            listOf(
                NativeChatEvent.UserPrompt(id = "u_$i", text = "Prompt $i"),
                NativeChatEvent.Text(id = "t_$i", text = "Reply $i"),
            )
        }
        assertEquals(NativeChatStore.SERVER_DEFAULT_HISTORY_WINDOW_EVENTS, tailWindow.size)

        val centeredOldWindow = (1..200).flatMap { i ->
            listOf(
                NativeChatEvent.UserPrompt(id = "u_$i", text = "Old prompt $i"),
                NativeChatEvent.Text(id = "t_$i", text = "Old reply $i"),
            )
        }
        assertEquals(NativeChatStore.SERVER_DEFAULT_HISTORY_WINDOW_EVENTS, centeredOldWindow.size)

        val service = object : StubChatService(emptyList()) {
            override suspend fun fetchHistory(
                profile: ServerProfile,
                target: FastPathTargetSelection,
                historyWindow: NativeChatHistoryWindow?,
            ): List<NativeChatEvent> {
                capturedWindows.add(historyWindow)
                return if (historyWindow?.normalizedEventId == "u_5") centeredOldWindow else tailWindow
            }
        }
        val target = FastPathTargetSelection.Conversation(
            conversationId = "conv-long-1",
            hostId = null,
            title = "Long Conversation",
            agentDisplayName = "Claude",
            cwd = "/srv/repo",
        )
        val chatStore = NativeChatStore(service = service, scope = backgroundScope)

        chatStore.requestJumpToTurn(
            profileId = standaloneProfile.id,
            targetId = target.id,
            turnIndex = 4,
            eventId = "u_5",
        )
        chatStore.open(target = target, profile = standaloneProfile)

        assertEquals(1, capturedWindows.size)
        assertEquals(NativeChatHistoryWindow(aroundEventId = "u_5", aroundTurnIndex = 4), capturedWindows.single())
        assertEquals("msg:u_5", chatStore.currentState.highlightedTimelineItemId)
    }

    @Test
    fun windowedTimelineDoesNotFallBackToAbsoluteTurnIndex() = runTest {
        val shortSlice = listOf(
            NativeChatTimelineItem.Message("u_200", NativeChatEntryRole.USER, "Late turn 200"),
            NativeChatTimelineItem.Message("t_200", NativeChatEntryRole.ASSISTANT, "Late reply 200"),
            NativeChatTimelineItem.Message("u_201", NativeChatEntryRole.USER, "Late turn 201"),
            NativeChatTimelineItem.Message("t_201", NativeChatEntryRole.ASSISTANT, "Late reply 201"),
        )
        // Missing eventId on a windowed slice MUST return null rather than highlighting turn 0/1.
        assertNull(
            NativeChatStore.resolveJumpTargetTimelineItemId(
                timeline = shortSlice,
                target = NativeChatJumpTarget(standaloneProfile.id, "s1", turnIndex = 1, eventId = "u_old_2"),
                isTimelineWindowed = true,
            ),
        )
        assertNull(
            NativeChatStore.resolveJumpTargetTimelineItemId(
                timeline = shortSlice,
                target = NativeChatJumpTarget(standaloneProfile.id, "s1", turnIndex = 0, eventId = null),
                isTimelineWindowed = true,
            ),
        )
        // Exact eventId match still succeeds on a windowed slice.
        assertEquals(
            "msg:u_201",
            NativeChatStore.resolveJumpTargetTimelineItemId(
                timeline = shortSlice,
                target = NativeChatJumpTarget(standaloneProfile.id, "s1", turnIndex = 50, eventId = "u_201"),
                isTimelineWindowed = true,
            ),
        )

        // End-to-end: 400-event server tail without the target eventId does NOT highlight a wrong turn.
        val tailWindow = (101..300).flatMap { i ->
            listOf(
                NativeChatEvent.UserPrompt(id = "u_$i", text = "Prompt $i"),
                NativeChatEvent.Text(id = "t_$i", text = "Reply $i"),
            )
        }
        val target = FastPathTargetSelection.Conversation(
            conversationId = "conv-window-miss",
            hostId = null,
            title = "Window Miss",
            agentDisplayName = "Claude",
            cwd = "/srv/repo",
        )
        val chatStore = NativeChatStore(
            service = StubChatService(tailWindow),
            scope = backgroundScope,
        )
        chatStore.requestJumpToTurn(
            profileId = standaloneProfile.id,
            targetId = target.id,
            turnIndex = 2,
            eventId = "u_deleted",
        )
        chatStore.open(target = target, profile = standaloneProfile)
        assertNull(chatStore.currentState.highlightedTimelineItemId)

        // Truncated WS Attached replay also suppresses index fallback.
        var emittedOnFrame: ((NativeStructuredWSFrame) -> Unit)? = null
        val liveService = object : StubChatService(emptyList()) {
            override suspend fun connectStructuredSession(
                profile: ServerProfile,
                sessionId: String,
                hostId: String?,
                afterSeq: Int?,
                epoch: String?,
                onFrame: (NativeStructuredWSFrame) -> Unit,
                onClosed: (NativeChatError?) -> Unit,
            ): NativeStructuredSessionSocket {
                emittedOnFrame = onFrame
                return object : NativeStructuredSessionSocket {
                    override suspend fun sendPrompt(text: String, attachmentIds: List<String>) {}
                    override suspend fun sendInterrupt() {}
                    override fun close() {}
                }
            }
        }
        val liveTarget = FastPathTargetSelection.CodingSession(
            sessionId = "sess-trunc-1",
            hostId = null,
            title = "Truncated Replay Session",
            agentDisplayName = "Claude",
            cwd = "/srv/repo",
            isLive = true,
        )
        val liveStore = NativeChatStore(service = liveService, scope = backgroundScope)
        liveStore.requestJumpToTurn(
            profileId = standaloneProfile.id,
            targetId = liveTarget.id,
            turnIndex = 0,
            eventId = "u_old_dropped",
        )
        liveStore.open(target = liveTarget, profile = standaloneProfile)
        requireNotNull(emittedOnFrame).invoke(
            NativeStructuredWSFrame.Attached(
                status = "running",
                busy = false,
                epoch = "ep-1",
                replayEvents = listOf(
                    SequencedNativeChatEvent(100, NativeChatEvent.UserPrompt(id = "u_100", text = "Recent turn")),
                    SequencedNativeChatEvent(101, NativeChatEvent.Text(id = "t_100", text = "Recent reply")),
                ),
                pendingPermissions = emptyList(),
                replayTruncated = true,
            ),
        )
        assertNull(liveStore.currentState.highlightedTimelineItemId)
    }

    @Test
    fun attachedChatRefetchesWindowedHistoryWhenJumpEventMissingFromCurrentTimeline() = runTest {
        val capturedWindows = mutableListOf<NativeChatHistoryWindow?>()
        val recentHistory = listOf(
            NativeChatEvent.UserPrompt(id = "u_200", text = "Recent question"),
            NativeChatEvent.Text(id = "t_200", text = "Recent answer"),
        )
        val oldWindowHistory = listOf(
            NativeChatEvent.UserPrompt(id = "u_5", text = "Old question 5"),
            NativeChatEvent.Text(id = "t_5", text = "Old answer 5"),
            NativeChatEvent.UserPrompt(id = "u_6", text = "Old question 6"),
            NativeChatEvent.Text(id = "t_6", text = "Old answer 6"),
        )
        val service = object : StubChatService(emptyList()) {
            override suspend fun fetchHistory(
                profile: ServerProfile,
                target: FastPathTargetSelection,
                historyWindow: NativeChatHistoryWindow?,
            ): List<NativeChatEvent> {
                capturedWindows.add(historyWindow)
                return if (historyWindow?.normalizedEventId == "t_5") oldWindowHistory else recentHistory
            }
        }
        val target = FastPathTargetSelection.Conversation(
            conversationId = "conv-attached-refetch",
            hostId = null,
            title = "Already Attached Chat",
            agentDisplayName = "Claude",
            cwd = "/srv/repo",
        )
        val chatStore = NativeChatStore(service = service, scope = backgroundScope)

        // Open normally first (no jump target) — loads recent window.
        chatStore.open(target = target, profile = standaloneProfile)
        assertEquals(1, capturedWindows.size)
        assertNull(capturedWindows[0])
        assertEquals(2, chatStore.currentState.timeline.size)

        // Jump to an older event absent from the loaded timeline while chat is still attached.
        chatStore.requestJumpToTurn(
            profileId = standaloneProfile.id,
            targetId = target.id,
            turnIndex = 0,
            eventId = "t_5",
        )
        runCurrent()

        assertEquals(2, capturedWindows.size)
        assertEquals(NativeChatHistoryWindow(aroundEventId = "t_5", aroundTurnIndex = 0), capturedWindows[1])
        assertEquals("msg:t_5", chatStore.currentState.highlightedTimelineItemId)
        assertTrue(chatStore.currentState.timeline.any { it.stableId == "msg:t_5" })
    }

    @Test
    fun jumpTargetResolverResetsInTurnOnTurnFooter() {
        val timeline = listOf(
            NativeChatTimelineItem.Message("u_1", NativeChatEntryRole.USER, "Initial prompt"),
            NativeChatTimelineItem.Message("t_1", NativeChatEntryRole.ASSISTANT, "First reply"),
            NativeChatTimelineItem.TurnFooter("f_1", NativeChatTurnStats(durationMs = 1200)),
            NativeChatTimelineItem.Message("t_auto_2", NativeChatEntryRole.ASSISTANT, "Autonomous turn 2"),
            NativeChatTimelineItem.TurnFooter("f_2", NativeChatTurnStats(durationMs = 800)),
            NativeChatTimelineItem.ToolCall(NativeChatToolCallItem("tool_auto_3", "Bash", "Run check")),
        )

        assertEquals(
            "msg:u_1",
            NativeChatStore.resolveJumpTargetTimelineItemId(
                timeline,
                NativeChatJumpTarget(standaloneProfile.id, "s1", turnIndex = 0, eventId = null),
            ),
        )
        assertEquals(
            "msg:t_auto_2",
            NativeChatStore.resolveJumpTargetTimelineItemId(
                timeline,
                NativeChatJumpTarget(standaloneProfile.id, "s1", turnIndex = 1, eventId = null),
            ),
        )
        assertEquals(
            "tool:tool_auto_3",
            NativeChatStore.resolveJumpTargetTimelineItemId(
                timeline,
                NativeChatJumpTarget(standaloneProfile.id, "s1", turnIndex = 2, eventId = null),
            ),
        )
        assertNull(
            NativeChatStore.resolveJumpTargetTimelineItemId(
                timeline,
                NativeChatJumpTarget(standaloneProfile.id, "s1", turnIndex = 5, eventId = null),
            ),
        )
    }

    @Test
    fun jumpHighlightClearsAfterDelayOnSendAndExplicitly() = runTest {
        val history = listOf(
            NativeChatEvent.UserPrompt(id = "u_1", text = "First prompt"),
            NativeChatEvent.Text(id = "t_1", text = "First answer"),
        )
        val plannerTarget = FastPathTargetSelection.PlannerChat(
            chatId = "chat-highlight-1",
            hostId = null,
            title = "Highlight Clear Chat",
            workspaceName = "Ops",
        )
        val chatStore = NativeChatStore(
            service = StubChatService(history),
            scope = backgroundScope,
            jumpHighlightDurationMs = 3_000L,
        )

        // 1. Auto-clears after jumpHighlightDurationMs delay so auto-scroll resumes.
        chatStore.requestJumpToTurn(
            profileId = standaloneProfile.id,
            targetId = plannerTarget.id,
            turnIndex = 0,
            eventId = "t_1",
        )
        chatStore.open(target = plannerTarget, profile = standaloneProfile)
        assertEquals("msg:t_1", chatStore.currentState.highlightedTimelineItemId)

        advanceTimeBy(2_999L)
        runCurrent()
        assertEquals("msg:t_1", chatStore.currentState.highlightedTimelineItemId)

        advanceTimeBy(1L)
        runCurrent()
        assertNull(chatStore.currentState.highlightedTimelineItemId)

        // 2. Clears immediately when the user sends a message.
        chatStore.requestJumpToTurn(
            profileId = standaloneProfile.id,
            targetId = plannerTarget.id,
            turnIndex = 0,
            eventId = "u_1",
        )
        assertEquals("msg:u_1", chatStore.currentState.highlightedTimelineItemId)
        chatStore.updateDraftText("Follow-up question")
        chatStore.sendDraft(standaloneProfile)
        assertNull(chatStore.currentState.highlightedTimelineItemId)

        // 3. Clears immediately on explicit clearJumpHighlight() (e.g. user scroll gesture).
        chatStore.requestJumpToTurn(
            profileId = standaloneProfile.id,
            targetId = plannerTarget.id,
            turnIndex = 0,
            eventId = "t_1",
        )
        assertEquals("msg:t_1", chatStore.currentState.highlightedTimelineItemId)
        chatStore.clearJumpHighlight()
        assertNull(chatStore.currentState.highlightedTimelineItemId)
    }

    @Test
    fun skipApprovalsMetadataPropagatesToChatStateForSearchOpenedSessionsAndPlannerChats() = runTest {
        // Search hit defaults to skip=false, but can also accept known flag on frame 0.
        val codingHit = NativeGlobalSearchTranscriptHit(
            sourceKey = "session:sess-skip-1",
            kind = "coding",
            agent = "claude",
            agentDisplayName = "Claude Code",
            title = "Dangerous Session",
            sessionId = "sess-skip-1",
            isLive = true,
            snippet = "running tests",
        )
        val frame0SkipTarget = codingHit.resolveNativeTarget(skipApprovalsEnabled = true)
            as FastPathTargetSelection.CodingSession
        assertTrue(frame0SkipTarget.skipPermissionsEnabled)

        val defaultTarget = codingHit.resolveNativeTarget() as FastPathTargetSelection.CodingSession
        assertFalse(defaultTarget.skipPermissionsEnabled)

        var emittedOnFrame: ((NativeStructuredWSFrame) -> Unit)? = null
        val metadataByTargetId = mutableMapOf<String, NativeChatTargetMetadata?>(
            defaultTarget.id to NativeChatTargetMetadata(skipApprovalsEnabled = true),
        )
        val service = object : StubChatService(
            listOf(NativeChatEvent.UserPrompt(id = "u_1", text = "Hello")),
        ) {
            override suspend fun fetchTargetMetadata(
                profile: ServerProfile,
                target: FastPathTargetSelection,
            ): NativeChatTargetMetadata? = metadataByTargetId[target.id]

            override suspend fun connectStructuredSession(
                profile: ServerProfile,
                sessionId: String,
                hostId: String?,
                afterSeq: Int?,
                epoch: String?,
                onFrame: (NativeStructuredWSFrame) -> Unit,
                onClosed: (NativeChatError?) -> Unit,
            ): NativeStructuredSessionSocket {
                emittedOnFrame = onFrame
                return object : NativeStructuredSessionSocket {
                    override suspend fun sendPrompt(text: String, attachmentIds: List<String>) {}
                    override suspend fun sendInterrupt() {}
                    override fun close() {}
                }
            }
        }
        val chatStore = NativeChatStore(service = service, scope = backgroundScope)

        // 1. CodingSession opened from search with flag=false populates skipApprovalsEnabled=true from metadata.
        chatStore.open(target = defaultTarget, profile = standaloneProfile)
        assertTrue(chatStore.currentState.skipApprovalsEnabled)
        assertTrue((chatStore.currentState.target as FastPathTargetSelection.CodingSession).skipPermissionsEnabled)

        // 2. PlannerChat opened from search with flag=false populates skipApprovalsEnabled=true from metadata.
        val plannerHit = NativeGlobalSearchTranscriptHit(
            sourceKey = "planner:chat-skip-2",
            kind = "planner",
            agent = "pocket",
            agentDisplayName = "Pocket Agent",
            title = "Auto Planner",
            plannerChatId = "chat-skip-2",
            snippet = "deploying",
        )
        val plannerTarget = plannerHit.resolveNativeTarget() as FastPathTargetSelection.PlannerChat
        assertFalse(plannerTarget.skipToolApprovalsEnabled)
        metadataByTargetId[plannerTarget.id] = NativeChatTargetMetadata(skipApprovalsEnabled = true)

        chatStore.open(target = plannerTarget, profile = standaloneProfile)
        assertTrue(chatStore.currentState.skipApprovalsEnabled)
        assertTrue((chatStore.currentState.target as FastPathTargetSelection.PlannerChat).skipToolApprovalsEnabled)

        // 3. Even if HTTP metadata returns null, WS Attached frame populates skipApprovalsEnabled=true.
        val wsOnlyTarget = FastPathTargetSelection.CodingSession(
            sessionId = "sess-ws-skip",
            hostId = null,
            title = "WS Skip Session",
            agentDisplayName = "Claude",
            cwd = "/srv/repo",
            isLive = true,
            skipPermissionsEnabled = false,
        )
        metadataByTargetId[wsOnlyTarget.id] = null
        chatStore.open(target = wsOnlyTarget, profile = standaloneProfile)
        assertFalse(chatStore.currentState.skipApprovalsEnabled)
        requireNotNull(emittedOnFrame).invoke(
            NativeStructuredWSFrame.Attached(
                status = "running",
                busy = false,
                epoch = "ep-ws",
                replayEvents = emptyList(),
                pendingPermissions = emptyList(),
                skipPermissionsEnabled = true,
            ),
        )
        assertTrue(chatStore.currentState.skipApprovalsEnabled)
        assertTrue((chatStore.currentState.target as FastPathTargetSelection.CodingSession).skipPermissionsEnabled)

        // 4. Switching to a normal non-skip session resets skipApprovalsEnabled to false.
        val safeTarget = FastPathTargetSelection.CodingSession(
            sessionId = "sess-safe",
            hostId = null,
            title = "Safe Session",
            agentDisplayName = "Claude",
            cwd = "/srv/repo",
            isLive = false,
            skipPermissionsEnabled = false,
        )
        metadataByTargetId[safeTarget.id] = NativeChatTargetMetadata(skipApprovalsEnabled = false)
        chatStore.open(target = safeTarget, profile = standaloneProfile)
        assertFalse(chatStore.currentState.skipApprovalsEnabled)
    }
}
