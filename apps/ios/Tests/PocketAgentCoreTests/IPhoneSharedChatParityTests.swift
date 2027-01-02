import Foundation
import XCTest
@testable import PocketAgentCore
#if canImport(UIKit)
import SwiftUI
import UIKit
@testable import PocketAgentUI
#endif

// MARK: - PA-449 Tests: iPhone & Compact iPad SharedChat Parity

@MainActor
final class IPhoneSharedChatParityTests: XCTestCase {

    // MARK: - Compact Sticky Pinned Prompts (Phone Cap & Landscape < 600 pt Suppression)

    func testStickyPromptPhoneCapAndLandscapeSuppression() {
        // 402x874 iPhone 17 Pro portrait: capped at 2 slots (vs 3 on iPad/Mac).
        XCTAssertEqual(
            NativeChatStickyPromptLayout.effectiveStickyWindow(
                viewportHeight: 874,
                viewportWidth: 402,
                containerHeight: 620,
                isPhone: true
            ),
            2
        )

        // 375x667 iPhone SE portrait: viewport < 680 caps to 1 slot.
        XCTAssertEqual(
            NativeChatStickyPromptLayout.effectiveStickyWindow(
                viewportHeight: 667,
                viewportWidth: 375,
                containerHeight: 500,
                isPhone: true
            ),
            1
        )

        // 874x402 iPhone 17 Pro landscape (vw > vh && vh < 600): suppressed (0 slots).
        XCTAssertEqual(
            NativeChatStickyPromptLayout.effectiveStickyWindow(
                viewportHeight: 402,
                viewportWidth: 874,
                containerHeight: 350,
                isPhone: true
            ),
            0
        )

        // Even a taller landscape phone with vh = 599 is suppressed.
        XCTAssertEqual(
            NativeChatStickyPromptLayout.effectiveStickyWindow(
                viewportHeight: 599,
                viewportWidth: 900,
                containerHeight: 500,
                isPhone: true
            ),
            0
        )

        // iPhone portrait with keyboard open (short viewport < 520): suppressed.
        XCTAssertEqual(
            NativeChatStickyPromptLayout.effectiveStickyWindow(
                viewportHeight: 440,
                viewportWidth: 402,
                containerHeight: 310,
                isPhone: true
            ),
            0
        )

        // Wide iPad / macOS unchanged: keeps 3 slots.
        XCTAssertEqual(
            NativeChatStickyPromptLayout.effectiveStickyWindow(
                viewportHeight: 820,
                viewportWidth: 1180,
                containerHeight: 680,
                isPhone: false
            ),
            3
        )
    }

    // MARK: - Compact Floating Composer Layout Policy (375-402 pt, Landscape, Large Dynamic Type)

    func testCompactComposerPolicyRegularAndMacStaySingleRow() {
        XCTAssertEqual(
            NativeChatCompactComposerPolicy.resolveLayout(
                isCompactWidth: false,
                availableWidth: 680,
                hasApprovalMode: true,
                isApprovalWarning: true,
                hasModelPicker: true,
                isAccessibilityDynamicType: false
            ),
            .singleRow
        )
        XCTAssertEqual(
            NativeChatCompactComposerPolicy.resolveLayout(
                isCompactWidth: false,
                availableWidth: 380,
                hasApprovalMode: true,
                isApprovalWarning: true,
                hasModelPicker: true,
                isAccessibilityDynamicType: true
            ),
            .singleRow
        )
    }

    func testCompactComposerPolicyAdaptsPortraitLandscapeAndLargeDynamicType() {
        // 402 pt iPhone portrait with approval badge moved to the title bar -> stays single-row (2-line composer).
        XCTAssertEqual(
            NativeChatCompactComposerPolicy.resolveLayout(
                isCompactWidth: true,
                availableWidth: 358,
                hasApprovalMode: false,
                isApprovalWarning: false,
                hasModelPicker: true,
                isAccessibilityDynamicType: false
            ),
            .singleRow
        )

        // 402 pt iPhone portrait (composer inner ~378 pt) with approval + model -> two-row inline chips.
        XCTAssertEqual(
            NativeChatCompactComposerPolicy.resolveLayout(
                isCompactWidth: true,
                availableWidth: 378,
                hasApprovalMode: true,
                isApprovalWarning: false,
                hasModelPicker: true,
                isAccessibilityDynamicType: false
            ),
            .twoRowInlineChips
        )

        // 402 pt iPhone portrait with orange Auto-approve + large Accessibility Dynamic Type -> stacked chips.
        XCTAssertEqual(
            NativeChatCompactComposerPolicy.resolveLayout(
                isCompactWidth: true,
                availableWidth: 378,
                hasApprovalMode: true,
                isApprovalWarning: true,
                hasModelPicker: true,
                isAccessibilityDynamicType: true
            ),
            .twoRowStackedChips
        )

        // Narrow width (< 340 pt) with orange Auto-approve warning + model picker -> stacked chips so warning never truncates.
        XCTAssertEqual(
            NativeChatCompactComposerPolicy.resolveLayout(
                isCompactWidth: true,
                availableWidth: 330,
                hasApprovalMode: true,
                isApprovalWarning: true,
                hasModelPicker: true,
                isAccessibilityDynamicType: false
            ),
            .twoRowStackedChips
        )

        // Landscape iPhone (~700 pt available) -> fits cleanly in single row to preserve vertical height above keyboard.
        XCTAssertEqual(
            NativeChatCompactComposerPolicy.resolveLayout(
                isCompactWidth: true,
                availableWidth: 700,
                hasApprovalMode: true,
                isApprovalWarning: true,
                hasModelPicker: true,
                isAccessibilityDynamicType: false
            ),
            .singleRow
        )

        // Picker height cap shrinks cleanly on landscape phone while preserving default on tall viewports.
        XCTAssertEqual(
            NativeChatCompactComposerPolicy.maxPickerHeight(
                visibleTranscriptHeight: 260,
                isCompactWidth: true
            ),
            106
        )
        XCTAssertEqual(
            NativeChatCompactComposerPolicy.maxPickerHeight(
                visibleTranscriptHeight: 700,
                isCompactWidth: false
            ),
            240
        )
    }

    // MARK: - Inspector Info Tab Enabled for iPhone

