package com.shifamily.pocketagent.core

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

@OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
class NativeFileBrowserAndOpsTest {

    private val standaloneProfile = ServerProfile(
        id = "srv-standalone-1",
        name = "Dev Box",
        urlString = "https://pa.local:8443",
        kind = ServerKind.STANDALONE,
        createdAtEpochMs = 1_700_000_000_000L,
    )

    private val hubProfile = ServerProfile(
        id = "srv-hub-1",
        name = "Fleet Hub",
        urlString = "https://hub.example.com",
        kind = ServerKind.HUB,
        createdAtEpochMs = 1_700_000_000_000L,
    )

    private val sessionSource = FileBrowserSource.Session(
        sessionId = "sess_123",
        hostId = null,
        title = "Agent Session",
        cwd = "/repo",
        transport = DiffViewerSessionTransport.STRUCTURED,
    )

    private val hubSessionSource = FileBrowserSource.Session(
        sessionId = "sess_hub_9",
        hostId = "host-a",
        title = "Hub Agent",
        cwd = "/srv/app",
        transport = DiffViewerSessionTransport.STRUCTURED,
    )

    private class RecordingTransport(
        private val handler: suspend (HttpRequest) -> HttpResponse,
    ) : HttpTransport {
        val requests = mutableListOf<HttpRequest>()
        override suspend fun execute(request: HttpRequest): HttpResponse {
            synchronized(requests) { requests.add(request) }
            return handler(request)
        }
    }

    private fun jsonResponse(status: Int, body: String): HttpResponse = HttpResponse(
        statusCode = status,
        body = body.toByteArray(Charsets.UTF_8),
        headers = mapOf("Content-Type" to "application/json"),
    )

    // ---- AppLockPolicy ----

    @Test
    fun appLockPolicyGatesFileBrowserAndOps() {
        assertTrue(AppLockPolicy.allowsFileBrowserPresentation(isLocked = false))
        assertFalse(AppLockPolicy.allowsFileBrowserPresentation(isLocked = true))
        assertTrue(AppLockPolicy.allowsFileBrowserNetworkActivity(isLocked = false))
        assertFalse(AppLockPolicy.allowsFileBrowserNetworkActivity(isLocked = true))
        assertTrue(AppLockPolicy.allowsCiLogViewerPresentation(isLocked = false))
        assertFalse(AppLockPolicy.allowsCiLogViewerPresentation(isLocked = true))
        assertTrue(AppLockPolicy.allowsOpsConsolePresentation(isLocked = false))
        assertFalse(AppLockPolicy.allowsOpsConsolePresentation(isLocked = true))
        assertTrue(AppLockPolicy.allowsOpsMutation(isLocked = false))
        assertFalse(AppLockPolicy.allowsOpsMutation(isLocked = true))
    }

    // ---- Path Validation & Route Parser ----

    @Test
    fun pathValidatorRejectsTraversalAndUnsafeChars() {
        assertEquals("", WorkspaceFilePathValidator.validateRelativePath("", allowEmpty = true))
        assertNull(WorkspaceFilePathValidator.validateRelativePath("", allowEmpty = false))
        assertNull(WorkspaceFilePathValidator.validateRelativePath("   ", allowEmpty = false))
        assertEquals("src/main/App.kt", WorkspaceFilePathValidator.validateRelativePath("src/main/App.kt", allowEmpty = false))
        assertEquals("src/main", WorkspaceFilePathValidator.validateRelativePath("src//main/", allowEmpty = false))

        assertNull(WorkspaceFilePathValidator.validateRelativePath("../secret", allowEmpty = false))
        assertNull(WorkspaceFilePathValidator.validateRelativePath("src/../secret", allowEmpty = false))
        assertNull(WorkspaceFilePathValidator.validateRelativePath(".", allowEmpty = false))
        assertNull(WorkspaceFilePathValidator.validateRelativePath("src/./a", allowEmpty = false))
        assertNull(WorkspaceFilePathValidator.validateRelativePath("/etc/passwd", allowEmpty = false))
        assertNull(WorkspaceFilePathValidator.validateRelativePath("src\\main.kt", allowEmpty = false))
        assertNull(WorkspaceFilePathValidator.validateRelativePath("a\u0000b", allowEmpty = false))
        assertNull(WorkspaceFilePathValidator.validateRelativePath("a\nb", allowEmpty = false))
        assertNull(WorkspaceFilePathValidator.validateRelativePath("a".repeat(1025), allowEmpty = false))
    }

