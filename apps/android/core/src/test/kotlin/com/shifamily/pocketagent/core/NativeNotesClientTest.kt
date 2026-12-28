package com.shifamily.pocketagent.core

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

class NativeNotesClientTest {

    @get:Rule
    val tempFolder = TemporaryFolder()

    private val profile = ServerProfile(
        id = "srv-notes-1",
        name = "Home Server",
        urlString = "https://pa.local:8443",
        kind = ServerKind.STANDALONE,
        createdAtEpochMs = 1_700_000_000_000L,
    )

    private class XorTestCipher : OfflineNotesCipher {
        override fun encrypt(plaintext: ByteArray, associatedData: ByteArray): ByteArray =
            ByteArray(plaintext.size) { i -> (plaintext[i].toInt() xor 0x5A).toByte() }

        override fun decrypt(ciphertext: ByteArray, associatedData: ByteArray): ByteArray =
            ByteArray(ciphertext.size) { i -> (ciphertext[i].toInt() xor 0x5A).toByte() }
    }

    private class FakeNotesService : NativeNotesService {
        var treeHandler: suspend (String, String?) -> NativeVaultTreeSnapshot = { vaultId, hostId ->
            NativeVaultTreeSnapshot(
                vault = NativeNoteVault(vaultId = vaultId, name = "Vault", hostId = hostId),
                entries = emptyList(),
            )
        }
        var readHandler: suspend (String, String, String?) -> NativeNoteDocument = { vaultId, path, hostId ->
            NativeNoteDocument.fromRaw(
                vaultId = vaultId,
                path = path,
                hostId = hostId,
                content = "# Hello",
                version = "sha_v1_00000001",
            )
        }
        var toggleHandler: suspend (String, String, Int, String, String?) -> NativeTaskToggleOutcome =
            { _, _, line, _, _ ->
                NativeTaskToggleOutcome.Toggled(line, true, "x", "sha_v2_00000002", false)
            }
        var captureHandler: suspend (String, String, String, String?) -> NativeQuickAppendOutcome =
            { _, _, _, _ ->
                NativeQuickAppendOutcome.SavedOnline("daily/2026-12-27.md", "sha_v3_00000003", false)
            }
        var searchHandler: suspend (String, String, String?) -> List<NativeNoteSearchResult> = { _, _, _ -> emptyList() }

        val readPaths = mutableListOf<String>()
        val capturedIds = mutableListOf<String>()
        val capturedTexts = mutableListOf<String>()
        val toggledCalls = mutableListOf<Triple<String, Int, String>>()

        override suspend fun fetchVaults(profile: ServerProfile, hostId: String?): List<NativeNoteVault> = emptyList()

        override suspend fun fetchVaultTree(profile: ServerProfile, vaultId: String, hostId: String?): NativeVaultTreeSnapshot =
            treeHandler(vaultId, hostId)

        override suspend fun readNote(
            profile: ServerProfile,
            vaultId: String,
            vaultName: String?,
            path: String,
            hostId: String?,
        ): NativeNoteDocument {
            readPaths.add(path)
            return readHandler(vaultId, path, hostId)
        }

        override suspend fun toggleTask(
            profile: ServerProfile,
            vaultId: String,
            path: String,
            line: Int,
            baseVersion: String,
            hostId: String?,
        ): NativeTaskToggleOutcome {
            toggledCalls.add(Triple(path, line, baseVersion))
            return toggleHandler(vaultId, path, line, baseVersion, hostId)
        }

        override suspend fun captureQuickBullet(
            profile: ServerProfile,
            vaultId: String,
            text: String,
            captureId: String,
            attachmentIds: List<String>,
            hostId: String?,
        ): NativeQuickAppendOutcome {
            capturedIds.add(captureId)
            capturedTexts.add(text)
            return captureHandler(vaultId, text, captureId, hostId)
        }

        override suspend fun searchNotes(
            profile: ServerProfile,
            vaultId: String,
            query: String,
            hostId: String?,
        ): List<NativeNoteSearchResult> = searchHandler(vaultId, query, hostId)
    }

