import Foundation
import XCTest
@testable import PocketAgentCore

final class MacTranscriptActivityTests: XCTestCase {
    // MARK: - Activity Kind Classification

    func testActivityKindClassificationCoversCodingAndPlannerTools() {
        XCTAssertEqual(MacTranscriptActivityKind.classify(toolName: "Read"), .read)
        XCTAssertEqual(MacTranscriptActivityKind.classify(toolName: "read_file"), .read)
        XCTAssertEqual(MacTranscriptActivityKind.classify(toolName: "list_dir"), .read)
        XCTAssertEqual(MacTranscriptActivityKind.classify(toolName: "Grep"), .search)
        XCTAssertEqual(MacTranscriptActivityKind.classify(toolName: "Glob"), .search)
        XCTAssertEqual(MacTranscriptActivityKind.classify(toolName: "WebSearch"), .search)
        XCTAssertEqual(MacTranscriptActivityKind.classify(toolName: "grep_files"), .search)
        XCTAssertEqual(MacTranscriptActivityKind.classify(toolName: "Edit"), .edit)
        XCTAssertEqual(MacTranscriptActivityKind.classify(toolName: "Write"), .edit)
        XCTAssertEqual(MacTranscriptActivityKind.classify(toolName: "doc_edit"), .edit)
        XCTAssertEqual(MacTranscriptActivityKind.classify(toolName: "Bash"), .command)
        XCTAssertEqual(MacTranscriptActivityKind.classify(toolName: "exec_command"), .command)
        XCTAssertEqual(MacTranscriptActivityKind.classify(toolName: "WebFetch"), .web)
        XCTAssertEqual(MacTranscriptActivityKind.classify(toolName: "browser_snapshot"), .web)
        XCTAssertEqual(MacTranscriptActivityKind.classify(toolName: "desktop_click"), .desktop)
        XCTAssertEqual(MacTranscriptActivityKind.classify(toolName: "Agent"), .subagent)
        XCTAssertEqual(MacTranscriptActivityKind.classify(toolName: "TodoWrite"), .task)
        XCTAssertEqual(MacTranscriptActivityKind.classify(toolName: "custom_mcp_widget"), .other)
        XCTAssertEqual(MacTranscriptActivityKind.classify(toolName: "   "), .other)
    }

    // MARK: - Consecutive Tool Grouping & Failure Preservation

    func testConsecutiveCompletedToolsSummarizeMatchingTicketExample() {
        let items: [NativeChatTimelineItem] = [
            .toolCall(makeTool(id: "t1", name: "Read", summary: "Read A.swift", status: .ok)),
            .toolCall(makeTool(id: "t2", name: "Read", summary: "Read B.swift", status: .ok)),
            .toolCall(makeTool(id: "t3", name: "Read", summary: "Read C.swift", status: .ok)),
            .toolCall(makeTool(id: "t4", name: "Read", summary: "Read D.swift", status: .ok)),
            .toolCall(makeTool(id: "t5", name: "Grep", summary: "Search MacToolbarModel", status: .ok)),
            .toolCall(makeTool(id: "t6", name: "Glob", summary: "Find *.swift", status: .ok)),
            .message(id: "a1", role: .assistant, text: "Done.", attachmentNames: [], isStreaming: false, isInterim: false),
        ]

        let rows = MacTranscriptActivityGrouper.groupBodyItems(items)
        XCTAssertEqual(rows.count, 2)

        guard case .toolGroup(let group) = rows[0] else {
            return XCTFail("Expected first row to be a collapsed tool group")
        }
        XCTAssertEqual(group.id, "toolGroup:t1")
        XCTAssertEqual(group.tools.count, 6)
        XCTAssertEqual(group.summaryText, "Read 4 files, ran 2 searches")
        XCTAssertEqual(
            group.kindCounts,
            [
                MacTranscriptActivityKindCount(kind: .read, count: 4),
                MacTranscriptActivityKindCount(kind: .search, count: 2),
            ]
        )
        XCTAssertTrue(group.containsTimelineID("tool:t5"))
        XCTAssertFalse(group.containsTimelineID("tool:missing"))

        guard case .timelineItem(.message(let msgID, .assistant, _, _, _, _)) = rows[1] else {
            return XCTFail("Expected trailing assistant message")
        }
        XCTAssertEqual(msgID, "a1")
    }

