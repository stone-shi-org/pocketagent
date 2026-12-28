package com.shifamily.pocketagent

import com.shifamily.pocketagent.core.AttentionApprovalActionOutcome
import com.shifamily.pocketagent.core.AttentionInboxClient
import com.shifamily.pocketagent.core.AttentionInboxStore
import com.shifamily.pocketagent.core.DiffViewerStoreRegistry
import com.shifamily.pocketagent.core.FastPathRouter
import com.shifamily.pocketagent.core.FleetHostItem
import com.shifamily.pocketagent.core.HeadlessHttpTransport
import com.shifamily.pocketagent.core.HttpRequest
import com.shifamily.pocketagent.core.HttpResponse
import com.shifamily.pocketagent.core.HttpTransport
import com.shifamily.pocketagent.core.InMemoryFastPathPreferenceStore
import com.shifamily.pocketagent.core.MissionControlCard
import com.shifamily.pocketagent.core.MissionControlCardKind
import com.shifamily.pocketagent.core.MissionControlSnapshot
import com.shifamily.pocketagent.core.NativeChatClient
import com.shifamily.pocketagent.core.NativeChatStore
import com.shifamily.pocketagent.core.NativeCiLogStore
import com.shifamily.pocketagent.core.NativeCodingSessionLaunchDraft
import com.shifamily.pocketagent.core.NativeFileBrowserClient
import com.shifamily.pocketagent.core.NativeFileBrowserStore
import com.shifamily.pocketagent.core.NativeFleetClient
import com.shifamily.pocketagent.core.NativeHomeStore
import com.shifamily.pocketagent.core.NativeLaunchAgentOption
import com.shifamily.pocketagent.core.NativeLaunchOptionsSnapshot
import com.shifamily.pocketagent.core.NativeLaunchWorkspaceOption
import com.shifamily.pocketagent.core.NativeMissionControlService
import com.shifamily.pocketagent.core.NativeMissionControlStore
import com.shifamily.pocketagent.core.NativeNoteDocument
import com.shifamily.pocketagent.core.NativeNoteSearchResult
import com.shifamily.pocketagent.core.NativeNoteVault
import com.shifamily.pocketagent.core.NativeNotesBrowserStore
import com.shifamily.pocketagent.core.NativeNotesService
import com.shifamily.pocketagent.core.NativeOpsClient
import com.shifamily.pocketagent.core.NativeOpsConsoleStore
import com.shifamily.pocketagent.core.NativePocketChatLaunchDraft
import com.shifamily.pocketagent.core.NativeQuickAppendOutcome
import com.shifamily.pocketagent.core.NativeSessionLaunchResult
import com.shifamily.pocketagent.core.NativeSessionLauncherService
import com.shifamily.pocketagent.core.NativeSessionLauncherStore
import com.shifamily.pocketagent.core.NativeStructuredWebSocketFactory
import com.shifamily.pocketagent.core.NativeStudyDeckService
import com.shifamily.pocketagent.core.NativeStudyDeckStore
import com.shifamily.pocketagent.core.NativeTaskToggleOutcome
import com.shifamily.pocketagent.core.NativeTerminalClient
import com.shifamily.pocketagent.core.NativeTerminalStore
import com.shifamily.pocketagent.core.NativeTerminalWebSocketFactory
import com.shifamily.pocketagent.core.NativeUsageProviderKind
import com.shifamily.pocketagent.core.NativeUsageProviderSnapshot
import com.shifamily.pocketagent.core.NativeUsageService
import com.shifamily.pocketagent.core.NativeUsageSnapshot
import com.shifamily.pocketagent.core.NativeUsageStore
import com.shifamily.pocketagent.core.NativeUsageWindow
import com.shifamily.pocketagent.core.NativeVaultTreeEntry
import com.shifamily.pocketagent.core.NativeVaultTreeSnapshot
import com.shifamily.pocketagent.core.OriginGuard
import com.shifamily.pocketagent.core.QueuedMasteryUpdate
import com.shifamily.pocketagent.core.ServerKind
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.core.SessionDiffApiClient
import com.shifamily.pocketagent.core.StudyCardRating
import com.shifamily.pocketagent.core.StudyFlashcard
import com.shifamily.pocketagent.core.StudyLearningStatusSnapshot
import com.shifamily.pocketagent.core.StudyMasterySyncOutcome
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Verifies [PocketAgentApplication.wipeAllNativeStoresOnLogout] — shared across `BreakoutActivity`,
 * `InAppWebSheet`, and `RootShellScreen` — calls `setAuthenticated(false)` and wipes both
 * [NativeNotesBrowserStore] and [NativeStudyDeckStore] (`PA-409`).
 */
