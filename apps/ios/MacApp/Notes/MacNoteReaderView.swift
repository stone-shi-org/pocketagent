#if os(macOS)
import AppKit
import Foundation
import PocketAgentCore
import SwiftUI

// MARK: - Shared Native macOS Markdown Renderer

/// Rich SwiftUI Markdown renderer shared by `MacNoteReaderView` and `MacNoteEditorView`'s
/// optional side-by-side preview (`PA-422`, mirrors iOS `PA-396` `NativeNoteMarkdownView`).
///
/// Renders:
/// - Headings with deterministic anchor slugs (`ScrollViewReader` wikilink jumps)
/// - GFM pipe tables with column alignment and horizontal scrolling
/// - Dark `#0b0e13` syntax-tinted code cards reusing `CodeReaderSyntaxHighlighter` + 1-click Copy
/// - Foldable Obsidian callouts (`> [!note|tip|warning|danger|important|question|quote|...]`)
/// - Clickable `[[wikilinks]]` / `![[embeds]]` and `#tag` chips
/// - Live tappable `- [ ]` / `- [x]` checkboxes wired to `POST .../tasks/toggle`
public struct MacNoteMarkdownView: View {
    public let markdown: String
    public let inFlightCheckboxLines: Set<Int>
    public let isInteractiveCheckboxesEnabled: Bool
    public let isLocked: Bool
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
        onToggleCheckbox: ((Int) -> Void)? = nil,
        onTapWikilink: ((String) -> Void)? = nil,
        onTapTag: ((String) -> Void)? = nil
    ) {
        self.markdown = markdown
        self.inFlightCheckboxLines = inFlightCheckboxLines
        self.isInteractiveCheckboxesEnabled = isInteractiveCheckboxesEnabled
        self.isLocked = isLocked
        self.onToggleCheckbox = onToggleCheckbox
        self.onTapWikilink = onTapWikilink
        self.onTapTag = onTapTag
    }

    public var body: some View {
        let parsed = NativeNoteMarkdownParser.parse(markdown)
        VStack(alignment: .leading, spacing: 11) {
            ForEach(Array(parsed.blocks.enumerated()), id: \.offset) { idx, block in
                renderBlock(block, blockIndex: idx)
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
                .foregroundStyle(.primary)
                .textSelection(.enabled)
                .padding(.top, level <= 2 ? 8 : 3)
                .id(anchorSlug)

        case .paragraph(let segments):
            renderInlineSegments(segments, font: .body, baseColor: .primary)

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
                    .fill(Color.accentColor.opacity(0.65))
                    .frame(width: 3)
                renderInlineSegments(segments, font: .body, baseColor: .secondary, italic: true)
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
                    .foregroundStyle(Color.accentColor)
                renderInlineSegments(segments, font: .body, baseColor: .primary)
            }
            .padding(.leading, CGFloat(indentLevel) * 16)

        case .numberedItem(let number, let segments, let indentLevel):
            HStack(alignment: .top, spacing: 8) {
                Text("\(number).")
                    .font(.body.monospacedDigit().weight(.semibold))
                    .foregroundStyle(Color.accentColor)
                    .frame(minWidth: 22, alignment: .trailing)
                renderInlineSegments(segments, font: .body, baseColor: .primary)
            }
            .padding(.leading, CGFloat(indentLevel) * 16)

        case .divider:
            Divider().padding(.vertical, 4)
        }
    }

    // MARK: - Inline Segments, Wikilinks & Tags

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

            VStack(alignment: .leading, spacing: 5) {
                Text(inlineText)
                    .font(font)
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)

                if (!wikilinks.isEmpty && onTapWikilink != nil) || (!tags.isEmpty && onTapTag != nil) {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 6) {
                            if let onTapWikilink {
                                ForEach(Array(wikilinks.enumerated()), id: \.offset) { _, link in
                                    Button {
                                        guard !isLocked else { return }
                                        onTapWikilink(link.rawInner)
                                    } label: {
                                        HStack(spacing: 4) {
                                            Image(systemName: link.isEmbed ? "doc.on.doc" : "link")
                                                .font(.caption2.weight(.semibold))
                                            Text(link.displayText)
                                                .font(.caption.weight(.medium))
                                                .lineLimit(1)
                                        }
                                        .foregroundStyle(Color.accentColor)
                                        .padding(.horizontal, 8)
                                        .padding(.vertical, 3)
                                        .background(Color.accentColor.opacity(0.12), in: Capsule())
                                    }
                                    .buttonStyle(.plain)
                                    .help("Open \(link.displayText)")
                                    .accessibilityIdentifier("macNotes.wikilink.\(link.displayText)")
                                }
                            }

                            if let onTapTag {
                                ForEach(Array(tags.enumerated()), id: \.offset) { _, tag in
                                    Button {
                                        guard !isLocked else { return }
                                        onTapTag(tag)
                                    } label: {
                                        Text("#\(tag)")
                                            .font(.caption2.weight(.semibold))
                                            .foregroundStyle(.secondary)
                                            .padding(.horizontal, 7)
                                            .padding(.vertical, 2)
                                            .background(Color.secondary.opacity(0.12), in: Capsule())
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
                part.foregroundColor = .accentColor
                part.underlineStyle = .single
                result.append(part)

            case .tag(let tag):
                var part = AttributedString("#\(tag)")
                part.foregroundColor = Color.accentColor.opacity(0.85)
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
        return HStack(alignment: .top, spacing: 8) {
            Button {
                guard isInteractiveCheckboxesEnabled, !isLocked, !isBusy else { return }
                onToggleCheckbox?(line)
            } label: {
                Group {
                    if isBusy {
                        ProgressView()
                            .controlSize(.mini)
                            .frame(width: 18, height: 18)
                    } else {
                        Image(systemName: checked ? "checkmark.square.fill" : "square")
                            .font(.system(size: 16, weight: .semibold))
                            .foregroundStyle(checked ? Color.green : Color.secondary)
                            .frame(width: 18, height: 18)
                    }
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(!isInteractiveCheckboxesEnabled || isLocked || isBusy || onToggleCheckbox == nil)
            .accessibilityLabel("Task line \(line)")
            .accessibilityValue(checked ? "Checked" : "Unchecked")
            .accessibilityIdentifier("macNotes.checkbox.\(line)")

            renderInlineSegments(
                segments,
                font: .body,
                baseColor: checked ? .secondary : .primary,
                strikethrough: checked
            )
        }
        .padding(.leading, CGFloat(indentLevel) * 16)
    }

    // MARK: - Dark Syntax-Tinted Code Card (Reuses CodeReaderSyntaxHighlighter)

    private func codeCard(language: String?, code: String, blockIndex: Int) -> some View {
        let consoleBg = Color(red: 0x0B / 255.0, green: 0x0E / 255.0, blue: 0x13 / 255.0)
        let isCopied = copiedCodeBlockIndex == blockIndex

        return VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                Text((language?.isEmpty == false) ? language! : "code")
                    .font(.caption2.monospaced().weight(.semibold))
                    .foregroundStyle(Color.white.opacity(0.68))
                Spacer()
                Button {
                    guard !isLocked else { return }
                    NSPasteboard.general.clearContents()
                    NSPasteboard.general.setString(code, forType: .string)
                    copiedCodeBlockIndex = blockIndex
                    Task { @MainActor in
                        try? await Task.sleep(for: .milliseconds(1400))
                        if copiedCodeBlockIndex == blockIndex {
                            copiedCodeBlockIndex = nil
                        }
                    }
                } label: {
                    Label(isCopied ? "Copied" : "Copy", systemImage: isCopied ? "checkmark" : "doc.on.doc")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(isCopied ? Color.green : Color.white.opacity(0.85))
                }
                .buttonStyle(.plain)
                .help("Copy code block")
                .accessibilityIdentifier("macNotes.copyCode.\(blockIndex)")
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 6)
            .background(Color.white.opacity(0.06))

            ScrollView(.horizontal, showsIndicators: true) {
                Text(syntaxTintedCode(code, language: language))
                    .font(.system(size: 12.5, design: .monospaced))
                    .textSelection(.enabled)
                    .padding(12)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(consoleBg, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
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
        let columnCount = max(headers.count, rows.map(\.count).max() ?? 0)
        let columnWidths: [CGFloat] = (0..<columnCount).map { col in
            var maxChars = col < headers.count ? plainTextLength(headers[col]) : 0
            for row in rows where col < row.count {
                maxChars = max(maxChars, plainTextLength(row[col]))
            }
            return min(260, max(100, CGFloat(maxChars) * 8.0 + 28))
        }
        let totalWidth = columnWidths.reduce(0, +)

        return ScrollView(.horizontal, showsIndicators: true) {
            VStack(alignment: .leading, spacing: 0) {
                HStack(alignment: .top, spacing: 0) {
                    ForEach(Array(headers.enumerated()), id: \.offset) { col, cellSegments in
                        let colWidth = col < columnWidths.count ? columnWidths[col] : 120
                        renderInlineSegments(cellSegments, font: .caption.weight(.bold), baseColor: .primary)
                            .frame(
                                width: max(48, colWidth - 20),
                                alignment: frameAlignment(for: col < alignments.count ? alignments[col] : .leading)
                            )
                            .fixedSize(horizontal: false, vertical: true)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 8)
                    }
                }
                .frame(width: totalWidth, alignment: .leading)
                .background(Color(nsColor: .controlBackgroundColor))

                Divider()

                ForEach(Array(rows.enumerated()), id: \.offset) { rowIdx, row in
                    HStack(alignment: .top, spacing: 0) {
                        ForEach(Array(row.enumerated()), id: \.offset) { col, cellSegments in
                            let colWidth = col < columnWidths.count ? columnWidths[col] : 120
                            renderInlineSegments(cellSegments, font: .callout, baseColor: .primary)
                                .frame(
                                    width: max(48, colWidth - 20),
                                    alignment: frameAlignment(for: col < alignments.count ? alignments[col] : .leading)
                                )
                                .fixedSize(horizontal: false, vertical: true)
                                .padding(.horizontal, 10)
                                .padding(.vertical, 7)
                        }
                    }
                    .frame(width: totalWidth, alignment: .leading)
                    .background(
                        rowIdx.isMultiple(of: 2)
                            ? Color(nsColor: .textBackgroundColor)
                            : Color(nsColor: .controlBackgroundColor).opacity(0.45)
                    )

                    if rowIdx + 1 < rows.count {
                        Divider()
                    }
                }
            }
            .frame(width: totalWidth, alignment: .leading)
            .fixedSize(horizontal: false, vertical: true)
            .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .stroke(Color(nsColor: .separatorColor), lineWidth: 1)
            )
            .padding(.bottom, 2)
        }
        .fixedSize(horizontal: false, vertical: true)
        .accessibilityIdentifier("macNotes.table")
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
                    Spacer()
                    if foldable {
                        Image(systemName: isCollapsed ? "chevron.right" : "chevron.down")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(.secondary)
                    }
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if !isCollapsed && !bodyLines.isEmpty {
                let joined = bodyLines.joined(separator: "\n")
                renderInlineSegments(
                    NativeNoteMarkdownParser.parseInlineSegments(joined),
                    font: .callout,
                    baseColor: .primary
                )
            }
        }
        .padding(11)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(style.tint.opacity(0.08), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(alignment: .leading) {
            RoundedRectangle(cornerRadius: 2)
                .fill(style.tint)
                .frame(width: 3)
                .padding(.vertical, 6)
                .padding(.leading, 4)
        }
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .stroke(style.tint.opacity(0.24), lineWidth: 1)
        )
    }

    private func calloutStyle(for kind: String) -> (icon: String, tint: Color) {
        switch kind.lowercased() {
        case "tip", "hint", "success", "check", "done":
            return ("lightbulb.fill", .green)
        case "warning", "caution", "attention":
            return ("exclamationmark.triangle.fill", .orange)
        case "danger", "error", "fail", "bug":
            return ("xmark.octagon.fill", .red)
        case "important", "abstract", "summary", "tldr":
            return ("sparkles", .purple)
        case "question", "help", "faq":
            return ("questionmark.circle.fill", .orange)
        case "quote", "cite":
            return ("quote.opening", .secondary)
        default:
            return ("info.circle.fill", .accentColor)
        }
    }

    private func headingFont(for level: Int) -> Font {
        switch level {
        case 1: return .title.weight(.bold)
        case 2: return .title2.weight(.bold)
        case 3: return .title3.weight(.semibold)
        case 4: return .headline.weight(.semibold)
        default: return .subheadline.weight(.bold)
        }
    }
}

// MARK: - Full Native macOS Note Reader View

/// Native macOS Markdown note reader (`PA-422`, mirrors iOS `PA-396` `NativeNoteReaderView`).
///
/// Combines `MacNoteMarkdownView`, inline `MacNoteEditorView` toggle (`⌘E`), collapsible
/// `MacNoteAnnotationsPanel` (`⌘⇧A`), live `- [ ]` checkbox toggling with `baseVersion`
/// 409 conflict reload, Obsidian wikilink resolution + history back (`⌘[`), Quick Append
/// bar (text, on-device dictation, voice memo, plus 1-click Quick Capture panel), and
/// 1-click Full Web / Ink / Excalidraw handoff.
public struct MacNoteReaderView: View {
    @ObservedObject var appState: MacAppState
    @ObservedObject var notesStore: NativeNotesBrowserStore
    @ObservedObject var editorStore: NativeNoteEditorStore
    @ObservedObject var annotationsStore: NativeAnnotationsStore
    @ObservedObject var bridgeController: MacShellWindowBridgeController
    @ObservedObject private var summaryManager = MacOnDeviceSummaryManager.shared
    @StateObject private var dictation = MacSpeechDictationController()
    @StateObject private var voiceRecorder: MacVoiceMemoRecorder

    public let profile: ServerProfile
    public let isOnline: Bool
    public let isEmbeddedInShell: Bool
    public let initialScrollState: MacTabScrollState?
    public let onScrollStateChanged: ((MacTabScrollState) -> Void)?
    public let onOpenFullEditor: (String) -> Void
    public let onOpenInNewWindow: ((String) -> Void)?
    public let onShareRouteQR: ((RouteHandoffQRPayload, String, HostColorBadgeInfo?) -> Void)?
    public let onTapTag: ((String) -> Void)?
    public let onAskVaultAI: ((String, String, String?) -> Void)?
    public let onStartFlashcardStudy: (() -> Void)?

    @State private var showAnnotationsPanel: Bool = false
    @State private var dictationBaseText: String = ""
    @State private var pendingQuickEditDocument: NativeNoteDocument?
    @State private var showOnDeviceSummary: Bool = false

    public init(
        appState: MacAppState,
        notesStore: NativeNotesBrowserStore,
        editorStore: NativeNoteEditorStore,
        annotationsStore: NativeAnnotationsStore,
        bridgeController: MacShellWindowBridgeController,
        profile: ServerProfile,
        isOnline: Bool,
        isEmbeddedInShell: Bool = false,
        initialScrollState: MacTabScrollState? = nil,
        onScrollStateChanged: ((MacTabScrollState) -> Void)? = nil,
        onOpenFullEditor: @escaping (String) -> Void,
        onOpenInNewWindow: ((String) -> Void)? = nil,
        onShareRouteQR: ((RouteHandoffQRPayload, String, HostColorBadgeInfo?) -> Void)? = nil,
        onTapTag: ((String) -> Void)? = nil,
        onAskVaultAI: ((String, String, String?) -> Void)? = nil,
        onStartFlashcardStudy: (() -> Void)? = nil
    ) {
        self.appState = appState
        self.notesStore = notesStore
        self.editorStore = editorStore
        self.annotationsStore = annotationsStore
        self.bridgeController = bridgeController
        self._voiceRecorder = StateObject(
            wrappedValue: MacVoiceMemoRecorder(stagingStore: appState.voiceMemoStagingStore)
        )
        self.profile = profile
        self.isOnline = isOnline
        self.isEmbeddedInShell = isEmbeddedInShell
        self.initialScrollState = initialScrollState
        self.onScrollStateChanged = onScrollStateChanged
        self.onOpenFullEditor = onOpenFullEditor
        self.onOpenInNewWindow = onOpenInNewWindow
        self.onShareRouteQR = onShareRouteQR
        self.onTapTag = onTapTag
        self.onAskVaultAI = onAskVaultAI
        self.onStartFlashcardStudy = onStartFlashcardStudy
    }

    private var resolvedColorBadge: HostColorBadgeInfo? {
        HostColorTagResolver.resolveBadge(
            for: profile,
            hostID: notesStore.activeVault?.hostID
        )
    }

    // Split so the Swift type checker can solve each modifier chain; application order is unchanged.
    private var readerStateObservers: some View {
        VStack(spacing: 0) {
            if let doc = notesStore.activeDocument, !appState.isLocked {
                if editorStore.matches(document: doc) {
                    MacNoteEditorView(
                        appState: appState,
                        editorStore: editorStore,
                        notesStore: notesStore,
                        profile: profile,
                        onSaved: { snapshot in
                            notesStore.applyQuickEditorSave(
                                vaultID: snapshot.vaultID,
                                hostID: snapshot.hostID,
                                path: snapshot.path,
                                content: snapshot.content,
                                version: snapshot.version,
                                size: snapshot.size,
                                mtimeMs: snapshot.mtimeMs,
                                profile: profile
                            )
                        },
                        onExitEditMode: {},
                        onOpenFullWebEditor: {
                            onOpenFullEditor(doc.fullWebHashRoute)
                        },
                        onOpenWikilinkFromPreview: { rawInner in
                            followWikilink(rawInner, from: doc)
                        }
                    )
                } else {
                    readerContent(for: doc)
                }
            } else if notesStore.isLoadingNote {
                VStack(spacing: 10) {
                    ProgressView()
                    Text("Opening note…")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(Color(nsColor: .textBackgroundColor))
            } else {
                emptyReaderState
            }
        }
        .accessibilityIdentifier("macNotes.readerView")
        .task(id: "\(profile.id.uuidString):\(notesStore.activeDocument?.id ?? ""):\(notesStore.activeDocument?.version ?? "")") {
            guard !appState.isLocked,
                  let doc = notesStore.activeDocument,
                  !doc.isOfflineFallback else {
                annotationsStore.clearAll()
                return
            }
            await annotationsStore.load(
                profile: profile,
                vaultID: doc.vaultID,
                path: doc.path,
                hostID: doc.hostID
            )
        }
        .onAppear {
            dictation.onTranscriptUpdate = { recognized in
                guard !appState.isLocked else { return }
                notesStore.quickAppendDraft = OnDeviceSpeechPolicy.mergeDictatedText(
                    base: dictationBaseText,
                    dictated: recognized
                )
            }
            syncReaderToolbarActionsIfEmbedded()
        }
        .onChange(of: notesStore.activeDocument?.id) { _, _ in
            syncReaderToolbarActionsIfEmbedded()
        }
        .onChange(of: notesStore.canNavigateBack) { _, _ in
            syncReaderToolbarActionsIfEmbedded()
        }
        .onChange(of: annotationsStore.annotations.count) { _, _ in
            syncReaderToolbarActionsIfEmbedded()
        }
        .onChange(of: showAnnotationsPanel) { _, _ in
            syncReaderToolbarActionsIfEmbedded()
        }
        .onChange(of: editorStore.isEditing) { _, _ in
            syncReaderToolbarActionsIfEmbedded()
        }
        .onChange(of: summaryManager.isEnabled) { _, _ in
            syncReaderToolbarActionsIfEmbedded()
        }
    }

    public var body: some View {
        readerStateObservers
        .sheet(isPresented: $showOnDeviceSummary, onDismiss: {
            summaryManager.clearAll()
        }) {
            MacOnDeviceSummarySheet(appState: appState, manager: summaryManager) {
                showOnDeviceSummary = false
                summaryManager.clearAll()
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: .pocketAgentMacGoBackActiveWindow)) { _ in
            guard bridgeController.isKeyWindow,
                  !appState.isLocked,
                  notesStore.activeDocument != nil,
                  !editorStore.isEditing,
                  notesStore.canNavigateBack else { return }
            Task { @MainActor in
                await notesStore.navigateBack(profile: profile, isOnline: isOnline)
            }
        }
        .onChange(of: appState.isLocked) { _, locked in
            if locked { clearTransientReaderState() }
        }
        .onChange(of: appState.memoryWipeSequence) { _, _ in
            clearTransientReaderState()
        }
        .onChange(of: appState.authLogoutSequence) { _, _ in
            clearTransientReaderState()
        }
        .onDisappear {
            dictation.cancel()
            voiceRecorder.discardRecording()
            dictationBaseText = ""
            if isEmbeddedInShell {
                bridgeController.clearNoteReaderSurfaceActions()
            }
        }
        .alert(
            "On-Device Dictation Unavailable",
            isPresented: Binding(
                get: { dictation.cloudDisclosureMessage != nil && !appState.isLocked },
                set: { if !$0 { dictation.cloudDisclosureMessage = nil } }
            )
        ) {
            Button("Use Cloud Dictation") {
                dictation.cloudDisclosureMessage = nil
                Task { @MainActor in
                    await dictation.start(allowCloudFallback: true)
                }
            }
            Button("Cancel", role: .cancel) {
                dictation.cloudDisclosureMessage = nil
            }
        } message: {
            Text(dictation.cloudDisclosureMessage ?? "On-device speech recognition is unavailable.")
        }
        .alert(
            "Discard Unsaved Edits?",
            isPresented: Binding(
                get: { pendingQuickEditDocument != nil && !appState.isLocked },
                set: { if !$0 { pendingQuickEditDocument = nil } }
            )
        ) {
            Button("Discard & Quick Edit", role: .destructive) {
                if let targetDoc = pendingQuickEditDocument {
                    pendingQuickEditDocument = nil
                    _ = editorStore.beginEditing(document: targetDoc, discardExistingDirtyDraft: true)
                }
            }
            Button("Cancel", role: .cancel) {
                pendingQuickEditDocument = nil
            }
        } message: {
            let existing = editorStore.unsavedDraftSummary
                ?? editorStore.notePath.map(NativeNotesPathPolicy.displayTitle(for:))
                ?? "another note"
            Text("You have unsaved edits in \"\(existing)\". Discard them to quick-edit this note?")
        }
    }

    private func syncReaderToolbarActionsIfEmbedded() {
        guard isEmbeddedInShell else { return }
        guard let doc = notesStore.activeDocument, !appState.isLocked else {
            bridgeController.clearNoteReaderSurfaceActions()
            return
        }
        let canEdit = MacNotesPolicy.canOpenQuickEdit(
            document: doc,
            isLocked: appState.isLocked,
            isAuthenticated: appState.isAuthenticated
        )
        let canSummarize = summaryManager.shouldShowAction(isLocked: appState.isLocked)
            && doc.content.trimmingCharacters(in: .whitespacesAndNewlines).count >= OnDeviceSummaryConfig.minInputChars

        bridgeController.notesCanQuickEdit = canEdit && !editorStore.matches(document: doc)
        bridgeController.notesCanNavigateBack = notesStore.canNavigateBack
        bridgeController.notesAnnotationCount = annotationsStore.annotations.count
        bridgeController.notesShowsAnnotations = showAnnotationsPanel
        bridgeController.notesCanSummarize = canSummarize

        bridgeController.notesQuickEditHandler = { [self] in
            guard !appState.isLocked, let activeDoc = notesStore.activeDocument else { return }
            if editorStore.isEditing && !editorStore.matches(document: activeDoc) && editorStore.hasUnsavedChanges {
                pendingQuickEditDocument = activeDoc
            } else {
                _ = editorStore.beginEditing(document: activeDoc)
            }
        }
        bridgeController.notesToggleAnnotationsHandler = { [self] in
            guard !appState.isLocked else { return }
            showAnnotationsPanel.toggle()
        }
        bridgeController.notesNavigateBackHandler = { [self] in
            guard !appState.isLocked, notesStore.canNavigateBack else { return }
            let online = appState.networkObserver.isOnline
            Task { @MainActor in
                await notesStore.navigateBack(profile: profile, isOnline: online)
            }
        }
        bridgeController.notesReloadNoteHandler = { [self] in
            guard !appState.isLocked, let activeDoc = notesStore.activeDocument, !activeDoc.isOfflineFallback else { return }
            let online = appState.networkObserver.isOnline
            Task { @MainActor in
                await notesStore.openNote(
                    profile: profile,
                    path: activeDoc.path,
                    pushHistory: false,
                    isOnline: online
                )
            }
        }
        bridgeController.notesSummarizeNoteHandler = { [self] in
            guard !appState.isLocked,
                  let activeDoc = notesStore.activeDocument,
                  AppLockPolicy.allowsOnDeviceSummary(isLocked: appState.isLocked) else { return }
            if summaryManager.summarize(
                rawText: activeDoc.content,
                kind: .voiceNote,
                sourceTitle: activeDoc.title,
                isLocked: appState.isLocked
            ) {
                showOnDeviceSummary = true
            }
        }
    }

    private func clearTransientReaderState() {
        dictation.cancel()
        voiceRecorder.discardRecording()
        dictationBaseText = ""
        pendingQuickEditDocument = nil
        showAnnotationsPanel = false
        showOnDeviceSummary = false
        summaryManager.clearAll()
        if isEmbeddedInShell {
            bridgeController.clearNoteReaderSurfaceActions()
        }
    }

    // MARK: - Reader Layout

    private func readerContent(for doc: NativeNoteDocument) -> some View {
        let canEdit = MacNotesPolicy.canOpenQuickEdit(
            document: doc,
            isLocked: appState.isLocked,
            isAuthenticated: appState.isAuthenticated
        )
        return VStack(spacing: 0) {
            if !isEmbeddedInShell {
                documentHeaderBar(doc)
                Divider()
            }

            GeometryReader { proxy in
                let dockAnnotationsSide = showAnnotationsPanel && proxy.size.width >= 760
                HStack(spacing: 0) {
                    VStack(spacing: 0) {
                        ScrollViewReader { scrollProxy in
                            ScrollView {
                                VStack(alignment: .leading, spacing: 14) {
                                    bannersSection(for: doc)

                                    VStack(alignment: .leading, spacing: 4) {
                                        Text(doc.title)
                                            .font(.largeTitle.weight(.bold))
                                            .textSelection(.enabled)
                                            .accessibilityIdentifier("macNotes.noteTitle")

                                        HStack(spacing: 8) {
                                            if let vaultName = doc.vaultName, !vaultName.isEmpty {
                                                Text(vaultName)
                                                    .font(.caption.weight(.semibold))
                                                    .foregroundStyle(Color.accentColor)
                                            }
                                            Text(doc.path)
                                                .font(.caption.monospaced())
                                                .foregroundStyle(.secondary)
                                                .lineLimit(1)
                                                .truncationMode(.middle)
                                            if doc.isOfflineFallback && isEmbeddedInShell {
                                                Label("Offline Cache", systemImage: "wifi.slash")
                                                    .font(.caption2.weight(.semibold))
                                                    .foregroundStyle(Color(nsColor: .systemOrange))
                                            }
                                            if let mastery = doc.mastery {
                                                Label(
                                                    "L\(mastery) \(OfflineCachedNote.masteryDisplayName(for: mastery))",
                                                    systemImage: "graduationcap.fill"
                                                )
                                                .font(.caption2.weight(.semibold))
                                                .foregroundStyle(mastery >= 3 ? Color.green : Color.accentColor)
                                                .padding(.horizontal, 7)
                                                .padding(.vertical, 2)
                                                .background(Color.secondary.opacity(0.10), in: Capsule())
                                            }
                                            if isEmbeddedInShell {
                                                Spacer(minLength: 4)
                                                if notesStore.canNavigateBack {
                                                    Button("Back") {
                                                        guard !appState.isLocked else { return }
                                                        Task { @MainActor in
                                                            await notesStore.navigateBack(profile: profile, isOnline: isOnline)
                                                        }
                                                    }
                                                    .buttonStyle(.borderless)
                                                    .font(.caption.weight(.medium))
                                                    .foregroundStyle(.secondary)
                                                    .help("Back to previous note (⌘[)")
                                                    .accessibilityIdentifier("macNotes.backButton")
                                                }
                                                if canEdit {
                                                    Button("Quick Edit") {
                                                        guard !appState.isLocked else { return }
                                                        if editorStore.isEditing && !editorStore.matches(document: doc) && editorStore.hasUnsavedChanges {
                                                            pendingQuickEditDocument = doc
                                                        } else {
                                                            _ = editorStore.beginEditing(document: doc)
                                                        }
                                                    }
                                                    .buttonStyle(.borderless)
                                                    .font(.caption.weight(.medium))
                                                    .foregroundStyle(.secondary)
                                                    .keyboardShortcut("e", modifiers: [.command])
                                                    .help("Edit this Markdown note natively (⌘E)")
                                                    .accessibilityIdentifier("macNotes.quickEditButton")
                                                }
                                                Button {
                                                    showAnnotationsPanel.toggle()
                                                } label: {
                                                    Text(annotationsStore.annotations.isEmpty
                                                        ? "Annotations"
                                                        : "Annotations (\(annotationsStore.annotations.count))")
                                                        .font(.caption.weight(.medium))
                                                        .foregroundStyle(showAnnotationsPanel ? Color.accentColor : .secondary)
                                                }
                                                .buttonStyle(.borderless)
                                                .keyboardShortcut("a", modifiers: [.command, .shift])
                                                .help("Toggle Annotations panel (⌘⇧A)")
                                                .accessibilityIdentifier("macNotes.toggleAnnotationsButton")
                                            }
                                        }
                                    }

                                    if !doc.frontmatter.isEmpty {
                                        frontmatterStrip(doc.frontmatter)
                                    }

                                    MacNoteMarkdownView(
                                        markdown: doc.content,
                                        inFlightCheckboxLines: notesStore.inFlightCheckboxLines,
                                        isInteractiveCheckboxesEnabled: !appState.isLocked
                                            && !NativeNotesPathPolicy.isForbiddenSystemPath(doc.path),
                                        isLocked: appState.isLocked,
                                        onToggleCheckbox: { line in
                                            Task { @MainActor in
                                                _ = await notesStore.toggleCheckbox(line: line, profile: profile)
                                            }
                                        },
                                        onTapWikilink: { rawInner in
                                            followWikilink(rawInner, from: doc)
                                        },
                                        onTapTag: onTapTag
                                    )
                                    .padding(20)
                                    .background(Color(nsColor: .textBackgroundColor), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                                    .overlay(
                                        RoundedRectangle(cornerRadius: 12, style: .continuous)
                                            .stroke(Color(nsColor: .separatorColor), lineWidth: 1)
                                    )

                                    if showAnnotationsPanel && !dockAnnotationsSide {
                                        annotationsPanelView(for: doc, isSidePanel: false)
                                    }
                                }
                                .padding(20)
                                .frame(maxWidth: 860, alignment: .leading)
                                .frame(maxWidth: .infinity)
                                .background {
                                    if onScrollStateChanged != nil || initialScrollState != nil {
                                        MacScrollViewPositionTracker(
                                            tabID: "note:\(doc.vaultID):\(doc.hostID ?? "local"):\(doc.path)",
                                            initialScrollState: initialScrollState,
                                            isContentReady: !notesStore.isLoadingNote,
                                            hasActiveJumpTarget: notesStore.activeHeadingAnchor != nil,
                                            onScrollStateChanged: { next in
                                                onScrollStateChanged?(next)
                                            }
                                        )
                                        .allowsHitTesting(false)
                                    }
                                }
                            }
                            .background(Color(nsColor: .windowBackgroundColor))
                            .onChange(of: notesStore.activeHeadingAnchor) { _, newAnchor in
                                if let anchor = newAnchor {
                                    withAnimation(.easeInOut(duration: 0.2)) {
                                        scrollProxy.scrollTo(anchor, anchor: .top)
                                    }
                                }
                            }
                        }

                        quickAppendBar(for: doc)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)

                    if dockAnnotationsSide {
                        Divider()
                        annotationsPanelView(for: doc, isSidePanel: true)
                            .frame(width: 296)
                    }
                }
            }
        }
    }

    private func annotationsPanelView(for doc: NativeNoteDocument, isSidePanel: Bool) -> some View {
        let inkRoute = MacNotesPolicy.resolveInkBreakoutHashRoute(
            vaultID: doc.vaultID,
            hostID: doc.hostID
        )
        return MacNoteAnnotationsPanel(
            appState: appState,
            annotationsStore: annotationsStore,
            document: doc,
            profile: profile,
            isSidePanel: isSidePanel,
            onOpenInInk: {
                onOpenFullEditor(inkRoute)
            },
            onAskVaultAI: onAskVaultAI.map { handler in
                { promptText in
                    handler(doc.vaultID, promptText, doc.hostID)
                }
            },
            onClosePanel: {
                showAnnotationsPanel = false
            }
        )
    }

    // MARK: - Header & Banners

    private func documentHeaderBar(_ doc: NativeNoteDocument) -> some View {
        let canEdit = MacNotesPolicy.canOpenQuickEdit(
            document: doc,
            isLocked: appState.isLocked,
            isAuthenticated: appState.isAuthenticated
        )
        let inkRoute = MacNotesPolicy.resolveInkBreakoutHashRoute(
            vaultID: doc.vaultID,
            hostID: doc.hostID
        )
        let handoffTitle = MacNotesPolicy.handoffLabel(for: doc.path)

        return HStack(spacing: 8) {
            if notesStore.canNavigateBack {
                Button {
                    guard !appState.isLocked else { return }
                    Task { @MainActor in
                        await notesStore.navigateBack(profile: profile, isOnline: isOnline)
                    }
                } label: {
                    Label("Back", systemImage: "chevron.left")
                        .font(.caption.weight(.semibold))
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .help("Back to previous note (⌘[)")
                .accessibilityIdentifier("macNotes.backButton")
            }

            if let badge = resolvedColorBadge {
                MacHostColorBadgePill(badge: badge, compact: true)
            }

            if doc.isOfflineFallback {
                Label("Offline Cache", systemImage: "wifi.slash")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(.orange)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 3)
                    .background(Color.orange.opacity(0.14), in: Capsule())
            }

            Spacer(minLength: 4)

            if summaryManager.shouldShowAction(isLocked: appState.isLocked),
               doc.content.trimmingCharacters(in: .whitespacesAndNewlines).count >= OnDeviceSummaryConfig.minInputChars {
                Button {
                    guard AppLockPolicy.allowsOnDeviceSummary(isLocked: appState.isLocked) else { return }
                    if summaryManager.summarize(
                        rawText: doc.content,
                        kind: .voiceNote,
                        sourceTitle: doc.title,
                        isLocked: appState.isLocked
                    ) {
                        showOnDeviceSummary = true
                    }
                } label: {
                    Label("Summarize", systemImage: "sparkles")
                        .font(.caption.weight(.semibold))
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .help("Summarize this note strictly on-device (Apple Intelligence)")
                .accessibilityIdentifier("macNotes.summarizeButton")
            }

            if let onStartFlashcardStudy {
                Button {
                    guard !appState.isLocked else { return }
                    onStartFlashcardStudy()
                } label: {
                    Label("Study", systemImage: "rectangle.stack.fill")
                        .font(.caption.weight(.semibold))
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .help("Study flashcards for this lesson")
                .accessibilityIdentifier("macNotes.readerStudyButton")
            }

            if canEdit {
                Button {
                    guard !appState.isLocked else { return }
                    if editorStore.isEditing && !editorStore.matches(document: doc) && editorStore.hasUnsavedChanges {
                        pendingQuickEditDocument = doc
                    } else {
                        _ = editorStore.beginEditing(document: doc)
                    }
                } label: {
                    Label("Quick Edit", systemImage: "square.and.pencil")
                        .font(.caption.weight(.semibold))
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .keyboardShortcut("e", modifiers: [.command])
                .help("Edit this Markdown note natively (⌘E)")
                .accessibilityIdentifier("macNotes.quickEditButton")
            }

            Button {
                showAnnotationsPanel.toggle()
            } label: {
                HStack(spacing: 4) {
                    Image(systemName: "highlighter")
                    Text("Annotations")
                        .font(.caption.weight(.semibold))
                    if !annotationsStore.annotations.isEmpty {
                        Text("\(annotationsStore.annotations.count)")
                            .font(.caption2.weight(.bold).monospacedDigit())
                    }
                }
            }
            .buttonStyle(.bordered)
            .tint(showAnnotationsPanel ? .accentColor : nil)
            .controlSize(.small)
            .keyboardShortcut("a", modifiers: [.command, .shift])
            .help("Toggle Annotations panel (⌘⇧A)")
            .accessibilityIdentifier("macNotes.toggleAnnotationsButton")

            if !doc.isOfflineFallback {
                Button {
                    guard !appState.isLocked else { return }
                    Task { @MainActor in
                        await notesStore.openNote(
                            profile: profile,
                            path: doc.path,
                            pushHistory: false,
                            isOnline: isOnline
                        )
                    }
                } label: {
                    Image(systemName: "arrow.clockwise")
                }
                .buttonStyle(.borderless)
                .disabled(notesStore.isLoadingNote || appState.isLocked)
                .help("Reload note from server")
                .accessibilityLabel("Reload note")
            }

            if let onShareRouteQR,
               case .success(let qrPayload) = RouteHandoffQRBuilder.build(
                   profile: profile,
                   hashRoute: doc.fullWebHashRoute
               ) {
                Button {
                    guard AppLockPolicy.allowsRouteHandoffQR(isLocked: appState.isLocked) else { return }
                    onShareRouteQR(qrPayload, profile.name, resolvedColorBadge)
                } label: {
                    Image(systemName: "qrcode")
                }
                .buttonStyle(.borderless)
                .help("Share note link as QR (zero-secret)")
                .accessibilityLabel("Share note QR")
            }

            Menu {
                Button {
                    onOpenFullEditor(doc.fullWebHashRoute)
                } label: {
                    Label("Open in Full Web Editor", systemImage: "safari")
                }
                Button {
                    onOpenFullEditor(inkRoute)
                } label: {
                    Label("Open Ink Breakout", systemImage: "pencil.and.scribble")
                }
                if let onOpenInNewWindow {
                    Divider()
                    Button {
                        onOpenInNewWindow(doc.fullWebHashRoute)
                    } label: {
                        Label("Open in New Window", systemImage: "rectangle.badge.plus")
                    }
                }
            } label: {
                Label(handoffTitle, systemImage: "pencil.and.scribble")
                    .font(.caption.weight(.semibold))
            } primaryAction: {
                onOpenFullEditor(doc.fullWebHashRoute)
            }
            .buttonStyle(.borderedProminent)
            .controlSize(.small)
            .help("Open this note in the full web view for Ink, Excalidraw, or full editor features")
            .accessibilityIdentifier("macNotes.openFullEditorButton")
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
        .background(Color(nsColor: .controlBackgroundColor))
    }

    @ViewBuilder
    private func bannersSection(for doc: NativeNoteDocument) -> some View {
        if let conflict = notesStore.conflictBannerMessage {
            bannerCard(
                icon: "exclamationmark.triangle.fill",
                tint: .orange,
                message: conflict,
                identifier: "macNotes.conflictBanner"
            )
        } else if let err = notesStore.errorMessage ?? dictation.errorMessage ?? voiceRecorder.errorMessage {
            bannerCard(
                icon: "exclamationmark.circle.fill",
                tint: .red,
                message: err,
                identifier: "macNotes.errorBanner"
            )
        } else if let status = notesStore.statusBannerMessage {
            bannerCard(
                icon: notesStore.isOfflineMode ? "wifi.slash" : "checkmark.circle.fill",
                tint: notesStore.isOfflineMode ? .orange : .green,
                message: status,
                identifier: "macNotes.statusBanner"
            )
        }

        if doc.truncated {
            bannerCard(
                icon: "info.circle.fill",
                tint: .orange,
                message: "Long note truncated to fit offline cache limits. Reconnect or open Full Web to view all content.",
                identifier: "macNotes.truncatedBanner"
            )
        }
    }

    private func frontmatterStrip(_ fm: NativeNoteFrontmatter) -> some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                ForEach(fm.tags, id: \.self) { tag in
                    Button {
                        onTapTag?(tag)
                    } label: {
                        Text("#\(tag)")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(Color.accentColor)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 3)
                            .background(Color.accentColor.opacity(0.12), in: Capsule())
                    }
                    .buttonStyle(.plain)
                }

                ForEach(fm.properties.prefix(8)) { prop in
                    HStack(spacing: 4) {
                        Text(prop.key)
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(.secondary)
                        Text(prop.value)
                            .font(.caption2)
                            .lineLimit(1)
                    }
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .background(Color(nsColor: .controlBackgroundColor), in: Capsule())
                    .overlay(Capsule().stroke(Color(nsColor: .separatorColor), lineWidth: 0.75))
                }
            }
        }
    }

    private func bannerCard(
        icon: String,
        tint: Color,
        message: String,
        identifier: String
    ) -> some View {
        HStack(spacing: 8) {
            Image(systemName: icon)
                .foregroundStyle(tint)
            Text(message)
                .font(.caption)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 4)
            Button {
                notesStore.dismissBanners()
                dictation.errorMessage = nil
                voiceRecorder.errorMessage = nil
            } label: {
                Image(systemName: "xmark")
                    .font(.caption2.weight(.bold))
            }
            .buttonStyle(.borderless)
        }
        .padding(10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(tint.opacity(0.10), in: RoundedRectangle(cornerRadius: 8))
        .accessibilityIdentifier(identifier)
    }

    // MARK: - Quick Append Bar

    private func quickAppendBar(for doc: NativeNoteDocument) -> some View {
        VStack(spacing: 6) {
            if voiceRecorder.isRecording {
                HStack(spacing: 8) {
                    Circle().fill(Color.red).frame(width: 8, height: 8)
                    Text("Recording voice note · \(VoiceMemoLevelNormalizer.formatDuration(voiceRecorder.elapsedSeconds))")
                        .font(.caption.weight(.semibold).monospacedDigit())
                    Spacer()
                    Button("Stop") {
                        voiceRecorder.stopRecording()
                    }
                    .controlSize(.mini)
                    .buttonStyle(.borderedProminent)
                    .tint(.red)
                }
                .padding(.horizontal, 14)
                .padding(.top, 6)
            } else if let memo = voiceRecorder.recordedMemo {
                HStack(spacing: 8) {
                    Image(systemName: "waveform.circle.fill")
                        .foregroundStyle(Color.accentColor)
                    Text("Voice note ready (\(VoiceMemoLevelNormalizer.formatDuration(memo.durationSeconds)))")
                        .font(.caption.weight(.medium))
                    Spacer()
                    Button("Discard", role: .destructive) {
                        voiceRecorder.discardRecording()
                    }
                    .controlSize(.mini)
                    .buttonStyle(.borderless)
                }
                .padding(.horizontal, 14)
                .padding(.top, 6)
            } else if dictation.isListening {
                HStack(spacing: 8) {
                    Image(systemName: "mic.fill")
                        .foregroundStyle(.red)
                    Text("Dictating bullet (prefers on-device speech recognition)…")
                        .font(.caption.weight(.medium))
                    Spacer()
                    Button("Done") {
                        dictation.stop()
                    }
                    .controlSize(.mini)
                    .buttonStyle(.borderless)
                }
                .padding(.horizontal, 14)
                .padding(.top, 6)
            }

            HStack(spacing: 8) {
                Button {
                    guard !appState.isLocked else { return }
                    if dictation.isListening {
                        dictation.stop()
                    } else {
                        if voiceRecorder.isRecording { voiceRecorder.stopRecording() }
                        dictationBaseText = notesStore.quickAppendDraft
                        Task { @MainActor in
                            await dictation.start(allowCloudFallback: false)
                        }
                    }
                } label: {
                    Image(systemName: dictation.isListening ? "mic.fill" : "mic")
                        .foregroundStyle(dictation.isListening ? .red : .secondary)
                }
                .buttonStyle(.borderless)
                .disabled(appState.isLocked || voiceRecorder.isRecording)
                .help(dictation.isListening ? "Stop dictation" : "Dictate bullet")
                .accessibilityLabel("Dictate bullet")

                Button {
                    guard !appState.isLocked else { return }
                    if voiceRecorder.isRecording {
                        voiceRecorder.stopRecording()
                    } else {
                        if dictation.isListening { dictation.stop() }
                        Task { @MainActor in
                            await voiceRecorder.startRecording()
                        }
                    }
                } label: {
                    Image(systemName: voiceRecorder.isRecording ? "stop.circle.fill" : "waveform")
                        .foregroundStyle(voiceRecorder.isRecording ? .red : .secondary)
                }
                .buttonStyle(.borderless)
                .disabled(appState.isLocked || dictation.isListening)
                .help(voiceRecorder.isRecording ? "Stop voice note" : "Record voice note attachment")
                .accessibilityLabel("Record voice note")

                TextField("Append bullet to Daily Note…", text: $notesStore.quickAppendDraft)
                    .textFieldStyle(.roundedBorder)
                    .onSubmit {
                        submitQuickAppend()
                    }
                    .accessibilityIdentifier("macNotes.quickAppendField")

                let hasContent = !notesStore.quickAppendDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                    || voiceRecorder.recordedMemo != nil
                Button {
                    submitQuickAppend()
                } label: {
                    if notesStore.isAppendingQuickNote {
                        ProgressView().controlSize(.mini)
                    } else {
                        Label("Append", systemImage: "arrow.up.circle.fill")
                            .font(.caption.weight(.semibold))
                    }
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.small)
                .disabled(!hasContent || notesStore.isAppendingQuickNote || appState.isLocked || voiceRecorder.isRecording)
                .help("Append bullet to this vault's Daily Note")
                .accessibilityIdentifier("macNotes.quickAppendButton")

                Button {
                    guard !appState.isLocked else { return }
                    if let scoped = appState.openQuickCaptureForVaultAction {
                        scoped(doc.hostID, doc.vaultID, .dailyNote)
                    } else {
                        appState.openQuickCaptureAction?()
                    }
                } label: {
                    Image(systemName: "square.and.arrow.up.on.square")
                }
                .buttonStyle(.borderless)
                .disabled(appState.isLocked)
                .help("Open full Quick Capture panel for this vault")
                .accessibilityLabel("Open Quick Capture")
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 8)
        }
        .background(Color(nsColor: .controlBackgroundColor))
        .overlay(Divider(), alignment: .top)
    }

    private func submitQuickAppend() {
        guard !appState.isLocked else { return }
        if dictation.isListening { dictation.stop() }
        var stagedAttachments: [CaptureAttachmentPayload] = []
        let committedMemoID = voiceRecorder.recordedMemo?.id
        if let payload = try? voiceRecorder.loadAttachmentPayload() {
            stagedAttachments.append(payload)
        }

        let textToSend = notesStore.quickAppendDraft
        Task { @MainActor in
            let outcome = await notesStore.appendQuickNote(
                text: textToSend,
                attachments: stagedAttachments,
                profile: profile,
                captureQueue: appState.queueStore,
                isOnline: isOnline
            )
            switch outcome {
            case .savedOnline:
                if let committedMemoID {
                    voiceRecorder.cleanupCommittedMemo(id: committedMemoID)
                }
            case .queuedOffline:
                if let committedMemoID {
                    voiceRecorder.cleanupCommittedMemo(id: committedMemoID)
                }
                appState.refreshCaptureCounts()
                if isOnline && !stagedAttachments.isEmpty {
                    await appState.flushOfflineCaptures(for: profile)
                }
            case .unauthorized, .failed, .retryableFailure:
                break
            }
        }
    }

    private func followWikilink(_ rawInner: String, from doc: NativeNoteDocument) {
        guard !appState.isLocked else { return }
        Task { @MainActor in
            let resolved = await notesStore.handleWikilinkTap(
                rawInner: rawInner,
                profile: profile,
                isOnline: isOnline
            )
            if case .resolved(let targetPath, let isMarkdown, _, _, _, _) = resolved,
               (!isMarkdown || NativeNotesPathPolicy.prefersFullWebEditor(targetPath)) {
                let route = AttentionInboxRequestBuilder.buildNoteHashRoute(
                    vaultID: doc.vaultID,
                    notePath: targetPath,
                    hostID: doc.hostID
                )
                onOpenFullEditor(route)
            }
        }
    }

    private var emptyReaderState: some View {
        VStack(spacing: 12) {
            Image(systemName: "doc.text.magnifyingglass")
                .font(.system(size: 36))
                .foregroundStyle(.secondary)
            Text("Select a note to read")
                .font(.headline)
            Text("Browse the folder tree or search notes for native Markdown reading, live checkboxes, wikilinks, annotations, quick editing, and 1-click Full Web / Ink handoff.")
                .font(.caption)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
                .frame(maxWidth: 360)
        }
        .padding(24)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Color(nsColor: .textBackgroundColor))
        .accessibilityIdentifier("macNotes.emptyReaderState")
    }
}
#endif
