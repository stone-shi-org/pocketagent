import Foundation
import XCTest
@testable import PocketAgentCore

final class NativeNotesTreePreferencesTests: XCTestCase {
    private var suiteName: String!
    private var defaults: UserDefaults!

    override func setUp() {
        super.setUp()
        suiteName = "com.shifamily.pocketagent.tests.notesTreePrefs.\(UUID().uuidString)"
        defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
    }

    override func tearDown() {
        defaults.removePersistentDomain(forName: suiteName)
        defaults = nil
        suiteName = nil
        super.tearDown()
    }

    private func makeStore(maxVaults: Int = NativeNotesTreePreferencesLimits.defaultMaxVaults) -> NativeNotesTreePreferences {
        NativeNotesTreePreferences(
            defaults: defaults,
            storageKey: "test.notesTreePrefs.v1",
            maxVaults: maxVaults
        )
    }

    // MARK: - Default Collapsed State & Persistence Across Restart

    func testBrandNewVaultStartsCollapsedWithNoAutoExpandedArtifactsFolder() {
        let prefs = makeStore()
        let serverID = UUID()

        let loaded = prefs.load(serverID: serverID, hostID: nil, vaultID: "main", isLocked: false)
        XCTAssertTrue(loaded.expandedFolderPaths.isEmpty)
        XCTAssertNil(loaded.lastOpenedNotePath)
        XCTAssertNil(loaded.showsTreeSidebar)

        // Vault with `artifacts` sorting alphabetically first must NOT auto-open any note or folder.
        let entries = [
            NativeVaultTreeEntry(path: "artifacts", isDir: true),
            NativeVaultTreeEntry(path: "artifacts/report.md", isDir: false),
            NativeVaultTreeEntry(path: "notes", isDir: true),
            NativeVaultTreeEntry(path: "notes/plan.md", isDir: false),
        ]
        let resolution = NativeNotesInitialNoteResolver.resolve(
            explicitInitialNotePath: nil,
            persistedLastOpenedNotePath: loaded.lastOpenedNotePath,
            entries: entries,
            isOfflineMode: false
        )
        XCTAssertEqual(resolution, .none(clearStaleLastNote: false))
    }

    func testPersistsExpandedFoldersLastNoteAndSidebarAcrossRestarts() {
        let serverID = UUID()
        let firstLaunch = makeStore()
        firstLaunch.setExpandedFolderPaths(
            ["projects", "projects/ios"],
            serverID: serverID,
            hostID: "macbook",
            vaultID: "work",
            isLocked: false
        )
        firstLaunch.setLastOpenedNotePath(
            "projects/ios/spec.md",
            serverID: serverID,
            hostID: "macbook",
            vaultID: "work",
            isLocked: false
        )
        firstLaunch.setShowsTreeSidebar(
            false,
            serverID: serverID,
            hostID: "macbook",
            vaultID: "work",
            isLocked: false
        )

        // Simulate app restart with a fresh instance reading the same UserDefaults.
        let secondLaunch = makeStore()
        let restored = secondLaunch.load(
            serverID: serverID,
            hostID: "macbook",
            vaultID: "work",
            isLocked: false
        )
        XCTAssertEqual(restored.expandedFolderPaths, ["projects", "projects/ios"])
        XCTAssertEqual(restored.lastOpenedNotePath, "projects/ios/spec.md")
        XCTAssertEqual(restored.showsTreeSidebar, false)

        // Collapsing a folder persists across restart and never resurrects `artifacts`.
        let afterCollapse = secondLaunch.setFolderExpanded(
            "projects/ios",
            expanded: false,
            serverID: serverID,
            hostID: "macbook",
            vaultID: "work",
            isLocked: false
        )
        XCTAssertEqual(afterCollapse, ["projects"])

        let thirdLaunch = makeStore()
        let restoredAfterCollapse = thirdLaunch.load(
            serverID: serverID,
            hostID: "macbook",
            vaultID: "work",
            isLocked: false
        )
        XCTAssertEqual(restoredAfterCollapse.expandedFolderPaths, ["projects"])
        XCTAssertEqual(restoredAfterCollapse.lastOpenedNotePath, "projects/ios/spec.md")
        XCTAssertEqual(restoredAfterCollapse.showsTreeSidebar, false)
    }

