import Foundation

/// Closed enum of high-level voice turn phases rendered in `VoiceModeView`.
public enum NativeVoicePhase: String, Codable, Equatable, Hashable, Sendable, CaseIterable {
    case idle
    case connecting
    case listening
    case thinking
    case speaking
    case reconnecting

    public var displayLabel: String {
        switch self {
        case .idle: return "Ready"
        case .connecting: return "Connecting…"
        case .listening: return "Listening"
        case .thinking: return "Thinking…"
        case .speaking: return "Speaking"
        case .reconnecting: return "Reconnecting…"
        }
    }
}

/// Closed enum of turn-boundary events signaled over `syncVoiceState` so native
/// Voice Mode can trigger tactile pulses and reset active-turn captions cleanly.
public enum NativeVoiceTurnEvent: String, Codable, Equatable, Hashable, Sendable, CaseIterable {
    case speechStart = "speech-start"
    case turnComplete = "turn-complete"
    case pendingApproval = "pending-approval"
    case clearCaptions = "clear-captions"
}

/// Speaker role for a transient active-turn caption line in `VoiceModeView`.
public enum VoiceCaptionRole: String, Codable, Equatable, Hashable, Sendable, CaseIterable {
    case user
    case assistant

    public var displayLabel: String {
        switch self {
        case .user: return "You"
        case .assistant: return "Assistant"
        }
    }
}

/// Validated transient active-turn caption update delivered over `syncVoiceState`.
///
/// Captions stay strictly in memory while `VoiceModeView` is presented and unlocked,
/// and are wiped immediately on dismiss, App Lock, logout, or server switch.
/// Never persisted to disk, `UserDefaults`, App Group containers, or logs.
public struct VoiceCaptionUpdate: Codable, Equatable, Hashable, Sendable {
    public let role: VoiceCaptionRole
    public let text: String
    public let isFinal: Bool
    public let turnId: String?

    public init(
        role: VoiceCaptionRole,
        text: String,
        isFinal: Bool = false,
        turnId: String? = nil
    ) {
        self.role = role
        self.text = text
        self.isFinal = isFinal
        self.turnId = turnId
    }
}

/// Single rendered line in the strictly in-memory active-turn caption feed.
public struct VoiceCaptionLine: Equatable, Hashable, Sendable, Identifiable {
    public let id: UUID
    public let role: VoiceCaptionRole
    public var text: String
    public var isFinal: Bool
    public let turnId: String?

    public init(
        id: UUID = UUID(),
        role: VoiceCaptionRole,
        text: String,
        isFinal: Bool = false,
        turnId: String? = nil
    ) {
        self.id = id
        self.role = role
        self.text = text
        self.isFinal = isFinal
        self.turnId = turnId
    }
}

/// Validated `openVoiceMode` bridge payload.
public struct VoiceModeOpenRequest: Codable, Equatable, Hashable, Sendable {
    public let mode: NativeVoiceMode?
    public let hostLabel: String?

    public init(mode: NativeVoiceMode? = nil, hostLabel: String? = nil) {
        self.mode = mode
        self.hostLabel = hostLabel
    }
}

/// Tactile pulse emitted on Voice Mode turn boundaries.
public enum VoiceModeHapticEvent: Equatable, Hashable, Sendable {
    case speechStart
    case turnComplete
    case pendingApproval

    public var hapticStyle: NativeHapticStyle {
        switch self {
        case .speechStart: return .light
        case .turnComplete: return .success
        case .pendingApproval: return .warning
        }
    }
}

/// Hard memory and privacy bounds for PA-356 full-screen native Voice Mode.
public enum VoiceModeLimits {
    public static let maxCaptionLines = 6
    public static let maxCaptionTextLength = 280
    public static let maxTotalCaptionScalars = 1_200
    public static let maxTurnIDLength = 64
    public static let maxHostLabelLength = 40

    public static let openVoiceModeKeys: Set<String> = [
        "type",
        "mode",
        "hostLabel",
    ]

    public static let captionKeys: Set<String> = [
        "role",
        "text",
        "isFinal",
        "turnId",
    ]
}

