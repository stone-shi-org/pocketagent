package com.shifamily.pocketagent.core

import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.atomic.AtomicInteger

class NativePromptAutocompleteTest {

    @Test
    fun workspaceNormalizationRollsUpLinkedWorktreesAndResolvesHubRequests() {
        assertEquals(
            "/data/repo",
            NativePromptHistoryScope.normalizeWorkspacePath("/data/repo/.worktrees/feature-native/"),
        )
        assertEquals(
            "C:\\repo",
            NativePromptHistoryScope.normalizeWorkspacePath("C:\\repo\\.worktrees\\bugfix\\"),
        )
        assertEquals(
            "code:/data/repo",
            NativePromptHistoryScope.codeScope("/data/repo/.worktrees/pa-460"),
        )
        assertNull(NativePromptHistoryScope.codeScope("relative/path"))

        val target = FastPathTargetSelection.CodingSession(
            sessionId = "sess-1",
            hostId = "homesrv",
            title = "PA-460",
            agentDisplayName = "Claude",
            cwd = "/data/repo/.worktrees/feature-native",
            isLive = true,
        )
        val scopeTarget = NativePromptHistoryScope.resolveTarget(target, null)
        assertEquals("code:/data/repo", scopeTarget?.scope)
        assertEquals("sess-1", scopeTarget?.sessionId)

        val histReq = NativeChatRequestBuilder.promptHistoryListRequest(
            baseUrlString = "https://hub.example.com",
            hostId = "homesrv",
            target = scopeTarget!!,
            cookieHeader = "pa_session=abc",
        )
        assertNotNull(histReq)
        assertTrue(histReq!!.url.startsWith("https://hub.example.com/h/homesrv/api/prompt-history?"))

        val vocabReq = NativeChatRequestBuilder.promptVocabularyRequest(
            baseUrlString = "https://hub.example.com",
            hostId = "homesrv",
            sessionId = "sess-1",
            projectPath = null,
            cookieHeader = "pa_session=abc",
        )
        assertTrue(vocabReq!!.url.startsWith("https://hub.example.com/h/homesrv/api/prompt-history/vocabulary?"))

        val completeReq = NativeChatRequestBuilder.completePromptRequest(
            baseUrlString = "https://hub.example.com",
            hostId = "homesrv",
            payload = NativePromptCompletionRequest(text = "fix ", device = NativeAutocompleteDevice.TABLET),
            cookieHeader = "pa_session=abc",
        )
        assertEquals("https://hub.example.com/h/homesrv/api/complete", completeReq!!.url)
        assertEquals("POST", completeReq.method)

        val metricsReq = NativeChatRequestBuilder.autocompleteMetricsRequest(
            baseUrlString = "https://hub.example.com",
            hostId = "homesrv",
            events = listOf(
                NativeAutocompleteMetricEventInput(
                    ts = 1000L,
                    source = NativeAutocompleteSource.HISTORY,
                    device = NativeAutocompleteDevice.TABLET,
                    outcome = NativeAutocompleteClientOutcome.ACCEPTED_FULL,
                ),
            ),
            cookieHeader = "pa_session=abc",
        )
        assertEquals("https://hub.example.com/h/homesrv/api/autocomplete/metrics", metricsReq!!.url)

        val deleteReq = NativeChatRequestBuilder.deletePromptHistoryRequest(
            baseUrlString = "https://hub.example.com",
            hostId = "homesrv",
            entryId = 42L,
            cookieHeader = "pa_session=abc",
        )
        assertEquals("https://hub.example.com/h/homesrv/api/prompt-history/42", deleteReq!!.url)
        assertEquals("DELETE", deleteReq.method)
    }

    @Test
    fun frecencyPrefersFrequentPromptsAndDecaysStaleEntries() {
        val now = 1_700_000_000_000L
        val oneDayMs = 24L * 60L * 60L * 1000L
        val thirtyDaysMs = 30L * oneDayMs

        val entries = listOf(
            NativePromptHistoryEntry(serverId = 1L, text = "run tests in server", lastUsedAtMs = now - oneDayMs, useCount = 1),
            NativePromptHistoryEntry(serverId = 2L, text = "run tests across all packages", lastUsedAtMs = now - oneDayMs, useCount = 7),
            NativePromptHistoryEntry(serverId = 3L, text = "run tests old legacy", lastUsedAtMs = now - thirtyDaysMs, useCount = 10),
        )

        val best = NativeFrecencyScorer.findBestMatch(entries, "run ", now)
        assertEquals("run tests across all packages", best)
        assertEquals(listOf("run tests old legacy"), NativeFrecencyScorer.filterRecentPrompts(entries, "LEGACY").map { it.text })
    }

