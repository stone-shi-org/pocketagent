import Foundation

/// Tuning bounds for the shared persistent `URLCache` and static asset prefetcher (PA-346).
public enum AssetCacheConfig {
    /// 16 MiB in-memory HTTP cache.
    public static let memoryCapacityBytes = 16 * 1024 * 1024
    /// 100 MiB persistent on-disk HTTP cache so immutable Vite chunks and fonts survive relaunches.
    public static let diskCapacityBytes = 100 * 1024 * 1024
    /// Dedicated subdirectory inside the app's Caches directory.
    public static let diskCacheSubdirectory = "PocketAgentURLCache"
    /// Upper bound on static assets warmed from a single `index.html` document.
    public static let maxAssetsPerRun = 32
    /// Upper bound on HTML bytes scanned for static asset tags.
    public static let maxHTMLBytes = 512 * 1024
    /// Upper bound on a single prefetched asset stored in `URLCache` (15 MiB).
    public static let maxSingleAssetBytes = 15 * 1024 * 1024
    /// Network timeout for background asset warming requests.
    public static let requestTimeoutSeconds: TimeInterval = 15
    /// Max tracked public asset URLs remembered per server origin for targeted eviction.
    public static let maxTrackedURLsPerOrigin = 64
}

/// Static asset category discovered in `index.html`.
public enum AssetPrefetchKind: String, Codable, Equatable, Hashable, Sendable {
    case script
    case stylesheet
    case modulePreload
    case fontPreload
}

/// A validated, same-origin public static asset eligible for `URLCache` warming.
public struct PrefetchAssetTarget: Equatable, Hashable, Sendable {
    public let url: URL
    public let kind: AssetPrefetchKind

    public init(url: URL, kind: AssetPrefetchKind) {
        self.url = url
        self.kind = kind
    }
}

/// Pure, Foundation-only static asset extractor and security filter for `URLCache`
/// warming (PA-346).
///
/// Extracts only public static assets referenced by `index.html`:
/// - `<script src="/assets/...">`
/// - `<link rel="stylesheet" href="/assets/...">`
/// - `<link rel="modulepreload" href="/assets/...">`
/// - `<link rel="preload" href="/fonts/...">` (and `/assets/...`)
///
/// Strictly enforces `OriginGuard` (exact scheme, host, and effective port) and
/// rejects cross-origin URLs, `/api/*`, `/h/*`, `/code/*`, traversal segments,
/// non-HTTP(S) schemes, and query strings so prefetching never touches auth
/// cookies or private session endpoints.
public enum AssetPrefetcher {
    public static let scriptAllowedPrefixes = ["/assets/"]
    public static let stylesheetAllowedPrefixes = ["/assets/"]
    public static let preloadAllowedPrefixes = ["/fonts/", "/assets/"]
    public static let allAllowedPrefixes = ["/assets/", "/fonts/"]

    private static let forbiddenPrefixes = [
        "/api/",
        "/h/",
        "/code/",
        "/mcp/",
    ]

    private static let forbiddenExactPaths: Set<String> = [
        "/api",
        "/h",
        "/code",
        "/mcp",
        "/sw.js",
        "/health",
    ]

    /// Extracts deduplicated, ordered, origin-verified static asset URLs from `html`.
    public static func extractAssetURLs(
        fromHTML html: String,
        baseURL: URL,
        originGuard: OriginGuard
    ) -> [URL] {
        extractAssetTargets(fromHTML: html, baseURL: baseURL, originGuard: originGuard).map(\.url)
    }