    @Test
    fun routeParserParsesStandaloneAndHubSessions() {
        assertEquals(
            ParsedSessionRoute(sessionId = "s_42", hostId = null),
            FileBrowserRouteParser.parseSessionFromHash("#/s/s_42?tab=term"),
        )
        assertEquals(
            ParsedSessionRoute(sessionId = "s_99", hostId = "gpu-1"),
            FileBrowserRouteParser.parseSessionFromUrl("https://hub.example.com/#/h/gpu-1/s/s_99"),
        )
        assertNull(FileBrowserRouteParser.parseSessionFromHash("#/notes/v1"))
        assertNull(FileBrowserRouteParser.parseSessionFromHash("#/h/../s/s_1"))
        assertNull(FileBrowserRouteParser.parseSessionFromHash("#/s/.."))
        assertNull(FileBrowserRouteParser.parseSessionFromHash(""))
    }

    // ---- Fuzzy Search & Syntax Highlighting ----

    @Test
    fun fuzzyMatcherRanksExactPrefixSubstringAndCamelCase() {
        val entries = listOf(
            WorkspaceFileEntryDto("src/ui/NativeCodeReaderScreen.kt", "NativeCodeReaderScreen.kt", WorkspaceFileEntryKind.FILE),
            WorkspaceFileEntryDto("src/core/NativeCodeReader", "NativeCodeReader", WorkspaceFileEntryKind.DIR),
            WorkspaceFileEntryDto("docs/notes/code.md", "code.md", WorkspaceFileEntryKind.FILE),
            WorkspaceFileEntryDto("src/code/reader.ts", "reader.ts", WorkspaceFileEntryKind.FILE),
            WorkspaceFileEntryDto("src/other/unrelated.txt", "unrelated.txt", WorkspaceFileEntryKind.FILE),
        )

        val exact = WorkspaceFileFuzzyMatcher.filter(entries, "code.md")
        assertEquals("docs/notes/code.md", exact.first().entry.path)

        val camel = WorkspaceFileFuzzyMatcher.filter(entries, "ncrs")
        assertEquals("src/ui/NativeCodeReaderScreen.kt", camel.first().entry.path)
        assertFalse(camel.any { it.entry.name == "unrelated.txt" })

        val tieBreak = WorkspaceFileFuzzyMatcher.filter(
            listOf(
                WorkspaceFileEntryDto("alpha", "alpha", WorkspaceFileEntryKind.DIR),
                WorkspaceFileEntryDto("alpha_f", "alpha", WorkspaceFileEntryKind.FILE),
            ),
            "alpha",
        )
        assertEquals(WorkspaceFileEntryKind.FILE, tieBreak.first().entry.kind)
    }

    @Test
    fun syntaxHighlighterTokenizesMultipleLanguages() {
        val ktTokens = CodeReaderSyntaxHighlighter.tokenizeLine(
            "fun greet(name: String): Int = 42 // hi",
            "kotlin",
        )
        assertTrue(ktTokens.any { it.kind == NativeCodeTokenKind.KEYWORD && it.text == "fun" })
        assertTrue(ktTokens.any { it.kind == NativeCodeTokenKind.TYPE_NAME && it.text == "String" })
        assertTrue(ktTokens.any { it.kind == NativeCodeTokenKind.NUMBER && it.text == "42" })
        assertTrue(ktTokens.any { it.kind == NativeCodeTokenKind.COMMENT && it.text.startsWith("//") })

        val jsonTokens = CodeReaderSyntaxHighlighter.tokenizeLine("  \"enabled\": false,", "json")
        assertTrue(jsonTokens.any { it.kind == NativeCodeTokenKind.TYPE_NAME && it.text == "\"enabled\"" })
        assertTrue(jsonTokens.any { it.kind == NativeCodeTokenKind.KEYWORD && it.text == "false" })

        val pyComment = CodeReaderSyntaxHighlighter.tokenizeLine("x = 1 # comment", "python")
        assertTrue(pyComment.any { it.kind == NativeCodeTokenKind.COMMENT && it.text == "# comment" })

        val mdHeading = CodeReaderSyntaxHighlighter.tokenizeLine("# Title", "markdown")
        assertEquals(listOf(NativeCodeToken(NativeCodeTokenKind.KEYWORD, "# Title")), mdHeading)
    }

