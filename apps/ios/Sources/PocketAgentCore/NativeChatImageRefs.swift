import Foundation

// MARK: - Inline Message Images & Local / Artifact Path Rules (PA-439)
//
// Foundation-only (`PocketAgentCore`, reusable across macOS, iOS, and iPadOS).
// Mirrors `apps/web/src/agent/session-image-refs.ts` and `apps/web/src/agent/artifact-refs.ts`:
// - Relative paths, absolute paths, and `file://` URLs resolve strictly to
//   `GET [/h/<hostId>]/api/sessions/:id/file?path=` or `/api/conversations/:id/file?path=`.
// - Pocket Agent `artifact:` and `artifacts/` references resolve strictly to
//   `GET [/h/<hostId>]/api/planner/chats/:id/artifacts/file?name=`.
// - `..` path traversal, backslashes, control chars, oversized paths, and foreign
//   `file://other-host/...` URLs are rejected before any request is built.
// - Remote `http(s)://` images are NEVER fetched automatically; they resolve to a link.
// - All same-origin URLs are verified against `OriginGuard`.

public enum NativeChatImageLimits {
    /// Maximum image bytes accepted for inline display or authenticated server download (12 MiB).
    public static let maxImageBytes = 12 * 1024 * 1024
    /// Maximum base64 character length for inline `user_prompt.image` / `tool_result.image`.
    public static let maxInlineBase64Chars = 17_000_000
    public static let maxLocalPathLength = 2048
    public static let maxArtifactNameLength = 512
}

/// Inline base64 image carried by `user_prompt.image` or `tool_result.image`
/// (`PromptImage` in `packages/protocol/src/prompt-image.ts`). Strictly memory-only.
public struct NativeInlineImageData: Equatable, Hashable, Sendable {
    public static let allowedMediaTypes: Set<String> = [
        "image/png",
        "image/jpeg",
        "image/gif",
        "image/webp",
    ]

    public let mediaType: String
    public let base64Data: String

    public init(mediaType: String, base64Data: String) {
        self.mediaType = mediaType
        self.base64Data = base64Data
    }

    public static func parse(dictionary raw: [String: Any]?) -> NativeInlineImageData? {
        guard let raw else { return nil }
        guard let rawMedia = raw["mediaType"] as? String,
              let rawData = raw["data"] as? String else {
            return nil
        }
        let media = rawMedia
            .split(separator: ";", maxSplits: 1)
            .first?
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased() ?? ""
        guard allowedMediaTypes.contains(media),
              !rawData.isEmpty,
              rawData.count <= NativeChatImageLimits.maxInlineBase64Chars else {
            return nil
        }
        return NativeInlineImageData(mediaType: media, base64Data: rawData)
    }

    /// Decodes the base64 payload while enforcing `NativeChatImageLimits.maxImageBytes`.
    /// Intended to be called off the main thread.
    public func decodedData() -> Data? {
        guard base64Data.count <= NativeChatImageLimits.maxInlineBase64Chars,
              let data = Data(base64Encoded: base64Data, options: .ignoreUnknownCharacters),
              !data.isEmpty,
              data.count <= NativeChatImageLimits.maxImageBytes else {
            return nil
        }
        return data
    }

    public func preferredFilename(prefix: String = "image") -> String {
        let ext = QuickLookMimeAllowlist.preferredExtension(for: mediaType)
        return "\(prefix).\(ext)"
    }
}

public enum NativeLocalImageRefParseResult: Equatable, Sendable {
    case notLocalImage
    case invalid(displayName: String)
    case valid(path: String, fromFileURL: Bool)
}

public enum NativeArtifactRefParseResult: Equatable, Sendable {
    case notArtifactRef
    case invalid(displayName: String)
    case valid(name: String, isInlineImage: Bool)
}

/// Resolution result for a Markdown image `![alt](href)` inside a chat reply.
public enum NativeMarkdownImageResolution: Equatable, Sendable {
    /// Load strictly from the signed-in server with `OriginGuard` + `SameOriginRedirectDelegate`.
    case sameOriginServer(url: URL, filename: String, mimeType: String, altText: String)
    /// Remote `http(s)://` image: never auto-loaded; render as a clickable link instead.
    case remoteLink(url: URL, label: String)
    /// Missing, traversal-rejected, or unsupported image reference: show filename, never empty space.
    case unavailable(name: String, altText: String)
}

/// Token emitted when splitting Markdown prose around embedded `![alt](href)` images.
public enum NativeMarkdownProseToken: Equatable, Sendable {
    case text(String)
    case image(alt: String, href: String)
}