    // MARK: - Strict (serverID, hostID, vaultID) Scoping

    func testIsolatesByServerHostAndVault() {
        let prefs = makeStore()
        let serverA = UUID()
        let serverB = UUID()

        prefs.setExpandedFolderPaths(["docs"], serverID: serverA, hostID: nil, vaultID: "main", isLocked: false)
        prefs.setLastOpenedNotePath("docs/a.md", serverID: serverA, hostID: nil, vaultID: "main", isLocked: false)

        prefs.setExpandedFolderPaths(["hub-a"], serverID: serverA, hostID: "host-a", vaultID: "main", isLocked: false)
        prefs.setLastOpenedNotePath("hub-a/note.md", serverID: serverA, hostID: "host-a", vaultID: "main", isLocked: false)

        prefs.setExpandedFolderPaths(["hub-b"], serverID: serverA, hostID: "host-b", vaultID: "main", isLocked: false)
        prefs.setExpandedFolderPaths(["vault-2"], serverID: serverA, hostID: nil, vaultID: "secondary", isLocked: false)
        prefs.setExpandedFolderPaths(["server-b"], serverID: serverB, hostID: nil, vaultID: "main", isLocked: false)

        XCTAssertEqual(prefs.load(serverID: serverA, hostID: nil, vaultID: "main", isLocked: false).expandedFolderPaths, ["docs"])
        XCTAssertEqual(prefs.load(serverID: serverA, hostID: "", vaultID: "main", isLocked: false).expandedFolderPaths, ["docs"])
        XCTAssertEqual(prefs.load(serverID: serverA, hostID: "host-a", vaultID: "main", isLocked: false).expandedFolderPaths, ["hub-a"])
        XCTAssertEqual(prefs.load(serverID: serverA, hostID: "host-b", vaultID: "main", isLocked: false).expandedFolderPaths, ["hub-b"])
        XCTAssertEqual(prefs.load(serverID: serverA, hostID: nil, vaultID: "secondary", isLocked: false).expandedFolderPaths, ["vault-2"])
        XCTAssertEqual(prefs.load(serverID: serverB, hostID: nil, vaultID: "main", isLocked: false).expandedFolderPaths, ["server-b"])

        // Case-insensitive serverID lookup
        XCTAssertEqual(
            prefs.load(serverID: serverA.uuidString.lowercased(), hostID: nil, vaultID: "main", isLocked: false).lastOpenedNotePath,
            "docs/a.md"
        )
    }

    // MARK: - Bounded LRU Capping

    func testLRUCappingEvictsLeastRecentlyUpdatedVault() {
        let prefs = makeStore(maxVaults: 3)
        let serverID = UUID()

        prefs.setLastOpenedNotePath("a.md", serverID: serverID, hostID: nil, vaultID: "v1", isLocked: false)
        prefs.setLastOpenedNotePath("b.md", serverID: serverID, hostID: nil, vaultID: "v2", isLocked: false)
        prefs.setLastOpenedNotePath("c.md", serverID: serverID, hostID: nil, vaultID: "v3", isLocked: false)
        XCTAssertEqual(prefs.persistedVaultCount, 3)

        // Touch v1 so v2 becomes the least-recently-used vault.
        prefs.setExpandedFolderPaths(["folder1"], serverID: serverID, hostID: nil, vaultID: "v1", isLocked: false)

        // Adding v4 should evict v2 while retaining v1, v3, and v4.
        prefs.setLastOpenedNotePath("d.md", serverID: serverID, hostID: nil, vaultID: "v4", isLocked: false)
        XCTAssertEqual(prefs.persistedVaultCount, 3)
        XCTAssertEqual(prefs.load(serverID: serverID, hostID: nil, vaultID: "v1", isLocked: false).lastOpenedNotePath, "a.md")
        XCTAssertEqual(prefs.load(serverID: serverID, hostID: nil, vaultID: "v1", isLocked: false).expandedFolderPaths, ["folder1"])
        XCTAssertNil(prefs.load(serverID: serverID, hostID: nil, vaultID: "v2", isLocked: false).lastOpenedNotePath)
        XCTAssertEqual(prefs.load(serverID: serverID, hostID: nil, vaultID: "v3", isLocked: false).lastOpenedNotePath, "c.md")
        XCTAssertEqual(prefs.load(serverID: serverID, hostID: nil, vaultID: "v4", isLocked: false).lastOpenedNotePath, "d.md")
    }

