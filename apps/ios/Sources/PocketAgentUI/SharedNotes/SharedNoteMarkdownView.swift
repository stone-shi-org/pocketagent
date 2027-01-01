import Foundation
import PocketAgentCore
import SwiftUI

// MARK: - Shared Native Markdown Reader (iOS / iPadOS / macOS, PA-456)

/// Cross-platform rich SwiftUI Markdown renderer powering iOS/iPadOS `NativeNoteReaderView`,
/// `OfflineReaderView`, `NativeFlashcardStudyView`, and macOS `MacNoteReaderView`,
/// `MacNoteEditorView` split preview, `MacOfflineReaderView`, and `MacFlashcardStudyView`.
///
/// Renders:
/// - Headings with deterministic anchor slugs (`ScrollViewReader` wikilink jumps)
/// - GFM pipe tables with column alignment and horizontal scrolling
/// - Dark `#0b0e13` syntax-tinted code cards reusing `CodeReaderSyntaxHighlighter` + 1-tap Copy
/// - Foldable Obsidian callouts (`> [!note|tip|warning|danger|important|question|quote|...]`)
/// - Clickable `[[wikilinks]]` / `![[embeds]]` and `#tag` chips
/// - Live tappable `- [ ]` / `- [x]` checkboxes wired to `POST .../tasks/toggle`
public struct SharedNoteMarkdownView: View {
    public let markdown: String
    public let inFlightCheckboxLines: Set<Int>
    public let isInteractiveCheckboxesEnabled: Bool
    public let isLocked: Bool
    public let highlightedLine: Int?
    public let onToggleCheckbox: ((Int) -> Void)?
    public let onTapWikilink: ((String) -> Void)?
    public let onTapTag: ((String) -> Void)?

    @State private var collapsedCalloutIndices: Set<Int> = []
    @State private var initializedCalloutIndices: Set<Int> = []
    @State private var copiedCodeBlockIndex: Int?

    public init(
        markdown: String,
        inFlightCheckboxLines: Set<Int> = [],
        isInteractiveCheckboxesEnabled: Bool = true,
        isLocked: Bool = false,
        highlightedLine: Int? = nil,
        onToggleCheckbox: ((Int) -> Void)? = nil,
        onTapWikilink: ((String) -> Void)? = nil,
        onTapTag: ((String) -> Void)? = nil
    ) {
        self.markdown = markdown
        self.inFlightCheckboxLines = inFlightCheckboxLines
        self.isInteractiveCheckboxesEnabled = isInteractiveCheckboxesEnabled
        self.isLocked = isLocked
        self.highlightedLine = highlightedLine
        self.onToggleCheckbox = onToggleCheckbox
        self.onTapWikilink = onTapWikilink
        self.onTapTag = onTapTag
    }

