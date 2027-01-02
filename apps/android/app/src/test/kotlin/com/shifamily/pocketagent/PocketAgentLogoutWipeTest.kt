package com.shifamily.pocketagent

import com.shifamily.pocketagent.core.AttentionApprovalActionOutcome
import com.shifamily.pocketagent.core.AttentionInboxClient
import com.shifamily.pocketagent.core.AttentionInboxStore
import com.shifamily.pocketagent.core.DiffViewerStoreRegistry
import com.shifamily.pocketagent.core.FastPathRouter
import com.shifamily.pocketagent.core.FastPathTargetSelection
import com.shifamily.pocketagent.core.FleetHostItem
import com.shifamily.pocketagent.core.HeadlessHttpTransport
import com.shifamily.pocketagent.core.HttpRequest
import com.shifamily.pocketagent.core.HttpResponse
import com.shifamily.pocketagent.core.HttpTransport
import com.shifamily.pocketagent.core.InMemoryFastPathPreferenceStore
import com.shifamily.pocketagent.core.InMemoryLastUsedHostStore
import com.shifamily.pocketagent.core.InMemoryNativeNotesTreePreferenceStore
import com.shifamily.pocketagent.core.MissionControlCard
import com.shifamily.pocketagent.core.MissionControlCardKind
import com.shifamily.pocketagent.core.MissionControlSnapshot
import com.shifamily.pocketagent.core.NativeAnnotationsClient
import com.shifamily.pocketagent.core.NativeAnnotationsStore
import com.shifamily.pocketagent.core.PdfAnnotationClient
import com.shifamily.pocketagent.core.PdfAnnotationStoreRegistry
import com.shifamily.pocketagent.core.NativeBrowserClient
import com.shifamily.pocketagent.core.NativeBrowserStore
import com.shifamily.pocketagent.core.NativeBrowserWebSocketFactory
import com.shifamily.pocketagent.core.NativeChatClient
import com.shifamily.pocketagent.core.NativeChatComposerAttachment
import com.shifamily.pocketagent.core.NativeChatStore
import com.shifamily.pocketagent.core.NativeCiLogStore
import com.shifamily.pocketagent.core.NativeDeviceApprovalService
import com.shifamily.pocketagent.core.NativeGlobalSearchAgentFilter
import com.shifamily.pocketagent.core.NativeGlobalSearchClient
import com.shifamily.pocketagent.core.NativeGlobalSearchDateWindow
import com.shifamily.pocketagent.core.NativeGlobalSearchScope
import com.shifamily.pocketagent.core.NativeGlobalSearchStore
import com.shifamily.pocketagent.core.NativeDeviceApprovalStore
import com.shifamily.pocketagent.core.NativeDocWorkspacesClient
import com.shifamily.pocketagent.core.NativeDocWorkspacesStore
import com.shifamily.pocketagent.core.NativeFleetAdminService
import com.shifamily.pocketagent.core.NativeFleetAdminStore
import com.shifamily.pocketagent.core.NativeImportTriageClient
import com.shifamily.pocketagent.core.NativeImportTriageStore
import com.shifamily.pocketagent.core.NativeNoteEditorClient
import com.shifamily.pocketagent.core.NativeNoteEditorStore
import com.shifamily.pocketagent.core.DeviceAuthPendingRequestDto
import com.shifamily.pocketagent.core.DeviceApprovalConfirmationToken
import com.shifamily.pocketagent.core.DeviceAuthApproveResponseDto
import com.shifamily.pocketagent.core.DeviceAuthDenyResponseDto
import com.shifamily.pocketagent.core.AuthSessionSummaryDto
import com.shifamily.pocketagent.core.RevokeAuthSessionResponseDto
import com.shifamily.pocketagent.core.FleetAdminHostSummary
import com.shifamily.pocketagent.core.FleetDrainStateDto
import com.shifamily.pocketagent.core.FleetHostCompatibility
import com.shifamily.pocketagent.core.FleetHostRestartPhase
import com.shifamily.pocketagent.core.FleetHostVersionStatus
import com.shifamily.pocketagent.core.FleetRestartAcceptedDto
import com.shifamily.pocketagent.core.FleetRestartConfirmationToken
import com.shifamily.pocketagent.core.FleetVersionDrift
import com.shifamily.pocketagent.core.FleetVersionDriftState
import com.shifamily.pocketagent.core.HealthPayload
import com.shifamily.pocketagent.core.ProtocolRange
import com.shifamily.pocketagent.core.AgentCliStatusItem
import com.shifamily.pocketagent.core.InstallableAgentCliId
import com.shifamily.pocketagent.core.AgentInstallAction
import com.shifamily.pocketagent.core.AgentInstallProgressEvent
import com.shifamily.pocketagent.core.ProvidersAndMcpHealthSnapshot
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
import com.shifamily.pocketagent.core.NativeNotesClient
import com.shifamily.pocketagent.core.NativeNotesService
import com.shifamily.pocketagent.core.NativeNotesTreePreferences
import com.shifamily.pocketagent.core.NativeNotesVaultTreeState
import com.shifamily.pocketagent.core.NativeOpsClient
import com.shifamily.pocketagent.core.NativeOpsConsoleStore
import com.shifamily.pocketagent.core.NativePocketChatLaunchDraft
import com.shifamily.pocketagent.core.NativeQuickAppendOutcome
import com.shifamily.pocketagent.core.SessionTabStoreRegistry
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
import com.shifamily.pocketagent.core.NativeWorktreeClient
import com.shifamily.pocketagent.core.NativeWorktreeManagerStore
import com.shifamily.pocketagent.core.WorkspaceInspectorStoreRegistry
import com.shifamily.pocketagent.core.WorkspaceInspectorTab
import com.shifamily.pocketagent.core.WorkspacePairedTerminalBinding
import com.shifamily.pocketagent.core.OriginGuard
import com.shifamily.pocketagent.core.QueuedMasteryUpdate
import com.shifamily.pocketagent.core.ServerKind
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.core.SessionDiffApiClient
import com.shifamily.pocketagent.core.StudyCardRating
import com.shifamily.pocketagent.core.StudyFlashcard
import com.shifamily.pocketagent.core.StudyLearningStatusSnapshot
import com.shifamily.pocketagent.core.StudyMasterySyncOutcome
import com.shifamily.pocketagent.core.TabletChatScrollMemory
import com.shifamily.pocketagent.ui.fastpath.ChatImageCache
import com.shifamily.pocketagent.ui.fastpath.ChatSandboxedRichRenderer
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

    private val noopBrowserWs = NativeBrowserWebSocketFactory { _, _, _, _, _ ->
        error("Unexpected browser WebSocket call")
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
        val deviceApprovalStore = NativeDeviceApprovalStore(
            service = object : NativeDeviceApprovalService {
                override suspend fun lookupDevice(profile: ServerProfile, userCode: String) =
                    DeviceAuthPendingRequestDto("ABCD-2345", "iPad", "10.0.0.2", 1000L, 9000L)
                override suspend fun approveDevice(profile: ServerProfile, confirmation: DeviceApprovalConfirmationToken) =
                    DeviceAuthApproveResponseDto(true, null, "10.0.0.2", 1000L, 9000L)
                override suspend fun denyDevice(profile: ServerProfile, confirmation: DeviceApprovalConfirmationToken) =
                    DeviceAuthDenyResponseDto(true)
                override suspend fun fetchActiveSessions(profile: ServerProfile) =
                    listOf(AuthSessionSummaryDto("s1", "abcd1234", "iPad", 1000L, 2000L, 9000L, true))
                override suspend fun revokeSession(profile: ServerProfile, sessionPublicId: String) =
                    RevokeAuthSessionResponseDto(true, false)
            },
            initialLocked = false,
        )
        deviceApprovalStore.lookup(profile, "ABCD-2345")
        deviceApprovalStore.loadActiveSessions(profile)
        assertNotNull(deviceApprovalStore.currentState.pendingRequest)
        assertEquals(1, deviceApprovalStore.currentState.activeSessions.size)

        val fleetAdminStore = NativeFleetAdminStore(
            service = object : NativeFleetAdminService {
                override suspend fun fetchFleetHosts(profile: ServerProfile) = listOf(
                    FleetAdminHostSummary(
                        id = "h1", hubHostId = null, label = "Test", baseUrl = profile.urlString,
                        online = true, version = "1.0.0", protocolRange = ProtocolRange(21, 21),
                        compatibility = FleetHostCompatibility(true, null, 21, ProtocolRange(21, 21)),
                        drift = FleetVersionDrift(FleetVersionDriftState.CURRENT, "1.0.0", "1.0.0"),
                        versionStatus = FleetHostVersionStatus.OK,
                    ),
                )
                override suspend fun fetchDrainState(profile: ServerProfile, hostId: String?) = FleetDrainStateDto(true)
                override suspend fun probeHealth(profile: ServerProfile, hostId: String?) =
                    HealthPayload("ok", "1.0.0", ProtocolRange(21, 21), 10.0)
                override suspend fun restartHost(profile: ServerProfile, confirmation: FleetRestartConfirmationToken) =
                    FleetRestartAcceptedDto(true, false, emptyList(), 75)
                override suspend fun fetchAgentCliStatuses(profile: ServerProfile, hostId: String?) =
                    listOf(AgentCliStatusItem(InstallableAgentCliId.CLAUDE, "Claude", "official-script", ""))
                override suspend fun refreshAgentClis(profile: ServerProfile, hostId: String?) = emptyList<AgentCliStatusItem>()
                override suspend fun installOrUpdateAgentCli(
                    profile: ServerProfile,
                    hostId: String?,
                    cliId: InstallableAgentCliId,
                    action: AgentInstallAction,
                    onEvent: (AgentInstallProgressEvent) -> Unit,
                ) = Unit
                override suspend fun fetchProvidersAndMcpHealth(profile: ServerProfile, hostId: String?) =
                    ProvidersAndMcpHealthSnapshot(partialWarnings = listOf("warn"))
            },
            initialLocked = false,
        )
        fleetAdminStore.refreshHosts(profile)
        fleetAdminStore.refreshAgentClis(profile, null)
        fleetAdminStore.refreshProvidersAndMcp(profile, null)
        assertFalse(fleetAdminStore.currentState.hosts.isEmpty())
        assertFalse(fleetAdminStore.currentState.cliStatuses.isEmpty())
        assertNotNull(fleetAdminStore.currentState.providersHealth)

        val noteEditorStore = NativeNoteEditorStore(
            service = NativeNoteEditorClient(transport = noopHttp, cookieHeaderProvider = noCookies),
            initialLocked = false,
        )
        val sampleNote = com.shifamily.pocketagent.core.NativeNoteDocument.fromRaw(
            vaultId = "v1",
            path = "notes/secret.md",
            content = "initial",
            version = "12345678abcd",
        )
        noteEditorStore.beginEditing(sampleNote)
        noteEditorStore.updateDraftText("dirty logout draft")
        val annotationsStore = NativeAnnotationsStore(
            service = NativeAnnotationsClient(transport = noopHttp, cookieHeaderProvider = noCookies),
            initialLocked = false,
        )
        val importTriageStore = NativeImportTriageStore(
            service = NativeImportTriageClient(transport = noopHttp, cookieHeaderProvider = noCookies),
            initialLocked = false,
        )
        val docWorkspacesStore = NativeDocWorkspacesStore(
            service = NativeDocWorkspacesClient(transport = noopHttp, cookieHeaderProvider = noCookies),
            initialLocked = false,
        )
        docWorkspacesStore.updateSearchQuery("confidential")
        importTriageStore.setSearchQuery("secret clip")

        val workspaceInspectorRegistry = WorkspaceInspectorStoreRegistry(
            fileBrowserStoreFactory = { locked ->
                NativeFileBrowserStore(
                    service = NativeFileBrowserClient(transport = noopHttp, cookieHeaderProvider = noCookies),
                    initialLocked = locked,
                )
            },
            pairedTerminalStoreFactory = { locked ->
                NativeTerminalStore(
                    service = NativeTerminalClient(
                        transport = noopHeadless,
                        webSocketFactory = noopTerminalWs,
                        cookieHeaderProvider = noCookies,
                    ),
                    initialLocked = locked,
                )
            },
            initialLocked = false,
        )
        val inspectorHandle = workspaceInspectorRegistry.acquireHandle("win-logout-1")
        inspectorHandle.inspectorStore.openInspector(WorkspaceInspectorTab.TERMINAL)
        inspectorHandle.inspectorStore.bindPairedTerminal(
            WorkspacePairedTerminalBinding(
                sessionId = "sh-secret",
                hostId = null,
                cwd = "/srv/secret-repo",
                title = "Secret Shell",
            ),
        )
        val worktreeStore = NativeWorktreeManagerStore(
            service = NativeWorktreeClient(transport = noopHeadless, cookieHeaderProvider = noCookies),
            initialLocked = false,
        )
        worktreeStore.requestDeleteConfirmation(
            com.shifamily.pocketagent.core.WorktreeEntryItem(
                cwd = "/srv/repo/.worktrees/feat",
                name = "feat",
                workspaceLabel = "repo/.worktrees/feat",
                mainRepoCwd = "/srv/repo",
                isMainCheckout = false,
                gitBranch = "feature/secret",
            ),
        )

        val browserStore = NativeBrowserStore(
            service = NativeBrowserClient(
                transport = noopHeadless,
                webSocketFactory = noopBrowserWs,
                cookieHeaderProvider = noCookies,
            ),
            initialLocked = false,
        )
        browserStore.applyZoomAndPan(
            scale = 2.5,
            pan = com.shifamily.pocketagent.core.NativeBrowserPoint(40.0, 20.0),
            viewportSize = com.shifamily.pocketagent.core.NativeBrowserSize(400.0, 800.0),
        )

        val globalSearchStore = NativeGlobalSearchStore(
            service = NativeGlobalSearchClient(
                transport = noopHeadless,
                cookieHeaderProvider = noCookies,
            ),
            initialLocked = false,
        )
        val pdfAnnotationStoreRegistry = PdfAnnotationStoreRegistry(
            service = PdfAnnotationClient(
                transport = noopHttp,
                cookieHeaderProvider = noCookies,
            ),
            initialLocked = false,
        )
        val mainPdfStore = pdfAnnotationStoreRegistry.acquireStore("main-window")
        val breakoutPdfStore = pdfAnnotationStoreRegistry.acquireStore("breakout-window")
        globalSearchStore.seedKnownVaultNames(listOf("Private Vault"))
        globalSearchStore.setQuery("secret deployment token")
        globalSearchStore.setScope(NativeGlobalSearchScope.CHATS)
        globalSearchStore.setAgentFilter(NativeGlobalSearchAgentFilter.CLAUDE)
        globalSearchStore.setDateWindow(NativeGlobalSearchDateWindow.DAYS_7)

        val chatScrollMemory = TabletChatScrollMemory()
        chatScrollMemory.save("coding:s-secret", firstVisibleItemIndex = 12, firstVisibleItemScrollOffset = 48)
        assertEquals(1, chatScrollMemory.count)

        val sessionTabStoreRegistry = SessionTabStoreRegistry(
            chatStoreFactory = { initialLocked, sharedQueueStore ->
                NativeChatStore(
                    service = NativeChatClient(
                        transport = noopHeadless,
                        webSocketFactory = noopStructuredWs,
                        cookieHeaderProvider = noCookies,
                    ),
                    initialLocked = initialLocked,
                    promptQueueStore = sharedQueueStore,
                )
            },
            terminalStoreFactory = { initialLocked ->
                NativeTerminalStore(
                    service = NativeTerminalClient(
                        transport = noopHeadless,
                        webSocketFactory = noopTerminalWs,
                        cookieHeaderProvider = noCookies,
                    ),
                    initialLocked = initialLocked,
                )
            },
            notesStoreFactory = { initialLocked ->
                NativeNotesBrowserStore(
                    service = NativeNotesClient(
                        transport = noopHttp,
                        cookieHeaderProvider = noCookies,
                        sseTransport = noopHeadless,
                    ),
                    initialLocked = initialLocked,
                )
            },
            annotationsStoreFactory = { initialLocked ->
                NativeAnnotationsStore(
                    service = NativeAnnotationsClient(transport = noopHttp, cookieHeaderProvider = noCookies),
                    initialLocked = initialLocked,
                )
            },
            docWorkspacesStoreFactory = { initialLocked ->
                NativeDocWorkspacesStore(
                    service = NativeDocWorkspacesClient(transport = noopHttp, cookieHeaderProvider = noCookies),
                    initialLocked = initialLocked,
                )
            },
            initialLocked = false,
        )
        val mainTabs = sessionTabStoreRegistry.acquireStore("main-window")
        val breakoutTabs = sessionTabStoreRegistry.acquireStore("breakout-window")
        val secretTabTarget = FastPathTargetSelection.CodingSession(
            sessionId = "s-secret-tab",
            hostId = null,
            title = "Secret Tab",
            agentDisplayName = "Claude",
            cwd = "/repo",
            isLive = true,
        )
        mainTabs.openPermanent(secretTabTarget)
        mainTabs.prefillDraftInMemory("top secret draft", profile.id, secretTabTarget.id)
        mainTabs.prefillStagedAttachmentsInMemory(
            listOf(NativeChatComposerAttachment(id = "att-1", fileName = "secret.txt", mimeType = "text/plain", bytes = "x".toByteArray())),
            profile.id,
            secretTabTarget.id,
        )
        breakoutTabs.openPermanent(secretTabTarget)
        assertEquals(1, mainTabs.currentState.tabs.size)
        assertEquals(1, breakoutTabs.currentState.tabs.size)

        val notesTreePrefs = NativeNotesTreePreferences(InMemoryNativeNotesTreePreferenceStore())
        notesTreePrefs.setExpandedFolderPaths(setOf("secret-dir"), profile.id, null, "v1", isLocked = false)
        notesTreePrefs.setLastOpenedNotePath("secret-dir/secret.md", profile.id, null, "v1", isLocked = false)
        notesTreePrefs.setExpandedFolderPaths(setOf("other-dir"), "srv-other", null, "v1", isLocked = false)
        val lastUsedHostStore = InMemoryLastUsedHostStore(
            initialEntries = mapOf(
                profile.id to "agent-02",
                "srv-other" to "mbp",
            ),
        )

        val richGenBeforeLogout = ChatSandboxedRichRenderer.currentWipeGeneration
        val imageGenBeforeLogout = ChatImageCache.currentWipeGeneration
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
                lastUsedHostStore = lastUsedHostStore,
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
            nativeBrowserStore = browserStore,
            nativeGlobalSearchStore = globalSearchStore,
            nativeNotesStore = notesStore,
            nativeNotesTreePreferences = notesTreePrefs,
            loggedOutServerId = profile.id,
            nativeStudyDeckStore = studyStore,
            nativeNoteEditorStore = noteEditorStore,
            nativeAnnotationsStore = annotationsStore,
            pdfAnnotationStoreRegistry = pdfAnnotationStoreRegistry,
            nativeImportTriageStore = importTriageStore,
            nativeDocWorkspacesStore = docWorkspacesStore,
            nativeFileBrowserStore = NativeFileBrowserStore(
                service = NativeFileBrowserClient(transport = noopHttp, cookieHeaderProvider = noCookies),
                initialLocked = false,
            ),
            nativeCiLogStore = NativeCiLogStore(service = opsService, initialLocked = false),
            nativeOpsConsoleStore = NativeOpsConsoleStore(service = opsService, initialLocked = false),
            nativeDeviceApprovalStore = deviceApprovalStore,
            nativeFleetAdminStore = fleetAdminStore,
            nativeSessionLauncherStore = launcherStore,
            nativeMissionControlStore = missionControlStore,
            nativeUsageStore = usageStore,
            workspaceInspectorRegistry = workspaceInspectorRegistry,
            sessionTabStoreRegistry = sessionTabStoreRegistry,
            nativeWorktreeManagerStore = worktreeStore,
            tabletChatScrollMemory = chatScrollMemory,
            onDeviceSummaryManager = null,
        )

        assertTrue(mainTabs.currentState.tabs.isEmpty())
        assertTrue(breakoutTabs.currentState.tabs.isEmpty())
        assertNull(mainTabs.draftText(profile.id, secretTabTarget.id))
        assertTrue(mainTabs.stagedAttachments(profile.id, secretTabTarget.id).isEmpty())
        assertEquals(0, chatScrollMemory.count)
        assertNull(chatScrollMemory.position("coding:s-secret"))
        assertEquals(richGenBeforeLogout + 1L, ChatSandboxedRichRenderer.currentWipeGeneration)
        assertEquals(imageGenBeforeLogout + 1L, ChatImageCache.currentWipeGeneration)
        assertEquals(0, ChatSandboxedRichRenderer.cachedEntryCount)

        assertFalse(notesStore.currentState.isAuthenticated)
        assertNull(notesStore.currentState.activeDocument)
        assertTrue(notesStore.currentState.entries.isEmpty())
        assertTrue(notesStore.currentState.embeddedNoteContents.isEmpty())
        assertTrue(notesStore.currentState.failedEmbeddedNotePaths.isEmpty())
        assertTrue(notesStore.currentState.navHistory.entries.isEmpty())
        assertFalse(notesStore.currentState.canNavigateBack)
        assertFalse(notesStore.currentState.canNavigateForward)
        assertEquals("", notesStore.currentState.quickAppendDraft)
        assertEquals(NativeNotesVaultTreeState.EMPTY, notesTreePrefs.load(profile.id, null, "v1", isLocked = false))
        assertEquals(setOf("other-dir"), notesTreePrefs.load("srv-other", null, "v1", isLocked = false).expandedFolderPaths)
        assertNull(lastUsedHostStore.loadHostId(profile.id))
        assertEquals("mbp", lastUsedHostStore.loadHostId("srv-other"))

        // Full sign-out (loggedOutServerId == null) wipes all remaining servers' persisted tree prefs & Hub hosts.
        val richGenBeforeFullLogout = ChatSandboxedRichRenderer.currentWipeGeneration
        val imageGenBeforeFullLogout = ChatImageCache.currentWipeGeneration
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
                lastUsedHostStore = lastUsedHostStore,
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
            nativeBrowserStore = browserStore,
            nativeGlobalSearchStore = globalSearchStore,
            nativeNotesStore = notesStore,
            nativeNotesTreePreferences = notesTreePrefs,
            loggedOutServerId = null,
            nativeStudyDeckStore = studyStore,
            nativeNoteEditorStore = noteEditorStore,
            nativeAnnotationsStore = annotationsStore,
            pdfAnnotationStoreRegistry = pdfAnnotationStoreRegistry,
            nativeImportTriageStore = importTriageStore,
            nativeDocWorkspacesStore = docWorkspacesStore,
            nativeFileBrowserStore = NativeFileBrowserStore(
                service = NativeFileBrowserClient(transport = noopHttp, cookieHeaderProvider = noCookies),
                initialLocked = false,
            ),
            nativeCiLogStore = NativeCiLogStore(service = opsService, initialLocked = false),
            nativeOpsConsoleStore = NativeOpsConsoleStore(service = opsService, initialLocked = false),
            nativeDeviceApprovalStore = deviceApprovalStore,
            nativeFleetAdminStore = fleetAdminStore,
            nativeSessionLauncherStore = launcherStore,
            nativeMissionControlStore = missionControlStore,
            nativeUsageStore = usageStore,
            workspaceInspectorRegistry = workspaceInspectorRegistry,
            sessionTabStoreRegistry = sessionTabStoreRegistry,
            nativeWorktreeManagerStore = worktreeStore,
            onDeviceSummaryManager = null,
        )
        assertEquals(0, notesTreePrefs.persistedVaultCount)
        assertNull(lastUsedHostStore.loadHostId("srv-other"))
        assertEquals(richGenBeforeFullLogout + 1L, ChatSandboxedRichRenderer.currentWipeGeneration)
        assertEquals(imageGenBeforeFullLogout + 1L, ChatImageCache.currentWipeGeneration)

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

        assertEquals("", deviceApprovalStore.currentState.codeInput)
        assertNull(deviceApprovalStore.currentState.pendingRequest)
        assertTrue(deviceApprovalStore.currentState.activeSessions.isEmpty())

        assertTrue(fleetAdminStore.currentState.hosts.isEmpty())
        assertNull(fleetAdminStore.currentState.selectedHostId)
        assertTrue(fleetAdminStore.currentState.cliStatuses.isEmpty())
        assertTrue(fleetAdminStore.currentState.installJobsByHostKey.isEmpty())
        assertNull(fleetAdminStore.currentState.providersHealth)
        assertEquals(FleetHostRestartPhase.Idle, fleetAdminStore.currentState.restartPhase)

        assertFalse(noteEditorStore.currentState.isEditing)
        assertEquals("", noteEditorStore.currentState.draftText)
        assertFalse(noteEditorStore.currentState.isAuthenticated)
        assertTrue(annotationsStore.currentState.annotations.isEmpty())
        assertFalse(annotationsStore.currentState.isAuthenticated)
        assertTrue(mainPdfStore.currentState.pages.isEmpty())
        assertNull(mainPdfStore.currentState.target)
        assertTrue(breakoutPdfStore.currentState.pages.isEmpty())
        assertNull(breakoutPdfStore.currentState.target)
        assertEquals("", importTriageStore.currentState.searchQuery)
        assertFalse(importTriageStore.currentState.isAuthenticated)
        assertEquals("", docWorkspacesStore.currentState.searchQuery)
        assertFalse(docWorkspacesStore.currentState.isAuthenticated)

        assertFalse(inspectorHandle.inspectorStore.currentState.isAuthenticated)
        assertFalse(inspectorHandle.inspectorStore.currentState.isInspectorOpen)
        assertNull(inspectorHandle.inspectorStore.currentState.pairedTerminal)
        assertTrue(inspectorHandle.inspectorStore.currentState.wipedBySecurityBoundary)
        assertFalse(worktreeStore.currentState.isAuthenticated)
        assertNull(worktreeStore.currentState.entryPendingDeleteConfirmation)
        assertNull(worktreeStore.currentState.pendingRemoteBranchOffer)
        assertTrue(worktreeStore.currentState.repositories.isEmpty())

        assertTrue(browserStore.currentState.requiresWebLogin)
        assertFalse(browserStore.currentState.hasFrame)
        assertFalse(browserStore.hasActiveFrameBuffer)
        assertEquals(1.0, browserStore.currentState.zoomScale, 0.0001)

        assertTrue(globalSearchStore.currentState.requiresWebLogin)
        assertEquals("", globalSearchStore.currentState.query)
        assertEquals(NativeGlobalSearchScope.ALL, globalSearchStore.currentState.scope)
        assertEquals(NativeGlobalSearchAgentFilter.ALL, globalSearchStore.currentState.agentFilter)
        assertEquals(NativeGlobalSearchDateWindow.ANY, globalSearchStore.currentState.dateWindow)
        assertTrue(globalSearchStore.currentState.discoveredVaultNames.isEmpty())
        assertTrue(globalSearchStore.currentState.transcriptHits.isEmpty())
        assertTrue(globalSearchStore.currentState.noteHits.isEmpty())
    }

    @Test
    fun chatImageCacheWipeAllBumpsGenerationAndClearsEntries() {
        val beforeGen = ChatImageCache.currentWipeGeneration
        ChatImageCache.wipeAll()
        assertEquals(beforeGen + 1L, ChatImageCache.currentWipeGeneration)
        assertEquals(0, ChatImageCache.cachedEntryCount)
    }

    @Test
    fun chatSandboxedRichRendererWipeAllBumpsGenerationAndClearsEntries() {
        val beforeGen = ChatSandboxedRichRenderer.currentWipeGeneration
        ChatSandboxedRichRenderer.wipeAll()
        assertEquals(beforeGen + 1L, ChatSandboxedRichRenderer.currentWipeGeneration)
        assertEquals(0, ChatSandboxedRichRenderer.cachedEntryCount)
        assertEquals(0L, ChatSandboxedRichRenderer.totalCachedBytes)
    }
}