    func testDefaultMaxVaultCapIs64() {
        let prefs = makeStore()
        XCTAssertEqual(prefs.maxVaults, 64)
        let serverID = UUID()
        for i in 0..<70 {
            prefs.setLastOpenedNotePath("n\(i).md", serverID: serverID, hostID: nil, vaultID: "v\(i)", isLocked: false)
        }
        XCTAssertEqual(prefs.persistedVaultCount, 64)
        XCTAssertNil(prefs.load(serverID: serverID, hostID: nil, vaultID: "v0", isLocked: false).lastOpenedNotePath)
        XCTAssertNil(prefs.load(serverID: serverID, hostID: nil, vaultID: "v5", isLocked: false).lastOpenedNotePath)
        XCTAssertEqual(prefs.load(serverID: serverID, hostID: nil, vaultID: "v6", isLocked: false).lastOpenedNotePath, "n6.md")
        XCTAssertEqual(prefs.load(serverID: serverID, hostID: nil, vaultID: "v69", isLocked: false).lastOpenedNotePath, "n69.md")
    }

    // MARK: - Path Safety & Corruption Recovery

    func testSanitizesForbiddenPathsAndRecoversFromCorruptStorage() {
        let prefs = makeStore()
        let serverID = UUID()

        prefs.setExpandedFolderPaths(
            [".obsidian", ".obsidian/plugins", ".git", "../escape", "/abs/path", "valid/dir"],
            serverID: serverID,
            hostID: nil,
            vaultID: "v1",
            isLocked: false
        )
        prefs.setLastOpenedNotePath(".obsidian/workspace.json", serverID: serverID, hostID: nil, vaultID: "v1", isLocked: false)

        let state = prefs.load(serverID: serverID, hostID: nil, vaultID: "v1", isLocked: false)
        XCTAssertEqual(state.expandedFolderPaths, ["valid/dir"])
        XCTAssertNil(state.lastOpenedNotePath)

        // Corrupt storage gracefully falls back to empty.
        defaults.set(Data("{broken json".utf8), forKey: "test.notesTreePrefs.v1")
        XCTAssertEqual(prefs.load(serverID: serverID, hostID: nil, vaultID: "v1", isLocked: false), .empty)
        XCTAssertEqual(prefs.persistedVaultCount, 0)
    }

    // MARK: - Rename & Delete Path Remapping (Ready for CRUD)

