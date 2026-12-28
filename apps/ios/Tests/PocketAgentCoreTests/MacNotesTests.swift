import Foundation
@testable import PocketAgentCore
import XCTest

// MARK: - Deterministic In-Memory Stubs (Zero Network)

private final class StubMacNotesService: NativeNotesService, @unchecked Sendable {
    private let lock = NSLock()
    var treeResult: Result<NativeVaultTreeSnapshot, Error> = .failure(NativeNotesError.offline("offline"))
    var noteResults: [String: Result<NativeNoteDocument, Error>] = [:]
    var toggleOutcome: NativeTaskToggleOutcome = .versionConflict(
        currentVersion: "sha256-new-version-9999",
        actorLabel: "Obsidian Sync",
        message: "Note changed"
    )
    var searchResults: [NativeNoteSearchResult] = []
    var captureOutcome: NativeQuickAppendOutcome = .savedOnline(
        path: "daily/2026-12-27.md",
        version: "sha256-daily-v2",
        created: false
    )
    var readCalls: [String] = []

    func fetchVaults(
        profile: ServerProfile,
        hostID: String?
    ) async throws -> [NativeNoteVault] {
        []
    }

    func fetchVaultTree(
        profile: ServerProfile,
        vaultID: String,
        hostID: String?
    ) async throws -> NativeVaultTreeSnapshot {
        try lock.withLock { treeResult }.get()
    }

    func readNote(
        profile: ServerProfile,
        vaultID: String,
        vaultName: String?,
        path: String,
        hostID: String?
    ) async throws -> NativeNoteDocument {
        lock.withLock {
            readCalls.append(path)
        }
        let result = lock.withLock { noteResults[path] }
        if let result {
            return try result.get()
        }
        throw NativeNotesError.offline("not found")
    }

    func toggleTask(
        profile: ServerProfile,
        vaultID: String,
        path: String,
        line: Int,
        baseVersion: String,
        hostID: String?
    ) async -> NativeTaskToggleOutcome {
        lock.withLock { toggleOutcome }
    }

    func captureQuickBullet(
        profile: ServerProfile,
        vaultID: String,
        text: String,
        captureID: String,
        attachmentIDs: [String]?,
        hostID: String?
    ) async -> NativeQuickAppendOutcome {
        lock.withLock { captureOutcome }
    }

    func searchNotes(
        profile: ServerProfile,
        vaultID: String,
        query: String,
        hostID: String?
    ) async throws -> [NativeNoteSearchResult] {
        lock.withLock { searchResults }
    }
}

private final class StubMacNoteEditorService: NativeNoteEditorService, @unchecked Sendable {
    private let lock = NSLock()
    var saveOutcomes: [NativeNoteSaveOutcome] = []
    var latestNote: NativeNoteDocument?
    var savedCalls: [(path: String, content: String, baseVersion: String)] = []

    func saveNote(
        profile: ServerProfile,
        vaultID: String,
        path: String,
        content: String,
        baseVersion: String,
        hostID: String?
    ) async -> NativeNoteSaveOutcome {
        lock.withLock {
            savedCalls.append((path, content, baseVersion))
            if saveOutcomes.isEmpty {
                return .failed("no outcome configured")
            }
            return saveOutcomes.removeFirst()
        }
    }

    func fetchLatestNote(
        profile: ServerProfile,
        vaultID: String,
        vaultName: String?,
        path: String,
        hostID: String?
    ) async throws -> NativeNoteDocument {
        if let latest = lock.withLock({ latestNote }) {
            return latest
        }
        throw NativeNotesError.offline("unavailable")
    }
}

private final class StubMacAnnotationsService: NativeAnnotationsService, @unchecked Sendable {
    private let lock = NSLock()
    var listResult: Result<NativeNoteAnnotationsList, Error> = .success(
        NativeNoteAnnotationsList(path: "plan.md", annotations: [], version: nil, state: .ok)
    )
    var createCalls = 0
    var updateCalls = 0
    var deleteCalls = 0

