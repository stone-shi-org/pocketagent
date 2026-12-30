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

    // MARK: - Part 2: `@` File Mentions

    func testFileMentionTriggerFormattingAndApplyParityWithWeb() {
        // Trigger detection matches `/(?:^|\s)@"?([^\s@"]*)$/`.
        XCTAssertEqual(NativeFileMentionEngine.mentionFragment(in: "@"), "")
        XCTAssertEqual(NativeFileMentionEngine.mentionFragment(in: "@src/ap"), "src/ap")
        XCTAssertEqual(NativeFileMentionEngine.mentionFragment(in: "Please inspect @README"), "README")
        XCTAssertEqual(NativeFileMentionEngine.mentionFragment(in: "Check @\"Meeting"), "Meeting")
        XCTAssertEqual(NativeFileMentionEngine.mentionFragment(in: "Line 1\n@foo"), "foo")

        // Must NOT trigger inside email addresses or after trailing whitespace.
        XCTAssertNil(NativeFileMentionEngine.mentionFragment(in: "alice@example.com"))
        XCTAssertNil(NativeFileMentionEngine.mentionFragment(in: "Check @README.md "))
        XCTAssertNil(NativeFileMentionEngine.mentionFragment(in: "Check @\"a b\""))
        XCTAssertNil(NativeFileMentionEngine.mentionFragment(in: ""))

        // Insertion formatting matches `formatMentionInsertion` (bare vs quoted with trailing space).
        XCTAssertEqual(
            NativeFileMentionEngine.formatMentionInsertion(filePath: "Sources/App.swift"),
            "@Sources/App.swift "
        )
        XCTAssertEqual(
            NativeFileMentionEngine.formatMentionInsertion(filePath: "Meeting Notes/Q4 Plan.md"),
            "@\"Meeting Notes/Q4 Plan.md\" "
        )

        // Apply replacement preserves leading text and whitespace.
        XCTAssertEqual(
            NativeFileMentionEngine.applyMentionPick(composerText: "@app", filePath: "Sources/App.swift"),
            "@Sources/App.swift "
        )
        XCTAssertEqual(
            NativeFileMentionEngine.applyMentionPick(
                composerText: "Review @\"Meet",
                filePath: "Meeting Notes/Q4 Plan.md"
            ),
            "Review @\"Meeting Notes/Q4 Plan.md\" "
        )
        // Non-trigger text is left untouched.
        XCTAssertEqual(
            NativeFileMentionEngine.applyMentionPick(composerText: "email alice@example.com", filePath: "a.txt"),
            "email alice@example.com"
        )
    }

    func testFileMentionFilteringAndContainmentSanitization() {
        let files = [
            "docs/architecture/ios-app.md",
            "apps/ios/App.swift",
            "Sources/PocketAgentCore/AppLockPolicy.swift",
            "README.md",
            "src/my_app_helper.ts",
            "a1.txt", "a2.txt", "a3.txt", "a4.txt", "a5.txt",
        ]

        // Empty fragment returns first 8 (`MAX_MENTION_RESULTS = 8`).
        XCTAssertEqual(NativeFileMentionEngine.filterWorkspaceFiles(files, fragment: "").count, 8)

        // Full-path or basename prefix matches sort ahead of substring matches.
        let matched = NativeFileMentionEngine.filterWorkspaceFiles(files, fragment: "app")
        XCTAssertEqual(
            matched,
            [
                "apps/ios/App.swift",
                "Sources/PocketAgentCore/AppLockPolicy.swift",
                "docs/architecture/ios-app.md",
                "src/my_app_helper.ts",
            ]
        )

        // Sanitization keeps files only and rejects traversal / absolute / control / backslash paths.
        let dtoEntries: [WorkspaceFileEntryDTO] = [
            WorkspaceFileEntryDTO(path: "Sources", name: "Sources", kind: .dir),
            WorkspaceFileEntryDTO(path: "Sources/App.swift", name: "App.swift", kind: .file),
            WorkspaceFileEntryDTO(path: "Sources/App.swift", name: "App.swift", kind: .file),
            WorkspaceFileEntryDTO(path: "../etc/passwd", name: "passwd", kind: .file),
            WorkspaceFileEntryDTO(path: "/abs/path.txt", name: "path.txt", kind: .file),
            WorkspaceFileEntryDTO(path: "bad\\path.txt", name: "path.txt", kind: .file),
        ]
        XCTAssertEqual(
            NativeFileMentionEngine.sanitizeWorkspaceFileList(dtoEntries),
            ["Sources/App.swift"]
        )

        let docRaw: [[String: Any]] = [
            ["path": "Folder", "isDir": true],
            ["path": "Notes/Plan.md", "isDir": false],
            ["path": ".obsidian/workspace.json", "isDir": false],
            ["path": "../escape.md", "isDir": false],
        ]
        XCTAssertEqual(
            NativeFileMentionEngine.sanitizeDocWorkspaceFilePaths(docRaw),
            ["Notes/Plan.md"]
        )
    }

    @MainActor
    func testStoreFileMentionsOptInLazyLoadAndMemoryWipe() async throws {
        let profile = try makeProfile()
        let service = Parity2MockChatService()
        service.mentionFiles = ["Sources/App.swift", "README.md"]
        let target = FastPathTargetSelection.codingSession(
            sessionID: "s-1",
            hostID: nil,
            title: "Build",
            agentDisplayName: "Claude",
            cwd: "/repo",
            isLive: true
        )

        // Default `supportsFileMentions == false` (iPhone/iPad stay unchanged).
        let iosStore = NativeChatStore(service: service)
        XCTAssertFalse(iosStore.supportsFileMentions)
        await iosStore.open(target: target, profile: profile)
        iosStore.ensureMentionFilesLoaded(profile: profile)
        try? await Task.sleep(nanoseconds: 20_000_000)
        XCTAssertEqual(service.mentionFetchCalls, 0)
        XCTAssertTrue(iosStore.mentionableWorkspaceFiles.isEmpty)

        // Opt-in enabled (macOS): fetches lazily once and wipes on App Lock.
        let macStore = NativeChatStore(service: service)
        macStore.supportsFileMentions = true
        await macStore.open(target: target, profile: profile)
        XCTAssertEqual(service.mentionFetchCalls, 0) // Not fetched eagerly on open!
        macStore.ensureMentionFilesLoaded(profile: profile)
        for _ in 0..<40 {
            if !macStore.mentionableWorkspaceFiles.isEmpty { break }
            try? await Task.sleep(nanoseconds: 5_000_000)
        }
        XCTAssertEqual(service.mentionFetchCalls, 1)
        XCTAssertEqual(macStore.mentionableWorkspaceFiles, ["Sources/App.swift", "README.md"])

        // Second call hits cache (no duplicate fetch).
        macStore.ensureMentionFilesLoaded(profile: profile)
        try? await Task.sleep(nanoseconds: 15_000_000)
        XCTAssertEqual(service.mentionFetchCalls, 1)

        // App Lock wipes workspace file list from RAM.
        macStore.setLocked(true)
        XCTAssertTrue(macStore.mentionableWorkspaceFiles.isEmpty)
        XCTAssertFalse(macStore.isLoadingMentionFiles)
    }

    @MainActor
    func testStoreFileMentionsRetriesAfterFailure() async throws {
        let profile = try makeProfile()
        let service = Parity2MockChatService()
        service.mentionResultsQueue = [
            .failure(NativeChatError.networkError("offline")),
            .success(["Sources/App.swift", "README.md"]),
        ]
        let target = FastPathTargetSelection.codingSession(
            sessionID: "s-retry",
            hostID: nil,
            title: "Retry Test",
            agentDisplayName: "Claude",
            cwd: "/repo",
            isLive: true
        )

        let macStore = NativeChatStore(service: service)
        macStore.supportsFileMentions = true
        await macStore.open(target: target, profile: profile)

        // First attempt fails: must NOT latch `hasLoadedMentionFiles = true`.
        macStore.ensureMentionFilesLoaded(profile: profile)
        for _ in 0..<40 {
            if !macStore.isLoadingMentionFiles && service.mentionFetchCalls == 1 { break }
            try? await Task.sleep(nanoseconds: 5_000_000)
        }
        XCTAssertEqual(service.mentionFetchCalls, 1)
        XCTAssertFalse(macStore.isLoadingMentionFiles)
        XCTAssertTrue(macStore.mentionableWorkspaceFiles.isEmpty)

        // Second attempt retries without requiring manual invalidation and succeeds.
        macStore.ensureMentionFilesLoaded(profile: profile)
        for _ in 0..<40 {
            if !macStore.mentionableWorkspaceFiles.isEmpty { break }
            try? await Task.sleep(nanoseconds: 5_000_000)
        }
        XCTAssertEqual(service.mentionFetchCalls, 2)
        XCTAssertFalse(macStore.isLoadingMentionFiles)
        XCTAssertEqual(macStore.mentionableWorkspaceFiles, ["Sources/App.swift", "README.md"])

        // Once succeeded, subsequent calls hit cache.
        macStore.ensureMentionFilesLoaded(profile: profile)
        try? await Task.sleep(nanoseconds: 15_000_000)
        XCTAssertEqual(service.mentionFetchCalls, 2)
    }

    @MainActor
    func testStoreFileMentionsCancelledTaskDoesNotClearNewerTaskLoadingFlag() async throws {
        let profile = try makeProfile()
        let service = Parity2MockChatService()
        service.suspendMentionFetches = true
        let target = FastPathTargetSelection.codingSession(
            sessionID: "s-cancel",
            hostID: nil,
            title: "Cancel Token Test",
            agentDisplayName: "Claude",
            cwd: "/repo",
            isLive: true
        )

        let macStore = NativeChatStore(service: service)
        macStore.supportsFileMentions = true
        await macStore.open(target: target, profile: profile)

        // Start Task 1 and wait until it is suspended inside the service.
        macStore.ensureMentionFilesLoaded(profile: profile)
        for _ in 0..<40 {
            if service.pendingMentionContinuationCount == 1 { break }
            try? await Task.sleep(nanoseconds: 5_000_000)
        }
        XCTAssertEqual(service.pendingMentionContinuationCount, 1)
        XCTAssertTrue(macStore.isLoadingMentionFiles)

        // Force-refresh cancels Task 1 and starts Task 2 with a newer request token.
        macStore.ensureMentionFilesLoaded(profile: profile, forceRefresh: true)
        for _ in 0..<40 {
            if service.pendingMentionContinuationCount == 2 { break }
            try? await Task.sleep(nanoseconds: 5_000_000)
        }
        XCTAssertEqual(service.pendingMentionContinuationCount, 2)
        XCTAssertTrue(macStore.isLoadingMentionFiles)

        // Resume cancelled Task 1 first; its `defer` must NOT clear Task 2's loading flag or publish stale files.
        service.resumeMentionContinuation(at: 0, with: .success(["Stale.swift"]))
        try? await Task.sleep(nanoseconds: 25_000_000)
        XCTAssertTrue(macStore.isLoadingMentionFiles)
        XCTAssertTrue(macStore.mentionableWorkspaceFiles.isEmpty)

        // Resume active Task 2; it publishes fresh files and clears loading cleanly.
        service.resumeMentionContinuation(at: 1, with: .success(["Fresh.swift"]))
        for _ in 0..<40 {
            if !macStore.isLoadingMentionFiles && !macStore.mentionableWorkspaceFiles.isEmpty { break }
            try? await Task.sleep(nanoseconds: 5_000_000)
        }
        XCTAssertFalse(macStore.isLoadingMentionFiles)
        XCTAssertEqual(macStore.mentionableWorkspaceFiles, ["Fresh.swift"])
    }

    // MARK: - Part 3: Mermaid Diagrams & LaTeX Math Parsing, Gating & Sandbox Policy

    func testMermaidDetectionAndStreamingAndLockGating() {
        XCTAssertTrue(NativeChatMermaidDetector.isMermaidLanguage("mermaid"))
        XCTAssertTrue(NativeChatMermaidDetector.isMermaidLanguage("MERMAID"))
        XCTAssertFalse(NativeChatMermaidDetector.isMermaidLanguage("swift"))
        XCTAssertFalse(NativeChatMermaidDetector.isMermaidLanguage(nil))

        // Only finished, closed, unlocked, bounded diagrams render.
        XCTAssertTrue(NativeChatMermaidDetector.shouldRenderMermaid(
            source: "graph TD\n  A --> B",
            isStreaming: false,
            isFenceClosed: true,
            isLocked: false
        ))
        XCTAssertFalse(NativeChatMermaidDetector.shouldRenderMermaid(
            source: "graph TD\n  A --> B",
            isStreaming: true,
            isFenceClosed: true,
            isLocked: false
        ))
        XCTAssertFalse(NativeChatMermaidDetector.shouldRenderMermaid(
            source: "graph TD\n  A --> B",
            isStreaming: false,
            isFenceClosed: false,
            isLocked: false
        ))
        XCTAssertFalse(NativeChatMermaidDetector.shouldRenderMermaid(
            source: "graph TD\n  A --> B",
            isStreaming: false,
            isFenceClosed: true,
            isLocked: true
        ))
        XCTAssertFalse(NativeChatMermaidDetector.shouldRenderMermaid(
            source: String(repeating: "A", count: NativeRichContentLimits.maxMermaidSourceChars + 1),
            isStreaming: false,
            isFenceClosed: true,
            isLocked: false
        ))

        // Fast-path hint check avoids scanning ordinary prose.
        XCTAssertFalse(NativeChatMermaidDetector.hasRichContentHints(in: "Just plain text with `code` and **bold**."))
        XCTAssertTrue(NativeChatMermaidDetector.hasRichContentHints(in: "Energy is $E=mc^2$."))
        XCTAssertTrue(NativeChatMermaidDetector.hasRichContentHints(in: "```mermaid\ngraph LR\nA-->B\n```"))
        XCTAssertTrue(NativeChatMermaidDetector.hasRichContentHints(in: "Equation \\(a^2 + b^2 = c^2\\)."))
    }

    func testInlineMathParserMatchesWebCurrencyAndCodeSpanRules() {
        // Basic `$...$`, `$$...$$`, `\(...\)`, `\[...\]`.
        let tokens = NativeChatMathParser.splitInlineMath("Let $x^2 + 1$ and \\(y = 2\\) hold.")
        XCTAssertEqual(tokens, [
            .text("Let "),
            .math(tex: "x^2 + 1", displayMode: false, raw: "$x^2 + 1$"),
            .text(" and "),
            .math(tex: "y = 2", displayMode: false, raw: "\\(y = 2\\)"),
            .text(" hold."),
        ])

        // Currency amounts must NOT be treated as math.
        XCTAssertEqual(
            NativeChatMathParser.splitInlineMath("Costs $5 and $10 today."),
            [.text("Costs $5 and $10 today.")]
        )
        XCTAssertEqual(
            NativeChatMathParser.splitInlineMath("Price is 100$ or foo$bar$."),
            [.text("Price is 100$ or foo$bar$.")]
        )
        // Escaped dollar signs stay literal text.
        XCTAssertEqual(
            NativeChatMathParser.splitInlineMath("Literal \\$x\\$ here."),
            [.text("Literal \\$x\\$ here.")]
        )
        // Inline code spans protect `$...$` from rendering as math.
        XCTAssertEqual(
            NativeChatMathParser.splitInlineMath("Run `$HOME` and `$PATH` in bash."),
            [.text("Run `$HOME` and `$PATH` in bash.")]
        )
        // Inline display math `$$...$$` works while `$$$` is rejected.
        XCTAssertEqual(
            NativeChatMathParser.splitInlineMath("Inline $$\\alpha + \\beta$$ ok"),
            [
                .text("Inline "),
                .math(tex: "\\alpha + \\beta", displayMode: true, raw: "$$\\alpha + \\beta$$"),
                .text(" ok"),
            ]
        )
        XCTAssertEqual(
            NativeChatMathParser.splitInlineMath("Triple $$$ not math"),
            [.text("Triple $$$ not math")]
        )
    }

    func testRichMarkdownSplitterHandlesFinishedAndStreamingMermaidAndBlockMath() {
        let md = """
        Intro paragraph.

        ```mermaid
        flowchart LR
          A --> B
        ```

        $$
        \\int_0^1 x^2 \\, dx = \\frac{1}{3}
        $$

        \\[
        a^2 + b^2 = c^2
        \\]

        ```swift
        let price = "$10"
        ```
        """

        // While streaming, splitter skips Mermaid/math extraction completely (fast path).
        let streamingSegments = NativeChatRichMarkdownSplitter.parseBlocks(md, isStreaming: true)
        XCTAssertFalse(streamingSegments.contains(where: {
            if case .mermaidDiagram = $0 { return true }
            if case .mathBlock = $0 { return true }
            return false
        }))

        // When finished, splits Mermaid, `$$...$$`, and `\[...\]` while leaving Swift code intact.
        let finished = NativeChatRichMarkdownSplitter.parseBlocks(md, isStreaming: false)
        XCTAssertEqual(finished.count, 5)
        if case .markdown(.paragraph) = finished[0] {} else { XCTFail("Expected intro paragraph") }
        XCTAssertEqual(finished[1], .mermaidDiagram(source: "flowchart LR\n  A --> B", isComplete: true))
        XCTAssertEqual(finished[2], .mathBlock(tex: "\\int_0^1 x^2 \\, dx = \\frac{1}{3}"))
        XCTAssertEqual(finished[3], .mathBlock(tex: "a^2 + b^2 = c^2"))
        if case .markdown(.codeBlock(let lang, _)) = finished[4] {
            XCTAssertEqual(lang, "swift")
        } else {
            XCTFail("Expected Swift code block preserved")
        }

        // Unclosed mermaid fence marks `isComplete == false` so it stays as source.
        let unclosed = NativeChatRichMarkdownSplitter.parseBlocks("```mermaid\ngraph TD\n  A-->B", isStreaming: false)
        XCTAssertEqual(unclosed, [.mermaidDiagram(source: "graph TD\n  A-->B", isComplete: false)])
    }

    func testSandboxedRichRendererSecurityPolicy() throws {
        // Content blocker JSON must parse cleanly into 4 separate disjunction-free block rules
        // compatible with WebKit's `URLFilterParser`.
        let ruleData = Data(NativeRichRendererSecurityPolicy.contentBlockingRuleListJSON.utf8)
        let parsedRules = try XCTUnwrap(JSONSerialization.jsonObject(with: ruleData) as? [[String: Any]])
        XCTAssertEqual(parsedRules.count, 4)

        var filters: [String] = []
        for rule in parsedRules {
            let trigger = try XCTUnwrap(rule["trigger"] as? [String: Any])
            let action = try XCTUnwrap(rule["action"] as? [String: Any])
            XCTAssertEqual(Set(trigger.keys), Set(["url-filter", "url-filter-is-case-sensitive"]))
            XCTAssertEqual(trigger["url-filter-is-case-sensitive"] as? Bool, false)
            XCTAssertEqual(Set(action.keys), Set(["type"]))
            XCTAssertEqual(action["type"] as? String, "block")

            let urlFilter = try XCTUnwrap(trigger["url-filter"] as? String)
            XCTAssertFalse(urlFilter.contains("|"), "WebKit URLFilterParser rejects disjunctions: \(urlFilter)")
            XCTAssertTrue(
                NativeRichRendererSecurityPolicy.isWebKitContentBlockerSafeURLFilter(urlFilter),
                "Expected WebKit-safe url-filter: \(urlFilter)"
            )
            filters.append(urlFilter)
        }
        XCTAssertEqual(filters, ["^https?://", "^wss?://", "^ftp://", "^file://"])

        // Safety validator rejects regex constructs unsupported by WebKit's `URLFilterParser`.
        XCTAssertFalse(NativeRichRendererSecurityPolicy.isWebKitContentBlockerSafeURLFilter("^(https?|wss?|ftp|file)://"))
        XCTAssertFalse(NativeRichRendererSecurityPolicy.isWebKitContentBlockerSafeURLFilter("^https://(?=evil)"))
        XCTAssertFalse(NativeRichRendererSecurityPolicy.isWebKitContentBlockerSafeURLFilter("^https://(?!good)"))
        XCTAssertFalse(NativeRichRendererSecurityPolicy.isWebKitContentBlockerSafeURLFilter("^https://(?:group)"))
        XCTAssertFalse(NativeRichRendererSecurityPolicy.isWebKitContentBlockerSafeURLFilter("^(a)\\1://"))
        XCTAssertFalse(NativeRichRendererSecurityPolicy.isWebKitContentBlockerSafeURLFilter("^https://.*?"))
        XCTAssertFalse(NativeRichRendererSecurityPolicy.isWebKitContentBlockerSafeURLFilter("^https://.+?"))
        XCTAssertFalse(NativeRichRendererSecurityPolicy.isWebKitContentBlockerSafeURLFilter("^https??://"))
        XCTAssertFalse(NativeRichRendererSecurityPolicy.isWebKitContentBlockerSafeURLFilter("^https{1,2}://"))
        XCTAssertFalse(NativeRichRendererSecurityPolicy.isWebKitContentBlockerSafeURLFilter(""))
        XCTAssertFalse(NativeRichRendererSecurityPolicy.isWebKitContentBlockerSafeURLFilter("^https://café"))

        // CSP locks down default-src, connect-src, frame-src, object-src, form-action, base-uri, and uses nonce.
        let csp = NativeRichRendererSecurityPolicy.buildCSPHeader(nonce: "abc123def456")
        XCTAssertTrue(csp.contains("default-src 'none'"))
        XCTAssertTrue(csp.contains("script-src 'nonce-abc123def456'"))
        XCTAssertTrue(csp.contains("connect-src 'none'"))
        XCTAssertFalse(csp.contains("unsafe-eval"))

        // Navigation delegate allows ONLY initial `about:blank`, cancelling everything else.
        XCTAssertTrue(NativeRichRendererSecurityPolicy.isAllowedNavigation(
            url: URL(string: "about:blank"),
            hasLoadedInitialShell: false
        ))
        XCTAssertFalse(NativeRichRendererSecurityPolicy.isAllowedNavigation(
            url: URL(string: "about:blank"),
            hasLoadedInitialShell: true
        ))
        XCTAssertFalse(NativeRichRendererSecurityPolicy.isAllowedNavigation(
            url: URL(string: "https://evil.example/steal"),
            hasLoadedInitialShell: false
        ))
        XCTAssertFalse(NativeRichRendererSecurityPolicy.isAllowedNavigation(
            url: URL(string: "file:///etc/passwd"),
            hasLoadedInitialShell: false
        ))
        XCTAssertFalse(NativeRichRendererSecurityPolicy.isAllowedNavigation(
            url: URL(string: "javascript:alert(1)"),
            hasLoadedInitialShell: false
        ))

        // Cache keys distinguish light vs dark and standard vs Increase Contrast.
        let lightKey = NativeRichRendererSecurityPolicy.cacheKey(
            kind: .mermaid,
            source: "graph TD\nA-->B",
            isDark: false,
            isIncreaseContrast: false,
            maxWidthBucket: 640
        )
        let darkKey = NativeRichRendererSecurityPolicy.cacheKey(
            kind: .mermaid,
            source: "graph TD\nA-->B",
            isDark: true,
            isIncreaseContrast: false,
            maxWidthBucket: 640
        )
        XCTAssertNotEqual(lightKey, darkKey)
        XCTAssertEqual(lightKey.count, 64) // SHA-256 hex
    }

    // MARK: - Part 4: Page Watch `page_delta` Notes

    func testPageDeltaParsingPlainTextSanitizationAndSummaryParityWithWeb() throws {
        let domDict: [String: Any] = [
            "kind": "page_delta",
            "id": "pd-1",
            "source": "dom",
            "tabId": 7,
            "url": "https://docs.example.com/guide?tab=1",
            "title": "API Guide \u{202E}spoof",
            "regionLabel": "Main content",
            "added": [
                ["key": "b1", "tag": "p", "text": "Hello **markdown** [link](https://evil.test) <script>alert(1)</script>"],
                ["key": "b2", "tag": "li", "text": "Item 2"],
            ],
            "updated": [
                ["key": "b3", "tag": "h2", "text": "Updated heading"],
            ],
            "removedKeys": ["b0"],
        ]

        guard case .pageDelta(let domItem) = NativeChatEventParser.parse(dictionary: domDict) else {
            return XCTFail("Expected pageDelta event")
        }

        XCTAssertEqual(domItem.id, "pd-1")
        XCTAssertEqual(domItem.sourceLabel, "Page changed")
        XCTAssertEqual(domItem.tabLabel, "Tab #7 · API Guide spoof")
        // BiDi override U+202E must be stripped from untrusted title.
        XCTAssertFalse(domItem.title?.contains("\u{202E}") == true)
        XCTAssertEqual(domItem.regionLabel, "Main content")
        XCTAssertEqual(domItem.countsSummary, "+2 added, 1 updated, -1 removed")
        XCTAssertEqual(domItem.hostLabel, "docs.example.com")
        // Raw untrusted markdown/HTML text stays verbatim plain text (never parsed/stripped as HTML).
        XCTAssertEqual(
            domItem.added[0].text,
            "Hello **markdown** [link](https://evil.test) <script>alert(1)</script>"
        )

        // Tab audio & mic speaker labels match `PageDeltaCard` in `Transcript.tsx`.
        let tabAudioOther = try XCTUnwrap(NativeChatPageDeltaItem.parse(dictionary: [
            "id": "pd-2",
            "source": "tab-audio",
            "speaker": "other",
            "tabId": 2,
            "url": "https://meet.example.com/abc",
            "text": "Let's review the schema.",
        ]))
        XCTAssertEqual(tabAudioOther.sourceLabel, "Tab audio · Other")
        XCTAssertEqual(tabAudioOther.countsSummary, "transcript")

        let tabAudioUser = try XCTUnwrap(NativeChatPageDeltaItem.parse(dictionary: [
            "id": "pd-3",
            "source": "tab-audio",
            "speaker": "user",
            "tabId": 2,
            "url": "https://meet.example.com/abc",
            "text": "Sounds good.",
        ]))
        XCTAssertEqual(tabAudioUser.sourceLabel, "Tab audio · You")

        let micUser = try XCTUnwrap(NativeChatPageDeltaItem.parse(dictionary: [
            "id": "pd-4",
            "source": "mic",
            "tabId": 3,
            "url": "not-a-valid-url",
            "text": "Testing mic.",
        ]))
        XCTAssertEqual(micUser.sourceLabel, "Mic · You")
        XCTAssertEqual(micUser.hostLabel, "not-a-valid-url")
    }

    @MainActor
    func testStorePageDeltaOptInDeduplicationExportExclusionAndWipe() async throws {
        let service = Parity2MockChatService()
        let delta = NativeChatPageDeltaItem(
            id: "pd-99",
            source: .dom,
            tabID: 4,
            url: "https://example.org/page",
            title: "Docs",
            added: [NativePageDeltaBlock(key: "k1", tag: "p", text: "Untrusted page text")]
        )

        // Default `capturesPageDeltaEvents == false` (iPhone/iPad stay unchanged).
        let iosStore = NativeChatStore(service: service)
        XCTAssertFalse(iosStore.capturesPageDeltaEvents)
        iosStore.applyEvent(.pageDelta(delta), source: .observer)
        XCTAssertTrue(iosStore.timeline.isEmpty)
        XCTAssertTrue(iosStore.pageDeltasByID.isEmpty)

        // Opt-in enabled (macOS): records once (deduped across observer/active), omits from Markdown export, wipes on lock.
        let macStore = NativeChatStore(service: service)
        macStore.capturesPageDeltaEvents = true
        macStore.applyEvent(.pageDelta(delta), source: .observer)
        macStore.applyEvent(.pageDelta(delta), source: .activeTurn) // Duplicate must be ignored.
        XCTAssertEqual(macStore.timeline.count, 1)
        XCTAssertEqual(macStore.pageDeltasByID.count, 1)
        XCTAssertEqual(macStore.pageDeltasByID["pd-99"], delta)

        let exported = NativeChatTranscriptExporter.toMarkdown(
            title: "Watch Chat",
            timeline: macStore.timeline,
            pageDeltaIDs: Set(macStore.pageDeltasByID.keys)
        )
        XCTAssertFalse(exported.contains("Untrusted page text"))
        XCTAssertFalse(exported.contains("Page changed"))

        macStore.setLocked(true)
        XCTAssertTrue(macStore.timeline.isEmpty)
        XCTAssertTrue(macStore.pageDeltasByID.isEmpty)
    }
}

