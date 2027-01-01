package com.shifamily.pocketagent.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class NativeNotesTreePreferencesTest {

    private class SpyTreePrefStore(initialRaw: String? = null) : NativeNotesTreePreferenceStore {
        private var raw: String? = initialRaw
        var loadCalls: Int = 0
        var saveCalls: Int = 0

        override fun loadRawJson(): String? {
            loadCalls += 1
            return raw
        }

        override fun saveRawJson(rawJson: String?) {
            saveCalls += 1
            raw = rawJson
        }

        fun peekRaw(): String? = raw
    }

    @Test
    fun brandNewVaultStartsCollapsedWithoutAutoExpandingArtifacts() {
        val prefs = NativeNotesTreePreferences(InMemoryNativeNotesTreePreferenceStore())
        val loaded = prefs.load(serverId = "srv-1", hostId = null, vaultId = "main", isLocked = false)

        assertTrue(loaded.expandedFolderPaths.isEmpty())
        assertNull(loaded.lastOpenedNotePath)
        assertNull(loaded.showsTreeSidebar)

        val entries = listOf(
            NativeVaultTreeEntry(path = "artifacts", isDir = true),
            NativeVaultTreeEntry(path = "artifacts/out.md", isDir = false),
            NativeVaultTreeEntry(path = "notes", isDir = true),
            NativeVaultTreeEntry(path = "notes/todo.md", isDir = false),
        )
        val res = NativeNotesInitialNoteResolver.resolve(
            explicitInitialNotePath = null,
            persistedLastOpenedNotePath = loaded.lastOpenedNotePath,
            entries = entries,
            isOfflineMode = false,
        )
        assertEquals(NativeNotesInitialNoteResolution.None(clearStaleLastNote = false), res)
    }

    @Test
    fun persistsExpandedFoldersLastNoteAndSidebarAcrossRestarts() {
        val backing = InMemoryNativeNotesTreePreferenceStore()
        val first = NativeNotesTreePreferences(backing)

        first.setExpandedFolderPaths(
            paths = setOf("projects", "projects/android"),
            serverId = "SRV-1",
            hostId = "homesrv",
            vaultId = "work",
            isLocked = false,
        )
        first.setLastOpenedNotePath(
            notePath = "projects/android/plan.md",
            serverId = "SRV-1",
            hostId = "homesrv",
            vaultId = "work",
            isLocked = false,
        )
        first.setShowsTreeSidebar(
            shows = false,
            serverId = "SRV-1",
            hostId = "homesrv",
            vaultId = "work",
            isLocked = false,
        )

        // Fresh instance simulates app restart.
        val second = NativeNotesTreePreferences(backing)
        val restored = second.load(serverId = "srv-1", hostId = "homesrv", vaultId = "work", isLocked = false)
        assertEquals(setOf("projects", "projects/android"), restored.expandedFolderPaths)
        assertEquals("projects/android/plan.md", restored.lastOpenedNotePath)
        assertEquals(false, restored.showsTreeSidebar)

        val afterCollapse = second.setFolderExpanded(
            folderPath = "projects/android",
            expanded = false,
            serverId = "srv-1",
            hostId = "homesrv",
            vaultId = "work",
            isLocked = false,
        )
        assertEquals(setOf("projects"), afterCollapse)

        val third = NativeNotesTreePreferences(backing)
        val restoredAfterCollapse = third.load(serverId = "srv-1", hostId = "homesrv", vaultId = "work", isLocked = false)
        assertEquals(setOf("projects"), restoredAfterCollapse.expandedFolderPaths)
        assertEquals("projects/android/plan.md", restoredAfterCollapse.lastOpenedNotePath)
        assertEquals(false, restoredAfterCollapse.showsTreeSidebar)
    }

    @Test
    fun scopesStrictlyByServerHostAndVault() {
        val prefs = NativeNotesTreePreferences(InMemoryNativeNotesTreePreferenceStore())

        prefs.setExpandedFolderPaths(setOf("a-local"), "srv-a", null, "main", isLocked = false)
        prefs.setExpandedFolderPaths(setOf("a-host1"), "srv-a", "host-1", "main", isLocked = false)
        prefs.setExpandedFolderPaths(setOf("a-host2"), "srv-a", "host-2", "main", isLocked = false)
        prefs.setExpandedFolderPaths(setOf("a-v2"), "srv-a", null, "other", isLocked = false)
        prefs.setExpandedFolderPaths(setOf("b-local"), "srv-b", null, "main", isLocked = false)

        assertEquals(setOf("a-local"), prefs.load("srv-a", null, "main", isLocked = false).expandedFolderPaths)
        assertEquals(setOf("a-local"), prefs.load("srv-a", "  ", "main", isLocked = false).expandedFolderPaths)
        assertEquals(setOf("a-host1"), prefs.load("srv-a", "host-1", "main", isLocked = false).expandedFolderPaths)
        assertEquals(setOf("a-host2"), prefs.load("srv-a", "host-2", "main", isLocked = false).expandedFolderPaths)
        assertEquals(setOf("a-v2"), prefs.load("srv-a", null, "other", isLocked = false).expandedFolderPaths)
        assertEquals(setOf("b-local"), prefs.load("srv-b", null, "main", isLocked = false).expandedFolderPaths)
    }

    @Test
    fun enforcesBoundedLruCapAndRefreshesRecencyOnUpdate() {
        val small = NativeNotesTreePreferences(InMemoryNativeNotesTreePreferenceStore(), maxVaults = 3)
        small.setLastOpenedNotePath("n1.md", "srv-1", null, "v1", isLocked = false)
        small.setLastOpenedNotePath("n2.md", "srv-1", null, "v2", isLocked = false)
        small.setLastOpenedNotePath("n3.md", "srv-1", null, "v3", isLocked = false)
        // Touch v1 so v2 becomes oldest.
        small.setExpandedFolderPaths(setOf("docs"), "srv-1", null, "v1", isLocked = false)
        small.setLastOpenedNotePath("n4.md", "srv-1", null, "v4", isLocked = false)

        assertEquals(3, small.persistedVaultCount)
        assertEquals("n1.md", small.load("srv-1", null, "v1", isLocked = false).lastOpenedNotePath)
        assertEquals(setOf("docs"), small.load("srv-1", null, "v1", isLocked = false).expandedFolderPaths)
        assertNull(small.load("srv-1", null, "v2", isLocked = false).lastOpenedNotePath)
        assertEquals("n3.md", small.load("srv-1", null, "v3", isLocked = false).lastOpenedNotePath)
        assertEquals("n4.md", small.load("srv-1", null, "v4", isLocked = false).lastOpenedNotePath)

        // Default cap is 64 vaults.
        val defaultStore = NativeNotesTreePreferences(InMemoryNativeNotesTreePreferenceStore())
        assertEquals(64, defaultStore.maxVaults)
        for (i in 0 until 70) {
            defaultStore.setLastOpenedNotePath("note$i.md", "srv-1", null, "v$i", isLocked = false)
        }
        assertEquals(64, defaultStore.persistedVaultCount)
        assertNull(defaultStore.load("srv-1", null, "v0", isLocked = false).lastOpenedNotePath)
        assertNull(defaultStore.load("srv-1", null, "v5", isLocked = false).lastOpenedNotePath)
        assertEquals("note6.md", defaultStore.load("srv-1", null, "v6", isLocked = false).lastOpenedNotePath)
        assertEquals("note69.md", defaultStore.load("srv-1", null, "v69", isLocked = false).lastOpenedNotePath)
    }

    @Test
    fun rejectsForbiddenPathsAndRecoversFromCorruptJson() {
        val backing = SpyTreePrefStore()
        val prefs = NativeNotesTreePreferences(backing)

        prefs.setExpandedFolderPaths(
            paths = setOf(".obsidian", ".obsidian/themes", ".git", "../secret", "/root/etc", "clean/folder"),
            serverId = "srv-1",
            hostId = null,
            vaultId = "v1",
            isLocked = false,
        )
        prefs.setLastOpenedNotePath(".obsidian/app.json", "srv-1", null, "v1", isLocked = false)

        val state = prefs.load("srv-1", null, "v1", isLocked = false)
        assertEquals(setOf("clean/folder"), state.expandedFolderPaths)
        assertNull(state.lastOpenedNotePath)

        // Corrupted JSON falls back cleanly.
        backing.saveRawJson("{invalid-json")
        assertEquals(NativeNotesVaultTreeState.EMPTY, prefs.load("srv-1", null, "v1", isLocked = false))
        assertEquals(0, prefs.persistedVaultCount)
    }

    @Test
    fun remapsPathsOnRenameAndPrunesOnDeleteWithoutAffectingSiblings() {
        val prefs = NativeNotesTreePreferences(InMemoryNativeNotesTreePreferenceStore())
        prefs.save(
            state = NativeNotesVaultTreeState(
                expandedFolderPaths = setOf("Interview", "Interview/SystemDesign", "Interview2", "Notes"),
                lastOpenedNotePath = "Interview/SystemDesign/queues.md",
                showsTreeSidebar = true,
            ),
            serverId = "srv-1",
            hostId = "h1",
            vaultId = "v1",
            isLocked = false,
        )

        val remapped = prefs.remapPathsForRename(
            fromPath = "Interview",
            toPath = "Archive/Interview",
            serverId = "srv-1",
            hostId = "h1",
            vaultId = "v1",
            isLocked = false,
        )
        assertEquals(
            setOf("Archive/Interview", "Archive/Interview/SystemDesign", "Interview2", "Notes"),
            remapped.expandedFolderPaths,
        )
        assertEquals("Archive/Interview/SystemDesign/queues.md", remapped.lastOpenedNotePath)
        assertEquals(true, remapped.showsTreeSidebar)
        assertEquals(remapped, prefs.load("srv-1", "h1", "v1", isLocked = false))

        // Deleting Archive/Interview removes it and descendants + last note, keeping Interview2 & Notes.
        val pruned = prefs.removePathsUnderDeleted(
            deletedPath = "Archive/Interview",
            serverId = "srv-1",
            hostId = "h1",
            vaultId = "v1",
            isLocked = false,
        )
        assertEquals(setOf("Interview2", "Notes"), pruned.expandedFolderPaths)
        assertNull(pruned.lastOpenedNotePath)
        assertEquals(true, pruned.showsTreeSidebar)
        assertEquals(pruned, prefs.load("srv-1", "h1", "v1", isLocked = false))
    }

    @Test
    fun ancestorHelperAndInitialNoteResolverBehaveCorrectly() {
        assertEquals(listOf("a", "a/b"), NativeNotesTreePathHelper.ancestorFolders("a/b/doc.md"))
        assertTrue(NativeNotesTreePathHelper.ancestorFolders("README.md").isEmpty())
        assertTrue(NativeNotesTreePathHelper.ancestorFolders(".obsidian/app.json").isEmpty())

        val entries = listOf(
            NativeVaultTreeEntry(path = "notes", isDir = true),
            NativeVaultTreeEntry(path = "notes/guide.md", isDir = false),
            NativeVaultTreeEntry(path = "boards/map.excalidraw.md", isDir = false),
        )
        assertEquals(
            NativeNotesInitialNoteResolution.OpenExplicit("explicit/hit.md"),
            NativeNotesInitialNoteResolver.resolve("explicit/hit.md", "notes/guide.md", entries, isOfflineMode = false),
        )
        assertEquals(
            NativeNotesInitialNoteResolution.ReopenRemembered("notes/guide.md"),
            NativeNotesInitialNoteResolver.resolve(null, "notes/guide.md", entries, isOfflineMode = false),
        )
        assertEquals(
            NativeNotesInitialNoteResolution.None(clearStaleLastNote = false),
            NativeNotesInitialNoteResolver.resolve(null, "boards/map.excalidraw.md", entries, isOfflineMode = false),
        )
        assertEquals(
            NativeNotesInitialNoteResolution.None(clearStaleLastNote = true),
            NativeNotesInitialNoteResolver.resolve(null, "notes/deleted.md", entries, isOfflineMode = false),
        )
        assertEquals(
            NativeNotesInitialNoteResolution.None(clearStaleLastNote = false),
            NativeNotesInitialNoteResolver.resolve(null, "notes/deleted.md", entries, isOfflineMode = true),
        )
        assertEquals(
            NativeNotesInitialNoteResolution.None(clearStaleLastNote = false),
            NativeNotesInitialNoteResolver.resolve(null, "notes/deleted.md", entries, isOfflineMode = false, isTreeTruncated = true),
        )
    }

    @Test
    fun appLockNeverReadsOrMutatesBackingStore() {
        val spy = SpyTreePrefStore()
        val prefs = NativeNotesTreePreferences(spy)

        prefs.setExpandedFolderPaths(setOf("private"), "srv-1", null, "v1", isLocked = false)
        prefs.setLastOpenedNotePath("private/diary.md", "srv-1", null, "v1", isLocked = false)

        val loadsBeforeLock = spy.loadCalls
        val savesBeforeLock = spy.saveCalls

        // Locked reads MUST NOT touch the backing store and MUST return empty.
        assertEquals(NativeNotesVaultTreeState.EMPTY, prefs.load("srv-1", null, "v1", isLocked = true))
        prefs.setExpandedFolderPaths(setOf("hacked"), "srv-1", null, "v1", isLocked = true)
        prefs.setLastOpenedNotePath("hacked.md", "srv-1", null, "v1", isLocked = true)
        prefs.setShowsTreeSidebar(false, "srv-1", null, "v1", isLocked = true)
        assertEquals(
            NativeNotesVaultTreeState.EMPTY,
            prefs.remapPathsForRename("private", "public", "srv-1", null, "v1", isLocked = true),
        )
        assertEquals(
            NativeNotesVaultTreeState.EMPTY,
            prefs.removePathsUnderDeleted("private", "srv-1", null, "v1", isLocked = true),
        )

        assertEquals("App Lock must never read backing SharedPreferences", loadsBeforeLock, spy.loadCalls)
        assertEquals("App Lock must never write backing SharedPreferences", savesBeforeLock, spy.saveCalls)

        // Unlock restores original untouched values.
        val unlocked = prefs.load("srv-1", null, "v1", isLocked = false)
        assertEquals(setOf("private"), unlocked.expandedFolderPaths)
        assertEquals("private/diary.md", unlocked.lastOpenedNotePath)
    }

    @Test
    fun lifecycleWipesClearTargetServerOrAllServersImmediately() {
        val spy = SpyTreePrefStore()
        val prefs = NativeNotesTreePreferences(spy)

        prefs.setExpandedFolderPaths(setOf("a1"), "srv-a", null, "v1", isLocked = false)
        prefs.setLastOpenedNotePath("a1/secret.md", "srv-a", null, "v1", isLocked = false)
        prefs.setExpandedFolderPaths(setOf("a2"), "srv-a", "host-2", "v2", isLocked = false)
        prefs.setExpandedFolderPaths(setOf("b1"), "srv-b", null, "v1", isLocked = false)
        prefs.setLastOpenedNotePath("b1/keep.md", "srv-b", null, "v1", isLocked = false)
        assertEquals(3, prefs.persistedVaultCount)

        // Wiping srv-a clears all vaults/hosts for srv-a while keeping srv-b intact.
        prefs.wipeServer("SRV-A")
        assertEquals(1, prefs.persistedVaultCount)
        assertEquals(NativeNotesVaultTreeState.EMPTY, prefs.load("srv-a", null, "v1", isLocked = false))
        assertEquals(NativeNotesVaultTreeState.EMPTY, prefs.load("srv-a", "host-2", "v2", isLocked = false))
        assertEquals("b1/keep.md", prefs.load("srv-b", null, "v1", isLocked = false).lastOpenedNotePath)

        // Full sign-out clears everything including raw storage payload.
        prefs.wipeAll()
        assertEquals(0, prefs.persistedVaultCount)
        assertNull(spy.peekRaw())
    }
}
