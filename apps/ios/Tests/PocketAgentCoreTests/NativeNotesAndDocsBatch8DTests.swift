import Foundation
import XCTest
@testable import PocketAgentCore
#if canImport(UIKit)
import SwiftUI
import UIKit
@testable import PocketAgentUI
#endif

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
        guard case .saved(let snapshot) = confirmed else {
            return XCTFail("Expected saved outcome after explicit confirmation, got \(confirmed)")
        }
        XCTAssertEqual(snapshot.vaultID, "v1")
        XCTAssertNil(snapshot.hostID)
        XCTAssertEqual(snapshot.path, "notes/plan.md")
        XCTAssertEqual(snapshot.content, "# Local Phone Edit")
        XCTAssertEqual(snapshot.version, "merged_v3_sha256_1111")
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
        // Poll rather than sleep a fixed time: timer coalescing can delay the 5 ms job poll.
        let deadline = Date().addingTimeInterval(5)
        while await store.activeJob?.status != .completed, Date() < deadline {
            try? await Task.sleep(nanoseconds: 5_000_000)
        }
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

    // MARK: - 7. Round 1 & 2 Regression: Cross-Vault & Cross-Host Draft Isolation, Dirty Draft Preservation & Offline Cache Guard

    func testCrossVaultAndCrossHostDraftIsolationAndOfflineCacheGuard() async {
        let profile = sampleProfile
        // 1. Editor store matches strictly on (vaultID, hostID, path), clears CLEAN drafts on
        //    vault/host changes, and PRESERVES dirty drafts & parked 409 conflicts without loss.
        let editorStore = await MainActor.run { NativeNoteEditorStore(service: MockNoteEditorService()) }
        let vaultADoc = NativeNoteDocument(
            vaultID: "vaultA",
            vaultName: "Vault A",
            hostID: "host-1",
            path: "welcome.md",
            content: "# Vault A Original",
            version: "va_version_12345678"
        )
        let vaultBDocSamePath = NativeNoteDocument(
            vaultID: "vaultB",
            vaultName: "Vault B",
            hostID: "host-1",
            path: "welcome.md",
            content: "# Vault B Original",
            version: "vb_version_12345678"
        )
        let host2SameVaultSamePath = NativeNoteDocument(
            vaultID: "vaultA",
            vaultName: "Vault A",
            hostID: "host-2",
            path: "welcome.md",
            content: "# Host 2 Original",
            version: "h2_version_12345678"
        )

        // 1a. Clean (unmodified) draft IS cleared on vault switch and Hub host switch.
        let startedClean = await MainActor.run { editorStore.beginEditing(document: vaultADoc) }
        XCTAssertTrue(startedClean)
        await MainActor.run {
            XCTAssertFalse(editorStore.hasUnsavedChanges)
            XCTAssertNil(editorStore.unsavedDraftSummary)
            editorStore.handleVaultScopeChanged(vaultID: "vaultA", hostID: "host-1")
            XCTAssertTrue(editorStore.isEditing)
            editorStore.handleVaultScopeChanged(vaultID: "vaultB", hostID: "host-1")
            XCTAssertFalse(editorStore.isEditing)
            XCTAssertNil(editorStore.vaultID)
            XCTAssertNil(editorStore.hostID)
            XCTAssertNil(editorStore.notePath)
        }

        _ = await MainActor.run { editorStore.beginEditing(document: vaultADoc) }
        await MainActor.run {
            editorStore.handleHostChanged("host-1")
            XCTAssertTrue(editorStore.isEditing)
            editorStore.handleHostChanged("host-2")
            XCTAssertFalse(editorStore.isEditing)
            XCTAssertNil(editorStore.hostID)
        }

        // 1b. Dirty draft SURVIVES both vault switch and Hub host switch, never matches Vault B or Host 2,
        //     and still refuses silent replacement via beginEditing on Vault B.
        let startedDirty = await MainActor.run { editorStore.beginEditing(document: vaultADoc) }
        XCTAssertTrue(startedDirty)
        await MainActor.run {
            editorStore.draftText = "# Vault A Secret Draft"
            XCTAssertTrue(editorStore.matches(document: vaultADoc))
            XCTAssertFalse(editorStore.matches(document: vaultBDocSamePath))
            XCTAssertFalse(editorStore.matches(document: host2SameVaultSamePath))
            XCTAssertFalse(editorStore.matches(vaultID: "vaultA", hostID: nil, path: "welcome.md"))

            // Switching to Vault B preserves the dirty draft for Vault A (no silent data loss!).
            editorStore.handleVaultScopeChanged(vaultID: "vaultB", hostID: "host-1")
            XCTAssertTrue(editorStore.isEditing)
            XCTAssertTrue(editorStore.hasUnsavedChanges)
            XCTAssertEqual(editorStore.vaultID, "vaultA")
            XCTAssertEqual(editorStore.hostID, "host-1")
            XCTAssertEqual(editorStore.notePath, "welcome.md")
            XCTAssertEqual(editorStore.draftText, "# Vault A Secret Draft")
            XCTAssertFalse(editorStore.matches(document: vaultBDocSamePath))
            XCTAssertTrue(editorStore.hasUnsavedDraftOutside(vaultID: "vaultB", hostID: "host-1"))
            XCTAssertTrue(editorStore.hasUnsavedDraftOutside(document: vaultBDocSamePath))
            XCTAssertEqual(editorStore.unsavedDraftSummary, "welcome (Vault A · host-1)")

            // Switching Hub host also preserves the dirty draft for host-1 / vaultA.
            editorStore.handleHostChanged("host-2")
            XCTAssertTrue(editorStore.isEditing)
            XCTAssertEqual(editorStore.vaultID, "vaultA")
            XCTAssertEqual(editorStore.hostID, "host-1")
            XCTAssertEqual(editorStore.draftText, "# Vault A Secret Draft")
            XCTAssertFalse(editorStore.matches(document: host2SameVaultSamePath))

            // Opening Quick Edit on Vault B's same-named note without explicit discard is still refused.
            XCTAssertFalse(editorStore.beginEditing(document: vaultBDocSamePath))
            XCTAssertEqual(editorStore.vaultID, "vaultA")
            XCTAssertEqual(editorStore.draftText, "# Vault A Secret Draft")
        }

        // 1c. Parked 409 conflict ALSO survives vault and Hub host switches (even when draftText == originalContent),
        //     while App Lock, logout, server switch, and server deletion still wipe unconditionally!
        let conflictTransport = RecordingHTTPTransport()
        conflictTransport.enqueue(
            status: 409,
            json: """
            {
              "error": {
                "code": "version_conflict",
                "message": "Changed remotely",
                "conflict": { "currentVersion": "server_v9_123456", "actorLabel": "Desktop" }
              }
            }
            """
        )
        conflictTransport.enqueue(
            status: 200,
            json: """
            {
              "path": "welcome.md",
              "name": "welcome.md",
              "content": "# Server Vault A",
              "version": "server_v9_123456",
              "size": 16,
              "mtimeMs": 5000
            }
            """
        )
        let conflictEditorStore = await MainActor.run {
            NativeNoteEditorStore(
                service: NativeNoteEditorClient(
                    transport: conflictTransport,
                    cookieProvider: StaticCookieProvider("pocketagent_sid=ok")
                )
            )
        }
        _ = await MainActor.run { conflictEditorStore.beginEditing(document: vaultADoc) }
        await MainActor.run { conflictEditorStore.draftText = "# Conflicting Edit" }
        _ = await conflictEditorStore.save(profile: profile)
        await MainActor.run {
            // Even if draftText matches originalContent, parkedConflict keeps hasUnsavedChanges == true.
            conflictEditorStore.draftText = "# Vault A Original"
            XCTAssertNotNil(conflictEditorStore.parkedConflict)
            XCTAssertTrue(conflictEditorStore.hasUnsavedChanges)

            conflictEditorStore.handleVaultScopeChanged(vaultID: "vaultB", hostID: "host-1")
            XCTAssertTrue(conflictEditorStore.isEditing)
            XCTAssertNotNil(conflictEditorStore.parkedConflict)
            XCTAssertEqual(conflictEditorStore.vaultID, "vaultA")

            conflictEditorStore.handleHostChanged("host-2")
            XCTAssertTrue(conflictEditorStore.isEditing)
            XCTAssertNotNil(conflictEditorStore.parkedConflict)
            XCTAssertEqual(conflictEditorStore.hostID, "host-1")

            // Unconditional epic wipe triggers MUST still wipe dirty drafts & parked conflicts immediately.
            conflictEditorStore.handleServerSwitched()
            XCTAssertFalse(conflictEditorStore.isEditing)
            XCTAssertNil(conflictEditorStore.parkedConflict)
            XCTAssertEqual(conflictEditorStore.draftText, "")
        }

        // Verify logout, server delete, and App Lock all wipe dirty drafts unconditionally too.
        await MainActor.run {
            // editorStore still holds Vault A's dirty draft from 1b
            XCTAssertTrue(editorStore.hasUnsavedChanges)
            editorStore.setAuthenticated(false)
            XCTAssertFalse(editorStore.isEditing)
            XCTAssertEqual(editorStore.draftText, "")

            editorStore.setAuthenticated(true)
            _ = editorStore.beginEditing(document: vaultADoc)
            editorStore.draftText = "# Dirty before delete"
            editorStore.handleServerDeleted()
            XCTAssertFalse(editorStore.isEditing)
            XCTAssertEqual(editorStore.draftText, "")

            _ = editorStore.beginEditing(document: vaultADoc)
            editorStore.draftText = "# Dirty before lock"
            editorStore.setLocked(true)
            XCTAssertFalse(editorStore.isEditing)
            XCTAssertEqual(editorStore.draftText, "")
        }

        // 2. NativeNotesBrowserStore.applyQuickEditorSave refuses cross-vault and cross-host writes
        //    to BOTH activeDocument and OfflineNotesCache.
        let tempRoot = FileManager.default.temporaryDirectory
            .appendingPathComponent("pa402-cross-vault-\(UUID().uuidString)", isDirectory: true)
        let suiteName = "pa402.crossvault.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer {
            defaults.removePersistentDomain(forName: suiteName)
            try? FileManager.default.removeItem(at: tempRoot)
        }
        let offlineCache = OfflineNotesCache(
            rootDirectoryURL: tempRoot,
            defaults: defaults,
            enabledKey: "offline_enabled"
        )
        offlineCache.setEnabled(true)

        let notesService = StubNativeNotesService(
            vault: NativeNoteVault(vaultID: "vaultB", name: "Vault B", hostID: "host-1"),
            entries: [NativeVaultTreeEntry(path: "welcome.md", name: "welcome.md", isDir: false, size: 23, mtimeMs: 1000)],
            document: NativeNoteDocument(
                vaultID: "vaultB",
                vaultName: "Vault B",
                hostID: "host-1",
                path: "welcome.md",
                content: "# Vault B Authoritative",
                version: "vb_v1_1234567890",
                size: 23,
                mtimeMs: 1000
            )
        )
        let notesStore = await MainActor.run {
            NativeNotesBrowserStore(service: notesService, offlineCache: offlineCache)
        }
        await notesStore.openVault(
            profile: profile,
            vaultID: "vaultB",
            vaultName: "Vault B",
            hostID: "host-1",
            initialNotePath: "welcome.md"
        )

        let loadedBefore = await MainActor.run { notesStore.activeDocument }
        XCTAssertEqual(loadedBefore?.vaultID, "vaultB")
        XCTAssertEqual(loadedBefore?.hostID, "host-1")
        XCTAssertEqual(loadedBefore?.content, "# Vault B Authoritative")

        // Attempt to apply a save from Vault A with the exact same path -> MUST be ignored!
        await MainActor.run {
            notesStore.applyQuickEditorSave(
                vaultID: "vaultA",
                hostID: "host-1",
                path: "welcome.md",
                content: "# Vault A Bleed Attempt",
                version: "va_v2_9999999999",
                size: 23,
                mtimeMs: 2000,
                profile: profile
            )
            // Attempt to apply a save from same vaultID but different Hub host -> MUST be ignored!
            notesStore.applyQuickEditorSave(
                vaultID: "vaultB",
                hostID: "host-2",
                path: "welcome.md",
                content: "# Host 2 Bleed Attempt",
                version: "h2_v2_9999999999",
                size: 22,
                mtimeMs: 2000,
                profile: profile
            )
            // Attempt with hostID == nil vs "host-1" -> MUST be ignored!
            notesStore.applyQuickEditorSave(
                vaultID: "vaultB",
                hostID: nil,
                path: "welcome.md",
                content: "# Local Bleed Attempt",
                version: "loc_v2_999999999",
                size: 21,
                mtimeMs: 2000,
                profile: profile
            )
        }

        let afterBleedAttempts = await MainActor.run { notesStore.activeDocument }
        XCTAssertEqual(afterBleedAttempts?.content, "# Vault B Authoritative")
        XCTAssertEqual(afterBleedAttempts?.version, "vb_v1_1234567890")
        let cachedAfterBleed = offlineCache.notes(forServerID: profile.id.uuidString)
        XCTAssertEqual(cachedAfterBleed.count, 1)
        XCTAssertEqual(cachedAfterBleed.first?.vaultId, "vaultB")
        XCTAssertEqual(cachedAfterBleed.first?.markdown, "# Vault B Authoritative")

        // Exact matching (vaultB, host-1, welcome.md) DOES update activeDocument and offline cache.
        await MainActor.run {
            notesStore.applyQuickEditorSave(
                vaultID: "vaultB",
                hostID: "host-1",
                path: "welcome.md",
                content: "# Vault B Updated",
                version: "vb_v2_8888888888",
                size: 17,
                mtimeMs: 3000,
                profile: profile
            )
        }
        let afterMatchingSave = await MainActor.run { notesStore.activeDocument }
        XCTAssertEqual(afterMatchingSave?.content, "# Vault B Updated")
        XCTAssertEqual(afterMatchingSave?.version, "vb_v2_8888888888")
        let cachedAfterMatch = offlineCache.notes(forServerID: profile.id.uuidString)
        XCTAssertEqual(cachedAfterMatch.first?.markdown, "# Vault B Updated")
    }

    // MARK: - 7b. Round 2 Regression: Dirty Draft Survives Vault/Host Switch; Clean Draft Clears

    func testDirtyDraftSurvivesVaultAndHostSwitchWhileCleanDraftClears() async {
        let profile = sampleProfile
        let vaultADoc = NativeNoteDocument(
            vaultID: "vaultA",
            vaultName: "Research",
            hostID: "host-a",
            path: "notes/plan.md",
            content: "# Research Plan",
            version: "va_v1_1234567890"
        )
        let vaultBDoc = NativeNoteDocument(
            vaultID: "vaultB",
            vaultName: "Work",
            hostID: "host-b",
            path: "notes/plan.md",
            content: "# Work Plan",
            version: "vb_v1_1234567890"
        )

        let editorStore = await MainActor.run { NativeNoteEditorStore(service: MockNoteEditorService()) }

        // Clean draft is cleared immediately on vault change and on Hub host change.
        _ = await MainActor.run { editorStore.beginEditing(document: vaultADoc) }
        await MainActor.run {
            XCTAssertFalse(editorStore.hasUnsavedChanges)
            editorStore.handleVaultScopeChanged(vaultID: "vaultB", hostID: "host-a")
            XCTAssertFalse(editorStore.isEditing)
            XCTAssertNil(editorStore.vaultID)
        }

        _ = await MainActor.run { editorStore.beginEditing(document: vaultADoc) }
        await MainActor.run {
            editorStore.handleHostChanged("host-b")
            XCTAssertFalse(editorStore.isEditing)
            XCTAssertNil(editorStore.hostID)
        }

        // Dirty draft survives BOTH vault switch and Hub host switch, remains scoped strictly to
        // (vaultA, host-a, notes/plan.md), and saving it never leaks into Vault B's open document.
        _ = await MainActor.run { editorStore.beginEditing(document: vaultADoc) }
        await MainActor.run {
            editorStore.draftText = "# Research Plan — Unsaved Paragraph"
            editorStore.handleVaultScopeChanged(vaultID: "vaultB", hostID: "host-a")
            editorStore.handleHostChanged("host-b")

            XCTAssertTrue(editorStore.isEditing)
            XCTAssertTrue(editorStore.hasUnsavedChanges)
            XCTAssertEqual(editorStore.vaultID, "vaultA")
            XCTAssertEqual(editorStore.hostID, "host-a")
            XCTAssertEqual(editorStore.notePath, "notes/plan.md")
            XCTAssertEqual(editorStore.draftText, "# Research Plan — Unsaved Paragraph")
            XCTAssertFalse(editorStore.matches(document: vaultBDoc))
            XCTAssertTrue(editorStore.matches(document: vaultADoc))
            XCTAssertTrue(editorStore.hasUnsavedDraftOutside(vaultID: "vaultB", hostID: "host-b"))
            XCTAssertEqual(editorStore.unsavedDraftSummary, "plan (Research · host-a)")
        }

        // Even if the kept Vault A draft is saved while Vault B is open in notesStore,
        // the returned snapshot targets strictly (vaultA, host-a, notes/plan.md) and
        // applyQuickEditorSave leaves Vault B untouched.
        let notesService = StubNativeNotesService(
            vault: NativeNoteVault(vaultID: "vaultB", name: "Work", hostID: "host-b"),
            entries: [NativeVaultTreeEntry(path: "notes/plan.md", name: "plan.md", isDir: false, size: 11, mtimeMs: 1000)],
            document: vaultBDoc
        )
        let notesStore = await MainActor.run { NativeNotesBrowserStore(service: notesService) }
        await notesStore.openVault(
            profile: profile,
            vaultID: "vaultB",
            vaultName: "Work",
            hostID: "host-b",
            initialNotePath: "notes/plan.md"
        )

        let outcome = await editorStore.save(profile: profile)
        guard case .saved(let snapshot) = outcome else {
            return XCTFail("Expected .saved snapshot, got \(outcome)")
        }
        XCTAssertEqual(snapshot.vaultID, "vaultA")
        XCTAssertEqual(snapshot.hostID, "host-a")
        XCTAssertEqual(snapshot.path, "notes/plan.md")
        XCTAssertEqual(snapshot.content, "# Research Plan — Unsaved Paragraph")

        await MainActor.run {
            notesStore.applyQuickEditorSave(
                vaultID: snapshot.vaultID,
                hostID: snapshot.hostID,
                path: snapshot.path,
                content: snapshot.content,
                version: snapshot.version,
                size: snapshot.size,
                mtimeMs: snapshot.mtimeMs,
                profile: profile
            )
            XCTAssertEqual(notesStore.activeDocument?.vaultID, "vaultB")
            XCTAssertEqual(notesStore.activeDocument?.hostID, "host-b")
            XCTAssertEqual(notesStore.activeDocument?.content, "# Work Plan")
        }

        // Now that the Vault A draft was saved (clean again), a subsequent vault switch clears edit mode.
        await MainActor.run {
            XCTAssertFalse(editorStore.hasUnsavedChanges)
            editorStore.handleVaultScopeChanged(vaultID: "vaultB", hostID: "host-b")
            XCTAssertFalse(editorStore.isEditing)
            XCTAssertNil(editorStore.vaultID)
        }
    }

    // MARK: - 8. Round 1 Regression: Dirty Draft & Parked Conflict Protection in beginEditing

    func testBeginEditingRefusesSilentlyReplacingDirtyDraftOrParkedConflict() async {
        let store = await MainActor.run { NativeNoteEditorStore(service: MockNoteEditorService()) }
        let noteA = NativeNoteDocument(
            vaultID: "v1",
            path: "notes/alpha.md",
            content: "# Alpha",
            version: "alpha_v1_12345678"
        )
        let noteB = NativeNoteDocument(
            vaultID: "v1",
            path: "notes/beta.md",
            content: "# Beta",
            version: "beta_v1_12345678"
        )

        // Start editing Note A and make it dirty.
        let enteredA = await MainActor.run { store.beginEditing(document: noteA) }
        XCTAssertTrue(enteredA)
        await MainActor.run { store.draftText = "# Alpha Unsaved Local Work" }

        // Opening Quick Edit on Note B WITHOUT explicit discard confirmation MUST refuse!
        let silentSwitch = await MainActor.run { store.beginEditing(document: noteB) }
        XCTAssertFalse(silentSwitch)
        await MainActor.run {
            XCTAssertEqual(store.notePath, "notes/alpha.md")
            XCTAssertEqual(store.draftText, "# Alpha Unsaved Local Work")
            XCTAssertTrue(store.isDirty)
            XCTAssertNotNil(store.errorMessage)
        }

        // Re-opening Quick Edit on the SAME Note A preserves the active dirty draft without clobbering it.
        let reopenSame = await MainActor.run { store.beginEditing(document: noteA) }
        XCTAssertTrue(reopenSame)
        let preservedDraft = await MainActor.run { store.draftText }
        XCTAssertEqual(preservedDraft, "# Alpha Unsaved Local Work")

        // Explicit discard confirmation allows switching to Note B cleanly.
        let confirmedSwitch = await MainActor.run {
            store.beginEditing(document: noteB, discardExistingDirtyDraft: true)
        }
        XCTAssertTrue(confirmedSwitch)
        await MainActor.run {
            XCTAssertEqual(store.notePath, "notes/beta.md")
            XCTAssertEqual(store.draftText, "# Beta")
            XCTAssertFalse(store.isDirty)
            XCTAssertNil(store.errorMessage)
        }

        // Clean draft (not dirty, no conflict) can switch directly back to Note A without discard flag.
        let cleanSwitch = await MainActor.run { store.beginEditing(document: noteA) }
        XCTAssertTrue(cleanSwitch)
        let activeAfterCleanSwitch = await MainActor.run { store.notePath }
        XCTAssertEqual(activeAfterCleanSwitch, "notes/alpha.md")

        // Parked 409 conflict on Note A also blocks silently switching to Note B.
        let conflictTransport = RecordingHTTPTransport()
        conflictTransport.enqueue(
            status: 409,
            json: """
            {
              "error": {
                "code": "version_conflict",
                "message": "Changed remotely",
                "conflict": { "currentVersion": "server_v9_123456", "actorLabel": "Desktop" }
              }
            }
            """
        )
        conflictTransport.enqueue(
            status: 200,
            json: """
            {
              "path": "notes/alpha.md",
              "name": "alpha.md",
              "content": "# Server Alpha",
              "version": "server_v9_123456",
              "size": 14,
              "mtimeMs": 5000
            }
            """
        )
        let conflictStore = await MainActor.run {
            NativeNoteEditorStore(
                service: NativeNoteEditorClient(
                    transport: conflictTransport,
                    cookieProvider: StaticCookieProvider("pocketagent_sid=ok")
                )
            )
        }
        _ = await MainActor.run { conflictStore.beginEditing(document: noteA) }
        await MainActor.run { conflictStore.draftText = "# Local Edit" }
        _ = await conflictStore.save(profile: sampleProfile)
        // Even if user reverts draftText to originalContent, parkedConflict still guards against silent replacement.
        await MainActor.run { conflictStore.draftText = "# Alpha" }
        let blockedByConflict = await MainActor.run { conflictStore.beginEditing(document: noteB) }
        XCTAssertFalse(blockedByConflict)
        await MainActor.run {
            XCTAssertNotNil(conflictStore.parkedConflict)
            XCTAssertEqual(conflictStore.notePath, "notes/alpha.md")
        }
    }

    // MARK: - 9. Round 1 Regression: In-Flight Keystrokes During Save & Keep-Mine Stay Dirty

    func testInFlightKeystrokesDuringSaveAndConflictKeepMineStayDirty() async {
        let profile = sampleProfile
        // Part A: Regular save(profile:) with concurrent typing while PUT is in flight.
        let gatedService = GatedNoteEditorService()
        let store = await MainActor.run { NativeNoteEditorStore(service: gatedService) }
        let doc = NativeNoteDocument(
            vaultID: "v1",
            hostID: "host-a",
            path: "notes/live.md",
            content: "Initial",
            version: "ver_1_1234567890"
        )
        _ = await MainActor.run { store.beginEditing(document: doc) }
        await MainActor.run { store.draftText = "Saved Part" }

        let saveTask = Task { @MainActor in
            await store.save(profile: profile)
        }
        let sentPayload = await gatedService.waitForNextSaveStart()
        XCTAssertEqual(sentPayload.content, "Saved Part")

        // User keeps typing while the PUT is still in flight on the network!
        await MainActor.run {
            store.draftText = "Saved Part + Unsent Keystrokes"
        }

        await gatedService.resumeNextSave(
            with: .saved(NativeNoteSavedSnapshot(
                vaultID: sentPayload.vaultID,
                hostID: sentPayload.hostID,
                path: sentPayload.path,
                content: sentPayload.content,
                version: "ver_2_1234567890",
                size: sentPayload.content.utf8.count,
                mtimeMs: 2000,
                unchanged: false
            ))
        )

        let saveOutcome = await saveTask.value
        guard case .saved(let snapshot) = saveOutcome else {
            return XCTFail("Expected .saved snapshot, got \(saveOutcome)")
        }
        XCTAssertEqual(snapshot.content, "Saved Part", "Snapshot MUST contain exact sent bytes, not later keystrokes")
        XCTAssertEqual(snapshot.vaultID, "v1")
        XCTAssertEqual(snapshot.hostID, "host-a")
        await MainActor.run {
            XCTAssertEqual(store.originalContent, "Saved Part")
            XCTAssertEqual(store.draftText, "Saved Part + Unsent Keystrokes")
            XCTAssertTrue(store.isDirty, "Store MUST stay dirty when live draftText differs from saved snapshot")
            XCTAssertTrue(store.canSave)
            XCTAssertEqual(store.baseVersion, "ver_2_1234567890")
        }

        // Part B: Conflict Keep Mine path with concurrent typing while PUT is in flight.
        let conflictSaveTask = Task { @MainActor in
            await store.save(profile: profile)
        }
        let conflictAttempt = await gatedService.waitForNextSaveStart()
        XCTAssertEqual(conflictAttempt.content, "Saved Part + Unsent Keystrokes")
        await gatedService.resumeNextSave(
            with: .versionConflict(NativeNoteEditorConflict(
                path: "notes/live.md",
                expectedBaseVersion: "ver_2_1234567890",
                currentVersion: "server_v3_999999",
                actorLabel: "Desktop",
                message: "Note changed on disk.",
                localDraft: conflictAttempt.content,
                serverContent: "# Server",
                serverVersion: "server_v3_999999"
            ))
        )
        let conflictOutcome = await conflictSaveTask.value
        guard case .versionConflict = conflictOutcome else {
            return XCTFail("Expected versionConflict, got \(conflictOutcome)")
        }

        let keepMineTask = Task { @MainActor in
            await store.resolveConflictKeepMine(profile: profile, explicitConfirmation: true)
        }
        let keepMinePayload = await gatedService.waitForNextSaveStart()
        XCTAssertEqual(keepMinePayload.content, "Saved Part + Unsent Keystrokes")
        XCTAssertEqual(keepMinePayload.baseVersion, "server_v3_999999")

        // User types MORE characters while the Keep-Mine PUT is in flight!
        await MainActor.run {
            store.draftText = "Saved Part + Unsent Keystrokes + Even Newer"
        }

        await gatedService.resumeNextSave(
            with: .saved(NativeNoteSavedSnapshot(
                vaultID: keepMinePayload.vaultID,
                hostID: keepMinePayload.hostID,
                path: keepMinePayload.path,
                content: keepMinePayload.content,
                version: "ver_4_1234567890",
                size: keepMinePayload.content.utf8.count,
                mtimeMs: 4000,
                unchanged: false
            ))
        )

        let keepMineOutcome = await keepMineTask.value
        guard case .saved(let keepMineSnapshot) = keepMineOutcome else {
            return XCTFail("Expected .saved snapshot from Keep Mine, got \(keepMineOutcome)")
        }
        XCTAssertEqual(keepMineSnapshot.content, "Saved Part + Unsent Keystrokes")
        await MainActor.run {
            XCTAssertNil(store.parkedConflict)
            XCTAssertEqual(store.originalContent, "Saved Part + Unsent Keystrokes")
            XCTAssertEqual(store.draftText, "Saved Part + Unsent Keystrokes + Even Newer")
            XCTAssertTrue(store.isDirty, "Keep Mine MUST preserve isDirty when user typed during the overwrite PUT")
            XCTAssertTrue(store.canSave)
        }
    }

    // MARK: - 10. Round 1 Regression: CJK / IME Marked-Text Composition Protection

    @MainActor
    func testMarkdownIMESyncPolicyAndUITextViewMarkedTextPreservation() {
        // Pure Foundation policy checks (runs on both macOS and iOS).
        XCTAssertFalse(
            NativeMarkdownIMESyncPolicy.shouldApplyBindingTextUpdate(
                hasMarkedText: true,
                uiViewText: "Hello ni",
                bindingText: "Hello "
            )
        )
        XCTAssertTrue(
            NativeMarkdownIMESyncPolicy.shouldApplyBindingTextUpdate(
                hasMarkedText: false,
                uiViewText: "Hello ni",
                bindingText: "Hello "
            )
        )
        XCTAssertFalse(
            NativeMarkdownIMESyncPolicy.shouldApplyBindingTextUpdate(
                hasMarkedText: false,
                uiViewText: "Same",
                bindingText: "Same"
            )
        )
        XCTAssertFalse(
            NativeMarkdownIMESyncPolicy.shouldApplyBindingSelection(
                hasMarkedText: true,
                isEditingInternally: false
            )
        )
        XCTAssertTrue(
            NativeMarkdownIMESyncPolicy.shouldApplyBindingSelection(
                hasMarkedText: false,
                isEditingInternally: false
            )
        )
        XCTAssertFalse(
            NativeMarkdownIMESyncPolicy.shouldPublishSelectionChange(
                hasMarkedText: true,
                isEditingInternally: false
            )
        )
        XCTAssertTrue(
            NativeMarkdownIMESyncPolicy.shouldPublishSelectionChange(
                hasMarkedText: false,
                isEditingInternally: false
            )
        )
        XCTAssertFalse(
            NativeMarkdownIMESyncPolicy.shouldPublishSelectionChange(
                hasMarkedText: false,
                isEditingInternally: true
            )
        )

        #if canImport(UIKit)
        // Real UITextView CJK/IME marked-text regression test.
        let box = IMEBindingBox()

        let representable = SyntaxTintedMarkdownTextView(
            text: Binding(get: { box.text }, set: { box.text = $0 }),
            selectionLocationUTF16: Binding(get: { box.selLoc }, set: { box.selLoc = $0 }),
            selectionLengthUTF16: Binding(get: { box.selLen }, set: { box.selLen = $0 }),
            isEditable: true
        )
        let coordinator = representable.makeCoordinator()
        let textView = UITextView()
        textView.delegate = coordinator
        coordinator.applySyntaxTinting(to: textView, rawText: box.text, preserveSelection: false)
        textView.selectedRange = NSRange(location: 6, length: 0)

        // Start CJK pinyin composition ("ni") -> markedTextRange becomes non-nil.
        textView.setMarkedText("ni", selectedRange: NSRange(location: 2, length: 0))
        XCTAssertNotNil(textView.markedTextRange, "UITextView should hold active markedTextRange during IME composition")
        XCTAssertEqual(textView.text, "Hello ni")

        // Selection change during composition MUST NOT write back to SwiftUI binding.
        coordinator.textViewDidChangeSelection(textView)
        XCTAssertEqual(box.selLoc, 6)
        XCTAssertEqual(box.text, "Hello ")

        // SwiftUI updateUIView / syncFromBinding with stale binding MUST NOT clobber marked text!
        SyntaxTintedMarkdownTextView.syncFromBinding(
            uiView: textView,
            coordinator: coordinator,
            text: box.text,
            selectionLocationUTF16: box.selLoc,
            selectionLengthUTF16: box.selLen,
            isEditable: true
        )
        XCTAssertNotNil(textView.markedTextRange, "updateUIView must preserve active IME markedTextRange")
        XCTAssertEqual(textView.text, "Hello ni", "updateUIView must not overwrite marked IME text with stale binding")

        // Commit candidate "你": unmark text and notify delegate.
        if let marked = textView.markedTextRange {
            textView.replace(marked, withText: "你")
        }
        textView.unmarkText()
        XCTAssertNil(textView.markedTextRange)
        coordinator.textViewDidChange(textView)
        XCTAssertEqual(box.text, "Hello 你")

        // Once composition ends, external binding edits (e.g. toolbar button) apply cleanly.
        box.text = "## Hello 你"
        box.selLoc = 10
        SyntaxTintedMarkdownTextView.syncFromBinding(
            uiView: textView,
            coordinator: coordinator,
            text: box.text,
            selectionLocationUTF16: box.selLoc,
            selectionLengthUTF16: box.selLen,
            isEditable: true
        )
        XCTAssertEqual(textView.text, "## Hello 你")
        #endif
    }

    // MARK: - 11. Round 1 Regression (Non-Blocking): Preserve Import Sync & Classify Errors Across Refresh

    func testImportTriagePreservesSyncAndClassifyErrorsAcrossRefresh() async {
        let transport = RecordingHTTPTransport()
        let emptyListJSON = """
        {
          "vaultId": "v1",
          "total": 0,
          "limit": 100,
          "offset": 0,
          "hasMore": false,
          "items": [],
          "byStatus": { "pending": 0, "approved": 0, "imported": 0, "skipped": 0, "deleted_upstream": 0 },
          "byCollection": {},
          "byCategory": {},
          "cursors": []
        }
        """
        // 1: Initial GET /imports
        transport.enqueue(status: 200, json: emptyListJSON)
        // 2: POST /imports/sync -> returns error
        transport.enqueue(
            status: 200,
            json: """
            {
              "ok": false,
              "vaultId": "v1",
              "sourceId": "zhihu",
              "authRequired": false,
              "error": "Upstream cookie expired (401)",
              "insertedCount": 0,
              "dedupedCount": 0,
              "deletedCount": 0
            }
            """
        )
        // 3: Follow-up refresh GET /imports succeeds
        transport.enqueue(status: 200, json: emptyListJSON)
        // 4: POST /imports/classify -> returns errors array
        transport.enqueue(
            status: 200,
            json: """
            {
              "ok": true,
              "vaultId": "v1",
              "classifiedCount": 0,
              "failedCount": 1,
              "errors": ["Classifier rate limited"]
            }
            """
        )
        // 5: Follow-up refresh GET /imports succeeds
        transport.enqueue(status: 200, json: emptyListJSON)
        // 6: Explicit user refresh clears previous error
        transport.enqueue(status: 200, json: emptyListJSON)

        let client = NativeImportTriageClient(
            transport: transport,
            cookieProvider: StaticCookieProvider("pocketagent_sid=ok")
        )
        let store = await MainActor.run { NativeImportTriageStore(service: client) }
        await store.load(profile: sampleProfile, vaultID: "v1", vaultName: "Knowledge", hostID: nil)

        await store.syncSource(sourceID: "zhihu", profile: sampleProfile)
        let syncErr = await MainActor.run { store.errorMessage }
        XCTAssertEqual(syncErr, "Upstream cookie expired (401)", "Sync error must stay visible after follow-up refresh")

        await store.classifyPending(profile: sampleProfile)
        let classifyErr = await MainActor.run { store.errorMessage }
        XCTAssertEqual(classifyErr, "Classifier rate limited", "Classify error must stay visible after follow-up refresh")

        await store.refresh(profile: sampleProfile)
        let afterManualRefreshErr = await MainActor.run { store.errorMessage }
        XCTAssertNil(afterManualRefreshErr, "Explicit refresh should clear prior errorMessage")
    }
}