    /// Extracts deduplicated, ordered, origin-verified static asset targets from `html`.
    public static func extractAssetTargets(
        fromHTML html: String,
        baseURL: URL,
        originGuard: OriginGuard
    ) -> [PrefetchAssetTarget] {
        guard !html.isEmpty,
              originGuard.isAllowed(url: baseURL, isMainFrame: true) else {
            return []
        }

        let boundedHTML: String
        if html.utf8.count > AssetCacheConfig.maxHTMLBytes {
            let prefixBytes = html.utf8.prefix(AssetCacheConfig.maxHTMLBytes)
            boundedHTML = String(decoding: prefixBytes, as: UTF8.self)
        } else {
            boundedHTML = html
        }

        let stripped = stripHTMLComments(boundedHTML)
        let tags = scanAssetTags(stripped)

        var results: [PrefetchAssetTarget] = []
        var seen: Set<String> = []
        results.reserveCapacity(min(tags.count, AssetCacheConfig.maxAssetsPerRun))

        for tag in tags {
            if results.count >= AssetCacheConfig.maxAssetsPerRun {
                break
            }

            let target: PrefetchAssetTarget?
            switch tag.name {
            case "script":
                if let src = tag.attributes["src"],
                   let url = validateAssetURL(
                       src,
                       baseURL: baseURL,
                       originGuard: originGuard,
                       allowedPrefixes: scriptAllowedPrefixes
                   ) {
                    target = PrefetchAssetTarget(url: url, kind: .script)
                } else {
                    target = nil
                }

            case "link":
                let relTokens = Set(
                    (tag.attributes["rel"] ?? "")
                        .lowercased()
                        .split(whereSeparator: { $0.isWhitespace })
                        .map(String.init)
                )
                guard let href = tag.attributes["href"] else {
                    target = nil
                    break
                }
                if relTokens.contains("stylesheet") {
                    if let url = validateAssetURL(
                        href,
                        baseURL: baseURL,
                        originGuard: originGuard,
                        allowedPrefixes: stylesheetAllowedPrefixes
                    ) {
                        target = PrefetchAssetTarget(url: url, kind: .stylesheet)
                    } else {
                        target = nil
                    }
                } else if relTokens.contains("modulepreload") {
                    if let url = validateAssetURL(
                        href,
                        baseURL: baseURL,
                        originGuard: originGuard,
                        allowedPrefixes: stylesheetAllowedPrefixes
                    ) {
                        target = PrefetchAssetTarget(url: url, kind: .modulePreload)
                    } else {
                        target = nil
                    }
                } else if relTokens.contains("preload") {
                    if let url = validateAssetURL(
                        href,
                        baseURL: baseURL,
                        originGuard: originGuard,
                        allowedPrefixes: preloadAllowedPrefixes
                    ) {
                        target = PrefetchAssetTarget(url: url, kind: .fontPreload)
                    } else {
                        target = nil
                    }
                } else {
                    target = nil
                }

            default:
                target = nil
            }

            if let target, seen.insert(target.url.absoluteString).inserted {
                results.append(target)
            }
        }

        return results
    }

    /// Validates that `rawRef` resolves to an exact same-origin HTTP(S) static
    /// asset URL under one of `allowedPrefixes` (never `/api/*`, cross-origin,
    /// traversal, or non-HTTP schemes).
    public static func validateAssetURL(
        _ rawRef: String,
        baseURL: URL,
        originGuard: OriginGuard,
        allowedPrefixes: [String] = allAllowedPrefixes
    ) -> URL? {
        guard originGuard.isAllowed(url: baseURL, isMainFrame: true) else {
            return nil
        }

        let trimmed = rawRef.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              trimmed.count <= BridgeMessageDecoder.maxURLLength,
              trimmed.rangeOfCharacter(from: .controlCharacters) == nil,
              trimmed.rangeOfCharacter(from: .newlines) == nil,
              !trimmed.contains("\\"),
              !trimmed.hasPrefix("//") else {
            return nil
        }

        // Reject percent-encoded traversal or slash smuggling before resolution.
        let lowerRaw = trimmed.lowercased()
        if lowerRaw.contains("%2e") || lowerRaw.contains("%2f") || lowerRaw.contains("%5c") {
            return nil
        }

        // Reject explicit non-HTTP(S) schemes (`javascript:`, `data:`, `file:`, etc.).
        if let colonIndex = trimmed.firstIndex(of: ":"),
           !trimmed.hasPrefix("/") {
            let prefixBeforeColon = trimmed[..<colonIndex]
            if !prefixBeforeColon.contains("/") {
                let scheme = prefixBeforeColon.lowercased()
                guard scheme == "http" || scheme == "https" else {
                    return nil
                }
            }
        }

        // Reject dot-segments in the raw path before URL standardization can mask `/api/../assets/`.
        let rawPathPortion = trimmed
            .split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false).first
            .map(String.init) ?? trimmed
        if rawPathPortion.contains("/../") || rawPathPortion.hasSuffix("/..") || rawPathPortion == ".." {
            return nil
        }

        guard let resolved = URL(string: trimmed, relativeTo: baseURL)?.absoluteURL else {
            return nil
        }
        guard var components = URLComponents(url: resolved, resolvingAgainstBaseURL: true),
              components.user == nil,
              components.password == nil,
              components.query == nil else {
            return nil
        }
        components.fragment = nil

        guard let normalizedURL = components.url?.standardized,
              let normalizedComponents = URLComponents(url: normalizedURL, resolvingAgainstBaseURL: true) else {
            return nil
        }

        guard originGuard.isAllowed(url: normalizedURL, isMainFrame: true) else {
            return nil
        }

