import Foundation

/// High-level OS network interface category reported to the web client on
/// `pocketagent:network-change` (PA-350).
public enum NetworkInterfaceType: String, Codable, Equatable, Hashable, Sendable, CaseIterable {
    case wifi
    case cellular
    case wired
    case vpn
    case other
    case none
}

/// Raw snapshot extracted from `Network.NWPath` so transition and debounce
/// classification can be unit-tested in Foundation-only `PocketAgentCore`.
public struct RawNetworkPathSnapshot: Equatable, Hashable, Sendable {
    public let isSatisfied: Bool
    public let usesWiFi: Bool
    public let usesCellular: Bool
    public let usesWiredEthernet: Bool
    public let usesOther: Bool
    public let interfaceNames: [String]

    public init(
        isSatisfied: Bool,
        usesWiFi: Bool = false,
        usesCellular: Bool = false,
        usesWiredEthernet: Bool = false,
        usesOther: Bool = false,
        interfaceNames: [String] = []
    ) {
        self.isSatisfied = isSatisfied
        self.usesWiFi = usesWiFi
        self.usesCellular = usesCellular
        self.usesWiredEthernet = usesWiredEthernet
        self.usesOther = usesOther
        self.interfaceNames = interfaceNames
    }
}

/// Payload dispatched on `window` as `CustomEvent('pocketagent:network-change')`.
public struct NetworkChangeEventPayload: Codable, Equatable, Hashable, Sendable {
    public let online: Bool
    public let interfaceType: NetworkInterfaceType
    public let generation: Int

    public init(online: Bool, interfaceType: NetworkInterfaceType, generation: Int) {
        self.online = online
        self.interfaceType = interfaceType
        self.generation = generation
    }
}

/// Classified result of committing a debounced network path snapshot.
public enum NetworkPathTransition: Equatable, Sendable {
    /// First baseline snapshot observed when monitoring starts (no event emitted).
    case initial(NetworkChangeEventPayload)
    /// Settled snapshot matches the previously committed route (no event emitted).
    case unchanged
    /// Active path dropped to `.unsatisfied` (no reconnect event emitted; callers may pause keep-awake).
    case wentOffline(NetworkChangeEventPayload)
    /// Path recovered from `.unsatisfied` to `.satisfied` (bumps `generation`; dispatch reconnect event).
    case recovered(NetworkChangeEventPayload)
    /// Active satisfied path switched interface or underlying route (e.g. Wi-Fi <-> cellular <-> VPN/utun).
    case interfaceSwitched(NetworkChangeEventPayload)

    /// Returns `true` only when the web client should immediately reset backoff
    /// and probe/re-establish stale sockets.
    public var shouldDispatchWebEvent: Bool {
        switch self {
        case .recovered, .interfaceSwitched:
            return true
        case .initial, .unchanged, .wentOffline:
            return false
        }
    }

    public var payload: NetworkChangeEventPayload? {
        switch self {
        case .initial(let payload),
             .wentOffline(let payload),
             .recovered(let payload),
             .interfaceSwitched(let payload):
            return payload
        case .unchanged:
            return nil
        }
    }
}

/// Classifies raw `NWPath` traits into a canonical `NetworkInterfaceType`.
public enum NetworkPathClassifier {
    private static let vpnPrefixes = ["utun", "ipsec", "ppp", "tun", "wg", "tailscale"]

    public static func isVPNInterfaceName(_ name: String) -> Bool {
        let lower = name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !lower.isEmpty else { return false }
        return vpnPrefixes.contains { lower.hasPrefix($0) }
    }

    public static func classify(_ snapshot: RawNetworkPathSnapshot) -> NetworkInterfaceType {
        guard snapshot.isSatisfied else { return .none }
        if snapshot.interfaceNames.contains(where: isVPNInterfaceName) {
            return .vpn
        }
        if snapshot.usesWiFi {
            return .wifi
        }
        if snapshot.usesCellular {
            return .cellular
        }
        if snapshot.usesWiredEthernet {
            return .wired
        }
        if snapshot.usesOther {
            return .other
        }
        return .other
    }
}

/// Foundation-only debounced transition classifier for `NWPathMonitor` updates.
///
/// Tracks the full underlying route signature (including `usesWiFi`,
/// `usesCellular`, and normalized interface names) in addition to the public
/// `NetworkInterfaceType`, so a Wi-Fi -> cellular handoff *underneath* an active
/// Tailscale/VPN `utun` tunnel still bumps `generation` and triggers instant
/// socket probing.
public struct NetworkPathTransitionTracker: Equatable, Sendable {
    public static let defaultDebounceMs: Int64 = 250

