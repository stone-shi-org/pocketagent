#if canImport(UIKit)
import AVFAudio
import Combine
import Foundation
#if canImport(MediaPlayer)
import MediaPlayer
#endif
import PocketAgentCore

/// Manages the shared `AVAudioSession`, Lock Screen `MPNowPlayingInfoCenter`
/// metadata, and `MPRemoteCommandCenter` targets (AirPods stem squeeze /
/// double-tap & Lock Screen media controls) on behalf of active voice sessions
/// across all open scenes (PA-335 / PA-348).
///
/// Remains completely inactive while idle so PocketAgent never hijacks audio
/// routing, Now Playing metadata, or media buttons during normal text usage.
/// Each `PocketWebViewController` claims and releases its own instance ID so
/// closing or crashing a scene on iPad cannot wedge the microphone or Lock Screen
/// controls open.
@MainActor
public final class AudioSessionManager: ObservableObject {
    public static let shared = AudioSessionManager()

    private var activeInstances: Set<UUID> = []
    private var leaseOrder: [UUID] = []
    private var micOwnership = AudioMicOwnershipState()
    private var remoteCommandHandlers: [UUID: @MainActor (NativeRemoteMediaCommand) -> Void] = [:]
    private var nowPlayingByInstance: [UUID: VoiceNowPlayingSnapshot] = [:]
    private var voiceLeaseStartedCallbacks: [UUID: @MainActor () -> Void] = [:]
    private var wasActiveBeforeInterruption = false
    private var isPiPPlaybackLeaseActive = false
    private var isConfigured = false
    private var observers: [NSObjectProtocol] = []

    #if canImport(MediaPlayer)
    private var togglePlayPauseTarget: Any?
    private var pauseTarget: Any?
    private var playTarget: Any?
    private var stopTarget: Any?
    private var remoteCommandsRegistered = false
    #endif

    public init() {}

    public var hasActiveWebVoiceLease: Bool {
        !activeInstances.isEmpty
    }

    public var leaseSnapshot: AudioSessionLeaseSnapshot {
        AudioSessionLeaseSnapshot(
            webVoiceInstanceCount: activeInstances.count,
            activeMicOwner: micOwnership.activeLease?.kind,
            isPiPPlaybackLeaseActive: isPiPPlaybackLeaseActive
        )
    }

    public var isAudioActive: Bool {
        leaseSnapshot.isAnyVoiceOrMicActive
    }

    public var isMicBusy: Bool {
        micOwnership.isMicBusy
    }

    public var activeMicOwner: AudioMicOwnerKind? {
        micOwnership.activeLease?.kind
    }

    public var currentMicOwnershipState: AudioMicOwnershipState {
        micOwnership
    }

    /// Registers a callback invoked whenever any voice or dictation audio lease
    /// starts so `SpokenCueService` can immediately silence any in-flight cue.
    @discardableResult
    public func registerVoiceLeaseStartedObserver(
        _ callback: @escaping @MainActor () -> Void
    ) -> UUID {
        let token = UUID()
        voiceLeaseStartedCallbacks[token] = callback
        return token
    }

    public func unregisterVoiceLeaseStartedObserver(_ token: UUID) {
        voiceLeaseStartedCallbacks.removeValue(forKey: token)
    }

    /// Classifies `AVAudioSession.sharedInstance().currentRoute.outputs` into
    /// Foundation-only `SpokenCueAudioRouteKind` values for headphone-only gating.
    public func currentOutputRouteKinds() -> [SpokenCueAudioRouteKind] {
        let outputs = AVAudioSession.sharedInstance().currentRoute.outputs
        return outputs.map { port in
            switch port.portType {
            case .headphones:
                return .headphones
            case .bluetoothA2DP:
                return .bluetoothA2DP
            case .bluetoothHFP:
                return .bluetoothHFP
            case .bluetoothLE:
                return .bluetoothLE
            case .builtInSpeaker:
                return .builtInSpeaker
            case .builtInReceiver:
                return .builtInReceiver
            case .carAudio:
                return .carAudio
            case .lineOut:
                return .lineOut
            case .airPlay:
                return .airPlay
            default:
                return .other
            }
        }
    }

    /// Acquires exclusive single-mic ownership for a native capture subsystem
    /// (`.voiceMemo` or `.onDeviceDictation`) or web voice session (`.webVoice`).
    @discardableResult
    public func acquireMicLease(
        for instanceID: UUID,
        owner: AudioMicOwnerKind
    ) -> AudioMicLeaseAcquireResult {
        // If web voice already holds an active lease under another instance ID,
        // treat the microphone as owned by `.webVoice`.
        if owner != .webVoice, !activeInstances.isEmpty, !activeInstances.contains(instanceID) {
            return .busy(currentOwner: .webVoice)
        }
        let wasActive = isAudioActive
        let result = micOwnership.acquire(ownerID: instanceID, kind: owner)
        guard result.isAcquired else { return result }
        objectWillChange.send()
        if !wasActive {
            notifyVoiceLeaseStarted()
        }
        return result
    }