    func testSingleCompletedToolStaysIndividualRow() {
        let items: [NativeChatTimelineItem] = [
            .toolCall(makeTool(id: "t1", name: "Read", summary: "Read README.md", status: .ok)),
        ]
        let rows = MacTranscriptActivityGrouper.groupBodyItems(items)
        XCTAssertEqual(rows.count, 1)
        guard case .timelineItem(.toolCall(let tool)) = rows[0] else {
            return XCTFail("Single tool call should remain an individual row")
        }
        XCTAssertEqual(tool.id, "t1")
    }

    func testFailuresDeniedAndRunningCallsNeverHideInsideCollapsedGroups() {
        let items: [NativeChatTimelineItem] = [
            .toolCall(makeTool(id: "t1", name: "Read", summary: "Read A.swift", status: .ok)),
            .toolCall(makeTool(id: "t2", name: "Read", summary: "Read B.swift", status: .ok)),
            .toolCall(makeTool(id: "t3", name: "Bash", summary: "Run swift test", status: .error)),
            .toolCall(makeTool(id: "t4", name: "Bash", summary: "Run rm -rf /tmp/x", status: .denied)),
            .toolCall(makeTool(id: "t5", name: "Grep", summary: "Search foo", status: .ok)),
            .toolCall(makeTool(id: "t6", name: "Grep", summary: "Search bar", status: .ok)),
            .toolCall(makeTool(id: "t7", name: "Bash", summary: "Run swift build", status: .running)),
        ]

        let rows = MacTranscriptActivityGrouper.groupBodyItems(items)
        XCTAssertEqual(rows.count, 5)

        if case .toolGroup(let firstGroup) = rows[0] {
            XCTAssertEqual(firstGroup.summaryText, "Read 2 files")
        } else {
            XCTFail("Expected leading tool group")
        }

        if case .timelineItem(.toolCall(let errTool)) = rows[1] {
            XCTAssertEqual(errTool.id, "t3")
            XCTAssertEqual(errTool.status, .error)
        } else {
            XCTFail("Expected error tool as standalone visible row")
        }

        if case .timelineItem(.toolCall(let deniedTool)) = rows[2] {
            XCTAssertEqual(deniedTool.id, "t4")
            XCTAssertEqual(deniedTool.status, .denied)
        } else {
            XCTFail("Expected denied tool as standalone visible row")
        }

        if case .toolGroup(let secondGroup) = rows[3] {
            XCTAssertEqual(secondGroup.summaryText, "Ran 2 searches")
        } else {
            XCTFail("Expected second tool group")
        }

        if case .timelineItem(.toolCall(let runningTool)) = rows[4] {
            XCTAssertEqual(runningTool.id, "t7")
            XCTAssertEqual(runningTool.status, .running)
        } else {
            XCTFail("Expected running tool as standalone live row")
        }
    }

    func testStreamingCompletionPreservesGroupIDStability() {
        let whileStreaming: [NativeChatTimelineItem] = [
            .toolCall(makeTool(id: "t1", name: "Read", summary: "Read A.swift", status: .ok)),
            .toolCall(makeTool(id: "t2", name: "Read", summary: "Read B.swift", status: .ok)),
            .toolCall(makeTool(id: "t3", name: "Edit", summary: "Edit B.swift", status: .running)),
        ]
        let afterDone: [NativeChatTimelineItem] = [
            .toolCall(makeTool(id: "t1", name: "Read", summary: "Read A.swift", status: .ok)),
            .toolCall(makeTool(id: "t2", name: "Read", summary: "Read B.swift", status: .ok)),
            .toolCall(makeTool(id: "t3", name: "Edit", summary: "Edit B.swift", status: .ok)),
        ]

        let beforeRows = MacTranscriptActivityGrouper.groupBodyItems(whileStreaming)
        let afterRows = MacTranscriptActivityGrouper.groupBodyItems(afterDone)
        XCTAssertEqual(beforeRows.count, 2)
        XCTAssertEqual(afterRows.count, 1)
        XCTAssertEqual(beforeRows[0].id, "toolGroup:t1")
        XCTAssertEqual(afterRows[0].id, "toolGroup:t1")
        if case .toolGroup(let group) = afterRows[0] {
            XCTAssertEqual(group.summaryText, "Read 2 files, edited 1 file")
        } else {
            XCTFail("Expected merged group after streaming tool completed")
        }
    }