    @Test
    fun ngramPredictsConfidentContinuationsAndRejectsAmbiguousSplits() {
        val table = NativeNgramPredictor.buildTable(
            listOf(
                NativePromptHistoryEntry(text = "please run the unit tests now", useCount = 3),
                NativePromptHistoryEntry(text = "please run the integration suite", useCount = 1),
            ),
        )
        assertEquals(listOf("the", "unit", "tests"), NativeNgramPredictor.predictNextWords(table, listOf("please", "run")))
        assertEquals(
            listOf("unit", "tests", "now"),
            NativeNgramPredictor.predictNextWords(table, listOf("run", "the"), prefixFilter = "un"),
        )

        val ambiguous = NativeNgramPredictor.buildTable(
            listOf(
                NativePromptHistoryEntry(text = "open file alpha", useCount = 2),
                NativePromptHistoryEntry(text = "open file beta", useCount = 2),
            ),
        )
        assertNull(NativeNgramPredictor.predictNextWords(ambiguous, listOf("open", "file")))
    }

    @Test
    fun vocabularyRanksSessionFilesAndSkipsStopwordsAndMentions() {
        val vocab = NativeVocabularyBuilder.build(
            NativeVocabularySources(
                projectFiles = listOf("apps/web/src/components/PromptBox.test.tsx", "apps/web/src/theme.ts"),
                sessionFiles = listOf("apps/web/src/components/PromptBox.tsx"),
                symbols = listOf("resolveInlineCompletion"),
                branches = listOf("feature/pa-460-autocomplete"),
                jiraKeys = listOf("PA-460"),
            ),
        )

        val fileHit = NativeVocabularyBuilder.matchToken("Prom", vocab)
        assertEquals("PromptBox.tsx", fileHit?.value)
        assertEquals(NativeVocabularyKind.SESSION_FILE, fileHit?.kind)
        assertNull(NativeVocabularyBuilder.matchToken("the", vocab))
        assertNull(NativeVocabularyBuilder.matchToken("@Prom", vocab))
        assertEquals("PA-460", NativeVocabularyBuilder.matchToken("PA-4", vocab)?.value)
        assertEquals("resolveInlineCompletion", NativeVocabularyBuilder.matchToken("resolveIn", vocab)?.value)
    }

    @Test
    fun bundledEnglishDictionaryLoadsAndRanksPersonalWordsFirst() = runBlocking {
        val cache = NativeWordDictionaryCache()
        val base = cache.loadBundledBaseDictionary()
        assertNotNull("Bundled english-words.txt should load from :core resources", base)
        assertTrue((base?.size ?: 0) > 30_000)

        val dict = NativeWordDictionaryEngine.buildDictionary(
            base = base!!,
            personalCounts = mapOf("kubernetes" to 3, "refactoring" to 2),
        )
        assertEquals("kubernetes", NativeWordDictionaryEngine.matchWord("kuber", dict))
        assertNull(NativeWordDictionaryEngine.matchWord("that", dict))
        assertEquals("", NativeWordDictionaryEngine.extractToken("src/refact"))
        assertEquals("", NativeWordDictionaryEngine.extractToken("camelCase"))
        assertEquals("", NativeWordDictionaryEngine.extractToken("/comp"))
        assertEquals("", NativeWordDictionaryEngine.extractToken("@file"))
        assertEquals("refact", NativeWordDictionaryEngine.extractToken("please refact"))
    }