    private struct RouteSignature: Equatable, Sendable {
        let isSatisfied: Bool
        let interfaceType: NetworkInterfaceType
        let usesWiFi: Bool
        let usesCellular: Bool
        let usesWiredEthernet: Bool
        let usesOther: Bool
        let normalizedInterfaceNames: [String]

        init(snapshot: RawNetworkPathSnapshot) {
            self.isSatisfied = snapshot.isSatisfied
            self.interfaceType = NetworkPathClassifier.classify(snapshot)
            self.usesWiFi = snapshot.usesWiFi
            self.usesCellular = snapshot.usesCellular
            self.usesWiredEthernet = snapshot.usesWiredEthernet
            self.usesOther = snapshot.usesOther
            self.normalizedInterfaceNames = snapshot.interfaceNames
                .map { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }
                .filter { !$0.isEmpty }
                .sorted()
        }
    }

    public let debounceMs: Int64
    public private(set) var generation: Int = 0
    public private(set) var isOnline: Bool = true
    public private(set) var currentInterfaceType: NetworkInterfaceType = .other

    private var committed: RouteSignature?
    private var pendingSnapshot: RawNetworkPathSnapshot?
    private var pendingDeadlineMs: Int64?
    private var sawUnsatisfiedDuringWindow = false

    public init(debounceMs: Int64 = defaultDebounceMs) {
        self.debounceMs = max(0, debounceMs)
    }

    /// Records a raw path update at monotonic timestamp `atMs`.
    ///
    /// The very first update establishes the initial baseline immediately
    /// without firing a reconnect event; subsequent updates are debounced for
    /// `debounceMs` and committed via `flushIfDue(atMs:)`.
    @discardableResult
    public mutating func recordRawUpdate(
        _ snapshot: RawNetworkPathSnapshot,
        atMs: Int64
    ) -> NetworkPathTransition? {
        if committed == nil {
            return applySettled(snapshot, sawUnsatisfiedDuringDebounce: false)
        }
        if !snapshot.isSatisfied {
            sawUnsatisfiedDuringWindow = true
        }
        pendingSnapshot = snapshot
        pendingDeadlineMs = atMs + debounceMs
        if debounceMs == 0 {
            return flushIfDue(atMs: atMs)
        }
        return nil
    }

    /// Commits the pending debounced update once `atMs >= pendingDeadlineMs`.
    public mutating func flushIfDue(atMs: Int64) -> NetworkPathTransition? {
        guard let pending = pendingSnapshot,
              let deadline = pendingDeadlineMs,
              atMs >= deadline else {
            return nil
        }
        let sawDrop = sawUnsatisfiedDuringWindow
        pendingSnapshot = nil
        pendingDeadlineMs = nil
        sawUnsatisfiedDuringWindow = false
        return applySettled(pending, sawUnsatisfiedDuringDebounce: sawDrop)
    }

    public var nextFlushDeadlineMs: Int64? {
        pendingDeadlineMs
    }

    /// Applies an already-debounced snapshot directly (used by `NetworkPathObserver`
    /// after its `Task.sleep` debounce timer settles).
    public mutating func applySettled(
        _ snapshot: RawNetworkPathSnapshot,
        sawUnsatisfiedDuringDebounce: Bool = false
    ) -> NetworkPathTransition {
        let next = RouteSignature(snapshot: snapshot)

        guard let previous = committed else {
            committed = next
            isOnline = next.isSatisfied
            currentInterfaceType = next.interfaceType
            return .initial(NetworkChangeEventPayload(
                online: next.isSatisfied,
                interfaceType: next.interfaceType,
                generation: generation
            ))
        }

        if !next.isSatisfied {
            committed = next
            isOnline = false
            currentInterfaceType = .none
            if previous.isSatisfied {
                return .wentOffline(NetworkChangeEventPayload(
                    online: false,
                    interfaceType: .none,
                    generation: generation
                ))
            }
            return .unchanged
        }

        // Next path is satisfied.
        committed = next
        isOnline = true
        currentInterfaceType = next.interfaceType

        if !previous.isSatisfied {
            generation += 1
            return .recovered(NetworkChangeEventPayload(
                online: true,
                interfaceType: next.interfaceType,
                generation: generation
            ))
        }

        if next != previous {
            generation += 1
            return .interfaceSwitched(NetworkChangeEventPayload(
                online: true,
                interfaceType: next.interfaceType,
                generation: generation
            ))
        }

        if sawUnsatisfiedDuringDebounce {
            generation += 1
            return .recovered(NetworkChangeEventPayload(
                online: true,
                interfaceType: next.interfaceType,
                generation: generation
            ))
        }

        return .unchanged
    }
}