    // MARK: - Activity Formatting & VoiceOver State Labels

    func testSingleToolTitleStatusAndVoiceOverLabels() {
        let readOk = makeTool(id: "1", name: "Read", summary: "Read MacNativeChatView.swift", status: .ok)
        XCTAssertEqual(MacTranscriptActivityFormatter.singleToolTitle(readOk), "Read MacNativeChatView.swift")
        XCTAssertNil(MacTranscriptActivityFormatter.visibleStatusText(for: .ok))
        XCTAssertEqual(
            MacTranscriptActivityFormatter.toolAccessibilityLabel(readOk, isExpanded: false),
            "Read MacNativeChatView.swift, completed, collapsed"
        )

        let bashFail = makeTool(id: "2", name: "Bash", summary: "Run swift test", status: .error)
        XCTAssertEqual(MacTranscriptActivityFormatter.singleToolTitle(bashFail), "Run swift test")
        XCTAssertEqual(MacTranscriptActivityFormatter.visibleStatusText(for: .error), "Failed")
        XCTAssertEqual(
            MacTranscriptActivityFormatter.toolAccessibilityLabel(bashFail, isExpanded: true),
            "Run swift test, failed, expanded"
        )

        let denied = makeTool(id: "3", name: "Bash", summary: "Run deploy.sh", status: .denied)
        XCTAssertEqual(MacTranscriptActivityFormatter.visibleStatusText(for: .denied), "Denied")
        XCTAssertEqual(
            MacTranscriptActivityFormatter.toolAccessibilityLabel(denied, isExpanded: false),
            "Run deploy.sh, denied, collapsed"
        )

        let running = makeTool(id: "4", name: "custom_tool", summary: "checking status", status: .running)
        XCTAssertEqual(MacTranscriptActivityFormatter.singleToolTitle(running), "custom_tool: checking status")
        XCTAssertNil(MacTranscriptActivityFormatter.visibleStatusText(for: .running))
        XCTAssertEqual(
            MacTranscriptActivityFormatter.toolAccessibilityLabel(running, isExpanded: false),
            "custom_tool: checking status, running, collapsed"
        )

        let group = MacTranscriptActivityGrouper.makeToolGroup([readOk, makeTool(id: "5", name: "Read", summary: "Read B.swift", status: .ok)])
        XCTAssertEqual(
            MacTranscriptActivityFormatter.toolGroupAccessibilityLabel(group, isExpanded: false),
            "Read 2 files, 2 tool calls completed, collapsed"
        )
        XCTAssertEqual(
            MacTranscriptActivityFormatter.thinkingAccessibilityLabel(isStreaming: true, isExpanded: false),
            "Thinking, in progress, collapsed"
        )
        XCTAssertEqual(
            MacTranscriptActivityFormatter.thinkingAccessibilityLabel(isStreaming: false, isExpanded: true),
            "Thought process, completed, expanded"
        )
    }

    // MARK: - Composer Notice Priority (Most Important First)