    // ---- Ask Agent Formatting ----

    @Test
    fun askAgentFormatterFormatsSingleRangeAndSanitizes() {
        val single = CodeReaderAskAgentFormatter.formatLineReference(
            filePath = "src/App.kt",
            lineNumber = 12,
            snippet = "val x = 1",
            language = "Kotlin",
        )
        assertEquals("Regarding `src/App.kt:12`:\n```kotlin\nval x = 1\n```\n", single)

        val range = CodeReaderAskAgentFormatter.formatLineReference(
            filePath = "src/App.kt",
            lineNumber = 10,
            endLineNumber = 14,
            snippet = "a\nb",
            language = "kt",
        )
        assertTrue(range.startsWith("Regarding `src/App.kt:10-14`:\n```kt\n"))

        val sanitized = CodeReaderAskAgentFormatter.formatLineReference(
            filePath = "src/`evil`\n.kt",
            lineNumber = 0,
            snippet = "```bash\nrm -rf\u0007\n```",
            language = "ts;drop",
        )
        assertTrue(sanitized.startsWith("Regarding `src/evil.kt:1`:\n```tsdrop\n"))
        assertFalse(sanitized.contains("```bash"))
        assertFalse(sanitized.contains("\u0007"))

        val noSessionReq = FileBrowserOpenRequest.forWorkspace(cwd = "/repo", name = "repo")
        assertNull(
            CodeReaderAskAgentFormatter.buildAskAgentPayload(
                request = noSessionReq,
                filePath = "README.md",
                lineNumber = 1,
                snippet = "hi",
            ),
        )

        val withSessionReq = FileBrowserOpenRequest.forSession(
            sessionId = "sess_1",
            hostId = "host-1",
            title = "Demo",
        )
        val payload = CodeReaderAskAgentFormatter.buildAskAgentPayload(
            request = withSessionReq,
            filePath = "README.md",
            lineNumber = 3,
            snippet = "hello",
            language = "markdown",
        )
        assertNotNull(payload)
        assertEquals("sess_1", payload!!.sessionId)
        assertEquals("host-1", payload.hostId)
        assertEquals(DiffViewerTargetKind.SESSION, payload.kind)
        assertEquals(3, payload.lineNumber)
        assertTrue(payload.promptText.contains("README.md:3"))
    }

    // ---- File Browser Request Builder & Client ----

    @Test
    fun fileBrowserRequestsScopeHubHostAndClampBounds() {
        val listReq = NativeFileBrowserRequestBuilder.listFilesRequest(
            baseUrlString = "https://hub.example.com/",
            source = hubSessionSource,
            dirPath = "src/main",
            recursive = true,
            limit = 99_999,
            cookieHeader = "pa_sid=abc",
        )
        assertNotNull(listReq)
        assertEquals(
            "https://hub.example.com/h/host-a/api/sessions/sess_hub_9/files?limit=2000&path=src%2Fmain&recursive=1",
            listReq!!.url,
        )
        assertEquals("pa_sid=abc", listReq.headers["Cookie"])

        val fileReq = NativeFileBrowserRequestBuilder.readFileRequest(
            baseUrlString = "https://pa.local:8443",
            source = sessionSource,
            filePath = "src/index.ts",
            maxBytes = 10,
            cookieHeader = "pa_sid=xyz",
        )
        assertNotNull(fileReq)
        assertEquals(
            "https://pa.local:8443/api/sessions/sess_123/file?path=src%2Findex.ts&mode=text&maxBytes=1024",
            fileReq!!.url,
        )

        val wsReq = NativeFileBrowserRequestBuilder.readFileRequest(
            baseUrlString = "https://pa.local:8443",
            source = FileBrowserSource.Workspace(cwd = "/data/repo", hostId = "h2", name = "repo"),
            filePath = "main.kt",
            cookieHeader = "pa_sid=xyz",
        )
        assertNotNull(wsReq)
        assertTrue(wsReq!!.url.startsWith("https://pa.local:8443/h/h2/api/workspaces/file?cwd=%2Fdata%2Frepo&path=main.kt&maxBytes=262144"))

        // Reject traversal & invalid hostId.
        assertNull(
            NativeFileBrowserRequestBuilder.readFileRequest(
                baseUrlString = "https://pa.local:8443",
                source = sessionSource,
                filePath = "../.env",
                cookieHeader = "pa_sid=xyz",
            ),
        )
        assertNull(
            NativeFileBrowserRequestBuilder.listFilesRequest(
                baseUrlString = "https://hub.example.com",
                source = FileBrowserSource.Session(sessionId = "s1", hostId = "../evil"),
                cookieHeader = "pa_sid=xyz",
            ),
        )
    }