    @Test
    fun pathPolicyRejectsObsidianGitTraversalAndControlChars() {
        assertNull(NativeNotesPathPolicy.normalizeSafeVaultPath(""))
        assertNull(NativeNotesPathPolicy.normalizeSafeVaultPath("   "))
        assertNull(NativeNotesPathPolicy.normalizeSafeVaultPath("/etc/passwd"))
        assertNull(NativeNotesPathPolicy.normalizeSafeVaultPath("../secret.md"))
        assertNull(NativeNotesPathPolicy.normalizeSafeVaultPath("notes/../secret.md"))
        assertNull(NativeNotesPathPolicy.normalizeSafeVaultPath(".obsidian/app.json"))
        assertNull(NativeNotesPathPolicy.normalizeSafeVaultPath(".OBSIDIAN/daily-notes.json"))
        assertNull(NativeNotesPathPolicy.normalizeSafeVaultPath("sub/.git/config"))
        assertNull(NativeNotesPathPolicy.normalizeSafeVaultPath(".worktrees/foo.md"))
        assertNull(NativeNotesPathPolicy.normalizeSafeVaultPath(".annotations/a.json"))
        assertNull(NativeNotesPathPolicy.normalizeSafeVaultPath(".pocketagent-notes/meta.json"))
        assertNull(NativeNotesPathPolicy.normalizeSafeVaultPath("bad\npath.md"))
        assertTrue(NativeNotesPathPolicy.isForbiddenSystemPath(".obsidian/plugins.json"))

        assertEquals("projects/roadmap.md", NativeNotesPathPolicy.normalizeSafeVaultPath("projects\\roadmap.md"))
        assertEquals("projects/roadmap.md", NativeNotesPathPolicy.normalizeSafeVaultPath("  projects/roadmap.md/  "))
        assertTrue(NativeNotesPathPolicy.prefersFullWebEditor("drawings/arch.excalidraw.md"))
        assertTrue(NativeNotesPathPolicy.prefersFullWebEditor("notebook/2026.ink"))
        assertFalse(NativeNotesPathPolicy.prefersFullWebEditor("projects/roadmap.md"))
    }

    @Test
    fun vaultTreeBuilderSortsFoldersPinnedFirstAndFiltersForbiddenPaths() {
        val entries = listOf(
            NativeVaultTreeEntry(path = ".obsidian/app.json", isDir = false),
            NativeVaultTreeEntry(path = ".git/HEAD", isDir = false),
            NativeVaultTreeEntry(path = "zeta.md", isDir = false),
            NativeVaultTreeEntry(path = "alpha.md", isDir = false),
            NativeVaultTreeEntry(path = "pinned.md", isDir = false, pinned = true),
            NativeVaultTreeEntry(path = "projects/beta.md", isDir = false),
            NativeVaultTreeEntry(path = "archive/old.md", isDir = false),
        )
        val tree = NativeVaultTreeBuilder.buildTree(entries)
        assertEquals(listOf("archive", "projects", "pinned.md", "alpha.md", "zeta.md"), tree.map { it.name })
        assertTrue(tree[0].isDir)
        assertEquals(listOf("archive/old.md"), tree[0].children.map { it.path })
    }

    @Test
    fun wikilinkResolverHandlesShortestPathSameFolderAliasesRelativeAndExcludesObsidian() {
        val entries = listOf(
            NativeVaultTreeEntry(path = "index.md", isDir = false),
            NativeVaultTreeEntry(path = "a/note.md", isDir = false),
            NativeVaultTreeEntry(path = "a/sub/note.md", isDir = false),
            NativeVaultTreeEntry(path = "b/note.md", isDir = false),
            NativeVaultTreeEntry(path = "concepts/attention.md", isDir = false),
            NativeVaultTreeEntry(path = "assets/diagram.png", isDir = false),
            NativeVaultTreeEntry(path = ".obsidian/secret.md", isDir = false),
        )
        val aliases = mapOf("concepts/attention.md" to listOf("Self-Attention", "MHSA"))

        // Same folder tiebreaker
        val sameFolder = NativeWikilinkResolver.resolve("note", entries, sourcePath = "a/other.md")
        assertTrue(sameFolder is ResolvedNativeWikilink.Resolved)
        assertEquals("a/note.md", (sameFolder as ResolvedNativeWikilink.Resolved).path)

        // Shortest depth tiebreaker when outside folders
        val shortest = NativeWikilinkResolver.resolve("note", entries, sourcePath = "index.md")
        assertEquals("a/note.md", (shortest as ResolvedNativeWikilink.Resolved).path)

        // Escaped pipe alias inside Markdown table
        val aliased = NativeWikilinkResolver.resolve("b/note\\|Beta Note", entries, sourcePath = "index.md")
        assertTrue(aliased is ResolvedNativeWikilink.Resolved)
        assertEquals("b/note.md", (aliased as ResolvedNativeWikilink.Resolved).path)
        assertEquals("Beta Note", aliased.displayText)

        // Heading anchor in same note
        val heading = NativeWikilinkResolver.resolve("#Key Takeaways!", entries, sourcePath = "concepts/attention.md")
        assertTrue(heading is ResolvedNativeWikilink.Resolved)
        assertEquals("concepts/attention.md", (heading as ResolvedNativeWikilink.Resolved).path)
        assertEquals("Key Takeaways!", heading.heading)
        assertEquals("key-takeaways", NativeWikilinkResolver.headingSlug(heading.heading!!))

        // Frontmatter alias fallback
        val byAlias = NativeWikilinkResolver.resolve("MHSA", entries, sourcePath = "index.md", aliasesByPath = aliases)
        assertEquals("concepts/attention.md", (byAlias as ResolvedNativeWikilink.Resolved).path)

        // Relative ../ resolution
        val rel = NativeWikilinkResolver.resolve("../index", entries, sourcePath = "a/other.md")
        assertEquals("index.md", (rel as ResolvedNativeWikilink.Resolved).path)

        // Image link
        val img = NativeWikilinkResolver.resolve("diagram.png", entries, sourcePath = "index.md")
        assertTrue((img as ResolvedNativeWikilink.Resolved).isImage)
        assertFalse(img.isMarkdown)

        // Forbidden .obsidian target must remain unresolved
        val forbidden = NativeWikilinkResolver.resolve(".obsidian/secret", entries, sourcePath = "index.md")
        assertTrue(forbidden is ResolvedNativeWikilink.Unresolved)

        // Missing target
        val missing = NativeWikilinkResolver.resolve("does-not-exist", entries)
        assertTrue(missing is ResolvedNativeWikilink.Unresolved)
    }

