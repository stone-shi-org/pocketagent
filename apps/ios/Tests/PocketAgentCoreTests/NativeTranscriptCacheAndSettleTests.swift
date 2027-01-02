import Foundation
import XCTest
@testable import PocketAgentCore

private final class DummyStructuredSocket: NativeStructuredSessionSocket, @unchecked Sendable {
    func sendPrompt(text: String, attachmentIDs: [String]) async throws {}
    func sendInterrupt() async throws {}
    func sendPermission(requestID: String, choice: NativeChatApprovalChoice, message: String?) async throws {}
    func close() {}
}

private final class CachingFakeChatService: NativeChatService, @unchecked Sendable {
    private let lock = NSLock()
    var historyCalls: [String] = []
    var historyToReturn: [NativeChatEvent] = []
    var historyError: Error?
    var historyGate: AsyncStream<Void>?
    var historyGateContinuation: AsyncStream<Void>.Continuation?
    var lastConnectAfterSeq: Int?
    var lastConnectEpoch: String?
    var connectCallCount = 0
    var capturedOnFrame: (@Sendable (NativeStructuredWSFrame) -> Void)?
    private var historyGateWaiter: CheckedContinuation<Void, Never>?

    func resetHistoryCalls() {
        lock.withLock { historyCalls.removeAll() }
    }

    func callCountForHistory() -> Int {
        lock.withLock { historyCalls.count }
    }

    func setHistoryError(_ error: Error?) {
        lock.withLock { historyError = error }
    }

    func setHistoryEvents(_ events: [NativeChatEvent]) {
        lock.withLock { historyToReturn = events }
    }

    func fetchHistory(profile: ServerProfile, target: FastPathTargetSelection) async throws -> [NativeChatEvent] {
        let errorToThrow: Error? = lock.withLock {
            historyCalls.append(target.id)
            return historyError
        }
        if let errorToThrow {
            throw errorToThrow
        }
        return lock.withLock { historyToReturn }
    }

    func subscribePlannerEvents(
        profile: ServerProfile,
        chatID: String,
        hostID: String?,
        onEvent: @escaping @Sendable (NativeChatEvent) -> Void
    ) async throws {
        try? await Task.sleep(nanoseconds: 500_000_000)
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
        lock.withLock {
            connectCallCount += 1
            lastConnectAfterSeq = afterSeq
            lastConnectEpoch = epoch
            capturedOnFrame = onFrame
        }
        return DummyStructuredSocket()
    }

    func uploadAttachment(
        profile: ServerProfile,
        hostID: String?,
        fileName: String,
        mimeType: String,
        data: Data
    ) async throws -> String { "att-1" }

    func markRead(profile: ServerProfile, target: FastPathTargetSelection) async {}
}

@MainActor
final class NativeTranscriptCacheAndSettleTests: XCTestCase {

    private func makeProfile(
        id: UUID = UUID(),
        urlString: String = "https://pa.example.com"
    ) throws -> ServerProfile {
        try ServerProfile(id: id, name: "Server", urlString: urlString, kind: .standalone)
    }

    private func makeSnapshot(
        profileID: UUID,
        targetID: String,
        originURLString: String = "https://pa.example.com",
        eventCount: Int = 2,
        textPadding: String = "hello"
    ) -> NativeTranscriptSnapshot {
        let items: [NativeChatTimelineItem] = (0..<eventCount).map { idx in
            .message(
                id: "\(targetID)-m\(idx)",
                role: idx % 2 == 0 ? .user : .assistant,
                text: "\(textPadding)-\(idx)",
                attachmentNames: [],
                isStreaming: idx == eventCount - 1,
                isInterim: false
            )
        }
        return NativeTranscriptSnapshot(
            key: NativeTranscriptCacheKey(profileID: profileID, targetID: targetID),
            originURLString: originURLString,
            timeline: items,
            seenEventKeys: Set(items.map(\.id)),
            lastStructuredSeq: 10,
            lastStructuredEpoch: "epoch-1",
            hasAttachedStructuredOnce: true,
            sessionIsLive: true
        )
    }