        let path = normalizedComponents.path
        guard isAllowedPublicAssetPath(path, allowedPrefixes: allowedPrefixes) else {
            return nil
        }

        return normalizedURL
    }

    /// Verifies that a normalized URL path is strictly inside `allowedPrefixes`
    /// and never targets `/api/*`, `/h/*`, `/code/*`, `/mcp`, or `/sw.js`.
    public static func isAllowedPublicAssetPath(
        _ path: String,
        allowedPrefixes: [String] = allAllowedPrefixes
    ) -> Bool {
        guard path.hasPrefix("/"),
              !path.contains(".."),
              !path.contains("\\"),
              !path.contains("//") else {
            return false
        }
        let lowerPath = path.lowercased()
        if forbiddenExactPaths.contains(lowerPath) {
            return false
        }
        for forbidden in forbiddenPrefixes where lowerPath.hasPrefix(forbidden) {
            return false
        }
        for prefix in allowedPrefixes where path.hasPrefix(prefix) {
            let suffix = path.dropFirst(prefix.count)
            if !suffix.isEmpty && !suffix.hasPrefix("/") {
                return true
            }
        }
        return false
    }

    /// Builds a cookie-free `URLRequest` for warming a validated static asset.
    public static func makePrefetchRequest(
        for url: URL,
        originGuard: OriginGuard
    ) -> URLRequest? {
        guard let validated = validateAssetURL(
            url.absoluteString,
            baseURL: url,
            originGuard: originGuard,
            allowedPrefixes: allAllowedPrefixes
        ) else {
            return nil
        }
        var request = URLRequest(
            url: validated,
            cachePolicy: .returnCacheDataElseLoad,
            timeoutInterval: AssetCacheConfig.requestTimeoutSeconds
        )
        request.httpMethod = "GET"
        request.httpShouldHandleCookies = false
        return request
    }

    /// Verifies that an HTTP response may safely be retained in `URLCache`.
    /// Rejects non-200 responses, redirected cross-origin or `/api/*` targets,
    /// `Set-Cookie`, `Cache-Control: no-store` / `private`, and oversized bodies.
    public static func shouldCacheResponse(
        _ response: HTTPURLResponse,
        dataLength: Int,
        originGuard: OriginGuard
    ) -> Bool {
        guard response.statusCode == 200,
              dataLength > 0,
              dataLength <= AssetCacheConfig.maxSingleAssetBytes,
              let finalURL = response.url,
              originGuard.isAllowed(url: finalURL, isMainFrame: true) else {
            return false
        }
        let path = URLComponents(url: finalURL.standardized, resolvingAgainstBaseURL: true)?.path ?? ""
        guard isAllowedPublicAssetPath(path, allowedPrefixes: allAllowedPrefixes) else {
            return false
        }

        for (rawKey, rawValue) in response.allHeaderFields {
            let key = String(describing: rawKey).lowercased()
            if key == "set-cookie" {
                return false
            }
            if key == "cache-control" {
                let directives = String(describing: rawValue)
                    .lowercased()
                    .split(separator: ",")
                    .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
                if directives.contains(where: { $0 == "no-store" || $0 == "private" || $0.hasPrefix("private=") }) {
                    return false
                }
            }
        }

        return true
    }

    // MARK: - Minimal, non-backtracking HTML tag/attribute scanner

    private struct ScannedTag {
        let name: String
        let attributes: [String: String]
    }

    private static func stripHTMLComments(_ input: String) -> String {
        var result = ""
        result.reserveCapacity(input.count)
        var cursor = input.startIndex
        while let open = input.range(of: "<!--", range: cursor..<input.endIndex) {
            result.append(contentsOf: input[cursor..<open.lowerBound])
            if let close = input.range(of: "-->", range: open.upperBound..<input.endIndex) {
                cursor = close.upperBound
            } else {
                return result
            }
        }
        result.append(contentsOf: input[cursor..<input.endIndex])
        return result
    }

    private static func scanAssetTags(_ html: String) -> [ScannedTag] {
        var tags: [ScannedTag] = []
        var index = html.startIndex

        while index < html.endIndex {
            guard let lt = html[index...].firstIndex(of: "<") else { break }
            let afterLT = html.index(after: lt)
            guard afterLT < html.endIndex else { break }

            // Parse tag name (ASCII letters only).
            var nameEnd = afterLT
            while nameEnd < html.endIndex, html[nameEnd].isASCII, html[nameEnd].isLetter {
                nameEnd = html.index(after: nameEnd)
            }
            let tagName = html[afterLT..<nameEnd].lowercased()
            guard (tagName == "script" || tagName == "link"),
                  nameEnd < html.endIndex,
                  (html[nameEnd].isWhitespace || html[nameEnd] == ">" || html[nameEnd] == "/") else {
                index = afterLT
                continue
            }

            // Scan until unquoted `>`.
            var cursor = nameEnd
            var inQuote: Character? = nil
            while cursor < html.endIndex {
                let ch = html[cursor]
                if let activeQuote = inQuote {
                    if ch == activeQuote {
                        inQuote = nil
                    }
                } else {
                    if ch == "\"" || ch == "'" {
                        inQuote = ch
                    } else if ch == ">" {
                        break
                    }
                }
                cursor = html.index(after: cursor)
            }
            guard cursor < html.endIndex else { break }

            let attrSlice = html[nameEnd..<cursor]
            let attributes = parseAttributes(attrSlice)
            tags.append(ScannedTag(name: tagName, attributes: attributes))
            index = html.index(after: cursor)
        }

        return tags
    }

    private static func parseAttributes(_ slice: Substring) -> [String: String] {
        var attrs: [String: String] = [:]
        var cursor = slice.startIndex

        while cursor < slice.endIndex {
            // Skip whitespace and trailing `/`.
            while cursor < slice.endIndex,
                  slice[cursor].isWhitespace || slice[cursor] == "/" {
                cursor = slice.index(after: cursor)
            }
            guard cursor < slice.endIndex else { break }

            // Read attribute name.
            let nameStart = cursor
            while cursor < slice.endIndex,
                  !slice[cursor].isWhitespace,
                  slice[cursor] != "=",
                  slice[cursor] != "/",
                  slice[cursor] != ">" {
                cursor = slice.index(after: cursor)
            }
            let rawName = slice[nameStart..<cursor].lowercased()
            guard !rawName.isEmpty else {
                if cursor < slice.endIndex { cursor = slice.index(after: cursor) }
                continue
            }

            // Skip whitespace before optional `=`.
            while cursor < slice.endIndex, slice[cursor].isWhitespace {
                cursor = slice.index(after: cursor)
            }
            guard cursor < slice.endIndex, slice[cursor] == "=" else {
                // Boolean attribute (e.g. `crossorigin`).
                attrs[rawName] = ""
                continue
            }

            // Consume `=` and whitespace.
            cursor = slice.index(after: cursor)
            while cursor < slice.endIndex, slice[cursor].isWhitespace {
                cursor = slice.index(after: cursor)
            }
            guard cursor < slice.endIndex else { break }

            let value: String
            let first = slice[cursor]
            if first == "\"" || first == "'" {
                let quote = first
                cursor = slice.index(after: cursor)
                let valStart = cursor
                while cursor < slice.endIndex, slice[cursor] != quote {
                    cursor = slice.index(after: cursor)
                }
                value = String(slice[valStart..<cursor])
                if cursor < slice.endIndex {
                    cursor = slice.index(after: cursor)
                }
            } else {
                let valStart = cursor
                while cursor < slice.endIndex,
                      !slice[cursor].isWhitespace,
                      slice[cursor] != ">" {
                    cursor = slice.index(after: cursor)
                }
                value = String(slice[valStart..<cursor])
            }

            if attrs[rawName] == nil {
                attrs[rawName] = value
            }
        }

        return attrs
    }
}

