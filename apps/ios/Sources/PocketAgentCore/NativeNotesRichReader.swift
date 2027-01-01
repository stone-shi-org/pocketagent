import Foundation

// MARK: - Inline Vault Image Resolution (PA-457)

/// Resolution outcome for an inline image (`![[image.png]]`, `![[image.png|300]]`, or
/// relative `![alt](path)`) inside a native Markdown note.
///
/// Security invariants:
/// - Vault images resolve strictly to same-origin
///   `GET [/h/<hostId>]/api/doc-workspaces/:id/files/download?path=<encoded>&inline=1`,
///   verified against `OriginGuard` and `NativeNotesPathPolicy` (blocking `.obsidian/`, `.git/`,
///   traversal `..`, and control characters).
/// - Remote `http(s)://` images are NEVER auto-fetched; they always resolve to `.remoteLink`.
public enum NativeVaultImageResolution: Equatable, Hashable, Sendable {
    case sameOriginVaultImage(
        url: URL,
        vaultPath: String,
        filename: String,
        mimeType: String,
        altText: String,
        preferredWidth: Int?
    )
    case remoteLink(url: URL, label: String)
    case unavailable(name: String, altText: String)
}

/// Pure, Foundation-only vault image resolver for Obsidian embeds (`![[img.png|width]]`)
/// and standard Markdown relative images (`![alt](path)`).
public enum NativeVaultImageResolver {
    public static let minEmbedWidth = 16
    public static let maxEmbedWidth = 4096

    /// Parses an Obsidian image size specifier after `|` (`300` or `300x200`), matching
    /// `parseEmbedWidth` in `apps/web/src/notes/note-markdown.ts`.
    public static func parseEmbedWidth(_ alias: String?) -> Int? {
        guard let raw = alias?.trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.isEmpty else {
            return nil
        }
        let parts = raw.lowercased().split(separator: "x", omittingEmptySubsequences: false)
        guard parts.count == 1 || parts.count == 2 else { return nil }
        guard parts.allSatisfy({ !$0.isEmpty && $0.allSatisfy(\.isASCII) && $0.allSatisfy(\.isNumber) }),
              let width = Int(parts[0]),
              (minEmbedWidth...maxEmbedWidth).contains(width) else {
            return nil
        }
        return width
    }

    public static func mimeType(forVaultPath path: String) -> String? {
        switch NativeNotesPathPolicy.fileExtension(of: path) {
        case "png": return "image/png"
        case "jpg", "jpeg": return "image/jpeg"
        case "gif": return "image/gif"
        case "webp": return "image/webp"
        case "svg": return "image/svg+xml"
        case "bmp": return "image/bmp"
        case "avif": return "image/avif"
        default: return nil
        }
    }

    /// Builds `GET [/h/<hostId>]/api/doc-workspaces/:id/files/download?path=<encoded>&inline=1`
    /// verified against `OriginGuard` and `NativeNotesPathPolicy`.
    public static func downloadURL(
        baseURLString: String,
        hostID: String?,
        vaultID: String,
        vaultPath: String,
        inline: Bool = true,
        originGuard: OriginGuard? = nil
    ) -> URL? {
        guard OfflineNoteRequestValidator.isValidOpaqueID(vaultID),
              let cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(vaultPath),
              let normalized = try? ServerURLNormalizer.normalize(baseURLString),
              let guardToUse = originGuard ?? OriginGuard(allowedURLString: normalized) else {
            return nil
        }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let encVault = AttentionInboxRequestBuilder.encodeSegment(vaultID)
        let encPath = AttentionInboxRequestBuilder.encodeQueryValue(cleanPath)
        let inlineSuffix = inline ? "&inline=1" : ""
        guard let url = URL(string: "\(normalized)\(prefix)/api/doc-workspaces/\(encVault)/files/download?path=\(encPath)\(inlineSuffix)"),
              guardToUse.isSameOriginNavigation(url: url) else {
            return nil
        }
        return url
    }

    /// Resolves an Obsidian image embed `![[...]]`.
    /// Returns `nil` when `rawInner` points to a non-image target (e.g. a Markdown note embed)
    /// so callers can dispatch Markdown embeds separately.
    public static func resolveObsidianImageEmbed(
        rawInner: String,
        entries: [NativeVaultTreeEntry],
        sourcePath: String?,
        aliasesByPath: [String: [String]] = [:],
        vaultID: String,
        hostID: String?,
        baseURLString: String,
        isTreeTruncated: Bool = false
    ) -> NativeVaultImageResolution? {
        let parsed = NativeWikilinkResolver.parseInner(rawInner)
        let resolved = NativeWikilinkResolver.resolve(
            inner: rawInner,
            entries: entries,
            sourcePath: sourcePath,
            aliasesByPath: aliasesByPath
        )

        let width = parseEmbedWidth(parsed.alias)

        switch resolved {
        case .resolved(let path, _, let isImage, _, _, _):
            guard isImage else { return nil }
            let filename = NativeNotesPathPolicy.baseName(of: path)
            let alt = (width != nil ? filename : (parsed.alias ?? filename))
            guard let mime = mimeType(forVaultPath: path),
                  let url = downloadURL(
                      baseURLString: baseURLString,
                      hostID: hostID,
                      vaultID: vaultID,
                      vaultPath: path,
                      inline: true
                  ) else {
                return .unavailable(name: filename, altText: alt)
            }
            return .sameOriginVaultImage(
                url: url,
                vaultPath: path,
                filename: filename,
                mimeType: mime,
                altText: alt,
                preferredWidth: width
            )

        case .unresolved(let target, _, _, _):
            guard NativeNotesPathPolicy.isImagePath(target) else {
                return nil
            }
            let filename = NativeNotesPathPolicy.baseName(of: target)
            let alt = (width != nil ? filename : (parsed.alias ?? filename))
            // Allow safe direct vault-relative path when the tree index is truncated/empty.
            if (isTreeTruncated || entries.isEmpty),
               let safeDirect = resolveRelativeVaultPath(target, sourcePath: sourcePath),
               let mime = mimeType(forVaultPath: safeDirect),
               let url = downloadURL(
                   baseURLString: baseURLString,
                   hostID: hostID,
                   vaultID: vaultID,
                   vaultPath: safeDirect,
                   inline: true
               ) {
                return .sameOriginVaultImage(
                    url: url,
                    vaultPath: safeDirect,
                    filename: NativeNotesPathPolicy.baseName(of: safeDirect),
                    mimeType: mime,
                    altText: alt,
                    preferredWidth: width
                )
            }
            return .unavailable(name: filename.isEmpty ? rawInner : filename, altText: alt)
        }
    }

    /// Resolves a standard Markdown image `![alt](href)` inside a vault note.
    /// Remote `http(s)` URLs never auto-fetch and return `.remoteLink`.
    public static func resolveMarkdownImage(
        alt: String,
        href: String,
        entries: [NativeVaultTreeEntry],
        sourcePath: String?,
        aliasesByPath: [String: [String]] = [:],
        vaultID: String,
        hostID: String?,
        baseURLString: String,
        isTreeTruncated: Bool = false
    ) -> NativeVaultImageResolution {
        let trimmedHref = href.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedAlt = alt.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedHref.isEmpty else {
            return .unavailable(name: "Image", altText: trimmedAlt)
        }

        // 1. Remote http(s) images NEVER auto-fetch; render as quiet clickable link.
        let lower = trimmedHref.lowercased()
        if lower.hasPrefix("http://") || lower.hasPrefix("https://") {
            if let url = URL(string: trimmedHref),
               let scheme = url.scheme?.lowercased(),
               (scheme == "http" || scheme == "https"),
               url.host != nil {
                let label = !trimmedAlt.isEmpty
                    ? trimmedAlt
                    : (url.lastPathComponent.isEmpty ? trimmedHref : url.lastPathComponent)
                return .remoteLink(url: url, label: label)
            }
            return .unavailable(name: NativeNotesPathPolicy.baseName(of: trimmedHref), altText: trimmedAlt)
        }

        // 2. Reject protocol-relative or other schemes (`file:`, `data:`, `javascript:`, etc.).
        if trimmedHref.hasPrefix("//") || hasSchemePrefix(trimmedHref) {
            return .unavailable(name: NativeNotesPathPolicy.baseName(of: trimmedHref), altText: trimmedAlt)
        }

        // Strip optional `#fragment` or `?query` before decoding path.
        let rawPathPart: String
        if let cut = trimmedHref.firstIndex(where: { $0 == "#" || $0 == "?" }) {
            rawPathPart = String(trimmedHref[..<cut])
        } else {
            rawPathPart = trimmedHref
        }
        guard !rawPathPart.isEmpty,
              let decodedPath = strictPercentDecode(rawPathPart),
              !containsControlScalar(decodedPath) else {
            return .unavailable(name: NativeNotesPathPolicy.baseName(of: trimmedHref), altText: trimmedAlt)
        }

        guard let candidate = resolveRelativeVaultPath(decodedPath, sourcePath: sourcePath) else {
            return .unavailable(name: NativeNotesPathPolicy.baseName(of: decodedPath), altText: trimmedAlt)
        }

        // Match against vault tree entries (mirrors `resolveRelativeVaultHref` in web).
        let canonicalPath: String?
        if !entries.isEmpty {
            let resolved = NativeWikilinkResolver.resolve(
                inner: candidate,
                entries: entries,
                sourcePath: sourcePath,
                aliasesByPath: aliasesByPath
            )
            if case .resolved(let hitPath, _, let isImage, _, _, _) = resolved, isImage {
                canonicalPath = hitPath
            } else if isTreeTruncated && NativeNotesPathPolicy.isImagePath(candidate) {
                canonicalPath = candidate
            } else {
                canonicalPath = nil
            }
        } else if NativeNotesPathPolicy.isImagePath(candidate) {
            canonicalPath = candidate
        } else {
            canonicalPath = nil
        }

        guard let resolvedPath = canonicalPath,
              let mime = mimeType(forVaultPath: resolvedPath),
              let url = downloadURL(
                  baseURLString: baseURLString,
                  hostID: hostID,
                  vaultID: vaultID,
                  vaultPath: resolvedPath,
                  inline: true
              ) else {
            let fallbackName = NativeNotesPathPolicy.baseName(of: candidate)
            return .unavailable(name: fallbackName, altText: trimmedAlt)
        }

        let filename = NativeNotesPathPolicy.baseName(of: resolvedPath)
        return .sameOriginVaultImage(
            url: url,
            vaultPath: resolvedPath,
            filename: filename,
            mimeType: mime,
            altText: trimmedAlt.isEmpty ? filename : trimmedAlt,
            preferredWidth: nil
        )
    }

