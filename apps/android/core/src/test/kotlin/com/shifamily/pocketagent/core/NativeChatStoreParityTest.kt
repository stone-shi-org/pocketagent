package com.shifamily.pocketagent.core

import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.Base64

class NativeChatStoreParityTest {

    private val profile = ServerProfile(
        id = "srv-1",
        name = "Test",
        urlString = "https://pocket.example.com",
        kind = ServerKind.STANDALONE,
        createdAtEpochMs = 1L,
    )

    private class RecordingSocket : NativeStructuredSessionSocket {
        val prompts = mutableListOf<Pair<String, List<String>>>()
        val models = mutableListOf<String>()
        val efforts = mutableListOf<String?>()
        val modes = mutableListOf<String>()
        val localCommands = mutableListOf<Pair<String, String>>()
        val permissions = mutableListOf<Triple<String, NativeChatApprovalChoice, NativeChatQuestionAnswer?>>()
        var closed = false

        override suspend fun sendPrompt(text: String, attachmentIds: List<String>) {
            prompts.add(text to attachmentIds)
        }

        override suspend fun sendInterrupt() {}
        override suspend fun sendModel(model: String) { models.add(model) }
        override suspend fun sendEffort(effort: String?) { efforts.add(effort) }
        override suspend fun sendMode(mode: String) { modes.add(mode) }
        override suspend fun sendLocalCommand(name: String, args: String) { localCommands.add(name to args) }
        override suspend fun sendPermission(
            requestId: String,
            choice: NativeChatApprovalChoice,
            message: String?,
            answer: NativeChatQuestionAnswer?,
        ) {
            permissions.add(Triple(requestId, choice, answer))
        }

        override fun close() { closed = true }
    }

    private class ParityFakeChatService(
        val socket: RecordingSocket = RecordingSocket(),
    ) : NativeChatService {
        var historyResponse: ParsedHistoryResponse = ParsedHistoryResponse(emptyList())
        var targetMetadata: NativeChatFullTargetMetadata? = null
        var resumeHandler: (suspend (NativeResumeSessionRequestPayload) -> NativeChatSessionMetadata)? = null
        var undoHandler: (suspend (String, Boolean) -> NativeTurnUndoResponse)? = null
        var mentionFiles: List<String> = listOf("src/App.kt", "README.md")
        var continueScheduledCount = 0
        var lastPlannerPatch: NativePlannerChatSettingsPatch? = null
        val resumePayloads = mutableListOf<NativeResumeSessionRequestPayload>()
        var onWsFrame: ((NativeStructuredWSFrame) -> Unit)? = null

        override suspend fun fetchHistory(profile: ServerProfile, target: FastPathTargetSelection) =
            historyResponse.events

        override suspend fun fetchHistoryWithMetadata(
            profile: ServerProfile,
            target: FastPathTargetSelection,
            historyWindow: NativeChatHistoryWindow?,
        ) = historyResponse

        override suspend fun fetchFullTargetMetadata(profile: ServerProfile, target: FastPathTargetSelection) =
            targetMetadata

        override suspend fun subscribePlannerEvents(
            profile: ServerProfile,
            chatId: String,
            hostId: String?,
            onEvent: (NativeChatEvent) -> Unit,
        ) {}

        override suspend fun sendPlannerMessage(
            profile: ServerProfile,
            chatId: String,
            hostId: String?,
            content: String,
            attachmentIds: List<String>,
            onEvent: (NativeChatEvent) -> Unit,
        ) {
            onEvent(NativeChatEvent.UserPrompt("u-live", content))
        }

        override suspend fun queuePlannerMessage(
            profile: ServerProfile,
            chatId: String,
            hostId: String?,
            content: String,
            attachmentIds: List<String>,
        ) = 1

        override suspend fun resolvePlannerApproval(
            profile: ServerProfile,
            chatId: String,
            hostId: String?,
            approvalId: String,
            choice: NativeChatApprovalChoice,
            onEvent: (NativeChatEvent) -> Unit,
        ) {}

        override suspend fun interruptPlannerChat(profile: ServerProfile, chatId: String, hostId: String?) {}

        override suspend fun resolveSessionPermission(
            profile: ServerProfile,
            sessionId: String,
            hostId: String?,
            requestId: String,
            choice: NativeChatApprovalChoice,
        ) {}

        override suspend fun connectStructuredSession(
            profile: ServerProfile,
            sessionId: String,
            hostId: String?,
            afterSeq: Int?,
            epoch: String?,
            onFrame: (NativeStructuredWSFrame) -> Unit,
            onClosed: (NativeChatError?) -> Unit,
        ): NativeStructuredSessionSocket {
            onWsFrame = onFrame
            return socket
        }

        override suspend fun uploadAttachment(
            profile: ServerProfile,
            hostId: String?,
            fileName: String,
            mimeType: String,
            bytes: ByteArray,
        ) = "att-$fileName"

        override suspend fun markRead(profile: ServerProfile, target: FastPathTargetSelection) {}

        override suspend fun updatePlannerChatSettings(
            profile: ServerProfile,
            chatId: String,
            hostId: String?,
            patch: NativePlannerChatSettingsPatch,
        ): NativeChatPlannerMetadata {
            lastPlannerPatch = patch
            val nextEffort = when (patch.effort) {
                NativeNullablePatchValue.Unchanged -> "medium"
                NativeNullablePatchValue.Null -> null
                is NativeNullablePatchValue.Value -> patch.effort.value
            }
            return NativeChatPlannerMetadata(
                id = chatId,
                lastModelId = patch.modelId ?: "m1",
                lastEffort = nextEffort,
                thinkingEnabled = patch.thinking ?: true,
            )
        }

        override suspend fun resumeSession(
            profile: ServerProfile,
            hostId: String?,
            payload: NativeResumeSessionRequestPayload,
        ): NativeChatSessionMetadata {
            resumePayloads.add(payload)
            return resumeHandler?.invoke(payload) ?: NativeChatSessionMetadata(
                id = "s-resumed",
                title = payload.title ?: "Resumed",
                agent = payload.agent,
                agentDisplayName = "Claude Code",
                cwd = payload.cwd,
                status = "running",
                skipPermissionsEnabled = payload.skipPermissions,
            )
        }

        override suspend fun fetchMentionableWorkspaceFiles(
            profile: ServerProfile,
            target: FastPathTargetSelection,
            cwd: String?,
            docWorkspaceId: String?,
        ) = mentionFiles

        override suspend fun undoPlannerTurn(
            profile: ServerProfile,
            chatId: String,
            hostId: String?,
            turnId: String,
            confirm: Boolean,
        ): NativeTurnUndoResponse {
            return undoHandler?.invoke(turnId, confirm)
                ?: NativeTurnUndoResponse(ok = true, turnId = turnId, restoredPaths = listOf("doc.md"), skippedConflicts = emptyList())
        }

        override suspend fun scheduleContinueAfterLimit(profile: ServerProfile, sessionId: String, hostId: String?) {
            continueScheduledCount += 1
        }
    }

