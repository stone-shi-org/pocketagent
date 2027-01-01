import Foundation
import XCTest
@testable import PocketAgentCore

private struct MockRichReaderCookieProvider: SessionCookieProvider {
    let cookie: String?
    func cookieHeader(for url: URL) async -> String? { cookie }
}

private final class MockRichReaderHTTPTransport: HeadlessHTTPTransport, @unchecked Sendable {
    private let lock = NSLock()
    private var handler: (@Sendable (URLRequest) throws -> (Data, Int))
    private(set) var recordedPaths: [String] = []

    init(handler: @escaping @Sendable (URLRequest) throws -> (Data, Int)) {
        self.handler = handler
    }

    func recordedRequestCount(matching substring: String) -> Int {
        lock.withLock {
            recordedPaths.filter { $0.contains(substring) }.count
        }
    }

    func data(for request: URLRequest, originGuard: OriginGuard) async throws -> (Data, HTTPURLResponse) {
        let fn: (@Sendable (URLRequest) throws -> (Data, Int)) = lock.withLock {
            if let path = request.url?.absoluteString {
                recordedPaths.append(path)
            }
            return handler
        }
        guard let url = request.url, originGuard.isSameOriginNavigation(url: url) else {
            throw HeadlessClientError.crossOriginRedirectRefused
        }
        let (data, status) = try fn(request)
        let resp = HTTPURLResponse(
            url: url,
            statusCode: status,
            httpVersion: "HTTP/1.1",
            headerFields: ["Content-Type": "application/json"]
        )!
        return (data, resp)
    }

    func streamSSE(
        for request: URLRequest,
        originGuard: OriginGuard,
        maxBytes: Int,
        onLine: @Sendable (String) -> Bool
    ) async throws -> HTTPURLResponse {
        let url = request.url ?? URL(string: "https://pa.local:8443")!
        return HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: nil)!
    }
}

final class NativeNotesRichReaderTests: XCTestCase {
    private let profile = try! ServerProfile(
        id: UUID(uuidString: "11111111-2222-3333-4444-555555555555")!,
        name: "Pocket Home",
        urlString: "https://pa.local:8443",
        kind: .standalone
    )

    private let entries: [NativeVaultTreeEntry] = [
        NativeVaultTreeEntry(path: "Notes/Overview.md", isDir: false),
        NativeVaultTreeEntry(path: "Notes/Child.md", isDir: false),
        NativeVaultTreeEntry(path: "Notes/Deep.md", isDir: false),
        NativeVaultTreeEntry(path: "Notes/Deepest.md", isDir: false),
        NativeVaultTreeEntry(path: "Notes/CycleA.md", isDir: false),
        NativeVaultTreeEntry(path: "Notes/CycleB.md", isDir: false),
        NativeVaultTreeEntry(path: "Notes/diagram.png", isDir: false),
        NativeVaultTreeEntry(path: "Assets/hero image.webp", isDir: false),
        NativeVaultTreeEntry(path: "Assets/logo.svg", isDir: false),
        NativeVaultTreeEntry(path: ".obsidian/secret.png", isDir: false),
    ]

    // MARK: - 1. Inline Vault Image Resolution & Security Guards

    func testObsidianImageEmbedResolutionWithWidthAliasAndHubPrefix() {
        let basic = NativeVaultImageResolver.resolveObsidianImageEmbed(
            rawInner: "diagram.png",
            entries: entries,
            sourcePath: "Notes/Overview.md",
            vaultID: "v-1",
            hostID: nil,
            baseURLString: "https://pa.local:8443"
        )
        guard case .sameOriginVaultImage(let url, let path, let filename, let mime, let alt, let width) = basic else {
            return XCTFail("Expected sameOriginVaultImage, got \(String(describing: basic))")
        }
        XCTAssertEqual(path, "Notes/diagram.png")
        XCTAssertEqual(filename, "diagram.png")
        XCTAssertEqual(mime, "image/png")
        XCTAssertEqual(alt, "diagram.png")
        XCTAssertNil(width)
        let comps = URLComponents(url: url, resolvingAgainstBaseURL: false)
        XCTAssertEqual(comps?.path, "/api/doc-workspaces/v-1/files/download")
        XCTAssertEqual(comps?.queryItems?.first(where: { $0.name == "path" })?.value, "Notes/diagram.png")
        XCTAssertEqual(comps?.queryItems?.first(where: { $0.name == "inline" })?.value, "1")

        // Width syntax `![[hero image.webp|320]]` and Hub host prefix
        let sized = NativeVaultImageResolver.resolveObsidianImageEmbed(
            rawInner: "hero image.webp|320",
            entries: entries,
            sourcePath: "Notes/Overview.md",
            vaultID: "v-work",
            hostID: "mac-mini",
            baseURLString: "https://hub.local"
        )
        guard case .sameOriginVaultImage(let hubURL, let hubPath, _, let hubMime, let hubAlt, let hubWidth) = sized else {
            return XCTFail("Expected Hub sameOriginVaultImage, got \(String(describing: sized))")
        }
        XCTAssertEqual(hubPath, "Assets/hero image.webp")
        XCTAssertEqual(hubMime, "image/webp")
        XCTAssertEqual(hubAlt, "hero image.webp")
        XCTAssertEqual(hubWidth, 320)
        XCTAssertTrue(hubURL.absoluteString.hasPrefix("https://hub.local/h/mac-mini/api/doc-workspaces/v-work/files/download?"))

        // WxH width syntax and custom alt text
        XCTAssertEqual(NativeVaultImageResolver.parseEmbedWidth("400x250"), 400)
        XCTAssertNil(NativeVaultImageResolver.parseEmbedWidth("8")) // below min 16
        XCTAssertNil(NativeVaultImageResolver.parseEmbedWidth("99999")) // above max 4096
        XCTAssertNil(NativeVaultImageResolver.parseEmbedWidth("Architecture Diagram"))

        let withAlt = NativeVaultImageResolver.resolveObsidianImageEmbed(
            rawInner: "diagram.png|System Architecture",
            entries: entries,
            sourcePath: "Notes/Overview.md",
            vaultID: "v-1",
            hostID: nil,
            baseURLString: "https://pa.local:8443"
        )
        if case .sameOriginVaultImage(_, _, _, _, let customAlt, let parsedWidth) = withAlt {
            XCTAssertEqual(customAlt, "System Architecture")
            XCTAssertNil(parsedWidth)
        } else {
            XCTFail("Expected sameOriginVaultImage with custom alt")
        }

        // Markdown note embed returns nil from image resolver so caller handles note transclusion
        let noteEmbed = NativeVaultImageResolver.resolveObsidianImageEmbed(
            rawInner: "Child",
            entries: entries,
            sourcePath: "Notes/Overview.md",
            vaultID: "v-1",
            hostID: nil,
            baseURLString: "https://pa.local:8443"
        )
        XCTAssertNil(noteEmbed)

        // Protected `.obsidian/` image is refused
        let forbidden = NativeVaultImageResolver.resolveObsidianImageEmbed(
            rawInner: ".obsidian/secret.png",
            entries: entries,
            sourcePath: "Notes/Overview.md",
            vaultID: "v-1",
            hostID: nil,
            baseURLString: "https://pa.local:8443"
        )
        if case .unavailable = forbidden {
            // expected
        } else {
            XCTFail("Expected .obsidian image to resolve as unavailable, got \(String(describing: forbidden))")
        }
    }