    func listAnnotations(
        profile: ServerProfile,
        vaultID: String,
        path: String,
        hostID: String?
    ) async throws -> NativeNoteAnnotationsList {
        try lock.withLock { listResult }.get()
    }

    func createAnnotation(
        profile: ServerProfile,
        vaultID: String,
        path: String,
        baseVersion: String?,
        draft: NativeAnnotationDraft,
        hostID: String?
    ) async -> NativeAnnotationActionOutcome {
        lock.withLock { createCalls += 1 }
        let ann = NativeNoteAnnotation(
            id: "ann-1",
            kind: draft.kind,
            color: draft.color,
            body: draft.body,
            quote: NativeNoteAnnotationQuote(exact: draft.quoteExact)
        )
        return .saved(annotation: ann, version: "ann-ver-0001")
    }

    func updateAnnotation(
        profile: ServerProfile,
        vaultID: String,
        annotationID: String,
        path: String,
        baseVersion: String,
        draft: NativeAnnotationDraft,
        hostID: String?
    ) async -> NativeAnnotationActionOutcome {
        lock.withLock { updateCalls += 1 }
        let ann = NativeNoteAnnotation(
            id: annotationID,
            kind: draft.kind,
            color: draft.color,
            body: draft.body,
            quote: NativeNoteAnnotationQuote(exact: draft.quoteExact)
        )
        return .saved(annotation: ann, version: "ann-ver-0002")
    }

    func deleteAnnotation(
        profile: ServerProfile,
        vaultID: String,
        annotationID: String,
        path: String,
        baseVersion: String,
        hostID: String?
    ) async -> NativeAnnotationActionOutcome {
        lock.withLock { deleteCalls += 1 }
        return .deleted(id: annotationID, version: "ann-ver-0003")
    }
}

// MARK: - Tests

final class MacNotesTests: XCTestCase {
    private func makeProfile(kind: ServerKind = .hub) -> ServerProfile {
        try! ServerProfile(
            id: UUID(),
            name: "Test Hub",
            urlString: "https://hub.example.com",
            kind: kind
        )
    }

    private func makeDocument(
        vaultID: String = "v1",
        vaultName: String = "Vault A",
        hostID: String? = "dev01",
        path: String = "notes/plan.md",
        content: String = "# Plan\n- [ ] Ship M2A\n",
        version: String = "sha256-version-0001",
        isOfflineFallback: Bool = false
    ) -> NativeNoteDocument {
        NativeNoteDocument(
            vaultID: vaultID,
            vaultName: vaultName,
            hostID: hostID,
            path: path,
            content: content,
            version: version,
            isOfflineFallback: isOfflineFallback
        )
    }

    func testNoteDeepLinkParsingAndAppLockDeferral() {
        XCTAssertEqual(
            PocketAgentDeepLink.parse(URL(string: "pocketagent://note?vault=v1")!),
            .openRoute(rawRoute: "#/notes/v1", hostID: nil)
        )
        XCTAssertEqual(
            PocketAgentDeepLink.parse(URL(string: "pocketagent://note?vaultId=v1&path=folder/My%20Note.md&host=dev01")!),
            .openRoute(rawRoute: "#/notes/v1/folder/My%20Note.md", hostID: "dev01")
        )
        XCTAssertEqual(
            PocketAgentDeepLink.parse(URL(string: "pocketagent://notes/v1/plan.md")!),
            .openRoute(rawRoute: "#/notes/v1/plan.md", hostID: nil)
        )
        XCTAssertEqual(
            PocketAgentDeepLink.parse(URL(string: "pocketagent://notes/v1?host=h2")!),
            .openRoute(rawRoute: "#/notes/v1", hostID: "h2")
        )

        // Reject missing vault, traversal, bad host, and protected directories.
        XCTAssertNil(PocketAgentDeepLink.parse(URL(string: "pocketagent://note")!))
        XCTAssertNil(PocketAgentDeepLink.parse(URL(string: "pocketagent://note?vault=v1&path=.obsidian/app.json")!))
        XCTAssertNil(PocketAgentDeepLink.parse(URL(string: "pocketagent://note?vault=v1&path=.git/config")!))
        XCTAssertNil(PocketAgentDeepLink.parse(URL(string: "pocketagent://note?vault=v1&path=../secret.md")!))
        XCTAssertNil(PocketAgentDeepLink.parse(URL(string: "pocketagent://notes/v1/..%2Fsecret.md")!))
        XCTAssertNil(PocketAgentDeepLink.parse(URL(string: "pocketagent://note?vault=../bad")!))
        XCTAssertNil(PocketAgentDeepLink.parse(URL(string: "pocketagent://note?vault=v1&host=../bad")!))

        // App Lock defers note deep links until unlock.
        let parsed = PocketAgentDeepLink.parse(URL(string: "pocketagent://note?vault=v1&path=plan.md")!)!
        XCTAssertEqual(AppLockPolicy.evaluate(deepLink: parsed, isLocked: true), .deferUntilUnlocked)
        XCTAssertEqual(AppLockPolicy.evaluate(deepLink: parsed, isLocked: false), .allow)
    }

