import Foundation

/// Constants shared between Bonjour mDNS discovery (`BonjourBrowser`) and
/// `ServerOnboardingView` (PA-350).
public enum BonjourDiscoveryConstants {
    public static let serviceType = "_pocketagent._tcp"
    public static let defaultDomain = "local."
    public static let maxDisplayLabelLength = 80
    public static let maxVersionLength = 64
    public static let maxProtocolLength = 32
    public static let maxDiscoveredServers = 32
}

/// Errors thrown while validating untrusted Bonjour/mDNS advertisements.
///
/// mDNS broadcasts on a LAN are unauthenticated by nature, so every scheme,
/// hostname, port, and TXT field must be strictly validated before pre-filling
/// the onboarding form (and never auto-connected without user confirmation).
public enum BonjourDiscoveryError: Error, Equatable, Sendable {
    case unsafeScheme(String)
    case invalidPort(Int)
    case invalidPortValue(String)
    case invalidHost(String)
    case invalidURL
}

/// Parsed, sanitized TXT record metadata for a `_pocketagent._tcp` service.
///
/// Mirrors `MDNS_TXT_KEYS` in `packages/protocol/src/hub-discovery.ts`
/// (`txtvers`, `role`, `version`, `proto`, `scheme`) plus optional `label` and `port`.
public struct BonjourTXTRecord: Equatable, Hashable, Sendable {
    public let txtVersion: String?
    public let role: ServerKind
    public let label: String?
    public let version: String?
    public let protocolRange: String?
    public let scheme: String
    public let txtPort: Int?

    public init(
        txtVersion: String? = nil,
        role: ServerKind = .unknown,
        label: String? = nil,
        version: String? = nil,
        protocolRange: String? = nil,
        scheme: String = "http",
        txtPort: Int? = nil
    ) {
        self.txtVersion = txtVersion
        self.role = role
        self.label = label
        self.version = version
        self.protocolRange = protocolRange
        self.scheme = scheme
        self.txtPort = txtPort
    }
}

/// A validated nearby PocketAgent backend or Hub discovered via Bonjour.
public struct BonjourDiscoveredServer: Identifiable, Equatable, Hashable, Sendable {
    public let id: String
    public let serviceName: String
    public let displayName: String
    public let host: String
    public let port: Int
    public let scheme: String
    public let urlString: String
    public let role: ServerKind
    public let version: String?
    public let protocolRange: String?

    public init(
        id: String,
        serviceName: String,
        displayName: String,
        host: String,
        port: Int,
        scheme: String,
        urlString: String,
        role: ServerKind,
        version: String? = nil,
        protocolRange: String? = nil
    ) {
        self.id = id
        self.serviceName = serviceName
        self.displayName = displayName
        self.host = host
        self.port = port
        self.scheme = scheme
        self.urlString = urlString
        self.role = role
        self.version = version
        self.protocolRange = protocolRange
    }
}

/// Parses and validates `_pocketagent._tcp` TXT dictionaries.
public enum BonjourTXTRecordParser {
    public static func parse(dataDictionary: [String: Data]) throws -> BonjourTXTRecord {
        var stringDict: [String: String] = [:]
        stringDict.reserveCapacity(dataDictionary.count)
        for (key, value) in dataDictionary {
            if let decoded = String(data: value, encoding: .utf8) {
                stringDict[key] = decoded
            }
        }
        return try parse(stringDictionary: stringDict)
    }

    public static func parse(stringDictionary: [String: String]) throws -> BonjourTXTRecord {
        var lower: [String: String] = [:]
        lower.reserveCapacity(stringDictionary.count)
        for (key, value) in stringDictionary {
            lower[key.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()] = value
        }

        let scheme: String
        if let rawScheme = lower["scheme"] {
            let normalized = rawScheme.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            if normalized.isEmpty {
                scheme = "http"
            } else if normalized == "http" || normalized == "https" {
                scheme = normalized
            } else {
                throw BonjourDiscoveryError.unsafeScheme(normalized)
            }
        } else {
            scheme = "http"
        }

        let txtPort: Int?
        if let rawPort = lower["port"]?.trimmingCharacters(in: .whitespacesAndNewlines),
           !rawPort.isEmpty {
            guard rawPort.allSatisfy(\.isASCII),
                  rawPort.allSatisfy(\.isNumber),
                  let parsed = Int(rawPort),
                  (1...65535).contains(parsed) else {
                throw BonjourDiscoveryError.invalidPortValue(rawPort)
            }
            txtPort = parsed
        } else {
            txtPort = nil
        }

        let role: ServerKind
        switch lower["role"]?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "hub":
            role = .hub
        case "server", "standalone":
            role = .standalone
        default:
            role = .unknown
        }

        let label = sanitizeText(lower["label"], maxScalars: BonjourDiscoveryConstants.maxDisplayLabelLength)
        let version = sanitizeText(lower["version"], maxScalars: BonjourDiscoveryConstants.maxVersionLength)
        let proto = sanitizeText(lower["proto"], maxScalars: BonjourDiscoveryConstants.maxProtocolLength)
        let txtVersion = sanitizeText(lower["txtvers"], maxScalars: 16)

