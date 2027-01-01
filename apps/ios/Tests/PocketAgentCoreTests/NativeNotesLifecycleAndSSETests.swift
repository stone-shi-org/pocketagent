import Foundation
import XCTest
@testable import PocketAgentCore

final class NativeNotesLifecycleAndSSETests: XCTestCase {
    private let profile = try! ServerProfile(
        id: UUID(uuidString: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee")!,
        name: "Home Server",
        urlString: "https://pa.local:8443",
        kind: .standalone
    )

    // MARK: - Path Policy Validation

    func testPathPolicyRejectsProtectedAndTraversalPathsForCRUDAndRename() {
        XCTAssertEqual(NativeNotesPathPolicy.normalizeNewNotePath("Meeting Notes"), "Meeting Notes.md")
        XCTAssertEqual(NativeNotesPathPolicy.normalizeNewNotePath("spec.md", parentFolder: "Projects/2027"), "Projects/2027/spec.md")
        XCTAssertEqual(NativeNotesPathPolicy.normalizeNewFolderPath("Sub", parentFolder: "Projects"), "Projects/Sub")

        let forbidden = [
            "../escape.md",
            "a/../../escape.md",
            ".obsidian/workspace.json",
            "sub/.obsidian/plugins",
            ".git/HEAD",
            ".worktrees/tmp.md",
            ".annotations/a.json",
            ".pocketagent-notes/meta.json",
            "/etc/passwd",
            "   ",
        ]
        for bad in forbidden {
            XCTAssertNil(NativeNotesPathPolicy.normalizeNewNotePath(bad), "Expected note path rejected: \(bad)")
            XCTAssertNil(NativeNotesPathPolicy.normalizeNewFolderPath(bad), "Expected folder path rejected: \(bad)")
        }

        // Rename preserves .md extension when omitted, refuses same path, refuses folder-into-self.
        XCTAssertEqual(
            NativeNotesPathPolicy.normalizeRenameTargetPath(fromPath: "Projects/spec.md", targetInput: "Archive/spec-v2", isDir: false),
            "Archive/spec-v2.md"
        )
        XCTAssertNil(NativeNotesPathPolicy.normalizeRenameTargetPath(fromPath: "Projects/spec.md", targetInput: "Projects/spec.md", isDir: false))
        XCTAssertNil(NativeNotesPathPolicy.normalizeRenameTargetPath(fromPath: "Projects", targetInput: "Projects/Nested", isDir: true))
        XCTAssertNil(NativeNotesPathPolicy.normalizeRenameTargetPath(fromPath: "Projects/spec.md", targetInput: ".obsidian/spec.md", isDir: false))
        XCTAssertNil(NativeNotesPathPolicy.normalizeRenameTargetPath(fromPath: "Projects/spec.md", targetInput: "../spec.md", isDir: false))

        // Attachment filename sanitization strips directories, leading dots, control chars, and traversal.
        XCTAssertEqual(NativeNotesPathPolicy.sanitizeAttachmentFileName("../../secret/.hidden\nimg.png"), "hiddenimg.png")
        XCTAssertEqual(NativeNotesPathPolicy.sanitizeAttachmentFileName("...", fallbackExtension: "jpg"), "attachment.jpg")
    }

    // MARK: - Authenticated Request Builders (Standalone + Hub Proxy)

    func testRequestBuildersGenerateStandaloneAndHubPathsAndEnforceLimits() {
        let cookie = "pocketagent_sid=tok123"

        let createNote = NativeNotesRequestBuilder.createNoteRequest(
            baseURLString: "https://hub.local",
            hostID: "mac-mini",
            vaultID: "vault_1",
            path: "Inbox/new.md",
            content: "# Hi",
            cookieHeader: cookie
        )
        XCTAssertEqual(createNote?.httpMethod, "POST")
        XCTAssertEqual(createNote?.url?.absoluteString, "https://hub.local/h/mac-mini/api/notes/vaults/vault_1/note")

        let mkdir = NativeNotesRequestBuilder.createFolderRequest(
            baseURLString: "https://pa.local",
            hostID: nil,
            vaultID: "vault_1",
            path: "Projects/Q1",
            cookieHeader: cookie
        )
        XCTAssertEqual(mkdir?.httpMethod, "POST")
        XCTAssertEqual(mkdir?.url?.absoluteString, "https://pa.local/api/doc-workspaces/vault_1/files/mkdir")

        let preview = NativeNotesRequestBuilder.previewRenameRequest(
            baseURLString: "https://hub.local",
            hostID: "h1",
            vaultID: "vault_1",
            fromPath: "a.md",
            toPath: "b.md",
            cookieHeader: cookie
        )
        XCTAssertEqual(preview?.url?.absoluteString, "https://hub.local/h/h1/api/notes/vaults/vault_1/rename/preview")

        let rename = NativeNotesRequestBuilder.executeRenameRequest(
            baseURLString: "https://hub.local",
            hostID: "h1",
            vaultID: "vault_1",
            fromPath: "a.md",
            toPath: "b.md",
            updateLinks: true,
            cookieHeader: cookie
        )
        XCTAssertEqual(rename?.url?.absoluteString, "https://hub.local/h/h1/api/notes/vaults/vault_1/rename")

        let undo = NativeNotesRequestBuilder.undoVaultChangeRequest(
            baseURLString: "https://hub.local",
            hostID: "h1",
            vaultID: "vault_1",
            changeId: "chg_42",
            confirmConflicts: false,
            cookieHeader: cookie
        )
        XCTAssertEqual(undo?.url?.absoluteString, "https://hub.local/h/h1/api/notes/vaults/vault_1/changes/chg_42/undo")

        let del = NativeNotesRequestBuilder.deleteFileRequest(
            baseURLString: "https://pa.local",
            hostID: nil,
            vaultID: "vault_1",
            path: "Inbox/old.md",
            baseVersion: "v12345678",
            cookieHeader: cookie
        )
        XCTAssertEqual(del?.httpMethod, "DELETE")
        let delComps = del?.url.flatMap { URLComponents(url: $0, resolvingAgainstBaseURL: false) }
        XCTAssertEqual(delComps?.path, "/api/doc-workspaces/vault_1/files")
        XCTAssertEqual(delComps?.queryItems?.first(where: { $0.name == "path" })?.value, "Inbox/old.md")
        XCTAssertEqual(delComps?.queryItems?.first(where: { $0.name == "baseVersion" })?.value, "v12345678")

        let trashList = NativeNotesRequestBuilder.listTrashRequest(
            baseURLString: "https://pa.local",
            hostID: nil,
            vaultID: "vault_1",
            cookieHeader: cookie
        )
        XCTAssertEqual(trashList?.httpMethod, "GET")
        XCTAssertEqual(trashList?.url?.absoluteString, "https://pa.local/api/doc-workspaces/vault_1/trash")

        let restore = NativeNotesRequestBuilder.restoreTrashRequest(
            baseURLString: "https://pa.local",
            hostID: nil,
            vaultID: "vault_1",
            versionId: "ver_1",
            path: "Inbox/old.md",
            overwrite: true,
            cookieHeader: cookie
        )
        XCTAssertEqual(restore?.url?.absoluteString, "https://pa.local/api/doc-workspaces/vault_1/trash/restore")

        let purge = NativeNotesRequestBuilder.purgeTrashItemRequest(
            baseURLString: "https://pa.local",
            hostID: nil,
            vaultID: "vault_1",
            versionId: "ver_1",
            cookieHeader: cookie
        )
        XCTAssertEqual(purge?.httpMethod, "DELETE")
        XCTAssertEqual(purge?.url?.absoluteString, "https://pa.local/api/doc-workspaces/vault_1/trash/ver_1")

        let empty = NativeNotesRequestBuilder.emptyTrashRequest(
            baseURLString: "https://pa.local",
            hostID: nil,
            vaultID: "vault_1",
            cookieHeader: cookie
        )
        XCTAssertEqual(empty?.httpMethod, "DELETE")
        XCTAssertEqual(empty?.url?.absoluteString, "https://pa.local/api/doc-workspaces/vault_1/trash")

        let pin = NativeNotesRequestBuilder.setNotePinRequest(
            baseURLString: "https://pa.local",
            hostID: nil,
            vaultID: "vault_1",
            path: "a.md",
            pinned: true,
            cookieHeader: cookie
        )
        XCTAssertEqual(pin?.url?.absoluteString, "https://pa.local/api/notes/vaults/vault_1/pin")

        let star = NativeNotesRequestBuilder.setNoteStarRequest(
            baseURLString: "https://pa.local",
            hostID: nil,
            vaultID: "vault_1",
            path: "a.md",
            starred: true,
            cookieHeader: cookie
        )
        XCTAssertEqual(star?.url?.absoluteString, "https://pa.local/api/notes/vaults/vault_1/star")

        let attach = NativeNotesRequestBuilder.uploadAttachmentRequest(
            baseURLString: "https://hub.local",
            hostID: "h1",
            vaultID: "vault_1",
            fileName: "diagram.png",
            mimeType: "image/png",
            notePath: "Projects/spec.md",
            data: Data([0x89, 0x50, 0x4E, 0x47]),
            cookieHeader: cookie
        )
        XCTAssertEqual(attach?.httpMethod, "POST")
        XCTAssertEqual(attach?.value(forHTTPHeaderField: "Content-Type"), "image/png")
        let attachComps = attach?.url.flatMap { URLComponents(url: $0, resolvingAgainstBaseURL: false) }
        XCTAssertEqual(attachComps?.path, "/h/h1/api/notes/vaults/vault_1/attachments")
        XCTAssertEqual(attachComps?.queryItems?.first(where: { $0.name == "name" })?.value, "diagram.png")
        XCTAssertEqual(attachComps?.queryItems?.first(where: { $0.name == "notePath" })?.value, "Projects/spec.md")

        // Empty or > 20 MiB attachments refused.
        XCTAssertNil(NativeNotesRequestBuilder.uploadAttachmentRequest(
            baseURLString: "https://pa.local",
            hostID: nil,
            vaultID: "vault_1",
            fileName: "empty.png",
            mimeType: "image/png",
            data: Data(),
            cookieHeader: cookie
        ))
        XCTAssertNil(NativeNotesRequestBuilder.uploadAttachmentRequest(
            baseURLString: "https://pa.local",
            hostID: nil,
            vaultID: "vault_1",
            fileName: "huge.bin",
            mimeType: "application/octet-stream",
            data: Data(count: NativeNotesPathPolicy.maxAttachmentUploadBytes + 1),
            cookieHeader: cookie
        ))

        let sse = NativeNotesRequestBuilder.vaultEventsRequest(
            baseURLString: "https://hub.local",
            hostID: "h1",
            vaultID: "vault_1",
            cookieHeader: cookie
        )
        XCTAssertEqual(sse?.httpMethod, "GET")
        XCTAssertEqual(sse?.value(forHTTPHeaderField: "Accept"), "text/event-stream")
        XCTAssertEqual(sse?.url?.absoluteString, "https://hub.local/h/h1/api/notes/vaults/vault_1/events")

        // Protected paths strictly refused in request builders.
        XCTAssertNil(NativeNotesRequestBuilder.createNoteRequest(baseURLString: "https://pa.local", hostID: nil, vaultID: "v1", path: ".obsidian/x.md", cookieHeader: cookie))
        XCTAssertNil(NativeNotesRequestBuilder.createFolderRequest(baseURLString: "https://pa.local", hostID: nil, vaultID: "v1", path: ".git/hooks", cookieHeader: cookie))
        XCTAssertNil(NativeNotesRequestBuilder.deleteFileRequest(baseURLString: "https://pa.local", hostID: nil, vaultID: "v1", path: "../escape.md", cookieHeader: cookie))
    }

    // MARK: - Vault SSE Parser

    func testVaultSSEParserHandlesHeartbeatsCRLFMultiLineMalformedAndForbiddenPaths() {
        var parser = NativeVaultSSEParser()

        // Heartbeat comment is ignored.
        XCTAssertNil(parser.feedLine(": ping"))
        XCTAssertNil(parser.feedLine(""))

        // Connected event with CRLF.
        XCTAssertNil(parser.feedLine("data: {\"type\":\"connected\",\"vaultId\":\"v1\"}\r"))
        XCTAssertEqual(parser.feedLine("\r"), .connected(vaultID: "v1"))

        // Multi-line data JSON for file_changed.
        XCTAssertNil(parser.feedLine("data: {\"type\":\"file_changed\",\"vaultId\":\"v1\","))
        XCTAssertNil(parser.feedLine("data: \"path\":\"Projects/spec.md\",\"version\":\"ver_22222222\",\"actorLabel\":\"Agent\",\"created\":false}"))
        let changed = parser.feedLine("")
        if case .fileChanged(let v, let p, let ver, _, _, _, let label, _, let created) = changed {
            XCTAssertEqual(v, "v1")
            XCTAssertEqual(p, "Projects/spec.md")
            XCTAssertEqual(ver, "ver_22222222")
            XCTAssertEqual(label, "Agent")
            XCTAssertFalse(created)
        } else {
            XCTFail("Expected fileChanged, got \(String(describing: changed))")
        }

        // Malformed JSON is dropped safely without breaking next frames.
        XCTAssertNil(parser.feedLine("data: {not json"))
        XCTAssertNil(parser.feedLine(""))

        // Forbidden `.obsidian/` path in SSE frame is rejected.
        XCTAssertNil(parser.feedLine("data: {\"type\":\"file_changed\",\"vaultId\":\"v1\",\"path\":\".obsidian/app.json\",\"version\":\"v9\"}"))
        XCTAssertNil(parser.feedLine(""))

        // file_renamed event.
        XCTAssertNil(parser.feedLine("data: {\"type\":\"file_renamed\",\"vaultId\":\"v1\",\"fromPath\":\"a.md\",\"toPath\":\"b.md\",\"actorLabel\":\"Web\"}"))
        if case .fileRenamed(_, let fromPath, let toPath, _, _, _, _, _, _) = parser.feedLine("") {
            XCTAssertEqual(fromPath, "a.md")
            XCTAssertEqual(toPath, "b.md")
        } else {
            XCTFail("Expected fileRenamed")
        }

        // file_deleted and annotations_changed.
        XCTAssertNil(parser.feedLine("data: {\"type\":\"file_deleted\",\"vaultId\":\"v1\",\"path\":\"b.md\",\"actorLabel\":\"Web\"}"))
        if case .fileDeleted(_, let path, _, _, _) = parser.feedLine("") {
            XCTAssertEqual(path, "b.md")
        } else {
            XCTFail("Expected fileDeleted")
        }

        XCTAssertNil(parser.feedLine("data: {\"type\":\"annotations_changed\",\"vaultId\":\"v1\",\"path\":\"Projects/spec.md\"}"))
        if case .annotationsChanged(_, let path, _, _) = parser.feedLine("") {
            XCTAssertEqual(path, "Projects/spec.md")
        } else {
            XCTFail("Expected annotationsChanged")
        }
    }

    // MARK: - Attachment Embed Formatting

    func testInsertAttachmentEmbedFormatsNewlinesAtCursor() {
        let mid = NativeMarkdownEditorFormatter.insertAttachmentEmbed(
            "![[diagram.png]]",
            in: "Hello world",
            selectionLocationUTF16: 5,
            selectionLengthUTF16: 0
        )
        XCTAssertEqual(mid.text, "Hello\n![[diagram.png]]\n world")

        let atBlankLine = NativeMarkdownEditorFormatter.insertAttachmentEmbed(
            "![[photo.jpg]]",
            in: "# Title\n\nBody",
            selectionLocationUTF16: 8,
            selectionLengthUTF16: 0
        )
        XCTAssertEqual(atBlankLine.text, "# Title\n![[photo.jpg]]\nBody")
    }

    // MARK: - Store CRUD, Rename+Undo, Trash, Pin/Star & SSE Live Reload

    @MainActor
    func testStoreCRUDRenameUndoTrashPinStarFilterAndUpload() async {
        let suiteName = "com.shifamily.pocketagent.tests.pa456.\(UUID().uuidString)"
        let localDefaults = UserDefaults(suiteName: suiteName)!
        defer { localDefaults.removePersistentDomain(forName: suiteName) }

        let service = FakeLifecycleNotesService()
        let prefs = NativeNotesTreePreferences(defaults: localDefaults)
        let store = NativeNotesBrowserStore(service: service)

        service.entries = [
            NativeVaultTreeEntry(path: "Projects/spec.md", isDir: false, pinned: false, starred: false),
            NativeVaultTreeEntry(path: "Inbox/todo.md", isDir: false, pinned: true, starred: false),
        ]
        await store.openVault(profile: profile, vaultID: "v1", vaultName: "Docs", hostID: nil, isOnline: true)

        // 1. Create folder & create note.
        let folder = await store.createFolder(profile: profile, rawPath: "Archive", parentFolder: "Projects", treePreferences: prefs)
        XCTAssertEqual(folder, "Projects/Archive")
        let loadedAfterFolder = prefs.load(serverID: profile.id, hostID: nil, vaultID: "v1", isLocked: false)
        XCTAssertTrue(loadedAfterFolder.expandedFolderPaths.contains("Projects"))
        XCTAssertTrue(loadedAfterFolder.expandedFolderPaths.contains("Projects/Archive"))

        let created = await store.createNote(profile: profile, rawPath: "Kickoff", parentFolder: "Projects/Archive", treePreferences: prefs)
        XCTAssertEqual(created?.path, "Projects/Archive/Kickoff.md")
        XCTAssertEqual(store.activeDocument?.path, "Projects/Archive/Kickoff.md")
        XCTAssertEqual(
            prefs.load(serverID: profile.id, hostID: nil, vaultID: "v1", isLocked: false).lastOpenedNotePath,
            "Projects/Archive/Kickoff.md"
        )

        // Protected path rejected before hitting service.
        let badNote = await store.createNote(profile: profile, rawPath: ".obsidian/hack.md", treePreferences: prefs)
        XCTAssertNil(badNote)
        XCTAssertNotNil(store.errorMessage)

        // 2. Pin / Star toggles + virtual filters.
        let starredOk = await store.toggleStar(profile: profile, path: "Projects/spec.md")
        XCTAssertTrue(starredOk)
        XCTAssertEqual(store.starredCount, 1)
        XCTAssertEqual(store.pinnedCount, 1)
        store.setTreeFilter(.starred)
        XCTAssertEqual(store.filteredTreeNodes.map(\.path), ["Projects/spec.md"])
        store.setTreeFilter(.pinned)
        XCTAssertEqual(store.filteredTreeNodes.map(\.path), ["Inbox/todo.md"])
        store.setTreeFilter(.all)

        // 3. Rename preview -> execute -> prefs remapped -> 1-tap Undo (with conflict retry).
        let preview = await store.previewRename(profile: profile, fromPath: "Projects/Archive", toPath: "Projects/Done")
        XCTAssertEqual(preview?.affectedNoteCount, 2)

        let renameRes = await store.executeRename(
            profile: profile,
            fromPath: "Projects/Archive",
            toPath: "Projects/Done",
            updateLinks: true,
            treePreferences: prefs
        )
        XCTAssertEqual(renameRes?.changeId, "chg_rename_1")
        XCTAssertEqual(store.activeDocument?.path, "Projects/Done/Kickoff.md")
        XCTAssertNotNil(store.undoToast)
        let remappedPrefs = prefs.load(serverID: profile.id, hostID: nil, vaultID: "v1", isLocked: false)
        XCTAssertTrue(remappedPrefs.expandedFolderPaths.contains("Projects/Done"))
        XCTAssertFalse(remappedPrefs.expandedFolderPaths.contains("Projects/Archive"))
        XCTAssertEqual(remappedPrefs.lastOpenedNotePath, "Projects/Done/Kickoff.md")

        // First undo reports conflict when confirmConflicts == false; retry with true succeeds & restores prefs.
        service.undoRequireConfirm = true
        let conflictUndo = await store.undoLastChange(profile: profile, confirmConflicts: false, treePreferences: prefs)
        XCTAssertEqual(conflictUndo?.ok, false)
        XCTAssertEqual(conflictUndo?.skippedConflicts.count, 1)
        XCTAssertNotNil(store.undoToast)

        let forcedUndo = await store.undoLastChange(profile: profile, confirmConflicts: true, treePreferences: prefs)
        XCTAssertEqual(forcedUndo?.ok, true)
        XCTAssertNil(store.undoToast)
        XCTAssertEqual(store.activeDocument?.path, "Projects/Archive/Kickoff.md")
        XCTAssertEqual(
            prefs.load(serverID: profile.id, hostID: nil, vaultID: "v1", isLocked: false).lastOpenedNotePath,
            "Projects/Archive/Kickoff.md"
        )

        // 4. Soft-delete to Trash prunes prefs + clears active note; Trash list/restore/purge/empty work.
        let deleted = await store.deleteEntry(profile: profile, path: "Projects/Archive/Kickoff.md", treePreferences: prefs)
        XCTAssertTrue(deleted)
        XCTAssertNil(store.activeDocument)
        XCTAssertNil(prefs.load(serverID: profile.id, hostID: nil, vaultID: "v1", isLocked: false).lastOpenedNotePath)

        await store.loadTrash(profile: profile)
        XCTAssertEqual(store.trashEntries.count, 1)
        let trashItem = store.trashEntries[0]

        // 409 overwrite guard triggers on first restore, succeeds with overwrite: true.
        service.restoreRequiresOverwrite = true
        let firstRestore = await store.restoreTrashEntry(profile: profile, entry: trashItem, overwrite: false)
        if case .failure(let err) = firstRestore {
            if case .versionConflict = err { /* expected */ } else { XCTFail("Expected versionConflict, got \(err)") }
        } else {
            XCTFail("Expected conflict failure")
        }
        let overwriteRestore = await store.restoreTrashEntry(profile: profile, entry: trashItem, overwrite: true)
        if case .success(let res) = overwriteRestore {
            XCTAssertEqual(res.relPath, "Projects/Archive/Kickoff.md")
        } else {
            XCTFail("Expected restore success")
        }
        XCTAssertTrue(store.trashEntries.isEmpty)

        // Purge & empty trash.
        service.trashItems = [
            NativeTrashEntry(versionId: "v_a", relPath: "a.md", name: "a.md", size: 10, deletedAt: 1, actor: "web"),
            NativeTrashEntry(versionId: "v_b", relPath: "b.md", name: "b.md", size: 12, deletedAt: 2, actor: "web"),
        ]
        await store.loadTrash(profile: profile)
        XCTAssertEqual(store.trashEntries.count, 2)
        let purged = await store.purgeTrashEntry(profile: profile, versionId: "v_a")
        XCTAssertTrue(purged)
        XCTAssertEqual(store.trashEntries.map(\.versionId), ["v_b"])
        let emptied = await store.emptyTrash(profile: profile)
        XCTAssertTrue(emptied)
        XCTAssertTrue(store.trashEntries.isEmpty)

        // 5. Attachment upload returns embedText (`![[diagram.png]]`).
        let uploaded = await store.uploadAttachment(
            profile: profile,
            fileName: "diagram.png",
            mimeType: "image/png",
            data: Data([0x89, 0x50, 0x4E, 0x47])
        )
        XCTAssertEqual(uploaded?.effectiveEmbedText, "![[diagram.png]]")
    }

    @MainActor
    func testVaultSSELiveReloadCleanVsDirtyAndImmediateTeardownOnLockAndSwitch() async {
        let service = FakeLifecycleNotesService()
        let store = NativeNotesBrowserStore(service: service)
        let editorService = FakeNoteEditorService()
        let editorStore = NativeNoteEditorStore(service: editorService)

        service.entries = [
            NativeVaultTreeEntry(path: "Projects/spec.md", isDir: false),
        ]
        service.noteByPath["Projects/spec.md"] = NativeNoteDocument(
            vaultID: "v1",
            vaultName: "Docs",
            hostID: nil,
            path: "Projects/spec.md",
            content: "# Spec v1",
            version: "ver_11111111"
        )
        await store.openVault(profile: profile, vaultID: "v1", vaultName: "Docs", hostID: nil, initialNotePath: "Projects/spec.md", isOnline: true)
        XCTAssertEqual(store.activeDocument?.content, "# Spec v1")

        // Wire clean-reload sync + dirty detection.
        store.isActiveNoteDirtyProvider = { [weak editorStore] v, h, p in
            guard let editorStore else { return false }
            return editorStore.matches(vaultID: v, hostID: h, path: p) && editorStore.hasUnsavedChanges
        }
        store.onCleanActiveNoteReloaded = { [weak editorStore] doc in
            editorStore?.syncCleanExternalUpdate(document: doc)
        }

        // Open Quick Editor in clean state.
        XCTAssertTrue(editorStore.beginEditing(document: store.activeDocument!))
        XCTAssertFalse(editorStore.isDirty)

        // 1. Self-save version echo is a no-op.
        let readsBeforeEcho = service.readCount
        store.handleVaultEvent(
            .fileChanged(
                vaultID: "v1",
                path: "Projects/spec.md",
                version: "ver_11111111",
                size: 9,
                mtimeMs: 1,
                actor: "user",
                actorLabel: "You",
                changedAt: 1,
                created: false
            ),
            profile: profile
        )
        try? await Task.sleep(nanoseconds: 40_000_000)
        XCTAssertEqual(service.readCount, readsBeforeEcho)

        // 2. Remote change while clean auto-reloads in place (without toggling isLoadingNote) and updates clean Quick Editor.
        service.noteByPath["Projects/spec.md"] = NativeNoteDocument(
            vaultID: "v1",
            vaultName: "Docs",
            hostID: nil,
            path: "Projects/spec.md",
            content: "# Spec v2 from Agent",
            version: "ver_22222222"
        )
        store.handleVaultEvent(
            .fileChanged(
                vaultID: "v1",
                path: "Projects/spec.md",
                version: "ver_22222222",
                size: 19,
                mtimeMs: 2,
                actor: "agent",
                actorLabel: "Agent",
                changedAt: 2,
                created: false
            ),
            profile: profile
        )
        try? await Task.sleep(nanoseconds: 80_000_000)
        XCTAssertFalse(store.isLoadingNote)
        XCTAssertEqual(store.activeDocument?.content, "# Spec v2 from Agent")
        XCTAssertEqual(editorStore.draftText, "# Spec v2 from Agent")
        XCTAssertFalse(editorStore.isDirty)
        XCTAssertNil(store.remoteUpdateNotice)

        // 3. Remote change while dirty NEVER clobbers draftText and raises non-destructive banner.
        editorStore.draftText = "# My unsaved local edit"
        XCTAssertTrue(editorStore.isDirty)
        service.noteByPath["Projects/spec.md"] = NativeNoteDocument(
            vaultID: "v1",
            vaultName: "Docs",
            hostID: nil,
            path: "Projects/spec.md",
            content: "# Spec v3 from Obsidian",
            version: "ver_33333333"
        )
        store.handleVaultEvent(
            .fileChanged(
                vaultID: "v1",
                path: "Projects/spec.md",
                version: "ver_33333333",
                size: 23,
                mtimeMs: 3,
                actor: "external",
                actorLabel: "Obsidian",
                changedAt: 3,
                created: false
            ),
            profile: profile
        )
        try? await Task.sleep(nanoseconds: 60_000_000)
        XCTAssertEqual(editorStore.draftText, "# My unsaved local edit")
        XCTAssertEqual(store.remoteUpdateNotice?.actorLabel, "Obsidian")
        XCTAssertEqual(store.remoteUpdateNotice?.version, "ver_33333333")

        // Compare loads server content into notice without touching local draft.
        let compared = await store.fetchServerContentForRemoteCompare(profile: profile)
        XCTAssertEqual(compared?.content, "# Spec v3 from Obsidian")
        XCTAssertEqual(store.remoteUpdateNotice?.serverContent, "# Spec v3 from Obsidian")
        XCTAssertEqual(editorStore.draftText, "# My unsaved local edit")

        // Explicit Reload updates activeDocument & editorStore cleanly.
        let reloaded = await store.reloadActiveNoteFromRemoteNotice(profile: profile)
        XCTAssertEqual(reloaded?.content, "# Spec v3 from Obsidian")
        editorStore.applyRemoteReload(document: reloaded!)
        XCTAssertEqual(editorStore.draftText, "# Spec v3 from Obsidian")
        XCTAssertFalse(editorStore.isDirty)
        XCTAssertNil(store.remoteUpdateNotice)

        // 4. Start SSE stream -> App Lock immediately disconnects SSE and wipes transient state.
        store.startVaultEvents(profile: profile, isOnline: true)
        try? await Task.sleep(nanoseconds: 60_000_000)
        XCTAssertEqual(store.sseState, .connected)

        store.setLocked(true)
        XCTAssertEqual(store.sseState, .disconnected)
        XCTAssertNil(store.activeDocument)
        XCTAssertNil(store.undoToast)
        XCTAssertTrue(store.trashEntries.isEmpty)
        XCTAssertNil(store.remoteUpdateNotice)

        // Locked store refuses starting SSE.
        store.startVaultEvents(profile: profile, isOnline: true)
        XCTAssertEqual(store.sseState, .disconnected)

        // Unlock, reopen, connect, then verify logout & server switch disconnect SSE.
        store.setLocked(false)
        await store.openVault(profile: profile, vaultID: "v1", vaultName: "Docs", hostID: nil, isOnline: true)
        store.startVaultEvents(profile: profile, isOnline: true)
        try? await Task.sleep(nanoseconds: 60_000_000)
        XCTAssertEqual(store.sseState, .connected)

        store.handleServerSwitched()
        XCTAssertEqual(store.sseState, .disconnected)
        XCTAssertTrue(store.entries.isEmpty)

        await store.openVault(profile: profile, vaultID: "v1", vaultName: "Docs", hostID: nil, isOnline: true)
        store.startVaultEvents(profile: profile, isOnline: true)
        try? await Task.sleep(nanoseconds: 60_000_000)
        XCTAssertEqual(store.sseState, .connected)

        store.setAuthenticated(false)
        XCTAssertEqual(store.sseState, .disconnected)
        XCTAssertNil(store.activeVault)
    }

    @MainActor
    func testVaultSSEReconnectAfterGapResyncsTreeCleanNoteAndDirtyBannerWithoutSpuriousFirstConnectResync() async {
        let service = FakeLifecycleNotesService()
        let store = NativeNotesBrowserStore(service: service)
        let editorService = FakeNoteEditorService()
        let editorStore = NativeNoteEditorStore(service: editorService)

        service.entries = [
            NativeVaultTreeEntry(path: "Projects/spec.md", isDir: false),
        ]
        service.noteByPath["Projects/spec.md"] = NativeNoteDocument(
            vaultID: "v1",
            vaultName: "Docs",
            hostID: nil,
            path: "Projects/spec.md",
            content: "# Spec v1",
            version: "ver_11111111"
        )
        await store.openVault(
            profile: profile,
            vaultID: "v1",
            vaultName: "Docs",
            hostID: nil,
            initialNotePath: "Projects/spec.md",
            isOnline: true
        )
        store.isActiveNoteDirtyProvider = { [weak editorStore] v, h, p in
            guard let editorStore else { return false }
            return editorStore.matches(vaultID: v, hostID: h, path: p) && editorStore.hasUnsavedChanges
        }
        store.onCleanActiveNoteReloaded = { [weak editorStore] doc in
            editorStore?.syncCleanExternalUpdate(document: doc)
        }
        XCTAssertTrue(editorStore.beginEditing(document: store.activeDocument!))

        // 1. First SSE connect for this vault must NOT spuriously resync tree or open note.
        let treeFetchesAfterOpen = service.treeFetchCount
        let readsAfterOpen = service.readCount
        store.startVaultEvents(profile: profile, isOnline: true)
        try? await Task.sleep(nanoseconds: 160_000_000)
        XCTAssertEqual(store.sseState, .connected)
        XCTAssertEqual(service.treeFetchCount, treeFetchesAfterOpen)
        XCTAssertEqual(service.readCount, readsAfterOpen)

        // 2. Simulate backgrounding / sleep gap (`stopVaultEvents`), external edits while SSE is down,
        //    then foreground / wake (`startVaultEvents`): tree refreshes and clean note reloads preserving scroll.
        store.stopVaultEvents()
        XCTAssertEqual(store.sseState, .disconnected)

        service.entries.append(NativeVaultTreeEntry(path: "Inbox/missed-while-asleep.md", isDir: false))
        service.noteByPath["Projects/spec.md"] = NativeNoteDocument(
            vaultID: "v1",
            vaultName: "Docs",
            hostID: nil,
            path: "Projects/spec.md",
            content: "# Spec v2 edited while backgrounded",
            version: "ver_22222222",
            lastActor: "Agent"
        )

        store.startVaultEvents(profile: profile, isOnline: true)
        try? await Task.sleep(nanoseconds: 180_000_000)
        XCTAssertEqual(store.sseState, .connected)
        XCTAssertEqual(service.treeFetchCount, treeFetchesAfterOpen + 1)
        XCTAssertEqual(service.readCount, readsAfterOpen + 1)
        XCTAssertTrue(store.entries.contains { $0.path == "Inbox/missed-while-asleep.md" })
        XCTAssertFalse(store.isLoadingNote)
        XCTAssertEqual(store.activeDocument?.content, "# Spec v2 edited while backgrounded")
        XCTAssertEqual(store.activeDocument?.version, "ver_22222222")
        XCTAssertEqual(editorStore.draftText, "# Spec v2 edited while backgrounded")
        XCTAssertFalse(editorStore.isDirty)
        XCTAssertNil(store.remoteUpdateNotice)

        // 3. Reconnect gap with a dirty draft and NO remote edit -> no false banner, draft intact.
        editorStore.draftText = "# Local unsaved draft"
        XCTAssertTrue(editorStore.isDirty)
        store.stopVaultEvents()
        store.startVaultEvents(profile: profile, isOnline: true)
        try? await Task.sleep(nanoseconds: 180_000_000)
        XCTAssertEqual(editorStore.draftText, "# Local unsaved draft")
        XCTAssertNil(store.remoteUpdateNotice)

        // 4. Reconnect gap with a dirty draft AND remote edit while SSE was down ->
        //    tree refreshes and non-destructive "Updated remotely" banner appears without clobbering draft.
        store.stopVaultEvents()
        service.entries.append(NativeVaultTreeEntry(path: "Inbox/second-gap.md", isDir: false))
        service.noteByPath["Projects/spec.md"] = NativeNoteDocument(
            vaultID: "v1",
            vaultName: "Docs",
            hostID: nil,
            path: "Projects/spec.md",
            content: "# Spec v3 from Obsidian during sleep",
            version: "ver_33333333",
            lastActor: "Obsidian"
        )

        store.startVaultEvents(profile: profile, isOnline: true)
        try? await Task.sleep(nanoseconds: 180_000_000)
        XCTAssertTrue(store.entries.contains { $0.path == "Inbox/second-gap.md" })
        XCTAssertEqual(editorStore.draftText, "# Local unsaved draft")
        XCTAssertTrue(editorStore.isDirty)
        XCTAssertEqual(store.activeDocument?.content, "# Spec v2 edited while backgrounded")
        XCTAssertEqual(store.remoteUpdateNotice?.actorLabel, "Obsidian")
        XCTAssertEqual(store.remoteUpdateNotice?.version, "ver_33333333")
        XCTAssertEqual(store.remoteUpdateNotice?.serverContent, "# Spec v3 from Obsidian during sleep")

        // 5. First connect on a different vault ("v2") does NOT spuriously resync.
        await store.openVault(profile: profile, vaultID: "v2", vaultName: "Other", hostID: nil, isOnline: true)
        let treeFetchesAfterV2Open = service.treeFetchCount
        store.startVaultEvents(profile: profile, isOnline: true)
        try? await Task.sleep(nanoseconds: 160_000_000)
        XCTAssertEqual(store.sseState, .connected)
        XCTAssertEqual(service.treeFetchCount, treeFetchesAfterV2Open)

        // 6. Security boundary (App Lock) wipes remembered connected vaults so fresh connect post-unlock does not spuriously resync.
        store.setLocked(true)
        XCTAssertEqual(store.sseState, .disconnected)
        store.setLocked(false)
        await store.openVault(profile: profile, vaultID: "v1", vaultName: "Docs", hostID: nil, initialNotePath: "Projects/spec.md", isOnline: true)
        let treeFetchesAfterUnlock = service.treeFetchCount
        let readsAfterUnlock = service.readCount
        store.startVaultEvents(profile: profile, isOnline: true)
        try? await Task.sleep(nanoseconds: 160_000_000)
        XCTAssertEqual(store.sseState, .connected)
        XCTAssertEqual(service.treeFetchCount, treeFetchesAfterUnlock)
        XCTAssertEqual(service.readCount, readsAfterUnlock)
        store.stopVaultEvents()
    }
}

// MARK: - Test Doubles

private final class FakeLifecycleNotesService: NativeNotesService, @unchecked Sendable {
    var entries: [NativeVaultTreeEntry] = []
    var noteByPath: [String: NativeNoteDocument] = [:]
    var trashItems: [NativeTrashEntry] = []
    var undoRequireConfirm = false
    var restoreRequiresOverwrite = false
    var treeFetchCount = 0
    var readCount = 0

