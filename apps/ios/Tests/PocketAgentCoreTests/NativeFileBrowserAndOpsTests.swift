import XCTest
@testable import PocketAgentCore

final class NativeFileBrowserAndOpsTests: XCTestCase {

    // MARK: - Wire DTO Decoding (File Tree, Preview, CI Logs, Cron, Webhooks)

    func testDecodeWorkspaceFileListAndPreviewResponses() throws {
        let listJSON = """
        {
          "cwd": "/srv/workspace/demo",
          "path": "src",
          "entries": [
            { "path": "src/ui", "name": "ui", "kind": "dir", "mtimeMs": 1735200000000 },
            { "path": "src/app.swift", "name": "app.swift", "kind": "file", "size": 2048, "mtimeMs": 1735200001000, "extension": "swift" }
          ],
          "truncated": false
        }
        """
        let list = try JSONDecoder().decode(WorkspaceFileListResponseDTO.self, from: Data(listJSON.utf8))
        XCTAssertEqual(list.cwd, "/srv/workspace/demo")
        XCTAssertEqual(list.path, "src")
        XCTAssertEqual(list.entries.count, 2)
        XCTAssertEqual(list.entries[0].kind, .dir)
        XCTAssertNil(list.entries[0].formattedSize)
        XCTAssertEqual(list.entries[1].kind, .file)
        XCTAssertEqual(list.entries[1].extension, "swift")
        XCTAssertEqual(list.entries[1].parentDirectory, "src")
        XCTAssertEqual(list.entries[1].formattedSize, "2.0 KB")
        XCTAssertFalse(list.truncated)

        let previewJSON = """
        {
          "cwd": "/srv/workspace/demo",
          "path": "src/app.swift",
          "name": "app.swift",
          "size": 42,
          "language": "swift",
          "content": "import Foundation\\r\\nlet answer = 42",
          "truncated": false,
          "lineCount": 2,
          "mtimeMs": 1735200001000
        }
        """
        let preview = try JSONDecoder().decode(WorkspaceFilePreviewResponseDTO.self, from: Data(previewJSON.utf8))
        XCTAssertEqual(preview.language, "swift")
        XCTAssertEqual(preview.lineCount, 2)
        XCTAssertEqual(preview.lines, ["import Foundation", "let answer = 42"])
    }

    func testDecodeCiBuildLogsSendFailureCronAndWebhookDTOs() throws {
        let logsJSON = """
        {
          "watchId": "w-123",
          "buildKey": "PROJ-PLAN-42",
          "kind": "bamboo",
          "state": "failed",
          "repoName": "agents-remote-control",
          "branch": "epic/pa-392",
          "sha": "abcdef1234567890",
          "ciUrl": "https://ci.example.com/browse/PROJ-PLAN-42",
          "jobs": ["Unit Tests", "Build iOS"],
          "logs": "Step 1 OK\\nerror: test failed at line 42\\nWARN: deprecated API",
          "truncated": true,
          "lineCount": 3,
          "byteCount": 65,
          "fetchedAt": 1735200100000
        }
        """
        let logs = try JSONDecoder().decode(CiBuildLogsResponseDTO.self, from: Data(logsJSON.utf8))
        XCTAssertEqual(logs.watchId, "w-123")
        XCTAssertEqual(logs.buildKey, "PROJ-PLAN-42")
        XCTAssertEqual(logs.state, .failed)
        XCTAssertEqual(logs.jobs, ["Unit Tests", "Build iOS"])
        XCTAssertTrue(logs.truncated)

        let sendFailureJSON = """
        {
          "ok": true,
          "watchId": "w-123",
          "buildKey": "PROJ-PLAN-42",
          "chatKind": "session",
          "sessionId": "sess-99",
          "chatId": null,
          "resumed": false,
          "delivery": "sent",
          "position": null,
          "truncated": false,
          "lineCount": 120,
          "byteCount": 4096,
          "jobs": ["Unit Tests"]
        }
        """
        let outcome = try JSONDecoder().decode(CiSendFailureOutcomeDTO.self, from: Data(sendFailureJSON.utf8))
        XCTAssertTrue(outcome.ok)
        XCTAssertEqual(outcome.targetHashRoute(hostID: nil), "#/s/sess-99")
        XCTAssertEqual(outcome.targetHashRoute(hostID: "dev01"), "#/h/dev01/s/sess-99")

        let cronJobJSON = """
        {
          "id": "cron-1",
          "name": "Nightly Smoke",
          "enabled": true,
          "cronExpr": "0 3 * * *",
          "timeZone": "America/Los_Angeles",
          "cwd": "/srv/repo",
          "workspaceLabel": "repo",
          "agent": "claude",
          "agentDisplayName": "Claude Code",
          "docWorkspaceId": null,
          "docWorkspaceName": null,
          "worktreeMode": "none",
          "model": "sonnet",
          "skipPermissionsEnabled": true,
          "prompt": "Run nightly checks",
          "overlapPolicy": "skip",
          "createdAt": 1735000000000,
          "updatedAt": 1735100000000,
          "nextRunAt": 1735300000000,
          "lastRunAt": 1735200000000,
          "lastError": null,
          "lastRunStatus": "completed"
        }
        """
        let job = try JSONDecoder().decode(OpsCronJobItem.self, from: Data(cronJobJSON.utf8))
        XCTAssertEqual(job.id, "cron-1")
        XCTAssertEqual(job.cronExpr, "0 3 * * *")
        XCTAssertTrue(job.skipPermissionsEnabled)

        let cronRunSessionJSON = """
        {
          "id": "run-1",
          "jobId": "cron-1",
          "jobName": "Nightly Smoke",
          "agent": "claude",
          "status": "completed",
          "trigger": "manual",
          "scheduledFor": 1735200000000,
          "startedAt": 1735200001000,
          "finishedAt": 1735200050000,
          "sessionId": "sess-run-1",
          "agentSessionId": "conv-1",
          "cwd": "/srv/repo",
          "error": null
        }
        """
        let run1 = try JSONDecoder().decode(OpsCronRunItem.self, from: Data(cronRunSessionJSON.utf8))
        XCTAssertEqual(run1.transcriptHashRoute(hostID: "dev01"), "#/h/dev01/s/sess-run-1")

        // Mirrors real server shape from `apps/server/src/cron/index.ts`:
        // `session_id = "planner_<chatId>"` and `agent_session_id = "<chatId>"`.
        let runPlanner = OpsCronRunItem(
            id: "run-2",
            jobId: "cron-2",
            jobName: "Planner Digest",
            agent: "pocketagent",
            status: "completed",
            trigger: "scheduled",
            scheduledFor: 0,
            startedAt: 0,
            sessionId: "planner_chat-42",
            agentSessionId: "chat-42"
        )
        XCTAssertEqual(runPlanner.transcriptHashRoute(hostID: nil), "#/planner/chat-42")
        XCTAssertEqual(runPlanner.transcriptHashRoute(hostID: "dev01"), "#/h/dev01/planner/chat-42")

        let runConvOnly = OpsCronRunItem(
            id: "run-3",
            jobId: "cron-3",
            jobName: "Archived Run",
            agent: "codex",
            status: "completed",
            trigger: "scheduled",
            scheduledFor: 0,
            startedAt: 0,
            sessionId: nil,
            agentSessionId: "conv-archived"
        )
        XCTAssertEqual(runConvOnly.transcriptHashRoute(hostID: "dev02"), "#/h/dev02/c/conv-archived")

        let webhookJSON = """
        {
          "id": "wh-1",
          "name": "Jira Triage",
          "slug": "jira-triage",
          "enabled": true,
          "type": "jira",
          "deliveryPath": "/api/webhooks/in/jira-triage",
          "authMode": "hmac-sha256",
          "hasToken": true,
          "secretSetAt": 1735100000000,
          "cwd": "/srv/repo",
          "workspaceLabel": "repo",
          "hostId": "dev01",
          "agent": "claude",
          "agentDisplayName": "Claude Code",
          "worktreeMode": "ephemeral",
          "model": null,
          "skipPermissionsEnabled": false,
          "conversationMode": "per-issue",
          "overlapPolicy": "queue",
          "directoryPolicy": "queue",
          "maxConcurrent": 2,
          "lastDeliveryAt": 1735200000000,
          "lastDeliveryStatus": "ran",
          "lastError": null,
          "deliveryCounts": { "total": 12, "ran": 10, "filtered": 1, "rejected": 1, "queued": 0 }
        }
        """
        let hook = try JSONDecoder().decode(OpsWebhookItem.self, from: Data(webhookJSON.utf8))
        XCTAssertEqual(hook.slug, "jira-triage")
        XCTAssertEqual(hook.deliveryCounts.total, 12)
        XCTAssertEqual(hook.deliveryCounts.ran, 10)
        XCTAssertFalse(hook.skipPermissionsEnabled)
    }

