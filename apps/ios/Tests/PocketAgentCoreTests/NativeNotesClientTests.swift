import XCTest
@testable import PocketAgentCore

final class NativeNotesClientTests: XCTestCase {
    private var tempRoot: URL!
    private var defaultsSuiteName: String!
    private var defaults: UserDefaults!

    override func setUpWithError() throws {
        tempRoot = FileManager.default.temporaryDirectory
            .appendingPathComponent("pa-native-notes-tests-\(UUID().uuidString)", isDirectory: true)
        defaultsSuiteName = "com.shifamily.pocketagent.tests.nativeNotes.\(UUID().uuidString)"
        defaults = UserDefaults(suiteName: defaultsSuiteName)
    }

    override func tearDownWithError() throws {
        if let tempRoot {
            try? FileManager.default.removeItem(at: tempRoot)
        }
        if let defaultsSuiteName {
            defaults?.removePersistentDomain(forName: defaultsSuiteName)
        }
    }

    // MARK: - Vault Tree Builder & `.obsidian/` Exclusion

    func testVaultTreeBuilderExcludesObsidianGitAndSortsFoldersPinnedFiles() {
        let entries: [NativeVaultTreeEntry] = [
            NativeVaultTreeEntry(path: ".obsidian/app.json", isDir: false),
            NativeVaultTreeEntry(path: ".obsidian/plugins/foo/data.json", isDir: false),
            NativeVaultTreeEntry(path: ".git/config", isDir: false),
            NativeVaultTreeEntry(path: "../escape.md", isDir: false),
            NativeVaultTreeEntry(path: "zeta.md", isDir: false),
            NativeVaultTreeEntry(path: "alpha.md", isDir: false, pinned: true),
            NativeVaultTreeEntry(path: "curriculum/01-intro.md", isDir: false),
            NativeVaultTreeEntry(path: "curriculum/02-attention.md", isDir: false),
            NativeVaultTreeEntry(path: "daily/2026-12-26.md", isDir: false),
        ]

        let tree = NativeVaultTreeBuilder.buildTree(from: entries)
        XCTAssertEqual(tree.map(\.name), ["curriculum", "daily", "alpha.md", "zeta.md"])
        XCTAssertTrue(tree[0].isDir)
        XCTAssertTrue(tree[1].isDir)
        XCTAssertFalse(tree[2].isDir)
        XCTAssertEqual(tree[2].entry?.pinned, true)
        XCTAssertEqual(tree[0].children.map(\.path), ["curriculum/01-intro.md", "curriculum/02-attention.md"])

        // Strictly verify `.obsidian/` and `.git/` are refused at path policy and request builder levels.
        XCTAssertTrue(NativeNotesPathPolicy.isForbiddenSystemPath(".obsidian/app.json"))
        XCTAssertTrue(NativeNotesPathPolicy.isForbiddenSystemPath("sub/.obsidian/workspace.json"))
        XCTAssertTrue(NativeNotesPathPolicy.isForbiddenSystemPath(".git/HEAD"))
        XCTAssertTrue(NativeNotesPathPolicy.isForbiddenSystemPath("../outside.md"))
        XCTAssertNil(NativeNotesRequestBuilder.readNoteRequest(
            baseURLString: "https://example.com",
            hostID: nil,
            vaultID: "v1",
            path: ".obsidian/app.json",
            cookieHeader: "pocketagent_sid=abc"
        ))
        XCTAssertNil(NativeNotesRequestBuilder.toggleTaskRequest(
            baseURLString: "https://example.com",
            hostID: nil,
            vaultID: "v1",
            path: ".obsidian/daily-notes.md",
            line: 1,
            baseVersion: "1234567890abcdef",
            cookieHeader: "pocketagent_sid=abc"
        ))
    }

    // MARK: - Obsidian Shortest-Unique-Path Wikilink Resolution