    func fetchVaults(profile: ServerProfile, hostID: String?) async throws -> [NativeNoteVault] {
        [NativeNoteVault(vaultID: "v1", name: "Docs", hostID: hostID)]
    }

    func fetchVaultTree(profile: ServerProfile, vaultID: String, hostID: String?) async throws -> NativeVaultTreeSnapshot {
        treeFetchCount += 1
        return NativeVaultTreeSnapshot(
            vault: NativeNoteVault(vaultID: vaultID, name: "Docs", hostID: hostID),
            entries: entries
        )
    }

    func readNote(profile: ServerProfile, vaultID: String, vaultName: String?, path: String, hostID: String?) async throws -> NativeNoteDocument {
        readCount += 1
        if let existing = noteByPath[path] {
            return existing
        }
        return NativeNoteDocument(
            vaultID: vaultID,
            vaultName: vaultName,
            hostID: hostID,
            path: path,
            content: "# \(path)",
            version: "ver_default01"
        )
    }

    func toggleTask(profile: ServerProfile, vaultID: String, path: String, line: Int, baseVersion: String, hostID: String?) async -> NativeTaskToggleOutcome {
        .toggled(line: line, checked: true, statusChar: "x", newVersion: "ver_toggled1", recurrenceCreated: false)
    }

    func captureQuickBullet(profile: ServerProfile, vaultID: String, text: String, captureID: String, attachmentIDs: [String]?, hostID: String?) async -> NativeQuickAppendOutcome {
        .savedOnline(path: "daily/today.md", version: "ver_cap11111", created: false)
    }