    // MARK: - Path Validation, Route Parsing & Fuzzy Search

    func testPathValidatorAndRouteParserRejectTraversalAndMalformedIDs() {
        XCTAssertEqual(WorkspaceFilePathValidator.validateRelativePath("", allowEmpty: true), "")
        XCTAssertNil(WorkspaceFilePathValidator.validateRelativePath("", allowEmpty: false))
        XCTAssertEqual(WorkspaceFilePathValidator.validateRelativePath("src/app.swift", allowEmpty: false), "src/app.swift")
        XCTAssertEqual(WorkspaceFilePathValidator.validateRelativePath("src//ui/view.swift", allowEmpty: false), "src/ui/view.swift")

        // Reject traversal, leading slash, backslash, NUL, and control chars
        XCTAssertNil(WorkspaceFilePathValidator.validateRelativePath("../.env", allowEmpty: false))
        XCTAssertNil(WorkspaceFilePathValidator.validateRelativePath("src/../../etc/passwd", allowEmpty: false))
        XCTAssertNil(WorkspaceFilePathValidator.validateRelativePath(".", allowEmpty: true))
        XCTAssertNil(WorkspaceFilePathValidator.validateRelativePath("/etc/passwd", allowEmpty: false))
        XCTAssertNil(WorkspaceFilePathValidator.validateRelativePath("src\\app.ts", allowEmpty: false))
        XCTAssertNil(WorkspaceFilePathValidator.validateRelativePath("src/a\0b.ts", allowEmpty: false))
        XCTAssertNil(WorkspaceFilePathValidator.validateRelativePath("src/a\nb.ts", allowEmpty: false))

        // Route parser for TerminalMacroBarView -> FileBrowser
        let standalone = FileBrowserRouteParser.parseSession(fromHash: "#/s/sess-abc_123?tab=term")
        XCTAssertEqual(standalone?.sessionID, "sess-abc_123")
        XCTAssertNil(standalone?.hostID)

        let hub = FileBrowserRouteParser.parseSession(from: URL(string: "https://hub.example.com/#/h/dev01/s/sess-42"))
        XCTAssertEqual(hub?.sessionID, "sess-42")
        XCTAssertEqual(hub?.hostID, "dev01")

        XCTAssertNil(FileBrowserRouteParser.parseSession(fromHash: "#/h/../s/sess-42"))
        XCTAssertNil(FileBrowserRouteParser.parseSession(fromHash: "#/notes/v1/README.md"))
    }

