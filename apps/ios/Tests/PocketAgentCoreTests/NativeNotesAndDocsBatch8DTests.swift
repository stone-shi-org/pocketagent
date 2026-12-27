import Foundation
import XCTest
@testable import PocketAgentCore

final class NativeNotesAndDocsBatch8DTests: XCTestCase {
    private let sampleProfile = try! ServerProfile(
        id: UUID(uuidString: "11111111-2222-3333-4444-555555555555")!,
        name: "Test Server",
        urlString: "https://pocket.example.com",
        kind: .standalone
    )

    // MARK: - 1. `.obsidian/` Write Refusal & Markdown Formatting / Wikilink Autocomplete

    func testObsidianWriteRefusalAcrossEditorAnnotationsAndDocs() async {
        let forbiddenPaths = [
            ".obsidian/app.json",
            ".obsidian/workspace.md",
            ".OBSIDIAN/daily.md",
            "folder/.obsidian/notes.md",
            "../.obsidian/escape.md",
            ".obsidian\\app.md",
            ".git/HEAD.md",
            ".annotations/note.md.json",
            "/etc/passwd.md",
            "notes/../../secret.md",
            "image.png",
        ]

        for badPath in forbiddenPaths {
            XCTAssertNil(
                NativeNoteEditorRequestBuilder.saveNoteRequest(
                    baseURLString: sampleProfile.urlString,
                    hostID: nil,
                    vaultID: "vault1",
                    path: badPath,
                    content: "# Should never save",
                    baseVersion: "abcdef1234567890",
                    cookieHeader: "pocketagent_sid=ok"
                ),
                "Expected saveNoteRequest to refuse path: \(badPath)"
            )
            XCTAssertNil(
                NativeAnnotationsRequestBuilder.listForNoteRequest(
                    baseURLString: sampleProfile.urlString,
                    hostID: nil,
                    vaultID: "vault1",
                    path: badPath,
                    cookieHeader: "pocketagent_sid=ok"
                ),
                "Expected annotations list request to refuse path: \(badPath)"
            )
        }

        // Editor store refuses entering edit mode for `.obsidian/` notes.
        let mockService = MockNoteEditorService()
        let store = await MainActor.run { NativeNoteEditorStore(service: mockService) }
        let forbiddenDoc = NativeNoteDocument(
            vaultID: "vault1",
            path: ".obsidian/config.md",
            content: "# Secret",
            version: "abcdef1234567890"
        )
        let entered = await MainActor.run { store.beginEditing(document: forbiddenDoc) }
        XCTAssertFalse(entered)
        let isEditing = await MainActor.run { store.isEditing }
        XCTAssertFalse(isEditing)

        // Direct client saveNote returns `.forbiddenPath` without hitting HTTP transport.
        let transport = RecordingHTTPTransport()
        let client = NativeNoteEditorClient(transport: transport, cookieProvider: StaticCookieProvider("pocketagent_sid=ok"))
        let outcome = await client.saveNote(
            profile: sampleProfile,
            vaultID: "vault1",
            path: ".obsidian/note.md",
            content: "nope",
            baseVersion: "abcdef1234567890",
            hostID: nil
        )
        XCTAssertEqual(outcome, .forbiddenPath(".obsidian/note.md"))
        let requestCount = transport.recordedRequests.count
        XCTAssertEqual(requestCount, 0)
    }

