import Foundation

/// Identifies the PocketAgent deployment type behind a configured URL.
public enum ServerKind: String, Codable, Equatable, Hashable, Sendable, CaseIterable {
    case unknown
    case standalone
    case hub

    public var displayName: String {
        switch self {
        case .unknown:
            return "PocketAgent Server"
        case .standalone:
            return "Standalone Server"
        case .hub:
            return "PocketAgent Hub"
        }
    }
}

/// Errors returned while parsing or normalizing a PocketAgent server URL.
public enum ServerURLValidationError: Error, Equatable, LocalizedError, Sendable {
    case empty
    case missingScheme
    case unsupportedScheme(String)
    case missingHost
    case credentialsNotAllowed
    case invalidPort
    case queryOrFragmentNotAllowed
    case invalidURL

    public var errorDescription: String? {
        switch self {
        case .empty:
            return "Enter a PocketAgent server URL."
        case .missingScheme:
            return "Include https:// or http:// at the start of the URL."
        case .unsupportedScheme(let scheme):
            return "Unsupported scheme \"\(scheme):\". Only https:// and http:// are allowed."
        case .missingHost:
            return "Enter a valid hostname or IP address."
        case .credentialsNotAllowed:
            return "Do not include a username or password in the server URL."
        case .invalidPort:
            return "Port must be between 1 and 65535."
        case .queryOrFragmentNotAllowed:
            return "Enter the base server URL without query parameters or # fragments."
        case .invalidURL:
            return "Enter a valid http:// or https:// server URL."
        }
    }
}

/// Validates and normalizes user-entered PocketAgent base URLs.
///
/// Enforces `http:` / `https:` only, lowercases scheme and host, rejects
/// embedded credentials, queries, and fragments, strips redundant default
/// ports (`:80` / `:443`) while preserving custom ports, and strips trailing
/// slashes from the path.
public enum ServerURLNormalizer {
    public static func defaultPort(for scheme: String) -> Int? {
        switch scheme.lowercased() {
        case "http":
            return 80
        case "https":
            return 443
        default:
            return nil
        }
    }

