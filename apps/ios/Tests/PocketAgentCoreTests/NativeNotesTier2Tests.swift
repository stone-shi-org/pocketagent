import XCTest
@testable import PocketAgentCore

final class NativeNotesTier2Tests: XCTestCase {

    // MARK: - Helpers

    private func makeProfile(url: String = "https://pa.example.com") -> ServerProfile {
        try! ServerProfile(id: UUID(), name: "Test Server", urlString: url, kind: .standalone)
    }

    private final class MockTier2Service: NativeNotesTier2Service, @unchecked Sendable {
        var translateEvents: [NativeNoteTranslateSSEEvent] = []
        var translateError: Error?
        var lastTranslateText: String?
        var lastTranslateLang: String?
        var lastTranslateHostID: String?

        var learningContextResult: NativeLearningNoteContext?
        var masteryOutcome: NativeMasteryUpdateOutcome = .updated(
            NativeMasteryUpdateResult(
                vaultID: "v1",
                path: "curriculum/l1.md",
                version: "ver_new_12345678",
                mastery: 3,
                lastReviewed: "2027-01-01",
                nextReview: "2027-01-08"
            )
        )
        var lastMasteryBaseVersion: String?

        var healthSnapshot = NativeVaultHealthSnapshot(
            vaultID: "v1",
            staleDays: 90,
            stats: NativeVaultHealthStats(
                totalNotes: 12,
                unresolvedTargetCount: 1,
                orphanCount: 1,
                staleCount: 1,
                uningestedRawCount: 1
            ),
            unresolvedLinks: [NativeVaultHealthUnresolvedLink(target: "Missing Concept", count: 2, sources: ["wiki/a.md"])],
            orphans: [NativeVaultHealthOrphan(path: "wiki/orphan.md", title: "Orphan")],
            staleNotes: [NativeVaultHealthStaleNote(path: "wiki/old.md", title: "Old", ageDays: 120, basis: "mtime")],
            uningestedRaw: [NativeVaultHealthUningestedRaw(path: "raw/paper.md", title: "Paper", sourceTier: "primary")]
        )

        var versionsSnapshot = NativeDocFileVersionsSnapshot(
            relPath: "notes/plan.md",
            currentSha256: "sha_cur_12345678",
            versions: [
                NativeDocFileVersion(id: "ver2", workspaceID: "v1", relPath: "notes/plan.md", sha256: "sha_cur_12345678", prevSha256: "sha_prev_12345678", size: 120, createdAt: 2_000, actor: "user", summary: "Edited section 2"),
                NativeDocFileVersion(id: "ver1", workspaceID: "v1", relPath: "notes/plan.md", sha256: "sha_prev_12345678", prevSha256: nil, size: 80, createdAt: 1_000, actor: "user", summary: "Created note"),
            ]
        )

        var compareSnapshot = NativeDocVersionCompareSnapshot(
            relPath: "notes/plan.md",
            fromVersionID: "ver1",
            toVersionID: "ver2",
            fromSha256: "sha_prev_12345678",
            toSha256: "sha_cur_12345678",
            summary: "+1 -1 lines",
            diffLines: [
                NativeDocVersionDiffLine(type: .context, text: "# Plan", oldLine: 1, newLine: 1),
                NativeDocVersionDiffLine(type: .del, text: "Draft v1", oldLine: 2, newLine: nil),
                NativeDocVersionDiffLine(type: .add, text: "Draft v2", oldLine: nil, newLine: 2),
            ]
        )

        var restoreCount = 0
        var vaultDetail = NativeVaultSettingsDetail(
            id: "v1",
            name: "Study Vault",
            inboxDir: "Inbox",
            autoApproveEdits: false,
            indexMode: .fts,
            isGitRepo: true,
            gitBranch: "main"
        )
        var vaultConfig = NativeVaultConfigSnapshot(
            vaultID: "v1",
            exists: true,
            version: "cfg_ver_12345678",
            readOnly: false,
            knowledgeEnabled: true,
            knowledgeStaleDays: 90,
            knowledgeFolders: .defaults
        )
        var lastPatchedAutoApprove: Bool?
        var chatsSnapshot = NativeVaultChatsSnapshot(
            vaultID: "v1",
            codingChats: [NativeVaultCodingChatItem(sessionID: "sess1", title: "Refactor wiki", cwd: "/vault", isLive: true)],
            plannerChats: [NativeVaultPlannerChatItem(id: "chat1", title: "Study Coach")]
        )