    func testMarkdownRelativeImagesRemoteLinksAndTraversalGuards() {
        // Relative `./diagram.png` and `../Assets/hero%20image.webp`
        let relSame = NativeVaultImageResolver.resolveMarkdownImage(
            alt: "Flow",
            href: "./diagram.png",
            entries: entries,
            sourcePath: "Notes/Overview.md",
            vaultID: "v-1",
            hostID: nil,
            baseURLString: "https://pa.local:8443"
        )
        guard case .sameOriginVaultImage(_, let path1, _, _, let alt1, _) = relSame else {
            return XCTFail("Expected sameOriginVaultImage for ./diagram.png, got \(relSame)")
        }
        XCTAssertEqual(path1, "Notes/diagram.png")
        XCTAssertEqual(alt1, "Flow")

        let relParent = NativeVaultImageResolver.resolveMarkdownImage(
            alt: "",
            href: "../Assets/hero%20image.webp",
            entries: entries,
            sourcePath: "Notes/Overview.md",
            vaultID: "v-1",
            hostID: nil,
            baseURLString: "https://pa.local:8443"
        )
        guard case .sameOriginVaultImage(_, let path2, let fname2, let mime2, let alt2, _) = relParent else {
            return XCTFail("Expected sameOriginVaultImage for ../Assets/hero%20image.webp, got \(relParent)")
        }
        XCTAssertEqual(path2, "Assets/hero image.webp")
        XCTAssertEqual(fname2, "hero image.webp")
        XCTAssertEqual(mime2, "image/webp")
        XCTAssertEqual(alt2, "hero image.webp")

        // Remote http(s) images NEVER auto-fetch — quiet remoteLink only
        let remote = NativeVaultImageResolver.resolveMarkdownImage(
            alt: "Tracker Pixel",
            href: "https://evil.example.com/pixel.png",
            entries: entries,
            sourcePath: "Notes/Overview.md",
            vaultID: "v-1",
            hostID: nil,
            baseURLString: "https://pa.local:8443"
        )
        guard case .remoteLink(let remoteURL, let label) = remote else {
            return XCTFail("Expected remoteLink, got \(remote)")
        }
        XCTAssertEqual(remoteURL.absoluteString, "https://evil.example.com/pixel.png")
        XCTAssertEqual(label, "Tracker Pixel")

        // Traversal past vault root, `.obsidian/`, `data:`, `file:`, malformed `%`, protocol-relative `//`
        for dangerous in [
            "../../etc/passwd.png",
            "../.obsidian/secret.png",
            "data:image/png;base64,AAAA",
            "file:///etc/hosts.png",
            "//evil.example.com/a.png",
            "bad%ZZ.png",
            "javascript:alert(1)",
        ] {
            let res = NativeVaultImageResolver.resolveMarkdownImage(
                alt: "Bad",
                href: dangerous,
                entries: entries,
                sourcePath: "Notes/Overview.md",
                vaultID: "v-1",
                hostID: nil,
                baseURLString: "https://pa.local:8443"
            )
            if case .unavailable = res {
                // expected
            } else {
                XCTFail("Dangerous href \(dangerous) should be unavailable, got \(res)")
            }
        }
    }

    // MARK: - 2. Nested Note Embeds, Heading Extraction & Cycle/Depth Protection