    @Test
    fun markdownParserPreservesExactOneBasedCheckboxLinesTablesCalloutsCodeAndSplicesCrlf() {
        val md = listOf(
            "---",
            "title: Study Guide",
            "tags: [ml, transformers]",
            "mastery: 2",
            "---",
            "# Heading One",
            "See [[Attention|attn]] and `[[not-a-link]]` #deep/ml",
            "",
            "| Col A | Col B |",
            "| :--- | ---: |",
            "| one | [[Note\\|two]] |",
            "",
            "> [!tip]- Secret Hint",
            "> Line inside callout",
            "",
            "```kotlin",
            "val x = 1",
            "```",
            "- [ ] First task",
            "  - [x] Nested done",
        ).joinToString("\n")

        val parsed = NativeNoteMarkdownParser.parse(md)
        assertEquals("Study Guide", parsed.frontmatter.title)
        assertEquals(listOf("ml", "transformers"), parsed.frontmatter.tags)
        assertEquals(2, parsed.frontmatter.mastery)

        val blocks = parsed.blocks
        assertTrue(blocks[0] is NativeNoteMarkdownBlock.Heading)
        assertEquals("heading-one", (blocks[0] as NativeNoteMarkdownBlock.Heading).anchorSlug)

        val para = blocks[1] as NativeNoteMarkdownBlock.Paragraph
        assertTrue(para.segments.any { it is NativeMarkdownInlineSegment.Wikilink && it.displayText == "attn" })
        assertTrue(para.segments.any { it is NativeMarkdownInlineSegment.Text && it.value.contains("`[[not-a-link]]`") })
        assertTrue(para.segments.any { it is NativeMarkdownInlineSegment.Tag && it.value == "deep/ml" })

        val table = blocks[2] as NativeNoteMarkdownBlock.Table
        assertEquals(listOf(NativeMarkdownTableAlignment.LEADING, NativeMarkdownTableAlignment.TRAILING), table.alignments)
        assertEquals(1, table.rows.size)
        assertTrue(table.rows[0][1].any { it is NativeMarkdownInlineSegment.Wikilink && it.displayText == "two" })

        val callout = blocks[3] as NativeNoteMarkdownBlock.Callout
        assertEquals("tip", callout.kind)
        assertTrue(callout.foldable)
        assertTrue(callout.initiallyCollapsed)
        assertEquals(listOf("Line inside callout"), callout.bodyLines)

        val code = blocks[4] as NativeNoteMarkdownBlock.CodeBlock
        assertEquals("kotlin", code.language)
        assertEquals("val x = 1", code.code)

        val task1 = blocks[5] as NativeNoteMarkdownBlock.ChecklistItem
        assertEquals(19, task1.line)
        assertFalse(task1.checked)
        assertEquals(0, task1.indentLevel)

        val task2 = blocks[6] as NativeNoteMarkdownBlock.ChecklistItem
        assertEquals(20, task2.line)
        assertTrue(task2.checked)
        assertEquals(1, task2.indentLevel)

        // Splice preserves CRLF
        val crlf = "# Title\r\n- [ ] Todo\r\n- [x] Done"
        val spliced = NativeNoteMarkdownParser.spliceChecklistStatus(crlf, line = 2, statusChar = "x")
        assertEquals("# Title\r\n- [x] Todo\r\n- [x] Done", spliced)
    }