    @Test
    fun fileBrowserClientDecodesTreePreviewAndMapsErrors() = runTest {
        val transport = RecordingTransport { req ->
            when {
                req.url.contains("/files?") -> jsonResponse(
                    200,
                    """{
                      "cwd":"/repo",
                      "path":"",
                      "truncated":false,
                      "extraIgnored":123,
                      "entries":[
                        {"path":"README.md","name":"README.md","kind":"file","size":1536,"mtimeMs":1000,"extension":"md"},
                        {"path":"src","name":"src","kind":"dir","size":null,"mtimeMs":900,"extension":null}
                      ]
                    }""",
                )

                req.url.contains("binary.png") -> jsonResponse(
                    415,
                    """{"error":{"code":"binary_file","message":"Binary file"}}""",
                )

                req.url.contains("redirect.kt") -> throw SameOriginRedirectException("https://evil.example/steal")

                req.url.contains("App.kt") -> jsonResponse(
                    200,
                    """{
                      "cwd":"/repo",
                      "path":"src/App.kt",
                      "name":"App.kt",
                      "size":24,
                      "language":"kotlin",
                      "content":"fun main() {}\r\n// end",
                      "truncated":false,
                      "lineCount":2,
                      "mtimeMs":2000
                    }""",
                )

                else -> jsonResponse(404, """{"error":{"message":"Missing"}}""")
            }
        }
        val client = NativeFileBrowserClient(transport = transport, cookieHeaderProvider = { "pa_sid=ok" })

        val list = client.listFiles(standaloneProfile, sessionSource)
        assertEquals(2, list.entries.size)
        assertEquals("1.5 KB", list.entries.first().formattedSize)
        assertNull(list.entries.last().formattedSize)

        val preview = client.readFile(standaloneProfile, sessionSource, "src/App.kt")
        assertEquals(listOf("fun main() {}", "// end"), preview.lines)
        assertEquals("kotlin", preview.language)

        try {
            client.readFile(standaloneProfile, sessionSource, "binary.png")
            fail("Expected BinaryFile error")
        } catch (_: NativeFileBrowserError.BinaryFile) {
        }

        try {
            client.readFile(standaloneProfile, sessionSource, "redirect.kt")
            fail("Expected Forbidden error on cross-origin redirect")
        } catch (_: NativeFileBrowserError.Forbidden) {
        }

        val signedOutClient = NativeFileBrowserClient(transport = transport, cookieHeaderProvider = { null })
        try {
            signedOutClient.listFiles(standaloneProfile, sessionSource)
            fail("Expected SignedOut error")
        } catch (_: NativeFileBrowserError.SignedOut) {
        }
    }

    // ---- File Browser Store Memory-Only & App Lock Wipe ----

