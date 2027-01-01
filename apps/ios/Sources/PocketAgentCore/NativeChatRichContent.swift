import CryptoKit
import Foundation

// MARK: - Mermaid Diagrams & LaTeX Math Parsing, Gating & Sandboxed Renderer Policy (PA-441 Part 3)
//
// Foundation-only (`PocketAgentCore`, reusable across macOS, iOS, and iPadOS).
// Mirrors the math delimiter scanner in `apps/web/src/agent/math.ts` (Pandoc / Obsidian /
// GitHub currency-safe rules) and Mermaid detection/hydration gating in
// `apps/web/src/notes/useMermaidHydration.ts` & `apps/web/src/notes/mermaid-render.ts`.

public enum NativeRichContentLimits {
    /// Maximum Mermaid source length accepted for sandboxed rendering (32 KiB).
    public static let maxMermaidSourceChars = 32_768
    /// Maximum LaTeX expression length accepted for sandboxed KaTeX rendering (8 KiB).
    public static let maxMathSourceChars = 8_192
    /// Maximum rendered bitmap dimension in points (clamped before snapshot to cap RAM).
    public static let maxRenderedDimensionPoints: Double = 2_400
    /// Hard timeout per sandboxed render job before tearing down the renderer WebView.
    public static let renderTimeoutSeconds: Double = 5.0
}

/// Kind of rich content block rendered by the sandboxed off-screen WebView pipeline.
public enum NativeRichRenderKind: String, Equatable, Hashable, Sendable {
    case mermaid
    case mathBlock
    case mathInline
}

/// Block-level segment produced by `NativeChatRichMarkdownSplitter`.
/// Keeps `NativeNoteMarkdownBlock` unchanged so iPhone/iPad (`PocketAgentUI`) stay unaffected.
public enum NativeRichBlockSegment: Equatable, Hashable, Sendable {
    case markdown(NativeNoteMarkdownBlock)
    case mermaidDiagram(source: String, isComplete: Bool)
    case mathBlock(tex: String)
}

/// Inline token emitted when splitting prose around LaTeX math expressions
/// (`$...$`, `$$...$$`, `\(...\)`, `\[...\]`), skipping inline `` `code` `` spans.
public enum NativeInlineMathToken: Equatable, Hashable, Sendable {
    case text(String)
    case math(tex: String, displayMode: Bool, raw: String)
}

/// Pure, Foundation-only gating rules for Mermaid diagrams and LaTeX math.
public enum NativeChatMermaidDetector {
    public static func isMermaidLanguage(_ language: String?) -> Bool {
        guard let trimmed = language?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
              !trimmed.isEmpty else {
            return false
        }
        return trimmed == "mermaid"
    }

    /// Ultra-fast pre-check avoiding any extra Markdown/math scanning on ordinary plain prose
    /// and ensuring zero per-token overhead for turns without diagrams or math.
    public static func hasRichContentHints(in markdown: String) -> Bool {
        if markdown.contains("$") { return true }
        if markdown.contains("\\(") || markdown.contains("\\[") { return true }
        if markdown.range(of: "mermaid", options: .caseInsensitive) != nil { return true }
        return false
    }

    /// Mermaid blocks render strictly when the message is finished (`!isStreaming`),
    /// the fence is explicitly closed (`isFenceClosed`), App Lock is inactive, and
    /// source length is within `NativeRichContentLimits.maxMermaidSourceChars`.
    public static func shouldRenderMermaid(
        source: String,
        isStreaming: Bool,
        isFenceClosed: Bool,
        isLocked: Bool
    ) -> Bool {
        guard !isStreaming, isFenceClosed, !isLocked else { return false }
        let trimmed = source.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              source.count <= NativeRichContentLimits.maxMermaidSourceChars,
              !source.unicodeScalars.contains("\0") else {
            return false
        }
        return true
    }

    /// LaTeX math renders strictly when the message is finished (`!isStreaming`),
    /// App Lock is inactive, and source length is within `NativeRichContentLimits.maxMathSourceChars`.
    public static func shouldRenderMath(
        tex: String,
        isStreaming: Bool,
        isLocked: Bool
    ) -> Bool {
        guard !isStreaming, !isLocked else { return false }
        let trimmed = tex.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              tex.count <= NativeRichContentLimits.maxMathSourceChars,
              !tex.unicodeScalars.contains("\0") else {
            return false
        }
        return true
    }
}

// MARK: - LaTeX Math Delimiter Scanner (Exact Parity with `apps/web/src/agent/math.ts`)