    func testMarkdownToolbarFormattingAndWikilinkAutocompleteExcludesObsidian() {
        // Heading toggle
        let h2 = NativeMarkdownEditorFormatter.apply(
            .heading(2),
            to: "Intro",
            selectionLocationUTF16: 5,
            selectionLengthUTF16: 0
        )
        XCTAssertEqual(h2.text, "## Intro")

        // Task checkbox
        let task = NativeMarkdownEditorFormatter.apply(
            .taskCheckbox,
            to: "Ship PA-402",
            selectionLocationUTF16: 0,
            selectionLengthUTF16: 0
        )
        XCTAssertEqual(task.text, "- [ ] Ship PA-402")

        // Code fence
        let fenced = NativeMarkdownEditorFormatter.apply(
            .codeFence(language: "swift"),
            to: "let x = 1",
            selectionLocationUTF16: 0,
            selectionLengthUTF16: 9
        )
        XCTAssertTrue(fenced.text.contains("```swift\nlet x = 1\n```"))

        // Wikilink autocomplete token & suggestions
        let draft = "See [[att"
        let token = NativeMarkdownEditorFormatter.activeWikilinkToken(in: draft, cursorUTF16: draft.utf16.count)
        XCTAssertEqual(token?.query, "att")

        let entries = [
            NativeVaultTreeEntry(path: ".obsidian/attention.md", isDir: false),
            NativeVaultTreeEntry(path: "ml/attention.md", isDir: false),
            NativeVaultTreeEntry(path: "systems/attention.md", isDir: false),
            NativeVaultTreeEntry(path: "ml/transformers.md", isDir: false),
        ]
        let aliases = ["ml/transformers.md": ["Attention Is All You Need"]]
        let suggestions = NativeMarkdownEditorFormatter.wikilinkSuggestions(
            query: "att",
            entries: entries,
            aliasesByPath: aliases
        )
        XCTAssertFalse(suggestions.contains(where: { $0.path.contains(".obsidian") }))
        XCTAssertEqual(suggestions.count, 3)
        // Duplicate basenames disambiguate with relative path without `.md`.
        XCTAssertTrue(suggestions.contains(where: { $0.insertTarget == "ml/attention" }))
        XCTAssertTrue(suggestions.contains(where: { $0.insertTarget == "systems/attention" }))

        if let token, let picked = suggestions.first(where: { $0.path == "ml/attention.md" }) {
            let completed = NativeMarkdownEditorFormatter.completeWikilink(
                suggestion: picked,
                token: token,
                in: draft
            )
            XCTAssertEqual(completed.text, "See [[ml/attention]]")
        } else {
            XCTFail("Expected token and suggestion")
        }
    }

    // MARK: - 2. `baseVersion` HTTP 409 Conflict Handling (Never Silently Overwrite)

    func testNoteEditorParks409ConflictAndRequiresExplicitResolution() async {
        let transport = RecordingHTTPTransport()
        // 1st call: PUT /note returns 409 version_conflict
        transport.enqueue(
            status: 409,
            json: """
            {
              "error": {
                "code": "version_conflict",
                "message": "Note changed on disk since you read it.",
                "conflict": {
                  "currentVersion": "server_v2_sha256_9999",
                  "actor": "external",
                  "actorLabel": "Obsidian Desktop"
                }
              }
            }
            """
        )
        // 2nd call: best-effort GET /note fetches latest server content for compare view
        transport.enqueue(
            status: 200,
            json: """
            {
              "path": "notes/plan.md",
              "name": "plan.md",
              "content": "# Server Version\\nUpdated by desktop",
              "version": "server_v2_sha256_9999",
              "size": 36,
              "mtimeMs": 1735300000000
            }
            """
        )
        // 3rd call: confirmed PUT /note with refreshed baseVersion succeeds
        transport.enqueue(
            status: 200,
            json: """
            {
              "ok": true,
              "path": "notes/plan.md",
              "version": "merged_v3_sha256_1111",
              "size": 30,
              "mtimeMs": 1735300005000
            }
            """
        )

        let client = NativeNoteEditorClient(
            transport: transport,
            cookieProvider: StaticCookieProvider("pocketagent_sid=ok")
        )
        let store = await MainActor.run { NativeNoteEditorStore(service: client) }

        let initialDoc = NativeNoteDocument(
            vaultID: "v1",
            path: "notes/plan.md",
            content: "# Original",
            version: "client_v1_sha256_0000"
        )
        let began = await MainActor.run { store.beginEditing(document: initialDoc) }
        XCTAssertTrue(began)

        await MainActor.run {
            store.draftText = "# Local Phone Edit"
        }

        let firstOutcome = await store.save(profile: sampleProfile)
        guard case .versionConflict(let conflict) = firstOutcome else {
            return XCTFail("Expected versionConflict, got \(firstOutcome)")
        }
        XCTAssertEqual(conflict.currentVersion, "server_v2_sha256_9999")
        XCTAssertEqual(conflict.actorLabel, "Obsidian Desktop")

        // Verify conflict is parked and local draft was NOT silently clobbered.
        let parked = await MainActor.run { store.parkedConflict }
        XCTAssertEqual(parked?.serverContent, "# Server Version\nUpdated by desktop")
        XCTAssertEqual(parked?.resolvedServerVersion, "server_v2_sha256_9999")
        let draftAfterConflict = await MainActor.run { store.draftText }
        XCTAssertEqual(draftAfterConflict, "# Local Phone Edit")

        // Subsequent plain save MUST be refused while conflict is parked.
        let blockedSave = await store.save(profile: sampleProfile)
        guard case .failed = blockedSave else {
            return XCTFail("Expected plain save to be blocked while conflict is parked")
        }

        // Calling resolveConflictKeepMine with explicitConfirmation == false MUST fail.
        let unconfirmed = await store.resolveConflictKeepMine(profile: sampleProfile, explicitConfirmation: false)
        guard case .failed = unconfirmed else {
            return XCTFail("Expected unconfirmed conflict overwrite to be refused")
        }

        // Explicit confirmation uses refreshed `server_v2_sha256_9999` as `baseVersion` and persists cleanly.
        let confirmed = await store.resolveConflictKeepMine(profile: sampleProfile, explicitConfirmation: true)
        guard case .saved(let savedPath, let newVersion, _, _, _) = confirmed else {
            return XCTFail("Expected saved outcome after explicit confirmation, got \(confirmed)")
        }
        XCTAssertEqual(savedPath, "notes/plan.md")
        XCTAssertEqual(newVersion, "merged_v3_sha256_1111")
        let parkedAfterResolve = await MainActor.run { store.parkedConflict }
        XCTAssertNil(parkedAfterResolve)

        // Verify the third request actually sent `baseVersion: "server_v2_sha256_9999"`.
        let thirdBody = transport.recordedRequests.last?.httpBody
            .flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
        XCTAssertEqual(thirdBody?["baseVersion"] as? String, "server_v2_sha256_9999")
    }

