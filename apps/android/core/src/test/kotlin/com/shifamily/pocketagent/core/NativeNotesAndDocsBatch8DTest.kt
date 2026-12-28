package com.shifamily.pocketagent.core

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.cancel
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.util.Base64

@OptIn(ExperimentalCoroutinesApi::class)
class NativeNotesAndDocsBatch8DTest {
    @get:Rule
    val tempFolder = TemporaryFolder()

    private val profile = ServerProfile(
        id = "srv-1",
        name = "Test Server",
        urlString = "https://pa.example.com",
        kind = ServerKind.STANDALONE,
        createdAtEpochMs = 0L,
    )

    private val hubProfile = ServerProfile(
        id = "hub-1",
        name = "Hub",
        urlString = "https://hub.example.com",
        kind = ServerKind.HUB,
        createdAtEpochMs = 0L,
    )

    private val cookieHeader = "pa_session=tok123"
    private val cookieProvider: (Origin) -> String? = { cookieHeader }

    private fun sampleDoc(
        vaultId: String = "v1",
        vaultName: String? = "Vault A",
        hostId: String? = null,
        path: String = "notes/plan.md",
        content: String = "# Plan\nHello",
        version: String = "1111222233334444",
        isOfflineFallback: Boolean = false,
    ): NativeNoteDocument = NativeNoteDocument.fromRaw(
        vaultId = vaultId,
        vaultName = vaultName,
        hostId = hostId,
        path = path,
        content = content,
        version = version,
        isOfflineFallback = isOfflineFallback,
    )

    private fun mockTransport(handler: suspend (HttpRequest) -> HttpResponse): HttpTransport =
        object : HttpTransport {
            override suspend fun execute(request: HttpRequest): HttpResponse = handler(request)
        }

    // ---- 1. AppLockPolicy Batch 8D Predicates ----

    @Test
    fun appLockPolicyGatesAllBatch8DSurfaces() {
        assertTrue(AppLockPolicy.allowsNoteEditorPresentation(false))
        assertFalse(AppLockPolicy.allowsNoteEditorPresentation(true))
        assertTrue(AppLockPolicy.allowsNoteEditorMutation(false))
        assertFalse(AppLockPolicy.allowsNoteEditorMutation(true))
        assertTrue(AppLockPolicy.allowsAnnotationsPresentation(false))
        assertFalse(AppLockPolicy.allowsAnnotationsPresentation(true))
        assertTrue(AppLockPolicy.allowsAnnotationsMutation(false))
        assertFalse(AppLockPolicy.allowsAnnotationsMutation(true))
        assertTrue(AppLockPolicy.allowsImportTriagePresentation(false))
        assertFalse(AppLockPolicy.allowsImportTriagePresentation(true))
        assertTrue(AppLockPolicy.allowsImportTriageMutation(false))
        assertFalse(AppLockPolicy.allowsImportTriageMutation(true))
        assertTrue(AppLockPolicy.allowsDocWorkspacesPresentation(false))
        assertFalse(AppLockPolicy.allowsDocWorkspacesPresentation(true))
        assertTrue(AppLockPolicy.allowsDocWorkspacesNetworkActivity(false))
        assertFalse(AppLockPolicy.allowsDocWorkspacesNetworkActivity(true))
    }

    // ---- 2. .obsidian/ & Protected Path Write Refusal ----

    @Test
    fun noteEditorRefusesObsidianAndProtectedAndNonMarkdownPaths() = runTest {
        val forbidden = listOf(
            ".obsidian/app.md",
            ".obsidian/workspace.json",
            ".OBSIDIAN/daily-notes.md",
            "sub/.obsidian/x.md",
            ".git/config.md",
            ".worktrees/a/note.md",
            ".annotations/note.md.json",
            ".pocketagent-notes/meta.md",
            "../escape.md",
            "/etc/passwd.md",
            "image.png",
            "drawing.ink",
            "",
        )
        for (bad in forbidden) {
            val req = NativeNoteEditorRequestBuilder.saveNoteRequest(
                baseUrlString = profile.urlString,
                hostId = null,
                vaultId = "v1",
                path = bad,
                content = "x",
                baseVersion = "11112222",
                cookieHeader = cookieHeader,
            )
            assertNull("Expected null request for forbidden path: $bad", req)
        }

        // Short baseVersion also refused.
        assertNull(
            NativeNoteEditorRequestBuilder.saveNoteRequest(
                profile.urlString, null, "v1", "ok.md", "hi", "short", cookieHeader,
            ),
        )

        var transportCalled = false
        val client = NativeNoteEditorClient(
            transport = mockTransport {
                transportCalled = true
                HttpResponse(200, "{}".toByteArray())
            },
            cookieHeaderProvider = cookieProvider,
        )
        val outcome = client.saveNote(profile, "v1", ".obsidian/app.md", "x", "11112222", null)
        assertTrue(outcome is NativeNoteSaveOutcome.ForbiddenPath)
        assertFalse(transportCalled)

        val store = NativeNoteEditorStore(service = client)
        assertFalse(store.beginEditing(sampleDoc(path = ".obsidian/secret.md")))
        assertFalse(store.currentState.isEditing)
        assertNotNull(store.currentState.errorMessage)
    }

    @Test
    fun noteEditorBuildsValidPutRequestWithOriginAndHostPrefix() {
        val req = NativeNoteEditorRequestBuilder.saveNoteRequest(
            baseUrlString = hubProfile.urlString,
            hostId = "dev01",
            vaultId = "vault-1",
            path = "dir/plan.md",
            content = "Hello 世界",
            baseVersion = "abcdef0123456789",
            cookieHeader = cookieHeader,
        )
        assertNotNull(req)
        assertEquals("PUT", req!!.method)
        assertEquals("https://hub.example.com/h/dev01/api/notes/vaults/vault-1/note", req.url)
        assertEquals("https://hub.example.com", req.headers["Origin"])
        assertEquals(cookieHeader, req.headers["Cookie"])
        val parsed = Json.parseToJsonElement(req.body!!.toString(Charsets.UTF_8)).jsonObject
        assertEquals("dir/plan.md", parsed["path"]!!.jsonPrimitive.content)
        assertEquals("Hello 世界", parsed["content"]!!.jsonPrimitive.content)
        assertEquals("abcdef0123456789", parsed["baseVersion"]!!.jsonPrimitive.content)
    }

    // ---- 3. baseVersion 409 Conflict, Explicit Confirmation & Wire-Snapshot Saves ----

    @Test
    fun noteEditorParks409ConflictAndRequiresExplicitConfirmationToKeepMine() = runTest {
        var putCount = 0
        val receivedBaseVersions = mutableListOf<String>()
        val client = NativeNoteEditorClient(
            transport = mockTransport { req ->
                when (req.method) {
                    "PUT" -> {
                        putCount += 1
                        val body = Json.parseToJsonElement(req.body!!.toString(Charsets.UTF_8)).jsonObject
                        receivedBaseVersions.add(body["baseVersion"]!!.jsonPrimitive.content)
                        if (putCount == 1) {
                            HttpResponse(
                                409,
                                """{"error":{"code":"version_conflict","message":"Edited elsewhere","conflict":{"currentVersion":"bbbb2222cccc3333","actorLabel":"Desktop"}}}"""
                                    .toByteArray(),
                            )
                        } else {
                            HttpResponse(
                                200,
                                """{"ok":true,"path":"notes/plan.md","version":"dddd4444eeee5555","size":12,"mtimeMs":999}"""
                                    .toByteArray(),
                            )
                        }
                    }
                    "GET" -> HttpResponse(
                        200,
                        """{"path":"notes/plan.md","name":"plan.md","content":"# Server copy","version":"bbbb2222cccc3333","size":13}"""
                            .toByteArray(),
                    )
                    else -> HttpResponse(404, ByteArray(0))
                }
            },
            cookieHeaderProvider = cookieProvider,
        )
        val store = NativeNoteEditorStore(service = client)
        assertTrue(store.beginEditing(sampleDoc(content = "v1", version = "aaaa1111aaaa1111")))
        store.updateDraftText("my local edit")

        val first = store.save(profile)
        assertTrue(first is NativeNoteSaveOutcome.VersionConflict)
        val parked = store.currentState.parkedConflict
        assertNotNull(parked)
        assertEquals("Desktop", parked!!.actorLabel)
        assertEquals("# Server copy", parked.serverContent)
        assertEquals("bbbb2222cccc3333", parked.resolvedServerVersion)
        assertFalse(store.currentState.canSave)

        // Calling save while conflict is parked refuses to overwrite.
        val blocked = store.save(profile)
        assertTrue(blocked is NativeNoteSaveOutcome.Failed)
        assertEquals(1, putCount)

        // Keep-mine without explicitConfirmation is refused.
        val unconfirmed = store.resolveConflictKeepMine(profile, explicitConfirmation = false)
        assertTrue(unconfirmed is NativeNoteSaveOutcome.Failed)
        assertEquals(1, putCount)

        // Keep-mine WITH explicitConfirmation succeeds using refreshed baseVersion.
        val resolved = store.resolveConflictKeepMine(profile, explicitConfirmation = true)
        assertTrue(resolved is NativeNoteSaveOutcome.Saved)
        assertNull(store.currentState.parkedConflict)
        assertEquals("dddd4444eeee5555", store.currentState.baseVersion)
        assertEquals(listOf("aaaa1111aaaa1111", "bbbb2222cccc3333"), receivedBaseVersions)
        assertFalse(store.currentState.isDirty)
    }