    /// Releases exclusive single-mic ownership held by `instanceID`.
    public func releaseMicLease(for instanceID: UUID) {
        let wasActive = isAudioActive
        let released = micOwnership.release(ownerID: instanceID)
        guard released else { return }
        objectWillChange.send()
        if wasActive && !isAudioActive {
            deactivateHardwareAudioSession()
        }
    }

    /// Acquires or releases a non-intrusive `.playback` (`.mixWithOthers`) audio session
    /// lease for `PiPStatusMonitor` (`PA-358`) strictly when no voice/mic lease is held.
    /// Voice sessions always take priority and never get clobbered by PiP.
    public func setPiPPlaybackLease(_ active: Bool) {
        guard isPiPPlaybackLeaseActive != active else { return }
        isPiPPlaybackLeaseActive = active
        guard AudioSessionLeasePolicy.shouldAllowPiPPlaybackCategory(for: leaseSnapshot) else { return }
        let session = AVAudioSession.sharedInstance()
        if active {
            do {
                try session.setCategory(.playback, mode: .default, options: [.mixWithOthers])
                try session.setActive(true, options: [])
            } catch {
                // Audio hardware may be unavailable in the simulator; ignore gracefully.
            }
        } else {
            do {
                try session.setActive(false, options: [.notifyOthersOnDeactivation])
            } catch {
                // Ignore if system already reclaimed audio.
            }
        }
    }

    private func notifyVoiceLeaseStarted() {
        for callback in voiceLeaseStartedCallbacks.values {
            callback()
        }
    }

    public func registerRemoteCommandHandler(
        for instanceID: UUID,
        handler: @escaping @MainActor (NativeRemoteMediaCommand) -> Void
    ) {
        remoteCommandHandlers[instanceID] = handler
    }

    public func unregisterRemoteCommandHandler(for instanceID: UUID) {
        remoteCommandHandlers.removeValue(forKey: instanceID)
        nowPlayingByInstance.removeValue(forKey: instanceID)
    }

    public func setActive(_ active: Bool, for instanceID: UUID) {
        let wasAnyActive = isAudioActive
        let wasWebActive = hasActiveWebVoiceLease
        if active {
            activeInstances.insert(instanceID)
            leaseOrder.removeAll { $0 == instanceID }
            leaseOrder.append(instanceID)
            _ = micOwnership.acquire(ownerID: instanceID, kind: .webVoice)
        } else {
            activeInstances.remove(instanceID)
            leaseOrder.removeAll { $0 == instanceID }
            nowPlayingByInstance.removeValue(forKey: instanceID)
            micOwnership.release(ownerID: instanceID)
        }
        objectWillChange.send()

        let nowAnyActive = isAudioActive
        let nowWebActive = hasActiveWebVoiceLease
        if !wasAnyActive && nowAnyActive {
            notifyVoiceLeaseStarted()
        }
        if !wasWebActive && nowWebActive {
            activateWebVoiceSession()
        } else if wasWebActive && !nowWebActive {
            deactivateWebVoiceSession(deactivateHardwareSession: !nowAnyActive)
        } else if nowWebActive {
            refreshNowPlayingMetadata()
        }
    }

    /// Updates Lock Screen / Now Playing metadata strictly while `instanceID`
    /// holds an active voice lease. Carries only fixed generic titles/status.
    public func updateNowPlaying(_ snapshot: VoiceNowPlayingSnapshot?, for instanceID: UUID) {
        guard activeInstances.contains(instanceID) else {
            nowPlayingByInstance.removeValue(forKey: instanceID)
            if !AudioSessionLeasePolicy.shouldManageNowPlayingAndRemoteCommands(for: leaseSnapshot) {
                clearNowPlayingMetadata()
            }
            return
        }
        if let snapshot {
            nowPlayingByInstance[instanceID] = snapshot
        } else {
            nowPlayingByInstance.removeValue(forKey: instanceID)
        }
        refreshNowPlayingMetadata()
    }