    func testComposerStatusLineStrictPriorityOrder() {
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        let limit = NativeRateLimitInfo(provider: "claude", resetsAtLabel: "4:00 PM")
        let highContext = NativeContextUsage(usedTokens: 86_000, contextWindow: 100_000)
        let highProvider = NativeUsageProviderSnapshot(
            provider: .claude,
            available: true,
            windows: [
                NativeUsageWindow(
                    label: "5h window",
                    percentUsed: 91,
                    resetsAtEpochSec: now.timeIntervalSince1970 + 1_800
                ),
            ],
            hostID: "h1"
        )

        // 1. Chat error beats everything else.
        let p1 = MacToolbarModel.buildComposerStatusLine(
            isLocked: false,
            isCodingSession: true,
            isPlannerChat: false,
            sessionIsLive: true,
            connectionState: .disconnected,
            isReconnecting: false,
            isResuming: true,
            resumingReason: "Resuming",
            rateLimit: limit,
            rateLimitScheduledSuccess: false,
            chatErrorMessage: "WebSocket rejected",
            dictationErrorMessage: "Mic denied",
            contextUsage: highContext,
            usageProviders: [highProvider],
            isHub: true,
            selectedHostID: "h1",
            activeAgentID: "claude",
            hasRecoveredDraft: true,
            now: now
        )
        XCTAssertEqual(p1?.kind, .chatError)
        XCTAssertEqual(p1?.tone, .red)

        // 2. Dictation error beats disconnected/resuming/rate-limit/usage/draft.
        let p2 = MacToolbarModel.buildComposerStatusLine(
            isLocked: false,
            isCodingSession: true,
            isPlannerChat: false,
            sessionIsLive: true,
            connectionState: .disconnected,
            isReconnecting: false,
            isResuming: true,
            resumingReason: "Resuming",
            rateLimit: limit,
            rateLimitScheduledSuccess: false,
            chatErrorMessage: nil,
            dictationErrorMessage: "Mic denied",
            contextUsage: highContext,
            usageProviders: [highProvider],
            isHub: true,
            selectedHostID: "h1",
            activeAgentID: "claude",
            hasRecoveredDraft: true,
            now: now
        )
        XCTAssertEqual(p2?.kind, .dictationError)
        XCTAssertEqual(p2?.tone, .red)

        // 3. Disconnected beats resuming, rate limit (merges rate limit), usage, recovered draft.
        let p3 = MacToolbarModel.buildComposerStatusLine(
            isLocked: false,
            isCodingSession: true,
            isPlannerChat: false,
            sessionIsLive: true,
            connectionState: .disconnected,
            isReconnecting: false,
            isResuming: true,
            resumingReason: "Resuming",
            rateLimit: limit,
            rateLimitScheduledSuccess: false,
            chatErrorMessage: nil,
            dictationErrorMessage: nil,
            contextUsage: highContext,
            usageProviders: [highProvider],
            isHub: true,
            selectedHostID: "h1",
            activeAgentID: "claude",
            hasRecoveredDraft: true,
            now: now
        )
        XCTAssertEqual(p3?.kind, .disconnected)
        XCTAssertEqual(p3?.tone, .red)
        XCTAssertEqual(p3?.showsScheduleContinue, true)

        // 4. Reconnecting beats resuming, rate limit, usage, recovered draft.
        let p4 = MacToolbarModel.buildComposerStatusLine(
            isLocked: false,
            isCodingSession: true,
            isPlannerChat: false,
            sessionIsLive: true,
            connectionState: .reconnecting,
            isReconnecting: true,
            isResuming: true,
            resumingReason: "Resuming",
            rateLimit: limit,
            rateLimitScheduledSuccess: false,
            chatErrorMessage: nil,
            dictationErrorMessage: nil,
            contextUsage: highContext,
            usageProviders: [highProvider],
            isHub: true,
            selectedHostID: "h1",
            activeAgentID: "claude",
            hasRecoveredDraft: true,
            now: now
        )
        XCTAssertEqual(p4?.kind, .reconnecting)
        XCTAssertEqual(p4?.tone, .orange)

        // 5. Resuming beats rate limit, usage, recovered draft.
        let p5 = MacToolbarModel.buildComposerStatusLine(
            isLocked: false,
            isCodingSession: true,
            isPlannerChat: false,
            sessionIsLive: true,
            connectionState: .connected,
            isReconnecting: false,
            isResuming: true,
            resumingReason: "Resuming after restart",
            rateLimit: limit,
            rateLimitScheduledSuccess: false,
            chatErrorMessage: nil,
            dictationErrorMessage: nil,
            contextUsage: highContext,
            usageProviders: [highProvider],
            isHub: true,
            selectedHostID: "h1",
            activeAgentID: "claude",
            hasRecoveredDraft: true,
            now: now
        )
        XCTAssertEqual(p5?.kind, .resuming)
        XCTAssertEqual(p5?.showsStopAction, true)

        // 6. Rate limit beats usage warning and recovered draft.
        let p6 = MacToolbarModel.buildComposerStatusLine(
            isLocked: false,
            isCodingSession: true,
            isPlannerChat: false,
            sessionIsLive: true,
            connectionState: .connected,
            isReconnecting: false,
            isResuming: false,
            resumingReason: nil,
            rateLimit: limit,
            rateLimitScheduledSuccess: false,
            chatErrorMessage: nil,
            dictationErrorMessage: nil,
            contextUsage: highContext,
            usageProviders: [highProvider],
            isHub: true,
            selectedHostID: "h1",
            activeAgentID: "claude",
            hasRecoveredDraft: true,
            now: now
        )
        XCTAssertEqual(p6?.kind, .rateLimit)
        XCTAssertEqual(p6?.showsScheduleContinue, true)

        // 7. Usage warning (>= 80%) beats recovered draft and prioritizes higher percentage.
        let p7 = MacToolbarModel.buildComposerStatusLine(
            isLocked: false,
            isCodingSession: true,
            isPlannerChat: false,
            sessionIsLive: true,
            connectionState: .connected,
            isReconnecting: false,
            isResuming: false,
            resumingReason: nil,
            rateLimit: nil,
            rateLimitScheduledSuccess: false,
            chatErrorMessage: nil,
            dictationErrorMessage: nil,
            contextUsage: highContext,
            usageProviders: [highProvider],
            isHub: true,
            selectedHostID: "h1",
            activeAgentID: "claude",
            hasRecoveredDraft: true,
            now: now
        )
        XCTAssertEqual(p7?.kind, .usageWarning)
        XCTAssertEqual(p7?.tone, .orange)
        XCTAssertEqual(p7?.showsOpenInspectorInfoAction, true)
        XCTAssertEqual(p7?.text, "Claude 5h limit 91% · Context 86%")

        // 8. Recovered draft shows when everything above it is healthy/below 80%.
        let calmContext = NativeContextUsage(usedTokens: 79_000, contextWindow: 100_000)
        let calmProvider = NativeUsageProviderSnapshot(
            provider: .claude,
            available: true,
            windows: [NativeUsageWindow(label: "5h window", percentUsed: 79)],
            hostID: "h1"
        )
        let p8 = MacToolbarModel.buildComposerStatusLine(
            isLocked: false,
            isCodingSession: true,
            isPlannerChat: false,
            sessionIsLive: true,
            connectionState: .connected,
            isReconnecting: false,
            isResuming: false,
            resumingReason: nil,
            rateLimit: nil,
            rateLimitScheduledSuccess: false,
            chatErrorMessage: nil,
            dictationErrorMessage: nil,
            contextUsage: calmContext,
            usageProviders: [calmProvider],
            isHub: true,
            selectedHostID: "h1",
            activeAgentID: "claude",
            hasRecoveredDraft: true,
            now: now
        )
        XCTAssertEqual(p8?.kind, .recoveredDraft)
        XCTAssertEqual(p8?.tone, .secondary)
        XCTAssertEqual(p8?.showsClearRecoveredDraftAction, true)
        XCTAssertEqual(p8?.showsDismissRecoveredDraftAction, true)
    }