/// Persisted map of prefetched public static asset URLs grouped by serialized
/// server origin so deleting a server profile evicts its cached `URLCache`
/// entries cleanly across app restarts without storing any private data.
public struct PrefetchedAssetIndex: Codable, Equatable, Sendable {
    public private(set) var urlsByOrigin: [String: [String]]

    public init(urlsByOrigin: [String: [String]] = [:]) {
        self.urlsByOrigin = urlsByOrigin
    }

    public mutating func record(urls: [URL], forOrigin origin: Origin) {
        let key = origin.serialized
        var existing = urlsByOrigin[key] ?? []
        var seen = Set(existing)
        for url in urls {
            let str = url.absoluteString
            if seen.insert(str).inserted {
                existing.append(str)
            }
        }
        if existing.count > AssetCacheConfig.maxTrackedURLsPerOrigin {
            existing = Array(existing.suffix(AssetCacheConfig.maxTrackedURLsPerOrigin))
        }
        urlsByOrigin[key] = existing
    }

    public mutating func remove(forOrigin origin: Origin) -> [URL] {
        let removed = urlsByOrigin.removeValue(forKey: origin.serialized) ?? []
        return removed.compactMap(URL.init(string:))
    }

    public mutating func removeAll() {
        urlsByOrigin.removeAll()
    }
}
