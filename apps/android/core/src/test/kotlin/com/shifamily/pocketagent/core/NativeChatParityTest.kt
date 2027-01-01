package com.shifamily.pocketagent.core

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.Base64
import java.util.Locale
import java.util.TimeZone

class NativeChatParityTest {

    // ---- Disclosures, Header Models, Composer Status Line & Approval Mode ----

    @Test
    fun disclosureBuilderSortsBySeverityAndFailsClosedOnUnknownModes() {
        assertFalse(NativeDisclosureBuilder.isAutoApprovingAgentMode(null))
        assertFalse(NativeDisclosureBuilder.isAutoApprovingAgentMode("default"))
        assertFalse(NativeDisclosureBuilder.isAutoApprovingAgentMode("plan"))
        assertFalse(NativeDisclosureBuilder.isAutoApprovingAgentMode("dontAsk"))
        assertTrue(NativeDisclosureBuilder.isAutoApprovingAgentMode("auto"))
        assertTrue(NativeDisclosureBuilder.isAutoApprovingAgentMode("acceptEdits"))
        assertTrue(NativeDisclosureBuilder.isAutoApprovingAgentMode("futureCustomMode"))

        val session = NativeChatSessionMetadata(
            id = "s1",
            agent = "claude",
            agentDisplayName = "Claude Code",
            skipPermissionsEnabled = true,
            approvalDisclosure = "Host allows edits",
            providerDisclosure = "Custom proxy",
            fleetMcpAttached = true,
            notesMcpAttached = true,
            browserMcpAttached = true,
            desktopMcpAttached = true,
        )
        val items = NativeDisclosureBuilder.buildCodingSessionDisclosures(
            session = session,
            currentModeId = "auto",
            currentModeLabel = "Auto",
        )
        assertEquals(7, items.size)
        assertEquals(NativeDisclosureVariant.DANGER, items.first().variant)
        assertEquals("Auto-approve · Auto", items.first().label)
        assertEquals(NativeDisclosureVariant.INFO, items.last().variant)
        assertEquals("notes-mcp", items.last().id)

        val summary = NativeDisclosureBuilder.pillSummary(items)!!
        assertEquals("Auto-approve · Auto +6", summary.wideTitle)
        assertEquals("7", summary.compactCountText)
    }

    @Test
    fun modelInfoPreservesFreeFormEffortLevelsAndCompactLabel() {
        val obj = Json.parseToJsonElement(
            """
            {
              "value": "claude-opus-4-7",
              "resolvedModel": "claude-opus-4-7-2026",
              "displayName": "Claude Opus 4.7",
              "supportsEffort": true,
              "supportedEffortLevels": ["low", "medium", "high", "xhigh", "max", "custom-turbo"]
            }
            """.trimIndent(),
        ) as JsonObject
        val model = NativeChatModelInfo.parse(obj)!!
        assertTrue(model.supportsEffort)
        assertEquals(listOf("low", "medium", "high", "xhigh", "max", "custom-turbo"), model.supportedEffortLevels)
        assertEquals("Extra high", NativeChatHeaderFormatter.effortLabel("xhigh"))
        assertEquals("Custom-turbo", NativeChatHeaderFormatter.effortLabel("custom-turbo"))
        assertEquals(
            "Claude Opus 4.7 · Extra high",
            NativeChatHeaderFormatter.compactModelAndEffortLabel("Claude Opus 4.7", true, "xhigh", true),
        )
        assertEquals(
            "Claude Opus 4.7 · Think off",
            NativeChatHeaderFormatter.compactModelAndEffortLabel("Claude Opus 4.7", true, "high", false),
        )
        assertEquals(
            "Claude Opus 4.7",
            NativeChatHeaderFormatter.compactModelAndEffortLabel("Claude Opus 4.7", false, "high", false),
        )
    }

    @Test
    fun contextUsageAndRateLimitFormatting() {
        val tiny = NativeChatHeaderFormatter.formatContextUsage(NativeContextUsage(10, 200_000))
        assertEquals("<1% of context", tiny.label)
        assertEquals(NativeContextUsageLevel.NORMAL, tiny.level)

        val warn = NativeChatHeaderFormatter.formatContextUsage(NativeContextUsage(80_000, 100_000))
        assertEquals(80, warn.percent)
        assertEquals(NativeContextUsageLevel.WARN, warn.level)

        val danger = NativeChatHeaderFormatter.formatContextUsage(NativeContextUsage(95_000, 100_000))
        assertEquals(95, danger.percent)
        assertEquals(NativeContextUsageLevel.DANGER, danger.level)

        val rlLabel = NativeRateLimitInfo(provider = "claude", resetsAtLabel = "3:00 PM")
        assertEquals("Usage limit reached. Resets 3:00 PM.", rlLabel.detailText(Locale.US, TimeZone.getTimeZone("UTC")))

        val rlNone = NativeRateLimitInfo(provider = "claude")
        assertEquals("Usage limit reached. Reset time is unavailable.", rlNone.detailText(Locale.US, TimeZone.getTimeZone("UTC")))
    }

