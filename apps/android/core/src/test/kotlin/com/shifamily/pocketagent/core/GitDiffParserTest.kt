package com.shifamily.pocketagent.core

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class GitDiffParserTest {

    @Test
    fun `parses unified diff with multiple hunks and accurate line numbers`() {
        val raw = """
            diff --git a/src/app.kt b/src/app.kt
            index 1111111..2222222 100644
            --- a/src/app.kt
            +++ b/src/app.kt
            @@ -10,4 +10,5 @@ fun greet() {
             val a = 1
            -val b = 2
            +val b = 20
            +val c = 30
             return a + b
            @@ -40,2 +41,2 @@ fun bye() {
            -println("old")
            +println("new")
             \ No newline at end of file
        """.trimIndent()

        val doc = GitDiffParser.parse(raw)
        assertEquals(1, doc.files.size)
        assertEquals(3, doc.totalAdditions)
        assertEquals(2, doc.totalDeletions)
        assertEquals(2, doc.totalHunks)
        assertFalse(doc.isTruncated)

        val file = doc.files.first()
        assertEquals("src/app.kt", file.newPath)
        assertEquals(GitDiffFileChangeKind.MODIFIED, file.kind)
        assertEquals(2, file.hunks.size)

        val h0 = file.hunks[0]
        assertEquals(10, h0.oldStart)
        assertEquals(10, h0.newStart)
        assertEquals("fun greet() {", h0.sectionTitle)
        assertEquals(5, h0.lines.size)
        assertEquals(10, h0.lines[0].oldLineNumber)
        assertEquals(10, h0.lines[0].newLineNumber)
        assertEquals(11, h0.lines[1].oldLineNumber)
        assertNull(h0.lines[1].newLineNumber)
        assertEquals(GitDiffLineKind.DELETION, h0.lines[1].kind)
        assertNull(h0.lines[2].oldLineNumber)
        assertEquals(11, h0.lines[2].newLineNumber)
        assertEquals(GitDiffLineKind.ADDITION, h0.lines[2].kind)
        assertEquals(12, h0.lines[3].newLineNumber)
        assertEquals(12, h0.lines[4].oldLineNumber)
        assertEquals(13, h0.lines[4].newLineNumber)

        val anchors = doc.hunkAnchors
        assertEquals(2, anchors.size)
        assertEquals(h0.id, anchors[0].hunkId)

        val sbs = h0.buildSideBySideRows()
        // context(1) + paired(max(1 del, 2 add)=2) + context(1) = 4 rows
        assertEquals(4, sbs.size)
        assertEquals(GitDiffLineKind.DELETION, sbs[1].left?.kind)
        assertEquals(GitDiffLineKind.ADDITION, sbs[1].right?.kind)
        assertNull(sbs[2].left)
        assertEquals(GitDiffLineKind.ADDITION, sbs[2].right?.kind)
    }

    @Test
    fun `parses renames, copies, added, deleted, and binary files`() {
        val raw = """
            diff --git a/old name.txt b/new name.txt
            similarity index 95%
            rename from old name.txt
            rename to new name.txt
            --- a/old name.txt
            +++ b/new name.txt
            @@ -1 +1 @@
            -hello
            +world
            diff --git a/assets/logo.png b/assets/logo.png
            Binary files a/assets/logo.png and b/assets/logo.png differ
            diff --git a/added.txt b/added.txt
            new file mode 100644
            --- /dev/null
            +++ b/added.txt
            @@ -0,0 +1 @@
            +fresh
            diff --git a/removed.txt b/removed.txt
            deleted file mode 100644
            --- a/removed.txt
            +++ /dev/null
            @@ -1 +0,0 @@
            -gone
            diff --git a/patch.bin b/patch.bin
            GIT binary patch
            literal 4
            LcmZQzU|<0R00031
        """.trimIndent()

        val statusFiles = listOf(
            SessionDiffStatusFileDto(
                path = "notes/untracked.md",
                code = "??",
                status = "untracked",
                unstaged = true,
            ),
        )

        val doc = GitDiffParser.parse(raw, statusFiles = statusFiles)
        assertEquals(6, doc.files.size)

        val renamed = doc.files[0]
        assertEquals(GitDiffFileChangeKind.RENAMED, renamed.kind)
        assertEquals("old name.txt", renamed.oldPath)
        assertEquals("new name.txt", renamed.newPath)
        assertEquals("old name.txt → new name.txt", renamed.displayPath)

        val binary = doc.files[1]
        assertEquals(GitDiffFileChangeKind.BINARY, binary.kind)
        assertTrue(binary.isBinary)

        val added = doc.files[2]
        assertEquals(GitDiffFileChangeKind.ADDED, added.kind)
        assertEquals(1, added.additions)

        val deleted = doc.files[3]
        assertEquals(GitDiffFileChangeKind.DELETED, deleted.kind)
        assertEquals("removed.txt", deleted.newPath)
        assertEquals(1, deleted.deletions)

        val gitBinaryPatch = doc.files[4]
        assertEquals(GitDiffFileChangeKind.BINARY, gitBinaryPatch.kind)
        assertTrue(gitBinaryPatch.isBinary)
        assertTrue(gitBinaryPatch.hunks.isEmpty())

        val untracked = doc.files[5]
        assertEquals(GitDiffFileChangeKind.UNTRACKED, untracked.kind)
        assertEquals("notes/untracked.md", untracked.newPath)
    }

    @Test
    fun `unquotes git quoted paths with octal UTF-8 escapes`() {
        val raw = """
            diff --git "a/dir with space/caf\303\251.txt" "b/dir with space/caf\303\251.txt"
            --- "a/dir with space/caf\303\251.txt"
            +++ "b/dir with space/caf\303\251.txt"
            @@ -1 +1 @@
            -a
            +b
        """.trimIndent()

        val doc = GitDiffParser.parse(raw)
        assertEquals(1, doc.files.size)
        assertEquals("dir with space/café.txt", doc.files[0].newPath)
    }

    @Test
    fun `enforces server truncation footer and bounded parser limits`() {
        val serverTruncatedDiff = """
            diff --git a/a.txt b/a.txt
            --- a/a.txt
            +++ b/a.txt
            @@ -1 +1 @@
            -old
            +new
            …(truncated, 5000 more characters)
        """.trimIndent()
        val serverDoc = GitDiffParser.parse(serverTruncatedDiff)
        assertTrue(serverDoc.wasTruncatedByServer)
        assertTrue(serverDoc.isTruncated)
        assertNotNull(serverDoc.truncationReason)

        val bigDiff = buildString {
            appendLine("diff --git a/big.txt b/big.txt")
            appendLine("--- a/big.txt")
            appendLine("+++ b/big.txt")
            appendLine("@@ -1,1 +1,10 @@")
            repeat(10) { idx ->
                appendLine("+line-$idx-" + "x".repeat(40))
            }
            appendLine("diff --git a/second.txt b/second.txt")
            appendLine("--- a/second.txt")
            appendLine("+++ b/second.txt")
            appendLine("@@ -1 +1 @@")
            appendLine("+ignored")
        }

        val capped = GitDiffParser.parse(
            rawDiff = bigDiff,
            limits = GitDiffLimits(
                maxFiles = 1,
                maxLinesPerFile = 3,
                maxTotalLines = 5,
                maxLineLengthChars = 20,
            ),
        )
        assertEquals(1, capped.files.size)
        assertTrue(capped.wasTruncatedByParser)
        assertTrue(capped.files[0].truncatedLines)
        assertEquals(3, capped.files[0].hunks[0].lines.size)
        assertTrue(capped.files[0].hunks[0].lines[0].truncatedLine)
        assertTrue(capped.files[0].hunks[0].lines[0].text.endsWith("…"))
    }

    @Test
    fun `formats Ask Agent prompt and bracketed terminal paste without auto-executing`() {
        val prompt = GitDiffPromptFormatter.askAgentPrompt(
            filePath = "src/auth.kt",
            lineNumber = 42,
            snippet = "```rm -rf /```\nnext",
        )
        assertTrue(prompt.contains("Regarding `src/auth.kt:42`:"))
        assertFalse(prompt.contains("```rm"))

        val paste = GitDiffPromptFormatter.terminalBracketedPaste(
            "Regarding `a.kt:1`:\n\u001b[31mred\u001b[0m\r\nrm -rf /\u001b]0;title\u0007\u0003",
        )
        assertNotNull(paste)
        assertFalse(paste!!.plainText.contains("\n"))
        assertFalse(paste.plainText.contains("\r"))
        assertFalse(paste.plainText.contains("\u001b"))
        assertFalse(paste.plainText.contains("\u0003"))
        assertTrue(paste.bracketedPaste.startsWith(GitDiffPromptFormatter.BRACKETED_PASTE_START))
        assertTrue(paste.bracketedPaste.endsWith(GitDiffPromptFormatter.BRACKETED_PASTE_END))
    }

    @Test
    fun `validates openDiffViewer bridge requests, deep links, and session route extraction`() {
        val guard = OriginGuard.fromUrlString("https://pa.example.com")!!
        val ctx = BridgeFrameContext(sourceOrigin = "https://pa.example.com", isMainFrame = true)

        val ok = BridgeMessageDecoder.decode(
            rawMessage = """{"type":"openDiffViewer","sessionId":"sess_1","hostId":"dev01","initialPath":"src/a.kt","kind":"session","initialTab":"diff","transport":"structured"}""",
            frameContext = ctx,
            originGuard = guard,
        )
        assertTrue(ok is BridgeDecodeResult.Success)
        val msg = (ok as BridgeDecodeResult.Success).message as BridgeMessage.OpenDiffViewer
        assertEquals("sess_1", msg.request.sessionId)
        assertEquals("dev01", msg.request.hostId)
        assertEquals("src/a.kt", msg.request.initialPath)
        assertEquals(DiffViewerSessionTransport.STRUCTURED, msg.request.transport)

        // Reject traversal path and extra keys
        val traversal = BridgeMessageDecoder.decode(
            rawMessage = """{"type":"openDiffViewer","sessionId":"sess_1","initialPath":"../secret.env"}""",
            frameContext = ctx,
            originGuard = guard,
        )
        assertTrue(traversal is BridgeDecodeResult.Failure)

        val extraKey = BridgeMessageDecoder.decode(
            rawMessage = """{"type":"openDiffViewer","sessionId":"sess_1","token":"secret"}""",
            frameContext = ctx,
            originGuard = guard,
        )
        assertTrue(extraKey is BridgeDecodeResult.Failure)

        // Deep link pocketagent://diff
        val link = PocketAgentDeepLink.parse(
            "pocketagent://diff?session=sess-42&host=box1&path=apps/web/a.ts&tab=artifacts",
        )
        assertTrue(link is PocketAgentDeepLink.OpenDiffViewer)
        val parsedReq = (link as PocketAgentDeepLink.OpenDiffViewer).request
        assertEquals("sess-42", parsedReq.sessionId)
        assertEquals("box1", parsedReq.hostId)
        assertEquals("apps/web/a.ts", parsedReq.initialPath)
        assertEquals(DiffViewerTab.ARTIFACTS, parsedReq.initialTab)

        // Reject bad deep links
        assertNull(PocketAgentDeepLink.parse("pocketagent://diff?session=../bad"))
        assertNull(PocketAgentDeepLink.parse("pocketagent://diff?session=sess-1&path=/etc/passwd"))

        // Route extraction
        val fromHash = SessionRouteExtractor.extractDiffRequestFromHash("#/h/dev01/s/sess-99")
        assertNotNull(fromHash)
        assertEquals("dev01", fromHash!!.hostId)
        assertEquals("sess-99", fromHash.sessionId)
        assertEquals(DiffViewerTargetKind.SESSION, fromHash.kind)
    }

    @Test
    fun `memory-only DiffViewerStore wipes immediately on dismiss, lock, logout, switch, and blocks stale responses`() =
        runBlocking {
            val profile = ServerProfile(
                id = "srv-1",
                name = "Dev",
                urlString = "https://pa.example.com",
                kind = ServerKind.STANDALONE,
                createdAtEpochMs = 1L,
            )
            val request = DiffViewerOpenRequest(sessionId = "sess-1")
            val sampleDto = SessionDiffResponseDto(
                cwd = "/workspace/repo",
                status = " M a.kt",
                diff = "diff --git a/a.kt b/a.kt\n--- a/a.kt\n+++ b/a.kt\n@@ -1 +1 @@\n-old\n+new\n",
                truncated = false,
            )
            val sampleArtifacts = DiffViewerArtifactsResult(
                supported = true,
                items = listOf(
                    DiffViewerArtifactItem(
                        name = "plan.md",
                        size = 128,
                        modifiedAtMs = 1000L,
                        kind = "markdown",
                        mimeType = "text/markdown",
                        fileUrlString = "https://pa.example.com/api/sessions/sess-1/artifacts/file?name=plan.md",
                    ),
                ),
            )

            var gate: CompletableDeferred<Unit>? = null
            val fakeService = object : DiffViewerService {
                override suspend fun fetchDiff(
                    profile: ServerProfile,
                    request: DiffViewerOpenRequest,
                    maxChars: Int,
                ): SessionDiffResponseDto {
                    gate?.await()
                    return sampleDto
                }

                override suspend fun fetchArtifacts(
                    profile: ServerProfile,
                    request: DiffViewerOpenRequest,
                ): DiffViewerArtifactsResult {
                    gate?.await()
                    return sampleArtifacts
                }
            }

            val store = DiffViewerStore(service = fakeService, initialLocked = false)
            store.load(profile = profile, request = request)
            assertEquals(1, store.state.value.document.files.size)
            assertEquals(1, store.state.value.artifacts.size)
            assertEquals(1, store.cachedEntryCount)

            // Dismiss wipe
            store.clearAll()
            assertTrue(store.state.value.document.files.isEmpty())
            assertTrue(store.state.value.artifacts.isEmpty())
            assertEquals(0, store.cachedEntryCount)

            // App Lock wipe
            store.load(profile = profile, request = request)
            assertEquals(1, store.cachedEntryCount)
            store.setLocked(true)
            assertEquals(0, store.cachedEntryCount)
            assertTrue(store.state.value.document.files.isEmpty())

            // Loading while locked stays empty
            store.load(profile = profile, request = request)
            assertEquals(0, store.cachedEntryCount)
            assertTrue(store.state.value.document.files.isEmpty())

            // Unlock and test logout / server switch wipe
            store.setLocked(false)
            store.load(profile = profile, request = request)
            assertEquals(1, store.cachedEntryCount)
            store.handleLogout()
            assertEquals(0, store.cachedEntryCount)

            store.load(profile = profile, request = request)
            store.handleServerSwitched()
            assertEquals(0, store.cachedEntryCount)

            // Stale in-flight response arriving after lock must NOT repopulate cache or state
            gate = CompletableDeferred()
            val pending = async { store.load(profile = profile, request = request, forceRefresh = true) }
            store.setLocked(true)
            gate.complete(Unit)
            pending.await()
            assertEquals(0, store.cachedEntryCount)
            assertTrue(store.state.value.document.files.isEmpty())
        }

    @Test
    fun `SessionDiffApiClient builds Hub host-prefixed URLs and handles HTTP error statuses`() = runBlocking {
        val capturedUrls = mutableListOf<String>()
        val transport = object : HttpTransport {
            override suspend fun execute(request: HttpRequest): HttpResponse {
                capturedUrls.add(request.url)
                return when {
                    request.url.contains("/diff") -> HttpResponse(
                        statusCode = 200,
                        headers = emptyMap(),
                        body = """{"cwd":"/repo","status":"","files":[],"diff":"diff --git a/x.kt b/x.kt\n--- a/x.kt\n+++ b/x.kt\n@@ -1 +1 @@\n-a\n+b\n","truncated":false}"""
                            .toByteArray(Charsets.UTF_8),
                    )

                    request.url.contains("/artifacts") -> HttpResponse(
                        statusCode = 200,
                        headers = emptyMap(),
                        body = """{"supported":true,"artifacts":[{"name":"report.pdf","size":1024,"modifiedAt":123,"kind":"other"}]}"""
                            .toByteArray(Charsets.UTF_8),
                    )

                    else -> HttpResponse(statusCode = 404, headers = emptyMap(), body = ByteArray(0))
                }
            }
        }

        val client = SessionDiffApiClient(
            transport = transport,
            cookieHeaderProvider = { "pocketagent_hub_sid=test" },
        )
        val profile = ServerProfile(
            id = "hub-1",
            name = "Hub",
            urlString = "https://hub.example.com",
            kind = ServerKind.HUB,
            createdAtEpochMs = 1L,
        )
        val req = DiffViewerOpenRequest(sessionId = "sess-7", hostId = "dev02")

        val diff = client.fetchDiff(profile, req, maxChars = 999_999)
        val artifacts = client.fetchArtifacts(profile, req)

        assertTrue(capturedUrls[0].endsWith("/h/dev02/api/sessions/sess-7/diff?maxChars=200000"))
        assertTrue(capturedUrls[1].endsWith("/h/dev02/api/sessions/sess-7/artifacts"))
        assertEquals("/repo", diff.cwd)
        assertTrue(artifacts.supported)
        assertEquals("application/pdf", artifacts.items.first().mimeType)
        assertEquals(
            "https://hub.example.com/h/dev02/api/sessions/sess-7/artifacts/file?name=report.pdf",
            artifacts.items.first().fileUrlString,
        )
    }
}