    @Test
    fun checkboxToggleHandlesSuccessAnd409ConflictReload() = runBlocking {
        val service = FakeNotesService()
        var currentVersion = "sha_v1_00000001"
        var currentContent = "- [ ] Ship PA-409"
        service.treeHandler = { vId, hId ->
            NativeVaultTreeSnapshot(
                vault = NativeNoteVault(vId, "Main", hId),
                entries = listOf(NativeVaultTreeEntry("todo.md", isDir = false)),
            )
        }
        service.readHandler = { vId, path, hId ->
            NativeNoteDocument.fromRaw(vId, "Main", hId, path, content = currentContent, version = currentVersion)
        }

        val store = NativeNotesBrowserStore(service = service)
        store.openVault(profile, "v1", "Main", null, initialNotePath = "todo.md", isOnline = true)

        // Success splice
        val okOutcome = store.toggleCheckbox(1, profile)
        assertTrue(okOutcome is NativeTaskToggleOutcome.Toggled)
        assertEquals("- [x] Ship PA-409", store.currentState.activeDocument!!.content)
        assertEquals("sha_v2_00000002", store.currentState.activeDocument!!.version)

        // 409 conflict triggers automatic reload and sets conflict banner
        currentVersion = "sha_v9_99999999"
        currentContent = "- [ ] Updated on desktop"
        service.toggleHandler = { _, _, _, _, _ ->
            NativeTaskToggleOutcome.VersionConflict("sha_v9_99999999", "Desktop", "Stale version")
        }
        val conflictOutcome = store.toggleCheckbox(1, profile)
        assertTrue(conflictOutcome is NativeTaskToggleOutcome.VersionConflict)
        assertEquals("sha_v9_99999999", store.currentState.activeDocument!!.version)
        assertEquals("- [ ] Updated on desktop", store.currentState.activeDocument!!.content)
        assertTrue(store.currentState.conflictBannerMessage!!.contains("Desktop"))
        assertTrue(store.currentState.conflictBannerMessage!!.contains("409"))
    }

    @Test
    fun quickAppendReusesCaptureIdOnRetryableFailureAndDoesNotQueuePermanent4xx() = runBlocking {
        val service = FakeNotesService()
        service.treeHandler = { vId, hId ->
            NativeVaultTreeSnapshot(NativeNoteVault(vId, "Main", hId), emptyList())
        }
        val queueDir = tempFolder.newFolder("capture-q")
        val captureQueue = OfflineCaptureQueueStore(queueDir)
        val store = NativeNotesBrowserStore(service = service)
        store.openVault(profile, "v1", "Main", null, isOnline = true)

        // 1. Retryable 503 queues with the exact same captureId for idempotency
        service.captureHandler = { _, _, _, _ ->
            NativeQuickAppendOutcome.RetryableFailure("HTTP 503")
        }
        var scheduledCount = 0
        store.updateQuickAppendDraft("Buy milk")
        val retryOutcome = store.appendQuickNote(
            text = "Buy milk",
            profile = profile,
            captureQueue = captureQueue,
            isOnline = true,
            onEnqueuedToDisk = { scheduledCount += 1 },
        )
        assertTrue(retryOutcome is NativeQuickAppendOutcome.QueuedOffline)
        assertEquals(1, scheduledCount)
        assertEquals("", store.currentState.quickAppendDraft)
        val queued = captureQueue.allItems()
        assertEquals(1, queued.size)
        assertEquals(service.capturedIds.single(), queued.single().captureId)
        assertEquals("- Buy milk", queued.single().text)

        // 2. Permanent 400 does NOT queue and preserves draft
        service.captureHandler = { _, _, _, _ ->
            NativeQuickAppendOutcome.Failed("Payload too large")
        }
        store.updateQuickAppendDraft("Bad bullet")
        val failOutcome = store.appendQuickNote(
            text = "Bad bullet",
            profile = profile,
            captureQueue = captureQueue,
            isOnline = true,
            onEnqueuedToDisk = { scheduledCount += 1 },
        )
        assertTrue(failOutcome is NativeQuickAppendOutcome.Failed)
        assertEquals(1, scheduledCount)
        assertEquals(1, captureQueue.allItems().size)
        assertEquals("Bad bullet", store.currentState.quickAppendDraft)
        assertEquals("Payload too large", store.currentState.errorMessage)
    }