    /// Normalizes a relative vault path against `sourcePath`'s parent directory, refusing
    /// traversal past vault root, backslashes, control chars, and forbidden `.obsidian/`/`.git/`.
    static func resolveRelativeVaultPath(_ decodedPath: String, sourcePath: String?) -> String? {
        let normalizedSlashes = decodedPath.replacingOccurrences(of: "\\", with: "/")
        let isVaultRootRelative = normalizedSlashes.hasPrefix("/")
        var stack: [String] = isVaultRootRelative
            ? []
            : (sourcePath
                .map(NativeNotesPathPolicy.parentDir(of:))?
                .split(separator: "/")
                .map(String.init) ?? [])

        for seg in normalizedSlashes.split(separator: "/").map(String.init) {
            if seg.isEmpty || seg == "." { continue }
            if seg == ".." {
                guard !stack.isEmpty else { return nil }
                stack.removeLast()
            } else {
                stack.append(seg)
            }
        }
        guard !stack.isEmpty else { return nil }
        return NativeNotesPathPolicy.normalizeSafeVaultPath(stack.joined(separator: "/"))
    }

    private static func hasSchemePrefix(_ raw: String) -> Bool {
        guard let first = raw.unicodeScalars.first,
              (first >= "A" && first <= "Z") || (first >= "a" && first <= "z") else {
            return false
        }
        for scalar in raw.unicodeScalars.dropFirst() {
            if scalar == ":" { return true }
            let ok = (scalar >= "A" && scalar <= "Z")
                || (scalar >= "a" && scalar <= "z")
                || (scalar >= "0" && scalar <= "9")
                || scalar == "+" || scalar == "." || scalar == "-"
            if !ok { return false }
        }
        return false
    }

    private static func containsControlScalar(_ raw: String) -> Bool {
        raw.unicodeScalars.contains { $0.value <= 0x1F || $0.value == 0x7F }
    }

    private static func strictPercentDecode(_ raw: String) -> String? {
        var idx = raw.startIndex
        while idx < raw.endIndex {
            if raw[idx] == "%" {
                let h1 = raw.index(after: idx)
                guard h1 < raw.endIndex else { return nil }
                let h2 = raw.index(after: h1)
                guard h2 < raw.endIndex else { return nil }
                guard isHexDigit(raw[h1]), isHexDigit(raw[h2]) else { return nil }
                idx = raw.index(after: h2)
            } else {
                idx = raw.index(after: idx)
            }
        }
        return raw.removingPercentEncoding
    }

    private static func isHexDigit(_ ch: Character) -> Bool {
        guard let s = ch.unicodeScalars.first, ch.unicodeScalars.count == 1 else { return false }
        return (s >= "0" && s <= "9") || (s >= "A" && s <= "F") || (s >= "a" && s <= "f")
    }
}

// MARK: - Nested Markdown Note Embeds (Bounded Depth <= 3 + Cycle Detection, PA-457)

public enum NativeNoteEmbedLimits {
    /// Maximum nested transclusion depth (matches web `MAX_EMBED_DEPTH = 3`).
    public static let maxDepth = 3
    /// Maximum unique embedded notes fetched per root note to cap network & RAM usage.
    public static let maxEmbeddedNotesPerRoot = 16
    /// Maximum total embedded notes retained in strictly memory-only store cache.
    public static let maxCachedEmbeddedNotes = 32
}

public struct NativeNoteEmbedTarget: Equatable, Hashable, Sendable {
    public let rawInner: String
    public let path: String
    public let title: String
    public let heading: String?

    public init(rawInner: String, path: String, title: String, heading: String? = nil) {
        self.rawInner = rawInner
        self.path = path
        self.title = title
        self.heading = heading
    }
}

public enum NativeNoteEmbedBlockReason: Equatable, Hashable, Sendable {
    case maxDepthReached
    case cycleDetected
}

public enum NativeNoteEmbedEvaluation: Equatable, Hashable, Sendable {
    case allowed(
        path: String,
        title: String,
        heading: String?,
        childDepth: Int,
        childVisitedPaths: Set<String>
    )
    case blocked(
        reason: NativeNoteEmbedBlockReason,
        path: String,
        title: String,
        heading: String?
    )
}

public enum NativeNoteEmbedResolver {
    /// Extracts unique resolved Markdown note embed targets (`![[Other Note]]`,
    /// `![[Other Note#Heading]]`) from `markdown`, skipping frontmatter, fenced code
    /// blocks, and inline `` `code` `` spans.
    public static func extractEmbeddedNoteTargets(
        in markdown: String,
        entries: [NativeVaultTreeEntry],
        sourcePath: String?,
        aliasesByPath: [String: [String]] = [:]
    ) -> [NativeNoteEmbedTarget] {
        let normalized = markdown
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
        let (_, bodyStartIdx) = NativeNoteMarkdownParser.parseFrontmatter(from: normalized)
        let lines = normalized.components(separatedBy: "\n")
        let bodyLines = bodyStartIdx < lines.count ? Array(lines[bodyStartIdx...]) : []

        // Strip fenced code blocks line-by-line before scanning inline tokens.
        var nonCodeLines: [String] = []
        var activeFenceChar: Character?
        var activeFenceLen = 0
        for line in bodyLines {
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if let fenceChar = activeFenceChar {
                let prefixLen = trimmed.prefix { $0 == fenceChar }.count
                if prefixLen >= activeFenceLen && trimmed.dropFirst(prefixLen).trimmingCharacters(in: .whitespaces).isEmpty {
                    activeFenceChar = nil
                    activeFenceLen = 0
                }
                continue
            }
            if let first = trimmed.first, first == "`" || first == "~" {
                let prefixLen = trimmed.prefix { $0 == first }.count
                if prefixLen >= 3 {
                    let rest = trimmed.dropFirst(prefixLen)
                    if !(first == "`" && rest.contains("`")) {
                        activeFenceChar = first
                        activeFenceLen = prefixLen
                        continue
                    }
                }
            }
            nonCodeLines.append(line)
        }

        let body = nonCodeLines.joined(separator: "\n")
        let segments = NativeNoteMarkdownParser.parseInlineSegments(body)
        var seen: Set<String> = []
        var results: [NativeNoteEmbedTarget] = []

        for seg in segments {
            guard case .wikilink(let rawInner, _, _, _, let isEmbed) = seg, isEmbed else { continue }
            guard let target = resolveNoteEmbed(
                rawInner: rawInner,
                entries: entries,
                sourcePath: sourcePath,
                aliasesByPath: aliasesByPath
            ) else {
                continue
            }
            let dedupKey = "\(target.path.lowercased())#\(target.heading?.lowercased() ?? "")"
            if seen.insert(dedupKey).inserted {
                results.append(target)
            }
        }
        return results
    }