        func streamTranslate(
            profile: ServerProfile,
            vaultID: String,
            hostID: String?,
            text: String,
            targetLanguage: String,
            context: NativeNoteTranslateContext?,
            onEvent: @escaping @Sendable (NativeNoteTranslateSSEEvent) -> Void
        ) async throws {
            lastTranslateText = text
            lastTranslateLang = targetLanguage
            lastTranslateHostID = hostID
            if let translateError { throw translateError }
            for evt in translateEvents {
                onEvent(evt)
            }
        }

        func fetchNoteLearningContext(profile: ServerProfile, vaultID: String, hostID: String?, notePath: String, asOfDate: String) async throws -> NativeLearningNoteContext? {
            learningContextResult
        }

        func updateNoteMastery(profile: ServerProfile, vaultID: String, hostID: String?, path: String, mastery: Int, lastReviewed: String?, nextReview: String?, baseVersion: String?) async -> NativeMasteryUpdateOutcome {
            lastMasteryBaseVersion = baseVersion
            return masteryOutcome
        }

        func fetchVaultHealth(profile: ServerProfile, vaultID: String, hostID: String?, limit: Int) async throws -> NativeVaultHealthSnapshot {
            healthSnapshot
        }

        func listFileVersions(profile: ServerProfile, vaultID: String, hostID: String?, path: String) async throws -> NativeDocFileVersionsSnapshot {
            versionsSnapshot
        }

        func compareFileVersions(profile: ServerProfile, vaultID: String, hostID: String?, beforeVersionID: String?, afterVersionID: String) async throws -> NativeDocVersionCompareSnapshot {
            compareSnapshot
        }

        func restoreFileVersion(profile: ServerProfile, vaultID: String, hostID: String?, versionID: String, target: String) async throws -> NativeDocRestoreVersionResult {
            restoreCount += 1
            return NativeDocRestoreVersionResult(
                ok: true,
                relPath: "notes/plan.md",
                version: versionsSnapshot.versions[0]
            )
        }

        func fetchVaultSettingsDetail(profile: ServerProfile, vaultID: String, hostID: String?) async throws -> NativeVaultSettingsDetail {
            vaultDetail
        }

        func patchVaultSettings(profile: ServerProfile, vaultID: String, hostID: String?, patch: NativeVaultSettingsPatch) async throws -> NativeVaultSettingsDetail {
            lastPatchedAutoApprove = patch.autoApproveEdits
            vaultDetail = NativeVaultSettingsDetail(
                id: vaultDetail.id,
                name: patch.name ?? vaultDetail.name,
                inboxDir: patch.inboxDir ?? vaultDetail.inboxDir,
                autoApproveEdits: patch.autoApproveEdits ?? vaultDetail.autoApproveEdits,
                indexMode: patch.indexMode ?? vaultDetail.indexMode,
                isGitRepo: vaultDetail.isGitRepo,
                gitBranch: vaultDetail.gitBranch
            )
            return vaultDetail
        }

        func fetchVaultConfig(profile: ServerProfile, vaultID: String, hostID: String?) async throws -> NativeVaultConfigSnapshot {
            vaultConfig
        }

        func patchVaultKnowledgeConfig(profile: ServerProfile, vaultID: String, hostID: String?, baseVersion: String?, patch: NativeVaultKnowledgeConfigPatch) async throws -> NativeVaultConfigSnapshot {
            vaultConfig = NativeVaultConfigSnapshot(
                vaultID: vaultConfig.vaultID,
                exists: true,
                version: "cfg_ver_updated_2",
                readOnly: vaultConfig.readOnly,
                knowledgeEnabled: patch.enabled ?? vaultConfig.knowledgeEnabled,
                knowledgeStaleDays: patch.staleDays ?? vaultConfig.knowledgeStaleDays,
                knowledgeFolders: patch.folders ?? vaultConfig.knowledgeFolders
            )
            return vaultConfig
        }

        func retryVaultIndexing(profile: ServerProfile, vaultID: String, hostID: String?) async throws -> NativeVaultSettingsDetail {
            vaultDetail
        }

        func rescanVault(profile: ServerProfile, vaultID: String, hostID: String?) async throws {}