    private func activateWebVoiceSession() {
        installObserversIfNeeded()
        configureCategoryAndActivate()
        installRemoteCommandTargetsIfNeeded()
        refreshNowPlayingMetadata()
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

    private func deactivateWebVoiceSession(deactivateHardwareSession: Bool) {
        wasActiveBeforeInterruption = false
        removeRemoteCommandTargets()
        clearNowPlayingMetadata()
        if deactivateHardwareSession {
            deactivateHardwareAudioSession()
        }
    }

    private func deactivateHardwareAudioSession() {
        let session = AVAudioSession.sharedInstance()
        if isPiPPlaybackLeaseActive {
            do {
                try session.setCategory(.playback, mode: .default, options: [.mixWithOthers])
                try session.setActive(true, options: [])
            } catch {
                // Ignore errors restoring PiP playback category.
            }
            return
        }
        do {
            try session.setActive(false, options: [.notifyOthersOnDeactivation])
        } catch {
            // Ignore deactivation errors if the system already reclaimed audio.
        }
    }

    private var activeOwnerInstanceID: UUID? {
        leaseOrder.last(where: { activeInstances.contains($0) }) ?? activeInstances.first
    }

    private func refreshNowPlayingMetadata() {
        #if canImport(MediaPlayer)
        guard AudioSessionLeasePolicy.shouldManageNowPlayingAndRemoteCommands(for: leaseSnapshot) else {
            clearNowPlayingMetadata()
            return
        }
        let ownerSnapshot = activeOwnerInstanceID.flatMap { nowPlayingByInstance[$0] }
            ?? VoiceNowPlayingSnapshot(
                title: "PocketAgent Voice",
                subtitle: "PocketAgent · Live",
                playbackRate: 1.0,
                isLiveStream: true
            )
        let center = MPNowPlayingInfoCenter.default()
        center.nowPlayingInfo = [
            MPMediaItemPropertyTitle: ownerSnapshot.title,
            MPMediaItemPropertyArtist: ownerSnapshot.subtitle,
            MPNowPlayingInfoPropertyIsLiveStream: ownerSnapshot.isLiveStream,
            MPNowPlayingInfoPropertyPlaybackRate: ownerSnapshot.playbackRate,
        ]
        center.playbackState = ownerSnapshot.playbackRate > 0 ? .playing : .paused
        #endif
    }

    private func clearNowPlayingMetadata() {
        #if canImport(MediaPlayer)
        let center = MPNowPlayingInfoCenter.default()
        center.nowPlayingInfo = nil
        center.playbackState = .stopped
        #endif
    }

    private func installRemoteCommandTargetsIfNeeded() {
        #if canImport(MediaPlayer)
        guard !remoteCommandsRegistered else { return }
        remoteCommandsRegistered = true
        let center = MPRemoteCommandCenter.shared()

        center.togglePlayPauseCommand.isEnabled = true
        togglePlayPauseTarget = center.togglePlayPauseCommand.addTarget { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.dispatchRemoteCommand(.togglePlayPause)
            }
            return .success
        }

        center.pauseCommand.isEnabled = true
        pauseTarget = center.pauseCommand.addTarget { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.dispatchRemoteCommand(.pause)
            }
            return .success
        }

        center.playCommand.isEnabled = true
        playTarget = center.playCommand.addTarget { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.dispatchRemoteCommand(.play)
            }
            return .success
        }

        center.stopCommand.isEnabled = true
        stopTarget = center.stopCommand.addTarget { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.dispatchRemoteCommand(.stop)
            }
            return .success
        }
        #endif
    }

    private func removeRemoteCommandTargets() {
        #if canImport(MediaPlayer)
        guard remoteCommandsRegistered else { return }
        remoteCommandsRegistered = false
        let center = MPRemoteCommandCenter.shared()

        if let togglePlayPauseTarget {
            center.togglePlayPauseCommand.removeTarget(togglePlayPauseTarget)
            self.togglePlayPauseTarget = nil
        }
        center.togglePlayPauseCommand.isEnabled = false

        if let pauseTarget {
            center.pauseCommand.removeTarget(pauseTarget)
            self.pauseTarget = nil
        }
        center.pauseCommand.isEnabled = false

        if let playTarget {
            center.playCommand.removeTarget(playTarget)
            self.playTarget = nil
        }
        center.playCommand.isEnabled = false

        if let stopTarget {
            center.stopCommand.removeTarget(stopTarget)
            self.stopTarget = nil
        }
        center.stopCommand.isEnabled = false
        #endif
    }

    private func dispatchRemoteCommand(_ command: NativeRemoteMediaCommand) {
        guard AudioSessionLeasePolicy.shouldManageNowPlayingAndRemoteCommands(for: leaseSnapshot),
              let ownerID = activeOwnerInstanceID,
              let handler = remoteCommandHandlers[ownerID] else {
            return
        }
        handler(command)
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
        let snapshot = leaseSnapshot
        switch type {
        case .began:
            wasActiveBeforeInterruption = AudioSessionLeasePolicy.shouldTrackInterruptionBegan(
                for: snapshot
            )
        case .ended:
            let options = AVAudioSession.InterruptionOptions(rawValue: optionsRaw)
            if AudioSessionLeasePolicy.shouldResumeAfterInterruption(
                for: snapshot,
                shouldResumeOption: options.contains(.shouldResume),
                wasWebVoiceActiveBeforeInterruption: wasActiveBeforeInterruption
            ) {
                configureCategoryAndActivate()
                refreshNowPlayingMetadata()
            }
            wasActiveBeforeInterruption = false
        @unknown default:
            break
        }
    }

    private func handleRouteChange(reasonRaw: UInt?) {
        guard AudioSessionLeasePolicy.shouldHandleRouteChange(for: leaseSnapshot),
              let reasonRaw,
              let reason = AVAudioSession.RouteChangeReason(rawValue: reasonRaw) else {
            return
        }
        switch reason {
        case .newDeviceAvailable, .oldDeviceUnavailable:
            // Re-affirm the category so AirPods connect/disconnect transitions
            // do not leave the mic wedged on a stale route.
            configureCategoryAndActivate()
            refreshNowPlayingMetadata()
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
        if AudioSessionLeasePolicy.shouldHandleMediaServicesReset(for: leaseSnapshot) {
            configureCategoryAndActivate()
            refreshNowPlayingMetadata()
        }
    }
}
#endif
