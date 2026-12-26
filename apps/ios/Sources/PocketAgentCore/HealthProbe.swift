import Foundation

/// Mirrors `ProtocolRange` in `packages/protocol/src/protocol-negotiation.ts`.
public struct ProtocolRange: Codable, Equatable, Hashable, Sendable {
    public let min: Int
    public let max: Int

    public init(min: Int, max: Int) {
        self.min = min
        self.max = max
    }
}

/// Mirrors `HealthResponse` in `packages/protocol/src/http.ts`.
///
/// Unknown fields are ignored automatically by `JSONDecoder`. Both standalone
/// `apps/server` and `apps/hub` return this shape from `GET /health`.
public struct HealthPayload: Codable, Equatable, Hashable, Sendable {
    public let status: String
    public let version: String
    public let protocolRange: ProtocolRange
    public let uptimeSeconds: Double
    /// Optional forward-compatible hint if a server ever advertises its mode.
    public let mode: String?

    enum CodingKeys: String, CodingKey {
        case status
        case version
        case protocolRange = "protocol"
        case uptimeSeconds
        case mode
    }

    public init(
        status: String,
        version: String,
        protocolRange: ProtocolRange,
        uptimeSeconds: Double,
        mode: String? = nil
    ) {
        self.status = status
        self.version = version
        self.protocolRange = protocolRange
        self.uptimeSeconds = uptimeSeconds
        self.mode = mode
    }
}

public enum TransportNoticeSeverity: Equatable, Sendable {
    case info
    case warning
}

public struct TransportNotice: Equatable, Sendable {
    public let severity: TransportNoticeSeverity
    public let title: String
    public let message: String

    public init(severity: TransportNoticeSeverity, title: String, message: String) {
        self.severity = severity
        self.title = title
        self.message = message
    }

    /// Returns TLS / `POCKETAGENT_COOKIE_SECURE` guidance for a server URL, or `nil` for HTTPS.
    public static func forURLString(_ normalizedURLString: String) -> TransportNotice? {
        guard let origin = Origin(urlString: normalizedURLString) else { return nil }
        return forOrigin(origin)
    }

    public static func forOrigin(_ origin: Origin) -> TransportNotice? {
        guard origin.scheme == "http" else { return nil }
        if LocalNetworkClassifier.isLocalNetwork(host: origin.host) {
            var extra = ""
            if LocalNetworkClassifier.isLoopback(host: origin.host) {
                extra = " Note: on an iPhone or iPad, localhost refers to the device itself, not your computer."
            }
            return TransportNotice(
                severity: .info,
                title: "Plain HTTP on local network",
                message: "Allowed by iOS for local IP addresses (including Tailscale 100.x/fd7a:), unqualified hostnames, and .local names. Session cookies work over plain HTTP only when the server sets POCKETAGENT_COOKIE_SECURE=false (production and Docker default to true). Passkeys and remote internet access require HTTPS.\(extra)"
            )
        }
        if LocalNetworkClassifier.isTailscaleDomain(host: origin.host) {
            return TransportNotice(
                severity: .warning,
                title: "HTTPS required for .ts.net domains",
                message: "iOS App Transport Security blocks plain HTTP to .ts.net names because NSAllowsLocalNetworking only covers local IPs, unqualified hostnames, and .local. Use https:// (for example via tailscale serve or tailscale cert), or connect with the host's Tailscale IP (100.x) or short MagicDNS name."
            )
        }
        if LocalNetworkClassifier.isATSBlockedPrivateDomain(host: origin.host) {
            return TransportNotice(
                severity: .warning,
                title: "HTTPS required for this domain",
                message: "iOS App Transport Security blocks plain HTTP to .lan, .home, .home.arpa, and .internal domains because NSAllowsLocalNetworking only covers local IPs, unqualified hostnames, and .local. Switch to https://, or use the host's LAN IP or .local name."
            )
        }
        return TransportNotice(
            severity: .warning,
            title: "HTTPS required for remote servers",
            message: "iOS App Transport Security blocks plain HTTP to non-local hosts. Use https://, or connect using a local/Tailscale IP address, unqualified hostname, or .local name."
        )
    }
}

