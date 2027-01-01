import Foundation
import XCTest
@testable import PocketAgentCore

private final class SendableCounterBox: @unchecked Sendable {
    private let lock = NSLock()
    private var count = 0

    func increment() {
        lock.withLock { count += 1 }
    }

    var value: Int {
        lock.withLock { count }
    }
}

private final class FakeAutocompleteChatService: NativeChatService, @unchecked Sendable {
    private let lock = NSLock()
    var historyToReturn: [NativePromptHistoryEntry] = []
    var vocabToReturn: NativePromptVocabularyResponse = .empty
    var settingsToReturn: NativePlannerAutocompleteSettings = .disabled
    var completionResponse: NativePromptCompletionResponse = .empty
    var completeDelayNanos: UInt64 = 0
    var completeCallCount = 0
    var warmupCallCount = 0
    var recordedPrompts: [String] = []
    var deletedIDs: [Int64] = []

    func fetchHistory(profile: ServerProfile, target: FastPathTargetSelection) async throws -> [NativeChatEvent] { [] }
    func subscribePlannerEvents(profile: ServerProfile, chatID: String, hostID: String?, onEvent: @escaping @Sendable (NativeChatEvent) -> Void) async throws {}
    func sendPlannerMessage(profile: ServerProfile, chatID: String, hostID: String?, content: String, attachmentIDs: [String], onEvent: @escaping @Sendable (NativeChatEvent) -> Void) async throws {}
    func queuePlannerMessage(profile: ServerProfile, chatID: String, hostID: String?, content: String, attachmentIDs: [String]) async throws -> Int { 0 }
    func resolvePlannerApproval(profile: ServerProfile, chatID: String, hostID: String?, approvalID: String, choice: NativeChatApprovalChoice, onEvent: @escaping @Sendable (NativeChatEvent) -> Void) async throws {}
    func interruptPlannerChat(profile: ServerProfile, chatID: String, hostID: String?) async throws {}
    func resolveSessionPermission(profile: ServerProfile, sessionID: String, hostID: String?, requestID: String, choice: NativeChatApprovalChoice) async throws {}
    func connectStructuredSession(profile: ServerProfile, sessionID: String, hostID: String?, afterSeq: Int?, epoch: String?, onFrame: @escaping @Sendable (NativeStructuredWSFrame) -> Void, onClosed: @escaping @Sendable (NativeChatError?) -> Void) async throws -> NativeStructuredSessionSocket {
        throw NativeChatError.notConfigured
    }
    func uploadAttachment(profile: ServerProfile, hostID: String?, fileName: String, mimeType: String, data: Data) async throws -> String { "att-1" }
    func markRead(profile: ServerProfile, target: FastPathTargetSelection) async {}

    func fetchPromptHistory(profile: ServerProfile, hostID: String?, target: NativePromptHistoryScopeTarget) async throws -> [NativePromptHistoryEntry] {
        historyToReturn
    }
    func recordPromptHistory(profile: ServerProfile, hostID: String?, target: NativePromptHistoryScopeTarget, text: String) async throws -> NativePromptHistoryEntry? {
        lock.withLock { recordedPrompts.append(text) }
        return NativePromptHistoryEntry(serverID: 99, text: text)
    }
    func deletePromptHistoryEntry(profile: ServerProfile, hostID: String?, entryID: Int64) async throws {
        lock.withLock { deletedIDs.append(entryID) }
    }
    func fetchPromptVocabulary(profile: ServerProfile, hostID: String?, sessionID: String?, projectPath: String?) async throws -> NativePromptVocabularyResponse {
        vocabToReturn
    }
    func fetchAutocompleteSettings(profile: ServerProfile, hostID: String?) async throws -> NativePlannerAutocompleteSettings {
        settingsToReturn
    }
    func completePrompt(profile: ServerProfile, hostID: String?, request: NativePromptCompletionRequest) async throws -> NativePromptCompletionResponse {
        lock.withLock {
            if request.warmup == true {
                warmupCallCount += 1
            } else {
                completeCallCount += 1
            }
        }
        if completeDelayNanos > 0 {
            try await Task.sleep(nanoseconds: completeDelayNanos)
        }
        return completionResponse
    }
}