    func testEmbedExtractionIgnoresCodeBlocksAndImages() {
        let md = """
        ---
        title: Root
        ---
        Intro ![[Child]] and ![[Child#Section Two|Alias]] and ![[diagram.png|240]].

        Inline code `![[Deep]]` must be ignored.

        ```markdown
        ![[Deepest]]
        ```
        """
        let targets = NativeNoteEmbedResolver.extractEmbeddedNoteTargets(
            in: md,
            entries: entries,
            sourcePath: "Notes/Overview.md"
        )
        XCTAssertEqual(targets.count, 2)
        XCTAssertEqual(targets[0].path, "Notes/Child.md")
        XCTAssertNil(targets[0].heading)
        XCTAssertEqual(targets[1].path, "Notes/Child.md")
        XCTAssertEqual(targets[1].heading, "Section Two")
        XCTAssertEqual(targets[1].title, "Alias")
    }

    func testHeadingSectionExtractionForEmbeddedNote() {
        let md = """
        ---
        title: Child
        ---
        # Top
        Root intro.

        ## Section One
        Body one.

        ### Nested Sub
        Still inside section one.

        ## Section Two
        Body two.

        ```markdown
        ## Fake Heading In Code
        ```
        Still section two.

        # Next Top
        Outside.
        """
        let sec1 = NativeNoteEmbedResolver.extractHeadingSection(from: md, heading: "Section One")
        XCTAssertNotNil(sec1)
        XCTAssertTrue(sec1?.contains("Body one.") == true)
        XCTAssertTrue(sec1?.contains("### Nested Sub") == true)
        XCTAssertFalse(sec1?.contains("Section Two") == true)

        let sec2 = NativeNoteEmbedResolver.extractHeadingSection(from: md, heading: "section-two")
        XCTAssertNotNil(sec2)
        XCTAssertTrue(sec2?.contains("Still section two.") == true)
        XCTAssertFalse(sec2?.contains("Next Top") == true)

        XCTAssertNil(NativeNoteEmbedResolver.extractHeadingSection(from: md, heading: "Nonexistent"))
    }

    func testEmbedCycleDetectionAndDepthLimit() {
        let visited: Set<String> = ["notes/overview.md", "notes/cyclea.md"]

        // Direct cycle detected
        let cycle = NativeNoteEmbedResolver.evaluate(
            targetPath: "Notes/CycleA.md",
            title: "CycleA",
            heading: nil,
            depth: 1,
            visitedPaths: visited
        )
        XCTAssertEqual(
            cycle,
            .blocked(reason: .cycleDetected, path: "Notes/CycleA.md", title: "CycleA", heading: nil)
        )

        // Depth limit (maxDepth == 3) blocks depth 3 while allowing depth 2
        let allowedDepth2 = NativeNoteEmbedResolver.evaluate(
            targetPath: "Notes/Deep.md",
            title: "Deep",
            heading: nil,
            depth: 2,
            visitedPaths: visited
        )
        guard case .allowed(let p, _, _, let nextDepth, let nextVisited) = allowedDepth2 else {
            return XCTFail("Expected depth 2 to be allowed")
        }
        XCTAssertEqual(p, "Notes/Deep.md")
        XCTAssertEqual(nextDepth, 3)
        XCTAssertTrue(nextVisited.contains("notes/deep.md"))

        let blockedDepth3 = NativeNoteEmbedResolver.evaluate(
            targetPath: "Notes/Deepest.md",
            title: "Deepest",
            heading: nil,
            depth: 3,
            visitedPaths: nextVisited
        )
        XCTAssertEqual(
            blockedDepth3,
            .blocked(reason: .maxDepthReached, path: "Notes/Deepest.md", title: "Deepest", heading: nil)
        )
    }

    // MARK: - 3. Rich Note Document Parser (Exact Line Preservation with Mermaid & KaTeX)

    func testRichNoteDocumentParserPreservesChecklistLinesAcrossFrontmatterMermaidAndMath() {
        let md = """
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
        """
        let parsed = NativeNoteRichDocumentParser.parse(md)
        XCTAssertEqual(parsed.frontmatter.title, "Rich Spec")
        XCTAssertEqual(parsed.blocks.count, 4)

        guard case .markdown(.heading(let lvl, let title, _)) = parsed.blocks[0].segment else {
            return XCTFail("Expected heading at block 0")
        }
        XCTAssertEqual(lvl, 1)
        XCTAssertEqual(title, "Overview")
        XCTAssertEqual(parsed.blocks[0].lineRange, 5...5)
        XCTAssertEqual(parsed.blocks[0].headingID, "overview")

        guard case .mermaidDiagram(let mmd, let complete) = parsed.blocks[1].segment else {
            return XCTFail("Expected mermaid block at 1")
        }
        XCTAssertTrue(complete)
        XCTAssertTrue(mmd.contains("A --> B"))
        XCTAssertEqual(parsed.blocks[1].lineRange, 7...10)

        guard case .mathBlock(let tex) = parsed.blocks[2].segment else {
            return XCTFail("Expected mathBlock at 2")
        }
        XCTAssertEqual(tex, "E = mc^2")
        XCTAssertEqual(parsed.blocks[2].lineRange, 12...14)

        guard case .markdown(.checklistItem(let taskLine, _, let checked, _, _)) = parsed.blocks[3].segment else {
            return XCTFail("Expected checklistItem at 3")
        }
        XCTAssertEqual(taskLine, 16, "Checklist line must match exact 1-based line in full note source!")
        XCTAssertFalse(checked)
        XCTAssertEqual(parsed.blockIndex(forLine: 16), 3)

        // Also verify `NativeChatRichMarkdownSplitter.parseBlocks` frontmatter stripping option
        let chatSplit = NativeChatRichMarkdownSplitter.parseBlocks(
            md,
            isStreaming: false,
            parseFrontmatter: true,
            parseObsidianInline: true
        )
        XCTAssertEqual(chatSplit.count, 4)
        XCTAssertTrue(chatSplit.contains { if case .mermaidDiagram = $0 { return true }; return false })
        XCTAssertTrue(chatSplit.contains { if case .mathBlock = $0 { return true }; return false })
    }

