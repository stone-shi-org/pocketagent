import Foundation

// MARK: - macOS CoreAudio Output Route Classification (PA-425)

/// Foundation-only mirror of CoreAudio FourCC transport and built-in data-source
/// constants (`<CoreAudio/AudioHardware.h>`) so macOS headphone detection logic is
/// 100% unit-testable in `PocketAgentCoreTests` on both iOS and macOS.
public enum MacCoreAudioConstants {
    // Transport types (`kAudioDevicePropertyTransportType`)
    public static let transportBuiltIn: UInt32 = 0x626C_746E      // 'bltn'
    public static let transportBluetooth: UInt32 = 0x626C_7565    // 'blue'
    public static let transportBluetoothLE: UInt32 = 0x626C_6561  // 'blea'
    public static let transportUSB: UInt32 = 0x7573_6220          // 'usb '
    public static let transportAirPlay: UInt32 = 0x6169_7270      // 'airp'
    public static let transportHDMI: UInt32 = 0x6864_6D69         // 'hdmi'
    public static let transportDisplayPort: UInt32 = 0x6470_7274  // 'dprt'
    public static let transportThunderbolt: UInt32 = 0x7468_756E  // 'thun'
    public static let transportVirtual: UInt32 = 0x7669_7274      // 'virt'
    public static let transportAggregate: UInt32 = 0x6772_7570    // 'grup'

    // Built-in output data sources (`kAudioDevicePropertyDataSource`)
    public static let dataSourceHeadphones: UInt32 = 0x6864_706E       // 'hdpn'
    public static let dataSourceInternalSpeaker: UInt32 = 0x6973_706B  // 'ispk'
    public static let dataSourceLineOut: UInt32 = 0x6C69_6E65          // 'line'
}

/// Pure classifier translating macOS CoreAudio default-output device metadata into
/// `SpokenCueAudioRouteKind` for strict headphone-only spoken status cues.
///
/// Privacy & fail-closed invariant:
/// - Built-in speakers, HDMI/DisplayPort monitors, AirPlay, Line Out, and Bluetooth
///   room speakers/soundbars NEVER classify as headphones.
/// - Wired 3.5 mm headphones (`'bltn'` + `'hdpn'`), Bluetooth headphones/AirPods
///   (`'blue'` / `'blea'` without room-speaker indicators), and explicitly named
///   USB/virtual headsets classify as headphone/Bluetooth routes.
public enum MacAudioRouteClassifier {
    private static let headphoneNameKeywords: [String] = [
        "headphone",
        "headset",
        "airpod",
        "earpod",
        "earbud",
        "earphone",
        "buds",
        "beats",
        "in-ear",
    ]

    private static let roomSpeakerKeywords: [String] = [
        "speaker",
        "soundbar",
        "homepod",
        "sonos",
        "boombox",
        "stereo",
        "echo",
        "nest audio",
        "car audio",
        "carplay",
        "tv",
        "monitor",
        "display",
    ]