final class NativePromptAutocompleteTests: XCTestCase {

    // MARK: - Scope & Worktree Rollup

    func testWorkspaceNormalizationRollsUpLinkedWorktreesAndBuildsServerScope() {
        XCTAssertEqual(
            NativePromptHistoryScope.normalizeWorkspacePath("/data/repo/.worktrees/feature-native/"),
            "/data/repo"
        )
        XCTAssertEqual(
            NativePromptHistoryScope.normalizeWorkspacePath("C:\\repo\\.worktrees\\bugfix\\"),
            "C:\\repo"
        )
        XCTAssertEqual(
            NativePromptHistoryScope.codeScope(for: "/data/repo/.worktrees/pa-460"),
            "code:/data/repo"
        )
        XCTAssertNil(NativePromptHistoryScope.codeScope(for: "relative/path"))

        let codingTarget = FastPathTargetSelection.codingSession(
            sessionID: "sess-1",
            hostID: "homesrv",
            title: "PA-460",
            agentDisplayName: "Claude",
            cwd: "/data/repo/.worktrees/feature-native",
            isLive: true
        )
        let resolvedCoding = NativePromptHistoryScope.resolveTarget(for: codingTarget, resolvedCwd: nil)
        XCTAssertEqual(resolvedCoding?.scope, "code:/data/repo")
        XCTAssertEqual(resolvedCoding?.sessionID, "sess-1")

        let plannerTarget = FastPathTargetSelection.plannerChat(
            chatID: "chat-9",
            hostID: nil,
            title: "Planner",
            workspaceName: nil
        )
        let resolvedPlanner = NativePromptHistoryScope.resolveTarget(for: plannerTarget, resolvedCwd: nil)
        XCTAssertEqual(resolvedPlanner?.scope, "planner")
        XCTAssertEqual(resolvedPlanner?.chatID, "chat-9")
    }

    func testRequestBuildersRespectHubHostPrefix() {
        let target = NativePromptHistoryScopeTarget(scope: "code:/data/repo", sessionID: "s1", projectPath: "/data/repo")
        let histReq = NativeChatRequestBuilder.promptHistoryListRequest(
            baseURLString: "https://hub.example.com",
            hostID: "homesrv",
            target: target,
            cookieHeader: "pa_session=abc"
        )
        XCTAssertNotNil(histReq)
        XCTAssertEqual(histReq?.url?.path, "/h/homesrv/api/prompt-history")
        XCTAssertTrue(histReq?.url?.query?.contains("scope=code%3A%2Fdata%2Frepo") == true || histReq?.url?.query?.contains("scope=code:/data/repo") == true)

        let vocabReq = NativeChatRequestBuilder.promptVocabularyRequest(
            baseURLString: "https://hub.example.com",
            hostID: "homesrv",
            sessionID: "s1",
            projectPath: nil,
            cookieHeader: "pa_session=abc"
        )
        XCTAssertEqual(vocabReq?.url?.path, "/h/homesrv/api/prompt-history/vocabulary")

        let completeReq = NativeChatRequestBuilder.completePromptRequest(
            baseURLString: "https://hub.example.com",
            hostID: "homesrv",
            payload: NativePromptCompletionRequest(text: "fix ", device: .tablet),
            cookieHeader: "pa_session=abc"
        )
        XCTAssertEqual(completeReq?.url?.path, "/h/homesrv/api/complete")
        XCTAssertEqual(completeReq?.httpMethod, "POST")

        let metricsReq = NativeChatRequestBuilder.autocompleteMetricsRequest(
            baseURLString: "https://hub.example.com",
            hostID: "homesrv",
            events: [NativeAutocompleteMetricEventInput(ts: 1000, source: .history, device: .tablet, outcome: .acceptedFull)],
            cookieHeader: "pa_session=abc"
        )
        XCTAssertEqual(metricsReq?.url?.path, "/h/homesrv/api/autocomplete/metrics")

        let deleteReq = NativeChatRequestBuilder.deletePromptHistoryRequest(
            baseURLString: "https://hub.example.com",
            hostID: "homesrv",
            entryID: 42,
            cookieHeader: "pa_session=abc"
        )
        XCTAssertEqual(deleteReq?.url?.path, "/h/homesrv/api/prompt-history/42")
        XCTAssertEqual(deleteReq?.httpMethod, "DELETE")
    }