    @Test
    fun noteEditorResolveConflictReloadServerReplacesDraft() = runTest {
        val service = object : NativeNoteEditorService {
            override suspend fun saveNote(
                profile: ServerProfile, vaultId: String, path: String, content: String, baseVersion: String, hostId: String?,
            ) = NativeNoteSaveOutcome.VersionConflict(
                NativeNoteEditorConflict(path, baseVersion, "serverver123", "Web", "Conflict", content),
            )

            override suspend fun fetchLatestNote(
                profile: ServerProfile, vaultId: String, vaultName: String?, path: String, hostId: String?,
            ) = sampleDoc(content = "Authoritative", version = "serverver123")
        }
        val store = NativeNoteEditorStore(service)
        store.beginEditing(sampleDoc(content = "Initial", version = "initialver1"))
        store.updateDraftText("Stale local")
        store.save(profile)
        assertNotNull(store.currentState.parkedConflict)

        val latest = store.resolveConflictReloadServer(profile)
        assertNotNull(latest)
        assertEquals("Authoritative", store.currentState.draftText)
        assertEquals("Authoritative", store.currentState.originalContent)
        assertEquals("serverver123", store.currentState.baseVersion)
        assertNull(store.currentState.parkedConflict)
        assertFalse(store.currentState.isDirty)
    }

    @Test
    fun noteEditorWireSnapshotPreservesDirtyWhenTypingDuringInFlightSave() = runTest {
        val gate = CompletableDeferred<Unit>()
        var sentWireText: String? = null
        val service = object : NativeNoteEditorService {
            override suspend fun saveNote(
                profile: ServerProfile, vaultId: String, path: String, content: String, baseVersion: String, hostId: String?,
            ): NativeNoteSaveOutcome {
                sentWireText = content
                gate.await()
                return NativeNoteSaveOutcome.Saved(
                    NativeNoteSavedSnapshot(vaultId, hostId, path, content, "newver123456", content.length, 100.0, false),
                )
            }

            override suspend fun fetchLatestNote(
                profile: ServerProfile, vaultId: String, vaultName: String?, path: String, hostId: String?,
            ) = error("unused")
        }
        val store = NativeNoteEditorStore(service)
        store.beginEditing(sampleDoc(content = "base", version = "oldver123456"))
        store.updateDraftText("snapshot-1")

        val saveDeferred = async { store.save(profile) }
        runCurrent()
        assertEquals("snapshot-1", sentWireText)
        // User keeps typing while PUT is still in flight.
        store.updateDraftText("snapshot-1 + extra")
        gate.complete(Unit)

        val outcome = saveDeferred.await() as NativeNoteSaveOutcome.Saved
        assertEquals("snapshot-1", outcome.snapshot.content)
        assertEquals("snapshot-1", store.currentState.originalContent)
        assertEquals("snapshot-1 + extra", store.currentState.draftText)
        assertTrue(store.currentState.isDirty)
    }

    // ---- 4. Vault/Host Isolation & Dirty-Draft Preservation ----

    @Test
    fun noteEditorIsolatesDraftsAcrossVaultsAndHostsAndPreservesDirtyOnSwitch() {
        val noopService = object : NativeNoteEditorService {
            override suspend fun saveNote(
                profile: ServerProfile, vaultId: String, path: String, content: String, baseVersion: String, hostId: String?,
            ) = NativeNoteSaveOutcome.Failed("noop")

            override suspend fun fetchLatestNote(
                profile: ServerProfile, vaultId: String, vaultName: String?, path: String, hostId: String?,
            ) = error("noop")
        }
        val store = NativeNoteEditorStore(noopService)
        val docA = sampleDoc(vaultId = "v1", vaultName = "Alpha", hostId = "h1", path = "plan.md")
        val docB = sampleDoc(vaultId = "v2", vaultName = "Beta", hostId = "h1", path = "plan.md")
        val docH2 = sampleDoc(vaultId = "v1", vaultName = "Alpha", hostId = "h2", path = "plan.md")

        // Clean draft clears when switching vault or host.
        assertTrue(store.beginEditing(docA))
        assertTrue(store.currentState.matches(docA))
        assertFalse(store.currentState.matches(docB))
        assertFalse(store.currentState.matches(docH2))
        store.handleVaultScopeChanged("v2", "h1")
        assertFalse(store.currentState.isEditing)

        // Dirty draft survives vault & host switches without leaking.
        assertTrue(store.beginEditing(docA))
        store.updateDraftText("unsaved secret edit")
        store.handleVaultScopeChanged("v2", "h1")
        assertTrue(store.currentState.isEditing)
        assertTrue(store.currentState.hasUnsavedDraftOutside("v2", "h1"))
        assertFalse(store.currentState.matches(docB))
        assertEquals("plan (Alpha · h1)", store.currentState.unsavedDraftSummary)

        store.handleHostChanged("h2")
        assertTrue(store.currentState.isEditing)
        assertTrue(store.currentState.hasUnsavedDraftOutside(docH2))

        // beginEditing refuses silent discard of dirty draft unless explicitly confirmed.
        assertFalse(store.beginEditing(docB, discardExistingDirtyDraft = false))
        assertTrue(store.currentState.matches(docA))
        assertEquals("unsaved secret edit", store.currentState.draftText)

        // Re-opening same (vault, host, path) preserves draft.
        assertTrue(store.beginEditing(docA, discardExistingDirtyDraft = false))
        assertEquals("unsaved secret edit", store.currentState.draftText)

        // Explicit discard opens the new document.
        assertTrue(store.beginEditing(docB, discardExistingDirtyDraft = true))
        assertTrue(store.currentState.matches(docB))
        assertFalse(store.currentState.isDirty)
    }

    @Test
    fun notesBrowserStoreApplyQuickEditorSaveStrictlyMatchesVaultHostPath() = runTest {
        val docA = sampleDoc(vaultId = "v1", hostId = "h1", path = "plan.md", content = "old", version = "ver111111")
        val notesService = object : NativeNotesService {
            override suspend fun fetchVaults(profile: ServerProfile, hostId: String?) = emptyList<NativeNoteVault>()
            override suspend fun fetchVaultTree(profile: ServerProfile, vaultId: String, hostId: String?) =
                NativeVaultTreeSnapshot(NativeNoteVault(vaultId, "A", hostId), emptyList())
            override suspend fun readNote(
                profile: ServerProfile, vaultId: String, vaultName: String?, path: String, hostId: String?,
            ) = docA
            override suspend fun toggleTask(
                profile: ServerProfile, vaultId: String, path: String, line: Int, baseVersion: String, hostId: String?,
            ) = NativeTaskToggleOutcome.Failed("noop")
            override suspend fun captureQuickBullet(
                profile: ServerProfile, vaultId: String, text: String, captureId: String, attachmentIds: List<String>, hostId: String?,
            ) = NativeQuickAppendOutcome.Failed("noop")
            override suspend fun searchNotes(profile: ServerProfile, vaultId: String, query: String, hostId: String?) =
                emptyList<NativeNoteSearchResult>()
        }
        val browser = NativeNotesBrowserStore(notesService)
        browser.openVault(hubProfile, "v1", "A", "h1", initialNotePath = "plan.md")

        // Mismatched vault/host/path must be ignored.
        browser.applyQuickEditorSave("v2", "h1", "plan.md", "wrong", "ver222222", 5, 1.0, hubProfile)
        browser.applyQuickEditorSave("v1", "h2", "plan.md", "wrong", "ver222222", 5, 1.0, hubProfile)
        browser.applyQuickEditorSave("v1", "h1", "other.md", "wrong", "ver222222", 5, 1.0, hubProfile)
        assertEquals("old", browser.currentState.activeDocument?.content)

        // Exact match updates content & version.
        browser.applyQuickEditorSave("v1", "h1", "plan.md", "---\ntitle: New Title\n---\nupdated", "ver222222", 31, 2.0, hubProfile)
        assertEquals("New Title", browser.currentState.activeDocument?.title)
        assertEquals("ver222222", browser.currentState.activeDocument?.version)
    }

    // ---- 5. Markdown Formatter, Wikilink Autocomplete & CJK/IME Sync Policy ----

    @Test
    fun markdownFormatterAndWikilinkAutocompleteAndImePolicy() {
        val h = NativeMarkdownEditorFormatter.apply(NativeMarkdownToolbarAction.Heading(2), "Hello", 5, 0)
        assertEquals("## Hello", h.text)
        val hToggle = NativeMarkdownEditorFormatter.apply(NativeMarkdownToolbarAction.Heading(2), h.text, 8, 0)
        assertEquals("Hello", hToggle.text)
        val hSwap = NativeMarkdownEditorFormatter.apply(NativeMarkdownToolbarAction.Heading(3), "## Hello", 4, 0)
        assertEquals("### Hello", hSwap.text)

        val task = NativeMarkdownEditorFormatter.apply(NativeMarkdownToolbarAction.TaskCheckbox, "Buy milk", 2, 0)
        assertEquals("- [ ] Buy milk", task.text)

        val bold = NativeMarkdownEditorFormatter.apply(NativeMarkdownToolbarAction.Bold, "hi word!", 3, 4)
        assertEquals("hi **word**!", bold.text)

        val token = NativeMarkdownEditorFormatter.activeWikilinkToken("See [[pla", 9)
        assertNotNull(token)
        assertEquals("pla", token!!.query)
        assertNull(NativeMarkdownEditorFormatter.activeWikilinkToken("See [[done]] ", 13))

        val entries = listOf(
            NativeVaultTreeEntry(path = "Plan.md", isDir = false),
            NativeVaultTreeEntry(path = "work/Notes.md", isDir = false),
            NativeVaultTreeEntry(path = "home/Notes.md", isDir = false),
            NativeVaultTreeEntry(path = ".obsidian/Plan.md", isDir = false),
        )
        val suggestions = NativeMarkdownEditorFormatter.wikilinkSuggestions("not", entries)
        assertEquals(2, suggestions.size)
        assertTrue(suggestions.all { it.insertTarget.contains('/') })
        assertTrue(NativeMarkdownEditorFormatter.wikilinkSuggestions("pla", entries).none { it.path.contains(".obsidian") })

        val completed = NativeMarkdownEditorFormatter.completeWikilink(
            NativeWikilinkSuggestion("Plan.md", "Plan", "Plan"),
            token,
            "See [[pla]] end",
        )
        assertEquals("See [[Plan]] end", completed.text)

        // CJK IME policy blocks overwrites while composing.
        assertFalse(NativeMarkdownIMESyncPolicy.shouldApplyExternalTextUpdate(true, "ni", "你好"))
        assertTrue(NativeMarkdownIMESyncPolicy.shouldApplyExternalTextUpdate(false, "ni", "你好"))
        assertFalse(NativeMarkdownIMESyncPolicy.shouldApplyExternalSelection(true, false))
        assertFalse(NativeMarkdownIMESyncPolicy.shouldPublishSelectionChange(true, false))
        assertTrue(NativeMarkdownIMESyncPolicy.shouldPublishSelectionChange(false, false))
    }