/// Strict allowlist validator for `openVoiceMode` and transient `VoiceCaptionUpdate` payloads.
public enum VoiceModeValidator {
    public static func decodeOpenVoiceMode(from rawDict: [String: Any]) throws -> VoiceModeOpenRequest {
        for key in rawDict.keys.sorted() where !VoiceModeLimits.openVoiceModeKeys.contains(key) {
            throw BridgeMessageError.disallowedField(key)
        }

        let mode: NativeVoiceMode?
        if let rawMode = rawDict["mode"], !(rawMode is NSNull) {
            guard let modeStr = rawMode as? String,
                  let parsed = NativeVoiceMode(rawValue: modeStr) else {
                throw BridgeMessageError.invalidField("mode")
            }
            mode = parsed
        } else {
            mode = nil
        }

        let hostLabel: String?
        if let rawHost = rawDict["hostLabel"], !(rawHost is NSNull) {
            guard let hostStr = rawHost as? String else {
                throw BridgeMessageError.invalidField("hostLabel")
            }
            let trimmed = hostStr.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed.isEmpty {
                hostLabel = nil
            } else if let safe = SpokenCuePolicy.validateHostLabel(trimmed) {
                hostLabel = safe
            } else {
                throw BridgeMessageError.invalidField("hostLabel")
            }
        } else {
            hostLabel = nil
        }

        return VoiceModeOpenRequest(mode: mode, hostLabel: hostLabel)
    }

    public static func decodeCaptionUpdate(from rawValue: Any) throws -> VoiceCaptionUpdate {
        guard let dict = rawValue as? [String: Any] else {
            throw BridgeMessageError.invalidField("caption")
        }
        for key in dict.keys.sorted() where !VoiceModeLimits.captionKeys.contains(key) {
            throw BridgeMessageError.disallowedField(key)
        }

        guard let rawRole = dict["role"] as? String,
              let role = VoiceCaptionRole(rawValue: rawRole) else {
            throw BridgeMessageError.invalidField("caption.role")
        }

        guard let rawText = dict["text"] as? String else {
            throw BridgeMessageError.invalidField("caption.text")
        }
        let cleaned = sanitizeCaptionText(rawText)

        let isFinal: Bool
        if let rawFinal = dict["isFinal"], !(rawFinal is NSNull) {
            guard let num = rawFinal as? NSNumber,
                  CFGetTypeID(num) == CFBooleanGetTypeID() else {
                throw BridgeMessageError.invalidField("caption.isFinal")
            }
            isFinal = num.boolValue
        } else {
            isFinal = false
        }

        let turnId: String?
        if let rawTurnID = dict["turnId"], !(rawTurnID is NSNull) {
            guard let turnStr = rawTurnID as? String else {
                throw BridgeMessageError.invalidField("caption.turnId")
            }
            let trimmed = turnStr.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed.isEmpty {
                turnId = nil
            } else {
                guard trimmed.count <= VoiceModeLimits.maxTurnIDLength,
                      NativeChromeValidator.isValidOpaqueID(trimmed) else {
                    throw BridgeMessageError.invalidField("caption.turnId")
                }
                turnId = trimmed
            }
        } else {
            turnId = nil
        }

        return VoiceCaptionUpdate(
            role: role,
            text: cleaned,
            isFinal: isFinal,
            turnId: turnId
        )
    }

    public static func sanitizeCaptionText(_ raw: String) -> String {
        var collapsed = ""
        collapsed.reserveCapacity(min(raw.count, VoiceModeLimits.maxCaptionTextLength))
        var previousWasSpace = true
        var scalarCount = 0

        for scalar in raw.unicodeScalars {
            if CharacterSet.controlCharacters.contains(scalar) || CharacterSet.newlines.contains(scalar) {
                if !previousWasSpace && scalarCount < VoiceModeLimits.maxCaptionTextLength {
                    collapsed.unicodeScalars.append(" ")
                    scalarCount += 1
                    previousWasSpace = true
                }
                continue
            }
            if scalar == " " || scalar == "\t" {
                if !previousWasSpace && scalarCount < VoiceModeLimits.maxCaptionTextLength {
                    collapsed.unicodeScalars.append(" ")
                    scalarCount += 1
                    previousWasSpace = true
                }
                continue
            }
            guard scalarCount < VoiceModeLimits.maxCaptionTextLength else { break }
            collapsed.unicodeScalars.append(scalar)
            scalarCount += 1
            previousWasSpace = false
        }

        return collapsed.trimmingCharacters(in: .whitespacesAndNewlines)
    }
}