    // MARK: - Layer 2: Frecency Scoring & Ranking

    func testFrecencyPrefersFrequentPromptsAndDecaysStaleEntries() {
        let now: Int64 = 1_700_000_000_000
        let oneDayMs: Int64 = 24 * 60 * 60 * 1000
        let thirtyDaysMs: Int64 = 30 * oneDayMs

        let entries = [
            NativePromptHistoryEntry(serverID: 1, text: "run tests in server", lastUsedAtMs: now - oneDayMs, useCount: 1),
            NativePromptHistoryEntry(serverID: 2, text: "run tests across all packages", lastUsedAtMs: now - oneDayMs, useCount: 7),
            NativePromptHistoryEntry(serverID: 3, text: "run tests old legacy", lastUsedAtMs: now - thirtyDaysMs, useCount: 10),
        ]

        let best = NativeFrecencyScorer.findBestMatch(history: entries, typedText: "run ", nowMs: now)
        XCTAssertEqual(best, "run tests across all packages")

        let filtered = NativeFrecencyScorer.filterRecentPrompts(entries, query: "LEGACY")
        XCTAssertEqual(filtered.map(\.text), ["run tests old legacy"])
    }

    // MARK: - Layer 3a: N-gram Next-Word Prediction

    func testNgramPredictsConfidentContinuationsAndRejectsLowConfidence() {
        let history = [
            NativePromptHistoryEntry(text: "please run the unit tests now", useCount: 3),
            NativePromptHistoryEntry(text: "please run the integration suite", useCount: 1),
            NativePromptHistoryEntry(text: "check the build log\nnext line ignored", useCount: 2),
        ]
        let table = NativeNgramPredictor.buildTable(from: history)

        let predicted = NativeNgramPredictor.predictNextWords(table: table, contextWords: ["please", "run"])
        XCTAssertEqual(predicted, ["the", "unit", "tests"])

        // Mid-word prefix filtering preserves active continuation.
        let mid = NativeNgramPredictor.predictNextWords(
            table: table,
            contextWords: ["run", "the"],
            prefixFilter: "un"
        )
        XCTAssertEqual(mid, ["unit", "tests", "now"])

        // Ambiguous split below 0.6 share yields nil.
        let ambiguous = NativeNgramPredictor.buildTable(from: [
            NativePromptHistoryEntry(text: "open file alpha", useCount: 2),
            NativePromptHistoryEntry(text: "open file beta", useCount: 2),
        ])
        XCTAssertNil(NativeNgramPredictor.predictNextWords(table: ambiguous, contextWords: ["open", "file"]))
    }

    // MARK: - Layer 3b: Project & Session Vocabulary

    func testVocabularyRanksSessionFilesOverProjectFilesAndSkipsStopwordsAndMentions() {
        let vocab = NativeVocabularyBuilder.build(NativeVocabularySources(
            projectFiles: ["apps/web/src/components/PromptBox.test.tsx", "apps/web/src/theme.ts"],
            sessionFiles: ["apps/web/src/components/PromptBox.tsx"],
            symbols: ["resolveInlineCompletion"],
            branches: ["feature/pa-460-autocomplete"],
            jiraKeys: ["PA-460"],
            commands: [
                NativeSlashCommandInfo(name: "compact", description: "Compact"),
                NativeSlashCommandInfo(name: "termcmd", description: "Terminal", availability: .terminalOnly),
            ]
        ))

        let hit = NativeVocabularyBuilder.matchToken("Prom", in: vocab)
        XCTAssertEqual(hit?.value, "PromptBox.tsx")
        XCTAssertEqual(hit?.kind, .sessionFile)

        // Lowercase English stopword "the" must NOT complete to "theme.ts".
        XCTAssertNil(NativeVocabularyBuilder.matchToken("the", in: vocab))

        // `@` mentions are left to the dedicated mention picker.
        XCTAssertNil(NativeVocabularyBuilder.matchToken("@Prom", in: vocab))

        // Branch-embedded Jira key extracted automatically.
        let jiraHit = NativeVocabularyBuilder.matchToken("PA-4", in: vocab)
        XCTAssertEqual(jiraHit?.value, "PA-460")
        XCTAssertEqual(jiraHit?.kind, .jiraKey)

        // Symbol completion works mid-word.
        let symHit = NativeVocabularyBuilder.matchToken("resolveIn", in: vocab)
        XCTAssertEqual(symHit?.value, "resolveInlineCompletion")
    }