    @Test
    fun wsFrameBuildersAndEventParserCoverAllParityFramesAndEvents() {
        val modelFrame = Json.parseToJsonElement(NativeChatRequestBuilder.encodeWsModelFrame("s1", "opus")!!) as JsonObject
        assertEquals(JsonPrimitive("model"), modelFrame["type"])
        assertEquals(JsonPrimitive("opus"), modelFrame["model"])

        val effortNull = Json.parseToJsonElement(NativeChatRequestBuilder.encodeWsEffortFrame("s1", null)) as JsonObject
        assertEquals(JsonPrimitive("effort"), effortNull["type"])
        assertEquals(JsonNull, effortNull["effort"])

        val modeFrame = Json.parseToJsonElement(NativeChatRequestBuilder.encodeWsModeFrame("s1", "plan")!!) as JsonObject
        assertEquals(JsonPrimitive("mode"), modeFrame["type"])
        assertEquals(JsonPrimitive("plan"), modeFrame["mode"])

        val localCmd = Json.parseToJsonElement(NativeChatRequestBuilder.encodeWsLocalCommandFrame("s1", "status", "")!!) as JsonObject
        assertEquals(JsonPrimitive("local_command"), localCmd["type"])
        assertEquals(JsonPrimitive("status"), localCmd["name"])

        val permAnswer = NativeChatQuestionAnswer(answers = mapOf("Q1" to "Opt A"))
        val permFrame = Json.parseToJsonElement(
            NativeChatRequestBuilder.encodeWsPermissionFrame("s1", "r1", NativeChatApprovalChoice.ALLOW_ONCE, answer = permAnswer),
        ) as JsonObject
        assertNotNull(permFrame["answer"])

        // Unloaded input fails closed (allowsInlineApproval == false)
        val unloadedPerm = NativeChatEventParser.parse(
            """{"kind":"permission_request","id":"p1","toolName":"Bash","title":"Run","inputLoaded":false,"input":{"command":"ls"}}""",
        ) as NativeChatEvent.PermissionRequest
        assertFalse(unloadedPerm.request.isInputLoaded)
        assertFalse(unloadedPerm.request.allowsInlineApproval)

        // AskUserQuestion parses questions[]
        val askPerm = NativeChatEventParser.parse(
            """{"kind":"permission_request","id":"p2","toolName":"AskUserQuestion","title":"Question","input":{},"questions":[{"question":"Which?","header":"Choice","options":[{"label":"A","description":"First"}],"multiSelect":false}]}""",
        ) as NativeChatEvent.PermissionRequest
        assertTrue(askPerm.request.effectiveHasQuestions)
        assertEquals(1, askPerm.request.questions.size)
        assertFalse(askPerm.request.allowsInlineApproval)

        // Event parsing: effort_changed, commands_available, turn_suggestions, prompt_suggestion, page_delta, turn_complete, images
        val b64 = Base64.getEncoder().encodeToString(byteArrayOf(9, 8, 7))
        val up = NativeChatEventParser.parse(
            """{"kind":"user_prompt","id":"u1","text":"hi","image":{"mediaType":"image/png","data":"$b64"}}""",
        ) as NativeChatEvent.UserPrompt
        assertNotNull(up.image)

        val tr = NativeChatEventParser.parse(
            """{"kind":"tool_result","id":"r1","toolUseId":"tu1","content":"ok","image":{"mediaType":"image/webp","data":"$b64"}}""",
        ) as NativeChatEvent.ToolResult
        assertNotNull(tr.image)

        val tc = NativeChatEventParser.parse(
            """{"kind":"turn_complete","turnId":"turn-9","undone":false,"changedFiles":[{"workspaceId":"w1","relPath":"a.md","summary":"Updated"}]}""",
        ) as NativeChatEvent.TurnComplete
        assertEquals("turn-9", tc.turnId)
        assertEquals(1, tc.changedFiles.size)

        val eff = NativeChatEventParser.parse("""{"kind":"effort_changed","effort":null}""") as NativeChatEvent.EffortChanged
        assertNull(eff.effort)

        val pd = NativeChatEventParser.parse(
            """{"kind":"page_delta","id":"pd-1","source":"dom","tabId":2,"url":"https://x.test","added":[]}""",
        ) as NativeChatEvent.PageDelta
        assertEquals("pd-1", pd.item.id)
    }