    /// Resolves a single `![[...]]` inner string to a Markdown note embed target,
    /// returning `nil` for images, unresolved targets, or non-Markdown files.
    public static func resolveNoteEmbed(
        rawInner: String,
        entries: [NativeVaultTreeEntry],
        sourcePath: String?,
        aliasesByPath: [String: [String]] = [:]
    ) -> NativeNoteEmbedTarget? {
        let parsed = NativeWikilinkResolver.parseInner(rawInner)
        let resolved = NativeWikilinkResolver.resolve(
            inner: rawInner,
            entries: entries,
            sourcePath: sourcePath,
            aliasesByPath: aliasesByPath
        )
        guard case .resolved(let path, let isMarkdown, let isImage, let heading, _, _) = resolved,
              isMarkdown,
              !isImage,
              !NativeNotesPathPolicy.prefersFullWebEditor(path) else {
            return nil
        }
        let title = (parsed.alias?.isEmpty == false)
            ? parsed.alias!
            : NativeNotesPathPolicy.displayTitle(for: path)
        return NativeNoteEmbedTarget(
            rawInner: rawInner,
            path: path,
            title: title,
            heading: heading
        )
    }

    /// Evaluates depth (`< NativeNoteEmbedLimits.maxDepth`) and cycle protection before
    /// rendering a nested Markdown note embed.
    public static func evaluate(
        targetPath: String,
        title: String,
        heading: String?,
        depth: Int,
        visitedPaths: Set<String>
    ) -> NativeNoteEmbedEvaluation {
        let key = targetPath.lowercased()
        if visitedPaths.contains(key) {
            return .blocked(reason: .cycleDetected, path: targetPath, title: title, heading: heading)
        }
        if depth >= NativeNoteEmbedLimits.maxDepth {
            return .blocked(reason: .maxDepthReached, path: targetPath, title: title, heading: heading)
        }
        var nextVisited = visitedPaths
        nextVisited.insert(key)
        return .allowed(
            path: targetPath,
            title: title,
            heading: heading,
            childDepth: depth + 1,
            childVisitedPaths: nextVisited
        )
    }

    /// Extracts a single ATX heading section (`![[Other Note#Heading]]`) from `markdown`,
    /// mirroring `extractHeadingSection` in `apps/web/src/notes/note-markdown.ts`.
    public static func extractHeadingSection(from markdown: String, heading: String) -> String? {
        let targetTrimmed = heading.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !targetTrimmed.isEmpty else { return nil }
        let targetLower = targetTrimmed.lowercased()
        let targetSlug = NativeWikilinkResolver.headingSlug(targetTrimmed)

        let normalized = markdown
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
        let (_, bodyStartIdx) = NativeNoteMarkdownParser.parseFrontmatter(from: normalized)
        let allLines = normalized.components(separatedBy: "\n")
        let lines = bodyStartIdx < allLines.count ? Array(allLines[bodyStartIdx...]) : []

        var startIdx: Int?
        var startLevel = 0
        var activeFenceChar: Character?
        var activeFenceLen = 0

        for idx in lines.indices {
            let trimmed = lines[idx].trimmingCharacters(in: .whitespaces)
            if let fenceChar = activeFenceChar {
                let prefixLen = trimmed.prefix { $0 == fenceChar }.count
                if prefixLen >= activeFenceLen && trimmed.dropFirst(prefixLen).trimmingCharacters(in: .whitespaces).isEmpty {
                    activeFenceChar = nil
                    activeFenceLen = 0
                }
                continue
            }
            if let first = trimmed.first, first == "`" || first == "~" {
                let prefixLen = trimmed.prefix { $0 == first }.count
                if prefixLen >= 3 {
                    let rest = trimmed.dropFirst(prefixLen)
                    if !(first == "`" && rest.contains("`")) {
                        activeFenceChar = first
                        activeFenceLen = prefixLen
                        continue
                    }
                }
            }

            guard let parsed = parseATXHeading(trimmed) else { continue }
            if startIdx == nil {
                let stripped = NativeNoteOutlineExtractor.stripHeadingMarkdown(parsed.text)
                if parsed.text.lowercased() == targetLower
                    || stripped.lowercased() == targetLower
                    || NativeWikilinkResolver.headingSlug(parsed.text) == targetSlug
                    || NativeWikilinkResolver.headingSlug(stripped) == targetSlug {
                    startIdx = idx
                    startLevel = parsed.level
                }
            } else if parsed.level <= startLevel {
                return lines[startIdx!..<idx].joined(separator: "\n")
            }
        }

        guard let startIdx else { return nil }
        return lines[startIdx...].joined(separator: "\n")
    }

    private static func parseATXHeading(_ trimmed: String) -> (level: Int, text: String)? {
        let hashes = trimmed.prefix { $0 == "#" }
        guard (1...6).contains(hashes.count) else { return nil }
        let rest = trimmed.dropFirst(hashes.count)
        guard rest.first == " " || rest.first == "\t" else { return nil }
        let cleaned = NativeNoteOutlineExtractor.cleanATXHeadingTail(String(rest))
        guard !cleaned.isEmpty else { return nil }
        return (hashes.count, cleaned)
    }
}

// MARK: - Scroll & Card ID Namespacing for Recursive Embeds (PA-457)

/// Pure Foundation helper that keeps parent-note `ScrollViewReader` IDs unchanged at depth 0
/// while strictly namespacing nested embed block, heading, and rich-card IDs (`depth >= 1`)
/// so Find, Outline, heading-anchor, and Backlink jumps always target the parent note.
public enum NativeNoteScrollIDNamespace {
    /// Reserved prefix for nested embed IDs. Contains `:` which never appears in `"note-block-N"`
    /// or normalized heading slugs/IDs (`[a-z0-9-]`), preventing any parent/embed collision.
    public static let embedPrefix = "note-embed:"

    /// Builds a hierarchical embed scope key chaining parent scope, target path, optional heading,
    /// depth, and optional parent block/item slot so sibling embeds and nested depth 2/3 paths
    /// (including diamond embed graphs) always map to distinct namespaces.
    public static func childScope(
        parentScope: String?,
        targetPath: String,
        heading: String? = nil,
        depth: Int,
        slotKey: String? = nil
    ) -> String {
        let cleanPath = targetPath
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
        let cleanHeading = heading?
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased() ?? ""
        let cleanSlot = slotKey?
            .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        var hop = "d\(max(1, depth))[\(cleanPath)"
        if !cleanHeading.isEmpty {
            hop += "#\(cleanHeading)"
        }
        if !cleanSlot.isEmpty {
            hop += "@\(cleanSlot)"
        }
        hop += "]"
        if let parentScope, !parentScope.isEmpty {
            return "\(parentScope)/\(hop)"
        }
        return hop
    }

    /// Returns the `ScrollViewReader` ID for a rendered rich note block.
    /// - Depth `<= 0` (parent note): returns `"note-block-\(blockIndex)"` unchanged.
    /// - Depth `> 0` (nested embed): returns a strictly namespaced ID under `embedPrefix`.
    public static func blockScrollID(
        blockIndex: Int,
        embedDepth: Int,
        embedScope: String? = nil,
        sourcePath: String? = nil
    ) -> String {
        if embedDepth <= 0 {
            return "note-block-\(blockIndex)"
        }
        let scope = resolvedEmbedScope(
            embedDepth: embedDepth,
            embedScope: embedScope,
            sourcePath: sourcePath
        )
        return "\(embedPrefix)\(scope):block-\(blockIndex)"
    }

    /// Returns the `ScrollViewReader` ID for a rendered Markdown heading.
    /// - Depth `<= 0` (parent note): returns `headingID ?? anchorSlug` unchanged.
    /// - Depth `> 0` (nested embed): returns a strictly namespaced ID under `embedPrefix`.
    public static func headingScrollID(
        headingID: String?,
        anchorSlug: String,
        embedDepth: Int,
        embedScope: String? = nil,
        sourcePath: String? = nil
    ) -> String {
        let base = headingID ?? anchorSlug
        if embedDepth <= 0 {
            return base
        }
        let scope = resolvedEmbedScope(
            embedDepth: embedDepth,
            embedScope: embedScope,
            sourcePath: sourcePath
        )
        return "\(embedPrefix)\(scope):heading-\(base)"
    }