    func testWikilinkResolutionShortestUniquePathTieBreakingAndAliases() {
        let entries: [NativeVaultTreeEntry] = [
            NativeVaultTreeEntry(path: "index.md", isDir: false),
            NativeVaultTreeEntry(path: "ml/index.md", isDir: false),
            NativeVaultTreeEntry(path: "ml/transformers/attention.md", isDir: false),
            NativeVaultTreeEntry(path: "ml/transformers/index.md", isDir: false),
            NativeVaultTreeEntry(path: "systems/attention.md", isDir: false),
            NativeVaultTreeEntry(path: "assets/diagram.png", isDir: false),
            NativeVaultTreeEntry(path: ".obsidian/secret.md", isDir: false),
        ]
        let aliases: [String: [String]] = [
            "ml/transformers/attention.md": ["Self-Attention", "Scaled Dot-Product"],
        ]

        // 1. Same-note heading link `[[#Key Equations]]`
        let sameNote = NativeWikilinkResolver.resolve(
            inner: "#Key Equations",
            entries: entries,
            sourcePath: "ml/transformers/attention.md"
        )
        XCTAssertEqual(
            sameNote,
            .resolved(
                path: "ml/transformers/attention.md",
                isMarkdown: true,
                isImage: false,
                heading: "Key Equations",
                blockRef: nil,
                displayText: "#Key Equations"
            )
        )

        // 2a. Exact vault-root path match (`index.md`) has rank 0 and beats nested `ml/transformers/index.md`
        let rootIndex = NativeWikilinkResolver.resolve(
            inner: "index",
            entries: entries,
            sourcePath: "ml/transformers/attention.md"
        )
        if case .resolved(let path, _, _, _, _, _) = rootIndex {
            XCTAssertEqual(path, "index.md")
        } else {
            XCTFail("Expected exact root index.md, got \(rootIndex)")
        }

        // 2b. Basename tie-breaking (no root match) prefers same folder (`ml/transformers/attention.md`) over `systems/attention.md`
        let sameFolderAttention = NativeWikilinkResolver.resolve(
            inner: "attention",
            entries: entries,
            sourcePath: "ml/transformers/index.md"
        )
        if case .resolved(let path, _, _, _, _, _) = sameFolderAttention {
            XCTAssertEqual(path, "ml/transformers/attention.md")
        } else {
            XCTFail("Expected resolved same-folder ml/transformers/attention.md, got \(sameFolderAttention)")
        }

        // 3. Explicit path suffix `systems/attention` with table-escaped alias `\|`
        let suffixMatch = NativeWikilinkResolver.resolve(
            inner: "systems/attention#Overview\\|Sys Attention",
            entries: entries,
            sourcePath: "ml/transformers/attention.md"
        )
        XCTAssertEqual(
            suffixMatch,
            .resolved(
                path: "systems/attention.md",
                isMarkdown: true,
                isImage: false,
                heading: "Overview",
                blockRef: nil,
                displayText: "Sys Attention"
            )
        )

        // 4. Frontmatter alias resolution
        let aliasMatch = NativeWikilinkResolver.resolve(
            inner: "Self-Attention",
            entries: entries,
            sourcePath: "index.md",
            aliasesByPath: aliases
        )
        if case .resolved(let path, _, _, _, _, _) = aliasMatch {
            XCTAssertEqual(path, "ml/transformers/attention.md")
        } else {
            XCTFail("Expected alias match to ml/transformers/attention.md")
        }

        // 5. Image asset resolution
        let imageMatch = NativeWikilinkResolver.resolve(
            inner: "diagram.png",
            entries: entries,
            sourcePath: "index.md"
        )
        if case .resolved(let path, let isMd, let isImg, _, _, _) = imageMatch {
            XCTAssertEqual(path, "assets/diagram.png")
            XCTAssertFalse(isMd)
            XCTAssertTrue(isImg)
        } else {
            XCTFail("Expected image asset resolution")
        }

        // 6. Never resolves `.obsidian/` targets
        let blocked = NativeWikilinkResolver.resolve(
            inner: ".obsidian/secret",
            entries: entries,
            sourcePath: "index.md"
        )
        if case .unresolved = blocked {
            // Expected
        } else {
            XCTFail("Expected .obsidian target to be unresolved, got \(blocked)")
        }
    }

