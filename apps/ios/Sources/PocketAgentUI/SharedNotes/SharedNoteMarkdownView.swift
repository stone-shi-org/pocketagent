import Foundation
import PocketAgentCore
import SwiftUI

// MARK: - Shared Native Rich Markdown Reader (iOS / iPadOS / macOS, PA-456 / PA-457)

/// Cross-platform rich SwiftUI Markdown renderer powering iOS/iPadOS `NativeNoteReaderView`,
/// `OfflineReaderView`, `NativeFlashcardStudyView`, and macOS `MacNoteReaderView`,
/// `MacNoteEditorView` split preview, `MacOfflineReaderView`, and `MacFlashcardStudyView`.
///
/// Renders:
/// - Headings with deterministic anchor slugs & unique outline IDs (`ScrollViewReader` jumps)
/// - Inline vault images (`![[image.png|width]]` & relative `![alt](path)`) via memory-only
///   `MacChatImageCache` + Quick Look, with quiet non-fetching links for remote `http(s)` images
/// - Nested Markdown note embeds (`![[Other Note]]` / `![[Other Note#Heading]]`) bounded to
///   depth <= 3 with cycle detection and clickable navigation headers
/// - Offline sandboxed Mermaid diagrams & inline/display KaTeX math via `MacSandboxedRichRenderer`
/// - GFM pipe tables with column alignment and horizontal scrolling
/// - Dark `#0b0e13` syntax-tinted code cards reusing `CodeReaderSyntaxHighlighter` + 1-tap Copy
/// - Foldable Obsidian callouts (`> [!note|tip|warning|danger|important|question|quote|...]`)
/// - Clickable `[[wikilinks]]` and `#tag` chips
/// - Live tappable `- [ ]` / `- [x]` checkboxes wired to `POST .../tasks/toggle` (exact line numbers)
/// - Case-insensitive in-note Find highlighting across rendered blocks
public struct SharedNoteMarkdownView: View {
    public let markdown: String
    public let inFlightCheckboxLines: Set<Int>
    public let isInteractiveCheckboxesEnabled: Bool
    public let isLocked: Bool
    public let highlightedLine: Int?
    public let highlightedHeadingID: String?
    public let findQuery: String
    public let activeFindMatch: NativeNoteReadFindMatch?
    public let richContext: SharedNoteRichContext?
    public let annotations: [NativeNoteAnnotation]
    public let onToggleCheckbox: ((Int) -> Void)?
    public let onTapWikilink: ((String) -> Void)?
    public let onTapTag: ((String) -> Void)?
    public let onTapAnnotation: ((NativeNoteAnnotation) -> Void)?
    public let onTranslateText: ((String) -> Void)?
    public let onAskVaultAIText: ((String) -> Void)?
    public let onCopyRichSource: ((String, String) -> Void)?

    @Environment(\.colorScheme) private var colorScheme
    @State private var collapsedCalloutIndices: Set<Int> = []
    @State private var initializedCalloutIndices: Set<Int> = []
    @State private var copiedCodeBlockIndex: Int?

    public init(
        markdown: String,
        inFlightCheckboxLines: Set<Int> = [],
        isInteractiveCheckboxesEnabled: Bool = true,
        isLocked: Bool = false,
        highlightedLine: Int? = nil,
        highlightedHeadingID: String? = nil,
        findQuery: String = "",
        activeFindMatch: NativeNoteReadFindMatch? = nil,
        richContext: SharedNoteRichContext? = nil,
        annotations: [NativeNoteAnnotation] = [],
        onToggleCheckbox: ((Int) -> Void)? = nil,
        onTapWikilink: ((String) -> Void)? = nil,
        onTapTag: ((String) -> Void)? = nil,
        onTapAnnotation: ((NativeNoteAnnotation) -> Void)? = nil,
        onTranslateText: ((String) -> Void)? = nil,
        onAskVaultAIText: ((String) -> Void)? = nil,
        onCopyRichSource: ((String, String) -> Void)? = nil
    ) {
        self.markdown = markdown
        self.inFlightCheckboxLines = inFlightCheckboxLines
        self.isInteractiveCheckboxesEnabled = isInteractiveCheckboxesEnabled
        self.isLocked = isLocked
        self.highlightedLine = highlightedLine
        self.highlightedHeadingID = highlightedHeadingID
        self.findQuery = findQuery
        self.activeFindMatch = activeFindMatch
        self.richContext = richContext
        self.annotations = annotations
        self.onToggleCheckbox = onToggleCheckbox
        self.onTapWikilink = onTapWikilink
        self.onTapTag = onTapTag
        self.onTapAnnotation = onTapAnnotation
        self.onTranslateText = onTranslateText
        self.onAskVaultAIText = onAskVaultAIText
        self.onCopyRichSource = onCopyRichSource
    }