    // MARK: - Layer 4: Bundled English Word Dictionary

    func testBundledEnglishDictionaryLoadsAndAppliesRankingAndPersonalWords() async {
        let cache = NativeWordDictionaryCache()
        let base = await cache.loadBundledBaseDictionary()
        XCTAssertNotNil(base, "Bundled english-words.txt should load from PocketAgentCore bundle")
        XCTAssertGreaterThan(base?.size ?? 0, 30_000)

        let dict = NativeWordDictionaryEngine.buildDictionary(
            base: base!,
            personalCounts: ["kubernetes": 3, "refactoring": 2]
        )

        // Personal word outranks generic words.
        XCTAssertEqual(NativeWordDictionaryEngine.matchWord("kuber", in: dict), "kubernetes")

        // Very common complete word ("that", "with", "test") must not be noisily extended.
        XCTAssertNil(NativeWordDictionaryEngine.matchWord("that", in: dict))

        // Identifiers, paths, slash commands, and mentions are excluded by extractToken.
        XCTAssertEqual(NativeWordDictionaryEngine.extractToken(from: "src/refact"), "")
        XCTAssertEqual(NativeWordDictionaryEngine.extractToken(from: "camelCase"), "")
        XCTAssertEqual(NativeWordDictionaryEngine.extractToken(from: "/comp"), "")
        XCTAssertEqual(NativeWordDictionaryEngine.extractToken(from: "@file"), "")
        XCTAssertEqual(NativeWordDictionaryEngine.extractToken(from: "please refact"), "refact")
    }

    // MARK: - 5-Layer Priority Pipeline & Gates