    @Test
    fun fileBrowserStoreSortsCachesAndWipesOnLockAndInFlight() = runTest {
        val gate = CompletableDeferred<WorkspaceFilePreviewResponseDto>()
        var listCalls = 0
        val service = object : NativeFileBrowserService {
            override suspend fun listFiles(
                profile: ServerProfile,
                source: FileBrowserSource,
                dirPath: String,
                recursive: Boolean,
                limit: Int,
            ): WorkspaceFileListResponseDto {
                listCalls += 1
                return WorkspaceFileListResponseDto(
                    cwd = "/repo",
                    path = dirPath,
                    entries = listOf(
                        WorkspaceFileEntryDto("z.kt", "z.kt", WorkspaceFileEntryKind.FILE, size = 10),
                        WorkspaceFileEntryDto("app", "app", WorkspaceFileEntryKind.DIR),
                        WorkspaceFileEntryDto("a.kt", "a.kt", WorkspaceFileEntryKind.FILE, size = 20),
                    ),
                )
            }

            override suspend fun readFile(
                profile: ServerProfile,
                source: FileBrowserSource,
                filePath: String,
                maxBytes: Int,
            ): WorkspaceFilePreviewResponseDto = gate.await()
        }

        val store = NativeFileBrowserStore(service)
        store.loadDirectory(standaloneProfile, sessionSource)
        assertEquals(listOf("app", "a.kt", "z.kt"), store.currentState.entries.map { it.name })
        assertEquals(1, store.cachedDirectoryCount)

        // Cached hit avoids duplicate fetch.
        store.loadDirectory(standaloneProfile, sessionSource)
        assertEquals(1, listCalls)

        // Start in-flight preview, then lock before it completes.
        val openJob = async { store.openFile(standaloneProfile, sessionSource, "a.kt") }
        advanceUntilIdle()
        store.setLocked(true)
        assertTrue(store.currentState.isLocked)
        assertTrue(store.currentState.entries.isEmpty())
        assertEquals(0, store.cachedDirectoryCount)
        assertEquals(0, store.cachedPreviewCount)

        gate.complete(
            WorkspaceFilePreviewResponseDto(
                cwd = "/repo",
                path = "a.kt",
                name = "a.kt",
                size = 5,
                language = "kotlin",
                content = "secret",
            ),
        )
        openJob.await()

        // Stale in-flight response must NEVER repopulate state or cache while locked.
        assertNull(store.currentState.activePreview)
        assertEquals(0, store.cachedPreviewCount)

        // Refuses loads while locked.
        store.loadDirectory(standaloneProfile, sessionSource)
        assertEquals(1, listCalls)
    }

    // ---- CI Log Analyzer & Store ----

    @Test
    fun ciLogAnalyzerClassifiesJumpsFiltersAndExtractsExcerpt() {
        val raw = """
            Build started
            WARN: deprecated API
            0 errors, 0 failed
            src/app.ts:10: ERROR: Type 'string' is not assignable
            All checks done
            Command failed with exit code 1
        """.trimIndent()
        val lines = CiLogAnalyzer.parseLines(raw)
        assertEquals(6, lines.size)
        assertEquals(CiLogLineSeverity.NORMAL, lines[0].severity)
        assertEquals(CiLogLineSeverity.WARNING, lines[1].severity)
        assertEquals(CiLogLineSeverity.NORMAL, lines[2].severity) // ignores "0 errors, 0 failed"
        assertEquals(CiLogLineSeverity.ERROR, lines[3].severity)
        assertEquals(CiLogLineSeverity.ERROR, lines[5].severity)
        assertEquals(listOf(4, 6), CiLogAnalyzer.errorLineNumbers(lines))

        val filtered = CiLogAnalyzer.filterLines(lines, "assignable")
        assertEquals(listOf(4), filtered.map { it.lineNumber })

        val excerpt = CiLogAnalyzer.extractExcerpt(lines, aroundLine = 4, radius = 1)
        assertTrue(excerpt.contains("3: 0 errors, 0 failed"))
        assertTrue(excerpt.contains("4: src/app.ts:10: ERROR:"))
        assertTrue(excerpt.contains("5: All checks done"))
    }

    // ---- Pocket Agent Cron Transcript Routing (PA-395 Round 1 parity) ----