    // MARK: - 4. Outline / Table of Contents Extraction

    func testOutlineExtractionHandlesLevelsDuplicatesHierarchyAndSkipsFrontmatterAndCode() {
        let md = """
        ---
        title: Outline Test
        # Not a heading inside frontmatter
        ---
        # **Main** Title
        Intro text.

        ## Section [[Link|Alpha]] ##
        Body.

        ### Details
        More body.

        ```bash
        # Comment inside fenced code block
        ## Also not a heading
        ```

        ## Details
        Duplicate slug gets unique ID.

        Setext Title
        ------------
        """
        let rich = NativeNoteRichDocumentParser.parse(md)
        let outline = NativeNoteOutlineExtractor.extract(from: md, richDocument: rich)

        XCTAssertEqual(outline.count, 5)
        XCTAssertEqual(outline[0].level, 1)
        XCTAssertEqual(outline[0].text, "Main Title")
        XCTAssertEqual(outline[0].lineNumber, 5)
        XCTAssertTrue(outline[0].hasChildren)
        XCTAssertNil(outline[0].parentIndex)

        XCTAssertEqual(outline[1].level, 2)
        XCTAssertEqual(outline[1].text, "Section Alpha")
        XCTAssertEqual(outline[1].parentIndex, 0)
        XCTAssertTrue(outline[1].hasChildren)

        XCTAssertEqual(outline[2].level, 3)
        XCTAssertEqual(outline[2].id, "details")
        XCTAssertEqual(outline[2].parentIndex, 1)
        XCTAssertFalse(outline[2].hasChildren)

        XCTAssertEqual(outline[3].level, 2)
        XCTAssertEqual(outline[3].id, "details-1")
        XCTAssertEqual(outline[3].parentIndex, 0)
        XCTAssertNotNil(outline[3].blockIndex)
        XCTAssertEqual(outline[3].blockIndex, rich.blockIndex(forHeadingID: "details-1"))

        XCTAssertEqual(outline[4].level, 2)
        XCTAssertEqual(outline[4].text, "Setext Title")

        // Collapse helpers
        let collapsedH2 = NativeNoteOutlineExtractor.collapseToLevel(headings: outline, maxLevel: 2)
        XCTAssertTrue(collapsedH2.contains(outline[1].id))
        XCTAssertFalse(NativeNoteOutlineExtractor.isHeadingVisible(in: outline, at: 2, collapsedIDs: collapsedH2))
        XCTAssertTrue(NativeNoteOutlineExtractor.isHeadingVisible(in: outline, at: 1, collapsedIDs: collapsedH2))
    }

    // MARK: - 5. In-Note Find (Read & Edit Modes)

    func testInNoteFindMatchingCaseInsensitiveSteppingAndReadModeBlocks() {
        let text = "Alpha beta\nALPHA gamma alpha\nDelta"

        // Empty / whitespace queries produce zero matches
        XCTAssertTrue(NativeNoteFindEngine.findMatches(in: text, query: "").isEmpty)
        XCTAssertTrue(NativeNoteFindEngine.findMatches(in: text, query: "   \n\t ").isEmpty)

        let matches = NativeNoteFindEngine.findMatches(in: text, query: "alpha")
        XCTAssertEqual(matches.count, 3)
        XCTAssertEqual(matches.map(\.lineNumber), [1, 2, 2])
        XCTAssertEqual(matches[0].utf16Location, 0)
        XCTAssertEqual(matches[0].utf16Length, 5)
        XCTAssertEqual(matches[1].utf16Location, 11)
        XCTAssertEqual(matches[2].utf16Location, 23)

        // Wrap-around stepping
        XCTAssertEqual(NativeNoteFindEngine.stepIndex(current: -1, matchCount: 0, delta: 1), -1)
        XCTAssertEqual(NativeNoteFindEngine.stepIndex(current: 0, matchCount: 3, delta: 1), 1)
        XCTAssertEqual(NativeNoteFindEngine.stepIndex(current: 2, matchCount: 3, delta: 1), 0)
        XCTAssertEqual(NativeNoteFindEngine.stepIndex(current: 0, matchCount: 3, delta: -1), 2)

        // Match counter formatting
        XCTAssertEqual(NativeNoteFindEngine.formatCounter(activeIndex: 2, totalCount: 12, query: "foo"), "3 / 12")
        XCTAssertEqual(NativeNoteFindEngine.formatCounter(activeIndex: -1, totalCount: 0, query: "foo"), "0 / 0")
        XCTAssertEqual(NativeNoteFindEngine.formatCounter(activeIndex: 0, totalCount: 0, query: "  "), "")

        // Read-mode matching across parsed blocks
        let rich = NativeNoteRichDocumentParser.parse("# Alpha Header\n\nBody with alpha inside.\n\n```swift\nlet alpha = 1\n```")
        let readMatches = NativeNoteFindEngine.findReadModeMatches(in: rich, query: "ALPHA")
        XCTAssertEqual(readMatches.count, 3)
        XCTAssertEqual(readMatches.map(\.blockIndex), [0, 1, 2])
    }

    // MARK: - 6. Back / Forward History & Clickable Folder/Note Breadcrumbs