    // ---- 6. Annotations Sidecar Decoding & Read-Only Guard ----

    @Test
    fun annotationsDecoderFailsClosedAndSkipsDeletedAndUnknownKinds() {
        val okJson = """
            {
              "path": "notes/a.md",
              "version": "12345678abcd",
              "state": "ok",
              "annotations": [
                {"id": "a1", "kind": "highlight", "color": "blue", "quote": {"exact": "key point"}},
                {"id": "a2", "kind": "remark", "deleted": true, "quote": {"exact": "gone"}},
                {"id": "a3", "kind": "future_kind", "quote": {"exact": "skip"}}
              ]
            }
        """.trimIndent()
        val parsed = NativeAnnotationsDecoder.decodeListResponse(okJson)
        assertEquals(NativeNoteAnnotationSidecarState.OK, parsed.state)
        assertFalse(parsed.isReadOnly)
        assertEquals(1, parsed.annotations.size)
        assertEquals(NativeNoteAnnotationColor.BLUE, parsed.annotations.first().color)

        // Unknown / missing state fails closed to INVALID (read-only).
        val unknown = NativeAnnotationsDecoder.decodeListResponse("""{"path":"a.md","state":"v99_unknown"}""")
        assertTrue(unknown.isReadOnly)
        val missing = NativeAnnotationsDecoder.decodeListResponse("""{"path":"a.md"}""")
        assertTrue(missing.isReadOnly)
    }

    @Test
    fun annotationsCreateExplicitlySerializesNullBaseVersionAndStoreEnforcesReadOnlyGuard() = runTest {
        val draft = NativeAnnotationDraft(
            kind = NativeNoteAnnotationKind.HIGHLIGHT,
            color = NativeNoteAnnotationColor.YELLOW,
            quoteExact = "important line",
        )
        val req = NativeAnnotationsRequestBuilder.createRequest(
            baseUrlString = profile.urlString,
            hostId = null,
            vaultId = "v1",
            path = "notes/a.md",
            baseVersion = null,
            draft = draft,
            cookieHeader = cookieHeader,
        )
        assertNotNull(req)
        val obj = Json.parseToJsonElement(req!!.body!!.toString(Charsets.UTF_8)).jsonObject
        assertTrue("baseVersion key must be present", obj.containsKey("baseVersion"))
        assertEquals(JsonNull, obj["baseVersion"])

        // .obsidian/ refused.
        assertNull(
            NativeAnnotationsRequestBuilder.createRequest(
                profile.urlString, null, "v1", ".obsidian/a.md", null, draft, cookieHeader,
            ),
        )

        var createCalled = false
        val service = object : NativeAnnotationsService {
            override suspend fun listAnnotations(profile: ServerProfile, vaultId: String, path: String, hostId: String?) =
                NativeNoteAnnotationsList(path, emptyList(), null, NativeNoteAnnotationSidecarState.INVALID, "Corrupt JSON")
            override suspend fun createAnnotation(
                profile: ServerProfile, vaultId: String, path: String, baseVersion: String?, draft: NativeAnnotationDraft, hostId: String?,
            ): NativeAnnotationActionOutcome {
                createCalled = true
                return NativeAnnotationActionOutcome.Failed("should not run")
            }
            override suspend fun updateAnnotation(
                profile: ServerProfile, vaultId: String, annotationId: String, path: String, baseVersion: String, draft: NativeAnnotationDraft, hostId: String?,
            ) = NativeAnnotationActionOutcome.Failed("should not run")
            override suspend fun deleteAnnotation(
                profile: ServerProfile, vaultId: String, annotationId: String, path: String, baseVersion: String, hostId: String?,
            ) = NativeAnnotationActionOutcome.Failed("should not run")
        }
        val store = NativeAnnotationsStore(service)
        store.load(profile, "v1", "notes/a.md", null)
        assertTrue(store.currentState.isSidecarReadOnly)
        assertFalse(store.currentState.canMutateAnnotations)
        val outcome = store.createAnnotation(draft, profile)
        assertTrue(outcome is NativeAnnotationActionOutcome.ReadOnlyInvalidSidecar)
        assertFalse(createCalled)

        // Ask Vault AI formatter includes quote and remark.
        val ann = NativeNoteAnnotation(
            id = "a1",
            kind = NativeNoteAnnotationKind.REMARK,
            body = "Check benchmark",
            quote = NativeNoteAnnotationQuote(exact = "latency < 10ms"),
        )
        val prompt = NativeAnnotationsAskAIFormatter.formatQuotedPrompt("Perf", "docs/perf.md", ann)
        assertTrue(prompt.contains("> latency < 10ms"))
        assertTrue(prompt.contains("Check benchmark"))
        assertTrue(prompt.contains("docs/perf.md"))
    }

    // ---- 7. Import Triage Batch State Transitions & Error Preservation ----

    @Test
    fun importTriageTransitionValidatorAndBatchRequest() {
        assertNotNull(NativeImportTriageTransitionValidator.validateBatchPatch(NativeImportBatchPatch(emptyList())))
        assertNotNull(NativeImportTriageTransitionValidator.validateBatchPatch(NativeImportBatchPatch(listOf("i1"))))
        assertNotNull(
            NativeImportTriageTransitionValidator.validateBatchPatch(
                NativeImportBatchPatch(listOf("i1"), status = NativeVaultImportBatchStatus.APPROVED, restore = true),
            ),
        )
        assertNotNull(
            NativeImportTriageTransitionValidator.validateBatchPatch(
                NativeImportBatchPatch(listOf("i1"), status = NativeVaultImportBatchStatus.APPROVED, chosenCategory = "skip"),
            ),
        )

        val imported = NativeVaultImportItem("1", "v1", "s1", title = "Done", status = NativeVaultImportItemStatus.IMPORTED)
        assertEquals(
            NativeVaultImportRefusalReason.ALREADY_IMPORTED,
            NativeImportTriageTransitionValidator.evaluateTransition(
                imported, NativeImportBatchPatch(listOf("1"), status = NativeVaultImportBatchStatus.SKIPPED),
            )?.reason,
        )

        val deleted = NativeVaultImportItem("2", "v1", "s1", title = "Gone", status = NativeVaultImportItemStatus.DELETED_UPSTREAM)
        assertEquals(
            NativeVaultImportRefusalReason.DELETED_UPSTREAM,
            NativeImportTriageTransitionValidator.evaluateTransition(
                deleted, NativeImportBatchPatch(listOf("2"), status = NativeVaultImportBatchStatus.APPROVED),
            )?.reason,
        )

        val purged = NativeVaultImportItem("3", "v1", "s1", title = "Old", status = NativeVaultImportItemStatus.SKIPPED, hasRawHtml = false)
        assertEquals(
            NativeVaultImportRefusalReason.CONTENT_PURGED,
            NativeImportTriageTransitionValidator.evaluateTransition(
                purged, NativeImportBatchPatch(listOf("3"), status = NativeVaultImportBatchStatus.APPROVED),
            )?.reason,
        )
        assertNull(
            NativeImportTriageTransitionValidator.evaluateTransition(
                purged, NativeImportBatchPatch(listOf("3"), status = NativeVaultImportBatchStatus.PENDING, restore = true),
            ),
        )

        val skipCat = NativeVaultImportItem("4", "v1", "s1", title = "S", chosenCategory = "skip")
        assertEquals(
            NativeVaultImportRefusalReason.INVALID_TRANSITION,
            NativeImportTriageTransitionValidator.evaluateTransition(
                skipCat, NativeImportBatchPatch(listOf("4"), status = NativeVaultImportBatchStatus.APPROVED),
            )?.reason,
        )

        val clearReq = NativeImportTriageRequestBuilder.batchUpdateRequest(
            profile.urlString, null, "v1",
            NativeImportBatchPatch(listOf("4"), clearChosenCategory = true),
            cookieHeader,
        )
        assertNotNull(clearReq)
        val obj = Json.parseToJsonElement(clearReq!!.body!!.toString(Charsets.UTF_8)).jsonObject
        assertEquals(JsonNull, obj["chosenCategory"])
    }

    @Test
    fun importTriagePreservesSyncErrorAcrossRefreshAndPollsJob() = runTest {
        var polls = 0
        val service = object : NativeImportTriageService {
            override suspend fun listImports(
                profile: ServerProfile, vaultId: String, status: NativeVaultImportStatusFilter, category: String?, searchQuery: String?, hostId: String?,
            ) = NativeVaultImportsList(
                vaultId = vaultId, total = 1, limit = 100, offset = 0, hasMore = false,
                items = listOf(NativeVaultImportItem("i1", vaultId, "rss", title = "Clip")),
                byStatus = NativeVaultImportStatusCounts(pending = 1),
            )
            override suspend fun syncSource(
                profile: ServerProfile, vaultId: String, sourceId: String, mode: NativeVaultImportSyncMode, hostId: String?,
            ) = NativeVaultImportSyncResult(false, sourceId, 0, authRequired = true)
            override suspend fun batchUpdate(
                profile: ServerProfile, vaultId: String, patch: NativeImportBatchPatch, hostId: String?,
            ) = NativeVaultImportBatchResult(vaultId, patch.ids.size, patch.ids)
            override suspend fun classifyPending(
                profile: ServerProfile, vaultId: String, ids: List<String>?, hostId: String?,
            ) = NativeVaultImportClassifyResult("gpt", 1, 1, errors = listOf("rate limit warning"))
            override suspend fun startMaterialize(
                profile: ServerProfile, vaultId: String, itemIds: List<String>?, hostId: String?,
            ) = NativeVaultImportJobProgress("job-1", vaultId, NativeVaultImportJobStatus.RUNNING, total = 1)
            override suspend fun getJobProgress(
                profile: ServerProfile, vaultId: String, jobId: String, hostId: String?,
            ): NativeVaultImportJobProgress {
                polls += 1
                return NativeVaultImportJobProgress(
                    jobId, vaultId, NativeVaultImportJobStatus.COMPLETED, total = 1, processed = 1, succeeded = 1,
                )
            }
        }
        val store = NativeImportTriageStore(service = service, scope = this, pollIntervalMs = 50L)
        store.load(profile, "v1", "Vault", null)
        assertEquals(1, store.currentState.items.size)

        store.syncSource("rss", profile = profile)
        assertNotNull(store.currentState.errorMessage)
        assertTrue(store.currentState.errorMessage!!.contains("requires authentication"))

        store.classifyPending(profile)
        assertEquals("rate limit warning", store.currentState.errorMessage)

        store.startMaterialize(profile = profile, pollScope = this)
        advanceTimeBy(100L)
        runCurrent()
        assertEquals(1, polls)
        assertEquals(NativeVaultImportJobStatus.COMPLETED, store.currentState.activeJob?.status)
    }