    func testFuzzyMatcherRanksExactPrefixSubstringAndSubsequence() {
        let entries: [WorkspaceFileEntryDTO] = [
            WorkspaceFileEntryDTO(path: "apps/ios/Sources/PocketAgentCore/NativeOpsClient.swift", name: "NativeOpsClient.swift", kind: .file),
            WorkspaceFileEntryDTO(path: "apps/ios/Sources/PocketAgentUI/NativeCodeReaderView.swift", name: "NativeCodeReaderView.swift", kind: .file),
            WorkspaceFileEntryDTO(path: "apps/server/src/routes/sessions.ts", name: "sessions.ts", kind: .file),
            WorkspaceFileEntryDTO(path: "README.md", name: "README.md", kind: .file),
            WorkspaceFileEntryDTO(path: "docs/readme-notes.md", name: "readme-notes.md", kind: .file),
        ]

        let exactMatches = WorkspaceFileFuzzyMatcher.filter(entries: entries, query: "README.md")
        XCTAssertEqual(exactMatches.first?.entry.path, "README.md")

        let fuzzyMatches = WorkspaceFileFuzzyMatcher.filter(entries: entries, query: "ncrv")
        XCTAssertEqual(fuzzyMatches.first?.entry.name, "NativeCodeReaderView.swift")

        let pathMatches = WorkspaceFileFuzzyMatcher.filter(entries: entries, query: "routes/sess")
        XCTAssertEqual(pathMatches.first?.entry.path, "apps/server/src/routes/sessions.ts")
    }

    // MARK: - Syntax Highlighting & Line-Reference Ask Agent Formatting

    func testSyntaxHighlighterTokenizesSwiftJSONPythonAndSQL() {
        let swiftTokens = CodeReaderSyntaxHighlighter.tokenizeLine(
            "@MainActor let count: Int = 42 // inline note",
            language: "swift"
        )
        XCTAssertTrue(swiftTokens.contains(NativeCodeToken(kind: .keyword, text: "@MainActor")))
        XCTAssertTrue(swiftTokens.contains(NativeCodeToken(kind: .keyword, text: "let")))
        XCTAssertTrue(swiftTokens.contains(NativeCodeToken(kind: .typeName, text: "Int")))
        XCTAssertTrue(swiftTokens.contains(NativeCodeToken(kind: .number, text: "42")))
        XCTAssertTrue(swiftTokens.contains(NativeCodeToken(kind: .comment, text: "// inline note")))

        let jsonTokens = CodeReaderSyntaxHighlighter.tokenizeLine(
            "  \"enabled\": true,",
            language: "json"
        )
        XCTAssertTrue(jsonTokens.contains(NativeCodeToken(kind: .typeName, text: "\"enabled\"")))
        XCTAssertTrue(jsonTokens.contains(NativeCodeToken(kind: .keyword, text: "true")))

        let pyComment = CodeReaderSyntaxHighlighter.tokenizeLine("  # secret check", language: "python")
        XCTAssertEqual(pyComment, [NativeCodeToken(kind: .comment, text: "  # secret check")])

        let sqlTokens = CodeReaderSyntaxHighlighter.tokenizeLine("SELECT id FROM jobs -- list", language: "sql")
        XCTAssertTrue(sqlTokens.contains(NativeCodeToken(kind: .keyword, text: "SELECT")))
        XCTAssertTrue(sqlTokens.contains(NativeCodeToken(kind: .comment, text: "-- list")))
    }

    func testAskAgentFormatterSanitizesAndNeverAutoSends() throws {
        let singleLine = CodeReaderAskAgentFormatter.formatLineReference(
            filePath: "apps/server/src/routes/sessions.ts",
            lineNumber: 128,
            snippet: "const resolved = await resolveWorkspacePath(cwd, rel);",
            language: "typescript"
        )
        XCTAssertEqual(
            singleLine,
            """
            Regarding `apps/server/src/routes/sessions.ts:128`:
            ```typescript
            const resolved = await resolveWorkspacePath(cwd, rel);
            ```

            """
        )

        // Multi-line range + inner triple-backtick neutralization + path control-char stripping
        let rangePrompt = CodeReaderAskAgentFormatter.formatLineReference(
            filePath: "docs/`bad`\npath.md",
            lineNumber: 10,
            endLineNumber: 14,
            snippet: "Example:\n```sh\necho hi\n```",
            language: "markdown"
        )
        XCTAssertTrue(rangePrompt.hasPrefix("Regarding `docs/badpath.md:10-14`:"))
        XCTAssertFalse(rangePrompt.contains("```sh"), "Inner triple-backtick fences must be neutralized")

        // Payload builder returns nil when workspace has no linked session, and populates when linked
        let unlinkedWorkspaceReq = FileBrowserOpenRequest(
            source: .workspace(cwd: "/srv/repo", hostID: nil, name: "repo", askAgentSessionID: nil, askAgentTransport: nil)
        )
        XCTAssertNil(CodeReaderAskAgentFormatter.buildAskAgentPayload(
            request: unlinkedWorkspaceReq,
            filePath: "README.md",
            lineNumber: 1,
            snippet: "# Demo"
        ))

        let sessionReq = FileBrowserOpenRequest(
            source: .session(sessionID: "sess-77", hostID: "dev01", title: "Demo", cwd: "/srv/repo", transport: .structured)
        )
        let payload = try XCTUnwrap(CodeReaderAskAgentFormatter.buildAskAgentPayload(
            request: sessionReq,
            filePath: "src/app.swift",
            lineNumber: 12,
            endLineNumber: 15,
            snippet: "let x = 1",
            language: "swift"
        ))
        XCTAssertEqual(payload.sessionId, "sess-77")
        XCTAssertEqual(payload.hostId, "dev01")
        XCTAssertEqual(payload.filePath, "src/app.swift")
        XCTAssertEqual(payload.lineNumber, 12)
        XCTAssertTrue(payload.promptText.contains("src/app.swift:12-15"))
    }

    // MARK: - Request Builders (Hub Proxy, Strict PATCH Body, Zero Secret Reveal)