    // MARK: - Rich Markdown Parser (Tables, Callouts, Code Cards, Exact 1-Based Checklist Lines)

    func testRichMarkdownParserExtractsFrontmatterTablesCalloutsCodeAndExactTaskLines() {
        let md = """
        ---
        title: Attention Notes
        tags: [ml, transformers]
        mastery: 2
        ---
        # Core Mechanics

        Read [[Self-Attention|Attention]] and tag #deep-learning.

        > [!tip]- Quick Insight
        > Softmax scales by sqrt(d_k).

        | Model | Complexity |
        | :--- | ---: |
        | Transformer | O(n^2) |

        ```swift
        // - [ ] Not a real checklist inside code fence
        let x = 1
        ```

        - [ ] Implement scaled dot-product
        - [x] Verify causal mask
        """

        let parsed = NativeNoteMarkdownParser.parse(md)
        XCTAssertEqual(parsed.frontmatter.title, "Attention Notes")
        XCTAssertEqual(parsed.frontmatter.tags, ["ml", "transformers"])
        XCTAssertEqual(parsed.frontmatter.mastery, 2)

        // Verify heading
        XCTAssertTrue(parsed.blocks.contains(.heading(level: 1, text: "Core Mechanics", anchorSlug: "core-mechanics")))

        // Verify callout
        XCTAssertTrue(parsed.blocks.contains(.callout(
            kind: "tip",
            title: "Quick Insight",
            foldable: true,
            initiallyCollapsed: true,
            bodyLines: ["Softmax scales by sqrt(d_k)."]
        )))

        // Verify table with alignments
        let hasTable = parsed.blocks.contains { block in
            if case .table(let headers, let alignments, let rows) = block {
                return headers.count == 2 && alignments == [.leading, .trailing] && rows.count == 1
            }
            return false
        }
        XCTAssertTrue(hasTable, "Expected parsed GFM pipe table")

        // Verify code fence preserved and checklist inside code fence was NOT treated as a task
        let checklistLines: [(Int, Bool)] = parsed.blocks.compactMap { block in
            if case .checklistItem(let line, _, let checked, _, _) = block {
                return (line, checked)
            }
            return nil
        }
        // Line numbers in `md`:
        // 1:---, 2:title, 3:tags, 4:mastery, 5:---, 6:# Core, 7:"", 8:Read..., 9:"",
        // 10:> [!tip], 11:> Softmax, 12:"", 13:| Model, 14:| :---, 15:| Trans, 16:"",
        // 17:```swift, 18:// - [ ]..., 19:let x = 1, 20:```, 21:"",
        // 22:- [ ] Implement, 23:- [x] Verify
        XCTAssertEqual(checklistLines.count, 2)
        XCTAssertEqual(checklistLines[0].0, 22)
        XCTAssertEqual(checklistLines[0].1, false)
        XCTAssertEqual(checklistLines[1].0, 23)
        XCTAssertEqual(checklistLines[1].1, true)

        // Verify splice updates exact line preserving all other lines
        let spliced = NativeNoteMarkdownParser.spliceChecklistStatus(in: md, line: 22, statusChar: "x")
        let reparsed = NativeNoteMarkdownParser.parse(spliced)
        let reparsedLines: [(Int, Bool)] = reparsed.blocks.compactMap { block in
            if case .checklistItem(let line, _, let checked, _, _) = block { return (line, checked) }
            return nil
        }
        XCTAssertEqual(reparsedLines[0].1, true)
        XCTAssertEqual(reparsedLines[1].1, true)
    }

    // MARK: - Checklist baseVersion 409 Conflict Auto-Reload & Quick Append Offline Queue Handoff