    private var trimmedFindQuery: String {
        findQuery.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    public var body: some View {
        let parsed = NativeNoteRichDocumentParser.parse(markdown)
        let highlightedLineBlock = highlightedLine.flatMap { parsed.blockIndex(forLine: $0) }
        let highlightedHeadingBlock = highlightedHeadingID.flatMap { parsed.blockIndex(forHeadingID: $0) }
        VStack(alignment: .leading, spacing: 11) {
            ForEach(parsed.blocks) { richBlock in
                let idx = richBlock.id
                let isSectionHighlighted = highlightedLineBlock == idx || highlightedHeadingBlock == idx
                let isActiveFindBlock = activeFindMatch?.blockIndex == idx
                renderRichBlock(richBlock, isActiveFindBlock: isActiveFindBlock)
                    .padding(.vertical, (isSectionHighlighted || isActiveFindBlock) ? 4 : 0)
                    .padding(.horizontal, (isSectionHighlighted || isActiveFindBlock) ? 6 : 0)
                    .background(
                        isActiveFindBlock
                            ? NotesPlatformColor.warn.opacity(0.14)
                            : (isSectionHighlighted ? NotesPlatformColor.accent.opacity(0.11) : Color.clear),
                        in: RoundedRectangle(cornerRadius: 7, style: .continuous)
                    )
                    .id(
                        NativeNoteScrollIDNamespace.blockScrollID(
                            blockIndex: idx,
                            embedDepth: richContext?.embedDepth ?? 0,
                            embedScope: richContext?.embedScope,
                            sourcePath: richContext?.sourcePath
                        )
                    )
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .environment(\.openURL, OpenURLAction { url in
            if let annID = NativeNoteInlineAnnotationLink.annotationID(from: url) {
                guard !isLocked else { return .handled }
                if let matched = annotations.first(where: { $0.id == annID }) {
                    NotesPlatform.triggerHaptic(.selection, isLocked: isLocked)
                    onTapAnnotation?(matched)
                }
                return .handled
            }
            return .systemAction
        })
        .onChange(of: isLocked) { _, locked in
            if locked {
                collapsedCalloutIndices.removeAll()
                initializedCalloutIndices.removeAll()
                copiedCodeBlockIndex = nil
            }
        }
    }

    private func handleCopyRichSource(_ source: String, _ message: String) {
        guard !isLocked else { return }
        if let onCopyRichSource {
            onCopyRichSource(source, message)
        } else {
            NotesPlatform.copyToPasteboard(source, isLocked: isLocked)
            NotesPlatform.triggerHaptic(.light, isLocked: isLocked)
        }
    }

    @ViewBuilder
    private func renderRichBlock(_ richBlock: NativeRichNoteBlock, isActiveFindBlock: Bool) -> some View {
        let blockIndex = richBlock.id
        let embedDepth = richContext?.embedDepth ?? 0
        switch richBlock.segment {
        case .mermaidDiagram(let source, let isComplete):
            MacMermaidDiagramCardView(
                blockID: NativeNoteScrollIDNamespace.richCardBlockID(
                    kind: "mmd",
                    blockIndex: blockIndex,
                    embedDepth: embedDepth,
                    embedScope: richContext?.embedScope,
                    sourcePath: richContext?.sourcePath
                ),
                source: source,
                isComplete: isComplete,
                isStreaming: false,
                isLocked: isLocked,
                onCopySource: { text, message in
                    handleCopyRichSource(text, message)
                }
            )

        case .mathBlock(let tex):
            MacMathBlockCardView(
                blockID: NativeNoteScrollIDNamespace.richCardBlockID(
                    kind: "math",
                    blockIndex: blockIndex,
                    embedDepth: embedDepth,
                    embedScope: richContext?.embedScope,
                    sourcePath: richContext?.sourcePath
                ),
                tex: tex,
                isStreaming: false,
                isLocked: isLocked,
                onCopySource: { text, message in
                    handleCopyRichSource(text, message)
                }
            )

        case .markdown(let block):
            renderMarkdownBlock(
                block,
                blockIndex: blockIndex,
                headingID: richBlock.headingID,
                isActiveFindBlock: isActiveFindBlock
            )
        }
    }

    @ViewBuilder
    private func renderMarkdownBlock(
        _ block: NativeNoteMarkdownBlock,
        blockIndex: Int,
        headingID: String?,
        isActiveFindBlock: Bool
    ) -> some View {
        switch block {
        case .heading(let level, let text, let anchorSlug):
            let headingAttr = applyFindHighlight(
                to: parsedInlineAttributed(text, color: NotesPlatformColor.text),
                isActiveFindBlock: isActiveFindBlock
            )
            Text(headingAttr)
                .font(headingFont(for: level))
                .foregroundStyle(NotesPlatformColor.text)
                .textSelection(.enabled)
                .padding(.top, level <= 2 ? 8 : 3)
                .id(
                    NativeNoteScrollIDNamespace.headingScrollID(
                        headingID: headingID,
                        anchorSlug: anchorSlug,
                        embedDepth: richContext?.embedDepth ?? 0,
                        embedScope: richContext?.embedScope,
                        sourcePath: richContext?.sourcePath
                    )
                )

        case .paragraph(let segments):
            renderRichFlowSegments(
                segments,
                font: .body,
                baseColor: NotesPlatformColor.text,
                isActiveFindBlock: isActiveFindBlock,
                blockSlot: "b\(blockIndex)"
            )

        case .codeBlock(let language, let code):
            codeCard(
                language: language,
                code: code,
                blockIndex: blockIndex,
                isActiveFindBlock: isActiveFindBlock
            )

        case .table(let headers, let alignments, let rows):
            tableView(
                headers: headers,
                alignments: alignments,
                rows: rows,
                isActiveFindBlock: isActiveFindBlock
            )

        case .callout(let kind, let title, let foldable, let initiallyCollapsed, let bodyLines):
            calloutView(
                kind: kind,
                title: title,
                foldable: foldable,
                initiallyCollapsed: initiallyCollapsed,
                bodyLines: bodyLines,
                blockIndex: blockIndex,
                isActiveFindBlock: isActiveFindBlock
            )

        case .blockquote(let segments):
            HStack(alignment: .top, spacing: 10) {
                RoundedRectangle(cornerRadius: 2)
                    .fill(NotesPlatformColor.accent.opacity(0.65))
                    .frame(width: 3)
                renderRichFlowSegments(
                    segments,
                    font: .body,
                    baseColor: NotesPlatformColor.textDim,
                    italic: true,
                    isActiveFindBlock: isActiveFindBlock,
                    blockSlot: "b\(blockIndex)"
                )
            }
            .padding(.vertical, 2)

        case .checklistItem(let line, _, let checked, let segments, let indentLevel):
            checklistRow(
                line: line,
                checked: checked,
                segments: segments,
                indentLevel: indentLevel,
                isActiveFindBlock: isActiveFindBlock
            )

        case .bulletItem(let segments, let indentLevel):
            HStack(alignment: .top, spacing: 8) {
                Text("•")
                    .font(.body.weight(.bold))
                    .foregroundStyle(NotesPlatformColor.accent)
                renderRichFlowSegments(
                    segments,
                    font: .body,
                    baseColor: NotesPlatformColor.text,
                    isActiveFindBlock: isActiveFindBlock,
                    blockSlot: "b\(blockIndex)"
                )
            }
            .padding(.leading, CGFloat(indentLevel) * 16)

        case .numberedItem(let number, let segments, let indentLevel):
            HStack(alignment: .top, spacing: 8) {
                Text("\(number).")
                    .font(.body.monospacedDigit().weight(.semibold))
                    .foregroundStyle(NotesPlatformColor.accent)
                    .frame(minWidth: NotesPlatform.isMac ? 22 : 20, alignment: .trailing)
                renderRichFlowSegments(
                    segments,
                    font: .body,
                    baseColor: NotesPlatformColor.text,
                    isActiveFindBlock: isActiveFindBlock,
                    blockSlot: "b\(blockIndex)"
                )
            }
            .padding(.leading, CGFloat(indentLevel) * 16)

        case .divider:
            Divider().padding(.vertical, 4)
        }
    }

    // MARK: - Rich Inline Flow (Vault Images, Nested Note Embeds, Inline KaTeX, Wikilinks, Tags)

    private enum InlineFlowItem {
        case prose([NativeMarkdownInlineSegment])
        case vaultImage(NativeVaultImageResolution)
        case noteEmbed(NativeNoteEmbedTarget)
    }

    private func splitIntoFlowItems(_ segments: [NativeMarkdownInlineSegment]) -> [InlineFlowItem] {
        var items: [InlineFlowItem] = []
        var pendingProse: [NativeMarkdownInlineSegment] = []

        func flushProse() {
            let hasVisibleContent = pendingProse.contains { seg in
                switch seg {
                case .text(let raw):
                    return !raw.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                case .wikilink, .tag:
                    return true
                }
            }
            if hasVisibleContent {
                items.append(.prose(pendingProse))
            }
            pendingProse.removeAll(keepingCapacity: true)
        }

        for seg in segments {
            switch seg {
            case .text(let raw):
                if raw.contains("![") {
                    let tokens = NativeChatImageRefParser.splitMarkdownProseAndImages(raw)
                    for token in tokens {
                        switch token {
                        case .text(let piece):
                            if !piece.isEmpty {
                                pendingProse.append(.text(piece))
                            }
                        case .image(let alt, let href):
                            flushProse()
                            if let ctx = richContext {
                                let res = NativeVaultImageResolver.resolveMarkdownImage(
                                    alt: alt,
                                    href: href,
                                    entries: ctx.entries,
                                    sourcePath: ctx.sourcePath,
                                    aliasesByPath: ctx.aliasesByPath,
                                    vaultID: ctx.vaultID,
                                    hostID: ctx.hostID,
                                    baseURLString: ctx.profile.urlString,
                                    isTreeTruncated: ctx.isTreeTruncated
                                )
                                items.append(.vaultImage(res))
                            } else if href.lowercased().hasPrefix("http://") || href.lowercased().hasPrefix("https://"),
                                      let url = URL(string: href) {
                                let label = alt.isEmpty ? (url.lastPathComponent.isEmpty ? href : url.lastPathComponent) : alt
                                items.append(.vaultImage(.remoteLink(url: url, label: label)))
                            } else {
                                items.append(.vaultImage(.unavailable(
                                    name: NativeNotesPathPolicy.baseName(of: href),
                                    altText: alt
                                )))
                            }
                        }
                    }
                } else {
                    pendingProse.append(seg)
                }

            case .wikilink(let rawInner, _, _, _, let isEmbed):
                if isEmbed, let ctx = richContext {
                    // 1. Check Obsidian image embed `![[image.png|width]]`
                    if let imgRes = NativeVaultImageResolver.resolveObsidianImageEmbed(
                        rawInner: rawInner,
                        entries: ctx.entries,
                        sourcePath: ctx.sourcePath,
                        aliasesByPath: ctx.aliasesByPath,
                        vaultID: ctx.vaultID,
                        hostID: ctx.hostID,
                        baseURLString: ctx.profile.urlString,
                        isTreeTruncated: ctx.isTreeTruncated
                    ) {
                        flushProse()
                        items.append(.vaultImage(imgRes))
                        continue
                    }
                    // 2. Check nested Markdown note embed `![[Other Note]]` / `![[Other Note#Heading]]`
                    if let noteTarget = NativeNoteEmbedResolver.resolveNoteEmbed(
                        rawInner: rawInner,
                        entries: ctx.entries,
                        sourcePath: ctx.sourcePath,
                        aliasesByPath: ctx.aliasesByPath
                    ) {
                        flushProse()
                        items.append(.noteEmbed(noteTarget))
                        continue
                    }
                }
                pendingProse.append(seg)

            case .tag:
                pendingProse.append(seg)
            }
        }

        flushProse()
        return items
    }

    @ViewBuilder
    private func renderRichFlowSegments(
        _ segments: [NativeMarkdownInlineSegment],
        font: Font,
        baseColor: Color,
        strikethrough: Bool = false,
        italic: Bool = false,
        isActiveFindBlock: Bool = false,
        blockSlot: String = "b0"
    ) -> some View {
        let items = splitIntoFlowItems(segments)
        if items.count == 1, case .prose(let proseSegs) = items[0] {
            renderInlineSegments(
                proseSegs,
                font: font,
                baseColor: baseColor,
                strikethrough: strikethrough,
                italic: italic,
                isActiveFindBlock: isActiveFindBlock
            )
        } else {
            VStack(alignment: .leading, spacing: 8) {
                ForEach(Array(items.enumerated()), id: \.offset) { itemOffset, item in
                    switch item {
                    case .prose(let proseSegs):
                        renderInlineSegments(
                            proseSegs,
                            font: font,
                            baseColor: baseColor,
                            strikethrough: strikethrough,
                            italic: italic,
                            isActiveFindBlock: isActiveFindBlock
                        )
                    case .vaultImage(let resolution):
                        if let ctx = richContext {
                            SharedNotesVaultImageView(
                                resolution: resolution,
                                profile: ctx.profile,
                                cookieProvider: ctx.cookieProvider,
                                isLocked: isLocked
                            )
                        } else {
                            standaloneImageFallbackView(resolution)
                        }
                    case .noteEmbed(let target):
                        if let ctx = richContext {
                            SharedNotesEmbeddedNoteCardView(
                                target: target,
                                richContext: ctx,
                                isLocked: isLocked,
                                slotKey: "\(blockSlot)-\(itemOffset)",
                                onTapWikilink: onTapWikilink,
                                onTapTag: onTapTag,
                                onCopyRichSource: onCopyRichSource
                            )
                        }
                    }
                }
            }
        }
    }

    @ViewBuilder
    private func standaloneImageFallbackView(_ resolution: NativeVaultImageResolution) -> some View {
        switch resolution {
        case .remoteLink(let url, let label):
            Link(destination: url) {
                HStack(spacing: 6) {
                    Image(systemName: "link")
                        .font(.caption)
                    Text("\(label) (remote image)")
                        .font(.callout)
                        .lineLimit(1)
                }
                .foregroundStyle(NotesPlatformColor.accent)
            }
        case .unavailable(let name, let alt), .sameOriginVaultImage(_, _, let name, _, let alt, _):
            HStack(spacing: 6) {
                Image(systemName: "photo")
                    .font(.caption)
                    .foregroundStyle(NotesPlatformColor.textDim)
                Text(alt.isEmpty ? name : alt)
                    .font(.caption)
                    .foregroundStyle(NotesPlatformColor.textDim)
            }
        }
    }

    // MARK: - Inline Segments with Inline KaTeX Math, Clickable Wikilinks, #Tags & Find Highlight

    @ViewBuilder
    private func renderInlineSegments(
        _ segments: [NativeMarkdownInlineSegment],
        font: Font,
        baseColor: Color,
        strikethrough: Bool = false,
        italic: Bool = false,
        isActiveFindBlock: Bool = false
    ) -> some View {
        let hasInlineMath: Bool = segments.contains { seg in
            guard case .text(let raw) = seg else { return false }
            return raw.contains("$") || raw.contains("\\(") || raw.contains("\\[")
        }
        let wikilinks: [(rawInner: String, displayText: String, isEmbed: Bool)] = segments.compactMap { seg in
            if case .wikilink(let inner, let display, _, _, let isEmbed) = seg {
                return (inner, display, isEmbed)
            }
            return nil
        }
        let tags: [String] = segments.compactMap { seg in
            if case .tag(let tag) = seg { return tag }
            return nil
        }
        let hasInteractiveChips = (!wikilinks.isEmpty && onTapWikilink != nil)
            || (!tags.isEmpty && onTapTag != nil)

        VStack(alignment: .leading, spacing: NotesPlatform.isMac ? 5 : 6) {
            if hasInlineMath {
                SharedNoteInlineMathTextView(
                    segments: segments,
                    font: font,
                    baseColor: baseColor,
                    strikethrough: strikethrough,
                    italic: italic,
                    findQuery: trimmedFindQuery,
                    isActiveFindBlock: isActiveFindBlock,
                    isLocked: isLocked,
                    onCopySource: { text, msg in
                        handleCopyRichSource(text, msg)
                    }
                )
            } else {
                let baseAttr = combinedAttributedText(
                    from: segments,
                    baseColor: baseColor,
                    strikethrough: strikethrough,
                    italic: italic
                )
                let (annotatedAttr, matchedSpans) = applyInlineAnnotations(to: baseAttr)
                let inlineText = applyFindHighlight(
                    to: annotatedAttr,
                    isActiveFindBlock: isActiveFindBlock
                )
                let plainBlockText = String(baseAttr.characters).trimmingCharacters(in: .whitespacesAndNewlines)
                Text(inlineText)
                    .font(font)
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
                    .contextMenu {
                        if !isLocked && !plainBlockText.isEmpty {
                            if let onTranslateText {
                                Button {
                                    onTranslateText(plainBlockText)
                                } label: {
                                    Label("Translate Passage", systemImage: "globe")
                                }
                            }
                            if let onAskVaultAIText {
                                Button {
                                    onAskVaultAIText(plainBlockText)
                                } label: {
                                    Label("Ask Vault AI", systemImage: "sparkles")
                                }
                            }
                        }
                    }

                // Inline Callout cards (`displayMode == .inline`) matched in this block
                let inlineCallouts = matchedSpans
                    .map(\.annotation)
                    .filter { $0.kind == .callout && $0.displayMode == .inline }
                if !inlineCallouts.isEmpty {
                    ForEach(inlineCallouts) { calloutAnn in
                        Button {
                            guard !isLocked else { return }
                            NotesPlatform.triggerHaptic(.selection, isLocked: isLocked)
                            onTapAnnotation?(calloutAnn)
                        } label: {
                            HStack(alignment: .top, spacing: 8) {
                                Image(systemName: SharedNotesAnnotationPalette.calloutIcon(for: calloutAnn.calloutStyle))
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(SharedNotesAnnotationPalette.swatchColor(for: calloutAnn.color))
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(calloutAnn.title ?? (calloutAnn.calloutStyle?.displayName ?? "Callout"))
                                        .font(.caption.weight(.semibold))
                                        .foregroundStyle(NotesPlatformColor.text)
                                    if !calloutAnn.body.isEmpty {
                                        Text(calloutAnn.body)
                                            .font(.caption)
                                            .foregroundStyle(NotesPlatformColor.textDim)
                                            .multilineTextAlignment(.leading)
                                    }
                                }
                                Spacer(minLength: 4)
                            }
                            .padding(8)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(
                                SharedNotesAnnotationPalette.highlightFill(for: calloutAnn.color, scheme: colorScheme),
                                in: RoundedRectangle(cornerRadius: 8, style: .continuous)
                            )
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("\(NotesPlatform.accessibilityPrefix).inlineCallout.\(calloutAnn.id)")
                    }
                }
            }

            if hasInteractiveChips {
                let prefix = NotesPlatform.accessibilityPrefix
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        if let onTapWikilink {
                            ForEach(Array(wikilinks.enumerated()), id: \.offset) { _, link in
                                Button {
                                    guard !isLocked else { return }
                                    NotesPlatform.triggerHaptic(.selection, isLocked: isLocked)
                                    onTapWikilink(link.rawInner)
                                } label: {
                                    HStack(spacing: 4) {
                                        Image(systemName: link.isEmbed ? "doc.on.doc" : "link")
                                            .font(.caption2.weight(.semibold))
                                        Text(link.displayText)
                                            .font(.caption.weight(.medium))
                                            .lineLimit(1)
                                    }
                                    .foregroundStyle(NotesPlatformColor.accent)
                                    .padding(.horizontal, 8)
                                    .padding(.vertical, NotesPlatform.isMac ? 3 : 4)
                                    .frame(minHeight: NotesPlatform.isMac ? 22 : 34)
                                    .background(NotesPlatformColor.accent.opacity(0.11), in: Capsule())
                                }
                                .buttonStyle(.plain)
                                .notesPointerCapsule()
                                .help("Open \(link.displayText)")
                                .accessibilityIdentifier("\(prefix).wikilink.\(link.displayText)")
                            }
                        }

                        if let onTapTag {
                            ForEach(Array(tags.enumerated()), id: \.offset) { _, tag in
                                Button {
                                    guard !isLocked else { return }
                                    NotesPlatform.triggerHaptic(.light, isLocked: isLocked)
                                    onTapTag(tag)
                                } label: {
                                    Text("#\(tag)")
                                        .font(.caption2.weight(.semibold))
                                        .foregroundStyle(NotesPlatformColor.textDim)
                                        .padding(.horizontal, 7)
                                        .padding(.vertical, NotesPlatform.isMac ? 2 : 3)
                                        .frame(minHeight: NotesPlatform.isMac ? 22 : 34)
                                        .background(NotesPlatformColor.elevated, in: Capsule())
                                }
                                .buttonStyle(.plain)
                                .help("Filter notes by #\(tag)")
                            }
                        }
                    }
                }
            }
        }
    }

    private func parsedInlineAttributed(_ raw: String, color: Color) -> AttributedString {
        var part = (try? AttributedString(
            markdown: raw,
            options: AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        )) ?? AttributedString(raw)
        part.foregroundColor = color
        return part
    }

    private func combinedAttributedText(
        from segments: [NativeMarkdownInlineSegment],
        baseColor: Color,
        strikethrough: Bool,
        italic: Bool
    ) -> AttributedString {
        var result = AttributedString()
        for segment in segments {
            switch segment {
            case .text(let raw):
                var part = (try? AttributedString(
                    markdown: raw,
                    options: AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace)
                )) ?? AttributedString(raw)
                part.foregroundColor = baseColor
                if strikethrough { part.strikethroughStyle = .single }
                if italic { part.inlinePresentationIntent = .emphasized }
                result.append(part)

            case .wikilink(_, let display, _, _, _):
                var part = AttributedString(display)
                part.foregroundColor = NotesPlatformColor.accent
                part.underlineStyle = .single
                result.append(part)

            case .tag(let tag):
                var part = AttributedString("#\(tag)")
                part.foregroundColor = NotesPlatformColor.accent.opacity(0.85)
                result.append(part)
            }
        }
        return result
    }