    // MARK: - Part 1: Bounded Settle-to-Bottom State Machine

    func testBottomSettleReappliesOnContentGrowthConvergesAndExpires() {
        var state = NativeChatBottomSettleState(
            windowSeconds: 0.75,
            initialAnimationGuardSeconds: 0.35,
            maxReapplyCount: 10
        )
        state.begin(now: 10.0, contentHeight: 2000, reason: .userJumpToBottom, animateInitialJump: true)
        XCTAssertTrue(state.isActive(at: 10.1))
        XCTAssertTrue(state.shouldSuppressUnpin(at: 10.1, isUserInteracting: false))

        // Inside animation guard without content growth: wait instead of snapping early.
        let guardDecision = state.evaluateTimerCheck(
            now: 10.1,
            contentHeight: 2000,
            distanceFromBottom: 150,
            isUserInteracting: false
        )
        guard case .wait = guardDecision else {
            return XCTFail("Expected .wait inside initial animation guard, got \(guardDecision)")
        }

        // Content expands due to lazy row / Mermaid / image load -> immediate reapply.
        XCTAssertTrue(state.shouldReapplyOnContentResize(
            now: 10.2,
            newContentHeight: 2450,
            distanceFromBottom: 450,
            isUserInteracting: false
        ))
        XCTAssertEqual(state.reapplyCount, 1)

        // Sub-pixel noise or already converged (<= 2 pt) does not reapply.
        XCTAssertFalse(state.shouldReapplyOnContentResize(
            now: 10.22,
            newContentHeight: 2450.3,
            distanceFromBottom: 40,
            isUserInteracting: false
        ))
        XCTAssertFalse(state.shouldReapplyOnContentResize(
            now: 10.25,
            newContentHeight: 2600,
            distanceFromBottom: 2.0,
            isUserInteracting: false
        ))

        // After initial animation guard, remaining distance > 2 pt triggers reapply.
        let afterGuard = state.evaluateTimerCheck(
            now: 10.4,
            contentHeight: 2600,
            distanceFromBottom: 18,
            isUserInteracting: false
        )
        guard case .reapply = afterGuard else {
            return XCTFail("Expected .reapply after guard when distance > 2 pt, got \(afterGuard)")
        }

        // At/after deadline: expires cleanly and stops suppressing unpin.
        let expired = state.evaluateTimerCheck(
            now: 10.75,
            contentHeight: 2600,
            distanceFromBottom: 50,
            isUserInteracting: false
        )
        XCTAssertEqual(expired, .expired)
        XCTAssertFalse(state.isActive(at: 10.76))
        XCTAssertFalse(state.shouldSuppressUnpin(at: 10.76, isUserInteracting: false))
    }

    func testBottomSettleCancelsImmediatelyOnUserInteraction() {
        var state = NativeChatBottomSettleState()
        state.begin(now: 5.0, contentHeight: 3000, reason: .initialOpen, animateInitialJump: false)

        // User touch/drag immediately cancels settle via unpin check.
        XCTAssertFalse(state.shouldSuppressUnpin(at: 5.05, isUserInteracting: true))
        XCTAssertTrue(state.wasCancelledByUser)
        XCTAssertFalse(state.isActive(at: 5.06))

        // Re-begin and verify resize check also cancels immediately on user drag.
        state.begin(now: 6.0, contentHeight: 3000, reason: .userJumpToBottom, animateInitialJump: true)
        XCTAssertFalse(state.shouldReapplyOnContentResize(
            now: 6.05,
            newContentHeight: 3400,
            distanceFromBottom: 400,
            isUserInteracting: true
        ))
        XCTAssertTrue(state.wasCancelledByUser)
        XCTAssertFalse(state.isActive(at: 6.06))

        // Re-begin and verify timer check also cancels immediately on user drag.
        state.begin(now: 7.0, contentHeight: 3000, reason: .userJumpToBottom, animateInitialJump: false)
        XCTAssertEqual(
            state.evaluateTimerCheck(
                now: 7.05,
                contentHeight: 3200,
                distanceFromBottom: 200,
                isUserInteracting: true
            ),
            .inactive
        )
        XCTAssertTrue(state.wasCancelledByUser)
        XCTAssertFalse(state.isActive(at: 7.06))
    }