    @Test
    fun composerStatusLineEnforcesExactPriorityOrder() {
        val rateLimit = NativeRateLimitInfo(provider = "claude", resetsAtLabel = "4 PM")
        val highUsage = NativeContextUsage(85_000, 100_000)

        // Locked always hides status line
        assertNull(
            ComposerStatusLine.build(
                isLocked = true,
                isCodingSession = true,
                isPlannerChat = false,
                sessionIsLive = true,
                connectionState = NativeChatConnectionBadgeState.DISCONNECTED,
                isReconnecting = false,
                isResuming = true,
                rateLimit = rateLimit,
                chatErrorMessage = "boom",
                contextUsage = highUsage,
                hasRecoveredDraft = true,
                cannotResumeReason = "Cannot resume",
            ),
        )

        // 1. Chat error beats everything
        val p1 = ComposerStatusLine.build(
            isLocked = false,
            isCodingSession = true,
            isPlannerChat = false,
            sessionIsLive = true,
            connectionState = NativeChatConnectionBadgeState.DISCONNECTED,
            isReconnecting = false,
            isResuming = true,
            rateLimit = rateLimit,
            chatErrorMessage = "Server error",
            dictationErrorMessage = "Mic error",
            contextUsage = highUsage,
            hasRecoveredDraft = true,
            cannotResumeReason = "Cannot resume",
        )!!
        assertEquals(ComposerStatusKind.CHAT_ERROR, p1.kind)

        // 2. Dictation error beats disconnected
        val p2 = ComposerStatusLine.build(
            isLocked = false,
            isCodingSession = true,
            isPlannerChat = false,
            sessionIsLive = true,
            connectionState = NativeChatConnectionBadgeState.DISCONNECTED,
            isReconnecting = false,
            isResuming = true,
            rateLimit = rateLimit,
            dictationErrorMessage = "Mic denied",
            contextUsage = highUsage,
            hasRecoveredDraft = true,
        )!!
        assertEquals(ComposerStatusKind.DICTATION_ERROR, p2.kind)

        // 3. Disconnected/reconnecting beats resuming and merges rateLimit
        val p3 = ComposerStatusLine.build(
            isLocked = false,
            isCodingSession = true,
            isPlannerChat = false,
            sessionIsLive = true,
            connectionState = NativeChatConnectionBadgeState.RECONNECTING,
            isReconnecting = true,
            isResuming = true,
            rateLimit = rateLimit,
            contextUsage = highUsage,
            hasRecoveredDraft = true,
        )!!
        assertEquals(ComposerStatusKind.RECONNECTING, p3.kind)
        assertTrue(p3.showsScheduleContinue)

        // 4. Resuming beats rate limit
        val p4 = ComposerStatusLine.build(
            isLocked = false,
            isCodingSession = true,
            isPlannerChat = false,
            sessionIsLive = true,
            connectionState = NativeChatConnectionBadgeState.CONNECTED,
            isReconnecting = false,
            isResuming = true,
            rateLimit = rateLimit,
            contextUsage = highUsage,
            hasRecoveredDraft = true,
        )!!
        assertEquals(ComposerStatusKind.RESUMING, p4.kind)
        assertTrue(p4.showsStopAction)

        // 5. Rate limit beats usage >= 80%
        val p5 = ComposerStatusLine.build(
            isLocked = false,
            isCodingSession = true,
            isPlannerChat = false,
            sessionIsLive = true,
            connectionState = NativeChatConnectionBadgeState.CONNECTED,
            isReconnecting = false,
            isResuming = false,
            rateLimit = rateLimit,
            rateLimitScheduledSuccess = true,
            contextUsage = highUsage,
            hasRecoveredDraft = true,
        )!!
        assertEquals(ComposerStatusKind.RATE_LIMIT, p5.kind)
        assertTrue(p5.showsScheduleContinue)
        assertTrue(p5.isContinueScheduled)

        // 6. Usage >= 80% beats recovered draft
        val p6 = ComposerStatusLine.build(
            isLocked = false,
            isCodingSession = true,
            isPlannerChat = false,
            sessionIsLive = true,
            connectionState = NativeChatConnectionBadgeState.CONNECTED,
            isReconnecting = false,
            isResuming = false,
            contextUsage = highUsage,
            hasRecoveredDraft = true,
            cannotResumeReason = "No folder",
        )!!
        assertEquals(ComposerStatusKind.USAGE_WARNING, p6.kind)
        assertTrue(p6.text.contains("85%"))

        // 7. Recovered draft beats cannot-resume
        val p7 = ComposerStatusLine.build(
            isLocked = false,
            isCodingSession = true,
            isPlannerChat = false,
            sessionIsLive = false,
            connectionState = NativeChatConnectionBadgeState.DISCONNECTED,
            isReconnecting = false,
            isResuming = false,
            hasRecoveredDraft = true,
            cannotResumeReason = "Cannot resume — ended",
        )!!
        assertEquals(ComposerStatusKind.RECOVERED_DRAFT, p7.kind)

        // 8. Cannot-resume shown when nothing higher priority applies
        val p8 = ComposerStatusLine.build(
            isLocked = false,
            isCodingSession = true,
            isPlannerChat = false,
            sessionIsLive = false,
            connectionState = NativeChatConnectionBadgeState.DISCONNECTED,
            isReconnecting = false,
            isResuming = false,
            hasRecoveredDraft = false,
            cannotResumeReason = "Cannot resume — ended",
        )!!
        assertEquals(ComposerStatusKind.CANNOT_RESUME, p8.kind)
        assertTrue(p8.showsOpenFullWebAction)
    }