    func testRemapsExpandedFoldersAndLastNoteOnFolderRenameWithoutTouchingSiblingPrefixes() {
        let prefs = makeStore()
        let serverID = UUID()
        prefs.save(
            NativeNotesVaultTreeState(
                expandedFolderPaths: ["Interview", "Interview/SystemDesign", "Interview2", "Notes"],
                lastOpenedNotePath: "Interview/SystemDesign/caching.md",
                showsTreeSidebar: true
            ),
            serverID: serverID,
            hostID: "h1",
            vaultID: "v1",
            isLocked: false
        )

        let remapped = prefs.remapPathsForRename(
            fromPath: "Interview",
            toPath: "Archive/Interview",
            serverID: serverID,
            hostID: "h1",
            vaultID: "v1",
            isLocked: false
        )
        XCTAssertEqual(
            remapped.expandedFolderPaths,
            ["Archive/Interview", "Archive/Interview/SystemDesign", "Interview2", "Notes"]
        )
        XCTAssertEqual(remapped.lastOpenedNotePath, "Archive/Interview/SystemDesign/caching.md")
        XCTAssertEqual(remapped.showsTreeSidebar, true)

        // Reload from storage to confirm persistence.
        let reloaded = prefs.load(serverID: serverID, hostID: "h1", vaultID: "v1", isLocked: false)
        XCTAssertEqual(reloaded, remapped)

        // Direct note rename also updates lastOpenedNotePath.
        let renamedNote = prefs.remapPathsForRename(
            fromPath: "Archive/Interview/SystemDesign/caching.md",
            toPath: "Archive/Interview/SystemDesign/redis-caching.md",
            serverID: serverID,
            hostID: "h1",
            vaultID: "v1",
            isLocked: false
        )
        XCTAssertEqual(renamedNote.lastOpenedNotePath, "Archive/Interview/SystemDesign/redis-caching.md")
    }

    func testRemovesDeletedFolderDescendantsAndLastNoteWithoutTouchingSiblingPrefixes() {
        let prefs = makeStore()
        let serverID = UUID()
        prefs.save(
            NativeNotesVaultTreeState(
                expandedFolderPaths: ["Interview", "Interview/SystemDesign", "Interview2", "Notes"],
                lastOpenedNotePath: "Interview/SystemDesign/caching.md",
                showsTreeSidebar: false
            ),
            serverID: serverID,
            hostID: nil,
            vaultID: "v1",
            isLocked: false
        )

        let pruned = prefs.removePathsUnderDeleted(
            "Interview",
            serverID: serverID,
            hostID: nil,
            vaultID: "v1",
            isLocked: false
        )
        XCTAssertEqual(pruned.expandedFolderPaths, ["Interview2", "Notes"])
        XCTAssertNil(pruned.lastOpenedNotePath)
        XCTAssertEqual(pruned.showsTreeSidebar, false)

        // Deleting a folder does NOT clear a lastOpenedNotePath under a sibling prefix.
        prefs.setLastOpenedNotePath("Interview2/guide.md", serverID: serverID, hostID: nil, vaultID: "v1", isLocked: false)
        let afterSecondDelete = prefs.removePathsUnderDeleted(
            "Interview",
            serverID: serverID,
            hostID: nil,
            vaultID: "v1",
            isLocked: false
        )
        XCTAssertEqual(afterSecondDelete.lastOpenedNotePath, "Interview2/guide.md")
    }

    // MARK: - Ancestor Helpers & Initial/Last Note Resolver

    func testAncestorFoldersHelper() {
        XCTAssertEqual(NativeNotesTreePathHelper.ancestorFolders(of: "a/b/c/note.md"), ["a", "a/b", "a/b/c"])
        XCTAssertEqual(NativeNotesTreePathHelper.ancestorFolders(of: "README.md"), [])
        XCTAssertEqual(NativeNotesTreePathHelper.ancestorFolders(of: ".obsidian/app.json"), [])
        XCTAssertEqual(NativeNotesTreePathHelper.ancestorFolders(of: "../outside.md"), [])
    }

