import Foundation
import XCTest
@testable import PocketAgentCore

final class NativeChatParityTests: XCTestCase {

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

    @MainActor
    private func waitUntil(_ condition: () -> Bool) async {
        for _ in 0..<50 {
            if condition() { return }
            await Task.yield()
        }
        for _ in 0..<50 {
            if condition() { return }
            try? await Task.sleep(nanoseconds: 2_000_000)
        }
    }

    // MARK: - Part 1: Latest Button Scroll Policy

    func testLatestScrollPolicyPinnedUnpinnedAndLockGating() {
        // Short transcript that fits without scrolling is always considered pinned.
        XCTAssertTrue(NativeChatLatestScrollPolicy.isPinnedToBottom(
            documentHeight: 300,
            viewportHeight: 500,
            distanceFromBottom: 120
        ))
        XCTAssertTrue(NativeChatLatestScrollPolicy.isPinnedToBottom(
            documentHeight: 503,
            viewportHeight: 500,
            distanceFromBottom: 3
        ))

        // Scrollable transcript within 28 pt tolerance is pinned; beyond 28 pt shows Latest.
        XCTAssertTrue(NativeChatLatestScrollPolicy.isPinnedToBottom(
            documentHeight: 2000,
            viewportHeight: 600,
            distanceFromBottom: 28
        ))
        XCTAssertFalse(NativeChatLatestScrollPolicy.isPinnedToBottom(
            documentHeight: 2000,
            viewportHeight: 600,
            distanceFromBottom: 29
        ))

        // Button visibility rules: hidden when locked, empty, or pinned; visible otherwise.
        XCTAssertFalse(NativeChatLatestScrollPolicy.shouldShowLatestButton(
            isPinnedToBottom: true,
            hasTimelineContent: true,
            isLocked: false
        ))
        XCTAssertFalse(NativeChatLatestScrollPolicy.shouldShowLatestButton(
            isPinnedToBottom: false,
            hasTimelineContent: false,
            isLocked: false
        ))
        XCTAssertFalse(NativeChatLatestScrollPolicy.shouldShowLatestButton(
            isPinnedToBottom: false,
            hasTimelineContent: true,
            isLocked: true
        ))
        XCTAssertTrue(NativeChatLatestScrollPolicy.shouldShowLatestButton(
            isPinnedToBottom: false,
            hasTimelineContent: true,
            isLocked: false
        ))
    }

    // MARK: - Part 2: Model, Effort & Thinking Parsing, Formatting & Wire Encoding

    func testModelsAvailableAndEffortChangedEventParsingPreservesFreeFormLevels() throws {
        let modelsPayload: [String: Any] = [
            "kind": "models_available",
            "models": [
                [
                    "value": "claude-opus-4-6",
                    "displayName": "Opus 4.6",
                    "description": "Deep reasoning",
                    "group": "Anthropic",
                    "supportsEffort": true,
                    "supportedEffortLevels": ["minimal", "medium", "ultra"],
                ],
                [
                    "value": "gpt-fast",
                    "displayName": "Fast",
                    "supportsEffort": false,
                ],
            ],
        ]

        let parsedModels = NativeChatEventParser.parse(dictionary: modelsPayload)
        guard case .modelsAvailable(let models)? = parsedModels else {
            return XCTFail("Expected .modelsAvailable, got \(String(describing: parsedModels))")
        }
        XCTAssertEqual(models.count, 2)
        XCTAssertEqual(models[0].value, "claude-opus-4-6")
        XCTAssertEqual(models[0].displayName, "Opus 4.6")
        XCTAssertEqual(models[0].description, "Deep reasoning")
        XCTAssertEqual(models[0].group, "Anthropic")
        XCTAssertTrue(models[0].supportsEffort)
        XCTAssertEqual(models[0].supportedEffortLevels, ["minimal", "medium", "ultra"])
        XCTAssertFalse(models[1].supportsEffort)
        XCTAssertEqual(models[1].supportedEffortLevels, [])

        // Free-form effort value and explicit null -> nil ("Default").
        let setEffort = NativeChatEventParser.parse(dictionary: [
            "kind": "effort_changed",
            "effort": "ultra",
        ])
        XCTAssertEqual(setEffort, .effortChanged(effort: "ultra"))

        let clearEffort = NativeChatEventParser.parse(dictionary: [
            "kind": "effort_changed",
            "effort": NSNull(),
        ])
        XCTAssertEqual(clearEffort, .effortChanged(effort: nil))
    }

    func testCompactModelAndEffortLabelHidesEffortWhenUnsupported() {
        XCTAssertEqual(
            NativeChatHeaderFormatter.compactModelAndEffortLabel(
                modelLabel: "Sonnet",
                supportsEffort: false,
                effort: "high",
                thinkingEnabled: false
            ),
            "Sonnet"
        )
        XCTAssertEqual(
            NativeChatHeaderFormatter.compactModelAndEffortLabel(
                modelLabel: "Opus 4.6",
                supportsEffort: true,
                effort: nil,
                thinkingEnabled: true
            ),
            "Opus 4.6"
        )
        XCTAssertEqual(
            NativeChatHeaderFormatter.compactModelAndEffortLabel(
                modelLabel: "Opus 4.6",
                supportsEffort: true,
                effort: "xhigh",
                thinkingEnabled: true
            ),
            "Opus 4.6 · Extra high"
        )
        XCTAssertEqual(
            NativeChatHeaderFormatter.compactModelAndEffortLabel(
                modelLabel: "Opus 4.6",
                supportsEffort: true,
                effort: "ultra",
                thinkingEnabled: true
            ),
            "Opus 4.6 · Ultra"
        )
        XCTAssertEqual(
            NativeChatHeaderFormatter.compactModelAndEffortLabel(
                modelLabel: "Opus 4.6",
                supportsEffort: true,
                effort: "high",
                thinkingEnabled: false
            ),
            "Opus 4.6 · Think off"
        )
    }

    func testPlannerModelCatalogMappingAndSettingsPatchJSONEncoding() throws {
        let providers = [
            NativePlannerProviderCatalogItem(id: "p-anth", label: "Anthropic", sortOrder: 1),
            NativePlannerProviderCatalogItem(id: "p-img", label: "Images", sortOrder: 2),
        ]
        let models = [
            NativePlannerModelCatalogItem(
                id: "m-1",
                providerID: "p-anth",
                modelID: "claude-opus-4-6",
                label: "Opus 4.6",
                supportsEffort: true,
                capabilities: ["chat"],
                sortOrder: 1
            ),
            NativePlannerModelCatalogItem(
                id: "m-whisper",
                providerID: "p-anth",
                modelID: "whisper-1",
                label: "Whisper",
                supportsEffort: false,
                capabilities: ["transcription"],
                sortOrder: 2
            ),
            NativePlannerModelCatalogItem(
                id: "m-img",
                providerID: "p-img",
                modelID: "imagen-4",
                label: "Imagen 4",
                supportsEffort: false,
                capabilities: ["image"],
                sortOrder: 1
            ),
        ]

        // Default excludes image-only models (matching web `toPlannerModelInfos` default).
        let chatOnly = NativePlannerModelMapper.toModelInfos(models: models, providers: providers)
        XCTAssertEqual(chatOnly.map(\.value), ["m-1"])
        XCTAssertEqual(chatOnly[0].resolvedModel, "claude-opus-4-6")

        // Pocket Agent chat picker passes `includeImageModels: true` (matching `PlannerChatPane.tsx`).
        let mapped = NativePlannerModelMapper.toModelInfos(
            models: models,
            providers: providers,
            includeImageModels: true
        )
        XCTAssertEqual(mapped.map(\.value), ["m-1", "m-img"])
        XCTAssertEqual(mapped.map(\.resolvedModel), ["claude-opus-4-6", "imagen-4"])
        XCTAssertEqual(mapped[0].group, "Anthropic")
        XCTAssertTrue(mapped[0].supportsEffort)
        XCTAssertEqual(mapped[0].supportedEffortLevels, NativePlannerModelMapper.defaultPlannerEffortLevels)
        XCTAssertFalse(mapped[0].imageOnly)
        XCTAssertTrue(mapped[1].imageOnly)
        XCTAssertFalse(mapped[1].supportsEffort)
        XCTAssertEqual(mapped[1].supportedEffortLevels, [])

        // Verify explicit JSON null for Default effort vs omitted .unchanged.
        let resetPatch = NativePlannerChatSettingsPatch(effort: .null, thinking: true)
        let resetData = try JSONEncoder().encode(resetPatch)
        let resetObj = try XCTUnwrap(JSONSerialization.jsonObject(with: resetData) as? [String: Any])
        XCTAssertTrue(resetObj["effort"] is NSNull)
        XCTAssertEqual(resetObj["thinking"] as? Bool, true)
        XCTAssertNil(resetObj["modelId"])

        let modelOnlyPatch = NativePlannerChatSettingsPatch(modelID: "claude-opus-4-6")
        let modelOnlyData = try JSONEncoder().encode(modelOnlyPatch)
        let modelOnlyObj = try XCTUnwrap(JSONSerialization.jsonObject(with: modelOnlyData) as? [String: Any])
        XCTAssertEqual(modelOnlyObj["modelId"] as? String, "claude-opus-4-6")
        XCTAssertNil(modelOnlyObj["effort"])
        XCTAssertNil(modelOnlyObj["thinking"])
    }