    func testRequestBuildersGenerateStandaloneAndHubPathsAndStrictPatchBody() throws {
        let sessionSource = FileBrowserSource.session(
            sessionID: "sess-1",
            hostID: "dev01",
            title: "Demo",
            cwd: "/srv/demo",
            transport: .structured
        )
        let listReq = try XCTUnwrap(NativeFileBrowserRequestBuilder.listFilesRequest(
            baseURLString: "https://hub.example.com",
            source: sessionSource,
            dirPath: "src/ui",
            recursive: true,
            limit: 500,
            cookieHeader: "pocketagent_hub_sid=abc"
        ))
        XCTAssertEqual(
            listReq.url?.absoluteString,
            "https://hub.example.com/h/dev01/api/sessions/sess-1/files?limit=500&path=src/ui&recursive=1"
        )

        let readReq = try XCTUnwrap(NativeFileBrowserRequestBuilder.readFileRequest(
            baseURLString: "https://hub.example.com",
            source: sessionSource,
            filePath: "src/app.swift",
            maxBytes: 128 * 1024,
            cookieHeader: "pocketagent_hub_sid=abc"
        ))
        XCTAssertEqual(
            readReq.url?.absoluteString,
            "https://hub.example.com/h/dev01/api/sessions/sess-1/file?path=src/app.swift&mode=text&maxBytes=131072"
        )

        // Traversal rejected at request builder layer
        XCTAssertNil(NativeFileBrowserRequestBuilder.readFileRequest(
            baseURLString: "https://hub.example.com",
            source: sessionSource,
            filePath: "../.env",
            cookieHeader: "pocketagent_hub_sid=abc"
        ))

        let workspaceSource = FileBrowserSource.workspace(
            cwd: "/srv/demo",
            hostID: nil,
            name: "demo",
            askAgentSessionID: nil,
            askAgentTransport: nil
        )
        let wsListReq = try XCTUnwrap(NativeFileBrowserRequestBuilder.listFilesRequest(
            baseURLString: "https://pa.example.com",
            source: workspaceSource,
            dirPath: "",
            recursive: false,
            limit: 500,
            cookieHeader: "pocketagent_sid=xyz"
        ))
        XCTAssertEqual(
            wsListReq.url?.absoluteString,
            "https://pa.example.com/api/workspaces/files?cwd=/srv/demo&limit=500"
        )

        // CI build logs endpoint (standalone & Hub)
        let logsReq = try XCTUnwrap(NativeOpsRequestBuilder.ciBuildLogsRequest(
            baseURLString: "https://hub.example.com",
            hostID: "dev01",
            watchID: "watch-9",
            buildKey: "PA-CI-12",
            maxLines: 200,
            cookieHeader: "pocketagent_hub_sid=abc"
        ))
        XCTAssertEqual(
            logsReq.url?.absoluteString,
            "https://hub.example.com/h/dev01/api/ci/agent-builds/watch-9/logs?maxLines=200&buildKey=PA-CI-12"
        )

        // Hub aggregate CI builds when hostID is nil
        let hubBuildsReq = try XCTUnwrap(NativeOpsRequestBuilder.ciBuildsRequest(
            baseURLString: "https://hub.example.com",
            serverKind: .hub,
            hostID: nil,
            cookieHeader: "pocketagent_hub_sid=abc"
        ))
        XCTAssertEqual(hubBuildsReq.url?.absoluteString, "https://hub.example.com/api/hub/ci/agent-builds")

        // Cron PATCH pause/resume MUST encode STRICTLY `{"enabled": ...}` — never `skipPermissions`
        let patchReq = try XCTUnwrap(NativeOpsRequestBuilder.patchCronJobEnabledRequest(
            baseURLString: "https://pa.example.com",
            hostID: nil,
            jobID: "cron-1",
            enabled: false,
            cookieHeader: "pocketagent_sid=xyz"
        ))
        XCTAssertEqual(patchReq.httpMethod, "PATCH")
        XCTAssertEqual(patchReq.url?.absoluteString, "https://pa.example.com/api/cron/jobs/cron-1")
        let patchBodyData = try XCTUnwrap(patchReq.httpBody)
        let patchJSONObject = try XCTUnwrap(try JSONSerialization.jsonObject(with: patchBodyData) as? [String: Any])
        XCTAssertEqual(Array(patchJSONObject.keys), ["enabled"])
        XCTAssertEqual(patchJSONObject["enabled"] as? Bool, false)
        XCTAssertNil(patchJSONObject["skipPermissions"])
    }

    // MARK: - CI Log Analyzer

    func testCiLogAnalyzerDetectsErrorsIgnoresZeroErrorsAndExtractsExcerpt() {
        let raw = """
        Running test suite...
        Completed with 0 errors and 0 failed checks.
        WARN: cache miss on swiftpm
        src/app.swift:42:10: error: cannot find 'foo' in scope
        Command failed with exit code 1
        """
        let lines = CiLogAnalyzer.parseLines(from: raw)
        XCTAssertEqual(lines.count, 5)
        XCTAssertEqual(lines[0].severity, .normal)
        XCTAssertEqual(lines[1].severity, .normal, "Benign '0 errors' summary must not be flagged as error")
        XCTAssertEqual(lines[2].severity, .warning)
        XCTAssertEqual(lines[3].severity, .error)
        XCTAssertEqual(lines[4].severity, .error)
        XCTAssertEqual(CiLogAnalyzer.errorLineNumbers(in: lines), [4, 5])

        let filtered = CiLogAnalyzer.filterLines(lines, query: "cannot find")
        XCTAssertEqual(filtered.map(\.lineNumber), [4])

        let excerpt = CiLogAnalyzer.extractExcerpt(lines: lines, aroundLine: 4, radius: 1)
        XCTAssertTrue(excerpt.contains("3: WARN: cache miss on swiftpm"))
        XCTAssertTrue(excerpt.contains("4: src/app.swift:42:10: error: cannot find 'foo' in scope"))
        XCTAssertTrue(excerpt.contains("5: Command failed with exit code 1"))
    }

    // MARK: - Stores, Confirmation Gating & App Lock / Logout / Server Switch Memory Wipe