    func testComposerUsageWarningScopesByHostAndActiveCodingProvider() {
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        let claudeHost1 = NativeUsageProviderSnapshot(
            provider: .claude,
            available: true,
            windows: [NativeUsageWindow(label: "5h", percentUsed: 95)],
            hostID: "h1"
        )
        let codexHost2 = NativeUsageProviderSnapshot(
            provider: .codex,
            available: true,
            windows: [NativeUsageWindow(label: "Weekly", percentUsed: 84, resetsAtLabel: "Mon")],
            hostID: "h2"
        )

        // Codex session on h1 should NOT warn about Claude's 95% or h2's Codex 84%.
        let unaffected = MacToolbarModel.buildComposerStatusLine(
            isLocked: false,
            isCodingSession: true,
            isPlannerChat: false,
            sessionIsLive: true,
            connectionState: .connected,
            isReconnecting: false,
            isResuming: false,
            resumingReason: nil,
            rateLimit: nil,
            rateLimitScheduledSuccess: false,
            chatErrorMessage: nil,
            dictationErrorMessage: nil,
            usageProviders: [claudeHost1, codexHost2],
            isHub: true,
            selectedHostID: "h1",
            activeAgentID: "codex",
            now: now
        )
        XCTAssertNil(unaffected)

        // Codex session on h2 SHOULD warn about h2's Codex 84%.
        let affected = MacToolbarModel.buildComposerStatusLine(
            isLocked: false,
            isCodingSession: true,
            isPlannerChat: false,
            sessionIsLive: true,
            connectionState: .connected,
            isReconnecting: false,
            isResuming: false,
            resumingReason: nil,
            rateLimit: nil,
            rateLimitScheduledSuccess: false,
            chatErrorMessage: nil,
            dictationErrorMessage: nil,
            usageProviders: [claudeHost1, codexHost2],
            isHub: true,
            selectedHostID: "h2",
            activeAgentID: "codex",
            now: now
        )
        XCTAssertEqual(affected?.kind, .usageWarning)
        XCTAssertEqual(affected?.tone, .orange)
        XCTAssertEqual(affected?.text, "Codex weekly limit 84% used · Resets Mon")
    }