    func testInspectorInfoTabEnabledAndPersistedOnIPhone() {
        let suite = "PA449.InspectorInfo.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }

        let prefs = WorkspaceSplitPreferencesStore(defaults: defaults)
        let store = WorkspaceInspectorStore(preferences: prefs, initialDeviceClass: .iphone)
        XCTAssertEqual(store.selectedTab, .info)

        store.selectTab(.diff)
        XCTAssertEqual(prefs.loadTab(for: .iphone), .diff)

        store.selectTab(.info)
        XCTAssertEqual(prefs.loadTab(for: .iphone), .info)

        let reloaded = WorkspaceInspectorStore(preferences: prefs, initialDeviceClass: .iphone)
        XCTAssertEqual(reloaded.selectedTab, .info)

        // When a view lacks Info tab content, resolveTab falls back cleanly to first available tab.
        let tabsWithoutInfo = WorkspaceSplitLayoutCalculator.availableTabs(
            hasGitDiff: true,
            hasWorkspaceFiles: true,
            hasPairedTerminalCwd: false,
            hasArtifacts: true,
            hasInfo: false
        )
        XCTAssertEqual(
            WorkspaceSplitLayoutCalculator.resolveTab(preferred: .info, available: tabsWithoutInfo),
            .diff
        )

        // When Info tab is provided, .info is first and stays selected.
        let tabsWithInfo = WorkspaceSplitLayoutCalculator.availableTabs(
            hasGitDiff: true,
            hasWorkspaceFiles: true,
            hasPairedTerminalCwd: true,
            hasArtifacts: true,
            hasInfo: true
        )
        XCTAssertEqual(tabsWithInfo.first, .info)
        XCTAssertEqual(
            WorkspaceSplitLayoutCalculator.resolveTab(preferred: .info, available: tabsWithInfo),
            .info
        )
    }

    // MARK: - Single-Store In-Place Resume & Scoped Staged Attachments

    private final class SingleStoreResumeMockSocket: NativeStructuredSessionSocket, @unchecked Sendable {
        private let lock = NSLock()
        private var _sentPrompts: [(text: String, attachmentIDs: [String])] = []
        private var _isClosed = false
        private var _onFrame: (@Sendable (NativeStructuredWSFrame) -> Void)?

        var onFrame: (@Sendable (NativeStructuredWSFrame) -> Void)? {
            get { lock.withLock { _onFrame } }
            set { lock.withLock { _onFrame = newValue } }
        }

        var sentPrompts: [(text: String, attachmentIDs: [String])] {
            lock.withLock { _sentPrompts }
        }
        var isClosed: Bool {
            lock.withLock { _isClosed }
        }

        func sendPrompt(text: String, attachmentIDs: [String]) async throws {
            lock.withLock { _sentPrompts.append((text, attachmentIDs)) }
        }

        func sendInterrupt() async throws {}
        func close() { lock.withLock { _isClosed = true } }
    }

    private final class SingleStoreResumeMockService: NativeChatService, @unchecked Sendable {
        private let lock = NSLock()
        private var _histories: [String: [NativeChatEvent]] = [:]
        private var _sessionDetails: [String: NativeChatSessionMetadata] = [:]
        private var _conversationMeta: [String: NativeChatConversationMetadata] = [:]
        private var _uploadedFilenames: [String] = []
        private var _resumePayloads: [NativeResumeSessionRequestPayload] = []
        private var _nextResumedSessionID = "s-resumed-1"
        private var _socketsBySessionID: [String: SingleStoreResumeMockSocket] = [:]

        func setHistory(_ events: [NativeChatEvent], forTargetID id: String) {
            lock.withLock { _histories[id] = events }
        }

        func setSessionDetail(_ detail: NativeChatSessionMetadata, forSessionID id: String) {
            lock.withLock { _sessionDetails[id] = detail }
        }

        func setConversationMeta(_ meta: NativeChatConversationMetadata, forConversationID id: String) {
            lock.withLock { _conversationMeta[id] = meta }
        }

        func setNextResumedSessionID(_ id: String) {
            lock.withLock { _nextResumedSessionID = id }
        }

        var resumePayloads: [NativeResumeSessionRequestPayload] {
            lock.withLock { _resumePayloads }
        }

        func socket(forSessionID id: String) -> SingleStoreResumeMockSocket? {
            lock.withLock { _socketsBySessionID[id] }
        }

        func fetchHistory(profile: ServerProfile, target: FastPathTargetSelection) async throws -> [NativeChatEvent] {
            lock.withLock { _histories[target.id] ?? [] }
        }

        func fetchSessionDetail(
            profile: ServerProfile,
            sessionID: String,
            hostID: String?
        ) async throws -> NativeChatSessionMetadata? {
            lock.withLock { _sessionDetails[sessionID] }
        }

        func fetchConversationHistoryWithMetadata(
            profile: ServerProfile,
            conversationID: String,
            hostID: String?
        ) async throws -> (conversation: NativeChatConversationMetadata?, events: [NativeChatEvent]) {
            lock.withLock {
                let meta = _conversationMeta[conversationID]
                let events = _histories["conversation:\(hostID ?? "local"):\(conversationID)"] ?? []
                return (meta, events)
            }
        }

        func resumeSession(
            profile: ServerProfile,
            hostID: String?,
            payload: NativeResumeSessionRequestPayload
        ) async throws -> NativeChatSessionMetadata {
            let newID: String = lock.withLock {
                _resumePayloads.append(payload)
                return _nextResumedSessionID
            }
            return NativeChatSessionMetadata(
                id: newID,
                title: payload.title ?? "Resumed Session",
                agent: payload.agent,
                agentDisplayName: "Claude Code",
                cwd: payload.cwd,
                status: "running",
                transport: "structured",
                agentSessionId: payload.resumeAgentSessionId,
                skipPermissionsEnabled: payload.skipPermissions
            )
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

        func interruptPlannerChat(profile: ServerProfile, chatID: String, hostID: String?) async throws {}

        func resolvePlannerApproval(
            profile: ServerProfile,
            chatID: String,
            hostID: String?,
            approvalID: String,
            choice: NativeChatApprovalChoice,
            onEvent: @escaping @Sendable (NativeChatEvent) -> Void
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
            let sock = SingleStoreResumeMockSocket()
            sock.onFrame = onFrame
            lock.withLock { _socketsBySessionID[sessionID] = sock }
            onFrame(.attached(status: "running", busy: false, epoch: "e1", replayEvents: [], pendingPermissions: []))
            return sock
        }

        func resolveSessionPermission(
            profile: ServerProfile,
            sessionID: String,
            hostID: String?,
            requestID: String,
            choice: NativeChatApprovalChoice
        ) async throws {}

        func uploadAttachment(
            profile: ServerProfile,
            hostID: String?,
            fileName: String,
            mimeType: String,
            data: Data
        ) async throws -> String {
            lock.withLock {
                _uploadedFilenames.append(fileName)
                return "att-\(_uploadedFilenames.count)"
            }
        }

        func markRead(profile: ServerProfile, target: FastPathTargetSelection) async {}
    }

    private func waitUntil(
        timeout: TimeInterval = 5.0,
        _ condition: @escaping @MainActor () -> Bool
    ) async {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            if condition() { return }
            try? await Task.sleep(nanoseconds: 10_000_000)
        }
    }