    /// Returns a unique card ID for Mermaid/KaTeX rich blocks in parent notes and nested embeds.
    public static func richCardBlockID(
        kind: String,
        blockIndex: Int,
        embedDepth: Int,
        embedScope: String? = nil,
        sourcePath: String? = nil
    ) -> String {
        if embedDepth <= 0 {
            return "note-\(kind)-0-\(blockIndex)"
        }
        let scope = resolvedEmbedScope(
            embedDepth: embedDepth,
            embedScope: embedScope,
            sourcePath: sourcePath
        )
        return "\(embedPrefix)\(scope):\(kind)-\(blockIndex)"
    }

    private static func resolvedEmbedScope(
        embedDepth: Int,
        embedScope: String?,
        sourcePath: String?
    ) -> String {
        if let embedScope, !embedScope.isEmpty {
            return embedScope
        }
        let fallbackPath = (sourcePath ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
        return "d\(max(1, embedDepth))[\(fallbackPath)]"
    }
}

// MARK: - Rich Note Document Parser (Exact Line Ranges + Mermaid + KaTeX + Unique Heading IDs)

public struct NativeRichNoteBlock: Identifiable, Equatable, Hashable, Sendable {
    public let id: Int
    public let segment: NativeRichBlockSegment
    public let lineRange: ClosedRange<Int>
    /// Unique occurrence heading ID (`slug` or `slug-N`) when `segment` is a `.heading`.
    public let headingID: String?

    public init(
        id: Int,
        segment: NativeRichBlockSegment,
        lineRange: ClosedRange<Int>,
        headingID: String? = nil
    ) {
        self.id = id
        self.segment = segment
        self.lineRange = lineRange
        self.headingID = headingID
    }
}

public struct ParsedNativeRichNoteDocument: Equatable, Sendable {
    public let frontmatter: NativeNoteFrontmatter
    public let blocks: [NativeRichNoteBlock]

    public init(frontmatter: NativeNoteFrontmatter, blocks: [NativeRichNoteBlock]) {
        self.frontmatter = frontmatter
        self.blocks = blocks
    }

    /// Returns the index in `blocks` covering 1-based `line` (or nearest preceding block).
    public func blockIndex(forLine line: Int) -> Int? {
        guard line >= 1, !blocks.isEmpty else { return nil }
        if let exact = blocks.firstIndex(where: { $0.lineRange.contains(line) }) {
            return exact
        }
        var nearestBefore: Int?
        for (idx, block) in blocks.enumerated() {
            if block.lineRange.lowerBound <= line {
                nearestBefore = idx
            } else {
                break
            }
        }
        return nearestBefore ?? 0
    }

    /// Returns the index in `blocks` matching a unique outline `headingID`.
    public func blockIndex(forHeadingID headingID: String) -> Int? {
        blocks.firstIndex { $0.headingID == headingID }
    }

    /// Returns the first heading index matching `anchorSlug`.
    public func blockIndex(forAnchorSlug anchorSlug: String) -> Int? {
        blocks.firstIndex { block in
            if case .markdown(.heading(_, _, let slug)) = block.segment {
                return slug == anchorSlug
            }
            return false
        }
    }
}

/// Parses a Markdown note into rich blocks (standard blocks + Mermaid diagrams + display math)
/// while strictly preserving exact 1-based line numbers for checklist toggling, backlink jumps,
/// Outline/TOC navigation, and in-note Find.
public enum NativeNoteRichDocumentParser {
    public static func parse(
        _ raw: String,
        parseFrontmatter shouldParseFrontmatter: Bool = true,
        parseObsidianInline: Bool = true
    ) -> ParsedNativeRichNoteDocument {
        guard !raw.isEmpty else {
            return ParsedNativeRichNoteDocument(frontmatter: NativeNoteFrontmatter(), blocks: [])
        }

        let normalized = raw
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
        let allLines = normalized.components(separatedBy: "\n")
        let (frontmatter, startIdx) = shouldParseFrontmatter
            ? NativeNoteMarkdownParser.parseFrontmatter(from: normalized)
            : (NativeNoteFrontmatter(), 0)

        var rawSegments: [(segment: NativeRichBlockSegment, lineRange: ClosedRange<Int>)] = []

        if !NativeChatMermaidDetector.hasRichContentHints(in: normalized) {
            let parsed = NativeNoteMarkdownParser.parse(
                normalized,
                parseFrontmatter: shouldParseFrontmatter,
                parseObsidianInline: parseObsidianInline
            )
            for (idx, block) in parsed.blocks.enumerated() {
                let range = idx < parsed.blockLineRanges.count ? parsed.blockLineRanges[idx] : 1...1
                rawSegments.append((.markdown(block), range))
            }
        } else {
            var markdownBuffer: [String] = []
            var bufferStartLine: Int = startIdx + 1

            func flushBuffer() {
                guard !markdownBuffer.isEmpty else { return }
                let chunk = markdownBuffer.joined(separator: "\n")
                let startLine = bufferStartLine
                markdownBuffer.removeAll(keepingCapacity: true)
                let parsed = NativeNoteMarkdownParser.parse(
                    chunk,
                    parseFrontmatter: false,
                    parseObsidianInline: parseObsidianInline,
                    startingLineNumber: startLine
                )
                for (bIdx, block) in parsed.blocks.enumerated() {
                    let range = bIdx < parsed.blockLineRanges.count
                        ? parsed.blockLineRanges[bIdx]
                        : startLine...startLine
                    rawSegments.append((.markdown(block), range))
                }
            }

            var idx = startIdx
            while idx < allLines.count {
                let rawLine = allLines[idx]
                let trimmed = rawLine.trimmingCharacters(in: .whitespaces)
                let lineNum = idx + 1

                if let fence = parseFenceOpen(trimmed) {
                    var bodyLines: [String] = []
                    var scanIdx = idx + 1
                    var isClosed = false
                    while scanIdx < allLines.count {
                        let candidate = allLines[scanIdx]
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
                        flushBuffer()
                        let endLine = max(lineNum, scanIdx)
                        rawSegments.append((
                            .mermaidDiagram(source: bodyLines.joined(separator: "\n"), isComplete: isClosed),
                            lineNum...endLine
                        ))
                    } else {
                        if markdownBuffer.isEmpty {
                            bufferStartLine = lineNum
                        }
                        for lIdx in idx..<scanIdx {
                            markdownBuffer.append(allLines[lIdx])
                        }
                    }
                    idx = scanIdx
                    continue
                }

                if let blockMath = NativeChatMathParser.matchBlockMath(in: allLines, startIndex: idx) {
                    flushBuffer()
                    let endLine = max(lineNum, blockMath.nextIndex)
                    rawSegments.append((.mathBlock(tex: blockMath.tex), lineNum...endLine))
                    idx = blockMath.nextIndex
                    continue
                }

                if markdownBuffer.isEmpty {
                    bufferStartLine = lineNum
                }
                markdownBuffer.append(rawLine)
                idx += 1
            }
            flushBuffer()
        }

        // Assign deterministic unique heading occurrence IDs matching `NativeNoteOutlineExtractor`.
        var slugCounts: [String: Int] = [:]
        var finalBlocks: [NativeRichNoteBlock] = []
        finalBlocks.reserveCapacity(rawSegments.count)
        for (idx, item) in rawSegments.enumerated() {
            var headingID: String?
            if case .markdown(.heading(_, let text, _)) = item.segment {
                let cleaned = NativeNoteOutlineExtractor.cleanATXHeadingTail(text)
                let slug = NativeWikilinkResolver.headingSlug(cleaned.isEmpty ? text : cleaned)
                let count = slugCounts[slug, default: 0]
                slugCounts[slug] = count + 1
                headingID = count == 0 ? slug : "\(slug)-\(count)"
            }
            finalBlocks.append(NativeRichNoteBlock(
                id: idx,
                segment: item.segment,
                lineRange: item.lineRange,
                headingID: headingID
            ))
        }

        return ParsedNativeRichNoteDocument(frontmatter: frontmatter, blocks: finalBlocks)
    }