    @MainActor
    func testFileBrowserStoreCachingAndImmediateMemoryWipe() async throws {
        let profile = try ServerProfile(name: "Local", urlString: "https://pa.example.com", kind: .standalone)
        let source = FileBrowserSource.session(
            sessionID: "sess-1",
            hostID: nil,
            title: "Repo",
            cwd: "/srv/repo",
            transport: .structured
        )
        let fake = FakeNativeFileBrowserService()
        let store = NativeFileBrowserStore(service: fake)

        await store.loadDirectory(profile: profile, source: source, dirPath: "")
        await store.loadSearchIndexIfNeeded(profile: profile, source: source)
        await store.openFile(profile: profile, source: source, filePath: "src/app.swift")
        store.searchQuery = "app"

        XCTAssertEqual(store.entries.count, 2)
        XCTAssertEqual(store.activePreview?.path, "src/app.swift")
        XCTAssertEqual(store.cachedDirectoryCount, 1)
        XCTAssertEqual(store.cachedPreviewCount, 1)
        XCTAssertFalse(store.fuzzySearchMatches.isEmpty)

        // Second open hits memory cache without extra network call
        let readCallsBeforeCacheHit = fake.readFileCallCount
        await store.openFile(profile: profile, source: source, filePath: "src/app.swift")
        XCTAssertEqual(fake.readFileCallCount, readCallsBeforeCacheHit)

        // App Lock immediately wipes all memory caches, entries, previews, and search state
        store.setLocked(true)
        XCTAssertTrue(store.entries.isEmpty)
        XCTAssertTrue(store.recursiveIndex.isEmpty)
        XCTAssertNil(store.activePreview)
        XCTAssertNil(store.activeFilePath)
        XCTAssertEqual(store.searchQuery, "")
        XCTAssertEqual(store.cachedDirectoryCount, 0)
        XCTAssertEqual(store.cachedPreviewCount, 0)

        // Refuses network fetches while locked
        let listCallsWhileLocked = fake.listFilesCallCount
        await store.loadDirectory(profile: profile, source: source, dirPath: "")
        XCTAssertEqual(fake.listFilesCallCount, listCallsWhileLocked)

        // Unlock -> reload -> logout wipes immediately
        store.setLocked(false)
        await store.loadDirectory(profile: profile, source: source, dirPath: "")
        await store.openFile(profile: profile, source: source, filePath: "src/app.swift")
        XCTAssertNotNil(store.activePreview)

        store.setAuthenticated(false)
        XCTAssertNil(store.activePreview)
        XCTAssertEqual(store.cachedDirectoryCount, 0)
        XCTAssertEqual(store.cachedPreviewCount, 0)

        // Server switch & delete also wipe immediately
        store.setAuthenticated(true)
        await store.openFile(profile: profile, source: source, filePath: "src/app.swift")
        XCTAssertNotNil(store.activePreview)
        store.handleServerSwitched()
        XCTAssertNil(store.activePreview)
        XCTAssertEqual(store.cachedPreviewCount, 0)

        await store.openFile(profile: profile, source: source, filePath: "src/app.swift")
        store.handleServerDeleted()
        XCTAssertNil(store.activePreview)
        XCTAssertEqual(store.cachedPreviewCount, 0)
    }

    @MainActor
    func testCiLogStoreErrorJumpSendGateAndMemoryWipe() async throws {
        let profile = try ServerProfile(name: "Local", urlString: "https://pa.example.com", kind: .standalone)
        let req = CiLogViewerRequest(watchID: "w-1", repoName: "repo", branch: "main", state: .failed)
        let fake = FakeNativeOpsService()
        let store = NativeCiLogStore(service: fake)

        await store.load(profile: profile, request: req)
        XCTAssertEqual(store.errorLineNumbers, [2, 4])
        XCTAssertEqual(store.jumpToNextError(), 2)
        XCTAssertEqual(store.jumpToNextError(), 4)
        XCTAssertEqual(store.jumpToNextError(), 2)

        // Explicit user action required before sending failure to agent
        let deniedAuto = await store.sendFailureToAgent(profile: profile, request: req, explicitUserAction: false)
        XCTAssertNil(deniedAuto)
        XCTAssertEqual(fake.sendFailureCallCount, 0)

        let sent = await store.sendFailureToAgent(profile: profile, request: req, explicitUserAction: true)
        XCTAssertEqual(sent?.ok, true)
        XCTAssertEqual(fake.sendFailureCallCount, 1)

        // App Lock wipes logs immediately and refuses sending/loading
        store.setLocked(true)
        XCTAssertNil(store.response)
        XCTAssertTrue(store.lines.isEmpty)
        XCTAssertTrue(store.errorLineNumbers.isEmpty)
        XCTAssertEqual(store.copyableExcerpt(), "")

        let deniedLocked = await store.sendFailureToAgent(profile: profile, request: req, explicitUserAction: true)
        XCTAssertNil(deniedLocked)
        XCTAssertEqual(fake.sendFailureCallCount, 1)

        // Logout & server switch wipe immediately
        store.setLocked(false)
        await store.load(profile: profile, request: req)
        XCTAssertFalse(store.lines.isEmpty)
        store.setAuthenticated(false)
        XCTAssertTrue(store.lines.isEmpty)

        store.setAuthenticated(true)
        await store.load(profile: profile, request: req)
        store.handleServerSwitched()
        XCTAssertTrue(store.lines.isEmpty)
    }