/// Pure Foundation-only state machine governing PA-356 full-screen native Voice Mode.
///
/// Invariants:
/// - Presentation is strictly gated by `AppLockPolicy` (denied while locked,
///   dismissed immediately on lock).
/// - Transient live captions stay strictly in memory (bounded by `maxCaptionLines`
///   and `maxTotalCaptionScalars`) and are cleared immediately on dismiss, App Lock,
///   logout, server switch, server delete, or session end.
/// - Holds an automatic `KeepAwakeManager` lease strictly while presented and unlocked.
/// - Emits turn-boundary haptics (`light` on speech start, `success` on turn complete,
///   `warning` on pending approval) strictly while presented and unlocked.
public struct VoiceModeState: Equatable, Sendable {
    public private(set) var isPresented: Bool
    public private(set) var isLocked: Bool
    public private(set) var voice: VoiceStateSyncPayload
    public private(set) var preferredMode: NativeVoiceMode?
    public private(set) var hostLabel: String?
    public private(set) var captions: [VoiceCaptionLine]
    public private(set) var activeTurnID: String?
    public private(set) var pendingApprovalsCount: Int

    public init(
        isPresented: Bool = false,
        isLocked: Bool = false,
        voice: VoiceStateSyncPayload = .inactive,
        preferredMode: NativeVoiceMode? = nil,
        hostLabel: String? = nil,
        captions: [VoiceCaptionLine] = [],
        activeTurnID: String? = nil,
        pendingApprovalsCount: Int = 0
    ) {
        self.isPresented = isLocked ? false : isPresented
        self.isLocked = isLocked
        self.voice = voice
        self.preferredMode = preferredMode
        self.hostLabel = hostLabel
        self.captions = (isLocked || !isPresented) ? [] : captions
        self.activeTurnID = (isLocked || !isPresented) ? nil : activeTurnID
        self.pendingApprovalsCount = max(0, pendingApprovalsCount)
    }

    /// Automatic `KeepAwakeManager` lease is held strictly while Voice Mode is open and unlocked.
    public var shouldHoldKeepAwakeLease: Bool {
        isPresented && !isLocked
    }

    /// Effective mode displayed in the Voice Mode header and controls.
    public var displayMode: NativeVoiceMode {
        voice.mode ?? preferredMode ?? .geminiLive
    }

    /// Effective turn phase for the 120 Hz reactive orb and primary tap control.
    public var effectivePhase: NativeVoicePhase {
        if let explicit = voice.phase {
            return explicit
        }
        guard voice.active else { return .idle }
        if voice.playbackLevel > 0.02 {
            return .speaking
        }
        return voice.muted ? .idle : .listening
    }

    /// Combined reactive visual energy (`0.0...1.0`) driving the 120 Hz orb.
    public var visualEnergy: Double {
        guard !isLocked else { return 0 }
        let mic = voice.muted ? 0 : max(0, min(1, voice.level))
        let playback = max(0, min(1, voice.playbackLevel))
        return max(mic, playback)
    }

    /// Whether tapping the giant center orb should interrupt assistant speech
    /// rather than toggle push-to-talk / listening.
    public var isInterruptActionPrimary: Bool {
        voice.active && effectivePhase == .speaking
    }

    /// Opens full-screen Voice Mode if App Lock allows modal presentation & media capture.
    @discardableResult
    public mutating func open(
        mode: NativeVoiceMode? = nil,
        hostLabel: String? = nil,
        isLocked: Bool
    ) -> Bool {
        self.isLocked = isLocked
        guard AppLockPolicy.allowsVoiceModePresentation(isLocked: isLocked) else {
            isPresented = false
            clearTransientCaptions()
            return false
        }
        if let mode {
            preferredMode = mode
        }
        if let hostLabel {
            self.hostLabel = SpokenCuePolicy.validateHostLabel(hostLabel)
        }
        isPresented = true
        return true
    }