    @Test
    fun composerApprovalModeReflectsRealStateAndNeverInventsBypass() {
        val sessionTarget = FastPathTargetSelection.CodingSession(
            sessionId = "s1",
            hostId = null,
            title = "Fix bug",
            agentDisplayName = "Claude",
            cwd = "/repo",
            isLive = true,
            skipPermissionsEnabled = false,
        )
        val modes = listOf(NativeAgentModeInfo("default", "Default"), NativeAgentModeInfo("plan", "Plan"))

        assertNull(ComposerApprovalMode.resolve(isLocked = true, target = sessionTarget))

        val ask = ComposerApprovalMode.resolve(
            isLocked = false,
            target = sessionTarget,
            sessionMetadata = NativeChatSessionMetadata(id = "s1", skipPermissionsEnabled = false),
            sessionIsLive = true,
            connectionState = NativeChatConnectionBadgeState.CONNECTED,
            availableModes = modes,
        )!!
        assertEquals(ComposerApprovalModeKind.ASK_FIRST, ask.kind)
        assertEquals("Ask first", ask.label)
        assertFalse(ask.isWarning)
        assertTrue(ask.supportsModeSelection)

        val auto = ComposerApprovalMode.resolve(
            isLocked = false,
            target = sessionTarget.copy(skipPermissionsEnabled = true),
            sessionMetadata = NativeChatSessionMetadata(id = "s1", skipPermissionsEnabled = true),
            sessionIsLive = true,
            connectionState = NativeChatConnectionBadgeState.CONNECTED,
            availableModes = modes,
        )!!
        assertEquals(ComposerApprovalModeKind.AUTO_APPROVE, auto.kind)
        assertTrue(auto.isWarning)
        assertTrue(auto.skipPermissionsEnabled)

        val plannerTarget = FastPathTargetSelection.PlannerChat("c1", null, "Notes", "Vault", false)
        val editsAuto = ComposerApprovalMode.resolve(
            isLocked = false,
            target = plannerTarget,
            plannerMetadata = NativeChatPlannerMetadata(
                id = "c1",
                docWorkspaceId = "dw1",
                docWorkspaceName = "Docs",
                docWorkspaceAutoApproveEdits = true,
            ),
        )!!
        assertEquals(ComposerApprovalModeKind.EDITS_AUTO_APPROVED, editsAuto.kind)
        assertEquals("Edits auto-approved", editsAuto.label)
        assertTrue(editsAuto.isWarning)
        assertFalse(editsAuto.supportsModeSelection)
    }

    // ---- Parity Models: PATCH, Resume Policy, Questions, Export, History Navigator ----

    @Test
    fun plannerSettingsPatchDistinguishesUnchangedVsNullVsValue() {
        val unchanged = NativePlannerChatSettingsPatch(modelId = "m1").toJsonObject()
        assertEquals(JsonPrimitive("m1"), unchanged["modelId"])
        assertFalse("effort" in unchanged)
        assertFalse("thinking" in unchanged)

        val resetEffort = NativePlannerChatSettingsPatch(effort = NativeNullablePatchValue.Null, thinking = false).toJsonObject()
        assertTrue("effort" in resetEffort)
        assertEquals(JsonNull, resetEffort["effort"])
        assertEquals(JsonPrimitive(false), resetEffort["thinking"])

        val setEffort = NativePlannerChatSettingsPatch(effort = NativeNullablePatchValue.Value("xhigh")).toJsonObject()
        assertEquals(JsonPrimitive("xhigh"), setEffort["effort"])
    }