    private func applyInlineAnnotations(
        to input: AttributedString
    ) -> (AttributedString, [NativeNoteInlineAnnotationSpan]) {
        guard !isLocked, !annotations.isEmpty else { return (input, []) }
        let plain = String(input.characters)
        let spans = NativeNoteInlineAnnotationMatcher.matchSpans(in: plain, annotations: annotations)
        guard !spans.isEmpty else { return (input, []) }

        var out = input
        let nsPlain = plain as NSString
        for span in spans {
            guard span.utf16Location >= 0,
                  span.utf16End <= nsPlain.length,
                  let swiftRange = Range(NSRange(location: span.utf16Location, length: span.utf16Length), in: plain),
                  let lower = AttributedString.Index(swiftRange.lowerBound, within: out),
                  let upper = AttributedString.Index(swiftRange.upperBound, within: out),
                  lower < upper else {
                continue
            }
            let attrRange = lower..<upper
            out[attrRange].backgroundColor = SharedNotesAnnotationPalette.highlightFill(
                for: span.annotation.color,
                scheme: colorScheme
            )
            if span.annotation.kind == .remark || span.annotation.kind == .callout {
                out[attrRange].underlineStyle = .single
            }
            if onTapAnnotation != nil,
               let linkURL = NativeNoteInlineAnnotationLink.url(forAnnotationID: span.annotation.id) {
                out[attrRange].link = linkURL
            }
        }
        return (out, spans)
    }

