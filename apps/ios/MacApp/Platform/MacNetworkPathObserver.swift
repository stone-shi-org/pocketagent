#if os(macOS)
import Combine
import Foundation
import Network
import PocketAgentCore

/// Observes macOS network reachability and interface transitions (`satisfied` <->
/// `unsatisfied`, Wi-Fi <-> Ethernet <-> VPN/Tailscale `utun`) via `NWPathMonitor`
/// with 250 ms debouncing backed by `NetworkPathTransitionTracker` (PA-417).
@MainActor
public final class MacNetworkPathObserver: ObservableObject {
    public static let shared = MacNetworkPathObserver()

    public nonisolated static let networkDidChangeNotification = Notification.Name(
        "com.shifamily.pocketagent.macos.networkPathDidChange"
    )
    public nonisolated static let payloadUserInfoKey = "payload"

    @Published public private(set) var isOnline: Bool = true
    @Published public private(set) var currentInterfaceType: NetworkInterfaceType = .other
    @Published public private(set) var latestEvent: NetworkChangeEventPayload?
    @Published public private(set) var reconnectCount: Int = 0

    public var onConnectivityChanged: ((Bool) -> Void)?

    private let debounceNanoseconds: UInt64
    private var tracker: NetworkPathTransitionTracker
    nonisolated(unsafe) private var debounceTask: Task<Void, Never>?
    private var sawUnsatisfiedDuringDebounce = false
    private var isStarted = false

    private let monitorQueue = DispatchQueue(
        label: "com.shifamily.pocketagent.macos.network-path",
        qos: .utility
    )
    nonisolated(unsafe) private var monitor: NWPathMonitor?

    public init(debounceMs: Int64 = NetworkPathTransitionTracker.defaultDebounceMs) {
        let clampedMs = max(0, debounceMs)
        self.debounceNanoseconds = UInt64(clampedMs) * 1_000_000
        self.tracker = NetworkPathTransitionTracker(debounceMs: clampedMs)
    }

    deinit {
        debounceTask?.cancel()
        monitor?.cancel()
    }

    public func start() {
        guard !isStarted else { return }
        isStarted = true

        let newMonitor = NWPathMonitor()
        newMonitor.pathUpdateHandler = { [weak self] path in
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
        self.monitor = newMonitor
        newMonitor.start(queue: monitorQueue)
    }

    public func stop() {
        guard isStarted else { return }
        isStarted = false
        debounceTask?.cancel()
        debounceTask = nil
        sawUnsatisfiedDuringDebounce = false
        monitor?.cancel()
        monitor = nil
    }

    private func handleRawSnapshot(_ snapshot: RawNetworkPathSnapshot) {
        if latestEvent == nil && debounceTask == nil {
            let initial = tracker.applySettled(snapshot, sawUnsatisfiedDuringDebounce: false)
            if case .initial(let payload) = initial {
                isOnline = payload.online
                currentInterfaceType = payload.interfaceType
                latestEvent = payload
                onConnectivityChanged?(payload.online)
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
        onConnectivityChanged?(tracker.isOnline)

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