    // ---- 8. Document Workspaces Path Sanitization & QuickLook Request ----

    @Test
    fun docWorkspacePathSanitizationAndQuickLookRequest() {
        val rejected = listOf(
            "",
            "   ",
            "/etc/passwd",
            "docs\\secret.pdf",
            "../outside.pdf",
            "a/../b.pdf",
            "./a.pdf",
            ".obsidian/config.json",
            ".git/HEAD",
            ".worktrees/wt/a.pdf",
            ".annotations/a.json",
            ".pocketagent-index/db",
            "dir/file\u0000.pdf",
            "dir/file\n.pdf",
            "a".repeat(1025),
            "bad\uD800.pdf",
        )
        for (bad in rejected) {
            assertNull("Expected null for unsafe doc path: $bad", NativeDocWorkspacePathPolicy.sanitizeRelativePath(bad))
        }

        assertEquals("reports/q4/summary.pdf", NativeDocWorkspacePathPolicy.sanitizeRelativePath("reports/q4/summary.pdf"))
        assertEquals("application/pdf", NativeDocWorkspacePathPolicy.mimeType("a.pdf"))
        assertTrue(NativeDocWorkspacePathPolicy.supportsInkMarkup("a.pdf"))
        assertFalse(NativeDocWorkspacePathPolicy.supportsInkMarkup("sheet.xlsx"))
        assertTrue(NativeDocWorkspacePathPolicy.supportsQuickLook("sheet.xlsx"))

        val ql = NativeDocWorkspacesRequestBuilder.buildQuickLookRequest(
            baseUrlString = hubProfile.urlString,
            hostId = "node-1",
            workspaceId = "ws-1",
            path = "reports/q4.pdf",
            requestId = "docws_test1",
        )
        assertNotNull(ql)
        assertEquals("application/pdf", ql!!.mimeType)
        assertTrue(ql.allowMarkup)
        assertTrue(ql.url.startsWith("https://hub.example.com/h/node-1/api/doc-workspaces/ws-1/files/download?"))
        assertTrue(ql.url.contains("inline=1"))
        assertNull(
            NativeDocWorkspacesRequestBuilder.buildQuickLookRequest(
                hubProfile.urlString, "node-1", "ws-1", "../escape.pdf",
            ),
        )
    }

    @Test
    fun docWorkspacesStoreFolderNavigationAndBreadcrumbs() = runTest {
        val ws = NativeDocWorkspace("ws1", "Finance")
        val service = object : NativeDocWorkspacesService {
            override suspend fun listWorkspaces(profile: ServerProfile, hostId: String?, hostLabel: String?) = listOf(ws)
            override suspend fun listFiles(profile: ServerProfile, workspaceId: String, hostId: String?, hostLabel: String?) =
                NativeDocWorkspaceFilesSnapshot(
                    workspace = ws,
                    entries = listOf(
                        NativeDocFileEntry("2026/q1/report.pdf", isDir = false, kind = NativeDocFileKind.PDF),
                        NativeDocFileEntry("README.txt", isDir = false, kind = NativeDocFileKind.TEXT),
                    ),
                )
            override suspend fun search(profile: ServerProfile, workspaceId: String, query: String, pathPrefix: String?, hostId: String?) =
                NativeDocSearchResponse(query, "keyword", hits = emptyList())
            override suspend fun previewFile(profile: ServerProfile, workspaceId: String, path: String, hostId: String?) =
                NativeDocFilePreview(path, "README.txt", 2, NativeDocFileKind.TEXT, "text", text = "hi")
        }
        val store = NativeDocWorkspacesStore(service)
        store.refreshWorkspaces(profile, null)
        assertEquals(1, store.currentState.workspaces.size)

        store.openWorkspace(profile, "ws1", "Finance", null)
        val rootEntries = store.currentState.currentFolderEntries
        assertEquals(2, rootEntries.size)
        assertTrue(rootEntries[0].isDir && rootEntries[0].name == "2026")
        assertFalse(rootEntries[1].isDir)

        store.navigateToFolder("../escape")
        assertEquals("", store.currentState.currentFolderPath)

        store.navigateToFolder("2026/q1")
        assertEquals(listOf("2026", "q1"), store.currentState.breadcrumbSegments.map { it.label })
        assertEquals(listOf("report.pdf"), store.currentState.currentFolderEntries.map { it.name })
        store.navigateUp()
        assertEquals("2026", store.currentState.currentFolderPath)
    }

    // ---- 9. App Lock, Logout, Server Switch & Temp-Dir Memory Wipes ----

    @Test
    fun appLockAndLogoutAndServerSwitchWipeAllBatch8DStoresAndStaging() = runTest {
        val editor = NativeNoteEditorStore(
            object : NativeNoteEditorService {
                override suspend fun saveNote(
                    profile: ServerProfile, vaultId: String, path: String, content: String, baseVersion: String, hostId: String?,
                ) = NativeNoteSaveOutcome.Failed("noop")
                override suspend fun fetchLatestNote(
                    profile: ServerProfile, vaultId: String, vaultName: String?, path: String, hostId: String?,
                ) = error("noop")
            },
        )
        val annotations = NativeAnnotationsStore(
            object : NativeAnnotationsService {
                override suspend fun listAnnotations(profile: ServerProfile, vaultId: String, path: String, hostId: String?) =
                    NativeNoteAnnotationsList(
                        path,
                        listOf(NativeNoteAnnotation("a1", NativeNoteAnnotationKind.HIGHLIGHT, quote = NativeNoteAnnotationQuote("hi"))),
                        "ver12345678",
                        NativeNoteAnnotationSidecarState.OK,
                    )
                override suspend fun createAnnotation(
                    profile: ServerProfile, vaultId: String, path: String, baseVersion: String?, draft: NativeAnnotationDraft, hostId: String?,
                ) = NativeAnnotationActionOutcome.Failed("noop")
                override suspend fun updateAnnotation(
                    profile: ServerProfile, vaultId: String, annotationId: String, path: String, baseVersion: String, draft: NativeAnnotationDraft, hostId: String?,
                ) = NativeAnnotationActionOutcome.Failed("noop")
                override suspend fun deleteAnnotation(
                    profile: ServerProfile, vaultId: String, annotationId: String, path: String, baseVersion: String, hostId: String?,
                ) = NativeAnnotationActionOutcome.Failed("noop")
            },
        )
        val imports = NativeImportTriageStore(
            object : NativeImportTriageService {
                override suspend fun listImports(
                    profile: ServerProfile, vaultId: String, status: NativeVaultImportStatusFilter, category: String?, searchQuery: String?, hostId: String?,
                ) = NativeVaultImportsList(
                    vaultId, 1, 100, 0, false,
                    listOf(NativeVaultImportItem("i1", vaultId, "s1", title = "Secret")),
                )
                override suspend fun syncSource(
                    profile: ServerProfile, vaultId: String, sourceId: String, mode: NativeVaultImportSyncMode, hostId: String?,
                ) = NativeVaultImportSyncResult(true, sourceId, 0)
                override suspend fun batchUpdate(
                    profile: ServerProfile, vaultId: String, patch: NativeImportBatchPatch, hostId: String?,
                ) = NativeVaultImportBatchResult(vaultId, 0)
                override suspend fun classifyPending(
                    profile: ServerProfile, vaultId: String, ids: List<String>?, hostId: String?,
                ) = NativeVaultImportClassifyResult(null, 0, 0)
                override suspend fun startMaterialize(
                    profile: ServerProfile, vaultId: String, itemIds: List<String>?, hostId: String?,
                ) = NativeVaultImportJobProgress("j1", vaultId, NativeVaultImportJobStatus.COMPLETED, 0)
                override suspend fun getJobProgress(
                    profile: ServerProfile, vaultId: String, jobId: String, hostId: String?,
                ) = NativeVaultImportJobProgress(jobId, vaultId, NativeVaultImportJobStatus.COMPLETED, 0)
            },
        )
        val docs = NativeDocWorkspacesStore(
            object : NativeDocWorkspacesService {
                override suspend fun listWorkspaces(profile: ServerProfile, hostId: String?, hostLabel: String?) =
                    listOf(NativeDocWorkspace("ws1", "Private"))
                override suspend fun listFiles(profile: ServerProfile, workspaceId: String, hostId: String?, hostLabel: String?) =
                    NativeDocWorkspaceFilesSnapshot(NativeDocWorkspace("ws1", "Private"), emptyList())
                override suspend fun search(profile: ServerProfile, workspaceId: String, query: String, pathPrefix: String?, hostId: String?) =
                    NativeDocSearchResponse(query, "keyword", hits = emptyList())
                override suspend fun previewFile(profile: ServerProfile, workspaceId: String, path: String, hostId: String?) =
                    NativeDocFilePreview(path, "a.txt", 1, NativeDocFileKind.TEXT, "text", text = "s")
            },
        )

        val baseDir = File(tempFolder.root, "ql")
        val staging = QuickLookTempStaging(baseDir)

        suspend fun populate() {
            editor.setLocked(false)
            editor.setAuthenticated(true)
            annotations.setLocked(false)
            annotations.setAuthenticated(true)
            imports.setLocked(false)
            imports.setAuthenticated(true)
            docs.setLocked(false)
            docs.setAuthenticated(true)

            editor.beginEditing(sampleDoc(content = "secret"))
            editor.updateDraftText("dirty secret")
            annotations.load(profile, "v1", "notes/a.md", null)
            imports.load(profile, "v1", "Vault", null)
            docs.refreshWorkspaces(profile, null)
            docs.openWorkspace(profile, "ws1", "Private", null)
            docs.loadInlinePreview(profile, "a.txt")
            assertTrue(editor.currentState.hasUnsavedChanges)
            assertEquals(1, annotations.currentState.annotations.size)
            assertEquals(1, imports.currentState.items.size)
            assertNotNull(docs.currentState.activeInlinePreview)
        }

        fun assertAllEmpty() {
            assertFalse(editor.currentState.isEditing)
            assertEquals("", editor.currentState.draftText)
            assertTrue(annotations.currentState.annotations.isEmpty())
            assertTrue(imports.currentState.items.isEmpty())
            assertTrue(docs.currentState.workspaces.isEmpty())
            assertNull(docs.currentState.activeWorkspace)
            assertNull(docs.currentState.activeInlinePreview)
        }

        // App Lock wipe + temp-dir wipe
        populate()
        val staged = staging.stage(byteArrayOf(0x25, 0x50, 0x44, 0x46, 0x2D), "secret.pdf", "application/pdf")
        assertTrue(staged.file.exists())
        editor.setLocked(true)
        annotations.setLocked(true)
        imports.setLocked(true)
        docs.setLocked(true)
        staging.cleanupAll()
        assertAllEmpty()
        assertFalse(staged.previewDir.exists())

        // While locked, mutations/loads are refused.
        assertFalse(editor.beginEditing(sampleDoc()))
        assertEquals(NativeAnnotationActionOutcome.DeniedWhileLocked, annotations.createAnnotation(NativeAnnotationDraft(quoteExact = "q"), profile))

        // Logout wipe
        populate()
        editor.setAuthenticated(false)
        annotations.setAuthenticated(false)
        imports.setAuthenticated(false)
        docs.setAuthenticated(false)
        assertAllEmpty()

        // Server switch wipe (even dirty drafts!)
        populate()
        editor.handleServerSwitched()
        annotations.handleServerSwitched()
        imports.handleServerSwitched()
        docs.handleServerSwitched()
        assertAllEmpty()

        // Server delete wipe
        populate()
        editor.handleServerDeleted()
        annotations.handleServerDeleted()
        imports.handleServerDeleted()
        docs.handleServerDeleted()
        assertAllEmpty()
    }