// MARK: - Test Doubles

#if canImport(UIKit)
private final class IMEBindingBox: @unchecked Sendable {
    var text = "Hello "
    var selLoc = 6
    var selLen = 0
}
#endif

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

private struct StubNativeNotesService: NativeNotesService {
    let vault: NativeNoteVault
    let entries: [NativeVaultTreeEntry]
    let document: NativeNoteDocument

    func fetchVaults(profile: ServerProfile, hostID: String?) async throws -> [NativeNoteVault] {
        [vault]
    }

    func fetchVaultTree(profile: ServerProfile, vaultID: String, hostID: String?) async throws -> NativeVaultTreeSnapshot {
        NativeVaultTreeSnapshot(vault: vault, entries: entries)
    }

    func readNote(
        profile: ServerProfile,
        vaultID: String,
        vaultName: String?,
        path: String,
        hostID: String?
    ) async throws -> NativeNoteDocument {
        document
    }

    func toggleTask(
        profile: ServerProfile,
        vaultID: String,
        path: String,
        line: Int,
        baseVersion: String,
        hostID: String?
    ) async -> NativeTaskToggleOutcome {
        .failed("unused")
    }

    func captureQuickBullet(
        profile: ServerProfile,
        vaultID: String,
        text: String,
        captureID: String,
        attachmentIDs: [String]?,
        hostID: String?
    ) async -> NativeQuickAppendOutcome {
        .failed("unused")
    }