    func searchNotes(profile: ServerProfile, vaultID: String, query: String, hostID: String?) async throws -> [NativeNoteSearchResult] {
        []
    }

    func createNote(profile: ServerProfile, vaultID: String, vaultName: String?, path: String, content: String, hostID: String?) async throws -> NativeNoteDocument {
        let doc = NativeNoteDocument(
            vaultID: vaultID,
            vaultName: vaultName,
            hostID: hostID,
            path: path,
            content: content,
            version: "ver_created1"
        )
        entries.append(NativeVaultTreeEntry(path: path, isDir: false))
        noteByPath[path] = doc
        return doc
    }

    func createFolder(profile: ServerProfile, vaultID: String, path: String, hostID: String?) async throws -> String {
        entries.append(NativeVaultTreeEntry(path: path, isDir: true))
        return path
    }

    func previewRename(profile: ServerProfile, vaultID: String, fromPath: String, toPath: String, hostID: String?) async throws -> NativeRenamePreview {
        NativeRenamePreview(
            fromPath: fromPath,
            toPath: toPath,
            isDir: !fromPath.hasSuffix(".md"),
            movedFileCount: 1,
            affectedNoteCount: 2,
            totalLinkUpdates: 3,
            affectedNotes: [
                NativeRenameAffectedNote(path: "Index.md", linkCount: 2),
                NativeRenameAffectedNote(path: "Inbox/todo.md", linkCount: 1),
            ]
        )
    }