        func fetchVaultChats(profile: ServerProfile, vaultID: String, hostID: String?) async throws -> NativeVaultChatsSnapshot {
            chatsSnapshot
        }

        func createVaultPlannerChat(profile: ServerProfile, vaultID: String, hostID: String?) async throws -> NativeVaultPlannerChatItem {
            let item = NativeVaultPlannerChatItem(id: "chat_new", title: "New Vault Chat")
            chatsSnapshot = NativeVaultChatsSnapshot(
                vaultID: vaultID,
                codingChats: chatsSnapshot.codingChats,
                plannerChats: [item] + chatsSnapshot.plannerChats
            )
            return item
        }

        func saveNotebookPage(profile: ServerProfile, vaultID: String, hostID: String?, notebookPath: String, pageResult: NativePdfInkPageResult, existingStrokes: [NativePdfInkStroke], baseVersion: String?) async throws -> String? {
            "nb_ver_2"
        }
    }

    private final class MockAnnotationsService: NativeAnnotationsService, @unchecked Sendable {
        var listState: NativeNoteAnnotationSidecarState = .ok
        var sidecarVersion: String? = "sidecar_v1_123456"
        var lastCreatedDraft: NativeAnnotationDraft?
        var lastCreateBaseVersion: String?

        func listAnnotations(profile: ServerProfile, vaultID: String, path: String, hostID: String?) async throws -> NativeNoteAnnotationsList {
            NativeNoteAnnotationsList(
                path: path,
                annotations: [],
                version: sidecarVersion,
                state: listState,
                error: listState == .invalid ? "Corrupt JSON sidecar" : nil
            )
        }

        func createAnnotation(profile: ServerProfile, vaultID: String, path: String, baseVersion: String?, draft: NativeAnnotationDraft, hostID: String?) async -> NativeAnnotationActionOutcome {
            if listState == .invalid {
                return .readOnlyInvalidSidecar("Sidecar invalid.")
            }
            lastCreatedDraft = draft
            lastCreateBaseVersion = baseVersion
            let created = NativeNoteAnnotation(
                id: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
                kind: draft.kind,
                color: draft.color,
                title: draft.title.isEmpty ? nil : draft.title,
                body: draft.body,
                quote: NativeNoteAnnotationQuote(exact: draft.quoteExact, prefix: draft.quotePrefix, suffix: draft.quoteSuffix),
                startOffset: draft.startOffset,
                endOffset: draft.endOffset
            )
            return .saved(annotation: created, version: "sidecar_v2_123456")
        }

        func updateAnnotation(profile: ServerProfile, vaultID: String, annotationID: String, path: String, baseVersion: String, draft: NativeAnnotationDraft, hostID: String?) async -> NativeAnnotationActionOutcome {
            .failed("unused")
        }

        func deleteAnnotation(profile: ServerProfile, vaultID: String, annotationID: String, path: String, baseVersion: String, hostID: String?) async -> NativeAnnotationActionOutcome {
            .failed("unused")
        }
    }

    private final class MockEditorService: NativeNoteEditorService, @unchecked Sendable {
        var saveCount = 0
        var nextOutcome: NativeNoteSaveOutcome?

        func saveNote(profile: ServerProfile, vaultID: String, path: String, content: String, baseVersion: String, hostID: String?) async -> NativeNoteSaveOutcome {
            saveCount += 1
            if let nextOutcome { return nextOutcome }
            return .saved(NativeNoteSavedSnapshot(
                vaultID: vaultID,
                hostID: hostID,
                path: path,
                content: content,
                version: "ver_saved_\(saveCount)_1234",
                size: content.utf8.count,
                mtimeMs: 1234,
                unchanged: false
            ))
        }

        func fetchLatestNote(profile: ServerProfile, vaultID: String, vaultName: String?, path: String, hostID: String?) async throws -> NativeNoteDocument {
            NativeNoteDocument(vaultID: vaultID, path: path, content: "Server edited", version: "ver_server_99999")
        }
    }

    // MARK: - 1. Inline Annotation Matching & Internal Link Tests

