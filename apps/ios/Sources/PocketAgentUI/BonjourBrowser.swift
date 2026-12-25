#if canImport(UIKit)
import Combine
import Foundation
#if canImport(Network)
import Network
#endif
import PocketAgentCore

public enum BonjourBrowserState: Equatable, Sendable {
    case idle
    case browsing
    case permissionDenied
    case failed(String)
}

/// Bounded Bonjour (`_pocketagent._tcp`) mDNS browser used strictly while
/// `ServerOnboardingView` is open (PA-350).
///
/// Discovers nearby PocketAgent servers and Hubs over `Network.NWBrowser`,
/// parses TXT metadata (`role`, `label`, `version`, `proto`, `scheme`, `port`),
/// resolves host/port via short-lived `NWConnection` probes (immediately
/// cancelled once the endpoint resolves), validates URLs through
/// `BonjourDiscoveryParser`, and stops immediately on view dismissal.
/// Never auto-connects without explicit user confirmation.
@MainActor
public final class BonjourBrowser: ObservableObject {
    @Published public private(set) var servers: [BonjourDiscoveredServer] = []
    @Published public private(set) var state: BonjourBrowserState = .idle

    #if canImport(Network)
    private let browserQueue = DispatchQueue(
        label: "com.shifamily.pocketagent.bonjour-browser",
        qos: .userInitiated
    )
    private var browser: NWBrowser?
    private var activeResolvers: [String: NWConnection] = [:]
    private var resolverTimeouts: [String: Task<Void, Never>] = [:]
    private var resolvedByKey: [String: BonjourDiscoveredServer] = [:]
    #endif

    public init() {}

    deinit {
        #if canImport(Network)
        let browserRef = browser
        let connections = Array(activeResolvers.values)
        browserRef?.cancel()
        for connection in connections {
            connection.cancel()
        }
        #endif
    }

    public func start() {
        #if canImport(Network)
        guard browser == nil else { return }
        servers = []
        resolvedByKey.removeAll()
        state = .browsing

        let params = NWParameters()
        params.includePeerToPeer = false
        let descriptor = NWBrowser.Descriptor.bonjourWithTXTRecord(
            type: BonjourDiscoveryConstants.serviceType,
            domain: nil
        )
        let newBrowser = NWBrowser(for: descriptor, using: params)

        newBrowser.stateUpdateHandler = { [weak self] newState in
            Task { @MainActor [weak self] in
                guard let self, self.browser === newBrowser else { return }
                switch newState {
                case .ready:
                    self.state = .browsing
                case .waiting(let error):
                    if Self.isLocalNetworkPermissionError(error) {
                        self.state = .permissionDenied
                    }
                case .failed(let error):
                    if Self.isLocalNetworkPermissionError(error) {
                        self.state = .permissionDenied
                    } else {
                        self.state = .failed("Could not search local network.")
                    }
                case .cancelled:
                    self.state = .idle
                default:
                    break
                }
            }
        }

        newBrowser.browseResultsChangedHandler = { [weak self] results, _ in
            let entries: [RawBrowseEntry] = results.compactMap { result in
                guard case .service(let name, let type, let domain, _) = result.endpoint else {
                    return nil
                }
                var txt: [String: String] = [:]
                if case .bonjour(let record) = result.metadata {
                    txt = record.dictionary
                }
                return RawBrowseEntry(
                    key: "\(name)|\(type)|\(domain)",
                    name: name,
                    domain: domain,
                    endpoint: result.endpoint,
                    txt: txt
                )
            }
            Task { @MainActor [weak self] in
                guard let self, self.browser === newBrowser else { return }
                self.reconcileBrowseEntries(entries)
            }
        }

        self.browser = newBrowser
        newBrowser.start(queue: browserQueue)
        #else
        state = .idle
        #endif
    }

    public func stop() {
        #if canImport(Network)
        browser?.cancel()
        browser = nil
        for timeout in resolverTimeouts.values {
            timeout.cancel()
        }
        resolverTimeouts.removeAll()
        for connection in activeResolvers.values {
            connection.cancel()
        }
        activeResolvers.removeAll()
        resolvedByKey.removeAll()
        #endif
        servers = []
        state = .idle
    }

    #if canImport(Network)
    private struct RawBrowseEntry: @unchecked Sendable {
        let key: String
        let name: String
        let domain: String
        let endpoint: NWEndpoint
        let txt: [String: String]
    }