    private func applyFindHighlight(
        to input: AttributedString,
        isActiveFindBlock: Bool
    ) -> AttributedString {
        Self.highlightFindMatches(
            in: input,
            query: trimmedFindQuery,
            isActiveBlock: isActiveFindBlock
        )
    }

    fileprivate static func highlightFindMatches(
        in input: AttributedString,
        query: String,
        isActiveBlock: Bool
    ) -> AttributedString {
        guard !query.isEmpty else { return input }
        var out = input
        var searchStart = out.startIndex
        var hitIndex = 0
        while searchStart < out.endIndex,
              let range = out[searchStart..<out.endIndex].range(of: query, options: .caseInsensitive) {
            out[range].backgroundColor = (isActiveBlock && hitIndex == 0)
                ? Color.orange.opacity(0.55)
                : Color.yellow.opacity(0.35)
            hitIndex += 1
            searchStart = range.upperBound
        }
        return out
    }

    // MARK: - Live Tappable Checkbox

    private func checklistRow(
        line: Int,
        checked: Bool,
        segments: [NativeMarkdownInlineSegment],
        indentLevel: Int,
        isActiveFindBlock: Bool
    ) -> some View {
        let isBusy = inFlightCheckboxLines.contains(line)
        let prefix = NotesPlatform.accessibilityPrefix
        let iconSize: CGFloat = NotesPlatform.isMac ? 18 : 22

        return HStack(alignment: .top, spacing: NotesPlatform.isMac ? 8 : 9) {
            Button {
                guard isInteractiveCheckboxesEnabled, !isLocked, !isBusy else { return }
                NotesPlatform.triggerHaptic(.selection, isLocked: isLocked)
                onToggleCheckbox?(line)
            } label: {
                Group {
                    if isBusy {
                        ProgressView()
                            .controlSize(NotesPlatform.isMac ? .mini : .small)
                            .frame(width: iconSize, height: iconSize)
                    } else {
                        Image(systemName: checked ? "checkmark.square.fill" : "square")
                            .font(.system(size: NotesPlatform.isMac ? 16 : 19, weight: .semibold))
                            .foregroundStyle(checked ? NotesPlatformColor.ok : NotesPlatformColor.textDim)
                            .frame(width: iconSize, height: iconSize)
                    }
                }
                .frame(minWidth: NotesPlatform.isMac ? iconSize : 32, minHeight: NotesPlatform.isMac ? iconSize : 32)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(!isInteractiveCheckboxesEnabled || isLocked || isBusy || onToggleCheckbox == nil)
            .accessibilityLabel("Task line \(line)")
            .accessibilityValue(checked ? "Checked" : "Unchecked")
            .accessibilityIdentifier("\(prefix).checkbox.\(line)")

            renderRichFlowSegments(
                segments,
                font: .body,
                baseColor: checked ? NotesPlatformColor.textDim : NotesPlatformColor.text,
                strikethrough: checked,
                isActiveFindBlock: isActiveFindBlock,
                blockSlot: "line\(line)"
            )
            .padding(.top, NotesPlatform.isMac ? 0 : 4)
        }
        .padding(.leading, CGFloat(indentLevel) * 16)
    }

    // MARK: - Dark Syntax-Tinted Code Card (Reuses CodeReaderSyntaxHighlighter)

    private func codeCard(
        language: String?,
        code: String,
        blockIndex: Int,
        isActiveFindBlock: Bool
    ) -> some View {
        let consoleBg = Color(red: 0x0B / 255.0, green: 0x0E / 255.0, blue: 0x13 / 255.0)
        let isCopied = copiedCodeBlockIndex == blockIndex
        let prefix = NotesPlatform.accessibilityPrefix
        let radius = NotesPlatform.codeCardCornerRadius

        return VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                Text((language?.isEmpty == false) ? language! : "code")
                    .font(.caption2.monospaced().weight(.semibold))
                    .foregroundStyle(Color.white.opacity(0.68))
                Spacer()
                Button {
                    guard !isLocked else { return }
                    NotesPlatform.copyToPasteboard(code, isLocked: isLocked)
                    NotesPlatform.triggerHaptic(.light, isLocked: isLocked)
                    copiedCodeBlockIndex = blockIndex
                    Task { @MainActor in
                        try? await Task.sleep(for: .milliseconds(1450))
                        if copiedCodeBlockIndex == blockIndex {
                            copiedCodeBlockIndex = nil
                        }
                    }
                } label: {
                    Label(isCopied ? "Copied" : "Copy", systemImage: isCopied ? "checkmark" : "doc.on.doc")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(isCopied ? NotesPlatformColor.ok : Color.white.opacity(0.85))
                }
                .buttonStyle(.plain)
                .help("Copy code block")
                .accessibilityIdentifier("\(prefix).copyCode.\(blockIndex)")
            }
            .padding(.horizontal, 12)
            .padding(.vertical, NotesPlatform.isMac ? 6 : 7)
            .background(Color.white.opacity(0.06))

            ScrollView(.horizontal, showsIndicators: true) {
                let highlighted = applyFindHighlight(
                    to: syntaxTintedCode(code, language: language),
                    isActiveFindBlock: isActiveFindBlock
                )
                Text(highlighted)
                    .font(.system(size: NotesPlatform.codeFontSize, design: .monospaced))
                    .textSelection(.enabled)
                    .padding(12)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(consoleBg, in: RoundedRectangle(cornerRadius: radius, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: radius, style: .continuous)
                .stroke(Color.white.opacity(0.10), lineWidth: 1)
        )
    }

    private func syntaxTintedCode(_ code: String, language: String?) -> AttributedString {
        let lines = code.components(separatedBy: "\n")
        var result = AttributedString()
        for (index, line) in lines.enumerated() {
            let tokens = CodeReaderSyntaxHighlighter.tokenizeLine(line, language: language)
            if tokens.isEmpty {
                var attr = AttributedString(line)
                attr.foregroundColor = tokenColor(.plain)
                result.append(attr)
            } else {
                for token in tokens {
                    var attr = AttributedString(token.text)
                    attr.foregroundColor = tokenColor(token.kind)
                    result.append(attr)
                }
            }
            if index + 1 < lines.count {
                result.append(AttributedString("\n"))
            }
        }
        return result
    }

    private func tokenColor(_ kind: NativeCodeTokenKind) -> Color {
        switch kind {
        case .plain: return Color(red: 0xE6 / 255.0, green: 0xEC / 255.0, blue: 0xF5 / 255.0)
        case .keyword: return Color(red: 0xFF / 255.0, green: 0x7B / 255.0, blue: 0xB0 / 255.0)
        case .string: return Color(red: 0xA5 / 255.0, green: 0xD6 / 255.0, blue: 0xFF / 255.0)
        case .comment: return Color(red: 0x8B / 255.0, green: 0x99 / 255.0, blue: 0xAF / 255.0)
        case .number: return Color(red: 0x79 / 255.0, green: 0xC0 / 255.0, blue: 0xFF / 255.0)
        case .typeName: return Color(red: 0xFF / 255.0, green: 0xA6 / 255.0, blue: 0x57 / 255.0)
        }
    }

    // MARK: - GFM Pipe Table

    private func tableView(
        headers: [[NativeMarkdownInlineSegment]],
        alignments: [NativeMarkdownTableAlignment],
        rows: [[[NativeMarkdownInlineSegment]]],
        isActiveFindBlock: Bool
    ) -> some View {
        let prefix = NotesPlatform.accessibilityPrefix
        let maxColWidth: CGFloat = NotesPlatform.isMac ? 260 : 220
        let minColWidth: CGFloat = NotesPlatform.isMac ? 100 : 96
        let columnCount = max(headers.count, rows.map(\.count).max() ?? 0)
        let columnWidths: [CGFloat] = (0..<columnCount).map { col in
            var maxChars = col < headers.count ? plainTextLength(headers[col]) : 0
            for row in rows where col < row.count {
                maxChars = max(maxChars, plainTextLength(row[col]))
            }
            return min(maxColWidth, max(minColWidth, CGFloat(maxChars) * 8.1 + 28))
        }
        let totalWidth = columnWidths.reduce(0, +)
        let radius = NotesPlatform.cardCornerRadius

        return ScrollView(.horizontal, showsIndicators: true) {
            VStack(alignment: .leading, spacing: 0) {
                HStack(alignment: .top, spacing: 0) {
                    ForEach(Array(headers.enumerated()), id: \.offset) { col, cellSegments in
                        let colWidth = col < columnWidths.count ? columnWidths[col] : 112
                        renderInlineSegments(
                            cellSegments,
                            font: .caption.weight(.bold),
                            baseColor: NotesPlatformColor.text,
                            isActiveFindBlock: isActiveFindBlock
                        )
                        .frame(
                            width: max(40, colWidth - 20),
                            alignment: frameAlignment(for: col < alignments.count ? alignments[col] : .leading)
                        )
                        .fixedSize(horizontal: false, vertical: true)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 8)
                    }
                }
                .frame(width: totalWidth, alignment: .leading)
                .background(NotesPlatformColor.elevated)

                Divider()

                ForEach(Array(rows.enumerated()), id: \.offset) { rowIdx, row in
                    HStack(alignment: .top, spacing: 0) {
                        ForEach(Array(row.enumerated()), id: \.offset) { col, cellSegments in
                            let colWidth = col < columnWidths.count ? columnWidths[col] : 112
                            renderInlineSegments(
                                cellSegments,
                                font: NotesPlatform.isMac ? .callout : .footnote,
                                baseColor: NotesPlatformColor.text,
                                isActiveFindBlock: isActiveFindBlock
                            )
                            .frame(
                                width: max(40, colWidth - 20),
                                alignment: frameAlignment(for: col < alignments.count ? alignments[col] : .leading)
                            )
                            .fixedSize(horizontal: false, vertical: true)
                            .padding(.horizontal, 10)
                            .padding(.vertical, NotesPlatform.isMac ? 7 : 8)
                        }
                    }
                    .frame(width: totalWidth, alignment: .leading)
                    .background(
                        rowIdx.isMultiple(of: 2)
                            ? NotesPlatformColor.background
                            : NotesPlatformColor.elevated.opacity(0.45)
                    )

                    if rowIdx + 1 < rows.count {
                        Divider()
                    }
                }
            }
            .frame(width: totalWidth, alignment: .leading)
            .fixedSize(horizontal: false, vertical: true)
            .clipShape(RoundedRectangle(cornerRadius: radius, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: radius, style: .continuous)
                    .stroke(NotesPlatformColor.border, lineWidth: 1)
            )
            .padding(.bottom, 2)
        }
        .fixedSize(horizontal: false, vertical: true)
        .accessibilityIdentifier("\(prefix).table")
    }