public struct NativeInlineMathMatch: Equatable, Hashable, Sendable {
    public let range: Range<String.Index>
    public let tex: String
    public let displayMode: Bool

    public init(range: Range<String.Index>, tex: String, displayMode: Bool) {
        self.range = range
        self.tex = tex
        self.displayMode = displayMode
    }
}

public enum NativeChatMathParser {
    /// Splits a single prose block into alternating `.text` and `.math` tokens,
    /// skipping inline `` `code` `` spans so `` `$x$` `` never renders as math.
    public static func splitInlineMath(_ text: String) -> [NativeInlineMathToken] {
        guard !text.isEmpty else { return [] }
        guard text.contains("$") || text.contains("\\(") || text.contains("\\[") else {
            return [.text(text)]
        }

        var tokens: [NativeInlineMathToken] = []
        var textStart = text.startIndex
        var idx = text.startIndex
        var inCodeTicks = 0

        func flushText(upTo end: String.Index) {
            guard textStart < end else { return }
            let slice = String(text[textStart..<end])
            if !slice.isEmpty {
                tokens.append(.text(slice))
            }
        }

        while idx < text.endIndex {
            let ch = text[idx]

            // Respect inline code spans (`...`, ``...``).
            if ch == "`" {
                var runEnd = idx
                var count = 0
                while runEnd < text.endIndex && text[runEnd] == "`" {
                    count += 1
                    runEnd = text.index(after: runEnd)
                }
                if inCodeTicks == 0 {
                    inCodeTicks = count
                } else if inCodeTicks == count {
                    inCodeTicks = 0
                }
                idx = runEnd
                continue
            }

            if inCodeTicks == 0 && (ch == "$" || ch == "\\") {
                if let match = matchInlineMathAt(text, index: idx) {
                    flushText(upTo: match.range.lowerBound)
                    tokens.append(.math(
                        tex: match.tex,
                        displayMode: match.displayMode,
                        raw: String(text[match.range])
                    ))
                    idx = match.range.upperBound
                    textStart = idx
                    continue
                }
                // Skip consecutive `$` runs so an unmatched `$$` is not re-checked as `$`.
                if ch == "$",
                   let next = text.index(idx, offsetBy: 1, limitedBy: text.endIndex),
                   next < text.endIndex,
                   text[next] == "$" {
                    var skip = next
                    while skip < text.endIndex && text[skip] == "$" {
                        skip = text.index(after: skip)
                    }
                    idx = skip
                    continue
                }
            }

            idx = text.index(after: idx)
        }

        flushText(upTo: text.endIndex)
        return tokens
    }

    /// Attempts to match an inline math expression (`$...$`, `$$...$$`, `\(...\)`, or `\[...\]`)
    /// starting at `index` in `src`. Stays within a single line and applies currency guards
    /// matching `matchInlineMathAt` in `apps/web/src/agent/math.ts`.
    public static func matchInlineMathAt(_ src: String, index: String.Index) -> NativeInlineMathMatch? {
        guard index < src.endIndex else { return nil }
        let ch = src[index]

        if ch == "$" {
            if isEscaped(src, at: index) { return nil }

            let afterFirst = src.index(after: index)
            guard afterFirst < src.endIndex else { return nil }

            // Inline display math `$$...$$`
            if src[afterFirst] == "$" {
                let afterSecond = src.index(after: afterFirst)
                guard afterSecond < src.endIndex else { return nil }
                // Do not match `$$$` as empty `$$` + `$`.
                if src[afterSecond] == "$" { return nil }

                var cursor = afterSecond
                while cursor < src.endIndex && !isLineBreak(src[cursor]) {
                    if src[cursor] == "\\" {
                        let escaped = src.index(after: cursor)
                        cursor = escaped < src.endIndex ? src.index(after: escaped) : src.endIndex
                        continue
                    }
                    if src[cursor] == "$",
                       let next = src.index(cursor, offsetBy: 1, limitedBy: src.endIndex),
                       next < src.endIndex,
                       src[next] == "$" {
                        let tex = String(src[afterSecond..<cursor])
                        if tex.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return nil }
                        let end = src.index(after: next)
                        return NativeInlineMathMatch(
                            range: index..<end,
                            tex: tex,
                            displayMode: true
                        )
                    }
                    cursor = src.index(after: cursor)
                }
                return nil
            }

            // Inline single-dollar math `$...$` (Pandoc / Obsidian / GitHub rules).
            if index > src.startIndex {
                let prev = src[src.index(before: index)]
                if isAsciiAlphaNum(prev) || prev == "$" {
                    return nil
                }
            }
            let firstInner = src[afterFirst]
            if isSpaceOrTab(firstInner) || isLineBreak(firstInner) || firstInner == "$" {
                return nil
            }

            var cursor = afterFirst
            while cursor < src.endIndex && !isLineBreak(src[cursor]) {
                if src[cursor] == "\\" {
                    let escaped = src.index(after: cursor)
                    cursor = escaped < src.endIndex ? src.index(after: escaped) : src.endIndex
                    continue
                }
                if src[cursor] == "$" {
                    let prevChar = src[src.index(before: cursor)]
                    let afterClose = src.index(after: cursor)
                    let nextChar: Character? = afterClose < src.endIndex ? src[afterClose] : nil
                    if isSpaceOrTab(prevChar)
                        || (nextChar.map(isAsciiDigit) == true)
                        || nextChar == "$"
                        || cursor == afterFirst {
                        return nil
                    }
                    let tex = String(src[afterFirst..<cursor])
                    return NativeInlineMathMatch(
                        range: index..<afterClose,
                        tex: tex,
                        displayMode: false
                    )
                }
                cursor = src.index(after: cursor)
            }
            return nil
        }