    @Test
    fun resumePolicyCarriesExactSkipPermissionsAndSingleFlightGuards() {
        val guard = NativeResumeSingleFlightGuard()
        assertTrue(guard.tryBegin())
        assertFalse(guard.tryBegin())
        guard.finish()
        assertTrue(guard.tryBegin())
        guard.finish()

        val endedNormal = FastPathTargetSelection.CodingSession("s1", "h1", "Refactor", "Claude", "/repo", isLive = false, skipPermissionsEnabled = false)
        val metaNormal = NativeChatSessionMetadata(
            id = "s1",
            agent = "claude",
            agentDisplayName = "Claude Code",
            cwd = "/repo",
            status = "exited",
            transport = "structured",
            agentSessionId = "as-123",
            skipPermissionsEnabled = false,
        )
        val stateNormal = NativeChatResumePolicy.resolveState(
            target = endedNormal,
            sessionIsLive = false,
            sessionMetadata = metaNormal,
            conversationMetadata = null,
            transcriptAgentSessionId = null,
            transcriptCwd = null,
            isLoadingHistory = false,
            hasLoadedMetadata = true,
        )
        val descNormal = (stateNormal as NativeChatResumeState.CanResume).descriptor
        assertFalse(descNormal.skipPermissions)
        val payloadNormal = NativeChatResumePolicy.buildRequestPayload(descNormal).toJsonObject()
        assertEquals(JsonPrimitive("as-123"), payloadNormal["resumeAgentSessionId"])
        assertEquals(JsonPrimitive(false), payloadNormal["forkSession"])
        assertEquals(JsonPrimitive("structured"), payloadNormal["transport"])
        assertEquals(JsonPrimitive(false), payloadNormal["skipPermissions"])

        val metaSkip = metaNormal.copy(skipPermissionsEnabled = true)
        val stateSkip = NativeChatResumePolicy.resolveState(
            target = endedNormal.copy(skipPermissionsEnabled = true),
            sessionIsLive = false,
            sessionMetadata = metaSkip,
            conversationMetadata = null,
            transcriptAgentSessionId = null,
            transcriptCwd = null,
            isLoadingHistory = false,
            hasLoadedMetadata = true,
        ) as NativeChatResumeState.CanResume
        assertTrue(stateSkip.descriptor.skipPermissions)

        // Conversations ALWAYS have skipPermissions = false
        val convTarget = FastPathTargetSelection.Conversation("conv-9", null, "Old Chat", "Claude", "/repo")
        val convState = NativeChatResumePolicy.resolveState(
            target = convTarget,
            sessionIsLive = false,
            sessionMetadata = null,
            conversationMetadata = NativeChatConversationMetadata("conv-9", "Old Chat", "/repo"),
            transcriptAgentSessionId = null,
            transcriptCwd = null,
            isLoadingHistory = false,
            hasLoadedMetadata = true,
        ) as NativeChatResumeState.CanResume
        assertFalse(convState.descriptor.skipPermissions)
        assertEquals("claude", convState.descriptor.agent)
    }

    @Test
    fun questionAnswerValidationRequiresAllQuestionsAnswered() {
        val q1 = NativeChatQuestionItem(
            question = "Pick DB",
            header = "Database",
            options = listOf(NativeChatQuestionOption("Postgres"), NativeChatQuestionOption("SQLite")),
            multiSelect = false,
        )
        val q2 = NativeChatQuestionItem(
            question = "Pick features",
            header = "Features",
            options = listOf(NativeChatQuestionOption("Auth"), NativeChatQuestionOption("Cache")),
            multiSelect = true,
        )

        assertNull(
            NativeChatQuestionAnswer.buildValidated(
                questions = listOf(q1, q2),
                selectedByIndex = mapOf(0 to listOf("Postgres")),
                customTextByIndex = emptyMap(),
            ),
        )

        val valid = NativeChatQuestionAnswer.buildValidated(
            questions = listOf(q1, q2),
            selectedByIndex = mapOf(0 to listOf("Postgres"), 1 to listOf("Auth", "Cache")),
            customTextByIndex = emptyMap(),
        )!!
        assertEquals("Postgres", valid.answers["Pick DB"])
        assertEquals("Auth, Cache", valid.answers["Pick features"])

        val custom = NativeChatQuestionAnswer.buildValidated(
            questions = listOf(q1),
            selectedByIndex = emptyMap(),
            customTextByIndex = mapOf(0 to "DuckDB"),
        )!!
        assertEquals("DuckDB", custom.answers["Pick DB"])
    }

    @Test
    fun transcriptExporterOmitsPageDeltaAndFormatsMarkdownCleanly() {
        val timeline = listOf(
            NativeChatTimelineItem.Message("u1", NativeChatEntryRole.USER, "Explain diff", listOf("patch.txt")),
            NativeChatTimelineItem.Thinking("th1", "secret thoughts"),
            NativeChatTimelineItem.ToolCall(NativeChatToolCallItem("t1", "Read", "Read README.md", status = NativeChatToolStatus.OK)),
            NativeChatTimelineItem.Message("a1", NativeChatEntryRole.ASSISTANT, "Here is the explanation."),
            NativeChatTimelineItem.Notice("cc1", "info", "Summarized"),
            NativeChatTimelineItem.Notice("co1", "info", "status ok"),
            NativeChatTimelineItem.Notice("pd1", "info", "UNTRUSTED PAGE TEXT"),
        )
        val md = NativeChatTranscriptExporter.toMarkdown(
            title = "My Chat",
            timeline = timeline,
            compactionSummaries = mapOf("cc1" to NativeChatCompactionDetail("Summary body", 1000, 200, "manual")),
            commandOutputIds = setOf("co1"),
            pageDeltaIds = setOf("pd1"),
        )
        assertTrue(md.contains("# My Chat"))
        assertTrue(md.contains("## User"))
        assertTrue(md.contains("_Attachments: patch.txt_"))
        assertTrue(md.contains("## Assistant"))
        assertTrue(md.contains("Summary body"))
        assertTrue(md.contains("```\nstatus ok\n```"))
        assertFalse(md.contains("secret thoughts"))
        assertFalse(md.contains("UNTRUSTED PAGE TEXT"))
        assertEquals("My-Chat.md", NativeChatTranscriptExporter.suggestedFilename("My/Chat"))
    }

