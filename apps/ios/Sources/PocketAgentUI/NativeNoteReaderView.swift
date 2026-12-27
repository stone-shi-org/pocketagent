#if canImport(UIKit)
import Foundation
import PocketAgentCore
import SwiftUI
import UIKit

/// Shared rich light-mode Markdown renderer powering `NativeNoteReaderView`,
/// `OfflineReaderView`, and `NativeFlashcardStudyView` (`PA-396`).
///
/// Renders headings (with deterministic anchor IDs for `ScrollViewReader` wikilink jumps),
/// GFM pipe tables, dark `--console` code cards with 1-tap Copy (+ haptic), foldable
/// Obsidian callouts (`> [!note|tip|warning|important|danger|...]`), tappable `[[wikilinks]]`,
/// `#tag` chips, and live tappable `- [ ]` checkboxes wired to `POST .../tasks/toggle`.
public struct NativeNoteMarkdownView: View {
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
    }

    @ViewBuilder
    private func renderBlock(_ block: NativeNoteMarkdownBlock, blockIndex: Int) -> some View {
        switch block {
        case .heading(let level, let text, let anchorSlug):
            inlineMarkdownText(text)
                .font(headingFont(for: level))
                .foregroundStyle(PocketTheme.text)
                .padding(.top, level <= 2 ? 8 : 3)
                .id(anchorSlug)

        case .paragraph(let segments):
            renderInlineSegments(segments, font: .body, baseColor: PocketTheme.text)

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
                    .fill(PocketTheme.accent.opacity(0.65))
                    .frame(width: 3)
                renderInlineSegments(segments, font: .body, baseColor: PocketTheme.textDim, italic: true)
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
                    .foregroundStyle(PocketTheme.accent)
                renderInlineSegments(segments, font: .body, baseColor: PocketTheme.text)
            }
            .padding(.leading, CGFloat(indentLevel) * 16)

        case .numberedItem(let number, let segments, let indentLevel):
            HStack(alignment: .top, spacing: 8) {
                Text("\(number).")
                    .font(.body.monospacedDigit().weight(.semibold))
                    .foregroundStyle(PocketTheme.accent)
                    .frame(minWidth: 20, alignment: .trailing)
                renderInlineSegments(segments, font: .body, baseColor: PocketTheme.text)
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
            // Render inline prose + tappable wikilink/tag chips cleanly without losing selection or tap targets.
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

            VStack(alignment: .leading, spacing: 6) {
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
                                        HapticsManager.shared.trigger(.selection, isLocked: isLocked)
                                        onTapWikilink(link.rawInner)
                                    } label: {
                                        HStack(spacing: 4) {
                                            Image(systemName: link.isEmbed ? "doc.on.doc" : "link")
                                                .font(.caption2.weight(.semibold))
                                            Text(link.displayText)
                                                .font(.caption.weight(.medium))
                                                .lineLimit(1)
                                        }
                                        .foregroundStyle(PocketTheme.accent)
                                        .padding(.horizontal, 8)
                                        .padding(.vertical, 4)
                                        .background(PocketTheme.accent.opacity(0.10), in: Capsule())
                                    }
                                    .buttonStyle(.plain)
                                    .pocketPointerEffect(.highlight, in: Capsule())
                                    .accessibilityIdentifier("nativeNotes.wikilink.\(link.displayText)")
                                }
                            }

                            if let onTapTag {
                                ForEach(Array(tags.enumerated()), id: \.offset) { _, tag in
                                    Button {
                                        guard !isLocked else { return }
                                        HapticsManager.shared.trigger(.light, isLocked: isLocked)
                                        onTapTag(tag)
                                    } label: {
                                        Text("#\(tag)")
                                            .font(.caption2.weight(.semibold))
                                            .foregroundStyle(PocketTheme.textDim)
                                            .padding(.horizontal, 7)
                                            .padding(.vertical, 3)
                                            .background(PocketTheme.elevated, in: Capsule())
                                    }
                                    .buttonStyle(.plain)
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
                part.foregroundColor = PocketTheme.accent
                part.underlineStyle = .single
                result.append(part)

            case .tag(let tag):
                var part = AttributedString("#\(tag)")
                part.foregroundColor = PocketTheme.accent.opacity(0.85)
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
        return HStack(alignment: .top, spacing: 9) {
            Button {
                guard isInteractiveCheckboxesEnabled, !isLocked, !isBusy else { return }
                HapticsManager.shared.trigger(.selection, isLocked: isLocked)
                onToggleCheckbox?(line)
            } label: {
                Group {
                    if isBusy {
                        ProgressView()
                            .controlSize(.small)
                            .frame(width: 22, height: 22)
                    } else {
                        Image(systemName: checked ? "checkmark.square.fill" : "square")
                            .font(.system(size: 19, weight: .semibold))
                            .foregroundStyle(checked ? PocketTheme.ok : PocketTheme.textDim)
                            .frame(width: 22, height: 22)
                    }
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(!isInteractiveCheckboxesEnabled || isLocked || isBusy || onToggleCheckbox == nil)
            .accessibilityLabel("Task line \(line)")
            .accessibilityValue(checked ? "Checked" : "Unchecked")
            .accessibilityIdentifier("nativeNotes.checkbox.\(line)")

            renderInlineSegments(
                segments,
                font: .body,
                baseColor: checked ? PocketTheme.textDim : PocketTheme.text,
                strikethrough: checked
            )
            .padding(.top, 1)
        }
        .padding(.leading, CGFloat(indentLevel) * 16)
    }

    // MARK: - Syntax-Tinted Dark Code Card

    private func codeCard(language: String?, code: String, blockIndex: Int) -> some View {
        let consoleBg = Color(red: 0x0B / 255.0, green: 0x0E / 255.0, blue: 0x13 / 255.0)
        let consoleText = Color(red: 0xE6 / 255.0, green: 0xEC / 255.0, blue: 0xF5 / 255.0)
        let isCopied = copiedCodeBlockIndex == blockIndex

        return VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                Text((language?.isEmpty == false) ? language! : "code")
                    .font(.caption2.monospaced().weight(.semibold))
                    .foregroundStyle(Color.white.opacity(0.68))
                Spacer()
                Button {
                    guard !isLocked else { return }
                    UIPasteboard.general.string = code
                    HapticsManager.shared.trigger(.light, isLocked: isLocked)
                    copiedCodeBlockIndex = blockIndex
                    Task { @MainActor in
                        try? await Task.sleep(nanoseconds: 1_500_000_000)
                        if copiedCodeBlockIndex == blockIndex {
                            copiedCodeBlockIndex = nil
                        }
                    }
                } label: {
                    Label(isCopied ? "Copied" : "Copy", systemImage: isCopied ? "checkmark" : "doc.on.doc")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(isCopied ? PocketTheme.ok : Color.white.opacity(0.85))
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("nativeNotes.copyCode.\(blockIndex)")
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 7)
            .background(Color.white.opacity(0.06))

            ScrollView(.horizontal, showsIndicators: true) {
                Text(syntaxTintedCode(code))
                    .font(.system(size: 13, design: .monospaced))
                    .foregroundStyle(consoleText)
                    .textSelection(.enabled)
                    .padding(12)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(consoleBg, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .stroke(Color.white.opacity(0.08), lineWidth: 1)
        )
    }

    private func syntaxTintedCode(_ code: String) -> AttributedString {
        let lines = code.components(separatedBy: "\n")
        var result = AttributedString()
        let defaultColor = Color(red: 0xE6 / 255.0, green: 0xEC / 255.0, blue: 0xF5 / 255.0)
        let commentColor = Color(red: 0x8B / 255.0, green: 0x99 / 255.0, blue: 0xAF / 255.0)

        for (index, line) in lines.enumerated() {
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            var attr = AttributedString(line)
            if trimmed.hasPrefix("//") || trimmed.hasPrefix("#") || trimmed.hasPrefix("--") {
                attr.foregroundColor = commentColor
            } else {
                attr.foregroundColor = defaultColor
            }
            result.append(attr)
            if index + 1 < lines.count {
                result.append(AttributedString("\n"))
            }
        }
        return result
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
            // Deterministic per-column width so columns align across rows and
            // SwiftUI's horizontal ScrollView measures exact wrapped row heights.
            return min(220, max(96, CGFloat(maxChars) * 8.2 + 28))
        }
        let totalWidth = columnWidths.reduce(0, +)

        return ScrollView(.horizontal, showsIndicators: true) {
            VStack(alignment: .leading, spacing: 0) {
                // Header row
                HStack(alignment: .top, spacing: 0) {
                    ForEach(Array(headers.enumerated()), id: \.offset) { col, cellSegments in
                        let colWidth = col < columnWidths.count ? columnWidths[col] : 112
                        renderInlineSegments(cellSegments, font: .caption.weight(.bold), baseColor: PocketTheme.text)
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
                .background(PocketTheme.elevated)

                Divider()

                ForEach(Array(rows.enumerated()), id: \.offset) { rowIdx, row in
                    HStack(alignment: .top, spacing: 0) {
                        ForEach(Array(row.enumerated()), id: \.offset) { col, cellSegments in
                            let colWidth = col < columnWidths.count ? columnWidths[col] : 112
                            renderInlineSegments(cellSegments, font: .footnote, baseColor: PocketTheme.text)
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
                    .background(rowIdx.isMultiple(of: 2) ? PocketTheme.background : PocketTheme.elevated.opacity(0.45))

                    if rowIdx + 1 < rows.count {
                        Divider()
                    }
                }
            }
            .frame(width: totalWidth, alignment: .leading)
            .fixedSize(horizontal: false, vertical: true)
            .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .stroke(PocketTheme.border, lineWidth: 1)
            )
            .padding(.bottom, 2)
        }
        .fixedSize(horizontal: false, vertical: true)
        .accessibilityIdentifier("nativeNotes.table")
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

    // MARK: - Obsidian Callout Card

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
                HapticsManager.shared.trigger(.light, isLocked: isLocked)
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
                        .foregroundStyle(PocketTheme.text)
                    Spacer()
                    if foldable {
                        Image(systemName: isCollapsed ? "chevron.right" : "chevron.down")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(PocketTheme.textDim)
                    }
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if !isCollapsed && !bodyLines.isEmpty {
                let joined = bodyLines.joined(separator: "\n")
                renderInlineSegments(
                    NativeNoteMarkdownParser.parseInlineSegments(joined),
                    font: .subheadline,
                    baseColor: PocketTheme.text
                )
            }
        }
        .padding(12)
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
                .stroke(style.tint.opacity(0.22), lineWidth: 1)
        )
    }

    private func calloutStyle(for kind: String) -> (icon: String, tint: Color) {
        switch kind.lowercased() {
        case "tip", "hint", "success", "check", "done":
            return ("lightbulb.fill", PocketTheme.ok)
        case "warning", "caution", "attention":
            return ("exclamationmark.triangle.fill", PocketTheme.warn)
        case "danger", "error", "fail", "bug":
            return ("xmark.octagon.fill", PocketTheme.danger)
        case "important", "abstract", "summary", "tldr":
            return ("sparkles", Color.purple)
        case "question", "help", "faq":
            return ("questionmark.circle.fill", PocketTheme.warn)
        case "quote", "cite":
            return ("quote.opening", PocketTheme.textDim)
        default:
            return ("info.circle.fill", PocketTheme.accent)
        }
    }

    private func headingFont(for level: Int) -> Font {
        switch level {
        case 1: return .title2.weight(.bold)
        case 2: return .title3.weight(.bold)
        case 3: return .headline.weight(.semibold)
        case 4: return .subheadline.weight(.semibold)
        default: return .footnote.weight(.bold)
        }
    }
}

// MARK: - Full Native Note Reader View (Light-Mode Reader + Quick Append Bullet/Voice + Full Editor Handoff)

/// Pure SwiftUI light-mode Markdown note reader (`PA-396`) with live tappable checklists,
/// native wikilink navigation, persistent 1-tap **Full Editor / Ink** handoff into pre-warmed
/// `WKWebView`, and a bottom **Quick Append Bullet / Voice Note** bar backed by `POST .../capture`
/// (or `OfflineCaptureQueueStore` when offline).
public struct NativeNoteReaderView: View {
    @ObservedObject public var notesStore: NativeNotesBrowserStore
    @ObservedObject public var editorStore: NativeNoteEditorStore
    @ObservedObject public var annotationsStore: NativeAnnotationsStore
    @ObservedObject public var appLock: AppLockManager
    @ObservedObject private var sharedCoordinator = SharedContainerCoordinator.shared
    @ObservedObject private var summaryManager = OnDeviceSummaryManager.shared
    @StateObject private var speechRecognizer = OnDeviceSpeechRecognizer()
    @StateObject private var voiceRecorder = VoiceMemoRecorder()

    public let profile: ServerProfile
    public let isOnline: Bool
    public let onOpenFullEditor: (String) -> Void
    public let onStartFlashcardStudy: (() -> Void)?
    public let onShareRouteQR: ((RouteHandoffQRPayload, String, HostColorBadgeInfo?) -> Void)?
    public let onTapTag: ((String) -> Void)?
    public let onAskVaultAI: ((String, String, String?) -> Void)?

    @State private var showingSummarySheet = false
    @State private var dictationBaseText = ""
    @State private var showCloudSpeechAlert = false
    @State private var pendingQuickEditDocument: NativeNoteDocument?

    public init(
        notesStore: NativeNotesBrowserStore,
        editorStore: NativeNoteEditorStore,
        annotationsStore: NativeAnnotationsStore,
        appLock: AppLockManager,
        profile: ServerProfile,
        isOnline: Bool,
        onOpenFullEditor: @escaping (String) -> Void,
        onStartFlashcardStudy: (() -> Void)? = nil,
        onShareRouteQR: ((RouteHandoffQRPayload, String, HostColorBadgeInfo?) -> Void)? = nil,
        onTapTag: ((String) -> Void)? = nil,
        onAskVaultAI: ((String, String, String?) -> Void)? = nil
    ) {
        self.notesStore = notesStore
        self.editorStore = editorStore
        self.annotationsStore = annotationsStore
        self.appLock = appLock
        self.profile = profile
        self.isOnline = isOnline
        self.onOpenFullEditor = onOpenFullEditor
        self.onStartFlashcardStudy = onStartFlashcardStudy
        self.onShareRouteQR = onShareRouteQR
        self.onTapTag = onTapTag
        self.onAskVaultAI = onAskVaultAI
    }

    private var resolvedColorBadge: HostColorBadgeInfo? {
        HostColorTagResolver.resolveBadge(
            for: profile,
            hostID: notesStore.activeVault?.hostID
        )
    }

    public var body: some View {
        VStack(spacing: 0) {
            if let doc = notesStore.activeDocument, !appLock.isLocked {
                if editorStore.matches(document: doc) {
                    NativeNoteEditorView(
                        editorStore: editorStore,
                        notesStore: notesStore,
                        appLock: appLock,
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
                        }
                    )
                } else {
                    ScrollViewReader { proxy in
                        ScrollView {
                            VStack(alignment: .leading, spacing: 14) {
                                documentHeader(doc)

                                if let conflict = notesStore.conflictBannerMessage {
                                    bannerCard(
                                        icon: "exclamationmark.triangle.fill",
                                        tint: PocketTheme.warn,
                                        message: conflict,
                                        identifier: "nativeNotes.conflictBanner"
                                    )
                                } else if let err = notesStore.errorMessage ?? speechRecognizer.errorMessage ?? voiceRecorder.errorMessage {
                                    bannerCard(
                                        icon: "exclamationmark.circle.fill",
                                        tint: PocketTheme.danger,
                                        message: err,
                                        identifier: "nativeNotes.errorBanner"
                                    )
                                } else if let status = notesStore.statusBannerMessage {
                                    bannerCard(
                                        icon: notesStore.isOfflineMode ? "wifi.slash" : "checkmark.circle.fill",
                                        tint: notesStore.isOfflineMode ? PocketTheme.warn : PocketTheme.ok,
                                        message: status,
                                        identifier: "nativeNotes.statusBanner"
                                    )
                                }

                                if doc.truncated {
                                    bannerCard(
                                        icon: "info.circle.fill",
                                        tint: PocketTheme.warn,
                                        message: "Long note truncated to fit offline cache limits. Reconnect or open Full Editor to view all content.",
                                        identifier: "nativeNotes.truncatedBanner"
                                    )
                                }

                                if !doc.frontmatter.isEmpty {
                                    frontmatterStrip(doc.frontmatter)
                                }

                                NativeNoteMarkdownView(
                                    markdown: doc.content,
                                    inFlightCheckboxLines: notesStore.inFlightCheckboxLines,
                                    isInteractiveCheckboxesEnabled: !appLock.isLocked && !NativeNotesPathPolicy.isForbiddenSystemPath(doc.path),
                                    isLocked: appLock.isLocked,
                                    onToggleCheckbox: { line in
                                        Task {
                                            let outcome = await notesStore.toggleCheckbox(line: line, profile: profile)
                                            if case .toggled = outcome {
                                                HapticsManager.shared.trigger(.success, isLocked: appLock.isLocked)
                                            } else if case .versionConflict = outcome {
                                                HapticsManager.shared.trigger(.warning, isLocked: appLock.isLocked)
                                            }
                                        }
                                    },
                                    onTapWikilink: { rawInner in
                                        Task {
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
                                    },
                                    onTapTag: onTapTag
                                )
                                .padding(16)
                                .background(PocketTheme.background, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                                .overlay(
                                    RoundedRectangle(cornerRadius: 14, style: .continuous)
                                        .stroke(PocketTheme.border, lineWidth: 1)
                                )

                                NativeAnnotationsSectionView(
                                    annotationsStore: annotationsStore,
                                    appLock: appLock,
                                    document: doc,
                                    profile: profile,
                                    onAskVaultAI: onAskVaultAI.map { handler in
                                        { promptText in
                                            handler(doc.vaultID, promptText, doc.hostID)
                                        }
                                    }
                                )
                            }
                            .padding(16)
                            .frame(maxWidth: 820, alignment: .leading)
                            .frame(maxWidth: .infinity)
                        }
                        .background(PocketTheme.elevated)
                        .onChange(of: notesStore.activeHeadingAnchor) { _, newAnchor in
                            if let anchor = newAnchor {
                                withAnimation(.easeInOut(duration: 0.22)) {
                                    proxy.scrollTo(anchor, anchor: .top)
                                }
                            }
                        }
                    }

                    quickAppendBar(for: doc)
                }
            } else if notesStore.isLoadingNote {
                VStack(spacing: 12) {
                    ProgressView()
                    Text("Opening note…")
                        .font(.subheadline)
                        .foregroundStyle(PocketTheme.textDim)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(PocketTheme.elevated)
            } else {
                emptyReaderState
            }
        }
        .preferredColorScheme(.light)
        .accessibilityIdentifier("nativeNotes.readerView")
        .task(id: "\(profile.id.uuidString):\(notesStore.activeDocument?.id ?? ""):\(notesStore.activeDocument?.version ?? "")") {
            guard !appLock.isLocked,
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
            speechRecognizer.onTranscriptChanged = { recognized, _ in
                guard !appLock.isLocked else { return }
                notesStore.quickAppendDraft = OnDeviceSpeechPolicy.mergeDictatedText(
                    base: dictationBaseText,
                    dictated: recognized
                )
            }
        }
        .onChange(of: speechRecognizer.cloudDisclosureMessage) { _, msg in
            showCloudSpeechAlert = msg != nil
        }
        .onChange(of: appLock.isLocked) { _, locked in
            if locked {
                speechRecognizer.handleAppLock()
                voiceRecorder.discardRecording()
                showingSummarySheet = false
                pendingQuickEditDocument = nil
                summaryManager.clearAll()
            }
        }
        .onDisappear {
            speechRecognizer.cancel()
            voiceRecorder.discardRecording()
        }
        .alert("On-Device Dictation Unavailable", isPresented: $showCloudSpeechAlert) {
            Button("Use Cloud Dictation") {
                speechRecognizer.dismissCloudDisclosure()
                Task {
                    await speechRecognizer.start(isLocked: appLock.isLocked, allowCloudFallback: true)
                }
            }
            Button("Cancel", role: .cancel) {
                speechRecognizer.dismissCloudDisclosure()
            }
        } message: {
            Text(speechRecognizer.cloudDisclosureMessage ?? "On-device speech recognition is unavailable on this device.")
        }
        .alert(
            "Discard Unsaved Edits?",
            isPresented: Binding(
                get: { pendingQuickEditDocument != nil && !appLock.isLocked },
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
        .sheet(
            isPresented: Binding(
                get: { showingSummarySheet && !appLock.isLocked },
                set: { showingSummarySheet = appLock.isLocked ? false : $0 }
            )
        ) {
            OnDeviceSummarySheet(
                manager: summaryManager,
                appLock: appLock,
                onDismiss: { showingSummarySheet = false }
            )
            .presentationDetents([.medium, .large])
            .presentationDragIndicator(.visible)
        }
    }

    // MARK: - Document Header & Actions

    private func documentHeader(_ doc: NativeNoteDocument) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                if notesStore.canNavigateBack {
                    Button {
                        HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                        Task {
                            await notesStore.navigateBack(profile: profile, isOnline: isOnline)
                        }
                    } label: {
                        Label("Back", systemImage: "chevron.left")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(PocketTheme.accent)
                            .padding(.horizontal, 9)
                            .padding(.vertical, 5)
                            .background(PocketTheme.accent.opacity(0.10), in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("nativeNotes.backButton")
                }

                if let badge = resolvedColorBadge {
                    HostColorBadgePill(badge: badge, compact: true)
                }

                if doc.isOfflineFallback {
                    Label("Offline Cache", systemImage: "wifi.slash")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(PocketTheme.warn)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 3)
                        .background(PocketTheme.warn.opacity(0.14), in: Capsule())
                }

                Spacer(minLength: 4)

                // Toggle Read -> Native Markdown Quick Edit (PA-402)
                if !doc.isOfflineFallback
                    && !NativeNotesPathPolicy.isForbiddenSystemPath(doc.path)
                    && NativeNotesPathPolicy.isMarkdownPath(doc.path) {
                    Button {
                        HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                        if editorStore.isEditing && !editorStore.matches(document: doc) && editorStore.hasUnsavedChanges {
                            pendingQuickEditDocument = doc
                        } else {
                            _ = editorStore.beginEditing(document: doc)
                        }
                    } label: {
                        Label("Quick Edit", systemImage: "square.and.pencil")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(PocketTheme.accent)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 6)
                            .background(PocketTheme.accent.opacity(0.12), in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .pocketPointerEffect(.lift, in: Capsule())
                    .accessibilityIdentifier("nativeNotes.quickEditButton")
                }

                // Persistent 1-tap Full Editor / Ink handoff to exact note path in pre-warmed WebView
                Button {
                    HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                    onOpenFullEditor(doc.fullWebHashRoute)
                } label: {
                    Label("Full Editor / Ink", systemImage: "pencil.and.scribble")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.white)
                        .padding(.horizontal, 11)
                        .padding(.vertical, 6)
                        .background(PocketTheme.accent, in: Capsule())
                }
                .buttonStyle(.plain)
                .pocketPointerEffect(.lift, in: Capsule())
                .accessibilityIdentifier("nativeNotes.openFullEditorButton")
            }

            Text(doc.title)
                .font(.title2.weight(.bold))
                .foregroundStyle(PocketTheme.text)
                .textSelection(.enabled)
                .accessibilityIdentifier("nativeNotes.noteTitle")

            HStack(spacing: 8) {
                if let vaultName = doc.vaultName, !vaultName.isEmpty {
                    Text(vaultName)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(PocketTheme.accent)
                }
                Text(doc.path)
                    .font(.caption.monospaced())
                    .foregroundStyle(PocketTheme.textDim)
                    .lineLimit(1)
                    .truncationMode(.middle)
            }

            HStack(spacing: 8) {
                if let mastery = doc.mastery {
                    Label("L\(mastery) \(OfflineCachedNote.masteryDisplayName(for: mastery))", systemImage: "graduationcap.fill")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(mastery >= 3 ? PocketTheme.ok : PocketTheme.accent)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 4)
                        .background(PocketTheme.background, in: Capsule())
                        .overlay(Capsule().stroke(PocketTheme.border, lineWidth: 1))
                }

                if let onStartFlashcardStudy {
                    Button {
                        HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                        onStartFlashcardStudy()
                    } label: {
                        Label("Flashcards", systemImage: "rectangle.stack.fill")
                            .font(.caption.weight(.semibold))
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .tint(PocketTheme.accent)
                    .accessibilityIdentifier("nativeNotes.studyFlashcardsButton")
                }

                if summaryManager.shouldShowAction(isLocked: appLock.isLocked),
                   doc.content.trimmingCharacters(in: .whitespacesAndNewlines).count >= OnDeviceSummaryConfig.minInputChars {
                    Button {
                        guard summaryManager.summarize(
                            rawText: doc.content,
                            kind: .voiceNote,
                            sourceTitle: doc.title,
                            isLocked: appLock.isLocked
                        ) else { return }
                        HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                        showingSummarySheet = true
                    } label: {
                        Label("Summarize", systemImage: "sparkles")
                            .font(.caption.weight(.semibold))
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .tint(PocketTheme.accent)
                    .accessibilityIdentifier("nativeNotes.summarizeButton")
                }

                if let onShareRouteQR,
                   case .success(let qrPayload) = RouteHandoffQRBuilder.build(
                       profile: profile,
                       hashRoute: doc.fullWebHashRoute
                   ) {
                    Button {
                        guard AppLockPolicy.allowsRouteHandoffQR(isLocked: appLock.isLocked) else { return }
                        HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                        onShareRouteQR(qrPayload, profile.name, resolvedColorBadge)
                    } label: {
                        Image(systemName: "qrcode")
                            .font(.caption.weight(.semibold))
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .accessibilityLabel("Share Note QR")
                    .accessibilityIdentifier("nativeNotes.shareQRButton")
                }
            }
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
                            .foregroundStyle(PocketTheme.accent)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 4)
                            .background(PocketTheme.accent.opacity(0.10), in: Capsule())
                    }
                    .buttonStyle(.plain)
                }

                ForEach(fm.properties.prefix(6)) { prop in
                    HStack(spacing: 4) {
                        Text(prop.key)
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(PocketTheme.textDim)
                        Text(prop.value)
                            .font(.caption2)
                            .foregroundStyle(PocketTheme.text)
                            .lineLimit(1)
                    }
                    .padding(.horizontal, 8)
                    .padding(.vertical, 4)
                    .background(PocketTheme.background, in: Capsule())
                    .overlay(Capsule().stroke(PocketTheme.border, lineWidth: 1))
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
                .foregroundStyle(PocketTheme.text)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 4)
            Button {
                notesStore.dismissBanners()
            } label: {
                Image(systemName: "xmark")
                    .font(.caption2.weight(.bold))
                    .foregroundStyle(PocketTheme.textDim)
            }
            .buttonStyle(.plain)
        }
        .padding(10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(tint.opacity(0.10), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .accessibilityIdentifier(identifier)
    }

    // MARK: - Quick Append Bullet / Voice Note Bar

    private func quickAppendBar(for doc: NativeNoteDocument) -> some View {
        VStack(spacing: 6) {
            if voiceRecorder.isRecording {
                HStack(spacing: 8) {
                    Circle()
                        .fill(PocketTheme.danger)
                        .frame(width: 8, height: 8)
                    Text("Recording voice note · \(voiceRecorder.formattedElapsed)")
                        .font(.caption.weight(.semibold).monospacedDigit())
                        .foregroundStyle(PocketTheme.text)
                    Spacer()
                    Button("Stop") {
                        voiceRecorder.stopRecording()
                    }
                    .font(.caption.weight(.semibold))
                    .buttonStyle(.borderedProminent)
                    .controlSize(.mini)
                    .tint(PocketTheme.danger)
                }
                .padding(.horizontal, 12)
                .padding(.top, 6)
            } else if let memo = voiceRecorder.recordedMemo {
                HStack(spacing: 8) {
                    Image(systemName: "waveform.circle.fill")
                        .foregroundStyle(PocketTheme.accent)
                    Text("Voice note ready (\(VoiceMemoLevelNormalizer.formatDuration(memo.durationSeconds)))")
                        .font(.caption.weight(.medium))
                        .foregroundStyle(PocketTheme.text)
                    Spacer()
                    Button("Discard", role: .destructive) {
                        voiceRecorder.discardRecording()
                    }
                    .font(.caption2.weight(.semibold))
                }
                .padding(.horizontal, 12)
                .padding(.top, 6)
            } else if speechRecognizer.isListening {
                HStack(spacing: 8) {
                    Image(systemName: "mic.fill")
                        .foregroundStyle(PocketTheme.accent)
                    Text(speechRecognizer.isOnDeviceActive ? "Listening on device…" : "Listening (cloud)…")
                        .font(.caption.weight(.medium))
                        .foregroundStyle(PocketTheme.accent)
                    Spacer()
                    Button("Done") {
                        speechRecognizer.stop()
                    }
                    .font(.caption.weight(.semibold))
                }
                .padding(.horizontal, 12)
                .padding(.top, 6)
            }

            HStack(spacing: 8) {
                // On-device speech dictation button
                Button {
                    guard !appLock.isLocked else { return }
                    HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                    if speechRecognizer.isListening {
                        speechRecognizer.stop()
                    } else {
                        dictationBaseText = notesStore.quickAppendDraft
                        Task {
                            await speechRecognizer.start(isLocked: appLock.isLocked)
                        }
                    }
                } label: {
                    Image(systemName: speechRecognizer.isListening ? "mic.fill" : "mic")
                        .font(.system(size: 15, weight: .semibold))
                        .foregroundStyle(speechRecognizer.isListening ? .white : PocketTheme.accent)
                        .frame(width: 34, height: 34)
                        .background(
                            speechRecognizer.isListening ? PocketTheme.accent : PocketTheme.accent.opacity(0.10),
                            in: Circle()
                        )
                }
                .buttonStyle(.plain)
                .disabled(appLock.isLocked || voiceRecorder.isRecording)
                .accessibilityLabel(speechRecognizer.isListening ? "Stop dictation" : "Dictate bullet")
                .accessibilityIdentifier("nativeNotes.dictateButton")

                // Voice memo attachment button
                Button {
                    guard !appLock.isLocked else { return }
                    HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                    if voiceRecorder.isRecording {
                        voiceRecorder.stopRecording()
                    } else {
                        Task {
                            await voiceRecorder.startRecording(isLocked: appLock.isLocked)
                        }
                    }
                } label: {
                    Image(systemName: voiceRecorder.isRecording ? "stop.circle.fill" : "waveform")
                        .font(.system(size: 15, weight: .semibold))
                        .foregroundStyle(voiceRecorder.isRecording ? PocketTheme.danger : PocketTheme.textDim)
                        .frame(width: 34, height: 34)
                        .background(PocketTheme.elevated, in: Circle())
                }
                .buttonStyle(.plain)
                .disabled(appLock.isLocked || speechRecognizer.isListening)
                .accessibilityLabel(voiceRecorder.isRecording ? "Stop voice note" : "Record voice note")
                .accessibilityIdentifier("nativeNotes.voiceMemoButton")

                TextField("Append bullet to Daily Note…", text: $notesStore.quickAppendDraft, axis: .vertical)
                    .lineLimit(1...3)
                    .font(.subheadline)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 8)
                    .background(PocketTheme.elevated, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 18, style: .continuous)
                            .stroke(PocketTheme.border, lineWidth: 1)
                    )
                    .accessibilityIdentifier("nativeNotes.quickAppendField")

                let hasContent = !notesStore.quickAppendDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                    || voiceRecorder.recordedMemo != nil
                Button {
                    submitQuickAppend()
                } label: {
                    if notesStore.isAppendingQuickNote {
                        ProgressView()
                            .controlSize(.small)
                            .frame(width: 34, height: 34)
                    } else {
                        Image(systemName: "arrow.up.circle.fill")
                            .font(.system(size: 28))
                            .foregroundStyle(hasContent ? PocketTheme.accent : PocketTheme.borderStrong)
                    }
                }
                .buttonStyle(.plain)
                .disabled(!hasContent || notesStore.isAppendingQuickNote || appLock.isLocked || voiceRecorder.isRecording)
                .accessibilityLabel("Append bullet to Daily Note")
                .accessibilityIdentifier("nativeNotes.quickAppendButton")
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
        }
        .background(PocketTheme.background)
        .overlay(Divider(), alignment: .top)
    }

    private func submitQuickAppend() {
        guard !appLock.isLocked else { return }
        if speechRecognizer.isListening {
            speechRecognizer.stop()
        }
        var stagedAttachments: [CaptureAttachmentPayload] = []
        let committedMemoID = voiceRecorder.recordedMemo?.id
        if let payload = try? voiceRecorder.loadAttachmentPayload() {
            stagedAttachments.append(payload)
        }

        let textToSend = notesStore.quickAppendDraft
        Task {
            let outcome = await notesStore.appendQuickNote(
                text: textToSend,
                attachments: stagedAttachments,
                profile: profile,
                captureQueue: sharedCoordinator.queueStore,
                isOnline: isOnline
            )
            switch outcome {
            case .savedOnline:
                HapticsManager.shared.trigger(.success, isLocked: appLock.isLocked)
                if let committedMemoID {
                    voiceRecorder.cleanupCommittedMemo(id: committedMemoID)
                }
            case .queuedOffline:
                HapticsManager.shared.trigger(.success, isLocked: appLock.isLocked)
                if let committedMemoID {
                    voiceRecorder.cleanupCommittedMemo(id: committedMemoID)
                }
                sharedCoordinator.refreshPendingCounts(forActiveProfileID: profile.id)
                if isOnline && !stagedAttachments.isEmpty {
                    await sharedCoordinator.flushCaptureQueue(for: profile, forceRetry: false)
                }
            case .unauthorized, .failed, .retryableFailure:
                HapticsManager.shared.trigger(.error, isLocked: appLock.isLocked)
            }
        }
    }

    private var emptyReaderState: some View {
        VStack(spacing: 12) {
            Image(systemName: "doc.text.magnifyingglass")
                .font(.system(size: 36))
                .foregroundStyle(PocketTheme.textDim)
            Text("Select a note to read")
                .font(.headline)
                .foregroundStyle(PocketTheme.text)
            Text("Browse the folder tree or search notes for instant native Markdown reading, live checkboxes, wikilinks, and 1-tap Full Editor handoff.")
                .font(.caption)
                .foregroundStyle(PocketTheme.textDim)
                .multilineTextAlignment(.center)
                .frame(maxWidth: 320)
        }
        .padding(24)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(PocketTheme.elevated)
        .accessibilityIdentifier("nativeNotes.emptyReaderState")
    }
}
#endif