    @MainActor
    func testOpsConsoleStoreConfirmationGateToggleAndMemoryWipe() async throws {
        let profile = try ServerProfile(name: "Local", urlString: "https://pa.example.com", kind: .standalone)
        let fake = FakeNativeOpsService()
        let store = NativeOpsConsoleStore(service: fake)

        await store.refresh(profile: profile, hostID: nil)
        XCTAssertEqual(store.cronJobs.count, 1)
        XCTAssertEqual(store.webhooks.count, 1)
        XCTAssertEqual(store.ciBuilds.count, 1)

        await store.loadRuns(forJobID: "cron-1", profile: profile)
        XCTAssertEqual(store.runsByJobID["cron-1"]?.count, 1)

        // Pause job updates in-memory state cleanly
        let toggled = await store.toggleCronJobEnabled(jobID: "cron-1", enabled: false, profile: profile)
        XCTAssertTrue(toggled)
        XCTAssertEqual(store.cronJobs.first?.enabled, false)

        // Manual run strictly refuses without explicit user confirmation
        let unconfirmed = await store.triggerManualCronRun(jobID: "cron-1", explicitUserConfirmed: false, profile: profile)
        XCTAssertNil(unconfirmed)
        XCTAssertEqual(fake.triggerRunCallCount, 0)

        let confirmed = await store.triggerManualCronRun(jobID: "cron-1", explicitUserConfirmed: true, profile: profile)
        XCTAssertNotNil(confirmed)
        XCTAssertEqual(fake.triggerRunCallCount, 1)
        XCTAssertEqual(store.runsByJobID["cron-1"]?.first?.id, confirmed?.id)

        // App Lock wipes all cron jobs, runs, webhooks, deliveries, and CI builds immediately
        store.setLocked(true)
        XCTAssertTrue(store.cronJobs.isEmpty)
        XCTAssertTrue(store.runsByJobID.isEmpty)
        XCTAssertTrue(store.webhooks.isEmpty)
        XCTAssertTrue(store.deliveriesByWebhookID.isEmpty)
        XCTAssertTrue(store.ciBuilds.isEmpty)

        // Mutations refused while locked
        let lockedToggle = await store.toggleCronJobEnabled(jobID: "cron-1", enabled: true, profile: profile)
        XCTAssertFalse(lockedToggle)
        let lockedRun = await store.triggerManualCronRun(jobID: "cron-1", explicitUserConfirmed: true, profile: profile)
        XCTAssertNil(lockedRun)
        XCTAssertEqual(fake.triggerRunCallCount, 1)

        // Logout & server switch wipe immediately
        store.setLocked(false)
        await store.refresh(profile: profile, hostID: nil)
        XCTAssertFalse(store.cronJobs.isEmpty)
        store.setAuthenticated(false)
        XCTAssertTrue(store.cronJobs.isEmpty)
        XCTAssertTrue(store.webhooks.isEmpty)

        store.setAuthenticated(true)
        await store.refresh(profile: profile, hostID: nil)
        store.handleServerSwitched()
        XCTAssertTrue(store.cronJobs.isEmpty)
        XCTAssertTrue(store.ciBuilds.isEmpty)
    }

    func testPA395AppLockPoliciesAndNativeChatMemoryPrefill() {
        XCTAssertTrue(AppLockPolicy.allowsFileBrowserPresentation(isLocked: false))
        XCTAssertFalse(AppLockPolicy.allowsFileBrowserPresentation(isLocked: true))
        XCTAssertTrue(AppLockPolicy.allowsFileBrowserNetworkActivity(isLocked: false))
        XCTAssertFalse(AppLockPolicy.allowsFileBrowserNetworkActivity(isLocked: true))
        XCTAssertTrue(AppLockPolicy.allowsCiLogViewerPresentation(isLocked: false))
        XCTAssertFalse(AppLockPolicy.allowsCiLogViewerPresentation(isLocked: true))
        XCTAssertTrue(AppLockPolicy.allowsOpsConsolePresentation(isLocked: false))
        XCTAssertFalse(AppLockPolicy.allowsOpsConsolePresentation(isLocked: true))
        XCTAssertTrue(AppLockPolicy.allowsOpsMutation(isLocked: false))
        XCTAssertFalse(AppLockPolicy.allowsOpsMutation(isLocked: true))
    }

    func testPocketAgentCronRunTranscriptRoutingMirrorsRealServerShapes() throws {
        // 1. Canonical server JSON for a Pocket Agent cron run (`apps/server/src/cron/index.ts`):
        //    `agent: "pocketagent"`, `sessionId: "planner_<chatId>"`, `agentSessionId: "<chatId>"`.
        let serverPocketAgentRunJSON = """
        {
          "id": "run-pa-1",
          "jobId": "cron-pa-1",
          "jobName": "Daily Brief",
          "agent": "pocketagent",
          "status": "succeeded",
          "trigger": "schedule",
          "scheduledFor": 1735200000000,
          "startedAt": 1735200001000,
          "finishedAt": 1735200040000,
          "sessionId": "planner_pchat-abc123",
          "agentSessionId": "pchat-abc123",
          "cwd": "/srv/repo",
          "error": null
        }
        """
        let decoded = try JSONDecoder().decode(OpsCronRunItem.self, from: Data(serverPocketAgentRunJSON.utf8))
        XCTAssertEqual(decoded.transcriptHashRoute(hostID: nil), "#/planner/pchat-abc123")
        XCTAssertEqual(decoded.transcriptHashRoute(hostID: "homesrv"), "#/h/homesrv/planner/pchat-abc123")

        // 2. Fallback when `agentSessionId` is absent: strips the `"planner_"` prefix from `sessionId`.
        let prefixedOnly = OpsCronRunItem(
            id: "run-pa-2",
            jobId: "cron-pa-1",
            jobName: "Daily Brief",
            agent: "pocketagent",
            status: "running",
            trigger: "manual",
            scheduledFor: 0,
            startedAt: 0,
            sessionId: "planner_pchat-xyz789",
            agentSessionId: nil
        )
        XCTAssertEqual(prefixedOnly.transcriptHashRoute(hostID: nil), "#/planner/pchat-xyz789")
        XCTAssertEqual(prefixedOnly.transcriptHashRoute(hostID: "dev01"), "#/h/dev01/planner/pchat-xyz789")

        // 3. `pocket:<workspaceId>` agent format or any run with `"planner_"` sessionId prefix.
        let workspacePrefixedAgent = OpsCronRunItem(
            id: "run-pa-3",
            jobId: "cron-pa-2",
            jobName: "Vault Triage",
            agent: "pocket:ws-notes",
            status: "succeeded",
            trigger: "schedule",
            scheduledFor: 0,
            startedAt: 0,
            sessionId: "planner_pchat-vault-1",
            agentSessionId: "pchat-vault-1"
        )
        XCTAssertEqual(workspacePrefixedAgent.transcriptHashRoute(hostID: nil), "#/planner/pchat-vault-1")

        // 4. Bare `"planner_"` with no chat ID returns nil instead of a broken empty route.
        let emptyPrefixed = OpsCronRunItem(
            id: "run-pa-4",
            jobId: "cron-pa-1",
            jobName: "Broken",
            agent: "pocketagent",
            status: "failed",
            trigger: "schedule",
            scheduledFor: 0,
            startedAt: 0,
            sessionId: "planner_",
            agentSessionId: nil
        )
        XCTAssertNil(emptyPrefixed.transcriptHashRoute(hostID: nil))
    }