    func testParseNotesHashRouteAndNativeEligibility() {
        let standalone = MacNotesPolicy.parseNotesHashRoute("#/notes/v-main/folder/My%20Note.md")
        XCTAssertEqual(
            standalone,
            MacParsedNotesRoute(vaultID: "v-main", hostID: nil, notePath: "folder/My Note.md")
        )
        XCTAssertEqual(standalone?.canOpenNatively, true)

        let hubVault = MacNotesPolicy.parseNotesHashRoute("#/h/dev02/notes/v-work")
        XCTAssertEqual(
            hubVault,
            MacParsedNotesRoute(vaultID: "v-work", hostID: "dev02", notePath: nil)
        )
        XCTAssertEqual(hubVault?.canOpenNatively, true)

        let daily = MacNotesPolicy.parseNotesHashRoute("#/notes/v-main?date=today")
        XCTAssertEqual(daily?.isDailyNoteQuery, true)
        XCTAssertEqual(daily?.canOpenNatively, false)

        let ink = MacNotesPolicy.parseNotesHashRoute("#/notes/v-main/sketch.ink")
        XCTAssertEqual(ink?.canOpenNatively, false)

        let excalidraw = MacNotesPolicy.parseNotesHashRoute("#/notes/v-main/diagram.excalidraw.md")
        XCTAssertEqual(excalidraw?.canOpenNatively, false)

        let breakout = MacNotesPolicy.parseNotesHashRoute("#/breakout/ink/v-main")
        XCTAssertEqual(breakout?.isBreakout, true)
        XCTAssertEqual(breakout?.canOpenNatively, false)

        // Protected paths & traversal rejected.
        XCTAssertNil(MacNotesPolicy.parseNotesHashRoute("#/notes/v-main/.obsidian/daily-notes.json"))
        XCTAssertNil(MacNotesPolicy.parseNotesHashRoute("#/notes/v-main/.annotations/a.json"))
        XCTAssertNil(MacNotesPolicy.parseNotesHashRoute("#/notes/v-main/..%2Fetc/passwd"))
        XCTAssertNil(MacNotesPolicy.parseNotesHashRoute("#/agents"))
    }