public struct HealthProbeSuccess: Equatable, Sendable {
    public let normalizedURLString: String
    public let kind: ServerKind
    public let version: String
    public let protocolRange: ProtocolRange
    public let uptimeSeconds: Double
    public let transportNotice: TransportNotice?
    /// Measured round-trip latency of `GET /health` in milliseconds, when timed.
    public let latencyMs: Int?

    public init(
        normalizedURLString: String,
        kind: ServerKind,
        version: String,
        protocolRange: ProtocolRange,
        uptimeSeconds: Double,
        transportNotice: TransportNotice?,
        latencyMs: Int? = nil
    ) {
        self.normalizedURLString = normalizedURLString
        self.kind = kind
        self.version = version
        self.protocolRange = protocolRange
        self.uptimeSeconds = uptimeSeconds
        self.transportNotice = transportNotice
        self.latencyMs = latencyMs.map { max(0, $0) }
    }
}

public enum HealthProbeErrorKind: Equatable, Sendable {
    case invalidURL
    case tlsError
    case atsBlocked
    case offline
    case unreachable
    case timeout
    case httpStatus(Int)
    case unexpectedResponse
}

public struct HealthProbeFailure: Error, Equatable, Sendable {
    public let kind: HealthProbeErrorKind
    public let title: String
    public let message: String
    public let guidance: String?

    public init(kind: HealthProbeErrorKind, title: String, message: String, guidance: String? = nil) {
        self.kind = kind
        self.title = title
        self.message = message
        self.guidance = guidance
    }

    public static func from(error: Error, targetURL: URL?) -> HealthProbeFailure {
        let nsError = error as NSError
        if nsError.domain == NSURLErrorDomain {
            let code = URLError.Code(rawValue: nsError.code)
            let isLoopback = targetURL?.host.map(LocalNetworkClassifier.isLoopback(host:)) ?? false
            switch code {
            case .notConnectedToInternet, .networkConnectionLost, .dataNotAllowed:
                return HealthProbeFailure(
                    kind: .offline,
                    title: "You appear to be offline",
                    message: "No active network connection is available to reach this server.",
                    guidance: "Check Wi-Fi, cellular, or Tailscale and try again."
                )
            case .appTransportSecurityRequiresSecureConnection:
                let host = targetURL?.host ?? ""
                let guidance: String
                if LocalNetworkClassifier.isTailscaleDomain(host: host) {
                    guidance = "iOS does not exempt .ts.net from ATS. Use https:// (e.g. tailscale serve / tailscale cert), or connect with the Tailscale IP (100.x) or short MagicDNS name."
                } else if LocalNetworkClassifier.isATSBlockedPrivateDomain(host: host) {
                    guidance = "iOS does not exempt .lan, .home, .home.arpa, or .internal from ATS. Use https://, or connect with the host's LAN IP, unqualified hostname, or .local name."
                } else {
                    guidance = "Change the URL to https://, or use a local/Tailscale IP address, unqualified hostname, or .local name."
                }
                return HealthProbeFailure(
                    kind: .atsBlocked,
                    title: "Blocked by App Transport Security",
                    message: "iOS requires HTTPS for this host.",
                    guidance: guidance
                )
            case .clientCertificateRequired:
                return HealthProbeFailure(
                    kind: .tlsError,
                    title: "Client certificate required",
                    message: nsError.localizedDescription,
                    guidance: "This server requires an mTLS client certificate. Import a .p12 or .pfx certificate below and test again."
                )
            case .clientCertificateRejected:
                return HealthProbeFailure(
                    kind: .tlsError,
                    title: "Client certificate rejected",
                    message: nsError.localizedDescription,
                    guidance: "The server rejected the configured mTLS client certificate. Verify it matches this host and is not expired, or replace it below."
                )
            case .serverCertificateUntrusted,
                 .serverCertificateHasUnknownRoot,
                 .serverCertificateHasBadDate,
                 .serverCertificateNotYetValid,
                 .secureConnectionFailed:
                return HealthProbeFailure(
                    kind: .tlsError,
                    title: "TLS certificate could not be verified",
                    message: nsError.localizedDescription,
                    guidance: "Verify the hostname matches the certificate. For a private CA, install the root profile in Settings → General → VPN & Device Management and enable it under About → Certificate Trust Settings."
                )
            case .timedOut:
                return HealthProbeFailure(
                    kind: .timeout,
                    title: "Connection timed out",
                    message: "The server did not respond in time.",
                    guidance: isLoopback
                        ? "On iPhone and iPad, localhost points to the device itself. Use your server's LAN IP or Tailscale hostname."
                        : "Confirm PocketAgent is running, listening on the expected port, and reachable from this network."
                )
            case .cannotFindHost, .dnsLookupFailed, .cannotConnectToHost:
                return HealthProbeFailure(
                    kind: .unreachable,
                    title: "Server unreachable",
                    message: nsError.localizedDescription,
                    guidance: isLoopback
                        ? "On iPhone and iPad, localhost points to the device itself. Use your server's LAN IP or Tailscale hostname."
                        : "Check the hostname, port, firewall, and Tailscale connection."
                )
            default:
                break
            }
        }
        return HealthProbeFailure(
            kind: .unreachable,
            title: "Could not reach server",
            message: error.localizedDescription,
            guidance: nil
        )
    }
}

