import Foundation

/// Identifies which subsystem owns the device microphone inside `AudioSessionManager`.
public enum AudioMicOwnerKind: String, Codable, Equatable, Hashable, Sendable, CaseIterable {
    case webVoice = "web-voice"
    case voiceMemo = "voice-memo"
    case onDeviceDictation = "on-device-dictation"
    case meetingRecorder = "meeting-recorder"

    public var displayName: String {
        switch self {
        case .webVoice: return "active voice session"
        case .voiceMemo: return "voice memo recording"
        case .onDeviceDictation: return "offline dictation"
        case .meetingRecorder: return "meeting recording"
        }
    }
}

/// Single-mic lease entry tracked by `AudioMicOwnershipState`.
public struct AudioMicLease: Equatable, Hashable, Sendable {
    public let ownerID: UUID
    public let kind: AudioMicOwnerKind

    public init(ownerID: UUID, kind: AudioMicOwnerKind) {
        self.ownerID = ownerID
        self.kind = kind
    }
}

/// Result of attempting to acquire exclusive microphone ownership.
public enum AudioMicLeaseAcquireResult: Equatable, Sendable {
    case acquired
    case alreadyOwned
    case busy(currentOwner: AudioMicOwnerKind)

    public var isAcquired: Bool {
        switch self {
        case .acquired, .alreadyOwned:
            return true
        case .busy:
            return false
        }
    }
}

/// Pure, Foundation-only single-mic ownership coordinator shared between web voice
/// sessions (`AudioSessionManager`), M4A voice memos (`VoiceMemoRecorder`), and
/// on-device offline dictation (`OnDeviceSpeechRecognizer`).
///
/// Prevents concurrent microphone capture conflicts across `WKWebView`,
/// `AVAudioRecorder`, and `AVAudioEngine` / `SFSpeechRecognizer`.
public struct AudioMicOwnershipState: Equatable, Sendable {
    public private(set) var activeLease: AudioMicLease?

    public init(activeLease: AudioMicLease? = nil) {
        self.activeLease = activeLease
    }

    public var isMicBusy: Bool {
        activeLease != nil
    }

    public func isOwned(by ownerID: UUID) -> Bool {
        activeLease?.ownerID == ownerID
    }

    @discardableResult
    public mutating func acquire(ownerID: UUID, kind: AudioMicOwnerKind) -> AudioMicLeaseAcquireResult {
        if let current = activeLease {
            if current.ownerID == ownerID {
                activeLease = AudioMicLease(ownerID: ownerID, kind: kind)
                return .alreadyOwned
            }
            return .busy(currentOwner: current.kind)
        }
        activeLease = AudioMicLease(ownerID: ownerID, kind: kind)
        return .acquired
    }

    /// Releases the microphone lease ONLY if `ownerID` currently owns it.
    @discardableResult
    public mutating func release(ownerID: UUID) -> Bool {
        guard activeLease?.ownerID == ownerID else { return false }
        activeLease = nil
        return true
    }

    /// Forces release of any active lease (e.g. App Lock / teardown).
    public mutating func releaseAll() {
        activeLease = nil
    }
}

/// Pure, Foundation-only snapshot of active leases inside `AudioSessionManager`.
public struct AudioSessionLeaseSnapshot: Equatable, Hashable, Sendable {
    public let webVoiceInstanceCount: Int
    public let activeMicOwner: AudioMicOwnerKind?
    public let isPiPPlaybackLeaseActive: Bool

    public init(
        webVoiceInstanceCount: Int = 0,
        activeMicOwner: AudioMicOwnerKind? = nil,
        isPiPPlaybackLeaseActive: Bool = false
    ) {
        self.webVoiceInstanceCount = max(0, webVoiceInstanceCount)
        self.activeMicOwner = activeMicOwner
        self.isPiPPlaybackLeaseActive = isPiPPlaybackLeaseActive
    }

    /// True when at least one `WKWebView` voice session holds an active lease.
    public var hasWebVoiceLease: Bool {
        webVoiceInstanceCount > 0
    }

    /// True when a native capture subsystem (offline dictation or voice memo)
    /// owns the microphone without an active web voice session.
    public var hasNativeMicLease: Bool {
        guard let activeMicOwner else { return false }
        return activeMicOwner != .webVoice
    }