    func testInlineAnnotationMatcherDisambiguatesByContextSkipsInkAndSupportsMatchAll() {
        let prose = "Alpha uses KV cache. Later Beta uses KV cache too. Also attention is key."
        let remark = NativeNoteAnnotation(
            id: "01ARZ3NDEKTSV4RRFFQ69G5FA1",
            kind: .remark,
            color: .blue,
            body: "Second KV cache mention",
            quote: NativeNoteAnnotationQuote(exact: "KV cache", prefix: "Beta uses ", suffix: " too")
        )
        let callout = NativeNoteAnnotation(
            id: "01ARZ3NDEKTSV4RRFFQ69G5FA2",
            kind: .callout,
            color: .purple,
            calloutStyle: .definition,
            displayMode: .popover,
            matchAll: true,
            body: "Key-value cache",
            quote: NativeNoteAnnotationQuote(exact: "KV cache")
        )
        let ink = NativeNoteAnnotation(
            id: "01ARZ3NDEKTSV4RRFFQ69G5FA3",
            kind: .ink,
            color: .yellow,
            quote: NativeNoteAnnotationQuote(exact: "attention")
        )

        let spans = NativeNoteInlineAnnotationMatcher.matchSpans(
            in: prose,
            annotations: [ink, remark, callout]
        )

        // Ink is skipped; both "KV cache" occurrences are highlighted without overlap, and the
        // context-disambiguated remark wins the second occurrence!
        XCTAssertEqual(spans.count, 2)
        XCTAssertEqual(spans[0].annotation.id, callout.id)
        XCTAssertEqual(spans[1].annotation.id, remark.id)
        XCTAssertLessThan(spans[0].utf16End, spans[1].utf16Location)

        // Internal annotation URL scheme round-trip
        let url = NativeNoteInlineAnnotationLink.url(forAnnotationID: remark.id)
        XCTAssertNotNil(url)
        XCTAssertEqual(NativeNoteInlineAnnotationLink.annotationID(from: url!), remark.id)
        XCTAssertNil(NativeNoteInlineAnnotationLink.annotationID(from: URL(string: "https://example.com")!))
    }

    // MARK: - 2. Fast AI Translate Catalog, Parser, Request & Store Tests

    func testTranslateCatalogHas14LanguagesAndParsesStreamIncrementally() {
        XCTAssertEqual(NativeTranslateCatalog.languages.count, 14)
        XCTAssertEqual(NativeTranslateCatalog.pickDefaultTargetLanguage(localeIdentifier: "zh_TW"), "zh-TW")
        XCTAssertEqual(NativeTranslateCatalog.pickDefaultTargetLanguage(localeIdentifier: "ja-JP"), "ja")
        XCTAssertEqual(NativeTranslateCatalog.pickDefaultTargetLanguage(localeIdentifier: "en_US"), "zh-CN")

        let pending1 = NativeNoteTranslateParser.parseStreamOutput("From: Eng")
        XCTAssertTrue(pending1.pendingHeader)
        XCTAssertEqual(pending1.translation, "")

        let pending2 = NativeNoteTranslateParser.parseStreamOutput("From: English\n--")
        XCTAssertTrue(pending2.pendingHeader)
        XCTAssertEqual(pending2.detectedLanguage, "English")

        let done = NativeNoteTranslateParser.parseStreamOutput("From: English\n---\n你好世界")
        XCTAssertFalse(done.pendingHeader)
        XCTAssertEqual(done.detectedLanguage, "English")
        XCTAssertEqual(done.translation, "你好世界")

        // Fallback if model omits From: header
        let raw = NativeNoteTranslateParser.parseStreamOutput("Direct translated sentence")
        XCTAssertFalse(raw.pendingHeader)
        XCTAssertNil(raw.detectedLanguage)
        XCTAssertEqual(raw.translation, "Direct translated sentence")
    }

    func testTranslateRequestBuilderSupportsStandaloneAndHub() {
        let standalone = NativeNotesTier2RequestBuilder.translateRequest(
            baseURLString: "https://pa.example.com",
            hostID: nil,
            vaultID: "v1",
            text: "Hello",
            targetLanguage: "ja",
            context: NativeNoteTranslateContext(articleTitle: "Doc", sectionHeading: "Intro"),
            cookieHeader: "pa_session=abc"
        )
        XCTAssertEqual(standalone?.url?.absoluteString, "https://pa.example.com/api/notes/vaults/v1/translate")
        XCTAssertEqual(standalone?.httpMethod, "POST")
        XCTAssertEqual(standalone?.value(forHTTPHeaderField: "Accept"), "text/event-stream")

        let hub = NativeNotesTier2RequestBuilder.translateRequest(
            baseURLString: "https://hub.example.com",
            hostID: "host-a",
            vaultID: "v1",
            text: "Hello",
            targetLanguage: "fr",
            context: nil,
            cookieHeader: "pa_session=abc"
        )
        XCTAssertEqual(hub?.url?.absoluteString, "https://hub.example.com/h/host-a/api/notes/vaults/v1/translate")
    }

