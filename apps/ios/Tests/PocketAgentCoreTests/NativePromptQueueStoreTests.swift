import Foundation
import Testing
@testable import PocketAgentCore

private enum SimulatedQueueError: Error, Equatable, Sendable {
    case cancelFailed
    case enqueueFailed
    case offline
}

private final class StubStructuredSocket: NativeStructuredSessionSocket, @unchecked Sendable {
    private let lock = NSLock()
    var sentPrompts: [String] = []
    var cancelledPromptIDs: [String] = []
    var closed = false
    var failNextSendError: Error?
    var onSendAttempt: (@MainActor @Sendable () -> Void)?
    var onCancelAttempt: (@MainActor @Sendable (String) -> Void)?

    func sendPrompt(text: String, attachmentIDs: [String]) async throws {
        let hook = lock.withLock { onSendAttempt }
        if let hook {
            await hook()
        }
        let err: Error? = lock.withLock {
            if let e = failNextSendError {
                failNextSendError = nil
                return e
            }
            if closed {
                return NativeChatError.networkError("Socket already closed")
            }
            sentPrompts.append(text)
            return nil
        }
        if let err { throw err }
    }

    func sendQueuedPromptAction(promptID: String, action: String) async throws {
        if action == "cancel" {
            lock.withLock {
                cancelledPromptIDs.append(promptID)
            }
            let hook = lock.withLock { onCancelAttempt }
            if let hook {
                await hook(promptID)
            }
        }
    }

    func sendInterrupt() async throws {}

    func close() {
        lock.withLock {
            closed = true
        }
    }

    func reopen() {
        lock.withLock {
            closed = false
        }
    }
}

private final class StubChatService: NativeChatService, @unchecked Sendable {
    private let lock = NSLock()
    var socket = StubStructuredSocket()
    var createFreshSocketPerConnect = false
    var connectedSockets: [StubStructuredSocket] = []
    var frameCallbacks: [@Sendable (NativeStructuredWSFrame) -> Void] = []
    var closedCallbacks: [@Sendable (NativeChatError?) -> Void] = []
    var attachedFrameOnConnect: NativeStructuredWSFrame?
    var plannerCancelHandler: (@MainActor @Sendable (String) async throws -> Void)?
    var plannerEnqueueHandler: (@MainActor @Sendable (String) async throws -> [NativeQueuedPromptSummary])?
    var initialPlannerQueue: [NativeQueuedPromptSummary] = []

    func fetchHistory(profile: ServerProfile, target: FastPathTargetSelection) async throws -> [NativeChatEvent] {
        []
    }

    func fetchPlannerQueuedPrompts(
        profile: ServerProfile,
        chatID: String,
        hostID: String?
    ) async throws -> [NativeQueuedPromptSummary] {
        initialPlannerQueue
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

    func queuePlannerMessageWithSnapshot(
        profile: ServerProfile,
        chatID: String,
        hostID: String?,
        content: String,
        attachmentIDs: [String]
    ) async throws -> [NativeQueuedPromptSummary] {
        if let plannerEnqueueHandler {
            return try await plannerEnqueueHandler(content)
        }
        return []
    }

    func cancelPlannerQueuedPrompt(
        profile: ServerProfile,
        chatID: String,
        hostID: String?,
        promptID: String
    ) async throws {
        if let plannerCancelHandler {
            try await plannerCancelHandler(promptID)
        }
    }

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

    func connectStructuredSession(
        profile: ServerProfile,
        sessionID: String,
        hostID: String?,
        afterSeq: Int?,
        epoch: String?,
        onFrame: @escaping @Sendable (NativeStructuredWSFrame) -> Void,
        onClosed: @escaping @Sendable (NativeChatError?) -> Void
    ) async throws -> NativeStructuredSessionSocket {
        let nextSocket: StubStructuredSocket = lock.withLock {
            let s: StubStructuredSocket
            if createFreshSocketPerConnect {
                s = StubStructuredSocket()
            } else {
                socket.reopen()
                s = socket
            }
            socket = s
            connectedSockets.append(s)
            frameCallbacks.append(onFrame)
            closedCallbacks.append(onClosed)
            return s
        }
        if let frame = attachedFrameOnConnect {
            onFrame(frame)
        }
        return nextSocket
    }

    func connectionCount() -> Int {
        lock.withLock { connectedSockets.count }
    }

    func latestSocket() -> StubStructuredSocket {
        lock.withLock { socket }
    }

    func emitFrame(_ frame: NativeStructuredWSFrame, onConnectionIndex idx: Int) {
        let cb = lock.withLock { frameCallbacks[idx] }
        cb(frame)
    }

    func emitClosed(_ error: NativeChatError?, onConnectionIndex idx: Int) {
        let cb = lock.withLock { closedCallbacks[idx] }
        cb(error)
    }
}

@Suite("NativePromptQueueStore Draft Recovery & Queue Management (PA-397)")
@MainActor
struct NativePromptQueueStoreTests {
    @Test("Retains per-session unsent drafts strictly in memory while unlocked and recovers across navigation")
    func perSessionDraftRecovery() {
        let store = NativePromptQueueStore()
        let profileID = UUID()
        let sessionA = NativePromptSessionKey(profileID: profileID, targetID: "session:local:a")
        let sessionB = NativePromptSessionKey(profileID: profileID, targetID: "session:local:b")

        store.saveDraft("Check the failing migration in schema.sql", for: sessionA)
        store.saveDraft("Summarize PR comments", for: sessionB)

        #expect(store.draft(for: sessionA) == "Check the failing migration in schema.sql")
        #expect(store.draft(for: sessionB) == "Summarize PR comments")
        #expect(store.draftCount == 2)

        // Blank draft removes the saved entry cleanly.
        store.saveDraft("   \n ", for: sessionB)
        #expect(!store.hasDraft(for: sessionB))
        #expect(store.draft(for: sessionA) == "Check the failing migration in schema.sql")
        #expect(store.draftCount == 1)
    }

    @Test("Wipes all drafts and queued prompts immediately on App Lock, logout, and server switch")
    func immediateWipeOnAppLockLogoutAndServerSwitch() throws {
        let store = NativePromptQueueStore()
        let profileID = UUID()
        let key = NativePromptSessionKey(profileID: profileID, targetID: "planner:local:chat1")

        // 1. App Lock wipe + refusal while locked
        store.saveDraft("Unsent secret architecture note", for: key)
        store.applyPlannerQueueSnapshot(
            [NativeQueuedPromptSummary(id: "p1", text: "Follow-up 1")],
            for: key
        )
        #expect(store.draftCount == 1)
        #expect(store.queuedCount(for: key) == 1)

        let genBeforeLock = store.stateGeneration
        store.setLocked(true)
        #expect(store.stateGeneration != genBeforeLock)
        #expect(store.draftCount == 0)
        #expect(store.draft(for: key).isEmpty)
        #expect(store.queuedPrompts(for: key).isEmpty)

        // Mutations while locked are strictly ignored / rejected.
        store.saveDraft("Should never be stored while locked", for: key)
        #expect(store.draftCount == 0)
        #expect(throws: NativePromptQueueError.appLocked) {
            _ = try store.enqueueSessionLocalFollowUp("Blocked while locked", for: key)
        }