    private static func parseFenceOpen(_ trimmed: String) -> (char: Character, count: Int, language: String?)? {
        guard let first = trimmed.first, first == "`" || first == "~" else { return nil }
        var count = 0
        for ch in trimmed {
            if ch == first { count += 1 } else { break }
        }
        guard count >= 3 else { return nil }
        let rest = trimmed.dropFirst(count).trimmingCharacters(in: .whitespaces)
        if first == "`" && rest.contains("`") { return nil }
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

// MARK: - Outline / Table of Contents Extractor (PA-457)

public struct NativeNoteOutlineHeading: Identifiable, Equatable, Hashable, Sendable {
    public let id: String
    public let level: Int
    public let text: String
    public let rawText: String
    public let slug: String
    public let slugIndex: Int
    public let lineNumber: Int
    public let utf16Offset: Int
    public let hasChildren: Bool
    public let parentIndex: Int?
    public let blockIndex: Int?

    public init(
        id: String,
        level: Int,
        text: String,
        rawText: String,
        slug: String,
        slugIndex: Int,
        lineNumber: Int,
        utf16Offset: Int,
        hasChildren: Bool = false,
        parentIndex: Int? = nil,
        blockIndex: Int? = nil
    ) {
        self.id = id
        self.level = level
        self.text = text
        self.rawText = rawText
        self.slug = slug
        self.slugIndex = slugIndex
        self.lineNumber = lineNumber
        self.utf16Offset = utf16Offset
        self.hasChildren = hasChildren
        self.parentIndex = parentIndex
        self.blockIndex = blockIndex
    }
}

/// Pure Swift port of `apps/web/src/notes/outline.ts` extracting ATX (`#`..`######`)
/// and Setext (`===`/`---`) headings while skipping YAML frontmatter and fenced code blocks.
public enum NativeNoteOutlineExtractor {
    private struct SourceLine {
        let number: Int
        let utf16Offset: Int
        let text: String
    }

    public static func extract(
        from markdown: String,
        richDocument: ParsedNativeRichNoteDocument? = nil
    ) -> [NativeNoteOutlineHeading] {
        guard !markdown.isEmpty else { return [] }
        let lines = splitLinesWithUTF16Offsets(markdown)
        guard !lines.isEmpty else { return [] }

        let fmEndIdx = findFrontmatterEndIndex(lines)
        let startIdx = fmEndIdx >= 0 ? fmEndIdx + 1 : 0

        var activeFenceChar: Character?
        var activeFenceLen = 0
        var paragraphLines: [SourceLine] = []

        struct RawHeading {
            let level: Int
            let rawText: String
            let lineNumber: Int
            let utf16Offset: Int
        }
        var rawHeadings: [RawHeading] = []

        for idx in startIdx..<lines.count {
            let line = lines[idx]
            let text = line.text
            let trimmed = text.trimmingCharacters(in: .whitespaces)

            if let fenceChar = activeFenceChar {
                let leadSpaces = text.prefix { $0 == " " }.count
                if leadSpaces <= 3 {
                    let afterLead = text.dropFirst(leadSpaces)
                    let closeCount = afterLead.prefix { $0 == fenceChar }.count
                    if closeCount >= activeFenceLen
                        && afterLead.dropFirst(closeCount).trimmingCharacters(in: .whitespaces).isEmpty {
                        activeFenceChar = nil
                        activeFenceLen = 0
                    }
                }
                continue
            }

            if trimmed.isEmpty {
                paragraphLines.removeAll()
                continue
            }

            // Setext underline (`===` or `---`) immediately following a paragraph
            if !paragraphLines.isEmpty, let setextLevel = parseSetextUnderline(text) {
                let firstLine = paragraphLines[0]
                let combined = paragraphLines
                    .map { $0.text.trimmingCharacters(in: .whitespaces) }
                    .joined(separator: " ")
                    .trimmingCharacters(in: .whitespaces)
                if !combined.isEmpty {
                    rawHeadings.append(RawHeading(
                        level: setextLevel,
                        rawText: combined,
                        lineNumber: firstLine.number,
                        utf16Offset: firstLine.utf16Offset
                    ))
                }
                paragraphLines.removeAll()
                continue
            }

            // Fenced code opener
            if let fence = parseFenceOpenLine(text) {
                activeFenceChar = fence.char
                activeFenceLen = fence.len
                paragraphLines.removeAll()
                continue
            }

            // ATX heading (`#`..`######`)
            if let atx = parseATXHeadingLine(text) {
                rawHeadings.append(RawHeading(
                    level: atx.level,
                    rawText: atx.text,
                    lineNumber: line.number,
                    utf16Offset: line.utf16Offset
                ))
                paragraphLines.removeAll()
                continue
            }

            // Non-paragraph constructs reset Setext accumulation
            if text.hasPrefix("    ") || text.hasPrefix("\t")
                || isThematicBreak(trimmed)
                || trimmed.hasPrefix(">")
                || isListItemLine(trimmed) {
                paragraphLines.removeAll()
                continue
            }

            paragraphLines.append(line)
        }

        // Build deterministic slugs, unique occurrence IDs, hierarchy, and block indices.
        var slugCounts: [String: Int] = [:]
        var parentIndices = [Int?](repeating: nil, count: rawHeadings.count)
        var hasChildrenFlags = [Bool](repeating: false, count: rawHeadings.count)
        var stack: [(index: Int, level: Int)] = []

        for i in rawHeadings.indices {
            let level = rawHeadings[i].level
            while let last = stack.last, last.level >= level {
                stack.removeLast()
            }
            if let parent = stack.last {
                parentIndices[i] = parent.index
                hasChildrenFlags[parent.index] = true
            }
            stack.append((i, level))
        }

        var result: [NativeNoteOutlineHeading] = []
        result.reserveCapacity(rawHeadings.count)
        for (idx, item) in rawHeadings.enumerated() {
            let slug = NativeWikilinkResolver.headingSlug(item.rawText)
            let slugIdx = slugCounts[slug, default: 0]
            slugCounts[slug] = slugIdx + 1
            let id = slugIdx == 0 ? slug : "\(slug)-\(slugIdx)"
            let blockIdx = richDocument?.blockIndex(forHeadingID: id)
                ?? richDocument?.blockIndex(forLine: item.lineNumber)
            result.append(NativeNoteOutlineHeading(
                id: id,
                level: item.level,
                text: stripHeadingMarkdown(item.rawText),
                rawText: item.rawText,
                slug: slug,
                slugIndex: slugIdx,
                lineNumber: item.lineNumber,
                utf16Offset: item.utf16Offset,
                hasChildren: hasChildrenFlags[idx],
                parentIndex: parentIndices[idx],
                blockIndex: blockIdx
            ))
        }
        return result
    }

    public static func isHeadingVisible(
        in headings: [NativeNoteOutlineHeading],
        at index: Int,
        collapsedIDs: Set<String>
    ) -> Bool {
        guard index >= 0 && index < headings.count else { return false }
        var cursor = headings[index].parentIndex
        while let parentIdx = cursor, parentIdx >= 0 && parentIdx < headings.count {
            let parent = headings[parentIdx]
            if collapsedIDs.contains(parent.id) {
                return false
            }
            cursor = parent.parentIndex
        }
        return true
    }

    public static func collapseToLevel(
        headings: [NativeNoteOutlineHeading],
        maxLevel: Int
    ) -> Set<String> {
        var collapsed: Set<String> = []
        for h in headings where h.hasChildren && h.level >= maxLevel {
            collapsed.insert(h.id)
        }
        return collapsed
    }

    public static func cleanATXHeadingTail(_ rawTail: String) -> String {
        let trimmed = rawTail.trimmingCharacters(in: .whitespaces)
        guard !trimmed.isEmpty else { return "" }
        if trimmed.allSatisfy({ $0 == "#" }) { return "" }
        // Strip optional CommonMark closing ` ###` preceded by space/tab.
        var end = trimmed.endIndex
        while end > trimmed.startIndex && trimmed[trimmed.index(before: end)] == "#" {
            end = trimmed.index(before: end)
        }
        if end < trimmed.endIndex && end > trimmed.startIndex {
            let beforeHashes = trimmed[trimmed.index(before: end)]
            if beforeHashes == " " || beforeHashes == "\t" {
                return String(trimmed[..<end]).trimmingCharacters(in: .whitespaces)
            }
        }
        return trimmed
    }

    public static func stripHeadingMarkdown(_ raw: String) -> String {
        var out = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        // Images `![alt](url)` -> `alt`
        out = replacingRegex(out, pattern: "!\\[([^\\]]*)\\]\\([^)]*\\)", template: "$1")
        // Links `[label](url)` -> `label`
        out = replacingRegex(out, pattern: "\\[([^\\]]+)\\]\\([^)]*\\)", template: "$1")
        // Wikilinks / embeds `[[target|alias]]` -> `alias`, `[[target]]` -> `target`
        if let wikiRe = try? NSRegularExpression(pattern: "!?\\[\\[([^\\[\\]]+)\\]\\]") {
            let ns = out as NSString
            let matches = wikiRe.matches(in: out, range: NSRange(location: 0, length: ns.length))
            var rebuilt = out
            for match in matches.reversed() {
                guard match.numberOfRanges >= 2 else { continue }
                let inner = ns.substring(with: match.range(at: 1))
                let parsed = NativeWikilinkResolver.parseInner(inner)
                let replacement = parsed.alias ?? (parsed.targetPath.isEmpty ? inner : parsed.targetPath)
                if let range = Range(match.range, in: rebuilt) {
                    rebuilt.replaceSubrange(range, with: replacement)
                }
            }
            out = rebuilt
        }
        out = replacingRegex(out, pattern: "`+([^`]+)`+", template: "$1")
        out = replacingRegex(out, pattern: "~~([^~]+)~~", template: "$1")
        out = replacingRegex(out, pattern: "\\*{1,3}([^*]+)\\*{1,3}", template: "$1")
        out = replacingRegex(out, pattern: "</?[a-zA-Z][^>]*>", template: "")
        out = replacingRegex(out, pattern: "\\s+", template: " ").trimmingCharacters(in: .whitespaces)
        return out.isEmpty ? raw.trimmingCharacters(in: .whitespacesAndNewlines) : out
    }

    private static func replacingRegex(_ input: String, pattern: String, template: String) -> String {
        guard let re = try? NSRegularExpression(pattern: pattern) else { return input }
        let range = NSRange(location: 0, length: (input as NSString).length)
        return re.stringByReplacingMatches(in: input, range: range, withTemplate: template)
    }

    private static func splitLinesWithUTF16Offsets(_ source: String) -> [SourceLine] {
        let ns = source as NSString
        let total = ns.length
        var lines: [SourceLine] = []
        var lineStart = 0
        var lineNumber = 1
        var i = 0
        while i < total {
            if ns.character(at: i) == 10 { // '\n'
                let end = (i > lineStart && ns.character(at: i - 1) == 13) ? i - 1 : i
                lines.append(SourceLine(
                    number: lineNumber,
                    utf16Offset: lineStart,
                    text: ns.substring(with: NSRange(location: lineStart, length: end - lineStart))
                ))
                lineNumber += 1
                lineStart = i + 1
            }
            i += 1
        }
        if lineStart <= total {
            let end = (total > lineStart && ns.character(at: total - 1) == 13) ? total - 1 : total
            lines.append(SourceLine(
                number: lineNumber,
                utf16Offset: lineStart,
                text: ns.substring(with: NSRange(location: lineStart, length: end - lineStart))
            ))
        }
        return lines
    }

    private static func findFrontmatterEndIndex(_ lines: [SourceLine]) -> Int {
        guard lines.count >= 2 else { return -1 }
        let first = lines[0].text.hasPrefix("\u{FEFF}") ? String(lines[0].text.dropFirst()) : lines[0].text
        guard first.trimmingCharacters(in: .whitespaces) == "---" else { return -1 }
        for i in 1..<lines.count {
            let t = lines[i].text.trimmingCharacters(in: .whitespaces)
            if t == "---" || t == "..." {
                return i
            }
        }
        return -1
    }

    private static func parseATXHeadingLine(_ line: String) -> (level: Int, text: String)? {
        let lead = line.prefix { $0 == " " }.count
        guard lead <= 3 else { return nil }
        let rest = line.dropFirst(lead)
        let hashes = rest.prefix { $0 == "#" }
        guard (1...6).contains(hashes.count) else { return nil }
        let afterHashes = rest.dropFirst(hashes.count)
        guard afterHashes.isEmpty || afterHashes.first == " " || afterHashes.first == "\t" else {
            return nil
        }
        let cleaned = cleanATXHeadingTail(String(afterHashes))
        guard !cleaned.isEmpty else { return nil }
        return (hashes.count, cleaned)
    }

    private static func parseSetextUnderline(_ line: String) -> Int? {
        let lead = line.prefix { $0 == " " }.count
        guard lead <= 3 else { return nil }
        let trimmed = line.dropFirst(lead).trimmingCharacters(in: .whitespaces)
        guard !trimmed.isEmpty, let first = trimmed.first, first == "=" || first == "-" else {
            return nil
        }
        guard trimmed.allSatisfy({ $0 == first }) else { return nil }
        return first == "=" ? 1 : 2
    }

    private static func parseFenceOpenLine(_ line: String) -> (char: Character, len: Int)? {
        let lead = line.prefix { $0 == " " }.count
        guard lead <= 3 else { return nil }
        let rest = line.dropFirst(lead)
        guard let first = rest.first, first == "`" || first == "~" else { return nil }
        let len = rest.prefix { $0 == first }.count
        guard len >= 3 else { return nil }
        let info = rest.dropFirst(len)
        if first == "`" && info.contains("`") { return nil }
        return (first, len)
    }

    private static func isThematicBreak(_ trimmed: String) -> Bool {
        let compact = trimmed.filter { !$0.isWhitespace }
        guard compact.count >= 3, let first = compact.first, first == "-" || first == "*" || first == "_" else {
            return false
        }
        return compact.allSatisfy { $0 == first }
    }

    private static func isListItemLine(_ trimmed: String) -> Bool {
        if trimmed.hasPrefix("- ") || trimmed.hasPrefix("* ") || trimmed.hasPrefix("+ ")
            || trimmed.hasPrefix("-\t") || trimmed.hasPrefix("*\t") || trimmed.hasPrefix("+\t") {
            return true
        }
        let digits = trimmed.prefix { $0.isNumber }
        guard !digits.isEmpty && digits.count <= 9 else { return false }
        let after = trimmed.dropFirst(digits.count)
        guard let delim = after.first, delim == "." || delim == ")" else { return false }
        let afterDelim = after.dropFirst()
        return afterDelim.first == " " || afterDelim.first == "\t"
    }
}

// MARK: - In-Note Find Engine (Read Mode & Edit Mode, PA-457)

public struct NativeNoteFindMatch: Identifiable, Equatable, Hashable, Sendable {
    public var id: Int { index }
    public let index: Int
    public let utf16Location: Int
    public let utf16Length: Int
    public let lineNumber: Int

    public init(index: Int, utf16Location: Int, utf16Length: Int, lineNumber: Int) {
        self.index = index
        self.utf16Location = utf16Location
        self.utf16Length = utf16Length
        self.lineNumber = lineNumber
    }

    public var nsRange: NSRange {
        NSRange(location: utf16Location, length: utf16Length)
    }
}

public struct NativeNoteReadFindMatch: Identifiable, Equatable, Hashable, Sendable {
    public var id: Int { index }
    public let index: Int
    public let blockIndex: Int
    public let lineNumber: Int
    public let utf16LocationInBlock: Int
    public let utf16Length: Int

    public init(
        index: Int,
        blockIndex: Int,
        lineNumber: Int,
        utf16LocationInBlock: Int,
        utf16Length: Int
    ) {
        self.index = index
        self.blockIndex = blockIndex
        self.lineNumber = lineNumber
        self.utf16LocationInBlock = utf16LocationInBlock
        self.utf16Length = utf16Length
    }
}

/// Pure, Foundation-only in-note search engine matching `apps/web/src/notes/note-find.ts`.
public enum NativeNoteFindEngine {
    public static let maxMatches = 2000

    /// Finds all non-overlapping case-insensitive occurrences of `query` in `text`.
    /// Whitespace-only or empty queries always return `[]`.
    public static func findMatches(
        in text: String,
        query: String,
        maxMatches: Int = maxMatches
    ) -> [NativeNoteFindMatch] {
        guard !text.isEmpty,
              !query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              maxMatches > 0 else {
            return []
        }

        let ns = text as NSString
        let fullLength = ns.length
        guard fullLength > 0 else { return [] }

        var matches: [NativeNoteFindMatch] = []
        var searchLocation = 0
        var currentLine = 1
        var countedUpTo = 0

        while searchLocation < fullLength && matches.count < maxMatches {
            let searchRange = NSRange(location: searchLocation, length: fullLength - searchLocation)
            let found = ns.range(of: query, options: [.caseInsensitive], range: searchRange)
            guard found.location != NSNotFound, found.length > 0 else { break }

            while countedUpTo < found.location {
                if ns.character(at: countedUpTo) == 10 {
                    currentLine += 1
                }
                countedUpTo += 1
            }

            matches.append(NativeNoteFindMatch(
                index: matches.count,
                utf16Location: found.location,
                utf16Length: found.length,
                lineNumber: currentLine
            ))
            searchLocation = NSMaxRange(found)
        }

        return matches
    }

    /// Finds all non-overlapping case-insensitive matches across the rendered blocks of a
    /// `ParsedNativeRichNoteDocument` for Read-mode highlighting and smooth scroll-to-match.
    public static func findReadModeMatches(
        in document: ParsedNativeRichNoteDocument,
        query: String,
        maxMatches: Int = maxMatches
    ) -> [NativeNoteReadFindMatch] {
        guard !query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              maxMatches > 0 else {
            return []
        }

        var results: [NativeNoteReadFindMatch] = []
        for (blockIdx, block) in document.blocks.enumerated() {
            guard results.count < maxMatches else { break }
            let text = searchableText(for: block.segment)
            guard !text.isEmpty else { continue }
            let ns = text as NSString
            let len = ns.length
            var searchLoc = 0
            while searchLoc < len && results.count < maxMatches {
                let found = ns.range(
                    of: query,
                    options: [.caseInsensitive],
                    range: NSRange(location: searchLoc, length: len - searchLoc)
                )
                guard found.location != NSNotFound, found.length > 0 else { break }
                results.append(NativeNoteReadFindMatch(
                    index: results.count,
                    blockIndex: blockIdx,
                    lineNumber: block.lineRange.lowerBound,
                    utf16LocationInBlock: found.location,
                    utf16Length: found.length
                ))
                searchLoc = NSMaxRange(found)
            }
        }
        return results
    }

    /// Steps `currentIndex` forward (`delta = 1`) or backward (`delta = -1`) with wrap-around.
    /// Returns `-1` when `matchCount <= 0`.
    public static func stepIndex(current: Int, matchCount: Int, delta: Int) -> Int {
        guard matchCount > 0 else { return -1 }
        if current < 0 || current >= matchCount {
            return delta >= 0 ? 0 : matchCount - 1
        }
        return ((current + delta) % matchCount + matchCount) % matchCount
    }

    /// Formats the compact match counter badge (e.g. `"3 / 12"`, `"0 / 0"`).
    public static func formatCounter(activeIndex: Int, totalCount: Int, query: String) -> String {
        guard !query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return "" }
        guard totalCount > 0 else { return "0 / 0" }
        let clamped = max(0, min(totalCount - 1, activeIndex))
        return "\(clamped + 1) / \(totalCount)"
    }

    /// Extracts visible searchable text for a rich note block so Read-mode match counts
    /// align cleanly with rendered text.
    public static func searchableText(for segment: NativeRichBlockSegment) -> String {
        switch segment {
        case .mermaidDiagram(let source, _):
            return source
        case .mathBlock(let tex):
            return tex
        case .markdown(let block):
            switch block {
            case .heading(_, let text, _):
                return text
            case .paragraph(let segs), .blockquote(let segs), .bulletItem(let segs, _):
                return inlinePlainText(segs)
            case .checklistItem(_, _, _, let segs, _):
                return inlinePlainText(segs)
            case .numberedItem(_, let segs, _):
                return inlinePlainText(segs)
            case .codeBlock(_, let code):
                return code
            case .table(let headers, _, let rows):
                var parts: [String] = headers.map(inlinePlainText)
                for row in rows {
                    parts.append(contentsOf: row.map(inlinePlainText))
                }
                return parts.joined(separator: " ")
            case .callout(_, let title, _, _, let bodyLines):
                return ([title] + bodyLines).joined(separator: "\n")
            case .divider:
                return ""
            }
        }
    }

    private static func inlinePlainText(_ segments: [NativeMarkdownInlineSegment]) -> String {
        segments.map { seg in
            switch seg {
            case .text(let s): return s
            case .wikilink(_, let display, _, _, _): return display
            case .tag(let tag): return "#\(tag)"
            }
        }.joined()
    }
}

// MARK: - Back / Forward Navigation History & Clickable Path Breadcrumbs (PA-457)

/// Browser-style per-vault Back / Forward navigation history stack (mirroring
/// `apps/web/src/notes/note-nav-history.ts`), strictly memory-only.
public struct NativeNoteNavHistory: Equatable, Hashable, Sendable {
    public static let defaultMaxEntries = 100
    public static let empty = NativeNoteNavHistory(entries: [], currentIndex: -1)