    // ---- 10. Round 1 Rework: Doc Workspace Markup Export & Request-Generation Guards ----

    @Test
    fun docWorkspacesMarkupExportStagesTemporarilyAndRejectsInvalidPayloads() {
        val pdfBytes = "%PDF-1.4\nmarked-up".toByteArray()
        val payload = QuickLookResultPayload.doneAnnotated(
            requestId = "docws_1",
            filename = "../escape/report.pdf",
            mimeType = "application/pdf",
            dataBase64 = Base64.getEncoder().encodeToString(pdfBytes),
            byteLength = pdfBytes.size,
            createdAt = "2026-12-27T00:00:00Z",
        )
        val extracted = NativeDocWorkspacesMarkupExportHelper.extractMarkedUpExport(payload)
        assertNotNull(extracted)
        assertEquals("application/pdf", extracted!!.mimeType)
        assertFalse(extracted.filename.contains(".."))
        assertFalse(extracted.filename.contains("/"))
        assertArrayEquals(pdfBytes, extracted.bytes)

        val staging = QuickLookTempStaging(File(tempFolder.root, "markup-stage"))
        val stagedPair = NativeDocWorkspacesMarkupExportHelper.stageMarkedUpExport(payload, staging)
        assertNotNull(stagedPair)
        val (stagedFile, stagedMime) = stagedPair!!
        assertEquals("application/pdf", stagedMime)
        assertTrue(stagedFile.file.exists())
        assertArrayEquals(pdfBytes, stagedFile.file.readBytes())
        staging.cleanup(stagedFile.previewDir)
        assertFalse(stagedFile.previewDir.exists())

        // Cancelled, non-markup MIME, invalid base64, and oversized payloads must be rejected.
        assertNull(
            NativeDocWorkspacesMarkupExportHelper.extractMarkedUpExport(
                QuickLookResultPayload.cancelled("docws_1", QuickLookCancelReason.UNMODIFIED),
            ),
        )
        assertNull(
            NativeDocWorkspacesMarkupExportHelper.extractMarkedUpExport(
                payload.copy(mimeType = "text/plain"),
            ),
        )
        assertNull(
            NativeDocWorkspacesMarkupExportHelper.extractMarkedUpExport(
                payload.copy(dataBase64 = "!!!not-base64!!!"),
            ),
        )
        val oversizedB64 = "A".repeat(((QuickLookLimits.MAX_ANNOTATED_RETURN_BYTES / 3) + 10) * 4)
        assertNull(
            NativeDocWorkspacesMarkupExportHelper.extractMarkedUpExport(
                payload.copy(dataBase64 = oversizedB64),
            ),
        )
    }

    @Test
    fun docWorkspacesStoreDropsStaleResponsesAcrossWorkspacesSearchAndPreview() = runTest {
        val slowHostGate = CompletableDeferred<Unit>()
        val slowWs1FilesGate = CompletableDeferred<Unit>()
        val slowPreviewGate = CompletableDeferred<Unit>()
        val slowSearchGate = CompletableDeferred<Unit>()

        val wsA = NativeDocWorkspace("wsA", "Workspace A")
        val wsB = NativeDocWorkspace("wsB", "Workspace B")
        val service = object : NativeDocWorkspacesService {
            override suspend fun listWorkspaces(profile: ServerProfile, hostId: String?, hostLabel: String?): List<NativeDocWorkspace> {
                if (hostId == "hostA") {
                    slowHostGate.await()
                    return listOf(NativeDocWorkspace("wsOld", "Host A Docs", hostId = "hostA"))
                }
                return listOf(NativeDocWorkspace("wsNew", "Host B Docs", hostId = "hostB"))
            }

            override suspend fun listFiles(
                profile: ServerProfile, workspaceId: String, hostId: String?, hostLabel: String?,
            ): NativeDocWorkspaceFilesSnapshot {
                if (workspaceId == "wsA") {
                    slowWs1FilesGate.await()
                    return NativeDocWorkspaceFilesSnapshot(wsA, listOf(NativeDocFileEntry("a.pdf", isDir = false)))
                }
                return NativeDocWorkspaceFilesSnapshot(wsB, listOf(NativeDocFileEntry("b.pdf", isDir = false)))
            }

            override suspend fun search(
                profile: ServerProfile, workspaceId: String, query: String, pathPrefix: String?, hostId: String?,
            ): NativeDocSearchResponse {
                if (query == "slow") {
                    slowSearchGate.await()
                    return NativeDocSearchResponse(query, "keyword", hits = listOf(NativeDocSearchHit("old.pdf", NativeDocFileKind.PDF)))
                }
                return NativeDocSearchResponse(query, "keyword", hits = listOf(NativeDocSearchHit("fresh.pdf", NativeDocFileKind.PDF)))
            }

            override suspend fun previewFile(
                profile: ServerProfile, workspaceId: String, path: String, hostId: String?,
            ): NativeDocFilePreview {
                if (path == "slow.txt") {
                    slowPreviewGate.await()
                }
                return NativeDocFilePreview(path, path, 4, NativeDocFileKind.TEXT, "text", text = "content:$path")
            }
        }
        val store = NativeDocWorkspacesStore(service = service, scope = this)

        // 1. Stale hostA workspace list cannot overwrite hostB workspace list.
        val slowHostJob = async { store.refreshWorkspaces(hubProfile, "hostA") }
        runCurrent()
        store.refreshWorkspaces(hubProfile, "hostB")
        assertEquals(listOf("wsNew"), store.currentState.workspaces.map { it.workspaceId })
        slowHostGate.complete(Unit)
        slowHostJob.await()
        assertEquals(listOf("wsNew"), store.currentState.workspaces.map { it.workspaceId })

        // 2. Stale wsA file listing cannot overwrite wsB.
        val slowFilesJob = async { store.openWorkspace(profile, "wsA", "Workspace A", null) }
        runCurrent()
        store.openWorkspace(profile, "wsB", "Workspace B", null)
        assertEquals("wsB", store.currentState.activeWorkspace?.workspaceId)
        assertEquals(listOf("b.pdf"), store.currentState.allEntries.map { it.path })
        slowWs1FilesGate.complete(Unit)
        slowFilesJob.await()
        assertEquals("wsB", store.currentState.activeWorkspace?.workspaceId)
        assertEquals(listOf("b.pdf"), store.currentState.allEntries.map { it.path })

        // 3. Stale inline preview cannot reappear after dismiss.
        val slowPreviewJob = async { store.loadInlinePreview(profile, "slow.txt") }
        runCurrent()
        store.dismissInlinePreview()
        slowPreviewGate.complete(Unit)
        slowPreviewJob.await()
        assertNull(store.currentState.activeInlinePreview)

        // 4. Stale search response dropped when query changes.
        store.updateSearchQuery("slow")
        store.scheduleSearch(profile, coroutineScope = this)
        advanceTimeBy(250L)
        runCurrent()
        store.updateSearchQuery("fast")
        store.scheduleSearch(profile, coroutineScope = this)
        advanceTimeBy(250L)
        runCurrent()
        slowSearchGate.complete(Unit)
        runCurrent()
        assertEquals(listOf("fresh.pdf"), store.currentState.searchHits.map { it.path })
    }

    // ---- 11. Round 1 Rework: Import Triage Polling Resume/Retry, Swipe Revert & Search Guards ----