public protocol HTTPTransport: Sendable {
    func data(for request: URLRequest) async throws -> (Data, HTTPURLResponse)
}

public final class URLSessionHTTPTransport: HTTPTransport, @unchecked Sendable {
    private let configuration: URLSessionConfiguration
    private let mtlsProvider: (any MTLSClientCredentialProvider)?

    public init(
        timeoutInterval: TimeInterval = 8,
        mtlsProvider: (any MTLSClientCredentialProvider)? = nil
    ) {
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = timeoutInterval
        config.timeoutIntervalForResource = timeoutInterval
        config.httpShouldSetCookies = false
        config.httpCookieAcceptPolicy = .never
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        self.configuration = config
        self.mtlsProvider = mtlsProvider
    }

    public func data(for request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let delegate: SameOriginRedirectDelegate? = request.url.flatMap {
            OriginGuard(allowedURL: $0).map {
                SameOriginRedirectDelegate(originGuard: $0, mtlsProvider: mtlsProvider)
            }
        }
        let session = URLSession(configuration: configuration, delegate: delegate, delegateQueue: nil)
        defer { session.finishTasksAndInvalidate() }

        let (data, response) = try await session.data(for: request)
        guard let http = response as? HTTPURLResponse else {
            throw HealthProbeFailure(
                kind: .unexpectedResponse,
                title: "Unexpected response",
                message: "The server did not return an HTTP response."
            )
        }
        return (data, http)
    }
}

/// Probes `GET /health` during onboarding and determines Hub vs standalone mode.
public struct HealthProbeClient: Sendable {
    private let transport: HTTPTransport

    public init(transport: HTTPTransport = URLSessionHTTPTransport()) {
        self.transport = transport
    }