    public let entries: [String]
    /// Active index in `entries`, or `-1` when `entries` is empty.
    public let currentIndex: Int

    public init(entries: [String], currentIndex: Int) {
        if entries.isEmpty {
            self.entries = []
            self.currentIndex = -1
        } else {
            self.entries = entries
            self.currentIndex = max(0, min(entries.count - 1, currentIndex))
        }
    }

    public static func single(_ path: String) -> NativeNoteNavHistory {
        guard !path.isEmpty else { return .empty }
        return NativeNoteNavHistory(entries: [path], currentIndex: 0)
    }

    public var isEmpty: Bool { entries.isEmpty }
    public var canGoBack: Bool { currentIndex > 0 }
    public var canGoForward: Bool { currentIndex >= 0 && currentIndex < entries.count - 1 }

    public var currentPath: String? {
        guard currentIndex >= 0 && currentIndex < entries.count else { return nil }
        return entries[currentIndex]
    }

    public var peekBackPath: String? {
        canGoBack ? entries[currentIndex - 1] : nil
    }

    public var peekForwardPath: String? {
        canGoForward ? entries[currentIndex + 1] : nil
    }

    /// Entries strictly behind `currentIndex` (matches legacy `navigationBackstack`).
    public var backEntries: [String] {
        guard currentIndex > 0 else { return [] }
        return Array(entries[0..<currentIndex])
    }