    @Test
    fun offlineCacheStrictlyObeysOptInToggleAndAppLockWipesStateAndRejectsStaleLoads() = runBlocking {
        val cacheRoot = tempFolder.newFolder("offline-cache")
        val toggle = InMemoryOfflineNotesToggleStore(initialEnabled = false)
        val cache = OfflineNotesCache(cacheRoot, XorTestCipher(), toggle)
        val service = FakeNotesService()
        service.treeHandler = { vId, hId ->
            NativeVaultTreeSnapshot(
                NativeNoteVault(vId, "Main", hId),
                listOf(NativeVaultTreeEntry("secret.md", isDir = false)),
            )
        }
        service.readHandler = { vId, path, hId ->
            NativeNoteDocument.fromRaw(vId, "Main", hId, path, content = "Top secret body", version = "sha_12345678")
        }

        val store = NativeNotesBrowserStore(service = service, offlineCache = cache)
        store.openVault(profile, "v1", "Main", null, initialNotePath = "secret.md", isOnline = true)

        // Toggle OFF -> ZERO disk files created
        assertEquals(0, cache.notes(profile.id).size)
        assertFalse(File(cacheRoot, "servers").exists())

        // Toggle ON -> persisted and readable offline
        cache.setEnabled(true)
        store.openNote(profile, "secret.md", pushHistory = false, isOnline = true)
        assertEquals(1, cache.notes(profile.id).size)

        // Stale in-flight response discarded after App Lock
        val gate = CompletableDeferred<Unit>()
        service.readHandler = { vId, path, hId ->
            gate.await()
            NativeNoteDocument.fromRaw(vId, "Main", hId, path, content = "Stale", version = "sha_87654321")
        }
        val inflight = async { store.openNote(profile, "secret.md", isOnline = true) }
        // Lock immediately before response completes
        store.setLocked(true)
        assertNull(store.currentState.activeDocument)
        assertTrue(store.currentState.entries.isEmpty())
        assertEquals("", store.currentState.quickAppendDraft)
        assertFalse(AppLockPolicy.allowsNativeNotesPresentation(isLocked = true))
        assertFalse(AppLockPolicy.allowsNativeNotesNetworkActivity(isLocked = true))
        gate.complete(Unit)
        inflight.await()
        assertNull(store.currentState.activeDocument)

        // Unlock and open offline -> falls back to encrypted cache
        store.setLocked(false)
        store.openVault(profile, "v1", "Main", null, initialNotePath = "secret.md", isOnline = false)
        assertTrue(store.currentState.isOfflineMode)
        assertEquals("Top secret body", store.currentState.activeDocument!!.content)

        // Logout wipes in-memory state including drafts and search query
        store.updateQuickAppendDraft("secret draft")
        store.updateSearchQuery("secret")
        store.setAuthenticated(false)
        assertFalse(store.currentState.isAuthenticated)
        assertNull(store.currentState.activeDocument)
        assertTrue(store.currentState.entries.isEmpty())
        assertEquals("", store.currentState.quickAppendDraft)
        assertEquals("", store.currentState.searchQuery)
    }