    public static func normalize(_ raw: String) throws -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            throw ServerURLValidationError.empty
        }
        guard trimmed.rangeOfCharacter(from: .whitespacesAndNewlines) == nil,
              trimmed.rangeOfCharacter(from: .controlCharacters) == nil else {
            throw ServerURLValidationError.invalidURL
        }

        // Distinguish missing scheme ("192.168.1.10:8787" or "hub.local") from
        // explicit unsupported schemes ("ftp://...", "javascript:...", "file:///...").
        if let separatorRange = trimmed.range(of: "://") {
            let rawScheme = String(trimmed[..<separatorRange.lowerBound]).lowercased()
            if rawScheme != "http" && rawScheme != "https" {
                throw ServerURLValidationError.unsupportedScheme(rawScheme)
            }
        } else if let colonIndex = trimmed.firstIndex(of: ":") {
            let prefix = String(trimmed[..<colonIndex]).lowercased()
            let remainder = trimmed[trimmed.index(after: colonIndex)...]
            let isLikelyScheme = !prefix.isEmpty
                && prefix.unicodeScalars.allSatisfy { CharacterSet.alphanumerics.contains($0) || $0 == "+" || $0 == "-" || $0 == "." }
                && !prefix.contains(".")
                && !prefix.allSatisfy(\.isNumber)
                && !remainder.prefix(while: { $0 != "/" && $0 != "?" && $0 != "#" }).allSatisfy(\.isNumber)
            if isLikelyScheme {
                throw ServerURLValidationError.unsupportedScheme(prefix)
            }
            throw ServerURLValidationError.missingScheme
        } else {
            throw ServerURLValidationError.missingScheme
        }

        // Validate explicit numeric port before URLComponents silently drops/fails
        // on out-of-range values like :0 or :99999.
        if let schemeEnd = trimmed.range(of: "://")?.upperBound {
            let afterScheme = trimmed[schemeEnd...]
            let authority = afterScheme.prefix { $0 != "/" && $0 != "?" && $0 != "#" }
            let hostPort = authority.split(separator: "@", maxSplits: 1).last ?? authority
            let portSlice: Substring?
            if hostPort.hasPrefix("[") {
                if let close = hostPort.firstIndex(of: "]") {
                    let tail = hostPort[hostPort.index(after: close)...]
                    portSlice = tail.hasPrefix(":") ? tail.dropFirst() : nil
                } else {
                    throw ServerURLValidationError.invalidURL
                }
            } else if let colon = hostPort.lastIndex(of: ":") {
                portSlice = hostPort[hostPort.index(after: colon)...]
            } else {
                portSlice = nil
            }
            if let portSlice, !portSlice.isEmpty {
                guard portSlice.allSatisfy(\.isASCII),
                      portSlice.allSatisfy(\.isNumber),
                      let parsedPort = Int(portSlice),
                      (1...65535).contains(parsedPort) else {
                    throw ServerURLValidationError.invalidPort
                }
            } else if let portSlice, portSlice.isEmpty {
                throw ServerURLValidationError.invalidPort
            }
        }

        guard var components = URLComponents(string: trimmed) else {
            throw ServerURLValidationError.invalidURL
        }

        guard let rawScheme = components.scheme?.lowercased(),
              rawScheme == "http" || rawScheme == "https" else {
            throw ServerURLValidationError.unsupportedScheme(components.scheme ?? "")
        }

        if components.user != nil || components.password != nil {
            throw ServerURLValidationError.credentialsNotAllowed
        }

        if components.percentEncodedQuery != nil || components.percentEncodedFragment != nil {
            throw ServerURLValidationError.queryOrFragmentNotAllowed
        }

        guard let rawHost = components.host, !rawHost.isEmpty else {
            throw ServerURLValidationError.missingHost
        }

        // Reject backslashes or stray brackets that can cause parser confusion.
        if rawHost.contains("\\") || rawHost.contains("@") || rawHost.contains(" ") {
            throw ServerURLValidationError.invalidURL
        }

        components.scheme = rawScheme
        components.host = rawHost.lowercased()

        if let port = components.port {
            guard (1...65535).contains(port) else {
                throw ServerURLValidationError.invalidPort
            }
            if port == defaultPort(for: rawScheme) {
                components.port = nil
            }
        }

        var path = components.percentEncodedPath
        while path.hasSuffix("/") {
            path.removeLast()
        }
        components.percentEncodedPath = path

        guard let normalized = components.string, URL(string: normalized) != nil else {
            throw ServerURLValidationError.invalidURL
        }
        return normalized
    }

    /// Produces a readable default label from a normalized server URL.
    public static func defaultDisplayName(for normalizedURLString: String) -> String {
        guard let components = URLComponents(string: normalizedURLString),
              let host = components.host, !host.isEmpty else {
            return normalizedURLString
        }
        let formattedHost = host.contains(":") ? "[\(host)]" : host
        if let port = components.port {
            return "\(formattedHost):\(port)"
        }
        return formattedHost
    }
}

/// Classifies hostnames for plain-HTTP / ATS (`NSAllowsLocalNetworking`) /
/// `POCKETAGENT_COOKIE_SECURE` guidance.
///
/// Per Apple's `NSAllowsLocalNetworking` rules, iOS exempts local IP literals
/// (including Tailscale `100.64.0.0/10` and `fd7a:` ULA), unqualified single-label
/// hostnames (including Tailscale MagicDNS short names), and `.local` (mDNS)
/// domains. Qualified DNS suffixes such as `.ts.net`, `.lan`, `.home`,
/// `.home.arpa`, and `.internal` are NOT covered and require HTTPS unless an
/// explicit `NSExceptionDomains` entry is added.
public enum LocalNetworkClassifier {
    private static let atsBlockedPrivateSuffixes = [
        ".ts.net",
        ".lan",
        ".home",
        ".home.arpa",
        ".internal",
    ]

