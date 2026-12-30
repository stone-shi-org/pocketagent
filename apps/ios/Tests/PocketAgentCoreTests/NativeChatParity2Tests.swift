import Foundation
import XCTest
@testable import PocketAgentCore

final class NativeChatParity2Tests: XCTestCase {

    // MARK: - Helpers

    private func makeProfile(
        urlString: String = "https://pa.example.com",
        kind: ServerKind = .standalone
    ) throws -> ServerProfile {
        try ServerProfile(
            id: UUID(),
            name: "Test Server",
            urlString: urlString,
            kind: kind
        )
    }

    // MARK: - Part 1: Changed Files Per Turn & Undo

    func testChangedFilesExtractorCodingToolsLineCountsAndContainment() {
        let editDict: [String: Any] = [
            "kind": "tool_use",
            "id": "t-edit",
            "name": "Edit",
            "summary": "Edit App.swift",
            "filePath": "/private/tmp/repo/Sources/App.swift",
            "input": [
                "file_path": "/private/tmp/repo/Sources/App.swift",
                "old_string": "let a = 1\nlet b = 2\nlet c = 3",
                "new_string": "let a = 1\nlet b = 20\nlet c = 3\nlet d = 4",
            ],
        ]
        let writeDict: [String: Any] = [
            "kind": "tool_use",
            "id": "t-write",
            "name": "Write",
            "summary": "Write New.swift",
            "filePath": "/tmp/repo/Sources/New.swift",
            "input": [
                "file_path": "/tmp/repo/Sources/New.swift",
                "content": "line 1\nline 2\nline 3",
            ],
        ]
        let patchDict: [String: Any] = [
            "kind": "tool_use",
            "id": "t-patch",
            "name": "apply_patch",
            "summary": "Apply patch",
            "input": [
                "patch": """
                *** Begin Patch
                *** Update File: README.md
                @@ -1,2 +1,3 @@
                 # Title
                -Old line
                +New line 1
                +New line 2
                *** Update File: ../escape.txt
                @@ -1 +1 @@
                -bad
                +bad
                *** Update File: .git/config
                @@ -1 +1 @@
                -bad
                +bad
                *** End Patch
                """,
            ],
        ]

        guard case .toolUse(_, _, _, _, _, let editMuts) = NativeChatEventParser.parse(dictionary: editDict),
              case .toolUse(_, _, _, _, _, let writeMuts) = NativeChatEventParser.parse(dictionary: writeDict),
              case .toolUse(_, _, _, _, _, let patchMuts) = NativeChatEventParser.parse(dictionary: patchDict) else {
            return XCTFail("Expected parsed toolUse events")
        }

        XCTAssertEqual(editMuts.count, 1)
        XCTAssertEqual(editMuts[0].addedLines, 2)
        XCTAssertEqual(editMuts[0].removedLines, 1)
        XCTAssertEqual(writeMuts.count, 1)
        XCTAssertEqual(writeMuts[0].addedLines, 3)
        XCTAssertEqual(writeMuts[0].removedLines, 0)
        XCTAssertEqual(patchMuts.count, 3)

        let tools: [NativeChatToolCallItem] = [
            NativeChatToolCallItem(id: "t-edit", name: "Edit", summary: "Edit App.swift", filePath: "/private/tmp/repo/Sources/App.swift", status: .ok),
            NativeChatToolCallItem(id: "t-write", name: "Write", summary: "Write New.swift", filePath: "/tmp/repo/Sources/New.swift", status: .ok),
            NativeChatToolCallItem(id: "t-patch", name: "apply_patch", summary: "Apply patch", filePath: nil, status: .ok),
            // Failed and denied calls must be ignored.
            NativeChatToolCallItem(id: "t-err", name: "Write", summary: "Failed write", filePath: "/tmp/repo/Bad.swift", status: .error),
            NativeChatToolCallItem(id: "t-den", name: "Edit", summary: "Denied edit", filePath: "/tmp/repo/Denied.swift", status: .denied),
        ]

        let summary = NativeTurnChangedFilesExtractor.buildTurnSummary(
            docFiles: [],
            turnID: nil,
            undone: false,
            tools: tools,
            toolMutationsByToolID: [
                "t-edit": editMuts,
                "t-write": writeMuts,
                "t-patch": patchMuts,
            ],
            rootPaths: ["/tmp/repo"]
        )

        XCTAssertNotNil(summary)
        XCTAssertEqual(summary?.files.map(\.relPath), ["Sources/App.swift", "Sources/New.swift", "README.md"])
        XCTAssertEqual(summary?.totalAddedLines, 7) // 2 + 3 + 2
        XCTAssertEqual(summary?.totalRemovedLines, 2) // 1 + 0 + 1
        XCTAssertEqual(summary?.collapsedSummaryText, "3 files changed, +7 -2")
        XCTAssertEqual(summary?.hasDocWorkspaceFiles, false)
    }