    @Test
    fun promptHistoryNavigatorStepsAndPreservesOnAsyncDraftSync() {
        val nav = NativeChatPromptHistoryNavigator()
        val history = listOf("newest", "older", "oldest")

        val s1 = nav.stepPrevious("", history)
        assertTrue(s1.consumed)
        assertEquals("newest", s1.nextDraft)
        nav.handleDraftDidChange("newest", history)
        assertEquals(0, nav.index)

        val s2 = nav.stepPrevious("newest", history)
        assertEquals("older", s2.nextDraft)
        nav.handleDraftDidChange("older", history)
        assertEquals(1, nav.index)

        val back = nav.stepNext(history)
        assertEquals("newest", back.nextDraft)
        val restore = nav.stepNext(history)
        assertEquals("", restore.nextDraft)
        assertNull(nav.index)

        // Manual edit resets cursor
        nav.stepPrevious("", history)
        nav.handleDraftDidChange("newest edited", history)
        assertNull(nav.index)
    }

    // ---- Sticky Prompt Layout, Headline Formatting & Activity Grouper ----

    @Test
    fun stickyPromptLayoutComputesWindowAndOverlayForPhoneVsTablet() {
        // Phone portrait tall -> max 2, short -> 1, landscape -> 0
        assertEquals(2, NativeChatStickyPromptLayout.effectiveStickyWindow(800.0, 412.0, 650.0, isPhone = true))
        assertEquals(1, NativeChatStickyPromptLayout.effectiveStickyWindow(640.0, 390.0, 440.0, isPhone = true))
        assertEquals(0, NativeChatStickyPromptLayout.effectiveStickyWindow(412.0, 800.0, 360.0, isPhone = true))
        // Tablet -> up to 3 slots
        assertEquals(3, NativeChatStickyPromptLayout.effectiveStickyWindow(1000.0, 1280.0, 800.0, isPhone = false))

        val overlay = NativeChatStickyPromptLayout.computeOverlay(
            promptTurnIds = listOf("t1", "t2", "t3", "t4"),
            headerRelTops = mapOf("t3" to 20.0, "t4" to 120.0),
            firstMountedTurnId = "t3",
            headerHeights = mapOf("t1" to 38.0, "t2" to 38.0, "t3" to 38.0, "t4" to 38.0),
            scrollTop = 200.0,
            effectiveWindow = 3,
        )
        assertTrue(overlay.isVisible)
        assertEquals(listOf("t1", "t2", "t3"), overlay.dockedTurnIds)
        assertTrue(overlay.pushOffset > 0.0)
        assertTrue(overlay.panelHeight > 0.0)
    }

    @Test
    fun promptFormatterStripsSpokenInstructionsExtractsJiraAndNoteContext() {
        val jira = "Issue: PA-450\nSummary:\nAndroid chat parity\n<<<JIRA change.headline abc>>>\nUpdated scope"
        val parts = NativeChatPromptFormatter.promptHeadlineParts(jira)
        assertEquals("[PA-450] Android chat parity", parts.lead)
        assertEquals("Updated scope", parts.change)

        val withNote = "Summarize this\n\n[Current note: work/plan.md]"
        val display = NativeChatPromptFormatter.parsePromptDisplay(withNote, emptyList())
        assertEquals("Summarize this", display.displayText)
        assertEquals("work/plan.md", display.notePath)
        assertTrue(display.hasNoteContext)
        assertTrue(display.hasHiddenContent)
    }