    @Test
    fun fiveLayerPriorityPipelineAndSuppressionGates() {
        val history = listOf(
            NativePromptHistoryEntry(text = "fix the build script\nand push", useCount = 4),
            NativePromptHistoryEntry(text = "please run the unit tests", useCount = 3),
        )
        val ngram = NativeNgramPredictor.buildTable(history)
        val vocab = NativeVocabularyBuilder.build(NativeVocabularySources(sessionFiles = listOf("Sources/PromptBox.tsx")))
        val dict = NativeWordDictionaryEngine.buildDictionary(listOf("documentation", "deploy", "database"))
        val modelCandidate = NativePendingModelCompletion(
            baseText = "xyzzy ",
            remainder = "continue with tests",
            requestId = "req-1",
            modelId = "m-1",
            wireMode = NativePromptCompletionWireMode.COMPLETIONS,
            latencyMs = 42,
            contextLevel = NativeAutocompleteContextLevel.RICH,
        )

        val p1 = NativeInlineCompletionResolver.resolve(
            text = "",
            caret = NativeInlineCompletionCaret.collapsedAtEnd(""),
            history = history,
            agentSuggestion = "Run the Gradle tests",
            options = NativeInlineCompletionOptions(ngramTable = ngram, vocabulary = vocab, wordDictionary = dict),
        )
        assertEquals(NativeAutocompleteSource.SUGGESTION, p1?.source)

        val p2 = NativeInlineCompletionResolver.resolve(
            text = "fix ",
            caret = NativeInlineCompletionCaret.collapsedAtEnd("fix "),
            history = history,
            agentSuggestion = "Run the Gradle tests",
            options = NativeInlineCompletionOptions(ngramTable = ngram, vocabulary = vocab, wordDictionary = dict),
        )
        assertEquals(NativeAutocompleteSource.HISTORY, p2?.source)
        assertTrue(p2?.multiline == true)
        assertEquals("the build script…", p2?.displayRemainder)
        assertEquals("the build script\nand push", p2?.remainder)

        val p3v = NativeInlineCompletionResolver.resolve(
            text = "check Prom",
            caret = NativeInlineCompletionCaret.collapsedAtEnd("check Prom"),
            history = history,
            agentSuggestion = null,
            options = NativeInlineCompletionOptions(ngramTable = ngram, vocabulary = vocab, wordDictionary = dict),
        )
        assertEquals(NativeAutocompleteSource.VOCABULARY, p3v?.source)
        assertEquals("ptBox.tsx", p3v?.remainder)

        val p3n = NativeInlineCompletionResolver.resolve(
            text = "please run ",
            caret = NativeInlineCompletionCaret.collapsedAtEnd("please run "),
            history = emptyList(),
            agentSuggestion = null,
            options = NativeInlineCompletionOptions(ngramTable = ngram, vocabulary = vocab, wordDictionary = dict),
        )
        assertEquals(NativeAutocompleteSource.NGRAM, p3n?.source)
        assertEquals("the unit tests", p3n?.remainder)

        val p4 = NativeInlineCompletionResolver.resolve(
            text = "update docum",
            caret = NativeInlineCompletionCaret.collapsedAtEnd("update docum"),
            history = emptyList(),
            agentSuggestion = null,
            options = NativeInlineCompletionOptions(ngramTable = ngram, vocabulary = vocab, wordDictionary = dict),
        )
        assertEquals(NativeAutocompleteSource.DICTIONARY, p4?.source)
        assertEquals("entation", p4?.remainder)

        val p5 = NativeInlineCompletionResolver.resolve(
            text = "xyzzy ",
            caret = NativeInlineCompletionCaret.collapsedAtEnd("xyzzy "),
            history = emptyList(),
            agentSuggestion = null,
            options = NativeInlineCompletionOptions(modelCompletion = modelCandidate),
        )
        assertEquals(NativeAutocompleteSource.MODEL, p5?.source)
        assertEquals("continue with tests", p5?.remainder)
        assertEquals(NativeAutocompleteContextLevel.RICH, p5?.contextLevel)

        // Gates
        assertNull(
            NativeInlineCompletionResolver.resolve(
                text = "fix ",
                caret = NativeInlineCompletionCaret(2, 2),
                history = history,
                agentSuggestion = null,
            ),
        )
        assertNull(
            NativeInlineCompletionResolver.resolve(
                text = "fix ",
                caret = NativeInlineCompletionCaret.collapsedAtEnd("fix "),
                history = history,
                agentSuggestion = null,
                options = NativeInlineCompletionOptions(isComposing = true),
            ),
        )
        assertNull(
            NativeInlineCompletionResolver.resolve(
                text = "fix ",
                caret = NativeInlineCompletionCaret.collapsedAtEnd("fix "),
                history = history,
                agentSuggestion = null,
                options = NativeInlineCompletionOptions(isLocked = true),
            ),
        )
        assertNull(
            NativeInlineCompletionResolver.resolve(
                text = "fix ",
                caret = NativeInlineCompletionCaret.collapsedAtEnd("fix "),
                history = history,
                agentSuggestion = null,
                options = NativeInlineCompletionOptions(historyPickerOpen = true),
            ),
        )
    }