    // MARK: - 3. Annotation Sidecar Decoding & Read-Only Invalid Sidecar Guard

    func testAnnotationSidecarDecodingAndReadOnlyInvalidSidecarGuard() async throws {
        // Valid sidecar with highlight + remark + deleted tombstone (tombstone filtered out)
        let okJSON = """
        {
          "path": "ml/transformers.md",
          "version": "sidecar_v1_sha256",
          "state": "ok",
          "annotations": [
            {
              "id": "01JABCDEFGHJKMNPQRSTVWXYZ1",
              "kind": "highlight",
              "anchorType": "text",
              "color": "yellow",
              "calloutStyle": null,
              "displayMode": "popover",
              "matchAll": false,
              "title": null,
              "body": "",
              "quote": { "exact": "Attention is all you need", "prefix": "Paper: ", "suffix": "." },
              "startOffset": 7,
              "endOffset": 32,
              "headingAnchor": "intro",
              "targetRef": null,
              "source": "user",
              "createdAt": "2026-12-27T10:00:00Z",
              "updatedAt": "2026-12-27T10:00:00Z"
            },
            {
              "id": "01JABCDEFGHJKMNPQRSTVWXYZ2",
              "kind": "callout",
              "anchorType": "text",
              "color": "blue",
              "calloutStyle": "definition",
              "displayMode": "inline",
              "matchAll": false,
              "title": "Scaled Dot-Product",
              "body": "Divides by sqrt(d_k) to prevent softmax saturation.",
              "quote": { "exact": "sqrt(d_k)", "prefix": "", "suffix": "" },
              "startOffset": 100,
              "endOffset": 109,
              "headingAnchor": null,
              "targetRef": null,
              "source": "user",
              "createdAt": "2026-12-27T10:01:00Z",
              "updatedAt": "2026-12-27T10:01:00Z"
            },
            {
              "id": "01JABCDEFGHJKMNPQRSTVWXYZ3",
              "kind": "highlight",
              "anchorType": "text",
              "color": "pink",
              "body": "",
              "quote": { "exact": "deleted one", "prefix": "", "suffix": "" },
              "deleted": true
            }
          ]
        }
        """.data(using: .utf8)!

        let decoded = try NativeAnnotationsDecoder.decodeListResponse(from: okJSON)
        XCTAssertEqual(decoded.state, .ok)
        XCTAssertFalse(decoded.isReadOnly)
        XCTAssertEqual(decoded.annotations.count, 2)
        XCTAssertEqual(decoded.annotations[0].color, .yellow)
        XCTAssertEqual(decoded.annotations[1].calloutStyle, .definition)

        // Ask Vault AI formats quoted anchor cleanly without auto-sending.
        let prompt = NativeAnnotationsAskAIFormatter.formatQuotedPrompt(
            noteTitle: "Transformers",
            notePath: "ml/transformers.md",
            annotation: decoded.annotations[1]
        )
        XCTAssertTrue(prompt.contains("> sqrt(d_k)"))
        XCTAssertTrue(prompt.contains("Divides by sqrt(d_k)"))

        // Invalid sidecar state MUST lock the store read-only and refuse create/update/delete
        // without issuing any network writes!
        let transport = RecordingHTTPTransport()
        transport.enqueue(
            status: 200,
            json: """
            {
              "path": "ml/transformers.md",
              "version": null,
              "state": "invalid",
              "error": "Sidecar JSON schema version 99 is newer than supported.",
              "annotations": []
            }
            """
        )

        let client = NativeAnnotationsClient(
            transport: transport,
            cookieProvider: StaticCookieProvider("pocketagent_sid=ok")
        )
        let store = await MainActor.run { NativeAnnotationsStore(service: client) }
        await store.load(profile: sampleProfile, vaultID: "v1", path: "ml/transformers.md", hostID: nil)

        let isReadOnly = await MainActor.run { store.isSidecarReadOnly }
        let canMutate = await MainActor.run { store.canMutateAnnotations }
        XCTAssertTrue(isReadOnly)
        XCTAssertFalse(canMutate)

        let createOutcome = await store.createAnnotation(
            draft: NativeAnnotationDraft(kind: .highlight, color: .yellow, quoteExact: "Attention"),
            profile: sampleProfile
        )
        guard case .readOnlyInvalidSidecar = createOutcome else {
            return XCTFail("Expected readOnlyInvalidSidecar refusal, got \(createOutcome)")
        }
        // Only the initial GET request should have fired; zero POST/PATCH/DELETE!
        XCTAssertEqual(transport.recordedRequests.count, 1)
    }