    @Test
    fun importTriagePollingSurvivesScreenScopeCancellationAndResumesInLoad() = runTest {
        var polls = 0
        val service = object : NativeImportTriageService {
            override suspend fun listImports(
                profile: ServerProfile, vaultId: String, status: NativeVaultImportStatusFilter, category: String?, searchQuery: String?, hostId: String?,
            ) = NativeVaultImportsList(
                vaultId = vaultId, total = 1, limit = 100, offset = 0, hasMore = false,
                items = listOf(NativeVaultImportItem("i1", vaultId, "rss", title = "Clip", status = NativeVaultImportItemStatus.APPROVED)),
                byStatus = NativeVaultImportStatusCounts(approved = 1),
            )
            override suspend fun syncSource(
                profile: ServerProfile, vaultId: String, sourceId: String, mode: NativeVaultImportSyncMode, hostId: String?,
            ) = NativeVaultImportSyncResult(true, sourceId, 0)
            override suspend fun batchUpdate(
                profile: ServerProfile, vaultId: String, patch: NativeImportBatchPatch, hostId: String?,
            ) = NativeVaultImportBatchResult(vaultId, patch.ids.size, patch.ids)
            override suspend fun classifyPending(
                profile: ServerProfile, vaultId: String, ids: List<String>?, hostId: String?,
            ) = NativeVaultImportClassifyResult(null, 0, 0)
            override suspend fun startMaterialize(
                profile: ServerProfile, vaultId: String, itemIds: List<String>?, hostId: String?,
            ) = NativeVaultImportJobProgress("job-bg", vaultId, NativeVaultImportJobStatus.RUNNING, total = 2)
            override suspend fun getJobProgress(
                profile: ServerProfile, vaultId: String, jobId: String, hostId: String?,
            ): NativeVaultImportJobProgress {
                polls += 1
                return if (polls < 2) {
                    NativeVaultImportJobProgress(jobId, vaultId, NativeVaultImportJobStatus.RUNNING, total = 2, processed = 1)
                } else {
                    NativeVaultImportJobProgress(jobId, vaultId, NativeVaultImportJobStatus.COMPLETED, total = 2, processed = 2, succeeded = 2)
                }
            }
        }

        // Case A: Store has a longer-lived scope; cancelling the screen scope must NOT stop polling.
        val longLivedScope = CoroutineScope(coroutineContext + SupervisorJob())
        val transientScreenScope = CoroutineScope(coroutineContext + Job())
        try {
            val store = NativeImportTriageStore(service = service, scope = longLivedScope, pollIntervalMs = 50L)
            store.load(profile, "v1", "Vault", null)
            store.startMaterialize(profile = profile, pollScope = transientScreenScope)
            assertTrue(store.currentState.isPollingJob)
            transientScreenScope.cancel() // Simulate closing the triage screen immediately.
            advanceTimeBy(120L)
            runCurrent()
            assertEquals(2, polls)
            assertEquals(NativeVaultImportJobStatus.COMPLETED, store.currentState.activeJob?.status)
            assertFalse(store.currentState.isPollingJob)
        } finally {
            longLivedScope.cancel()
        }

        // Case B: Store without a long-lived scope loses its screen poller, then load() resumes polling.
        polls = 0
        val screen1 = CoroutineScope(coroutineContext + Job())
        val screen2 = CoroutineScope(coroutineContext + SupervisorJob())
        try {
            val storeNoAppScope = NativeImportTriageStore(service = service, scope = null, pollIntervalMs = 50L)
            storeNoAppScope.load(profile, "v1", "Vault", null, pollScope = screen1)
            storeNoAppScope.startMaterialize(profile = profile, pollScope = screen1)
            assertTrue(storeNoAppScope.currentState.isPollingJob)
            screen1.cancel()
            runCurrent()
            assertFalse(storeNoAppScope.currentState.isPollingJob)
            assertEquals(NativeVaultImportJobStatus.RUNNING, storeNoAppScope.currentState.activeJob?.status)

            // Reopening the screen calls load(..., pollScope = screen2) which resumes polling immediately.
            storeNoAppScope.load(profile, "v1", "Vault", null, pollScope = screen2)
            advanceTimeBy(120L)
            runCurrent()
            assertEquals(NativeVaultImportJobStatus.COMPLETED, storeNoAppScope.currentState.activeJob?.status)
            assertFalse(storeNoAppScope.currentState.isPollingJob)
        } finally {
            screen2.cancel()
        }
    }

    @Test
    fun importTriagePollingRetriesTransientErrorsWithBackoffAndUnsticksOnLimitOr404() = runTest {
        var pollCall = 0
        var mode = "recover"
        val service = object : NativeImportTriageService {
            override suspend fun listImports(
                profile: ServerProfile, vaultId: String, status: NativeVaultImportStatusFilter, category: String?, searchQuery: String?, hostId: String?,
            ) = NativeVaultImportsList(
                vaultId = vaultId, total = 1, limit = 100, offset = 0, hasMore = false,
                items = listOf(NativeVaultImportItem("i1", vaultId, "rss", title = "Clip", status = NativeVaultImportItemStatus.APPROVED)),
                byStatus = NativeVaultImportStatusCounts(approved = 1),
            )
            override suspend fun syncSource(
                profile: ServerProfile, vaultId: String, sourceId: String, mode: NativeVaultImportSyncMode, hostId: String?,
            ) = NativeVaultImportSyncResult(true, sourceId, 0)
            override suspend fun batchUpdate(
                profile: ServerProfile, vaultId: String, patch: NativeImportBatchPatch, hostId: String?,
            ) = NativeVaultImportBatchResult(vaultId, patch.ids.size, patch.ids)
            override suspend fun classifyPending(
                profile: ServerProfile, vaultId: String, ids: List<String>?, hostId: String?,
            ) = NativeVaultImportClassifyResult(null, 0, 0)
            override suspend fun startMaterialize(
                profile: ServerProfile, vaultId: String, itemIds: List<String>?, hostId: String?,
            ) = NativeVaultImportJobProgress("job-retry", vaultId, NativeVaultImportJobStatus.RUNNING, total = 1)
            override suspend fun getJobProgress(
                profile: ServerProfile, vaultId: String, jobId: String, hostId: String?,
            ): NativeVaultImportJobProgress {
                pollCall += 1
                return when (mode) {
                    "recover" -> when (pollCall) {
                        1 -> throw NativeNotesError.Offline("Transient drop")
                        2 -> throw NativeNotesError.ServerError(503, "Busy")
                        3 -> NativeVaultImportJobProgress(jobId, vaultId, NativeVaultImportJobStatus.RUNNING, total = 1, processed = 0)
                        else -> NativeVaultImportJobProgress(jobId, vaultId, NativeVaultImportJobStatus.COMPLETED, total = 1, processed = 1, succeeded = 1)
                    }
                    "alwaysFail" -> throw NativeNotesError.Offline("Still offline")
                    "alwaysRunning" -> NativeVaultImportJobProgress(jobId, vaultId, NativeVaultImportJobStatus.RUNNING, total = 1, processed = 0)
                    "gone404" -> throw NativeNotesError.ServerError(404, "Job not found")
                    else -> NativeVaultImportJobProgress(jobId, vaultId, NativeVaultImportJobStatus.COMPLETED, total = 1, processed = 1, succeeded = 1)
                }
            }
        }

        // 1. Transient errors recover with bounded backoff instead of freezing on first error.
        val store = NativeImportTriageStore(
            service = service,
            scope = this,
            pollIntervalMs = 50L,
            maxPollAttempts = 10,
            maxConsecutivePollFailures = 3,
            maxPollBackoffMs = 200L,
        )
        store.load(profile, "v1", "Vault", null)
        store.startMaterialize(profile = profile)
        // Poll 1 @ 50ms (fail #1 -> backoff 50ms), Poll 2 @ 100ms (fail #2 -> backoff 100ms),
        // Poll 3 @ 200ms (RUNNING -> reset 50ms), Poll 4 @ 250ms (COMPLETED).
        advanceTimeBy(300L)
        runCurrent()
        assertEquals(4, pollCall)
        assertEquals(NativeVaultImportJobStatus.COMPLETED, store.currentState.activeJob?.status)
        assertFalse(store.currentState.isPollingJob)
        assertNull(store.currentState.errorMessage)

        // 2. Sustained transient errors stop after maxConsecutivePollFailures and unstick UI, then resume works.
        mode = "alwaysFail"
        pollCall = 0
        store.startMaterialize(profile = profile)
        advanceTimeBy(500L)
        runCurrent()
        assertEquals(3, pollCall)
        assertFalse(store.currentState.isPollingJob)
        assertTrue(store.currentState.canStartMaterialize)
        assertNotNull(store.currentState.errorMessage)

        mode = "complete"
        assertTrue(store.resumeJobPolling(profile))
        runCurrent()
        assertEquals(NativeVaultImportJobStatus.COMPLETED, store.currentState.activeJob?.status)

        // 3. Exhausting maxPollAttempts unsticks UI without looping infinitely.
        mode = "alwaysRunning"
        pollCall = 0
        val shortLimitStore = NativeImportTriageStore(
            service = service,
            scope = this,
            pollIntervalMs = 50L,
            maxPollAttempts = 2,
            maxConsecutivePollFailures = 3,
        )
        shortLimitStore.load(profile, "v1", "Vault", null)
        shortLimitStore.startMaterialize(profile = profile)
        advanceTimeBy(500L)
        runCurrent()
        assertEquals(2, pollCall)
        assertFalse(shortLimitStore.currentState.isPollingJob)
        assertTrue(shortLimitStore.currentState.canStartMaterialize)
        assertNotNull(shortLimitStore.currentState.errorMessage)

        // 4. HTTP 404 clears stale activeJob immediately.
        mode = "gone404"
        assertTrue(shortLimitStore.resumeJobPolling(profile))
        runCurrent()
        assertNull(shortLimitStore.currentState.activeJob)
        assertFalse(shortLimitStore.currentState.isPollingJob)
    }