    @Test
    fun keyboardActionsAndExtractNextWordMatchWebBindings() {
        val suggestion = NativeInlineCompletion("Run tests", "Run tests", "Run tests", NativeAutocompleteSource.SUGGESTION, false)
        val historyComp = NativeInlineCompletion("fix the build", " the build", " the build", NativeAutocompleteSource.HISTORY, false)

        assertEquals(
            NativeInlineCompletionKeyAction.ACCEPT_ALL,
            NativeInlineCompletionResolver.resolveKeyAction(
                NativeInlineCompletionKeyEvent(NativeInlineCompletionKey.TAB),
                "fix",
                historyComp,
                pickerOpen = false,
                mentionOpen = false,
            ),
        )
        assertNull(
            NativeInlineCompletionResolver.resolveKeyAction(
                NativeInlineCompletionKeyEvent(NativeInlineCompletionKey.TAB),
                "fix",
                null,
                pickerOpen = false,
                mentionOpen = false,
            ),
        )
        assertEquals(
            NativeInlineCompletionKeyAction.ACCEPT_WORD,
            NativeInlineCompletionResolver.resolveKeyAction(
                NativeInlineCompletionKeyEvent(NativeInlineCompletionKey.ARROW_RIGHT, ctrl = true),
                "fix",
                historyComp,
                pickerOpen = false,
                mentionOpen = false,
            ),
        )
        assertEquals(
            NativeInlineCompletionKeyAction.ACCEPT_WORD,
            NativeInlineCompletionResolver.resolveKeyAction(
                NativeInlineCompletionKeyEvent(NativeInlineCompletionKey.ARROW_RIGHT, alt = true),
                "fix",
                historyComp,
                pickerOpen = false,
                mentionOpen = false,
            ),
        )
        assertEquals(
            NativeInlineCompletionKeyAction.ACCEPT_ALL,
            NativeInlineCompletionResolver.resolveKeyAction(
                NativeInlineCompletionKeyEvent(NativeInlineCompletionKey.ARROW_RIGHT),
                "",
                suggestion,
                pickerOpen = false,
                mentionOpen = false,
            ),
        )
        assertEquals(
            NativeInlineCompletionKeyAction.DISMISS,
            NativeInlineCompletionResolver.resolveKeyAction(
                NativeInlineCompletionKeyEvent(NativeInlineCompletionKey.ESCAPE),
                "fix",
                historyComp,
                pickerOpen = false,
                mentionOpen = false,
                inHistoryRecall = false,
            ),
        )
        assertNull(
            NativeInlineCompletionResolver.resolveKeyAction(
                NativeInlineCompletionKeyEvent(NativeInlineCompletionKey.ESCAPE),
                "fix",
                historyComp,
                pickerOpen = false,
                mentionOpen = false,
                inHistoryRecall = true,
            ),
        )
        assertEquals(" the", NativeInlineCompletionResolver.extractNextWord(" the build"))
        assertEquals("---", NativeInlineCompletionResolver.extractNextWord("---"))
    }

