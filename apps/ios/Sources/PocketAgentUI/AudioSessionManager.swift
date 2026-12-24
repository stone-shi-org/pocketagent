#if canImport(UIKit)
import AVFAudio
import Foundation

/// Manages the shared `AVAudioSession` on behalf of active voice / Gemini Live /
/// live-listen sessions across all open scenes.
///
/// Remains inactive while idle so PocketAgent never hijacks audio routing or ducks
/// other apps during normal text usage. Each `PocketWebViewController` claims and
/// releases its own instance ID so closing or crashing a scene on iPad cannot
/// wedge the microphone open.
@MainActor
public final class AudioSessionManager {
    public static let shared = AudioSessionManager()

    private var activeInstances: Set<UUID> = []
    private var wasActiveBeforeInterruption = false
    private var isConfigured = false
    private var observers: [NSObjectProtocol] = []

    public init() {}

    public var isAudioActive: Bool {
        !activeInstances.isEmpty
    }

    public func setActive(_ active: Bool, for instanceID: UUID) {
        let wasActive = isAudioActive
        if active {
            activeInstances.insert(instanceID)
        } else {
            activeInstances.remove(instanceID)
        }

        let nowActive = isAudioActive
        if !wasActive && nowActive {
            activateSession()
        } else if wasActive && !nowActive {
            deactivateSession()
        }
    }

    private func activateSession() {
        installObserversIfNeeded()
        configureCategoryAndActivate()
    }

    private func configureCategoryAndActivate() {
        let session = AVAudioSession.sharedInstance()
        do {
            try session.setCategory(
                .playAndRecord,
                mode: .voiceChat,
                options: [.allowBluetooth, .allowBluetoothA2DP, .defaultToSpeaker]
            )
            try session.setActive(true, options: [])
        } catch {
            // Audio hardware may be unavailable in the simulator or mid-call;
            // keep state consistent so deactivation or retry stays clean.
        }
    }

    private func deactivateSession() {
        wasActiveBeforeInterruption = false
        let session = AVAudioSession.sharedInstance()
        do {
            try session.setActive(false, options: [.notifyOthersOnDeactivation])
        } catch {
            // Ignore deactivation errors if the system already reclaimed audio.
        }
    }

    private func installObserversIfNeeded() {
        guard !isConfigured else { return }
        isConfigured = true
        let center = NotificationCenter.default

        let interruptionObserver = center.addObserver(
            forName: AVAudioSession.interruptionNotification,
            object: AVAudioSession.sharedInstance(),
            queue: .main
        ) { [weak self] notification in
            let typeRaw = (notification.userInfo?[AVAudioSessionInterruptionTypeKey] as? NSNumber)?.uintValue
            let optionsRaw = (notification.userInfo?[AVAudioSessionInterruptionOptionKey] as? NSNumber)?.uintValue ?? 0
            Task { @MainActor [weak self] in
                self?.handleInterruption(typeRaw: typeRaw, optionsRaw: optionsRaw)
            }
        }

        let routeObserver = center.addObserver(
            forName: AVAudioSession.routeChangeNotification,
            object: AVAudioSession.sharedInstance(),
            queue: .main
        ) { [weak self] notification in
            let reasonRaw = (notification.userInfo?[AVAudioSessionRouteChangeReasonKey] as? NSNumber)?.uintValue
            Task { @MainActor [weak self] in
                self?.handleRouteChange(reasonRaw: reasonRaw)
            }
        }

        let resetObserver = center.addObserver(
            forName: AVAudioSession.mediaServicesWereResetNotification,
            object: AVAudioSession.sharedInstance(),
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.handleMediaServicesReset()
            }
        }

        observers = [interruptionObserver, routeObserver, resetObserver]
    }

    private func handleInterruption(typeRaw: UInt?, optionsRaw: UInt) {
        guard let typeRaw, let type = AVAudioSession.InterruptionType(rawValue: typeRaw) else {
            return
        }
        switch type {
        case .began:
            wasActiveBeforeInterruption = isAudioActive
        case .ended:
            let options = AVAudioSession.InterruptionOptions(rawValue: optionsRaw)
            let shouldResume = options.contains(.shouldResume)
            if shouldResume && (isAudioActive || wasActiveBeforeInterruption) {
                configureCategoryAndActivate()
            }
            wasActiveBeforeInterruption = false
        @unknown default:
            break
        }
    }

    private func handleRouteChange(reasonRaw: UInt?) {
        guard isAudioActive,
              let reasonRaw,
              let reason = AVAudioSession.RouteChangeReason(rawValue: reasonRaw) else {
            return
        }
        switch reason {
        case .newDeviceAvailable, .oldDeviceUnavailable:
            // Re-affirm the category so AirPods connect/disconnect transitions
            // do not leave the mic wedged on a stale route.
            configureCategoryAndActivate()
        case .categoryChange:
            let session = AVAudioSession.sharedInstance()
            if session.category != .playAndRecord {
                configureCategoryAndActivate()
            }
        default:
            break
        }
    }

    private func handleMediaServicesReset() {
        if isAudioActive {
            configureCategoryAndActivate()
        }
    }
}
#endif