    func testFiveLayerPriorityPipelineAndSuppressionGates() {
        let history = [
            NativePromptHistoryEntry(text: "fix the build script\nand push", useCount: 4),
            NativePromptHistoryEntry(text: "please run the unit tests", useCount: 3),
        ]
        let ngram = NativeNgramPredictor.buildTable(from: history)
        let vocab = NativeVocabularyBuilder.build(NativeVocabularySources(
            sessionFiles: ["Sources/PromptBox.tsx"]
        ))
        let dict = NativeWordDictionaryEngine.buildDictionary(words: ["documentation", "deploy", "database"])
        let modelCandidate = NativePendingModelCompletion(
            baseText: "xyzzy ",
            remainder: "continue with tests",
            requestID: "req-1",
            modelID: "m-1",
            wireMode: .completions,
            latencyMs: 45,
            contextLevel: .rich
        )

        // 1. Empty-box follow-up suggestion
        let p1 = NativeInlineCompletionResolver.resolve(
            text: "",
            caret: .collapsedAtEnd(of: ""),
            history: history,
            agentSuggestion: "Run the Swift tests",
            options: NativeInlineCompletionOptions(ngramTable: ngram, vocabulary: vocab, wordDictionary: dict)
        )
        XCTAssertEqual(p1?.source, .suggestion)
        XCTAssertEqual(p1?.remainder, "Run the Swift tests")

        // 2. Frecency history beats local layers & truncates multiline displayRemainder with ellipsis
        let p2 = NativeInlineCompletionResolver.resolve(
            text: "fix ",
            caret: .collapsedAtEnd(of: "fix "),
            history: history,
            agentSuggestion: "Run the Swift tests",
            options: NativeInlineCompletionOptions(ngramTable: ngram, vocabulary: vocab, wordDictionary: dict)
        )
        XCTAssertEqual(p2?.source, .history)
        XCTAssertTrue(p2?.multiline == true)
        XCTAssertEqual(p2?.displayRemainder, "the build script…")
        XCTAssertEqual(p2?.remainder, "the build script\nand push")

        // 3a. Vocabulary mid-word beats dictionary
        let p3v = NativeInlineCompletionResolver.resolve(
            text: "check Prom",
            caret: .collapsedAtEnd(of: "check Prom"),
            history: history,
            agentSuggestion: nil,
            options: NativeInlineCompletionOptions(ngramTable: ngram, vocabulary: vocab, wordDictionary: dict)
        )
        XCTAssertEqual(p3v?.source, .vocabulary)
        XCTAssertEqual(p3v?.remainder, "ptBox.tsx")

        // 3b. N-gram after trailing horizontal space
        let p3n = NativeInlineCompletionResolver.resolve(
            text: "please run ",
            caret: .collapsedAtEnd(of: "please run "),
            history: [],
            agentSuggestion: nil,
            options: NativeInlineCompletionOptions(ngramTable: ngram, vocabulary: vocab, wordDictionary: dict)
        )
        XCTAssertEqual(p3n?.source, .ngram)
        XCTAssertEqual(p3n?.remainder, "the unit tests")

        // 4. Dictionary finishes plain English word when higher layers don't match
        let p4 = NativeInlineCompletionResolver.resolve(
            text: "update docum",
            caret: .collapsedAtEnd(of: "update docum"),
            history: [],
            agentSuggestion: nil,
            options: NativeInlineCompletionOptions(ngramTable: ngram, vocabulary: vocab, wordDictionary: dict)
        )
        XCTAssertEqual(p4?.source, .dictionary)
        XCTAssertEqual(p4?.remainder, "entation")

        // 5. Model continuation fills empty ghost only
        let p5 = NativeInlineCompletionResolver.resolve(
            text: "xyzzy ",
            caret: .collapsedAtEnd(of: "xyzzy "),
            history: [],
            agentSuggestion: nil,
            options: NativeInlineCompletionOptions(modelCompletion: modelCandidate)
        )
        XCTAssertEqual(p5?.source, .model)
        XCTAssertEqual(p5?.remainder, "continue with tests")
        XCTAssertEqual(p5?.requestID, "req-1")
        XCTAssertEqual(p5?.contextLevel, .rich)

        // Gates: mid-text caret, IME composing, picker open, App Lock, dismissed
        XCTAssertNil(NativeInlineCompletionResolver.resolve(
            text: "fix ",
            caret: NativeInlineCompletionCaret(selectionStart: 2, selectionEnd: 2),
            history: history,
            agentSuggestion: nil
        ))
        XCTAssertNil(NativeInlineCompletionResolver.resolve(
            text: "fix ",
            caret: .collapsedAtEnd(of: "fix "),
            history: history,
            agentSuggestion: nil,
            options: NativeInlineCompletionOptions(isComposing: true)
        ))
        XCTAssertNil(NativeInlineCompletionResolver.resolve(
            text: "fix ",
            caret: .collapsedAtEnd(of: "fix "),
            history: history,
            agentSuggestion: nil,
            options: NativeInlineCompletionOptions(isLocked: true)
        ))
        XCTAssertNil(NativeInlineCompletionResolver.resolve(
            text: "fix ",
            caret: .collapsedAtEnd(of: "fix "),
            history: history,
            agentSuggestion: nil,
            options: NativeInlineCompletionOptions(pickerOpen: true)
        ))
        XCTAssertNil(NativeInlineCompletionResolver.resolve(
            text: "fix ",
            caret: .collapsedAtEnd(of: "fix "),
            history: history,
            agentSuggestion: nil,
            options: NativeInlineCompletionOptions(historyPickerOpen: true)
        ))
    }

    // MARK: - Keyboard Actions & Next-Word Extraction