    func testIPhoneSingleStoreInPlaceResumeForEndedSessionAndConversationWithoutDuplicateOrAttachmentLeak() async throws {
        let profile = try ServerProfile(
            id: UUID(),
            name: "Local",
            urlString: "https://server.example.com",
            kind: .standalone
        )
        let service = SingleStoreResumeMockService()
        let queueStore = NativePromptQueueStore()
        let store = NativeChatStore(service: service, promptQueueStore: queueStore)
        store.setLocked(false)
        // iPhone single-store opt-in configuration (`isManagedByTabPool == false`).
        store.setMacNativeChatOptIns(true, preservesStagedAttachmentsInMemory: false)

        XCTAssertTrue(store.supportsInPlaceResume)
        XCTAssertFalse(store.preservesStagedAttachmentsInMemory)
        XCTAssertTrue(store.validatesSlashCommandsOnQueuedEdit)
        XCTAssertTrue(store.tracksTurnChangedFiles)
        XCTAssertTrue(store.supportsFileMentions)
        XCTAssertTrue(store.capturesPageDeltaEvents)

        // 1. Normal chat switching on iPhone must NOT leak or resurrect staged attachments.
        let chatA = FastPathTargetSelection.codingSession(
            sessionID: "live-a",
            hostID: nil,
            title: "Chat A",
            agentDisplayName: "Claude",
            cwd: "/workspace/a",
            isLive: true,
            skipPermissionsEnabled: false
        )
        let chatB = FastPathTargetSelection.codingSession(
            sessionID: "live-b",
            hostID: nil,
            title: "Chat B",
            agentDisplayName: "Claude",
            cwd: "/workspace/b",
            isLive: true,
            skipPermissionsEnabled: false
        )
        await store.open(target: chatA, profile: profile)
        store.addAttachment(NativeChatComposerAttachment(
            fileName: "secret.txt",
            mimeType: "text/plain",
            data: Data("private".utf8),
            systemImage: "doc"
        ))
        XCTAssertEqual(store.stagedAttachments.count, 1)

        await store.open(target: chatB, profile: profile)
        XCTAssertTrue(store.stagedAttachments.isEmpty, "Switching chats on iPhone must clear staged attachments")
        await store.open(target: chatA, profile: profile)
        XCTAssertTrue(store.stagedAttachments.isEmpty, "Returning to Chat A on single-store iPhone must not resurrect staged attachments")

        // 2. Ended coding session resumes in-place, uploads attachments, hands off prompt + IDs once.
        let ended = FastPathTargetSelection.codingSession(
            sessionID: "ended-1",
            hostID: nil,
            title: "Ended Work",
            agentDisplayName: "Claude",
            cwd: "/workspace/app",
            isLive: false,
            skipPermissionsEnabled: false
        )
        service.setSessionDetail(
            NativeChatSessionMetadata(
                id: "ended-1",
                title: "Ended Work",
                agent: "claude",
                agentDisplayName: "Claude",
                cwd: "/workspace/app",
                status: "exited",
                transport: "structured",
                agentSessionId: "ag-ended-1",
                skipPermissionsEnabled: false
            ),
            forSessionID: "ended-1"
        )
        service.setNextResumedSessionID("resumed-live-1")

        var resumedTarget: FastPathTargetSelection?
        var resumedPrompt: String?
        var resumedAttachmentIDs: [String] = []
        store.onSessionResumed = { _, newTarget, prompt, attachmentIDs in
            resumedTarget = newTarget
            resumedPrompt = prompt
            resumedAttachmentIDs = attachmentIDs
            store.queueInitialPromptForLaunch(
                prompt,
                profileID: profile.id,
                targetID: newTarget.id,
                attachmentIDs: attachmentIDs
            )
        }

        await store.open(target: ended, profile: profile)
        await waitUntil { store.sessionMetadata?.id == "ended-1" }
        store.draftText = "Continue fixing tests"
        store.addAttachment(NativeChatComposerAttachment(
            fileName: "trace.log",
            mimeType: "text/plain",
            data: Data("stack trace".utf8),
            systemImage: "doc"
        ))
        XCTAssertTrue(store.canResumeInComposer)
        XCTAssertTrue(store.canSendCurrentDraft)

        await store.sendDraft(profile: profile)
        XCTAssertEqual(service.resumePayloads.count, 1, "Must create exactly one resumed session")
        XCTAssertEqual(service.resumePayloads.first?.resumeAgentSessionId, "ag-ended-1")
        XCTAssertEqual(service.resumePayloads.first?.skipPermissions, false)
        XCTAssertEqual(resumedPrompt, "Continue fixing tests")
        XCTAssertEqual(resumedAttachmentIDs, ["att-1"])
        let liveTarget = try XCTUnwrap(resumedTarget)

        // Opening the resumed live target delivers the queued prompt + uploaded attachment IDs once.
        await store.open(target: liveTarget, profile: profile)
        await waitUntil { service.socket(forSessionID: "resumed-live-1")?.sentPrompts.count == 1 }
        XCTAssertEqual(service.socket(forSessionID: "resumed-live-1")?.sentPrompts.count, 1)
        XCTAssertEqual(service.socket(forSessionID: "resumed-live-1")?.sentPrompts.first?.text, "Continue fixing tests")
        XCTAssertEqual(service.socket(forSessionID: "resumed-live-1")?.sentPrompts.first?.attachmentIDs, ["att-1"])
        XCTAssertEqual(service.resumePayloads.count, 1, "Must never create duplicate resumed sessions")

        // 3. Past `.conversation` also resumes in-place with skipPermissions strictly false.
        let conv = FastPathTargetSelection.conversation(
            conversationID: "conv-42",
            hostID: nil,
            title: "Past Chat",
            agentDisplayName: "Claude",
            cwd: "/workspace/app"
        )
        service.setConversationMeta(
            NativeChatConversationMetadata(
                id: "conv-42",
                title: "Past Chat",
                cwd: "/workspace/app"
            ),
            forConversationID: "conv-42"
        )
        service.setNextResumedSessionID("resumed-conv-42")
        resumedTarget = nil
        await store.open(target: conv, profile: profile)
        await waitUntil { store.conversationMetadata?.id == "conv-42" }
        store.draftText = "Pick up from yesterday"
        XCTAssertTrue(store.canResumeInComposer)
        await store.sendDraft(profile: profile)
        XCTAssertEqual(service.resumePayloads.count, 2)
        XCTAssertEqual(service.resumePayloads.last?.resumeAgentSessionId, "conv-42")
        XCTAssertEqual(service.resumePayloads.last?.skipPermissions, false)
        let resumedConvTarget = try XCTUnwrap(resumedTarget)
        await store.open(target: resumedConvTarget, profile: profile)
        await waitUntil { service.socket(forSessionID: "resumed-conv-42")?.sentPrompts.count == 1 }
        XCTAssertEqual(service.socket(forSessionID: "resumed-conv-42")?.sentPrompts.first?.text, "Pick up from yesterday")
    }