    @Test
    fun metricsTrackerAndCollectorRespectDwellTypedThroughAndAppLock() = runBlocking {
        var now = 10_000L
        val recorded = mutableListOf<NativeAutocompleteMetricEventInput>()
        val tracker = NativeAutocompleteImpressionTracker(
            nowMs = { now },
            enqueueEvent = { recorded.add(it) },
        )
        val comp = NativeInlineCompletion("run unit tests", "unit tests", "unit tests", NativeAutocompleteSource.HISTORY, false)

        tracker.observe("run ", comp, NativeAutocompleteDevice.TABLET)
        now += 100L
        tracker.observe("run xyz", null, NativeAutocompleteDevice.TABLET)
        assertTrue(recorded.isEmpty())

        tracker.observe("run ", comp, NativeAutocompleteDevice.TABLET)
        now += 400L
        tracker.snapshotIfShown()
        assertEquals(NativeAutocompleteClientOutcome.SHOWN, recorded.last().outcome)
        now += 50L
        tracker.recordAccept(comp, "run ", "unit", partial = true, device = NativeAutocompleteDevice.TABLET)
        assertEquals(NativeAutocompleteClientOutcome.ACCEPTED_PARTIAL, recorded.last().outcome)
        assertEquals(true, recorded.last().alreadyCountedShown)
        assertEquals(NativeAutocompleteDevice.TABLET, recorded.last().device)

        var locked = false
        val sentBatches = AtomicInteger(0)
        val collector = NativeAutocompleteMetricsCollector(
            flushIntervalMs = 0L,
            isLockedProvider = { locked },
            send = { sentBatches.incrementAndGet() },
        )
        collector.enqueue(recorded.first())
        locked = true
        assertFalse(collector.flush())
        assertEquals(0, sentBatches.get())

        locked = false
        assertTrue(collector.flush())
        assertEquals(1, sentBatches.get())
    }