    @Test
    fun importTriageDeckSwipeOutcomeHandlesDismissFailureRefusalAndRetainedFilter() = runTest {
        var shouldFailNetwork = false
        val itemOk = NativeVaultImportItem("i1", "v1", "rss", title = "Article 1", status = NativeVaultImportItemStatus.PENDING)
        val itemSkipCat = NativeVaultImportItem(
            "i2", "v1", "rss", title = "Skip Me", status = NativeVaultImportItemStatus.PENDING, chosenCategory = "skip",
        )
        val service = object : NativeImportTriageService {
            override suspend fun listImports(
                profile: ServerProfile, vaultId: String, status: NativeVaultImportStatusFilter, category: String?, searchQuery: String?, hostId: String?,
            ) = NativeVaultImportsList(
                vaultId = vaultId, total = 2, limit = 100, offset = 0, hasMore = false,
                items = listOf(itemOk, itemSkipCat),
                byStatus = NativeVaultImportStatusCounts(pending = 2),
            )
            override suspend fun syncSource(
                profile: ServerProfile, vaultId: String, sourceId: String, mode: NativeVaultImportSyncMode, hostId: String?,
            ) = NativeVaultImportSyncResult(true, sourceId, 0)
            override suspend fun batchUpdate(
                profile: ServerProfile, vaultId: String, patch: NativeImportBatchPatch, hostId: String?,
            ): NativeVaultImportBatchResult {
                if (shouldFailNetwork) throw NativeNotesError.Offline("No network")
                return NativeVaultImportBatchResult(vaultId, patch.ids.size, patch.ids)
            }
            override suspend fun classifyPending(
                profile: ServerProfile, vaultId: String, ids: List<String>?, hostId: String?,
            ) = NativeVaultImportClassifyResult(null, 0, 0)
            override suspend fun startMaterialize(
                profile: ServerProfile, vaultId: String, itemIds: List<String>?, hostId: String?,
            ) = NativeVaultImportJobProgress("j1", vaultId, NativeVaultImportJobStatus.COMPLETED, 0)
            override suspend fun getJobProgress(
                profile: ServerProfile, vaultId: String, jobId: String, hostId: String?,
            ) = NativeVaultImportJobProgress(jobId, vaultId, NativeVaultImportJobStatus.COMPLETED, 0)
        }

        val store = NativeImportTriageStore(service = service)
        store.load(profile, "v1", "Vault", null)

        // 1. Network failure keeps card in deck -> REVERT_TO_SETTLED.
        shouldFailNetwork = true
        assertEquals(
            NativeImportSwipeOutcome.REVERT_TO_SETTLED,
            store.handleDeckSwipe(itemOk, NativeImportSwipeDirection.APPROVE, profile),
        )
        assertTrue(store.currentState.deckItems.any { it.id == "i1" })

        // 2. Local refusal (approving chosenCategory == "skip") -> REVERT_TO_SETTLED.
        shouldFailNetwork = false
        assertEquals(
            NativeImportSwipeOutcome.REVERT_TO_SETTLED,
            store.handleDeckSwipe(itemSkipCat, NativeImportSwipeDirection.APPROVE, profile),
        )
        assertTrue(store.currentState.deckItems.any { it.id == "i2" })

        // 3. Pending filter + valid approve removes item from deck -> DISMISSED_FROM_DECK.
        assertEquals(
            NativeImportSwipeOutcome.DISMISSED_FROM_DECK,
            store.handleDeckSwipe(itemOk, NativeImportSwipeDirection.APPROVE, profile),
        )
        assertFalse(store.currentState.deckItems.any { it.id == "i1" })

        // 4. ALL filter keeps item in deck after approval -> REVERT_TO_SETTLED so card snaps back on screen.
        store.setStatusFilter(NativeVaultImportStatusFilter.ALL)
        store.load(profile, "v1", "Vault", null)
        assertEquals(
            NativeImportSwipeOutcome.REVERT_TO_SETTLED,
            store.handleDeckSwipe(itemOk, NativeImportSwipeDirection.APPROVE, profile),
        )
        assertTrue(store.currentState.deckItems.any { it.id == "i1" && it.status == NativeVaultImportItemStatus.APPROVED })
    }

    @Test
    fun importTriageApplyBatchCancellationResetsIsMutatingAndAllowsSubsequentBatch() = runTest {
        val firstBatchGate = CompletableDeferred<Unit>()
        var batchCalls = 0
        val item1 = NativeVaultImportItem("i1", "v1", "rss", title = "Clip 1", status = NativeVaultImportItemStatus.PENDING)
        val item2 = NativeVaultImportItem("i2", "v1", "rss", title = "Clip 2", status = NativeVaultImportItemStatus.PENDING)
        val service = object : NativeImportTriageService {
            override suspend fun listImports(
                profile: ServerProfile, vaultId: String, status: NativeVaultImportStatusFilter, category: String?, searchQuery: String?, hostId: String?,
            ) = NativeVaultImportsList(
                vaultId = vaultId, total = 2, limit = 100, offset = 0, hasMore = false,
                items = listOf(item1, item2),
                byStatus = NativeVaultImportStatusCounts(pending = 2),
            )
            override suspend fun syncSource(
                profile: ServerProfile, vaultId: String, sourceId: String, mode: NativeVaultImportSyncMode, hostId: String?,
            ) = NativeVaultImportSyncResult(true, sourceId, 0)
            override suspend fun batchUpdate(
                profile: ServerProfile, vaultId: String, patch: NativeImportBatchPatch, hostId: String?,
            ): NativeVaultImportBatchResult {
                batchCalls += 1
                if (batchCalls == 1) {
                    firstBatchGate.await()
                }
                return NativeVaultImportBatchResult(vaultId, patch.ids.size, patch.ids)
            }
            override suspend fun classifyPending(
                profile: ServerProfile, vaultId: String, ids: List<String>?, hostId: String?,
            ) = NativeVaultImportClassifyResult(null, 0, 0)
            override suspend fun startMaterialize(
                profile: ServerProfile, vaultId: String, itemIds: List<String>?, hostId: String?,
            ) = NativeVaultImportJobProgress("j1", vaultId, NativeVaultImportJobStatus.COMPLETED, 0)
            override suspend fun getJobProgress(
                profile: ServerProfile, vaultId: String, jobId: String, hostId: String?,
            ) = NativeVaultImportJobProgress(jobId, vaultId, NativeVaultImportJobStatus.COMPLETED, 0)
        }

        val store = NativeImportTriageStore(service = service)
        store.load(profile, "v1", "Vault", null)
        assertFalse(store.currentState.isMutating)

        // Start a button-tap mutation and cancel it mid-flight (e.g. user presses Back).
        val buttonJob = async { store.acceptItem(item1, profile = profile) }
        runCurrent()
        assertTrue(store.currentState.isMutating)

        buttonJob.cancel()
        runCurrent()
        assertFalse("Cancellation of applyBatch must reset isMutating", store.currentState.isMutating)

        // A subsequent applyBatch must NOT be blocked and must succeed cleanly.
        val second = store.acceptItem(item1, profile = profile)
        assertNotNull(second)
        assertEquals(1, second!!.updatedCount)
        assertFalse(store.currentState.isMutating)
        assertFalse(store.currentState.deckItems.any { it.id == "i1" })
        assertEquals(1, store.currentState.statusCounts.approved)
    }

    @Test
    fun importTriageDeckSwipeUsesStoreScopeAndRevertsOnFailureOrServerRefusal() = runTest {
        val firstPatchGate = CompletableDeferred<Unit>()
        var mode = "slowSuccess"
        val item1 = NativeVaultImportItem("i1", "v1", "rss", title = "Clip 1", status = NativeVaultImportItemStatus.PENDING)
        val item2 = NativeVaultImportItem("i2", "v1", "rss", title = "Clip 2", status = NativeVaultImportItemStatus.PENDING)
        val service = object : NativeImportTriageService {
            override suspend fun listImports(
                profile: ServerProfile, vaultId: String, status: NativeVaultImportStatusFilter, category: String?, searchQuery: String?, hostId: String?,
            ) = NativeVaultImportsList(
                vaultId = vaultId, total = 2, limit = 100, offset = 0, hasMore = false,
                items = listOf(item1, item2),
                byStatus = NativeVaultImportStatusCounts(pending = 2),
            )
            override suspend fun syncSource(
                profile: ServerProfile, vaultId: String, sourceId: String, mode: NativeVaultImportSyncMode, hostId: String?,
            ) = NativeVaultImportSyncResult(true, sourceId, 0)
            override suspend fun batchUpdate(
                profile: ServerProfile, vaultId: String, patch: NativeImportBatchPatch, hostId: String?,
            ): NativeVaultImportBatchResult = when (mode) {
                "slowSuccess" -> {
                    firstPatchGate.await()
                    NativeVaultImportBatchResult(vaultId, patch.ids.size, patch.ids)
                }
                "serverRefusal" -> NativeVaultImportBatchResult(
                    vaultId = vaultId,
                    updatedCount = 0,
                    updated = emptyList(),
                    refused = listOf(
                        NativeVaultImportRefusal(
                            id = patch.ids.first(),
                            reason = NativeVaultImportRefusalReason.INVALID_TRANSITION,
                            message = "Refused by server",
                        ),
                    ),
                )
                else -> throw NativeNotesError.Offline("Temporary drop")
            }
            override suspend fun classifyPending(
                profile: ServerProfile, vaultId: String, ids: List<String>?, hostId: String?,
            ) = NativeVaultImportClassifyResult(null, 0, 0)
            override suspend fun startMaterialize(
                profile: ServerProfile, vaultId: String, itemIds: List<String>?, hostId: String?,
            ) = NativeVaultImportJobProgress("j1", vaultId, NativeVaultImportJobStatus.COMPLETED, 0)
            override suspend fun getJobProgress(
                profile: ServerProfile, vaultId: String, jobId: String, hostId: String?,
            ) = NativeVaultImportJobProgress(jobId, vaultId, NativeVaultImportJobStatus.COMPLETED, 0)
        }

        val longLivedScope = CoroutineScope(coroutineContext + SupervisorJob())
        val transientUiScope = CoroutineScope(coroutineContext + Job())
        try {
            val store = NativeImportTriageStore(service = service, scope = longLivedScope)
            store.load(profile, "v1", "Vault", null)

            // 1. Cancelling the UI scope mid-swipe must NOT cancel the store-scoped PATCH or leave isMutating stuck.
            val uiSwipe = transientUiScope.async {
                store.handleDeckSwipe(item1, NativeImportSwipeDirection.APPROVE, profile)
            }
            runCurrent()
            assertTrue(store.currentState.isMutating)
            transientUiScope.cancel()
            runCurrent()
            firstPatchGate.complete(Unit)
            runCurrent()
            assertFalse(store.currentState.isMutating)
            assertFalse("Store-scoped swipe should have completed and removed item1", store.currentState.deckItems.any { it.id == "i1" })
            assertTrue(uiSwipe.isCancelled)

            // 2. Server refusal reverts the swipe and keeps item2 in the deck with isMutating reset.
            mode = "serverRefusal"
            assertEquals(
                NativeImportSwipeOutcome.REVERT_TO_SETTLED,
                store.handleDeckSwipe(item2, NativeImportSwipeDirection.APPROVE, profile),
            )
            assertFalse(store.currentState.isMutating)
            assertTrue(store.currentState.deckItems.any { it.id == "i2" })
            assertEquals("Refused by server", store.currentState.errorMessage)

            // 3. Network failure reverts the swipe and keeps item2 in the deck with isMutating reset.
            mode = "offline"
            assertEquals(
                NativeImportSwipeOutcome.REVERT_TO_SETTLED,
                store.handleDeckSwipe(item2, NativeImportSwipeDirection.SKIP, profile),
            )
            assertFalse(store.currentState.isMutating)
            assertTrue(store.currentState.deckItems.any { it.id == "i2" })
        } finally {
            longLivedScope.cancel()
        }
    }