    /// True when any microphone/voice capture lease (web voice or native
    /// dictation/memo) is active. Spoken status cues and PiP playback must
    /// defer while this is true.
    public var isAnyVoiceOrMicActive: Bool {
        hasWebVoiceLease || activeMicOwner != nil
    }
}

/// Pure, Foundation-only policy deciding when `AudioSessionManager` should
/// manage `.playAndRecord` category recovery, interruption/reset recovery,
/// `MPNowPlayingInfoCenter`, and `MPRemoteCommandCenter` (PA-356).
///
/// Invariant: route-change, interruption, media-services-reset, Now Playing,
/// and remote-command handlers act strictly for web voice leases
/// (`hasWebVoiceLease`), never for native `.onDeviceDictation`, `.voiceMemo`,
/// or PiP `.playback` leases. Otherwise `AVAudioSession.routeChangeNotification`
/// (`.categoryChange`) fired when `OnDeviceSpeechRecognizer` switches the audio
/// session to `.record` would flip it back to `.playAndRecord` while
/// `AVAudioEngine` is running.
public enum AudioSessionLeasePolicy {
    /// Whether `AudioSessionManager` should re-assert `.playAndRecord` on
    /// `AVAudioSession.routeChangeNotification`.
    public static func shouldHandleRouteChange(for snapshot: AudioSessionLeaseSnapshot) -> Bool {
        snapshot.hasWebVoiceLease
    }

    /// Whether `AudioSessionManager` should remember an active web voice lease
    /// when `AVAudioSession.interruptionNotification` `.began` arrives.
    public static func shouldTrackInterruptionBegan(for snapshot: AudioSessionLeaseSnapshot) -> Bool {
        snapshot.hasWebVoiceLease
    }

    /// Whether `AudioSessionManager` should re-activate `.playAndRecord` and
    /// refresh Now Playing metadata when an interruption ends with `.shouldResume`.
    public static func shouldResumeAfterInterruption(
        for snapshot: AudioSessionLeaseSnapshot,
        shouldResumeOption: Bool,
        wasWebVoiceActiveBeforeInterruption: Bool
    ) -> Bool {
        guard shouldResumeOption, !snapshot.hasNativeMicLease else {
            return false
        }
        return snapshot.hasWebVoiceLease || wasWebVoiceActiveBeforeInterruption
    }

    /// Whether `AudioSessionManager` should re-activate `.playAndRecord` and
    /// refresh Now Playing metadata after `AVAudioSession.mediaServicesWereResetNotification`.
    public static func shouldHandleMediaServicesReset(for snapshot: AudioSessionLeaseSnapshot) -> Bool {
        snapshot.hasWebVoiceLease
    }

    /// Whether `MPNowPlayingInfoCenter` and `MPRemoteCommandCenter` should be
    /// active and dispatch commands to the active web voice instance.
    public static func shouldManageNowPlayingAndRemoteCommands(
        for snapshot: AudioSessionLeaseSnapshot
    ) -> Bool {
        snapshot.hasWebVoiceLease
    }

    /// Whether `SpokenCueService` must stay silent to avoid talking over live
    /// web voice, offline dictation, or voice memo recording.
    public static func shouldSuppressSpokenCues(for snapshot: AudioSessionLeaseSnapshot) -> Bool {
        snapshot.isAnyVoiceOrMicActive
    }

    /// Whether `PiPStatusMonitor` may claim the non-intrusive `.playback`
    /// (`.mixWithOthers`) audio category.
    public static func shouldAllowPiPPlaybackCategory(for snapshot: AudioSessionLeaseSnapshot) -> Bool {
        !snapshot.isAnyVoiceOrMicActive
    }
}

/// Capabilities reported by the current device's `SFSpeechRecognizer`.
public struct OnDeviceSpeechAvailability: Equatable, Hashable, Sendable {
    public let isFrameworkAvailable: Bool
    public let isRecognizerAvailable: Bool
    public let supportsOnDeviceRecognition: Bool
    public let localeIdentifier: String

    public init(
        isFrameworkAvailable: Bool,
        isRecognizerAvailable: Bool,
        supportsOnDeviceRecognition: Bool,
        localeIdentifier: String = Locale.current.identifier
    ) {
        self.isFrameworkAvailable = isFrameworkAvailable
        self.isRecognizerAvailable = isRecognizerAvailable
        self.supportsOnDeviceRecognition = supportsOnDeviceRecognition
        self.localeIdentifier = localeIdentifier
    }
}