    private func reconcileBrowseEntries(_ entries: [RawBrowseEntry]) {
        let currentKeys = Set(entries.map(\.key))

        for staleKey in Array(resolvedByKey.keys) where !currentKeys.contains(staleKey) {
            resolvedByKey.removeValue(forKey: staleKey)
        }
        for staleKey in Array(activeResolvers.keys) where !currentKeys.contains(staleKey) {
            cancelResolver(forKey: staleKey)
        }

        for entry in entries.prefix(BonjourDiscoveryConstants.maxDiscoveredServers) {
            if let existing = resolvedByKey[entry.key] {
                // Re-parse TXT metadata in case role/version/label changed.
                if let refreshed = try? BonjourDiscoveryParser.makeServer(
                    serviceName: entry.name,
                    domain: entry.domain,
                    host: existing.host,
                    srvPort: existing.port,
                    txt: entry.txt
                ) {
                    resolvedByKey[entry.key] = refreshed
                }
                continue
            }
            if activeResolvers[entry.key] == nil {
                resolveEntry(entry)
            }
        }
        publishSortedServers()
    }

    private func resolveEntry(_ entry: RawBrowseEntry) {
        let params = NWParameters.tcp
        params.includePeerToPeer = false
        let connection = NWConnection(to: entry.endpoint, using: params)
        activeResolvers[entry.key] = connection

        let handleEndpoint: @Sendable (NWEndpoint?) -> Void = { [weak self] remote in
            guard let remote, case .hostPort(let host, let port) = remote else { return }
            guard let hostString = Self.extractHostString(host) else { return }
            let portInt = Int(port.rawValue)
            Task { @MainActor [weak self] in
                guard let self, self.activeResolvers[entry.key] === connection else { return }
                self.cancelResolver(forKey: entry.key)
                if let server = try? BonjourDiscoveryParser.makeServer(
                    serviceName: entry.name,
                    domain: entry.domain,
                    host: hostString,
                    srvPort: portInt,
                    txt: entry.txt
                ) {
                    self.resolvedByKey[entry.key] = server
                    self.publishSortedServers()
                }
            }
        }

        connection.pathUpdateHandler = { path in
            handleEndpoint(path.remoteEndpoint)
        }
        connection.stateUpdateHandler = { [weak self] newState in
            switch newState {
            case .ready:
                handleEndpoint(connection.currentPath?.remoteEndpoint)
            case .failed, .cancelled:
                Task { @MainActor [weak self] in
                    guard let self, self.activeResolvers[entry.key] === connection else { return }
                    self.cancelResolver(forKey: entry.key)
                }
            default:
                break
            }
        }

        resolverTimeouts[entry.key] = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 4_000_000_000)
            guard !Task.isCancelled, let self, self.activeResolvers[entry.key] === connection else { return }
            self.cancelResolver(forKey: entry.key)
        }

        connection.start(queue: browserQueue)
    }

    private func cancelResolver(forKey key: String) {
        resolverTimeouts.removeValue(forKey: key)?.cancel()
        if let conn = activeResolvers.removeValue(forKey: key) {
            conn.stateUpdateHandler = nil
            conn.pathUpdateHandler = nil
            conn.cancel()
        }
    }

    private func publishSortedServers() {
        var dedupedByURL: [String: BonjourDiscoveredServer] = [:]
        for server in resolvedByKey.values {
            dedupedByURL[server.urlString] = server
        }
        servers = dedupedByURL.values
            .sorted { lhs, rhs in
                if lhs.displayName.localizedCaseInsensitiveCompare(rhs.displayName) != .orderedSame {
                    return lhs.displayName.localizedCaseInsensitiveCompare(rhs.displayName) == .orderedAscending
                }
                return lhs.urlString < rhs.urlString
            }
    }

    private nonisolated static func extractHostString(_ host: NWEndpoint.Host) -> String? {
        switch host {
        case .ipv4(let v4):
            let bytes = [UInt8](v4.rawValue)
            guard bytes.count == 4 else { return nil }
            return "\(bytes[0]).\(bytes[1]).\(bytes[2]).\(bytes[3])"
        case .ipv6(let v6):
            // Skip scoped link-local fe80:: addresses that URLSession/WKWebView cannot dial cleanly.
            guard !v6.isLinkLocal else { return nil }
            let bytes = [UInt8](v6.rawValue)
            guard bytes.count == 16 else { return nil }
            var groups: [String] = []
            groups.reserveCapacity(8)
            for idx in stride(from: 0, to: 16, by: 2) {
                let value = (UInt16(bytes[idx]) << 8) | UInt16(bytes[idx + 1])
                groups.append(String(value, radix: 16))
            }
            return groups.joined(separator: ":")
        case .name(let name, _):
            let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmed.isEmpty ? nil : trimmed
        @unknown default:
            return nil
        }
    }

    private nonisolated static func isLocalNetworkPermissionError(_ error: NWError) -> Bool {
        if case .dns(let dnsError) = error {
            // kDNSServiceErr_PolicyDenied (-65570)
            return dnsError == -65570
        }
        return false
    }
    #endif
}
#endif