    func testWSSetModelEffortAndLocalCommandFrameEncoding() throws {
        let modelFrame = try XCTUnwrap(
            NativeChatRequestBuilder.encodeWSSetModelFrame(sessionID: "sess-1", model: "claude-sonnet-4-6")
        )
        let modelDict = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(modelFrame.utf8)) as? [String: Any])
        XCTAssertEqual(modelDict["type"] as? String, "model")
        XCTAssertEqual(modelDict["sessionId"] as? String, "sess-1")
        XCTAssertEqual(modelDict["model"] as? String, "claude-sonnet-4-6")

        let defaultEffortFrame = try XCTUnwrap(
            NativeChatRequestBuilder.encodeWSSetEffortFrame(sessionID: "sess-1", effort: nil)
        )
        let defaultEffortDict = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(defaultEffortFrame.utf8)) as? [String: Any])
        XCTAssertEqual(defaultEffortDict["type"] as? String, "effort")
        XCTAssertEqual(defaultEffortDict["sessionId"] as? String, "sess-1")
        XCTAssertTrue(defaultEffortDict["effort"] is NSNull)

        let customEffortFrame = try XCTUnwrap(
            NativeChatRequestBuilder.encodeWSSetEffortFrame(sessionID: "sess-1", effort: "ultra")
        )
        let customEffortDict = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(customEffortFrame.utf8)) as? [String: Any])
        XCTAssertEqual(customEffortDict["type"] as? String, "effort")
        XCTAssertEqual(customEffortDict["sessionId"] as? String, "sess-1")
        XCTAssertEqual(customEffortDict["effort"] as? String, "ultra")

        let localCmdFrame = try XCTUnwrap(
            NativeChatRequestBuilder.encodeWSLocalCommandFrame(sessionID: "sess-1", name: "compact", args: "keep tests")
        )
        let localCmdDict = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(localCmdFrame.utf8)) as? [String: Any])
        XCTAssertEqual(localCmdDict["type"] as? String, "local_command")
        XCTAssertEqual(localCmdDict["sessionId"] as? String, "sess-1")
        XCTAssertEqual(localCmdDict["name"] as? String, "compact")
        XCTAssertEqual(localCmdDict["args"] as? String, "keep tests")
    }

    // MARK: - Part 3: Resume Finished Chats, Model Override & Double-Send Guard

    func testResumePolicyCodingSessionConversationAndApprovalCarryOver() throws {
        let endedTarget = FastPathTargetSelection.codingSession(
            sessionID: "sess-old",
            hostID: "agent-02",
            title: "Redesign macOS chat",
            agentDisplayName: "Claude Code",
            cwd: "/src/repo",
            isLive: false,
            skipPermissionsEnabled: false
        )

        // 1. Boot-resuming waits rather than starting another session.
        let bootResumingMeta = NativeChatSessionMetadata(
            id: "sess-old",
            agent: "claude",
            cwd: "/src/repo",
            agentSessionId: "ag-123",
            resuming: true,
            resumingReason: "Restoring after host restart"
        )
        let bootState = NativeChatResumePolicy.resolveState(
            target: endedTarget,
            sessionIsLive: false,
            sessionMetadata: bootResumingMeta,
            conversationMetadata: nil,
            transcriptAgentSessionID: nil,
            transcriptCwd: nil,
            isLoadingHistory: false,
            hasLoadedMetadata: true
        )
        XCTAssertEqual(bootState, .bootResuming(reason: "Restoring after host restart"))

        // 2. Resumable ended coding session WITHOUT skipPermissions NEVER turns it on.
        let safeEndedMeta = NativeChatSessionMetadata(
            id: "sess-old",
            title: "Redesign macOS chat",
            agent: "claude",
            agentDisplayName: "Claude Code",
            cwd: "/src/repo",
            transport: "structured",
            agentSessionId: "ag-123",
            skipPermissionsEnabled: false
        )
        let safeState = NativeChatResumePolicy.resolveState(
            target: endedTarget,
            sessionIsLive: false,
            sessionMetadata: safeEndedMeta,
            conversationMetadata: nil,
            transcriptAgentSessionID: nil,
            transcriptCwd: nil,
            isLoadingHistory: false,
            hasLoadedMetadata: true
        )
        guard case .canResume(let safeDesc) = safeState else {
            return XCTFail("Expected .canResume, got \(safeState)")
        }
        XCTAssertEqual(safeDesc.agent, "claude")
        XCTAssertEqual(safeDesc.cwd, "/src/repo")
        XCTAssertEqual(safeDesc.resumeAgentSessionID, "ag-123")
        XCTAssertFalse(safeDesc.skipPermissions)

        let payload = NativeChatResumePolicy.buildRequestPayload(
            descriptor: safeDesc,
            model: "claude-opus-4-6",
            effort: .value("high")
        )
        XCTAssertEqual(payload.transport, "structured")
        XCTAssertFalse(payload.forkSession)
        XCTAssertFalse(payload.skipPermissions)
        XCTAssertEqual(payload.resumeAgentSessionId, "ag-123")
        XCTAssertEqual(payload.model, "claude-opus-4-6")
        XCTAssertEqual(payload.effort, .value("high"))

        let encoded = try JSONEncoder().encode(payload)
        let json = try XCTUnwrap(JSONSerialization.jsonObject(with: encoded) as? [String: Any])
        XCTAssertEqual(json["forkSession"] as? Bool, false)
        XCTAssertEqual(json["transport"] as? String, "structured")
        XCTAssertEqual(json["skipPermissions"] as? Bool, false)
        XCTAssertEqual(json["resumeAgentSessionId"] as? String, "ag-123")
        XCTAssertEqual(json["model"] as? String, "claude-opus-4-6")
        XCTAssertEqual(json["effort"] as? String, "high")

        // 3. Resumable ended coding session WITH skipPermissions carries it over faithfully.
        let autoMeta = NativeChatSessionMetadata(
            id: "sess-old",
            title: "Auto session",
            agent: "claude",
            cwd: "/src/repo",
            transport: "structured",
            agentSessionId: "ag-456",
            skipPermissionsEnabled: true
        )
        let autoState = NativeChatResumePolicy.resolveState(
            target: endedTarget,
            sessionIsLive: false,
            sessionMetadata: autoMeta,
            conversationMetadata: nil,
            transcriptAgentSessionID: nil,
            transcriptCwd: nil,
            isLoadingHistory: false,
            hasLoadedMetadata: true
        )
        guard case .canResume(let autoDesc) = autoState else {
            return XCTFail("Expected .canResume for skipPermissions session")
        }
        XCTAssertTrue(autoDesc.skipPermissions)

        // 4. Ended coding session missing agentSessionId explains why it cannot resume.
        let noIDMeta = NativeChatSessionMetadata(
            id: "sess-old",
            agent: "claude",
            cwd: "/src/repo",
            transport: "structured",
            agentSessionId: nil
        )
        let cannotState = NativeChatResumePolicy.resolveState(
            target: endedTarget,
            sessionIsLive: false,
            sessionMetadata: noIDMeta,
            conversationMetadata: nil,
            transcriptAgentSessionID: nil,
            transcriptCwd: nil,
            isLoadingHistory: false,
            hasLoadedMetadata: true
        )
        guard case .cannotResume(let reason) = cannotState else {
            return XCTFail("Expected .cannotResume when agentSessionId is missing")
        }
        XCTAssertFalse(reason.isEmpty)

        // 5. Past `.conversation` resolves as Claude Code with skipPermissions strictly false.
        let convTarget = FastPathTargetSelection.conversation(
            conversationID: "conv-uuid-7",
            hostID: "agent-02",
            title: String(repeating: "x", count: 200),
            agentDisplayName: "Claude Code",
            cwd: "/src/conv"
        )
        let convState = NativeChatResumePolicy.resolveState(
            target: convTarget,
            sessionIsLive: false,
            sessionMetadata: nil,
            conversationMetadata: NativeChatConversationMetadata(
                id: "conv-uuid-7",
                title: String(repeating: "y", count: 160),
                cwd: "/src/conv"
            ),
            transcriptAgentSessionID: nil,
            transcriptCwd: nil,
            isLoadingHistory: false,
            hasLoadedMetadata: true
        )
        guard case .canResume(let convDesc) = convState else {
            return XCTFail("Expected .canResume for conversation")
        }
        XCTAssertEqual(convDesc.agent, "claude")
        XCTAssertEqual(convDesc.resumeAgentSessionID, "conv-uuid-7")
        XCTAssertFalse(convDesc.skipPermissions)
        XCTAssertEqual(convDesc.title?.count, NativeSessionLauncherLimits.maxTitleLength)
    }

    func testResumeSingleFlightGuardPreventsDoubleSend() {
        var guardState = NativeResumeSingleFlightGuard()
        XCTAssertFalse(guardState.isInFlight)
        XCTAssertTrue(guardState.tryBegin())
        XCTAssertTrue(guardState.isInFlight)
        XCTAssertFalse(guardState.tryBegin(), "Second concurrent send must be rejected")
        guardState.finish()
        XCTAssertFalse(guardState.isInFlight)
        XCTAssertTrue(guardState.tryBegin())
    }

    func testResumeModelResolverClampsUnsupportedEffortAndPreservesExplicitNull() {
        let opus = NativeChatModelInfo(
            value: "claude-opus-4-6",
            displayName: "Opus 4.6",
            supportsEffort: true,
            supportedEffortLevels: ["low", "medium", "high"]
        )
        let haiku = NativeChatModelInfo(
            value: "claude-haiku-4-5",
            displayName: "Haiku 4.5",
            supportsEffort: false,
            supportedEffortLevels: []
        )
        let agent = NativeResumeAgentInfo(
            id: "claude",
            displayName: "Claude Code",
            available: true,
            staticModels: [opus, haiku],
            defaultModel: "claude-opus-4-6",
            defaultEffort: "medium"
        )

        // Switching to Haiku (no effort support) clamps stale transcript effort to nil.
        let haikuState = NativeResumeModelResolver.resolve(
            alive: false,
            canResume: true,
            sessionAgent: "claude",
            resumeModelOverride: "claude-haiku-4-5",
            resumeEffortOverride: .unchanged,
            agents: [agent],
            transcriptModels: [],
            transcriptModel: "claude-opus-4-6",
            transcriptEffort: "high"
        )
        XCTAssertEqual(haikuState.model, "claude-haiku-4-5")
        XCTAssertNil(haikuState.effort)

        // Explicitly choosing Default (.null) sends .null in the resume request.
        let defaultEffortState = NativeResumeModelResolver.resolve(
            alive: false,
            canResume: true,
            sessionAgent: "claude",
            resumeModelOverride: "claude-opus-4-6",
            resumeEffortOverride: .null,
            agents: [agent],
            transcriptModels: [],
            transcriptModel: "claude-opus-4-6",
            transcriptEffort: "high"
        )
        XCTAssertNil(defaultEffortState.effort)
        XCTAssertEqual(defaultEffortState.resumeEffortForRequest, .null)
    }

    func testTabStateReplaceTabMovesInPlaceWithoutOrphaningOldTab() {
        var state = MacSessionTabState()
        let t1 = FastPathTargetSelection.plannerChat(chatID: "p-1", hostID: nil, title: "Planner", workspaceName: nil)
        let oldEnded = FastPathTargetSelection.codingSession(
            sessionID: "s-old",
            hostID: "agent-02",
            title: "Finished chat",
            agentDisplayName: "Claude Code",
            cwd: "/src/repo",
            isLive: false
        )
        let t3 = FastPathTargetSelection.plannerChat(chatID: "p-2", hostID: nil, title: "Second", workspaceName: nil)

        _ = state.openPermanent(t1)
        _ = state.openPermanent(oldEnded)
        _ = state.openPermanent(t3)
        _ = state.selectTab(id: oldEnded.id)

        let resumedLive = FastPathTargetSelection.codingSession(
            sessionID: "s-new",
            hostID: "agent-02",
            title: "Finished chat",
            agentDisplayName: "Claude Code",
            cwd: "/src/repo",
            isLive: true
        )
        let res = state.replaceTab(id: oldEnded.id, with: resumedLive)
        XCTAssertEqual(state.tabs.map(\.id), [t1.id, resumedLive.id, t3.id])
        XCTAssertEqual(state.activeTabID, resumedLive.id)
        XCTAssertEqual(res.closedTabIDs, [oldEnded.id])
    }

    // MARK: - Part 4: Slash Commands, Filtering & Local Interception

    func testSlashFragmentAndFilterRankingMatchesWebOrder() {
        XCTAssertEqual(NativeSlashCommandEngine.slashFragment(in: "/"), "")
        XCTAssertEqual(NativeSlashCommandEngine.slashFragment(in: "/mod"), "mod")
        XCTAssertNil(NativeSlashCommandEngine.slashFragment(in: "/model opus"))
        XCTAssertNil(NativeSlashCommandEngine.slashFragment(in: "hello /model"))

        let commands: [NativeSlashCommandInfo] = [
            NativeSlashCommandInfo(name: "mymodel", description: "Contains mod", source: .custom),
            NativeSlashCommandInfo(name: "model-term", description: "Terminal", source: .builtin, availability: .terminalOnly, availabilityReason: "TUI only"),
            NativeSlashCommandInfo(name: "model-mcp", description: "MCP", source: .mcp),
            NativeSlashCommandInfo(name: "model", description: "Switch model", source: .pocketagent),
            NativeSlashCommandInfo(name: "mode", description: "Switch mode", source: .builtin),
        ]

        let filtered = NativeSlashCommandEngine.filterCommands(commands, fragment: "mod")
        // Prefix runnable in source order (builtin -> pocketagent -> mcp), then prefix terminal-only, then substring.
        XCTAssertEqual(filtered.map(\.name), ["mode", "model", "model-mcp", "model-term", "mymodel"])
        XCTAssertNil(NativeSlashCommandEngine.pickText(for: commands[1]), "Terminal-only commands must not be pickable")
        XCTAssertEqual(NativeSlashCommandEngine.pickText(for: commands[3]), "/model ")
    }

    func testCachedAgentCommandsFallbackAndStaleNotices() {
        let cachedCmd = NativeSlashCommandInfo(name: "review", description: "Review diff", source: .builtin)
        let exactCached = NativeCachedAgentCommands(commands: [cachedCmd], exactCwd: true, updatedAt: 1000)
        let otherCached = NativeCachedAgentCommands(commands: [cachedCmd], exactCwd: false, updatedAt: 1000)

        // Before live commands arrive -> uses cached commands with stale notice.
        let beforeLive = NativeSlashCommandEngine.resolveEffectiveCommands(
            liveCommands: [],
            commandsLive: false,
            sessionAlive: true,
            cached: exactCached
        )
        XCTAssertTrue(beforeLive.isStale)
        XCTAssertEqual(beforeLive.staleNotice, NativeSlashCommandEngine.staleCachedNotice)
        XCTAssertEqual(beforeLive.commands, [cachedCmd])

        let otherWorkspace = NativeSlashCommandEngine.resolveEffectiveCommands(
            liveCommands: [],
            commandsLive: false,
            sessionAlive: false,
            cached: otherCached
        )
        XCTAssertTrue(otherWorkspace.isStale)
        XCTAssertEqual(otherWorkspace.staleNotice, NativeSlashCommandEngine.staleOtherWorkspaceNotice)

        // Once live session reports commands_available -> fresh, not stale.
        let liveCmd = NativeSlashCommandInfo(name: "compact", description: "Compact", source: .builtin)
        let live = NativeSlashCommandEngine.resolveEffectiveCommands(
            liveCommands: [liveCmd],
            commandsLive: true,
            sessionAlive: true,
            cached: exactCached
        )
        XCTAssertFalse(live.isStale)
        XCTAssertNil(live.staleNotice)
        XCTAssertEqual(live.commands, [liveCmd])
    }

    func testWebLocalAndTerminalOnlyCommandsAreNeverSentAsPlainText() {
        // Claude (`claude` & `custom-claude:*`): native local UI commands.
        let claudeNativeCases: [(String, NativeSlashCommandInterceptResult)] = [
            ("/model", .nativeModelPicker(query: "")),
            ("/model opus", .nativeModelPicker(query: "opus")),
            ("/models", .nativeModelPicker(query: "")),
            ("/mode plan", .nativeModePicker(query: "plan")),
            ("/permissions", .nativeModePicker(query: "")),
            ("/copy", .nativeCopyLastReply),
            ("/export report.md", .nativeExportMarkdown(filenameArg: "report.md")),
            ("/artifact", .nativeArtifact(query: "")),
            ("/artifacts plan", .nativeArtifact(query: "plan")),
        ]
        for (input, expected) in claudeNativeCases {
            let result = NativeSlashCommandEngine.interceptCodingSessionSend(
                text: input,
                hasAttachments: false,
                agentID: "claude",
                sessionAlive: true,
                bootResuming: false,
                artifactsSupported: true,
                hasArtifacts: false,
                effectiveCommands: []
            )
            XCTAssertEqual(result, expected, "Failed for \(input)")
        }

        // Claude server-backed local commands (`claude-local-commands.ts`): WS `local_command` when live,
        // blocked when stopped or boot-resuming — NEVER pass through as plain text.
        let claudeServerInputs = [
            "/status",
            "/agents",
            "/mcp status",
            "/tasks",
            "/bashes",
            "/cost",
            "/help",
            "/reload-skills",
            "/reload-plugins",
            "/permissions acceptEdits",
            "/add-dir",
        ]
        for serverInput in claudeServerInputs {
            let liveResult = NativeSlashCommandEngine.interceptCodingSessionSend(
                text: serverInput,
                hasAttachments: false,
                agentID: "custom-claude:work",
                sessionAlive: true,
                bootResuming: false,
                artifactsSupported: false,
                hasArtifacts: false,
                effectiveCommands: []
            )
            guard case .serverLocalCommand = liveResult else {
                XCTFail("Expected .serverLocalCommand for \(serverInput), got \(liveResult)")
                continue
            }
            let stoppedResult = NativeSlashCommandEngine.interceptCodingSessionSend(
                text: serverInput,
                hasAttachments: false,
                agentID: "custom-claude:work",
                sessionAlive: false,
                bootResuming: false,
                artifactsSupported: false,
                hasArtifacts: false,
                effectiveCommands: []
            )
            guard case .blocked = stoppedResult else {
                XCTFail("Expected .blocked when stopped for \(serverInput), got \(stoppedResult)")
                continue
            }
        }

        // Claude Full-Web-only commands NEVER pass through as plain text.
        for webOnly in ["/resume", "/resume fix", "/add-dir /tmp/extra"] {
            let result = NativeSlashCommandEngine.interceptCodingSessionSend(
                text: webOnly,
                hasAttachments: false,
                agentID: "claude",
                sessionAlive: true,
                bootResuming: false,
                artifactsSupported: false,
                hasArtifacts: false,
                effectiveCommands: []
            )
            guard case .fullWebOnly = result else {
                XCTFail("Expected .fullWebOnly for \(webOnly), got \(result)")
                continue
            }
        }

        // Terminal-only commands NEVER pass through as plain text.
        for termCmd in ["/vim", "/theme", "/exit", "/quit", "/login"] {
            let result = NativeSlashCommandEngine.interceptCodingSessionSend(
                text: termCmd,
                hasAttachments: false,
                agentID: "claude",
                sessionAlive: true,
                bootResuming: false,
                artifactsSupported: false,
                hasArtifacts: false,
                effectiveCommands: []
            )
            guard case .terminalOnly = result else {
                XCTFail("Expected .terminalOnly for \(termCmd), got \(result)")
                continue
            }
        }

        // Codex (`codex`): native `/model`, `/new`, `/export`; Full Web only `/resume`, `/fork`, `/mention`.
        XCTAssertEqual(
            NativeSlashCommandEngine.interceptCodingSessionSend(
                text: "/new",
                hasAttachments: false,
                agentID: "codex",
                sessionAlive: false,
                bootResuming: false,
                artifactsSupported: false,
                hasArtifacts: false,
                effectiveCommands: []
            ),
            .nativeNewSession(titleArg: "")
        )
        XCTAssertEqual(
            NativeSlashCommandEngine.interceptCodingSessionSend(
                text: "/model",
                hasAttachments: false,
                agentID: "codex",
                sessionAlive: false,
                bootResuming: false,
                artifactsSupported: false,
                hasArtifacts: false,
                effectiveCommands: []
            ),
            .nativeModelPicker(query: "")
        )
        for codexWebOnly in ["/resume", "/fork", "/mention foo"] {
            if case .fullWebOnly = NativeSlashCommandEngine.interceptCodingSessionSend(
                text: codexWebOnly,
                hasAttachments: false,
                agentID: "codex",
                sessionAlive: true,
                bootResuming: false,
                artifactsSupported: false,
                hasArtifacts: false,
                effectiveCommands: []
            ) {} else {
                XCTFail("Expected .fullWebOnly for Codex \(codexWebOnly)")
            }
        }

        // OpenCode: native `/models`, server `/init`/`/compact`/`/undo`/`/redo`/`/help`, Full Web only `/sessions`/`/share`.
        XCTAssertEqual(
            NativeSlashCommandEngine.interceptCodingSessionSend(
                text: "/models",
                hasAttachments: false,
                agentID: "opencode",
                sessionAlive: true,
                bootResuming: false,
                artifactsSupported: false,
                hasArtifacts: false,
                effectiveCommands: []
            ),
            .nativeModelPicker(query: "")
        )
        for ocServer in ["/init", "/compact", "/summarize", "/undo", "/redo", "/help"] {
            if case .serverLocalCommand = NativeSlashCommandEngine.interceptCodingSessionSend(
                text: ocServer,
                hasAttachments: false,
                agentID: "opencode",
                sessionAlive: true,
                bootResuming: false,
                artifactsSupported: false,
                hasArtifacts: false,
                effectiveCommands: []
            ) {} else {
                XCTFail("Expected .serverLocalCommand for OpenCode \(ocServer)")
            }
        }
        for ocWebOnly in ["/sessions", "/resume", "/share"] {
            if case .fullWebOnly = NativeSlashCommandEngine.interceptCodingSessionSend(
                text: ocWebOnly,
                hasAttachments: false,
                agentID: "opencode",
                sessionAlive: true,
                bootResuming: false,
                artifactsSupported: false,
                hasArtifacts: false,
                effectiveCommands: []
            ) {} else {
                XCTFail("Expected .fullWebOnly for OpenCode \(ocWebOnly)")
            }
        }

        // Pi: native `/model`/`/new`/`/copy`, server `/thinking`/`/compact`/`/session`/`/stats`, Full Web only `/export` (HTML).
        for piServer in ["/thinking high", "/compact", "/session", "/stats"] {
            if case .serverLocalCommand = NativeSlashCommandEngine.interceptCodingSessionSend(
                text: piServer,
                hasAttachments: false,
                agentID: "pi",
                sessionAlive: true,
                bootResuming: false,
                artifactsSupported: false,
                hasArtifacts: false,
                effectiveCommands: []
            ) {} else {
                XCTFail("Expected .serverLocalCommand for Pi \(piServer)")
            }
        }
        if case .fullWebOnly = NativeSlashCommandEngine.interceptCodingSessionSend(
            text: "/export",
            hasAttachments: false,
            agentID: "pi",
            sessionAlive: true,
            bootResuming: false,
            artifactsSupported: false,
            hasArtifacts: false,
            effectiveCommands: []
        ) {} else {
            XCTFail("Pi /export (HTML) must be Full Web only")
        }

        // Agy: native `/model`, `/mode`, `/artifact`; Full Web only `/resume`.
        XCTAssertEqual(
            NativeSlashCommandEngine.interceptCodingSessionSend(
                text: "/mode auto",
                hasAttachments: false,
                agentID: "agy",
                sessionAlive: true,
                bootResuming: false,
                artifactsSupported: false,
                hasArtifacts: false,
                effectiveCommands: []
            ),
            .nativeModePicker(query: "auto")
        )
        if case .fullWebOnly = NativeSlashCommandEngine.interceptCodingSessionSend(
            text: "/resume",
            hasAttachments: false,
            agentID: "agy",
            sessionAlive: true,
            bootResuming: false,
            artifactsSupported: false,
            hasArtifacts: false,
            effectiveCommands: []
        ) {} else {
            XCTFail("Agy /resume must be Full Web only")
        }

        // Pocket Agent PLANNER_SLASH_COMMANDS.
        XCTAssertEqual(
            NativeSlashCommandEngine.interceptPlannerChatSend(text: "/clear", hasAttachments: false, isBusy: false),
            .nativePlannerClear
        )
        XCTAssertEqual(
            NativeSlashCommandEngine.interceptPlannerChatSend(text: "/reset", hasAttachments: false, isBusy: false),
            .nativePlannerClear
        )
        XCTAssertEqual(
            NativeSlashCommandEngine.interceptPlannerChatSend(text: "/compact keep budget", hasAttachments: false, isBusy: false),
            .nativePlannerCompact(focus: "keep budget")
        )
        XCTAssertEqual(
            NativeSlashCommandEngine.interceptPlannerChatSend(text: "/mcp", hasAttachments: false, isBusy: false),
            .nativePlannerMcp
        )
        XCTAssertEqual(
            NativeSlashCommandEngine.interceptPlannerChatSend(text: "/attach", hasAttachments: false, isBusy: false),
            .nativePlannerAttach
        )
        if case .fullWebOnly = NativeSlashCommandEngine.interceptPlannerChatSend(
            text: "/context",
            hasAttachments: false,
            isBusy: false
        ) {} else {
            XCTFail("Planner /context must be Full Web only")
        }
        // Busy planner blocks slash commands instead of sending plain text.
        if case .blocked = NativeSlashCommandEngine.interceptPlannerChatSend(
            text: "/clear",
            hasAttachments: false,
            isBusy: true
        ) {} else {
            XCTFail("Busy planner must block slash commands")
        }
    }

    // MARK: - Part 5: Inline Images, Path Security Rules & Remote Link Policy

    func testLocalImageRefParserAcceptsValidAndRefusesTraversalAndForeignFileURLs() {
        XCTAssertEqual(
            NativeChatImageRefParser.parseLocalImageRef(".pocketagent/mac-redesign/u1.png"),
            .valid(path: ".pocketagent/mac-redesign/u1.png", fromFileURL: false)
        )
        XCTAssertEqual(
            NativeChatImageRefParser.parseLocalImageRef("/home/u/shot.webp"),
            .valid(path: "/home/u/shot.webp", fromFileURL: false)
        )
        XCTAssertEqual(
            NativeChatImageRefParser.parseLocalImageRef("file:///home/u/my%20pic.png"),
            .valid(path: "/home/u/my pic.png", fromFileURL: true)
        )
        XCTAssertEqual(
            NativeChatImageRefParser.parseLocalImageRef("file://localhost/tmp/a.jpg"),
            .valid(path: "/tmp/a.jpg", fromFileURL: true)
        )

        // Must refuse `..` traversal (raw or percent-encoded), backslashes, foreign file://, malformed %.
        for bad in [
            "../secret.png",
            "dir/../../secret.png",
            "%2e%2e/secret.png",
            "dir\\shot.png",
            "file://other-host/tmp/a.png",
            "bad%ZZ.png",
        ] {
            guard case .invalid = NativeChatImageRefParser.parseLocalImageRef(bad) else {
                XCTFail("Expected .invalid for \(bad)")
                continue
            }
        }

        // Non-image files and remote URLs are not local image refs.
        XCTAssertEqual(NativeChatImageRefParser.parseLocalImageRef("README.md"), .notLocalImage)
        XCTAssertEqual(NativeChatImageRefParser.parseLocalImageRef("https://example.com/a.png"), .notLocalImage)
    }

    func testArtifactImageRefParserAcceptsValidAndRefusesTraversal() {
        XCTAssertEqual(
            NativeChatImageRefParser.parseArtifactImageRef("artifact:mockup.png"),
            .valid(name: "mockup.png", isInlineImage: true)
        )
        XCTAssertEqual(
            NativeChatImageRefParser.parseArtifactImageRef("artifacts/dir/chart.webp"),
            .valid(name: "dir/chart.webp", isInlineImage: true)
        )
        XCTAssertEqual(
            NativeChatImageRefParser.parseArtifactImageRef("./artifacts/report.pdf"),
            .valid(name: "report.pdf", isInlineImage: false)
        )
        guard case .invalid = NativeChatImageRefParser.parseArtifactImageRef("artifact:../escape.png") else {
            return XCTFail("Artifact traversal must be rejected")
        }
    }

    func testResolveMarkdownImageEnforcesSameOriginAndNeverAutoLoadsRemoteImages() {
        let hubSession = FastPathTargetSelection.codingSession(
            sessionID: "ayX04miGJb3c",
            hostID: "agent-02",
            title: "Mockups",
            agentDisplayName: "Claude Code",
            cwd: "/src/repo",
            isLive: true
        )
        let sessionRes = NativeChatImageRefParser.resolveMarkdownImage(
            alt: "Option A mockup",
            href: ".pocketagent/mac-redesign/u1.png",
            target: hubSession,
            baseURLString: "https://hub.example.com"
        )
        guard case .sameOriginServer(let url, let filename, let mimeType, let alt) = sessionRes else {
            return XCTFail("Expected same-origin server image, got \(sessionRes)")
        }
        XCTAssertEqual(
            url.absoluteString,
            "https://hub.example.com/h/agent-02/api/sessions/ayX04miGJb3c/file?path=.pocketagent/mac-redesign/u1.png"
        )
        let parsedQuery = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems
        XCTAssertEqual(parsedQuery?.first(where: { $0.name == "path" })?.value, ".pocketagent/mac-redesign/u1.png")
        XCTAssertEqual(filename, "u1.png")
        XCTAssertEqual(mimeType, "image/png")
        XCTAssertEqual(alt, "Option A mockup")

        // Past conversation uses /api/conversations/:id/file?path=
        let conv = FastPathTargetSelection.conversation(
            conversationID: "conv-42",
            hostID: nil,
            title: "Past",
            agentDisplayName: "Claude",
            cwd: "/src"
        )
        let convRes = NativeChatImageRefParser.resolveMarkdownImage(
            alt: "",
            href: "shot.jpg",
            target: conv,
            baseURLString: "https://pa.example.com"
        )
        guard case .sameOriginServer(let convURL, _, _, _) = convRes else {
            return XCTFail("Expected same-origin conversation image")
        }
        XCTAssertEqual(convURL.absoluteString, "https://pa.example.com/api/conversations/conv-42/file?path=shot.jpg")

        // Pocket Agent artifact image uses /api/planner/chats/:id/artifacts/file?name=
        let planner = FastPathTargetSelection.plannerChat(
            chatID: "chat-9",
            hostID: "agent-02",
            title: "Design",
            workspaceName: "PA"
        )
        let artRes = NativeChatImageRefParser.resolveMarkdownImage(
            alt: "Diagram",
            href: "artifact:diagram.png",
            target: planner,
            baseURLString: "https://hub.example.com"
        )
        guard case .sameOriginServer(let artURL, _, _, _) = artRes else {
            return XCTFail("Expected same-origin planner artifact image")
        }
        XCTAssertEqual(
            artURL.absoluteString,
            "https://hub.example.com/h/agent-02/api/planner/chats/chat-9/artifacts/file?name=diagram.png"
        )

        // Remote image NEVER resolves to .sameOriginServer; resolves to .remoteLink.
        let remoteRes = NativeChatImageRefParser.resolveMarkdownImage(
            alt: "External chart",
            href: "https://cdn.other-domain.test/chart.png",
            target: hubSession,
            baseURLString: "https://hub.example.com"
        )
        guard case .remoteLink(let remoteURL, let label) = remoteRes else {
            return XCTFail("Remote image must resolve to .remoteLink, got \(remoteRes)")
        }
        XCTAssertEqual(remoteURL.absoluteString, "https://cdn.other-domain.test/chart.png")
        XCTAssertEqual(label, "External chart")

        // Traversal resolves to .unavailable displaying the basename, never empty space.
        let badRes = NativeChatImageRefParser.resolveMarkdownImage(
            alt: "Nope",
            href: "../secrets/key.png",
            target: hubSession,
            baseURLString: "https://hub.example.com"
        )
        XCTAssertEqual(badRes, .unavailable(name: "key.png", altText: "Nope"))

        // Already-routed hrefs refuse dot segments however they are percent-encoded.
        for dots in ["..", "%2e%2e", ".%2e", "%2E.", "%2F..%2F"] {
            let routed = NativeChatImageRefParser.resolveMarkdownImage(
                alt: "Nope",
                href: "/api/sessions/s1/\(dots)/key.png",
                target: hubSession,
                baseURLString: "https://hub.example.com"
            )
            guard case .unavailable = routed else {
                return XCTFail("\(dots) must be refused, got \(routed)")
            }
        }
    }

    func testSplitMarkdownProseAndImagesIgnoresInlineCode() {
        let input = "Look at `![not-an-image](code.png)` and ![caption](.pocketagent/u1.png) next."
        let tokens = NativeChatImageRefParser.splitMarkdownProseAndImages(input)
        XCTAssertEqual(tokens, [
            .text("Look at `![not-an-image](code.png)` and "),
            .image(alt: "caption", href: ".pocketagent/u1.png"),
            .text(" next."),
        ])
    }

    func testInlineUserPromptAndToolResultImageParsingAndValidation() {
        let tinyPngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="

        let promptEv = NativeChatEventParser.parse(dictionary: [
            "kind": "user_prompt",
            "id": "u-1",
            "text": "Check this screenshot",
            "image": ["mediaType": "image/png", "data": tinyPngBase64],
        ])
        guard case .userPrompt("u-1", "Check this screenshot", [], true, let pImg?)? = promptEv else {
            return XCTFail("Expected .userPrompt with inline image")
        }
        XCTAssertEqual(pImg.mediaType, "image/png")
        XCTAssertNotNil(pImg.decodedData())

        let toolResEv = NativeChatEventParser.parse(dictionary: [
            "kind": "tool_result",
            "id": "tr-1",
            "toolUseId": "tu-1",
            "content": "Screenshot captured",
            "image": ["mediaType": "image/jpeg", "data": tinyPngBase64],
        ])
        guard case .toolResult("tr-1", "tu-1", "Screenshot captured", false, false, let tImg?)? = toolResEv else {
            return XCTFail("Expected .toolResult with inline image")
        }
        XCTAssertEqual(tImg.mediaType, "image/jpeg")

        // Disallowed mediaType (e.g., SVG) rejected for inline base64 prompt/tool images.
        XCTAssertNil(NativeInlineImageData.parse(dictionary: [
            "mediaType": "image/svg+xml",
            "data": "PHN2Zz48L3N2Zz4=",
        ]))
    }

    // MARK: - Part 6: AskUserQuestion, Compaction, Command Output, Suggestions & Markdown Export

    func testAskUserQuestionParsingValidationAndWSPermissionFrame() throws {
        let reqEvent = NativeChatEventParser.parse(dictionary: [
            "kind": "permission_request",
            "id": "perm-q1",
            "toolName": "AskUserQuestion",
            "title": "Choose strategy",
            "hasQuestions": true,
            "questions": [
                [
                    "header": "Transport",
                    "question": "Which transport should we use?",
                    "multiSelect": false,
                    "options": [
                        ["label": "Structured", "description": "Native cards"],
                        ["label": "Terminal", "description": "Raw PTY"],
                    ],
                ],
                [
                    "header": "Targets",
                    "question": "Which platforms?",
                    "multiSelect": true,
                    "options": [
                        ["label": "macOS", "description": "Desktop"],
                        ["label": "iOS", "description": "Phone"],
                    ],
                ],
            ],
        ])

        guard case .permissionRequest(let req)? = reqEvent else {
            return XCTFail("Expected .permissionRequest")
        }
        XCTAssertTrue(req.hasQuestions)
        XCTAssertEqual(req.questions.count, 2)
        XCTAssertEqual(req.questions[0].options.count, 2)
        XCTAssertTrue(req.questions[1].multiSelect)

        // Incomplete answer returns nil.
        XCTAssertNil(NativeChatQuestionAnswer.buildValidated(
            questions: req.questions,
            selectedByIndex: [0: ["Structured"]],
            customTextByIndex: [:]
        ))

        // Valid multi-select + custom Other answer encodes cleanly into WS `permission` frame.
        let answer = try XCTUnwrap(NativeChatQuestionAnswer.buildValidated(
            questions: req.questions,
            selectedByIndex: [1: ["macOS", "iOS"]],
            customTextByIndex: [0: "Hybrid mode"]
        ))
        XCTAssertEqual(answer.answers["Which transport should we use?"], "Hybrid mode")
        XCTAssertEqual(answer.answers["Which platforms?"], "macOS, iOS")

        let frame = try XCTUnwrap(NativeChatRequestBuilder.encodeWSPermissionFrame(
            sessionID: "sess-1",
            requestID: "perm-q1",
            choice: .allowOnce,
            answer: answer
        ))
        let dict = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(frame.utf8)) as? [String: Any])
        XCTAssertEqual(dict["type"] as? String, "permission")
        XCTAssertEqual(dict["sessionId"] as? String, "sess-1")
        XCTAssertEqual(dict["decision"] as? String, "allow")
        let wireAnswer = try XCTUnwrap(dict["answer"] as? [String: Any])
        let wireAnswers = try XCTUnwrap(wireAnswer["answers"] as? [String: String])
        XCTAssertEqual(wireAnswers["Which transport should we use?"], "Hybrid mode")
        XCTAssertEqual(wireAnswers["Which platforms?"], "macOS, iOS")
    }

    func testTranscriptMarkdownExporterIncludesCompactionAndCommandOutput() {
        let compaction = NativeChatCompactionDetail(
            summary: "Key decisions: kept quiet composer.",
            tokensBefore: 12000,
            tokensAfter: 3200,
            reason: "manual"
        )
        let timeline: [NativeChatTimelineItem] = [
            .message(id: "u1", role: .user, text: "Check git status", attachmentNames: [], isStreaming: false, isInterim: false),
            .toolCall(NativeChatToolCallItem(id: "t1", name: "Bash", summary: "git status", status: .ok)),
            .message(id: "a1", role: .assistant, text: "Working tree is clean.", attachmentNames: [], isStreaming: false, isInterim: false),
            .notice(id: "cmd1", level: "info", text: "v1.2.3"),
            .notice(id: "cmp1", level: "info", text: compaction.headlineText),
        ]
        let md = NativeChatTranscriptExporter.toMarkdown(
            title: "PA-439 Review",
            timeline: timeline,
            compactionSummaries: ["cmp1": compaction],
            commandOutputIDs: ["cmd1"]
        )
        XCTAssertTrue(md.contains("# PA-439 Review"))
        XCTAssertTrue(md.contains("## User"))
        XCTAssertTrue(md.contains("## Assistant"))
        XCTAssertTrue(md.contains("Key decisions: kept quiet composer."))
        XCTAssertTrue(md.contains("```\nv1.2.3\n```"))
        XCTAssertEqual(NativeChatTranscriptExporter.suggestedFilename(title: "PA/439: Review"), "PA-439- Review.md")
    }

    // MARK: - Store End-to-End Tests (Replace Semantics, Resume, Failure Retention & Memory-Only Wipe)

    @MainActor
    func testStoreCommandsAvailableReplacesListAndWipesAllMemoryCachesOnLockAndLogout() async throws {
        let service = ParityMockChatService()
        let store = NativeChatStore(service: service)
        let profile = try makeProfile()
        let target = FastPathTargetSelection.codingSession(
            sessionID: "s-live",
            hostID: nil,
            title: "Live Session",
            agentDisplayName: "Claude Code",
            cwd: "/src/repo",
            isLive: true
        )

        let tinyPngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
        await store.open(target: target, profile: profile)

        // 1. commands_available replaces entire list (never merges).
        store.applyEvent(.commandsAvailable(commands: [
            NativeSlashCommandInfo(name: "alpha", description: "First", source: .builtin),
            NativeSlashCommandInfo(name: "beta", description: "Second", source: .custom),
        ]), source: .structuredWS)
        XCTAssertEqual(store.liveSlashCommands.map(\.name), ["alpha", "beta"])

        store.applyEvent(.commandsAvailable(commands: [
            NativeSlashCommandInfo(name: "gamma", description: "Third", source: .skill),
        ]), source: .structuredWS)
        XCTAssertEqual(store.liveSlashCommands.map(\.name), ["gamma"])

        // 2. Inline prompt image, tool result image, compaction summary, command output, suggestions.
        let inlineImg = NativeInlineImageData(mediaType: "image/png", base64Data: tinyPngBase64)
        store.applyEvent(.userPrompt(id: "u-img", text: "See pic", attachmentNames: [], hasImage: true, image: inlineImg), source: .structuredWS)
        store.applyEvent(.toolUse(id: "tu-1", name: "Screenshot", summary: "Capture", filePath: nil, inputPreview: nil), source: .structuredWS)
        store.applyEvent(.toolResult(id: "tr-1", toolUseID: "tu-1", content: "ok", truncated: false, isError: false, image: inlineImg), source: .structuredWS)
        store.applyEvent(.contextCompaction(id: "cmp-1", summary: "Preserved summary text", tokensBefore: 8000, tokensAfter: 2000, reason: "threshold"), source: .structuredWS)
        store.applyEvent(.commandOutput(id: "co-1", text: "status output"), source: .structuredWS)
        store.applyEvent(.turnComplete(isError: false, durationMs: 100, inputTokens: 10, outputTokens: 20, costUsd: nil, completedAtMs: nil, turnID: "turn-1", suggestions: ["Run tests next"]), source: .structuredWS)
        store.applyEvent(.effortChanged(effort: "high"), source: .structuredWS)

        XCTAssertEqual(store.promptImagesByTimelineID["msg:u-img"], inlineImg)
        XCTAssertEqual(store.compactionDetailsByID["cmp-1"]?.summary, "Preserved summary text")
        XCTAssertTrue(store.commandOutputIDs.contains("co-1"))
        XCTAssertEqual(store.latestTurnSuggestions, ["Run tests next"])
        XCTAssertEqual(store.activeEffort, "high")

        // 3. App Lock immediately wipes all memory-only state (command lists, image caches, compaction, suggestions, effort).
        store.setLocked(true)
        XCTAssertTrue(store.liveSlashCommands.isEmpty)
        XCTAssertTrue(store.cachedAgentCommands.commands.isEmpty)
        XCTAssertTrue(store.promptImagesByTimelineID.isEmpty)
        XCTAssertTrue(store.compactionDetailsByID.isEmpty)
        XCTAssertTrue(store.commandOutputIDs.isEmpty)
        XCTAssertTrue(store.latestTurnSuggestions.isEmpty)
        XCTAssertNil(store.promptSuggestion)
        XCTAssertNil(store.activeEffort)
        XCTAssertTrue(store.sentPromptHistory.isEmpty)
        XCTAssertTrue(store.pendingUploadedAttachmentIDs.isEmpty)
    }

    func testPromptHistoryNavigatorMultiStepAndManualEditReset() {
        var nav = NativeChatPromptHistoryNavigator()
        let history = ["third", "second", "first"] // newest-first as stored in NativeChatStore

        // Non-empty fresh draft does not enter history on Up arrow.
        let blocked = nav.stepPrevious(currentDraft: "typing", history: history)
        XCTAssertFalse(blocked.consumed)
        XCTAssertNil(blocked.nextDraft)
        XCTAssertNil(nav.index)

        // Multi-step Up -> Up -> Up -> clamp, with SwiftUI onChange firing after each step.
        let s1 = nav.stepPrevious(currentDraft: "", history: history)
        XCTAssertEqual(s1, NativePromptHistoryStepResult(consumed: true, nextDraft: "third"))
        nav.handleDraftDidChange("third", history: history)
        XCTAssertEqual(nav.index, 0)

        let s2 = nav.stepPrevious(currentDraft: "third", history: history)
        XCTAssertEqual(s2, NativePromptHistoryStepResult(consumed: true, nextDraft: "second"))
        nav.handleDraftDidChange("second", history: history)
        XCTAssertEqual(nav.index, 1)

        let s3 = nav.stepPrevious(currentDraft: "second", history: history)
        XCTAssertEqual(s3, NativePromptHistoryStepResult(consumed: true, nextDraft: "first"))
        nav.handleDraftDidChange("first", history: history)
        XCTAssertEqual(nav.index, 2)

        // Clamped at oldest entry.
        let clamped = nav.stepPrevious(currentDraft: "first", history: history)
        XCTAssertEqual(clamped, NativePromptHistoryStepResult(consumed: true, nextDraft: nil))
        XCTAssertEqual(nav.index, 2)

        // Step Down back through entries and restore original empty draft.
        let d1 = nav.stepNext(history: history)
        XCTAssertEqual(d1, NativePromptHistoryStepResult(consumed: true, nextDraft: "second"))
        nav.handleDraftDidChange("second", history: history)
        XCTAssertEqual(nav.index, 1)

        // Manual edit away from the history entry resets index to nil.
        nav.handleDraftDidChange("second edited", history: history)
        XCTAssertNil(nav.index)

        // Stepping Down when not in history is not consumed.
        XCTAssertEqual(nav.stepNext(history: history), NativePromptHistoryStepResult(consumed: false, nextDraft: nil))

        // Full Up -> Down restores savedDraft.
        _ = nav.stepPrevious(currentDraft: "  ", history: history)
        nav.handleDraftDidChange("third", history: history)
        let restored = nav.stepNext(history: history)
        XCTAssertEqual(restored, NativePromptHistoryStepResult(consumed: true, nextDraft: "  "))
        XCTAssertNil(nav.index)
    }

    func testLocalCommandsAreHeldBackWhileTheAgentIsUnknown() {
        func intercept(_ text: String) -> NativeSlashCommandInterceptResult {
            NativeSlashCommandEngine.interceptCodingSessionSend(
                text: text,
                hasAttachments: false,
                agentID: nil,
                sessionAlive: true,
                bootResuming: false,
                artifactsSupported: false,
                hasArtifacts: false,
                effectiveCommands: []
            )
        }
        for input in ["/resume", "/add-dir /tmp/extra", "/status", "/model opus"] {
            guard case .blocked = intercept(input) else {
                XCTFail("Expected .blocked for \(input), got \(intercept(input))")
                continue
            }
        }
        XCTAssertEqual(intercept("/my-project-skill"), .passThrough)
        XCTAssertEqual(intercept("fix the /resume handler"), .passThrough)
    }

    @MainActor
    func testDefaultStoreBlocksInPlaceResumeForIOSParityAndOptInEnablesIt() async throws {
        let service = ParityMockChatService()
        service.sessionDetail = NativeChatSessionMetadata(
            id: "s-ended",
            title: "Ended Chat",
            agent: "claude",
            agentDisplayName: "Claude Code",
            cwd: "/src/repo",
            // The store trusts the fetched detail over the target; the initializer's
            // default is "running", which would make this "ended" session live.
            status: "exited",
            transport: "structured",
            agentSessionId: "ag-resume-99",
            skipPermissionsEnabled: false
        )
        let store = NativeChatStore(service: service)
        let profile = try makeProfile()
        let endedTarget = FastPathTargetSelection.codingSession(
            sessionID: "s-ended",
            hostID: "agent-02",
            title: "Ended Chat",
            agentDisplayName: "Claude Code",
            cwd: "/src/repo",
            isLive: false,
            skipPermissionsEnabled: false
        )

        // Default (`supportsInPlaceResume == false`) preserves exact iOS/iPadOS read-only behavior.
        XCTAssertFalse(store.supportsInPlaceResume)
        await store.open(target: endedTarget, profile: profile)
        await waitUntil { store.sessionMetadata != nil }
        store.draftText = "Recovered draft on iOS"
        XCTAssertFalse(store.canResumeInComposer)
        XCTAssertFalse(store.canSendCurrentDraft)
        await store.sendDraft(profile: profile)
        XCTAssertTrue(service.resumePayloads.isEmpty, "Default iOS store must never resume ended sessions")

        // Also verify `.conversation` stays non-sendable by default.
        let convTarget = FastPathTargetSelection.conversation(
            conversationID: "conv-ios-1",
            hostID: nil,
            title: "Past transcript",
            agentDisplayName: "Claude Code",
            cwd: "/src/repo"
        )
        await store.open(target: convTarget, profile: profile)
        store.draftText = "Should not send on iOS"
        XCTAssertFalse(store.canResumeInComposer)
        XCTAssertFalse(store.canSendCurrentDraft)
        await store.sendDraft(profile: profile)
        XCTAssertTrue(service.resumePayloads.isEmpty, "Default iOS store must never resume conversations")

        // Opting in (macOS) enables composer resume on both ended sessions and conversations.
        store.supportsInPlaceResume = true
        await store.open(target: endedTarget, profile: profile)
        await waitUntil { store.sessionMetadata != nil }
        XCTAssertTrue(store.canResumeInComposer)

        // Pick model & effort before resuming.
        await store.setModel("claude-opus-4-6", profile: profile)
        await store.setEffort("high", profile: profile)

        // 1. Resume failure keeps draft and staged attachments intact and shows reason.
        service.resumeError = NativeChatError.serverError(statusCode: 500, message: "Agent host busy")
        let attachment = NativeChatComposerAttachment(
            fileName: "spec.txt",
            mimeType: "text/plain",
            data: Data("hello".utf8),
            systemImage: "doc.text"
        )
        store.draftText = "Continue fixing the layout"
        store.addAttachment(attachment)
        XCTAssertTrue(store.canSendCurrentDraft)

        await store.sendDraft(profile: profile)
        XCTAssertEqual(store.draftText, "Continue fixing the layout")
        XCTAssertEqual(store.stagedAttachments.count, 1)
        XCTAssertEqual(store.errorMessage, "Agent host busy")
        XCTAssertEqual(service.resumePayloads.count, 1)
        XCTAssertEqual(service.resumePayloads[0].resumeAgentSessionId, "ag-resume-99")
        XCTAssertEqual(service.resumePayloads[0].forkSession, false)
        XCTAssertEqual(service.resumePayloads[0].transport, "structured")
        XCTAssertEqual(service.resumePayloads[0].skipPermissions, false)
        XCTAssertEqual(service.resumePayloads[0].model, "claude-opus-4-6")
        XCTAssertEqual(service.resumePayloads[0].effort, .value("high"))

        // 2. Resume success hands off oldTargetID + new live target + prompt + attachmentIDs.
        service.resumeError = nil
        service.resumedSessionID = "s-new-live"
        var handedOff: (String, FastPathTargetSelection, String, [String])?
        store.onSessionResumed = { oldID, newTarget, prompt, attIDs in
            handedOff = (oldID, newTarget, prompt, attIDs)
        }

        await store.sendDraft(profile: profile)
        XCTAssertEqual(service.resumePayloads.count, 2)
        let handoff = try XCTUnwrap(handedOff)
        XCTAssertEqual(handoff.0, endedTarget.id)
        XCTAssertEqual(handoff.2, "Continue fixing the layout")
        XCTAssertEqual(handoff.3, ["att-1"])
        if case .codingSession(let newSID, let newHost, _, _, _, let isLive, let skip) = handoff.1 {
            XCTAssertEqual(newSID, "s-new-live")
            XCTAssertEqual(newHost, "agent-02")
            XCTAssertTrue(isLive)
            XCTAssertFalse(skip)
        } else {
            XCTFail("Expected resumed live .codingSession target")
        }
    }

    @MainActor
    func testStoreResetsSentPromptHistoryOnChatSwitchAndRetainsUploadedAttachmentsOnPostResumeFailure() async throws {
        let service = ParityMockChatService()
        let store = NativeChatStore(service: service)
        store.supportsInPlaceResume = true
        let profile = try makeProfile()

        let live1 = FastPathTargetSelection.codingSession(
            sessionID: "s-live-a",
            hostID: nil,
            title: "Session A",
            agentDisplayName: "Claude Code",
            cwd: "/src/repo",
            isLive: true
        )
        let live2 = FastPathTargetSelection.codingSession(
            sessionID: "s-live-b",
            hostID: nil,
            title: "Session B",
            agentDisplayName: "Claude Code",
            cwd: "/src/repo",
            isLive: true
        )

        let liveOtherRepo = FastPathTargetSelection.codingSession(
            sessionID: "s-live-c",
            hostID: nil,
            title: "Session C",
            agentDisplayName: "Claude Code",
            cwd: "/src/other-repo",
            isLive: true
        )

        // 1. Sending on Session A records scope history (`code:/src/repo`), shared across
        //    same-project sessions (PA-460) and cleared when switching to another project scope.
        await store.open(target: live1, profile: profile)
        await waitUntil { store.isConnectedStream }
        store.draftText = "Prompt on session A"
        await store.sendDraft(profile: profile)
        XCTAssertEqual(store.sentPromptHistory, ["Prompt on session A"])

        await store.open(target: live2, profile: profile)
        XCTAssertEqual(
            store.sentPromptHistory,
            ["Prompt on session A"],
            "Sessions in the same project scope share synced prompt history (PA-460)"
        )

        await store.open(target: liveOtherRepo, profile: profile)
        XCTAssertTrue(
            store.sentPromptHistory.isEmpty,
            "Opening a chat in a different project scope must clear sentPromptHistory"
        )

        // 2. If the first post-resume prompt fails on the new live socket, uploaded attachment IDs are retained for retry.
        service.socket.sendPromptError = NativeChatError.networkError("Transient socket drop")
        let resumedStore = NativeChatStore(service: service)
        resumedStore.supportsInPlaceResume = true
        resumedStore.queueInitialPromptForLaunch(
            "Retry me with attachment",
            profileID: profile.id,
            targetID: live2.id,
            attachmentIDs: ["att-uploaded-1"]
        )
        await resumedStore.open(target: live2, profile: profile)
        await waitUntil {
            resumedStore.isConnectedStream
                && !resumedStore.draftText.isEmpty
                && !resumedStore.pendingUploadedAttachmentIDs.isEmpty
        }
        XCTAssertEqual(resumedStore.draftText, "Retry me with attachment")
        XCTAssertEqual(resumedStore.pendingUploadedAttachmentIDs, ["att-uploaded-1"])
        XCTAssertTrue(resumedStore.canSendCurrentDraft)

        // Retrying delivers the retained pre-uploaded attachment ID and clears it on success.
        service.socket.sendPromptError = nil
        await resumedStore.sendDraft(profile: profile)
        XCTAssertEqual(service.socket.sentPrompts.last?.text, "Retry me with attachment")
        XCTAssertEqual(service.socket.sentPrompts.last?.attachmentIDs, ["att-uploaded-1"])
        XCTAssertTrue(resumedStore.pendingUploadedAttachmentIDs.isEmpty)
    }

    @MainActor
    func testUploadedAttachmentIDsOptInPersistenceAcrossEvictionMoveAndSecurityWipes() async throws {
        let profile = try makeProfile()
        let service = ParityMockChatService()
        service.socket.sendPromptError = NativeChatError.networkError("Socket dropped before send")

        let tab1 = FastPathTargetSelection.codingSession(
            sessionID: "s-att-1",
            hostID: nil,
            title: "Resumed Tab 1",
            agentDisplayName: "Claude Code",
            cwd: "/src/repo",
            isLive: true
        )
        let tab2 = FastPathTargetSelection.codingSession(
            sessionID: "s-att-2",
            hostID: nil,
            title: "Sibling Tab 2",
            agentDisplayName: "Claude Code",
            cwd: "/src/repo",
            isLive: true
        )
        let key1 = NativePromptSessionKey(profileID: profile.id, targetID: tab1.id)
        let key2 = NativePromptSessionKey(profileID: profile.id, targetID: tab2.id)

        // 1. Default store (`preservesStagedAttachmentsInMemory == false`, iPhone/iPad parity)
        // keeps uploaded IDs strictly on the active store instance and never persists across chat switches.
        let defaultQueue = NativePromptQueueStore()
        let defaultStore = NativeChatStore(service: service, promptQueueStore: defaultQueue)
        XCTAssertFalse(defaultStore.preservesStagedAttachmentsInMemory)
        defaultStore.queueInitialPromptForLaunch(
            "Retry on iOS",
            profileID: profile.id,
            targetID: tab1.id,
            attachmentIDs: ["att-ios-1"]
        )
        await defaultStore.open(target: tab1, profile: profile)
        await waitUntil {
            defaultStore.isConnectedStream && !defaultStore.pendingUploadedAttachmentIDs.isEmpty
        }
        XCTAssertEqual(defaultStore.pendingUploadedAttachmentIDs, ["att-ios-1"])
        XCTAssertEqual(defaultQueue.uploadedAttachmentSessionCount, 0)
        XCTAssertTrue(defaultQueue.uploadedAttachmentIDs(for: key1).isEmpty)

        // Switching to tab2 and back clears uploaded IDs without persisting them.
        await defaultStore.open(target: tab2, profile: profile)
        XCTAssertTrue(defaultStore.pendingUploadedAttachmentIDs.isEmpty)
        await defaultStore.open(target: tab1, profile: profile)
        XCTAssertEqual(defaultStore.draftText, "Retry on iOS")
        XCTAssertTrue(defaultStore.pendingUploadedAttachmentIDs.isEmpty)

        // Prefill is a no-op and pre-existing queue entries are ignored when opt-in is false.
        defaultStore.prefillUploadedAttachmentIDsInMemory(["att-ignored"], profileID: profile.id, targetID: tab2.id)
        XCTAssertTrue(defaultQueue.uploadedAttachmentIDs(for: key2).isEmpty)
        defaultQueue.saveUploadedAttachmentIDs(["att-preexisting"], for: key2)
        await defaultStore.open(target: tab2, profile: profile)
        XCTAssertTrue(defaultStore.pendingUploadedAttachmentIDs.isEmpty)

        // 2. Opted-in macOS store (`preservesStagedAttachmentsInMemory == true`) persists uploaded IDs
        // per session in `NativePromptQueueStore`, survives LRU eviction & chat switches, and transfers
        // cleanly to a new window via `prefillUploadedAttachmentIDsInMemory`.
        let macQueue = NativePromptQueueStore()
        let macStore = NativeChatStore(service: service, promptQueueStore: macQueue)
        macStore.supportsInPlaceResume = true
        macStore.preservesStagedAttachmentsInMemory = true
        macStore.queueInitialPromptForLaunch(
            "Retry on macOS",
            profileID: profile.id,
            targetID: tab1.id,
            attachmentIDs: ["att-mac-1", "att-mac-2"]
        )
        await macStore.open(target: tab1, profile: profile)
        await waitUntil {
            macStore.isConnectedStream && !macStore.pendingUploadedAttachmentIDs.isEmpty
        }
        XCTAssertEqual(macStore.pendingUploadedAttachmentIDs, ["att-mac-1", "att-mac-2"])
        XCTAssertEqual(macQueue.uploadedAttachmentIDs(for: key1), ["att-mac-1", "att-mac-2"])

        // Sibling tab2 has its own uploaded IDs; evicting tab1 preserves both in shared queue store.
        macQueue.saveUploadedAttachmentIDs(["att-sibling"], for: key2)
        macStore.disconnectAndWipePreservingSharedDraftStore(saveActiveDraftFirst: true)
        XCTAssertTrue(macStore.pendingUploadedAttachmentIDs.isEmpty)
        XCTAssertEqual(macQueue.uploadedAttachmentIDs(for: key1), ["att-mac-1", "att-mac-2"])
        XCTAssertEqual(macQueue.uploadedAttachmentIDs(for: key2), ["att-sibling"])

        // Reconnecting an evicted tab restores both draft text and uploaded attachment IDs.
        let reconnected = NativeChatStore(service: service, promptQueueStore: macQueue)
        reconnected.supportsInPlaceResume = true
        reconnected.preservesStagedAttachmentsInMemory = true
        await reconnected.open(target: tab1, profile: profile)
        await waitUntil { reconnected.isConnectedStream }
        XCTAssertEqual(reconnected.draftText, "Retry on macOS")
        XCTAssertEqual(reconnected.pendingUploadedAttachmentIDs, ["att-mac-1", "att-mac-2"])

        // Move to New Window transfers IDs to the destination window queue store and clears source tab1 only.
        let destQueue = NativePromptQueueStore()
        let destStore = NativeChatStore(service: service, promptQueueStore: destQueue)
        destStore.supportsInPlaceResume = true
        destStore.preservesStagedAttachmentsInMemory = true
        destStore.prefillDraftInMemory("Retry on macOS", profileID: profile.id, targetID: tab1.id)
        destStore.prefillUploadedAttachmentIDsInMemory(["att-mac-1", "att-mac-2"], profileID: profile.id, targetID: tab1.id)
        await destStore.open(target: tab1, profile: profile)
        await waitUntil { destStore.isConnectedStream }
        XCTAssertEqual(destStore.pendingUploadedAttachmentIDs, ["att-mac-1", "att-mac-2"])

        macQueue.clearUploadedAttachmentIDs(for: key1)
        XCTAssertTrue(macQueue.uploadedAttachmentIDs(for: key1).isEmpty)
        XCTAssertEqual(macQueue.uploadedAttachmentIDs(for: key2), ["att-sibling"])

        // Retrying on the destination window delivers both uploaded IDs and clears the queue entry.
        service.socket.sendPromptError = nil
        await destStore.sendDraft(profile: profile)
        XCTAssertEqual(service.socket.sentPrompts.last?.attachmentIDs, ["att-mac-1", "att-mac-2"])
        XCTAssertTrue(destStore.pendingUploadedAttachmentIDs.isEmpty)
        XCTAssertTrue(destQueue.uploadedAttachmentIDs(for: key1).isEmpty)

        // 3. Security wipes: App Lock, logout, server switch, and server delete immediately erase all IDs.
        macQueue.setLocked(true)
        XCTAssertTrue(macQueue.uploadedAttachmentIDs(for: key2).isEmpty)
        XCTAssertEqual(macQueue.uploadedAttachmentSessionCount, 0)
        // Mutations are refused while locked.
        macQueue.saveUploadedAttachmentIDs(["att-blocked"], for: key2)
        macQueue.setLocked(false)
        XCTAssertTrue(macQueue.uploadedAttachmentIDs(for: key2).isEmpty)

        macQueue.saveUploadedAttachmentIDs(["att-logout"], for: key1)
        XCTAssertEqual(macQueue.uploadedAttachmentIDs(for: key1), ["att-logout"])
        macQueue.setAuthenticated(false)
        XCTAssertTrue(macQueue.uploadedAttachmentIDs(for: key1).isEmpty)

        macQueue.saveUploadedAttachmentIDs(["att-switch"], for: key1)
        macQueue.handleServerSwitched()
        XCTAssertTrue(macQueue.uploadedAttachmentIDs(for: key1).isEmpty)

        macQueue.saveUploadedAttachmentIDs(["att-delete"], for: key1)
        macQueue.handleServerDeleted()
        XCTAssertTrue(macQueue.uploadedAttachmentIDs(for: key1).isEmpty)
    }

    @MainActor
    func testStoreBootResumingWaitsAndDoesNotCreateDuplicateSession() async throws {
        let service = ParityMockChatService()
        service.sessionDetail = NativeChatSessionMetadata(
            id: "s-boot",
            title: "Boot Resuming",
            agent: "claude",
            cwd: "/src/repo",
            transport: "structured",
            agentSessionId: "ag-boot-1",
            resuming: true,
            resumingReason: "Restoring after server restart"
        )
        let store = NativeChatStore(service: service)
        store.supportsInPlaceResume = true
        let profile = try makeProfile()
        let target = FastPathTargetSelection.codingSession(
            sessionID: "s-boot",
            hostID: nil,
            title: "Boot Resuming",
            agentDisplayName: "Claude Code",
            cwd: "/src/repo",
            isLive: false
        )

        await store.open(target: target, profile: profile)
        await waitUntil { store.sessionMetadata != nil }
        XCTAssertTrue(store.isBootResuming)
        XCTAssertFalse(store.canResumeInComposer)
        store.draftText = "Hello?"
        await store.sendDraft(profile: profile)
        XCTAssertTrue(service.resumePayloads.isEmpty, "Must wait while boot-resuming instead of creating another session")
    }

    @MainActor
    func testStoreModelEffortThinkingSwitchingAndQuestionSubmission() async throws {
        let service = ParityMockChatService()
        let store = NativeChatStore(service: service)
        let profile = try makeProfile()

        // 1. Live coding session sends WS model/effort frames and question answers (never without explicitUserAction).
        let codingTarget = FastPathTargetSelection.codingSession(
            sessionID: "s-live-2",
            hostID: nil,
            title: "Live",
            agentDisplayName: "Claude Code",
            cwd: "/src/repo",
            isLive: true
        )
        await store.open(target: codingTarget, profile: profile)
        await waitUntil { store.isConnectedStream }
        await store.setModel("claude-sonnet-4-6", profile: profile)
        await store.setEffort("high", profile: profile)
        await store.setEffort(nil, profile: profile)
        XCTAssertEqual(service.socket.sentModels, ["claude-sonnet-4-6"])
        XCTAssertEqual(service.socket.sentEfforts, ["high", nil])

        let questionReq = NativeChatApprovalRequest(
            id: "perm-q2",
            toolName: "AskUserQuestion",
            title: "Pick option",
            hasQuestions: true,
            questions: [
                NativeChatQuestionItem(
                    question: "Proceed?",
                    options: [NativeChatQuestionOption(label: "Yes")]
                )
            ]
        )
        store.applyEvent(.permissionRequest(questionReq), source: .structuredWS)
        let validAnswer = NativeChatQuestionAnswer(answers: ["Proceed?": "Yes"])

        let rejectedImplicit = await store.submitQuestionAnswer(
            approvalID: "perm-q2",
            answer: validAnswer,
            explicitUserAction: false,
            profile: profile
        )
        XCTAssertFalse(rejectedImplicit, "Must never answer questions without explicit human click")
        XCTAssertEqual(service.socket.sentPermissionAnswers.count, 0)

        let acceptedExplicit = await store.submitQuestionAnswer(
            approvalID: "perm-q2",
            answer: validAnswer,
            explicitUserAction: true,
            profile: profile
        )
        XCTAssertTrue(acceptedExplicit)
        XCTAssertEqual(service.socket.sentPermissionAnswers.count, 1)
        XCTAssertEqual(service.socket.sentPermissionAnswers[0].requestID, "perm-q2")
        XCTAssertEqual(service.socket.sentPermissionAnswers[0].answer, validAnswer)

        // 2. Pocket Agent chat PATCHes modelId, effort, thinking.
        let plannerTarget = FastPathTargetSelection.plannerChat(
            chatID: "chat-1",
            hostID: nil,
            title: "Planner",
            workspaceName: "PA"
        )
        await store.open(target: plannerTarget, profile: profile)
        await store.setModel("claude-opus-4-6", profile: profile)
        await store.setEffort("xhigh", profile: profile)
        await store.setEffort(nil, profile: profile)
        await store.toggleThinking(profile: profile)

        XCTAssertEqual(service.plannerPatches.count, 4)
        XCTAssertEqual(service.plannerPatches[0].modelID, "claude-opus-4-6")
        XCTAssertEqual(service.plannerPatches[1].effort, .value("xhigh"))
        XCTAssertEqual(service.plannerPatches[1].thinking, true)
        XCTAssertEqual(service.plannerPatches[2].effort, .null)
        XCTAssertEqual(service.plannerPatches[3].thinking, false)
    }

    // MARK: - PA-440: Queued Edit Slash-Command Validation

    func testQueuedEditValidationBlocksWebOnlyTerminalOnlyAndLocalCommandsAndAllowsNormalCommands() {
        let customTerminalOnly = NativeSlashCommandInfo(
            name: "custom-tui",
            description: "Custom TUI tool",
            source: .plugin,
            availability: .terminalOnly,
            availabilityReason: "Requires TTY"
        )

        // 1. Web-only commands cannot be queued (Claude, Codex, OpenCode, Pi, Agy).
        for (agent, cmd) in [
            ("claude", "/resume"),
            ("claude", "/resume fix"),
            ("claude", "/add-dir /tmp/extra"),
            ("custom-claude:work", "/resume"),
            ("codex", "/resume"),
            ("codex", "/fork"),
            ("codex", "/mention foo"),
            ("opencode", "/sessions"),
            ("opencode", "/share"),
            ("pi", "/export"),
            ("agy", "/resume"),
        ] {
            let reason = NativeSlashCommandEngine.validateQueuedCodingPromptEdit(
                text: cmd,
                agentID: agent,
                sessionAlive: true,
                bootResuming: false,
                artifactsSupported: true,
                hasArtifacts: false,
                effectiveCommands: [customTerminalOnly]
            )
            XCTAssertNotNil(reason, "Expected web-only command \(cmd) for \(agent) to be rejected")
        }

        // 2. Terminal-only commands (static table + server-advertised) cannot be queued.
        for cmd in ["/vim", "/theme", "/exit", "/login", "/custom-tui"] {
            let reason = NativeSlashCommandEngine.validateQueuedCodingPromptEdit(
                text: cmd,
                agentID: "claude",
                sessionAlive: true,
                bootResuming: false,
                artifactsSupported: true,
                hasArtifacts: false,
                effectiveCommands: [customTerminalOnly]
            )
            XCTAssertNotNil(reason, "Expected terminal-only command \(cmd) to be rejected")
            XCTAssertTrue(
                reason?.localizedCaseInsensitiveContains("terminal") == true,
                "Expected terminal reason for \(cmd), got \(String(describing: reason))"
            )
        }

        // 3. Native UI and server-local commands cannot be queued (would otherwise flush as plain text).
        for cmd in ["/model opus", "/mode plan", "/permissions", "/permissions acceptEdits", "/copy", "/export", "/artifact", "/status", "/cost", "/add-dir"] {
            let reason = NativeSlashCommandEngine.validateQueuedCodingPromptEdit(
                text: cmd,
                agentID: "claude",
                sessionAlive: true,
                bootResuming: false,
                artifactsSupported: true,
                hasArtifacts: false,
                effectiveCommands: [customTerminalOnly]
            )
            XCTAssertNotNil(reason, "Expected local command \(cmd) to be rejected in queued edit")
        }

        // 4. Unknown agent (metadata still loading) holds back local commands while allowing normal text.
        XCTAssertNotNil(NativeSlashCommandEngine.validateQueuedCodingPromptEdit(
            text: "/resume",
            agentID: nil,
            sessionAlive: true,
            bootResuming: false,
            artifactsSupported: false,
            hasArtifacts: false,
            effectiveCommands: []
        ))
        XCTAssertNil(NativeSlashCommandEngine.validateQueuedCodingPromptEdit(
            text: "Explain /resume behavior",
            agentID: nil,
            sessionAlive: true,
            bootResuming: false,
            artifactsSupported: false,
            hasArtifacts: false,
            effectiveCommands: []
        ))

        // 5. Agent-handled slash commands and normal prompts pass through.
        for allowed in ["/compact", "/review", "/init", "/my-project-skill arg", "Run unit tests", "Mention /resume in docs"] {
            let reason = NativeSlashCommandEngine.validateQueuedCodingPromptEdit(
                text: allowed,
                agentID: "claude",
                sessionAlive: true,
                bootResuming: false,
                artifactsSupported: true,
                hasArtifacts: false,
                effectiveCommands: [customTerminalOnly]
            )
            XCTAssertNil(reason, "Expected normal command/prompt \(allowed) to pass through, got \(String(describing: reason))")
        }

        // 6. Pocket Agent queued edits reject web-only /context and local commands, allowing normal text.
        XCTAssertNotNil(NativeSlashCommandEngine.validateQueuedPlannerPromptEdit(text: "/context", isBusy: true))
        XCTAssertNotNil(NativeSlashCommandEngine.validateQueuedPlannerPromptEdit(text: "/clear", isBusy: true))
        XCTAssertNotNil(NativeSlashCommandEngine.validateQueuedPlannerPromptEdit(text: "/compact keep tests", isBusy: true))
        XCTAssertNil(NativeSlashCommandEngine.validateQueuedPlannerPromptEdit(text: "Summarize the diff", isBusy: true))
    }

    @MainActor
    func testStoreEditQueuedPromptEnforcesSlashCommandCheckWhenOptedInAndPreservesIOSDefault() async throws {
        let profile = try makeProfile()
        let service = ParityMockChatService()
        service.connectEmitsBusy = true
        service.sessionDetail = NativeChatSessionMetadata(
            id: "s-queue-edit",
            title: "Coding",
            agent: "claude",
            agentDisplayName: "Claude Code",
            cwd: "/src/repo",
            status: "running",
            transport: "structured"
        )
        let target = FastPathTargetSelection.codingSession(
            sessionID: "s-queue-edit",
            hostID: nil,
            title: "Coding",
            agentDisplayName: "Claude Code",
            cwd: "/src/repo",
            isLive: true
        )

        // 1. Default store (`validatesSlashCommandsOnQueuedEdit == false`) preserves exact iPhone/iPad behavior.
        let iosStore = NativeChatStore(service: service)
        XCTAssertFalse(iosStore.validatesSlashCommandsOnQueuedEdit)
        await iosStore.open(target: target, profile: profile)
        await waitUntil { iosStore.isConnectedStream && iosStore.isStreaming && iosStore.sessionMetadata != nil }
        iosStore.draftText = "iOS original"
        await iosStore.sendDraft(profile: profile)
        let iosItemID = try XCTUnwrap(iosStore.queuedPrompts.first?.id)
        let iosEdited = await iosStore.editQueuedPrompt(itemID: iosItemID, newText: "/resume", profile: profile)
        XCTAssertTrue(iosEdited)
        XCTAssertEqual(iosStore.queuedPrompts.first?.text, "/resume")
        iosStore.clearAll()

        // 2. macOS opted-in store (`validatesSlashCommandsOnQueuedEdit = true`) enforces slash checks on edits.
        let macStore = NativeChatStore(service: service)
        macStore.validatesSlashCommandsOnQueuedEdit = true
        await macStore.open(target: target, profile: profile)
        await waitUntil { macStore.isConnectedStream && macStore.isStreaming && macStore.sessionMetadata != nil }
        macStore.applyEvent(.commandsAvailable(commands: [
            NativeSlashCommandInfo(
                name: "custom-tui",
                description: "Terminal widget",
                source: .plugin,
                availability: .terminalOnly,
                availabilityReason: "Interactive TTY only"
            ),
        ]), source: .structuredWS)

        // Queue a local follow-up and inject a server-backed coding queue item.
        macStore.draftText = "Original follow-up"
        await macStore.sendDraft(profile: profile)
        let localID = try XCTUnwrap(macStore.queuedPrompts.first?.id)
        macStore.applyStructuredWSFrame(.promptQueued(
            promptID: "srv-q1",
            position: 2,
            treeRoot: "/src/repo",
            waitingForResume: false,
            failedReason: nil,
            text: "Original server prompt"
        ))

        // Web-only command rejected: original queued prompt preserved, error shown.
        let webOnlySaved = await macStore.editQueuedPrompt(itemID: localID, newText: "/resume", profile: profile)
        XCTAssertFalse(webOnlySaved)
        XCTAssertEqual(macStore.queuedPrompts.first(where: { $0.id == localID })?.text, "Original follow-up")
        XCTAssertTrue(macStore.errorMessage?.localizedCaseInsensitiveContains("Full Web") == true)

        // Terminal-only commands (static and advertised) rejected: original queued prompt preserved.
        let termStaticSaved = await macStore.editQueuedPrompt(itemID: localID, newText: "/vim", profile: profile)
        XCTAssertFalse(termStaticSaved)
        XCTAssertEqual(macStore.queuedPrompts.first(where: { $0.id == localID })?.text, "Original follow-up")
        XCTAssertTrue(macStore.errorMessage?.localizedCaseInsensitiveContains("terminal") == true)

        let termAdvertisedSaved = await macStore.editQueuedPrompt(itemID: localID, newText: "/custom-tui", profile: profile)
        XCTAssertFalse(termAdvertisedSaved)
        XCTAssertEqual(macStore.queuedPrompts.first(where: { $0.id == localID })?.text, "Original follow-up")
        XCTAssertTrue(macStore.errorMessage?.localizedCaseInsensitiveContains("terminal") == true)

        // Local command rejected: original queued prompt preserved.
        let localCmdSaved = await macStore.editQueuedPrompt(itemID: localID, newText: "/status", profile: profile)
        XCTAssertFalse(localCmdSaved)
        XCTAssertEqual(macStore.queuedPrompts.first(where: { $0.id == localID })?.text, "Original follow-up")
        XCTAssertNotNil(macStore.errorMessage)

        // Server-backed coding session prompt rejected BEFORE cancelling or sending on socket.
        let srvWebOnlySaved = await macStore.editQueuedPrompt(itemID: "srv-q1", newText: "/resume", profile: profile)
        XCTAssertFalse(srvWebOnlySaved)
        XCTAssertTrue(service.socket.cancelledPromptIDs.isEmpty)
        XCTAssertTrue(service.socket.sentPrompts.isEmpty)
        XCTAssertEqual(macStore.queuedPrompts.first(where: { $0.id == "srv-q1" })?.text, "Original server prompt")

        // Agent-handled normal slash command (`/compact` on Claude) passes through.
        let agentCmdSaved = await macStore.editQueuedPrompt(itemID: localID, newText: "/compact", profile: profile)
        XCTAssertTrue(agentCmdSaved)
        XCTAssertNil(macStore.errorMessage)
        XCTAssertEqual(macStore.queuedPrompts.first(where: { $0.id == localID })?.text, "/compact")

        // Normal text edit passes through and flushes cleanly when turn completes.
        let normalSaved = await macStore.editQueuedPrompt(itemID: localID, newText: "Run all unit tests", profile: profile)
        XCTAssertTrue(normalSaved)
        XCTAssertNil(macStore.errorMessage)
        XCTAssertEqual(macStore.queuedPrompts.first(where: { $0.id == localID })?.text, "Run all unit tests")

        macStore.applyStructuredWSFrame(.agentEvent(
            seq: 10,
            event: .turnComplete(isError: false, durationMs: 50, inputTokens: 1, outputTokens: 1, costUsd: nil, completedAtMs: nil)
        ))
        await waitUntil { !service.socket.sentPrompts.isEmpty }
        XCTAssertEqual(service.socket.sentPrompts.map(\.text), ["Run all unit tests"])

        // 3. Pocket Agent server-queued prompt rejects /context & /clear without touching server, allows normal text.
        service.initialPlannerQueue = [
            NativeQueuedPromptSummary(id: "pq-1", text: "Original planner follow-up"),
        ]
        let plannerTarget = FastPathTargetSelection.plannerChat(
            chatID: "chat-q1",
            hostID: nil,
            title: "Planner",
            workspaceName: "PA"
        )
        await macStore.open(target: plannerTarget, profile: profile)
        await waitUntil { macStore.isConnectedStream }
        XCTAssertEqual(macStore.queuedPrompts.map(\.text), ["Original planner follow-up"])

        let plannerWebOnly = await macStore.editQueuedPrompt(itemID: "pq-1", newText: "/context", profile: profile)
        XCTAssertFalse(plannerWebOnly)
        XCTAssertTrue(service.cancelledPlannerPromptIDs.isEmpty)
        XCTAssertTrue(service.enqueuedPlannerPrompts.isEmpty)
        XCTAssertEqual(macStore.queuedPrompts.map(\.text), ["Original planner follow-up"])
        XCTAssertTrue(macStore.errorMessage?.localizedCaseInsensitiveContains("Full Web") == true)

        let plannerLocal = await macStore.editQueuedPrompt(itemID: "pq-1", newText: "/clear", profile: profile)
        XCTAssertFalse(plannerLocal)
        XCTAssertTrue(service.cancelledPlannerPromptIDs.isEmpty)
        XCTAssertTrue(service.enqueuedPlannerPrompts.isEmpty)

        let plannerNormal = await macStore.editQueuedPrompt(itemID: "pq-1", newText: "Summarize the changelog", profile: profile)
        XCTAssertTrue(plannerNormal)
        XCTAssertEqual(service.cancelledPlannerPromptIDs, ["pq-1"])
        XCTAssertEqual(service.enqueuedPlannerPrompts, ["Summarize the changelog"])
    }

    // MARK: - PA-440: Eviction Protection During In-Flight Resume & First Prompt

    @MainActor
    func testEvictionDuringInFlightResumeSuccessCreatesOneSessionAndDeliversPromptOnce() async throws {
        let profile = try makeProfile()
        let service = ParityMockChatService()
        service.sessionDetail = NativeChatSessionMetadata(
            id: "s-ended-1",
            title: "Finished Chat",
            agent: "claude",
            agentDisplayName: "Claude Code",
            cwd: "/src/repo",
            status: "exited",
            transport: "structured",
            agentSessionId: "ag-flight-1",
            skipPermissionsEnabled: false
        )
        service.resumedSessionID = "s-resumed-1"

        let queueStore = NativePromptQueueStore()
        var tabState = MacSessionTabState(maxConnectedTabs: 4)
        var chatStores: [String: NativeChatStore] = [:]

        func protectedIDs() -> Set<String> {
            Set(chatStores.compactMap { $0.value.hasInFlightResumeOrInitialPrompt ? $0.key : nil })
        }

        let t1 = FastPathTargetSelection.codingSession(
            sessionID: "s-ended-1",
            hostID: nil,
            title: "Finished Chat",
            agentDisplayName: "Claude Code",
            cwd: "/src/repo",
            isLive: false
        )
        let t2 = FastPathTargetSelection.codingSession(sessionID: "s-other-2", hostID: nil, title: "Tab 2", agentDisplayName: "Claude Code", cwd: "/src/repo", isLive: true)
        let t3 = FastPathTargetSelection.codingSession(sessionID: "s-other-3", hostID: nil, title: "Tab 3", agentDisplayName: "Claude Code", cwd: "/src/repo", isLive: true)
        let t4 = FastPathTargetSelection.codingSession(sessionID: "s-other-4", hostID: nil, title: "Tab 4", agentDisplayName: "Claude Code", cwd: "/src/repo", isLive: true)
        let t5 = FastPathTargetSelection.codingSession(sessionID: "s-other-5", hostID: nil, title: "Tab 5", agentDisplayName: "Claude Code", cwd: "/src/repo", isLive: true)
        let t6 = FastPathTargetSelection.codingSession(sessionID: "s-other-6", hostID: nil, title: "Tab 6", agentDisplayName: "Claude Code", cwd: "/src/repo", isLive: true)
        let t7 = FastPathTargetSelection.codingSession(sessionID: "s-other-7", hostID: nil, title: "Tab 7", agentDisplayName: "Claude Code", cwd: "/src/repo", isLive: true)

        _ = tabState.openPermanent(t1)
        let store1 = NativeChatStore(service: service, promptQueueStore: queueStore)
        store1.supportsInPlaceResume = true
        store1.preservesStagedAttachmentsInMemory = true
        chatStores[t1.id] = store1

        await store1.open(target: t1, profile: profile)
        await waitUntil { store1.sessionMetadata != nil }
        XCTAssertTrue(store1.canResumeInComposer)

        // Suspend Phase 1 (`POST /api/sessions`) in flight.
        let resumeGate = ParityAsyncGate()
        service.onBeforeResume = {
            await resumeGate.wait()
        }

        // Suspend Phase 2 (`socket.sendPrompt` on the newly created session) in flight.
        let sendPromptGate = ParityAsyncGate()
        service.socket.onBeforeSendPrompt = {
            await sendPromptGate.wait()
        }

        var resumedTarget: FastPathTargetSelection?
        store1.onSessionResumed = { oldID, newTarget, prompt, attIDs in
            resumedTarget = newTarget
            var nextProtected = protectedIDs()
            nextProtected.remove(oldID)
            nextProtected.insert(newTarget.id)
            let replaceRes = tabState.replaceTab(
                id: oldID,
                with: newTarget,
                evictionProtectedIDs: nextProtected,
                preserveActiveIfInactive: true
            )
            for closedID in replaceRes.closedTabIDs {
                chatStores.removeValue(forKey: closedID)?
                    .disconnectAndWipePreservingSharedDraftStore(saveActiveDraftFirst: false)
            }
            let newStore = NativeChatStore(service: service, promptQueueStore: queueStore)
            newStore.supportsInPlaceResume = true
            newStore.preservesStagedAttachmentsInMemory = true
            newStore.queueInitialPromptForLaunch(
                prompt,
                profileID: profile.id,
                targetID: newTarget.id,
                attachmentIDs: attIDs
            )
            chatStores[newTarget.id] = newStore
            newStore.ensureOpenForPendingInitialPrompt(
                target: newTarget,
                profile: profile,
                attachView: tabState.activeTabID == newTarget.id
            )
        }

        let spec = NativeChatComposerAttachment(
            fileName: "spec.txt",
            mimeType: "text/plain",
            data: Data("spec".utf8),
            systemImage: "doc.text"
        )
        store1.draftText = "Continue fixing PA-440"
        store1.addAttachment(spec)

        let sendTask = Task { @MainActor in
            await store1.sendDraft(profile: profile)
        }
        await waitUntil { resumeGate.isWaiting && store1.hasInFlightResumeOrInitialPrompt }
        XCTAssertTrue(store1.isResumingSession)
        XCTAssertTrue(store1.hasInFlightResumeOrInitialPrompt)

        // Open 4 more tabs while t1's resume is in flight -> t1 must NOT be evicted.
        store1.detachViewKeepingStreamWarm(targetID: t1.id)
        for other in [t2, t3, t4, t5] {
            let res = tabState.openPermanent(other, evictionProtectedIDs: protectedIDs())
            XCTAssertFalse(res.evictedTabIDs.contains(t1.id), "Resuming tab must not be evicted when opening \(other.id)")
            for evictedID in res.evictedTabIDs {
                chatStores.removeValue(forKey: evictedID)?
                    .disconnectAndWipePreservingSharedDraftStore(saveActiveDraftFirst: true)
            }
        }
        XCTAssertTrue(tabState.isConnected(t1.id))
        XCTAssertNotNil(chatStores[t1.id])

        // Returning to t1 mid-resume reuses store1 without cancelling or permitting a second resume.
        _ = tabState.selectTab(id: t1.id, evictionProtectedIDs: protectedIDs())
        await store1.resumeOrOpen(target: t1, profile: profile)
        XCTAssertTrue(store1.isResumingSession)
        await store1.sendDraft(profile: profile)
        XCTAssertEqual(service.resumePayloads.count, 1, "Single-flight guard must prevent a duplicate resume")

        // Switch back to t5 before Phase 1 completes.
        store1.detachViewKeepingStreamWarm(targetID: t1.id)
        _ = tabState.selectTab(id: t5.id, evictionProtectedIDs: protectedIDs())

        // Release Phase 1 -> replaces t1 in background and starts Phase 2 first-prompt delivery.
        resumeGate.open()
        await sendTask.value

        let newTarget = try XCTUnwrap(resumedTarget)
        XCTAssertEqual(tabState.activeTabID, t5.id, "Background resume completion must keep active tab t5")
        let newStore = try XCTUnwrap(chatStores[newTarget.id])
        await waitUntil { sendPromptGate.isWaiting && newStore.hasInFlightResumeOrInitialPrompt }
        XCTAssertTrue(newStore.hasPendingInitialPrompt)
        XCTAssertTrue(newStore.hasInFlightResumeOrInitialPrompt)

        // Open more tabs while Phase 2 first prompt is in flight -> newTarget must NOT be evicted.
        for other in [t6, t7] {
            let res = tabState.openPermanent(other, evictionProtectedIDs: protectedIDs())
            XCTAssertFalse(res.evictedTabIDs.contains(newTarget.id), "Tab with first prompt in flight must not be evicted")
            for evictedID in res.evictedTabIDs {
                chatStores.removeValue(forKey: evictedID)?
                    .disconnectAndWipePreservingSharedDraftStore(saveActiveDraftFirst: true)
            }
        }
        XCTAssertTrue(tabState.isConnected(newTarget.id))

        // Switching to newTarget while first prompt is still in flight attaches without duplicating send.
        _ = tabState.selectTab(id: newTarget.id, evictionProtectedIDs: protectedIDs())
        let reattachTask = Task { @MainActor in
            await newStore.resumeOrOpen(target: newTarget, profile: profile)
        }
        await Task.yield()

        // Release Phase 2 -> prompt is delivered exactly once and protection clears.
        sendPromptGate.open()
        await reattachTask.value
        await waitUntil { !newStore.hasInFlightResumeOrInitialPrompt }

        XCTAssertEqual(service.resumePayloads.count, 1, "One send must create exactly one session")
        XCTAssertEqual(service.socket.sentPrompts.count, 1, "First prompt must be delivered exactly once")
        XCTAssertEqual(service.socket.sentPrompts[0].text, "Continue fixing PA-440")
        XCTAssertEqual(service.socket.sentPrompts[0].attachmentIDs, ["att-1"])
        XCTAssertFalse(newStore.hasPendingInitialPrompt)
        XCTAssertFalse(newStore.hasInFlightResumeOrInitialPrompt)
        XCTAssertTrue(newStore.draftText.isEmpty)
        XCTAssertTrue(newStore.pendingUploadedAttachmentIDs.isEmpty)
    }

    @MainActor
    func testEvictionDuringInFlightResumeFailurePreservesDraftAndAttachmentsOnReturn() async throws {
        let profile = try makeProfile()
        let service = ParityMockChatService()
        service.sessionDetail = NativeChatSessionMetadata(
            id: "s-fail-1",
            title: "Ended Chat",
            agent: "claude",
            agentDisplayName: "Claude Code",
            cwd: "/src/repo",
            status: "exited",
            transport: "structured",
            agentSessionId: "ag-fail-1",
            skipPermissionsEnabled: false
        )
        let queueStore = NativePromptQueueStore()
        var tabState = MacSessionTabState(maxConnectedTabs: 2)

        let t1 = FastPathTargetSelection.codingSession(
            sessionID: "s-fail-1",
            hostID: nil,
            title: "Ended Chat",
            agentDisplayName: "Claude Code",
            cwd: "/src/repo",
            isLive: false
        )
        let t2 = FastPathTargetSelection.codingSession(sessionID: "s-bg-2", hostID: nil, title: "Tab 2", agentDisplayName: "Claude Code", cwd: "/src/repo", isLive: true)
        let t3 = FastPathTargetSelection.codingSession(sessionID: "s-bg-3", hostID: nil, title: "Tab 3", agentDisplayName: "Claude Code", cwd: "/src/repo", isLive: true)
        let t4 = FastPathTargetSelection.codingSession(sessionID: "s-bg-4", hostID: nil, title: "Tab 4", agentDisplayName: "Claude Code", cwd: "/src/repo", isLive: true)

        _ = tabState.openPermanent(t1)
        let store1 = NativeChatStore(service: service, promptQueueStore: queueStore)
        store1.supportsInPlaceResume = true
        store1.preservesStagedAttachmentsInMemory = true
        await store1.open(target: t1, profile: profile)
        await waitUntil { store1.sessionMetadata != nil }

        let shot = NativeChatComposerAttachment(
            fileName: "bug.png",
            mimeType: "image/png",
            data: Data([0x89, 0x50, 0x4E, 0x47]),
            systemImage: "photo"
        )
        store1.draftText = "Please keep this draft on failure"
        store1.addAttachment(shot)

        // Suspend resume and fail it while t1 is in the background.
        let resumeGate = ParityAsyncGate()
        service.resumeError = NativeChatError.serverError(statusCode: 503, message: "Host restarting")
        service.onBeforeResume = {
            await resumeGate.wait()
        }

        let sendTask = Task { @MainActor in
            await store1.sendDraft(profile: profile)
        }
        await waitUntil { resumeGate.isWaiting && store1.hasInFlightResumeOrInitialPrompt }

        // Open t2 and t3 while t1 is resuming -> t1 stays protected (t2 evicted instead).
        store1.detachViewKeepingStreamWarm(targetID: t1.id)
        _ = tabState.openPermanent(t2, evictionProtectedIDs: [t1.id])
        let openT3 = tabState.openPermanent(t3, evictionProtectedIDs: [t1.id])
        XCTAssertEqual(openT3.evictedTabIDs, [t2.id])
        XCTAssertTrue(tabState.isConnected(t1.id))

        // Fail resume while t1 is in the background.
        resumeGate.open()
        await sendTask.value

        XCTAssertFalse(store1.hasInFlightResumeOrInitialPrompt)
        XCTAssertEqual(store1.errorMessage, "Host restarting")
        XCTAssertEqual(store1.draftText, "Please keep this draft on failure")
        XCTAssertEqual(store1.stagedAttachments, [shot])

        // Once failed, t1 is no longer protected and can be evicted when t4 opens.
        let openT4 = tabState.openPermanent(t4, evictionProtectedIDs: [])
        XCTAssertEqual(openT4.evictedTabIDs, [t1.id])
        store1.disconnectAndWipePreservingSharedDraftStore(saveActiveDraftFirst: true)

        // When the user returns to t1 (fresh store after eviction), draft & attachments are still there.
        _ = tabState.selectTab(id: t1.id)
        let returnedStore = NativeChatStore(service: service, promptQueueStore: queueStore)
        returnedStore.supportsInPlaceResume = true
        returnedStore.preservesStagedAttachmentsInMemory = true
        await returnedStore.open(target: t1, profile: profile)
        XCTAssertEqual(returnedStore.draftText, "Please keep this draft on failure")
        XCTAssertEqual(returnedStore.stagedAttachments, [shot])

        // Part 2: Phase 2 (initial prompt send) fails in background -> draft + uploaded attachment IDs survive eviction.
        service.onBeforeResume = nil
        service.resumeError = nil
        service.socket.sendPromptError = NativeChatError.networkError("Transient socket drop")
        let liveResumed = FastPathTargetSelection.codingSession(
            sessionID: "s-phase2-fail",
            hostID: nil,
            title: "Resumed Chat",
            agentDisplayName: "Claude Code",
            cwd: "/src/repo",
            isLive: true
        )
        let phase2Store = NativeChatStore(service: service, promptQueueStore: queueStore)
        phase2Store.supportsInPlaceResume = true
        phase2Store.preservesStagedAttachmentsInMemory = true
        phase2Store.queueInitialPromptForLaunch(
            "Retry first prompt",
            profileID: profile.id,
            targetID: liveResumed.id,
            attachmentIDs: ["att-uploaded-9"]
        )
        XCTAssertTrue(phase2Store.hasInFlightResumeOrInitialPrompt)
        phase2Store.ensureOpenForPendingInitialPrompt(target: liveResumed, profile: profile, attachView: false)
        await waitUntil { !phase2Store.hasInFlightResumeOrInitialPrompt }

        XCTAssertEqual(phase2Store.draftText, "Retry first prompt")
        XCTAssertEqual(phase2Store.pendingUploadedAttachmentIDs, ["att-uploaded-9"])
        phase2Store.disconnectAndWipePreservingSharedDraftStore(saveActiveDraftFirst: true)

        let returnedPhase2 = NativeChatStore(service: service, promptQueueStore: queueStore)
        returnedPhase2.supportsInPlaceResume = true
        returnedPhase2.preservesStagedAttachmentsInMemory = true
        await returnedPhase2.open(target: liveResumed, profile: profile)
        XCTAssertEqual(returnedPhase2.draftText, "Retry first prompt")
        XCTAssertEqual(returnedPhase2.pendingUploadedAttachmentIDs, ["att-uploaded-9"])
    }

    @MainActor
    func testAppLockLogoutAndServerSwitchImmediatelyWipeProtectedInFlightResumeTabs() async throws {
        let profile = try makeProfile()
        let service = ParityMockChatService()
        service.sessionDetail = NativeChatSessionMetadata(
            id: "s-sec-1",
            title: "Secret Chat",
            agent: "claude",
            agentDisplayName: "Claude Code",
            cwd: "/src/secret",
            status: "exited",
            transport: "structured",
            agentSessionId: "ag-sec-1",
            skipPermissionsEnabled: false
        )
        let queueStore = NativePromptQueueStore()
        var tabState = MacSessionTabState(maxConnectedTabs: 4)

        let t1 = FastPathTargetSelection.codingSession(
            sessionID: "s-sec-1",
            hostID: nil,
            title: "Secret Chat",
            agentDisplayName: "Claude Code",
            cwd: "/src/secret",
            isLive: false
        )
        let t2 = FastPathTargetSelection.codingSession(
            sessionID: "s-sec-2",
            hostID: nil,
            title: "Launching Chat",
            agentDisplayName: "Claude Code",
            cwd: "/src/secret",
            isLive: true
        )

        _ = tabState.openPermanent(t1)
        _ = tabState.openPermanent(t2)

        let store1 = NativeChatStore(service: service, promptQueueStore: queueStore)
        store1.supportsInPlaceResume = true
        store1.preservesStagedAttachmentsInMemory = true
        await store1.open(target: t1, profile: profile)
        await waitUntil { store1.sessionMetadata != nil }

        var onSessionResumedCalled = false
        store1.onSessionResumed = { _, _, _, _ in
            onSessionResumedCalled = true
        }

        let resumeGate = ParityAsyncGate()
        service.onBeforeResume = {
            await resumeGate.wait()
        }
        let sendGate = ParityAsyncGate()
        service.socket.onBeforeSendPrompt = {
            await sendGate.wait()
        }

        let secretAtt = NativeChatComposerAttachment(
            fileName: "secret.png",
            mimeType: "image/png",
            data: Data([1, 2, 3]),
            systemImage: "photo"
        )
        store1.draftText = "Confidential resume prompt"
        store1.addAttachment(secretAtt)
        let t1SendTask = Task { @MainActor in
            await store1.sendDraft(profile: profile)
        }

        let store2 = NativeChatStore(service: service, promptQueueStore: queueStore)
        store2.supportsInPlaceResume = true
        store2.preservesStagedAttachmentsInMemory = true
        store2.queueInitialPromptForLaunch(
            "Confidential first prompt",
            profileID: profile.id,
            targetID: t2.id,
            attachmentIDs: ["att-secret"]
        )
        store2.ensureOpenForPendingInitialPrompt(target: t2, profile: profile, attachView: false)

        await waitUntil { resumeGate.isWaiting && sendGate.isWaiting }
        XCTAssertTrue(store1.hasInFlightResumeOrInitialPrompt)
        XCTAssertTrue(store2.hasInFlightResumeOrInitialPrompt)

        // 1. App Lock immediately wipes EVERY tab (including protected in-flight tabs) and all drafts/attachments.
        let lockResult = tabState.setLocked(true)
        store1.setLocked(true)
        store2.setLocked(true)
        queueStore.setLocked(true)

        XCTAssertTrue(tabState.tabs.isEmpty)
        XCTAssertTrue(tabState.connectedTabIDs.isEmpty)
        XCTAssertEqual(Set(lockResult.closedTabIDs), [t1.id, t2.id])
        XCTAssertFalse(store1.hasInFlightResumeOrInitialPrompt)
        XCTAssertFalse(store2.hasInFlightResumeOrInitialPrompt)
        XCTAssertTrue(store1.draftText.isEmpty)
        XCTAssertTrue(store1.stagedAttachments.isEmpty)
        XCTAssertTrue(store2.pendingUploadedAttachmentIDs.isEmpty)
        XCTAssertEqual(queueStore.draftCount, 0)
        XCTAssertEqual(queueStore.stagedAttachmentSessionCount, 0)
        XCTAssertEqual(queueStore.uploadedAttachmentSessionCount, 0)

        // Late network completions after App Lock must not invoke onSessionResumed or repopulate RAM.
        resumeGate.open()
        sendGate.open()
        await t1SendTask.value
        await Task.yield()

        XCTAssertFalse(onSessionResumedCalled)
        XCTAssertTrue(store1.draftText.isEmpty)
        XCTAssertTrue(store1.stagedAttachments.isEmpty)
        XCTAssertNil(store1.errorMessage)
        XCTAssertEqual(queueStore.draftCount, 0)
        XCTAssertEqual(queueStore.uploadedAttachmentSessionCount, 0)

        // 2. Logout and server switch also immediately wipe protected tabs.
        tabState.setLocked(false)
        store1.setLocked(false)
        store2.setLocked(false)
        queueStore.setLocked(false)
        service.onBeforeResume = nil
        service.socket.onBeforeSendPrompt = nil

        _ = tabState.openPermanent(t2)
        store2.queueInitialPromptForLaunch("Before logout", profileID: profile.id, targetID: t2.id, attachmentIDs: ["att-l"])
        XCTAssertTrue(store2.hasInFlightResumeOrInitialPrompt)
        let logoutWipe = tabState.wipeAll()
        store2.setAuthenticated(false)
        queueStore.setAuthenticated(false)
        XCTAssertEqual(logoutWipe.closedTabIDs, [t2.id])
        XCTAssertFalse(store2.hasInFlightResumeOrInitialPrompt)

        _ = tabState.openPermanent(t2)
        store2.setAuthenticated(true)
        store2.queueInitialPromptForLaunch("Before switch", profileID: profile.id, targetID: t2.id, attachmentIDs: ["att-s"])
        XCTAssertTrue(store2.hasInFlightResumeOrInitialPrompt)
        let switchWipe = tabState.wipeAll()
        store2.handleServerSwitched()
        queueStore.handleServerSwitched()
        XCTAssertEqual(switchWipe.closedTabIDs, [t2.id])
        XCTAssertFalse(store2.hasInFlightResumeOrInitialPrompt)
    }
}