    func testChangedFilesNormalizeRejectsTraversalAndInternalMetadata() {
        XCTAssertNil(NativeTurnChangedFilesExtractor.normalizeRelativePath("../secret.txt", rootPaths: ["/repo"]))
        XCTAssertNil(NativeTurnChangedFilesExtractor.normalizeRelativePath("/etc/passwd", rootPaths: ["/repo"]))
        XCTAssertNil(NativeTurnChangedFilesExtractor.normalizeRelativePath("/repo/.git/HEAD", rootPaths: ["/repo"]))
        XCTAssertNil(NativeTurnChangedFilesExtractor.normalizeRelativePath("/repo/.obsidian/app.json", rootPaths: ["/repo"]))

        let githubWorkflow = NativeTurnChangedFilesExtractor.normalizeRelativePath(
            "/repo/.github/workflows/ci.yml",
            rootPaths: ["/repo"]
        )
        XCTAssertEqual(githubWorkflow?.relPath, ".github/workflows/ci.yml")
        XCTAssertEqual(githubWorkflow?.inWorktree, false)

        let worktreeFile = NativeTurnChangedFilesExtractor.normalizeRelativePath(
            "/repo/.worktrees/feat-x/src/main.swift",
            rootPaths: ["/repo/.worktrees/feat-x", "/repo"]
        )
        XCTAssertEqual(worktreeFile?.relPath, "src/main.swift")
        XCTAssertEqual(worktreeFile?.inWorktree, true)
        XCTAssertEqual(worktreeFile?.worktreeBranch, "feat-x")
    }

    func testTurnCompleteParsesDocChangedFilesAndUndoPolicyMatchesWeb() {
        let rawTurn: [String: Any] = [
            "kind": "turn_complete",
            "stopReason": "end_turn",
            "isError": false,
            "durationMs": 1200,
            "turnId": "turn-42",
            "undone": false,
            "changedFiles": [
                [
                    "workspaceId": "ws-1",
                    "relPath": "docs/spec.md",
                    "summary": "Updated section 2",
                    "versionId": "v-2",
                    "action": "modified",
                ],
                [
                    "workspaceId": "ws-1",
                    "relPath": "docs/old.md",
                    "summary": "Removed draft",
                    "tombstone": true,
                    "action": "deleted",
                ],
            ],
        ]

        guard case .turnComplete(_, _, _, _, _, _, let turnID, _, let changedFiles, let undone) =
            NativeChatEventParser.parse(dictionary: rawTurn) else {
            return XCTFail("Expected turnComplete")
        }

        XCTAssertEqual(turnID, "turn-42")
        XCTAssertEqual(undone, false)
        XCTAssertEqual(changedFiles.count, 2)
        XCTAssertEqual(changedFiles[0].relPath, "docs/spec.md")
        XCTAssertEqual(changedFiles[1].tombstone, true)

        // Undo button strictly matches web ChangedFilesBox conditions.
        XCTAssertTrue(NativeTurnUndoPolicy.canShowUndoButton(
            isPlannerChat: true,
            hasDocFiles: true,
            turnID: "turn-42",
            undone: false
        ))
        // Never shown on coding sessions.
        XCTAssertFalse(NativeTurnUndoPolicy.canShowUndoButton(
            isPlannerChat: false,
            hasDocFiles: true,
            turnID: "turn-42",
            undone: false
        ))
        // Never shown without turnID or without doc files or when already undone.
        XCTAssertFalse(NativeTurnUndoPolicy.canShowUndoButton(
            isPlannerChat: true,
            hasDocFiles: false,
            turnID: "turn-42",
            undone: false
        ))
        XCTAssertFalse(NativeTurnUndoPolicy.canShowUndoButton(
            isPlannerChat: true,
            hasDocFiles: true,
            turnID: nil,
            undone: false
        ))
        XCTAssertFalse(NativeTurnUndoPolicy.canShowUndoButton(
            isPlannerChat: true,
            hasDocFiles: true,
            turnID: "turn-42",
            undone: true
        ))
        XCTAssertTrue(NativeTurnUndoPolicy.canShowUndoneBadge(
            isPlannerChat: true,
            hasDocFiles: true,
            undone: true
        ))
        // Disabled while streaming, locked, or another undo is in flight.
        XCTAssertFalse(NativeTurnUndoPolicy.isUndoActionEnabled(
            isPlannerChat: true,
            hasDocFiles: true,
            turnID: "turn-42",
            undone: false,
            isBusy: true,
            isLocked: false,
            inFlightTurnID: nil
        ))
        XCTAssertFalse(NativeTurnUndoPolicy.isUndoActionEnabled(
            isPlannerChat: true,
            hasDocFiles: true,
            turnID: "turn-42",
            undone: false,
            isBusy: false,
            isLocked: true,
            inFlightTurnID: nil
        ))
        XCTAssertFalse(NativeTurnUndoPolicy.isUndoActionEnabled(
            isPlannerChat: true,
            hasDocFiles: true,
            turnID: "turn-42",
            undone: false,
            isBusy: false,
            isLocked: false,
            inFlightTurnID: "turn-42"
        ))
    }

