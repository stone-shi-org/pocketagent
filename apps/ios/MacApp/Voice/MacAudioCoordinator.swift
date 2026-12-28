#if os(macOS)
import AVFoundation
import Combine
#if canImport(CoreAudio)
import CoreAudio
#endif
import Foundation
#if canImport(MediaPlayer)
import MediaPlayer
#endif
import PocketAgentCore

/// macOS replacement for iOS `AVAudioSession` / `AudioSessionManager` (PA-425).
///
/// Responsibilities:
/// - Exclusive single-mic lease coordination (`AudioMicOwnershipState`) across
///   Quick Capture dictation (`.onDeviceDictation`), voice memos (`.voiceMemo`),
///   Voice Mode / web voice (`.webVoice`), and Meeting Recorder (`.meetingRecorder`).
/// - Live CoreAudio default output/input device inspection and headphone detection
///   (`kAudioHardwarePropertyDefaultOutputDevice`, `kAudioDevicePropertyDataSource`,
///   `kAudioDevicePropertyTransportType`, `kAudioHardwarePropertyDefaultInputDevice`).
/// - `MPNowPlayingInfoCenter` and `MPRemoteCommandCenter` media-key hooks registered
///   strictly while a web voice lease is active and cleaned up immediately on release.
@MainActor
public final class MacAudioCoordinator: ObservableObject {
    public static let shared = MacAudioCoordinator()

    @Published public private(set) var activeMicOwner: AudioMicOwnerKind?
    @Published public private(set) var isAudioActive: Bool = false
    @Published public private(set) var hasActiveWebVoiceLease: Bool = false
    @Published public private(set) var currentOutputRoutes: [SpokenCueAudioRouteKind] = []
    @Published public private(set) var currentOutputDeviceName: String?
    @Published public private(set) var currentInputDeviceID: UInt32 = 0
    @Published public private(set) var currentInputDeviceName: String?

    private var activeWebVoiceInstances: Set<UUID> = []
    private var webVoiceLeaseOrder: [UUID] = []
    private var micOwnership = AudioMicOwnershipState()
    private var remoteCommandHandlers: [UUID: @MainActor (NativeRemoteMediaCommand) -> Void] = [:]
    private var nowPlayingByInstance: [UUID: VoiceNowPlayingSnapshot] = [:]
    private var voiceLeaseStartedCallbacks: [UUID: @MainActor () -> Void] = [:]
    private var outputRouteChangedCallbacks: [UUID: @MainActor ([SpokenCueAudioRouteKind]) -> Void] = [:]
    private var inputDeviceChangedCallbacks: [UUID: @MainActor (UInt32, UInt32) -> Void] = [:]

    #if canImport(MediaPlayer)
    private var togglePlayPauseTarget: Any?
    private var pauseTarget: Any?
    private var playTarget: Any?
    private var stopTarget: Any?
    private var remoteCommandsRegistered = false
    #endif

    #if canImport(CoreAudio)
    private var coreAudioListenersInstalled = false
    private var defaultOutputListenerBlock: AudioObjectPropertyListenerBlock?
    private var defaultInputListenerBlock: AudioObjectPropertyListenerBlock?
    private var outputDataSourceListenerBlock: AudioObjectPropertyListenerBlock?
    private var observedOutputDeviceID: AudioDeviceID = AudioDeviceID(kAudioObjectUnknown)
    #endif

    public init() {
        refreshAudioRoutes(notifyObservers: false)
        installCoreAudioListenersIfNeeded()
    }

    // MARK: - Snapshot & Route Queries

    public var leaseSnapshot: AudioSessionLeaseSnapshot {
        AudioSessionLeaseSnapshot(
            webVoiceInstanceCount: activeWebVoiceInstances.count,
            activeMicOwner: micOwnership.activeLease?.kind,
            isPiPPlaybackLeaseActive: false
        )
    }

    public var isMicBusy: Bool {
        micOwnership.isMicBusy
    }

    public var currentMicOwnershipState: AudioMicOwnershipState {
        micOwnership
    }

    public var hasHeadphoneOutput: Bool {
        SpokenCuePolicy.hasHeadphoneOrBluetoothRoute(currentOutputRoutes)
    }

    public var hasAudioInputDevice: Bool {
        currentInputDeviceID != 0
    }

    public var outputRouteSummary: String {
        MacAudioRouteClassifier.routeSummaryLabel(
            routes: currentOutputRoutes,
            deviceName: currentOutputDeviceName
        )
    }

    /// Re-queries CoreAudio right before gating spoken cues so newly unplugged
    /// headphones never receive even a momentary speaker utterance.
    public func currentOutputRouteKinds() -> [SpokenCueAudioRouteKind] {
        refreshAudioRoutes(notifyObservers: false)
        return currentOutputRoutes
    }