    @MainActor
    func testChecklistToggleSuccessAnd409ConflictReloadsLatestNote() async throws {
        let profile = try ServerProfile(name: "Local", urlString: "https://pa.example.com", kind: .standalone)
        let cache = OfflineNotesCache(rootDirectoryURL: tempRoot, defaults: defaults)
        // Toggle OFF by default — verify ZERO disk cache writes occur.
        XCTAssertFalse(cache.isEnabled)

        let fakeService = FakeNativeNotesService()
        fakeService.treeSnapshot = NativeVaultTreeSnapshot(
            vault: NativeNoteVault(vaultID: "v1", name: "Notes"),
            entries: [NativeVaultTreeEntry(path: "tasks.md", isDir: false)]
        )
        fakeService.noteResponses = [
            NativeNoteDocument(
                vaultID: "v1",
                vaultName: "Notes",
                path: "tasks.md",
                content: "# Tasks\n- [ ] Ship PA-396\n",
                version: "1111111111111111"
            ),
            // Reloaded note returned after 409 conflict
            NativeNoteDocument(
                vaultID: "v1",
                vaultName: "Notes",
                path: "tasks.md",
                content: "# Tasks\n- [ ] Ship PA-396\n- [ ] Added on desktop\n",
                version: "3333333333333333"
            ),
        ]
        fakeService.toggleOutcomes = [
            .toggled(line: 2, checked: true, statusChar: "x", newVersion: "2222222222222222", recurrenceCreated: false),
            .versionConflict(currentVersion: "3333333333333333", actorLabel: "desktop", message: "Stale baseVersion"),
        ]

        let store = NativeNotesBrowserStore(service: fakeService, offlineCache: cache)
        await store.openVault(profile: profile, vaultID: "v1", vaultName: "Notes", hostID: nil, initialNotePath: "tasks.md")
        XCTAssertEqual(store.activeDocument?.version, "1111111111111111")
        XCTAssertFalse(FileManager.default.fileExists(atPath: tempRoot.path), "Disk cache must stay empty when opt-in toggle is OFF")

        // 1. Successful toggle sends baseVersion 1111... and updates version + markdown locally
        let ok = await store.toggleCheckbox(line: 2, profile: profile)
        if case .toggled(let line, let checked, _, let ver, _) = ok {
            XCTAssertEqual(line, 2)
            XCTAssertTrue(checked)
            XCTAssertEqual(ver, "2222222222222222")
        } else {
            XCTFail("Expected .toggled outcome, got \(ok)")
        }
        XCTAssertEqual(fakeService.lastToggleBaseVersion, "1111111111111111")
        XCTAssertEqual(store.activeDocument?.version, "2222222222222222")
        XCTAssertTrue(store.activeDocument?.content.contains("- [x] Ship PA-396") == true)

        // 2. Second toggle hits HTTP 409 conflict -> displays conflict banner & reloads fresh 3333... version
        let conflict = await store.toggleCheckbox(line: 2, profile: profile)
        if case .versionConflict = conflict {
            // Expected
        } else {
            XCTFail("Expected .versionConflict, got \(conflict)")
        }
        XCTAssertEqual(fakeService.lastToggleBaseVersion, "2222222222222222")
        XCTAssertNotNil(store.conflictBannerMessage)
        XCTAssertEqual(store.activeDocument?.version, "3333333333333333")
        XCTAssertTrue(store.activeDocument?.content.contains("Added on desktop") == true)
    }