class PocketAgentLogoutWipeTest {

    private val profile = ServerProfile(
        id = "srv-wipe-1",
        name = "Test Server",
        urlString = "https://pa.local:8443",
        kind = ServerKind.STANDALONE,
        createdAtEpochMs = 1_700_000_000_000L,
    )

    private val noopHttp = object : HttpTransport {
        override suspend fun execute(request: HttpRequest): HttpResponse =
            error("Unexpected HTTP call: ${request.url}")
    }

    private val noopHeadless = object : HeadlessHttpTransport {
        override suspend fun execute(request: HttpRequest, originGuard: OriginGuard): HttpResponse =
            error("Unexpected headless HTTP call: ${request.url}")

        override suspend fun streamSse(
            request: HttpRequest,
            originGuard: OriginGuard,
            maxBytes: Int,
            onLine: (String) -> Boolean,
        ): Int = error("Unexpected SSE call: ${request.url}")
    }

    private val noopStructuredWs = NativeStructuredWebSocketFactory { _, _, _, _, _, _, _, _ ->
        error("Unexpected structured WebSocket call")
    }

    private val noopTerminalWs = NativeTerminalWebSocketFactory { _, _, _, _, _, _, _, _, _, _, _ ->
        error("Unexpected terminal WebSocket call")
    }

    private val fakeNotesService = object : NativeNotesService {
        override suspend fun fetchVaults(profile: ServerProfile, hostId: String?): List<NativeNoteVault> = emptyList()

        override suspend fun fetchVaultTree(
            profile: ServerProfile,
            vaultId: String,
            hostId: String?,
        ): NativeVaultTreeSnapshot = NativeVaultTreeSnapshot(
            vault = NativeNoteVault(vaultId, "Vault", hostId),
            entries = listOf(NativeVaultTreeEntry("secret.md", isDir = false)),
        )

        override suspend fun readNote(
            profile: ServerProfile,
            vaultId: String,
            vaultName: String?,
            path: String,
            hostId: String?,
        ): NativeNoteDocument = NativeNoteDocument.fromRaw(
            vaultId, vaultName ?: "Vault", hostId, path, content = "# Secret\nPrivate body", version = "sha_v1_00000001",
        )

        override suspend fun toggleTask(
            profile: ServerProfile,
            vaultId: String,
            path: String,
            line: Int,
            baseVersion: String,
            hostId: String?,
        ): NativeTaskToggleOutcome = error("Unused")

        override suspend fun captureQuickBullet(
            profile: ServerProfile,
            vaultId: String,
            text: String,
            captureId: String,
            attachmentIds: List<String>,
            hostId: String?,
        ): NativeQuickAppendOutcome = error("Unused")

        override suspend fun searchNotes(
            profile: ServerProfile,
            vaultId: String,
            query: String,
            hostId: String?,
        ): List<NativeNoteSearchResult> = emptyList()
    }

    private val fakeStudyService = object : NativeStudyDeckService {
        override suspend fun fetchLearningStatus(
            profile: ServerProfile,
            vaultId: String,
            vaultName: String,
            hostId: String?,
            asOfDate: String,
        ): StudyLearningStatusSnapshot = StudyLearningStatusSnapshot(
            vaultId = vaultId,
            asOf = asOfDate,
            dueForReview = listOf(
                StudyFlashcard(vaultId, vaultName, path = "card.md", title = "Card", mastery = 1, due = true),
            ),
        )

        override suspend fun fetchLessonNote(
            profile: ServerProfile,
            vaultId: String,
            vaultName: String,
            path: String,
            hostId: String?,
        ): NativeNoteDocument = NativeNoteDocument.fromRaw(
            vaultId, vaultName, hostId, path, content = "# Card\nAnswer", version = "sha_v1_00000001",
        )

        override suspend fun syncMastery(
            profile: ServerProfile,
            update: QueuedMasteryUpdate,
        ): StudyMasterySyncOutcome = error("Unused")
    }