    @Test
    fun storeSyncsHistoryCancelsInFlightModelRequestsAndWipesOnLock() = runBlocking {
        class FakeService : NativeChatService {
            var historyToReturn = listOf<NativePromptHistoryEntry>()
            var vocabToReturn = NativePromptVocabularyResponse.EMPTY
            var settingsToReturn = NativePlannerAutocompleteSettings.DISABLED
            var completionResponse = NativePromptCompletionResponse.EMPTY
            var completeDelayMs = 0L
            val warmupCalls = AtomicInteger(0)
            val completeCalls = AtomicInteger(0)
            val deletedIds = mutableListOf<Long>()

            override suspend fun fetchHistory(profile: ServerProfile, target: FastPathTargetSelection): List<NativeChatEvent> = emptyList()
            override suspend fun subscribePlannerEvents(profile: ServerProfile, chatId: String, hostId: String?, onEvent: (NativeChatEvent) -> Unit) {}
            override suspend fun sendPlannerMessage(profile: ServerProfile, chatId: String, hostId: String?, content: String, attachmentIds: List<String>, onEvent: (NativeChatEvent) -> Unit) {}
            override suspend fun queuePlannerMessage(profile: ServerProfile, chatId: String, hostId: String?, content: String, attachmentIds: List<String>): Int = 0
            override suspend fun resolvePlannerApproval(profile: ServerProfile, chatId: String, hostId: String?, approvalId: String, choice: NativeChatApprovalChoice, onEvent: (NativeChatEvent) -> Unit) {}
            override suspend fun interruptPlannerChat(profile: ServerProfile, chatId: String, hostId: String?) {}
            override suspend fun resolveSessionPermission(profile: ServerProfile, sessionId: String, hostId: String?, requestId: String, choice: NativeChatApprovalChoice) {}
            override suspend fun connectStructuredSession(profile: ServerProfile, sessionId: String, hostId: String?, afterSeq: Int?, epoch: String?, onFrame: (NativeStructuredWSFrame) -> Unit, onClosed: (NativeChatError?) -> Unit): NativeStructuredSessionSocket {
                throw NativeChatError.NotConfigured
            }
            override suspend fun uploadAttachment(profile: ServerProfile, hostId: String?, fileName: String, mimeType: String, bytes: ByteArray): String = "att-1"
            override suspend fun markRead(profile: ServerProfile, target: FastPathTargetSelection) {}

            override suspend fun fetchPromptHistory(profile: ServerProfile, hostId: String?, target: NativePromptHistoryScopeTarget): List<NativePromptHistoryEntry> = historyToReturn
            override suspend fun deletePromptHistoryEntry(profile: ServerProfile, hostId: String?, entryId: Long) {
                deletedIds.add(entryId)
            }
            override suspend fun fetchPromptVocabulary(profile: ServerProfile, hostId: String?, sessionId: String?, projectPath: String?): NativePromptVocabularyResponse = vocabToReturn
            override suspend fun fetchAutocompleteSettings(profile: ServerProfile, hostId: String?): NativePlannerAutocompleteSettings = settingsToReturn
            override suspend fun completePrompt(profile: ServerProfile, hostId: String?, request: NativePromptCompletionRequest): NativePromptCompletionResponse {
                if (request.warmup == true) warmupCalls.incrementAndGet() else completeCalls.incrementAndGet()
                if (completeDelayMs > 0L) delay(completeDelayMs)
                return completionResponse
            }
        }

        val service = FakeService().apply {
            historyToReturn = listOf(NativePromptHistoryEntry(serverId = 10L, text = "deploy the staging release", useCount = 5))
            vocabToReturn = NativePromptVocabularyResponse(
                files = listOf("apps/android/core/NativeChatStore.kt"),
                branches = listOf("feature/pa-460"),
            )
            settingsToReturn = NativePlannerAutocompleteSettings.DISABLED
        }

        val cache = NativePromptAutocompleteSharedCache()
        val store = NativeChatStore(
            service = service,
            autocompleteCache = cache,
            dictionaryCache = NativeWordDictionaryCache(),
        )
        store.configureAutocomplete(
            device = NativeAutocompleteDevice.TABLET,
            wordCompletionEnabled = false,
            modelDebounceMs = 20L,
        )

        val profile = ServerProfile(
            id = "p-1",
            name = "Test",
            urlString = "https://pocket.example.com",
            createdAtEpochMs = 1_700_000_000_000L,
        )
        val target = FastPathTargetSelection.CodingSession(
            sessionId = "s-1",
            hostId = "homesrv",
            title = "PA-460",
            agentDisplayName = "Claude",
            cwd = "/data/repo",
            isLive = false,
        )

        store.open(target = target, profile = profile)
        delay(80L)

        assertEquals(listOf("deploy the staging release"), store.currentState.sentPromptHistory)
        store.updateDraftText("depl")
        assertEquals(NativeAutocompleteSource.HISTORY, store.currentState.inlineCompletion?.source)
        assertEquals("oy the staging release", store.currentState.inlineCompletion?.remainder)

        // Inert when autocompleteModelId is unset
        store.handleComposerFocusGained(profile)
        store.updateDraftText("unmatched query ")
        delay(80L)
        assertEquals(0, service.warmupCalls.get())
        assertEquals(0, service.completeCalls.get())

        // Delete removes locally and calls DELETE /api/prompt-history/10
        store.deletePromptHistoryEntry(store.currentState.promptHistoryEntries.first(), profile)
        delay(50L)
        assertTrue(store.currentState.promptHistoryEntries.isEmpty())
        assertEquals(listOf(10L), service.deletedIds)

        // Enable autocomplete model & test warmup, single-flight cancellation, and rich sync
        cache.clearAll()
        service.settingsToReturn = NativePlannerAutocompleteSettings(
            autocompleteModelId = "model-fast",
            autocompleteContextLevel = NativeAutocompleteContextLevel.BASIC,
        )
        service.completeDelayMs = 40L
        service.completionResponse = NativePromptCompletionResponse(
            completion = "and run tests",
            latencyMs = 28,
            wireMode = NativePromptCompletionWireMode.COMPLETIONS,
            requestId = "r-42",
            modelId = "model-fast",
            contextLevel = NativeAutocompleteContextLevel.RICH,
        )
        store.open(target = target, profile = profile)
        delay(80L)

        store.handleComposerFocusGained(profile)
        delay(80L)
        assertEquals(1, service.warmupCalls.get())
        assertEquals(NativeAutocompleteContextLevel.RICH, store.currentState.autocompleteSettings.autocompleteContextLevel)

        store.updateDraftText("check ")
        store.updateDraftText("check all ")
        delay(150L)
        assertEquals(NativeAutocompleteSource.MODEL, store.currentState.inlineCompletion?.source)
        assertEquals("and run tests", store.currentState.inlineCompletion?.remainder)

        assertTrue(store.acceptInlineCompletionNextWord())
        assertEquals("check all and", store.currentState.draftText)
        assertEquals(" run tests", store.currentState.inlineCompletion?.remainder)

        // App Lock wipes state & shared RAM cache immediately
        store.setLocked(true)
        assertNull(store.currentState.inlineCompletion)
        assertTrue(store.currentState.promptHistoryEntries.isEmpty())
        assertNull(cache.history(profile.id, "homesrv", "code:/data/repo"))
    }
}