    func testNavHistoryBackForwardTruncationRenameAndDelete() {
        var hist = NativeNoteNavHistory.single("a.md")
        XCTAssertFalse(hist.canGoBack)
        XCTAssertFalse(hist.canGoForward)
        XCTAssertEqual(hist.currentPath, "a.md")

        hist = hist.pushing("b.md").pushing("c.md")
        XCTAssertEqual(hist.entries, ["a.md", "b.md", "c.md"])
        XCTAssertEqual(hist.currentIndex, 2)
        XCTAssertEqual(hist.backEntries, ["a.md", "b.md"])
        XCTAssertTrue(hist.forwardEntries.isEmpty)

        // Pushing current path is a no-op
        XCTAssertEqual(hist.pushing("c.md"), hist)

        // Step back -> forward becomes available
        let back1 = hist.stepping(-1)
        XCTAssertEqual(back1?.path, "b.md")
        hist = back1!.history
        XCTAssertTrue(hist.canGoBack)
        XCTAssertTrue(hist.canGoForward)
        XCTAssertEqual(hist.peekBackPath, "a.md")
        XCTAssertEqual(hist.peekForwardPath, "c.md")
        XCTAssertEqual(hist.forwardEntries, ["c.md"])

        // Step forward returns to c.md
        let fwd = hist.stepping(1)
        XCTAssertEqual(fwd?.path, "c.md")
        hist = fwd!.history
        XCTAssertFalse(hist.canGoForward)

        // Step back twice then push d.md truncates forward stack (b.md, c.md)
        hist = hist.stepping(-1)!.history.stepping(-1)!.history
        XCTAssertEqual(hist.currentPath, "a.md")
        hist = hist.pushing("d.md")
        XCTAssertEqual(hist.entries, ["a.md", "d.md"])
        XCTAssertFalse(hist.canGoForward)

        // Rename remapping & delete pruning
        let renamed = NativeNoteNavHistory(entries: ["Docs/a.md", "Docs/b.md"], currentIndex: 1)
            .remappingRenamed(fromPath: "Docs", toPath: "Archive")
        XCTAssertEqual(renamed.entries, ["Archive/a.md", "Archive/b.md"])

        let pruned = NativeNoteNavHistory(entries: ["a.md", "Docs/b.md", "c.md"], currentIndex: 2)
            .removingDeleted("Docs")
        XCTAssertEqual(pruned.entries, ["a.md", "c.md"])
        XCTAssertEqual(pruned.currentIndex, 1)
    }

    func testFolderAndNoteBreadcrumbs() {
        let crumbs = NativeNotePathBreadcrumbBuilder.build(
            vaultName: "Knowledge",
            notePath: "Projects/2026/Roadmap.md"
        )
        XCTAssertEqual(crumbs.count, 4)
        XCTAssertEqual(crumbs[0].kind, .vault)
        XCTAssertEqual(crumbs[0].label, "Knowledge")
        XCTAssertEqual(crumbs[0].folderPath, "")

        XCTAssertEqual(crumbs[1].kind, .folder)
        XCTAssertEqual(crumbs[1].label, "Projects")
        XCTAssertEqual(crumbs[1].folderPath, "Projects")

        XCTAssertEqual(crumbs[2].kind, .folder)
        XCTAssertEqual(crumbs[2].label, "2026")
        XCTAssertEqual(crumbs[2].folderPath, "Projects/2026")

        XCTAssertEqual(crumbs[3].kind, .note)
        XCTAssertEqual(crumbs[3].label, "Roadmap")
        XCTAssertEqual(crumbs[3].notePath, "Projects/2026/Roadmap.md")
        XCTAssertTrue(crumbs[3].isCurrent)

        // Protected `.obsidian/` path produces no breadcrumbs
        XCTAssertTrue(NativeNotePathBreadcrumbBuilder.build(vaultName: "V", notePath: ".obsidian/app.json").isEmpty)
    }

    // MARK: - 7. Store Integration: Back/Forward, Recursive Cycle-Safe Embeds & Security Wipes