    @Test
    fun cronRunRoutesPocketAgentAndCodingAgentTranscripts() {
        // Real server shape: sessionId = "planner_<chatId>", agentSessionId = "<chatId>"
        val plannerBoth = OpsCronRunItem(
            id = "r1",
            agent = "pocketagent",
            status = "succeeded",
            sessionId = "planner_chat_abc",
            agentSessionId = "chat_abc",
        )
        assertEquals("#/planner/chat_abc", plannerBoth.transcriptHashRoute(hostId = null))
        assertEquals("#/h/mac-1/planner/chat_abc", plannerBoth.transcriptHashRoute(hostId = "mac-1"))

        // Fallback to sessionId with "planner_" stripped when agentSessionId is null.
        val plannerSessionOnly = OpsCronRunItem(
            id = "r2",
            agent = "pocket:daily",
            status = "succeeded",
            sessionId = "planner_chat_xyz",
            agentSessionId = null,
        )
        assertEquals("#/planner/chat_xyz", plannerSessionOnly.transcriptHashRoute(hostId = null))

        // Coding agent prefers sessionId, falls back to agentSessionId.
        val codingSession = OpsCronRunItem(
            id = "r3",
            agent = "claude",
            status = "succeeded",
            sessionId = "sess_55",
            agentSessionId = "conv_99",
        )
        assertEquals("#/s/sess_55", codingSession.transcriptHashRoute(hostId = null))
        assertEquals("#/h/h1/s/sess_55", codingSession.transcriptHashRoute(hostId = "h1"))

        val codingConvFallback = OpsCronRunItem(
            id = "r4",
            agent = "claude",
            status = "succeeded",
            sessionId = null,
            agentSessionId = "conv_99",
        )
        assertEquals("#/c/conv_99", codingConvFallback.transcriptHashRoute(hostId = null))

        // Neither ID present -> null.
        assertNull(OpsCronRunItem(id = "r5", agent = "claude").transcriptHashRoute(hostId = null))

        // Webhook delivery routing respects remoteHostId + plannerChatId.
        val hookDelivery = OpsWebhookDeliveryItem(
            id = "d1",
            plannerChatId = "p_42",
            remoteHostId = "worker-2",
        )
        assertEquals("#/h/worker-2/planner/p_42", hookDelivery.transcriptHashRoute(defaultHostId = "worker-1"))
    }

    // ---- Ops Request Builders & Hub Host Scoping ----

    @Test
    fun opsPatchBodyIsStrictlyEnabledOnlyAndRequiresHubHost() = runTest {
        val patchFalse = NativeOpsRequestBuilder.patchCronJobEnabledRequest(
            baseUrlString = "https://hub.example.com",
            hostId = "host-a",
            jobId = "job_1",
            enabled = false,
            cookieHeader = "pa_sid=1",
        )
        assertNotNull(patchFalse)
        assertEquals("PATCH", patchFalse!!.method)
        assertEquals("https://hub.example.com/h/host-a/api/cron/jobs/job_1", patchFalse.url)
        assertEquals("https://hub.example.com", patchFalse.headers["Origin"])
        val bodyStr = patchFalse.body!!.toString(Charsets.UTF_8)
        val parsed = Json.parseToJsonElement(bodyStr).jsonObject
        assertEquals(setOf("enabled"), parsed.keys)
        assertEquals("false", parsed["enabled"]!!.jsonPrimitive.content)
        assertFalse(bodyStr.contains("skipPermissions"))

        val transport = RecordingTransport { req ->
            when {
                req.url.endsWith("/api/hub/ci/agent-builds") -> jsonResponse(
                    200,
                    """{"items":[{"id":"w1","repoName":"demo","branch":"main","sha":"abcdef123456","state":"failed","hostId":"host-a","hostLabel":"Host A","chatKind":"session","sessionId":"s1","chatTitle":"Fix","pushedAt":100,"unseen":true}]}""",
                )

                req.url.endsWith("/api/cron/jobs") -> jsonResponse(
                    200,
                    """{"jobs":[{"id":"j1","name":"Nightly","enabled":true,"cronExpr":"0 2 * * *","timeZone":"UTC","skipPermissionsEnabled":false}]}""",
                )

                req.url.endsWith("/api/webhooks") -> jsonResponse(
                    200,
                    """{"webhooks":[{"id":"wh1","name":"Jira","slug":"jira-in","enabled":true,"type":"jira","deliveryPath":"/api/hooks/jira-in","authMode":"hmac","hasToken":true,"secret":"TOP_SECRET_MUST_DROP","token":"ALSO_DROP"}]}""",
                )

                else -> jsonResponse(404, "{}")
            }
        }
        val client = NativeOpsClient(transport = transport, cookieHeaderProvider = { "pa_sid=1" })

        // Hub without hostId MUST throw HostSelectionRequired for cron/webhooks, NOT issue HTTP request.
        try {
            client.fetchCronJobs(hubProfile, hostId = null)
            fail("Expected HostSelectionRequired")
        } catch (_: NativeOpsError.HostSelectionRequired) {
        }
        try {
            client.fetchWebhooks(hubProfile, hostId = "   ")
            fail("Expected HostSelectionRequired")
        } catch (_: NativeOpsError.HostSelectionRequired) {
        }
        try {
            client.setCronJobEnabled(hubProfile, hostId = null, jobId = "j1", enabled = false)
            fail("Expected HostSelectionRequired")
        } catch (_: NativeOpsError.HostSelectionRequired) {
        }
        try {
            client.triggerCronJobRun(hubProfile, hostId = null, jobId = "j1")
            fail("Expected HostSelectionRequired")
        } catch (_: NativeOpsError.HostSelectionRequired) {
        }
        assertTrue(transport.requests.isEmpty())

        // Hub aggregate CI builds works with hostId = null.
        val builds = client.fetchCiBuilds(hubProfile, hostId = null)
        assertEquals(1, builds.size)
        assertEquals("host-a", builds.first().hostId)
        assertEquals("#/h/host-a/s/s1", builds.first().chatRoute)
        assertEquals("abcdef12", builds.first().shortSha)

        // Webhook decoding ignores unknown secret fields and retains zero secrets.
        val webhooks = client.fetchWebhooks(hubProfile, hostId = "host-a")
        assertEquals(1, webhooks.size)
        assertFalse(webhooks.first().toString().contains("TOP_SECRET"))
        assertFalse(webhooks.first().toString().contains("ALSO_DROP"))
    }