    @MainActor
    func testTranslateStoreStreamsSavesAsRemarkRespectsInvalidSidecarAndWipesOnLock() async throws {
        let svc = MockTier2Service()
        svc.translateEvents = [
            .delta("From: English\n---\n"),
            .delta("注意力机制"),
            .done(model: "gemini-fast", slot: "fast"),
        ]
        let prefs = NativeNoteTranslatePreferences(defaults: UserDefaults(suiteName: "test.translate.\(UUID().uuidString)")!)
        let store = NativeNoteTranslateStore(service: svc, preferences: prefs)
        let profile = makeProfile()

        store.startTranslation(
            profile: profile,
            vaultID: "v1",
            hostID: "h1",
            notePath: "wiki/attn.md",
            text: "Attention mechanism",
            context: NativeNoteTranslateContext(articleTitle: "Attention"),
            targetLanguageOverride: "zh-CN"
        )
        try await Task.sleep(nanoseconds: 50_000_000)

        XCTAssertEqual(store.detectedLanguage, "English")
        XCTAssertEqual(store.translatedText, "注意力机制")
        XCTAssertEqual(store.modelName, "gemini-fast")
        XCTAssertEqual(store.modelSlot, "fast")
        XCTAssertEqual(svc.lastTranslateHostID, "h1")

        // Save as Remark through NativeAnnotationsStore carrying baseVersion
        let annSvc = MockAnnotationsService()
        let annStore = NativeAnnotationsStore(service: annSvc)
        await annStore.load(profile: profile, vaultID: "v1", path: "wiki/attn.md", hostID: "h1")
        let doc = NativeNoteDocument(vaultID: "v1", hostID: "h1", path: "wiki/attn.md", content: "Attention mechanism scales well.", version: "note_v1_123456")
        let saveOutcome = await store.saveAsRemark(profile: profile, document: doc, annotationsStore: annStore)
        if case .saved(let ann, _) = saveOutcome {
            XCTAssertEqual(ann.kind, .remark)
            XCTAssertEqual(ann.body, "注意力机制")
            XCTAssertEqual(annSvc.lastCreateBaseVersion, "sidecar_v1_123456")
        } else {
            XCTFail("Expected saved remark, got \(saveOutcome)")
        }

        // Invalid sidecar strictly blocks Save as Remark
        annSvc.listState = .invalid
        await annStore.load(profile: profile, vaultID: "v1", path: "wiki/attn.md", hostID: "h1")
        let invalidOutcome = await store.saveAsRemark(profile: profile, document: doc, annotationsStore: annStore)
        if case .readOnlyInvalidSidecar = invalidOutcome {
            // expected
        } else {
            XCTFail("Expected readOnlyInvalidSidecar, got \(invalidOutcome)")
        }

        // App Lock wipes all translate state immediately
        store.setLocked(true)
        XCTAssertEqual(store.sourceText, "")
        XCTAssertEqual(store.translatedText, "")
        XCTAssertNil(store.detectedLanguage)
        XCTAssertNil(store.context)
    }

    // MARK: - 3. Direct iPad PDF & PDF-Backed `.ink.md` Manifest Tests

