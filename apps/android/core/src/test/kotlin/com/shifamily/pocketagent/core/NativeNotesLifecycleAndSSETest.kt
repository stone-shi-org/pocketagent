package com.shifamily.pocketagent.core

import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class NativeNotesLifecycleAndSSETest {

    private val profile = ServerProfile(
        id = "srv-pa456-android",
        name = "Home Server",
        urlString = "https://pa.local:8443",
        kind = ServerKind.STANDALONE,
        createdAtEpochMs = 1_700_000_000_000L,
    )

    @Test
    fun pathPolicyRejectsProtectedAndTraversalPathsForCRUDAndRename() {
        assertEquals("Meeting Notes.md", NativeNotesPathPolicy.normalizeNewNotePath("Meeting Notes"))
        assertEquals("Projects/2027/spec.md", NativeNotesPathPolicy.normalizeNewNotePath("spec.md", "Projects/2027"))
        assertEquals("Projects/Sub", NativeNotesPathPolicy.normalizeNewFolderPath("Sub", "Projects"))

        val forbidden = listOf(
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
        )
        for (bad in forbidden) {
            assertNull("Expected note path rejected: $bad", NativeNotesPathPolicy.normalizeNewNotePath(bad))
            assertNull("Expected folder path rejected: $bad", NativeNotesPathPolicy.normalizeNewFolderPath(bad))
        }

        assertEquals(
            "Archive/spec-v2.md",
            NativeNotesPathPolicy.normalizeRenameTargetPath("Projects/spec.md", "Archive/spec-v2", isDir = false),
        )
        assertNull(NativeNotesPathPolicy.normalizeRenameTargetPath("Projects/spec.md", "Projects/spec.md", isDir = false))
        assertNull(NativeNotesPathPolicy.normalizeRenameTargetPath("Projects", "Projects/Nested", isDir = true))
        assertNull(NativeNotesPathPolicy.normalizeRenameTargetPath("Projects/spec.md", ".obsidian/spec.md", isDir = false))
        assertNull(NativeNotesPathPolicy.normalizeRenameTargetPath("Projects/spec.md", "../spec.md", isDir = false))

        assertEquals("hiddenimg.png", NativeNotesPathPolicy.sanitizeAttachmentFileName("../../secret/.hidden\nimg.png"))
        assertEquals("attachment.jpg", NativeNotesPathPolicy.sanitizeAttachmentFileName("...", fallbackExtension = "jpg"))
    }

    @Test
    fun requestBuildersGenerateStandaloneAndHubPathsAndEnforceLimits() {
        val cookie = "pocketagent_sid=tok123"

        val createNote = NativeNotesLifecycleRequestBuilder.createNoteRequest(
            baseUrlString = "https://hub.local",
            hostId = "mac-mini",
            vaultId = "vault_1",
            path = "Inbox/new.md",
            content = "# Hi",
            cookieHeader = cookie,
        )
        assertEquals("POST", createNote?.method)
        assertEquals("https://hub.local/h/mac-mini/api/notes/vaults/vault_1/note", createNote?.url)

        val mkdir = NativeNotesLifecycleRequestBuilder.createFolderRequest(
            baseUrlString = "https://pa.local",
            hostId = null,
            vaultId = "vault_1",
            path = "Projects/Q1",
            cookieHeader = cookie,
        )
        assertEquals("POST", mkdir?.method)
        assertEquals("https://pa.local/api/doc-workspaces/vault_1/files/mkdir", mkdir?.url)

        val preview = NativeNotesLifecycleRequestBuilder.previewRenameRequest(
            baseUrlString = "https://hub.local",
            hostId = "h1",
            vaultId = "vault_1",
            fromPath = "a.md",
            toPath = "b.md",
            cookieHeader = cookie,
        )
        assertEquals("https://hub.local/h/h1/api/notes/vaults/vault_1/rename/preview", preview?.url)

        val rename = NativeNotesLifecycleRequestBuilder.executeRenameRequest(
            baseUrlString = "https://hub.local",
            hostId = "h1",
            vaultId = "vault_1",
            fromPath = "a.md",
            toPath = "b.md",
            updateLinks = true,
            cookieHeader = cookie,
        )
        assertEquals("https://hub.local/h/h1/api/notes/vaults/vault_1/rename", rename?.url)

        val undo = NativeNotesLifecycleRequestBuilder.undoVaultChangeRequest(
            baseUrlString = "https://hub.local",
            hostId = "h1",
            vaultId = "vault_1",
            changeId = "chg_42",
            confirmConflicts = false,
            cookieHeader = cookie,
        )
        assertEquals("https://hub.local/h/h1/api/notes/vaults/vault_1/changes/chg_42/undo", undo?.url)

        val del = NativeNotesLifecycleRequestBuilder.deleteFileRequest(
            baseUrlString = "https://pa.local",
            hostId = null,
            vaultId = "vault_1",
            path = "Inbox/old.md",
            baseVersion = "v12345678",
            cookieHeader = cookie,
        )
        assertEquals("DELETE", del?.method)
        assertTrue(del?.url?.contains("/api/doc-workspaces/vault_1/files?path=Inbox%2Fold.md&baseVersion=v12345678") == true)

        val trashList = NativeNotesLifecycleRequestBuilder.listTrashRequest(
            baseUrlString = "https://pa.local",
            hostId = null,
            vaultId = "vault_1",
            cookieHeader = cookie,
        )
        assertEquals("GET", trashList?.method)
        assertEquals("https://pa.local/api/doc-workspaces/vault_1/trash", trashList?.url)

        val restore = NativeNotesLifecycleRequestBuilder.restoreTrashRequest(
            baseUrlString = "https://pa.local",
            hostId = null,
            vaultId = "vault_1",
            versionId = "ver_1",
            path = "Inbox/old.md",
            overwrite = true,
            cookieHeader = cookie,
        )
        assertEquals("https://pa.local/api/doc-workspaces/vault_1/trash/restore", restore?.url)

        val purge = NativeNotesLifecycleRequestBuilder.purgeTrashItemRequest(
            baseUrlString = "https://pa.local",
            hostId = null,
            vaultId = "vault_1",
            versionId = "ver_1",
            cookieHeader = cookie,
        )
        assertEquals("DELETE", purge?.method)
        assertEquals("https://pa.local/api/doc-workspaces/vault_1/trash/ver_1", purge?.url)

        val empty = NativeNotesLifecycleRequestBuilder.emptyTrashRequest(
            baseUrlString = "https://pa.local",
            hostId = null,
            vaultId = "vault_1",
            cookieHeader = cookie,
        )
        assertEquals("DELETE", empty?.method)
        assertEquals("https://pa.local/api/doc-workspaces/vault_1/trash", empty?.url)

        val pin = NativeNotesLifecycleRequestBuilder.setNotePinRequest(
            baseUrlString = "https://pa.local",
            hostId = null,
            vaultId = "vault_1",
            path = "a.md",
            pinned = true,
            cookieHeader = cookie,
        )
        assertEquals("https://pa.local/api/notes/vaults/vault_1/pin", pin?.url)

        val star = NativeNotesLifecycleRequestBuilder.setNoteStarRequest(
            baseUrlString = "https://pa.local",
            hostId = null,
            vaultId = "vault_1",
            path = "a.md",
            starred = true,
            cookieHeader = cookie,
        )
        assertEquals("https://pa.local/api/notes/vaults/vault_1/star", star?.url)

        val attach = NativeNotesLifecycleRequestBuilder.uploadAttachmentRequest(
            baseUrlString = "https://hub.local",
            hostId = "h1",
            vaultId = "vault_1",
            fileName = "diagram.png",
            mimeType = "image/png",
            notePath = "Projects/spec.md",
            bytes = byteArrayOf(0x89.toByte(), 0x50, 0x4E, 0x47),
            cookieHeader = cookie,
        )
        assertEquals("POST", attach?.method)
        assertEquals("image/png", attach?.headers?.get("Content-Type"))
        assertTrue(attach?.url?.contains("/h/h1/api/notes/vaults/vault_1/attachments?name=diagram.png&notePath=Projects%2Fspec.md") == true)

        assertNull(
            NativeNotesLifecycleRequestBuilder.uploadAttachmentRequest(
                baseUrlString = "https://pa.local",
                hostId = null,
                vaultId = "vault_1",
                fileName = "empty.png",
                mimeType = "image/png",
                bytes = ByteArray(0),
                cookieHeader = cookie,
            ),
        )
        assertNull(
            NativeNotesLifecycleRequestBuilder.uploadAttachmentRequest(
                baseUrlString = "https://pa.local",
                hostId = null,
                vaultId = "vault_1",
                fileName = "huge.bin",
                mimeType = "application/octet-stream",
                bytes = ByteArray(NativeNotesAttachmentLimits.MAX_ATTACHMENT_UPLOAD_BYTES + 1),
                cookieHeader = cookie,
            ),
        )

        val sse = NativeNotesLifecycleRequestBuilder.vaultEventsRequest(
            baseUrlString = "https://hub.local",
            hostId = "h1",
            vaultId = "vault_1",
            cookieHeader = cookie,
        )
        assertEquals("GET", sse?.method)
        assertEquals("text/event-stream", sse?.headers?.get("Accept"))
        assertEquals("https://hub.local/h/h1/api/notes/vaults/vault_1/events", sse?.url)

        assertNull(NativeNotesLifecycleRequestBuilder.createNoteRequest("https://pa.local", null, "v1", ".obsidian/x.md", "", cookie))
        assertNull(NativeNotesLifecycleRequestBuilder.createFolderRequest("https://pa.local", null, "v1", ".git/hooks", cookie))
        assertNull(NativeNotesLifecycleRequestBuilder.deleteFileRequest("https://pa.local", null, "v1", "../escape.md", null, cookie))
    }

    @Test
    fun vaultSSEParserHandlesHeartbeatsCRLFMultiLineMalformedAndForbiddenPaths() {
        val parser = NativeVaultSSEParser()

        assertNull(parser.feedLine(": ping"))
        assertNull(parser.feedLine(""))

        assertNull(parser.feedLine("data: {\"type\":\"connected\",\"vaultId\":\"v1\"}\r"))
        assertEquals(NativeVaultEvent.Connected("v1"), parser.feedLine("\r"))

        assertNull(parser.feedLine("data: {\"type\":\"file_changed\",\"vaultId\":\"v1\","))
        assertNull(parser.feedLine("data: \"path\":\"Projects/spec.md\",\"version\":\"ver_22222222\",\"actorLabel\":\"Agent\",\"created\":false}"))
        val changed = parser.feedLine("") as? NativeVaultEvent.FileChanged
        assertNotNull(changed)
        assertEquals("v1", changed!!.vaultId)
        assertEquals("Projects/spec.md", changed.path)
        assertEquals("ver_22222222", changed.version)
        assertEquals("Agent", changed.actorLabel)
        assertFalse(changed.created)

        // Malformed JSON safely skipped.
        assertNull(parser.feedLine("data: {broken"))
        assertNull(parser.feedLine(""))

        // Protected `.obsidian/` path rejected.
        assertNull(parser.feedLine("data: {\"type\":\"file_changed\",\"vaultId\":\"v1\",\"path\":\".obsidian/app.json\",\"version\":\"v9\"}"))
        assertNull(parser.feedLine(""))

        assertNull(parser.feedLine("data: {\"type\":\"file_renamed\",\"vaultId\":\"v1\",\"fromPath\":\"a.md\",\"toPath\":\"b.md\",\"actorLabel\":\"Web\"}"))
        val renamed = parser.feedLine("") as? NativeVaultEvent.FileRenamed
        assertEquals("a.md", renamed?.fromPath)
        assertEquals("b.md", renamed?.toPath)

        assertNull(parser.feedLine("data: {\"type\":\"file_deleted\",\"vaultId\":\"v1\",\"path\":\"b.md\",\"actorLabel\":\"Web\"}"))
        val deleted = parser.feedLine("") as? NativeVaultEvent.FileDeleted
        assertEquals("b.md", deleted?.path)

        assertNull(parser.feedLine("data: {\"type\":\"annotations_changed\",\"vaultId\":\"v1\",\"path\":\"Projects/spec.md\"}"))
        val ann = parser.feedLine("") as? NativeVaultEvent.AnnotationsChanged
        assertEquals("Projects/spec.md", ann?.path)
    }

    @Test
    fun insertAttachmentEmbedFormatsNewlinesCleanly() {
        val mid = NativeMarkdownEditorFormatter.insertAttachmentEmbed(
            embedText = "![[diagram.png]]",
            text = "Hello world",
            selectionLocationUtf16 = 5,
            selectionLengthUtf16 = 0,
        )
        assertEquals("Hello\n![[diagram.png]]\n world", mid.text)

        val blankLine = NativeMarkdownEditorFormatter.insertAttachmentEmbed(
            embedText = "![[photo.jpg]]",
            text = "# Title\n\nBody",
            selectionLocationUtf16 = 8,
            selectionLengthUtf16 = 0,
        )
        assertEquals("# Title\n![[photo.jpg]]\nBody", blankLine.text)
    }

    @Test
    fun storeCRUDRenameUndoTrashPinStarFilterAndUpload() = runBlocking {
        val service = FakeLifecycleNotesService()
        val prefs = NativeNotesTreePreferences(InMemoryNativeNotesTreePreferenceStore())
        val store = NativeNotesBrowserStore(service = service)

        service.entries = mutableListOf(
            NativeVaultTreeEntry(path = "Projects/spec.md", isDir = false, pinned = false, starred = false),
            NativeVaultTreeEntry(path = "Inbox/todo.md", isDir = false, pinned = true, starred = false),
        )
        store.openVault(profile = profile, vaultId = "v1", vaultName = "Docs", hostId = null, isOnline = true)

        // 1. Create folder & note.
        val folder = store.createFolder(profile, rawPath = "Archive", parentFolder = "Projects", treePreferences = prefs)
        assertEquals("Projects/Archive", folder)
        val afterFolder = prefs.load(profile.id, null, "v1", isLocked = false)
        assertTrue("Projects" in afterFolder.expandedFolderPaths)
        assertTrue("Projects/Archive" in afterFolder.expandedFolderPaths)

        val created = store.createNote(profile, rawPath = "Kickoff", parentFolder = "Projects/Archive", treePreferences = prefs)
        assertEquals("Projects/Archive/Kickoff.md", created?.path)
        assertEquals("Projects/Archive/Kickoff.md", store.currentState.activeDocument?.path)
        assertEquals("Projects/Archive/Kickoff.md", prefs.load(profile.id, null, "v1", isLocked = false).lastOpenedNotePath)

        // Protected path rejected.
        assertNull(store.createNote(profile, rawPath = ".obsidian/hack.md", treePreferences = prefs))
        assertNotNull(store.currentState.errorMessage)

        // 2. Pin/Star + virtual filter.
        assertTrue(store.toggleStar(profile, "Projects/spec.md"))
        assertEquals(1, store.currentState.starredCount)
        assertEquals(1, store.currentState.pinnedCount)
        store.setTreeFilter(NativeVaultTreeFilter.STARRED)
        assertEquals(listOf("Projects/spec.md"), store.currentState.filteredTreeNodes.map { it.path })
        store.setTreeFilter(NativeVaultTreeFilter.PINNED)
        assertEquals(listOf("Inbox/todo.md"), store.currentState.filteredTreeNodes.map { it.path })
        store.setTreeFilter(NativeVaultTreeFilter.ALL)

        // 3. Rename preview -> execute -> prefs remapped -> 1-tap Undo with conflict retry.
        val preview = store.previewRename(profile, "Projects/Archive", "Projects/Done")
        assertEquals(2, preview?.affectedNoteCount)

        val renameRes = store.executeRename(profile, "Projects/Archive", "Projects/Done", updateLinks = true, treePreferences = prefs)
        assertEquals("chg_rename_1", renameRes?.changeId)
        assertEquals("Projects/Done/Kickoff.md", store.currentState.activeDocument?.path)
        assertNotNull(store.currentState.undoToast)
        val remappedPrefs = prefs.load(profile.id, null, "v1", isLocked = false)
        assertTrue("Projects/Done" in remappedPrefs.expandedFolderPaths)
        assertFalse("Projects/Archive" in remappedPrefs.expandedFolderPaths)
        assertEquals("Projects/Done/Kickoff.md", remappedPrefs.lastOpenedNotePath)

        service.undoRequireConfirm = true
        val conflictUndo = store.undoLastChange(profile, confirmConflicts = false, treePreferences = prefs)
        assertEquals(false, conflictUndo?.ok)
        assertEquals(1, conflictUndo?.skippedConflicts?.size)
        assertNotNull(store.currentState.undoToast)

        val forcedUndo = store.undoLastChange(profile, confirmConflicts = true, treePreferences = prefs)
        assertEquals(true, forcedUndo?.ok)
        assertNull(store.currentState.undoToast)
        assertEquals("Projects/Archive/Kickoff.md", store.currentState.activeDocument?.path)
        assertEquals("Projects/Archive/Kickoff.md", prefs.load(profile.id, null, "v1", isLocked = false).lastOpenedNotePath)

        // 4. Soft-delete to Trash -> prune prefs -> restore (409 overwrite guard) -> purge & empty.
        assertTrue(store.deleteEntry(profile, "Projects/Archive/Kickoff.md", treePreferences = prefs))
        assertNull(store.currentState.activeDocument)
        assertNull(prefs.load(profile.id, null, "v1", isLocked = false).lastOpenedNotePath)

        store.loadTrash(profile)
        assertEquals(1, store.currentState.trashEntries.size)
        val item = store.currentState.trashEntries[0]

        service.restoreRequiresOverwrite = true
        val firstRestore = store.restoreTrashEntry(profile, item, overwrite = false)
        assertTrue(firstRestore.exceptionOrNull() is NativeNotesError.VersionConflict)
        val overwriteRestore = store.restoreTrashEntry(profile, item, overwrite = true)
        assertEquals("Projects/Archive/Kickoff.md", overwriteRestore.getOrNull()?.relPath)
        assertTrue(store.currentState.trashEntries.isEmpty())

        service.trashItems.addAll(
            listOf(
                NativeTrashEntry("v_a", "a.md", "a.md", 10, 1L, "web"),
                NativeTrashEntry("v_b", "b.md", "b.md", 12, 2L, "web"),
            ),
        )
        store.loadTrash(profile)
        assertEquals(2, store.currentState.trashEntries.size)
        assertTrue(store.purgeTrashEntry(profile, "v_a"))
        assertEquals(listOf("v_b"), store.currentState.trashEntries.map { it.versionId })
        assertTrue(store.emptyTrash(profile))
        assertTrue(store.currentState.trashEntries.isEmpty())

        // 5. Attachment upload.
        val uploaded = store.uploadAttachment(profile, "diagram.png", "image/png", byteArrayOf(0x89.toByte(), 0x50, 0x4E, 0x47))
        assertEquals("![[diagram.png]]", uploaded?.effectiveEmbedText)
    }

    @Test
    fun vaultSSELiveReloadCleanVsDirtyAndTeardownOnLockSwitchLogout() = runTest {
        val service = FakeLifecycleNotesService()
        val store = NativeNotesBrowserStore(service = service, scope = backgroundScope)
        val editorStore = NativeNoteEditorStore(service = FakeNoteEditorService())

        service.entries = mutableListOf(NativeVaultTreeEntry(path = "Projects/spec.md", isDir = false))
        service.noteByPath["Projects/spec.md"] = NativeNoteDocument.fromRaw(
            vaultId = "v1",
            vaultName = "Docs",
            hostId = null,
            path = "Projects/spec.md",
            content = "# Spec v1",
            version = "ver_11111111",
        )
        store.openVault(profile, "v1", "Docs", null, initialNotePath = "Projects/spec.md", isOnline = true)
        assertEquals("# Spec v1", store.currentState.activeDocument?.content)

        store.isActiveNoteDirtyProvider = { v, h, p ->
            val ed = editorStore.currentState
            ed.matches(v, h, p) && ed.hasUnsavedChanges
        }
        store.onCleanActiveNoteReloaded = { doc -> editorStore.syncCleanExternalUpdate(doc) }

        assertTrue(editorStore.beginEditing(store.currentState.activeDocument!!))
        assertFalse(editorStore.currentState.isDirty)

        // 1. Self-save version echo is a no-op.
        val readsBeforeEcho = service.readCount
        store.handleVaultEvent(
            NativeVaultEvent.FileChanged("v1", "Projects/spec.md", "ver_11111111", 9, 1.0, "user", "You", 1L, false),
            profile,
            coroutineScope = backgroundScope,
        )
        testScheduler.advanceUntilIdle()
        assertEquals(readsBeforeEcho, service.readCount)

        // 2. Remote change while clean auto-reloads in place without toggling isLoadingNote and syncs clean editor.
        service.noteByPath["Projects/spec.md"] = NativeNoteDocument.fromRaw(
            vaultId = "v1",
            vaultName = "Docs",
            hostId = null,
            path = "Projects/spec.md",
            content = "# Spec v2 from Agent",
            version = "ver_22222222",
        )
        store.handleVaultEvent(
            NativeVaultEvent.FileChanged("v1", "Projects/spec.md", "ver_22222222", 19, 2.0, "agent", "Agent", 2L, false),
            profile,
            coroutineScope = this,
        )
        testScheduler.advanceUntilIdle()
        assertFalse(store.currentState.isLoadingNote)
        assertEquals("# Spec v2 from Agent", store.currentState.activeDocument?.content)
        assertEquals("# Spec v2 from Agent", editorStore.currentState.draftText)
        assertFalse(editorStore.currentState.isDirty)
        assertNull(store.currentState.remoteUpdateNotice)

        // 3. Remote change while dirty preserves draftText and shows non-destructive banner.
        editorStore.updateDraftText("# My unsaved local edit")
        assertTrue(editorStore.currentState.isDirty)
        service.noteByPath["Projects/spec.md"] = NativeNoteDocument.fromRaw(
            vaultId = "v1",
            vaultName = "Docs",
            hostId = null,
            path = "Projects/spec.md",
            content = "# Spec v3 from Obsidian",
            version = "ver_33333333",
        )
        store.handleVaultEvent(
            NativeVaultEvent.FileChanged("v1", "Projects/spec.md", "ver_33333333", 23, 3.0, "external", "Obsidian", 3L, false),
            profile,
            coroutineScope = backgroundScope,
        )
        testScheduler.advanceUntilIdle()
        assertEquals("# My unsaved local edit", editorStore.currentState.draftText)
        assertEquals("Obsidian", store.currentState.remoteUpdateNotice?.actorLabel)
        assertEquals("ver_33333333", store.currentState.remoteUpdateNotice?.version)

        val compared = store.fetchServerContentForRemoteCompare(profile)
        assertEquals("# Spec v3 from Obsidian", compared?.content)
        assertEquals("# Spec v3 from Obsidian", store.currentState.remoteUpdateNotice?.serverContent)
        assertEquals("# My unsaved local edit", editorStore.currentState.draftText)

        val reloaded = store.reloadActiveNoteFromRemoteNotice(profile)
        assertEquals("# Spec v3 from Obsidian", reloaded?.content)
        editorStore.applyRemoteReload(reloaded!!)
        assertEquals("# Spec v3 from Obsidian", editorStore.currentState.draftText)
        assertFalse(editorStore.currentState.isDirty)
        assertNull(store.currentState.remoteUpdateNotice)

        // 4. Start SSE -> App Lock / server switch / logout immediately disconnect SSE and wipe state.
        store.startVaultEvents(profile, isOnline = true, coroutineScope = backgroundScope)
        testScheduler.runCurrent()
        assertEquals(NativeVaultSSEState.Connected, store.currentState.sseState)

        store.setLocked(true)
        assertEquals(NativeVaultSSEState.Disconnected, store.currentState.sseState)
        assertNull(store.currentState.activeDocument)
        assertNull(store.currentState.undoToast)
        assertTrue(store.currentState.trashEntries.isEmpty())
        assertNull(store.currentState.remoteUpdateNotice)

        // Locked store refuses starting SSE.
        store.startVaultEvents(profile, isOnline = true, coroutineScope = backgroundScope)
        assertEquals(NativeVaultSSEState.Disconnected, store.currentState.sseState)

        store.setLocked(false)
        store.openVault(profile, "v1", "Docs", null, isOnline = true)
        store.startVaultEvents(profile, isOnline = true, coroutineScope = backgroundScope)
        testScheduler.runCurrent()
        assertEquals(NativeVaultSSEState.Connected, store.currentState.sseState)

        store.handleServerSwitched()
        assertEquals(NativeVaultSSEState.Disconnected, store.currentState.sseState)
        assertTrue(store.currentState.entries.isEmpty())

        store.openVault(profile, "v1", "Docs", null, isOnline = true)
        store.startVaultEvents(profile, isOnline = true, coroutineScope = backgroundScope)
        testScheduler.runCurrent()
        assertEquals(NativeVaultSSEState.Connected, store.currentState.sseState)

        store.setAuthenticated(false)
        assertEquals(NativeVaultSSEState.Disconnected, store.currentState.sseState)
        assertNull(store.currentState.activeVault)
    }

    @OptIn(ExperimentalCoroutinesApi::class)
    @Test
    fun vaultSSEReconnectAfterGapResyncsTreeCleanNoteAndDirtyBannerWithoutSpuriousFirstConnectResync() = runTest {
        val service = FakeLifecycleNotesService()
        val store = NativeNotesBrowserStore(service = service, scope = backgroundScope)
        val editorStore = NativeNoteEditorStore(service = FakeNoteEditorService())

        service.entries = mutableListOf(NativeVaultTreeEntry(path = "Projects/spec.md", isDir = false))
        service.noteByPath["Projects/spec.md"] = NativeNoteDocument.fromRaw(
            vaultId = "v1",
            vaultName = "Docs",
            hostId = null,
            path = "Projects/spec.md",
            content = "# Spec v1",
            version = "ver_11111111",
        )
        store.openVault(profile, "v1", "Docs", null, initialNotePath = "Projects/spec.md", isOnline = true)

        store.isActiveNoteDirtyProvider = { v, h, p ->
            val ed = editorStore.currentState
            ed.matches(v, h, p) && ed.hasUnsavedChanges
        }
        store.onCleanActiveNoteReloaded = { doc -> editorStore.syncCleanExternalUpdate(doc) }
        assertTrue(editorStore.beginEditing(store.currentState.activeDocument!!))

        // 1. First SSE connect for this vault must NOT spuriously resync tree or open note.
        val treeFetchesAfterOpen = service.treeFetchCount
        val readsAfterOpen = service.readCount
        store.startVaultEvents(profile, isOnline = true, coroutineScope = backgroundScope)
        testScheduler.advanceTimeBy(200L)
        testScheduler.runCurrent()
        assertEquals(NativeVaultSSEState.Connected, store.currentState.sseState)
        assertEquals(treeFetchesAfterOpen, service.treeFetchCount)
        assertEquals(readsAfterOpen, service.readCount)

        // 2. Simulate backgrounding gap (`stopVaultEvents`), external edits while SSE is down,
        //    then foreground (`startVaultEvents`): tree refreshes and clean note reloads preserving scroll.
        store.stopVaultEvents()
        assertEquals(NativeVaultSSEState.Disconnected, store.currentState.sseState)

        service.entries.add(NativeVaultTreeEntry(path = "Inbox/missed-while-backgrounded.md", isDir = false))
        service.noteByPath["Projects/spec.md"] = NativeNoteDocument.fromRaw(
            vaultId = "v1",
            vaultName = "Docs",
            hostId = null,
            path = "Projects/spec.md",
            content = "# Spec v2 edited while backgrounded",
            version = "ver_22222222",
            lastActor = "Agent",
        )

        store.startVaultEvents(profile, isOnline = true, coroutineScope = backgroundScope)
        testScheduler.advanceTimeBy(200L)
        testScheduler.runCurrent()
        assertEquals(NativeVaultSSEState.Connected, store.currentState.sseState)
        assertEquals(treeFetchesAfterOpen + 1, service.treeFetchCount)
        assertEquals(readsAfterOpen + 1, service.readCount)
        assertTrue(store.currentState.entries.any { it.path == "Inbox/missed-while-backgrounded.md" })
        assertFalse(store.currentState.isLoadingNote)
        assertEquals("# Spec v2 edited while backgrounded", store.currentState.activeDocument?.content)
        assertEquals("ver_22222222", store.currentState.activeDocument?.version)
        assertEquals("# Spec v2 edited while backgrounded", editorStore.currentState.draftText)
        assertFalse(editorStore.currentState.isDirty)
        assertNull(store.currentState.remoteUpdateNotice)

        // 3. Reconnect gap with a dirty draft and NO remote edit -> no false banner, draft intact.
        editorStore.updateDraftText("# Local unsaved draft")
        assertTrue(editorStore.currentState.isDirty)
        store.stopVaultEvents()
        store.startVaultEvents(profile, isOnline = true, coroutineScope = backgroundScope)
        testScheduler.advanceTimeBy(200L)
        testScheduler.runCurrent()
        assertEquals("# Local unsaved draft", editorStore.currentState.draftText)
        assertNull(store.currentState.remoteUpdateNotice)

        // 4. Reconnect gap with a dirty draft AND remote edit while SSE was down ->
        //    tree refreshes and non-destructive "Updated remotely" banner appears without clobbering draft.
        store.stopVaultEvents()
        service.entries.add(NativeVaultTreeEntry(path = "Inbox/second-gap.md", isDir = false))
        service.noteByPath["Projects/spec.md"] = NativeNoteDocument.fromRaw(
            vaultId = "v1",
            vaultName = "Docs",
            hostId = null,
            path = "Projects/spec.md",
            content = "# Spec v3 from Obsidian during gap",
            version = "ver_33333333",
            lastActor = "Obsidian",
        )

        store.startVaultEvents(profile, isOnline = true, coroutineScope = backgroundScope)
        testScheduler.advanceTimeBy(200L)
        testScheduler.runCurrent()
        assertTrue(store.currentState.entries.any { it.path == "Inbox/second-gap.md" })
        assertEquals("# Local unsaved draft", editorStore.currentState.draftText)
        assertTrue(editorStore.currentState.isDirty)
        assertEquals("# Spec v2 edited while backgrounded", store.currentState.activeDocument?.content)
        assertEquals("Obsidian", store.currentState.remoteUpdateNotice?.actorLabel)
        assertEquals("ver_33333333", store.currentState.remoteUpdateNotice?.version)
        assertEquals("# Spec v3 from Obsidian during gap", store.currentState.remoteUpdateNotice?.serverContent)

        // 5. First connect on a different vault ("v2") does NOT spuriously resync.
        store.openVault(profile, "v2", "Other", null, isOnline = true)
        val treeFetchesAfterV2Open = service.treeFetchCount
        store.startVaultEvents(profile, isOnline = true, coroutineScope = backgroundScope)
        testScheduler.advanceTimeBy(200L)
        testScheduler.runCurrent()
        assertEquals(NativeVaultSSEState.Connected, store.currentState.sseState)
        assertEquals(treeFetchesAfterV2Open, service.treeFetchCount)

        // 6. Security boundary (App Lock) wipes remembered connected vaults so fresh connect post-unlock does not spuriously resync.
        store.setLocked(true)
        assertEquals(NativeVaultSSEState.Disconnected, store.currentState.sseState)
        store.setLocked(false)
        store.openVault(profile, "v1", "Docs", null, initialNotePath = "Projects/spec.md", isOnline = true)
        val treeFetchesAfterUnlock = service.treeFetchCount
        val readsAfterUnlock = service.readCount
        store.startVaultEvents(profile, isOnline = true, coroutineScope = backgroundScope)
        testScheduler.advanceTimeBy(200L)
        testScheduler.runCurrent()
        assertEquals(NativeVaultSSEState.Connected, store.currentState.sseState)
        assertEquals(treeFetchesAfterUnlock, service.treeFetchCount)
        assertEquals(readsAfterUnlock, service.readCount)
        store.stopVaultEvents()
    }

    private class FakeLifecycleNotesService : NativeNotesService {
        var entries = mutableListOf<NativeVaultTreeEntry>()
        val noteByPath = mutableMapOf<String, NativeNoteDocument>()
        val trashItems = mutableListOf<NativeTrashEntry>()
        var undoRequireConfirm = false
        var restoreRequiresOverwrite = false
        var treeFetchCount = 0
        var readCount = 0

        override suspend fun fetchVaults(profile: ServerProfile, hostId: String?) =
            listOf(NativeNoteVault(vaultId = "v1", name = "Docs", hostId = hostId))

        override suspend fun fetchVaultTree(profile: ServerProfile, vaultId: String, hostId: String?): NativeVaultTreeSnapshot {
            treeFetchCount += 1
            return NativeVaultTreeSnapshot(
                NativeNoteVault(vaultId = vaultId, name = "Docs", hostId = hostId),
                entries.toList(),
            )
        }

        override suspend fun readNote(profile: ServerProfile, vaultId: String, vaultName: String?, path: String, hostId: String?): NativeNoteDocument {
            readCount += 1
            return noteByPath[path] ?: NativeNoteDocument.fromRaw(
                vaultId = vaultId,
                vaultName = vaultName,
                hostId = hostId,
                path = path,
                content = "# $path",
                version = "ver_default01",
            )
        }

        override suspend fun toggleTask(profile: ServerProfile, vaultId: String, path: String, line: Int, baseVersion: String, hostId: String?) =
            NativeTaskToggleOutcome.Toggled(line, true, "x", "ver_toggled1", false)

        override suspend fun captureQuickBullet(profile: ServerProfile, vaultId: String, text: String, captureId: String, attachmentIds: List<String>, hostId: String?) =
            NativeQuickAppendOutcome.SavedOnline("daily/today.md", "ver_cap11111", false)

        override suspend fun searchNotes(profile: ServerProfile, vaultId: String, query: String, hostId: String?) =
            emptyList<NativeNoteSearchResult>()

        override suspend fun createNote(profile: ServerProfile, vaultId: String, vaultName: String?, path: String, content: String, hostId: String?): NativeNoteDocument {
            val doc = NativeNoteDocument.fromRaw(vaultId, vaultName, hostId, path, content = content, version = "ver_created1")
            entries.add(NativeVaultTreeEntry(path = path, isDir = false))
            noteByPath[path] = doc
            return doc
        }

        override suspend fun createFolder(profile: ServerProfile, vaultId: String, path: String, hostId: String?): String {
            entries.add(NativeVaultTreeEntry(path = path, isDir = true))
            return path
        }

        override suspend fun previewRename(profile: ServerProfile, vaultId: String, fromPath: String, toPath: String, hostId: String?) =
            NativeRenamePreview(
                fromPath = fromPath,
                toPath = toPath,
                isDir = !fromPath.endsWith(".md"),
                movedFileCount = 1,
                affectedNoteCount = 2,
                totalLinkUpdates = 3,
                affectedNotes = listOf(
                    NativeRenameAffectedNote("Index.md", 2),
                    NativeRenameAffectedNote("Inbox/todo.md", 1),
                ),
            )

        override suspend fun executeRename(profile: ServerProfile, vaultId: String, fromPath: String, toPath: String, updateLinks: Boolean, hostId: String?): NativeRenameResult {
            entries = entries.map { e ->
                val next = NativeNotesTreePathHelper.remapPathOnRename(e.path, fromPath, toPath) ?: e.path
                e.copy(path = next)
            }.toMutableList()
            return NativeRenameResult(
                changeId = "chg_rename_1",
                fromPath = fromPath,
                toPath = toPath,
                isDir = !fromPath.endsWith(".md"),
                movedFileCount = 1,
                updatedNotePaths = listOf("Index.md"),
                totalLinkUpdates = if (updateLinks) 3 else 0,
            )
        }

        override suspend fun undoVaultChange(profile: ServerProfile, vaultId: String, changeId: String, confirmConflicts: Boolean, hostId: String?): NativeUndoChangeResult {
            if (undoRequireConfirm && !confirmConflicts) {
                return NativeUndoChangeResult(
                    ok = false,
                    changeId = changeId,
                    restoredPaths = emptyList(),
                    skippedConflicts = listOf(NativeUndoConflict("Index.md", "web", 100L, "modified_after_change")),
                )
            }
            return NativeUndoChangeResult(ok = true, changeId = changeId, restoredPaths = listOf("Projects/Archive/Kickoff.md"))
        }

        override suspend fun deleteEntry(profile: ServerProfile, vaultId: String, path: String, baseVersion: String?, hostId: String?): String {
            entries.removeAll { NativeNotesTreePathHelper.isPathEqualOrDescendant(it.path, path) }
            trashItems.add(NativeTrashEntry("trash_${trashItems.size + 1}", path, NativeNotesPathPolicy.baseName(path), 42, 1234L, "user"))
            return path
        }

        override suspend fun listTrash(profile: ServerProfile, vaultId: String, hostId: String?) = trashItems.toList()

        override suspend fun restoreTrash(profile: ServerProfile, vaultId: String, versionId: String, path: String?, overwrite: Boolean, hostId: String?): NativeTrashRestoreResult {
            if (restoreRequiresOverwrite && !overwrite) {
                throw NativeNotesError.VersionConflict(currentVersion = null, actorLabel = null, detail = "File already exists at destination.")
            }
            trashItems.removeAll { it.versionId == versionId }
            val target = path ?: "restored.md"
            entries.add(NativeVaultTreeEntry(path = target, isDir = false))
            return NativeTrashRestoreResult(ok = true, relPath = target, versionId = versionId)
        }

        override suspend fun purgeTrashItem(profile: ServerProfile, vaultId: String, versionId: String, hostId: String?): NativeTrashPurgeResult {
            trashItems.removeAll { it.versionId == versionId }
            return NativeTrashPurgeResult(ok = true, deletedFiles = 1, deletedVersions = 1, freedBlobs = 1)
        }

        override suspend fun emptyTrash(profile: ServerProfile, vaultId: String, hostId: String?): NativeTrashPurgeResult {
            val n = trashItems.size
            trashItems.clear()
            return NativeTrashPurgeResult(ok = true, deletedFiles = n, deletedVersions = n, freedBlobs = n)
        }

        override suspend fun setNotePin(profile: ServerProfile, vaultId: String, path: String, pinned: Boolean, hostId: String?) = pinned

        override suspend fun setNoteStar(profile: ServerProfile, vaultId: String, path: String, starred: Boolean, hostId: String?) = starred

        override suspend fun uploadAttachment(profile: ServerProfile, vaultId: String, fileName: String, mimeType: String?, notePath: String?, bytes: ByteArray, hostId: String?): NativeNoteAttachmentUploadResult {
            val safe = NativeNotesPathPolicy.sanitizeAttachmentFileName(fileName)
            return NativeNoteAttachmentUploadResult(
                path = "attachments/$safe",
                name = safe,
                size = bytes.size,
                mtimeMs = 1234.0,
                embedText = "![[$safe]]",
            )
        }

        override suspend fun subscribeVaultEvents(
            profile: ServerProfile,
            vaultId: String,
            hostId: String?,
            onEvent: (NativeVaultEvent) -> Unit,
        ) {
            onEvent(NativeVaultEvent.Connected(vaultId))
            delay(60_000L)
        }
    }

    private class FakeNoteEditorService : NativeNoteEditorService {
        override suspend fun saveNote(profile: ServerProfile, vaultId: String, path: String, content: String, baseVersion: String, hostId: String?) =
            NativeNoteSaveOutcome.Saved(
                NativeNoteSavedSnapshot(vaultId, hostId, path, content, "ver_saved999", content.toByteArray().size, 1.0, false),
            )

        override suspend fun fetchLatestNote(profile: ServerProfile, vaultId: String, vaultName: String?, path: String, hostId: String?) =
            NativeNoteDocument.fromRaw(vaultId, vaultName, hostId, path, content = "# Latest", version = "ver_latest99")
    }
}