    public static func classifyOutputRoute(
        transportType: UInt32,
        dataSource: UInt32? = nil,
        deviceName: String? = nil
    ) -> SpokenCueAudioRouteKind {
        let lowerName = (deviceName ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
        let hasHeadphoneName = headphoneNameKeywords.contains { lowerName.contains($0) }
        let hasRoomSpeakerName = roomSpeakerKeywords.contains { lowerName.contains($0) }

        switch transportType {
        case MacCoreAudioConstants.transportAirPlay:
            return .airPlay

        case MacCoreAudioConstants.transportHDMI,
             MacCoreAudioConstants.transportDisplayPort,
             MacCoreAudioConstants.transportThunderbolt:
            return .other

        case MacCoreAudioConstants.transportBuiltIn:
            if let dataSource {
                switch dataSource {
                case MacCoreAudioConstants.dataSourceHeadphones:
                    return .headphones
                case MacCoreAudioConstants.dataSourceInternalSpeaker:
                    return .builtInSpeaker
                case MacCoreAudioConstants.dataSourceLineOut:
                    return .lineOut
                default:
                    break
                }
            }
            if hasHeadphoneName && !hasRoomSpeakerName {
                return .headphones
            }
            return .builtInSpeaker

        case MacCoreAudioConstants.transportBluetooth:
            if hasRoomSpeakerName && !hasHeadphoneName {
                return .other
            }
            return .bluetoothA2DP

        case MacCoreAudioConstants.transportBluetoothLE:
            if hasRoomSpeakerName && !hasHeadphoneName {
                return .other
            }
            return .bluetoothLE

        case MacCoreAudioConstants.transportUSB,
             MacCoreAudioConstants.transportVirtual,
             MacCoreAudioConstants.transportAggregate:
            if hasHeadphoneName && !hasRoomSpeakerName {
                return .headphones
            }
            return .other

        default:
            if hasHeadphoneName && !hasRoomSpeakerName {
                return .headphones
            }
            return .other
        }
    }

    /// Formats a short, non-sensitive route summary for macOS Preferences & Diagnostics.
    public static func routeSummaryLabel(
        routes: [SpokenCueAudioRouteKind],
        deviceName: String?
    ) -> String {
        let cleanName = deviceName?
            .replacingOccurrences(of: "\r", with: " ")
            .replacingOccurrences(of: "\n", with: " ")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let suffix = (cleanName?.isEmpty == false) ? " (\(cleanName!))" : ""
        if SpokenCuePolicy.hasHeadphoneOrBluetoothRoute(routes) {
            return "Headphones connected\(suffix)"
        }
        if routes.contains(.builtInSpeaker) {
            return "Built-in speakers\(suffix) — cues muted"
        }
        if routes.contains(.airPlay) {
            return "AirPlay output\(suffix) — cues muted"
        }
        if routes.contains(.lineOut) {
            return "Line out\(suffix) — cues muted"
        }
        return "Non-headphone output\(suffix) — cues muted"
    }
}

// MARK: - macOS Background Spoken Cue Transition Detector (PA-425)

/// Detects newly arrived approvals and CI build failures during macOS background
/// polling so `MacSpokenCueService` announces transitions without re-announcing
/// pre-existing items on startup, reconnect, logout, or server switch.
public struct MacSpokenCueEventDetector: Equatable, Sendable {
    public private(set) var hasBaseline: Bool = false
    public private(set) var seenApprovalIDs: Set<String> = []
    public private(set) var seenFailedCIWatchIDs: Set<String> = []

    public init() {}

    /// Records the latest opaque ID sets and returns at most one `SpokenCueRequest`
    /// per cue category for newly detected items after the initial baseline.
    public mutating func ingest(
        approvals: [(id: String, hostLabel: String?)],
        failedCIWatchIDs: Set<String>,
        isAuthenticated: Bool
    ) -> [SpokenCueRequest] {
        guard isAuthenticated else {
            reset()
            return []
        }

        let currentApprovalIDs = Set(approvals.map(\.id))
        guard hasBaseline else {
            hasBaseline = true
            seenApprovalIDs = currentApprovalIDs
            seenFailedCIWatchIDs = failedCIWatchIDs
            return []
        }

        var requests: [SpokenCueRequest] = []

        if let newlyArrivedApproval = approvals.first(where: { !seenApprovalIDs.contains($0.id) }) {
            let safeHost = SpokenCuePolicy.validateHostLabel(newlyArrivedApproval.hostLabel)
            requests.append(SpokenCueRequest(kind: .approvalNeeded, hostLabel: safeHost))
        }

        let newCIFailures = failedCIWatchIDs.subtracting(seenFailedCIWatchIDs)
        if !newCIFailures.isEmpty {
            requests.append(SpokenCueRequest(kind: .buildFailed))
        }

        seenApprovalIDs = currentApprovalIDs
        seenFailedCIWatchIDs = failedCIWatchIDs
        return requests
    }

    public mutating func reset() {
        hasBaseline = false
        seenApprovalIDs.removeAll()
        seenFailedCIWatchIDs.removeAll()
    }
}

// MARK: - macOS Voice Mode Presentation & Keyboard Policy (PA-425)

/// Presentation request for opening `MacVoiceModeView` in a macOS shell window.
public struct MacVoiceModeOpenPayload: Equatable, Hashable, Sendable {
    public let mode: NativeVoiceMode?
    public let hostLabel: String?
    public let triggerWebStart: Bool