    func testKeyboardActionsAndExtractNextWord() {
        let suggestionCompletion = NativeInlineCompletion(
            fullText: "Run tests",
            remainder: "Run tests",
            displayRemainder: "Run tests",
            source: .suggestion,
            multiline: false
        )
        let historyCompletion = NativeInlineCompletion(
            fullText: "fix the build",
            remainder: " the build",
            displayRemainder: " the build",
            source: .history,
            multiline: false
        )

        // Tab accepts full only when completion is active & pickers closed.
        XCTAssertEqual(
            NativeInlineCompletionResolver.resolveKeyAction(
                event: NativeInlineCompletionKeyEvent(key: .tab),
                text: "fix",
                completion: historyCompletion,
                pickerOpen: false,
                mentionOpen: false
            ),
            .acceptAll
        )
        XCTAssertNil(
            NativeInlineCompletionResolver.resolveKeyAction(
                event: NativeInlineCompletionKeyEvent(key: .tab),
                text: "fix",
                completion: nil,
                pickerOpen: false,
                mentionOpen: false
            )
        )
        XCTAssertNil(
            NativeInlineCompletionResolver.resolveKeyAction(
                event: NativeInlineCompletionKeyEvent(key: .tab),
                text: "fix",
                completion: historyCompletion,
                pickerOpen: true,
                mentionOpen: false
            )
        )

        // Ctrl+Right & Option+Right accept next word.
        XCTAssertEqual(
            NativeInlineCompletionResolver.resolveKeyAction(
                event: NativeInlineCompletionKeyEvent(key: .arrowRight, control: true),
                text: "fix",
                completion: historyCompletion,
                pickerOpen: false,
                mentionOpen: false
            ),
            .acceptWord
        )
        XCTAssertEqual(
            NativeInlineCompletionResolver.resolveKeyAction(
                event: NativeInlineCompletionKeyEvent(key: .arrowRight, option: true),
                text: "fix",
                completion: historyCompletion,
                pickerOpen: false,
                mentionOpen: false
            ),
            .acceptWord
        )

        // Plain Right arrow on empty input accepts follow-up suggestion only.
        XCTAssertEqual(
            NativeInlineCompletionResolver.resolveKeyAction(
                event: NativeInlineCompletionKeyEvent(key: .arrowRight),
                text: "",
                completion: suggestionCompletion,
                pickerOpen: false,
                mentionOpen: false
            ),
            .acceptAll
        )
        XCTAssertNil(
            NativeInlineCompletionResolver.resolveKeyAction(
                event: NativeInlineCompletionKeyEvent(key: .arrowRight),
                text: "fix",
                completion: historyCompletion,
                pickerOpen: false,
                mentionOpen: false
            )
        )

        // Escape dismisses unless in history recall.
        XCTAssertEqual(
            NativeInlineCompletionResolver.resolveKeyAction(
                event: NativeInlineCompletionKeyEvent(key: .escape),
                text: "fix",
                completion: historyCompletion,
                pickerOpen: false,
                mentionOpen: false,
                inHistoryRecall: false
            ),
            .dismiss
        )
        XCTAssertNil(
            NativeInlineCompletionResolver.resolveKeyAction(
                event: NativeInlineCompletionKeyEvent(key: .escape),
                text: "fix",
                completion: historyCompletion,
                pickerOpen: false,
                mentionOpen: false,
                inHistoryRecall: true
            )
        )

        // Word chunk extraction consumes leading spaces/punctuation + word.
        XCTAssertEqual(NativeInlineCompletionResolver.extractNextWord(from: " the build"), " the")
        XCTAssertEqual(NativeInlineCompletionResolver.extractNextWord(from: "---"), "---")
    }

    // MARK: - Metrics Impression Tracker & Collector