    public var body: some View {
        let parsed = NativeNoteMarkdownParser.parse(markdown)
        let highlightedBlockIndex = highlightedLine.flatMap { parsed.blockIndex(forLine: $0) }
        VStack(alignment: .leading, spacing: 11) {
            ForEach(Array(parsed.blocks.enumerated()), id: \.offset) { idx, block in
                let isHighlighted = highlightedBlockIndex == idx
                renderBlock(block, blockIndex: idx)
                    .padding(.vertical, isHighlighted ? 4 : 0)
                    .padding(.horizontal, isHighlighted ? 6 : 0)
                    .background(
                        isHighlighted
                            ? NotesPlatformColor.accent.opacity(0.11)
                            : Color.clear,
                        in: RoundedRectangle(cornerRadius: 7, style: .continuous)
                    )
                    .id("note-block-\(idx)")
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .onChange(of: isLocked) { _, locked in
            if locked {
                collapsedCalloutIndices.removeAll()
                initializedCalloutIndices.removeAll()
                copiedCodeBlockIndex = nil
            }
        }
    }

    @ViewBuilder
    private func renderBlock(_ block: NativeNoteMarkdownBlock, blockIndex: Int) -> some View {
        switch block {
        case .heading(let level, let text, let anchorSlug):
            inlineMarkdownText(text)
                .font(headingFont(for: level))
                .foregroundStyle(NotesPlatformColor.text)
                .textSelection(.enabled)
                .padding(.top, level <= 2 ? 8 : 3)
                .id(anchorSlug)

        case .paragraph(let segments):
            renderInlineSegments(segments, font: .body, baseColor: NotesPlatformColor.text)

        case .codeBlock(let language, let code):
            codeCard(language: language, code: code, blockIndex: blockIndex)

        case .table(let headers, let alignments, let rows):
            tableView(headers: headers, alignments: alignments, rows: rows)

        case .callout(let kind, let title, let foldable, let initiallyCollapsed, let bodyLines):
            calloutView(
                kind: kind,
                title: title,
                foldable: foldable,
                initiallyCollapsed: initiallyCollapsed,
                bodyLines: bodyLines,
                blockIndex: blockIndex
            )

        case .blockquote(let segments):
            HStack(alignment: .top, spacing: 10) {
                RoundedRectangle(cornerRadius: 2)
                    .fill(NotesPlatformColor.accent.opacity(0.65))
                    .frame(width: 3)
                renderInlineSegments(segments, font: .body, baseColor: NotesPlatformColor.textDim, italic: true)
            }
            .padding(.vertical, 2)

        case .checklistItem(let line, _, let checked, let segments, let indentLevel):
            checklistRow(
                line: line,
                checked: checked,
                segments: segments,
                indentLevel: indentLevel
            )

        case .bulletItem(let segments, let indentLevel):
            HStack(alignment: .top, spacing: 8) {
                Text("•")
                    .font(.body.weight(.bold))
                    .foregroundStyle(NotesPlatformColor.accent)
                renderInlineSegments(segments, font: .body, baseColor: NotesPlatformColor.text)
            }
            .padding(.leading, CGFloat(indentLevel) * 16)

        case .numberedItem(let number, let segments, let indentLevel):
            HStack(alignment: .top, spacing: 8) {
                Text("\(number).")
                    .font(.body.monospacedDigit().weight(.semibold))
                    .foregroundStyle(NotesPlatformColor.accent)
                    .frame(minWidth: NotesPlatform.isMac ? 22 : 20, alignment: .trailing)
                renderInlineSegments(segments, font: .body, baseColor: NotesPlatformColor.text)
            }
            .padding(.leading, CGFloat(indentLevel) * 16)

        case .divider:
            Divider().padding(.vertical, 4)
        }
    }

    // MARK: - Inline Segments with Clickable Wikilinks & #Tags

    @ViewBuilder
    private func renderInlineSegments(
        _ segments: [NativeMarkdownInlineSegment],
        font: Font,
        baseColor: Color,
        strikethrough: Bool = false,
        italic: Bool = false
    ) -> some View {
        let hasInteractiveTokens = segments.contains { seg in
            switch seg {
            case .wikilink, .tag: return true
            case .text: return false
            }
        }

        if !hasInteractiveTokens {
            let joined = segments.compactMap { seg -> String? in
                if case .text(let s) = seg { return s }
                return nil
            }.joined()
            styledMarkdownText(joined, font: font, color: baseColor, strikethrough: strikethrough, italic: italic)
                .fixedSize(horizontal: false, vertical: true)
                .textSelection(.enabled)
        } else {
            let inlineText = combinedAttributedText(
                from: segments,
                baseColor: baseColor,
                strikethrough: strikethrough,
                italic: italic
            )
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

            VStack(alignment: .leading, spacing: NotesPlatform.isMac ? 5 : 6) {
                Text(inlineText)
                    .font(font)
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)

                if (!wikilinks.isEmpty && onTapWikilink != nil) || (!tags.isEmpty && onTapTag != nil) {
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

    private func styledMarkdownText(
        _ raw: String,
        font: Font,
        color: Color,
        strikethrough: Bool,
        italic: Bool
    ) -> Text {
        let base = inlineMarkdownText(raw)
            .font(font)
            .foregroundStyle(color)
        if strikethrough && italic {
            return base.strikethrough(true, color: color).italic()
        } else if strikethrough {
            return base.strikethrough(true, color: color)
        } else if italic {
            return base.italic()
        }
        return base
    }

    private func inlineMarkdownText(_ raw: String) -> Text {
        if let attributed = try? AttributedString(
            markdown: raw,
            options: AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        ) {
            return Text(attributed)
        }
        return Text(raw)
    }

    // MARK: - Live Tappable Checkbox

    private func checklistRow(
        line: Int,
        checked: Bool,
        segments: [NativeMarkdownInlineSegment],
        indentLevel: Int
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
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(!isInteractiveCheckboxesEnabled || isLocked || isBusy || onToggleCheckbox == nil)
            .accessibilityLabel("Task line \(line)")
            .accessibilityValue(checked ? "Checked" : "Unchecked")
            .accessibilityIdentifier("\(prefix).checkbox.\(line)")

            renderInlineSegments(
                segments,
                font: .body,
                baseColor: checked ? NotesPlatformColor.textDim : NotesPlatformColor.text,
                strikethrough: checked
            )
            .padding(.top, NotesPlatform.isMac ? 0 : 1)
        }
        .padding(.leading, CGFloat(indentLevel) * 16)
    }

    // MARK: - Dark Syntax-Tinted Code Card (Reuses CodeReaderSyntaxHighlighter)

    private func codeCard(language: String?, code: String, blockIndex: Int) -> some View {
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
                Text(syntaxTintedCode(code, language: language))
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
        rows: [[[NativeMarkdownInlineSegment]]]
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
                        renderInlineSegments(cellSegments, font: .caption.weight(.bold), baseColor: NotesPlatformColor.text)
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
                                baseColor: NotesPlatformColor.text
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
        blockIndex: Int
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
                    Text(title)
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
                renderInlineSegments(
                    NativeNoteMarkdownParser.parseInlineSegments(joined),
                    font: NotesPlatform.isMac ? .callout : .subheadline,
                    baseColor: NotesPlatformColor.text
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