    // MARK: - Composer Approval Mode Presentation & VoiceOver

    func testComposerApprovalModeReflectsRealSessionAndPlannerSettings() {
        let codingTarget = FastPathTargetSelection.codingSession(
            sessionID: "s-1",
            hostID: nil,
            title: "Refactor",
            agentDisplayName: "Claude Code",
            cwd: "/src/repo",
            isLive: true,
            skipPermissionsEnabled: false
        )
        let modes = [
            NativeAgentModeInfo(id: "default", name: "Default", description: "Ask before editing or running commands."),
            NativeAgentModeInfo(id: "auto", name: "Auto", description: "Auto-approve safe actions."),
        ]

        // 1. Normal Ask first
        let askFirst = MacToolbarModel.resolveComposerApprovalMode(
            isLocked: false,
            target: codingTarget,
            sessionMetadata: NativeChatSessionMetadata(id: "s-1", skipPermissionsEnabled: false),
            effectiveModeID: "default",
            currentModeLabel: "Default",
            sessionIsLive: true,
            connectionState: .connected,
            availableModes: modes
        )
        XCTAssertEqual(askFirst?.kind, .askFirst)
        XCTAssertEqual(askFirst?.label, "Ask first")
        XCTAssertEqual(askFirst?.isWarning, false)
        XCTAssertEqual(askFirst?.supportsModeSelection, true)
        XCTAssertEqual(askFirst?.accessibilityLabel, "Approval mode")
        XCTAssertEqual(askFirst?.accessibilityValue, "Ask first, approvals required")

        // 2. Auto-approve via skipPermissions fallback BEFORE metadata finishes loading
        let autoFallbackTarget = FastPathTargetSelection.codingSession(
            sessionID: "s-2",
            hostID: nil,
            title: "Unattended",
            agentDisplayName: "Claude Code",
            cwd: "/src/repo",
            isLive: true,
            skipPermissionsEnabled: true
        )
        let autoBeforeLoad = MacToolbarModel.resolveComposerApprovalMode(
            isLocked: false,
            target: autoFallbackTarget,
            sessionMetadata: NativeChatSessionMetadata(id: "s-stale", skipPermissionsEnabled: false),
            sessionIsLive: true,
            connectionState: .connecting,
            availableModes: []
        )
        XCTAssertEqual(autoBeforeLoad?.kind, .autoApprove)
        XCTAssertEqual(autoBeforeLoad?.label, "Auto-approve")
        XCTAssertEqual(autoBeforeLoad?.isWarning, true)
        XCTAssertEqual(autoBeforeLoad?.supportsModeSelection, false)
        XCTAssertEqual(autoBeforeLoad?.accessibilityValue, "Auto-approve, approvals bypassed")

        // 3. Edits auto-approved via approvalDisclosure (without full skip)
        let editsAuto = MacToolbarModel.resolveComposerApprovalMode(
            isLocked: false,
            target: codingTarget,
            sessionMetadata: NativeChatSessionMetadata(
                id: "s-1",
                skipPermissionsEnabled: false,
                approvalDisclosure: "File edits inside the workspace are auto-approved."
            ),
            sessionIsLive: true,
            connectionState: .connected,
            availableModes: []
        )
        XCTAssertEqual(editsAuto?.kind, .editsAutoApproved)
        XCTAssertEqual(editsAuto?.label, "Edits auto-approved")
        XCTAssertEqual(editsAuto?.isWarning, true)
        XCTAssertEqual(editsAuto?.accessibilityValue, "Edits auto-approved")

        // 4. Pocket Agent chat never enables mode selection (no new way to skip approvals)
        let plannerTarget = FastPathTargetSelection.plannerChat(
            chatID: "p-1",
            hostID: nil,
            title: "Assistant",
            workspaceName: "Default",
            skipToolApprovalsEnabled: false
        )
        let plannerAsk = MacToolbarModel.resolveComposerApprovalMode(
            isLocked: false,
            target: plannerTarget,
            plannerMetadata: NativeChatPlannerMetadata(id: "p-1", workspaceName: "Default"),
            sessionIsLive: true,
            connectionState: .connected,
            availableModes: modes
        )
        XCTAssertEqual(plannerAsk?.kind, .askFirst)
        XCTAssertEqual(plannerAsk?.supportsModeSelection, false)

        let plannerEdits = MacToolbarModel.resolveComposerApprovalMode(
            isLocked: false,
            target: plannerTarget,
            plannerMetadata: NativeChatPlannerMetadata(
                id: "p-1",
                workspaceName: "Default",
                docWorkspaceName: "Q4 Docs",
                docWorkspaceAutoApproveEdits: true
            )
        )
        XCTAssertEqual(plannerEdits?.kind, .editsAutoApproved)
        XCTAssertEqual(plannerEdits?.isWarning, true)
        XCTAssertEqual(plannerEdits?.supportsModeSelection, false)

        // 5. Locked & terminal targets return nil; resumable conversation shows Ask first (never auto-approve)
        XCTAssertNil(MacToolbarModel.resolveComposerApprovalMode(
            isLocked: true,
            target: autoFallbackTarget,
            sessionIsLive: true,
            connectionState: .connected
        ))
        XCTAssertNil(MacToolbarModel.resolveComposerApprovalMode(
            isLocked: false,
            target: .terminalSession(
                sessionID: "term-1",
                hostID: nil,
                title: "Shell",
                agentDisplayName: "Terminal",
                cwd: "/src",
                isLive: true
            )
        ))
        let convMode = MacToolbarModel.resolveComposerApprovalMode(
            isLocked: false,
            target: .conversation(
                conversationID: "c-1",
                hostID: nil,
                title: "Old chat",
                agentDisplayName: "Claude",
                cwd: "/src"
            )
        )
        XCTAssertEqual(convMode?.kind, .askFirst)
        XCTAssertEqual(convMode?.isWarning, false)
        XCTAssertEqual(convMode?.skipPermissionsEnabled, false)
    }