        // LaTeX inline `\(...\)` or inline `\[...\]`
        if ch == "\\" && !isEscaped(src, at: index) {
            let openerIdx = src.index(after: index)
            guard openerIdx < src.endIndex else { return nil }
            let opener = src[openerIdx]
            guard opener == "(" || opener == "[" else { return nil }
            let closer: Character = (opener == "(") ? ")" : "]"
            let contentStart = src.index(after: openerIdx)
            var cursor = contentStart

            while cursor < src.endIndex && !isLineBreak(src[cursor]) {
                if src[cursor] == "\\" {
                    let next = src.index(after: cursor)
                    if next < src.endIndex && src[next] == closer {
                        let tex = String(src[contentStart..<cursor])
                        if tex.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return nil }
                        let end = src.index(after: next)
                        return NativeInlineMathMatch(
                            range: index..<end,
                            tex: tex,
                            displayMode: opener == "["
                        )
                    }
                    cursor = next < src.endIndex ? src.index(after: next) : src.endIndex
                    continue
                }
                cursor = src.index(after: cursor)
            }
            return nil
        }

        return nil
    }

    /// Matches a block-level display math block (`$$ ... $$` or `\[ ... \]`, single-line or
    /// multi-line with optional 0-3 spaces/tabs indent) starting at `lines[startIndex]`.
    public static func matchBlockMath(
        in lines: [String],
        startIndex: Int
    ) -> (tex: String, nextIndex: Int)? {
        guard startIndex >= 0, startIndex < lines.count else { return nil }
        let firstLine = lines[startIndex]

        // Optional 0-3 leading spaces/tabs matching `^[ \t]{0,3}(\$\$|\\\[)`.
        var leadIdx = firstLine.startIndex
        var leadCount = 0
        while leadIdx < firstLine.endIndex && leadCount < 3 && isSpaceOrTab(firstLine[leadIdx]) {
            leadIdx = firstLine.index(after: leadIdx)
            leadCount += 1
        }
        let remainder = firstLine[leadIdx...]
        let isDollar: Bool
        let contentStartOnFirstLine: String.Index
        if remainder.hasPrefix("$$") {
            let afterOpen = firstLine.index(leadIdx, offsetBy: 2)
            // Do not treat `$$$` as a `$$` block delimiter.
            if afterOpen < firstLine.endIndex && firstLine[afterOpen] == "$" {
                return nil
            }
            isDollar = true
            contentStartOnFirstLine = afterOpen
        } else if remainder.hasPrefix("\\[") {
            isDollar = false
            contentStartOnFirstLine = firstLine.index(leadIdx, offsetBy: 2)
        } else {
            return nil
        }

        // Case 1: Single-line block (`$$ E = mc^2 $$` or `\[ E = mc^2 \]`).
        let firstRest = String(firstLine[contentStartOnFirstLine...])
        if let closedOnFirst = extractBlockMathClose(in: firstRest, isDollar: isDollar) {
            let tex = closedOnFirst.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !tex.isEmpty else { return nil }
            return (tex, startIndex + 1)
        }

        // Case 2: Multi-line block spanning subsequent lines until closing `$$` or `\]`.
        var collected: [String] = []
        if !firstRest.trimmingCharacters(in: .whitespaces).isEmpty {
            collected.append(firstRest)
        }
        var lineIdx = startIndex + 1
        while lineIdx < lines.count {
            let line = lines[lineIdx]
            if let closedBefore = extractBlockMathClose(in: line, isDollar: isDollar) {
                if !closedBefore.trimmingCharacters(in: .whitespaces).isEmpty {
                    collected.append(closedBefore)
                }
                let tex = collected.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
                guard !tex.isEmpty else { return nil }
                return (tex, lineIdx + 1)
            }
            collected.append(line)
            lineIdx += 1
        }
        return nil
    }

    private static func extractBlockMathClose(in line: String, isDollar: Bool) -> String? {
        var idx = line.startIndex
        while idx < line.endIndex {
            if line[idx] == "\\" {
                let next = line.index(after: idx)
                if !isDollar, next < line.endIndex, line[next] == "]" {
                    let tail = line[line.index(after: next)...]
                    if tail.allSatisfy(isSpaceOrTab) {
                        return String(line[..<idx])
                    }
                    return nil
                }
                idx = next < line.endIndex ? line.index(after: next) : line.endIndex
                continue
            }
            if isDollar && line[idx] == "$" {
                let next = line.index(after: idx)
                if next < line.endIndex && line[next] == "$" {
                    let afterClose = line.index(after: next)
                    if afterClose < line.endIndex && line[afterClose] == "$" {
                        // `$$$` is not a valid closing delimiter.
                        idx = afterClose
                        continue
                    }
                    let tail = line[afterClose...]
                    if tail.allSatisfy(isSpaceOrTab) {
                        return String(line[..<idx])
                    }
                    return nil
                }
            }
            idx = line.index(after: idx)
        }
        return nil
    }

    private static func isEscaped(_ src: String, at index: String.Index) -> Bool {
        var count = 0
        var cursor = index
        while cursor > src.startIndex {
            cursor = src.index(before: cursor)
            if src[cursor] == "\\" {
                count += 1
            } else {
                break
            }
        }
        return (count & 1) == 1
    }

    private static func isAsciiAlphaNum(_ ch: Character) -> Bool {
        guard let scalar = ch.unicodeScalars.first, ch.unicodeScalars.count == 1 else { return false }
        return (scalar >= "0" && scalar <= "9")
            || (scalar >= "A" && scalar <= "Z")
            || (scalar >= "a" && scalar <= "z")
    }

    private static func isAsciiDigit(_ ch: Character) -> Bool {
        guard let scalar = ch.unicodeScalars.first, ch.unicodeScalars.count == 1 else { return false }
        return scalar >= "0" && scalar <= "9"
    }

    private static func isSpaceOrTab(_ ch: Character) -> Bool {
        ch == " " || ch == "\t"
    }

    private static func isLineBreak(_ ch: Character) -> Bool {
        ch == "\n" || ch == "\r"
    }
}

