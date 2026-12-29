package com.shifamily.pocketagent.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class NativeChatPolishTest {
    @Test
    fun markdownParserChatModePreservesLeadingDividerAndObsidianSyntax() {
        val md = """
            ---

            ### iPhone / iPad

            See #1 and [[not-a-wikilink]] and `inline code`.

            1. First step
              - Nested bullet A
              - Nested bullet B
            2. Second step

            > Quoted note

            | Col A | Col B |
            | --- | ---: |
            | foo | 42 |

            ```kotlin
            val x = 1
            ```
        """.trimIndent()

        val doc = NativeNoteMarkdownParser.parse(md, parseFrontmatter = false, parseObsidianInline = false)
        assertTrue(doc.frontmatter.properties.isEmpty())
        assertTrue("Expected leading --- to stay Divider, got ${doc.blocks.firstOrNull()}", doc.blocks.firstOrNull() is NativeNoteMarkdownBlock.Divider)
        assertTrue(doc.blocks.any { it is NativeNoteMarkdownBlock.Heading && it.level == 3 && it.text == "iPhone / iPad" })
        assertTrue(
            doc.blocks.any {
                it is NativeNoteMarkdownBlock.Paragraph &&
                    it.segments == listOf(NativeMarkdownInlineSegment.Text("See #1 and [[not-a-wikilink]] and `inline code`."))
            },
        )
        val bullets = doc.blocks.filterIsInstance<NativeNoteMarkdownBlock.BulletItem>()
        assertEquals(2, bullets.size)
        assertTrue(bullets[0].indentLevel >= 1)
        assertTrue(doc.blocks.any { it is NativeNoteMarkdownBlock.Table })
        assertTrue(doc.blocks.any { it is NativeNoteMarkdownBlock.Blockquote })
        assertTrue(doc.blocks.any { it is NativeNoteMarkdownBlock.CodeBlock && it.language == "kotlin" })
    }

    @Test
    fun plannerChatPartitionHandlesCronAncestorsCyclesHostsAndPins() {
        val regular = FleetPlannerChatItem(chatId = "c1", hostId = "h1", workspaceName = "Default", title = "Normal")
        val cronRoot = FleetPlannerChatItem(chatId = "c2", hostId = "h1", workspaceName = "Default", title = "Nightly", cronJobId = "job-1")
        val cronChild = FleetPlannerChatItem(chatId = "c3", hostId = "h1", workspaceName = "Default", title = "Subagent", parentChatId = "c2")
        val pinnedCron = FleetPlannerChatItem(chatId = "c4", hostId = "h1", workspaceName = "Default", title = "Pinned", pinned = true, cronJobId = "job-2")
        val otherHostSameParent = FleetPlannerChatItem(chatId = "c3", hostId = "h2", workspaceName = "Default", title = "Other", parentChatId = "c2")
        val cycleA = FleetPlannerChatItem(chatId = "cy1", hostId = "h1", workspaceName = "Default", parentChatId = "cy2")
        val cycleB = FleetPlannerChatItem(chatId = "cy2", hostId = "h1", workspaceName = "Default", parentChatId = "cy1")
        val all = listOf(regular, cronRoot, cronChild, pinnedCron, otherHostSameParent, cycleA, cycleB)

        val full = partitionPlannerChats(visible = all, all = all)
        assertEquals(listOf(regular.id, pinnedCron.id, otherHostSameParent.id, cycleA.id, cycleB.id), full.regular.map { it.id })
        assertEquals(listOf(cronRoot.id, cronChild.id), full.scheduled.map { it.id })

        val filtered = partitionPlannerChats(visible = listOf(cronChild, regular), all = all)
        assertEquals(listOf(regular.id), filtered.regular.map { it.id })
        assertEquals(listOf(cronChild.id), filtered.scheduled.map { it.id })
    }

    @Test
    fun turnGrouperPreservesPreambleTurnsAndOrder() {
        val notice = NativeChatTimelineItem.Notice(id = "n0", level = "info", text = "Connected")
        val u1 = NativeChatTimelineItem.Message(id = "u1", role = NativeChatEntryRole.USER, text = "Hello")
        val a1 = NativeChatTimelineItem.Message(id = "a1", role = NativeChatEntryRole.ASSISTANT, text = "Hi")
        val u2 = NativeChatTimelineItem.Message(id = "u2", role = NativeChatEntryRole.USER, text = "Next")
        val a2 = NativeChatTimelineItem.Message(id = "a2", role = NativeChatEntryRole.ASSISTANT, text = "Sure")

        val groups = NativeChatTurnGrouper.group(listOf(notice, u1, a1, u2, a2))
        assertEquals(3, groups.size)
        assertNull(groups[0].promptItem)
        assertEquals(listOf(notice.stableId), groups[0].bodyItems.map { it.stableId })
        assertEquals(u1.stableId, groups[1].promptItem?.stableId)
        assertEquals(listOf(a1.stableId), groups[1].bodyItems.map { it.stableId })
        assertEquals(u2.stableId, groups[2].promptItem?.stableId)
        assertEquals(listOf(a2.stableId), groups[2].bodyItems.map { it.stableId })
        assertTrue(NativeChatTurnGrouper.group(emptyList()).isEmpty())
    }

    @Test
    fun deduplicateSessionsCollapsesAndPreservesPins() {
        fun make(
            id: String,
            conv: String? = null,
            host: String? = "h1",
            status: String = "killed",
            isLive: Boolean = false,
            pinned: Boolean = false,
            adopted: Boolean = false,
            updatedAt: Long = 100L,
            adoptTarget: String? = null,
            resuming: Boolean = false,
        ) = FleetSessionItem(
            sessionId = id,
            conversationId = conv,
            hostId = host,
            title = id,
            agent = if (adopted) "shell" else "agy",
            agentDisplayName = if (adopted) "Shell" else "Antigravity CLI",
            cwd = "/repo",
            workspaceLabel = "repo",
            transport = if (adopted) FleetSessionTransport.TERMINAL else FleetSessionTransport.STRUCTURED,
            status = status,
            isLive = isLive,
            isBusy = false,
            pinned = pinned,
            adopted = adopted,
            updatedAtMs = updatedAt,
            adoptTargetId = adoptTarget,
            isResuming = resuming,
        )

        val c1Old = make(id = "s1", conv = "conv-1", status = "killed", pinned = true, updatedAt = 500L)
        val c1Live = make(id = "s2", conv = "conv-1", status = "running", isLive = true, updatedAt = 200L)
        val c1Older = make(id = "s0", conv = "conv-1", status = "exited", updatedAt = 100L)

        val c2A = make(id = "a", conv = "conv-2", status = "killed", updatedAt = 300L)
        val c2B = make(id = "b", conv = "conv-2", status = "error", updatedAt = 300L)
        val c2Old = make(id = "z", conv = "conv-2", status = "killed", updatedAt = 100L)

        val c3Resuming = make(id = "r1", conv = "conv-3", status = "killed", updatedAt = 100L, resuming = true)
        val c3Dead = make(id = "r2", conv = "conv-3", status = "interrupted", updatedAt = 900L, resuming = false)

        val adOld = make(id = "sh1", status = "exited", pinned = true, adopted = true, updatedAt = 100L, adoptTarget = "pane-9")
        val adLive = make(id = "sh2", status = "running", isLive = true, adopted = true, updatedAt = 50L, adoptTarget = "pane-9")
        val nonAd1 = make(id = "na1", status = "exited", adopted = false, updatedAt = 100L, adoptTarget = "pane-9")
        val nonAd2 = make(id = "na2", status = "exited", adopted = false, updatedAt = 200L, adoptTarget = "pane-9")

        val ug1 = make(id = "u1", conv = null)
        val ug2 = make(id = "u2", conv = "   ")

        val otherHost = make(id = "oh", conv = "conv-1", host = "h2", status = "killed", updatedAt = 999L)
        val localHost = make(id = "lh", conv = "conv-1", host = null, status = "killed", updatedAt = 999L)

        val deduped = NativeFleetClient.deduplicateSessions(
            listOf(
                c1Old, c1Live, c1Older,
                c2A, c2B, c2Old,
                c3Resuming, c3Dead,
                adOld, adLive, nonAd1, nonAd2,
                ug1, ug2,
                otherHost, localHost,
            ),
        )
        val byId = deduped.associateBy { it.sessionId }

        assertEquals(
            setOf("s2", "b", "r1", "sh2", "na1", "na2", "u1", "u2", "oh", "lh"),
            byId.keys,
        )
        assertTrue(byId["s2"]?.pinned == true)
        assertTrue(byId["sh2"]?.pinned == true)
        assertFalse(byId["oh"]?.pinned == true)
        assertFalse(byId["lh"]?.pinned == true)

        assertEquals(listOf("b"), NativeFleetClient.deduplicateSessions(listOf(c2B, c2A)).map { it.sessionId })
    }

    @Test
    fun sessionRowFormatterPathsAgentsTimeAndDisclosure() {
        assertEquals(FleetAutoApproveDisclosure.NONE, FleetSessionRowFormatter.autoApproveDisclosure(emptyList()))
        assertEquals(FleetAutoApproveDisclosure.NONE, FleetSessionRowFormatter.autoApproveDisclosure(listOf(false, false)))
        assertEquals(FleetAutoApproveDisclosure.SECTION_HEADER, FleetSessionRowFormatter.autoApproveDisclosure(listOf(true, true)))
        assertEquals(FleetAutoApproveDisclosure.PER_ROW, FleetSessionRowFormatter.autoApproveDisclosure(listOf(true, false)))

        val labels = FleetSessionRowFormatter.shortWorkspaceLabels(
            listOf(
                "/data/homes/stoneshi/src/agents-remote-control",
                "/data/homes/stoneshi/src/agents-remote-control/",
                "/data/a/repo",
                "/data/b/repo",
                "C:\\work\\win-app\\",
                "~",
                "/",
                "",
            ),
        )
        assertEquals("agents-remote-control", labels["/data/homes/stoneshi/src/agents-remote-control"])
        assertEquals("agents-remote-control", labels["/data/homes/stoneshi/src/agents-remote-control/"])
        assertEquals("a/repo", labels["/data/a/repo"])
        assertEquals("b/repo", labels["/data/b/repo"])
        assertEquals("win-app", labels["C:\\work\\win-app\\"])
        assertEquals("~", labels["~"])
        assertEquals("/", labels["/"])
        assertEquals("", labels[""])

        assertEquals("Antigravity", FleetSessionRowFormatter.shortAgentName("agy", "Antigravity CLI"))
        assertEquals("Claude", FleetSessionRowFormatter.shortAgentName("claude", "Claude Code"))
        assertEquals("Acme", FleetSessionRowFormatter.shortAgentName("custom", "Acme CLI"))
        assertEquals(
            "agents-remote-control · Antigravity",
            FleetSessionRowFormatter.sessionSubtitle("agents-remote-control", "agy", "Antigravity CLI"),
        )
        assertEquals("Claude", FleetSessionRowFormatter.sessionSubtitle("", "claude", "Claude Code"))

        val utc = java.util.TimeZone.getTimeZone("UTC")
        val nowMs = 1_781_524_800_000L // 2026-06-15T12:00:00Z
        assertEquals("", FleetSessionRowFormatter.compactRelativeTime(0L, nowMs, utc))
        assertEquals("now", FleetSessionRowFormatter.compactRelativeTime(nowMs - 10_000L, nowMs, utc))
        assertEquals("now", FleetSessionRowFormatter.compactRelativeTime(nowMs + 5_000L, nowMs, utc))
        assertEquals("5m", FleetSessionRowFormatter.compactRelativeTime(nowMs - 5 * 60_000L, nowMs, utc))
        assertEquals("3h", FleetSessionRowFormatter.compactRelativeTime(nowMs - 3 * 3_600_000L, nowMs, utc))
        assertEquals("4d", FleetSessionRowFormatter.compactRelativeTime(nowMs - 4 * 86_400_000L, nowMs, utc))
        assertEquals("Jun 5", FleetSessionRowFormatter.compactRelativeTime(nowMs - 10 * 86_400_000L, nowMs, utc))
        assertEquals("May 2025", FleetSessionRowFormatter.compactRelativeTime(nowMs - 400L * 86_400_000L, nowMs, utc))
    }
}