    private val fakeLauncherService = object : NativeSessionLauncherService {
        override suspend fun fetchLaunchOptions(
            profile: ServerProfile,
            hostId: String?,
            knownHosts: List<FleetHostItem>,
        ): NativeLaunchOptionsSnapshot = NativeLaunchOptionsSnapshot(
            workspaces = listOf(NativeLaunchWorkspaceOption("/secret/repo", "secret-repo", isGitRepo = true)),
            agents = listOf(NativeLaunchAgentOption("claude", "Claude", available = true, supportsSkipPermissions = true)),
            partialWarnings = listOf("launcher warning"),
        )

        override suspend fun launchCodingSession(
            profile: ServerProfile,
            draft: NativeCodingSessionLaunchDraft,
            agentOption: NativeLaunchAgentOption?,
        ): NativeSessionLaunchResult = error("Unused")

        override suspend fun launchPocketChat(
            profile: ServerProfile,
            draft: NativePocketChatLaunchDraft,
            workspaceNameFallback: String?,
        ): NativeSessionLaunchResult = error("Unused")
    }

    private val fakeMissionControlService = object : NativeMissionControlService {
        override suspend fun fetchBoardSnapshot(
            profile: ServerProfile,
            knownHosts: List<FleetHostItem>,
        ): MissionControlSnapshot = MissionControlSnapshot(
            cards = listOf(
                MissionControlCard(
                    kind = MissionControlCardKind.CODING_SESSION,
                    itemId = "s-secret",
                    title = "Secret Deploy",
                    agentDisplayName = "Claude",
                    awaitingApproval = true,
                    pendingApprovalId = "req-secret",
                    approvalInputPreview = "rm -rf /tmp/secret",
                    isApprovalPreviewLoaded = true,
                ),
            ),
            partialWarnings = listOf("mission warning"),
        )

        override suspend fun resolveApproval(
            profile: ServerProfile,
            card: MissionControlCard,
            expectedApprovalId: String,
            allow: Boolean,
        ): AttentionApprovalActionOutcome = error("Unused")

        override suspend fun stopCard(profile: ServerProfile, card: MissionControlCard) = error("Unused")
    }

    private val fakeUsageService = object : NativeUsageService {
        override suspend fun fetchUsageSnapshot(
            profile: ServerProfile,
            knownHosts: List<FleetHostItem>,
        ): NativeUsageSnapshot = NativeUsageSnapshot(
            providers = listOf(
                NativeUsageProviderSnapshot(
                    provider = NativeUsageProviderKind.CLAUDE,
                    available = true,
                    windows = listOf(NativeUsageWindow("5h", 42.0)),
                ),
            ),
            partialWarnings = listOf("usage warning"),
        )
    }