    @Test
    fun activityGrouperCollapsesConsecutiveOkToolsButNeverErrorsOrRunning() {
        val t1 = NativeChatTimelineItem.ToolCall(NativeChatToolCallItem("1", "Read", "Read A.kt", status = NativeChatToolStatus.OK))
        val t2 = NativeChatTimelineItem.ToolCall(NativeChatToolCallItem("2", "Read", "Read B.kt", status = NativeChatToolStatus.OK))
        val t3 = NativeChatTimelineItem.ToolCall(NativeChatToolCallItem("3", "Grep", "Search foo", status = NativeChatToolStatus.OK))
        val tErr = NativeChatTimelineItem.ToolCall(NativeChatToolCallItem("4", "Bash", "Run test", status = NativeChatToolStatus.ERROR))
        val tRun = NativeChatTimelineItem.ToolCall(NativeChatToolCallItem("5", "Edit", "Edit C.kt", status = NativeChatToolStatus.RUNNING))

        val rows = ChatTranscriptActivityGrouper.groupBodyItems(listOf(t1, t2, t3, tErr, tRun))
        assertEquals(3, rows.size)
        val group = (rows[0] as ChatTranscriptBodyRow.ToolGroup).group
        assertEquals("Read 2 files, ran 1 search", group.summaryText)
        assertEquals(3, group.tools.size)
        assertTrue(rows[1] is ChatTranscriptBodyRow.TimelineItem)
        assertTrue(rows[2] is ChatTranscriptBodyRow.TimelineItem)
        assertEquals("Failed", ChatTranscriptActivityFormatter.visibleStatusText(NativeChatToolStatus.ERROR))
        assertNull(ChatTranscriptActivityFormatter.visibleStatusText(NativeChatToolStatus.OK))
    }

    @Test
    fun copyFormatterFormatsToolCallsAndStripsMarkdownToPlainText() {
        val tool = NativeChatToolCallItem(
            id = "t1",
            name = "Bash",
            summary = "Run gradle",
            filePath = "build.gradle.kts",
            status = NativeChatToolStatus.ERROR,
            inputPreview = "{\"cmd\":\"gradle\"}",
            outputPreview = "BUILD FAILED",
            truncated = true,
        )
        val text = NativeChatCopyFormatter.toolCallText(tool)
        assertTrue(text.contains("Bash: Run gradle — failed"))
        assertTrue(text.contains("File: build.gradle.kts"))
        assertTrue(text.contains("… truncated"))

        assertEquals("Copy preview", NativeChatCopyFormatter.approvalInputLabel(true))
        assertEquals("Copy command", NativeChatCopyFormatter.approvalInputLabel(false))

        val plain = NativeChatCopyFormatter.plainTextFromMarkdown("# Title\n\nHello **world** with `code` and [link](https://example.com).")
        assertEquals("Title\n\nHello world with code and link.", plain)
    }

    // ---- Slash Commands, File Mentions, Image Refs, Changed Files, Page Delta ----

    @Test
    fun slashCommandsNeverSendLocalFullWebOrTerminalOnlyAsPlainTextIncludingQueuedEdits() {
        assertEquals("com", NativeSlashCommandEngine.slashFragment("/com"))
        assertNull(NativeSlashCommandEngine.slashFragment("/com arg"))

        val merged = NativeSlashCommandEngine.mergeCommandsForAgent(
            agentCommands = listOf(NativeSlashCommandInfo("review", "Review code", source = NativeSlashCommandSource.CUSTOM)),
            agentId = "claude",
            artifactsSupported = true,
        )
        assertTrue(merged.any { it.name == "export" && it.source == NativeSlashCommandSource.POCKETAGENT })
        assertTrue(merged.any { it.name == "vim" && it.isTerminalOnly })

        val exportHit = NativeSlashCommandEngine.interceptCodingSessionSend(
            text = "/export notes.md",
            hasAttachments = false,
            agentId = "claude",
            sessionAlive = false,
            bootResuming = false,
            artifactsSupported = true,
            hasArtifacts = false,
            effectiveCommands = merged,
        )
        assertEquals(NativeSlashCommandInterceptResult.NativeExportMarkdown("notes.md"), exportHit)

        val resumeHit = NativeSlashCommandEngine.interceptCodingSessionSend(
            text = "/resume",
            hasAttachments = false,
            agentId = "claude",
            sessionAlive = true,
            bootResuming = false,
            artifactsSupported = false,
            hasArtifacts = false,
            effectiveCommands = merged,
        )
        assertTrue(resumeHit is NativeSlashCommandInterceptResult.FullWebOnly)

        val vimHit = NativeSlashCommandEngine.interceptCodingSessionSend(
            text = "/vim",
            hasAttachments = false,
            agentId = "claude",
            sessionAlive = true,
            bootResuming = false,
            artifactsSupported = false,
            hasArtifacts = false,
            effectiveCommands = merged,
        )
        assertTrue(vimHit is NativeSlashCommandInterceptResult.TerminalOnly)

        // Queued prompt edits block local / Full-Web-only commands
        assertNotNull(
            NativeSlashCommandEngine.validateQueuedCodingPromptEdit(
                text = "/status",
                agentId = "claude",
                sessionAlive = true,
                bootResuming = false,
                artifactsSupported = false,
                hasArtifacts = false,
                effectiveCommands = merged,
            ),
        )
        assertNotNull(NativeSlashCommandEngine.validateQueuedPlannerPromptEdit("/context", isBusy = true))
        assertNull(NativeSlashCommandEngine.validateQueuedPlannerPromptEdit("Normal follow-up", isBusy = true))
    }

