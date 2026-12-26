#if canImport(UIKit)
import Combine
import Foundation
#if canImport(Network)
import Network
#endif
import PocketAgentCore

/// Observes OS network reachability and interface transitions (`satisfied` <->
/// `unsatisfied`, Wi-Fi <-> cellular <-> VPN/Tailscale `utun`) via
/// `Network.NWPathMonitor` with 250 ms debouncing (PA-350).
///
/// Posts `networkDidChangeNotification` whenever the active path recovers or
/// switches interfaces so open `PocketWebViewController` scenes can dispatch
/// `pocketagent:network-change` (main frame, `OriginGuard`-checked) and
/// immediately reset reconnect backoff / probe stale sockets.
@MainActor
public final class NetworkPathObserver: ObservableObject {
    public static let shared = NetworkPathObserver()

    public nonisolated static let networkDidChangeNotification = Notification.Name(
        "com.shifamily.pocketagent.networkPathDidChange"
    )
    public nonisolated static let payloadUserInfoKey = "payload"

    @Published public private(set) var isOnline: Bool = true
    @Published public private(set) var currentInterfaceType: NetworkInterfaceType = .other
    @Published public private(set) var latestEvent: NetworkChangeEventPayload?
    /// Count of committed interface-switch and offline-recovery reconnect events observed.
    @Published public private(set) var reconnectCount: Int = 0

    private let debounceNanoseconds: UInt64
    private var tracker: NetworkPathTransitionTracker
    private var debounceTask: Task<Void, Never>?
    private var sawUnsatisfiedDuringDebounce = false
    private var isStarted = false

    #if canImport(Network)
    private let monitorQueue = DispatchQueue(
        label: "com.shifamily.pocketagent.network-path",
        qos: .utility
    )
    private var monitor: NWPathMonitor?
    #endif

    public init(debounceMs: Int64 = NetworkPathTransitionTracker.defaultDebounceMs) {
        let clampedMs = max(0, debounceMs)
        self.debounceNanoseconds = UInt64(clampedMs) * 1_000_000
        self.tracker = NetworkPathTransitionTracker(debounceMs: clampedMs)
    }

    public func start() {
        guard !isStarted else { return }
        isStarted = true

        #if canImport(Network)
        let monitor = NWPathMonitor()
        monitor.pathUpdateHandler = { [weak self] path in
            let snapshot = RawNetworkPathSnapshot(
                isSatisfied: path.status == .satisfied,
                usesWiFi: path.usesInterfaceType(.wifi),
                usesCellular: path.usesInterfaceType(.cellular),
                usesWiredEthernet: path.usesInterfaceType(.wiredEthernet),
                usesOther: path.usesInterfaceType(.other),
                interfaceNames: path.availableInterfaces.map(\.name)
            )
            Task { @MainActor [weak self] in
                self?.handleRawSnapshot(snapshot)
            }
        }
        self.monitor = monitor
        monitor.start(queue: monitorQueue)
        #endif
    }

    public func stop() {
        guard isStarted else { return }
        isStarted = false
        debounceTask?.cancel()
        debounceTask = nil
        sawUnsatisfiedDuringDebounce = false
        #if canImport(Network)
        monitor?.cancel()
        monitor = nil
        #endif
    }

    private func handleRawSnapshot(_ snapshot: RawNetworkPathSnapshot) {
        // Seed initial baseline immediately without waiting for debounce or
        // emitting a spurious reconnect event on app launch.
        if latestEvent == nil && debounceTask == nil {
            let initial = tracker.applySettled(snapshot, sawUnsatisfiedDuringDebounce: false)
            if case .initial(let payload) = initial {
                isOnline = payload.online
                currentInterfaceType = payload.interfaceType
                latestEvent = payload
                KeepAwakeManager.shared.setNetworkConnected(payload.online)
                return
            }
        }

        if !snapshot.isSatisfied {
            sawUnsatisfiedDuringDebounce = true
        }
        debounceTask?.cancel()
        let delayNs = debounceNanoseconds
        debounceTask = Task { @MainActor [weak self] in
            if delayNs > 0 {
                try? await Task.sleep(nanoseconds: delayNs)
            }
            guard !Task.isCancelled, let self else { return }
            let sawDrop = self.sawUnsatisfiedDuringDebounce
            self.sawUnsatisfiedDuringDebounce = false
            self.debounceTask = nil
            self.commitSettledSnapshot(snapshot, sawUnsatisfiedDuringDebounce: sawDrop)
        }
    }

    private func commitSettledSnapshot(
        _ snapshot: RawNetworkPathSnapshot,
        sawUnsatisfiedDuringDebounce: Bool
    ) {
        let transition = tracker.applySettled(
            snapshot,
            sawUnsatisfiedDuringDebounce: sawUnsatisfiedDuringDebounce
        )
        isOnline = tracker.isOnline
        currentInterfaceType = tracker.currentInterfaceType
        reconnectCount = tracker.generation
        KeepAwakeManager.shared.setNetworkConnected(tracker.isOnline)

        if let payload = transition.payload {
            latestEvent = payload
        }
        if transition.shouldDispatchWebEvent, let payload = transition.payload {
            NotificationCenter.default.post(
                name: Self.networkDidChangeNotification,
                object: self,
                userInfo: [Self.payloadUserInfoKey: payload]
            )
        }
    }
}
#endif