    func testInitialNoteResolverRespectsPrecedenceExistenceAndOfflineSafety() {
        let entries = [
            NativeVaultTreeEntry(path: "projects", isDir: true),
            NativeVaultTreeEntry(path: "projects/spec.md", isDir: false),
            NativeVaultTreeEntry(path: "diagrams/arch.excalidraw.md", isDir: false),
        ]

        // 1. Explicit initialNotePath always wins.
        XCTAssertEqual(
            NativeNotesInitialNoteResolver.resolve(
                explicitInitialNotePath: "notes/search-hit.md",
                tabActiveNotePath: "projects/spec.md",
                persistedLastOpenedNotePath: "projects/spec.md",
                entries: entries,
                isOfflineMode: false
            ),
            .openExplicit("notes/search-hit.md")
        )

        // 2. Persisted lastOpenedNotePath reopens when still present in vault tree.
        XCTAssertEqual(
            NativeNotesInitialNoteResolver.resolve(
                explicitInitialNotePath: nil,
                persistedLastOpenedNotePath: "projects/spec.md",
                entries: entries,
                isOfflineMode: false
            ),
            .reopenRemembered("projects/spec.md")
        )

        // 3. WebView-only files (excalidraw/ink/pdf) do not auto-handoff on reopen.
        XCTAssertEqual(
            NativeNotesInitialNoteResolver.resolve(
                explicitInitialNotePath: nil,
                persistedLastOpenedNotePath: "diagrams/arch.excalidraw.md",
                entries: entries,
                isOfflineMode: false
            ),
            .none(clearStaleLastNote: false)
        )

        // 4. Missing file online (complete tree) clears stale last note.
        XCTAssertEqual(
            NativeNotesInitialNoteResolver.resolve(
                explicitInitialNotePath: nil,
                persistedLastOpenedNotePath: "projects/deleted.md",
                entries: entries,
                isOfflineMode: false,
                isTreeTruncated: false,
                hasTreeError: false
            ),
            .none(clearStaleLastNote: true)
        )

        // 5. Missing file while offline or truncated does NOT wipe persisted last note.
        XCTAssertEqual(
            NativeNotesInitialNoteResolver.resolve(
                explicitInitialNotePath: nil,
                persistedLastOpenedNotePath: "projects/deleted.md",
                entries: entries,
                isOfflineMode: true
            ),
            .none(clearStaleLastNote: false)
        )
        XCTAssertEqual(
            NativeNotesInitialNoteResolver.resolve(
                explicitInitialNotePath: nil,
                persistedLastOpenedNotePath: "projects/deleted.md",
                entries: entries,
                isOfflineMode: false,
                isTreeTruncated: true
            ),
            .none(clearStaleLastNote: false)
        )
    }

    // MARK: - Security & Privacy Invariants (App Lock & Lifecycle Wipes)

    func testAppLockHidesAndBlocksReadsAndWrites() {
        let prefs = makeStore()
        let serverID = UUID()

        prefs.setExpandedFolderPaths(["secret-folder"], serverID: serverID, hostID: nil, vaultID: "v1", isLocked: false)
        prefs.setLastOpenedNotePath("secret-folder/roadmap.md", serverID: serverID, hostID: nil, vaultID: "v1", isLocked: false)

        // While locked, load returns empty and mutations are strict no-ops.
        XCTAssertEqual(prefs.load(serverID: serverID, hostID: nil, vaultID: "v1", isLocked: true), .empty)

        prefs.setExpandedFolderPaths(["mutated-while-locked"], serverID: serverID, hostID: nil, vaultID: "v1", isLocked: true)
        prefs.setLastOpenedNotePath("mutated.md", serverID: serverID, hostID: nil, vaultID: "v1", isLocked: true)
        prefs.setShowsTreeSidebar(false, serverID: serverID, hostID: nil, vaultID: "v1", isLocked: true)
        XCTAssertEqual(
            prefs.remapPathsForRename(
                fromPath: "secret-folder",
                toPath: "public",
                serverID: serverID,
                hostID: nil,
                vaultID: "v1",
                isLocked: true
            ),
            .empty
        )
        XCTAssertEqual(
            prefs.removePathsUnderDeleted(
                "secret-folder",
                serverID: serverID,
                hostID: nil,
                vaultID: "v1",
                isLocked: true
            ),
            .empty
        )

        // Once unlocked, original values are intact and unaffected by locked writes.
        let unlocked = prefs.load(serverID: serverID, hostID: nil, vaultID: "v1", isLocked: false)
        XCTAssertEqual(unlocked.expandedFolderPaths, ["secret-folder"])
        XCTAssertEqual(unlocked.lastOpenedNotePath, "secret-folder/roadmap.md")
        XCTAssertNil(unlocked.showsTreeSidebar)
    }