// MARK: - Block-Level Rich Markdown Splitter (Zero Streaming Overhead)

public enum NativeChatRichMarkdownSplitter {
    /// Splits assistant Markdown into standard `NativeNoteMarkdownBlock` segments interleaved
    /// with finished `.mermaidDiagram` and `.mathBlock` segments.
    ///
    /// Performance invariant:
    /// - While `isStreaming == true`, or when `hasRichContentHints == false`, delegates directly
    ///   to `NativeNoteMarkdownParser.parse` with zero extra diagram/math parsing so streaming
    ///   and ordinary turns stay identical to today.
    public static func parseBlocks(
        _ markdown: String,
        isStreaming: Bool,
        parseFrontmatter: Bool = false,
        parseObsidianInline: Bool = false
    ) -> [NativeRichBlockSegment] {
        guard !markdown.isEmpty else { return [] }

        if isStreaming || !NativeChatMermaidDetector.hasRichContentHints(in: markdown) {
            return NativeNoteMarkdownParser.parse(
                markdown,
                parseFrontmatter: parseFrontmatter,
                parseObsidianInline: parseObsidianInline
            ).blocks.map { .markdown($0) }
        }

        let normalized = markdown
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
        let allLines = normalized.components(separatedBy: "\n")
        let startLineIdx = parseFrontmatter
            ? NativeNoteMarkdownParser.parseFrontmatter(from: normalized).bodyStartLineIndex
            : 0
        let lines = (startLineIdx > 0 && startLineIdx <= allLines.count)
            ? Array(allLines[startLineIdx...])
            : allLines

        var segments: [NativeRichBlockSegment] = []
        var markdownBuffer: [String] = []

        func flushMarkdownBuffer() {
            guard !markdownBuffer.isEmpty else { return }
            let chunk = markdownBuffer.joined(separator: "\n")
            markdownBuffer.removeAll(keepingCapacity: true)
            let blocks = NativeNoteMarkdownParser.parse(
                chunk,
                parseFrontmatter: false,
                parseObsidianInline: parseObsidianInline
            ).blocks
            for block in blocks {
                segments.append(.markdown(block))
            }
        }

        var idx = 0
        while idx < lines.count {
            let rawLine = lines[idx]
            let trimmed = rawLine.trimmingCharacters(in: .whitespaces)

            // 1. Fenced code block (``` or ~~~) — intercept `mermaid` fences while keeping
            // all non-mermaid fences intact inside `markdownBuffer` so code blocks render normally.
            if let fence = parseFenceOpen(trimmed) {
                var bodyLines: [String] = []
                var scanIdx = idx + 1
                var isClosed = false
                while scanIdx < lines.count {
                    let candidate = lines[scanIdx]
                    if isFenceClose(
                        candidate.trimmingCharacters(in: .whitespaces),
                        char: fence.char,
                        minCount: fence.count
                    ) {
                        isClosed = true
                        scanIdx += 1
                        break
                    }
                    bodyLines.append(candidate)
                    scanIdx += 1
                }

                if NativeChatMermaidDetector.isMermaidLanguage(fence.language) {
                    flushMarkdownBuffer()
                    segments.append(.mermaidDiagram(
                        source: bodyLines.joined(separator: "\n"),
                        isComplete: isClosed
                    ))
                } else {
                    for lineIdx in idx..<scanIdx {
                        markdownBuffer.append(lines[lineIdx])
                    }
                }
                idx = scanIdx
                continue
            }

            // 2. Block-level display math (`$$ ... $$` or `\[ ... \]`).
            if let blockMath = NativeChatMathParser.matchBlockMath(in: lines, startIndex: idx) {
                flushMarkdownBuffer()
                segments.append(.mathBlock(tex: blockMath.tex))
                idx = blockMath.nextIndex
                continue
            }

            markdownBuffer.append(rawLine)
            idx += 1
        }

        flushMarkdownBuffer()
        return segments
    }