    public static func isLoopback(host: String) -> Bool {
        let lower = stripBrackets(host).lowercased()
        if lower == "localhost" || lower == "::1" || lower == "0:0:0:0:0:0:0:1" {
            return true
        }
        if let octets = parseIPv4(lower) {
            return octets[0] == 127
        }
        return false
    }

    /// Returns `true` only for hosts covered by iOS `NSAllowsLocalNetworking`
    /// for plain HTTP: loopback, local/Tailscale IP literals, unqualified
    /// single-label hostnames, and `.local` (Bonjour/mDNS) names.
    public static func isLocalNetwork(host: String) -> Bool {
        let lower = stripBrackets(host).lowercased()
        guard !lower.isEmpty else { return false }
        if isLoopback(host: lower) {
            return true
        }
        if let octets = parseIPv4(lower) {
            // 10.0.0.0/8 (RFC 1918)
            if octets[0] == 10 { return true }
            // 172.16.0.0/12 (RFC 1918)
            if octets[0] == 172 && (16...31).contains(octets[1]) { return true }
            // 192.168.0.0/16 (RFC 1918)
            if octets[0] == 192 && octets[1] == 168 { return true }
            // 100.64.0.0/10 (CGNAT / Tailscale)
            if octets[0] == 100 && (64...127).contains(octets[1]) { return true }
            // 169.254.0.0/16 (link-local)
            if octets[0] == 169 && octets[1] == 254 { return true }
            return false
        }
        if lower.contains(":") {
            // IPv6 ULA fc00::/7 (includes Tailscale fd7a:115c:a1e0::/48)
            // and link-local fe80::/10.
            let firstGroup = lower.split(separator: ":", omittingEmptySubsequences: false).first ?? ""
            if let value = UInt16(firstGroup, radix: 16) {
                if (value & 0xfe00) == 0xfc00 { return true }
                if (value & 0xffc0) == 0xfe80 { return true }
            }
            return false
        }
        if !lower.contains(".") {
            return true
        }
        return lower.hasSuffix(".local") && lower.count > ".local".count
    }

    public static func isTailscaleDomain(host: String) -> Bool {
        let lower = stripBrackets(host).lowercased()
        return lower.hasSuffix(".ts.net") && lower.count > ".ts.net".count
    }

    /// Returns `true` for common private/VPN qualified DNS suffixes (`.ts.net`,
    /// `.lan`, `.home`, `.home.arpa`, `.internal`) that look local to users but
    /// are NOT exempted from HTTPS by iOS `NSAllowsLocalNetworking`.
    public static func isATSBlockedPrivateDomain(host: String) -> Bool {
        let lower = stripBrackets(host).lowercased()
        return atsBlockedPrivateSuffixes.contains { lower.hasSuffix($0) && lower.count > $0.count }
    }

    private static func stripBrackets(_ host: String) -> String {
        if host.hasPrefix("[") && host.hasSuffix("]") {
            return String(host.dropFirst().dropLast())
        }
        return host
    }

    private static func parseIPv4(_ host: String) -> [UInt8]? {
        let parts = host.split(separator: ".", omittingEmptySubsequences: false)
        guard parts.count == 4 else { return nil }
        var octets: [UInt8] = []
        octets.reserveCapacity(4)
        for part in parts {
            guard !part.isEmpty, part.allSatisfy(\.isNumber), let value = UInt8(part) else {
                return nil
            }
            octets.append(value)
        }
        return octets
    }
}