    func testPlannerUndoTurnRequestBuilderAndConflictResponseParsing() throws {
        let req = NativeChatRequestBuilder.plannerUndoTurnRequest(
            baseURLString: "https://pa.example.com",
            hostID: "mbp-1",
            chatID: "chat-7",
            turnID: "turn-99",
            confirm: true,
            cookieHeader: "pocketagent_hub_sid=abc"
        )
        XCTAssertEqual(req?.httpMethod, "POST")
        XCTAssertEqual(
            req?.url?.absoluteString,
            "https://pa.example.com/h/mbp-1/api/planner/chats/chat-7/turns/turn-99/undo"
        )
        let bodyDict = try XCTUnwrap(
            req?.httpBody.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
        )
        XCTAssertEqual(bodyDict["confirm"] as? Bool, true)

        // Reject traversal in turnID.
        XCTAssertNil(NativeChatRequestBuilder.plannerUndoTurnRequest(
            baseURLString: "https://pa.example.com",
            hostID: nil,
            chatID: "chat-7",
            turnID: "../escape",
            confirm: false,
            cookieHeader: "pocketagent_sid=abc"
        ))

        let conflictJSON = """
        {
          "ok": false,
          "turnId": "turn-99",
          "restoredPaths": [],
          "skippedConflicts": [
            {
              "relPath": "docs/spec.md",
              "currentActor": "user",
              "changedAt": 1700000000,
              "reason": "docs/spec.md was edited by user after this turn"
            }
          ]
        }
        """
        let parsed = try NativeTurnUndoResponse.parse(data: Data(conflictJSON.utf8))
        XCTAssertFalse(parsed.ok)
        XCTAssertEqual(parsed.turnID, "turn-99")
        XCTAssertEqual(parsed.skippedConflicts.count, 1)
        XCTAssertEqual(parsed.skippedConflicts[0].relPath, "docs/spec.md")
    }