    @MainActor
    func testStoreBackForwardHistoryAndCycleSafeEmbedPrefetchAndLockWipe() async {
        let notesByPath: [String: String] = [
            "Notes/Overview.md": "# Root\n\n![[CycleA]]\n",
            "Notes/CycleA.md": "## A\n\n![[CycleB]]\n",
            "Notes/CycleB.md": "## B\n\n![[CycleA]]\n",
            "Notes/Second.md": "# Second\n\nHello.\n",
        ]
        let transport = MockRichReaderHTTPTransport { request in
            let url = request.url!
            let comps = URLComponents(url: url, resolvingAgainstBaseURL: false)!
            if comps.path.hasSuffix("/tree") {
                let json = """
                {
                  "vault": { "id": "v1", "name": "Main Vault" },
                  "entries": [
                    { "path": "Notes/Overview.md", "name": "Overview.md", "isDir": false },
                    { "path": "Notes/CycleA.md", "name": "CycleA.md", "isDir": false },
                    { "path": "Notes/CycleB.md", "name": "CycleB.md", "isDir": false },
                    { "path": "Notes/Second.md", "name": "Second.md", "isDir": false }
                  ]
                }
                """
                return (Data(json.utf8), 200)
            }
            if comps.path.hasSuffix("/index/notes") {
                return (Data(#"{"notes":[]}"#.utf8), 200)
            }
            if comps.path.hasSuffix("/note"),
               let path = comps.queryItems?.first(where: { $0.name == "path" })?.value,
               let content = notesByPath[path] {
                let payload: [String: Any] = [
                    "path": path,
                    "name": NativeNotesPathPolicy.baseName(of: path),
                    "content": content,
                    "version": "1234567890abcdef",
                ]
                let data = try JSONSerialization.data(withJSONObject: payload)
                return (data, 200)
            }
            return (Data(#"{"error":{"message":"Not found"}}"#.utf8), 404)
        }

        let client = NativeNotesClient(
            transport: transport,
            cookieProvider: MockRichReaderCookieProvider(cookie: "pocketagent_sid=ok")
        )
        let store = NativeNotesBrowserStore(service: client)

        await store.openVault(
            profile: profile,
            vaultID: "v1",
            vaultName: "Main Vault",
            hostID: nil,
            initialNotePath: "Notes/Overview.md",
            isOnline: true
        )
        XCTAssertEqual(store.activeDocument?.path, "Notes/Overview.md")
        XCTAssertFalse(store.canNavigateBack)
        XCTAssertFalse(store.canNavigateForward)

        // Pre-fetch cyclic embeds (Overview -> CycleA -> CycleB -> CycleA) terminates cleanly
        if let rootDoc = store.activeDocument {
            await store.loadEmbeddedNotes(for: rootDoc, profile: profile, isOnline: true)
        }
        XCTAssertEqual(store.embeddedNoteContents["Notes/CycleA.md"], notesByPath["Notes/CycleA.md"])
        XCTAssertEqual(store.embeddedNoteContents["Notes/CycleB.md"], notesByPath["Notes/CycleB.md"])

        // Navigate to Second.md, then Back, then Forward
        await store.openNote(profile: profile, path: "Notes/Second.md", pushHistory: true, isOnline: true)
        XCTAssertEqual(store.activeDocument?.path, "Notes/Second.md")
        XCTAssertTrue(store.canNavigateBack)
        XCTAssertFalse(store.canNavigateForward)

        await store.navigateBack(profile: profile, isOnline: true)
        XCTAssertEqual(store.activeDocument?.path, "Notes/Overview.md")
        XCTAssertFalse(store.canNavigateBack)
        XCTAssertTrue(store.canNavigateForward)

        await store.navigateForward(profile: profile, isOnline: true)
        XCTAssertEqual(store.activeDocument?.path, "Notes/Second.md")
        XCTAssertTrue(store.canNavigateBack)
        XCTAssertFalse(store.canNavigateForward)

        // App Lock wipes history, embedded notes, and active document immediately
        store.setLocked(true)
        XCTAssertNil(store.activeDocument)
        XCTAssertTrue(store.navHistory.isEmpty)
        XCTAssertTrue(store.embeddedNoteContents.isEmpty)
        XCTAssertFalse(store.canNavigateBack)
        XCTAssertFalse(store.canNavigateForward)
    }

    // MARK: - 8. Shared Syntax Highlighter Parity Check

    func testCodeReaderSyntaxHighlighterTokenizesKeywordsStringsNumbersTypesAndComments() {
        let swiftTokens = CodeReaderSyntaxHighlighter.tokenizeLine(
            "let count: Int = 42 // answer",
            language: "swift"
        )
        XCTAssertTrue(swiftTokens.contains { $0.kind == .keyword && $0.text == "let" })
        XCTAssertTrue(swiftTokens.contains { $0.kind == .typeName && $0.text == "Int" })
        XCTAssertTrue(swiftTokens.contains { $0.kind == .number && $0.text == "42" })
        XCTAssertTrue(swiftTokens.contains { $0.kind == .comment && $0.text.contains("answer") })

        let pyTokens = CodeReaderSyntaxHighlighter.tokenizeLine(
            "def greet(name): return \"hi\" # ok",
            language: "python"
        )
        XCTAssertTrue(pyTokens.contains { $0.kind == .keyword && $0.text == "def" })
        XCTAssertTrue(pyTokens.contains { $0.kind == .string && $0.text == "\"hi\"" })
        XCTAssertTrue(pyTokens.contains { $0.kind == .comment && $0.text.contains("# ok") })
    }

    // MARK: - 9. Recursive Embed Scroll ID Namespacing (PA-457 Review Finding 1)

    func testScrollIDNamespaceKeepsDepth0UnchangedAndPreventsParentCollisions() {
        // Depth 0 block IDs match `ScrollViewReader` targets verbatim
        XCTAssertEqual(
            NativeNoteScrollIDNamespace.blockScrollID(blockIndex: 0, embedDepth: 0),
            "note-block-0"
        )
        XCTAssertEqual(
            NativeNoteScrollIDNamespace.blockScrollID(blockIndex: 7, embedDepth: 0, embedScope: "ignored", sourcePath: "Notes/Overview.md"),
            "note-block-7"
        )

        // Depth 0 heading IDs preserve explicit headingID or fallback anchorSlug verbatim
        XCTAssertEqual(
            NativeNoteScrollIDNamespace.headingScrollID(headingID: "overview-2", anchorSlug: "overview", embedDepth: 0),
            "overview-2"
        )
        XCTAssertEqual(
            NativeNoteScrollIDNamespace.headingScrollID(headingID: nil, anchorSlug: "setup-steps", embedDepth: 0),
            "setup-steps"
        )
        XCTAssertEqual(
            NativeNoteScrollIDNamespace.richCardBlockID(kind: "mmd", blockIndex: 2, embedDepth: 0),
            "note-mmd-0-2"
        )

        // Depth 1 embed IDs never collide with parent depth 0 IDs, even with identical block index & heading slug
        let d1Scope = NativeNoteScrollIDNamespace.childScope(
            parentScope: nil,
            targetPath: "Notes/Child.md",
            heading: nil,
            depth: 1,
            slotKey: "b2-0"
        )
        let d1Block0 = NativeNoteScrollIDNamespace.blockScrollID(
            blockIndex: 0,
            embedDepth: 1,
            embedScope: d1Scope,
            sourcePath: "Notes/Child.md"
        )
        let d1Heading = NativeNoteScrollIDNamespace.headingScrollID(
            headingID: "overview",
            anchorSlug: "overview",
            embedDepth: 1,
            embedScope: d1Scope,
            sourcePath: "Notes/Child.md"
        )
        let d1Card = NativeNoteScrollIDNamespace.richCardBlockID(
            kind: "mmd",
            blockIndex: 2,
            embedDepth: 1,
            embedScope: d1Scope,
            sourcePath: "Notes/Child.md"
        )

        XCTAssertTrue(d1Block0.hasPrefix(NativeNoteScrollIDNamespace.embedPrefix))
        XCTAssertNotEqual(d1Block0, "note-block-0")
        XCTAssertTrue(d1Heading.hasPrefix(NativeNoteScrollIDNamespace.embedPrefix))
        XCTAssertNotEqual(d1Heading, "overview")
        XCTAssertNotEqual(d1Card, "note-mmd-0-2")

        // Fallback when embedScope is nil still namespaces cleanly via depth + sourcePath
        let fallbackBlock0 = NativeNoteScrollIDNamespace.blockScrollID(
            blockIndex: 0,
            embedDepth: 1,
            embedScope: nil,
            sourcePath: "Notes/Child.md"
        )
        let fallbackHeading = NativeNoteScrollIDNamespace.headingScrollID(
            headingID: "overview",
            anchorSlug: "overview",
            embedDepth: 1,
            embedScope: nil,
            sourcePath: "Notes/Child.md"
        )
        XCTAssertTrue(fallbackBlock0.hasPrefix(NativeNoteScrollIDNamespace.embedPrefix))
        XCTAssertNotEqual(fallbackBlock0, "note-block-0")
        XCTAssertTrue(fallbackHeading.hasPrefix(NativeNoteScrollIDNamespace.embedPrefix))
        XCTAssertNotEqual(fallbackHeading, "overview")

        // Even a crafted parent heading titled like the embed prefix normalizes to slug without `:` so zero collision
        let adversarialSlug = NativeWikilinkResolver.headingSlug(d1Heading)
        XCTAssertNotEqual(
            NativeNoteScrollIDNamespace.headingScrollID(headingID: nil, anchorSlug: adversarialSlug, embedDepth: 0),
            d1Heading
        )
    }

    func testScrollIDNamespaceGuaranteesSiblingAndNestedDepth2And3Uniqueness() {
        // Sibling embeds of the same note (different headings / slots) stay strictly unique
        let d1ChildA = NativeNoteScrollIDNamespace.childScope(
            parentScope: nil,
            targetPath: "Notes/Shared.md",
            heading: "Intro",
            depth: 1,
            slotKey: "b1-0"
        )
        let d1ChildB = NativeNoteScrollIDNamespace.childScope(
            parentScope: nil,
            targetPath: "Notes/Shared.md",
            heading: "Summary",
            depth: 1,
            slotKey: "b4-0"
        )
        let d1Other = NativeNoteScrollIDNamespace.childScope(
            parentScope: nil,
            targetPath: "Notes/Other.md",
            heading: nil,
            depth: 1,
            slotKey: "b5-0"
        )

        // Nested depth 2 and depth 3 chains + diamond paths reaching the same target note
        let d2ViaA = NativeNoteScrollIDNamespace.childScope(
            parentScope: d1ChildA,
            targetPath: "Notes/Deep.md",
            heading: nil,
            depth: 2,
            slotKey: "b0-0"
        )
        let d2ViaOther = NativeNoteScrollIDNamespace.childScope(
            parentScope: d1Other,
            targetPath: "Notes/Deep.md",
            heading: nil,
            depth: 2,
            slotKey: "b0-0"
        )
        let d3ViaA = NativeNoteScrollIDNamespace.childScope(
            parentScope: d2ViaA,
            targetPath: "Notes/Deepest.md",
            heading: "Details",
            depth: 3,
            slotKey: "b0-0"
        )
        let d3ViaOther = NativeNoteScrollIDNamespace.childScope(
            parentScope: d2ViaOther,
            targetPath: "Notes/Deepest.md",
            heading: "Details",
            depth: 3,
            slotKey: "b0-0"
        )

        let allBlock0IDs: [String] = [
            NativeNoteScrollIDNamespace.blockScrollID(blockIndex: 0, embedDepth: 0),
            NativeNoteScrollIDNamespace.blockScrollID(blockIndex: 0, embedDepth: 1, embedScope: d1ChildA),
            NativeNoteScrollIDNamespace.blockScrollID(blockIndex: 0, embedDepth: 1, embedScope: d1ChildB),
            NativeNoteScrollIDNamespace.blockScrollID(blockIndex: 0, embedDepth: 1, embedScope: d1Other),
            NativeNoteScrollIDNamespace.blockScrollID(blockIndex: 0, embedDepth: 2, embedScope: d2ViaA),
            NativeNoteScrollIDNamespace.blockScrollID(blockIndex: 0, embedDepth: 2, embedScope: d2ViaOther),
            NativeNoteScrollIDNamespace.blockScrollID(blockIndex: 0, embedDepth: 3, embedScope: d3ViaA),
            NativeNoteScrollIDNamespace.blockScrollID(blockIndex: 0, embedDepth: 3, embedScope: d3ViaOther),
        ]
        XCTAssertEqual(Set(allBlock0IDs).count, allBlock0IDs.count)

        let allHeadingIDs: [String] = [
            NativeNoteScrollIDNamespace.headingScrollID(headingID: "details", anchorSlug: "details", embedDepth: 0),
            NativeNoteScrollIDNamespace.headingScrollID(headingID: "details", anchorSlug: "details", embedDepth: 1, embedScope: d1ChildA),
            NativeNoteScrollIDNamespace.headingScrollID(headingID: "details", anchorSlug: "details", embedDepth: 1, embedScope: d1ChildB),
            NativeNoteScrollIDNamespace.headingScrollID(headingID: "details", anchorSlug: "details", embedDepth: 1, embedScope: d1Other),
            NativeNoteScrollIDNamespace.headingScrollID(headingID: "details", anchorSlug: "details", embedDepth: 2, embedScope: d2ViaA),
            NativeNoteScrollIDNamespace.headingScrollID(headingID: "details", anchorSlug: "details", embedDepth: 2, embedScope: d2ViaOther),
            NativeNoteScrollIDNamespace.headingScrollID(headingID: "details", anchorSlug: "details", embedDepth: 3, embedScope: d3ViaA),
            NativeNoteScrollIDNamespace.headingScrollID(headingID: "details", anchorSlug: "details", embedDepth: 3, embedScope: d3ViaOther),
        ]
        XCTAssertEqual(Set(allHeadingIDs).count, allHeadingIDs.count)

        let allCardIDs: [String] = [
            NativeNoteScrollIDNamespace.richCardBlockID(kind: "math", blockIndex: 1, embedDepth: 0),
            NativeNoteScrollIDNamespace.richCardBlockID(kind: "math", blockIndex: 1, embedDepth: 1, embedScope: d1ChildA),
            NativeNoteScrollIDNamespace.richCardBlockID(kind: "math", blockIndex: 1, embedDepth: 1, embedScope: d1ChildB),
            NativeNoteScrollIDNamespace.richCardBlockID(kind: "math", blockIndex: 1, embedDepth: 2, embedScope: d2ViaA),
            NativeNoteScrollIDNamespace.richCardBlockID(kind: "math", blockIndex: 1, embedDepth: 3, embedScope: d3ViaA),
        ]
        XCTAssertEqual(Set(allCardIDs).count, allCardIDs.count)
    }

    // MARK: - 10. Failed Embeds Retry Automatically When Connectivity Returns

    @MainActor
    func testFailedEmbedsRetryWhenConnectivityReturns() async {
        let notesByPath: [String: String] = [
            "Notes/Overview.md": "# Root\n\n![[Child]]\n",
            "Notes/Child.md": "## Child Section\n\nLoaded after reconnect.\n",
        ]
        let transport = MockRichReaderHTTPTransport { request in
            let comps = URLComponents(url: request.url!, resolvingAgainstBaseURL: false)!
            if comps.path.hasSuffix("/tree") {
                let json = """
                {
                  "vault": { "id": "v1", "name": "Main Vault" },
                  "entries": [
                    { "path": "Notes/Overview.md", "name": "Overview.md", "isDir": false },
                    { "path": "Notes/Child.md", "name": "Child.md", "isDir": false }
                  ]
                }
                """
                return (Data(json.utf8), 200)
            }
            if comps.path.hasSuffix("/index/notes") {
                return (Data(#"{"notes":[]}"#.utf8), 200)
            }
            if comps.path.hasSuffix("/note"),
               let path = comps.queryItems?.first(where: { $0.name == "path" })?.value,
               let content = notesByPath[path] {
                let payload: [String: Any] = [
                    "path": path,
                    "name": NativeNotesPathPolicy.baseName(of: path),
                    "content": content,
                    "version": "1234567890abcdef",
                ]
                let data = try JSONSerialization.data(withJSONObject: payload)
                return (data, 200)
            }
            return (Data(#"{"error":{"message":"Not found"}}"#.utf8), 404)
        }

        let client = NativeNotesClient(
            transport: transport,
            cookieProvider: MockRichReaderCookieProvider(cookie: "pocketagent_sid=ok")
        )
        let store = NativeNotesBrowserStore(service: client)

        await store.openVault(
            profile: profile,
            vaultID: "v1",
            vaultName: "Main Vault",
            hostID: nil,
            initialNotePath: "Notes/Overview.md",
            isOnline: true
        )
        guard let rootDoc = store.activeDocument else {
            return XCTFail("Expected active root document")
        }

        // Simulate connectivity drop during embed prefetch: Child.md is recorded as failed without network call
        await store.loadEmbeddedNotes(for: rootDoc, profile: profile, isOnline: false)
        XCTAssertTrue(store.failedEmbeddedNotePaths.contains("Notes/Child.md"))
        XCTAssertNil(store.embeddedNoteContents["Notes/Child.md"])
        XCTAssertEqual(transport.recordedRequestCount(matching: "Child.md"), 0)

        // Connectivity returns (`isOnline: false -> true`): failed embeds clear and fetch cleanly
        await store.loadEmbeddedNotes(for: rootDoc, profile: profile, isOnline: true)
        XCTAssertFalse(store.failedEmbeddedNotePaths.contains("Notes/Child.md"))
        XCTAssertEqual(store.embeddedNoteContents["Notes/Child.md"], notesByPath["Notes/Child.md"])
        XCTAssertEqual(transport.recordedRequestCount(matching: "Child.md"), 1)
    }
}