    @MainActor
    func testQuickAppendOnlineAndOfflineCaptureQueueHandoffAndOptInCache() async throws {
        let profile = try ServerProfile(name: "Hub", urlString: "https://hub.example.com", kind: .hub)
        let cache = OfflineNotesCache(rootDirectoryURL: tempRoot.appendingPathComponent("cache", isDirectory: true), defaults: defaults)
        cache.setEnabled(true)

        let paths = AppGroupPaths(rootURL: tempRoot.appendingPathComponent("queue", isDirectory: true))
        let captureQueue = OfflineCaptureQueueStore(paths: paths)

        let fakeService = FakeNativeNotesService()
        fakeService.treeSnapshot = NativeVaultTreeSnapshot(
            vault: NativeNoteVault(vaultID: "v1", name: "Wiki", hostID: "dev01"),
            entries: [NativeVaultTreeEntry(path: "notes/guide.md", isDir: false)]
        )
        fakeService.noteResponses = [
            NativeNoteDocument(
                vaultID: "v1",
                vaultName: "Wiki",
                hostID: "dev01",
                path: "notes/guide.md",
                content: "# Guide\nHello world\n",
                version: "aaaaaaaaaaaaaaaa"
            ),
        ]
        fakeService.captureOutcome = .savedOnline(path: "daily/2026-12-26.md", version: "bbbbbbbbbbbbbbbb", created: false)

        let store = NativeNotesBrowserStore(service: fakeService, offlineCache: cache)
        await store.openVault(profile: profile, vaultID: "v1", vaultName: "Wiki", hostID: "dev01", initialNotePath: "notes/guide.md")

        // Opt-in cache IS enabled -> opened note persisted into OfflineNotesCache.
        XCTAssertEqual(cache.notes(forServerID: profile.id.uuidString).count, 1)

        // Online quick append hits `POST /capture`
        let onlineRes = await store.appendQuickNote(
            text: "Follow up on benchmarks",
            profile: profile,
            captureQueue: captureQueue,
            isOnline: true
        )
        XCTAssertEqual(onlineRes, .savedOnline(path: "daily/2026-12-26.md", version: "bbbbbbbbbbbbbbbb", created: false))
        XCTAssertTrue(fakeService.capturedTexts.last?.contains("Follow up on benchmarks") == true)
        XCTAssertTrue(captureQueue.allItems().isEmpty)

        // Offline quick append hands off seamlessly into OfflineCaptureQueueStore
        let offlineRes = await store.appendQuickNote(
            text: "Captured on airplane",
            profile: profile,
            captureQueue: captureQueue,
            isOnline: false
        )
        if case .queuedOffline = offlineRes {
            // Expected
        } else {
            XCTFail("Expected .queuedOffline, got \(offlineRes)")
        }
        XCTAssertEqual(captureQueue.allItems().count, 1)
        XCTAssertTrue(captureQueue.allItems().first?.text.contains("Captured on airplane") == true)
        XCTAssertEqual(captureQueue.allItems().first?.vaultID, "v1")
        XCTAssertEqual(captureQueue.allItems().first?.hostID, "dev01")

        // Offline fallback opens cached vault tree & cached note seamlessly when offline
        let offlineStore = NativeNotesBrowserStore(service: fakeService, offlineCache: cache)
        await offlineStore.openVault(
            profile: profile,
            vaultID: "v1",
            vaultName: "Wiki",
            hostID: "dev01",
            initialNotePath: "notes/guide.md",
            isOnline: false
        )
        XCTAssertTrue(offlineStore.isOfflineMode)
        XCTAssertEqual(offlineStore.activeDocument?.path, "notes/guide.md")
        XCTAssertEqual(offlineStore.activeDocument?.isOfflineFallback, true)
        XCTAssertEqual(offlineStore.treeNodes.first?.name, "notes")
    }

    // MARK: - App Lock, Logout, Server Switch & Delete Immediate Memory Wipe