    public func probe(rawURLString: String) async -> Result<HealthProbeSuccess, HealthProbeFailure> {
        let normalized: String
        do {
            normalized = try ServerURLNormalizer.normalize(rawURLString)
        } catch let error as ServerURLValidationError {
            return .failure(HealthProbeFailure(
                kind: .invalidURL,
                title: "Invalid URL",
                message: error.localizedDescription
            ))
        } catch {
            return .failure(HealthProbeFailure(
                kind: .invalidURL,
                title: "Invalid URL",
                message: error.localizedDescription
            ))
        }

        guard let baseURL = URL(string: normalized),
              let healthURL = URL(string: "\(normalized)/health") else {
            return .failure(HealthProbeFailure(
                kind: .invalidURL,
                title: "Invalid URL",
                message: "Could not build the /health endpoint URL."
            ))
        }

        var request = URLRequest(url: healthURL)
        request.httpMethod = "GET"
        request.setValue("application/json", forHTTPHeaderField: "Accept")

        let data: Data
        let response: HTTPURLResponse
        let startedAt = Date()
        do {
            (data, response) = try await transport.data(for: request)
        } catch let failure as HealthProbeFailure {
            return .failure(failure)
        } catch {
            return .failure(HealthProbeFailure.from(error: error, targetURL: baseURL))
        }
        let elapsedMs = max(0, Int((Date().timeIntervalSince(startedAt) * 1000.0).rounded()))

        guard response.statusCode == 200 else {
            let guidance: String?
            if response.statusCode == 401 || response.statusCode == 403 {
                guidance = "A proxy in front of PocketAgent may be requiring authentication for /health. You can still save the server and sign in directly."
            } else if response.statusCode >= 500 {
                guidance = "The server or reverse proxy reported an internal error. Check the PocketAgent logs."
            } else {
                guidance = "Verify the URL points to the root of a PocketAgent Hub or standalone server."
            }
            return .failure(HealthProbeFailure(
                kind: .httpStatus(response.statusCode),
                title: "Server returned HTTP \(response.statusCode)",
                message: "GET /health responded with status \(response.statusCode).",
                guidance: guidance
            ))
        }

        let payload: HealthPayload
        do {
            payload = try JSONDecoder().decode(HealthPayload.self, from: data)
        } catch {
            return .failure(HealthProbeFailure(
                kind: .unexpectedResponse,
                title: "Not a PocketAgent server",
                message: "GET /health did not return a valid PocketAgent status payload.",
                guidance: "Double-check the port (8787 for standalone, 8788 for Hub) and URL path."
            ))
        }

        guard payload.status == "ok" else {
            return .failure(HealthProbeFailure(
                kind: .unexpectedResponse,
                title: "Server reported status \"\(payload.status)\"",
                message: "The server responded to /health but did not report status \"ok\"."
            ))
        }

        let kind = await detectServerKind(normalizedBaseURL: normalized, payloadMode: payload.mode)

        return .success(HealthProbeSuccess(
            normalizedURLString: normalized,
            kind: kind,
            version: payload.version,
            protocolRange: payload.protocolRange,
            uptimeSeconds: payload.uptimeSeconds,
            transportNotice: TransportNotice.forURLString(normalized),
            latencyMs: elapsedMs
        ))
    }

    /// Distinguishes PocketAgent Hub from standalone server without altering `/health`.
    ///
    /// Both `apps/server` and `apps/hub` intentionally return the same unauthenticated
    /// `HealthResponse` on `/health`. Because `/api/auth/hub-bind` is in standalone
    /// `apps/server`'s `PUBLIC_API_PATHS` (POST-only, so `GET` bypasses auth and yields
    /// 404/405) while `apps/hub` excludes it (returning `401` with `error.code == "unauthorized"`),
    /// a read-only `GET` with no credentials separates the two cleanly without touching
    /// the server's public surface. Any other response falls back to `.unknown`.
    private func detectServerKind(normalizedBaseURL: String, payloadMode: String?) async -> ServerKind {
        if let payloadMode = payloadMode?.lowercased() {
            if payloadMode == "hub" { return .hub }
            if payloadMode == "standalone" || payloadMode == "server" { return .standalone }
        }
        guard let probeURL = URL(string: "\(normalizedBaseURL)/api/auth/hub-bind") else {
            return .unknown
        }
        var request = URLRequest(url: probeURL)
        request.httpMethod = "GET"
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        guard let (data, response) = try? await transport.data(for: request) else {
            return .unknown
        }
        if response.statusCode == 404 || response.statusCode == 405 {
            return .standalone
        }
        if response.statusCode == 401,
           let envelope = try? JSONDecoder().decode(ErrorEnvelope.self, from: data),
           envelope.error.code == "unauthorized" {
            return .hub
        }
        return .unknown
    }
}

private struct ErrorEnvelope: Decodable {
    struct Body: Decodable {
        let code: String
    }
    let error: Body
}