    func executeRename(profile: ServerProfile, vaultID: String, fromPath: String, toPath: String, updateLinks: Bool, hostID: String?) async throws -> NativeRenameResult {
        entries = entries.map { e in
            let next = NativeNotesTreePathHelper.remapPathOnRename(e.path, fromPath: fromPath, toPath: toPath) ?? e.path
            return NativeVaultTreeEntry(path: next, isDir: e.isDir, pinned: e.pinned, starred: e.starred)
        }
        return NativeRenameResult(
            changeId: "chg_rename_1",
            fromPath: fromPath,
            toPath: toPath,
            isDir: !fromPath.hasSuffix(".md"),
            movedFileCount: 1,
            updatedNotePaths: ["Index.md"],
            totalLinkUpdates: updateLinks ? 3 : 0
        )
    }

    func undoVaultChange(profile: ServerProfile, vaultID: String, changeId: String, confirmConflicts: Bool, hostID: String?) async throws -> NativeUndoChangeResult {
        if undoRequireConfirm && !confirmConflicts {
            return NativeUndoChangeResult(
                ok: false,
                changeId: changeId,
                restoredPaths: [],
                skippedConflicts: [
                    NativeUndoConflict(relPath: "Index.md", currentActor: "web", changedAt: 100, reason: "modified_after_change"),
                ]
            )
        }
        return NativeUndoChangeResult(ok: true, changeId: changeId, restoredPaths: ["Projects/Archive/Kickoff.md"])
    }

