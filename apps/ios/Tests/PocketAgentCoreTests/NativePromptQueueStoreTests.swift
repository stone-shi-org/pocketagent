import Foundation
import Testing
@testable import PocketAgentCore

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
        #expect(cancelledIDs == ["q2", "q3"])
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
}