    @Test
    fun quickAppendFormatsResolvableWikilinksForTitleMismatchAndDuplicateBasenames() = runBlocking {
        val entries = listOf(
            NativeVaultTreeEntry("concepts/attention.md", isDir = false),
            NativeVaultTreeEntry("a/note.md", isDir = false),
            NativeVaultTreeEntry("b/note.md", isDir = false),
            NativeVaultTreeEntry("plain.md", isDir = false),
            NativeVaultTreeEntry("daily/2026-12-27.md", isDir = false),
        )
        val service = FakeNotesService()
        service.treeHandler = { vId, hId ->
            NativeVaultTreeSnapshot(NativeNoteVault(vId, "Main", hId), entries)
        }
        service.readHandler = { vId, path, hId ->
            val content = when (path) {
                "concepts/attention.md" -> "---\ntitle: Scaled Dot-Product Attention\n---\nBody"
                "b/note.md" -> "# Beta"
                else -> "# Plain"
            }
            NativeNoteDocument.fromRaw(vId, "Main", hId, path, content = content, version = "sha_v1_00000001")
        }

        val captureQueue = OfflineCaptureQueueStore(tempFolder.newFolder("capture-wikilinks"))
        val store = NativeNotesBrowserStore(service = service)
        store.openVault(profile, "v1", "Main", null, initialNotePath = "concepts/attention.md", isOnline = true)
        store.appendQuickNote(text = "Follow up", profile = profile, captureQueue = captureQueue, isOnline = true)

        store.openNote(profile, "b/note.md", isOnline = true)
        store.appendQuickNote(text = "Check beta", profile = profile, captureQueue = captureQueue, isOnline = true)

        store.openNote(profile, "plain.md", isOnline = true)
        store.appendQuickNote(text = "Short", profile = profile, captureQueue = captureQueue, isOnline = true)

        assertEquals(
            listOf(
                "- [[concepts/attention|Scaled Dot-Product Attention]]: Follow up",
                "- [[b/note|note]]: Check beta",
                "- [[plain]]: Short",
            ),
            service.capturedTexts,
        )

        val wikilinkRegex = Regex("""\[\[(.+?)]]""")
        val expectedPaths = listOf("concepts/attention.md", "b/note.md", "plain.md")
        service.capturedTexts.zip(expectedPaths).forEach { (bullet, expectedPath) ->
            val rawTarget = wikilinkRegex.find(bullet)!!.groupValues[1]
            val resolved = NativeWikilinkResolver.resolve(rawTarget, entries, sourcePath = "daily/2026-12-27.md")
            assertTrue("Expected $rawTarget to resolve", resolved is ResolvedNativeWikilink.Resolved)
            assertEquals(expectedPath, (resolved as ResolvedNativeWikilink.Resolved).path)
        }

        val specialTitleDoc = NativeNoteDocument.fromRaw(
            "v1", "Main", null, "dir/spec.md", content = "---\ntitle: A | [B]\n---\nBody", version = "sha_v1_00000001",
        )
        assertEquals("[[dir/spec|A - (B)]]", NativeNotesBrowserStore.formatWikilinkForDocument(specialTitleDoc))

        val specialPathDoc = NativeNoteDocument.fromRaw(
            "v1", "Main", null, "dir/[bad].md", content = "---\ntitle: Safe Title\n---\nBody", version = "sha_v1_00000001",
        )
        assertEquals("Safe Title", NativeNotesBrowserStore.formatWikilinkForDocument(specialPathDoc))
    }

    @Test
    fun notesDocumentHashEncodesSegmentsAndHostPrefix() {
        assertEquals(
            "#/notes/v1/dir/my%20note.md",
            FastPathRouteBuilder.notesDocumentHash("v1", "dir/my note.md"),
        )
        assertEquals(
            "#/h/node-1/notes/v1/dir/note.md",
            FastPathRouteBuilder.notesDocumentHash("v1", "dir/note.md", hostId = "node-1"),
        )
        val sel = FastPathTargetSelection.NotesVault("v1", "node-1", "Main", initialNotePath = "dir/note.md")
        assertEquals("#/h/node-1/notes/v1/dir/note.md", sel.fullWebHashRoute)
    }

    @OptIn(ExperimentalCoroutinesApi::class)
    @Test
    fun debouncedOnlineSearchMergesAndDeduplicatesWithLocalEntries() = runTest {
        val service = FakeNotesService()
        service.treeHandler = { vId, hId ->
            NativeVaultTreeSnapshot(
                NativeNoteVault(vId, "Main", hId),
                listOf(NativeVaultTreeEntry("kotlin-guide.md", isDir = false)),
            )
        }
        service.searchHandler = { _, _, _ ->
            listOf(
                NativeNoteSearchResult("v1", "Main", null, "kotlin-guide.md", "kotlin-guide", snippet = "dup"),
                NativeNoteSearchResult("v1", "Main", null, "coroutines.md", "coroutines", snippet = "mentions kotlin"),
            )
        }
        val store = NativeNotesBrowserStore(service = service, scope = this)
        store.openVault(profile, "v1", "Main", null, isOnline = true)
        store.updateSearchQuery("kotlin")
        store.scheduleOnlineSearch(profile, isOnline = true, coroutineScope = this)
        advanceTimeBy(300L)
        advanceUntilIdle()
        assertEquals(listOf("kotlin-guide.md", "coroutines.md"), store.currentState.mergedSearchResults.map { it.path })
    }
}