    @Test
    fun commandsAvailableReplacesInsteadOfMergingAndImagesCompactionStoredInMemory() {
        val service = ParityFakeChatService()
        val store = NativeChatStore(service = service)

        store.applyEvent(
            NativeChatEvent.CommandsAvailable(listOf(NativeSlashCommandInfo("alpha", "First"), NativeSlashCommandInfo("beta", "Second"))),
            NativeChatStreamSource.STRUCTURED_WS,
        )
        assertEquals(listOf("alpha", "beta"), store.currentState.liveSlashCommands.map { it.name })

        store.applyEvent(
            NativeChatEvent.CommandsAvailable(listOf(NativeSlashCommandInfo("gamma", "Only"))),
            NativeChatStreamSource.STRUCTURED_WS,
        )
        assertEquals(listOf("gamma"), store.currentState.liveSlashCommands.map { it.name })

        store.applyEvent(
            NativeChatEvent.ContextCompaction("cc1", "Compact details", 5000, 1000, "manual"),
            NativeChatStreamSource.STRUCTURED_WS,
        )
        assertEquals("Compact details", store.currentState.compactionDetailsById["cc1"]?.summary)

        store.applyEvent(NativeChatEvent.CommandOutput("co1", "Version 1.0"), NativeChatStreamSource.STRUCTURED_WS)
        assertTrue("co1" in store.currentState.commandOutputIds)

        store.applyEvent(NativeChatEvent.TurnSuggestions("t1", listOf("Next step")), NativeChatStreamSource.STRUCTURED_WS)
        assertEquals(listOf("Next step"), store.currentState.latestTurnSuggestions)

        // Lock wipes all parity maps immediately
        store.setLocked(true)
        assertTrue(store.currentState.liveSlashCommands.isEmpty())
        assertTrue(store.currentState.compactionDetailsById.isEmpty())
        assertTrue(store.currentState.commandOutputIds.isEmpty())
        assertTrue(store.currentState.latestTurnSuggestions.isEmpty())
    }