    @Test
    fun fileMentionsEngineHandlesTriggerQuotingFilteringAndPathContainment() {
        assertEquals("App", NativeFileMentionEngine.mentionFragment("Check @App"))
        assertEquals("My", NativeFileMentionEngine.mentionFragment("See @\"My"))
        assertNull(NativeFileMentionEngine.mentionFragment("See @\"My Doc"))
        assertNull(NativeFileMentionEngine.mentionFragment("email a@b.com"))
        assertNull(NativeFileMentionEngine.mentionFragment("Check @App "))

        assertEquals("Check @src/App.kt ", NativeFileMentionEngine.applyMentionPick("Check @App", "src/App.kt"))
        assertEquals("See @\"docs/My Plan.md\" ", NativeFileMentionEngine.applyMentionPick("See @\"My", "docs/My Plan.md"))

        val filtered = NativeFileMentionEngine.filterWorkspaceFiles(
            listOf("a/readme.md", "src/App.kt", "src/app_test.kt", "other/my_app.kt"),
            fragment = "app",
        )
        assertEquals(listOf("src/App.kt", "src/app_test.kt", "other/my_app.kt"), filtered)

        val sanitized = NativeFileMentionEngine.sanitizeWorkspaceFileList(
            listOf(
                WorkspaceFileEntryDto("src/Main.kt", "Main.kt", WorkspaceFileEntryKind.FILE),
                WorkspaceFileEntryDto("../secret.txt", "secret.txt", WorkspaceFileEntryKind.FILE),
                WorkspaceFileEntryDto("src", "src", WorkspaceFileEntryKind.DIR),
            ),
        )
        assertEquals(listOf("src/Main.kt"), sanitized)
    }

    @Test
    fun imageRefParserEnforcesSameOriginRefusesTraversalAndNeverAutoFetchesRemote() {
        val baseUrl = "https://pocket.example.com"
        val sessionTarget = FastPathTargetSelection.CodingSession("s1", "h1", "Chat", "Claude", "/repo", true)
        val plannerTarget = FastPathTargetSelection.PlannerChat("c1", null, "Plan", "Default")

        // Remote image -> RemoteLink only (NEVER auto-fetched)
        val remote = NativeChatImageRefParser.resolveMarkdownImage("Cat", "https://evil.com/cat.png", sessionTarget, baseUrl)
        assertTrue(remote is NativeMarkdownImageResolution.RemoteLink)

        // Same-origin session local path
        val local = NativeChatImageRefParser.resolveMarkdownImage("Shot", "screenshots/ui.png", sessionTarget, baseUrl)
        assertTrue(local is NativeMarkdownImageResolution.SameOriginServer)
        val srv = local as NativeMarkdownImageResolution.SameOriginServer
        assertEquals("https://pocket.example.com/h/h1/api/sessions/s1/file?path=screenshots%2Fui.png", srv.url)

        // Traversal refused (raw and percent-encoded)
        val trav1 = NativeChatImageRefParser.resolveMarkdownImage("Bad", "../etc/secret.png", sessionTarget, baseUrl)
        assertTrue(trav1 is NativeMarkdownImageResolution.Unavailable)
        val trav2 = NativeChatImageRefParser.resolveMarkdownImage("Bad", "/api/sessions/s1/file?path=%2e%2e/secret.png", sessionTarget, baseUrl)
        assertTrue(trav2 is NativeMarkdownImageResolution.Unavailable)

        // Pocket Agent artifact path
        val art = NativeChatImageRefParser.resolveMarkdownImage("Chart", "artifact:chart.png", plannerTarget, baseUrl)
        assertTrue(art is NativeMarkdownImageResolution.SameOriginServer)
        assertEquals(
            "https://pocket.example.com/api/planner/chats/c1/artifacts/file?name=chart.png",
            (art as NativeMarkdownImageResolution.SameOriginServer).url,
        )

        // Prose splitter skips inline code spans
        val tokens = NativeChatImageRefParser.splitMarkdownProseAndImages("Use `![x](a.png)` and ![real](b.png)!")
        assertEquals(3, tokens.size)
        assertEquals(NativeMarkdownProseToken.Image("real", "b.png"), tokens[1])

        // Inline base64 image decode
        val pngStub = Base64.getEncoder().encodeToString(byteArrayOf(1, 2, 3, 4))
        val inline = NativeInlineImageData.parse(buildJsonObject { put("mediaType", "image/png"); put("data", pngStub) })!!
        assertEquals(4, inline.decodedBytes()?.size)
    }

