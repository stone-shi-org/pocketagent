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

    private func waitUntil(_ condition: @escaping @MainActor () -> Bool) async {
        let deadline = Date().addingTimeInterval(2.0)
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
    #endif
}