    func testPdfManifestParserAndDirectRequestBuilder() {
        let md = """
        ---
        type: ink-notebook
        kind: pdf
        title: Transformer Paper
        pdf: papers/attention.pdf
        ---

        # Notes
        """
        let manifest = NativeInkNotebookManifestParser.parsePdfManifest(
            markdown: md,
            notebookPath: "notebooks/transformer.ink.md"
        )
        XCTAssertNotNil(manifest)
        XCTAssertEqual(manifest?.pdfRelPath, "papers/attention.pdf")
        XCTAssertEqual(manifest?.title, "Transformer Paper")

        // Traversal / .obsidian rejected
        let evilMd = """
        ---
        type: ink-notebook
        kind: pdf
        pdf: ../secret.pdf
        ---
        """
        XCTAssertNil(NativeInkNotebookManifestParser.parsePdfManifest(markdown: evilMd, notebookPath: "notebooks/a.ink.md"))

        // Non-PDF blank ink notebook returns nil (falls back to WebView)
        let blankMd = """
        ---
        type: ink-notebook
        kind: paper
        ---
        """
        XCTAssertNil(NativeInkNotebookManifestParser.parsePdfManifest(markdown: blankMd, notebookPath: "notebooks/blank.ink.md"))

        let req = NativeInkNotebookManifestParser.buildDirectPdfInkRequest(
            baseURLString: "https://hub.example.com",
            vaultID: "v1",
            hostID: "h1",
            pdfPath: "papers/attention.pdf",
            notebookPath: "notebooks/transformer.ink.md",
            title: "Transformer Paper"
        )
        XCTAssertNotNil(req)
        XCTAssertEqual(req?.notebookPath, "notebooks/transformer.ink.md")
        let comps = req.flatMap { URLComponents(string: $0.pdfUrl) }
        XCTAssertEqual(comps?.path, "/h/h1/api/doc-workspaces/v1/files/download")
        XCTAssertEqual(comps?.queryItems?.first(where: { $0.name == "path" })?.value, "papers/attention.pdf")
        XCTAssertEqual(comps?.queryItems?.first(where: { $0.name == "inline" })?.value, "1")
    }

    // MARK: - 4. Knowledge Studio Mastery, Health & 409 Conflict Tests

    @MainActor
    func testKnowledgeStudioLessonMasteryAndVaultHealth() async {
        let svc = MockTier2Service()
        svc.learningContextResult = NativeLearningNoteContext(
            path: "curriculum/l1.md",
            title: "Lesson 1",
            docType: "lesson",
            track: "llm",
            trackTitle: "LLM Systems",
            mastery: 1,
            prereqs: [StudyCardPrereq(target: "l0", resolvedPath: "curriculum/l0.md", title: "Lesson 0", mastery: 3, met: true)]
        )
        let store = NativeNotesTier2Store(service: svc)
        let profile = makeProfile()

        await store.loadLessonContext(profile: profile, vaultID: "v1", hostID: "h1", notePath: "curriculum/l1.md")
        XCTAssertEqual(store.lessonContext?.mastery, 1)
        XCTAssertEqual(store.lessonContext?.shouldShowLessonHeaderStrip, true)

        let outcome = await store.updateMastery(
            profile: profile,
            vaultID: "v1",
            hostID: "h1",
            notePath: "curriculum/l1.md",
            mastery: 3,
            baseVersion: "base_v1_12345678",
            asOfDate: "2027-01-01"
        )
        if case .updated(let res) = outcome {
            XCTAssertEqual(res.mastery, 3)
            XCTAssertEqual(store.lessonContext?.mastery, 3)
            XCTAssertEqual(svc.lastMasteryBaseVersion, "base_v1_12345678")
        } else {
            XCTFail("Expected updated mastery, got \(outcome)")
        }

        // 409 version_conflict surfaces conflict message without mutating mastery
        svc.masteryOutcome = .versionConflict(currentVersion: "v2", actorLabel: "Web", message: "Stale edit")
        let conflict = await store.updateMastery(
            profile: profile,
            vaultID: "v1",
            hostID: "h1",
            notePath: "curriculum/l1.md",
            mastery: 4,
            baseVersion: "base_v1_12345678"
        )
        if case .versionConflict = conflict {
            XCTAssertEqual(store.masteryConflictMessage, "Stale edit")
            XCTAssertEqual(store.lessonContext?.mastery, 3)
        } else {
            XCTFail("Expected versionConflict")
        }

        await store.loadVaultHealth(profile: profile, vaultID: "v1", hostID: "h1")
        XCTAssertEqual(store.vaultHealth?.stats.totalIssueCount, 4)
        XCTAssertEqual(store.vaultHealth?.unresolvedLinks.first?.sources, ["wiki/a.md"])
        XCTAssertEqual(store.vaultHealth?.uningestedRaw.first?.path, "raw/paper.md")
    }

    // MARK: - 5. Quick Editor Autosave, File Version History, Diff Adapter & Vault Settings Tests