// MARK: - Deterministic Mock Service for PA-439 Store Tests

@MainActor
private final class ParityAsyncGate {
    private var continuation: CheckedContinuation<Void, Never>?
    private var isOpen = false
    private(set) var isWaiting = false

    func wait() async {
        if isOpen { return }
        isWaiting = true
        await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
            self.continuation = cont
        }
        isWaiting = false
    }

    func open() {
        isOpen = true
        let cont = continuation
        continuation = nil
        cont?.resume()
    }
}

final class ParityMockChatService: NativeChatService, @unchecked Sendable {
    var sessionDetail: NativeChatSessionMetadata?
    var resumePayloads: [NativeResumeSessionRequestPayload] = []
    var resumeError: Error?
    var resumedSessionID: String = "s-resumed"
    var plannerPatches: [NativePlannerChatSettingsPatch] = []
    var initialPlannerQueue: [NativeQueuedPromptSummary] = []
    var cancelledPlannerPromptIDs: [String] = []
    var enqueuedPlannerPrompts: [String] = []
    var connectEmitsBusy: Bool = false
    var onBeforeResume: (@MainActor @Sendable () async -> Void)?
    let socket = ParityRecordingSocket()

    func fetchHistory(profile: ServerProfile, target: FastPathTargetSelection) async throws -> [NativeChatEvent] {
        []
    }