/// A saved PocketAgent Hub or standalone server entry.
///
/// Stores connection metadata only — never auth tokens, passwords, or session
/// cookies (cookies live in `WKWebsiteDataStore.default()`).
public struct ServerProfile: Identifiable, Codable, Equatable, Hashable, Sendable {
    public let id: UUID
    public var name: String
    public var urlString: String
    public var kind: ServerKind
    public var lastVersion: String?
    public var lastConnectedAt: Date?
    public let createdAt: Date
    /// Epoch milliseconds of the last user-initiated metadata edit (name/URL/kind/colorTag),
    /// used for deterministic last-write-wins iCloud KVS merge in `PaidRelease` (PA-365 / PA-397).
    public var updatedAtEpochMs: Int64
    /// Optional non-secret safety color badge for this server (PA-397).
    public var colorTag: HostColorTag?
    /// Optional per-Hub-host safety color badges keyed by opaque Hub host ID (PA-397).
    public var hostColorTags: [String: HostColorTag]

    enum CodingKeys: String, CodingKey {
        case id
        case name
        case urlString
        case kind
        case lastVersion
        case lastConnectedAt
        case createdAt
        case updatedAtEpochMs
        case colorTag
        case hostColorTags
    }

    public init(
        id: UUID = UUID(),
        name: String,
        urlString: String,
        kind: ServerKind = .unknown,
        lastVersion: String? = nil,
        lastConnectedAt: Date? = nil,
        createdAt: Date = Date(),
        updatedAtEpochMs: Int64? = nil,
        colorTag: HostColorTag? = nil,
        hostColorTags: [String: HostColorTag] = [:]
    ) throws {
        let normalized = try ServerURLNormalizer.normalize(urlString)
        let trimmedName = name.trimmingCharacters(in: .whitespacesAndNewlines)
        self.id = id
        self.name = trimmedName.isEmpty ? ServerURLNormalizer.defaultDisplayName(for: normalized) : trimmedName
        self.urlString = normalized
        self.kind = kind
        self.lastVersion = lastVersion
        self.lastConnectedAt = lastConnectedAt
        self.createdAt = createdAt
        self.updatedAtEpochMs = updatedAtEpochMs ?? Int64(createdAt.timeIntervalSince1970 * 1000)
        self.colorTag = colorTag
        self.hostColorTags = HostColorTagValidator.sanitizeHostColorTags(hostColorTags)
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let id = try container.decode(UUID.self, forKey: .id)
        let name = try container.decode(String.self, forKey: .name)
        let urlString = try container.decode(String.self, forKey: .urlString)
        let kind = try container.decodeIfPresent(ServerKind.self, forKey: .kind) ?? .unknown
        let lastVersion = try container.decodeIfPresent(String.self, forKey: .lastVersion)
        let lastConnectedAt = try container.decodeIfPresent(Date.self, forKey: .lastConnectedAt)
        let createdAt = try container.decodeIfPresent(Date.self, forKey: .createdAt) ?? Date()
        let updatedAtEpochMs = try container.decodeIfPresent(Int64.self, forKey: .updatedAtEpochMs)
            ?? Int64(createdAt.timeIntervalSince1970 * 1000)
        let colorTag = try container.decodeIfPresent(HostColorTag.self, forKey: .colorTag)
        let rawHostTags = try container.decodeIfPresent([String: HostColorTag].self, forKey: .hostColorTags) ?? [:]
        self.id = id
        self.name = name
        self.urlString = urlString
        self.kind = kind
        self.lastVersion = lastVersion
        self.lastConnectedAt = lastConnectedAt
        self.createdAt = createdAt
        self.updatedAtEpochMs = updatedAtEpochMs
        self.colorTag = colorTag
        self.hostColorTags = HostColorTagValidator.sanitizeHostColorTags(rawHostTags)
    }

    public var url: URL? {
        URL(string: urlString)
    }

    public var origin: Origin? {
        Origin(urlString: urlString)
    }

    public var isPlainHTTP: Bool {
        origin?.scheme == "http"
    }

    public var isLocalNetworkHost: Bool {
        guard let host = origin?.host else { return false }
        return LocalNetworkClassifier.isLocalNetwork(host: host)
    }
}