    @MainActor
    func testStoreChangedFilesOptInSingleFlightUndoConflictErrorAndWipe() async throws {
        let profile = try makeProfile()
        let service = Parity2MockChatService()
        let target = FastPathTargetSelection.plannerChat(
            chatID: "chat-1",
            hostID: nil,
            title: "Docs Chat",
            workspaceName: "Docs"
        )

        // 1. Default flag is FALSE (iPhone/iPad unchanged).
        let iosStore = NativeChatStore(service: service)
        XCTAssertFalse(iosStore.tracksTurnChangedFiles)
        iosStore.applyEvent(.userPrompt(id: "u1", text: "Update spec", attachmentNames: []), source: .history)
        iosStore.applyEvent(
            .turnComplete(
                isError: false,
                durationMs: nil,
                inputTokens: nil,
                outputTokens: nil,
                costUsd: nil,
                completedAtMs: nil,
                turnID: "u1",
                changedFiles: [NativeDocTurnChangedFile(workspaceId: "ws-1", relPath: "spec.md", summary: "Edited")]
            ),
            source: .history
        )
        let iosGroups = NativeChatTurnGrouper.group(iosStore.timeline)
        XCTAssertNil(iosStore.changedFilesSummary(for: iosGroups[0], isTurnFinished: true))
        XCTAssertTrue(iosStore.turnChangedFilesByFooterID.isEmpty)

        // 2. Opt-in enabled (macOS): tracks changed files, handles single-flight undo, conflict, error, and wipe.
        let macStore = NativeChatStore(service: service)
        macStore.tracksTurnChangedFiles = true
        service.historyEvents = [
            .userPrompt(id: "u1", text: "Update spec", attachmentNames: []),
            .turnComplete(
                isError: false,
                durationMs: nil,
                inputTokens: nil,
                outputTokens: nil,
                costUsd: nil,
                completedAtMs: nil,
                turnID: "u1",
                changedFiles: [NativeDocTurnChangedFile(workspaceId: "ws-1", relPath: "spec.md", summary: "Updated spec")]
            ),
        ]
        await macStore.open(target: target, profile: profile)

        let groups = NativeChatTurnGrouper.group(macStore.timeline)
        XCTAssertEqual(groups.count, 1)
        // Unfinished turn suppresses the changed-files row.
        XCTAssertNil(macStore.changedFilesSummary(for: groups[0], isTurnFinished: false))

        let summary = try XCTUnwrap(macStore.changedFilesSummary(for: groups[0], isTurnFinished: true))
        XCTAssertEqual(summary.collapsedSummaryText, "1 file changed")
        XCTAssertEqual(summary.turnID, "u1")
        XCTAssertFalse(summary.undone)

        // Single-flight guard: concurrent calls only hit the server ONCE.
        service.undoDelayNanoseconds = 80_000_000
        service.nextUndoResult = .success(NativeTurnUndoResponse(
            ok: false,
            turnID: "u1",
            restoredPaths: [],
            skippedConflicts: [
                NativeTurnUndoConflict(
                    relPath: "spec.md",
                    currentActor: "user",
                    changedAt: 100,
                    reason: "spec.md changed after turn"
                ),
            ]
        ))

        async let firstUndo = macStore.undoPlannerTurn(turnID: "u1", confirm: false, profile: profile)
        await Task.yield()
        let secondUndo = await macStore.undoPlannerTurn(turnID: "u1", confirm: false, profile: profile)
        let firstResult = await firstUndo
        XCTAssertFalse(secondUndo)
        XCTAssertFalse(firstResult)
        XCTAssertEqual(service.undoCalls.count, 1)
        XCTAssertEqual(macStore.pendingUndoConflict?.turnID, "u1")
        XCTAssertEqual(macStore.changedFilesSummary(for: groups[0], isTurnFinished: true)?.undone, false)

        // Server error surfaces reason and does NOT mark undone.
        service.undoDelayNanoseconds = 0
        service.nextUndoResult = .failure(NativeChatError.busy("Chat is busy right now."))
        let errResult = await macStore.undoPlannerTurn(turnID: "u1", confirm: true, profile: profile)
        XCTAssertFalse(errResult)
        XCTAssertEqual(macStore.undoErrorByTurnID["u1"], "Chat is busy right now.")
        XCTAssertEqual(macStore.changedFilesSummary(for: groups[0], isTurnFinished: true)?.undone, false)

        // Confirmed retry succeeds and marks turn undone.
        service.nextUndoResult = .success(NativeTurnUndoResponse(
            ok: true,
            turnID: "u1",
            restoredPaths: ["spec.md"],
            skippedConflicts: []
        ))
        let okResult = await macStore.undoPlannerTurn(turnID: "u1", confirm: true, profile: profile)
        XCTAssertTrue(okResult)
        XCTAssertNil(macStore.pendingUndoConflict)
        XCTAssertNil(macStore.undoErrorByTurnID["u1"])
        XCTAssertEqual(macStore.changedFilesSummary(for: groups[0], isTurnFinished: true)?.undone, true)

        // App Lock wipes all changed-files and undo memory immediately.
        macStore.setLocked(true)
        XCTAssertTrue(macStore.turnChangedFilesByFooterID.isEmpty)
        XCTAssertTrue(macStore.toolMutationsByToolID.isEmpty)
        XCTAssertNil(macStore.pendingUndoConflict)
        XCTAssertNil(macStore.undoingTurnID)
        XCTAssertTrue(macStore.undoErrorByTurnID.isEmpty)
    }

