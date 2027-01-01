package com.shifamily.pocketagent.core

import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class NativeNotesRichReaderTest {
    private val profile = ServerProfile(
        id = "11111111-2222-3333-4444-555555555555",
        name = "Pocket Home",
        urlString = "https://pa.local:8443",
        kind = ServerKind.STANDALONE,
        createdAtEpochMs = 1_700_000_000_000L,
    )

    private val entries = listOf(
        NativeVaultTreeEntry(path = "Notes/Overview.md", isDir = false),
        NativeVaultTreeEntry(path = "Notes/Child.md", isDir = false),
        NativeVaultTreeEntry(path = "Notes/Deep.md", isDir = false),
        NativeVaultTreeEntry(path = "Notes/Deepest.md", isDir = false),
        NativeVaultTreeEntry(path = "Notes/CycleA.md", isDir = false),
        NativeVaultTreeEntry(path = "Notes/CycleB.md", isDir = false),
        NativeVaultTreeEntry(path = "Notes/diagram.png", isDir = false),
        NativeVaultTreeEntry(path = "Assets/hero image.webp", isDir = false),
        NativeVaultTreeEntry(path = "Assets/logo.svg", isDir = false),
        NativeVaultTreeEntry(path = ".obsidian/secret.png", isDir = false),
    )

    // ---- 1. Inline Vault Image Resolution & Security Guards ----

    @Test
    fun `obsidian image embed resolves width alias and hub prefix`() {
        val basic = NativeVaultImageResolver.resolveObsidianImageEmbed(
            rawInner = "diagram.png",
            entries = entries,
            sourcePath = "Notes/Overview.md",
            vaultId = "v-1",
            hostId = null,
            baseUrlString = "https://pa.local:8443",
        )
        assertTrue(basic is NativeVaultImageResolution.SameOriginVaultImage)
        val img = basic as NativeVaultImageResolution.SameOriginVaultImage
        assertEquals("Notes/diagram.png", img.vaultPath)
        assertEquals("diagram.png", img.filename)
        assertEquals("image/png", img.mimeType)
        assertEquals("diagram.png", img.altText)
        assertNull(img.preferredWidthDp)
        assertTrue(img.url.startsWith("https://pa.local:8443/api/doc-workspaces/v-1/files/download?path="))
        assertTrue(img.url.endsWith("&inline=1"))

        val sized = NativeVaultImageResolver.resolveObsidianImageEmbed(
            rawInner = "hero image.webp|320",
            entries = entries,
            sourcePath = "Notes/Overview.md",
            vaultId = "v-work",
            hostId = "mac-mini",
            baseUrlString = "https://hub.local",
        ) as NativeVaultImageResolution.SameOriginVaultImage
        assertEquals("Assets/hero image.webp", sized.vaultPath)
        assertEquals("image/webp", sized.mimeType)
        assertEquals(320, sized.preferredWidthDp)
        assertTrue(sized.url.startsWith("https://hub.local/h/mac-mini/api/doc-workspaces/v-work/files/download?"))

        assertEquals(400, NativeVaultImageResolver.parseEmbedWidth("400x250"))
        assertNull(NativeVaultImageResolver.parseEmbedWidth("8"))
        assertNull(NativeVaultImageResolver.parseEmbedWidth("99999"))
        assertNull(NativeVaultImageResolver.parseEmbedWidth("Custom Alt"))

        val withAlt = NativeVaultImageResolver.resolveObsidianImageEmbed(
            rawInner = "diagram.png|Architecture",
            entries = entries,
            sourcePath = "Notes/Overview.md",
            vaultId = "v-1",
            hostId = null,
            baseUrlString = "https://pa.local:8443",
        ) as NativeVaultImageResolution.SameOriginVaultImage
        assertEquals("Architecture", withAlt.altText)
        assertNull(withAlt.preferredWidthDp)

        // Markdown note embed returns null from image resolver
        assertNull(
            NativeVaultImageResolver.resolveObsidianImageEmbed(
                rawInner = "Child",
                entries = entries,
                sourcePath = "Notes/Overview.md",
                vaultId = "v-1",
                hostId = null,
                baseUrlString = "https://pa.local:8443",
            ),
        )

        // `.obsidian/` image is blocked
        val forbidden = NativeVaultImageResolver.resolveObsidianImageEmbed(
            rawInner = ".obsidian/secret.png",
            entries = entries,
            sourcePath = "Notes/Overview.md",
            vaultId = "v-1",
            hostId = null,
            baseUrlString = "https://pa.local:8443",
        )
        assertTrue(forbidden is NativeVaultImageResolution.Unavailable)
    }

    @Test
    fun `markdown relative images remote links and traversal guards`() {
        val relSame = NativeVaultImageResolver.resolveMarkdownImage(
            alt = "Flow",
            href = "./diagram.png",
            entries = entries,
            sourcePath = "Notes/Overview.md",
            vaultId = "v-1",
            hostId = null,
            baseUrlString = "https://pa.local:8443",
        ) as NativeVaultImageResolution.SameOriginVaultImage
        assertEquals("Notes/diagram.png", relSame.vaultPath)
        assertEquals("Flow", relSame.altText)

        val relParent = NativeVaultImageResolver.resolveMarkdownImage(
            alt = "",
            href = "../Assets/hero%20image.webp",
            entries = entries,
            sourcePath = "Notes/Overview.md",
            vaultId = "v-1",
            hostId = null,
            baseUrlString = "https://pa.local:8443",
        ) as NativeVaultImageResolution.SameOriginVaultImage
        assertEquals("Assets/hero image.webp", relParent.vaultPath)
        assertEquals("image/webp", relParent.mimeType)

        // Remote http(s) images NEVER auto-fetch
        val remote = NativeVaultImageResolver.resolveMarkdownImage(
            alt = "Tracker",
            href = "https://evil.example.com/pixel.png",
            entries = entries,
            sourcePath = "Notes/Overview.md",
            vaultId = "v-1",
            hostId = null,
            baseUrlString = "https://pa.local:8443",
        ) as NativeVaultImageResolution.RemoteLink
        assertEquals("https://evil.example.com/pixel.png", remote.url)
        assertEquals("Tracker", remote.label)

        for (dangerous in listOf(
            "../../etc/passwd.png",
            "../.obsidian/secret.png",
            "data:image/png;base64,AAAA",
            "file:///etc/hosts.png",
            "//evil.example.com/a.png",
            "bad%ZZ.png",
            "javascript:alert(1)",
        )) {
            val res = NativeVaultImageResolver.resolveMarkdownImage(
                alt = "Bad",
                href = dangerous,
                entries = entries,
                sourcePath = "Notes/Overview.md",
                vaultId = "v-1",
                hostId = null,
                baseUrlString = "https://pa.local:8443",
            )
            assertTrue("Expected unavailable for $dangerous", res is NativeVaultImageResolution.Unavailable)
        }
    }

    // ---- 2. Nested Note Embeds, Heading Extraction & Cycle/Depth Protection ----

    @Test
    fun `embed extraction skips code blocks and images`() {
        val md = """
            ---
            title: Root
            ---
            Intro ![[Child]] and ![[Child#Section Two|Alias]] and ![[diagram.png|240]].

            Inline code `![[Deep]]` must be ignored.

            ```markdown
            ![[Deepest]]
            ```
        """.trimIndent()
        val targets = NativeNoteEmbedResolver.extractEmbeddedNoteTargets(
            markdown = md,
            entries = entries,
            sourcePath = "Notes/Overview.md",
        )
        assertEquals(2, targets.size)
        assertEquals("Notes/Child.md", targets[0].path)
        assertNull(targets[0].heading)
        assertEquals("Notes/Child.md", targets[1].path)
        assertEquals("Section Two", targets[1].heading)
        assertEquals("Alias", targets[1].title)
    }

    @Test
    fun `heading section extraction slices bounded heading range`() {
        val md = """
            ---
            title: Child
            ---
            # Top
            Intro.

            ## Section One
            Body one.

            ### Sub
            Inside one.

            ## Section Two
            Body two.

            # Next Top
            Outside.
        """.trimIndent()
        val sec1 = NativeNoteEmbedResolver.extractHeadingSection(md, "Section One")
        assertNotNull(sec1)
        assertTrue(sec1!!.contains("Inside one."))
        assertFalse(sec1.contains("Section Two"))

        val sec2 = NativeNoteEmbedResolver.extractHeadingSection(md, "section-two")
        assertNotNull(sec2)
        assertTrue(sec2!!.contains("Body two."))
        assertFalse(sec2.contains("Next Top"))

        assertNull(NativeNoteEmbedResolver.extractHeadingSection(md, "Missing"))
    }

    @Test
    fun `embed cycle detection and depth cap`() {
        val visited = setOf("notes/overview.md", "notes/cyclea.md")
        val cycle = NativeNoteEmbedResolver.evaluate("Notes/CycleA.md", "CycleA", null, 1, visited)
        assertEquals(
            NativeNoteEmbedEvaluation.Blocked(
                reason = NativeNoteEmbedBlockReason.CYCLE_DETECTED,
                path = "Notes/CycleA.md",
                title = "CycleA",
                heading = null,
            ),
            cycle,
        )

        val allowed = NativeNoteEmbedResolver.evaluate("Notes/Deep.md", "Deep", null, 2, visited)
            as NativeNoteEmbedEvaluation.Allowed
        assertEquals(3, allowed.childDepth)
        assertTrue("notes/deep.md" in allowed.childVisitedPaths)

        val blocked = NativeNoteEmbedResolver.evaluate("Notes/Deepest.md", "Deepest", null, 3, allowed.childVisitedPaths)
        assertEquals(
            NativeNoteEmbedEvaluation.Blocked(
                reason = NativeNoteEmbedBlockReason.MAX_DEPTH_REACHED,
                path = "Notes/Deepest.md",
                title = "Deepest",
                heading = null,
            ),
            blocked,
        )
    }

    // ---- 3. Rich Note Document Parser (Exact Line Preservation with Mermaid & KaTeX) ----

    @Test
    fun `rich document parser preserves exact 1-based checklist lines across frontmatter mermaid and math`() {
        val md = """
            ---
            title: Rich Spec
            tags: [math, diagrams]
            ---
            # Overview

            ```mermaid
            graph TD
              A --> B
            ```

            $$
            E = mc^2
            $$

            - [ ] Verify line 16 task
        """.trimIndent()
        val parsed = NativeNoteRichDocumentParser.parse(md)
        assertEquals("Rich Spec", parsed.frontmatter.title)
        assertEquals(4, parsed.blocks.size)
        assertEquals("overview", parsed.blocks[0].headingId)
        assertTrue(parsed.blocks[1].segment is NativeRichBlockSegment.MermaidDiagram)
        assertEquals(7..10, parsed.blocks[1].lineRange)
        assertTrue(parsed.blocks[2].segment is NativeRichBlockSegment.MathBlock)
        assertEquals(12..14, parsed.blocks[2].lineRange)
        val taskSeg = parsed.blocks[3].segment as NativeRichBlockSegment.Markdown
        val task = taskSeg.block as NativeNoteMarkdownBlock.ChecklistItem
        assertEquals(16, task.line)
        assertEquals(3, parsed.blockIndexForLine(16))
    }

    // ---- 4. Outline / Table of Contents Extraction ----

    @Test
    fun `outline extraction handles levels duplicates hierarchy and skips frontmatter and code`() {
        val md = """
            ---
            title: Outline Test
            # Not a heading
            ---
            # **Main** Title
            Intro.

            ## Section [[Link|Alpha]] ##
            Body.

            ### Details
            More.

            ```bash
            # Not a heading
            ```

            ## Details
            Duplicate slug.

            Setext Title
            ------------
        """.trimIndent()
        val rich = NativeNoteRichDocumentParser.parse(md)
        val outline = NativeNoteOutlineExtractor.extract(md, rich)

        assertEquals(5, outline.size)
        assertEquals("Main Title", outline[0].text)
        assertEquals(1, outline[0].level)
        assertTrue(outline[0].hasChildren)
        assertEquals("Section Alpha", outline[1].text)
        assertEquals(0, outline[1].parentIndex)
        assertEquals("details", outline[2].id)
        assertEquals("details-1", outline[3].id)
        assertEquals(rich.blockIndexForHeadingId("details-1"), outline[3].blockIndex)
        assertEquals("Setext Title", outline[4].text)

        val collapsedH2 = NativeNoteOutlineExtractor.collapseToLevel(outline, 2)
        assertFalse(NativeNoteOutlineExtractor.isHeadingVisible(outline, 2, collapsedH2))
        assertTrue(NativeNoteOutlineExtractor.isHeadingVisible(outline, 1, collapsedH2))
    }

    // ---- 5. In-Note Find (Read & Edit Modes) ----

    @Test
    fun `in-note find matching stepping and read mode blocks`() {
        val text = "Alpha beta\nALPHA gamma alpha\nDelta"
        assertTrue(NativeNoteFindEngine.findMatches(text, "").isEmpty())
        assertTrue(NativeNoteFindEngine.findMatches(text, "  \t\n ").isEmpty())

        val matches = NativeNoteFindEngine.findMatches(text, "alpha")
        assertEquals(3, matches.size)
        assertEquals(listOf(1, 2, 2), matches.map { it.lineNumber })
        assertEquals(0, matches[0].start)
        assertEquals(5, matches[0].end)

        assertEquals(-1, NativeNoteFindEngine.stepIndex(-1, 0, 1))
        assertEquals(1, NativeNoteFindEngine.stepIndex(0, 3, 1))
        assertEquals(0, NativeNoteFindEngine.stepIndex(2, 3, 1))
        assertEquals(2, NativeNoteFindEngine.stepIndex(0, 3, -1))

        assertEquals("3 / 12", NativeNoteFindEngine.formatCounter(2, 12, "foo"))
        assertEquals("0 / 0", NativeNoteFindEngine.formatCounter(-1, 0, "foo"))
        assertEquals("", NativeNoteFindEngine.formatCounter(0, 0, "   "))

        val rich = NativeNoteRichDocumentParser.parse("# Alpha Header\n\nBody with alpha inside.\n\n```kotlin\nval alpha = 1\n```")
        val readMatches = NativeNoteFindEngine.findReadModeMatches(rich, "ALPHA")
        assertEquals(3, readMatches.size)
        assertEquals(listOf(0, 1, 2), readMatches.map { it.blockIndex })
    }

    // ---- 6. Back / Forward History & Clickable Breadcrumbs ----

    @Test
    fun `nav history back forward truncation rename and delete`() {
        var hist = NativeNoteNavHistory.single("a.md")
        assertFalse(hist.canGoBack)
        assertFalse(hist.canGoForward)

        hist = hist.pushing("b.md").pushing("c.md")
        assertEquals(listOf("a.md", "b.md", "c.md"), hist.entries)
        assertEquals(listOf("a.md", "b.md"), hist.backEntries)
        assertTrue(hist.forwardEntries.isEmpty())

        assertEquals(hist, hist.pushing("c.md"))

        val back1 = hist.stepping(-1)!!
        assertEquals("b.md", back1.path)
        hist = back1.history
        assertTrue(hist.canGoBack)
        assertTrue(hist.canGoForward)
        assertEquals("c.md", hist.peekForwardPath)

        val fwd = hist.stepping(1)!!
        assertEquals("c.md", fwd.path)
        hist = fwd.history
        assertFalse(hist.canGoForward)

        hist = hist.stepping(-1)!!.history.stepping(-1)!!.history.pushing("d.md")
        assertEquals(listOf("a.md", "d.md"), hist.entries)
        assertFalse(hist.canGoForward)

        val renamed = NativeNoteNavHistory(listOf("Docs/a.md", "Docs/b.md"), 1)
            .remappingRenamed("Docs", "Archive")
        assertEquals(listOf("Archive/a.md", "Archive/b.md"), renamed.entries)

        val pruned = NativeNoteNavHistory(listOf("a.md", "Docs/b.md", "c.md"), 2)
            .removingDeleted("Docs")
        assertEquals(listOf("a.md", "c.md"), pruned.entries)
        assertEquals(1, pruned.currentIndex)
    }

    @Test
    fun `folder and note breadcrumbs`() {
        val crumbs = NativeNotePathBreadcrumbBuilder.build("Knowledge", "Projects/2026/Roadmap.md")
        assertEquals(4, crumbs.size)
        assertEquals(NativeNotePathBreadcrumbKind.VAULT, crumbs[0].kind)
        assertEquals("Knowledge", crumbs[0].label)
        assertEquals("", crumbs[0].folderPath)
        assertEquals("Projects", crumbs[1].label)
        assertEquals("Projects", crumbs[1].folderPath)
        assertEquals("2026", crumbs[2].label)
        assertEquals("Projects/2026", crumbs[2].folderPath)
        assertEquals(NativeNotePathBreadcrumbKind.NOTE, crumbs[3].kind)
        assertEquals("Roadmap", crumbs[3].label)
        assertTrue(crumbs[3].isCurrent)

        assertTrue(NativeNotePathBreadcrumbBuilder.build("V", ".obsidian/app.json").isEmpty())
    }

    // ---- 7. Store Integration: Back/Forward, Cycle-Safe Embeds & App Lock Wipe ----

    @Test
    fun `store back forward history cycle-safe embed prefetch and lock wipe`() = runBlocking {
        val notesByPath = mapOf(
            "Notes/Overview.md" to "# Root\n\n![[CycleA]]\n",
            "Notes/CycleA.md" to "## A\n\n![[CycleB]]\n",
            "Notes/CycleB.md" to "## B\n\n![[CycleA]]\n",
            "Notes/Second.md" to "# Second\n\nHello.\n",
        )
        val fakeTransport = object : HttpTransport {
            override suspend fun execute(request: HttpRequest): HttpResponse {
                val uri = java.net.URI(request.url)
                if (uri.path.endsWith("/tree")) {
                    return HttpResponse(
                        statusCode = 200,
                        body = """
                            {
                              "vault": { "id": "v1", "name": "Main Vault" },
                              "entries": [
                                { "path": "Notes/Overview.md", "name": "Overview.md", "isDir": false },
                                { "path": "Notes/CycleA.md", "name": "CycleA.md", "isDir": false },
                                { "path": "Notes/CycleB.md", "name": "CycleB.md", "isDir": false },
                                { "path": "Notes/Second.md", "name": "Second.md", "isDir": false }
                              ]
                            }
                        """.trimIndent().toByteArray(Charsets.UTF_8),
                    )
                }
                if (uri.path.endsWith("/index/notes")) {
                    return HttpResponse(
                        statusCode = 200,
                        body = """{"notes":[]}""".toByteArray(Charsets.UTF_8),
                    )
                }
                if (uri.path.endsWith("/note")) {
                    val pathParam = uri.rawQuery.orEmpty()
                        .split('&')
                        .firstOrNull { it.startsWith("path=") }
                        ?.substringAfter("path=")
                        ?.let { java.net.URLDecoder.decode(it, "UTF-8") }
                    val content = notesByPath[pathParam]
                    if (pathParam != null && content != null) {
                        val escaped = content.replace("\\", "\\\\").replace("\"", "\\\"").replace("\n", "\\n")
                        val name = NativeNotesPathPolicy.baseName(pathParam)
                        return HttpResponse(
                            statusCode = 200,
                            body = """{"path":"$pathParam","name":"$name","content":"$escaped","version":"1234567890abcdef"}"""
                                .toByteArray(Charsets.UTF_8),
                        )
                    }
                }
                return HttpResponse(
                    statusCode = 404,
                    body = """{"error":{"message":"Not found"}}""".toByteArray(Charsets.UTF_8),
                )
            }
        }
        val client = NativeNotesClient(
            transport = fakeTransport,
            cookieHeaderProvider = { "pocketagent_sid=ok" },
        )
        val store = NativeNotesBrowserStore(service = client)

        store.openVault(
            profile = profile,
            vaultId = "v1",
            vaultName = "Main Vault",
            hostId = null,
            initialNotePath = "Notes/Overview.md",
            isOnline = true,
        )
        assertEquals("Notes/Overview.md", store.currentState.activeDocument?.path)
        assertFalse(store.currentState.canNavigateBack)
        assertFalse(store.currentState.canNavigateForward)

        // Recursive cycle-safe embed prefetch
        store.loadEmbeddedNotes(store.currentState.activeDocument!!, profile, isOnline = true)
        assertEquals(notesByPath["Notes/CycleA.md"], store.currentState.embeddedNoteContents["Notes/CycleA.md"])
        assertEquals(notesByPath["Notes/CycleB.md"], store.currentState.embeddedNoteContents["Notes/CycleB.md"])

        // Push Second.md -> Back -> Forward
        store.openNote(profile, "Notes/Second.md", pushHistory = true, isOnline = true)
        assertEquals("Notes/Second.md", store.currentState.activeDocument?.path)
        assertTrue(store.currentState.canNavigateBack)
        assertFalse(store.currentState.canNavigateForward)

        store.navigateBack(profile, isOnline = true)
        assertEquals("Notes/Overview.md", store.currentState.activeDocument?.path)
        assertFalse(store.currentState.canNavigateBack)
        assertTrue(store.currentState.canNavigateForward)

        store.navigateForward(profile, isOnline = true)
        assertEquals("Notes/Second.md", store.currentState.activeDocument?.path)
        assertTrue(store.currentState.canNavigateBack)
        assertFalse(store.currentState.canNavigateForward)

        // App Lock wipes history, embedded notes, and active document immediately
        store.setLocked(true)
        assertNull(store.currentState.activeDocument)
        assertTrue(store.currentState.navHistory.isEmpty)
        assertTrue(store.currentState.embeddedNoteContents.isEmpty())
        assertFalse(store.currentState.canNavigateBack)
        assertFalse(store.currentState.canNavigateForward)
    }
}