    // MARK: - Observers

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

    @discardableResult
    public func registerOutputRouteChangedObserver(
        _ callback: @escaping @MainActor ([SpokenCueAudioRouteKind]) -> Void
    ) -> UUID {
        let token = UUID()
        outputRouteChangedCallbacks[token] = callback
        return token
    }

    public func unregisterOutputRouteChangedObserver(_ token: UUID) {
        outputRouteChangedCallbacks.removeValue(forKey: token)
    }

    @discardableResult
    public func registerInputDeviceChangedObserver(
        _ callback: @escaping @MainActor (_ previousDeviceID: UInt32, _ newDeviceID: UInt32) -> Void
    ) -> UUID {
        let token = UUID()
        inputDeviceChangedCallbacks[token] = callback
        return token
    }

    public func unregisterInputDeviceChangedObserver(_ token: UUID) {
        inputDeviceChangedCallbacks.removeValue(forKey: token)
    }

    // MARK: - Single-Mic Lease Coordination

    /// Acquires exclusive single-mic ownership for a native capture subsystem
    /// (`.voiceMemo`, `.onDeviceDictation`, `.meetingRecorder`) or web voice (`.webVoice`).
    @discardableResult
    public func acquireMicLease(
        for instanceID: UUID,
        owner: AudioMicOwnerKind
    ) -> AudioMicLeaseAcquireResult {
        if owner != .webVoice,
           !activeWebVoiceInstances.isEmpty,
           !activeWebVoiceInstances.contains(instanceID) {
            return .busy(currentOwner: .webVoice)
        }
        let wasActive = isAudioActive
        let result = micOwnership.acquire(ownerID: instanceID, kind: owner)
        guard result.isAcquired else { return result }
        syncPublishedLeaseState()
        if !wasActive && isAudioActive {
            notifyVoiceLeaseStarted()
        }
        return result
    }

    /// Releases exclusive single-mic ownership held by `instanceID`.
    public func releaseMicLease(for instanceID: UUID) {
        let released = micOwnership.release(ownerID: instanceID)
        guard released else { return }
        syncPublishedLeaseState()
    }

    // MARK: - Web Voice Lease & Media Keys (MPRemoteCommandCenter / MPNowPlayingInfoCenter)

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

    /// Claims or releases a web voice lease (from `setAudioActive` bridge messages).
    ///
    /// - Never clobbers an active native mic lease (e.g. `.meetingRecorder`); returns
    ///   `.busy(currentOwner:)` when another subsystem already owns the microphone.
    /// - Installs `MPRemoteCommandCenter` & `MPNowPlayingInfoCenter` strictly while a
    ///   web voice lease is held and tears them down immediately upon release.
    @discardableResult
    public func setWebVoiceActive(_ active: Bool, for instanceID: UUID) -> AudioMicLeaseAcquireResult {
        let wasAnyActive = isAudioActive
        let wasWebActive = hasActiveWebVoiceLease

        if active {
            let micResult = micOwnership.acquire(ownerID: instanceID, kind: .webVoice)
            guard micResult.isAcquired else {
                return micResult
            }
            activeWebVoiceInstances.insert(instanceID)
            webVoiceLeaseOrder.removeAll { $0 == instanceID }
            webVoiceLeaseOrder.append(instanceID)
        } else {
            activeWebVoiceInstances.remove(instanceID)
            webVoiceLeaseOrder.removeAll { $0 == instanceID }
            nowPlayingByInstance.removeValue(forKey: instanceID)
            micOwnership.release(ownerID: instanceID)
        }

        syncPublishedLeaseState()

        let nowAnyActive = isAudioActive
        let nowWebActive = hasActiveWebVoiceLease

        if !wasAnyActive && nowAnyActive {
            notifyVoiceLeaseStarted()
        }

        if !wasWebActive && nowWebActive {
            installRemoteCommandTargetsIfNeeded()
            refreshNowPlayingMetadata()
        } else if wasWebActive && !nowWebActive {
            removeRemoteCommandTargets()
            clearNowPlayingMetadata()
        } else if nowWebActive {
            refreshNowPlayingMetadata()
        }

        return active ? .acquired : .alreadyOwned
    }