public enum NativeChatImageRefParser {
    private static let inlineImageExtensions: Set<String> = [
        "png", "jpg", "jpeg", "gif", "webp", "svg",
    ]

    public static func isInlineImageExtension(_ path: String) -> Bool {
        let cleaned = stripQueryAndFragment(path)
        let ext = (cleaned as NSString).pathExtension.lowercased()
        return inlineImageExtensions.contains(ext)
    }

    public static func mimeType(forPath path: String) -> String? {
        let cleaned = stripQueryAndFragment(path)
        switch (cleaned as NSString).pathExtension.lowercased() {
        case "png": return "image/png"
        case "jpg", "jpeg": return "image/jpeg"
        case "gif": return "image/gif"
        case "webp": return "image/webp"
        case "svg": return "image/svg+xml"
        default: return nil
        }
    }

    public static func basename(_ path: String) -> String {
        let stripped = stripQueryAndFragment(path)
        if let idx = stripped.lastIndex(of: "/") {
            let tail = String(stripped[stripped.index(after: idx)...])
            return tail.isEmpty ? stripped : tail
        }
        return stripped
    }

    /// Mirrors `parseLocalImageRef` in `apps/web/src/agent/session-image-refs.ts`.
    public static func parseLocalImageRef(_ href: String) -> NativeLocalImageRefParseResult {
        let trimmed = href.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              !trimmed.hasPrefix("#"),
              !trimmed.hasPrefix("//") else {
            return .notLocalImage
        }

        let rawPath: String
        let fromFileURL: Bool
        let lower = trimmed.lowercased()

        if lower.hasPrefix("file://") {
            let rest = String(trimmed.dropFirst("file://".count))
            if rest.hasPrefix("/") {
                rawPath = rest
                fromFileURL = true
            } else if rest.lowercased().hasPrefix("localhost/") {
                rawPath = String(rest.dropFirst("localhost".count))
                fromFileURL = true
            } else {
                // Non-local or malformed `file:` URL (e.g. `file://other-host/a.png`).
                let withoutQuery = stripQueryAndFragment(trimmed)
                return isInlineImageExtension(withoutQuery)
                    ? .invalid(displayName: basename(withoutQuery))
                    : .notLocalImage
            }
        } else if lower.hasPrefix("file:") {
            let withoutQuery = stripQueryAndFragment(trimmed)
            return isInlineImageExtension(withoutQuery)
                ? .invalid(displayName: basename(withoutQuery))
                : .notLocalImage
        } else if hasSchemePrefix(trimmed) {
            return .notLocalImage
        } else {
            rawPath = trimmed
            fromFileURL = false
        }

        let stripped = stripQueryAndFragment(rawPath)
        guard !stripped.isEmpty else { return .notLocalImage }

        guard let decoded = strictPercentDecode(stripped) else {
            return isInlineImageExtension(stripped)
                ? .invalid(displayName: basename(stripped))
                : .notLocalImage
        }

        guard isInlineImageExtension(decoded) else {
            return .notLocalImage
        }

        // Already a PocketAgent HTTP route (standalone or Hub-prefixed); leave as-is.
        if !fromFileURL && (decoded.hasPrefix("/api/") || decoded.hasPrefix("/h/")) {
            return .notLocalImage
        }

        if decoded.count > NativeChatImageLimits.maxLocalPathLength
            || decoded.contains("\\")
            || containsControlScalar(decoded) {
            return .invalid(displayName: basename(decoded))
        }

        let segments = decoded.split(separator: "/", omittingEmptySubsequences: false)
        if segments.contains(where: { $0 == ".." }) {
            return .invalid(displayName: basename(decoded))
        }

        return .valid(path: decoded, fromFileURL: fromFileURL)
    }

    /// Mirrors `parseArtifactRef` in `apps/web/src/agent/artifact-refs.ts`.
    public static func parseArtifactImageRef(_ href: String) -> NativeArtifactRefParseResult {
        let trimmed = href.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return .notArtifactRef }

        let lower = trimmed.lowercased()
        let raw: String
        if lower.hasPrefix("artifact:") {
            raw = String(trimmed.dropFirst("artifact:".count).drop(while: { $0 == "/" }))
        } else if trimmed.hasPrefix("./artifacts/") {
            raw = String(trimmed.dropFirst("./artifacts/".count))
        } else if trimmed.hasPrefix("artifacts/") {
            raw = String(trimmed.dropFirst("artifacts/".count))
        } else {
            return .notArtifactRef
        }