    @Test
    fun wipeAllNativeStoresOnLogoutClearsNotesAndStudyDeckAndMarksUnauthenticated() = runBlocking {
        val noCookies: (com.shifamily.pocketagent.core.Origin) -> String? = { null }
        val notesStore = NativeNotesBrowserStore(service = fakeNotesService, initialLocked = false)
        val studyStore = NativeStudyDeckStore(service = fakeStudyService, initialLocked = false)
        val launcherStore = NativeSessionLauncherStore(service = fakeLauncherService, initialLocked = false)
        val missionControlStore = NativeMissionControlStore(service = fakeMissionControlService, initialLocked = false)
        val usageStore = NativeUsageStore(service = fakeUsageService, initialLocked = false)

        notesStore.openVault(profile, "v1", "Vault", null, initialNotePath = "secret.md", isOnline = true)
        notesStore.updateQuickAppendDraft("private draft")
        assertNotNull(notesStore.currentState.activeDocument)
        assertTrue(notesStore.currentState.isAuthenticated)

        studyStore.loadDeck(profile, "v1", "Vault", isOnline = true, asOfDate = "2026-12-27")
        studyStore.rateCurrentCard(StudyCardRating.GOOD, profile, "2026-12-27", isOnline = false)
        assertFalse(studyStore.currentState.cards.isEmpty())
        assertEquals(1, studyStore.currentState.unsyncedMemoryCount)
        assertTrue(studyStore.currentState.isAuthenticated)

        launcherStore.loadOptions(profile)
        launcherStore.setInitialPrompt("confidential launch prompt")
        launcherStore.setSkipPermissions(true)
        assertFalse(launcherStore.currentState.workspaces.isEmpty())
        assertFalse(launcherStore.currentState.requiresWebLogin)

        missionControlStore.refresh(profile)
        missionControlStore.setSearchQuery("deploy")
        assertFalse(missionControlStore.currentState.allCards.isEmpty())
        assertFalse(missionControlStore.currentState.requiresWebLogin)

        usageStore.refresh(profile)
        assertFalse(usageStore.currentState.providers.isEmpty())
        assertTrue(usageStore.currentState.hasLoadedOnce)

        val opsService = NativeOpsClient(transport = noopHttp, cookieHeaderProvider = noCookies)
        PocketAgentApplication.wipeAllNativeStoresOnLogout(
            attentionInboxStore = AttentionInboxStore(
                service = AttentionInboxClient(transport = noopHttp, cookieHeaderProvider = noCookies),
                initialLocked = false,
            ),
            diffViewerStoreRegistry = DiffViewerStoreRegistry(
                service = SessionDiffApiClient(transport = noopHttp, cookieHeaderProvider = noCookies),
                initialLocked = false,
            ),
            fastPathRouter = FastPathRouter(
                preferenceStore = InMemoryFastPathPreferenceStore(),
                initialLocked = false,
            ),
            nativeHomeStore = NativeHomeStore(
                service = NativeFleetClient(transport = noopHeadless, cookieHeaderProvider = noCookies),
                initialLocked = false,
            ),
            nativeChatStore = NativeChatStore(
                service = NativeChatClient(
                    transport = noopHeadless,
                    webSocketFactory = noopStructuredWs,
                    cookieHeaderProvider = noCookies,
                ),
                initialLocked = false,
            ),
            nativeTerminalStore = NativeTerminalStore(
                service = NativeTerminalClient(
                    transport = noopHeadless,
                    webSocketFactory = noopTerminalWs,
                    cookieHeaderProvider = noCookies,
                ),
                initialLocked = false,
            ),
            nativeNotesStore = notesStore,
            nativeStudyDeckStore = studyStore,
            nativeFileBrowserStore = NativeFileBrowserStore(
                service = NativeFileBrowserClient(transport = noopHttp, cookieHeaderProvider = noCookies),
                initialLocked = false,
            ),
            nativeCiLogStore = NativeCiLogStore(service = opsService, initialLocked = false),
            nativeOpsConsoleStore = NativeOpsConsoleStore(service = opsService, initialLocked = false),
            nativeSessionLauncherStore = launcherStore,
            nativeMissionControlStore = missionControlStore,
            nativeUsageStore = usageStore,
            onDeviceSummaryManager = null,
        )

        assertFalse(notesStore.currentState.isAuthenticated)
        assertNull(notesStore.currentState.activeDocument)
        assertTrue(notesStore.currentState.entries.isEmpty())
        assertEquals("", notesStore.currentState.quickAppendDraft)

        assertFalse(studyStore.currentState.isAuthenticated)
        assertTrue(studyStore.currentState.cards.isEmpty())
        assertEquals(0, studyStore.currentState.unsyncedMemoryCount)
        assertNull(studyStore.currentState.pendingConflict)

        assertTrue(launcherStore.currentState.requiresWebLogin)
        assertTrue(launcherStore.currentState.workspaces.isEmpty())
        assertTrue(launcherStore.currentState.agents.isEmpty())
        assertTrue(launcherStore.currentState.partialWarnings.isEmpty())
        assertEquals("", launcherStore.currentState.initialPrompt)
        assertFalse(launcherStore.currentState.skipPermissions)
        assertFalse(launcherStore.currentState.hasLoadedOptions)
        assertFalse(launcherStore.currentState.canSubmit)

        assertTrue(missionControlStore.currentState.requiresWebLogin)
        assertTrue(missionControlStore.currentState.allCards.isEmpty())
        assertTrue(missionControlStore.currentState.partialWarnings.isEmpty())
        assertEquals("", missionControlStore.currentState.searchQuery)
        assertFalse(missionControlStore.currentState.hasLoadedOnce)

        assertTrue(usageStore.currentState.providers.isEmpty())
        assertTrue(usageStore.currentState.renderableProviders.isEmpty())
        assertTrue(usageStore.currentState.partialWarnings.isEmpty())
        assertFalse(usageStore.currentState.hasLoadedOnce)
        assertNull(usageStore.currentState.lastRefreshedAtMs)
    }
}