    /// Closes the full-screen overlay (returning to the compact Voice HUD if
    /// voice is still active) and immediately wipes all transient captions.
    public mutating func dismiss() {
        isPresented = false
        clearTransientCaptions()
    }

    /// Updates App Lock state. Locking dismisses Voice Mode and wipes captions immediately.
    public mutating func setLocked(_ locked: Bool) {
        isLocked = locked
        if locked {
            isPresented = false
            clearTransientCaptions()
            pendingApprovalsCount = 0
        }
    }

    /// Immediately dismisses and clears all transient voice & caption state on logout.
    public mutating func handleLogout() {
        isPresented = false
        voice = .inactive
        preferredMode = nil
        hostLabel = nil
        pendingApprovalsCount = 0
        clearTransientCaptions()
    }

    /// Immediately dismisses and clears all transient voice & caption state on server switch.
    public mutating func handleServerSwitched() {
        handleLogout()
    }

    /// Immediately dismisses and clears all transient voice & caption state on server delete.
    public mutating func handleServerDeleted() {
        handleLogout()
    }

    public mutating func clearTransientCaptions() {
        captions.removeAll()
        activeTurnID = nil
    }

    /// Applies an incoming `syncVoiceState` update, maintaining the bounded
    /// active-turn caption buffer strictly in memory while open & unlocked and
    /// returning any turn-boundary haptic pulse to play.
    @discardableResult
    public mutating func applyVoiceState(
        _ payload: VoiceStateSyncPayload,
        isLocked: Bool
    ) -> VoiceModeHapticEvent? {
        let previousPhase = effectivePhase
        self.isLocked = isLocked
        self.voice = payload

        if let mode = payload.mode {
            preferredMode = mode
        }

        if isLocked {
            isPresented = false
            clearTransientCaptions()
            return nil
        }

        if !payload.active {
            clearTransientCaptions()
            return nil
        }

        guard isPresented else {
            // Never accumulate captions in memory while Voice Mode is closed.
            clearTransientCaptions()
            return nil
        }

        var haptic: VoiceModeHapticEvent?
        if let turnEvent = payload.turnEvent {
            switch turnEvent {
            case .speechStart:
                haptic = .speechStart
            case .turnComplete:
                haptic = .turnComplete
            case .pendingApproval:
                pendingApprovalsCount = min(NativeChromeLimits.maxCount, pendingApprovalsCount + 1)
                haptic = .pendingApproval
            case .clearCaptions:
                clearTransientCaptions()
            }
        } else if payload.phase == .listening && previousPhase != .listening && previousPhase != .idle {
            // Subtle speech-start boundary pulse when transitioning back to listening.
            haptic = .speechStart
        }

        if let caption = payload.caption {
            applyCaptionUpdate(caption)
        }

        return haptic
    }

    /// Records a newly surfaced approval banner while Voice Mode is open so
    /// the eyes-free UI alerts with a `.warning` haptic pulse.
    @discardableResult
    public mutating func notePendingApprovalArrived(isLocked: Bool) -> VoiceModeHapticEvent? {
        self.isLocked = isLocked
        guard !isLocked, isPresented else { return nil }
        pendingApprovalsCount = min(NativeChromeLimits.maxCount, pendingApprovalsCount + 1)
        return .pendingApproval
    }

    /// Syncs current aggregate pending approval count from `syncNavState`.
    public mutating func syncPendingApprovalsCount(_ count: Int, isLocked: Bool) {
        self.isLocked = isLocked
        guard !isLocked else {
            pendingApprovalsCount = 0
            return
        }
        pendingApprovalsCount = max(0, min(NativeChromeLimits.maxCount, count))
    }