    @MainActor
    func testAppLockLogoutAndServerSwitchImmediatelyWipeMemoryAndRefuseActivity() async throws {
        let profile = try ServerProfile(name: "Local", urlString: "https://pa.example.com", kind: .standalone)
        let cache = OfflineNotesCache(rootDirectoryURL: tempRoot, defaults: defaults)
        let fakeService = FakeNativeNotesService()
        fakeService.treeSnapshot = NativeVaultTreeSnapshot(
            vault: NativeNoteVault(vaultID: "v1", name: "Private"),
            entries: [NativeVaultTreeEntry(path: "secret-note.md", isDir: false)]
        )
        fakeService.noteResponses = [
            NativeNoteDocument(
                vaultID: "v1",
                vaultName: "Private",
                path: "secret-note.md",
                content: "# Private\n- [ ] Confidential task\n",
                version: "1111111111111111"
            ),
        ]

        let store = NativeNotesBrowserStore(service: fakeService, offlineCache: cache)
        await store.openVault(profile: profile, vaultID: "v1", vaultName: "Private", hostID: nil, initialNotePath: "secret-note.md")
        store.quickAppendDraft = "Unsent secret draft"
        store.searchQuery = "secret"
        XCTAssertNotNil(store.activeDocument)
        XCTAssertFalse(store.entries.isEmpty)

        // App Lock engages -> immediate complete memory wipe + refusal of toggles/reads
        store.setLocked(true)
        XCTAssertNil(store.activeDocument)
        XCTAssertNil(store.activeVault)
        XCTAssertTrue(store.entries.isEmpty)
        XCTAssertTrue(store.treeNodes.isEmpty)
        XCTAssertEqual(store.quickAppendDraft, "")
        XCTAssertEqual(store.searchQuery, "")
        XCTAssertTrue(store.localFilteredResults.isEmpty)

        // Opening vault while locked is strictly ignored
        await store.openVault(profile: profile, vaultID: "v1", vaultName: "Private", hostID: nil, initialNotePath: "secret-note.md")
        XCTAssertNil(store.activeDocument)
        XCTAssertNil(store.activeVault)

        // Unlock -> reload -> logout wipes immediately
        store.setLocked(false)
        fakeService.noteResponses = [
            NativeNoteDocument(vaultID: "v1", path: "secret-note.md", content: "# Private", version: "1111111111111111"),
        ]
        await store.openVault(profile: profile, vaultID: "v1", vaultName: "Private", hostID: nil, initialNotePath: "secret-note.md")
        XCTAssertNotNil(store.activeDocument)

        store.setAuthenticated(false)
        XCTAssertNil(store.activeDocument)
        XCTAssertTrue(store.entries.isEmpty)

        // Server switch & delete wipes immediately
        store.setAuthenticated(true)
        fakeService.noteResponses = [
            NativeNoteDocument(vaultID: "v1", path: "secret-note.md", content: "# Private", version: "1111111111111111"),
        ]
        await store.openVault(profile: profile, vaultID: "v1", vaultName: "Private", hostID: nil, initialNotePath: "secret-note.md")
        store.handleServerSwitched()
        XCTAssertNil(store.activeDocument)
        XCTAssertNil(store.activeVault)
    }