    func searchNotes(
        profile: ServerProfile,
        vaultID: String,
        query: String,
        hostID: String?
    ) async throws -> [NativeNoteSearchResult] {
        []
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
        .saved(NativeNoteSavedSnapshot(
            vaultID: vaultID,
            hostID: hostID,
            path: path,
            content: content,
            version: "new_version_12345678",
            size: content.utf8.count,
            mtimeMs: 1,
            unchanged: false
        ))
    }

    func fetchLatestNote(
        profile: ServerProfile,
        vaultID: String,
        vaultName: String?,
        path: String,
        hostID: String?
    ) async throws -> NativeNoteDocument {
        NativeNoteDocument(vaultID: vaultID, hostID: hostID, path: path, content: "", version: "new_version_12345678")
    }
}

private actor GatedNoteEditorService: NativeNoteEditorService {
    struct SaveCall: Sendable {
        let vaultID: String
        let hostID: String?
        let path: String
        let content: String
        let baseVersion: String
    }

    private var pendingCall: SaveCall?
    private var startWaiter: CheckedContinuation<SaveCall, Never>?
    private var outcomeContinuation: CheckedContinuation<NativeNoteSaveOutcome, Never>?

    func saveNote(
        profile: ServerProfile,
        vaultID: String,
        path: String,
        content: String,
        baseVersion: String,
        hostID: String?
    ) async -> NativeNoteSaveOutcome {
        let call = SaveCall(
            vaultID: vaultID,
            hostID: hostID,
            path: path,
            content: content,
            baseVersion: baseVersion
        )
        if let waiter = startWaiter {
            startWaiter = nil
            waiter.resume(returning: call)
        } else {
            pendingCall = call
        }
        return await withCheckedContinuation { continuation in
            self.outcomeContinuation = continuation
        }
    }

    func waitForNextSaveStart() async -> SaveCall {
        if let existing = pendingCall {
            pendingCall = nil
            return existing
        }
        return await withCheckedContinuation { continuation in
            self.startWaiter = continuation
        }
    }

    func resumeNextSave(with outcome: NativeNoteSaveOutcome) {
        let cont = outcomeContinuation
        outcomeContinuation = nil
        cont?.resume(returning: outcome)
    }

    func fetchLatestNote(
        profile: ServerProfile,
        vaultID: String,
        vaultName: String?,
        path: String,
        hostID: String?
    ) async throws -> NativeNoteDocument {
        NativeNoteDocument(
            vaultID: vaultID,
            hostID: hostID,
            path: path,
            content: "# Server",
            version: "server_v3_999999"
        )
    }
}