    @MainActor
    func testWorkspaceInspectorStoreOpenDiffFileAndWipe() {
        let store = WorkspaceInspectorStore(initialDeviceClass: .mac)
        store.openDiffFile("Sources/App.swift", isLocked: false)
        XCTAssertTrue(store.isInspectorOpen)
        XCTAssertEqual(store.selectedTab, .diff)
        XCTAssertEqual(store.pendingDiffFilePath, "Sources/App.swift")
        XCTAssertEqual(store.pendingDiffFileSelectionToken, 1)

        // App Lock refuses and clears state.
        store.setLocked(true)
        XCTAssertFalse(store.isInspectorOpen)
        XCTAssertNil(store.pendingDiffFilePath)
        XCTAssertEqual(store.pendingDiffFileSelectionToken, 0)
    }
}

// MARK: - Test Double

private final class Parity2MockChatService: NativeChatService, @unchecked Sendable {
    private let lock = NSLock()
    var historyEvents: [NativeChatEvent] = []
    var undoDelayNanoseconds: UInt64 = 0
    var nextUndoResult: Result<NativeTurnUndoResponse, Error> = .success(
        NativeTurnUndoResponse(ok: true, turnID: "", restoredPaths: [], skippedConflicts: [])
    )
    private(set) var undoCalls: [(chatID: String, turnID: String, confirm: Bool)] = []

    func fetchHistory(profile: ServerProfile, target: FastPathTargetSelection) async throws -> [NativeChatEvent] {
        lock.withLock { historyEvents }
    }

    func subscribePlannerEvents(
        profile: ServerProfile,
        chatID: String,
        hostID: String?,
        onEvent: @escaping @Sendable (NativeChatEvent) -> Void
    ) async throws {}

    func sendPlannerMessage(
        profile: ServerProfile,
        chatID: String,
        hostID: String?,
        content: String,
        attachmentIDs: [String],
        onEvent: @escaping @Sendable (NativeChatEvent) -> Void
    ) async throws {}

    func queuePlannerMessage(
        profile: ServerProfile,
        chatID: String,
        hostID: String?,
        content: String,
        attachmentIDs: [String]
    ) async throws -> Int { 0 }

    func resolvePlannerApproval(
        profile: ServerProfile,
        chatID: String,
        hostID: String?,
        approvalID: String,
        choice: NativeChatApprovalChoice,
        onEvent: @escaping @Sendable (NativeChatEvent) -> Void
    ) async throws {}

    func interruptPlannerChat(profile: ServerProfile, chatID: String, hostID: String?) async throws {}

    func resolveSessionPermission(
        profile: ServerProfile,
        sessionID: String,
        hostID: String?,
        requestID: String,
        choice: NativeChatApprovalChoice
    ) async throws {}

    func connectStructuredSession(
        profile: ServerProfile,
        sessionID: String,
        hostID: String?,
        afterSeq: Int?,
        epoch: String?,
        onFrame: @escaping @Sendable (NativeStructuredWSFrame) -> Void,
        onClosed: @escaping @Sendable (NativeChatError?) -> Void
    ) async throws -> NativeStructuredSessionSocket {
        throw NativeChatError.notConfigured
    }

    func uploadAttachment(
        profile: ServerProfile,
        hostID: String?,
        fileName: String,
        mimeType: String,
        data: Data
    ) async throws -> String { "att-1" }

    func markRead(profile: ServerProfile, target: FastPathTargetSelection) async {}

    func undoPlannerTurn(
        profile: ServerProfile,
        chatID: String,
        hostID: String?,
        turnID: String,
        confirm: Bool
    ) async throws -> NativeTurnUndoResponse {
        let (delay, result): (UInt64, Result<NativeTurnUndoResponse, Error>) = lock.withLock {
            undoCalls.append((chatID: chatID, turnID: turnID, confirm: confirm))
            return (undoDelayNanoseconds, nextUndoResult)
        }
        if delay > 0 {
            try? await Task.sleep(nanoseconds: delay)
        }
        return try result.get()
    }
}