    @MainActor
    func testDebouncedAutosaveDefaultOffRespectsConflictAndCancelsOnLock() async throws {
        let edSvc = MockEditorService()
        let store = NativeNoteEditorStore(service: edSvc)
        store.autosaveDebounceNanoseconds = 20_000_000 // 20ms for test
        let profile = makeProfile()
        let doc = NativeNoteDocument(vaultID: "v1", path: "notes/a.md", content: "Hello", version: "ver_init_123456")

        XCTAssertFalse(store.isAutosaveEnabled) // Strictly OFF by default!
        XCTAssertTrue(store.beginEditing(document: doc))
        store.draftText = "Hello world"
        store.scheduleAutosaveIfEnabled(profile: profile)
        try await Task.sleep(nanoseconds: 50_000_000)
        XCTAssertEqual(edSvc.saveCount, 0)

        // Opt-in ON -> debounces & saves carrying baseVersion
        store.isAutosaveEnabled = true
        store.scheduleAutosaveIfEnabled(profile: profile)
        try await Task.sleep(nanoseconds: 60_000_000)
        XCTAssertEqual(edSvc.saveCount, 1)
        XCTAssertFalse(store.isDirty)

        // 409 conflict pauses autosave cleanly without silently overwriting
        edSvc.nextOutcome = .versionConflict(NativeNoteEditorConflict(
            path: "notes/a.md",
            expectedBaseVersion: store.baseVersion,
            currentVersion: "ver_remote_99999",
            actorLabel: "Desktop",
            message: "Modified remotely",
            localDraft: "Hello conflict"
        ))
        store.draftText = "Hello conflict"
        store.scheduleAutosaveIfEnabled(profile: profile)
        try await Task.sleep(nanoseconds: 60_000_000)
        XCTAssertEqual(edSvc.saveCount, 2)
        XCTAssertNotNil(store.parkedConflict)

        // Subsequent edits while conflict parked must NOT fire autosave
        store.draftText = "Hello conflict 2"
        store.scheduleAutosaveIfEnabled(profile: profile)
        try await Task.sleep(nanoseconds: 50_000_000)
        XCTAssertEqual(edSvc.saveCount, 2)
    }

    @MainActor
    func testVersionHistoryCompareDiffAdapterAndRestoreConfirmation() async {
        let svc = MockTier2Service()
        let store = NativeNotesTier2Store(service: svc)
        let profile = makeProfile()

        await store.loadFileVersions(profile: profile, vaultID: "v1", hostID: nil, path: "notes/plan.md")
        XCTAssertEqual(store.fileVersions?.versions.count, 2)

        let cmp = await store.compareVersion(profile: profile, vaultID: "v1", hostID: nil, beforeVersionID: "ver1", afterVersionID: "ver2")
        XCTAssertNotNil(cmp)
        let unified = NativeFileVersionDiffAdapter.toUnifiedDiffText(cmp!)
        let parsed = GitDiffParser.parse(unified)
        XCTAssertEqual(parsed.files.count, 1)
        XCTAssertEqual(parsed.totalAdditions, 1)
        XCTAssertEqual(parsed.totalDeletions, 1)

        // Restore without explicitConfirmation is refused
        let denied = await store.restoreVersion(profile: profile, vaultID: "v1", hostID: nil, versionID: "ver1", explicitConfirmation: false)
        XCTAssertNil(denied)
        XCTAssertEqual(svc.restoreCount, 0)

        let restored = await store.restoreVersion(profile: profile, vaultID: "v1", hostID: nil, versionID: "ver1", explicitConfirmation: true)
        XCTAssertNotNil(restored)
        XCTAssertEqual(svc.restoreCount, 1)
    }