/// Explicit reason why on-device speech recognition cannot start.
public enum OnDeviceSpeechBlockReason: Equatable, Hashable, Sendable {
    case locked
    case backgrounded
    case frameworkUnavailable
    case recognizerUnavailable
    case permissionDenied
    case micBusy(AudioMicOwnerKind)

    public var userMessage: String {
        switch self {
        case .locked:
            return "Unlock PocketAgent to use offline dictation."
        case .backgrounded:
            return "Return to PocketAgent to use offline dictation."
        case .frameworkUnavailable:
            return "Speech recognition is not supported on this device."
        case .recognizerUnavailable:
            return "Speech recognition is currently unavailable for your language."
        case .permissionDenied:
            return "Speech recognition and microphone permissions are required. Enable them in iOS Settings."
        case .micBusy(let owner):
            return "Microphone is busy with \(owner.displayName). Stop it before starting dictation."
        }
    }
}

/// Policy decision returned by `OnDeviceSpeechPolicy.evaluateStart(...)`.
public enum OnDeviceSpeechStartDecision: Equatable, Hashable, Sendable {
    /// Proceed with speech recognition using `requiresOnDeviceRecognition`.
    case start(requiresOnDeviceRecognition: Bool, disclosureMessage: String?)
    /// On-device model is unavailable; MUST explicitly disclose and ask the user
    /// before sending any audio to Apple's cloud speech servers.
    case requiresCloudDisclosure(message: String)
    /// Cannot start recognition due to lock, background, permission, or mic contention.
    case blocked(OnDeviceSpeechBlockReason)
}

/// Hard text bounds for on-device dictation outputs (surrogate-safe).
public enum OnDeviceSpeechLimits {
    public static let maxTranscriptScalars = 4_000
    public static let cloudDisclosureMessage =
        "On-device speech recognition is unavailable for this language on this device. Enabling cloud fallback sends audio to Apple's speech servers."
    public static let activeCloudFallbackDisclosure =
        "Using Apple cloud speech recognition (on-device model unavailable)."
}

/// Pure, Foundation-only policy governing PA-356 on-device offline speech-to-text.
///
/// Invariants:
/// - Always sets `requiresOnDeviceRecognition = true` when supported on device.
/// - Never silently falls back to Apple cloud speech recognition when the on-device
///   model is unavailable; requires explicit user disclosure/confirmation first.
/// - Coordinates single-mic ownership via `AudioMicOwnershipState`.
/// - Strictly refuses and stops immediately when App Lock is active or backgrounded.
public enum OnDeviceSpeechPolicy {
    public static func evaluateStart(
        availability: OnDeviceSpeechAvailability,
        hasPermissions: Bool,
        allowCloudFallback: Bool,
        isLocked: Bool,
        isBackgrounded: Bool,
        micOwnership: AudioMicOwnershipState,
        requesterID: UUID
    ) -> OnDeviceSpeechStartDecision {
        guard !isLocked else {
            return .blocked(.locked)
        }
        guard !isBackgrounded else {
            return .blocked(.backgrounded)
        }
        guard availability.isFrameworkAvailable else {
            return .blocked(.frameworkUnavailable)
        }
        guard hasPermissions else {
            return .blocked(.permissionDenied)
        }
        guard availability.isRecognizerAvailable else {
            return .blocked(.recognizerUnavailable)
        }
        if let activeLease = micOwnership.activeLease, activeLease.ownerID != requesterID {
            return .blocked(.micBusy(activeLease.kind))
        }

        if availability.supportsOnDeviceRecognition {
            return .start(requiresOnDeviceRecognition: true, disclosureMessage: nil)
        }

        if allowCloudFallback {
            return .start(
                requiresOnDeviceRecognition: false,
                disclosureMessage: OnDeviceSpeechLimits.activeCloudFallbackDisclosure
            )
        }

        return .requiresCloudDisclosure(message: OnDeviceSpeechLimits.cloudDisclosureMessage)
    }

    /// Normalizes and caps recognized dictation text safely at Unicode scalar boundaries.
    public static func sanitizeTranscript(_ raw: String) -> String {
        let cleaned = raw
            .replacingOccurrences(of: "\0", with: "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard cleaned.unicodeScalars.count > OnDeviceSpeechLimits.maxTranscriptScalars else {
            return cleaned
        }
        return String(cleaned.unicodeScalars.prefix(OnDeviceSpeechLimits.maxTranscriptScalars))
    }