    func fetchSessionDetail(
        profile: ServerProfile,
        sessionID: String,
        hostID: String?
    ) async throws -> NativeChatSessionMetadata? {
        if let sessionDetail, sessionDetail.id == sessionID {
            return sessionDetail
        }
        return nil
    }

    func subscribePlannerEvents(
        profile: ServerProfile,
        chatID: String,
        hostID: String?,
        onEvent: @escaping @Sendable (NativeChatEvent) -> Void
    ) async throws {
        try? await Task.sleep(nanoseconds: 5_000_000_000)
    }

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
    ) async throws -> Int {
        1
    }

    func fetchPlannerQueuedPrompts(
        profile: ServerProfile,
        chatID: String,
        hostID: String?
    ) async throws -> [NativeQueuedPromptSummary] {
        initialPlannerQueue
    }

    func queuePlannerMessageWithSnapshot(
        profile: ServerProfile,
        chatID: String,
        hostID: String?,
        content: String,
        attachmentIDs: [String]
    ) async throws -> [NativeQueuedPromptSummary] {
        enqueuedPlannerPrompts.append(content)
        let entry = NativeQueuedPromptSummary(
            id: "pq-enq-\(enqueuedPlannerPrompts.count)",
            text: content
        )
        initialPlannerQueue.append(entry)
        return initialPlannerQueue
    }

    func cancelPlannerQueuedPrompt(
        profile: ServerProfile,
        chatID: String,
        hostID: String?,
        promptID: String
    ) async throws {
        cancelledPlannerPromptIDs.append(promptID)
        initialPlannerQueue.removeAll { $0.id == promptID }
    }

    func cancelSessionQueuedPrompt(
        profile: ServerProfile,
        sessionID: String,
        hostID: String?,
        promptID: String
    ) async throws {}

    func resolvePlannerApproval(
        profile: ServerProfile,
        chatID: String,
        hostID: String?,
        approvalID: String,
        choice: NativeChatApprovalChoice,
        onEvent: @escaping @Sendable (NativeChatEvent) -> Void
    ) async throws {}

    func interruptPlannerChat(
        profile: ServerProfile,
        chatID: String,
        hostID: String?
    ) async throws {}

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
        onFrame(.attached(
            status: "running",
            busy: connectEmitsBusy,
            epoch: "e-1",
            replayEvents: [],
            pendingPermissions: []
        ))
        return socket
    }

    func uploadAttachment(
        profile: ServerProfile,
        hostID: String?,
        fileName: String,
        mimeType: String,
        data: Data
    ) async throws -> String {
        "att-1"
    }

    func markRead(profile: ServerProfile, target: FastPathTargetSelection) async {}

    func resumeSession(
        profile: ServerProfile,
        hostID: String?,
        payload: NativeResumeSessionRequestPayload
    ) async throws -> NativeChatSessionMetadata {
        resumePayloads.append(payload)
        if let onBeforeResume {
            await onBeforeResume()
        }
        if let resumeError {
            throw resumeError
        }
        return NativeChatSessionMetadata(
            id: resumedSessionID,
            title: payload.title ?? "Resumed",
            agent: payload.agent,
            agentDisplayName: "Claude Code",
            cwd: payload.cwd,
            transport: "structured",
            skipPermissionsEnabled: payload.skipPermissions
        )
    }

    func updatePlannerChatSettings(
        profile: ServerProfile,
        chatID: String,
        hostID: String?,
        patch: NativePlannerChatSettingsPatch
    ) async throws -> NativeChatPlannerMetadata? {
        plannerPatches.append(patch)
        return nil
    }
}