    @MainActor
    func testVaultSettingsNeverSilentlyAutoApprovesAndRespectsReadOnlyConfig() async {
        let svc = MockTier2Service()
        let store = NativeNotesTier2Store(service: svc)
        let profile = makeProfile()

        await store.loadVaultSettings(profile: profile, vaultID: "v1", hostID: nil)
        XCTAssertEqual(store.vaultDetail?.autoApproveEdits, false)

        // Enabling autoApproveEdits without explicit confirmation MUST fail!
        let rejected = await store.patchVaultSettings(
            profile: profile,
            vaultID: "v1",
            hostID: nil,
            patch: NativeVaultSettingsPatch(autoApproveEdits: true),
            explicitAutoApproveConfirmation: false
        )
        XCTAssertNil(rejected)
        XCTAssertNil(svc.lastPatchedAutoApprove)
        XCTAssertEqual(store.vaultDetail?.autoApproveEdits, false)

        // Explicit confirmation succeeds
        let accepted = await store.patchVaultSettings(
            profile: profile,
            vaultID: "v1",
            hostID: nil,
            patch: NativeVaultSettingsPatch(autoApproveEdits: true),
            explicitAutoApproveConfirmation: true
        )
        XCTAssertEqual(accepted?.autoApproveEdits, true)

        // Read-only vault config blocks knowledge patches
        svc.vaultConfig = NativeVaultConfigSnapshot(vaultID: "v1", exists: true, version: "v1", readOnly: true, malformed: true, error: "Malformed JSON")
        await store.loadVaultSettings(profile: profile, vaultID: "v1", hostID: nil)
        let blockedCfg = await store.patchKnowledgeConfig(
            profile: profile,
            vaultID: "v1",
            hostID: nil,
            patch: NativeVaultKnowledgeConfigPatch(enabled: false)
        )
        XCTAssertNil(blockedCfg)
    }

    // MARK: - 6. Vault Chat Context Formatting & Security Wipes Tests

    @MainActor
    func testVisibleNotePromptContextFormattingAndTier2SecurityWipes() async {
        let ctx = NativeNotePromptContext(
            notePath: "wiki/transformers.md",
            includeNotePath: true,
            selection: NativeNoteSelectionContext(
                notePath: "wiki/transformers.md",
                text: "Scaled dot-product attention",
                startLine: 10,
                endLine: 10
            ),
            includeSelection: true
        )
        let formatted = NativeNotePromptContextFormatter.appendNoteContext(
            to: "Explain this formula",
            context: ctx
        )
        XCTAssertTrue(formatted.contains("[Current note: wiki/transformers.md]"))
        XCTAssertTrue(formatted.contains("[Selected text: wiki/transformers.md (line 10)]"))
        XCTAssertTrue(formatted.contains(NativeNotePromptContextFormatter.dataPreamble))
        XCTAssertTrue(formatted.contains("Scaled dot-product attention"))

        // Control slash commands must NOT receive passive note context
        XCTAssertEqual(
            NativeNotePromptContextFormatter.appendNoteContext(to: "/clear", context: ctx),
            "/clear"
        )
        // Custom prompt commands DO receive visible context
        XCTAssertTrue(
            NativeNotePromptContextFormatter.appendNoteContext(to: "/review explain this", context: ctx)
                .contains("[Current note: wiki/transformers.md]")
        )

        // App Lock policy denies all Tier 2 surfaces
        XCTAssertFalse(AppLockPolicy.allowsNativeNotesTranslate(isLocked: true))
        XCTAssertFalse(AppLockPolicy.allowsNativeNotesVersionHistory(isLocked: true))
        XCTAssertFalse(AppLockPolicy.allowsNativeNotesVaultSettings(isLocked: true))
        XCTAssertFalse(AppLockPolicy.allowsNativeNotesVaultChat(isLocked: true))

        // Full security wipe clears all Tier 2 store caches (health, versions, diffs, settings, chats)
        let svc = MockTier2Service()
        let store = NativeNotesTier2Store(service: svc)
        let profile = makeProfile()
        await store.loadVaultHealth(profile: profile, vaultID: "v1", hostID: nil)
        await store.loadFileVersions(profile: profile, vaultID: "v1", hostID: nil, path: "notes/plan.md")
        _ = await store.compareVersion(profile: profile, vaultID: "v1", hostID: nil, beforeVersionID: "ver1", afterVersionID: "ver2")
        await store.loadVaultSettings(profile: profile, vaultID: "v1", hostID: nil)
        await store.loadVaultChats(profile: profile, vaultID: "v1", hostID: nil)
        XCTAssertNotNil(store.vaultHealth)
        XCTAssertNotNil(store.activeVersionCompare)
        XCTAssertNotNil(store.vaultDetail)
        XCTAssertNotNil(store.vaultChats)

        store.setLocked(true)
        XCTAssertNil(store.vaultHealth)
        XCTAssertNil(store.fileVersions)
        XCTAssertNil(store.activeVersionCompare)
        XCTAssertNil(store.vaultDetail)
        XCTAssertNil(store.vaultConfig)
        XCTAssertNil(store.vaultChats)
        XCTAssertNil(store.lessonContext)
    }
}