    /// Updates macOS Now Playing metadata strictly while `instanceID` holds a web voice lease.
    /// Carries fixed generic labels only — never transcripts, prompts, or secrets.
    public func updateNowPlaying(_ snapshot: VoiceNowPlayingSnapshot?, for instanceID: UUID) {
        guard activeWebVoiceInstances.contains(instanceID) else {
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

    // MARK: - Explicit macOS Microphone Permission

    public nonisolated static func microphoneAuthorizationStatus() -> AVAuthorizationStatus {
        AVCaptureDevice.authorizationStatus(for: .audio)
    }

    public nonisolated static func requestMicrophonePermission() async -> Bool {
        switch AVCaptureDevice.authorizationStatus(for: .audio) {
        case .authorized:
            return true
        case .denied, .restricted:
            return false
        case .notDetermined:
            return await withCheckedContinuation { continuation in
                AVCaptureDevice.requestAccess(for: .audio) { granted in
                    continuation.resume(returning: granted)
                }
            }
        @unknown default:
            return false
        }
    }

    // MARK: - Private Lease & Remote Command Helpers

    private func syncPublishedLeaseState() {
        let snapshot = leaseSnapshot
        activeMicOwner = snapshot.activeMicOwner
        hasActiveWebVoiceLease = snapshot.hasWebVoiceLease
        isAudioActive = snapshot.isAnyVoiceOrMicActive
    }

    private func notifyVoiceLeaseStarted() {
        for callback in voiceLeaseStartedCallbacks.values {
            callback()
        }
    }

    private var activeWebOwnerInstanceID: UUID? {
        webVoiceLeaseOrder.last(where: { activeWebVoiceInstances.contains($0) })
            ?? activeWebVoiceInstances.first
    }

    private func refreshNowPlayingMetadata() {
        #if canImport(MediaPlayer)
        guard AudioSessionLeasePolicy.shouldManageNowPlayingAndRemoteCommands(for: leaseSnapshot) else {
            clearNowPlayingMetadata()
            return
        }
        let ownerSnapshot = activeWebOwnerInstanceID.flatMap { nowPlayingByInstance[$0] }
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
              let ownerID = activeWebOwnerInstanceID,
              let handler = remoteCommandHandlers[ownerID] else {
            return
        }
        handler(command)
    }

    // MARK: - CoreAudio Hardware Route Inspection & Listeners

    private func refreshAudioRoutes(notifyObservers: Bool) {
        #if canImport(CoreAudio)
        let previousRoutes = currentOutputRoutes
        let previousInputID = currentInputDeviceID

        let outputID = Self.queryDefaultDeviceID(selector: kAudioHardwarePropertyDefaultOutputDevice)
        if outputID != AudioDeviceID(kAudioObjectUnknown) {
            let transport = Self.queryTransportType(deviceID: outputID)
            let dataSource = Self.queryOutputDataSource(deviceID: outputID)
            let name = Self.queryDeviceName(deviceID: outputID)
            let routeKind = MacAudioRouteClassifier.classifyOutputRoute(
                transportType: transport,
                dataSource: dataSource,
                deviceName: name
            )
            currentOutputRoutes = [routeKind]
            currentOutputDeviceName = name
        } else {
            currentOutputRoutes = []
            currentOutputDeviceName = nil
        }

        let inputID = Self.queryDefaultDeviceID(selector: kAudioHardwarePropertyDefaultInputDevice)
        let newInputID: UInt32 = (inputID == AudioDeviceID(kAudioObjectUnknown)) ? 0 : UInt32(inputID)
        currentInputDeviceID = newInputID
        currentInputDeviceName = (inputID == AudioDeviceID(kAudioObjectUnknown))
            ? nil
            : Self.queryDeviceName(deviceID: inputID)

        if coreAudioListenersInstalled && outputID != observedOutputDeviceID {
            reattachOutputDataSourceListener(to: outputID)
        }

        if notifyObservers {
            if currentOutputRoutes != previousRoutes {
                let latest = currentOutputRoutes
                for callback in outputRouteChangedCallbacks.values {
                    callback(latest)
                }
            }
            if newInputID != previousInputID {
                for callback in inputDeviceChangedCallbacks.values {
                    callback(previousInputID, newInputID)
                }
            }
        }
        #endif
    }

    private func installCoreAudioListenersIfNeeded() {
        #if canImport(CoreAudio)
        guard !coreAudioListenersInstalled else { return }
        coreAudioListenersInstalled = true

        let systemObject = AudioObjectID(kAudioObjectSystemObject)

        var outputAddress = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyDefaultOutputDevice,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        let outputBlock: AudioObjectPropertyListenerBlock = { [weak self] _, _ in
            Task { @MainActor [weak self] in
                self?.refreshAudioRoutes(notifyObservers: true)
            }
        }
        defaultOutputListenerBlock = outputBlock
        _ = AudioObjectAddPropertyListenerBlock(
            systemObject,
            &outputAddress,
            DispatchQueue.main,
            outputBlock
        )

        var inputAddress = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyDefaultInputDevice,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        let inputBlock: AudioObjectPropertyListenerBlock = { [weak self] _, _ in
            Task { @MainActor [weak self] in
                self?.refreshAudioRoutes(notifyObservers: true)
            }
        }
        defaultInputListenerBlock = inputBlock
        _ = AudioObjectAddPropertyListenerBlock(
            systemObject,
            &inputAddress,
            DispatchQueue.main,
            inputBlock
        )

        let currentOut = Self.queryDefaultDeviceID(selector: kAudioHardwarePropertyDefaultOutputDevice)
        reattachOutputDataSourceListener(to: currentOut)
        #endif
    }

    #if canImport(CoreAudio)
    private func reattachOutputDataSourceListener(to newDeviceID: AudioDeviceID) {
        if observedOutputDeviceID != AudioDeviceID(kAudioObjectUnknown),
           let existingBlock = outputDataSourceListenerBlock {
            var oldAddress = AudioObjectPropertyAddress(
                mSelector: kAudioDevicePropertyDataSource,
                mScope: kAudioObjectPropertyScopeOutput,
                mElement: kAudioObjectPropertyElementMain
            )
            _ = AudioObjectRemovePropertyListenerBlock(
                observedOutputDeviceID,
                &oldAddress,
                DispatchQueue.main,
                existingBlock
            )
            outputDataSourceListenerBlock = nil
        }

        observedOutputDeviceID = newDeviceID
        guard newDeviceID != AudioDeviceID(kAudioObjectUnknown) else { return }

        var address = AudioObjectPropertyAddress(
            mSelector: kAudioDevicePropertyDataSource,
            mScope: kAudioObjectPropertyScopeOutput,
            mElement: kAudioObjectPropertyElementMain
        )
        guard AudioObjectHasProperty(newDeviceID, &address) else { return }

        let block: AudioObjectPropertyListenerBlock = { [weak self] _, _ in
            Task { @MainActor [weak self] in
                self?.refreshAudioRoutes(notifyObservers: true)
            }
        }
        outputDataSourceListenerBlock = block
        _ = AudioObjectAddPropertyListenerBlock(
            newDeviceID,
            &address,
            DispatchQueue.main,
            block
        )
    }

    private nonisolated static func queryDefaultDeviceID(selector: AudioObjectPropertySelector) -> AudioDeviceID {
        var address = AudioObjectPropertyAddress(
            mSelector: selector,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var deviceID = AudioDeviceID(kAudioObjectUnknown)
        var size = UInt32(MemoryLayout<AudioDeviceID>.size)
        let status = AudioObjectGetPropertyData(
            AudioObjectID(kAudioObjectSystemObject),
            &address,
            0,
            nil,
            &size,
            &deviceID
        )
        return status == noErr ? deviceID : AudioDeviceID(kAudioObjectUnknown)
    }

    private nonisolated static func queryTransportType(deviceID: AudioDeviceID) -> UInt32 {
        var address = AudioObjectPropertyAddress(
            mSelector: kAudioDevicePropertyTransportType,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var transport: UInt32 = 0
        var size = UInt32(MemoryLayout<UInt32>.size)
        let status = AudioObjectGetPropertyData(deviceID, &address, 0, nil, &size, &transport)
        return status == noErr ? transport : 0
    }

    private nonisolated static func queryOutputDataSource(deviceID: AudioDeviceID) -> UInt32? {
        var address = AudioObjectPropertyAddress(
            mSelector: kAudioDevicePropertyDataSource,
            mScope: kAudioObjectPropertyScopeOutput,
            mElement: kAudioObjectPropertyElementMain
        )
        guard AudioObjectHasProperty(deviceID, &address) else { return nil }
        var source: UInt32 = 0
        var size = UInt32(MemoryLayout<UInt32>.size)
        let status = AudioObjectGetPropertyData(deviceID, &address, 0, nil, &size, &source)
        return status == noErr ? source : nil
    }

    private nonisolated static func queryDeviceName(deviceID: AudioDeviceID) -> String? {
        guard deviceID != AudioDeviceID(kAudioObjectUnknown) else { return nil }
        var address = AudioObjectPropertyAddress(
            mSelector: kAudioObjectPropertyName,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var unmanagedName: Unmanaged<CFString>?
        var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
        let status = withUnsafeMutablePointer(to: &unmanagedName) { ptr in
            AudioObjectGetPropertyData(deviceID, &address, 0, nil, &size, ptr)
        }
        guard status == noErr, let cfName = unmanagedName?.takeRetainedValue() else {
            return nil
        }
        let name = (cfName as String).trimmingCharacters(in: .whitespacesAndNewlines)
        return name.isEmpty ? nil : name
    }
    #endif
}
#endif