    // MARK: - Approval Unloaded & Truncated Fail-Closed Guard

    func testPermissionRequestDisablesAllowWhenInputIsUnloadedOrTruncated() {
        // Missing `input` field -> unloaded -> Allow strictly disabled.
        let missingInput = NativeChatEventParser.parse(dictionary: [
            "kind": "permission_request",
            "id": "p-missing",
            "toolName": "Bash",
            "title": "Run shell command",
        ])
        guard case .permissionRequest(let unloadedReq) = missingInput else {
            return XCTFail("Expected permissionRequest")
        }
        XCTAssertFalse(unloadedReq.isInputLoaded)
        XCTAssertFalse(unloadedReq.allowsInlineApproval)

        // Explicit empty `{}` object for zero-argument tool -> loaded -> Allow enabled.
        let emptyInput = NativeChatEventParser.parse(dictionary: [
            "kind": "permission_request",
            "id": "p-empty",
            "toolName": "desktop_screenshot",
            "title": "Capture screenshot",
            "input": [String: Any](),
        ])
        guard case .permissionRequest(let zeroArgReq) = emptyInput else {
            return XCTFail("Expected permissionRequest")
        }
        XCTAssertTrue(zeroArgReq.isInputLoaded)
        XCTAssertTrue(zeroArgReq.allowsInlineApproval)

        // Explicit `inputLoaded: false` -> unloaded -> Allow strictly disabled.
        let serverUnloaded = NativeChatEventParser.parse(dictionary: [
            "kind": "permission_request",
            "id": "p-flag",
            "toolName": "Bash",
            "title": "Run command",
            "input": ["command": "echo hi"],
            "inputLoaded": false,
        ])
        guard case .permissionRequest(let flaggedReq) = serverUnloaded else {
            return XCTFail("Expected permissionRequest")
        }
        XCTAssertFalse(flaggedReq.isInputLoaded)
        XCTAssertFalse(flaggedReq.allowsInlineApproval)
    }

    // MARK: - Helpers

    private func makeTool(
        id: String,
        name: String,
        summary: String,
        status: NativeChatToolStatus
    ) -> NativeChatToolCallItem {
        NativeChatToolCallItem(
            id: id,
            name: name,
            summary: summary,
            status: status
        )
    }
}