    /// Entries strictly ahead of `currentIndex` (forward stack).
    public var forwardEntries: [String] {
        guard canGoForward else { return [] }
        return Array(entries[(currentIndex + 1)...])
    }

    /// Records visiting `targetPath`, truncating any forward entries when stepped back
    /// and deduplicating adjacent visits to the already-current path.
    public func pushing(_ targetPath: String, maxEntries: Int = defaultMaxEntries) -> NativeNoteNavHistory {
        guard !targetPath.isEmpty else { return self }
        if currentPath == targetPath {
            return self
        }
        let limit = max(1, maxEntries)
        let base = currentIndex >= 0 ? Array(entries[0...currentIndex]) : []
        var appended = base + [targetPath]
        if appended.count > limit {
            appended.removeFirst(appended.count - limit)
        }
        return NativeNoteNavHistory(entries: appended, currentIndex: appended.count - 1)
    }

    /// Steps one position backward (`delta = -1`) or forward (`delta = +1`), preserving forward entries.
    public func stepping(_ delta: Int) -> (history: NativeNoteNavHistory, path: String)? {
        jumping(to: currentIndex + delta)
    }

    /// Jumps directly to `targetIndex`, preserving all forward entries.
    public func jumping(to targetIndex: Int) -> (history: NativeNoteNavHistory, path: String)? {
        guard targetIndex >= 0,
              targetIndex < entries.count,
              targetIndex != currentIndex else {
            return nil
        }
        let target = entries[targetIndex]
        return (NativeNoteNavHistory(entries: entries, currentIndex: targetIndex), target)
    }

    /// Remaps stored paths in place after a file or folder rename, deduplicating adjacent collisions.
    public func remappingRenamed(fromPath: String, toPath: String) -> NativeNoteNavHistory {
        guard !fromPath.isEmpty, !toPath.isEmpty, fromPath != toPath, !entries.isEmpty else {
            return self
        }
        var changed = false
        let mapped = entries.compactMap { entry -> String? in
            let next = NativeNotesTreePathHelper.remapPathOnRename(entry, fromPath: fromPath, toPath: toPath)
            if next != entry { changed = true }
            return next
        }
        guard changed else { return self }
        return Self.dedupeAdjacent(entries: mapped, activeIndex: currentIndex)
    }

    /// Removes deleted paths (or descendants of a deleted folder), collapsing adjacent duplicates.
    public func removingDeleted(_ deletedPath: String) -> NativeNoteNavHistory {
        guard !deletedPath.isEmpty, !entries.isEmpty else { return self }
        var kept: [String] = []
        var nextIndex = -1
        var removedAny = false

        for (i, entry) in entries.enumerated() {
            if NativeNotesTreePathHelper.isPathEqualOrDescendant(entry, of: deletedPath) {
                removedAny = true
                continue
            }
            if kept.last != entry {
                kept.append(entry)
            }
            if i <= currentIndex {
                nextIndex = kept.count - 1
            }
        }
        guard removedAny else { return self }
        guard !kept.isEmpty else { return .empty }
        return NativeNoteNavHistory(entries: kept, currentIndex: max(0, nextIndex))
    }

    private static func dedupeAdjacent(entries: [String], activeIndex: Int) -> NativeNoteNavHistory {
        guard !entries.isEmpty else { return .empty }
        var deduped: [String] = []
        var nextIndex = -1
        for (i, entry) in entries.enumerated() {
            if deduped.last != entry {
                deduped.append(entry)
            }
            if i <= activeIndex {
                nextIndex = deduped.count - 1
            }
        }
        return NativeNoteNavHistory(entries: deduped, currentIndex: max(0, nextIndex))
    }
}

public enum NativeNotePathBreadcrumbKind: Equatable, Hashable, Sendable {
    case vault
    case folder
    case note
}

public struct NativeNotePathBreadcrumb: Identifiable, Equatable, Hashable, Sendable {
    public let id: String
    public let kind: NativeNotePathBreadcrumbKind
    public let label: String
    /// Vault-relative folder path (`""` for vault root, `"Projects/2026"` for nested folders).
    public let folderPath: String
    /// Vault-relative note path for `.note` items (`nil` for vault/folder crumbs).
    public let notePath: String?
    public let isCurrent: Bool

