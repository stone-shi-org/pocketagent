package com.shifamily.pocketagent.core

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlin.coroutines.coroutineContext
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class NativeNotesTier2Test {
    private val profile = ServerProfile(
        id = "11111111-2222-3333-4444-555555555555",
        name = "Pocket Home",
        urlString = "https://pa.local:8443",
        kind = ServerKind.STANDALONE,
        createdAtEpochMs = 1_700_000_000_000L,
    )

    private val sampleDoc = NativeNoteDocument(
        vaultId = "v1",
        vaultName = "Knowledge Vault",
        hostId = null,
        path = "learn/attention.md",
        name = "attention.md",
        title = "Attention Mechanism",
        content = "# Attention\n\nScaled dot-product attention computes QK^T / sqrt(d_k).\n\nSecond paragraph.",
        version = "ver_abc12345",
        size = 86,
        mtimeMs = 1_700_000_000_000.0,
    )

    // ---- 1. Inline Annotation Highlight Matcher ----

    @Test
    fun `inline matcher resolves context prefix and skips ink and overlaps`() {
        val text = "Alpha beta gamma. Alpha beta delta. Final remark here."
        val ann1 = NativeNoteAnnotation(
            id = "a1",
            kind = NativeNoteAnnotationKind.HIGHLIGHT,
            color = NativeNoteAnnotationColor.YELLOW,
            quote = NativeNoteAnnotationQuote(exact = "Alpha beta", prefix = "gamma. ", suffix = " delta."),
        )
        val annInk = NativeNoteAnnotation(
            id = "a2",
            kind = NativeNoteAnnotationKind.INK,
            color = NativeNoteAnnotationColor.BLUE,
            quote = NativeNoteAnnotationQuote(exact = "Final"),
        )
        val annRemark = NativeNoteAnnotation(
            id = "a3",
            kind = NativeNoteAnnotationKind.REMARK,
            color = NativeNoteAnnotationColor.GREEN,
            body = "Key takeaway",
            quote = NativeNoteAnnotationQuote(exact = "Final remark"),
        )

        val spans = NativeNoteInlineAnnotationMatcher.matchAll(text, listOf(ann1, annInk, annRemark))
        assertEquals(2, spans.size)
        // Must match the SECOND occurrence of "Alpha beta" because of prefix/suffix scoring.
        assertEquals("a1", spans[0].annotation.id)
        assertEquals(18, spans[0].startIndex)
        assertEquals(28, spans[0].endIndex)
        assertEquals("a3", spans[1].annotation.id)
        assertEquals("Final remark", text.substring(spans[1].startIndex, spans[1].endIndex))
    }

    // ---- 2. Fast AI Translate (14 Languages + SSE Parser + Save as Remark) ----

    @Test
    fun `translate catalog matches exact 14 server languages and parses streaming header`() {
        assertEquals(14, NativeTranslateCatalog.languages.size)
        assertEquals("zh-CN", NativeTranslateCatalog.canonicalCode("zh-cn"))
        assertNull(NativeTranslateCatalog.canonicalCode("klingon"))

        val partial = NativeNoteTranslateParser.parseStreamOutput("From: English\n---")
        assertTrue(partial.pendingHeader)
        assertEquals("English", partial.detectedLanguage)
        assertEquals("", partial.translation)

        val full = NativeNoteTranslateParser.parseStreamOutput("From: English\n---\n缩放点积注意力。")
        assertFalse(full.pendingHeader)
        assertEquals("English", full.detectedLanguage)
        assertEquals("缩放点积注意力。", full.translation)

        val ctx = NativeNoteTranslateParser.extractMarkdownSurroundingContext(
            markdown = sampleDoc.content,
            selectedText = "Scaled dot-product attention",
            articleTitle = sampleDoc.title,
        )
        assertEquals("Attention Mechanism", ctx.articleTitle)
        assertTrue(ctx.surroundingText?.contains("QK^T") == true)
    }

    @Test
    fun `translate store streams and saves remark while respecting invalid read-only sidecar`() = runBlocking {
        val fakeTier2 = FakeTier2Service()
        val fakeAnnService = FakeAnnotationsService(sidecarState = NativeNoteAnnotationSidecarState.OK)
        val annStore = NativeAnnotationsStore(fakeAnnService)
        val translateStore = NativeNoteTranslateStore(fakeTier2)

        translateStore.startTranslation(
            scope = this,
            profile = profile,
            vaultId = "v1",
            hostId = null,
            notePath = sampleDoc.path,
            text = "Scaled dot-product attention",
            context = NativeNoteTranslateContext(articleTitle = sampleDoc.title),
            targetLanguageOverride = "ja",
        )
        delay(40)
        assertFalse(translateStore.currentState.isStreaming)
        assertEquals("English", translateStore.currentState.detectedLanguage)
        assertEquals("スケーリング内積注意", translateStore.currentState.translatedText)
        assertTrue(translateStore.currentState.canSaveAsRemark)

        val savedOutcome = translateStore.saveAsRemark(profile, sampleDoc, annStore)
        assertTrue(savedOutcome is NativeAnnotationActionOutcome.Saved)
        assertEquals(1, fakeAnnService.createdDrafts.size)
        assertEquals(NativeNoteAnnotationKind.REMARK, fakeAnnService.createdDrafts.first().kind)
        assertEquals("Saved as Remark.", translateStore.currentState.savedRemarkMessage)

        // Now verify strictly read-only `.invalid` sidecar refuses Save as Remark.
        val invalidAnnService = FakeAnnotationsService(sidecarState = NativeNoteAnnotationSidecarState.INVALID)
        val invalidAnnStore = NativeAnnotationsStore(invalidAnnService)
        val blocked = translateStore.saveAsRemark(profile, sampleDoc, invalidAnnStore)
        assertTrue(blocked is NativeAnnotationActionOutcome.ReadOnlyInvalidSidecar)
        assertEquals(0, invalidAnnService.createdDrafts.size)

        // Lock wipe clears all translate state.
        translateStore.setLocked(true)
        assertEquals("", translateStore.currentState.sourceText)
        assertEquals("", translateStore.currentState.translatedText)
        assertNull(translateStore.currentState.detectedLanguage)
    }

    // ---- 3. Knowledge Studio Lesson Header & Vault Health ----

    @Test
    fun `tier2 store loads lesson context handles 409 mastery conflict and vault health`() = runBlocking {
        val fakeService = FakeTier2Service()
        val store = NativeNotesTier2Store(fakeService)

        store.loadLessonContext(profile, "v1", "mac-mini", sampleDoc.path, asOfDate = "2026-05-01")
        val ctx = store.currentState.lessonContext
        assertNotNull(ctx)
        assertTrue(ctx!!.shouldShowLessonHeaderStrip)
        assertEquals(2, ctx.mastery)
        assertEquals(1, ctx.prereqs.size)

        // Simulate 409 conflict on mastery update — never silently overwrites.
        fakeService.masteryConflict = true
        val conflict = store.updateMastery(profile, "v1", "mac-mini", sampleDoc.path, 3, "stale_ver", "2026-05-01")
        assertTrue(conflict is NativeMasteryUpdateOutcome.VersionConflict)
        assertNotNull(store.currentState.masteryConflictMessage)
        assertEquals(2, store.currentState.lessonContext?.mastery)

        // Succeed on fresh baseVersion.
        fakeService.masteryConflict = false
        val ok = store.updateMastery(profile, "v1", "mac-mini", sampleDoc.path, 3, "ver_abc12345", "2026-05-01")
        assertTrue(ok is NativeMasteryUpdateOutcome.Updated)
        assertEquals(3, store.currentState.lessonContext?.mastery)

        store.loadVaultHealth(profile, "v1", "mac-mini")
        val health = store.currentState.vaultHealth
        assertNotNull(health)
        assertEquals(1, health!!.unresolvedLinks.size)
        assertEquals(1, health.uningestedRaw.size)
    }

    // ---- 4. File Version History, DiffViewer Adapter & Explicit Restore Confirmation ----

    @Test
    fun `version history adapter produces parseable unified diff and restore requires explicit confirmation`() = runBlocking {
        val fakeService = FakeTier2Service()
        val store = NativeNotesTier2Store(fakeService)

        store.loadFileVersions(profile, "v1", null, sampleDoc.path)
        assertEquals(2, store.currentState.fileVersions?.versions?.size)

        val cmp = store.compareVersion(profile, "v1", null, "ver_1", "ver_2")
        assertNotNull(cmp)
        val diffDto = NativeFileVersionDiffAdapter.toSessionDiffResponse(cmp!!, "Knowledge Vault")
        val parsed = GitDiffParser.parse(diffDto.diff, diffDto.files, serverTruncated = diffDto.truncated)
        assertEquals(1, parsed.files.size)
        assertEquals(1, parsed.totalAdditions)
        assertEquals(1, parsed.totalDeletions)

        val preloaded = NativePreloadedVersionDiffService(cmp, "Knowledge Vault")
        val req = DiffViewerOpenRequest(sessionId = "v1", initialPath = sampleDoc.path)
        assertEquals(diffDto.diff, preloaded.fetchDiff(profile, req).diff)

        // Unconfirmed restore MUST be refused.
        val refused = store.restoreVersion(profile, "v1", null, "ver_1", explicitConfirmation = false)
        assertNull(refused)
        assertEquals(0, fakeService.restoreCalls)

        val restored = store.restoreVersion(profile, "v1", null, "ver_1", explicitConfirmation = true)
        assertNotNull(restored)
        assertEquals(1, fakeService.restoreCalls)
    }

    // ---- 5. Vault Settings & Auto-Approve Guard + Folder Validation ----

    @Test
    fun `vault settings never silently enables auto-approve and validates knowledge folders`() = runBlocking {
        val fakeService = FakeTier2Service()
        val store = NativeNotesTier2Store(fakeService)

        store.loadVaultSettings(profile, "v1", null)
        assertFalse(store.currentState.vaultDetail!!.autoApproveEdits)

        // Trying to enable auto-approve without explicit confirmation is refused.
        val blocked = store.patchVaultSettings(
            profile = profile,
            vaultId = "v1",
            hostId = null,
            patch = NativeVaultSettingsPatch(autoApproveEdits = true),
            explicitAutoApproveConfirmation = false,
        )
        assertNull(blocked)
        assertEquals(0, fakeService.vaultPatchCalls)

        // Confirmed toggle succeeds.
        val allowed = store.patchVaultSettings(
            profile = profile,
            vaultId = "v1",
            hostId = null,
            patch = NativeVaultSettingsPatch(autoApproveEdits = true),
            explicitAutoApproveConfirmation = true,
        )
        assertNotNull(allowed)
        assertTrue(allowed!!.autoApproveEdits)

        // Knowledge folder validator catches dot-folders, slashes, and duplicates.
        assertNotNull(NativeVaultKnowledgeFolderValidator.validateFolderName(".obsidian"))
        assertNotNull(NativeVaultKnowledgeFolderValidator.validateFolderName("raw/sub"))
        assertNotNull(
            NativeVaultKnowledgeFolderValidator.validateAll(
                NativeVaultKnowledgeFolders(raw = "wiki", wiki = "wiki", learn = "learn", outputs = "outputs"),
            ),
        )
        assertNull(NativeVaultKnowledgeFolderValidator.validateAll(NativeVaultKnowledgeFolders.DEFAULTS))
    }

    // ---- 6. Visible Note Prompt Context Formatter & Security Wipes ----

    @Test
    fun `note prompt context formats visible chips and hub routes and wipes on lock`() = runBlocking {
        val ctx = NativeNotePromptContext(
            notePath = "learn/attention.md",
            includeNotePath = true,
            selection = NativeNoteSelectionContext(
                notePath = "learn/attention.md",
                text = "QK^T / sqrt(d_k)",
                startLine = 3,
                endLine = 3,
            ),
            includeSelection = true,
        )
        val combined = NativeNotePromptContextFormatter.appendNoteContext("Explain scaling", ctx)
        assertTrue(combined.contains("Explain scaling"))
        assertTrue(combined.contains("Active note: `learn/attention.md`"))
        assertTrue(combined.contains("Selected passage (`learn/attention.md` L3):"))
        assertTrue(combined.contains("> QK^T / sqrt(d_k)"))

        // Hub URL builder verification
        val hubTranslateReq = NativeNotesTier2RequestBuilder.translateRequest(
            baseUrlString = profile.urlString,
            hostId = "mac-mini",
            vaultId = "v1",
            text = "hello",
            targetLanguage = "en",
            context = null,
            cookieHeader = "sid=1",
        )
        assertEquals("https://pa.local:8443/h/mac-mini/api/notes/vaults/v1/translate", hubTranslateReq?.url)

        // Security wipe verification across App Lock
        val store = NativeNotesTier2Store(FakeTier2Service())
        store.loadLessonContext(profile, "v1", null, sampleDoc.path)
        store.loadVaultHealth(profile, "v1", null)
        store.loadVaultSettings(profile, "v1", null)
        store.loadVaultChats(profile, "v1", null)
        assertNotNull(store.currentState.lessonContext)
        assertNotNull(store.currentState.vaultHealth)
        assertNotNull(store.currentState.vaultDetail)
        assertNotNull(store.currentState.vaultChats)

        store.setLocked(true)
        assertNull(store.currentState.lessonContext)
        assertNull(store.currentState.vaultHealth)
        assertNull(store.currentState.vaultDetail)
        assertNull(store.currentState.vaultConfig)
        assertNull(store.currentState.vaultChats)
        assertFalse(AppLockPolicy.allowsNativeNotesTranslate(isLocked = true))
        assertFalse(AppLockPolicy.allowsNativeNotesVersionHistory(isLocked = true))
        assertFalse(AppLockPolicy.allowsNativeNotesVaultSettings(isLocked = true))
        assertFalse(AppLockPolicy.allowsNativeNotesVaultChat(isLocked = true))
    }

    // ---- 7. Opt-in Debounced Autosave (Default OFF, Halts on 409 Conflict) ----

    @Test
    fun `debounced autosave is off by default saves when opted in and halts on 409`() = runBlocking {
        val fakeEditorService = FakeNoteEditorService()
        val editorStore = NativeNoteEditorStore(fakeEditorService)
        assertFalse(editorStore.currentState.isAutosaveEnabled)
        assertTrue(editorStore.beginEditing(sampleDoc))

        editorStore.updateDraftText(sampleDoc.content + "\nEdit 1")
        editorStore.scheduleAutosaveIfEnabled(this, profile, debounceMs = 10L)
        delay(35)
        assertEquals(0, fakeEditorService.saveCalls) // Still OFF by default

        editorStore.setAutosaveEnabled(true)
        var callbackCount = 0
        editorStore.scheduleAutosaveIfEnabled(this, profile, debounceMs = 15L) { callbackCount += 1 }
        delay(60)
        assertEquals(1, fakeEditorService.saveCalls)
        assertEquals(1, callbackCount)
        assertFalse(editorStore.currentState.isDirty)

        // Conflict parks and stops further autosave silently overwriting.
        fakeEditorService.forceConflict = true
        editorStore.updateDraftText(editorStore.currentState.draftText + "\nEdit 2")
        editorStore.scheduleAutosaveIfEnabled(this, profile, debounceMs = 15L)
        delay(60)
        assertNotNull(editorStore.currentState.parkedConflict)
        val savesAtConflict = fakeEditorService.saveCalls
        editorStore.scheduleAutosaveIfEnabled(this, profile, debounceMs = 15L)
        delay(40)
        assertEquals(savesAtConflict, fakeEditorService.saveCalls)
    }

    // ---- 8. Round-1 Rework Regression Tests (Findings 1, 3, 6) ----

    @Test
    fun `autosave completes with cancellation-honoring service and resets isSaving on external cancel`() = runBlocking {
        val svc = CancellationHonoringNoteEditorService()
        val editorStore = NativeNoteEditorStore(svc)
        assertTrue(editorStore.beginEditing(sampleDoc))
        editorStore.setAutosaveEnabled(true)

        editorStore.updateDraftText(sampleDoc.content + "\nAutosaved safely")
        var callbackVersion: String? = null
        editorStore.scheduleAutosaveIfEnabled(this, profile, debounceMs = 15L) { snap ->
            callbackVersion = snap.version
        }
        delay(100)

        assertEquals(0, svc.cancelledCalls)
        assertEquals(1, svc.completedSaves)
        assertFalse(editorStore.currentState.isSaving)
        assertFalse(editorStore.currentState.isDirty)
        assertEquals("ver_honored_1", callbackVersion)

        // Manual save right after autosave must succeed cleanly
        editorStore.updateDraftText(editorStore.currentState.draftText + "\nManual edit")
        val manualOutcome = editorStore.save(profile)
        assertTrue(manualOutcome is NativeNoteSaveOutcome.Saved)
        assertFalse(editorStore.currentState.isSaving)
        assertEquals(2, svc.completedSaves)

        // Zero-delay autosave also must not self-cancel under CoroutineStart.LAZY handoff
        editorStore.updateDraftText(editorStore.currentState.draftText + "\nZero-delay autosave")
        editorStore.scheduleAutosaveIfEnabled(this, profile, debounceMs = 0L)
        delay(80)
        assertEquals(0, svc.cancelledCalls)
        assertEquals(3, svc.completedSaves)
        assertFalse(editorStore.currentState.isSaving)
        assertFalse(editorStore.currentState.isDirty)

        // External coroutine cancellation during in-flight save must reset isSaving so later manual saves work
        svc.saveDelayMs = 100L
        editorStore.updateDraftText(editorStore.currentState.draftText + "\nWill cancel")
        val externalJob = launch {
            editorStore.save(profile)
        }
        delay(20)
        externalJob.cancel()
        externalJob.join()
        assertFalse(editorStore.currentState.isSaving)

        svc.saveDelayMs = 5L
        val recoveryOutcome = editorStore.save(profile)
        assertTrue(recoveryOutcome is NativeNoteSaveOutcome.Saved)
        assertFalse(editorStore.currentState.isSaving)
    }

    @Test
    fun `lesson strip list index mapper shifts jumps and active heading by 1 when shown`() {
        // Without lesson header strip: item 0 = header, block 0 = item 1
        assertEquals(1, NativeNoteReaderListIndexMapper.leadingItemCount(showsLessonHeaderStrip = false))
        assertEquals(1, NativeNoteReaderListIndexMapper.listItemIndexForBlock(0, showsLessonHeaderStrip = false))
        assertEquals(6, NativeNoteReaderListIndexMapper.listItemIndexForBlock(5, showsLessonHeaderStrip = false))
        assertEquals(0, NativeNoteReaderListIndexMapper.firstVisibleBlockIndex(0, showsLessonHeaderStrip = false))
        assertEquals(0, NativeNoteReaderListIndexMapper.firstVisibleBlockIndex(1, showsLessonHeaderStrip = false))
        assertEquals(4, NativeNoteReaderListIndexMapper.firstVisibleBlockIndex(5, showsLessonHeaderStrip = false))

        // With lesson header strip: item 0 = header, item 1 = lesson strip, block 0 = item 2
        assertEquals(2, NativeNoteReaderListIndexMapper.leadingItemCount(showsLessonHeaderStrip = true))
        assertEquals(2, NativeNoteReaderListIndexMapper.listItemIndexForBlock(0, showsLessonHeaderStrip = true))
        assertEquals(7, NativeNoteReaderListIndexMapper.listItemIndexForBlock(5, showsLessonHeaderStrip = true))
        assertEquals(0, NativeNoteReaderListIndexMapper.firstVisibleBlockIndex(0, showsLessonHeaderStrip = true))
        assertEquals(0, NativeNoteReaderListIndexMapper.firstVisibleBlockIndex(1, showsLessonHeaderStrip = true))
        assertEquals(0, NativeNoteReaderListIndexMapper.firstVisibleBlockIndex(2, showsLessonHeaderStrip = true))
        assertEquals(3, NativeNoteReaderListIndexMapper.firstVisibleBlockIndex(5, showsLessonHeaderStrip = true))
    }

    @Test
    fun `vault chat standing disclosure helper surfaces auto-approve desktop control and provider notices`() {
        val codingTarget = FastPathTargetSelection.CodingSession(
            sessionId = "sess1",
            hostId = null,
            title = "Vault Coder",
            agentDisplayName = "Claude",
            cwd = "/vault",
            isLive = true,
            skipPermissionsEnabled = true,
        )
        val codingMeta = NativeChatSessionMetadata(
            id = "sess1",
            title = "Vault Coder",
            agent = "claude",
            agentDisplayName = "Claude",
            cwd = "/vault",
            status = "running",
            skipPermissionsEnabled = true,
            providerDisclosure = "Routed via OpenRouter custom provider.",
            desktopMcpAttached = true,
        )
        val codingSummary = NativeVaultChatDisclosureHelper.pillSummary(
            isLocked = false,
            target = codingTarget,
            sessionMetadata = codingMeta,
            effectiveModeId = null,
            currentModeLabel = null,
            plannerMetadata = null,
            attachedDocWorkspace = null,
        )
        assertNotNull(codingSummary)
        val codingIds = codingSummary!!.sortedItems.map { it.id }.toSet()
        assertTrue("auto-approve" in codingIds)
        assertTrue("desktop-mcp" in codingIds)
        assertTrue("provider-disclosure" in codingIds)

        val plannerTarget = FastPathTargetSelection.PlannerChat(
            chatId = "chat1",
            hostId = null,
            title = "Study Coach",
            workspaceName = "Knowledge Vault",
            skipToolApprovalsEnabled = false,
        )
        val plannerMeta = NativeChatPlannerMetadata(
            id = "chat1",
            title = "Study Coach",
            skipToolApprovalsEnabled = false,
        )
        val attachedWs = NativeChatAttachedDocWorkspace(
            id = "v1",
            name = "Knowledge Vault",
            autoApproveEdits = true,
            versionStoreAvailable = true,
        )
        val plannerSummary = NativeVaultChatDisclosureHelper.pillSummary(
            isLocked = false,
            target = plannerTarget,
            sessionMetadata = null,
            effectiveModeId = null,
            currentModeLabel = null,
            plannerMetadata = plannerMeta,
            attachedDocWorkspace = attachedWs,
        )
        assertNotNull(plannerSummary)
        assertTrue(plannerSummary!!.sortedItems.any { it.id == "workspace-auto-approve-edits" })

        // App Lock suppresses all disclosures
        assertNull(
            NativeVaultChatDisclosureHelper.pillSummary(
                isLocked = true,
                target = codingTarget,
                sessionMetadata = codingMeta,
                effectiveModeId = null,
                currentModeLabel = null,
                plannerMetadata = null,
                attachedDocWorkspace = null,
            ),
        )
    }

    private class CancellationHonoringNoteEditorService : NativeNoteEditorService {
        var completedSaves = 0
        var cancelledCalls = 0
        var saveDelayMs = 15L

        override suspend fun saveNote(
            profile: ServerProfile,
            vaultId: String,
            path: String,
            content: String,
            baseVersion: String,
            hostId: String?,
        ): NativeNoteSaveOutcome {
            try {
                coroutineContext.ensureActive()
                delay(saveDelayMs)
                coroutineContext.ensureActive()
            } catch (ce: CancellationException) {
                cancelledCalls += 1
                throw ce
            }
            completedSaves += 1
            return NativeNoteSaveOutcome.Saved(
                NativeNoteSavedSnapshot(
                    vaultId = vaultId,
                    hostId = hostId,
                    path = path,
                    content = content,
                    version = "ver_honored_$completedSaves",
                    size = content.length,
                    mtimeMs = 9999.0,
                    unchanged = false,
                ),
            )
        }

        override suspend fun fetchLatestNote(
            profile: ServerProfile,
            vaultId: String,
            vaultName: String?,
            path: String,
            hostId: String?,
        ): NativeNoteDocument = NativeNoteDocument(
            vaultId = vaultId,
            vaultName = vaultName,
            hostId = hostId,
            path = path,
            content = "Server",
            version = "ver_server_1234",
        )
    }

    // ---- Test Fakes ----

    private class FakeTier2Service : NativeNotesTier2Service {
        var masteryConflict = false
        var restoreCalls = 0
        var vaultPatchCalls = 0
        private var currentAutoApprove = false

        override suspend fun streamTranslate(
            profile: ServerProfile,
            vaultId: String,
            hostId: String?,
            text: String,
            targetLanguage: String,
            context: NativeNoteTranslateContext?,
            onEvent: (NativeNoteTranslateSseEvent) -> Unit,
        ) {
            onEvent(NativeNoteTranslateSseEvent.Delta("From: English\n---\n"))
            onEvent(NativeNoteTranslateSseEvent.Delta("スケーリング内積注意"))
            onEvent(NativeNoteTranslateSseEvent.Done("fast-model", "fast"))
        }

        override suspend fun fetchNoteLearningContext(
            profile: ServerProfile,
            vaultId: String,
            hostId: String?,
            notePath: String,
            asOfDate: String,
        ): NativeLearningNoteContext = NativeLearningNoteContext(
            path = notePath,
            title = "Attention Mechanism",
            docType = "lesson",
            track = "ml",
            trackTitle = "Machine Learning",
            mastery = 2,
            lastReviewed = "2026-04-28",
            nextReview = "2026-05-01",
            due = true,
            prereqs = listOf(StudyCardPrereq("learn/softmax.md", "learn/softmax.md", "Softmax", 3, true)),
        )

        override suspend fun updateNoteMastery(
            profile: ServerProfile,
            vaultId: String,
            hostId: String?,
            path: String,
            mastery: Int,
            lastReviewed: String?,
            nextReview: String?,
            baseVersion: String?,
        ): NativeMasteryUpdateOutcome = if (masteryConflict) {
            NativeMasteryUpdateOutcome.VersionConflict("ver_newer999", "web", "Modified on server.")
        } else {
            NativeMasteryUpdateOutcome.Updated(
                NativeMasteryUpdateResult(path, "ver_updated1", mastery, lastReviewed, nextReview),
            )
        }

        override suspend fun fetchVaultHealth(
            profile: ServerProfile,
            vaultId: String,
            hostId: String?,
            limit: Int,
        ): NativeVaultHealthSnapshot = NativeVaultHealthSnapshot(
            stats = NativeVaultHealthStats(totalNotes = 12, unresolvedLinkCount = 1, uningestedRawCount = 1),
            unresolvedLinks = listOf(NativeVaultHealthUnresolvedLink("learn/attention.md", "[[Missing]]", "Missing", 4)),
            uningestedRaw = listOf(NativeVaultHealthRawItem("raw/paper.pdf", "paper.pdf", 1200, 1_700_000_000_000.0)),
        )

        override suspend fun listFileVersions(
            profile: ServerProfile,
            vaultId: String,
            hostId: String?,
            path: String,
        ): NativeDocFileVersionsSnapshot = NativeDocFileVersionsSnapshot(
            relPath = path,
            currentSha256 = "sha2",
            versions = listOf(
                NativeDocFileVersion("ver_2", path, "edit", "sha2", "sha1", 100, "user", "You", null, 2_000L, true),
                NativeDocFileVersion("ver_1", path, "create", "sha1", null, 80, "user", "You", null, 1_000L, false),
            ),
        )

        override suspend fun compareFileVersions(
            profile: ServerProfile,
            vaultId: String,
            hostId: String?,
            beforeVersionId: String?,
            afterVersionId: String,
        ): NativeDocVersionCompareSnapshot = NativeDocVersionCompareSnapshot(
            relPath = "learn/attention.md",
            fromVersionId = beforeVersionId,
            toVersionId = afterVersionId,
            kind = "text",
            addedLines = 1,
            removedLines = 1,
            diffLines = listOf(
                NativeDocVersionDiffLine(NativeDocVersionDiffLineType.CONTEXT, "# Attention", 1, 1),
                NativeDocVersionDiffLine(NativeDocVersionDiffLineType.DEL, "Old line", 2, null),
                NativeDocVersionDiffLine(NativeDocVersionDiffLineType.ADD, "New line", null, 2),
            ),
        )

        override suspend fun restoreFileVersion(
            profile: ServerProfile,
            vaultId: String,
            hostId: String?,
            versionId: String,
            target: String,
        ): NativeDocRestoreVersionResult {
            restoreCalls += 1
            return NativeDocRestoreVersionResult(ok = true, versionId = "ver_restored", relPath = "learn/attention.md")
        }

        override suspend fun fetchVaultSettingsDetail(
            profile: ServerProfile,
            vaultId: String,
            hostId: String?,
        ): NativeVaultSettingsDetail = NativeVaultSettingsDetail(
            id = vaultId,
            name = "Knowledge Vault",
            autoApproveEdits = currentAutoApprove,
        )

        override suspend fun patchVaultSettings(
            profile: ServerProfile,
            vaultId: String,
            hostId: String?,
            patch: NativeVaultSettingsPatch,
        ): NativeVaultSettingsDetail {
            vaultPatchCalls += 1
            patch.autoApproveEdits?.let { currentAutoApprove = it }
            return NativeVaultSettingsDetail(
                id = vaultId,
                name = patch.name ?: "Knowledge Vault",
                autoApproveEdits = currentAutoApprove,
            )
        }

        override suspend fun fetchVaultConfig(
            profile: ServerProfile,
            vaultId: String,
            hostId: String?,
        ): NativeVaultConfigSnapshot = NativeVaultConfigSnapshot(version = "cfg_1", exists = true)

        override suspend fun patchVaultKnowledgeConfig(
            profile: ServerProfile,
            vaultId: String,
            hostId: String?,
            baseVersion: String?,
            patch: NativeVaultKnowledgeConfigPatch,
        ): NativeVaultConfigSnapshot = NativeVaultConfigSnapshot(
            version = "cfg_2",
            exists = true,
            knowledge = NativeVaultKnowledgeConfig(
                enabled = patch.enabled ?: true,
                staleDays = patch.staleDays ?: 90,
                folders = patch.folders ?: NativeVaultKnowledgeFolders.DEFAULTS,
            ),
        )

        override suspend fun retryVaultIndexing(profile: ServerProfile, vaultId: String, hostId: String?) =
            fetchVaultSettingsDetail(profile, vaultId, hostId)

        override suspend fun rescanVault(profile: ServerProfile, vaultId: String, hostId: String?) = Unit

        override suspend fun fetchVaultChats(
            profile: ServerProfile,
            vaultId: String,
            hostId: String?,
        ): NativeVaultChatsSnapshot = NativeVaultChatsSnapshot(
            vaultId = vaultId,
            plannerChats = listOf(NativeVaultPlannerChatItem("chat-1", "Vault Research")),
        )

        override suspend fun createVaultPlannerChat(
            profile: ServerProfile,
            vaultId: String,
            hostId: String?,
        ): NativeVaultPlannerChatItem = NativeVaultPlannerChatItem("chat-new", "New Vault Chat")
    }

    private class FakeAnnotationsService(
        private val sidecarState: NativeNoteAnnotationSidecarState,
    ) : NativeAnnotationsService {
        val createdDrafts = mutableListOf<NativeAnnotationDraft>()

        override suspend fun listAnnotations(
            profile: ServerProfile,
            vaultId: String,
            path: String,
            hostId: String?,
        ): NativeNoteAnnotationsList = NativeNoteAnnotationsList(
            path = path,
            annotations = emptyList(),
            version = if (sidecarState == NativeNoteAnnotationSidecarState.OK) "ann_v1" else null,
            state = sidecarState,
            error = if (sidecarState == NativeNoteAnnotationSidecarState.INVALID) "Invalid JSON sidecar" else null,
        )

        override suspend fun createAnnotation(
            profile: ServerProfile,
            vaultId: String,
            path: String,
            baseVersion: String?,
            draft: NativeAnnotationDraft,
            hostId: String?,
        ): NativeAnnotationActionOutcome {
            createdDrafts += draft
            return NativeAnnotationActionOutcome.Saved(
                annotation = NativeNoteAnnotation(
                    id = "ann-new-${createdDrafts.size}",
                    kind = draft.kind,
                    color = draft.color,
                    title = draft.title,
                    body = draft.body,
                    quote = NativeNoteAnnotationQuote(draft.quoteExact, draft.quotePrefix, draft.quoteSuffix),
                ),
                version = "ann_v2",
            )
        }

        override suspend fun updateAnnotation(
            profile: ServerProfile,
            vaultId: String,
            annotationId: String,
            path: String,
            baseVersion: String,
            draft: NativeAnnotationDraft,
            hostId: String?,
        ): NativeAnnotationActionOutcome = NativeAnnotationActionOutcome.Failed("unused")

        override suspend fun deleteAnnotation(
            profile: ServerProfile,
            vaultId: String,
            annotationId: String,
            path: String,
            baseVersion: String,
            hostId: String?,
        ): NativeAnnotationActionOutcome = NativeAnnotationActionOutcome.Deleted(annotationId, "ann_v3")
    }

    private class FakeNoteEditorService : NativeNoteEditorService {
        var saveCalls = 0
        var forceConflict = false

        override suspend fun saveNote(
            profile: ServerProfile,
            vaultId: String,
            path: String,
            content: String,
            baseVersion: String,
            hostId: String?,
        ): NativeNoteSaveOutcome {
            saveCalls += 1
            if (forceConflict) {
                return NativeNoteSaveOutcome.VersionConflict(
                    NativeNoteEditorConflict(
                        path = path,
                        expectedBaseVersion = baseVersion,
                        currentVersion = "ver_remote99",
                        actorLabel = "web",
                        message = "Modified on server.",
                        localDraft = content,
                    ),
                )
            }
            return NativeNoteSaveOutcome.Saved(
                NativeNoteSavedSnapshot(
                    vaultId = vaultId,
                    hostId = hostId,
                    path = path,
                    content = content,
                    version = "ver_saved_$saveCalls",
                    size = content.length,
                    mtimeMs = 1_700_000_001_000.0,
                    unchanged = false,
                ),
            )
        }

        override suspend fun fetchLatestNote(
            profile: ServerProfile,
            vaultId: String,
            vaultName: String?,
            path: String,
            hostId: String?,
        ): NativeNoteDocument = NativeNoteDocument(
            vaultId = vaultId,
            vaultName = vaultName,
            hostId = hostId,
            path = path,
            name = path.substringAfterLast('/'),
            title = "Attention Mechanism",
            content = "Server latest content",
            version = "ver_remote99",
            size = 21,
            mtimeMs = 1_700_000_002_000.0,
        )
    }
}