    /// Giant tap-anywhere center orb / primary button action:
    /// - Interrupts when the assistant is currently speaking.
    /// - Starts voice when no voice session is active yet.
    /// - Toggles Push-to-Talk / listening otherwise.
    public func actionForPrimaryTap(isLocked: Bool) -> NativeChromeActionPayload? {
        guard !isLocked, isPresented else { return nil }
        let kind: NativeChromeActionKind
        if isInterruptActionPrimary {
            kind = .voiceInterrupt
        } else if !voice.active {
            kind = .voiceStart
        } else {
            kind = .voicePttToggle
        }
        guard AppLockPolicy.allows(chromeAction: kind, isLocked: isLocked) else {
            return nil
        }
        return NativeChromeActionPayload(action: kind, source: .voiceMode)
    }

    public func actionForToggleMute(isLocked: Bool) -> NativeChromeActionPayload? {
        guard !isLocked,
              isPresented,
              voice.active,
              displayMode.supportsMute,
              AppLockPolicy.allows(chromeAction: .voiceToggleMute, isLocked: isLocked) else {
            return nil
        }
        return NativeChromeActionPayload(action: .voiceToggleMute, source: .voiceMode)
    }

    public mutating func actionForEndSession(isLocked: Bool) -> NativeChromeActionPayload? {
        guard !isLocked,
              isPresented,
              AppLockPolicy.allows(chromeAction: .voiceStop, isLocked: isLocked) else {
            return nil
        }
        let wasActive = voice.active
        dismiss()
        guard wasActive else { return nil }
        return NativeChromeActionPayload(action: .voiceStop, source: .voiceMode)
    }

    private mutating func applyCaptionUpdate(_ update: VoiceCaptionUpdate) {
        let cleanedText = VoiceModeValidator.sanitizeCaptionText(update.text)

        // Switching to a new turn ID resets prior turn captions so only the
        // active turn's streaming lines ever live in memory.
        if let incomingTurn = update.turnId, !incomingTurn.isEmpty {
            if let currentTurn = activeTurnID, currentTurn != incomingTurn {
                captions.removeAll()
            }
            activeTurnID = incomingTurn
        }

        // Empty text clears only the matching active in-flight role line.
        if cleanedText.isEmpty {
            if let lastIndex = captions.lastIndex(where: { $0.role == update.role && !$0.isFinal }) {
                captions.remove(at: lastIndex)
            }
            return
        }

        // Streaming partial for the same role + turn replaces the active in-flight line.
        if let lastIndex = captions.lastIndex(where: {
            $0.role == update.role
                && !$0.isFinal
                && $0.turnId == (update.turnId ?? activeTurnID)
        }) {
            captions[lastIndex].text = cleanedText
            captions[lastIndex].isFinal = update.isFinal
        } else {
            // If the previous line was a finalized line from the same turn & role with
            // an identical prefix (progressive streaming without isFinal=false), replace it
            // rather than duplicating the same streaming sentence.
            if let last = captions.last,
               last.role == update.role,
               last.turnId == (update.turnId ?? activeTurnID),
               !last.isFinal || cleanedText.hasPrefix(last.text) {
                captions[captions.count - 1].text = cleanedText
                captions[captions.count - 1].isFinal = update.isFinal
            } else {
                captions.append(VoiceCaptionLine(
                    role: update.role,
                    text: cleanedText,
                    isFinal: update.isFinal,
                    turnId: update.turnId ?? activeTurnID
                ))
            }
        }

        enforceCaptionBounds()
    }

    private mutating func enforceCaptionBounds() {
        while captions.count > VoiceModeLimits.maxCaptionLines {
            captions.removeFirst()
        }
        while totalCaptionScalars > VoiceModeLimits.maxTotalCaptionScalars, captions.count > 1 {
            captions.removeFirst()
        }
        if totalCaptionScalars > VoiceModeLimits.maxTotalCaptionScalars, !captions.isEmpty {
            let trimmed = String(captions[0].text.unicodeScalars.prefix(VoiceModeLimits.maxCaptionTextLength))
            captions[0].text = trimmed
        }
    }

    private var totalCaptionScalars: Int {
        captions.reduce(0) { $0 + $1.text.unicodeScalars.count }
    }
}