    @MainActor
    func testHubOpsConsoleRequiresExplicitHostSelectionBeforeCronOrWebhookCalls() async throws {
        let hubProfile = try ServerProfile(name: "Hub", urlString: "https://hub.example.com", kind: .hub)
        let fake = FakeNativeOpsService()
        let store = NativeOpsConsoleStore(service: fake)

        XCTAssertTrue(NativeOpsConsoleStore.requiresHostSelection(for: hubProfile, hostID: nil))
        XCTAssertTrue(NativeOpsConsoleStore.requiresHostSelection(for: hubProfile, hostID: "   "))
        XCTAssertFalse(NativeOpsConsoleStore.requiresHostSelection(for: hubProfile, hostID: "dev01"))

        // Refreshing on a Hub with no selected host must NOT hit cron or webhook routes,
        // while still loading Hub-wide aggregate CI builds.
        await store.refresh(profile: hubProfile, hostID: nil)
        XCTAssertTrue(store.requiresHostSelection)
        XCTAssertEqual(fake.fetchCronJobsCallCount, 0)
        XCTAssertEqual(fake.fetchWebhooksCallCount, 0)
        XCTAssertEqual(fake.fetchCiBuildsCallCount, 1)
        XCTAssertTrue(store.cronJobs.isEmpty)
        XCTAssertTrue(store.webhooks.isEmpty)
        XCTAssertEqual(store.ciBuilds.count, 1)

        // All per-host actions refuse with zero network calls when no Hub host is selected.
        await store.loadRuns(forJobID: "cron-1", profile: hubProfile)
        await store.loadDeliveries(forWebhookID: "wh-1", profile: hubProfile)
        let toggledWithoutHost = await store.toggleCronJobEnabled(jobID: "cron-1", enabled: false, profile: hubProfile)
        let triggeredWithoutHost = await store.triggerManualCronRun(
            jobID: "cron-1",
            explicitUserConfirmed: true,
            profile: hubProfile
        )
        XCTAssertFalse(toggledWithoutHost)
        XCTAssertNil(triggeredWithoutHost)
        XCTAssertEqual(fake.fetchCronRunsCallCount, 0)
        XCTAssertEqual(fake.fetchWebhookDeliveriesCallCount, 0)
        XCTAssertEqual(fake.toggleEnabledCallCount, 0)
        XCTAssertEqual(fake.triggerRunCallCount, 0)

        // Direct client-level guard also rejects Hub cron/webhook requests with nil hostID.
        let client = NativeOpsClient(cookieProvider: StubOpsCookieProvider())
        do {
            _ = try await client.fetchCronJobs(profile: hubProfile, hostID: nil)
            XCTFail("Expected NativeOpsError.hostSelectionRequired")
        } catch let err as NativeOpsError {
            XCTAssertEqual(err, .hostSelectionRequired)
        }
        do {
            _ = try await client.fetchWebhooks(profile: hubProfile, hostID: "")
            XCTFail("Expected NativeOpsError.hostSelectionRequired")
        } catch let err as NativeOpsError {
            XCTAssertEqual(err, .hostSelectionRequired)
        }

        // Selecting an explicit host enables cron & webhook inspection and actions cleanly.
        await store.refresh(profile: hubProfile, hostID: "dev01")
        XCTAssertFalse(store.requiresHostSelection)
        XCTAssertEqual(store.selectedHostID, "dev01")
        XCTAssertEqual(fake.fetchCronJobsCallCount, 1)
        XCTAssertEqual(fake.fetchWebhooksCallCount, 1)
        XCTAssertEqual(store.cronJobs.count, 1)
        XCTAssertEqual(store.webhooks.count, 1)
    }
}

// MARK: - Test Doubles

private final class FakeNativeFileBrowserService: NativeFileBrowserService, @unchecked Sendable {
    var listFilesCallCount = 0
    var readFileCallCount = 0

    func listFiles(
        profile: ServerProfile,
        source: FileBrowserSource,
        dirPath: String,
        recursive: Bool,
        limit: Int
    ) async throws -> WorkspaceFileListResponseDTO {
        listFilesCallCount += 1
        return WorkspaceFileListResponseDTO(
            cwd: "/srv/repo",
            path: dirPath,
            entries: [
                WorkspaceFileEntryDTO(path: "src", name: "src", kind: .dir),
                WorkspaceFileEntryDTO(path: "src/app.swift", name: "app.swift", kind: .file, size: 128, extension: "swift"),
            ],
            truncated: false
        )
    }

    func readFile(
        profile: ServerProfile,
        source: FileBrowserSource,
        filePath: String,
        maxBytes: Int
    ) async throws -> WorkspaceFilePreviewResponseDTO {
        readFileCallCount += 1
        return WorkspaceFilePreviewResponseDTO(
            cwd: "/srv/repo",
            path: filePath,
            name: "app.swift",
            size: 32,
            language: "swift",
            content: "let greeting = \"hello\"\nprint(greeting)",
            truncated: false,
            lineCount: 2,
            mtimeMs: 1_735_200_000_000
        )
    }
}