    @Test
    fun changedFilesExtractorComputesDiffStatsAndRefusesEscapingPaths() {
        val editInput = buildJsonObject {
            put("file_path", "/repo/src/Foo.kt")
            put("old_string", "a\nb\nc")
            put("new_string", "a\nx\ny\nc")
        }
        val mutations = NativeTurnChangedFilesExtractor.extractToolMutations("Edit", null, editInput)
        assertEquals(1, mutations.size)
        assertEquals(2, mutations[0].addedLines)
        assertEquals(1, mutations[0].removedLines)

        val tool = NativeChatToolCallItem("t1", "Edit", "Edit Foo.kt", "/repo/src/Foo.kt", NativeChatToolStatus.OK)
        val summary = NativeTurnChangedFilesExtractor.buildTurnSummary(
            docFiles = emptyList(),
            turnId = null,
            undone = false,
            tools = listOf(tool),
            toolMutationsByToolId = mapOf("t1" to mutations),
            rootPaths = listOf("/repo"),
        )!!
        assertEquals("1 file changed, +2 -1", summary.collapsedSummaryText)
        assertEquals("src/Foo.kt", summary.files[0].relPath)

        // Escaping / ignored paths rejected
        assertNull(NativeTurnChangedFilesExtractor.normalizeRelativePath("/etc/passwd", listOf("/repo")))
        assertNull(NativeTurnChangedFilesExtractor.normalizeRelativePath(".git/HEAD", listOf("/repo")))
        assertNull(NativeTurnChangedFilesExtractor.normalizeRelativePath("../outside.kt", listOf("/repo")))

        // Undo policy
        assertTrue(NativeTurnUndoPolicy.canShowUndoButton(isPlannerChat = true, hasDocFiles = true, turnId = "turn-1", undone = false))
        assertFalse(NativeTurnUndoPolicy.canShowUndoButton(isPlannerChat = false, hasDocFiles = true, turnId = "turn-1", undone = false))
        assertFalse(NativeTurnUndoPolicy.canShowUndoButton(isPlannerChat = true, hasDocFiles = true, turnId = "turn-1", undone = true))
    }

    @Test
    fun pageDeltaSanitizerStripsControlAndBiDiCharacters() {
        val hostile = "Hello\u0000\u202Eevil\u2066world\u0007\nline2"
        val singleLine = NativePageDeltaSanitizer.sanitizePlainText(hostile, 100, allowNewlines = false)
        assertEquals("Helloevilworld line2", singleLine)
        val multiLine = NativePageDeltaSanitizer.sanitizePlainText(hostile, 100, allowNewlines = true)
        assertEquals("Helloevilworld\nline2", multiLine)

        val pdObj = Json.parseToJsonElement(
            """
            {
              "id": "pd-1",
              "source": "dom",
              "tabId": 7,
              "url": "https://docs.example.com/guide",
              "title": "API Guide",
              "added": [{"key": "b1", "tag": "p", "text": "**not markdown**"}],
              "updated": [],
              "removedKeys": []
            }
            """.trimIndent(),
        ) as JsonObject
        val item = NativeChatPageDeltaItem.parse(pdObj)!!
        assertEquals("Page changed", item.sourceLabel)
        assertEquals("Tab #7 · API Guide", item.tabLabel)
        assertEquals("+1 added", item.countsSummary)
        assertEquals("docs.example.com", item.hostLabel)
        assertEquals("**not markdown**", item.added[0].text)
    }

    @Test
    fun followUpSuggestionPolicyFillsEmptyDraftAndPreservesNonEmptyDraft() {
        // Empty or whitespace-only draft -> fills cleanly with trimmed suggestion
        assertEquals(
            NativeFollowUpSuggestionResult.FilledEmptyDraft("Run the tests"),
            NativeFollowUpSuggestionPolicy.resolve(
                currentDraft = "   ",
                suggestion = "  Run the tests  ",
                isLocked = false,
            ),
        )

        // Non-empty draft -> preserves existing half-written text verbatim and appends on a newline
        assertEquals(
            NativeFollowUpSuggestionResult.AppendedToNonEmptyDraft("Check auth flow\nRun the tests"),
            NativeFollowUpSuggestionPolicy.resolve(
                currentDraft = "Check auth flow  ",
                suggestion = "Run the tests",
                isLocked = false,
            ),
        )

        // Repeated tap of the exact same suggestion -> ignored (no duplicate insertion)
        assertEquals(
            NativeFollowUpSuggestionResult.Ignored,
            NativeFollowUpSuggestionPolicy.resolve(
                currentDraft = "Run the tests",
                suggestion = "Run the tests",
                isLocked = false,
            ),
        )
        assertEquals(
            NativeFollowUpSuggestionResult.Ignored,
            NativeFollowUpSuggestionPolicy.resolve(
                currentDraft = "Check auth flow\nRun the tests",
                suggestion = "Run the tests",
                isLocked = false,
            ),
        )

        // Blank suggestion or App Lock -> ignored
        assertEquals(
            NativeFollowUpSuggestionResult.Ignored,
            NativeFollowUpSuggestionPolicy.resolve(currentDraft = "", suggestion = "   ", isLocked = false),
        )
        assertEquals(
            NativeFollowUpSuggestionResult.Ignored,
            NativeFollowUpSuggestionPolicy.resolve(currentDraft = "", suggestion = "Run the tests", isLocked = true),
        )
    }
}