    // MARK: - Part 2: RAM-Only LRU Transcript Cache

    func testLRUCacheEvictionStreamingSanitizationAndOriginCheck() {
        let cache = NativeTranscriptMemoryCache(
            maxEntries: 8,
            maxTotalEvents: 4_000,
            maxTotalEstimatedBytes: 16 * 1024 * 1024
        )
        let profileID = UUID()

        for i in 0..<8 {
            cache.store(makeSnapshot(profileID: profileID, targetID: "chat-\(i)"))
        }
        XCTAssertEqual(cache.count, 8)

        // Reading chat-0 promotes it to MRU so chat-1 becomes LRU and gets evicted next.
        let hit0 = cache.snapshot(
            for: NativeTranscriptCacheKey(profileID: profileID, targetID: "chat-0"),
            originURLString: "https://pa.example.com"
        )
        XCTAssertNotNil(hit0)
        // Stored snapshots always normalize `isStreaming = false`.
        if case .message(_, _, _, _, let isStreaming, _) = hit0?.timeline.last {
            XCTAssertFalse(isStreaming)
        } else {
            XCTFail("Expected trailing message item")
        }

        cache.store(makeSnapshot(profileID: profileID, targetID: "chat-8"))
        XCTAssertEqual(cache.count, 8)
        XCTAssertNotNil(cache.snapshot(
            for: NativeTranscriptCacheKey(profileID: profileID, targetID: "chat-0"),
            originURLString: "https://pa.example.com"
        ))
        XCTAssertNil(cache.snapshot(
            for: NativeTranscriptCacheKey(profileID: profileID, targetID: "chat-1"),
            originURLString: "https://pa.example.com"
        ))

        // Origin mismatch purges the stale entry and returns nil.
        XCTAssertNil(cache.snapshot(
            for: NativeTranscriptCacheKey(profileID: profileID, targetID: "chat-0"),
            originURLString: "https://other.example.com"
        ))
        XCTAssertEqual(cache.count, 7)

        // Full purge clears entries and counters completely.
        cache.removeAll()
        XCTAssertEqual(cache.count, 0)
        XCTAssertEqual(cache.totalEventCount, 0)
        XCTAssertEqual(cache.totalEstimatedBytes, 0)
    }

    func testLRUCacheEventAndByteBudgetsAndOversizedSkip() {
        let eventBounded = NativeTranscriptMemoryCache(
            maxEntries: 8,
            maxTotalEvents: 5,
            maxTotalEstimatedBytes: 1024 * 1024
        )
        let profileID = UUID()
        eventBounded.store(makeSnapshot(profileID: profileID, targetID: "a", eventCount: 3))
        eventBounded.store(makeSnapshot(profileID: profileID, targetID: "b", eventCount: 3))
        XCTAssertEqual(eventBounded.count, 1)
        XCTAssertEqual(eventBounded.totalEventCount, 3)
        XCTAssertNil(eventBounded.snapshot(
            for: NativeTranscriptCacheKey(profileID: profileID, targetID: "a"),
            originURLString: "https://pa.example.com"
        ))
        XCTAssertNotNil(eventBounded.snapshot(
            for: NativeTranscriptCacheKey(profileID: profileID, targetID: "b"),
            originURLString: "https://pa.example.com"
        ))

        // Single oversized entry (> total budget) is skipped without evicting healthy siblings.
        eventBounded.store(makeSnapshot(profileID: profileID, targetID: "huge", eventCount: 6))
        XCTAssertEqual(eventBounded.count, 1)
        XCTAssertNotNil(eventBounded.snapshot(
            for: NativeTranscriptCacheKey(profileID: profileID, targetID: "b"),
            originURLString: "https://pa.example.com"
        ))

        let smallSnap = makeSnapshot(profileID: profileID, targetID: "s1", eventCount: 1, textPadding: String(repeating: "x", count: 400))
        let oneBudget = smallSnap.estimatedBytes()
        let byteBounded = NativeTranscriptMemoryCache(
            maxEntries: 8,
            maxTotalEvents: 100,
            maxTotalEstimatedBytes: oneBudget + 100
        )
        byteBounded.store(smallSnap)
        byteBounded.store(makeSnapshot(profileID: profileID, targetID: "s2", eventCount: 1, textPadding: String(repeating: "y", count: 400)))
        XCTAssertEqual(byteBounded.count, 1)
        XCTAssertNil(byteBounded.snapshot(
            for: NativeTranscriptCacheKey(profileID: profileID, targetID: "s1"),
            originURLString: "https://pa.example.com"
        ))
        XCTAssertNotNil(byteBounded.snapshot(
            for: NativeTranscriptCacheKey(profileID: profileID, targetID: "s2"),
            originURLString: "https://pa.example.com"
        ))
    }