    // MARK: - 4. Knowledge Studio Import Triage Batch State Transitions

    func testImportTriageBatchStateTransitionsAndRefusals() async {
        // Rule 1: chosenCategory == "skip" cannot be combined with status == .approved
        XCTAssertNotNil(
            NativeImportTriageTransitionValidator.validateBatchPatch(
                NativeImportBatchPatch(ids: ["i1"], status: .approved, chosenCategory: "skip")
            )
        )
        // Rule 2: restore == true can only transition to .pending
        XCTAssertNotNil(
            NativeImportTriageTransitionValidator.validateBatchPatch(
                NativeImportBatchPatch(ids: ["i1"], status: .approved, restore: true)
            )
        )
        XCTAssertNil(
            NativeImportTriageTransitionValidator.validateBatchPatch(
                NativeImportBatchPatch(ids: ["i1"], status: .pending, restore: true)
            )
        )

        // Rule 3: already_imported, deleted_upstream, and content_purged without restore are refused
        let importedItem = NativeVaultImportItem(id: "imp1", vaultId: "v1", sourceId: "rss", title: "Already Landed", status: .imported)
        let deletedItem = NativeVaultImportItem(id: "del1", vaultId: "v1", sourceId: "rss", title: "Deleted", status: .deletedUpstream)
        let purgedSkipped = NativeVaultImportItem(id: "skp1", vaultId: "v1", sourceId: "rss", title: "Purged", status: .skipped, hasRawHtml: false)
        let pendingItem = NativeVaultImportItem(id: "pnd1", vaultId: "v1", sourceId: "rss", title: "Fresh Clip", status: .pending, hasRawHtml: true)

        XCTAssertEqual(
            NativeImportTriageTransitionValidator.evaluateTransition(
                item: importedItem,
                patch: NativeImportBatchPatch(ids: ["imp1"], status: .approved)
            )?.reason,
            .alreadyImported
        )
        XCTAssertEqual(
            NativeImportTriageTransitionValidator.evaluateTransition(
                item: deletedItem,
                patch: NativeImportBatchPatch(ids: ["del1"], status: .approved)
            )?.reason,
            .deletedUpstream
        )
        XCTAssertEqual(
            NativeImportTriageTransitionValidator.evaluateTransition(
                item: purgedSkipped,
                patch: NativeImportBatchPatch(ids: ["skp1"], status: .approved)
            )?.reason,
            .contentPurged
        )
        // Restoring a purged skipped item back to pending IS allowed!
        XCTAssertNil(
            NativeImportTriageTransitionValidator.evaluateTransition(
                item: purgedSkipped,
                patch: NativeImportBatchPatch(ids: ["skp1"], status: .pending, restore: true)
            )
        )
        XCTAssertNil(
            NativeImportTriageTransitionValidator.evaluateTransition(
                item: pendingItem,
                patch: NativeImportBatchPatch(ids: ["pnd1"], status: .approved, chosenCategory: "systems")
            )
        )

        // End-to-end store batch update + materialize job progress polling
        let transport = RecordingHTTPTransport()
        // 1: GET /imports
        transport.enqueue(
            status: 200,
            json: """
            {
              "vaultId": "v1",
              "total": 2,
              "limit": 100,
              "offset": 0,
              "hasMore": false,
              "items": [
                {
                  "id": "pnd1",
                  "vaultId": "v1",
                  "sourceId": "zhihu",
                  "title": "Distributed Consensus",
                  "status": "pending",
                  "hasRawHtml": true
                },
                {
                  "id": "imp1",
                  "vaultId": "v1",
                  "sourceId": "zhihu",
                  "title": "Already Imported",
                  "status": "imported",
                  "hasRawHtml": true
                }
              ],
              "byStatus": { "pending": 1, "approved": 0, "imported": 1, "skipped": 0, "deleted_upstream": 0 },
              "byCollection": {},
              "byCategory": { "systems": 1 },
              "cursors": []
            }
            """
        )
        // 2: PATCH /imports/batch (only pnd1 sent; imp1 refused locally)
        transport.enqueue(
            status: 200,
            json: """
            {
              "ok": true,
              "vaultId": "v1",
              "updatedCount": 1,
              "updated": ["pnd1"],
              "refused": []
            }
            """
        )
        // 3: POST /imports/materialize
        transport.enqueue(
            status: 202,
            json: """
            {
              "ok": true,
              "vaultId": "v1",
              "jobId": "job_42",
              "total": 1,
              "status": "running"
            }
            """
        )
        // 4: GET /imports/jobs/job_42 -> completed
        transport.enqueue(
            status: 200,
            json: """
            {
              "jobId": "job_42",
              "vaultId": "v1",
              "status": "completed",
              "total": 1,
              "processed": 1,
              "succeeded": 1,
              "failed": 0,
              "downloadedImages": 0,
              "reusedImages": 0,
              "missingImages": 0,
              "landedPaths": ["systems/distributed-consensus.md"],
              "errors": [],
              "commitShas": ["abc1234"]
            }
            """
        )
        // 5: Refresh GET /imports after completion
        transport.enqueue(
            status: 200,
            json: """
            {
              "vaultId": "v1",
              "total": 0,
              "limit": 100,
              "offset": 0,
              "hasMore": false,
              "items": [],
              "byStatus": { "pending": 0, "approved": 0, "imported": 2, "skipped": 0, "deleted_upstream": 0 },
              "byCollection": {},
              "byCategory": {},
              "cursors": []
            }
            """
        )

        let client = NativeImportTriageClient(
            transport: transport,
            cookieProvider: StaticCookieProvider("pocketagent_sid=ok")
        )
        let store = await MainActor.run {
            NativeImportTriageStore(service: client, pollIntervalNanoseconds: 5_000_000)
        }
        await store.load(profile: sampleProfile, vaultID: "v1", vaultName: "Knowledge", hostID: nil)

        let batchResult = await store.applyBatch(
            patch: NativeImportBatchPatch(ids: ["pnd1", "imp1"], status: .approved, chosenCategory: "systems"),
            profile: sampleProfile
        )
        XCTAssertEqual(batchResult?.updatedCount, 1)
        XCTAssertEqual(batchResult?.refused.first?.id, "imp1")
        XCTAssertEqual(batchResult?.refused.first?.reason, .alreadyImported)

        let countsAfterApprove = await MainActor.run { store.statusCounts }
        XCTAssertEqual(countsAfterApprove.pending, 0)
        XCTAssertEqual(countsAfterApprove.approved, 1)

        await store.startMaterialize(profile: sampleProfile)
        try? await Task.sleep(nanoseconds: 40_000_000)
        let job = await MainActor.run { store.activeJob }
        XCTAssertEqual(job?.status, .completed)
        XCTAssertEqual(job?.landedPaths, ["systems/distributed-consensus.md"])
    }