    func testWipeServerAndWipeAllImmediatelyClearPersistedPaths() {
        let prefs = makeStore()
        let serverA = UUID()
        let serverB = UUID()

        prefs.setExpandedFolderPaths(["a1"], serverID: serverA, hostID: nil, vaultID: "v1", isLocked: false)
        prefs.setLastOpenedNotePath("a1/secret.md", serverID: serverA, hostID: nil, vaultID: "v1", isLocked: false)
        prefs.setExpandedFolderPaths(["a2"], serverID: serverA, hostID: "hub-host-1", vaultID: "v2", isLocked: false)
        prefs.setExpandedFolderPaths(["b1"], serverID: serverB, hostID: nil, vaultID: "v1", isLocked: false)
        prefs.setLastOpenedNotePath("b1/keep.md", serverID: serverB, hostID: nil, vaultID: "v1", isLocked: false)
        XCTAssertEqual(prefs.persistedVaultCount, 3)

        // Logout / server delete / origin change on server A wipes ALL vaults & Hub hosts for server A only.
        prefs.wipeServer(serverID: serverA)
        XCTAssertEqual(prefs.persistedVaultCount, 1)
        XCTAssertEqual(prefs.load(serverID: serverA, hostID: nil, vaultID: "v1", isLocked: false), .empty)
        XCTAssertEqual(prefs.load(serverID: serverA, hostID: "hub-host-1", vaultID: "v2", isLocked: false), .empty)
        XCTAssertEqual(prefs.load(serverID: serverB, hostID: nil, vaultID: "v1", isLocked: false).lastOpenedNotePath, "b1/keep.md")

        // Full sign-out / last server deleted wipes everything and clears the UserDefaults key.
        prefs.wipeAll()
        XCTAssertEqual(prefs.persistedVaultCount, 0)
        XCTAssertNil(defaults.object(forKey: "test.notesTreePrefs.v1"))
        XCTAssertEqual(prefs.load(serverID: serverB, hostID: nil, vaultID: "v1", isLocked: false), .empty)
    }

    // MARK: - iPad / Mac Tab ScrollState Continuity

    func testTabScrollStateTracksActiveNotePathAndShowsNotesSidebar() {
        var tabState = MacSessionTabState()
        let notesTab = FastPathTargetSelection.notesVault(
            vaultID: "v1",
            hostID: "h1",
            name: "Work",
            initialNotePath: nil
        )
        let chatTab = FastPathTargetSelection.plannerChat(
            chatID: "c1",
            hostID: "h1",
            title: "Planner",
            workspaceName: nil
        )

        tabState.openPermanent(notesTab)
        tabState.updateActiveNotePath("projects/spec.md", for: notesTab.id)
        tabState.updateNotesSidebarVisible(false, for: notesTab.id)

        // Switching tabs preserves activeNotePath and showsNotesSidebar.
        tabState.openPermanent(chatTab)
        tabState.selectTab(id: notesTab.id)
        XCTAssertEqual(tabState.tab(id: notesTab.id)?.scrollState.activeNotePath, "projects/spec.md")
        XCTAssertEqual(tabState.tab(id: notesTab.id)?.scrollState.showsNotesSidebar, false)
        XCTAssertEqual(
            tabState.tab(id: notesTab.id)?.effectiveFullWebHashRoute,
            FastPathRouteBuilder.notesDocumentHash(vaultID: "v1", notePath: "projects/spec.md", hostID: "h1")
        )

        // App Lock wipes tab scroll state immediately.
        tabState.setLocked(true)
        XCTAssertTrue(tabState.tabs.isEmpty)
    }
}