    // MARK: - Part 2: NativeChatStore Instant Reopen, Delta Reconciliation & Wipes

    func testCodingSessionReopenUsesCacheSkipsHistoryFetchAndMergesDelta() async throws {
        let profile = try makeProfile()
        let service = CachingFakeChatService()
        service.setHistoryEvents([
            .userPrompt(id: "u1", text: "First prompt", attachmentNames: []),
            .text(id: "a1", text: "First reply", interim: false),
        ])
        let cache = NativeTranscriptMemoryCache()
        let store = NativeChatStore(service: service, transcriptCache: cache)
        let sessionTarget = FastPathTargetSelection.codingSession(
            sessionID: "sess-1",
            hostID: nil,
            title: "Session 1",
            agentDisplayName: "Claude",
            cwd: "/repo",
            isLive: true
        )

        await store.open(target: sessionTarget, profile: profile)
        XCTAssertEqual(service.callCountForHistory(), 1)
        XCTAssertEqual(store.timeline.count, 2)

        // Simulate WS attach with seq=5, epoch="ep-1".
        service.capturedOnFrame?(.attached(
            status: "running",
            busy: false,
            epoch: "ep-1",
            replayEvents: [
                SequencedNativeChatEvent(seq: 5, event: .text(id: "a2", text: "Seq 5 reply", interim: false))
            ],
            pendingPermissions: [],
            replayTruncated: false
        ))
        try? await Task.sleep(nanoseconds: 30_000_000)
        XCTAssertEqual(store.timeline.count, 3)

        // Navigate back (disconnects stream & saves snapshot into RAM LRU cache).
        store.disconnectStreamsForDisappear(targetID: sessionTarget.id)
        XCTAssertEqual(cache.count, 1)
        service.resetHistoryCalls()

        // Reopen: renders immediately from RAM without full HTTP history reload and resumes at afterSeq=5.
        await store.open(target: sessionTarget, profile: profile)
        XCTAssertFalse(store.isLoadingHistory)
        XCTAssertEqual(service.callCountForHistory(), 0)
        XCTAssertEqual(service.lastConnectAfterSeq, 5)
        XCTAssertEqual(service.lastConnectEpoch, "ep-1")
        XCTAssertEqual(store.timeline.count, 3)

        // Replay includes old seq=5 (skipped) and new seq=6 (appended cleanly).
        service.capturedOnFrame?(.attached(
            status: "running",
            busy: false,
            epoch: "ep-1",
            replayEvents: [
                SequencedNativeChatEvent(seq: 5, event: .text(id: "a2", text: "Seq 5 reply", interim: false)),
                SequencedNativeChatEvent(seq: 6, event: .text(id: "a3", text: "Seq 6 delta", interim: false)),
            ],
            pendingPermissions: [],
            replayTruncated: false
        ))
        try? await Task.sleep(nanoseconds: 30_000_000)
        XCTAssertEqual(store.timeline.count, 4)
        if case .message(let id, _, let text, _, _, _) = store.timeline.last {
            XCTAssertEqual(id, "a3")
            XCTAssertEqual(text, "Seq 6 delta")
        } else {
            XCTFail("Expected delta message a3 at tail")
        }
    }