final class ParityRecordingSocket: NativeStructuredSessionSocket, @unchecked Sendable {
    var sentPrompts: [(text: String, attachmentIDs: [String])] = []
    var sendPromptError: Error?
    var sentModels: [String] = []
    var sentEfforts: [String?] = []
    var sentPermissionAnswers: [(requestID: String, choice: NativeChatApprovalChoice, message: String?, answer: NativeChatQuestionAnswer?)] = []
    var cancelledPromptIDs: [String] = []
    var onBeforeSendPrompt: (@MainActor @Sendable () async -> Void)?

    func sendPrompt(text: String, attachmentIDs: [String]) async throws {
        if let onBeforeSendPrompt {
            await onBeforeSendPrompt()
        }
        if let sendPromptError {
            throw sendPromptError
        }
        sentPrompts.append((text, attachmentIDs))
    }
    func sendInterrupt() async throws {}
    func sendMode(_ modeID: String) async throws {}
    func sendModel(_ model: String) async throws {
        sentModels.append(model)
    }
    func sendEffort(_ effort: String?) async throws {
        sentEfforts.append(effort)
    }
    func sendLocalCommand(name: String, args: String) async throws {}
    func sendPermission(
        requestID: String,
        choice: NativeChatApprovalChoice,
        message: String?,
        answer: NativeChatQuestionAnswer?
    ) async throws {
        sentPermissionAnswers.append((requestID, choice, message, answer))
    }
    func sendQueuedPromptAction(promptID: String, action: String) async throws {
        if action == "cancel" {
            cancelledPromptIDs.append(promptID)
        }
    }
    func close() {}
}
