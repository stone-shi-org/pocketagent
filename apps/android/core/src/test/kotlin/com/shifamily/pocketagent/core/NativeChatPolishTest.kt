package com.shifamily.pocketagent.core

import org.junit.Assert.assertEquals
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
}