    public init(
        mode: NativeVoiceMode? = nil,
        hostLabel: String? = nil,
        triggerWebStart: Bool = false
    ) {
        self.mode = mode
        self.hostLabel = SpokenCuePolicy.validateHostLabel(hostLabel)
        self.triggerWebStart = triggerWebStart
    }
}

/// High-level actions triggered by desktop keyboard shortcuts while `MacVoiceModeView` is open.
public enum MacVoiceModeKeyboardAction: Equatable, Hashable, Sendable {
    case primaryTap
    case toggleMute
    case minimize
    case endSession
}

/// Pure keyboard router for `MacVoiceModeView` (`Space`, `M`, `Esc`, `⌘.`),
/// strictly refusing every shortcut while App Lock is active or overlay is closed.
public enum MacVoiceModeKeyboardRouter {
    public static func resolve(
        key: String,
        hasCommandModifier: Bool = false,
        hasControlOrOptionModifier: Bool = false,
        state: VoiceModeState
    ) -> MacVoiceModeKeyboardAction? {
        guard !state.isLocked, state.isPresented, !hasControlOrOptionModifier else {
            return nil
        }

        if hasCommandModifier {
            if key == "." {
                return .endSession
            }
            return nil
        }

        switch key {
        case " ":
            return .primaryTap
        case "m", "M":
            guard state.voice.active, state.displayMode.supportsMute else {
                return nil
            }
            return .toggleMute
        case "\u{1B}":
            return .minimize
        default:
            return nil
        }
    }
}

// MARK: - macOS Meeting Recorder Request & Sleep/Lock Policy (PA-425)

/// Sheet presentation payload for `MacMeetingRecorderView`.
public struct MacMeetingRecorderOpenRequest: Identifiable, Equatable, Hashable, Sendable {
    public let id: UUID
    public let hostID: String?
    public let vaultID: String?
    public let vaultName: String?

    public init(
        id: UUID = UUID(),
        hostID: String? = nil,
        vaultID: String? = nil,
        vaultName: String? = nil
    ) {
        self.id = id
        let cleanHost = hostID?.trimmingCharacters(in: .whitespacesAndNewlines)
        self.hostID = (cleanHost?.isEmpty == false) ? cleanHost : nil
        let cleanVault = vaultID?.trimmingCharacters(in: .whitespacesAndNewlines)
        self.vaultID = (cleanVault?.isEmpty == false) ? cleanVault : nil
        let cleanName = vaultName?.trimmingCharacters(in: .whitespacesAndNewlines)
        self.vaultName = (cleanName?.isEmpty == false) ? cleanName : nil
    }
}

/// Pure Foundation-only lifecycle rules for crash-safe macOS meeting recording across
/// App Lock, display sleep, full system sleep/wake, audio input switches, and auto-upload.
public enum MacMeetingSleepPolicy {
    /// Already-running recordings continue safely across App Lock without exposing transcripts.
    public static func shouldContinueRecordingOnAppLock(isActivelyRecording: Bool) -> Bool {
        AppLockPolicy.allowsMeetingRecordingBackgroundContinuation(
            isActivelyRecording: isActivelyRecording
        )
    }

    /// Already-running recordings continue safely across display sleep / macOS screen lock
    /// while `MacLongFormAudioRecorder` holds an `.idleSystemSleepDisabled` activity assertion.
    public static func shouldContinueRecordingOnDisplaySleep(isActivelyRecording: Bool) -> Bool {
        isActivelyRecording
    }

    /// Full macOS system sleep (`NSWorkspace.willSleepNotification`) suspends audio hardware;
    /// close and flush the current chunk atomically before suspension.
    public static func shouldPauseOnSystemSleep(isActivelyRecording: Bool) -> Bool {
        isActivelyRecording
    }

    /// Never silently re-enable microphone capture after full system sleep/lid-close wake;
    /// keep the session cleanly in `.pausedByInterruption` until explicit user Resume/Finish.
    public static func shouldAutoResumeOnSystemWake(
        wasPausedBySystemSleep: Bool,
        isLocked: Bool,
        hasAudioInputDevice: Bool
    ) -> Bool {
        _ = (wasPausedBySystemSleep, isLocked, hasAudioInputDevice)
        return false
    }

    /// Triggers a clean chunk rollover when macOS switches the default audio input device
    /// mid-recording (e.g. headphones plugged in or AirPods disconnected).
    public static func shouldRolloverOnInputDeviceChange(
        isActivelyRecording: Bool,
        previousDeviceID: UInt32,
        newDeviceID: UInt32
    ) -> Bool {
        isActivelyRecording && newDeviceID != 0 && previousDeviceID != 0 && previousDeviceID != newDeviceID
    }

    /// Auto-uploads immediately after Stop ONLY when unlocked, not detached, and the active
    /// server profile still matches both `profileID` and normalized `originSerialized`.
    public static func shouldAutoUploadOnStop(
        session: MeetingRecordingSession,
        activeProfile: ServerProfile?,
        isLocked: Bool,
        autoUploadRequested: Bool = true
    ) -> Bool {
        guard autoUploadRequested,
              AppLockPolicy.allowsMeetingRecordingUpload(isLocked: isLocked),
              !session.isDetachedFromServer,
              let activeProfile,
              activeProfile.id == session.profileID else {
            return false
        }
        if let boundOrigin = session.originSerialized,
           let activeOrigin = activeProfile.origin?.serialized.lowercased(),
           boundOrigin != activeOrigin {
            return false
        }
        return true
    }
}