    func deleteEntry(profile: ServerProfile, vaultID: String, path: String, baseVersion: String?, hostID: String?) async throws -> String {
        entries.removeAll { NativeNotesTreePathHelper.isPathEqualOrDescendant($0.path, of: path) }
        trashItems.append(
            NativeTrashEntry(
                versionId: "trash_\(UUID().uuidString.prefix(8))",
                relPath: path,
                name: NativeNotesPathPolicy.baseName(of: path),
                size: 42,
                deletedAt: 1234,
                actor: "user"
            )
        )
        return path
    }

    func listTrash(profile: ServerProfile, vaultID: String, hostID: String?) async throws -> [NativeTrashEntry] {
        trashItems
    }

    func restoreTrash(profile: ServerProfile, vaultID: String, versionId: String, path: String?, overwrite: Bool, hostID: String?) async throws -> NativeTrashRestoreResult {
        if restoreRequiresOverwrite && !overwrite {
            throw NativeNotesError.versionConflict(currentVersion: nil, actorLabel: nil, message: "File already exists at destination.")
        }
        trashItems.removeAll { $0.versionId == versionId }
        let target = path ?? "restored.md"
        entries.append(NativeVaultTreeEntry(path: target, isDir: false))
        return NativeTrashRestoreResult(ok: true, relPath: target, versionId: versionId)
    }

