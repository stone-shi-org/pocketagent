import Foundation

/// A canonical web security origin `(scheme, host, effectivePort)`.
public struct Origin: Hashable, Equatable, Sendable, CustomStringConvertible {
    public let scheme: String
    public let host: String
    public let port: Int

    public init?(scheme: String, host: String, port: Int?) {
        let lowerScheme = scheme.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard let defaultPort = ServerURLNormalizer.defaultPort(for: lowerScheme) else {
            return nil
        }

        var lowerHost = host.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if lowerHost.hasPrefix("[") && lowerHost.hasSuffix("]") {
            lowerHost = String(lowerHost.dropFirst().dropLast())
        }
        guard !lowerHost.isEmpty,
              lowerHost.rangeOfCharacter(from: .whitespacesAndNewlines) == nil,
              !lowerHost.contains("/"),
              !lowerHost.contains("\\"),
              !lowerHost.contains("@") else {
            return nil
        }

        let effectivePort: Int
        if let port {
            guard (1...65535).contains(port) else { return nil }
            effectivePort = port
        } else {
            effectivePort = defaultPort
        }

        self.scheme = lowerScheme
        self.host = lowerHost
        self.port = effectivePort
    }

    public init?(url: URL) {
        guard let components = URLComponents(url: url, resolvingAgainstBaseURL: true),
              let scheme = components.scheme,
              let host = components.host else {
            return nil
        }
        self.init(scheme: scheme, host: host, port: components.port)
    }

    public init?(urlString: String) {
        guard let url = URL(string: urlString) else { return nil }
        self.init(url: url)
    }

    public var serialized: String {
        let formattedHost = host.contains(":") ? "[\(host)]" : host
        if ServerURLNormalizer.defaultPort(for: scheme) == port {
            return "\(scheme)://\(formattedHost)"
        }
        return "\(scheme)://\(formattedHost):\(port)"
    }

    public var description: String {
        serialized
    }
}

/// Exact `(scheme, host, port)` origin boundary for a configured PocketAgent server.
///
/// Reused by media-capture permission auto-grant (`WKUIDelegate`) and the
/// upcoming native JS<->Swift bridge. Always rejects mismatched schemes,
/// subdomain spoofing, mismatched ports, and non-main frames (subframes).
public struct OriginGuard: Equatable, Sendable {
    public let allowedOrigin: Origin

    public init(allowedOrigin: Origin) {
        self.allowedOrigin = allowedOrigin
    }

    public init?(allowedURL: URL) {
        guard let origin = Origin(url: allowedURL) else { return nil }
        self.allowedOrigin = origin
    }

    public init?(allowedURLString: String) {
        guard let origin = Origin(urlString: allowedURLString) else { return nil }
        self.allowedOrigin = origin
    }

    public func isAllowed(origin: Origin, isMainFrame: Bool) -> Bool {
        guard isMainFrame else { return false }
        return origin == allowedOrigin
    }

    public func isAllowed(scheme: String, host: String, port: Int?, isMainFrame: Bool) -> Bool {
        guard isMainFrame,
              let candidate = Origin(scheme: scheme, host: host, port: port) else {
            return false
        }
        return candidate == allowedOrigin
    }

    public func isAllowed(url: URL?, isMainFrame: Bool) -> Bool {
        guard isMainFrame,
              let url,
              let candidate = Origin(url: url) else {
            return false
        }
        return candidate == allowedOrigin
    }

    /// Evaluates whether a WebKit request from a `WKFrameInfo` / `WKSecurityOrigin`
    /// matches the configured allowed origin on the main frame.
    ///
    /// WebKit reports `WKSecurityOrigin.port == 0` when the default port for the
    /// scheme is used. Negative ports are rejected. When `frameURL` is provided,
    /// its origin must also match to defend against opaque or `about:blank` frames.
    public func isAllowed(
        securityOriginScheme: String,
        host: String,
        port: Int,
        isMainFrame: Bool,
        frameURL: URL?
    ) -> Bool {
        guard isMainFrame, port >= 0 else { return false }
        let normalizedPort: Int? = port == 0 ? nil : port
        guard let securityOrigin = Origin(scheme: securityOriginScheme, host: host, port: normalizedPort),
              securityOrigin == allowedOrigin else {
            return false
        }
        if let frameURL {
            guard let frameOrigin = Origin(url: frameURL), frameOrigin == allowedOrigin else {
                return false
            }
        }
        return true
    }

    /// Evaluates whether a WebKit media-capture request should be auto-granted.
    public func shouldGrantMediaPermission(
        securityOriginScheme: String,
        host: String,
        port: Int,
        isMainFrame: Bool,
        frameURL: URL?
    ) -> Bool {
        isAllowed(
            securityOriginScheme: securityOriginScheme,
            host: host,
            port: port,
            isMainFrame: isMainFrame,
            frameURL: frameURL
        )
    }

    /// Checks whether a navigation URL shares the allowed origin regardless of frame.
    ///
    /// Used to keep in-app links and same-origin preview iframes inside `WKWebView`
    /// while handing external links to Safari.
    public func isSameOriginNavigation(url: URL?) -> Bool {
        guard let url, let candidate = Origin(url: url) else { return false }
        return candidate == allowedOrigin
    }
}
