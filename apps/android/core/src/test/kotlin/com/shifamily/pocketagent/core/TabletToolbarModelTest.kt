package com.shifamily.pocketagent.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class TabletToolbarModelTest {

    @Test
    fun resolvesCodingSessionTitleProjectBranchAndIgnoresStaleMetadata() {
        val worktree = FleetProjectItem(
            cwd = "/src/pocketagent/.worktrees/epic-pa-447",
            name = "epic-pa-447",
            workspaceLabel = "epic-pa-447",
            isGitRepo = true,
            gitBranch = "epic/pa-447",
            gitStatus = "dirty",
        )
        val project = FleetProjectItem(
            cwd = "/src/pocketagent",
            name = "pocketagent",
            workspaceLabel = "pocketagent",
            isGitRepo = true,
            gitBranch = "master",
            worktrees = listOf(worktree),
        )
        val target = FastPathTargetSelection.CodingSession(
            sessionId = "s-2",
            hostId = "homesrv",
            title = "Android tablet redesign",
            agentDisplayName = "Claude Code",
            cwd = "/src/pocketagent/.worktrees/epic-pa-447",
            isLive = true,
        )
        val staleMeta = NativeChatSessionMetadata(
            id = "s-other",
            title = "Stale Title",
            cwd = "/src/other",
            gitBranch = "stale-branch",
        )

        val resolved = TabletToolbarModel.resolveTitle(
            isLocked = false,
            hasActiveProfile = true,
            profileName = "Home Hub",
            profileHost = "hub.example.com",
            selectedHostLabel = "homesrv",
            isHub = true,
            isShowingNativeFastPath = true,
            isShowingMissionControl = false,
            selectedTarget = target,
            sessionMetadata = staleMeta,
            projects = listOf(project),
        )

        assertEquals("Android tablet redesign", resolved.title)
        assertEquals("pocketagent · epic/pa-447", resolved.subtitle)
        assertNotEquals(WindowTitlePayload.DEFAULT.title, resolved.title)
    }

    @Test
    fun neverShowsAppNameWhenUnlockedAndRedactsStrictlyWhenLocked() {
        val homeWithAppNameProfile = TabletToolbarModel.resolveTitle(
            isLocked = false,
            hasActiveProfile = true,
            profileName = "PocketAgent",
            profileHost = "dev.local",
            selectedHostLabel = null,
            isHub = false,
            isShowingNativeFastPath = true,
            isShowingMissionControl = false,
            selectedTarget = null,
        )
        assertEquals("dev.local", homeWithAppNameProfile.title)

        val webScrubbed = TabletToolbarModel.normalizeWebWindowTitle(
            payload = WindowTitlePayload(title = "PocketAgent", subtitle = "All Hosts"),
            profileName = "Home Hub",
            profileHost = "hub.example.com",
            handoffReason = WebViewHandoffReason.FULL_WEB_VIEW,
            isLocked = false,
        )
        assertEquals("All Hosts", webScrubbed.title)
        assertEquals("Home Hub", webScrubbed.subtitle)

        val secretTarget = FastPathTargetSelection.CodingSession(
            sessionId = "s-secret",
            hostId = "prod",
            title = "Rotate production credentials",
            agentDisplayName = "Claude Code",
            cwd = "/srv/prod-secrets",
            isLive = true,
            skipPermissionsEnabled = true,
        )
        val locked = TabletToolbarModel.resolveTitle(
            isLocked = true,
            hasActiveProfile = true,
            profileName = "Prod Hub",
            profileHost = "prod.example.com",
            selectedHostLabel = "prod",
            isHub = true,
            isShowingNativeFastPath = true,
            isShowingMissionControl = false,
            selectedTarget = secretTarget,
        )
        assertEquals(TabletToolbarTitlePresentation.LOCKED_REDACTED, locked)
        assertEquals("PocketAgent", locked.title)
        assertNull(locked.subtitle)
    }

    @Test
    fun resolvesTerminalNotesDocsMissionControlAndPlannerTitles() {
        val project = FleetProjectItem(
            cwd = "/src/pocketagent",
            name = "pocketagent",
            workspaceLabel = "pocketagent",
            isGitRepo = true,
            gitBranch = "main",
        )
        val termTarget = FastPathTargetSelection.TerminalSession(
            sessionId = "t-1",
            hostId = "homesrv",
            title = "zsh",
            agentDisplayName = "Shell",
            cwd = "/src/pocketagent",
            isLive = true,
        )
        val termTitle = TabletToolbarModel.resolveTitle(
            isLocked = false,
            hasActiveProfile = true,
            profileName = "Home Hub",
            profileHost = null,
            selectedHostLabel = null,
            isHub = true,
            isShowingNativeFastPath = true,
            isShowingMissionControl = false,
            selectedTarget = termTarget,
            terminalSessionId = "t-1",
            terminalTitle = "vim README.md",
            projects = listOf(project),
        )
        assertEquals("vim README.md", termTitle.title)
        assertEquals("pocketagent · main", termTitle.subtitle)

        val notesTarget = FastPathTargetSelection.NotesVault(vaultId = "v-1", hostId = "homesrv", name = "Wiki")
        val noteTitle = TabletToolbarModel.resolveTitle(
            isLocked = false,
            hasActiveProfile = true,
            profileName = "Home Hub",
            profileHost = null,
            selectedHostLabel = null,
            isHub = true,
            isShowingNativeFastPath = true,
            isShowingMissionControl = false,
            selectedTarget = notesTarget,
            activeNoteVaultId = "v-1",
            activeNoteHostId = "homesrv",
            activeNoteTitle = "Architecture",
            activeVaultName = "Wiki",
            activeVaultGitBranch = "main",
        )
        assertEquals("Architecture", noteTitle.title)
        assertEquals("Wiki · main", noteTitle.subtitle)

        val docTarget = FastPathTargetSelection.DocWorkspace(workspaceId = "dw-1", hostId = null, name = "Specs")
        val docTitle = TabletToolbarModel.resolveTitle(
            isLocked = false,
            hasActiveProfile = true,
            profileName = "Local",
            profileHost = null,
            selectedHostLabel = null,
            isHub = false,
            isShowingNativeFastPath = true,
            isShowingMissionControl = false,
            selectedTarget = docTarget,
            activeDocWorkspaceId = "dw-1",
            activeDocWorkspaceName = "Specs",
            activeDocWorkspaceFolder = "2026/Q4",
        )
        assertEquals("Specs", docTitle.title)
        assertEquals("2026/Q4", docTitle.subtitle)

        val plannerTarget = FastPathTargetSelection.PlannerChat(
            chatId = "p-1",
            hostId = null,
            title = "Weekly digest",
            workspaceName = "Ops Bot",
        )
        val plannerTitle = TabletToolbarModel.resolveTitle(
            isLocked = false,
            hasActiveProfile = true,
            profileName = "Local",
            profileHost = null,
            selectedHostLabel = null,
            isHub = false,
            isShowingNativeFastPath = true,
            isShowingMissionControl = false,
            selectedTarget = plannerTarget,
            plannerMetadata = NativeChatPlannerMetadata(id = "p-1", workspaceName = "Ops Bot", title = "Weekly digest"),
            attachedDocWorkspace = NativeChatAttachedDocWorkspace(id = "dw-1", name = "Q4 Reports"),
        )
        assertEquals("Weekly digest", plannerTitle.title)
        assertEquals("Ops Bot · Q4 Reports", plannerTitle.subtitle)
    }

    @Test
    fun attentionItemsIncludeStandingNoticesAndLiveAudioAndWipeWhenLocked() {
        val codingTarget = FastPathTargetSelection.CodingSession(
            sessionId = "s-1",
            hostId = null,
            title = "Privileged",
            agentDisplayName = "Claude Code",
            cwd = "/src/repo",
            isLive = true,
            skipPermissionsEnabled = true,
        )
        val meta = NativeChatSessionMetadata(
            id = "s-1",
            title = "Privileged",
            skipPermissionsEnabled = true,
            providerDisclosure = "Custom Anthropic proxy active.",
            desktopMcpAttached = true,
        )
        val items = TabletToolbarModel.buildAttentionItems(
            isLocked = false,
            surface = TabletToolbarSurfaceKind.CODING_SESSION,
            selectedTarget = codingTarget,
            sessionMetadata = meta,
            hasActiveWebVoiceLease = true,
            isMeetingRecording = true,
            meetingElapsedText = "04:12",
        )
        assertEquals(
            listOf(
                TabletToolbarAttentionKind.PROVIDER_NOTICE,
                TabletToolbarAttentionKind.DESKTOP_CONTROL,
                TabletToolbarAttentionKind.MEETING_RECORDING,
                TabletToolbarAttentionKind.LIVE_VOICE_MIC,
            ),
            items.map { it.kind },
        )
        assertEquals(TabletToolbarAttentionTone.ORANGE, items[0].tone)
        assertEquals(TabletToolbarAttentionTone.ORANGE, items[1].tone)
        assertEquals(TabletToolbarAttentionTone.RED, items[2].tone)
        assertEquals("Recording 04:12", items[2].label)
        assertEquals(TabletToolbarAttentionTone.RED, items[3].tone)

        // Terminal sessions show Auto-approve directly in the toolbar
        val termTarget = FastPathTargetSelection.TerminalSession(
            sessionId = "t-1",
            hostId = null,
            title = "claude",
            skipPermissionsEnabled = true,
        )
        val termItems = TabletToolbarModel.buildAttentionItems(
            isLocked = false,
            surface = TabletToolbarSurfaceKind.TERMINAL,
            selectedTarget = termTarget,
            terminalSessionId = "t-1",
            terminalSkipPermissionsEnabled = true,
        )
        assertEquals(listOf(TabletToolbarAttentionKind.AUTO_APPROVE), termItems.map { it.kind })

        // Locked wipes all standing notices and audio indicators
        val lockedItems = TabletToolbarModel.buildAttentionItems(
            isLocked = true,
            surface = TabletToolbarSurfaceKind.CODING_SESSION,
            selectedTarget = codingTarget,
            sessionMetadata = meta,
            hasActiveWebVoiceLease = true,
            isMeetingRecording = true,
        )
        assertTrue(lockedItems.isEmpty())
    }

    @Test
    fun capabilitiesResolveDiffFilesStopAndReturnToNativeAcrossNativeAndFullWeb() {
        val codingTarget = FastPathTargetSelection.CodingSession(
            sessionId = "sess-42",
            hostId = "homesrv",
            title = "Refactor",
            agentDisplayName = "Claude",
            cwd = "/src/app",
            isLive = true,
        )
        val nativeCaps = TabletToolbarModel.resolveCapabilities(
            isLocked = false,
            hasActiveProfile = true,
            isFastPathEnabled = true,
            isShowingNativeFastPath = true,
            canReturnToNativeHome = false,
            isShowingMissionControl = false,
            selectedTarget = codingTarget,
            sessionMetadata = NativeChatSessionMetadata(id = "sess-42", status = "running"),
            sessionIsLive = true,
            artifactsSupported = true,
            artifactsTotalCount = 3,
        )
        assertTrue(nativeCaps.canShowDiff)
        assertTrue(nativeCaps.canBrowseFiles)
        assertTrue(nativeCaps.canShowArtifacts)
        assertEquals(3, nativeCaps.safeArtifactsCount)
        assertTrue(nativeCaps.canStopSession)
        assertTrue(nativeCaps.canOpenFullWeb)
        assertFalse(nativeCaps.canReturnToNativeHome)

        val origin = Origin.fromUrlString("https://hub.example.com")!!
        val webCaps = TabletToolbarModel.resolveCapabilities(
            isLocked = false,
            hasActiveProfile = true,
            isFastPathEnabled = true,
            isShowingNativeFastPath = false,
            canReturnToNativeHome = true,
            isShowingMissionControl = false,
            selectedTarget = null,
            currentWebUrl = "https://hub.example.com/#/h/homesrv/s/sess-42",
            allowedOrigin = origin,
        )
        assertEquals(TabletToolbarSurfaceKind.FULL_WEB, webCaps.surface)
        assertNotNull(webCaps.diffRequest)
        assertNotNull(webCaps.fileBrowserRequest)
        assertTrue(webCaps.canReturnToNativeHome)
        assertFalse(webCaps.canOpenFullWeb)

        val lockedCaps = TabletToolbarModel.resolveCapabilities(
            isLocked = true,
            hasActiveProfile = true,
            isFastPathEnabled = true,
            isShowingNativeFastPath = true,
            canReturnToNativeHome = true,
            isShowingMissionControl = false,
            selectedTarget = codingTarget,
        )
        assertEquals(TabletToolbarCapabilities.LOCKED, lockedCaps)
    }
}