    // MARK: - 5. Document Workspace Path Sanitization & Quick Look Temp-Dir Wipe

    func testDocWorkspacePathSanitizationAndQuickLookRequestValidation() throws {
        // Unsafe paths MUST be rejected.
        let badPaths = [
            "",
            "   ",
            "/etc/passwd",
            "../secret.pdf",
            "docs/../../secret.pdf",
            "./report.pdf",
            "docs/./report.pdf",
            "docs\\report.pdf",
            ".obsidian/app.json",
            "sub/.obsidian/x.pdf",
            ".git/config",
            ".worktrees/branch/file.pdf",
            ".pocketagent/attachments/a.pdf",
            ".annotations/a.md.json",
            "bad\0null.pdf",
            "line\nbreak.pdf",
        ]
        for bad in badPaths {
            XCTAssertNil(
                NativeDocWorkspacePathPolicy.sanitizeRelativePath(bad),
                "Expected doc-workspace path sanitizer to reject: \(bad)"
            )
            XCTAssertNil(
                NativeDocWorkspacesRequestBuilder.buildQuickLookRequest(
                    baseURLString: sampleProfile.urlString,
                    hostID: nil,
                    workspaceID: "ws1",
                    path: bad
                )
            )
        }

        // Valid paths construct same-origin QuickLookRequests with appropriate Apple Pencil Markup flags.
        let pdfQL = NativeDocWorkspacesRequestBuilder.buildQuickLookRequest(
            baseURLString: sampleProfile.urlString,
            hostID: "dev01",
            workspaceID: "ws1",
            path: "Q4 Reports/Budget 2026.pdf"
        )
        XCTAssertNotNil(pdfQL)
        XCTAssertEqual(pdfQL?.mimeType, "application/pdf")
        XCTAssertEqual(pdfQL?.allowMarkup, true)
        XCTAssertEqual(pdfQL?.effectiveAllowMarkup, true)
        XCTAssertTrue(pdfQL?.url.hasPrefix("https://pocket.example.com/h/dev01/api/doc-workspaces/ws1/files/download?") == true)

        let xlsxQL = NativeDocWorkspacesRequestBuilder.buildQuickLookRequest(
            baseURLString: sampleProfile.urlString,
            hostID: nil,
            workspaceID: "ws1",
            path: "sheets/model.xlsx"
        )
        XCTAssertNotNil(xlsxQL)
        XCTAssertEqual(xlsxQL?.mimeType, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
        XCTAssertEqual(xlsxQL?.allowMarkup, false)
        XCTAssertEqual(xlsxQL?.effectiveAllowMarkup, false)

        // Verify per-preview temp-dir wipe on dismiss / App Lock.
        let tempBase = FileManager.default.temporaryDirectory
            .appendingPathComponent("pa-docws-ql-test-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: tempBase) }
        let staging = QuickLookTempStaging(baseDirectoryURL: tempBase)
        let staged = try staging.stage(
            data: Data("%PDF-1.4\n".utf8),
            filename: "Budget 2026.pdf",
            mimeType: "application/pdf"
        )
        XCTAssertTrue(FileManager.default.fileExists(atPath: staged.fileURL.path))
        staging.cleanup(directoryURL: staged.directoryURL)
        XCTAssertFalse(FileManager.default.fileExists(atPath: staged.directoryURL.path))
    }

    // MARK: - 6. App Lock Immediate Memory Wipe Across All Batch 8D Stores

    func testAppLockImmediatelyWipesAllBatch8DStoresAndRefusesMutations() async {
        // Verify AppLockPolicy gates every Batch 8D entry point.
        XCTAssertTrue(AppLockPolicy.allowsNoteEditorPresentation(isLocked: false))
        XCTAssertFalse(AppLockPolicy.allowsNoteEditorPresentation(isLocked: true))
        XCTAssertFalse(AppLockPolicy.allowsNoteEditorMutation(isLocked: true))
        XCTAssertFalse(AppLockPolicy.allowsAnnotationsPresentation(isLocked: true))
        XCTAssertFalse(AppLockPolicy.allowsAnnotationsMutation(isLocked: true))
        XCTAssertFalse(AppLockPolicy.allowsImportTriagePresentation(isLocked: true))
        XCTAssertFalse(AppLockPolicy.allowsImportTriageMutation(isLocked: true))
        XCTAssertFalse(AppLockPolicy.allowsDocWorkspacesPresentation(isLocked: true))
        XCTAssertFalse(AppLockPolicy.allowsDocWorkspacesNetworkActivity(isLocked: true))

        // Populate all 4 stores, then engage App Lock and confirm immediate memory wipe.
        let editorStore = await MainActor.run { NativeNoteEditorStore(service: MockNoteEditorService()) }
        let doc = NativeNoteDocument(
            vaultID: "v1",
            path: "notes/secret.md",
            content: "Top secret draft",
            version: "abcdef1234567890"
        )
        _ = await MainActor.run { editorStore.beginEditing(document: doc) }
        await MainActor.run { editorStore.draftText = "Modified top secret draft" }

        let annTransport = RecordingHTTPTransport()
        annTransport.enqueue(
            status: 200,
            json: """
            {
              "path": "notes/secret.md",
              "version": "ann_v1_12345678",
              "state": "ok",
              "annotations": [
                {
                  "id": "01JABCDEFGHJKMNPQRSTVWXYZ9",
                  "kind": "remark",
                  "color": "yellow",
                  "body": "Private thought",
                  "quote": { "exact": "Top secret", "prefix": "", "suffix": "" }
                }
              ]
            }
            """
        )
        let annStore = await MainActor.run {
            NativeAnnotationsStore(
                service: NativeAnnotationsClient(
                    transport: annTransport,
                    cookieProvider: StaticCookieProvider("pocketagent_sid=ok")
                )
            )
        }
        await annStore.load(profile: sampleProfile, vaultID: "v1", path: "notes/secret.md", hostID: nil)

        let importTransport = RecordingHTTPTransport()
        importTransport.enqueue(
            status: 200,
            json: """
            {
              "vaultId": "v1",
              "total": 1,
              "limit": 100,
              "offset": 0,
              "hasMore": false,
              "items": [
                { "id": "item1", "vaultId": "v1", "sourceId": "s1", "title": "Private Clip", "status": "pending", "hasRawHtml": true }
              ],
              "byStatus": { "pending": 1, "approved": 0, "imported": 0, "skipped": 0, "deleted_upstream": 0 },
              "byCollection": {},
              "byCategory": {},
              "cursors": []
            }
            """
        )
        let triageStore = await MainActor.run {
            NativeImportTriageStore(
                service: NativeImportTriageClient(
                    transport: importTransport,
                    cookieProvider: StaticCookieProvider("pocketagent_sid=ok")
                )
            )
        }
        await triageStore.load(profile: sampleProfile, vaultID: "v1", vaultName: "V1", hostID: nil)

        let docsTransport = RecordingHTTPTransport()
        docsTransport.enqueue(
            status: 200,
            json: """
            {
              "workspaces": [
                { "id": "dw1", "name": "Board Deck", "path": "/docs/board", "kind": "documents", "indexEnabled": true, "autoApproveEdits": false },
                { "id": "nv1", "name": "Notes Vault", "path": "/notes", "kind": "notes", "indexEnabled": true, "autoApproveEdits": false }
              ]
            }
            """
        )
        let docsStore = await MainActor.run {
            NativeDocWorkspacesStore(
                service: NativeDocWorkspacesClient(
                    transport: docsTransport,
                    cookieProvider: StaticCookieProvider("pocketagent_sid=ok")
                )
            )
        }
        await docsStore.refreshWorkspaces(profile: sampleProfile, hostID: nil)
        // Notes vaults are filtered out of Document Workspaces list.
        let wsCountBeforeLock = await MainActor.run { docsStore.workspaces.count }
        XCTAssertEqual(wsCountBeforeLock, 1)

        // Engage App Lock -> EVERY store MUST wipe immediately!
        await MainActor.run {
            editorStore.setLocked(true)
            annStore.setLocked(true)
            triageStore.setLocked(true)
            docsStore.setLocked(true)
        }

        await MainActor.run {
            XCTAssertFalse(editorStore.isEditing)
            XCTAssertEqual(editorStore.draftText, "")
            XCTAssertEqual(editorStore.originalContent, "")
            XCTAssertNil(editorStore.notePath)

            XCTAssertTrue(annStore.annotations.isEmpty)
            XCTAssertNil(annStore.notePath)
            XCTAssertNil(annStore.sidecarVersion)

            XCTAssertTrue(triageStore.items.isEmpty)
            XCTAssertNil(triageStore.vaultID)
            XCTAssertEqual(triageStore.searchQuery, "")

            XCTAssertTrue(docsStore.workspaces.isEmpty)
            XCTAssertTrue(docsStore.allEntries.isEmpty)
            XCTAssertEqual(docsStore.searchQuery, "")
            XCTAssertNil(docsStore.activeInlinePreview)
        }

        // Mutations while locked MUST be denied.
        let lockedAnnOutcome = await annStore.createAnnotation(
            draft: NativeAnnotationDraft(kind: .highlight, quoteExact: "x"),
            profile: sampleProfile
        )
        XCTAssertEqual(lockedAnnOutcome, .deniedWhileLocked)
        let lockedSaveOutcome = await editorStore.save(profile: sampleProfile)
        guard case .failed = lockedSaveOutcome else {
            return XCTFail("Expected locked editor save to fail")
        }
    }
}

// MARK: - Test Doubles

private struct StaticCookieProvider: SessionCookieProvider {
    let header: String
    init(_ header: String) { self.header = header }
    func cookieHeader(for url: URL) async -> String? { header }
}

private final class RecordingHTTPTransport: HeadlessHTTPTransport, @unchecked Sendable {
    private let lock = NSLock()
    private var queue: [(status: Int, data: Data)] = []
    private var requests: [URLRequest] = []

    var recordedRequests: [URLRequest] {
        lock.withLock { requests }
    }

    func enqueue(status: Int, json: String) {
        lock.withLock {
            queue.append((status, Data(json.utf8)))
        }
    }

    func data(for request: URLRequest, originGuard: OriginGuard) async throws -> (Data, HTTPURLResponse) {
        let next: (Int, Data) = lock.withLock {
            requests.append(request)
            if queue.isEmpty {
                return (500, Data("{\"error\":{\"message\":\"No stubbed response\"}}".utf8))
            }
            return queue.removeFirst()
        }
        let url = request.url ?? URL(string: "https://pocket.example.com")!
        let http = HTTPURLResponse(url: url, statusCode: next.0, httpVersion: nil, headerFields: nil)!
        return (next.1, http)
    }

    func streamSSE(
        for request: URLRequest,
        originGuard: OriginGuard,
        maxBytes: Int,
        onLine: @Sendable (String) -> Bool
    ) async throws -> HTTPURLResponse {
        let url = request.url ?? URL(string: "https://pocket.example.com")!
        return HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!
    }
}

private struct MockNoteEditorService: NativeNoteEditorService {
    func saveNote(
        profile: ServerProfile,
        vaultID: String,
        path: String,
        content: String,
        baseVersion: String,
        hostID: String?
    ) async -> NativeNoteSaveOutcome {
        .saved(path: path, version: "new_version_12345678", size: content.utf8.count, mtimeMs: 1, unchanged: false)
    }

    func fetchLatestNote(
        profile: ServerProfile,
        vaultID: String,
        vaultName: String?,
        path: String,
        hostID: String?
    ) async throws -> NativeNoteDocument {
        NativeNoteDocument(vaultID: vaultID, path: path, content: "", version: "new_version_12345678")
    }
}