private final class StubOpsCookieProvider: SessionCookieProvider, @unchecked Sendable {
    func cookieHeader(for url: URL) async -> String? {
        "pocketagent_hub_sid=test-cookie"
    }
}

private final class FakeNativeOpsService: NativeOpsService, @unchecked Sendable {
    var fetchCiBuildsCallCount = 0
    var fetchCronJobsCallCount = 0
    var fetchCronRunsCallCount = 0
    var fetchWebhooksCallCount = 0
    var fetchWebhookDeliveriesCallCount = 0
    var toggleEnabledCallCount = 0
    var sendFailureCallCount = 0
    var triggerRunCallCount = 0

    func fetchCiBuilds(profile: ServerProfile, hostID: String?) async throws -> [OpsCiBuildWatchItem] {
        fetchCiBuildsCallCount += 1
        return [
            OpsCiBuildWatchItem(
                watchID: "w-1",
                hostID: hostID,
                repoName: "agents-remote-control",
                branch: "epic/pa-392",
                sha: "1234567890abcdef",
                state: .failed,
                primaryBuildKey: "PA-CI-1",
                sessionID: "sess-1",
                chatTitle: "Batch 7C",
                chatRoute: "#/s/sess-1"
            ),
        ]
    }

    func fetchCiBuildLogs(
        profile: ServerProfile,
        hostID: String?,
        watchID: String,
        buildKey: String?,
        maxLines: Int
    ) async throws -> CiBuildLogsResponseDTO {
        CiBuildLogsResponseDTO(
            watchId: watchID,
            buildKey: buildKey ?? "PA-CI-1",
            kind: "bamboo",
            state: .failed,
            repoName: "agents-remote-control",
            branch: "epic/pa-392",
            sha: "1234567890abcdef",
            ciUrl: nil,
            jobs: ["Test"],
            logs: "Step 1\nerror: build broke\nStep 3\nCommand failed with exit code 1",
            truncated: false,
            lineCount: 4,
            byteCount: 70,
            fetchedAt: 1_735_200_000_000
        )
    }

    func sendCiFailureToAgent(
        profile: ServerProfile,
        hostID: String?,
        watchID: String,
        buildKey: String?
    ) async throws -> CiSendFailureOutcomeDTO {
        sendFailureCallCount += 1
        return CiSendFailureOutcomeDTO(
            ok: true,
            watchId: watchID,
            buildKey: buildKey ?? "PA-CI-1",
            chatKind: "session",
            sessionId: "sess-1",
            chatId: nil,
            resumed: false,
            delivery: "sent",
            position: nil,
            truncated: false,
            lineCount: 4,
            byteCount: 70,
            jobs: ["Test"]
        )
    }

    func fetchCronJobs(profile: ServerProfile, hostID: String?) async throws -> [OpsCronJobItem] {
        fetchCronJobsCallCount += 1
        return [
            OpsCronJobItem(
                id: "cron-1",
                name: "Nightly Smoke",
                enabled: true,
                cronExpr: "0 3 * * *",
                timeZone: "UTC",
                cwd: "/srv/repo",
                workspaceLabel: "repo",
                agent: "claude",
                agentDisplayName: "Claude Code",
                skipPermissionsEnabled: true,
                prompt: "Run smoke checks"
            ),
        ]
    }

    func fetchCronJobRuns(
        profile: ServerProfile,
        hostID: String?,
        jobID: String,
        limit: Int
    ) async throws -> [OpsCronRunItem] {
        fetchCronRunsCallCount += 1
        return [
            OpsCronRunItem(
                id: "run-0",
                jobId: jobID,
                jobName: "Nightly Smoke",
                agent: "claude",
                status: "completed",
                trigger: "scheduled",
                scheduledFor: 1_735_200_000_000,
                startedAt: 1_735_200_001_000,
                finishedAt: 1_735_200_010_000,
                sessionId: "sess-1"
            ),
        ]
    }

    func setCronJobEnabled(
        profile: ServerProfile,
        hostID: String?,
        jobID: String,
        enabled: Bool
    ) async throws -> OpsCronJobItem {
        toggleEnabledCallCount += 1
        return OpsCronJobItem(
            id: jobID,
            name: "Nightly Smoke",
            enabled: enabled,
            cronExpr: "0 3 * * *",
            timeZone: "UTC",
            cwd: "/srv/repo",
            workspaceLabel: "repo",
            agent: "claude",
            agentDisplayName: "Claude Code",
            skipPermissionsEnabled: true,
            prompt: "Run smoke checks"
        )
    }

    func triggerCronJobRun(
        profile: ServerProfile,
        hostID: String?,
        jobID: String
    ) async throws -> OpsCronRunItem {
        triggerRunCallCount += 1
        return OpsCronRunItem(
            id: "run-manual-\(triggerRunCallCount)",
            jobId: jobID,
            jobName: "Nightly Smoke",
            agent: "claude",
            status: "running",
            trigger: "manual",
            scheduledFor: 1_735_200_100_000,
            startedAt: 1_735_200_100_000,
            sessionId: "sess-manual"
        )
    }

    func fetchWebhooks(profile: ServerProfile, hostID: String?) async throws -> [OpsWebhookItem] {
        fetchWebhooksCallCount += 1
        return [
            OpsWebhookItem(
                id: "wh-1",
                name: "Jira Triage",
                slug: "jira-triage",
                enabled: true,
                type: "jira",
                deliveryPath: "/api/webhooks/in/jira-triage",
                authMode: "hmac-sha256",
                hasToken: true,
                cwd: "/srv/repo",
                workspaceLabel: "repo",
                agent: "claude",
                agentDisplayName: "Claude Code"
            ),
        ]
    }

    func fetchWebhookDeliveries(
        profile: ServerProfile,
        hostID: String?,
        webhookID: String,
        limit: Int
    ) async throws -> [OpsWebhookDeliveryItem] {
        fetchWebhookDeliveriesCallCount += 1
        return []
    }
}