    func purgeTrashItem(profile: ServerProfile, vaultID: String, versionId: String, hostID: String?) async throws -> NativeTrashPurgeResult {
        trashItems.removeAll { $0.versionId == versionId }
        return NativeTrashPurgeResult(ok: true, deletedFiles: 1, deletedVersions: 1, freedBlobs: 1)
    }

    func emptyTrash(profile: ServerProfile, vaultID: String, hostID: String?) async throws -> NativeTrashPurgeResult {
        let n = trashItems.count
        trashItems.removeAll()
        return NativeTrashPurgeResult(ok: true, deletedFiles: n, deletedVersions: n, freedBlobs: n)
    }

    func setNotePin(profile: ServerProfile, vaultID: String, path: String, pinned: Bool, hostID: String?) async throws -> Bool {
        pinned
    }

    func setNoteStar(profile: ServerProfile, vaultID: String, path: String, starred: Bool, hostID: String?) async throws -> Bool {
        starred
    }

    func uploadAttachment(profile: ServerProfile, vaultID: String, fileName: String, mimeType: String?, notePath: String?, data: Data, hostID: String?) async throws -> NativeNoteAttachmentUploadResult {
        let safe = NativeNotesPathPolicy.sanitizeAttachmentFileName(fileName)
        return NativeNoteAttachmentUploadResult(
            path: "attachments/\(safe)",
            name: safe,
            size: data.count,
            mtimeMs: 1234,
            embedText: "![[\(safe)]]"
        )
    }

    func subscribeVaultEvents(
        profile: ServerProfile,
        vaultID: String,
        hostID: String?,
        onEvent: @escaping @Sendable (NativeVaultEvent) -> Void
    ) async throws {
        onEvent(.connected(vaultID: vaultID))
        // Suspend until cancelled (simulates open SSE stream).
        try await Task.sleep(nanoseconds: 60_000_000_000)
    }
}

private final class FakeNoteEditorService: NativeNoteEditorService, @unchecked Sendable {
    func saveNote(profile: ServerProfile, vaultID: String, path: String, content: String, baseVersion: String, hostID: String?) async -> NativeNoteSaveOutcome {
        .saved(NativeNoteSavedSnapshot(vaultID: vaultID, hostID: hostID, path: path, content: content, version: "ver_saved999", size: content.utf8.count, mtimeMs: 1, unchanged: false))
    }

    func fetchLatestNote(profile: ServerProfile, vaultID: String, vaultName: String?, path: String, hostID: String?) async throws -> NativeNoteDocument {
        NativeNoteDocument(vaultID: vaultID, vaultName: vaultName, hostID: hostID, path: path, content: "# Latest", version: "ver_latest99")
    }
}