    @MainActor
    func testMetricsImpressionTrackerDwellTypedThroughAcceptAndLockRefusal() async {
        var now: Int64 = 10_000
        var recorded: [NativeAutocompleteMetricEventInput] = []
        let tracker = NativeAutocompleteImpressionTracker(
            nowMs: { now },
            enqueueEvent: { recorded.append($0) }
        )

        let comp = NativeInlineCompletion(
            fullText: "run unit tests",
            remainder: "unit tests",
            displayRemainder: "unit tests",
            source: .history,
            multiline: false
        )

        // Short flicker < 300ms dropped on divergence.
        tracker.observe(text: "run ", completion: comp, device: .tablet)
        now += 100
        tracker.observe(text: "run xyz", completion: nil, device: .tablet)
        XCTAssertTrue(recorded.isEmpty)

        // Typing through >= 3 chars emits `typed_through`.
        tracker.observe(text: "run ", completion: comp, device: .tablet)
        now += 150
        let comp2 = NativeInlineCompletion(
            fullText: "run unit tests",
            remainder: "tests",
            displayRemainder: "tests",
            source: .history,
            multiline: false
        )
        tracker.observe(text: "run unit ", completion: comp2, device: .tablet)
        now += 50
        tracker.observe(text: "run unit other", completion: nil, device: .tablet)
        XCTAssertEqual(recorded.last?.outcome, .typedThrough)
        XCTAssertEqual(recorded.last?.device, .tablet)
        XCTAssertGreaterThanOrEqual(recorded.last?.typedThroughChars ?? 0, 3)

        // Dwell snapshot + accept avoids double-counting `shown`.
        tracker.observe(text: "run ", completion: comp, device: .phone)
        now += 400
        tracker.snapshotIfShown()
        XCTAssertEqual(recorded.last?.outcome, .shown)
        now += 50
        tracker.recordAccept(
            completion: comp,
            text: "run ",
            acceptedChunk: "unit",
            partial: true,
            device: .phone
        )
        XCTAssertEqual(recorded.last?.outcome, .acceptedPartial)
        XCTAssertEqual(recorded.last?.alreadyCountedShown, true)
        XCTAssertEqual(recorded.last?.acceptedChars, 4)

        // Collector refuses flushing while App Lock is active.
        var isLocked = true
        let sentBatches = SendableCounterBox()
        let collector = NativeAutocompleteMetricsCollector(
            flushIntervalSeconds: 0,
            isLockedProvider: { isLocked },
            send: { _ in sentBatches.increment() }
        )
        isLocked = false
        collector.enqueue(recorded[0])
        isLocked = true
        let flushedWhileLocked = await collector.flush()
        XCTAssertFalse(flushedWhileLocked)
        XCTAssertEqual(sentBatches.value, 0)

        isLocked = false
        let flushedUnlocked = await collector.flush()
        XCTAssertTrue(flushedUnlocked)
        XCTAssertEqual(sentBatches.value, 1)
    }

    // MARK: - Store Integration: History Sync, Model Cancellation, App Lock & Performance