    @Test
    fun inPlaceResumeCarriesExactSkipPermissionsAndRetainsDraftOnFailure() = runBlocking {
        val service = ParityFakeChatService()
        service.targetMetadata = NativeChatFullTargetMetadata(
            skipApprovalsEnabled = true,
            sessionMetadata = NativeChatSessionMetadata(
                id = "s-ended",
                title = "Ended Session",
                agent = "claude",
                agentDisplayName = "Claude Code",
                cwd = "/repo",
                status = "exited",
                transport = "structured",
                agentSessionId = "conv-uuid-1",
                skipPermissionsEnabled = true,
            ),
        )
        val store = NativeChatStore(service = service)
        val endedTarget = FastPathTargetSelection.CodingSession(
            sessionId = "s-ended",
            hostId = null,
            title = "Ended Session",
            agentDisplayName = "Claude Code",
            cwd = "/repo",
            isLive = false,
            skipPermissionsEnabled = true,
        )

        store.open(endedTarget, profile)
        assertTrue(store.currentState.canResumeInComposer)

        // 1. Failure retains draft and attachments
        service.resumeHandler = { throw NativeChatError.NetworkError("offline") }
        store.updateDraftText("Please continue")
        store.addAttachment(NativeChatComposerAttachment(fileName = "log.txt", mimeType = "text/plain", bytes = "err".toByteArray()))
        store.sendDraft(profile)
        assertEquals("Please continue", store.currentState.draftText)
        assertEquals(1, store.currentState.stagedAttachments.size)
        assertEquals("offline", store.currentState.errorMessage)

        // 2. Success carries over exact skipPermissions = true and notifies callback
        var resumedTo: FastPathTargetSelection? = null
        store.onSessionResumed = { _, newTarget, _, _ -> resumedTo = newTarget }
        service.resumeHandler = null
        store.sendDraft(profile)

        assertEquals(2, service.resumePayloads.size)
        assertTrue(service.resumePayloads.last().skipPermissions)
        assertFalse(service.resumePayloads.last().forkSession)
        assertEquals("structured", service.resumePayloads.last().transport)
        assertEquals("conv-uuid-1", service.resumePayloads.last().resumeAgentSessionId)
        assertTrue((resumedTo as FastPathTargetSelection.CodingSession).skipPermissionsEnabled)
        assertEquals("", store.currentState.draftText)
    }

    @Test
    fun askUserQuestionSubmissionAndUnloadedApprovalFailClosed() = runBlocking {
        val service = ParityFakeChatService()
        val store = NativeChatStore(service = service)
        val liveTarget = FastPathTargetSelection.CodingSession("s1", null, "Live", "Claude", "/repo", isLive = true)
        store.open(liveTarget, profile)

        // Unloaded approval cannot be allowed inline
        store.applyEvent(
            NativeChatEvent.PermissionRequest(
                NativeChatApprovalRequest(
                    id = "perm-unloaded",
                    toolName = "Bash",
                    title = "Run",
                    isInputLoaded = false,
                ),
            ),
            NativeChatStreamSource.STRUCTURED_WS,
        )
        assertFalse(
            store.resolveApproval(
                approvalId = "perm-unloaded",
                choice = NativeChatApprovalChoice.ALLOW_ONCE,
                explicitUserAction = true,
                profile = profile,
            ),
        )

        // AskUserQuestion requires explicitUserAction = true
        store.applyEvent(
            NativeChatEvent.PermissionRequest(
                NativeChatApprovalRequest(
                    id = "q-req",
                    toolName = "AskUserQuestion",
                    title = "Choose",
                    hasQuestions = true,
                    questions = listOf(NativeChatQuestionItem("Env?", options = listOf(NativeChatQuestionOption("Prod")))),
                ),
            ),
            NativeChatStreamSource.STRUCTURED_WS,
        )
        val ans = NativeChatQuestionAnswer(mapOf("Env?" to "Prod"))
        assertFalse(store.submitQuestionAnswer("q-req", ans, explicitUserAction = false))
        assertTrue(store.submitQuestionAnswer("q-req", ans, explicitUserAction = true))
        assertEquals(1, service.socket.permissions.size)
        assertEquals(ans, service.socket.permissions[0].third)
    }