    private static func parseFenceOpen(_ trimmed: String) -> (char: Character, count: Int, language: String?)? {
        guard let first = trimmed.first, first == "`" || first == "~" else { return nil }
        var count = 0
        for ch in trimmed {
            if ch == first { count += 1 } else { break }
        }
        guard count >= 3 else { return nil }
        let rest = trimmed.dropFirst(count).trimmingCharacters(in: .whitespaces)
        if first == "`" && rest.contains("`") {
            return nil
        }
        let lang = rest.split(separator: " ").first.map(String.init)
        return (first, count, (lang?.isEmpty == false) ? lang : nil)
    }

    private static func isFenceClose(_ trimmed: String, char: Character, minCount: Int) -> Bool {
        var count = 0
        for ch in trimmed {
            if ch == char { count += 1 } else { return false }
        }
        return count >= minCount
    }
}

// MARK: - Sandboxed Off-Screen WKWebView Security Policy (Foundation-Only, Unit-Testable)

/// Security invariants enforced by `MacSandboxedRichRenderer` (PA-441 Part 3).
public enum NativeRichRendererSecurityPolicy {
    /// Identifier for the `WKContentRuleList` blocking every network and file URL scheme.
    public static let contentRuleListIdentifier =
        "com.shifamily.pocketagent.macos.rich-renderer.block-all-network.v2"

    /// `WKContentRuleList` JSON blocking every `http://`, `https://`, `ws://`, `wss://`,
    /// `ftp://`, and `file://` load inside the sandboxed renderer WebView.
    ///
    /// Uses one rule per scheme family (`^https?://`, `^wss?://`, `^ftp://`, `^file://`)
    /// because WebKit's `URLFilterParser` does NOT support regex disjunctions (`|`),
    /// lookaheads/lookbehinds, backreferences, non-greedy quantifiers, or `{m,n}` bounds.
    public static let contentBlockingRuleListJSON = """
    [
      {
        "trigger": {
          "url-filter": "^https?://",
          "url-filter-is-case-sensitive": false
        },
        "action": {
          "type": "block"
        }
      },
      {
        "trigger": {
          "url-filter": "^wss?://",
          "url-filter-is-case-sensitive": false
        },
        "action": {
          "type": "block"
        }
      },
      {
        "trigger": {
          "url-filter": "^ftp://",
          "url-filter-is-case-sensitive": false
        },
        "action": {
          "type": "block"
        }
      },
      {
        "trigger": {
          "url-filter": "^file://",
          "url-filter-is-case-sensitive": false
        },
        "action": {
          "type": "block"
        }
      }
    ]
    """