        // 2. Unlock, populate, then wipe on logout (`setAuthenticated(false)`)
        store.setLocked(false)
        store.saveDraft("Draft before logout", for: key)
        _ = try store.enqueueSessionLocalFollowUp("Queued before logout", for: key)
        #expect(store.draftCount == 1)
        #expect(store.queuedCount(for: key) == 1)

        store.setAuthenticated(false)
        #expect(store.draftCount == 0)
        #expect(store.queuedPrompts(for: key).isEmpty)

        // 3. Populate, then wipe on server switch
        store.saveDraft("Draft on server A", for: key)
        store.applySessionPromptQueued(
            promptID: "sp-1",
            position: 1,
            treeRoot: "/repo",
            text: "Queued on server A",
            waitingForResume: false,
            failedReason: nil,
            for: key
        )
        store.handleServerSwitched()
        #expect(store.draftCount == 0)
        #expect(store.queuedPrompts(for: key).isEmpty)
    }

    @Test("Edits, reorders, and cancels Pocket Agent server-queued prompts strictly via cancel + enqueue")
    func plannerServerQueueEditReorderCancel() async throws {
        let store = NativePromptQueueStore()
        let key = NativePromptSessionKey(profileID: UUID(), targetID: "planner:local:c1")

        // Simulated server queue backed by cancel/enqueue closures.
        var serverQueue: [NativeQueuedPromptSummary] = [
            NativeQueuedPromptSummary(id: "q1", text: "First step"),
            NativeQueuedPromptSummary(id: "q2", text: "Second step"),
            NativeQueuedPromptSummary(id: "q3", text: "Third step"),
        ]
        var nextID = 4
        var cancelledIDs: [String] = []

        store.applyPlannerQueueSnapshot(serverQueue, for: key)
        #expect(store.queuedPrompts(for: key).map(\.text) == ["First step", "Second step", "Third step"])

        // Edit middle item ("Second step" -> "Second step revised") preserving FIFO order.
        try await store.editQueuedPrompt(
            itemID: "q2",
            newText: "Second step revised",
            for: key,
            cancelServerPrompt: { id in
                cancelledIDs.append(id)
                serverQueue.removeAll { $0.id == id }
            },
            enqueueServerPrompt: { text in
                let entry = NativeQueuedPromptSummary(id: "q\(nextID)", text: text)
                nextID += 1
                serverQueue.append(entry)
                return serverQueue
            }
        )
        #expect(cancelledIDs == ["q3", "q2"])
        #expect(store.queuedPrompts(for: key).map(\.text) == [
            "First step",
            "Second step revised",
            "Third step",
        ])

        // Reorder: move the 3rd item ("Third step") up to position 2.
        let thirdID = store.queuedPrompts(for: key)[2].id
        #expect(store.canMove(itemID: thirdID, direction: .up, for: key))
        try await store.moveQueuedPrompt(
            itemID: thirdID,
            direction: .up,
            for: key,
            cancelServerPrompt: { id in
                serverQueue.removeAll { $0.id == id }
            },
            enqueueServerPrompt: { text in
                let entry = NativeQueuedPromptSummary(id: "q\(nextID)", text: text)
                nextID += 1
                serverQueue.append(entry)
                return serverQueue
            }
        )
        #expect(store.queuedPrompts(for: key).map(\.text) == [
            "First step",
            "Third step",
            "Second step revised",
        ])

        // Cancel the first item.
        try await store.cancelQueuedPrompt(
            itemID: "q1",
            for: key,
            cancelServerPrompt: { id in
                serverQueue.removeAll { $0.id == id }
            }
        )
        #expect(store.queuedPrompts(for: key).map(\.text) == [
            "Third step",
            "Second step revised",
        ])
    }

    @Test("Protects media-bearing server-queued prompts from destructive edit/reorder while keeping Cancel available")
    func protectsAttachmentBearingQueuedPrompts() {
        let store = NativePromptQueueStore()
        let key = NativePromptSessionKey(profileID: UUID(), targetID: "planner:local:media")

        store.applyPlannerQueueSnapshot(
            [
                NativeQueuedPromptSummary(id: "m1", text: "Text only"),
                NativeQueuedPromptSummary(id: "m2", text: "With screenshot", hasImage: true, attachmentNames: ["shot.png"]),
            ],
            for: key
        )

        let items = store.queuedPrompts(for: key)
        #expect(items.count == 2)
        #expect(items[0].canEdit == true)
        #expect(items[1].canEdit == false)
        #expect(items[1].canReorder == false)
        // Moving m1 down would cancel m2 (which carries media), so canMove must return false.
        #expect(store.canMove(itemID: "m1", direction: .down, for: key) == false)
    }

    @Test("Supports local coding-session mid-turn follow-up edit, reorder, FIFO flush, and PromptQueueService frames")
    func codingSessionLocalAndServerQueueFlow() async throws {
        let store = NativePromptQueueStore()
        let key = NativePromptSessionKey(profileID: UUID(), targetID: "session:local:s1")

        let f1 = try store.enqueueSessionLocalFollowUp("Run unit tests", for: key, id: "loc-1")
        let f2 = try store.enqueueSessionLocalFollowUp("Update changelog", for: key, id: "loc-2")
        #expect(store.queuedPrompts(for: key).map(\.id) == [f1.id, f2.id])

        try await store.editQueuedPrompt(itemID: "loc-1", newText: "Run full vitest suite", for: key)
        try await store.moveQueuedPrompt(itemID: "loc-2", direction: .up, for: key)
        #expect(store.queuedPrompts(for: key).map(\.text) == ["Update changelog", "Run full vitest suite"])

        let popped = store.takeNextLocalFollowUp(for: key)
        #expect(popped?.text == "Update changelog")
        #expect(store.queuedPrompts(for: key).map(\.text) == ["Run full vitest suite"])

        // Server-side `PromptQueueService` directory-blocked prompt supports force send.
        store.applySessionPromptQueued(
            promptID: "srv-1",
            position: 2,
            treeRoot: "/workspace/repo",
            text: "Queued behind another agent",
            waitingForResume: false,
            failedReason: nil,
            for: key
        )
        let srvItem = try #require(store.queuedPrompts(for: key).first { $0.id == "srv-1" })
        #expect(srvItem.canForceSend == true)

        store.applySessionPromptReleased(promptID: "srv-1", for: key)
        #expect(store.queuedPrompts(for: key).contains { $0.id == "srv-1" } == false)
    }

    // MARK: - Round 1 Rework: Server-Side Rollback, Draft Preservation & App Lock Safety

    @Test("Restores cancelled planner prompts in exact original order when a mid-flight cancel fails")
    func plannerCancelFailureRestoresCancelledItemsInOrder() async {
        let store = NativePromptQueueStore()
        let key = NativePromptSessionKey(profileID: UUID(), targetID: "planner:local:rollback-cancel")

        var serverQueue: [NativeQueuedPromptSummary] = [
            NativeQueuedPromptSummary(id: "q1", text: "First"),
            NativeQueuedPromptSummary(id: "q2", text: "Second"),
            NativeQueuedPromptSummary(id: "q3", text: "Third"),
        ]
        var nextID = 4
        store.applyPlannerQueueSnapshot(serverQueue, for: key)

        // Tail-to-head cancel: q3 cancels cleanly, q2 fails -> rollback must re-enqueue q3.
        await #expect(throws: SimulatedQueueError.cancelFailed) {
            try await store.editQueuedPrompt(
                itemID: "q1",
                newText: "First edited",
                for: key,
                cancelServerPrompt: { id in
                    if id == "q2" { throw SimulatedQueueError.cancelFailed }
                    serverQueue.removeAll { $0.id == id }
                },
                enqueueServerPrompt: { text in
                    let entry = NativeQueuedPromptSummary(id: "q\(nextID)", text: text)
                    nextID += 1
                    serverQueue.append(entry)
                    return serverQueue
                }
            )
        }

        #expect(serverQueue.map(\.text) == ["First", "Second", "Third"])
        #expect(store.queuedPrompts(for: key).map(\.text) == ["First", "Second", "Third"])
        #expect(store.draft(for: key).isEmpty)
        #expect(store.isMutatingQueue == false)
    }

    @Test("Restores cancelled prompts on enqueue failure and preserves any unrestored text as an in-memory draft")
    func plannerEnqueueFailureRollbacksAndPreservesUnrestoredDraft() async {
        let store = NativePromptQueueStore()
        let key = NativePromptSessionKey(profileID: UUID(), targetID: "planner:local:rollback-enqueue")

        // Case A: First desired enqueue fails during reorder -> rollback restores original order cleanly.
        var serverQueue: [NativeQueuedPromptSummary] = [
            NativeQueuedPromptSummary(id: "q1", text: "Step A"),
            NativeQueuedPromptSummary(id: "q2", text: "Step B"),
            NativeQueuedPromptSummary(id: "q3", text: "Step C"),
        ]
        var nextID = 4
        var failedFirstDesired = false
        store.applyPlannerQueueSnapshot(serverQueue, for: key)

        await #expect(throws: SimulatedQueueError.enqueueFailed) {
            try await store.moveQueuedPrompt(
                itemID: "q3",
                direction: .up,
                for: key,
                cancelServerPrompt: { id in
                    serverQueue.removeAll { $0.id == id }
                },
                enqueueServerPrompt: { text in
                    if !failedFirstDesired && text == "Step C" {
                        failedFirstDesired = true
                        throw SimulatedQueueError.enqueueFailed
                    }
                    let entry = NativeQueuedPromptSummary(id: "q\(nextID)", text: text)
                    nextID += 1
                    serverQueue.append(entry)
                    return serverQueue
                }
            )
        }
        #expect(serverQueue.map(\.text) == ["Step A", "Step B", "Step C"])
        #expect(store.queuedPrompts(for: key).map(\.text) == ["Step A", "Step B", "Step C"])
        #expect(store.draft(for: key).isEmpty)

        // Case B: Cancel q3 succeeds, cancel q2 fails, AND rollback enqueue fails (offline).
        // Must preserve existing draft + unrestored "Step C" in memory and update local queue to truth.
        store.saveDraft("Existing unsent note", for: key)
        let secondID = store.queuedPrompts(for: key)[1].id
        await #expect(throws: SimulatedQueueError.cancelFailed) {
            try await store.editQueuedPrompt(
                itemID: "q1",
                newText: "Step A revised",
                for: key,
                cancelServerPrompt: { id in
                    if id == secondID { throw SimulatedQueueError.cancelFailed }
                    serverQueue.removeAll { $0.id == id }
                },
                enqueueServerPrompt: { _ in
                    throw SimulatedQueueError.offline
                }
            )
        }
        #expect(serverQueue.map(\.text) == ["Step A", "Step B"])
        #expect(store.queuedPrompts(for: key).map(\.text) == ["Step A", "Step B"])
        #expect(store.draft(for: key) == "Existing unsent note\n\nStep C")

        // Case C: Phase B partial enqueue failure (desired[0] succeeds, desired[1] fails & cannot restore).
        store.clearDraft(for: key)
        serverQueue = [
            NativeQueuedPromptSummary(id: "r1", text: "Alpha"),
            NativeQueuedPromptSummary(id: "r2", text: "Beta"),
            NativeQueuedPromptSummary(id: "r3", text: "Gamma"),
        ]
        store.applyPlannerQueueSnapshot(serverQueue, for: key)
        var enqueueCalls = 0

        await #expect(throws: SimulatedQueueError.offline) {
            try await store.editQueuedPrompt(
                itemID: "r1",
                newText: "Alpha updated",
                for: key,
                cancelServerPrompt: { id in
                    serverQueue.removeAll { $0.id == id }
                },
                enqueueServerPrompt: { text in
                    enqueueCalls += 1
                    if enqueueCalls == 1 {
                        let entry = NativeQueuedPromptSummary(id: "r10", text: text)
                        serverQueue.append(entry)
                        return serverQueue
                    }
                    throw SimulatedQueueError.offline
                }
            )
        }
        #expect(serverQueue.map(\.text) == ["Alpha updated"])
        #expect(store.queuedPrompts(for: key).map(\.text) == ["Alpha updated"])
        #expect(store.draft(for: key) == "Beta\n\nGamma")
    }

    @Test("App Lock mid-rewrite restores server queue without retaining any prompt text in local memory")
    func appLockMidRewriteRestoresServerWithZeroLocalRetention() async throws {
        let store = NativePromptQueueStore()
        let key = NativePromptSessionKey(profileID: UUID(), targetID: "planner:local:lock-mid-rewrite")

        // Part A: App Lock triggers mid-Phase A (after q3 cancelled, before q2).
        var serverQueue: [NativeQueuedPromptSummary] = [
            NativeQueuedPromptSummary(id: "q1", text: "Keep 1"),
            NativeQueuedPromptSummary(id: "q2", text: "Keep 2"),
            NativeQueuedPromptSummary(id: "q3", text: "Keep 3"),
        ]
        var nextID = 4
        store.applyPlannerQueueSnapshot(serverQueue, for: key)

        try await store.editQueuedPrompt(
            itemID: "q1",
            newText: "Secret edit",
            for: key,
            cancelServerPrompt: { id in
                serverQueue.removeAll { $0.id == id }
                if id == "q3" {
                    // Simulate App Lock firing immediately after first cancel completed.
                    store.setLocked(true)
                }
            },
            enqueueServerPrompt: { text in
                let entry = NativeQueuedPromptSummary(id: "q\(nextID)", text: text)
                nextID += 1
                serverQueue.append(entry)
                return serverQueue
            }
        )

        // Server queue was restored (zero prompts lost), while local memory is 100% wiped.
        #expect(serverQueue.map(\.text) == ["Keep 1", "Keep 2", "Keep 3"])
        #expect(store.isLocked == true)
        #expect(store.draftCount == 0)
        #expect(store.draft(for: key).isEmpty)
        #expect(store.queuedPrompts(for: key).isEmpty)
        #expect(store.lastQueueError == nil)

        // Part B: App Lock triggers mid-Phase B (after desired[0] enqueued, before desired[1]).
        store.setLocked(false)
        serverQueue = [
            NativeQueuedPromptSummary(id: "p1", text: "One"),
            NativeQueuedPromptSummary(id: "p2", text: "Two"),
            NativeQueuedPromptSummary(id: "p3", text: "Three"),
        ]
        store.applyPlannerQueueSnapshot(serverQueue, for: key)

        try await store.moveQueuedPrompt(
            itemID: "p3",
            direction: .up,
            for: key,
            cancelServerPrompt: { id in
                serverQueue.removeAll { $0.id == id }
            },
            enqueueServerPrompt: { text in
                let entry = NativeQueuedPromptSummary(id: "p\(nextID)", text: text)
                nextID += 1
                serverQueue.append(entry)
                if text == "Three" {
                    // App Lock engages after first re-enqueued item.
                    store.setLocked(true)
                }
                return serverQueue
            }
        )

        // Server finishes receiving remaining item ("Two"), and local memory stays 100% empty.
        #expect(serverQueue.map(\.text) == ["One", "Three", "Two"])
        #expect(store.isLocked == true)
        #expect(store.draftCount == 0)
        #expect(store.draft(for: key).isEmpty)
        #expect(store.queuedPrompts(for: key).isEmpty)
        #expect(store.lastQueueError == nil)

        // Part C: Even if server restore fails after App Lock, ZERO draft text is retained in RAM.
        store.setLocked(false)
        serverQueue = [
            NativeQueuedPromptSummary(id: "x1", text: "Confidential 1"),
            NativeQueuedPromptSummary(id: "x2", text: "Confidential 2"),
        ]
        store.applyPlannerQueueSnapshot(serverQueue, for: key)

        try await store.editQueuedPrompt(
            itemID: "x1",
            newText: "Confidential updated",
            for: key,
            cancelServerPrompt: { id in
                serverQueue.removeAll { $0.id == id }
                if id == "x2" {
                    store.setLocked(true)
                }
            },
            enqueueServerPrompt: { _ in
                throw SimulatedQueueError.offline
            }
        )
        #expect(store.isLocked == true)
        #expect(store.draftCount == 0)
        #expect(store.draft(for: key).isEmpty)
        #expect(store.queuedPrompts(for: key).isEmpty)
    }

    @Test("Session-server edit rolls back on enqueue failure, preserves draft if offline, and respects App Lock")
    func sessionServerEditRollbackDraftAndLockSafety() async throws {
        let store = NativePromptQueueStore()
        let key = NativePromptSessionKey(profileID: UUID(), targetID: "session:local:srv-edit")

        store.applySessionPromptQueued(
            promptID: "sp-1",
            position: 1,
            treeRoot: "/repo",
            text: "Original queued prompt",
            waitingForResume: false,
            failedReason: nil,
            for: key
        )

        // 1. Enqueue fails on edited text, succeeds restoring original prompt.
        var reEnqueued: [String] = []
        await #expect(throws: SimulatedQueueError.enqueueFailed) {
            try await store.editQueuedPrompt(
                itemID: "sp-1",
                newText: "Edited prompt",
                for: key,
                cancelServerPrompt: { _ in },
                enqueueServerPrompt: { text in
                    if text == "Edited prompt" { throw SimulatedQueueError.enqueueFailed }
                    reEnqueued.append(text)
                    return []
                }
            )
        }
        #expect(reEnqueued == ["Original queued prompt"])
        #expect(store.draft(for: key).isEmpty)

        // 2. Enqueue fails on both edited text and rollback -> keeps edited text as in-memory draft.
        store.applySessionPromptQueued(
            promptID: "sp-2",
            position: 1,
            treeRoot: "/repo",
            text: "Second queued prompt",
            waitingForResume: false,
            failedReason: nil,
            for: key
        )
        await #expect(throws: SimulatedQueueError.offline) {
            try await store.editQueuedPrompt(
                itemID: "sp-2",
                newText: "Second edited prompt",
                for: key,
                cancelServerPrompt: { _ in },
                enqueueServerPrompt: { _ in throw SimulatedQueueError.offline }
            )
        }
        #expect(store.draft(for: key) == "Second edited prompt")

        // 3. App Lock fires during cancel -> restores original prompt on server with zero local retention.
        store.clearDraft(for: key)
        store.applySessionPromptQueued(
            promptID: "sp-3",
            position: 1,
            treeRoot: "/repo",
            text: "Third queued prompt",
            waitingForResume: false,
            failedReason: nil,
            for: key
        )
        var restoredWhileLocked: [String] = []
        try await store.editQueuedPrompt(
            itemID: "sp-3",
            newText: "Third edited",
            for: key,
            cancelServerPrompt: { _ in
                store.setLocked(true)
            },
            enqueueServerPrompt: { text in
                restoredWhileLocked.append(text)
                return []
            }
        )
        #expect(restoredWhileLocked == ["Third queued prompt"])
        #expect(store.draftCount == 0)
        #expect(store.queuedPrompts(for: key).isEmpty)
    }

    // MARK: - Round 1 Rework: Structured Replay Flush Guard & Failed Send Restoration

    @Test("Reopening a busy coding session with replayed turn_complete events never flushes queued follow-ups")
    func replayTurnCompleteNeverFlushesQueuedFollowUpsWhileBusy() async throws {
        let profile = try ServerProfile(name: "QA", urlString: "https://server.example.com", kind: .standalone)
        let target = FastPathTargetSelection.codingSession(
            sessionID: "sess-busy",
            hostID: nil,
            title: "Build",
            agentDisplayName: "Claude Code",
            cwd: "/repo",
            isLive: true
        )
        let service = StubChatService()
        let store = NativeChatStore(service: service)

        // Initial open while busy.
        await store.open(target: target, profile: profile)
        store.applyStructuredWSFrame(.attached(
            status: "running",
            busy: true,
            epoch: "ep-1",
            replayEvents: [
                SequencedNativeChatEvent(seq: 1, event: .userPrompt(id: "u1", text: "Start build", attachmentNames: [])),
            ],
            pendingPermissions: [],
            replayTruncated: false
        ))
        #expect(store.isStreaming == true)

        // Operator queues follow-ups A and B while the turn is busy.
        store.draftText = "Follow-up A"
        await store.sendDraft(profile: profile)
        store.draftText = "Follow-up B"
        await store.sendDraft(profile: profile)
        #expect(store.queuedPrompts.map(\.text) == ["Follow-up A", "Follow-up B"])
        #expect(service.socket.sentPrompts.isEmpty)

        // Leave and reopen the chat while the turn is STILL busy; server replays two older
        // `turn_complete` events from earlier turns before the currently running turn.
        store.disconnectStreamsForDisappear(targetID: target.id)
        service.attachedFrameOnConnect = .attached(
            status: "running",
            busy: true,
            epoch: "ep-1",
            replayEvents: [
                SequencedNativeChatEvent(seq: 1, event: .userPrompt(id: "u1", text: "Turn 1", attachmentNames: [])),
                SequencedNativeChatEvent(seq: 2, event: .turnComplete(isError: false, durationMs: 100, inputTokens: 10, outputTokens: 20, costUsd: nil, completedAtMs: nil)),
                SequencedNativeChatEvent(seq: 3, event: .userPrompt(id: "u2", text: "Turn 2", attachmentNames: [])),
                SequencedNativeChatEvent(seq: 4, event: .turnComplete(isError: false, durationMs: 120, inputTokens: 15, outputTokens: 25, costUsd: nil, completedAtMs: nil)),
                SequencedNativeChatEvent(seq: 5, event: .userPrompt(id: "u3", text: "Active turn 3", attachmentNames: [])),
            ],
            pendingPermissions: [],
            replayTruncated: false
        )

        await store.open(target: target, profile: profile)
        // Yield so the queued @MainActor `onFrame` task runs cleanly.
        try await Task.sleep(nanoseconds: 40_000_000)

        // Neither A nor B may be sent during replay or while busy.
        #expect(service.socket.sentPrompts.isEmpty)
        #expect(store.isStreaming == true)
        #expect(store.queuedPrompts.map(\.text) == ["Follow-up A", "Follow-up B"])
    }

    @Test("After .attached, flushes at most one follow-up only when idle and zero pending approvals")
    func attachedIdleFlushesAtMostOneAndRespectsPendingApprovals() async throws {
        let profile = try ServerProfile(name: "QA", urlString: "https://server.example.com", kind: .standalone)
        let target = FastPathTargetSelection.codingSession(
            sessionID: "sess-idle",
            hostID: nil,
            title: "Build",
            agentDisplayName: "Claude Code",
            cwd: "/repo",
            isLive: true
        )
        let service = StubChatService()
        let store = NativeChatStore(service: service)

        await store.open(target: target, profile: profile)
        store.applyStructuredWSFrame(.attached(
            status: "running",
            busy: true,
            epoch: "ep-1",
            replayEvents: [],
            pendingPermissions: [],
            replayTruncated: false
        ))

        store.draftText = "Follow-up A"
        await store.sendDraft(profile: profile)
        store.draftText = "Follow-up B"
        await store.sendDraft(profile: profile)
        #expect(service.socket.sentPrompts.isEmpty)

        // 1. Reopen idle WITH a pending approval -> must NOT flush either item.
        store.disconnectStreamsForDisappear(targetID: target.id)
        let approval = NativeChatApprovalRequest(id: "perm-1", toolName: "Bash", title: "Run deploy")
        service.attachedFrameOnConnect = .attached(
            status: "running",
            busy: false,
            epoch: "ep-1",
            replayEvents: [
                SequencedNativeChatEvent(seq: 1, event: .turnComplete(isError: false, durationMs: 50, inputTokens: 1, outputTokens: 1, costUsd: nil, completedAtMs: nil)),
            ],
            pendingPermissions: [approval],
            replayTruncated: false
        )
        await store.open(target: target, profile: profile)
        try await Task.sleep(nanoseconds: 40_000_000)

        #expect(service.socket.sentPrompts.isEmpty)
        #expect(store.queuedPrompts.map(\.text) == ["Follow-up A", "Follow-up B"])

        // 2. Reopen idle with NO pending approvals and multiple replayed `turn_complete`s
        //    -> flushes AT MOST ONE item ("Follow-up A"), keeping "Follow-up B" queued.
        store.disconnectStreamsForDisappear(targetID: target.id)
        service.attachedFrameOnConnect = .attached(
            status: "running",
            busy: false,
            epoch: "ep-1",
            replayEvents: [
                SequencedNativeChatEvent(seq: 1, event: .turnComplete(isError: false, durationMs: 50, inputTokens: 1, outputTokens: 1, costUsd: nil, completedAtMs: nil)),
                SequencedNativeChatEvent(seq: 2, event: .turnComplete(isError: false, durationMs: 60, inputTokens: 2, outputTokens: 2, costUsd: nil, completedAtMs: nil)),
            ],
            pendingPermissions: [],
            replayTruncated: false
        )
        await store.open(target: target, profile: profile)
        try await Task.sleep(nanoseconds: 40_000_000)

        #expect(service.socket.sentPrompts == ["Follow-up A"])
        #expect(store.isStreaming == true)
        #expect(store.queuedPrompts.map(\.text) == ["Follow-up B"])

        // 3. When live turn_complete arrives for A, B flushes next.
        store.applyStructuredWSFrame(.agentEvent(
            seq: 3,
            event: .turnComplete(isError: false, durationMs: 80, inputTokens: 5, outputTokens: 5, costUsd: nil, completedAtMs: nil)
        ))
        try await Task.sleep(nanoseconds: 40_000_000)

        #expect(service.socket.sentPrompts == ["Follow-up A", "Follow-up B"])
        #expect(store.queuedPrompts.isEmpty)
    }

    @Test("Failed follow-up send restores prompt to its original position and never restores after App Lock")
    func failedFollowUpSendRestoresOriginalPositionAndRespectsLock() async throws {
        let profile = try ServerProfile(name: "QA", urlString: "https://server.example.com", kind: .standalone)
        let target = FastPathTargetSelection.codingSession(
            sessionID: "sess-fail",
            hostID: nil,
            title: "Build",
            agentDisplayName: "Claude Code",
            cwd: "/repo",
            isLive: true
        )
        let service = StubChatService()
        let store = NativeChatStore(service: service)

        await store.open(target: target, profile: profile)
        store.applyStructuredWSFrame(.attached(
            status: "running",
            busy: true,
            epoch: "ep-1",
            replayEvents: [],
            pendingPermissions: [],
            replayTruncated: false
        ))

        store.draftText = "First follow-up"
        await store.sendDraft(profile: profile)
        store.draftText = "Second follow-up"
        await store.sendDraft(profile: profile)
        #expect(store.queuedPrompts.map(\.text) == ["First follow-up", "Second follow-up"])

        // Simulate WS sendPrompt failing on first flush attempt.
        service.socket.failNextSendError = NativeChatError.networkError("WebSocket send failed")
        store.applyStructuredWSFrame(.agentEvent(
            seq: 1,
            event: .turnComplete(isError: false, durationMs: 50, inputTokens: 1, outputTokens: 1, costUsd: nil, completedAtMs: nil)
        ))
        try await Task.sleep(nanoseconds: 40_000_000)

        // "First follow-up" must be restored at index 0 (ahead of "Second follow-up").
        #expect(service.socket.sentPrompts.isEmpty)
        #expect(store.isStreaming == false)
        #expect(store.errorMessage != nil)
        #expect(store.queuedPrompts.map(\.text) == ["First follow-up", "Second follow-up"])

        // Next live turn_complete flushes "First follow-up" in exact FIFO order.
        store.applyStructuredWSFrame(.agentEvent(
            seq: 2,
            event: .turnComplete(isError: false, durationMs: 50, inputTokens: 1, outputTokens: 1, costUsd: nil, completedAtMs: nil)
        ))
        try await Task.sleep(nanoseconds: 40_000_000)
        #expect(service.socket.sentPrompts == ["First follow-up"])
        #expect(store.queuedPrompts.map(\.text) == ["Second follow-up"])

        // If App Lock fires during a failing sendPrompt, the failed prompt must NOT be restored.
        service.socket.failNextSendError = NativeChatError.networkError("Disconnected on lock")
        service.socket.onSendAttempt = {
            store.setLocked(true)
        }
        store.applyStructuredWSFrame(.agentEvent(
            seq: 3,
            event: .turnComplete(isError: false, durationMs: 50, inputTokens: 1, outputTokens: 1, costUsd: nil, completedAtMs: nil)
        ))
        try await Task.sleep(nanoseconds: 40_000_000)

        #expect(store.isLocked == true)
        #expect(store.queuedPrompts.isEmpty)
        #expect(store.promptQueueStore.draftCount == 0)
        if let key = store.activeSessionKey {
            #expect(store.promptQueueStore.queuedPrompts(for: key).isEmpty)
        }
    }

    @Test("NativeChatStore surfaces unrestored planner prompt text into composer draft banner on offline edit failure")
    func nativeChatStoreSurfacesRecoveredDraftOnPlannerEditFailure() async throws {
        let profile = try ServerProfile(name: "QA", urlString: "https://server.example.com", kind: .standalone)
        let target = FastPathTargetSelection.plannerChat(
            chatID: "chat-1",
            hostID: nil,
            title: "Pocket Agent",
            workspaceName: "Main"
        )
        let service = StubChatService()
        service.initialPlannerQueue = [
            NativeQueuedPromptSummary(id: "q1", text: "Prompt 1"),
            NativeQueuedPromptSummary(id: "q2", text: "Prompt 2"),
        ]
        service.plannerCancelHandler = { id in
            if id == "q1" { throw SimulatedQueueError.cancelFailed }
        }
        service.plannerEnqueueHandler = { _ in
            throw SimulatedQueueError.offline
        }

        let store = NativeChatStore(service: service)
        await store.open(target: target, profile: profile)
        #expect(store.queuedPrompts.map(\.text) == ["Prompt 1", "Prompt 2"])

        await store.editQueuedPrompt(itemID: "q1", newText: "Prompt 1 edited", profile: profile)

        // q2 was cancelled and couldn't be restored offline -> surfaced directly into composer draft!
        #expect(store.queuedPrompts.map(\.text) == ["Prompt 1"])
        #expect(store.draftText == "Prompt 2")
        #expect(store.draftRecoveredBanner == true)
        #expect(store.errorMessage != nil)
    }

    // MARK: - Round 2 Rework: Per-Connection Attach Guard on Reconnect & NativeChatStore.setLocked(true)

    @Test("Reconnect with stale idle state never flushes before .attached, respects busy/approval, and flushes once when idle")
    func reconnectNeverFlushesBeforeAttachedOnStaleIdleState() async throws {
        let profile = try ServerProfile(name: "QA", urlString: "https://server.example.com", kind: .standalone)
        let target = FastPathTargetSelection.codingSession(
            sessionID: "sess-reconn",
            hostID: nil,
            title: "Build",
            agentDisplayName: "Claude Code",
            cwd: "/repo",
            isLive: true
        )
        let service = StubChatService()
        service.createFreshSocketPerConnect = true
        let fastBackoff = NativeChatReconnectBackoffPolicy(
            baseDelayNs: 10_000_000,
            maxDelayNs: 20_000_000
        )
        let store = NativeChatStore(service: service, reconnectBackoff: fastBackoff)

        // Connection 0: attach busy, queue A & B, then end turn with error so local state is
        // stale idle (`isStreaming == false`, `pendingApprovals == []`, `hasAttachedStructuredOnce == true`)
        // while [A, B] remain queued.
        await store.open(target: target, profile: profile)
        #expect(service.connectionCount() == 1)
        service.emitFrame(
            .attached(
                status: "running",
                busy: true,
                epoch: "ep-1",
                replayEvents: [],
                pendingPermissions: [],
                replayTruncated: false
            ),
            onConnectionIndex: 0
        )
        try await Task.sleep(nanoseconds: 30_000_000)

        store.draftText = "Follow-up A"
        await store.sendDraft(profile: profile)
        store.draftText = "Follow-up B"
        await store.sendDraft(profile: profile)
        #expect(store.queuedPrompts.map(\.text) == ["Follow-up A", "Follow-up B"])

        // Turn fails -> leaves stale idle state with [A, B] still queued.
        service.emitFrame(
            .agentEvent(
                seq: 1,
                event: .turnComplete(isError: true, durationMs: 50, inputTokens: 1, outputTokens: 1, costUsd: nil, completedAtMs: nil)
            ),
            onConnectionIndex: 0
        )
        try await Task.sleep(nanoseconds: 30_000_000)
        #expect(store.isStreaming == false)
        #expect(store.pendingApprovals.isEmpty)
        #expect(service.connectedSockets[0].sentPrompts.isEmpty)

        // Helper to wait for the next reconnect socket to open (WITHOUT emitting `.attached` yet).
        func waitForConnectionCount(_ expected: Int) async throws {
            for _ in 0..<50 {
                if service.connectionCount() >= expected { return }
                try await Task.sleep(nanoseconds: 10_000_000)
            }
        }

        // 1. Drop Connection 0 -> Connection 1 opens while server is now BUSY.
        service.emitClosed(NativeChatError.networkError("drop-1"), onConnectionIndex: 0)
        try await waitForConnectionCount(2)
        try await Task.sleep(nanoseconds: 30_000_000)

        // BEFORE `.attached` arrives on Connection 1: nothing may be sent!
        #expect(service.connectedSockets[1].sentPrompts.isEmpty)
        #expect(store.queuedPrompts.map(\.text) == ["Follow-up A", "Follow-up B"])

        // Deliver busy `.attached` on Connection 1 -> still nothing sent!
        service.emitFrame(
            .attached(
                status: "running",
                busy: true,
                epoch: "ep-1",
                replayEvents: [],
                pendingPermissions: [],
                replayTruncated: false
            ),
            onConnectionIndex: 1
        )
        try await Task.sleep(nanoseconds: 30_000_000)
        #expect(service.connectedSockets[1].sentPrompts.isEmpty)
        #expect(store.isStreaming == true)
        #expect(store.queuedPrompts.map(\.text) == ["Follow-up A", "Follow-up B"])

        // Bring back to stale idle via error turn_complete before next drop.
        service.emitFrame(
            .agentEvent(
                seq: 2,
                event: .turnComplete(isError: true, durationMs: 40, inputTokens: 1, outputTokens: 1, costUsd: nil, completedAtMs: nil)
            ),
            onConnectionIndex: 1
        )
        try await Task.sleep(nanoseconds: 30_000_000)
        #expect(store.isStreaming == false)

        // 2. Drop Connection 1 -> Connection 2 opens while server has a PENDING APPROVAL.
        service.emitClosed(NativeChatError.networkError("drop-2"), onConnectionIndex: 1)
        try await waitForConnectionCount(3)
        try await Task.sleep(nanoseconds: 30_000_000)

        // BEFORE `.attached` arrives on Connection 2: nothing sent!
        #expect(service.connectedSockets[2].sentPrompts.isEmpty)

        let approval = NativeChatApprovalRequest(id: "perm-reconn", toolName: "Bash", title: "Confirm deploy")
        service.emitFrame(
            .attached(
                status: "running",
                busy: false,
                epoch: "ep-1",
                replayEvents: [],
                pendingPermissions: [approval],
                replayTruncated: false
            ),
            onConnectionIndex: 2
        )
        try await Task.sleep(nanoseconds: 30_000_000)
        #expect(service.connectedSockets[2].sentPrompts.isEmpty)
        #expect(store.pendingApprovals.map(\.id) == ["perm-reconn"])
        #expect(store.queuedPrompts.map(\.text) == ["Follow-up A", "Follow-up B"])

        // Clear approval locally to simulate stale idle + zero approvals before drop 3.
        service.emitFrame(
            .agentEvent(seq: 3, event: .permissionResolved(id: "perm-reconn", decision: "deny", message: nil)),
            onConnectionIndex: 2
        )
        try await Task.sleep(nanoseconds: 30_000_000)
        #expect(store.isStreaming == false)
        #expect(store.pendingApprovals.isEmpty)

        // 3. Drop Connection 2 -> Connection 3 opens and receives IDLE `.attached` with NO approvals.
        service.emitClosed(NativeChatError.networkError("drop-3"), onConnectionIndex: 2)
        try await waitForConnectionCount(4)
        try await Task.sleep(nanoseconds: 30_000_000)

        // BEFORE `.attached` arrives on Connection 3: STILL nothing sent!
        #expect(service.connectedSockets[3].sentPrompts.isEmpty)
        #expect(store.queuedPrompts.map(\.text) == ["Follow-up A", "Follow-up B"])

        // Deliver idle `.attached` with zero pending approvals -> EXACTLY ONE item ("Follow-up A") flushes!
        service.emitFrame(
            .attached(
                status: "running",
                busy: false,
                epoch: "ep-1",
                replayEvents: [],
                pendingPermissions: [],
                replayTruncated: false
            ),
            onConnectionIndex: 3
        )
        try await Task.sleep(nanoseconds: 40_000_000)

        #expect(service.connectedSockets[3].sentPrompts == ["Follow-up A"])
        #expect(store.isStreaming == true)
        #expect(store.queuedPrompts.map(\.text) == ["Follow-up B"])
    }

    @Test("NativeChatStore.setLocked(true) mid-planner edit restores server queue and retains zero local state")
    func nativeChatStoreSetLockedMidPlannerEditRestoresServerQueue() async throws {
        let profile = try ServerProfile(name: "QA", urlString: "https://server.example.com", kind: .standalone)
        let target = FastPathTargetSelection.plannerChat(
            chatID: "chat-lock-edit",
            hostID: nil,
            title: "Pocket Agent",
            workspaceName: "Main"
        )
        let key = NativePromptSessionKey(profileID: profile.id, targetID: target.id)
        let service = StubChatService()
        var serverQueue: [NativeQueuedPromptSummary] = [
            NativeQueuedPromptSummary(id: "q1", text: "Keep 1"),
            NativeQueuedPromptSummary(id: "q2", text: "Keep 2"),
            NativeQueuedPromptSummary(id: "q3", text: "Keep 3"),
        ]
        var nextID = 4
        service.initialPlannerQueue = serverQueue

        let store = NativeChatStore(service: service)
        service.plannerCancelHandler = { id in
            serverQueue.removeAll { $0.id == id }
            if id == "q3" {
                // Lock through NativeChatStore (the real RootShellView App Lock path).
                store.setLocked(true)
            }
        }
        service.plannerEnqueueHandler = { text in
            let entry = NativeQueuedPromptSummary(id: "q\(nextID)", text: text)
            nextID += 1
            serverQueue.append(entry)
            return serverQueue
        }

        await store.open(target: target, profile: profile)
        #expect(store.queuedPrompts.map(\.text) == ["Keep 1", "Keep 2", "Keep 3"])

        await store.editQueuedPrompt(itemID: "q1", newText: "Secret edit", profile: profile)

        // Server queue is fully restored; zero local state remains after App Lock.
        #expect(serverQueue.map(\.text) == ["Keep 1", "Keep 2", "Keep 3"])
        #expect(store.isLocked == true)
        #expect(store.queuedPrompts.isEmpty)
        #expect(store.draftText.isEmpty)
        #expect(store.errorMessage == nil)
        #expect(store.promptQueueStore.draftCount == 0)
        #expect(store.promptQueueStore.draft(for: key).isEmpty)
        #expect(store.promptQueueStore.queuedPrompts(for: key).isEmpty)
        #expect(store.promptQueueStore.lastQueueError == nil)
    }

    @Test("NativeChatStore.setLocked(true) mid-planner reorder restores server queue and retains zero local state")
    func nativeChatStoreSetLockedMidPlannerReorderRestoresServerQueue() async throws {
        let profile = try ServerProfile(name: "QA", urlString: "https://server.example.com", kind: .standalone)
        let target = FastPathTargetSelection.plannerChat(
            chatID: "chat-lock-reorder",
            hostID: nil,
            title: "Pocket Agent",
            workspaceName: "Main"
        )
        let key = NativePromptSessionKey(profileID: profile.id, targetID: target.id)
        let service = StubChatService()
        let store = NativeChatStore(service: service)

        // Part A: Lock via NativeChatStore during cancel phase of reorder.
        var serverQueue: [NativeQueuedPromptSummary] = [
            NativeQueuedPromptSummary(id: "r1", text: "One"),
            NativeQueuedPromptSummary(id: "r2", text: "Two"),
            NativeQueuedPromptSummary(id: "r3", text: "Three"),
        ]
        var nextID = 4
        service.initialPlannerQueue = serverQueue
        service.plannerCancelHandler = { id in
            serverQueue.removeAll { $0.id == id }
            if id == "r3" {
                store.setLocked(true)
            }
        }
        service.plannerEnqueueHandler = { text in
            let entry = NativeQueuedPromptSummary(id: "r\(nextID)", text: text)
            nextID += 1
            serverQueue.append(entry)
            return serverQueue
        }

        await store.open(target: target, profile: profile)
        await store.moveQueuedPrompt(itemID: "r3", direction: .up, profile: profile)

        #expect(serverQueue.map(\.text) == ["One", "Two", "Three"])
        #expect(store.isLocked == true)
        #expect(store.queuedPrompts.isEmpty)
        #expect(store.draftText.isEmpty)
        #expect(store.errorMessage == nil)
        #expect(store.promptQueueStore.draftCount == 0)
        #expect(store.promptQueueStore.queuedPrompts(for: key).isEmpty)

        // Part B: Unlock and lock via NativeChatStore mid-enqueue phase of reorder.
        store.setLocked(false)
        serverQueue = [
            NativeQueuedPromptSummary(id: "m1", text: "Alpha"),
            NativeQueuedPromptSummary(id: "m2", text: "Beta"),
            NativeQueuedPromptSummary(id: "m3", text: "Gamma"),
        ]
        service.initialPlannerQueue = serverQueue
        service.plannerCancelHandler = { id in
            serverQueue.removeAll { $0.id == id }
        }
        service.plannerEnqueueHandler = { text in
            let entry = NativeQueuedPromptSummary(id: "m\(nextID)", text: text)
            nextID += 1
            serverQueue.append(entry)
            if text == "Gamma" {
                store.setLocked(true)
            }
            return serverQueue
        }

        await store.open(target: target, profile: profile)
        await store.moveQueuedPrompt(itemID: "m3", direction: .up, profile: profile)

        #expect(serverQueue.map(\.text) == ["Alpha", "Gamma", "Beta"])
        #expect(store.isLocked == true)
        #expect(store.queuedPrompts.isEmpty)
        #expect(store.draftText.isEmpty)
        #expect(store.promptQueueStore.draftCount == 0)
        #expect(store.promptQueueStore.queuedPrompts(for: key).isEmpty)
    }

    @Test("NativeChatStore.setLocked(true) mid-session-server edit restores server prompt, closes socket, and retains zero local state")
    func nativeChatStoreSetLockedMidSessionServerEditRestoresServerPrompt() async throws {
        let profile = try ServerProfile(name: "QA", urlString: "https://server.example.com", kind: .standalone)
        let target = FastPathTargetSelection.codingSession(
            sessionID: "sess-lock-edit",
            hostID: nil,
            title: "Build",
            agentDisplayName: "Claude Code",
            cwd: "/repo",
            isLive: true
        )
        let key = NativePromptSessionKey(profileID: profile.id, targetID: target.id)
        let service = StubChatService()
        let store = NativeChatStore(service: service)

        await store.open(target: target, profile: profile)
        store.applyStructuredWSFrame(.attached(
            status: "running",
            busy: true,
            epoch: "ep-1",
            replayEvents: [],
            pendingPermissions: [],
            replayTruncated: false
        ))
        store.applyStructuredWSFrame(.promptQueued(
            promptID: "sp-lock-1",
            position: 1,
            treeRoot: "/repo",
            waitingForResume: false,
            failedReason: nil,
            text: "Original session prompt"
        ))
        #expect(store.queuedPrompts.map(\.id) == ["sp-lock-1"])

        service.socket.onCancelAttempt = { _ in
            // Lock through NativeChatStore immediately after cancel action is sent.
            store.setLocked(true)
        }

        await store.editQueuedPrompt(itemID: "sp-lock-1", newText: "Edited session prompt", profile: profile)

        // Original prompt restored on server, socket closed afterward, zero local state retained.
        #expect(service.socket.cancelledPromptIDs == ["sp-lock-1"])
        #expect(service.socket.sentPrompts == ["Original session prompt"])
        #expect(service.socket.closed == true)
        #expect(store.isLocked == true)
        #expect(store.queuedPrompts.isEmpty)
        #expect(store.draftText.isEmpty)
        #expect(store.errorMessage == nil)
        #expect(store.promptQueueStore.draftCount == 0)
        #expect(store.promptQueueStore.draft(for: key).isEmpty)
        #expect(store.promptQueueStore.queuedPrompts(for: key).isEmpty)
        #expect(store.promptQueueStore.lastQueueError == nil)
    }

    @Test("NativeChatStore logout and server switch mid-edit never restore server queue and wipe all local state")
    func nativeChatStoreLogoutAndServerSwitchNeverRestoreOnCancel() async throws {
        let profile = try ServerProfile(name: "QA", urlString: "https://server.example.com", kind: .standalone)
        let target = FastPathTargetSelection.plannerChat(
            chatID: "chat-logout-wipe",
            hostID: nil,
            title: "Pocket Agent",
            workspaceName: "Main"
        )
        let key = NativePromptSessionKey(profileID: profile.id, targetID: target.id)

        // 1. Logout mid-edit must NOT call enqueueServerPrompt and must wipe everything.
        do {
            let service = StubChatService()
            let store = NativeChatStore(service: service)
            var enqueuedAfterLogout: [String] = []
            service.initialPlannerQueue = [
                NativeQueuedPromptSummary(id: "l1", text: "One"),
                NativeQueuedPromptSummary(id: "l2", text: "Two"),
            ]
            service.plannerCancelHandler = { id in
                if id == "l2" {
                    store.setAuthenticated(false)
                }
            }
            service.plannerEnqueueHandler = { text in
                enqueuedAfterLogout.append(text)
                return []
            }
            await store.open(target: target, profile: profile)
            await store.editQueuedPrompt(itemID: "l1", newText: "Updated", profile: profile)

            #expect(enqueuedAfterLogout.isEmpty)
            #expect(store.requiresWebLogin == true)
            #expect(store.queuedPrompts.isEmpty)
            #expect(store.draftText.isEmpty)
            #expect(store.promptQueueStore.draftCount == 0)
            #expect(store.promptQueueStore.queuedPrompts(for: key).isEmpty)
        }

        // 2. Server switch mid-edit must NOT call enqueueServerPrompt and must wipe everything.
        do {
            let service = StubChatService()
            let store = NativeChatStore(service: service)
            var enqueuedAfterSwitch: [String] = []
            service.initialPlannerQueue = [
                NativeQueuedPromptSummary(id: "s1", text: "One"),
                NativeQueuedPromptSummary(id: "s2", text: "Two"),
            ]
            service.plannerCancelHandler = { id in
                if id == "s2" {
                    store.handleServerSwitched()
                }
            }
            service.plannerEnqueueHandler = { text in
                enqueuedAfterSwitch.append(text)
                return []
            }
            await store.open(target: target, profile: profile)
            await store.editQueuedPrompt(itemID: "s1", newText: "Updated", profile: profile)

            #expect(enqueuedAfterSwitch.isEmpty)
            #expect(store.queuedPrompts.isEmpty)
            #expect(store.draftText.isEmpty)
            #expect(store.promptQueueStore.draftCount == 0)
            #expect(store.promptQueueStore.queuedPrompts(for: key).isEmpty)
        }
    }
}