    func testQuickEditEligibilityAndHandoffHelpers() {
        let validDoc = makeDocument()
        XCTAssertTrue(MacNotesPolicy.canOpenQuickEdit(document: validDoc, isLocked: false, isAuthenticated: true))
        XCTAssertFalse(MacNotesPolicy.canOpenQuickEdit(document: validDoc, isLocked: true, isAuthenticated: true))
        XCTAssertFalse(MacNotesPolicy.canOpenQuickEdit(document: validDoc, isLocked: false, isAuthenticated: false))

        let offlineDoc = makeDocument(isOfflineFallback: true)
        XCTAssertFalse(MacNotesPolicy.canOpenQuickEdit(document: offlineDoc, isLocked: false, isAuthenticated: true))

        let shortVersionDoc = makeDocument(version: "short")
        XCTAssertFalse(MacNotesPolicy.canOpenQuickEdit(document: shortVersionDoc, isLocked: false, isAuthenticated: true))

        XCTAssertNotNil(MacNotesPolicy.quickEditorValidationError(for: ".obsidian/app.json"))
        XCTAssertNotNil(MacNotesPolicy.quickEditorValidationError(for: ".git/HEAD"))
        XCTAssertNotNil(MacNotesPolicy.quickEditorValidationError(for: "drawings/board.excalidraw.md"))
        XCTAssertNotNil(MacNotesPolicy.quickEditorValidationError(for: "notes/page.ink"))
        XCTAssertNotNil(MacNotesPolicy.quickEditorValidationError(for: "docs/spec.pdf"))
        XCTAssertNil(MacNotesPolicy.quickEditorValidationError(for: "notes/spec.md"))

        XCTAssertEqual(MacNotesPolicy.handoffLabel(for: "a.ink"), "Open in Ink")
        XCTAssertEqual(MacNotesPolicy.handoffLabel(for: "a.excalidraw.md"), "Open in Excalidraw")
        XCTAssertEqual(MacNotesPolicy.handoffLabel(for: "a.md"), "Full Web / Ink")
        XCTAssertEqual(
            MacNotesPolicy.resolveInkBreakoutHashRoute(vaultID: "v1", hostID: "dev01"),
            "#/h/dev01/breakout/ink/v1"
        )
        XCTAssertEqual(
            MacNotesPolicy.resolveHandoffWebRoute(vaultID: "v1", hostID: nil, notePath: "a/b.md"),
            "#/notes/v1/a/b.md"
        )
        XCTAssertEqual(
            MacNotesPolicy.resolveHandoffWebRoute(vaultID: "v1", hostID: nil, notePath: ".obsidian/x.md"),
            "#/notes/v1"
        )
    }

    func testEffectiveVaultsAndDefaultVaultResolution() {
        let cached = [
            OfflineCachedNote(
                id: "n1",
                serverId: "srv",
                hostId: "dev01",
                vaultId: "v-off",
                vaultName: "Offline Research",
                path: "intro.md",
                title: "Intro",
                markdown: "hi",
                updatedAtMs: 1_700_000_000_000
            ),
        ]

        // Disabled offline cache or locked returns empty when no online vaults.
        XCTAssertTrue(
            MacNotesPolicy.effectiveVaults(
                onlineVaults: [],
                offlineNotes: cached,
                isOfflineCacheEnabled: false,
                isLocked: false,
                searchQuery: ""
            ).isEmpty
        )
        XCTAssertTrue(
            MacNotesPolicy.effectiveVaults(
                onlineVaults: [],
                offlineNotes: cached,
                isOfflineCacheEnabled: true,
                isLocked: true,
                searchQuery: ""
            ).isEmpty
        )

        // Enabled offline cache yields read-only fallback vault list filtered by search.
        let fallback = MacNotesPolicy.effectiveVaults(
            onlineVaults: [],
            offlineNotes: cached,
            isOfflineCacheEnabled: true,
            isLocked: false,
            searchQuery: "research"
        )
        XCTAssertEqual(fallback.map(\.vaultID), ["v-off"])

        // Default vault prefers hinted lastVaultID on selected host.
        let online = [
            FleetVaultItem(vaultID: "v1", name: "First", hostID: "dev01"),
            FleetVaultItem(vaultID: "v2", name: "Second", hostID: "dev01"),
        ]
        var hints = SharedCaptureHints(profileID: UUID())
        hints.lastVaultID = "v2"
        let picked = MacNotesPolicy.resolveDefaultVault(
            onlineVaults: online,
            offlineNotes: cached,
            isOfflineCacheEnabled: true,
            hints: hints,
            selectedHostID: "dev01",
            isHub: true,
            isLocked: false
        )
        XCTAssertEqual(picked?.vaultID, "v2")
    }