    private func plainTextLength(_ segments: [NativeMarkdownInlineSegment]) -> Int {
        segments.reduce(0) { acc, seg in
            switch seg {
            case .text(let raw): return acc + raw.count
            case .wikilink(_, let display, _, _, _): return acc + display.count
            case .tag(let tag): return acc + tag.count + 1
            }
        }
    }

    private func frameAlignment(for alignment: NativeMarkdownTableAlignment) -> Alignment {
        switch alignment {
        case .leading: return .leading
        case .center: return .center
        case .trailing: return .trailing
        }
    }

    // MARK: - Foldable Obsidian Callout Card

    private func calloutView(
        kind: String,
        title: String,
        foldable: Bool,
        initiallyCollapsed: Bool,
        bodyLines: [String],
        blockIndex: Int,
        isActiveFindBlock: Bool
    ) -> some View {
        let style = calloutStyle(for: kind)
        let isCollapsed: Bool = {
            if initializedCalloutIndices.contains(blockIndex) {
                return collapsedCalloutIndices.contains(blockIndex)
            }
            return initiallyCollapsed
        }()

        return VStack(alignment: .leading, spacing: 6) {
            Button {
                guard foldable else { return }
                NotesPlatform.triggerHaptic(.light, isLocked: isLocked)
                if !initializedCalloutIndices.contains(blockIndex) {
                    initializedCalloutIndices.insert(blockIndex)
                    if !initiallyCollapsed {
                        collapsedCalloutIndices.insert(blockIndex)
                    } else {
                        collapsedCalloutIndices.remove(blockIndex)
                    }
                } else if collapsedCalloutIndices.contains(blockIndex) {
                    collapsedCalloutIndices.remove(blockIndex)
                } else {
                    collapsedCalloutIndices.insert(blockIndex)
                }
            } label: {
                HStack(spacing: 7) {
                    Image(systemName: style.icon)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(style.tint)
                    Text(applyFindHighlight(to: AttributedString(title), isActiveFindBlock: isActiveFindBlock))
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(NotesPlatformColor.text)
                    Spacer()
                    if foldable {
                        Image(systemName: isCollapsed ? "chevron.right" : "chevron.down")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(NotesPlatformColor.textDim)
                    }
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if !isCollapsed && !bodyLines.isEmpty {
                let joined = bodyLines.joined(separator: "\n")
                renderRichFlowSegments(
                    NativeNoteMarkdownParser.parseInlineSegments(joined),
                    font: NotesPlatform.isMac ? .callout : .subheadline,
                    baseColor: NotesPlatformColor.text,
                    isActiveFindBlock: isActiveFindBlock,
                    blockSlot: "callout\(blockIndex)"
                )
            }
        }
        .padding(NotesPlatform.isMac ? 11 : 12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(style.tint.opacity(0.08), in: RoundedRectangle(cornerRadius: 11, style: .continuous))
        .overlay(alignment: .leading) {
            RoundedRectangle(cornerRadius: 2)
                .fill(style.tint)
                .frame(width: 3.5)
                .padding(.vertical, 6)
                .padding(.leading, 4)
        }
        .overlay(
            RoundedRectangle(cornerRadius: 11, style: .continuous)
                .stroke(style.tint.opacity(0.24), lineWidth: 1)
        )
    }

    private func calloutStyle(for kind: String) -> (icon: String, tint: Color) {
        switch kind.lowercased() {
        case "tip", "hint", "success", "check", "done":
            return ("lightbulb.fill", NotesPlatformColor.ok)
        case "warning", "caution", "attention":
            return ("exclamationmark.triangle.fill", NotesPlatformColor.warn)
        case "danger", "error", "fail", "bug":
            return ("xmark.octagon.fill", NotesPlatformColor.danger)
        case "important", "abstract", "summary", "tldr":
            return ("sparkles", Color.purple)
        case "question", "help", "faq":
            return ("questionmark.circle.fill", NotesPlatformColor.warn)
        case "quote", "cite":
            return ("quote.opening", NotesPlatformColor.textDim)
        default:
            return ("info.circle.fill", NotesPlatformColor.accent)
        }
    }

    private func headingFont(for level: Int) -> Font {
        if NotesPlatform.isMac {
            switch level {
            case 1: return .title.weight(.bold)
            case 2: return .title2.weight(.bold)
            case 3: return .title3.weight(.semibold)
            case 4: return .headline.weight(.semibold)
            default: return .subheadline.weight(.bold)
            }
        }
        switch level {
        case 1: return .title2.weight(.bold)
        case 2: return .title3.weight(.bold)
        case 3: return .headline.weight(.semibold)
        case 4: return .subheadline.weight(.semibold)
        default: return .footnote.weight(.bold)
        }
    }
}

// MARK: - Inline KaTeX Math + Markdown Segments Renderer (Reuses MacSandboxedRichRenderer)

private struct SharedNoteInlineMathTextView: View {
    let segments: [NativeMarkdownInlineSegment]
    let font: Font
    let baseColor: Color
    let strikethrough: Bool
    let italic: Bool
    let findQuery: String
    let isActiveFindBlock: Bool
    let isLocked: Bool
    let onCopySource: (String, String) -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast

    @State private var renderedByKey: [String: MacSandboxedRichRenderer.RenderedSnapshot] = [:]

    private var isDark: Bool { colorScheme == .dark }
    private var isIncreaseContrast: Bool { colorSchemeContrast == .increased }

    private enum ExpandedToken {
        case text(String)
        case math(tex: String, displayMode: Bool, raw: String)
        case wikilink(display: String)
        case tag(String)
    }

    private var expandedTokens: [ExpandedToken] {
        var out: [ExpandedToken] = []
        for seg in segments {
            switch seg {
            case .text(let raw):
                for tok in NativeChatMathParser.splitInlineMath(raw) {
                    switch tok {
                    case .text(let t): out.append(.text(t))
                    case .math(let tex, let display, let r): out.append(.math(tex: tex, displayMode: display, raw: r))
                    }
                }
            case .wikilink(_, let display, _, _, _):
                out.append(.wikilink(display: display))
            case .tag(let tag):
                out.append(.tag(tag))
            }
        }
        return out
    }

    private var mathItems: [(key: String, tex: String, displayMode: Bool)] {
        var items: [(String, String, Bool)] = []
        var seen: Set<String> = []
        for tok in expandedTokens {
            if case .math(let tex, let displayMode, _) = tok {
                let key = "\(displayMode ? "b" : "i"):\(tex)"
                if seen.insert(key).inserted {
                    items.append((key, tex, displayMode))
                }
            }
        }
        return items
    }

    private var shouldAttemptRender: Bool {
        !isLocked && MacSandboxedRichRenderer.shared.hasBundledKaTeXAssets
    }

    var body: some View {
        composedText
            .font(font)
            .lineSpacing(4.0)
            .fixedSize(horizontal: false, vertical: true)
            .textSelection(.enabled)
            .contextMenu {
                if let first = mathItems.first {
                    Button("Copy LaTeX source") {
                        onCopySource(first.tex, "Copied LaTeX source")
                    }
                }
            }
            .task(id: "\(mathItems.map(\.key).joined(separator: "|")):\(isDark):\(isIncreaseContrast):\(shouldAttemptRender)") {
                guard shouldAttemptRender, !mathItems.isEmpty else {
                    renderedByKey.removeAll()
                    return
                }
                var updated: [String: MacSandboxedRichRenderer.RenderedSnapshot] = [:]
                for item in mathItems {
                    guard NativeChatMermaidDetector.shouldRenderMath(
                        tex: item.tex,
                        isStreaming: false,
                        isLocked: isLocked
                    ) else {
                        continue
                    }
                    let kind: NativeRichRenderKind = item.displayMode ? .mathBlock : .mathInline
                    if let hit = MacSandboxedRichRenderer.shared.cachedSnapshot(
                        kind: kind,
                        source: item.tex,
                        isDark: isDark,
                        isIncreaseContrast: isIncreaseContrast,
                        maxWidth: 640
                    ) {
                        updated[item.key] = hit
                    } else if let rendered = await MacSandboxedRichRenderer.shared.renderMath(
                        tex: item.tex,
                        displayMode: item.displayMode,
                        isDark: isDark,
                        isIncreaseContrast: isIncreaseContrast,
                        maxWidth: 640,
                        isLockedProvider: { isLocked }
                    ) {
                        guard !Task.isCancelled else { return }
                        updated[item.key] = rendered
                    }
                }
                guard !Task.isCancelled else { return }
                renderedByKey = updated
            }
    }

    private var composedText: Text {
        expandedTokens.reduce(Text("")) { partial, token in
            switch token {
            case .text(let segment):
                var part = (try? AttributedString(
                    markdown: segment,
                    options: AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace)
                )) ?? AttributedString(segment)
                part.foregroundColor = baseColor
                if strikethrough { part.strikethroughStyle = .single }
                if italic { part.inlinePresentationIntent = .emphasized }
                let highlighted = SharedNoteMarkdownView.highlightFindMatches(
                    in: part,
                    query: findQuery,
                    isActiveBlock: isActiveFindBlock
                )
                return partial + Text(highlighted)

            case .math(let tex, let displayMode, let raw):
                let key = "\(displayMode ? "b" : "i"):\(tex)"
                if let snap = renderedByKey[key] {
                    return partial + Text(Image(chatPlatformImage: snap.image)).baselineOffset(-snap.descent)
                }
                var fallback = Text(verbatim: raw)
                    .font(.system(size: NotesPlatform.codeFontSize, design: .monospaced))
                    .foregroundStyle(baseColor)
                if italic { fallback = fallback.italic() }
                if strikethrough { fallback = fallback.strikethrough(true, color: baseColor) }
                return partial + fallback

            case .wikilink(let display):
                var part = AttributedString(display)
                part.foregroundColor = NotesPlatformColor.accent
                part.underlineStyle = .single
                let highlighted = SharedNoteMarkdownView.highlightFindMatches(
                    in: part,
                    query: findQuery,
                    isActiveBlock: isActiveFindBlock
                )
                return partial + Text(highlighted)

            case .tag(let tag):
                var part = AttributedString("#\(tag)")
                part.foregroundColor = NotesPlatformColor.accent.opacity(0.85)
                let highlighted = SharedNoteMarkdownView.highlightFindMatches(
                    in: part,
                    query: findQuery,
                    isActiveBlock: isActiveFindBlock
                )
                return partial + Text(highlighted)
            }
        }
    }
}