    public init(
        id: String,
        kind: NativeNotePathBreadcrumbKind,
        label: String,
        folderPath: String,
        notePath: String? = nil,
        isCurrent: Bool = false
    ) {
        self.id = id
        self.kind = kind
        self.label = label
        self.folderPath = folderPath
        self.notePath = notePath
        self.isCurrent = isCurrent
    }
}

/// Builds clickable folder/note breadcrumbs (`Vault › Folder › Subfolder › Note`)
/// displayed at the top of the native note reader (`PA-457`).
public enum NativeNotePathBreadcrumbBuilder {
    public static func build(vaultName: String?, notePath: String) -> [NativeNotePathBreadcrumb] {
        guard let cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(notePath) else {
            return []
        }
        var items: [NativeNotePathBreadcrumb] = []
        let cleanVault = vaultName?.trimmingCharacters(in: .whitespacesAndNewlines)
        if let cleanVault, !cleanVault.isEmpty {
            items.append(NativeNotePathBreadcrumb(
                id: "vault",
                kind: .vault,
                label: cleanVault,
                folderPath: "",
                notePath: nil,
                isCurrent: false
            ))
        }

        let segments = cleanPath.split(separator: "/").map(String.init)
        var runningFolder = ""
        for (idx, seg) in segments.enumerated() {
            let isLast = idx == segments.count - 1
            if isLast {
                items.append(NativeNotePathBreadcrumb(
                    id: "note:\(cleanPath)",
                    kind: .note,
                    label: NativeNotesPathPolicy.displayTitle(for: cleanPath),
                    folderPath: runningFolder,
                    notePath: cleanPath,
                    isCurrent: true
                ))
            } else {
                runningFolder = runningFolder.isEmpty ? seg : "\(runningFolder)/\(seg)"
                items.append(NativeNotePathBreadcrumb(
                    id: "folder:\(runningFolder)",
                    kind: .folder,
                    label: seg,
                    folderPath: runningFolder,
                    notePath: nil,
                    isCurrent: false
                ))
            }
        }
        return items
    }
}

// MARK: - NativeNotesBrowserStore Rich Reader Extensions (Back/Forward History & Embedded Notes)

@MainActor
public extension NativeNotesBrowserStore {
    /// Steps forward one note in the per-vault history stack (`⌘]` on Apple).
    func navigateForward(profile: ServerProfile?, isOnline: Bool = true) async {
        guard !isLocked, let step = navHistory.stepping(1) else { return }
        navHistory = step.history
        syncLegacyNavigationStacks()
        await openNote(profile: profile, path: step.path, pushHistory: false, isOnline: isOnline)
    }

    /// Jumps directly to an index in `navHistory`, preserving both back and forward stacks.
    func jumpToHistoryIndex(_ index: Int, profile: ServerProfile?, isOnline: Bool = true) async {
        guard !isLocked, let step = navHistory.jumping(to: index) else { return }
        navHistory = step.history
        syncLegacyNavigationStacks()
        await openNote(profile: profile, path: step.path, pushHistory: false, isOnline: isOnline)
    }

    /// Synchronizes `navigationBackstack` and `navigationForwardStack` from `navHistory`.
    internal func syncLegacyNavigationStacks() {
        navigationBackstack = navHistory.backEntries
        navigationForwardStack = navHistory.forwardEntries
    }

    /// Recursively pre-fetches nested Markdown embeds (`![[Other Note]]` / `![[Other Note#Heading]]`)
    /// up to `NativeNoteEmbedLimits.maxDepth` (<= 3) with cycle detection and strictly memory-only storage.
    /// Automatically retries previously failed embeds when connectivity returns (`false -> true`)
    /// or when `retryFailed` is explicitly requested.
    func loadEmbeddedNotes(
        for document: NativeNoteDocument,
        profile: ServerProfile?,
        isOnline: Bool = true,
        retryFailed: Bool = false
    ) async {
        guard AppLockPolicy.allowsNativeNotesPresentation(isLocked: isLocked),
              let profile,
              let vault = activeVault,
              document.vaultID == vault.vaultID,
              document.hostID == vault.hostID else {
            return
        }

        let connectivityReturned = isOnline && (lastEmbedLoadOnline == false)
        lastEmbedLoadOnline = isOnline
        if (retryFailed || connectivityReturned) && isOnline && !document.isOfflineFallback && !failedEmbeddedNotePaths.isEmpty {
            failedEmbeddedNotePaths.removeAll()
        }

        let startGen = stateGeneration
        let serverID = profile.id.uuidString.lowercased()

        // BFS up to depth <= 3 with cycle detection and total fetch cap.
        var visited: Set<String> = [document.path.lowercased()]
        var queue: [(markdown: String, sourcePath: String, depth: Int)] = [
            (document.content, document.path, 0)
        ]
        var fetchedCount = 0

        while !queue.isEmpty && fetchedCount < NativeNoteEmbedLimits.maxEmbeddedNotesPerRoot {
            guard !isLocked, stateGeneration == startGen else { return }
            let current = queue.removeFirst()
            guard current.depth < NativeNoteEmbedLimits.maxDepth else { continue }

            let targets = NativeNoteEmbedResolver.extractEmbeddedNoteTargets(
                in: current.markdown,
                entries: entries,
                sourcePath: current.sourcePath,
                aliasesByPath: aliasesByPath
            )

            for target in targets {
                guard !isLocked, stateGeneration == startGen else { return }
                guard fetchedCount < NativeNoteEmbedLimits.maxEmbeddedNotesPerRoot else { break }

                let keyLower = target.path.lowercased()
                if visited.contains(keyLower) {
                    continue
                }
                visited.insert(keyLower)

                if let existing = embeddedNoteContents[target.path] {
                    queue.append((existing, target.path, current.depth + 1))
                    continue
                }
                if failedEmbeddedNotePaths.contains(target.path) {
                    continue
                }

                fetchedCount += 1

                if !isOnline || document.isOfflineFallback {
                    if offlineCache.isEnabled,
                       let cached = offlineCache.notes(forServerID: serverID).first(where: {
                           $0.hostId == vault.hostID && $0.vaultId == vault.vaultID && $0.path == target.path
                       }) {
                        storeEmbeddedNoteContent(cached.markdown, forPath: target.path)
                        queue.append((cached.markdown, target.path, current.depth + 1))
                    } else {
                        failedEmbeddedNotePaths.insert(target.path)
                    }
                    continue
                }

                do {
                    let embeddedDoc = try await service.readNote(
                        profile: profile,
                        vaultID: vault.vaultID,
                        vaultName: vault.name,
                        path: target.path,
                        hostID: vault.hostID
                    )
                    guard !isLocked, stateGeneration == startGen else { return }
                    storeEmbeddedNoteContent(embeddedDoc.content, forPath: target.path)
                    queue.append((embeddedDoc.content, target.path, current.depth + 1))
                } catch let err as NativeNotesError where err == .unauthorized {
                    guard !isLocked, stateGeneration == startGen else { return }
                    clearAll()
                    isAuthenticated = false
                    errorMessage = err.errorDescription
                    onUnauthorized?()
                    return
                } catch {
                    guard !isLocked, stateGeneration == startGen else { return }
                    // Fallback to opt-in offline cache if available; otherwise mark unavailable.
                    if offlineCache.isEnabled,
                       let cached = offlineCache.notes(forServerID: serverID).first(where: {
                           $0.hostId == vault.hostID && $0.vaultId == vault.vaultID && $0.path == target.path
                       }) {
                        storeEmbeddedNoteContent(cached.markdown, forPath: target.path)
                        queue.append((cached.markdown, target.path, current.depth + 1))
                    } else {
                        failedEmbeddedNotePaths.insert(target.path)
                    }
                }
            }
        }
    }

    internal func storeEmbeddedNoteContent(_ content: String, forPath path: String) {
        if embeddedNoteContents.count >= NativeNoteEmbedLimits.maxCachedEmbeddedNotes,
           embeddedNoteContents[path] == nil,
           let oldestKey = embeddedNoteContents.keys.first {
            embeddedNoteContents.removeValue(forKey: oldestKey)
        }
        embeddedNoteContents[path] = content
        failedEmbeddedNotePaths.remove(path)
    }
}