    func testRequestBuildersGenerateHubAndStandaloneEndpoints() throws {
        let hubTree = try XCTUnwrap(NativeNotesRequestBuilder.vaultTreeRequest(
            baseURLString: "https://hub.example.com",
            hostID: "dev01",
            vaultID: "vault-ml",
            cookieHeader: "pocketagent_hub_sid=abc"
        ))
        XCTAssertEqual(hubTree.url?.absoluteString, "https://hub.example.com/h/dev01/api/notes/vaults/vault-ml/tree")

        let hubNote = try XCTUnwrap(NativeNotesRequestBuilder.readNoteRequest(
            baseURLString: "https://hub.example.com",
            hostID: "dev01",
            vaultID: "vault-ml",
            path: "curriculum/01-intro.md",
            cookieHeader: "pocketagent_hub_sid=abc"
        ))
        XCTAssertEqual(
            hubNote.url?.absoluteString,
            "https://hub.example.com/h/dev01/api/notes/vaults/vault-ml/note?path=curriculum/01-intro.md"
        )

        let captureReq = try XCTUnwrap(NativeNotesRequestBuilder.captureRequest(
            baseURLString: "https://pa.example.com",
            hostID: nil,
            vaultID: "vault-1",
            target: "daily",
            text: "- Quick thought",
            captureID: "cap-12345678",
            cookieHeader: "pocketagent_sid=xyz"
        ))
        XCTAssertEqual(captureReq.httpMethod, "POST")
        XCTAssertEqual(captureReq.url?.absoluteString, "https://pa.example.com/api/notes/vaults/vault-1/capture")

        // Verify AppLockPolicy helpers & FastPathTargetSelection.notesVault routing
        XCTAssertTrue(AppLockPolicy.allowsNativeNotesPresentation(isLocked: false))
        XCTAssertFalse(AppLockPolicy.allowsNativeNotesPresentation(isLocked: true))
        XCTAssertTrue(AppLockPolicy.allowsNativeNotesNetworkActivity(isLocked: false))
        XCTAssertFalse(AppLockPolicy.allowsNativeNotesNetworkActivity(isLocked: true))
        XCTAssertTrue(AppLockPolicy.allowsFlashcardStudyPresentation(isLocked: false))
        XCTAssertFalse(AppLockPolicy.allowsFlashcardStudyPresentation(isLocked: true))

        let vaultTarget = FastPathTargetSelection.notesVault(
            vaultID: "v-ml",
            hostID: "dev01",
            name: "ML Wiki",
            initialNotePath: "curriculum/01-intro.md"
        )
        XCTAssertTrue(vaultTarget.isNotesVault)
        XCTAssertEqual(vaultTarget.fullWebHashRoute, "#/h/dev01/notes/v-ml/curriculum/01-intro.md")
    }
}

// MARK: - Test Double

private final class FakeNativeNotesService: NativeNotesService, @unchecked Sendable {
    var treeSnapshot = NativeVaultTreeSnapshot(
        vault: NativeNoteVault(vaultID: "v1", name: "Vault"),
        entries: []
    )
    var noteResponses: [NativeNoteDocument] = []
    var toggleOutcomes: [NativeTaskToggleOutcome] = []
    var captureOutcome: NativeQuickAppendOutcome = .savedOnline(path: "daily/today.md", version: "11111111", created: false)
    var lastToggleBaseVersion: String?
    var capturedTexts: [String] = []

    func fetchVaults(profile: ServerProfile, hostID: String?) async throws -> [NativeNoteVault] {
        [treeSnapshot.vault]
    }

    func fetchVaultTree(profile: ServerProfile, vaultID: String, hostID: String?) async throws -> NativeVaultTreeSnapshot {
        treeSnapshot
    }

    func readNote(profile: ServerProfile, vaultID: String, vaultName: String?, path: String, hostID: String?) async throws -> NativeNoteDocument {
        if !noteResponses.isEmpty {
            return noteResponses.removeFirst()
        }
        return NativeNoteDocument(vaultID: vaultID, vaultName: vaultName, hostID: hostID, path: path, content: "# \(path)", version: "00000000")
    }

    func toggleTask(profile: ServerProfile, vaultID: String, path: String, line: Int, baseVersion: String, hostID: String?) async -> NativeTaskToggleOutcome {
        lastToggleBaseVersion = baseVersion
        if !toggleOutcomes.isEmpty {
            return toggleOutcomes.removeFirst()
        }
        return .toggled(line: line, checked: true, statusChar: "x", newVersion: "9999999999999999", recurrenceCreated: false)
    }

    func captureQuickBullet(
        profile: ServerProfile,
        vaultID: String,
        text: String,
        captureID: String,
        attachmentIDs: [String]?,
        hostID: String?
    ) async -> NativeQuickAppendOutcome {
        capturedTexts.append(text)
        return captureOutcome
    }

    func searchNotes(profile: ServerProfile, vaultID: String, query: String, hostID: String?) async throws -> [NativeNoteSearchResult] {
        []
    }
}