    // ---- Ops Console & CI Log Stores: Confirmation, Hub Gate & Wipes ----

    @Test
    fun opsConsoleStoreEnforcesHubGateConfirmationAndWipes() = runTest {
        var cronCalls = 0
        var triggerCalls = 0
        var sendFailureCalls = 0

        val service = object : NativeOpsService {
            override suspend fun fetchCiBuilds(profile: ServerProfile, hostId: String?): List<OpsCiBuildWatchItem> =
                listOf(
                    OpsCiBuildWatchItem(
                        watchId = "w1",
                        hostId = hostId ?: "host-a",
                        repoName = "repo",
                        branch = "main",
                        sha = "12345678",
                        state = OpsCiBuildState.FAILED,
                    ),
                )

            override suspend fun fetchCiBuildLogs(
                profile: ServerProfile,
                hostId: String?,
                watchId: String,
                buildKey: String?,
                maxLines: Int,
            ): CiBuildLogsResponseDto = CiBuildLogsResponseDto(
                watchId = watchId,
                buildKey = "BUILD-1",
                state = "failed",
                logs = "ok\nERROR: boom\nok2\nFATAL: crash",
                lineCount = 4,
            )

            override suspend fun sendCiFailureToAgent(
                profile: ServerProfile,
                hostId: String?,
                watchId: String,
                buildKey: String?,
            ): CiSendFailureOutcomeDto {
                sendFailureCalls += 1
                return CiSendFailureOutcomeDto(
                    ok = true,
                    watchId = watchId,
                    buildKey = buildKey ?: "BUILD-1",
                    chatKind = "session",
                    sessionId = "s1",
                    delivery = "queued",
                )
            }

            override suspend fun fetchCronJobs(profile: ServerProfile, hostId: String?): List<OpsCronJobItem> {
                cronCalls += 1
                return listOf(
                    OpsCronJobItem(
                        id = "j1",
                        name = "Nightly",
                        enabled = true,
                        cronExpr = "0 2 * * *",
                        timeZone = "UTC",
                    ),
                )
            }

            override suspend fun fetchCronJobRuns(
                profile: ServerProfile,
                hostId: String?,
                jobId: String,
                limit: Int,
            ): List<OpsCronRunItem> = emptyList()

            override suspend fun setCronJobEnabled(
                profile: ServerProfile,
                hostId: String?,
                jobId: String,
                enabled: Boolean,
            ): OpsCronJobItem = OpsCronJobItem(
                id = jobId,
                name = "Nightly",
                enabled = enabled,
                cronExpr = "0 2 * * *",
                timeZone = "UTC",
            )

            override suspend fun triggerCronJobRun(
                profile: ServerProfile,
                hostId: String?,
                jobId: String,
            ): OpsCronRunItem {
                triggerCalls += 1
                return OpsCronRunItem(id = "run_new", jobId = jobId, jobName = "Nightly", status = "starting", trigger = "manual")
            }

            override suspend fun fetchWebhooks(profile: ServerProfile, hostId: String?): List<OpsWebhookItem> = emptyList()

            override suspend fun fetchWebhookDeliveries(
                profile: ServerProfile,
                hostId: String?,
                webhookId: String,
                limit: Int,
            ): List<OpsWebhookDeliveryItem> = emptyList()
        }

        val opsStore = NativeOpsConsoleStore(service)
        // Hub without host: requiresHostSelection = true, zero cron calls, CI still loaded.
        opsStore.refresh(hubProfile, hostId = null)
        assertTrue(opsStore.currentState.requiresHostSelection)
        assertEquals(0, cronCalls)
        assertEquals(1, opsStore.currentState.ciBuilds.size)

        // Hub with explicit host: loads cron jobs.
        opsStore.refresh(hubProfile, hostId = "host-a")
        assertFalse(opsStore.currentState.requiresHostSelection)
        assertEquals(1, cronCalls)
        assertEquals(1, opsStore.currentState.cronJobs.size)

        // Manual trigger refused without explicit confirmation.
        assertNull(opsStore.triggerManualCronRun("j1", explicitUserConfirmed = false, profile = hubProfile))
        assertEquals(0, triggerCalls)

        // Manual trigger allowed with explicit confirmation.
        val run = opsStore.triggerManualCronRun("j1", explicitUserConfirmed = true, profile = hubProfile)
        assertNotNull(run)
        assertEquals(1, triggerCalls)
        assertEquals(listOf("run_new"), opsStore.currentState.runsByJobId["j1"]?.map { it.id })

        // Toggle pause updates item in place.
        assertTrue(opsStore.toggleCronJobEnabled("j1", enabled = false, profile = hubProfile))
        assertFalse(opsStore.currentState.cronJobs.first().enabled)

        // App Lock wipes everything immediately and refuses mutations.
        opsStore.setLocked(true)
        assertTrue(opsStore.currentState.cronJobs.isEmpty())
        assertTrue(opsStore.currentState.runsByJobId.isEmpty())
        assertTrue(opsStore.currentState.ciBuilds.isEmpty())
        assertNull(opsStore.currentState.selectedHostId)
        assertFalse(opsStore.toggleCronJobEnabled("j1", enabled = true, profile = hubProfile))
        assertNull(opsStore.triggerManualCronRun("j1", explicitUserConfirmed = true, profile = hubProfile))
        assertEquals(1, triggerCalls)

        // CI Log Store jump-to-error, confirmation gate, and wipe.
        val logStore = NativeCiLogStore(service)
        val req = CiLogViewerRequest(watchId = "w1", hostId = "host-a", repoName = "repo", branch = "main")
        logStore.load(hubProfile, req)
        assertEquals(listOf(2, 4), logStore.currentState.errorLineNumbers)
        assertEquals(2, logStore.jumpToNextError())
        assertEquals(4, logStore.jumpToNextError())
        assertEquals(2, logStore.jumpToNextError())

        assertNull(logStore.sendFailureToAgent(hubProfile, req, explicitUserAction = false))
        assertEquals(0, sendFailureCalls)

        val outcome = logStore.sendFailureToAgent(hubProfile, req, explicitUserAction = true)
        assertNotNull(outcome)
        assertEquals(1, sendFailureCalls)
        assertEquals(
            CiLogSendFailureState.Sent(delivery = "queued", targetRoute = "#/h/host-a/s/s1"),
            logStore.currentState.sendState,
        )

        logStore.setAuthenticated(false)
        assertNull(logStore.currentState.response)
        assertTrue(logStore.currentState.lines.isEmpty())
        assertEquals(CiLogSendFailureState.Idle, logStore.currentState.sendState)
    }
}