    func testAskVaultAIAnchorPassagesAndQuickCaptureRefreshHelpers() {
        let chats = [
            FleetPlannerChatItem(chatID: "c1", hostID: "h2", workspaceID: "w-other", workspaceName: "Other"),
            FleetPlannerChatItem(chatID: "c2", hostID: "h1", workspaceID: "v1", workspaceName: "Vault 1"),
        ]
        XCTAssertEqual(
            MacNotesPolicy.resolveAskVaultAITarget(vaultID: "v1", hostID: "h1", plannerChats: chats, isLocked: false)?.chatID,
            "c2"
        )
        XCTAssertNil(
            MacNotesPolicy.resolveAskVaultAITarget(vaultID: "v1", hostID: "h1", plannerChats: chats, isLocked: true)
        )

        let md = """
        ---
        title: Ignored
        tags: [a]
        ---
        # Heading One
        ```swift
        let ignoredCode = 123
        ```
        - [ ] First task item
        > [!note] Callout headline
        """
        let passages = MacNotesPolicy.extractAnchorPassages(from: md)
        XCTAssertEqual(passages, ["Heading One", "First task item", "Callout headline"])
        XCTAssertEqual(MacNotesPolicy.formatLineAndWordCount("hello world\nsecond"), "2 lines · 3 words")
        XCTAssertEqual(MacNotesPolicy.formatLineAndWordCount(""), "0 lines · 0 words")

        let pid = UUID()
        let vault = NativeNoteVault(vaultID: "v1", name: "Vault", hostID: "h1")
        XCTAssertTrue(MacNotesPolicy.shouldRefreshAfterQuickCapture(
            committedProfileID: pid,
            committedHostID: "h1",
            committedVaultID: "v1",
            destination: .dailyNote,
            activeProfileID: pid,
            activeVault: vault,
            isLocked: false
        ))
        XCTAssertFalse(MacNotesPolicy.shouldRefreshAfterQuickCapture(
            committedProfileID: pid,
            committedHostID: "h2",
            committedVaultID: "v1",
            destination: .dailyNote,
            activeProfileID: pid,
            activeVault: vault,
            isLocked: false
        ))
        XCTAssertFalse(MacNotesPolicy.shouldRefreshAfterQuickCapture(
            committedProfileID: pid,
            committedHostID: "h1",
            committedVaultID: "v1",
            destination: .dailyNote,
            activeProfileID: pid,
            activeVault: vault,
            isLocked: true
        ))
    }

    @MainActor
    func testDirtyDraftPreservedAcrossVaultAndHostSwitchAndWipedOnLock() {
        let service = StubMacNoteEditorService()
        let store = NativeNoteEditorStore(service: service)
        let doc = makeDocument(vaultID: "v1", vaultName: "Vault A", hostID: "dev01", path: "plan.md")

        XCTAssertTrue(store.beginEditing(document: doc))
        store.draftText = "# Plan\n- [ ] Unsaved macOS edit\n"
        XCTAssertTrue(store.isDirty)
        XCTAssertTrue(store.hasUnsavedChanges)
        XCTAssertEqual(store.unsavedDraftSummary, "plan (Vault A · dev01)")

        // Switching to a different vault or Hub host MUST preserve dirty draft.
        store.handleVaultScopeChanged(vaultID: "v2", hostID: "dev01")
        XCTAssertTrue(store.hasUnsavedChanges)
        XCTAssertEqual(store.vaultID, "v1")
        XCTAssertTrue(store.hasUnsavedDraftOutside(vaultID: "v2", hostID: "dev01"))

        store.handleHostChanged("dev02")
        XCTAssertTrue(store.hasUnsavedChanges)
        XCTAssertEqual(store.hostID, "dev01")

        XCTAssertTrue(MacNotesPolicy.shouldConfirmDirtySwitch(
            isEditing: store.isEditing,
            hasUnsavedChanges: store.hasUnsavedChanges,
            activeVaultID: store.vaultID,
            activeHostID: store.hostID,
            activePath: store.notePath,
            targetVaultID: "v2",
            targetHostID: "dev01",
            targetPath: "other.md"
        ))
        XCTAssertFalse(MacNotesPolicy.shouldConfirmDirtySwitch(
            isEditing: store.isEditing,
            hasUnsavedChanges: store.hasUnsavedChanges,
            activeVaultID: store.vaultID,
            activeHostID: store.hostID,
            activePath: store.notePath,
            targetVaultID: "v1",
            targetHostID: "dev01",
            targetPath: "plan.md"
        ))

        // App Lock wipes immediately.
        store.setLocked(true)
        XCTAssertFalse(store.isEditing)
        XCTAssertEqual(store.draftText, "")
        XCTAssertNil(store.vaultID)
        XCTAssertNil(store.notePath)
    }