    @Test
    fun importTriageSearchAndVaultSwitchDropStaleResponses() = runTest {
        val slowSearchGate = CompletableDeferred<Unit>()
        val slowVaultAGate = CompletableDeferred<Unit>()
        val service = object : NativeImportTriageService {
            override suspend fun listImports(
                profile: ServerProfile, vaultId: String, status: NativeVaultImportStatusFilter, category: String?, searchQuery: String?, hostId: String?,
            ): NativeVaultImportsList {
                if (vaultId == "vA" && searchQuery == null) {
                    slowVaultAGate.await()
                    return NativeVaultImportsList("vA", 1, 100, 0, false, listOf(NativeVaultImportItem("a1", "vA", "s", title = "Vault A")))
                }
                if (searchQuery == "old") {
                    slowSearchGate.await()
                    return NativeVaultImportsList(vaultId, 1, 100, 0, false, listOf(NativeVaultImportItem("old1", vaultId, "s", title = "Old Match")))
                }
                return NativeVaultImportsList(vaultId, 1, 100, 0, false, listOf(NativeVaultImportItem("new1", vaultId, "s", title = "New Match ($vaultId)")))
            }
            override suspend fun syncSource(
                profile: ServerProfile, vaultId: String, sourceId: String, mode: NativeVaultImportSyncMode, hostId: String?,
            ) = NativeVaultImportSyncResult(true, sourceId, 0)
            override suspend fun batchUpdate(
                profile: ServerProfile, vaultId: String, patch: NativeImportBatchPatch, hostId: String?,
            ) = NativeVaultImportBatchResult(vaultId, 0)
            override suspend fun classifyPending(
                profile: ServerProfile, vaultId: String, ids: List<String>?, hostId: String?,
            ) = NativeVaultImportClassifyResult(null, 0, 0)
            override suspend fun startMaterialize(
                profile: ServerProfile, vaultId: String, itemIds: List<String>?, hostId: String?,
            ) = NativeVaultImportJobProgress("j1", vaultId, NativeVaultImportJobStatus.COMPLETED, 0)
            override suspend fun getJobProgress(
                profile: ServerProfile, vaultId: String, jobId: String, hostId: String?,
            ) = NativeVaultImportJobProgress(jobId, vaultId, NativeVaultImportJobStatus.COMPLETED, 0)
        }

        val store = NativeImportTriageStore(service = service)
        store.load(profile, "v1", "Vault 1", null)

        // Slow search "old" finishes after fast search "new" -> must NOT overwrite "new".
        store.setSearchQuery("old")
        val oldSearch = async { store.refresh(profile) }
        runCurrent()
        store.setSearchQuery("new")
        store.refresh(profile)
        assertEquals(listOf("new1"), store.currentState.items.map { it.id })
        slowSearchGate.complete(Unit)
        oldSearch.await()
        assertEquals(listOf("new1"), store.currentState.items.map { it.id })

        // Slow load for Vault A finishes after switching to Vault B -> must NOT land in Vault B.
        store.setSearchQuery("")
        val vaultALoad = async { store.load(profile, "vA", "Vault A", null) }
        runCurrent()
        store.load(profile, "vB", "Vault B", null)
        assertEquals("vB", store.currentState.vaultId)
        slowVaultAGate.complete(Unit)
        vaultALoad.await()
        assertEquals("vB", store.currentState.vaultId)
        assertEquals(listOf("new1"), store.currentState.items.map { it.id })
    }

    // ---- 12. Round 1 Rework: Annotation Save Generation Guard & Ask Vault AI Host/Vault Scope ----

    @Test
    fun annotationsStoreDropsStaleSaveAndConflictAfterNoteSwitchAndScopesAskVaultAI() = runTest {
        val slowSaveGate = CompletableDeferred<Unit>()
        val slowConflictGate = CompletableDeferred<Unit>()
        var mode = "saved"
        val service = object : NativeAnnotationsService {
            override suspend fun listAnnotations(profile: ServerProfile, vaultId: String, path: String, hostId: String?) =
                if (path == "notes/a.md") {
                    NativeNoteAnnotationsList(path, emptyList(), "verA11111111", NativeNoteAnnotationSidecarState.OK)
                } else {
                    NativeNoteAnnotationsList(
                        path,
                        listOf(NativeNoteAnnotation("b1", NativeNoteAnnotationKind.HIGHLIGHT, quote = NativeNoteAnnotationQuote("B quote"))),
                        "verB22222222",
                        NativeNoteAnnotationSidecarState.OK,
                    )
                }

            override suspend fun createAnnotation(
                profile: ServerProfile, vaultId: String, path: String, baseVersion: String?, draft: NativeAnnotationDraft, hostId: String?,
            ): NativeAnnotationActionOutcome {
                return if (mode == "saved") {
                    slowSaveGate.await()
                    NativeAnnotationActionOutcome.Saved(
                        NativeNoteAnnotation("a-new", NativeNoteAnnotationKind.HIGHLIGHT, quote = NativeNoteAnnotationQuote("A quote")),
                        "verA99999999",
                    )
                } else {
                    slowConflictGate.await()
                    NativeAnnotationActionOutcome.VersionConflict("Stale note A")
                }
            }

            override suspend fun updateAnnotation(
                profile: ServerProfile, vaultId: String, annotationId: String, path: String, baseVersion: String, draft: NativeAnnotationDraft, hostId: String?,
            ) = NativeAnnotationActionOutcome.Failed("noop")

            override suspend fun deleteAnnotation(
                profile: ServerProfile, vaultId: String, annotationId: String, path: String, baseVersion: String, hostId: String?,
            ) = NativeAnnotationActionOutcome.Failed("noop")
        }

        val store = NativeAnnotationsStore(service = service)
        store.load(profile, "v1", "notes/a.md", null)
        val draft = NativeAnnotationDraft(quoteExact = "A quote")

        // 1. Slow save on note A completes after user switched to note B -> note B untouched.
        val saveA = async { store.createAnnotation(draft, profile) }
        runCurrent()
        store.load(profile, "v1", "notes/b.md", null)
        assertEquals("notes/b.md", store.currentState.notePath)
        assertEquals("verB22222222", store.currentState.sidecarVersion)
        slowSaveGate.complete(Unit)
        saveA.await()
        assertEquals("notes/b.md", store.currentState.notePath)
        assertEquals("verB22222222", store.currentState.sidecarVersion)
        assertEquals(listOf("b1"), store.currentState.annotations.map { it.id })

        // 2. Slow 409 VersionConflict on note A completes after user switched to note B -> must NOT reload note A.
        mode = "conflict"
        store.load(profile, "v1", "notes/a.md", null)
        val conflictA = async { store.createAnnotation(draft, profile) }
        runCurrent()
        store.load(profile, "v1", "notes/b.md", null)
        slowConflictGate.complete(Unit)
        conflictA.await()
        assertEquals("notes/b.md", store.currentState.notePath)
        assertEquals("verB22222222", store.currentState.sidecarVersion)
        assertNull(store.currentState.errorMessage)

        // 3. Ask Vault AI strict host + vault scoping.
        assertTrue(NativeAnnotationsAskAIFormatter.matchesVaultChat(null, "vault-1", null, "vault-1"))
        assertTrue(NativeAnnotationsAskAIFormatter.matchesVaultChat("  ", "vault-1", null, "vault-1"))
        assertTrue(NativeAnnotationsAskAIFormatter.matchesVaultChat("dev01", "vault-1", "dev01", "vault-1"))
        // Different vault on same host must NOT match.
        assertFalse(NativeAnnotationsAskAIFormatter.matchesVaultChat("dev01", "vault-2", "dev01", "vault-1"))
        assertFalse(NativeAnnotationsAskAIFormatter.matchesVaultChat("dev01", null, "dev01", "vault-1"))
        // Same vaultId on a DIFFERENT host must NOT match.
        assertFalse(NativeAnnotationsAskAIFormatter.matchesVaultChat("dev02", "vault-1", "dev01", "vault-1"))
        assertFalse(NativeAnnotationsAskAIFormatter.matchesVaultChat(null, "vault-1", "dev01", "vault-1"))
    }
}
