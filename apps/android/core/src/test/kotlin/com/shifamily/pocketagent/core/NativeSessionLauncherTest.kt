package com.shifamily.pocketagent.core

import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class NativeSessionLauncherTest {

    private val standaloneProfile = ServerProfile(
        id = "srv-1",
        name = "Dev Box",
        urlString = "https://dev.example.com",
        kind = ServerKind.STANDALONE,
        createdAtEpochMs = 1_700_000_000_000L,
    )

    private val hubProfile = ServerProfile(
        id = "hub-1",
        name = "Home Hub",
        urlString = "https://hub.example.com",
        kind = ServerKind.HUB,
        createdAtEpochMs = 1_700_000_000_000L,
    )

    private val claudeAgent = NativeLaunchAgentOption(
        id = "claude",
        displayName = "Claude Code",
        available = true,
        transports = listOf(FleetSessionTransport.STRUCTURED, FleetSessionTransport.TERMINAL),
        defaultTransport = FleetSessionTransport.STRUCTURED,
        supportsSkipPermissions = true,
        defaultModel = "claude-sonnet-4-5",
    )

    private val codexAgent = NativeLaunchAgentOption(
        id = "codex",
        displayName = "Codex",
        available = true,
        transports = listOf(FleetSessionTransport.STRUCTURED),
        defaultTransport = FleetSessionTransport.STRUCTURED,
        supportsSkipPermissions = false,
    )

    private val shellAgent = NativeLaunchAgentOption(
        id = "shell",
        displayName = "Shell",
        available = true,
        transports = listOf(FleetSessionTransport.TERMINAL),
        defaultTransport = FleetSessionTransport.TERMINAL,
        supportsSkipPermissions = false,
    )

    @Test
    fun appLockPolicyGatesAndFastPathRouterMissionControlTransitions() {
        assertTrue(AppLockPolicy.allowsSessionLauncherPresentation(false))
        assertTrue(AppLockPolicy.allowsSessionLauncherNetworkActivity(false))
        assertTrue(AppLockPolicy.allowsMissionControlPresentation(false))
        assertTrue(AppLockPolicy.allowsMissionControlNetworkActivity(false))
        assertTrue(AppLockPolicy.allowsMissionControlApprovalDecision(false))
        assertTrue(AppLockPolicy.allowsUsagePresentation(false))
        assertTrue(AppLockPolicy.allowsUsageNetworkActivity(false))

        assertFalse(AppLockPolicy.allowsSessionLauncherPresentation(true))
        assertFalse(AppLockPolicy.allowsSessionLauncherNetworkActivity(true))
        assertFalse(AppLockPolicy.allowsMissionControlPresentation(true))
        assertFalse(AppLockPolicy.allowsMissionControlNetworkActivity(true))
        assertFalse(AppLockPolicy.allowsMissionControlApprovalDecision(true))
        assertFalse(AppLockPolicy.allowsUsagePresentation(true))
        assertFalse(AppLockPolicy.allowsUsageNetworkActivity(true))

        val router = FastPathRouter(preferenceStore = InMemoryFastPathPreferenceStore(initialEnabled = true))
        router.openMissionControl()
        assertTrue(router.currentState.isShowingMissionControl)

        router.selectNativeTarget(
            FastPathTargetSelection.CodingSession("s1", null, "Build", "Claude", "/repo", true),
        )
        assertFalse(router.currentState.isShowingMissionControl)

        router.openMissionControl()
        assertTrue(router.currentState.isShowingMissionControl)
        router.setLocked(true)
        assertFalse(router.currentState.isShowingMissionControl)

        router.setLocked(false)
        router.openMissionControl()
        router.handoffToWebView(WebViewHandoffReason.FULL_WEB_VIEW)
        assertFalse(router.currentState.isShowingMissionControl)

        router.returnToNativeHome()
        router.openMissionControl()
        router.handleServerSwitched()
        assertFalse(router.currentState.isShowingMissionControl)

        router.openMissionControl()
        router.setFastPathEnabled(false)
        assertFalse(router.currentState.isShowingMissionControl)
    }

    @Test
    fun skipPermissionsDefaultsOffAndSerializesExplicitlyWithoutNulls() {
        val draft = NativeCodingSessionLaunchDraft(
            agent = "claude",
            cwd = "/home/dev/repo",
            initialPrompt = "  Inspect failing tests  ",
        )
        assertFalse(draft.skipPermissions)

        val validated = NativeSessionLauncherValidator.validateCodingSession(draft, claudeAgent)
        assertFalse(validated.sessionPayload.skipPermissions)
        assertEquals("Inspect failing tests", validated.sanitizedInitialPrompt)

        val jsonObj = Json.parseToJsonElement(validated.sessionPayload.toJsonString()) as JsonObject
        assertEquals(false, jsonObj["skipPermissions"]?.jsonPrimitive?.booleanOrNull)
        assertFalse("null title must be omitted", jsonObj.containsKey("title"))
        assertFalse("null model must be omitted", jsonObj.containsKey("model"))
    }

    @Test
    fun skipPermissionsRefusedForShellAndUnsupportedAgentsAndResetOnSwitch() = runTest {
        try {
            NativeSessionLauncherValidator.validateCodingSession(
                NativeCodingSessionLaunchDraft(agent = "shell", cwd = "/repo", skipPermissions = true),
                shellAgent,
            )
            fail("Expected shell skipPermissions to be rejected")
        } catch (_: NativeSessionLauncherError.InvalidPayload) {
            // expected
        }

        try {
            NativeSessionLauncherValidator.validateCodingSession(
                NativeCodingSessionLaunchDraft(agent = "codex", cwd = "/repo", skipPermissions = true),
                codexAgent,
            )
            fail("Expected unsupported agent skipPermissions to be rejected")
        } catch (_: NativeSessionLauncherError.InvalidPayload) {
            // expected
        }

        val service = FakeLauncherService(
            snapshot = NativeLaunchOptionsSnapshot(
                hosts = listOf(
                    FleetHostItem(id = "h1", label = "Host 1", online = true, isDefault = true),
                    FleetHostItem(id = "h2", label = "Host 2", online = true),
                ),
                selectedHostId = "h1",
                workspaces = listOf(NativeLaunchWorkspaceOption("/repo", "repo", isGitRepo = true)),
                agents = listOf(claudeAgent, codexAgent, shellAgent),
            ),
        )
        val store = NativeSessionLauncherStore(service = service)
        store.loadOptions(hubProfile, knownHosts = service.snapshot.hosts)
        assertFalse(store.currentState.skipPermissions)

        store.setSkipPermissions(true)
        assertTrue(store.currentState.skipPermissions)

        store.selectAgent("codex")
        assertFalse(store.currentState.skipPermissions)

        store.selectAgent("claude")
        store.setSkipPermissions(true)
        store.setLaunchKind(NativeSessionLaunchKind.POCKET_AGENT)
        assertFalse(store.currentState.skipPermissions)

        store.setLaunchKind(NativeSessionLaunchKind.CODING_SESSION)
        store.setSkipPermissions(true)
        store.switchHost("h2", hubProfile)
        assertFalse(store.currentState.skipPermissions)
    }

    @Test
    fun terminalDropsInitialPromptAndDestinationsRouteCorrectly() {
        val termValidated = NativeSessionLauncherValidator.validateCodingSession(
            NativeCodingSessionLaunchDraft(
                agent = "claude",
                cwd = "/repo",
                transport = FleetSessionTransport.TERMINAL,
                model = "claude-sonnet-4-5",
                initialPrompt = "rm -rf /",
            ),
            claudeAgent,
        )
        assertNull(termValidated.sanitizedInitialPrompt)
        assertNull(termValidated.sessionPayload.model)

        val structuredResult = NativeSessionLaunchResult(
            kind = NativeSessionLaunchKind.CODING_SESSION,
            id = "s-1",
            title = "Build",
            agentDisplayName = "Claude",
            cwd = "/repo",
            transport = FleetSessionTransport.STRUCTURED,
            hashRoute = "#/s/s-1",
            initialPrompt = "Hello",
        )
        val structuredDest = structuredResult.destination(useNativeTerminal = true)
        assertTrue(structuredDest is NativeSessionLaunchDestination.NativeChat)
        assertEquals("Hello", (structuredDest as NativeSessionLaunchDestination.NativeChat).initialPrompt)

        val termResult = structuredResult.copy(transport = FleetSessionTransport.TERMINAL, initialPrompt = null)
        assertTrue(termResult.destination(useNativeTerminal = true) is NativeSessionLaunchDestination.NativeTerminal)
        assertTrue(termResult.destination(useNativeTerminal = false) is NativeSessionLaunchDestination.WebView)

        val pocketResult = NativeSessionLaunchResult(
            kind = NativeSessionLaunchKind.POCKET_AGENT,
            id = "p-1",
            title = "Plan",
            agentDisplayName = "Default",
            hashRoute = "#/planner/p-1",
            initialPrompt = "Summarize notes",
        )
        val pocketDest = pocketResult.destination(useNativeTerminal = true) as NativeSessionLaunchDestination.NativeChat
        assertTrue(pocketDest.target is FastPathTargetSelection.PlannerChat)
        assertEquals("Summarize notes", pocketDest.initialPrompt)
    }

    @Test
    fun worktreeBranchValidationAndContainedPrefillSynthesis() {
        val workspaces = listOf(NativeLaunchWorkspaceOption("/data/repos/app", "app", isGitRepo = true))

        val valid = NativeSessionLauncherStore.synthesizeContainedWorktreeOption(
            "/data/repos/app/.worktrees/feat-x",
            workspaces,
        )
        assertNotNull(valid)
        assertTrue(valid!!.isWorktree)
        assertEquals("app", valid.parentProjectName)
        assertEquals("feat-x", valid.name)

        // Must reject sibling prefix bypass, traversal, and control chars
        assertNull(NativeSessionLauncherStore.synthesizeContainedWorktreeOption("/data/repos/app-other/x", workspaces))
        assertNull(NativeSessionLauncherStore.synthesizeContainedWorktreeOption("/data/repos/app/../secret", workspaces))
        assertNull(NativeSessionLauncherStore.synthesizeContainedWorktreeOption("/data/repos/app/\u0000x", workspaces))

        try {
            NativeSessionLauncherValidator.validateCodingSession(
                NativeCodingSessionLaunchDraft(
                    agent = "claude",
                    cwd = "/data/repos/app",
                    worktreeMode = NativeLaunchWorktreeMode.NEW_WORKTREE,
                    branchMode = NativeLaunchBranchMode.NEW,
                    branchName = "-bad-branch",
                ),
                claudeAgent,
            )
            fail("Expected leading dash branch to fail")
        } catch (_: NativeSessionLauncherError.InvalidPayload) {
            // expected
        }

        val currentMode = NativeSessionLauncherValidator.validateCodingSession(
            NativeCodingSessionLaunchDraft(
                agent = "claude",
                cwd = "/data/repos/app",
                worktreeMode = NativeLaunchWorktreeMode.NEW_WORKTREE,
                branchMode = NativeLaunchBranchMode.CURRENT,
            ),
            claudeAgent,
        )
        val wt = currentMode.worktreePayload
        assertNotNull(wt)
        assertEquals("current", wt!!.branchMode)
        assertNull(wt.branchName)
    }

    @Test
    fun clientFetchAndLaunchRequestsUseOriginAndHubPrefix() = runTest {
        val recordedUrls = mutableListOf<String>()
        var lastPostBody: String? = null
        val transport = object : HeadlessHttpTransport {
            override suspend fun execute(request: HttpRequest, originGuard: OriginGuard): HttpResponse {
                recordedUrls.add("${request.method} ${request.url}")
                if (request.method == "POST") {
                    assertEquals("https://hub.example.com", request.headers["Origin"])
                    lastPostBody = request.body?.toString(Charsets.UTF_8)
                }
                return when {
                    request.url.endsWith("/api/hub/hosts") ->
                        HttpResponse(200, """{"hosts":[{"id":"h1","label":"Box","enabled":true,"isDefault":true,"status":{"online":true}}]}""".toByteArray())
                    request.url.endsWith("/h/h1/api/workspaces") ->
                        HttpResponse(200, """{"workspaces":[{"path":"/repo","name":"repo","isGitRepo":true}]}""".toByteArray())
                    request.url.endsWith("/h/h1/api/agents") ->
                        HttpResponse(200, """{"agents":[{"id":"claude","displayName":"Claude","available":true,"transports":["structured","terminal"],"defaultTransport":"structured","supportsSkipPermissions":true}]}""".toByteArray())
                    request.url.endsWith("/h/h1/api/capabilities") ->
                        HttpResponse(200, """{"agents":[]}""".toByteArray())
                    request.url.endsWith("/h/h1/api/planner/workspaces") ->
                        HttpResponse(200, """{"workspaces":[{"id":"pw-1","name":"Planner","isDefault":true}]}""".toByteArray())
                    request.url.endsWith("/h/h1/api/planner/models") ->
                        HttpResponse(200, """{"models":[{"id":"m1","label":"Model 1","capabilities":["chat"]}]}""".toByteArray())
                    request.url.endsWith("/h/h1/api/projects") ->
                        HttpResponse(200, """{"projects":[{"cwd":"/repo","name":"repo","gitBranch":"main"}]}""".toByteArray())
                    request.url.endsWith("/h/h1/api/sessions") ->
                        HttpResponse(201, """{"id":"sess-99","title":"Fix bug","agent":"claude","agentDisplayName":"Claude","cwd":"/repo","transport":"structured","skipPermissionsEnabled":false}""".toByteArray())
                    else -> HttpResponse(404, ByteArray(0))
                }
            }

            override suspend fun streamSse(
                request: HttpRequest,
                originGuard: OriginGuard,
                maxBytes: Int,
                onLine: (String) -> Boolean,
            ): Int = 200
        }

        val client = NativeSessionLauncherClient(transport = transport, cookieHeaderProvider = { "pa_session=tok" })
        val options = client.fetchLaunchOptions(hubProfile)
        assertEquals("h1", options.selectedHostId)
        assertEquals("main", options.workspaces.first().gitBranch)
        assertTrue(options.agents.any { it.id == "claude" })
        assertTrue(options.agents.any { it.id == "shell" })

        val created = client.launchCodingSession(
            profile = hubProfile,
            draft = NativeCodingSessionLaunchDraft(
                hostId = "h1",
                agent = "claude",
                cwd = "/repo",
                initialPrompt = "Run unit tests",
            ),
            agentOption = options.agents.first { it.id == "claude" },
        )
        assertEquals("sess-99", created.id)
        assertEquals("h1", created.hostId)
        assertEquals("Run unit tests", created.initialPrompt)
        assertFalse(created.skipPermissionsEnabled)
        assertNotNull(lastPostBody)
        assertTrue(lastPostBody!!.contains("\"skipPermissions\":false"))
    }

    @Test
    fun appLockWipesLauncherStoreAndRefusesSubmit() = runTest {
        val service = FakeLauncherService(
            snapshot = NativeLaunchOptionsSnapshot(
                workspaces = listOf(NativeLaunchWorkspaceOption("/repo", "repo")),
                agents = listOf(claudeAgent),
            ),
        )
        val store = NativeSessionLauncherStore(service = service)
        store.loadOptions(standaloneProfile)
        store.setInitialPrompt("Secret prompt")
        store.setSkipPermissions(true)

        store.setLocked(true)
        assertTrue(store.currentState.isLocked)
        assertEquals("", store.currentState.initialPrompt)
        assertFalse(store.currentState.skipPermissions)
        assertTrue(store.currentState.agents.isEmpty())
        assertNull(store.submit(standaloneProfile))
    }

    @Test
    fun nativeChatStorePreservesInitialLaunchPromptAcrossFailureAndWipesOnLock() = runTest {
        val target = FastPathTargetSelection.CodingSession(
            sessionId = "s-42",
            hostId = null,
            title = "New",
            agentDisplayName = "Claude",
            cwd = "/repo",
            isLive = true,
        )
        var shouldFailSend = true
        val sentPrompts = mutableListOf<String>()
        val fakeService = object : NativeChatService {
            override suspend fun fetchHistory(profile: ServerProfile, target: FastPathTargetSelection): List<NativeChatEvent> =
                emptyList()

            override suspend fun subscribePlannerEvents(
                profile: ServerProfile,
                chatId: String,
                hostId: String?,
                onEvent: (NativeChatEvent) -> Unit,
            ) = Unit

            override suspend fun sendPlannerMessage(
                profile: ServerProfile,
                chatId: String,
                hostId: String?,
                content: String,
                attachmentIds: List<String>,
                onEvent: (NativeChatEvent) -> Unit,
            ) = Unit

            override suspend fun queuePlannerMessage(
                profile: ServerProfile,
                chatId: String,
                hostId: String?,
                content: String,
                attachmentIds: List<String>,
            ): Int = 0

            override suspend fun resolvePlannerApproval(
                profile: ServerProfile,
                chatId: String,
                hostId: String?,
                approvalId: String,
                choice: NativeChatApprovalChoice,
                onEvent: (NativeChatEvent) -> Unit,
            ) = Unit

            override suspend fun interruptPlannerChat(profile: ServerProfile, chatId: String, hostId: String?) = Unit

            override suspend fun connectStructuredSession(
                profile: ServerProfile,
                sessionId: String,
                hostId: String?,
                afterSeq: Int?,
                epoch: String?,
                onFrame: (NativeStructuredWSFrame) -> Unit,
                onClosed: (NativeChatError?) -> Unit,
            ): NativeStructuredSessionSocket = object : NativeStructuredSessionSocket {
                override suspend fun sendPrompt(text: String, attachmentIds: List<String>) {
                    if (shouldFailSend) throw NativeChatError.NetworkError("boom")
                    sentPrompts.add(text)
                }

                override suspend fun sendInterrupt() = Unit
                override fun close() = Unit
            }

            override suspend fun resolveSessionPermission(
                profile: ServerProfile,
                sessionId: String,
                hostId: String?,
                requestId: String,
                choice: NativeChatApprovalChoice,
            ) = Unit

            override suspend fun uploadAttachment(
                profile: ServerProfile,
                hostId: String?,
                fileName: String,
                mimeType: String,
                bytes: ByteArray,
            ): String = "att-1"

            override suspend fun markRead(profile: ServerProfile, target: FastPathTargetSelection) = Unit
        }

        val chatStore = NativeChatStore(service = fakeService, scope = backgroundScope)
        assertTrue(chatStore.queueInitialPromptForLaunch("Keep this prompt", standaloneProfile.id, target.id))

        chatStore.open(target, standaloneProfile)
        // Send failed -> prompt MUST remain preserved in draftText for retry!
        assertEquals("Keep this prompt", chatStore.currentState.draftText)
        assertTrue(sentPrompts.isEmpty())

        // Retry succeeds -> draft cleared and prompt delivered.
        shouldFailSend = false
        chatStore.sendDraft(standaloneProfile)
        assertEquals(listOf("Keep this prompt"), sentPrompts)
        assertEquals("", chatStore.currentState.draftText)

        // App Lock wipes queued launch prompt and refuses queueing while locked.
        assertTrue(chatStore.queueInitialPromptForLaunch("Top secret", standaloneProfile.id, target.id))
        chatStore.setLocked(true)
        assertFalse(chatStore.queueInitialPromptForLaunch("Blocked", standaloneProfile.id, target.id))
        chatStore.setLocked(false)
        chatStore.open(target, standaloneProfile)
        assertEquals("", chatStore.currentState.draftText)
    }

    @Test
    fun switchHostClearsPreviousOptionsAndBlocksSubmitWhenTargetHostFails() = runTest {
        val hosts = listOf(
            FleetHostItem(id = "h1", label = "Host A", online = true, isDefault = true),
            FleetHostItem(id = "h2", label = "Host B", online = true),
        )
        val service = FakeLauncherService(
            snapshot = NativeLaunchOptionsSnapshot(
                hosts = hosts,
                selectedHostId = "h1",
                workspaces = listOf(NativeLaunchWorkspaceOption("/host-a/repo", "repo-a", isGitRepo = true)),
                agents = listOf(claudeAgent),
                pocketAgents = listOf(NativeLaunchPocketAgentOption("pa-a", "Planner A", defaultModelId = "pm-a")),
                pocketModels = listOf(NativeLaunchModelOption("pm-a", "Model A")),
                partialWarnings = listOf("warn-a"),
            ),
            failingHosts = setOf("h2"),
        )
        val store = NativeSessionLauncherStore(service = service)
        store.loadOptions(hubProfile, knownHosts = hosts)
        assertTrue(store.currentState.canSubmit)
        assertTrue(store.currentState.hasLoadedSelectedHost)
        assertEquals("h1", store.currentState.selectedHostId)
        assertEquals("/host-a/repo", store.currentState.selectedWorkspacePath)
        assertEquals("claude", store.currentState.selectedAgentId)
        store.setInitialPrompt("Do not send to Host B")
        store.setSkipPermissions(true)

        // Switching to failing Host B must clear all Host A options and block submit in both modes.
        store.switchHost("h2", hubProfile)
        val afterFail = store.currentState
        assertEquals("h2", afterFail.selectedHostId)
        assertEquals(hosts, afterFail.hosts)
        assertTrue(afterFail.workspaces.isEmpty())
        assertTrue(afterFail.agents.isEmpty())
        assertTrue(afterFail.pocketAgents.isEmpty())
        assertTrue(afterFail.pocketModels.isEmpty())
        assertEquals("", afterFail.selectedWorkspacePath)
        assertEquals("", afterFail.selectedAgentId)
        assertEquals("", afterFail.selectedModelValue)
        assertEquals("", afterFail.selectedPocketAgentId)
        assertEquals("", afterFail.selectedPocketModelId)
        assertTrue(afterFail.partialWarnings.isEmpty())
        assertFalse(afterFail.skipPermissions)
        assertFalse(afterFail.hasLoadedSelectedHost)
        assertFalse(afterFail.canSubmit)
        assertNotNull(afterFail.errorMessage)
        assertEquals("Do not send to Host B", afterFail.initialPrompt)

        assertNull(store.submit(hubProfile))
        assertTrue(service.launchedCodingDrafts.isEmpty())

        // Switching to Pocket Agent while Host B is failed must still stay blocked.
        store.setLaunchKind(NativeSessionLaunchKind.POCKET_AGENT)
        assertFalse(store.currentState.canSubmit)
        assertNull(store.submit(hubProfile))
        assertTrue(service.launchedPocketDrafts.isEmpty())
    }

    @Test
    fun initialHubLoadFailureAndMissingExplicitHostBlockSubmitAndPocketChat() = runTest {
        val failingService = FakeLauncherService(
            snapshot = NativeLaunchOptionsSnapshot(),
            failAll = true,
        )
        val store = NativeSessionLauncherStore(service = failingService)
        assertFalse(store.currentState.canSubmit)

        store.loadOptions(hubProfile, initialKind = NativeSessionLaunchKind.POCKET_AGENT)
        store.setInitialPrompt("Secret prompt")
        assertNull(store.currentState.selectedHostId)
        assertTrue(store.currentState.isHub)
        assertFalse(store.currentState.hasLoadedSelectedHost)
        assertFalse(store.currentState.canSubmit)
        assertNotNull(store.currentState.errorMessage)
        assertNull(store.submit(hubProfile))
        assertTrue(failingService.launchedPocketDrafts.isEmpty())

        // Hub snapshot with no enabled hosts (selectedHostId == null) must also block submit.
        val noHostService = FakeLauncherService(
            snapshot = NativeLaunchOptionsSnapshot(
                hosts = listOf(FleetHostItem(id = "h1", label = "Disabled", enabled = false, online = false)),
                selectedHostId = null,
                partialWarnings = listOf("No enabled hosts available on this Hub."),
            ),
        )
        val noHostStore = NativeSessionLauncherStore(service = noHostService)
        noHostStore.loadOptions(hubProfile, initialKind = NativeSessionLaunchKind.POCKET_AGENT)
        assertNull(noHostStore.currentState.selectedHostId)
        assertFalse(noHostStore.currentState.canSubmit)
        assertNull(noHostStore.submit(hubProfile))
        assertTrue(noHostService.launchedPocketDrafts.isEmpty())
    }

    @Test
    fun hubExplicitDisabledHostDoesNotSilentlyFallBackAndClientRequiresHostId() = runTest {
        val requestedUrls = mutableListOf<String>()
        val transport = object : HeadlessHttpTransport {
            override suspend fun execute(request: HttpRequest, originGuard: OriginGuard): HttpResponse {
                requestedUrls.add("${request.method} ${request.url}")
                return when {
                    request.url.endsWith("/api/hub/hosts") -> HttpResponse(
                        200,
                        """{"hosts":[{"id":"h1","label":"Box A","enabled":true,"isDefault":true,"status":{"online":true}},{"id":"h2","label":"Box B","enabled":false,"status":{"online":false}}]}""".toByteArray(),
                    )
                    else -> HttpResponse(404, ByteArray(0))
                }
            }

            override suspend fun streamSse(
                request: HttpRequest,
                originGuard: OriginGuard,
                maxBytes: Int,
                onLine: (String) -> Boolean,
            ): Int = 200
        }
        val client = NativeSessionLauncherClient(transport = transport, cookieHeaderProvider = { "pocketagent_sid=tok" })
        val snap = client.fetchLaunchOptions(hubProfile, hostId = "h2")
        assertNull(snap.selectedHostId)
        assertTrue(snap.partialWarnings.any { it.contains("h2") })
        assertFalse("Must not fetch h1 options when h2 was requested", requestedUrls.any { it.contains("/h/h1/") })

        requestedUrls.clear()
        try {
            client.launchCodingSession(
                profile = hubProfile,
                draft = NativeCodingSessionLaunchDraft(hostId = null, agent = "claude", cwd = "/repo"),
                agentOption = claudeAgent,
            )
            fail("Expected missing Hub hostId to be rejected for coding session")
        } catch (_: NativeSessionLauncherError.InvalidPayload) {
            // expected
        }
        try {
            client.launchPocketChat(
                profile = hubProfile,
                draft = NativePocketChatLaunchDraft(hostId = "   ", initialPrompt = "hi"),
                workspaceNameFallback = null,
            )
            fail("Expected blank Hub hostId to be rejected for Pocket chat")
        } catch (_: NativeSessionLauncherError.InvalidPayload) {
            // expected
        }
        assertTrue("Rejected Hub launches must make zero HTTP calls", requestedUrls.isEmpty())
    }

    @Test
    fun failedSessionCreateCleansUpNewlyCreatedWorktree() = runTest {
        val deleteBodies = mutableListOf<String>()
        var failSessionCreate = true
        val transport = object : HeadlessHttpTransport {
            override suspend fun execute(request: HttpRequest, originGuard: OriginGuard): HttpResponse = when {
                request.url.endsWith("/api/projects/worktree") -> HttpResponse(
                    201,
                    """{"cwd":"/repo/.worktrees/feat-cleanup","branch":"feat/cleanup"}""".toByteArray(),
                )
                request.url.endsWith("/api/sessions") -> if (failSessionCreate) {
                    HttpResponse(500, """{"error":{"message":"spawn failed"}}""".toByteArray())
                } else {
                    HttpResponse(
                        201,
                        """{"id":"s-ok","agent":"claude","cwd":"/repo/.worktrees/feat-cleanup","transport":"structured"}""".toByteArray(),
                    )
                }
                request.url.endsWith("/api/projects/worktree/delete") -> {
                    deleteBodies.add(request.body?.toString(Charsets.UTF_8).orEmpty())
                    HttpResponse(200, """{"ok":true,"branch":"feat/cleanup","mainCwd":"/repo","remote":null}""".toByteArray())
                }
                else -> HttpResponse(404, ByteArray(0))
            }

            override suspend fun streamSse(
                request: HttpRequest,
                originGuard: OriginGuard,
                maxBytes: Int,
                onLine: (String) -> Boolean,
            ): Int = 200
        }
        val client = NativeSessionLauncherClient(transport = transport, cookieHeaderProvider = { "pocketagent_sid=tok" })
        val draft = NativeCodingSessionLaunchDraft(
            agent = "claude",
            cwd = "/repo",
            worktreeMode = NativeLaunchWorktreeMode.NEW_WORKTREE,
            branchMode = NativeLaunchBranchMode.NEW,
            branchName = "feat/cleanup",
        )
        try {
            client.launchCodingSession(standaloneProfile, draft, claudeAgent)
            fail("Expected session creation failure to propagate")
        } catch (_: NativeSessionLauncherError.ServerError) {
            // expected
        }
        assertEquals(1, deleteBodies.size)
        assertTrue(deleteBodies.single().contains("/repo/.worktrees/feat-cleanup"))

        // Successful launch must NOT delete the worktree.
        deleteBodies.clear()
        failSessionCreate = false
        val created = client.launchCodingSession(standaloneProfile, draft, claudeAgent)
        assertEquals("s-ok", created.id)
        assertTrue(deleteBodies.isEmpty())
    }

    private class FakeLauncherService(
        val snapshot: NativeLaunchOptionsSnapshot,
        val failingHosts: Set<String> = emptySet(),
        val failAll: Boolean = false,
    ) : NativeSessionLauncherService {
        val launchedCodingDrafts = mutableListOf<NativeCodingSessionLaunchDraft>()
        val launchedPocketDrafts = mutableListOf<NativePocketChatLaunchDraft>()

        override suspend fun fetchLaunchOptions(
            profile: ServerProfile,
            hostId: String?,
            knownHosts: List<FleetHostItem>,
        ): NativeLaunchOptionsSnapshot {
            if (failAll || (hostId != null && hostId in failingHosts)) {
                throw NativeSessionLauncherError.NetworkError("Host ${hostId ?: "hub"} unreachable")
            }
            return if (hostId != null && snapshot.selectedHostId != null) {
                snapshot.copy(selectedHostId = hostId)
            } else {
                snapshot
            }
        }

        override suspend fun launchCodingSession(
            profile: ServerProfile,
            draft: NativeCodingSessionLaunchDraft,
            agentOption: NativeLaunchAgentOption?,
        ): NativeSessionLaunchResult {
            launchedCodingDrafts.add(draft)
            return NativeSessionLaunchResult(
                kind = NativeSessionLaunchKind.CODING_SESSION,
                id = "s-created",
                hostId = draft.hostId,
                title = draft.title ?: "Session",
                agentDisplayName = agentOption?.displayName ?: draft.agent,
                cwd = draft.cwd,
                transport = draft.transport,
                skipPermissionsEnabled = draft.skipPermissions,
                hashRoute = "#/s/s-created",
                initialPrompt = draft.initialPrompt.trim().ifEmpty { null },
            )
        }

        override suspend fun launchPocketChat(
            profile: ServerProfile,
            draft: NativePocketChatLaunchDraft,
            workspaceNameFallback: String?,
        ): NativeSessionLaunchResult {
            launchedPocketDrafts.add(draft)
            return NativeSessionLaunchResult(
                kind = NativeSessionLaunchKind.POCKET_AGENT,
                id = "p-created",
                hostId = draft.hostId,
                title = draft.title ?: "Chat",
                agentDisplayName = workspaceNameFallback ?: "Pocket Agent",
                hashRoute = "#/planner/p-created",
                initialPrompt = draft.initialPrompt.trim().ifEmpty { null },
            )
        }
    }
}