    @MainActor
    func testEditorCleanSessionClearsOnSwitchAndRefusesObsidianAndHandles409Conflict() async {
        let profile = makeProfile()
        let service = StubMacNoteEditorService()
        let store = NativeNoteEditorStore(service: service)

        // Strict .obsidian/ no-write refusal.
        let obsidianDoc = makeDocument(path: ".obsidian/app.json")
        XCTAssertFalse(store.beginEditing(document: obsidianDoc))
        XCTAssertFalse(store.isEditing)

        // Clean edit clears automatically on vault switch.
        let doc = makeDocument()
        XCTAssertTrue(store.beginEditing(document: doc))
        store.handleVaultScopeChanged(vaultID: "v2", hostID: "dev01")
        XCTAssertFalse(store.isEditing)

        // 409 conflict parks and never silently overwrites.
        XCTAssertTrue(store.beginEditing(document: doc))
        store.draftText = "Local update"
        service.latestNote = makeDocument(content: "Server update", version: "sha256-server-0002")
        service.saveOutcomes = [
            .versionConflict(NativeNoteEditorConflict(
                path: doc.path,
                expectedBaseVersion: doc.version,
                currentVersion: "sha256-server-0002",
                actorLabel: "iPad",
                message: "Conflict",
                localDraft: "Local update"
            )),
            .saved(NativeNoteSavedSnapshot(
                vaultID: doc.vaultID,
                hostID: doc.hostID,
                path: doc.path,
                content: "Local update",
                version: "sha256-merged-0003",
                size: 12,
                mtimeMs: 1_700_000_000_100,
                unchanged: false
            )),
        ]

        let first = await store.save(profile: profile)
        if case .versionConflict = first {
            XCTAssertEqual(store.parkedConflict?.serverContent, "Server update")
            XCTAssertFalse(store.canSave)
        } else {
            XCTFail("Expected .versionConflict, got \(first)")
        }

        // Unconfirmed overwrite is refused.
        let unconfirmed = await store.resolveConflictKeepMine(profile: profile, explicitConfirmation: false)
        if case .failed = unconfirmed {} else {
            XCTFail("Expected unconfirmed overwrite refusal")
        }

        // Explicitly confirmed overwrite saves against the latest server baseVersion.
        let confirmed = await store.resolveConflictKeepMine(profile: profile, explicitConfirmation: true)
        if case .saved(let snap) = confirmed {
            XCTAssertEqual(snap.version, "sha256-merged-0003")
            XCTAssertEqual(service.savedCalls.last?.baseVersion, "sha256-server-0002")
            XCTAssertNil(store.parkedConflict)
            XCTAssertFalse(store.isDirty)
        } else {
            XCTFail("Expected .saved, got \(confirmed)")
        }
    }