    // MARK: - Never Auto-Approve & Fail-Closed Approval Guard

    func testApprovalsStayFailClosedWhenInputTruncatedOrUnloaded() {
        let truncated = NativeChatApprovalRequest(
            id: "a1",
            toolName: "Bash",
            title: "Run command",
            inputSummary: "rm -rf ...",
            isInputTruncated: true,
            isInputLoaded: true
        )
        XCTAssertFalse(truncated.allowsInlineApproval)

        let unloaded = NativeChatApprovalRequest(
            id: "a2",
            toolName: "Bash",
            title: "Run command",
            inputSummary: nil,
            isInputTruncated: false,
            isInputLoaded: false
        )
        XCTAssertFalse(unloaded.allowsInlineApproval)

        let loadedComplete = NativeChatApprovalRequest(
            id: "a3",
            toolName: "Bash",
            title: "Run command",
            inputSummary: "git status",
            isInputTruncated: false,
            isInputLoaded: true
        )
        XCTAssertTrue(loadedComplete.allowsInlineApproval)
    }

    // MARK: - Rework (PA-449): Per-Tool On-Device Summary Policy & Approval Haptics

    func testPerToolOnDeviceSummaryEligibilityPolicy() {
        let shortError = "fatal: branch missing"
        let shortOk = String(repeating: "x", count: OnDeviceSummaryConfig.toolOutputSummaryMinChars - 1)
        let longOk = String(repeating: "x", count: OnDeviceSummaryConfig.toolOutputSummaryMinChars)

        // Error tool output is eligible even when shorter than 240 chars.
        XCTAssertTrue(OnDeviceSummaryPolicy.isToolOutputEligibleForSummary(
            status: .error,
            outputPreview: shortError
        ))
        XCTAssertTrue(OnDeviceSummaryPolicy.shouldShowToolOutputSummaryAction(
            status: .error,
            outputPreview: shortError,
            isEnabled: true,
            isLocked: false,
            availability: .available
        ))

        // Non-error output requires >= 240 chars.
        XCTAssertFalse(OnDeviceSummaryPolicy.isToolOutputEligibleForSummary(
            status: .ok,
            outputPreview: shortOk
        ))
        XCTAssertTrue(OnDeviceSummaryPolicy.isToolOutputEligibleForSummary(
            status: .ok,
            outputPreview: longOk
        ))
        XCTAssertTrue(OnDeviceSummaryPolicy.shouldShowToolOutputSummaryAction(
            status: .ok,
            outputPreview: longOk,
            isEnabled: true,
            isLocked: false,
            availability: .available
        ))

        // Empty or nil outputs never qualify, even on error.
        XCTAssertFalse(OnDeviceSummaryPolicy.isToolOutputEligibleForSummary(
            status: .error,
            outputPreview: nil
        ))
        XCTAssertFalse(OnDeviceSummaryPolicy.isToolOutputEligibleForSummary(
            status: .error,
            outputPreview: ""
        ))

        // Fail-closed under App Lock, toggle OFF, or unavailable model.
        XCTAssertFalse(OnDeviceSummaryPolicy.shouldShowToolOutputSummaryAction(
            status: .error,
            outputPreview: shortError,
            isEnabled: true,
            isLocked: true,
            availability: .available
        ))
        XCTAssertFalse(OnDeviceSummaryPolicy.shouldShowToolOutputSummaryAction(
            status: .error,
            outputPreview: shortError,
            isEnabled: false,
            isLocked: false,
            availability: .available
        ))
        XCTAssertFalse(OnDeviceSummaryPolicy.shouldShowToolOutputSummaryAction(
            status: .error,
            outputPreview: shortError,
            isEnabled: true,
            isLocked: false,
            availability: .modelUnavailable(reason: "simulator")
        ))
    }

    func testNativeChatStoreEmitsApprovalHapticsOnRequestAndResolution() async throws {
        let profile = try ServerProfile(
            id: UUID(),
            name: "Local",
            urlString: "https://server.example.com",
            kind: .standalone
        )
        let service = SingleStoreResumeMockService()
        let store = NativeChatStore(service: service)
        store.setLocked(false)

        final class HapticRecorder: @unchecked Sendable {
            private let lock = NSLock()
            private var _styles: [NativeHapticStyle] = []
            var styles: [NativeHapticStyle] { lock.withLock { _styles } }
            func append(_ style: NativeHapticStyle) { lock.withLock { _styles.append(style) } }
        }
        let recorder = HapticRecorder()
        store.onApprovalHaptic = { style in
            recorder.append(style)
        }

        let target = FastPathTargetSelection.codingSession(
            sessionID: "haptic-sess",
            hostID: nil,
            title: "Haptics Test",
            agentDisplayName: "Claude",
            cwd: "/workspace/app",
            isLive: true,
            skipPermissionsEnabled: false
        )
        await store.open(target: target, profile: profile)
        await waitUntil { store.isConnectedStream }

        let sock = try XCTUnwrap(service.socket(forSessionID: "haptic-sess"))
        let req = NativeChatApprovalRequest(
            id: "perm-1",
            toolName: "Bash",
            title: "Run tests",
            inputSummary: "swift test",
            isInputTruncated: false,
            isInputLoaded: true
        )
        sock.onFrame?(.agentEvent(seq: 1, event: .permissionRequest(req)))
        await waitUntil { recorder.styles.count == 1 }
        XCTAssertEqual(recorder.styles.last, .warning)

        _ = await store.resolveApproval(
            approvalID: req.id,
            choice: .allowOnce,
            explicitUserAction: true,
            profile: profile
        )
        XCTAssertEqual(recorder.styles.last, .success)

        let req2 = NativeChatApprovalRequest(
            id: "perm-2",
            toolName: "Bash",
            title: "Delete temp",
            inputSummary: "rm -rf /tmp/foo",
            isInputTruncated: false,
            isInputLoaded: true
        )
        sock.onFrame?(.agentEvent(seq: 2, event: .permissionRequest(req2)))
        await waitUntil { recorder.styles.count == 3 }
        _ = await store.resolveApproval(
            approvalID: req2.id,
            choice: .deny,
            explicitUserAction: true,
            profile: profile
        )
        XCTAssertEqual(Array(recorder.styles.suffix(2)), [.warning, .warning])
    }

    #if canImport(UIKit)
    private struct StubCookieProvider: SessionCookieProvider {
        func cookieHeader(for url: URL) async -> String? { nil }
    }

