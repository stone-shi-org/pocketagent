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

        var fetchedPagesByNumber: [Int: NativeDirectPdfNotebookPageState] = [:]
        var fetchedPagesByNotebookAndPage: [String: NativeDirectPdfNotebookPageState] = [:]
        var savedPageRequests: [(notebookPath: String, page: Int, baseVersion: String?, existingCount: Int, preservedExtrasKeys: Set<String>)] = []
        var savePageErrorsByAttempt: [Int: [Error]] = [:]
        var savePageAttemptCount: [Int: Int] = [:]
        var savePageHook: (@MainActor (String, Int, NativePdfInkPageResult) async throws -> Void)?
        var noteContentsByPath: [String: String] = [:]
        var createdCompanions: [(name: String, dir: String?, pdfPath: String)] = []
        var createCompanionCollisions: Set<String> = []
        var createCompanionError: Error?
        var savedHighlightActions: [(notePath: String, action: NativePdfInkActionPayload)] = []
        var highlightError: Error?
        var highlightErrorHook: (@MainActor (NativePdfInkActionPayload) throws -> Void)?

        func fetchNotebookPage(profile: ServerProfile, vaultID: String, hostID: String?, notebookPath: String, page: Int) async throws -> NativeDirectPdfNotebookPageState {
            if let specific = fetchedPagesByNotebookAndPage["\(notebookPath)#\(page)"] {
                return specific
            }
            return fetchedPagesByNumber[page] ?? NativeDirectPdfNotebookPageState(page: page, exists: false, state: "ok", version: nil)
        }

        func readNoteContent(profile: ServerProfile, vaultID: String, hostID: String?, path: String) async throws -> (path: String, content: String) {
            if let content = noteContentsByPath[path] {
                return (path: path, content: content)
            }
            throw NativeNotesError.serverError(statusCode: 404, message: "Not found")
        }

        func createPdfCompanionNotebook(profile: ServerProfile, vaultID: String, hostID: String?, name: String, dir: String?, existingPdfPath: String) async throws -> String {
            if let createCompanionError { throw createCompanionError }
            let planned = NativeDirectPdfCompanionResolver.plannedNotebookPath(dir: dir ?? "", title: name)
            if createCompanionCollisions.contains(planned) {
                throw NativeNotesError.versionConflict(currentVersion: nil, actorLabel: nil, message: "Already exists")
            }
            createdCompanions.append((name: name, dir: dir, pdfPath: existingPdfPath))
            noteContentsByPath[planned] = """
            ---
            type: ink-notebook
            kind: pdf
            pdf: \(existingPdfPath)
            ---
            """
            return planned
        }

        func saveNotebookPage(
            profile: ServerProfile,
            vaultID: String,
            hostID: String?,
            notebookPath: String,
            pageResult: NativePdfInkPageResult,
            existingStrokes: [NativePdfInkStroke],
            existingTombstones: [[String: String]],
            preservedExtrasJSON: [String: Data],
            baseVersion: String?
        ) async throws -> String? {
            let idx = savePageAttemptCount[pageResult.page] ?? 0
            savePageAttemptCount[pageResult.page] = idx + 1
            savedPageRequests.append((
                notebookPath: notebookPath,
                page: pageResult.page,
                baseVersion: baseVersion,
                existingCount: existingStrokes.count,
                preservedExtrasKeys: Set(preservedExtrasJSON.keys)
            ))
            if let savePageHook {
                try await savePageHook(notebookPath, pageResult.page, pageResult)
            }
            if let errs = savePageErrorsByAttempt[pageResult.page], idx < errs.count {
                let err = errs[idx]
                // Simulate server advancing version after first 409 conflict
                if case NativeNotesError.versionConflict(let newVer, _, _) = err, let newVer {
                    let prev = fetchedPagesByNumber[pageResult.page] ?? NativeDirectPdfNotebookPageState(page: pageResult.page, exists: true, state: "ok")
                    fetchedPagesByNumber[pageResult.page] = NativeDirectPdfNotebookPageState(
                        page: prev.page,
                        exists: true,
                        state: prev.state,
                        error: prev.error,
                        version: newVer,
                        widthPt: prev.widthPt,
                        heightPt: prev.heightPt,
                        strokes: prev.strokes,
                        tombstones: prev.tombstones,
                        preservedExtrasJSON: prev.preservedExtrasJSON
                    )
                }
                throw err
            }
            return "nb_ver_\(idx + 1)"
        }

        func savePdfHighlightAnnotation(
            profile: ServerProfile,
            vaultID: String,
            hostID: String?,
            notePath: String,
            action: NativePdfInkActionPayload
        ) async throws -> String? {
            if let highlightErrorHook { try await highlightErrorHook(action) }
            if let highlightError { throw highlightError }
            savedHighlightActions.append((notePath: notePath, action: action))
            return "01ARZ3NDEKTSV4RRFFQ69G5PDF"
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
        XCTAssertTrue(store.pendingUnsavedPdfSessions.isEmpty)
    }

    // MARK: - 7. Round-1 Rework Regression Tests (Findings 1, 2, 3)

    private final class CancellationHonoringEditorService: NativeNoteEditorService, @unchecked Sendable {
        var saveCount = 0
        var cancelledCount = 0
        var saveDelayNs: UInt64 = 15_000_000

        func saveNote(profile: ServerProfile, vaultID: String, path: String, content: String, baseVersion: String, hostID: String?) async -> NativeNoteSaveOutcome {
            if Task.isCancelled {
                cancelledCount += 1
                return .failed("Task cancelled before network call")
            }
            do {
                try await Task.sleep(nanoseconds: saveDelayNs)
                try Task.checkCancellation()
            } catch {
                cancelledCount += 1
                return .failed("Task cancelled during save")
            }
            saveCount += 1
            return .saved(NativeNoteSavedSnapshot(
                vaultID: vaultID,
                hostID: hostID,
                path: path,
                content: content,
                version: "ver_honored_\(saveCount)_1234",
                size: content.utf8.count,
                mtimeMs: 5678,
                unchanged: false
            ))
        }

        func fetchLatestNote(profile: ServerProfile, vaultID: String, vaultName: String?, path: String, hostID: String?) async throws -> NativeNoteDocument {
            NativeNoteDocument(vaultID: vaultID, path: path, content: "Server", version: "ver_srv_12345678")
        }
    }

    @MainActor
    func testAutosaveDoesNotCancelItselfAndSubsequentManualSavesWork() async throws {
        let edSvc = CancellationHonoringEditorService()
        let store = NativeNoteEditorStore(service: edSvc)
        store.autosaveDebounceNanoseconds = 15_000_000
        let profile = makeProfile()
        let doc = NativeNoteDocument(vaultID: "v1", path: "notes/live.md", content: "Start", version: "ver_init_12345678")

        XCTAssertTrue(store.beginEditing(document: doc))
        store.isAutosaveEnabled = true
        store.draftText = "Start + autosaved edit"

        var callbackSnapshot: NativeNoteSavedSnapshot?
        store.scheduleAutosaveIfEnabled(profile: profile) { snap in
            callbackSnapshot = snap
        }
        try await Task.sleep(nanoseconds: 120_000_000)

        XCTAssertEqual(edSvc.cancelledCount, 0, "Autosave must NEVER cancel its own save task")
        XCTAssertEqual(edSvc.saveCount, 1)
        XCTAssertFalse(store.isSaving)
        XCTAssertFalse(store.isDirty)
        XCTAssertEqual(callbackSnapshot?.version, "ver_honored_1_1234")

        // Subsequent manual save must also succeed cleanly
        store.draftText = "Start + autosaved edit + manual edit"
        let manual = await store.save(profile: profile)
        if case .saved(let snap) = manual {
            XCTAssertEqual(snap.version, "ver_honored_2_1234")
        } else {
            XCTFail("Expected manual save to succeed after autosave, got \(manual)")
        }
        XCTAssertFalse(store.isSaving)

        // External cancellation of an in-flight save must reset isSaving so later manual saves work
        edSvc.saveDelayNs = 80_000_000
        store.draftText = "Will cancel externally"
        let externalTask = Task { @MainActor in
            _ = await store.save(profile: profile)
        }
        try await Task.sleep(nanoseconds: 15_000_000)
        externalTask.cancel()
        await externalTask.value
        XCTAssertFalse(store.isSaving, "isSaving must reset via defer even when externally cancelled")

        edSvc.saveDelayNs = 5_000_000
        let recovery = await store.save(profile: profile)
        if case .saved = recovery {
            // ok
        } else {
            XCTFail("Expected subsequent manual save after external cancellation to succeed, got \(recovery)")
        }
    }

    @MainActor
    func testDirectPdfCompanionBaseVersion409RetryPreservedExtrasAndHighlightAnnotate() async {
        let svc = MockTier2Service()
        let store = NativeNotesTier2Store(service: svc)
        let profile = makeProfile()

        // Existing non-PDF paper notebook collides at "papers/paper.ink.md" -> must skip & create "(2)"!
        svc.noteContentsByPath["papers/paper.ink.md"] = """
        ---
        type: ink-notebook
        kind: paper
        ---
        """
        svc.createCompanionCollisions = ["papers/paper.ink.md"]

        let entries = [
            NativeVaultTreeEntry(path: "papers/paper.pdf", name: "paper.pdf", isDir: false),
            NativeVaultTreeEntry(path: "papers/paper.ink.md", name: "paper.ink.md", isDir: false),
        ]

        // Page 1 exists remotely with version "p1_v1" + stickers extra; first PUT returns 409 advancing to "p1_v2"
        let stickersJSON = Data("[{\"id\":\"stk1\",\"x\":10}]".utf8)
        svc.fetchedPagesByNumber[1] = NativeDirectPdfNotebookPageState(
            page: 1,
            exists: true,
            state: "ok",
            version: "p1_v1",
            widthPt: 612,
            heightPt: 792,
            strokes: [],
            tombstones: [],
            preservedExtrasJSON: ["stickers": stickersJSON]
        )
        svc.savePageErrorsByAttempt[1] = [
            NativeNotesError.versionConflict(currentVersion: "p1_v2", actorLabel: "Web", message: "Stale page 1"),
        ]
        // Page 2 is invalid on server -> must fail cleanly without overwriting and be retained in pendingUnsavedPdfSession
        svc.fetchedPagesByNumber[2] = NativeDirectPdfNotebookPageState(
            page: 2,
            exists: true,
            state: "invalid",
            error: "Corrupt page 2 JSON"
        )

        let stroke = NativePdfInkStroke(
            id: "pk_s1",
            inkType: "pen",
            mappedTool: "pen",
            color: "#0b0b0d",
            opacity: 1.0,
            widthPt: 2.5,
            createdAt: "2027-01-01T00:00:00Z",
            updatedAt: "2027-01-01T00:00:00Z",
            points: [NativePdfInkPoint(x: 0.2, y: 0.3, xPt: 122.4, yPt: 237.6)]
        )
        let page1 = NativePdfInkPageResult(page: 1, widthPt: 612, heightPt: 792, strokes: [stroke])
        let page2 = NativePdfInkPageResult(page: 2, widthPt: 612, heightPt: 792, strokes: [stroke])
        let highlight = NativePdfInkActionPayload(
            kind: .highlightAnnotate,
            page: 1,
            regionNorm: NativeInkRect(x: 0.1, y: 0.2, width: 0.5, height: 0.1),
            selectedText: "Scaled Dot-Product Attention",
            remark: "Key equation",
            color: "blue",
            createdAt: "2027-01-01T00:00:00Z"
        )

        let report = await store.saveDirectPdfSessionResult(
            profile: profile,
            vaultID: "v1",
            hostID: nil,
            pdfPath: "papers/paper.pdf",
            notebookPath: nil,
            entries: entries,
            pages: [page1, page2],
            highlightAction: highlight
        )

        XCTAssertTrue(report.createdCompanion)
        XCTAssertEqual(report.notebookPath, "papers/paper (2).ink.md")
        XCTAssertEqual(report.savedPages, [1])
        XCTAssertEqual(report.failedPages.map(\.page), [2])
        XCTAssertTrue(report.savedHighlightAnnotation)
        XCTAssertEqual(svc.savedHighlightActions.count, 1)
        XCTAssertEqual(svc.savedHighlightActions[0].notePath, "papers/paper (2).ink.md")

        // Verify baseVersion carried on attempt 1 ("p1_v1") and retried with fresh ("p1_v2"), preserving stickers!
        XCTAssertEqual(svc.savedPageRequests.count, 2)
        XCTAssertEqual(svc.savedPageRequests[0].baseVersion, "p1_v1")
        XCTAssertEqual(svc.savedPageRequests[1].baseVersion, "p1_v2")
        XCTAssertTrue(svc.savedPageRequests[1].preservedExtrasKeys.contains("stickers"))

        // Unsaved page 2 must be retained in memory keyed by (server, host, vault, pdfPath, notebookPath)
        let pdfKey = NativePendingPdfSessionKey(
            serverID: profile.id,
            hostID: nil,
            vaultID: "v1",
            pdfPath: "papers/paper.pdf",
            notebookPath: "papers/paper (2).ink.md"
        )
        let retained = store.pendingUnsavedPdfSession(for: pdfKey)
        XCTAssertEqual(retained?.unsavedPages.map(\.page), [2])
        XCTAssertEqual(retained?.notebookPath, "papers/paper (2).ink.md")

        // Retry after page 2 recovers clears the pending session for this PDF
        svc.fetchedPagesByNumber[2] = NativeDirectPdfNotebookPageState(page: 2, exists: false, state: "ok", version: nil)
        let retryReport = await store.retryPendingUnsavedPdfSession(key: pdfKey, profile: profile, entries: entries)
        XCTAssertEqual(retryReport?.savedPages, [2])
        XCTAssertFalse(retryReport?.hasFailures ?? true)
        XCTAssertNil(store.pendingUnsavedPdfSession(for: pdfKey))

        // Highlight codec produces schema-valid JSON for region-only highlight too
        let regionOnly = NativePdfInkActionPayload(
            kind: .highlightAnnotate,
            page: 4,
            regionNorm: NativeInkRect(x: 0.12, y: 0.34, width: 0.56, height: 0.22),
            selectedText: nil,
            remark: nil,
            color: "invalid_color",
            createdAt: "2027-01-01T00:00:00Z"
        )
        let encoded = NativeDirectPdfHighlightCodec.buildCreateAnnotationBody(
            notePath: "papers/paper (2).ink.md",
            baseVersion: "v1_12345678",
            action: regionOnly
        )
        XCTAssertNotNil(encoded)
        let json = try? JSONSerialization.jsonObject(with: encoded!) as? [String: Any]
        XCTAssertEqual(json?["kind"] as? String, "highlight")
        XCTAssertEqual(json?["color"] as? String, "yellow")
        XCTAssertEqual(json?["targetRef"] as? String, "pdf-page:4")
        XCTAssertEqual((json?["quote"] as? [String: Any])?["exact"] as? String, "Page 4 region (12%, 34% · 56%×22%)")
    }

    func testVaultChatStandingDisclosuresSurfaceAutoApproveDesktopControlAndProviderNotice() {
        let codingTarget = FastPathTargetSelection.codingSession(
            sessionID: "sess1",
            hostID: nil,
            title: "Vault Coder",
            agentDisplayName: "Claude",
            cwd: "/vault",
            isLive: true,
            skipPermissionsEnabled: true
        )
        let codingMeta = NativeChatSessionMetadata(
            id: "sess1",
            title: "Vault Coder",
            agent: "claude",
            agentDisplayName: "Claude",
            cwd: "/vault",
            status: "running",
            skipPermissionsEnabled: true,
            providerDisclosure: "Routed via OpenRouter custom provider.",
            desktopMcpAttached: true
        )
        let items = NativeVaultChatDisclosureHelper.buildAttentionItems(
            isLocked: false,
            target: codingTarget,
            sessionMetadata: codingMeta,
            effectiveModeID: nil,
            currentModeLabel: nil,
            plannerMetadata: nil,
            attachedDocWorkspace: nil
        )
        let kinds = Set(items.map(\.kind))
        XCTAssertTrue(kinds.contains(.autoApprove))
        XCTAssertTrue(kinds.contains(.desktopControl))
        XCTAssertTrue(kinds.contains(.providerNotice))

        // Planner chat with auto-approve edits on attached doc workspace surfaces .editsAutoApproved
        let plannerTarget = FastPathTargetSelection.plannerChat(
            chatID: "chat1",
            hostID: nil,
            title: "Study Coach",
            workspaceName: nil,
            skipToolApprovalsEnabled: false
        )
        let plannerMeta = NativeChatPlannerMetadata(
            id: "chat1",
            title: "Study Coach",
            skipToolApprovalsEnabled: false
        )
        let attachedWs = NativeChatAttachedDocWorkspace(
            id: "v1",
            name: "Study Vault",
            autoApproveEdits: true,
            versionStoreAvailable: true
        )
        let plannerItems = NativeVaultChatDisclosureHelper.buildAttentionItems(
            isLocked: false,
            target: plannerTarget,
            sessionMetadata: nil,
            effectiveModeID: nil,
            currentModeLabel: nil,
            plannerMetadata: plannerMeta,
            attachedDocWorkspace: attachedWs
        )
        XCTAssertTrue(plannerItems.contains(where: { $0.kind == .editsAutoApproved }))

        // App Lock suppresses all standing disclosure items
        XCTAssertTrue(
            NativeVaultChatDisclosureHelper.buildAttentionItems(
                isLocked: true,
                target: codingTarget,
                sessionMetadata: codingMeta,
                effectiveModeID: nil,
                currentModeLabel: nil,
                plannerMetadata: nil,
                attachedDocWorkspace: nil
            ).isEmpty
        )
    }

    // MARK: - 8. Round-2 Rework Regression Tests (Per-PDF Merging & Window-Lived Pending Store)

    private struct StubCookieProvider: SessionCookieProvider {
        func cookieHeader(for url: URL) async -> String? { nil }
    }

    private func makeTestStroke(id: String) -> NativePdfInkStroke {
        NativePdfInkStroke(
            id: id,
            inkType: "pen",
            mappedTool: "pen",
            color: "#0b0b0d",
            opacity: 1.0,
            widthPt: 2.5,
            createdAt: "2027-01-01T00:00:00Z",
            updatedAt: "2027-01-01T00:00:00Z",
            points: [NativePdfInkPoint(x: 0.2, y: 0.3, xPt: 122.4, yPt: 237.6)]
        )
    }

    @MainActor
    private func makeTestTabStore(isLocked: Bool = false) -> MacSessionTabStore {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("pa459-pdf-pending-\(UUID().uuidString)", isDirectory: true)
        return MacSessionTabStore(
            cookieProvider: StubCookieProvider(),
            offlineNotesCache: OfflineNotesCache(rootDirectoryURL: dir),
            isLocked: isLocked,
            networkOnlineProvider: { true }
        )
    }

    @MainActor
    func testPendingPdfInkSessionsKeyedPerPdfSavingBDoesNotDiscardA() async {
        let svc = MockTier2Service()
        let pendingStore = NativePendingPdfInkSessionStore()
        let store = NativeNotesTier2Store(service: svc, pendingPdfStore: pendingStore)
        let profile = makeProfile()

        var failingNotebooks: Set<String> = ["papers/alpha.ink.md", "papers/gamma.ink.md"]
        svc.savePageHook = { notebookPath, _, _ in
            if failingNotebooks.contains(notebookPath) {
                throw NativeNotesError.serverError(statusCode: 503, message: "Backend unavailable for \(notebookPath)")
            }
        }

        let strokeA = makeTestStroke(id: "stroke_A")
        let strokeB = makeTestStroke(id: "stroke_B")
        let strokeC = makeTestStroke(id: "stroke_C")

        let keyA = NativePendingPdfSessionKey(serverID: profile.id, hostID: nil, vaultID: "v1", pdfPath: "papers/alpha.pdf", notebookPath: "papers/alpha.ink.md")
        let keyB = NativePendingPdfSessionKey(serverID: profile.id, hostID: nil, vaultID: "v1", pdfPath: "papers/beta.pdf", notebookPath: "papers/beta.ink.md")
        let keyC = NativePendingPdfSessionKey(serverID: profile.id, hostID: nil, vaultID: "v1", pdfPath: "papers/gamma.pdf", notebookPath: "papers/gamma.ink.md")
        let keyAHost2 = NativePendingPdfSessionKey(serverID: profile.id, hostID: "host-2", vaultID: "v1", pdfPath: "papers/alpha.pdf", notebookPath: "papers/alpha.ink.md")

        // 1. PDF A fails -> retained under keyA
        let reportA = await store.saveDirectPdfSessionResult(
            profile: profile,
            vaultID: "v1",
            hostID: nil,
            pdfPath: "papers/alpha.pdf",
            notebookPath: "papers/alpha.ink.md",
            entries: [],
            pages: [NativePdfInkPageResult(page: 1, widthPt: 612, heightPt: 792, strokes: [strokeA])]
        )
        XCTAssertTrue(reportA.hasFailures)
        XCTAssertEqual(pendingStore.session(for: keyA)?.unsavedPages.first?.strokes.map(\.id), ["stroke_A"])

        // 2. PDF B succeeds -> MUST NOT clear PDF A!
        let reportB = await store.saveDirectPdfSessionResult(
            profile: profile,
            vaultID: "v1",
            hostID: nil,
            pdfPath: "papers/beta.pdf",
            notebookPath: "papers/beta.ink.md",
            entries: [],
            pages: [NativePdfInkPageResult(page: 1, widthPt: 612, heightPt: 792, strokes: [strokeB])]
        )
        XCTAssertFalse(reportB.hasFailures)
        XCTAssertEqual(reportB.savedPages, [1])
        XCTAssertNil(pendingStore.session(for: keyB))
        XCTAssertEqual(
            pendingStore.session(for: keyA)?.unsavedPages.first?.strokes.map(\.id),
            ["stroke_A"],
            "Saving PDF B must never discard retained unsaved ink for PDF A"
        )

        // 3. PDF C also fails AND same path on host-2 fails -> all three retained independently
        _ = await store.saveDirectPdfSessionResult(
            profile: profile,
            vaultID: "v1",
            hostID: nil,
            pdfPath: "papers/gamma.pdf",
            notebookPath: "papers/gamma.ink.md",
            entries: [],
            pages: [NativePdfInkPageResult(page: 1, widthPt: 612, heightPt: 792, strokes: [strokeC])]
        )
        _ = await store.saveDirectPdfSessionResult(
            profile: profile,
            vaultID: "v1",
            hostID: "host-2",
            pdfPath: "papers/alpha.pdf",
            notebookPath: "papers/alpha.ink.md",
            entries: [],
            pages: [NativePdfInkPageResult(page: 2, widthPt: 612, heightPt: 792, strokes: [strokeA])]
        )
        XCTAssertEqual(pendingStore.allSessions.count, 3)
        XCTAssertEqual(pendingStore.sessions(serverID: profile.id, hostID: nil, vaultID: "v1").count, 2)
        XCTAssertEqual(pendingStore.sessions(serverID: profile.id, hostID: "host-2", vaultID: "v1").count, 1)

        // 4. Retrying A clears ONLY A (leaving C and host-2's alpha intact)
        failingNotebooks.remove("papers/alpha.ink.md")
        let retryA = await store.retryPendingUnsavedPdfSession(key: keyA, profile: profile, entries: [])
        XCTAssertEqual(retryA?.savedPages, [1])
        XCTAssertFalse(retryA?.hasFailures ?? true)
        XCTAssertNil(pendingStore.session(for: keyA))
        XCTAssertNotNil(pendingStore.session(for: keyC))
        XCTAssertNotNil(pendingStore.session(for: keyAHost2))
    }

    @MainActor
    func testPendingPdfPage1PreservedWhenReopenSavesOnlyPage2AndIncludedInNextSave() async {
        let svc = MockTier2Service()
        let pendingStore = NativePendingPdfInkSessionStore()
        let store = NativeNotesTier2Store(service: svc, pendingPdfStore: pendingStore)
        let profile = makeProfile()

        var failingPages: Set<Int> = [1]
        var persistedStrokesByPage: [Int: [String]] = [:]
        svc.savePageHook = { _, page, pageResult in
            if failingPages.contains(page) {
                throw NativeNotesError.serverError(statusCode: 503, message: "Page \(page) transient error")
            }
            persistedStrokesByPage[page] = pageResult.strokes.map(\.id)
        }

        let key = NativePendingPdfSessionKey(serverID: profile.id, hostID: nil, vaultID: "v1", pdfPath: "papers/paper.pdf", notebookPath: "papers/paper.ink.md")
        let s1 = makeTestStroke(id: "p1_stroke")
        let s2 = makeTestStroke(id: "p2_stroke")
        let s3 = makeTestStroke(id: "p3_stroke")

        // 1. Page 1 fails -> retained in pendingStore
        let r1 = await store.saveDirectPdfSessionResult(
            profile: profile,
            vaultID: "v1",
            hostID: nil,
            pdfPath: "papers/paper.pdf",
            notebookPath: "papers/paper.ink.md",
            entries: [],
            pages: [NativePdfInkPageResult(page: 1, widthPt: 612, heightPt: 792, strokes: [s1])]
        )
        XCTAssertTrue(r1.hasFailures)
        XCTAssertEqual(pendingStore.session(for: key)?.unsavedPages.map(\.page), [1])

        // 2. User taps Reopen PDF, draws ONLY on page 2, taps Done -> NativePdfInkView exports ONLY [page 2].
        //    Save must attempt BOTH pending page 1 AND new page 2.
        //    Page 2 succeeds while page 1 still fails -> page 2 removed, page 1 stays pending!
        svc.savedPageRequests.removeAll()
        let r2 = await store.saveDirectPdfSessionResult(
            profile: profile,
            vaultID: "v1",
            hostID: nil,
            pdfPath: "papers/paper.pdf",
            notebookPath: "papers/paper.ink.md",
            entries: [],
            pages: [NativePdfInkPageResult(page: 2, widthPt: 612, heightPt: 792, strokes: [s2])]
        )
        XCTAssertEqual(Set(svc.savedPageRequests.map(\.page)), Set([1, 2]), "Still-pending page 1 must be included in the next save")
        XCTAssertEqual(r2.savedPages, [2])
        XCTAssertEqual(r2.failedPages.map(\.page), [1])
        XCTAssertEqual(persistedStrokesByPage[2], ["p2_stroke"])
        XCTAssertEqual(pendingStore.session(for: key)?.unsavedPages.map(\.page), [1])
        XCTAssertEqual(pendingStore.session(for: key)?.unsavedPages.first?.strokes.map(\.id), ["p1_stroke"])

        // 3. Server recovers page 1. User reopens and edits ONLY page 3 -> next save includes BOTH page 1 and page 3!
        failingPages.removeAll()
        svc.savedPageRequests.removeAll()
        let r3 = await store.saveDirectPdfSessionResult(
            profile: profile,
            vaultID: "v1",
            hostID: nil,
            pdfPath: "papers/paper.pdf",
            notebookPath: "papers/paper.ink.md",
            entries: [],
            pages: [NativePdfInkPageResult(page: 3, widthPt: 612, heightPt: 792, strokes: [s3])]
        )
        XCTAssertEqual(r3.savedPages, [1, 3])
        XCTAssertFalse(r3.hasFailures)
        XCTAssertEqual(persistedStrokesByPage[1], ["p1_stroke"])
        XCTAssertEqual(persistedStrokesByPage[3], ["p3_stroke"])
        XCTAssertNil(pendingStore.session(for: key))

        // 4a. Same-page merge when both attempts were seedComplete preserves earlier deletedStrokeIds
        let existingSeeded = NativePdfInkPageResult(
            page: 1,
            widthPt: 612,
            heightPt: 792,
            seedComplete: true,
            strokes: [s1],
            deletedStrokeIds: ["old_remote_1"]
        )
        let incomingSeeded = NativePdfInkPageResult(
            page: 1,
            widthPt: 612,
            heightPt: 792,
            seedComplete: true,
            strokes: [s1, s2],
            deletedStrokeIds: ["old_remote_2"]
        )
        let mergedSeeded = NativePendingPdfUnsavedSession.mergePageResult(existing: existingSeeded, incoming: incomingSeeded)
        XCTAssertEqual(mergedSeeded.strokes.map(\.id), ["p1_stroke", "p2_stroke"])
        XCTAssertEqual(mergedSeeded.deletedStrokeIds, ["old_remote_1", "old_remote_2"])
        XCTAssertTrue(mergedSeeded.seedComplete)

        // 4b. Same-page merge stays additive-safe (seedComplete = false, deletedStrokeIds = [])
        //     when the earlier attempt had seedComplete == false (never deletes unseen remote strokes).
        let existingIncomplete = NativePdfInkPageResult(
            page: 1,
            widthPt: 612,
            heightPt: 792,
            seedComplete: false,
            strokes: [s1]
        )
        let mergedAdditive = NativePendingPdfUnsavedSession.mergePageResult(existing: existingIncomplete, incoming: incomingSeeded)
        XCTAssertEqual(mergedAdditive.strokes.map(\.id), ["p1_stroke", "p2_stroke"])
        XCTAssertFalse(mergedAdditive.seedComplete, "Must remain additive-safe when prior attempt was not seedComplete")
        XCTAssertTrue(mergedAdditive.deletedStrokeIds.isEmpty, "Additive-only merge must never emit deletedStrokeIds")

        // 5. Multiple Highlight -> Annotate actions: failing h1 stays retained even when h2 succeeds
        let h1 = NativePdfInkActionPayload(
            kind: .highlightAnnotate,
            page: 1,
            selectedText: "First highlight",
            createdAt: "2027-01-01T00:00:01Z"
        )
        let h2 = NativePdfInkActionPayload(
            kind: .highlightAnnotate,
            page: 2,
            selectedText: "Second highlight",
            createdAt: "2027-01-01T00:00:02Z"
        )
        svc.highlightErrorHook = { action in
            if action.selectedText == "First highlight" {
                throw NativeNotesError.serverError(statusCode: 503, message: "Highlight 1 busy")
            }
        }
        _ = await store.saveDirectPdfSessionResult(
            profile: profile,
            vaultID: "v1",
            hostID: nil,
            pdfPath: "papers/paper.pdf",
            notebookPath: "papers/paper.ink.md",
            entries: [],
            pages: [],
            highlightAction: h1
        )
        XCTAssertEqual(pendingStore.session(for: key)?.unsavedHighlightActions, [h1])

        let h2Report = await store.saveDirectPdfSessionResult(
            profile: profile,
            vaultID: "v1",
            hostID: nil,
            pdfPath: "papers/paper.pdf",
            notebookPath: "papers/paper.ink.md",
            entries: [],
            pages: [],
            highlightAction: h2
        )
        XCTAssertTrue(h2Report.savedHighlightAnnotation)
        XCTAssertTrue(h2Report.hasFailures)
        XCTAssertEqual(pendingStore.session(for: key)?.unsavedHighlightActions, [h1])
    }

    @MainActor
    func testPendingPdfInkSurvivesViewAndStoreTeardownIncludingInFlightFailure() async throws {
        let tabStore = makeTestTabStore()
        let svc = MockTier2Service()
        let profile = makeProfile()
        let key = NativePendingPdfSessionKey(serverID: profile.id, hostID: nil, vaultID: "v1", pdfPath: "papers/long.pdf", notebookPath: "papers/long.ink.md")
        let stroke = makeTestStroke(id: "in_flight_stroke")

        var resumeFailure: CheckedContinuation<Void, Never>?
        var shouldFail = true
        svc.savePageHook = { _, _, _ in
            if shouldFail {
                await withCheckedContinuation { cont in
                    resumeFailure = cont
                }
                throw NativeNotesError.serverError(statusCode: 503, message: "Failed after user switched tabs")
            }
        }

        // 1. Mount view 1 -> start save -> immediately switch to Chat tab (destroying store1 while save is in flight!)
        var store1: NativeNotesTier2Store? = NativeNotesTier2Store(
            service: svc,
            pendingPdfStore: tabStore.pendingPdfInkStore
        )
        let inFlightTask = Task { @MainActor [store1] in
            guard let store1 else { return }
            _ = await store1.saveDirectPdfSessionResult(
                profile: profile,
                vaultID: "v1",
                hostID: nil,
                pdfPath: "papers/long.pdf",
                notebookPath: "papers/long.ink.md",
                entries: [],
                pages: [NativePdfInkPageResult(page: 1, widthPt: 612, heightPt: 792, strokes: [stroke])]
            )
        }
        // Wait until the save hook suspends in flight
        for _ in 0..<40 where resumeFailure == nil {
            try await Task.sleep(nanoseconds: 5_000_000)
        }
        XCTAssertNotNil(resumeFailure)
        XCTAssertTrue(tabStore.pendingPdfInkStore.isSaving(key: key))

        // Tear down view 1's store while the save is still in flight (simulating Notes -> Chat tab switch)
        store1 = nil

        // 2. Save fails AFTER leaving Notes -> must still be recorded in tabStore.pendingPdfInkStore!
        resumeFailure?.resume()
        await inFlightTask.value
        XCTAssertFalse(tabStore.pendingPdfInkStore.isSaving(key: key))
        XCTAssertEqual(
            tabStore.pendingPdfInkStore.session(for: key)?.unsavedPages.first?.strokes.map(\.id),
            ["in_flight_stroke"],
            "A save that fails after leaving Notes must still record its failure in the window-lived store"
        )

        // 3. Return to Notes -> brand-new store2 created for recreated NativeNotesBrowserView immediately sees it!
        let store2 = NativeNotesTier2Store(
            service: svc,
            pendingPdfStore: tabStore.pendingPdfInkStore
        )
        let restored = store2.pendingUnsavedPdfSessions(serverID: profile.id, hostID: nil, vaultID: "v1")
        XCTAssertEqual(restored.count, 1)
        XCTAssertEqual(restored[0].pdfPath, "papers/long.pdf")
        XCTAssertEqual(restored[0].seedPagesForReopen.first?.strokes.map(\.id), ["in_flight_stroke"])

        // 4. Retry via recreated store2 succeeds and clears the window-lived store
        shouldFail = false
        let retryReport = await store2.retryPendingUnsavedPdfSession(key: key, profile: profile, entries: [])
        XCTAssertEqual(retryReport?.savedPages, [1])
        XCTAssertFalse(retryReport?.hasFailures ?? true)
        XCTAssertTrue(tabStore.pendingPdfInkStore.isEmpty)
    }

    @MainActor
    func testPendingPdfInkWipedAcrossEverySecurityBoundaryAndStaleInFlightDrop() async throws {
        let tabStore = makeTestTabStore()
        let svc = MockTier2Service()
        let profile = makeProfile(url: "https://pa-one.example.com")
        let key = NativePendingPdfSessionKey(serverID: profile.id, hostID: nil, vaultID: "v1", pdfPath: "papers/secret.pdf", notebookPath: "papers/secret.ink.md")
        let stroke = makeTestStroke(id: "secret_stroke")

        func seedPendingSession() async {
            svc.savePageHook = { _, _, _ in
                throw NativeNotesError.serverError(statusCode: 503, message: "Offline")
            }
            let store = NativeNotesTier2Store(service: svc, pendingPdfStore: tabStore.pendingPdfInkStore)
            _ = await store.saveDirectPdfSessionResult(
                profile: profile,
                vaultID: "v1",
                hostID: nil,
                pdfPath: "papers/secret.pdf",
                notebookPath: "papers/secret.ink.md",
                entries: [],
                pages: [NativePdfInkPageResult(page: 1, widthPt: 612, heightPt: 792, strokes: [stroke])]
            )
            XCTAssertNotNil(tabStore.pendingPdfInkStore.session(for: key))
        }

        // 1. App Lock wipes immediately
        await seedPendingSession()
        tabStore.setLocked(true)
        XCTAssertTrue(tabStore.pendingPdfInkStore.isEmpty)
        XCTAssertTrue(tabStore.pendingPdfInkStore.isLocked)
        tabStore.setLocked(false)

        // 2. Logout wipes immediately
        await seedPendingSession()
        tabStore.setAuthenticated(false)
        XCTAssertTrue(tabStore.pendingPdfInkStore.isEmpty)
        tabStore.setAuthenticated(true)

        // 3. Server switch wipes immediately
        await seedPendingSession()
        tabStore.handleServerSwitched()
        XCTAssertTrue(tabStore.pendingPdfInkStore.isEmpty)

        // 4. URL edit triggers ActiveServerContextTransition .wipeAndReset -> wipes pendingPdfInkStore
        await seedPendingSession()
        let urlEditDecision = ActiveServerContextTransition.evaluate(
            previousHandledContext: ActiveServerContextKey(profileID: profile.id, urlString: profile.urlString),
            pinnedProfileID: nil,
            globalActiveProfileID: profile.id,
            availableProfiles: [ActiveServerProfileSummary(id: profile.id, urlString: "https://pa-edited.example.com")]
        )
        if case .wipeAndReset(_, let remainingEmpty) = urlEditDecision.action {
            XCTAssertFalse(remainingEmpty)
            tabStore.handleServerSwitched()
        } else {
            XCTFail("Expected .wipeAndReset on active server URL edit, got \(urlEditDecision.action)")
        }
        XCTAssertTrue(tabStore.pendingPdfInkStore.isEmpty)

        // Direct handleServerURLChanged helper also wipes
        await seedPendingSession()
        tabStore.pendingPdfInkStore.handleServerURLChanged()
        XCTAssertTrue(tabStore.pendingPdfInkStore.isEmpty)

        // 5. Server deletion wipes immediately
        await seedPendingSession()
        tabStore.handleServerDeleted()
        XCTAssertTrue(tabStore.pendingPdfInkStore.isEmpty)

        // 6. An in-flight save that fails AFTER App Lock / server switch must NOT resurrect wiped strokes
        var resumeBlockedSave: CheckedContinuation<Void, Never>?
        svc.savePageHook = { _, _, _ in
            await withCheckedContinuation { cont in
                resumeBlockedSave = cont
            }
            throw NativeNotesError.serverError(statusCode: 503, message: "Stale failure after lock")
        }
        let store = NativeNotesTier2Store(service: svc, pendingPdfStore: tabStore.pendingPdfInkStore)
        let staleTask = Task { @MainActor in
            _ = await store.saveDirectPdfSessionResult(
                profile: profile,
                vaultID: "v1",
                hostID: nil,
                pdfPath: "papers/secret.pdf",
                notebookPath: "papers/secret.ink.md",
                entries: [],
                pages: [NativePdfInkPageResult(page: 1, widthPt: 612, heightPt: 792, strokes: [stroke])]
            )
        }
        for _ in 0..<40 where resumeBlockedSave == nil {
            try await Task.sleep(nanoseconds: 5_000_000)
        }
        XCTAssertNotNil(resumeBlockedSave)

        // Engage App Lock while save is in flight, then unlock and let stale save finish failing
        tabStore.setLocked(true)
        tabStore.setLocked(false)
        resumeBlockedSave?.resume()
        await staleTask.value
        XCTAssertTrue(
            tabStore.pendingPdfInkStore.isEmpty,
            "Stale in-flight failure from before a security wipe must never re-populate pendingPdfInkStore"
        )
    }

    // MARK: - 9. Round-3 Rework Regression Tests (Same-Page Re-Edit & Multi-Notebook Isolation)

    @MainActor
    func testReEditingPendingPageSucceedsWithoutResurrectingOldStrokesAndFailureRetainsNewestEdit() async throws {
        let svc = MockTier2Service()
        let pendingStore = NativePendingPdfInkSessionStore()
        let store = NativeNotesTier2Store(service: svc, pendingPdfStore: pendingStore)
        let profile = makeProfile()
        let key = NativePendingPdfSessionKey(
            serverID: profile.id,
            hostID: nil,
            vaultID: "v1",
            pdfPath: "papers/lecture.pdf",
            notebookPath: "papers/lecture.ink.md"
        )
        let s1 = makeTestStroke(id: "old_s1")
        let s2 = makeTestStroke(id: "new_s2")
        let s3 = makeTestStroke(id: "newest_s3")

        var shouldFail = true
        var persistedStrokesByPage: [Int: [String]] = [:]
        var persistedDeletesByPage: [Int: [String]] = [:]
        svc.savePageHook = { _, page, pageResult in
            if shouldFail {
                throw NativeNotesError.serverError(statusCode: 503, message: "Offline")
            }
            persistedStrokesByPage[page] = pageResult.strokes.map(\.id)
            persistedDeletesByPage[page] = pageResult.deletedStrokeIds
        }

        // --- Part A: Re-edit pending page 1 -> 2nd save SUCCEEDS -> removed cleanly, NO resurrected old strokes ---
        let r1 = await store.saveDirectPdfSessionResult(
            profile: profile,
            vaultID: "v1",
            hostID: nil,
            pdfPath: "papers/lecture.pdf",
            notebookPath: "papers/lecture.ink.md",
            entries: [],
            pages: [NativePdfInkPageResult(page: 1, widthPt: 612, heightPt: 792, strokes: [s1])]
        )
        XCTAssertTrue(r1.hasFailures)
        XCTAssertEqual(pendingStore.session(for: key)?.unsavedPages.first?.strokes.map(\.id), ["old_s1"])

        // User reopens PDF, erases old_s1 and draws new_s2, taps Done -> server is back online and save succeeds!
        shouldFail = false
        let r2 = await store.saveDirectPdfSessionResult(
            profile: profile,
            vaultID: "v1",
            hostID: nil,
            pdfPath: "papers/lecture.pdf",
            notebookPath: "papers/lecture.ink.md",
            entries: [],
            pages: [NativePdfInkPageResult(page: 1, widthPt: 612, heightPt: 792, seedComplete: true, strokes: [s2], deletedStrokeIds: ["old_s1"])]
        )
        XCTAssertFalse(r2.hasFailures)
        XCTAssertEqual(r2.savedPages, [1])
        XCTAssertEqual(persistedStrokesByPage[1], ["new_s2"])
        XCTAssertEqual(persistedDeletesByPage[1], ["old_s1"])
        XCTAssertNil(
            pendingStore.session(for: key),
            "Successful save after re-editing a pending page must remove the pending session (no lingering banner)"
        )
        XCTAssertTrue(pendingStore.isEmpty)

        // Closing the PDF again with no edits must NOT upload or resurrect old_s1!
        svc.savedPageRequests.removeAll()
        let noopReport = await store.saveDirectPdfSessionResult(
            profile: profile,
            vaultID: "v1",
            hostID: nil,
            pdfPath: "papers/lecture.pdf",
            notebookPath: "papers/lecture.ink.md",
            entries: [],
            pages: []
        )
        XCTAssertTrue(noopReport.savedPages.isEmpty)
        XCTAssertTrue(svc.savedPageRequests.isEmpty, "Old strokes must never be resurrected on a later Done/Retry")

        // --- Part B: Re-edit pending page 1 -> 2nd save FAILS AGAIN -> newest edit MUST be retained ---
        shouldFail = true
        _ = await store.saveDirectPdfSessionResult(
            profile: profile,
            vaultID: "v1",
            hostID: nil,
            pdfPath: "papers/lecture.pdf",
            notebookPath: "papers/lecture.ink.md",
            entries: [],
            pages: [NativePdfInkPageResult(page: 1, widthPt: 612, heightPt: 792, strokes: [s1])]
        )
        XCTAssertEqual(pendingStore.session(for: key)?.unsavedPages.first?.strokes.map(\.id), ["old_s1"])

        // Reopen while still offline, draw new_s2 alongside old_s1, tap Done -> fails again!
        let rFail2 = await store.saveDirectPdfSessionResult(
            profile: profile,
            vaultID: "v1",
            hostID: nil,
            pdfPath: "papers/lecture.pdf",
            notebookPath: "papers/lecture.ink.md",
            entries: [],
            pages: [NativePdfInkPageResult(page: 1, widthPt: 612, heightPt: 792, strokes: [s1, s2])]
        )
        XCTAssertTrue(rFail2.hasFailures)
        XCTAssertEqual(
            pendingStore.session(for: key)?.unsavedPages.first?.strokes.map(\.id),
            ["old_s1", "new_s2"],
            "When a re-edited pending page fails again, the newest strokes must be retained (not overwritten by old)"
        )

        // Third edit adds newest_s3 and succeeds -> all 3 strokes persisted and pending cleared
        shouldFail = false
        let r3 = await store.saveDirectPdfSessionResult(
            profile: profile,
            vaultID: "v1",
            hostID: nil,
            pdfPath: "papers/lecture.pdf",
            notebookPath: "papers/lecture.ink.md",
            entries: [],
            pages: [NativePdfInkPageResult(page: 1, widthPt: 612, heightPt: 792, strokes: [s1, s2, s3])]
        )
        XCTAssertFalse(r3.hasFailures)
        XCTAssertEqual(persistedStrokesByPage[1], ["old_s1", "new_s2", "newest_s3"])
        XCTAssertTrue(pendingStore.isEmpty)

        // --- Part C: Overlapping save #2 queues behind save #1 and retains its newer failed edit ---
        var resumeFirstSave: CheckedContinuation<Void, Never>?
        var callCount = 0
        svc.savePageHook = { _, _, _ in
            callCount += 1
            if callCount == 1 {
                // Save #1 suspends, then succeeds
                await withCheckedContinuation { cont in
                    resumeFirstSave = cont
                }
            } else {
                // Save #2 runs AFTER #1 finishes via the FIFO queue, and fails, storing newer strokes!
                throw NativeNotesError.serverError(statusCode: 503, message: "Later save failed")
            }
        }
        let firstTask = Task { @MainActor in
            await store.saveDirectPdfSessionResult(
                profile: profile,
                vaultID: "v1",
                hostID: nil,
                pdfPath: "papers/lecture.pdf",
                notebookPath: "papers/lecture.ink.md",
                entries: [],
                pages: [NativePdfInkPageResult(page: 1, widthPt: 612, heightPt: 792, strokes: [s1])]
            )
        }
        for _ in 0..<40 where resumeFirstSave == nil {
            try await Task.sleep(nanoseconds: 5_000_000)
        }
        XCTAssertNotNil(resumeFirstSave)

        // Queue overlapping save #2 while save #1 is still in flight
        let secondTask = Task { @MainActor in
            await store.saveDirectPdfSessionResult(
                profile: profile,
                vaultID: "v1",
                hostID: nil,
                pdfPath: "papers/lecture.pdf",
                notebookPath: "papers/lecture.ink.md",
                entries: [],
                pages: [NativePdfInkPageResult(page: 1, widthPt: 612, heightPt: 792, strokes: [s1, s2])]
            )
        }
        for _ in 0..<40 where (pendingStore.savingCountByScope[key.targetScope] ?? 0) < 2 {
            try await Task.sleep(nanoseconds: 5_000_000)
        }
        XCTAssertEqual(callCount, 1, "Save #2 must wait in FIFO queue while Save #1 is in flight")
        XCTAssertTrue(pendingStore.isSaving(key: key))

        // Resume Save #1 (succeeds) -> Save #2 runs next and fails, retaining [old_s1, new_s2]!
        resumeFirstSave?.resume()
        _ = await firstTask.value
        _ = await secondTask.value
        XCTAssertFalse(pendingStore.isSaving(key: key))
        XCTAssertEqual(
            pendingStore.session(for: key)?.unsavedPages.first?.strokes.map(\.id),
            ["old_s1", "new_s2"],
            "Overlapping newer save #2 must retain its strokes cleanly after save #1 finishes"
        )
    }

    @MainActor
    func testTwoNotebooksOnSamePdfNeverCrossSeedMergeOrOverwriteAndNilStandaloneAdoptsCleanly() async {
        let svc = MockTier2Service()
        let pendingStore = NativePendingPdfInkSessionStore()
        let store = NativeNotesTier2Store(service: svc, pendingPdfStore: pendingStore)
        let profile = makeProfile()

        let sharedPdf = "papers/shared.pdf"
        let notebookA = "papers/A.ink.md"
        let notebookB = "papers/B.ink.md"
        let keyA = NativePendingPdfSessionKey(serverID: profile.id, hostID: nil, vaultID: "v1", pdfPath: sharedPdf, notebookPath: notebookA)
        let keyB = NativePendingPdfSessionKey(serverID: profile.id, hostID: nil, vaultID: "v1", pdfPath: sharedPdf, notebookPath: notebookB)

        let strokeA = makeTestStroke(id: "stroke_from_A")
        let strokeB = makeTestStroke(id: "stroke_from_B")
        let highlightA = NativePdfInkActionPayload(
            kind: .highlightAnnotate,
            page: 1,
            selectedText: "Highlight for A",
            createdAt: "2027-01-01T00:00:01Z"
        )

        var failingNotebooks: Set<String> = [notebookA]
        var persistedByNotebook: [String: [Int: [String]]] = [:]
        svc.savePageHook = { notebookPath, page, pageResult in
            if failingNotebooks.contains(notebookPath) {
                throw NativeNotesError.serverError(statusCode: 503, message: "Notebook \(notebookPath) offline")
            }
            var map = persistedByNotebook[notebookPath] ?? [:]
            map[page] = pageResult.strokes.map(\.id)
            persistedByNotebook[notebookPath] = map
        }
        svc.highlightErrorHook = { action in
            if action.selectedText == "Highlight for A" && failingNotebooks.contains(notebookA) {
                throw NativeNotesError.serverError(statusCode: 503, message: "Highlight A offline")
            }
        }

        // 1. Save into A.ink.md (backed by shared.pdf) fails -> retained strictly under keyA
        let rA = await store.saveDirectPdfSessionResult(
            profile: profile,
            vaultID: "v1",
            hostID: nil,
            pdfPath: sharedPdf,
            notebookPath: notebookA,
            entries: [],
            pages: [NativePdfInkPageResult(page: 1, widthPt: 612, heightPt: 792, strokes: [strokeA])],
            highlightAction: highlightA
        )
        XCTAssertTrue(rA.hasFailures)
        XCTAssertNotNil(pendingStore.session(for: keyA))

        // 2. Opening B.ink.md (also backed by shared.pdf) MUST NOT seed A's strokes or report pending!
        let seedsForB = pendingStore.seedPagesForOpen(
            serverID: profile.id,
            hostID: nil,
            vaultID: "v1",
            pdfPath: sharedPdf,
            notebookPath: notebookB,
            adoptUnresolvedStandalone: false
        )
        XCTAssertTrue(seedsForB.isEmpty, "A.ink.md's pending strokes must never seed onto B.ink.md")
        XCTAssertFalse(
            pendingStore.hasPendingSessionForOpen(
                serverID: profile.id,
                hostID: nil,
                vaultID: "v1",
                pdfPath: sharedPdf,
                notebookPath: notebookB,
                adoptUnresolvedStandalone: false
            )
        )

        // Opening standalone shared.pdf resolving to nil or shared.ink.md also MUST NOT seed A's strokes!
        XCTAssertTrue(
            pendingStore.seedPagesForOpen(
                serverID: profile.id,
                hostID: nil,
                vaultID: "v1",
                pdfPath: sharedPdf,
                notebookPath: nil,
                adoptUnresolvedStandalone: true
            ).isEmpty
        )
        XCTAssertTrue(
            pendingStore.seedPagesForOpen(
                serverID: profile.id,
                hostID: nil,
                vaultID: "v1",
                pdfPath: sharedPdf,
                notebookPath: "papers/shared.ink.md",
                adoptUnresolvedStandalone: true
            ).isEmpty
        )

        // 3. Tapping Done on B.ink.md without drawing saves NOTHING and preserves A!
        svc.savedPageRequests.removeAll()
        svc.savedHighlightActions.removeAll()
        let emptyB = await store.saveDirectPdfSessionResult(
            profile: profile,
            vaultID: "v1",
            hostID: nil,
            pdfPath: sharedPdf,
            notebookPath: notebookB,
            entries: [],
            pages: []
        )
        XCTAssertTrue(emptyB.savedPages.isEmpty)
        XCTAssertTrue(svc.savedPageRequests.isEmpty)
        XCTAssertTrue(svc.savedHighlightActions.isEmpty)
        XCTAssertNotNil(pendingStore.session(for: keyA))

        // 4. Drawing strokeB in B.ink.md and saving writes ONLY strokeB into B; A stays intact!
        let rB = await store.saveDirectPdfSessionResult(
            profile: profile,
            vaultID: "v1",
            hostID: nil,
            pdfPath: sharedPdf,
            notebookPath: notebookB,
            entries: [],
            pages: [NativePdfInkPageResult(page: 1, widthPt: 612, heightPt: 792, strokes: [strokeB])]
        )
        XCTAssertFalse(rB.hasFailures)
        XCTAssertEqual(persistedByNotebook[notebookB]?[1], ["stroke_from_B"])
        XCTAssertTrue(svc.savedHighlightActions.isEmpty, "A's pending highlight must never be saved into B")
        XCTAssertEqual(pendingStore.session(for: keyA)?.unsavedPages.first?.strokes.map(\.id), ["stroke_from_A"])
        XCTAssertEqual(pendingStore.session(for: keyA)?.unsavedHighlightActions, [highlightA])

        // 5. If B.ink.md also fails, BOTH A and B remain retained under their own keys (never retargeted!)
        failingNotebooks.insert(notebookB)
        let rBFail = await store.saveDirectPdfSessionResult(
            profile: profile,
            vaultID: "v1",
            hostID: nil,
            pdfPath: sharedPdf,
            notebookPath: notebookB,
            entries: [],
            pages: [NativePdfInkPageResult(page: 2, widthPt: 612, heightPt: 792, strokes: [strokeB])]
        )
        XCTAssertTrue(rBFail.hasFailures)
        XCTAssertEqual(pendingStore.allSessions.count, 2)
        XCTAssertEqual(pendingStore.session(for: keyA)?.notebookPath, notebookA)
        XCTAssertEqual(pendingStore.session(for: keyB)?.notebookPath, notebookB)

        // Recovering A clears ONLY A while leaving B untouched
        failingNotebooks.remove(notebookA)
        let retryA = await store.retryPendingUnsavedPdfSession(key: keyA, profile: profile, entries: [])
        XCTAssertFalse(retryA?.hasFailures ?? true)
        XCTAssertEqual(persistedByNotebook[notebookA]?[1], ["stroke_from_A"])
        XCTAssertEqual(svc.savedHighlightActions.map(\.notePath), [notebookA])
        XCTAssertNil(pendingStore.session(for: keyA))
        XCTAssertNotNil(pendingStore.session(for: keyB))

        // --- Part B: Standalone `.pdf` failing before companion exists (`notebookPath == nil`)
        //     adopts the newly created companion on recovery without crossing into another notebook ---
        let orphanPdf = "papers/orphan.pdf"
        let unrelatedNotebook = "papers/unrelated_orphan.ink.md"
        let nilKey = NativePendingPdfSessionKey(serverID: profile.id, hostID: nil, vaultID: "v1", pdfPath: orphanPdf, notebookPath: nil)
        let resolvedCompanionKey = NativePendingPdfSessionKey(serverID: profile.id, hostID: nil, vaultID: "v1", pdfPath: orphanPdf, notebookPath: "papers/orphan.ink.md")
        let strokeOrphan = makeTestStroke(id: "stroke_orphan_p1")
        let strokeOrphan2 = makeTestStroke(id: "stroke_orphan_p2")

        // Companion creation fails while offline -> stored under nilKey
        svc.createCompanionError = NativeNotesError.serverError(statusCode: 503, message: "Cannot create companion offline")
        let rOrphanFail = await store.saveDirectPdfSessionResult(
            profile: profile,
            vaultID: "v1",
            hostID: nil,
            pdfPath: orphanPdf,
            notebookPath: nil,
            entries: [],
            pages: [NativePdfInkPageResult(page: 1, widthPt: 612, heightPt: 792, strokes: [strokeOrphan])]
        )
        XCTAssertTrue(rOrphanFail.hasFailures)
        XCTAssertEqual(pendingStore.session(for: nilKey)?.unsavedPages.first?.strokes.map(\.id), ["stroke_orphan_p1"])

        // Opening an unrelated explicit notebook backed by orphan.pdf MUST NOT steal nilKey!
        XCTAssertTrue(
            pendingStore.seedPagesForOpen(
                serverID: profile.id,
                hostID: nil,
                vaultID: "v1",
                pdfPath: orphanPdf,
                notebookPath: unrelatedNotebook,
                adoptUnresolvedStandalone: false
            ).isEmpty
        )
        _ = await store.saveDirectPdfSessionResult(
            profile: profile,
            vaultID: "v1",
            hostID: nil,
            pdfPath: orphanPdf,
            notebookPath: unrelatedNotebook,
            entries: [],
            pages: [NativePdfInkPageResult(page: 3, widthPt: 612, heightPt: 792, strokes: [strokeB])]
        )
        XCTAssertEqual(persistedByNotebook[unrelatedNotebook]?[3], ["stroke_from_B"])
        XCTAssertNil(persistedByNotebook[unrelatedNotebook]?[1], "Unrelated notebook must never absorb unresolved standalone ink")
        XCTAssertNotNil(pendingStore.session(for: nilKey))

        // Companion creation now recovers; page 1 still fails on orphan.ink.md while page 2 succeeds!
        // Standalone save adopts nilKey into resolvedCompanionKey ("papers/orphan.ink.md") cleanly.
        svc.createCompanionError = nil
        svc.savePageHook = { notebookPath, page, pageResult in
            if notebookPath == "papers/orphan.ink.md" && page == 1 {
                throw NativeNotesError.serverError(statusCode: 503, message: "Page 1 still busy")
            }
            var map = persistedByNotebook[notebookPath] ?? [:]
            map[page] = pageResult.strokes.map(\.id)
            persistedByNotebook[notebookPath] = map
        }
        let adoptReport = await store.saveDirectPdfSessionResult(
            profile: profile,
            vaultID: "v1",
            hostID: nil,
            pdfPath: orphanPdf,
            notebookPath: nil,
            entries: [],
            pages: [NativePdfInkPageResult(page: 2, widthPt: 612, heightPt: 792, strokes: [strokeOrphan2])]
        )
        XCTAssertTrue(adoptReport.createdCompanion)
        XCTAssertEqual(adoptReport.notebookPath, "papers/orphan.ink.md")
        XCTAssertEqual(adoptReport.savedPages, [2])
        XCTAssertEqual(adoptReport.failedPages.map(\.page), [1])
        XCTAssertNil(pendingStore.session(for: nilKey), "Unresolved nil key must be removed once adopted into companion")
        XCTAssertEqual(pendingStore.session(for: resolvedCompanionKey)?.unsavedPages.map(\.page), [1])
        XCTAssertEqual(pendingStore.session(for: resolvedCompanionKey)?.unsavedPages.first?.strokes.map(\.id), ["stroke_orphan_p1"])

        // Final retry on resolvedCompanionKey succeeds cleanly and clears it
        svc.savePageHook = { notebookPath, page, pageResult in
            var map = persistedByNotebook[notebookPath] ?? [:]
            map[page] = pageResult.strokes.map(\.id)
            persistedByNotebook[notebookPath] = map
        }
        let finalRetry = await store.retryPendingUnsavedPdfSession(key: resolvedCompanionKey, profile: profile, entries: [])
        XCTAssertEqual(finalRetry?.savedPages, [1])
        XCTAssertFalse(finalRetry?.hasFailures ?? true)
        XCTAssertNil(pendingStore.session(for: resolvedCompanionKey))
        XCTAssertEqual(persistedByNotebook["papers/orphan.ink.md"]?[1], ["stroke_orphan_p1"])
        XCTAssertEqual(persistedByNotebook["papers/orphan.ink.md"]?[2], ["stroke_orphan_p2"])
    }

    // MARK: - 10. Round-4 Rework Regression Tests (Lookup Failure, Serialized Queue, Edit-Seq Merge & State Machine)

    @MainActor
    func testStandaloneCompanionLookupFailureRecoversRetainedSessionAndUnseededEditMergesAdditively() async {
        let svc = MockTier2Service()
        let pendingStore = NativePendingPdfInkSessionStore()
        let store = NativeNotesTier2Store(service: svc, pendingPdfStore: pendingStore)
        let profile = makeProfile()

        // Non-PDF collision at papers/paper.ink.md forces standalone companion to papers/paper (2).ink.md
        svc.noteContentsByPath["papers/paper.ink.md"] = """
        ---
        type: ink-notebook
        kind: paper
        ---
        """
        svc.createCompanionCollisions = ["papers/paper.ink.md"]

        let strokeA = makeTestStroke(id: "stroke_A")
        let strokeB = makeTestStroke(id: "stroke_B")
        let strokeOther = makeTestStroke(id: "stroke_other_nb")

        // 1. Standalone save resolves companion "papers/paper (2).ink.md", then page 1 fails -> retained!
        var failPage1 = true
        var persistedByNotebook: [String: [Int: [String]]] = [:]
        svc.savePageHook = { notebookPath, page, pageResult in
            if failPage1 && page == 1 && notebookPath == "papers/paper (2).ink.md" {
                throw NativeNotesError.serverError(statusCode: 503, message: "Timeout saving page 1")
            }
            var map = persistedByNotebook[notebookPath] ?? [:]
            map[page] = pageResult.strokes.map(\.id)
            persistedByNotebook[notebookPath] = map
        }
        let r1 = await store.saveDirectPdfSessionResult(
            profile: profile,
            vaultID: "v1",
            hostID: nil,
            pdfPath: "papers/paper.pdf",
            notebookPath: nil,
            entries: [NativeVaultTreeEntry(path: "papers/paper.ink.md", name: "paper.ink.md", isDir: false)],
            pages: [NativePdfInkPageResult(page: 1, widthPt: 612, heightPt: 792, strokes: [strokeA])]
        )
        XCTAssertTrue(r1.hasFailures)
        XCTAssertEqual(r1.notebookPath, "papers/paper (2).ink.md")

        // Also seed an unrelated explicit notebook backed by the same PDF to ensure it's never picked!
        svc.savePageHook = { notebookPath, _, _ in
            if notebookPath == "papers/unrelated.ink.md" {
                throw NativeNotesError.serverError(statusCode: 503, message: "Unrelated offline")
            }
        }
        _ = await store.saveDirectPdfSessionResult(
            profile: profile,
            vaultID: "v1",
            hostID: nil,
            pdfPath: "papers/paper.pdf",
            notebookPath: "papers/unrelated.ink.md",
            entries: [],
            pages: [NativePdfInkPageResult(page: 1, widthPt: 612, heightPt: 792, strokes: [strokeOther])]
        )

        // 2. User taps papers/paper.pdf again, and companion lookup fails (verifiedNotebookPath == nil):
        //    openContext MUST recover "papers/paper (2).ink.md" AND seed stroke_A (never "unrelated.ink.md")!
        let recovered = pendingStore.openContext(
            serverID: profile.id,
            hostID: nil,
            vaultID: "v1",
            pdfPath: "papers/paper.pdf",
            verifiedNotebookPath: nil,
            isStandaloneLaunch: true
        )
        XCTAssertEqual(recovered.notebookPath, "papers/paper (2).ink.md")
        XCTAssertEqual(recovered.seedPages.first?.strokes.map(\.id), ["stroke_A"])
        XCTAssertNotNil(recovered.seededPageSequences[1])

        // 3. Defense-in-depth: even if an unseeded export with ONLY stroke_B (`seededPageSequences: [:]`)
        //    arrives for standalone papers/paper.pdf -> merges ADDITIVELY with stroke_A -> BOTH [stroke_A, stroke_B] save!
        failPage1 = false
        svc.savePageHook = { notebookPath, page, pageResult in
            var map = persistedByNotebook[notebookPath] ?? [:]
            map[page] = pageResult.strokes.map(\.id)
            persistedByNotebook[notebookPath] = map
        }
        let r2 = await store.saveDirectPdfSessionResult(
            profile: profile,
            vaultID: "v1",
            hostID: nil,
            pdfPath: "papers/paper.pdf",
            notebookPath: nil,
            entries: [
                NativeVaultTreeEntry(path: "papers/paper.ink.md", name: "paper.ink.md", isDir: false),
                NativeVaultTreeEntry(path: "papers/paper (2).ink.md", name: "paper (2).ink.md", isDir: false),
            ],
            pages: [NativePdfInkPageResult(page: 1, widthPt: 612, heightPt: 792, strokes: [strokeB])],
            adoptUnresolvedStandalone: true,
            seededPageSequences: [:]
        )
        XCTAssertFalse(r2.hasFailures)
        XCTAssertEqual(r2.notebookPath, "papers/paper (2).ink.md")
        XCTAssertEqual(
            persistedByNotebook["papers/paper (2).ink.md"]?[1],
            ["stroke_A", "stroke_B"],
            "Unseeded export must merge additively with retained page strokes and never drop stroke_A"
        )
        // Unrelated notebook must remain untouched!
        let unrelatedKey = NativePendingPdfSessionKey(
            serverID: profile.id,
            hostID: nil,
            vaultID: "v1",
            pdfPath: "papers/paper.pdf",
            notebookPath: "papers/unrelated.ink.md"
        )
        XCTAssertEqual(pendingStore.session(for: unrelatedKey)?.unsavedPages.first?.strokes.map(\.id), ["stroke_other_nb"])
    }

    @MainActor
    func testOverlappingSavesSerializeInEditOrderWithRefCountedSavingAndIdempotentHighlights() async throws {
        let svc = MockTier2Service()
        let pendingStore = NativePendingPdfInkSessionStore()
        let store = NativeNotesTier2Store(service: svc, pendingPdfStore: pendingStore)
        let profile = makeProfile()
        let pdfPath = "papers/queue.pdf"
        let nbPath = "papers/queue.ink.md"
        let key = NativePendingPdfSessionKey(serverID: profile.id, hostID: nil, vaultID: "v1", pdfPath: pdfPath, notebookPath: nbPath)

        let s1 = makeTestStroke(id: "s1_older")
        let s2 = makeTestStroke(id: "s2_newer")
        let h1 = NativePdfInkActionPayload(
            kind: .highlightAnnotate,
            page: 1,
            selectedText: "Idempotent highlight",
            createdAt: "2027-01-01T00:10:00Z"
        )

        // --- Ordering 1: #1 fails, then #2 succeeds (also verifies ref-counted isSaving stays true!) ---
        var resume1: CheckedContinuation<Void, Never>?
        var resume2: CheckedContinuation<Void, Never>?
        var persistedStrokes: [String] = []
        var networkCalls = 0
        svc.savePageHook = { _, _, pageResult in
            networkCalls += 1
            if networkCalls == 1 {
                await withCheckedContinuation { cont in resume1 = cont }
                throw NativeNotesError.serverError(statusCode: 503, message: "#1 failed")
            } else {
                await withCheckedContinuation { cont in resume2 = cont }
                persistedStrokes = pageResult.strokes.map(\.id)
            }
        }

        let t1 = Task { @MainActor in
            await store.saveDirectPdfSessionResult(
                profile: profile, vaultID: "v1", hostID: nil,
                pdfPath: pdfPath, notebookPath: nbPath, entries: [],
                pages: [NativePdfInkPageResult(page: 1, widthPt: 612, heightPt: 792, strokes: [s1])],
                highlightAction: h1
            )
        }
        for _ in 0..<40 where resume1 == nil { try await Task.sleep(nanoseconds: 5_000_000) }
        XCTAssertNotNil(resume1)

        // Start overlapping Save #2 (erases s1_older, draws s2_newer, also carries same h1!)
        let t2 = Task { @MainActor in
            await store.saveDirectPdfSessionResult(
                profile: profile, vaultID: "v1", hostID: nil,
                pdfPath: pdfPath, notebookPath: nbPath, entries: [],
                pages: [NativePdfInkPageResult(page: 1, widthPt: 612, heightPt: 792, seedComplete: true, strokes: [s2], deletedStrokeIds: ["s1_older"])],
                highlightAction: h1
            )
        }
        for _ in 0..<40 where (pendingStore.savingCountByScope[key.targetScope] ?? 0) < 2 {
            try await Task.sleep(nanoseconds: 5_000_000)
        }
        XCTAssertEqual(networkCalls, 1, "FIFO queue must serialize Save #2 behind Save #1")
        XCTAssertEqual(pendingStore.savingCountByScope[key.targetScope], 2)

        // Let #1 finish failing -> #2 wakes up; isSaving MUST STAY TRUE until #2 also completes!
        resume1?.resume()
        _ = await t1.value
        for _ in 0..<40 where resume2 == nil { try await Task.sleep(nanoseconds: 5_000_000) }
        XCTAssertNotNil(resume2)
        XCTAssertTrue(pendingStore.isSaving(key: key), "Ref-counted isSaving must remain true while #2 is still running")
        XCTAssertEqual(pendingStore.savingCountByScope[key.targetScope], 1)

        resume2?.resume()
        let rep2 = await t2.value
        XCTAssertFalse(rep2.hasFailures)
        XCTAssertFalse(pendingStore.isSaving(key: key))
        XCTAssertTrue(pendingStore.isEmpty, "After #1 fails and #2 succeeds, pending store must be empty (no stale #1 left)")
        XCTAssertEqual(persistedStrokes, ["s2_newer"])
        XCTAssertEqual(svc.savedHighlightActions.count, 1, "Highlight h1 must be posted at most once (idempotent)")

        // --- Ordering 2: #1 fails, then #2 fails -> newest edit (#2) must be retained, not #1 ---
        var resumeFail1: CheckedContinuation<Void, Never>?
        var failCall = 0
        svc.savePageHook = { _, _, _ in
            failCall += 1
            if failCall == 1 {
                await withCheckedContinuation { cont in resumeFail1 = cont }
            }
            throw NativeNotesError.serverError(statusCode: 503, message: "Still offline")
        }
        let tf1 = Task { @MainActor in
            await store.saveDirectPdfSessionResult(
                profile: profile, vaultID: "v1", hostID: nil,
                pdfPath: pdfPath, notebookPath: nbPath, entries: [],
                pages: [NativePdfInkPageResult(page: 1, widthPt: 612, heightPt: 792, strokes: [s1])]
            )
        }
        for _ in 0..<40 where resumeFail1 == nil { try await Task.sleep(nanoseconds: 5_000_000) }
        let tf2 = Task { @MainActor in
            await store.saveDirectPdfSessionResult(
                profile: profile, vaultID: "v1", hostID: nil,
                pdfPath: pdfPath, notebookPath: nbPath, entries: [],
                pages: [NativePdfInkPageResult(page: 1, widthPt: 612, heightPt: 792, seedComplete: true, strokes: [s2], deletedStrokeIds: ["s1_older"])]
            )
        }
        for _ in 0..<40 where (pendingStore.savingCountByScope[key.targetScope] ?? 0) < 2 {
            try await Task.sleep(nanoseconds: 5_000_000)
        }
        resumeFail1?.resume()
        _ = await tf1.value
        _ = await tf2.value
        XCTAssertEqual(
            pendingStore.session(for: key)?.unsavedPages.first?.strokes.map(\.id),
            ["s2_newer"],
            "When #1 fails and #2 also fails, #2's newest edit must be retained (never overwritten by #1)"
        )
        pendingStore.discard(key: key)

        // --- Ordering 3: #1 fails while #2 succeeds (out-of-order completion prevented by queue) ---
        var resumeOrd3First: CheckedContinuation<Void, Never>?
        var ord3Calls = 0
        persistedStrokes = []
        svc.savePageHook = { _, _, pageResult in
            ord3Calls += 1
            if ord3Calls == 1 {
                await withCheckedContinuation { cont in resumeOrd3First = cont }
                throw NativeNotesError.serverError(statusCode: 503, message: "Stale #1 fails")
            } else {
                persistedStrokes = pageResult.strokes.map(\.id)
            }
        }
        let to1 = Task { @MainActor in
            await store.saveDirectPdfSessionResult(
                profile: profile, vaultID: "v1", hostID: nil,
                pdfPath: pdfPath, notebookPath: nbPath, entries: [],
                pages: [NativePdfInkPageResult(page: 1, widthPt: 612, heightPt: 792, strokes: [s1])]
            )
        }
        for _ in 0..<40 where resumeOrd3First == nil { try await Task.sleep(nanoseconds: 5_000_000) }
        let to2 = Task { @MainActor in
            await store.saveDirectPdfSessionResult(
                profile: profile, vaultID: "v1", hostID: nil,
                pdfPath: pdfPath, notebookPath: nbPath, entries: [],
                pages: [NativePdfInkPageResult(page: 1, widthPt: 612, heightPt: 792, strokes: [s2])]
            )
        }
        for _ in 0..<40 where (pendingStore.savingCountByScope[key.targetScope] ?? 0) < 2 {
            try await Task.sleep(nanoseconds: 5_000_000)
        }
        resumeOrd3First?.resume()
        _ = await to1.value
        let repOrd3Second = await to2.value
        XCTAssertFalse(repOrd3Second.hasFailures)
        XCTAssertTrue(pendingStore.isEmpty)
        XCTAssertEqual(persistedStrokes, ["s1_older", "s2_newer"], "Unseeded #2 combines #1's retained stroke additively and clears pending cleanly")

        // --- Security wipe while #1 is in flight & #2 is queued wakes BOTH cleanly with zero leaks ---
        var resumeWipe1: CheckedContinuation<Void, Never>?
        var wipeNetworkCalls = 0
        svc.savePageHook = { _, _, _ in
            wipeNetworkCalls += 1
            await withCheckedContinuation { cont in resumeWipe1 = cont }
            throw NativeNotesError.serverError(statusCode: 503, message: "After lock")
        }
        let tw1 = Task { @MainActor in
            await store.saveDirectPdfSessionResult(
                profile: profile, vaultID: "v1", hostID: nil,
                pdfPath: pdfPath, notebookPath: nbPath, entries: [],
                pages: [NativePdfInkPageResult(page: 1, widthPt: 612, heightPt: 792, strokes: [s1])]
            )
        }
        for _ in 0..<40 where resumeWipe1 == nil { try await Task.sleep(nanoseconds: 5_000_000) }
        let tw2 = Task { @MainActor in
            await store.saveDirectPdfSessionResult(
                profile: profile, vaultID: "v1", hostID: nil,
                pdfPath: pdfPath, notebookPath: nbPath, entries: [],
                pages: [NativePdfInkPageResult(page: 1, widthPt: 612, heightPt: 792, strokes: [s2])]
            )
        }
        for _ in 0..<40 where (pendingStore.savingCountByScope[key.targetScope] ?? 0) < 2 {
            try await Task.sleep(nanoseconds: 5_000_000)
        }
        pendingStore.setLocked(true)
        resumeWipe1?.resume()
        _ = await tw1.value
        _ = await tw2.value
        XCTAssertEqual(wipeNetworkCalls, 1, "Queued #2 must abort after security wipe without hitting network")
        XCTAssertTrue(pendingStore.isEmpty)
        XCTAssertFalse(pendingStore.isSavingAny)
    }

    @MainActor
    func testOlderUnresolvedNilSessionMergesInEditSequenceOrderWithoutOverridingNewerNotebookInk() async {
        let svc = MockTier2Service()
        let pendingStore = NativePendingPdfInkSessionStore()
        let store = NativeNotesTier2Store(service: svc, pendingPdfStore: pendingStore)
        let profile = makeProfile()

        let pdfPath = "papers/order.pdf"
        let nbPath = "papers/order.ink.md"
        let nilKey = NativePendingPdfSessionKey(serverID: profile.id, hostID: nil, vaultID: "v1", pdfPath: pdfPath, notebookPath: nil)
        let nbKey = NativePendingPdfSessionKey(serverID: profile.id, hostID: nil, vaultID: "v1", pdfPath: pdfPath, notebookPath: nbPath)

        let sOld = makeTestStroke(id: "s_from_older_nil")
        let sNew = makeTestStroke(id: "s_from_newer_nb")
        let sharedOlder = NativePdfInkStroke(
            id: "shared_stroke",
            inkType: "pen",
            mappedTool: "pen",
            color: "#111111",
            opacity: 1.0,
            widthPt: 2.0,
            createdAt: "2027-01-01T00:00:01Z",
            updatedAt: "2027-01-01T00:00:01Z",
            points: [NativePdfInkPoint(x: 0.1, y: 0.1, xPt: 61.2, yPt: 79.2)]
        )
        let sharedNewer = NativePdfInkStroke(
            id: "shared_stroke",
            inkType: "pen",
            mappedTool: "pen",
            color: "#ff0000",
            opacity: 1.0,
            widthPt: 4.0,
            createdAt: "2027-01-01T00:00:01Z",
            updatedAt: "2027-01-01T00:05:00Z",
            points: [NativePdfInkPoint(x: 0.5, y: 0.5, xPt: 306.0, yPt: 396.0)]
        )

        // 1. Standalone save fails BEFORE companion exists -> retained under nilKey with editSequence 1
        svc.createCompanionError = NativeNotesError.serverError(statusCode: 503, message: "Offline")
        _ = await store.saveDirectPdfSessionResult(
            profile: profile, vaultID: "v1", hostID: nil,
            pdfPath: pdfPath, notebookPath: nil, entries: [],
            pages: [NativePdfInkPageResult(page: 1, widthPt: 612, heightPt: 792, strokes: [sOld, sharedOlder])]
        )
        XCTAssertNotNil(pendingStore.session(for: nilKey))

        // 2. Companion now exists on server. User opens order.ink.md directly, edits page 1 (editSequence 2), save fails!
        svc.createCompanionError = nil
        svc.noteContentsByPath[nbPath] = """
        ---
        type: ink-notebook
        kind: pdf
        pdf: \(pdfPath)
        ---
        """
        var failNotebookSave = true
        var uploadedStrokes: [NativePdfInkStroke] = []
        svc.savePageHook = { _, _, pageResult in
            if failNotebookSave {
                throw NativeNotesError.serverError(statusCode: 503, message: "Notebook page save failed")
            }
            uploadedStrokes = pageResult.strokes
        }
        _ = await store.saveDirectPdfSessionResult(
            profile: profile, vaultID: "v1", hostID: nil,
            pdfPath: pdfPath, notebookPath: nbPath, entries: [],
            pages: [NativePdfInkPageResult(page: 1, widthPt: 612, heightPt: 792, strokes: [sNew, sharedNewer])]
        )
        XCTAssertNotNil(pendingStore.session(for: nbKey))

        // 3. Check openContext on standalone .pdf BEFORE retry: combines in edit-sequence order (newer sharedNewer wins!)
        let openCtx = pendingStore.openContext(
            serverID: profile.id, hostID: nil, vaultID: "v1",
            pdfPath: pdfPath, verifiedNotebookPath: nbPath, isStandaloneLaunch: true
        )
        let seedStrokes = openCtx.seedPages.first?.strokes ?? []
        XCTAssertEqual(Set(seedStrokes.map(\.id)), Set(["s_from_older_nil", "shared_stroke", "s_from_newer_nb"]))
        XCTAssertEqual(seedStrokes.first(where: { $0.id == "shared_stroke" })?.color, "#ff0000", "Newer notebook stroke must win over older nil stroke")

        // 4. Retry nilKey banner while save STILL fails -> adopts into nbKey preserving BOTH and keeping newer sharedNewer!
        let entries = [NativeVaultTreeEntry(path: nbPath, name: "order.ink.md", isDir: false)]
        let retryFail = await store.retryPendingUnsavedPdfSession(key: nilKey, profile: profile, entries: entries)
        XCTAssertTrue(retryFail?.hasFailures ?? false)
        XCTAssertNil(pendingStore.session(for: nilKey))
        let retainedAfterFail = pendingStore.session(for: nbKey)?.unsavedPages.first?.strokes ?? []
        XCTAssertEqual(Set(retainedAfterFail.map(\.id)), Set(["s_from_older_nil", "shared_stroke", "s_from_newer_nb"]))
        XCTAssertEqual(retainedAfterFail.first(where: { $0.id == "shared_stroke" })?.color, "#ff0000")

        // 5. Now server comes online -> retry nbKey uploads ALL 3 strokes (with newer sharedNewer!) and clears cleanly!
        failNotebookSave = false
        let retryOk = await store.retryPendingUnsavedPdfSession(key: nbKey, profile: profile, entries: entries)
        XCTAssertFalse(retryOk?.hasFailures ?? true)
        XCTAssertTrue(pendingStore.isEmpty)
        XCTAssertEqual(Set(uploadedStrokes.map(\.id)), Set(["s_from_older_nil", "shared_stroke", "s_from_newer_nb"]))
        XCTAssertEqual(uploadedStrokes.first(where: { $0.id == "shared_stroke" })?.color, "#ff0000")
    }

    @MainActor
    func testPendingPdfInkStateMachineInvariantsAcrossManyOrderings() async throws {
        // Model-checking state-machine suite exercising standalone launches, lookup failures,
        // two explicit notebooks on the same PDF, seeded erasures, unseeded edits, overlapping
        // saves, retries, discards, and security wipes — verifying ZERO silent stroke loss and
        // strict notebook isolation after every transition.
        let tabStore = makeTestTabStore()
        let pendingStore = tabStore.pendingPdfInkStore
        let svc = MockTier2Service()
        let store = NativeNotesTier2Store(service: svc, pendingPdfStore: pendingStore)
        let profile = makeProfile()

        let pdf = "papers/model.pdf"
        let nbStandalone = "papers/model.ink.md"
        let nbA = "papers/A.ink.md"
        let nbB = "papers/B.ink.md"
        for nb in [nbStandalone, nbA, nbB] {
            svc.noteContentsByPath[nb] = """
            ---
            type: ink-notebook
            kind: pdf
            pdf: \(pdf)
            ---
            """
        }
        let entries = [
            NativeVaultTreeEntry(path: pdf, name: "model.pdf", isDir: false),
            NativeVaultTreeEntry(path: nbStandalone, name: "model.ink.md", isDir: false),
            NativeVaultTreeEntry(path: nbA, name: "A.ink.md", isDir: false),
            NativeVaultTreeEntry(path: nbB, name: "B.ink.md", isDir: false),
        ]

        // Simulated durable server state: notebook -> page -> Set<strokeID>
        var serverStrokes: [String: [Int: Set<String>]] = [:]
        // Oracle: notebook -> page -> Set<strokeID> that MUST exist in (server ∪ pending)
        var oracleMustSurvive: [String: [Int: Set<String>]] = [:]
        var offlineNotebooks: Set<String> = []

        svc.savePageHook = { notebookPath, page, pageResult in
            if offlineNotebooks.contains(notebookPath) {
                throw NativeNotesError.serverError(statusCode: 503, message: "\(notebookPath) offline")
            }
            var pages = serverStrokes[notebookPath] ?? [:]
            var current = pages[page] ?? []
            if pageResult.seedComplete {
                current.subtract(pageResult.deletedStrokeIds)
            }
            current.formUnion(pageResult.strokes.map(\.id))
            pages[page] = current
            serverStrokes[notebookPath] = pages
        }

        func assertInvariants(_ step: String) {
            XCTAssertFalse(pendingStore.isSavingAny, "[\(step)] saving ref-counts must drain to 0")
            for (nb, pages) in oracleMustSurvive {
                let nbKey = NativePendingPdfSessionKey(serverID: profile.id, hostID: nil, vaultID: "v1", pdfPath: pdf, notebookPath: nb)
                let nilKey = NativePendingPdfSessionKey(serverID: profile.id, hostID: nil, vaultID: "v1", pdfPath: pdf, notebookPath: nil)
                for (page, requiredIDs) in pages {
                    var actual = serverStrokes[nb]?[page] ?? []
                    if let pendingPage = pendingStore.session(for: nbKey)?.unsavedPages.first(where: { $0.page == page }) {
                        actual.formUnion(pendingPage.strokes.map(\.id))
                    }
                    if nb == nbStandalone,
                       let nilPage = pendingStore.session(for: nilKey)?.unsavedPages.first(where: { $0.page == page }) {
                        actual.formUnion(nilPage.strokes.map(\.id))
                    }
                    XCTAssertTrue(
                        requiredIDs.isSubset(of: actual),
                        "[\(step)] Lost strokes on \(nb) p.\(page): expected \(requiredIDs), actual \(actual)"
                    )
                }
            }
            // Strict notebook A vs B isolation: no A stroke ever in B, no B stroke ever in A
            let aAllServer = (serverStrokes[nbA]?.values.flatMap { $0 } ?? [])
            let bAllServer = (serverStrokes[nbB]?.values.flatMap { $0 } ?? [])
            let keyA = NativePendingPdfSessionKey(serverID: profile.id, hostID: nil, vaultID: "v1", pdfPath: pdf, notebookPath: nbA)
            let keyB = NativePendingPdfSessionKey(serverID: profile.id, hostID: nil, vaultID: "v1", pdfPath: pdf, notebookPath: nbB)
            let aAllPending = pendingStore.session(for: keyA)?.unsavedPages.flatMap { $0.strokes.map(\.id) } ?? []
            let bAllPending = pendingStore.session(for: keyB)?.unsavedPages.flatMap { $0.strokes.map(\.id) } ?? []
            XCTAssertTrue(Set(aAllServer + aAllPending).allSatisfy { !$0.hasPrefix("B_") }, "[\(step)] B stroke leaked into A")
            XCTAssertTrue(Set(bAllServer + bAllPending).allSatisfy { !$0.hasPrefix("A_") }, "[\(step)] A stroke leaked into B")
        }

        // Step 1: Standalone offline before companion resolves -> stored under nil
        svc.createCompanionError = NativeNotesError.serverError(statusCode: 503, message: "Offline")
        _ = await store.saveDirectPdfSessionResult(
            profile: profile, vaultID: "v1", hostID: nil,
            pdfPath: pdf, notebookPath: nil, entries: [],
            pages: [NativePdfInkPageResult(page: 1, widthPt: 612, heightPt: 792, strokes: [makeTestStroke(id: "S_1")])]
        )
        oracleMustSurvive[nbStandalone, default: [:]][1, default: []].insert("S_1")
        assertInvariants("step1_standalone_nil_offline")

        // Step 2: Notebook A offline fails on p.1, Notebook B online saves on p.1
        svc.createCompanionError = nil
        offlineNotebooks = [nbA, nbStandalone]
        _ = await store.saveDirectPdfSessionResult(
            profile: profile, vaultID: "v1", hostID: nil,
            pdfPath: pdf, notebookPath: nbA, entries: entries,
            pages: [NativePdfInkPageResult(page: 1, widthPt: 612, heightPt: 792, strokes: [makeTestStroke(id: "A_1")])]
        )
        oracleMustSurvive[nbA, default: [:]][1, default: []].insert("A_1")
        _ = await store.saveDirectPdfSessionResult(
            profile: profile, vaultID: "v1", hostID: nil,
            pdfPath: pdf, notebookPath: nbB, entries: entries,
            pages: [NativePdfInkPageResult(page: 1, widthPt: 612, heightPt: 792, strokes: [makeTestStroke(id: "B_1")])]
        )
        oracleMustSurvive[nbB, default: [:]][1, default: []].insert("B_1")
        assertInvariants("step2_A_offline_B_online")

        // Step 3: Standalone companion itself edited offline -> newer edit S_2 alongside older nil S_1!
        _ = await store.saveDirectPdfSessionResult(
            profile: profile, vaultID: "v1", hostID: nil,
            pdfPath: pdf, notebookPath: nbStandalone, entries: entries,
            pages: [NativePdfInkPageResult(page: 1, widthPt: 612, heightPt: 792, strokes: [makeTestStroke(id: "S_2")])]
        )
        oracleMustSurvive[nbStandalone, default: [:]][1, default: []].insert("S_2")
        assertInvariants("step3_standalone_nb_offline_with_older_nil")

        // Step 4: Standalone lookup fails (verifiedNotebookPath == nil), unseeded edit S_3 arrives online ->
        //         MUST combine S_1 + S_2 + S_3 additively and save all three!
        offlineNotebooks = [nbA]
        _ = await store.saveDirectPdfSessionResult(
            profile: profile, vaultID: "v1", hostID: nil,
            pdfPath: pdf, notebookPath: nil, entries: entries,
            pages: [NativePdfInkPageResult(page: 1, widthPt: 612, heightPt: 792, strokes: [makeTestStroke(id: "S_3")])],
            adoptUnresolvedStandalone: true,
            seededPageSequences: [:]
        )
        oracleMustSurvive[nbStandalone, default: [:]][1, default: []].insert("S_3")
        assertInvariants("step4_unseeded_standalone_recovers_all_three")
        XCTAssertEqual(serverStrokes[nbStandalone]?[1], Set(["S_1", "S_2", "S_3"]))

        // Step 5: Reopen A seeded, erase A_1 and draw A_2, save online -> A_1 erased, A_2 saved, A pending cleared!
        let ctxA = pendingStore.openContext(
            serverID: profile.id, hostID: nil, vaultID: "v1",
            pdfPath: pdf, verifiedNotebookPath: nbA, isStandaloneLaunch: false
        )
        XCTAssertEqual(ctxA.seedPages.first?.strokes.map(\.id), ["A_1"])
        offlineNotebooks.removeAll()
        _ = await store.saveDirectPdfSessionResult(
            profile: profile, vaultID: "v1", hostID: nil,
            pdfPath: pdf, notebookPath: nbA, entries: entries,
            pages: [NativePdfInkPageResult(page: 1, widthPt: 612, heightPt: 792, seedComplete: true, strokes: [makeTestStroke(id: "A_2")], deletedStrokeIds: ["A_1"])],
            seededPageSequences: ctxA.seededPageSequences
        )
        oracleMustSurvive[nbA]?[1]?.remove("A_1")
        oracleMustSurvive[nbA, default: [:]][1, default: []].insert("A_2")
        assertInvariants("step5_A_seeded_erase_and_save")
        XCTAssertTrue(pendingStore.isEmpty)

        // Step 6: Overlapping saves on B (offline -> online) preserve B_2 and B_3 cleanly
        offlineNotebooks = [nbB]
        let ov1 = Task { @MainActor in
            await store.saveDirectPdfSessionResult(
                profile: profile, vaultID: "v1", hostID: nil,
                pdfPath: pdf, notebookPath: nbB, entries: entries,
                pages: [NativePdfInkPageResult(page: 2, widthPt: 612, heightPt: 792, strokes: [makeTestStroke(id: "B_2")])]
            )
        }
        let ov2 = Task { @MainActor in
            await store.saveDirectPdfSessionResult(
                profile: profile, vaultID: "v1", hostID: nil,
                pdfPath: pdf, notebookPath: nbB, entries: entries,
                pages: [NativePdfInkPageResult(page: 2, widthPt: 612, heightPt: 792, strokes: [makeTestStroke(id: "B_3")])]
            )
        }
        _ = await ov1.value
        _ = await ov2.value
        oracleMustSurvive[nbB, default: [:]][2, default: []].formUnion(["B_2", "B_3"])
        assertInvariants("step6_B_overlapping_offline")

        // Step 7: Security wipe (server switch) clears pendingStore, companion cache, and openContext
        tabStore.handleServerSwitched()
        XCTAssertTrue(pendingStore.isEmpty)
        XCTAssertFalse(pendingStore.isSavingAny)
        XCTAssertTrue(
            pendingStore.openContext(
                serverID: profile.id, hostID: nil, vaultID: "v1",
                pdfPath: pdf, verifiedNotebookPath: nil, isStandaloneLaunch: true
            ).seedPages.isEmpty
        )
    }

    // MARK: - 11. Round-5 Rework Regression Tests (Deferred PDF Launch Supersession Guard)

    func testPdfLaunchGuardSupersessionAndValidity() {
        let serverA = UUID()
        let serverB = UUID()
        let token = NativePdfLaunchToken(
            launchGeneration: 7,
            securityGeneration: 3,
            profileID: serverA,
            profileURLString: "https://server-a.example.com",
            vaultID: "v1",
            hostID: "h1"
        )

        // 1. Not superseded when nothing changed
        XCTAssertEqual(
            NativePdfLaunchGuard.evaluate(
                captured: token,
                currentLaunchGeneration: 7,
                currentSecurityGeneration: 3,
                currentProfileID: serverA,
                currentProfileURLString: "https://server-a.example.com",
                currentVaultID: "v1",
                currentHostID: "h1",
                isLocked: false,
                hasActiveCanvas: false
            ),
            .proceed
        )

        // 2. Superseded by a newer file open / Reopen PDF / onDisappear
        XCTAssertEqual(
            NativePdfLaunchGuard.evaluate(
                captured: token,
                currentLaunchGeneration: 8,
                currentSecurityGeneration: 3,
                currentProfileID: serverA,
                currentProfileURLString: "https://server-a.example.com",
                currentVaultID: "v1",
                currentHostID: "h1",
                isLocked: false,
                hasActiveCanvas: false
            ),
            .supersededByNewerAction
        )

        // 3. Superseded by security wipe (App Lock / logout / server switch / URL edit / server delete)
        XCTAssertEqual(
            NativePdfLaunchGuard.evaluate(
                captured: token,
                currentLaunchGeneration: 7,
                currentSecurityGeneration: 4,
                currentProfileID: serverA,
                currentProfileURLString: "https://server-a.example.com",
                currentVaultID: "v1",
                currentHostID: "h1",
                isLocked: false,
                hasActiveCanvas: false
            ),
            .supersededBySecurityWipe
        )

        // 4. Superseded by profile ID change (server switch) or URL edit or vault/host change
        XCTAssertEqual(
            NativePdfLaunchGuard.evaluate(
                captured: token,
                currentLaunchGeneration: 7,
                currentSecurityGeneration: 3,
                currentProfileID: serverB,
                currentProfileURLString: "https://server-a.example.com",
                currentVaultID: "v1",
                currentHostID: "h1",
                isLocked: false,
                hasActiveCanvas: false
            ),
            .supersededByProfileOrScopeChange
        )
        XCTAssertEqual(
            NativePdfLaunchGuard.evaluate(
                captured: token,
                currentLaunchGeneration: 7,
                currentSecurityGeneration: 3,
                currentProfileID: serverA,
                currentProfileURLString: "https://server-a-edited.example.com",
                currentVaultID: "v1",
                currentHostID: "h1",
                isLocked: false,
                hasActiveCanvas: false
            ),
            .supersededByProfileOrScopeChange
        )
        XCTAssertEqual(
            NativePdfLaunchGuard.evaluate(
                captured: token,
                currentLaunchGeneration: 7,
                currentSecurityGeneration: 3,
                currentProfileID: serverA,
                currentProfileURLString: "https://server-a.example.com",
                currentVaultID: "v2",
                currentHostID: "h1",
                isLocked: false,
                hasActiveCanvas: false
            ),
            .supersededByProfileOrScopeChange
        )

        // 5. Blocked by App Lock and never cancels an already-open PDF canvas
        XCTAssertEqual(
            NativePdfLaunchGuard.evaluate(
                captured: token,
                currentLaunchGeneration: 7,
                currentSecurityGeneration: 3,
                currentProfileID: serverA,
                currentProfileURLString: "https://server-a.example.com",
                currentVaultID: "v1",
                currentHostID: "h1",
                isLocked: true,
                hasActiveCanvas: false
            ),
            .blockedByAppLock
        )
        XCTAssertEqual(
            NativePdfLaunchGuard.evaluate(
                captured: token,
                currentLaunchGeneration: 7,
                currentSecurityGeneration: 3,
                currentProfileID: serverA,
                currentProfileURLString: "https://server-a.example.com",
                currentVaultID: "v1",
                currentHostID: "h1",
                isLocked: false,
                hasActiveCanvas: true
            ),
            .blockedByActiveCanvas
        )
    }
}