    func testPlannerChatReopenRendersCacheImmediatelyAndReconcilesSilently() async throws {
        let profile = try makeProfile()
        let service = CachingFakeChatService()
        service.setHistoryEvents([
            .userPrompt(id: "u1", text: "Hi", attachmentNames: []),
            .text(id: "a1", text: "Hello", interim: false),
        ])
        let cache = NativeTranscriptMemoryCache()
        let store = NativeChatStore(service: service, transcriptCache: cache)
        let chatTarget = FastPathTargetSelection.plannerChat(
            chatID: "chat-1",
            hostID: nil,
            title: "Planner",
            workspaceName: "Docs"
        )

        await store.open(target: chatTarget, profile: profile)
        XCTAssertEqual(store.timeline.count, 2)
        store.disconnectStreamsForDisappear(targetID: chatTarget.id)
        XCTAssertEqual(cache.count, 1)

        // New event arrived while away; reopening reconciles silently without losing old messages on transient error.
        service.setHistoryError(NativeChatError.networkError("offline"))
        await store.open(target: chatTarget, profile: profile)
        XCTAssertFalse(store.isLoadingHistory)
        XCTAssertEqual(store.timeline.count, 2)
        XCTAssertNotNil(store.errorMessage)

        service.setHistoryError(nil)
        service.setHistoryEvents([
            .userPrompt(id: "u1", text: "Hi", attachmentNames: []),
            .text(id: "a1", text: "Hello", interim: false),
            .text(id: "a2", text: "New reply", interim: false),
        ])
        await store.open(target: chatTarget, profile: profile)
        XCTAssertFalse(store.isLoadingHistory)
        XCTAssertEqual(store.timeline.count, 3)
    }

    func testSecurityAndMemoryWipesPurgeTranscriptCacheImmediately() async throws {
        let profile = try makeProfile()
        let service = CachingFakeChatService()
        service.setHistoryEvents([
            .userPrompt(id: "u1", text: "Secret prompt", attachmentNames: []),
        ])
        let cache = NativeTranscriptMemoryCache()
        let store = NativeChatStore(service: service, transcriptCache: cache)
        let chatTarget = FastPathTargetSelection.plannerChat(
            chatID: "chat-secret",
            hostID: nil,
            title: "Secret",
            workspaceName: "Docs"
        )

        func seedCache() async {
            await store.open(target: chatTarget, profile: profile)
            store.disconnectStreamsForDisappear(targetID: chatTarget.id)
            XCTAssertEqual(cache.count, 1)
        }

        // 1. App Lock
        await seedCache()
        store.setLocked(true)
        XCTAssertEqual(cache.count, 0)
        store.setLocked(false)

        // 2. Logout
        await seedCache()
        store.setAuthenticated(false)
        XCTAssertEqual(cache.count, 0)
        store.setAuthenticated(true)

        // 3. Server switch
        await seedCache()
        store.handleServerSwitched()
        XCTAssertEqual(cache.count, 0)

        // 4. Server delete
        await seedCache()
        store.handleServerDeleted()
        XCTAssertEqual(cache.count, 0)

        // 5. OS memory warning
        await seedCache()
        store.handleMemoryWarning()
        XCTAssertEqual(cache.count, 0)

        // 6. Server URL edit for same profile ID
        await store.open(target: chatTarget, profile: profile)
        let editedProfile = try ServerProfile(id: profile.id, name: "Server", urlString: "https://edited.example.com", kind: .standalone)
        await store.open(target: chatTarget, profile: editedProfile)
        // Old origin entry was purged; only the newly opened origin (once saved) exists.
        XCTAssertNil(cache.snapshot(
            for: NativeTranscriptCacheKey(profileID: profile.id, targetID: chatTarget.id),
            originURLString: profile.urlString
        ))
    }
}