    /// Validates that a `WKContentRuleList` `url-filter` pattern stays strictly within
    /// WebKit `URLFilterParser`'s supported ASCII regex subset (no `|` disjunctions,
    /// no `(?...)` lookarounds/extensions, no `\1`..`\9` backreferences, no non-greedy
    /// `*?`/`+?`/`??`/`}?` quantifiers, and no `{m,n}` quantifiers).
    public static func isWebKitContentBlockerSafeURLFilter(_ pattern: String) -> Bool {
        guard !pattern.isEmpty, pattern.allSatisfy(\.isASCII) else { return false }
        let chars = Array(pattern)
        var i = 0
        while i < chars.count {
            let ch = chars[i]
            if ch == "\\" {
                // Reject backreferences `\1`..`\9` and trailing lone backslash.
                guard i + 1 < chars.count else { return false }
                let next = chars[i + 1]
                if next >= "1" && next <= "9" {
                    return false
                }
                i += 2
                continue
            }
            // Reject disjunction `|` and `{m,n}` quantifiers.
            if ch == "|" || ch == "{" || ch == "}" {
                return false
            }
            // Reject lookarounds / non-capturing group extensions `(?...)`.
            if ch == "(", i + 1 < chars.count, chars[i + 1] == "?" {
                return false
            }
            // Reject non-greedy quantifiers `*?`, `+?`, `??`.
            if (ch == "*" || ch == "+" || ch == "?"), i + 1 < chars.count, chars[i + 1] == "?" {
                return false
            }
            i += 1
        }
        return true
    }

    /// Strict CSP `<meta>` header allowing ONLY the single nonce-tagged bundled script
    /// (`mermaid.min.js` / `katex.min.js` + harness), inline styles (required by SVG/KaTeX
    /// layout), and `data:` images/fonts (inlined KaTeX woff2), with zero network egress,
    /// zero `unsafe-eval`, zero `unsafe-inline` scripts, and zero frames/objects/forms.
    public static func buildCSPHeader(nonce: String) -> String {
        let cleanNonce = nonce.filter { ch in
            ch.isASCII && (ch.isLetter || ch.isNumber)
        }
        let scriptSrc = cleanNonce.isEmpty ? "'none'" : "'nonce-\(cleanNonce)'"
        return "default-src 'none'; script-src \(scriptSrc); style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; media-src 'none'; form-action 'none'; base-uri 'none';"
    }

    /// Navigation allowlist enforced by `WKNavigationDelegate`:
    /// permits strictly the single initial `about:blank` shell load before `hasLoadedInitialShell`
    /// flips to `true`, and cancels every subsequent navigation (links, redirects, `http:`,
    /// `https:`, `file:`, `javascript:`, `data:`).
    public static func isAllowedNavigation(url: URL?, hasLoadedInitialShell: Bool) -> Bool {
        guard !hasLoadedInitialShell else { return false }
        guard let url else { return true }
        return url.absoluteString.lowercased() == "about:blank"
    }

    /// Validates and bounds untrusted Mermaid or LaTeX source prior to invoking the renderer.
    public static func validateSource(
        _ source: String,
        kind: NativeRichRenderKind
    ) -> String? {
        let trimmed = source.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !source.unicodeScalars.contains("\0") else {
            return nil
        }
        let limit = (kind == .mermaid)
            ? NativeRichContentLimits.maxMermaidSourceChars
            : NativeRichContentLimits.maxMathSourceChars
        guard source.count <= limit else { return nil }
        return trimmed
    }

    /// Deterministic SHA-256 memory-cache key for a rendered diagram or math snapshot.
    public static func cacheKey(
        kind: NativeRichRenderKind,
        source: String,
        isDark: Bool,
        isIncreaseContrast: Bool,
        maxWidthBucket: Int
    ) -> String {
        let payload = "\(kind.rawValue)|\(isDark ? "d" : "l")|\(isIncreaseContrast ? "hc" : "std")|\(max(64, maxWidthBucket))|\(source)"
        let digest = SHA256.hash(data: Data(payload.utf8))
        return digest.map { String(format: "%02x", $0) }.joined()
    }
}