    @MainActor
    func testCheckboxConflictReloadOfflineCacheDefaultOffAndAnnotationsReadOnly() async {
        let profile = makeProfile()
        let suiteName = "com.shifamily.pocketagent.tests.macNotes.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }
        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("mac-notes-test-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: tempDir) }

        let cache = OfflineNotesCache(rootDirectoryURL: tempDir, defaults: defaults)
        XCTAssertFalse(cache.isEnabled)
        let skipped = cache.upsert(
            OfflineNoteSyncRequest(
                serverId: profile.id.uuidString,
                hostId: "dev01",
                vaultId: "v1",
                vaultName: "Vault A",
                path: "plan.md",
                title: "Plan",
                markdown: "secret body",
                version: "sha256-version-0001",
                updatedAtMs: 1_700_000_000_000
            ),
            forServerID: profile.id.uuidString
        )
        XCTAssertNil(skipped)
        XCTAssertFalse(FileManager.default.fileExists(atPath: tempDir.path))

        // Enable cache to test offline fallback read & server wipe.
        cache.setEnabled(true)
        XCTAssertNotNil(cache.upsert(
            OfflineNoteSyncRequest(
                serverId: profile.id.uuidString,
                hostId: "dev01",
                vaultId: "v1",
                vaultName: "Vault A",
                path: "plan.md",
                title: "Plan",
                markdown: "# Cached Plan",
                version: "sha256-version-0001",
                updatedAtMs: 1_700_000_000_000
            ),
            forServerID: profile.id.uuidString
        ))

        let notesService = StubMacNotesService()
        let browserStore = NativeNotesBrowserStore(service: notesService, offlineCache: cache)
        await browserStore.openVault(
            profile: profile,
            vaultID: "v1",
            vaultName: "Vault A",
            hostID: "dev01",
            initialNotePath: "plan.md",
            isOnline: false
        )
        XCTAssertTrue(browserStore.isOfflineMode)
        XCTAssertEqual(browserStore.activeDocument?.content, "# Cached Plan")

        // Online checkbox toggle 409 reloads latest note and surfaces conflict banner.
        let v1Doc = makeDocument(path: "plan.md", content: "- [ ] Task", version: "sha256-version-0001")
        let v2Doc = makeDocument(path: "plan.md", content: "- [x] Task", version: "sha256-version-0002")
        notesService.noteResults["plan.md"] = .success(v1Doc)
        await browserStore.openNote(profile: profile, path: "plan.md", isOnline: true)
        notesService.noteResults["plan.md"] = .success(v2Doc)
        let toggle = await browserStore.toggleCheckbox(line: 1, profile: profile)
        if case .versionConflict = toggle {
            XCTAssertEqual(browserStore.activeDocument?.content, "- [x] Task")
            XCTAssertNotNil(browserStore.conflictBannerMessage)
        } else {
            XCTFail("Expected .versionConflict on checkbox toggle")
        }

        // Wipe on server deletion clears browserStore and cache directory.
        browserStore.handleServerDeleted()
        XCTAssertNil(browserStore.activeDocument)
        XCTAssertTrue(browserStore.entries.isEmpty)
        cache.wipeServer(serverID: profile.id.uuidString)
        XCTAssertTrue(cache.notes(forServerID: profile.id.uuidString).isEmpty)

        // Annotations store: invalid sidecar is strictly read-only, lock wipes.
        let annService = StubMacAnnotationsService()
        annService.listResult = .success(NativeNoteAnnotationsList(
            path: "plan.md",
            annotations: [],
            version: nil,
            state: .invalid,
            error: "Unknown schema version"
        ))
        let annStore = NativeAnnotationsStore(service: annService)
        await annStore.load(profile: profile, vaultID: "v1", path: "plan.md", hostID: "dev01")
        XCTAssertTrue(annStore.isSidecarReadOnly)
        XCTAssertFalse(annStore.canMutateAnnotations)
        let blocked = await annStore.createAnnotation(
            draft: NativeAnnotationDraft(kind: .highlight, color: .yellow, quoteExact: "Task"),
            profile: profile
        )
        if case .readOnlyInvalidSidecar = blocked {
            XCTAssertEqual(annService.createCalls, 0)
        } else {
            XCTFail("Expected readOnlyInvalidSidecar, got \(blocked)")
        }
        annStore.setLocked(true)
        XCTAssertNil(annStore.notePath)
        XCTAssertFalse(annStore.isSidecarReadOnly)
    }
}