    func testIOSSharedChatHostViewRendersOn402PtIPhoneAndWipesOnAppLock() async throws {
        let profile = try ServerProfile(
            id: UUID(),
            name: "Local",
            urlString: "https://server.example.com",
            kind: .standalone
        )
        let service = SingleStoreResumeMockService()
        let target = FastPathTargetSelection.codingSession(
            sessionID: "iphone-ui-1",
            hostID: nil,
            title: "iPhone Parity Chat",
            agentDisplayName: "Claude",
            cwd: "/workspace/app",
            isLive: true,
            skipPermissionsEnabled: false
        )
        service.setHistory(
            [
                .userPrompt(id: "u1", text: "Hello from iPhone", attachmentNames: []),
                .text(id: "r1", text: "SharedChat rendering on 402 pt iPhone!", interim: false),
            ],
            forTargetID: target.id
        )

        let lockSuite = "PA449.UIHost.\(UUID().uuidString)"
        let lockDefaults = UserDefaults(suiteName: lockSuite)!
        defer { lockDefaults.removePersistentDomain(forName: lockSuite) }
        let appLock = AppLockManager(defaults: lockDefaults)
        defer { appLock._setLockedForTesting(false) }
        let chatStore = NativeChatStore(service: service)
        chatStore.setLocked(false)
        let usageStore = NativeUsageStore(service: NativeUsageClient(cookieProvider: StubCookieProvider()))
        let scrollMemory = NativeChatScrollMemory()

        let view = NavigationStack {
            IOSSharedChatHostView(
                chatStore: chatStore,
                usageStore: usageStore,
                appLock: appLock,
                scrollMemory: scrollMemory,
                profile: profile,
                target: target,
                isManagedByTabPool: false,
                showsCompactNavigationChrome: true,
                shouldKeepStreamOnDisappear: { false },
                onOpenFullWebView: { _ in },
                onOpenVoiceMode: {},
                onToast: { _ in }
            )
        }

        let host = UIHostingController(rootView: view)
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 402, height: 874))
        window.rootViewController = host
        window.makeKeyAndVisible()
        defer { window.isHidden = true; window.rootViewController = nil }

        await waitUntil {
            chatStore.timeline.contains { item in
                if case .message(_, .assistant, let text, _, _, _) = item {
                    return text.contains("SharedChat rendering on 402 pt iPhone!")
                }
                return false
            } && chatStore.isConnectedStream
        }

        XCTAssertTrue(chatStore.supportsInPlaceResume)
        XCTAssertFalse(
            chatStore.preservesStagedAttachmentsInMemory,
            "iPhone single-store host must keep preservesStagedAttachmentsInMemory false"
        )
        XCTAssertTrue(chatStore.isConnectedStream)

        // App Lock must wipe transcripts, drafts, and shared caches immediately.
        chatStore.draftText = "Sensitive unsent prompt"
        scrollMemory.save(tabScrollState: MacTabScrollState(scrollOffsetY: 120, isPinnedToBottom: false), for: target.id)
        chatStore.setLocked(true)
        scrollMemory.clearAll()
        MacChatImageCache.shared.wipeAll()
        MacSandboxedRichRenderer.shared.wipeAll()

        XCTAssertTrue(chatStore.timeline.isEmpty)
        XCTAssertTrue(chatStore.draftText.isEmpty)
        XCTAssertEqual(scrollMemory.count, 0)
    }

    func testDictationTranscriptClearedOnAppLockLogoutServerSwitchURLEditAndDisappear() async throws {
        // Confirm why stop() is insufficient while cancel()/handleAppLock() wipe state.
        let standalone = OnDeviceSpeechRecognizer()
        standalone._seedTransientStateForTesting(
            transcript: "private voice memo",
            errorMessage: "transient error",
            cloudDisclosureMessage: "cloud prompt"
        )
        standalone.stop()
        XCTAssertEqual(standalone.transcript, "private voice memo", "stop() preserves transcript by design")
        standalone.cancel()
        XCTAssertTrue(standalone.transcript.isEmpty)
        XCTAssertNil(standalone.errorMessage)
        XCTAssertNil(standalone.cloudDisclosureMessage)

        standalone._seedTransientStateForTesting(transcript: "locked voice memo")
        standalone.handleAppLock()
        XCTAssertTrue(standalone.transcript.isEmpty)

        // End-to-end verification inside IOSSharedChatHostView.
        let serverID = UUID()
        let profileA = try ServerProfile(
            id: serverID,
            name: "Server A",
            urlString: "https://server-a.example.com",
            kind: .standalone
        )
        let profileAEditedURL = try ServerProfile(
            id: serverID,
            name: "Server A",
            urlString: "https://server-a-edited.example.com",
            kind: .standalone
        )
        let profileB = try ServerProfile(
            id: UUID(),
            name: "Server B",
            urlString: "https://server-b.example.com",
            kind: .standalone
        )
        let service = SingleStoreResumeMockService()
        let target = FastPathTargetSelection.codingSession(
            sessionID: "dictation-wipe-1",
            hostID: nil,
            title: "Dictation Wipe Test",
            agentDisplayName: "Claude",
            cwd: "/workspace/app",
            isLive: true,
            skipPermissionsEnabled: false
        )

        let lockSuite = "PA449.DictationWipe.\(UUID().uuidString)"
        let lockDefaults = UserDefaults(suiteName: lockSuite)!
        defer { lockDefaults.removePersistentDomain(forName: lockSuite) }
        let appLock = AppLockManager(defaults: lockDefaults)
        defer { appLock._setLockedForTesting(false) }
        let chatStore = NativeChatStore(service: service)
        chatStore.setLocked(false)
        let usageStore = NativeUsageStore(service: NativeUsageClient(cookieProvider: StubCookieProvider()))
        let scrollMemory = NativeChatScrollMemory()
        let recognizer = OnDeviceSpeechRecognizer()

        func makeHostView(profile: ServerProfile) -> AnyView {
            AnyView(
                NavigationStack {
                    IOSSharedChatHostView(
                        chatStore: chatStore,
                        usageStore: usageStore,
                        appLock: appLock,
                        scrollMemory: scrollMemory,
                        speechRecognizer: recognizer,
                        profile: profile,
                        target: target,
                        isManagedByTabPool: false,
                        showsCompactNavigationChrome: true,
                        shouldKeepStreamOnDisappear: { false },
                        onOpenFullWebView: { _ in },
                        onOpenVoiceMode: {},
                        onToast: { _ in }
                    )
                }
            )
        }

        let host = UIHostingController(rootView: makeHostView(profile: profileA))
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 402, height: 874))
        window.rootViewController = host
        window.makeKeyAndVisible()
        defer { window.isHidden = true; window.rootViewController = nil }

        await waitUntil { chatStore.isConnectedStream }

        // 1. App Lock must call handleAppLock() and wipe transcript/error/disclosure.
        recognizer._seedTransientStateForTesting(
            transcript: "secret before lock",
            errorMessage: "mic error",
            cloudDisclosureMessage: "cloud disclosure"
        )
        appLock._setLockedForTesting(true)
        await waitUntil { recognizer.transcript.isEmpty }
        XCTAssertTrue(recognizer.transcript.isEmpty, "App Lock must wipe dictation transcript")
        XCTAssertNil(recognizer.errorMessage)
        XCTAssertNil(recognizer.cloudDisclosureMessage)

        appLock._setLockedForTesting(false)
        chatStore.setLocked(false)

        // 2. Logout (`setAuthenticated(false)` -> `requiresWebLogin == true`) must wipe transcript.
        recognizer._seedTransientStateForTesting(transcript: "secret before logout")
        chatStore.setAuthenticated(false)
        await waitUntil { recognizer.transcript.isEmpty }
        XCTAssertTrue(recognizer.transcript.isEmpty, "Logout must wipe dictation transcript")
        chatStore.setAuthenticated(true)

        // 3. URL edit (`profile.urlString` change with same `profile.id`) must wipe transcript.
        recognizer._seedTransientStateForTesting(transcript: "secret before url edit")
        host.rootView = makeHostView(profile: profileAEditedURL)
        await waitUntil { recognizer.transcript.isEmpty }
        XCTAssertTrue(recognizer.transcript.isEmpty, "URL edit must wipe dictation transcript")

        // 4. Server switch (`profile.id` change) must wipe transcript.
        recognizer._seedTransientStateForTesting(transcript: "secret before server switch")
        host.rootView = makeHostView(profile: profileB)
        await waitUntil { recognizer.transcript.isEmpty }
        XCTAssertTrue(recognizer.transcript.isEmpty, "Server switch must wipe dictation transcript")

        // 5. View disappear must call cancel() and wipe transcript.
        recognizer._seedTransientStateForTesting(transcript: "secret before disappear")
        window.rootViewController = nil
        await waitUntil { recognizer.transcript.isEmpty }
        XCTAssertTrue(recognizer.transcript.isEmpty, "Disappear must wipe dictation transcript")
    }

    func testIOSSharedChatHostViewWiresLockGatedApprovalHaptics() async throws {
        let profile = try ServerProfile(
            id: UUID(),
            name: "Local",
            urlString: "https://server.example.com",
            kind: .standalone
        )
        let service = SingleStoreResumeMockService()
        let target = FastPathTargetSelection.codingSession(
            sessionID: "haptic-host-1",
            hostID: nil,
            title: "Approval Haptics Host",
            agentDisplayName: "Claude",
            cwd: "/workspace/app",
            isLive: true,
            skipPermissionsEnabled: false
        )

        let lockSuite = "PA449.ApprovalHaptics.\(UUID().uuidString)"
        let lockDefaults = UserDefaults(suiteName: lockSuite)!
        defer { lockDefaults.removePersistentDomain(forName: lockSuite) }
        let appLock = AppLockManager(defaults: lockDefaults)
        defer { appLock._setLockedForTesting(false) }
        let chatStore = NativeChatStore(service: service)
        chatStore.setLocked(false)
        let usageStore = NativeUsageStore(service: NativeUsageClient(cookieProvider: StubCookieProvider()))
        let scrollMemory = NativeChatScrollMemory()
        let recognizer = OnDeviceSpeechRecognizer()

        @MainActor
        final class HostHapticRecorder {
            var entries: [(NativeHapticStyle, Bool)] = []
        }
        let triggered = HostHapticRecorder()
        let view = NavigationStack {
            IOSSharedChatHostView(
                chatStore: chatStore,
                usageStore: usageStore,
                appLock: appLock,
                scrollMemory: scrollMemory,
                speechRecognizer: recognizer,
                approvalHapticHandler: { style, locked in
                    triggered.entries.append((style, locked))
                },
                profile: profile,
                target: target,
                isManagedByTabPool: false,
                showsCompactNavigationChrome: true,
                shouldKeepStreamOnDisappear: { false },
                onOpenFullWebView: { _ in },
                onOpenVoiceMode: {},
                onToast: { _ in }
            )
        }

        let host = UIHostingController(rootView: view)
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 402, height: 874))
        window.rootViewController = host
        window.makeKeyAndVisible()
        defer { window.isHidden = true; window.rootViewController = nil }

        await waitUntil { chatStore.onApprovalHaptic != nil }
        XCTAssertNotNil(chatStore.onApprovalHaptic, "IOSSharedChatHostView must wire chatStore.onApprovalHaptic")

        // Unlocked: haptics fire.
        chatStore.onApprovalHaptic?(.warning)
        XCTAssertEqual(triggered.entries.count, 1)
        XCTAssertEqual(triggered.entries.first?.0, .warning)
        XCTAssertEqual(triggered.entries.first?.1, false)

        // Locked: haptics are strictly suppressed.
        appLock._setLockedForTesting(true)
        chatStore.onApprovalHaptic?(.warning)
        XCTAssertEqual(triggered.entries.count, 1, "Approval haptics must stay suppressed while App Lock is active")

        // Unlock again and confirm disappear does not clobber handler on a shared store.
        appLock._setLockedForTesting(false)
        window.rootViewController = nil
        try? await Task.sleep(nanoseconds: 50_000_000)
        XCTAssertNotNil(
            chatStore.onApprovalHaptic,
            "Disappear must not nil out chatStore.onApprovalHaptic on a shared store"
        )
        // Lock-gating still holds even after the host view disappears.
        appLock._setLockedForTesting(true)
        chatStore.onApprovalHaptic?(.warning)
        XCTAssertEqual(triggered.entries.count, 1)
    }

    private final class OverlappingHostLifecycleState: ObservableObject {
        @Published var showOldHost = true
        @Published var showNewHost = false
        var oldAppearCount = 0
        var oldDidDisappear = false
        var newDidAppear = false
    }

    private struct OverlappingApprovalHapticsHarnessView: View {
        @ObservedObject var state: OverlappingHostLifecycleState
        let chatStore: NativeChatStore
        let usageStore: NativeUsageStore
        let appLock: AppLockManager
        let scrollMemory: NativeChatScrollMemory
        let profile: ServerProfile
        let oldTarget: FastPathTargetSelection
        let newTarget: FastPathTargetSelection
        let oldHandler: @MainActor (NativeHapticStyle, Bool) -> Void
        let newHandler: @MainActor (NativeHapticStyle, Bool) -> Void

        var body: some View {
            ZStack {
                if state.showOldHost {
                    IOSSharedChatHostView(
                        chatStore: chatStore,
                        usageStore: usageStore,
                        appLock: appLock,
                        scrollMemory: scrollMemory,
                        speechRecognizer: OnDeviceSpeechRecognizer(),
                        approvalHapticHandler: oldHandler,
                        profile: profile,
                        target: oldTarget,
                        isManagedByTabPool: false,
                        showsCompactNavigationChrome: true,
                        shouldKeepStreamOnDisappear: { false },
                        onOpenFullWebView: { _ in },
                        onOpenVoiceMode: {},
                        onToast: { _ in }
                    )
                    .id(oldTarget.id)
                    .onAppear { state.oldAppearCount += 1 }
                    .onDisappear { state.oldDidDisappear = true }
                }

                if state.showNewHost {
                    IOSSharedChatHostView(
                        chatStore: chatStore,
                        usageStore: usageStore,
                        appLock: appLock,
                        scrollMemory: scrollMemory,
                        speechRecognizer: OnDeviceSpeechRecognizer(),
                        approvalHapticHandler: newHandler,
                        profile: profile,
                        target: newTarget,
                        isManagedByTabPool: false,
                        showsCompactNavigationChrome: true,
                        shouldKeepStreamOnDisappear: { false },
                        onOpenFullWebView: { _ in },
                        onOpenVoiceMode: {},
                        onToast: { _ in }
                    )
                    .id(newTarget.id)
                    .onAppear { state.newDidAppear = true }
                }
            }
        }
    }

    private final class SheetHostLifecycleState: ObservableObject {
        @Published var showingSearchSheet = false
        var underlyingAppearCount = 0
        var sheetDidAppear = false
        var sheetDidDisappear = false
    }

    private struct GlobalSearchSheetApprovalHapticsHarnessView: View {
        @ObservedObject var state: SheetHostLifecycleState
        let chatStore: NativeChatStore
        let usageStore: NativeUsageStore
        let appLock: AppLockManager
        let scrollMemory: NativeChatScrollMemory
        let profile: ServerProfile
        let underlyingTarget: FastPathTargetSelection
        let sheetTarget: FastPathTargetSelection
        let sharedHandler: @MainActor (NativeHapticStyle, Bool) -> Void

        var body: some View {
            ZStack {
                NavigationStack {
                    IOSSharedChatHostView(
                        chatStore: chatStore,
                        usageStore: usageStore,
                        appLock: appLock,
                        scrollMemory: scrollMemory,
                        speechRecognizer: OnDeviceSpeechRecognizer(),
                        approvalHapticHandler: sharedHandler,
                        profile: profile,
                        target: underlyingTarget,
                        isManagedByTabPool: false,
                        showsCompactNavigationChrome: true,
                        shouldKeepStreamOnDisappear: { false },
                        onOpenFullWebView: { _ in },
                        onOpenVoiceMode: {},
                        onToast: { _ in }
                    )
                    .onAppear { state.underlyingAppearCount += 1 }
                }

                if state.showingSearchSheet {
                    NavigationStack {
                        IOSSharedChatHostView(
                            chatStore: chatStore,
                            usageStore: usageStore,
                            appLock: appLock,
                            scrollMemory: scrollMemory,
                            speechRecognizer: OnDeviceSpeechRecognizer(),
                            approvalHapticHandler: sharedHandler,
                            profile: profile,
                            target: sheetTarget,
                            isManagedByTabPool: false,
                            showsCompactNavigationChrome: true,
                            shouldKeepStreamOnDisappear: { false },
                            onOpenFullWebView: { _ in },
                            onOpenVoiceMode: {},
                            onToast: { _ in }
                        )
                        .onAppear { state.sheetDidAppear = true }
                        .onDisappear { state.sheetDidDisappear = true }
                    }
                }
            }
        }
    }

    func testApprovalHapticsSurviveOverlappingAppearDisappearOnSharedStore() async throws {
        let profile = try ServerProfile(
            id: UUID(),
            name: "Local",
            urlString: "https://server.example.com",
            kind: .standalone
        )
        let service = SingleStoreResumeMockService()
        let oldTarget = FastPathTargetSelection.codingSession(
            sessionID: "overlap-old",
            hostID: nil,
            title: "Old Ended Session",
            agentDisplayName: "Claude",
            cwd: "/workspace/app",
            isLive: true,
            skipPermissionsEnabled: false
        )
        let newTarget = FastPathTargetSelection.codingSession(
            sessionID: "overlap-new",
            hostID: nil,
            title: "Resumed Session",
            agentDisplayName: "Claude",
            cwd: "/workspace/app",
            isLive: true,
            skipPermissionsEnabled: false
        )

        let lockSuite = "PA449.OverlapHaptics.\(UUID().uuidString)"
        let lockDefaults = UserDefaults(suiteName: lockSuite)!
        defer { lockDefaults.removePersistentDomain(forName: lockSuite) }
        let appLock = AppLockManager(defaults: lockDefaults)
        defer { appLock._setLockedForTesting(false) }

        let sharedStore = NativeChatStore(service: service)
        sharedStore.setLocked(false)
        let usageStore = NativeUsageStore(service: NativeUsageClient(cookieProvider: StubCookieProvider()))
        let scrollMemory = NativeChatScrollMemory()
        let lifecycle = OverlappingHostLifecycleState()

        @MainActor
        final class TaggedHapticRecorder {
            var events: [(String, NativeHapticStyle, Bool)] = []
        }
        let recorder = TaggedHapticRecorder()

        let harness = OverlappingApprovalHapticsHarnessView(
            state: lifecycle,
            chatStore: sharedStore,
            usageStore: usageStore,
            appLock: appLock,
            scrollMemory: scrollMemory,
            profile: profile,
            oldTarget: oldTarget,
            newTarget: newTarget,
            oldHandler: { style, locked in
                recorder.events.append(("old", style, locked))
            },
            newHandler: { style, locked in
                recorder.events.append(("new", style, locked))
            }
        )

        let host = UIHostingController(rootView: harness)
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 402, height: 874))
        window.rootViewController = host
        window.makeKeyAndVisible()
        defer { window.isHidden = true; window.rootViewController = nil }

        // 1. Old host mounts and binds its handler.
        await waitUntil { lifecycle.oldAppearCount == 1 && sharedStore.onApprovalHaptic != nil }
        sharedStore.onApprovalHaptic?(.warning)
        XCTAssertEqual(recorder.events.last?.0, "old")

        // 2. Incoming host appears BEFORE outgoing host disappears (common SwiftUI `.id(target.id)` ordering).
        lifecycle.showNewHost = true
        await waitUntil { lifecycle.newDidAppear }
        sharedStore.onApprovalHaptic?(.warning)
        XCTAssertEqual(recorder.events.last?.0, "new", "Incoming host must bind its handler on appear")

        // 3. Outgoing host now disappears — must NOT clear incoming host's binding.
        lifecycle.showOldHost = false
        await waitUntil { lifecycle.oldDidDisappear }
        XCTAssertTrue(lifecycle.oldDidDisappear)
        XCTAssertNotNil(
            sharedStore.onApprovalHaptic,
            "Outgoing host disappear must not clear incoming host's approval haptic handler"
        )

        let countBefore = recorder.events.count
        sharedStore.onApprovalHaptic?(.success)
        XCTAssertEqual(recorder.events.count, countBefore + 1)
        XCTAssertEqual(recorder.events.last?.0, "new")
        XCTAssertEqual(recorder.events.last?.1, .success)

        // 4. Lock gating remains enforced on the surviving handler.
        appLock._setLockedForTesting(true)
        sharedStore.onApprovalHaptic?(.warning)
        XCTAssertEqual(
            recorder.events.count,
            countBefore + 1,
            "Surviving approval haptic handler must remain lock-gated"
        )
    }

    func testApprovalHapticsSurviveGlobalSearchSheetDismissalOnSharedStore() async throws {
        let profile = try ServerProfile(
            id: UUID(),
            name: "Local",
            urlString: "https://server.example.com",
            kind: .standalone
        )
        let service = SingleStoreResumeMockService()
        let underlyingTarget = FastPathTargetSelection.codingSession(
            sessionID: "sheet-underlying",
            hostID: nil,
            title: "Underlying Chat",
            agentDisplayName: "Claude",
            cwd: "/workspace/app",
            isLive: true,
            skipPermissionsEnabled: false
        )
        let sheetTarget = FastPathTargetSelection.codingSession(
            sessionID: "sheet-search-result",
            hostID: nil,
            title: "Global Search Sheet Chat",
            agentDisplayName: "Claude",
            cwd: "/workspace/app",
            isLive: true,
            skipPermissionsEnabled: false
        )

        let lockSuite = "PA449.SheetHaptics.\(UUID().uuidString)"
        let lockDefaults = UserDefaults(suiteName: lockSuite)!
        defer { lockDefaults.removePersistentDomain(forName: lockSuite) }
        let appLock = AppLockManager(defaults: lockDefaults)
        defer { appLock._setLockedForTesting(false) }

        let sharedStore = NativeChatStore(service: service)
        sharedStore.setLocked(false)
        let usageStore = NativeUsageStore(service: NativeUsageClient(cookieProvider: StubCookieProvider()))
        let scrollMemory = NativeChatScrollMemory()
        let lifecycle = SheetHostLifecycleState()

        @MainActor
        final class SheetHapticRecorder {
            var events: [(NativeHapticStyle, Bool)] = []
        }
        let recorder = SheetHapticRecorder()

        let harness = GlobalSearchSheetApprovalHapticsHarnessView(
            state: lifecycle,
            chatStore: sharedStore,
            usageStore: usageStore,
            appLock: appLock,
            scrollMemory: scrollMemory,
            profile: profile,
            underlyingTarget: underlyingTarget,
            sheetTarget: sheetTarget,
            sharedHandler: { style, locked in
                recorder.events.append((style, locked))
            }
        )

        let host = UIHostingController(rootView: harness)
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 402, height: 874))
        window.rootViewController = host
        window.makeKeyAndVisible()
        defer { window.isHidden = true; window.rootViewController = nil }

        // 1. Underlying chat appears and binds handler on shared fallback store.
        await waitUntil { lifecycle.underlyingAppearCount == 1 && sharedStore.onApprovalHaptic != nil }
        sharedStore.onApprovalHaptic?(.warning)
        XCTAssertEqual(recorder.events.count, 1)

        // 2. Global Search sheet opens on the same shared fallback store.
        lifecycle.showingSearchSheet = true
        await waitUntil { lifecycle.sheetDidAppear }
        XCTAssertTrue(lifecycle.sheetDidAppear)

        // 3. Global Search sheet dismisses; underlying chat receives no second onAppear.
        lifecycle.showingSearchSheet = false
        await waitUntil { lifecycle.sheetDidDisappear }
        XCTAssertTrue(lifecycle.sheetDidDisappear)
        XCTAssertEqual(
            lifecycle.underlyingAppearCount,
            1,
            "Underlying chat should not require a second onAppear after modal sheet dismissal"
        )
        XCTAssertNotNil(
            sharedStore.onApprovalHaptic,
            "Dismissing Global Search sheet must leave underlying chat's approval haptic handler intact"
        )

        // 4. Underlying chat still triggers haptics when unlocked and stays suppressed when locked.
        sharedStore.onApprovalHaptic?(.warning)
        XCTAssertEqual(recorder.events.count, 2)
        XCTAssertEqual(recorder.events.last?.0, .warning)
        XCTAssertEqual(recorder.events.last?.1, false)

        appLock._setLockedForTesting(true)
        sharedStore.onApprovalHaptic?(.warning)
        XCTAssertEqual(recorder.events.count, 2, "Handler must stay lock-gated after sheet dismissal")
    }

    func testSharedChatPerToolSummarizeCallbackDefaultNilAndOptionalWiring() throws {
        let profile = try ServerProfile(
            id: UUID(),
            name: "Local",
            urlString: "https://server.example.com",
            kind: .standalone
        )
        let service = SingleStoreResumeMockService()
        let chatStore = NativeChatStore(service: service)
        let usageStore = NativeUsageStore(service: NativeUsageClient(cookieProvider: StubCookieProvider()))
        let dictation = ChatDictationBridge(isSupported: false)
        let target = FastPathTargetSelection.codingSession(
            sessionID: "tool-sum-1",
            hostID: nil,
            title: "Tool Summarize",
            agentDisplayName: "Claude",
            cwd: "/workspace/app",
            isLive: true,
            skipPermissionsEnabled: false
        )

        // Default init leaves `onSummarizeToolOutput` nil so macOS and wide iPad remain unaffected.
        let defaultView = MacNativeChatView(
            chatStore: chatStore,
            usageStore: usageStore,
            dictation: dictation,
            profile: profile,
            target: target,
            isLocked: false,
            cookieProvider: StubCookieProvider(),
            onOpenFullWebView: { _ in },
            onToast: { _ in }
        )
        XCTAssertNil(defaultView.onSummarizeToolOutput)

        // Explicit callback can be supplied from the iOS host and invoked cleanly.
        @MainActor
        final class SummaryCapture {
            var value: (String, String)?
        }
        let capture = SummaryCapture()
        let wiredView = MacNativeChatView(
            chatStore: chatStore,
            usageStore: usageStore,
            dictation: dictation,
            profile: profile,
            target: target,
            isLocked: false,
            cookieProvider: StubCookieProvider(),
            onOpenFullWebView: { _ in },
            onSummarizeToolOutput: { tool, output in
                capture.value = (tool.name, output)
            },
            onToast: { _ in }
        )
        let erroredTool = NativeChatToolCallItem(
            id: "t-err",
            name: "Bash",
            summary: "swift test",
            status: .error,
            outputPreview: "error: build failed in FooTests.swift:42"
        )
        wiredView.onSummarizeToolOutput?(erroredTool, erroredTool.outputPreview ?? "")
        XCTAssertEqual(capture.value?.0, "Bash")
        XCTAssertEqual(capture.value?.1, "error: build failed in FooTests.swift:42")
    }
    #endif
}