        return BonjourTXTRecord(
            txtVersion: txtVersion,
            role: role,
            label: label,
            version: version,
            protocolRange: proto,
            scheme: scheme,
            txtPort: txtPort
        )
    }

    public static func sanitizeText(_ raw: String?, maxScalars: Int) -> String? {
        guard let raw, maxScalars > 0 else { return nil }
        var cleaned = String()
        cleaned.reserveCapacity(min(raw.count, maxScalars))
        var lastWasSpace = false
        for scalar in raw.unicodeScalars {
            if CharacterSet.controlCharacters.contains(scalar)
                || CharacterSet.newlines.contains(scalar)
                || CharacterSet.whitespaces.contains(scalar) {
                if !cleaned.isEmpty && !lastWasSpace {
                    cleaned.append(" ")
                    lastWasSpace = true
                }
            } else {
                cleaned.unicodeScalars.append(scalar)
                lastWasSpace = false
            }
            if cleaned.unicodeScalars.count >= maxScalars {
                break
            }
        }
        let trimmed = cleaned.trimmingCharacters(in: .whitespaces)
        return trimmed.isEmpty ? nil : trimmed
    }
}

/// Builds and strictly normalizes URLs from resolved Bonjour endpoints.
public enum BonjourURLNormalizer {
    public static func buildServerURL(
        scheme: String,
        host: String,
        port: Int
    ) throws -> String {
        let lowerScheme = scheme.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard lowerScheme == "http" || lowerScheme == "https" else {
            throw BonjourDiscoveryError.unsafeScheme(lowerScheme)
        }
        guard (1...65535).contains(port) else {
            throw BonjourDiscoveryError.invalidPort(port)
        }

        var normalizedHost = host.trimmingCharacters(in: .whitespacesAndNewlines)
        if normalizedHost.hasPrefix("[") && normalizedHost.hasSuffix("]") {
            normalizedHost = String(normalizedHost.dropFirst().dropLast())
        }
        if normalizedHost.hasSuffix(".") {
            normalizedHost.removeLast()
        }
        guard !normalizedHost.isEmpty,
              normalizedHost.rangeOfCharacter(from: .whitespacesAndNewlines) == nil,
              normalizedHost.rangeOfCharacter(from: .controlCharacters) == nil,
              !normalizedHost.contains("/"),
              !normalizedHost.contains("\\"),
              !normalizedHost.contains("@"),
              !normalizedHost.contains("?"),
              !normalizedHost.contains("#"),
              !normalizedHost.contains("%"),
              !normalizedHost.contains("..") else {
            throw BonjourDiscoveryError.invalidHost(host)
        }

        let formattedHost = normalizedHost.contains(":") ? "[\(normalizedHost)]" : normalizedHost
        let rawURL = "\(lowerScheme)://\(formattedHost):\(port)"
        do {
            return try ServerURLNormalizer.normalize(rawURL)
        } catch {
            throw BonjourDiscoveryError.invalidURL
        }
    }
}

/// Combines Bonjour service metadata, TXT record, and resolved host/port into
/// a validated `BonjourDiscoveredServer`.
public enum BonjourDiscoveryParser {
    public static func makeServer(
        serviceName: String,
        domain: String = BonjourDiscoveryConstants.defaultDomain,
        host: String,
        srvPort: Int?,
        txt: [String: String] = [:]
    ) throws -> BonjourDiscoveredServer {
        let parsedTXT = try BonjourTXTRecordParser.parse(stringDictionary: txt)
        let effectivePort: Int
        if let srvPort {
            guard (1...65535).contains(srvPort) else {
                throw BonjourDiscoveryError.invalidPort(srvPort)
            }
            effectivePort = srvPort
        } else if let txtPort = parsedTXT.txtPort {
            effectivePort = txtPort
        } else {
            throw BonjourDiscoveryError.invalidPort(0)
        }

        let urlString = try BonjourURLNormalizer.buildServerURL(
            scheme: parsedTXT.scheme,
            host: host,
            port: effectivePort
        )
        let sanitizedServiceName = BonjourTXTRecordParser.sanitizeText(
            serviceName,
            maxScalars: BonjourDiscoveryConstants.maxDisplayLabelLength
        ) ?? ServerURLNormalizer.defaultDisplayName(for: urlString)
        let displayName = parsedTXT.label ?? sanitizedServiceName
        let cleanDomain = domain.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let id = "\(sanitizedServiceName.lowercased())|\(cleanDomain)|\(urlString)"

        return BonjourDiscoveredServer(
            id: id,
            serviceName: sanitizedServiceName,
            displayName: displayName,
            host: host.trimmingCharacters(in: .whitespacesAndNewlines).trimmingCharacters(in: CharacterSet(charactersIn: ".")),
            port: effectivePort,
            scheme: parsedTXT.scheme,
            urlString: urlString,
            role: parsedTXT.role,
            version: parsedTXT.version,
            protocolRange: parsedTXT.protocolRange
        )
    }
}