    /// Appends dictated text cleanly onto an existing composer draft with spacing.
    public static func mergeDictatedText(base: String, dictated: String) -> String {
        let cleanDictated = sanitizeTranscript(dictated)
        guard !cleanDictated.isEmpty else { return base }
        let trimmedBase = base.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedBase.isEmpty else { return cleanDictated }
        if base.hasSuffix(" ") || base.hasSuffix("\n") {
            return base + cleanDictated
        }
        return base + " " + cleanDictated
    }
}

/// Pure lifecycle state machine for an on-device dictation session, ensuring
/// mic-lease coordination and guaranteed cleanup on cancel, App Lock, or background.
public struct OnDeviceSpeechSessionState: Equatable, Sendable {
    public let ownerID: UUID
    public private(set) var isListening: Bool
    public private(set) var requiresOnDeviceRecognition: Bool
    public private(set) var transcript: String
    public private(set) var pendingCloudDisclosure: String?
    public private(set) var activeDisclosure: String?
    public private(set) var lastError: String?

    public init(ownerID: UUID = UUID()) {
        self.ownerID = ownerID
        self.isListening = false
        self.requiresOnDeviceRecognition = true
        self.transcript = ""
        self.pendingCloudDisclosure = nil
        self.activeDisclosure = nil
        self.lastError = nil
    }

    @discardableResult
    public mutating func begin(
        availability: OnDeviceSpeechAvailability,
        hasPermissions: Bool,
        allowCloudFallback: Bool,
        isLocked: Bool,
        isBackgrounded: Bool,
        micOwnership: inout AudioMicOwnershipState
    ) -> OnDeviceSpeechStartDecision {
        let decision = OnDeviceSpeechPolicy.evaluateStart(
            availability: availability,
            hasPermissions: hasPermissions,
            allowCloudFallback: allowCloudFallback,
            isLocked: isLocked,
            isBackgrounded: isBackgrounded,
            micOwnership: micOwnership,
            requesterID: ownerID
        )

        switch decision {
        case .start(let onDevice, let disclosure):
            let leaseResult = micOwnership.acquire(ownerID: ownerID, kind: .onDeviceDictation)
            guard leaseResult.isAcquired else {
                if case .busy(let owner) = leaseResult {
                    let blocked = OnDeviceSpeechStartDecision.blocked(.micBusy(owner))
                    lastError = OnDeviceSpeechBlockReason.micBusy(owner).userMessage
                    return blocked
                }
                return decision
            }
            isListening = true
            requiresOnDeviceRecognition = onDevice
            pendingCloudDisclosure = nil
            activeDisclosure = disclosure
            lastError = nil
            transcript = ""
            return decision

        case .requiresCloudDisclosure(let message):
            isListening = false
            pendingCloudDisclosure = message
            activeDisclosure = nil
            lastError = nil
            return decision

        case .blocked(let reason):
            isListening = false
            pendingCloudDisclosure = nil
            activeDisclosure = nil
            lastError = reason.userMessage
            return decision
        }
    }

    public mutating func updateTranscript(_ raw: String, isLocked: Bool) {
        guard isListening, !isLocked else { return }
        transcript = OnDeviceSpeechPolicy.sanitizeTranscript(raw)
    }

    /// Stops listening cleanly while retaining the finalized transcript for the caller.
    public mutating func stop(micOwnership: inout AudioMicOwnershipState) {
        isListening = false
        activeDisclosure = nil
        micOwnership.release(ownerID: ownerID)
    }

    /// Cancels and clears all transient transcript/disclosure state and releases the mic lease.
    public mutating func cancel(micOwnership: inout AudioMicOwnershipState) {
        isListening = false
        transcript = ""
        pendingCloudDisclosure = nil
        activeDisclosure = nil
        lastError = nil
        micOwnership.release(ownerID: ownerID)
    }

    /// Immediately stops, clears transient speech state, and releases mic ownership on App Lock.
    public mutating func handleAppLock(micOwnership: inout AudioMicOwnershipState) {
        cancel(micOwnership: &micOwnership)
    }

    /// Immediately stops and releases mic ownership when app moves to background.
    public mutating func handleBackground(micOwnership: inout AudioMicOwnershipState) {
        isListening = false
        pendingCloudDisclosure = nil
        activeDisclosure = nil
        micOwnership.release(ownerID: ownerID)
    }
}