        guard let decoded = strictPercentDecode(raw) else {
            return .invalid(displayName: basename(raw))
        }
        let name = stripQueryAndFragment(decoded)
        if name.isEmpty
            || name.count > NativeChatImageLimits.maxArtifactNameLength
            || name.contains("\\")
            || containsControlScalar(name) {
            return .invalid(displayName: name.isEmpty ? trimmed : basename(name))
        }
        let segments = name.split(separator: "/", omittingEmptySubsequences: false)
        if segments.contains(where: { $0.isEmpty || $0 == "." || $0 == ".." }) {
            return .invalid(displayName: basename(name))
        }
        return .valid(name: name, isInlineImage: isInlineImageExtension(name))
    }

    /// Builds `GET [/h/<hostId>]/api/sessions/:id/file?path=<encoded>` verified by `OriginGuard`.
    public static func sessionFileURL(
        baseURLString: String,
        hostID: String?,
        sessionID: String,
        path: String,
        originGuard: OriginGuard? = nil
    ) -> URL? {
        guard NativeChromeValidator.isValidOpaqueID(sessionID),
              let normalized = try? ServerURLNormalizer.normalize(baseURLString),
              let guardToUse = originGuard ?? OriginGuard(allowedURLString: normalized) else {
            return nil
        }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let encSession = AttentionInboxRequestBuilder.encodeSegment(sessionID)
        let encPath = AttentionInboxRequestBuilder.encodeQueryValue(path)
        guard let url = URL(string: "\(normalized)\(prefix)/api/sessions/\(encSession)/file?path=\(encPath)"),
              guardToUse.isSameOriginNavigation(url: url) else {
            return nil
        }
        return url
    }

    /// Builds `GET [/h/<hostId>]/api/conversations/:id/file?path=<encoded>` verified by `OriginGuard`.
    public static func conversationFileURL(
        baseURLString: String,
        hostID: String?,
        conversationID: String,
        path: String,
        originGuard: OriginGuard? = nil
    ) -> URL? {
        guard !conversationID.isEmpty,
              !conversationID.contains("/"),
              !conversationID.contains(".."),
              let normalized = try? ServerURLNormalizer.normalize(baseURLString),
              let guardToUse = originGuard ?? OriginGuard(allowedURLString: normalized) else {
            return nil
        }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let encConv = AttentionInboxRequestBuilder.encodeSegment(conversationID)
        let encPath = AttentionInboxRequestBuilder.encodeQueryValue(path)
        guard let url = URL(string: "\(normalized)\(prefix)/api/conversations/\(encConv)/file?path=\(encPath)"),
              guardToUse.isSameOriginNavigation(url: url) else {
            return nil
        }
        return url
    }

    /// Builds `GET [/h/<hostId>]/api/planner/chats/:id/artifacts/file?name=<encoded>` verified by `OriginGuard`.
    public static func plannerArtifactFileURL(
        baseURLString: String,
        hostID: String?,
        chatID: String,
        name: String,
        originGuard: OriginGuard? = nil
    ) -> URL? {
        guard NativeChromeValidator.isValidOpaqueID(chatID),
              let normalized = try? ServerURLNormalizer.normalize(baseURLString),
              let guardToUse = originGuard ?? OriginGuard(allowedURLString: normalized) else {
            return nil
        }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let encChat = AttentionInboxRequestBuilder.encodeSegment(chatID)
        let encName = AttentionInboxRequestBuilder.encodeQueryValue(name)
        guard let url = URL(string: "\(normalized)\(prefix)/api/planner/chats/\(encChat)/artifacts/file?name=\(encName)"),
              guardToUse.isSameOriginNavigation(url: url) else {
            return nil
        }
        return url
    }

    /// Resolves any Markdown image `![alt](href)` against the active chat target and signed-in server.
    public static func resolveMarkdownImage(
        alt: String,
        href: String,
        target: FastPathTargetSelection,
        baseURLString: String
    ) -> NativeMarkdownImageResolution {
        let trimmedHref = href.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedAlt = alt.trimmingCharacters(in: .whitespacesAndNewlines)

        // 1. Remote HTTP(S) image: NEVER auto-load; surface a link instead.
        let lower = trimmedHref.lowercased()
        if lower.hasPrefix("http://") || lower.hasPrefix("https://") {
            if let url = URL(string: trimmedHref),
               let scheme = url.scheme?.lowercased(),
               (scheme == "http" || scheme == "https"),
               url.host != nil {
                let label = !trimmedAlt.isEmpty ? trimmedAlt : (url.lastPathComponent.isEmpty ? trimmedHref : url.lastPathComponent)
                return .remoteLink(url: url, label: label)
            }
            return .unavailable(name: basename(trimmedHref), altText: trimmedAlt)
        }

        guard let normalized = try? ServerURLNormalizer.normalize(baseURLString),
              let originGuard = OriginGuard(allowedURLString: normalized) else {
            return .unavailable(name: basename(trimmedHref), altText: trimmedAlt)
        }

        // 2. Pocket Agent `artifact:` or `artifacts/` references.
        if case .plannerChat(let chatID, let hostID, _, _, _) = target {
            switch parseArtifactImageRef(trimmedHref) {
            case .valid(let name, let isInlineImage):
                guard isInlineImage,
                      let mime = mimeType(forPath: name),
                      let url = plannerArtifactFileURL(
                          baseURLString: normalized,
                          hostID: hostID,
                          chatID: chatID,
                          name: name,
                          originGuard: originGuard
                      ) else {
                    return .unavailable(name: basename(name), altText: trimmedAlt)
                }
                let fname = basename(name)
                return .sameOriginServer(
                    url: url,
                    filename: fname,
                    mimeType: mime,
                    altText: trimmedAlt.isEmpty ? fname : trimmedAlt
                )
            case .invalid(let displayName):
                return .unavailable(name: displayName.isEmpty ? trimmedHref : displayName, altText: trimmedAlt)
            case .notArtifactRef:
                break
            }
        }

        // 3. Already-routed same-origin `/api/...` or `/h/...` image URLs on the active server.
        if (trimmedHref.hasPrefix("/api/") || trimmedHref.hasPrefix("/h/")),
           // Checked after decoding: `.%2e` and `%2e.` are dot segments too.
           let decodedHref = strictPercentDecode(trimmedHref),
           !decodedHref.contains(".."),
           !decodedHref.contains("\\"),
           !containsControlScalar(decodedHref),
           let url = URL(string: "\(normalized)\(trimmedHref)"),
           originGuard.isSameOriginNavigation(url: url) {
            let inferredName = inferFilenameFromRoute(url: url) ?? "image.png"
            let mime = mimeType(forPath: inferredName) ?? "image/png"
            return .sameOriginServer(
                url: url,
                filename: inferredName,
                mimeType: mime,
                altText: trimmedAlt.isEmpty ? inferredName : trimmedAlt
            )
        }

        // 4. Local filesystem image references (relative, absolute, or `file://`).
        switch parseLocalImageRef(trimmedHref) {
        case .valid(let path, _):
            let fname = basename(path)
            guard let mime = mimeType(forPath: path) else {
                return .unavailable(name: fname, altText: trimmedAlt)
            }
            let resolvedURL: URL?
            switch target {
            case .codingSession(let sessionID, let hostID, _, _, _, _, _):
                resolvedURL = sessionFileURL(
                    baseURLString: normalized,
                    hostID: hostID,
                    sessionID: sessionID,
                    path: path,
                    originGuard: originGuard
                )
            case .conversation(let convID, let hostID, _, _, _):
                resolvedURL = conversationFileURL(
                    baseURLString: normalized,
                    hostID: hostID,
                    conversationID: convID,
                    path: path,
                    originGuard: originGuard
                )
            default:
                resolvedURL = nil
            }
            guard let resolvedURL else {
                return .unavailable(name: fname, altText: trimmedAlt)
            }
            return .sameOriginServer(
                url: resolvedURL,
                filename: fname,
                mimeType: mime,
                altText: trimmedAlt.isEmpty ? fname : trimmedAlt
            )

        case .invalid(let displayName):
            return .unavailable(name: displayName.isEmpty ? trimmedHref : displayName, altText: trimmedAlt)

        case .notLocalImage:
            return .unavailable(name: basename(trimmedHref), altText: trimmedAlt)
        }
    }

    /// Splits a Markdown prose paragraph into interleaved `.text` and `.image(alt:href:)` tokens,
    /// ignoring `![...]` inside inline `` `code` `` spans.
    public static func splitMarkdownProseAndImages(_ text: String) -> [NativeMarkdownProseToken] {
        guard text.contains("![") else {
            return text.isEmpty ? [] : [.text(text)]
        }

        var tokens: [NativeMarkdownProseToken] = []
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

            // Respect inline code spans so `` `![alt](x.png)` `` is never rendered as an image.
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

            if inCodeTicks == 0,
               ch == "!",
               let next = text.index(idx, offsetBy: 1, limitedBy: text.endIndex),
               next < text.endIndex,
               text[next] == "[" {
                if let parsed = parseImageSyntax(in: text, from: idx) {
                    flushText(upTo: idx)
                    tokens.append(.image(alt: parsed.alt, href: parsed.href))
                    idx = parsed.endIndex
                    textStart = idx
                    continue
                }
            }

            idx = text.index(after: idx)
        }

        flushText(upTo: text.endIndex)
        return tokens
    }

    // MARK: - Private Helpers

    private static func parseImageSyntax(
        in text: String,
        from start: String.Index
    ) -> (alt: String, href: String, endIndex: String.Index)? {
        // Expect `![` at `start`.
        let altStart = text.index(start, offsetBy: 2)
        var cursor = altStart
        var bracketDepth = 1
        while cursor < text.endIndex && bracketDepth > 0 {
            let c = text[cursor]
            if c == "\\" {
                let escapedNext = text.index(after: cursor)
                if escapedNext < text.endIndex {
                    cursor = text.index(after: escapedNext)
                    continue
                }
            } else if c == "[" {
                bracketDepth += 1
            } else if c == "]" {
                bracketDepth -= 1
                if bracketDepth == 0 { break }
            }
            cursor = text.index(after: cursor)
        }
        guard bracketDepth == 0, cursor < text.endIndex else { return nil }
        let alt = String(text[altStart..<cursor])

        let parenStart = text.index(after: cursor)
        guard parenStart < text.endIndex, text[parenStart] == "(" else { return nil }

        var destCursor = text.index(after: parenStart)
        while destCursor < text.endIndex && text[destCursor] == " " {
            destCursor = text.index(after: destCursor)
        }
        guard destCursor < text.endIndex else { return nil }

        let href: String
        var closeCursor: String.Index

        if text[destCursor] == "<" {
            let innerStart = text.index(after: destCursor)
            var scan = innerStart
            while scan < text.endIndex && text[scan] != ">" && text[scan] != "\n" {
                scan = text.index(after: scan)
            }
            guard scan < text.endIndex, text[scan] == ">" else { return nil }
            href = String(text[innerStart..<scan])
            closeCursor = text.index(after: scan)
            while closeCursor < text.endIndex && text[closeCursor] != ")" {
                if text[closeCursor] == "\n" { return nil }
                closeCursor = text.index(after: closeCursor)
            }
            guard closeCursor < text.endIndex, text[closeCursor] == ")" else { return nil }
        } else {
            var scan = destCursor
            var parenDepth = 0
            var hrefEnd: String.Index?
            while scan < text.endIndex {
                let c = text[scan]
                if c == "\n" { return nil }
                if c == "\\" {
                    let next = text.index(after: scan)
                    if next < text.endIndex {
                        scan = text.index(after: next)
                        continue
                    }
                }
                if c == "(" {
                    parenDepth += 1
                } else if c == ")" {
                    if parenDepth == 0 {
                        if hrefEnd == nil { hrefEnd = scan }
                        break
                    }
                    parenDepth -= 1
                } else if (c == " " || c == "\t") && parenDepth == 0 && hrefEnd == nil {
                    // Optional title follows whitespace, e.g. `(path.png "caption")`.
                    hrefEnd = scan
                }
                scan = text.index(after: scan)
            }
            guard scan < text.endIndex, text[scan] == ")", let endOfHref = hrefEnd else {
                return nil
            }
            href = String(text[destCursor..<endOfHref])
            closeCursor = scan
        }

        let trimmedHref = href.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedHref.isEmpty else { return nil }
        return (alt: alt, href: trimmedHref, endIndex: text.index(after: closeCursor))
    }

    private static func stripQueryAndFragment(_ raw: String) -> String {
        if let idx = raw.firstIndex(where: { $0 == "?" || $0 == "#" }) {
            return String(raw[..<idx])
        }
        return raw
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
        raw.unicodeScalars.contains { s in
            s.value <= 0x1F || s.value == 0x7F
        }
    }

    /// Strict percent-decoding matching JavaScript `decodeURIComponent` (rejects malformed `%` escapes).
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

    private static func inferFilenameFromRoute(url: URL) -> String? {
        if let comps = URLComponents(url: url, resolvingAgainstBaseURL: false),
           let items = comps.queryItems {
            for key in ["path", "name"] {
                if let val = items.first(where: { $0.name == key })?.value, !val.isEmpty {
                    return basename(val)
                }
            }
        }
        let last = url.lastPathComponent
        return last.isEmpty ? nil : last
    }
}