// MARK: - Test Double

private final class Parity2MockChatService: NativeChatService, @unchecked Sendable {
    private let lock = NSLock()
    var historyEvents: [NativeChatEvent] = []
    var mentionFiles: [String] = []
    var mentionResultsQueue: [Result<[String], Error>] = []
    var suspendMentionFetches: Bool = false
    private var pendingMentionContinuations: [CheckedContinuation<[String], Error>?] = []
    private(set) var mentionFetchCalls: Int = 0
    var undoDelayNanoseconds: UInt64 = 0
    var nextUndoResult: Result<NativeTurnUndoResponse, Error> = .success(
        NativeTurnUndoResponse(ok: true, turnID: "", restoredPaths: [], skippedConflicts: [])
    )
    private(set) var undoCalls: [(chatID: String, turnID: String, confirm: Bool)] = []

    var pendingMentionContinuationCount: Int {
        lock.withLock { pendingMentionContinuations.count }
    }

    func resumeMentionContinuation(at index: Int, with result: Result<[String], Error>) {
        let cont: CheckedContinuation<[String], Error>? = lock.withLock {
            guard index >= 0, index < pendingMentionContinuations.count else { return nil }
            let current = pendingMentionContinuations[index]
            pendingMentionContinuations[index] = nil
            return current
        }
        guard let cont else { return }
        switch result {
        case .success(let files):
            cont.resume(returning: files)
        case .failure(let err):
            cont.resume(throwing: err)
        }
    }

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

    func fetchMentionableWorkspaceFiles(
        profile: ServerProfile,
        target: FastPathTargetSelection,
        cwd: String?,
        docWorkspaceID: String?
    ) async throws -> [String] {
        let shouldSuspend: Bool = lock.withLock {
            mentionFetchCalls += 1
            return suspendMentionFetches
        }
        if shouldSuspend {
            return try await withCheckedThrowingContinuation { cont in
                lock.withLock {
                    pendingMentionContinuations.append(cont)
                }
            }
        }
        let queued: Result<[String], Error>? = lock.withLock {
            mentionResultsQueue.isEmpty ? nil : mentionResultsQueue.removeFirst()
        }
        if let queued {
            return try queued.get()
        }
        return lock.withLock { mentionFiles }
    }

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