    @Test
    fun plannerUndoTurnHandlesConflictsAndConfirmationAndSettingsPatch() = runBlocking {
        val service = ParityFakeChatService()
        val store = NativeChatStore(service = service)
        val chatTarget = FastPathTargetSelection.PlannerChat("chat-1", null, "Docs", "Work")
        store.open(chatTarget, profile)

        store.applyEvent(
            NativeChatEvent.TurnComplete(
                turnId = "turn-42",
                changedFiles = listOf(NativeDocTurnChangedFile("ws-1", "notes.md", "Edited")),
            ),
            NativeChatStreamSource.OBSERVER,
        )

        // First call returns conflict -> parks pendingUndoConflict
        service.undoHandler = { turnId, confirm ->
            if (!confirm) {
                NativeTurnUndoResponse(
                    ok = false,
                    turnId = turnId,
                    restoredPaths = emptyList(),
                    skippedConflicts = listOf(NativeTurnUndoConflict("notes.md", "user", 100L, "Modified after turn")),
                )
            } else {
                NativeTurnUndoResponse(ok = true, turnId = turnId, restoredPaths = listOf("notes.md"), skippedConflicts = emptyList())
            }
        }
        assertFalse(store.undoPlannerTurn("turn-42", confirm = false, profile = profile))
        assertNotNull(store.currentState.pendingUndoConflict)
        assertFalse(store.currentState.turnChangedFilesByFooterId.values.first().undone)

        // Confirmed undo succeeds and marks turn undone
        assertTrue(store.undoPlannerTurn("turn-42", confirm = true, profile = profile))
        assertNull(store.currentState.pendingUndoConflict)
        assertTrue(store.currentState.turnChangedFilesByFooterId.values.first().undone)

        // PATCH effort to Default (explicit null)
        store.setEffort(null, profile)
        assertEquals(NativeNullablePatchValue.Null, service.lastPlannerPatch?.effort)
    }

    @Test
    fun followUpSuggestionFillsComposerWithoutAutoSendingOrTouchingDraftAndAttachments() = runBlocking {
        val service = ParityFakeChatService()
        val store = NativeChatStore(service = service)
        val liveTarget = FastPathTargetSelection.CodingSession(
            sessionId = "s-live-sug",
            hostId = null,
            title = "Live Session",
            agentDisplayName = "Claude",
            cwd = "/repo",
            isLive = true,
        )
        store.open(liveTarget, profile)
        store.applyStructuredWSFrame(
            NativeStructuredWSFrame.Attached(
                status = "running",
                busy = false,
                epoch = "ep-1",
                replayEvents = emptyList(),
                pendingPermissions = emptyList(),
            ),
        )

        // Stage an attachment alongside an empty draft, tap suggestion -> fills composer, never sends
        val attachment = NativeChatComposerAttachment(
            fileName = "report.pdf",
            mimeType = "application/pdf",
            bytes = "%PDF-1.7".toByteArray(),
        )
        store.addAttachment(attachment)
        val firstRes = store.applyFollowUpSuggestion("Summarize recent failures")
        assertEquals(
            NativeFollowUpSuggestionResult.FilledEmptyDraft("Summarize recent failures"),
            firstRes,
        )
        assertEquals("Summarize recent failures", store.currentState.draftText)
        assertEquals(listOf(attachment), store.currentState.stagedAttachments)
        assertTrue("Suggestion tap must NEVER auto-send prompts", service.socket.prompts.isEmpty())

        // With a half-written draft + staged attachment, tapping another suggestion preserves the
        // draft verbatim, appends on a new line, leaves attachments intact, and sends nothing.
        store.updateDraftText("Please inspect report.pdf before merging")
        val secondRes = store.applyFollowUpSuggestion("Run unit tests")
        assertEquals(
            NativeFollowUpSuggestionResult.AppendedToNonEmptyDraft(
                "Please inspect report.pdf before merging\nRun unit tests",
            ),
            secondRes,
        )
        assertEquals(
            "Please inspect report.pdf before merging\nRun unit tests",
            store.currentState.draftText,
        )
        assertEquals(listOf(attachment), store.currentState.stagedAttachments)
        assertTrue("Suggestion tap must NEVER send staged attachments", service.socket.prompts.isEmpty())

        // Repeated tap of the same suggestion does not duplicate it.
        assertEquals(
            NativeFollowUpSuggestionResult.Ignored,
            store.applyFollowUpSuggestion("Run unit tests"),
        )
        assertEquals(
            "Please inspect report.pdf before merging\nRun unit tests",
            store.currentState.draftText,
        )

        // While locked, suggestion tap is ignored and state stays wiped.
        store.setLocked(true)
        assertEquals(
            NativeFollowUpSuggestionResult.Ignored,
            store.applyFollowUpSuggestion("Should be ignored while locked"),
        )
        assertEquals("", store.currentState.draftText)
        assertTrue(store.currentState.stagedAttachments.isEmpty())
        assertTrue(service.socket.prompts.isEmpty())
    }
}