    @MainActor
    func testStoreSyncsHistoryModelCancellationAndWipesOnLock() async throws {
        let service = FakeAutocompleteChatService()
        service.historyToReturn = [
            NativePromptHistoryEntry(serverID: 10, text: "deploy the staging release", useCount: 5),
        ]
        service.vocabToReturn = NativePromptVocabularyResponse(
            files: ["apps/ios/Sources/PocketAgentCore/NativeChatStore.swift"],
            branches: ["feature/pa-460"]
        )
        service.settingsToReturn = NativePlannerAutocompleteSettings(
            autocompleteModelID: nil,
            autocompleteContextLevel: .basic,
            autocompleteLogText: false
        )

        let cache = NativePromptAutocompleteSharedCache()
        let store = NativeChatStore(
            service: service,
            autocompleteCache: cache,
            dictionaryCache: NativeWordDictionaryCache()
        )
        store.configureAutocomplete(device: .tablet, wordCompletionEnabled: false, modelDebounceMs: 20)

        let profile = try ServerProfile(id: UUID(), name: "Test", urlString: "https://pocket.example.com")
        let target = FastPathTargetSelection.codingSession(
            sessionID: "s1",
            hostID: "homesrv",
            title: "PA-460",
            agentDisplayName: "Claude",
            cwd: "/data/repo",
            isLive: false
        )

        await store.open(target: target, profile: profile)
        try? await Task.sleep(nanoseconds: 80_000_000)

        // Synced history seeds Up/Down recall (`sentPromptHistory`) and inline completion.
        XCTAssertEqual(store.sentPromptHistory, ["deploy the staging release"])
        store.draftText = "depl"
        XCTAssertEqual(store.inlineCompletion?.source, .history)
        XCTAssertEqual(store.inlineCompletion?.remainder, "oy the staging release")

        // Model continuation stays completely inert when `autocompleteModelId == nil`.
        store.handleComposerFocusGained(profile: profile)
        store.draftText = "unmatched query "
        try? await Task.sleep(nanoseconds: 80_000_000)
        XCTAssertEqual(service.warmupCallCount, 0)
        XCTAssertEqual(service.completeCallCount, 0)

        // Delete entry removes locally and calls DELETE /api/prompt-history/10.
        store.deletePromptHistoryEntry(store.promptHistoryEntries[0], profile: profile)
        try? await Task.sleep(nanoseconds: 50_000_000)
        XCTAssertTrue(store.promptHistoryEntries.isEmpty)
        XCTAssertEqual(service.deletedIDs, [10])

        // Enable autocomplete model & verify focus warmup, single-flight cancellation, and authoritative contextLevel sync.
        cache.clearAll()
        service.settingsToReturn = NativePlannerAutocompleteSettings(
            autocompleteModelID: "model-fast",
            autocompleteContextLevel: .basic,
            autocompleteLogText: false
        )
        service.completeDelayNanos = 40_000_000
        service.completionResponse = NativePromptCompletionResponse(
            completion: "and run tests",
            latencyMs: 30,
            wireMode: .completions,
            requestID: "r-42",
            modelID: "model-fast",
            contextLevel: .rich
        )
        await store.open(target: target, profile: profile)
        try? await Task.sleep(nanoseconds: 80_000_000)

        store.handleComposerFocusGained(profile: profile)
        try? await Task.sleep(nanoseconds: 80_000_000)
        XCTAssertEqual(service.warmupCallCount, 1)
        XCTAssertEqual(store.autocompleteSettings.autocompleteContextLevel, .rich)

        // Rapid typing cancels first debounced request; final pause resolves model ghost.
        store.draftText = "check "
        store.draftText = "check all "
        try? await Task.sleep(nanoseconds: 150_000_000)
        XCTAssertEqual(store.inlineCompletion?.source, .model)
        XCTAssertEqual(store.inlineCompletion?.remainder, "and run tests")

        // Accepting next word consumes "and" and keeps remainder alive.
        XCTAssertTrue(store.acceptInlineCompletionNextWord())
        XCTAssertEqual(store.draftText, "check all and")
        XCTAssertEqual(store.inlineCompletion?.remainder, " run tests")

        // App Lock wipes history, inline completion, and shared RAM cache immediately.
        store.setLocked(true)
        XCTAssertNil(store.inlineCompletion)
        XCTAssertTrue(store.promptHistoryEntries.isEmpty)
        XCTAssertNil(cache.history(profileID: profile.id, hostID: "homesrv", scopeCacheKey: "code:/data/repo"))
    }

    func testLocalResolutionStaysWellUnderFrameBudget() async {
        let base = await NativeWordDictionaryCache.shared.loadBundledBaseDictionary()
        let dict = base.map { NativeWordDictionaryEngine.buildDictionary(base: $0) }
        let history = (0..<500).map { i in
            NativePromptHistoryEntry(
                serverID: Int64(i + 1),
                text: "check module \(i) tests and verify build pipeline",
                useCount: (i % 5) + 1
            )
        }
        let ngram = NativeNgramPredictor.buildTable(from: history)
        let vocab = NativeVocabularyBuilder.build(NativeVocabularySources(
            projectFiles: (0..<300).map { "apps/ios/Sources/Module\($0)/File\($0).swift" },
            branches: ["master", "feature/pa-460"]
        ))
        let options = NativeInlineCompletionOptions(
            ngramTable: ngram,
            vocabulary: vocab,
            wordDictionary: dict
        )

        let start = Date()
        for _ in 0..<100 {
            _ = NativeInlineCompletionResolver.resolve(
                text: "please refact",
                caret: .collapsedAtEnd(of: "please refact"),
                history: history,
                agentSuggestion: nil,
                options: options
            )
        }
        let avgMs = (Date().timeIntervalSince(start) * 1000.0) / 100.0
        XCTAssertLessThan(avgMs, 5.0, "Per-keystroke local resolution should stay well under one frame")
    }
}
